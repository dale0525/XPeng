/**
 * 三代蓝牙数字钥匙（V3）传输层与只读材料服务的接口契约（纯类型，零依赖）。
 *
 * 本文件只声明「WP-B 实现、WP-C/其它模块调用」的接口面：
 * - `V3NativeTransport`：原生桥接适配器（复用既有 UUID 无关 GATT 栈，收发 hex 帧）；
 * - `V3MaterialService`：云端只读材料服务（只读探测 keyId + 拉一次性凭证）。
 *
 * 红线：材料服务**只声明只读方法**，绝不声明任何创建/删除/分享/激活/应急钥匙的写接口。
 * 三代 GATT 拓扑（Service/Write/Notify UUID、CCCD 类型）未经实车确认，一律按
 * 「自发现 + 记录 + 断开回退」兜底，不得假定与二代一致。
 */

/** 原生传输适配器建连参数。 */
export interface V3ConnectOptions {
  /** 目标车端外设地址（来自 getBleInfo.macAddress，冒号分隔）。 */
  mac: string;
  /** 可选预设特征 UUID；缺省由原生按自发现拓扑兜底（三代 UUID 未实车确认）。 */
  serviceUuid?: string;
  writeUuid?: string;
  notifyUuid?: string;
  writeHandle?: number;
  notifyHandle?: number;
  /** 建连 + 服务发现 + MTU/CCCD 订阅的总超时（ms）。 */
  timeoutMs?: number;
}

/** 单条 GATT 特征拓扑（与原生 dumpServices 字段对齐）。 */
export interface GattCharTopology {
  uuid: string;
  handle?: number;
  /** 属性名列表（如 READ / WRITE / WRITE_NO_RESPONSE / NOTIFY / INDICATE）。 */
  properties: string[];
}

/** 单个 GATT 服务拓扑。 */
export interface GattServiceTopology {
  /** 服务 UUID（对应原生 dumpServices 的 `service` 字段）。 */
  service: string;
  characteristics: GattCharTopology[];
}

/** 一次实车 GATT 发现的全量拓扑 + 协商参数。 */
export interface GattTopology {
  services: GattServiceTopology[];
  /** 协商后的实际 MTU（单帧 ATT 写上限 = negotiatedMtu - 3）。 */
  negotiatedMtu?: number;
  /** CCCD 订阅类型（如 indication / notification）。 */
  cccd?: string;
}

/**
 * 原生桥接适配器（供 WP-B 实现、WP-C/会话编排调用）。
 *
 * `write` / `onData` 走 hex 字符串（与原生桥的 `xpeng-ble-data` 事件一致）；
 * 协议层 `packV3Message` / `unpackV3Message` 的字节转换由适配器内部完成。
 */
export interface V3NativeTransport {
  connect(opts: V3ConnectOptions): Promise<void>;
  /** 写一帧十六进制报文（调用方保证单帧长度 ≤ negotiatedMtu - 3）。 */
  write(hex: string): Promise<void>;
  /** 订阅下行帧（hex）；返回取消订阅函数。 */
  onData(cb: (hex: string) => void): () => void;
  /** 枚举当前连接的 GATT 拓扑（用于自发现与 `[v3]` 证据）。 */
  dumpServices(): Promise<GattTopology>;
  /** 立即断开连接（失败/回退云端前必须调用，绝不死占车端连接槽）。 */
  disconnect(): Promise<void>;
}

/**
 * 云端只读探测单步结果。
 *
 * `keyId` / `macAddress` 仅驻内存供建连/取凭证使用，**绝不可**写入日志或体检报告。
 */
export interface V3KeyInfoProbeResult {
  ok: boolean;
  status: 'ok' | 'error' | 'blocked' | 'absent';
  /** 业务/HTTP 状态码。 */
  code?: string | number;
  /** 命中的 keyId（仅内存使用）。 */
  keyId?: string;
  /** 只读探测到的 keyId 列表（仅内存使用）。 */
  keyIdList?: string[];
  /** 车端 BLE 地址（仅内存使用）。 */
  macAddress?: string;
  /** 响应字段形状摘要（只键名/类型，不含值）。 */
  shape?: string;
}

/** `getAuthData` 返回的单条一次性凭证（仅内存使用，绝不落盘/入日志）。 */
export interface V3AuthDataEntry {
  sortId: number;
  authData: string;
}

/** `getAuthData` 返回结果（仅内存使用，绝不落盘/入日志）。 */
export interface V3AuthDataResult {
  keyId: string;
  authDataList: V3AuthDataEntry[];
}

/**
 * 云端只读材料服务（供 WP-B 实现）。
 *
 * 只允许上述只读探测路径与 `getAuthData`；绝不声明任何写/删/创建/分享/激活/应急接口。
 */
export interface V3MaterialService {
  getKeyInfoList(): Promise<V3KeyInfoProbeResult>;
  getKeyInfo(keyId?: string): Promise<V3KeyInfoProbeResult>;
  keyListByProtocol(): Promise<V3KeyInfoProbeResult>;
  getAuthData(keyId: string, count: number): Promise<V3AuthDataResult>;
}
