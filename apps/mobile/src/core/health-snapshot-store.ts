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
 * 并发约定：`storeGeneration` 在清空/重置时单调递增，所有跨 await 的异步写入在每个
 * await 后校验 generation 与 activeVin，旧账号/清空后返回不得写回旧桶或 scheduleFlush；
 * `activeResolving` 绑定 vin，切车后旧解析不得卡住新车的 activeBucket。
 */
import { redactor, setDiagLineObserver } from './diag.ts';
import {
  HEALTH_BUCKET_MAX,
  HEALTH_CLOUD_TRACE_MAX_LINES,
  HEALTH_SNAPSHOT_VERSION,
  HEALTH_TRACE_MAX_LINES,
  appendTraceLine,
  compactDiagLineForSnapshot,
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

/** 非清空读盘路径：清空期间等清空彻底结束再读盘，避免读回旧盐/旧桶/旧索引。 */
async function safeGetIdle(key: string): Promise<string | null> {
  if (isClearing()) await waitForClear();
  return safeGet(key);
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

// ---- 模块级状态 -----------------------------------------------------------------------

const buckets = new Map<string, HealthSnapshot>();
const loadedBuckets = new Set<string>();
const loadingBuckets = new Map<string, Promise<void>>();
const dirtyBuckets = new Set<string>();
const keyMetaInflight = new Map<string, Promise<void>>();

let salt: string | null = null;
let saltTask: Promise<string> | null = null;
let saltTaskGen = -1;
let indexCache: BucketIndexEntry[] | null = null;
let initTask: Promise<void> | null = null;
/** 该 initTask 是否在清空期间创建并正在等 clearChain；清空不得 await 它（否则互等死锁）。 */
let initTaskWaitsForClear = false;

let activeVin: string | null = null;
/** 单调切车代次：封死 A→B→A 极快切车下旧 capture 任务按 activeVin 校验误放行。 */
let activeVehicleEpoch = 0;
let activeBucket: string | null = null;
let activeResolving: Promise<void> | null = null;
let activeResolvingVin: string | null = null;
const pendingActive: string[] = [];

/** 单调递增代次：清空/重置时 +1；异步写入在每个 await 后校验它。 */
let storeGeneration = 0;
/** 清空进行中计数：阻止新的去抖/落盘把旧桶写回；并发 clear 经 clearChain 串行。 */
let clearingCount = 0;
/** 串行化清空，防并发 clear 提前复位清空状态。 */
let clearChain: Promise<void> = Promise.resolve();
/** 原生 BLE 环全局游标（环只有一份，保证同一原生明细只入快照一次）。 */
let nativeBleDiagCursor = 0;
/** 旧版全量接口（无 recentBleDiagSince）的重叠去重快照。 */
let legacyNativeSnapshot: string[] = [];
/** 原生明细「读游标→取增量→更新游标→写桶」串行链，防并发重复入环。 */
let nativeTraceChain: Promise<void> = Promise.resolve();
/** 串行化落盘，防并发 flush 把 index 乱序覆盖。 */
let flushChain: Promise<void> = Promise.resolve();
/** 每桶单调脏版本：flush 写盘期间若有新脏数据，不得抹掉脏标记。 */
const dirtyVersions = new Map<string, number>();
let dirtyVersionCounter = 0;

let flushTimer: ReturnType<typeof setTimeout> | null = null;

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

/** 读/建安装级稳定盐（32 位 hex，落 `diag.health.salt`；永不出现在报告/日志）。
 *
 * `gen` 绑定调用方代次：代次已过期立即返回空串（清空前在途任务不等待 clearChain，避免
 * 与清空互等死锁）；代次仍有效或未绑定时，若正在清空先等清空彻底结束再读/建盐。
 */
function ensureSalt(gen: number | null = null): Promise<string> {
  if (gen !== null && gen !== storeGeneration) return Promise.resolve('');
  if (isClearing()) {
    return (async (): Promise<string> => {
      await waitForClear();
      if (gen !== null && gen !== storeGeneration) return '';
      return ensureSaltNow(gen ?? storeGeneration);
    })();
  }
  return ensureSaltNow(gen ?? storeGeneration);
}

function ensureSaltNow(gen: number): Promise<string> {
  if (gen !== storeGeneration) return Promise.resolve('');
  if (salt) return Promise.resolve(salt);
  if (saltTask && saltTaskGen === gen) return saltTask;
  const task = (async (): Promise<string> => {
    try {
      const stored = await safeGet(StorageKey.healthSnapshotSalt);
      if (gen !== storeGeneration) return '';
      const trimmed = typeof stored === 'string' ? stored.trim() : '';
      if (/^[0-9a-f]{16,}$/i.test(trimmed)) {
        salt = trimmed;
        return trimmed;
      }
    } catch {
      // 读失败按未生成处理。
    }
    if (gen !== storeGeneration) return '';
    if (salt) return salt;
    const generated = generateSalt();
    salt = generated;
    await safeSet(StorageKey.healthSnapshotSalt, generated);
    if (gen !== storeGeneration) return '';
    return generated;
  })();
  saltTask = task;
  saltTaskGen = gen;
  void task.finally(() => {
    if (saltTask === task) {
      saltTask = null;
      saltTaskGen = -1;
    }
  });
  return task;
}

async function loadIndex(
  gen: number | null = null,
  opts: { clearInternal?: boolean; cache?: boolean } = {},
): Promise<BucketIndexEntry[]> {
  if (gen !== null && gen !== storeGeneration) return [];
  if (!opts.clearInternal && isClearing()) {
    await waitForClear();
    if (gen !== null && gen !== storeGeneration) return [];
    if (gen === null) gen = storeGeneration;
  }
  const effectiveGen = gen ?? storeGeneration;
  if (effectiveGen !== storeGeneration) return [];
  if (indexCache) return indexCache;
  const raw = await safeGet(StorageKey.healthSnapshotIndex);
  if (effectiveGen !== storeGeneration) return [];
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
  if (opts.cache !== false) indexCache = entries;
  return entries;
}

async function hydrateBucket(bucket: string, genOverride?: number): Promise<void> {
  if (genOverride !== undefined && genOverride !== storeGeneration) return;
  if (isClearing()) {
    const bound = genOverride ?? null;
    await waitForClear();
    if (bound !== null && bound !== storeGeneration) return;
    if (bound === null) genOverride = storeGeneration;
  }
  if (genOverride !== undefined && genOverride !== storeGeneration) return;
  if (loadedBuckets.has(bucket)) return;
  const inflight = loadingBuckets.get(bucket);
  if (inflight) return inflight;
  const gen = genOverride ?? storeGeneration;
  if (gen !== storeGeneration) return;
  const task = (async (): Promise<void> => {
    try {
      if (!dirtyBuckets.has(bucket)) {
        const raw = await safeGet(healthSnapshotKey(bucket));
        if (gen !== storeGeneration) return;
        const parsed = parseHealthSnapshot(raw);
        if (parsed && parsed.bucket === bucket && !dirtyBuckets.has(bucket) && !buckets.has(bucket)) {
          buckets.set(bucket, parsed);
        }
      }
    } catch {
      // 读/解析失败当空桶。
    } finally {
      if (gen === storeGeneration) loadedBuckets.add(bucket);
    }
  })();
  loadingBuckets.set(bucket, task);
  void task.finally(() => {
    if (loadingBuckets.get(bucket) === task) loadingBuckets.delete(bucket);
  });
  return task;
}

/** 初始化时清理：90 天过期桶 + LRU ≤8 桶。 */
async function cleanupBuckets(gen: number): Promise<void> {
  if (gen !== storeGeneration) return;
  const entries = await loadIndex(gen);
  if (gen !== storeGeneration) return;
  const nowMs = now();
  const kept: BucketIndexEntry[] = [];
  for (const entry of entries) {
    if (nowMs - entry.updatedAt > HEALTH_BUCKET_RETENTION_MS) {
      await safeRemove(healthSnapshotKey(entry.bucket));
      if (gen !== storeGeneration) return;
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
    if (gen !== storeGeneration) return;
    buckets.delete(old.bucket);
    loadedBuckets.delete(old.bucket);
  }
  if (gen !== storeGeneration) return;
  indexCache = finalEntries;
  await safeSet(StorageKey.healthSnapshotIndex, JSON.stringify(finalEntries));
}

function isClearing(): boolean {
  return clearingCount > 0;
}

/** 非清空读/写盘路径在清空期间等待清空彻底结束（清空内部路径不得调用，防死锁）。 */
async function waitForClear(): Promise<void> {
  while (isClearing()) {
    await clearChain;
  }
}

function markBucketDirty(bucket: string): void {
  dirtyVersionCounter += 1;
  dirtyVersions.set(bucket, dirtyVersionCounter);
  dirtyBuckets.add(bucket);
  scheduleFlush();
}

function scheduleFlush(): void {
  if (isClearing()) return;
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
    snap.cloudTrace = appendTraceLine(snap.cloudTrace, patch.cloudTrace, HEALTH_CLOUD_TRACE_MAX_LINES);
  }
  snap.updatedAt = now();
  markBucketDirty(bucket);
}

function drainPendingActive(): void {
  if (!activeBucket || pendingActive.length === 0) return;
  const lines = pendingActive.splice(0, pendingActive.length);
  for (const line of lines) applyDiagLineToBucket(activeBucket, line);
}

/** 解析当前活跃车的桶（盐 + 哈希 + 读盘），完成后把缓冲行回放进去。 */
function ensureActiveBucket(): Promise<void> | null {
  const vin = activeVin;
  if (!vin) return null;
  if (activeBucket) return Promise.resolve();
  if (activeResolving && activeResolvingVin === vin) return activeResolving;
  const gen = storeGeneration;
  const task = (async (): Promise<void> => {
    try {
      const saltValue = await ensureSalt(gen);
      if (!saltValue || gen !== storeGeneration || activeVin !== vin) return;
      const bucket = shortHash(saltValue, vin.toLowerCase());
      await hydrateBucket(bucket, gen);
      if (gen !== storeGeneration || activeVin !== vin) return;
      activeBucket = bucket;
      drainPendingActive();
    } catch {
      // 采集失败静默：诊断观察者绝不能影响业务。
    }
  })();
  activeResolving = task;
  activeResolvingVin = vin;
  void task.finally(() => {
    if (activeResolving === task) {
      activeResolving = null;
      if (activeResolvingVin === vin) activeResolvingVin = null;
    }
  });
  return task;
}

function handleDiagLine(line: string): void {
  try {
    if (!activeVin) return;
    if (!activeBucket) {
      pendingActive.push(line);
      if (pendingActive.length > PENDING_LINE_MAX) {
        pendingActive.splice(0, pendingActive.length - PENDING_LINE_MAX);
      }
      void ensureActiveBucket();
      return;
    }
    applyDiagLineToBucket(activeBucket, line);
  } catch {
    // 观察者内任何异常都不得冒泡回 diagLog。
  }
}

// ---- 对外 API ------------------------------------------------------------------------

/**
 * App 挂载调用一次：注册诊断行观察者、读取/创建安装盐、清理过期与超限桶。
 * 重复调用幂等（StrictMode/重复挂载不会并发跑两次初始化）；内部失败一律静默。
 */
export function initHealthSnapshotCapture(): void {
  try {
    setDiagLineObserver(handleDiagLine);
    if (initTask) {
      if (activeVin) void ensureActiveBucket();
      return;
    }
    initTaskWaitsForClear = isClearing();
    initTask = (async (): Promise<void> => {
      try {
        // 清空期间新起的 init 等清空彻底结束再取新代次，绝不复用旧索引。
        if (isClearing()) await waitForClear();
        initTaskWaitsForClear = false;
        const gen = storeGeneration;
        const saltValue = await ensureSalt(gen);
        if (!saltValue || gen !== storeGeneration) return;
        await cleanupBuckets(gen);
      } catch {
        // 初始化失败静默：内存态仍可工作。
      }
    })();
    if (activeVin) void ensureActiveBucket();
  } catch {
    // 初始化失败静默。
  }
}

/** 切车：把后续诊断行归到新车的哈希桶；传 null 表示登出/无车（停止采集）。 */
export function setActiveVehicle(vin: string | null): void {
  try {
    const normalized = typeof vin === 'string' && vin.trim() ? vin.trim() : null;
    if (normalized === activeVin) {
      if (normalized && !activeBucket) void ensureActiveBucket();
      return;
    }
    activeVin = normalized;
    activeVehicleEpoch += 1;
    activeBucket = null;
    // 旧 vin 的解析任务即使还没结束也不得阻塞新 vin；它回来后会因 activeVin/epoch 不符而放弃。
    activeResolving = null;
    activeResolvingVin = null;
    pendingActive.length = 0;
    // 切车/登出：清掉原生 BLE 环与游标，旧车原生明细不得带入新车桶。
    nativeBleDiagCursor = 0;
    legacyNativeSnapshot = [];
    // 清环纳入 nativeTraceChain 串行：旧 capture 先结束（epoch 不符会退出），
    // 清环完成前新车 capture 不得读增量，保证 A 原生行绝不入 B 桶。
    const epoch = activeVehicleEpoch;
    const clearTask = nativeTraceChain.then(
      () => clearNativeBleDiagForVehicle(epoch),
      () => clearNativeBleDiagForVehicle(epoch),
    );
    nativeTraceChain = clearTask.catch(() => {});
    if (normalized) void ensureActiveBucket();
  } catch {
    // 切车失败静默。
  }
}

async function clearNativeBleDiagForVehicle(epoch: number): Promise<void> {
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
 * `executeV2` 收尾调用。按全局游标增量合并，同一原生明细只进快照一次，多次车控不会把
 * 既有 ctl/fallback 挤出。原生不可用/失败返回空，静默。
 *
 * 并发约定：仅当 `activeVin` 与入参一致且 `activeVehicleEpoch` 未变化时才采集（切车后旧
 * vin 的迟到调用、A→B→A 极快切车下的旧任务都不得触碰游标或任何桶）；「读游标→取增量→
 * 更新游标→写桶」经 `nativeTraceChain` 串行，防并发重复入环。
 */
export function captureNativeBleTrace(vin: string): Promise<void> {
  // 在调用点固定切车代次：任务排队期间若发生 A→B→A，旧任务也不能按当前 activeVin 误放行。
  const epoch = activeVehicleEpoch;
  const run = nativeTraceChain.then(
    () => captureNativeBleTraceInner(vin, epoch),
    () => captureNativeBleTraceInner(vin, epoch),
  );
  nativeTraceChain = run.catch(() => {});
  return run;
}

async function captureNativeBleTraceInner(vin: string, epoch: number): Promise<void> {
  try {
    const id = typeof vin === 'string' ? vin.trim() : '';
    if (!id || activeVin !== id || activeVehicleEpoch !== epoch) return;
    const gen = storeGeneration;
    const saltValue = await ensureSalt(gen);
    if (!saltValue || gen !== storeGeneration || activeVin !== id || activeVehicleEpoch !== epoch) {
      return;
    }
    const bucket = shortHash(saltValue, id.toLowerCase());
    await hydrateBucket(bucket, gen);
    if (gen !== storeGeneration || activeVin !== id || activeVehicleEpoch !== epoch) return;
    const deps = runtime();
    let lines: string[] = [];
    let nextSeq = nativeBleDiagCursor;
    if (deps.recentBleDiagSince) {
      const cursor = nativeBleDiagCursor;
      const batch = await deps.recentBleDiagSince(cursor);
      if (gen !== storeGeneration || activeVin !== id || activeVehicleEpoch !== epoch) return;
      lines = filterLines(batch?.lines);
      nextSeq =
        typeof batch?.seq === 'number' && Number.isFinite(batch.seq) && batch.seq >= cursor
          ? batch.seq
          : cursor;
      legacyNativeSnapshot = [];
    } else {
      const all = await deps.recentBleDiag();
      if (gen !== storeGeneration || activeVin !== id || activeVehicleEpoch !== epoch) return;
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
    if (gen !== storeGeneration || activeVin !== id || activeVehicleEpoch !== epoch) return;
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
 * 哈希由安装级随机盐 `diag.health.salt` 派生；同一 bucket 的并发探测去重。
 */
export async function probeUnsupportedKeyMeta(
  vin: string,
  typeCode: string,
  call: (path: string, body?: unknown) => Promise<unknown>,
): Promise<void> {
  try {
    const id = typeof vin === 'string' ? vin.trim() : '';
    if (!id || typeof call !== 'function') return;
    const tier = bleTier(typeCode);
    if (tier !== 'unsupported') return;
    const gen = storeGeneration;
    const saltValue = await ensureSalt(gen);
    if (!saltValue || gen !== storeGeneration) return;
    const bucket = shortHash(saltValue, id.toLowerCase());
    const inflight = keyMetaInflight.get(bucket);
    if (inflight) return inflight;
    const task = (async (): Promise<void> => {
      try {
        await hydrateBucket(bucket, gen);
        if (gen !== storeGeneration) return;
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
        if (gen !== storeGeneration) return;
        const snap = ensureSnapshot(bucket);
        snap.cloud.keyMeta = result ? { ...result, at: now() } : { at: now(), result: 'error' };
        const code = typeof typeCode === 'string' ? typeCode.trim().slice(0, 16) : '';
        if (code) snap.typeCode = code;
        snap.updatedAt = now();
        markBucketDirty(bucket);
      } catch {
        // 探测失败静默：不写任何原始响应、不影响 UI。
      }
    })();
    keyMetaInflight.set(bucket, task);
    void task.finally(() => {
      if (keyMetaInflight.get(bucket) === task) keyMetaInflight.delete(bucket);
    });
    return task;
  } catch {
    // 探测失败静默：不写任何原始响应、不影响 UI。
  }
}

/** 落盘实现（由 `flushHealthSnapshot` 串行调用）；每个 await 后校验 generation。 */
async function flushHealthSnapshotInner(): Promise<void> {
  try {
    if (isClearing()) return;
    if (initTask) {
      try {
        await initTask;
      } catch {
        // 忽略初始化失败
      }
    }
    if (isClearing()) return;
    if (activeVin) {
      const resolving = ensureActiveBucket();
      if (resolving) {
        try {
          await resolving;
        } catch {
          // 忽略解析失败
        }
      }
    }
    const gen = storeGeneration;
    if (isClearing() || gen !== storeGeneration) return;
    if (flushTimer) {
      clearTimeout(flushTimer);
      flushTimer = null;
    }
    if (dirtyBuckets.size === 0) return;
    const entries = [...(await loadIndex(gen))];
    if (isClearing() || gen !== storeGeneration) return;
    const dirty = [...dirtyBuckets];
    for (const bucket of dirty) {
      if (isClearing() || gen !== storeGeneration) return;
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
      if (isClearing() || gen !== storeGeneration) return;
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
    if (isClearing() || gen !== storeGeneration) return;
    entries.sort((a, b) => b.updatedAt - a.updatedAt);
    const kept = entries.slice(0, HEALTH_BUCKET_MAX);
    for (const old of entries.slice(HEALTH_BUCKET_MAX)) {
      await safeRemove(healthSnapshotKey(old.bucket));
      if (isClearing() || gen !== storeGeneration) return;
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

/** 强制把脏桶落盘（报告前 / 切后台 / 清空前）；失败静默。并发调用串行化。 */
export function flushHealthSnapshot(): Promise<void> {
  const run = flushChain.then(
    () => flushHealthSnapshotInner(),
    () => flushHealthSnapshotInner(),
  );
  flushChain = run.catch(() => {});
  return run;
}

/** 清空全部快照桶、索引、安装盐、游标与原生环（「清空日志」与登出时调用，C2）。 */
export function clearHealthSnapshots(): Promise<void> {
  // 同步入口即进入清空态并（首次）递增代次：消除 clear 调用到 chain 启动之间的
  // isClearing 空隙，也让清空前已在途任务立即看到代次过期并退出。
  const firstClear = clearingCount === 0;
  clearingCount += 1;
  if (firstClear) storeGeneration += 1;
  const run = clearChain
    .then(
      () => clearHealthSnapshotsInner(),
      () => clearHealthSnapshotsInner(),
    )
    .finally(() => {
      clearingCount -= 1;
    });
  clearChain = run.catch(() => {});
  return run;
}

async function clearHealthSnapshotsInner(): Promise<void> {
  try {
    const gen = storeGeneration;
    // 清空期间新起的 initTask 正在等 clearChain，绝不能 await（会互等死锁）；只有清空前
    // 已在执行的 initTask 才需要等它看到代次过期退出。
    const pendingInit = initTaskWaitsForClear ? null : initTask;
    const pendingSalt = saltTask;
    if (flushTimer) {
      clearTimeout(flushTimer);
      flushTimer = null;
    }
    // 清空入口已同步递增代次并置 clearingCount：立即失效内存中的盐任务/在途加载/
    // 探测与索引缓存，新代次调用不得复用旧代次任务或把旧索引写回。
    salt = null;
    saltTask = null;
    saltTaskGen = -1;
    loadingBuckets.clear();
    keyMetaInflight.clear();
    indexCache = null;
    nativeTraceChain = Promise.resolve();
    // 等在途初始化/盐/落盘结束：它们看到 generation 变化后退出（不等待 clearChain）。
    try {
      await flushChain;
    } catch {
      // 忽略
    }
    if (pendingInit) {
      try {
        await pendingInit;
      } catch {
        // 忽略
      }
    }
    if (pendingSalt) {
      try {
        await pendingSalt;
      } catch {
        // 忽略
      }
    }
    const targets = new Set<string>();
    for (const bucket of buckets.keys()) targets.add(bucket);
    for (const bucket of loadedBuckets) targets.add(bucket);
    for (const bucket of dirtyBuckets) targets.add(bucket);
    for (const entry of await loadIndex(gen, { clearInternal: true, cache: false })) {
      targets.add(entry.bucket);
    }
    // await 期间可能又有新桶进入内存，补收一遍。
    for (const bucket of buckets.keys()) targets.add(bucket);
    for (const bucket of loadedBuckets) targets.add(bucket);
    for (const bucket of dirtyBuckets) targets.add(bucket);
    buckets.clear();
    loadedBuckets.clear();
    loadingBuckets.clear();
    dirtyBuckets.clear();
    dirtyVersions.clear();
    keyMetaInflight.clear();
    pendingActive.length = 0;
    indexCache = [];
    activeBucket = null;
    activeResolving = null;
    activeResolvingVin = null;
    if (initTask === pendingInit) {
      initTask = null;
      initTaskWaitsForClear = false;
    }
    nativeBleDiagCursor = 0;
    legacyNativeSnapshot = [];
    for (const bucket of targets) await safeRemove(healthSnapshotKey(bucket));
    await safeRemove(StorageKey.healthSnapshotIndex);
    // 无条件删盐：清空期间新的 ensureSalt/读盘都被 waitForClear 挡到清空结束之后，
    // 窗口内不会有新盐被误删（消除 !salt && !saltTask 的 TOCTOU）。
    await safeRemove(StorageKey.healthSnapshotSalt);
    try {
      await runtime().clearBleDiag();
    } catch {
      // 原生环清空失败静默。
    }
  } catch {
    // 清空失败静默。
  } finally {
    // 删盘完成后再次递增代次：清空期间捕获代次的 init/loadIndex/ensureSalt/hydrate
    // 即使等到清空结束也已过期，不得把旧盐/旧索引写回。
    storeGeneration += 1;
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
  try {
    const id = typeof vin === 'string' ? vin.trim() : '';
    if (!id) return 'none';
    const saltValue = await ensureSalt();
    if (!saltValue) return 'none';
    const bucket = shortHash(saltValue, id.toLowerCase());
    await hydrateBucket(bucket);
    const snap =
      buckets.get(bucket) ?? parseHealthSnapshot(await safeGetIdle(healthSnapshotKey(bucket)));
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
}

/**
 * 构建体检报告：flush → 读快照 → `renderHealthReport`（≤4000 字符）→ 再过 `diag.ts`
 * 的 redactor（含 scrubMaterials）→ 返回报告文本。任何异常都静默返回空串。
 */
export async function buildHealthReport(input: HealthReportBuildInput): Promise<string> {
  try {
    await flushHealthSnapshot();
    const id = typeof input?.vin === 'string' ? input.vin.trim() : '';
    let snapshot: HealthSnapshot;
    if (id) {
      const saltValue = await ensureSalt();
      if (!saltValue) return '';
      const bucket = shortHash(saltValue, id.toLowerCase());
      await hydrateBucket(bucket);
      const stored =
        buckets.get(bucket) ?? parseHealthSnapshot(await safeGetIdle(healthSnapshotKey(bucket)));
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
    return redactor.text(report);
  } catch {
    return '';
  }
}

/** 仅 `__DEV__` 调试接缝：往指定 vin 的桶写一条固定合成 `ctl` 行（无真车演示用）。 */
export async function debugAppendTrace(vin: string): Promise<void> {
  try {
    if (!(typeof __DEV__ !== 'undefined' && __DEV__)) return;
    const id = typeof vin === 'string' ? vin.trim() : '';
    if (!id) return;
    const gen = storeGeneration;
    const saltValue = await ensureSalt(gen);
    if (!saltValue || gen !== storeGeneration) return;
    const bucket = shortHash(saltValue, id.toLowerCase());
    await hydrateBucket(bucket, gen);
    if (gen !== storeGeneration) return;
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
}

/**
 * 仅 `__DEV__` 调试接缝：按「模拟车型」覆盖当前活跃车快照的 `ble.cap` 与 `typeCode`。
 * 纯 `bleKeyConfigOf` + `bleTier` 查表，零 BLE 动作、零网络；供 UX 验收验证 FE 等车型的
 * `cap` 断言（真实切车路径仍用真实 `next.vehicleTypeCode`）。
 */
export async function debugApplyTypeCodeOverride(typeCode: string): Promise<void> {
  try {
    if (!(typeof __DEV__ !== 'undefined' && __DEV__)) return;
    const code = typeof typeCode === 'string' ? typeCode.trim().slice(0, 16) : '';
    const vin = activeVin;
    if (!code || !vin) return;
    const gen = storeGeneration;
    const saltValue = await ensureSalt(gen);
    if (!saltValue || gen !== storeGeneration || activeVin !== vin) return;
    const bucket = shortHash(saltValue, vin.toLowerCase());
    await hydrateBucket(bucket, gen);
    if (gen !== storeGeneration || activeVin !== vin) return;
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
  storeGeneration += 1;
  clearingCount = 0;
  clearChain = Promise.resolve();
  if (flushTimer) clearTimeout(flushTimer);
  flushTimer = null;
  buckets.clear();
  loadedBuckets.clear();
  loadingBuckets.clear();
  dirtyBuckets.clear();
  dirtyVersions.clear();
  dirtyVersionCounter = 0;
  keyMetaInflight.clear();
  pendingActive.length = 0;
  salt = null;
  saltTask = null;
  saltTaskGen = -1;
  indexCache = null;
  initTask = null;
  initTaskWaitsForClear = false;
  activeVin = null;
  activeVehicleEpoch = 0;
  activeBucket = null;
  activeResolving = null;
  activeResolvingVin = null;
  nativeBleDiagCursor = 0;
  legacyNativeSnapshot = [];
  nativeTraceChain = Promise.resolve();
  flushChain = Promise.resolve();
  depsOverride = null;
  nativeBridgeCache = undefined;
  setDiagLineObserver(null);
}
