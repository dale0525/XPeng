/**
 * XPeng 三代蓝牙数字钥匙（V3）通用响应解析管线。
 *
 * 逐层对齐 w2 native 规格 §5（解密分派 → TLV 内容分派 → output messages → 语义解码）：
 * - 支持一条数据流中拼接多帧 V3 信封，逐帧校验 CRC16 与 type；
 * - 解密：type 1 走 AES-256-CBC（IV 固定），type 2/3/4 走 xorMin(sessionKey)；
 * - 显式拒绝 `flag=1 && type ∈ {0,5}`（不复刻 native 未初始化堆缓冲缺陷）；
 * - TLV 内容分派按 §5.3：0x7f51→type 1、0x7f6f→type 5、0x10/0x11/0x12→type 2/3/4、
 *   0xd0..0xd9 特殊大内容→type 6..13（未知→0xff）；
 * - 语义解码：Auth0Response、RkeControl、CommonResponse；其余状态类只保留分类后的
 *   原始 payload 字节。
 *
 * 纯 TS：不读时钟、不用随机数、不做 IO。
 */
import {
  V3MessageType,
  V3_AES_IV,
  V3_AES_KEY_SIZE,
  V3_RESCUE_MAGIC,
  V3ProtocolError,
} from './ble-v3-types.ts';
import type { V3Crypto, V3Frame } from './ble-v3-types.ts';
import {
  crc16CcittKermit,
  nextBleKeyV3Content,
  unpackV3Message,
  xorMin,
} from './ble-v3-codec.ts';
import type { V3TlvContent } from './ble-v3-codec.ts';
import { defaultV3Crypto } from './ble-v3-crypto.ts';

/** native handleXPBleKeyV3Content 产出的 output message（type 1..13 / 0xff）。 */
export interface V3OutputMessage {
  /** 1=Auth0Response, 2=CommonStatus, 3=CommonErrorCode, 4=CommonErrorReason, 5=RkeControl, 6..13 状态类, 0xff=未知。 */
  type: number;
  /** 分类后的 payload 字节（固定长度类已按 native 规则做 0xff 填充）。 */
  payload: Uint8Array;
}

export interface V3Auth0ResponseEvent {
  event: 'auth0Response';
  rand01: number;
  rand1: number;
}

export interface V3RkeControlEvent {
  event: 'carControlResult';
  controlId: number;
  controlState: number;
}

export interface V3CommonResponseEvent {
  event: 'commonResponse';
  commonStatus: number;
  commonErrorCode: number;
  commonErrorReason: Uint8Array | null;
}

export type V3SemanticEvent =
  | V3Auth0ResponseEvent
  | V3RkeControlEvent
  | V3CommonResponseEvent;

/** parseV3Response 的解析选项。 */
export interface V3ParseOptions {
  /** true 表示 payload 已加密（flag=1）；默认 true。 */
  encrypted?: boolean;
  /** type 2/3/4 的 XOR 密钥（sessionKey）；encrypted=true 且出现 type 2/3/4 时必填。 */
  sessionKey?: Uint8Array;
  /** type 1 的 AES-256 密钥（authKey，32 字节）；encrypted=true 且出现 type 1 时必填。 */
  authKey?: Uint8Array;
  crypto?: V3Crypto;
}

/** parseV3Response 返回值。 */
export interface V3ParsedResponse {
  frames: V3Frame[];
  messages: V3OutputMessage[];
  events: V3SemanticEvent[];
}

/** 应急/救援路径魔数检测（native isRescueBleKeyV3Message：前 4 字节 "yjys"）。 */
export function isRescueV3Message(data: Uint8Array): boolean {
  if (data.length < V3_RESCUE_MAGIC.length) return false;
  for (let i = 0; i < V3_RESCUE_MAGIC.length; i++) {
    if (data[i] !== V3_RESCUE_MAGIC[i]) return false;
  }
  return true;
}

function le32At(buf: Uint8Array, offset: number): number {
  return (
    (buf[offset] |
      (buf[offset + 1] << 8) |
      (buf[offset + 2] << 16) |
      (buf[offset + 3] << 24)) >>>
    0
  );
}

function padCopy(value: Uint8Array, size: number): Uint8Array {
  const out = new Uint8Array(size);
  out.fill(0xff);
  const n = Math.min(size, value.length);
  out.set(value.subarray(0, n), 0);
  return out;
}

function writeNestedValue(
  payload: Uint8Array,
  offset: number,
  valueLen: number,
  value: Uint8Array,
): void {
  payload[offset] = valueLen & 0xff;
  const max = payload.length - offset - 1;
  if (max <= 0) return;
  const n = Math.min(value.length, max);
  payload.set(value.subarray(0, n), offset + 1);
}

function handleAuth0Container(value: Uint8Array): V3OutputMessage {
  const payload = new Uint8Array(0x12);
  let cur = 0;
  while (cur < value.length) {
    const nested = nextBleKeyV3Content(value.subarray(cur), value.length - cur);
    if (nested === null) {
      throw new V3ProtocolError('tlv_invalid', 'malformed nested auth0 response TLV');
    }
    if (nested.tag === 1) {
      writeNestedValue(payload, 0, nested.valueLen, nested.value);
    } else if (nested.tag === 2) {
      writeNestedValue(payload, 9, nested.valueLen, nested.value);
    }
    if (nested.totalSize === 0) {
      throw new V3ProtocolError('tlv_invalid', 'nested auth0 response TLV overflow');
    }
    cur += nested.totalSize;
  }
  return { type: 1, payload };
}

function handleRkeControlContainer(value: Uint8Array): V3OutputMessage {
  const payload = new Uint8Array(0x24);
  let cur = 0;
  while (cur < value.length) {
    const nested = nextBleKeyV3Content(value.subarray(cur), value.length - cur);
    if (nested === null) {
      throw new V3ProtocolError('tlv_invalid', 'malformed nested RKE response TLV');
    }
    if (nested.tag === 0x0a) {
      writeNestedValue(payload, 0, nested.valueLen, nested.value);
    } else if (nested.tag === 0x10) {
      writeNestedValue(payload, 9, nested.valueLen, nested.value);
    } else if (nested.tag === 0x11) {
      writeNestedValue(payload, 0x12, nested.valueLen, nested.value);
    } else if (nested.tag === 0x12) {
      writeNestedValue(payload, 0x1b, nested.valueLen, nested.value);
    }
    if (nested.totalSize === 0) {
      throw new V3ProtocolError('tlv_invalid', 'nested RKE response TLV overflow');
    }
    cur += nested.totalSize;
  }
  return { type: 5, payload };
}

function handleSpecialLargeContent(
  tag: number,
  value: Uint8Array,
): V3OutputMessage {
  switch (tag) {
    case 0xd0:
      return { type: 6, payload: padCopy(value, 0x61) };
    case 0xd1:
      return { type: 7, payload: padCopy(value, 6) };
    case 0xd2:
      return { type: 8, payload: padCopy(value, 0x44) };
    case 0xd3:
      return { type: 9, payload: padCopy(value, 10) };
    // 1A 待办（文档 §11.5）：native 0xd4/0xd6 输出含内部指针的结构体，长度待 1B 取证。
    // 此处先原样保留变长字节（不静默截断到固定长度）。
    case 0xd4:
      return { type: 10, payload: value.slice() };
    case 0xd6:
      return { type: 11, payload: value.slice() };
    case 0xd8:
      return { type: 12, payload: new Uint8Array([value.length > 0 ? value[0] : 0xff]) };
    case 0xd9:
      return { type: 13, payload: new Uint8Array([value.length > 0 ? value[0] : 0xff]) };
    default:
      return { type: 0xff, payload: value.slice() };
  }
}

/** handleXPBleKeyV3Content：单个 TLV 内容 → output message（忽略时返回 null）。 */
function handleContent(content: V3TlvContent): V3OutputMessage | null {
  if (content.tagSize === 2) {
    if (content.tag === 0x7f51) return handleAuth0Container(content.value);
    if (content.tag === 0x7f6f) return handleRkeControlContainer(content.value);
    return null;
  }
  const tag = content.tag & 0xff;
  if ((tag & 0xf0) === 0xd0) {
    return handleSpecialLargeContent(tag, content.value);
  }
  if (tag === 0x10) return { type: 2, payload: content.value.slice() };
  if (tag === 0x11) return { type: 3, payload: content.value.slice() };
  if (tag === 0x12) return { type: 4, payload: content.value.slice() };
  return null;
}

function parsePlainContents(plain: Uint8Array, out: V3OutputMessage[]): void {
  let cur = 0;
  while (cur < plain.length) {
    const content = nextBleKeyV3Content(plain.subarray(cur), plain.length - cur);
    if (content === null) {
      throw new V3ProtocolError('tlv_invalid', 'malformed V3 response TLV');
    }
    const message = handleContent(content);
    if (message !== null) out.push(message);
    if (content.totalSize === 0) {
      throw new V3ProtocolError('tlv_invalid', 'V3 response TLV size overflow');
    }
    cur += content.totalSize;
  }
}

function parseFrames(data: Uint8Array): V3Frame[] {
  const frames: V3Frame[] = [];
  let offset = 0;
  while (offset < data.length) {
    const frame = unpackV3Message(data.subarray(offset));
    if (frame === null) {
      throw new V3ProtocolError('frame_invalid', 'truncated V3 frame');
    }
    if (frame.crc16 !== crc16CcittKermit(frame.payload)) {
      throw new V3ProtocolError('frame_invalid', 'V3 frame CRC mismatch');
    }
    frames.push(frame);
    offset += frame.total;
  }
  return frames;
}

function decodeSemanticEvents(messages: V3OutputMessage[]): V3SemanticEvent[] {
  const events: V3SemanticEvent[] = [];
  for (const message of messages) {
    const payload = message.payload;
    if (message.type === 1) {
      if (payload.length >= 0x12 && payload[0] <= 4 && payload[9] <= 4) {
        events.push({
          event: 'auth0Response',
          rand01: le32At(payload, 1),
          rand1: le32At(payload, 0x0a),
        });
      }
    } else if (message.type === 5) {
      if (payload.length >= 0x24) {
        let hasPointer = false;
        for (let i = 0x0a; i < 0x12; i++) {
          if (payload[i] !== 0) {
            hasPointer = true;
            break;
          }
        }
        events.push({
          event: 'carControlResult',
          controlId: payload[1],
          controlState: hasPointer ? le32At(payload, 0x13) : 200,
        });
      }
    }
  }

  let hasCommon = false;
  let commonStatus = 0xffffffff;
  let commonErrorCode = 0xffffffff;
  let commonErrorReason: Uint8Array | null = null;
  for (const message of messages) {
    if (message.type === 2) {
      hasCommon = true;
      if (message.payload.length >= 4) commonStatus = le32At(message.payload, 0);
    } else if (message.type === 3) {
      hasCommon = true;
      if (message.payload.length >= 4) commonErrorCode = le32At(message.payload, 0);
    } else if (message.type === 4) {
      hasCommon = true;
      commonErrorReason = message.payload.slice();
    }
  }
  if (hasCommon) {
    events.push({
      event: 'commonResponse',
      commonStatus,
      commonErrorCode,
      commonErrorReason,
    });
  }
  return events;
}

/**
 * 解析一条或多条拼接的 V3 响应帧：
 * 信封迭代（校验 CRC16）→ 按 type 解密 → TLV 内容分派 → output messages → 语义事件。
 *
 * 负向行为：
 * - 空输入返回空结果；
 * - 截断帧 / CRC 不符 / 非法 type 抛 `frame_invalid`；
 * - `encrypted=true && type ∈ {0,5}` 抛 `unsupported`（native 未初始化缓冲缺陷，不复刻）；
 * - 畸形 TLV 或非法嵌套 TLV 抛 `tlv_invalid`；
 * - 缺少对应密钥抛 `invalid_argument`。
 */
export function parseV3Response(
  data: Uint8Array,
  opts: V3ParseOptions = {},
): V3ParsedResponse {
  const encrypted = opts.encrypted ?? true;
  const crypto = opts.crypto ?? defaultV3Crypto;
  const frames = parseFrames(data);
  const messages: V3OutputMessage[] = [];

  for (const frame of frames) {
    if (encrypted && (frame.type === 0 || frame.type === V3MessageType.RESERVED)) {
      throw new V3ProtocolError(
        'unsupported',
        'encrypted V3 reserved message type is unsupported',
      );
    }
    if (frame.type < V3MessageType.AUTH0 || frame.type > V3MessageType.RESERVED) {
      throw new V3ProtocolError('frame_invalid', 'unsupported V3 message type');
    }

    let plain: Uint8Array;
    if (!encrypted) {
      plain = frame.payload;
    } else if (frame.type === V3MessageType.AUTH0) {
      if (opts.authKey === undefined || opts.authKey.length !== V3_AES_KEY_SIZE) {
        throw new V3ProtocolError('invalid_argument', 'authKey must be 32 bytes');
      }
      plain = crypto.aesCbcDecryptPkcs5(frame.payload, opts.authKey, V3_AES_IV);
    } else {
      if (opts.sessionKey === undefined || opts.sessionKey.length === 0) {
        throw new V3ProtocolError('invalid_argument', 'sessionKey must not be empty');
      }
      plain = xorMin(frame.payload, opts.sessionKey);
    }
    parsePlainContents(plain, messages);
  }

  return { frames, messages, events: decodeSemanticEvents(messages) };
}
