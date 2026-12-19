/**
 * V3 阶段 1A W2 回归：
 * 1. auth0 / auth1 / rke / notify 类别全部黄金向量逐字节断言；
 * 2. parser 类别 10 条黄金向量逐字节断言；
 * 3. 解析管线与 Auth/RKE 响应解析的边界与负向（非法 type、flag=1 type 0/5 拒绝、
 *    畸形 TLV、多帧流、空输入、坏 CRC、缺密钥等）。
 *
 * 注意：fixture 里 auth0 的 m/m2 超过 2^53，使用 reviver 的 context.source 以 BigInt 读回。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { concat, fromHex, toHex } from '../packages/protocol/src/bytes.ts';
import {
  RKE_ACTION_TYPE,
  RkeAction,
  RkeErrorCode,
  RkeStatus,
  V3MessageType,
  V3RkeType,
  V3ProtocolError,
  V3_AES_IV,
  V3_AES_KEY_SIZE,
} from '../packages/protocol/src/ble-v3-types.ts';
import {
  crc16CcittKermit,
  decodeTlv,
  encodeTlv,
  nextBleKeyV3Content,
  packV3Message,
  unpackV3Message,
  xorMin,
} from '../packages/protocol/src/ble-v3-codec.ts';
import {
  aesCbcDecryptPkcs5,
  aesCbcEncryptPkcs5,
  defaultV3Crypto,
} from '../packages/protocol/src/ble-v3-crypto.ts';
import {
  buildAuth0FactorTlv,
  buildAuth0Request,
  buildAuth1FactorTlv,
  buildAuth1Request,
  buildPollingConfigTlv,
  parseAuth0Response,
  parseAuth1Response,
} from '../packages/protocol/src/ble-v3-auth.ts';
import {
  buildCarControlRequest,
  buildNotifyFrame,
  buildNotifyPollingFuncStateRequest,
  buildNotifyStateRequest,
  buildQueryStateRequest,
  buildRkeControlRequest,
  buildRkePlain,
  buildRkeRequest,
  parseRkeResponse,
} from '../packages/protocol/src/ble-v3-rke.ts';
import {
  isRescueV3Message,
  parseV3Response,
} from '../packages/protocol/src/ble-v3-parser.ts';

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
    vector_count: number;
    category_counts: Record<string, number>;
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

function le32(value: number): Uint8Array {
  const out = new Uint8Array(4);
  new DataView(out.buffer).setUint32(0, value >>> 0, true);
  return out;
}

function isProtocolError(code: string) {
  return (err: unknown): boolean => {
    assert.ok(err instanceof V3ProtocolError, `expected V3ProtocolError, got ${String(err)}`);
    assert.equal(err.code, code);
    return true;
  };
}

function auth0FactorFromInput(inp: Record<string, any>): Uint8Array | null {
  return buildAuth0FactorTlv({
    m: inp.m,
    data: fromHex(inp.data_hex),
    subType: inp.subType,
    m2: inp.m2,
  });
}

function pollingConfigFromInput(inp: Record<string, any>): Uint8Array | null {
  return buildPollingConfigTlv({
    flags: inp.flags_u32,
    pollingData: fromHex(inp.polling_data_hex ?? inp.data_hex),
    arg2: fromHex(inp.arg2_hex),
    arg4: fromHex(inp.arg4_hex),
    h: inp.h,
  });
}

function normalizeEvents(events: Array<Record<string, any>>): Array<Record<string, any>> {
  return events.map((event) => {
    if (event.event === 'commonResponse') {
      return {
        event: event.event,
        commonStatus: event.commonStatus,
        commonErrorCode: event.commonErrorCode,
        commonErrorReason:
          event.commonErrorReason === null ? null : hex(event.commonErrorReason),
      };
    }
    return event;
  });
}

// ---------------------------------------------------------------------------
// auth0
// ---------------------------------------------------------------------------

test('auth0 黄金向量逐字节对齐（含硬断言 auth0_04）', () => {
  const vectors = category('auth0');
  assert.equal(vectors.length, 4);
  const seen = new Set<string>();
  for (const item of vectors) {
    seen.add(item.id);
    const inp = item.input;
    const exp = item.expected;
    if (item.id === 'auth0_01') {
      assert.equal(hex(auth0FactorFromInput(inp)!), exp.tlv_hex);
    } else if (item.id === 'auth0_02') {
      assert.equal(hex(pollingConfigFromInput(inp)!), exp.tlv_hex);
    } else if (item.id === 'auth0_03') {
      const plain = concat(auth0FactorFromInput(inp)!, pollingConfigFromInput(inp)!);
      assert.equal(hex(plain), exp.plaintext_hex);
    } else if (item.id === 'auth0_04') {
      assert.equal(hex(fromHex(inp.iv_hex)), hex(V3_AES_IV));
      const plain = concat(auth0FactorFromInput(inp)!, pollingConfigFromInput(inp)!);
      assert.equal(hex(plain), exp.plaintext_hex);
      const key = fromHex(inp.key_hex);
      const envelope = buildAuth0Request({
        a0Data: fromHex(inp.a0_data_hex),
        m: inp.m,
        data: fromHex(inp.data_hex),
        subType: inp.subType,
        m2: inp.m2,
        flags: inp.flags_u32,
        pollingData: fromHex(inp.polling_data_hex),
        arg2: fromHex(inp.arg2_hex),
        arg4: fromHex(inp.arg4_hex),
        h: inp.h,
        authKey: key,
      });
      assert.equal(hex(envelope), exp.envelope_hex);
      const frame = unpackV3Message(envelope)!;
      assert.equal(frame.type, V3MessageType.AUTH0);
      assert.equal(frame.len, envelope.length - 4);
      assert.equal(frame.crc16, exp.crc16);
      assert.equal(frame.crc16, crc16CcittKermit(frame.payload));
      assert.equal(hex(frame.payload.subarray(0, 4)), exp.tlv_a0_hex);
      const cipher = frame.payload.subarray(4);
      assert.equal(cipher.length, exp.ciphertext_len);
      assert.equal(hex(aesCbcDecryptPkcs5(cipher, key, V3_AES_IV)), exp.plaintext_hex);
      // 独立按原语复算密文：AES-256-CBC/PKCS5 + 固定 IV。
      assert.equal(hex(aesCbcEncryptPkcs5(plain, key, V3_AES_IV)), hex(cipher));
    }
  }
  assert.deepEqual([...seen].sort(), ['auth0_01', 'auth0_02', 'auth0_03', 'auth0_04']);

  assert.equal(buildAuth0FactorTlv({ m: 1, data: new Uint8Array(0), subType: 0, m2: 2 }), null);
  assert.equal(
    buildPollingConfigTlv({
      flags: 0,
      pollingData: new Uint8Array(0),
      arg2: new Uint8Array(0),
      arg4: fromHex('01'),
      h: 0,
    }),
    null,
  );
  assert.equal(
    buildPollingConfigTlv({
      flags: 0,
      pollingData: new Uint8Array(0),
      arg2: fromHex('01'),
      arg4: new Uint8Array(0),
      h: 0,
    }),
    null,
  );
});

// ---------------------------------------------------------------------------
// auth1
// ---------------------------------------------------------------------------

test('auth1 黄金向量逐字节对齐（TLV + envelope 构造）', () => {
  const vectors = category('auth1');
  assert.equal(vectors.length, 5);
  for (const item of vectors) {
    const inp = item.input;
    const exp = item.expected;
    if (item.id === 'auth1_05') {
      assert.equal(buildAuth1FactorTlv({ r12: inp.val, data: fromHex(inp.data_hex) }), null);
      continue;
    }
    assert.equal(
      hex(buildAuth1FactorTlv({ r12: inp.val, data: fromHex(inp.data_hex) })!),
      exp.tlv_hex,
      item.id,
    );
  }

  // buildAuth1Request 用 envelope 类别中 Auth1 向量核对完整信封。
  for (const item of category('envelope')) {
    if (!['env_01', 'env_02', 'env_03'].includes(item.id)) continue;
    const inp = item.input;
    const exp = item.expected;
    const envelope = buildAuth1Request({
      r12: inp.val,
      safeToken: fromHex(inp.data_hex),
      sessionKey: fromHex(inp.key_hex),
    });
    assert.equal(hex(envelope), exp.envelope_hex, item.id);
    const frame = unpackV3Message(envelope)!;
    assert.equal(frame.type, V3MessageType.AUTH1);
    if ('payload_len' in exp) assert.equal(frame.len, exp.payload_len, item.id);
    if ('type' in exp) assert.equal(frame.type, exp.type, item.id);
    if ('crc16' in exp) assert.equal(frame.crc16, exp.crc16, item.id);
  }

  assert.throws(
    () => buildAuth1Request({ r12: 0, safeToken: new Uint8Array(0), sessionKey: fromHex('00') }),
    isProtocolError('invalid_argument'),
  );
  assert.throws(
    () =>
      buildAuth1Request({
        r12: 0,
        safeToken: fromHex('01'),
        sessionKey: new Uint8Array(0),
      }),
    isProtocolError('invalid_argument'),
  );
});

// ---------------------------------------------------------------------------
// rke
// ---------------------------------------------------------------------------

test('rke 黄金向量逐字节对齐（含硬断言 rke_04 / rke_10）', () => {
  const vectors = category('rke');
  assert.equal(vectors.length, 10);
  const seen = new Set<string>();
  for (const item of vectors) {
    seen.add(item.id);
    const inp = item.input;
    const exp = item.expected;
    if (item.id === 'rke_01' || item.id === 'rke_02') {
      const plain = buildRkePlain({
        rkeType: inp.rkeType,
        subType: inp.subType,
        data: fromHex(inp.data_hex),
      });
      assert.equal(hex(plain!), exp.tlv_hex, item.id);
    } else if (item.id === 'rke_09') {
      assert.equal(
        buildRkePlain({ rkeType: inp.rkeType, subType: inp.subType, data: fromHex(inp.data_hex) }),
        null,
      );
    } else if (item.id === 'rke_03') {
      const envelope = buildRkeRequest({
        rkeType: inp.rkeType,
        subType: inp.subType,
        data: fromHex(inp.data_hex),
        authFlag: inp.authFlag,
      });
      assert.equal(hex(envelope), exp.envelope_hex);
      const frame = unpackV3Message(envelope)!;
      assert.equal(frame.type, exp.type);
      assert.equal(frame.len, exp.payload_len);
      assert.equal(frame.crc16, exp.crc16);
    } else if (item.id === 'rke_04' || item.id === 'rke_10') {
      const envelope = buildRkeRequest({
        rkeType: inp.rkeType,
        subType: inp.subType,
        data: fromHex(inp.data_hex),
        authFlag: inp.authFlag,
        sessionKey: fromHex(inp.sessionKey_hex),
        hmacKey: fromHex(inp.hmacKey_hex),
      });
      assert.equal(hex(envelope), exp.envelope_hex, item.id);
      const frame = unpackV3Message(envelope)!;
      assert.equal(frame.type, V3MessageType.RKE);
      assert.equal(frame.len, exp.payload_len, item.id);
      if ('xor_part_hex' in exp) {
        const xorPart = fromHex(exp.xor_part_hex);
        assert.equal(hex(frame.payload.subarray(0, xorPart.length)), exp.xor_part_hex, item.id);
        assert.equal(
          hex(frame.payload.subarray(xorPart.length)),
          exp.hmac_part_hex,
          `${item.id} hmac_part_hex`,
        );
      }
    } else if (item.id === 'rke_05') {
      const envelope = buildRkeControlRequest({
        subType: inp.subType,
        keyId: fromHex(inp.keyId_hex),
        authFlag: inp.authFlag,
      });
      assert.equal(hex(envelope), exp.envelope_hex);
    } else if (item.id === 'rke_06' || item.id === 'rke_07' || item.id === 'rke_08') {
      const data = fromHex(inp.data_hex);
      let orByte = 0;
      for (const byte of data) orByte |= byte;
      if ('keyId_byte' in exp) assert.equal(orByte, exp.keyId_byte, item.id);
      const params = { subType: inp.subType, data, authFlag: inp.authFlag };
      const envelope =
        item.id === 'rke_06'
          ? buildQueryStateRequest(params)
          : item.id === 'rke_07'
            ? buildNotifyStateRequest(params)
            : buildNotifyPollingFuncStateRequest(params);
      assert.equal(hex(envelope), exp.envelope_hex, item.id);
      if ('plaintext_tlv_hex' in exp) {
        const rkeType =
          item.id === 'rke_06'
            ? V3RkeType.QUERY_STATE
            : item.id === 'rke_07'
              ? V3RkeType.NOTIFY_STATE
              : V3RkeType.NOTIFY_POLLING_FUNC_STATE;
        assert.equal(
          hex(buildRkePlain({ rkeType, subType: inp.subType, data: new Uint8Array([orByte]) })!),
          exp.plaintext_tlv_hex,
        );
      }
    }
  }
  assert.deepEqual(
    [...seen].sort(),
    ['rke_01', 'rke_02', 'rke_03', 'rke_04', 'rke_05', 'rke_06', 'rke_07', 'rke_08', 'rke_09', 'rke_10'],
  );
});

test('buildCarControlRequest 结构（0x7f62 / 0x0a ctrlId / 0xb0 action / authFlag=1）', () => {
  const sessionKey = Uint8Array.from({ length: 16 }, (_, i) => i);
  const hmacKey = Uint8Array.from({ length: 32 }, (_, i) => i * 3);
  const action = RkeAction.CAR_CTRL_UNLOCK;
  const controlId = 3;
  const envelope = buildCarControlRequest({ action, controlId, sessionKey, hmacKey });
  const frame = unpackV3Message(envelope)!;
  assert.equal(frame.type, V3MessageType.RKE);

  const plain = concat(
    encodeTlv(0x0a, new Uint8Array([controlId]))!,
    encodeTlv(RKE_ACTION_TYPE, new Uint8Array([action]))!,
  );
  const expectedPlain = encodeTlv(V3RkeType.RKE_CONTROL, plain)!;
  const xorPart = xorMin(expectedPlain, sessionKey);
  const mac = defaultV3Crypto.hmacSha256(hmacKey, expectedPlain);
  assert.equal(hex(frame.payload), hex(concat(xorPart, mac)));
  assert.deepEqual(
    envelope,
    buildRkeRequest({
      rkeType: V3RkeType.RKE_CONTROL,
      subType: controlId,
      data: new Uint8Array([action]),
      authFlag: 1,
      sessionKey,
      hmacKey,
    }),
  );
});

test('RKE 构造负向与边界', () => {
  assert.equal(buildRkePlain({ rkeType: 0x42, subType: 1, data: new Uint8Array(0) }), null);
  assert.throws(
    () => buildRkeRequest({ rkeType: 0x42, subType: 1, data: new Uint8Array(0), authFlag: 0 }),
    isProtocolError('invalid_argument'),
  );
  assert.throws(
    () =>
      buildRkeRequest({
        rkeType: 0x42,
        subType: 1,
        data: fromHex('01'),
        authFlag: 1,
        sessionKey: new Uint8Array(0),
        hmacKey: fromHex('00'),
      }),
    isProtocolError('invalid_argument'),
  );
  assert.throws(
    () =>
      buildRkeRequest({
        rkeType: 0x42,
        subType: 1,
        data: fromHex('01'),
        authFlag: 1,
        sessionKey: fromHex('00'),
        hmacKey: new Uint8Array(0),
      }),
    isProtocolError('invalid_argument'),
  );
  assert.throws(
    () => buildQueryStateRequest({ subType: 1, data: new Uint8Array(0), authFlag: 0 }),
    isProtocolError('invalid_argument'),
  );
  assert.throws(
    () => buildNotifyStateRequest({ subType: 1, data: new Uint8Array(0), authFlag: 0 }),
    isProtocolError('invalid_argument'),
  );
  assert.throws(
    () => buildNotifyPollingFuncStateRequest({ subType: 1, data: new Uint8Array(0), authFlag: 0 }),
    isProtocolError('invalid_argument'),
  );
});

// ---------------------------------------------------------------------------
// notify
// ---------------------------------------------------------------------------

test('notify 黄金向量逐字节对齐（7 帧 + authFlag 分支）', () => {
  const vectors = category('notify');
  assert.equal(vectors.length, 10);
  for (const item of vectors) {
    const inp = item.input;
    const exp = item.expected;
    let params: any;
    if (item.id === 'notify_01' || item.id === 'notify_02') {
      params = {
        tag: 0xc0,
        value: inp.value_u16,
        authFlag: inp.authFlag,
        sessionKey: inp.sessionKey_hex ? fromHex(inp.sessionKey_hex) : undefined,
      };
    } else if (item.id === 'notify_03') {
      params = {
        tag: 0xc4,
        flag: inp.flag_u8,
        f: inp.float_x10,
        u32A: inp.u32_a,
        u32B: inp.u32_b,
        u32C: inp.u32_c,
        data: fromHex(inp.data_hex),
        authFlag: inp.authFlag,
      };
    } else if (item.id === 'notify_04') {
      params = {
        tag: 0xc6,
        flag: inp.flag_u8,
        f: inp.float_x10,
        u32A: inp.u32_a,
        u8B: inp.u8_b,
        u16C: inp.u16_c,
        u32D: inp.u32_d,
        data: fromHex(inp.data_hex),
        authFlag: inp.authFlag,
      };
    } else if (item.id === 'notify_05') {
      params = { tag: 0xc8, value: inp.value_u8, authFlag: inp.authFlag };
    } else if (item.id === 'notify_06') {
      params = { tag: 0xc9, value: inp.value_u8, authFlag: inp.authFlag };
    } else if (item.id === 'notify_07') {
      params = {
        tag: 0xc5,
        flags: inp.flags_u32,
        data: fromHex(inp.data_hex),
        authFlag: inp.authFlag,
      };
    } else if (item.id === 'notify_08') {
      params = { tag: 0xc7, data: fromHex(inp.data_hex), authFlag: inp.authFlag };
    } else if (item.id === 'notify_09') {
      params = {
        tag: 0xc8,
        value: 0x2a,
        authFlag: inp.authFlag,
        sessionKey: fromHex(inp.sessionKey_hex),
      };
    } else if (item.id === 'notify_10') {
      params = { tag: 0xc0, a: inp.a, b: inp.b, authFlag: inp.authFlag };
    }
    assert.ok(params, item.id);
    const envelope = buildNotifyFrame(params);
    assert.equal(hex(envelope), exp.envelope_hex, `${item.id} envelope_hex`);
    const frame = unpackV3Message(envelope)!;
    assert.equal(frame.type, V3MessageType.NOTIFY, item.id);
    assert.equal(frame.crc16, crc16CcittKermit(frame.payload), item.id);

    if ('tlv_hex' in exp) {
      if ((inp.authFlag ?? 0) === 0) {
        assert.equal(hex(frame.payload), exp.tlv_hex, `${item.id} tlv_hex`);
      } else {
        const plainParams = { ...params, authFlag: 0, sessionKey: undefined };
        assert.equal(
          hex(unpackV3Message(buildNotifyFrame(plainParams))!.payload),
          exp.tlv_hex,
          `${item.id} tlv_hex`,
        );
      }
    }
    if ('body_hex' in exp) assert.equal(hex(frame.payload), exp.body_hex, `${item.id} body_hex`);
    if ('body_len' in exp) assert.equal(frame.payload.length, exp.body_len, `${item.id} body_len`);
    if ('payload_hex' in exp) {
      const tlv = decodeTlv(frame.payload);
      assert.ok(tlv !== null, `${item.id} tlv`);
      assert.equal(hex(tlv!.value), exp.payload_hex, `${item.id} payload_hex`);
    }
  }

  assert.throws(
    () => buildNotifyFrame({ tag: 0xca as any, value: 1 }),
    isProtocolError('invalid_argument'),
  );
  assert.throws(
    () => buildNotifyFrame({ tag: 0xc8, value: 1, authFlag: 1 }),
    isProtocolError('invalid_argument'),
  );
  assert.throws(
    () => buildNotifyFrame({ tag: 0xc7, data: new Uint8Array(0) }),
    isProtocolError('invalid_argument'),
  );
});

// ---------------------------------------------------------------------------
// parser 黄金向量
// ---------------------------------------------------------------------------

test('parser 黄金向量 10 条逐字节对齐（含硬断言 parse_07）', () => {
  const vectors = category('parser');
  assert.equal(vectors.length, 10);
  const seen = new Set<string>();
  for (const item of vectors) {
    seen.add(item.id);
    const inp = item.input;
    const exp = item.expected;
    if (item.id === 'parse_08') {
      assert.equal(nextBleKeyV3Content(fromHex(inp.tlv_hex)), null);
      assert.equal(exp.content, null);
      continue;
    }
    if (item.id === 'parse_09' || item.id === 'parse_10') {
      assert.equal(isRescueV3Message(fromHex(inp.magic_hex)), exp.is_rescue, item.id);
      continue;
    }

    const frameBytes = fromHex(inp.frame_hex);
    const frame = unpackV3Message(frameBytes)!;
    assert.ok(frame !== null, item.id);
    assert.equal(frame.total, frameBytes.length, item.id);
    assert.equal(frame.crc16, crc16CcittKermit(frame.payload), item.id);

    const result = parseV3Response(frameBytes, {
      encrypted: inp.encrypted,
      sessionKey: inp.key1_hex ? fromHex(inp.key1_hex) : undefined,
      authKey: inp.key2_hex ? fromHex(inp.key2_hex) : undefined,
    });
    assert.equal(result.frames.length, 1, item.id);
    assert.equal(result.frames[0].total, frameBytes.length, item.id);

    if (item.id === 'parse_01') {
      assert.deepEqual(normalizeEvents(result.events), exp.events);
      assert.deepEqual(result.messages.map((m) => m.type), [2, 3, 4]);
      assert.equal(hex(result.messages[0].payload), hex(le32(exp.events[0].commonStatus)));
      assert.equal(hex(result.messages[1].payload), hex(le32(exp.events[0].commonErrorCode)));
      assert.equal(hex(result.messages[2].payload), exp.events[0].commonErrorReason);
    } else if (item.id === 'parse_02') {
      assert.deepEqual(normalizeEvents(result.events), exp.events);
      assert.deepEqual(result.messages.map((m) => m.type), [1]);
      assert.equal(result.messages[0].payload.length, 0x12);
      assert.equal(result.messages[0].payload[0], 4);
      assert.equal(result.messages[0].payload[9], 4);
    } else if (item.id === 'parse_03') {
      assert.deepEqual(normalizeEvents(result.events), exp.events);
      assert.deepEqual(result.messages.map((m) => m.type), [5]);
      assert.equal(result.messages[0].payload.length, 0x24);
      assert.equal(result.messages[0].payload[1], 3);
    } else if (item.id === 'parse_04') {
      const actual = result.messages.map((m) => ({
        type: m.type,
        len: m.payload.length,
        payload_hex: hex(m.payload),
      }));
      assert.deepEqual(actual, exp.output_message_types);
    } else if (item.id === 'parse_05') {
      assert.equal(result.messages.length, 1);
      assert.equal(result.messages[0].type, exp.output_message_type);
      assert.equal(result.messages[0].payload.length, exp.len);
      assert.equal(hex(result.messages[0].payload), exp.payload_hex);
    } else if (item.id === 'parse_06') {
      assert.deepEqual(normalizeEvents(result.events), exp.events);
      assert.deepEqual(result.messages.map((m) => m.type), [2]);
      assert.equal(hex(result.messages[0].payload), hex(le32(0xcafebabe)));
    } else if (item.id === 'parse_07') {
      const plaintext = aesCbcDecryptPkcs5(
        frame.payload,
        fromHex(inp.key2_hex),
        V3_AES_IV,
      );
      assert.equal(hex(plaintext), exp.plaintext_tlv_hex);
      assert.deepEqual(normalizeEvents(result.events), exp.events);
      assert.deepEqual(result.messages.map((m) => m.type), [2]);
      assert.equal(hex(result.messages[0].payload), hex(le32(exp.events[0].commonStatus)));
    }
  }
  assert.deepEqual(
    [...seen].sort(),
    [
      'parse_01',
      'parse_02',
      'parse_03',
      'parse_04',
      'parse_05',
      'parse_06',
      'parse_07',
      'parse_08',
      'parse_09',
      'parse_10',
    ],
  );
});

// ---------------------------------------------------------------------------
// parser 边界 / 负向
// ---------------------------------------------------------------------------

test('parser 边界：空输入、非法 type、flag=1 type 0/5 拒绝、坏 CRC、截断', () => {
  assert.deepEqual(parseV3Response(new Uint8Array(0)), {
    frames: [],
    messages: [],
    events: [],
  });

  for (const type of [0, 6, 255]) {
    const frame = packV3Message(type, fromHex('100401020304'));
    assert.throws(
      () => parseV3Response(frame, { encrypted: false }),
      isProtocolError('frame_invalid'),
      `plaintext type ${type}`,
    );
  }
  for (const type of [0, V3MessageType.RESERVED]) {
    const frame = packV3Message(type, new Uint8Array(16));
    assert.throws(
      () =>
        parseV3Response(frame, {
          encrypted: true,
          sessionKey: new Uint8Array(16),
          authKey: new Uint8Array(32),
        }),
      isProtocolError('unsupported'),
      `encrypted type ${type}`,
    );
  }

  // flag=0 的 type 5 不在拒绝范围（按明文 TLV 解析）。
  const parse03Frame = fromHex(vector('parse_03').input.frame_hex);
  const type5Plain = packV3Message(V3MessageType.RESERVED, unpackV3Message(parse03Frame)!.payload);
  const type5Result = parseV3Response(type5Plain, { encrypted: false });
  assert.deepEqual(normalizeEvents(type5Result.events), vector('parse_03').expected.events);

  const good = fromHex(vector('parse_01').input.frame_hex);
  const badCrc = good.slice();
  badCrc[badCrc.length - 1] ^= 0xff;
  assert.throws(
    () => parseV3Response(badCrc, { encrypted: false }),
    isProtocolError('frame_invalid'),
  );
  assert.throws(
    () => parseV3Response(good.subarray(0, good.length - 1), { encrypted: false }),
    isProtocolError('frame_invalid'),
  );
});

test('parser 边界：畸形 TLV、未知 tag 忽略、特殊大内容 0xff 填充', () => {
  for (const bad of ['1080', '10ff', '1004aabb', '1000', '7f5100']) {
    const frame = packV3Message(V3MessageType.AUTH0, fromHex(bad));
    assert.throws(
      () => parseV3Response(frame, { encrypted: false }),
      isProtocolError('tlv_invalid'),
      bad,
    );
  }
  const badNested = packV3Message(
    V3MessageType.AUTH0,
    encodeTlv(0x7f51, fromHex('0180'))!,
  );
  assert.throws(
    () => parseV3Response(badNested, { encrypted: false }),
    isProtocolError('tlv_invalid'),
  );

  // 未知单 TLV 与未知 2 字节容器忽略；d1 短值补 0xff 到 6 字节。
  const payload = concat(
    encodeTlv(0x13, fromHex('0102'))!,
    encodeTlv(0x7f52, fromHex('0102'))!,
    encodeTlv(0xd1, fromHex('0102'))!,
  );
  const frame = packV3Message(V3MessageType.AUTH0, payload);
  const result = parseV3Response(frame, { encrypted: false });
  assert.equal(result.messages.length, 1);
  assert.equal(result.messages[0].type, 7);
  assert.equal(hex(result.messages[0].payload), '0102ffffffff');
  assert.equal(result.events.length, 0);

  // 缺少密钥显式拒绝。
  assert.throws(
    () =>
      parseV3Response(fromHex(vector('parse_06').input.frame_hex), { encrypted: true }),
    isProtocolError('invalid_argument'),
  );
  assert.throws(
    () =>
      parseV3Response(fromHex(vector('parse_07').input.frame_hex), {
        encrypted: true,
        authKey: new Uint8Array(V3_AES_KEY_SIZE),
      }),
    isProtocolError('crypto_failed'),
  );
});

test('parser 0xd4/0xd6：变长内容原样保留（不静默截断到固定长度）', () => {
  const longValue = new Uint8Array(0x20);
  for (let i = 0; i < longValue.length; i++) longValue[i] = i & 0xff;
  const frame = packV3Message(
    V3MessageType.AUTH0,
    concat(encodeTlv(0xd4, longValue)!, encodeTlv(0xd6, fromHex('00010203'))!),
  );
  const result = parseV3Response(frame, { encrypted: false });
  assert.equal(result.messages.length, 2);
  assert.equal(result.messages[0].type, 10);
  assert.equal(hex(result.messages[0].payload), hex(longValue));
  assert.equal(result.messages[1].type, 11);
  assert.equal(hex(result.messages[1].payload), '00010203');
});

test('parser 多帧流：逐帧迭代并汇总语义事件', () => {
  const f1 = fromHex(vector('parse_01').input.frame_hex);
  const f2 = fromHex(vector('parse_02').input.frame_hex);
  const result = parseV3Response(concat(f1, f2), { encrypted: false });
  assert.equal(result.frames.length, 2);
  assert.deepEqual(result.messages.map((m) => m.type), [2, 3, 4, 1]);
  assert.deepEqual(
    normalizeEvents(result.events),
    [
      { event: 'auth0Response', rand01: 1432778632, rand1: 2864434397 },
      {
        event: 'commonResponse',
        commonStatus: 287454020,
        commonErrorCode: 200,
        commonErrorReason: '4f4b',
      },
    ],
  );

  // 截断第二帧 → frame_invalid。
  assert.throws(
    () => parseV3Response(concat(f1, f2.subarray(0, f2.length - 1)), { encrypted: false }),
    isProtocolError('frame_invalid'),
  );
});

// ---------------------------------------------------------------------------
// Auth / RKE 响应解析
// ---------------------------------------------------------------------------

test('parseAuth0Response / parseAuth1Response / parseRkeResponse', () => {
  const authKey = Uint8Array.from({ length: 32 }, (_, i) => i);
  const inner = concat(
    encodeTlv(1, le32(0x11223344))!,
    encodeTlv(2, le32(0xaabbccdd))!,
  );
  const plainAuth0 = encodeTlv(0x7f51, inner)!;
  const cipher = aesCbcEncryptPkcs5(plainAuth0, authKey, V3_AES_IV);
  const auth0 = parseAuth0Response(cipher, { authKey });
  assert.equal(hex(auth0.r01), '44332211');
  assert.equal(hex(auth0.r1), 'ddccbbaa');

  // 缺失嵌套 tag 2 → 空字节数组（官方 Java 语义）。
  const onlyR01 = encodeTlv(0x7f51, encodeTlv(1, le32(1))!)!;
  const onlyCipher = aesCbcEncryptPkcs5(onlyR01, authKey, V3_AES_IV);
  const partial = parseAuth0Response(onlyCipher, { authKey });
  assert.equal(hex(partial.r01), '01000000');
  assert.equal(partial.r1.length, 0);

  // 空明文 / 缺容器 / 非 32 字节 key 显式拒绝。
  assert.throws(
    () => parseAuth0Response(aesCbcEncryptPkcs5(new Uint8Array(0), authKey, V3_AES_IV), { authKey }),
    isProtocolError('tlv_invalid'),
  );
  assert.throws(
    () =>
      parseAuth0Response(
        aesCbcEncryptPkcs5(encodeTlv(0x10, fromHex('01'))!, authKey, V3_AES_IV),
        { authKey },
      ),
    isProtocolError('tlv_invalid'),
  );
  assert.throws(
    () => parseAuth0Response(cipher, { authKey: authKey.subarray(0, 16) }),
    isProtocolError('invalid_argument'),
  );

  const sessionKey = Uint8Array.from({ length: 16 }, (_, i) => i);
  const auth1Ok = xorMin(encodeTlv(0x10, new Uint8Array([RkeStatus.SUCCESS]))!, sessionKey);
  assert.deepEqual(parseAuth1Response(auth1Ok, { sessionKey }), { status: RkeStatus.SUCCESS });

  const auth1FailPlain = concat(
    encodeTlv(0x10, new Uint8Array([RkeStatus.AUTH_FAILED]))!,
    encodeTlv(0x11, new Uint8Array([RkeErrorCode.KEYID_ERROR]))!,
  );
  assert.deepEqual(
    parseAuth1Response(xorMin(auth1FailPlain, sessionKey), { sessionKey }),
    { status: RkeStatus.AUTH_FAILED, errorCode: RkeErrorCode.KEYID_ERROR },
  );
  assert.throws(
    () =>
      parseAuth1Response(
        xorMin(encodeTlv(0x10, new Uint8Array([RkeStatus.AUTH_FAILED]))!, sessionKey),
        { sessionKey },
      ),
    isProtocolError('tlv_invalid'),
  );
  assert.throws(
    () =>
      parseAuth1Response(
        xorMin(encodeTlv(0x11, new Uint8Array([1]))!, sessionKey),
        { sessionKey },
      ),
    isProtocolError('tlv_invalid'),
  );
  assert.throws(
    () => parseAuth1Response(auth1Ok, { sessionKey: new Uint8Array(0) }),
    isProtocolError('invalid_argument'),
  );

  const rkeSessionKey = Uint8Array.from({ length: 32 }, (_, i) => i);
  const rkePlain = concat(
    encodeTlv(0x0a, new Uint8Array([5]))!,
    encodeTlv(0x10, new Uint8Array([RkeStatus.SUCCESS]))!,
    encodeTlv(0x11, new Uint8Array([RkeErrorCode.SECPACK_ERROR]))!,
    encodeTlv(0x12, fromHex('aabb'))!,
    encodeTlv(0xd0, fromHex('0102'))!,
  );
  const expectedRke = {
    controlId: 5,
    status: RkeStatus.SUCCESS,
    errorCode: RkeErrorCode.SECPACK_ERROR,
    errorReason: fromHex('aabb'),
  };
  assert.deepEqual(
    parseRkeResponse(xorMin(rkePlain, rkeSessionKey), { sessionKey: rkeSessionKey }),
    expectedRke,
  );
  assert.deepEqual(
    parseRkeResponse(rkePlain, { sessionKey: rkeSessionKey, authFlag: 0 }),
    expectedRke,
  );

  assert.throws(
    () =>
      parseRkeResponse(
        xorMin(encodeTlv(0x10, new Uint8Array([0]))!, rkeSessionKey),
        { sessionKey: rkeSessionKey },
      ),
    isProtocolError('tlv_invalid'),
  );
  assert.throws(
    () =>
      parseRkeResponse(
        xorMin(encodeTlv(0x0a, new Uint8Array([1]))!, rkeSessionKey),
        { sessionKey: rkeSessionKey },
      ),
    isProtocolError('tlv_invalid'),
  );
  assert.throws(
    () => parseRkeResponse(new Uint8Array(0), { sessionKey: rkeSessionKey }),
    isProtocolError('tlv_invalid'),
  );
  assert.throws(
    () => parseRkeResponse(rkePlain, { sessionKey: new Uint8Array(0) }),
    isProtocolError('invalid_argument'),
  );
});
