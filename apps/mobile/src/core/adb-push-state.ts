/**
 * 「车机应用安装（ADB）」的纯状态机与工具函数。
 *
 * 本文件不 import 任何 react-native / 原生模块：可脱离 RN 运行时在 `node --test` 里直接加载。
 * 状态朝向「单源 + 代际」设计，避免布尔补丁式竞态：
 * - 连接：`connectId` 代际，过期 connected/error 一律丢弃；
 * - ABI：`abiToken` 代际 + `abi` 三态（未预检 / 预检中 / 有明确结论），无结论禁止安装；
 * - 推装：`activeJob` 冻结当前任务的 jobId/selectionId/target/apk，进度与终态严格按 jobId 归属，
 *   期间到达的分享暂存 `pendingShare` 不覆盖当前包；`retryJob` 记住失败任务以便真正重试；
 * - 分享：`shareSeq` 单调代际，B ready 后旧 A ready 绝不覆盖。
 */

// ───────────────────────────── 基础类型 ─────────────────────────────

export interface AdbDiscoveredDevice {
  host: string;
  port: number;
  latencyMs?: number;
  alias?: string | null;
  model?: string | null;
}

export interface AdbHistoryEntry {
  host: string;
  port: number;
  alias: string | null;
  lastModel: string | null;
  lastAbis: string[];
  lastConnectedAtMs: number;
}

export interface AdbDeviceInfo {
  model: string;
  manufacturer?: string;
  androidRelease?: string;
  sdkInt?: number;
  abis: string[];
}

export interface AdbApkPart {
  path: string;
  splitName: string;
  sizeBytes: number;
}

export interface AbiScanResult {
  abis: string[];
  isPureJava: boolean;
  complete: boolean;
  scannedFiles?: number;
  failedFiles?: string[];
}

export type AbiCompatStatus = 'compatible' | 'incompatible' | 'unknown';

export interface AbiCompatResult {
  status: AbiCompatStatus;
  matchedAbis: string[];
  apkAbis: string[];
  deviceAbis: string[];
  reason: string;
}

export interface InstalledAppItem {
  packageName: string;
  label: string;
  versionName: string | null;
  longVersionCode: number;
  sourceDir: string;
  splitSourceDirs: string[];
  totalBytes: number;
  isSplit: boolean;
  abiScan?: AbiScanResult | null;
}

export interface AdbApkInfo {
  /** 原生侧为本次选择分配的所有权标识，推装时回传用于路径校验/清理。 */
  selectionId: string | null;
  source: AdbPushSource;
  packageName: string | null;
  label: string | null;
  versionName: string | null;
  sizeBytes: number;
  filePath: string | null;
  parts: AdbApkPart[];
  abiScan: AbiScanResult | null;
}

export type AdbPushSource = 'apps' | 'local' | 'share';

export type AdbShareStatus = 'idle' | 'copying' | 'ready' | 'error';

export interface AdbShareState {
  shareSeq: number;
  shareId: string | null;
  status: AdbShareStatus;
  apk?: AdbApkInfo | null;
  errorCode?: string | null;
  errorDetail?: string | null;
}

export type ConnectionStatus = 'idle' | 'connecting' | 'waiting_auth' | 'connected' | 'error';

export type AdbPushStage = 'pushing' | 'installing' | 'fallback_launched' | 'cleaning' | 'cancelling';

export interface AdbPushProgress {
  /** 归属任务标识（原生随事件回传，供 reducer 丢弃过期任务的进度）。 */
  jobId?: string | null;
  stage: AdbPushStage;
  done: number;
  total: number;
  percent: number;
  message: string | null;
}

export type AdbPushResult =
  | { kind: 'success'; rawOutput: string | null }
  | { kind: 'fallback'; remotePath: string | null }
  | { kind: 'cancelled' }
  | { kind: 'error'; errorCode: string; errorDetail: string | null };

export const INSTALL_NOTICES = {
  success: { status: 'success', title: '安装完成', detail: '应用已成功安装到车机。' },
  fallback: { status: 'fallback', title: '已唤起车机安装器', detail: '车机端已打开系统安装器，请在车机屏幕上完成最后的安装确认。' },
} as const;

export type AdbPushPhase =
  | 'idle'
  | 'scanning'
  | 'disconnected'
  | 'connecting'
  | 'waiting_auth'
  | 'connected'
  | 'pushing'
  | 'installing'
  | 'fallback_launched'
  | 'cleaning'
  | 'cancelling'
  | 'success'
  | 'cancelled'
  | 'error';

export interface AdbAppsState {
  status: 'idle' | 'loading' | 'ready' | 'permission_denied' | 'error';
  items: InstalledAppItem[];
  query: string;
  message: string | null;
}

/** 冻结的在途推装任务（单源权威）。 */
export interface AdbActiveJob {
  jobId: string;
  selectionId: string | null;
  target: { host: string; port: number } | null;
  apk: AdbApkInfo;
}

/** 失败/取消任务的重试上下文（严格只重试它自己，不误推后来替换的包）。 */
export interface AdbRetryJob {
  selectionId: string | null;
  target: { host: string; port: number } | null;
  apk: AdbApkInfo;
}

export interface AdbPushState {
  phase: AdbPushPhase;
  scanning: boolean;
  scanResults: AdbDiscoveredDevice[];
  history: AdbHistoryEntry[];
  manualInput: string;
  manualError: string | null;
  target: { host: string; port: number } | null;
  connection: {
    status: ConnectionStatus;
    device: AdbDeviceInfo | null;
    errorCode: string | null;
    errorDetail: string | null;
  };
  /** 连接代际：过期 connected/error 一律丢弃。 */
  connectId: number;
  source: AdbPushSource;
  apps: AdbAppsState;
  apk: AdbApkInfo | null;
  abi: AbiCompatResult | null;
  /** ABI 预检进行中：禁止安装。 */
  abiChecking: boolean;
  /** ABI 预检失败：禁止安装，提供「重试预检」。 */
  abiError: boolean;
  /** ABI 预检代际：选择/设备变化即自增，迟到结果按 token 丢弃。 */
  abiToken: number;
  /** 用户在 ABI 不兼容警示上选择「仍尝试安装」。 */
  abiOverride: boolean;
  share: AdbShareState;
  /** 推装/取消期间新到达的分享暂存，绝不覆盖当前 apk。 */
  pendingShare: AdbShareState | null;
  progress: AdbPushProgress | null;
  cancelling: boolean;
  /** 冻结的在途推装任务。 */
  activeJob: AdbActiveJob | null;
  /** 失败/取消任务上下文，供「一键重试」严格使用自己的选择与目标。 */
  retryJob: AdbRetryJob | null;
  result: AdbPushResult | null;
  lastResultNotice: (typeof INSTALL_NOTICES)[keyof typeof INSTALL_NOTICES] | null;
  busy: boolean;
}

// ───────────────────────────── 初值 ─────────────────────────────

export function initialAdbPushState(): AdbPushState {
  return {
    phase: 'idle',
    scanning: false,
    scanResults: [],
    history: [],
    manualInput: '',
    manualError: null,
    target: null,
    connection: { status: 'idle', device: null, errorCode: null, errorDetail: null },
    connectId: 0,
    source: 'apps',
    apps: { status: 'idle', items: [], query: '', message: null },
    apk: null,
    abi: null,
    abiChecking: false,
    abiError: false,
    abiToken: 0,
    abiOverride: false,
    share: { shareSeq: 0, shareId: null, status: 'idle', apk: null, errorCode: null, errorDetail: null },
    pendingShare: null,
    progress: null,
    cancelling: false,
    activeJob: null,
    retryJob: null,
    result: null,
    lastResultNotice: null,
    busy: false,
  };
}

// ───────────────────────────── Action ─────────────────────────────

export type AdbPushAction =
  | { type: 'reset' }
  | { type: 'scan/start' }
  | { type: 'scan/hit'; device: AdbDiscoveredDevice }
  | { type: 'scan/result'; devices: AdbDiscoveredDevice[] }
  | { type: 'scan/stop' }
  | { type: 'history/set'; entries: AdbHistoryEntry[] }
  | { type: 'history/select'; host: string; port: number }
  | { type: 'manual/input'; text: string }
  | { type: 'target/select'; host: string; port: number }
  | { type: 'connect/start'; host: string; port: number; connectId: number }
  | { type: 'connect/waiting_auth'; connectId: number }
  | { type: 'connect/connected'; device: AdbDeviceInfo; connectId: number }
  | { type: 'connect/error'; errorCode: string; errorDetail?: string | null; connectId: number }
  | { type: 'connect/cancel'; connectId: number }
  | { type: 'source/select'; source: AdbPushSource }
  | { type: 'apps/loading' }
  | { type: 'apps/ready'; items: InstalledAppItem[] }
  | { type: 'apps/permission_denied'; message?: string | null }
  | { type: 'apps/error'; message?: string | null }
  | { type: 'apps/query'; text: string }
  | { type: 'apk/selected'; apk: AdbApkInfo }
  | { type: 'abi/pending'; token?: number }
  | { type: 'abi/set'; abi: AbiCompatResult | null; token?: number }
  | { type: 'abi/clear'; token?: number }
  | { type: 'abi/error'; token?: number }
  | { type: 'abi/retry' }
  | { type: 'abi/accept_anyway' }
  | { type: 'abi/change_package' }
  | { type: 'share/copying'; shareSeq: number; shareId: string }
  | { type: 'share/ready'; shareSeq: number; shareId: string; apk: AdbApkInfo }
  | { type: 'share/error'; shareSeq: number; shareId: string; errorCode: string; errorDetail?: string | null }
  | { type: 'share/switch' }
  | { type: 'selection/abandon' }
  | { type: 'notice/dismiss' }
  | { type: 'push/start'; jobId: string }
  | { type: 'push/progress'; jobId?: string; stage: AdbPushStage; done?: number; total?: number; message?: string | null }
  | { type: 'push/cancelling'; jobId?: string }
  | { type: 'push/success'; jobId?: string; rawOutput?: string | null }
  | { type: 'push/fallback'; jobId?: string; remotePath?: string | null }
  | { type: 'push/cancelled'; jobId?: string }
  | { type: 'push/error'; jobId?: string; errorCode: string; errorDetail?: string | null }
  | { type: 'retry' };

// ───────────────────────────── 工具函数 ─────────────────────────────

function deviceKey(device: { host: string; port: number }): string {
  return `${device.host.trim()}:${device.port}`;
}

export function dedupeDevices(devices: readonly AdbDiscoveredDevice[]): AdbDiscoveredDevice[] {
  const seen = new Set<string>();
  const out: AdbDiscoveredDevice[] = [];
  for (const device of devices) {
    const key = deviceKey(device);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ ...device });
  }
  return out;
}

function upsertDevice(
  current: readonly AdbDiscoveredDevice[],
  incoming: AdbDiscoveredDevice,
): AdbDiscoveredDevice[] {
  const key = deviceKey(incoming);
  const index = current.findIndex((d) => deviceKey(d) === key);
  if (index < 0) return [...current, { ...incoming }];
  const next = current.slice();
  next[index] = { ...current[index], latencyMs: incoming.latencyMs ?? current[index].latencyMs };
  return next;
}

function computePercent(done: number, total: number, previous: number): number {
  if (total > 0) return Math.min(100, Math.max(0, Math.round((done / total) * 100)));
  return previous;
}

/** 安装包是否已选定但被 ABI 不兼容拦下（未选择「仍尝试安装」）。 */
export function isAbiBlocked(state: AdbPushState): boolean {
  return state.abi?.status === 'incompatible' && !state.abiOverride;
}

/**
 * 当前是否允许发起推装。
 *
 * 必须有明确 ABI 结论（`abi !== null && !abiChecking`）：
 * - `compatible` / `unknown` → 允许；
 * - `incompatible` → 仅当用户显式「仍尝试安装」才允许；
 * - `abi === null`（未预检 / 预检中 / 预检失败）→ 一律禁止。
 * 这样分享包、换车、预检失败都不会在无结论时放行。
 */
export function canStartInstall(state: AdbPushState): boolean {
  if (state.apk === null || state.busy) return false;
  if (state.connection.status !== 'connected') return false;
  if (state.abiChecking) return false;
  const abi = state.abi;
  if (abi === null) return false;
  if (abi.status === 'compatible' || abi.status === 'unknown') return true;
  if (abi.status === 'incompatible') return state.abiOverride;
  return false;
}

export function filterInstalledApps(
  items: readonly InstalledAppItem[],
  query: string,
): InstalledAppItem[] {
  const q = query.trim().toLowerCase();
  if (!q) return items.slice();
  return items.filter(
    (item) => item.label.toLowerCase().includes(q) || item.packageName.toLowerCase().includes(q),
  );
}

export function formatBytes(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return '0 B';
  if (n < 1024) return `${Math.round(n)} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  if (n < 1024 * 1024 * 1024) return `${(n / 1024 / 1024).toFixed(1)} MB`;
  return `${(n / 1024 / 1024 / 1024).toFixed(2)} GB`;
}

export interface HistoryRowDisplay {
  title: string;
  subtitle: string;
}

/**
 * 历史车机行的主副标题：
 * - 无别名：主标题 `IP:端口`，副标题只放机型/架构（无数据时「历史设备」），绝不重复 IP；
 * - 有别名：主标题为别名，副标题以 `IP:端口` 开头并附带机型/架构。
 */
export function formatHistoryDisplay(
  entry: Pick<AdbHistoryEntry, 'host' | 'port' | 'alias' | 'lastModel' | 'lastAbis'>,
): HistoryRowDisplay {
  const key = `${entry.host}:${entry.port}`;
  const alias = entry.alias?.trim();
  const model = entry.lastModel?.trim();
  const abis = (entry.lastAbis ?? []).map((a) => a.trim()).filter(Boolean).join('/');
  if (alias) {
    const parts = [key];
    if (model) parts.push(model);
    if (abis) parts.push(abis);
    return { title: alias, subtitle: parts.join(' · ') };
  }
  const parts: string[] = [];
  if (model) parts.push(model);
  if (abis) parts.push(abis);
  return { title: key, subtitle: parts.length > 0 ? parts.join(' · ') : '历史设备' };
}

function acceptsShare(last: AdbShareState | null, next: AdbShareState): boolean {
  if (!next.shareId || next.status === 'idle' || (next.status === 'ready' && !next.apk)) return false;
  if (!last || next.shareSeq > last.shareSeq) return true;
  return next.shareSeq === last.shareSeq && next.shareId === last.shareId &&
    last.status === 'copying' && next.status !== 'copying';
}

export interface ShareCursor {
  latestAcceptedShare: AdbShareState | null;
  abandonedSeq: number;
}

export function applyShare(cursor: ShareCursor, share: AdbShareState | null, state: AdbPushState,
  effects: {
    open: () => void;
    ack: (id: string, seq: number) => void;
    release: (id: string | null) => void;
    dispatch: (action: AdbPushAction) => void;
  },
): void {
  const last = cursor.latestAcceptedShare;
  if (!share?.shareId || !acceptsShare(last, share)) return;
  cursor.latestAcceptedShare = share;
  const { shareId, shareSeq } = share;
  if (share.status !== 'copying') effects.ack(shareId, shareSeq);
  if (cursor.abandonedSeq === shareSeq) {
    if (share.apk) effects.release(share.apk.selectionId);
    return;
  }
  if (last?.shareSeq !== shareSeq) effects.open();
  const previous = state.busy || state.pendingShare ? state.pendingShare?.apk : state.apk;
  if (previous?.selectionId && previous.selectionId !== share.apk?.selectionId) effects.release(previous.selectionId);
  if (share.status === 'copying') effects.dispatch({ type: 'share/copying', shareId, shareSeq });
  else if (share.status === 'ready' && share.apk) effects.dispatch({ type: 'share/ready', shareId, shareSeq, apk: share.apk });
  else effects.dispatch({ type: 'share/error', shareId, shareSeq, errorCode: share.errorCode ?? 'SHARE_NOT_APK', errorDetail: share.errorDetail });
}

export function acceptPick(seq: number, current: number, mounted: boolean, busy: boolean,
  apk: AdbApkInfo, release: (id: string | null) => void): boolean {
  if (mounted && seq === current && !busy) return true;
  release(apk.selectionId);
  return false;
}

export function shouldReopenForResult(previous: AdbPushState, next: AdbPushState, visible: boolean): boolean {
  return !visible && previous.busy && !next.busy && !!(next.result || next.lastResultNotice);
}

function clearReadyShare(share: AdbShareState): AdbShareState {
  return share.status === 'ready' ? { shareSeq: share.shareSeq, shareId: null, status: 'idle' } : share;
}

function selectShare(state: AdbPushState, share: AdbShareState): AdbPushState {
  return {
    ...state, share, pendingShare: null, source: 'share', apk: share.apk ?? null,
    lastResultNotice: state.result?.kind === 'success' || state.result?.kind === 'fallback'
      ? INSTALL_NOTICES[state.result.kind] : state.lastResultNotice,
    ...clearAbi(state), abiToken: state.abiToken + 1, result: null, retryJob: null,
    phase: state.connection.status === 'connected' ? 'connected' : 'disconnected',
  };
}

// ───────────────────────────── parseHostPort ─────────────────────────────

export type ParseHostPortResult = { ok: true; host: string; port: number } | { ok: false; error: string };

function validatePort(raw: string): number | null {
  if (!/^[0-9]+$/.test(raw)) return null;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1 || n > 65535) return null;
  return n;
}

function isValidIpv4(text: string): boolean {
  const parts = text.split('.');
  if (parts.length !== 4) return false;
  for (const part of parts) {
    if (!/^[0-9]{1,3}$/.test(part)) return false;
    const v = Number(part);
    if (v < 0 || v > 255) return false;
  }
  return true;
}

/**
 * 严格 IPv6：拒绝 `:::`、空格/方括号、组数不符；支持末尾 IPv4 嵌入（如 `::ffff:192.0.2.1`）。
 */
function isValidIpv6(text: string): boolean {
  if (!text.includes(':')) return false;
  if (/\s/.test(text) || text.includes('[') || text.includes(']')) return false;

  const groupOk = (g: string): boolean => /^[0-9a-fA-F]{1,4}$/.test(g);

  // 末尾 IPv4 嵌入：将点分 IPv4 归一化为两组十六进制，避免与「::」解析互相干扰。
  let normalized = text;
  const lastColon = text.lastIndexOf(':');
  const after = text.slice(lastColon + 1);
  if (after.includes('.')) {
    if (!isValidIpv4(after)) return false;
    const o = after.split('.').map((p) => Number(p));
    const g1 = ((o[0] << 8) + o[1]).toString(16);
    const g2 = ((o[2] << 8) + o[3]).toString(16);
    normalized = text.slice(0, lastColon + 1) + g1 + ':' + g2;
  }

  const doubleIdx = normalized.indexOf('::');
  if (doubleIdx !== -1 && normalized.indexOf('::', doubleIdx + 2) !== -1) return false;
  const hasDouble = doubleIdx !== -1;

  const countGroups = (segment: string): number => {
    if (segment === '') return 0;
    const parts = segment.split(':');
    if (parts.some((p) => p === '' || !groupOk(p))) return -1;
    return parts.length;
  };

  if (hasDouble) {
    const idx = normalized.indexOf('::');
    const left = normalized.slice(0, idx);
    const right = normalized.slice(idx + 2);
    const lc = countGroups(left);
    const rc = countGroups(right);
    if (lc < 0 || rc < 0) return false;
    return lc + rc <= 7;
  }
  const count = countGroups(normalized);
  return count === 8;
}

/** 主机名：总长 1..253，标签 1..63，仅字母数字连字符下划线，禁止空标签（`a..b`）与首尾点。 */
function isValidHostname(text: string): boolean {
  if (text.length === 0 || text.length > 253) return false;
  if (text.startsWith('.') || text.endsWith('.')) return false;
  if (text.includes('..')) return false;
  return text.split('.').every((label) => label.length >= 1 && label.length <= 63 && /^[A-Za-z0-9_-]+$/.test(label));
}

/** 校验主机（IPv4 / IPv6 / 主机名），返回错误文案或 null。 */
export function validateHost(host: string): string | null {
  const text = host.trim();
  if (!text) return 'IP 地址不能为空';
  if (/\s/.test(text)) return `IP 地址不能包含空格：${text}`;
  if (text.includes('[') || text.includes(']')) return `IP 地址格式不正确：${text}`;
  if (/^[0-9.]+$/.test(text)) {
    return isValidIpv4(text) ? null : `IPv4 地址不合法：${text}（每段应为 0~255）`;
  }
  if (text.includes(':')) {
    return isValidIpv6(text) ? null : `IPv6 地址不合法：${text}`;
  }
  return isValidHostname(text) ? null : `主机地址不合法：${text}`;
}

/**
 * 解析手动输入的 `IP[:端口]`。
 *
 * - 方括号形式 `[...]` **仅允许合法 IPv6**（含 `::ffff:192.0.2.1` 映射地址）；拒绝 `[bad]`、`[1.2.3.4]`；
 * - 裸 `IPv4`/主机名可带 `:端口`；裸 IPv6 按「仅主机」使用默认端口；
 * - 严格 IPv4 分段 0..255、IPv6 组数、主机名标签；
 * - 默认端口 5050，端口 1..65535。
 */
export function parseHostPort(input: string, defaultPort = 5050): ParseHostPortResult {
  const text = (input ?? '').trim();
  if (!text) return { ok: false, error: '请输入车机 IP 地址' };

  if (text.startsWith('[')) {
    const close = text.indexOf(']');
    if (close < 0) return { ok: false, error: 'IPv6 地址缺少右方括号 ]' };
    const host = text.slice(1, close).trim();
    // 方括号内仅接受合法 IPv6。
    if (!isValidIpv6(host)) return { ok: false, error: `IPv6 地址不合法：${host}` };
    const rest = text.slice(close + 1);
    if (rest === '') return { ok: true, host, port: defaultPort };
    if (!rest.startsWith(':')) return { ok: false, error: 'IPv6 地址与端口之间缺少冒号' };
    const portStr = rest.slice(1).trim();
    const port = validatePort(portStr);
    if (port === null) return { ok: false, error: `端口不合法：${portStr || '(空)'}（应为 1~65535）` };
    return { ok: true, host, port };
  }

  const firstColon = text.indexOf(':');
  const lastColon = text.lastIndexOf(':');
  if (firstColon !== -1 && firstColon === lastColon) {
    const host = text.slice(0, firstColon).trim();
    const portStr = text.slice(firstColon + 1).trim();
    const hostError = validateHost(host);
    if (hostError) {
      // 带端口时错误文案回显完整输入（host:port），避免只显示拆出的 host。
      return {
        ok: false,
        error: /^[0-9.]+$/.test(host) ? `IPv4 地址不合法：${text}（每段应为 0~255）` : hostError,
      };
    }
    const port = validatePort(portStr);
    if (port === null) return { ok: false, error: `端口不合法：${portStr || '(空)'}（应为 1~65535）` };
    return { ok: true, host, port };
  }

  const hostError = validateHost(text);
  if (hostError) return { ok: false, error: hostError };
  return { ok: true, host: text, port: defaultPort };
}

// ───────────────────────────── Reducer ─────────────────────────────

function clearAbi(state: AdbPushState): Pick<AdbPushState, 'abi' | 'abiChecking' | 'abiError' | 'abiOverride'> {
  return { abi: null, abiChecking: false, abiError: false, abiOverride: false };
}

export function adbPushReducer(state: AdbPushState, action: AdbPushAction): AdbPushState {
  switch (action.type) {
    case 'reset':
      return initialAdbPushState();

    case 'scan/start':
      return { ...state, scanning: true, phase: 'scanning', scanResults: [] };

    case 'scan/hit':
      return { ...state, scanResults: upsertDevice(state.scanResults, action.device) };

    case 'scan/result':
      return {
        ...state,
        scanning: false,
        scanResults: dedupeDevices([...state.scanResults, ...action.devices]),
        phase: state.connection.status === 'connected' ? 'connected' : 'disconnected',
      };

    case 'scan/stop':
      return {
        ...state,
        scanning: false,
        phase: state.connection.status === 'connected' ? 'connected' : 'disconnected',
      };

    case 'history/set':
      return { ...state, history: action.entries.slice() };

    case 'history/select':
    case 'target/select': {
      const host = action.host.trim();
      return {
        ...state,
        target: { host, port: action.port },
        manualInput: `${host}:${action.port}`,
        manualError: null,
        phase: state.connection.status === 'connected' ? 'connected' : 'disconnected',
      };
    }

    case 'manual/input': {
      const parsed = parseHostPort(action.text);
      return { ...state, manualInput: action.text, manualError: parsed.ok ? null : parsed.error };
    }

    case 'connect/start': {
      const host = action.host.trim();
      return {
        ...state,
        connectId: action.connectId,
        target: { host, port: action.port },
        connection: { status: 'connecting', device: null, errorCode: null, errorDetail: null },
        phase: 'connecting',
        result: null,
        abi: null,
        abiChecking: false,
        abiError: false,
        abiToken: state.abiToken + 1,
        abiOverride: false,
      };
    }

    case 'connect/waiting_auth': {
      if (action.connectId !== state.connectId || (state.connection.status !== 'connecting' && state.connection.status !== 'waiting_auth')) return state;
      return {
        ...state,
        connection: { ...state.connection, status: 'waiting_auth', errorCode: null, errorDetail: null },
        phase: 'waiting_auth',
      };
    }

    case 'connect/connected': {
      if (action.connectId !== state.connectId || (state.connection.status !== 'connecting' && state.connection.status !== 'waiting_auth')) return state;
      return {
        ...state,
        connection: { status: 'connected', device: action.device, errorCode: null, errorDetail: null },
        phase: 'connected',
        abi: null,
        abiChecking: false,
        abiError: false,
        abiToken: state.abiToken + 1,
        abiOverride: false,
      };
    }

    case 'connect/error': {
      if (action.connectId !== state.connectId || state.connection.status === 'error' || state.connection.status === 'idle') return state;
      return {
        ...state,
        connection: {
          status: 'error',
          device: null,
          errorCode: action.errorCode,
          errorDetail: action.errorDetail ?? null,
        },
        phase: 'error',
        abi: null,
        abiChecking: false,
        abiError: false,
        abiToken: state.abiToken + 1,
        abiOverride: false,
      };
    }

    case 'connect/cancel': {
      if (action.connectId <= state.connectId) return state;
      return {
        ...state,
        connectId: action.connectId,
        connection: { status: 'idle', device: null, errorCode: null, errorDetail: null },
        phase: 'disconnected',
        abi: null,
        abiChecking: false,
        abiError: false,
        abiToken: state.abiToken + 1,
        abiOverride: false,
      };
    }

    case 'source/select':
      return { ...state, source: action.source };

    case 'apps/loading':
      return { ...state, apps: { ...state.apps, status: 'loading', message: null } };

    case 'apps/ready':
      return {
        ...state,
        apps: {
          status: action.items.length > 0 ? 'ready' : 'permission_denied',
          items: action.items.slice(),
          query: state.apps.query,
          message: action.items.length > 0 ? null : '未能获取可选的应用列表',
        },
      };

    case 'apps/permission_denied':
      return {
        ...state,
        apps: {
          status: 'permission_denied',
          items: [],
          query: state.apps.query,
          message: action.message ?? '未能获取可选的应用列表，请改用「选择本地 APK」。',
        },
      };

    case 'apps/error':
      return {
        ...state,
        apps: {
          status: 'error',
          items: [],
          query: state.apps.query,
          message: action.message ?? '读取应用列表失败，请改用本地 APK。',
        },
      };

    case 'apps/query':
      return { ...state, apps: { ...state.apps, query: action.text } };

    case 'apk/selected': {
      // 推装/取消期间禁止用新选择覆盖当前包（异步选包暂存语义由 UI 锁定 + 此守卫保证）。
      if (state.busy) return state;
      return {
        ...state,
        apk: action.apk,
        share: clearReadyShare(state.share),
        abi: null,
        abiChecking: false,
        abiError: false,
        abiToken: state.abiToken + 1,
        abiOverride: false,
        source: action.apk.source,
        result: null,
        retryJob: null,
      };
    }

    case 'abi/pending': {
      if (action.token !== undefined && action.token !== state.abiToken) return state;
      return { ...state, abi: null, abiChecking: true, abiError: false, abiOverride: false };
    }

    case 'abi/set': {
      if (action.token !== undefined && action.token !== state.abiToken) return state;
      return { ...state, abi: action.abi, abiChecking: false, abiError: false, abiOverride: false };
    }

    case 'abi/clear': {
      if (action.token !== undefined && action.token !== state.abiToken) return state;
      return { ...state, ...clearAbi(state) };
    }

    case 'abi/error': {
      if (action.token !== undefined && action.token !== state.abiToken) return state;
      return { ...state, abi: null, abiChecking: false, abiError: true, abiOverride: false };
    }

    case 'abi/retry':
      // 递增 token 以驱动 effect 重新预检。
      return { ...state, abi: null, abiChecking: false, abiError: false, abiOverride: false, abiToken: state.abiToken + 1 };

    case 'abi/accept_anyway':
      return { ...state, abiOverride: true };

    case 'abi/change_package':
      return {
        ...state,
        share: clearReadyShare(state.share),
        apk: null,
        ...clearAbi(state),
        abiToken: state.abiToken + 1,
        result: null,
        retryJob: null,
      };

    case 'share/copying':
    case 'share/ready':
    case 'share/error': {
      const incoming: AdbShareState = {
        shareId: action.shareId, shareSeq: action.shareSeq,
        status: action.type === 'share/ready' ? 'ready' : action.type === 'share/error' ? 'error' : 'copying',
        apk: action.type === 'share/ready' ? action.apk : null,
        errorCode: action.type === 'share/error' ? action.errorCode : null,
        errorDetail: action.type === 'share/error' ? action.errorDetail ?? null : null,
      };
      if (!acceptsShare(state.pendingShare ?? state.share, incoming)) return state;
      if (state.busy || state.pendingShare) return { ...state, pendingShare: incoming };
      return selectShare(state, incoming);
    }

    case 'share/switch':
      return !state.busy && state.pendingShare ? selectShare(state, state.pendingShare) : state;

    case 'selection/abandon':
      if (state.busy) return state;
      return {
        ...state, apk: null, pendingShare: null, retryJob: null, result: null, progress: null,
        share: { shareSeq: state.pendingShare?.shareSeq ?? state.share.shareSeq, shareId: null, status: 'idle' },
        apps: initialAdbPushState().apps,
        ...clearAbi(state), abiToken: state.abiToken + 1,
      };

    case 'notice/dismiss':
      return { ...state, lastResultNotice: null };

    case 'push/start': {
      if (state.busy || state.apk === null) return state;
      const job: AdbActiveJob = {
        jobId: action.jobId,
        selectionId: state.apk.selectionId,
        target: state.target,
        apk: state.apk,
      };
      return {
        ...state,
        busy: true,
        cancelling: false,
        activeJob: job,
        lastResultNotice: null,
        retryJob: null,
        result: null,
        phase: 'pushing',
        progress: { stage: 'pushing', done: 0, total: 0, percent: 0, message: null },
      };
    }

    case 'push/progress': {
      // 只认当前未终结任务的进度；终态（activeJob=null）后一律丢弃，绝不重新置 busy。
      if (state.activeJob === null || state.progress?.stage === 'cleaning') return state;
      if (action.jobId !== state.activeJob.jobId) return state;

      if (action.stage === 'cancelling') {
        return {
          ...state,
          busy: true,
          cancelling: true,
          phase: 'cancelling',
          progress: state.progress ? { ...state.progress, stage: 'cancelling', message: action.message ?? '正在取消…' } : state.progress,
        };
      }

      const prev = state.progress;
      // 取消中只允许 cleaning 阶段更新文案/进度，仍保持 busy。
      if (state.cancelling && action.stage !== 'cleaning') return state;
      const done = action.done ?? prev?.done ?? 0;
      const total = action.total ?? prev?.total ?? 0;
      const percent = computePercent(done, total, prev?.percent ?? 0);
      const phase: AdbPushPhase =
        action.stage === 'installing'
          ? 'installing'
          : action.stage === 'fallback_launched'
            ? 'fallback_launched'
            : action.stage === 'cleaning'
              ? 'cleaning'
              : 'pushing';
      return {
        ...state,
        phase,
        busy: true,
        progress: { stage: action.stage, done, total, percent, message: action.stage === 'cleaning' ? '正在清理临时文件…' : action.message ?? prev?.message ?? null },
      };
    }

    case 'push/cancelling': {
      if (state.activeJob === null || state.progress?.stage === 'cleaning') return state;
      if (action.jobId !== state.activeJob.jobId) return state;
      return {
        ...state,
        busy: true,
        cancelling: true,
        phase: 'cancelling',
        progress: state.progress ? { ...state.progress, message: '正在取消…' } : state.progress,
      };
    }

    case 'push/success':
    case 'push/fallback': {
      if (!state.activeJob || action.jobId !== state.activeJob.jobId) return state;
      const finished: AdbPushState = {
        ...state, busy: false, cancelling: false, activeJob: null, retryJob: null, progress: null,
        apk: null, ...clearAbi(state), abiToken: state.abiToken + 1,
        share: { shareSeq: state.share.shareSeq, shareId: null, status: 'idle' },
        phase: action.type === 'push/success' ? 'success' : 'fallback_launched',
        result: action.type === 'push/success'
          ? { kind: 'success', rawOutput: action.rawOutput ?? null }
          : { kind: 'fallback', remotePath: action.remotePath ?? null },
      };
      return state.pendingShare ? selectShare(finished, state.pendingShare) : finished;
    }

    case 'push/cancelled': {
      if (state.activeJob === null) return state;
      if (action.jobId !== state.activeJob.jobId) return state;
      const job = state.activeJob;
      return {
        ...state,
        busy: false,
        cancelling: false,
        activeJob: null,
        retryJob: { selectionId: job.selectionId, target: job.target, apk: job.apk },
        phase: 'cancelled',
        progress: null,
        result: { kind: 'cancelled' },
      };
    }

    case 'push/error': {
      if (state.activeJob === null) return state;
      if (action.jobId !== state.activeJob.jobId) return state;
      const job = state.activeJob;
      return {
        ...state,
        busy: false,
        cancelling: false,
        activeJob: null,
        retryJob: { selectionId: job.selectionId, target: job.target, apk: job.apk },
        phase: 'error',
        progress: null,
        result: { kind: 'error', errorCode: action.errorCode, errorDetail: action.errorDetail ?? null },
      };
    }

    case 'retry': {
      if (state.busy) return state;
      const connected = state.connection.status === 'connected';
      return {
        ...state,
        phase: connected ? 'connected' : 'disconnected',
        result: null,
        progress: null,
        busy: false,
        cancelling: false,
        abiOverride: false,
        connection: connected
          ? state.connection
          : { status: 'idle', device: null, errorCode: null, errorDetail: null },
      };
    }

    default:
      return state;
  }
}

/** 与 `adbPushReducer` 等价的别名（贴合接口名 `AdbPushReducer`）。 */
export const AdbPushReducer = adbPushReducer;

// ───────────────────────────── 错误码 → 大白话 ─────────────────────────────

const ERROR_MESSAGES: Record<string, string> = {
  CONNECT_REFUSED: '车机拒绝了连接：请确认车机已开启「无线调试 / ADB 调试」，且手机与车机在同一网络。',
  CONNECT_TIMEOUT: '连接车机超时：请检查 IP 与端口是否正确，并确认与车机在同一局域网。',
  AUTH_REJECTED: '车机拒绝了授权：请在车机大屏上重新允许本手机的调试请求。',
  AUTH_TIMEOUT: '等待车机授权超时：请在车机大屏点击「始终允许」。',
  CANCELLED: '操作已取消。',
  NETWORK_LOST: '与车机的连接中断：请确认车机仍在线并重试。',
  INCOMPATIBLE_ABIS: '应用架构与车机不兼容：请换一个适配车机架构的安装包。',
  VERSION_DOWNGRADE: '安装包版本低于车机已安装版本，车机系统拒绝降级安装。',
  UPDATE_INCOMPATIBLE: '安装包与车机已安装版本签名或信息不一致，无法覆盖安装。',
  INSUFFICIENT_STORAGE: '车机存储空间不足，请清理车机空间后重试。',
  INVALID_APK: '安装包无效或无法读取，请更换文件后重试。',
  OLDER_SDK: '应用要求的车机系统版本更高，当前车机无法安装。',
  PM_RESTRICTED: '车机系统限制了安装行为（可能禁止来自外部来源的安装）。',
  NO_DEVICE: '尚未连接车机，请先选择并连接车机。',
  NOT_CONNECTED: '车机连接已断开，请重新连接后重试。',
  SCAN_FAILED: '局域网扫描失败，请改用手动输入 IP。',
  SHARE_NOT_APK: '分享的文件不是有效的 APK 安装包。',
  SHARE_COPY_FAILED: '读取分享的安装包失败，请重新分享一次。',
  INSTALL_IN_PROGRESS: '已有推送任务正在进行，请稍候。',
  DEVICE_NOT_FOUND: '未找到目标车机，请重新扫描或手动输入 IP。',
  PATH_INVALID: '安装包路径无效或未被授权。',
  HISTORY_SAVE_FAILED: '保存常用车机失败，请重试。',
  HISTORY_READ_FAILED: '读取常用车机失败，请重试。',
  APPS_PERMISSION_DENIED: '无法读取已安装应用列表，请改用「选择本地 APK」。',
  EMPTY_APK: '安装包内容为空，请更换文件。',
  E_SCAN_BUSY: '扫描已在进行中，请稍候或先停止扫描。',
  E_PICK_BUSY: '上一次选择文件尚未结束，请稍候。',
  E_PICK_FAILED: '无法打开文件选择器，请重试。',
  E_NO_ACTIVITY: '当前没有可用的界面，请稍后重试。',
  E_INVALIDATED: '页面已关闭，请重新打开后重试。',
  UNKNOWN: '操作失败，请重试。',
};

/**
 * 全错误码 / 底层异常 → 大白话中文。
 *
 * 主文案绝不拼接原始英文异常或堆栈；`detail` 仅用于识别常见底层错误（如
 * `INSTALL_FAILED_NO_MATCHING_ABIS`、`Permission Denial`），原始 detail 由 UI 折叠展示。
 */
export function translateAdbError(code: string, detail?: string | null): string {
  const normalizedCode = (code ?? '').trim();
  const detailText = detail ?? '';
  const probe = `${normalizedCode}\n${detailText}`.toLowerCase();
  const known = ERROR_MESSAGES[normalizedCode];
  const isUnknown = normalizedCode === '' || normalizedCode === 'UNKNOWN' || !known;

  // 分享/本地读取阶段的权限异常才映射成「读取分享文件权限」；已装应用/安装阶段的
  // PM_RESTRICTED 等已知码必须保持原中文，不能被通用英文子串覆盖。
  const shareLocalCodes = new Set([
    'SHARE_COPY_FAILED',
    'SHARE_NOT_APK',
    'E_PICK_FAILED',
    'INVALID_APK',
    'UNKNOWN',
    '',
  ]);
  const shareContext = shareLocalCodes.has(normalizedCode);
  const permissionMatch =
    probe.includes('permission denial') ||
    probe.includes('securityexception') ||
    probe.includes('permission denied');
  const permissionExcluded =
    probe.includes('starting intent') ||
    probe.includes('pm install') ||
    probe.includes('install_packages');
  if (shareContext && permissionMatch && !permissionExcluded) {
    return '没有读取该分享文件的权限，请从文件管理器重新分享或使用「选择本地 APK」。';
  }

  // 安装取消仅限安装阶段错误码或 UNKNOWN，且排除网络连接 abort。
  const installRelated =
    isUnknown ||
    normalizedCode.startsWith('INSTALL_') ||
    new Set([
      'INVALID_APK',
      'INCOMPATIBLE_ABIS',
      'VERSION_DOWNGRADE',
      'UPDATE_INCOMPATIBLE',
      'INSUFFICIENT_STORAGE',
      'OLDER_SDK',
      'PM_RESTRICTED',
      'EMPTY_APK',
      'PATH_INVALID',
      'INSTALL_IN_PROGRESS',
    ]).has(normalizedCode);
  const installCancelled =
    probe.includes('canceled_by_user') ||
    probe.includes('cancelled_by_user') ||
    probe.includes('install_failed_aborted') ||
    /\baborted\b/.test(probe);
  const connectionAborted =
    /connection\s+abort/.test(probe) ||
    probe.includes('software caused connection abort') ||
    probe.includes('connection reset') ||
    probe.includes('broken pipe');
  if (installRelated && installCancelled && !connectionAborted) {
    return '车机端已取消本次安装，请重新发起推装。';
  }

  // 已知错误码优先精确映射，拦住后续所有通用英文子串。
  if (known && normalizedCode !== 'UNKNOWN') return known;

  // 以下仅用于 UNKNOWN / 原始底层异常文本（如 INSTALL_FAILED_NO_MATCHING_ABIS）。
  if (
    probe.includes('no_matching_abis') ||
    probe.includes('cpu_abi_incompatible') ||
    probe.includes('incompatible with this device')
  ) {
    return '安装包架构与车机不兼容，请更换支持车机架构的安装包。';
  }
  if (
    probe.includes('insufficient_storage') ||
    probe.includes('no space left on device') ||
    probe.includes('insufficient storage')
  ) {
    return '车机存储空间不足，请清理车机空间后重试。';
  }
  if (probe.includes('version_downgrade') || probe.includes('version downgrade')) {
    return '安装包版本低于车机已安装版本，车机系统拒绝降级安装。';
  }
  if (probe.includes('update_incompatible') || probe.includes('update incompatible')) {
    return '安装包与车机已安装应用签名不一致，无法覆盖安装。请卸载旧版本或换用同签名安装包。';
  }
  if (
    probe.includes('install_parse_failed') ||
    probe.includes('parse_failed') ||
    probe.includes('invalid_apk')
  ) {
    return '安装包解析失败或已损坏，请重新获取完整安装包后重试。';
  }
  if (
    probe.includes('older_sdk') ||
    probe.includes('requires newer sdk') ||
    probe.includes('requires api level')
  ) {
    return '应用要求的车机系统版本更高，当前车机无法安装。';
  }
  if (probe.includes('user_restricted')) {
    return '车机系统限制了安装行为（可能禁止来自外部来源的安装）。';
  }
  if (known) return known;
  if (/^[A-Z0-9_]+$/.test(normalizedCode) && normalizedCode.length <= 40) {
    return `操作失败（错误码 ${normalizedCode}），请重试。`;
  }
  return '操作失败，请重试。';
}
