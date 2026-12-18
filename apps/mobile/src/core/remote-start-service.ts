/**
 * 远程启动服务层：动态取帧 → 选帧去重 → 下发 `st=9 ct=6` → 解析回执。
 *
 * 事实来源：docs/research/xpeng-app-teardown.md §5.6 —— 官方 App 的「远程启动」发出
 * `{"cmd_type":6,"token":"<TOKEN>"}`，`<TOKEN>` 是服务端签发的动态数字钥匙帧
 * （`XPBKTH`），客户端不能本地生成。协议纯函数（签发 token、解析回执、成功判定、
 * 失败文案）由 `packages/protocol/src/remote-start.ts`（P0a）提供，本模块只做编排。
 *
 * 本模块零 RN 依赖（生产网络/传输依赖走**运行时动态 import**，仅在默认入口真正
 * 下发时才加载），因此可被 Node 单测直接 import。核心流程 `sendRemoteStart(deps, opts)`
 * 全部依赖可注入，便于 mock 单测。
 */
import {
  buildRemoteStartToken,
  isRemoteStartSuccess,
  parseRemoteStartReply,
  remoteStartFailureMessage,
} from '../../../../packages/protocol/src/remote-start.ts';
import { remoteStartCommand } from '../../../../packages/protocol/src/commands.ts';
import { base64Decode, toHex, utf8 } from '../../../../packages/protocol/src/bytes.ts';
import { sha256 } from '@noble/hashes/sha2.js';

/** 云端远程启动总开关：登录链路已打通，正式开启。 */
export const REMOTE_START_CLOUD_ENABLED = true;

/** 是否在界面上直接展示门锁相关入口。 */
export const REMOTE_START_SHOW_LOCK_NOW = true;

/** 兼容旧导出：关闭态下的用户反馈。 */
export const REMOTE_START_DISABLED_FEEDBACK = '云端远程启动协议待实车联调，暂未下发指令';
export const REMOTE_START_ENDED_FEEDBACK = '远程启动已结束';
export const REMOTE_START_EXPIRED_FEEDBACK = '2 分钟启动窗口已结束，如需请重新操作';

/** 没有可用的动态授权帧（空列表 / 全是非法帧 / 全已消费）。 */
export const REMOTE_START_NO_AUTH_FEEDBACK = '未获取到可用的车辆授权，请稍后重试';
/** 登录态过期且续期仍失败。 */
export const REMOTE_START_LOGIN_EXPIRED_FEEDBACK = '登录状态已过期，请重新登录';
/** 命令无回执 / 超时。 */
export const REMOTE_START_TIMEOUT_FEEDBACK = '远程启动请求超时，请稍后重试';
/** 取帧后、下发前车链路已切到别的车（VIN 不一致）。 */
export const REMOTE_START_VEHICLE_SWITCHED_FEEDBACK = '车辆已切换，请重试';

export interface RemoteStartInput {
  vin: string;
  token?: string;
}

export type RemoteStartFailureReason = 'disabled' | 'missing-token' | 'failed' | 'unsupported';

export interface RemoteStartResult {
  ok: boolean;
  /** 服务端回执 code（成功 200/0；失败码原样带回）。超时/取帧失败时为 undefined。 */
  code?: number;
  /** 用户可读文案（失败时）。 */
  message?: string;
  /** 兼容旧导出：disabled / unsupported 等分类。 */
  reason?: RemoteStartFailureReason;
}

export interface RemoteStartOptions {
  vin: string;
}

/**
 * `getXpKeyAuthData` 的响应形状：`{ cardNo, authDataList }`；也兼容直接传字符串数组。
 * 每一项是 base64 编码的服务端 `XPBKTH` 帧。
 */
export type RemoteStartAuthData =
  | string[]
  | { authDataList?: unknown }
  | null
  | undefined;

/** `remoteStartCommand(token)` 的返回类型。 */
export type RemoteStartCommand = ReturnType<typeof remoteStartCommand>;

/** 现有指令通道（`carLink.send`）的回执形状；`echo` 是下行 `msg_content`。 */
export interface RemoteStartCommandResult {
  ok?: boolean;
  msgId?: string;
  echo?: unknown;
  error?: string;
}

export type RemoteStartSendCommand = (
  command: RemoteStartCommand,
  timeoutMs?: number,
) =>
  | Promise<RemoteStartCommandResult | boolean | void>
  | RemoteStartCommandResult
  | boolean
  | void;

export interface RemoteStartDeps {
  /** 测试/调用方可覆盖开关；默认取 `REMOTE_START_CLOUD_ENABLED`。 */
  enabled?: boolean;
  /** 取服务端动态签发的授权帧列表（生产复用 `getXpKeyAuthData` HTTP 通道）。 */
  fetchAuthData: () => Promise<RemoteStartAuthData> | RemoteStartAuthData;
  /** 通过现有指令通道下发（生产复用 `carLink.send`）。 */
  sendCommand: RemoteStartSendCommand;
  /** 登录失效后刷新一次会话（生产复用 `sessionStore.refreshNow`）。 */
  refreshSession?: () => Promise<unknown>;
  /** 取当前车链路指向的 VIN（生产复用 `carLink.vin`）；用于下发前切车校验。 */
  currentVin?: () => string | null | Promise<string | null>;
  /** 按 vin 持久化已消费帧指纹的存储桥；缺省则不持久化（仅内存去重）。 */
  storage?: RemoteStartStorage;
  now?: () => number;
  /** 下发回执超时（生产由 `carLink.send` 的现有超时机制执行）。 */
  timeoutMs?: number;
}

export interface RemoteStartService {
  sendRemoteStart(input: RemoteStartInput): Promise<RemoteStartResult>;
}

// ── 已消费帧去重（内存 + 按 vin 持久化） ──────────────────────────────

const MAX_CONSUMED_FINGERPRINTS = 64;
const CONSUMED_STORAGE_PREFIX = 'remoteStart.consumedFrames';

/** 按 vin 分桶的已消费帧指纹；键为 vin，值为指纹集合。 */
const consumedByVin = new Map<string, Set<string>>();
/** 已从持久化存储 hydrate 过的 vin，避免每次选帧重复读盘。 */
const hydratedVins = new Set<string>();
let lastSelectedFrameLength: number | null = null;

/** 仅在测试中清空「已消费帧」记录（含 hydrate 标记，便于重新从注入存储加载）。 */
export function __resetConsumedFrames(): void {
  consumedByVin.clear();
  hydratedVins.clear();
  lastSelectedFrameLength = null;
}

/** 最近一次选中的帧字节长度（130/131/132），供测试与诊断确认兼容选取。 */
export function __lastSelectedFrameLength(): number | null {
  return lastSelectedFrameLength;
}

const MAGIC = 'XPBKTH';
const PREFERRED_FRAME_LEN = 131;
const COMPAT_FRAME_LENS = [130, 132];
const LOGIN_EXPIRED_CODES = new Set([12010101, 12010104, 12010206, 12010203]);

/** 本地存储桥（与 `remote-start-store.ts` 同一套用法）；测试可注入内存实现。 */
export interface RemoteStartStorage {
  get(key: string): Promise<string | null>;
  set(key: string, value: string): Promise<void>;
  remove(key: string): Promise<void>;
}

function consumedStorageKey(vin: string): string {
  const id = typeof vin === 'string' ? vin.trim() : '';
  return id ? `${CONSUMED_STORAGE_PREFIX}.${id}` : CONSUMED_STORAGE_PREFIX;
}

/**
 * 帧指纹：`r4+seq`（字节 10..16）与 `sha256(frame)` 再 SHA-256 后取前 16 hex。
 * 保留 `r4+seq` 仅供诊断；去重/持久化用 16 hex，避免长串膨胀。
 */
function frameFingerprint(frame: Uint8Array): string {
  const region = frame.length >= 16 ? toHex(frame.subarray(10, 16)) : '';
  const digest = toHex(sha256(utf8(`${region}:${toHex(sha256(frame))}`)));
  return digest.slice(0, 16);
}

async function hydrateConsumed(deps: RemoteStartDeps, vin: string): Promise<Set<string>> {
  let set = consumedByVin.get(vin);
  if (!set) {
    set = new Set<string>();
    consumedByVin.set(vin, set);
  }
  if (hydratedVins.has(vin)) return set;
  hydratedVins.add(vin);
  const storage = deps.storage;
  if (!storage) return set;
  try {
    const raw = await storage.get(consumedStorageKey(vin));
    if (raw) {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        for (const item of parsed) if (typeof item === 'string') set.add(item);
      }
    }
  } catch {
    // 存储损坏/不可读按「无历史」处理，不阻塞下发。
  }
  return set;
}

async function persistConsumed(deps: RemoteStartDeps, vin: string, set: Set<string>): Promise<void> {
  const storage = deps.storage;
  if (!storage) return;
  try {
    const kept = Array.from(set).slice(-MAX_CONSUMED_FINGERPRINTS);
    await storage.set(consumedStorageKey(vin), JSON.stringify(kept));
  } catch {
    // 持久化失败不影响本次下发；内存去重仍生效。
  }
}

function authListOf(data: RemoteStartAuthData): string[] {
  if (Array.isArray(data)) {
    return data.filter((item): item is string => typeof item === 'string');
  }
  if (data && typeof data === 'object' && Array.isArray((data as { authDataList?: unknown }).authDataList)) {
    return (data as { authDataList: unknown[] }).authDataList.filter(
      (item): item is string => typeof item === 'string',
    );
  }
  return [];
}

/** 严格校验 base64：去空白后必须标准字符集、可选 `=` 填充，且长度 %4==0。 */
function assertStrictBase64(entry: string): string {
  const compact = entry.replace(/\s+/g, '');
  if (compact.length === 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(compact) || compact.length % 4 !== 0) {
    throw new Error('remote start: auth frame is not valid base64');
  }
  return compact;
}

/**
 * 严格解析一条服务端 `XPBKTH` 帧：
 * - base64 严格合法（空白字符除外）；
 * - ≥ 16 B 且以 `XPBKTH` 开头；
 * - `authLen[8:10]`（大端）等于整帧长度；
 * - 从第 16 B 起 TLV 完整闭合且 KI/ED/SN 都存在。
 * 任何一项不合法都抛明确错误，不回退为静默跳过。
 */
function decodeXpbkthFrame(entry: string): Uint8Array {
  if (typeof entry !== 'string') throw new Error('remote start: auth frame must be a string');
  const compact = assertStrictBase64(entry);
  const bytes = base64Decode(compact);
  if (bytes.length < 16) throw new Error(`remote start: auth frame too short (${bytes.length} B)`);
  for (let i = 0; i < MAGIC.length; i++) {
    if (bytes[i] !== MAGIC.charCodeAt(i)) {
      throw new Error('remote start: auth frame missing XPBKTH magic');
    }
  }
  const authLen = (bytes[8] << 8) | bytes[9];
  if (authLen !== bytes.length) {
    throw new Error(`remote start: authLen ${authLen} != frame length ${bytes.length}`);
  }
  const tags = new Set<string>();
  let offset = 16;
  while (offset < bytes.length) {
    if (offset + 4 > bytes.length) throw new Error('remote start: truncated TLV header');
    const tag = String.fromCharCode(bytes[offset], bytes[offset + 1]);
    const dataLen = (bytes[offset + 2] << 8) | bytes[offset + 3];
    const next = offset + 4 + dataLen;
    if (next > bytes.length) throw new Error(`remote start: TLV ${tag} overruns frame`);
    tags.add(tag);
    offset = next;
  }
  if (offset !== bytes.length) throw new Error('remote start: TLV does not close on frame end');
  for (const required of ['KI', 'ED', 'SN']) {
    if (!tags.has(required)) throw new Error(`remote start: auth frame missing ${required} TLV`);
  }
  return bytes;
}

/**
 * 选帧：优先 131 B；无 131 B 则兼容 130/132 B；跳过已消费帧。
 * 非法帧的错误在此逐条吞掉并继续，最终无可用帧时统一抛出，由调用方翻译成用户文案。
 * 已消费指纹按 vin 持久化，进程重启后仍能避免复用。
 */
async function selectAuthFrame(
  deps: RemoteStartDeps,
  vin: string,
  entries: string[],
): Promise<Uint8Array> {
  const consumed = await hydrateConsumed(deps, vin);
  const preferred: Uint8Array[] = [];
  const compatible: Uint8Array[] = [];
  for (const entry of entries) {
    let frame: Uint8Array;
    try {
      frame = decodeXpbkthFrame(entry);
    } catch {
      continue;
    }
    if (frame.length === PREFERRED_FRAME_LEN) preferred.push(frame);
    else if (COMPAT_FRAME_LENS.includes(frame.length)) compatible.push(frame);
  }
  for (const frame of [...preferred, ...compatible]) {
    const fingerprint = frameFingerprint(frame);
    if (consumed.has(fingerprint)) continue;
    consumed.add(fingerprint);
    lastSelectedFrameLength = frame.length;
    await persistConsumed(deps, vin, consumed);
    return frame;
  }
  throw new Error('remote start: no unused XPBKTH auth frame');
}

// ── 错误分类 ────────────────────────────────────────────────────────────────

function errorCode(e: unknown): number | undefined {
  if (e && typeof e === 'object') {
    const code = (e as { code?: unknown }).code;
    if (typeof code === 'number') return code;
  }
  return undefined;
}

function errorText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/** 登录态失效：四个认证拒收码，或 HTTP 401 / 明确会话失效文案。 */
function isLoginExpired(e: unknown): boolean {
  const code = errorCode(e);
  if (code !== undefined && LOGIN_EXPIRED_CODES.has(code)) return true;
  if (e && typeof e === 'object' && (e as { status?: unknown }).status === 401) return true;
  return /登录状态已过期|未登录|会话.*(?:失效|过期)|401/.test(errorText(e));
}

// ── 回执解析 ────────────────────────────────────────────────────────────────

/** 从 `carLink.send` 的回执里取下行 `msg_content`；取不到视为无回执/超时。 */
function replyEcho(reply: RemoteStartCommandResult | boolean | void): unknown {
  if (reply === null || reply === undefined || reply === false) return undefined;
  if (typeof reply === 'object') {
    if ('echo' in reply) return (reply as RemoteStartCommandResult).echo;
    // 兼容直接返回 msg_content 的 mock/通道。
    if ('code' in reply || 'msg_content' in reply) return reply;
  }
  return undefined;
}

/** 从下发回执里取非空错误文案（`error`）；无则 undefined。 */
function replyErrorText(reply: RemoteStartCommandResult | boolean | void): string | undefined {
  if (reply && typeof reply === 'object') {
    const err = (reply as RemoteStartCommandResult).error;
    if (typeof err === 'string' && err.trim() !== '') return err;
  }
  return undefined;
}

// ── 核心流程 ────────────────────────────────────────────────────────────────

async function runRemoteStart(
  deps: RemoteStartDeps,
  opts: RemoteStartOptions,
): Promise<RemoteStartResult> {
  const enabled = deps.enabled ?? REMOTE_START_CLOUD_ENABLED;
  if (!enabled) return { ok: false, reason: 'disabled' };

  let auth: RemoteStartAuthData;
  try {
    auth = await deps.fetchAuthData();
  } catch (e) {
    if (!isLoginExpired(e)) {
      return { ok: false, code: errorCode(e), message: errorText(e) };
    }
    // 登录过期：刷新一次会话后重试一次取帧。
    let refreshed = false;
    try {
      if (deps.refreshSession) {
        await deps.refreshSession();
        refreshed = true;
      }
    } catch {
      refreshed = false;
    }
    if (!refreshed) {
      return { ok: false, code: errorCode(e), message: REMOTE_START_LOGIN_EXPIRED_FEEDBACK };
    }
    try {
      auth = await deps.fetchAuthData();
    } catch (e2) {
      return {
        ok: false,
        code: errorCode(e2),
        message: isLoginExpired(e2)
          ? REMOTE_START_LOGIN_EXPIRED_FEEDBACK
          : errorText(e2),
      };
    }
  }

  let frame: Uint8Array;
  try {
    frame = await selectAuthFrame(deps, opts.vin, authListOf(auth));
  } catch {
    return { ok: false, message: REMOTE_START_NO_AUTH_FEEDBACK };
  }

  // 下发前切车校验：取帧用的是 opts.vin，若此刻车链路已切到别的车，则不下发。
  if (deps.currentVin) {
    let currentVin: string | null;
    try {
      currentVin = await deps.currentVin();
    } catch {
      currentVin = null;
    }
    if (typeof currentVin === 'string' && currentVin !== '' && currentVin !== opts.vin) {
      return { ok: false, message: REMOTE_START_VEHICLE_SWITCHED_FEEDBACK };
    }
  }

  const command = remoteStartCommand(buildRemoteStartToken(frame));

  let reply: RemoteStartCommandResult | boolean | void;
  try {
    reply = await deps.sendCommand(command, deps.timeoutMs);
  } catch {
    return { ok: false, message: REMOTE_START_TIMEOUT_FEEDBACK };
  }

  const echo = replyEcho(reply);
  if (echo === undefined) {
    // 无 echo：若通道带回非空 error 文案则透传（非超时错误），否则才当超时。
    return { ok: false, message: replyErrorText(reply) ?? REMOTE_START_TIMEOUT_FEEDBACK };
  }

  const parsed = parseRemoteStartReply(echo);
  if (isRemoteStartSuccess(parsed.code)) {
    return { ok: true, code: parsed.code };
  }
  return {
    ok: false,
    code: parsed.code,
    message: remoteStartFailureMessage(parsed.code, parsed.msg),
  };
}

// ── 默认入口（生产依赖运行时动态加载，避免 Node 单测把 RN 拉进来） ────────────

async function defaultDeps(vin: string): Promise<RemoteStartDeps> {
  const [{ sessionStore }, { carLink }] = await Promise.all([
    import('./session'),
    import('./car'),
  ]);
  return {
    fetchAuthData: () =>
      sessionStore.call(
        '/digital-key/v1/key/ble/getXpKeyAuthData',
        { vin, count: 300, autoCreateKey: false },
        // 禁用内层续期：登录过期由本服务层统一刷新一次后重试，避免双重续期。
        { retryOnExpired: false },
      ),
    sendCommand: (command, timeoutMs) => carLink.send(command as never, timeoutMs),
    refreshSession: () => sessionStore.refreshNow(),
    currentVin: () => carLink.vin,
    storage: nativeStorage(),
  };
}

/**
 * 默认存储桥：按需取原生门面（模块顶层不静态 import `./native`，否则 Node 单测加载
 * 本文件时会把 react-native 拉进来）。取不到时退化为空存储，读写错误一律吞掉。
 */
function nativeStorage(): RemoteStartStorage {
  const load = (): { storageGet(key: string): Promise<string | null>; storageSet(key: string, value: string): Promise<void>; storageRemove(key: string): Promise<void> } | null => {
    try {
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const mod = require('./native') as
        | { native?: { storageGet(key: string): Promise<string | null>; storageSet(key: string, value: string): Promise<void>; storageRemove(key: string): Promise<void> } }
        | undefined;
      return mod && mod.native ? mod.native : null;
    } catch {
      return null;
    }
  };
  return {
    get: async (key) => {
      try {
        return (await load()?.storageGet(key)) ?? null;
      } catch {
        return null;
      }
    },
    set: async (key, value) => {
      try {
        await load()?.storageSet(key, value);
      } catch {}
    },
    remove: async (key) => {
      try {
        await load()?.storageRemove(key);
      } catch {}
    },
  };
}

async function defaultSendRemoteStart(input: RemoteStartInput): Promise<RemoteStartResult> {
  try {
    const deps = await defaultDeps(input.vin);
    return await runRemoteStart(deps, { vin: input.vin });
  } catch (e) {
    return { ok: false, reason: 'unsupported', message: errorText(e) };
  }
}

/**
 * 远程启动入口。
 *
 * - `sendRemoteStart(input)`：生产默认入口，使用运行时的会话/车控依赖。
 * - `sendRemoteStart(deps, opts)`：纯逻辑注入入口，供单测与调用方覆盖依赖。
 */
export function sendRemoteStart(input: RemoteStartInput): Promise<RemoteStartResult>;
export function sendRemoteStart(
  deps: RemoteStartDeps,
  opts: RemoteStartOptions,
): Promise<RemoteStartResult>;
export async function sendRemoteStart(
  first: RemoteStartInput | RemoteStartDeps,
  second?: RemoteStartOptions,
): Promise<RemoteStartResult> {
  if (second) return runRemoteStart(first as RemoteStartDeps, second);
  return defaultSendRemoteStart(first as RemoteStartInput);
}

/** 兼容旧导出：按注入依赖构造服务。 */
export function createRemoteStartService(deps: RemoteStartDeps): RemoteStartService {
  return {
    sendRemoteStart: (input: RemoteStartInput) => runRemoteStart(deps, { vin: input.vin }),
  };
}
