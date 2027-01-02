/**
 * 多触发器表达式求值引擎（Issue #76 / T2）。
 *
 * 复用 T0 `schedule-expr.ts` 的 `TriggerExpr` 契约与 `validateTriggerExprJson` 校验：
 * - `or`：任一正向子分支命中即触发；
 * - `and`：1–60 分钟滑动时间窗内所有正向子分支均命中才触发一次，并消费本次窗口
 *   记录（防止 A→B→A→B 时旧记录反复满足 AND 造成连发）；
 * - `not`：命中抑制子表达式后进入静默抑制期，期间屏蔽正向触发；
 * - 非法/空表达式一律 fail-closed，不抛未捕获异常。
 *
 * 纯内存状态机，零 IO / 零 React Native 依赖，Node 单测可直接 import。
 */
import {
  validateTriggerExprJson,
  type ScheduleConditionOperator,
  type TriggerExpr,
} from '@xpeng/protocol/src/schedule-expr.ts';

/** NOT 静默抑制默认时长（10 分钟）；调用方可按需覆盖。 */
export const SCHEDULE_TRIGGER_NOT_DEFAULT_SUPPRESSION_MS = 10 * 60_000;
/** 状态内最多保留的事件记录数（防内存无界增长）。 */
export const SCHEDULE_TRIGGER_MAX_RECORDS = 512;

export type ScheduleTriggerLeafType =
  | 'time'
  | 'external'
  | 'vehicle.proximity'
  | 'vehicle.lock'
  | 'vehicle.ble'
  | 'vehicle.poll'
  | 'phone.wifi'
  | 'phone.bluetooth'
  | 'phone.charging'
  | 'phone.battery';

export type ScheduleTriggerEventType = ScheduleTriggerLeafType;

/** 运行期到达的一次触发事件（可由原生闹钟、外部连招、BLE、轮询或手机事件构造）。 */
export interface ScheduleTriggerEvent {
  type: ScheduleTriggerEventType;
  occurredAt: number;
  eventId?: string;
  triggerId?: string;
  /** 事件子类型：near/leave、lock/unlock/auto_*、connected/disconnected、started/stopped。 */
  event?: string;
  kind?: string;
  time?: string;
  expr?: string;
  weekdays?: number[];
  field?: string;
  /** 轮询/电量等事件的当前读数。 */
  value?: unknown;
  percent?: number;
  direction?: 'below' | 'above';
  ssid?: string;
  deviceAddress?: string;
  deviceName?: string;
  distanceM?: number;
  windowSeconds?: number;
  /** 触发车辆 VIN（BLE 事件携带，用于多车隔离）。 */
  vin?: string;
}

export interface TriggerExprEvaluationOptions {
  /** NOT 静默抑制时长（毫秒），缺省 10 分钟。 */
  notSuppressionMs?: number;
}

export interface TriggerExprEvaluationResult {
  ok: boolean;
  triggered: boolean;
  suppressed: boolean;
  matched: boolean;
  triggerId?: string;
  triggerIds?: string[];
  errorCode?: string;
  reason?: string;
}

interface Occurrence {
  eventId: string;
  occurredAt: number;
  triggerId?: string;
}

interface SuppressionInterval {
  start: number;
  end: number;
}

interface ProcessResult {
  occurred: boolean;
  triggered: boolean;
  suppressed?: boolean;
  triggerId?: string;
  triggerIds?: string[];
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

type TriggerLeafExpr = Exclude<TriggerExpr, { type: 'or' } | { type: 'and' } | { type: 'not' }>;

function isLeafNode(node: TriggerExpr): node is TriggerLeafExpr {
  return node.type !== 'or' && node.type !== 'and' && node.type !== 'not';
}

function normalizeText(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function normalizeAddress(value: unknown): string {
  return normalizeText(value).replace(/-/g, ':').toUpperCase();
}

function normalizeSsid(value: unknown): string {
  let text = normalizeText(value);
  if (text.length >= 2 && text.startsWith('"') && text.endsWith('"')) {
    text = text.slice(1, -1).trim();
  }
  return text.toLowerCase();
}

function compareTriggerValue(
  op: ScheduleConditionOperator,
  actual: unknown,
  expected: unknown,
): boolean {
  if (op === 'eq') return actual === expected;
  if (op === 'neq') return actual !== expected;
  if (op === 'in' || op === 'notIn') {
    if (!Array.isArray(expected)) return false;
    const hit = expected.some((item) => item === actual);
    return op === 'in' ? hit : !hit;
  }
  if (typeof actual !== 'number' || !Number.isFinite(actual)) return false;
  if (op === 'between') {
    if (!Array.isArray(expected) || expected.length !== 2) return false;
    const [lower, upper] = expected;
    return (
      typeof lower === 'number' &&
      typeof upper === 'number' &&
      actual >= lower &&
      actual <= upper
    );
  }
  if (typeof expected !== 'number') return false;
  switch (op) {
    case 'lt':
      return actual < expected;
    case 'lte':
      return actual <= expected;
    case 'gt':
      return actual > expected;
    case 'gte':
      return actual >= expected;
    default:
      return false;
  }
}

function leafMatchesEvent(node: TriggerExpr, event: ScheduleTriggerEvent): boolean {
  if (!isLeafNode(node)) return false;
  if (node.type !== event.type) return false;
  const leafTriggerId = normalizeText((node as { triggerId?: string }).triggerId);
  const eventTriggerId = normalizeText(event.triggerId);
  if (leafTriggerId && eventTriggerId && leafTriggerId !== eventTriggerId) return false;

  switch (node.type) {
    case 'time': {
      if (event.kind && event.kind !== node.kind) return false;
      if (event.time && event.time !== node.time) return false;
      if (event.expr && event.expr !== node.expr) return false;
      return true;
    }
    case 'external':
      return true;
    case 'vehicle.proximity': {
      if (event.event !== node.event) return false;
      if (
        typeof node.maxDistanceM === 'number' &&
        typeof event.distanceM === 'number' &&
        Number.isFinite(event.distanceM)
      ) {
        return node.event === 'near'
          ? event.distanceM <= node.maxDistanceM
          : event.distanceM >= node.maxDistanceM;
      }
      return true;
    }
    case 'vehicle.lock':
      return event.event === node.event;
    case 'vehicle.ble':
      return event.event === node.event;
    case 'vehicle.poll': {
      if (!normalizeText(event.field) || event.field !== node.field) return false;
      const actual =
        event.value !== undefined && event.value !== null
          ? event.value
          : typeof event.percent === 'number'
            ? event.percent
            : undefined;
      if (actual === undefined) return false;
      return compareTriggerValue(node.op, actual, node.value);
    }
    case 'phone.wifi': {
      if (event.event !== node.event) return false;
      if (node.ssid && normalizeSsid(node.ssid) !== normalizeSsid(event.ssid)) return false;
      return true;
    }
    case 'phone.bluetooth': {
      if (event.event !== node.event) return false;
      if (
        node.deviceAddress &&
        normalizeAddress(node.deviceAddress) !== normalizeAddress(event.deviceAddress)
      ) {
        return false;
      }
      if (node.deviceName && normalizeText(node.deviceName) !== normalizeText(event.deviceName)) {
        return false;
      }
      return true;
    }
    case 'phone.charging':
      return event.event === node.event;
    case 'phone.battery': {
      if (event.direction && event.direction !== node.direction) return false;
      const actual =
        typeof event.percent === 'number'
          ? event.percent
          : typeof event.value === 'number'
            ? event.value
            : null;
      if (actual === null || !Number.isFinite(actual)) return false;
      return node.direction === 'below'
        ? actual < node.thresholdPercent
        : actual > node.thresholdPercent;
    }
    default:
      return false;
  }
}

function eventMatchesNode(node: TriggerExpr, event: ScheduleTriggerEvent): boolean {
  if (node.type === 'or') return node.children.some((child) => eventMatchesNode(child, event));
  if (node.type === 'and') {
    const positive = node.children.filter((child) => child.type !== 'not');
    return positive.length > 0 && positive.every((child) => eventMatchesNode(child, event));
  }
  if (node.type === 'not') return !eventMatchesNode(node.child, event);
  return leafMatchesEvent(node, event);
}

function collectMaxWindowMs(node: TriggerExpr): number {
  let maxWindowMs = 0;
  const walk = (current: TriggerExpr) => {
    if (current.type === 'and') {
      maxWindowMs = Math.max(maxWindowMs, current.windowMinutes * 60_000);
      current.children.forEach(walk);
      return;
    }
    if (current.type === 'or') {
      current.children.forEach(walk);
      return;
    }
    if (current.type === 'not') walk(current.child);
  };
  walk(node);
  return maxWindowMs;
}

/** 多触发器表达式有状态求值器；同一任务实例应复用同一 evaluator 以维护滑动窗记录。 */
export class ScheduleTriggerExprEvaluator {
  private readonly expr: TriggerExpr | null;
  private readonly validationError: TriggerExprEvaluationResult | null;
  private readonly notSuppressionMs: number;
  private readonly maxWindowMs: number;
  private readonly occurrences = new Map<string, Occurrence[]>();
  private readonly suppressedIntervals = new Map<string, SuppressionInterval[]>();
  private readonly seenEventIds = new Map<string, number>();
  private eventSeq = 0;
  private maxSeenAt = -Infinity;

  constructor(expr: unknown, options: TriggerExprEvaluationOptions = {}) {
    const validated = validateTriggerExprJson(expr);
    if (!validated.ok) {
      this.expr = null;
      this.validationError = {
        ok: false,
        triggered: false,
        suppressed: false,
        matched: false,
        errorCode: validated.code,
        reason: validated.message,
      };
      this.notSuppressionMs = SCHEDULE_TRIGGER_NOT_DEFAULT_SUPPRESSION_MS;
      this.maxWindowMs = 0;
      return;
    }
    this.expr = validated.value;
    this.validationError = null;
    const rawSuppression = options.notSuppressionMs;
    this.notSuppressionMs =
      typeof rawSuppression === 'number' && Number.isFinite(rawSuppression) && rawSuppression > 0
        ? Math.floor(rawSuppression)
        : SCHEDULE_TRIGGER_NOT_DEFAULT_SUPPRESSION_MS;
    const maxWindowMs = collectMaxWindowMs(this.expr);
    this.maxWindowMs = Math.max(maxWindowMs, this.notSuppressionMs);
  }

  /** 清空滑动窗、消费记录与抑制状态（任务重载/测试用）。 */
  reset(): void {
    this.occurrences.clear();
    this.suppressedIntervals.clear();
    this.seenEventIds.clear();
    this.eventSeq = 0;
    this.maxSeenAt = -Infinity;
  }

  /** 当前是否有效表达式（非法/空树 fail-closed 为 false）。 */
  get valid(): boolean {
    return this.expr !== null;
  }

  evaluate(event: ScheduleTriggerEvent): TriggerExprEvaluationResult {
    if (!this.expr) {
      return this.validationError ?? {
        ok: false,
        triggered: false,
        suppressed: false,
        matched: false,
        errorCode: 'E_EXPR_NOT_OBJECT',
        reason: '触发表达式非法',
      };
    }
    if (
      !isPlainObject(event) ||
      typeof event.type !== 'string' ||
      typeof event.occurredAt !== 'number' ||
      !Number.isFinite(event.occurredAt) ||
      event.occurredAt < 0
    ) {
      return {
        ok: false,
        triggered: false,
        suppressed: false,
        matched: false,
        errorCode: 'E_TRIGGER_EVENT_INVALID',
        reason: '触发事件缺少合法 type 或 occurredAt',
      };
    }
    const occurredAt = event.occurredAt;
    const explicitEventId = normalizeText(event.eventId);
    if (explicitEventId && this.seenEventIds.has(explicitEventId)) {
      return {
        ok: true,
        triggered: false,
        suppressed: false,
        matched: false,
        reason: '重复 eventId 已忽略',
      };
    }
    this.maxSeenAt = Math.max(this.maxSeenAt, occurredAt);
    if (explicitEventId) this.seenEventIds.set(explicitEventId, occurredAt);
    this.pruneOccurrences();

    this.eventSeq += 1;
    const eventId =
      explicitEventId || `evt_${occurredAt.toString(36)}_${this.eventSeq.toString(36)}`;

    const result = this.processNode(this.expr, '$', event, eventId);
    const triggered = result.triggered;
    return {
      ok: true,
      triggered,
      suppressed: !triggered && result.suppressed === true,
      matched: result.occurred,
      ...(result.triggerId ? { triggerId: result.triggerId } : {}),
      ...(result.triggerIds ? { triggerIds: result.triggerIds } : {}),
    };
  }

  private pruneOccurrences(): void {
    const retentionMs = Math.max(this.maxWindowMs, 60_000);
    const cutoff = this.maxSeenAt - retentionMs;
    for (const [path, list] of this.occurrences) {
      const kept = list.filter((item) => item.occurredAt >= cutoff);
      if (kept.length === 0) this.occurrences.delete(path);
      else this.occurrences.set(path, kept);
    }
    for (const [id, at] of this.seenEventIds) {
      if (at < cutoff) this.seenEventIds.delete(id);
    }
    if (this.seenEventIds.size > SCHEDULE_TRIGGER_MAX_RECORDS) {
      const oldestFirst = [...this.seenEventIds.entries()].sort((a, b) => a[1] - b[1]);
      const removeCount = this.seenEventIds.size - SCHEDULE_TRIGGER_MAX_RECORDS;
      for (let index = 0; index < removeCount; index += 1) {
        this.seenEventIds.delete(oldestFirst[index]![0]);
      }
    }
    for (const [path, intervals] of this.suppressedIntervals) {
      const kept = intervals.filter((item) => item.end >= cutoff);
      if (kept.length === 0) this.suppressedIntervals.delete(path);
      else this.suppressedIntervals.set(path, kept);
    }
    // 记录总数上限保护：按对象引用精确删除全局最旧记录，避免乱序插入时误删新记录。
    let total = 0;
    for (const list of this.occurrences.values()) total += list.length;
    if (total <= SCHEDULE_TRIGGER_MAX_RECORDS) return;
    const all: Array<{ path: string; occurrence: Occurrence }> = [];
    for (const [path, list] of this.occurrences) {
      for (const occurrence of list) all.push({ path, occurrence });
    }
    all.sort((a, b) => a.occurrence.occurredAt - b.occurrence.occurredAt);
    const drop = total - SCHEDULE_TRIGGER_MAX_RECORDS;
    const dropSet = new Set<Occurrence>();
    for (let index = 0; index < drop; index += 1) {
      dropSet.add(all[index]!.occurrence);
    }
    for (const [path, list] of this.occurrences) {
      const next = list.filter((item) => !dropSet.has(item));
      if (next.length === 0) this.occurrences.delete(path);
      else this.occurrences.set(path, next);
    }
  }

  private recordSuppression(path: string, start: number): void {
    const incoming: SuppressionInterval = { start, end: start + this.notSuppressionMs };
    const sorted = [...(this.suppressedIntervals.get(path) ?? []), incoming].sort(
      (a, b) => a.start - b.start,
    );
    const merged: SuppressionInterval[] = [];
    for (const item of sorted) {
      const last = merged[merged.length - 1];
      if (last && item.start <= last.end) {
        last.end = Math.max(last.end, item.end);
      } else {
        merged.push({ ...item });
      }
    }
    this.suppressedIntervals.set(path, merged);
  }

  private isInSuppression(path: string, occurredAt: number): boolean {
    return (this.suppressedIntervals.get(path) ?? []).some(
      (item) => occurredAt >= item.start && occurredAt <= item.end,
    );
  }

  private addOccurrence(path: string, occurrence: Occurrence): void {
    const list = this.occurrences.get(path) ?? [];
    list.push(occurrence);
    this.occurrences.set(path, list);
  }

  private clearOccurrencesUnder(path: string, windowStart: number, windowEnd: number): void {
    for (const key of [...this.occurrences.keys()]) {
      if (key !== path && !key.startsWith(`${path}.`)) continue;
      const list = this.occurrences.get(key) ?? [];
      const kept = list.filter(
        (item) => item.occurredAt < windowStart || item.occurredAt > windowEnd,
      );
      if (kept.length === 0) this.occurrences.delete(key);
      else this.occurrences.set(key, kept);
    }
  }

  private selectWindowOccurrences(
    paths: readonly string[],
    windowMs: number,
  ): Occurrence[] | null {
    const lists = paths.map((path) =>
      [...(this.occurrences.get(path) ?? [])].sort((a, b) => b.occurredAt - a.occurredAt),
    );
    if (lists.some((list) => list.length === 0)) return null;
    const chosen: Occurrence[] = [];
    const usedEventIds = new Set<string>();
    let steps = 0;
    const search = (index: number): boolean => {
      if (index >= lists.length) return true;
      steps += 1;
      if (steps > 5000) return false;
      const list = lists[index]!;
      for (const candidate of list) {
        if (usedEventIds.has(candidate.eventId)) continue;
        if (chosen.length > 0) {
          let minAt = candidate.occurredAt;
          let maxAt = candidate.occurredAt;
          for (const item of chosen) {
            if (item.occurredAt < minAt) minAt = item.occurredAt;
            if (item.occurredAt > maxAt) maxAt = item.occurredAt;
          }
          if (maxAt - minAt > windowMs) continue;
        }
        usedEventIds.add(candidate.eventId);
        chosen.push(candidate);
        if (search(index + 1)) return true;
        chosen.pop();
        usedEventIds.delete(candidate.eventId);
      }
      return false;
    };
    return search(0) ? chosen : null;
  }

  private processNode(
    node: TriggerExpr,
    path: string,
    event: ScheduleTriggerEvent,
    eventId: string,
  ): ProcessResult {
    if (node.type === 'not') {
      return { occurred: false, triggered: false };
    }
    if (isLeafNode(node)) {
      if (!leafMatchesEvent(node, event)) return { occurred: false, triggered: false };
      const leafTriggerId = normalizeText((node as { triggerId?: string }).triggerId) || undefined;
      const triggerId = leafTriggerId ?? (normalizeText(event.triggerId) || undefined);
      this.addOccurrence(path, {
        eventId,
        occurredAt: event.occurredAt,
        ...(triggerId ? { triggerId } : {}),
      });
      return {
        occurred: true,
        triggered: true,
        ...(triggerId ? { triggerId } : {}),
        ...(triggerId ? { triggerIds: [triggerId] } : {}),
      };
    }
    if (node.type === 'or') {
      let occurred = false;
      let triggered = false;
      let suppressed = false;
      const triggerIds: string[] = [];
      let triggerId: string | undefined;
      node.children.forEach((child, index) => {
        const result = this.processNode(child, `${path}.children[${index}]`, event, eventId);
        if (result.occurred) occurred = true;
        if (result.suppressed) suppressed = true;
        if (result.triggered) {
          triggered = true;
          if (!triggerId && result.triggerId) triggerId = result.triggerId;
          if (result.triggerIds) {
            for (const id of result.triggerIds) {
              if (!triggerIds.includes(id)) triggerIds.push(id);
            }
          } else if (result.triggerId && !triggerIds.includes(result.triggerId)) {
            triggerIds.push(result.triggerId);
          }
        }
      });
      if (!occurred) return { occurred: false, triggered: false, ...(suppressed ? { suppressed: true } : {}) };
      if (!triggerId) triggerId = normalizeText(event.triggerId) || undefined;
      this.addOccurrence(path, {
        eventId,
        occurredAt: event.occurredAt,
        ...(triggerId ? { triggerId } : {}),
      });
      return {
        occurred: true,
        triggered,
        ...(suppressed && !triggered ? { suppressed: true } : {}),
        ...(triggerId ? { triggerId } : {}),
        ...(triggerIds.length > 0 ? { triggerIds } : {}),
      };
    }

    // and：NOT 子分支只抑制本 AND 分支，不误伤外层 OR 的兄弟分支。
    const notChildren = node.children
      .map((child, index) => ({ child, path: `${path}.children[${index}]` }))
      .filter((item) => item.child.type === 'not');
    let locallySuppressed = false;
    for (const item of notChildren) {
      const notNode = item.child;
      if (notNode.type !== 'not') continue;
      if (eventMatchesNode(notNode.child, event)) {
        this.recordSuppression(item.path, event.occurredAt);
      }
      if (this.isInSuppression(item.path, event.occurredAt)) {
        locallySuppressed = true;
      }
    }
    if (locallySuppressed) return { occurred: false, triggered: false, suppressed: true };

    const positiveChildren = node.children
      .map((child, index) => ({ child, path: `${path}.children[${index}]` }))
      .filter((item) => item.child.type !== 'not');
    let childSuppressed = false;
    for (const item of positiveChildren) {
      const childResult = this.processNode(item.child, item.path, event, eventId);
      if (childResult.suppressed) childSuppressed = true;
    }
    const windowMs = node.windowMinutes * 60_000;
    const chosen = this.selectWindowOccurrences(
      positiveChildren.map((item) => item.path),
      windowMs,
    );
    if (!chosen) {
      return {
        occurred: false,
        triggered: false,
        ...(childSuppressed ? { suppressed: true } : {}),
      };
    }

    let triggerId: string | undefined;
    const triggerIds: string[] = [];
    let completedAt = -Infinity;
    for (const occurrence of chosen) {
      if (occurrence.occurredAt > completedAt) completedAt = occurrence.occurredAt;
      if (occurrence.triggerId && !triggerIds.includes(occurrence.triggerId)) {
        triggerIds.push(occurrence.triggerId);
      }
    }
    const currentOccurrence = chosen.find((item) => item.eventId === eventId);
    triggerId =
      currentOccurrence?.triggerId ??
      [...chosen]
        .sort((a, b) => b.occurredAt - a.occurredAt)
        .find((item) => item.triggerId)?.triggerId ??
      (normalizeText(event.triggerId) || undefined);
    if (triggerId && !triggerIds.includes(triggerId)) triggerIds.push(triggerId);

    const windowEnd = completedAt;
    const windowStart = windowEnd - windowMs;
    for (const item of positiveChildren) {
      this.clearOccurrencesUnder(item.path, windowStart, windowEnd);
    }
    this.addOccurrence(path, {
      eventId,
      occurredAt: completedAt,
      ...(triggerId ? { triggerId } : {}),
    });
    return {
      occurred: true,
      triggered: true,
      ...(triggerId ? { triggerId } : {}),
      ...(triggerIds.length > 0 ? { triggerIds } : {}),
    };
  }
}

export function createScheduleTriggerExprEvaluator(
  expr: unknown,
  options: TriggerExprEvaluationOptions = {},
): ScheduleTriggerExprEvaluator {
  return new ScheduleTriggerExprEvaluator(expr, options);
}

/** 兼容别名。 */
export const createTriggerExprEvaluator = createScheduleTriggerExprEvaluator;

/** 单次求值便捷入口；需要跨事件维护滑动窗时应复用 evaluator 实例。 */
export function evaluateTriggerExpr(
  expr: unknown,
  event: ScheduleTriggerEvent,
  evaluatorOrOptions?: ScheduleTriggerExprEvaluator | TriggerExprEvaluationOptions,
): TriggerExprEvaluationResult {
  if (evaluatorOrOptions instanceof ScheduleTriggerExprEvaluator) {
    return evaluatorOrOptions.evaluate(event);
  }
  return new ScheduleTriggerExprEvaluator(expr, evaluatorOrOptions ?? {}).evaluate(event);
}

export const evaluateTriggerExprEvent = evaluateTriggerExpr;
