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
  createScheduleRuleEngine,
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
import type {
  ScheduleHeadlessPayload,
  ScheduleTask,
  ScheduleTaskRunResult,
  ScheduleTriggerSource,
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
  vehicleContext?: () => unknown | Promise<unknown>;
  getVehicleContext?: () => unknown | Promise<unknown>;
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

export interface ScheduleRuntime {
  runTask(payload: ScheduleHeadlessPayload): Promise<ScheduleTaskRunResult>;
  runNow(input: ScheduleRunNowInput): Promise<ScheduleTaskRunResult>;
  triggerExternal(input: ScheduleExternalTriggerInput): Promise<ScheduleTaskRunResult>;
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
