/**
 * V3 阶段 1A 底层契约回归：
 * 1. 83 条脱敏合成黄金向量（fixture 的 5 条 stage-0 笔误已按裁定修正并记录在 meta.corrections）；
 * 2. TLV / CRC / XOR / 信封 quirk 边界；
 * 3. V3AuthToken 布局与不透明封装边界；
 * 4. ble-v3-crypto 标准向量、确定性与密钥派生。
 *
 * 注意：fixture 里 auth0 的 m/m2 超过 2^53，JSON.parse 会丢精度；这里用 reviver 的
 * context.source 以 BigInt 读回原值（W2 读同一 fixture 时需同样处理）。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { concat, fromHex, toHex, utf8 } from '../packages/protocol/src/bytes.ts';
import { crc32Init0 } from '../packages/protocol/src/ble.ts';
import {
  RKE_ACTION_TYPE,
  RkeAction,
  RkeErrorCode,
  RkeStatus,
  V3MessageType,
  V3RkeType,
  V3ProtocolError,
  V3_AES_BLOCK_SIZE,
  V3_AES_IV,
  V3_AES_KEY_SIZE,
  V3_HKDF_SHA256_SIZE,
  V3_RESCUE_MAGIC,
} from '../packages/protocol/src/ble-v3-types.ts';
import {
  crc16CcittKermit,
  decodeTlv,
  decodeTlvTag,
  encodeTlv,
  getTlvLenSizeDecode,
  getTlvLength,
  getTlvTotalSize,
  isEffectiveV3MessageData,
  iterV3Messages,
  keyStringCommandPayload,
  nextBleKeyV3Content,
  packV3Message,
  packV3Tbox,
  tlvLenSizeEncode,
  tlvMessageGetNext,
  tlvTagSizeDecode,
  tlvTagSizeEncode,
  unpackV3Message,
  xorCyclic,
  xorMin,
} from '../packages/protocol/src/ble-v3-codec.ts';
import {
  aesCbcDecryptPkcs5,
  aesCbcEncryptPkcs5,
  defaultV3Crypto,
  deriveHmacKey,
  deriveSessionKey,
  hmacSha256,
  hkdfSha256,
} from '../packages/protocol/src/ble-v3-crypto.ts';
import {
  V3AuthToken,
  V3_TOKEN_MIN_SIZE,
} from '../packages/protocol/src/ble-v3-token.ts';

interface GoldenVector {
  id: string;
  category: string;
  description: string;
  source: string;
  confidence: string;
  input: Record<string, any>;
  expected: Record<string, any>;
  steps: string;
}

interface GoldenFixture {
  meta: {
    schema: number;
    synthetic: boolean;
    source: string;
    vector_count: number;
    confidence_levels: Record<string, string>;
    category_counts: Record<string, number>;
    corrections: Array<{
      id: string;
      original_expected: Record<string, unknown>;
      corrected_expected: Record<string, unknown>;
      basis: string;
    }>;
  };
  vectors: GoldenVector[];
}

const FIXTURE_URL = new URL('./ble-v3-golden-vectors.json', import.meta.url);
const fixtureText = readFileSync(FIXTURE_URL, 'utf8');
const fixture = JSON.parse(
  fixtureText,
  (key: string, value: unknown, context?: { source?: string }) => {
    if ((key === 'm' || key === 'm2') && typeof value === 'number' && context?.source) {
      return BigInt(context.source);
    }
    return value;
  },
) as GoldenFixture;

function vector(id: string): GoldenVector {
  const found = fixture.vectors.find((item) => item.id === id);
  if (!found) throw new Error(`missing golden vector ${id}`);
  return found;
}

function category(name: string): GoldenVector[] {
  return fixture.vectors.filter((item) => item.category === name);
}

const hex = (bytes: Uint8Array): string => toHex(bytes);

function le32(value: number): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(4);
  new DataView(out.buffer).setUint32(0, value >>> 0, true);
  return out;
}

function le64(value: bigint | number): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(8);
  new DataView(out.buffer).setBigUint64(0, typeof value === 'bigint' ? value : BigInt(value), true);
  return out;
}

function u16le(value: number): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(2);
  new DataView(out.buffer).setUint16(0, value & 0xffff, true);
  return out;
}

function be32(value: number): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(4);
  new DataView(out.buffer).setUint32(0, value >>> 0, false);
  return out;
}

/** 低熵合成字节序列（00 01 02 ...），仅用于单测，不是任何真实材料。 */
function synthBytes(length: number): Uint8Array<ArrayBuffer> {
  return Uint8Array.from({ length }, (_, i) => i & 0xff);
}

function valueFromTlvInput(input: Record<string, any>): Uint8Array | null {
  if ('value_hex' in input) {
    return input.value_hex === null ? null : fromHex(input.value_hex);
  }
  const length = input.value_len as number;
  const pattern = input.value_pattern as string;
  const out = new Uint8Array(length);
  for (let i = 0; i < length; i++) {
    if (pattern === 'byte i = i & 0xff') out[i] = i & 0xff;
    else if (pattern === '(i*7+3)&0xff') out[i] = (i * 7 + 3) & 0xff;
    else if (pattern === 'byte i = i') out[i] = i;
    else throw new Error(`unknown value_pattern ${pattern}`);
  }
  return out;
}

function bufferFromDecodeInput(input: Record<string, any>): Uint8Array {
  if ('bytes_hex' in input) return fromHex(input.bytes_hex);
  const head = fromHex(input.bytes_head_hex);
  const total = (input.bytes_len as number | undefined) ?? head.length;
  const out = new Uint8Array(total);
  out.set(head, 0);
  return out;
}

function auth0FactorTlv(input: Record<string, any>): Uint8Array {
  return encodeTlv(
    0x7f50,
    concat(
      encodeTlv(1, le64(input.m))!,
      encodeTlv(2, fromHex(input.data_hex))!,
      encodeTlv(3, le32(input.subType))!,
      encodeTlv(4, le64(input.m2))!,
    ),
  )!;
}

function pollingConfigTlv(input: Record<string, any>): Uint8Array {
  const polling = fromHex(input.polling_data_hex ?? input.data_hex);
  const tlv1Value = concat(le32(input.flags_u32), new Uint8Array([polling.length & 0xff]), polling);
  return encodeTlv(
    0x7f53,
    concat(
      encodeTlv(1, tlv1Value)!,
      encodeTlv(2, fromHex(input.arg2_hex))!,
      encodeTlv(3, fromHex(input.arg4_hex))!,
      encodeTlv(4, new Uint8Array([input.h & 0xff]))!,
    ),
  )!;
}

function rkePlainTlv(rkeType: number, subType: number, data: Uint8Array): Uint8Array {
  return encodeTlv(
    rkeType,
    concat(
      encodeTlv(0x0a, new Uint8Array([subType & 0xff]))!,
      encodeTlv(0xb0, data)!,
    ),
  )!;
}

// ---------------------------------------------------------------------------
// fixture 元数据与脱敏
// ---------------------------------------------------------------------------

test('黄金 fixture 元数据、脱敏、分类计数与裁定修正记录', () => {
  assert.equal(fixture.meta.schema, 1);
  assert.equal(fixture.meta.synthetic, true);
  assert.equal(fixture.meta.source, 'stage-0 静态协议重建的合成向量');
  assert.equal(fixture.meta.vector_count, 83);
  assert.equal(fixture.vectors.length, 83);

  const counts: Record<string, number> = {};
  for (const item of fixture.vectors) counts[item.category] = (counts[item.category] ?? 0) + 1;
  assert.deepEqual(fixture.meta.category_counts, counts);
  assert.equal(
    Object.values(counts).reduce((sum, n) => sum + n, 0),
    83,
  );
  assert.deepEqual(counts, {
    tlv_encode: 15,
    tlv_decode: 8,
    crc16: 4,
    crc32: 3,
    xor: 5,
    envelope: 5,
    auth0: 4,
    auth1: 5,
    rke: 10,
    notify: 10,
    tbox: 1,
    misc: 1,
    parser: 10,
    key_contract: 2,
  });

  for (const forbidden of [
    '/Volumes/',
    '.so',
    '.dex',
    'jadx',
    'libbledata',
    'source_binary',
    'key_addresses',
    'jni_wrappers',
  ]) {
    assert.equal(fixtureText.includes(forbidden), false, `fixture 不应包含 ${forbidden}`);
  }

  // 5 条 stage-0 手写笔误已按协调者裁定修正，并逐条记录依据。
  assert.deepEqual(
    fixture.meta.corrections.map((c) => c.id).sort(),
    ['key_01', 'notify_03', 'tlv_enc_10', 'tlv_enc_14', 'xor_min_03'],
  );
  for (const correction of fixture.meta.corrections) {
    assert.ok(correction.basis.length > 0);
    const target = vector(correction.id);
    for (const [field, corrected] of Object.entries(correction.corrected_expected)) {
      assert.deepEqual(target.expected[field], corrected, `${correction.id}.${field}`);
    }
  }

  // 5 条升级硬断言的 inferred_java_layer 向量保留硬断言标签。
  for (const id of ['auth0_04', 'rke_04', 'rke_10', 'parse_07', 'key_02']) {
    assert.equal(vector(id).confidence, 'inferred_java_layer', id);
  }
});

// ---------------------------------------------------------------------------
// 契约码表与常量
// ---------------------------------------------------------------------------

test('V3 码表与协议常量（保留官方怪点）', () => {
  assert.equal(hex(V3_AES_IV), 'ccf3e8342bd6071fde7270dfa0876bb8');
  assert.equal(V3_AES_KEY_SIZE, 32);
  assert.equal(V3_AES_BLOCK_SIZE, 16);
  assert.equal(V3_HKDF_SHA256_SIZE, 256);
  assert.equal(hex(V3_RESCUE_MAGIC), '796a7973');

  assert.equal(V3MessageType.AUTH0, 1);
  assert.equal(V3MessageType.AUTH1, 2);
  assert.equal(V3MessageType.RKE, 3);
  assert.equal(V3MessageType.NOTIFY, 4);
  assert.equal(V3MessageType.RESERVED, 5);

  assert.equal(RKE_ACTION_TYPE, 0xb0);
  assert.equal(RkeAction.CAR_CTRL_UNLOCK, 1);
  assert.equal(RkeAction.CAR_CTRL_LOCK, 2);
  assert.equal(RkeAction.CAR_CTRL_ENTER_BLE_PARK, 3);
  assert.equal(RkeAction.CAR_CTRL_UNLOCK_TRUNK, 4);
  assert.equal(RkeAction.CAR_CTRL_LOCK_NOT_POWER_OFF, 7);
  assert.equal(RkeAction.CAR_CTRL_OPEN_WINDOW, 12);
  assert.equal(RkeAction.CAR_CTRL_CLOSE_WINDOW, 13);
  assert.equal(RkeAction.CAR_CTRL_CLOSE_TRUNK, 14);
  assert.equal(RkeAction.CAR_CTRL_FLASH_LIGHT, 38);
  // 官方怪点：WHISTLE 与 OPEN_LEFT_SLID_DOOR 同为 39。
  assert.equal(RkeAction.CAR_CTRL_WHISTLE, 39);
  assert.equal(RkeAction.CAR_CTRL_OPEN_LEFT_SLID_DOOR, 39);
  assert.equal(RkeAction.CAR_CTRL_CLOSE_LEFT_SLID_DOOR, 56);
  assert.equal(RkeAction.CAR_CTRL_OPEN_RIGHT_SLID_DOOR, 57);
  assert.equal(RkeAction.CAR_CTRL_CLOSE_RIGHT_SLID_DOOR, 58);
  assert.equal(RkeAction.CAR_CTRL_REQ_AUTO_PARK, 68);
  assert.equal(RkeAction.CAR_CTRL_REQ_SUPER_LOCK_UNLOCK, 81);
  assert.equal(RkeAction.CAR_CTRL_REQ_SUPER_LOCK_LOCK, 82);
  assert.equal(RkeAction.CAR_CTRL_REQ_OPEN_LEFT_FRONT_ELECTRIC_DOOR, 83);
  assert.equal(RkeAction.CAR_CTRL_REQ_CLOSE_RIGHT_REAR_ELECTRIC_DOOR, 90);
  assert.equal(RkeAction.QUERY_COMMON, 1);
  assert.equal(RkeAction.QUERY_ALL, 31);
  assert.equal(RkeAction.SUBSCRIBE_PART, 7);
  // 官方怪点：LOGIN_* / REQUEST_POLLING_STATUS 的 action 为 0xB0（Java byte -80）。
  assert.equal(RkeAction.LOGIN_AUTH_CODE, 0xb0);
  assert.equal(RkeAction.LOGIN_SET_UID, 0xb0);
  assert.equal(RkeAction.REQUEST_POLLING_STATUS, 0xb0);
  assert.equal(RkeAction.RKE_UNDEFINED_CMD, 0);

  assert.equal(RkeStatus.SUCCESS, 0);
  assert.equal(RkeStatus.AUTH_FAILED, 2);
  assert.equal(RkeStatus.NOT_SUPPORTED_COMMAND, 6);
  assert.equal(RkeStatus.CRC_ERROR, 8);
  assert.equal(RkeStatus.VEHICLE_CONDITION_ERROR, 32);
  assert.equal(RkeStatus.CTRL_TIME_OUT, 33);

  assert.equal(RkeErrorCode.UNKNOWN_ERROR, 0);
  assert.equal(RkeErrorCode.SECPACK_ERROR, 2);
  assert.equal(RkeErrorCode.KEYID_ERROR, 3);
  assert.equal(RkeErrorCode.VINMD5_ERROR, 6);
  assert.equal(RkeErrorCode.COUNTER_ERROR, 7);

  assert.equal(V3RkeType.QUERY_STATE, 0x7f60);
  assert.equal(V3RkeType.NOTIFY_STATE, 0x7f61);
  assert.equal(V3RkeType.RKE_CONTROL, 0x7f62);
  assert.equal(V3RkeType.SECOND_AUTH, 0x7f63);
  assert.equal(V3RkeType.SECOND_UID, 0x7f64);
  assert.equal(V3RkeType.NOTIFY_POLLING_FUNC_STATE, 0x7f65);
});

// ---------------------------------------------------------------------------
// 黄金向量：W1 归属分类
// ---------------------------------------------------------------------------

test('tlv_encode 黄金向量逐字节对齐', () => {
  const vectors = category('tlv_encode');
  assert.equal(vectors.length, 15);
  for (const item of vectors) {
    const value = valueFromTlvInput(item.input);
    const actual = encodeTlv(item.input.tag, value);
    const exp = item.expected;
    if ('bytes_hex' in exp) {
      const expectedHex = exp.bytes_hex as string | null;
      if (expectedHex !== null && expectedHex.endsWith('...')) {
        assert.ok(actual !== null, item.id);
        assert.ok(
          hex(actual!).startsWith(expectedHex.slice(0, -3)),
          `${item.id} bytes_hex prefix`,
        );
      } else {
        assert.equal(actual === null ? null : hex(actual), expectedHex, `${item.id} bytes_hex`);
      }
    }
    if ('bytes_head_hex' in exp) {
      assert.ok(actual !== null, item.id);
      assert.equal(
        hex(actual!).slice(0, exp.bytes_head_hex.length),
        exp.bytes_head_hex,
        `${item.id} bytes_head_hex`,
      );
    }
    if ('bytes_tail_hex' in exp) {
      assert.ok(actual !== null && value !== null, item.id);
      // bytes_tail_hex 必须拿编码输出实测：头部之后的字节逐字节等于 value，
      // 并且该尾部以 exp.bytes_tail_hex 开头（不拿输入自证）。
      const headLen = actual!.length - value!.length;
      assert.ok(headLen > 0, `${item.id} encoded header missing`);
      assert.equal(
        hex(actual!.subarray(headLen)),
        hex(value!),
        `${item.id} bytes_tail_hex equals value bytes`,
      );
      assert.equal(
        hex(actual!.subarray(headLen)).slice(0, exp.bytes_tail_hex.length),
        exp.bytes_tail_hex,
        `${item.id} bytes_tail_hex`,
      );
    }
    if ('total_len' in exp) {
      assert.ok(actual !== null, item.id);
      assert.equal(actual!.length, exp.total_len, `${item.id} total_len`);
    }
  }
});

test('tlv_decode 黄金向量逐字段对齐', () => {
  const vectors = category('tlv_decode');
  assert.equal(vectors.length, 8);
  for (const item of vectors) {
    const buf = bufferFromDecodeInput(item.input);
    const exp = item.expected;
    if (Object.keys(exp).length === 1 && 'len_size' in exp) {
      const { tagSize } = decodeTlvTag(buf);
      assert.equal(getTlvLenSizeDecode(buf, tagSize), exp.len_size, `${item.id} len_size`);
      assert.equal(getTlvLength(buf, tagSize).lenSize, exp.len_size, `${item.id} getTlvLength`);
      assert.equal(decodeTlv(buf), null, `${item.id} decodeTlv`);
      continue;
    }
    const decoded = decodeTlv(buf);
    assert.ok(decoded !== null, item.id);
    assert.equal(decoded!.tag, exp.tag, `${item.id} tag`);
    assert.equal(decoded!.tagSize, exp.tag_size, `${item.id} tag_size`);
    assert.equal(decoded!.lenSize, exp.len_size, `${item.id} len_size`);
    assert.equal(decoded!.length, exp.length, `${item.id} length`);
    assert.equal(decoded!.totalSize, exp.total_size, `${item.id} total_size`);
    assert.equal(getTlvTotalSize(buf), exp.total_size, `${item.id} getTlvTotalSize`);
    assert.equal(tlvTagSizeDecode(buf), exp.tag_size, `${item.id} tlvTagSizeDecode`);
    assert.equal(getTlvLenSizeDecode(buf, decoded!.tagSize), exp.len_size, `${item.id} len size`);
    if ('value_hex' in exp) {
      assert.equal(hex(decoded!.value), exp.value_hex, `${item.id} value_hex`);
    }
  }
});

test('crc16 黄金向量', () => {
  const vectors = category('crc16');
  assert.equal(vectors.length, 4);
  for (const item of vectors) {
    const data = 'data_hex' in item.input
      ? fromHex(item.input.data_hex)
      : utf8(item.input.data_ascii);
    const crc = crc16CcittKermit(data);
    assert.equal(crc, item.expected.crc16, `${item.id} crc16`);
    assert.equal(
      hex(new Uint8Array([crc & 0xff, (crc >>> 8) & 0xff])),
      item.expected.le_bytes_hex,
      `${item.id} le_bytes_hex`,
    );
  }
});

test('crc32 黄金向量（复用 ble.ts crc32Init0）', () => {
  const vectors = category('crc32');
  assert.equal(vectors.length, 3);
  for (const item of vectors) {
    const data = 'data_hex' in item.input
      ? fromHex(item.input.data_hex)
      : utf8(item.input.data_ascii);
    const crc = crc32Init0(data);
    assert.equal(crc, item.expected.crc32, `${item.id} crc32`);
    assert.equal(hex(be32(crc)), item.expected.be_bytes_hex, `${item.id} be_bytes_hex`);
  }
});

test('xor 黄金向量（min 与 legacy cyclic）', () => {
  const vectors = category('xor');
  assert.equal(vectors.length, 5);
  for (const item of vectors) {
    const data = fromHex(item.input.data_hex);
    const key = fromHex(item.input.key_hex);
    const out = item.id === 'xor_cyclic_01' ? xorCyclic(data, key) : xorMin(data, key);
    assert.equal(hex(out), item.expected.out_hex, `${item.id} out_hex`);
    assert.equal(out.length, item.expected.out_len, `${item.id} out_len`);
  }
});

test('envelope 黄金向量（含 Auth1 请求由原语构造）', () => {
  const vectors = category('envelope');
  assert.equal(vectors.length, 5);
  for (const item of vectors) {
    const inp = item.input;
    const exp = item.expected;
    if (item.id === 'env_04') {
      for (const c of inp.cases) {
        assert.equal(
          isEffectiveV3MessageData(c.type, c.len, c.total),
          c.valid,
          `${item.id} case ${JSON.stringify(c)}`,
        );
      }
      assert.equal(exp.all_match, true);
    } else if (item.id === 'env_05') {
      const payload = fromHex(inp.payload_hex);
      const env = packV3Message(inp.type, payload);
      assert.equal(hex(env), exp.envelope_hex, `${item.id} envelope_hex`);
      const frame = unpackV3Message(env);
      assert.ok(frame !== null);
      assert.equal(frame!.type, inp.type);
      assert.equal(frame!.len, payload.length);
      assert.equal(frame!.total, env.length);
      assert.equal(hex(frame!.payload), inp.payload_hex);
      assert.equal(frame!.crc16, exp.crc16, `${item.id} crc16`);
    } else {
      const tlv = encodeTlv(
        0x7f52,
        concat(
          encodeTlv(1, le32(inp.val))!,
          encodeTlv(2, fromHex(inp.data_hex))!,
        ),
      )!;
      const body = xorMin(tlv, fromHex(inp.key_hex));
      const env = packV3Message(V3MessageType.AUTH1, body);
      assert.equal(hex(env), exp.envelope_hex, `${item.id} envelope_hex`);
      if ('payload_len' in exp) assert.equal(body.length, exp.payload_len, `${item.id} payload_len`);
      if ('type' in exp) assert.equal(env[0], exp.type, `${item.id} type`);
      if ('crc16' in exp) {
        assert.equal(unpackV3Message(env)!.crc16, exp.crc16, `${item.id} crc16`);
      }
      if ('total_len' in exp) assert.equal(env.length, exp.total_len, `${item.id} total_len`);
    }
  }
});

test('tbox 黄金向量', () => {
  const item = vector('tbox_01');
  const payload = fromHex(item.input.payload_hex);
  const frame = packV3Tbox(payload, item.input.type);
  assert.equal(hex(frame), item.expected.frame_hex, 'frame_hex');
  assert.equal(hex(frame.subarray(0, 2)), item.expected.len_be_hex, 'len_be_hex');
  assert.equal(crc32Init0(payload), item.expected.crc32, 'crc32');
  assert.equal(hex(frame.subarray(2, 6)), item.expected.crc32_be_hex, 'crc32_be_hex');
});

test('misc 黄金向量（key string hex 解码）', () => {
  const item = vector('key_string_01');
  assert.equal(
    hex(keyStringCommandPayload(item.input.hex_string)),
    item.expected.bytes_hex,
  );
});

test('keyStringCommandPayload：严格 hex 校验（非法字符抛错、奇数长度丢弃末半字节）', () => {
  assert.equal(hex(keyStringCommandPayload('')), '');
  assert.equal(hex(keyStringCommandPayload('0a1B')), '0a1b');
  assert.equal(hex(keyStringCommandPayload('aabbc')), 'aabb');
  for (const bad of ['1z', 'zz', 'gg00']) {
    assert.throws(
      () => keyStringCommandPayload(bad),
      (error: unknown) =>
        error instanceof V3ProtocolError && error.code === 'invalid_argument',
      bad,
    );
  }
});

test('key_contract 黄金向量（sessionKey / hmacKey 契约）', () => {
  const key01 = vector('key_01');
  const info = concat(le32(key01.expected.a), le32(key01.expected.b));
  assert.equal(hex(info), key01.expected.info_bytes_hex, 'key_01 info_bytes_hex');
  assert.equal(key01.input.hKdfSha256Size, key01.expected.out_len);
  assert.equal(V3_HKDF_SHA256_SIZE, key01.expected.out_len);
  const authKey = synthBytes(32);
  const keyId = synthBytes(16);
  assert.equal(
    deriveSessionKey(authKey, keyId, key01.expected.a, key01.expected.b).length,
    key01.expected.out_len,
  );

  const key02 = vector('key_02');
  const plain = concat(le32(key02.input.a), le32(key02.input.b));
  assert.equal(hex(plain), key02.expected.plaintext_hex, 'key_02 plaintext_hex');
  assert.equal(plain.length, key02.expected.plaintext_len, 'key_02 plaintext_len');
  assert.equal(
    hex(deriveHmacKey(fromHex(key02.input.key_hex), key02.input.a, key02.input.b)),
    key02.expected.ciphertext_hex,
    'key_02 ciphertext_hex',
  );
  assert.equal(
    hex(aesCbcEncryptPkcs5(plain, fromHex(key02.input.key_hex), V3_AES_IV)),
    key02.expected.ciphertext_hex,
    'key_02 ciphertext_hex (raw AES)',
  );
});

// ---------------------------------------------------------------------------
// 黄金向量：W2 分类的 W1 原语对齐（auth0 / auth1 / rke / notify）
// ---------------------------------------------------------------------------

test('auth0 黄金向量（含硬断言 auth0_04）', () => {
  const vectors = category('auth0');
  assert.equal(vectors.length, 4);
  for (const item of vectors) {
    const inp = item.input;
    const exp = item.expected;
    if (item.id === 'auth0_01') {
      assert.equal(hex(auth0FactorTlv(inp)), exp.tlv_hex, 'auth0_01 tlv_hex');
    } else if (item.id === 'auth0_02') {
      assert.equal(hex(pollingConfigTlv(inp)), exp.tlv_hex, 'auth0_02 tlv_hex');
    } else if (item.id === 'auth0_03') {
      assert.equal(
        hex(concat(auth0FactorTlv(inp), pollingConfigTlv(inp))),
        exp.plaintext_hex,
        'auth0_03 plaintext_hex',
      );
    } else if (item.id === 'auth0_04') {
      const plain = concat(auth0FactorTlv(inp), pollingConfigTlv(inp));
      assert.equal(hex(plain), exp.plaintext_hex, 'auth0_04 plaintext_hex');
      const tlvA0 = encodeTlv(0xa0, fromHex(inp.a0_data_hex))!;
      assert.equal(hex(tlvA0), exp.tlv_a0_hex, 'auth0_04 tlv_a0_hex');
      const key = fromHex(inp.key_hex);
      const iv = fromHex(inp.iv_hex);
      assert.equal(hex(iv), hex(V3_AES_IV));
      const ct = aesCbcEncryptPkcs5(plain, key, iv);
      assert.equal(ct.length, exp.ciphertext_len, 'auth0_04 ciphertext_len');
      const env = packV3Message(V3MessageType.AUTH0, concat(tlvA0, ct));
      assert.equal(hex(env), exp.envelope_hex, 'auth0_04 envelope_hex');
      assert.equal(unpackV3Message(env)!.crc16, exp.crc16, 'auth0_04 crc16');
      assert.equal(hex(aesCbcDecryptPkcs5(ct, key, iv)), exp.plaintext_hex, 'auth0_04 decrypt');
    }
  }
});

test('auth1 黄金向量（TLV 原语）', () => {
  const vectors = category('auth1');
  assert.equal(vectors.length, 5);
  for (const item of vectors) {
    const inp = item.input;
    const exp = item.expected;
    if (item.id === 'auth1_05') {
      // data 为空时上层 Auth1 factor 必须返回 null（错误码 2）；原语层只对齐 fixture 契约。
      assert.equal(inp.data_hex, '');
      assert.equal(exp.tlv_hex, null);
      continue;
    }
    const tlv = encodeTlv(
      0x7f52,
      concat(
        encodeTlv(1, le32(inp.val))!,
        encodeTlv(2, fromHex(inp.data_hex))!,
      ),
    )!;
    assert.equal(hex(tlv), exp.tlv_hex, `${item.id} tlv_hex`);
  }
});

test('rke 黄金向量（含硬断言 rke_04 / rke_10）', () => {
  const vectors = category('rke');
  assert.equal(vectors.length, 10);
  for (const item of vectors) {
    const inp = item.input;
    const exp = item.expected;
    if (item.id === 'rke_01' || item.id === 'rke_02') {
      assert.equal(
        hex(rkePlainTlv(inp.rkeType, inp.subType, fromHex(inp.data_hex))),
        exp.tlv_hex,
        `${item.id} tlv_hex`,
      );
    } else if (item.id === 'rke_09') {
      assert.equal(inp.data_hex, '');
      assert.equal(exp.tlv_hex, null);
    } else if (item.id === 'rke_03' || item.id === 'rke_04' || item.id === 'rke_10') {
      const plain = rkePlainTlv(inp.rkeType, inp.subType, fromHex(inp.data_hex));
      let payload: Uint8Array;
      if (inp.authFlag === 0) {
        payload = plain;
      } else {
        const xorPart = xorMin(plain, fromHex(inp.sessionKey_hex));
        const mac = hmacSha256(fromHex(inp.hmacKey_hex), plain);
        payload = concat(xorPart, mac);
        if ('xor_part_hex' in exp) assert.equal(hex(xorPart), exp.xor_part_hex, `${item.id} xor`);
        if ('hmac_part_hex' in exp) assert.equal(hex(mac), exp.hmac_part_hex, `${item.id} hmac`);
      }
      const env = packV3Message(V3MessageType.RKE, payload);
      assert.equal(hex(env), exp.envelope_hex, `${item.id} envelope_hex`);
      if ('payload_len' in exp) assert.equal(payload.length, exp.payload_len, `${item.id} payload_len`);
      if ('type' in exp) assert.equal(env[0], exp.type, `${item.id} type`);
      if ('crc16' in exp) {
        assert.equal(unpackV3Message(env)!.crc16, exp.crc16, `${item.id} crc16`);
      }
    } else if (item.id === 'rke_05') {
      const plain = rkePlainTlv(V3RkeType.RKE_CONTROL, inp.subType, fromHex(inp.keyId_hex));
      assert.equal(
        hex(packV3Message(V3MessageType.RKE, plain)),
        exp.envelope_hex,
        'rke_05 envelope_hex',
      );
    } else if (item.id === 'rke_06' || item.id === 'rke_07' || item.id === 'rke_08') {
      const rkeType = item.id === 'rke_06'
        ? V3RkeType.QUERY_STATE
        : item.id === 'rke_07'
          ? V3RkeType.NOTIFY_STATE
          : V3RkeType.NOTIFY_POLLING_FUNC_STATE;
      const data = fromHex(inp.data_hex);
      let orByte = 0;
      for (const b of data) orByte |= b;
      if ('keyId_byte' in exp) assert.equal(orByte, exp.keyId_byte, `${item.id} keyId_byte`);
      const plain = rkePlainTlv(rkeType, inp.subType, new Uint8Array([orByte]));
      if ('plaintext_tlv_hex' in exp) {
        assert.equal(hex(plain), exp.plaintext_tlv_hex, `${item.id} plaintext_tlv_hex`);
      }
      assert.equal(
        hex(packV3Message(V3MessageType.RKE, plain)),
        exp.envelope_hex,
        `${item.id} envelope_hex`,
      );
    }
  }
});

test('notify 黄金向量（TLV + XOR + 信封原语）', () => {
  const vectors = category('notify');
  assert.equal(vectors.length, 10);
  for (const item of vectors) {
    const inp = item.input;
    const exp = item.expected;
    let tlv: Uint8Array | null = null;
    if (item.id === 'notify_01' || item.id === 'notify_02') {
      tlv = encodeTlv(0xc0, u16le(inp.value_u16));
    } else if (item.id === 'notify_10') {
      tlv = encodeTlv(0xc0, new Uint8Array([inp.a & 0xff, inp.b & 0xff]));
    } else if (item.id === 'notify_03') {
      const payload = concat(
        new Uint8Array([inp.flag_u8 & 0xff, Math.trunc(inp.float_x10 * 10) & 0xff]),
        le32(inp.u32_a),
        le32(inp.u32_b),
        le32(inp.u32_c),
        fromHex(inp.data_hex),
      );
      assert.equal(hex(payload), exp.payload_hex, 'notify_03 payload_hex');
      tlv = encodeTlv(0xc4, payload);
    } else if (item.id === 'notify_04') {
      const payload = concat(
        new Uint8Array([inp.flag_u8 & 0xff, Math.trunc(inp.float_x10 * 10) & 0xff]),
        le32(inp.u32_a),
        new Uint8Array([inp.u8_b & 0xff]),
        u16le(inp.u16_c),
        le32(inp.u32_d),
        fromHex(inp.data_hex),
      );
      assert.equal(hex(payload), exp.payload_hex, 'notify_04 payload_hex');
      tlv = encodeTlv(0xc6, payload);
    } else if (item.id === 'notify_05') {
      tlv = encodeTlv(0xc8, new Uint8Array([inp.value_u8 & 0xff]));
    } else if (item.id === 'notify_06') {
      tlv = encodeTlv(0xc9, new Uint8Array([inp.value_u8 & 0xff]));
    } else if (item.id === 'notify_07') {
      const data = fromHex(inp.data_hex);
      const payload = concat(le32(inp.flags_u32), new Uint8Array([data.length & 0xff]), data);
      assert.equal(hex(payload), exp.payload_hex, 'notify_07 payload_hex');
      tlv = encodeTlv(0xc5, payload);
    } else if (item.id === 'notify_08') {
      tlv = encodeTlv(0xc7, fromHex(inp.data_hex));
    } else if (item.id === 'notify_09') {
      tlv = fromHex(inp.tlv_hex);
    }
    assert.ok(tlv !== null, item.id);
    if ('tlv_hex' in exp) assert.equal(hex(tlv!), exp.tlv_hex, `${item.id} tlv_hex`);
    const authFlag = (inp.authFlag as number | undefined) ?? 0;
    const body = authFlag !== 0 ? xorMin(tlv!, fromHex(inp.sessionKey_hex)) : tlv!;
    if ('body_hex' in exp) assert.equal(hex(body), exp.body_hex, `${item.id} body_hex`);
    if ('body_len' in exp) assert.equal(body.length, exp.body_len, `${item.id} body_len`);
    if ('envelope_hex' in exp) {
      assert.equal(
        hex(packV3Message(V3MessageType.NOTIFY, body)),
        exp.envelope_hex,
        `${item.id} envelope_hex`,
      );
    }
  }
});

// ---------------------------------------------------------------------------
// 黄金向量：parser 分类的 W1 codec 可观测部分（语义事件由 W2 parser 测试覆盖）
// ---------------------------------------------------------------------------

test('parser 黄金向量（信封/CRC/TLV/解密层面对齐）', () => {
  const vectors = category('parser');
  assert.equal(vectors.length, 10);
  for (const item of vectors) {
    const inp = item.input;
    const exp = item.expected;
    if (item.id === 'parse_08') {
      assert.equal(nextBleKeyV3Content(fromHex(inp.tlv_hex)), null, 'parse_08 content');
      assert.equal(exp.content, null);
      continue;
    }
    if (item.id === 'parse_09' || item.id === 'parse_10') {
      const magic = fromHex(inp.magic_hex);
      const isRescue = magic.length === V3_RESCUE_MAGIC.length
        && magic.every((byte, index) => byte === V3_RESCUE_MAGIC[index]);
      assert.equal(isRescue, exp.is_rescue, `${item.id} is_rescue`);
      continue;
    }
    const frameBytes = fromHex(inp.frame_hex);
    const frame = unpackV3Message(frameBytes);
    assert.ok(frame !== null, item.id);
    assert.equal(frame!.total, frameBytes.length, `${item.id} total`);
    assert.equal(frame!.crc16, crc16CcittKermit(frame!.payload), `${item.id} crc16`);
    assert.equal(isEffectiveV3MessageData(frame!.type, frame!.len, frameBytes.length), true);
    const frames = [...iterV3Messages(frameBytes)];
    assert.equal(frames.length, 1, `${item.id} single frame`);

    let plain: Uint8Array;
    if (inp.encrypted) {
      plain = frame!.type === V3MessageType.AUTH0
        ? aesCbcDecryptPkcs5(frame!.payload, fromHex(inp.key2_hex), V3_AES_IV)
        : xorMin(frame!.payload, fromHex(inp.key1_hex));
    } else {
      plain = frame!.payload;
    }

    if (item.id === 'parse_06') {
      assert.equal(hex(plain), '1004bebafeca');
      assert.equal(hex(plain), hex(encodeTlv(0x10, le32(exp.events[0].commonStatus))!));
    } else if (item.id === 'parse_07') {
      assert.equal(hex(plain), exp.plaintext_tlv_hex, 'parse_07 plaintext_tlv_hex');
      const reencrypted = packV3Message(
        V3MessageType.AUTH0,
        aesCbcEncryptPkcs5(plain, fromHex(inp.key2_hex), V3_AES_IV),
      );
      assert.equal(hex(reencrypted), inp.frame_hex, 'parse_07 frame_hex');
    } else if (item.id === 'parse_04') {
      const contents = [];
      let rest = plain;
      while (rest.length > 0) {
        const content = nextBleKeyV3Content(rest);
        assert.ok(content !== null, 'parse_04 tlv');
        contents.push(content!);
        rest = rest.subarray(content!.totalSize);
      }
      const expected = exp.output_message_types as Array<{
        type: number;
        len: number;
        payload_hex: string;
      }>;
      const tags = [0xd1, 0xd3, 0xd8, 0xd9, 0xd5];
      assert.equal(contents.length, expected.length);
      for (let i = 0; i < expected.length; i++) {
        assert.equal(contents[i].tag, tags[i], `parse_04 tag[${i}]`);
        assert.equal(contents[i].value.length, expected[i].len, `parse_04 len[${i}]`);
        assert.equal(hex(contents[i].value), expected[i].payload_hex, `parse_04 value[${i}]`);
      }
    } else if (item.id === 'parse_05') {
      const content = nextBleKeyV3Content(plain);
      assert.ok(content !== null, 'parse_05 tlv');
      assert.equal(content!.tag, 0xd0, 'parse_05 tag');
      assert.equal(content!.value.length, exp.len, 'parse_05 len');
      assert.equal(hex(content!.value), exp.payload_hex, 'parse_05 payload_hex');
    } else {
      // parse_01/02/03：payload 必须能按 nextBleKeyV3Content 逐 TLV 解出。
      let rest = plain;
      let count = 0;
      while (rest.length > 0) {
        const content = nextBleKeyV3Content(rest);
        assert.ok(content !== null, `${item.id} tlv`);
        rest = rest.subarray(content!.totalSize);
        count++;
      }
      assert.ok(count > 0, item.id);
    }
  }
});

// ---------------------------------------------------------------------------
// quirk 边界
// ---------------------------------------------------------------------------

test('TLV quirk 边界：127/128/255/256/257/0x10000、tag 往返歧义、0x80/0xff 非法、len 字节 0 拒绝', () => {
  assert.equal(tlvLenSizeEncode(127), 1);
  assert.equal(tlvLenSizeEncode(128), 2);
  assert.equal(tlvLenSizeEncode(255), 2);
  assert.equal(tlvLenSizeEncode(256), 1); // QUIRK-1
  assert.equal(tlvLenSizeEncode(257), 3);
  assert.equal(tlvLenSizeEncode(0x10000), 1); // QUIRK-1 优先
  assert.equal(tlvLenSizeEncode(0x10001), 2); // QUIRK-2：应为 3，只按 0xff00 位判

  assert.equal(tlvTagSizeEncode(0x100), 0);
  assert.equal(tlvTagSizeEncode(0x7f), 1);
  assert.equal(tlvTagSizeEncode(0x0201), 2);
  assert.equal(tlvTagSizeEncode(0x7f52), 2);

  const seq = (n: number): Uint8Array => Uint8Array.from({ length: n }, (_, i) => i & 0xff);
  const cases: Array<[number, number, string]> = [
    [127, 1, 'c77f'],
    [128, 2, 'c78180'],
    [255, 2, 'c781ff'],
    [256, 1, 'c700'], // QUIRK-1：长度字节 0x00 + 完整 256 字节 value
    [257, 3, 'c7820101'],
  ];
  for (const [len, headLen, headHex] of cases) {
    const encoded = encodeTlv(0xc7, seq(len))!;
    assert.equal(hex(encoded.subarray(0, headLen + 1)), headHex, `len=${len} head`);
    assert.equal(encoded.length, headLen + 1 + len, `len=${len} total`);
  }
  const quirk = encodeTlv(0xc7, seq(256))!;
  assert.deepEqual(getTlvLength(quirk, 1), { lenSize: 1, length: 0 });
  assert.equal(nextBleKeyV3Content(quirk), null, '256 字节 quirk TLV 被 nextBleKeyV3Content 拒绝');
  assert.equal(nextBleKeyV3Content(fromHex('1000')), null, '长度字节 0 被拒绝');

  // tag 0x7f（低 5 位 0x1f）：编码单字节，解码按多字节。
  const t7f = encodeTlv(0x7f, fromHex('01'))!;
  assert.equal(hex(t7f), '7f0101');
  assert.equal(tlvTagSizeDecode(t7f), 2);
  assert.deepEqual(decodeTlvTag(t7f), { tag: 0x7f01, tagSize: 2 });
  // tag 0x0201：编码两字节，解码按单字节 tag 0x02。
  const t0201 = encodeTlv(0x0201, fromHex('aa'))!;
  assert.equal(hex(t0201), '020101aa');
  assert.deepEqual(decodeTlvTag(t0201), { tag: 0x02, tagSize: 1 });
  const decoded0201 = decodeTlv(t0201)!;
  assert.equal(decoded0201.tag, 0x02);
  assert.equal(decoded0201.length, 1);
  assert.equal(hex(decoded0201.value), '01');

  for (const raw of ['1080', '10ff']) {
    const buf = fromHex(raw);
    assert.equal(getTlvLenSizeDecode(buf, 1), 0, raw);
    assert.deepEqual(getTlvLength(buf, 1), { lenSize: 0, length: 0 }, raw);
    assert.equal(decodeTlv(buf), null, raw);
  }

  const tlv = fromHex('a0050102030405');
  assert.equal(hex(tlvMessageGetNext(tlv, 7)!), hex(tlv));
  assert.equal(tlvMessageGetNext(tlv, 6), null);
  assert.equal(tlvMessageGetNext(tlv.subarray(0, 6), 7), null);

  assert.equal(encodeTlv(0x100, fromHex('00')), null);
  assert.equal(encodeTlv(0x10, null), null);
  assert.equal(hex(encodeTlv(0x10, new Uint8Array(0))!), '1000');
});

test('信封多帧流、截断与 CRC 校验边界', () => {
  const f1 = packV3Message(V3MessageType.AUTH0, fromHex('a0020102'));
  const f2 = packV3Message(V3MessageType.AUTH1, fromHex('deadbeef'));
  const f3 = packV3Message(V3MessageType.NOTIFY, new Uint8Array(0));
  const stream = concat(f1, f2, f3);

  // isEffective 只判单帧（首帧 len+4 == 总长）；多帧拼接必然 false（native 行为）。
  assert.equal(isEffectiveV3MessageData(stream[0], stream[1], stream.length), false);
  assert.equal(isEffectiveV3MessageData(V3MessageType.AUTH0, 4, f1.length), true);

  const frames = [...iterV3Messages(stream)];
  assert.equal(frames.length, 3);
  assert.deepEqual(frames.map((f) => f.type), [1, 2, 4]);
  assert.deepEqual(frames.map((f) => f.len), [4, 4, 0]);
  assert.deepEqual(frames.map((f) => hex(f.payload)), ['a0020102', 'deadbeef', '']);
  for (const frame of frames) {
    assert.equal(frame.crc16, crc16CcittKermit(frame.payload));
  }

  const truncated = concat(f1, f2.subarray(0, f2.length - 1));
  assert.equal(unpackV3Message(truncated.subarray(f1.length)), null);
  assert.equal([...iterV3Messages(truncated)].length, 1);

  const bad = f2.slice();
  bad[bad.length - 1] ^= 0xff;
  const unpacked = unpackV3Message(bad)!;
  assert.notEqual(unpacked.crc16, crc16CcittKermit(unpacked.payload));

  assert.throws(
    () => packV3Message(1, new Uint8Array(256)),
    (err: unknown) => err instanceof V3ProtocolError && err.code === 'frame_invalid',
  );
  assert.throws(
    () => xorCyclic(fromHex('0102'), new Uint8Array(0)),
    (err: unknown) => err instanceof V3ProtocolError && err.code === 'invalid_argument',
  );
});

// ---------------------------------------------------------------------------
// V3AuthToken
// ---------------------------------------------------------------------------

test('V3AuthToken 布局边界与不透明封装', () => {
  assert.equal(V3_TOKEN_MIN_SIZE, 56);

  const short = synthBytes(55);
  assert.throws(
    () => V3AuthToken.fromBytes(short),
    (err: unknown) => {
      assert.ok(err instanceof V3ProtocolError);
      assert.equal(err.code, 'token_invalid');
      assert.equal(err.message, 'auth token must be at least 56 bytes');
      assert.equal(err.message.includes(hex(short)), false);
      return true;
    },
  );

  const minimal = V3AuthToken.fromBytes(synthBytes(56));
  assert.deepEqual(minimal.lengths, {
    total: 56,
    indicator: 8,
    keyId: 16,
    authKey: 32,
    message: 0,
  });
  assert.deepEqual(minimal.indicator, synthBytes(56).slice(0, 8));
  assert.deepEqual(minimal.keyId, synthBytes(56).slice(8, 24));
  assert.deepEqual(minimal.authKey, synthBytes(56).slice(24, 56));
  assert.equal(minimal.message.length, 0);

  const withMessage = V3AuthToken.fromBytes(synthBytes(60));
  assert.equal(withMessage.message.length, 4);
  assert.deepEqual(withMessage.message, synthBytes(60).slice(56));

  const viaHex = V3AuthToken.fromHex(hex(synthBytes(64)));
  const viaBytes = V3AuthToken.fromBytes(synthBytes(64));
  for (const field of ['indicator', 'keyId', 'authKey', 'message'] as const) {
    assert.deepEqual(viaHex[field], viaBytes[field], field);
  }
  assert.equal(viaHex.lengths.total, 64);

  const described = minimal.describe();
  assert.equal(described, 'V3AuthToken(total=56, indicator=8, keyId=16, authKey=32, message=0)');
  assert.equal(minimal.toString(), described);
  assert.deepEqual(minimal.toJSON(), minimal.lengths);

  // 序列化结果只含长度，不含任何材料（hex / 原始字节）。
  const serialized = JSON.stringify(minimal);
  assert.equal(serialized, JSON.stringify(minimal.lengths));
  for (const part of [minimal.indicator, minimal.keyId, minimal.authKey]) {
    assert.equal(serialized.includes(hex(part)), false);
    assert.equal(described.includes(hex(part)), false);
  }
  assert.equal(Object.getOwnPropertyNames(minimal).length, 0);

  // 访问器返回副本，修改副本不影响内部材料。
  const authKeyCopy = minimal.authKey;
  authKeyCopy[0] ^= 0xff;
  assert.deepEqual(minimal.authKey, synthBytes(56).slice(24, 56));

  // wipe 清零（幂等）。
  const wiped = V3AuthToken.fromBytes(synthBytes(60));
  wiped.wipe();
  assert.ok(wiped.indicator.every((b) => b === 0));
  assert.ok(wiped.keyId.every((b) => b === 0));
  assert.ok(wiped.authKey.every((b) => b === 0));
  assert.ok(wiped.message.every((b) => b === 0));
  wiped.wipe();

  // 非法 hex 只报固定错误，不回显输入。
  assert.throws(
    () => V3AuthToken.fromHex('zz'.repeat(28)),
    (err: unknown) => {
      assert.ok(err instanceof V3ProtocolError);
      assert.equal(err.code, 'token_invalid');
      assert.equal(err.message.includes('zz'), false);
      return true;
    },
  );
  assert.throws(
    () => V3AuthToken.fromHex('abc'),
    (err: unknown) => err instanceof V3ProtocolError && err.code === 'token_invalid',
  );
});

// ---------------------------------------------------------------------------
// ble-v3-crypto
// ---------------------------------------------------------------------------

test('ble-v3-crypto：标准向量、确定性、密钥派生与错误收敛', () => {
  // RFC 4231 Test Case 1（HMAC-SHA256 教科书向量）。
  const rfcHmacKey = new Uint8Array(20).fill(0x0b);
  const rfcHmacMsg = fromHex('4869205468657265');
  const rfcHmacDigest = 'b0344c61d8db38535ca8afceaf0bf12b881dc200c9833da726e9376c2e32cff7';
  assert.equal(hex(hmacSha256(rfcHmacKey, rfcHmacMsg)), rfcHmacDigest);

  // RFC 5869 Test Case 1（HKDF-SHA256 教科书向量）。
  const rfcIkm = new Uint8Array(22).fill(0x0b);
  const rfcSalt = Uint8Array.from({ length: 13 }, (_, i) => i);
  const rfcInfo = Uint8Array.from({ length: 10 }, (_, i) => 0xf0 + i);
  const rfcOkm = '3cb25f25faacd57a90434f64d0362f2a2d2d0a90cf1a5a4c5db02d56ecc4c5bf34007208d5b887185865';
  assert.equal(hex(hkdfSha256(rfcIkm, rfcSalt, rfcInfo, 42)), rfcOkm);

  const authKey = synthBytes(32);
  const keyId = synthBytes(16);
  const plain = fromHex('44332211ddccbbaa');
  const ct1 = aesCbcEncryptPkcs5(plain, authKey, V3_AES_IV);
  const ct2 = aesCbcEncryptPkcs5(plain, authKey, V3_AES_IV);
  assert.deepEqual(ct1, ct2, 'AES-CBC 确定性');
  assert.equal(ct1.length, 16, '8 字节明文 + 8 字节 PKCS#5 padding');
  assert.equal(hex(aesCbcDecryptPkcs5(ct1, authKey, V3_AES_IV)), hex(plain));
  assert.throws(
    () => aesCbcDecryptPkcs5(new Uint8Array(16).fill(0xff), authKey, V3_AES_IV),
    (err: unknown) => err instanceof V3ProtocolError && err.code === 'crypto_failed',
  );

  // deriveSessionKey = HKDF-SHA256(ikm=authKey, salt=keyId, info=LE32(r0)||LE32(r1), 256)；
  // 期望值由独立实现（Node crypto hkdfSync）按同一参数对合成材料计算。
  const sessionKeyHex =
    '8a6dd2c23a5135010d283975e8b724bb726666c9a16adc543533795b23b84528'
    + 'b643353ca192b39da8aa9917ad52963f641e603197ca38dd134f676febf1d56d'
    + 'fe83fd0e3ed6463afddd513bf040dfe352b547159b011a6933a2200ced91947c'
    + 'b5eac35e29ba21d5fa870699b3ec539fad951204e89c8e5bafb7424ea380b130'
    + '3edfc71b61bb0ae5dd023ec10846b6f4a557fc51af993455a9c342cee05cc709'
    + 'eb84c9cf09815be2150dd15c888fbe709ab1c034dba8d3e4abbe1402b8a483eb'
    + '2006ccc1ad70ba7ac44747879f14b931d5e078e0e2f6d5a93241a3fd000be4e6'
    + 'b171c46e79a1fa895c4dc73a73a716ec300be9763b21bce31f73ba69885a8bc1';
  const sessionKey = deriveSessionKey(authKey, keyId, 0x11223344, 0xaabbccdd);
  assert.equal(sessionKey.length, 256);
  assert.equal(hex(sessionKey), sessionKeyHex);
  assert.deepEqual(sessionKey, deriveSessionKey(authKey, keyId, 0x11223344, 0xaabbccdd));

  // 与 key_01 契约的 info 字节一致（LE32(a)||LE32(b)）。
  const key01 = vector('key_01');
  const contractInfo = fromHex(key01.expected.info_bytes_hex);
  assert.equal(hex(contractInfo), hex(concat(le32(key01.expected.a), le32(key01.expected.b))));
  assert.equal(
    hex(deriveSessionKey(authKey, keyId, key01.expected.a, key01.expected.b)),
    hex(hkdfSha256(authKey, keyId, contractInfo, 256)),
  );

  // deriveHmacKey = AES-256-CBC-PKCS5(LE32(r01)||LE32(r12), key=authKey, IV=V3_AES_IV)。
  const hmacKey = deriveHmacKey(authKey, 0x11223344, 0xaabbccdd);
  assert.equal(hmacKey.length, 16);
  assert.equal(
    hex(hmacKey),
    hex(aesCbcEncryptPkcs5(concat(le32(0x11223344), le32(0xaabbccdd)), authKey, V3_AES_IV)),
  );
  const key02 = vector('key_02');
  assert.equal(
    hex(deriveHmacKey(fromHex(key02.input.key_hex), key02.input.a, key02.input.b)),
    key02.expected.ciphertext_hex,
  );

  // defaultV3Crypto 的成员与独立导出函数一致。
  assert.equal(hex(defaultV3Crypto.aesCbcEncryptPkcs5(plain, authKey, V3_AES_IV)), hex(ct1));
  assert.equal(hex(defaultV3Crypto.aesCbcDecryptPkcs5(ct1, authKey, V3_AES_IV)), hex(plain));
  assert.equal(hex(defaultV3Crypto.hmacSha256(rfcHmacKey, rfcHmacMsg)), rfcHmacDigest);
  assert.equal(hex(defaultV3Crypto.hkdfSha256(rfcIkm, rfcSalt, rfcInfo, 42)), rfcOkm);
  assert.equal(
    hex(defaultV3Crypto.deriveSessionKey(authKey, keyId, 0x11223344, 0xaabbccdd)),
    sessionKeyHex,
  );
  assert.equal(
    hex(defaultV3Crypto.deriveHmacKey(authKey, 0x11223344, 0xaabbccdd)),
    hex(hmacKey),
  );

  // 参数校验：key 长度错误抛固定 V3ProtocolError。
  assert.throws(
    () => deriveSessionKey(synthBytes(31), keyId, 1, 2),
    (err: unknown) => err instanceof V3ProtocolError && err.code === 'invalid_argument',
  );
  assert.throws(
    () => deriveSessionKey(authKey, synthBytes(15), 1, 2),
    (err: unknown) => err instanceof V3ProtocolError && err.code === 'invalid_argument',
  );
  assert.throws(
    () => deriveHmacKey(synthBytes(16), 1, 2),
    (err: unknown) => err instanceof V3ProtocolError && err.code === 'invalid_argument',
  );
  // AES 入口同样严格限 AES-256（32B key / 16B IV），不得静默降为 AES-128。
  for (const shortKey of [synthBytes(16), synthBytes(24), synthBytes(33)]) {
    assert.throws(
      () => aesCbcEncryptPkcs5(plain, shortKey, V3_AES_IV),
      (err: unknown) => err instanceof V3ProtocolError && err.code === 'invalid_argument',
    );
    assert.throws(
      () => aesCbcDecryptPkcs5(ct1, shortKey, V3_AES_IV),
      (err: unknown) => err instanceof V3ProtocolError && err.code === 'invalid_argument',
    );
  }
  for (const badIv of [synthBytes(0), synthBytes(15), synthBytes(17)]) {
    assert.throws(
      () => aesCbcEncryptPkcs5(plain, authKey, badIv),
      (err: unknown) => err instanceof V3ProtocolError && err.code === 'invalid_argument',
    );
    assert.throws(
      () => aesCbcDecryptPkcs5(ct1, authKey, badIv),
      (err: unknown) => err instanceof V3ProtocolError && err.code === 'invalid_argument',
    );
  }
});
