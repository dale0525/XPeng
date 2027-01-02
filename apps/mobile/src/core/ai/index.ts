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
import {
  DEFAULT_AI_PRIVACY_SETTINGS,
  normalizeAiPrivacySettings,
  type AiConfigSummary,
  type AiController,
  type AiPrivacySettings,
  type AiProviderConfig,
  type AiTestResult,
  type AppAndDeviceVehicleSummary,
} from '../../../../../packages/protocol/src/ai-contracts.ts';
import type { ContextToolDeps } from './context-tools.ts';
import { weatherClient as defaultWeatherClient } from './weather-client.ts';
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
  type SchedulePileRunner,
  type VehicleCommandAdapter,
} from './vehicle-tools.ts';

export type { AiController, AiControllerState, AiConfigSummary } from '../../../../../packages/protocol/src/ai-contracts.ts';

/**
 * `createAiController` 依赖：
 * - `getConfigSummary` 为 #35 既有必填入口（UI 读配置摘要）；
 * - 其余为 #36 新增可注入依赖，全部可选，缺省走惰性原生默认接线或安全降级。
 */
export interface CreateAiControllerDeps extends ContextToolDeps {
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
  /** 已绑定常用私桩 MAC（用于注册 pile.start/pile.stop 工具与风险分级）。 */
  boundPileMac?: string | null;
  /** 实时读取已绑定常用私桩 MAC（优先于静态 boundPileMac）。 */
  getBoundPileMac?: () => string | null | Promise<string | null>;
  /** 蓝牙私桩启停执行器（与定时任务共用 runPileCommand）。 */
  pileRunner?: SchedulePileRunner;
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
  /** 可选显式只读感知依赖覆盖（等价于直接写在顶层字段）。 */
  contextTools?: Partial<ContextToolDeps>;
  /** 车况最近一次接收时间（ms）；用于快照 statusReceivedAt。 */
  getLastStatusAt?: () => number | null;
  /** 当前 MQTT 连续重连尝试次数。 */
  getReconnectAttempt?: () => number;
  /** 最近一次 BLE RSSI 读数。 */
  getLastRssi?: () => number | null;
  /** 最近一次自动解闭锁抑制原因。 */
  getLastSuppressionReason?: () => string | null;
  /** 远程启动本地剩余倒计时（秒）。 */
  getRemoteStartRemainingSec?: () => number | null;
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
  getPrivacySettings?(): Promise<AiPrivacySettings>;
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

type LazyCarBridge = NonNullable<CreateAiControllerDeps['carLink']> & LazyCarRuntime;
type LazyBleBridge = NonNullable<CreateAiControllerDeps['bleLink']> & LazyBleRuntime;

interface LazyCarRuntime {
  linkState?: string;
  latencyMs?: number | null;
  reconnectAttempt?: number;
  lastStatusAt?: number | null;
}

interface LazyBleRuntime {
  deviceBattery?: () => Promise<{ level?: number | null; isCharging?: boolean | null } | null>;
  networkTransport?: () => Promise<string>;
  isIgnoringBatteryOptimizations?: () => Promise<boolean | null>;
  reverseGeocode?: (lat: number, lon: number, timeoutMs?: number) => Promise<string | null>;
  currentWifiSsid?: () => Promise<string>;
  currentLocation?: (
    maxAgeMs?: number,
    timeoutMs?: number,
  ) => Promise<{ lat: number; lon: number } | null>;
  locationPermission?: () => Promise<{ granted: boolean; locationEnabled: boolean; precise?: boolean }>;
  bluetoothEnabled?: () => Promise<boolean | null>;
  lastRssi?: number | null;
  lastSuppressionReason?: string | null;
  proximityEnabled?: boolean;
  uiState?: { connected?: boolean };
  suppression?: { wifiSsids: string[]; places: unknown[] };
}

/** 统一惰性桥：car/ble 各只 require 一次，运行时字段与车控方法共用同一对象。 */
function lazyCarBridge(): LazyCarBridge | null {
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const mod = require('../car') as { carLink?: LazyCarBridge };
    return mod?.carLink ?? null;
  } catch {
    return null;
  }
}

function lazyBleBridge(): LazyBleBridge | null {
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const mod = require('../ble') as { bleLink?: LazyBleBridge };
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

  // 每次读取实时隐私开关：显式顶层 getter > 显式嵌套 contextTools getter > 配置 store（失败全关）。
  const nestedPrivacyGetter = deps.contextTools?.getPrivacySettings;
  const getPrivacySettings = async (): Promise<AiPrivacySettings> => {
    try {
      if (deps.getPrivacySettings) {
        return normalizeAiPrivacySettings(await deps.getPrivacySettings());
      }
      if (nestedPrivacyGetter) {
        return normalizeAiPrivacySettings(await nestedPrivacyGetter());
      }
      const store = lazyConfigStore();
      if (store?.getPrivacySettings) {
        return normalizeAiPrivacySettings(await store.getPrivacySettings());
      }
      return { ...DEFAULT_AI_PRIVACY_SETTINGS };
    } catch {
      return { ...DEFAULT_AI_PRIVACY_SETTINGS };
    }
  };

  // 只读感知工具运行依赖：显式顶层字段优先，其次 nested contextTools，最后惰性原生默认。
  const nestedContextTools = deps.contextTools ?? {};
  const contextTools = { ...nestedContextTools } as ContextToolDeps;
  for (const [key, value] of Object.entries(deps)) {
    if (key === 'contextTools' || value === undefined) continue;
    (contextTools as unknown as Record<string, unknown>)[key] = value;
  }
  // 不覆盖显式传入的嵌套隐私 getter；仅当顶层显式 getter 存在或两者都缺省时才接线。
  if (deps.getPrivacySettings || !nestedPrivacyGetter) {
    contextTools.getPrivacySettings = () => getPrivacySettings();
  }
  if (!contextTools.weatherClient) contextTools.weatherClient = defaultWeatherClient;
  if (!contextTools.getMqttInfo) {
    contextTools.getMqttInfo = () => {
      const car = lazyCarBridge();
      return {
        linkState: typeof car?.linkState === 'string' ? car.linkState : 'idle',
        latencyMs:
          typeof car?.latencyMs === 'number' && Number.isFinite(car.latencyMs) ? car.latencyMs : null,
        reconnectAttempt:
          typeof deps.getReconnectAttempt === 'function'
            ? deps.getReconnectAttempt()
            : typeof car?.reconnectAttempt === 'number' && Number.isFinite(car.reconnectAttempt)
              ? car.reconnectAttempt
              : 0,
      };
    };
  }
  if (!contextTools.getBleInfo) {
    contextTools.getBleInfo = () => {
      const ble = lazyBleBridge();
      return {
        connected: ble?.uiState?.connected === true,
        lastRssi:
          typeof deps.getLastRssi === 'function'
            ? deps.getLastRssi()
            : typeof ble?.lastRssi === 'number' && Number.isFinite(ble.lastRssi)
              ? ble.lastRssi
              : null,
        proximityAutoUnlockEnabled: ble?.proximityEnabled === true,
        lastSuppressionReason:
          typeof deps.getLastSuppressionReason === 'function'
            ? deps.getLastSuppressionReason()
            : typeof ble?.lastSuppressionReason === 'string' && ble.lastSuppressionReason
              ? ble.lastSuppressionReason
              : null,
      };
    };
  }
  if (!contextTools.getBattery) {
    contextTools.getBattery = async () => {
      const ble = lazyBleBridge();
      try {
        return ble?.deviceBattery ? await ble.deviceBattery() : null;
      } catch {
        return null;
      }
    };
  }
  if (!contextTools.getNetworkTransport) {
    contextTools.getNetworkTransport = async () => {
      const ble = lazyBleBridge();
      try {
        return ble?.networkTransport ? await ble.networkTransport() : 'none';
      } catch {
        return 'none';
      }
    };
  }
  if (!contextTools.getIgnoringBatteryOptimizations) {
    contextTools.getIgnoringBatteryOptimizations = async () => {
      const ble = lazyBleBridge();
      try {
        return ble?.isIgnoringBatteryOptimizations
          ? await ble.isIgnoringBatteryOptimizations()
          : null;
      } catch {
        return null;
      }
    };
  }
  if (!contextTools.reverseGeocode) {
    contextTools.reverseGeocode = async (lat, lon, timeoutMs) => {
      const ble = lazyBleBridge();
      try {
        return ble?.reverseGeocode ? await ble.reverseGeocode(lat, lon, timeoutMs) : null;
      } catch {
        return null;
      }
    };
  }
  if (!contextTools.currentLocation) {
    contextTools.currentLocation = async (maxAgeMs, timeoutMs) => {
      const ble = lazyBleBridge();
      try {
        return ble?.currentLocation ? await ble.currentLocation(maxAgeMs, timeoutMs) : null;
      } catch {
        return null;
      }
    };
  }
  if (!contextTools.locationPermission) {
    contextTools.locationPermission = async () => {
      const ble = lazyBleBridge();
      try {
        return ble?.locationPermission ? await ble.locationPermission() : null;
      } catch {
        return null;
      }
    };
  }
  if (!contextTools.currentSsid) {
    contextTools.currentSsid = async () => {
      const ble = lazyBleBridge();
      try {
        return ble?.currentWifiSsid ? await ble.currentWifiSsid() : null;
      } catch {
        return null;
      }
    };
  }
  if (!contextTools.getSuppression) {
    contextTools.getSuppression = () => {
      const ble = lazyBleBridge();
      const rules = ble?.suppression;
      return rules && Array.isArray(rules.wifiSsids)
        ? { wifiSsids: rules.wifiSsids }
        : null;
    };
  }
  if (!contextTools.getFrequentPlaces) {
    contextTools.getFrequentPlaces = () => {
      const ble = lazyBleBridge();
      const places = ble?.suppression?.places;
      return Array.isArray(places) ? (places as never) : [];
    };
  }
  if (!contextTools.vehicles && !contextTools.getVehicles) {
    contextTools.getVehicles = (): AppAndDeviceVehicleSummary[] => [];
  }
  if (!contextTools.getBluetoothEnabled && deps.bluetoothEnabled === undefined) {
    const ble = lazyBleBridge();
    contextTools.getBluetoothEnabled = async () => {
      try {
        return ble?.bluetoothEnabled ? await ble.bluetoothEnabled() : null;
      } catch {
        return null;
      }
    };
  }


  const sendCommand: VehicleCommandAdapter | undefined =
    deps.sendCommand ??
    (deps.carLink
      ? async (def, timeoutMs, auth) => deps.carLink!.send(def, timeoutMs, auth)
      : async (def, timeoutMs, auth) => {
          const carLink = lazyCarBridge();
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
            const bleLink = lazyBleBridge();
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
    try {
      const lastStatusAt =
        typeof deps.getLastStatusAt === 'function'
          ? deps.getLastStatusAt()
          : lazyCarBridge()?.lastStatusAt ?? null;
      if (typeof lastStatusAt === 'number' && Number.isFinite(lastStatusAt)) {
        ctx.statusReceivedAt = lastStatusAt;
      }
    } catch {
      // 保持上下文自带 statusReceivedAt。
    }
    try {
      const remaining =
        typeof deps.getRemoteStartRemainingSec === 'function'
          ? deps.getRemoteStartRemainingSec()
          : null;
      if (typeof remaining === 'number' && Number.isFinite(remaining)) {
        ctx.remoteStartRemainingSec = remaining;
      }
    } catch {
      // 保持上下文自带 remoteStartRemainingSec。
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
    getPrivacySettings,
    contextTools,
    ...(deps.getVehicleStatus ? { getVehicleStatus: deps.getVehicleStatus } : {}),
    ...(deps.subscribeVehicleStatus ? { subscribeVehicleStatus: deps.subscribeVehicleStatus } : {}),
    ...(typeof deps.getLastStatusAt === 'function'
      ? { getLastStatusAt: deps.getLastStatusAt }
      : lazyCarBridge()
        ? { getLastStatusAt: () => lazyCarBridge()?.lastStatusAt ?? null }
        : {}),
    ...(typeof deps.getRemoteStartRemainingSec === 'function'
      ? { getRemoteStartRemainingSec: deps.getRemoteStartRemainingSec }
      : {}),
    sendCommand,
    ...(deps.bleWrite ? { bleWrite: deps.bleWrite } : {}),
    ...(executePreparedV2 ? { executePreparedV2 } : {}),
    ...(remoteStart ? { remoteStart } : {}),
    ...(deps.executeRemoteStart ? { executeRemoteStart: deps.executeRemoteStart } : {}),
    ...(deps.boundPileMac !== undefined ? { boundPileMac: deps.boundPileMac } : {}),
    ...(deps.getBoundPileMac ? { getBoundPileMac: deps.getBoundPileMac } : {}),
    ...(deps.pileRunner ? { pileRunner: deps.pileRunner } : {}),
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
export { maskAiApiKey, statusLocationAvailableLight } from './tool-engine.ts';
export { buildToolRegistry } from './tool-registry.ts';
export {
  createWeatherClient,
  createOpenMeteoProvider,
  weatherClient,
  WeatherRequestError,
  WEATHER_TIMEOUT_MS,
  WEATHER_CACHE_TTL_MS,
  OPEN_METEO_BASE_URL,
} from './weather-client.ts';
export {
  executeContextTool,
  getAppAndDeviceContext,
  getLocationContext,
  getWifiContext,
  getWeatherContext,
  isContextToolAllowed,
  isContextToolName,
  readRealtimePrivacy,
} from './context-tools.ts';
export type {
  OpenAiClient,
  OpenAiClientDeps,
  StreamTransport,
  FetchLike,
} from './openai-client.ts';
