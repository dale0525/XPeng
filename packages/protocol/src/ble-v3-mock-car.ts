/**
 * 三代蓝牙数字钥匙（V3）阶段 1A 的唯一新测试接缝：内存假车 `MockV3Car`。
 *
 * 实现 `V3Peripheral`：接收客户端写出的 V3 信封，同步（微任务级）把回包推给
 * `onData` 订阅者。假车用注入的测试 token（合成低熵常量）、车端随机数 R1 与
 * 响应脚本模拟正常/异常车端行为，并独立解密/校验客户端帧：
 * - Auth0：拆 `TLV(0xa0)` 明文前缀，用 authKey 解 AES-256-CBC，取 `0x7f50` 内
 *   `TLV(3)` 的 R0（LE32），回 Auth0 响应（`0x7f51{1:r01, 2:r1}` 加密）；
 * - Auth1：用 sessionKey 做 min-len XOR 解 `0x7f52`，校验 `TLV(1)=R12` 与
 *   `TLV(2)=token.message`，回 `0x10 status`（可选 `0x11 errorCode`）；
 * - RKE：payload = `xor_min(plain, sessionKey) ‖ HMAC-SHA256(hmacKey, plain)`，
 *   校验 HMAC 与 `0x7f62{0x0a ctrlId, 0xb0 action}`，回 `0x7f6f{0x0a,0x10,0x11?,0x12?}`。
 *
 * 隐私边界：`trace` 只记录帧类型/长度/CRC 状态/控制 id/动作/状态/错误码与固定
 * 短原因标签，不含任何密钥材料或报文字节；`toJSON`/`toString`/`util.inspect`
 * 只暴露长度与计数。内部材料全部放在 `#private` 字段。
 */
import { concat } from './bytes.ts';
import {
  crc16CcittKermit,
  decodeTlv,
  encodeTlv,
  packV3Message,
  unpackV3Message,
  xorMin,
} from './ble-v3-codec.ts';
import { defaultV3Crypto } from './ble-v3-crypto.ts';
import { V3AuthToken } from './ble-v3-token.ts';
import {
  V3_AES_IV,
  V3MessageType,
  V3RkeType,
} from './ble-v3-types.ts';
import type { V3Crypto, V3Peripheral } from './ble-v3-types.ts';

const HMAC_SIZE = 32;
const RKE_CONTROL_TAG = V3RkeType.RKE_CONTROL;
const AUTH0_RESPONSE_TAG = 0x7f51;
const RKE_RESPONSE_TAG = 0x7f6f;
const AUTH0_FACTOR_TAG = 0x7f50;
const AUTH1_FACTOR_TAG = 0x7f52;

/** 假车 trace 的固定原因标签（不含材料）。 */
export type MockV3CarReason =
  | 'crc_mismatch'
  | 'malformed'
  | 'decrypt_failed'
  | 'key_id_mismatch'
  | 'not_authenticated'
  | 'r12_mismatch'
  | 'message_mismatch'
  | 'hmac_mismatch'
  | 'unexpected_rke_type'
  | 'unsupported_type'
  | 'no_reply';

export type MockV3CarTraceKind =
  | 'frame.rx'
  | 'frame.reject'
  | 'auth0.accept'
  | 'auth0.reject'
  | 'auth0.reply'
  | 'auth1.accept'
  | 'auth1.reject'
  | 'auth1.reply'
  | 'rke.accept'
  | 'rke.reject'
  | 'rke.reply';

/** 一条假车 trace：只含类型/长度/状态等非材料字段。 */
export interface MockV3CarTraceEntry {
  readonly kind: MockV3CarTraceKind;
  readonly type?: number;
  readonly len?: number;
  readonly crcOk?: boolean;
  readonly controlId?: number;
  readonly action?: number;
  readonly status?: number;
  readonly errorCode?: number;
  readonly reason?: MockV3CarReason;
  readonly count?: number;
}

/**
 * 响应脚本：所有字段可选，未指定即按正常车端行为。
 * 脚本可在两次请求之间通过 `car.script = ...` 替换。
 */
export interface MockV3CarScript {
  /** Auth0 响应里的 r01（默认 R0+1）。 */
  r01?: number;
  /** Auth0 响应里的 R1（默认构造参数 r1）。 */
  r1?: number;
  /** Auth0 响应用错误密钥加密（模拟客户端 authKey 不匹配）。 */
  auth0WrongKey?: boolean;
  /** Auth0 响应坏 CRC。 */
  auth0BadCrc?: boolean;
  /** Auth0 不回复（超时）。 */
  auth0NoReply?: boolean;
  /** 客户端 Auth0 解密失败时：不回复（默认）或回一个用假车密钥加密的响应。 */
  onAuth0DecryptFailure?: 'no_reply' | 'wrong_key_reply';

  /** Auth1 响应 status（默认 0=SUCCESS）。 */
  auth1Status?: number;
  /** Auth1 响应 errorCode（TLV 0x11，仅 status=AUTH_FAILED 时默认带出）。 */
  auth1ErrorCode?: number;
  auth1WrongKey?: boolean;
  auth1BadCrc?: boolean;
  auth1NoReply?: boolean;
  /** 是否校验客户端 Auth1 的 R12（默认 true）。 */
  auth1VerifyR12?: boolean;

  /** RKE 回执 status（默认 0=SUCCESS）。 */
  rkeStatus?: number;
  rkeErrorCode?: number;
  rkeErrorReason?: Uint8Array;
  /** 回执 ctrlId 的偏移（默认 0；1 表示回错 ctrlId）。 */
  rkeControlIdOffset?: number;
  /** 直接指定回执 ctrlId（优先于 offset）。 */
  rkeControlId?: number;
  rkeWrongKey?: boolean;
  rkeBadCrc?: boolean;
  rkeNoReply?: boolean;
  /** 正常回执重复发送次数（默认 1）。 */
  rkeReplies?: number;
  /** 在正常回执前先发一条 ctrlId 不匹配的乱序回执。 */
  rkeOutOfOrder?: boolean;
}

export interface MockV3CarOptions {
  /** 测试 token（合成低熵常量）；也接受原始字节或 hex 串。 */
  token: V3AuthToken | Uint8Array | string;
  /** 车端随机数 R1（uint32）。 */
  r1: number;
  /** 可选密码学替身；默认 defaultV3Crypto。 */
  crypto?: V3Crypto;
  /** 可选响应脚本。 */
  script?: MockV3CarScript;
}

function tlv(tag: number, value: Uint8Array): Uint8Array {
  const out = encodeTlv(tag, value);
  if (out === null) throw new Error('tlv encode failed');
  return out;
}

function le32(value: number): Uint8Array {
  const out = new Uint8Array(4);
  new DataView(out.buffer).setUint32(0, value >>> 0, true);
  return out;
}

function readLe32(bytes: Uint8Array): number {
  let v = 0;
  for (let i = 3; i >= 0; i--) v = v * 256 + (i < bytes.length ? bytes[i] : 0);
  return v >>> 0;
}

/** 解出一串 TLV 的 `{tag, value}` 列表。 */
function tlvList(buf: Uint8Array): Array<{ tag: number; value: Uint8Array }> | null {
  const out: Array<{ tag: number; value: Uint8Array }> = [];
  let offset = 0;
  while (offset < buf.length) {
    const decoded = decodeTlv(buf.subarray(offset));
    if (decoded === null || decoded.totalSize <= 0) return null;
    out.push({ tag: decoded.tag, value: decoded.value });
    offset += decoded.totalSize;
  }
  return out;
}

function constantTimeEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}

/** 复制一份字节并翻转首字节，得到确定性的「错误密钥」（不引入新密钥常量）。 */
function corruptKey(key: Uint8Array): Uint8Array {
  const wrong = key.slice();
  if (wrong.length > 0) wrong[0] ^= 0xff;
  return wrong;
}

function corruptCrc(frame: Uint8Array): Uint8Array {
  const out = frame.slice();
  out[out.length - 1] ^= 0xff;
  return out;
}

/**
 * 内存假车。所有状态放在 `#private` 字段；对外的 trace/脚本/序列化均不含密钥材料。
 */
export class MockV3Car implements V3Peripheral {
  readonly #token: V3AuthToken;
  readonly #r1: number;
  readonly #crypto: V3Crypto;
  readonly #subscribers = new Set<(data: Uint8Array) => void>();
  readonly #trace: MockV3CarTraceEntry[] = [];
  #script: MockV3CarScript;
  #sessionKey?: Uint8Array;
  #hmacKey?: Uint8Array;
  #r12 = 0;
  #authenticated = false;
  #closed = false;

  constructor(options: MockV3CarOptions) {
    const token = options.token;
    this.#token =
      token instanceof V3AuthToken
        ? token
        : typeof token === 'string'
          ? V3AuthToken.fromHex(token)
          : V3AuthToken.fromBytes(token);
    this.#r1 = options.r1 >>> 0;
    this.#crypto = options.crypto ?? defaultV3Crypto;
    this.#script = options.script ? { ...options.script } : {};
  }

  get script(): MockV3CarScript {
    return { ...this.#script };
  }

  set script(next: MockV3CarScript) {
    this.#script = { ...next };
  }

  /** 追加/覆盖脚本字段。 */
  setScript(patch: Partial<MockV3CarScript>): void {
    this.#script = { ...this.#script, ...patch };
  }

  /** trace 只读快照（无材料）。 */
  get trace(): readonly MockV3CarTraceEntry[] {
    return this.#trace.slice();
  }

  clearTrace(): void {
    this.#trace.length = 0;
  }

  /** 当前订阅者数量（测试用于断言会话已解绑回调）。 */
  get subscriberCount(): number {
    return this.#subscribers.size;
  }

  get authenticated(): boolean {
    return this.#authenticated;
  }

  get closed(): boolean {
    return this.#closed;
  }

  onData(callback: (data: Uint8Array) => void): () => void {
    if (this.#closed) return () => {};
    this.#subscribers.add(callback);
    return () => {
      this.#subscribers.delete(callback);
    };
  }

  async write(data: Uint8Array): Promise<void> {
    // 断连后假车不再处理任何帧（与真实外设已解绑的行为一致）。
    if (this.#closed) return;
    const frame = unpackV3Message(data);
    if (frame === null || frame.total !== data.length) {
      this.#record({ kind: 'frame.reject', len: data.length, reason: 'malformed' });
      return;
    }
    const crcOk = crc16CcittKermit(frame.payload) === frame.crc16;
    this.#record({ kind: 'frame.rx', type: frame.type, len: frame.len, crcOk });
    if (!crcOk) {
      this.#record({ kind: 'frame.reject', type: frame.type, len: frame.len, crcOk: false, reason: 'crc_mismatch' });
      return;
    }
    if (frame.type === V3MessageType.AUTH0) this.#handleAuth0(frame.payload);
    else if (frame.type === V3MessageType.AUTH1) this.#handleAuth1(frame.payload);
    else if (frame.type === V3MessageType.RKE) this.#handleRke(frame.payload);
    else this.#record({ kind: 'frame.reject', type: frame.type, len: frame.len, reason: 'unsupported_type' });
  }

  /** 测试注入任意原始帧（乱序/重复/坏帧）。 */
  pushRaw(data: Uint8Array): void {
    const copy = data.slice();
    for (const cb of this.#subscribers) cb(copy);
  }

  /** 模拟断连：解绑所有订阅者并清零会话密钥。 */
  disconnect(): void {
    this.#closed = true;
    this.#subscribers.clear();
    this.#wipeSessionKeys();
  }

  /** 清零假车侧的会话密钥材料（幂等）。 */
  wipe(): void {
    this.#wipeSessionKeys();
    this.#token.wipe();
  }

  #wipeSessionKeys(): void {
    this.#sessionKey?.fill(0);
    this.#hmacKey?.fill(0);
    this.#sessionKey = undefined;
    this.#hmacKey = undefined;
    this.#authenticated = false;
  }

  #record(entry: MockV3CarTraceEntry): void {
    this.#trace.push(Object.freeze(entry));
  }

  #emit(data: Uint8Array): void {
    for (const cb of this.#subscribers) cb(data.slice());
  }

  // ── Auth0 ──────────────────────────────────────────────────────────────

  #handleAuth0(payload: Uint8Array): void {
    const script = this.#script;
    const authKey = this.#token.authKey;
    const keyId = this.#token.keyId;
    try {
      const prefix = decodeTlv(payload);
      if (prefix === null || prefix.tag !== 0xa0) {
        this.#auth0Reject('malformed', payload.length);
        return;
      }
      const cipher = payload.subarray(prefix.totalSize);
      if (cipher.length === 0 || cipher.length % 16 !== 0) {
        this.#auth0Reject('malformed', payload.length);
        return;
      }
      let plain: Uint8Array;
      try {
        plain = this.#crypto.aesCbcDecryptPkcs5(cipher, authKey, V3_AES_IV);
      } catch {
        this.#auth0Reject('decrypt_failed', payload.length);
        if (script.onAuth0DecryptFailure === 'wrong_key_reply') {
          this.#emitAuth0Response(1, script.r1 ?? this.#r1, authKey, false, script.auth0BadCrc === true);
        }
        return;
      }
      const factors = tlvList(plain);
      if (factors === null) {
        this.#auth0Reject('malformed', payload.length);
        return;
      }
      const factor = factors.find((item) => item.tag === AUTH0_FACTOR_TAG);
      if (factor === undefined) {
        this.#auth0Reject('malformed', payload.length);
        return;
      }
      const inner = tlvList(factor.value);
      if (inner === null) {
        this.#auth0Reject('malformed', payload.length);
        return;
      }
      const dataTlv = inner.find((item) => item.tag === 2);
      const r0Tlv = inner.find((item) => item.tag === 3);
      if (r0Tlv === undefined || r0Tlv.value.length < 4) {
        this.#auth0Reject('malformed', payload.length);
        return;
      }
      if (dataTlv !== undefined && !constantTimeEqual(dataTlv.value, keyId)) {
        this.#auth0Reject('key_id_mismatch', payload.length);
        return;
      }
      const r0 = readLe32(r0Tlv.value);
      const r01 = (script.r01 ?? (r0 + 1)) >>> 0;
      const r1 = (script.r1 ?? this.#r1) >>> 0;
      this.#r12 = (r1 + 2) >>> 0;
      this.#sessionKey = this.#crypto.deriveSessionKey(authKey, keyId, r0, r1);
      this.#hmacKey = this.#crypto.deriveHmacKey(authKey, r01, this.#r12);
      this.#authenticated = false;
      this.#record({ kind: 'auth0.accept', type: V3MessageType.AUTH0, len: payload.length });

      if (script.auth0NoReply === true) {
        this.#record({ kind: 'auth0.reply', type: V3MessageType.AUTH0, len: 0, reason: 'no_reply' });
        return;
      }
      this.#emitAuth0Response(r01, r1, authKey, script.auth0WrongKey === true, script.auth0BadCrc === true);
    } finally {
      authKey.fill(0);
      keyId.fill(0);
    }
  }

  #auth0Reject(reason: MockV3CarReason, len: number): void {
    this.#record({ kind: 'auth0.reject', type: V3MessageType.AUTH0, len, reason });
  }

  #emitAuth0Response(
    r01: number,
    r1: number,
    authKey: Uint8Array,
    wrongKey: boolean,
    badCrc: boolean,
  ): void {
    const inner = concat(tlv(1, le32(r01)), tlv(2, le32(r1)));
    const plain = tlv(AUTH0_RESPONSE_TAG, inner);
    const key = wrongKey ? corruptKey(authKey) : authKey;
    let cipher: Uint8Array;
    try {
      cipher = this.#crypto.aesCbcEncryptPkcs5(plain, key, V3_AES_IV);
    } catch {
      this.#record({ kind: 'auth0.reply', type: V3MessageType.AUTH0, len: 0, reason: 'malformed' });
      return;
    } finally {
      if (wrongKey) key.fill(0);
    }
    let frame = packV3Message(V3MessageType.AUTH0, cipher);
    if (badCrc) frame = corruptCrc(frame);
    this.#record({
      kind: 'auth0.reply',
      type: V3MessageType.AUTH0,
      len: frame.length,
    });
    this.#emit(frame);
  }

  // ── Auth1 ──────────────────────────────────────────────────────────────

  #handleAuth1(payload: Uint8Array): void {
    const script = this.#script;
    const sessionKey = this.#sessionKey;
    if (sessionKey === undefined) {
      this.#record({ kind: 'auth1.reject', type: V3MessageType.AUTH1, len: payload.length, reason: 'not_authenticated' });
      return;
    }
    const plain = xorMin(payload, sessionKey);
    const factors = tlvList(plain);
    if (factors === null) {
      this.#record({ kind: 'auth1.reject', type: V3MessageType.AUTH1, len: payload.length, reason: 'malformed' });
      return;
    }
    const factor = factors.find((item) => item.tag === AUTH1_FACTOR_TAG);
    if (factor === undefined) {
      this.#record({ kind: 'auth1.reject', type: V3MessageType.AUTH1, len: payload.length, reason: 'malformed' });
      return;
    }
    const inner = tlvList(factor.value);
    if (inner === null) {
      this.#record({ kind: 'auth1.reject', type: V3MessageType.AUTH1, len: payload.length, reason: 'malformed' });
      return;
    }
    const valTlv = inner.find((item) => item.tag === 1);
    const dataTlv = inner.find((item) => item.tag === 2);
    if (valTlv === undefined || valTlv.value.length < 4 || dataTlv === undefined) {
      this.#record({ kind: 'auth1.reject', type: V3MessageType.AUTH1, len: payload.length, reason: 'malformed' });
      return;
    }
    const r12 = readLe32(valTlv.value);
    if (script.auth1VerifyR12 !== false && r12 !== this.#r12) {
      this.#record({ kind: 'auth1.reject', type: V3MessageType.AUTH1, len: payload.length, reason: 'r12_mismatch' });
      return;
    }
    const expectedMessage = this.#token.message;
    const messageOk = constantTimeEqual(dataTlv.value, expectedMessage);
    expectedMessage.fill(0);
    if (!messageOk) {
      this.#record({ kind: 'auth1.reject', type: V3MessageType.AUTH1, len: payload.length, reason: 'message_mismatch' });
      return;
    }
    const status = script.auth1Status ?? 0;
    const errorCode = script.auth1ErrorCode;
    this.#authenticated = status === 0;
    this.#record({
      kind: 'auth1.accept',
      type: V3MessageType.AUTH1,
      len: payload.length,
      status,
      ...(errorCode !== undefined ? { errorCode } : {}),
    });
    if (script.auth1NoReply === true) {
      this.#record({ kind: 'auth1.reply', type: V3MessageType.AUTH1, len: 0, reason: 'no_reply' });
      return;
    }
    const nested: Uint8Array[] = [tlv(0x10, Uint8Array.of(status & 0xff))];
    if (errorCode !== undefined) nested.push(tlv(0x11, Uint8Array.of(errorCode & 0xff)));
    const responsePlain = concat(...nested);
    const responseKey = script.auth1WrongKey === true ? corruptKey(sessionKey) : sessionKey;
    const body = xorMin(responsePlain, responseKey);
    if (responseKey !== sessionKey) responseKey.fill(0);
    let frame = packV3Message(V3MessageType.AUTH1, body);
    if (script.auth1BadCrc === true) frame = corruptCrc(frame);
    this.#record({
      kind: 'auth1.reply',
      type: V3MessageType.AUTH1,
      len: frame.length,
      status,
      ...(errorCode !== undefined ? { errorCode } : {}),
    });
    this.#emit(frame);
  }

  // ── RKE ────────────────────────────────────────────────────────────────

  #handleRke(payload: Uint8Array): void {
    const script = this.#script;
    const sessionKey = this.#sessionKey;
    const hmacKey = this.#hmacKey;
    // Auth1 未成功（含 AUTH_FAILED）时不得接受 RKE，即使会话密钥已派生。
    if (!this.#authenticated || sessionKey === undefined || hmacKey === undefined) {
      this.#record({ kind: 'rke.reject', type: V3MessageType.RKE, len: payload.length, reason: 'not_authenticated' });
      return;
    }
    if (payload.length <= HMAC_SIZE) {
      this.#record({ kind: 'rke.reject', type: V3MessageType.RKE, len: payload.length, reason: 'malformed' });
      return;
    }
    const xorPart = payload.subarray(0, payload.length - HMAC_SIZE);
    const mac = payload.subarray(payload.length - HMAC_SIZE);
    const plain = xorMin(xorPart, sessionKey);
    const expectedMac = this.#crypto.hmacSha256(hmacKey, plain);
    const macOk = constantTimeEqual(expectedMac, mac);
    expectedMac.fill(0);
    if (!macOk) {
      this.#record({ kind: 'rke.reject', type: V3MessageType.RKE, len: payload.length, reason: 'hmac_mismatch' });
      return;
    }
    const outer = tlvList(plain);
    if (outer === null || outer.length === 0) {
      this.#record({ kind: 'rke.reject', type: V3MessageType.RKE, len: payload.length, reason: 'malformed' });
      return;
    }
    const control = outer.find((item) => item.tag === RKE_CONTROL_TAG);
    if (control === undefined) {
      this.#record({ kind: 'rke.reject', type: V3MessageType.RKE, len: payload.length, reason: 'unexpected_rke_type' });
      return;
    }
    const inner = tlvList(control.value);
    if (inner === null) {
      this.#record({ kind: 'rke.reject', type: V3MessageType.RKE, len: payload.length, reason: 'malformed' });
      return;
    }
    const ctrlTlv = inner.find((item) => item.tag === 0x0a);
    const actionTlv = inner.find((item) => item.tag === 0xb0);
    if (ctrlTlv === undefined || ctrlTlv.value.length < 1 || actionTlv === undefined || actionTlv.value.length < 1) {
      this.#record({ kind: 'rke.reject', type: V3MessageType.RKE, len: payload.length, reason: 'malformed' });
      return;
    }
    const controlId = ctrlTlv.value[0];
    const action = actionTlv.value[0];
    this.#record({
      kind: 'rke.accept',
      type: V3MessageType.RKE,
      len: payload.length,
      controlId,
      action,
    });
    if (script.rkeNoReply === true) {
      this.#record({ kind: 'rke.reply', type: V3MessageType.RKE, len: 0, reason: 'no_reply' });
      return;
    }
    const status = script.rkeStatus ?? 0;
    const errorCode = script.rkeErrorCode;
    const errorReason = script.rkeErrorReason;
    if (script.rkeOutOfOrder === true) {
      const wrongId = (controlId + 1) & 0xff;
      const rogue = this.#buildRkeResponse(wrongId, status, errorCode, errorReason, sessionKey, false);
      this.#record({ kind: 'rke.reply', type: V3MessageType.RKE, len: rogue.length, controlId: wrongId, status });
      this.#emit(rogue);
    }
    const replyControlId =
      script.rkeControlId !== undefined
        ? script.rkeControlId & 0xff
        : (controlId + (script.rkeControlIdOffset ?? 0)) & 0xff;
    const replies = Math.max(1, script.rkeReplies ?? 1);
    for (let i = 0; i < replies; i++) {
      const frame = this.#buildRkeResponse(
        replyControlId,
        status,
        errorCode,
        errorReason,
        sessionKey,
        script.rkeWrongKey === true,
      );
      const finalFrame = script.rkeBadCrc === true ? corruptCrc(frame) : frame;
      this.#record({
        kind: 'rke.reply',
        type: V3MessageType.RKE,
        len: finalFrame.length,
        controlId: replyControlId,
        status,
        ...(errorCode !== undefined ? { errorCode } : {}),
        ...(replies > 1 ? { count: i + 1 } : {}),
      });
      this.#emit(finalFrame);
    }
  }

  #buildRkeResponse(
    controlId: number,
    status: number,
    errorCode: number | undefined,
    errorReason: Uint8Array | undefined,
    sessionKey: Uint8Array,
    wrongKey: boolean,
  ): Uint8Array {
    const nested: Uint8Array[] = [
      tlv(0x0a, Uint8Array.of(controlId & 0xff)),
      tlv(0x10, Uint8Array.of(status & 0xff)),
    ];
    if (errorCode !== undefined) nested.push(tlv(0x11, Uint8Array.of(errorCode & 0xff)));
    if (errorReason !== undefined) nested.push(tlv(0x12, errorReason));
    const plain = tlv(RKE_RESPONSE_TAG, concat(...nested));
    const key = wrongKey ? corruptKey(sessionKey) : sessionKey;
    const body = xorMin(plain, key);
    if (wrongKey) key.fill(0);
    return packV3Message(V3MessageType.RKE, body);
  }

  // ── 隐私边界：序列化只暴露长度/计数 ─────────────────────────────────────

  toJSON(): Record<string, unknown> {
    return {
      token: this.#token.lengths,
      authenticated: this.#authenticated,
      closed: this.#closed,
      subscribers: this.#subscribers.size,
      traceEntries: this.#trace.length,
    };
  }

  toString(): string {
    return `MockV3Car(authenticated=${this.#authenticated}, closed=${this.#closed}, subscribers=${this.#subscribers.size}, trace=${this.#trace.length}, token=${this.#token.describe()})`;
  }

  [Symbol.for('nodejs.util.inspect.custom')](): string {
    return this.toString();
  }
}
