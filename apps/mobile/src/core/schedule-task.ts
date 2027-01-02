/**
 * 定时任务无界面入口与运行时装配（Issue #63 / #65）。
 *
 * 原生 `ScheduleHeadlessService` 拉起 RN 运行时后按任务名 `XpengScheduleTask` 找到这里；
 * 本文件负责：
 * - 装配 `createScheduleRuntime`（固定规则 + AI 后台执行器）并注册到 `schedule-task-registry`，
 *   保证进程被杀后的 headless 冷启动也能直接执行任务；
 * - 把真实车控通道（`carLink.send`）、BLE 私桩（`runPileCommand`）、原生通知（`notify`）、
 *   会话存储（`sessionStore`）与 AI 配置（`aiConfigStore`）接入运行时；
 * - 提供全量闹钟同步 `syncScheduleAlarms`（App 回前台 / 任务增删改后调用）；
 * - 妥善处理异常、超时边界与未注册 runner 情况，绝不抛异常弄崩进程。
 *
 * 注意：任务必须自己 resolve，RN HeadlessJsTask 才会释放 wake lock 与 JS 运行时。
 */
import { AppRegistry } from 'react-native';
import type { ScheduleHeadlessPayload, ScheduleTaskRunResult } from '@xpeng/protocol';
import type { ControlAuthContext } from '@xpeng/protocol/src/ai-control-gate.ts';
import type { VehicleStatus } from '@xpeng/protocol/src/vehicles.ts';
import { vehicleLocationFromStatus } from '@xpeng/protocol/src/vehicle-location.ts';
import { xpLog, native, readSelectedVin } from './native';
import { ScheduleTaskRegistryError, runScheduleTask } from './schedule-task-registry.ts';
import {
  installNativeScheduleCsprng,
  notify as notifyNative,
  syncAlarms as syncNativeAlarms,
  type ScheduleAlarmInput,
  type ScheduleAlarmSyncResult,
} from './native-schedule.ts';
import { createScheduleRuntime, type ScheduleRuntime } from './schedule-runtime.ts';
import { listScheduleTasks, getBoundPileMac, getScheduleTask } from './schedule-store.ts';
import {
  SCHEDULE_TRIGGER_SOURCES,
  normalizePileMac,
  type ScheduleTask,
  type ScheduleTriggerSource,
} from '@xpeng/protocol/src/schedule-contracts.ts';
import { carLink } from './car';
import { bleLink } from './ble';
import { sessionStore } from './session';
import { aiConfigStore } from './ai-config-store';
import { weatherClient } from './ai/weather-client';
import { runPileCommand } from './pile';
import { readVehicleCache, type VehicleCacheStorage } from './vehicle-cache';
import type { ContextToolDeps } from './ai/context-tools.ts';
import type { SchedulePileRunner } from './ai/vehicle-tools.ts';
import type { ScheduleGuardDeps } from './schedule-guards.ts';
import { buildScheduleAlarmInputs } from '../ui/schedule/schedule-ui-model.ts';
import { installSchedulePlugins } from './schedule-plugins.ts';

/** 比原生 shortService 90s 硬超时早 5s 收尾，留出清理与日志时间。 */
const HEADLESS_TIMEOUT_GUARD_MS = 85_000;

// ── App 注入的实时车辆/状态读取器（headless 下回落本地缓存） ──────────────

type ScheduleVehiclePreferred = { vin?: string; uid?: string };
let vehicleProvider:
  | ((preferred?: ScheduleVehiclePreferred) => unknown | Promise<unknown>)
  | null = null;
let statusProvider: (() => VehicleStatus | null) | null = null;

export function setScheduleVehicleProvider(
  fn: ((preferred?: ScheduleVehiclePreferred) => unknown | Promise<unknown>) | null,
): void {
  vehicleProvider = fn;
}

export function setScheduleStatusProvider(fn: (() => VehicleStatus | null) | null): void {
  statusProvider = fn;
}

const cacheStorage: VehicleCacheStorage = {
  get: (key) => native.storageGet(key).catch(() => null),
  set: async (key, value) => {
    await native.storageSet(key, value).catch(() => {});
  },
  remove: async (key) => {
    await native.storageRemove(key).catch(() => {});
  },
};

function withVehicleCapabilityFields(raw: unknown): unknown {
  if (!raw || typeof raw !== 'object') return raw;
  const rec = raw as Record<string, unknown>;
  const nested =
    rec.vehicle && typeof rec.vehicle === 'object'
      ? (rec.vehicle as Record<string, unknown>)
      : rec;
  const vehicleTypeCode =
    rec.vehicleTypeCode ?? nested.vehicleTypeCode ?? rec.typeCode ?? nested.typeCode;
  const fn = rec.function ?? nested.function;
  if (vehicleTypeCode === undefined && fn === undefined) return raw;
  return {
    ...rec,
    ...(vehicleTypeCode !== undefined ? { vehicleTypeCode } : {}),
    ...(fn !== undefined ? { function: fn } : {}),
  };
}

async function resolveScheduleVehicleContext(
  preferred?: ScheduleVehiclePreferred,
): Promise<unknown> {
  if (vehicleProvider) {
    try {
      const provided = await vehicleProvider(preferred);
      if (provided) return withVehicleCapabilityFields(provided);
    } catch {
      // 回落本地缓存
    }
  }
  const current = sessionStore.current;
  if (current.kind !== 'active') return null;
  const uid = current.session.uid;
  if (preferred?.uid && String(preferred.uid) !== String(uid)) return null;
  const cache = await readVehicleCache(cacheStorage, uid);
  if (!cache || cache.vehicles.length === 0) return null;
  const selected = await readSelectedVin(uid).catch(() => null);
  const targetVin = preferred?.vin || carLink.vin || selected || cache.vehicles[0]?.vin || '';
  const vehicle =
    cache.vehicles.find((item) => item.vin === targetVin) ??
    (preferred?.vin ? null : cache.vehicles[0] ?? null);
  if (!vehicle) return null;
  return {
    vehicle,
    vehicleTypeCode: vehicle.vehicleTypeCode,
    function: vehicle.function,
    status: statusProvider?.() ?? carLink.status ?? null,
    uid,
    isOwner: cache.profile?.type === 1,
  };
}

function currentStatus(): VehicleStatus | null {
  return statusProvider?.() ?? carLink.status ?? null;
}

const scheduleContextTools: ContextToolDeps = {
  getPrivacySettings: () => aiConfigStore.getPrivacySettings(),
  weatherClient,
  getVehicles: () => [],
  getBattery: async () => {
    try {
      return await bleLink.deviceBattery();
    } catch {
      return null;
    }
  },
  getNetworkTransport: async () => {
    try {
      return await bleLink.networkTransport();
    } catch {
      return 'none';
    }
  },
  getBluetoothEnabled: async () => {
    try {
      return await bleLink.bluetoothEnabled();
    } catch {
      return null;
    }
  },
  getIgnoringBatteryOptimizations: async () => {
    try {
      return await bleLink.isIgnoringBatteryOptimizations();
    } catch {
      return null;
    }
  },
  getMqttInfo: () => ({
    linkState: carLink.linkState,
    latencyMs: carLink.latencyMs,
    reconnectAttempt: carLink.reconnectAttempt,
  }),
  getBleInfo: () => ({
    connected: bleLink.uiState?.connected === true,
    lastRssi: typeof bleLink.lastRssi === 'number' ? bleLink.lastRssi : null,
    proximityAutoUnlockEnabled: bleLink.proximityEnabled === true,
    lastSuppressionReason: bleLink.lastSuppressionReason ?? null,
  }),
  currentLocation: async (maxAgeMs, timeoutMs) => {
    try {
      return await bleLink.currentLocation(maxAgeMs, timeoutMs);
    } catch {
      return null;
    }
  },
  // 车位置来自当前车况状态帧；先过隐私开关，关闭时绝不读取/暴露坐标。
  getVehicleLocation: async () => {
    try {
      const privacy = await aiConfigStore.getPrivacySettings();
      if (privacy?.allowLocation !== true) return null;
    } catch {
      return null;
    }
    return vehicleLocationFromStatus(currentStatus());
  },
  locationPermission: async () => {
    try {
      return await bleLink.locationPermission();
    } catch {
      return null;
    }
  },
  currentSsid: async () => {
    try {
      return await bleLink.currentWifiSsid();
    } catch {
      return null;
    }
  },
  getSuppression: () => {
    const rules = bleLink.suppression;
    return rules && Array.isArray(rules.wifiSsids)
      ? { wifiSsids: rules.wifiSsids, places: rules.places ?? [] }
      : null;
  },
  getFrequentPlaces: () => bleLink.suppression?.places ?? [],
  reverseGeocode: async (lat, lon, timeoutMs) => {
    try {
      return await bleLink.reverseGeocode(lat, lon, timeoutMs);
    } catch {
      return null;
    }
  },
};

const guardsDeps: ScheduleGuardDeps = {
  ...scheduleContextTools,
  getVehicleStatus: () => currentStatus(),
  getVehicleSnapshot: () => {
    const status = currentStatus();
    const soc = status?.instant?.charge?.battery_soc;
    return {
      batteryPercent: typeof soc === 'number' && Number.isFinite(soc) ? soc : null,
      online:
        carLink.linkState === 'online'
          ? true
          : carLink.linkState === 'offline'
            ? false
            : null,
      pileConnected: null,
      raw: status,
    };
  },
  isVehicleOnline: () => carLink.linkState === 'online',
  isPileConnected: async () => {
    let bound: string | null = null;
    try {
      bound = normalizePileMac(await getBoundPileMac());
    } catch {
      bound = null;
    }
    if (!bound) return false;
    try {
      const devices = await bleLink.scan(1500);
      return devices.some((device) => normalizePileMac(device.mac) === bound);
    } catch {
      return null;
    }
  },
  weatherClient,
};

async function ensureCarConnected(vin: string, uid: string): Promise<void> {
  if (!vin || !uid) return;
  const numericUid = Number(uid);
  if (!Number.isFinite(numericUid)) return;
  if (carLink.vin === vin && carLink.linkState === 'online') {
    if (!carLink.status) await carLink.readStatus().catch(() => {});
    return;
  }
  await carLink.connect(vin, numericUid);
}

function makeScheduleSender() {
  return async (
    def: Parameters<typeof carLink.send>[0],
    timeoutMs: number = 20_000,
    auth?: ControlAuthContext,
  ) => {
    const scheduleAuth = auth as { vin?: unknown; uid?: unknown } | undefined;
    const vin =
      typeof scheduleAuth?.vin === 'string' && scheduleAuth.vin ? scheduleAuth.vin : carLink.vin ?? '';
    const uid =
      typeof scheduleAuth?.uid === 'string' && scheduleAuth.uid
        ? scheduleAuth.uid
        : sessionStore.current.kind === 'active'
          ? String(sessionStore.current.session.uid)
          : '';
    await ensureCarConnected(vin, uid);
    return carLink.send(def, timeoutMs, auth ?? { origin: 'schedule', mode: 'rule' });
  };
}

const schedulePileRunner: SchedulePileRunner = async (request) => {
  return runPileCommand({
    mac: request.mac,
    action: request.action,
    auth: request.auth as unknown as ControlAuthContext,
    boundPileMac: request.boundPileMac ?? null,
    ...(typeof request.now === 'number' ? { now: request.now } : {}),
  });
};

const scheduleRemoteStart = {
  enabled: true,
  fetchAuthData: async (vin: string) => {
    const targetVin = vin || carLink.vin || '';
    if (!targetVin) throw new Error('远程启动缺少车辆 VIN');
    return sessionStore.call(
      ['/digital-key/v1/key/ble/', 'getXp', 'KeyAuthData'].join(''),
      { vin: targetVin, count: 300, autoCreateKey: false },
      { retryOnExpired: false },
    );
  },
  sendCommand: async (
    command: Parameters<typeof carLink.send>[0],
    timeoutMs: number,
    auth: { vin?: string; uid?: string } & Record<string, unknown>,
  ) => {
    const vin = typeof auth?.vin === 'string' && auth.vin ? auth.vin : carLink.vin ?? '';
    const uid =
      typeof auth?.uid === 'string' && auth.uid
        ? auth.uid
        : sessionStore.current.kind === 'active'
          ? String(sessionStore.current.session.uid)
          : '';
    await ensureCarConnected(vin, uid);
    return carLink.send(command, timeoutMs, auth as unknown as ControlAuthContext);
  },
  refreshSession: () => sessionStore.refreshNow(),
  currentVin: () => carLink.vin ?? null,
  storage: cacheStorage,
  timeoutMs: 20_000,
};

let runtime: ScheduleRuntime | null = null;

/** 惰性装配并注册定时任务运行时（headless 冷启动与前台共用同一份）。 */
export function ensureScheduleRuntime(): ScheduleRuntime {
  if (runtime) return runtime;
  installSchedulePlugins();
  const sender = makeScheduleSender();
  runtime = createScheduleRuntime({
    sessionStore: {
      init: () => sessionStore.init(),
      getState: () => sessionStore.current,
    },
    getSessionState: () => sessionStore.current,
    getVehicleContext: (preferred) => resolveScheduleVehicleContext(preferred),
    getVehicleStatus: () => currentStatus(),
    getLastStatusAt: () => carLink.lastStatusAt ?? null,
    getRemoteStartRemainingSec: () => null,
    carLink: {
      send: sender,
      get linkState() {
        return carLink.linkState;
      },
      get vin() {
        return carLink.vin;
      },
    },
    sendCommand: sender as never,
    bleLink,
    pileRunner: schedulePileRunner,
    guardsDeps,
    weatherClient,
    contextTools: scheduleContextTools,
    getConfigSummary: () => aiConfigStore.getConfigSummary(),
    getApiKey: () => aiConfigStore.getApiKey(),
    getConfig: async () => {
      const summary = await aiConfigStore.getConfigSummary();
      if (!summary.configured || !summary.baseUrl || !summary.model) return null;
      const apiKey = (await aiConfigStore.getApiKey()) ?? '';
      return {
        providerId: summary.providerId,
        baseUrl: summary.baseUrl,
        model: summary.model,
        reasoningEffort: summary.reasoningEffort,
        apiKey,
      } as never;
    },
    getPrivacySettings: () => aiConfigStore.getPrivacySettings(),
    remoteStart: scheduleRemoteStart as never,
    notifier: async (payload) => {
      await notifyNative({
        taskId: payload.taskId,
        title: payload.title,
        body: payload.body,
        ...(payload.logId ? { logId: payload.logId } : {}),
        confirm: payload.status === 'needs_confirmation',
      });
    },
    boundPileMac: null,
    autoRegister: true,
  });
  return runtime;
}

export function getScheduleRuntime(): ScheduleRuntime {
  return ensureScheduleRuntime();
}

/** 读取当前绑定常用私桩 MAC（供 App 传给 AI 控制器与 UI）。 */
export async function readBoundPileMac(): Promise<string | null> {
  try {
    return await getBoundPileMac();
  } catch {
    return null;
  }
}

/** 全量同步任务闹钟到原生 AlarmManager；任何失败只记录不抛出。 */
export async function syncScheduleAlarms(now: number = Date.now()): Promise<ScheduleAlarmSyncResult | null> {
  try {
    const session = sessionStore.current;
    if (session.kind === 'loading') {
      // 冷启动会话恢复中：此时尚未确定账号，绝不能误清空原生闹钟。
      return null;
    }
    if (session.kind !== 'active') {
      // 登出/换号/会话失效：清空全部原生闹钟，绝不把上一账号的任务闹钟留在系统里。
      return await syncNativeAlarms([]);
    }
    const currentUid = String(session.session.uid);
    const tasks = await listScheduleTasks();
    const owned = tasks.filter((task) => String(task.uid) === currentUid);
    const alarms = buildScheduleAlarmInputs(owned, now) as unknown as ScheduleAlarmInput[];
    return await syncNativeAlarms(alarms);
  } catch (error) {
    xpLog('schedule', `sync alarms failed ${error instanceof Error ? error.message : String(error)}`, 'w');
    return null;
  }
}

async function prepareHeadlessVehicleForTask(task: ScheduleTask): Promise<void> {
  if (sessionStore.current.kind === 'loading') await sessionStore.init();
  const session = sessionStore.current;
  if (session.kind !== 'active') return;
  if (String(session.session.uid) !== String(task.uid)) return;
  await ensureCarConnected(task.vin, task.uid);
}

function normalizePayload(data: unknown): ScheduleHeadlessPayload | null {
  if (!data || typeof data !== 'object') return null;
  const raw = data as Record<string, unknown>;
  const taskId = typeof raw.taskId === 'string' ? raw.taskId.trim() : '';
  const slot = typeof raw.slot === 'string' ? raw.slot.trim() : '';
  if (!taskId || !slot) return null;
  const triggerSource =
    typeof raw.triggerSource === 'string' &&
    (SCHEDULE_TRIGGER_SOURCES as readonly string[]).includes(raw.triggerSource)
      ? (raw.triggerSource as ScheduleTriggerSource)
      : 'alarm';
  const payload: ScheduleHeadlessPayload = {
    taskId,
    slot,
    triggerSource,
    vin: typeof raw.vin === 'string' ? raw.vin.trim() : '',
    uid: typeof raw.uid === 'string' ? raw.uid.trim() : '',
  };
  if (typeof raw.triggerId === 'string' && raw.triggerId.trim()) {
    payload.triggerId = raw.triggerId.trim();
  }
  if (typeof raw.eventId === 'string' && raw.eventId.trim()) {
    payload.eventId = raw.eventId.trim();
  }
  if (typeof raw.token === 'string' && raw.token.trim()) payload.token = raw.token.trim();
  if (typeof raw.enqueuedAt === 'number' && Number.isFinite(raw.enqueuedAt)) {
    payload.enqueuedAt = raw.enqueuedAt;
  }
  return payload;
}

/**
 * 无头执行 JS 侧兜底超时（best-effort）：原生 `ScheduleHeadlessService` 的 90s
 * shortService 硬超时才是权威保障；后台 Doze 可能冻结 JS 定时器，本守卫只用于
 * 提前 5s 结束 Promise 并写日志，绝不能当作唯一超时保护。
 */
function withTimeoutGuard<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      reject(new Error('E_HEADLESS_TIMEOUT'));
    }, timeoutMs);
    promise.then(
      (value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

export async function runScheduleHeadlessTask(data: unknown): Promise<void> {
  const payload = normalizePayload(data);
  if (!payload) {
    xpLog('schedule', 'headless dropped invalid payload', 'w');
    return;
  }
  xpLog(
    'schedule',
    `headless start task=${payload.taskId} slot=${payload.slot} source=${payload.triggerSource}`,
  );
  const startedAt = Date.now();
  try {
    ensureScheduleRuntime();
    const result: ScheduleTaskRunResult = await withTimeoutGuard(
      Promise.resolve().then(async () => {
        const task = await getScheduleTask(payload.taskId).catch(() => null);
        if (task) {
          await prepareHeadlessVehicleForTask(task).catch(() => {});
        }
        return runScheduleTask(payload);
      }),
      HEADLESS_TIMEOUT_GUARD_MS,
    );
    xpLog(
      'schedule',
      `headless done task=${payload.taskId} ok=${result.ok} status=${result.status} ` +
        `ms=${Date.now() - startedAt}${result.errorCode ? ` code=${result.errorCode}` : ''}`,
    );
  } catch (error) {
    if (error instanceof ScheduleTaskRegistryError) {
      // 空 runner（Sub-3 运行器未注册）：记录明确 code 后正常返回，不崩进程。
      xpLog('schedule', `headless skipped task=${payload.taskId} code=${error.code}`, 'w');
      return;
    }
    const message = error instanceof Error ? error.message : String(error);
    xpLog('schedule', `headless failed task=${payload.taskId} ${message}`, 'e');
  }
}

// 在业务使用 schedule-store 生成/校验 token 前注入原生 SecureRandom，避免 Hermes 缺 crypto。
installNativeScheduleCsprng();

/** 任务名与 `ScheduleHeadlessService.TASK_KEY` 必须逐字一致。 */
AppRegistry.registerHeadlessTask('XpengScheduleTask', () => runScheduleHeadlessTask);
