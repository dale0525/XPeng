/**
 * XPeng 三代蓝牙数字钥匙（V3）纯离线编解码层。
 *
 * 逐指令复刻 native `libbledata` 的字节级行为（w2 规格 §2 / §3），包括 4 个
 * native quirk；这些 quirk 是协议事实，不得"修正"，否则与车端/官方客户端不兼容。
 *
 * 纯 TS：不读时钟、不用随机数、不做 IO。CRC32 复用既有 `ble.ts` 的 `crc32Init0`。
 */
import { crc32Init0 } from './ble.ts';
import { V3MessageType, V3ProtocolError } from './ble-v3-types.ts';
import type { V3Frame } from './ble-v3-types.ts';

/** CRC-16/KERMIT：init 0、反射多项式 0x8408、无最终异或（native calc_crc16_ccitt）。 */
export function crc16CcittKermit(data: Uint8Array): number {
  let crc = 0;
  for (let i = 0; i < data.length; i++) {
    crc ^= data[i];
    for (let k = 0; k < 8; k++) {
      crc = (crc & 1) !== 0 ? (crc >>> 1) ^ 0x8408 : crc >>> 1;
    }
  }
  return crc & 0xffff;
}

/** 大端读取；缓冲不足时缺失字节按 0 处理（避免越界读取的不确定性）。 */
function readBeSafe(buf: Uint8Array, offset: number, length: number): number {
  let value = 0;
  for (let i = 0; i < length; i++) {
    value = value * 256 + (offset + i < buf.length ? buf[offset + i] : 0);
  }
  return value;
}

/**
 * TLV tag 编码所需字节数（native tlvTagSizeEncode）。
 *
 * QUIRK-3a：`(tag & 0xff) === 0` 返回 0（encodeTlv 因此返回 null）。
 * 编码端按 `tag <= 0xff → 1 字节`，不看低 5 位。
 */
export function tlvTagSizeEncode(tag: number): number {
  const t = tag & 0xffff;
  if ((t & 0xff) === 0) return 0;
  let n = 1;
  let x = t;
  while (x > 0xff) {
    x >>>= 8;
    n++;
  }
  return n;
}

/**
 * TLV length 编码所需字节数（native tlvLenSizeEncode）。
 *
 * QUIRK-1：`len >= 0x80 && (len & 0xff) === 0`（256/512/...）返回 1，编码器随后写出
 * 长度字节 0x00 + 完整 value，解码方读成 length=0。
 * QUIRK-2：位检测只看 `x & 0xff00`，`len >= 0x10000` 时少算字节数（V3 信封 len 是
 * u8，协议内不可达）。
 */
export function tlvLenSizeEncode(len: number): number {
  if (len < 0x80) return 1;
  if ((len & 0xff) === 0) return 1;
  let n = 1;
  let x = len;
  for (;;) {
    const cont = (x & 0xff00) !== 0;
    n++;
    x >>>= 8;
    if (!cont) break;
  }
  return n;
}

/**
 * TLV 编码（native encodeTlvMessage）。
 *
 * - tag 以最小字节数大端写入（1 或 2 字节）；
 * - lenSize==1 直接写单字节长度（无 0x80 前缀）；否则头字节 `0x80 | (lenSize-1)` +
 *   `lenSize-1` 字节大端长度；
 * - QUIRK-3：`(tag & 0xff) === 0` 或 `value === null`（即使 len=0）返回 null；
 *   `value` 非 null 且 len=0 返回两字节 `tag 00`；
 * - 低 5 位为 0x1f 的单字节 tag（如 0x7f）编码后解码歧义（见 tlvTagSizeDecode）；
 * - 2 字节 tag 若首字节低 5 位非 0x1f（如 0x0201）解码端按单字节 tag 解析。
 */
export function encodeTlv(tag: number, value: Uint8Array | null): Uint8Array | null {
  const t = tag & 0xffff;
  const tagSize = tlvTagSizeEncode(t);
  if (tagSize === 0 || value === null) return null;
  const n = value.length;
  const lenSize = tlvLenSizeEncode(n);
  const out = new Uint8Array(tagSize + lenSize + n);
  // tag：最小字节数大端（先写低字节，再向高位回写）。
  let x = t;
  let pos = tagSize - 1;
  for (;;) {
    out[pos] = x & 0xff;
    pos--;
    if (x < 0x100) break;
    x >>>= 8;
  }
  // 长度字段。
  if (lenSize === 1) {
    out[tagSize] = n & 0xff;
  } else {
    let p = tagSize + lenSize - 1;
    let v = n;
    if (v !== 0) {
      for (;;) {
        const next = v >>> 8;
        const cont = v > 0xff;
        out[p] = v & 0xff;
        p--;
        v = next;
        if (!cont) break;
      }
    }
    out[p] = 0x80 | (lenSize - 1);
  }
  out.set(value, tagSize + lenSize);
  return out;
}

/**
 * TLV tag 字节数（native tlvTagSizeDecode）。
 *
 * 解码端规则：首字节 `(b0 & 0x1f) !== 0x1f` → 1 字节；否则从 b1 起读，
 * 只要当前字节 bit7 为 1 就继续，返回 `i + 1`。
 */
export function tlvTagSizeDecode(buf: Uint8Array): number {
  if (buf.length === 0) return 0;
  if ((buf[0] & 0x1f) !== 0x1f) return 1;
  let i = 1;
  while (i < buf.length && (buf[i] & 0x80) !== 0) i++;
  return i + 1;
}

/** 解码 TLV tag（native tlvTagDecode / getTlvTag）；首字节为 0 时返回 {tag:0, tagSize:0}。 */
export function decodeTlvTag(buf: Uint8Array): { tag: number; tagSize: number } {
  if (buf.length === 0 || buf[0] === 0) return { tag: 0, tagSize: 0 };
  const tagSize = tlvTagSizeDecode(buf);
  return { tag: readBeSafe(buf, 0, tagSize), tagSize };
}

/**
 * TLV length 字段字节数（native getTlvLenSizeDecode）。
 * `0x80` / `0xff` 为非法头字节，返回 0；否则返回 `(b & 0x7f) + 1`。
 */
export function getTlvLenSizeDecode(buf: Uint8Array, tagSize: number): number {
  const b = tagSize < buf.length ? buf[tagSize] : 0;
  if (b < 0x80) return 1;
  if (b === 0x80 || b === 0xff) return 0;
  return (b & 0x7f) + 1;
}

/** TLV 长度（native getTlvLength）：非法头字节返回 `{lenSize:0, length:0}`。 */
export function getTlvLength(
  buf: Uint8Array,
  tagSize: number,
): { lenSize: number; length: number } {
  const b = tagSize < buf.length ? buf[tagSize] : 0;
  if (b < 0x80) return { lenSize: 1, length: b };
  if (b === 0x80 || b === 0xff) return { lenSize: 0, length: 0 };
  const k = b & 0x7f;
  return { lenSize: k + 1, length: readBeSafe(buf, tagSize + 1, k) };
}

/** TLV 总字节数 = tagSize + lenSize + len（native getTlvTotalSize，不校验缓冲长度）。 */
export function getTlvTotalSize(buf: Uint8Array): number {
  const tagSize = tlvTagSizeDecode(buf);
  const { lenSize, length } = getTlvLength(buf, tagSize);
  return tagSize + lenSize + length;
}

/** 已解出的 TLV（decodeTlv 返回值）。 */
export interface V3Tlv {
  tag: number;
  tagSize: number;
  lenSize: number;
  length: number;
  totalSize: number;
  value: Uint8Array;
}

/**
 * 严格解码一个 TLV：长度头非法或总长超出缓冲返回 null。
 * 注意：这里不套用 `nextBleKeyV3Content` 的"长度字节为 0 拒绝"规则。
 */
export function decodeTlv(buf: Uint8Array): V3Tlv | null {
  if (buf.length === 0) return null;
  const { tag, tagSize } = decodeTlvTag(buf);
  if (tagSize === 0) return null;
  const { lenSize, length } = getTlvLength(buf, tagSize);
  if (lenSize === 0) return null;
  const totalSize = tagSize + lenSize + length;
  if (totalSize > buf.length) return null;
  const valueOffset = tagSize + lenSize;
  return {
    tag,
    tagSize,
    lenSize,
    length,
    totalSize,
    value: buf.subarray(valueOffset, totalSize),
  };
}

/** 取首个 TLV（native tlvMessageGetNext）：总长超过 size 或缓冲不足返回 null。 */
export function tlvMessageGetNext(buf: Uint8Array, size: number): Uint8Array | null {
  if (buf.length < 2) return null;
  const total = getTlvTotalSize(buf);
  if (total > size || total > buf.length) return null;
  return buf.subarray(0, total);
}

/** nextBleKeyV3Content 返回的内容视图（对应 native 内容结构体）。 */
export interface V3TlvContent {
  tagSize: number;
  /** native 结构体里截断为 u8 的 totalSize（TLV > 255 字节会错位）。 */
  totalSize: number;
  tag: number;
  /** native 结构体里截断为 u8 的 valueLen。 */
  valueLen: number;
  value: Uint8Array;
}

/**
 * 内容迭代入口（native nextBleKeyV3Content）。
 *
 * 除 tag/tagSize/lenSize 非零校验外，native 还拒绝长度字节为 0 或长度为 0 的
 * TLV（`(len & 0xff) != 0 && len != 0`）——QUIRK-1 编码出的 256 字节 TLV 因此无法解析。
 */
export function nextBleKeyV3Content(
  buf: Uint8Array,
  size: number = buf.length,
): V3TlvContent | null {
  const tlv = tlvMessageGetNext(buf, size);
  if (tlv === null) return null;
  const { tag, tagSize } = decodeTlvTag(tlv);
  const { lenSize, length } = getTlvLength(tlv, tagSize);
  if (tagSize === 0 || tag === 0 || lenSize === 0) return null;
  if ((length & 0xff) === 0 || length === 0) return null;
  const total = getTlvTotalSize(tlv);
  const valueOffset = tagSize + lenSize;
  return {
    tagSize,
    totalSize: total & 0xff,
    tag,
    valueLen: length & 0xff,
    value: tlv.subarray(valueOffset, valueOffset + length),
  };
}

/** V3 请求/解析路径的 XOR：`out[i] = data[i] ^ key[i]`，长度 = min(len(data), len(key))。 */
export function xorMin(data: Uint8Array, key: Uint8Array): Uint8Array {
  const n = Math.min(data.length, key.length);
  const out = new Uint8Array(n);
  for (let i = 0; i < n; i++) out[i] = data[i] ^ key[i];
  return out;
}

/**
 * 循环密钥流 XOR（native `BLERescueKeyData::xorData`）：输出长度 = dataLen。
 * 仅 legacy / rescue Auth1 路径使用；V3 请求与解析一律走 xorMin，勿混用。
 */
export function xorCyclic(data: Uint8Array, key: Uint8Array): Uint8Array {
  if (key.length === 0) {
    throw new V3ProtocolError('invalid_argument', 'xor key must not be empty');
  }
  const out = new Uint8Array(data.length);
  for (let i = 0; i < data.length; i++) out[i] = data[i] ^ key[i % key.length];
  return out;
}

/**
 * 打包 V3 信封（native copyBleV3MessageRawData）：
 * `[type u8][len u8][payload][crc16 LE]`，CRC16 只覆盖 payload。
 */
export function packV3Message(type: number, payload: Uint8Array): Uint8Array {
  if (!Number.isInteger(type) || type < 0 || type > 0xff) {
    throw new V3ProtocolError('invalid_argument', 'V3 message type must be a uint8');
  }
  if (payload.length > 0xff) {
    throw new V3ProtocolError('frame_invalid', 'V3 message payload exceeds 255 bytes');
  }
  const crc = crc16CcittKermit(payload);
  const out = new Uint8Array(payload.length + 4);
  out[0] = type;
  out[1] = payload.length;
  out.set(payload, 2);
  out[2 + payload.length] = crc & 0xff;
  out[3 + payload.length] = (crc >>> 8) & 0xff;
  return out;
}

/**
 * 解出首个 V3 信封（native nextBleKeyV3Message）：缓冲不足返回 null。
 * 与 native 一致，这里不校验 CRC（调用方可用 crc16CcittKermit 比对 frame.crc16）。
 */
export function unpackV3Message(buf: Uint8Array): V3Frame | null {
  if (buf.length < 2) return null;
  const total = buf[1] + 4;
  if (total > buf.length) return null;
  const len = buf[1];
  return {
    type: buf[0],
    len,
    payload: buf.slice(2, 2 + len),
    crc16: buf[2 + len] | (buf[3 + len] << 8),
    total,
  };
}

/** 单帧有效性判定（native isEffectiveBLEKeyV3MessageData）：type ∈ [1,5] 且 len+4 === total。 */
export function isEffectiveV3MessageData(type: number, len: number, total: number): boolean {
  return type >= V3MessageType.AUTH0 && type <= V3MessageType.RESERVED && len + 4 === total;
}

/**
 * 迭代拼接流中的 V3 信封（native decodeBleKeyV3CanMessage 的循环语义）：
 * 遇到不完整/非法帧即停止，不抛错。
 */
export function* iterV3Messages(buf: Uint8Array): Generator<V3Frame, void, void> {
  let offset = 0;
  while (offset < buf.length) {
    const frame = unpackV3Message(buf.subarray(offset));
    if (frame === null) return;
    yield frame;
    offset += frame.total;
  }
}

/**
 * 打包 V3 TBox 外层帧（native TBoxMessage::bleTboxMessage）：
 * `[len u16 BE][crc32 u32 BE][type u8][payload]`，CRC32 为 init 0 / 无最终异或，只覆盖 payload。
 */
export function packV3Tbox(payload: Uint8Array, type: number): Uint8Array {
  if (!Number.isInteger(type) || type < 0 || type > 0xff) {
    throw new V3ProtocolError('invalid_argument', 'TBox message type must be a uint8');
  }
  if (payload.length > 0xffff) {
    throw new V3ProtocolError('frame_invalid', 'TBox payload exceeds 65535 bytes');
  }
  const crc = crc32Init0(payload);
  const out = new Uint8Array(7 + payload.length);
  out[0] = (payload.length >>> 8) & 0xff;
  out[1] = payload.length & 0xff;
  out[2] = (crc >>> 24) & 0xff;
  out[3] = (crc >>> 16) & 0xff;
  out[4] = (crc >>> 8) & 0xff;
  out[5] = crc & 0xff;
  out[6] = type;
  out.set(payload, 7);
  return out;
}

/**
 * createKeyStringCommandPayloadV3（native hexStrToByte）：把 hex 字符串按每 2 个字符
 * 解成字节；奇数长度时最后一个半字节被丢弃。偶数前缀必须是严格 hex
 * （`/^[0-9a-fA-F]*$/`，不用 parseInt 的宽松解析），否则抛固定错误，不回显输入。
 */
export function keyStringCommandPayload(hexString: string): Uint8Array {
  const usable = hexString.length - (hexString.length % 2);
  if (!/^[0-9a-fA-F]*$/.test(hexString.slice(0, usable))) {
    throw new V3ProtocolError('invalid_argument', 'key string payload must be hex');
  }
  const out = new Uint8Array(usable / 2);
  for (let i = 0; i < out.length; i++) {
    out[i] = parseInt(hexString.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}
