/**
 * XPeng 三代蓝牙数字钥匙（V3）密码学原语。
 *
 * 语义来自 w1 Java 字节码证据（AlgorithmUtils 四个方法体均为标准 JCA 原语，无魔改）：
 * - AES/CBC/PKCS5Padding（encryptCbc / decryptCbc）；
 * - HMAC-SHA256；
 * - RFC 5869 HKDF-SHA256（extract + expand，L = outputLength 字节）。
 *
 * 只用既有 @noble/hashes 与 @noble/ciphers 的纯 JS 实现：不新增依赖、
 * 不 import 平台密码库、不读取时钟/随机数。
 */
import { cbc } from '@noble/ciphers/aes.js';
import { hkdf } from '@noble/hashes/hkdf.js';
import { hmac } from '@noble/hashes/hmac.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { concat } from './bytes.ts';
import {
  V3_AES_IV,
  V3_AES_KEY_SIZE,
  V3_AES_BLOCK_SIZE,
  V3_HKDF_SHA256_SIZE,
  V3ProtocolError,
} from './ble-v3-types.ts';
import type { V3Crypto } from './ble-v3-types.ts';

/** uint32 小端 4 字节（对应 native host_int32_to_little_endian 在 LE 上恒等）。 */
function le32(value: number): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(4);
  new DataView(out.buffer).setUint32(0, value >>> 0, true);
  return out;
}

/** AES 参数校验：key 必须 32B（AES-256），IV 必须 16B；不符合抛固定错误码。 */
function assertAesArgs(key: Uint8Array, iv: Uint8Array): void {
  if (key.length !== V3_AES_KEY_SIZE) {
    throw new V3ProtocolError('invalid_argument', 'AES key must be 32 bytes');
  }
  if (iv.length !== V3_AES_BLOCK_SIZE) {
    throw new V3ProtocolError('invalid_argument', 'AES IV must be 16 bytes');
  }
}

/** AES-256-CBC + PKCS#5/PKCS#7 padding（对应 Java AlgorithmUtils.encryptCbc）。 */
export function aesCbcEncryptPkcs5(
  plain: Uint8Array,
  key: Uint8Array,
  iv: Uint8Array,
): Uint8Array {
  assertAesArgs(key, iv);
  try {
    return cbc(key, iv).encrypt(plain);
  } catch {
    throw new V3ProtocolError('crypto_failed', 'AES-CBC encrypt failed');
  }
}

/** AES-256-CBC + PKCS#5/PKCS#7 去填充（对应 Java AlgorithmUtils.decryptCbc）。 */
export function aesCbcDecryptPkcs5(
  cipher: Uint8Array,
  key: Uint8Array,
  iv: Uint8Array,
): Uint8Array {
  assertAesArgs(key, iv);
  try {
    return cbc(key, iv).decrypt(cipher);
  } catch {
    throw new V3ProtocolError('crypto_failed', 'AES-CBC decrypt failed');
  }
}

/** 标准 HMAC-SHA256(key, msg)。 */
export function hmacSha256(key: Uint8Array, msg: Uint8Array): Uint8Array {
  try {
    return hmac(sha256, key, msg);
  } catch {
    throw new V3ProtocolError('crypto_failed', 'HMAC-SHA256 failed');
  }
}

/** 标准 RFC 5869 HKDF-SHA256(ikm, salt, info, length)。 */
export function hkdfSha256(
  ikm: Uint8Array,
  salt: Uint8Array,
  info: Uint8Array,
  length: number,
): Uint8Array {
  try {
    return hkdf(sha256, ikm, salt, info, length);
  } catch {
    throw new V3ProtocolError('crypto_failed', 'HKDF-SHA256 failed');
  }
}

/**
 * 派生 sessionKey（w1 §1.3 / §1.4）：
 * `HKDF-SHA256(ikm=authKey, salt=keyId, info=LE32(r0)||LE32(r1), 256)`。
 * 注意 inputKey（IKM）= authKey（32 字节）；8 字节随机数拼接 LE32(r0)‖LE32(r1)
 * 是 info，salt 是 keyId（与旧文档 be32 写法相反，以 Java 证据为准）。
 */
export function deriveSessionKey(
  authKey: Uint8Array,
  keyId: Uint8Array,
  r0: number,
  r1: number,
): Uint8Array {
  if (authKey.length !== V3_AES_KEY_SIZE) {
    throw new V3ProtocolError('invalid_argument', 'authKey must be 32 bytes');
  }
  if (keyId.length !== 16) {
    throw new V3ProtocolError('invalid_argument', 'keyId must be 16 bytes');
  }
  const info = concat(le32(r0), le32(r1));
  return hkdfSha256(authKey, keyId, info, V3_HKDF_SHA256_SIZE);
}

/**
 * 派生 RKE HMAC 密钥（w1 §1.3 / §1.4）：
 * `AES-256-CBC(key=authKey, IV=V3_AES_IV, PKCS#5(LE32(r01)||LE32(r12)))`，输出 16 字节。
 */
export function deriveHmacKey(authKey: Uint8Array, r01: number, r12: number): Uint8Array {
  if (authKey.length !== V3_AES_KEY_SIZE) {
    throw new V3ProtocolError('invalid_argument', 'authKey must be 32 bytes');
  }
  return aesCbcEncryptPkcs5(concat(le32(r01), le32(r12)), authKey, V3_AES_IV);
}

/** 默认密码学实现；W2/W3 可直接使用或注入替身。 */
export const defaultV3Crypto: V3Crypto = {
  aesCbcEncryptPkcs5,
  aesCbcDecryptPkcs5,
  hmacSha256,
  hkdfSha256,
  deriveSessionKey,
  deriveHmacKey,
};
