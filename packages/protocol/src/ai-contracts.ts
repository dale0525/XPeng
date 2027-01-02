/**
 * AI 车控助手共享契约（Issue #35，冻结供 Wave 2 的 Sub-2 引擎与 Sub-3 界面共享）。
 *
 * 本文件只放**纯类型与常量**，零运行时依赖、零 IO：既可被 `apps/mobile` 的 TS
 * 直接消费，也可被 Node 单测 `--experimental-strip-types` 直接 import。
 *
 * 冻结口径（双方不得各自漂移）：
 * - `ControlOrigin`：`human` 缺省直通，`agent` 走安全闸；
 * - `ActionRiskLevel`：`readonly` / `low` / `sensitive` / `forbidden` 四档；
 * - `ControlAuthContext`：`human` 无凭证直通；`agent` 携带一次性 `ConfirmationTicket`
 *   （仅敏感动作）与/或短期 BLE 写帧 `writeNonce`；
 * - `AiReasoningEffort`：6 档，缺省 `none`；
 * - `AiConfigSummary`：面向 UI 的摘要，**绝不含明文 apiKey**；
 * - `LlmVehicleSnapshot`：喂给大模型的纯白名单脱敏车况快照（不含任何可反查原文）。
 */

/** 控制来源：人（缺省，零行为回归）或 AI agent（强制安全闸）。 */
export type ControlOrigin = 'human' | 'agent';

/** 动作风险分级。未知命令一律 fail-closed 归入 `forbidden`。 */
export type ActionRiskLevel = 'readonly' | 'low' | 'sensitive' | 'forbidden';

/**
 * 一次性确认凭证：强绑定 `uid + vin + commandId + canonicalArgsHash`，60s TTL，
 * 单次消费即销毁（防重放）。由 `ai-control-gate.ts` 的 `issueConfirmationTicket` 签发。
 */
export interface ConfirmationTicket {
  ticketId: string;
  uid: string;
  vin: string;
  commandId: string;
  /** 规范化参数键序/值归一化后的短哈希（见 `canonicalArgsHash`）。 */
  argsHash: string;
  /** 签发时刻（ms）。 */
  issuedAt: number;
  /** 到期时刻（ms）＝ issuedAt + 60_000。 */
  expiresAt: number;
}

/** 人类发起的控制：零凭证、直通。 */
export interface HumanControlAuth {
  origin: 'human';
}

/** AI agent 发起的控制：敏感动作必须携带匹配的一次性凭证。 */
export interface AgentControlAuth {
  origin: 'agent';
  /** 敏感动作的一次性确认凭证；低风险/只读动作可为空。 */
  ticket?: ConfirmationTicket | null;
  /** BLE 写帧的一次性短期允许标记（由 `issueBleWriteNonce` 签发）；云端动作可空。 */
  writeNonce?: string | null;
  /** 发起者 UID（若提供，须与目标车 uid 一致）。 */
  uid?: string;
  /** 发起者 VIN（若提供，须与目标车 vin 一致）。 */
  vin?: string;
}

/** 控制鉴权上下文：`human` 直通，`agent` 走闸。缺省按 `human` 处理。 */
export type ControlAuthContext = HumanControlAuth | AgentControlAuth;

/** 缺省的人类控制上下文（零行为回归的单一常量）。 */
export const HUMAN_CONTROL_AUTH: HumanControlAuth = { origin: 'human' };

/**
 * 六档思考强度；顺序即 UI 展示顺序，缺省 `none`。
 *
 * 运行期常量数组 `AI_REASONING_EFFORTS` 与默认值定义在 `ai-config.ts`（避免两个模块
 * 同名导出经 `index.ts` 的 `export *` 冲突）。
 */
export type AiReasoningEffort = 'none' | 'low' | 'medium' | 'high' | 'xhigh' | 'max';

/** 服务商预设 id：DeepSeek / 通义千问 / 豆包 / 智谱 / OpenAI / 自定义。 */
export type AiProviderPresetId = 'deepseek' | 'qwen' | 'doubao' | 'zhipu' | 'openai' | 'custom';

/** 一家服务商的预设（全部默认 `https://` Base URL）。 */
export interface AiProviderPreset {
  id: AiProviderPresetId;
  /** 展示名。 */
  label: string;
  /** 默认 Base URL；自定义预设为空串（保存时由用户填写并校验）。 */
  baseUrl: string;
  /** 默认模型名。 */
  defaultModel: string;
  /** 支持的思考强度档位。 */
  reasoningEfforts: readonly AiReasoningEffort[];
  /** 默认思考强度。 */
  defaultReasoningEffort: AiReasoningEffort;
}

/** BYOK 服务商配置（含可选明文 apiKey，仅在保存瞬间经 Bridge 加密落盘，绝不回传 UI）。 */
export interface AiProviderConfig {
  providerId: AiProviderPresetId;
  baseUrl: string;
  model: string;
  reasoningEffort: AiReasoningEffort;
  /** 明文 API Key；仅保存时由 UI 提供一次，读取摘要时永远不含它。 */
  apiKey?: string;
}

/** 面向 UI 的配置摘要：**绝不含明文 apiKey**，最多给掩码。 */
export interface AiConfigSummary {
  configured: boolean;
  providerId: AiProviderPresetId | string;
  baseUrl: string;
  model: string;
  reasoningEffort: AiReasoningEffort;
  hasApiKey: boolean;
  /** 掩码后的 Key（如 `sk-****abcd`）；无 Key 时为空串。 */
  maskedKey: string;
}

/** 测试连接结果。 */
export interface AiTestResult {
  ok: boolean;
  latencyMs?: number;
  model?: string;
  errorCode?: AiErrorCode;
  message?: string;
}

/** 一期车控核心工具名。 */
export type AiCoreToolName =
  | 'get_vehicle_snapshot'
  | 'get_vehicle_capabilities'
  | 'control_vehicle'
  | 'request_confirmation'
  | 'report_unsupported';

/** 二期只读感知工具名（位置/天气受 `allowLocation` 门控，Wi-Fi 受 `allowWifi` 门控）。 */
export type AiContextToolName =
  | 'get_app_and_device_context'
  | 'get_location_context'
  | 'get_wifi_context'
  | 'get_weather_context';

/**
 * AI 可调用的工具名（引擎侧注册，`forbidden` 级永不注册）。
 *
 * 一期核心工具与二期只读感知工具名在上方显式穷举；末尾的 `string` 兜底是为兼容
 * Wave 1 禁碰的一期 UI 穷举映射 `Record<AiToolName, string>`（其键集还未含二期工具），
 * 并让引擎侧按字符串比较收窄到 `AiCoreToolName`。若写成 `(string & {})` 会同时破坏
 * 这两处既有编译（`Record` 要求补齐二期键、`===` 无法收窄）。
 */
export type AiToolName = AiCoreToolName | AiContextToolName | string;

/** 严格已知工具名联合（一期核心 + 二期只读感知），供 Wave 2 做穷举/校验时使用。 */
export type AiKnownToolName = AiCoreToolName | AiContextToolName;

/** 隐私开关设置：两个开关默认关闭，独立于 BYOK 密钥与连接参数校验。 */
export interface AiPrivacySettings {
  /** 是否允许扩展助手查询位置、人机距离、常用地点、中文地址与室外天气。 */
  allowLocation: boolean;
  /** 是否允许扩展助手查询当前 Wi-Fi 名称及例外规则命中态。 */
  allowWifi: boolean;
}

/** 隐私开关默认值：全部关闭（旧配置升级无损默认）。 */
export const DEFAULT_AI_PRIVACY_SETTINGS: AiPrivacySettings = {
  allowLocation: false,
  allowWifi: false,
};

/** 把任意来源（含旧版缺省/坏值）的隐私设置规范化为严格布尔，缺省一律 false。 */
export function normalizeAiPrivacySettings(raw: unknown): AiPrivacySettings {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ...DEFAULT_AI_PRIVACY_SETTINGS };
  }
  const record = raw as Record<string, unknown>;
  return {
    allowLocation: record.allowLocation === true,
    allowWifi: record.allowWifi === true,
  };
}

/** 经纬度坐标（`lat` 纬度 / `lon` 经度，十进制度）。 */
export interface GeoCoordinate {
  lat: number;
  lon: number;
}

/** 定位不可用原因（绝不通过弹权限框换取；如实回传原因）。 */
export type LocationUnavailableReason =
  | 'permission_denied'
  | 'location_disabled'
  | 'timeout'
  | 'unavailable';

/** 常用地点命中结果（坐标系与输入位置一致，由调用方先纠偏）。 */
export interface LocationPlaceMatch {
  /** 用户起的常用地点名称（属于隐私内容，仅授权工具结果内使用，绝不落日志）。 */
  name: string;
  distanceM: number;
  distanceKm: number;
}

/**
 * 位置查询工具的白名单结果（受 `allowLocation` 门控；开关关闭时执行层直接拦截）。
 * 车上报坐标为 GCJ-02，手机定位为 WGS-84，人车距离需先纠偏到同一坐标系再计算。
 */
export interface LocationContext {
  /** 车辆位置（GCJ-02）+ 航向角；无车定位为 null。 */
  vehicle:
    | (GeoCoordinate & {
        coordinateSystem: 'gcj02';
        headingDeg: number | null;
      })
    | null;
  /** 手机位置（原始 WGS-84）；缺权限/系统定位关闭/超时为 null。 */
  phone: (GeoCoordinate & { coordinateSystem: 'wgs84' }) | null;
  /** 手机定位不可用原因；可用时为 null。 */
  phoneUnavailableReason: LocationUnavailableReason | null;
  /** 纠偏后 Haversine 人车距离（米 / 公里）；任一位置缺失为 null。 */
  distanceM: number | null;
  distanceKm: number | null;
  /** 命中的常用地点（最近且在半径内）；未命中为 null。 */
  matchedPlace: LocationPlaceMatch | null;
  /** 逆地理中文地址；系统 Geocoder 失败/超时静默为 null。 */
  address: string | null;
}

/** Wi-Fi 上下文不可用原因。 */
export type WifiUnavailableReason =
  | 'permission_denied'
  | 'location_disabled'
  | 'wifi_disabled'
  | 'unavailable';

/**
 * Wi-Fi 查询工具的白名单结果（受 `allowWifi` 门控）。
 * SSID 属隐私原文，仅授权工具结果内使用，绝不写入日志或体检报告。
 */
export interface WifiContext {
  /** 当前连接 Wi-Fi 名称；不可读为 null。 */
  ssid: string | null;
  /** 是否命中靠近自动解闭锁的例外 Wi-Fi 名单。 */
  matchedExceptionWifi: boolean;
  /** 读不到 SSID 的具体原因；可用时为 null。 */
  unavailableReason: WifiUnavailableReason | null;
}

/** 室外天气工具不可用原因。 */
export type WeatherUnavailableReason =
  | 'privacy_disabled'
  | 'no_location'
  | 'timeout'
  | 'network'
  | 'invalid_response'
  | 'unavailable';

/**
 * 室外天气查询结果（受 `allowLocation` 门控，经公开免密钥天气服务查询）。
 * 坐标为公里级模糊（`toFixed(2)`），不携带任何小鹏鉴权信息或精确位置。
 */
export interface WeatherContext {
  temperatureC: number | null;
  apparentTemperatureC: number | null;
  /** WMO weather_code 原始数值。 */
  weatherCode: number | null;
  /** WMO 天气码映射后的中文天气现象（未知码有中文兜底）。 */
  weatherText: string | null;
  humidityPercent: number | null;
  precipitationProbabilityPercent: number | null;
  windSpeedKmh: number | null;
  /** 观测时间（ISO 字符串，若提供方回传）；缺失为 null。 */
  observedAt: string | null;
  /**
   * 实际外发的公里级模糊坐标：坐标系固定为 **WGS-84**，经纬度经 `toFixed(2)`
   * 舍入到两位小数（约 1 km 级）；未发起天气请求时为 null。
   */
  approximateLocation: GeoCoordinate | null;
  /** 数据来源（如 `open-meteo`）；失败可为 null。 */
  source: string | null;
  ok: boolean;
  unavailableReason: WeatherUnavailableReason | null;
}

/** 脱敏多车列表项（供手机与时间上下文使用；绝不包含完整 VIN/车牌）。 */
export interface AppAndDeviceVehicleSummary {
  modelName: string;
  typeCode: string;
  vinTail: string;
  current: boolean;
}

/**
 * 手机/App/设备/链路与多车上下文（常驻零敏感只读工具结果，不依赖任何隐私开关）。
 * 不包含任何坐标、SSID、地点名、完整 VIN、车牌或令牌原文。
 */
export interface AppAndDeviceContext {
  now: {
    /** 本地时间戳（ms）。 */
    timestampMs: number;
    /** 本地时间（HH:mm）。 */
    localTime: string;
    /** 本地日期（YYYY-MM-DD）。 */
    localDate: string;
    /** 本地星期（中文，如「星期一」）。 */
    weekday: string;
    /** 本地时区标识（如 `Asia/Shanghai`）。 */
    timezone: string;
  };
  network: {
    transport: 'wifi' | 'cellular' | 'none';
  };
  device: {
    /** 手机电量百分比 0-100；不可读为 null。 */
    batteryPercent: number | null;
    /** 是否正在充电；不可读为 null。 */
    charging: boolean | null;
    /** 系统蓝牙开关是否开启；不可读为 null。 */
    bluetoothEnabled: boolean | null;
  };
  app: {
    version: string;
    /** App 当前是否在前台。 */
    foreground: boolean;
    /** 是否已忽略电池优化；不可读为 null。 */
    ignoringBatteryOptimizations: boolean | null;
  };
  mqtt: {
    linkState: string;
    /** 最近一次读状态往返耗时（ms）；未知 null。 */
    latencyMs: number | null;
    reconnectAttempt: number;
  };
  ble: {
    /** 蓝牙数字钥匙是否已连接。 */
    connected: boolean;
    /** 最近一次扫描 RSSI；未知 null。 */
    lastRssi: number | null;
    /** 靠近自动解闭锁开关是否开启。 */
    proximityAutoUnlockEnabled: boolean;
    /** 最近一次抑制原因；无抑制/未知 null。 */
    lastSuppressionReason: string | null;
  };
  /** 账号名下脱敏多车列表（仅公开车型名/车型代号/VIN 尾号/当前选中态）。 */
  vehicles: AppAndDeviceVehicleSummary[];
}

/** 一条对话消息。 */
export interface AiMessage {
  id: string;
  role: 'user' | 'assistant' | 'tool' | 'system';
  content: string;
  createdAt: number;
  /** 工具消息携带的工具名。 */
  toolName?: AiToolName;
  /** 关联步骤 id（工具消息使用）。 */
  stepId?: string;
  /** 正在流式吐字中（SSE 逐块输出正文；一期 MVP 由 Wave 2 引擎驱动）。 */
  streaming?: boolean;
  /** 被用户点「停止」或切车/异常中断：保留已输出正文，供 UI 标注「已停止生成」。 */
  interrupted?: boolean;
}

/** 单步工具执行状态。 */
export interface AiStepStatus {
  id: string;
  toolName: AiToolName;
  status: 'pending' | 'running' | 'done' | 'error';
  /** 传给工具的参数（已脱敏，绝不含明文凭证）。 */
  args?: Record<string, unknown>;
  /** 工具返回的安全摘要文本。 */
  result?: string;
  errorCode?: AiErrorCode;
  startedAt?: number;
  endedAt?: number;
}

/** 挂起的敏感动作确认卡。 */
export interface PendingConfirmation {
  ticket: ConfirmationTicket;
  commandId: string;
  riskLevel: ActionRiskLevel;
  /** 面向用户的中文摘要（如「解锁车门」）。 */
  summary: string;
  /** 规范化前的原始参数（用于 UI 展示与哈希复算）。 */
  args: Record<string, unknown>;
  /** 语义动作参数（可选；用于人工确认后按原参数重新解析命令）。 */
  semanticArgs?: Record<string, unknown>;
  createdAt: number;
  expiresAt: number;
}

/** AI 控制面错误码。 */
export type AiErrorCode =
  | 'not_configured'
  | 'network'
  | 'auth'
  | 'rate_limited'
  | 'server'
  | 'invalid_response'
  | 'forbidden'
  | 'confirmation_required'
  | 'confirmation_expired'
  | 'cancelled'
  | 'blocked'
  | 'unknown';

/** 对话/会话层的可见状态。 */
export interface AiControllerState {
  /**
   * 控制面运行态：
   * - `idle` 空闲；`thinking` 等待首字/模型思考中；`streaming` 正在逐块流式输出正文；
   * - `tool_running` 执行工具；`awaiting_confirmation` 等待敏感动作确认；
   * - `done` 本轮完成；`error` 出错；`stopped` 被用户停止/中断。
   */
  status: 'idle' | 'thinking' | 'streaming' | 'tool_running' | 'awaiting_confirmation' | 'done' | 'error' | 'stopped';
  messages: AiMessage[];
  steps: AiStepStatus[];
  pendingConfirmation: PendingConfirmation | null;
  configSummary: AiConfigSummary;
  error: AiErrorCode | null;
}

/**
 * AI 车控助手控制面接口。
 *
 * - Sub-2（引擎）负责完整实现；
 * - Sub-3（界面）只消费这些方法/状态，不直接触碰底层车控/云端；
 * - 切车/登出必须经 `onVehicleChanged` / `reset` 做会话隔离，禁止把上一辆车/上一个
 *   账号的上下文与挂起确认带进下一辆。
 */
export interface AiController {
  /** 读取当前完整状态快照（不可变拷贝语义由实现保证）。 */
  getState(): AiControllerState;
  /** 订阅状态变化；返回取消订阅函数。 */
  subscribe(listener: (state: AiControllerState) => void): () => void;
  /** 发送一条用户消息，驱动一轮推理。 */
  sendMessage(text: string): Promise<void>;
  /** 停止当前轮（可中断进行中的推理/工具调用）。 */
  stop(): void;
  /** 清空当前对话（保留配置）。 */
  clearConversation(): void;
  /** 确认或取消当前挂起的敏感动作确认卡。 */
  confirmPending(approve: boolean): Promise<void>;
  /** 切换当前车辆（null 表示无车）；必须隔离并清理上一辆车的挂起态。 */
  onVehicleChanged(vin: string | null): void;
  /** 登出/账号切换时的完整隔离重置（清空对话、挂起确认、工具步骤，且不保留明文密钥缓存）。 */
  reset(): void;
  /** 释放所有订阅资源。 */
  dispose(): void;
}

/** 纯白名单车况快照：喂给大模型的唯一车况入口，任何字段都不可反查敏感原文。 */
export interface LlmVehicleSnapshot {
  /** 车型公开名（已二次脱敏）。 */
  modelName: string;
  /** 车型代号（已二次脱敏）。 */
  typeCode: string;
  /** VIN 仅留尾 4 位（不足 4 位为空串）。 */
  vinTail: string;
  /** 是否可提供定位能力（只给布尔，绝不含经纬度）。 */
  locationAvailable: boolean;
  /** 动态能力目录（随车型裁剪）。 */
  capabilities: string[];
  battery: {
    soc: number | null;
    rangeKm: number | null;
    charging: boolean | null;
    /** 原始 `charging_state` 枚举值；语义未经实证，仅作原始值保留，不参与布尔判定。 */
    rawChargingState: number | null;
    chargeGunStatus: number | null;
    timeToCompleteChargeMin: number | null;
    /** 充电枪锁状态原始值。 */
    chargeGunLockStatus: number | null;
    /** 慢充口状态原始值。 */
    slowChargePortStatus: number | null;
    /** 快充口状态原始值。 */
    fastChargePortStatus: number | null;
    /** 充电连接器状态原始值。 */
    chargeConnectorStatus: number | null;
    /** 充电上限（%）原始值。 */
    maxRangeCharge: number | null;
    /** 预约充电开始时间（实证格式 `22:00` 等白名单时间串）；缺失/非白名单格式一律 null。 */
    reserveChargeStartTime: string | null;
    /** 预约重复类型原始值。 */
    repeatType: number | null;
    /** 电池保温状态原始值。 */
    batteryKeepWarmStatus: number | null;
    /** 实时电参原始值：语义/单位待实证，不做换算。 */
    electricity: number | null;
    chargeRate: number | null;
    voltage: number | null;
  };
  tyres: {
    fl: number | null;
    fr: number | null;
    rl: number | null;
    rr: number | null;
    flWarn: boolean | null;
    frWarn: boolean | null;
    rlWarn: boolean | null;
    rrWarn: boolean | null;
  };
  doors: {
    locked: boolean | null;
    driverAjar: boolean | null;
    passengerAjar: boolean | null;
    rearLeftAjar: boolean | null;
    rearRightAjar: boolean | null;
    /** 临停/临时锁车状态（`door.temp_lock_st`），三态。 */
    tempLock: boolean | null;
  };
  windows: {
    frontLeft: number | null;
    frontRight: number | null;
    rearLeft: number | null;
    rearRight: number | null;
    sunshade: number | null;
  };
  trunk: { ajar: boolean | null };
  sentinel: {
    enabled: boolean | null;
    sensitivity: number | null;
    /** 哨兵录像状态：协议无独立字段，固定 null（不再误复用 soldier_camera_status）。 */
    recorderStatus: number | null;
    /** 哨兵影像使能（`instant.ext.sentinel_mode_video_enable`），三态。 */
    videoEnabled: boolean | null;
    /** 哨兵异常震动标记（`digital_vehicle.sentinel.abnormal_vibration`），三态。 */
    abnormalVibration: boolean | null;
    /** 哨兵异常震动 `_st` 原始数值（时间单位/语义未实证，不换算）；缺失 null。 */
    abnormalVibrationAt: number | null;
  };
  hvac: {
    on: boolean | null;
    temp: number | null;
    innerTemp: number | null;
    windSpeed: number | null;
    defrost: boolean | null;
    quickCool: boolean | null;
    quickWarm: boolean | null;
    /** 空调自动模式（`hvac_auto`），三态。 */
    auto: boolean | null;
    /** 高温抑菌（`hvac_high_temp_mode`），三态。 */
    highTempMode: boolean | null;
  };
  seats: {
    driverHeat: number | null;
    passengerHeat: number | null;
    leftRearHeat: number | null;
    rightRearHeat: number | null;
    driverVent: number | null;
    passengerVent: number | null;
    leftRearVent: number | null;
    rightRearVent: number | null;
  };
  /** 方向盘加热原始值（`hvac.steering_wheel_heat`；部分车型无此字段则 null，编码未逐一实证）。 */
  steeringWheelHeat: number | null;
  /** 后视镜加热原始值（`hvac.hvac_mirror_heat_mode`；部分车型无此字段则 null，编码未逐一实证）。 */
  mirrorHeat: number | null;
  remoteStart: boolean | null;
  /** 远程启动本地剩余倒计时（秒），由调用方按本地计时传入；未知 null。 */
  remoteStartRemainingSec: number | null;
  /** 挡位原始枚举值（`instant.drive.shift_state`）。 */
  shiftState: number | null;
  /**
   * `interval.drive.speed` 合法非负十进制字符串解析出的数值；单位未实证，绝不自称 km/h。
   * 十六进制/科学计数/负数/非有限数/空串一律 null。
   */
  speedRaw: number | null;
  /** 车速单位是否已实证：恒为 false。 */
  speedUnitVerified: boolean;
  /** 电源状态原始值（`instant.power.car_power_state`）。 */
  carPowerState: number | null;
  /** 点火状态原始值（`instant.power.car_igon_state`）。 */
  carIgonState: number | null;
  /** READY/上电就绪（`digital_vehicle.parking.vehicle_ready`，路径/0|1 编码未多车型实证），三态。 */
  vehicleReady: boolean | null;
  /** 主驾是否落座（`instant.seat.driver_seat_state === 1`），三态。 */
  driverSeatOccupied: boolean | null;
  /** 总里程（`instant.odometer.total_mileage`）。 */
  totalMileage: number | null;
  /** 续航标准（`instant.odometer.range_type`）。 */
  rangeType: number | null;
  /** 上次充电统计原始值（单位/语义以车端为准，不做换算）。 */
  chargeStatistics: {
    usageElectricity: number | null;
    chargeTime: number | null;
    completeTime: number | null;
    addedRange: number | null;
  };
  /** 维修模式原始值（`instant.ext.repairMode`）。 */
  repairMode: number | null;
  /** OTA 状态数值（解析 `digital_vehicle.ota` JSON 的 `status`；枚举含义未实证）；缺失/不可解析 null。 */
  otaStatus: number | null;
  /** 太阳能天幕原始值。 */
  solarRoof: {
    workStatus: number | null;
    faultStatus: number | null;
    ventilateStatus: number | null;
    ventilateToday: number | null;
    ventilateLengthToday: number | null;
  };
  /** 后备箱 220V 供电原始值（非尾门开合）。 */
  trunkPower: {
    powerSwitch: number | null;
    timeToPowerOffInMin: number | null;
  };
  /** 是否具备 360 环视硬件（`instant.equipment.avm_exist`），三态。 */
  avmExist: boolean | null;
  /** 本地最近一次车况接收时间（ms，调用方传入 `lastStatusAt`）；未知 null。 */
  statusReceivedAt: number | null;
}
