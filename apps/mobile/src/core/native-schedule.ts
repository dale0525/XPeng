/**
 * 定时任务原生调度桥（Issue #63 / Sub-2）。
 *
 * 独立封装 `XpengSchedule` 原生模块，不修改 `native.ts`；实现 `#62` 的
 * `NativeScheduleBridge`，并提供基于原生 `java.security.SecureRandom` 的 CSPRNG 兜底：
 * Android Hermes 无 `crypto.getRandomValues` 时由 `installNativeScheduleCsprng` 注入
 * `schedule-store.ts`，原生与 Web Crypto 均不可用时 fail-closed 抛 `E_NO_CSPRNG`。
 */
import {
  SCHEDULE_BLE_EVENT_TYPES,
  SCHEDULE_EVENT_HISTORY_SCHEMA,
  SCHEDULE_POLL_INTERVAL_MINUTES,
  SCHEDULE_TRIGGER_SOURCES,
  type NativeScheduleBridge,
  type ScheduleEventHistoryCursor,
  type ScheduleEventHistoryEntry,
  type ScheduleEventHistoryPage,
  type ScheduleEventHistoryQuery,
  type SchedulePollIntervalMinutes,
  type ScheduleTriggerSource,
} from '@xpeng/protocol';
import { ScheduleStoreError, __setScheduleStoreDepsForTest } from './schedule-store.ts';

export interface ScheduleAlarmInput {
  taskId: string;
  /** 多触发器表达式树的叶子触发器 id（Wave 1 `alarms.v2` 复合键用）。 */
  triggerId?: string;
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

/** 低频车况轮询调度入参（Wave 2 / T3a 预留）。 */
export interface SchedulePollScheduleInput {
  taskId: string;
  triggerId?: string;
  /** 仅允许 15 / 30 / 60 分钟档位。 */
  intervalMinutes: SchedulePollIntervalMinutes;
  /** 需要轮询的车况字段（可选透传，由原生按已实证字段校验）。 */
  fields?: string[];
}

/** 低频轮询运行状态（原生缺失时安全回落 supported=false）。 */
export interface SchedulePollStatus {
  supported: boolean;
  scheduled: boolean;
  taskIds: string[];
  intervalMinutes: SchedulePollIntervalMinutes | null;
  lastPolledAt: number | null;
  nextPollAt: number | null;
}

/** 手机本地事件需要的运行时权限。 */
export type SchedulePhonePermission = 'notifications' | 'location' | 'bluetooth';

/** 已配对蓝牙设备摘要（供手机本地事件指定设备）。 */
export interface SchedulePairedBluetoothDevice {
  name: string;
  address: string;
  bonded: boolean;
}

/** 手机本地事件监听目标蓝牙设备过滤项（至少提供 address 或 name）。 */
export interface SchedulePhoneBluetoothDeviceTarget {
  address?: string;
  name?: string;
}

/** 手机电量跨阈值过滤项。 */
export interface SchedulePhoneBatteryThreshold {
  direction: 'below' | 'above';
  thresholdPercent: number;
}

/** 手机本地事件监听配置（Wi-Fi / 蓝牙 / 充电 / 电量）。 */
export interface SchedulePhoneEventListenerConfig {
  wifi?: boolean;
  bluetooth?: boolean;
  charging?: boolean;
  battery?: boolean;
  /** 指定 Wi-Fi SSID；省略或空表示任意 Wi-Fi（无定位权限时安全降级）。 */
  wifiSsids?: string[];
  /** 仅监听指定已配对蓝牙设备（address/name 至少一项非空）。 */
  bluetoothDevices?: SchedulePhoneBluetoothDeviceTarget[];
  /** 电量跨阈值边沿监听（direction + 0–100 阈值）。 */
  batteryThresholds?: SchedulePhoneBatteryThreshold[];
}

/** 手机权限结构化状态（区分未授权/定位关闭/原生不支持）。 */
export type SchedulePhonePermissionStatusValue =
  | 'granted'
  | 'unavailable_no_permission'
  | 'location_disabled'
  | 'unsupported';

export interface SchedulePhonePermissionStatus {
  granted: boolean;
  status: SchedulePhonePermissionStatusValue;
}

/** 已配对蓝牙设备结构化查询状态。 */
export type SchedulePairedBluetoothDevicesStatusValue =
  | 'granted'
  | 'unavailable_no_permission'
  | 'unsupported';

export interface SchedulePairedBluetoothDevicesResult {
  status: SchedulePairedBluetoothDevicesStatusValue;
  devices: SchedulePairedBluetoothDevice[];
}

/** BLE 事件上报类型（与协议层 `SCHEDULE_BLE_EVENT_TYPES` 共用常量）。 */
export type ScheduleBleEventType = (typeof SCHEDULE_BLE_EVENT_TYPES)[number];

/** BLE 事件上报入口入参。 */
export interface ScheduleBleEventInput {
  event: ScheduleBleEventType;
  taskId?: string;
  triggerId?: string;
  occurredAt?: number;
  deviceAddress?: string;
  payload?: Record<string, unknown>;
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
  // ── Wave 1/2 预留签名（原生未注册时下方包装函数均安全 no-op 回退） ──
  appendEventHistory?(entry: ScheduleEventHistoryEntry): Promise<boolean>;
  listEventHistory?(query: ScheduleEventHistoryQuery): Promise<ScheduleEventHistoryPage | null>;
  readEventHistory?(eventId: string): Promise<ScheduleEventHistoryEntry | null>;
  getEventHistoryCursor?(): Promise<ScheduleEventHistoryCursor | null>;
  setEventHistoryCursor?(cursor: ScheduleEventHistoryCursor | null): Promise<boolean>;
  clearEventHistory?(): Promise<boolean>;
  schedulePoll?(input: SchedulePollScheduleInput): Promise<boolean>;
  cancelPoll?(taskId: string): Promise<boolean>;
  getPollStatus?(): Promise<Partial<SchedulePollStatus> | null>;
  checkPhonePermission?(permission: SchedulePhonePermission): Promise<boolean>;
  getPhonePermissionStatus?(
    permission: SchedulePhonePermission,
  ): Promise<Partial<SchedulePhonePermissionStatus> | null>;
  getPairedBluetoothDevices?(): Promise<SchedulePairedBluetoothDevice[] | null>;
  getPairedBluetoothDevicesWithStatus?(): Promise<
    Partial<SchedulePairedBluetoothDevicesResult> | null
  >;
  startPhoneEventListener?(config: SchedulePhoneEventListenerConfig): Promise<boolean>;
  stopPhoneEventListener?(): Promise<boolean>;
  reportBleEvent?(input: ScheduleBleEventInput): Promise<boolean>;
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
  if (typeof input.triggerId === 'string' && input.triggerId.trim()) {
    out.triggerId = input.triggerId.trim();
  }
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
  try {
    const result = await mod.syncAlarms(alarms.map(toNativeAlarm));
    return normalizeSyncResult(result);
  } catch {
    return { ...EMPTY_SYNC_RESULT };
  }
}

/** 单条 upsert 闹钟（不影响其它已注册闹钟）；原生缺失或不支持时安全降级。 */
export async function upsertAlarm(alarm: ScheduleAlarmInput): Promise<ScheduleAlarmSyncResult> {
  const mod = resolveScheduleNative();
  if (!mod || typeof mod.upsertAlarm !== 'function') return { ...EMPTY_SYNC_RESULT };
  try {
    const result = await mod.upsertAlarm(toNativeAlarm(alarm));
    return normalizeSyncResult(result);
  } catch {
    return { ...EMPTY_SYNC_RESULT };
  }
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

// ── Wave 1/2 预留桥接：eventHistory / poll / phone / ble ──────────────────────

/** 解析手机本地事件原生模块（独立 `XpengPhoneEvent`，缺失时安全 no-op 回退）。 */
export function resolvePhoneEventNative(): ScheduleNativeModule | null {
  if (nativeResolverOverride) return nativeResolverOverride();
  try {
    if (typeof require !== 'function') return null;
    const rn = require('react-native') as {
      NativeModules?: { XpengPhoneEvent?: ScheduleNativeModule };
    };
    return rn.NativeModules?.XpengPhoneEvent ?? null;
  } catch {
    return null;
  }
}

const EMPTY_EVENT_HISTORY_PAGE: ScheduleEventHistoryPage = {
  schemaVersion: SCHEDULE_EVENT_HISTORY_SCHEMA,
  entries: [],
  nextCursor: null,
};

const FALLBACK_POLL_STATUS: SchedulePollStatus = {
  supported: false,
  scheduled: false,
  taskIds: [],
  intervalMinutes: null,
  lastPolledAt: null,
  nextPollAt: null,
};

function fallbackPollStatus(): SchedulePollStatus {
  return { ...FALLBACK_POLL_STATUS, taskIds: [] };
}

function normalizeEventHistoryCursor(raw: unknown): ScheduleEventHistoryCursor | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;
  const occurredAt =
    typeof record.occurredAt === 'number' && Number.isFinite(record.occurredAt)
      ? record.occurredAt
      : null;
  const eventId = typeof record.eventId === 'string' ? record.eventId.trim() : '';
  if (occurredAt === null || !eventId) return null;
  return { occurredAt, eventId };
}

function normalizeEventHistoryQuery(raw: unknown): ScheduleEventHistoryQuery {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const record = raw as Record<string, unknown>;
  const out: ScheduleEventHistoryQuery = {};
  const cursor = normalizeEventHistoryCursor(record.cursor);
  if (cursor) out.cursor = cursor;
  if (
    typeof record.limit === 'number' &&
    Number.isFinite(record.limit) &&
    record.limit > 0
  ) {
    out.limit = Math.floor(record.limit);
  }
  if (
    typeof record.source === 'string' &&
    (SCHEDULE_TRIGGER_SOURCES as readonly string[]).includes(record.source)
  ) {
    out.source = record.source as ScheduleTriggerSource;
  }
  if (typeof record.type === 'string' && record.type.trim()) {
    out.type = record.type.trim();
  }
  if (typeof record.since === 'number' && Number.isFinite(record.since)) {
    out.since = record.since;
  }
  if (typeof record.until === 'number' && Number.isFinite(record.until)) {
    out.until = record.until;
  }
  return out;
}

function normalizeEventHistoryEntry(raw: unknown): ScheduleEventHistoryEntry | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;
  if (
    record.schemaVersion !== undefined &&
    record.schemaVersion !== SCHEDULE_EVENT_HISTORY_SCHEMA
  ) {
    return null;
  }
  const eventId = typeof record.eventId === 'string' ? record.eventId.trim() : '';
  const type = typeof record.type === 'string' ? record.type.trim() : '';
  const occurredAt =
    typeof record.occurredAt === 'number' && Number.isFinite(record.occurredAt)
      ? record.occurredAt
      : null;
  const source = record.source;
  if (
    !eventId ||
    !type ||
    occurredAt === null ||
    typeof source !== 'string' ||
    !(SCHEDULE_TRIGGER_SOURCES as readonly string[]).includes(source)
  ) {
    return null;
  }
  const payload =
    record.payload && typeof record.payload === 'object' && !Array.isArray(record.payload)
      ? (record.payload as Record<string, unknown>)
      : {};
  return {
    schemaVersion: SCHEDULE_EVENT_HISTORY_SCHEMA,
    eventId,
    source: source as ScheduleTriggerSource,
    type,
    occurredAt,
    payload,
  };
}

/** 追加一条事件历史；原生缺失/方法未注册/入参非法时安全返回 false。 */
export async function appendEventHistory(entry: ScheduleEventHistoryEntry): Promise<boolean> {
  const mod = resolveScheduleNative();
  if (!mod || typeof mod.appendEventHistory !== 'function') return false;
  const normalized = normalizeEventHistoryEntry(entry);
  if (!normalized) return false;
  try {
    return Boolean(await mod.appendEventHistory(normalized));
  } catch {
    return false;
  }
}

/** 分页读取事件历史；原生缺失时返回空页，绝不抛异常。 */
export async function listEventHistory(
  query: ScheduleEventHistoryQuery = {},
): Promise<ScheduleEventHistoryPage> {
  const mod = resolveScheduleNative();
  if (!mod || typeof mod.listEventHistory !== 'function') {
    return { ...EMPTY_EVENT_HISTORY_PAGE, entries: [] };
  }
  try {
    const raw = await mod.listEventHistory(normalizeEventHistoryQuery(query));
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      return { ...EMPTY_EVENT_HISTORY_PAGE, entries: [] };
    }
    const entries = Array.isArray(raw.entries)
      ? raw.entries
          .map(normalizeEventHistoryEntry)
          .filter((item): item is ScheduleEventHistoryEntry => item !== null)
      : [];
    return {
      schemaVersion: SCHEDULE_EVENT_HISTORY_SCHEMA,
      entries,
      nextCursor: normalizeEventHistoryCursor(raw.nextCursor),
    };
  } catch {
    return { ...EMPTY_EVENT_HISTORY_PAGE, entries: [] };
  }
}

/** 按 eventId 读取单条事件历史；原生缺失/未找到返回 null。 */
export async function readEventHistory(eventId: string): Promise<ScheduleEventHistoryEntry | null> {
  const mod = resolveScheduleNative();
  if (!mod || typeof mod.readEventHistory !== 'function') return null;
  const id = typeof eventId === 'string' ? eventId.trim() : '';
  if (!id) return null;
  try {
    return normalizeEventHistoryEntry(await mod.readEventHistory(id));
  } catch {
    return null;
  }
}

/** 读取事件历史分页游标；原生缺失/非法时返回 null。 */
export async function getEventHistoryCursor(): Promise<ScheduleEventHistoryCursor | null> {
  const mod = resolveScheduleNative();
  if (!mod || typeof mod.getEventHistoryCursor !== 'function') return null;
  try {
    return normalizeEventHistoryCursor(await mod.getEventHistoryCursor());
  } catch {
    return null;
  }
}

/** 写入/清空事件历史游标；原生缺失或游标非法时安全返回 false。 */
export async function setEventHistoryCursor(
  cursor: ScheduleEventHistoryCursor | null,
): Promise<boolean> {
  const mod = resolveScheduleNative();
  if (!mod || typeof mod.setEventHistoryCursor !== 'function') return false;
  const normalized = cursor === null ? null : normalizeEventHistoryCursor(cursor);
  if (cursor !== null && normalized === null) return false;
  try {
    return Boolean(await mod.setEventHistoryCursor(normalized));
  } catch {
    return false;
  }
}

/** 清空事件历史与游标；原生缺失时安全返回 false。 */
export async function clearEventHistory(): Promise<boolean> {
  const mod = resolveScheduleNative();
  if (!mod || typeof mod.clearEventHistory !== 'function') return false;
  try {
    return Boolean(await mod.clearEventHistory());
  } catch {
    return false;
  }
}

/** 调度低频车况轮询；原生缺失或参数非法时安全返回 false。 */
export async function schedulePoll(input: SchedulePollScheduleInput): Promise<boolean> {
  const mod = resolveScheduleNative();
  if (!mod || typeof mod.schedulePoll !== 'function') return false;
  if (!input || typeof input !== 'object' || Array.isArray(input)) return false;
  const taskId = typeof input.taskId === 'string' ? input.taskId.trim() : '';
  if (!taskId) return false;
  if (!(SCHEDULE_POLL_INTERVAL_MINUTES as readonly number[]).includes(input.intervalMinutes)) {
    return false;
  }
  const payload: SchedulePollScheduleInput = {
    taskId,
    intervalMinutes: input.intervalMinutes,
    ...(typeof input.triggerId === 'string' && input.triggerId.trim()
      ? { triggerId: input.triggerId.trim() }
      : {}),
    ...(Array.isArray(input.fields)
      ? {
          fields: input.fields
            .filter((item): item is string => typeof item === 'string')
            .map((item) => item.trim())
            .filter((item) => item.length > 0),
        }
      : {}),
  };
  try {
    return Boolean(await mod.schedulePoll(payload));
  } catch {
    return false;
  }
}

/** 取消指定任务/全部低频轮询；仅省略 taskId 才允许取消全部，空白/非法入参 fail-closed。 */
export async function cancelPoll(taskId?: string): Promise<boolean> {
  const mod = resolveScheduleNative();
  if (!mod || typeof mod.cancelPoll !== 'function') return false;
  if (taskId !== undefined) {
    if (typeof taskId !== 'string' || !taskId.trim()) return false;
  }
  const arg = taskId === undefined ? '' : taskId.trim();
  try {
    return Boolean(await mod.cancelPoll(arg));
  } catch {
    return false;
  }
}

/** 查询低频轮询状态；原生缺失时返回 supported=false 的安全空状态。 */
export async function getPollStatus(): Promise<SchedulePollStatus> {
  const mod = resolveScheduleNative();
  if (!mod || typeof mod.getPollStatus !== 'function') return fallbackPollStatus();
  try {
    const raw = await mod.getPollStatus();
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return fallbackPollStatus();
    const interval = (SCHEDULE_POLL_INTERVAL_MINUTES as readonly number[]).includes(
      raw.intervalMinutes as number,
    )
      ? (raw.intervalMinutes as SchedulePollIntervalMinutes)
      : null;
    const taskIds = Array.isArray(raw.taskIds)
      ? raw.taskIds.filter((item): item is string => typeof item === 'string' && !!item.trim())
      : [];
    return {
      supported: typeof raw.supported === 'boolean' ? raw.supported : true,
      scheduled: raw.scheduled === true,
      taskIds,
      intervalMinutes: interval,
      lastPolledAt:
        typeof raw.lastPolledAt === 'number' && Number.isFinite(raw.lastPolledAt)
          ? raw.lastPolledAt
          : null,
      nextPollAt:
        typeof raw.nextPollAt === 'number' && Number.isFinite(raw.nextPollAt)
          ? raw.nextPollAt
          : null,
    };
  } catch {
    return fallbackPollStatus();
  }
}

/** 检查手机本地事件所需权限；原生缺失或权限名非法时安全返回 false。 */
export async function checkPhonePermission(permission: SchedulePhonePermission): Promise<boolean> {
  const mod = resolvePhoneEventNative();
  if (!mod || typeof mod.checkPhonePermission !== 'function') return false;
  if (permission !== 'notifications' && permission !== 'location' && permission !== 'bluetooth') {
    return false;
  }
  try {
    return Boolean(await mod.checkPhonePermission(permission));
  } catch {
    return false;
  }
}

/** 手机权限结构化状态：区分已授权/未授权/定位关闭/原生不支持。 */
export async function getPhonePermissionStatus(
  permission: SchedulePhonePermission,
): Promise<SchedulePhonePermissionStatus> {
  const mod = resolvePhoneEventNative();
  if (!mod) return { granted: false, status: 'unsupported' };
  if (permission !== 'notifications' && permission !== 'location' && permission !== 'bluetooth') {
    return { granted: false, status: 'unsupported' };
  }
  if (typeof mod.getPhonePermissionStatus !== 'function') {
    return { granted: false, status: 'unsupported' };
  }
  try {
    const raw = await mod.getPhonePermissionStatus(permission);
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      return { granted: false, status: 'unsupported' };
    }
    const status = raw.status;
    if (
      status === 'granted' ||
      status === 'unavailable_no_permission' ||
      status === 'location_disabled' ||
      status === 'unsupported'
    ) {
      return {
        granted: status === 'granted' && raw.granted !== false,
        status,
      };
    }
    if (typeof raw.granted === 'boolean') {
      return raw.granted
        ? { granted: true, status: 'granted' }
        : { granted: false, status: 'unavailable_no_permission' };
    }
    return { granted: false, status: 'unsupported' };
  } catch {
    return { granted: false, status: 'unsupported' };
  }
}

function normalizePairedBluetoothDevices(raw: unknown): SchedulePairedBluetoothDevice[] {
  if (!Array.isArray(raw)) return [];
  const out: SchedulePairedBluetoothDevice[] = [];
  for (let index = 0; index < raw.length; index += 1) {
    const item = raw[index];
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const record = item as unknown as Record<string, unknown>;
    const address = typeof record.address === 'string' ? record.address.trim() : '';
    const name = typeof record.name === 'string' ? record.name.trim() : '';
    if (!address && !name) continue;
    out.push({
      name: name || address,
      address,
      bonded: record.bonded !== false,
    });
  }
  return out;
}

/** 读取已配对蓝牙设备列表；原生缺失时返回空数组。 */
export async function getPairedBluetoothDevices(): Promise<SchedulePairedBluetoothDevice[]> {
  const mod = resolvePhoneEventNative();
  if (!mod || typeof mod.getPairedBluetoothDevices !== 'function') return [];
  try {
    return normalizePairedBluetoothDevices(await mod.getPairedBluetoothDevices());
  } catch {
    return [];
  }
}

/** 读取已配对蓝牙设备并返回结构化权限/降级状态。 */
export async function getPairedBluetoothDevicesWithStatus(): Promise<SchedulePairedBluetoothDevicesResult> {
  const mod = resolvePhoneEventNative();
  if (!mod) return { status: 'unsupported', devices: [] };
  if (typeof mod.getPairedBluetoothDevicesWithStatus !== 'function') {
    return { status: 'unsupported', devices: [] };
  }
  try {
    const raw = await mod.getPairedBluetoothDevicesWithStatus();
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      return { status: 'unsupported', devices: [] };
    }
    const status = raw.status;
    if (
      status !== 'granted' &&
      status !== 'unavailable_no_permission' &&
      status !== 'unsupported'
    ) {
      return { status: 'unsupported', devices: [] };
    }
    return {
      status,
      devices: normalizePairedBluetoothDevices(raw.devices),
    };
  } catch {
    return { status: 'unsupported', devices: [] };
  }
}

/** 启动手机本地事件监听；原生缺失或配置非法时安全返回 false。 */
export async function startPhoneEventListener(
  config: SchedulePhoneEventListenerConfig = {},
): Promise<boolean> {
  const mod = resolvePhoneEventNative();
  if (!mod || typeof mod.startPhoneEventListener !== 'function') return false;
  if (!config || typeof config !== 'object' || Array.isArray(config)) return false;
  const payload: SchedulePhoneEventListenerConfig = {
    ...(config.wifi === true ? { wifi: true } : {}),
    ...(config.bluetooth === true ? { bluetooth: true } : {}),
    ...(config.charging === true ? { charging: true } : {}),
    ...(config.battery === true ? { battery: true } : {}),
  };
  if (config.wifiSsids !== undefined) {
    if (!Array.isArray(config.wifiSsids)) return false;
    const wifiSsids: string[] = [];
    for (let index = 0; index < config.wifiSsids.length; index += 1) {
      const item = config.wifiSsids[index];
      if (typeof item !== 'string' || !item.trim()) return false;
      wifiSsids.push(item.trim());
    }
    payload.wifiSsids = wifiSsids;
  }
  if (config.bluetoothDevices !== undefined) {
    if (!Array.isArray(config.bluetoothDevices)) return false;
    const bluetoothDevices: SchedulePhoneBluetoothDeviceTarget[] = [];
    for (let index = 0; index < config.bluetoothDevices.length; index += 1) {
      const item = config.bluetoothDevices[index];
      if (!item || typeof item !== 'object' || Array.isArray(item)) return false;
      const rawAddress = (item as Record<string, unknown>).address;
      const rawName = (item as Record<string, unknown>).name;
      if (rawAddress !== undefined && typeof rawAddress !== 'string') return false;
      if (rawName !== undefined && typeof rawName !== 'string') return false;
      const address = typeof rawAddress === 'string' ? rawAddress.trim() : '';
      const name = typeof rawName === 'string' ? rawName.trim() : '';
      if (!address && !name) return false;
      bluetoothDevices.push({
        ...(address ? { address } : {}),
        ...(name ? { name } : {}),
      });
    }
    payload.bluetoothDevices = bluetoothDevices;
  }
  if (config.batteryThresholds !== undefined) {
    if (!Array.isArray(config.batteryThresholds)) return false;
    const batteryThresholds: SchedulePhoneBatteryThreshold[] = [];
    for (let index = 0; index < config.batteryThresholds.length; index += 1) {
      const item = config.batteryThresholds[index];
      if (!item || typeof item !== 'object' || Array.isArray(item)) return false;
      const record = item as unknown as Record<string, unknown>;
      if (record.direction !== 'below' && record.direction !== 'above') return false;
      if (
        typeof record.thresholdPercent !== 'number' ||
        !Number.isFinite(record.thresholdPercent) ||
        record.thresholdPercent < 0 ||
        record.thresholdPercent > 100
      ) {
        return false;
      }
      batteryThresholds.push({
        direction: record.direction,
        thresholdPercent: record.thresholdPercent,
      });
    }
    payload.batteryThresholds = batteryThresholds;
  }
  try {
    return Boolean(await mod.startPhoneEventListener(payload));
  } catch {
    return false;
  }
}

/** 停止手机本地事件监听；原生缺失时安全返回 false。 */
export async function stopPhoneEventListener(): Promise<boolean> {
  const mod = resolvePhoneEventNative();
  if (!mod || typeof mod.stopPhoneEventListener !== 'function') return false;
  try {
    return Boolean(await mod.stopPhoneEventListener());
  } catch {
    return false;
  }
}

/** 上报 BLE 事件入口；原生缺失或入参非法时安全返回 false。 */
export async function reportBleEvent(input: ScheduleBleEventInput): Promise<boolean> {
  const mod = resolveScheduleNative();
  if (!mod || typeof mod.reportBleEvent !== 'function') return false;
  if (!input || typeof input !== 'object' || Array.isArray(input)) return false;
  if (!(SCHEDULE_BLE_EVENT_TYPES as readonly string[]).includes(input.event)) return false;
  const payload: ScheduleBleEventInput = {
    event: input.event,
    ...(typeof input.taskId === 'string' && input.taskId.trim()
      ? { taskId: input.taskId.trim() }
      : {}),
    ...(typeof input.triggerId === 'string' && input.triggerId.trim()
      ? { triggerId: input.triggerId.trim() }
      : {}),
    ...(typeof input.occurredAt === 'number' && Number.isFinite(input.occurredAt)
      ? { occurredAt: input.occurredAt }
      : {}),
    ...(typeof input.deviceAddress === 'string' && input.deviceAddress.trim()
      ? { deviceAddress: input.deviceAddress.trim() }
      : {}),
    ...(input.payload && typeof input.payload === 'object' && !Array.isArray(input.payload)
      ? { payload: input.payload }
      : {}),
  };
  try {
    return Boolean(await mod.reportBleEvent(payload));
  } catch {
    return false;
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
