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
  normalizePileMac,
  normalizeSchedulePolicy,
  validateScheduleActionWaits,
  type ScheduleMode,
  type SchedulePolicy,
  type ScheduleRunLog,
  type ScheduleRunStatus,
  type ScheduleRunStep,
  type ScheduleTask,
  type ScheduleTriggerSource,
} from '@xpeng/protocol/src/schedule-contracts.ts';
import { StorageKey } from './storage-keys.ts';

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
  const host = override ? null : loadNativeHost();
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

async function safeSet(key: string, value: string): Promise<void> {
  try {
    await runtime().storageSet(key, value);
  } catch {
    // 存储失败静默：读路径回落安全默认值（策略 deny / 空列表），不阻断后台执行器。
  }
}

async function safeRemove(key: string): Promise<void> {
  try {
    await runtime().storageRemove(key);
  } catch {
    // 同上。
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
    await safeSet(StorageKey.schedulePolicy, normalized);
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

function generateToken(): string {
  let out = '';
  while (out.length < 32) {
    out += Math.floor(Math.random() * 0x100000000)
      .toString(16)
      .padStart(8, '0');
  }
  return out.slice(0, 32);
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
    await safeSet(StorageKey.scheduleExternalTrigger, JSON.stringify(next));
    return next;
  });
}

/** 轮换外部触发安全 token（旧 token 立即失效）。 */
export async function rotateExternalTriggerToken(): Promise<ScheduleExternalTriggerConfig> {
  return runExclusive(async () => {
    const current = await getExternalTriggerConfigInner();
    const next: ScheduleExternalTriggerConfig = { enabled: current.enabled, token: generateToken() };
    await safeSet(StorageKey.scheduleExternalTrigger, JSON.stringify(next));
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
      await safeRemove(StorageKey.pileMac);
      return null;
    }
    const normalized = normalizePileMac(raw);
    if (!normalized) {
      throw new ScheduleStoreError('E_INVALID_MAC', `蓝牙 MAC 地址格式非法：${raw}`);
    }
    await safeSet(StorageKey.pileMac, normalized);
    return normalized;
  });
}

// ---------------------------------------------------------------------------
// 定时任务 CRUD
// ---------------------------------------------------------------------------

function parseTasks(raw: string | null): ScheduleTask[] {
  const parsed = parseJson(raw);
  if (!Array.isArray(parsed)) return [];
  return parsed.filter(
    (item): item is ScheduleTask =>
      !!item &&
      typeof item === 'object' &&
      typeof (item as ScheduleTask).id === 'string' &&
      ((item as ScheduleTask).mode === 'rule' || (item as ScheduleTask).mode === 'agent'),
  );
}

function validateTask(task: ScheduleTask): void {
  if (!task || typeof task !== 'object') {
    throw new ScheduleStoreError('E_INVALID_TASK', '定时任务数据非法');
  }
  if (typeof task.id !== 'string' || !task.id.trim()) {
    throw new ScheduleStoreError('E_INVALID_TASK', '定时任务缺少 id');
  }
  if (task.mode === 'rule') {
    if (!Array.isArray(task.actions)) {
      throw new ScheduleStoreError('E_INVALID_TASK', '固定规则缺少动作列表');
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

/** 列出全部定时任务（按存储顺序）。 */
export async function listScheduleTasks(): Promise<ScheduleTask[]> {
  return runExclusive(() => listScheduleTasksInner());
}

async function listScheduleTasksInner(): Promise<ScheduleTask[]> {
  return parseTasks(await safeGet(StorageKey.scheduleTasks));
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
    validateTask(task);
    const now = runtime().now();
    const stored = JSON.parse(JSON.stringify(task)) as ScheduleTask;
    if (!Number.isFinite(stored.createdAt)) stored.createdAt = now;
    if (!Number.isFinite(stored.updatedAt)) stored.updatedAt = now;
    const tasks = await listScheduleTasksInner();
    const index = tasks.findIndex((item) => item.id === stored.id);
    if (index >= 0) tasks[index] = stored;
    else tasks.push(stored);
    await safeSet(StorageKey.scheduleTasks, JSON.stringify(tasks));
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
      await safeSet(StorageKey.scheduleTasks, JSON.stringify(next));
      revokeScheduleGrants({ taskId: id });
    }
    return removed;
  });
}

// ---------------------------------------------------------------------------
// 槽位幂等（防 Doze 恢复重复补发）
// ---------------------------------------------------------------------------

const SLOT_RETENTION_MS = SCHEDULE_LOG_RETENTION_DAYS * 24 * 3600_000;

function slotKey(taskId: string, slot: string, vin: string): string {
  return `${taskId}|${slot}|${vin}`;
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
}): Promise<boolean> {
  return runExclusive(async () => {
    const now = runtime().now();
    const slots = parseSlots(await safeGet(StorageKey.scheduleSlots));
    const key = slotKey(String(input.taskId), String(input.slot), String(input.vin));
    const cutoff = now - SLOT_RETENTION_MS;
    for (const [existingKey, claimedAt] of Object.entries(slots)) {
      if (claimedAt < cutoff) delete slots[existingKey];
    }
    if (slots[key] !== undefined) return false;
    slots[key] = now;
    await safeSet(StorageKey.scheduleSlots, JSON.stringify(slots));
    return true;
  });
}

/** 查询槽位是否已被认领（不修改存储）。 */
export async function isScheduleSlotClaimed(input: {
  taskId: string;
  slot: string;
  vin: string;
}): Promise<boolean> {
  return runExclusive(async () => {
    const slots = parseSlots(await safeGet(StorageKey.scheduleSlots));
    return slots[slotKey(String(input.taskId), String(input.slot), String(input.vin))] !== undefined;
  });
}

// ---------------------------------------------------------------------------
// 脱敏日志环（200 条 / 7 天）
// ---------------------------------------------------------------------------

/** 额外擦除：通用蓝牙密钥键名、裸 hex 密钥、`XPBKTH` base64 密钥（redactor.text 之外兜底）。 */
function scrubExtraSensitive(text: string): string {
  let out = text;
  out = out.replace(
    /\b(?:bleKey|ble_key|bluetoothKey|bluetooth_key|linkKey|link_key|pairKey|pair_key|secretKey|secret_key|privateKey|private_key)\b\s*[:=]?\s*["']?[^"'\s,;]+["']?/gi,
    'blekey:***',
  );
  out = out.replace(/\bXPBKTH[A-Za-z0-9+/=_-]+/g, 'blekey:***');
  out = out.replace(/\b[0-9A-Fa-f]{32,}\b/g, 'blekey:***');
  out = out.replace(
    /\b(?:ssid|wifiSsid|wifiName|wifi_name)\b\s*[:=]?\s*["']?[^"'\s,;]+["']?/gi,
    'ssid:***',
  );
  out = out.replace(
    /\b(lat|latitude|lng|lon|longitude)\b\s*[:=]?\s*-?\d+(?:\.\d+)?/gi,
    '$1:***',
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
  return raw === 'alarm' || raw === 'external' || raw === 'manual' ? raw : 'manual';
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
  if (input.skippedReason !== undefined) entry.skippedReason = redactText(input.skippedReason);
  if (input.errorCode !== undefined) entry.errorCode = redactText(input.errorCode);
  if (input.pendingAction !== undefined) entry.pendingAction = redactText(input.pendingAction);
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
    const existing = parseLogs(await safeGet(StorageKey.scheduleLogs));
    const cutoff = now - SCHEDULE_LOG_RETENTION_DAYS * 24 * 3600_000;
    const merged = [...existing, entry].filter((log) => log.createdAt >= cutoff);
    const trimmed = merged.slice(-SCHEDULE_MAX_LOGS);
    await safeSet(StorageKey.scheduleLogs, JSON.stringify(trimmed));
    return entry;
  });
}

/** 列出执行日志（按写入顺序，旧的在前）。 */
export async function listScheduleLogs(): Promise<ScheduleRunLog[]> {
  return runExclusive(() => listScheduleLogsInner());
}

async function listScheduleLogsInner(): Promise<ScheduleRunLog[]> {
  return parseLogs(await safeGet(StorageKey.scheduleLogs));
}

/** 清空执行日志。 */
export async function clearScheduleLogs(): Promise<void> {
  return runExclusive(async () => {
    await safeRemove(StorageKey.scheduleLogs);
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
    await safeSet(StorageKey.scheduleEpoch, String(next));
    revokeAllScheduleGrants();
    const raw = await safeGet(StorageKey.scheduleRevocations);
    const parsed = parseJson(raw);
    const list = Array.isArray(parsed)
      ? (parsed as Array<Record<string, unknown>>).filter((item) => item && typeof item === 'object')
      : [];
    list.push({ epoch: next, reason: String(reason), at: runtime().now() });
    await safeSet(StorageKey.scheduleRevocations, JSON.stringify(list.slice(-20)));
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
