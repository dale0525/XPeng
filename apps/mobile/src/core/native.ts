/**
 * 原生能力的 JS 侧门面。三样东西：带 mTLS 的 HTTP、MQTT 长连接、本地存储。
 *
 * 全部走一个自研模块 `XpengNet`（`android/.../bridge/XpengNetModule.kt`），
 * 不引 OkHttp / Paho / AsyncStorage：只用到「POST + 客户端证书」「MQTT 三件事」
 * 「读写两个字符串」，加起来不到 400 行 Kotlin，比三个依赖更省包体积。
 *
 * `log()` 是给真机自测用的：release 下 console.* 的 TAG 由 RN 固定为
 * ReactNativeJS、会混入框架日志，无法按业务过滤；统一走原生 Log 用字面量
 * XPSession 作 TAG，一条 `adb logcat -s XPSession` 就能收全续期链路。
 */
import { NativeEventEmitter, NativeModules } from 'react-native';
import { NativeTimerScheduler } from '@xpeng/protocol/src/timers';
import { StorageKey, selectedVinKey } from './storage-keys';

/** 存储键名在 `storage-keys.ts` 里唯一定义（零依赖，可被 Node 单测直接 import）。 */
export { StorageKey, selectedVinKey } from './storage-keys';

const Native = NativeModules.XpengNet as {
  post(
    host: string,
    path: string,
    headers: Record<string, string>,
    body: string,
    clientCertPem: string | null,
    clientKeyPem: string | null,
  ): Promise<{ status: number; body: string; setCookie: string[] }>;
  /**
   * 连上 broker 并订阅。返回 CONNACK 返回码（数字，0 = 成功）。
   *
   * 返回契约恒为数字、不塞对象：旧 JS 的 `rc !== 0` 判据在新原生下照常成立（新原生 +
   * 旧 JS 不会误判成「broker 拒绝连接」）。SUBACK 摘要走独立的 `mqttLastSuback`。
   */
  mqttConnect(
    id: string,
    host: string,
    port: number,
    clientId: string,
    username: string,
    password: string,
    topics: Record<string, string>,
  ): Promise<number>;
  /**
   * 最近一次 `mqttConnect` 的 SUBACK 返回码（每个订阅一个数字：0/1/2 授予、128 拒绝；
   * 空数组 = 没收到 SUBACK）。**可选方法**：旧原生壳没有它，调用方必须守卫后再调，
   * 拿不到就按空表处理。
   */
  mqttLastSuback?(id: string): Promise<number[] | null>;
  mqttPublish(id: string, topic: string, payload: string): Promise<void>;
  mqttDisconnect(id: string): Promise<void>;
  /** 断线退避重连：用原生 Handler 计时（RN setTimeout 后台被冻结），到点发 xpeng-mqtt-reconnect-due。 */
  scheduleMqttReconnect(id: string, delayMs: number): Promise<null>;
  cancelMqttReconnect(id: string): Promise<null>;
  /** 通用一次性原生计时器：到点发 xpeng-timer-due（key 由 JS 生成且唯一）。 */
  scheduleTimer(key: string, delayMs: number): Promise<null>;
  cancelTimer(key: string): Promise<null>;
  storageGet(key: string): Promise<string | null>;
  storageSet(key: string, value: string): Promise<void>;
  storageRemove(key: string): Promise<void>;
  log(level: 'i' | 'w' | 'e', tag: string, message: string): void;
  /** 让桌面组件重画；返回一共重画了几个组件实例。 */
  refreshWidgets(): Promise<number>;
};

/** 真机自测用：统一 TAG，绝不传 token / 信封 / 请求体原文。 */
export function xpLog(event: string, detail: string, level: 'i' | 'w' | 'e' = 'i'): void {
  // 走原生 XpengLog 落盘（Android/data/<pkg>/files/xpcarinfo.log），而不再只 Log.i 进
  // logcat：logcat main 缓冲只覆盖十几分钟，2026-11-29 断网 10.5 小时那类问题等连上 adb
  // 时证据早被滚掉，mqtt/net 重连链路因此完全查不下去。XpengLog 同样会 Log.i（tag 前缀
  // Xpeng），日志照旧可在 logcat 看；tag 用 `mqtt`/`net`/`call`/`refresh`/`timer`，与原生
  // 的 Xpengmqtt/Xpengnet 同文件、可一起按 mqtt/net 过滤。
  Native.log(level, event, detail);
}

if (!Native) {
  throw new Error('XpengNet 原生模块未注册：检查 MainApplication 里的 add(XpengNetPackage())');
}

export const native = Native;

/**
 * 诊断日志的原生门面（`XpengBleModule.kt` 的 logInfo / exportLog / clearLog / shareLog）。
 *
 * 日志文件由原生 `XpengLog` 写在外部私有目录（`Android/data/<pkg>/files`），JS 侧既读不到
 * 也无法自己分享，所以导出与分享必须走原生：
 *
 * - `shareLog`：写进 cacheDir 后经 FileProvider 拉起系统分享面板（用户一步就能发到
 *   微信 / 浏览器 / GitHub / 网盘，不必去文件管理器里翻）；
 * - `exportLog`：写进公共 Download 目录（API 29+ 用 MediaStore，无需存储权限）；
 * - `logInfo`：拿路径与体积，设置页显示「日志有多大」。
 */
export interface LogInfo {
  path: string | null;
  bytes: number;
}

interface LogNative {
  logInfo(): Promise<{ path?: string | null; bytes?: number }>;
  exportLog(headerText: string): Promise<string>;
  shareLog(headerText: string): Promise<string>;
  clearLog(): Promise<null>;
  /** 诊断明细闸门：gatt/auth/msgid 三类原生明细行是否落盘。 */
  setDiagnosticsVerbose(enabled: boolean): void;
  /** 原生 BLE 诊断环最近 ≤24 条（已逐行经 LogScrubber 脱敏）。 */
  recentBleDiag(): Promise<string[]>;
  /** 增量读取：返回游标 `seq` 之后的新增行与新的游标。 */
  recentBleDiagSince(seq: number): Promise<{ seq?: number; lines?: string[] }>;
  /** 清空原生 BLE 诊断环（登出/清空体检快照时调用）。 */
  clearBleDiag(): Promise<null>;
  /** 逐行经 LogScrubber 二次脱敏后写入剪贴板，返回实际写入字符数。 */
  copyReportToClipboard(text: string): Promise<number>;
}

const logBridge = NativeModules.XpengBle as LogNative | undefined;

/**
 * 旧宿主（未编译增量接口的 XpengBle）没有 `recentBleDiagSince`：体检快照存储据此走
 * `recentBleDiag` 全量窗口 + 后缀去重路径，避免把同一窗口反复入环。
 */
export const supportsRecentBleDiagSince =
  !!logBridge && typeof logBridge.recentBleDiagSince === 'function';

function requireLogBridge(): LogNative {
  if (!logBridge) throw new Error('XpengBle 原生模块未注册：诊断日志不可用');
  return logBridge;
}

/** 日志文件路径与体积；文件还不存在时 bytes=0。 */
export async function logInfo(): Promise<LogInfo> {
  const info = await requireLogBridge().logInfo();
  return { path: info?.path ?? null, bytes: typeof info?.bytes === 'number' ? info.bytes : 0 };
}

/** 导出到 Download/，返回可直接展示给用户的位置描述。 */
export function exportLog(headerText: string): Promise<string> {
  return requireLogBridge().exportLog(headerText);
}

/** 拉起系统分享面板，返回缓存里的实际文件路径。 */
export function shareLog(headerText: string): Promise<string> {
  return requireLogBridge().shareLog(headerText);
}

/**
 * BLE V2 离线材料保险库的原生桥门面（Issue #57 / 3A XpengBleModule 5 个方法）。
 *
 * 返回原始字符串/布尔/数量，所有载荷加密与校验都在原生侧完成；JS 侧只负责透传，
 * 绝不在这里打印 payloadJson 或任何材料内容。读/写/单删缺失时降级；清理/待清重试
 * 缺失原生方法时必须 reject，绝不能返回 0 伪装成功。
 */
interface BleVaultNative {
  readBleMaterial?(uid: string, vin: string): Promise<string | null>;
  writeBleMaterial?(uid: string, vin: string, payloadJson: string): Promise<boolean>;
  deleteBleMaterial?(uid: string, vin: string): Promise<boolean>;
  clearBleMaterialsForAccount?(uid: string): Promise<number>;
  retryPendingBleMaterialClears?(): Promise<number>;
}

const bleVaultBridge = NativeModules.XpengBle as BleVaultNative | undefined;

/** typed Vault 5 方法门面；读写/单删缺失降级（读 null / 写 false / 单删 false），账号清理与待清重试缺失/异常必 reject。 */
export const bleVaultNative = {
  async readBleMaterial(uid: string, vin: string): Promise<string | null> {
    if (!bleVaultBridge || typeof bleVaultBridge.readBleMaterial !== 'function') return null;
    try {
      const raw = await bleVaultBridge.readBleMaterial(uid, vin);
      return typeof raw === 'string' ? raw : null;
    } catch {
      return null;
    }
  },
  async writeBleMaterial(uid: string, vin: string, payloadJson: string): Promise<boolean> {
    if (!bleVaultBridge || typeof bleVaultBridge.writeBleMaterial !== 'function') return false;
    try {
      return Boolean(await bleVaultBridge.writeBleMaterial(uid, vin, payloadJson));
    } catch {
      return false;
    }
  },
  async deleteBleMaterial(uid: string, vin: string): Promise<boolean> {
    if (!bleVaultBridge || typeof bleVaultBridge.deleteBleMaterial !== 'function') return false;
    try {
      return Boolean(await bleVaultBridge.deleteBleMaterial(uid, vin));
    } catch {
      return false;
    }
  },
  async clearBleMaterialsForAccount(uid: string): Promise<number> {
    if (!bleVaultBridge || typeof bleVaultBridge.clearBleMaterialsForAccount !== 'function') {
      throw new Error('ble_vault_unavailable');
    }
    // 透传原生删除异常：调用失败必须让上层看到 reject，绝不能伪装成「无文件 0」。
    const count = await bleVaultBridge.clearBleMaterialsForAccount(uid);
    return typeof count === 'number' && Number.isFinite(count) ? count : -1;
  },
  async retryPendingBleMaterialClears(): Promise<number> {
    if (!bleVaultBridge || typeof bleVaultBridge.retryPendingBleMaterialClears !== 'function') {
      throw new Error('ble_vault_unavailable');
    }
    const count = await bleVaultBridge.retryPendingBleMaterialClears();
    return typeof count === 'number' && Number.isFinite(count) ? count : -1;
  },
};

/** 顶层同名导出：`createNativeBleV2VaultBackend` 惰性 require('./native') 时可直接拾取。 */
export function readBleMaterial(uid: string, vin: string): Promise<string | null> {
  return bleVaultNative.readBleMaterial(uid, vin);
}

export function writeBleMaterial(uid: string, vin: string, payloadJson: string): Promise<boolean> {
  return bleVaultNative.writeBleMaterial(uid, vin, payloadJson);
}

export function deleteBleMaterial(uid: string, vin: string): Promise<boolean> {
  return bleVaultNative.deleteBleMaterial(uid, vin);
}

export function clearBleMaterialsForAccount(uid: string): Promise<number> {
  return bleVaultNative.clearBleMaterialsForAccount(uid);
}

export function retryPendingBleMaterialClears(): Promise<number> {
  return bleVaultNative.retryPendingBleMaterialClears();
}

/** 清空日志（只在用户显式点击时调用）。 */
export async function clearLog(): Promise<void> {
  await requireLogBridge().clearLog();
}

/**
 * 原生 BLE 诊断环最近 ≤24 条（gatt / auth / msgid，已由原生 LogScrubber 逐行脱敏）。
 *
 * 原生未注册 / 调用失败一律返回空数组（静默降级：bleTrace 仍有 JS 的 ctl/fallback）。
 */
export async function recentBleDiag(): Promise<string[]> {
  if (!logBridge || typeof logBridge.recentBleDiag !== 'function') return [];
  try {
    const lines = await logBridge.recentBleDiag();
    return Array.isArray(lines) ? lines.filter((line): line is string => typeof line === 'string') : [];
  } catch {
    return [];
  }
}

/**
 * 增量读取原生 BLE 诊断环：只返回游标 `seq` 之后的新增行（≤24 条）与新游标。
 *
 * 原生未注册 / 不支持增量接口时退回旧的全量接口（游标不变），调用失败返回空；体检快照
 * 存储会先看 `supportsRecentBleDiagSince`，不支持时直接走 store 的 legacy 全量去重路径。
 */
export async function recentBleDiagSince(
  seq: number,
): Promise<{ seq: number; lines: string[] }> {
  const cursor = typeof seq === 'number' && Number.isFinite(seq) && seq >= 0 ? seq : 0;
  if (!logBridge || typeof logBridge.recentBleDiagSince !== 'function') {
    const lines = await recentBleDiag();
    return { seq: cursor, lines };
  }
  try {
    const res = await logBridge.recentBleDiagSince(cursor);
    const nextSeq =
      typeof res?.seq === 'number' && Number.isFinite(res.seq) && res.seq >= cursor
        ? res.seq
        : cursor;
    const lines = Array.isArray(res?.lines)
      ? res.lines.filter((line): line is string => typeof line === 'string')
      : [];
    return { seq: nextSeq, lines };
  } catch {
    return { seq: cursor, lines: [] };
  }
}

/** 清空原生 BLE 诊断环；原生未注册/失败静默。 */
export async function clearBleDiag(): Promise<void> {
  if (!logBridge || typeof logBridge.clearBleDiag !== 'function') return;
  try {
    await logBridge.clearBleDiag();
  } catch {
    // 清空失败静默：不影响登出/清空流程。
  }
}

/**
 * 把体检报告逐行经原生 LogScrubber 二次脱敏后写入剪贴板，返回实际写入的字符数。
 * 原生未注册时抛错，由调用方降级成 notice。
 */
export async function copyReportToClipboard(text: string): Promise<number> {
  const written = await requireLogBridge().copyReportToClipboard(text);
  return typeof written === 'number' && Number.isFinite(written) ? written : 0;
}

/**
 * 诊断明细闸门下发：gatt/auth/msgid 三类原生明细行是否落盘。
 *
 * 切车流程会调它。原生模块未注册时**静默 return**：日志降级不该抛错炸掉切车。
 */
export function xpSetBleDiagnosticsVerbose(enabled: boolean): void {
  logBridge?.setDiagnosticsVerbose(enabled);
}

interface SystemSettingsNative {
  openBatteryOptimizationSettings(): Promise<null>;
  openAppDetailsSettings(): Promise<null>;
}

const settingsBridge = NativeModules.XpengBle as SystemSettingsNative | undefined;

function requireSettingsBridge(): SystemSettingsNative {
  if (!settingsBridge) throw new Error('XpengBle 原生模块未注册：无法打开系统设置');
  return settingsBridge;
}

/** 打开系统电池优化设置（优先弹「允许忽略电池优化」对话框，ROM 不支持时退回应用详情）。 */
export async function openBatteryOptimizationSettings(): Promise<void> {
  await requireSettingsBridge().openBatteryOptimizationSettings();
}

/** 打开本应用的应用详情页（厂商自启动/后台运行开关通常在这里）。 */
export async function openAppDetailsSettings(): Promise<void> {
  await requireSettingsBridge().openAppDetailsSettings();
}

/**
 * 按账号读「当前选中车 vin」。键名带 uid（`vehicle.selectedVin.<uid>`），切号不串数据。
 *
 * 读失败返回 null（调用方按「没选过」处理，回退列表第一辆）：一条读不到的偏好不该
 * 让整个车辆加载失败。
 */
export async function readSelectedVin(uid: string | number): Promise<string | null> {
  return native.storageGet(selectedVinKey(uid)).catch(() => null);
}

/** 按账号写「当前选中车 vin」；写失败只影响下次冷启动，不抛给调用方。 */
export async function writeSelectedVin(uid: string | number, vin: string): Promise<void> {
  await native.storageSet(selectedVinKey(uid), vin).catch(() => {});
}

const emitter = new NativeEventEmitter(NativeModules.XpengNet);

/**
 * 关键超时的原生计时入口。
 *
 * BLE 握手/指令回执、靠近动作重试等待、MQTT 命令回执都挂在这一个调度器上：RN 的
 * setTimeout 在后台/息屏会停，原生 Handler 在前台服务持唤醒锁时照常执行。
 */
export const nativeTimeoutScheduler = new NativeTimerScheduler({
  schedule: (key, delayMs) => Native.scheduleTimer(key, delayMs),
  cancel: (key) => Native.cancelTimer(key),
}, 'timer');
emitter.addListener('xpeng-timer-due', (e) => {
  nativeTimeoutScheduler.handleDue((e as unknown as { key: string }).key);
});

export interface MqttEvent {
  id: string;
  topic: string;
  payload: string;
}

export function onMqttMessage(cb: (e: MqttEvent) => void): () => void {
  // NativeEventEmitter 的监听签名是 (...args: readonly Object[])，这里收窄成具体事件
  const sub = emitter.addListener('xpeng-mqtt-message', (e) => cb(e as unknown as MqttEvent));
  return () => sub.remove();
}

export function onMqttDisconnect(cb: (e: { id: string; reason: string }) => void): () => void {
  const sub = emitter.addListener('xpeng-mqtt-disconnect', (e) =>
    cb(e as unknown as { id: string; reason: string }),
  );
  return () => sub.remove();
}

/** 原生 MQTT 断线退避计时器到点：参数是连接 id。 */
export function onMqttReconnectDue(cb: (e: { id: string }) => void): () => void {
  const sub = emitter.addListener('xpeng-mqtt-reconnect-due', (e) =>
    cb(e as unknown as { id: string }),
  );
  return () => sub.remove();
}

export interface NetworkChangeEvent {
  available: boolean;
  switched: boolean;
}

export function onNetworkChange(cb: (e: NetworkChangeEvent) => void): () => void {
  const sub = emitter.addListener('xpeng-network-change', (e) =>
    cb(e as unknown as NetworkChangeEvent),
  );
  return () => sub.remove();
}

/** 会话与偏好都存这里；键名集中在 `storage-keys.ts` 定义，避免拼错。 */
export type { ProximityPrefKind } from './storage-keys';

/**
 * 小米手表 Watch Gateway（`XpengWatch` 原生模块）的 JS 门面。
 *
 * 这个模块在未编译 XMS SDK 的构建里也存在：`isAvailable()` 会返回 false，`start()`
 * 也会返回 available=false。只有 Android 侧把 `src/xms/java` 编进来时才真正工作。
 */
export interface WatchNativeStatus {
  available: boolean;
  running: boolean;
  connected: boolean;
  error?: string | null;
}

interface WatchNative {
  isAvailable(): Promise<boolean>;
  start(): Promise<WatchNativeStatus>;
  stop(): Promise<void>;
  getStatus(): Promise<WatchNativeStatus>;
  send(message: string): Promise<boolean>;
}

const watchModule = NativeModules.XpengWatch as WatchNative | undefined;

/** 可能为 undefined：调用方必须先判断，普通构建不应强制依赖手表 SDK。 */
export const watchNative = watchModule;

const watchEmitter = NativeModules.XpengWatch
  ? new NativeEventEmitter(NativeModules.XpengWatch)
  : null;

/** 手表发来的原始 UTF-8 JSON 字符串。 */
export function onWatchMessage(cb: (data: string) => void): () => void {
  if (!watchEmitter) return () => {};
  const sub = watchEmitter.addListener('xpeng-watch-message', (event) => {
    const data = (event as { data?: unknown } | null)?.data;
    if (typeof data === 'string') cb(data);
  });
  return () => sub.remove();
}

/** 原生通道的连接/权限/错误状态变化。 */
export function onWatchStatus(cb: (status: WatchNativeStatus) => void): () => void {
  if (!watchEmitter) return () => {};
  const sub = watchEmitter.addListener('xpeng-watch-status', (event) =>
    cb(event as unknown as WatchNativeStatus),
  );
  return () => sub.remove();
}
