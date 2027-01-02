/**
 * 手机本地事件 JS 桥与纯逻辑层（Issue #78 / T3b）。
 *
 * - 6 个 phone 原生方法薄封装，全部复用 `native-schedule.ts` 的 fail-safe 解析与
 *   缺原生模块安全降级（原生缺失/抛异常返回 false / 空数组 / unsupported 结构化状态）；
 * - 权限状态映射、事件结构归一化、过滤与电量边沿滞回去抖；
 * - 从启用任务的触发器表达式推导监听配置：无启用手机本地事件任务时只停止监听，不注册。
 *
 * 不直接依赖 react-native，可在 Node 单测中通过 fake native bridge 运行。
 */
import { SCHEDULE_EVENT_HISTORY_SCHEMA } from '@xpeng/protocol';
import {
  checkPhonePermission as checkNativePhonePermission,
  getPairedBluetoothDevices as getNativePairedBluetoothDevices,
  getPairedBluetoothDevicesWithStatus as getNativePairedBluetoothDevicesWithStatus,
  getPhonePermissionStatus as getNativePhonePermissionStatus,
  startPhoneEventListener as startNativePhoneEventListener,
  stopPhoneEventListener as stopNativePhoneEventListener,
  type SchedulePairedBluetoothDevice,
  type SchedulePairedBluetoothDevicesResult,
  type SchedulePairedBluetoothDevicesStatusValue,
  type SchedulePhoneBatteryThreshold,
  type SchedulePhoneBluetoothDeviceTarget,
  type SchedulePhoneEventListenerConfig,
  type SchedulePhonePermission,
  type SchedulePhonePermissionStatus,
  type SchedulePhonePermissionStatusValue,
} from './native-schedule.ts';

export const PHONE_EVENT_TYPES = [
  'wifi.connected',
  'wifi.disconnected',
  'bluetooth.connected',
  'bluetooth.disconnected',
  'charging.started',
  'charging.stopped',
  'battery.below',
  'battery.above',
] as const;

export type PhoneEventType = (typeof PHONE_EVENT_TYPES)[number];

export const PHONE_EVENT_HISTORY_SCHEMA = SCHEDULE_EVENT_HISTORY_SCHEMA;
export const BATTERY_HYSTERESIS_PERCENT = 2;

export interface NormalizedPhoneEvent {
  schemaVersion: typeof PHONE_EVENT_HISTORY_SCHEMA;
  source: 'phone';
  type: PhoneEventType;
  occurredAt: number;
  payload: Record<string, unknown>;
  eventId?: string;
}

export interface BatteryThresholdCrossing {
  direction: 'below' | 'above';
  thresholdPercent: number;
  batteryPercent: number;
}

// ── 6 个 phone 原生方法桥接 ──────────────────────────────────────────────────

/** 检查手机本地事件所需权限；原生缺失/权限名非法/异常时安全返回 false。 */
export async function checkPhonePermission(permission: SchedulePhonePermission): Promise<boolean> {
  return checkNativePhonePermission(permission);
}

/** 手机权限结构化状态；统一归一化 granted / unavailable_no_permission / location_disabled / unsupported。 */
export async function getPhonePermissionStatus(
  permission: SchedulePhonePermission,
): Promise<SchedulePhonePermissionStatus> {
  return mapPhonePermissionStatus(await getNativePhonePermissionStatus(permission));
}

/** 读取已配对蓝牙设备列表；缺权限/原生缺失返回空数组。 */
export async function getPairedBluetoothDevices(): Promise<SchedulePairedBluetoothDevice[]> {
  return getNativePairedBluetoothDevices();
}

/** 读取已配对蓝牙设备并返回结构化权限/降级状态。 */
export async function getPairedBluetoothDevicesWithStatus(): Promise<SchedulePairedBluetoothDevicesResult> {
  const raw = await getNativePairedBluetoothDevicesWithStatus();
  return normalizePairedBluetoothDevicesResult(raw);
}

/** 启动手机本地事件监听；原生缺失/配置非法/异常时安全返回 false。 */
export async function startPhoneEventListener(
  config: SchedulePhoneEventListenerConfig = {},
): Promise<boolean> {
  if (!isValidPhoneEventListenerConfig(config)) return false;
  // 原样交给 native-schedule.ts 的契约校验/透传，不预先清洗丢弃非法项。
  return startNativePhoneEventListener(config);
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function isValidTargetSsid(value: unknown): boolean {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  if (!trimmed || trimmed.toLowerCase() === '<unknown ssid>') return false;
  return sanitizeSsid(value) !== null;
}

/** 严格 fail-closed 校验：非法项一律拒绝，绝不丢弃后放宽为任意监听或误停现有监听。 */
function isValidPhoneEventListenerConfig(config: unknown): config is SchedulePhoneEventListenerConfig {
  if (!isPlainRecord(config)) return false;
  for (const key of ['wifi', 'bluetooth', 'charging', 'battery'] as const) {
    const flag = config[key];
    if (flag !== undefined && typeof flag !== 'boolean') return false;
  }

  if (config.wifiSsids !== undefined) {
    if (!Array.isArray(config.wifiSsids)) return false;
    for (const item of config.wifiSsids) {
      if (!isValidTargetSsid(item)) return false;
    }
  }

  if (config.bluetoothDevices !== undefined) {
    if (!Array.isArray(config.bluetoothDevices)) return false;
    for (const item of config.bluetoothDevices) {
      if (!isPlainRecord(item)) return false;
      const address = item.address;
      const name = item.name;
      if (address !== undefined && typeof address !== 'string') return false;
      if (name !== undefined && typeof name !== 'string') return false;
      const trimmedAddress = typeof address === 'string' ? address.trim() : '';
      const trimmedName = typeof name === 'string' ? name.trim() : '';
      if (!trimmedAddress && !trimmedName) return false;
    }
  }

  if (config.batteryThresholds !== undefined) {
    if (!Array.isArray(config.batteryThresholds)) return false;
    for (const item of config.batteryThresholds) {
      if (!isPlainRecord(item)) return false;
      const direction = item.direction;
      if (direction !== 'below' && direction !== 'above') return false;
      if (validThresholdPercent(item.thresholdPercent) === null) return false;
    }
  }

  return hasActivePhoneListeners(config);
}

/** 停止手机本地事件监听；原生缺失/异常时安全返回 false。 */
export async function stopPhoneEventListener(): Promise<boolean> {
  return stopNativePhoneEventListener();
}

export const phoneEventBridge = {
  checkPhonePermission,
  getPhonePermissionStatus,
  getPairedBluetoothDevices,
  getPairedBluetoothDevicesWithStatus,
  startPhoneEventListener,
  stopPhoneEventListener,
};

// ── 权限 / 设备状态映射 ──────────────────────────────────────────────────────

export function mapPhonePermissionStatus(raw: unknown): SchedulePhonePermissionStatus {
  if (raw === true) return { granted: true, status: 'granted' };
  if (raw === false) return { granted: false, status: 'unavailable_no_permission' };
  if (typeof raw === 'string') {
    return statusFromValue(raw);
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { granted: false, status: 'unsupported' };
  }
  const record = raw as Record<string, unknown>;
  if (typeof record.status === 'string') {
    const status = statusFromValue(record.status);
    if (status.status === 'unsupported') {
      return { granted: false, status: 'unsupported' };
    }
    return {
      granted: status.status === 'granted' && record.granted !== false,
      status: status.status,
    };
  }
  if (typeof record.granted === 'boolean') {
    return record.granted
      ? { granted: true, status: 'granted' }
      : { granted: false, status: 'unavailable_no_permission' };
  }
  return { granted: false, status: 'unsupported' };
}

function statusFromValue(value: string): SchedulePhonePermissionStatus {
  const status = value.trim();
  if (status === 'granted') return { granted: true, status: 'granted' };
  if (status === 'unavailable_no_permission') {
    return { granted: false, status: 'unavailable_no_permission' };
  }
  if (status === 'location_disabled') {
    return { granted: false, status: 'location_disabled' };
  }
  return { granted: false, status: 'unsupported' };
}

function normalizePairedBluetoothDevicesResult(
  raw: SchedulePairedBluetoothDevicesResult | null | undefined,
): SchedulePairedBluetoothDevicesResult {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { status: 'unsupported', devices: [] };
  }
  const status: SchedulePairedBluetoothDevicesStatusValue =
    raw.status === 'granted' ||
    raw.status === 'unavailable_no_permission' ||
    raw.status === 'unsupported'
      ? raw.status
      : 'unsupported';
  return {
    status,
    devices: Array.isArray(raw.devices)
      ? raw.devices
          .filter(
            (device): device is SchedulePairedBluetoothDevice =>
              !!device &&
              typeof device === 'object' &&
              (typeof device.address === 'string' || typeof device.name === 'string'),
          )
          .map((device) => ({
            name: (device.name || device.address || '').trim(),
            address: (device.address || '').trim(),
            bonded: device.bonded !== false,
          }))
          .filter((device) => !!device.name || !!device.address)
      : [],
  };
}

// ── 配置归一化 ──────────────────────────────────────────────────────────────

function sanitizeSsid(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const lower = trimmed.toLowerCase();
  if (lower === '<unknown ssid>' || lower === 'unknown' || lower === '0x' || trimmed === '0') {
    return null;
  }
  const unquoted =
    trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')
      ? trimmed.slice(1, -1).trim()
      : trimmed;
  if (!unquoted || unquoted.toLowerCase() === '<unknown ssid>') return null;
  return unquoted;
}

function normalizeAddress(raw: unknown): string {
  return typeof raw === 'string' ? raw.trim().toUpperCase() : '';
}

function normalizeTransport(raw: unknown): 'wifi' | 'cellular' | 'none' {
  if (typeof raw !== 'string') return 'none';
  const value = raw.trim().toLowerCase();
  return value === 'wifi' || value === 'cellular' ? value : 'none';
}

function normalizePercent(raw: unknown): number | null {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return null;
  return Math.min(100, Math.max(0, raw));
}

function validThresholdPercent(raw: unknown): number | null {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return null;
  if (raw < 0 || raw > 100) return null;
  return raw;
}

export function normalizePhoneEventListenerConfig(
  config: SchedulePhoneEventListenerConfig | null | undefined,
): SchedulePhoneEventListenerConfig {
  const raw = config && typeof config === 'object' && !Array.isArray(config) ? config : {};
  const wifiSsids: string[] = [];
  if (Array.isArray(raw.wifiSsids)) {
    for (const item of raw.wifiSsids) {
      const ssid = sanitizeSsid(item);
      if (ssid && !wifiSsids.includes(ssid)) wifiSsids.push(ssid);
    }
  }
  const bluetoothDevices: SchedulePhoneBluetoothDeviceTarget[] = [];
  if (Array.isArray(raw.bluetoothDevices)) {
    for (const item of raw.bluetoothDevices) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
      const address = normalizeAddress((item as Record<string, unknown>).address);
      const name =
        typeof (item as Record<string, unknown>).name === 'string'
          ? ((item as Record<string, unknown>).name as string).trim()
          : '';
      if (!address && !name) continue;
      const exists = bluetoothDevices.some(
        (target) =>
          normalizeAddress(target.address) === address &&
          (target.name ?? '').trim().toLowerCase() === name.toLowerCase(),
      );
      if (exists) continue;
      bluetoothDevices.push({
        ...(address ? { address } : {}),
        ...(name ? { name } : {}),
      });
    }
  }
  const batteryThresholds: SchedulePhoneBatteryThreshold[] = [];
  if (Array.isArray(raw.batteryThresholds)) {
    for (const item of raw.batteryThresholds) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
      const record = item as unknown as Record<string, unknown>;
      const direction = record.direction;
      const threshold = validThresholdPercent(record.thresholdPercent);
      if ((direction !== 'below' && direction !== 'above') || threshold === null) continue;
      const exists = batteryThresholds.some(
        (t) => t.direction === direction && Math.abs(t.thresholdPercent - threshold) < 1e-6,
      );
      if (exists) continue;
      batteryThresholds.push({ direction, thresholdPercent: threshold });
    }
  }
  return {
    ...(raw.wifi === true || wifiSsids.length > 0 ? { wifi: true } : {}),
    ...(raw.bluetooth === true || bluetoothDevices.length > 0 ? { bluetooth: true } : {}),
    ...(raw.charging === true ? { charging: true } : {}),
    ...(raw.battery === true || batteryThresholds.length > 0 ? { battery: true } : {}),
    ...(wifiSsids.length > 0 ? { wifiSsids } : {}),
    ...(bluetoothDevices.length > 0 ? { bluetoothDevices } : {}),
    ...(batteryThresholds.length > 0 ? { batteryThresholds } : {}),
  };
}

export function hasActivePhoneListeners(
  config: SchedulePhoneEventListenerConfig | null | undefined,
): boolean {
  const normalized = normalizePhoneEventListenerConfig(config);
  return (
    normalized.wifi === true ||
    normalized.bluetooth === true ||
    normalized.charging === true ||
    normalized.battery === true
  );
}

// ── 事件结构归一化 ──────────────────────────────────────────────────────────

function normalizeEventPayload(
  type: PhoneEventType,
  source: Record<string, unknown>,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  const raw = source.payload && typeof source.payload === 'object' && !Array.isArray(source.payload)
    ? { ...source, ...(source.payload as Record<string, unknown>) }
    : source;

  if (type === 'wifi.connected' || type === 'wifi.disconnected') {
    const ssid = sanitizeSsid(raw.ssid);
    if (ssid) out.ssid = ssid;
    const previousSsid = sanitizeSsid(raw.previousSsid);
    if (previousSsid) out.previousSsid = previousSsid;
    if (raw.networkTransport !== undefined) out.networkTransport = normalizeTransport(raw.networkTransport);
    if (typeof raw.status === 'string' && raw.status.trim()) out.status = raw.status.trim();
    if (typeof raw.degraded === 'boolean') out.degraded = raw.degraded;
    return out;
  }
  if (type === 'bluetooth.connected' || type === 'bluetooth.disconnected') {
    const address = normalizeAddress(raw.deviceAddress);
    if (address) out.deviceAddress = address;
    if (typeof raw.deviceName === 'string' && raw.deviceName.trim()) {
      out.deviceName = raw.deviceName.trim();
    }
    return out;
  }
  if (type === 'charging.started' || type === 'charging.stopped') {
    if (typeof raw.charging === 'boolean') out.charging = raw.charging;
    const batteryPercent = normalizePercent(raw.batteryPercent);
    if (batteryPercent !== null) out.batteryPercent = batteryPercent;
    return out;
  }
  // battery.below / battery.above
  out.direction = type === 'battery.below' ? 'below' : 'above';
  const threshold = validThresholdPercent(raw.thresholdPercent);
  if (threshold !== null) out.thresholdPercent = threshold;
  const batteryPercent = normalizePercent(raw.batteryPercent);
  if (batteryPercent !== null) out.batteryPercent = batteryPercent;
  return out;
}

/**
 * 将原生/上层传入的原始事件归一化为 `eventHistory.v1` 风格结构。
 * 非法事件类型或非对象输入返回 null；未知字段不进入 payload。
 */
export function normalizePhoneEvent(
  raw: unknown,
  now: number = Date.now(),
): NormalizedPhoneEvent | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;
  const rawType = record.type ?? record.eventType ?? record.event;
  if (typeof rawType !== 'string') return null;
  const type = rawType.trim() as PhoneEventType;
  if (!(PHONE_EVENT_TYPES as readonly string[]).includes(type)) return null;
  const occurredAt =
    typeof record.occurredAt === 'number' &&
    Number.isFinite(record.occurredAt) &&
    record.occurredAt >= 0
      ? record.occurredAt
      : now;
  const eventId =
    typeof record.eventId === 'string' && record.eventId.trim()
      ? record.eventId.trim()
      : undefined;
  return {
    schemaVersion: PHONE_EVENT_HISTORY_SCHEMA,
    source: 'phone',
    type,
    occurredAt,
    payload: normalizeEventPayload(type, record),
    ...(eventId ? { eventId } : {}),
  };
}

// ── 过滤 / 去抖 ─────────────────────────────────────────────────────────────

export function matchesPhoneBluetoothTargets(
  targets: readonly SchedulePhoneBluetoothDeviceTarget[] | undefined,
  address: unknown,
  name: unknown,
): boolean {
  const list = Array.isArray(targets) ? targets : [];
  if (list.length === 0) return true;
  const currentAddress = normalizeAddress(address);
  const currentName = typeof name === 'string' ? name.trim() : '';
  if (!currentAddress && !currentName) return false;
  return list.some((target) => {
    const targetAddress = normalizeAddress(target.address);
    const targetName = typeof target.name === 'string' ? target.name.trim() : '';
    return (
      (!!targetAddress && !!currentAddress && targetAddress === currentAddress) ||
      (!!targetName && !!currentName && targetName.toLowerCase() === currentName.toLowerCase())
    );
  });
}

export function shouldEmitPhoneEvent(
  event: NormalizedPhoneEvent,
  config: SchedulePhoneEventListenerConfig,
): boolean {
  const normalized = normalizePhoneEventListenerConfig(config);
  const payload = event.payload;
  switch (event.type) {
    case 'wifi.connected': {
      if (normalized.wifi !== true) return false;
      const targets = normalized.wifiSsids ?? [];
      if (targets.length === 0) return true;
      const ssid = sanitizeSsid(payload.ssid);
      return !!ssid && targets.includes(ssid);
    }
    case 'wifi.disconnected': {
      if (normalized.wifi !== true) return false;
      const targets = normalized.wifiSsids ?? [];
      if (targets.length === 0) return true;
      const ssid = sanitizeSsid(payload.ssid) ?? sanitizeSsid(payload.previousSsid);
      return !!ssid && targets.includes(ssid);
    }
    case 'bluetooth.connected':
    case 'bluetooth.disconnected':
      return (
        normalized.bluetooth === true &&
        matchesPhoneBluetoothTargets(
          normalized.bluetoothDevices,
          payload.deviceAddress,
          payload.deviceName,
        )
      );
    case 'charging.started':
    case 'charging.stopped':
      return normalized.charging === true;
    case 'battery.below':
    case 'battery.above': {
      if (normalized.battery !== true) return false;
      const direction = event.type === 'battery.below' ? 'below' : 'above';
      if (payload.direction !== undefined && payload.direction !== direction) return false;
      const thresholds = normalized.batteryThresholds ?? [];
      if (thresholds.length === 0) return true;
      const threshold = validThresholdPercent(payload.thresholdPercent);
      if (threshold === null) return false;
      return thresholds.some(
        (item) =>
          item.direction === direction && Math.abs(item.thresholdPercent - threshold) < 1e-6,
      );
    }
    default:
      return false;
  }
}

export interface BatteryEdgeDebouncer {
  prime(percent: number | null): void;
  observe(percent: number): BatteryThresholdCrossing[];
  reset(): void;
}

/**
 * 电量阈值边沿去抖（与原生 Kotlin 侧同构）：
 * - prime/首次 observe 只建基线，不触发事件（粘性初值不误报）；
 * - 跨阈值后锁存，只有反向恢复超过滞回带宽（默认 2%）才重新布防，
 *   阈值附近上下抖动不会重复连发。
 */
export function createBatteryEdgeDebouncer(
  thresholds: readonly SchedulePhoneBatteryThreshold[],
  initialPercent?: number | null,
): BatteryEdgeDebouncer {
  const states = thresholds
    .filter(
      (item) =>
        (item.direction === 'below' || item.direction === 'above') &&
        typeof item.thresholdPercent === 'number' &&
        Number.isFinite(item.thresholdPercent) &&
        item.thresholdPercent >= 0 &&
        item.thresholdPercent <= 100,
    )
    .map((item) => ({ threshold: item, latched: false }));
  let initialized = false;
  let lastPercent: number | null = null;

  const normalize = (value: number | null): number | null =>
    typeof value === 'number' && Number.isFinite(value)
      ? Math.min(100, Math.max(0, value))
      : null;

  const prime = (percent: number | null): void => {
    lastPercent = normalize(percent);
    if (lastPercent === null) {
      initialized = false;
      for (const state of states) state.latched = false;
      return;
    }
    initialized = true;
    for (const state of states) {
      state.latched =
        state.threshold.direction === 'below'
          ? lastPercent < state.threshold.thresholdPercent
          : lastPercent > state.threshold.thresholdPercent;
    }
  };

  if (initialPercent !== undefined) prime(initialPercent);

  return {
    prime,
    reset(): void {
      initialized = false;
      lastPercent = null;
      for (const state of states) state.latched = false;
    },
    observe(percent: number): BatteryThresholdCrossing[] {
      const current = normalize(percent);
      if (current === null) return [];
      if (!initialized || lastPercent === null) {
        prime(current);
        return [];
      }
      const previous = lastPercent;
      lastPercent = current;
      const crossings: BatteryThresholdCrossing[] = [];
      for (const state of states) {
        const { direction, thresholdPercent } = state.threshold;
        if (direction === 'below') {
          if (!state.latched && previous >= thresholdPercent && current < thresholdPercent) {
            state.latched = true;
            crossings.push({
              direction: 'below',
              thresholdPercent,
              batteryPercent: current,
            });
          } else if (
            state.latched &&
            current >= Math.min(100, thresholdPercent + BATTERY_HYSTERESIS_PERCENT)
          ) {
            state.latched = false;
          }
        } else {
          if (!state.latched && previous <= thresholdPercent && current > thresholdPercent) {
            state.latched = true;
            crossings.push({
              direction: 'above',
              thresholdPercent,
              batteryPercent: current,
            });
          } else if (
            state.latched &&
            current <= Math.max(0, thresholdPercent - BATTERY_HYSTERESIS_PERCENT)
          ) {
            state.latched = false;
          }
        }
      }
      return crossings;
    },
  };
}

// ── 任务配置推导与同步 ──────────────────────────────────────────────────────

interface DerivedConfig {
  wifi: boolean;
  wifiAny: boolean;
  wifiSsids: Set<string>;
  bluetooth: boolean;
  bluetoothAny: boolean;
  bluetoothDevices: SchedulePhoneBluetoothDeviceTarget[];
  charging: boolean;
  battery: boolean;
  batteryThresholds: SchedulePhoneBatteryThreshold[];
}

function addBluetoothTarget(
  acc: DerivedConfig,
  addressRaw: unknown,
  nameRaw: unknown,
): void {
  const address = normalizeAddress(addressRaw);
  const name = typeof nameRaw === 'string' ? nameRaw.trim() : '';
  if (!address && !name) {
    acc.bluetoothAny = true;
    return;
  }
  const exists = acc.bluetoothDevices.some(
    (target) =>
      normalizeAddress(target.address) === address &&
      (target.name ?? '').trim().toLowerCase() === name.toLowerCase(),
  );
  if (!exists) {
    acc.bluetoothDevices.push({
      ...(address ? { address } : {}),
      ...(name ? { name } : {}),
    });
  }
}

function addBatteryThreshold(
  acc: DerivedConfig,
  direction: unknown,
  thresholdRaw: unknown,
): void {
  if (direction !== 'below' && direction !== 'above') return;
  const threshold = validThresholdPercent(thresholdRaw);
  if (threshold === null) return;
  acc.battery = true;
  const exists = acc.batteryThresholds.some(
    (item) => item.direction === direction && Math.abs(item.thresholdPercent - threshold) < 1e-6,
  );
  if (!exists) acc.batteryThresholds.push({ direction, thresholdPercent: threshold });
}

function walkTriggerExpr(node: unknown, acc: DerivedConfig): void {
  if (!node || typeof node !== 'object' || Array.isArray(node)) return;
  const record = node as Record<string, unknown>;
  const type = record.type;
  if (type === 'phone.wifi') {
    acc.wifi = true;
    const ssid = sanitizeSsid(record.ssid);
    if (ssid) acc.wifiSsids.add(ssid);
    else acc.wifiAny = true;
  } else if (type === 'phone.bluetooth') {
    acc.bluetooth = true;
    addBluetoothTarget(acc, record.deviceAddress, record.deviceName);
  } else if (type === 'phone.charging') {
    acc.charging = true;
  } else if (type === 'phone.battery') {
    addBatteryThreshold(acc, record.direction, record.thresholdPercent);
  }
  if (Array.isArray(record.children)) {
    for (const child of record.children) walkTriggerExpr(child, acc);
  }
  if (record.child !== undefined) walkTriggerExpr(record.child, acc);
}

/**
 * 仅从 enabled 任务的触发器表达式树推导监听配置。
 * 无启用手机本地事件任务时返回空配置（全 false、空数组），调用方应停止监听而非注册。
 */
export function derivePhoneEventListenerConfig(
  tasks: readonly unknown[] | null | undefined,
): SchedulePhoneEventListenerConfig {
  const acc: DerivedConfig = {
    wifi: false,
    wifiAny: false,
    wifiSsids: new Set(),
    bluetooth: false,
    bluetoothAny: false,
    bluetoothDevices: [],
    charging: false,
    battery: false,
    batteryThresholds: [],
  };
  if (Array.isArray(tasks)) {
    for (const task of tasks) {
      if (!task || typeof task !== 'object' || Array.isArray(task)) continue;
      const record = task as Record<string, unknown>;
      if (record.enabled !== true) continue;
      walkTriggerExpr(record.triggerExpr, acc);
    }
  }
  const wifiSsids = acc.wifiAny ? [] : [...acc.wifiSsids];
  const bluetoothDevices = acc.bluetoothAny ? [] : acc.bluetoothDevices;
  return normalizePhoneEventListenerConfig({
    ...(acc.wifi ? { wifi: true } : {}),
    ...(acc.bluetooth ? { bluetooth: true } : {}),
    ...(acc.charging ? { charging: true } : {}),
    ...(acc.battery ? { battery: true } : {}),
    ...(wifiSsids.length > 0 ? { wifiSsids } : {}),
    ...(bluetoothDevices.length > 0 ? { bluetoothDevices } : {}),
    ...(acc.batteryThresholds.length > 0 ? { batteryThresholds: acc.batteryThresholds } : {}),
  });
}

/**
 * 按当前任务列表同步监听：有启用手机本地事件任务才启动；否则调用 stop 反注册。
 * 返回原生调用结果（原生缺失/失败安全 false）。
 */
export async function syncPhoneEventListener(
  tasks: readonly unknown[] | null | undefined,
): Promise<boolean> {
  const config = derivePhoneEventListenerConfig(tasks);
  if (!hasActivePhoneListeners(config)) {
    return stopPhoneEventListener();
  }
  return startPhoneEventListener(config);
}
