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

/** AI 可调用的工具名（引擎侧注册，`forbidden` 级永不注册）。 */
export type AiToolName =
  | 'get_vehicle_snapshot'
  | 'get_vehicle_capabilities'
  | 'control_vehicle'
  | 'request_confirmation'
  | 'report_unsupported';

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
  };
  windows: {
    frontLeft: number | null;
    frontRight: number | null;
    rearLeft: number | null;
    rearRight: number | null;
    sunshade: number | null;
  };
  trunk: { ajar: boolean | null };
  sentinel: { enabled: boolean | null; sensitivity: number | null; recorderStatus: number | null };
  hvac: {
    on: boolean | null;
    temp: number | null;
    innerTemp: number | null;
    windSpeed: number | null;
    defrost: boolean | null;
    quickCool: boolean | null;
    quickWarm: boolean | null;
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
  steeringWheelHeat: number | null;
  mirrorHeat: number | null;
  remoteStart: boolean | null;
}
