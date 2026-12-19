/**
 * XPeng 三代蓝牙数字钥匙（V3）RKE / Notify 帧构造与 RKE 响应解析。
 *
 * 帧布局来自 w2 native 规格 §4.3 / §4.4；RKE 响应语义来自 w1 Java
 * RkeResponse / RkeRequest 字节码。纯 TS：不读时钟、不用随机数、不做 IO。
 */
import { concat } from './bytes.ts';
import {
  RKE_ACTION_TYPE,
  V3MessageType,
  V3RkeType,
  V3ProtocolError,
} from './ble-v3-types.ts';
import type { V3Crypto, V3RkeResult } from './ble-v3-types.ts';
import {
  decodeTlv,
  encodeTlv,
  packV3Message,
  xorMin,
} from './ble-v3-codec.ts';
import { defaultV3Crypto } from './ble-v3-crypto.ts';

/** RKE 明文输入（native getRKEDataWithRkeType）。 */
export interface V3RkePlainParams {
  rkeType: number;
  subType: number;
  data: Uint8Array;
}

/** RKE 请求输入（native createBleKeyV3RkeRequestWithInput）。 */
export interface V3RkeRequestParams extends V3RkePlainParams {
  /** 0 = 明文；非 0 = xorMin(sessionKey) ‖ HMAC-SHA256(hmacKey, plain)。 */
  authFlag?: number;
  sessionKey?: Uint8Array;
  hmacKey?: Uint8Array;
  crypto?: V3Crypto;
}

/** QueryState / NotifyState / NotifyPollingFuncState 请求输入（data 取所有字节按位或）。 */
export interface V3RkeOrDataRequestParams {
  subType: number;
  data: Uint8Array;
  authFlag?: number;
  sessionKey?: Uint8Array;
  hmacKey?: Uint8Array;
  crypto?: V3Crypto;
}

/** RkeControl 请求输入（rkeType 固定 0x7f62，data = keyId）。 */
export interface V3RkeControlRequestParams {
  subType: number;
  keyId: Uint8Array;
  authFlag?: number;
  sessionKey?: Uint8Array;
  hmacKey?: Uint8Array;
  crypto?: V3Crypto;
}

/** 车控请求输入（官方 Java RkeRequest 结构，authFlag 默认 1）。 */
export interface V3CarControlRequestParams {
  /** RkeAction 枚举的 action 字节（见 ble-v3-types RkeAction）。 */
  action: number;
  /** 0x0a TLV 的 ctrlId（官方 RkeManager 从 0 递增模 128）。 */
  controlId: number;
  sessionKey: Uint8Array;
  hmacKey: Uint8Array;
  authFlag?: number;
  crypto?: V3Crypto;
}

/** Notify 7 帧统一输入（tag 判别；c0/c4/c5/c6/c7/c8/c9）。 */
export type V3NotifyFrameParams =
  | {
      tag: 0xc0;
      /** LE16 值；或按官方 Java 两 int 参数用 a/b 给出低/高字节。 */
      value?: number;
      a?: number;
      b?: number;
      authFlag?: number;
      sessionKey?: Uint8Array;
    }
  | {
      tag: 0xc4;
      flag: number;
      /** 原生 float 参数，按 trunc(f * 10) 写入单字节。 */
      f: number;
      u32A: number;
      u32B: number;
      u32C: number;
      data: Uint8Array;
      authFlag?: number;
      sessionKey?: Uint8Array;
    }
  | {
      tag: 0xc5;
      flags: number;
      data: Uint8Array;
      authFlag?: number;
      sessionKey?: Uint8Array;
    }
  | {
      tag: 0xc6;
      flag: number;
      /** 原生 float 参数，按 trunc(f * 10) 写入单字节。 */
      f: number;
      u32A: number;
      u8B: number;
      u16C: number;
      u32D: number;
      data: Uint8Array;
      authFlag?: number;
      sessionKey?: Uint8Array;
    }
  | {
      tag: 0xc7;
      data: Uint8Array;
      authFlag?: number;
      sessionKey?: Uint8Array;
    }
  | { tag: 0xc8; value: number; authFlag?: number; sessionKey?: Uint8Array }
  | { tag: 0xc9; value: number; authFlag?: number; sessionKey?: Uint8Array };

/** RKE 响应解析选项。 */
export interface V3ParseRkeResponseOptions {
  sessionKey: Uint8Array;
  /** 默认 1（解密）；0 表示 payload 为明文。 */
  authFlag?: number;
}

function le16(value: number): Uint8Array {
  const out = new Uint8Array(2);
  new DataView(out.buffer).setUint16(0, value & 0xffff, true);
  return out;
}

function le32(value: number): Uint8Array {
  const out = new Uint8Array(4);
  new DataView(out.buffer).setUint32(0, value >>> 0, true);
  return out;
}

function readLeUint(value: Uint8Array): number {
  let result = 0;
  const n = Math.min(4, value.length);
  for (let i = 0; i < n; i++) {
    result |= value[i] << (i * 8);
  }
  return result >>> 0;
}

/**
 * RKE 明文 TLV（native getRKEDataWithRkeType）：
 * `TLV(rkeType, TLV(0x0a, [subType & 0xff]) ‖ TLV(0xb0, data))`。
 * data 为空时 native 返回错误码 8（无输出），这里返回 null。
 */
export function buildRkePlain(params: V3RkePlainParams): Uint8Array | null {
  const { rkeType, subType, data } = params;
  if (data.length === 0) return null;
  const inner = concat(
    encodeTlv(0x0a, new Uint8Array([subType & 0xff]))!,
    encodeTlv(RKE_ACTION_TYPE, data)!,
  );
  return encodeTlv(rkeType & 0xffff, inner);
}

/**
 * 构造 RKE 请求信封（type=3，native createBleKeyV3RkeRequestWithInput）：
 * - authFlag == 0：payload = 明文 TLV；
 * - authFlag != 0：payload = `xorMin(plain, sessionKey) ‖ HMAC-SHA256(hmacKey, plain)`。
 * 【推论】HMAC 参数按标准 HMAC-SHA256(key=hmacKey, msg=plain)（w1 Java 已确认）。
 */
export function buildRkeRequest(params: V3RkeRequestParams): Uint8Array {
  const plain = buildRkePlain(params);
  if (plain === null) {
    throw new V3ProtocolError('invalid_argument', 'rke data must not be empty');
  }
  const authFlag = params.authFlag ?? 0;
  if (authFlag === 0) {
    return packV3Message(V3MessageType.RKE, plain);
  }
  const { sessionKey, hmacKey } = params;
  if (sessionKey === undefined || sessionKey.length === 0) {
    throw new V3ProtocolError('invalid_argument', 'sessionKey must not be empty');
  }
  if (hmacKey === undefined || hmacKey.length === 0) {
    throw new V3ProtocolError('invalid_argument', 'hmacKey must not be empty');
  }
  const crypto = params.crypto ?? defaultV3Crypto;
  const xorPart = xorMin(plain, sessionKey);
  const mac = crypto.hmacSha256(hmacKey, plain);
  return packV3Message(V3MessageType.RKE, concat(xorPart, mac));
}

/** RkeControl 请求（rkeType 固定 0x7f62，data = keyId）。 */
export function buildRkeControlRequest(params: V3RkeControlRequestParams): Uint8Array {
  return buildRkeRequest({
    rkeType: V3RkeType.RKE_CONTROL,
    subType: params.subType,
    data: params.keyId,
    authFlag: params.authFlag,
    sessionKey: params.sessionKey,
    hmacKey: params.hmacKey,
    crypto: params.crypto,
  });
}

function orBytes(data: Uint8Array): number {
  let result = 0;
  for (const byte of data) result |= byte;
  return result & 0xff;
}

/** QueryState 请求（rkeType=0x7f60，data = [OR(data bytes)]）。 */
export function buildQueryStateRequest(params: V3RkeOrDataRequestParams): Uint8Array {
  if (params.data.length === 0) {
    throw new V3ProtocolError('invalid_argument', 'rke data must not be empty');
  }
  return buildRkeRequest({
    rkeType: V3RkeType.QUERY_STATE,
    subType: params.subType,
    data: new Uint8Array([orBytes(params.data)]),
    authFlag: params.authFlag,
    sessionKey: params.sessionKey,
    hmacKey: params.hmacKey,
    crypto: params.crypto,
  });
}

/** NotifyState 请求（rkeType=0x7f61，data = [OR(data bytes)]）。 */
export function buildNotifyStateRequest(params: V3RkeOrDataRequestParams): Uint8Array {
  if (params.data.length === 0) {
    throw new V3ProtocolError('invalid_argument', 'rke data must not be empty');
  }
  return buildRkeRequest({
    rkeType: V3RkeType.NOTIFY_STATE,
    subType: params.subType,
    data: new Uint8Array([orBytes(params.data)]),
    authFlag: params.authFlag,
    sessionKey: params.sessionKey,
    hmacKey: params.hmacKey,
    crypto: params.crypto,
  });
}

/** NotifyPollingFuncState 请求（rkeType=0x7f65，data = [OR(data bytes)]）。 */
export function buildNotifyPollingFuncStateRequest(
  params: V3RkeOrDataRequestParams,
): Uint8Array {
  if (params.data.length === 0) {
    throw new V3ProtocolError('invalid_argument', 'rke data must not be empty');
  }
  return buildRkeRequest({
    rkeType: V3RkeType.NOTIFY_POLLING_FUNC_STATE,
    subType: params.subType,
    data: new Uint8Array([orBytes(params.data)]),
    authFlag: params.authFlag,
    sessionKey: params.sessionKey,
    hmacKey: params.hmacKey,
    crypto: params.crypto,
  });
}

/**
 * 车控请求（集中封装，便于 1B 实车验证单点调整）。
 *
 * 【推论】按 w1 Java `RkeRequest.getData` 字节码结构：
 * - 外层 rkeType = `0x7f62`（secondRkeTag=98）；
 * - 内层 `0x0a` = ctrlId（messageId）；
 * - 内层 `0xb0` = action（RkeAction.action）；
 * - authFlag 默认 1（Java isNeedEncrypt 默认 true），payload 走 XOR + HMAC。
 * 车控动作码表与 0xb0 type 见 ble-v3-types 的 RkeAction / RKE_ACTION_TYPE；
 * 若 1B 实车验证发现动作映射或认证开关差异，只需在此函数调整。
 */
export function buildCarControlRequest(params: V3CarControlRequestParams): Uint8Array {
  return buildRkeRequest({
    rkeType: V3RkeType.RKE_CONTROL,
    subType: params.controlId,
    data: new Uint8Array([params.action & 0xff]),
    authFlag: params.authFlag ?? 1,
    sessionKey: params.sessionKey,
    hmacKey: params.hmacKey,
    crypto: params.crypto,
  });
}

function truncFloatByte(f: number): number {
  return Math.trunc(f * 10) & 0xff;
}

function buildNotifyTlv(params: V3NotifyFrameParams): Uint8Array {
  let tlv: Uint8Array | null;
  switch (params.tag) {
    case 0xc0: {
      const value =
        params.value !== undefined
          ? params.value
          : ((params.a ?? 0) & 0xff) | (((params.b ?? 0) & 0xff) << 8);
      tlv = encodeTlv(0xc0, le16(value));
      break;
    }
    case 0xc4: {
      if (params.data.length === 0) {
        throw new V3ProtocolError('invalid_argument', 'notify data must not be empty');
      }
      const value = concat(
        new Uint8Array([params.flag & 0xff, truncFloatByte(params.f)]),
        le32(params.u32A),
        le32(params.u32B),
        le32(params.u32C),
        params.data,
      );
      tlv = encodeTlv(0xc4, value);
      break;
    }
    case 0xc5: {
      const value = concat(
        le32(params.flags),
        new Uint8Array([params.data.length & 0xff]),
        params.data,
      );
      tlv = encodeTlv(0xc5, value);
      break;
    }
    case 0xc6: {
      if (params.data.length === 0) {
        throw new V3ProtocolError('invalid_argument', 'notify data must not be empty');
      }
      const value = concat(
        new Uint8Array([params.flag & 0xff, truncFloatByte(params.f)]),
        le32(params.u32A),
        new Uint8Array([params.u8B & 0xff]),
        le16(params.u16C),
        le32(params.u32D),
        params.data,
      );
      tlv = encodeTlv(0xc6, value);
      break;
    }
    case 0xc7: {
      if (params.data.length === 0) {
        throw new V3ProtocolError('invalid_argument', 'notify data must not be empty');
      }
      tlv = encodeTlv(0xc7, params.data);
      break;
    }
    case 0xc8:
      tlv = encodeTlv(0xc8, new Uint8Array([params.value & 0xff]));
      break;
    case 0xc9:
      tlv = encodeTlv(0xc9, new Uint8Array([params.value & 0xff]));
      break;
    default: {
      const tag = (params as { tag: number }).tag;
      throw new V3ProtocolError('invalid_argument', `unsupported notify tag ${tag}`);
    }
  }
  if (tlv === null) {
    throw new V3ProtocolError('invalid_argument', 'notify TLV encode failed');
  }
  return tlv;
}

/**
 * 构造 Notify 请求信封（type=4，native createBleKeyV3NotifyRequestWithInput）：
 * 7 种帧 `0xc0/c4/c5/c6/c7/c8/c9` 的 TLV 构造 + authFlag 分支
 * （authFlag != 0 时 body = xorMin(tlv, sessionKey)）。
 */
export function buildNotifyFrame(params: V3NotifyFrameParams): Uint8Array {
  const tlv = buildNotifyTlv(params);
  const authFlag = params.authFlag ?? 0;
  let body = tlv;
  if (authFlag !== 0) {
    if (params.sessionKey === undefined || params.sessionKey.length === 0) {
      throw new V3ProtocolError('invalid_argument', 'sessionKey must not be empty');
    }
    body = xorMin(tlv, params.sessionKey);
  }
  return packV3Message(V3MessageType.NOTIFY, body);
}

/**
 * 解析 RKE 响应 payload（type=3 信封的 payload）：
 * `xorMin(sessionKey)` → TLV `0x0a ctrlId` / `0x10 status` / `0x11 errorCode` /
 * `0x12 errorReason`；`0xd0..0xd9` 为 VehicleResponse 状态容器（本阶段仅识别跳过）。
 * 按 V3RkeResult 契约返回。
 */
export function parseRkeResponse(
  payload: Uint8Array,
  opts: V3ParseRkeResponseOptions,
): V3RkeResult {
  const authFlag = opts.authFlag ?? 1;
  let plain = payload;
  if (authFlag !== 0) {
    if (opts.sessionKey.length === 0) {
      throw new V3ProtocolError('invalid_argument', 'sessionKey must not be empty');
    }
    plain = xorMin(payload, opts.sessionKey);
  }
  if (plain.length === 0) {
    throw new V3ProtocolError('tlv_invalid', 'empty RKE response');
  }

  let controlId: number | undefined;
  let status: number | undefined;
  let errorCode: number | undefined;
  let errorReason: Uint8Array | undefined;
  let offset = 0;
  while (offset < plain.length) {
    const tlv = decodeTlv(plain.subarray(offset));
    if (tlv === null) {
      throw new V3ProtocolError('tlv_invalid', 'malformed RKE response TLV');
    }
    const value = tlv.value;
    if (tlv.tag === 0x0a) {
      if (value.length === 0) {
        throw new V3ProtocolError('tlv_invalid', 'empty RKE controlId TLV');
      }
      controlId = value[0];
    } else if (tlv.tag === 0x10) {
      if (value.length === 0) {
        throw new V3ProtocolError('tlv_invalid', 'empty RKE status TLV');
      }
      status = value[0];
    } else if (tlv.tag === 0x11) {
      errorCode = readLeUint(value);
    } else if (tlv.tag === 0x12) {
      errorReason = value.slice();
    }
    // 0xd0..0xd9 VehicleResponse 容器与未知 tag：识别并保留在原始 payload 中，此处跳过。
    offset += tlv.totalSize;
  }
  if (controlId === undefined || status === undefined) {
    throw new V3ProtocolError('tlv_invalid', 'missing RKE response field');
  }
  const result: V3RkeResult = { controlId, status };
  if (errorCode !== undefined) result.errorCode = errorCode;
  if (errorReason !== undefined) result.errorReason = errorReason;
  return result;
}
