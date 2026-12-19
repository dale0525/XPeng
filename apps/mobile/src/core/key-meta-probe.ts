/**
 * 云端钥匙元数据概况探测（Issue #20 · Spec §3.5 / §4.6；纯逻辑，零 RN/存储依赖，Node 可直测）。
 *
 * 只对 `bleTier(typeCode) === 'unsupported'` 的车型在切车/启动后异步调用一次，且**只**调
 * 下面 3 个只读白名单路径（全部 POST、body `{ vin }`），失败/超时一律静默返回 `null`。
 * 本文件不出现任何写/物料接口路径字面量；请求通过调用方注入的 `call` 发出，不自行组网。
 *
 * 返回值只含字段形状、布尔存在性、数量、`status` 数值枚举与 8 位 hex 哈希，绝不复制
 * 原始 `vin/uid/mac/macAddress/partNo/nickName/deviceId/userId/shareFrom/cardNo/...` 值。
 */
import { shortHash } from '@xpeng/protocol/src/diagnostic-log.ts';
import {
  summarizeBleInfo,
  summarizeCardInfoOwn,
  summarizeCreateCheck,
  type KeyMetaSnapshot,
} from './health-snapshot.ts';

/** 允许调用的 3 个只读路径（唯一允许出现在本文件里的接口路径）。 */
export const KEY_META_PATHS = [
  '/digital-key/v1/key/create/check',
  '/digital-key/v1/key/ble/card-info/own',
  '/digital-key/v2/key/ble/getBleInfo',
] as const;

/** 单请求默认超时（ms）。 */
const DEFAULT_TIMEOUT_MS = 1500;

type KeyMetaCall = (path: string, body?: unknown) => Promise<unknown>;

/** 哈希盐固定（只用于不可逆短哈希；不参与任何传输）。 */
const HASH_SALT = 'keymeta';

function keyMetaHash(value: string): string {
  return shortHash(HASH_SALT, value);
}

/**
 * 单请求带超时：超时或异常返回 `{ ok: false }`，绝不抛。
 * `payload` 为 `null`/`undefined` 也按失败处理（没有可摘要的响应）。
 */
async function requestOnce(
  call: KeyMetaCall,
  path: string,
  vin: string,
  timeoutMs: number,
): Promise<{ ok: true; payload: unknown } | { ok: false }> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error('keyMeta timeout')), timeoutMs);
    });
    const payload = await Promise.race([call(path, { vin }), timeout]);
    if (payload === null || payload === undefined) return { ok: false };
    return { ok: true, payload };
  } catch {
    return { ok: false };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * 探测某 vin 的云端钥匙元数据概况。
 *
 * - 只调 `KEY_META_PATHS` 三个只读路径，三路并发、单请求 `timeoutMs`（默认 1500ms）；
 * - 三路全失败/超时 → 返回 `null`（不抛）；
 * - 部分成功（例如 getBleInfo 失败）→ `result: 'partial'`，不连累其它两路结果；
 * - 三路全成功 → `result: 'ok'`。
 */
export async function probeKeyMeta(
  call: KeyMetaCall,
  vin: string,
  timeoutMs: number = DEFAULT_TIMEOUT_MS,
): Promise<KeyMetaSnapshot | null> {
  const id = typeof vin === 'string' ? vin.trim() : '';
  if (!id || typeof call !== 'function') return null;
  const ms = typeof timeoutMs === 'number' && Number.isFinite(timeoutMs) && timeoutMs > 0
    ? timeoutMs
    : DEFAULT_TIMEOUT_MS;
  const [createResult, cardResult, bleInfoResult] = await Promise.all([
    requestOnce(call, KEY_META_PATHS[0], id, ms),
    requestOnce(call, KEY_META_PATHS[1], id, ms),
    requestOnce(call, KEY_META_PATHS[2], id, ms),
  ]);
  const createCheck = createResult.ok ? summarizeCreateCheck(createResult.payload) : undefined;
  const cardInfo = cardResult.ok ? summarizeCardInfoOwn(cardResult.payload, keyMetaHash) : undefined;
  const bleInfo = bleInfoResult.ok ? summarizeBleInfo(bleInfoResult.payload, keyMetaHash) : undefined;
  if (!createCheck && !cardInfo && !bleInfo) return null;
  const result: KeyMetaSnapshot['result'] =
    createCheck && cardInfo && bleInfo ? 'ok' : 'partial';
  return {
    at: Date.now(),
    result,
    ...(createCheck ? { createCheck } : {}),
    ...(cardInfo ? { cardInfo } : {}),
    ...(bleInfo ? { bleInfo } : {}),
  };
}
