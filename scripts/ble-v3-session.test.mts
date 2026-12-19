/**
 * V3 阶段 1A 会话状态机闭环测试（假车，无真实定时器）。
 *
 * 覆盖：Auth0 → Auth1 → RKE 正向闭环、车控动作与 ctrlId 回绕、错误响应
 * （r01 不匹配 / 错误 authKey / Auth1 AUTH_FAILED / RKE 非 0 status 与 errorReason /
 * RKE HMAC 被拒）、异常与时序（超时、ctrlId 不匹配、乱序/重复回包、close 拒绝 pending
 * 且密钥缓冲清零、未认证拒绝），以及确定性（同输入两次逐字节一致、不同 R0 密文变化）。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { concat, fromHex, toHex } from '../packages/protocol/src/bytes.ts';
import {
  crc16CcittKermit,
  decodeTlv,
  unpackV3Message,
  xorMin,
} from '../packages/protocol/src/ble-v3-codec.ts';
import { defaultV3Crypto } from '../packages/protocol/src/ble-v3-crypto.ts';
import { V3AuthToken } from '../packages/protocol/src/ble-v3-token.ts';
import { MockV3Car } from '../packages/protocol/src/ble-v3-mock-car.ts';
import type { MockV3CarScript } from '../packages/protocol/src/ble-v3-mock-car.ts';
import { buildRkeRequest } from '../packages/protocol/src/ble-v3-rke.ts';
import { V3Session, V3SessionError } from '../packages/protocol/src/ble-v3-session.ts';
import {
  RkeAction,
  RkeErrorCode,
  RkeStatus,
  V3MessageType,
  V3RkeType,
} from '../packages/protocol/src/ble-v3-types.ts';
import type { V3Crypto, V3Peripheral } from '../packages/protocol/src/ble-v3-types.ts';
import type { TimeoutScheduler } from '../packages/protocol/src/timers.ts';
import { createV3SafeLogger } from '../packages/protocol/src/ble-v3-log.ts';
import type { V3LogEvent } from '../packages/protocol/src/ble-v3-types.ts';

// ── 合成低熵测试材料（仅本地单测，切勿用于真实车辆） ─────────────────────
const AUTH_KEY = new Uint8Array(32).fill(0x11);
const KEY_ID = new Uint8Array(16).fill(0x22);
const INDICATOR = new Uint8Array(8).fill(0x33);
const SAFE_TOKEN = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
const TOKEN = V3AuthToken.fromBytes(concat(INDICATOR, KEY_ID, AUTH_KEY, SAFE_TOKEN));

const R0 = 0x11223344;
const R1 = 0x55667788;

const AUTH0 = {
  m: 1n,
  m2: 2n,
  flags: 0,
  pollingData: new Uint8Array(0),
  arg2: Uint8Array.of(1),
  arg4: Uint8Array.of(2),
  h: 0,
};

// ── 手动推进的超时调度器 ────────────────────────────────────────────────
class ManualScheduler implements TimeoutScheduler {
  #now = 0;
  #seq = 0;
  #timers = new Map<number, { due: number; run: () => void }>();

  schedule(delayMs: number, run: () => void): () => void {
    const id = ++this.#seq;
    this.#timers.set(id, { due: this.#now + delayMs, run });
    return () => {
      this.#timers.delete(id);
    };
  }

  get pendingCount(): number {
    return this.#timers.size;
  }

  advance(ms: number): void {
    this.#now += ms;
    let progressed = true;
    while (progressed) {
      progressed = false;
      for (const [id, timer] of [...this.#timers]) {
        if (timer.due <= this.#now) {
          this.#timers.delete(id);
          timer.run();
          progressed = true;
        }
      }
    }
  }
}

class FixedRandom {
  #values: number[];
  #index = 0;
  constructor(values: number[]) {
    this.#values = values.slice();
  }
  nextUint32(): number {
    const value = this.#values[this.#index % this.#values.length] ?? 0;
    this.#index += 1;
    return value >>> 0;
  }
}

/** 录制写入帧与车端回包的包装外设。 */
class RecordingPeripheral implements V3Peripheral {
  readonly writes: string[] = [];
  readonly responses: string[] = [];
  readonly #car: MockV3Car;

  constructor(car: MockV3Car) {
    this.#car = car;
  }

  write(data: Uint8Array): Promise<void> {
    this.writes.push(toHex(data));
    return this.#car.write(data);
  }

  onData(callback: (data: Uint8Array) => void): () => void {
    return this.#car.onData((data) => {
      this.responses.push(toHex(data));
      callback(data);
    });
  }

  pushRaw(data: Uint8Array): void {
    this.#car.pushRaw(data);
  }
}

interface Harness {
  scheduler: ManualScheduler;
  car: MockV3Car;
  peripheral: RecordingPeripheral;
  session: V3Session;
  logs: V3LogEvent[];
  advance(ms: number): void;
}

function setup(options: {
  r0?: number;
  r1?: number;
  script?: MockV3CarScript;
  token?: V3AuthToken;
  carToken?: V3AuthToken;
  sessionCrypto?: V3Crypto;
  timeoutMs?: number;
} = {}): Harness {
  const scheduler = new ManualScheduler();
  const car = new MockV3Car({ token: options.carToken ?? options.token ?? TOKEN, r1: options.r1 ?? R1, script: options.script });
  const peripheral = new RecordingPeripheral(car);
  const logs: V3LogEvent[] = [];
  const logger = createV3SafeLogger((event) => logs.push(event));
  const session = new V3Session({
    peripheral,
    random: new FixedRandom([options.r0 ?? R0]),
    scheduler,
    crypto: options.sessionCrypto,
    logger,
    timeoutMs: options.timeoutMs ?? 100,
  });
  return {
    scheduler,
    car,
    peripheral,
    session,
    logs,
    advance(ms: number) {
      scheduler.advance(ms);
    },
  };
}

async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 20; i++) await Promise.resolve();
}

function expectSessionError(
  predicate: (error: V3SessionError) => boolean,
): (error: unknown) => boolean {
  return (error: unknown) => {
    assert.ok(error instanceof V3SessionError, 'expected V3SessionError');
    return predicate(error);
  };
}

function parseFrame(hex: string) {
  const bytes = fromHex(hex);
  const frame = unpackV3Message(bytes);
  assert.ok(frame !== null, 'frame must parse');
  assert.equal(frame.total, bytes.length, 'frame length must match');
  assert.equal(crc16CcittKermit(frame.payload), frame.crc16, 'CRC16 must match payload');
  return frame;
}

function tlvItems(buf: Uint8Array): Array<{ tag: number; value: Uint8Array }> {
  const items: Array<{ tag: number; value: Uint8Array }> = [];
  let offset = 0;
  while (offset < buf.length) {
    const tlv = decodeTlv(buf.subarray(offset));
    assert.ok(tlv !== null, 'TLV must decode');
    items.push({ tag: tlv.tag, value: tlv.value });
    offset += tlv.totalSize;
  }
  return items;
}

function readLe32(bytes: Uint8Array): number {
  return ((bytes[0] | (bytes[1] << 8) | (bytes[2] << 16) | (bytes[3] << 24)) >>> 0);
}

function derivedKeys(token: V3AuthToken, r0: number, r1: number) {
  const r01 = (r0 + 1) >>> 0;
  const r12 = (r1 + 2) >>> 0;
  return {
    r01,
    r12,
    sessionKey: defaultV3Crypto.deriveSessionKey(token.authKey, token.keyId, r0, r1),
    hmacKey: defaultV3Crypto.deriveHmacKey(token.authKey, r01, r12),
  };
}

// ── 正向闭环 ────────────────────────────────────────────────────────────

test('正向闭环：Auth0（加密+0xa0 明文前缀）→ Auth0 响应 → 派生密钥 → Auth1 → RKE', async () => {
  const h = setup();
  await h.session.authenticate({ token: TOKEN, auth0: AUTH0, r0: R0 });
  assert.equal(h.session.state, 'ready');
  assert.deepEqual(
    h.car.trace.map((entry) => entry.kind),
    ['frame.rx', 'auth0.accept', 'auth0.reply', 'frame.rx', 'auth1.accept', 'auth1.reply'],
  );

  const keys = derivedKeys(TOKEN, R0, R1);

  // Auth0 帧：type=1，payload = TLV(0xa0)=indicator ‖ AES 密文。
  const auth0 = parseFrame(h.peripheral.writes[0]);
  assert.equal(auth0.type, V3MessageType.AUTH0);
  const a0Prefix = decodeTlv(auth0.payload);
  assert.ok(a0Prefix !== null);
  assert.equal(a0Prefix.tag, 0xa0);
  assert.equal(toHex(a0Prefix.value), toHex(INDICATOR));
  const auth0Plain = defaultV3Crypto.aesCbcDecryptPkcs5(
    auth0.payload.subarray(a0Prefix.totalSize),
    TOKEN.authKey,
    fromHex('ccf3e8342bd6071fde7270dfa0876bb8'),
  );
  const auth0Factors = tlvItems(auth0Plain);
  assert.deepEqual(auth0Factors.map((item) => item.tag), [0x7f50, 0x7f53]);
  const factorInner = tlvItems(auth0Factors[0].value);
  assert.equal(readLe32(factorInner.find((item) => item.tag === 3)!.value), R0);

  // Auth0 响应：解密后是 0x7f51 容器，嵌套 r01 / r1。
  const auth0Resp = parseFrame(h.peripheral.responses[0]);
  assert.equal(auth0Resp.type, V3MessageType.AUTH0);
  const auth0RespPlain = defaultV3Crypto.aesCbcDecryptPkcs5(
    auth0Resp.payload,
    TOKEN.authKey,
    fromHex('ccf3e8342bd6071fde7270dfa0876bb8'),
  );
  const container = decodeTlv(auth0RespPlain);
  assert.ok(container !== null);
  assert.equal(container.tag, 0x7f51);
  const nested = tlvItems(container.value);
  assert.equal(readLe32(nested.find((item) => item.tag === 1)!.value), keys.r01);
  assert.equal(readLe32(nested.find((item) => item.tag === 2)!.value), R1);

  // Auth1 帧：type=2，XOR sessionKey 后是 0x7f52{1:R12, 2:safeToken}。
  const auth1 = parseFrame(h.peripheral.writes[1]);
  assert.equal(auth1.type, V3MessageType.AUTH1);
  const auth1Plain = xorMin(auth1.payload, keys.sessionKey);
  const auth1Factor = decodeTlv(auth1Plain);
  assert.ok(auth1Factor !== null);
  assert.equal(auth1Factor.tag, 0x7f52);
  const auth1Inner = tlvItems(auth1Factor.value);
  assert.equal(readLe32(auth1Inner.find((item) => item.tag === 1)!.value), keys.r12);
  assert.equal(toHex(auth1Inner.find((item) => item.tag === 2)!.value), toHex(SAFE_TOKEN));

  // RKE 帧：type=3，payload = xorMin(plain, sessionKey) ‖ HMAC-SHA256(hmacKey, plain)。
  const result = await h.session.sendCarControl(RkeAction.CAR_CTRL_UNLOCK);
  assert.deepEqual(result, { controlId: 0, status: RkeStatus.SUCCESS });
  const rke = parseFrame(h.peripheral.writes[2]);
  assert.equal(rke.type, V3MessageType.RKE);
  assert.equal(rke.payload.length > 32, true);
  const xorPart = rke.payload.subarray(0, rke.payload.length - 32);
  const mac = rke.payload.subarray(rke.payload.length - 32);
  const rkePlain = xorMin(xorPart, keys.sessionKey);
  assert.equal(toHex(defaultV3Crypto.hmacSha256(keys.hmacKey, rkePlain)), toHex(mac));
  const rkeOuter = decodeTlv(rkePlain);
  assert.ok(rkeOuter !== null);
  assert.equal(rkeOuter.tag, 0x7f62);
  const rkeInner = tlvItems(rkeOuter.value);
  assert.deepEqual([rkeInner.find((item) => item.tag === 0x0a)!.value[0], rkeInner.find((item) => item.tag === 0xb0)!.value[0]], [0, RkeAction.CAR_CTRL_UNLOCK]);
});

// ── 车控动作与 ctrlId 回绕 ──────────────────────────────────────────────

test('车控动作：解锁/锁车/尾门开/关、车窗开/关逐帧 type/CRC/0x7f62 与 action 正确', async () => {
  const h = setup();
  await h.session.authenticate({ token: TOKEN, auth0: AUTH0, r0: R0 });
  const actions = [
    RkeAction.CAR_CTRL_UNLOCK,
    RkeAction.CAR_CTRL_LOCK,
    RkeAction.CAR_CTRL_UNLOCK_TRUNK,
    RkeAction.CAR_CTRL_CLOSE_TRUNK,
    RkeAction.CAR_CTRL_OPEN_WINDOW,
    RkeAction.CAR_CTRL_CLOSE_WINDOW,
  ];
  const keys = derivedKeys(TOKEN, R0, R1);
  let expectedId = 0;
  for (const action of actions) {
    const result = await h.session.sendCarControl(action);
    assert.deepEqual(result, { controlId: expectedId, status: RkeStatus.SUCCESS });
    const frame = parseFrame(h.peripheral.writes[h.peripheral.writes.length - 1]);
    assert.equal(frame.type, V3MessageType.RKE);
    const plain = xorMin(frame.payload.subarray(0, frame.payload.length - 32), keys.sessionKey);
    const outer = decodeTlv(plain);
    assert.ok(outer !== null);
    assert.equal(outer.tag, 0x7f62);
    const inner = tlvItems(outer.value);
    assert.equal(inner.find((item) => item.tag === 0x0a)!.value[0], expectedId);
    assert.equal(inner.find((item) => item.tag === 0xb0)!.value[0], action);
    expectedId += 1;
  }
  // 每帧信封 CRC 已在 parseFrame 内断言。
  assert.equal(h.session.nextControlId, actions.length);
});

test('sendRawRke：以指定 ctrlId 发送 0x7f62 并等待匹配回执', async () => {
  const h = setup();
  await h.session.authenticate({ token: TOKEN, auth0: AUTH0, r0: R0 });
  const result = await h.session.sendRawRke({
    rkeType: V3RkeType.RKE_CONTROL,
    subType: 5,
    data: Uint8Array.of(RkeAction.CAR_CTRL_LOCK),
    controlId: 5,
  });
  assert.deepEqual(result, { controlId: 5, status: RkeStatus.SUCCESS });
  // 原始发送不推进车控 ctrlId 序列。
  assert.equal(h.session.nextControlId, 0);
  const frame = parseFrame(h.peripheral.writes[h.peripheral.writes.length - 1]);
  assert.equal(frame.type, V3MessageType.RKE);
  const keys = derivedKeys(TOKEN, R0, R1);
  const plain = xorMin(frame.payload.subarray(0, frame.payload.length - 32), keys.sessionKey);
  const outer = decodeTlv(plain);
  assert.ok(outer !== null);
  assert.equal(outer.tag, 0x7f62);
  const inner = tlvItems(outer.value);
  assert.equal(inner.find((item) => item.tag === 0x0a)!.value[0], 5);
  assert.equal(inner.find((item) => item.tag === 0xb0)!.value[0], RkeAction.CAR_CTRL_LOCK);
});

test('ctrlId 从 0 起并在 127 后回绕到 0、1', async () => {
  const h = setup();
  await h.session.authenticate({ token: TOKEN, auth0: AUTH0, r0: R0 });
  for (let i = 0; i < 130; i++) {
    const result = await h.session.sendCarControl(RkeAction.CAR_CTRL_UNLOCK);
    assert.equal(result.controlId, i % 128);
  }
  const ids = h.car.trace.filter((entry) => entry.kind === 'rke.accept').map((entry) => entry.controlId);
  assert.equal(ids.length, 130);
  assert.equal(ids[0], 0);
  assert.equal(ids[127], 127);
  assert.equal(ids[128], 0);
  assert.equal(ids[129], 1);
  assert.equal(h.session.nextControlId, 130 % 128);
});

// ── 错误响应 ────────────────────────────────────────────────────────────

test('r01 不匹配：Auth0 响应 r01 != R0+1 → RANDOM_ERROR 且会话 failed', async () => {
  const h = setup({ script: { r01: (R0 + 2) >>> 0 } });
  await assert.rejects(
    h.session.authenticate({ token: TOKEN, auth0: AUTH0, r0: R0 }),
    expectSessionError((error) =>
      error.code === 'auth_failed' &&
      error.stage === 'auth0' &&
      error.errorCode === RkeErrorCode.RANDOM_ERROR),
  );
  assert.equal(h.session.state, 'failed');
});

test('错误 authKey 解密失败：车端加密的 Auth0 响应用客户端密钥解不开 → crypto_failed', async () => {
  const h = setup({ script: { auth0WrongKey: true } });
  await assert.rejects(
    h.session.authenticate({ token: TOKEN, auth0: AUTH0, r0: R0 }),
    expectSessionError((error) =>
      error.stage === 'auth0' && ['crypto_failed', 'tlv_invalid'].includes(error.code)),
  );
  assert.equal(h.session.state, 'failed');
});

test('错误 authKey：车端无法解密客户端 Auth0 → 假车记录 decrypt_failed 且超时', async () => {
  const wrongToken = V3AuthToken.fromBytes(
    concat(INDICATOR, KEY_ID, new Uint8Array(32).fill(0x99), SAFE_TOKEN),
  );
  const h = setup({ token: wrongToken, carToken: TOKEN });
  const operation = h.session.authenticate({ token: wrongToken, auth0: AUTH0, r0: R0 });
  await flushMicrotasks();
  h.advance(100);
  await assert.rejects(operation, expectSessionError((error) => error.code === 'timeout'));
  assert.ok(
    h.car.trace.some((entry) => entry.kind === 'auth0.reject' && entry.reason === 'decrypt_failed'),
  );
});

test('坏 CRC 的 Auth0 回包被忽略 → 超时并记录 crc_mismatch', async () => {
  const h = setup({ script: { auth0BadCrc: true } });
  const operation = h.session.authenticate({ token: TOKEN, auth0: AUTH0, r0: R0 });
  await flushMicrotasks();
  h.advance(100);
  await assert.rejects(operation, expectSessionError((error) => error.code === 'timeout'));
  assert.ok(h.logs.some((event) => event.event === 'frame.reject' && event.reason === 'crc_mismatch'));
});

test('Auth1 AUTH_FAILED(2) + errorCode → auth_failed 带 status/errorCode', async () => {
  const h = setup({ script: { auth1Status: RkeStatus.AUTH_FAILED, auth1ErrorCode: RkeErrorCode.SECPACK_ERROR } });
  await assert.rejects(
    h.session.authenticate({ token: TOKEN, auth0: AUTH0, r0: R0 }),
    expectSessionError((error) =>
      error.code === 'auth_failed' &&
      error.stage === 'auth1' &&
      error.status === RkeStatus.AUTH_FAILED &&
      error.errorCode === RkeErrorCode.SECPACK_ERROR),
  );
  assert.equal(h.session.state, 'failed');
});

test('RKE 非 0 status（3/32/33）与 errorReason 原样返回', async () => {
  const h = setup();
  await h.session.authenticate({ token: TOKEN, auth0: AUTH0, r0: R0 });
  const cases = [
    { status: RkeStatus.NO_CTRL_PERMISSION, errorCode: RkeErrorCode.KEYID_ERROR, reason: new Uint8Array([0x41]) },
    { status: RkeStatus.VEHICLE_CONDITION_ERROR, errorCode: RkeErrorCode.UID_ERROR, reason: new Uint8Array([0x42, 0x43]) },
    { status: RkeStatus.CTRL_TIME_OUT, errorCode: RkeErrorCode.TIMESTAMP_ERROR, reason: new Uint8Array([0x44, 0x45, 0x46]) },
  ];
  for (const [index, item] of cases.entries()) {
    h.car.setScript({ rkeStatus: item.status, rkeErrorCode: item.errorCode, rkeErrorReason: item.reason });
    const result = await h.session.sendCarControl(RkeAction.CAR_CTRL_LOCK);
    assert.equal(result.controlId, index);
    assert.equal(result.status, item.status);
    assert.equal(result.errorCode, item.errorCode);
    assert.equal(toHex(result.errorReason!), toHex(item.reason));
  }
});

test('RKE HMAC 不匹配被假车拒收：pending 超时、假车记录 hmac_mismatch', async () => {
  const badCrypto: V3Crypto = {
    ...defaultV3Crypto,
    deriveHmacKey: (authKey, r01, r12) => {
      const key = defaultV3Crypto.deriveHmacKey(authKey, r01, r12);
      key[0] ^= 0xff;
      return key;
    },
  };
  const h = setup({ sessionCrypto: badCrypto });
  await h.session.authenticate({ token: TOKEN, auth0: AUTH0, r0: R0 });
  const operation = h.session.sendCarControl(RkeAction.CAR_CTRL_UNLOCK);
  await flushMicrotasks();
  h.advance(100);
  await assert.rejects(operation, expectSessionError((error) => error.code === 'timeout'));
  assert.ok(h.car.trace.some((entry) => entry.kind === 'rke.reject' && entry.reason === 'hmac_mismatch'));
  assert.equal(h.session.pendingRkeCount, 0);
  assert.equal(h.session.state, 'ready');
});

// ── 异常与时序 ──────────────────────────────────────────────────────────

test('超时无回包：手动推进调度器触发 TimeoutScheduler，会话 failed', async () => {
  const h = setup({ script: { auth0NoReply: true } });
  const operation = h.session.authenticate({ token: TOKEN, auth0: AUTH0, r0: R0 });
  await flushMicrotasks();
  assert.equal(h.scheduler.pendingCount, 1);
  h.advance(100);
  await assert.rejects(operation, expectSessionError((error) => error.code === 'timeout' && error.stage === 'auth0'));
  assert.equal(h.session.state, 'failed');
  assert.equal(h.scheduler.pendingCount, 0);
});

test('ctrlId 不匹配的回执被忽略，最终超时且 pending 清空', async () => {
  const h = setup({ script: { rkeControlIdOffset: 1 } });
  await h.session.authenticate({ token: TOKEN, auth0: AUTH0, r0: R0 });
  const operation = h.session.sendCarControl(RkeAction.CAR_CTRL_UNLOCK);
  await flushMicrotasks();
  h.advance(100);
  await assert.rejects(operation, expectSessionError((error) => error.code === 'timeout'));
  assert.equal(h.session.pendingRkeCount, 0);
  assert.equal(h.session.state, 'ready');
  assert.ok(h.car.trace.some((entry) => entry.kind === 'rke.reply' && entry.controlId === 1));
  assert.ok(h.logs.some((event) => event.event === 'frame.reject' && event.reason === 'control_id_mismatch'));
});

test('乱序与重复回包：先回错 ctrlId 再重复正确回执，命令仍只解析一次', async () => {
  const h = setup({ script: { rkeOutOfOrder: true, rkeReplies: 2 } });
  await h.session.authenticate({ token: TOKEN, auth0: AUTH0, r0: R0 });
  const result = await h.session.sendCarControl(RkeAction.CAR_CTRL_UNLOCK);
  assert.deepEqual(result, { controlId: 0, status: RkeStatus.SUCCESS });
  const replies = h.car.trace.filter((entry) => entry.kind === 'rke.reply');
  assert.equal(replies.filter((entry) => entry.controlId === 1).length, 1);
  assert.equal(replies.filter((entry) => entry.controlId === 0).length, 2);
  // 会话仍可用：下一命令使用 ctrlId=1。
  const next = await h.session.sendCarControl(RkeAction.CAR_CTRL_LOCK);
  assert.equal(next.controlId, 1);
});

test('close() 拒绝全部 pending、解绑外设回调并对会话密钥缓冲零填充', async () => {
  const captured: Uint8Array[] = [];
  const spyCrypto: V3Crypto = {
    ...defaultV3Crypto,
    aesCbcEncryptPkcs5: (plain, key, iv) => {
      captured.push(key);
      return defaultV3Crypto.aesCbcEncryptPkcs5(plain, key, iv);
    },
    deriveSessionKey: (authKey, keyId, r0, r1) => {
      captured.push(authKey);
      const key = defaultV3Crypto.deriveSessionKey(authKey, keyId, r0, r1);
      captured.push(key);
      return key;
    },
    deriveHmacKey: (authKey, r01, r12) => {
      const key = defaultV3Crypto.deriveHmacKey(authKey, r01, r12);
      captured.push(key);
      return key;
    },
  };
  const h = setup({ sessionCrypto: spyCrypto, script: { rkeNoReply: true } });
  await h.session.authenticate({ token: TOKEN, auth0: AUTH0, r0: R0 });
  const first = h.session.sendCarControl(RkeAction.CAR_CTRL_UNLOCK);
  const second = h.session.sendCarControl(RkeAction.CAR_CTRL_LOCK);
  await flushMicrotasks();
  assert.equal(h.session.pendingRkeCount, 2);
  assert.equal(h.car.subscriberCount, 1);
  h.session.close();
  const settled = await Promise.allSettled([first, second]);
  for (const item of settled) {
    assert.equal(item.status, 'rejected');
    assert.ok(item.status === 'rejected' && item.reason instanceof V3SessionError);
    assert.equal((item as PromiseRejectedResult).reason.code, 'closed');
  }
  assert.equal(h.session.state, 'closed');
  assert.equal(h.car.subscriberCount, 0);
  assert.equal(h.scheduler.pendingCount, 0);
  assert.ok(captured.length >= 2);
  for (const buffer of captured) {
    assert.ok(buffer.every((byte) => byte === 0), 'captured key buffer must be zero-filled after close');
  }
});

test('close() 在 Auth0 pending 时也拒绝并清零内部 authKey 缓冲', async () => {
  const captured: Uint8Array[] = [];
  const spyCrypto: V3Crypto = {
    ...defaultV3Crypto,
    aesCbcEncryptPkcs5: (plain, key, iv) => {
      captured.push(key);
      return defaultV3Crypto.aesCbcEncryptPkcs5(plain, key, iv);
    },
  };
  const h = setup({ sessionCrypto: spyCrypto, script: { auth0NoReply: true } });
  const operation = h.session.authenticate({ token: TOKEN, auth0: AUTH0, r0: R0 });
  await flushMicrotasks();
  h.session.close();
  await assert.rejects(operation, expectSessionError((error) => error.code === 'closed'));
  assert.equal(h.car.subscriberCount, 0);
  assert.ok(captured.length >= 1);
  for (const buffer of captured) assert.ok(buffer.every((byte) => byte === 0));
});

test('未认证时调用 sendCarControl 被拒绝', async () => {
  const h = setup();
  await assert.rejects(
    h.session.sendCarControl(RkeAction.CAR_CTRL_UNLOCK),
    expectSessionError((error) => error.code === 'not_authenticated'),
  );
  await h.session.authenticate({ token: TOKEN, auth0: AUTH0, r0: R0 });
  h.session.close();
  await assert.rejects(
    h.session.sendCarControl(RkeAction.CAR_CTRL_UNLOCK),
    expectSessionError((error) => error.code === 'closed'),
  );
});

// ── 失败终态资源释放与竞态（Review P1-1 / P1-2 / P1-3） ────────────────

/** 每个派生/加密入口都录下会话内部缓冲的间谍密码学实现。 */
function spyCrypto(captured: Uint8Array[]): V3Crypto {
  return {
    ...defaultV3Crypto,
    aesCbcEncryptPkcs5: (plain, key, iv) => {
      captured.push(key);
      return defaultV3Crypto.aesCbcEncryptPkcs5(plain, key, iv);
    },
    deriveSessionKey: (authKey, keyId, r0, r1) => {
      captured.push(authKey);
      const key = defaultV3Crypto.deriveSessionKey(authKey, keyId, r0, r1);
      captured.push(key);
      return key;
    },
    deriveHmacKey: (authKey, r01, r12) => {
      const key = defaultV3Crypto.deriveHmacKey(authKey, r01, r12);
      captured.push(key);
      return key;
    },
  };
}

test('P1-1 认证失败进入 failed：清零内部密钥缓冲、解绑外设回调、拒绝 pending', async () => {
  const captured: Uint8Array[] = [];
  const h = setup({
    sessionCrypto: spyCrypto(captured),
    script: { auth1Status: RkeStatus.AUTH_FAILED, auth1ErrorCode: RkeErrorCode.SECPACK_ERROR },
  });
  await assert.rejects(
    h.session.authenticate({ token: TOKEN, auth0: AUTH0, r0: R0 }),
    expectSessionError((error) => error.code === 'auth_failed' && error.stage === 'auth1'),
  );
  assert.equal(h.session.state, 'failed');
  assert.equal(h.car.subscriberCount, 0, 'failed session must unbind the peripheral callback');
  assert.equal(h.scheduler.pendingCount, 0);
  // 失败终态不可重入。
  await assert.rejects(
    h.session.authenticate({ token: TOKEN, auth0: AUTH0, r0: R0 }),
    expectSessionError((error) => error.code === 'not_ready'),
  );
  await assert.rejects(
    h.session.sendCarControl(RkeAction.CAR_CTRL_UNLOCK),
    expectSessionError((error) => error.code === 'not_authenticated'),
  );
  // 内部密钥缓冲全部清零，且 toJSON 只报 0 长度。
  assert.ok(captured.length >= 3, 'expected captured key buffers');
  for (const buffer of captured) {
    assert.ok(buffer.every((byte) => byte === 0), 'key buffer must be zero-filled after failed');
  }
  const sessionJson = JSON.parse(JSON.stringify(h.session)) as {
    state: string;
    keys: Record<string, number>;
  };
  assert.equal(sessionJson.state, 'failed');
  for (const [name, length] of Object.entries(sessionJson.keys)) {
    assert.equal(length, 0, `${name} must be cleared after failed`);
  }
});

test('P1-2 close() 落在 Auth0 回包微任务恢复前：抛 closed，不得继续推进状态机', async () => {
  const h = setup();
  // write() 内同步交付 Auth0 回包并排队微任务，此时立即关闭会话。
  const operation = h.session.authenticate({ token: TOKEN, auth0: AUTH0, r0: R0 });
  h.session.close();
  await assert.rejects(
    operation,
    expectSessionError((error) => error.code === 'closed' && error.stage === 'auth0'),
  );
  assert.equal(h.session.state, 'closed');
  assert.equal(h.car.subscriberCount, 0);
  assert.equal(h.scheduler.pendingCount, 0);
});

/** 在写入 Auth1 帧（回包已同步交付）后立即关闭会话的外设。 */
class CloseAfterAuth1WritePeripheral implements V3Peripheral {
  readonly #car: MockV3Car;
  #session?: V3Session;

  constructor(car: MockV3Car) {
    this.#car = car;
  }

  attach(session: V3Session): void {
    this.#session = session;
  }

  write(data: Uint8Array): Promise<void> {
    const written = this.#car.write(data);
    const frame = unpackV3Message(data);
    if (frame !== null && frame.type === V3MessageType.AUTH1) this.#session?.close();
    return written;
  }

  onData(callback: (data: Uint8Array) => void): () => void {
    return this.#car.onData(callback);
  }
}

test('P1-2 close() 落在 Auth1 回包微任务恢复前：不得把 closed 复活为 ready', async () => {
  const scheduler = new ManualScheduler();
  const car = new MockV3Car({ token: TOKEN, r1: R1 });
  const peripheral = new CloseAfterAuth1WritePeripheral(car);
  const logs: V3LogEvent[] = [];
  const session = new V3Session({
    peripheral,
    random: new FixedRandom([R0]),
    scheduler,
    logger: createV3SafeLogger((event) => logs.push(event)),
    timeoutMs: 100,
  });
  peripheral.attach(session);
  await assert.rejects(
    session.authenticate({ token: TOKEN, auth0: AUTH0, r0: R0 }),
    expectSessionError((error) => error.code === 'closed' && error.stage === 'auth1'),
  );
  assert.equal(session.state, 'closed', 'closed session must not be resurrected to ready');
  assert.equal(car.subscriberCount, 0);
  assert.ok(!logs.some((event) => event.event === 'session.ready'), 'no session.ready after close');
  assert.equal(scheduler.pendingCount, 0);
});

test('P1-3 同 ctrlId 并发：新请求被拒绝，旧 pending 仍按超时 settle，计时器不泄漏', async () => {
  const h = setup({ script: { rkeNoReply: true } });
  await h.session.authenticate({ token: TOKEN, auth0: AUTH0, r0: R0 });
  const raw = {
    rkeType: V3RkeType.RKE_CONTROL,
    subType: 5,
    data: Uint8Array.of(RkeAction.CAR_CTRL_LOCK),
    controlId: 5,
  };
  const first = h.session.sendRawRke(raw);
  await flushMicrotasks();
  assert.equal(h.session.pendingRkeCount, 1);
  assert.equal(h.scheduler.pendingCount, 1);
  await assert.rejects(
    h.session.sendRawRke(raw),
    expectSessionError((error) => error.code === 'invalid_argument' && error.stage === 'rke'),
  );
  // 旧 pending 未被覆盖，计时器数量不变。
  assert.equal(h.session.pendingRkeCount, 1);
  assert.equal(h.scheduler.pendingCount, 1);
  h.advance(100);
  await assert.rejects(first, expectSessionError((error) => error.code === 'timeout'));
  assert.equal(h.session.pendingRkeCount, 0);
  assert.equal(h.scheduler.pendingCount, 0);
  // 超时后会话回到 ready，同 ctrlId 可再次成功登记。
  assert.equal(h.session.state, 'ready');
  const again = h.session.sendRawRke(raw);
  await flushMicrotasks();
  assert.equal(h.scheduler.pendingCount, 1);
  h.advance(100);
  await assert.rejects(again, expectSessionError((error) => error.code === 'timeout'));
  assert.equal(h.scheduler.pendingCount, 0);
});

test('P1-3 sendCarControl 与 sendRawRke 撞同一 ctrlId：拒绝且不推进 ctrlId', async () => {
  const h = setup({ script: { rkeNoReply: true } });
  await h.session.authenticate({ token: TOKEN, auth0: AUTH0, r0: R0 });
  assert.equal(h.session.nextControlId, 0);
  const parked = h.session.sendRawRke({
    rkeType: V3RkeType.RKE_CONTROL,
    subType: 0,
    data: Uint8Array.of(RkeAction.CAR_CTRL_LOCK),
    controlId: 0,
  });
  await flushMicrotasks();
  await assert.rejects(
    h.session.sendCarControl(RkeAction.CAR_CTRL_UNLOCK),
    expectSessionError((error) => error.code === 'not_ready' && error.stage === 'rke'),
  );
  assert.equal(h.session.nextControlId, 0, 'rejected request must not advance ctrlId');
  assert.equal(h.session.pendingRkeCount, 1);
  assert.equal(h.scheduler.pendingCount, 1);
  h.advance(100);
  await assert.rejects(parked, expectSessionError((error) => error.code === 'timeout'));
  assert.equal(h.scheduler.pendingCount, 0);
});

test('P2-4 假车门禁：Auth1 失败后拒收 RKE，断开后不再处理写入帧', async () => {
  const h = setup({ script: { auth1Status: RkeStatus.AUTH_FAILED, auth1ErrorCode: RkeErrorCode.SECPACK_ERROR } });
  await assert.rejects(
    h.session.authenticate({ token: TOKEN, auth0: AUTH0, r0: R0 }),
    expectSessionError((error) => error.code === 'auth_failed'),
  );
  assert.equal(h.car.authenticated, false);
  // 即使帧用假车自己派生的 sessionKey/hmacKey 正确加密，未认证也不得接受车控。
  const keys = derivedKeys(TOKEN, R0, R1);
  const rkeFrame = buildRkeRequest({
    rkeType: V3RkeType.RKE_CONTROL,
    subType: 0,
    data: Uint8Array.of(RkeAction.CAR_CTRL_LOCK),
    sessionKey: keys.sessionKey,
    hmacKey: keys.hmacKey,
    crypto: defaultV3Crypto,
  });
  await h.car.write(rkeFrame);
  assert.ok(
    h.car.trace.some(
      (entry) => entry.kind === 'rke.reject' && entry.reason === 'not_authenticated',
    ),
    'unauthenticated RKE must be rejected',
  );
  // 断开后 write() 直接返回，不再记录或回包。
  const traceBefore = h.car.trace.length;
  h.car.disconnect();
  await h.car.write(fromHex(h.peripheral.writes[0]));
  assert.equal(h.car.trace.length, traceBefore);
});

// ── 确定性 ──────────────────────────────────────────────────────────────

test('确定性：同固定 R0/R1/时钟/脚本两次运行写帧与回包逐字节一致', async () => {
  async function run(r0: number) {
    const h = setup({ r0 });
    await h.session.authenticate({ token: TOKEN, auth0: AUTH0, r0 });
    await h.session.sendCarControl(RkeAction.CAR_CTRL_UNLOCK);
    await h.session.sendCarControl(RkeAction.CAR_CTRL_LOCK);
    await h.session.sendCarControl(RkeAction.CAR_CTRL_UNLOCK_TRUNK);
    return { writes: [...h.peripheral.writes], responses: [...h.peripheral.responses] };
  }
  const first = await run(R0);
  const second = await run(R0);
  assert.deepEqual(first, second);

  const different = await run((R0 + 1) >>> 0);
  assert.notEqual(first.writes[0], different.writes[0], 'different R0 must change Auth0 ciphertext');
  assert.equal(different.writes.length, first.writes.length, 'different R0 must still complete the flow');
});
