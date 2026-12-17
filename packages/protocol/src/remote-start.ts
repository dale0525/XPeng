/**
 * 远程启动（云端 MQTT 路线）的协议纯函数：`service_type:9 / msg_content.cmd_type:6`。
 *
 * 事实来源：docs/research/xpeng-app-teardown.md §5.6 —— 官方 App 发出的真实请求是
 * `{"cmd_type":6,"token":"<TOKEN>"}`。`<TOKEN>` 由服务端动态签发（XPBKTH 数字钥匙帧），
 * 客户端不能本地生成，也不能入库或打印。本模块零 RN 依赖，可被 Node 单测直接 import。
 */

import { concat, toHex } from './bytes.ts';

const MAGIC_TEXT = 'XPBKTH';
const MAGIC_BYTES = [0x58, 0x50, 0x42, 0x4b, 0x54, 0x48] as const;
/** 官方目标形态：`authData` 131 B、完整帧 132 B，token 278 hex。 */
const MIN_AUTH_DATA_LEN = 7;
/**
 * 上限收紧到 254：`frame = authData ‖ [0x01]`，7 B 前缀里的长度字段是单字节
 * `frame.length & 0xff`，127/255 处的单字节会溢出。254 保证 frame=255 恰好落在
 * 单字节可表示的最大值，不需要改前缀格式（与 `ble.ts` 的 2B 长度不同路径）。
 */
const MAX_AUTH_DATA_LEN = 254;
const CMD_REMOTE_START = 0x01;

/** 远程启动 `msg_content` 的形状：`{ cmd_type: 6, token }`。 */
export interface RemoteStartContent {
  cmd_type: 6;
  token: string;
}

/** 构造远程启动的 `msg_content`。token 为空（含纯空白）直接抛错，绝不发空 token 请求。 */
export function buildRemoteStartContent(token: string): RemoteStartContent {
  if (typeof token !== 'string' || token.trim() === '') {
    throw new Error('remote start token is required');
  }
  return { cmd_type: 6, token: token.trim() };
}

/** st=9 回执里用得到的字段；缺失时一律为 undefined，不猜默认值。 */
export interface RemoteStartReply {
  code?: number;
  msg?: string;
  /** 门锁字段（输入端为 snake_case，输出统一 camelCase，供 P0b 使用）。 */
  driverDoorLockSt?: number;
  tempLockSt?: number;
  driverDoorAjarSt?: number;
  passengerDoorAjarSt?: number;
  rearLeftDoorAjarSt?: number;
  rearRightDoorAjarSt?: number;
  trunkAjarSt?: number;
}

/** 回执输入字段（snake_case）→ 输出键（camelCase）。 */
const DOOR_FIELDS: ReadonlyArray<[string, Exclude<keyof RemoteStartReply, 'code' | 'msg'>]> = [
  ['driver_door_lock_st', 'driverDoorLockSt'],
  ['temp_lock_st', 'tempLockSt'],
  ['driver_door_ajar_st', 'driverDoorAjarSt'],
  ['passenger_door_ajar_st', 'passengerDoorAjarSt'],
  ['rear_left_door_ajar_st', 'rearLeftDoorAjarSt'],
  ['rear_right_door_ajar_st', 'rearRightDoorAjarSt'],
  ['trunk_ajar_st', 'trunkAjarSt'],
];

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function finiteNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function text(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

/**
 * 解析 st=9 回执。
 *
 * 兼容三种常见入参：完整下行报文（`{ msg_content: {...} }`）、已取出的 `msg_content`、
 * 以及门锁字段挂在 `instant.door` 下的结构。字段缺失或报文非法时不抛错，对应字段为
 * undefined。
 */
export function parseRemoteStartReply(frame: unknown): RemoteStartReply {
  let root: Record<string, unknown> | undefined;
  if (typeof frame === 'string') {
    try {
      root = asRecord(JSON.parse(frame));
    } catch {
      root = undefined;
    }
  } else {
    root = asRecord(frame);
  }
  if (!root) return {};

  const rawContent =
    typeof root.msg_content === 'string'
      ? (() => {
          try {
            return JSON.parse(root.msg_content as string);
          } catch {
            return undefined;
          }
        })()
      : root.msg_content;
  const content = asRecord(rawContent) ?? root;
  const instant = asRecord(content.instant) ?? asRecord(root.instant);
  const door = asRecord(content.door) ?? asRecord(instant?.door) ?? asRecord(root.door);

  const reply: RemoteStartReply = {};
  const code = finiteNumber(content.code) ?? finiteNumber(root.code);
  if (code !== undefined) reply.code = code;
  const msg =
    text(content.msg) ??
    text(content.desc) ??
    text(content.error_message) ??
    text(root.msg) ??
    text(root.desc) ??
    text(root.error_message);
  if (msg !== undefined) reply.msg = msg;

  for (const [wireField, outField] of DOOR_FIELDS) {
    const value =
      finiteNumber(content[wireField]) ??
      finiteNumber(door?.[wireField]) ??
      finiteNumber(root[wireField]);
    if (value !== undefined) reply[outField] = value;
  }
  return reply;
}

/**
 * CRC-32 变体：等价于 Python `zlib.crc32(data, 0xFFFFFFFF) ^ 0xFFFFFFFF`。
 *
 * 内层 `zlibCrc32` 完整复现 CPython `zlib.crc32(data, prev)` 语义：`prev` 是按本函数
 * 上一次返回的、已完成最终异或的 CRC；标准多项式 0xEDB88320。外层再异或一次即得本
 * 协议 token 前缀里的 4 字节 CRC（实车逐字节验证）。
 */
function crc32Update(state: number, data: Uint8Array): number {
  let c = state >>> 0;
  for (let i = 0; i < data.length; i++) {
    c ^= data[i];
    for (let k = 0; k < 8; k++) c = c & 1 ? (c >>> 1) ^ 0xedb88320 : c >>> 1;
  }
  return c >>> 0;
}

/** 复现 Python `zlib.crc32(data, prev)`：`prev` 为已完成最终异或的 CRC。 */
export function zlibCrc32(data: Uint8Array, prev = 0): number {
  const raw = crc32Update((prev ^ 0xffffffff) >>> 0, data);
  return (raw ^ 0xffffffff) >>> 0;
}

/** token 实际使用的 CRC：`zlib.crc32(frame, 0xFFFFFFFF) ^ 0xFFFFFFFF`。 */
export function crc32Variant(data: Uint8Array): number {
  return (zlibCrc32(data, 0xffffffff) ^ 0xffffffff) >>> 0;
}

/**
 * 构造远程启动内层：`authData ‖ [0x01]`（追加 cmd 0x01）。
 *
 * 注意：内层 `authData` 的 `authLen[8:10]` 保持原 `authData` 长度（131），**不改成 132**。
 */
export function remoteStartFrame(authData: Uint8Array): Uint8Array {
  return concat(authData, [CMD_REMOTE_START]);
}

/**
 * 构造 token 的 7 字节前缀：`00 | frame.length & 0xff | crc32(大端) | 00`。
 *
 * 与官方抓包帧在 `XPBKTH` 前多出的 `00 84 <4B> 00` 完全同构（§6.34b）。
 */
export function remoteStartPrefix(frame: Uint8Array): Uint8Array {
  const crc = crc32Variant(frame);
  return new Uint8Array([
    0x00,
    frame.length & 0xff,
    (crc >>> 24) & 0xff,
    (crc >>> 16) & 0xff,
    (crc >>> 8) & 0xff,
    crc & 0xff,
    0x00,
  ]);
}

function assertAuthData(authData: Uint8Array): void {
  if (!(authData instanceof Uint8Array)) {
    throw new Error('remote start authData must be a Uint8Array');
  }
  if (authData.length < MIN_AUTH_DATA_LEN) {
    throw new Error(`remote start authData too short: ${authData.length} bytes`);
  }
  if (authData.length > MAX_AUTH_DATA_LEN) {
    throw new Error(`remote start authData too long: ${authData.length} bytes`);
  }
  for (let i = 0; i < MAGIC_BYTES.length; i++) {
    if (authData[i] !== MAGIC_BYTES[i]) {
      throw new Error(`remote start authData must start with magic "${MAGIC_TEXT}"`);
    }
  }
}

/**
 * 把服务端下发的 `authData`（`getXpKeyAuthData` 返回的 `authDataList[i]` base64 解码后
 * 的原始字节，magic `XPBKTH`，目标 131 B）编码成可下发的远程启动 `token`。
 *
 * 逐字节配方（实车已验证，禁止自创）：
 *   frame  = authData ‖ [0x01]                       // 132 B
 *   crc    = zlib.crc32(frame, 0xFFFFFFFF) ^ 0xFFFFFFFF
 *   prefix = [00, frame.length & 0xff, crc BE(4B), 00]
 *   token  = lowercaseHex(prefix ‖ frame)            // 139 B → 278 hex
 */
export function buildRemoteStartToken(authData: Uint8Array): string {
  assertAuthData(authData);
  const frame = remoteStartFrame(authData);
  const prefix = remoteStartPrefix(frame);
  return toHex(concat(prefix, frame));
}

/** 成功码兼容 `200` 与 `0`。 */
export function isRemoteStartSuccess(code?: number): boolean {
  return code === 200 || code === 0;
}

const FAILURE_MESSAGES: Record<number, string> = {
  300: '操作失败，请重试',
  10905: '车辆已下电，当前不可用',
  10906: '主驾有人，锁车不可用',
  10907: '请关闭车门与前后盖再重试',
  10908: '当前锁车不可用',
  10910: '请驻车后重试',
  10912: '请关闭车门与前后盖再重试',
  12010101: '登录状态已过期，请重新登录',
  12010104: '登录状态已过期，请重新登录',
  12010206: '登录状态已过期，请重新登录',
  12010203: '登录状态已过期，请重新登录',
};

/**
 * 把失败码翻译成中文提示。只有 `code === undefined`（网络/超时/无回执）才提示超时；
 * `code === 0` 是成功码（服务层不会走到这里），不当作超时。已知码按 §6.19 码表翻译；
 * 未知码回退服务端 `msg`，再退化为通用文案。
 */
export function remoteStartFailureMessage(code?: number, msg?: string): string {
  if (code === undefined) {
    return '远程启动请求超时，请稍后重试';
  }
  const translated = FAILURE_MESSAGES[code];
  if (translated !== undefined) return translated;
  if (typeof msg === 'string' && msg.trim() !== '') return msg;
  return `远程启动失败（${code}）`;
}
