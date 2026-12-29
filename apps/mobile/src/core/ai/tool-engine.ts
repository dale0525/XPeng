/**
 * AI 车控助手多步工具引擎（Issue #36）。
 *
 * 负责单个会话的完整控制器状态机：
 * - 8 态可见状态（idle/thinking/streaming/tool_running/awaiting_confirmation/done/error/stopped）；
 * - 单轮流式正文与思考草稿隔离（思考不污染正文）；
 * - 单轮最多 5 步 Tool Call 硬上限，达到上限停止并给中文收敛说明；
 * - 敏感动作 60s 一次性确认卡（绑定 uid + vin + epoch），确认/取消/过期分别收尾；
 * - 同一步舒适 + 敏感混合调用：先正常推进舒适动作，再挂起敏感动作确认卡；
 * - 慢回报用 `pending-command.ts` 的 `PENDING_WINDOW_MS` / `reducePending` 推进到
 *   confirmed / unconfirmed_timeout / rejected；
 * - 所有异步回调落状态前校验 `(uid, vin, epoch)`，失配直接丢弃（覆盖 A→B→A 竞态）；
 * - 不把任何对话文本/密钥写入日志。
 */
import type {
  AiConfigSummary,
  AiController,
  AiControllerState,
  AiErrorCode,
  AiMessage,
  AiStepStatus,
  AiToolName,
  ConfirmationTicket,
  ControlAuthContext,
  PendingConfirmation,
} from '../../../../../packages/protocol/src/ai-contracts.ts';
import {
  CONFIRMATION_TICKET_TTL_MS,
  canonicalArgsHash,
  issueConfirmationTicket,
} from '../../../../../packages/protocol/src/ai-control-gate.ts';
import {
  createPendingState,
  reducePending,
  PENDING_WINDOW_MS,
  type PendingEntry,
  type PendingState,
  type PendingTransition,
} from '../../../../../packages/protocol/src/pending-command.ts';
import type { VehicleStatus } from '../../../../../packages/protocol/src/vehicles.ts';
import type { OpenAiChatMessage, OpenAiClient, OpenAiRuntimeConfig, ToolCall } from './openai-client.ts';
import { AiSessionStore, type AiSessionBinding } from './ai-session-store.ts';
import {
  buildToolRegistry,
  type RegisteredAction,
  type ToolRegistry,
} from './tool-registry.ts';
import {
  executeReadOnlyTool,
  executeVehicleAction,
  formatSnapshotSummary,
  projectSnapshot,
  resolveTicketArgs,
  type BleWriteAdapter,
  type ExecuteVehicleActionInput,
  type NormalizedVehicleContext,
  type RemoteStartExecutionResult,
  type RemoteStartRuntimeConfig,
  type VehicleActionOutcome,
  type VehicleCommandAdapter,
  type VehicleToolRuntime,
} from './vehicle-tools.ts';

const DEFAULT_SYSTEM_PROMPT = [
  '你是小鹏汽车 App 的 AI 车控助手，用简洁中文回答车主的车辆问题并协助车控。',
  '只能依据工具返回的脱敏车况与能力目录回答，禁止编造车辆状态或夸大已执行动作。',
  '车控动作必须通过 control_vehicle 工具发起；当前车型未配备的功能要明确说明不支持，可调用 report_unsupported。',
  '敏感动作（解锁、开尾门、车窗通风、鸣笛、临停、远程启动、远程查看）会自动弹出确认卡，严禁伪造用户确认或绕过确认。',
  '单轮最多执行 5 步工具调用；达到上限后应停止继续调用，并清晰说明当前进展。',
].join('\n');

export interface ToolEngineDeps {
  sessionStore: AiSessionStore;
  openAiClient: OpenAiClient;
  clock?: () => number;
  setTimeout?: (fn: () => void, ms: number) => unknown;
  clearTimeout?: (handle: unknown) => void;
  maxToolSteps?: number;
  confirmationTtlMs?: number;
  pendingWindowMs?: number;
  commandTimeoutMs?: number;
  streamTimeoutMs?: number;
  systemPrompt?: string;
  getConfigSummary?: () => Promise<AiConfigSummary>;
  /** 每次模型请求前读取当前配置（不含明文 Key 也可，Key 由 getApiKey 提供）。 */
  getConfig?: () => Promise<AiRuntimeConfigInput | null>;
  /** 每次模型请求前从内部配置存储取明文 Key，仅用于本次请求头。 */
  getApiKey?: () => Promise<string | null>;
  /** 读取当前车辆上下文（可异步）。每次 sendMessage 开头刷新一次。 */
  vehicleContext?: () => Promise<NormalizedVehicleContext | null>;
  getVehicleStatus?: () => VehicleStatus | null;
  subscribeVehicleStatus?: (listener: (status: VehicleStatus) => void) => () => void;
  sendCommand?: VehicleCommandAdapter;
  bleWrite?: BleWriteAdapter;
  executePreparedV2?: (
    vin: string,
    commandCode: number,
    auth: ControlAuthContext,
    commandId: string,
    args: Record<string, unknown>,
    shouldAbort?: () => boolean,
  ) => Promise<{ code: number }>;
  remoteStart?: RemoteStartRuntimeConfig;
  executeRemoteStart?: (input: {
    vin: string;
    uid: string;
    auth: ControlAuthContext;
    args: Record<string, unknown>;
    now: number;
  }) => Promise<RemoteStartExecutionResult> | RemoteStartExecutionResult;
}

export interface AiRuntimeConfigInput {
  providerId?: string;
  baseUrl: string;
  model: string;
  reasoningEffort: OpenAiRuntimeConfig['reasoningEffort'];
  apiKey?: string;
}

function emptySummary(): AiConfigSummary {
  return {
    configured: false,
    providerId: 'custom',
    baseUrl: '',
    model: '',
    reasoningEffort: 'none',
    hasApiKey: false,
    maskedKey: '',
  };
}

/** 与 AiConfigModule.kt 的掩码规则严格对齐（用于双读配置/Key 同源校验）。 */
export function maskAiApiKey(key: string): string {
  const trimmed = typeof key === 'string' ? key.trim() : '';
  if (trimmed.length < 16) return '****';
  const prefix = trimmed.startsWith('sk-') ? trimmed.slice(0, 3) : trimmed.slice(0, 4);
  return `${prefix}****${trimmed.slice(-4)}`;
}

/** 显式解析 HTTPS origin（小写协议/主机、:443 归一、拒绝 userinfo）。 */
export function normalizedHttpsOrigin(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const text = value.trim();
  if (!text) return null;
  const match = /^([A-Za-z][A-Za-z0-9+.-]*):\/\/([^/?#]*)(?:[/?#].*)?$/.exec(text);
  if (!match) return null;
  const protocol = match[1]!.toLowerCase();
  if (protocol !== 'https') return null;
  const authority = match[2]!;
  if (authority.includes('@')) return null;
  let hostname = '';
  let port = '';
  if (authority.startsWith('[')) {
    const close = authority.indexOf(']');
    if (close <= 1) return null;
    hostname = authority.slice(0, close + 1).toLowerCase();
    const rest = authority.slice(close + 1);
    if (rest) {
      if (!rest.startsWith(':')) return null;
      port = rest.slice(1);
    }
  } else {
    const colon = authority.lastIndexOf(':');
    if (colon >= 0) {
      hostname = authority.slice(0, colon).toLowerCase();
      port = authority.slice(colon + 1);
      if (!port) return null;
    } else {
      hostname = authority.toLowerCase();
    }
  }
  if (!hostname) return null;
  if (!hostname.startsWith('[') && !/^[^\s/:?#@]+$/.test(hostname)) return null;
  if (port) {
    if (!/^\d+$/.test(port)) return null;
    const numeric = Number(port);
    if (!Number.isInteger(numeric) || numeric < 1 || numeric > 65535) return null;
    port = numeric === 443 ? '' : String(numeric);
  }
  return `https://${hostname}${port ? `:${port}` : ''}`;
}

function sameConfigSummary(a: AiConfigSummary, b: AiConfigSummary): boolean {
  return (
    a.configured === b.configured &&
    a.providerId === b.providerId &&
    normalizedHttpsOrigin(a.baseUrl) === normalizedHttpsOrigin(b.baseUrl) &&
    a.baseUrl === b.baseUrl &&
    a.model === b.model &&
    a.reasoningEffort === b.reasoningEffort &&
    a.hasApiKey === b.hasApiKey &&
    a.maskedKey === b.maskedKey
  );
}

export type ConsistentConfigSnapshotResult =
  | { ok: true; summary: AiConfigSummary; apiKey: string }
  | { ok: false; errorCode: 'not_configured'; message: string };

/**
 * 在同一保存配置版本上读取摘要与 Key：摘要前后各读一次并严格比对；
 * 若 Key 掩码与摘要不一致同样判定为跨来源切换，立即中止且不发出请求。
 */
export async function readConsistentConfigSnapshot(
  getSummary: () => Promise<AiConfigSummary>,
  getApiKey: () => Promise<string | null | undefined>,
  options: {
    beforeKey?: (summaryBefore: AiConfigSummary) => boolean;
    beforeKeyFailureMessage?: string;
  } = {},
): Promise<ConsistentConfigSnapshotResult> {
  const summaryBefore = await getSummary();
  if (options.beforeKey && !options.beforeKey(summaryBefore)) {
    return {
      ok: false,
      errorCode: 'not_configured',
      message: options.beforeKeyFailureMessage ?? 'AI 配置已变更，请重新发起本轮对话',
    };
  }
  const rawKey = await getApiKey();
  const apiKey = typeof rawKey === 'string' ? rawKey.trim() : '';
  const summaryAfter = await getSummary();
  if (!sameConfigSummary(summaryBefore, summaryAfter)) {
    return {
      ok: false,
      errorCode: 'not_configured',
      message: 'AI 配置已变更，请重新发起本轮对话',
    };
  }
  if (apiKey && maskAiApiKey(apiKey) !== summaryBefore.maskedKey) {
    return {
      ok: false,
      errorCode: 'not_configured',
      message: 'AI 配置已变更，请重新发起本轮对话',
    };
  }
  return { ok: true, summary: summaryBefore, apiKey };
}

let idSeq = 0;
function newId(prefix: string): string {
  idSeq += 1;
  return `${prefix}_${idSeq.toString(36)}`;
}

function cloneState(state: AiControllerState): AiControllerState {
  return {
    status: state.status,
    messages: state.messages.map((message) => ({ ...message })),
    steps: state.steps.map((step) => ({
      ...step,
      ...(step.args ? { args: clonePlain(step.args) as Record<string, unknown> } : {}),
    })),
    pendingConfirmation: state.pendingConfirmation
      ? {
          ...state.pendingConfirmation,
          ticket: { ...state.pendingConfirmation.ticket },
          args: clonePlain(state.pendingConfirmation.args) as Record<string, unknown>,
        }
      : null,
    configSummary: { ...state.configSummary },
    error: state.error,
  };
}

function clonePlain(value: unknown): unknown {
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map(clonePlain);
  const out: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
    out[key] = clonePlain(item);
  }
  return out;
}

function normalizedSecret(secret: string): string {
  return typeof secret === 'string' ? secret.trim() : '';
}

function redactExact(text: string, secret: string): string {
  const key = normalizedSecret(secret);
  if (!text || !key) return text;
  return text.split(key).join('[REDACTED]');
}

function containsSecret(value: unknown, secret: string): boolean {
  const key = normalizedSecret(secret);
  return !!key && typeof value === 'string' && value.includes(key);
}

function redactDeepValue(value: unknown, secret: string): unknown {
  if (typeof value === 'string') return redactExact(value, secret);
  if (Array.isArray(value)) return value.map((item) => redactDeepValue(item, secret));
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      out[redactExact(key, secret)] = redactDeepValue(item, secret);
    }
    return out;
  }
  return value;
}

function sanitizeToolCallsForTurn(calls: ToolCall[], secret: string, round: number): ToolCall[] {
  const key = normalizedSecret(secret);
  if (!key) return calls;
  return calls.map((call, index) => {
    const id = typeof call.id === 'string' ? call.id : '';
    const name = typeof call.function?.name === 'string' ? call.function.name : '';
    if (id.includes(key) || name.includes(key)) {
      // 元数据含 Key 的调用一律安全占位并拒绝执行，原文绝不进入 state / history。
      return {
        id: `redacted_call_${round}_${index}`,
        type: 'function',
        function: { name: 'redacted_call', arguments: '{}' },
      };
    }
    const rawArgs = call.function?.arguments ?? '';
    const parsed = parseToolArguments(rawArgs);
    if (parsed === null) {
      return {
        ...call,
        function: { ...call.function, arguments: redactExact(rawArgs, secret) },
      };
    }
    const safeArgs = redactDeepValue(parsed, secret) as Record<string, unknown>;
    return {
      ...call,
      function: { ...call.function, arguments: JSON.stringify(safeArgs) },
    };
  });
}

function sanitizeArgsForDisplay(args: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(args)) {
    if (/api[_-]?key|authorization|token|ticket|secret/i.test(key)) continue;
    out[key] = clonePlain(value);
  }
  return out;
}

function parseToolArguments(raw: string): Record<string, unknown> | null {
  const text = typeof raw === 'string' ? raw.trim() : '';
  if (!text) return {};
  try {
    const parsed = JSON.parse(text);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
    return null;
  } catch {
    return null;
  }
}

function asAiToolName(name: string): AiToolName | null {
  if (
    name === 'get_vehicle_snapshot' ||
    name === 'get_vehicle_capabilities' ||
    name === 'control_vehicle' ||
    name === 'request_confirmation' ||
    name === 'report_unsupported'
  ) {
    return name;
  }
  return null;
}

interface TurnConfigSnapshot {
  providerId?: string;
  baseUrl: string;
  model: string;
  reasoningEffort: OpenAiRuntimeConfig['reasoningEffort'];
  apiKey: string;
  revision: string;
}

interface TurnState {
  id: number;
  binding: AiSessionBinding;
  aborted: boolean;
  ctx: NormalizedVehicleContext | null;
  registry: ToolRegistry;
  runtime: VehicleToolRuntime;
  currentRequestId: string | null;
  assistantMessageId: string | null;
  /** 本轮开始时一次性冻结的配置/Key 快照；多步工具调用不得中途重读。 */
  config: TurnConfigSnapshot;
  /** 按 assistant(tool_calls) 消息对象隔离的已完成工具结果，避免跨轮复用 id 串用。 */
  completedToolBatches: WeakMap<object, Map<string, string>>;
  /** 当前正在执行的 assistant 批次对应的结果表。 */
  currentToolBatch: Map<string, string> | null;
}

type ConfirmationWaitResult =
  | { kind: 'confirmed'; outcome: VehicleActionOutcome }
  | { kind: 'cancelled' }
  | { kind: 'expired' }
  | { kind: 'aborted' };

interface PendingMeta {
  ticketArgs: Record<string, unknown>;
  actionId: string;
  semanticArgs: Record<string, unknown>;
  stepId: string;
  binding: AiSessionBinding;
  expiresAt: number;
  timer: unknown;
  resolve: (result: ConfirmationWaitResult) => void;
  registry: ToolRegistry;
  turn: TurnState;
}

interface DeferredToolCall {
  index: number;
  call: ToolCall;
  stepId: string;
  action: RegisteredAction;
  semanticArgs: Record<string, unknown>;
}

interface ToolResultEntry {
  index: number;
  callId: string;
  callName: string;
  stepId: string;
  toolName: AiToolName;
  result: Record<string, unknown>;
}

export function createToolEngine(deps: ToolEngineDeps): AiController {
  const sessionStore = deps.sessionStore;
  const client = deps.openAiClient;
  const clock = deps.clock ?? Date.now;
  const schedule =
    deps.setTimeout ?? ((fn: () => void, ms: number) => setTimeout(fn, ms) as unknown);
  const cancelSchedule =
    deps.clearTimeout ?? ((handle: unknown) => clearTimeout(handle as ReturnType<typeof setTimeout>));
  const rawMaxToolSteps = deps.maxToolSteps;
  const maxToolSteps =
    typeof rawMaxToolSteps === 'number' && Number.isFinite(rawMaxToolSteps) && rawMaxToolSteps > 0
      ? Math.max(1, Math.min(5, Math.floor(rawMaxToolSteps)))
      : 5;
  const confirmationTtlMs = deps.confirmationTtlMs ?? CONFIRMATION_TICKET_TTL_MS;
  const pendingWindowMs = deps.pendingWindowMs ?? PENDING_WINDOW_MS;
  const systemPrompt = deps.systemPrompt ?? DEFAULT_SYSTEM_PROMPT;

  const state: AiControllerState = {
    status: 'idle',
    messages: [],
    steps: [],
    pendingConfirmation: null,
    configSummary: emptySummary(),
    error: null,
  };
  const listeners = new Set<(next: AiControllerState) => void>();
  let conversation: OpenAiChatMessage[] = [];
  let activeTurn: TurnState | null = null;
  let pendingMeta: PendingMeta | null = null;
  let turnSeq = 0;
  let disposed = false;
  const slowTrackers = new Map<string, { cleanup: () => void; cancel: () => void }>();
  let unsubSession: (() => void) | null = null;

  const emit = (): void => {
    if (disposed) return;
    for (const listener of [...listeners]) {
      try {
        listener(cloneState(state));
      } catch {
        // 订阅者异常不影响引擎状态机。
      }
    }
  };

  const maybeUnref = (handle: unknown, ms: number): void => {
    if (ms < 1000) return;
    const maybe = handle as { unref?: () => void } | null;
    if (maybe && typeof maybe.unref === 'function') maybe.unref();
  };

  const clearSlowTrackers = (): void => {
    for (const tracker of [...slowTrackers.values()]) {
      try {
        tracker.cancel();
      } catch {
        // ignore
      }
    }
    slowTrackers.clear();
  };

  const closeStreamingMessages = (): string => {
    let interruptedContent = '';
    for (const message of state.messages) {
      if (message.streaming) {
        message.streaming = false;
        message.interrupted = true;
        if (message.role === 'assistant' && message.content.trim()) {
          interruptedContent = message.content;
        }
      }
    }
    return interruptedContent;
  };

  const settleInterruptedSteps = (pendingStepId: string | null): void => {
    for (const step of state.steps) {
      if (step.status !== 'running') continue;
      step.status = 'done';
      step.result =
        step.id === pendingStepId
          ? '操作已取消，未下发车辆指令'
          : '操作已取消，结果未知或未执行，请查看车况状态';
      step.endedAt = clock();
    }
  };

  /**
   * 显式停止/抢占后收敛对话历史：为未闭合的 assistant(tool_calls) 批次补齐 cancelled tool 消息，
   * 为已吐出的中断正文补 assistant，移除首字前停止留下的孤立 user，避免下轮出现连续 user / 悬空 tool_calls。
   */
  const closeInterruptedConversation = (
    interruptedAssistantContent = '',
    completedToolBatches?: WeakMap<object, Map<string, string>>,
  ): void => {
    for (let i = 0; i < conversation.length; i += 1) {
      const msg = conversation[i]!;
      if (msg.role !== 'assistant' || !Array.isArray(msg.tool_calls) || msg.tool_calls.length === 0) {
        continue;
      }
      const seen = new Set<string>();
      let j = i + 1;
      while (j < conversation.length && conversation[j]!.role === 'tool') {
          const id = conversation[j]!.tool_call_id;
        if (typeof id === 'string') seen.add(id);
        j += 1;
      }
      const missing: OpenAiChatMessage[] = [];
      for (const call of msg.tool_calls) {
        const id = typeof call.id === 'string' ? call.id : '';
        if (!id || seen.has(id)) continue;
        const completed = completedToolBatches?.get(msg)?.get(id);
        missing.push({
          role: 'tool',
          tool_call_id: id,
          ...(typeof call.function?.name === 'string' && call.function.name
            ? { name: call.function.name }
            : {}),
          content:
            completed ??
            JSON.stringify({
              ok: false,
              status: 'cancelled',
              reason: '操作已取消，未执行或结果未知',
            }),
        });
        seen.add(id);
      }
      if (missing.length > 0) {
        conversation.splice(j, 0, ...missing);
        i = j + missing.length - 1;
      }
    }
    if (interruptedAssistantContent && conversation[conversation.length - 1]?.role !== 'assistant') {
      conversation.push({ role: 'assistant', content: interruptedAssistantContent });
    }
    while (conversation.length > 0 && conversation[conversation.length - 1]?.role === 'user') {
      conversation.pop();
    }
    for (let i = conversation.length - 1; i > 0; i -= 1) {
      if (conversation[i]!.role === 'user' && conversation[i - 1]!.role === 'user') {
        const prev = conversation[i - 1]!.content ?? '';
        const next = conversation[i]!.content ?? '';
        conversation[i - 1] = { role: 'user', content: `${prev}\n${next}`.trim() };
        conversation.splice(i, 1);
        i -= 1;
      }
    }
  };

  const clearPendingTimer = (meta: PendingMeta | null): void => {
    if (meta && meta.timer !== null && meta.timer !== undefined) {
      try {
        cancelSchedule(meta.timer);
      } catch {
        // ignore
      }
      meta.timer = null;
    }
  };

  const abortActiveTurn = (_reason: string): void => {
    const turn = activeTurn;
    const pendingStepId = pendingMeta?.stepId ?? null;
    activeTurn = null;
    if (turn) {
      turn.aborted = true;
      if (turn.currentRequestId) {
        try {
          client.cancel(turn.currentRequestId);
        } catch {
          // ignore
        }
        turn.currentRequestId = null;
      }
    }
    abortPendingWait();
    clearSlowTrackers();
    closeStreamingMessages();
    settleInterruptedSteps(pendingStepId);
  };

  const abortPendingWait = (): void => {
    const meta = pendingMeta;
    pendingMeta = null;
    if (meta) {
      clearPendingTimer(meta);
      meta.timer = null;
      meta.resolve({ kind: 'aborted' });
    }
  };

  const clearConversationRuntime = (): void => {
    state.messages = [];
    state.steps = [];
    state.pendingConfirmation = null;
    state.error = null;
    conversation = [];
  };

  unsubSession = sessionStore.onInvalidate((event) => {
    if (disposed) return;
    if (event.reason === 'init') {
      // 新会话身份采纳：清掉旧车旧账号上下文，但不取消当前正在启动的 sendMessage。
      abortActiveTurn('init');
      clearConversationRuntime();
      state.status = 'idle';
      emit();
      return;
    }
    turnSeq += 1;
    abortActiveTurn(event.reason);
    clearConversationRuntime();
    state.status = 'idle';
    emit();
  });

  const buildRuntime = (turn: TurnState): VehicleToolRuntime => ({
    clock,
    commandTimeoutMs: deps.commandTimeoutMs,
    pendingWindowMs,
    getBinding: () => {
      const binding = sessionStore.getBinding();
      return { uid: binding.uid, vin: binding.vin ?? '', epoch: binding.epoch };
    },
    isTurnAlive: () => isTurnAlive(turn),
    getContext: () => {
      const ctx = turn.ctx;
      if (!ctx) return null;
      const latestStatus = deps.getVehicleStatus ? deps.getVehicleStatus() ?? ctx.status : ctx.status;
      if (latestStatus === ctx.status) return ctx;
      return { ...ctx, status: latestStatus };
    },
    sendCommand: deps.sendCommand,
    bleWrite: deps.bleWrite,
    executePreparedV2: deps.executePreparedV2
      ? (vin, commandCode, auth, commandId, args, _shouldAbort) =>
          deps.executePreparedV2!(vin, commandCode, auth, commandId, args, () => !isTurnAlive(turn))
      : undefined,
    remoteStart: deps.remoteStart,
    executeRemoteStart: deps.executeRemoteStart,
  });

  const registryFromContext = (
    ctx: NormalizedVehicleContext | null,
    binding: AiSessionBinding,
  ): ToolRegistry =>
    buildToolRegistry({
      vehicle: ctx
        ? {
            vin: ctx.vin,
            vehicleTypeCode: ctx.vehicleTypeCode,
            function: ctx.function,
            equipment: ctx.equipment,
            permissions: ctx.permissions as never,
          }
        : null,
      isOwner: ctx?.isOwner ?? false,
      now: clock(),
    });

  const ensureAssistantMessage = (turn: TurnState): AiMessage => {
    if (turn.assistantMessageId) {
      const existing = state.messages.find((message) => message.id === turn.assistantMessageId);
      if (existing) return existing;
    }
    const message: AiMessage = {
      id: newId('m'),
      role: 'assistant',
      content: '',
      createdAt: clock(),
      streaming: true,
    };
    state.messages.push(message);
    turn.assistantMessageId = message.id;
    return message;
  };

  const finalizeAssistantMessage = (turn: TurnState, content: string): void => {
    if (!turn.assistantMessageId) {
      if (!content) return;
      const message: AiMessage = {
        id: newId('m'),
        role: 'assistant',
        content,
        createdAt: clock(),
        streaming: false,
      };
      state.messages.push(message);
      turn.assistantMessageId = message.id;
      return;
    }
    const existing = state.messages.find((message) => message.id === turn.assistantMessageId);
    if (!existing) return;
    existing.content = content;
    existing.streaming = false;
  };

  /** 脱敏本轮助手草稿正文（防御注入客户端绕过 openai-client 的流式脱敏）。 */
  const redactAssistantDraft = (turn: TurnState): void => {
    if (!turn.assistantMessageId) return;
    const message = state.messages.find((item) => item.id === turn.assistantMessageId);
    if (!message || message.role !== 'assistant') return;
    message.content = redactExact(message.content, turn.config.apiKey);
  };

  const addAssistantNotice = (text: string): void => {
    state.messages.push({
      id: newId('m'),
      role: 'assistant',
      content: text,
      createdAt: clock(),
    });
  };

  const callModel = async (
    turn: TurnState,
    registry: ToolRegistry,
    round: number,
    opts: { noTools?: boolean } = {},
  ): Promise<
    | { ok: true; content: string; reasoning: string; toolCalls: ToolCall[] }
    | { ok: false; errorCode: AiErrorCode; errorMessage: string; content: string }
  > => {
    if (!isTurnAlive(turn)) {
      return { ok: false, errorCode: 'cancelled', errorMessage: '请求已取消', content: '' };
    }
    // P1-3：所有多步工具调用只使用本轮入口冻结的同一份配置/Key 快照。
    const config = turn.config;
    if (!config.baseUrl || !config.model) {
      return {
        ok: false,
        errorCode: 'not_configured',
        errorMessage: '尚未配置 AI 服务商，请先在设置中填写接口地址、模型与 API Key',
        content: '',
      };
    }
    if (round > 1 && deps.getConfigSummary) {
      // 多步之间若配置来源已变化，立即安全终止，绝不把新来源 Key 混入旧端点。
      try {
        const live = await deps.getConfigSummary();
        if (
          live &&
          (live.configured || live.baseUrl || live.model) &&
          (live.baseUrl !== config.baseUrl ||
            live.model !== config.model ||
            live.reasoningEffort !== config.reasoningEffort)
        ) {
          return {
            ok: false,
            errorCode: 'not_configured',
            errorMessage: 'AI 配置已变更，请重新发起本轮对话',
            content: '',
          };
        }
      } catch {
        // 摘要读取失败不改变本轮已冻结快照。
      }
    }
    if (!isTurnAlive(turn)) {
      return { ok: false, errorCode: 'cancelled', errorMessage: '请求已取消', content: '' };
    }
    const apiKey = config.apiKey;
    if (state.status !== 'thinking') {
      state.status = 'thinking';
      emit();
    }
    const requestId = newId('req');
    turn.currentRequestId = requestId;
    turn.assistantMessageId = null;
    const messages: OpenAiChatMessage[] = [
      { role: 'system', content: systemPrompt },
      ...conversation,
    ];
    // 收尾调用显式 `tools: []`，让模型只总结、不再继续发起工具调用。
    const tools = opts.noTools ? [] : registry.openAiTools;
    let result: Awaited<ReturnType<OpenAiClient['streamChat']>>;
    try {
      result = await client.streamChat({
      requestId,
      config: {
        providerId: config.providerId,
        baseUrl: config.baseUrl,
        model: config.model,
        reasoningEffort: config.reasoningEffort,
        apiKey,
      },
      messages,
      ...(tools.length > 0 ? { tools } : {}),
      timeoutMs: deps.streamTimeoutMs,
      signal: sessionStore.signal,
      onThinkingDelta(delta) {
        if (!isTurnAlive(turn) || !delta) return;
        if (state.status !== 'thinking') {
          state.status = 'thinking';
          emit();
        }
      },
      onContentDelta(delta) {
        if (!isTurnAlive(turn) || !delta) return;
        const message = ensureAssistantMessage(turn);
        message.content += delta;
        message.streaming = true;
        state.status = 'streaming';
        emit();
      },
        onToolCalls() {
          // 工具调用在流结束后统一执行，避免半截 JSON 参数被提前执行。
        },
      });
    } catch (error) {
      if (turn.currentRequestId === requestId) turn.currentRequestId = null;
      if (turn.aborted || !sessionStore.isCurrent(turn.binding)) {
        return { ok: false, errorCode: 'cancelled', errorMessage: '请求已取消', content: '' };
      }
      const name = (error as { name?: string } | null)?.name;
      if (name === 'AbortError') {
        return { ok: false, errorCode: 'cancelled', errorMessage: '请求已取消', content: '' };
      }
      return {
        ok: false,
        errorCode: 'network',
        errorMessage: 'AI 请求异常，请稍后重试',
        content: '',
      };
    }
    if (turn.currentRequestId === requestId) turn.currentRequestId = null;
    if (turn.aborted || !sessionStore.isCurrent(turn.binding)) {
      return {
        ok: false,
        errorCode: 'cancelled',
        errorMessage: '请求已取消',
        content: redactExact(result.content ?? '', apiKey),
      };
    }
    if (!result.ok) {
      return {
        ok: false,
        errorCode: result.errorCode ?? 'unknown',
        errorMessage: redactExact(result.errorMessage ?? '请求失败', apiKey),
        content: redactExact(result.content ?? '', apiKey),
      };
    }
    return {
      ok: true,
      content: redactExact(result.content, apiKey),
      reasoning: redactExact(result.reasoning, apiKey),
      toolCalls: sanitizeToolCallsForTurn(result.toolCalls, apiKey, round),
    };
  };

  const isTurnAlive = (turn: TurnState): boolean =>
    !disposed && !turn.aborted && activeTurn === turn && sessionStore.isCurrent(turn.binding);

  const updateStep = (
    turn: TurnState,
    stepId: string,
    patch: Partial<AiStepStatus>,
  ): void => {
    if (!sessionStore.isCurrent(turn.binding)) return;
    const step = state.steps.find((item) => item.id === stepId);
    if (!step) return;
    Object.assign(step, patch);
  };

  const startSlowReport = (
    turn: TurnState,
    stepId: string,
    entry: PendingEntry,
  ): void => {
    const cleanupExisting = slowTrackers.get(stepId);
    if (cleanupExisting) cleanupExisting.cleanup();
    const binding = turn.binding;
    let pendingState: PendingState = createPendingState();
    let reduced = reducePending(pendingState, { type: 'issued', entry });
    pendingState = reduced.state;
    reduced = reducePending(pendingState, {
      type: 'receipt',
      key: entry.key,
      ok: true,
      now: clock(),
    });
    pendingState = reduced.state;
    let finished = false;
    let timer: unknown = null;
    let unsub: (() => void) | null = null;

    const cleanup = (): void => {
      if (timer !== null) {
        try {
          cancelSchedule(timer);
        } catch {
          // ignore
        }
        timer = null;
      }
      if (unsub) {
        try {
          unsub();
        } catch {
          // ignore
        }
        unsub = null;
      }
      slowTrackers.delete(stepId);
    };

    const finish = (outcome: 'confirmed' | 'failed' | 'unconfirmed', text: string): void => {
      if (finished) return;
      finished = true;
      cleanup();
      if (!sessionStore.isCurrent(binding)) return;
      const step = state.steps.find((item) => item.id === stepId);
      if (!step) return;
      if (outcome === 'confirmed') {
        step.status = 'done';
        step.result = text;
        step.endedAt = clock();
      } else if (outcome === 'unconfirmed') {
        step.status = 'done';
        step.result = text;
        step.endedAt = clock();
      } else {
        step.status = 'error';
        step.result = text;
        step.errorCode = 'unknown';
        step.endedAt = clock();
      }
      emit();
    };

    /** 显式停止/抢占：终止订阅与定时器，迟到回调一律失效，并把已下发未决步骤标为结果未知。 */
    const cancel = (): void => {
      if (finished) return;
      finished = true;
      cleanup();
      if (!sessionStore.isCurrent(binding)) return;
      const step = state.steps.find((item) => item.id === stepId);
      if (!step || step.status !== 'running') return;
      step.status = 'done';
      step.result = '操作已取消，指令可能已下发，结果未知，请查看车况状态';
      step.endedAt = clock();
      emit();
    };

    const apply = (transitions: PendingTransition[]): void => {
      for (const transition of transitions) {
        finish(transition.outcome, transition.text);
      }
    };

    if (deps.subscribeVehicleStatus) {
      // 部分车况通道订阅时会同步回放一次当前快照；那不是本次下发后的新状态，
      // 若参与结算会把旧值当成确认（或提前 finish 后又被 running 覆写）。
      let subscribing = true;
      try {
        unsub = deps.subscribeVehicleStatus((status) => {
          if (subscribing) return;
          if (finished || !sessionStore.isCurrent(binding)) return;
          const next = reducePending(pendingState, {
            type: 'status',
            status,
            now: clock(),
          });
          pendingState = next.state;
          apply(next.transitions);
        });
      } catch {
        unsub = null;
      } finally {
        subscribing = false;
      }
    }
    const delay = Math.max(0, entry.pendingUntil - clock());
    timer = schedule(() => {
      if (finished || !sessionStore.isCurrent(binding)) return;
      const next = reducePending(pendingState, {
        type: 'tick',
        now: Math.max(clock(), entry.pendingUntil),
      });
      pendingState = next.state;
      apply(next.transitions);
    }, delay);
    maybeUnref(timer, delay);
    slowTrackers.set(stepId, { cleanup, cancel });
  };

  const buildPendingConfirmation = (
    turn: TurnState,
    call: DeferredToolCall,
  ): Promise<ConfirmationWaitResult> => {
    const now = clock();
    const ticketArgs = resolveTicketArgs(
      call.action.id,
      call.semanticArgs,
      turn.registry.typeCode,
      turn.ctx?.function ?? {},
    );
    const expiresAt = now + confirmationTtlMs;
    // 确认卡阶段只放未登记的占位票；真正的一次性凭证在 confirmPending(true) 通过
    // (uid, vin, epoch)、回合存活与 60s 未过期复检后才签发并立刻消费。
    const placeholderTicket: ConfirmationTicket = {
      ticketId: `pending:${newId('tkp')}`,
      uid: turn.binding.uid,
      vin: turn.binding.vin ?? '',
      commandId: call.action.id,
      argsHash: canonicalArgsHash(ticketArgs),
      issuedAt: now,
      expiresAt,
    };
    const snapshot = projectSnapshot(turn.ctx);
    const summary = `${call.action.label}（敏感操作，需用户确认；当前车况：${formatSnapshotSummary(snapshot)}）`;
    const pending: PendingConfirmation = {
      ticket: placeholderTicket,
      commandId: call.action.id,
      riskLevel: call.action.riskLevel,
      summary,
      args: clonePlain(ticketArgs) as Record<string, unknown>,
      createdAt: now,
      expiresAt,
    };
    let resolveWait!: (result: ConfirmationWaitResult) => void;
    const waitPromise = new Promise<ConfirmationWaitResult>((resolve) => {
      resolveWait = resolve;
    });
    const meta: PendingMeta = {
      ticketArgs,
      actionId: call.action.id,
      semanticArgs: call.semanticArgs,
      stepId: call.stepId,
      binding: turn.binding,
      expiresAt,
      timer: null,
      resolve: resolveWait,
      registry: turn.registry,
      turn,
    };
    // 先挂 pendingMeta 再 emit：同步订阅者若在 emit 中直接 confirmPending 也不会被忽略。
    pendingMeta = meta;
    state.pendingConfirmation = pending;
    state.status = 'awaiting_confirmation';
    emit();
    if (pendingMeta !== meta) return waitPromise;
    const remaining = Math.max(0, expiresAt - clock());
    meta.timer = schedule(() => {
      if (pendingMeta !== meta) return;
      pendingMeta = null;
      meta.timer = null;
      if (!sessionStore.isCurrent(meta.binding)) {
        state.pendingConfirmation = null;
        state.status = 'tool_running';
        emit();
        resolveWait({ kind: 'aborted' });
        return;
      }
      state.pendingConfirmation = null;
      state.status = 'tool_running';
      emit();
      resolveWait({ kind: 'expired' });
    }, remaining);
    maybeUnref(meta.timer, remaining);
    return waitPromise;
  };

  const recordToolResult = (
    turn: TurnState,
    stepId: string,
    toolCallId: string,
    callName: string,
    toolName: AiToolName,
    result: Record<string, unknown>,
    opts: {
      status: AiStepStatus['status'];
      errorCode?: AiErrorCode;
      resultText?: string;
      /** 车控动作已在 executeLowAction/executeSensitiveCall 内单一写点落步骤，避免重复覆写。 */
      skipStepUpdate?: boolean;
    } = {
      status: 'done',
    },
  ): ToolResultEntry => {
    const text = redactExact(opts.resultText ?? JSON.stringify(result), turn.config.apiKey);
    turn.currentToolBatch?.set(toolCallId, text);
    if (!opts.skipStepUpdate) {
      updateStep(turn, stepId, {
        status: opts.status,
        result: text,
        ...(opts.status === 'running' ? { endedAt: undefined } : { endedAt: clock() }),
        ...(opts.errorCode ? { errorCode: opts.errorCode } : {}),
      });
    }
    return {
      index: 0,
      callId: toolCallId,
      callName,
      stepId,
      toolName,
      result,
    };
  };

  const executeLowAction = async (
    turn: TurnState,
    call: DeferredToolCall | { stepId: string; action: RegisteredAction; semanticArgs: Record<string, unknown> },
  ): Promise<Record<string, unknown>> => {
    const binding = turn.binding;
    if (!binding.vin) {
      const reason = '当前未选择车辆，无法下发车控指令';
      updateStep(turn, call.stepId, {
        status: 'error',
        result: JSON.stringify({ ok: false, reason }),
        errorCode: 'blocked',
        endedAt: clock(),
      });
      return { ok: false, reason };
    }
    const auth: ControlAuthContext = {
      origin: 'agent',
      uid: binding.uid,
      vin: binding.vin,
    };
    const outcome = await executeVehicleAction({
      registry: turn.registry,
      actionId: call.action.id,
      args: call.semanticArgs,
      auth,
      expectedUid: binding.uid,
      expectedVin: binding.vin,
      expectedEpoch: binding.epoch,
      stepId: call.stepId,
      runtime: turn.runtime,
    });
    if (!sessionStore.isCurrent(binding) || turn.aborted) {
      return { ok: false, status: 'aborted', reason: '会话已切换，结果已丢弃' };
    }
    const result = { ...outcome.result };
    if (outcome.ok && outcome.status === 'dispatched_waiting' && outcome.pendingEntry) {
      updateStep(turn, call.stepId, {
        status: 'running',
        result: JSON.stringify(result),
        endedAt: undefined,
      });
      startSlowReport(turn, call.stepId, outcome.pendingEntry);
    } else if (!outcome.ok) {
      updateStep(turn, call.stepId, {
        status: 'error',
        result: JSON.stringify(result),
        errorCode: outcome.status === 'expired' ? 'confirmation_expired' : 'unknown',
        endedAt: clock(),
      });
    } else {
      updateStep(turn, call.stepId, {
        status: 'done',
        result: JSON.stringify(result),
        endedAt: clock(),
      });
    }
    return result;
  };

  const executeSensitiveCall = async (
    turn: TurnState,
    call: DeferredToolCall,
  ): Promise<Record<string, unknown>> => {
    const binding = turn.binding;
    if (!binding.vin) {
      const result = { ok: false, status: 'blocked', reason: '当前未选择车辆，无法下发车控指令' };
      updateStep(turn, call.stepId, {
        status: 'error',
        result: JSON.stringify(result),
        errorCode: 'blocked',
        endedAt: clock(),
      });
      return result;
    }
    state.status = 'awaiting_confirmation';
    const waited = await buildPendingConfirmation(turn, call);
    if (waited.kind === 'aborted' || turn.aborted || !sessionStore.isCurrent(binding)) {
      return { ok: false, status: 'aborted' };
    }
    if (waited.kind === 'cancelled') {
      const result = { ok: false, status: 'cancelled', reason: '用户已取消，未下发车辆指令' };
      updateStep(turn, call.stepId, {
        status: 'done',
        result: JSON.stringify(result),
        endedAt: clock(),
      });
      return result;
    }
    if (waited.kind === 'expired') {
      const result = { ok: false, status: 'expired', reason: '确认已超时（60 秒），未下发车辆指令' };
      updateStep(turn, call.stepId, {
        status: 'done',
        result: JSON.stringify(result),
        endedAt: clock(),
      });
      return result;
    }
    const outcome = waited.outcome;
    const result = { ...outcome.result };
    if (!outcome.ok) {
      updateStep(turn, call.stepId, {
        status: 'error',
        result: JSON.stringify(result),
        errorCode:
          outcome.status === 'expired'
            ? 'confirmation_expired'
            : outcome.status === 'blocked'
              ? 'blocked'
              : 'unknown',
        endedAt: clock(),
      });
    } else if (outcome.status === 'dispatched_waiting' && outcome.pendingEntry) {
      updateStep(turn, call.stepId, {
        status: 'running',
        result: JSON.stringify(result),
        endedAt: undefined,
      });
      startSlowReport(turn, call.stepId, outcome.pendingEntry);
    } else {
      updateStep(turn, call.stepId, {
        status: 'done',
        result: JSON.stringify(result),
        endedAt: clock(),
      });
    }
    return result;
  };

  const sendMessage = async (text: string): Promise<void> => {
    if (disposed) return;
    const content = typeof text === 'string' ? text.trim() : '';
    if (!content) return;
    // 新消息抢占旧回合：同步取消旧模型请求、挂起确认与慢回报订阅，并清掉旧确认卡，
    // 同时收敛旧对话中的悬空 tool_calls / 孤立 user，防止上一轮迟到回调污染新消息。
    if (activeTurn || pendingMeta) {
      const completedBatches = activeTurn?.completedToolBatches;
      const interruptedContent = closeStreamingMessages();
      abortActiveTurn('new-message');
      closeInterruptedConversation(interruptedContent, completedBatches);
    }
    state.pendingConfirmation = null;
    const turnId = ++turnSeq;
    let ctx: NormalizedVehicleContext | null = null;
    try {
      ctx = deps.vehicleContext ? await deps.vehicleContext() : null;
    } catch {
      ctx = null;
    }
    if (turnId !== turnSeq) return;
    if (ctx) {
      const desiredUid = ctx.uid || sessionStore.currentUid || 'local';
      ctx = { ...ctx, uid: desiredUid };
      const current = sessionStore.getBinding();
      if (current.uid !== desiredUid || current.vin !== ctx.vin) {
        sessionStore.setActiveVehicle(desiredUid, ctx.vin, 'init');
      }
    }
    if (turnId !== turnSeq) return;
    const binding = sessionStore.getBinding();

    // P1-3：摘要 + Key 必须来自同一配置版本（前后摘要严格一致且 Key 掩码匹配），
    // 任一不一致立即中止且 0 请求，绝不把 B 的 Key 交给 A。
    const readSummary = async (): Promise<AiConfigSummary> => {
      try {
        return deps.getConfigSummary ? await deps.getConfigSummary() : emptySummary();
      } catch {
        return emptySummary();
      }
    };
    const readKey = async (): Promise<string | null> => {
      try {
        return deps.getApiKey ? await deps.getApiKey() : null;
      } catch {
        return null;
      }
    };
    let snapshotRead: ConsistentConfigSnapshotResult;
    try {
      snapshotRead = await readConsistentConfigSnapshot(readSummary, readKey);
    } catch {
      snapshotRead = {
        ok: false,
        errorCode: 'not_configured',
        message: 'AI 配置已变更，请重新发起本轮对话',
      };
    }
    if (turnId !== turnSeq || !sessionStore.isCurrent(binding)) return;
    if (!snapshotRead.ok) {
      state.error = snapshotRead.errorCode;
      state.status = 'error';
      addAssistantNotice(snapshotRead.message);
      emit();
      return;
    }
    const summary = snapshotRead.summary;
    state.configSummary = summary;

    // 本轮配置/Key 只在入口读取一次；后续所有工具步骤复用同一来源快照，
    // 绝不在第 1 步用 A、第 2 步重读 B 的 Key 再发往 A。
    let configInput: AiRuntimeConfigInput | null = null;
    try {
      configInput = deps.getConfig ? await deps.getConfig() : null;
    } catch {
      configInput = null;
    }
    if (turnId !== turnSeq || !sessionStore.isCurrent(binding)) return;
    if (!configInput && (summary.configured || summary.baseUrl || summary.model)) {
      configInput = {
        providerId: summary.providerId,
        baseUrl: summary.baseUrl,
        model: summary.model,
        reasoningEffort: summary.reasoningEffort,
      };
    }
    const apiKey = snapshotRead.apiKey || (configInput?.apiKey ?? '').trim();
    if (apiKey && maskAiApiKey(apiKey) !== summary.maskedKey) {
      state.error = 'not_configured';
      state.status = 'error';
      addAssistantNotice('AI 配置已变更，请重新发起本轮对话');
      emit();
      return;
    }
    const configSnapshot: TurnConfigSnapshot = {
      providerId: configInput?.providerId,
      baseUrl: configInput?.baseUrl ?? '',
      model: configInput?.model ?? '',
      reasoningEffort: configInput?.reasoningEffort ?? 'none',
      apiKey,
      revision: '',
    };
    configSnapshot.revision = [
      configSnapshot.baseUrl,
      configSnapshot.model,
      configSnapshot.reasoningEffort,
      configSnapshot.apiKey,
    ].join('\u0000');

    const registry = registryFromContext(ctx, binding);
    if (ctx && registry.blocked) {
      // 老款 MONA / 无远程控制权限：不进入模型调用，直接给车主明确能力边界说明。
      state.messages.push({
        id: newId('m'),
        role: 'user',
        content,
        createdAt: clock(),
      });
      addAssistantNotice(registry.blockReason ?? '当前车型或账号暂不支持 AI 车控');
      state.status = 'done';
      state.error = null;
      emit();
      return;
    }
    const turn: TurnState = {
      id: turnId,
      binding,
      aborted: false,
      ctx,
      registry,
      runtime: null as unknown as VehicleToolRuntime,
      currentRequestId: null,
      assistantMessageId: null,
      config: configSnapshot,
      completedToolBatches: new WeakMap<object, Map<string, string>>(),
      currentToolBatch: null,
    };
    turn.runtime = buildRuntime(turn);
    activeTurn = turn;

    state.messages.push({
      id: newId('m'),
      role: 'user',
      content,
      createdAt: clock(),
    });
    conversation.push({ role: 'user', content });
    state.status = 'thinking';
    state.error = null;
    emit();

    let toolStepCount = 0;
    let round = 0;

    while (true) {
      if (!isTurnAlive(turn)) return;
      round += 1;
      const modelResult = await callModel(turn, registry, round);
      redactAssistantDraft(turn);
      if (!isTurnAlive(turn)) return;
      if (!modelResult.ok) {
        if (modelResult.errorCode === 'cancelled') {
          const interruptedContent = closeStreamingMessages();
          closeInterruptedConversation(interruptedContent, turn.completedToolBatches);
          state.status = 'stopped';
          emit();
          if (activeTurn === turn) activeTurn = null;
          return;
        }
        const err = modelResult.errorCode;
        const interruptedContent = closeStreamingMessages();
        closeInterruptedConversation(interruptedContent, turn.completedToolBatches);
        addAssistantNotice(`请求失败：${modelResult.errorMessage}`);
        state.error = err;
        state.status = 'error';
        emit();
        if (activeTurn === turn) activeTurn = null;
        return;
      }

      const finalContent = modelResult.content;
      finalizeAssistantMessage(turn, finalContent);
      if (finalContent || modelResult.toolCalls.length > 0) {
        const assistantMessage: OpenAiChatMessage = {
          role: 'assistant',
          content: finalContent || null,
          ...(modelResult.toolCalls.length > 0 ? { tool_calls: modelResult.toolCalls } : {}),
        };
        conversation.push(assistantMessage);
        if (modelResult.toolCalls.length > 0) {
          const batch = new Map<string, string>();
          turn.currentToolBatch = batch;
          turn.completedToolBatches.set(assistantMessage, batch);
        } else {
          turn.currentToolBatch = null;
        }
      }
      if (modelResult.toolCalls.length === 0) {
        if (!finalContent) {
          // 合法 200 JSON 但空正文/空工具：同样闭合孤立 user，避免下轮 system,user,user。
          closeInterruptedConversation('', turn.completedToolBatches);
        }
        state.status = 'done';
        emit();
        if (activeTurn === turn) activeTurn = null;
        return;
      }

      state.status = 'tool_running';
      emit();
      const remaining = Math.max(0, maxToolSteps - toolStepCount);
      const calls = modelResult.toolCalls;
      const executable = calls.slice(0, remaining);
      const skipped = calls.slice(remaining);
      toolStepCount += executable.length;

      const results = new Map<number, ToolResultEntry>();
      const deferredSensitive: DeferredToolCall[] = [];

      for (let i = 0; i < executable.length; i += 1) {
        if (!isTurnAlive(turn)) return;
        const call = executable[i]!;
        const rawName = call.function?.name ?? '';
        const toolName = asAiToolName(rawName);
        const stepId = newId('s');
        const parsed = parseToolArguments(call.function?.arguments ?? '');
        const step: AiStepStatus = {
          id: stepId,
          toolName: toolName ?? 'report_unsupported',
          status: 'running',
          args: parsed ? sanitizeArgsForDisplay(parsed) : { raw: call.function?.arguments ?? '' },
          startedAt: clock(),
        };
        state.steps.push(step);
        emit();

        if (!toolName) {
          const result = {
            ok: false,
            reason:
              rawName === 'redacted_call'
                ? '工具调用包含敏感信息，已拒绝执行'
                : '当前车型未配备/不支持该功能',
          };
          results.set(
            i,
            recordToolResult(turn, stepId, call.id, rawName, 'report_unsupported', result, {
              status: 'error',
              errorCode: 'blocked',
            }),
          );
          continue;
        }
        if (parsed === null) {
          const result = { ok: false, reason: '工具参数不是合法 JSON' };
          results.set(
            i,
            recordToolResult(turn, stepId, call.id, rawName, toolName, result, {
              status: 'error',
              errorCode: 'invalid_response',
            }),
          );
          continue;
        }

        if (toolName === 'get_vehicle_snapshot' || toolName === 'get_vehicle_capabilities') {
          if (registry.blocked) {
            const result = { ok: false, reason: registry.blockReason ?? '当前车型不支持' };
            results.set(
              i,
              recordToolResult(turn, stepId, call.id, rawName, toolName, result, {
                status: 'error',
                errorCode: 'blocked',
              }),
            );
            continue;
          }
          const read = executeReadOnlyTool(toolName, registry, turn.runtime);
          results.set(
            i,
            recordToolResult(turn, stepId, call.id, rawName, toolName, {
              ok: true,
              tool: toolName,
              data: read.data,
            }),
          );
          continue;
        }
        if (toolName === 'report_unsupported') {
          const feature =
            typeof parsed.feature === 'string' && parsed.feature.trim()
              ? parsed.feature.trim().slice(0, 80)
              : '';
          const message = feature
            ? `当前车型未配备/不支持该功能：${feature}`
            : '当前车型未配备/不支持该功能';
          results.set(
            i,
            recordToolResult(turn, stepId, call.id, rawName, toolName, {
              ok: true,
              reported: true,
              reason: '当前车型未配备/不支持该功能',
              message,
            }),
          );
          continue;
        }
        if (toolName === 'control_vehicle' || toolName === 'request_confirmation') {
          const resolved = registry.resolveControlAction(parsed);
          if (!resolved.ok) {
            const result = { ok: false, reason: resolved.reason };
            results.set(
              i,
              recordToolResult(turn, stepId, call.id, rawName, toolName, result, {
                status: 'error',
                errorCode: resolved.forbidden ? 'forbidden' : 'blocked',
              }),
            );
            continue;
          }
          if (resolved.action.riskLevel === 'sensitive') {
            deferredSensitive.push({
              index: i,
              call,
              stepId,
              action: resolved.action,
              semanticArgs: resolved.args,
            });
            continue;
          }
          if (toolName === 'request_confirmation') {
            const result = {
              ok: false,
              reason: '该动作无需确认，请直接调用 control_vehicle 执行',
            };
            results.set(
              i,
              recordToolResult(turn, stepId, call.id, rawName, toolName, result, {
                status: 'error',
                errorCode: 'blocked',
              }),
            );
            continue;
          }
          const result = await executeLowAction(turn, {
            stepId,
            action: resolved.action,
            semanticArgs: resolved.args,
          });
          if (!sessionStore.isCurrent(turn.binding) || turn.aborted) return;
          results.set(
            i,
            recordToolResult(turn, stepId, call.id, rawName, toolName, result, {
              status: stepStatusFromResult(result),
              ...(result.ok ? {} : { errorCode: errorCodeFromResult(result) }),
              skipStepUpdate: true,
            }),
          );
          continue;
        }
      }

      // 混合调用：同一步里的非敏感动作已推进；此时再依次挂起敏感动作确认卡。
      for (const pendingCall of deferredSensitive) {
        if (!isTurnAlive(turn)) return;
        const result = await executeSensitiveCall(turn, pendingCall);
        if (!sessionStore.isCurrent(turn.binding) || turn.aborted) return;
        if (result.status === 'aborted') return;
        results.set(
          pendingCall.index,
          recordToolResult(
            turn,
            pendingCall.stepId,
            pendingCall.call.id,
            pendingCall.call.function?.name ?? 'control_vehicle',
            asAiToolName(pendingCall.call.function?.name ?? '') ?? 'control_vehicle',
            result,
            {
              status: stepStatusFromResult(result),
              ...(result.ok ? {} : { errorCode: errorCodeFromResult(result) }),
              skipStepUpdate: true,
            },
          ),
        );
      }

      for (const call of skipped) {
        const rawName = call.function?.name ?? '';
        const toolName = asAiToolName(rawName) ?? 'report_unsupported';
        const stepId = newId('s-skip');
        const result = {
          ok: false,
          reason: `已达到单轮工具调用上限（${maxToolSteps} 步），未执行该调用`,
        };
        const entry: ToolResultEntry = {
          index: 0,
          callId: call.id,
          callName: rawName,
          stepId,
          toolName,
          result,
        };
        results.set(executable.length + skipped.indexOf(call), entry);
      }

      const ordered = [...results.entries()]
        .sort((a, b) => a[0] - b[0])
        .map(([, entry]) => entry);
      for (const entry of ordered) {
        const resultText = redactExact(JSON.stringify(entry.result), turn.config.apiKey);
        state.messages.push({
          id: newId('m'),
          role: 'tool',
          content: resultText,
          createdAt: clock(),
          toolName: entry.toolName,
          stepId: entry.stepId,
        });
        conversation.push({
          role: 'tool',
          tool_call_id: entry.callId,
          name: entry.callName,
          content: resultText,
        });
      }
      emit();

      if (toolStepCount >= maxToolSteps) {
        const convergence = `已达到单轮车控操作上限（${maxToolSteps} 步），部分步骤可能已执行、被拒绝、已取消或仍在等待确认；请先查看车况状态后再决定是否继续操作。`;
        const finishConvergence = (draftId: string | null = null): void => {
          if (draftId) {
            const index = state.messages.findIndex(
              (item) => item.id === draftId && item.role === 'assistant',
            );
            if (index >= 0) state.messages.splice(index, 1);
          }
          closeStreamingMessages();
          addAssistantNotice(convergence);
          conversation.push({ role: 'assistant', content: convergence });
          state.status = 'done';
          state.error = null;
          emit();
          if (activeTurn === turn) activeTurn = null;
        };
        // 模型还想继续第 6 步：不再给它调用机会，直接给车主收敛说明。
        if (skipped.length > 0) {
          finishConvergence();
          return;
        }
        // 合法跑满 5 步后，额外允许一次 `tools: []` 收尾模型调用，只总结不再执行工具。
        const closing = await callModel(turn, registry, round + 1, { noTools: true });
        const closingDraftId = turn.assistantMessageId;
        redactAssistantDraft(turn);
        if (!isTurnAlive(turn)) return;
        if (!closing.ok) {
          // 非用户主动 stop 的收尾取消/异常也必须彻底关流，并移除不可信的半截成功正文。
          if (closing.errorCode === 'cancelled' && turn.aborted) return;
          finishConvergence(closingDraftId);
          return;
        }
        // 收尾调用即使返回了正文，只要仍携带 tool_calls 也视为未完成收敛：强制关闭流并给中性说明。
        if (closing.toolCalls.length > 0) {
          finishConvergence(closingDraftId);
          return;
        }
        const closingText = closing.content.trim();
        if (closingText) {
          finalizeAssistantMessage(turn, closingText);
          conversation.push({ role: 'assistant', content: closingText });
          state.status = 'done';
          state.error = null;
          emit();
          if (activeTurn === turn) activeTurn = null;
          return;
        }
        finishConvergence();
        return;
      }
    }
  };

  const confirmPending = async (approve: boolean): Promise<void> => {
    const meta = pendingMeta;
    if (!state.pendingConfirmation || !meta) return;
    if (!sessionStore.isCurrent(meta.binding)) return;
    const now = clock();
    const turn = meta.turn;
    const current = sessionStore.getBinding();
    const sameBinding =
      current.uid === meta.binding.uid &&
      (current.vin ?? '') === (meta.binding.vin ?? '') &&
      current.epoch === meta.binding.epoch;
    clearPendingTimer(meta);
    meta.timer = null;
    pendingMeta = null;
    state.pendingConfirmation = null;
    state.status = 'tool_running';
    emit();
    if (!approve) {
      meta.resolve({ kind: 'cancelled' });
      return;
    }
    if (now >= meta.expiresAt) {
      meta.resolve({ kind: 'expired' });
      return;
    }
    if (!sameBinding || turn.aborted || activeTurn !== turn || !isTurnAlive(turn)) {
      meta.resolve({ kind: 'aborted' });
      return;
    }
    const binding = meta.binding;
    if (!binding.vin) {
      meta.resolve({ kind: 'aborted' });
      return;
    }
    const ctx = turn.runtime.getContext();
    if (!ctx || ctx.vin !== binding.vin) {
      meta.resolve({ kind: 'aborted' });
      return;
    }
    // 复检全部通过后才登记真实一次性凭证；executeVehicleAction 会在逻辑入口同步消费它。
    const ticket = issueConfirmationTicket({
      uid: binding.uid,
      vin: binding.vin,
      commandId: meta.actionId,
      args: meta.ticketArgs,
      now,
    });
    let outcome: VehicleActionOutcome;
    try {
      outcome = await executeVehicleAction({
        registry: meta.registry,
        actionId: meta.actionId,
        args: meta.semanticArgs,
        auth: {
          origin: 'agent',
          uid: binding.uid,
          vin: binding.vin,
          ticket,
        },
        expectedUid: binding.uid,
        expectedVin: binding.vin,
        expectedEpoch: binding.epoch,
        stepId: meta.stepId,
        runtime: turn.runtime,
      });
    } catch {
      const message = '车控执行异常，请稍后重试';
      outcome = {
        ok: false,
        actionId: meta.actionId,
        label: meta.actionId,
        riskLevel: 'sensitive',
        status: 'error',
        message,
        reason: message,
        result: {
          ok: false,
          status: 'error',
          action: meta.actionId,
          reason: message,
        },
      };
    }
    if (!sessionStore.isCurrent(binding) || turn.aborted || activeTurn !== turn) {
      meta.resolve({ kind: 'aborted' });
      return;
    }
    meta.resolve({ kind: 'confirmed', outcome });
  };

  const controller: AiController = {
    getState(): AiControllerState {
      return cloneState(state);
    },

    subscribe(listener: (next: AiControllerState) => void): () => void {
      listeners.add(listener);
      listener(cloneState(state));
      return () => {
        listeners.delete(listener);
      };
    },

    sendMessage,

    stop(): void {
      if (disposed) return;
      turnSeq += 1;
      const completedBatches = activeTurn?.completedToolBatches;
      const interruptedContent = closeStreamingMessages();
      abortActiveTurn('stop');
      closeInterruptedConversation(interruptedContent, completedBatches);
      state.pendingConfirmation = null;
      state.error = null;
      state.status = 'stopped';
      emit();
    },

    clearConversation(): void {
      if (disposed) return;
      sessionStore.clear('clear');
    },

    confirmPending,

    onVehicleChanged(vin: string | null): void {
      if (disposed) return;
      const normalized = typeof vin === 'string' && vin.trim() ? vin.trim() : null;
      turnSeq += 1;
      abortActiveTurn('vehicle-switch');
      clearConversationRuntime();
      conversation = [];
      state.status = 'idle';
      sessionStore.setActiveVehicle(
        sessionStore.currentUid,
        normalized,
        normalized ? 'vehicle-switch' : 'vehicle-clear',
      );
    },

    reset(): void {
      if (disposed) return;
      turnSeq += 1;
      abortActiveTurn('reset');
      clearConversationRuntime();
      state.status = 'idle';
      // 先清摘要再切会话：sessionStore 的 invalidate 回调会统一 emit 一次，
      // 避免先 emit 出旧摘要、再补一次新摘要的中间闪烁。
      state.configSummary = emptySummary();
      sessionStore.setActiveVehicle('', null, 'reset');
    },

    dispose(): void {
      if (disposed) return;
      disposed = true;
      turnSeq += 1;
      abortActiveTurn('dispose');
      clearConversationRuntime();
      state.status = 'idle';
      if (unsubSession) {
        unsubSession();
        unsubSession = null;
      }
      sessionStore.clear('dispose');
      listeners.clear();
    },
  };

  return controller;
}

function stepStatusFromResult(result: Record<string, unknown>): AiStepStatus['status'] {
  if (result.ok === true) {
    if (result.status === 'dispatched_waiting') return 'running';
    return 'done';
  }
  if (result.status === 'cancelled') return 'done';
  return 'error';
}

function errorCodeFromResult(result: Record<string, unknown>): AiErrorCode {
  const status = result.status;
  if (status === 'expired') return 'confirmation_expired';
  if (status === 'cancelled') return 'cancelled';
  if (status === 'blocked') return 'blocked';
  return 'unknown';
}
