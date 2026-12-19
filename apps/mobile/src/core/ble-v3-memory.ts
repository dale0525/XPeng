/**
 * 三代蓝牙数字钥匙（V3）材料内存态 + 4 处擦除（Issue #22 · WP-B / R3）。
 *
 * 安全红线：
 * - 三代 `authData` 一次性凭证与 `keyId` / `macAddress` **只驻内存**（模块级 Map），
 *   绝不写 SharedPreferences / 文件 / 日志；
 * - 消费即出队（按 `sortId` 最小优先，FIFO），取走即删除——发过写帧的凭证绝不归还，
 *   防重放（对齐二代 `ble-v2-material.ts` 的 take/release 红线）；
 * - 4 处擦除挂载点（登出 / 清空日志快照 / 切车或无车 / 三代实验开关 OFF）统一调用
 *   `resetV3Materials()`：`V3Session.close()`（协议层已对密钥缓冲 `fill(0)`）+
 *   材料队列 reset() + 原生 `clearBleDiag()`。
 *
 * 本文件不 import `./native`（惰性 require，Node 单测可直接加载并注入替身）。
 */

export interface V3AuthDataEntryInput {
  sortId: number;
  authData: string;
}

export interface V3MaterialInput {
  keyId?: string;
  keyIdList?: string[];
  macAddress?: string;
  authDataList?: V3AuthDataEntryInput[];
}

/** 4 处擦除挂载原因（固定短标签，仅用于日志/测试；不含材料）。 */
export const V3_ERASE_REASONS = [
  'logout',
  'clear_health_snapshots',
  'set_active_vehicle_null',
  'exp_v3_off',
] as const;

interface V3MaterialBucket {
  keyId?: string;
  keyIdList: string[];
  macAddress?: string;
  tokens: Array<{ sortId: number; authData: string }>;
}

const buckets = new Map<string, V3MaterialBucket>();
let activeSession: { close(): void } | null = null;
const resetListeners = new Set<() => void>();
let resetCount = 0;

export interface V3MemoryNativeDeps {
  clearBleDiag?: () => Promise<void> | void;
}

/**
 * 只读擦除代次：每次 `resetV3Materials()` 自增（复用内部 `resetCount`）。
 *
 * 云端探测/建连入口在发起前捕获该值，在真正落盘材料或发起 BLE 建连前复核；一旦发现
 * 代次变化（关开关/登出/切车/清日志触发了擦除），立即中止，杜绝迟到响应复活凭证或继续建连。
 */
export function v3ResetGeneration(): number {
  return resetCount;
}

let depsOverride: V3MemoryNativeDeps | null = null;

/** 测试专用：注入原生 `clearBleDiag` 替身（传 null 复原）。 */
export function __setV3MemoryDepsForTest(deps: V3MemoryNativeDeps | null): void {
  depsOverride = deps;
}

/** 测试专用：清空模块级内存态（不触发 clearBleDiag 与 reset 监听器；保留已注册监听器）。 */
export function __resetV3MemoryForTest(): void {
  buckets.clear();
  activeSession = null;
  resetCount = 0;
  depsOverride = null;
}

function normalizeVin(vin: unknown): string {
  return typeof vin === 'string' ? vin.trim() : '';
}

function bucketFor(vin: string): V3MaterialBucket {
  let bucket = buckets.get(vin);
  if (!bucket) {
    bucket = { keyIdList: [], tokens: [] };
    buckets.set(vin, bucket);
  }
  return bucket;
}

/**
 * 写入（覆盖式）某车的 V3 内存材料。
 *
 * 只接受非空字符串 / 有限数字；`authDataList` 按 `sortId` 升序保存。任何字段不合法
 * 直接忽略该字段，绝不把非法值带进内存。
 */
export function putV3Materials(vin: string, input: V3MaterialInput): void {
  const id = normalizeVin(vin);
  if (!id || !input || typeof input !== 'object') return;
  const bucket = bucketFor(id);
  if (typeof input.keyId === 'string' && input.keyId.trim()) bucket.keyId = input.keyId.trim();
  if (Array.isArray(input.keyIdList)) {
    bucket.keyIdList = input.keyIdList.filter(
      (item): item is string => typeof item === 'string' && item.trim().length > 0,
    );
    if (!bucket.keyId && bucket.keyIdList.length > 0) bucket.keyId = bucket.keyIdList[0];
  }
  if (typeof input.macAddress === 'string' && input.macAddress.trim()) {
    bucket.macAddress = input.macAddress.trim();
  }
  if (Array.isArray(input.authDataList)) {
    const tokens = input.authDataList
      .filter(
        (entry): entry is V3AuthDataEntryInput =>
          !!entry &&
          typeof entry === 'object' &&
          typeof entry.authData === 'string' &&
          entry.authData.length > 0 &&
          typeof entry.sortId === 'number' &&
          Number.isFinite(entry.sortId),
      )
      .map((entry) => ({ sortId: entry.sortId, authData: entry.authData }))
      .sort((a, b) => a.sortId - b.sortId);
    if (tokens.length > 0) bucket.tokens = tokens;
  }
}

/** 只读：某车已知的 V3 keyId（仅内存；返回 undefined 表示未知）。 */
export function peekV3KeyId(vin: string): string | undefined {
  const id = normalizeVin(vin);
  return id ? buckets.get(id)?.keyId : undefined;
}

/** 只读：某车云端探测到的 BLE 地址（仅内存，用于 V3 建连目标）。 */
export function peekV3Mac(vin: string): string | undefined {
  const id = normalizeVin(vin);
  return id ? buckets.get(id)?.macAddress : undefined;
}

/** 只读：是否还有可消费的一次性凭证。 */
export function hasV3AuthData(vin: string): boolean {
  const id = normalizeVin(vin);
  const bucket = id ? buckets.get(id) : undefined;
  return !!bucket && bucket.tokens.length > 0;
}

/**
 * 消费一条一次性凭证（按 `sortId` 最小优先，取走即从内存队列删除）。
 *
 * 返回 `authData` 原始 hex（调用方直接交给 `V3Session.authenticate`，用完即弃）；
 * 队列空或车不存在返回 null。
 */
export function takeV3AuthData(vin: string): { sortId: number; authData: string } | null {
  const id = normalizeVin(vin);
  if (!id) return null;
  const bucket = buckets.get(id);
  if (!bucket || bucket.tokens.length === 0) return null;
  const first = bucket.tokens.shift();
  if (!first) return null;
  return { sortId: first.sortId, authData: first.authData };
}

/** 登记当前进行中的 V3 会话（擦除时先 `close()` 零填充）；传 null 清除登记。 */
export function registerV3Session(session: { close(): void } | null): void {
  if (activeSession && activeSession !== session) {
    try {
      activeSession.close();
    } catch {
      // 旧会话关闭失败静默：不阻断新会话登记。
    }
  }
  activeSession = session;
}

/** 注册擦除监听器（例如探测节流缓存清理）；返回取消函数。 */
export function addV3ResetListener(listener: () => void): () => void {
  resetListeners.add(listener);
  return () => {
    resetListeners.delete(listener);
  };
}

function callNativeClearBleDiag(): void {
  try {
    let fn: (() => Promise<void> | void) | undefined;
    if (depsOverride && typeof depsOverride.clearBleDiag === 'function') {
      fn = depsOverride.clearBleDiag;
    } else if (typeof require === 'function') {
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const mod = require('./native') as { clearBleDiag?: () => Promise<void> } | undefined;
      if (mod && typeof mod.clearBleDiag === 'function') fn = mod.clearBleDiag;
    }
    if (!fn) return;
    const result = fn();
    if (result && typeof (result as Promise<void>).catch === 'function') {
      (result as Promise<void>).catch(() => {});
    }
  } catch {
    // 原生未注册/调用失败静默：不影响擦除本身。
  }
}

/**
 * 彻底擦除内存中的三代材料（4 处挂载点唯一入口）：
 * 1) 进行中的 `V3Session.close()`（协议层 `#cleanupResources()` 已对 authKey/keyId/
 *    indicator/message/sessionKey/hmacKey 全部 `fill(0)`）；
 * 2) 清空材料 Map（token 队列 reset + keyId + macAddress）；
 * 3) 通知节流等监听器复位；
 * 4) 调原生 `clearBleDiag()` 清空 BLE 明细环。
 *
 * 幂等、同步返回；任何内部异常都不外抛（登出/清空流程不能被擦除失败阻断）。
 */
export function resetV3Materials(reason: string = 'manual'): void {
  void reason;
  const session = activeSession;
  activeSession = null;
  if (session) {
    try {
      session.close();
    } catch {
      // 会话关闭失败静默：继续清空材料。
    }
  }
  buckets.clear();
  resetCount += 1;
  for (const listener of [...resetListeners]) {
    try {
      listener();
    } catch {
      // 监听器异常静默。
    }
  }
  callNativeClearBleDiag();
}

/** 只读统计（无材料明文，供单测/诊断断言）。 */
export function v3MemoryStats(): {
  buckets: number;
  tokens: number;
  hasSession: boolean;
  resets: number;
} {
  let tokens = 0;
  for (const bucket of buckets.values()) tokens += bucket.tokens.length;
  return {
    buckets: buckets.size,
    tokens,
    hasSession: activeSession !== null,
    resets: resetCount,
  };
}
