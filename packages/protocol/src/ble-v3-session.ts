/**
 * 三代蓝牙数字钥匙（V3）会话状态机：Auth0 → Auth1 → RKE。
 *
 * 依赖全部注入：外设（`V3Peripheral`）、随机数（`V3Random`）、超时调度
 * （`TimeoutScheduler`）、可选密码学实现（默认 `defaultV3Crypto`）与可选安全日志
 * （默认 no-op，注入后统一经 `createV3SafeLogger` 白名单清洗）。协议层不自带
 * 时钟、随机源与 IO。
 *
 * 流程（w1 §1.3 / §1.4，w2 §4）：
 * 1. `authenticate` 生成 R0（或接受注入值），构造并发送 Auth0（type=1，AES-256-CBC）；
 * 2. 解析 Auth0 响应（`0x7f51{1:r01, 2:r1}`），校验 `r01 === (R0+1)>>>0`（否则
 *    `RANDOM_ERROR`）；派生 sessionKey（HKDF）与 hmacKey（AES-CBC），`R12 = R1+2`；
 * 3. 构造并发送 Auth1（type=2，`0x7f52` XOR sessionKey），status=SUCCESS → ready；
 * 4. `sendCarControl` 分配 ctrlId（从 0 起 `(ctrlId+1)%128`），构造 RKE（type=3，
 *    authFlag=1：XOR sessionKey + HMAC-SHA256(hmacKey, plain)），等待 ctrlId 匹配的回执；
 * 5. `close` 与失败终态（`failed`）共用 `#cleanupResources()`：取消计时/解绑回调/
 *    拒绝全部 pending，并对内部密钥缓冲 `fill(0)` 清零、置空引用。
 *
 * 隐私边界：材料只在 `#private` 字段里；`V3SessionError` 只带错误码/阶段/枚举，
 * `message`/`stack`/`toJSON`/`toString`/`util.inspect` 均不含任何材料。
 */
import { decodeTlv, unpackV3Message, xorMin } from './ble-v3-codec.ts';
import { crc16CcittKermit } from './ble-v3-codec.ts';
import { defaultV3Crypto } from './ble-v3-crypto.ts';
import { createV3SafeLogger, describeFrame } from './ble-v3-log.ts';
import {
  buildAuth0Request,
  buildAuth1Request,
  parseAuth0Response,
  parseAuth1Response,
} from './ble-v3-auth.ts';
import { buildCarControlRequest, buildRkeRequest, parseRkeResponse } from './ble-v3-rke.ts';
import { V3AuthToken } from './ble-v3-token.ts';
import {
  RkeErrorCode,
  RkeStatus,
  V3MessageType,
  V3ProtocolError,
} from './ble-v3-types.ts';
import type {
  V3Crypto,
  V3ErrorCode,
  V3Frame,
  V3LogEvent,
  V3LogReason,
  V3Peripheral,
  V3Random,
  V3RkeResult,
  V3SafeLogger,
} from './ble-v3-types.ts';
import type { TimeoutScheduler } from './timers.ts';

/** 会话公开状态（含进行中的 RKE pending）。 */
export type V3SessionPhase =
  | 'idle'
  | 'auth0_sent'
  | 'auth1_sent'
  | 'ready'
  | 'rke_pending'
  | 'failed'
  | 'closed';

/** 失败发生阶段。 */
export type V3SessionStage = 'session' | 'auth0' | 'auth1' | 'rke';

/** 会话错误码：协议错误码 + 会话层补充的 `not_ready` / `io_error`。 */
export type V3SessionErrorCode = V3ErrorCode | 'not_ready' | 'io_error';

export interface V3SessionErrorInit {
  /** 车端错误码（如 RkeErrorCode）。 */
  errorCode?: number;
  /** 车端状态码（如 RkeStatus）。 */
  status?: number;
}

/**
 * 会话层错误：只携带固定错误码、阶段与枚举值。
 * message/stack/JSON/字符串化都不含输入字节或密钥材料。
 */
export class V3SessionError extends Error {
  readonly code: V3SessionErrorCode;
  readonly stage: V3SessionStage;
  readonly errorCode?: number;
  readonly status?: number;

  constructor(code: V3SessionErrorCode, stage: V3SessionStage, init?: V3SessionErrorInit) {
    super(code);
    this.name = 'V3SessionError';
    this.code = code;
    this.stage = stage;
    if (init?.errorCode !== undefined) this.errorCode = init.errorCode;
    if (init?.status !== undefined) this.status = init.status;
  }

  toJSON(): Record<string, unknown> {
    return {
      name: this.name,
      code: this.code,
      stage: this.stage,
      ...(this.errorCode !== undefined ? { errorCode: this.errorCode } : {}),
      ...(this.status !== undefined ? { status: this.status } : {}),
    };
  }

  override toString(): string {
    const parts = [`code=${this.code}`, `stage=${this.stage}`];
    if (this.errorCode !== undefined) parts.push(`errorCode=${this.errorCode}`);
    if (this.status !== undefined) parts.push(`status=${this.status}`);
    return `V3SessionError(${parts.join(', ')})`;
  }
}

export interface V3SessionOptions {
  peripheral: V3Peripheral;
  random: V3Random;
  scheduler: TimeoutScheduler;
  crypto?: V3Crypto;
  logger?: V3SafeLogger;
  /** 单次请求（Auth0/Auth1/RKE 回执）超时毫秒数，默认 5000。 */
  timeoutMs?: number;
}

/** Auth0 请求里由调用方给出的业务参数（缺省用合成默认值）。 */
export interface V3SessionAuth0Options {
  /** TLV(0x7f50)/TLV(1) LE64（官方 uid）。 */
  m?: bigint | number;
  /** TLV(0x7f50)/TLV(4) LE64（官方 timestamp）。 */
  m2?: bigint | number;
  flags?: number;
  pollingData?: Uint8Array;
  arg2?: Uint8Array;
  arg4?: Uint8Array;
  h?: number;
  /** 外层明文 TLV(0xa0) 的值，默认 token.indicator。 */
  a0Data?: Uint8Array;
  /** TLV(0x7f50)/TLV(2) 的 data，默认 token.keyId。 */
  data?: Uint8Array;
}

export interface V3AuthenticateOptions {
  /** 服务端 token（`V3AuthToken` 或原始字节 / hex 串）。 */
  token: V3AuthToken | Uint8Array | string;
  auth0?: V3SessionAuth0Options;
  /** 可选覆盖 R0；默认 `random.nextUint32()`。 */
  r0?: number;
}

export interface V3RawRkeOptions {
  rkeType: number;
  subType: number;
  data: Uint8Array;
  /** 默认 1（加密 + HMAC）。 */
  authFlag?: number;
  /** 等待回执匹配的 ctrlId；默认取 subType。 */
  controlId?: number;
  /** 默认 true：等待回执；false 仅写出。 */
  expectResponse?: boolean;
}

interface AuthPending {
  readonly stage: 'auth0' | 'auth1';
  readonly expectedType: number;
  readonly resolve: (frame: V3Frame) => void;
  readonly reject: (error: V3SessionError) => void;
  cancel: () => void;
}

interface RkePending {
  readonly controlId: number;
  readonly resolve: (result: V3RkeResult) => void;
  readonly reject: (error: V3SessionError) => void;
  cancel: () => void;
}

function readLe32(bytes: Uint8Array): number {
  return (
    (bytes[0] | (bytes[1] << 8) | (bytes[2] << 16) | (bytes[3] << 24)) >>> 0
  );
}

function payloadLength(frame: Uint8Array): number {
  return describeFrame(frame)?.len ?? 0;
}

function reasonFor(error: V3SessionError): V3LogReason {
  switch (error.code) {
    case 'timeout':
      return 'timeout';
    case 'auth_failed':
      return 'auth_failed';
    case 'not_authenticated':
      return 'not_authenticated';
    case 'not_ready':
      return 'not_ready';
    case 'closed':
      return 'closed';
    case 'unsupported':
      return 'unsupported';
    case 'control_id_mismatch':
      return 'control_id_mismatch';
    case 'io_error':
      return 'io_error';
    default:
      return 'malformed';
  }
}

function wrapError(error: unknown, stage: V3SessionStage): V3SessionError {
  if (error instanceof V3SessionError) return error;
  if (error instanceof V3ProtocolError) return new V3SessionError(error.code, stage);
  return new V3SessionError('invalid_argument', stage);
}

/** 可注入依赖的 V3 会话状态机。 */
export class V3Session {
  readonly #peripheral: V3Peripheral;
  readonly #random: V3Random;
  readonly #scheduler: TimeoutScheduler;
  readonly #crypto: V3Crypto;
  readonly #logger: V3SafeLogger;
  readonly #timeoutMs: number;
  readonly #pendingRke = new Map<number, RkePending>();

  #state: V3SessionPhase = 'idle';
  #unsubscribe?: () => void;
  #authPending?: AuthPending;
  #nextControlId = 0;

  // 运行时材料：只在 #private 字段里，close()/失败终态由 #cleanupResources() 全部 fill(0)。
  #authKey?: Uint8Array;
  #keyId?: Uint8Array;
  #indicator?: Uint8Array;
  #message?: Uint8Array;
  #sessionKey?: Uint8Array;
  #hmacKey?: Uint8Array;

  constructor(options: V3SessionOptions) {
    this.#peripheral = options.peripheral;
    this.#random = options.random;
    this.#scheduler = options.scheduler;
    this.#crypto = options.crypto ?? defaultV3Crypto;
    this.#logger = createV3SafeLogger(options.logger);
    const timeoutMs = options.timeoutMs ?? 5000;
    this.#timeoutMs = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : 5000;
    this.#unsubscribe = this.#peripheral.onData((data) => this.#onData(data));
  }

  get state(): V3SessionPhase {
    return this.#state;
  }

  /** 下一次车控将使用的 ctrlId（从 0 起，模 128 回绕）。 */
  get nextControlId(): number {
    return this.#nextControlId;
  }

  /** 当前挂起中的 RKE 回执数量。 */
  get pendingRkeCount(): number {
    return this.#pendingRke.size;
  }

  async authenticate(options: V3AuthenticateOptions): Promise<void> {
    if (this.#state === 'closed') throw new V3SessionError('closed', 'session');
    if (this.#state !== 'idle') throw new V3SessionError('not_ready', 'session');

    let stage: V3SessionStage = 'auth0';
    try {
      let tokenObj: V3AuthToken;
      let ownsToken = false;
      try {
        if (options.token instanceof V3AuthToken) {
          tokenObj = options.token;
        } else if (typeof options.token === 'string') {
          tokenObj = V3AuthToken.fromHex(options.token);
          ownsToken = true;
        } else {
          tokenObj = V3AuthToken.fromBytes(options.token);
          ownsToken = true;
        }
      } catch (error) {
        throw wrapError(error, 'auth0');
      }
      if (tokenObj.message.length === 0) {
        if (ownsToken) tokenObj.wipe();
        throw new V3SessionError('token_invalid', 'auth0');
      }
      this.#authKey = tokenObj.authKey;
      this.#keyId = tokenObj.keyId;
      this.#indicator = tokenObj.indicator;
      this.#message = tokenObj.message;
      if (ownsToken) tokenObj.wipe();

      const r0 = (options.r0 ?? this.#random.nextUint32()) >>> 0;
      const auth0 = options.auth0 ?? {};
      let frame: Uint8Array;
      try {
        frame = buildAuth0Request({
          m: auth0.m ?? 0n,
          data: auth0.data ?? this.#keyId,
          subType: r0,
          m2: auth0.m2 ?? 0n,
          flags: auth0.flags ?? 0,
          pollingData: auth0.pollingData ?? new Uint8Array(0),
          arg2: auth0.arg2 ?? Uint8Array.of(0),
          arg4: auth0.arg4 ?? Uint8Array.of(0),
          h: auth0.h ?? 0,
          a0Data: auth0.a0Data ?? this.#indicator,
          authKey: this.#authKey,
          crypto: this.#crypto,
        });
      } catch (error) {
        throw wrapError(error, 'auth0');
      }

      this.#state = 'auth0_sent';
      this.#log({ event: 'auth0.send', messageType: V3MessageType.AUTH0, length: payloadLength(frame) });
      const auth0Frame = await this.#exchange('auth0', frame);
      // 微任务恢复先复核状态：wait 期间被 close() 时不得继续推进状态机。
      this.#assertOpen('auth0');
      this.#log({ event: 'auth0.recv', messageType: V3MessageType.AUTH0, length: auth0Frame.len });

      let r01: number;
      let r1: number;
      try {
        const parsed = parseAuth0Response(auth0Frame.payload, {
          authKey: this.#authKey,
          crypto: this.#crypto,
        });
        if (parsed.r01.length < 4 || parsed.r1.length < 4) {
          throw new V3SessionError('tlv_invalid', 'auth0');
        }
        r01 = readLe32(parsed.r01);
        r1 = readLe32(parsed.r1);
      } catch (error) {
        throw wrapError(error, 'auth0');
      }
      if (r01 !== ((r0 + 1) >>> 0)) {
        throw new V3SessionError('auth_failed', 'auth0', {
          errorCode: RkeErrorCode.RANDOM_ERROR,
        });
      }

      stage = 'auth1';
      const r12 = (r1 + 2) >>> 0;
      let sessionKey: Uint8Array;
      let hmacKey: Uint8Array;
      try {
        sessionKey = this.#crypto.deriveSessionKey(this.#authKey, this.#keyId, r0, r1);
        hmacKey = this.#crypto.deriveHmacKey(this.#authKey, r01, r12);
      } catch (error) {
        throw wrapError(error, 'auth1');
      }
      this.#sessionKey?.fill(0);
      this.#hmacKey?.fill(0);
      this.#sessionKey = sessionKey;
      this.#hmacKey = hmacKey;

      let auth1: Uint8Array;
      try {
        auth1 = buildAuth1Request({ r12, safeToken: this.#message, sessionKey });
      } catch (error) {
        throw wrapError(error, 'auth1');
      }
      this.#state = 'auth1_sent';
      this.#log({ event: 'auth1.send', messageType: V3MessageType.AUTH1, length: payloadLength(auth1) });
      const auth1Frame = await this.#exchange('auth1', auth1);
      // 同上：close() 已解绑回调并清零密钥，禁止用局部 sessionKey 把 closed 复活成 ready。
      this.#assertOpen('auth1');
      this.#log({ event: 'auth1.recv', messageType: V3MessageType.AUTH1, length: auth1Frame.len });

      let auth1Resp: { status: number; errorCode?: number };
      try {
        auth1Resp = parseAuth1Response(auth1Frame.payload, { sessionKey });
      } catch (error) {
        throw wrapError(error, 'auth1');
      }
      if (auth1Resp.status !== RkeStatus.SUCCESS) {
        throw new V3SessionError('auth_failed', 'auth1', {
          status: auth1Resp.status,
          ...(auth1Resp.errorCode !== undefined ? { errorCode: auth1Resp.errorCode } : {}),
        });
      }

      this.#state = 'ready';
      this.#log({ event: 'session.ready' });
    } catch (error) {
      const sessionError = wrapError(error, stage);
      if (this.state !== 'closed') {
        this.#state = 'failed';
        this.#cleanupResources();
        this.#log({
          event: 'session.error',
          reason: reasonFor(sessionError),
          ...(sessionError.errorCode !== undefined ? { errorCode: sessionError.errorCode } : {}),
          ...(sessionError.status !== undefined ? { status: sessionError.status } : {}),
        });
      }
      throw sessionError;
    }
  }

  /** 下发车控动作（仅 ready/rke_pending 状态可调）；返回匹配 ctrlId 的回执。 */
  async sendCarControl(action: number): Promise<V3RkeResult> {
    if (this.#state === 'closed') throw new V3SessionError('closed', 'rke');
    if (this.#state !== 'ready' && this.#state !== 'rke_pending') {
      throw new V3SessionError('not_authenticated', 'rke');
    }
    if (!Number.isInteger(action) || action < 0 || action > 0xff) {
      throw new V3SessionError('invalid_argument', 'rke');
    }
    const sessionKey = this.#sessionKey;
    const hmacKey = this.#hmacKey;
    if (sessionKey === undefined || hmacKey === undefined) {
      throw new V3SessionError('not_authenticated', 'rke');
    }
    const controlId = this.#nextControlId;
    // 同 ctrlId 已有挂起请求时拒绝新请求，不推进 ctrlId、不覆盖旧 pending。
    if (this.#pendingRke.has(controlId)) {
      throw new V3SessionError('not_ready', 'rke');
    }
    this.#nextControlId = (this.#nextControlId + 1) % 128;
    let frame: Uint8Array;
    try {
      frame = buildCarControlRequest({ action, controlId, sessionKey, hmacKey, crypto: this.#crypto });
    } catch (error) {
      throw wrapError(error, 'rke');
    }
    this.#log({
      event: 'rke.send',
      messageType: V3MessageType.RKE,
      length: payloadLength(frame),
      controlId,
    });
    this.#state = 'rke_pending';
    return this.#sendRkeFrame(frame, controlId);
  }

  /**
   * 发送任意 RKE 请求（QueryState / NotifyState / NotifyPollingFuncState 等），
   * authFlag 默认 1（XOR + HMAC）；默认等待 ctrlId（默认 subType）匹配的回执。
   */
  async sendRawRke(options: V3RawRkeOptions): Promise<V3RkeResult | null> {
    if (this.#state === 'closed') throw new V3SessionError('closed', 'rke');
    if (this.#state !== 'ready' && this.#state !== 'rke_pending') {
      throw new V3SessionError('not_authenticated', 'rke');
    }
    const sessionKey = this.#sessionKey;
    const hmacKey = this.#hmacKey;
    if (sessionKey === undefined || hmacKey === undefined) {
      throw new V3SessionError('not_authenticated', 'rke');
    }
    let frame: Uint8Array;
    try {
      frame = buildRkeRequest({
        rkeType: options.rkeType,
        subType: options.subType,
        data: options.data,
        authFlag: options.authFlag ?? 1,
        sessionKey,
        hmacKey,
        crypto: this.#crypto,
      });
    } catch (error) {
      throw wrapError(error, 'rke');
    }
    const controlId = (options.controlId ?? options.subType) & 0xff;
    if (options.expectResponse !== false && this.#pendingRke.has(controlId)) {
      throw new V3SessionError('invalid_argument', 'rke');
    }
    this.#log({
      event: 'rke.send',
      messageType: V3MessageType.RKE,
      length: payloadLength(frame),
      controlId,
    });
    if (options.expectResponse === false) {
      try {
        await this.#peripheral.write(frame);
      } catch {
        throw new V3SessionError('io_error', 'rke');
      }
      return null;
    }
    this.#state = 'rke_pending';
    return this.#sendRkeFrame(frame, controlId);
  }

  /**
   * 关闭会话（幂等）：解绑外设回调、取消计时并拒绝所有 pending、对内部密钥
   * 缓冲 `fill(0)` 零填充并清空引用。
   */
  close(): void {
    if (this.#state === 'closed') return;
    this.#state = 'closed';
    this.#cleanupResources();
    this.#log({ event: 'session.close', reason: 'closed' });
  }

  // ── 内部实现 ───────────────────────────────────────────────────────────

  /** 已关闭会话是终态：等待回包后恢复执行时先复核，不得用局部变量绕过。 */
  #assertOpen(stage: V3SessionStage): void {
    if (this.state === 'closed') throw new V3SessionError('closed', stage);
  }

  /**
   * 释放全部运行态资源（可重复调用）：解绑外设回调、取消计时并拒绝所有 pending、
   * 对内部密钥缓冲 `fill(0)` 零填充并置空引用。
   */
  #cleanupResources(): void {
    const unsubscribe = this.#unsubscribe;
    this.#unsubscribe = undefined;
    if (unsubscribe !== undefined) unsubscribe();

    const authPending = this.#authPending;
    this.#authPending = undefined;
    if (authPending !== undefined) {
      authPending.cancel();
      authPending.reject(new V3SessionError('closed', authPending.stage));
    }
    for (const pending of this.#pendingRke.values()) {
      pending.cancel();
      pending.reject(new V3SessionError('closed', 'rke'));
    }
    this.#pendingRke.clear();

    this.#authKey?.fill(0);
    this.#keyId?.fill(0);
    this.#indicator?.fill(0);
    this.#message?.fill(0);
    this.#sessionKey?.fill(0);
    this.#hmacKey?.fill(0);
    this.#authKey = undefined;
    this.#keyId = undefined;
    this.#indicator = undefined;
    this.#message = undefined;
    this.#sessionKey = undefined;
    this.#hmacKey = undefined;
  }

  #log(event: V3LogEvent): void {
    this.#logger.log(event);
  }

  #syncRkeState(): void {
    if (this.#state === 'rke_pending' && this.#pendingRke.size === 0) {
      this.#state = 'ready';
    }
  }

  #exchange(stage: 'auth0' | 'auth1', frame: Uint8Array): Promise<V3Frame> {
    const expectedType = stage === 'auth0' ? V3MessageType.AUTH0 : V3MessageType.AUTH1;
    return new Promise<V3Frame>((resolve, reject) => {
      const pending: AuthPending = { stage, expectedType, resolve, reject, cancel: () => {} };
      pending.cancel = this.#scheduler.schedule(this.#timeoutMs, () => {
        if (this.#authPending !== pending) return;
        this.#authPending = undefined;
        this.#log({ event: 'session.timeout', reason: 'timeout', messageType: expectedType });
        reject(new V3SessionError('timeout', stage));
      });
      this.#authPending = pending;
      let write: Promise<void>;
      try {
        write = this.#peripheral.write(frame);
      } catch {
        write = Promise.reject(new Error('write failed'));
      }
      Promise.resolve(write).catch(() => {
        if (this.#authPending !== pending) return;
        this.#authPending = undefined;
        pending.cancel();
        reject(new V3SessionError('io_error', stage));
      });
    });
  }

  #sendRkeFrame(frame: Uint8Array, controlId: number): Promise<V3RkeResult> {
    // 防御性复核：同 ctrlId 已存在挂起请求时拒绝，避免覆盖后旧 Promise 永不 settle。
    if (this.#pendingRke.has(controlId)) {
      return Promise.reject(new V3SessionError('invalid_argument', 'rke'));
    }
    return new Promise<V3RkeResult>((resolve, reject) => {
      const pending: RkePending = { controlId, resolve, reject, cancel: () => {} };
      pending.cancel = this.#scheduler.schedule(this.#timeoutMs, () => {
        if (this.#pendingRke.get(controlId) !== pending) return;
        this.#pendingRke.delete(controlId);
        this.#log({
          event: 'session.timeout',
          reason: 'timeout',
          messageType: V3MessageType.RKE,
          controlId,
        });
        this.#syncRkeState();
        reject(new V3SessionError('timeout', 'rke'));
      });
      this.#pendingRke.set(controlId, pending);
      let write: Promise<void>;
      try {
        write = this.#peripheral.write(frame);
      } catch {
        write = Promise.reject(new Error('write failed'));
      }
      Promise.resolve(write).catch(() => {
        if (this.#pendingRke.get(controlId) !== pending) return;
        this.#pendingRke.delete(controlId);
        pending.cancel();
        this.#syncRkeState();
        reject(new V3SessionError('io_error', 'rke'));
      });
    });
  }

  #onData(data: Uint8Array): void {
    if (this.#state === 'closed') return;
    const frame = unpackV3Message(data);
    if (frame === null || frame.total !== data.length) {
      this.#log({ event: 'frame.reject', length: data.length, reason: 'malformed' });
      return;
    }
    const crcOk = crc16CcittKermit(frame.payload) === frame.crc16;
    if (!crcOk) {
      this.#log({
        event: 'frame.reject',
        messageType: frame.type,
        length: frame.len,
        reason: 'crc_mismatch',
      });
      return;
    }
    const authPending = this.#authPending;
    if (authPending !== undefined) {
      if (frame.type !== authPending.expectedType) {
        this.#log({
          event: 'frame.reject',
          messageType: frame.type,
          length: frame.len,
          reason: 'unexpected_frame',
        });
        return;
      }
      this.#authPending = undefined;
      authPending.cancel();
      authPending.resolve(frame);
      return;
    }
    if (frame.type !== V3MessageType.RKE) {
      this.#log({
        event: 'frame.reject',
        messageType: frame.type,
        length: frame.len,
        reason: 'unexpected_frame',
      });
      return;
    }
    const sessionKey = this.#sessionKey;
    if (sessionKey === undefined) {
      this.#log({ event: 'frame.reject', messageType: frame.type, length: frame.len, reason: 'malformed' });
      return;
    }
    let result: V3RkeResult;
    try {
      result = this.#parseRkePayload(frame.payload, sessionKey);
    } catch {
      this.#log({ event: 'frame.reject', messageType: frame.type, length: frame.len, reason: 'malformed' });
      return;
    }
    const pending = this.#pendingRke.get(result.controlId);
    if (pending === undefined) {
      this.#log({
        event: 'frame.reject',
        messageType: frame.type,
        length: frame.len,
        controlId: result.controlId,
        reason: 'control_id_mismatch',
      });
      return;
    }
    this.#pendingRke.delete(result.controlId);
    pending.cancel();
    this.#log({
      event: 'rke.recv',
      messageType: frame.type,
      length: frame.len,
      controlId: result.controlId,
      status: result.status,
      ...(result.errorCode !== undefined ? { errorCode: result.errorCode } : {}),
    });
    this.#syncRkeState();
    pending.resolve(result);
  }

  /**
   * 解析 RKE 响应 payload：先 `xorMin(sessionKey)`，再按线上格式解 0x7f6f 容器
   * （内层 0x0a/0x10/0x11/0x12）交给 W2 `parseRkeResponse`；同时兼容顶层直接给出
   * 这些 TLV 的响应。
   */
  #parseRkePayload(payload: Uint8Array, sessionKey: Uint8Array): V3RkeResult {
    const plain = xorMin(payload, sessionKey);
    const outer = decodeTlv(plain);
    if (outer !== null && outer.tag === 0x7f6f) {
      return parseRkeResponse(outer.value, { sessionKey, authFlag: 0 });
    }
    return parseRkeResponse(plain, { sessionKey, authFlag: 0 });
  }

  // ── 隐私边界：序列化只暴露长度/状态 ─────────────────────────────────────

  toJSON(): Record<string, unknown> {
    return {
      state: this.#state,
      nextControlId: this.#nextControlId,
      pendingRke: this.#pendingRke.size,
      timeoutMs: this.#timeoutMs,
      keys: {
        authKey: this.#authKey?.length ?? 0,
        keyId: this.#keyId?.length ?? 0,
        indicator: this.#indicator?.length ?? 0,
        message: this.#message?.length ?? 0,
        sessionKey: this.#sessionKey?.length ?? 0,
        hmacKey: this.#hmacKey?.length ?? 0,
      },
    };
  }

  toString(): string {
    return `V3Session(state=${this.#state}, nextControlId=${this.#nextControlId}, pendingRke=${this.#pendingRke.size})`;
  }

  [Symbol.for('nodejs.util.inspect.custom')](): string {
    return this.toString();
  }
}
