/**
 * 三代蓝牙数字钥匙（V3）云端只读材料服务（Issue #22 · WP-B / R2）。
 *
 * 打开「开启三代蓝牙实验模式」后后台无感执行：
 * 1. 只读探测 `getKeyInfoList` / `getKeyInfo` / `keyListByProtocol`（辅以既有
 *    `card-info/own`、`getBleInfo`）提取 `keyId` 与 `macAddress`；
 * 2. 命中 `keyId` 后调用 `getAuthData`（`{ keyId, count }`）拉一次性凭证；
 * 3. 无论成功、字段不符、业务错误还是被服务端/IFAA 拦截，都把脱敏状态（status/code/
 *    keyIdLen/keyIdHash/count/shape）写进 `V3CloudKeySurvey` → `recordV3CloudKeySurvey`。
 *
 * 红线：
 * - 只允许上述只读探测路径与 `getAuthData`；不出现任何写/删/分享/激活/应急接口路径；
 * - `keyId` / `macAddress` / `authData` 明文只进内存（`ble-v3-memory.ts`），绝不进
 *   日志、体检报告或任何持久化；survey 里只有长度/打码哈希/字段形状。
 *
 * 请求通过调用方注入的 `call` 发出（不自行组网）；纯逻辑、Node 可直测。
 */
import { fieldShape, fieldShapes } from '@xpeng/protocol/src/diagnostic-log.ts';
import type { V3CloudKeyStep, V3CloudKeySurvey } from '@xpeng/protocol/src/health-ranging-types.ts';
import type {
  V3AuthDataEntry,
  V3AuthDataResult,
  V3KeyInfoProbeResult,
  V3MaterialService,
} from './ble-v3-transport-types.ts';
import { addV3ResetListener, putV3Materials, v3ResetGeneration } from './ble-v3-memory.ts';
import { recordV3CloudKeySurvey } from './health-snapshot-store.ts';

/** 允许出现的全部只读路径（唯一定义处；静态测试按后缀断言）。 */
export const V3_READONLY_PATHS = {
  getKeyInfoList: '/xp-smart-digital-key-boot/app/common/v1/getKeyInfoList',
  getKeyInfo: '/xp-smart-digital-key-boot/app/common/v1/getKeyInfo',
  keyListByProtocol: '/xp-smart-digital-key-boot/app/common/v1/keyListByProtocol',
  getAuthData: '/xp-smart-digital-key-boot/app/ble/v1/getAuthData',
  cardInfoOwn: '/digital-key/v1/key/ble/card-info/own',
  getBleInfo: '/digital-key/v2/key/ble/getBleInfo',
} as const;

/** 允许出现的路径后缀白名单（供静态测试断言，不含任何写接口）。 */
export const V3_ALLOWED_PATH_SUFFIXES = [
  'getKeyInfoList',
  'getKeyInfo',
  'keyListByProtocol',
  'getAuthData',
  'card-info/own',
  'getBleInfo',
] as const;

/** 单请求默认超时（ms）：后台无感探测不能拖住用户操作。 */
const DEFAULT_TIMEOUT_MS = 1500;
/** 单次 `getAuthData` 请求条数（一次性凭证只驻内存，按需少量取）。 */
const AUTH_DATA_COUNT = 3;
/** 同一辆车两次云端探测的最小间隔（节点节流防重，默认 5 分钟）。 */
const DEFAULT_MIN_INTERVAL_MS = 5 * 60 * 1000;

export type V3Call = (path: string, body?: unknown) => Promise<unknown>;

export interface V3MaterialServiceDeps {
  vin: string;
  call: V3Call;
  /** 不可逆短哈希（生产由 diag redactor 提供；只用于 keyId 打码）。 */
  hash: (value: string) => string;
  now?: () => number;
  timeoutMs?: number;
  recordSurvey?: (vin: string, survey: V3CloudKeySurvey) => void;
}

/** 材料服务错误：只带固定短码与状态，不含材料明文/服务端原文。 */
export class V3MaterialError extends Error {
  readonly status: 'error' | 'blocked' | 'absent';
  readonly code?: string | number;
  constructor(status: 'error' | 'blocked' | 'absent', code?: string | number) {
    super('v3_material_failed');
    this.name = 'V3MaterialError';
    this.status = status;
    if (code !== undefined) this.code = code;
  }
}

export interface V3MaterialServiceWithSurvey extends V3MaterialService {
  probe(): Promise<{ survey: V3CloudKeySurvey; keyId?: string; macAddress?: string }>;
}

interface RawProbeStep {
  api: string;
  result: V3KeyInfoProbeResult;
  rawShape?: string;
}

function normalizeVin(vin: unknown): string {
  return typeof vin === 'string' ? vin.trim() : '';
}

function describeShape(payload: unknown): string {
  let shape: string;
  if (Array.isArray(payload)) {
    const first = payload.length > 0 && payload[0] && typeof payload[0] === 'object'
      ? fieldShapes(payload[0] as Record<string, unknown>)
      : '-';
    shape = `array(${payload.length}){${first}}`;
  } else if (payload && typeof payload === 'object') {
    shape = fieldShapes(payload as Record<string, unknown>);
  } else {
    shape = fieldShape(payload);
  }
  return shape.length > 100 ? `${shape.slice(0, 97)}...` : shape;
}

function maskHash(hash: (value: string) => string, keyId: string): string {
  let out = '';
  try {
    out = String(hash(keyId) ?? '').toLowerCase().replace(/[^0-9a-f]/g, '');
  } catch {
    out = '';
  }
  return (out || '00000000').slice(0, 8).padEnd(8, '0');
}

function isCandidateKeyId(value: string): boolean {
  const text = value.trim();
  return text.length >= 4 && text.length <= 128 && /^[A-Za-z0-9_\-+/=]+$/.test(text);
}

function collectKeyIds(value: unknown, out: string[], depth = 0): void {
  if (value === null || value === undefined || depth > 6 || out.length >= 8) return;
  if (Array.isArray(value)) {
    for (const item of value) {
      if (out.length >= 8) return;
      collectKeyIds(item, out, depth + 1);
    }
    return;
  }
  if (typeof value !== 'object') return;
  for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
    if (out.length >= 8) return;
    if (/keyid/i.test(key)) {
      if (typeof child === 'string' && isCandidateKeyId(child)) {
        const text = child.trim();
        if (!out.includes(text)) out.push(text);
      } else if (Array.isArray(child)) {
        for (const item of child) {
          if (typeof item === 'string' && isCandidateKeyId(item)) {
            const text = item.trim();
            if (!out.includes(text)) out.push(text);
          } else {
            collectKeyIds(item, out, depth + 1);
          }
        }
      } else {
        collectKeyIds(child, out, depth + 1);
      }
    }
    collectKeyIds(child, out, depth + 1);
  }
}

function normalizeMac(raw: string): string | undefined {
  const text = raw.trim();
  const hex = text.replace(/[:-]/g, '');
  if (!/^[0-9A-Fa-f]{12}$/.test(hex)) return undefined;
  return hex.toUpperCase().match(/.{2}/g)!.join(':');
}

function collectMacAddresses(value: unknown, out: string[], depth = 0): void {
  if (value === null || value === undefined || depth > 6 || out.length >= 4) return;
  if (Array.isArray(value)) {
    for (const item of value) collectMacAddresses(item, out, depth + 1);
    return;
  }
  if (typeof value !== 'object') return;
  for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
    if (out.length >= 4) return;
    if (/^(macaddress|mac_address|blemac|keymac|mac)$/i.test(key) && typeof child === 'string') {
      const mac = normalizeMac(child);
      if (mac && !out.includes(mac)) out.push(mac);
    }
    collectMacAddresses(child, out, depth + 1);
  }
}

function extractKeyInfo(payload: unknown): { keyIds: string[]; macs: string[] } {
  const keyIds: string[] = [];
  const macs: string[] = [];
  collectKeyIds(payload, keyIds);
  collectMacAddresses(payload, macs);
  return { keyIds, macs };
}

function unwrapData(payload: unknown): Record<string, unknown> {
  if (payload && typeof payload === 'object' && !Array.isArray(payload)) {
    const record = payload as Record<string, unknown>;
    if (record.data && typeof record.data === 'object' && !Array.isArray(record.data)) {
      return record.data as Record<string, unknown>;
    }
    return record;
  }
  return {};
}

function parseAuthDataResult(payload: unknown, fallbackKeyId: string): V3AuthDataResult {
  const root = unwrapData(payload);
  const keyId = typeof root.keyId === 'string' && root.keyId.trim() ? root.keyId.trim() : fallbackKeyId;
  const rawList = Array.isArray(root.authDataList) ? root.authDataList : [];
  const entries: V3AuthDataEntry[] = [];
  for (const item of rawList) {
    if (!item || typeof item !== 'object') continue;
    const rec = item as Record<string, unknown>;
    const authData = typeof rec.authData === 'string' ? rec.authData.trim() : '';
    if (!authData) continue;
    const sortId = typeof rec.sortId === 'number' && Number.isFinite(rec.sortId) ? rec.sortId : entries.length;
    entries.push({ sortId, authData });
  }
  if (entries.length === 0) throw new V3MaterialError('absent');
  entries.sort((a, b) => a.sortId - b.sortId);
  return { keyId, authDataList: entries };
}

function errorCodeOf(error: unknown): string | number | undefined {
  if (!error || typeof error !== 'object') return undefined;
  const code = (error as { code?: unknown }).code;
  if (typeof code === 'number' && Number.isFinite(code)) return code;
  if (typeof code === 'string' && code.trim()) return code.trim().slice(0, 24);
  return undefined;
}

function isBlockedError(error: unknown, code: string | number | undefined): boolean {
  if (code === 11090002 || code === 11099999) return true;
  if (!error || typeof error !== 'object') return false;
  const desc = (error as { desc?: unknown }).desc;
  const message = (error as { message?: unknown }).message;
  const text = `${typeof desc === 'string' ? desc : ''} ${typeof message === 'string' ? message : ''}`;
  return /ifaa/i.test(text);
}

/**
 * 创建绑定某辆车的只读材料服务。
 *
 * `call(path, body)` 由调用方注入（生产为 `sessionStore.call`）；任何请求失败/超时/
 * 异常都被转成 `V3KeyInfoProbeResult`（`status: 'error' | 'blocked' | 'absent'`），
 * 绝不向外抛（`getAuthData` 失败抛固定错误由 `probe()` 兜住）。
 */
export function createV3MaterialService(deps: V3MaterialServiceDeps): V3MaterialServiceWithSurvey {
  const vin = normalizeVin(deps.vin);
  const timeoutMs =
    typeof deps.timeoutMs === 'number' && Number.isFinite(deps.timeoutMs) && deps.timeoutMs > 0
      ? deps.timeoutMs
      : DEFAULT_TIMEOUT_MS;
  const now = typeof deps.now === 'function' ? deps.now : () => Date.now();

  async function requestOnce(
    path: string,
    body: unknown,
  ): Promise<{ ok: true; payload: unknown } | { ok: false; code?: string | number; blocked: boolean }> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('v3 material timeout')), timeoutMs);
      });
      const payload = await Promise.race([deps.call(path, body), timeout]);
      if (payload === null || payload === undefined) return { ok: false, blocked: false };
      return { ok: true, payload };
    } catch (error) {
      const code = errorCodeOf(error);
      return { ok: false, ...(code !== undefined ? { code } : {}), blocked: isBlockedError(error, code) };
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  function toProbeResult(
    response: { ok: true; payload: unknown } | { ok: false; code?: string | number; blocked: boolean },
  ): { result: V3KeyInfoProbeResult; keyIds: string[]; macs: string[] } {
    if (!response.ok) {
      return {
        result: {
          ok: false,
          status: response.blocked ? 'blocked' : 'error',
          ...(response.code !== undefined ? { code: response.code } : {}),
        },
        keyIds: [],
        macs: [],
      };
    }
    const payload = response.payload;
    const { keyIds, macs } = extractKeyInfo(payload);
    const shape = describeShape(payload);
    const first = keyIds[0];
    const mac = macs[0];
    return {
      result: {
        ok: keyIds.length > 0,
        status: keyIds.length > 0 ? 'ok' : 'absent',
        ...(first !== undefined ? { keyId: first } : {}),
        ...(keyIds.length > 0 ? { keyIdList: keyIds } : {}),
        ...(mac !== undefined ? { macAddress: mac } : {}),
        shape,
      },
      keyIds,
      macs,
    };
  }

  async function probePath(
    api: string,
    path: string,
    body: unknown,
  ): Promise<RawProbeStep> {
    const response = await requestOnce(path, body);
    const { result } = toProbeResult(response);
    const rawShape = response.ok ? describeShape(response.payload) : result.shape;
    return {
      api,
      result,
      ...(rawShape !== undefined ? { rawShape } : {}),
    };
  }

  const service: V3MaterialServiceWithSurvey = {
    async getKeyInfoList(): Promise<V3KeyInfoProbeResult> {
      const step = await probePath('getKeyInfoList', V3_READONLY_PATHS.getKeyInfoList, { vin });
      return step.result;
    },
    async getKeyInfo(keyId?: string): Promise<V3KeyInfoProbeResult> {
      const body = keyId ? { vin, keyId } : { vin };
      const step = await probePath('getKeyInfo', V3_READONLY_PATHS.getKeyInfo, body);
      return step.result;
    },
    async keyListByProtocol(): Promise<V3KeyInfoProbeResult> {
      const step = await probePath('keyListByProtocol', V3_READONLY_PATHS.keyListByProtocol, { vin });
      return step.result;
    },
    async getAuthData(keyId: string, count: number): Promise<V3AuthDataResult> {
      const id = typeof keyId === 'string' ? keyId.trim() : '';
      if (!id) throw new V3MaterialError('absent');
      const n = Number.isFinite(count) && count > 0 ? Math.floor(count) : 1;
      const response = await requestOnce(V3_READONLY_PATHS.getAuthData, { keyId: id, count: n });
      if (!response.ok) {
        throw new V3MaterialError(response.blocked ? 'blocked' : 'error', response.code);
      }
      return parseAuthDataResult(response.payload, id);
    },
    async probe(): Promise<{ survey: V3CloudKeySurvey; keyId?: string; macAddress?: string }> {
      const gen = v3ResetGeneration();
      const steps: V3CloudKeyStep[] = [];
      const keyIds: string[] = [];
      const macs: string[] = [];
      let keyId: string | undefined;
      let macAddress: string | undefined;
      let authDataCount: number | undefined;

      const recordStep = (step: RawProbeStep): void => {
        const r = step.result;
        const rawKeyId = r.keyId ?? keyIds[0];
        if (r.keyId && !keyIds.includes(r.keyId)) keyIds.push(r.keyId);
        if (Array.isArray(r.keyIdList)) {
          for (const item of r.keyIdList) if (!keyIds.includes(item)) keyIds.push(item);
        }
        if (r.macAddress && !macs.includes(r.macAddress)) macs.push(r.macAddress);
        if (!keyId && keyIds.length > 0) keyId = keyIds[0];
        if (!macAddress && macs.length > 0) macAddress = macs[0];
        const maskedKey = rawKeyId;
        steps.push({
          api: step.api,
          status: r.status,
          ...(r.code !== undefined ? { code: r.code } : {}),
          ...(maskedKey !== undefined
            ? { keyIdLen: maskedKey.length, keyIdHash: maskHash(deps.hash, maskedKey) }
            : {}),
          shape: r.shape ?? step.rawShape ?? '-',
        });
      };

      try {
        const listStep = await probePath('getKeyInfoList', V3_READONLY_PATHS.getKeyInfoList, { vin });
        recordStep(listStep);
        if (!keyId) {
          const protocolStep = await probePath(
            'keyListByProtocol',
            V3_READONLY_PATHS.keyListByProtocol,
            { vin },
          );
          recordStep(protocolStep);
        }
        if (!keyId) {
          const infoStep = await probePath('getKeyInfo', V3_READONLY_PATHS.getKeyInfo, { vin });
          recordStep(infoStep);
        } else {
          const infoStep = await probePath(
            'getKeyInfo',
            V3_READONLY_PATHS.getKeyInfo,
            { vin, keyId },
          );
          recordStep(infoStep);
        }
        // 既有只读元数据路径：补充提取 macAddress（不触发任何写/物料接口）。
        const cardStep = await probePath(
          'card-info/own',
          V3_READONLY_PATHS.cardInfoOwn,
          { vin },
        );
        recordStep(cardStep);
        const bleInfoStep = await probePath(
          'getBleInfo',
          V3_READONLY_PATHS.getBleInfo,
          { vin },
        );
        recordStep(bleInfoStep);

        if (keyId) {
          const keyIdLen = keyId.length;
          const keyIdHash = maskHash(deps.hash, keyId);
          try {
            const result = await service.getAuthData(keyId, AUTH_DATA_COUNT);
            authDataCount = result.authDataList.length;
            if (v3ResetGeneration() === gen) {
              putV3Materials(vin, {
                keyId: result.keyId || keyId,
                keyIdList: keyIds,
                ...(macAddress !== undefined ? { macAddress } : {}),
                authDataList: result.authDataList,
              });
            }
            steps.push({
              api: 'getAuthData',
              status: 'ok',
              keyIdLen,
              keyIdHash,
              count: authDataCount,
              shape: `authDataList:array(${authDataCount})`,
            });
          } catch (error) {
            const err =
              error instanceof V3MaterialError
                ? error
                : new V3MaterialError('error');
            steps.push({
              api: 'getAuthData',
              status: err.status,
              ...(err.code !== undefined ? { code: err.code } : {}),
              keyIdLen,
              keyIdHash,
              count: 0,
              shape: 'authDataList:absent',
            });
          }
        } else {
          // 没命中 keyId 时也把 macAddress 存进内存（拓扑取证用），但绝不伪造 keyId。
          // 擦除代次已变（关开关/登出/切车/清日志）则丢弃迟到响应的 mac，绝不复活凭证。
          if (macAddress !== undefined && v3ResetGeneration() === gen) {
            putV3Materials(vin, { macAddress });
          }
        }
      } catch {
        // 任何未预期异常都不得阻断：survey 仍按已采集步骤输出。
      }

      const survey: V3CloudKeySurvey = {
        at: now(),
        steps,
        keyIdHit: keyId !== undefined,
        ...(authDataCount !== undefined ? { authDataCount } : {}),
      };
      const recorder = deps.recordSurvey ?? recordV3CloudKeySurvey;
      try {
        recorder(vin, survey);
      } catch {
        // 写入快照失败静默。
      }
      return {
        survey,
        ...(keyId !== undefined ? { keyId } : {}),
        ...(macAddress !== undefined ? { macAddress } : {}),
      };
    },
  };

  return service;
}

// ── 节点节流防重（同一辆车 5 分钟内不重复探测；resetV3Materials 时复位）────────────

interface ThrottleState {
  lastAt: number;
  survey: V3CloudKeySurvey;
}

const lastProbe = new Map<string, ThrottleState>();
const inFlight = new Map<string, Promise<{ survey: V3CloudKeySurvey; skipped: boolean } | null>>();

addV3ResetListener(() => {
  lastProbe.clear();
  inFlight.clear();
});

export interface V3CloudKeyProbeOptions {
  vin: string;
  call: V3Call;
  hash: (value: string) => string;
  now?: () => number;
  timeoutMs?: number;
  minIntervalMs?: number;
  recordSurvey?: (vin: string, survey: V3CloudKeySurvey) => void;
}

export interface V3CloudKeyProbeOutcome {
  survey: V3CloudKeySurvey;
  /** true = 命中节流窗口，本次未发起任何请求（复用上次 survey）。 */
  skipped: boolean;
}

/** 测试专用：清空节流缓存（不影响内存材料）。 */
export function __resetV3ProbeThrottleForTest(): void {
  lastProbe.clear();
  inFlight.clear();
}

/**
 * 云端只读探测入口（带节流与并发去重）。
 *
 * 同一 vin 在 `minIntervalMs`（默认 5 分钟）内只真正探测一次；并发调用复用同一
 * in-flight promise。无论结果如何都会把 survey 经 `recordV3CloudKeySurvey` 写入快照。
 */
export async function probeV3CloudKey(
  opts: V3CloudKeyProbeOptions,
): Promise<V3CloudKeyProbeOutcome | null> {
  const vin = normalizeVin(opts.vin);
  if (!vin || typeof opts.call !== 'function' || typeof opts.hash !== 'function') return null;
  const now = typeof opts.now === 'function' ? opts.now : () => Date.now();
  const minInterval =
    typeof opts.minIntervalMs === 'number' && Number.isFinite(opts.minIntervalMs) && opts.minIntervalMs >= 0
      ? opts.minIntervalMs
      : DEFAULT_MIN_INTERVAL_MS;
  const pending = inFlight.get(vin);
  if (pending) {
    const result = await pending;
    return result ? { survey: result.survey, skipped: true } : null;
  }
  const last = lastProbe.get(vin);
  if (last && now() - last.lastAt < minInterval) {
    return { survey: last.survey, skipped: true };
  }
  const run = (async (): Promise<{ survey: V3CloudKeySurvey; skipped: boolean } | null> => {
    const gen = v3ResetGeneration();
    try {
      const service = createV3MaterialService({
        vin,
        call: opts.call,
        hash: opts.hash,
        now,
        ...(opts.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {}),
        ...(opts.recordSurvey !== undefined ? { recordSurvey: opts.recordSurvey } : {}),
      });
      const { survey } = await service.probe();
      if (v3ResetGeneration() !== gen) return null;
      lastProbe.set(vin, { lastAt: now(), survey });
      return { survey, skipped: false };
    } catch {
      return null;
    } finally {
      inFlight.delete(vin);
    }
  })();
  inFlight.set(vin, run);
  return run;
}
