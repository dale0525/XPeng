/**
 * 二期只读感知工具（Issue #49）：位置 / Wi-Fi / 室外天气 / App 与设备上下文。
 *
 * 三层物理硬拦截中的「执行层 + 函数内部」两道都落在本文件：
 * - 每个受控工具入口都重新读取**实时**隐私开关（读取失败按全关 fail-closed）；
 * - 开关关闭时在触碰任何定位 / SSID / 逆地理 / 天气客户端之前直接返回
 *   `{ ok: false, blocked: true, reason: 'privacy_disabled' }`；
 * - 任何 getter 异常都安全降级，绝不弹系统权限框，也绝不把敏感原文写入日志。
 */
import {
  DEFAULT_AI_PRIVACY_SETTINGS,
  normalizeAiPrivacySettings,
  type AiContextToolName,
  type AiPrivacySettings,
  type AppAndDeviceContext,
  type AppAndDeviceVehicleSummary,
  type GeoCoordinate,
  type LocationContext,
  type LocationPlaceMatch,
  type LocationUnavailableReason,
  type WeatherContext,
  type WeatherUnavailableReason,
  type WifiContext,
  type WifiUnavailableReason,
} from '../../../../../packages/protocol/src/ai-contracts.ts';
import {
  gcj02ToWgs84,
  haversineDistanceMeters,
  matchFrequentPlace,
  roundCoordKm,
  type FrequentPlaceLike,
} from '../../../../../packages/protocol/src/geo.ts';
import {
  normalizeSsid,
  wifiMatches,
  type ProximitySuppression,
} from '../../../../../packages/protocol/src/proximity-suppression.ts';
import type { WeatherClient } from './weather-client.ts';

export type ContextToolName = AiContextToolName;

export interface DeviceBatteryReading {
  level?: number | null;
  percent?: number | null;
  batteryPercent?: number | null;
  isCharging?: boolean | null;
  charging?: boolean | null;
}

export interface MqttInfo {
  linkState?: string | null;
  latencyMs?: number | null;
  reconnectAttempt?: number | null;
}

export interface BleInfo {
  connected?: boolean | null;
  lastRssi?: number | null;
  proximityAutoUnlockEnabled?: boolean | null;
  lastSuppressionReason?: string | null;
}

export interface VehicleLocationReading {
  lat?: number | null;
  lon?: number | null;
  headingDeg?: number | null;
}

export interface LocationPermissionStatus {
  granted?: boolean;
  locationEnabled?: boolean;
  precise?: boolean;
}

export type WeatherClientLike =
  | Pick<WeatherClient, 'getWeather'>
  | ((lat: number, lon: number) => Promise<WeatherContext> | WeatherContext);

/**
 * 只读感知工具运行依赖。所有获取器都由调用方注入，单测可零原生依赖替换。
 * 隐私开关每次工具调用都会实时读取。
 */
export interface ContextToolDeps {
  getPrivacySettings?: () =>
    | AiPrivacySettings
    | Partial<AiPrivacySettings>
    | null
    | Promise<AiPrivacySettings | Partial<AiPrivacySettings> | null>;

  now?: () => number;

  appVersion?: string | (() => string);
  foreground?: boolean | (() => boolean);
  getForeground?: () => boolean;

  getBattery?: () => DeviceBatteryReading | null | Promise<DeviceBatteryReading | null>;
  getNetworkTransport?: () =>
    | 'wifi'
    | 'cellular'
    | 'none'
    | string
    | null
    | Promise<'wifi' | 'cellular' | 'none' | string | null>;
  getBluetoothEnabled?: () => boolean | null | Promise<boolean | null>;
  bluetoothEnabled?: boolean | null | (() => boolean | null | Promise<boolean | null>);
  getIgnoringBatteryOptimizations?: () =>
    | boolean
    | null
    | Promise<boolean | null>;

  getMqttInfo?: () => MqttInfo | null | Promise<MqttInfo | null>;
  getBleInfo?: () => BleInfo | null | Promise<BleInfo | null>;

  vehicles?:
    | readonly AppAndDeviceVehicleSummary[]
    | (() => readonly AppAndDeviceVehicleSummary[]);
  getVehicles?: () =>
    | readonly AppAndDeviceVehicleSummary[]
    | Promise<readonly AppAndDeviceVehicleSummary[]>;

  getVehicleLocation?: () =>
    | VehicleLocationReading
    | null
    | Promise<VehicleLocationReading | null>;
  currentLocation?: (
    maxAgeMs?: number,
    timeoutMs?: number,
  ) =>
    | { lat: number; lon: number; timeMs?: number; accuracyM?: number }
    | null
    | Promise<{ lat: number; lon: number; timeMs?: number; accuracyM?: number } | null>;
  locationPermission?: () =>
    | LocationPermissionStatus
    | null
    | Promise<LocationPermissionStatus | null>;
  getFrequentPlaces?: () =>
    | readonly FrequentPlaceLike[]
    | ProximitySuppression
    | null
    | Promise<readonly FrequentPlaceLike[] | ProximitySuppression | null>;
  frequentPlaces?:
    | readonly FrequentPlaceLike[]
    | ProximitySuppression
    | (() => readonly FrequentPlaceLike[] | ProximitySuppression | null)
    | null;
  defaultPlaceRadiusM?: number;
  reverseGeocode?: (
    lat: number,
    lon: number,
    timeoutMs?: number,
  ) => string | null | Promise<string | null>;
  geocodeTimeoutMs?: number;

  currentSsid?: () => string | null | Promise<string | null>;
  getSuppression?: () =>
    | ProximitySuppression
    | { wifiSsids?: readonly string[] }
    | null
    | Promise<ProximitySuppression | { wifiSsids?: readonly string[] } | null>;
  suppression?: ProximitySuppression | { wifiSsids?: readonly string[] } | null;

  weatherClient?: WeatherClientLike | null;

  /** 轮次取消感知：AbortSignal 或同步回调任一为真即停止敏感读取并返回 blocked。 */
  signal?: AbortSignal;
  isAborted?: () => boolean;
}

export interface ContextToolBlockedResult {
  ok: false;
  blocked: true;
  reason: 'privacy_disabled' | 'cancelled';
  message: string;
  tool: ContextToolName;
}

export interface ContextToolSuccess<T> {
  ok: true;
  tool: ContextToolName;
  data: T;
}

export type ContextToolResult<T> = ContextToolSuccess<T> | ContextToolBlockedResult;

const CONTEXT_TOOL_NAMES: ReadonlySet<string> = new Set<AiContextToolName>([
  'get_app_and_device_context',
  'get_location_context',
  'get_wifi_context',
  'get_weather_context',
]);

const PRIVACY_GATED_TOOLS: ReadonlySet<string> = new Set<AiContextToolName>([
  'get_location_context',
  'get_wifi_context',
  'get_weather_context',
]);

export function isContextToolName(name: string): name is ContextToolName {
  return CONTEXT_TOOL_NAMES.has(name);
}

export function isPrivacyGatedContextTool(name: string): boolean {
  return PRIVACY_GATED_TOOLS.has(name);
}

/** 注册层与执行层共用的纯判定：缺省/非法设置一律 fail-closed 为关闭。 */
export function isContextToolAllowed(
  name: ContextToolName,
  privacy: Partial<AiPrivacySettings> | null | undefined,
): boolean {
  const normalized = normalizeAiPrivacySettings(privacy);
  if (name === 'get_location_context' || name === 'get_weather_context') {
    return normalized.allowLocation;
  }
  if (name === 'get_wifi_context') return normalized.allowWifi;
  return true;
}

export async function readRealtimePrivacy(
  deps: Pick<ContextToolDeps, 'getPrivacySettings'>,
): Promise<AiPrivacySettings> {
  if (!deps.getPrivacySettings) return { ...DEFAULT_AI_PRIVACY_SETTINGS };
  try {
    return normalizeAiPrivacySettings(await deps.getPrivacySettings());
  } catch {
    return { ...DEFAULT_AI_PRIVACY_SETTINGS };
  }
}

function privacyDisabledMessage(tool: ContextToolName): string {
  if (tool === 'get_wifi_context') {
    return '用户未开启 Wi-Fi 信息共享权限，无法查询当前 Wi-Fi 名称；请告知用户前往「助手设置 → 信息共享与隐私权限」开启后再试';
  }
  if (tool === 'get_weather_context') {
    return '用户未开启位置信息共享权限，无法查询室外天气；请告知用户前往「助手设置 → 信息共享与隐私权限」开启后再试';
  }
  return '用户未开启位置信息共享权限，无法查询位置与人车距离；请告知用户前往「助手设置 → 信息共享与隐私权限」开启后再试';
}

function isContextToolAborted(deps: ContextToolDeps): boolean {
  if (deps.signal?.aborted === true) return true;
  if (typeof deps.isAborted === 'function') {
    try {
      return deps.isAborted() === true;
    } catch {
      // 取消探针异常按已取消处理：宁可少读一次，也不在已失效轮次里继续敏感读取。
      return true;
    }
  }
  return false;
}

function privacyBlockedResult(tool: ContextToolName): ContextToolBlockedResult {
  return {
    ok: false,
    blocked: true,
    reason: 'privacy_disabled',
    message: privacyDisabledMessage(tool),
    tool,
  };
}

function cancelledBlockedResult(tool: ContextToolName): ContextToolBlockedResult {
  return {
    ok: false,
    blocked: true,
    reason: 'cancelled',
    message: '当前轮次已取消，无法继续读取感知信息',
    tool,
  };
}

/** 每个 await 间隔 / 敏感读取前 / 最终返回前都调用：实时判权 + 取消感知，fail-closed。 */
async function checkContextAccess(
  tool: ContextToolName,
  deps: ContextToolDeps,
): Promise<ContextToolBlockedResult | null> {
  if (isContextToolAborted(deps)) return cancelledBlockedResult(tool);
  if (!isPrivacyGatedContextTool(tool)) return null;
  const privacy = await readRealtimePrivacy(deps);
  if (isContextToolAborted(deps)) return cancelledBlockedResult(tool);
  if (isContextToolAllowed(tool, privacy)) return null;
  return privacyBlockedResult(tool);
}

async function gateContextTool(
  tool: ContextToolName,
  deps: ContextToolDeps,
): Promise<ContextToolBlockedResult | null> {
  return checkContextAccess(tool, deps);
}

type ContextAccessGuard = () => Promise<ContextToolBlockedResult | null>;

function ok<T>(tool: ContextToolName, data: T): ContextToolSuccess<T> {
  return { ok: true, tool, data };
}

function finiteNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function finitePair(lat: unknown, lon: unknown): boolean {
  return (
    typeof lat === 'number' &&
    typeof lon === 'number' &&
    Number.isFinite(lat) &&
    Number.isFinite(lon) &&
    lat >= -90 &&
    lat <= 90 &&
    lon >= -180 &&
    lon <= 180
  );
}

function nonEmptyString(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed ? trimmed : null;
}

async function safeRead<T>(fn: (() => T | Promise<T>) | undefined | null, fallback: T): Promise<T> {
  if (typeof fn !== 'function') return fallback;
  try {
    const value = await fn();
    return value === null || value === undefined ? fallback : value;
  } catch {
    return fallback;
  }
}

function readSyncOrString<T>(value: T | (() => T) | undefined | null, fallback: T): T {
  if (typeof value === 'function') {
    try {
      const result = (value as () => T)();
      return result === null || result === undefined ? fallback : result;
    } catch {
      return fallback;
    }
  }
  return value === null || value === undefined ? fallback : value;
}

async function resolveVehicleLocation(deps: ContextToolDeps): Promise<{
  lat: number;
  lon: number;
  headingDeg: number | null;
} | null> {
  if (!deps.getVehicleLocation) return null;
  let raw: VehicleLocationReading | null;
  try {
    raw = (await deps.getVehicleLocation()) as VehicleLocationReading | null;
  } catch {
    return null;
  }
  if (!raw || typeof raw !== 'object') return null;
  if (!finitePair(raw.lat, raw.lon)) return null;
  const heading = finiteNumber(raw.headingDeg);
  return { lat: raw.lat as number, lon: raw.lon as number, headingDeg: heading === null ? null : heading };
}

async function resolvePhoneLocation(
  deps: ContextToolDeps,
  guard?: ContextAccessGuard,
): Promise<{
  phone: GeoCoordinate | null;
  reason: LocationUnavailableReason | null;
  blocked?: ContextToolBlockedResult;
}> {
  const runGuard = async (): Promise<ContextToolBlockedResult | null> =>
    guard ? guard() : null;
  if (deps.locationPermission) {
    let status: LocationPermissionStatus | null = null;
    let permissionFailed = false;
    try {
      status = await deps.locationPermission();
    } catch {
      permissionFailed = true;
    }
    const denied = await runGuard();
    if (denied) return { phone: null, reason: null, blocked: denied };
    if (permissionFailed) {
      return { phone: null, reason: 'unavailable' };
    }
    if (!status || status.granted !== true) {
      return { phone: null, reason: 'permission_denied' };
    }
    if (status.locationEnabled === false) {
      return { phone: null, reason: 'location_disabled' };
    }
    if (status.precise === false) {
      return { phone: null, reason: 'permission_denied' };
    }
  }
  if (!deps.currentLocation) return { phone: null, reason: 'unavailable' };
  const beforeRead = await runGuard();
  if (beforeRead) return { phone: null, reason: null, blocked: beforeRead };
  let fix: { lat: number; lon: number } | null = null;
  let readFailure: LocationUnavailableReason | null = null;
  try {
    fix = await deps.currentLocation(120_000, 6000);
  } catch (error) {
    const name = (error as { name?: string } | null)?.name ?? '';
    const message = String((error as { message?: unknown } | null)?.message ?? '').toLowerCase();
    readFailure =
      name === 'TimeoutError' ||
      name === 'AbortError' ||
      message.includes('timeout') ||
      message.includes('超时')
        ? 'timeout'
        : 'unavailable';
  }
  const afterRead = await runGuard();
  if (afterRead) return { phone: null, reason: null, blocked: afterRead };
  if (readFailure) return { phone: null, reason: readFailure };
  if (!fix || !finitePair(fix.lat, fix.lon)) {
    return { phone: null, reason: 'unavailable' };
  }
  return { phone: { lat: fix.lat, lon: fix.lon }, reason: null };
}

async function resolvePlaces(deps: ContextToolDeps): Promise<readonly FrequentPlaceLike[]> {
  let raw: unknown = null;
  if (deps.getFrequentPlaces) {
    try {
      raw = await deps.getFrequentPlaces();
    } catch {
      raw = null;
    }
  } else if (deps.frequentPlaces !== undefined) {
    try {
      raw = typeof deps.frequentPlaces === 'function' ? await deps.frequentPlaces() : deps.frequentPlaces;
    } catch {
      raw = null;
    }
  }
  if (!raw) return [];
  if (Array.isArray(raw)) return raw as FrequentPlaceLike[];
  if (typeof raw === 'object' && Array.isArray((raw as { places?: unknown }).places)) {
    return (raw as { places: FrequentPlaceLike[] }).places;
  }
  return [];
}

function sanitizeVehicles(raw: readonly AppAndDeviceVehicleSummary[] | null | undefined): AppAndDeviceVehicleSummary[] {
  if (!Array.isArray(raw)) return [];
  const out: AppAndDeviceVehicleSummary[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const record = item as Record<string, unknown>;
    const modelRaw = record.modelName ?? record.vehicleTypeName;
    const typeRaw = record.typeCode ?? record.vehicleTypeCode;
    const modelName = typeof modelRaw === 'string' ? modelRaw.trim() : '';
    const typeCode = typeof typeRaw === 'string' ? typeRaw.trim() : '';
    const vin = typeof record.vin === 'string' ? record.vin.trim() : '';
    const vinTailRaw = typeof record.vinTail === 'string' ? record.vinTail.trim() : '';
    let vinTail = '';
    if (vin.length >= 4) {
      vinTail = vin.slice(-4);
    } else if (!vin && vinTailRaw.length >= 4) {
      vinTail = vinTailRaw.slice(-4);
    }
    // 逐项过滤无效 VIN/短串：缺失、非法或 <4 位不得原样输出，也不得拖垮整组列表。
    if (!vinTail) continue;
    out.push({
      modelName,
      typeCode,
      vinTail,
      current: record.current === true,
    });
  }
  return out;
}

const WEEKDAYS_ZH = ['星期日', '星期一', '星期二', '星期三', '星期四', '星期五', '星期六'] as const;

function pad2(value: number): string {
  return value < 10 ? `0${value}` : String(value);
}

export async function getAppAndDeviceContext(
  deps: ContextToolDeps,
): Promise<ContextToolSuccess<AppAndDeviceContext>> {
  const nowMs = (deps.now ?? Date.now)();
  const date = new Date(nowMs);
  let timezone = 'UTC';
  try {
    const resolved = Intl.DateTimeFormat().resolvedOptions().timeZone;
    if (typeof resolved === 'string' && resolved.trim()) timezone = resolved;
  } catch {
    // 无 Intl 时区能力时回退 UTC。
  }
  const localDate = `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`;
  const localTime = `${pad2(date.getHours())}:${pad2(date.getMinutes())}`;
  const weekday = WEEKDAYS_ZH[date.getDay()] ?? '星期日';

  const rawTransport = await safeRead<unknown>(deps.getNetworkTransport, 'none');
  const transport = rawTransport === 'wifi' || rawTransport === 'cellular' ? rawTransport : 'none';

  const battery = await safeRead<DeviceBatteryReading | null>(deps.getBattery, null);
  const batteryPercent = (() => {
    if (!battery || typeof battery !== 'object') return null;
    const value =
      finiteNumber(battery.level) ??
      finiteNumber(battery.percent) ??
      finiteNumber(battery.batteryPercent);
    if (value === null) return null;
    return Math.max(0, Math.min(100, Math.round(value * 100) / 100));
  })();
  const charging = (() => {
    if (!battery || typeof battery !== 'object') return null;
    if (typeof battery.isCharging === 'boolean') return battery.isCharging;
    if (typeof battery.charging === 'boolean') return battery.charging;
    return null;
  })();

  const bluetoothEnabledRaw = deps.getBluetoothEnabled
    ? await safeRead<boolean | null>(deps.getBluetoothEnabled, null)
    : deps.bluetoothEnabled !== undefined
      ? readSyncOrString<boolean | null>(
          deps.bluetoothEnabled as boolean | null | (() => boolean | null),
          null,
        )
      : null;
  const bluetoothEnabled = typeof bluetoothEnabledRaw === 'boolean' ? bluetoothEnabledRaw : null;

  const appVersionRaw =
    typeof deps.appVersion === 'function'
      ? readSyncOrString<string>(deps.appVersion, '')
      : typeof deps.appVersion === 'string'
        ? deps.appVersion
        : '';
  const appVersion = typeof appVersionRaw === 'string' ? appVersionRaw : '';
  const foregroundRaw = deps.getForeground
    ? readSyncOrString<boolean>(deps.getForeground, false)
    : readSyncOrString<boolean>(deps.foreground, false);
  const foreground = foregroundRaw === true;

  const ignoringRaw = await safeRead<boolean | null>(deps.getIgnoringBatteryOptimizations, null);
  const ignoringBatteryOptimizations =
    typeof ignoringRaw === 'boolean' ? ignoringRaw : null;

  const mqttRaw = await safeRead<MqttInfo | null>(deps.getMqttInfo, null);
  const linkState = nonEmptyString(mqttRaw?.linkState) ?? 'idle';
  const latencyMs = finiteNumber(mqttRaw?.latencyMs);
  const reconnectFinite = finiteNumber(mqttRaw?.reconnectAttempt);
  const reconnectAttempt =
    reconnectFinite === null ? 0 : Math.max(0, Math.trunc(reconnectFinite));

  const bleRaw = await safeRead<BleInfo | null>(deps.getBleInfo, null);
  const bleConnected = bleRaw?.connected === true;
  const lastRssi = finiteNumber(bleRaw?.lastRssi);
  const proximityAutoUnlockEnabled = bleRaw?.proximityAutoUnlockEnabled === true;
  const lastSuppressionReason = nonEmptyString(bleRaw?.lastSuppressionReason);

  let vehiclesRaw: readonly AppAndDeviceVehicleSummary[] | null = null;
  if (deps.getVehicles) {
    vehiclesRaw = await safeRead<readonly AppAndDeviceVehicleSummary[] | null>(deps.getVehicles, []);
  } else if (deps.vehicles !== undefined) {
    vehiclesRaw =
      typeof deps.vehicles === 'function' ? deps.vehicles() : deps.vehicles;
  }
  const vehicles = sanitizeVehicles(vehiclesRaw);

  const data: AppAndDeviceContext = {
    now: {
      timestampMs: nowMs,
      localTime,
      localDate,
      weekday,
      timezone,
    },
    network: { transport },
    device: {
      batteryPercent,
      charging,
      bluetoothEnabled,
    },
    app: {
      version: appVersion,
      foreground,
      ignoringBatteryOptimizations,
    },
    mqtt: {
      linkState,
      latencyMs,
      reconnectAttempt,
    },
    ble: {
      connected: bleConnected,
      lastRssi,
      proximityAutoUnlockEnabled,
      lastSuppressionReason,
    },
    vehicles,
  };
  return ok('get_app_and_device_context', data);
}

export async function getLocationContext(
  deps: ContextToolDeps,
): Promise<ContextToolResult<LocationContext>> {
  const initialGate = await gateContextTool('get_location_context', deps);
  if (initialGate) return initialGate;
  const guard: ContextAccessGuard = () => checkContextAccess('get_location_context', deps);

  const beforeVehicle = await guard();
  if (beforeVehicle) return beforeVehicle;
  const vehicleRaw = await resolveVehicleLocation(deps);
  const afterVehicle = await guard();
  if (afterVehicle) return afterVehicle;
  const vehicle = vehicleRaw
    ? {
        lat: vehicleRaw.lat,
        lon: vehicleRaw.lon,
        coordinateSystem: 'gcj02' as const,
        headingDeg: vehicleRaw.headingDeg,
      }
    : null;

  const beforePhone = await guard();
  if (beforePhone) return beforePhone;
  const phoneRead = await resolvePhoneLocation(deps, guard);
  if (phoneRead.blocked) return phoneRead.blocked;
  const afterPhone = await guard();
  if (afterPhone) return afterPhone;
  const phone = phoneRead.phone
    ? {
        lat: phoneRead.phone.lat,
        lon: phoneRead.phone.lon,
        coordinateSystem: 'wgs84' as const,
      }
    : null;

  let distanceM: number | null = null;
  let distanceKm: number | null = null;
  let vehicleWgs: GeoCoordinate | null = null;
  if (vehicle && finitePair(vehicle.lat, vehicle.lon)) {
    const converted = gcj02ToWgs84(vehicle.lat, vehicle.lon);
    if (finitePair(converted.lat, converted.lon)) {
      vehicleWgs = { lat: converted.lat, lon: converted.lon };
    }
  }
  if (vehicleWgs && phone && finitePair(phone.lat, phone.lon)) {
    const meters = haversineDistanceMeters(vehicleWgs, phone);
    if (Number.isFinite(meters)) {
      distanceM = meters;
      distanceKm = meters / 1000;
    }
  }

  const placeLocation: GeoCoordinate | null = phone
    ? { lat: phone.lat, lon: phone.lon }
    : vehicleWgs;
  const beforePlaces = await guard();
  if (beforePlaces) return beforePlaces;
  const places = await resolvePlaces(deps);
  const afterPlaces = await guard();
  if (afterPlaces) return afterPlaces;
  const matched = matchFrequentPlace(
    places,
    placeLocation,
    typeof deps.defaultPlaceRadiusM === 'number' &&
      Number.isFinite(deps.defaultPlaceRadiusM) &&
      deps.defaultPlaceRadiusM > 0
      ? deps.defaultPlaceRadiusM
      : 100,
  );
  const matchedPlace: LocationPlaceMatch | null = matched
    ? {
        name: matched.name,
        distanceM: matched.distanceM,
        distanceKm: matched.distanceKm,
      }
    : null;

  let address: string | null = null;
  const geocodeTarget = phone
    ? { lat: phone.lat, lon: phone.lon }
    : vehicleWgs;
  if (geocodeTarget && deps.reverseGeocode) {
    const beforeGeocode = await guard();
    if (beforeGeocode) return beforeGeocode;
    let rawAddress: string | null = null;
    try {
      const timeout =
        typeof deps.geocodeTimeoutMs === 'number' &&
        Number.isFinite(deps.geocodeTimeoutMs) &&
        deps.geocodeTimeoutMs > 0
          ? deps.geocodeTimeoutMs
          : 3500;
      rawAddress = await deps.reverseGeocode(geocodeTarget.lat, geocodeTarget.lon, timeout);
    } catch {
      rawAddress = null;
    }
    const afterGeocode = await guard();
    if (afterGeocode) return afterGeocode;
    address = nonEmptyString(rawAddress);
  }

  const finalGate = await guard();
  if (finalGate) return finalGate;
  const data: LocationContext = {
    vehicle,
    phone,
    phoneUnavailableReason: phone ? null : phoneRead.reason ?? 'unavailable',
    distanceM,
    distanceKm,
    matchedPlace,
    address,
  };
  return ok('get_location_context', data);
}

export async function getWifiContext(
  deps: ContextToolDeps,
): Promise<ContextToolResult<WifiContext>> {
  const initialGate = await gateContextTool('get_wifi_context', deps);
  if (initialGate) return initialGate;
  const guard: ContextAccessGuard = () => checkContextAccess('get_wifi_context', deps);

  const unavailable = (reason: WifiUnavailableReason): ContextToolSuccess<WifiContext> =>
    ok('get_wifi_context', {
      ssid: null,
      matchedExceptionWifi: false,
      unavailableReason: reason,
    });

  if (deps.locationPermission) {
    let status: LocationPermissionStatus | null = null;
    let permissionFailed = false;
    try {
      status = await deps.locationPermission();
    } catch {
      permissionFailed = true;
    }
    const denied = await guard();
    if (denied) return denied;
    if (permissionFailed) return unavailable('unavailable');
    if (!status || status.granted !== true) return unavailable('permission_denied');
    if (status.precise === false) return unavailable('permission_denied');
    if (status.locationEnabled === false) return unavailable('location_disabled');
  }
  if (!deps.currentSsid) {
    const gate = await guard();
    if (gate) return gate;
    return unavailable('unavailable');
  }

  const beforeSsid = await guard();
  if (beforeSsid) return beforeSsid;
  let rawSsid: string | null = null;
  let ssidReadFailed = false;
  try {
    rawSsid = await deps.currentSsid();
  } catch {
    ssidReadFailed = true;
  }
  const afterSsid = await guard();
  if (afterSsid) return afterSsid;
  if (ssidReadFailed) return unavailable('unavailable');

  const normalized = normalizeSsid(rawSsid);
  if (normalized === null) {
    if (deps.getNetworkTransport) {
      const beforeTransport = await guard();
      if (beforeTransport) return beforeTransport;
      let transport: string | null = null;
      try {
        transport = await deps.getNetworkTransport();
      } catch {
        transport = null;
      }
      const afterTransport = await guard();
      if (afterTransport) return afterTransport;
      if (transport === 'cellular' || transport === 'none') {
        return unavailable('wifi_disabled');
      }
    }
    const finalGate = await guard();
    if (finalGate) return finalGate;
    return unavailable('unavailable');
  }
  const ssid = (() => {
    let value = String(rawSsid ?? '').trim();
    if (value.length >= 2 && value.startsWith('"') && value.endsWith('"')) {
      value = value.slice(1, -1).trim();
    }
    return value || normalized;
  })();

  let rules: ProximitySuppression | { wifiSsids?: readonly string[] } | null = null;
  if (deps.getSuppression) {
    const beforeRules = await guard();
    if (beforeRules) return beforeRules;
    try {
      rules = await deps.getSuppression();
    } catch {
      rules = null;
    }
    const afterRules = await guard();
    if (afterRules) return afterRules;
  } else if (deps.suppression) {
    rules = deps.suppression;
  }
  const matchedExceptionWifi = (() => {
    if (!rules || !Array.isArray((rules as { wifiSsids?: unknown }).wifiSsids)) return false;
    try {
      return wifiMatches(
        { wifiSsids: [...((rules as { wifiSsids: readonly string[] }).wifiSsids)], places: [] },
        ssid,
      );
    } catch {
      return false;
    }
  })();

  const finalGate = await guard();
  if (finalGate) return finalGate;
  return ok('get_wifi_context', {
    ssid,
    matchedExceptionWifi,
    unavailableReason: null,
  });
}

function degradedWeather(
  reason: WeatherUnavailableReason,
  message: string,
  approximateLocation: GeoCoordinate | null = null,
): WeatherContext & { reason: WeatherUnavailableReason; message: string } {
  return {
    temperatureC: null,
    apparentTemperatureC: null,
    weatherCode: null,
    weatherText: null,
    humidityPercent: null,
    precipitationProbabilityPercent: null,
    windSpeedKmh: null,
    observedAt: null,
    approximateLocation,
    source: null,
    ok: false,
    unavailableReason: reason,
    reason,
    message,
  };
}

function normalizeWeatherResult(
  raw: WeatherContext | null | undefined,
  approximateLocation: GeoCoordinate,
): WeatherContext {
  if (!raw || typeof raw !== 'object') {
    return degradedWeather('unavailable', '天气服务不可用', null);
  }
  const okFlag = raw.ok === true;
  const approximated =
    raw.approximateLocation &&
    finitePair(raw.approximateLocation.lat, raw.approximateLocation.lon)
      ? roundCoordKm(raw.approximateLocation.lat, raw.approximateLocation.lon)
      : okFlag
        ? approximateLocation
        : null;
  return {
    temperatureC: finiteNumber(raw.temperatureC),
    apparentTemperatureC: finiteNumber(raw.apparentTemperatureC),
    weatherCode: finiteNumber(raw.weatherCode),
    weatherText: nonEmptyString(raw.weatherText),
    humidityPercent: finiteNumber(raw.humidityPercent),
    precipitationProbabilityPercent: finiteNumber(raw.precipitationProbabilityPercent),
    windSpeedKmh: finiteNumber(raw.windSpeedKmh),
    observedAt: nonEmptyString(raw.observedAt),
    approximateLocation: approximated,
    source: nonEmptyString(raw.source),
    ok: okFlag,
    unavailableReason: okFlag ? null : (raw.unavailableReason ?? 'unavailable'),
  };
}

export async function getWeatherContext(
  deps: ContextToolDeps,
): Promise<ContextToolResult<WeatherContext>> {
  const initialGate = await gateContextTool('get_weather_context', deps);
  if (initialGate) return initialGate;
  const guard: ContextAccessGuard = () => checkContextAccess('get_weather_context', deps);

  const resolved = await resolveWeatherLocation(deps, guard);
  if (resolved.blocked) return resolved.blocked;
  const location = resolved.location;
  if (!location) {
    const finalGate = await guard();
    if (finalGate) return finalGate;
    return ok('get_weather_context', degradedWeather('no_location', '没有可用的手机或车辆位置，无法查询室外天气'));
  }
  const approximateLocation: GeoCoordinate = roundCoordKm(location.lat, location.lon);
  if (!finitePair(approximateLocation.lat, approximateLocation.lon)) {
    const finalGate = await guard();
    if (finalGate) return finalGate;
    return ok('get_weather_context', degradedWeather('no_location', '位置坐标无效，无法查询室外天气'));
  }
  const client = deps.weatherClient;
  if (!client) {
    const finalGate = await guard();
    if (finalGate) return finalGate;
    return ok(
      'get_weather_context',
      degradedWeather('unavailable', '天气服务不可用', null),
    );
  }
  const beforeRequest = await guard();
  if (beforeRequest) return beforeRequest;
  let raw: WeatherContext | null = null;
  let requestFailed = false;
  try {
    if (typeof client === 'function') {
      raw = await client(approximateLocation.lat, approximateLocation.lon);
    } else {
      raw = await client.getWeather(approximateLocation.lat, approximateLocation.lon);
    }
  } catch {
    requestFailed = true;
  }
  const afterRequest = await guard();
  if (afterRequest) return afterRequest;
  if (requestFailed) {
    return ok(
      'get_weather_context',
      degradedWeather('unavailable', '天气服务请求失败', approximateLocation),
    );
  }
  const finalGate = await guard();
  if (finalGate) return finalGate;
  return ok('get_weather_context', normalizeWeatherResult(raw, approximateLocation));
}

async function resolveWeatherLocation(
  deps: ContextToolDeps,
  guard: ContextAccessGuard,
): Promise<{ location: GeoCoordinate | null; blocked?: ContextToolBlockedResult }> {
  const beforePhone = await guard();
  if (beforePhone) return { location: null, blocked: beforePhone };
  const phoneRead = await resolvePhoneLocation(deps, guard);
  if (phoneRead.blocked) return { location: null, blocked: phoneRead.blocked };
  if (phoneRead.phone && finitePair(phoneRead.phone.lat, phoneRead.phone.lon)) {
    const afterPhone = await guard();
    if (afterPhone) return { location: null, blocked: afterPhone };
    return { location: roundCoordKm(phoneRead.phone.lat, phoneRead.phone.lon) };
  }
  const beforeVehicle = await guard();
  if (beforeVehicle) return { location: null, blocked: beforeVehicle };
  const vehicle = await resolveVehicleLocation(deps);
  const afterVehicle = await guard();
  if (afterVehicle) return { location: null, blocked: afterVehicle };
  if (!vehicle) return { location: null };
  const converted = gcj02ToWgs84(vehicle.lat, vehicle.lon);
  if (!finitePair(converted.lat, converted.lon)) return { location: null };
  return { location: roundCoordKm(converted.lat, converted.lon) };
}

export async function executeContextTool(
  toolName: ContextToolName,
  deps: ContextToolDeps,
): Promise<ContextToolResult<unknown>> {
  switch (toolName) {
    case 'get_app_and_device_context':
      return getAppAndDeviceContext(deps);
    case 'get_location_context':
      return getLocationContext(deps);
    case 'get_wifi_context':
      return getWifiContext(deps);
    case 'get_weather_context':
      return getWeatherContext(deps);
  }
}
