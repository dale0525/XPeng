export type BleV2MaterialCall = (path: string, body: unknown) => Promise<unknown>;

export interface BleV2VerifyCode {
  code: string;
  index?: number | null;
}

export interface BleV2Material {
  cardNo: string;
  message: string;
  verifyCode: BleV2VerifyCode;
  /**
   * 归还这条材料到队首（幂等：重复调用只生效一次）。
   *
   * 只应在「一帧写帧都没发出去」时调用：连接没建起来/握手未开始。一旦向车端发出过
   * 任何写帧就绝不能归还——同一材质被重放是安全红线。
   */
  release(): void;
  /** 确认已发过写帧不可归还（幂等）；释放预留容量，防止在途计数永久占用。 */
  confirmSent(): void;
}

/** 离线缓存快照：只含可加密持久化的数据，不含活闭包。 */
export interface BleV2MaterialSnapshot {
  cardNo: string | null;
  verifyCode: BleV2VerifyCode | null;
  authDataList: string[];
  consumedDigests: string[];
}

export interface BleV2MaterialIncoming {
  cardNo?: string | null;
  verifyCode?: BleV2VerifyCode | null;
  authDataList: string[];
}

interface FetchedBleV2Material {
  cardNo: string;
  verifyCode: BleV2VerifyCode;
  authDataList: string[];
}

export type BleV2MaterialRefreshMode = 'append' | 'replace';

export type BleV2MaterialCandidateResult =
  | { ok: true; snapshot: BleV2MaterialSnapshot }
  | { ok: false; reason: 'empty_after_dedupe' };

export const BLE_V2_MAX_AUTH_DATA = 300;
export const BLE_V2_MAX_CONSUMED_DIGESTS = 600;

export class BleV2MaterialExhaustedError extends Error {
  constructor(message = 'BLE V2 material exhausted: no unused material available offline') {
    super(message);
    this.name = 'BleV2MaterialExhaustedError';
  }
}

export function isBleV2MaterialExhaustedError(error: unknown): error is BleV2MaterialExhaustedError {
  return error instanceof BleV2MaterialExhaustedError
    || (error instanceof Error && error.name === 'BleV2MaterialExhaustedError');
}

interface MaterialQueue {
  cardNo: string;
  messages: string[];
  /** 服务端本次下发的 authDataList 总条数（不受消耗影响），仅用于脱敏诊断。 */
  total: number;
  verifyCode: BleV2VerifyCode | null;
}

const authPath = '/digital-key/v1/key/ble/getXpKeyAuthData';
const verifyPath = '/digital-key/v1/key/common/getVerifyCode';

/** Supply HTTP material independently of BLE transport. The injected call returns response data. */
export class BleV2MaterialService {
  private readonly call: BleV2MaterialCall;
  private readonly queues = new Map<string, MaterialQueue>();
  private readonly pending = new Map<string, Promise<void>>();
  private readonly pendingFetches = new Map<string, Promise<FetchedBleV2Material>>();
  private readonly consumed = new Map<string, Set<string>>();
  private readonly consumedDigests = new Map<string, string[]>();
  private readonly queueVersions = new Map<string, number>();
  /** 当前队列版本下已取出但尚未结算（未 release 且未确认不可归还）的材料令牌。 */
  private readonly inFlightTaken = new Map<string, Set<symbol>>();
  private generation = 0;

  constructor(call: BleV2MaterialCall) {
    this.call = call;
  }

  async prepare(accountId: string | number, vin: string): Promise<void> {
    const key = keyOf(accountId, vin);
    const queue = this.queues.get(key);
    if (queue && queue.messages.length > 0 && isValidVerifyCode(queue.verifyCode)) return;
    const current = this.pending.get(key);
    if (current) return current;
    const generation = this.generation;
    const request = this.refill(key, vin, generation);
    this.pending.set(key, request);
    try {
      await request;
    } finally {
      // A reset can already have installed a different request for this account and VIN.
      if (this.pending.get(key) === request) this.pending.delete(key);
    }
  }

  async take(accountId: string | number, vin: string): Promise<BleV2Material> {
    const key = keyOf(accountId, vin);
    const generation = this.generation;
    for (;;) {
      await this.prepare(accountId, vin);
      if (generation !== this.generation) throw new Error('BLE V2 material reset during request');
      const queue = this.queues.get(key);
      if (!queue) continue;
      const material = this.popMaterial(key, queue, true);
      if (material) return material;
    }
  }

  /**
   * 同步弹出队首一条材料，不触发网络补拉；队列未准备好或无有效 verifyCode 时返回 null。
   * 供离线 Vault 消费路径使用，调用方负责先落盘扣减再发 BLE 写帧。
   */
  consumeNext(accountId: string | number, vin: string): BleV2Material | null {
    const key = keyOf(accountId, vin);
    const queue = this.queues.get(key);
    if (!queue || queue.messages.length === 0 || !isValidVerifyCode(queue.verifyCode)) return null;
    return this.popMaterial(key, queue, true);
  }

  /** `consumeNext` 的别名（兼容 3C 命名）。 */
  takePending(accountId: string | number, vin: string): BleV2Material | null {
    return this.consumeNext(accountId, vin);
  }

  /** 只读当前缓存的 verifyCode，绝不消耗 authData（修复 authMaterialFor 白耗）。 */
  peekVerifyCode(accountId: string | number, vin: string): BleV2VerifyCode | null {
    const queue = this.queues.get(keyOf(accountId, vin));
    const verifyCode = queue?.verifyCode;
    return isValidVerifyCode(verifyCode) ? copyVerifyCode(verifyCode) : null;
  }

  /** 当前未消费 authData 剩余条数。 */
  remaining(accountId: string | number, vin: string): number {
    return this.queues.get(keyOf(accountId, vin))?.messages.length ?? 0;
  }

  /** 是否存在有效 verifyCode 且未消费队列非空。 */
  hasMaterial(accountId: string | number, vin: string): boolean {
    const queue = this.queues.get(keyOf(accountId, vin));
    return !!queue && queue.messages.length > 0 && isValidVerifyCode(queue.verifyCode);
  }

  /** 导出深拷贝快照（不含活闭包，用于加密持久化）；当前 key 无缓存时返回 null。 */
  exportSnapshot(accountId: string | number, vin: string): BleV2MaterialSnapshot | null {
    const key = keyOf(accountId, vin);
    const queue = this.queues.get(key);
    if (!queue) return null;
    return {
      cardNo: queue.cardNo.length > 0 ? queue.cardNo : null,
      verifyCode: isValidVerifyCode(queue.verifyCode) ? copyVerifyCode(queue.verifyCode) : null,
      authDataList: [...queue.messages],
      consumedDigests: [...(this.consumedDigests.get(key) ?? [])],
    };
  }

  /**
   * 导入离线缓存快照到内存队列与 consumedDigests。
   * 过滤空串、过滤已消费摘要、队列内部去重、上限 300；consumedDigests 仅保留最近 600 条。
   * 替换当前 key 的批次，递增 queueVersion（旧 release 失效）。
   */
  importSnapshot(accountId: string | number, vin: string, snapshot: BleV2MaterialSnapshot): void {
    if (!record(snapshot)) return;
    const key = keyOf(accountId, vin);
    const digests = sanitizeDigests(snapshot.consumedDigests).slice(-BLE_V2_MAX_CONSUMED_DIGESTS);
    const digestSet = new Set(digests);
    const seen = new Set<string>();
    const messages: string[] = [];
    const list = Array.isArray(snapshot.authDataList) ? snapshot.authDataList : [];
    for (const item of list) {
      if (typeof item !== 'string' || item.length === 0) continue;
      if (seen.has(item)) continue;
      if (digestSet.has(digestAuthData(item))) continue;
      seen.add(item);
      messages.push(item);
      if (messages.length >= BLE_V2_MAX_AUTH_DATA) break;
    }
    const cardNo = typeof snapshot.cardNo === 'string' ? snapshot.cardNo : '';
    const verifyCode = isValidVerifyCode(snapshot.verifyCode) ? copyVerifyCode(snapshot.verifyCode) : null;
    this.queues.set(key, { cardNo, messages, total: messages.length, verifyCode });
    this.consumed.set(key, new Set());
    this.consumedDigests.set(key, digests);
    this.clearInFlight(key);
    this.bumpVersion(key);
  }

  /**
   * 低水位去重追加合并：保留当前未消费有效帧（队首 FIFO 顺序不变），
   * 过滤已消费摘要与当前队列已有项，新消息追加到队尾，总长度封顶 300。
   * 不递增 queueVersion（未替换旧批次，零写帧归还原队首仍安全）。
   */
  appendMerge(accountId: string | number, vin: string, incoming: BleV2MaterialIncoming): void {
    const key = keyOf(accountId, vin);
    this.ensureVersion(key);
    const queue = this.queues.get(key);
    // 预留尚未结算的在途取出容量：这些材料零写帧时可能归还队首，封顶不能把队列顶到 301。
    const limit = Math.max(0, BLE_V2_MAX_AUTH_DATA - this.inFlightCount(key));
    const merged = this.collectUnconsumed(key, incoming?.authDataList, queue ? queue.messages : [], limit);
    const verifyCode = isValidVerifyCode(incoming?.verifyCode) ? copyVerifyCode(incoming.verifyCode) : null;
    const cardNo = typeof incoming?.cardNo === 'string' && incoming.cardNo.length > 0 ? incoming.cardNo : null;
    if (queue) {
      queue.messages = merged;
      if (verifyCode) queue.verifyCode = verifyCode;
      if (cardNo) queue.cardNo = cardNo;
      return;
    }
    this.queues.set(key, {
      cardNo: cardNo ?? '',
      messages: merged,
      total: merged.length,
      verifyCode,
    });
  }

  /**
   * 整批原子替换：过滤空串、重复与已消费摘要（防后端重发旧帧重放）。
   * 若过滤后没有可用条数则拒绝覆盖，保留旧可用队列。
   */
  atomicReplace(
    accountId: string | number,
    vin: string,
    incoming: BleV2MaterialIncoming,
  ): { ok: boolean; reason?: 'empty_after_dedupe' } {
    const key = keyOf(accountId, vin);
    const messages = this.collectUnconsumed(key, incoming?.authDataList, [], BLE_V2_MAX_AUTH_DATA);
    if (messages.length === 0) return { ok: false, reason: 'empty_after_dedupe' };
    const cardNo = typeof incoming?.cardNo === 'string' ? incoming.cardNo : '';
    const verifyCode = isValidVerifyCode(incoming?.verifyCode) ? copyVerifyCode(incoming.verifyCode) : null;
    this.queues.set(key, { cardNo, messages, total: messages.length, verifyCode });
    this.clearInFlight(key);
    this.bumpVersion(key);
    return { ok: true };
  }

  /**
   * 纯计算刷新候选快照：绝不改动活动队列、在途预留、版本或持久化数据。
   * 调用方在 serialLock 内落盘成功后再用 commitRefreshCandidate 提交。
   */
  buildRefreshCandidate(
    accountId: string | number,
    vin: string,
    incoming: BleV2MaterialIncoming,
    mode: BleV2MaterialRefreshMode,
  ): BleV2MaterialCandidateResult {
    const key = keyOf(accountId, vin);
    this.ensureVersion(key);
    const queue = this.queues.get(key);
    const consumedDigests = [...(this.consumedDigests.get(key) ?? [])];
    if (mode === 'replace') {
      const messages = this.collectUnconsumed(key, incoming?.authDataList, [], BLE_V2_MAX_AUTH_DATA);
      if (messages.length === 0) return { ok: false, reason: 'empty_after_dedupe' };
      const cardNo = typeof incoming?.cardNo === 'string' && incoming.cardNo.length > 0
        ? incoming.cardNo : null;
      const verifyCode = isValidVerifyCode(incoming?.verifyCode) ? copyVerifyCode(incoming.verifyCode) : null;
      return {
        ok: true,
        snapshot: { cardNo, verifyCode, authDataList: messages, consumedDigests },
      };
    }
    const limit = Math.max(0, BLE_V2_MAX_AUTH_DATA - this.inFlightCount(key));
    const currentMessages = queue ? queue.messages : [];
    const messages = this.collectUnconsumed(key, incoming?.authDataList, currentMessages, limit);
    const incomingCard = typeof incoming?.cardNo === 'string' && incoming.cardNo.length > 0
      ? incoming.cardNo : null;
    const cardNo = incomingCard ?? (queue && queue.cardNo.length > 0 ? queue.cardNo : null);
    const verifyCode = isValidVerifyCode(incoming?.verifyCode)
      ? copyVerifyCode(incoming.verifyCode)
      : (queue && isValidVerifyCode(queue.verifyCode) ? copyVerifyCode(queue.verifyCode) : null);
    return {
      ok: true,
      snapshot: { cardNo, verifyCode, authDataList: [...messages], consumedDigests },
    };
  }

  /**
   * 提交已落盘的候选快照：append 原地更新队列（保留队列实例、版本与在途预留），
   * replace 走 atomicReplace 递增 queueVersion 使旧 release 失效。
   */
  commitRefreshCandidate(
    accountId: string | number,
    vin: string,
    incoming: BleV2MaterialIncoming,
    mode: BleV2MaterialRefreshMode,
    snapshot: BleV2MaterialSnapshot,
  ): { ok: boolean; reason?: 'empty_after_dedupe' } {
    if (mode === 'replace') return this.atomicReplace(accountId, vin, incoming);
    const key = keyOf(accountId, vin);
    this.ensureVersion(key);
    const queue = this.queues.get(key);
    const messages = [...snapshot.authDataList];
    const cardNo = typeof snapshot.cardNo === 'string' ? snapshot.cardNo : '';
    const verifyCode = snapshot.verifyCode && isValidVerifyCode(snapshot.verifyCode)
      ? copyVerifyCode(snapshot.verifyCode) : null;
    if (queue) {
      queue.messages = messages;
      if (cardNo.length > 0) queue.cardNo = cardNo;
      if (verifyCode) queue.verifyCode = verifyCode;
      return { ok: true };
    }
    this.queues.set(key, {
      cardNo,
      messages,
      total: messages.length,
      verifyCode,
    });
    return { ok: true };
  }

  /** 从网络拉取一批材料（校验 generation、同 key 并发去重），不写入内存队列。 */
  async prepareAppend(accountId: string | number, vin: string): Promise<BleV2MaterialIncoming> {
    const key = keyOf(accountId, vin);
    const generation = this.generation;
    return this.fetchIncoming(key, vin, generation);
  }

  /** 从网络拉取并按 mode 合入内存队列，返回合入后的快照；拉取期间 reset 则报错。 */
  async refresh(
    accountId: string | number,
    vin: string,
    mode: BleV2MaterialRefreshMode = 'replace',
  ): Promise<BleV2MaterialSnapshot> {
    const key = keyOf(accountId, vin);
    const generation = this.generation;
    const incoming = await this.fetchIncoming(key, vin, generation);
    if (generation !== this.generation) throw new Error('BLE V2 material reset during request');
    if (mode === 'append') {
      this.appendMerge(accountId, vin, incoming);
    } else {
      const replaced = this.atomicReplace(accountId, vin, incoming);
      if (!replaced.ok) throw new BleV2MaterialExhaustedError('empty_after_dedupe');
    }
    return this.exportSnapshot(accountId, vin) ?? {
      cardNo: incoming.cardNo ?? null,
      verifyCode: isValidVerifyCode(incoming.verifyCode) ? copyVerifyCode(incoming.verifyCode) : null,
      authDataList: [],
      consumedDigests: [],
    };
  }

  reset(): void {
    this.generation++;
    this.inFlightTaken.clear();
    for (const [key, version] of this.queueVersions) this.queueVersions.set(key, version + 1);
    this.queues.clear();
    this.pending.clear();
    this.pendingFetches.clear();
    this.consumed.clear();
    this.consumedDigests.clear();
  }

  /**
   * 只读摘要：“已准备好的材料长什么样”，供脱敏诊断日志使用。
   *
   * 返回值故意不含 `message` / `verifyCode` 原文：`cardNo` 交给调用方决定是否只留尾号，
   * `verifyShape` 只有类型与长度，日志里绝不会出现可用材料。
   */
  describe(accountId: string | number, vin: string): {
    cardNo: string;
    authDataCount: number;
    authDataRemaining: number;
    verifyShape: { code: string; index: string };
  } | null {
    const queue = this.queues.get(keyOf(accountId, vin));
    if (!queue) return null;
    const verify = queue.verifyCode;
    return {
      cardNo: queue.cardNo,
      authDataCount: queue.total,
      authDataRemaining: queue.messages.length,
      verifyShape: verify
        ? {
            code: `string(${verify.code.length})`,
            index: verify.index === undefined || verify.index === null ? 'null' : 'number',
          }
        : { code: 'null', index: 'null' },
    };
  }

  private popMaterial(key: string, queue: MaterialQueue, trackInFlight: boolean): BleV2Material | null {
    // Remove before returning: failed writes and missing ACKs must never restore this message.
    const message = queue.messages.shift();
    if (message === undefined) return null;
    const generation = this.generation;
    const version = this.ensureVersion(key);
    const digest = digestAuthData(message);
    this.markConsumed(key, message, digest);
    const token = Symbol(message);
    if (trackInFlight) {
      let inFlight = this.inFlightTaken.get(key);
      if (!inFlight) {
        inFlight = new Set<symbol>();
        this.inFlightTaken.set(key, inFlight);
      }
      inFlight.add(token);
    }
    let settled = false;
    const settle = (): boolean => {
      if (settled) return false;
      settled = true;
      const current = this.inFlightTaken.get(key);
      current?.delete(token);
      if (current && current.size === 0) this.inFlightTaken.delete(key);
      return true;
    };
    const material: BleV2Material = {
      cardNo: queue.cardNo,
      message,
      verifyCode: queue.verifyCode ? copyVerifyCode(queue.verifyCode) : { code: '' },
      // 幂等归还：只把这条放回队首一次。调用方（executeV2）只会在零写帧时调它。
      // P2-1：reset（切号/重登）后再归还旧材料会把旧消息塞进新队列——必须校验
      // 代次、队列实例与队列版本（atomicReplace/importSnapshot 后旧 release 失效），
      // 并把消息与摘要移除以允许后续重新取用。
      release: () => {
        if (!settle()) return;
        if (generation !== this.generation) return;
        if (this.queues.get(key) !== queue) return;
        if (this.ensureVersion(key) !== version) return;
        queue.messages.unshift(message);
        // 兜底：即便其他路径漏算容量，归还后队列也不得突破 300 上限。
        if (queue.messages.length > BLE_V2_MAX_AUTH_DATA) queue.messages.pop();
        this.consumed.get(key)?.delete(message);
        this.removeConsumedDigest(key, digest);
      },
      confirmSent: () => {
        settle();
      },
    };
    // 方法本身不可枚举：既有测试对 take() 返回值做 deepEqual（只比较数据字段）。
    Object.defineProperty(material, 'release', { enumerable: false });
    Object.defineProperty(material, 'confirmSent', { enumerable: false });
    return material;
  }

  private markConsumed(key: string, message: string, digest: string): void {
    let consumed = this.consumed.get(key);
    if (!consumed) {
      consumed = new Set();
      this.consumed.set(key, consumed);
    }
    consumed.add(message);
    this.addConsumedDigest(key, digest);
  }

  private addConsumedDigest(key: string, digest: string): void {
    let list = this.consumedDigests.get(key);
    if (!list) {
      list = [];
      this.consumedDigests.set(key, list);
    }
    list.push(digest);
    if (list.length > BLE_V2_MAX_CONSUMED_DIGESTS) {
      list.splice(0, list.length - BLE_V2_MAX_CONSUMED_DIGESTS);
    }
  }

  private removeConsumedDigest(key: string, digest: string): void {
    const list = this.consumedDigests.get(key);
    if (!list) return;
    const index = list.lastIndexOf(digest);
    if (index >= 0) list.splice(index, 1);
  }

  private collectUnconsumed(
    key: string,
    list: unknown,
    existing: readonly string[],
    limit: number = BLE_V2_MAX_AUTH_DATA,
  ): string[] {
    const consumedRaw = this.consumed.get(key);
    const digestSet = new Set(this.consumedDigests.get(key) ?? []);
    const seen = new Set<string>(existing);
    const out = [...existing];
    if (!Array.isArray(list)) return out;
    for (const item of list) {
      if (out.length >= limit) break;
      if (typeof item !== 'string' || item.length === 0) continue;
      if (seen.has(item)) continue;
      if (consumedRaw?.has(item)) continue;
      if (digestSet.has(digestAuthData(item))) continue;
      seen.add(item);
      out.push(item);
    }
    return out;
  }

  private inFlightCount(key: string): number {
    return this.inFlightTaken.get(key)?.size ?? 0;
  }

  private clearInFlight(key: string): void {
    this.inFlightTaken.delete(key);
  }

  private ensureVersion(key: string): number {
    const current = this.queueVersions.get(key);
    if (current !== undefined) return current;
    this.queueVersions.set(key, 0);
    return 0;
  }

  private bumpVersion(key: string): void {
    this.queueVersions.set(key, this.ensureVersion(key) + 1);
  }

  private async refill(key: string, vin: string, generation: number): Promise<void> {
    const incoming = await this.fetchIncoming(key, vin, generation);
    if (generation !== this.generation) throw new Error('BLE V2 material reset during request');
    const messages = this.collectUnconsumed(key, incoming.authDataList, []);
    if (!messages.length) throw new BleV2MaterialExhaustedError(`${authPath}: no unused material in response`);
    this.queues.set(key, {
      cardNo: incoming.cardNo,
      messages,
      total: incoming.authDataList.length,
      verifyCode: copyVerifyCode(incoming.verifyCode),
    });
    this.clearInFlight(key);
    this.bumpVersion(key);
  }

  private async fetchIncoming(key: string, vin: string, generation: number): Promise<FetchedBleV2Material> {
    if (generation !== this.generation) throw new Error('BLE V2 material reset during request');
    let request = this.pendingFetches.get(key);
    if (!request) {
      request = this.executeFetch(vin, generation);
      this.pendingFetches.set(key, request);
      const settle = (): void => {
        if (this.pendingFetches.get(key) === request) this.pendingFetches.delete(key);
      };
      request.then(settle, settle);
    }
    const incoming = await request;
    if (generation !== this.generation) throw new Error('BLE V2 material reset during request');
    return {
      cardNo: incoming.cardNo,
      verifyCode: copyVerifyCode(incoming.verifyCode),
      authDataList: [...incoming.authDataList],
    };
  }

  private async executeFetch(vin: string, generation: number): Promise<FetchedBleV2Material> {
    const auth = parseAuth(await this.call(authPath, { vin, count: 300, autoCreateKey: false }));
    if (generation !== this.generation) throw new Error('BLE V2 material reset during request');
    const verifyCode = parseVerify(await this.call(verifyPath, { vin, typeList: [1, 2] }));
    if (generation !== this.generation) throw new Error('BLE V2 material reset during request');
    return { cardNo: auth.cardNo, verifyCode, authDataList: auth.messages };
  }
}

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object';
}

function keyOf(accountId: string | number, vin: string): string {
  return JSON.stringify([String(accountId), vin]);
}

function isValidVerifyCode(value: unknown): value is BleV2VerifyCode {
  if (!record(value) || typeof value.code !== 'string' || value.code.length === 0) return false;
  return value.index === undefined || value.index === null || Number.isInteger(value.index);
}

function copyVerifyCode(value: BleV2VerifyCode): BleV2VerifyCode {
  return value.index === undefined ? { code: value.code } : { code: value.code, index: value.index };
}

function sanitizeDigests(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const out: string[] = [];
  for (const item of value) {
    if (typeof item === 'string' && item.length > 0) out.push(item);
  }
  return out;
}

const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

function rotr(value: number, bits: number): number {
  return ((value >>> bits) | (value << (32 - bits))) >>> 0;
}

function utf8Bytes(input: string): Uint8Array {
  const out: number[] = [];
  for (let i = 0; i < input.length; i++) {
    let code = input.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff && i + 1 < input.length) {
      const next = input.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        code = 0x10000 + ((code - 0xd800) << 10) + (next - 0xdc00);
        i++;
      } else {
        code = 0xfffd;
      }
    } else if (code >= 0xd800 && code <= 0xdfff) {
      code = 0xfffd;
    }
    if (code < 0x80) {
      out.push(code);
    } else if (code < 0x800) {
      out.push(0xc0 | (code >> 6), 0x80 | (code & 0x3f));
    } else if (code < 0x10000) {
      out.push(0xe0 | (code >> 12), 0x80 | ((code >> 6) & 0x3f), 0x80 | (code & 0x3f));
    } else {
      out.push(
        0xf0 | (code >> 18),
        0x80 | ((code >> 12) & 0x3f),
        0x80 | ((code >> 6) & 0x3f),
        0x80 | (code & 0x3f),
      );
    }
  }
  return Uint8Array.from(out);
}

function sha256(bytes: Uint8Array): Uint8Array {
  const total = Math.ceil((bytes.length + 9) / 64) * 64;
  const buf = new Uint8Array(total);
  buf.set(bytes);
  buf[bytes.length] = 0x80;
  const bitLen = bytes.length * 8;
  const bitLenHi = Math.floor(bitLen / 0x100000000);
  const bitLenLo = bitLen >>> 0;
  buf[total - 8] = (bitLenHi >>> 24) & 0xff;
  buf[total - 7] = (bitLenHi >>> 16) & 0xff;
  buf[total - 6] = (bitLenHi >>> 8) & 0xff;
  buf[total - 5] = bitLenHi & 0xff;
  buf[total - 4] = (bitLenLo >>> 24) & 0xff;
  buf[total - 3] = (bitLenLo >>> 16) & 0xff;
  buf[total - 2] = (bitLenLo >>> 8) & 0xff;
  buf[total - 1] = bitLenLo & 0xff;
  const w = new Uint32Array(64);
  let h0 = 0x6a09e667;
  let h1 = 0xbb67ae85;
  let h2 = 0x3c6ef372;
  let h3 = 0xa54ff53a;
  let h4 = 0x510e527f;
  let h5 = 0x9b05688c;
  let h6 = 0x1f83d9ab;
  let h7 = 0x5be0cd19;
  for (let off = 0; off < total; off += 64) {
    for (let i = 0; i < 16; i++) {
      const j = off + i * 4;
      w[i] = ((buf[j] << 24) | (buf[j + 1] << 16) | (buf[j + 2] << 8) | buf[j + 3]) >>> 0;
    }
    for (let i = 16; i < 64; i++) {
      const s0 = rotr(w[i - 15], 7) ^ rotr(w[i - 15], 18) ^ (w[i - 15] >>> 3);
      const s1 = rotr(w[i - 2], 17) ^ rotr(w[i - 2], 19) ^ (w[i - 2] >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }
    let a = h0;
    let b = h1;
    let c = h2;
    let d = h3;
    let e = h4;
    let f = h5;
    let g = h6;
    let h = h7;
    for (let i = 0; i < 64; i++) {
      const S1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + S1 + ch + SHA256_K[i] + w[i]) >>> 0;
      const S0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (S0 + maj) >>> 0;
      h = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }
    h0 = (h0 + a) >>> 0;
    h1 = (h1 + b) >>> 0;
    h2 = (h2 + c) >>> 0;
    h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0;
    h5 = (h5 + f) >>> 0;
    h6 = (h6 + g) >>> 0;
    h7 = (h7 + h) >>> 0;
  }
  const out = new Uint8Array(32);
  const final = [h0, h1, h2, h3, h4, h5, h6, h7];
  for (let i = 0; i < 8; i++) {
    out[i * 4] = (final[i] >>> 24) & 0xff;
    out[i * 4 + 1] = (final[i] >>> 16) & 0xff;
    out[i * 4 + 2] = (final[i] >>> 8) & 0xff;
    out[i * 4 + 3] = final[i] & 0xff;
  }
  return out;
}

/** 确定性短哈希：SHA-256 前 16 位小写 hex（纯 TS，无 Node 依赖）。 */
export function digestAuthData(message: string): string {
  const hash = sha256(utf8Bytes(message));
  let hex = '';
  for (let i = 0; i < 8; i++) hex += hash[i].toString(16).padStart(2, '0');
  return hex;
}

function parseAuth(value: unknown): { cardNo: string; messages: string[] } {
  if (!record(value) || typeof value.cardNo !== 'string' || !value.cardNo ||
    !Array.isArray(value.authDataList) || value.authDataList.length === 0 ||
    value.authDataList.some(message => typeof message !== 'string' || !message ||
      !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(message))) {
    throw new Error(`${authPath}: unsupported material response`);
  }
  return { cardNo: value.cardNo, messages: [...value.authDataList] };
}

const knownVerifyKeys = new Set(['verifyCodes', '1', '2', 'code', 'index']);

/**
 * Describes an external response without copying any value or raw key name.
 *
 * The live getVerifyCode shape is now confirmed as verifyCodes["1"/"2"].
 * This bounded tree records only types, counts, known protocol key names and
 * coarse string classes, so a failure can be classified without leaking values.
 */
export function describeVerifyResponseShape(value: unknown): unknown {
  let budget = 80;
  const visit = (v: unknown, depth: number): unknown => {
    if (budget-- <= 0) return 'budget-exhausted';
    if (v === null) return { type: 'null' };
    if (Array.isArray(v)) {
      const shape: Record<string, unknown> = {
        type: 'array',
        length: v.length,
        itemTypes: [...new Set(v.slice(0, 8).map(primitiveType))],
      };
      if (depth < 3) shape.items = v.slice(0, 4).map((item, itemIndex) => ({ itemIndex, shape: visit(item, depth + 1) }));
      return shape;
    }
    if (typeof v === 'string') {
      const shape: Record<string, unknown> = { type: 'string', length: v.length, charset: charsetOf(v) };
      if (v.length <= 4096) {
        try {
          const parsed = JSON.parse(v);
          shape.jsonParse = true;
          shape.jsonRootType = primitiveType(parsed);
          shape.jsonKnownKeys = parsed && typeof parsed === 'object' && !Array.isArray(parsed)
            ? Object.keys(parsed).filter(key => knownVerifyKeys.has(key)).slice(0, 20) : [];
        } catch {
          shape.jsonParse = false;
        }
      } else {
        shape.jsonParse = 'skipped';
      }
      return shape;
    }
    if (typeof v === 'number') return { type: 'number', numeric: Number.isInteger(v) ? 'integer' : 'float' };
    if (typeof v === 'boolean') return { type: 'boolean' };
    if (typeof v === 'object') {
      const source = v as Record<string, unknown>;
      const keys = Object.keys(source);
      const knownKeys = keys.filter(key => knownVerifyKeys.has(key)).slice(0, 20);
      const shape: Record<string, unknown> = {
        type: 'object',
        fieldCount: keys.length,
        knownKeys,
        otherKeyCount: keys.length - knownKeys.length,
      };
      if (depth < 3) shape.children = keys.slice(0, 12).map((key, fieldIndex) => ({
        fieldIndex, shape: visit(source[key], depth + 1),
      }));
      else shape.truncated = true;
      return shape;
    }
    return { type: typeof v };
  };
  return visit(value, 0);
}

function primitiveType(value: unknown): string {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  return typeof value;
}

function charsetOf(value: string): 'hex-prefix' | 'hex' | 'decimal' | 'base64' | 'other' {
  const sample = value.slice(0, 256);
  if (/^0[xX][0-9a-fA-F]+$/.test(sample)) return 'hex-prefix';
  if (/^[0-9a-fA-F]+$/.test(sample)) return 'hex';
  if (/^\d+$/.test(sample)) return 'decimal';
  if (/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(sample)) return 'base64';
  return 'other';
}

function parseVerify(value: unknown): BleV2VerifyCode {
  const code = record(value) && record(value.verifyCodes) ? value.verifyCodes['1'] : undefined;
  if (!record(code) || typeof code.code !== 'string' || !/^(?:[0-9a-fA-F]{2})+$/.test(code.code) ||
    (code.index !== undefined && code.index !== null && !Number.isInteger(code.index))) {
    let shape = 'diagnostic-unavailable';
    try {
      shape = JSON.stringify(describeVerifyResponseShape(value));
    } catch {
      // Keep the original parse failure visible even if diagnostic traversal fails.
    }
    throw new Error(`${verifyPath}: unsupported phoneBle response shape=${shape}`);
  }
  return code.index === undefined ? { code: code.code } : { code: code.code, index: code.index as number | null };
}
