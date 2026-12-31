/**
 * BLE V2 离线材料保险库的纯 TS 协调器（零 React Native 依赖，Node 可直接 import）。
 *
 * 生产侧 `ble.ts` 只负责把原生桥/会话/传输注入进来；所有「hydrate → 先落盘再发帧 →
 * 低水位刷新 → 拒收/余量提示 → 账号/车辆清理」的协同逻辑都在这里，便于用真实生产代码
 * 做 Node 集成测试。
 *
 * 安全红线：
 * - 任何日志/状态只输出统计 token（action / reason / ok / remaining），绝不输出
 *   authDataList / verifyCode / payloadJson / 密文 / 车架号；
 * - 写帧前必须先把扣减结果落盘确认，落盘失败立即归还内存并拒绝发帧（防重放优先）；
 * - 一旦发出过写帧，绝不归还材料；
 * - 刷新拉取期间 accountGeneration / vehicleGeneration 变化时直接丢弃响应，不写回 Vault。
 */
import {
  BleV2MaterialService,
  type BleV2Material,
  type BleV2MaterialIncoming,
  type BleV2MaterialSnapshot,
} from '../../../../packages/protocol/src/ble-v2-material.ts';
import type { BleV2Context } from '../../../../packages/protocol/src/ble-v2-context.ts';
import {
  BleV2VaultStore,
  isValidBleV2Context,
  type BleV2VaultRecord,
  type KeyedSerialLock,
} from './ble-v2-vault.ts';
import {
  BLE_V2_MANUAL_DEBOUNCE_MS,
  decideBleV2Refresh,
  type BleV2RefreshDecision,
  type BleV2RefreshTrigger,
} from './ble-v2-refresh-policy.ts';

export const BLE_V2_OFFLINE_EXHAUSTED_MESSAGE =
  '离线蓝牙凭证已用完，请联网补充，或使用实体钥匙 / NFC 卡';
export const BLE_V2_OFFLINE_REJECTED_MESSAGE =
  '本地蓝牙凭证可能已失效，请联网刷新；离线应急请使用实体钥匙 / NFC 卡';

export interface BleV2Generation {
  accountGeneration: number;
  vehicleGeneration: number;
  /** 会话实例代次（ble.ts sessionEpoch）；未提供时按 0 处理，供账号清理/屏障判定。 */
  sessionEpoch?: number;
}

export interface BleV2ContextStore {
  get(accountId: string | number, vin: string): BleV2Context | undefined;
  importContext(accountId: string | number, vin: string, context: BleV2Context): BleV2Context | undefined;
  clear?(accountId: string | number, vin: string): void;
}

export interface BleV2CoordinatorDependencies {
  store: BleV2VaultStore;
  materials: BleV2MaterialService;
  contexts: BleV2ContextStore;
  lock: KeyedSerialLock;
  /** 仅拉取 getBleInfo（不触发材料准备），用于刷新缺上下文/周期刷新。 */
  fetchContext: (account: string, vin: string) => Promise<BleV2Context>;
  /** 外部代次（ble.ts 的 accountGeneration / vehicleGeneration）；测试可注入可变对象。 */
  getGeneration: () => BleV2Generation;
  now?: () => number;
  online?: boolean;
  /** 是否要求扣减必须成功落盘后才允许发帧（默认 true）。 */
  requirePersistence?: boolean;
  /** 仅接收脱敏统计行（action / reason / ok / remaining）。 */
  diagnostic?: (line: string) => void;
  onChange?: () => void;
  /** Vault 落盘成功且代次仍有效后激活当前车（更新 holdTarget/持链/近场扫描）。 */
  onContextActivated?: (uid: string, vin: string, context: BleV2Context) => void | Promise<void>;
}

export interface BleV2RefreshOutcome {
  decision: BleV2RefreshDecision;
  attempted: boolean;
  ok: boolean;
  mode?: 'append' | 'replace';
  discarded?: boolean;
  reason?: 'empty_after_dedupe' | 'save_failed' | 'stale';
}

export interface BleV2PrepareOutcome {
  ok: boolean;
  reason?: 'save_failed' | 'stale' | 'empty_after_dedupe';
}

export interface BleV2ClearAccountResult {
  ok: boolean;
  count: number;
}

export interface BleV2WriteCommit {
  material: BleV2Material;
  uid: string;
  vin: string;
  offline: boolean;
  remainingAfter: number;
  offlineConsumedBefore: boolean;
  releaseOnZeroWrite(): Promise<void>;
}

export interface BleV2VaultView {
  hasCache: boolean;
  remaining: number | null;
  fetchedAtMs: number | null;
  online: boolean;
  refreshing: boolean;
  manualLastAttemptMs: number | null;
  manualLastSucceededAtMs: number | null;
  manualCooldownMs: number;
  manualInDebounce: boolean;
  rejectedStreak: number;
  hint: string | null;
  lastAction: string | null;
  lastReason: string | null;
}

interface VaultMeta {
  hydrated: boolean;
  hasCache: boolean;
  fetchedAtMs: number | null;
  lastAttemptMs: number | null;
  failCount: number;
  lastRejectedAtMs: number | null;
  offlineConsumedSinceRefresh: boolean;
  lastManualAttemptMs: number | null;
  lastManualSucceededAtMs: number | null;
  rejectedStreak: number;
  refreshing: boolean;
  lastAction: string | null;
  lastReason: string | null;
  lastError: string | null;
  persisted: boolean;
  persistedBleInfo: boolean;
}

function defaultMeta(): VaultMeta {
  return {
    hydrated: false,
    hasCache: false,
    fetchedAtMs: null,
    lastAttemptMs: null,
    failCount: 0,
    lastRejectedAtMs: null,
    offlineConsumedSinceRefresh: false,
    lastManualAttemptMs: null,
    lastManualSucceededAtMs: null,
    rejectedStreak: 0,
    refreshing: false,
    lastAction: null,
    lastReason: null,
    lastError: null,
    persisted: false,
    persistedBleInfo: false,
  };
}

function cloneMeta(meta: VaultMeta): VaultMeta {
  return { ...meta };
}

function keyOf(uid: string | number, vin: string): string {
  return JSON.stringify([String(uid), vin]);
}

function storeUidOf(uid: string | number): string {
  return String(uid);
}

function materialSnapshotsEqual(
  a: BleV2MaterialSnapshot | null,
  b: BleV2MaterialSnapshot | null,
): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  if (a.cardNo !== b.cardNo) return false;
  const av = a.verifyCode;
  const bv = b.verifyCode;
  if ((av === null) !== (bv === null)) return false;
  if (av && bv && (av.code !== bv.code || (av.index ?? null) !== (bv.index ?? null))) return false;
  if (a.authDataList.length !== b.authDataList.length) return false;
  for (let i = 0; i < a.authDataList.length; i += 1) {
    if (a.authDataList[i] !== b.authDataList[i]) return false;
  }
  if (a.consumedDigests.length !== b.consumedDigests.length) return false;
  for (let i = 0; i < a.consumedDigests.length; i += 1) {
    if (a.consumedDigests[i] !== b.consumedDigests[i]) return false;
  }
  return true;
}

export class BleV2VaultCoordinator {
  private readonly store: BleV2VaultStore;
  private readonly materials: BleV2MaterialService;
  private readonly contexts: BleV2ContextStore;
  private readonly lock: KeyedSerialLock;
  private readonly fetchContext: (account: string, vin: string) => Promise<BleV2Context>;
  private readonly getGeneration: () => BleV2Generation;
  private readonly now: () => number;
  private readonly requirePersistence: boolean;
  private readonly diagnostic?: (line: string) => void;
  private readonly onChange?: () => void;
  private readonly onContextActivated?: (uid: string, vin: string, context: BleV2Context) => void | Promise<void>;
  private online: boolean;

  private readonly meta = new Map<string, VaultMeta>();
  private readonly hydrated = new Set<string>();
  private readonly hydrateInflight = new Map<string, Promise<BleV2VaultRecord | null>>();
  private readonly refreshInflight = new Map<string, Promise<BleV2RefreshOutcome>>();
  private readonly inFlightWrites = new Map<string, number>();
  private readonly keyEpochs = new Map<string, number>();
  private readonly clearAccountChains = new Map<string, Promise<BleV2ClearAccountResult>>();
  private readonly accountClearBarriers = new Map<string, Promise<void>>();
  private readonly accountClearBarrierReleases = new Map<string, () => void>();
  private readonly listeners = new Set<() => void>();

  constructor(deps: BleV2CoordinatorDependencies) {
    this.store = deps.store;
    this.materials = deps.materials;
    this.contexts = deps.contexts;
    this.lock = deps.lock;
    this.fetchContext = deps.fetchContext;
    this.getGeneration = deps.getGeneration;
    this.now = deps.now ?? Date.now;
    this.requirePersistence = deps.requirePersistence !== false;
    this.diagnostic = deps.diagnostic;
    this.onChange = deps.onChange;
    this.onContextActivated = deps.onContextActivated;
    this.online = deps.online !== false;
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  isOnline(): boolean {
    return this.online;
  }

  /**
   * 同步联网状态；离线切在线且带上当前目标时按 `network_online` 触发一次刷新（不新增定时器）。
   */
  setNetworkAvailable(
    available: boolean,
    target?: { uid?: string | number; vin?: string },
  ): Promise<BleV2RefreshOutcome> | null {
    const wasOnline = this.online;
    this.online = available;
    this.notify();
    if (available && !wasOnline && target?.uid !== undefined && target.vin) {
      return this.maybeRefresh(target.uid, target.vin, 'network_online');
    }
    return null;
  }

  /** 离线冷启动/切车/prepare 前装载加密 Vault：校验并导入 bleInfo + 材料快照 + 元数据。 */
  async hydrate(uid: string | number, vin: string): Promise<BleV2VaultRecord | null> {
    const account = storeUidOf(uid);
    const key = keyOf(account, vin);
    const existing = this.hydrateInflight.get(key);
    if (existing) return existing;
    const gen = this.snapshotGeneration();
    const epoch = this.keyEpochFor(key);
    // P1-2：同 uid 新会话的 hydrate 必须先等待旧清理屏障结束，再触碰内存或磁盘。
    const task = (async () => {
      await this.awaitAccountClearBarrier(account);
      return this.lock.run(key, async () => {
        if (this.hydrated.has(key)) return null;
        if (this.isStale(gen, epoch, key)) return null;
        const record = await this.store.load(account, vin);
        if (this.isStale(gen, epoch, key)) return null;
        return this.applyHydratedRecord(account, vin, record);
      });
    })();
    let tracked!: Promise<BleV2VaultRecord | null>;
    tracked = task.finally(() => {
      if (this.hydrateInflight.get(key) === tracked) this.hydrateInflight.delete(key);
      this.notify();
    });
    this.hydrateInflight.set(key, tracked);
    return tracked;
  }

  /**
   * 鉴权取值：只读 verifyCode，绝不消耗 authData（修复原 authMaterialFor 白耗缺陷）。
   * 内存缺 verifyCode 时先 hydrate Vault；仍缺且在线时只做不消耗材料的准备/拉取。
   */
  async authVerifyCode(uid: string | number, vin: string): Promise<string> {
    const account = storeUidOf(uid);
    let code = this.materials.peekVerifyCode(account, vin)?.code;
    if (!code) {
      await this.hydrate(account, vin);
      code = this.materials.peekVerifyCode(account, vin)?.code;
    }
    if (!code && this.online) {
      await this.materials.prepare(account, vin);
      code = this.materials.peekVerifyCode(account, vin)?.code;
    }
    if (!code) {
      throw new Error('离线蓝牙凭证不可用，请联网刷新后重试');
    }
    return code;
  }

  /**
   * 写帧前原子扣减并等待落盘确认；返回的材料已从队列移除且不可重放。
   * 锁在此方法返回前释放，绝不跨 BLE 射频 IO 持有。
   */
  async prepareWrite(uid: string | number, vin: string): Promise<BleV2WriteCommit> {
    const account = storeUidOf(uid);
    const key = keyOf(account, vin);
    const gen = this.snapshotGeneration();
    const epoch = this.keyEpochFor(key);
    await this.awaitAccountClearBarrier(account);
    if (this.isStale(gen, epoch, key)) {
      throw new Error('BLE V2 state changed before material take');
    }
    const commit = await this.lock.run(key, async () => {
      if (this.isStale(gen, epoch, key)) {
        throw new Error('BLE V2 state changed before material take');
      }
      await this.hydrateUnlocked(account, vin);
      if (this.isStale(gen, epoch, key)) {
        throw new Error('BLE V2 state changed before material take');
      }
      let material: BleV2Material | null = null;
      let freshOnlineFetch = false;
      material = this.materials.consumeNext(account, vin);
      if (!material) {
        if (!this.online) {
          throw this.offlineMaterialError(this.materials.remaining(account, vin));
        }
        material = await this.materials.take(account, vin);
        freshOnlineFetch = true;
      }

      const meta = this.ensureMeta(key);
      const previous = cloneMeta(meta);
      const previousOfflineFlag = meta.offlineConsumedSinceRefresh;
      if (freshOnlineFetch) {
        const nowMs = this.now();
        meta.fetchedAtMs = nowMs;
        meta.lastAttemptMs = nowMs;
        meta.failCount = 0;
        meta.offlineConsumedSinceRefresh = false;
        meta.lastRejectedAtMs = null;
        meta.rejectedStreak = 0;
      }
      if (!this.online) meta.offlineConsumedSinceRefresh = true;
      meta.hydrated = true;
      meta.hasCache = true;
      meta.lastAction = 'consume';
      meta.lastReason = freshOnlineFetch ? 'online_fetch' : this.online ? 'online_cached' : 'offline';
      meta.lastError = null;
      this.hydrated.add(key);

      const record = this.buildRecord(account, vin, meta);
      const saved = await this.store.save(record);
      if (!saved && this.requirePersistence) {
        material.release();
        Object.assign(meta, previous);
        this.notify();
        throw new Error('本地离线蓝牙凭证保存失败，已取消本次蓝牙指令');
      }

      const restoreOfflineFlag = freshOnlineFetch ? false : previousOfflineFlag;
      const result: BleV2WriteCommit = {
        material,
        uid: account,
        vin,
        offline: !this.online,
        remainingAfter: this.materials.remaining(account, vin),
        offlineConsumedBefore: restoreOfflineFlag,
        releaseOnZeroWrite: () => this.releaseOnZeroWrite(result),
      };
      this.emitDiag('consume', meta.lastReason, saved || !this.requirePersistence,
        this.materials.remaining(account, vin));
      this.notify();
      return result;
    });
    this.notify();
    return commit;
  }

  /**
   * 失败路径统一裁决：写前零写帧才归还队首并落盘；只要发过写帧（writesAfter !==
   * writesBefore）绝不归还（防重放红线）。
   */
  async handleWriteFailure(
    commit: BleV2WriteCommit,
    writesBefore: number | undefined,
    writesAfter: number,
  ): Promise<void> {
    if (writesBefore !== undefined && writesAfter !== writesBefore) {
      commit.material.confirmSent();
      return;
    }
    await commit.releaseOnZeroWrite();
  }

  /** 写帧期间标记（按 uid+vin），刷新策略据此 downgrade replace → append。 */
  beginWrite(uid: string | number, vin: string): void {
    const key = keyOf(uid, vin);
    this.inFlightWrites.set(key, (this.inFlightWrites.get(key) ?? 0) + 1);
  }

  endWrite(uid: string | number, vin: string): void {
    const key = keyOf(uid, vin);
    const current = this.inFlightWrites.get(key) ?? 0;
    if (current <= 1) this.inFlightWrites.delete(key);
    else this.inFlightWrites.set(key, current - 1);
  }

  /** 在线 prepareV2 成功后落盘最新完整记录；等待 save()===true 后才提交新快照。 */
  async recordPrepareSuccess(
    uid: string | number,
    vin: string,
    flags: {
      freshContext: boolean;
      freshMaterial: boolean;
      context?: BleV2Context;
      materialIncoming?: BleV2MaterialIncoming;
    },
  ): Promise<BleV2PrepareOutcome> {
    const account = storeUidOf(uid);
    const key = keyOf(account, vin);
    const gen = this.snapshotGeneration();
    const epoch = this.keyEpochFor(key);
    await this.awaitAccountClearBarrier(account);
    let outcome: BleV2PrepareOutcome = { ok: false, reason: 'stale' };
    await this.lock.run(key, async () => {
      if (this.isStale(gen, epoch, key)) {
        outcome = { ok: false, reason: 'stale' };
        return;
      }
      const meta = this.ensureMeta(key);
      const previous = cloneMeta(meta);
      const pureCache = !flags.freshContext && !flags.freshMaterial;
      if (pureCache) {
        meta.hydrated = true;
        this.hydrated.add(key);
        // 纯缓存命中只记录展示状态，绝不重置 failCount/lastAttemptMs/离线消费/新鲜度/拒收时间。
        meta.lastAction = 'prepare';
        meta.lastReason = 'cached';
        const needsSave = !meta.persisted || !meta.persistedBleInfo;
        let savedOk = true;
        if (needsSave) {
          const record = this.buildRecord(account, vin, meta);
          savedOk = await this.store.save(record);
          if (this.isStale(gen, epoch, key)) {
            outcome = { ok: false, reason: 'stale' };
            return;
          }
          if (savedOk) {
            meta.persisted = true;
            meta.persistedBleInfo = record.bleInfo !== null;
            meta.lastError = null;
          } else {
            meta.lastError = 'save_failed';
          }
        } else {
          meta.lastError = null;
        }
        const ok = savedOk || !this.requirePersistence;
        this.emitDiag('prepare', 'cached', ok, this.materials.remaining(account, vin));
        outcome = ok ? { ok: true } : { ok: false, reason: 'save_failed' };
        return;
      }
      const nowMs = this.now();
      const contextCandidate = !flags.freshContext
        ? undefined
        : flags.context && isValidBleV2Context(flags.context) && flags.context.vin === vin
          ? flags.context
          : this.contexts.get(account, vin);
      if (flags.freshContext && !contextCandidate) {
        outcome = { ok: false, reason: 'stale' };
        return;
      }
      let materialCandidate: BleV2MaterialSnapshot | undefined;
      let materialIncoming: BleV2MaterialIncoming | undefined;
      let commitMaterial = false;
      if (flags.freshMaterial) {
        if (flags.materialIncoming) {
          const built = this.materials.buildRefreshCandidate(account, vin, flags.materialIncoming, 'replace');
          if (!built.ok) {
            this.markPrepareFailureLatest(meta, {
              reason: 'online_fetch',
              error: 'empty_after_dedupe',
              nowMs: this.now(),
            });
            this.emitDiag('prepare', 'online_fetch', false, this.materials.remaining(account, vin));
            outcome = { ok: false, reason: 'empty_after_dedupe' };
            return;
          }
          materialCandidate = built.snapshot;
          materialIncoming = flags.materialIncoming;
          commitMaterial = true;
        } else {
          // 兼容旧调用：无候选入参时按当前内存快照落盘，不额外改活动队列。
          materialCandidate = this.materials.exportSnapshot(account, vin) ?? undefined;
        }
      }
      const next = cloneMeta(previous);
      next.hydrated = true;
      next.lastAttemptMs = nowMs;
      next.failCount = 0;
      next.offlineConsumedSinceRefresh = false;
      if (flags.freshMaterial) {
        next.fetchedAtMs = nowMs;
        next.lastRejectedAtMs = null;
        next.rejectedStreak = 0;
      }
      next.hasCache = true;
      next.lastAction = 'prepare';
      next.lastReason = flags.freshMaterial ? 'online_fetch' : 'bleinfo_fetch';
      next.lastError = null;
      const record = this.buildRecord(account, vin, next, contextCandidate, materialCandidate);
      const saved = await this.store.save(record);
      if (this.isStale(gen, epoch, key)) {
        outcome = { ok: false, reason: 'stale' };
        return;
      }
      if (!saved && this.requirePersistence) {
        // 候选尚未提交到活动队列/上下文：失败只更新最新失败计数，不碰旧快照与旧冷却。
        this.markPrepareFailureLatest(meta, {
          reason: next.lastReason,
          error: 'save_failed',
          nowMs: this.now(),
        });
        this.emitDiag('prepare', next.lastReason, false, this.materials.remaining(account, vin));
        outcome = { ok: false, reason: 'save_failed' };
        return;
      }
      if (commitMaterial && materialIncoming && materialCandidate) {
        this.materials.commitRefreshCandidate(account, vin, materialIncoming, 'replace', materialCandidate);
      }
      if (contextCandidate) this.contexts.importContext(account, vin, contextCandidate);
      Object.assign(meta, next);
      this.hydrated.add(key);
      meta.persisted = true;
      meta.persistedBleInfo = record.bleInfo !== null;
      this.emitDiag('prepare', next.lastReason, true, this.materials.remaining(account, vin));
      outcome = { ok: true };
    });
    this.notify();
    return outcome;
  }

  private markPrepareFailureLatest(
    meta: VaultMeta,
    opts: { reason: string; error: string; nowMs: number },
  ): void {
    meta.hydrated = meta.hydrated || meta.hasCache;
    meta.failCount = meta.failCount + 1;
    meta.lastAttemptMs = opts.nowMs;
    meta.lastAction = 'prepare';
    meta.lastReason = opts.reason;
    meta.lastError = opts.error;
  }

  /** 车端认证/指令拒收：累计连续拒收次数并持久化 lastRejectedAtMs。 */
  async recordRejection(uid: string | number, vin: string): Promise<void> {
    const account = storeUidOf(uid);
    const key = keyOf(account, vin);
    const gen = this.snapshotGeneration();
    const epoch = this.keyEpochFor(key);
    await this.awaitAccountClearBarrier(account);
    await this.lock.run(key, async () => {
      if (this.isStale(gen, epoch, key)) return;
      await this.hydrateUnlocked(account, vin);
      if (this.isStale(gen, epoch, key)) return;
      const meta = this.ensureMeta(key);
      meta.rejectedStreak += 1;
      meta.lastRejectedAtMs = this.now();
      meta.hydrated = true;
      this.hydrated.add(key);
      const hasData = meta.hasCache
        || this.materials.exportSnapshot(account, vin) !== null
        || this.contexts.get(account, vin) !== undefined;
      if (hasData) {
        meta.hasCache = true;
        const saved = await this.store.save(this.buildRecord(account, vin, meta));
        if (this.isStale(gen, epoch, key)) return;
        if (saved) {
          meta.persisted = true;
          meta.persistedBleInfo = this.contexts.get(account, vin) !== undefined;
        }
      }
      this.emitDiag('rejection', 'car_rejected', true, this.materials.remaining(account, vin));
    });
    this.notify();
  }

  /** 兼容既有调用名。 */
  noteRejection(uid: string | number, vin: string): Promise<void> {
    return this.recordRejection(uid, vin);
  }

  /** 任何 200 ACK 或在线刷新成功清零连续拒收计数。 */
  noteAckSuccess(uid: string | number, vin: string): void {
    const key = keyOf(uid, vin);
    const meta = this.meta.get(key);
    if (!meta || meta.rejectedStreak === 0) return;
    meta.rejectedStreak = 0;
    this.notify();
  }

  /**
   * 低频智能刷新：纯策略驱动，单飞 + 代次/epoch 围栏；离线直接返回 offline 不发 HTTP。
   */
  async maybeRefresh(
    uid: string | number,
    vin: string,
    trigger: BleV2RefreshTrigger,
  ): Promise<BleV2RefreshOutcome> {
    const key = keyOf(uid, vin);
    const existing = this.refreshInflight.get(key);
    if (existing) return existing;
    let tracked!: Promise<BleV2RefreshOutcome>;
    tracked = this.doRefresh(uid, vin, trigger).finally(() => {
      if (this.refreshInflight.get(key) === tracked) this.refreshInflight.delete(key);
      this.notify();
    });
    this.refreshInflight.set(key, tracked);
    this.notify();
    return tracked;
  }

  /** 当前车辆保险库展示视图（只暴露计数/时间/状态，不暴露任何材料内容）。 */
  getView(uid: string | number, vin: string): BleV2VaultView {
    const key = keyOf(uid, vin);
    const account = storeUidOf(uid);
    const meta = this.meta.get(key);
    const hasCache = meta?.hasCache === true;
    const remaining = hasCache ? this.materials.remaining(account, vin) : null;
    const nowMs = this.now();
    const lastManualAttemptMs = meta?.lastManualAttemptMs ?? null;
    const lastManualSucceededAtMs = meta?.lastManualSucceededAtMs ?? null;
    const manualCooldownMs = lastManualAttemptMs !== null
      ? Math.max(0, BLE_V2_MANUAL_DEBOUNCE_MS - Math.max(0, nowMs - lastManualAttemptMs))
      : 0;
    const rejectedStreak = meta?.rejectedStreak ?? 0;
    let hint: string | null = null;
    if (!this.online && hasCache && remaining === 0) {
      hint = BLE_V2_OFFLINE_EXHAUSTED_MESSAGE;
    } else if (!this.online && rejectedStreak >= 2) {
      hint = BLE_V2_OFFLINE_REJECTED_MESSAGE;
    }
    return {
      hasCache,
      remaining,
      fetchedAtMs: meta?.fetchedAtMs ?? null,
      online: this.online,
      refreshing: (meta?.refreshing ?? false) || this.refreshInflight.has(key),
      manualLastAttemptMs: lastManualAttemptMs,
      manualLastSucceededAtMs: lastManualSucceededAtMs,
      manualCooldownMs,
      manualInDebounce: manualCooldownMs > 0,
      rejectedStreak,
      hint,
      lastAction: meta?.lastAction ?? null,
      lastReason: meta?.lastReason ?? null,
    };
  }

  /** 设置页「清除本地凭证」：只删当前 (uid, vin)，不影响同账号他车。 */
  async clearVehicle(uid: string | number, vin: string): Promise<boolean> {
    const account = storeUidOf(uid);
    const key = keyOf(account, vin);
    this.bumpKeyEpoch(key);
    await this.awaitAccountClearBarrier(account);
    const deleted = await this.lock.run(key, async () => {
      const ok = await this.store.delete(account, vin);
      this.contexts.clear?.(account, vin);
      this.materials.importSnapshot(account, vin, {
        cardNo: null,
        verifyCode: null,
        authDataList: [],
        consumedDigests: [],
      });
      this.meta.delete(key);
      this.hydrated.delete(key);
      this.refreshInflight.delete(key);
      this.hydrateInflight.delete(key);
      this.inFlightWrites.delete(key);
      this.emitDiag('clear_vehicle', 'manual_clear', ok, 0);
      return ok;
    });
    this.notify();
    return deleted;
  }

  /** 登出/被踢：按 uid 串行化彻底擦除（先作废/排空每车锁，再调原生删除，失败返回 ok:false）。 */
  async clearAccount(uid: string | number, targetEpoch?: number): Promise<BleV2ClearAccountResult> {
    const account = storeUidOf(uid);
    // P1-2：targetEpoch 必须在入队时立刻固定，绝不在等待前序清理完成后才读取。
    const epoch = targetEpoch ?? this.currentSessionEpoch();
    let barrier = this.accountClearBarriers.get(account);
    if (!barrier) {
      let release!: () => void;
      barrier = new Promise<void>((resolve) => { release = resolve; });
      this.accountClearBarriers.set(account, barrier);
      this.accountClearBarrierReleases.set(account, release);
    }
    const previous = this.clearAccountChains.get(account) ?? Promise.resolve({ ok: true, count: 0 });
    const run = previous.catch(() => ({ ok: false, count: 0 }))
      .then(() => this.clearAccountSerialized(account, epoch));
    this.clearAccountChains.set(account, run);
    try {
      return await run;
    } finally {
      // 只有队列中最后一条清理完成时才释放该 uid 的统一屏障，确保新会话等待全部旧清理结束。
      if (this.clearAccountChains.get(account) === run) {
        this.clearAccountChains.delete(account);
        if (this.accountClearBarriers.get(account) === barrier) {
          this.accountClearBarriers.delete(account);
          const release = this.accountClearBarrierReleases.get(account);
          this.accountClearBarrierReleases.delete(account);
          release?.();
        }
      }
    }
  }

  private async clearAccountSerialized(account: string, targetEpoch: number): Promise<BleV2ClearAccountResult> {
    // 仅在当前会话代次仍等于入队固定代次时清理内存；已重登的新会话绝不能被误清。
    if (this.currentSessionEpoch() === targetEpoch) this.clearAccountMemory(account);
    try {
      await this.lock.drainAccount?.(account);
    } catch {
      // 排空失败不阻断账号清理，继续执行原生删除与内存清理。
    }
    // 排空后再清一次，防止在途续段在首轮清理后重新写回内存状态（同样只匹配固定代次）。
    if (this.currentSessionEpoch() === targetEpoch) this.clearAccountMemory(account);
    const result = await this.store.clearAccountWithResult(account);
    this.emitDiag('clear_account', result.ok ? 'logout_or_invalidated' : 'native_delete_failed', result.ok, 0);
    this.notify();
    return result;
  }

  private async awaitAccountClearBarrier(account: string): Promise<void> {
    const barrier = this.accountClearBarriers.get(account);
    if (barrier) await barrier;
  }

  private currentSessionEpoch(): number {
    return this.getGeneration().sessionEpoch ?? 0;
  }

  private clearAccountMemory(account: string): void {
    const keys = new Set<string>([
      ...this.meta.keys(),
      ...this.hydrated,
      ...this.refreshInflight.keys(),
      ...this.hydrateInflight.keys(),
      ...this.inFlightWrites.keys(),
    ]);
    for (const key of keys) {
      let parsed: [string, string];
      try {
        parsed = JSON.parse(key) as [string, string];
      } catch {
        continue;
      }
      if (parsed[0] !== account) continue;
      const vin = parsed[1];
      this.bumpKeyEpoch(key);
      this.contexts.clear?.(account, vin);
      this.materials.importSnapshot(account, vin, {
        cardNo: null,
        verifyCode: null,
        authDataList: [],
        consumedDigests: [],
      });
      this.meta.delete(key);
      this.hydrated.delete(key);
      this.refreshInflight.delete(key);
      this.hydrateInflight.delete(key);
      this.inFlightWrites.delete(key);
    }
  }

  /** 账号切换（不删 Vault 文件）：清空全部内存元数据/单飞并作废在途刷新。 */
  resetMemory(): void {
    for (const key of new Set([
      ...this.meta.keys(),
      ...this.hydrated,
      ...this.refreshInflight.keys(),
      ...this.hydrateInflight.keys(),
      ...this.inFlightWrites.keys(),
    ])) {
      this.bumpKeyEpoch(key);
    }
    this.meta.clear();
    this.hydrated.clear();
    this.refreshInflight.clear();
    this.hydrateInflight.clear();
    this.inFlightWrites.clear();
    this.notify();
  }

  private async doRefresh(
    uid: string | number,
    vin: string,
    trigger: BleV2RefreshTrigger,
  ): Promise<BleV2RefreshOutcome> {
    const account = storeUidOf(uid);
    const key = keyOf(account, vin);
    const gen = this.snapshotGeneration();
    const epoch = this.keyEpochFor(key);
    // P1-2：刷新在触碰内存/拉取与落盘前等待同 uid 旧清理屏障。
    await this.awaitAccountClearBarrier(account);
    if (this.isStale(gen, epoch, key)) {
      return this.skippedOutcome(trigger === 'manual' ? 'manual_debounce' : 'fresh', true);
    }
    if (!this.hydrated.has(key)) {
      await this.hydrate(account, vin);
    }
    if (this.isStale(gen, epoch, key)) {
      return this.skippedOutcome(trigger === 'manual' ? 'manual_debounce' : 'fresh', true);
    }
    const meta = this.ensureMeta(key);
    const nowMs = this.now();
    const remaining = this.materials.remaining(account, vin);
    const hasBleInfo = this.contexts.get(account, vin) !== undefined;
    const hasVerifyCode = this.materials.peekVerifyCode(account, vin) !== null;
    const decision = decideBleV2Refresh({
      remaining,
      hasBleInfo,
      hasVerifyCode,
      fetchedAtMs: meta.fetchedAtMs,
      lastAttemptMs: meta.lastAttemptMs,
      failCount: meta.failCount,
      lastRejectedAtMs: meta.lastRejectedAtMs,
      offlineConsumedSinceRefresh: meta.offlineConsumedSinceRefresh,
      lastManualAttemptMs: meta.lastManualAttemptMs,
      online: this.online,
      hasInFlightBleWrite: this.hasInFlightWrite(account, vin),
      trigger,
      nowMs,
    });
    if (decision.action === 'none') {
      this.emitDiag('none', decision.reason, true, remaining, trigger);
      return { decision, attempted: false, ok: true };
    }

    meta.refreshing = true;
    meta.lastAction = decision.action;
    meta.lastReason = decision.reason;
    if (trigger === 'manual') meta.lastManualAttemptMs = nowMs;
    this.notify();

    // 在线刷新（含 append）同步刷新 bleInfo 拓扑，以便 MAC 变更及时同步到 holdTarget。
    let incoming: BleV2MaterialIncoming;
    let fetchedContext: BleV2Context | undefined;
    try {
      const [ctx, material] = await Promise.all([
        this.fetchContext(account, vin),
        this.materials.prepareAppend(account, vin),
      ]);
      fetchedContext = ctx;
      incoming = material;
    } catch {
      return this.finishRefreshFailure(uid, vin, trigger, decision, gen, epoch, nowMs);
    }

    if (this.isStale(gen, epoch, key)) {
      const staleMeta = this.ensureMeta(key);
      staleMeta.refreshing = false;
      this.emitDiag(decision.action, decision.reason, false,
        this.materials.remaining(account, vin), trigger);
      this.notify();
      return { decision, attempted: true, ok: false, discarded: true, reason: 'stale' };
    }

    let activatedContext: BleV2Context | undefined;
    const outcome = await this.lock.run(key, async (): Promise<BleV2RefreshOutcome> => {
      const current = this.ensureMeta(key);
      if (this.isStale(gen, epoch, key)) {
        current.refreshing = false;
        return { decision, attempted: true, ok: false, discarded: true, reason: 'stale' };
      }
      const latest = cloneMeta(current);
      const contextToApply = fetchedContext && isValidBleV2Context(fetchedContext)
        ? fetchedContext : undefined;
      const mode: 'append' | 'replace' =
        decision.action === 'replace' && !this.hasInFlightWrite(account, vin) ? 'replace' : 'append';
      // 候选隔离：仅在内存副本计算合并结果，save() 成功前绝不改活动队列/上下文。
      const candidate = this.materials.buildRefreshCandidate(account, vin, incoming, mode);
      if (!candidate.ok) {
        this.markRefreshFailureLatest(current, {
          action: decision.action,
          reason: decision.reason,
          error: 'empty_after_dedupe',
          trigger,
          attemptMs: nowMs,
        });
        await this.persistFailureMeta(account, vin, current);
        this.emitDiag(decision.action, 'empty_after_dedupe', false,
          this.materials.remaining(account, vin), trigger);
        return { decision, attempted: true, ok: false, reason: 'empty_after_dedupe' };
      }
      const doneAt = this.now();
      const nextMeta = cloneMeta(latest);
      nextMeta.fetchedAtMs = doneAt;
      nextMeta.lastAttemptMs = doneAt;
      nextMeta.failCount = 0;
      nextMeta.offlineConsumedSinceRefresh = false;
      nextMeta.lastRejectedAtMs = null;
      nextMeta.rejectedStreak = 0;
      nextMeta.hydrated = true;
      nextMeta.hasCache = true;
      nextMeta.refreshing = false;
      nextMeta.lastAction = mode;
      nextMeta.lastReason = decision.reason;
      nextMeta.lastError = null;
      if (trigger === 'manual') {
        nextMeta.lastManualAttemptMs = nowMs;
        nextMeta.lastManualSucceededAtMs = doneAt;
      }
      const record = this.buildRecord(account, vin, nextMeta, contextToApply, candidate.snapshot);
      const saved = await this.store.save(record);
      if (this.isStale(gen, epoch, key)) {
        current.refreshing = false;
        return { decision, attempted: true, ok: false, discarded: true, reason: 'stale' };
      }
      if (!saved && this.requirePersistence) {
        // 保存失败：活动队列/上下文完全未动，仅按最新 meta 记录失败退避。
        this.markRefreshFailureLatest(current, {
          action: decision.action,
          reason: decision.reason,
          error: 'save_failed',
          trigger,
          attemptMs: nowMs,
        });
        await this.persistFailureMeta(account, vin, current);
        this.emitDiag(mode, decision.reason, false,
          this.materials.remaining(account, vin), trigger);
        return { decision, attempted: true, ok: false, mode, reason: 'save_failed' };
      }
      const committed = this.materials.commitRefreshCandidate(account, vin, incoming, mode, candidate.snapshot);
      if (!committed.ok) {
        this.markRefreshFailureLatest(current, {
          action: decision.action,
          reason: decision.reason,
          error: 'empty_after_dedupe',
          trigger,
          attemptMs: nowMs,
        });
        await this.persistFailureMeta(account, vin, current);
        this.emitDiag(mode, 'empty_after_dedupe', false,
          this.materials.remaining(account, vin), trigger);
        return { decision, attempted: true, ok: false, mode, reason: 'empty_after_dedupe' };
      }
      Object.assign(current, nextMeta);
      this.hydrated.add(key);
      if (contextToApply) this.contexts.importContext(account, vin, contextToApply);
      current.persisted = true;
      current.persistedBleInfo = record.bleInfo !== null;
      activatedContext = contextToApply;
      this.emitDiag(mode, decision.reason, true, this.materials.remaining(account, vin), trigger);
      return { decision, attempted: true, ok: true, mode };
    });
    if (outcome.ok && activatedContext && this.onContextActivated && !this.isStale(gen, epoch, key)) {
      try {
        await this.onContextActivated(account, vin, activatedContext);
      } catch {
        // 激活失败不回滚已落盘快照。
      }
    }
    this.notify();
    return outcome;
  }

  private markRefreshFailureLatest(
    meta: VaultMeta,
    opts: {
      action: string;
      reason: string;
      error: string;
      trigger: BleV2RefreshTrigger;
      attemptMs?: number;
    },
  ): void {
    // P1-8：只更新失败计数/尝试时间/错误状态，保留拉取期间并发写入的最新
    // lastRejectedAtMs / offlineConsumedSinceRefresh / fetchedAtMs 等字段。
    meta.refreshing = false;
    meta.failCount = meta.failCount + 1;
    meta.lastAttemptMs = this.now();
    meta.lastError = opts.error;
    meta.lastAction = opts.action;
    meta.lastReason = opts.reason;
    if (opts.trigger === 'manual' && opts.attemptMs !== undefined) {
      meta.lastManualAttemptMs = opts.attemptMs;
    }
    if (meta.hasCache) meta.hydrated = true;
  }

  private async persistFailureMeta(account: string, vin: string, meta: VaultMeta): Promise<void> {
    if (!meta.hasCache) return;
    meta.hydrated = true;
    await this.store.save(this.buildRecord(account, vin, meta)).catch(() => false);
  }

  private async finishRefreshFailure(
    uid: string | number,
    vin: string,
    trigger: BleV2RefreshTrigger,
    decision: BleV2RefreshDecision,
    gen: BleV2Generation,
    epoch: number,
    attemptMs: number,
  ): Promise<BleV2RefreshOutcome> {
    const account = storeUidOf(uid);
    const key = keyOf(account, vin);
    if (this.isStale(gen, epoch, key)) {
      const meta = this.ensureMeta(key);
      meta.refreshing = false;
      this.emitDiag(decision.action, decision.reason, false,
        this.materials.remaining(account, vin), trigger);
      this.notify();
      return { decision, attempted: true, ok: false, discarded: true, reason: 'stale' };
    }
    const outcome = await this.lock.run(key, async (): Promise<BleV2RefreshOutcome> => {
      const meta = this.ensureMeta(key);
      if (this.isStale(gen, epoch, key)) {
        meta.refreshing = false;
        return { decision, attempted: true, ok: false, discarded: true, reason: 'stale' };
      }
      this.markRefreshFailureLatest(meta, {
        action: decision.action,
        reason: decision.reason,
        error: 'fetch_failed',
        trigger,
        attemptMs,
      });
      await this.persistFailureMeta(account, vin, meta);
      this.emitDiag(decision.action, decision.reason, false,
        this.materials.remaining(account, vin), trigger);
      return { decision, attempted: true, ok: false };
    });
    this.notify();
    return outcome;
  }

  private async hydrateUnlocked(
    uid: string | number,
    vin: string,
  ): Promise<BleV2VaultRecord | null> {
    const account = storeUidOf(uid);
    const key = keyOf(account, vin);
    if (this.hydrated.has(key)) return null;
    const record = await this.store.load(account, vin);
    return this.applyHydratedRecord(account, vin, record);
  }

  private applyHydratedRecord(
    uid: string | number,
    vin: string,
    record: BleV2VaultRecord | null,
  ): BleV2VaultRecord | null {
    const account = storeUidOf(uid);
    const key = keyOf(account, vin);
    const meta = this.ensureMeta(key);
    if (!record) {
      meta.hydrated = true;
      meta.hasCache = false;
      this.hydrated.add(key);
      this.notify();
      return null;
    }
    if (record.bleInfo && isValidBleV2Context(record.bleInfo) && record.bleInfo.vin === vin) {
      this.contexts.importContext(account, vin, record.bleInfo);
    }
    this.materials.importSnapshot(account, vin, {
      cardNo: record.cardNo,
      verifyCode: record.verifyCode,
      authDataList: record.authDataList,
      consumedDigests: record.consumedDigests,
    });
    meta.hydrated = true;
    meta.hasCache = true;
    meta.fetchedAtMs = record.fetchedAtMs;
    meta.lastAttemptMs = record.lastAttemptMs;
    meta.failCount = record.failCount;
    meta.lastRejectedAtMs = record.lastRejectedAtMs;
    meta.offlineConsumedSinceRefresh = record.offlineConsumedSinceRefresh;
    meta.rejectedStreak = 0;
    meta.refreshing = false;
    meta.lastError = null;
    meta.persisted = true;
    meta.persistedBleInfo = record.bleInfo !== null;
    this.hydrated.add(key);
    this.emitDiag('hydrate', 'vault_loaded', true, this.materials.remaining(account, vin));
    this.notify();
    return record;
  }

  private async releaseOnZeroWrite(commit: BleV2WriteCommit): Promise<void> {
    const key = keyOf(commit.uid, commit.vin);
    await this.awaitAccountClearBarrier(commit.uid);
    await this.lock.run(key, async () => {
      const before = this.materials.exportSnapshot(commit.uid, commit.vin);
      commit.material.release();
      const after = this.materials.exportSnapshot(commit.uid, commit.vin);
      // 按实际队列内容/队首是否变化决定落盘：归还后可能因 300 封顶总数不变但队首已换。
      if (materialSnapshotsEqual(before, after)) return;
      const afterRemaining = this.materials.remaining(commit.uid, commit.vin);
      const meta = this.ensureMeta(key);
      meta.offlineConsumedSinceRefresh = commit.offlineConsumedBefore;
      meta.hydrated = true;
      meta.hasCache = true;
      this.hydrated.add(key);
      const saved = await this.store.save(this.buildRecord(commit.uid, commit.vin, meta));
      this.emitDiag('release', 'zero_write', saved || !this.requirePersistence, afterRemaining);
    });
    this.notify();
  }

  private buildRecord(
    account: string,
    vin: string,
    meta: VaultMeta,
    contextOverride?: BleV2Context,
    materialOverride?: BleV2MaterialSnapshot,
  ): BleV2VaultRecord {
    const snapshot = materialOverride ?? this.materials.exportSnapshot(account, vin);
    const context = contextOverride ?? this.contexts.get(account, vin);
    const bleInfo = context && isValidBleV2Context(context) && context.vin === vin
      ? {
          ...context,
          ...(context.slaveMacList !== undefined
            ? { slaveMacList: context.slaveMacList.map(entry => ({ ...entry })) }
            : {}),
        }
      : null;
    return {
      version: 1,
      uid: account,
      vin,
      bleInfo,
      cardNo: snapshot?.cardNo ?? null,
      verifyCode: snapshot?.verifyCode ?? null,
      authDataList: snapshot?.authDataList ?? [],
      consumedDigests: snapshot?.consumedDigests ?? [],
      fetchedAtMs: meta.fetchedAtMs,
      lastAttemptMs: meta.lastAttemptMs,
      failCount: meta.failCount,
      lastRejectedAtMs: meta.lastRejectedAtMs,
      offlineConsumedSinceRefresh: meta.offlineConsumedSinceRefresh,
    };
  }

  private offlineMaterialError(remaining: number): Error {
    const error = new Error(
      remaining === 0 ? BLE_V2_OFFLINE_EXHAUSTED_MESSAGE : '离线蓝牙凭证不可用，请联网刷新后重试',
    );
    error.name = remaining === 0 ? 'BleV2MaterialExhaustedError' : 'BleV2OfflineMaterialError';
    return error;
  }

  private skippedOutcome(
    reason: BleV2RefreshDecision['reason'],
    discarded: boolean,
  ): BleV2RefreshOutcome {
    return {
      decision: { action: 'none', reason, bypassCooldown: false },
      attempted: false,
      ok: false,
      discarded,
    };
  }

  private hasInFlightWrite(uid: string | number, vin: string): boolean {
    return (this.inFlightWrites.get(keyOf(uid, vin)) ?? 0) > 0;
  }

  private ensureMeta(key: string): VaultMeta {
    let meta = this.meta.get(key);
    if (!meta) {
      meta = defaultMeta();
      this.meta.set(key, meta);
    }
    return meta;
  }

  private snapshotGeneration(): BleV2Generation {
    const current = this.getGeneration();
    return {
      accountGeneration: current.accountGeneration,
      vehicleGeneration: current.vehicleGeneration,
    };
  }

  private keyEpochFor(key: string): number {
    return this.keyEpochs.get(key) ?? 0;
  }

  private bumpKeyEpoch(key: string): void {
    this.keyEpochs.set(key, this.keyEpochFor(key) + 1);
  }

  private isStale(gen: BleV2Generation, epoch: number, key: string): boolean {
    const current = this.getGeneration();
    return current.accountGeneration !== gen.accountGeneration
      || current.vehicleGeneration !== gen.vehicleGeneration
      || this.keyEpochFor(key) !== epoch;
  }

  private emitDiag(
    action: string,
    reason: string,
    ok: boolean,
    remaining: number,
    trigger?: BleV2RefreshTrigger,
  ): void {
    if (!this.diagnostic) return;
    const parts = [
      'blevault',
      `action=${action}`,
      `reason=${reason}`,
      `ok=${ok ? '1' : '0'}`,
      `remaining=${remaining}`,
    ];
    if (trigger) parts.push(`trigger=${trigger}`);
    try {
      this.diagnostic(parts.join(' '));
    } catch {
      // 诊断失败绝不影响业务链路。
    }
  }

  private notify(): void {
    try {
      this.onChange?.();
    } catch {
      // UI 监听异常绝不阻断保险库逻辑。
    }
    for (const listener of this.listeners) {
      try {
        listener();
      } catch {
        // 单个监听器异常不影响其他监听器。
      }
    }
  }
}
