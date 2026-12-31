/**
 * BLE V2 离线材料保险柜的 JS 侧封装（零 React Native 顶层依赖，Node 可直接 import）。
 *
 * 后端由 3A 原生 `XpengBle` 桥（`readBleMaterial` / `writeBleMaterial` /
 * `deleteBleMaterial` / `clearBleMaterialsForAccount` / `retryPendingBleMaterialClears`）
 * 实现，也可注入内存后端做单测。
 * 读取时严格校验 JSON Schema：任何损坏、版本/账号/车辆不匹配、字段非法都会静默擦除并
 * 返回 null，绝不抛错、绝不打印原始载荷。
 */
import type { BleV2Context } from '@xpeng/protocol/src/ble-v2-context.ts';
import type { BleV2VerifyCode } from '@xpeng/protocol/src/ble-v2-material.ts';

export interface BleV2VaultBackend {
  readBleMaterial(uid: string, vin: string): Promise<string | null>;
  writeBleMaterial(uid: string, vin: string, payloadJson: string): Promise<boolean>;
  deleteBleMaterial(uid: string, vin: string): Promise<boolean>;
  clearBleMaterialsForAccount(uid: string): Promise<number>;
  /** 重试原生 noBackupFilesDir 中记录的待清理账号 tag；返回本次成功清理数量。 */
  retryPendingBleMaterialClears(): Promise<number>;
}

export interface BleV2VaultRecord {
  version: 1;
  uid: string;
  vin: string;
  bleInfo: BleV2Context | null;
  cardNo: string | null;
  verifyCode: BleV2VerifyCode | null;
  authDataList: string[];
  consumedDigests: string[];
  fetchedAtMs: number | null;
  lastAttemptMs: number | null;
  failCount: number;
  lastRejectedAtMs: number | null;
  offlineConsumedSinceRefresh: boolean;
}

const MAX_AUTH_DATA_LIST = 300;
const MAX_CONSUMED_DIGESTS = 600;
const MAC_PATTERN = /^(?:[0-9a-fA-F]{2}:){5}[0-9a-fA-F]{2}$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function cloneVerifyCode(value: BleV2VerifyCode): BleV2VerifyCode {
  return value.index === undefined ? { code: value.code } : { code: value.code, index: value.index };
}

function cloneContext(value: BleV2Context): BleV2Context {
  const copy: BleV2Context = {
    vin: value.vin,
    mac: value.mac,
    keyMac: value.keyMac,
    messageId: value.messageId,
  };
  if (value.hv !== undefined) copy.hv = value.hv;
  if (value.partNo !== undefined) copy.partNo = value.partNo;
  if (value.slaveMacList !== undefined) copy.slaveMacList = value.slaveMacList.map(entry => ({ ...entry }));
  return copy;
}

export function isValidBleV2Context(value: unknown): value is BleV2Context {
  if (!isRecord(value)) return false;
  if (!(typeof value.vin === 'string' && value.vin.length > 0
    && typeof value.mac === 'string' && MAC_PATTERN.test(value.mac)
    && typeof value.keyMac === 'string' && MAC_PATTERN.test(value.keyMac)
    && typeof value.messageId === 'number'
    && Number.isInteger(value.messageId) && value.messageId >= 0)) {
    return false;
  }
  for (const key of ['hv', 'partNo'] as const) {
    const field = value[key];
    if (field !== undefined && (typeof field !== 'string' || field.length === 0)) return false;
  }
  if (value.slaveMacList !== undefined) {
    if (!Array.isArray(value.slaveMacList) || value.slaveMacList.length > 32) return false;
    for (const item of value.slaveMacList) {
      if (!isRecord(item)) return false;
      if (typeof item.name !== 'string' || item.name.length === 0) return false;
      if (typeof item.mac !== 'string' || !MAC_PATTERN.test(item.mac)) return false;
      for (const key of ['hv', 'partNo'] as const) {
        const field = item[key];
        if (field !== undefined && (typeof field !== 'string' || field.length === 0)) return false;
      }
    }
  }
  return true;
}

function isValidVerifyCode(value: unknown): value is BleV2VerifyCode {
  if (!isRecord(value) || typeof value.code !== 'string' || value.code.length === 0) return false;
  return value.index === undefined || value.index === null || Number.isInteger(value.index);
}

function finiteOrNull(value: unknown): value is number | null {
  return value === null || (typeof value === 'number' && Number.isFinite(value));
}

function parseVaultRecord(raw: string, uid: string, vin: string): BleV2VaultRecord | null {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!isRecord(value)) return null;
  if (value.version !== 1) return null;
  if (value.uid !== uid || value.vin !== vin) return null;
  if (value.bleInfo !== null && !isValidBleV2Context(value.bleInfo)) return null;
  const cardNo = value.cardNo;
  if (cardNo !== null && (typeof cardNo !== 'string' || cardNo.length === 0)) return null;
  if (value.verifyCode !== null && !isValidVerifyCode(value.verifyCode)) return null;
  if (!Array.isArray(value.authDataList) || value.authDataList.length > MAX_AUTH_DATA_LIST) return null;
  for (const item of value.authDataList) {
    if (typeof item !== 'string' || item.length === 0) return null;
  }
  if (!Array.isArray(value.consumedDigests) || value.consumedDigests.length > MAX_CONSUMED_DIGESTS) return null;
  for (const item of value.consumedDigests) {
    if (typeof item !== 'string') return null;
  }
  if (!finiteOrNull(value.fetchedAtMs)) return null;
  if (!finiteOrNull(value.lastAttemptMs)) return null;
  if (typeof value.failCount !== 'number' || !Number.isFinite(value.failCount)
    || !Number.isInteger(value.failCount) || value.failCount < 0) return null;
  if (!finiteOrNull(value.lastRejectedAtMs)) return null;
  if (typeof value.offlineConsumedSinceRefresh !== 'boolean') return null;
  return {
    version: 1,
    uid,
    vin,
    bleInfo: value.bleInfo === null ? null : cloneContext(value.bleInfo as BleV2Context),
    cardNo,
    verifyCode: value.verifyCode === null ? null : cloneVerifyCode(value.verifyCode as BleV2VerifyCode),
    authDataList: [...(value.authDataList as string[])],
    consumedDigests: [...(value.consumedDigests as string[])],
    fetchedAtMs: value.fetchedAtMs,
    lastAttemptMs: value.lastAttemptMs,
    failCount: value.failCount,
    lastRejectedAtMs: value.lastRejectedAtMs,
    offlineConsumedSinceRefresh: value.offlineConsumedSinceRefresh,
  };
}

export class BleV2VaultStore {
  private readonly backend: BleV2VaultBackend;

  constructor(backend: BleV2VaultBackend) {
    this.backend = backend;
  }

  async load(uid: string, vin: string): Promise<BleV2VaultRecord | null> {
    let raw: string | null;
    try {
      raw = await this.backend.readBleMaterial(uid, vin);
    } catch {
      await this.safeDelete(uid, vin);
      return null;
    }
    if (raw === null || raw === undefined) return null;
    if (typeof raw !== 'string' || raw.length === 0) {
      await this.safeDelete(uid, vin);
      return null;
    }
    const record = parseVaultRecord(raw, uid, vin);
    if (!record) {
      await this.safeDelete(uid, vin);
      return null;
    }
    return record;
  }

  async save(record: BleV2VaultRecord): Promise<boolean> {
    const payload: BleV2VaultRecord = {
      version: 1,
      uid: record.uid,
      vin: record.vin,
      bleInfo: record.bleInfo ? cloneContext(record.bleInfo) : null,
      cardNo: record.cardNo,
      verifyCode: record.verifyCode ? cloneVerifyCode(record.verifyCode) : null,
      authDataList: record.authDataList.slice(0, MAX_AUTH_DATA_LIST),
      consumedDigests: record.consumedDigests.slice(-MAX_CONSUMED_DIGESTS),
      fetchedAtMs: record.fetchedAtMs,
      lastAttemptMs: record.lastAttemptMs,
      failCount: record.failCount,
      lastRejectedAtMs: record.lastRejectedAtMs,
      offlineConsumedSinceRefresh: record.offlineConsumedSinceRefresh,
    };
    try {
      return Boolean(await this.backend.writeBleMaterial(record.uid, record.vin, JSON.stringify(payload)));
    } catch {
      return false;
    }
  }

  async delete(uid: string, vin: string): Promise<boolean> {
    try {
      return Boolean(await this.backend.deleteBleMaterial(uid, vin));
    } catch {
      return false;
    }
  }

  async clearAccountWithResult(uid: string): Promise<{ ok: boolean; count: number }> {
    try {
      const count = await this.backend.clearBleMaterialsForAccount(uid);
      if (typeof count !== 'number' || !Number.isFinite(count) || count < 0) {
        return { ok: false, count: 0 };
      }
      return { ok: true, count };
    } catch {
      return { ok: false, count: 0 };
    }
  }

  async clearAccount(uid: string): Promise<number> {
    return (await this.clearAccountWithResult(uid)).count;
  }

  /** 只触发原生待清理 tag 重试；不接收 uid、不触碰当前会话/账号代次。 */
  async retryPendingClears(): Promise<{ ok: boolean; count: number }> {
    try {
      const count = await this.backend.retryPendingBleMaterialClears();
      if (typeof count !== 'number' || !Number.isFinite(count) || count < 0) {
        return { ok: false, count: 0 };
      }
      return { ok: true, count };
    } catch {
      return { ok: false, count: 0 };
    }
  }

  private async safeDelete(uid: string, vin: string): Promise<void> {
    try {
      await this.backend.deleteBleMaterial(uid, vin);
    } catch {
      // 静默擦除失败不向上抛错，也不打印原始内容。
    }
  }
}

export function createMemoryBleV2VaultBackend(): BleV2VaultBackend {
  const accounts = new Map<string, Map<string, string>>();
  return {
    async readBleMaterial(uid, vin) {
      return accounts.get(uid)?.get(vin) ?? null;
    },
    async writeBleMaterial(uid, vin, payloadJson) {
      let account = accounts.get(uid);
      if (!account) {
        account = new Map();
        accounts.set(uid, account);
      }
      account.set(vin, payloadJson);
      return true;
    },
    async deleteBleMaterial(uid, vin) {
      const account = accounts.get(uid);
      if (!account) return true;
      account.delete(vin);
      if (account.size === 0) accounts.delete(uid);
      return true;
    },
    async clearBleMaterialsForAccount(uid) {
      const account = accounts.get(uid);
      if (!account) return 0;
      const count = account.size;
      accounts.delete(uid);
      return count;
    },
    async retryPendingBleMaterialClears() {
      return 0;
    },
  };
}

export interface KeyedSerialLock {
  run<T>(key: string, task: () => Promise<T>): Promise<T>;
  /** 等待某个账号所有已登记的串行队列任务完成（排空后再做账号级原生删除）。 */
  drainAccount?(uid: string): Promise<void>;
}

/** 按 key（`uid + ':' + vin`）严格串行互斥；前一个任务失败不阻塞后续任务。 */
export function createSerialLock(): KeyedSerialLock {
  const tails = new Map<string, Promise<void>>();
  const keyMatchesUid = (key: string, uid: string): boolean => {
    try {
      const parsed = JSON.parse(key) as unknown;
      return Array.isArray(parsed) && parsed.length >= 1 && String(parsed[0]) === uid;
    } catch {
      return false;
    }
  };
  return {
    run<T>(key: string, task: () => Promise<T>): Promise<T> {
      const previous = tails.get(key) ?? Promise.resolve();
      const result = previous.then(() => task());
      const tail = result.then(
        () => { if (tails.get(key) === tail) tails.delete(key); },
        () => { if (tails.get(key) === tail) tails.delete(key); },
      );
      tails.set(key, tail);
      return result;
    },
    async drainAccount(uid: string): Promise<void> {
      for (;;) {
        const pending: Promise<void>[] = [];
        for (const [key, tail] of tails) {
          if (keyMatchesUid(key, uid)) pending.push(tail);
        }
        if (pending.length === 0) return;
        await Promise.all(pending);
      }
    },
  };
}

interface NativeVaultMethods {
  readBleMaterial?: unknown;
  writeBleMaterial?: unknown;
  deleteBleMaterial?: unknown;
  clearBleMaterialsForAccount?: unknown;
  retryPendingBleMaterialClears?: unknown;
}

function pickMethods(source: unknown): NativeVaultMethods | null {
  if (!source || typeof source !== 'object') return null;
  const src = source as Record<string, unknown>;
  const picked: NativeVaultMethods = {
    readBleMaterial: src.readBleMaterial,
    writeBleMaterial: src.writeBleMaterial,
    deleteBleMaterial: src.deleteBleMaterial,
    clearBleMaterialsForAccount: src.clearBleMaterialsForAccount,
    retryPendingBleMaterialClears: src.retryPendingBleMaterialClears,
  };
  const hasAny = Object.values(picked).some(value => typeof value === 'function');
  return hasAny ? picked : null;
}

function resolveNativeVaultMethods(): NativeVaultMethods | null {
  if (typeof require === 'function') {
    try {
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const facade = require('./native') as Record<string, unknown> | undefined;
      const fromFacade = pickMethods(facade);
      if (fromFacade) return fromFacade;
    } catch {
      // Node 单测 / 原生未注册：继续尝试 react-native 兜底。
    }
    try {
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const rn = require('react-native') as { NativeModules?: Record<string, unknown> } | undefined;
      return pickMethods(rn?.NativeModules?.XpengBle);
    } catch {
      return null;
    }
  }
  return null;
}

function asNativeMethod(method: unknown): ((...args: unknown[]) => unknown) | null {
  return typeof method === 'function' ? method as (...args: unknown[]) => unknown : null;
}

/** 惰性取 `NativeModules.XpengBle`（或 `./native` 3C 导出的同名方法）；读/写/单删降级，清理/重试缺失必 reject。 */
export function createNativeBleV2VaultBackend(): BleV2VaultBackend {
  return {
    async readBleMaterial(uid, vin) {
      const method = asNativeMethod(resolveNativeVaultMethods()?.readBleMaterial);
      if (!method) return null;
      try {
        const result = await method(uid, vin);
        return typeof result === 'string' ? result : null;
      } catch {
        return null;
      }
    },
    async writeBleMaterial(uid, vin, payloadJson) {
      const method = asNativeMethod(resolveNativeVaultMethods()?.writeBleMaterial);
      if (!method) return false;
      try {
        return Boolean(await method(uid, vin, payloadJson));
      } catch {
        return false;
      }
    },
    async deleteBleMaterial(uid, vin) {
      const method = asNativeMethod(resolveNativeVaultMethods()?.deleteBleMaterial);
      if (!method) return false;
      try {
        return Boolean(await method(uid, vin));
      } catch {
        return false;
      }
    },
    async clearBleMaterialsForAccount(uid) {
      const method = asNativeMethod(resolveNativeVaultMethods()?.clearBleMaterialsForAccount);
      if (!method) throw new Error('ble_vault_unavailable');
      // 透传原生异常；-1 表示返回值非法。BleV2VaultStore.clearAccountWithResult 统一区分
      // 「无文件(0/ok:true)」与「删除失败(reject 或非法返回 -> ok:false)」。
      const count = await method(uid);
      return typeof count === 'number' && Number.isFinite(count) ? count : -1;
    },
    async retryPendingBleMaterialClears() {
      const method = asNativeMethod(resolveNativeVaultMethods()?.retryPendingBleMaterialClears);
      if (!method) throw new Error('ble_vault_unavailable');
      const count = await method();
      return typeof count === 'number' && Number.isFinite(count) ? count : -1;
    },
  };
}

/** Settings 展示用轻量状态文案（纯函数，无需原生/网络）。 */
export function formatBleV2VaultStatus(
  remaining: number | null,
  fetchedAtMs: number | null,
  nowMs: number = Date.now(),
): string {
  const remainingText = remaining === null
    ? '未缓存蓝牙凭证'
    : remaining <= 0
      ? '离线蓝牙凭证已用完'
      : `剩余 ${remaining} 条`;
  let syncText: string;
  if (fetchedAtMs === null) {
    syncText = '未同步';
  } else {
    const ageMs = Math.max(0, nowMs - fetchedAtMs);
    if (ageMs < 60_000) syncText = '刚刚同步';
    else if (ageMs < 60 * 60_000) syncText = `${Math.floor(ageMs / 60_000)} 分钟前同步`;
    else if (ageMs < 24 * 60 * 60_000) syncText = `${Math.floor(ageMs / (60 * 60_000))} 小时前同步`;
    else syncText = `${Math.floor(ageMs / (24 * 60 * 60_000))} 天前同步`;
  }
  return `${remainingText} · ${syncText}`;
}
