/**
 * 车型体检快照的 RN 侧存储与采集接线（Issue #20 · Spec §3.2 / §3.3 / §4.7）。
 *
 * 依赖：`./diag`（行观察者 + 出口脱敏）、`./health-snapshot`（纯逻辑）、
 * `./key-meta-probe`（只读白名单探测）、`./storage-keys`（键名）；原生门面 `./native`
 * 采用与 `diag.ts` 相同的**惰性 require**（Node 单测里拿不到就静默降级），因此本文件
 * 不 import `./ble`，可被 `node --test` 直接加载并注入存储/时钟。
 *
 * 所有存储/解析/网络失败一律静默（内存态继续工作，报告仍可从内存拼装）；落盘按 500ms
 * 去抖合并；桶键 `diag.health.<8hex>`（安装级盐 + VIN 小写哈希），键与 JSON 均不含明文 VIN。
 *
 * 并发模型（第 4 轮定案）：**单一串行操作队列**。所有会跨 await 的公共异步 API
 * （初始化、切车、捕获原生环、白名单探测、落盘、清空、状态提示、报告构建、调试接缝）
 * 都经 `runExclusive` 排进同一条 promise 链执行，任意两个操作之间不存在 await 交错。
 * 因此清空成为队列里的一次原子操作——它之前排队的操作全部落定、之后排队的操作全部在
 * 清空完成后再执行，天然没有「删盘窗口被新写入穿透」「旧盐/旧桶/旧索引复活」「死锁」的
 * 空间。同步的诊断行观察者只做内存合并（不跨 await），并在没有活跃桶时把行缓存到
 * `pendingActive`、把桶解析排进队列，从而不与清空交错。
 *
 * 公共 API 内部的实现一律走 `*Inner`/`*Inner` 形式（不再排队），避免在队列任务里再次
 * 调用队列包装函数造成自等死锁。
 */
import { redactor, setDiagLineObserver } from './diag.ts';
import {
  HEALTH_BUCKET_MAX,
  HEALTH_CLOUD_TRACE_MAX_LINES,
  HEALTH_REPORT_MAX_CHARS,
  HEALTH_SNAPSHOT_VERSION,
  HEALTH_TRACE_LINE_MAX_CHARS,
  HEALTH_TRACE_MAX_LINES,
  appendTraceLine,
  compactDiagLineForSnapshot,
  isCloudTracePriorityLine,
  normalizeRangingSummary,
  normalizeV3CloudKeySurvey,
  normalizeV3LinkSurvey,
  parseHealthSnapshot,
  renderHealthReport,
  serializeHealthSnapshot,
  shouldProbeKeyMeta,
  type HealthSnapshot,
  type KeyMetaSnapshot,
} from './health-snapshot.ts';
import { probeKeyMeta } from './key-meta-probe.ts';
import { StorageKey, healthSnapshotKey } from './storage-keys.ts';
import { shortHash } from '@xpeng/protocol/src/diagnostic-log.ts';
import { bleKeyConfigOf, bleTier } from '@xpeng/protocol/src/vehicle-capability.ts';
import type {
  RangingSummary,
  V3CloudKeySurvey,
  V3LinkSurvey,
} from '@xpeng/protocol/src/health-ranging-types.ts';

/** 90 天未更新的桶在初始化时清理。 */
const HEALTH_BUCKET_RETENTION_MS = 90 * 24 * 3600_000;
/** 落盘去抖窗口（ms）。 */
const FLUSH_DEBOUNCE_MS = 500;
/** 原生 BLE 明细环单次拉取上限。 */
const NATIVE_BLE_TRACE_LIMIT = 24;
/** 等待盐生成前缓冲的诊断行上限（防极端情况下无限增长）。 */
const PENDING_LINE_MAX = 200;

export type HealthHintState = 'none' | 'cloudOnly' | 'cloudAndBle' | 'unsupported';

export interface HealthReportBuildInput {
  vin: string;
  typeCode: string;
  modelName: string;
  appVersion: string;
  appVersionCode?: number | string;
}

interface BucketIndexEntry {
  bucket: string;
  updatedAt: number;
}

export interface NativeBleDiagBatch {
  seq: number;
  lines: string[];
}

/** 可注入的运行时依赖（Node 单测注入；生产从 `./native` 惰性取）。 */
export interface HealthSnapshotStoreDeps {
  storageGet(key: string): Promise<string | null>;
  storageSet(key: string, value: string): Promise<void>;
  storageRemove(key: string): Promise<void>;
  recentBleDiag(): Promise<string[]>;
  recentBleDiagSince?(seq: number): Promise<NativeBleDiagBatch>;
  clearBleDiag?(): Promise<void>;
  now(): number;
}

interface NativeHealthBridge {
  native?: {
    storageGet?(key: string): Promise<string | null>;
    storageSet?(key: string, value: string): Promise<void>;
    storageRemove?(key: string): Promise<void>;
  };
  recentBleDiag?(): Promise<string[]>;
  recentBleDiagSince?(seq: number): Promise<NativeBleDiagBatch>;
  /** 原生宿主是否真正支持增量接口；旧宿主为 false 时走 legacy 全量去重路径。 */
  supportsRecentBleDiagSince?: boolean;
  clearBleDiag?(): Promise<void>;
}

interface ResolvedDeps {
  storageGet(key: string): Promise<string | null>;
  storageSet(key: string, value: string): Promise<void>;
  storageRemove(key: string): Promise<void>;
  recentBleDiag(): Promise<string[]>;
  recentBleDiagSince: ((seq: number) => Promise<NativeBleDiagBatch>) | null;
  clearBleDiag(): Promise<void>;
  now(): number;
}

let nativeBridgeCache: NativeHealthBridge | null | undefined;

/** 惰性取 `./native`：Node 单测环境拿不到（或 require 未定义）时返回 null。 */
function loadNativeBridge(): NativeHealthBridge | null {
  if (nativeBridgeCache !== undefined) return nativeBridgeCache;
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const mod = require('./native') as NativeHealthBridge | undefined;
    nativeBridgeCache = mod ?? null;
  } catch {
    nativeBridgeCache = null;
  }
  return nativeBridgeCache;
}

let depsOverride: Partial<HealthSnapshotStoreDeps> | null = null;

function runtime(): ResolvedDeps {
  const override = depsOverride;
  const bridge = override ? null : loadNativeBridge();
  const nativeStorage = bridge?.native;
  const nativeGet = nativeStorage?.storageGet ? nativeStorage.storageGet.bind(nativeStorage) : null;
  const nativeSet = nativeStorage?.storageSet ? nativeStorage.storageSet.bind(nativeStorage) : null;
  const nativeRemove = nativeStorage?.storageRemove
    ? nativeStorage.storageRemove.bind(nativeStorage)
    : null;
  const nativeRecent =
    bridge && typeof bridge.recentBleDiag === 'function' ? bridge.recentBleDiag.bind(bridge) : null;
  const nativeRecentSince =
    bridge &&
    bridge.supportsRecentBleDiagSince === true &&
    typeof bridge.recentBleDiagSince === 'function'
      ? bridge.recentBleDiagSince.bind(bridge)
      : null;
  const nativeClearBleDiag =
    bridge && typeof bridge.clearBleDiag === 'function'
      ? bridge.clearBleDiag.bind(bridge)
      : null;
  return {
    storageGet: override?.storageGet ?? (nativeGet ? (key) => nativeGet(key) : async () => null),
    storageSet:
      override?.storageSet ?? (nativeSet ? (key, value) => nativeSet(key, value) : async () => {}),
    storageRemove:
      override?.storageRemove ?? (nativeRemove ? (key) => nativeRemove(key) : async () => {}),
    recentBleDiag: override?.recentBleDiag ?? (nativeRecent ? () => nativeRecent() : async () => []),
    recentBleDiagSince:
      override?.recentBleDiagSince ??
      (nativeRecentSince ? (seq) => nativeRecentSince(seq) : null),
    clearBleDiag:
      override?.clearBleDiag ?? (nativeClearBleDiag ? () => nativeClearBleDiag() : async () => {}),
    now: override?.now ?? (() => Date.now()),
  };
}

function now(): number {
  return runtime().now();
}

async function safeGet(key: string): Promise<string | null> {
  try {
    const value = await runtime().storageGet(key);
    return typeof value === 'string' ? value : null;
  } catch {
    return null;
  }
}

async function safeSet(key: string, value: string): Promise<boolean> {
  try {
    await runtime().storageSet(key, value);
    return true;
  } catch {
    return false;
  }
}

async function safeRemove(key: string): Promise<void> {
  try {
    await runtime().storageRemove(key);
  } catch {
    // 删除失败静默：不影响业务与后续清理。
  }
}

function filterLines(lines: unknown): string[] {
  if (!Array.isArray(lines)) return [];
  return lines.filter((line): line is string => typeof line === 'string');
}

// ---- 单一串行操作队列 -----------------------------------------------------------------

/**
 * 全部跨 await 的公共异步 API 都经这条 promise 链串行执行。任一任务返回/抛错后队列继续；
 * 任务本身不得再调用经队列包装的同名公共函数（内部实现用 `*Inner`），否则自等死锁。
 */
let opQueue: Promise<unknown> = Promise.resolve();

function runExclusive<T>(fn: () => T | Promise<T>): Promise<T> {
  const run = opQueue.then(() => fn());
  opQueue = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

// ---- 模块级状态（全部由队列串行访问）--------------------------------------------------

const buckets = new Map<string, HealthSnapshot>();
const loadedBuckets = new Set<string>();
const dirtyBuckets = new Set<string>();
/** 每桶单调脏版本：flush 写盘期间若有新脏数据，不得抹掉脏标记。 */
const dirtyVersions = new Map<string, number>();
let dirtyVersionCounter = 0;

let salt: string | null = null;
let indexCache: BucketIndexEntry[] | null = null;

let activeVin: string | null = null;
/** 单调切车代次：封死 A→B→A 极快切车下旧 capture 任务按 activeVin 校验误放行。 */
let activeVehicleEpoch = 0;
let activeBucket: string | null = null;
const pendingActive: string[] = [];
/**
 * 尚无活跃车（`activeVin === null`）时到达的诊断行。
 *
 * 这些行不能直接丢：App 启动首窗口（车辆尚未绑定）上层就可能先落体检行、随后才
 * `setActiveVehicle`，而「每 vin 只写一次」的去重标记是上层在本行**发现时**就置位的——
 * 直接丢等于永久丢行。绑定活跃车时整段回放到新车的桶。
 *
 * 只在「启动首窗口」收行（`acceptUnboundLines` 初值 true）；任何一次登出
 * （`setActiveVehicle(null)`）都会清空缓冲并关门，登出后到达的旧账号行直接丢弃，
 * 绝不复用到下一个账号/下一辆车。
 */
const pendingUnbound: string[] = [];
/**
 * 是否还接受「无活跃车」时的诊断行入 `pendingUnbound`。
 *
 * 初值 true：App 启动到首次 `setActiveVehicle(vin)` 之间需要缓冲（不静默丢行）。
 * `setActiveVehicle(null)` 置 false 并清缓冲（登出即作废），`setActiveVehicle(vin)` 也置 false
 * （已绑车，行直接归车桶）；此后只有同一次 App 启动的首窗口可能为 true。
 */
let acceptUnboundLines = true;

/** 原生 BLE 环全局游标（环只有一份，保证同一原生明细只入快照一次）。 */
let nativeBleDiagCursor = 0;
/** 旧版全量接口（无 recentBleDiagSince）的重叠去重快照。 */
let legacyNativeSnapshot: string[] = [];

let flushTimer: ReturnType<typeof setTimeout> | null = null;
let initScheduled = false;
/** 是否有「解析活跃桶」任务已在队列里（合并诊断行触发的重复入队）。 */
let activeResolveScheduled = false;

function emptySnapshot(bucket: string): HealthSnapshot {
  return {
    v: HEALTH_SNAPSHOT_VERSION,
    bucket,
    updatedAt: 0,
    typeCode: '',
    cloud: {},
    ble: { trace: [] },
    cloudTrace: [],
  };
}

function ensureSnapshot(bucket: string): HealthSnapshot {
  const existing = buckets.get(bucket);
  if (existing) return existing;
  const created = emptySnapshot(bucket);
  buckets.set(bucket, created);
  return created;
}

function generateSalt(): string {
  let out = '';
  while (out.length < 32) {
    out += Math.floor(Math.random() * 0x100000000).toString(16).padStart(8, '0');
  }
  return out.slice(0, 32);
}

/** 读/建安装级稳定盐（32 位 hex，落 `diag.health.salt`；永不出现在报告/日志）。仅队列内调用。 */
async function ensureSaltInner(): Promise<string> {
  if (salt) return salt;
  const stored = await safeGet(StorageKey.healthSnapshotSalt);
  const trimmed = typeof stored === 'string' ? stored.trim() : '';
  if (/^[0-9a-f]{16,}$/i.test(trimmed)) {
    salt = trimmed;
    return trimmed;
  }
  const generated = generateSalt();
  salt = generated;
  await safeSet(StorageKey.healthSnapshotSalt, generated);
  return generated;
}

/** 读桶索引（内存缓存优先）。仅队列内调用。 */
async function loadIndexInner(): Promise<BucketIndexEntry[]> {
  if (indexCache) return indexCache;
  const raw = await safeGet(StorageKey.healthSnapshotIndex);
  const entries: BucketIndexEntry[] = [];
  if (raw) {
    try {
      const parsed: unknown = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        for (const item of parsed) {
          if (item === null || typeof item !== 'object') continue;
          const bucket = (item as { bucket?: unknown }).bucket;
          const updatedAt = (item as { updatedAt?: unknown }).updatedAt;
          if (typeof bucket !== 'string' || !bucket) continue;
          if (typeof updatedAt !== 'number' || !Number.isFinite(updatedAt)) continue;
          entries.push({ bucket, updatedAt });
        }
      }
    } catch {
      // 坏 JSON 当空索引。
    }
  }
  indexCache = entries;
  return entries;
}

/** 把桶从盘上灌进内存（脏桶优先，不覆盖内存里已有的新数据）。仅队列内调用。 */
async function hydrateBucketInner(bucket: string): Promise<void> {
  if (loadedBuckets.has(bucket)) return;
  if (!dirtyBuckets.has(bucket)) {
    const raw = await safeGet(healthSnapshotKey(bucket));
    const parsed = parseHealthSnapshot(raw);
    if (parsed && parsed.bucket === bucket && !dirtyBuckets.has(bucket) && !buckets.has(bucket)) {
      buckets.set(bucket, parsed);
    }
  }
  loadedBuckets.add(bucket);
}

/** 初始化时清理：90 天过期桶 + LRU ≤8 桶。仅队列内调用。 */
async function cleanupBucketsInner(): Promise<void> {
  const entries = await loadIndexInner();
  const nowMs = now();
  const kept: BucketIndexEntry[] = [];
  for (const entry of entries) {
    if (nowMs - entry.updatedAt > HEALTH_BUCKET_RETENTION_MS) {
      await safeRemove(healthSnapshotKey(entry.bucket));
      buckets.delete(entry.bucket);
      loadedBuckets.delete(entry.bucket);
    } else {
      kept.push(entry);
    }
  }
  kept.sort((a, b) => b.updatedAt - a.updatedAt);
  const finalEntries = kept.slice(0, HEALTH_BUCKET_MAX);
  for (const old of kept.slice(HEALTH_BUCKET_MAX)) {
    await safeRemove(healthSnapshotKey(old.bucket));
    buckets.delete(old.bucket);
    loadedBuckets.delete(old.bucket);
  }
  indexCache = finalEntries;
  await safeSet(StorageKey.healthSnapshotIndex, JSON.stringify(finalEntries));
}

function markBucketDirty(bucket: string): void {
  dirtyVersionCounter += 1;
  dirtyVersions.set(bucket, dirtyVersionCounter);
  dirtyBuckets.add(bucket);
  scheduleFlush();
}

function scheduleFlush(): void {
  if (flushTimer) clearTimeout(flushTimer);
  flushTimer = setTimeout(() => {
    flushTimer = null;
    void flushHealthSnapshot();
  }, FLUSH_DEBOUNCE_MS);
}

function applyDiagLineToBucket(bucket: string, line: string): void {
  const patch = compactDiagLineForSnapshot(line, now());
  if (!patch) return;
  const snap = ensureSnapshot(bucket);
  if (patch.cloud) snap.cloud = { ...snap.cloud, ...patch.cloud };
  if (patch.bleCap) {
    snap.ble.cap = patch.bleCap;
    if (patch.bleCap.typeCode && patch.bleCap.typeCode !== '-') {
      snap.typeCode = patch.bleCap.typeCode;
    }
  }
  if (patch.bleTrace) {
    snap.ble.trace = appendTraceLine(snap.ble.trace, patch.bleTrace, HEALTH_TRACE_MAX_LINES);
  }
  if (patch.cloudTrace) {
    snap.cloudTrace = appendTraceLine(
      snap.cloudTrace,
      patch.cloudTrace,
      HEALTH_CLOUD_TRACE_MAX_LINES,
      HEALTH_TRACE_LINE_MAX_CHARS,
      isCloudTracePriorityLine,
    );
  }
  snap.updatedAt = now();
  markBucketDirty(bucket);
}

function drainPendingActive(): void {
  if (!activeBucket || pendingActive.length === 0) return;
  const lines = pendingActive.splice(0, pendingActive.length);
  for (const line of lines) applyDiagLineToBucket(activeBucket, line);
}

/**
 * 解析当前活跃车的桶（盐 + 哈希 + 读盘），完成后把缓冲行回放进去。仅队列内调用；
 * 若等待读盘期间切车（`activeVin` 已不是入参 vin），放弃，不把行回放到新车桶。
 */
async function resolveActiveBucketInner(expectedVin: string | null = activeVin): Promise<void> {
  const vin = expectedVin;
  if (!vin || activeVin !== vin) return;
  if (activeBucket) {
    drainPendingActive();
    return;
  }
  try {
    const saltValue = await ensureSaltInner();
    if (!saltValue || activeVin !== vin) return;
    const bucket = shortHash(saltValue, vin.toLowerCase());
    await hydrateBucketInner(bucket);
    if (activeVin !== vin) return;
    activeBucket = bucket;
    drainPendingActive();
  } catch {
    // 采集失败静默：诊断观察者绝不能影响业务。
  }
}

function scheduleActiveResolve(): void {
  if (activeResolveScheduled) return;
  activeResolveScheduled = true;
  const vin = activeVin;
  void runExclusive(async () => {
    activeResolveScheduled = false;
    await resolveActiveBucketInner(vin);
  });
}

function handleDiagLine(line: string): void {
  try {
    if (!activeVin) {
      // 无活跃车：只在启动首窗口缓冲（等下一次 `setActiveVehicle` 回放），登出后直接丢。
      if (!acceptUnboundLines) return;
      pendingUnbound.push(line);
      if (pendingUnbound.length > PENDING_LINE_MAX) {
        pendingUnbound.splice(0, pendingUnbound.length - PENDING_LINE_MAX);
      }
      return;
    }
    if (!activeBucket) {
      pendingActive.push(line);
      if (pendingActive.length > PENDING_LINE_MAX) {
        pendingActive.splice(0, pendingActive.length - PENDING_LINE_MAX);
      }
      scheduleActiveResolve();
      return;
    }
    applyDiagLineToBucket(activeBucket, line);
  } catch {
    // 观察者内任何异常都不得冒泡回 diagLog。
  }
}

// ---- 对外 API（全部经串行队列）-------------------------------------------------------

/**
 * App 挂载调用一次：注册诊断行观察者、读取/创建安装盐、清理过期与超限桶。
 * 重复调用幂等（StrictMode/重复挂载不会并发跑两次初始化）；内部失败一律静默。
 */
export function initHealthSnapshotCapture(): void {
  try {
    setDiagLineObserver(handleDiagLine);
    if (initScheduled) {
      if (activeVin) void runExclusive(() => resolveActiveBucketInner(activeVin));
      return;
    }
    initScheduled = true;
    void runExclusive(async () => {
      try {
        const saltValue = await ensureSaltInner();
        if (!saltValue) return;
        await cleanupBucketsInner();
      } catch {
        // 初始化失败静默：内存态仍可工作。
      }
    });
    if (activeVin) void runExclusive(() => resolveActiveBucketInner(activeVin));
  } catch {
    // 初始化失败静默。
  }
}

/**
 * 切车：把后续诊断行归到新车的哈希桶；传 null 表示登出/无车（停止采集）。
 *
 * 同步更新路由所需的 `activeVin`（让紧接着产生的诊断行就归新车），并把「清原生环 + 解析
 * 新车桶」排进队列——两者都排在旧车在途 capture 之后、新车 capture 之前，靠代次守卫丢弃
 * 旧车迟到结果。
 *
 * 传 null（登出/登录失效）：**无条件**作废「无车缓冲」并关掉收行门，即使 `activeVin` 已是
 * null 也不早退——否则启动首窗口攒下的行会在下一次绑定新车时回放进别人账号的桶。
 */
export function setActiveVehicle(vin: string | null): void {
  try {
    const normalized = typeof vin === 'string' && vin.trim() ? vin.trim() : null;
    if (normalized === null) {
      // 登出/无车：无条件作废无车缓冲并关门——**不因「activeVin 已经是 null」早退**。
      // 启动首窗口攒下的行与登出窗口到达的旧账号行都在这里丢弃，绝不复用到下一个账号。
      acceptUnboundLines = false;
      pendingUnbound.length = 0;
      if (activeVin === null) return;
    }
    if (normalized === activeVin) {
      if (normalized && !activeBucket) void runExclusive(() => resolveActiveBucketInner(normalized));
      return;
    }
    activeVin = normalized;
    activeVehicleEpoch += 1;
    activeBucket = null;
    pendingActive.length = 0;
    nativeBleDiagCursor = 0;
    legacyNativeSnapshot = [];
    const epoch = activeVehicleEpoch;
    // 切车/登出：清掉原生 BLE 环与游标，旧车原生明细不得带入新车桶。
    void runExclusive(() => clearNativeRingInner(epoch));
    if (normalized) {
      // 已绑定：行直接归车桶，不再需要「无车缓冲」；启动首窗口攒下的行随这辆新车回放
      // （直接丢就等于永久丢行，见 `pendingUnbound`）。
      acceptUnboundLines = false;
      if (pendingUnbound.length > 0) {
        pendingActive.push(...pendingUnbound);
        pendingUnbound.length = 0;
      }
      void runExclusive(() => resolveActiveBucketInner(normalized));
    }
  } catch {
    // 切车失败静默。
  }
}

async function clearNativeRingInner(epoch: number): Promise<void> {
  try {
    await runtime().clearBleDiag();
  } catch {
    // 清环失败静默。
  }
  if (epoch === activeVehicleEpoch) {
    nativeBleDiagCursor = 0;
    legacyNativeSnapshot = [];
  }
}

/**
 * 拉取原生 BLE 明细环（gatt / auth / msgid）的新增行并入指定 vin 的桶；`ble.ts` 在每次
 * `executeV2` 收尾调用。按全局游标增量合并，同一原生明细只进快照一次。
 *
 * 并发约定：调用点固定 `activeVehicleEpoch`；任务入队后若发生切车/极快 A→B→A，代次不符
 * 则直接丢弃，绝不触碰游标或任何桶。游标读写在队列内天然串行，不会重复入环。
 */
export function captureNativeBleTrace(vin: string): Promise<void> {
  const epoch = activeVehicleEpoch;
  return runExclusive(() => captureNativeBleTraceInner(vin, epoch));
}

async function captureNativeBleTraceInner(vin: string, epoch: number): Promise<void> {
  try {
    const id = typeof vin === 'string' ? vin.trim() : '';
    if (!id || activeVin !== id || activeVehicleEpoch !== epoch) return;
    const saltValue = await ensureSaltInner();
    if (!saltValue || activeVin !== id || activeVehicleEpoch !== epoch) return;
    const bucket = shortHash(saltValue, id.toLowerCase());
    await hydrateBucketInner(bucket);
    if (activeVin !== id || activeVehicleEpoch !== epoch) return;
    const deps = runtime();
    let lines: string[] = [];
    let nextSeq = nativeBleDiagCursor;
    if (deps.recentBleDiagSince) {
      const cursor = nativeBleDiagCursor;
      const batch = await deps.recentBleDiagSince(cursor);
      if (activeVin !== id || activeVehicleEpoch !== epoch) return;
      lines = filterLines(batch?.lines);
      nextSeq =
        typeof batch?.seq === 'number' && Number.isFinite(batch.seq) && batch.seq >= cursor
          ? batch.seq
          : cursor;
      legacyNativeSnapshot = [];
    } else {
      const all = await deps.recentBleDiag();
      if (activeVin !== id || activeVehicleEpoch !== epoch) return;
      const rawLines = filterLines(all);
      // 旧接口只给最近窗口：按与上次窗口的最大后缀重叠去重，只取新增尾部。
      let overlap = 0;
      const maxOverlap = Math.min(legacyNativeSnapshot.length, rawLines.length);
      for (let k = maxOverlap; k > 0; k -= 1) {
        let same = true;
        for (let i = 0; i < k; i += 1) {
          if (legacyNativeSnapshot[legacyNativeSnapshot.length - k + i] !== rawLines[i]) {
            same = false;
            break;
          }
        }
        if (same) {
          overlap = k;
          break;
        }
      }
      lines = rawLines.slice(overlap);
      legacyNativeSnapshot = rawLines.slice(-NATIVE_BLE_TRACE_LIMIT);
      nextSeq = nativeBleDiagCursor;
    }
    if (activeVin !== id || activeVehicleEpoch !== epoch) return;
    nativeBleDiagCursor = nextSeq;
    if (lines.length === 0) return;
    const snap = ensureSnapshot(bucket);
    for (const raw of lines.slice(-NATIVE_BLE_TRACE_LIMIT)) {
      const text = raw.trim();
      if (!text) continue;
      const prefixed = /^ble[:\s]/.test(text) ? text : `ble ${text}`;
      const scrubbed = redactor.text(prefixed);
      snap.ble.trace = appendTraceLine(
        snap.ble.trace,
        { at: now(), line: scrubbed },
        HEALTH_TRACE_MAX_LINES,
      );
    }
    snap.updatedAt = now();
    markBucketDirty(bucket);
  } catch {
    // 原生环不可用/异常静默：bleTrace 仍有 JS 的 ctl/fallback。
  }
}

/**
 * unsupported 车型的云端钥匙元数据概况探测（节流 24h/6h；失败静默）。
 * 只调 `probeKeyMeta` 的 3 个只读白名单路径，`call` 由 App 注入（本模块不依赖 session）；
 * 哈希由安装级随机盐 `diag.health.salt` 派生。串行队列天然对同一 bucket 的并发探测去重：
 * 后排队的一次会看到前一次写入的节流时间戳而直接返回。
 */
export function probeUnsupportedKeyMeta(
  vin: string,
  typeCode: string,
  call: (path: string, body?: unknown) => Promise<unknown>,
): Promise<void> {
  return runExclusive(() => probeUnsupportedKeyMetaInner(vin, typeCode, call));
}

async function probeUnsupportedKeyMetaInner(
  vin: string,
  typeCode: string,
  call: (path: string, body?: unknown) => Promise<unknown>,
): Promise<void> {
  try {
    const id = typeof vin === 'string' ? vin.trim() : '';
    if (!id || typeof call !== 'function') return;
    const tier = bleTier(typeCode);
    if (tier !== 'unsupported') return;
    const saltValue = await ensureSaltInner();
    if (!saltValue) return;
    const bucket = shortHash(saltValue, id.toLowerCase());
    await hydrateBucketInner(bucket);
    const existingSnap = buckets.get(bucket);
    const existing = existingSnap?.cloud.keyMeta;
    const attemptAt = now();
    if (
      !shouldProbeKeyMeta({
        tier,
        lastAttemptAt: existing?.at ?? null,
        lastResult: existing?.result ?? null,
        now: attemptAt,
      })
    ) {
      return;
    }
    let result: KeyMetaSnapshot | null = null;
    try {
      result = await probeKeyMeta(call, id, (value) => shortHash(saltValue, value));
    } catch {
      result = null;
    }
    const snap = ensureSnapshot(bucket);
    snap.cloud.keyMeta = result ? { ...result, at: now() } : { at: now(), result: 'error' };
    const code = typeof typeCode === 'string' ? typeCode.trim().slice(0, 16) : '';
    if (code) snap.typeCode = code;
    snap.updatedAt = now();
    markBucketDirty(bucket);
  } catch {
    // 探测失败静默：不写任何原始响应、不影响 UI。
  }
}

/** 落盘实现（由 `flushHealthSnapshot` 串行调用）。 */
async function flushHealthSnapshotInner(): Promise<void> {
  try {
    // 先回放/合并 pendingActive（可能 markBucketDirty→scheduleFlush 重设定时器），再清定时器，
    // 避免「清完定时器又被回放重设→多一次空转 flush」。
    if (activeVin) await resolveActiveBucketInner(activeVin);
    if (flushTimer) {
      clearTimeout(flushTimer);
      flushTimer = null;
    }
    if (dirtyBuckets.size === 0) return;
    const entries = [...(await loadIndexInner())];
    const dirty = [...dirtyBuckets];
    for (const bucket of dirty) {
      const snap = buckets.get(bucket);
      if (!snap) {
        dirtyBuckets.delete(bucket);
        dirtyVersions.delete(bucket);
        continue;
      }
      const version = dirtyVersions.get(bucket) ?? 0;
      const updatedAt = snap.updatedAt || now();
      const json = serializeHealthSnapshot({ ...snap, updatedAt });
      const written = await safeSet(healthSnapshotKey(bucket), json);
      if (!written) continue;
      // 写盘期间若同一桶又有新脏数据（版本变化），保留脏标记交给后续 flush。
      if (dirtyVersions.get(bucket) === version) {
        dirtyBuckets.delete(bucket);
        dirtyVersions.delete(bucket);
      }
      const entry: BucketIndexEntry = { bucket, updatedAt };
      const idx = entries.findIndex((item) => item.bucket === bucket);
      if (idx >= 0) entries[idx] = entry;
      else entries.push(entry);
    }
    entries.sort((a, b) => b.updatedAt - a.updatedAt);
    const kept = entries.slice(0, HEALTH_BUCKET_MAX);
    for (const old of entries.slice(HEALTH_BUCKET_MAX)) {
      await safeRemove(healthSnapshotKey(old.bucket));
      buckets.delete(old.bucket);
      loadedBuckets.delete(old.bucket);
      dirtyBuckets.delete(old.bucket);
      dirtyVersions.delete(old.bucket);
    }
    indexCache = kept;
    await safeSet(StorageKey.healthSnapshotIndex, JSON.stringify(kept));
  } catch {
    // 落盘失败静默：内存态继续工作，报告仍可从内存拼装。
  }
}

/** 强制把脏桶落盘（报告前 / 切后台 / 清空前）；失败静默。并发调用经队列串行。 */
export function flushHealthSnapshot(): Promise<void> {
  return runExclusive(() => flushHealthSnapshotInner());
}

/**
 * 桶被整体作废（清空/换盐/登出）时的回调：上层用它把「每 vin 只写一次」的体检行
 * 去重标记一并复位（桶都没了，行也没了，必须能重新写，否则新报告里 [cloud] 段恒空）。
 *
 * 同步调用（在清空的同步段里）、异常吞掉：回调异常绝不能影响清空本身。
 */
let bucketsResetListener: (() => void) | null = null;
export function setHealthSnapshotResetListener(fn: (() => void) | null): void {
  bucketsResetListener = fn;
}

/**
 * 清空全部快照桶、索引、安装盐、游标与原生环（「清空日志」与登出时调用，C2）。
 *
 * 作为队列里的一次原子操作：进入时先在**同步段**把内存态（桶/索引/盐/游标/缓冲）清空，
 * 之后任何并发诊断行都只会进入 `pendingActive` 并排队等清空结束后用新盐重建桶，绝不复用
 * 旧盐/旧桶/旧索引。读盘删键的 await 期间即使有新行到来也只是缓冲，不会写回旧桶。
 */
export function clearHealthSnapshots(): Promise<void> {
  return runExclusive(() => clearHealthSnapshotsInner());
}

async function clearHealthSnapshotsInner(): Promise<void> {
  try {
    if (flushTimer) {
      clearTimeout(flushTimer);
      flushTimer = null;
    }
    // 同步段：先收集内存里已知的桶，再把全部内存态清空（中间不 await，杜绝穿透窗口）。
    const targets = new Set<string>();
    for (const bucket of buckets.keys()) targets.add(bucket);
    for (const bucket of loadedBuckets) targets.add(bucket);
    for (const bucket of dirtyBuckets) targets.add(bucket);
    if (indexCache) for (const entry of indexCache) targets.add(entry.bucket);
    buckets.clear();
    loadedBuckets.clear();
    dirtyBuckets.clear();
    dirtyVersions.clear();
    dirtyVersionCounter = 0;
    salt = null;
    indexCache = [];
    activeBucket = null;
    pendingActive.length = 0;
    pendingUnbound.length = 0;
    nativeBleDiagCursor = 0;
    legacyNativeSnapshot = [];
    // 桶已整体作废：同步通知上层复位体检行去重标记（否则同一进程内再也写不回来）。
    if (bucketsResetListener) {
      try {
        bucketsResetListener();
      } catch {
        // 回调异常不得影响清空。
      }
    }
    // 异步段：盘上可能还有内存里没加载过的桶，以索引为准一并删除。
    const rawIndex = await safeGet(StorageKey.healthSnapshotIndex);
    if (rawIndex) {
      try {
        const parsed: unknown = JSON.parse(rawIndex);
        if (Array.isArray(parsed)) {
          for (const item of parsed) {
            if (item === null || typeof item !== 'object') continue;
            const bucket = (item as { bucket?: unknown }).bucket;
            if (typeof bucket === 'string' && bucket) targets.add(bucket);
          }
        }
      } catch {
        // 坏索引当空。
      }
    }
    for (const bucket of targets) await safeRemove(healthSnapshotKey(bucket));
    await safeRemove(StorageKey.healthSnapshotIndex);
    await safeRemove(StorageKey.healthSnapshotSalt);
    try {
      await runtime().clearBleDiag();
    } catch {
      // 原生环清空失败静默。
    }
  } catch {
    // 清空失败静默。
  }
}

function cloudHasContent(cloud: HealthSnapshot['cloud']): boolean {
  const rc = cloud.remoteCapabilities;
  // 失败探测（尤其无 code/shape 的 `code=-`）不是有效内容，不得绕过空态保护。
  const rcHasContent = Boolean(
    rc &&
      rc.result === 'ok' &&
      ((typeof rc.count === 'number' && rc.count > 0) || (rc.keys?.length ?? 0) > 0),
  );
  const km = cloud.keyMeta;
  const kmHasContent = Boolean(km && km.result !== 'error');
  return Boolean(
    cloud.cloudCap ||
      cloud.vehicleFunctions ||
      cloud.statusSchema ||
      rcHasContent ||
      kmHasContent,
  );
}

/** 四态采集提示判定（Spec §4.13）：none / cloudOnly / cloudAndBle / unsupported。 */
export async function getHealthHintState(vin: string, typeCode: string): Promise<HealthHintState> {
  return runExclusive(async (): Promise<HealthHintState> => {
    try {
      const id = typeof vin === 'string' ? vin.trim() : '';
      if (!id) return 'none';
      const saltValue = await ensureSaltInner();
      if (!saltValue) return 'none';
      const bucket = shortHash(saltValue, id.toLowerCase());
      await hydrateBucketInner(bucket);
      const snap = buckets.get(bucket) ?? parseHealthSnapshot(await safeGet(healthSnapshotKey(bucket)));
      const tier = bleTier(typeCode);
      const cloudNonEmpty = Boolean(snap && cloudHasContent(snap.cloud));
      const hasBleTrace = Boolean(snap && snap.ble.trace.length > 0);
      if (tier === 'unsupported') {
        return snap && (snap.ble.cap || cloudNonEmpty) ? 'unsupported' : 'none';
      }
      if (hasBleTrace) return 'cloudAndBle';
      if (cloudNonEmpty) return 'cloudOnly';
      return 'none';
    } catch {
      return 'none';
    }
  });
}

/**
 * 构建体检报告：flush → 读快照 → `renderHealthReport`（≤4000 字符）→ 再过 `diag.ts`
 * 的 redactor（含 scrubMaterials）→ 返回报告文本。任何异常都静默返回空串。
 */
export async function buildHealthReport(input: HealthReportBuildInput): Promise<string> {
  return runExclusive(async (): Promise<string> => {
    try {
      await flushHealthSnapshotInner();
      const id = typeof input?.vin === 'string' ? input.vin.trim() : '';
      let snapshot: HealthSnapshot;
      if (id) {
        const saltValue = await ensureSaltInner();
        if (!saltValue) return '';
        const bucket = shortHash(saltValue, id.toLowerCase());
        await hydrateBucketInner(bucket);
        const stored =
          buckets.get(bucket) ?? parseHealthSnapshot(await safeGet(healthSnapshotKey(bucket)));
        snapshot = stored ?? emptySnapshot(bucket);
      } else {
        snapshot = emptySnapshot('');
      }
      const report = renderHealthReport({
        appVersion: input?.appVersion ?? '-',
        appVersionCode: input?.appVersionCode,
        capturedAt: now(),
        modelName: input?.modelName ?? '-',
        typeCode: input?.typeCode ?? snapshot.typeCode ?? '-',
        snapshot,
      });
      const redacted = redactor.text(report);
      // 出口兜底：材料段若因历史脏数据/非幂等残留而膨胀，最终仍强制截到上限，
      // 保证复制/分享的文本恒 ≤ HEALTH_REPORT_MAX_CHARS（4000）。
      return redacted.length > HEALTH_REPORT_MAX_CHARS
        ? redacted.slice(0, HEALTH_REPORT_MAX_CHARS)
        : redacted;
    } catch {
      return '';
    }
  });
}

/** 仅 `__DEV__` 调试接缝：往指定 vin 的桶写一条固定合成 `ctl` 行（无真车演示用）。 */
export async function debugAppendTrace(vin: string): Promise<void> {
  return runExclusive(async (): Promise<void> => {
    try {
      if (!(typeof __DEV__ !== 'undefined' && __DEV__)) return;
      const id = typeof vin === 'string' ? vin.trim() : '';
      if (!id) return;
      const saltValue = await ensureSaltInner();
      if (!saltValue) return;
      const bucket = shortHash(saltValue, id.toLowerCase());
      await hydrateBucketInner(bucket);
      const snap = ensureSnapshot(bucket);
      const at = now();
      snap.ble.trace = appendTraceLine(
        snap.ble.trace,
        { at, line: 'ctl cmd=1 ack=200 msgId=0x70 controlId=- controlState=-' },
        HEALTH_TRACE_MAX_LINES,
      );
      snap.updatedAt = at;
      markBucketDirty(bucket);
    } catch {
      // debug 接缝失败静默。
    }
  });
}

/**
 * 仅 `__DEV__` 调试接缝：按「模拟车型」覆盖当前活跃车快照的 `ble.cap` 与 `typeCode`。
 * 纯 `bleKeyConfigOf` + `bleTier` 查表，零 BLE 动作、零网络。
 */
export async function debugApplyTypeCodeOverride(typeCode: string): Promise<void> {
  return runExclusive(async (): Promise<void> => {
    try {
      if (!(typeof __DEV__ !== 'undefined' && __DEV__)) return;
      const code = typeof typeCode === 'string' ? typeCode.trim().slice(0, 16) : '';
      const vin = activeVin;
      if (!code || !vin) return;
      const saltValue = await ensureSaltInner();
      if (!saltValue || activeVin !== vin) return;
      const bucket = shortHash(saltValue, vin.toLowerCase());
      await hydrateBucketInner(bucket);
      if (activeVin !== vin) return;
      const snap = ensureSnapshot(bucket);
      const cfg = bleKeyConfigOf(code);
      const tier = bleTier(code);
      const at = now();
      snap.ble.cap = {
        typeCode: code,
        bleKeyVersion: cfg ? cfg.bleKeyVersion : null,
        mtu: cfg ? cfg.bleMtu : null,
        findCar: cfg ? cfg.isSupportBleFindCar : false,
        mqttTrunk: cfg ? cfg.isSupportMqttTrunk : false,
        tier,
        at,
      };
      snap.typeCode = code;
      snap.updatedAt = at;
      markBucketDirty(bucket);
    } catch {
      // debug 接缝失败静默。
    }
  });
}

// ---- 多车型适配实验室记录接口（WP-D 真实实现） -------------------------------------

/**
 * 串行队列内把一个已归一化的三段摘要合并进指定 vin 的桶（不跨 await 交错）。
 *
 * 与诊断行观察者同口径：仅当 `activeVin === vin` 时写入（切车/登出/清空后迟到的旧车
 * 记录直接丢弃，不建桶、不复活旧桶）；写后标脏并走去抖落盘（500ms），LRU ≤8 / 盐分桶 /
 * 90 天清理由现有 flush/cleanup 路径统一承担。任何异常静默。
 */
async function recordSurveyInner(
  vin: string,
  apply: (ble: HealthSnapshot['ble']) => void,
): Promise<void> {
  try {
    const id = typeof vin === 'string' ? vin.trim() : '';
    if (!id || activeVin !== id) return;
    const saltValue = await ensureSaltInner();
    if (!saltValue || activeVin !== id) return;
    const bucket = shortHash(saltValue, id.toLowerCase());
    await hydrateBucketInner(bucket);
    if (activeVin !== id) return;
    const snap = ensureSnapshot(bucket);
    apply(snap.ble);
    snap.updatedAt = now();
    markBucketDirty(bucket);
  } catch {
    // 记录失败静默：不影响采集业务与后续报告拼装。
  }
}

/**
 * 二代只测距采集摘要写入：只接受归一化后的纯聚合数值（不落 MAC/VIN/坐标/材料）。
 * 保持 store 不 import ble 的既有约束，由采集侧调用本函数写入当前活跃车的桶。
 */
export function recordRangingSummary(vin: string, summary: RangingSummary): void {
  const normalized = normalizeRangingSummary(summary);
  if (!normalized) return;
  void runExclusive(() =>
    recordSurveyInner(vin, (ble) => {
      ble.ranging = normalized;
    }),
  );
}

/**
 * 三代云端只读凭证探测结果写入：只接受脱敏后的状态/码值/形状，绝不含任何材料明文。
 */
export function recordV3CloudKeySurvey(vin: string, survey: V3CloudKeySurvey): void {
  const normalized = normalizeV3CloudKeySurvey(survey);
  if (!normalized) return;
  void runExclusive(() =>
    recordSurveyInner(vin, (ble) => {
      ble.v3cloud = normalized;
    }),
  );
}

/**
 * 三代实车蓝牙链路摘要写入：只接受拓扑/阶段状态/回退原因，绝不含报文内容与材料。
 */
export function recordV3LinkSurvey(vin: string, survey: V3LinkSurvey): void {
  const normalized = normalizeV3LinkSurvey(survey);
  if (!normalized) return;
  void runExclusive(() =>
    recordSurveyInner(vin, (ble) => {
      ble.v3link = normalized;
    }),
  );
}

// ---- 测试接缝（生产代码不调用）-------------------------------------------------------

/** 测试专用：注入存储 / 原生环 / 时钟（传 null 复原）。 */
export function __setHealthSnapshotStoreDepsForTest(
  deps: Partial<HealthSnapshotStoreDeps> | null,
): void {
  depsOverride = deps;
}

/** 测试专用：清空模块级内存态（模拟进程重启；不触碰注入的假存储内容）。 */
export function __resetHealthSnapshotStoreForTest(): void {
  opQueue = Promise.resolve();
  if (flushTimer) clearTimeout(flushTimer);
  flushTimer = null;
  buckets.clear();
  loadedBuckets.clear();
  dirtyBuckets.clear();
  dirtyVersions.clear();
  dirtyVersionCounter = 0;
  pendingActive.length = 0;
  pendingUnbound.length = 0;
  acceptUnboundLines = true;
  salt = null;
  indexCache = null;
  initScheduled = false;
  activeResolveScheduled = false;
  activeVin = null;
  activeVehicleEpoch = 0;
  activeBucket = null;
  nativeBleDiagCursor = 0;
  legacyNativeSnapshot = [];
  depsOverride = null;
  nativeBridgeCache = undefined;
  bucketsResetListener = null;
  setDiagLineObserver(null);
}
