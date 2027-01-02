/**
 * AI 定时任务后台执行器（Issue #64）。
 *
 * 无界面复用 `createToolEngine` + `openAiClient.streamChat` + 隐私脱敏层：
 * - 主动 `sessionStore.init()` 建连，relogin / anonymous / cloudOffline 跳过；
 * - 锁死 `maxToolSteps = 3`、总预算 75s（剩余 <15s 中断并记录超时）；
 * - 单飞防重入、默认冷却 5min、日配额封顶、slot 幂等；
 * - L2 高敏 6 项按三档策略拦截：deny / rules_only 下 AI 试图调用即严禁自动签票，
 *   立即中断写入并返回 needs_confirmation 通知负载；policy=all 才允许一次性放行；
 * - 写前瞬时网络/429 最多指数退避重试 2 次；auth/not_configured/forbidden/
 *   needs_confirmation 与写后失败绝不重试；
 * - 全量依赖注入，物理出口可替换，绝不触碰原生调度实现。
 */
import type {
  AiConfigSummary,
  AiController,
  AiControllerState,
  PendingConfirmation,
} from '@xpeng/protocol/src/ai-contracts.ts';
import {
  SCHEDULE_BUDGET_MS,
  SCHEDULE_MAX_TOOL_STEPS,
  normalizePileMac,
  normalizeSchedulePolicy,
  type AgentScheduleTask,
  type ScheduleControlAuth,
  type ScheduleHeadlessPayload,
  type SchedulePolicy,
  type ScheduleRunLog,
  type ScheduleRunStatus,
  type ScheduleRunStep,
  type ScheduleTask,
  type ScheduleTaskRunResult,
  type ScheduleTriggerSource,
} from '@xpeng/protocol/src/schedule-contracts.ts';
import type { VehicleStatus } from '@xpeng/protocol/src/vehicles.ts';
import {
  createOpenAiClient,
  type OpenAiClient,
  type OpenAiClientDeps,
  type OpenAiRuntimeConfig,
} from './openai-client.ts';
import {
  createToolEngine,
  type AiRuntimeConfigInput,
  type ToolEngineDeps,
} from './tool-engine.ts';
import { AiSessionStore } from './ai-session-store.ts';
import {
  normalizeVehicleContext,
  describePileError,
  type ExecuteVehicleActionInput,
  type NormalizedVehicleContext,
  type RemoteStartRuntimeConfig,
  type SchedulePileRunner,
} from './vehicle-tools.ts';
import { buildToolRegistry } from './tool-registry.ts';
import { classifyScheduleRisk } from '@xpeng/protocol/src/ai-control-gate.ts';
import {
  evaluateScheduleGuards,
  type ScheduleGuardDeps,
  type ScheduleGuardReport,
} from '../schedule-guards.ts';
import {
  appendScheduleLogSafely,
  buildScheduleRunLog,
  checkScheduleCooldownAndQuota,
  classifyScheduleFailure,
  ensureScheduleSession,
  isRetryablePreWriteFailure,
  notifyScheduleOutcome,
  resolveScheduleEngineStore,
  retrySchedulePreWrite,
  sanitizeScheduleDetail,
  SCHEDULE_BUDGET_TIMEOUT_CODE,
  SCHEDULE_PREWRITE_RETRY_DELAYS_MS,
  type ScheduleEngineStore,
  type ScheduleNotificationPayload,
  type ScheduleNotifier,
  type ScheduleRuleActionPlan,
  type ScheduleRuleRunOptions,
  type ScheduleRuleRunOutcome,
  type ScheduleSessionStoreLike,
  type ScheduleSingleFlightLock,
  type ScheduleVehicleContext,
} from '../schedule-rule-engine.ts';

const MIN_REMAINING_BUDGET_MS = 15_000;

const SCHEDULE_HEADLESS_SYSTEM_PROMPT = [
  '你是小鹏汽车 App 的后台定时任务执行助手，用简洁中文完成车主预先设定的任务。',
  '只能依据工具返回的脱敏车况与能力目录行动，禁止编造车辆状态或夸大已执行动作。',
  '车控动作必须通过 control_vehicle 工具发起；当前车型未配备的功能要明确说明不支持，可调用 report_unsupported。',
  '蓝牙私桩说明：已绑定常用私桩（可在「车控 → 连接充电桩」保存）时，可直接用 pile.start 启动充电、pile.stop 停止充电；未绑定时必须引导用户前往「车控 → 连接充电桩」保存常用私桩后再试。除直线召唤（summon.*）永久禁止外，不得把蓝牙私桩视为禁区。',
  '后台执行没有前端弹窗：高敏动作严格由当前定时任务安全策略裁决，严禁伪造用户确认或绕过授权；策略禁止时必须停止并说明需要用户确认。',
  '只读感知工具分工：get_app_and_device_context 读取本地时间、网络类型、电量、蓝牙/MQTT/BLE 状态与脱敏多车列表；get_location_context 读取车/手机位置、常用地点与中文地址；get_wifi_context 读取当前 Wi-Fi 名称；get_weather_context 查询室外温度、体感、天气现象、湿度、降水概率与风速。',
  '当用户询问位置、Wi-Fi 或室外温度/天气但对应隐私工具当前不可用或开关未开启时，要清晰说明原因并停止，严禁猜测或编造位置、SSID 与天气。',
  '单轮最多执行 3 步工具调用；达到上限后应停止继续调用，并清晰说明当前进展。',
].join('\n');

export interface ScheduleAgentRunnerDeps {
  store?: Partial<ScheduleEngineStore>;
  /** 可选的共享单飞锁（由运行时在 rule / agent 引擎间共享）。 */
  inFlightLock?: ScheduleSingleFlightLock;
  sessionStore?: ScheduleSessionStoreLike;
  getSessionState?: () => unknown | Promise<unknown>;
  isCloudOffline?: () => boolean | Promise<boolean>;
  clock?: () => number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  retryBaseDelayMs?: number;
  setTimeout?: (fn: () => void, ms: number) => unknown;
  clearTimeout?: (handle: unknown) => void;
  commandTimeoutMs?: number;
  streamTimeoutMs?: number;
  systemPrompt?: string;
  carLink?: {
    send?: (def: Parameters<NonNullable<ToolEngineDeps['sendCommand']>>[0], timeoutMs?: number, auth?: Parameters<NonNullable<ToolEngineDeps['sendCommand']>>[2]) => Promise<unknown> | unknown;
    linkState?: string;
    vin?: string | null;
  };
  sendCommand?: ToolEngineDeps['sendCommand'];
  bleLink?: unknown;
  bleWrite?: ToolEngineDeps['bleWrite'];
  executePreparedV2?: ToolEngineDeps['executePreparedV2'];
  remoteStart?: RemoteStartRuntimeConfig;
  executeRemoteStart?: ToolEngineDeps['executeRemoteStart'];
  pileRunner?: SchedulePileRunner;
  notifier?: ScheduleNotifier;
  guardsDeps?: ScheduleGuardDeps;
  weatherClient?: ScheduleGuardDeps['weatherClient'];
  openAiClient?: OpenAiClient;
  openAiClientDeps?: OpenAiClientDeps;
  getConfigSummary?: () => Promise<AiConfigSummary>;
  getApiKey?: () => Promise<string | null>;
  getConfig?: () => Promise<AiRuntimeConfigInput | null>;
  getPrivacySettings?: ToolEngineDeps['getPrivacySettings'];
  contextTools?: ToolEngineDeps['contextTools'];
  vehicleContext?: () =>
    | NormalizedVehicleContext
    | unknown
    | null
    | Promise<NormalizedVehicleContext | unknown | null>;
  getVehicleContext?: (preferred?: { vin?: string; uid?: string }) =>
    | NormalizedVehicleContext
    | unknown
    | null
    | Promise<NormalizedVehicleContext | unknown | null>;
  getVehicleStatus?: () => VehicleStatus | null;
  getLastStatusAt?: () => number | null;
  getRemoteStartRemainingSec?: () => number | null;
  boundPileMac?: string | null;
}

export interface ScheduleAgentDryRunResult extends ScheduleTaskRunResult {
  dryRun: true;
  taskId: string;
  slot: string;
  wouldRun: boolean;
  policy: SchedulePolicy;
  guards: ScheduleGuardReport;
  prompt: string;
  availableActions: ScheduleRuleActionPlan[];
  plannedCommands: string[];
  summary: string;
  skippedReason?: string;
  errorCode?: string;
  pendingAction?: string;
}

export interface ScheduleAgentRunOutcome extends ScheduleTaskRunResult {
  taskId: string;
  slot: string;
  dryRun?: false;
  steps: ScheduleRunStep[];
  guards?: ScheduleGuardReport;
  log?: ScheduleRunLog;
  timeout?: boolean;
  pendingAction?: string;
  skippedReason?: string;
  summary?: string;
}

export interface ScheduleAgentRunner {
  runTask(payload: ScheduleHeadlessPayload): Promise<ScheduleAgentRunOutcome>;
  executeTask(task: AgentScheduleTask, options?: ScheduleRuleRunOptions): Promise<ScheduleAgentRunOutcome>;
  dryRunAgentTask(task: AgentScheduleTask, options?: ScheduleRuleRunOptions): Promise<ScheduleAgentDryRunResult>;
}

interface LazyAiConfigStore {
  getConfigSummary(): Promise<AiConfigSummary>;
  getApiKey(): Promise<string | null>;
  getPrivacySettings?(): Promise<unknown>;
}

function lazyAiConfigStore(): LazyAiConfigStore | null {
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const mod = require('../ai-config-store') as { aiConfigStore?: LazyAiConfigStore };
    return mod?.aiConfigStore ?? null;
  } catch {
    return null;
  }
}

function resolveClock(deps: Pick<ScheduleAgentRunnerDeps, 'clock' | 'now'>): () => number {
  if (typeof deps.now === 'function') return deps.now;
  if (typeof deps.clock === 'function') return deps.clock;
  return () => Date.now();
}

function resolveSleep(deps: Pick<ScheduleAgentRunnerDeps, 'sleep'>): (ms: number) => Promise<void> {
  if (typeof deps.sleep === 'function') return deps.sleep;
  return (ms) => new Promise((resolve) => setTimeout(resolve, ms));
}

function normalizeRunContext(
  raw: unknown,
  task: AgentScheduleTask,
  boundPileMac: string | null,
): NormalizedVehicleContext | null {
  if (!raw) return null;
  const maybeNormalized =
    raw && typeof raw === 'object' && 'vehicleTypeCode' in raw && 'equipment' in raw
      ? (raw as NormalizedVehicleContext)
      : normalizeVehicleContext(raw, task.uid);
  if (!maybeNormalized) return null;
  return {
    ...maybeNormalized,
    uid: task.uid,
    vin: task.vin,
    boundPileMac,
  };
}

function mapAiStepsToRunSteps(
  state: AiControllerState | null,
  fallbackDetail?: string,
): ScheduleRunStep[] {
  if (!state || !Array.isArray(state.steps)) {
    return fallbackDetail ? [{ commandId: 'agent', status: 'failed', detail: sanitizeScheduleDetail(fallbackDetail) }] : [];
  }
  return state.steps.map((step) => {
    const args = step.args ?? {};
    const commandIdRaw =
      (typeof args.commandId === 'string' && args.commandId) ||
      (typeof args.actionId === 'string' && args.actionId) ||
      (typeof args.tool === 'string' && args.tool) ||
      step.toolName ||
      step.id;
    const status: ScheduleRunStep['status'] =
      step.status === 'done'
        ? 'success'
        : step.status === 'error'
          ? 'failed'
          : step.status === 'running'
            ? 'failed'
            : 'pending';
    return {
      commandId: String(commandIdRaw || 'agent').slice(0, 80),
      status,
      ...(step.result ? { detail: sanitizeScheduleDetail(step.result) } : {}),
      ...(step.status === 'error' && step.errorCode ? { detail: sanitizeScheduleDetail(step.errorCode) } : {}),
    };
  });
}

function failureCodeFromMessage(message: string): string {
  const kind = classifyScheduleFailure(message);
  if (kind === 'forbidden') return 'forbidden';
  if (kind === 'needs_confirmation') return 'needs_confirmation';
  if (kind === 'auth') return 'auth';
  if (kind === 'rate_limited') return 'E_RATE_LIMITED';
  if (kind === 'network') return 'E_NETWORK';
  if (kind === 'not_configured') return 'not_configured';
  return 'E_COMMAND_FAILED';
}

async function executeAgentTaskInternal(
  task: AgentScheduleTask,
  store: ScheduleEngineStore,
  deps: ScheduleAgentRunnerDeps,
  options: ScheduleRuleRunOptions,
  dryRun: boolean,
): Promise<ScheduleAgentRunOutcome | ScheduleAgentDryRunResult> {
  const clock = resolveClock(deps);
  const sleep = resolveSleep(deps);
  const now = options.now ?? clock();
  const startedAt = now;
  const slot =
    typeof options.slot === 'string' && options.slot.trim() ? options.slot.trim() : `manual:${now}`;
  const triggerSource: ScheduleTriggerSource = options.triggerSource ?? 'alarm';
  const triggerId =
    typeof options.triggerId === 'string' && options.triggerId.trim()
      ? options.triggerId.trim()
      : undefined;
  let policy: SchedulePolicy = 'deny';
  try {
    policy = normalizeSchedulePolicy(await store.getPolicy());
  } catch {
    policy = 'deny';
  }
  let boundPileMac: string | null = null;
  try {
    boundPileMac = normalizePileMac((await store.getBoundPileMac()) ?? deps.boundPileMac ?? null);
  } catch {
    boundPileMac = normalizePileMac(deps.boundPileMac ?? null);
  }
  const guardsDeps: ScheduleGuardDeps = deps.guardsDeps ?? {
    ...(deps.weatherClient ? { weatherClient: deps.weatherClient } : {}),
  };

  const finish = async (
    status: ScheduleRunStatus,
    message: string,
    extra: {
      steps?: ScheduleRunStep[];
      skippedReason?: string;
      errorCode?: string;
      pendingAction?: string;
      pendingActionArgs?: Record<string, unknown>;
      guards?: ScheduleGuardReport;
      timeout?: boolean;
      summary?: string;
      dryRun?: false;
    } = {},
  ): Promise<ScheduleAgentRunOutcome> => {
    const steps = extra.steps ?? [];
    const durationMs = Math.max(0, clock() - startedAt);
    const summary = extra.summary ?? message;
    let log: ScheduleRunLog | undefined;
    if (!dryRun) {
      log = buildScheduleRunLog({
        task,
        triggerSource,
        slot,
        ...(triggerId ? { triggerId } : {}),
        status,
        steps,
        durationMs,
        summary,
        createdAt: now,
        ...(extra.skippedReason ? { skippedReason: extra.skippedReason } : {}),
        ...(extra.errorCode ? { errorCode: extra.errorCode } : {}),
        ...(extra.pendingAction ? { pendingAction: extra.pendingAction } : {}),
        ...(extra.pendingActionArgs ? { pendingActionArgs: extra.pendingActionArgs } : {}),
      });
      const persisted = await appendScheduleLogSafely(store, log);
      if (persisted) log = persisted;
      await notifyScheduleOutcome(deps.notifier, task, {
        status,
        summary,
        ...(extra.skippedReason ? { skippedReason: extra.skippedReason } : {}),
        ...(extra.errorCode ? { errorCode: extra.errorCode } : {}),
        ...(extra.pendingAction ? { pendingAction: extra.pendingAction } : {}),
        ...(log ? { logId: log.id } : {}),
      });
    }
    return {
      ok: status === 'success' || status === 'skipped',
      status,
      taskId: task.id,
      slot,
      dryRun: false,
      steps,
      ...(extra.guards ? { guards: extra.guards } : {}),
      ...(log ? { log } : {}),
      ...(extra.timeout ? { timeout: true } : {}),
      ...(extra.pendingAction ? { pendingAction: extra.pendingAction } : {}),
      ...(extra.skippedReason || message ? { message: extra.skippedReason ?? message } : {}),
      ...(extra.errorCode ? { errorCode: extra.errorCode } : {}),
      summary,
    };
  };

  if (!dryRun && task.enabled === false) {
    const message = '定时任务已停用，已跳过';
    return finish('skipped', message, { errorCode: 'E_DISABLED', skippedReason: message });
  }

  let sessionFailure = null as Awaited<ReturnType<typeof ensureScheduleSession>> | null;
  if (!dryRun) {
    sessionFailure = await ensureScheduleSession(
      deps as unknown as Parameters<typeof ensureScheduleSession>[0],
    );
    if (!sessionFailure.ok) {
      const message = sessionFailure.message ?? '会话不可用，已跳过定时任务';
      return finish('skipped', message, {
        errorCode: sessionFailure.errorCode,
        skippedReason: message,
      });
    }
  }

  let preResolvedCtx: NormalizedVehicleContext | null | undefined;
  let guardReport: ScheduleGuardReport;
  try {
    guardReport = await retrySchedulePreWrite(
      async () => evaluateScheduleGuards(task.guards, guardsDeps),
      deps,
    );
  } catch (error) {
    const message = `读取前置条件失败：${sanitizeScheduleDetail(error)}`;
    if (dryRun) {
      return {
        dryRun: true,
        ok: false,
        status: 'failed',
        taskId: task.id,
        slot,
        wouldRun: false,
        policy,
        guards: {
          ok: false,
          skippedReason: message,
          warnings: [message],
          violations: [{ code: 'guard_error', guard: 'guards', message }],
          evaluated: [],
          snapshot: {
            vehicleBatteryPercent: null,
            vehicleOnline: null,
            pileConnected: null,
            outsideTempC: null,
            weatherText: null,
            precipitationProbabilityPercent: null,
            phoneBatteryPercent: null,
            phoneCharging: null,
            networkTransport: null,
            wifiConnected: null,
            matchedPlace: null,
          },
        },
        prompt: task.prompt,
        availableActions: [],
        plannedCommands: [],
        skippedReason: message,
        errorCode: 'E_GUARD_LOAD',
        message,
        summary: message,
      };
    }
    return finish('failed', message, { errorCode: 'E_GUARD_LOAD', skippedReason: message });
  }

  if (!guardReport.ok) {
    const reason = guardReport.skippedReason ?? '前置条件不满足，已跳过本定时任务';
    if (dryRun) {
      return {
        dryRun: true,
        ok: false,
        status: 'skipped',
        taskId: task.id,
        slot,
        wouldRun: false,
        policy,
        guards: guardReport,
        prompt: task.prompt,
        availableActions: [],
        plannedCommands: [],
        skippedReason: reason,
        errorCode: 'E_GUARD_FAILED',
        message: reason,
        summary: reason,
      };
    }
    return finish('skipped', reason, {
      guards: guardReport,
      skippedReason: reason,
      errorCode: 'E_GUARD_FAILED',
    });
  }

  let initialCtx: NormalizedVehicleContext | null = null;
  try {
    const contextProvider = deps.getVehicleContext ?? deps.vehicleContext;
    if (contextProvider) {
      initialCtx = normalizeRunContext(
        await contextProvider({ vin: task.vin, uid: task.uid }),
        task,
        boundPileMac,
      );
    }
  } catch {
    initialCtx = null;
  }
  preResolvedCtx = initialCtx;
  if (!initialCtx) {
    const message = '未获取到车辆上下文，无法执行 AI 定时任务';
    if (dryRun) {
      return {
        dryRun: true,
        ok: false,
        status: 'failed',
        taskId: task.id,
        slot,
        wouldRun: false,
        policy,
        guards: guardReport,
        prompt: task.prompt,
        availableActions: [],
        plannedCommands: [],
        skippedReason: message,
        errorCode: 'E_VEHICLE_CONTEXT',
        message,
        summary: message,
      };
    }
    return finish('failed', message, {
      guards: guardReport,
      skippedReason: message,
      errorCode: 'E_VEHICLE_CONTEXT',
    });
  }

  if (dryRun) {
    const ctx = initialCtx;
    let availableActions: ScheduleRuleActionPlan[] = [];
    if (ctx) {
      const registry = buildToolRegistry({
        vehicle: {
          vin: ctx.vin,
          vehicleTypeCode: ctx.vehicleTypeCode,
          function: ctx.function,
          equipment: ctx.equipment,
          permissions: ctx.permissions as never,
        },
        isOwner: ctx.isOwner,
        now,
        privacy: { allowLocation: false, allowWifi: false },
        origin: 'schedule',
        boundPileMac,
      });
      availableActions = registry.actions.map((action) => {
        const risk = classifyScheduleRisk(action.id, policy, 'agent', { boundPileMac });
        return {
          commandId: action.id,
          label: action.label,
          riskLevel: risk,
          requiresGrant: risk === 'sensitive',
          status: risk === 'forbidden' ? 'forbidden' : 'allowed',
        };
      });
    }
    const sensitive = availableActions.filter((action) => action.requiresGrant);
    const commands = availableActions.map((action) => action.commandId);
    const summary = `模拟试跑通过：AI 将受控执行，最多 ${SCHEDULE_MAX_TOOL_STEPS} 步、预算 ${SCHEDULE_BUDGET_MS / 1000}s${
      commands.length > 0 ? `；可用动作：${commands.join('、')}` : ''
    }${sensitive.length > 0 ? `；高敏动作 ${sensitive.map((a) => a.commandId).join('/')} 在 ${policy} 策略下拦截` : ''}`;
    return {
      dryRun: true,
      ok: true,
      status: 'success',
      taskId: task.id,
      slot,
      wouldRun: true,
      policy,
      guards: guardReport,
      prompt: task.prompt,
      availableActions,
      plannedCommands: availableActions
        .filter((action) => action.status === 'allowed')
        .map((action) => action.commandId),
      message: summary,
      summary,
    };
  }

  // AI 助手路径不读取用户配置的 conditionExpr（仅保留既有 legacy guards 兼容语义）。
  const quota = await checkScheduleCooldownAndQuota(store, task, now, triggerId);
  if (quota.skip) {
    const reason = quota.reason ?? '冷却中或今日配额已用尽，已跳过本定时任务';
    return finish('skipped', reason, {
      guards: guardReport,
      skippedReason: reason,
      errorCode: quota.errorCode ?? 'E_QUOTA',
    });
  }
  let claimed = false;
  try {
    claimed = await store.claimSlot({
      taskId: task.id,
      slot,
      vin: task.vin,
      ...(triggerId ? { triggerId } : {}),
    });
  } catch (error) {
    return finish('failed', `认领执行槽位失败：${sanitizeScheduleDetail(error)}`, {
      guards: guardReport,
      errorCode: 'E_SLOT_CLAIM',
    });
  }
  if (!claimed) {
    const reason = '该时间槽已执行，已跳过重复触发';
    return finish('skipped', reason, {
      guards: guardReport,
      skippedReason: reason,
      errorCode: 'E_SLOT_CLAIMED',
    });
  }

  const remainingBudget = () => SCHEDULE_BUDGET_MS - (clock() - startedAt);
  const lazyStore = lazyAiConfigStore();
  const getConfigSummary: ToolEngineDeps['getConfigSummary'] =
    deps.getConfigSummary ??
    (lazyStore ? () => lazyStore.getConfigSummary() : undefined);
  const getApiKey: ToolEngineDeps['getApiKey'] =
    deps.getApiKey ?? (lazyStore ? () => lazyStore.getApiKey() : undefined);
  const getPrivacySettings: ToolEngineDeps['getPrivacySettings'] =
    deps.getPrivacySettings ??
    (lazyStore?.getPrivacySettings
      ? () => lazyStore.getPrivacySettings!() as ReturnType<NonNullable<ToolEngineDeps['getPrivacySettings']>>
      : undefined);

  const provider = deps.getVehicleContext ?? deps.vehicleContext;
  const resolveVehicleContext = async (): Promise<NormalizedVehicleContext | null> => {
    if (preResolvedCtx !== undefined) return preResolvedCtx;
    if (!provider) return null;
    try {
      const raw = await provider({ vin: task.vin, uid: task.uid });
      return normalizeRunContext(raw, task, boundPileMac);
    } catch {
      return null;
    }
  };

  let lastOutcome: ScheduleAgentRunOutcome | null = null;
  let attempts = 0;
  let baseDelay =
    typeof deps.retryBaseDelayMs === 'number' &&
    Number.isFinite(deps.retryBaseDelayMs) &&
    deps.retryBaseDelayMs >= 0
      ? deps.retryBaseDelayMs
      : SCHEDULE_PREWRITE_RETRY_DELAYS_MS[0];

  while (attempts <= 2) {
    if (remainingBudget() <= MIN_REMAINING_BUDGET_MS) {
      const message = `剩余执行预算不足（${Math.max(0, Math.floor(remainingBudget() / 1000))} 秒），已主动中断并记录超时`;
      return finish('failed', message, {
        guards: guardReport,
        errorCode: SCHEDULE_BUDGET_TIMEOUT_CODE,
        timeout: true,
        skippedReason: message,
      });
    }

    let writeAttempted = false;
    let budgetInterrupted = false;
    let lastActionFailure: { commandId: string; message: string } | null = null;
    let pendingSeen: PendingConfirmation | null = null;
    let abortedByPolicy = false;
    let budgetTimedOut = false;
    let stateSnapshot: AiControllerState | null = null;
    let controller: AiController | null = null;
    let watchdog: unknown = null;
    const scheduleSetTimeout =
      deps.setTimeout ?? ((fn: () => void, ms: number) => setTimeout(fn, ms));
    const scheduleClearTimeout =
      deps.clearTimeout ??
      ((handle: unknown) => clearTimeout(handle as ReturnType<typeof setTimeout>));

    const checkBudgetBeforeWrite = (): string | null => {
      if (remainingBudget() > MIN_REMAINING_BUDGET_MS) return null;
      budgetInterrupted = true;
      try {
        controller?.stop();
      } catch {
        // ignore
      }
      return '剩余执行预算不足，已中断定时任务';
    };

    const wrappedSendCommand: NonNullable<ToolEngineDeps['sendCommand']> | undefined = (() => {
      const rawSend = (deps.sendCommand ?? deps.carLink?.send) as
        | ToolEngineDeps['sendCommand']
        | undefined;
      if (!rawSend) return undefined;
      return async (def, timeoutMs, auth) => {
        const budgetError = checkBudgetBeforeWrite();
        if (budgetError) {
          return { ok: false, msgId: '', error: budgetError };
        }
        writeAttempted = true;
        try {
          const result = await rawSend(def, timeoutMs, auth);
          const rec = result && typeof result === 'object' ? (result as { ok?: boolean; error?: string }) : null;
          if (rec && rec.ok === false) {
            lastActionFailure = {
              commandId: def.id,
              message: rec.error ?? '指令下发失败',
            };
          }
          return result;
        } catch (error) {
          lastActionFailure = {
            commandId: def.id,
            message: sanitizeScheduleDetail(error),
          };
          throw error;
        }
      };
    })();

    const wrappedPileRunner: SchedulePileRunner | undefined = deps.pileRunner
      ? async (request) => {
          const budgetError = checkBudgetBeforeWrite();
          if (budgetError) {
            lastActionFailure = { commandId: `pile.${request.action}`, message: budgetError };
            throw new Error(budgetError);
          }
          writeAttempted = true;
          try {
            return await deps.pileRunner!(request);
          } catch (error) {
            const mapped = describePileError(error, request.action);
            lastActionFailure = {
              commandId: `pile.${request.action}`,
              message: mapped.message,
            };
            throw error;
          }
        }
      : undefined;

    const wrappedExecutePreparedV2: ToolEngineDeps['executePreparedV2'] = deps.executePreparedV2
      ? async (...args) => {
          const budgetError = checkBudgetBeforeWrite();
          if (budgetError) {
            lastActionFailure = { commandId: args[3] ?? 'ble', message: budgetError };
            throw new Error(budgetError);
          }
          writeAttempted = true;
          try {
            return await deps.executePreparedV2!(...args);
          } catch (error) {
            lastActionFailure = {
              commandId: args[3] ?? 'ble',
              message: sanitizeScheduleDetail(error),
            };
            throw error;
          }
        }
      : undefined;

    const wrappedBleWrite: ToolEngineDeps['bleWrite'] = deps.bleWrite
      ? async (request) => {
          const budgetError = checkBudgetBeforeWrite();
          if (budgetError) {
            lastActionFailure = { commandId: request.commandId, message: budgetError };
            throw new Error(budgetError);
          }
          writeAttempted = true;
          try {
            return await deps.bleWrite!(request);
          } catch (error) {
            lastActionFailure = {
              commandId: request.commandId,
              message: sanitizeScheduleDetail(error),
            };
            throw error;
          }
        }
      : undefined;

    const wrappedRemoteStart = deps.remoteStart
      ? {
          ...deps.remoteStart,
          ...(deps.remoteStart.sendCommand
            ? {
                sendCommand: async (
                  command: Parameters<NonNullable<NonNullable<ScheduleAgentRunnerDeps['remoteStart']>['sendCommand']>>[0],
                  timeoutMs?: number,
                  auth?: Parameters<NonNullable<NonNullable<ScheduleAgentRunnerDeps['remoteStart']>['sendCommand']>>[2],
                ) => {
                  const budgetError = checkBudgetBeforeWrite();
                  if (budgetError) {
                    return { ok: false, msgId: '', error: budgetError };
                  }
                  writeAttempted = true;
                  try {
                    const result = await deps.remoteStart!.sendCommand!(command, timeoutMs, auth);
                    const rec =
                      result && typeof result === 'object'
                        ? (result as { ok?: boolean; error?: string })
                        : null;
                    if (rec && rec.ok === false) {
                      lastActionFailure = {
                        commandId: 'remote.start',
                        message: rec.error ?? '远程启动失败',
                      };
                    }
                    return result;
                  } catch (error) {
                    lastActionFailure = {
                      commandId: 'remote.start',
                      message: sanitizeScheduleDetail(error),
                    };
                    throw error;
                  }
                },
              }
            : {}),
        }
      : undefined;

    const wrappedExecuteRemoteStart: ToolEngineDeps['executeRemoteStart'] = deps.executeRemoteStart
      ? async (input) => {
          const budgetError = checkBudgetBeforeWrite();
          if (budgetError) {
            return { ok: false, message: budgetError };
          }
          writeAttempted = true;
          try {
            const result = await deps.executeRemoteStart!(input);
            if (!result || result.ok !== true) {
              lastActionFailure = {
                commandId: 'remote.start',
                message: result?.message ?? '远程启动失败',
              };
            }
            return result;
          } catch (error) {
            lastActionFailure = {
              commandId: 'remote.start',
              message: sanitizeScheduleDetail(error),
            };
            throw error;
          }
        }
      : undefined;

    try {
      const sessionStore = new AiSessionStore({ uid: task.uid, vin: task.vin });
      const client = deps.openAiClient ?? createOpenAiClient(deps.openAiClientDeps);
      controller = createToolEngine({
        sessionStore,
        openAiClient: client,
        clock,
        setTimeout: deps.setTimeout,
        clearTimeout: deps.clearTimeout,
        maxToolSteps: SCHEDULE_MAX_TOOL_STEPS,
        confirmationTtlMs: 60_000,
        commandTimeoutMs: Math.min(deps.commandTimeoutMs ?? 20_000, 20_000),
        streamTimeoutMs: deps.streamTimeoutMs ?? SCHEDULE_BUDGET_MS,
        systemPrompt: deps.systemPrompt ?? SCHEDULE_HEADLESS_SYSTEM_PROMPT,
        getConfigSummary,
        getApiKey,
        getConfig: deps.getConfig,
        vehicleContext: resolveVehicleContext,
        getVehicleStatus: deps.getVehicleStatus,
        getLastStatusAt: deps.getLastStatusAt,
        getRemoteStartRemainingSec: deps.getRemoteStartRemainingSec,
        getPrivacySettings,
        contextTools: deps.contextTools as ToolEngineDeps['contextTools'],
        sendCommand: wrappedSendCommand,
        bleWrite: wrappedBleWrite,
        executePreparedV2: wrappedExecutePreparedV2,
        remoteStart: wrappedRemoteStart,
        executeRemoteStart: wrappedExecuteRemoteStart,
        controlOrigin: 'schedule',
        schedulePolicy: policy,
        getScheduleEpoch: async () => {
          // 读取失败/非法值直接抛错，由 tool-engine fail-closed 拒绝高敏签票（绝不回落 0）。
          const value = await store.getEpoch();
          if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
            throw new Error('invalid schedule epoch');
          }
          return Math.floor(value);
        },
        scheduleTaskId: task.id,
        scheduleSlot: slot,
        boundPileMac,
        getBoundPileMac: async () => {
          try {
            return normalizePileMac((await store.getBoundPileMac()) ?? null);
          } catch {
            return null;
          }
        },
        pileRunner: wrappedPileRunner,
      });
      const engine = controller;
      const handleState = (state: AiControllerState) => {
        stateSnapshot = state;
        if (state.pendingConfirmation) {
          const pending = state.pendingConfirmation;
          if (!pendingSeen || pendingSeen.ticket.ticketId !== pending.ticket.ticketId) {
            pendingSeen = pending;
            if (policy === 'all') {
              // policy=all 才允许后台一键一次性放行（仍需确认票绑定 uid/vin/args）。
              void engine.confirmPending(true);
            } else {
              // deny / rules_only：严禁自动签票，立即中断敏感写入。
              abortedByPolicy = true;
              try {
                engine.stop();
              } catch {
                // ignore
              }
            }
          }
        }
      };
      const unsubscribe = engine.subscribe(handleState);
      const watchdogDelay = remainingBudget() - MIN_REMAINING_BUDGET_MS;
      if (watchdogDelay <= 0) {
        budgetTimedOut = true;
        try {
          engine.stop();
        } catch {
          // ignore
        }
      } else {
        const handle = scheduleSetTimeout(() => {
          budgetTimedOut = true;
          try {
            engine.stop();
          } catch {
            // ignore
          }
        }, watchdogDelay);
        watchdog = handle;
        const maybe = handle as { unref?: () => void } | null;
        if (maybe && typeof maybe.unref === 'function') maybe.unref();
      }
      try {
        await engine.sendMessage(task.prompt);
        stateSnapshot = engine.getState();
      } finally {
        unsubscribe();
        if (watchdog !== null) {
          try {
            scheduleClearTimeout(watchdog);
          } catch {
            // ignore
          }
          watchdog = null;
        }
        try {
          engine.dispose();
        } catch {
          // ignore
        }
      }
    } catch (error) {
      // 工具引擎自身异常按模型/网络错误处理（无写入才可重试）。
      stateSnapshot = stateSnapshot ?? null;
      const kind = classifyScheduleFailure(error);
      lastActionFailure = lastActionFailure ?? {
        commandId: 'agent',
        message: sanitizeScheduleDetail(error),
      };
      if (
        !writeAttempted &&
        attempts < 2 &&
        isRetryablePreWriteFailure(kind) &&
        !pendingSeen &&
        !abortedByPolicy &&
        !budgetTimedOut &&
        !budgetInterrupted
      ) {
        const delay = baseDelay * 2 ** attempts;
        attempts += 1;
        await sleep(delay);
        continue;
      }
      const mapped = executeErrorMessage(error);
      lastOutcome = await finish('failed', mapped.message, {
        guards: guardReport,
        errorCode: mapped.errorCode,
        steps: mapAiStepsToRunSteps(stateSnapshot, mapped.message),
        summary: mapped.message,
      });
      return lastOutcome;
    }

    if (!lastActionFailure && stateSnapshot?.steps) {
      const blockedStep = stateSnapshot.steps.find(
        (step) =>
          step.status === 'error' &&
          (step.errorCode === 'blocked' || step.errorCode === 'confirmation_expired'),
      );
      if (blockedStep) {
        const commandId =
          typeof blockedStep.args?.commandId === 'string' && blockedStep.args.commandId
            ? blockedStep.args.commandId
            : 'agent';
        lastActionFailure = {
          commandId,
          message:
            blockedStep.errorCode === 'confirmation_expired'
              ? '高敏动作确认已过期，未下发车辆指令'
              : '高敏动作被安全策略或授权校验拒绝，未下发车辆指令',
        };
      }
    }

    const actionFailureNow = lastActionFailure as { commandId: string; message: string } | null;
    const pendingNow = pendingSeen as PendingConfirmation | null;
    const steps = mapAiStepsToRunSteps(stateSnapshot, actionFailureNow?.message);

    if (pendingNow && abortedByPolicy && policy !== 'all') {
      const pending = pendingNow;
      const message = `高敏动作「${pending.summary || pending.commandId}」需要用户确认；当前安全策略（${policy}）严禁后台自动签票，已立即中断写入`;
      return finish('needs_confirmation', message, {
        guards: guardReport,
        steps,
        pendingAction: pending.commandId,
        pendingActionArgs: pending.semanticArgs ?? pending.args,
        errorCode: 'needs_confirmation',
        summary: message,
      });
    }

    const hasUnfinishedSteps =
      stateSnapshot?.status === 'thinking' ||
      stateSnapshot?.status === 'streaming' ||
      stateSnapshot?.status === 'tool_running' ||
      stateSnapshot?.status === 'awaiting_confirmation';
    if (budgetTimedOut || budgetInterrupted || hasUnfinishedSteps) {
      const message = `剩余执行预算不足（${Math.max(0, Math.floor(remainingBudget() / 1000))} 秒），已主动中断并记录超时`;
      return finish('failed', message, {
        guards: guardReport,
        steps,
        errorCode: SCHEDULE_BUDGET_TIMEOUT_CODE,
        timeout: true,
        skippedReason: message,
        summary: message,
      });
    }

    if (actionFailureNow) {
      const message = actionFailureNow.message || 'AI 车控动作执行失败';
      const errorCode = failureCodeFromMessage(message);
      return finish('failed', message, {
        guards: guardReport,
        steps,
        errorCode,
        summary: `AI 任务执行失败：${sanitizeScheduleDetail(message)}`,
      });
    }

    const status = stateSnapshot?.status;
    const error = stateSnapshot?.error;
    if (status === 'error' || error) {
      const errorCodeRaw = error ?? null;
      const message =
        errorCodeRaw === 'not_configured'
          ? 'AI 配置未完成，无法执行定时任务'
          : errorCodeRaw === 'rate_limited'
            ? 'AI 请求触发限流（429），请稍后重试'
            : errorCodeRaw === 'auth'
              ? 'AI 服务鉴权失败，请检查 API Key 配置'
              : errorCodeRaw === 'network'
                ? 'AI 网络请求失败，请检查网络后重试'
                : errorCodeRaw === 'forbidden'
                  ? 'AI 动作被安全策略禁止'
                  : errorCodeRaw === 'confirmation_required' || errorCodeRaw === 'confirmation_expired'
                    ? '高敏动作确认已失效或需要确认'
                    : `AI 执行失败${errorCodeRaw ? `（${errorCodeRaw}）` : ''}`;
      const kind = classifyScheduleFailure({ error: errorCodeRaw ?? message });
      if (
        !writeAttempted &&
        attempts < 2 &&
        isRetryablePreWriteFailure(kind) &&
        !pendingSeen
      ) {
        const delay = baseDelay * 2 ** attempts;
        attempts += 1;
        await sleep(delay);
        continue;
      }
      const errorCode =
        kind === 'needs_confirmation'
          ? 'needs_confirmation'
          : kind === 'forbidden'
            ? 'forbidden'
            : kind === 'auth'
              ? 'auth'
              : kind === 'rate_limited'
                ? 'rate_limited'
                : kind === 'network'
                  ? 'network'
                  : errorCodeRaw ?? 'E_AI_ERROR';
      return finish(kind === 'needs_confirmation' ? 'needs_confirmation' : 'failed', message, {
        guards: guardReport,
        steps,
        errorCode,
        ...(kind === 'needs_confirmation'
          ? {
              pendingAction: pendingNow?.commandId ?? 'sensitive',
              ...(pendingNow ? { pendingActionArgs: pendingNow.semanticArgs ?? pendingNow.args } : {}),
            }
          : {}),
        summary: message,
      });
    }

    if (status === 'stopped' || status === 'idle') {
      const message = 'AI 定时任务被取消或中断，未继续执行';
      return finish('failed', message, {
        guards: guardReport,
        steps,
        errorCode: 'E_STOPPED',
        summary: message,
      });
    }

    const lastAssistant = [...(stateSnapshot?.messages ?? [])]
      .reverse()
      .find((message) => message.role === 'assistant' && message.content.trim());
    const summary = sanitizeScheduleDetail(
      lastAssistant?.content?.trim() || 'AI 定时任务已执行完成',
    );
    return finish('success', summary, {
      guards: guardReport,
      steps,
      summary,
    });
  }

  const fallbackMessage = 'AI 定时任务执行失败，已停止重试';
  return (
    lastOutcome ??
    (await finish('failed', fallbackMessage, {
      guards: guardReport,
      errorCode: 'E_AI_ERROR',
      summary: fallbackMessage,
    }))
  );
}

function executeErrorMessage(error: unknown): { errorCode: string; message: string } {
  const message = sanitizeScheduleDetail(error) || 'AI 定时任务执行失败';
  return { errorCode: failureCodeFromMessage(message), message };
}

export function createScheduleAgentRunner(
  deps: ScheduleAgentRunnerDeps = {},
): ScheduleAgentRunner {
  const store = resolveScheduleEngineStore(deps.store);
  let localInFlight = false;
  const inFlightLock: ScheduleSingleFlightLock =
    deps.inFlightLock ?? {
      tryAcquire() {
        if (localInFlight) return false;
        localInFlight = true;
        return true;
      },
      release() {
        localInFlight = false;
      },
    };

  const dryRunAgentTask = async (
    task: AgentScheduleTask,
    options: ScheduleRuleRunOptions = {},
  ): Promise<ScheduleAgentDryRunResult> => {
    return (await executeAgentTaskInternal(task, store, deps, options, true)) as ScheduleAgentDryRunResult;
  };

  const executeTask = async (
    task: AgentScheduleTask,
    options: ScheduleRuleRunOptions = {},
  ): Promise<ScheduleAgentRunOutcome> => {
    if (!inFlightLock.tryAcquire()) {
      const now = options.now ?? resolveClock(deps)();
      const slot = options.slot ?? `manual:${now}`;
      const message = '已有定时任务正在执行，已跳过重复触发';
      const log = buildScheduleRunLog({
        task,
        triggerSource: options.triggerSource ?? 'alarm',
        slot,
        ...(typeof options.triggerId === 'string' && options.triggerId.trim()
          ? { triggerId: options.triggerId.trim() }
          : {}),
        status: 'skipped',
        skippedReason: message,
        steps: [],
        durationMs: 0,
        summary: message,
        createdAt: now,
        errorCode: 'E_IN_FLIGHT',
      });
      const persisted = await appendScheduleLogSafely(store, log);
      await notifyScheduleOutcome(deps.notifier, task, {
        status: 'skipped',
        skippedReason: message,
        errorCode: 'E_IN_FLIGHT',
        ...(persisted ? { logId: persisted.id } : {}),
      });
      return {
        ok: true,
        status: 'skipped',
        taskId: task.id,
        slot,
        steps: [],
        skippedReason: message,
        message,
        errorCode: 'E_IN_FLIGHT',
      };
    }
    try {
      return (await executeAgentTaskInternal(task, store, deps, options, false)) as ScheduleAgentRunOutcome;
    } finally {
      inFlightLock.release();
    }
  };

  const runTask = async (payload: ScheduleHeadlessPayload): Promise<ScheduleAgentRunOutcome> => {
    const now = resolveClock(deps)();
    const slot = payload.slot || `alarm:${now}`;
    let task: ScheduleTask | null = null;
    try {
      task = await store.getTask(payload.taskId);
    } catch {
      task = null;
    }
    if (!task) {
      return {
        ok: false,
        status: 'failed',
        taskId: payload.taskId,
        slot,
        steps: [],
        errorCode: 'E_TASK_NOT_FOUND',
        message: '定时任务不存在或已删除，已跳过',
        skippedReason: '定时任务不存在或已删除，已跳过',
      };
    }
    if (payload.vin && task.vin && payload.vin !== task.vin) {
      return {
        ok: false,
        status: 'failed',
        taskId: task.id,
        slot,
        steps: [],
        errorCode: 'forbidden',
        message: '触发车辆与任务归属不一致，已拒绝执行',
      };
    }
    if (payload.uid && task.uid && payload.uid !== task.uid) {
      return {
        ok: false,
        status: 'failed',
        taskId: task.id,
        slot,
        steps: [],
        errorCode: 'forbidden',
        message: '触发账号与任务归属不一致，已拒绝执行',
      };
    }
    if (task.mode !== 'agent') {
      return {
        ok: false,
        status: 'failed',
        taskId: task.id,
        slot,
        steps: [],
        errorCode: 'E_MODE_MISMATCH',
        message: '该任务不是 AI 任务',
      };
    }
    return executeTask(task, {
      slot,
      triggerSource: payload.triggerSource,
      ...(payload.triggerId ? { triggerId: payload.triggerId } : {}),
      uid: payload.uid,
      vin: payload.vin,
      now,
    });
  };

  return { runTask, executeTask, dryRunAgentTask };
}

/** 独立 dry-run 入口：真实求值守卫并返回 AI 任务可用动作/风险预览，零物理出口/零配额/槽位扣减。 */
export async function dryRunAgentTask(
  task: AgentScheduleTask,
  deps: ScheduleAgentRunnerDeps = {},
  options: ScheduleRuleRunOptions = {},
): Promise<ScheduleAgentDryRunResult> {
  const runner = createScheduleAgentRunner(deps);
  return runner.dryRunAgentTask(task, options);
}

export async function runAgentTask(
  task: AgentScheduleTask,
  deps: ScheduleAgentRunnerDeps = {},
  options: ScheduleRuleRunOptions = {},
): Promise<ScheduleAgentRunOutcome> {
  const runner = createScheduleAgentRunner(deps);
  return runner.executeTask(task, options);
}
