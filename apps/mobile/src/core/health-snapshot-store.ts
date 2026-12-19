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
import { bleTier } from '@xpeng/protocol/src/vehicle-capability.ts';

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

/** 可注入的运行时依赖（Node 单测注入；生产从 `./native` 惰性取）。 */
export interface HealthSnapshotStoreDeps {
  storageGet(key: string): Promise<string | null>;
  storageSet(key: string, value: string): Promise<void>;
  storageRemove(key: string): Promise<void>;
  recentBleDiag(): Promise<string[]>;
  now(): number;
}

interface NativeHealthBridge {
  native?: {
    storageGet?(key: string): Promise<string | null>;
    storageSet?(key: string, value: string): Promise<void>;
    storageRemove?(key: string): Promise<void>;
  };
  recentBleDiag?(): Promise<string[]>;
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

function runtime(): HealthSnapshotStoreDeps {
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
  return {
    storageGet: override?.storageGet ?? (nativeGet ? (key) => nativeGet(key) : async () => null),
    storageSet:
      override?.storageSet ?? (nativeSet ? (key, value) => nativeSet(key, value) : async () => {}),
    storageRemove:
      override?.storageRemove ?? (nativeRemove ? (key) => nativeRemove(key) : async () => {}),
    recentBleDiag: override?.recentBleDiag ?? (nativeRecent ? () => nativeRecent() : async () => []),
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

async function readRecentBleDiag(): Promise<string[]> {
  try {
    const lines = await runtime().recentBleDiag();
    if (!Array.isArray(lines)) return [];
    return lines.filter((line): line is string => typeof line === 'string');
  } catch {
    return [];
  }
}

// ---- 模块级状态 -----------------------------------------------------------------------

const buckets = new Map<string, HealthSnapshot>();
const loadedBuckets = new Set<string>();
const loadingBuckets = new Map<string, Promise<void>>();
const dirtyBuckets = new Set<string>();

let salt: string | null = null;
let saltTask: Promise<string> | null = null;
let indexCache: BucketIndexEntry[] | null = null;
let initTask: Promise<void> | null = null;

let activeVin: string | null = null;
let activeBucket: string | null = null;
let activeResolving: Promise<void> | null = null;
const pendingActive: string[] = [];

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

/** 读/建安装级稳定盐（32 位 hex，落 `diag.health.salt`；永不出现在报告/日志）。 */
function ensureSalt(): Promise<string> {
  if (salt) return Promise.resolve(salt);
  if (saltTask) return saltTask;
  saltTask = (async (): Promise<string> => {
    try {
      const stored = await safeGet(StorageKey.healthSnapshotSalt);
      const trimmed = typeof stored === 'string' ? stored.trim() : '';
      if (/^[0-9a-f]{16,}$/i.test(trimmed)) {
        salt = trimmed;
        return trimmed;
      }
    } catch {
      // 读失败按未生成处理。
    }
    if (salt) return salt;
    const generated = generateSalt();
    salt = generated;
    await safeSet(StorageKey.healthSnapshotSalt, generated);
    return generated;
  })().finally(() => {
    saltTask = null;
  });
  return saltTask;
}

async function loadIndex(): Promise<BucketIndexEntry[]> {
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

async function hydrateBucket(bucket: string): Promise<void> {
  if (loadedBuckets.has(bucket)) return;
  const inflight = loadingBuckets.get(bucket);
  if (inflight) return inflight;
  const task = (async (): Promise<void> => {
    try {
      if (!dirtyBuckets.has(bucket)) {
        const raw = await safeGet(healthSnapshotKey(bucket));
        const parsed = parseHealthSnapshot(raw);
        if (parsed && parsed.bucket === bucket && !dirtyBuckets.has(bucket) && !buckets.has(bucket)) {
          buckets.set(bucket, parsed);
        }
      }
    } catch {
      // 读/解析失败当空桶。
    } finally {
      loadedBuckets.add(bucket);
      loadingBuckets.delete(bucket);
    }
  })();
  loadingBuckets.set(bucket, task);
  return task;
}

/** 初始化时清理：90 天过期桶 + LRU ≤8 桶。 */
async function cleanupBuckets(): Promise<void> {
  const entries = await loadIndex();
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
    snap.cloudTrace = appendTraceLine(snap.cloudTrace, patch.cloudTrace, HEALTH_CLOUD_TRACE_MAX_LINES);
  }
  snap.updatedAt = now();
  dirtyBuckets.add(bucket);
  scheduleFlush();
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
  if (activeResolving) return activeResolving;
  const task = (async (): Promise<void> => {
    try {
      const saltValue = await ensureSalt();
      const bucket = shortHash(saltValue, vin.toLowerCase());
      await hydrateBucket(bucket);
      if (activeVin !== vin) return;
      activeBucket = bucket;
      drainPendingActive();
    } catch {
      // 采集失败静默：诊断观察者绝不能影响业务。
    }
  })();
  activeResolving = task;
  void task.finally(() => {
    if (activeResolving === task) activeResolving = null;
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
 * 重复调用幂等；内部失败一律静默。
 */
export function initHealthSnapshotCapture(): void {
  try {
    setDiagLineObserver(handleDiagLine);
    initTask = (async (): Promise<void> => {
      try {
        await ensureSalt();
        await cleanupBuckets();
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
    activeBucket = null;
    pendingActive.length = 0;
    if (normalized) void ensureActiveBucket();
  } catch {
    // 切车失败静默。
  }
}

/**
 * 拉取原生 BLE 明细环（gatt / auth / msgid）并入指定 vin 的桶；`ble.ts` 在每次
 * `executeV2` 收尾调用。原生不可用/失败返回空，静默。
 */
export async function captureNativeBleTrace(vin: string): Promise<void> {
  try {
    const id = typeof vin === 'string' ? vin.trim() : '';
    if (!id) return;
    const saltValue = await ensureSalt();
    const bucket = shortHash(saltValue, id.toLowerCase());
    await hydrateBucket(bucket);
    const lines = await readRecentBleDiag();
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
    dirtyBuckets.add(bucket);
    scheduleFlush();
  } catch {
    // 原生环不可用/异常静默：bleTrace 仍有 JS 的 ctl/fallback。
  }
}

/**
 * unsupported 车型的云端钥匙元数据概况探测（节流 24h/6h；失败静默）。
 * 只调 `probeKeyMeta` 的 3 个只读白名单路径，`call` 由 App 注入（本模块不依赖 session）。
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
    const saltValue = await ensureSalt();
    const bucket = shortHash(saltValue, id.toLowerCase());
    await hydrateBucket(bucket);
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
      result = await probeKeyMeta(call, id);
    } catch {
      result = null;
    }
    const snap = ensureSnapshot(bucket);
    snap.cloud.keyMeta = result ? { ...result, at: now() } : { at: now(), result: 'error' };
    const code = typeof typeCode === 'string' ? typeCode.trim().slice(0, 16) : '';
    if (code) snap.typeCode = code;
    snap.updatedAt = now();
    dirtyBuckets.add(bucket);
    scheduleFlush();
  } catch {
    // 探测失败静默：不写任何原始响应、不影响 UI。
  }
}

/** 强制把脏桶落盘（报告前 / 切后台 / 清空前）；失败静默。 */
export async function flushHealthSnapshot(): Promise<void> {
  try {
    if (initTask) {
      try {
        await initTask;
      } catch {
        // 忽略初始化失败
      }
    }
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
    if (flushTimer) {
      clearTimeout(flushTimer);
      flushTimer = null;
    }
    if (dirtyBuckets.size === 0) return;
    const entries = [...(await loadIndex())];
    const dirty = [...dirtyBuckets];
    for (const bucket of dirty) {
      const snap = buckets.get(bucket);
      if (!snap) {
        dirtyBuckets.delete(bucket);
        continue;
      }
      const updatedAt = snap.updatedAt || now();
      const json = serializeHealthSnapshot({ ...snap, updatedAt });
      const written = await safeSet(healthSnapshotKey(bucket), json);
      if (!written) continue;
      dirtyBuckets.delete(bucket);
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
    }
    indexCache = kept;
    await safeSet(StorageKey.healthSnapshotIndex, JSON.stringify(kept));
  } catch {
    // 落盘失败静默：内存态继续工作，报告仍可从内存拼装。
  }
}

/** 清空全部快照桶、索引与安装盐（「清空日志」与登出时调用，C2）。 */
export async function clearHealthSnapshots(): Promise<void> {
  try {
    if (flushTimer) {
      clearTimeout(flushTimer);
      flushTimer = null;
    }
    const targets = new Set<string>();
    for (const bucket of buckets.keys()) targets.add(bucket);
    for (const bucket of loadedBuckets) targets.add(bucket);
    for (const bucket of dirtyBuckets) targets.add(bucket);
    for (const entry of await loadIndex()) targets.add(entry.bucket);
    for (const bucket of targets) await safeRemove(healthSnapshotKey(bucket));
    await safeRemove(StorageKey.healthSnapshotIndex);
    await safeRemove(StorageKey.healthSnapshotSalt);
    buckets.clear();
    loadedBuckets.clear();
    loadingBuckets.clear();
    dirtyBuckets.clear();
    pendingActive.length = 0;
    indexCache = [];
    salt = null;
    saltTask = null;
    activeBucket = null;
    activeResolving = null;
    initTask = null;
  } catch {
    // 清空失败静默。
  }
}

function cloudHasContent(cloud: HealthSnapshot['cloud']): boolean {
  return Boolean(
    cloud.cloudCap ||
      cloud.vehicleFunctions ||
      cloud.statusSchema ||
      cloud.remoteCapabilities ||
      cloud.keyMeta,
  );
}

/** 四态采集提示判定（Spec §4.13）：none / cloudOnly / cloudAndBle / unsupported。 */
export async function getHealthHintState(vin: string, typeCode: string): Promise<HealthHintState> {
  try {
    const id = typeof vin === 'string' ? vin.trim() : '';
    if (!id) return 'none';
    const saltValue = await ensureSalt();
    const bucket = shortHash(saltValue, id.toLowerCase());
    await hydrateBucket(bucket);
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
      const bucket = shortHash(saltValue, id.toLowerCase());
      await hydrateBucket(bucket);
      const stored = buckets.get(bucket) ?? parseHealthSnapshot(await safeGet(healthSnapshotKey(bucket)));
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
    const saltValue = await ensureSalt();
    const bucket = shortHash(saltValue, id.toLowerCase());
    await hydrateBucket(bucket);
    const snap = ensureSnapshot(bucket);
    const at = now();
    snap.ble.trace = appendTraceLine(
      snap.ble.trace,
      { at, line: 'ctl cmd=1 ack=200 msgId=0x70 controlId=- controlState=-' },
      HEALTH_TRACE_MAX_LINES,
    );
    snap.updatedAt = at;
    dirtyBuckets.add(bucket);
    scheduleFlush();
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
  if (flushTimer) clearTimeout(flushTimer);
  flushTimer = null;
  buckets.clear();
  loadedBuckets.clear();
  loadingBuckets.clear();
  dirtyBuckets.clear();
  pendingActive.length = 0;
  salt = null;
  saltTask = null;
  indexCache = null;
  initTask = null;
  activeVin = null;
  activeBucket = null;
  activeResolving = null;
  depsOverride = null;
  nativeBridgeCache = undefined;
  setDiagLineObserver(null);
}
