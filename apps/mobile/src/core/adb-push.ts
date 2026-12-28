/**
 * `XpengAdbPush` 原生模块的类型安全 JS 门面。
 *
 * 只做三件事：把原生 Promise API 收窄成类型、把四个事件包成订阅 helper、缺模块时给出
 * 明确**被拒绝的 Promise**（而不是同步 throw，避免链式 catch 捕获不到）。所有状态语义
 * 在 `adb-push-state.ts`，这里不持有任何业务状态。
 */
import { NativeEventEmitter, NativeModules } from 'react-native';
import type {
  AbiCompatResult,
  AbiScanResult,
  AdbApkInfo,
  AdbDeviceInfo,
  AdbDiscoveredDevice,
  AdbHistoryEntry,
  AdbPushProgress,
  AdbPushResult,
  AdbPushSource,
  AdbShareState,
  InstalledAppItem,
} from './adb-push-state';

/** 供 `inspectApkParts` 使用的来源描述（已装应用或本地/分享文件）。 */
export interface AdbInspectSource {
  kind: 'installed' | 'file';
  packageName?: string | null;
  filePath?: string | null;
  source?: AdbPushSource;
  /** 仅来源为 installed 时携带；原生会按包名重新解析真实 base+split 路径，忽略此处的路径。 */
  sourceDir?: string | null;
  splitSourceDirs?: string[] | null;
  label?: string | null;
  versionName?: string | null;
  sizeBytes?: number | null;
}

/** 推装任务载荷（原生按 selectionId 校验路径并做越界/所有权校验）。 */
export interface AdbInstallJob {
  /** JS 侧分配的任务标识：进度/终态事件按它归属，重试也复用同一套。 */
  jobId: string;
  selectionId: string | null;
  source: AdbPushSource;
  parts: Array<{ path: string; splitName: string }>;
  packageName?: string | null;
  allowDowngrade?: boolean;
  allowFallback?: boolean;
}

/** `listInstalledApps` 的原生返回。 */
export interface InstalledAppsNativeResult {
  status: 'ok' | 'permission_denied';
  items: InstalledAppItem[];
  message?: string | null;
}

/** `xpeng-adb-state` 事件的载荷（带连接代际，供 UI 丢弃过期事件）。 */
export interface AdbConnectionEvent {
  status: 'waiting_auth' | 'connected' | 'closed' | 'error';
  connectId: number;
  device?: AdbDeviceInfo | null;
  errorCode?: string | null;
  errorDetail?: string | null;
}

interface XpengAdbPushNative {
  startScan(customPort?: number | null): Promise<void>;
  stopScan(): Promise<void>;
  listHistory(): Promise<AdbHistoryEntry[]>;
  saveHistoryAlias(host: string, port: number, alias: string | null): Promise<void>;
  removeHistory(host: string, port: number): Promise<void>;
  connectAndInspect(host: string, port: number, requestId: number): Promise<AdbDeviceInfo & { connectId: number }>;
  disconnect(): Promise<void>;
  listInstalledApps(includeSystem: boolean): Promise<InstalledAppsNativeResult>;
  getAppIcon(packageName: string): Promise<string | null>;
  pickLocalApk(): Promise<AdbApkInfo | null>;
  consumePendingShare(): Promise<AdbShareState | null>;
  ackShare(shareId: string, shareSeq: number): Promise<void>;
  inspectApkParts(source: AdbInspectSource): Promise<AdbApkInfo>;
  releaseSelection(selectionId: string): Promise<void>;
  checkAbiCompat(apkAbiScan: AbiScanResult, deviceAbis: string[]): Promise<AbiCompatResult>;
  startInstall(job: AdbInstallJob): Promise<AdbPushResult>;
  cancelInstall(jobId?: string | null): Promise<void>;
  addListener(eventName: string): void;
  removeListeners(count: number): void;
}

export const adbPushNative = NativeModules.XpengAdbPush as XpengAdbPushNative | undefined;

export const isAdbPushAvailable = adbPushNative != null;

function requireNative(): XpengAdbPushNative {
  if (!adbPushNative) {
    throw new Error('XpengAdbPush 原生模块未注册：车机应用安装不可用');
  }
  return adbPushNative;
}

// ───────────────────────────── Promise API（全部 async，缺模块时拒绝而非同步抛） ─────────────────────────────

export const adbPush = {
  async startScan(customPort?: number | null): Promise<void> {
    return requireNative().startScan(customPort ?? null);
  },
  async stopScan(): Promise<void> {
    return requireNative().stopScan();
  },
  async listHistory(): Promise<AdbHistoryEntry[]> {
    return requireNative().listHistory();
  },
  async saveHistoryAlias(host: string, port: number, alias: string | null): Promise<void> {
    return requireNative().saveHistoryAlias(host, port, alias);
  },
  async removeHistory(host: string, port: number): Promise<void> {
    return requireNative().removeHistory(host, port);
  },
  async connectAndInspect(host: string, port: number, requestId: number): Promise<AdbDeviceInfo & { connectId: number }> {
    return requireNative().connectAndInspect(host, port, requestId);
  },
  async disconnect(): Promise<void> {
    return requireNative().disconnect();
  },
  async listInstalledApps(includeSystem = false): Promise<InstalledAppsNativeResult> {
    return requireNative().listInstalledApps(includeSystem);
  },
  async getAppIcon(packageName: string): Promise<string | null> {
    return requireNative().getAppIcon(packageName);
  },
  async pickLocalApk(): Promise<AdbApkInfo | null> {
    return requireNative().pickLocalApk();
  },
  async consumePendingShare(): Promise<AdbShareState | null> {
    return requireNative().consumePendingShare();
  },
  async ackShare(shareId: string, shareSeq: number): Promise<void> {
    return requireNative().ackShare(shareId, shareSeq);
  },
  async inspectApkParts(source: AdbInspectSource): Promise<AdbApkInfo> {
    return requireNative().inspectApkParts(source);
  },
  async releaseSelection(selectionId: string): Promise<void> {
    return requireNative().releaseSelection(selectionId);
  },
  async checkAbiCompat(apkAbiScan: AbiScanResult, deviceAbis: string[]): Promise<AbiCompatResult> {
    return requireNative().checkAbiCompat(apkAbiScan, deviceAbis);
  },
  async startInstall(job: AdbInstallJob): Promise<AdbPushResult> {
    return requireNative().startInstall(job);
  },
  async cancelInstall(jobId?: string | null): Promise<void> {
    return requireNative().cancelInstall(jobId ?? null);
  },
};

// ───────────────────────────── 事件订阅 ─────────────────────────────

let emitter: NativeEventEmitter | null = null;

function getEmitter(): NativeEventEmitter | null {
  if (!adbPushNative) return null;
  if (emitter === null) {
    emitter = new NativeEventEmitter(adbPushNative as unknown as never);
  }
  return emitter;
}

function subscribe<T>(event: string, cb: (payload: T) => void): () => void {
  const e = getEmitter();
  if (!e) return () => {};
  const sub = e.addListener(event, (payload: unknown) => cb(payload as T));
  return () => sub.remove();
}

/** 扫描命中（增量，可能多次触发直到 scan 结束）。 */
export function onAdbScanResult(cb: (devices: AdbDiscoveredDevice[]) => void): () => void {
  return subscribe<{ devices: AdbDiscoveredDevice[] } | AdbDiscoveredDevice[]>('xpeng-adb-scan-result', (payload) =>
    Array.isArray(payload) ? cb(payload) : cb(payload.devices ?? []),
  );
}

/** 连接态变化：waiting_auth / connected / closed / error（携带代际）。 */
export function onAdbConnectionState(cb: (payload: AdbConnectionEvent) => void): () => void {
  return subscribe<AdbConnectionEvent>('xpeng-adb-state', cb);
}

/** 推装进度（原生已按 250ms / 1% 节流，终态必达）。 */
export function onAdbProgress(cb: (payload: AdbPushProgress) => void): () => void {
  return subscribe<AdbPushProgress>('xpeng-adb-progress', cb);
}

/** 外部 ACTION_SEND 分享进来的 APK 状态（copying / ready / error）。 */
export function onAdbShareReceived(cb: (payload: AdbShareState) => void): () => void {
  return subscribe<AdbShareState>('xpeng-adb-share-received', cb);
}
