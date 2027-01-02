/**
 * 定时任务存储归一化与懒迁移（Issue #74 / T1）。
 *
 * 把 v0.26.0 / #70 的单触发器 + 扁平 `guards` 旧任务无损补齐为 T0 模型：
 * - `triggerExpr`：由旧 `trigger` 派生（triggerId 缺省 `default`）；
 * - `conditionExpr`：由旧 `guards` 全量映射（含 `requireOnline` → `vehicle.online`、
 *   `requirePileConnected` → `vehicle.pileConnected`）；
 * - 旧字段 `trigger` / `guards` 原样保留，确保未迁移的旧求值器/UI 仍可读；
 * - 旧 `once` 任务仅保留反序列化兼容（不生成 `triggerExpr`，保存时仍由 store 拒绝）。
 *
 * 纯数据函数，零 RN / 零 IO 依赖，Node 单测可直接 import。
 */
import {
  isActiveScheduleTriggerKind,
  isValidLegacyScheduleAlarmTaskId,
  validateScheduleActionWaits,
  type RuleScheduleTask,
  type ScheduleAction,
  type ScheduleGuards,
  type ScheduleMode,
  type ScheduleNotifyMode,
  type ScheduleTask,
  type ScheduleTrigger,
} from '@xpeng/protocol/src/schedule-contracts.ts';
import {
  validateConditionExprJson,
  validateTriggerExprJson,
  type ConditionExpr,
  type ScheduleConditionLeafExpr,
  type TriggerExpr,
} from '@xpeng/protocol/src/schedule-expr.ts';
import { vehicleLocationFromStatus } from '@xpeng/protocol/src/vehicle-location.ts';
import type { VehicleStatus } from '@xpeng/protocol/src/vehicles.ts';

/** 旧单触发器迁移到 `triggerExpr` 时使用的稳定 triggerId，与 Android 端缺省值一致。 */
export const SCHEDULE_DEFAULT_TRIGGER_ID = 'default';

type GuardExtensions = {
  placeName?: string;
  placeNames?: string[];
  wifiSsids?: string[];
};
type LegacyGuards = ScheduleGuards & GuardExtensions;

const TOP_LEVEL_KEYS = new Set([
  'id',
  'uid',
  'vin',
  'title',
  'enabled',
  'mode',
  'trigger',
  'triggerExpr',
  'guards',
  'conditionExpr',
  'notifyMode',
  'maxDailyRuns',
  'cooldownMs',
  'externalTriggerEnabled',
  'createdAt',
  'updatedAt',
  'actions',
  'prompt',
]);
const TRIGGER_KEYS = new Set(['kind', 'time', 'expr', 'weekdays', 'windowSeconds']);
const ACTION_KEYS = new Set(['commandId', 'args', 'waitSeconds']);
const GUARD_KEYS = new Set([
  'minBatteryPercent',
  'requireOnline',
  'requirePileConnected',
  'maxOutsideTempC',
  'minOutsideTempC',
  'weather',
  'phone',
  'placeName',
  'placeNames',
  'wifiSsids',
]);
const WEATHER_KEYS = new Set(['allowRain', 'minTempC', 'maxTempC']);
const PHONE_KEYS = new Set(['requireCharging', 'minBatteryPercent', 'requireWifi']);
const NOTIFY_MODES = new Set<ScheduleNotifyMode>(['every', 'failure_only', 'silent']);
const TIME_RE = /^(?:[01]\d|2[0-3]):[0-5]\d$/;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function hasUnknownKeys(record: Record<string, unknown>, allowed: Set<string>): boolean {
  return Object.keys(record).some((key) => !allowed.has(key));
}

function cloneJson<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function conditionLeaf(
  field: ScheduleConditionLeafExpr['field'],
  op: ScheduleConditionLeafExpr['op'],
  value: ScheduleConditionLeafExpr['value'],
): ScheduleConditionLeafExpr {
  return { type: 'condition', field, op, value };
}

function combineAnd(leaves: ConditionExpr[]): ConditionExpr | undefined {
  if (leaves.length === 0) return undefined;
  if (leaves.length === 1) return leaves[0];
  return { type: 'and', children: leaves };
}

interface GuardsParseResult {
  ok: boolean;
  guards?: LegacyGuards;
}

function parseScheduleGuards(raw: unknown): GuardsParseResult {
  if (!isPlainObject(raw)) return { ok: false };
  if (hasUnknownKeys(raw, GUARD_KEYS)) return { ok: false };
  const out: LegacyGuards = {};

  if (raw.minBatteryPercent !== undefined) {
    if (
      !isFiniteNumber(raw.minBatteryPercent) ||
      raw.minBatteryPercent < 0 ||
      raw.minBatteryPercent > 100
    ) {
      return { ok: false };
    }
    out.minBatteryPercent = raw.minBatteryPercent;
  }
  for (const key of ['requireOnline', 'requirePileConnected'] as const) {
    if (raw[key] !== undefined) {
      if (typeof raw[key] !== 'boolean') return { ok: false };
      out[key] = raw[key] as boolean;
    }
  }
  for (const key of ['maxOutsideTempC', 'minOutsideTempC'] as const) {
    if (raw[key] !== undefined) {
      if (!isFiniteNumber(raw[key]) || raw[key] < -100 || raw[key] > 100) {
        return { ok: false };
      }
      out[key] = raw[key] as number;
    }
  }

  if (raw.weather !== undefined) {
    if (!isPlainObject(raw.weather) || hasUnknownKeys(raw.weather, WEATHER_KEYS)) {
      return { ok: false };
    }
    const weather: NonNullable<ScheduleGuards['weather']> = {};
    if (raw.weather.allowRain !== undefined) {
      if (typeof raw.weather.allowRain !== 'boolean') return { ok: false };
      weather.allowRain = raw.weather.allowRain;
    }
    for (const key of ['minTempC', 'maxTempC'] as const) {
      if (raw.weather[key] !== undefined) {
        const value = raw.weather[key];
        if (!isFiniteNumber(value) || value < -100 || value > 100) return { ok: false };
        weather[key] = value;
      }
    }
    out.weather = weather;
  }

  if (raw.phone !== undefined) {
    if (!isPlainObject(raw.phone) || hasUnknownKeys(raw.phone, PHONE_KEYS)) {
      return { ok: false };
    }
    const phone: NonNullable<ScheduleGuards['phone']> = {};
    for (const key of ['requireCharging', 'requireWifi'] as const) {
      if (raw.phone[key] !== undefined) {
        if (typeof raw.phone[key] !== 'boolean') return { ok: false };
        phone[key] = raw.phone[key] as boolean;
      }
    }
    if (raw.phone.minBatteryPercent !== undefined) {
      const value = raw.phone.minBatteryPercent;
      if (!isFiniteNumber(value) || value < 0 || value > 100) return { ok: false };
      phone.minBatteryPercent = value;
    }
    out.phone = phone;
  }

  if (raw.placeName !== undefined) {
    if (!isNonEmptyString(raw.placeName)) return { ok: false };
    out.placeName = raw.placeName;
  }
  for (const key of ['placeNames', 'wifiSsids'] as const) {
    if (raw[key] !== undefined) {
      const value = raw[key];
      if (!Array.isArray(value) || value.some((item) => typeof item !== 'string')) {
        return { ok: false };
      }
      out[key] = [...(value as string[])];
    }
  }

  return { ok: true, guards: out };
}

/**
 * 校验并规范化旧 `guards` 结构；非法结构返回 null（合法空对象返回 `{}`）。
 */
export function normalizeScheduleGuards(raw: unknown): ScheduleGuards | null {
  const result = parseScheduleGuards(raw);
  if (!result.ok || !result.guards) return null;
  return cloneJson(result.guards) as ScheduleGuards;
}

/**
 * 把旧扁平 `guards` 100% 无损映射为 T0 `ConditionExpr`。
 * 旧求值器的严格比较语义保持一致（如 `maxOutsideTempC` 为 `<`，映射 `lt`）。
 */
export function guardsToConditionExpr(
  guards: ScheduleGuards | null | undefined,
): ConditionExpr | undefined {
  if (!guards || typeof guards !== 'object') return undefined;
  const raw = guards as Record<string, unknown>;
  const leaves: ConditionExpr[] = [];

  if (isFiniteNumber(raw.minBatteryPercent)) {
    leaves.push(conditionLeaf('vehicle.batteryPercent', 'gte', raw.minBatteryPercent));
  }
  if (raw.requireOnline === true) {
    leaves.push(conditionLeaf('vehicle.online', 'eq', true));
  }
  if (raw.requirePileConnected === true) {
    leaves.push(conditionLeaf('vehicle.pileConnected', 'eq', true));
  }
  if (isFiniteNumber(raw.maxOutsideTempC)) {
    leaves.push(conditionLeaf('weather.outsideTempC', 'lt', raw.maxOutsideTempC));
  }
  if (isFiniteNumber(raw.minOutsideTempC)) {
    leaves.push(conditionLeaf('weather.outsideTempC', 'gt', raw.minOutsideTempC));
  }

  const weather = isPlainObject(raw.weather) ? raw.weather : null;
  if (weather) {
    if (isFiniteNumber(weather.maxTempC)) {
      leaves.push(conditionLeaf('weather.apparentTempC', 'lte', weather.maxTempC));
    }
    if (isFiniteNumber(weather.minTempC)) {
      leaves.push(conditionLeaf('weather.apparentTempC', 'gt', weather.minTempC));
    }
    if (weather.allowRain === false) {
      leaves.push(conditionLeaf('weather.raining', 'eq', false));
      leaves.push(conditionLeaf('weather.snowing', 'eq', false));
    }
  }

  const placeNames: string[] = [];
  if (isNonEmptyString(raw.placeName)) placeNames.push(raw.placeName.trim());
  if (Array.isArray(raw.placeNames)) {
    for (const item of raw.placeNames) {
      if (isNonEmptyString(item) && !placeNames.includes(item.trim())) {
        placeNames.push(item.trim());
      }
    }
  }
  if (placeNames.length > 0) {
    const placeLeaves = placeNames.map((name) =>
      conditionLeaf('location.favoritePlace', 'eq', { name, source: 'parking' }),
    );
    leaves.push(
      placeLeaves.length === 1
        ? placeLeaves[0]!
        : { type: 'or', children: placeLeaves },
    );
  }

  const phone = isPlainObject(raw.phone) ? raw.phone : null;
  if (phone) {
    if (phone.requireCharging === true) {
      leaves.push(conditionLeaf('phone.charging', 'eq', true));
    }
    if (isFiniteNumber(phone.minBatteryPercent)) {
      leaves.push(conditionLeaf('phone.batteryPercent', 'gte', phone.minBatteryPercent));
    }
    if (phone.requireWifi === true) {
      leaves.push(conditionLeaf('phone.network', 'eq', 'wifi'));
    }
  }
  if (Array.isArray(raw.wifiSsids)) {
    const names = raw.wifiSsids
      .filter((item): item is string => isNonEmptyString(item))
      .map((item) => item.trim());
    if (names.length > 0) {
      leaves.push(conditionLeaf('phone.wifiSsid', 'in', names));
    }
  }

  return combineAnd(leaves);
}

interface TriggerParseResult {
  ok: boolean;
  trigger?: ScheduleTrigger;
}

function parseLegacyTrigger(raw: unknown): TriggerParseResult {
  if (!isPlainObject(raw) || hasUnknownKeys(raw, TRIGGER_KEYS)) return { ok: false };
  const kind = raw.kind;
  if (typeof kind !== 'string') return { ok: false };

  if (kind === 'once') {
    if (raw.expr !== undefined || raw.weekdays !== undefined) {
      return { ok: false };
    }
    if (raw.time !== undefined && (typeof raw.time !== 'string' || !TIME_RE.test(raw.time))) {
      return { ok: false };
    }
    if (raw.windowSeconds !== undefined) {
      if (
        typeof raw.windowSeconds !== 'number' ||
        !Number.isInteger(raw.windowSeconds) ||
        raw.windowSeconds < 0 ||
        raw.windowSeconds > 3600
      ) {
        return { ok: false };
      }
    }
    return {
      ok: true,
      trigger: {
        kind: 'once',
        ...(raw.time !== undefined ? { time: raw.time } : {}),
        ...(raw.windowSeconds !== undefined
          ? { windowSeconds: raw.windowSeconds as number }
          : {}),
      },
    };
  }

  if (!isActiveScheduleTriggerKind(kind)) return { ok: false };
  const candidate: Record<string, unknown> = {
    type: 'time',
    triggerId: SCHEDULE_DEFAULT_TRIGGER_ID,
    kind,
  };
  if (raw.time !== undefined) candidate.time = raw.time;
  if (raw.expr !== undefined) candidate.expr = raw.expr;
  if (raw.weekdays !== undefined) candidate.weekdays = raw.weekdays;
  if (raw.windowSeconds !== undefined) candidate.windowSeconds = raw.windowSeconds;
  const validated = validateTriggerExprJson(candidate);
  if (!validated.ok) return { ok: false };

  const trigger: ScheduleTrigger = { kind };
  if (typeof raw.time === 'string') trigger.time = raw.time;
  if (typeof raw.expr === 'string') trigger.expr = raw.expr;
  if (Array.isArray(raw.weekdays)) trigger.weekdays = [...(raw.weekdays as number[])];
  if (typeof raw.windowSeconds === 'number') trigger.windowSeconds = raw.windowSeconds;
  return { ok: true, trigger };
}

/** 由旧单触发器生成 T0 `TriggerExpr` 时间叶子；once/非法返回 null。 */
export function triggerToTriggerExpr(
  trigger: ScheduleTrigger | null | undefined,
  triggerId: string = SCHEDULE_DEFAULT_TRIGGER_ID,
): TriggerExpr | null {
  if (!trigger || typeof trigger !== 'object' || !isActiveScheduleTriggerKind(trigger.kind)) {
    return null;
  }
  const normalizedTriggerId = triggerId.trim() || SCHEDULE_DEFAULT_TRIGGER_ID;
  const leaf: Record<string, unknown> = {
    type: 'time',
    triggerId: normalizedTriggerId,
    kind: trigger.kind,
  };
  if (trigger.kind === 'cron') {
    leaf.expr = trigger.expr;
  } else {
    leaf.time = trigger.time;
    if (trigger.kind === 'custom') leaf.weekdays = trigger.weekdays;
  }
  if (trigger.windowSeconds !== undefined) leaf.windowSeconds = trigger.windowSeconds;
  const result = validateTriggerExprJson(leaf);
  return result.ok ? result.value : null;
}

function collectTriggerLeaves(node: TriggerExpr, out: TriggerExpr[]): void {
  if (node.type === 'and' || node.type === 'or') {
    for (const child of node.children) collectTriggerLeaves(child, out);
    return;
  }
  if (node.type === 'not') {
    collectTriggerLeaves(node.child, out);
    return;
  }
  out.push(node);
}

/**
 * 校验 triggerId 唯一性并为缺失 triggerId 的叶子补齐稳定 id。
 * 重复 triggerId 会破坏 `alarms.v2` 复合键，视为非法结构拒绝。
 */
function normalizeTriggerIds(input: TriggerExpr): TriggerExpr | null {
  const cloned = cloneJson(input);
  const leaves: TriggerExpr[] = [];
  collectTriggerLeaves(cloned, leaves);
  if (leaves.length === 0) return null;

  const used = new Set<string>();
  for (const leaf of leaves) {
    const record = leaf as unknown as Record<string, unknown>;
    if (record.triggerId === undefined) continue;
    const id = record.triggerId;
    if (typeof id !== 'string' || !id.trim()) return null;
    const normalizedId = id.trim();
    if (used.has(normalizedId)) return null;
    used.add(normalizedId);
    record.triggerId = normalizedId;
  }

  for (let index = 0; index < leaves.length; index += 1) {
    const record = leaves[index] as unknown as Record<string, unknown>;
    if (typeof record.triggerId === 'string' && record.triggerId.trim()) continue;
    let id =
      leaves.length === 1
        ? SCHEDULE_DEFAULT_TRIGGER_ID
        : `trigger-${index + 1}`;
    let suffix = 1;
    while (used.has(id)) {
      id =
        leaves.length === 1
          ? `${SCHEDULE_DEFAULT_TRIGGER_ID}-${suffix}`
          : `trigger-${index + 1}-${suffix}`;
      suffix += 1;
    }
    record.triggerId = id;
    used.add(id);
  }
  return cloned;
}

function parseActions(raw: unknown): ScheduleAction[] | null {
  if (!Array.isArray(raw)) return null;
  const actions: ScheduleAction[] = [];
  for (const item of raw) {
    if (!isPlainObject(item) || hasUnknownKeys(item, ACTION_KEYS)) return null;
    if (!isNonEmptyString(item.commandId)) return null;
    if (item.args !== undefined && !isPlainObject(item.args)) return null;
    const action: ScheduleAction = { commandId: item.commandId };
    if (item.args !== undefined) action.args = cloneJson(item.args);
    if (item.waitSeconds !== undefined) {
      if (typeof item.waitSeconds !== 'number') return null;
      action.waitSeconds = item.waitSeconds;
    }
    actions.push(action);
  }
  const waitCheck = validateScheduleActionWaits(actions);
  if (!waitCheck.ok) return null;
  return actions;
}

/**
 * 归一化单条任务：接受 v0.26.0/#70 旧结构或 T0 新结构，非法结构返回 null。
 * 不修改入参；输出为可安全落盘的深拷贝。
 */
export function normalizeScheduleTask(raw: unknown): ScheduleTask | null {
  if (!isPlainObject(raw) || hasUnknownKeys(raw, TOP_LEVEL_KEYS)) return null;
  if (!isValidLegacyScheduleAlarmTaskId(raw.id)) return null;
  if (!isNonEmptyString(raw.uid) || !isNonEmptyString(raw.vin)) return null;
  if (typeof raw.title !== 'string') return null;
  if (typeof raw.enabled !== 'boolean') return null;

  const mode = raw.mode;
  if (mode !== 'rule' && mode !== 'agent') return null;
  if (typeof raw.notifyMode !== 'string' || !NOTIFY_MODES.has(raw.notifyMode as ScheduleNotifyMode)) {
    return null;
  }
  if (
    typeof raw.maxDailyRuns !== 'number' ||
    !Number.isInteger(raw.maxDailyRuns) ||
    raw.maxDailyRuns < 1
  ) {
    return null;
  }
  if (!isFiniteNumber(raw.cooldownMs) || raw.cooldownMs < 0) return null;
  if (typeof raw.externalTriggerEnabled !== 'boolean') return null;
  for (const key of ['createdAt', 'updatedAt'] as const) {
    if (raw[key] !== undefined && (!isFiniteNumber(raw[key]) || raw[key] < 0)) return null;
  }

  const parsedTrigger = parseLegacyTrigger(raw.trigger);
  if (!parsedTrigger.ok || !parsedTrigger.trigger) return null;
  const trigger = parsedTrigger.trigger;
  const isOnce = trigger.kind === 'once';

  let triggerExpr: TriggerExpr | undefined;
  if (isOnce) {
    if (raw.triggerExpr !== undefined) return null;
  } else if (raw.triggerExpr !== undefined) {
    if (!isPlainObject(raw.triggerExpr)) return null;
    const validated = validateTriggerExprJson(raw.triggerExpr);
    if (!validated.ok) return null;
    const normalized = normalizeTriggerIds(validated.value);
    if (!normalized) return null;
    triggerExpr = normalized;
  } else {
    const derived = triggerToTriggerExpr(trigger);
    if (!derived) return null;
    triggerExpr = derived;
  }

  let guards: LegacyGuards | undefined;
  if (raw.guards !== undefined) {
    const parsedGuards = parseScheduleGuards(raw.guards);
    if (!parsedGuards.ok || !parsedGuards.guards) return null;
    guards = parsedGuards.guards;
  }

  let conditionExpr: ConditionExpr | undefined;
  if (raw.conditionExpr !== undefined) {
    if (mode !== 'rule' || !isPlainObject(raw.conditionExpr)) return null;
    const validated = validateConditionExprJson(raw.conditionExpr);
    if (!validated.ok) return null;
    conditionExpr = validated.value;
  }

  let actions: ScheduleAction[] | undefined;
  let prompt: string | undefined;
  if (mode === 'rule') {
    if (raw.prompt !== undefined) return null;
    const parsedActions = parseActions(raw.actions);
    if (!parsedActions) return null;
    actions = parsedActions;
    if (conditionExpr === undefined && guards) {
      const derivedCondition = guardsToConditionExpr(guards);
      if (derivedCondition) {
        const validated = validateConditionExprJson(derivedCondition);
        if (!validated.ok) return null;
        conditionExpr = validated.value;
      }
    }
  } else {
    if (raw.actions !== undefined || raw.conditionExpr !== undefined) return null;
    if (!isNonEmptyString(raw.prompt)) return null;
    prompt = raw.prompt;
  }

  const base = {
    id: raw.id,
    uid: raw.uid,
    vin: raw.vin,
    title: raw.title,
    enabled: raw.enabled,
    trigger: cloneJson(trigger),
    ...(triggerExpr !== undefined ? { triggerExpr } : {}),
    ...(guards !== undefined ? { guards: cloneJson(guards) as ScheduleGuards } : {}),
    notifyMode: raw.notifyMode as ScheduleNotifyMode,
    maxDailyRuns: raw.maxDailyRuns as number,
    cooldownMs: raw.cooldownMs as number,
    externalTriggerEnabled: raw.externalTriggerEnabled as boolean,
    ...(raw.createdAt !== undefined ? { createdAt: raw.createdAt as number } : {}),
    ...(raw.updatedAt !== undefined ? { updatedAt: raw.updatedAt as number } : {}),
  };

  if (mode === 'rule') {
    const task: RuleScheduleTask = {
      ...base,
      mode: 'rule',
      actions: actions ?? [],
      ...(conditionExpr !== undefined ? { conditionExpr } : {}),
    } as RuleScheduleTask;
    return task;
  }
  return {
    ...base,
    mode: 'agent',
    prompt: prompt ?? '',
  } as ScheduleTask;
}

/** 兼容别名：归一化单条任务（非法返回 null）。 */
export const normalizeTask = normalizeScheduleTask;
/** 兼容别名：从存储读取时懒迁移单条任务。 */
export const normalizeStoredScheduleTask = normalizeScheduleTask;
export const migrateLegacyScheduleTask = normalizeScheduleTask;
export const normalizeLegacyScheduleTask = normalizeScheduleTask;

/**
 * 定时任务车位置注入门控：隐私开关未显式开启时绝不解析/暴露坐标；
 * 开启时从当前车况状态帧按协议层同一规则解析。
 */
export function resolveScheduleVehicleLocation(
  status: VehicleStatus | null | undefined,
  allowLocation: boolean,
): ReturnType<typeof vehicleLocationFromStatus> {
  if (allowLocation !== true) return null;
  return vehicleLocationFromStatus(status);
}

/** 批量归一化：丢弃非法条目，返回合法任务与是否发生迁移。 */
export function normalizeScheduleTasks(raw: unknown): {
  tasks: ScheduleTask[];
  changed: boolean;
} {
  if (!Array.isArray(raw)) return { tasks: [], changed: false };
  const tasks: ScheduleTask[] = [];
  let changed = false;
  for (const item of raw) {
    const normalized = normalizeScheduleTask(item);
    if (!normalized) {
      changed = true;
      continue;
    }
    if (JSON.stringify(normalized) !== JSON.stringify(item)) changed = true;
    tasks.push(normalized);
  }
  return { tasks, changed };
}
