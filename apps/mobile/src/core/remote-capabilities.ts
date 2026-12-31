/**
 * 官方远程能力键旁路采集（Spec §1.6 · 纯逻辑，零 RN/存储依赖，可 Node 直测）。
 *
 * 通过既有 `sessionStore.call('/biz/v5/vehicle/remoteCapabilities', { vin })` 只读采集
 * 官方下发的远程能力键，仅用于导出日志时的「车型体检快照」，**不参与任何能力门禁、
 * 不碰 MQTT、不作写操作**。车端返回形态不稳定（`string[]` / `{code,desc}[]` /
 * `Record<string,boolean>` 三种都见过），统一在这里归一为 `string[]`。
 *
 * 采集失败（超时 / 网络 / 解析失败）一律静默返回 `error`，绝不抛出——这条旁路存在的
 * 意义是「帮热心车主多带一份只读证据」，不能因为它连带拖慢或阻断日志导出。
 */

import { fieldShapes } from '@xpeng/protocol/src/diagnostic-log.ts';

/** 官方远程能力接口路径（只读旁路，唯一固定值）。 */
const REMOTE_CAPABILITIES_PATH = '/biz/v5/vehicle/remoteCapabilities';

/** 默认超时：导出日志时最多等待 1200ms，超时即放弃并静默记 `result=error`。 */
const DEFAULT_TIMEOUT_MS = 1200;

export type RemoteCapabilitiesResult =
  | { vin: string; result: 'ok'; keys: string[] }
  | { vin: string; result: 'error'; code?: number; shape?: string };

/**
 * 归一化官方远程能力响应：
 * - `string[]` → 原样返回；
 * - `{ code: string; desc?: string }[]` → 取 `code`；
 * - `{ capabilities: ... }` 包络 → 递归解析 `capabilities`（字符串时先 `JSON.parse`）；
 * - `Record<string, boolean>` → 取值为 `true` 的键；
 * - 其它（含混合非法项、含非布尔值的对象）→ `null`。
 */
export function parseRemoteCapabilitiesResponse(payload: unknown): string[] | null {
  if (Array.isArray(payload)) {
    const keys: string[] = [];
    for (const item of payload) {
      if (typeof item === 'string') {
        keys.push(item);
        continue;
      }
      if (item !== null && typeof item === 'object') {
        const code = (item as { code?: unknown }).code;
        if (typeof code === 'string') {
          keys.push(code);
          continue;
        }
      }
      return null;
    }
    return keys;
  }
  if (payload !== null && typeof payload === 'object') {
    const rec = payload as Record<string, unknown>;
    // 官方服务端实际下发的是带 `capabilities` 字段的包络（有时该字段是 JSON 字符串），
    // 先归一化再递归解析；其它字段（vin/uid 等）不参与能力键提取。
    if ('capabilities' in rec) {
      const inner = rec.capabilities;
      if (typeof inner === 'string') {
        try {
          return parseRemoteCapabilitiesResponse(JSON.parse(inner));
        } catch {
          return null;
        }
      }
      return parseRemoteCapabilitiesResponse(inner);
    }
    const entries = Object.entries(rec);
    if (entries.some(([, value]) => typeof value !== 'boolean')) return null;
    return entries.filter(([, value]) => value === true).map(([key]) => key);
  }
  return null;
}

/** 按 vin 的能力键缓存；只缓存成功结果，失败不缓存（导出时可重试）。 */
const cache = new Map<string, string[]>();
/** 缓存代次：清缓存时递增，在途旧请求完成时据此丢弃写回。 */
let cacheGen = 0;

/** 读某 vin 的缓存能力键；未缓存返回 `null`（成功但为空数组时返回 `[]`）。 */
export function getCachedRemoteCapabilities(vin: string): string[] | null {
  const hit = cache.get(vin);
  return hit ? [...hit] : null;
}

/** 清空全部能力键缓存（切号 / 测试复位用）；同时递增代次，作废失效前发出的在途探测。 */
export function clearRemoteCapabilitiesCache(): void {
  cacheGen += 1;
  cache.clear();
}

/**
 * 是否该为本次探测结果写一行 `remotecap` 日志（按 vin 记录已写结果类型）。
 *
 * - 首次（该 vin 没有记录）→ 写；
 * - 已有 `error` 记录、本次 `ok` → 写（error 非终态，error→ok 是变更，必须补写 `result=ok`）；
 * - 已写过 `ok`，或重复 `error` → 不写（避免刷屏）。
 *
 * `logged` 由调用方（App 的 ref Map）持有，本函数不保存状态，方便 Node 直测。
 */
export function shouldLogRemoteCapabilities(
  logged: ReadonlyMap<string, 'ok' | 'error'>,
  vin: string,
  result: 'ok' | 'error',
): boolean {
  const previous = logged.get(vin);
  if (previous === undefined) return true;
  return result === 'ok' && previous !== 'ok';
}

/**
 * 只读采集某 vin 的官方远程能力键，结果按 vin 缓存。
 *
 * - 内部 `Promise.race` 超时（默认 1200ms），超时/任何异常都返回 `error`，**不抛**；
 * - 解析失败也返回 `error`（不是「成功但零键」，避免误导体检快照）；
 * - 成功时写入缓存并返回 `keys`。
 */
export async function probeRemoteCapabilities(
  call: (path: string, body?: unknown) => Promise<any>,
  vin: string,
  timeoutMs: number = DEFAULT_TIMEOUT_MS,
): Promise<RemoteCapabilitiesResult> {
  const gen = cacheGen;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error('remoteCapabilities timeout')), timeoutMs);
    });
    const payload = await Promise.race([call(REMOTE_CAPABILITIES_PATH, { vin }), timeout]);
    const keys = parseRemoteCapabilitiesResponse(payload);
    if (keys === null) {
      return {
        vin,
        result: 'error',
        shape: fieldShapes(payload as Record<string, unknown> | null | undefined),
      };
    }
    // 探测期间可能已登出/切号清缓存：旧代次结果不得写回新代次缓存。
    if (gen === cacheGen) cache.set(vin, keys);
    return { vin, result: 'ok', keys };
  } catch (error) {
    const rawCode = (error as { code?: unknown } | null | undefined)?.code;
    const code = typeof rawCode === 'number' ? rawCode : undefined;
    return code === undefined ? { vin, result: 'error' } : { vin, result: 'error', code };
  } finally {
    if (timer) clearTimeout(timer);
  }
}
