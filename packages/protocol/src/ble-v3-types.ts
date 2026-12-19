/**
 * XPeng 三代蓝牙数字钥匙（V3）阶段 1A 共享契约。
 *
 * 只含常量、码表与注入接口，不含随机数、时钟与 IO 实现：
 * - W2（auth / rke / parser）从这里取信封类型、RKE 码表与密码学注入接口；
 * - W3（log / session / mock-car）从这里取随机数、时钟、外设、日志与状态类型。
 *
 * 码表来源：w1 静态取证报告 §2.1 / §2.2（官方 Java 枚举字节码原样转录）；
 * 协议常量来源：w2 native 规格 §2.6 / §3。
 */
import { fromHex } from './bytes.ts';

/** Auth0 请求/响应与 hmacKey 派生共用的固定 AES IV（16 字节协议常量）。 */
export const V3_AES_IV: Uint8Array = fromHex('ccf3e8342bd6071fde7270dfa0876bb8');

/** AES-256 密钥长度（32 字节）。 */
export const V3_AES_KEY_SIZE = 32;
/** AES 分组长度（16 字节）。 */
export const V3_AES_BLOCK_SIZE = 16;
/** sessionKey 的 HKDF-SHA256 输出长度（256 字节）。 */
export const V3_HKDF_SHA256_SIZE = 256;

/** 应急/救援路径魔数 "yjys"（isRescueBleKeyV3Message 前 4 字节 79 6a 79 73）。 */
export const V3_RESCUE_MAGIC: Uint8Array = fromHex('796a7973');

/**
 * V3 信封 type 字节（BLEKeyV3Message +0x00）。
 *
 * native `isEffectiveBLEKeyV3MessageData` 允许 1..5；type=5 在解密路径（flag=1）
 * 会落到 native 未初始化的堆缓冲缺陷（w2 规格 §5.2），TS 侧必须显式拒绝。
 */
export const V3MessageType = {
  AUTH0: 1,
  AUTH1: 2,
  RKE: 3,
  NOTIFY: 4,
  /** 仅出现在有效性判定范围（1..5）内，无请求构造器，解密路径是 native 缺陷。 */
  RESERVED: 5,
} as const;
export type V3MessageType = (typeof V3MessageType)[keyof typeof V3MessageType];

/** 官方 RkeAction 枚举的 type 字段恒为 0xB0（Java byte -80）。 */
export const RKE_ACTION_TYPE = 0xb0;

/**
 * RkeAction.action 码表（w1 §2.1，按官方枚举字节码原样转录）。
 *
 * 官方怪点（不得"修正"）：
 * - CAR_CTRL_WHISTLE 与 CAR_CTRL_OPEN_LEFT_SLID_DOOR 同为 39；
 * - LOGIN_AUTH_CODE / LOGIN_SET_UID / REQUEST_POLLING_STATUS 的 action 为 0xB0
 *   （Java byte -80），与 type 默认值相同；
 * - RKE_UNDEFINED_CMD 为 0；官方 findByAction 找不到时会把 action 改成未知值。
 */
export const RkeAction = {
  CAR_CTRL_UNLOCK: 1,
  CAR_CTRL_LOCK: 2,
  CAR_CTRL_ENTER_BLE_PARK: 3,
  CAR_CTRL_UNLOCK_TRUNK: 4,
  CAR_CTRL_UNLOCK_SLOW_CHARGING: 5,
  CAR_CTRL_LOCK_SLOW_CHARGING: 6,
  CAR_CTRL_LOCK_NOT_POWER_OFF: 7,
  CAR_CTRL_UNLOCK_QUICK_CHARGING: 8,
  CAR_CTRL_LOCK_QUICK_CHARGING: 9,
  CAR_CTRL_OPEN_WINDOW: 12,
  CAR_CTRL_CLOSE_WINDOW: 13,
  CAR_CTRL_CLOSE_TRUNK: 14,
  CAR_CTRL_FLASH_LIGHT: 38,
  CAR_CTRL_WHISTLE: 39,
  CAR_CTRL_OPEN_LEFT_SLID_DOOR: 39,
  CAR_CTRL_CLOSE_LEFT_SLID_DOOR: 56,
  CAR_CTRL_OPEN_RIGHT_SLID_DOOR: 57,
  CAR_CTRL_CLOSE_RIGHT_SLID_DOOR: 58,
  CAR_CTRL_REQ_AUTO_PARK: 68,
  CAR_CTRL_REQ_SUPER_LOCK_UNLOCK: 81,
  CAR_CTRL_REQ_SUPER_LOCK_LOCK: 82,
  CAR_CTRL_REQ_OPEN_LEFT_FRONT_ELECTRIC_DOOR: 83,
  CAR_CTRL_REQ_CLOSE_LEFT_FRONT_ELECTRIC_DOOR: 84,
  CAR_CTRL_REQ_OPEN_LEFT_REAR_ELECTRIC_DOOR: 85,
  CAR_CTRL_REQ_CLOSE_LEFT_REAR_ELECTRIC_DOOR: 86,
  CAR_CTRL_REQ_OPEN_RIGHT_FRONT_ELECTRIC_DOOR: 87,
  CAR_CTRL_REQ_CLOSE_RIGHT_FRONT_ELECTRIC_DOOR: 88,
  CAR_CTRL_REQ_OPEN_RIGHT_REAR_ELECTRIC_DOOR: 89,
  CAR_CTRL_REQ_CLOSE_RIGHT_REAR_ELECTRIC_DOOR: 90,
  QUERY_COMMON: 1,
  QUERY_CHARGING: 2,
  QUERY_PARK: 4,
  QUERY_NUM: 8,
  QUERY_RSSI: 16,
  /** 官方表达式 (3|4|8|16) = 31，含 bit0/1。 */
  QUERY_ALL: 31,
  SUBSCRIBE_COMMON: 1,
  SUBSCRIBE_CHARGING: 2,
  SUBSCRIBE_PARK: 4,
  SUBSCRIBE_NUM: 8,
  SUBSCRIBE_RSSI: 16,
  /** 官方表达式 3|4 = 7。 */
  SUBSCRIBE_PART: 7,
  /** 以下三个官方 action 为 0xB0（Java byte -80）。 */
  LOGIN_AUTH_CODE: 0xb0,
  LOGIN_SET_UID: 0xb0,
  REQUEST_POLLING_STATUS: 0xb0,
  RKE_UNDEFINED_CMD: 0,
} as const;
export type RkeAction = (typeof RkeAction)[keyof typeof RkeAction];

/** 车端响应 status 码表（w1 §2.2，对应官方 Status 枚举）。 */
export const RkeStatus = {
  SUCCESS: 0,
  UNKNOWN: 1,
  AUTH_FAILED: 2,
  NO_CTRL_PERMISSION: 3,
  TIMEOUT: 4,
  NOT_SUPPORTED_MESSAGE: 5,
  NOT_SUPPORTED_COMMAND: 6,
  DATA_ERROR: 7,
  CRC_ERROR: 8,
  VEHICLE_CONDITION_ERROR: 32,
  CTRL_TIME_OUT: 33,
} as const;
export type RkeStatus = (typeof RkeStatus)[keyof typeof RkeStatus];

/** Auth0/Auth1 失败原因码表（w1 §2.2，对应官方 ErrorCode 枚举）。 */
export const RkeErrorCode = {
  UNKNOWN_ERROR: 0,
  RANDOM_ERROR: 1,
  SECPACK_ERROR: 2,
  KEYID_ERROR: 3,
  UID_ERROR: 4,
  TIMESTAMP_ERROR: 5,
  VINMD5_ERROR: 6,
  COUNTER_ERROR: 7,
} as const;
export type RkeErrorCode = (typeof RkeErrorCode)[keyof typeof RkeErrorCode];

/**
 * RKE 请求内层 TLV tag（V3RkeType）。
 *
 * native 固定四个：QueryState 0x7f60、NotifyState 0x7f61、RkeControl 0x7f62、
 * NotifyPollingFuncState 0x7f65。官方 Java RkeRequest 的 secondRkeTag 常量还
 * 给出 99/100（0x7f63/0x7f64），native 无对应请求构造器，保留以便上层识别。
 */
export const V3RkeType = {
  QUERY_STATE: 0x7f60,
  NOTIFY_STATE: 0x7f61,
  /** 官方 SECOND_RKE_REQUEST_TAG = 98（默认值）。 */
  RKE_CONTROL: 0x7f62,
  /** 官方 SECOND_AUTH_TAG = 99，native 无对应 creator。 */
  SECOND_AUTH: 0x7f63,
  /** 官方 SECOND_UID_TAG = 100，native 无对应 creator。 */
  SECOND_UID: 0x7f64,
  /** 官方 SECOND_POLLING_STATUS = 101。 */
  NOTIFY_POLLING_FUNC_STATE: 0x7f65,
} as const;
export type V3RkeType = (typeof V3RkeType)[keyof typeof V3RkeType];

/** 已解出的 V3 信封（线上布局 [type u8][len u8][payload][crc16 LE]）。 */
export interface V3Frame {
  /** 信封 type 字节（见 V3MessageType）。 */
  type: number;
  /** payload 字节数（等于 payload.length）。 */
  len: number;
  payload: Uint8Array;
  /** 信封尾部 CRC16（小端读出的数值，应等于 crc16CcittKermit(payload)）。 */
  crc16: number;
  /** 整帧字节数 = len + 4。 */
  total: number;
}

/**
 * V3 密码学注入接口。
 *
 * 默认实现见 ble-v3-crypto.ts 的 defaultV3Crypto；W2/W3 可注入替身。
 * 语义对齐 w1 Java 字节码证据：标准 AES/CBC/PKCS5Padding、HMAC-SHA256、
 * RFC 5869 HKDF-SHA256。
 */
export interface V3Crypto {
  /** AES-256-CBC + PKCS#5/PKCS#7 padding（对应 Java AlgorithmUtils.encryptCbc）。 */
  aesCbcEncryptPkcs5(plain: Uint8Array, key: Uint8Array, iv: Uint8Array): Uint8Array;
  /** AES-256-CBC + PKCS#5/PKCS#7 去填充（对应 Java AlgorithmUtils.decryptCbc）。 */
  aesCbcDecryptPkcs5(cipher: Uint8Array, key: Uint8Array, iv: Uint8Array): Uint8Array;
  /** 标准 HMAC-SHA256(key, msg)。 */
  hmacSha256(key: Uint8Array, msg: Uint8Array): Uint8Array;
  /** 标准 HKDF-SHA256(ikm, salt, info, length)。 */
  hkdfSha256(
    ikm: Uint8Array,
    salt: Uint8Array,
    info: Uint8Array,
    length: number,
  ): Uint8Array;
  /** sessionKey = HKDF-SHA256(ikm=authKey, salt=keyId, info=LE32(r0)||LE32(r1), 256)。 */
  deriveSessionKey(
    authKey: Uint8Array,
    keyId: Uint8Array,
    r0: number,
    r1: number,
  ): Uint8Array;
  /** hmacKey = AES-256-CBC-PKCS5(LE32(r01)||LE32(r12), key=authKey, IV=V3_AES_IV)，16 字节。 */
  deriveHmacKey(authKey: Uint8Array, r01: number, r12: number): Uint8Array;
}

/** 随机数注入接口（协议层不自带随机源）。 */
export interface V3Random {
  /** 生成一个随机 uint32（Auth0 的 R0 等按 LE32 写入）。 */
  nextUint32(): number;
}

/** 时钟与超时调度注入接口（协议层不自带时钟/定时器）。 */
export interface V3Clock {
  /** 单调毫秒时间戳。 */
  now(): number;
  /** 延迟 delayMs 毫秒后执行 run；返回幂等的取消函数。 */
  schedule(delayMs: number, run: () => void): () => void;
}

/** 车端外设最小接缝：MockV3Car 与真实 BLE 适配层都实现它。 */
export interface V3Peripheral {
  /** 写入一帧原始 V3 字节（信封或 TBox 外层帧）。 */
  write(data: Uint8Array): Promise<void>;
  /** 订阅车端回包；返回取消订阅函数。 */
  onData(callback: (data: Uint8Array) => void): () => void;
}

/** 结构化日志事件名（白名单）。 */
export type V3LogEventKind =
  | 'session.open'
  | 'session.ready'
  | 'session.close'
  | 'session.timeout'
  | 'session.error'
  | 'auth0.send'
  | 'auth0.recv'
  | 'auth1.send'
  | 'auth1.recv'
  | 'rke.send'
  | 'rke.recv'
  | 'notify.send'
  | 'frame.reject';

/** 日志允许出现的失败/关闭原因短标签（固定枚举，不含任何材料）。 */
export type V3LogReason =
  | 'timeout'
  | 'crc_mismatch'
  | 'malformed'
  | 'unexpected_frame'
  | 'control_id_mismatch'
  | 'auth_failed'
  | 'not_authenticated'
  | 'not_ready'
  | 'closed'
  | 'unsupported'
  | 'io_error';

/**
 * 安全日志事件：只允许固定白名单字段（数字或固定枚举字符串）。
 * 任何密钥材料、token、报文内容都不得进入此结构。
 */
export interface V3LogEvent {
  readonly event: V3LogEventKind;
  /** 信封 type（1..5）。 */
  readonly messageType?: number;
  /** payload 字节长度（只记长度）。 */
  readonly length?: number;
  /** RKE 控制 id（回显的 ctrlId，非密钥）。 */
  readonly controlId?: number;
  /** 车端状态码（RkeStatus）。 */
  readonly status?: number;
  /** 车端错误码（RkeErrorCode）。 */
  readonly errorCode?: number;
  /** 失败/关闭原因短标签。 */
  readonly reason?: V3LogReason;
}

/** 安全日志接口：只接受白名单结构化事件。 */
export interface V3SafeLogger {
  log(event: V3LogEvent): void;
}

/** RKE 响应解析结果（w1 §2.2 RkeResponse TLV 0x0a/0x10/0x11/0x12）。 */
export interface V3RkeResult {
  /** 回显的请求 ctrlId（TLV 0x0a）。 */
  controlId: number;
  /** 车端状态（TLV 0x10，见 RkeStatus）。 */
  status: number;
  /** 车端错误码（TLV 0x11，见 RkeErrorCode）；响应无该 TLV 时缺省。 */
  errorCode?: number;
  /** 错误原因原始字节（TLV 0x12）；响应无该 TLV 时缺省。 */
  errorReason?: Uint8Array;
}

export type V3ErrorCode =
  | 'invalid_argument'
  | 'frame_invalid'
  | 'tlv_invalid'
  | 'token_invalid'
  | 'crypto_failed'
  | 'auth_failed'
  | 'not_authenticated'
  | 'control_id_mismatch'
  | 'timeout'
  | 'unsupported'
  | 'closed';

/** V3 协议层错误；message 只放固定短句，绝不拼接密钥或报文材料。 */
export class V3ProtocolError extends Error {
  readonly code: V3ErrorCode;

  constructor(code: V3ErrorCode, message?: string) {
    super(message ?? code);
    this.name = 'V3ProtocolError';
    this.code = code;
  }
}
