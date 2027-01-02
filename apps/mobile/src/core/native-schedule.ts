/**
 * 定时任务原生调度桥（Issue #63 / Sub-2）。
 *
 * 独立封装 `XpengSchedule` 原生模块，不修改 `native.ts`；实现 `#62` 的
 * `NativeScheduleBridge`，并提供基于原生 `java.security.SecureRandom` 的 CSPRNG 兜底：
 * Android Hermes 无 `crypto.getRandomValues` 时由 `installNativeScheduleCsprng` 注入
 * `schedule-store.ts`，原生与 Web Crypto 均不可用时 fail-closed 抛 `E_NO_CSPRNG`。
 */
import type { NativeScheduleBridge } from '@xpeng/protocol';
import { ScheduleStoreError, __setScheduleStoreDepsForTest } from './schedule-store.ts';

export interface ScheduleAlarmInput {
  taskId: string;
  triggerAt: number;
  slot: string;
  title?: string;
  vin?: string;
  uid?: string;
  triggerKind?: string;
  time?: string;
  /** `triggerKind === 'cron'` 时必填：标准 5 段 Cron 表达式。 */
  cronExpr?: string;
  weekdays?: number[];
  powerSaving?: boolean;
  enabled?: boolean;
}

export interface ScheduleNotifyInput {
  taskId: string;
  title: string;
  body: string;
  logId?: string;
  confirm?: boolean;
}

export interface ScheduleReliabilityStatus {
  exactAlarmAllowed: boolean;
  canScheduleExactAlarms: boolean;
  notificationPermissionGranted: boolean;
  notificationsEnabled: boolean;
  batteryOptimizationIgnored: boolean;
  notificationsUsable: boolean;
  onTimeCapable: boolean;
  level: 'ok' | 'degraded' | 'blocked';
}

export interface ScheduleNotifyResult {
  posted: boolean;
  status: string;
}

export interface SchedulePendingDeepLink {
  taskId: string;
  confirm: boolean;
  enqueuedAt: number;
  token?: string;
  logId?: string;
}

export interface ScheduleAlarmSyncResult {
  scheduled: number;
  exact: number;
  inexact: number;
  failed: number;
  removed: number;
  degraded: boolean;
}

interface ScheduleNativeModule {
  syncAlarms(alarms: Array<Record<string, unknown>>): Promise<ScheduleAlarmSyncResult | null>;
  upsertAlarm?(alarm: Record<string, unknown>): Promise<ScheduleAlarmSyncResult | null>;
  cancelAlarm(taskId: string): Promise<boolean>;
  cancelAllAlarms(): Promise<number>;
  getReliabilityStatus(): Promise<ScheduleReliabilityStatus | null>;
  openExactAlarmSettings(): Promise<boolean>;
  openBatterySettings(): Promise<boolean>;
  openNotificationSettings(): Promise<boolean>;
  notify(
    taskId: string,
    title: string,
    body: string,
    logId: string | null,
    confirm: boolean,
  ): Promise<ScheduleNotifyResult | null>;
  cancelNotification?(taskId: string): Promise<void>;
  consumePendingDeepLink(): Promise<SchedulePendingDeepLink | null>;
  generateSecureToken?(): string;
  randomBytesHex?(byteLength: number): string;
}

declare function require(id: string): unknown;

let nativeResolverOverride: (() => ScheduleNativeModule | null) | null = null;

/** 仅测试用：注入原生模块解析器（传 null 还原默认惰性解析）。 */
export function __setScheduleNativeForTest(
  resolver: (() => ScheduleNativeModule | null) | null,
): void {
  nativeResolverOverride = resolver;
}

/** 惰性解析原生模块：Node 单测/非 Android/未链接时返回 null，不崩溃。 */
export function resolveScheduleNative(): ScheduleNativeModule | null {
  if (nativeResolverOverride) return nativeResolverOverride();
  try {
    if (typeof require !== 'function') return null;
    const rn = require('react-native') as {
      NativeModules?: { XpengSchedule?: ScheduleNativeModule };
    };
    return rn.NativeModules?.XpengSchedule ?? null;
  } catch {
    return null;
  }
}

const HEX_RE = /^[0-9a-f]+$/i;
const TOKEN_HEX_RE = /^[0-9a-f]{32}$/;
const MAX_RANDOM_BYTES = 1024;

function assertByteLength(byteLength: number): void {
  if (!Number.isInteger(byteLength) || byteLength <= 0 || byteLength > MAX_RANDOM_BYTES) {
    throw new ScheduleStoreError('E_INVALID_RANDOM_LENGTH', `随机字节长度非法：${String(byteLength)}`);
  }
}

function hexToBytes(hex: string, expectedLength: number): Uint8Array | null {
  if (typeof hex !== 'string') return null;
  const clean = hex.trim();
  if (clean.length !== expectedLength * 2 || !HEX_RE.test(clean)) return null;
  const out = new Uint8Array(expectedLength);
  for (let i = 0; i < expectedLength; i += 1) {
    out[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

function bytesToHex(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.length; i += 1) {
    out += (bytes[i]! & 0xff).toString(16).padStart(2, '0');
  }
  return out;
}

/**
 * 安全随机字节：优先原生 SecureRandom（同步桥），其次 `globalThis.crypto.getRandomValues`；
 * 两者均不可用时 fail-closed 抛 `E_NO_CSPRNG`，绝不回退弱随机源。
 */
export function secureRandomBytes(byteLength: number): Uint8Array {
  assertByteLength(byteLength);
  const mod = resolveScheduleNative();
  if (mod && typeof mod.randomBytesHex === 'function') {
    try {
      const bytes = hexToBytes(mod.randomBytesHex(byteLength), byteLength);
      if (bytes) return bytes;
    } catch {
      // 原生随机源异常时继续尝试 Web Crypto；两者都不可用则 fail-closed。
    }
  }
  const cryptoObj = (
    globalThis as { crypto?: { getRandomValues?: (arr: Uint8Array) => Uint8Array } }
  ).crypto;
  if (cryptoObj && typeof cryptoObj.getRandomValues === 'function') {
    const buf = new Uint8Array(byteLength);
    cryptoObj.getRandomValues(buf);
    return buf;
  }
  throw new ScheduleStoreError(
    'E_NO_CSPRNG',
    '缺少安全随机源（原生 SecureRandom 与 crypto.getRandomValues 均不可用）',
  );
}

/** 生成 16 字节（32 位小写 hex）安全随机 token，与 schedule-store.ts 格式一致。 */
export function generateSecureToken(): string {
  const mod = resolveScheduleNative();
  if (mod && typeof mod.generateSecureToken === 'function') {
    try {
      const token = mod.generateSecureToken();
      if (typeof token === 'string' && TOKEN_HEX_RE.test(token.trim())) return token.trim();
    } catch {
      // 原生随机源异常时回退 Web Crypto；均不可用则 fail-closed。
    }
  }
  return bytesToHex(secureRandomBytes(16));
}

let csprngInstalled = false;

/**
 * 把原生 SecureRandom 封装的 `randomBytes` 注入 `schedule-store.ts`（通过其导出的依赖注入接缝）。
 * 必须在业务读取/生成外部触发 token 前调用（`schedule-task.ts` 启动时调用）。
 */
export function installNativeScheduleCsprng(): void {
  if (csprngInstalled) return;
  csprngInstalled = true;
  __setScheduleStoreDepsForTest({ randomBytes: secureRandomBytes });
}

function toNativeAlarm(input: ScheduleAlarmInput): Record<string, unknown> {
  const out: Record<string, unknown> = {
    taskId: input.taskId,
    triggerAt: input.triggerAt,
    slot: input.slot,
    title: input.title ?? '',
    enabled: input.enabled !== false,
  };
  if (input.vin !== undefined) out.vin = input.vin;
  if (input.uid !== undefined) out.uid = input.uid;
  if (input.triggerKind !== undefined) out.triggerKind = input.triggerKind;
  if (input.time !== undefined) out.time = input.time;
  if (input.cronExpr !== undefined) out.cronExpr = input.cronExpr;
  if (input.weekdays !== undefined) out.weekdays = input.weekdays;
  if (input.powerSaving !== undefined) out.powerSaving = input.powerSaving;
  return out;
}

const EMPTY_SYNC_RESULT: ScheduleAlarmSyncResult = {
  scheduled: 0,
  exact: 0,
  inexact: 0,
  failed: 0,
  removed: 0,
  degraded: false,
};

function normalizeSyncResult(result: ScheduleAlarmSyncResult | null | undefined): ScheduleAlarmSyncResult {
  return {
    scheduled: typeof result?.scheduled === 'number' ? result.scheduled : 0,
    exact: typeof result?.exact === 'number' ? result.exact : 0,
    inexact: typeof result?.inexact === 'number' ? result.inexact : 0,
    failed: typeof result?.failed === 'number' ? result.failed : 0,
    removed: typeof result?.removed === 'number' ? result.removed : 0,
    degraded: result?.degraded === true,
  };
}

/**
 * 全量同步闹钟快照到原生（覆盖式）：空数组也要透传给原生做差集清理，不能短路。
 * 原生缺失时安全降级为空结果。
 */
export async function syncAlarms(alarms: ScheduleAlarmInput[]): Promise<ScheduleAlarmSyncResult> {
  const mod = resolveScheduleNative();
  if (!mod || !Array.isArray(alarms)) return { ...EMPTY_SYNC_RESULT };
  const result = await mod.syncAlarms(alarms.map(toNativeAlarm));
  return normalizeSyncResult(result);
}

/** 单条 upsert 闹钟（不影响其它已注册闹钟）；原生缺失或不支持时安全降级。 */
export async function upsertAlarm(alarm: ScheduleAlarmInput): Promise<ScheduleAlarmSyncResult> {
  const mod = resolveScheduleNative();
  if (!mod || typeof mod.upsertAlarm !== 'function') return { ...EMPTY_SYNC_RESULT };
  const result = await mod.upsertAlarm(toNativeAlarm(alarm));
  return normalizeSyncResult(result);
}

export async function cancelAlarm(taskId: string): Promise<boolean> {
  const mod = resolveScheduleNative();
  if (!mod || typeof taskId !== 'string' || !taskId.trim()) return false;
  try {
    return Boolean(await mod.cancelAlarm(taskId.trim()));
  } catch {
    return false;
  }
}

export async function cancelAllAlarms(): Promise<number> {
  const mod = resolveScheduleNative();
  if (!mod) return 0;
  try {
    const count = await mod.cancelAllAlarms();
    return typeof count === 'number' && Number.isFinite(count) ? count : 0;
  } catch {
    return 0;
  }
}

const FALLBACK_RELIABILITY: ScheduleReliabilityStatus = {
  exactAlarmAllowed: false,
  canScheduleExactAlarms: false,
  notificationPermissionGranted: false,
  notificationsEnabled: false,
  batteryOptimizationIgnored: false,
  notificationsUsable: false,
  onTimeCapable: false,
  level: 'blocked',
};

export async function getReliabilityStatus(): Promise<ScheduleReliabilityStatus> {
  const mod = resolveScheduleNative();
  if (!mod) return { ...FALLBACK_RELIABILITY };
  try {
    const raw = await mod.getReliabilityStatus();
    if (!raw || typeof raw !== 'object') return { ...FALLBACK_RELIABILITY };
    const level = raw.level === 'ok' || raw.level === 'degraded' || raw.level === 'blocked'
      ? raw.level
      : 'blocked';
    return {
      exactAlarmAllowed: raw.exactAlarmAllowed === true,
      canScheduleExactAlarms: raw.canScheduleExactAlarms === true || raw.exactAlarmAllowed === true,
      notificationPermissionGranted: raw.notificationPermissionGranted === true,
      notificationsEnabled: raw.notificationsEnabled === true,
      batteryOptimizationIgnored: raw.batteryOptimizationIgnored === true,
      notificationsUsable: raw.notificationsUsable === true,
      onTimeCapable: raw.onTimeCapable === true,
      level,
    };
  } catch {
    return { ...FALLBACK_RELIABILITY };
  }
}

export async function openExactAlarmSettings(): Promise<boolean> {
  const mod = resolveScheduleNative();
  if (!mod) return false;
  try {
    return Boolean(await mod.openExactAlarmSettings());
  } catch {
    return false;
  }
}

export async function openBatterySettings(): Promise<boolean> {
  const mod = resolveScheduleNative();
  if (!mod) return false;
  try {
    return Boolean(await mod.openBatterySettings());
  } catch {
    return false;
  }
}

export async function openNotificationSettings(): Promise<boolean> {
  const mod = resolveScheduleNative();
  if (!mod) return false;
  try {
    return Boolean(await mod.openNotificationSettings());
  } catch {
    return false;
  }
}

export async function notify(input: ScheduleNotifyInput): Promise<ScheduleNotifyResult> {
  const mod = resolveScheduleNative();
  if (!mod || typeof input.taskId !== 'string' || !input.taskId.trim()) {
    return { posted: false, status: 'unavailable' };
  }
  try {
    const result = await mod.notify(
      input.taskId.trim(),
      input.title,
      input.body,
      input.logId ?? null,
      input.confirm === true,
    );
    return {
      posted: result?.posted === true,
      status: typeof result?.status === 'string' ? result.status : 'unknown',
    };
  } catch {
    return { posted: false, status: 'error' };
  }
}

export async function cancelNotification(taskId: string): Promise<void> {
  const mod = resolveScheduleNative();
  if (!mod || typeof mod.cancelNotification !== 'function') return;
  try {
    await mod.cancelNotification(taskId.trim());
  } catch {
    // 取消通知失败不影响主流程
  }
}

export async function consumePendingDeepLink(): Promise<SchedulePendingDeepLink | null> {
  const mod = resolveScheduleNative();
  if (!mod) return null;
  try {
    const raw = await mod.consumePendingDeepLink();
    if (!raw || typeof raw.taskId !== 'string' || !raw.taskId.trim()) return null;
    const out: SchedulePendingDeepLink = {
      taskId: raw.taskId.trim(),
      confirm: raw.confirm === true,
      enqueuedAt:
        typeof raw.enqueuedAt === 'number' && Number.isFinite(raw.enqueuedAt)
          ? raw.enqueuedAt
          : Date.now(),
    };
    if (typeof raw.token === 'string' && raw.token.trim()) out.token = raw.token.trim();
    if (typeof raw.logId === 'string' && raw.logId.trim()) out.logId = raw.logId.trim();
    return out;
  } catch {
    return null;
  }
}

/** `#62` 定义的独立原生调度桥实现（不修改 `native.ts`）。 */
export const nativeScheduleBridge: NativeScheduleBridge = {
  scheduleAlarm: async (input) => {
    await upsertAlarm({ ...input, enabled: true });
  },
  cancelAlarm: async (taskId) => {
    await cancelAlarm(taskId);
  },
  cancelAllAlarms: async () => {
    await cancelAllAlarms();
  },
  canScheduleExactAlarms: async () => {
    const status = await getReliabilityStatus();
    return status.exactAlarmAllowed;
  },
  requestExactAlarmPermission: async () => await openExactAlarmSettings(),
  notify: async (input) => {
    await notify({
      taskId: input.taskId,
      title: input.title,
      body: input.body,
      logId: input.logId,
      confirm: false,
    });
  },
  cancelNotification: async (taskId) => {
    await cancelNotification(taskId);
  },
};
