/**
 * 应用外壳：登录态路由 + 三个标签页（车控 / 状态 / 设置）。
 *
 * 没有引 react-navigation：只有「登录 / 三个平级标签」这一层结构，用 useState
 * 切换即可，省掉一整套导航容器。快捷指令配置存在原生 SharedPreferences 里。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AppState, Linking, Modal, Pressable, Share, StatusBar, Text, View } from 'react-native';
import { SafeAreaProvider, useSafeAreaInsets } from 'react-native-safe-area-context';
import type { UserProfile, Vehicle, VehicleStatus } from '@xpeng/protocol/src/vehicles';
import { vehicleModelLabel } from '@xpeng/protocol/src/vehicle-model';
import { SHIFT_STATE_PARK } from '@xpeng/protocol/src/proximity';
import { COMMANDS } from '@xpeng/protocol/src/commands';
import { carLink, type LinkState } from './src/core/car';
import { LIGHT_COLORS, DARK_COLORS } from './src/core/colors';
import { runPileCommand } from './src/core/pile';
import {
  bumpScheduleEpoch,
  getBoundPileMac,
  getScheduleTask,
  listScheduleLogs,
} from './src/core/schedule-store';
import { consumePendingDeepLink, type SchedulePendingDeepLink } from './src/core/native-schedule';
import { isPendingConfirmationLogValid } from './src/ui/schedule/schedule-ui-model';
import {
  ensureScheduleRuntime,
  getScheduleRuntime,
  setScheduleStatusProvider,
  setScheduleVehicleProvider,
  syncScheduleAlarms,
} from './src/core/schedule-task';
import {
  clearWidgetSnapshot,
  invalidateVehicleCache,
  publishConnectionState,
  publishVehicleSwitch,
  publishWidgetSnapshot,
  consumeWidgetPendingConfirm,
} from './src/core/widget-bridge';
import { bleLink, effectiveBleEnabled, setBleKeyEnabled, setRangingCollectorEnabled, type BleV2UiState, type BleV2VaultUiState } from './src/core/ble';
import { sessionStore, type SessionState } from './src/core/session';
import { themeVars, useThemeMode } from './src/core/theme';
import { useUpdater, REPO, type UpdateState } from './src/core/update';
import type { ReleasesWindow } from './src/core/changelog-types';
import {
  clearLog,
  copyReportToClipboard,
  exportLog,
  logInfo,
  native,
  onNetworkChange,
  openAppDetailsSettings,
  openBatteryOptimizationSettings,
  readSelectedVin,
  shareLog,
  StorageKey,
  writeSelectedVin,
} from './src/core/native';
import {
  buildDiagnosticHeader,
  diagLog,
  diagRemoteCapabilities,
  diagStatusSchema,
  diagVehicleFunctions,
  redactor,
  vehicleDiagnosticInput,
} from './src/core/diag';
import { cloudCapabilityLogLine, resolveCloudCapabilities } from '@xpeng/protocol/src/cloud-capability';
import {
  clearRemoteCapabilitiesCache,
  getCachedRemoteCapabilities,
  probeRemoteCapabilities,
  shouldLogRemoteCapabilities,
} from './src/core/remote-capabilities';
import { DEBUG_VEHICLE_PRESETS, debugFunctionPreset } from './src/core/debug-seams';
import {
  DEBUG_ACTIVE_VIN_KEY,
  DEBUG_ACTIVE_VIN_PRESETS,
  DEBUG_DIRTY_SAMPLE_LINES,
} from './src/core/debug-seams';
import { expRangingKey, expV3Key, parseExpEnabled } from './src/core/storage-keys';
import {
  clearVehicleCache,
  readVehicleCache,
  writeVehicleCache,
  type VehicleCacheStorage,
} from './src/core/vehicle-cache';
import { resetV3Materials, runV3ReadOnlyCollection } from './src/core/ble-v3-runtime';
import {
  loadProximityPrefs,
  migrateLegacyProximityPrefs,
  saveProximityPref,
  serializeCalibrationValue,
  serializeSuppressionValue,
} from './src/core/proximity-prefs';
import { selectVehicle } from '@xpeng/protocol/src/vehicle-selection';
import {
  buildHealthReport,
  clearHealthSnapshots,
  debugAppendTrace,
  debugApplyTypeCodeOverride,
  flushHealthSnapshot,
  getHealthHintState,
  initHealthSnapshotCapture,
  probeUnsupportedKeyMeta,
  setActiveVehicle,
  setHealthSnapshotResetListener,
  type HealthHintState,
} from './src/core/health-snapshot-store';
import { DEBUG_TYPE_CODES, bleTier, bleTrunkSupported, straightSummonSupported, proximityAutoUnlockSupported, experimentalRangingVisible, experimentalV3Visible, toKeyTypeCode, isLegacyMonaUnsupported } from '@xpeng/protocol/src/vehicle-capability';
import {
  cloudLockFailureLogLine,
  switchVehicleLogLine,
  vehicleListLogLine,
  type SwitchSource,
} from '@xpeng/protocol/src/diagnostic-log';
import { closeRemoteView } from './src/core/remote-view';
import {
  detectWatchGatewayAvailability,
  readWatchGatewayEnabled,
  requestWatchGatewayPermission,
  setWatchGatewayEnabled as setWatchGatewaySetting,
  subscribeWatchGatewayConnection,
  type WatchGatewayConnection,
} from './src/core/watch-gateway';
import { exitSummon } from './src/core/summon';
import { DEFAULT_CUSTOM_COMMAND_IDS, effectiveWidgetQuickCommands, parseQuickCommands, type CustomCommandId } from './src/core/quick-commands';
import { BottomNav, OfflineBanner, TopBar, type TabKey } from './src/ui/components';
import { SpinnerIcon } from './src/ui/atoms';
import { Icon } from './src/ui/icons';
import { ControlScreen } from './src/ui/screens/Control';
import { ClimateControlSheet } from './src/ui/screens/ClimateControlSheet';
import { BodySecuritySheet } from './src/ui/screens/BodySecuritySheet';
import { CustomCommandSheet } from './src/ui/screens/CustomCommandSheet';
import { LoginScreen } from './src/ui/screens/Login';
import { SettingsScreen } from './src/ui/screens/Settings';
import { StatusScreen } from './src/ui/screens/Status';
import { VehicleLoadFailureView } from './src/ui/screens/VehicleLoadFailureView';
import { RemoteViewSheet } from './src/ui/screens/RemoteViewSheet';
import { StraightSummonSheet } from './src/ui/screens/StraightSummonSheet';
import { ChargerProvider, ConnectChargerSheet, useOpenCharger } from './src/ui/screens/ConnectChargerSheet';
import { ProximityCalibrationSheet } from './src/ui/screens/ProximityCalibrationSheet';
import { VehiclePickerSheet } from './src/ui/screens/VehiclePickerSheet';
import { AdbPushSheet } from './src/ui/screens/AdbPushSheet';
import { TrunkConfirmSheet } from './src/ui/screens/TrunkConfirmSheet';
import { AssistantScreen } from './src/ui/screens/Assistant';
import { useKeyboardInset } from './src/ui/use-keyboard-inset';
import { AiConfigSheet } from './src/ui/AiConfigSheet';
import { createAiController, testAiConnection } from './src/core/ai';
import { statusLocationAvailableLight } from './src/core/ai';
import { weatherClient } from './src/core/ai/weather-client';
import { aiConfigStore } from './src/core/ai-config-store';
import type { AiConfigSummary, AiControllerState } from '@xpeng/protocol/src/ai-contracts';
import { feedbackHoldMs, setCommandRunnerDebugSeams } from './src/ui/command-runner';
import type { ProximityCalibration } from '@xpeng/protocol/src/proximity-calibration';
import { DEFAULT_SUPPRESSION, type ProximitySuppression } from '@xpeng/protocol/src/proximity-suppression';
import {
  availabilityMessage,
  formatMMSS,
  remoteStartAvailability,
  type RemoteStartEffect,
} from './src/core/remote-start';
import {
  remoteStartStore,
  type DebugInjectKind,
  type DebugOnlineMode,
} from './src/core/remote-start-store';
import {
  REMOTE_START_DISABLED_FEEDBACK,
  REMOTE_START_ENDED_FEEDBACK,
  REMOTE_START_EXPIRED_FEEDBACK,
  sendRemoteStart,
} from './src/core/remote-start-service';
import { useRemoteStartWindow } from './src/ui/use-remote-start-window';
import { ConfirmSheet } from './src/ui/confirm-sheet';
import {
  DEBUG_UPDATE_FIXTURES,
  UpdateChangelogModal,
  type ChangelogPhase,
  type DebugUpdateName,
} from './src/ui/update-changelog-modal';

/** 远程启动确认抽屉的两条事实行（固定文案，提到模块级避免每次渲染重建）。 */
const REMOTE_START_FACTS = [
  { icon: 'lock_clock', label: '2 分钟有效窗口' },
  { icon: 'directions_car', label: '上车踩刹车挂挡' },
] as const;

/**
 * 冷启动拉取车辆列表（以及随行 userinfoMask）的短超时（ms）。
 *
 * 只通过局部 Promise.race 约束冷启动这一段，**不缩短** transport.ts 的全局 25s
 * 业务请求超时；断网/5xx 时用户最多等 5s 就落到离线缓存或失败空态页。
 */
const VEHICLE_LOAD_TIMEOUT_MS = 5000;

/** 车辆档案缓存存储适配器：箭头函数包一层，避免原生桥方法丢失上下文。 */
const VEHICLE_CACHE_STORAGE: VehicleCacheStorage = {
  get: (key) => native.storageGet(key),
  set: (key, value) => native.storageSet(key, value),
  remove: (key) => native.storageRemove(key),
};

/** 给任意 Promise 套一个局部超时；计时器在落定后清理。 */
function withTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      const error = new Error(`请求超时（${Math.round(timeoutMs / 1000)}s）`);
      error.name = 'TimeoutError';
      reject(error);
    }, timeoutMs);
  });
  return Promise.race([promise, timeout]).finally(() => {
    if (timer !== undefined) clearTimeout(timer);
  });
}

/** 日志只记录安全错误类别/错误码，绝不打印可能含服务端 desc 的 err.message。 */
const SAFE_ERROR_TAG_PATTERN = /^[A-Za-z0-9_.-]{1,32}$/;
const SENSITIVE_ERROR_TAG_PATTERN =
  /token|secret|password|passwd|credential|cookie|auth|key|mobile|phone|uid|vin/i;

function safeErrorToken(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  if (!SAFE_ERROR_TAG_PATTERN.test(value)) return null;
  if (SENSITIVE_ERROR_TAG_PATTERN.test(value)) return null;
  return value;
}

function errorLogTag(error: unknown): string {
  if (error && typeof error === 'object') {
    const code = (error as { code?: unknown }).code;
    if (typeof code === 'number' && Number.isFinite(code)) return `code=${code}`;
    if (typeof code === 'string') {
      const safeCode = safeErrorToken(code);
      if (safeCode) return `code=${safeCode}`;
    }
    const name = (error as { name?: unknown }).name;
    if (name === 'TimeoutError') return 'timeout';
    if (name === 'TypeError') return 'network';
    const safeName = safeErrorToken(name);
    if (safeName && safeName !== 'Error') return safeName;
  }
  return 'error';
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/**
 * 严格校验账号资料：必须是非 null 普通对象；若含 uid 则必须与当前登录 uid 一致。
 * 仅看 truthy 会把数组/字符串或迟到换号前的资料当成当前账号资料提交。
 */
function isProfileForUid(value: unknown, uid: number | string): value is UserProfile {
  if (!isPlainObject(value)) return false;
  const rawUid = value.uid;
  if (rawUid === undefined || rawUid === null) return true;
  const expected = String(uid).trim();
  if (typeof rawUid === 'number') {
    return Number.isFinite(rawUid) && String(rawUid) === expected;
  }
  if (typeof rawUid === 'string') return rawUid.trim() === expected;
  return false;
}

/** 同一 uid 的车辆档案缓存写/清串行队列：防止旧写入晚于登出清理或新写入落地。 */
const vehicleCacheQueue = new Map<string, Promise<void>>();

function enqueueVehicleCacheOp<T>(uid: number | string, task: () => Promise<T>): Promise<T> {
  const key = String(uid).trim();
  const previous = vehicleCacheQueue.get(key) ?? Promise.resolve();
  const result = previous.catch(() => {}).then(task);
  const tail = result.then(
    () => undefined,
    () => undefined,
  );
  vehicleCacheQueue.set(key, tail);
  void tail.then(() => {
    if (vehicleCacheQueue.get(key) === tail) vehicleCacheQueue.delete(key);
  });
  return result;
}

function settlePromise<T>(
  promise: Promise<T>,
): Promise<{ ok: true; value: T } | { ok: false; reason: unknown }> {
  return promise.then(
    (value) => ({ ok: true as const, value }),
    (reason: unknown) => ({ ok: false as const, reason }),
  );
}

interface VehicleCloudFetchResult {
  vehiclesOk: boolean;
  vehicles: Vehicle[];
  vehiclesError: string | null;
  profileOk: boolean;
  profile: UserProfile | null;
  userError: string | null;
}

/**
 * 冷启动与离线恢复共用的云端档案拉取：并行请求 myVehicles 与 userinfoMask，
 * 共享同一个 5s 截止时间（各自取剩余预算 Math.max(0, deadline - Date.now())），
 * 不触碰 transport 的全局 25s 业务请求超时。
 */
async function fetchVehicleCloud(
  uid: number | string,
  onUnderlying?: (underlying: Promise<unknown>) => void,
): Promise<VehicleCloudFetchResult> {
  const deadline = Date.now() + VEHICLE_LOAD_TIMEOUT_MS;
  const remainingBudget = (): number => Math.max(0, deadline - Date.now());
  const vehiclesCall = sessionStore.call<{ vehicles: Vehicle[] }>('/biz/v5/vehicle/v2/myVehicles', {});
  const profileCall = sessionStore.call<UserProfile>('/resource/app/v3/userinfoMask', {});
  // 局部 5s 超时只释放前台等待：底层调用仍可能排在 serial-call-queue 的慢请求之后。
  // 把真实底层 Promise 交给调用方跟踪，结算后才允许消费待恢复意图。
  const underlying = Promise.allSettled([vehiclesCall, profileCall]);
  onUnderlying?.(underlying);
  const [vehiclesRes, profileRes] = await Promise.all([
    settlePromise(withTimeout(vehiclesCall, remainingBudget())),
    settlePromise(withTimeout(profileCall, remainingBudget())),
  ]);
  const vehiclesOk = vehiclesRes.ok;
  const rawVehicles = vehiclesRes.ok ? vehiclesRes.value : null;
  const rawProfile = profileRes.ok ? profileRes.value : null;
  const profileOk = profileRes.ok && isProfileForUid(rawProfile, uid);
  const profile = profileOk ? rawProfile : null;
  return {
    vehiclesOk,
    vehicles: vehiclesOk && Array.isArray(rawVehicles?.vehicles) ? rawVehicles.vehicles : [],
    vehiclesError: vehiclesRes.ok ? null : errorLogTag(vehiclesRes.reason),
    profileOk,
    profile,
    userError: profileRes.ok
      ? profileOk
        ? null
        : 'invalid-profile'
      : errorLogTag(profileRes.reason),
  };
}

/** 车型体检报告的四态提示文案（Spec §4.13）；空态文案必须与 Spec 原文一致。 */
const HEALTH_HINT_TEXT: Record<HealthHintState, string> = {
  cloudAndBle: '已自动采集云端与蓝牙数据',
  cloudOnly: '已自动采集云端数据，下次车旁正常开关一次车门将自动补齐蓝牙记录',
  unsupported: '已自动采集云端与蓝牙概况',
  none: '尚未采集到数据，进入车控页等待状态刷新后会自动采集',
};

/** 2024 款老款 MONA M03（DM）体检提示：避免老款车主被“已采集”四态文案误导反复提交报告。 */
const LEGACY_MONA_HEALTH_HINT =
  '2024 款 MONA M03 暂不支持云端状态与车控，无需重复提交体检报告。';

/** 空态保护（PM 硬要求）：无任何有效云端或蓝牙快照时绝不写剪贴板、不弹分享。 */
const EMPTY_HEALTH_REPORT_NOTICE = '尚未采集到数据，请先回主车控页等待车辆状态刷新后再试';

/**
 * 仅 `__DEV__` 条件引入演示模块：release 打包时 `__DEV__` 内联为 false，此三元折叠成
 * null，`require` 的死分支连同 demo fixture 一起被摇掉，Release bundle 不含任何演示
 * 字符串，也没有演示入口（按钮/注入全部以 `demo` 为守卫）。
 */
const demo: typeof import('./src/core/demo/demo-bootstrap') | null =
  __DEV__ ? require('./src/core/demo/demo-bootstrap') : null;

/**
 * #36 AI 引擎运行时上下文（模块级 holder）。
 *
 * `createAiController` 是模块级单例，无法闭包组件 state；由 `Shell` 在车辆/读数/
 * 账号/车主身份变化时同步到这份 holder，供引擎每次发消息与工具调用读取当前车况。
 */
const aiRuntimeContext: {
  vehicle: Vehicle | null;
  status: VehicleStatus | null;
  uid: number | null;
  isOwner: boolean;
  vehicles: Vehicle[];
  remoteStartRemainingSec: number | null;
  appVersion: string;
} = {
  vehicle: null,
  status: null,
  uid: null,
  isOwner: false,
  vehicles: [],
  remoteStartRemainingSec: null,
  appVersion: '',
};

/** 从最新遥测提取车辆位置（GCJ-02，仅有限合法坐标；coordValid=0 视为不可信）。 */
function vehicleLocationFromAiStatus(
  status: VehicleStatus | null,
): { lat: number; lon: number; headingDeg: number | null } | null {
  const drive = status?.interval?.drive;
  if (!drive) return null;
  if (typeof drive.coordValid === 'number' && drive.coordValid === 0) return null;
  const lat = drive.latitude;
  const lon = drive.longitude;
  if (
    typeof lat !== 'number' ||
    typeof lon !== 'number' ||
    !Number.isFinite(lat) ||
    !Number.isFinite(lon) ||
    lat < -90 ||
    lat > 90 ||
    lon < -180 ||
    lon > 180
  ) {
    return null;
  }
  const angle = drive.angle;
  return {
    lat,
    lon,
    headingDeg: typeof angle === 'number' && Number.isFinite(angle) ? angle : null,
  };
}

/** 判权前仅轻量存在性判断（共用引擎逻辑），不触碰 lat/lon getter；精确坐标只在授权后读取校验。 */
function vehicleHasAiLocation(status: VehicleStatus | null): boolean {
  return statusLocationAvailableLight(status);
}

/** 未配置空摘要（清除配置/无原生模块降级时用于同步复位 UI 摘要）。 */
const EMPTY_AI_CONFIG_SUMMARY: AiConfigSummary = {
  configured: false,
  providerId: 'custom',
  baseUrl: '',
  model: '',
  reasoningEffort: 'none',
  hasApiKey: false,
  maskedKey: '',
};

/**
 * AI 车控助手控制器：模块级单例（与 `carLink`/`sessionStore` 同模式）。
 *
 * 不能用 `useMemo` + 独立 `dispose()`：React StrictMode / Offscreen 重挂载会先执行
 * cleanup 触发 `dispose()`（清空监听器且不可逆），useMemo 却不重建，重挂载后便订阅到
 * 已销毁实例。提升为单例后只做 subscribe/unsubscribe，永远不 dispose。
 *
 * 依赖接线（#36）：`vehicleProvider` 提供当前车（含 vin / vehicleTypeCode / function /
 * permissions / equipment）、最新读数；`getVehicleStatus` 在每次工具调用时取最新遥测；
 * 明文 Key 仍由 `#36` 默认惰性读取 `aiConfigStore`，UI 不接触明文。
 */
const aiController = createAiController({
  getConfigSummary: () => aiConfigStore.getConfigSummary(),
  vehicleProvider: () => {
    const current = aiRuntimeContext.vehicle;
    if (!current) return null;
    return {
      vehicle: current,
      status: aiRuntimeContext.status,
      ...(aiRuntimeContext.uid !== null ? { uid: aiRuntimeContext.uid } : {}),
      isOwner: aiRuntimeContext.isOwner,
      locationAvailable: vehicleHasAiLocation(aiRuntimeContext.status),
    };
  },
  getVehicleStatus: () => aiRuntimeContext.status,
  subscribeVehicleStatus: (listener) => carLink.subscribeStatus(listener),
  // 二期只读感知接线：隐私开关实时读取 + 车/设备/天气运行态注入。
  getPrivacySettings: () => aiConfigStore.getPrivacySettings(),
  weatherClient,
  appVersion: () => aiRuntimeContext.appVersion,
  getForeground: () => bleLink.foreground,
  getLastStatusAt: () => carLink.lastStatusAt,
  getReconnectAttempt: () => carLink.reconnectAttempt,
  getLastRssi: () => bleLink.lastRssi,
  getLastSuppressionReason: () => bleLink.lastSuppressionReason,
  getRemoteStartRemainingSec: () => aiRuntimeContext.remoteStartRemainingSec,
  getVehicleLocation: () => vehicleLocationFromAiStatus(aiRuntimeContext.status),
  getVehicles: () => {
    const list = Array.isArray(aiRuntimeContext.vehicles) ? aiRuntimeContext.vehicles : [];
    const summaries: Array<{
      modelName: string;
      typeCode: string;
      vinTail: string;
      current: boolean;
    }> = [];
    for (const item of list) {
      if (!item || typeof item !== 'object') continue;
      const vin = typeof item.vin === 'string' ? item.vin.trim() : '';
      if (vin.length < 4) continue;
      summaries.push({
        modelName: typeof item.vehicleTypeName === 'string' ? item.vehicleTypeName : '',
        typeCode: typeof item.vehicleTypeCode === 'string' ? item.vehicleTypeCode : '',
        vinTail: vin.slice(-4),
        current: vin === aiRuntimeContext.vehicle?.vin,
      });
    }
    return summaries;
  },
  getMqttInfo: () => ({
    linkState: carLink.linkState,
    latencyMs: carLink.latencyMs,
    reconnectAttempt: carLink.reconnectAttempt,
  }),
  getBleInfo: () => ({
    connected: bleLink.uiState.connected,
    lastRssi: bleLink.lastRssi,
    proximityAutoUnlockEnabled: bleLink.proximityEnabled,
    lastSuppressionReason: bleLink.lastSuppressionReason,
  }),
  getBattery: () => bleLink.deviceBattery(),
  getNetworkTransport: () => bleLink.networkTransport(),
  getBluetoothEnabled: () => bleLink.bluetoothEnabled(),
  getIgnoringBatteryOptimizations: () => bleLink.isIgnoringBatteryOptimizations(),
  reverseGeocode: (lat, lon, timeoutMs) => bleLink.reverseGeocode(lat, lon, timeoutMs),
  currentLocation: (maxAgeMs, timeoutMs) => bleLink.currentLocation(maxAgeMs, timeoutMs),
  locationPermission: () => bleLink.locationPermission(),
  currentSsid: () => bleLink.currentWifiSsid(),
  getSuppression: () => bleLink.suppression,
  getFrequentPlaces: () => bleLink.suppression.places,
  // 蓝牙私桩：与定时任务共用同一份常用私桩绑定与 runPileCommand 执行器。
  getBoundPileMac: () => getBoundPileMac(),
  pileRunner: (request) =>
    runPileCommand({
      mac: request.mac,
      action: request.action,
      auth: request.auth,
      boundPileMac: request.boundPileMac ?? null,
      ...(request.now !== undefined ? { now: request.now } : {}),
    }),
});

/** 把真实 updater.state 折叠成弹窗底栏可渲染的 phase（ready/downloading/installing/failed）。 */
function deriveChangelogPhase(state: UpdateState): ChangelogPhase {
  if (state.kind === 'downloading') return { kind: 'downloading', done: state.done, total: state.total };
  if (state.kind === 'installing') return { kind: 'installing' };
  if (state.kind === 'failed') return { kind: 'failed', message: state.message };
  return { kind: 'ready' };
}

/** debug 下载模拟的默认总大小（28.6MB），与设计稿「18.4 / 28.6 MB」量级一致。 */
const DEBUG_DOWNLOAD_TOTAL = Math.round(28.6 * 1024 * 1024);

/**
 * 状态字段目录的轻量签名，用于「schema 变化才重写 statusschema 行」。
 *
 * 默认按「路径 + 类型」签名（值抖动不重写）。但充电口 4 个枚举（开/关）必须把**原始数值**
 * 纳入签名：它们只在事件（插拔/合盖）时变化、低频，值一变签名就变、重写一次 statusschema，
 * 体检报告的 `chargePort` 随之刷新——用户无需清日志/重启即可采到开/关两组对照，也不会因
 * 普通状态抖动刷屏。
 *
 * 只在 W4 的订阅回调里做去重；真正落盘内容的字段白名单/脱敏在 `statusSchemaLogLine`。
 */
const STATUS_SCHEMA_SIGNATURE_VALUE_PATHS = new Set([
  'instant.charge.fast_charge_port_status',
  'instant.charge.slow_charge_port_status',
  'instant.charge.charge_gun_status',
  'instant.charge.charge_connector_status',
]);

function statusSchemaSignature(status: unknown): string {
  const parts: string[] = [];
  const walk = (value: unknown, path: string): void => {
    if (value !== null && typeof value === 'object') {
      if (Array.isArray(value)) {
        parts.push(`${path}=array`);
        return;
      }
      const keys = Object.keys(value as Record<string, unknown>).sort();
      if (!keys.length) {
        parts.push(`${path}=object`);
        return;
      }
      for (const key of keys) walk((value as Record<string, unknown>)[key], path ? `${path}.${key}` : key);
      return;
    }
    const type = value === null || value === undefined ? 'null' : typeof value;
    // 仅这 4 个充电口枚举把原始数值纳入签名（其余仍只按类型），值变化才触发重写。
    const leaf =
      STATUS_SCHEMA_SIGNATURE_VALUE_PATHS.has(path) && typeof value === 'number'
        ? `v:${value}`
        : type;
    parts.push(`${path}=${leaf}`);
  };
  if (status !== null && typeof status === 'object' && !Array.isArray(status)) {
    for (const key of Object.keys(status as Record<string, unknown>).sort()) {
      walk((status as Record<string, unknown>)[key], key);
    }
  }
  return parts.join('|');
}

function AppContent() {
  /** 全局「车机应用安装（ADB）」面板：设置入口 + 外部分享冷/热启动都开它。
   *  稳定挂在 Shell 之外（登录态 loading/logged_out/logged_in 之上），登录态切换不卸载/重挂载；
   *  分享消费/去重/ackShare 全部由这个稳定 Sheet 实例负责，它通过 onRequestOpen 请求打开。 */
  const [adbPushVisible, setAdbPushVisible] = useState(false);
  /**
   * 全局「连接充电桩」面板（Issue #55）：登录页免登录入口、车控页入口与后续冷启动失败
   * 空态页统一通过 `useOpenCharger()` 拉起。面板稳定挂在 Shell 之外（登录态 loading /
   * anonymous / relogin / active 之上），登录态切换不会卸载面板或断开已建立的桩链路。
   */
  const [chargerVisible, setChargerVisible] = useState(false);
  const openCharger = useCallback(() => setChargerVisible(true), []);
  const closeCharger = useCallback(() => setChargerVisible(false), []);
  const insets = useSafeAreaInsets();
  return (
    <ChargerProvider openCharger={openCharger}>
      <Shell onOpenAdbPush={() => setAdbPushVisible(true)} />
      <AdbPushSheet
        visible={adbPushVisible}
        onClose={() => setAdbPushVisible(false)}
        onRequestOpen={() => setAdbPushVisible(true)}
        bottomInset={insets.bottom}
      />
      <ConnectChargerSheet
        visible={chargerVisible}
        onClose={closeCharger}
        onChargingSettled={() => {
          // 命令成功后只关弹窗。车辆数据仍由 MQTT 订阅推送驱动，不强制查询：
          // 主动 readStatus 会让车端先推一条查询前的旧快照，再回本次查询的完整回执，
          // 界面会先对后错地翻一次（实测「启动充电后迟迟不变为充电中，重启才正常」）。
          closeCharger();
        }}
      />
    </ChargerProvider>
  );
}

export default function App() {
  return (
    <SafeAreaProvider>
      <AppContent />
    </SafeAreaProvider>
  );
}

/** 冷启动 loading / 有会话但车辆尚未就绪时的极简免登录私桩入口（Issue #55）。 */
function OfflineChargerEntry({ onPress }: { onPress: () => void }) {
  return (
    <Pressable
      onPress={onPress}
      accessibilityRole="button"
      accessibilityLabel="直连小鹏蓝牙私桩（免登录）"
      className="min-h-[48px] px-5 py-3 rounded border border-outline bg-surface-container-low items-center justify-center active:translate-y-[1px]">
      <Text className="text-[13px] font-label font-bold text-on-surface">
        直连小鹏蓝牙私桩（免登录）
      </Text>
    </Pressable>
  );
}

function Shell({ onOpenAdbPush }: { onOpenAdbPush: () => void }) {
  const insets = useSafeAreaInsets();
  const keyboardInset = useKeyboardInset();
  const openCharger = useOpenCharger();
  const [session, setSession] = useState<SessionState>({ kind: 'loading' });
  const [tab, setTab] = useState<TabKey>('control');
  // ── AI 车控助手（Issue #37）：快照订阅 / 配置摘要 / 配置 Sheet 可见性 ──
  // `aiController` 为模块级单例（同 carLink/sessionStore），此处只订阅快照、不负责创建/销毁。
  const [aiState, setAiState] = useState<AiControllerState>(() => aiController.getState());
  const [aiConfigSummary, setAiConfigSummary] = useState<AiConfigSummary>(
    () => aiController.getState().configSummary,
  );
  const [aiConfigSheetVisible, setAiConfigSheetVisible] = useState(false);
  /** 当前是否有可用网络（AI 助手离线降级提示用，复用原生 onNetworkChange）。 */
  const [networkAvailable, setNetworkAvailable] = useState(true);
  /** 冷启动/联网/回前台只触发原生待清理 tag 重试；绝不从 JS 重放旧 uid，避免误伤已重登的新会话。 */
  const retryPendingVaultClears = useCallback((): void => {
    void bleLink.retryPendingVaultClears().catch(() => {});
  }, []);
  useEffect(() => {
    retryPendingVaultClears();
  }, [retryPendingVaultClears]);
  const [vehicle, setVehicle] = useState<Vehicle | null>(null);
  /**
   * 账号下全部车辆。多车切车入口、设置页「共 N 辆」与诊断日志的车辆数都读它。
   *
   * 不能只留 `vehicle` 一个：切车需要候选列表，而单车用户不该为这个列表多看到任何控件。
   */
  const [vehicles, setVehicles] = useState<Vehicle[]>([]);
  const [vehiclePickerVisible, setVehiclePickerVisible] = useState(false);
  const [profile, setProfile] = useState<UserProfile | null>(null);
  /** 离线降级态：当前无法连接小鹏云（冷启动命中本地缓存或刷新失败时置位）。 */
  const [cloudOffline, setCloudOffline] = useState(false);
  const cloudOfflineRef = useRef(false);
  const setCloudOfflineFlag = useCallback((value: boolean) => {
    cloudOfflineRef.current = value;
    setCloudOffline(value);
  }, []);
  /** 无缓存且断网/云端不可达时的失败空态原因；null 表示不处于失败态。 */
  const [vehicleLoadFailure, setVehicleLoadFailure] = useState<'offline' | 'cloud' | null>(null);
  /** 「重试联网」在途态（防连点）。 */
  const [retryingCloud, setRetryingCloud] = useState(false);
  const retryingCloudRef = useRef(false);
  const [status, setStatus] = useState<VehicleStatus | null>(null);
  const [link, setLink] = useState<LinkState>('idle');
  const [latency, setLatency] = useState<number | null>(null);
  /**
   * 蓝牙真实阶段（`ble.ts` 的 `phase`）。
   *
   * 顶栏不能只拿到「ready / 非 ready」：`idle` / `ready` / `disconnected` 是没连上，
   * `preparing` / `connecting` / `backoff` 是正在连，`error` 是故障——三者混成一个
   * 「未连」就等于把蓝牙异常藏起来。
   */
  const [bluetoothPhase, setBluetoothPhase] = useState<BleV2UiState['phase']>('idle');
  /**
   * 真正有没有活动 GATT 链路。`phase === 'ready'` 只表示数字钥匙材料已就绪，
   * 链路本身并不存在——原生 `write` 在没有 GATT 时以 `E_NOT_READY / BLE not
   * subscribed` 拒绝（`XpengBleModule.kt` 的 write 判 `gatt == null || writer ==
   * null`）。把 ready 当「已连接」显示，等于把「按下去没有反应」这件事藏起来。
   */
  const [bluetoothConnected, setBluetoothConnected] = useState(false);
  /**
   * 数字钥匙材料是否已取到（`contextState.kind === 'ready'`）。
   *
   * 与 `bluetoothPhase === 'ready'` 不同：退避重连期间 phase 变成 `backoff`，但材料
   * 仍在手、mac 也记着，靠近标定照样能跑。拿 phase 当判据会把「人在车边刚被踢掉
   * 连接」这种最常见的情形误判成不可标定。
   */
  const [materialsReady, setMaterialsReady] = useState(false);
  const [bleVaultState, setBleVaultState] = useState<BleV2VaultUiState>(() => bleLink.vaultState);
  const [quickCommands, setQuickCommands] = useState<readonly CustomCommandId[]>(DEFAULT_CUSTOM_COMMAND_IDS);
  const [sheetVisible, setSheetVisible] = useState(false);
  const [climateVisible, setClimateVisible] = useState(false);
  const [bodyVisible, setBodyVisible] = useState(false);
  const [bodySection, setBodySection] = useState<'doors' | 'security'>('doors');
  /** 组件尾门一次性确认标记是否拉起主 App 的确认抽屉（W5 `TrunkConfirmSheet`）。 */
  const [widgetTrunkConfirmVisible, setWidgetTrunkConfirmVisible] = useState(false);
  /** 定时任务通知深链（confirm/logId）拉起的待人工确认层。 */
  const [pendingScheduleLink, setPendingScheduleLink] = useState<
    (SchedulePendingDeepLink & { taskTitle?: string }) | null
  >(null);
  /** 递增后通知 Assistant 页切到「定时任务」页签。 */
  const [openScheduleSignal, setOpenScheduleSignal] = useState(0);
  const [openLogsSignal, setOpenLogsSignal] = useState(0);
  const [pendingScheduleBusy, setPendingScheduleBusy] = useState(false);
  const [pendingScheduleError, setPendingScheduleError] = useState<string | null>(null);
  const stagedScheduleLinksRef = useRef<SchedulePendingDeepLink[]>([]);
  const deepLinkSeqRef = useRef(0);
  const deepLinkProcessingRef = useRef(false);
  const processStagedLinksRef = useRef<() => Promise<void>>(async () => {});
  const [remoteViewVisible, setRemoteViewVisible] = useState(false);
  const [summonVisible, setSummonVisible] = useState(false);
  const [unsupported, setUnsupported] = useState<string | null>(null);
  const [theme, setTheme, scheme] = useThemeMode();
  const warningPalette = scheme === 'dark' ? DARK_COLORS : LIGHT_COLORS;
  const [proximityEnabled, setProximityEnabled] = useState(false);
  // 「本车蓝牙数字钥匙」总开关的当前车生效值（由 effectiveBleEnabled 决定，切车时刷新）。
  // null = 尚未读到（冷启动占位），避免初值 false 把「未知」误渲染成「已关闭」短闪。
  const [bleKeyEnabled, setBleKeyEnabledState] = useState<boolean | null>(null);
  /** 03.6 多车型适配实验室：当前车（或 debug 活跃 VIN 覆盖）的二代只测距开关值，默认关。 */
  const [expRangingEnabled, setExpRangingEnabled] = useState(false);
  /** 03.6 多车型适配实验室：当前车（或 debug 活跃 VIN 覆盖）的三代蓝牙实验开关值，默认关。 */
  const [expV3Enabled, setExpV3Enabled] = useState(false);
  /** 调试接缝：活跃 VIN 覆盖（仅 `__DEV__` 与 `debugSeams` 同时为真时生效，验证多车独立记忆）。 */
  const [debugActiveVin, setDebugActiveVin] = useState('');
  const [verboseLog, setVerboseLog] = useState(false);
  // subscribeStatus 的回调建在只依赖登录账号 uid 的 effect 里，闭包里读 state 会永远
  // 停在初始值 false（实测 11-24 全天 0 条 vehicle-state 就是这个原因，虽然后来
  // bleLink.setVerboseLog 生效了、sample 有写，但这条诊断行一直是哑的）。
  const verboseLogRef = useRef(false);
  /** 每次切换自动解闭锁开关递增：权限弹窗期间又关掉/切车时，迟到的授权回包不得把开关写回开。 */
  const proximityToggleSeqRef = useRef(0);
  /** 测距采集开关调用代次：拒权/迟到回包不得覆盖更新的开关或切车状态。 */
  const rangingToggleSeqRef = useRef(0);
  const [calibrationVisible, setCalibrationVisible] = useState(false);
  const [suppression, setSuppression] = useState<ProximitySuppression>(DEFAULT_SUPPRESSION);
  const [suppressionVisible, setSuppressionVisible] = useState(false);
  const [thresholds, setThresholds] = useState(bleLink.currentThresholds());
  /** 诊断日志文件体积（来自原生 logInfo）；null 表示还没读到。 */
  const [logBytes, setLogBytes] = useState<number | null>(null);
  /** 诊断按钮的在途态：防止连点重复导出/分享。 */
  const [logBusy, setLogBusy] = useState(false);
  /** 体检报告复制/分享的在途态（防连点）。 */
  const [reportBusy, setReportBusy] = useState(false);
  /** 设置页采集状态提示（四态文案，由 getHealthHintState 计算）。 */
  const [reportHint, setReportHint] = useState<string>(HEALTH_HINT_TEXT.none);
  /** 仅开发构建且打开 debugSeams 时记录最近一次报告文本（供 UX 审计读预览）。 */
  const [lastReportPreview, setLastReportPreview] = useState<string | null>(null);
  /** 小米手表 Watch Gateway 的开关与可用性（设置页显示）。 */
  const [watchGatewayEnabled, setWatchGatewayEnabledState] = useState(false);
  const [watchGatewayAvailable, setWatchGatewayAvailable] = useState(false);
  const [watchGatewayConnection, setWatchGatewayConnection] = useState<WatchGatewayConnection>({
    running: false,
    connected: false,
    error: null,
  });
  /** 一次性提示（导出位置、清空结果）；与 `unsupported` 分开，措辞才不会被套上「暂不可用」。 */
  const [notice, setNotice] = useState<string | null>(null);
  /** 远程启动窗口视图（App 是唯一订阅点，向车控页与车身控制 Sheet 透传同一份数据）。 */
  const remoteStart = useRemoteStartWindow();
  /** 远程启动的 App 级反馈（窗口结束/到期、下发失败/协议未开通）。 */
  const [remoteFeedback, setRemoteFeedback] = useState<{
    kind: 'success' | 'failed' | 'unconfirmed' | 'idle';
    text: string;
  } | null>(null);
  const [remoteStartConfirmVisible, setRemoteStartConfirmVisible] = useState(false);
  const [remoteStartConfirmBusy, setRemoteStartConfirmBusy] = useState(false);
  const remoteStartConfirmBusyRef = useRef(false);
  /** 调试接缝总开关：默认关，release 下不渲染调试分区。 */
  const [debugSeams, setDebugSeams] = useState(false);
  /**
   * 调试接缝的「模拟车型」覆盖值（StorageKey.debugVehicleTypeOverride）。
   *
   * 单独存一份 state 只为让设置页选中后即时重渲染。它只是「能力判定输入的候选」，
   * 真正是否生效还要过下方 `typeOverride` 的三道门（`__DEV__`、`debugSeams`、合法代号）：
   * debugSeams 关闭或 Release（__DEV__=false）时，即便存储里残留此值也完全无效。
   */
  const [debugVehicleType, setDebugVehicleType] = useState('');
  /** 调试接缝是否真正生效（__DEV__ 且用户已打开开关）；预览/调试按钮仅此时暴露。 */
  const debugSeamsOn = Boolean(__DEV__) && debugSeams;
  /**
   * 「模拟车型」覆盖：只改「能力判定用的车型代号与 function 预设」，不伪造车控链路、
   * 不发假帧、不 mock BLE。
   *
   * 生效必须同时满足三条件（缺一不可）：
   *   1) __DEV__：RN 编译期常量，Release 折叠为 false，整段失效——否则用户在 Release 打开
   *      debugSeams 把代号伪装成 DF，就能绕过本期所有门禁（直线召唤入口、
   *      proximityAutoUnlockSupported、effectiveBleEnabled 等把能力判据当真实值用）；
   *   2) debugSeams：调试总开关未打开时不生效，存储里残留的 debug.vehicleTypeCode 一律无效；
   *   3) 覆盖值必须是 DEBUG_TYPE_CODES ∪ DEBUG_VEHICLE_PRESETS 里的合法代号之一，其它脏值当作无覆盖。
   *
   * 派生只在这里算一次：组件池 effect、界面 caps/trunkSupported 与各页的
   * `capabilityTypeCodeOverride` 都读同一个变量，避免同一表达式抄两份后漂移（P3-10）。
   */
  const typeOverride =
    __DEV__ && debugSeams &&
    ((DEBUG_TYPE_CODES as readonly string[]).includes(debugVehicleType) ||
      (DEBUG_VEHICLE_PRESETS as readonly string[]).includes(debugVehicleType))
      ? debugVehicleType
      : null;
  /** 覆盖生效时按代号注入 function 位预设（P1-3），让非 P5 的「理论兼容」UI 也能演示。 */
  const debugFunction = typeOverride ? debugFunctionPreset(typeOverride) : null;
  // R6：能力判定的唯一入口在这里把车型代号归一一次（carTypeCode → BLE 配置键），
  // 使设置页 03.5 三态与 03.6 实验门禁完全同源。`vehicle.vehicleTypeCode` 原值只留给
  // 信息行展示，不参与能力判定；调试接缝覆盖时以 typeOverride 作为归一输入。
  const capabilityVehicle = vehicle
    ? {
        ...vehicle,
        vehicleTypeCode: toKeyTypeCode(typeOverride ?? vehicle.vehicleTypeCode),
        ...(typeOverride && debugFunction ? { function: debugFunction } : {}),
      }
    : vehicle;
  // 云端专属车控能力（按能力表动态渲染）：判据与 Settings 同源，仅用于 UI 过滤。
  const caps = resolveCloudCapabilities({
    vehicleTypeCode: capabilityVehicle?.vehicleTypeCode ?? '',
    function: capabilityVehicle?.function,
  });
  const trunkSupported =
    bleTrunkSupported(capabilityVehicle?.vehicleTypeCode ?? '') || caps.mqttTrunk;
  /** 调试接缝的活跃 VIN 覆盖（仅 `__DEV__` 与 `debugSeams` 同时为真且命中预设时生效）。 */
  const debugActiveVinValid =
    debugSeamsOn && DEBUG_ACTIVE_VIN_PRESETS.some((preset) => preset.vin === debugActiveVin)
      ? debugActiveVin
      : '';
  /** 03.6 实验开关读写与采集使用的 VIN：调试覆盖优先，否则真实当前车。 */
  const expTargetVin = debugActiveVinValid || (vehicle?.vin ?? '');
  /**
   * 站位对照采样的当前状态（临时取证用，非功能路径）。
   *
   * 它存在的唯一目的：判定「保持 GATT 连接时能不能用连接态 RSSI 判距」。车端在已有
   * 连接时不广播，两条测量路径物理互斥，`measureStation` 会先后跑完再恢复原状。
   */
  const updater = useUpdater();

  /** 跨版本更新日志弹窗：状态机在 App 层，「关于客户端」驻留盒与弹窗共用同一份窗口数据。 */
  const [changelogVisible, setChangelogVisible] = useState(false);
  const [changelogWindow, setChangelogWindow] = useState<ReleasesWindow | null>(null);
  /** debugSeams 注入的更新数据（release 不可见）；非空时覆写弹窗的 window/phase。 */
  const [debugUpdate, setDebugUpdate] = useState<{
    window: ReleasesWindow;
    phase: ChangelogPhase;
    /** 直接注入的态保持静态（如稳定截图）；点按钮触发的才自动推进进度条。 */
    autoAdvance: boolean;
  } | null>(null);

  /** 把 store 返回的一次性 effect 映射为用户可见反馈：结束/到期额外走全局 notice（任意 tab 可见），其余静默。 */
  const applyRemoteStartEffect = useCallback((effect: RemoteStartEffect) => {
    if (effect === 'ended-telemetry') {
      // 车控页的 FeedbackBar 保留，同时用顶部 notice 保证非车控页也能看到。
      setRemoteFeedback({ kind: 'idle', text: REMOTE_START_ENDED_FEEDBACK });
      setNotice(REMOTE_START_ENDED_FEEDBACK);
    } else if (effect === 'ended-expired') {
      setRemoteFeedback({ kind: 'idle', text: REMOTE_START_EXPIRED_FEEDBACK });
      setNotice(REMOTE_START_EXPIRED_FEEDBACK);
    } else if (effect === 'started') {
      // 窗口开启也要有反馈，保证任意 tab 都能确认「已生效」；3 秒清除沿用 remoteFeedback 机制。
      setRemoteFeedback({ kind: 'success', text: '远程启动已生效' });
    }
  }, []);

  // 体检快照采集：挂载即注册诊断行观察者并读取/创建安装盐（只做本地采集，零上传）。
  useEffect(() => {
    initHealthSnapshotCapture();
  }, []);

  useEffect(() => {
    const unsub = sessionStore.subscribe(setSession);
    if (demo) {
      // 仅 __DEV__：先看持久演示标志。命中则注入演示会话，绝不动正常登录流程；
      // 未命中（普通 Debug / Release）完全照旧走 sessionStore.init()。
      void demo
        .bootstrapDemo()
        .then((entered) => {
          if (!entered) sessionStore.init().catch(() => {});
        })
        .catch(() => {
          sessionStore.init().catch(() => {});
        });
    } else {
      sessionStore.init().catch(() => {});
    }
    return unsub;
  }, []);

  useEffect(() => {
    let cancelled = false;
    void readWatchGatewayEnabled()
      .then((enabled) => {
        if (!cancelled) setWatchGatewayEnabledState(enabled);
      })
      .catch(() => {});
    void detectWatchGatewayAvailability()
      .then((available) => {
        if (!cancelled) setWatchGatewayAvailable(available);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => subscribeWatchGatewayConnection(setWatchGatewayConnection), []);

  // AI 控制器：只做订阅/退订（单例永不 dispose），避免 StrictMode 销毁竞态。
  useEffect(() => aiController.subscribe(setAiState), []);
  // #36 引擎运行时上下文同步：当前车 / 最新读数 / 登录账号 uid / 车主身份。
  // 仅在会话 active 且当前车辆归属 uid 与登录 uid 一致时写入，避免切号当帧跨号混写
  // 与非车主 isOwner 权限残留（注销/直切分支会同步复位本 holder）。
  useEffect(() => {
    if (session.kind !== 'active' || vehicleOwnerUid.current !== session.session.uid) return;
    aiRuntimeContext.vehicle = vehicle;
    aiRuntimeContext.status = status;
    aiRuntimeContext.uid = session.session.uid;
    aiRuntimeContext.isOwner = profile !== null && profile.type === 1;
  }, [vehicle, status, session, profile]);
  // 二期只读感知运行态：脱敏多车清单、远程启动剩余倒计时、App 版本同步到模块级 holder。
  useEffect(() => {
    aiRuntimeContext.vehicles = vehicles;
  }, [vehicles]);
  useEffect(() => {
    aiRuntimeContext.remoteStartRemainingSec = remoteStart.active ? remoteStart.remainingSec : null;
  }, [remoteStart.active, remoteStart.remainingSec]);
  useEffect(() => {
    aiRuntimeContext.appVersion = updater.version?.versionName ?? '';
  }, [updater.version?.versionName]);
  const refreshAiSeqRef = useRef(0);
  const refreshAiConfig = useCallback(async (): Promise<void> => {
    // 仅在原生模块可用时覆写摘要：无原生模块降级路径下，切 Tab 会读回 UNSET 覆盖刚保存的摘要。
    if (!aiConfigStore.isAvailable()) return;
    const seq = refreshAiSeqRef.current + 1;
    refreshAiSeqRef.current = seq;
    try {
      const next = await aiConfigStore.getConfigSummary();
      if (seq !== refreshAiSeqRef.current) return;
      setAiConfigSummary(next);
    } catch {
      // 原生模块读取失败一律安全降级，不阻断界面。
    }
  }, []);
  useEffect(() => {
    void refreshAiConfig();
  }, [refreshAiConfig]);
  // 进入助手/设置页时补读一次配置摘要，保证保存/清除后摘要及时刷新。
  useEffect(() => {
    if (tab === 'assistant' || tab === 'settings') void refreshAiConfig();
  }, [tab, refreshAiConfig]);
  // 网络状态：以原生事件为准；初始探测仅在没有更晚的事件到达时生效，卸载后丢弃回包。
  useEffect(() => {
    let cancelled = false;
    let eventReceived = false;
    const unsub = onNetworkChange((e) => {
      eventReceived = true;
      setNetworkAvailable(e.available);
      bleLink.setNetworkAvailable(e.available);
      if (e.available) retryPendingVaultClears();
    });
    void aiConfigStore
      .isNetworkAvailable()
      .then((available) => {
        if (cancelled || eventReceived) return;
        setNetworkAvailable(available);
        bleLink.setNetworkAvailable(available);
        if (available) retryPendingVaultClears();
      })
      .catch(() => {});
    return () => {
      cancelled = true;
      unsub();
    };
  }, [retryPendingVaultClears]);

  // 03.6 多车型适配实验室：切车或切换 debug 活跃 VIN 时按新 vin 读回两个开关桶值（默认关）。
  useEffect(() => {
    const vin = expTargetVin;
    if (!vin) {
      setExpRangingEnabled(false);
      setExpV3Enabled(false);
      return;
    }
    let cancelled = false;
    void Promise.all([
      native.storageGet(expRangingKey(vin)).catch(() => null),
      native.storageGet(expV3Key(vin)).catch(() => null),
    ])
      .then(([rangingRaw, v3Raw]) => {
        if (cancelled) return;
        setExpRangingEnabled(parseExpEnabled(rangingRaw));
        setExpV3Enabled(parseExpEnabled(v3Raw));
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [expTargetVin]);

  const toggleWatchGateway = useCallback(async (enabled: boolean): Promise<void> => {
    if (enabled) {
      const granted = await requestWatchGatewayPermission();
      if (!granted) {
        setNotice('需要「附近设备」权限才能开启手表遥控');
        return;
      }
    }
    await setWatchGatewaySetting(enabled);
    setWatchGatewayEnabledState(enabled);
  }, []);

  useEffect(() => {
    native.storageGet(StorageKey.quickCommands)
      .then((saved) => setQuickCommands(parseQuickCommands(saved)))
      .catch(() => {});
    // 启动时也让桌面组件对齐一次配置：组件读的是同一份 ui.quickCommands，但用户可能
    // 在上次保存后换过键位而组件实例还挂在桌面上，这里补一次重画，避免显示旧键位。
    void native.refreshWidgets().catch(() => 0);
    // 判距配置（开关/标定/例外名单）不再在启动时直接读全局键：它们是**按车**的，
    // 必须等选车完成后由 `switchToVehicle` 按 vin 读取并完成一次性迁移。
    // 在这里读全局键会把「上一辆车」或「别人的车」的标定先装进运行时。
    // 自动闭锁的云端兜底：BLE 发不出去的锁车改走云端 MQTT（service_type 9 / cmd_type 1）。
    // 闭锁天然发生在人已走远、蓝牙已断的时刻，没有这条退路就会像 2026-11-20 那样锁不上。
    bleLink.setCloudLockFallback(async (expectedVin, assertSafe) => {
      // 云端兜底跨几秒 await（补连 + 下发 + 等回执），这期间用户可能已经切了车。
      // 把锁 A 车的意图落到 B 车上是最坏的一种误操作，所以每次下发前现比一次当前车。
      if (typeof assertSafe !== 'function') {
        diagLog('cloud lock abandoned: missing safety guard');
        return false;
      }
      if (vehicleRef.current?.vin !== expectedVin) {
        diagLog(`cloud lock abandoned: switched away from ${redactor.hash(expectedVin)}`);
        return false;
      }
      const def = COMMANDS.find((c) => c.id === 'door.lock');
      if (!def) return false;
      // 云端闭锁发生在离车急需锁车的时刻：若 MQTT 正处于退避或离线，先立刻补连一次。
      if (carLink.linkState !== 'online') {
        await carLink.resume().catch(() => {});
        // 补连同样跨数秒：补连期间用户可能已经切了车，下发前必须再比一次当前车，
        // 否则「锁 A 车」的意图会在补连成功后落到 B 车上。
        if (vehicleRef.current?.vin !== expectedVin) {
          diagLog(`cloud lock abandoned after resume: switched away from ${redactor.hash(expectedVin)}`);
          return false;
        }
      }
      // 最终下发前调用本次调用透传的同步安全守卫：禁用/标定/切车/锁态/
      // 手动意图/例外规则/车况变化立即中止；交叠轮次各自绑定闭包，绝不串用。
      assertSafe();
      const r = await carLink.send(def);
      if (!r.ok) diagLog(cloudLockFailureLogLine(redactor, r));
      return r.ok;
    });
    // 车辆状态续期：车速/驾驶位/车锁只在变化时推送，车停稳后就不再推。
    // 不主动补拉，解闭锁的两个否决门控会在保质期后自动失效——2026-11-24 等红灯
    // 90 秒后座椅状态过期、在车内自动解锁 4 次，就是这条缺失的直接后果；
    // 同一天离车后连续 7 次云端闭锁、22 秒内连解 4 次，也是车锁缓存没有续期。
    //
    // 必须"读到状态才算续期成功"：MQTT 断开时 readStatus 直接返回 null（state≠online），
    // 老写法 `.catch(()=>{})` 把 null 当成功吞掉，日志里看不出续期已经失败——2026-11-29
    // 12:06 断开后正是这样，座椅状态 61 秒过期、门控放行、在车内自动解锁。这里让 null
    // 抛错，由 ble.ts 的 catch 记一行 `vehicle state refresh failed`，不再假装成功。
    bleLink.setVehicleStateRefresher(async () => {
      const s = await carLink.readStatus().catch(() => null);
      if (!s) throw new Error('readStatus returned null (offline or timeout)');
    });
    // 详细日志开关：重启后要恢复，否则用户以为还开着、实际已经回到只记关键事件。
    native.storageGet(StorageKey.proximityVerboseLog).then((saved) => {
      const on = saved === '1';
      verboseLogRef.current = on;
      setVerboseLog(on);
      bleLink.setVerboseLog(on);
    }).catch(() => {});
    // 调试接缝总开关：冷启动读一次，默认隐藏（release 下未打开过就永不显示）。
    native.storageGet(StorageKey.debugSeams)
      .then((saved) => {
        const on = saved === '1';
        setDebugSeams(on);
        setCommandRunnerDebugSeams(on);
      })
      .catch(() => {});
    // 模拟车型覆盖值：冷启动读一次；是否真的生效由派生处的 __DEV__/debugSeams 门决定。
    native.storageGet(StorageKey.debugVehicleTypeOverride)
      .then((saved) => setDebugVehicleType(saved ?? ''))
      .catch(() => {});
    // 活跃 VIN 覆盖值：冷启动读一次；未命中预设时派生处当作无覆盖。
    native.storageGet(DEBUG_ACTIVE_VIN_KEY)
      .then((saved) => setDebugActiveVin(saved ?? ''))
      .catch(() => {});
    const unsubBle = bleLink.subscribe((state) => {
      setBluetoothPhase(state.phase);
      // `connected` 才是 GATT 链路真实状态（ble.ts 的 uiState 只在
      // authenticating/authenticated/command 三个活跃阶段置 true）。
      setBluetoothConnected(state.connected);
      setMaterialsReady(bleLink.contextState.kind === 'ready');
      // 连接态也要进组件快照：组件要区分「离线」与「状态未知」，两者显示与可点性不同。
      void publishConnectionState().catch(() => {});
    });
    const unsubVault = bleLink.subscribeVault(setBleVaultState);
    return () => {
      unsubBle();
      unsubVault();
    };
  }, []);

  const lastBleVaultHintRef = useRef<string | null>(null);
  useEffect(() => {
    const hint = bleVaultState.hint;
    if (hint && hint !== lastBleVaultHintRef.current) setNotice(hint);
    lastBleVaultHintRef.current = hint;
  }, [bleVaultState.hint]);

  useEffect(() => {
    if (!notice) return;
    const timer = setTimeout(() => setNotice(null), 2600);
    return () => clearTimeout(timer);
  }, [notice]);

  useEffect(() => {
    if (!unsupported) return;
    const timer = setTimeout(() => setUnsupported(null), 2400);
    return () => clearTimeout(timer);
  }, [unsupported]);

  /**
   * 更新状态机：从非 available 进入 available 时自动弹一次（且缓存窗口供驻留盒与失败态复用）；
   * 只在回到 idle / current 时清空窗口（已是最新不展示任何驻留提示）。
   * checking 不清窗口：它是「失败→重试下载」的在途态，清掉会让弹窗因 window=null 卸载，
   * 重查再失败时窗口保持 null、弹窗不再重开，错误条与已加载日志上下文随之丢失。
   * 「稍后再说」只关弹窗，不清 available——由这里只在可用窗口变化时动窗口，不受可见性影响。
   */
  const prevUpdateKindRef = useRef<UpdateState['kind']>('idle');
  /** 失败后点「重试下载」：download 只能从 available 发起，故先重查、回到 available 后自动续下。 */
  const pendingDownloadRef = useRef(false);
  useEffect(() => {
    const kind = updater.state.kind;
    if (kind === 'available') {
      setChangelogWindow(updater.state.window);
      if (prevUpdateKindRef.current !== 'available') setChangelogVisible(true);
      if (pendingDownloadRef.current) {
        pendingDownloadRef.current = false;
        void updater.download();
      }
    } else if (kind === 'current') {
      pendingDownloadRef.current = false;
      setChangelogWindow(null);
    } else if (kind === 'idle') {
      // 只在真正回到 idle 时丢弃窗口与 pending；checking 重试在途保留最近窗口。
      pendingDownloadRef.current = false;
      setChangelogWindow(null);
    }
    prevUpdateKindRef.current = kind;
  }, [updater.state]);

  /** debug 下载模拟：仅对用户点按钮触发（autoAdvance）的 downloading 态每 300ms 推进，跑满转 installing。 */
  useEffect(() => {
    if (!debugUpdate || !debugUpdate.autoAdvance || debugUpdate.phase.kind !== 'downloading') return;
    const { done, total } = debugUpdate.phase;
    if (total > 0 && done >= total) {
      setDebugUpdate((prev) =>
        prev && prev.phase.kind === 'downloading' ? { ...prev, phase: { kind: 'installing' } } : prev,
      );
      return;
    }
    const timer = setTimeout(() => {
      setDebugUpdate((prev) => {
        if (!prev || prev.phase.kind !== 'downloading') return prev;
        const current = prev.phase;
        const step = Math.max(1, Math.round(current.total / 20));
        return {
          ...prev,
          phase: { kind: 'downloading', done: Math.min(current.total, current.done + step), total: current.total },
        };
      });
    }, 300);
    return () => clearTimeout(timer);
  }, [debugUpdate]);

  // 远程启动反馈自动清除：与车控反馈同一套时长口径（失败/拒收 8 秒、其余 3 秒），
  // 长短与车控条一致，用户不需要为两种提示学两套节奏。
  //
  // 误清守卫用 effect 依赖：`remoteFeedback` 变化即清掉旧定时器，旧计时器不可能清到
  // 新提示（等价于车控 store 里的反馈 ID 比对）。
  useEffect(() => {
    if (!remoteFeedback) return undefined;
    const holdMs = feedbackHoldMs(remoteFeedback.kind);
    const timer = setTimeout(() => setRemoteFeedback(null), holdMs);
    return () => clearTimeout(timer);
  }, [remoteFeedback]);

  const vehicleRef = useRef<Vehicle | null>(null);
  const profileRef = useRef<UserProfile | null>(null);
  const vehicleOwnerUid = useRef<number | null>(null);
  /** 在途车辆加载锁：按会话代次隔离，旧代次锁不得阻断新会话或复用旧请求。 */
  const vehicleLoadInFlightRef = useRef<{ gen: number; uid: number } | null>(null);
  /** 在途静默恢复请求锁：按会话代次隔离并合并，不重复排队在 session.ts 串行队列后。 */
  const refreshInFlightRef = useRef<{ gen: number; uid: number; manual: boolean; token: number } | null>(null);
  /** 待补偿恢复意图：网络恢复/手动重试撞上初载锁或恢复锁时暂存，锁释放后若仍离线则消费一次。 */
  const pendingRecoveryRef = useRef<{ gen: number; uid: number; manual: boolean } | null>(null);
  /** 最近一次 fetchVehicleCloud 的真实底层 Promise（含串行队列等待）；前台 5s 超时不代表它已结算。 */
  const lastUnderlyingCloudPromiseRef = useRef<{ gen: number; uid: number; promise: Promise<unknown> } | null>(null);
  /** 恢复请求单调令牌：只有当前在途请求的 finally 才允许复位 retrying 状态。 */
  const refreshTokenRef = useRef(0);
  /** 消费 pendingRecoveryRef 的入口（在 refreshVehicleFromCloud 定义后绑定，避免声明顺序环）。 */
  const consumePendingRecoveryRef = useRef<(gen: number, uid: number) => void>(() => {});
  /** 当前 active 会话的 uid：登出/relogin 清理要在会话被清掉前固定目标账号。 */
  const activeUidRef = useRef<number | null>(null);
  /**
   * 会话代次：登出 / relogin / 换号时立即递增，作废在途 loadVehicleAndConnect /
   * refreshVehicleFromCloud / switchToVehicle 与旧锁（即使同一 uid 快速重登也不复用旧请求）。
   */
  const sessionGenRef = useRef(0);
  /** onSessionInvalidated 已处理本次失效的账号：供状态 effect 兜底去重，避免重复递增代次/误用新账号 uid。 */
  const invalidationHandledRef = useRef<{ uid: string | null } | null>(null);
  /**
   * 切车代次（epoch）。
   *
   * 切车流程横跨多个 await（写存储、重连 MQTT、断蓝牙、装配置、备物料）。用户快速连续
   * 切 A→B→A 时，早期流程的后半段会追上来，把界面刷成中间态。每段 await 后都比一次
   * epoch，不是最新一次就整个放弃——界面状态只能由最后一次选择决定。
   */
  const epochRef = useRef(0);
  /** 立即可作废当前会话代次的所有在途车辆加载/刷新/切车与旧锁。 */
  const bumpSessionGeneration = useCallback((): void => {
    sessionGenRef.current += 1;
    epochRef.current += 1;
    vehicleLoadInFlightRef.current = null;
    refreshInFlightRef.current = null;
    pendingRecoveryRef.current = null;
    lastUnderlyingCloudPromiseRef.current = null;
  }, []);
  /** 暂存待补偿恢复意图：合并已有 manual 意图，锁释放后由消费端执行一次。 */
  const markPendingRecovery = useCallback((gen: number, uid: number, manual: boolean): void => {
    const existing = pendingRecoveryRef.current;
    const existingManual =
      existing && existing.gen === gen && existing.uid === uid ? existing.manual : false;
    pendingRecoveryRef.current = { gen, uid, manual: existingManual || manual };
  }, []);
  /** 跟踪底层云端请求 Promise：结算后清引用，并在仍为当前代次时消费暂存的恢复意图。 */
  const trackUnderlyingCloud = useCallback((gen: number, uid: number, promise: Promise<unknown>): void => {
    lastUnderlyingCloudPromiseRef.current = { gen, uid, promise };
    void promise.finally(() => {
      const tracked = lastUnderlyingCloudPromiseRef.current;
      if (tracked && tracked.promise === promise) lastUnderlyingCloudPromiseRef.current = null;
      if (gen === sessionGenRef.current) consumePendingRecoveryRef.current(gen, uid);
    });
  }, []);
  /** 账号下全部车辆的最新值（切车与诊断头需要在回调里读到，不能靠 state 闭包）。 */
  const vehiclesRef = useRef<Vehicle[]>([]);
  /** 每个 vin 已写过 vehiclefunctions 体检行的去重集合（每 vin 每代次（`snapshotEpoch`）一次）。 */
  const functionsLoggedVins = useRef<Set<string>>(new Set());
  /** 每个 vin 已写过的 statusschema 字段目录签名（schema 变才重写）。 */
  const statusSchemaSigRef = useRef<Record<string, string>>({});
  /**
   * 每个 vin 已写过的 remotecap 结果类型（`ok` / `error`）。
   *
   * `error` 不是终态：切车旁路探测超时写了 `result=error`，之后导出日志时补探成功
   * 必须补写一条 `result=ok` 行（error→ok 视为变更）；`ok` 才是终态（P1-5）。
   */
  const remoteCapLoggedVins = useRef<Map<string, 'ok' | 'error'>>(new Map());
  /** 每个 vin 已写过 cloudcap 车型能力概况行的去重集合（每 vin 每代次（`snapshotEpoch`）一次）。 */
  const cloudCapLoggedVins = useRef<Set<string>>(new Set());
  /**
   * 体检快照桶重建代次：桶被清空/换盐（登出、登录失效、设置页「清空日志」）后 +1，
   * 让「切车 / 车辆信息就绪就写一次」的 cloudcap 与 vehiclefunctions 两个 effect 重跑一遍。
   */
  const [snapshotEpoch, setSnapshotEpoch] = useState(0);
  /**
   * 快照桶被整体作废时，复位四个「每 vin 一次」的体检行去重标记。
   *
   * 复位点必须在 store 里：`clearHealthSnapshots` 是桶被重造的唯一入口（登出 / 登录失效 /
   * 设置页「清空日志」/ 换盐重生成都走它）。在那里回调，桶没了标记也一起没了，同一进程内
   * 重建的新桶才能重新写回 [cloud] 四行；否则「清空日志」后新报告的 [cloud] 段恒空。
   * remotecap 还要一并清结果缓存：`ensureRemoteCapabilities` 命中缓存就不补探，
   * 缓存不清这一行永远补不回来。
   */
  useEffect(() => {
    setHealthSnapshotResetListener(() => {
      functionsLoggedVins.current.clear();
      statusSchemaSigRef.current = {};
      remoteCapLoggedVins.current.clear();
      cloudCapLoggedVins.current.clear();
      clearRemoteCapabilitiesCache();
      setSnapshotEpoch((n) => n + 1);
    });
    return () => setHealthSnapshotResetListener(null);
  }, []);
  /** 上一次写入桌面组件的四项快捷池序列化值：内容没变就不重复写/重画（P3-10）。 */
  const lastWidgetPoolRef = useRef<string | null>(null);
  /**
   * 最近一次已触发 BLE Vault 账号清理的活跃会话对象。
   *
   * 显式退出先 purgeAccountCaches，随后 sessionStore.logout() 同步发失效事件又会
   * purgeAccountCaches；按会话对象去重保证一次退出只调用一次 clearAccountVault，
   * 同 uid 重登会创建新会话对象，不会误跳过新会话的清理。
   */
  const lastVaultPurgedSessionRef = useRef<{
    uid: string;
    session: Extract<SessionState, { kind: 'active' }>['session'];
  } | null>(null);
  /**
   * 清理账号相关缓存（登出 / relogin / 直接切号共用同一套）：
   * 按 uid 的车辆档案缓存、组件侧车辆缓存与快照、快捷池去重标记、远程能力缓存。
   */
  const purgeAccountCaches = useCallback((targetUid: number | string | null): void => {
    if (targetUid !== null) {
      const uidKey = String(targetUid);
      const current = sessionStore.current;
      const activeSession = current.kind === 'active' && String(current.session.uid) === uidKey
        ? current.session
        : null;
      const alreadyClearedVault = activeSession !== null
        && lastVaultPurgedSessionRef.current?.uid === uidKey
        && lastVaultPurgedSessionRef.current.session === activeSession;
      if (!alreadyClearedVault) {
        if (activeSession !== null) {
          lastVaultPurgedSessionRef.current = { uid: uidKey, session: activeSession };
        }
        void bleLink.clearAccountVault(targetUid).catch(() => {});
      }
      void enqueueVehicleCacheOp(targetUid, () => clearVehicleCache(VEHICLE_CACHE_STORAGE, targetUid));
    }
    invalidateVehicleCache();
    clearRemoteCapabilitiesCache();
    void clearWidgetSnapshot(() => {
      lastWidgetPoolRef.current = null;
    }).catch(() => {});
  }, []);

  // 会话源头失效（过期/拒收/显式登出）立即作废在途请求并清理当前账号缓存，
  // 不等到下一帧 session 状态渲染，也不依赖车辆是否已装载。
  useEffect(() => {
    const unsub = sessionStore.onSessionInvalidated((invalidatedUid) => {
      const currentActiveUid = activeUidRef.current;
      // 优先使用事件参数 invalidatedUid：A 的迟到失效事件不能误删已登录 B 的档案。
      const staleForActiveAccount =
        invalidatedUid !== null &&
        currentActiveUid !== null &&
        String(currentActiveUid) !== String(invalidatedUid);
      if (staleForActiveAccount) {
        purgeAccountCaches(invalidatedUid);
        return;
      }
      const targetUid =
        invalidatedUid ?? currentActiveUid ?? vehicleOwnerUid.current ?? sessionStore.lastInvalidatedUid;
      bumpSessionGeneration();
      if (targetUid !== null) purgeAccountCaches(targetUid);
      invalidationHandledRef.current = { uid: targetUid === null ? null : String(targetUid) };
    });
    return unsub;
  }, [bumpSessionGeneration, purgeAccountCaches]);
  /** 直线召唤/远程查看是否正在使用：切车时只停真正开着的会话（避免白发退出帧）。 */
  const summonOpenRef = useRef(false);
  const remoteViewOpenRef = useRef(false);
  /**
   * 已完成 `remoteStartStore.hydrate` 的 vin：只有等于当前车 vin 时才允许遥测喂给
   * `syncTelemetry`，避免首帧遥测在 hydrate 之前误清/误触发窗口。切车时先清空再置位。
   */
  const hydratedVinRef = useRef<string | null>(null);
  /** 上一次会话态：仅「active → 非 active」视为登出/失效，避免冷启动 loading 时误清体检快照。 */
  const prevSessionKindRef = useRef<SessionState['kind'] | null>(null);

  /** 按账号写「当前选中车 vin」，键名带上 uid，切号不串数据。 */
  const persistSelectedVin = useCallback(async (uid: number, vin: string): Promise<void> => {
    await writeSelectedVin(uid, vin);
  }, []);

  /**
   * 旁路只读采集官方远程能力键，并按 vin 写 `remotecap` 体检行。
   *
   * 去重按「已写结果类型」而非「是否写过」：`error` 非终态，后续成功（包括导出前
   * `ensureRemoteCapabilities` 的补探）必须补写 `result=ok` 行。失败静默（probe 内部
   * 已 catch），绝不阻断任何业务流程。
   */
  const probeAndLogRemoteCapabilities = useCallback(async (vin: string) => {
    // 离线态早退：仅近车蓝牙/私桩可用，避免静默失败或占用请求队列。
    if (cloudOfflineRef.current) return { vin, result: 'error' as const };
    const result = await probeRemoteCapabilities((path, body) => sessionStore.call(path, body), vin);
    if (shouldLogRemoteCapabilities(remoteCapLoggedVins.current, vin, result.result)) {
      remoteCapLoggedVins.current.set(vin, result.result);
      diagRemoteCapabilities(
        result.result === 'ok'
          ? { vin, result: 'ok', keys: result.keys }
          : { vin, result: 'error', code: result.code, shape: result.shape },
      );
    }
    return result;
  }, []);

  /** 刷新设置页采集状态提示（四态：none/cloudOnly/cloudAndBle/unsupported）。 */
  const refreshHealthHint = useCallback(async (codeOverride?: string): Promise<void> => {
    const current = vehicleRef.current;
    if (!current) {
      setReportHint(HEALTH_HINT_TEXT.none);
      return;
    }
    const code = codeOverride ?? capabilityVehicle?.vehicleTypeCode ?? current.vehicleTypeCode ?? '';
    if (isLegacyMonaUnsupported(toKeyTypeCode(code))) {
      setReportHint(LEGACY_MONA_HEALTH_HINT);
      return;
    }
    const state = await getHealthHintState(current.vin, code);
    setReportHint(HEALTH_HINT_TEXT[state]);
  }, [capabilityVehicle?.vehicleTypeCode]);

  /**
   * 切到指定车辆：清旧车状态 → 持久化选择 → 云端链路 → 组件快照 → BLE → 按车配置。
   *
   * 顺序是防串车的关键：
   * 1. **先清界面状态**（`status = null`）：否则界面会出现「标题已变 B 车、读数还是 A 车」；
   * 2. **先持久化再连接**：冷启动 / 组件无界面任务读的是同一份存储，先写才能同源；
   * 3. **组件快照先作废旧车**（清缓存 + 读数归零）：必须抢在云端切车之前，否则新车
   *    刚拉回的读数会被随后的清空抹掉；
   * 4. **云端再切**：MQTT 是状态来源，切完才有新车数据可推；旧车报文由 carLink 的 vin
   *    过滤挡掉，这里清的是本地残留状态与在途回执；
   * 5. **BLE 最后切**：它需要先释放旧车连接才能拿新车物料（两个 GATT 不能串用），
   *    且 per-vin 配置必须在 prepareV2 之前装好，否则会按旧车的开关/禁区决定行为。
   */
  const switchToVehicle = useCallback(async (
    next: Vehicle,
    uid: number,
    source: SwitchSource,
    list?: Vehicle[],
    opts?: { offline?: boolean },
  ): Promise<void> => {
    const offlineSwitch = opts?.offline === true || cloudOfflineRef.current;
    const previousVin = vehicleRef.current?.vin ?? null;
    if (source !== 'init' && previousVin === next.vin) {
      setVehiclePickerVisible(false);
      return;
    }
    // 演示模式（仅 __DEV__）：离线切车。只改内存选中车与演示读数，跳过持久化、
    // 组件快照作废、MQTT/BLE 链路切换；否则 status 会被清成 null 且再无来源重填。
    if (demo?.isDemoActive()) {
      epochRef.current += 1;
      if (list) {
        vehiclesRef.current = list;
        setVehicles(list);
      }
      setVehicle(next);
      vehicleRef.current = next;
      vehicleOwnerUid.current = uid;
      // 同帧写入 AI 上下文（与 vehicleRef 同位）：避免 onVehicleChanged 后、React commit 前
      // 引擎仍读到旧车/旧读数。
      aiRuntimeContext.vehicle = next;
      aiRuntimeContext.status = demo.getStatus();
      aiRuntimeContext.uid = uid;
      aiRuntimeContext.isOwner = profile !== null && profile.type === 1;
      aiController.onVehicleChanged(next.vin);
      if (previousVin && previousVin !== next.vin) {
        setPendingScheduleLink(null);
        setPendingScheduleError(null);
        setPendingScheduleBusy(false);
        deepLinkSeqRef.current += 1;
        resetV3Materials('vehicle_change');
        void bumpScheduleEpoch('vehicle_switch')
          .then(() => syncScheduleAlarms())
          .catch(() => {});
      }
      setVehiclePickerVisible(false);
      setStatus(demo.getStatus());
      setActiveVehicle(next.vin);
      setLink('online');
      setLatency(42);
      return;
    }
    const sessionGen = sessionGenRef.current;
    const epoch = epochRef.current + 1;
    epochRef.current = epoch;
    const stillCurrent = (): boolean => {
      const current = sessionStore.current;
      return (
        sessionGen === sessionGenRef.current &&
        epoch === epochRef.current &&
        current.kind === 'active' &&
        current.session.uid === uid
      );
    };
    diagLog(switchVehicleLogLine(redactor, previousVin, next.vin, source));

    // 旧车的单车会话（直线召唤 / 远程查看）必须立即停：它们拿的是旧车的 vin 与 MAC，
    // 切车后继续跑等于用新车的能力去收旧车的会话。只停真正开着的，不白发退出帧。
    if (summonOpenRef.current) {
      summonOpenRef.current = false;
      setSummonVisible(false);
      void exitSummon().catch(() => {});
    }
    if (remoteViewOpenRef.current) {
      remoteViewOpenRef.current = false;
      setRemoteViewVisible(false);
      void closeRemoteView().catch(() => {});
    }

    setStatus(null);
    setLatency(null);
    // 与旧车绑定的弹层（标定 / 例外名单）必须一起关：它们拿的是旧车的 MAC 与阈值，
    // 留着窗口继续操作就是拿旧车的配置改新车。
    setCalibrationVisible(false);
    setSuppressionVisible(false);
    setVehicle(next);
    vehicleRef.current = next;
    vehicleOwnerUid.current = uid;
    // 同帧写入 AI 上下文（status 刚被清空为 null），避免 onVehicleChanged 后、commit 前读到旧车。
    aiRuntimeContext.vehicle = next;
    aiRuntimeContext.status = null;
    aiRuntimeContext.uid = uid;
    aiRuntimeContext.isOwner = profile !== null && profile.type === 1;
    // 切车即隔离 AI 会话：清空上一辆车的对话/步骤/挂起确认（同 VIN 早退分支已在上面 return）。
    aiController.onVehicleChanged(next.vin);
    if (previousVin && previousVin !== next.vin) {
      setPendingScheduleLink(null);
      setPendingScheduleError(null);
      setPendingScheduleBusy(false);
      deepLinkSeqRef.current += 1;
      // 切车撤销全部定时任务在途授权，并刷新原生闹钟。
      void bumpScheduleEpoch('vehicle_switch')
        .then(() => syncScheduleAlarms())
        .catch(() => {});
    }
    // 体检快照：切车即把后续诊断行（cap/cloudcap/状态刷新/车控）归到新车的哈希桶；
    // unsupported 车型异步补一次云端钥匙元数据概况（只读白名单、节流、静默不阻断）。
    setActiveVehicle(next.vin);
    if (previousVin && previousVin !== next.vin) resetV3Materials('vehicle_change');
    if (stillCurrent() && !offlineSwitch && bleTier(next.vehicleTypeCode) === 'unsupported') {
      void probeUnsupportedKeyMeta(next.vin, next.vehicleTypeCode, (p, b) => sessionStore.call(p, b)).catch(
        () => {},
      );
    }
    // 切车：读回该车自己的远程启动窗口与调试接缝（陈旧持久化由 store 静默清掉）。
    // 先清 hydrated 标记，hydrate 完成且车未再切走时才置位，避免首帧遥测提前喂给 syncTelemetry。
    hydratedVinRef.current = null;
    void remoteStartStore
      .hydrate(next.vin)
      .catch(() => {})
      .finally(() => {
        if (vehicleRef.current?.vin === next.vin) hydratedVinRef.current = next.vin;
      });
    if (list) {
      vehiclesRef.current = list;
      setVehicles(list);
    }
    setVehiclePickerVisible(false);

    await persistSelectedVin(uid, next.vin);
    if (!stillCurrent()) return;

    // 组件快照必须先作废旧车（清缓存 + 归零读数），再让 `carLink.switchVehicle` 把新车
    // 真实状态拉回来。顺序反过来的话，切车后到达的新车读数会被随后的「清空快照」抹掉，
    // 桌面组件就停在「—」直到下一次状态推送（可能是几分钟后）。
    invalidateVehicleCache();
    await publishVehicleSwitch(next).catch(() => {});
    if (!stillCurrent()) return;

    if (!offlineSwitch) {
      try {
        await carLink.switchVehicle(next.vin, uid);
      } catch (e) {
        console.warn('[shell] 切换车辆失败:', errorLogTag(e));
      }
      if (!stillCurrent()) return;
    } else {
      // 离线切车跳过云端建连：主动断开旧车链路并清空 lastStatus，避免继续保留/推送旧车状态。
      await carLink.disconnect().catch(() => {});
      if (!stillCurrent()) return;
    }

    try {
      await bleLink.switchVehicle(next);
    } catch (e) {
      console.warn('[shell] 切换蓝牙状态失败:', errorLogTag(e));
    }
    if (!stillCurrent()) return;
    // 离线冷启动/离线切车：非阻塞装载本车加密 Vault（含 bleInfo/verifyCode/authDataList），
    // 不等待、不占用 25s 车辆列表超时或主页进入；近场启用统一交给去重激活入口。
    if (offlineSwitch) {
      void bleLink.hydrateFromVault(uid, next.vin).catch(() => {});
    }
    // 切车即刷新「本车蓝牙数字钥匙」总开关的生效值（与路由同一个 effectiveBleEnabled 门）。
    setBleKeyEnabledState(effectiveBleEnabled(next));

    // per-vin 配置：首次读取会把旧全局键的值迁到本车桶并删除旧键（老用户零感知）。
    const prefs = await loadProximityPrefs(next.vin);
    if (!stillCurrent()) return;
    bleLink.applyCalibration(prefs.calibration);
    bleLink.setSuppression(prefs.suppression);
    setThresholds(bleLink.currentThresholds());
    setSuppression(prefs.suppression);
    // P0-3：切车只有「车型开放近场 && 总开关开着」才允许把持久开关喂给 BLE，
    // 否则会让未开放近场/已关蓝牙的车型在后台静默扫描与自动解闭锁。
    const allowProximity = proximityAutoUnlockSupported(next.vehicleTypeCode) && effectiveBleEnabled(next);
    setProximityEnabled(allowProximity && prefs.autoUnlock);
    const proximityResult = await bleLink.setProximityEnabled(allowProximity && prefs.autoUnlock).catch(() => undefined);
    if (!stillCurrent()) return;
    if (proximityResult && proximityResult.permissionDenied) {
      setProximityEnabled(false);
      void saveProximityPref(next.vin, 'autoUnlock', false);
      setNotice('需要「附近设备」权限才能开启靠近自动解闭锁，请在系统设置中允许后重试');
    }

    // 不支持 BLE V2 的车在这里就是空操作，`switchVehicle` 已把蓝牙停干净，只走云控。
    // 离线态跳过云端物料准备（prepareV2 会走 HTTP），避免冷启动被 25s 全局超时拖住。
    if (!offlineSwitch) {
      try {
        await bleLink.autoPrepareV2(next);
      } catch (error) {
        console.warn('[shell] BLE V2 准备失败:', errorLogTag(error));
      }
      if (stillCurrent()) void bleLink.maybeRefreshVault('cold_start').catch(() => {});
    }

    // 旁路只读采集官方远程能力键（不碰 MQTT/不作门禁），成功/失败都只写一行体检日志。
    if (stillCurrent() && !offlineSwitch && !cloudOfflineRef.current) {
      void probeAndLogRemoteCapabilities(next.vin);
    }
  }, [persistSelectedVin, probeAndLogRemoteCapabilities]);

  const loadVehicleAndConnect = useCallback(async (
    uid: number,
    trigger: 'initial' | 'recovery' = 'initial',
  ): Promise<void> => {
    if (demo?.isDemoActive()) return;
    if (vehicleRef.current && vehicleOwnerUid.current === uid) return;
    const before = sessionStore.current;
    if (before.kind !== 'active' || before.session.uid !== uid) return;
    const sessionGen = sessionGenRef.current;
    const epoch = epochRef.current;
    // 同会话代次已有拉取在途：跳过重复请求；旧代次锁不得阻塞同一 uid 快速重登。
    const lock = vehicleLoadInFlightRef.current;
    if (lock && lock.gen === sessionGen && lock.uid === uid) {
      // 重复 initial 触发不是恢复事件；只有真实恢复触发撞上在途初载时才暂存补偿意图。
      if (trigger === 'recovery') markPendingRecovery(sessionGen, uid, false);
      return;
    }
    const trackedUnderlying = lastUnderlyingCloudPromiseRef.current;
    if (trackedUnderlying && trackedUnderlying.gen === sessionGen && trackedUnderlying.uid === uid) {
      // 前台 5s 超时后锁已释放，但底层慢请求仍占着串行队列：别发起注定超时的重试。
      if (trigger === 'recovery') markPendingRecovery(sessionGen, uid, false);
      return;
    }
    vehicleLoadInFlightRef.current = { gen: sessionGen, uid };
    const stillActive = (): boolean => {
      const current = sessionStore.current;
      return (
        sessionGen === sessionGenRef.current &&
        epoch === epochRef.current &&
        current.kind === 'active' &&
        current.session.uid === uid
      );
    };
    /** 命中本地车辆档案缓存：恢复 profile、置离线标记并直进车控主页（跳过云端建连）。 */
    const fallbackToCache = async (): Promise<boolean> => {
      const cached = await readVehicleCache(VEHICLE_CACHE_STORAGE, uid);
      if (!stillActive()) return true;
      if (!cached || cached.vehicles.length === 0) return false;
      const preferred = await readSelectedVin(uid);
      if (!stillActive()) return true;
      const selected = selectVehicle(cached.vehicles, preferred);
      if (!selected) return false;
      setCloudOfflineFlag(true);
      setVehicleLoadFailure(null);
      if (cached.profile) {
        profileRef.current = cached.profile;
        setProfile(cached.profile);
      }
      diagLog(vehicleListLogLine(redactor, cached.vehicles.map(vehicleDiagnosticInput)));
      await migrateLegacyProximityPrefs(selected.vin);
      if (!stillActive()) return true;
      await switchToVehicle(selected, uid, 'init', cached.vehicles, { offline: true });
      return true;
    };
    let failureReason: 'offline' | 'cloud' = 'cloud';
    const failWithoutCache = (reason: 'offline' | 'cloud'): void => {
      if (!stillActive()) return;
      setCloudOfflineFlag(true);
      setVehicleLoadFailure(reason);
    };
    try {
      setVehicleLoadFailure(null);
      // 先做一次原生网络可用性探测：完全离线时不发起注定 25s 的请求，直接读缓存。
      let online = true;
      try {
        online = await aiConfigStore.isNetworkAvailable();
      } catch {
        online = true;
      }
      if (!stillActive()) return;
      if (!online) {
        failureReason = 'offline';
        const restored = await fallbackToCache();
        if (!stillActive()) return;
        if (!restored) failWithoutCache('offline');
        return;
      }
      // 并行拉取 myVehicles 与 userinfoMask，共享同一个 5s 截止时间。
      const fetched = await fetchVehicleCloud(uid, (underlying) =>
        trackUnderlyingCloud(sessionGen, uid, underlying),
      );
      if (fetched.vehiclesError) console.warn('[shell] 读取车辆失败:', fetched.vehiclesError);
      if (fetched.userError) console.warn('[shell] 读取账号资料失败:', fetched.userError);
      if (!stillActive()) return;
      const list = fetched.vehicles;
      if (!fetched.vehiclesOk || list.length === 0) {
        const restored = await fallbackToCache();
        if (!stillActive()) return;
        if (!restored) failWithoutCache('cloud');
        return;
      }
      // 在线成功（非空车辆）：userinfoMask 失败/超时时保留内存或同 uid 既有缓存 profile，
      // 绝不用 null 覆盖已有同账号资料（保住离线/在线 isOwner）。
      let nextProfile: UserProfile | null =
        fetched.profileOk && isProfileForUid(fetched.profile, uid)
          ? fetched.profile
          : isProfileForUid(profileRef.current, uid)
            ? profileRef.current
            : null;
      if (!fetched.profileOk && !nextProfile) {
        const existing = await readVehicleCache(VEHICLE_CACHE_STORAGE, uid);
        if (!stillActive()) return;
        nextProfile = existing?.profile ?? null;
      }
      if (!stillActive()) return;
      // 队内执行时核验会话代次：已失效则跳过写入，但绝不在旧写入完成后追加整桶清除。
      const cacheWritten = await enqueueVehicleCacheOp(uid, () =>
        sessionGen === sessionGenRef.current
          ? writeVehicleCache(VEHICLE_CACHE_STORAGE, uid, list, nextProfile)
          : Promise.resolve(false),
      );
      if (!stillActive()) return;
      // 写盘失败（非法车辆/profile、uid 不匹配或存储异常）绝不提交未校验对象或消条。
      if (!cacheWritten) {
        failWithoutCache('cloud');
        return;
      }
      // 选车与桌面组件同源：先看按账号持久化的 vin，未命中才回退列表第一辆。
      const preferred = await readSelectedVin(uid);
      if (!stillActive()) return;
      const selected = selectVehicle(list, preferred);
      if (!selected) {
        failWithoutCache('cloud');
        return;
      }
      diagLog(vehicleListLogLine(redactor, list.map(vehicleDiagnosticInput)));
      // 首次选车时先把旧全局键一次性迁进本车桶（写成功才删旧键），再把选择交给切车流程。
      // 迁移必须抢在 `carLink.switchVehicle` 之前：网络 IO 一开跑，用户就可能先切到
      // B 车，旧键届时会被 B 车继承。
      await migrateLegacyProximityPrefs(selected.vin);
      if (!stillActive()) return;
      // 数据/profile 已严格校验、偏好读取与写盘成功后才统一提交 React 状态并消条。
      profileRef.current = nextProfile;
      if (nextProfile) setProfile(nextProfile);
      setCloudOfflineFlag(false);
      setVehicleLoadFailure(null);
      await switchToVehicle(selected, uid, 'init', list);
    } catch (error) {
      // 任一未预期异常都要安全退出 loading，绝不永久卡在「正在读取车辆信息…」。
      console.warn('[shell] 车辆加载异常:', errorLogTag(error));
      if (stillActive() && !(vehicleRef.current && vehicleOwnerUid.current === uid)) {
        failWithoutCache(failureReason);
      }
    } finally {
      const currentLock = vehicleLoadInFlightRef.current;
      if (currentLock && currentLock.gen === sessionGen && currentLock.uid === uid) {
        vehicleLoadInFlightRef.current = null;
      }
      consumePendingRecoveryRef.current(sessionGen, uid);
    }
  }, [markPendingRecovery, setCloudOfflineFlag, switchToVehicle, trackUnderlyingCloud]);

  /**
   * 离线态恢复联网/手动「重试联网」时的后台静默重拉。
   *
   * 两项云端请求都成功且 vehicles 非空时才原子更新缓存与内存状态、重连云端并消隐离线提示条；
   * 任一失败或空列表绝不覆盖已有有效缓存/资料，继续保留离线态。manual=true 时给轻量提示。
   */
  const refreshVehicleFromCloud = useCallback(async (manual = false): Promise<boolean> => {
    if (demo?.isDemoActive()) return false;
    const current = sessionStore.current;
    if (current.kind !== 'active') return false;
    const uid = current.session.uid;
    if (vehicleOwnerUid.current != null && vehicleOwnerUid.current !== uid) return false;
    const sessionGen = sessionGenRef.current;
    const epoch = epochRef.current;
    // 初载在途：不丢恢复/重试事件，暂存待初载结束后补偿；手动点击立即给在途反馈。
    const loadLock = vehicleLoadInFlightRef.current;
    if (loadLock && loadLock.gen === sessionGen && loadLock.uid === uid) {
      markPendingRecovery(sessionGen, uid, manual);
      if (manual) {
        retryingCloudRef.current = true;
        setRetryingCloud(true);
      }
      return false;
    }
    // 合并同代次在途恢复请求：跳过重复请求，不排队堆在 session.ts 串行队列后；
    // 但把恢复/手动意图暂存，当前请求结束且仍离线时补偿执行一次。
    const lock = refreshInFlightRef.current;
    if (lock && lock.gen === sessionGen && lock.uid === uid) {
      if (manual) lock.manual = true;
      markPendingRecovery(sessionGen, uid, manual);
      if (manual) {
        retryingCloudRef.current = true;
        setRetryingCloud(true);
      }
      return false;
    }
    const trackedUnderlying = lastUnderlyingCloudPromiseRef.current;
    if (trackedUnderlying && trackedUnderlying.gen === sessionGen && trackedUnderlying.uid === uid) {
      // 前台 5s 超时只释放等待，底层慢请求仍在串行队列中：恢复意图留到其结算后再消费。
      markPendingRecovery(sessionGen, uid, manual);
      if (manual) {
        retryingCloudRef.current = true;
        setRetryingCloud(true);
      }
      return false;
    }
    const token = refreshTokenRef.current + 1;
    refreshTokenRef.current = token;
    refreshInFlightRef.current = { gen: sessionGen, uid, manual, token };
    if (manual) {
      retryingCloudRef.current = true;
      setRetryingCloud(true);
    }
    const stillActive = (): boolean => {
      const next = sessionStore.current;
      return (
        sessionGen === sessionGenRef.current &&
        epoch === epochRef.current &&
        next.kind === 'active' &&
        next.session.uid === uid
      );
    };
    try {
      if (manual) {
        const online = await aiConfigStore.isNetworkAvailable().catch(() => true);
        if (!stillActive()) return false;
        if (!online) {
          setNotice('当前无网络连接，请检查网络后重试');
          return false;
        }
      }
      // 并行拉取 myVehicles 与 userinfoMask，共享同一个 5s 截止时间。
      const fetched = await fetchVehicleCloud(uid, (underlying) =>
        trackUnderlyingCloud(sessionGen, uid, underlying),
      );
      if (fetched.vehiclesError) console.warn('[shell] 刷新车辆失败:', fetched.vehiclesError);
      if (fetched.userError) console.warn('[shell] 刷新账号资料失败:', fetched.userError);
      if (!stillActive()) return false;
      const list = fetched.vehicles;
      if (!fetched.vehiclesOk) {
        if (manual) setNotice('重试联网失败，请稍后再试');
        return false;
      }
      if (list.length === 0) {
        if (manual) setNotice('未能获取车辆信息，请稍后再试');
        return false;
      }
      // 静默恢复/手动重试必须两项都成功才允许覆写缓存与内存并消隐离线提示条。
      if (!fetched.profileOk || !fetched.profile) {
        if (manual) setNotice('重试联网失败，请稍后再试');
        return false;
      }
      const nextProfile: UserProfile = fetched.profile;
      // 队内执行时核验会话代次：已失效则跳过写入，但绝不在旧写入完成后追加整桶清除。
      const cacheWritten = await enqueueVehicleCacheOp(uid, () =>
        sessionGen === sessionGenRef.current
          ? writeVehicleCache(VEHICLE_CACHE_STORAGE, uid, list, nextProfile)
          : Promise.resolve(false),
      );
      if (!stillActive()) return false;
      if (!cacheWritten) {
        if (manual) setNotice('重试联网失败，请稍后再试');
        return false;
      }
      const previous = vehicleRef.current;
      let selected: Vehicle | null = null;
      if (previous) {
        selected = list.find((item) => item.vin === previous.vin) ?? null;
      }
      if (!selected) {
        const preferred = await readSelectedVin(uid);
        if (!stillActive()) return false;
        selected = selectVehicle(list, preferred);
      }
      if (!selected) {
        if (manual) setNotice('重试联网失败，请稍后再试');
        return false;
      }
      // 校验/偏好读取/写盘都成功后统一提交 React 状态并消条。
      profileRef.current = nextProfile;
      setProfile(nextProfile);
      vehiclesRef.current = list;
      setVehicles(list);
      aiRuntimeContext.vehicles = list;
      setCloudOfflineFlag(false);
      setVehicleLoadFailure(null);
      if (!previous || previous.vin !== selected.vin) {
        // 无车（失败空态）或原选中车已不在云端列表：走完整切车流程建立云端/BLE。
        await switchToVehicle(selected, uid, 'init', list);
        return true;
      }
      // 尽量保持用户当前选中车辆不被打断：只刷新车辆对象与资料，并重连云端/MQTT。
      vehicleRef.current = selected;
      setVehicle(selected);
      aiRuntimeContext.vehicle = selected;
      void carLink.switchVehicle(selected.vin, uid).catch((error) => {
        console.warn('[shell] 恢复云端连接失败:', errorLogTag(error));
      });
      void bleLink.autoPrepareV2(selected).catch(() => {});
      return true;
    } catch (error) {
      console.warn('[shell] 刷新车辆异常:', errorLogTag(error));
      if (manual && stillActive()) setNotice('重试联网失败，请稍后再试');
      return false;
    } finally {
      const currentLock = refreshInFlightRef.current;
      // 旧请求（含旧 manual）的 finally 不得清除新代次的锁或 retrying 状态。
      if (currentLock && currentLock.token === token) {
        refreshInFlightRef.current = null;
        retryingCloudRef.current = false;
        setRetryingCloud(false);
      }
      consumePendingRecoveryRef.current(sessionGen, uid);
    }
  }, [markPendingRecovery, setCloudOfflineFlag, switchToVehicle, trackUnderlyingCloud]);

  /** 离线提示条「重试联网」：manual 刷新并带在途态防重复点击。 */
  const retryCloudConnection = useCallback(() => {
    if (retryingCloudRef.current) return;
    void refreshVehicleFromCloud(true);
  }, [refreshVehicleFromCloud]);

  // 初载/恢复任务结束且仍处于离线态时，自动消费暂存的待恢复意图执行一次补偿重试。
  consumePendingRecoveryRef.current = (gen: number, uid: number): void => {
    const pending = pendingRecoveryRef.current;
    if (!pending || pending.gen !== gen || pending.uid !== uid) return;
    if (gen !== sessionGenRef.current) {
      pendingRecoveryRef.current = null;
      return;
    }
    const current = sessionStore.current;
    if (current.kind !== 'active' || current.session.uid !== pending.uid) {
      pendingRecoveryRef.current = null;
      return;
    }
    const loadLock = vehicleLoadInFlightRef.current;
    if (loadLock && loadLock.gen === gen && loadLock.uid === pending.uid) return;
    const refreshLock = refreshInFlightRef.current;
    if (refreshLock && refreshLock.gen === gen && refreshLock.uid === pending.uid) return;
    // 底层真实请求尚未结算（5s 超时只释放了前台等待）：保留待恢复意图，等其 finally 再消费。
    const trackedUnderlying = lastUnderlyingCloudPromiseRef.current;
    if (trackedUnderlying && trackedUnderlying.gen === gen && trackedUnderlying.uid === pending.uid) return;
    pendingRecoveryRef.current = null;
    if (!cloudOfflineRef.current) {
      if (!refreshLock) {
        retryingCloudRef.current = false;
        setRetryingCloud(false);
      }
      return;
    }
    void refreshVehicleFromCloud(pending.manual);
  };


  /** 弹层是从哪打开的：只影响日志里的来源字段，不影响切车流程。 */
  const pickerSourceRef = useRef<SwitchSource>('topbar');

  /** 顶栏/设置页的切车入口：同一份弹层，触发来源分开记账。 */
  const openVehiclePicker = useCallback((source: 'topbar' | 'settings'): void => {
    if (vehiclesRef.current.length <= 1) return;
    pickerSourceRef.current = source;
    setVehiclePickerVisible(true);
  }, []);

  const pickVehicle = useCallback((next: Vehicle): void => {
    const current = sessionStore.current;
    if (current.kind !== 'active') return;
    void switchToVehicle(next, current.session.uid, pickerSourceRef.current);
  }, [switchToVehicle]);

  /**
   * 地库/断网冷启动时首次 myVehicles 可能失败（vehicle 仍为 null）。在 token
   * 变化、切回前台、网络恢复时补拉一次；已加载车辆直接返回，不碰已在线 MQTT。
   */
  const retryVehicleLoad = useCallback((recovery = false) => {
    const current = sessionStore.current;
    if (current.kind !== 'active') return;
    if (vehicleRef.current && vehicleOwnerUid.current === current.session.uid) {
      // 已用缓存进主页但处于离线态：只有真实联网恢复/手动重试才静默重拉，
      // 首次进入 active 的重复 initial effect 不得在无网时多发一次云端请求。
      if (recovery && cloudOfflineRef.current) void refreshVehicleFromCloud();
      return;
    }
    void loadVehicleAndConnect(current.session.uid, recovery ? 'recovery' : 'initial');
  }, [loadVehicleAndConnect, refreshVehicleFromCloud]);

  useEffect(() => {
    const prevSessionKind = prevSessionKindRef.current;
    prevSessionKindRef.current = session.kind;
    if (session.kind === 'active') {
      // 会话就绪后全量同步当前账号的定时任务闹钟（loading 阶段不得触发清空）。
      void syncScheduleAlarms().catch(() => {});
    }
    if (session.kind !== 'active') {
      // 冷启动/会话恢复中的瞬态（loading）不拆 BLE：此时会话还没确定，拆了会与随后
      // 恢复出的真实车辆切车形成「关蓝牙→开蓝牙」抖动（2026-12-20 12:32:36 实测
      // cap typeCode= 空 → bluetooth disabled → 2s 后 tier=verified 恢复，方案 1b）。
      // 真正的登出（anonymous）或登录失效（relogin）仍在下面正常清理。
      if (session.kind === 'loading') return;
      // onSessionInvalidated 已处理本次失效时不再重复递增代次，目标 uid 也沿用事件捕获
      // 的账号，绝不误用已切换的新账号 uid；未收到事件时才在此兜底递增。
      const handledInvalidation = invalidationHandledRef.current;
      invalidationHandledRef.current = null;
      if (!handledInvalidation) {
        // 登出/relogin：立即递增会话代次与切车代次，作废在途加载/刷新/切车与旧锁。
        bumpSessionGeneration();
      }
      // 清除 session 前先固定目标 uid：按 uid 清车辆档案缓存，避免换号串数据。
      // 冷启动过期/首次续期拒收时 activeUidRef 与 vehicleOwnerUid 可能都为空，
      // 兜底取 sessionStore.lastInvalidatedUid（session.ts 在转 relogin 前已捕获）。
      const targetUid = handledInvalidation
        ? handledInvalidation.uid
        : (activeUidRef.current ?? vehicleOwnerUid.current ?? sessionStore.lastInvalidatedUid);
      activeUidRef.current = null;
      profileRef.current = null;
      setCloudOfflineFlag(false);
      setVehicleLoadFailure(null);
      retryingCloudRef.current = false;
      setRetryingCloud(false);
      vehicleOwnerUid.current = null;
      vehicleRef.current = null;
      vehiclesRef.current = [];
      setVehicle(null);
      setVehicles([]);
      setVehiclePickerVisible(false);
      // 登出/登录失效（含退出演示触发的 logout）：清空账号资料与遥测，并同步复位
      // AI 运行时上下文，避免上一账号（含 Demo 车主）的 isOwner/status 残留到下一账号。
      setProfile(null);
      setStatus(null);
      aiRuntimeContext.vehicle = null;
      aiRuntimeContext.status = null;
      aiRuntimeContext.uid = null;
      aiRuntimeContext.isOwner = false;
      aiRuntimeContext.vehicles = [];
      aiRuntimeContext.remoteStartRemainingSec = null;
      // 登出/登录失效：完整隔离 AI 会话（清空对话、挂起确认与步骤，等同 clear('logout') 语义）。
      aiController.reset();
      setPendingScheduleLink(null);
      setPendingScheduleError(null);
      setPendingScheduleBusy(false);
      stagedScheduleLinksRef.current = [];
      deepLinkSeqRef.current += 1;
      // 登出撤销全部定时任务在途授权，并刷新原生闹钟。
      void bumpScheduleEpoch('logout')
        .then(() => syncScheduleAlarms())
        .catch(() => {});
      // 登出/失效同时关闭 AI 配置弹窗，避免重登/换号后弹窗仍浮在屏幕之上。
      setAiConfigSheetVisible(false);
      // 登出：把内存里的远程启动窗口/模拟覆盖清掉（按车持久化保留，重登后由 hydrate 恢复）。
      hydratedVinRef.current = null;
      void remoteStartStore.hydrate(null).catch(() => {});
      void carLink.disconnect();
      // 登出/重登也走同一条「断开旧车」清理：否则上一账号的扫描、判距标定与常驻
      // 连接会留在进程里，下一个账号一登录就带着别人的车况与阈值。
      void bleLink.switchVehicle(null).catch(() => {});
      // 登出/登录失效（C2）：清空体检快照桶与索引，不残留上一个账号的采集数据。
      if (prevSessionKind === 'active') {
        setActiveVehicle(null);
        resetV3Materials('vehicle_change');
        setLastReportPreview(null);
        void clearHealthSnapshots().catch(() => {});
      }
      // 登出 / relogin 回登录页统一清理账号留存缓存（车辆档案/组件缓存与快照/快捷池/远程能力）。
      if (!handledInvalidation) purgeAccountCaches(targetUid);
      return;
    }
    const uid = session.session.uid;
    const previousActiveUid = activeUidRef.current;
    activeUidRef.current = uid;
    // 演示模式（仅 __DEV__）：离线注入车辆/资料/状态，跳过 carLink 订阅、MQTT 与 BLE。
    // 非 demo 路径（demo 为 null 或未激活）完全不变。
    if (demo?.isDemoActive()) {
      const list = demo.getVehicles();
      vehiclesRef.current = list;
      setVehicles(list);
      const selected = selectVehicle(list, null) ?? list[0] ?? null;
      // 单车 Demo 也要设活跃车：否则诊断观察者不建桶，体检快照/cloudcap 永远采不到。
      setActiveVehicle(selected?.vin ?? null);
      const demoProfile = demo.getProfile();
      const demoStatus = demo.getStatus();
      setVehicle(selected);
      vehicleRef.current = selected;
      vehicleOwnerUid.current = uid;
      // 同帧写入 AI 上下文，确保首次 onVehicleChanged 时 vehicle/status/uid/isOwner 零滞后。
      aiRuntimeContext.vehicle = selected ?? null;
      aiRuntimeContext.status = demoStatus;
      aiRuntimeContext.uid = uid;
      aiRuntimeContext.isOwner = demoProfile.type === 1;
      // Demo 首次注入车辆：同步隔离 AI 会话（与真实切车同口径）。
      aiController.onVehicleChanged(selected?.vin ?? null);
      profileRef.current = demoProfile;
      setProfile(demoProfile);
      setStatus(demoStatus);
      setLink('online');
      setLatency(42);
      void demo.writeDemoWidgetSnapshot();
      return;
    }
    // 切号时清掉上一账号的车辆，避免旧数据污染与“已加载”误判。
    // 必须用前一 activeUid 判定（旧车未安装/未加载时 vehicleOwnerUid 可能为空）。
    const switchedFromUid =
      previousActiveUid !== null && previousActiveUid !== uid
        ? previousActiveUid
        : vehicleOwnerUid.current !== null && vehicleOwnerUid.current !== uid
          ? vehicleOwnerUid.current
          : null;
    if (switchedFromUid !== null) {
      const previousUid = switchedFromUid;
      bumpSessionGeneration();
      // 直接换号 A→B：像登出/relogin 一样先断开并重置旧 carLink runtime（disconnect 同步
      // resetForDisconnect 清空 lastStatus/vin/代次），再让 B 订阅，防 A 残留状态回放/推送。
      void carLink.disconnect();
      retryingCloudRef.current = false;
      setRetryingCloud(false);
      setLink('idle');
      setLatency(null);
      vehicleOwnerUid.current = null;
      vehicleRef.current = null;
      vehiclesRef.current = [];
      setVehicle(null);
      setVehicles([]);
      // 同进程直接切号：清空账号资料/遥测并同步复位 AI 上下文，再隔离 AI 会话。
      setProfile(null);
      setStatus(null);
      aiRuntimeContext.vehicle = null;
      aiRuntimeContext.status = null;
      aiRuntimeContext.uid = null;
      aiRuntimeContext.isOwner = false;
      aiController.reset();
      setPendingScheduleLink(null);
      setPendingScheduleError(null);
      setPendingScheduleBusy(false);
      stagedScheduleLinksRef.current = [];
      deepLinkSeqRef.current += 1;
      void bumpScheduleEpoch('logout')
        .then(() => syncScheduleAlarms())
        .catch(() => {});
      profileRef.current = null;
      setCloudOfflineFlag(false);
      setVehicleLoadFailure(null);
      purgeAccountCaches(previousUid);
    }
    // 车辆与登录人资料（userinfoMask）在 loadVehicleAndConnect 内一并加载并落盘缓存。
    void loadVehicleAndConnect(uid);
    const unsubLink = carLink.subscribe((s) => {
      setLink(s);
      void publishConnectionState().catch(() => {});
    });
    const unsubStatus = carLink.subscribeStatus((s) => {
      // 订阅回放/迟到推送必须归属当前登录账号与当前车辆：切号瞬间或离线切车后
      // 绝不能让上一账号/上一辆车的状态进入界面或 widget.snapshot。
      const currentVehicle = vehicleRef.current;
      const ownerUid = vehicleOwnerUid.current;
      const currentSessionState = sessionStore.current;
      if (
        !currentVehicle ||
        ownerUid === null ||
        currentSessionState.kind !== 'active' ||
        currentSessionState.session.uid !== ownerUid ||
        carLink.vin !== currentVehicle.vin
      ) {
        return;
      }
      setStatus(s);
      setLatency(carLink.latencyMs);
      // 体检快照（Spec §1.6）：statusschema 仅在字段目录变化时重写（受明细闸门影响的是
      // cap / fallback / ctl 三类 BLE 明细）；vehiclefunctions 与 MQTT 无关，见上方车辆 effect。
      const schemaVin = vehicleRef.current?.vin ?? null;
      if (schemaVin) {
        const signature = statusSchemaSignature(s);
        if (statusSchemaSigRef.current[schemaVin] !== signature) {
          statusSchemaSigRef.current[schemaVin] = signature;
          diagStatusSchema({ vin: schemaVin, status: s });
        }
      }
      // 远程启动授权窗口：车端遥测 remote_start_status 驱动开启/提前结束。
      // 仅当该车 hydrate 已完成（hydratedVinRef === 当前 vin）才喂给 syncTelemetry，
      // 避免 hydrate 之前到来的首帧遥测把持久化里尚未恢复的窗口误清/误触发。
      const telemetryVin = vehicleRef.current?.vin ?? null;
      if (telemetryVin !== null && hydratedVinRef.current === telemetryVin) {
        applyRemoteStartEffect(
          remoteStartStore.syncTelemetry(
            s?.instant?.power?.remote_start_status,
            telemetryVin,
          ),
        );
      }
      // 车速与挡位等车辆状态从这里取；车坐标不再参与判距或扫描决策。
      const drive = s?.interval?.drive;
      // 行驶状态：只看 speed 是否大于 0，不解读单位（任何单位下 0 都是静止）。
      const speed = drive?.speed;
      const n = typeof speed === 'number' ? speed : Number.parseFloat(String(speed ?? ''));
      bleLink.setVehicleMoving(Number.isFinite(n) ? n > 0 : null);
      // 挡位状态：非 P 档（shift_state !== 4）时绝不自动解锁（2026-12-03 22:45:43 实测）。
      const shiftState = s?.instant?.drive?.shift_state;
      bleLink.setVehicleNotInPark(typeof shiftState === 'number' ? shiftState !== SHIFT_STATE_PARK : null);
      // 车锁状态：driver_door_lock_st 为 1 表示已锁。它用来校准判距器的「是否解锁」，
      // 使解闭锁失败后状态不会被卡错（失败时车锁没变，下一轮校准拉回真值）。
      const lockState = s?.instant?.door?.driver_door_lock_st;
      bleLink.setVehicleLocked(typeof lockState === 'number' ? lockState === 1 : null);
      // 驾驶位是否有人：用来区分「等红灯」与「走回车旁」。两者车速都归零、车都锁着、
      // 车内信号都很强，唯一差别就是驾驶位有没有人（2026-11-23 等红灯误解锁实测）。
      const seatState = s?.instant?.seat?.driver_seat_state;
      bleLink.setVehicleSeated(typeof seatState === 'number' ? seatState === 1 : null);
      // 车辆状态快照：只在详细日志打开时落盘。
      // 已确认 driver_seat_state=1 表示驾驶位有人（2026-11-19 上下车实测），
      // 保留这些字段便于事后判断"当时车是什么状态"。
      if (verboseLogRef.current) {
        const seat = s?.instant?.seat;
        const power = s?.instant?.power;
        void bleLink.logUserAction(
          `vehicle-state driver_seat=${seat?.driver_seat_state} ` +
          `power_state=${power?.car_power_state} igon=${power?.car_igon_state} ` +
          `shift=${s?.instant?.drive?.shift_state} ` +
          `lock=${s?.instant?.door?.driver_door_lock_st} speed=${speed}`,
        );
      }
      // 2x4 组件要显示的电量与续航：每次拿到新状态就落一份快照并让桌面重画。
      // 组件的 updatePeriodMillis 是 1800000（30 分钟，系统下限）只负责清过期反馈，
      // 真正及时的刷新只能靠这里推。
      void publishWidgetSnapshot(s).catch(() => {});
    });
    return () => {
      unsubLink();
      unsubStatus();
    };
  // MQTT 建连/心跳/订阅用的是 createMqttAccount 返回的 username/password 与 uid，
  // 不依赖 accessToken。若把 accessToken 放进依赖，每次续期都会断开已在线 MQTT
  // 再重连一次；这里只在登录账号（uid）变化时重建订阅。
  // 依赖首项必须是「状态+uid」而非 active?uid:null：否则 loading→anonymous/relogin 时
  // 首项恒为 null（null===null）不会重跑，loading 早退后永远不触发登出/失效清理，
  // 已退回登录页但旧账号的扫描/保活服务泄漏（P0-2）。
  }, [session.kind === 'active' ? `active:${session.session.uid}` : session.kind, loadVehicleAndConnect, applyRemoteStartEffect]);

  // 同一账号续期不重建 MQTT，但首次 myVehicles 失败时要在新 token 下补拉车辆，
  // 否则出地库后仍会永久停在“正在读取车辆信息…”。
  useEffect(() => {
    if (session.kind !== 'active') return;
    retryVehicleLoad();
  }, [session.kind === 'active' ? session.session.accessToken : null, retryVehicleLoad]);

  // 网络恢复是地库/断网冷启动最主要的恢复时机；已加载车辆时 retry 会直接返回。
  useEffect(() => onNetworkChange((e) => {
    if (e.available) retryVehicleLoad(true);
  }), [retryVehicleLoad]);

  const refresh = useMemo(
    () => async () => {
      const epoch = epochRef.current;
      const t0 = Date.now();
      const s = await carLink.readStatus();
      // 只接受「这一次刷新真的拿到状态、且期间没切车」的往返：null（离线/超时）的耗时
      // 不是往返延迟，切车后旧请求的耗时更不是新车的。
      if (s === null || epoch !== epochRef.current) return;
      setLatency(Date.now() - t0);
      setStatus(s);
    },
    [],
  );

  /**
   * 前后台分工（用户已确认）：前台保持连接，退到后台释放连接、只跑扫描。
   * AppState 是唯一可靠的前后台信号；息屏时 RN 定时器会停，这里只做一次性切换。
   */
  useEffect(() => {
    void bleLink.setForeground(true);
    const sub = AppState.addEventListener('change', (next) => {
      // 前后台切换是解锁快慢的关键变量（前台不扫、后台才扫），必须落盘。
      bleLink.logUserAction(`appstate ${next}`);
      void bleLink.setForeground(next === 'active');
      // 切后台强刷一次脏快照，防进程被杀丢最后 500ms 的采集。
      if (next === 'background') void flushHealthSnapshot().catch(() => {});
      // 系统会在进后台后掐断 MQTT 长连接（断开原因实测是 socket 的
      // "software caused connection abort"）。后台期间没有重连时机，回到前台
      // 必须补一次，否则用户看到的是「连接断开」而所有云端车控都发不出去。
      if (next === 'active') {
        retryPendingVaultClears();
        void carLink.resume();
        // 回到前台可能跨过了窗口到期：tick 一次清陈旧窗口并给出「已结束」反馈。
        applyRemoteStartEffect(remoteStartStore.tick());
        retryVehicleLoad(true);
        // 回到前台补一次组件重画：后台期间组件上的「执行中…」可能已经过期。
        void native.refreshWidgets().catch(() => 0);
        // 回前台兜底全量同步定时任务闹钟（与原生 AlarmManager 对齐）。
        void syncScheduleAlarms().catch(() => {});
      }
    });
    return () => sub.remove();
  }, [retryVehicleLoad, applyRemoteStartEffect, retryPendingVaultClears]);

  /**
   * 启动/切车/保存快捷指令时，把「按本车能力过滤并补齐为 4 项」的结果写入桌面组件读的
   * `widget.quickCommands`，随后重画组件（先 storageSet 后 refresh，避免组件先读到旧键位）。
   *
   * 序列化结果与上次相同则跳过：`saveQuickCommands` 已把配置键与组件池合并成一次写入，
   * 这里不再跟着 `setQuickCommands` 重画第二次（P3-10）。
   */
  useEffect(() => {
    if (!vehicle) return;
    const widgetIds = effectiveWidgetQuickCommands(quickCommands, caps, trunkSupported);
    const serialized = JSON.stringify(widgetIds);
    if (lastWidgetPoolRef.current === serialized) return;
    lastWidgetPoolRef.current = serialized;
    void native
      .storageSet(StorageKey.widgetQuickCommands, serialized)
      .then(() => native.refreshWidgets())
      .catch(() => {});
  }, [vehicle, quickCommands, typeOverride]);

  /**
   * `vehiclefunctions` 行（车辆 REST `function` 位全量键值）：车辆信息就绪即写一条。
   *
   * 这一行的数据来源是 `myVehicles` 返回的 `vehicle.function`，与 MQTT **无关**；挂在
   * `carLink.subscribeStatus` 回调里写，等于「没有首条 instant 状态推送就永远不写」——
   * 云端车型、拒连 MQTT 或推送迟迟不来时，报告 [cloud] 段恒缺这一行。
   *
   * `snapshotEpoch` 变化（桶被清空/换盐重造）后会重写一行：桶没了，这一行也得重新落。
   */
  useEffect(() => {
    if (!vehicle) return;
    if (functionsLoggedVins.current.has(vehicle.vin)) return;
    functionsLoggedVins.current.add(vehicle.vin);
    diagVehicleFunctions({
      vin: vehicle.vin,
      typeCode: vehicle.vehicleTypeCode ?? '',
      functions: vehicle.function,
    });
  }, [vehicle, snapshotEpoch]);

  /**
   * 车型能力概况（`cloudcap` 行）：切车 / 覆盖车型变化时按 vin 写一条（每 vin 每代次（`snapshotEpoch`）一次）。
   * 与界面渲染用的是同一份 `caps`（含 Debug Seam 覆盖），排查「为何这辆车没显示某按钮」
   * 时能直接对上 `src=` 来源（override / function / table / default）。
   */
  useEffect(() => {
    if (!vehicle) return;
    if (cloudCapLoggedVins.current.has(vehicle.vin)) return;
    cloudCapLoggedVins.current.add(vehicle.vin);
    diagLog(cloudCapabilityLogLine(capabilityVehicle?.vehicleTypeCode ?? vehicle.vehicleTypeCode, caps));
  }, [vehicle, typeOverride, snapshotEpoch]);

  /**
   * 组件尾门二次确认：启动与回前台时读一次性标记 `widget.pendingConfirm`，非空则拉起
   * 主 App 的 TrunkConfirmSheet；取消/关闭时清空标记（取消不发令）。
   *
   * 未登录 / 车辆尚未加载时只消费标记（一次性）不置可见：否则登录成功、车辆加载完成后
   * 会突然弹出一个陈旧的尾门确认抽屉（P3-9）。
   */
  useEffect(() => {
    const check = (): void => {
      void consumeWidgetPendingConfirm()
        .then((pending) => {
          if (!pending) return;
          if (!vehicleRef.current) return;
          setWidgetTrunkConfirmVisible(true);
        })
        .catch(() => {});
    };
    check();
    const sub = AppState.addEventListener('change', (next) => {
      if (next === 'active') check();
    });
    return () => sub.remove();
  }, []);

  const closeWidgetTrunkConfirm = useCallback(() => {
    setWidgetTrunkConfirmVisible(false);
    void native.storageSet(StorageKey.widgetPendingConfirm, '').catch(() => {});
  }, []);

  /** 定时任务运行时装配：注入实时车辆/状态 provider，并保证无头/前台共用同一 runtime。 */
  useEffect(() => {
    setScheduleVehicleProvider((preferred) => {
      const current = vehicleRef.current;
      if (!current) return null;
      if (preferred?.vin && preferred.vin !== current.vin) return null;
      if (
        preferred?.uid &&
        aiRuntimeContext.uid !== null &&
        String(preferred.uid) !== String(aiRuntimeContext.uid)
      ) {
        return null;
      }
      return {
        vehicle: current,
        vehicleTypeCode: current.vehicleTypeCode,
        function: current.function,
        status: aiRuntimeContext.status,
        uid: aiRuntimeContext.uid,
        isOwner: aiRuntimeContext.isOwner,
      };
    });
    setScheduleStatusProvider(() => aiRuntimeContext.status);
    ensureScheduleRuntime();
    return () => {
      setScheduleVehicleProvider(null);
      setScheduleStatusProvider(null);
    };
  }, []);

  /**
   * 定时任务通知深链（confirm/logId）：冷/热启动、回前台与 Linking 事件均循环排空原生收件箱。
   * 未登录时先暂存队列，登录并加载车辆后继续处理；confirm=false 直接外部触发，
   * confirm=true 校验任务归属与待确认记录仍有效后拉起人工确认层。
   */
  useEffect(() => {
    let disposed = false;
    const readActive = (): { uid: string } | null => {
      const current = sessionStore.current;
      return current.kind === 'active' ? { uid: String(current.session.uid) } : null;
    };
    const readVin = (): string => vehicleRef.current?.vin ?? carLink.vin ?? '';
    const stillSame = (uid: string, vin: string): boolean => {
      const current = sessionStore.current;
      return (
        current.kind === 'active' &&
        String(current.session.uid) === uid &&
        readVin() === vin
      );
    };
    const processQueue = async (): Promise<void> => {
      if (disposed || deepLinkProcessingRef.current) return;
      const active = readActive();
      const vin = readVin();
      if (!active || !vin) return;
      deepLinkProcessingRef.current = true;
      try {
        while (!disposed && stagedScheduleLinksRef.current.length > 0) {
          const sessionNow = readActive();
          const vinNow = readVin();
          if (!sessionNow || !vinNow) return;
          const pending = stagedScheduleLinksRef.current[0]!;
          const seq = ++deepLinkSeqRef.current;
          let task = null as Awaited<ReturnType<typeof getScheduleTask>> | null;
          try {
            task = await getScheduleTask(pending.taskId);
          } catch {
            task = null;
          }
          if (disposed || seq !== deepLinkSeqRef.current) return;
          if (!stillSame(sessionNow.uid, vinNow)) return;
          if (!task) {
            stagedScheduleLinksRef.current.shift();
            if (stillSame(sessionNow.uid, vinNow)) {
              setNotice('定时任务不存在或已删除，无法处理深链请求');
            }
            continue;
          }
          if (String(task.uid) !== sessionNow.uid || task.vin !== vinNow) {
            stagedScheduleLinksRef.current.shift();
            if (stillSame(sessionNow.uid, vinNow)) {
              setNotice('当前账号或车辆与任务归属不一致，已拒绝处理深链请求');
            }
            continue;
          }
          if (!pending.confirm) {
            stagedScheduleLinksRef.current.shift();
            let result = null as Awaited<ReturnType<ReturnType<typeof getScheduleRuntime>['triggerExternal']>> | null;
            try {
              result = await getScheduleRuntime().triggerExternal({
                taskId: pending.taskId,
                token: pending.token,
              });
            } catch (error) {
              if (disposed || seq !== deepLinkSeqRef.current) return;
              if (stillSame(sessionNow.uid, vinNow)) {
                setNotice(error instanceof Error ? error.message : '定时任务触发失败');
              }
              continue;
            }
            if (disposed || seq !== deepLinkSeqRef.current) return;
            if (!stillSame(sessionNow.uid, vinNow)) continue;
            setNotice(
              result?.message ||
                (result?.ok
                  ? `定时任务「${task.title}」已触发`
                  : '定时任务触发失败，请稍后重试'),
            );
            if (result?.status === 'needs_confirmation') {
              setTab('assistant');
              setOpenScheduleSignal((prev) => prev + 1);
            }
            continue;
          }
          const logId = pending.logId;
          if (!logId) {
            stagedScheduleLinksRef.current.shift();
            if (stillSame(sessionNow.uid, vinNow)) {
              setNotice('待确认记录缺少 logId，无法确认执行');
            }
            continue;
          }
          let logs = [] as Awaited<ReturnType<typeof listScheduleLogs>>;
          try {
            logs = await listScheduleLogs();
          } catch {
            logs = [];
          }
          if (disposed || seq !== deepLinkSeqRef.current) return;
          if (!stillSame(sessionNow.uid, vinNow)) return;
          const log = logs.find((item) => item.id === logId);
          const usable = isPendingConfirmationLogValid(log, pending.taskId, Date.now());
          stagedScheduleLinksRef.current.shift();
          if (!usable) {
            setNotice('待确认操作已过期或已处理，请在定时任务执行记录中查看');
            setTab('assistant');
            setOpenScheduleSignal((prev) => prev + 1);
            setOpenLogsSignal((prev) => prev + 1);
            continue;
          }
          setPendingScheduleError(null);
          setPendingScheduleBusy(false);
          setPendingScheduleLink({ ...pending, taskTitle: task.title });
          return;
        }
      } finally {
        deepLinkProcessingRef.current = false;
      }
    };
    processStagedLinksRef.current = processQueue;
    const drainPending = async (): Promise<void> => {
      if (disposed) return;
      try {
        let count = 0;
        while (!disposed && count < 20) {
          const next = await consumePendingDeepLink();
          if (!next) break;
          stagedScheduleLinksRef.current.push(next);
          count += 1;
        }
      } catch {
        // 原生模块不可用时静默
      }
      await processQueue();
    };
    void drainPending();
    const appSub = AppState.addEventListener('change', (next) => {
      if (next === 'active') void drainPending();
    });
    const linkingSub = Linking.addEventListener('url', () => {
      void drainPending();
    });
    return () => {
      disposed = true;
      deepLinkSeqRef.current += 1;
      appSub.remove();
      linkingSub.remove();
    };
  }, []);

  // 登录完成或车辆加载后，继续处理此前因未登录/无车而暂存的深链队列。
  useEffect(() => {
    if (session.kind !== 'active' || !vehicle) return;
    void processStagedLinksRef.current();
  }, [session.kind === 'active' ? session.session.uid : session.kind, vehicle?.vin]);

  const handlePendingScheduleConfirm = async (approve: boolean): Promise<void> => {
    const link = pendingScheduleLink;
    if (!link || !link.logId || pendingScheduleBusy) return;
    const active = sessionStore.current;
    const vin = vehicleRef.current?.vin ?? carLink.vin ?? '';
    if (active.kind !== 'active' || !vin) {
      setPendingScheduleError('当前未登录或车辆未就绪，无法确认执行');
      return;
    }
    setPendingScheduleBusy(true);
    setPendingScheduleError(null);
    const seq = ++deepLinkSeqRef.current;
    try {
      const result = await getScheduleRuntime().confirmPendingAction({
        taskId: link.taskId,
        logId: link.logId,
        approve,
      });
      if (seq !== deepLinkSeqRef.current) return;
      const current = sessionStore.current;
      const sameContext =
        current.kind === 'active' &&
        String(current.session.uid) === String(active.session.uid) &&
        (vehicleRef.current?.vin ?? carLink.vin ?? '') === vin;
      setPendingScheduleLink(null);
      if (!sameContext) {
        setNotice('登录状态或车辆已切换，已刷新定时任务');
      } else {
        setNotice(result.message || (approve ? '已确认执行' : '已取消待确认动作'));
      }
      setTab('assistant');
      setOpenScheduleSignal((prev) => prev + 1);
      setOpenLogsSignal((prev) => prev + 1);
      void processStagedLinksRef.current();
    } catch (error) {
      if (seq !== deepLinkSeqRef.current) return;
      setPendingScheduleError(error instanceof Error ? error.message : '确认执行失败，请稍后重试');
    } finally {
      if (seq === deepLinkSeqRef.current) setPendingScheduleBusy(false);
    }
  };

  const toggleProximity = (enabled: boolean) => {
    const vin = vehicleRef.current?.vin ?? '';
    const toggleSeq = ++proximityToggleSeqRef.current;
    // 手动操作必须落盘：排查「功能为什么会关着」时，只有记录能证明是谁在什么时候关的。
    void bleLink.logUserAction(`toggle proximity=${enabled} vin=${redactor.hash(vin)}`);
    if (!enabled) {
      setProximityEnabled(false);
      // 按车分桶：A 车关、B 车开必须各存各的，否则切回 A 车会静默变成开。
      void saveProximityPref(vin, 'autoUnlock', false);
      void bleLink.setProximityEnabled(false).catch((error) => {
        console.warn('[shell] 靠近自动解闭锁切换失败:', errorLogTag(error));
      });
      return;
    }
    setProximityEnabled(true);
    void (async () => {
      // 仅用户明确的前台启用动作可发起权限申请（统一合并、后台只查不弹）。
      await bleLink.requestBleScanPermission().catch(() => undefined);
      if (vehicleRef.current?.vin !== vin || proximityToggleSeqRef.current !== toggleSeq) return;
      const result = await bleLink.setProximityEnabled(true).catch((error) => {
        console.warn('[shell] 靠近自动解闭锁切换失败:', errorLogTag(error));
        return undefined;
      });
      if (vehicleRef.current?.vin !== vin || proximityToggleSeqRef.current !== toggleSeq) return;
      if (result && result.permissionDenied) {
        setProximityEnabled(false);
        void saveProximityPref(vin, 'autoUnlock', false);
        setNotice('需要「附近设备」权限才能开启靠近自动解闭锁，请在系统设置中允许后重试');
        return;
      }
      if (!result || result.ok) void saveProximityPref(vin, 'autoUnlock', true);
    })();
  };

  /**
   * 「本车蓝牙数字钥匙」总开关：按车落盘并即时生效。
   * 关闭时 ble.ts 内部会同步释放连接/停扫描/停近场运行态，主界面与桌面组件经
   * 同一个 effectiveBleEnabled 门自动改走云端；开启只需下次操作自然建连。
   */
  const changeBleKey = (on: boolean) => {
    const vin = vehicleRef.current?.vin ?? '';
    const vehicle = vehicleRef.current;
    // 同步 UI：总开关值就是用户此刻的选择（unsupported 车型不渲染该开关）。
    setBleKeyEnabledState(on);
    void (async () => {
      try {
        await setBleKeyEnabled(vin, on);
        if (!on || !vehicle || vehicleRef.current?.vin !== vin) return;
        // P1-2：重开总开关要恢复 BLE 上下文与近场运行态（以前从未跑过 autoPrepareV2，
        // 点尾门会报 context is not prepared，近场也不会自动恢复）。
        if (proximityAutoUnlockSupported(vehicle.vehicleTypeCode) && effectiveBleEnabled(vehicle)) {
          // 开启蓝牙钥匙过程中可能在等权限弹窗：沿用自动解闭锁开关序号，
          // 任何用户新操作（如关闭自动解闭锁）都会作废这里的旧 prefs 回写。
          const toggleSeq = ++proximityToggleSeqRef.current;
          const prefs = await loadProximityPrefs(vin);
          if (vehicleRef.current?.vin !== vin || proximityToggleSeqRef.current !== toggleSeq) return;
          setProximityEnabled(prefs.autoUnlock);
          if (prefs.autoUnlock) await bleLink.requestBleScanPermission().catch(() => undefined);
          if (vehicleRef.current?.vin !== vin || proximityToggleSeqRef.current !== toggleSeq) return;
          const proximityResult = await bleLink.setProximityEnabled(prefs.autoUnlock).catch(() => undefined);
          if (vehicleRef.current?.vin !== vin || proximityToggleSeqRef.current !== toggleSeq) return;
          if (proximityResult && proximityResult.permissionDenied) {
            setProximityEnabled(false);
            void saveProximityPref(vin, 'autoUnlock', false);
            setNotice('需要「附近设备」权限才能启用靠近自动解闭锁，请在系统设置中允许后重试');
          }
        }
        await bleLink.autoPrepareV2(vehicle).catch(() => {});
      } catch (error) {
        console.warn('[shell] 本车蓝牙数字钥匙切换失败:', errorLogTag(error));
      }
    })();
  };

  /**
   * 03.6 二代只测距采集开关：按车落盘并即时生效。
   * 只调 `setRangingCollectorEnabled`（纯广播扫描，零发令），不碰任何车控链路。
   */
  const changeExpRanging = (on: boolean): void => {
    const vin = expTargetVin;
    if (!vin) return;
    const seq = ++rangingToggleSeqRef.current;
    setExpRangingEnabled(on);
    void native.storageSet(expRangingKey(vin), on ? '1' : '0').catch(() => {});
    // P1-3：Demo/模拟车型覆盖/active-vin 调试态下只落盘 + 更新 UI，绝不改动真实车辆的采集器。
    if (demo?.isDemoActive() || session.kind !== 'active' || typeOverride || debugActiveVinValid) {
      return;
    }
    void (async () => {
      // 显式用户开启：先走统一合并的前台权限检查/申请，再启动采集。
      if (on) await bleLink.requestBleScanPermission().catch(() => undefined);
      if (rangingToggleSeqRef.current !== seq || vehicleRef.current?.vin !== vin) return;
      const result = await setRangingCollectorEnabled(vin, on).catch(() => undefined);
      if (rangingToggleSeqRef.current !== seq || vehicleRef.current?.vin !== vin) return;
      if (on && result?.permissionDenied) {
        setExpRangingEnabled(false);
        void native.storageSet(expRangingKey(vin), '0').catch(() => {});
        setNotice('需要「附近设备」权限才能开启测距采集，请在系统设置中允许后重试');
      }
    })();
  };

  /**
   * 03.6 三代蓝牙实验开关：按车落盘并即时生效。
   * ON 且当前车为三代 → 后台无感只读采集（凭证 + 拓扑）；OFF → 立即擦除内存材料回纯云端。
   */
  const changeExpV3 = (on: boolean): void => {
    const vin = expTargetVin;
    if (!vin) return;
    setExpV3Enabled(on);
    void native.storageSet(expV3Key(vin), on ? '1' : '0').catch(() => {});
    if (!on) {
      resetV3Materials('switch_off');
      return;
    }
    // P1-3：仅真实登录态、且不在 Demo/模拟车型覆盖/active-vin 调试态时才发真实 HTTP+BLE；
    // 其余情况只落盘 + 更新 UI 状态，供 debug-exp-state 回显（零网络、零副作用）。
    if (demo?.isDemoActive() || session.kind !== 'active' || typeOverride || debugActiveVinValid) {
      return;
    }
    const code = capabilityVehicle?.vehicleTypeCode ?? vehicle?.vehicleTypeCode ?? '';
    if (experimentalV3Visible(code)) {
      void runV3ReadOnlyCollection({ vin, typeCode: code }).catch(() => {});
    }
  };

  /**
   * 详细日志开关。落盘到 StorageKey.proximityVerboseLog，重启后保持。
   * 打开后每轮 RSSI 与状态切换都会写进日志文件（外部私有目录，adb pull 可取）。
   */
  const changeVerboseLog = (enabled: boolean) => {
    // ref 必须一起改：subscribeStatus 的回调建在只依赖登录账号 uid 的 effect 里，
    // 它读的是 ref 而不是 state。漏掉这一行，用户在设置页打开开关后 ref 仍为 false，
    // `vehicle-state` 诊断行一条都不会写（2026-11-21 到 11-25 全程如此，而同期
    // `ble: s=` 有 26205 条，证明开关本身是生效的）。
    verboseLogRef.current = enabled;
    setVerboseLog(enabled);
    bleLink.setVerboseLog(enabled);
    native.storageSet(StorageKey.proximityVerboseLog, enabled ? '1' : '0').catch(() => {});
  };

  const saveProximity = (calibration: ProximityCalibration | null, rules: ProximitySuppression) => {
    const vin = vehicleRef.current?.vin ?? '';
    if (calibration) {
      bleLink.applyCalibration(calibration);
      void saveProximityPref(vin, 'calibration', serializeCalibrationValue(calibration));
      setThresholds(bleLink.currentThresholds());
    }
    bleLink.setSuppression(rules);
    setSuppression(rules);
    void saveProximityPref(vin, 'suppression', serializeSuppressionValue(rules));
    setCalibrationVisible(false);
    setSuppressionVisible(false);
  };

  const suppressionSummary = (() => {
    const wifi = suppression.wifiSsids.length;
    const places = suppression.places.length;
    if (wifi === 0 && places === 0) return '未设置例外，任何 WiFi 与地点都会触发。';
    if (wifi > 0 && places > 0) return `已在 ${wifi} 个 WiFi、${places} 个地点附近停用。`;
    if (wifi > 0) return `已在 ${wifi} 个 WiFi 下停用。`;
    return `已在 ${places} 个地点附近停用。`;
  })();

  const saveQuickCommands = (ids: CustomCommandId[]) => {
    setQuickCommands(ids);
    setSheetVisible(false);
    // 合并写入（P3-10）：配置键 `ui.quickCommands` 与组件四项池 `ui.widgetQuickCommands`
    // 一次写完再重画，避免「保存写一次 + effect 再写一次」的双重 refresh。
    const widgetIds = effectiveWidgetQuickCommands(ids, caps, trunkSupported);
    const serialized = JSON.stringify(widgetIds);
    lastWidgetPoolRef.current = serialized;
    void native
      .storageSet(StorageKey.quickCommands, JSON.stringify(ids))
      .then(() => native.storageSet(StorageKey.widgetQuickCommands, serialized))
      .then(() => native.refreshWidgets())
      .catch(() => {});
  };

  /** 读一次日志体积（设置页「日志多大」与清空后的刷新）。 */
  const refreshLogSize = useCallback(async (): Promise<void> => {
    try {
      const info = await logInfo();
      setLogBytes(info.bytes);
    } catch {
      // 原生模块不可用（例如非 Android 环境）时退化成「—」，不让设置页报错。
      setLogBytes(null);
    }
  }, []);

  useEffect(() => {
    void refreshLogSize();
  }, [refreshLogSize]);

  /**
   * 进设置页时补读一次日志体积。
   *
   * 只在挂载时读的话，设置页显示的永远是「刚启动那一刻」的大小：用户在后台跑了一小时
   * 判距再回来看，数字停在旧值；清空/导出后的刷新只在按钮回调里，别处产生的日志看不到。
   */
  useEffect(() => {
    if (tab === 'settings') void refreshLogSize();
  }, [tab, refreshLogSize]);

  /** 进设置页 / 切车 / 覆盖车型变化 / 复制结束后刷新采集状态提示（四态文案）。 */
  useEffect(() => {
    void refreshHealthHint();
  }, [refreshHealthHint, tab, vehicle?.vin, reportBusy]);

  /** 导出/共享文件头：车辆数 / 车型代码 / 脱敏声明（导出时刻与版本由原生侧补）。 */
  const diagnosticHeaderText = useCallback(
    (): string => buildDiagnosticHeader({ vehicles: vehiclesRef.current }),
    [],
  );

  /**
   * 导出/分享前确保当前车有一条 remotecap：无缓存才采集，最多等待约 1200ms，失败不阻断。
   *
   * 演示态 / 无真实登录会话下**绝不发起真实网络探测**：`probeAndLogRemoteCapabilities`
   * 走 `sessionStore.call`，演示态注入的是假 token，真打服务端会 12010201 →
   * `refreshSession` → `relogin`，把演示用户踢出登录。复制/分享报告是纯本地操作，
   * 因此只在有真实 active 会话（且非演示态）时才补一次云端能力探测。
   */
  const ensureRemoteCapabilities = useCallback(async (): Promise<void> => {
    const vin = vehicleRef.current?.vin;
    if (!vin) return;
    if (getCachedRemoteCapabilities(vin)) return;
    if (demo?.isDemoActive()) return;
    if (session.kind !== 'active') return;
    // 离线态跳过云端能力探测，避免静默失败与请求队列占用。
    if (cloudOfflineRef.current) return;
    await probeAndLogRemoteCapabilities(vin).catch(() => {});
  }, [probeAndLogRemoteCapabilities, session.kind]);

  /**
   * 一键复制车型体检报告：ensureRemoteCapabilities → 空态早退 → buildHealthReport →
   * 原生逐行 LogScrubber 二次脱敏写剪贴板。
   *
   * 空态保护（PM 硬要求）：`getHealthHintState === 'none'`（无任何有效云端或蓝牙快照）时
   * 绝不写剪贴板、不弹分享，只给 notice 引导用户先回主车控页等状态刷新。
   */
  const copyHealthReport = useCallback(async (): Promise<void> => {
    if (reportBusy) return;
    const v = vehicleRef.current;
    if (!v) {
      setNotice(EMPTY_HEALTH_REPORT_NOTICE);
      return;
    }
    setReportBusy(true);
    try {
      await ensureRemoteCapabilities();
      await flushHealthSnapshot();
      const code = capabilityVehicle?.vehicleTypeCode ?? v.vehicleTypeCode ?? '';
      const hintState = await getHealthHintState(v.vin, code);
      if (hintState === 'none') {
        setNotice(EMPTY_HEALTH_REPORT_NOTICE);
        return;
      }
      const report = await buildHealthReport({
        vin: v.vin,
        typeCode: code,
        modelName: vehicleModelLabel(v) || '—',
        appVersion: updater.version?.versionName ?? '—',
        appVersionCode: updater.version?.versionCode,
      });
      if (!report.trim()) {
        setNotice(EMPTY_HEALTH_REPORT_NOTICE);
        return;
      }
      const written = await copyReportToClipboard(report);
      if (debugSeamsOn) setLastReportPreview(report);
      const chars = written > 0 ? written : report.length;
      setNotice(`已复制车型体检报告（约 ${chars} 字符，可直接粘贴到 GitHub Issue）`);
    } catch (e) {
      setNotice(`复制失败：${e instanceof Error ? e.message : String(e)}`);
    } finally {
      setReportBusy(false);
      void refreshHealthHint();
    }
  }, [capabilityVehicle?.vehicleTypeCode, debugSeamsOn, ensureRemoteCapabilities, refreshHealthHint, reportBusy, updater.version]);

  /** 分享精简报告：同一份报告经 RN core `Share.share({ message })`（零新原生代码）。 */
  const shareHealthReport = useCallback(async (): Promise<void> => {
    if (reportBusy) return;
    const v = vehicleRef.current;
    if (!v) {
      setNotice(EMPTY_HEALTH_REPORT_NOTICE);
      return;
    }
    setReportBusy(true);
    try {
      await ensureRemoteCapabilities();
      await flushHealthSnapshot();
      const code = capabilityVehicle?.vehicleTypeCode ?? v.vehicleTypeCode ?? '';
      const hintState = await getHealthHintState(v.vin, code);
      if (hintState === 'none') {
        setNotice(EMPTY_HEALTH_REPORT_NOTICE);
        return;
      }
      const report = await buildHealthReport({
        vin: v.vin,
        typeCode: code,
        modelName: vehicleModelLabel(v) || '—',
        appVersion: updater.version?.versionName ?? '—',
        appVersionCode: updater.version?.versionCode,
      });
      if (!report.trim()) {
        setNotice(EMPTY_HEALTH_REPORT_NOTICE);
        return;
      }
      if (debugSeamsOn) setLastReportPreview(report);
      await Share.share({ title: '小鹏友车型体检报告', message: report });
    } catch (e) {
      setNotice(`分享失败：${e instanceof Error ? e.message : String(e)}`);
    } finally {
      setReportBusy(false);
      void refreshHealthHint();
    }
  }, [capabilityVehicle?.vehicleTypeCode, debugSeamsOn, ensureRemoteCapabilities, refreshHealthHint, reportBusy, updater.version]);

  /** 社区反馈帖 #18：仓库地址从 `update.ts` 的 REPO 派生，不硬编码；失败降级 notice。 */
  const openCommunityPost = useCallback(async (): Promise<void> => {
    try {
      await Linking.openURL(`https://github.com/${REPO}/issues/18`);
    } catch {
      setNotice('无法打开浏览器，请手动访问 GitHub Issue #18');
    }
  }, []);

  /** 调试接缝（仅开发构建且打开 debugSeams 时生效）：注入一条示例 ctl 行并刷新提示/预览。 */
  const debugHealthTrace = useCallback(async (): Promise<void> => {
    if (!debugSeamsOn) return;
    const v = vehicleRef.current;
    if (!v) return;
    await debugAppendTrace(v.vin).catch(() => {});
    await refreshHealthHint();
    const code = capabilityVehicle?.vehicleTypeCode ?? v.vehicleTypeCode ?? '';
    const report = await buildHealthReport({
      vin: v.vin,
      typeCode: code,
      modelName: vehicleModelLabel(v) || '—',
      appVersion: updater.version?.versionName ?? '—',
      appVersionCode: updater.version?.versionCode,
    }).catch(() => '');
    if (report) setLastReportPreview(report);
  }, [capabilityVehicle?.vehicleTypeCode, debugSeamsOn, refreshHealthHint, updater.version]);

  /**
   * 调试接缝（仅 `__DEV__` 与 `debugSeams` 同时为真）：注入脏样本（假 VIN/MAC/手机号/车牌/eyJ/V3 裸 hex）
   * 进 ble trace 后重建报告预览，供 UX 审计证明擦除器对脏输入 0 命中。
   */
  const debugHealthDirtySample = useCallback(async (): Promise<void> => {
    if (!debugSeamsOn) return;
    const v = vehicleRef.current;
    if (!v) return;
    for (const line of DEBUG_DIRTY_SAMPLE_LINES) diagLog(line);
    await refreshHealthHint();
    const code = capabilityVehicle?.vehicleTypeCode ?? v.vehicleTypeCode ?? '';
    const report = await buildHealthReport({
      vin: v.vin,
      typeCode: code,
      modelName: vehicleModelLabel(v) || '—',
      appVersion: updater.version?.versionName ?? '—',
      appVersionCode: updater.version?.versionCode,
    }).catch(() => '');
    if (report) setLastReportPreview(report);
  }, [capabilityVehicle?.vehicleTypeCode, debugSeamsOn, refreshHealthHint, updater.version]);

  const shareDiagnostics = useCallback(async (): Promise<void> => {
    if (logBusy) return;
    setLogBusy(true);
    try {
      await ensureRemoteCapabilities();
      await shareLog(diagnosticHeaderText());
      setNotice('已打开系统分享面板，可直接发到微信 / 浏览器 / GitHub');
    } catch (e) {
      setNotice(`分享失败：${e instanceof Error ? e.message : String(e)}`);
    } finally {
      setLogBusy(false);
      void refreshLogSize();
    }
  }, [diagnosticHeaderText, ensureRemoteCapabilities, logBusy, refreshLogSize]);

  const saveDiagnostics = useCallback(async (): Promise<void> => {
    if (logBusy) return;
    setLogBusy(true);
    try {
      await ensureRemoteCapabilities();
      const where = await exportLog(diagnosticHeaderText());
      setNotice(`已保存：${where}`);
    } catch (e) {
      setNotice(`保存失败：${e instanceof Error ? e.message : String(e)}`);
    } finally {
      setLogBusy(false);
      void refreshLogSize();
    }
  }, [diagnosticHeaderText, ensureRemoteCapabilities, logBusy, refreshLogSize]);

  const clearDiagnostics = useCallback(async (): Promise<void> => {
    if (logBusy) return;
    setLogBusy(true);
    try {
      await clearLog();
      // C2：清空日志同时清空体检快照桶与索引，提示回到空态。
      await clearHealthSnapshots().catch(() => {});
      resetV3Materials('clear_logs');
      setLastReportPreview(null);
      setNotice('日志已清空');
    } catch (e) {
      setNotice(`清空失败：${e instanceof Error ? e.message : String(e)}`);
    } finally {
      setLogBusy(false);
      await refreshLogSize();
      void refreshHealthHint();
    }
  }, [logBusy, refreshHealthHint, refreshLogSize]);

  /** 息屏自动解闭锁依赖后台常驻；设置页两个入口分别去电池优化与应用详情。 */
  const openBatterySettings = useCallback(async (): Promise<void> => {
    try {
      await openBatteryOptimizationSettings();
    } catch (e) {
      setNotice(`打开电池优化设置失败：${e instanceof Error ? e.message : String(e)}`);
    }
  }, []);
  const openAppDetails = useCallback(async (): Promise<void> => {
    try {
      await openAppDetailsSettings();
    } catch (e) {
      setNotice(`打开应用详情设置失败：${e instanceof Error ? e.message : String(e)}`);
    }
  }, []);

  // 窗口自然到期：1Hz 视图刷新到 0 秒时让 store 清窗口并给出「已结束」反馈。
  useEffect(() => {
    if (!remoteStart.active || remoteStart.remainingSec > 0) return;
    applyRemoteStartEffect(remoteStartStore.tick());
  }, [remoteStart.active, remoteStart.remainingSec, applyRemoteStartEffect]);

  // 可用性门禁：三道门禁（链路 / 状态同步 / 远程控制权限）+ 调试接缝的在线覆盖。
  const isOwner = profile !== null && profile.type === 1;
  const remoteControlPermission = vehicle?.permissions?.remoteControl;
  const permissionsRemoteControl =
    remoteControlPermission === undefined
      ? undefined
      : remoteControlPermission.isPermanent === true ||
        (typeof remoteControlPermission.expireTime === 'number' &&
          remoteControlPermission.expireTime > Date.now());
  const availability = remoteStartAvailability({
    link,
    statusSynced: status !== null,
    permissionsRemoteControl,
  });
  const mockOnline = remoteStart.mockOnline;
  const remoteStartAvailable =
    mockOnline === true ? true : mockOnline === false ? false : availability.available;
  const remoteStartReason = remoteStartAvailable
    ? null
    : availabilityMessage(mockOnline === false ? 'offline' : availability.reason);

  /** 远程启动唯一入口：生效中/不可用走顶部 notice，可用则弹 App 级确认抽屉。 */
  const onRemoteStartPress = useCallback(() => {
    if (remoteStart.active) {
      setNotice(`远程启动生效中，剩余 ${formatMMSS(remoteStart.remainingSec)}`);
      return;
    }
    if (!remoteStartAvailable) {
      setNotice(remoteStartReason ?? '远程启动暂不可用');
      return;
    }
    remoteStartConfirmBusyRef.current = false;
    setRemoteStartConfirmBusy(false);
    setRemoteStartConfirmVisible(true);
  }, [remoteStart.active, remoteStart.remainingSec, remoteStartAvailable, remoteStartReason]);

  const closeRemoteStartConfirm = useCallback(() => {
    if (remoteStartConfirmBusyRef.current) return;
    setRemoteStartConfirmVisible(false);
  }, []);

  const confirmRemoteStart = useCallback(async (): Promise<void> => {
    if (remoteStartConfirmBusyRef.current) return;
    const vin = vehicleRef.current?.vin ?? null;
    if (!vin) {
      setRemoteStartConfirmVisible(false);
      return;
    }
    remoteStartConfirmBusyRef.current = true;
    setRemoteStartConfirmBusy(true);
    try {
      const result = await sendRemoteStart({ vin });
      setRemoteStartConfirmVisible(false);
      if (result.ok) return;
      if (result.reason === 'disabled') {
        setRemoteFeedback({ kind: 'unconfirmed', text: REMOTE_START_DISABLED_FEEDBACK });
      } else {
        setRemoteFeedback({ kind: 'failed', text: result.message ?? '远程启动下发失败' });
      }
    } catch (e) {
      setRemoteStartConfirmVisible(false);
      setRemoteFeedback({
        kind: 'failed',
        text: e instanceof Error ? e.message : '远程启动下发失败',
      });
    } finally {
      remoteStartConfirmBusyRef.current = false;
      setRemoteStartConfirmBusy(false);
    }
  }, []);

  const toggleDebugSeams = useCallback(() => {
    const next = !debugSeams;
    setDebugSeams(next);
    setCommandRunnerDebugSeams(next);
    if (next) {
      native.storageSet(StorageKey.debugSeams, '1').catch(() => {});
    } else {
      native.storageRemove(StorageKey.debugSeams).catch(() => {});
      // 关闭调试模式：清掉模拟窗口与在线覆盖，回到真实链路。
      remoteStartStore.clearMock();
    }
  }, [debugSeams]);

  /** 模拟车型覆盖：'不覆盖' 传空串 → 删键；否则落盘并即时重渲染（无需重启）。 */
  const changeDebugVehicleType = useCallback((code: string): void => {
    setDebugVehicleType(code);
    if (code) {
      native.storageSet(StorageKey.debugVehicleTypeOverride, code).catch(() => {});
    } else {
      native.storageRemove(StorageKey.debugVehicleTypeOverride).catch(() => {});
    }
    // 调试接缝：同步把体检快照的 ble.cap/typeCode 切到模拟车型（纯查表、零 BLE 动作），
    // 否则 FE 等 unsupported 车型的 cap 断言拿不到快照里的 bleKeyVersion/mtu/tier。
    if (debugSeamsOn) {
      const targetCode = code || vehicleRef.current?.vehicleTypeCode || '';
      void debugApplyTypeCodeOverride(targetCode)
        .then(() => refreshHealthHint(targetCode))
        .catch(() => {});
    }
  }, [debugSeamsOn, refreshHealthHint]);

  /** 调试接缝：切换活跃 VIN 覆盖（仅预设值有效，空串=回真实车辆）。 */
  const changeDebugActiveVin = useCallback((vin: string): void => {
    const next = DEBUG_ACTIVE_VIN_PRESETS.some((preset) => preset.vin === vin) ? vin : '';
    setDebugActiveVin(next);
    if (next) {
      native.storageSet(DEBUG_ACTIVE_VIN_KEY, next).catch(() => {});
    } else {
      native.storageRemove(DEBUG_ACTIVE_VIN_KEY).catch(() => {});
    }
  }, []);

  const debugRemoteStart = useCallback(
    (kind: DebugInjectKind) => {
      applyRemoteStartEffect(remoteStartStore.debugInject(kind));
    },
    [applyRemoteStartEffect],
  );

  const debugOnline = useCallback((mode: DebugOnlineMode) => {
    remoteStartStore.setDebugOnline(mode);
  }, []);

  const debugInjectUpdate = useCallback((name: DebugUpdateName) => {
    const fixture = DEBUG_UPDATE_FIXTURES[name];
    setDebugUpdate({ window: fixture.window, phase: fixture.phase, autoAdvance: false });
    setChangelogVisible(true);
  }, []);

  const closeChangelog = useCallback(() => {
    setChangelogVisible(false);
    // debug fixture 是临时注入的，关闭即清，重开回到真实更新窗口。
    setDebugUpdate(null);
  }, []);

  const handleChangelogDownload = useCallback(() => {
    if (debugUpdate) {
      // debug：用本地模拟进度，从 0 重新下载一遍（失败/就绪 fixture 点「重试/立即更新」时可见）。
      setDebugUpdate((prev) =>
        prev
          ? { ...prev, phase: { kind: 'downloading', done: 0, total: DEBUG_DOWNLOAD_TOTAL }, autoAdvance: true }
          : prev,
      );
      return;
    }
    if (updater.state.kind === 'failed') {
      // download 只在 available 下生效；失败态先重查，回到 available 后由状态机自动续下。
      pendingDownloadRef.current = true;
      void updater.check();
      return;
    }
    void updater.download();
  }, [debugUpdate, updater]);

  const themed = themeVars(scheme);
  const debugExpState = debugSeamsOn
    ? `rangingVisible=${experimentalRangingVisible(capabilityVehicle?.vehicleTypeCode ?? '') ? 'true' : 'false'} v3Visible=${experimentalV3Visible(capabilityVehicle?.vehicleTypeCode ?? '') ? 'true' : 'false'} ranging=${expRangingEnabled ? '1' : '0'} v3=${expV3Enabled ? '1' : '0'} vinHash=${redactor.hash(expTargetVin)}`
    : null;
  const effectiveChangelogWindow = debugUpdate ? debugUpdate.window : changelogWindow;
  const effectiveChangelogPhase: ChangelogPhase = debugUpdate
    ? debugUpdate.phase
    : deriveChangelogPhase(updater.state);
  if (session.kind === 'loading') {
    return (
      <View style={[themed, { flex: 1 }]} className="bg-background items-center justify-center gap-4 px-6">
        <SpinnerIcon />
        <OfflineChargerEntry onPress={openCharger} />
      </View>
    );
  }

  if (session.kind === 'anonymous' || session.kind === 'relogin') {
    return (
      <View style={[themed, { flex: 1, paddingTop: insets.top }]} className="bg-background">
        <StatusBar barStyle={scheme === 'dark' ? 'light-content' : 'dark-content'} />
        {session.kind === 'relogin' ? (
          <View className="w-full flex-row items-center px-4 py-2.5 bg-error-container border-b border-hairline">
            <Text className="flex-1 text-[12px] font-body font-medium text-on-error-container" numberOfLines={2}>
              {`登录已失效，请重新登录（${session.reason}）`}
            </Text>
          </View>
        ) : null}
        <LoginScreen />
      </View>
    );
  }

  const plateNo = vehicle?.plateNo || '—';
  const modelName = (vehicle && vehicleModelLabel(vehicle)) || '—';
  const vehicleLabel = `${modelName} · ${plateNo}`;
  // 单车账号：完全不出现切车控件（`onPressVehicle` 传 null）。
  const switchable = vehicles.length > 1;

  return (
    <View style={[themed, { flex: 1, paddingTop: insets.top }]} className="bg-background">
      <StatusBar barStyle={scheme === 'dark' ? 'light-content' : 'dark-content'} />
      <TopBar
        vehicleLabel={vehicleLabel}
        mqttState={link}
        bluetoothPhase={bluetoothPhase}
        bluetoothConnected={bluetoothConnected}
        onRefresh={refresh}
        onPressVehicle={switchable ? () => openVehiclePicker('topbar') : null}
      />

      {cloudOffline && vehicle ? (
        <OfflineBanner
          message="当前无法连接小鹏云 · 仅近车蓝牙与私桩可用"
          retryLabel="重试联网"
          retryAccessibilityLabel="重试联网"
          retrying={retryingCloud}
          onRetry={retryCloudConnection}
        />
      ) : link === 'offline' && vehicle ? (
        <OfflineBanner
          onRetry={() => {
            void carLink.connect(vehicle.vin, session.session.uid);
          }}
        />
      ) : null}
      {unsupported ? (
        <View className="mx-5 mb-2 rounded-box bg-surface-container-highest px-4 py-2.5">
          <Text className="text-[12px] font-body text-on-surface">{`${unsupported} 暂不可用`}</Text>
        </View>
      ) : null}
      {notice ? (
        <View className="mx-5 mb-2 rounded-box bg-surface-container-highest px-4 py-2.5">
          <Text className="text-[12px] font-body text-on-surface" numberOfLines={2}>
            {notice}
          </Text>
        </View>
      ) : null}

      <View className="flex-1">
        {!vehicle ? (
          vehicleLoadFailure ? (
            <VehicleLoadFailureView reason={vehicleLoadFailure} onRetry={() => retryVehicleLoad(true)} />
          ) : (
            <View className="flex-1 items-center justify-center gap-2 px-6">
              <SpinnerIcon />
              <Text className="text-[14px] text-on-surface-variant">正在读取车辆信息…</Text>
              <View className="mt-2">
                <OfflineChargerEntry onPress={openCharger} />
              </View>
            </View>
          )
        ) : tab === 'control' ? (
          <ControlScreen
            vehicle={vehicle}
            capabilityTypeCodeOverride={typeOverride}
            caps={caps}
            status={status}
            bleKeyEnabled={bleKeyEnabled}
            bleContextReady={materialsReady}
            bottomInset={52 + insets.bottom + 12}
            bottomOverlayInset={52 + insets.bottom}
            quickCommands={quickCommands}
            onCustomize={() => setSheetVisible(true)}
            onUnsupported={setUnsupported}
            onRemoteView={() => {
              remoteViewOpenRef.current = true;
              setRemoteViewVisible(true);
            }}
            onSummon={() => {
              // 双保险：UI 已按车型隐藏入口，这里再挡一次，避免 sheet 被其它路径打开。
              if (!straightSummonSupported(vehicle.vehicleTypeCode)) {
                setUnsupported('直线召唤仅 P5 支持');
                return;
              }
              summonOpenRef.current = true;
              setSummonVisible(true);
            }}
            onOpenClimate={() => setClimateVisible(true)}
            onOpenBodySecurity={(section) => {
              setBodySection(section);
              setBodyVisible(true);
            }}
            // 车主判定不能依赖 myVehicles 的 ownerInfo：真机实测该账号
            // ownerInfo 恒为 null（子账号反而有值），拿它比对会把车主本人判成非车主。
            // 用 userinfoMask 的账号类型：车主本人 type=1，被分享子账号 type=4（均实测）。
            isOwner={isOwner}
            remoteStart={remoteStart}
            remoteStartAvailable={remoteStartAvailable}
            remoteStartReason={remoteStartReason}
            onRemoteStartPress={onRemoteStartPress}
            remoteFeedback={remoteFeedback}
            onDismissRemoteFeedback={() => setRemoteFeedback(null)}
            cloudOffline={cloudOffline}
            onOfflineBlocked={(feature) =>
              setNotice(`${feature}：当前无法连接小鹏云，仅近车蓝牙与私桩可用`)
            }
          />
        ) : tab === 'status' ? (
          <StatusScreen
            vehicle={vehicle}
            capabilityTypeCodeOverride={typeOverride}
            caps={caps}
            status={status}
            bottomInset={52 + insets.bottom + 12}
            cloudOffline={cloudOffline}
          />
        ) : tab === 'assistant' ? (
          <AssistantScreen
            bottomInset={52 + insets.bottom + 12}
            bottomOverlayInset={52 + insets.bottom}
            vehicle={vehicle}
            summary={aiConfigSummary}
            state={aiState}
            caps={caps}
            trunkSupported={trunkSupported}
            networkAvailable={networkAvailable && !cloudOffline}
            legacyUnsupported={isLegacyMonaUnsupported(capabilityVehicle?.vehicleTypeCode)}
            onSend={(text) => {
              if (cloudOfflineRef.current || !networkAvailable) {
                setNotice('当前无法连接小鹏云，AI 车控助手需联网使用');
                return;
              }
              void aiController.sendMessage(text);
            }}
            onStop={() => aiController.stop()}
            onClear={() => aiController.clearConversation()}
            onConfirm={(approve) => {
              void aiController.confirmPending(approve);
            }}
            onOpenConfig={() => setAiConfigSheetVisible(true)}
            onGoControl={() => setTab('control')}
            openScheduleSignal={openScheduleSignal}
            openLogsSignal={openLogsSignal}
            onConsumeOpenSignals={() => {
              setOpenScheduleSignal(0);
              setOpenLogsSignal(0);
            }}
          />
        ) : tab === 'settings' ? (
          <SettingsScreen
            vehicle={vehicle}
            bottomInset={52 + insets.bottom + 12}
            onOpenAdbPush={onOpenAdbPush}
            session={session.session}
            aiConfigSummary={aiConfigSummary}
            onOpenAiConfig={() => setAiConfigSheetVisible(true)}
            capabilityVehicle={capabilityVehicle ?? vehicle}
            profile={profile}
            linkState={link}
            latencyMs={latency ?? carLink.latencyMs}
            mqttExpireAt={carLink.credentialsExpireAt}
            theme={theme}
            onThemeChange={setTheme}
            onReconnect={() => carLink.connect(vehicle.vin, session.session.uid)}
            onLogout={() => {
              // 演示态下退出：清持久演示标志并清桌面快照，重启不再自动进演示。
              if (demo?.isDemoActive()) {
                void demo.deactivateDemo();
                return;
              }
              // 清除 session 之前先记录目标 uid，与 relogin/被踢回登录页共用同一套清理。
              const current = sessionStore.current;
              const targetUid = current.kind === 'active' ? current.session.uid : activeUidRef.current;
              activeUidRef.current = targetUid;
              // 登出立即作废在途加载/刷新/切车与旧锁。
              bumpSessionGeneration();
              purgeAccountCaches(targetUid);
              void sessionStore.logout();
            }}
            versionName={updater.version?.versionName ?? '—'}
            versionCode={updater.version?.versionCode}
            update={updater.state}
            onCheckUpdate={updater.check}
            onDownload={updater.download}
            proximityEnabled={proximityEnabled}
            onProximityChange={toggleProximity}
            bleKeyEnabled={bleKeyEnabled}
            onBleKeyChange={changeBleKey}
            bleVault={bleVaultState}
            onRefreshBleVault={() => {
              void bleLink.maybeRefreshVault('manual').then((outcome) => {
                if (outcome.ok) setNotice('本地蓝牙凭证已刷新');
                else if (outcome.attempted) setNotice('刷新本地蓝牙凭证失败，请稍后重试');
              }).catch(() => setNotice('刷新本地蓝牙凭证失败，请稍后重试'));
            }}
            onClearBleVault={async () => {
              const ok = await bleLink.clearCurrentVehicleVault().catch(() => false);
              setNotice(ok ? '已清除当前车辆的本地离线蓝牙凭证' : '清除本地离线蓝牙凭证失败，请稍后重试');
            }}
            expRangingEnabled={expRangingEnabled}
            onExpRangingChange={changeExpRanging}
            expV3Enabled={expV3Enabled}
            onExpV3Change={changeExpV3}
            thresholds={thresholds}

            bluetoothReady={materialsReady}
            onUnsupported={setUnsupported}
            suppressionSummary={suppressionSummary}
            onEditSuppression={() => setSuppressionVisible(true)}
            onOpenBatterySettings={openBatterySettings}
            onOpenAppDetails={openAppDetails}
            verboseLog={verboseLog}
            onVerboseLogChange={changeVerboseLog}
            onRecalibrate={() => setCalibrationVisible(true)}
            vehicles={vehicles}
            onOpenVehicleSwitch={() => openVehiclePicker('settings')}
            logBytes={logBytes}
            logBusy={logBusy}
            onShareLog={shareDiagnostics}
            onSaveLog={saveDiagnostics}
            onClearLog={clearDiagnostics}
            reportBusy={reportBusy}
            reportHint={reportHint}
            onCopyReport={copyHealthReport}
            onShareReport={shareHealthReport}
            onOpenCommunity={openCommunityPost}
            lastReportPreview={debugSeamsOn ? lastReportPreview : null}
            onDebugHealthTrace={debugSeamsOn ? debugHealthTrace : undefined}
            onDebugHealthDirtySample={debugSeamsOn ? debugHealthDirtySample : undefined}
            debugExpState={debugExpState}
            debugActiveVin={debugActiveVinValid}
            onDebugActiveVinChange={changeDebugActiveVin}
            debugSeams={debugSeams}
            onToggleDebugSeams={toggleDebugSeams}
            debugVehicleType={debugVehicleType}
            onDebugVehicleTypeChange={changeDebugVehicleType}
            onDebugRemoteStart={debugRemoteStart}
            onDebugOnline={debugOnline}
            mockOnline={mockOnline}
            watchGatewayEnabled={watchGatewayEnabled}
            watchGatewayAvailable={watchGatewayAvailable}
            watchGatewayConnection={watchGatewayConnection}
            onWatchGatewayChange={toggleWatchGateway}
            updateWindow={changelogWindow}
            onOpenChangelog={() => setChangelogVisible(true)}
            onDebugUpdateFixture={debugInjectUpdate}
          />
        ) : null}
      </View>

      <VehiclePickerSheet
        visible={vehiclePickerVisible}
        vehicles={vehicles}
        activeVin={vehicle?.vin ?? null}
        onCancel={() => setVehiclePickerVisible(false)}
        onSelect={pickVehicle}
      />
      {keyboardInset > 0 ? null : <BottomNav active={tab} onChange={setTab} insetBottom={insets.bottom} />}
      <CustomCommandSheet
        visible={sheetVisible}
        selected={quickCommands}
        caps={caps}
        trunkSupported={trunkSupported}
        onCancel={() => setSheetVisible(false)}
        onSave={saveQuickCommands}
      />
      <RemoteViewSheet
        visible={remoteViewVisible}
        onClose={() => {
          remoteViewOpenRef.current = false;
          setRemoteViewVisible(false);
        }}
        isOwner={profile !== null && profile.type === 1}
      />
      {vehicle ? (
        <>
          <ClimateControlSheet
            visible={climateVisible}
            onClose={() => setClimateVisible(false)}
            vehicle={vehicle}
            status={status}
            capabilityTypeCodeOverride={typeOverride}
            caps={caps}
            onShareLog={shareDiagnostics}
          />
          <BodySecuritySheet
            visible={bodyVisible}
            onClose={() => setBodyVisible(false)}
            vehicle={vehicle}
            capabilityTypeCodeOverride={typeOverride}
            caps={caps}
            status={status}
            bleKeyEnabled={bleKeyEnabled}
            bleContextReady={materialsReady}
            initialSection={bodySection}
            remoteStart={remoteStart}
            remoteStartAvailable={remoteStartAvailable}
            remoteStartReason={remoteStartReason}
            onRemoteStartPress={onRemoteStartPress}
            remoteFeedback={remoteFeedback}
            onDismissRemoteFeedback={() => setRemoteFeedback(null)}
            cloudOffline={cloudOffline}
            onOfflineBlocked={(feature) =>
              setNotice(`${feature}：当前无法连接小鹏云，仅近车蓝牙与私桩可用`)
            }
          />
          <TrunkConfirmSheet
            visible={widgetTrunkConfirmVisible}
            vehicle={vehicle}
            status={status}
            onClose={closeWidgetTrunkConfirm}
          />
        </>
      ) : null}
      <StraightSummonSheet
        visible={summonVisible}
        onClose={() => {
          summonOpenRef.current = false;
          setSummonVisible(false);
        }}
        bluetoothConnected={bluetoothConnected}
      />
      <ProximityCalibrationSheet
        visible={calibrationVisible || suppressionVisible}
        focus={suppressionVisible ? 'suppression' : 'calibration'}
        current={{ nearRssi: thresholds.nearRssi }}
        rules={suppression}
        onCancel={() => {
          setCalibrationVisible(false);
          setSuppressionVisible(false);
        }}
        onSave={saveProximity}
      />
      <ConfirmSheet
        visible={remoteStartConfirmVisible}
        onClose={closeRemoteStartConfirm}
        busy={remoteStartConfirmBusy}
        icon="power_settings_new"
        title="确认远程启动"
        body="将解锁车门并开启 2 分钟无钥匙启动窗口，请确认车辆周边环境安全"
        facts={REMOTE_START_FACTS}
        confirmLabel="确认启动"
        busyLabel="启动中…"
        cancelLabel="取消"
        onConfirm={confirmRemoteStart}
      />
      <AiConfigSheet
        visible={aiConfigSheetVisible}
        onClose={() => setAiConfigSheetVisible(false)}
        summary={aiConfigSummary}
        onSaved={(next) => setAiConfigSummary(next)}
        onCleared={() => {
          aiController.clearConversation();
          // 无原生模块降级模式下 refreshAiConfig 会早退，这里显式复位未配置空摘要。
          setAiConfigSummary(EMPTY_AI_CONFIG_SUMMARY);
          void refreshAiConfig();
        }}
        onTestConnection={(draft) => testAiConnection(draft)}
      />
      <UpdateChangelogModal
        visible={changelogVisible}
        window={effectiveChangelogWindow}
        phase={effectiveChangelogPhase}
        onClose={closeChangelog}
        onDownload={handleChangelogDownload}
      />
      <Modal
        visible={pendingScheduleLink !== null}
        transparent
        animationType="fade"
        onRequestClose={() => {
          if (!pendingScheduleBusy) void handlePendingScheduleConfirm(false);
        }}>
        <View
          className="flex-1 items-center justify-center px-6"
          style={{ backgroundColor: 'rgba(0,0,0,0.45)' }}>
          <View
            testID="schedule-pending-confirm-layer"
            className="w-full rounded-xl p-4 gap-3"
            style={{
              backgroundColor: warningPalette['warning-container'],
              borderWidth: 2,
              borderColor: warningPalette.warning,
            }}>
            <View className="flex-row items-center gap-2">
              <Text
                className="text-[20px] font-icon"
                style={{ color: warningPalette['on-warning-container'] }}>
                {Icon.gpp_maybe}
              </Text>
              <Text
                className="flex-1 text-[16px] font-body font-bold"
                style={{ color: warningPalette['on-warning-container'] }}>
                定时任务待人工确认
              </Text>
            </View>
            <Text
              className="text-[12px] font-body"
              style={{ color: warningPalette['on-warning-container'] }}>
              {pendingScheduleLink
                ? `${pendingScheduleLink.taskTitle ?? pendingScheduleLink.taskId} 的高敏动作被安全策略拦截，未自动下发车辆。确认后将仅执行这一条待确认动作，不会修改全局安全策略。`
                : ''}
            </Text>
            {pendingScheduleLink?.logId ? (
              <Text
                className="text-[11px] font-label tabular-nums"
                style={{ color: warningPalette['on-warning-container'] }}>
                {`关联执行记录：${pendingScheduleLink.logId}`}
              </Text>
            ) : null}
            {pendingScheduleError ? (
              <Text
                className="text-[11px] font-label"
                style={{ color: warningPalette['on-warning-container'] }}>
                {pendingScheduleError}
              </Text>
            ) : null}
            <View className="flex-row gap-2.5 pt-1">
              <Pressable
                testID="schedule-pending-confirm-cancel"
                onPress={() => void handlePendingScheduleConfirm(false)}
                disabled={pendingScheduleBusy}
                accessibilityRole="button"
                accessibilityLabel="取消待确认动作"
                className="flex-1 min-h-[48px] items-center justify-center rounded-md"
                style={{
                  borderWidth: 1,
                  borderColor: warningPalette.warning,
                  backgroundColor: warningPalette['warning-container'],
                  opacity: pendingScheduleBusy ? 0.6 : 1,
                }}>
                <Text
                  className="text-[13px] font-label font-semibold"
                  style={{ color: warningPalette['on-warning-container'] }}>
                  取消
                </Text>
              </Pressable>
              <Pressable
                testID="schedule-pending-confirm-execute"
                onPress={() => void handlePendingScheduleConfirm(true)}
                disabled={pendingScheduleBusy}
                accessibilityRole="button"
                accessibilityLabel="确认执行"
                className="flex-1 min-h-[48px] items-center justify-center rounded-md"
                style={{
                  backgroundColor: warningPalette.warning,
                  opacity: pendingScheduleBusy ? 0.6 : 1,
                }}>
                <Text
                  className="text-[13px] font-label font-bold"
                  style={{ color: warningPalette['on-warning'] }}>
                  {pendingScheduleBusy ? '执行中…' : '确认执行'}
                </Text>
              </Pressable>
            </View>
          </View>
        </View>
      </Modal>
    </View>
  );
}
