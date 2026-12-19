/**
 * XPeng 三代蓝牙数字钥匙（V3）Auth0 / Auth1 帧构造与响应解析。
 *
 * 帧布局来自 w2 native 规格 §4.1 / §4.2；响应语义来自 w1 Java 字节码
 * （Auth0Response / Auth1Response / CarCtrlAuthPackagerV3）。
 *
 * 纯 TS：不读时钟、不用随机数、不做 IO；AES/HMAC 走注入的 V3Crypto。
 */
import { concat } from './bytes.ts';
import {
  V3MessageType,
  V3_AES_IV,
  V3_AES_KEY_SIZE,
  V3ProtocolError,
  RkeStatus,
} from './ble-v3-types.ts';
import type { V3Crypto } from './ble-v3-types.ts';
import {
  decodeTlv,
  encodeTlv,
  packV3Message,
  xorMin,
} from './ble-v3-codec.ts';
import { defaultV3Crypto } from './ble-v3-crypto.ts';

/** Auth0 factor TLV 输入（native getAuth0FactorTlvData）。m/m2 为 u64，需支持 BigInt。 */
export interface V3Auth0FactorParams {
  m: bigint | number;
  data: Uint8Array;
  subType: number;
  m2: bigint | number;
}

/** Polling config TLV 输入（native getPollingConfigTlvData）。 */
export interface V3PollingConfigParams {
  flags: number;
  pollingData: Uint8Array;
  arg2: Uint8Array;
  arg4: Uint8Array;
  h: number;
}

/** Auth0 完整请求输入（createBleKeyV3Auth0RequestWithInput）。 */
export interface V3Auth0RequestParams extends V3Auth0FactorParams, V3PollingConfigParams {
  /** 明文外层 TLV(0xa0) 的值（官方为 indicator）。 */
  a0Data: Uint8Array;
  /** AES-256 key（服务端 token 的 authKey，32 字节）。 */
  authKey: Uint8Array;
  crypto?: V3Crypto;
}

/** Auth1 请求输入（createBleKeyV3Auth1RequestWithInput）。 */
export interface V3Auth1RequestParams {
  /** LE32 写入 TLV(0x7f52)/TLV(1)。 */
  r12: number;
  /** safeToken（token 的 message 段）。 */
  safeToken: Uint8Array;
  /** HKDF 派生的 sessionKey，XOR 取 min(len(tlv), len(sessionKey))。 */
  sessionKey: Uint8Array;
}

/** Auth0 响应解析结果（0x7f51 容器嵌套 TLV 1/2）。 */
export interface V3Auth0Response {
  r01: Uint8Array;
  r1: Uint8Array;
}

/** Auth1 响应解析结果（TLV 0x10 status，AUTH_FAILED 时读 TLV 0x11 errorCode）。 */
export interface V3Auth1Response {
  status: number;
  errorCode?: number;
}

function le32(value: number): Uint8Array {
  const out = new Uint8Array(4);
  new DataView(out.buffer).setUint32(0, value >>> 0, true);
  return out;
}

function le64(value: bigint | number): Uint8Array {
  let x = typeof value === 'bigint' ? value : BigInt(Math.trunc(value));
  const mask = BigInt(0xff);
  const out = new Uint8Array(8);
  for (let i = 0; i < 8; i++) {
    out[i] = Number(x & mask);
    x >>= BigInt(8);
  }
  return out;
}

/**
 * Auth0 factor 明文 TLV（native getAuth0FactorTlvData）：
 * `TLV(0x7f50, TLV(1, LE64(m)) ‖ TLV(2, data) ‖ TLV(3, LE32(subType)) ‖ TLV(4, LE64(m2)))`。
 * data 为空时 native 返回错误码 3（无输出），这里返回 null。
 */
export function buildAuth0FactorTlv(params: V3Auth0FactorParams): Uint8Array | null {
  const { m, data, subType, m2 } = params;
  if (data.length === 0) return null;
  const inner = concat(
    encodeTlv(1, le64(m))!,
    encodeTlv(2, data)!,
    encodeTlv(3, le32(subType))!,
    encodeTlv(4, le64(m2))!,
  );
  return encodeTlv(0x7f50, inner);
}

/**
 * Auth0 polling config 明文 TLV（native getPollingConfigTlvData）：
 * `TLV(0x7f53, TLV(1, LE32(flags) ‖ u8(len(pollingData)) ‖ pollingData)
 *            ‖ TLV(2, arg2) ‖ TLV(3, arg4) ‖ TLV(4, [h & 0xff]))`。
 * arg2 / arg4 为空时 native 返回错误码 4 / 5（无输出），这里返回 null。
 */
export function buildPollingConfigTlv(params: V3PollingConfigParams): Uint8Array | null {
  const { flags, pollingData, arg2, arg4, h } = params;
  if (arg2.length === 0 || arg4.length === 0) return null;
  const tlv1Value = concat(
    le32(flags),
    new Uint8Array([pollingData.length & 0xff]),
    pollingData,
  );
  const inner = concat(
    encodeTlv(1, tlv1Value)!,
    encodeTlv(2, arg2)!,
    encodeTlv(3, arg4)!,
    encodeTlv(4, new Uint8Array([h & 0xff]))!,
  );
  return encodeTlv(0x7f53, inner);
}

/**
 * 构造 Auth0 完整请求信封（type=1，native createBleKeyV3Auth0RequestWithInput）：
 * - 明文 = `TLV(0x7f50, ...) ‖ TLV(0x7f53, ...)`；
 * - payload = `TLV(0xa0, a0Data)`（不加密）`‖ AES-256-CBC-PKCS5(plain, authKey, IV=V3_AES_IV)`；
 * - CRC16 覆盖整个 payload（TLV(0xa0) + 密文）。
 */
export function buildAuth0Request(params: V3Auth0RequestParams): Uint8Array {
  const { a0Data, authKey } = params;
  if (a0Data.length === 0) {
    throw new V3ProtocolError('invalid_argument', 'a0Data must not be empty');
  }
  if (authKey.length !== V3_AES_KEY_SIZE) {
    throw new V3ProtocolError('invalid_argument', 'authKey must be 32 bytes');
  }
  const factor = buildAuth0FactorTlv(params);
  if (factor === null) {
    throw new V3ProtocolError('invalid_argument', 'auth0 data must not be empty');
  }
  const polling = buildPollingConfigTlv(params);
  if (polling === null) {
    throw new V3ProtocolError('invalid_argument', 'arg2 and arg4 must not be empty');
  }
  const tlvA0 = encodeTlv(0xa0, a0Data);
  if (tlvA0 === null) {
    throw new V3ProtocolError('invalid_argument', 'a0Data TLV encode failed');
  }
  const crypto = params.crypto ?? defaultV3Crypto;
  const plain = concat(factor, polling);
  const cipher = crypto.aesCbcEncryptPkcs5(plain, authKey, V3_AES_IV);
  return packV3Message(V3MessageType.AUTH0, concat(tlvA0, cipher));
}

/**
 * Auth1 factor 明文 TLV（native getAuth1FactorTlvData）：
 * `TLV(0x7f52, TLV(1, LE32(r12)) ‖ TLV(2, data))`。
 * data 为空时 native 返回错误码 2（无输出），这里返回 null。
 */
export function buildAuth1FactorTlv(params: {
  r12: number;
  data: Uint8Array;
}): Uint8Array | null {
  if (params.data.length === 0) return null;
  const inner = concat(
    encodeTlv(1, le32(params.r12))!,
    encodeTlv(2, params.data)!,
  );
  return encodeTlv(0x7f52, inner);
}

/**
 * 构造 Auth1 完整请求信封（type=2，native createBleKeyV3Auth1RequestWithInput）：
 * `TLV(0x7f52, TLV(1, LE32(r12)) ‖ TLV(2, safeToken))` → `xorMin(sessionKey)` → 信封。
 */
export function buildAuth1Request(params: V3Auth1RequestParams): Uint8Array {
  const tlv = buildAuth1FactorTlv({ r12: params.r12, data: params.safeToken });
  if (tlv === null) {
    throw new V3ProtocolError('invalid_argument', 'safeToken must not be empty');
  }
  if (params.sessionKey.length === 0) {
    throw new V3ProtocolError('invalid_argument', 'sessionKey must not be empty');
  }
  const body = xorMin(tlv, params.sessionKey);
  if (body.length === 0) {
    throw new V3ProtocolError('invalid_argument', 'auth1 body must not be empty');
  }
  return packV3Message(V3MessageType.AUTH1, body);
}

/**
 * 解析 Auth0 响应 payload（type=1 信封的 payload，即 AES 密文）：
 * AES-256-CBC-PKCS5 解密 → 外层 TLV `0x7f51` 容器 → 嵌套 TLV 1 / 2 → `{r01, r1}`。
 * 缺失的嵌套 tag 按官方 Java 语义返回空字节数组。
 */
export function parseAuth0Response(
  payload: Uint8Array,
  opts: { authKey: Uint8Array; crypto?: V3Crypto },
): V3Auth0Response {
  if (opts.authKey.length !== V3_AES_KEY_SIZE) {
    throw new V3ProtocolError('invalid_argument', 'authKey must be 32 bytes');
  }
  const crypto = opts.crypto ?? defaultV3Crypto;
  const plain = crypto.aesCbcDecryptPkcs5(payload, opts.authKey, V3_AES_IV);
  if (plain.length === 0) {
    throw new V3ProtocolError('tlv_invalid', 'empty auth0 response');
  }

  let container: Uint8Array | null = null;
  let offset = 0;
  while (offset < plain.length) {
    const tlv = decodeTlv(plain.subarray(offset));
    if (tlv === null) {
      throw new V3ProtocolError('tlv_invalid', 'malformed auth0 response TLV');
    }
    if (tlv.tag === 0x7f51) {
      container = tlv.value;
      break;
    }
    offset += tlv.totalSize;
  }
  if (container === null) {
    throw new V3ProtocolError('tlv_invalid', 'missing auth0 response container');
  }

  let r01 = new Uint8Array(0);
  let r1 = new Uint8Array(0);
  offset = 0;
  while (offset < container.length) {
    const nested = decodeTlv(container.subarray(offset));
    if (nested === null) {
      throw new V3ProtocolError('tlv_invalid', 'malformed auth0 response nested TLV');
    }
    if (nested.tag === 1) r01 = nested.value.slice();
    else if (nested.tag === 2) r1 = nested.value.slice();
    offset += nested.totalSize;
  }
  return { r01, r1 };
}

/**
 * 解析 Auth1 响应 payload（type=2 信封的 payload）：
 * `xorMin(sessionKey)` → TLV `0x10` status；`status === AUTH_FAILED(2)` 时读 `0x11` errorCode。
 */
export function parseAuth1Response(
  payload: Uint8Array,
  opts: { sessionKey: Uint8Array },
): V3Auth1Response {
  if (opts.sessionKey.length === 0) {
    throw new V3ProtocolError('invalid_argument', 'sessionKey must not be empty');
  }
  const plain = xorMin(payload, opts.sessionKey);
  if (plain.length === 0) {
    throw new V3ProtocolError('tlv_invalid', 'empty auth1 response');
  }

  let status: number | undefined;
  let errorCode: number | undefined;
  let offset = 0;
  while (offset < plain.length) {
    const tlv = decodeTlv(plain.subarray(offset));
    if (tlv === null) {
      throw new V3ProtocolError('tlv_invalid', 'malformed auth1 response TLV');
    }
    if (tlv.tag === 0x10) {
      if (tlv.value.length === 0) {
        throw new V3ProtocolError('tlv_invalid', 'empty auth1 status TLV');
      }
      status = tlv.value[0];
    } else if (tlv.tag === 0x11) {
      if (tlv.value.length === 0) {
        throw new V3ProtocolError('tlv_invalid', 'empty auth1 errorCode TLV');
      }
      errorCode = tlv.value[0];
    }
    offset += tlv.totalSize;
  }
  if (status === undefined) {
    throw new V3ProtocolError('tlv_invalid', 'missing auth1 status TLV');
  }
  if (status === RkeStatus.AUTH_FAILED) {
    if (errorCode === undefined) {
      throw new V3ProtocolError('tlv_invalid', 'missing auth1 errorCode TLV');
    }
    return { status, errorCode };
  }
  return { status };
}
