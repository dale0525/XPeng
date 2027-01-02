/**
 * 定时任务运行时装配层（Issue #64）。
 *
 * - 聚合固定规则执行器与 AI 后台执行器，并向 #62 的 `schedule-task-registry.ts` 注册 runner；
 * - 统一通知调度出口（可注入，缺省懒加载原生通知桥，绝不触碰原生调度实现）；
 * - 外部触发 token 校验与立即执行入口（manual / external）；
 * - 本文件只做依赖装配与薄路由，不包含任何原生调度实现。
 */
import type { OpenAiClient, OpenAiClientDeps } from './ai/openai-client.ts';
import type { AiConfigSummary } from '@xpeng/protocol/src/ai-contracts.ts';
import type { VehicleStatus } from '@xpeng/protocol/src/vehicles.ts';
import type { ToolEngineDeps, AiRuntimeConfigInput } from './ai/tool-engine.ts';
import type { SchedulePileRunner } from './ai/vehicle-tools.ts';
import type { ScheduleGuardDeps } from './schedule-guards.ts';
import {
  ScheduleTriggerExprEvaluator,
  type ScheduleTriggerEvent,
} from './schedule-trigger-expr.ts';
import {
  createScheduleRuleEngine,
  executeConfirmedPendingAction,
  resolveScheduleEngineStore,
  type ScheduleCommandSender,
  type ScheduleEngineStore,
  type ScheduleNotificationPayload,
  type ScheduleNotifier,
  type ScheduleRuleEngine,
  type ScheduleRuleEngineDeps,
  type ScheduleSessionStoreLike,
  type ScheduleSingleFlightLock,
} from './schedule-rule-engine.ts';
import {
  createScheduleAgentRunner,
  type ScheduleAgentRunner,
  type ScheduleAgentRunnerDeps,
} from './ai/schedule-agent-runner.ts';
import {
  registerScheduleTaskRunner,
  unregisterScheduleTaskRunner,
} from './schedule-task-registry.ts';
import {
  SCHEDULE_PENDING_CONFIRM_TTL_MS,
  type ScheduleHeadlessPayload,
  type SchedulePendingOutcome,
  type ScheduleRunStatus,
  type ScheduleRunStep,
  type ScheduleTask,
  type ScheduleTaskRunResult,
  type ScheduleTriggerSource,
} from '@xpeng/protocol/src/schedule-contracts.ts';

export interface ScheduleRuntimeDeps {
  store?: Partial<ScheduleEngineStore>;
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
    send?: (
      def: Parameters<ScheduleCommandSender>[0],
      timeoutMs?: number,
      auth?: Parameters<ScheduleCommandSender>[2],
    ) => Promise<unknown> | unknown;
    linkState?: string;
    vin?: string | null;
  };
  sendCommand?: ScheduleCommandSender | ToolEngineDeps['sendCommand'];
  bleLink?: unknown;
  bleWrite?: ToolEngineDeps['bleWrite'];
  executePreparedV2?: ToolEngineDeps['executePreparedV2'];
  pileRunner?: SchedulePileRunner;
  notifier?: ScheduleNotifier;
  guardsDeps?: ScheduleGuardDeps;
  weatherClient?: ScheduleGuardDeps['weatherClient'];
  location?: unknown;
  openAiClient?: OpenAiClient;
  openAiClientDeps?: OpenAiClientDeps;
  getConfigSummary?: () => Promise<AiConfigSummary>;
  getApiKey?: () => Promise<string | null>;
  getConfig?: () => Promise<AiRuntimeConfigInput | null>;
  getPrivacySettings?: ToolEngineDeps['getPrivacySettings'];
  contextTools?: ToolEngineDeps['contextTools'];
  vehicleContext?: (preferred?: { vin?: string; uid?: string }) => unknown | Promise<unknown>;
  getVehicleContext?: (preferred?: { vin?: string; uid?: string }) => unknown | Promise<unknown>;
  getVehicleStatus?: () => VehicleStatus | null;
  getLastStatusAt?: () => number | null;
  getRemoteStartRemainingSec?: () => number | null;
  remoteStart?: ScheduleRuleEngineDeps['remoteStart'] | ToolEngineDeps['remoteStart'];
  executeRemoteStart?:
    | ScheduleRuleEngineDeps['executeRemoteStart']
    | ToolEngineDeps['executeRemoteStart'];
  boundPileMac?: string | null;
  /** 是否自动注册到解耦 runner 注册表（默认 true）。 */
  autoRegister?: boolean;
  registerRunner?: boolean;
  /** 可选覆盖 rule/agent 子执行器依赖（测试/特殊装配用）。 */
  ruleDeps?: Partial<ScheduleRuleEngineDeps>;
  agentDeps?: Partial<ScheduleAgentRunnerDeps>;
  /**
   * 是否自动安装 BLE 自动化钩子；缺省仅在 React Native 运行时启用，
   * Node 单测可显式传 true 并配合 loader mock 验证接线。
   */
  enableBleHooks?: boolean;
}

export interface ScheduleExternalTriggerInput {
  taskId: string;
  token?: string | null;
  slot?: string;
  now?: number;
}

export interface ScheduleRunNowInput {
  taskId: string;
  slot?: string;
  triggerSource?: ScheduleTriggerSource;
  token?: string | null;
  now?: number;
}

export interface ScheduleConfirmPendingInput {
  taskId: string;
  logId: string;
  approve: boolean;
  now?: number;
}

export interface ScheduleConfirmPendingResult {
  ok: boolean;
  status: ScheduleRunStatus;
  errorCode?: string;
  message: string;
  logId?: string;
  originalLogId?: string;
  pendingOutcome?: SchedulePendingOutcome;
}

export interface ScheduleRuntime {
  runTask(payload: ScheduleHeadlessPayload): Promise<ScheduleTaskRunResult>;
  runNow(input: ScheduleRunNowInput): Promise<ScheduleTaskRunResult>;
  triggerExternal(input: ScheduleExternalTriggerInput): Promise<ScheduleTaskRunResult>;
  confirmPendingAction(input: ScheduleConfirmPendingInput): Promise<ScheduleConfirmPendingResult>;
  verifyExternalTriggerToken(token: string | null | undefined): Promise<boolean>;
  dispatchNotification(payload: ScheduleNotificationPayload): Promise<void>;
  notify(payload: ScheduleNotificationPayload): Promise<void>;
  ruleEngine: ScheduleRuleEngine;
  agentEngine: ScheduleAgentRunner;
  unregister(): boolean;
  dispose(): void;
}

function createDefaultNotifier(): ScheduleNotifier {
  return async (payload) => {
    try {
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const rn = require('react-native') as {
        NativeModules?: { XpengBle?: { notifyEvent?: (title: string, body: string) => unknown } };
      };
      const bridge = rn?.NativeModules?.XpengBle;
      if (bridge && typeof bridge.notifyEvent === 'function') {
        await bridge.notifyEvent(payload.title, payload.body);
      }
    } catch {
      // 非 RN/测试环境无原生通知桥时静默降级
    }
  };
}

function triggerExprContainsType(node: unknown, type: string): boolean {
  if (!node || typeof node !== 'object') return false;
  const rec = node as Record<string, unknown>;
  if (rec.type === type) return true;
  if (Array.isArray(rec.children)) {
    return rec.children.some((child) => triggerExprContainsType(child, type));
  }
  if (rec.child !== undefined) return triggerExprContainsType(rec.child, type);
  return false;
}

export function createScheduleRuntime(deps: ScheduleRuntimeDeps = {}): ScheduleRuntime {
  const store = resolveScheduleEngineStore(
    deps.store ?? deps.ruleDeps?.store ?? deps.agentDeps?.store,
  );
  const clock =
    typeof deps.now === 'function'
      ? deps.now
      : typeof deps.clock === 'function'
        ? deps.clock
        : typeof deps.ruleDeps?.now === 'function'
          ? deps.ruleDeps.now
          : typeof deps.ruleDeps?.clock === 'function'
            ? deps.ruleDeps.clock
            : typeof deps.agentDeps?.now === 'function'
              ? deps.agentDeps.now
              : typeof deps.agentDeps?.clock === 'function'
                ? deps.agentDeps.clock
                : () => Date.now();
  const resolvedNotifier: ScheduleNotifier =
    deps.notifier ?? deps.ruleDeps?.notifier ?? deps.agentDeps?.notifier ?? createDefaultNotifier();
  let sharedLocked = false;
  const sharedInFlightLock: ScheduleSingleFlightLock = {
    tryAcquire() {
      if (sharedLocked) return false;
      sharedLocked = true;
      return true;
    },
    release() {
      sharedLocked = false;
    },
  };

  const triggerEvaluators = new Map<
    string,
    { signature: string; evaluator: ScheduleTriggerExprEvaluator }
  >();
  const getTaskTriggerEvaluator = (task: ScheduleTask): ScheduleTriggerExprEvaluator | null => {
    const expr = task.triggerExpr;
    if (expr === undefined || expr === null) return null;
    let signature = '';
    try {
      signature = JSON.stringify(expr);
    } catch {
      signature = '';
    }
    const existing = triggerEvaluators.get(task.id);
    if (existing && existing.signature === signature) return existing.evaluator;
    const evaluator = new ScheduleTriggerExprEvaluator(expr);
    triggerEvaluators.set(task.id, { signature, evaluator });
    return evaluator;
  };

  const evaluateExternalTriggerEvent = async (
    task: ScheduleTask,
    now: number,
    triggerId?: string,
  ): Promise<
    | { ok: true; triggerId?: string }
    | { ok: false; result: ScheduleTaskRunResult }
  > => {
    if (!triggerExprContainsType(task.triggerExpr, 'external')) return { ok: true };
    const evaluator = getTaskTriggerEvaluator(task);
    if (!evaluator) return { ok: true };
    const evaluated = evaluator.evaluate({
      type: 'external',
      occurredAt: now,
      ...(triggerId && triggerId.trim() ? { triggerId: triggerId.trim() } : {}),
    });
    if (!evaluated.ok) {
      return {
        ok: false,
        result: {
          ok: false,
          status: 'failed',
          errorCode: evaluated.errorCode ?? 'E_TRIGGER_EXPR',
          message: '触发表达式非法，已拒绝执行',
        },
      };
    }
    if (!evaluated.triggered) {
      const message = evaluated.suppressed
        ? '触发表达式处于静默抑制期，已跳过本次外部触发'
        : '触发表达式未满足，已跳过本次外部触发';
      return {
        ok: false,
        result: {
          ok: true,
          status: 'skipped',
          errorCode: 'E_TRIGGER_NOT_MATCHED',
          message,
        },
      };
    }
    return {
      ok: true,
      ...(evaluated.triggerId ? { triggerId: evaluated.triggerId } : {}),
    };
  };

  const ruleDeps: ScheduleRuleEngineDeps = {
    ...(deps.ruleDeps ?? {}),
    store,
    inFlightLock: sharedInFlightLock,
    sessionStore: deps.sessionStore ?? deps.ruleDeps?.sessionStore,
    getSessionState: deps.getSessionState ?? deps.ruleDeps?.getSessionState,
    isCloudOffline: deps.isCloudOffline ?? deps.ruleDeps?.isCloudOffline,
    clock,
    now: clock,
    sleep: deps.sleep ?? deps.ruleDeps?.sleep,
    retryBaseDelayMs: deps.retryBaseDelayMs ?? deps.ruleDeps?.retryBaseDelayMs,
    commandTimeoutMs: deps.commandTimeoutMs ?? deps.ruleDeps?.commandTimeoutMs,
    carLink: (deps.carLink ?? deps.ruleDeps?.carLink) as ScheduleRuleEngineDeps['carLink'],
    sendCommand: (deps.sendCommand ?? deps.ruleDeps?.sendCommand) as ScheduleRuleEngineDeps['sendCommand'],
    bleLink: deps.bleLink ?? deps.ruleDeps?.bleLink,
    pileRunner: deps.pileRunner ?? deps.ruleDeps?.pileRunner,
    notifier: resolvedNotifier,
    guardsDeps: deps.guardsDeps ?? deps.ruleDeps?.guardsDeps,
    weatherClient: deps.weatherClient ?? deps.ruleDeps?.weatherClient,
    getVehicleContext: (deps.getVehicleContext ??
      deps.vehicleContext ??
      deps.ruleDeps?.getVehicleContext) as ScheduleRuleEngineDeps['getVehicleContext'],
    remoteStart: (deps.remoteStart ?? deps.ruleDeps?.remoteStart) as ScheduleRuleEngineDeps['remoteStart'],
    executeRemoteStart: (deps.executeRemoteStart ??
      deps.ruleDeps?.executeRemoteStart) as ScheduleRuleEngineDeps['executeRemoteStart'],
    boundPileMac: deps.boundPileMac ?? deps.ruleDeps?.boundPileMac,
  };
  // ruleDeps 里显式传入的额外字段优先保留
  if (deps.ruleDeps) {
    for (const [key, value] of Object.entries(deps.ruleDeps)) {
      if (value !== undefined && (ruleDeps as unknown as Record<string, unknown>)[key] === undefined) {
        (ruleDeps as unknown as Record<string, unknown>)[key] = value;
      }
    }
  }

  const agentDeps: ScheduleAgentRunnerDeps = {
    ...(deps.agentDeps ?? {}),
    store,
    inFlightLock: sharedInFlightLock,
    sessionStore: deps.sessionStore ?? deps.agentDeps?.sessionStore,
    getSessionState: deps.getSessionState ?? deps.agentDeps?.getSessionState,
    isCloudOffline: deps.isCloudOffline ?? deps.agentDeps?.isCloudOffline,
    clock,
    now: clock,
    sleep: deps.sleep ?? deps.agentDeps?.sleep,
    retryBaseDelayMs: deps.retryBaseDelayMs ?? deps.agentDeps?.retryBaseDelayMs,
    setTimeout: (deps.setTimeout ?? deps.agentDeps?.setTimeout) as ScheduleAgentRunnerDeps['setTimeout'],
    clearTimeout: (deps.clearTimeout ?? deps.agentDeps?.clearTimeout) as ScheduleAgentRunnerDeps['clearTimeout'],
    commandTimeoutMs: deps.commandTimeoutMs ?? deps.agentDeps?.commandTimeoutMs,
    streamTimeoutMs: deps.streamTimeoutMs ?? deps.agentDeps?.streamTimeoutMs,
    systemPrompt: deps.systemPrompt ?? deps.agentDeps?.systemPrompt,
    carLink: (deps.carLink ?? deps.agentDeps?.carLink) as ScheduleAgentRunnerDeps['carLink'],
    sendCommand: (deps.sendCommand ?? deps.agentDeps?.sendCommand) as ScheduleAgentRunnerDeps['sendCommand'],
    bleLink: deps.bleLink ?? deps.agentDeps?.bleLink,
    bleWrite: deps.bleWrite ?? deps.agentDeps?.bleWrite,
    executePreparedV2: deps.executePreparedV2 ?? deps.agentDeps?.executePreparedV2,
    remoteStart: (deps.remoteStart ?? deps.agentDeps?.remoteStart) as ScheduleAgentRunnerDeps['remoteStart'],
    executeRemoteStart: (deps.executeRemoteStart ??
      deps.agentDeps?.executeRemoteStart) as ScheduleAgentRunnerDeps['executeRemoteStart'],
    pileRunner: deps.pileRunner ?? deps.agentDeps?.pileRunner,
    notifier: resolvedNotifier,
    guardsDeps: deps.guardsDeps ?? deps.agentDeps?.guardsDeps,
    weatherClient: deps.weatherClient ?? deps.agentDeps?.weatherClient,
    openAiClient: deps.openAiClient ?? deps.agentDeps?.openAiClient,
    openAiClientDeps: deps.openAiClientDeps ?? deps.agentDeps?.openAiClientDeps,
    getConfigSummary: deps.getConfigSummary ?? deps.agentDeps?.getConfigSummary,
    getApiKey: deps.getApiKey ?? deps.agentDeps?.getApiKey,
    getConfig: deps.getConfig ?? deps.agentDeps?.getConfig,
    getPrivacySettings: deps.getPrivacySettings ?? deps.agentDeps?.getPrivacySettings,
    contextTools: deps.contextTools ?? deps.agentDeps?.contextTools,
    vehicleContext: deps.vehicleContext ?? deps.getVehicleContext ?? deps.agentDeps?.vehicleContext,
    getVehicleContext: deps.getVehicleContext ?? deps.vehicleContext ?? deps.agentDeps?.getVehicleContext,
    getVehicleStatus: deps.getVehicleStatus ?? deps.agentDeps?.getVehicleStatus,
    getLastStatusAt: deps.getLastStatusAt ?? deps.agentDeps?.getLastStatusAt,
    getRemoteStartRemainingSec:
      deps.getRemoteStartRemainingSec ?? deps.agentDeps?.getRemoteStartRemainingSec,
    boundPileMac: deps.boundPileMac ?? deps.agentDeps?.boundPileMac,
  };
  if (deps.agentDeps) {
    for (const [key, value] of Object.entries(deps.agentDeps)) {
      if (value !== undefined && (agentDeps as unknown as Record<string, unknown>)[key] === undefined) {
        (agentDeps as unknown as Record<string, unknown>)[key] = value;
      }
    }
  }

  const ruleEngine = createScheduleRuleEngine(ruleDeps);
  const agentEngine = createScheduleAgentRunner(agentDeps);

  const getTask = async (taskId: string): Promise<ScheduleTask | null> => {
    try {
      const task = await store.getTask(taskId);
      if (!task || task.triggerExpr === undefined || task.triggerExpr === null) {
        triggerEvaluators.delete(taskId);
      }
      return task;
    } catch {
      return null;
    }
  };

  const rawStore = deps.store ?? deps.ruleDeps?.store ?? deps.agentDeps?.store;
  const updateStoredLog = async (
    id: string,
    patch: {
      status?: ScheduleRunStatus;
      steps?: ScheduleRunStep[];
      skippedReason?: string;
      errorCode?: string;
      redactedSummary?: string;
      pendingOutcome?: SchedulePendingOutcome;
      pendingResolvedAt?: number;
    },
  ) => {
    const updater =
      rawStore && typeof rawStore.updateLog === 'function'
        ? rawStore.updateLog
        : !rawStore && typeof store.updateLog === 'function'
          ? store.updateLog
          : null;
    if (!updater) return null;
    try {
      return await updater(id, patch);
    } catch {
      return null;
    }
  };

  const readSessionState = async (): Promise<unknown> => {
    if (typeof deps.getSessionState === 'function') return deps.getSessionState();
    const sessionStore = deps.sessionStore;
    if (sessionStore) {
      if (typeof sessionStore.getState === 'function') return sessionStore.getState();
      return sessionStore.current ?? sessionStore.state;
    }
    return null;
  };

  const parseActiveSession = (
    raw: unknown,
  ): { uid: string; vin?: string } | null => {
    if (!raw || typeof raw !== 'object') return null;
    const rec = raw as Record<string, unknown>;
    const kind = rec.kind ?? rec.status ?? rec.state;
    if (kind !== 'active') return null;
    const nested =
      rec.session && typeof rec.session === 'object'
        ? (rec.session as Record<string, unknown>)
        : rec;
    const uidRaw = nested.uid ?? rec.uid;
    if (uidRaw === null || uidRaw === undefined || String(uidRaw).trim() === '') return null;
    const vinRaw = nested.vin ?? rec.vin;
    const vin = typeof vinRaw === 'string' && vinRaw.trim() ? vinRaw.trim() : undefined;
    return { uid: String(uidRaw), ...(vin ? { vin } : {}) };
  };

  const readCurrentVin = async (): Promise<string> => {
    const fromLink = typeof deps.carLink?.vin === 'string' ? deps.carLink.vin.trim() : '';
    if (fromLink) return fromLink;
    const provider = deps.getVehicleContext ?? deps.vehicleContext;
    if (!provider) return '';
    try {
      const raw = await provider();
      if (raw && typeof raw === 'object') {
        const rec = raw as Record<string, unknown>;
        const nested =
          rec.vehicle && typeof rec.vehicle === 'object'
            ? (rec.vehicle as Record<string, unknown>)
            : null;
        const vinRaw = rec.vin ?? nested?.vin;
        if (typeof vinRaw === 'string' && vinRaw.trim()) return vinRaw.trim();
      }
    } catch {
      // 无法读取当前车辆时按校验失败处理
    }
    return '';
  };

  const checkOwnership = async (
    task: ScheduleTask,
  ): Promise<{ ok: true; uid: string; vin: string } | { ok: false; result: ScheduleConfirmPendingResult }> => {
    const session = parseActiveSession(await readSessionState());
    if (!session) {
      return {
        ok: false,
        result: {
          ok: false,
          status: 'failed',
          errorCode: 'E_SESSION_INACTIVE',
          message: '当前未登录或会话不可用，无法确认执行定时任务',
        },
      };
    }
    const currentVin = await readCurrentVin();
    const taskVin = typeof task.vin === 'string' ? task.vin.trim() : '';
    const taskUid = typeof task.uid === 'string' ? task.uid.trim() : '';
    if (!taskUid || !taskVin) {
      return {
        ok: false,
        result: {
          ok: false,
          status: 'failed',
          errorCode: 'E_TASK_OWNERSHIP',
          message: '任务缺少账号或车辆归属信息，已拒绝确认执行',
        },
      };
    }
    if (taskUid !== session.uid) {
      return {
        ok: false,
        result: {
          ok: false,
          status: 'failed',
          errorCode: 'E_UID_MISMATCH',
          message: '任务归属账号与当前登录账号不一致，已拒绝确认执行',
        },
      };
    }
    if (session.vin && session.vin !== taskVin) {
      return {
        ok: false,
        result: {
          ok: false,
          status: 'failed',
          errorCode: 'E_VIN_MISMATCH',
          message: '任务归属车辆与当前车辆不一致，已拒绝确认执行',
        },
      };
    }
    if (!currentVin || currentVin !== taskVin) {
      return {
        ok: false,
        result: {
          ok: false,
          status: 'failed',
          errorCode: 'E_VIN_MISMATCH',
          message: '任务归属车辆与当前车辆不一致，已拒绝确认执行',
        },
      };
    }
    return { ok: true, uid: session.uid, vin: currentVin };
  };

  const confirmPendingAction = async (
    input: ScheduleConfirmPendingInput,
  ): Promise<ScheduleConfirmPendingResult> => {
    const now =
      typeof input.now === 'number' && Number.isFinite(input.now) ? input.now : clock();
    const task = await getTask(input.taskId);
    if (!task) {
      return {
        ok: false,
        status: 'failed',
        errorCode: 'E_TASK_NOT_FOUND',
        message: '定时任务不存在或已删除，无法确认执行',
      };
    }
    const ownership = await checkOwnership(task);
    if (!ownership.ok) return ownership.result;

    const loadPendingLog = async () => {
      const logs = await store.listLogs();
      return logs.find((item) => item.id === input.logId) ?? null;
    };
    const log = await loadPendingLog();
    if (!log) {
      return {
        ok: false,
        status: 'failed',
        errorCode: 'E_LOG_NOT_FOUND',
        message: '待确认执行记录不存在，无法确认执行',
      };
    }
    if (log.taskId !== task.id) {
      return {
        ok: false,
        status: 'failed',
        errorCode: 'E_LOG_TASK_MISMATCH',
        message: '执行记录与任务不匹配，已拒绝确认执行',
      };
    }
    if (log.pendingOutcome) {
      return {
        ok: false,
        status: 'failed',
        errorCode: 'E_PENDING_ALREADY_RESOLVED',
        message: '该待确认动作已处理或已过期，不能重复执行',
      };
    }
    if (log.status !== 'needs_confirmation' || !log.pendingAction) {
      return {
        ok: false,
        status: 'failed',
        errorCode: 'E_PENDING_NOT_ACTIONABLE',
        message: '该执行记录不是待确认动作，无法确认执行',
      };
    }
    const createdAt = typeof log.createdAt === 'number' && Number.isFinite(log.createdAt) ? log.createdAt : 0;
    const expired = now - createdAt > SCHEDULE_PENDING_CONFIRM_TTL_MS;
    if (expired) {
      await updateStoredLog(log.id, {
        status: 'failed',
        errorCode: 'E_PENDING_EXPIRED',
        skippedReason: '待确认操作已过期，未下发车辆',
        pendingOutcome: 'expired',
        pendingResolvedAt: now,
      });
      return {
        ok: false,
        status: 'failed',
        errorCode: 'E_PENDING_EXPIRED',
        message: '待确认操作已过期，请重新触发定时任务后再确认',
        originalLogId: log.id,
        pendingOutcome: 'expired',
      };
    }

    if (!input.approve) {
      const updated = await updateStoredLog(log.id, {
        status: 'skipped',
        skippedReason: '用户已取消待确认动作，未下发车辆',
        redactedSummary: '用户已取消待确认动作，未下发车辆',
        pendingOutcome: 'dismissed',
        pendingResolvedAt: now,
      });
      if (!updated) {
        return {
          ok: false,
          status: 'failed',
          errorCode: 'E_LOG_UPDATE_FAILED',
          message: '更新待确认记录失败，未执行任何车辆指令',
        };
      }
      return {
        ok: true,
        status: 'skipped',
        message: '已取消待确认动作，未下发车辆',
        originalLogId: log.id,
        pendingOutcome: 'dismissed',
      };
    }

    if (!sharedInFlightLock.tryAcquire()) {
      return {
        ok: false,
        status: 'failed',
        errorCode: 'E_IN_FLIGHT',
        message: '已有定时任务正在执行，请稍后再确认',
      };
    }
    try {
      // 拿到单飞锁后复核会话、账号/车辆归属与日志状态（防止 await 期间切车/登出/重复点击）。
      const recheck = await checkOwnership(task);
      if (!recheck.ok) return recheck.result;
      const fresh = await loadPendingLog();
      if (!fresh || fresh.taskId !== task.id) {
        return {
          ok: false,
          status: 'failed',
          errorCode: 'E_LOG_NOT_FOUND',
          message: '待确认执行记录不存在，无法确认执行',
        };
      }
      if (fresh.pendingOutcome) {
        return {
          ok: false,
          status: 'failed',
          errorCode: 'E_PENDING_ALREADY_RESOLVED',
          message: '该待确认动作已处理或已过期，不能重复执行',
        };
      }
      if (fresh.status !== 'needs_confirmation' || !fresh.pendingAction) {
        return {
          ok: false,
          status: 'failed',
          errorCode: 'E_PENDING_NOT_ACTIONABLE',
          message: '该执行记录不是待确认动作，无法确认执行',
        };
      }
      const freshCreated =
        typeof fresh.createdAt === 'number' && Number.isFinite(fresh.createdAt) ? fresh.createdAt : 0;
      if (now - freshCreated > SCHEDULE_PENDING_CONFIRM_TTL_MS) {
        await updateStoredLog(fresh.id, {
          status: 'failed',
          errorCode: 'E_PENDING_EXPIRED',
          skippedReason: '待确认操作已过期，未下发车辆',
          pendingOutcome: 'expired',
          pendingResolvedAt: now,
        });
        return {
          ok: false,
          status: 'failed',
          errorCode: 'E_PENDING_EXPIRED',
          message: '待确认操作已过期，请重新触发定时任务后再确认',
          originalLogId: fresh.id,
          pendingOutcome: 'expired',
        };
      }
      // 先落消费标记（防重放），再执行唯一待确认动作。
      const consumed = await updateStoredLog(fresh.id, {
        pendingOutcome: 'confirmed',
        pendingResolvedAt: now,
      });
      if (!consumed) {
        return {
          ok: false,
          status: 'failed',
          errorCode: 'E_LOG_UPDATE_FAILED',
          message: '标记待确认记录失败，未下发车辆指令',
        };
      }
      const actionArgs =
        fresh.pendingActionArgs && typeof fresh.pendingActionArgs === 'object'
          ? fresh.pendingActionArgs
          : {};
      const outcome = await executeConfirmedPendingAction({
        task,
        commandId: fresh.pendingAction,
        args: actionArgs,
        slot: `confirm:${fresh.id}`,
        deps: ruleDeps,
        now,
      });
      const existingSteps = Array.isArray(fresh.steps) ? fresh.steps : [];
      let pendingStepIndex = -1;
      for (let index = existingSteps.length - 1; index >= 0; index -= 1) {
        if (existingSteps[index]?.status === 'pending') {
          pendingStepIndex = index;
          break;
        }
      }
      const updatedSteps =
        pendingStepIndex >= 0
          ? existingSteps.map((step, index) => (index === pendingStepIndex ? outcome.step : step))
          : [...existingSteps, outcome.step];
      // 只回写原待确认日志为最终结果，不追加第二条同状态日志，避免重复卡片与日配额双计。
      await updateStoredLog(fresh.id, {
        status: outcome.status,
        steps: updatedSteps,
        ...(outcome.ok ? {} : { errorCode: outcome.errorCode ?? 'E_CONFIRM_FAILED' }),
        redactedSummary: outcome.ok
          ? `人工确认执行：${outcome.message}`
          : `人工确认执行失败：${outcome.message}`,
        pendingOutcome: 'confirmed',
        pendingResolvedAt: now,
      });
      return {
        ok: outcome.ok,
        status: outcome.status,
        ...(outcome.errorCode ? { errorCode: outcome.errorCode } : {}),
        message: outcome.message,
        logId: fresh.id,
        originalLogId: fresh.id,
        pendingOutcome: 'confirmed',
      };
    } finally {
      sharedInFlightLock.release();
    }
  };

  const verifyExternalTriggerToken = async (
    token: string | null | undefined,
  ): Promise<boolean> => {
    try {
      return (await store.verifyExternalTriggerToken(token)) === true;
    } catch {
      return false;
    }
  };

  const dispatchNotification = async (payload: ScheduleNotificationPayload): Promise<void> => {
    try {
      await resolvedNotifier(payload);
    } catch {
      // 通知失败不向调用方抛出
    }
  };

  const dispatchResolvedTask = async (
    task: ScheduleTask,
    payload: ScheduleHeadlessPayload,
    explicitNow?: number,
  ): Promise<ScheduleTaskRunResult> => {
    const vin = payload.vin || task.vin;
    const uid = payload.uid || task.uid;
    if (payload.vin && task.vin && payload.vin !== task.vin) {
      return {
        ok: false,
        status: 'failed',
        errorCode: 'forbidden',
        message: '触发车辆与任务归属不一致，已拒绝执行',
      };
    }
    if (payload.uid && task.uid && payload.uid !== task.uid) {
      return {
        ok: false,
        status: 'failed',
        errorCode: 'forbidden',
        message: '触发账号与任务归属不一致，已拒绝执行',
      };
    }
    const now =
      typeof explicitNow === 'number' && Number.isFinite(explicitNow)
        ? explicitNow
        : typeof payload.enqueuedAt === 'number' && Number.isFinite(payload.enqueuedAt)
          ? payload.enqueuedAt
          : clock();
    const options = {
      slot: payload.slot || `alarm:${now}`,
      triggerSource: payload.triggerSource,
      ...(typeof payload.triggerId === 'string' && payload.triggerId.trim()
        ? { triggerId: payload.triggerId.trim() }
        : {}),
      uid,
      vin,
      now,
    };
    if (task.mode === 'rule') {
      return ruleEngine.executeTask(task, options);
    }
    return agentEngine.executeTask(task, options);
  };

  const forbiddenResult = (message: string): ScheduleTaskRunResult => ({
    ok: false,
    status: 'failed',
    errorCode: 'forbidden',
    message,
  });
  const disabledSkipResult = (): ScheduleTaskRunResult => ({
    ok: true,
    status: 'skipped',
    errorCode: 'E_DISABLED',
    message: '定时任务已停用，已跳过',
  });
  const hasPayloadOwnershipMismatch = (
    task: ScheduleTask,
    payload: Pick<ScheduleHeadlessPayload, 'vin' | 'uid'>,
  ): boolean => payload.vin !== task.vin || payload.uid !== task.uid;
  const payloadNow = (payload: ScheduleHeadlessPayload, explicitNow?: number): number =>
    typeof explicitNow === 'number' && Number.isFinite(explicitNow)
      ? explicitNow
      : typeof payload.enqueuedAt === 'number' && Number.isFinite(payload.enqueuedAt)
        ? payload.enqueuedAt
        : clock();

  const runTask = async (payload: ScheduleHeadlessPayload): Promise<ScheduleTaskRunResult> => {
    const task = await getTask(payload.taskId);
    if (!task) {
      return {
        ok: false,
        status: 'failed',
        errorCode: 'E_TASK_NOT_FOUND',
        message: '定时任务不存在或已删除，已跳过',
      };
    }
    if (payload.triggerSource === 'external') {
      // 严格顺序：外部开关 → token 认证 → 归属授权 → enabled → 有状态表达式求值。
      // 未认证请求不得探测 E_DISABLED 或任务归属，也绝不污染滑动窗。
      if (task.externalTriggerEnabled !== true) {
        return {
          ok: false,
          status: 'failed',
          errorCode: 'forbidden',
          message: '该定时任务未开启外部触发，已拒绝执行',
        };
      }
      const valid = await verifyExternalTriggerToken(payload.token ?? null);
      if (!valid) {
        return {
          ok: false,
          status: 'failed',
          errorCode: 'forbidden',
          message: '外部触发令牌校验失败，已拒绝执行',
        };
      }
      if (hasPayloadOwnershipMismatch(task, payload)) {
        return forbiddenResult('触发车辆或账号与任务归属不一致，已拒绝执行');
      }
      if (task.enabled === false) return disabledSkipResult();
      const externalNow = payloadNow(payload);
      const matched = await evaluateExternalTriggerEvent(task, externalNow, payload.triggerId);
      if (!matched.ok) return matched.result;
      const enriched: ScheduleHeadlessPayload = {
        ...payload,
        ...(matched.triggerId && !payload.triggerId ? { triggerId: matched.triggerId } : {}),
      };
      return dispatchResolvedTask(task, enriched, externalNow);
    }
    if (payload.triggerSource === 'alarm') {
      // 时间告警同样先做 enabled 与 ownership 校验，再进入 triggerExpr 求值。
      if (task.enabled === false) return disabledSkipResult();
      if (hasPayloadOwnershipMismatch(task, payload)) {
        return forbiddenResult('告警触发车辆或账号与任务归属不一致，已拒绝执行');
      }
      const now = payloadNow(payload);
      if (task.triggerExpr !== undefined && task.triggerExpr !== null) {
        const evaluator = getTaskTriggerEvaluator(task);
        if (!evaluator) return disabledSkipResult();
        const evaluated = evaluator.evaluate({
          type: 'time',
          occurredAt: now,
          triggerId: payload.triggerId,
        });
        if (!evaluated.ok) {
          return {
            ok: false,
            status: 'failed',
            errorCode: evaluated.errorCode ?? 'E_TRIGGER_EXPR',
            message: '触发表达式非法，已拒绝执行',
          };
        }
        if (!evaluated.triggered) {
          return {
            ok: true,
            status: 'skipped',
            errorCode: 'E_TRIGGER_NOT_MATCHED',
            message: evaluated.suppressed
              ? '触发表达式处于静默抑制期，已跳过本次定时触发'
              : '触发表达式未满足，已跳过本次定时触发',
          };
        }
        return dispatchResolvedTask(
          task,
          {
            ...payload,
            ...(evaluated.triggerId ? { triggerId: evaluated.triggerId } : {}),
          },
          now,
        );
      }
    }
    return dispatchResolvedTask(task, payload);
  };

  const triggerExternal = async (
    input: ScheduleExternalTriggerInput,
  ): Promise<ScheduleTaskRunResult> => {
    const task = await getTask(input.taskId);
    if (!task) {
      return {
        ok: false,
        status: 'failed',
        errorCode: 'E_TASK_NOT_FOUND',
        message: '定时任务不存在或已删除，已跳过',
      };
    }
    if (task.externalTriggerEnabled !== true) {
      return {
        ok: false,
        status: 'failed',
        errorCode: 'forbidden',
        message: '该定时任务未开启外部触发，已拒绝执行',
      };
    }
    const valid = await verifyExternalTriggerToken(input.token ?? null);
    if (!valid) {
      return {
        ok: false,
        status: 'failed',
        errorCode: 'forbidden',
        message: '外部触发令牌校验失败，已拒绝执行',
      };
    }
    // 认证通过后再做会话归属授权；最后才检查 enabled 并触碰 evaluator。
    if (typeof deps.getSessionState === 'function' || deps.sessionStore) {
      try {
        const raw = await readSessionState();
        if (raw && typeof raw === 'object') {
          const rec = raw as Record<string, unknown>;
          const nested =
            rec.session && typeof rec.session === 'object'
              ? (rec.session as Record<string, unknown>)
              : rec;
          const uidRaw = nested.uid ?? rec.uid;
          const sessionUid = uidRaw === undefined || uidRaw === null ? '' : String(uidRaw).trim();
          if (sessionUid && sessionUid !== task.uid) {
            return forbiddenResult('当前会话账号与任务归属不一致，已拒绝外部触发');
          }
        }
      } catch {
        return forbiddenResult('无法确认当前会话账号，已拒绝外部触发');
      }
    }
    if (task.enabled === false) return disabledSkipResult();
    const now = input.now ?? clock();
    const matched = await evaluateExternalTriggerEvent(task, now);
    if (!matched.ok) return matched.result;
    return dispatchResolvedTask(
      task,
      {
        taskId: task.id,
        slot: input.slot ?? `external:${now}`,
        triggerSource: 'external',
        ...(matched.triggerId ? { triggerId: matched.triggerId } : {}),
        vin: task.vin,
        uid: task.uid,
        ...(input.token ? { token: input.token } : {}),
        enqueuedAt: now,
      },
      now,
    );
  };

  const runNow = async (input: ScheduleRunNowInput): Promise<ScheduleTaskRunResult> => {
    if ((input.triggerSource ?? 'manual') === 'external') {
      return triggerExternal({
        taskId: input.taskId,
        token: input.token,
        slot: input.slot,
        now: input.now,
      });
    }
    const task = await getTask(input.taskId);
    if (!task) {
      return {
        ok: false,
        status: 'failed',
        errorCode: 'E_TASK_NOT_FOUND',
        message: '定时任务不存在或已删除，已跳过',
      };
    }
    const now = input.now ?? clock();
    return dispatchResolvedTask(
      task,
      {
        taskId: task.id,
        slot: input.slot ?? `manual:${now}`,
        triggerSource: input.triggerSource ?? 'manual',
        vin: task.vin,
        uid: task.uid,
        enqueuedAt: now,
      },
      now,
    );
  };

  let disposed = false;
  let disposeBleHooks: (() => void) | null = null;
  const handleBleTriggerEvent = async (triggerEvent: ScheduleTriggerEvent): Promise<void> => {
    // 配置了会话来源时先验证活跃会话；会话不可用时不写入任何任务 evaluator。
    let sessionUid: string | null = null;
    if (typeof deps.getSessionState === 'function' || deps.sessionStore) {
      try {
        const session = parseActiveSession(await readSessionState());
        if (!session) return;
        sessionUid = session.uid;
      } catch {
        return;
      }
    }
    const eventVin = typeof triggerEvent.vin === 'string' ? triggerEvent.vin.trim() : '';
    let tasks: ScheduleTask[] = [];
    try {
      if (typeof store.listTasks === 'function') tasks = await store.listTasks();
    } catch {
      tasks = [];
    }
    if (!Array.isArray(tasks)) tasks = [];
    const liveExprTaskIds = new Set<string>();
    for (const item of tasks) {
      if (item && item.triggerExpr !== undefined && item.triggerExpr !== null) {
        liveExprTaskIds.add(item.id);
      }
    }
    for (const cachedId of [...triggerEvaluators.keys()]) {
      if (!liveExprTaskIds.has(cachedId)) triggerEvaluators.delete(cachedId);
    }
    if (tasks.length === 0) return;
    for (const task of tasks) {
      if (!task || task.enabled === false) continue;
      if (eventVin && task.vin !== eventVin) continue;
      if (sessionUid !== null && task.uid !== sessionUid) continue;
      if (!task.triggerExpr) continue;
      const evaluator = getTaskTriggerEvaluator(task);
      if (!evaluator) continue;
      const evaluated = evaluator.evaluate(triggerEvent);
      if (!evaluated.ok || !evaluated.triggered) continue;
      const occurredAt = triggerEvent.occurredAt;
      const triggerId = evaluated.triggerId;
      try {
        await dispatchResolvedTask(
          task,
          {
            taskId: task.id,
            slot: `ble:${triggerId ?? 'default'}:${occurredAt}`,
            triggerSource: 'ble',
            ...(triggerId ? { triggerId } : {}),
            vin: task.vin,
            uid: task.uid,
            enqueuedAt: occurredAt,
          },
          occurredAt,
        );
      } catch {
        // 单个任务执行失败不得阻断其余匹配任务的 BLE 分发。
      }
    }
  };
  const installBleHooks = async (): Promise<void> => {
    try {
      const hooks = await import('./schedule-ble-hooks.ts');
      if (disposed) return;
      disposeBleHooks = hooks.installScheduleBleHooks({
        pluginName: 'schedule-ble-runtime',
        onEvent: (event, info) =>
          handleBleTriggerEvent({
            ...info.triggerEvent,
            ...(typeof event.vin === 'string' && event.vin.trim()
              ? { vin: event.vin.trim() }
              : {}),
          }),
      });
    } catch {
      // Node/非 RN 环境或 BLE 模块不可用时静默降级，不影响主运行时。
    }
  };
  const nav = (globalThis as { navigator?: { product?: string } }).navigator;
  const isReactNative = nav?.product === 'ReactNative';
  if (deps.enableBleHooks === true || (deps.enableBleHooks !== false && isReactNative)) {
    void installBleHooks();
  }

  let unregisterHandle: (() => void) | null = null;
  const shouldRegister = deps.autoRegister !== false && deps.registerRunner !== false;
  if (shouldRegister) {
    unregisterHandle = registerScheduleTaskRunner(runTask);
  }

  const unregister = (): boolean => {
    if (!unregisterHandle) return false;
    const handle = unregisterHandle;
    unregisterHandle = null;
    try {
      handle();
      return true;
    } catch {
      unregisterScheduleTaskRunner(runTask);
      return true;
    }
  };

  return {
    runTask,
    runNow,
    triggerExternal,
    confirmPendingAction,
    verifyExternalTriggerToken,
    dispatchNotification,
    notify: dispatchNotification,
    ruleEngine,
    agentEngine,
    unregister,
    dispose() {
      disposed = true;
      unregister();
      const disposeHooks = disposeBleHooks;
      disposeBleHooks = null;
      try {
        disposeHooks?.();
      } catch {
        // 卸载失败静默忽略
      }
      triggerEvaluators.clear();
    },
  };
}

/** 测试/多实例场景下快速清理已注册 runner（不会删除其他注册）。 */
export { unregisterScheduleTaskRunner };
