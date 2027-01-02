/**
 * 定时任务持久化与脱敏日志基座（Issue #62）。
 *
 * 依赖注入 fake storage / clock / createRedactor 即可纯 TS 单测；生产侧默认从 `./native`
 * 惰性取存储（Node 单测拿不到时静默降级为空存储），不 import `./ble`。
 *
 * 并发模型：单一写者串行队列 `runExclusive`。所有会跨 await 的读写都排进同一条 promise
 * 链，任务列表/槽位表/日志环的「读 → 改 → 写」之间不存在 await 交错，避免并发覆盖。
 * 公共 API 内部实现一律走 `*Inner`（不再排队），避免自等死锁。
 */
import { createRedactor } from '@xpeng/protocol/src/diagnostic-log.ts';
import type { DiagnosticRedactor } from '@xpeng/protocol/src/diagnostic-log.ts';
import {
  revokeAllScheduleGrants,
  revokeScheduleGrants,
} from '@xpeng/protocol/src/ai-control-gate.ts';
import {
  SCHEDULE_LOG_RETENTION_DAYS,
  SCHEDULE_MAX_LOGS,
  SCHEDULE_TRIGGER_SOURCES,
  encodeScheduleSlotKeyV1,
  encodeScheduleSlotKeyV2,
  isValidLegacyScheduleAlarmTaskId,
  normalizePileMac,
  normalizeSchedulePolicy,
  sanitizeSchedulePendingArgs,
  validateScheduleActionWaits,
  type ScheduleMode,
  type SchedulePendingOutcome,
  type SchedulePolicy,
  type ScheduleRunLog,
  type ScheduleRunStatus,
  type ScheduleRunStep,
  type ScheduleTask,
  type ScheduleTriggerSource,
} from '@xpeng/protocol/src/schedule-contracts.ts';
import { validateConditionExprJson, validateTriggerExprJson } from '@xpeng/protocol/src/schedule-expr.ts';
import { StorageKey } from './storage-keys.ts';
import {
  SCHEDULE_DEFAULT_TRIGGER_ID,
  normalizeScheduleGuards,
  normalizeScheduleTask,
} from './schedule-normalize.ts';
import { nextCronTriggerAt, parseCronExpression } from '../ui/schedule/schedule-cron.ts';

/** 定时任务存储/校验错误（稳定 code 供 UI/日志分流）。 */
export class ScheduleStoreError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = 'ScheduleStoreError';
    this.code = code;
  }
}

/** 可注入的运行时依赖（Node 单测注入；生产从 `./native` 惰性取）。 */
export interface ScheduleStoreDeps {
  storageGet(key: string): Promise<string | null>;
  storageSet(key: string, value: string): Promise<void>;
  storageRemove(key: string): Promise<void>;
  now(): number;
  createRedactor?(salt?: string): DiagnosticRedactor;
  /** 可注入 CSPRNG（缺省用 globalThis.crypto.getRandomValues）。 */
  randomBytes?(byteLength: number): Uint8Array;
}

interface NativeScheduleHost {
  native?: {
    storageGet?(key: string): Promise<string | null>;
    storageSet?(key: string, value: string): Promise<void>;
    storageRemove?(key: string): Promise<void>;
  };
}

interface ResolvedDeps {
  storageGet(key: string): Promise<string | null>;
  storageSet(key: string, value: string): Promise<void>;
  storageRemove(key: string): Promise<void>;
  now(): number;
  createRedactor(): DiagnosticRedactor;
  randomBytes?(byteLength: number): Uint8Array;
}

let nativeHostCache: NativeScheduleHost | null | undefined;

/** 惰性取 `./native`：Node 单测环境拿不到（或 require 未定义）时返回 null。 */
function loadNativeHost(): NativeScheduleHost | null {
  if (nativeHostCache !== undefined) return nativeHostCache;
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const mod = require('./native') as NativeScheduleHost | undefined;
    nativeHostCache = mod ?? null;
  } catch {
    nativeHostCache = null;
  }
  return nativeHostCache;
}

let depsOverride: Partial<ScheduleStoreDeps> | null = null;
let redactorInstance: DiagnosticRedactor | null = null;

function runtime(): ResolvedDeps {
  const override = depsOverride;
  // 始终解析原生宿主：局部注入未提供的字段仍回落原生实现，避免误清宿主。
  const host = loadNativeHost();
  const nativeStorage = host?.native;
  const nativeGet = nativeStorage?.storageGet ? nativeStorage.storageGet.bind(nativeStorage) : null;
  const nativeSet = nativeStorage?.storageSet ? nativeStorage.storageSet.bind(nativeStorage) : null;
  const nativeRemove = nativeStorage?.storageRemove
    ? nativeStorage.storageRemove.bind(nativeStorage)
    : null;
  const makeRedactor = override?.createRedactor ?? createRedactor;
  return {
    storageGet: override?.storageGet ?? (nativeGet ? (key) => nativeGet(key) : async () => null),
    storageSet:
      override?.storageSet ?? (nativeSet ? (key, value) => nativeSet(key, value) : async () => {}),
    storageRemove:
      override?.storageRemove ?? (nativeRemove ? (key) => nativeRemove(key) : async () => {}),
    now: override?.now ?? (() => Date.now()),
    createRedactor: () => makeRedactor(),
    ...(override?.randomBytes ? { randomBytes: override.randomBytes } : {}),
  };
}

function ensureRedactor(): DiagnosticRedactor {
  if (!redactorInstance) redactorInstance = runtime().createRedactor();
  return redactorInstance;
}

let opQueue: Promise<unknown> = Promise.resolve();

/** 单一写者串行队列：所有跨 await 的存储操作依次执行，避免读改写交错覆盖。 */
function runExclusive<T>(fn: () => T | Promise<T>): Promise<T> {
  const run = opQueue.then(() => fn());
  opQueue = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

async function safeGet(key: string): Promise<string | null> {
  try {
    return await runtime().storageGet(key);
  } catch {
    return null;
  }
}

/** 严格写盘：失败抛 `E_STORAGE_WRITE`，绝不静默吞掉（调用方 fail-closed）。 */
async function writeSet(key: string, value: string): Promise<void> {
  try {
    await runtime().storageSet(key, value);
  } catch (error) {
    throw new ScheduleStoreError(
      'E_STORAGE_WRITE',
      `写入定时任务存储失败（${key}）：${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

/** 严格删除：失败抛 `E_STORAGE_WRITE`。 */
async function writeRemove(key: string): Promise<void> {
  try {
    await runtime().storageRemove(key);
  } catch (error) {
    throw new ScheduleStoreError(
      'E_STORAGE_WRITE',
      `删除定时任务存储失败（${key}）：${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

function parseJson(raw: string | null): unknown {
  if (!raw) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// 三档安全策略
// ---------------------------------------------------------------------------

/** 读取定时任务安全策略；缺失/非法值 fail-closed 回落 `deny`。 */
export async function getSchedulePolicy(): Promise<SchedulePolicy> {
  return runExclusive(() => getSchedulePolicyInner());
}

async function getSchedulePolicyInner(): Promise<SchedulePolicy> {
  return normalizeSchedulePolicy(await safeGet(StorageKey.schedulePolicy));
}

/** 写入安全策略；非法值同样 fail-closed 存为 `deny`。 */
export async function setSchedulePolicy(policy: unknown): Promise<SchedulePolicy> {
  return runExclusive(async () => {
    const normalized = normalizeSchedulePolicy(policy);
    await writeSet(StorageKey.schedulePolicy, normalized);
    return normalized;
  });
}

// ---------------------------------------------------------------------------
// 外部触发开关与安全 token
// ---------------------------------------------------------------------------

export interface ScheduleExternalTriggerConfig {
  enabled: boolean;
  token: string;
}

/** 生成 16 字节密码学随机 token（32 位 hex）；禁用 Math.random 兜底。 */
function generateToken(): string {
  const deps = runtime();
  let bytes: Uint8Array;
  if (deps.randomBytes) {
    bytes = deps.randomBytes(16);
  } else {
    const cryptoObj = (
      globalThis as { crypto?: { getRandomValues?: (arr: Uint8Array) => Uint8Array } }
    ).crypto;
    if (!cryptoObj || typeof cryptoObj.getRandomValues !== 'function') {
      throw new ScheduleStoreError('E_NO_CSPRNG', '缺少安全随机源，无法生成外部触发令牌');
    }
    const buf = new Uint8Array(16);
    cryptoObj.getRandomValues(buf);
    bytes = buf;
  }
  if (!bytes || bytes.length < 16) {
    throw new ScheduleStoreError('E_NO_CSPRNG', '安全随机源返回字节不足，拒绝生成弱令牌');
  }
  let out = '';
  for (let i = 0; i < 16; i += 1) out += (bytes[i]! & 0xff).toString(16).padStart(2, '0');
  return out;
}

function parseExternalTrigger(raw: string | null): ScheduleExternalTriggerConfig {
  const parsed = parseJson(raw);
  if (!parsed || typeof parsed !== 'object') return { enabled: false, token: '' };
  const record = parsed as Record<string, unknown>;
  const enabled = record.enabled === true;
  const token = typeof record.token === 'string' ? record.token.trim() : '';
  if (!enabled) return { enabled: false, token };
  return { enabled: token.length > 0, token };
}

/** 读取外部触发配置；损坏或未启用一律返回关闭态。 */
export async function getExternalTriggerConfig(): Promise<ScheduleExternalTriggerConfig> {
  return runExclusive(() => getExternalTriggerConfigInner());
}

async function getExternalTriggerConfigInner(): Promise<ScheduleExternalTriggerConfig> {
  return parseExternalTrigger(await safeGet(StorageKey.scheduleExternalTrigger));
}

/**
 * 更新外部触发开关/token。开启但无 token 时自动生成；token 显式传 null 清空。
 */
export async function setExternalTriggerConfig(patch: {
  enabled?: boolean;
  token?: string | null;
}): Promise<ScheduleExternalTriggerConfig> {
  return runExclusive(async () => {
    const current = await getExternalTriggerConfigInner();
    const enabled = patch.enabled ?? current.enabled;
    let token = patch.token !== undefined ? String(patch.token ?? '').trim() : current.token;
    if (enabled && !token) token = generateToken();
    const next: ScheduleExternalTriggerConfig = { enabled: enabled && token.length > 0, token };
    await writeSet(StorageKey.scheduleExternalTrigger, JSON.stringify(next));
    return next;
  });
}

/** 轮换外部触发安全 token（旧 token 立即失效）。 */
export async function rotateExternalTriggerToken(): Promise<ScheduleExternalTriggerConfig> {
  return runExclusive(async () => {
    const current = await getExternalTriggerConfigInner();
    const next: ScheduleExternalTriggerConfig = { enabled: current.enabled, token: generateToken() };
    await writeSet(StorageKey.scheduleExternalTrigger, JSON.stringify(next));
    return next;
  });
}

function constantTimeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

/** 校验外部触发 token：未开启或 token 不匹配一律拒绝。 */
export async function verifyExternalTriggerToken(token: string | null | undefined): Promise<boolean> {
  return runExclusive(async () => {
    if (typeof token !== 'string' || !token.trim()) return false;
    const config = await getExternalTriggerConfigInner();
    if (!config.enabled || !config.token) return false;
    return constantTimeEqual(token.trim(), config.token);
  });
}

// ---------------------------------------------------------------------------
// 常用私桩绑定 MAC
// ---------------------------------------------------------------------------

/** 读取已绑定常用私桩 MAC（规范化大写冒号分隔）；未绑定或非法返回 null。 */
export async function getBoundPileMac(): Promise<string | null> {
  return runExclusive(() => getBoundPileMacInner());
}

async function getBoundPileMacInner(): Promise<string | null> {
  return normalizePileMac(await safeGet(StorageKey.pileMac));
}

/** 绑定/解绑常用私桩 MAC；传 null/空串解绑，非法 MAC 拒绝写入。 */
export async function setBoundPileMac(mac: string | null | undefined): Promise<string | null> {
  return runExclusive(async () => {
    const raw = typeof mac === 'string' ? mac.trim() : '';
    if (!raw) {
      await writeRemove(StorageKey.pileMac);
      return null;
    }
    const normalized = normalizePileMac(raw);
    if (!normalized) {
      throw new ScheduleStoreError('E_INVALID_MAC', `蓝牙 MAC 地址格式非法：${raw}`);
    }
    await writeSet(StorageKey.pileMac, normalized);
    return normalized;
  });
}

// ---------------------------------------------------------------------------
// 定时任务 CRUD
// ---------------------------------------------------------------------------

interface ParsedTasks {
  tasks: ScheduleTask[];
  changed: boolean;
  /** 仅当原始数组所有条目都合法解析时才允许读路径回写，避免损坏条目被截断抹除。 */
  allValid: boolean;
}

/** 键序无关的稳定序列化，避免仅键顺序差异触发无意义回写。 */
function stableStringify(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableStringify(item)).join(',')}]`;
  }
  if (value && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    const keys = Object.keys(record)
      .filter((key) => record[key] !== undefined)
      .sort();
    return `{${keys
      .map((key) => `${JSON.stringify(key)}:${stableStringify(record[key])}`)
      .join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

/** 反序列化时逐条懒迁移旧结构；非法/损坏条目仅在内存跳过，不触发磁盘回写。 */
function parseTasks(raw: string | null): ParsedTasks {
  const parsed = parseJson(raw);
  if (!Array.isArray(parsed)) return { tasks: [], changed: false, allValid: false };
  const tasks: ScheduleTask[] = [];
  let changed = false;
  let allValid = true;
  for (const item of parsed) {
    const normalized = normalizeScheduleTask(item);
    if (!normalized) {
      allValid = false;
      continue;
    }
    if (stableStringify(normalized) !== stableStringify(item)) changed = true;
    tasks.push(normalized);
  }
  return { tasks, changed, allValid };
}

function validateTask(task: ScheduleTask, now: number): void {
  if (!task || typeof task !== 'object') {
    throw new ScheduleStoreError('E_INVALID_TASK', '定时任务数据非法');
  }
  if (typeof task.id !== 'string' || !task.id.trim()) {
    throw new ScheduleStoreError('E_INVALID_TASK', '定时任务缺少 id');
  }
  if (!isValidLegacyScheduleAlarmTaskId(task.id)) {
    throw new ScheduleStoreError('E_INVALID_TASK', '定时任务 id 不得使用 alarms.v2: 保留前缀');
  }
  const rawMode = (task as { mode?: unknown }).mode;
  if (rawMode !== 'rule' && rawMode !== 'agent') {
    throw new ScheduleStoreError('E_INVALID_TASK', `定时任务模式非法：${String(rawMode)}`);
  }
  validateTaskTrigger(task.trigger, now);
  const rawTask = task as unknown as Record<string, unknown>;
  if (rawTask.triggerExpr !== undefined) {
    const triggerExpr = validateTriggerExprJson(rawTask.triggerExpr);
    if (!triggerExpr.ok) {
      throw new ScheduleStoreError(
        'E_INVALID_TRIGGER',
        `${triggerExpr.code}：${triggerExpr.message}`,
      );
    }
  }
  if (rawTask.guards !== undefined && normalizeScheduleGuards(rawTask.guards) === null) {
    throw new ScheduleStoreError('E_INVALID_TASK', '定时任务 guards 结构非法');
  }
  if (rawTask.conditionExpr !== undefined) {
    const conditionExpr = validateConditionExprJson(rawTask.conditionExpr);
    if (!conditionExpr.ok) {
      throw new ScheduleStoreError(
        'E_INVALID_TASK',
        `限制条件结构非法（${conditionExpr.code}）：${conditionExpr.message}`,
      );
    }
  }
  if (task.mode === 'rule') {
    if (!Array.isArray(task.actions)) {
      throw new ScheduleStoreError('E_INVALID_TASK', '固定规则缺少动作列表');
    }
    for (const action of task.actions) {
      if (
        !action ||
        typeof action !== 'object' ||
        Array.isArray(action) ||
        typeof action.commandId !== 'string' ||
        !action.commandId.trim()
      ) {
        throw new ScheduleStoreError('E_INVALID_TASK', '固定规则动作缺少有效 commandId');
      }
    }
    const waitCheck = validateScheduleActionWaits(task.actions);
    if (!waitCheck.ok) {
      throw new ScheduleStoreError('E_INVALID_WAIT', waitCheck.reason ?? '步间等待不合法');
    }
    return;
  }
  if (task.mode === 'agent' && (typeof task.prompt !== 'string' || !task.prompt.trim())) {
    throw new ScheduleStoreError('E_INVALID_TASK', 'AI 定时任务缺少提示词');
  }
}

function validateTaskTrigger(trigger: ScheduleTask['trigger'], now: number): void {
  if (!trigger || typeof trigger !== 'object') {
    throw new ScheduleStoreError('E_INVALID_TRIGGER', '定时任务缺少触发配置');
  }
  const kind = trigger.kind;
  if (kind === 'once') {
    throw new ScheduleStoreError('E_INVALID_TRIGGER', '旧版一次性任务（once）已停用，禁止新建或保存');
  }
  if (kind === 'cron') {
    if (trigger.time !== undefined || trigger.weekdays !== undefined) {
      throw new ScheduleStoreError('E_INVALID_TRIGGER', 'Cron 触发不能同时设置 time 或 weekdays');
    }
    const expr = typeof trigger.expr === 'string' ? trigger.expr.trim() : '';
    if (!expr) {
      throw new ScheduleStoreError('E_INVALID_CRON', 'Cron 表达式不能为空');
    }
    const parsed = parseCronExpression(expr);
    if (!parsed.ok) {
      throw new ScheduleStoreError('E_INVALID_CRON', `${parsed.code}：${parsed.message}`);
    }
    if (nextCronTriggerAt(expr, now) === null) {
      throw new ScheduleStoreError('E_INVALID_CRON', 'E_CRON_NO_OCCURRENCE：Cron 表达式在 8 年内没有可触发时刻');
    }
    return;
  }
  if (kind !== 'daily' && kind !== 'workdays' && kind !== 'weekends' && kind !== 'custom') {
    throw new ScheduleStoreError('E_INVALID_TRIGGER', `触发方式非法：${String(kind)}`);
  }
  if (trigger.expr !== undefined) {
    throw new ScheduleStoreError('E_INVALID_TRIGGER', '仅 Cron 触发允许 expr');
  }
  if (typeof trigger.time !== 'string' || !/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(trigger.time)) {
    throw new ScheduleStoreError('E_INVALID_TRIGGER', '触发时间必须为 HH:mm（24 小时制）');
  }
  if (kind === 'custom') {
    const days = trigger.weekdays;
    if (
      !Array.isArray(days) ||
      days.length === 0 ||
      days.some((day) => !Number.isInteger(day) || day < 0 || day > 6)
    ) {
      throw new ScheduleStoreError('E_INVALID_TRIGGER', '自定义触发必须提供 0–6 的星期列表');
    }
  } else if (trigger.weekdays !== undefined) {
    throw new ScheduleStoreError('E_INVALID_TRIGGER', '仅 custom 触发允许 weekdays');
  }
}

/** 列出全部定时任务（按存储顺序）。 */
export async function listScheduleTasks(): Promise<ScheduleTask[]> {
  return runExclusive(() => listScheduleTasksInner());
}

async function listScheduleTasksInner(): Promise<ScheduleTask[]> {
  const raw = await safeGet(StorageKey.scheduleTasks);
  const { tasks, changed, allValid } = parseTasks(raw);
  if (changed && allValid && raw !== null) {
    // 懒迁移：仅在所有条目均合法且确实发生归一化补全时回写；写失败不阻塞读取。
    try {
      await writeSet(StorageKey.scheduleTasks, JSON.stringify(tasks));
    } catch {
      // 保持内存中的归一化结果，下一次成功写入时再落盘。
    }
  }
  return tasks;
}

/** 按 id 读取单条定时任务。 */
export async function getScheduleTask(id: string): Promise<ScheduleTask | null> {
  return runExclusive(async () => {
    const tasks = await listScheduleTasksInner();
    return tasks.find((task) => task.id === id) ?? null;
  });
}

/** 新建/更新定时任务（校验短等待约束；非法抛 `ScheduleStoreError`）。 */
export async function saveScheduleTask(task: ScheduleTask): Promise<ScheduleTask> {
  return runExclusive(async () => {
    const now = runtime().now();
    validateTask(task, now);
    const normalized = normalizeScheduleTask(task);
    if (!normalized) {
      throw new ScheduleStoreError('E_INVALID_TASK', '定时任务结构非法');
    }
    const stored = JSON.parse(JSON.stringify(normalized)) as ScheduleTask;
    if (!Number.isFinite(stored.createdAt)) stored.createdAt = now;
    if (!Number.isFinite(stored.updatedAt)) stored.updatedAt = now;
    const tasks = await listScheduleTasksInner();
    const index = tasks.findIndex((item) => item.id === stored.id);
    const previous = index >= 0 ? tasks[index]! : null;
    if (index >= 0) tasks[index] = stored;
    else tasks.push(stored);
    await writeSet(StorageKey.scheduleTasks, JSON.stringify(tasks));
    if (previous && taskGrantRelevantChanged(previous, stored)) {
      revokeScheduleGrants({ taskId: stored.id });
    }
    return stored;
  });
}

/** 删除定时任务并撤销该任务的在途授权。 */
export async function deleteScheduleTask(id: string): Promise<boolean> {
  return runExclusive(async () => {
    const tasks = await listScheduleTasksInner();
    const next = tasks.filter((task) => task.id !== id);
    const removed = next.length !== tasks.length;
    if (removed) {
      await writeSet(StorageKey.scheduleTasks, JSON.stringify(next));
      revokeScheduleGrants({ taskId: id });
    }
    return removed;
  });
}

// ---------------------------------------------------------------------------
// 槽位幂等（防 Doze 恢复重复补发）
// ---------------------------------------------------------------------------

const SLOT_RETENTION_MS = SCHEDULE_LOG_RETENTION_DAYS * 24 * 3600_000;

/** 无碰撞槽位键：无 triggerId 保持旧 3 元组；有 triggerId 使用 T0 同构 4 元组。 */
function slotKey(
  taskId: string,
  slot: string,
  vin: string,
  triggerId?: string | null,
): string {
  const id = typeof triggerId === 'string' ? triggerId.trim() : '';
  if (id) {
    return (
      encodeScheduleSlotKeyV2({ taskId, slot, vin, triggerId: id }) ??
      JSON.stringify([taskId, slot, vin, id])
    );
  }
  return (
    encodeScheduleSlotKeyV1({ taskId, slot, vin }) ??
    JSON.stringify([taskId, slot, vin])
  );
}

/** 旧 3 元组与 `default` 4 元组双向兼容：同一任务的缺省触发器不得双键重复触发。 */
function compatSlotKeys(
  taskId: string,
  slot: string,
  vin: string,
  triggerId?: string | null,
): string[] {
  const primary = slotKey(taskId, slot, vin, triggerId);
  const trimmed = typeof triggerId === 'string' ? triggerId.trim() : '';
  if (trimmed && trimmed !== SCHEDULE_DEFAULT_TRIGGER_ID) return [primary];
  const legacy = slotKey(taskId, slot, vin);
  const defaultV2 = slotKey(taskId, slot, vin, SCHEDULE_DEFAULT_TRIGGER_ID);
  return [...new Set([primary, legacy, defaultV2])];
}

/** 任务更新是否影响在途授权（禁用 / 模式 / 动作 / 提示词变化）。 */
function taskGrantRelevantChanged(previous: ScheduleTask, next: ScheduleTask): boolean {
  if (previous.mode !== next.mode) return true;
  if (previous.enabled !== false && next.enabled === false) return true;
  const prevActions = previous.mode === 'rule' ? previous.actions : null;
  const nextActions = next.mode === 'rule' ? next.actions : null;
  if (JSON.stringify(prevActions) !== JSON.stringify(nextActions)) return true;
  const prevPrompt = previous.mode === 'agent' ? previous.prompt : '';
  const nextPrompt = next.mode === 'agent' ? next.prompt : '';
  if (prevPrompt !== nextPrompt) return true;
  return false;
}

function parseSlots(raw: string | null): Record<string, number> {
  const parsed = parseJson(raw);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
  const out: Record<string, number> = {};
  for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
    if (typeof value === 'number' && Number.isFinite(value)) out[key] = value;
  }
  return out;
}

/**
 * 认领一个执行槽位（`taskId + slot + vin`）。
 *
 * 首次认领返回 true；同一槽位重复触发（Doze 恢复补发、重复广播）返回 false，调用方应跳过。
 */
export async function claimScheduleSlot(input: {
  taskId: string;
  slot: string;
  vin: string;
  triggerId?: string;
}): Promise<boolean> {
  return runExclusive(async () => {
    const now = runtime().now();
    const slots = parseSlots(await safeGet(StorageKey.scheduleSlots));
    const taskId = String(input.taskId);
    const slot = String(input.slot);
    const vin = String(input.vin);
    const key = slotKey(taskId, slot, vin, input.triggerId);
    const compatKeys = compatSlotKeys(taskId, slot, vin, input.triggerId);
    const cutoff = now - SLOT_RETENTION_MS;
    for (const [existingKey, claimedAt] of Object.entries(slots)) {
      if (claimedAt < cutoff) delete slots[existingKey];
    }
    if (compatKeys.some((candidate) => slots[candidate] !== undefined)) return false;
    slots[key] = now;
    await writeSet(StorageKey.scheduleSlots, JSON.stringify(slots));
    return true;
  });
}

/** 查询槽位是否已被认领（不修改存储；超过 7 天视为已释放）。 */
export async function isScheduleSlotClaimed(input: {
  taskId: string;
  slot: string;
  vin: string;
  triggerId?: string;
}): Promise<boolean> {
  return runExclusive(async () => {
    const now = runtime().now();
    const slots = parseSlots(await safeGet(StorageKey.scheduleSlots));
    const taskId = String(input.taskId);
    const slot = String(input.slot);
    const vin = String(input.vin);
    return compatSlotKeys(taskId, slot, vin, input.triggerId).some((candidate) => {
      const claimedAt = slots[candidate];
      return claimedAt !== undefined && claimedAt >= now - SLOT_RETENTION_MS;
    });
  });
}

// ---------------------------------------------------------------------------
// 脱敏日志环（200 条 / 7 天）
// ---------------------------------------------------------------------------

/**
 * 键值感知擦除：同时覆盖 JSON 引号键（`"bleKey":"..."`）、裸键与
 * `key=value` / `key value`，值支持带空格的双/单引号串与未引号 token。
 */
function scrubKeyedValues(text: string, keyPattern: string, label: (key: string) => string): string {
  const re = new RegExp(
    `(?:(?:"|')(${keyPattern})(?:"|')\\s*[:=]?\\s*|\\b(${keyPattern})\\b\\s*[:=]?\\s*)` +
      `(?:"(?:[^"\\\\]|\\\\.)*"|'(?:[^'\\\\]|\\\\.)*'|[^\\s,;}\\]]+)`,
    'gi',
  );
  return text.replace(re, (_match, quotedKey: string | undefined, bareKey: string | undefined) =>
    label(String(quotedKey ?? bareKey ?? '')),
  );
}

/** 额外擦除：通用蓝牙密钥键名、`XPBKTH` base64 密钥、带空格引号值、空格分隔 API Key 与裸经纬度对。 */
function scrubExtraSensitive(text: string): string {
  let out = text;
  out = scrubKeyedValues(
    out,
    'ble[ _-]?key|bluetooth[ _-]?key|link[ _-]?key|pair[ _-]?key|secret[ _-]?key|private[ _-]?key|auth[ _-]?key|session[ _-]?key|hmac[ _-]?key|key[ _-]?mac',
    () => 'blekey:***',
  );
  // 不依赖 `\b` 前边界：`XPBKTH` 可能紧贴其他 base64 字符/引号。
  out = out.replace(/XPBKTH[A-Za-z0-9+/=_-]+/g, 'blekey:***');
  // 仅擦除精确 32/64 位独立 hex 密钥（16/32 字节），不使用过宽的 `[hex]{32,}`
  // 以免误伤正常 BLE 帧等长 hex。
  out = out.replace(
    /(?<![0-9A-Za-z])(?:[0-9A-Fa-f]{64}|[0-9A-Fa-f]{32})(?![0-9A-Za-z])/g,
    'blekey:***',
  );
  out = scrubKeyedValues(out, 'ssid|wifi[ _-]?ssid|wifi[ _-]?name', () => 'ssid:***');
  out = scrubKeyedValues(out, 'api[ _-]?key', () => 'apikey:***');
  out = scrubKeyedValues(
    out,
    'lat|latitude|lng|lon|longitude',
    (key) => `${key.toLowerCase()}:***`,
  );
  // 裸经纬度对（合法范围且 ≥3 位小数，避免误伤普通版本号/金额）。
  out = out.replace(
    /(-?\d{1,3}\.\d{3,})\s*[,，]\s*(-?\d{1,3}\.\d{3,})/g,
    (match, latRaw: string, lonRaw: string) => {
      const first = Number(latRaw);
      const second = Number(lonRaw);
      if (!Number.isFinite(first) || !Number.isFinite(second)) return match;
      const validLatLon =
        first >= -90 && first <= 90 && second >= -180 && second <= 180;
      const validLonLat =
        first >= -180 && first <= 180 && second >= -90 && second <= 90;
      if (!validLatLon && !validLonLat) return match;
      return 'coord:***';
    },
  );
  return out;
}

function redactText(value: unknown): string {
  const raw = typeof value === 'string' ? value : value == null ? '' : String(value);
  if (!raw) return '';
  return scrubExtraSensitive(ensureRedactor().text(raw));
}

let logSeq = 0;

function normalizeLogStatus(raw: unknown): ScheduleRunStatus {
  return raw === 'success' || raw === 'skipped' || raw === 'needs_confirmation' || raw === 'failed'
    ? raw
    : 'failed';
}

function normalizeStepStatus(raw: unknown): ScheduleRunStep['status'] {
  return raw === 'success' || raw === 'skipped' || raw === 'failed' || raw === 'pending'
    ? raw
    : 'failed';
}

function normalizeMode(raw: unknown): ScheduleMode {
  return raw === 'agent' ? 'agent' : 'rule';
}

function normalizeTriggerSource(raw: unknown): ScheduleTriggerSource {
  return typeof raw === 'string' &&
    (SCHEDULE_TRIGGER_SOURCES as readonly string[]).includes(raw)
    ? (raw as ScheduleTriggerSource)
    : 'manual';
}

/** 白名单重建 + 全字段脱敏：任何多余字段一律丢弃，绝不落盘明文敏感信息。 */
function buildLogEntry(input: ScheduleRunLog, now: number): ScheduleRunLog {
  const steps: ScheduleRunStep[] = Array.isArray(input.steps)
    ? input.steps.slice(0, 32).map((step) => {
        const clean: ScheduleRunStep = {
          commandId: redactText(step?.commandId),
          status: normalizeStepStatus(step?.status),
        };
        if (step?.detail !== undefined) clean.detail = redactText(step.detail);
        return clean;
      })
    : [];
  const entry: ScheduleRunLog = {
    id:
      typeof input.id === 'string' && input.id.trim()
        ? redactText(input.id)
        : `log_${now.toString(36)}_${(logSeq += 1).toString(36)}`,
    taskId: redactText(input.taskId),
    taskTitle: redactText(input.taskTitle),
    mode: normalizeMode(input.mode),
    triggerSource: normalizeTriggerSource(input.triggerSource),
    slot: redactText(input.slot),
    status: normalizeLogStatus(input.status),
    steps,
    durationMs: typeof input.durationMs === 'number' && Number.isFinite(input.durationMs)
      ? Math.max(0, input.durationMs)
      : 0,
    redactedSummary: redactText(input.redactedSummary),
    createdAt:
      typeof input.createdAt === 'number' && Number.isFinite(input.createdAt)
        ? input.createdAt
        : now,
  };
  if (typeof input.triggerId === 'string' && input.triggerId.trim()) {
    entry.triggerId = redactText(input.triggerId.trim());
  }
  if (input.skippedReason !== undefined) entry.skippedReason = redactText(input.skippedReason);
  if (input.errorCode !== undefined) entry.errorCode = redactText(input.errorCode);
  if (input.pendingAction !== undefined) entry.pendingAction = redactText(input.pendingAction);
  const pendingArgs = sanitizeSchedulePendingArgs(input.pendingActionArgs);
  if (pendingArgs) entry.pendingActionArgs = pendingArgs;
  if (typeof input.pendingResolvedAt === 'number' && Number.isFinite(input.pendingResolvedAt)) {
    entry.pendingResolvedAt = input.pendingResolvedAt;
  }
  if (
    input.pendingOutcome === 'confirmed' ||
    input.pendingOutcome === 'dismissed' ||
    input.pendingOutcome === 'expired'
  ) {
    entry.pendingOutcome = input.pendingOutcome;
  }
  return entry;
}

function parseLogs(raw: string | null): ScheduleRunLog[] {
  const parsed = parseJson(raw);
  if (!Array.isArray(parsed)) return [];
  return parsed.filter(
    (item): item is ScheduleRunLog =>
      !!item && typeof item === 'object' && typeof (item as ScheduleRunLog).id === 'string',
  );
}

/**
 * 追加一条执行日志：强过 `createRedactor`、白名单重建、自动裁剪到 ≤200 条且仅保留 7 天。
 */
export async function appendScheduleLog(input: ScheduleRunLog): Promise<ScheduleRunLog> {
  return runExclusive(async () => {
    const now = runtime().now();
    const entry = buildLogEntry(input, now);
    const cutoff = now - SCHEDULE_LOG_RETENTION_DAYS * 24 * 3600_000;
    if (entry.createdAt < cutoff) {
      throw new ScheduleStoreError('E_LOG_EXPIRED', '日志已超过 7 天保留窗口，跳过落盘');
    }
    const existing = parseLogs(await safeGet(StorageKey.scheduleLogs));
    const merged = [...existing, entry].filter((log) => log.createdAt >= cutoff);
    const trimmed = merged.slice(-SCHEDULE_MAX_LOGS);
    await writeSet(StorageKey.scheduleLogs, JSON.stringify(trimmed));
    return entry;
  });
}

export interface ScheduleLogUpdate {
  status?: ScheduleRunStatus;
  steps?: ScheduleRunStep[];
  skippedReason?: string;
  errorCode?: string;
  redactedSummary?: string;
  pendingOutcome?: SchedulePendingOutcome;
  pendingResolvedAt?: number;
}

/** 更新指定日志的状态/待确认处置标记（用于人工确认结果回写与防重放）。 */
export async function updateScheduleLog(
  id: string,
  patch: ScheduleLogUpdate,
): Promise<ScheduleRunLog | null> {
  return runExclusive(async () => {
    const logs = parseLogs(await safeGet(StorageKey.scheduleLogs));
    const index = logs.findIndex((log) => log.id === id);
    if (index < 0) return null;
    const current = logs[index]!;
    const merged = buildLogEntry(
      {
        ...current,
        ...(patch.status !== undefined ? { status: patch.status } : {}),
        ...(patch.steps !== undefined ? { steps: patch.steps } : {}),
        ...(patch.skippedReason !== undefined ? { skippedReason: patch.skippedReason } : {}),
        ...(patch.errorCode !== undefined ? { errorCode: patch.errorCode } : {}),
        ...(patch.redactedSummary !== undefined ? { redactedSummary: patch.redactedSummary } : {}),
        ...(patch.pendingOutcome !== undefined ? { pendingOutcome: patch.pendingOutcome } : {}),
        ...(patch.pendingResolvedAt !== undefined
          ? { pendingResolvedAt: patch.pendingResolvedAt }
          : {}),
      },
      runtime().now(),
    );
    logs[index] = merged;
    await writeSet(StorageKey.scheduleLogs, JSON.stringify(logs));
    return merged;
  });
}

/** 列出执行日志（按写入顺序，旧的在前；仅返回 7 天窗口内记录）。 */
export async function listScheduleLogs(): Promise<ScheduleRunLog[]> {
  return runExclusive(() => listScheduleLogsInner());
}

async function listScheduleLogsInner(): Promise<ScheduleRunLog[]> {
  const now = runtime().now();
  const cutoff = now - SCHEDULE_LOG_RETENTION_DAYS * 24 * 3600_000;
  return parseLogs(await safeGet(StorageKey.scheduleLogs)).filter(
    (log) => log.createdAt >= cutoff,
  );
}

/** 清空执行日志。 */
export async function clearScheduleLogs(): Promise<void> {
  return runExclusive(async () => {
    await writeRemove(StorageKey.scheduleLogs);
  });
}

// ---------------------------------------------------------------------------
// 车辆代次 epoch 与授权撤销
// ---------------------------------------------------------------------------

/** 读取当前车辆/账号代次 epoch；缺失或非法返回 0。 */
export async function getScheduleEpoch(): Promise<number> {
  return runExclusive(() => getScheduleEpochInner());
}

async function getScheduleEpochInner(): Promise<number> {
  const raw = await safeGet(StorageKey.scheduleEpoch);
  const value = raw == null ? 0 : Number(raw);
  return Number.isFinite(value) && value >= 0 ? Math.floor(value) : 0;
}

/**
 * 递增代次并立即撤销全部在途定时任务授权（切车/登出调用）。
 *
 * 旧 epoch 的 `ScheduleGrant` 在递增后校验必然失败；同时记录撤销审计时间戳。
 */
export async function bumpScheduleEpoch(reason: 'vehicle_switch' | 'logout' | string = 'vehicle_switch'): Promise<number> {
  return runExclusive(async () => {
    const current = await getScheduleEpochInner();
    const next = current + 1;
    // 先立即撤销在途授权（即便随后写盘失败也已 fail-closed）。
    revokeAllScheduleGrants();
    await writeSet(StorageKey.scheduleEpoch, String(next));
    const raw = await safeGet(StorageKey.scheduleRevocations);
    const parsed = parseJson(raw);
    const list = Array.isArray(parsed)
      ? (parsed as Array<Record<string, unknown>>).filter((item) => item && typeof item === 'object')
      : [];
    list.push({ epoch: next, reason: String(reason), at: runtime().now() });
    await writeSet(StorageKey.scheduleRevocations, JSON.stringify(list.slice(-20)));
    return next;
  });
}

// ---------------------------------------------------------------------------
// 测试接缝
// ---------------------------------------------------------------------------

/** 测试专用：注入依赖（传 null 还原默认）。 */
export function __setScheduleStoreDepsForTest(deps: Partial<ScheduleStoreDeps> | null): void {
  depsOverride = deps;
  redactorInstance = null;
  if (!deps) nativeHostCache = undefined;
}

/** 测试专用：清空模块级内存态（队列/脱敏器缓存），不触碰注入的假存储内容。 */
export function __resetScheduleStoreForTest(): void {
  opQueue = Promise.resolve();
  redactorInstance = null;
  logSeq = 0;
}
