/**
 * V3 安全日志：只接受固定白名单的结构化事件（`V3LogEvent`）。
 *
 * 设计约束：
 * - 不提供任意字符串/对象透传：`log()` 只接受白名单事件，运行时再按字段白名单
 *   逐项校验并重建对象，任何额外键（例如被误塞进来的报文/密钥）都会被丢弃；
 * - 只记类型/长度/状态/枚举原因，永不输出 authKey/sessionKey/hmacKey/authData/
 *   message/indicator、明文或密文字节；
 * - 默认 no-op（不保留事件），可注入 sink（函数或 `{ log }` 对象）供测试捕获。
 */
import { crc16CcittKermit, unpackV3Message } from './ble-v3-codec.ts';
import type {
  V3Frame,
  V3LogEvent,
  V3LogEventKind,
  V3LogReason,
  V3SafeLogger,
} from './ble-v3-types.ts';

/** 允许的事件名（与 V3LogEventKind 同步的白名单）。 */
export const V3_LOG_EVENT_KINDS: readonly V3LogEventKind[] = [
  'session.open',
  'session.ready',
  'session.close',
  'session.timeout',
  'session.error',
  'auth0.send',
  'auth0.recv',
  'auth1.send',
  'auth1.recv',
  'rke.send',
  'rke.recv',
  'notify.send',
  'frame.reject',
];

/** 允许的原因短标签（与 V3LogReason 同步的白名单）。 */
export const V3_LOG_REASONS: readonly V3LogReason[] = [
  'timeout',
  'crc_mismatch',
  'malformed',
  'unexpected_frame',
  'control_id_mismatch',
  'auth_failed',
  'not_authenticated',
  'not_ready',
  'closed',
  'unsupported',
  'io_error',
];

/** 事件对象允许出现的全部键（顺序固定，便于测试核对）。 */
export const V3_LOG_EVENT_FIELDS: readonly string[] = [
  'event',
  'messageType',
  'length',
  'controlId',
  'status',
  'errorCode',
  'reason',
];

/** 帧摘要：只含类型、payload 长度与 CRC 校验结果，不含 payload 字节。 */
export interface V3FrameDescription {
  readonly type: number;
  readonly len: number;
  readonly crcOk: boolean;
}

/**
 * 描述一帧 V3 信封（原始字节或已解出的 `V3Frame`）。
 *
 * 只返回 `{ type, len, crcOk }`；无法解出信封时返回 null，绝不回显字节内容。
 */
export function describeFrame(input: Uint8Array | V3Frame): V3FrameDescription | null {
  if (input instanceof Uint8Array) {
    const frame = unpackV3Message(input);
    if (frame === null) return null;
    return describeFrame(frame);
  }
  const { type, len, payload, crc16 } = input;
  return { type, len, crcOk: crc16CcittKermit(payload) === crc16 };
}

function isEventKind(value: unknown): value is V3LogEventKind {
  return typeof value === 'string' && (V3_LOG_EVENT_KINDS as readonly string[]).includes(value);
}

function isReason(value: unknown): value is V3LogReason {
  return typeof value === 'string' && (V3_LOG_REASONS as readonly string[]).includes(value);
}

function isByte(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= 0xff;
}

function isCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

/**
 * 运行时清洗事件：只复制白名单键，逐项校验类型与取值范围。
 * 事件名非法或入参不是对象时返回 null（调用方直接丢弃）。
 */
export function sanitizeV3LogEvent(input: unknown): V3LogEvent | null {
  if (input === null || typeof input !== 'object') return null;
  const src = input as Record<string, unknown>;
  if (!isEventKind(src.event)) return null;
  const clean: {
    event: V3LogEventKind;
    messageType?: number;
    length?: number;
    controlId?: number;
    status?: number;
    errorCode?: number;
    reason?: V3LogReason;
  } = { event: src.event };
  if (isByte(src.messageType)) clean.messageType = src.messageType;
  if (isCount(src.length)) clean.length = src.length;
  if (isByte(src.controlId)) clean.controlId = src.controlId;
  if (isByte(src.status)) clean.status = src.status;
  if (isByte(src.errorCode)) clean.errorCode = src.errorCode;
  if (isReason(src.reason)) clean.reason = src.reason;
  return Object.freeze(clean);
}

/** 日志接收端：函数或带 `log(event)` 的对象。 */
export type V3LogSink = ((event: V3LogEvent) => void) | V3SafeLogger;

const NOOP_LOGGER: V3SafeLogger = Object.freeze({ log(): void {} });

/**
 * 创建安全日志器。未传 sink 时返回默认 no-op 实现。
 * 注入 sink 后，`log()` 只把清洗过的白名单事件交给 sink。
 */
export function createV3SafeLogger(sink?: V3LogSink | null): V3SafeLogger {
  if (sink === null || sink === undefined) return NOOP_LOGGER;
  let emit: (event: V3LogEvent) => void;
  if (typeof sink === 'function') {
    emit = sink;
  } else if (typeof sink.log === 'function') {
    emit = (event) => sink.log(event);
  } else {
    return NOOP_LOGGER;
  }
  return {
    log(event: V3LogEvent): void {
      const clean = sanitizeV3LogEvent(event);
      if (clean === null) return;
      emit(clean);
    },
  };
}
