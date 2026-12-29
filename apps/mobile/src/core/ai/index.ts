/**
 * AI 车控助手控制面工厂（Issue #36）。
 *
 * 对外保持 #35 冻结的 `AiController` / `AiControllerState` 契约与 `createAiController(deps)`
 * 入口；实现委托给 `tool-engine.ts`，本文件只负责把可选注入依赖安全接线：
 * - 所有依赖（OpenAI 客户端/传输、车辆上下文、车控通道、时钟/定时器、会话存储）均可注入，
 *   Node 单测无需 RN 运行时；
 * - 默认路径惰性 `require` `ai-config-store` / `car` / `ble`，模块顶层不 import `react-native`，
 *   不实例化 `NativeEventEmitter`，也不缓存明文 API Key；
 * - 原生 `AiStream` 桥仅在 `openai-client` 真正发请求时惰性探测，Node 下自动回退 fetch/注入传输。
 */
import type {
  AiConfigSummary,
  AiController,
  AiProviderConfig,
  AiTestResult,
} from '../../../../../packages/protocol/src/ai-contracts.ts';
import type { VehicleStatus } from '../../../../../packages/protocol/src/vehicles.ts';
import { AiSessionStore } from './ai-session-store.ts';
import {
  createNativeAiStreamTransport,
  createOpenAiClient,
  type AiStreamEmitterLike,
  type FetchLike,
  type NativeAiStreamModule,
  type OpenAiClient,
  type OpenAiClientDeps,
  type OpenAiRuntimeConfig,
  type StreamTransport,
} from './openai-client.ts';
import { createToolEngine, normalizedHttpsOrigin, readConsistentConfigSnapshot } from './tool-engine.ts';
import {
  normalizeVehicleContext,
  type BleWriteAdapter,
  type NormalizedVehicleContext,
  type RemoteStartExecutionResult,
  type RemoteStartRuntimeConfig,
  type VehicleCommandAdapter,
} from './vehicle-tools.ts';

export type { AiController, AiControllerState, AiConfigSummary } from '../../../../../packages/protocol/src/ai-contracts.ts';

/**
 * `createAiController` 依赖：
 * - `getConfigSummary` 为 #35 既有必填入口（UI 读配置摘要）；
 * - 其余为 #36 新增可注入依赖，全部可选，缺省走惰性原生默认接线或安全降级。
 */
export interface CreateAiControllerDeps {
  /** 读取当前 BYOK 配置摘要（不含明文 Key）。 */
  getConfigSummary(): Promise<AiConfigSummary>;

  /** 每次模型请求前读取明文 API Key（仅用于本次 Authorization 头，不缓存/不落日志）。 */
  getApiKey?: () => Promise<string | null>;
  /** 每次模型请求前读取当前配置（通常取自摘要，不含明文 Key 亦可）。 */
  getConfig?: () => Promise<OpenAiRuntimeConfig | null>;

  /** 注入 OpenAI 客户端或底层传输（Node 单测用）。 */
  openAiClient?: OpenAiClient;
  client?: OpenAiClient;
  openAiClientDeps?: OpenAiClientDeps;
  fetch?: FetchLike;
  streamTransport?: StreamTransport;
  transport?: StreamTransport;
  nativeTransport?: StreamTransport | null;
  resolveNative?: () => StreamTransport | null;
  /** 若直接注入原生桥模块，可一并给 emitter；否则交给 openai-client 惰性探测。 */
  nativeAiStreamModule?: NativeAiStreamModule;
  nativeAiStreamEmitter?: AiStreamEmitterLike | ((module: NativeAiStreamModule) => AiStreamEmitterLike);

  /** 车辆上下文：可返回原始 `Vehicle` 或 `{ vehicle, status, isOwner, ... }` 包装。 */
  vehicleProvider?: () => unknown | Promise<unknown>;
  getVehicle?: () => unknown | Promise<unknown>;
  /** 已归一化的上下文读取器（优先级高于 vehicleProvider）。 */
  getVehicleContext?: () => NormalizedVehicleContext | null | Promise<NormalizedVehicleContext | null>;
  uidProvider?: () => string | number | null | undefined | Promise<string | number | null | undefined>;
  initialUid?: string | number | null;
  initialVin?: string | null;
  isOwner?: boolean | (() => boolean | Promise<boolean>);
  getVehicleStatus?: () => VehicleStatus | null;
  subscribeVehicleStatus?: (listener: (status: VehicleStatus) => void) => () => void;

  /** 车控通道注入：#36 提供显式适配器；也兼容直接注入 carLink / bleLink 风格对象。 */
  sendCommand?: VehicleCommandAdapter;
  carLink?: {
    send(
      def: Parameters<VehicleCommandAdapter>[0],
      timeoutMs?: number,
      auth?: Parameters<VehicleCommandAdapter>[2],
    ): Promise<Awaited<ReturnType<VehicleCommandAdapter>>>;
  };
  bleWrite?: BleWriteAdapter;
  executePreparedV2?: (
    vin: string,
    commandCode: number,
    auth: Parameters<VehicleCommandAdapter>[2],
    commandId: string,
    args: Record<string, unknown>,
    shouldAbort?: () => boolean,
  ) => Promise<{ code: number }>;
  bleLink?: {
    executePreparedV2?(
      vin: string,
      commandCode: number,
      expectCommandAck?: boolean,
      auth?: Parameters<VehicleCommandAdapter>[2],
      commandId?: string,
      args?: Record<string, unknown>,
      shouldAbort?: () => boolean,
    ): Promise<{ code: number }>;
  };
  remoteStart?: RemoteStartRuntimeConfig;
  executeRemoteStart?: (input: {
    vin: string;
    uid: string;
    auth: Parameters<VehicleCommandAdapter>[2];
    args: Record<string, unknown>;
    now: number;
  }) => Promise<RemoteStartExecutionResult> | RemoteStartExecutionResult;

  sessionStore?: AiSessionStore;
  clock?: () => number;
  now?: () => number;
  setTimeout?: (fn: () => void, ms: number) => unknown;
  clearTimeout?: (handle: unknown) => void;
  timers?: {
    setTimeout?: (fn: () => void, ms: number) => unknown;
    clearTimeout?: (handle: unknown) => void;
  };
  /** 可选诊断日志出口；引擎默认不输出任何对话文本或密钥。 */
  diagLog?: (line: string) => void;
  maxToolSteps?: number;
  confirmationTtlMs?: number;
  pendingWindowMs?: number;
  commandTimeoutMs?: number;
  streamTimeoutMs?: number;
  testTimeoutMs?: number;
  systemPrompt?: string;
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

interface LazyConfigStore {
  getConfigSummary(): Promise<AiConfigSummary>;
  getApiKey(): Promise<string | null>;
}

function lazyConfigStore(): LazyConfigStore | null {
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const mod = require('../ai-config-store') as { aiConfigStore?: LazyConfigStore };
    return mod?.aiConfigStore ?? null;
  } catch {
    return null;
  }
}

function lazyCarLink(): CreateAiControllerDeps['carLink'] | null {
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const mod = require('../car') as { carLink?: CreateAiControllerDeps['carLink'] };
    return mod?.carLink ?? null;
  } catch {
    return null;
  }
}

function lazyBleLink(): CreateAiControllerDeps['bleLink'] | null {
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const mod = require('../ble') as { bleLink?: CreateAiControllerDeps['bleLink'] };
    return mod?.bleLink ?? null;
  } catch {
    return null;
  }
}

interface LazySessionStore {
  call(
    path: string,
    body?: unknown,
    options?: { retryOnExpired?: boolean },
  ): Promise<unknown>;
  refreshNow(): Promise<unknown>;
}

interface LazyNativeStorage {
  storageGet(key: string): Promise<string | null>;
  storageSet(key: string, value: string): Promise<void>;
  storageRemove(key: string): Promise<void>;
}

/**
 * 远程启动默认接线：生产复用数字钥匙材料端点 / `carLink.send` / `sessionStore.refreshNow`。
 * 全部在函数内惰性 require，Node 单测不会把 RN 模块拉进来；取不到时返回 null，由执行层明确报错。
 */
function lazyRemoteStart(): RemoteStartRuntimeConfig | null {
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const sessionMod = require('../session') as { sessionStore?: LazySessionStore };
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const carMod = require('../car') as {
      carLink?: {
        send(command: unknown, timeoutMs?: number, auth?: Parameters<VehicleCommandAdapter>[2]): Promise<unknown>;
        vin?: string | null;
      };
    };
    const sessionStore = sessionMod?.sessionStore;
    const carLink = carMod?.carLink;
    if (!sessionStore || !carLink || typeof carLink.send !== 'function') return null;
    let native: LazyNativeStorage | null = null;
    try {
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const nativeMod = require('../native') as { native?: LazyNativeStorage };
      native = nativeMod?.native ?? null;
    } catch {
      native = null;
    }
    return {
      fetchAuthData: async (vin?: string) => {
        const targetVin = vin ?? carLink.vin ?? '';
        if (!targetVin) throw new Error('远程启动缺少车辆 VIN');
        return sessionStore.call(
          ['/digital-key/v1/key/ble/', 'getXp', 'KeyAuthData'].join(''),
          { vin: targetVin, count: 300, autoCreateKey: false },
          { retryOnExpired: false },
        );
      },
      sendCommand: (command, timeoutMs, auth) =>
        carLink.send(command as never, timeoutMs, auth) as Promise<never>,
      refreshSession: () => sessionStore.refreshNow(),
      currentVin: () => carLink.vin ?? null,
      storage: {
        get: async (key) => {
          try {
            return (await native?.storageGet(key)) ?? null;
          } catch {
            return null;
          }
        },
        set: async (key, value) => {
          try {
            await native?.storageSet(key, value);
          } catch {}
        },
        remove: async (key) => {
          try {
            await native?.storageRemove(key);
          } catch {}
        },
      },
    };
  } catch {
    return null;
  }
}

/**
 * 设置页「测试连接」入口（#37 seam）。
 *
 * 行为与聊天请求完全一致：同一个 `openai-client`、同一条 `resolveTransport()` 传输
 * 与错误分类；`draft.apiKey` 为空时惰性读取已保存 Key，仅用于本次 Authorization，
 * 绝不写回草稿、摘要、返回值或日志。测试请求固定 `stream:false, max_tokens:1`。
 */
export type TestAiConnectionDeps = Partial<Pick<
  CreateAiControllerDeps,
  | 'openAiClient'
  | 'client'
  | 'openAiClientDeps'
  | 'fetch'
  | 'streamTransport'
  | 'transport'
  | 'nativeTransport'
  | 'resolveNative'
  | 'clock'
  | 'now'
  | 'setTimeout'
  | 'clearTimeout'
  | 'testTimeoutMs'
  | 'getApiKey'
  | 'getConfigSummary'
>>;


export async function testAiConnection(
  draft: AiProviderConfig,
  deps: TestAiConnectionDeps = {},
): Promise<AiTestResult> {
  // 入口一次性冻结草稿与保存配置快照；后续同源比对、取 Key 与发请求都只用冻结值，
  // 消除 check-then-use 分离（等待期间草稿地址被改也不能把旧 Key 发往新端点）。
  const draftBaseUrl = draft.baseUrl;
  const draftModel = draft.model;
  const draftReasoningEffort = draft.reasoningEffort;
  const draftProviderId = draft.providerId;
  let apiKey = typeof draft.apiKey === 'string' ? draft.apiKey.trim() : '';
  if (!apiKey) {
    // 空 Key 回退读取已保存 Key：摘要与 Key 必须来自同一配置版本（前后摘要一致 + 掩码匹配），
    // 且草稿地址与保存配置同源；任一不满足立即中止，0 请求发出。
    const readSummary = async (): Promise<AiConfigSummary> => {
      if (deps.getConfigSummary) return deps.getConfigSummary();
      const store = lazyConfigStore();
      if (!store) throw new Error('config store unavailable');
      return store.getConfigSummary();
    };
    const readKey = async (): Promise<string | null> => {
      if (deps.getApiKey) return deps.getApiKey();
      const store = lazyConfigStore();
      return store ? store.getApiKey() : null;
    };
    const draftOrigin = normalizedHttpsOrigin(draftBaseUrl);
    const originMismatchMessage =
      '接口地址已变更或无法确认已保存配置的服务地址，不能复用已保存的 API Key，请重新输入新端点的 API Key';
    let snapshotRead: Awaited<ReturnType<typeof readConsistentConfigSnapshot>>;
    try {
      snapshotRead = await readConsistentConfigSnapshot(readSummary, readKey, {
        beforeKey: (summaryBefore) => {
          const savedOrigin = normalizedHttpsOrigin(summaryBefore.baseUrl);
          return !!draftOrigin && !!savedOrigin && draftOrigin === savedOrigin;
        },
        beforeKeyFailureMessage: originMismatchMessage,
      });
    } catch {
      return {
        ok: false,
        errorCode: 'not_configured',
        message:
          '接口地址已变更或无法确认已保存配置的服务地址，不能复用已保存的 API Key，请重新输入新端点的 API Key',
      };
    }
    if (!snapshotRead.ok) {
      return {
        ok: false,
        errorCode: snapshotRead.errorCode,
        message: snapshotRead.message,
      };
    }
    const savedOrigin = normalizedHttpsOrigin(snapshotRead.summary.baseUrl);
    if (!draftOrigin || !savedOrigin || draftOrigin !== savedOrigin) {
      return {
        ok: false,
        errorCode: 'not_configured',
        message: originMismatchMessage,
      };
    }
    apiKey = snapshotRead.apiKey;
  }
  const config: OpenAiRuntimeConfig = {
    providerId: draftProviderId,
    baseUrl: draftBaseUrl,
    model: draftModel,
    reasoningEffort: draftReasoningEffort,
    ...(apiKey ? { apiKey } : {}),
  };
  const clock = deps.clock ?? deps.now;
  const setTimer = deps.setTimeout;
  const clearTimer = deps.clearTimeout;
  const injectedTransport = deps.streamTransport ?? deps.transport;
  const client =
    deps.openAiClient ??
    deps.client ??
    createOpenAiClient({
      ...(deps.openAiClientDeps ?? {}),
      ...(deps.fetch ? { fetch: deps.fetch } : {}),
      ...(injectedTransport ? { streamTransport: injectedTransport } : {}),
      ...(deps.nativeTransport !== undefined ? { nativeTransport: deps.nativeTransport } : {}),
      ...(deps.resolveNative ? { resolveNative: deps.resolveNative } : {}),
      ...(clock ? { clock } : {}),
      ...(setTimer ? { setTimeout: setTimer } : {}),
      ...(clearTimer ? { clearTimeout: clearTimer } : {}),
      ...(deps.testTimeoutMs ? { testTimeoutMs: deps.testTimeoutMs } : {}),
    });
  return client.testConnection({
    config,
    ...(deps.testTimeoutMs ? { timeoutMs: deps.testTimeoutMs } : {}),
  });
}

export function createAiController(deps: CreateAiControllerDeps): AiController {
  const clock = deps.clock ?? deps.now;
  const setTimer = deps.setTimeout ?? deps.timers?.setTimeout;
  const clearTimer = deps.clearTimeout ?? deps.timers?.clearTimeout;
  const sessionStore =
    deps.sessionStore ??
    new AiSessionStore({
      uid: deps.initialUid,
      vin: deps.initialVin,
    });

  const getConfigSummary = async (): Promise<AiConfigSummary> => {
    try {
      if (deps.getConfigSummary) return await deps.getConfigSummary();
      const store = lazyConfigStore();
      return store ? await store.getConfigSummary() : emptySummary();
    } catch {
      return emptySummary();
    }
  };

  const getApiKey = async (): Promise<string | null> => {
    try {
      if (deps.getApiKey) return await deps.getApiKey();
      const store = lazyConfigStore();
      return store ? await store.getApiKey() : null;
    } catch {
      return null;
    }
  };

  const getConfig = async (): Promise<OpenAiRuntimeConfig | null> => {
    if (!deps.getConfig) return null;
    try {
      return await deps.getConfig();
    } catch {
      return null;
    }
  };

  const sendCommand: VehicleCommandAdapter | undefined =
    deps.sendCommand ??
    (deps.carLink
      ? async (def, timeoutMs, auth) => deps.carLink!.send(def, timeoutMs, auth)
      : async (def, timeoutMs, auth) => {
          const carLink = lazyCarLink();
          if (!carLink) return { ok: false, msgId: '', error: '车控通道未就绪' };
          return carLink.send(def, timeoutMs, auth);
        });

  const executePreparedV2 =
    deps.executePreparedV2 ??
    (deps.bleLink?.executePreparedV2
      ? async (
          vin: string,
          commandCode: number,
          auth: Parameters<VehicleCommandAdapter>[2],
          commandId: string,
          args: Record<string, unknown>,
          shouldAbort?: () => boolean,
        ) => {
          const res = await deps.bleLink!.executePreparedV2!(
            vin,
            commandCode,
            true,
            auth,
            commandId,
            args,
            shouldAbort,
          );
          return { code: res.code };
        }
      : deps.bleWrite
        ? undefined
        : async (
            vin: string,
            commandCode: number,
            auth: Parameters<VehicleCommandAdapter>[2],
            commandId: string,
            args: Record<string, unknown>,
            shouldAbort?: () => boolean,
          ) => {
            const bleLink = lazyBleLink();
            if (!bleLink?.executePreparedV2) throw new Error('蓝牙车控通道未就绪');
            const res = await bleLink.executePreparedV2(
              vin,
              commandCode,
              true,
              auth,
              commandId,
              args,
              shouldAbort,
            );
            return { code: res.code };
          });

  const vehicleContext = async (): Promise<NormalizedVehicleContext | null> => {
    let raw: unknown = null;
    try {
      if (deps.getVehicleContext) raw = await deps.getVehicleContext();
      else if (deps.vehicleProvider) raw = await deps.vehicleProvider();
      else if (deps.getVehicle) raw = await deps.getVehicle();
    } catch {
      raw = null;
    }
    let fallbackUid: string | number | null | undefined = deps.initialUid;
    if (deps.uidProvider) {
      try {
        fallbackUid = await deps.uidProvider();
      } catch {
        // 保持 initialUid/空 UID 兜底。
      }
    }
    const ctx = normalizeVehicleContext(raw, fallbackUid);
    if (!ctx) return null;
    if (!ctx.uid && fallbackUid !== null && fallbackUid !== undefined) {
      ctx.uid = String(fallbackUid).trim();
    }
    if (deps.isOwner !== undefined) {
      try {
        ctx.isOwner =
          typeof deps.isOwner === 'function' ? (await deps.isOwner()) === true : deps.isOwner === true;
      } catch {
        ctx.isOwner = false;
      }
    }
    if (deps.getVehicleStatus) {
      try {
        const status = deps.getVehicleStatus();
        if (status) ctx.status = status;
      } catch {
        // 保持上下文自带 status。
      }
    }
    return ctx;
  };

  let nativeTransport: StreamTransport | null | undefined = deps.nativeTransport;
  if (
    nativeTransport === undefined &&
    deps.nativeAiStreamModule &&
    deps.nativeAiStreamEmitter
  ) {
    try {
      nativeTransport = createNativeAiStreamTransport(
        deps.nativeAiStreamModule,
        deps.nativeAiStreamEmitter,
      );
    } catch {
      nativeTransport = null;
    }
  }

  const injectedTransport = deps.streamTransport ?? deps.transport;
  const client =
    deps.openAiClient ??
    deps.client ??
    createOpenAiClient({
      ...(deps.openAiClientDeps ?? {}),
      ...(deps.fetch ? { fetch: deps.fetch } : {}),
      ...(injectedTransport ? { streamTransport: injectedTransport } : {}),
      ...(nativeTransport !== undefined ? { nativeTransport } : {}),
      ...(deps.resolveNative ? { resolveNative: deps.resolveNative } : {}),
      ...(clock ? { clock } : {}),
      ...(setTimer ? { setTimeout: setTimer } : {}),
      ...(clearTimer ? { clearTimeout: clearTimer } : {}),
      ...(deps.streamTimeoutMs ? { timeoutMs: deps.streamTimeoutMs } : {}),
      ...(deps.testTimeoutMs ? { testTimeoutMs: deps.testTimeoutMs } : {}),
    });

  const remoteStart = deps.remoteStart ?? lazyRemoteStart();
  return createToolEngine({
    sessionStore,
    openAiClient: client,
    ...(clock ? { clock } : {}),
    ...(setTimer ? { setTimeout: setTimer } : {}),
    ...(clearTimer ? { clearTimeout: clearTimer } : {}),
    ...(deps.maxToolSteps !== undefined ? { maxToolSteps: deps.maxToolSteps } : {}),
    ...(deps.confirmationTtlMs !== undefined ? { confirmationTtlMs: deps.confirmationTtlMs } : {}),
    ...(deps.pendingWindowMs !== undefined ? { pendingWindowMs: deps.pendingWindowMs } : {}),
    ...(deps.commandTimeoutMs !== undefined ? { commandTimeoutMs: deps.commandTimeoutMs } : {}),
    ...(deps.streamTimeoutMs !== undefined ? { streamTimeoutMs: deps.streamTimeoutMs } : {}),
    ...(deps.systemPrompt !== undefined ? { systemPrompt: deps.systemPrompt } : {}),
    getConfigSummary,
    getConfig,
    getApiKey,
    vehicleContext,
    ...(deps.getVehicleStatus ? { getVehicleStatus: deps.getVehicleStatus } : {}),
    ...(deps.subscribeVehicleStatus ? { subscribeVehicleStatus: deps.subscribeVehicleStatus } : {}),
    sendCommand,
    ...(deps.bleWrite ? { bleWrite: deps.bleWrite } : {}),
    ...(executePreparedV2 ? { executePreparedV2 } : {}),
    ...(remoteStart ? { remoteStart } : {}),
    ...(deps.executeRemoteStart ? { executeRemoteStart: deps.executeRemoteStart } : {}),
  });
}

export {
  createOpenAiClient,
  createFetchStreamTransport,
  createNativeAiStreamTransport,
  resolveNativeAiStreamTransport,
  classifyHttpError,
} from './openai-client.ts';
export { AiSessionStore } from './ai-session-store.ts';
export { maskAiApiKey } from './tool-engine.ts';
export { buildToolRegistry } from './tool-registry.ts';
export type {
  OpenAiClient,
  OpenAiClientDeps,
  StreamTransport,
  FetchLike,
} from './openai-client.ts';
