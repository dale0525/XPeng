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
  buildScheduleRunLog,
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
      return await store.getTask(taskId);
    } catch {
      return null;
    }
  };

  const rawStore = deps.store ?? deps.ruleDeps?.store ?? deps.agentDeps?.store;
  const updateStoredLog = async (
    id: string,
    patch: {
      status?: ScheduleRunStatus;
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
      let resultLogId: string | undefined;
      try {
        const resultLog = await store.appendLog(
          buildScheduleRunLog({
            task,
            triggerSource: 'manual',
            slot: `confirm:${fresh.id}`,
            status: outcome.status,
            steps: [outcome.step],
            durationMs: Math.max(0, clock() - now),
            summary: outcome.ok
              ? `人工确认执行成功：${outcome.message}`
              : `人工确认执行失败：${outcome.message}`,
            createdAt: now,
            ...(outcome.ok ? {} : { errorCode: outcome.errorCode ?? 'E_CONFIRM_FAILED' }),
          }),
        );
        resultLogId = resultLog.id;
      } catch {
        // 结果日志写入失败不影响已执行的唯一动作；原日志已带消费标记。
      }
      await updateStoredLog(fresh.id, {
        status: outcome.status,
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
        ...(resultLogId ? { logId: resultLogId } : {}),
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
      uid,
      vin,
      now,
    };
    if (task.mode === 'rule') {
      return ruleEngine.executeTask(task, options);
    }
    return agentEngine.executeTask(task, options);
  };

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
    const now = input.now ?? clock();
    return dispatchResolvedTask(
      task,
      {
        taskId: task.id,
        slot: input.slot ?? `external:${now}`,
        triggerSource: 'external',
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
      unregister();
    },
  };
}

/** 测试/多实例场景下快速清理已注册 runner（不会删除其他注册）。 */
export { unregisterScheduleTaskRunner };
