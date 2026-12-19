/**
 * 「多车型适配实验室」体检快照/报告数据契约（纯类型，零依赖，可被 Node 单测直接 import）。
 *
 * 三段数据对应体检报告新增的三个段落：
 * - `RangingSummary` → `[ranging]`（WP-A 采集、WP-D 渲染）；
 * - `V3CloudKeySurvey` → `[cloud key]`（WP-B 产、WP-D 渲染）；
 * - `V3LinkSurvey` → `[v3]`（WP-B 产、WP-D 渲染）。
 *
 * 安全红线：三段都只允许脱敏/聚合后的数值与状态，**绝不含任何材料明文**
 * （authKey/sessionKey/hmacKey/keyId 原值/ authData/token/MAC/VIN/坐标/车牌等）；
 * `keyIdHash` 只放打码后的短哈希，`keyIdLen` 只放长度。
 */

/** 二代只测距采集摘要（`ble.ranging`）：纯聚合数值，不落 MAC/VIN/坐标。 */
export interface RangingSummary {
  /** 摘要生成时刻（ms）。 */
  at: number;
  /** 统计窗口（轮/秒，由采集侧定义，只记数值）。 */
  win: number;
  /** 有效样本数（非 null 的 RSSI 轮数）。 */
  n: number;
  /** 漏扫轮数（整轮无广播）。 */
  miss: number;
  /** 分桶直方图计数，桶界固定 `[-100,-90,-80,-75,-70,-60,-50,-40]`（8 桶）。 */
  hist: number[];
  /** 中位 RSSI（整数 dBm）。 */
  p50: number;
  /** 90 分位 RSSI（整数 dBm）。 */
  p90: number;
  /** 近 N 样本趋势：-1 走远 / 0 持平 / 1 走近。 */
  trend: -1 | 0 | 1;
  /** 达标近样本数。 */
  nearHits: number;
  /** 达标远样本数。 */
  farHits: number;
}

/** 三代云端只读凭证探测的单步状态（只记状态/码值/形状，绝无材料明文）。 */
export interface V3CloudKeyStep {
  /** 只读接口名（如 `getKeyInfoList` / `getKeyInfo` / `keyListByProtocol` / `getAuthData`）。 */
  api: string;
  /** `blocked` = 被服务端/IFAA 拦截；`absent` = 接口或字段不存在。 */
  status: 'ok' | 'error' | 'blocked' | 'absent';
  /** 业务/HTTP 状态码（脱敏后的码值）。 */
  code?: string | number;
  /** keyId 长度（不写原值）。 */
  keyIdLen?: number;
  /** keyId 打码短哈希（8 hex，不写原值）。 */
  keyIdHash?: string;
  /** 凭证条数（不写材料）。 */
  count?: number;
  /** 响应字段形状摘要（只键名/类型）。 */
  shape?: string;
}

/** 三代云端只读凭证探测结果（`[cloud key]`）：绝无材料明文。 */
export interface V3CloudKeySurvey {
  /** 探测时刻（ms）。 */
  at: number;
  steps: V3CloudKeyStep[];
  /** 是否命中 keyId。 */
  keyIdHit: boolean;
  /** 拉到的 authData 条数（不写材料）。 */
  authDataCount?: number;
}

/** 实车 GATT 拓扑里的单条特征（UUID + 属性名，不含任何密钥材料）。 */
export interface V3LinkServiceChar {
  uuid: string;
  props: string[];
}

/** 实车 GATT 拓扑里的单个服务。 */
export interface V3LinkService {
  uuid: string;
  chars: V3LinkServiceChar[];
}

/** 三代握手阶段记录（仅阶段名 + 状态/短原因，不含报文内容）。 */
export interface V3LinkPhase {
  stage: 'auth0' | 'auth1' | 'rke';
  status: string;
  code?: string | number;
}

/** 三代实车蓝牙链路摘要（`[v3]`）：拓扑 + 握手阶段 + 回退原因。 */
export interface V3LinkSurvey {
  /** 摘要生成时刻（ms）。 */
  at: number;
  /** 是否发现可用/目标 GATT 拓扑。 */
  found: boolean;
  /** 协商 MTU。 */
  mtu?: number;
  /** 单帧超过 `negotiatedMtu - 3` 时置 true（R7：绝不盲截断，记录后断开回退云端）。 */
  mtuTooSmall?: boolean;
  /** CCCD 订阅类型（如 indication/notification）。 */
  cccd?: string;
  services?: V3LinkService[];
  phases?: V3LinkPhase[];
  /** 回退云端的原因（固定短标签，不含材料）。 */
  fallbackReason?: string;
  elapsedMs?: number;
}

/** `recordRangingSummary` 的函数签名类型（供 store 桩与 WP-A/D 引用）。 */
export type RangingSummaryRecorder = (vin: string, summary: RangingSummary) => void;

/** `recordV3CloudKeySurvey` 的函数签名类型（供 store 桩与 WP-B/D 引用）。 */
export type V3CloudKeySurveyRecorder = (vin: string, survey: V3CloudKeySurvey) => void;

/** `recordV3LinkSurvey` 的函数签名类型（供 store 桩与 WP-B/D 引用）。 */
export type V3LinkSurveyRecorder = (vin: string, survey: V3LinkSurvey) => void;
