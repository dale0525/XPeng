import { AppState, NativeEventEmitter, NativeModules } from 'react-native';
import { isBleAuthenticationRejectedError, type BleCommandOptions, type BleStage, type BleTransport, type BleTransportConnectOptions, type BleTransportDisconnectOptions } from '@xpeng/protocol/src/ble-session';
import { BleLink, type BleLinkTimers } from '@xpeng/protocol/src/ble-link';
import { base64Decode, fromHex, randomBytes, readBe, toHex } from '@xpeng/protocol/src/bytes';
import { BleV2MaterialService, type BleV2MaterialIncoming } from '@xpeng/protocol/src/ble-v2-material';
import { buildV2Command, validateV2Command } from '@xpeng/protocol/src/ble-v2-command';
import { decideRetry, shouldRetryRun } from '@xpeng/protocol/src/proximity-retry';
import { BleV2ContextService, effectiveBleEnabled, setBleKeyEnabledFlag, decideBleSwitchForVehicle, isBleSwitchNotReady, type BleV2Context } from '@xpeng/protocol/src/ble-v2-context';
import { bleV2Supported, bleTier, bleKeyConfigOf, proximityAutoUnlockSupported, experimentalRangingVisible } from '@xpeng/protocol/src/vehicle-capability';
import type { Vehicle } from '@xpeng/protocol/src/vehicles';
import { ProximityTracker, decideScanAction, decideScanDuringAction, decideUnlockGate, decideLockGate, decideLinkAttempt, resolveCalibrationLock, isInCarLockedConfirmation, seatStateTrusted, stepInCarLockState, shouldHoldLinkAfterPrepare, shouldRefreshVehicleState, shouldDispatchProximityAction, summarizeRangingRounds, reduceSafetyState, shouldPreferCloudLock, shouldRunCloudFallback, INITIAL_IN_CAR_LOCK_STATE, INITIAL_TRUSTED_SAFETY_STATE, LOCK_SETTLE_MS, MOVING_FLIP_TRUST_MS, MOVING_STATE_TTL_MS, SEAT_STATE_TTL_MS, IN_CAR_LOCKED_RSSI, shouldLogSample, DEFAULT_PROXIMITY_CONFIG, type InCarLockState, type TrustedSafetyState, type ProximityAction, type ProximityConfig } from '@xpeng/protocol/src/proximity';
import { parseCalibration, serializeCalibration, buildCalibrationFromMedian, type ProximityCalibration } from '@xpeng/protocol/src/proximity-calibration';
import {
  DEFAULT_SUPPRESSION, decideLinkUnderSuppression, suppressReason, suppressionPlan, type GeoPoint, type ProximitySuppression,
} from '@xpeng/protocol/src/proximity-suppression';
import { sessionStore } from './session';
import { BlePreconditionError, connectPreparedBle, type BleConnectPermissions } from './ble-connect';
import { blePrepareLogLine } from '@xpeng/protocol/src/diagnostic-log';
import { diagLog, redactor, setDiagDetail, diagBleCapability, diagBleFallback, diagBleCommand } from './diag';
import { ControlGateError, beginBleOperation, writeBleOperationFrame } from '@xpeng/protocol/src/ai-control-gate';
import type { BleOperationGrant } from '@xpeng/protocol/src/ai-control-gate';
import type { ControlAuthContext } from '@xpeng/protocol/src/ai-contracts';
import { native, nativeTimeoutScheduler, xpSetBleDiagnosticsVerbose } from './native';
import { bleKeyEnabledKey, expRangingKey, expV3Key, parseExpEnabled } from './storage-keys';
import { captureNativeBleTrace, recordRangingSummary } from './health-snapshot-store';
import {
  BleV2VaultCoordinator,
  type BleV2ClearAccountResult,
  type BleV2RefreshOutcome,
  type BleV2VaultView,
} from './ble-v2-coordinator';
import {
  BleV2VaultStore,
  createSerialLock,
  createNativeBleV2VaultBackend,
} from './ble-v2-vault';
import type { BleV2RefreshTrigger } from './ble-v2-refresh-policy';
import {
  SCHEDULE_BLE_EVENT_TYPES,
  type ScheduleBleEventType,
} from '@xpeng/protocol/src/schedule-contracts.ts';

// W3 会从本模块直接调用这两个签名锁定的导出；effectiveBleEnabled 的单一裁决在协议层，
// 这里原样转出，保证 App/组件/路由拿到的是同一个门。
export { effectiveBleEnabled };

type BlePermissions = BleConnectPermissions;
interface BleDevice { mac: string; name: string | null; rssi: number }
/** 只扫一台目标设备：`targetSeen` 为 false 表示这台车根本没在广播。 */
interface BleScanTargetResult { targetSeen: boolean; rssi: number | null; total: number }
interface BleNative {
  permissionStatus(): Promise<BlePermissions>;
  requestPermissions(): Promise<BlePermissions>;
  scan(timeoutMs: number): Promise<BleDevice[]>;
  scanTarget(mac: string, timeoutMs: number): Promise<BleScanTargetResult>;
  stopScan(): Promise<void>;
  connect(mac: string): Promise<void>;
  connectTracked?(mac: string, generation: number): Promise<void>;
  connectProfile(
    mac: string,
    serviceUuid: string | null,
    writeUuid: string | null,
    readUuid: string | null,
    writeHandle: number | null,
    readHandle: number | null,
    autoConnect: boolean,
    timeoutMs: number,
  ): Promise<void>;
  dumpServices(mac: string): Promise<Array<{ service: string; characteristics: Array<{ uuid: string; handle: number; properties: number }> }>>;
  write(mac: string, hex: string): Promise<void>;
  /** AI agent 写帧的 origin 通道（可选：旧原生壳/旧 mock 无此方法）。 */
  writeWithOrigin?(mac: string, hex: string, origin: string, allowance: string | null): Promise<void>;
  disconnect(mac: string): Promise<void>;
  disconnectTracked?(mac: string, generation: number): Promise<void>;
  startKeepAlive(text: string): Promise<void>;
  updateKeepAlive(text: string): Promise<void>;
  stopKeepAlive(): Promise<void>;
  /** 发一条一次性动作通知；后台也能发，不受前台服务启动限制。 */
  notifyEvent(title: string, text: string): Promise<void>;
  scheduleKeepAliveTimer(mac: string, reauth: boolean, delayMs: number): Promise<void>;
  cancelKeepAliveTimers(): Promise<void>;
  scheduleSuppressionTimer(intervalMs: number): Promise<void>;
  cancelSuppressionTimer(): Promise<void>;
  startProximityScan(mac: string): Promise<void>;
  stopProximityScan(reason: string): Promise<void>;
  logProximity(message: string): Promise<void>;
  readLinkRssi(mac: string): Promise<void>;
  startLinkRssiProbe(mac: string, intervalMs: number): Promise<void>;
  stopLinkRssiProbe(): Promise<void>;
  /** 明细诊断日志开关（W4 原生新增）。缺省实现可缺省，调用侧用可选链。 */
  setDiagnosticsVerbose(enabled: boolean): void;
}

const bridge = NativeModules.XpengBle as BleNative;
const rawBleBridge = bridge;

/** 自动化事件旁路（只读 hook）：BLE 主流程不依赖任何订阅者。 */
export interface BleAutomationEvent {
  event: ScheduleBleEventType;
  occurredAt: number;
  deviceAddress?: string;
  vin?: string | null;
  source?: 'link' | 'proximity' | 'manual';
}

const bleAutomationListeners = new Set<(event: BleAutomationEvent) => void>();
const BLE_AUTOMATION_EVENT_TYPES = new Set<string>(SCHEDULE_BLE_EVENT_TYPES);

/** 订阅 BLE 自动化事件；返回幂等反注册函数。监听者异常绝不影响 BLE 主流程。 */
export function subscribeBleAutomationEvent(
  listener: (event: BleAutomationEvent) => void,
): () => void {
  if (typeof listener !== 'function') return () => {};
  bleAutomationListeners.add(listener);
  return () => {
    bleAutomationListeners.delete(listener);
  };
}

function emitBleAutomationEvent(
  event: ScheduleBleEventType,
  details: {
    deviceAddress?: string;
    vin?: string | null;
    source?: 'link' | 'proximity' | 'manual';
  } = {},
): void {
  if (!BLE_AUTOMATION_EVENT_TYPES.has(event)) return;
  const payload: BleAutomationEvent = {
    event,
    occurredAt: Date.now(),
    ...(details.deviceAddress ? { deviceAddress: details.deviceAddress } : {}),
    ...(details.vin !== undefined ? { vin: details.vin } : {}),
    ...(details.source ? { source: details.source } : {}),
  };
  for (const listener of [...bleAutomationListeners]) {
    try {
      listener(payload);
    } catch {
      // 只读旁路：订阅者异常不得中断 BLE 状态机。
    }
  }
}

/** 「哪些 WiFi / 地点附近不执行」要的定位与 WiFi 探针，独立原生模块见 XpengWifiLocationModule.kt。 */
interface WifiLocationNative {
  permissionStatus(): Promise<{ granted: boolean; locationEnabled: boolean; precise?: boolean }>;
  requestPermissions(): Promise<{ granted: boolean; locationEnabled: boolean; precise?: boolean }>;
  currentSsid(): Promise<string>;
  /**
   * 取一次坐标。`timeMs` 是该定位的产生时刻——**必须校验**：
   * 原生实现拿不到新定位时会退回陈旧缓存（室内/地库必然如此），
   * 直接使用会把"15 天前的位置"当成当前位置。
   */
  currentLocation(maxAgeMs: number, timeoutMs: number): Promise<{ lat: number; lon: number; timeMs?: number; accuracyM?: number } | null>;
  /** 二期只读设备感知（可选：旧原生壳没有这些方法时调用侧安全降级）。 */
  deviceBattery?(): Promise<{ level?: number | null; percent?: number | null; isCharging?: boolean | null; charging?: boolean | null } | null>;
  networkTransport?(): Promise<string | null>;
  isIgnoringBatteryOptimizations?(): Promise<boolean | null>;
  reverseGeocode?(lat: number, lon: number, timeoutMs?: number): Promise<string | null>;
}
const wifiBridge = NativeModules.XpengWifiLocation as WifiLocationNative;

class NativeBleTransport implements BleTransport {
  private allocateGeneration(): number {
    do { this.fallbackGeneration += 1; } while (this.macByGeneration.has(this.fallbackGeneration));
    return this.fallbackGeneration;
  }
  private mac = '';
  private expectedGeneration: number | undefined;
  private fallbackGeneration = 0;
  private readonly macByGeneration = new Map<number, string>();
  private emitter = new NativeEventEmitter(NativeModules.XpengBle);
  /** 本次 BLE 操作的操作级授权句柄；未设置时按 human 直写（旧路径零回归）。 */
  private grant?: BleOperationGrant;
  /** 命令真正落桥前的同步拦截（自动动作复核）；抛错即取消本帧。 */
  private preWriteGuard?: () => void;
  /** 累计发出的写帧数；executeV2 用它判断「本次操作是否一帧都没发出去」。 */
  writesSent = 0;
  setGrant(grant: BleOperationGrant | undefined) { this.grant = grant; }
  setPreWriteGuard(guard: (() => void) | undefined) { this.preWriteGuard = guard; }
  async connect(mac: string, options?: BleTransportConnectOptions) {
    this.mac = mac.toUpperCase();
    const connectOptions = options;
    this.expectedGeneration = options?.generation;
    // 用转发桥把代次/取消信号带进 connectPreparedBle，同时保留试穿单测的调用形态。
    const bridge = {
      permissionStatus: async () => {
        if (connectOptions?.signal?.aborted) throw new Error('BLE connect cancelled');
        const status = await rawBleBridge.permissionStatus();
        if (connectOptions?.signal?.aborted) throw new Error('BLE connect cancelled');
        return status;
      },
      connect: (target: string, opts?: { signal?: AbortSignal; generation?: number }) =>
        this.connectNative(target, opts ?? connectOptions),
    };
    await connectPreparedBle(bridge, mac);
  }
  private async connectNative(target: string, options?: BleTransportConnectOptions) {
    const generation = options?.generation ?? this.allocateGeneration();
    const mac = target.toUpperCase();
    this.mac = mac;
    this.expectedGeneration = generation;
    this.macByGeneration.set(generation, mac);
    if (options?.signal?.aborted) {
      this.macByGeneration.delete(generation);
      if (this.expectedGeneration === generation) this.expectedGeneration = undefined;
      throw new Error('BLE connect cancelled');
    }
    try {
      if (typeof rawBleBridge.connectTracked === 'function') {
        await rawBleBridge.connectTracked(mac, generation);
      } else {
        await rawBleBridge.connect(mac);
      }
    } catch (error) {
      if (this.macByGeneration.get(generation) === mac) this.macByGeneration.delete(generation);
      if (this.expectedGeneration === generation) this.expectedGeneration = undefined;
      throw error;
    }
    if (options?.signal?.aborted) {
      await this.disconnect({ generation }).catch(() => {});
      throw new Error('BLE connect cancelled');
    }
  }
  async write(data: Uint8Array) {
    this.preWriteGuard?.();
    this.writesSent += 1;
    // 有操作级 grant 时统一走其帧出口（human 直写，agent 需有效 grant + 帧级一次性标记）。
    const grant = this.grant;
    if (grant) return writeBleOperationFrame(rawBleBridge, this.mac, toHex(data), grant);
    return rawBleBridge.write(this.mac, toHex(data));
  }
  async disconnect(options?: BleTransportDisconnectOptions) {
    const generation = options?.generation ?? this.expectedGeneration;
    const mac = (generation !== undefined ? this.macByGeneration.get(generation) : undefined) ?? this.mac;
    try {
      if (generation !== undefined && typeof rawBleBridge.disconnectTracked === 'function') {
        await rawBleBridge.disconnectTracked(mac, generation);
      } else {
        await rawBleBridge.disconnect(mac);
      }
    } finally {
      if (generation !== undefined) {
        if (this.macByGeneration.get(generation) === mac) this.macByGeneration.delete(generation);
        if (this.expectedGeneration === generation) this.expectedGeneration = undefined;
      }
    }
  }
  private acceptsEvent(event: { mac?: unknown; generation?: unknown }): boolean {
    if (typeof event.mac !== 'string' || event.mac.toUpperCase() !== this.mac) return false;
    if (this.expectedGeneration === undefined) return false;
    if (event.generation !== this.expectedGeneration) return false;
    return true;
  }
  onData(callback: (data: Uint8Array) => void) {
    const sub = this.emitter.addListener('xpeng-ble-data', (value) => {
      const event = value as unknown as { mac?: string; hex?: string; generation?: number };
      if (!this.acceptsEvent(event) || typeof event.hex !== 'string') return;
      callback(fromHex(event.hex));
    });
    return () => sub.remove();
  }
  onDisconnect(callback: (reason: string) => void) {
    const sub = this.emitter.addListener('xpeng-ble-disconnect', (value) => {
      const event = value as unknown as { mac?: string; reason?: string; generation?: number };
      if (!this.acceptsEvent(event)) return;
      if (typeof event.reason !== 'string') return;
      callback(event.reason);
    });
    return () => sub.remove();
  }
}

/**
 * 二代（BLE V2）单次操作的最大写帧预算。
 *
 * 推导依据（见 `packages/protocol/src/ble-session.ts` 的 `handshake` / `execute`）：
 * - 三段握手各写 1 帧：appN(`0xef/1/4`) + auth1(`0xef/1/16`) + tbox(`0xed/0x11`) = 3 帧；
 * - 命令帧 1 帧（`expectCommandAck===false` 的 RPA 激活是 fire-and-forget 直写，同样 1 帧）；
 * - 合计 4 帧为协议必要帧。
 * 预留同等数量（4 帧）用于链路层重写/平台重试等有限抖动，得到 8 帧硬上限。
 * 一旦超过即说明出现协议外的异常复发，授权闸门必须硬停，**绝不以 0 表示无限放行**。
 * 这是操作级上限，不改变单帧“一次性标记”的原生契约。
 */
export const BLE_V2_MAX_FRAMES_PER_OPERATION = 8;

export interface BleV2CommandOptions {
  vin: string;
  mac: string;
  keyMac: string;
  commandCode: number;
  messageId: number;
  timeoutMs?: number;
  /** Wait for the car's 0x0070 control ACK. RPA activation (0x03) has none, so it passes false. */
  expectCommandAck?: boolean;
  /** 控制来源：缺省 human（零行为回归）；agent 时写帧经 writeWithOrigin。 */
  auth?: ControlAuthContext;
  /** 稳定命令 id（agent 必填，用于风险分级与凭证强绑定；human 忽略）。 */
  commandId?: string;
  /** 命令参数（agent 时参与 canonicalArgsHash 绑定）。 */
  args?: Record<string, unknown>;
  /** 回合级取消谓词：准备阶段每个 await 返回后、任何写帧发出前求值，true 则写前取消。 */
  shouldAbort?: () => boolean;
}

/**
 * 当前持有的车辆上下文（vin + keyMac），供每次重鉴权重新取认证材料。
 * `hold()` 之前由 `prepareV2` 写入；切换车辆/账号时随 `hold` 一起更新。
 */
let holdTarget: { vin: string; keyMac: string; mac: string } | undefined;

/**
 * 当前车的车型代码（由 `switchVehicle` 写入）。
 *
 * 供「仅 P5」的功能门禁（直线召唤）在只有 vin/mac 的会话层也能拿到车型判据，
 * 也供 `bleLink.currentTypeCode()` 对外暴露。
 */
let currentVehicleTypeCode: string | null = null;
/** 当前选中的车辆 VIN（由 `switchVehicle` 写入；只读，不用于 BLE 上下文寻址）。 */
let currentVehicleVin: string | null = null;

/**
 * 每条重鉴权只读取 `verifyCode` 生成独立挑战，**绝不消耗 authData**（修复原 take() 白耗）。
 * 材料消费只发生在真正要发 BLE V2 写帧前的 `prepareWrite`（先落盘扣减再发帧）。
 */
async function authMaterialFor(): Promise<{ appN: Uint8Array; keyMac: string; verifyKey: string; verifyRandom: number }> {
  const target = holdTarget;
  if (!target) throw new Error('BLE 常驻连接缺少车辆上下文');
  const verifyKey = await vaultCoordinator.authVerifyCode(String(activeAccount()), target.vin);
  const appN = randomBytes(4);
  let verifyRandom: number;
  do { verifyRandom = readBe(randomBytes(4), 0, 4); } while (verifyRandom === 0xffffffff);
  return { appN, keyMac: target.keyMac, verifyKey, verifyRandom };
}

/**
 * 原生计时的运行器。RN 的 setTimeout 在 Activity 后台会被暂停（见 ble-link 注释），
 * 所以退避/重鉴权改由原生 Handler 计时、发事件回 JS 触发。这里只保存"到点时该跑什么"，
 * 到点事件到达后再取出来执行。
 */
let nativeRetryRun: { mac: string; run: () => void } | undefined;
let nativeReauthRun: { mac: string; run: () => void } | undefined;
const nativeTimers: BleLinkTimers = {
  retry(mac, delayMs, run) {
    nativeRetryRun = { mac: mac.toUpperCase(), run };
    void bridge.scheduleKeepAliveTimer(mac, false, delayMs).catch(() => {});
  },
  reauth(mac, delayMs, run) {
    nativeReauthRun = { mac: mac.toUpperCase(), run };
    void bridge.scheduleKeepAliveTimer(mac, true, delayMs).catch(() => {});
  },
  // 取消只丢弃待执行动作：原生计时器即便到点触发，找不到 run 也只是空转；下一次
  // schedule 会先按类型清掉同 mac 的旧计时器（见 XpengBleModule.scheduleKeepAliveTimer）。
  cancelRetry() { nativeRetryRun = undefined; },
  cancelReauth() { nativeReauthRun = undefined; },
};
const bleEmitter = new NativeEventEmitter(NativeModules.XpengBle);
bleEmitter.addListener('xpeng-ble-retry-due', (value) => {
  const pending = nativeRetryRun;
  const e = value as unknown as { mac: string };
  if (!pending || pending.mac !== e.mac.toUpperCase()) return;
  nativeRetryRun = undefined;
  pending.run();
});
bleEmitter.addListener('xpeng-ble-reauth-due', (value) => {
  const pending = nativeReauthRun;
  const e = value as unknown as { mac: string };
  if (!pending || pending.mac !== e.mac.toUpperCase()) return;
  nativeReauthRun = undefined;
  pending.run();
});

/**
 * 通知条文案只描述「现在实际在跑什么」。
 *
 * 之前文案跟着最后一条事件走，于是回前台停掉扫描后没人改它：通知一直挂着
 * 「靠近自动解闭锁运行中」，而扫描早已停了——用户据此以为功能在跑。这里由状态
 * 直接推出文案，前后台切换与连接变化都走同一个出口，不会漏。
 */
function syncKeepAlive(): void {
  const text = !appForeground
    ? '靠近自动解闭锁运行中'
    : link.connected
      ? '已连接车辆，蓝牙钥匙保持可用'
      : '正在连接车辆蓝牙';
  void bridge.updateKeepAlive(text);
}

/** 保活服务拉起失败必须进诊断日志：release 包里 console.warn 看不到，功能会静默失去后台存活。 */
function logKeepAliveFailure(stage: string, error: unknown): void {
  const message = error instanceof Error ? error.message : String(error);
  console.warn(`[ble] 前台保活服务启动失败(${stage}):`, message);
  void bridge.logProximity(`keepalive start failed (${stage}): ${redactor.text(message)}`);
}

const transport = new NativeBleTransport();
let lastAutomationLinkMac: string | null = null;
const link = new BleLink(transport, authMaterialFor, {
  timers: nativeTimers,
  // 握手/指令回执超时也必须原生计时：后台 JS setTimeout 停摆会让 execute() 永久挂起。
  timeouts: nativeTimeoutScheduler,
  // 常驻模式下一次操作收尾也会报 disconnected，但那只是会话结束、连接还在，
  // 直接透传会让状态行显示「蓝牙连接已断开」而实际仍连着。
  onStage: (stage) => setOperationStage(stage === 'disconnected' && link.connected ? 'authenticated' : stage),
  isPermanentError: (error) => error instanceof BlePreconditionError,
  onDiagnostic: (line) => { void bridge.logProximity(line); },
  onAuthRejected: () => {
    const target = holdTarget;
    const session = sessionStore.current;
    if (!target || session.kind !== 'active') return;
    handleAuthRejection(String(session.session.uid), target.vin);
  },
  onStateChange: (state) => {
    if (state.kind === 'connected') {
      if (lastAutomationLinkMac !== state.mac) {
        if (lastAutomationLinkMac) {
          emitBleAutomationEvent('disconnected', {
            deviceAddress: lastAutomationLinkMac,
            vin: holdTarget?.vin ?? currentVehicleVin,
            source: 'link',
          });
        }
        lastAutomationLinkMac = state.mac;
        emitBleAutomationEvent('connected', {
          deviceAddress: state.mac,
          vin: holdTarget?.vin ?? currentVehicleVin,
          source: 'link',
        });
      }
      syncKeepAlive();
      // 任何途径建连成功后都必须停扫描并开连接态探针。
      //
      // 原来只有 enterLinkMode（扫描扫到车）会做这两件事，其余路径——前台 holdLink、
      // 手动车控建连、**以及 BleLink 自己的后台退避重连**——都会留下「连着但无读数」：
      // 车端一连上就停广播，扫描只能收到 null，而 link.connected 又挡住了 enterLinkMode，
      // 判距器于是彻底失明。2026-11-24 实测：21:21:57 退避重连抢先建连，之后 23 秒
      // 用户站在车旁 0 个有效 RSSI，只能手动解锁。
      void onLinkEstablished(state.mac);
    } else if (state.kind === 'backoff') {
      if (lastAutomationLinkMac) {
        const disconnectedMac = lastAutomationLinkMac;
        lastAutomationLinkMac = null;
        emitBleAutomationEvent('disconnected', {
          deviceAddress: disconnectedMac,
          vin: holdTarget?.vin ?? currentVehicleVin,
          source: 'link',
        });
      }
      // 首次尝试就失败说明「从来没连上」，与「连着又掉了」是两回事：人离车几十米时
      // 每次都落在前一种，写「已断开」会让用户以为刚才还连着。
      void bridge.updateKeepAlive(
        state.attempts <= 1 ? '未发现车辆蓝牙，正在重试' : '连接已断开，正在重连',
      );
    } else if (state.kind === 'idle') {
      if (lastAutomationLinkMac) {
        const disconnectedMac = lastAutomationLinkMac;
        lastAutomationLinkMac = null;
        emitBleAutomationEvent('disconnected', {
          deviceAddress: disconnectedMac,
          vin: holdTarget?.vin ?? currentVehicleVin,
          source: 'link',
        });
      }
      // 后台只扫描时连接本来就不该存在（release 必然报 idle），此时服务是扫描的载体，
      // 停了它后台判距立刻失效、进程也会被当普通后台进程回收。只有开关也关着才停服务。
      if (!scanFeatureActive()) void bridge.stopKeepAlive();
      else syncKeepAlive();
    }
    // 链路掉线：停掉连接态 RSSI 探针，并退回扫描态。
    //
    // 不退回去就会卡在"既没连接、也没扫描"的空档里——判距彻底停摆，用户看到的是
    // 功能开着却什么都不发生。holdLink 自带退避重连，重连成功后下一轮扫描会重新
    // 触发 enterLinkMode。
    // 同一次断开会被上报多次（实测启动时 idle 连报两次，间隔约 100 ms；退避重连
    // 期间 backoff 会每隔几秒再报一次）。逐次处理会重复停探针、重复起扫——起扫要
    // 先停扫描再启动，两次叠在一起会互相打断。
    //
    // 用时间去抖不够：退避期长达数十秒，每轮上报都落在窗口外，日志里就是每隔几秒
    // 刷一条。改成"一次断开只处理一次"——从连上到下次连上之间，无论上报多少次都
    // 只处理并记录一次；真正重新连上才复位。
    if (state.kind === 'connected') {
      disconnectHandled = false;
    } else if (state.kind !== 'connecting' && state.kind !== 'authenticating' && !disconnectHandled) {
      disconnectHandled = true;
      // 掉线是"为什么突然不判距了"的第一嫌疑，必须留痕。
      void bridge.logProximity(`link dropped (state=${state.kind} gen=${link.generation}), falling back to scan`);
      linkFeedMac = null;
      void bridge.stopLinkRssiProbe().catch(() => {});
      // 退回扫描态必须把常驻链路真正放掉。
      //
      // 原先只是"退回去扫描"，BleLink 仍 held=true，继续按退避每 10 s 重连一次；
      // 扫描与建连争同一个控制器，重连还必然吃 133。2026-11-24 实测：12:41 离车后
      // 这个僵尸状态持续 8 小时 40 分、空转 2356 次建连超时，最后退避重连抢在扫描
      // 之前连上，判距反而失明（见 onLinkEstablished 的注释）。
      // 释放是安全的：hold() 会在下一次需要时重新建立。
      if (scanFeatureActive()) {
        disconnectHandled = true;
        void (async () => {
          await link.release().catch(() => {});
          void bridge.logProximity('released held link, staying on scan');
          if (scanFeatureActive() && !scanRunning && proximityMac && !link.holding) {
            await resumeScanIfNeeded('link dropped').catch(() => {});
          }
        })();
      } else if (!scanRunning && proximityMac) {
        void resumeScanIfNeeded('link dropped').catch(() => {});
      }
    }
    publishState();
  },
});
const materials = new BleV2MaterialService((path, body) => sessionStore.call(path, body));
const contexts = new BleV2ContextService((path, body) => sessionStore.call(path, body), materials);
const vaultStore = new BleV2VaultStore(createNativeBleV2VaultBackend());
const vaultLock = createSerialLock();
const vaultCoordinator = new BleV2VaultCoordinator({
  store: vaultStore,
  materials,
  contexts,
  lock: vaultLock,
  fetchContext: (account, vin) => contexts.fetchRemote(account, vin),
  getGeneration: () => ({ accountGeneration, vehicleGeneration, sessionEpoch }),
  diagnostic: (line) => diagLog(line),
  onChange: () => publishVaultState(),
  onContextActivated: (uid, vin, context) => activateVaultContext(uid, vin, context),
});
export type BleV2ContextState = { kind: 'idle' }
  | { kind: 'preparing' | 'ready'; vin: string }
  | { kind: 'error'; vin: string; reason: string };
export type BleV2UiState = {
  phase: 'idle' | 'preparing' | 'ready' | 'backoff' | 'error' | BleStage;
  label: string;
  connected: boolean;
  error?: string;
};
export type BleV2VaultUiState = BleV2VaultView;
let contextState: BleV2ContextState = { kind: 'idle' };
let operationStage: BleStage | undefined;
let operationError: string | undefined;
const stateListeners = new Set<(state: BleV2UiState) => void>();
const vaultListeners = new Set<(state: BleV2VaultUiState) => void>();

const STAGE_LABELS: Record<BleStage, string> = {
  connecting: '正在连接车辆蓝牙',
  authenticating: '正在进行数字钥匙认证',
  authenticated: '数字钥匙认证通过',
  command: '已下发蓝牙指令',
  disconnected: '蓝牙连接已断开',
};

function uiState(): BleV2UiState {
  if (operationError) {
    return { phase: 'error', label: '蓝牙操作失败', connected: false, error: operationError };
  }
  const stage = operationStage;
  if (stage) {
    const label = stage === 'disconnected' && contextState.kind === 'ready'
      ? `${STAGE_LABELS[stage]} · 蓝牙钥匙已就绪`
      : STAGE_LABELS[stage];
    return {
      phase: stage,
      label,
      connected: stage === 'authenticating' || stage === 'authenticated' || stage === 'command',
    };
  }
  switch (contextState.kind) {
    case 'idle': return { phase: 'idle', label: '蓝牙未准备', connected: false };
    case 'preparing': return { phase: 'preparing', label: '正在准备蓝牙钥匙', connected: false };
    case 'ready': return readyState();
    case 'error': return {
      phase: 'error',
      label: '蓝牙钥匙准备失败',
      connected: false,
      error: contextState.reason,
    };
  }
}

/** 钥匙物料就绪后，「就绪」还要再分连接是否真的持有：常驻连接的可见状态就是这个。 */
function readyState(): BleV2UiState {
  const state = link.current;
  switch (state.kind) {
    case 'connected': return { phase: 'ready', label: '蓝牙钥匙已连接 · 保持中', connected: true };
    case 'connecting': return { phase: 'connecting', label: '正在连接车辆蓝牙', connected: false };
    case 'authenticating': return { phase: 'authenticating', label: '正在进行数字钥匙认证', connected: true };
    case 'backoff': return {
      phase: 'backoff',
      label: `蓝牙连接已断开，${Math.round(state.retryInMs / 100) / 10} s 后重连`,
      connected: false,
    };
    case 'idle': return { phase: 'ready', label: '蓝牙钥匙已就绪', connected: false };
  }
}

function publishState() {
  const state = uiState();
  for (const listener of stateListeners) listener(state);
}

function setContextState(next: BleV2ContextState) {
  contextState = next;
  publishState();
}

function setOperationStage(stage: BleStage) {
  // 每次阶段跃迁都落盘：建连、认证、下发、断开的准确时刻是算延迟的唯一依据。
  void bridge.logProximity(`stage ${stage}`);
  operationStage = stage;
  publishState();
}

function activeVaultTarget(): { uid: string; vin: string } | null {
  const state = sessionStore.current;
  if (state.kind !== 'active') return null;
  const vin = currentVehicleVin ?? holdTarget?.vin;
  if (!vin) return null;
  return { uid: String(state.session.uid), vin };
}

function currentVaultState(): BleV2VaultUiState {
  const target = activeVaultTarget();
  if (target) return vaultCoordinator.getView(target.uid, target.vin);
  return {
    hasCache: false,
    remaining: null,
    fetchedAtMs: null,
    online: vaultCoordinator.isOnline(),
    refreshing: false,
    manualLastAttemptMs: null,
    manualLastSucceededAtMs: null,
    manualCooldownMs: 0,
    manualInDebounce: false,
    rejectedStreak: 0,
    hint: null,
    lastAction: null,
    lastReason: null,
  };
}

function publishVaultState(): void {
  const next = currentVaultState();
  for (const listener of vaultListeners) {
    try {
      listener(next);
    } catch {
      // UI 监听异常不影响 BLE 主链路。
    }
  }
}
let accountId: string | number | undefined;
let accountGeneration = 0;
/** 会话实例代次：每次 active 账号切换/登出/重登递增，用于隔离旧账号清理与同 uid 新会话。 */
let sessionEpoch = 0;
/** 同一 uid + 同一 sessionEpoch 的重复清理入队即去重，确保一次退出只触发一次 clearAccountVault。 */
const clearAccountVaultByEpoch = new Map<string, Promise<BleV2ClearAccountResult>>();
/**
 * 车辆代次：切车时递增。
 *
 * 与 `accountGeneration` 分开：切号会让两个都涨，但切车只该作废车辆相关的异步回调，
 * 不该顺手把账号级材料池清空（切回原车还能复用）。
 */
let vehicleGeneration = 0;
/**
 * 「这条异步链还属于当前这辆车吗」。
 *
 * 切车（vehicleGeneration++）与切号（accountGeneration++）都会让旧链过期。每个 await
 * 之后都必须问一次：旧的建链、保活、扫描、标定、云端兜底都可能在这一秒落地，落地后
 * 不认账就是「幽灵复活」——旧车的 GATT 连着、旧车的扫描在跑、旧车的标定被装进新车。
 */
function vehicleChainStale(vehicleGen: number, accountGen: number): boolean {
  return vehicleGen !== vehicleGeneration || accountGen !== accountGeneration;
}

/**
 * BLE 异步写回代次守卫（原 #49 纯函数模块内联回 ble.ts，保持工单 8 改 + 4 新白名单）。
 * 切车/切号/改抑制规则后，旧链迟到结果不得写入新车状态或当作 clear 放行。
 */
function isProximityWriteStale(
  scope: { vehicleGeneration: number; accountGeneration: number; suppressionGeneration?: number },
  current: { vehicleGeneration: number; accountGeneration: number; suppressionGeneration: number },
  options: { checkSuppression?: boolean } = {},
): boolean {
  if (scope.vehicleGeneration !== current.vehicleGeneration) return true;
  if (scope.accountGeneration !== current.accountGeneration) return true;
  if (
    options.checkSuppression === true &&
    scope.suppressionGeneration !== current.suppressionGeneration
  ) {
    return true;
  }
  return false;
}

/** 扫描链路的过期判定：除代次外还要求目标仍是当前这辆车、开关还开着。 */
function scanChainStale(vehicleGen: number, accountGen: number, mac: string): boolean {
  if (vehicleChainStale(vehicleGen, accountGen)) return true;
  return !scanFeatureActive() || proximityMac !== mac.toUpperCase();
}
let operationActive = false;
let operationAbort: AbortController | undefined;
sessionStore.subscribe(state => {
  const next = state.kind === 'active' ? state.session.uid : undefined;
  if (state.kind !== 'active' || next !== accountId) {
    sessionEpoch += 1;
    clearAccountVaultByEpoch.clear();
    accountGeneration++;
    operationAbort?.abort(new Error('BLE V2 account changed during operation'));
    void link.release();
    materials.reset();
    contexts.reset();
    vaultCoordinator.resetMemory();
    operationError = undefined;
    operationStage = undefined;
    setContextState({ kind: 'idle' });
  }
  accountId = next;
  publishVaultState();
});

function activeAccount(): string | number {
  const state = sessionStore.current;
  if (state.kind !== 'active') throw new Error('BLE V2 requires an active account');
  return state.session.uid;
}

function noRefreshOutcome(reason: 'missing_context' | 'offline' | 'fresh'): BleV2RefreshOutcome {
  return { decision: { action: 'none', reason, bypassCooldown: false }, attempted: false, ok: false };
}

/**
 * 从加密 Vault 装载指定 (uid, vin) 的 bleInfo + 材料快照 + 元数据。
 * 单飞与代次围栏在协调器内；这里只在仍属于当前账号/当前车时把 bleInfo 装入 holdTarget，
 * 使 verified 车辆离线冷启动后 holdLink / 靠近解闭锁 / 直线召唤可直接工作。
 */
let hydrateVaultInflight: { uid: string; vin: string; promise: Promise<void> } | undefined;

function hydrateVault(uid: string | number, vin: string): Promise<void> {
  const account = String(uid);
  if (hydrateVaultInflight && hydrateVaultInflight.uid === account && hydrateVaultInflight.vin === vin) {
    return hydrateVaultInflight.promise;
  }
  const promise = hydrateVaultInternal(account, vin).finally(() => {
    if (hydrateVaultInflight?.promise === promise) hydrateVaultInflight = undefined;
  });
  hydrateVaultInflight = { uid: account, vin, promise };
  return promise;
}

async function v3ExperimentEnabled(vin: string): Promise<boolean> {
  try {
    return parseExpEnabled(await native.storageGet(expV3Key(vin)));
  } catch {
    return false;
  }
}

interface VaultGateScope {
  accountGeneration: number;
  vehicleGeneration: number;
  uid: string;
  vin: string;
}

/** 联网刷新/激活门禁的同步部分：代次、账号、车辆、车型能力与蓝牙总开关。 */
function vaultGateSyncAllows(
  target: { uid: string | number; vin: string },
  scope: VaultGateScope,
): boolean {
  if (scope.accountGeneration !== accountGeneration || scope.vehicleGeneration !== vehicleGeneration) {
    return false;
  }
  if (String(target.uid) !== scope.uid || target.vin !== scope.vin) return false;
  const session = sessionStore.current;
  if (session.kind !== 'active' || String(session.session.uid) !== scope.uid) return false;
  const activeVin = currentVehicleVin ?? holdTarget?.vin;
  if (!activeVin || activeVin !== scope.vin) return false;
  const code = currentVehicleTypeCode ?? '';
  if (!bleV2Supported(code) || !effectiveBleEnabled({ vehicleTypeCode: code })) return false;
  return true;
}

/** 自动/手动刷新统一门禁：当前会话 active + VIN 匹配 + 支持 V2（非 V3 实验）+ 蓝牙钥匙开启。 */
async function vaultGateAllows(
  target: { uid: string | number; vin: string },
  scope: VaultGateScope,
): Promise<boolean> {
  if (!vaultGateSyncAllows(target, scope)) return false;
  const v3 = await v3ExperimentEnabled(target.vin);
  if (v3) return false;
  // 等待 V3 存储读取期间切号/切车/关开关：必须重新核验同步门禁。
  return vaultGateSyncAllows(target, scope);
}

function prepareGateError(
  account: string | number,
  vin: string,
  generation: number,
  vehicleGen: number,
): Error | null {
  if (generation !== accountGeneration) return new Error('BLE V2 account changed during preparation');
  if (vehicleGen !== vehicleGeneration) return new Error('BLE V2 vehicle switched during preparation');
  const session = sessionStore.current;
  if (session.kind !== 'active' || String(session.session.uid) !== String(account)) {
    return new Error('BLE V2 account changed during preparation');
  }
  if (currentVehicleVin && currentVehicleVin !== vin) {
    return new Error('BLE V2 vehicle switched during preparation');
  }
  const code = currentVehicleTypeCode ?? '';
  if (code && (!bleV2Supported(code) || !effectiveBleEnabled({ vehicleTypeCode: code }))) {
    return new Error('蓝牙钥匙已关闭');
  }
  return null;
}

/** prepareV2 每个 await 返回后重验账号、车辆、V3 开关与 bleKeyEnabled 门禁。 */
async function ensurePrepareScope(
  account: string | number,
  vin: string,
  generation: number,
  vehicleGen: number,
): Promise<void> {
  const before = prepareGateError(account, vin, generation, vehicleGen);
  if (before) throw before;
  if (await v3ExperimentEnabled(vin)) {
    throw new Error('当前车辆已开启三代蓝牙实验模式，不使用二代蓝牙凭证');
  }
  const after = prepareGateError(account, vin, generation, vehicleGen);
  if (after) throw after;
}

const vaultActivationInFlight = new Map<string, Promise<void>>();
const vaultActivatedKeys = new Set<string>();

/** 同一 (accountGen, vehicleGen, mac) 共享激活任务；不同代次/车辆互不阻断。 */
function activateVaultContext(account: string, vin: string, context: BleV2Context): Promise<void> {
  const key = `${accountGeneration}:${vehicleGeneration}:${context.mac}`;
  const existing = vaultActivationInFlight.get(key);
  if (existing) return existing;
  let task!: Promise<void>;
  task = activateVaultContextInternal(account, vin, context, key).finally(() => {
    if (vaultActivationInFlight.get(key) === task) vaultActivationInFlight.delete(key);
  });
  vaultActivationInFlight.set(key, task);
  return task;
}

/**
 * 统一激活当前车上下文：写入 contexts、同步 holdTarget/MAC，按资格与抑制规则恢复持链与近场扫描。
 * 调用前必须已通过代次围栏与 Vault 落盘确认。
 */
async function activateVaultContextInternal(
  account: string,
  vin: string,
  context: BleV2Context,
  activationKey: string,
): Promise<void> {
  const genAccount = accountGeneration;
  const genVehicle = vehicleGeneration;
  const session = sessionStore.current;
  if (session.kind !== 'active' || String(session.session.uid) !== account) {
    publishVaultState();
    return;
  }
  if (currentVehicleVin && currentVehicleVin !== vin) {
    publishVaultState();
    return;
  }
  const code = currentVehicleTypeCode ?? '';
  if (!bleV2Supported(code) || !effectiveBleEnabled({ vehicleTypeCode: code })) {
    publishVaultState();
    return;
  }
  if (await v3ExperimentEnabled(vin)) {
    publishVaultState();
    return;
  }
  if (vehicleChainStale(genVehicle, genAccount)) return;
  const previousMac = holdTarget?.vin === vin
    ? holdTarget.mac
    : (proximityVin === vin ? proximityMac : undefined);
  const macChanged = Boolean(
    previousMac && previousMac.toUpperCase() !== context.mac.toUpperCase(),
  );
  if (macChanged) {
    const oldMac = previousMac!.toUpperCase();
    // P1-3：MAC 变化前先停掉旧原生扫描并重置扫描状态，避免新 MAC 起扫时旧扫描仍在跑。
    const scanWasActive = scanRunning || scanStarting || proximityMac === oldMac || proximityVin === vin;
    scanStartRun += 1;
    scanStarting = false;
    scanRecoverPending = false;
    scanRunning = false;
    if (proximityMac === oldMac) proximityMac = undefined;
    if (proximityVin === vin) proximityVin = undefined;
    if (scanWasActive) {
      await bridge.stopProximityScan('vehicle mac changed').catch(() => {});
      if (vehicleChainStale(genVehicle, genAccount)) return;
    }
    if (linkFeedMac === oldMac) {
      linkFeedMac = null;
      await bridge.stopLinkRssiProbe().catch(() => {});
      if (vehicleChainStale(genVehicle, genAccount)) return;
    }
    if (link.holding || link.connected) {
      await link.release().catch(() => {});
      if (vehicleChainStale(genVehicle, genAccount)) return;
    }
    proximityTracker = new ProximityTracker();
    resetScanHitWindow();
    lastRssi = null;
  }
  contexts.importContext(account, vin, context);
  holdTarget = { vin, keyMac: context.keyMac, mac: context.mac };
  if (contextState.kind !== 'preparing' || contextState.vin !== vin) {
    setContextState({ kind: 'ready', vin });
  }
  if (!suppressionReady) {
    publishVaultState();
    return;
  }
  if (vaultActivatedKeys.has(activationKey)) {
    publishVaultState();
    return;
  }
  let suppressedNow = await isSuppressed();
  if (vehicleChainStale(genVehicle, genAccount)) return;
  if (suppressedNow === 'stale') suppressedNow = await isSuppressed();
  if (vehicleChainStale(genVehicle, genAccount)) return;
  if (suppressedNow === 'stale') return;
  const suppressedReason = suppressedNow === 'clear' ? null : suppressedNow;
  const holdEligible = bleTier(currentVehicleTypeCode ?? '') === 'verified';
  if (holdEligible && shouldHoldLinkAfterPrepare({
    proximityEnabled,
    foreground: appForeground,
    suppressed: suppressedReason !== null,
  }) && !rangingCollectorOnly && !link.holding && !link.connected) {
    await holdLink(context.mac);
    if (vehicleChainStale(genVehicle, genAccount)) return;
  } else if (suppressedReason !== null) {
    void bridge.logProximity(`activate: suppressed by ${suppressedReason}, not linking`);
  }
  if (proximityEnabled && !vehicleChainStale(genVehicle, genAccount)) {
    await setProximityEnabled(true, vin);
  }
  if (rangingCollectorEnabled && !vehicleChainStale(genVehicle, genAccount)) {
    await setRangingCollectorEnabled(vin, true);
  }
  if (!vehicleChainStale(genVehicle, genAccount)) {
    vaultActivatedKeys.add(activationKey);
  }
  publishVaultState();
}

/** 偏好/抑制规则就绪后，若 hydrate 已完成则非阻塞触发一次统一激活（幂等，不重复 hold）。 */
async function activateVaultIfHydrated(): Promise<void> {
  const session = sessionStore.current;
  if (session.kind !== 'active') return;
  const uid = String(session.session.uid);
  const vin = currentVehicleVin ?? holdTarget?.vin;
  if (!vin) return;
  if (!contexts.get(uid, vin)) return;
  const genAccount = accountGeneration;
  const genVehicle = vehicleGeneration;
  const scope: VaultGateScope = { accountGeneration: genAccount, vehicleGeneration: genVehicle, uid, vin };
  if (!(await vaultGateAllows({ uid, vin }, scope))) return;
  if (vehicleChainStale(genVehicle, genAccount)) return;
  const suppressed = await isSuppressed();
  if (suppressed !== 'clear') return;
  if (vehicleChainStale(genVehicle, genAccount)) return;
  if (!(await vaultGateAllows({ uid, vin }, scope))) return;
  const latest = contexts.get(uid, vin);
  if (!latest) return;
  await activateVaultContext(uid, vin, latest);
}

async function hydrateVaultInternal(account: string, vin: string): Promise<void> {
  const genAccount = accountGeneration;
  const genVehicle = vehicleGeneration;
  try {
    await vaultCoordinator.hydrate(account, vin);
  } catch {
    return;
  }
  if (genAccount !== accountGeneration || genVehicle !== vehicleGeneration) return;
  const context = contexts.get(account, vin);
  if (!context) {
    publishVaultState();
    return;
  }
  // 只完成上下文/凭证装载；抑制与偏好就绪后才由激活逻辑决定是否 holdLink。
  await activateVaultContext(account, vin, context);
}

async function maybeRefreshVault(
  trigger: BleV2RefreshTrigger,
  explicit?: { uid?: string | number; vin?: string },
): Promise<BleV2RefreshOutcome> {
  const target = explicit?.uid !== undefined && explicit.vin
    ? { uid: explicit.uid, vin: explicit.vin }
    : activeVaultTarget();
  if (!target) return noRefreshOutcome('missing_context');
  // P1-1：首个 await 之前固定代次/账号/车辆，之后每步重验。
  const scope: VaultGateScope = {
    accountGeneration,
    vehicleGeneration,
    uid: String(target.uid),
    vin: target.vin,
  };
  if (!(await vaultGateAllows(target, scope))) {
    return noRefreshOutcome('missing_context');
  }
  if (!vaultGateSyncAllows(target, scope)) {
    return noRefreshOutcome('missing_context');
  }
  return vaultCoordinator.maybeRefresh(target.uid, target.vin, trigger);
}

function setNetworkAvailable(available: boolean): void {
  const wasOnline = vaultCoordinator.isOnline();
  vaultCoordinator.setNetworkAvailable(available);
  publishVaultState();
  if (available && !wasOnline) {
    void maybeRefreshVault('network_online').catch(() => {});
  }
}

async function clearCurrentVehicleVault(): Promise<boolean> {
  const session = sessionStore.current;
  if (session.kind !== 'active') return false;
  const target = activeVaultTarget();
  if (!target) return false;
  const genAccount = accountGeneration;
  const genVehicle = vehicleGeneration;
  const deleted = await vaultCoordinator.clearVehicle(target.uid, target.vin);
  if (genAccount !== accountGeneration || genVehicle !== vehicleGeneration) {
    publishVaultState();
    return deleted;
  }
  if (holdTarget?.vin === target.vin) holdTarget = undefined;
  if (contextState.kind === 'ready' && contextState.vin === target.vin) {
    setContextState({ kind: 'idle' });
  }
  publishVaultState();
  return deleted;
}

function clearAccountVault(
  targetUid?: string | number | null,
): Promise<BleV2ClearAccountResult> {
  const session = sessionStore.current;
  const activeUid = session.kind === 'active' ? String(session.session.uid) : null;
  const target = targetUid === undefined || targetUid === null
    ? activeUid
    : String(targetUid);
  if (!target) return Promise.resolve({ ok: true, count: 0 });
  // P1-2：入队时立即固定本次会话代次；绝不在等待前序清理完成后才读取 sessionEpoch。
  const targetEpoch = sessionEpoch;
  const dedupeKey = `${target}:${targetEpoch}`;
  const existing = clearAccountVaultByEpoch.get(dedupeKey);
  if (existing) return existing;
  // P1-7：协调器按 uid 严格串行清理，并在入队瞬间挂出该 uid 的清理屏障；
  // 这里立即调用内部实现，确保排队清理也在入队时就登记屏障并固定 targetEpoch。
  const run = clearAccountVaultInternal(target, targetEpoch).catch(() => {
    diagLog('blevault clear_account ok=0 reason=native_delete_failed');
    return { ok: false, count: 0 };
  });
  clearAccountVaultByEpoch.set(dedupeKey, run);
  return run;
}

async function clearAccountVaultInternal(
  target: string,
  targetEpoch: number,
): Promise<BleV2ClearAccountResult> {
  const sessionAtStart = sessionStore.current;
  const activeUidAtStart = sessionAtStart.kind === 'active'
    ? String(sessionAtStart.session.uid)
    : null;
  // 仅当当前仍是入队时那个会话实例且活跃账号正是被清理账号时，才作废在途代次/中止操作。
  if (sessionEpoch === targetEpoch && activeUidAtStart === target) {
    accountGeneration += 1;
    operationAbort?.abort(new Error('BLE V2 account vault cleared'));
    operationAbort = undefined;
  }
  let result: BleV2ClearAccountResult;
  try {
    result = await vaultCoordinator.clearAccount(target, targetEpoch);
  } catch {
    result = { ok: false, count: 0 };
  }
  if (!result.ok) {
    diagLog('blevault clear_account ok=0 reason=native_delete_failed');
  }
  // await 后重新核验当前活跃账号与会话代次：清旧 A 不打断 B，不 reset 同 uid 新会话。
  const currentSession = sessionStore.current;
  const currentUid = currentSession.kind === 'active'
    ? String(currentSession.session.uid)
    : null;
  const sameSession = sessionEpoch === targetEpoch && currentUid === target;
  if (sameSession) {
    void link.release();
    materials.reset();
    contexts.reset();
    vaultCoordinator.resetMemory();
    holdTarget = undefined;
    operationError = undefined;
    operationStage = undefined;
    setContextState({ kind: 'idle' });
  }
  publishVaultState();
  return result;
}

/**
 * 只触发原生待清理 tag 重试（原生 noBackupFilesDir 持久化），绝不从 JS 传入旧 uid，
 * 因此不会错误清理同 uid 的新会话，也不递增账号代次/abort/清空内存。
 */
async function retryPendingVaultClears(): Promise<BleV2ClearAccountResult> {
  const result = await vaultStore.retryPendingClears();
  if (!result.ok) {
    diagLog('blevault retry_pending_clear ok=0 reason=native_delete_failed');
  }
  return result;
}

function handleAuthRejection(account: string, vin: string): void {
  const genAccount = accountGeneration;
  const genVehicle = vehicleGeneration;
  try {
    void (async () => {
      try {
        await vaultCoordinator.recordRejection(account, vin);
        publishVaultState();
        if (genAccount !== accountGeneration || genVehicle !== vehicleGeneration) return;
        const session = sessionStore.current;
        if (session.kind !== 'active' || String(session.session.uid) !== account) return;
        if (currentVehicleVin && currentVehicleVin !== vin) return;
        if (vaultCoordinator.isOnline()) {
          void maybeRefreshVault('rejection', { uid: account, vin }).catch(() => {});
        }
      } catch {
        // 拒收记录失败不得覆盖原始控制结果。
      }
    })();
  } catch {
    // 诊断/元数据更新失败不影响车控回执。
  }
}

function handleV2Ack(account: string, vin: string, code: number): void {
  try {
    if (code === 200) {
      vaultCoordinator.noteAckSuccess(account, vin);
      publishVaultState();
      return;
    }
    if (code === 163) return;
    handleAuthRejection(account, vin);
  } catch {
    // 诊断/元数据更新失败不影响车控回执。
  }
}

async function execute(options: BleCommandOptions) {
  if (rangingCollectorOnly) throw new Error('ranging-collector: no command');
  if (operationActive) throw new Error('BLE operation already running');
  operationActive = true;
  try {
    return await link.execute(options);
  } finally {
    operationActive = false;
  }
}

/** 读某车「本车蓝牙数字钥匙」开关的原始存储值；读失败/无 vin 按缺省（null=开）。 */
async function readBleKeyFlag(vin: string | null | undefined): Promise<string | null> {
  if (!vin) return null;
  try {
    return await native.storageGet(bleKeyEnabledKey(vin));
  } catch {
    return null;
  }
}

/**
 * 把指定车的总开关存储读回协议层单一门，并同步车型代号。
 *
 * 桌面小组件 / 手表网关在冷启动（HeadlessJsTask）时会拉起独立 JS 运行时，
 * `App.tsx` 的切车流程还没跑过，协议层 `bleKeyEnabledRaw` 与 `currentVehicleTypeCode`
 * 都是缺省值——不先同步就会绕过「本车蓝牙钥匙已关闭」，继续走 `autoPrepareV2` 建连。
 * 拿到 vehicle 后、`resolveCommand` 前先调用它即可（手表复用同一条 `runWidgetCommand`）。
 */
async function syncVehicleBleFlag(vehicle: Vehicle): Promise<void> {
  currentVehicleTypeCode = vehicle.vehicleTypeCode;
  currentVehicleVin = vehicle.vin;
  setBleKeyEnabledFlag(await readBleKeyFlag(vehicle.vin));
}

/**
 * 关闭总开关时把 BLE 运行态全部停掉（复用切车里「非手册车型→停用 BLE」的既有停用路径）。
 *
 * 只停**运行态**：不写靠近自动解闭锁的持久值（用户再开回来自动恢复），也不改当前车的
 * 总开关存储（那是调用方刚写完的）。
 */
async function disableBleRuntime(): Promise<void> {
  // P0-1：先作废车辆代次并清空常驻目标/上下文，堵住 setForeground(true) 与在途 prepareV2 复活连接。
  vehicleGeneration += 1;
  holdTarget = undefined;
  setContextState({ kind: 'idle' });
  operationAbort?.abort(new Error('BLE key disabled'));
  // 只测距采集也是 BLE 运行态：总开关关闭时同步停采并 flush。
  clearRangingCollectorState();
  // 先停近场运行态：停扫描、取消运行态开关（不动持久值）。
  await setProximityEnabled(false).catch(() => {});
  proximityEnabled = false;
  // 再断原生资源：hold 连接、保活服务、连接态探针、重试计时器。
  await bridge.cancelKeepAliveTimers().catch(() => {});
  await bridge.cancelSuppressionTimer().catch(() => {});
  await bridge.stopLinkRssiProbe().catch(() => {});
  await bridge.stopProximityScan('ble key disabled').catch(() => {});
  await link.release().catch(() => {});
  await bridge.stopKeepAlive().catch(() => {});
}

/**
 * 拨「本车蓝牙数字钥匙」总开关：写存储并立刻应用。
 *
 * 关闭时必须在一次调用内同步生效：释放 hold 连接、停扫描、停近场运行态；主 App 与
 * 桌面组件通过同一个 `effectiveBleEnabled` 门自动改走云端。开启只需重新允许，下一次
 * 操作自然建连，不主动拉起后台服务。
 */
export async function setBleKeyEnabled(vin: string, on: boolean): Promise<void> {
  const value = on ? '1' : '0';
  // P1-2：先同步单一门再写存储，避免拨开关瞬间 React 先重渲染却读到旧值。
  setBleKeyEnabledFlag(value);
  await native.storageSet(bleKeyEnabledKey(vin), value).catch(() => {});
  if (!on) await disableBleRuntime();
}

/** BLE 回退到云端的原因归类（供脱敏诊断日志的 `fallback` 行）。 */
function bleFallbackReason(error: unknown): 'outOfRange' | 'connectTimeout' | 'handshake' | 'ack' | 'materials' | 'disabled' {
  const name = error instanceof Error ? error.name : '';
  const msg = error instanceof Error ? error.message : String(error);
  if (name === 'BleOutOfRangeError' || /不在蓝牙范围内/.test(msg)) return 'outOfRange';
  if (/蓝牙钥匙已关闭/.test(msg)) return 'disabled';
  if (/material|getXpKeyAuthData|getVerifyCode|no unused|离线蓝牙凭证|本地离线蓝牙凭证/.test(msg)) return 'materials';
  if (/timeout/i.test(msg)) return operationStage === 'connecting' ? 'connectTimeout' : 'handshake';
  if (/acknowledgement code/i.test(msg)) return 'ack';
  return 'handshake';
}

async function executeV2(options: BleV2CommandOptions) {
  if (rangingCollectorOnly) throw new Error('ranging-collector: no command');
  const account = activeAccount();
  if (operationActive) throw new Error('BLE operation already running');
  validateV2Command(options.commandCode, options.messageId);
  const checkShouldAbort = (): void => {
    if (options.shouldAbort?.()) throw new Error('BLE operation cancelled before send');
  };
  // 进入操作级授权前已取消：绝不消费派生票，也绝不开始任何通道准备。
  checkShouldAbort();
  // 操作级 BLE 授权：agent 在启动前一次性核验（forbidden 硬拒 / 敏感动作消费凭证）；
  // human 返回无状态直通句柄。失败在这里抛出，此时尚未建链/发帧。
  const rawGrant = beginBleOperation({
    channel: 'ble-v2',
    auth: options.auth,
    commandId: options.commandId,
    vin: options.vin,
    args: options.args,
    maxFrames: BLE_V2_MAX_FRAMES_PER_OPERATION,
  });
  const controller = new AbortController();
  // P0：建连/握手期间 stop() 也必须拦截后续帧。把回合取消前移到帧级授权出口，
  // 首个后续帧进入 nextFrameAllowance 即撤权并中止操作，绝不触达原生 bridge 写帧。
  const grant: BleOperationGrant =
    rawGrant.isAgent && options.shouldAbort
      ? {
          ...rawGrant,
          nextFrameAllowance(at?: number): string | null {
            if (options.shouldAbort?.()) {
              rawGrant.revoke();
              controller.abort();
              throw new ControlGateError('cancelled', 'BLE operation cancelled before send');
            }
            return rawGrant.nextFrameAllowance(at);
          },
        }
      : rawGrant;
  operationError = undefined;
  operationStage = undefined;
  operationActive = true;
  transport.setGrant(grant);
  // 最终写帧前同步复核：覆盖 async 检查与原生 send 之间的禁用/标定/切车/锁态/手动意图/车况变化。
  transport.setPreWriteGuard?.(options.shouldAbort ? checkShouldAbort : undefined);
  operationAbort = controller;
  const generation = accountGeneration;
  const startedAt = Date.now();
  let commit: Awaited<ReturnType<typeof vaultCoordinator.prepareWrite>> | undefined;
  // 本次操作开始前累计的写帧数；只有与结束时相等（= 本次一帧都没发）才允许归还材料。
  let writesBefore: number | undefined;
  let writeStarted = false;
  try {
    // 先原子扣减并等待加密 Vault 落盘确认（锁内完成），再释放锁进入 BLE 射频 IO。
    commit = await vaultCoordinator.prepareWrite(account, options.vin);
    writesBefore = transport.writesSent;
    // P0-2：材料返回后、任何握手/命令写帧前检查回合是否已取消；取消时finally 会归还材料。
    checkShouldAbort();
    if (generation !== accountGeneration) throw new Error('BLE V2 account changed during request');
    const sendMaterial = commit.material;
    const appN = randomBytes(4);
    let verifyRandom: number;
    do { verifyRandom = readBe(randomBytes(4), 0, 4); } while (verifyRandom === 0xffffffff);
    checkShouldAbort();
    vaultCoordinator.beginWrite(account, options.vin);
    writeStarted = true;
    let ack;
    try {
      ack = await link.execute({
        mac: options.mac,
        keyMac: options.keyMac,
        commandCode: options.commandCode,
        timeoutMs: options.timeoutMs,
        appN,
        verifyKey: sendMaterial.verifyCode.code,
        verifyRandom,
        signal: controller.signal,
        expectCommandAck: options.expectCommandAck,
        frame: buildV2Command(base64Decode(sendMaterial.message), options.commandCode, options.messageId),
      });
      commit.material.confirmSent();
    } finally {
      if (writeStarted) {
        writeStarted = false;
        vaultCoordinator.endWrite(account, options.vin);
      }
    }
    // ack 之后落一条控车回执诊断（等 0x70 时才带 msgId；RPA 激活无 0x70，省略）。
    diagBleCommand({
      commandCode: options.commandCode,
      ackCode: ack.code,
      ...(options.expectCommandAck === false ? {} : { msgId: '0x70' }),
    });
    // 车端拒收/成功回执驱动离线凭证状态与后续强刷（脱敏统计在协调器内）。
    if (typeof handleV2Ack === 'function') handleV2Ack(String(account), options.vin, ack.code);
    return ack;
  } catch (error) {
    // 鉴权拒收（仅明确拒收，排除普通断连/超时/超距）计入拒收计数并触发强刷。
    if (generation === accountGeneration && isBleAuthenticationRejectedError(error)) {
      handleAuthRejection(String(account), options.vin);
    }
    // 写前零写帧才归还队首并落盘；一旦发过写帧绝不归还（防重放）。
    if (commit) {
      await vaultCoordinator.handleWriteFailure(commit, writesBefore, transport.writesSent).catch(() => {});
    }
    diagBleFallback({ reason: bleFallbackReason(error), elapsedMs: Date.now() - startedAt });
    operationError = error instanceof Error ? error.message : String(error);
    operationStage = undefined;
    publishState();
    throw error;
  } finally {
    if (writeStarted) vaultCoordinator.endWrite(account, options.vin);
    transport.setPreWriteGuard?.(undefined);
    transport.setGrant(undefined);
    rawGrant.finish();
    operationAbort = undefined;
    operationActive = false;
    // 体检快照：动作收尾（成功/失败都算）拉一次原生 BLE 明细环（gatt/auth/msgid）。
    // 采集失败静默，绝不影响车控结果；只 import store，store 不 import ble，无循环依赖。
    try {
      void captureNativeBleTrace(options.vin).catch(() => {});
    } catch {
      // 忽略采集异常
    }
  }
}

/**
 * 钥匙物料就绪后开始持有连接。
 *
 * 连不上不算准备失败：物料已经在手，失败的是链路。混进 `prepareV2` 的异常分支
 * 会让 UI 报「蓝牙钥匙准备失败」，并把已经取到手的物料判成不可用。
 */
type HoldLinkOptions = { requestPermission?: boolean };
async function holdLink(mac: string, options?: HoldLinkOptions): Promise<void> {
  if (rangingCollectorOnly) return;
  const vehicleGen = vehicleGeneration;
  const accountGen = accountGeneration;
  // 每次新的持有尝试都要重新武装掉线处理。上一次断链可能已把 disconnectHandled
  // 置 true；若不复位，本次从未连上就失败时 onStateChange 会跳过释放，BleLink
  // 就留在后台按退避无限重连（2026-12-06 18:19–19:35 空转 76.5 分钟）。
  disconnectHandled = false;
  // 统一前台合并权限逻辑：仅显式 enabled 请求才走合并申请，其余（prepare/前台恢复/
  // 扫描到车/标定）只检查状态、绝不重复弹系统权限窗。
  const permission = options?.requestPermission
    ? await ensureBleScanPermission().catch(() => null)
    : (await bridge.permissionStatus().catch(() => null)) ?? {
      supported: true, granted: false, bluetoothEnabled: false, missing: [],
    };
  if (!permission?.granted) {
    void bridge.logProximity(
      `hold link skipped: permission not granted missing=${sanitizeMissingPermissions(permission?.missing)}`,
    );
    return;
  }
  // 权限弹窗能让用户停在这里几十秒：等它过去再判断，旧车的建链请求到此为止。
  if (vehicleChainStale(vehicleGen, accountGen)) return;
  try {
    // 前台服务必须趁 App 还在前台拉起：Android 12 起从后台启动会直接被拒。
    // 它与连接本身无关，拉不起来只影响「退到后台还能不能活」，不该连累连接。
    await bridge.startKeepAlive('正在连接车辆蓝牙');
  } catch (error) {
    logKeepAliveFailure('hold-link', error);
  }
  // 拉起服务期间切了车：绝不能再对旧车发起 GATT。服务本身与车辆无关（只影响进程优先级），
  // 新链会自己刷新通知文案，所以这里不回滚服务，只断开这条链路。
  if (vehicleChainStale(vehicleGen, accountGen)) return;
  try {
    await link.hold(mac);
  } catch (error) {
    console.warn('[ble] 常驻连接未能建立:', error instanceof Error ? error.message : String(error));
  }
  if (vehicleChainStale(vehicleGen, accountGen)) await releaseHoldIfOwner(mac);
}

/**
 * 放掉一条过期的常驻连接。
 *
 * 只在 BleLink 当前持有的确实是这条 MAC 时才 release：切车流程会自己 release 一次，
 * 而新车的 hold 可能已经抢先建好连接——那时无条件 release 会把新车的链路也掐掉。
 */
async function releaseHoldIfOwner(mac: string): Promise<void> {
  const state = link.current;
  const owner = state.kind === 'connecting' || state.kind === 'authenticating'
    || state.kind === 'connected' || state.kind === 'backoff'
    ? state.mac
    : null;
  if (owner === null || owner !== mac.toUpperCase()) return;
  await link.release().catch(() => {});
}

/**
 * 回滚一条过期的扫描。
 *
 * 当前已有别的车接管扫描时不能停：新的 `startProximityScan` 会替换旧目标，再停一次
 * 会把新车的扫描也掐掉。只有在「没有接管者」（已切到非 BLE V2 车 / 开关已关）时才停。
 */
async function rollbackStaleScan(mac: string): Promise<void> {
  // 先判接管者：已有别的车接管扫描时**什么都不能动**。若先置 scanRunning=false
  // 再返回，等于把新车刚置上的 scanRunning 抹掉，新车扫描看似在跑其实已失效。
  const superseded = scanFeatureActive() && proximityMac !== undefined && proximityMac !== mac.toUpperCase();
  if (superseded) return;
  scanRunning = false;
  await bridge.stopProximityScan('vehicle switched').catch(() => {});
}

async function prepareV2(vin: string) {
  const account = activeAccount();
  // P1-1：首个 await 之前固定账号/车辆代次，每次 await 后重验门禁。
  const generation = accountGeneration;
  const vehicleGen = vehicleGeneration;
  await ensurePrepareScope(account, vin, generation, vehicleGen);
  operationError = undefined;
  operationStage = undefined;
  setContextState({ kind: 'preparing', vin });
  try {
    // 先装载加密 Vault（包含 bleInfo / verifyCode / authDataList），离线已有有效缓存时不发 HTTP。
    await hydrateVault(account, vin);
    await ensurePrepareScope(account, vin, generation, vehicleGen);
    const hadMaterial = materials.hasMaterial(account, vin);
    const cachedContext = contexts.get(account, vin);
    let fetchedContext: BleV2Context | undefined;
    let freshContext = false;
    if (!cachedContext) {
      if (!vaultCoordinator.isOnline()) {
        throw new Error('当前离线，无法获取蓝牙车辆上下文');
      }
      // P1-2：纯拉取候选，不在落盘确认前写入活动上下文缓存。
      fetchedContext = await contexts.fetchRemote(account, vin);
      await ensurePrepareScope(account, vin, generation, vehicleGen);
      freshContext = true;
    }
    let materialIncoming: BleV2MaterialIncoming | undefined;
    let freshMaterial = false;
    if (!hadMaterial && vaultCoordinator.isOnline()) {
      // 只准备不消费：纯拉取候选，不写活动队列。
      materialIncoming = await materials.prepareAppend(account, vin);
      await ensurePrepareScope(account, vin, generation, vehicleGen);
      freshMaterial = true;
    }
    // P1①：取回上下文候选后网络恰好切离线，材料不齐且无已提交缓存可回退时必须失败，
    // 严禁把未提交的 fetchedContext 写入 contexts/holdTarget 或置 ready。
    if (freshContext && !freshMaterial && !hadMaterial) {
      throw new Error('当前离线，无法获取蓝牙凭证');
    }
    const hasCandidates = freshContext || freshMaterial;
    // 是否走提交路径只取决于是否取回了候选（不取决于此刻是否仍在线）。
    if (hasCandidates) {
      const outcome = await vaultCoordinator.recordPrepareSuccess(account, vin, {
        freshContext,
        freshMaterial,
        context: fetchedContext,
        materialIncoming,
      });
      await ensurePrepareScope(account, vin, generation, vehicleGen);
      if (!outcome.ok) {
        throw new Error(outcome.reason === 'save_failed'
          ? '本地离线蓝牙凭证保存失败，请稍后重试'
          : outcome.reason === 'empty_after_dedupe'
            ? '服务端未返回可用的蓝牙凭证，请稍后重试'
            : 'BLE V2 准备已过期，请重试');
      }
    }
    // 只接受已提交缓存；绝不回退到未落盘的 fetchedContext。
    const readyContext = contexts.get(account, vin);
    if (!readyContext) {
      throw new Error(freshContext ? '蓝牙凭证尚未提交，请稍后重试' : 'BLE V2 context is not prepared');
    }
    const materialShape = materials.describe(account, vin);
    diagLog(
      blePrepareLogLine(redactor, {
        phase: 'prepare',
        vin,
        mac: readyContext.mac,
        cardNo: materialShape?.cardNo ?? null,
        authDataCount: materialShape?.authDataCount ?? null,
        verifyShape: materialShape?.verifyShape ?? null,
        result: `ready authDataRemaining=${materialShape?.authDataRemaining ?? '-'}`,
      }),
    );
    setContextState({ kind: 'ready', vin });
    await activateVaultContext(String(account), vin, readyContext);
    await ensurePrepareScope(account, vin, generation, vehicleGen);
    if (vehicleChainStale(vehicleGen, generation)) {
      throw new Error('BLE V2 vehicle switched during preparation');
    }
    return readyContext;
  } catch (error) {
    if (generation === accountGeneration && vehicleGen === vehicleGeneration) {
      setContextState({ kind: 'error', vin, reason: error instanceof Error ? error.message : String(error) });
    }
    throw error;
  }
}

/**
 * 切车：把 BLE 侧一切与「上一辆车」绑定的内存状态清干净。
 *
 * 为什么必须显式清理而不能只改 vin：BLE 的每个内存量都是「这辆车」的——
 * `holdTarget` 指着旧车的 MAC，`proximityTracker` 带着旧车的 RSSI 轨迹与
 * 「已解锁」状态，`calibration`/`suppression` 是旧车的阈值与禁区，`vehicleSeated` /
 * `vehicleLocked` 是旧车的车况。只改 vin 的结果就是：旧车的蓝牙连着新车、拿旧车的
 * 标定去判新车的距、拿旧车的车况去放行自动解锁。
 *
 * 顺序有讲究：**先停扫描与释放连接，再清引用**——反过来的话，原生侧仍在跑的
 * 扫描/退避定时器会把刚清掉的 target 又写回来（`scanTargetMac`、`linkRssiProbeMac`）。
 *
 * 新车的准备（取物料、按 [uid, vin] 建上下文）**不在这里做**：per-vin 配置要先装载，
 * 否则 prepareV2 会按旧车的开关/抑制名单决定要不要起扫描。App 切车流程依次调用
 * `switchVehicle` → 装载配置 → `autoPrepareV2`。
 */
async function switchVehicle(vehicle: Vehicle | null): Promise<void> {
  // 方案 1b：车型未就绪的瞬态帧（冷启动/后台刷新先送一帧空 typeCode）不得据此关蓝牙。
  // 同步判定：不在递增代次前 await 存储（保留「代次先行」的防并发契约）。
  // 仅当当前没有其他活跃车、或就是同一辆车时才忽略；跨车切到空车型仍走下面的清理，
  // 避免留下「旧车 holdTarget + 新车配置」的半残状态。
  const switchCode = vehicle?.vehicleTypeCode ?? '';
  if (isBleSwitchNotReady({ hasVehicle: vehicle !== null, typeCode: switchCode })) {
    const sameAsHeld = !holdTarget || holdTarget.vin === vehicle!.vin;
    if (sameAsHeld) {
      diagLog('ble switch ignored: vehicle typeCode not ready (transient), bluetooth kept');
      return;
    }
  }
  // 代次先行：切车期间旧车的异步回调（物料拉取、建链、认证）落地时必须能认出自己过期。
  vehicleGeneration += 1;
  currentVehicleTypeCode = vehicle?.vehicleTypeCode ?? null;
  currentVehicleVin = vehicle?.vin ?? null;
  // 总开关：切车即读回该车存储里的原始值（缺省/读失败=开），同步进协议层单一门。
  setBleKeyEnabledFlag(await readBleKeyFlag(vehicle?.vin ?? null));
  const rangingStored = vehicle
    ? parseExpEnabled(await native.storageGet(expRangingKey(vehicle.vin)).catch(() => null))
    : false;
  const code = vehicle?.vehicleTypeCode ?? '';
  const tier = bleTier(code);
  // 明细诊断日志：5 款 theoretical 车型默认开，DF 沿用既有 verbose，unsupported 关。
  const verbose = tier === 'theoretical' ? true : tier === 'verified' ? verboseLog : false;
  setDiagDetail(verbose);
  xpSetBleDiagnosticsVerbose(verbose);
  // cap 行改为全车型纯查表（含 unsupported）；未收录（如 DJ）写 -1 → 报告渲染为 `-`。
  // 只读配置，不触发任何 BLE 扫描/连接/写入；既有门禁（bleTier/effectiveBleEnabled/autoPrepareV2）不变。
  const cfg = bleKeyConfigOf(code);
  diagBleCapability({
    typeCode: code,
    bleKeyVersion: cfg ? cfg.bleKeyVersion : -1,
    bleMtu: cfg ? cfg.bleMtu : -1,
    isSupportBleFindCar: cfg ? cfg.isSupportBleFindCar : false,
    isSupportMqttTrunk: cfg ? cfg.isSupportMqttTrunk : false,
    tier,
  });
  diagLog(
    blePrepareLogLine(redactor, {
      phase: 'switch',
      vin: holdTarget?.vin ?? proximityVin ?? null,
      mac: holdTarget?.mac ?? proximityMac ?? null,
      result: `to=${redactor.hash(vehicle?.vin)} supported=${vehicle ? bleV2Supported(vehicle.vehicleTypeCode) : 'false'}`,
    }),
  );
  rangingEnableSeq += 1;
  operationAbort?.abort(new Error('BLE V2 vehicle switched during operation'));
  operationAbort = undefined;
  operationError = undefined;
  operationStage = undefined;
  nativeRetryRun = undefined;
  nativeReauthRun = undefined;

  // 顺序：先“断掉意图”，再断原生资源。
  //
  // 反过来的话，`link.release()` 触发的 onStateChange 会读到「开关还开着、proximityMac
  // 还是旧车」的状态，于是按掉线恢复逻辑**把旧车的扫描重新拉起来**——刚切到新车，
  // 旧车还在后台扫，判距就可能用旧车的 MAC 去解新车的锁意图。所以先清状态，后释放。
  proximityEnabled = false;
  // 只测距采集：切车按新 vin 重置（旧车摘要先 flush，聚合器清零，停扫在下方统一做）。
  clearRangingCollectorState();
  // 作废旧动作轮次并放醒重试等待：切车后旧链的任何迟到失败都不能写进新车。
  proximityRun += 1;
  proximityBusy = false;
  proximityBusyAt = 0;
  cancelProximityRetryWait();
  scanRunning = false;
  scanStarting = false;
  scanRecoverPending = false;
  calibrating = false;
  lastLinkFailureAt = null;
  disconnectHandled = false;
  linkFeedMac = null;
  proximityVin = undefined;
  proximityMac = undefined;
  holdTarget = undefined;
  proximityTracker = new ProximityTracker();
  calibration = null;
  suppression = DEFAULT_SUPPRESSION;
  suppressionReady = false;
  suppressionGeneration += 1;
  lastSuppressionReason = null;
  lastRssi = null;
  preciseLocationKnown = null;
  permissionCheckGeneration += 1;
  vehicleMoving = null;
  vehicleMovingFlippedAt = null;
  vehicleNotInPark = null;
  vehicleLocked = null;
  lastActionLock = null;
  vehicleSeated = null;
  vehicleSeatFlippedAt = null;
  inCarLockState = INITIAL_IN_CAR_LOCK_STATE;
  trustedSafetyState = INITIAL_TRUSTED_SAFETY_STATE;
  vehicleStateRefreshedAt = 0;
  vehicleStateRefreshNotBefore = 0;
  lastManualControl = null;
  resetScanHitWindow();
  setContextState({ kind: 'idle' });

  await bridge.cancelKeepAliveTimers().catch(() => {});
  await bridge.cancelSuppressionTimer().catch(() => {});
  await bridge.stopLinkRssiProbe().catch(() => {});
  await bridge.stopProximityScan('vehicle switch').catch(() => {});
  await link.release().catch(() => {});
  await bridge.stopKeepAlive().catch(() => {});

  // 新车「本车蓝牙数字钥匙」未生效（unsupported 车型或用户关闭）时保持完全停用：
  // 绝不把上一辆车的蓝牙留着去控新车（云端照旧可用）。
  if (decideBleSwitchForVehicle({ hasVehicle: vehicle !== null, typeCode: code, bleEnabled: vehicle ? effectiveBleEnabled(vehicle) : false }) === 'disable') {
    diagLog('ble switched to non-ble-v2 or ble-disabled vehicle, bluetooth disabled');
  }
  // 多车独立记忆：新车若存有已开启的只测距采集开关且车型可见，切车后直接恢复采集。
  if (vehicle && rangingStored && experimentalRangingVisible(code)) {
    await setRangingCollectorEnabled(vehicle.vin, true);
  }
  // 切车只切换激活车辆并装载新车自己的加密 Vault，绝不删除旧车保险库文件。
  if (vehicle && bleV2Supported(code)) {
    const session = sessionStore.current;
    if (session.kind === 'active') {
      void hydrateVault(String(session.session.uid), vehicle.vin).catch(() => {});
    }
  }
  publishVaultState();
}

async function autoPrepareV2(vehicle: Vehicle): Promise<void> {
  if (!effectiveBleEnabled(vehicle)) return;
  const generation = accountGeneration;
  const vehicleGen = vehicleGeneration;
  // 离线禁止 prepareV2 发起任何 HTTP（离线冷启动由 hydrateFromVault 走本地 Vault）。
  if (!vaultCoordinator.isOnline()) return;
  if (await v3ExperimentEnabled(vehicle.vin)) return;
  if (generation !== accountGeneration || vehicleGen !== vehicleGeneration) return;
  const session = sessionStore.current;
  if (session.kind !== 'active') return;
  if (currentVehicleVin && currentVehicleVin !== vehicle.vin) return;
  if (currentVehicleTypeCode && !effectiveBleEnabled({ vehicleTypeCode: currentVehicleTypeCode })) return;
  await prepareV2(vehicle.vin);
}

/**
 * 车不在蓝牙范围内。
 *
 * 与「连上了但握手失败」要区分开：前者说明这台车现在根本没在广播，蓝牙这条路
 * 走不通，路由应当直接改走云端；后者仍值得在蓝牙上重试。
 *
 * 用 `name` 而不是 `instanceof` 跨包传递：路由在 `packages/protocol` 里，不能反向
 * 依赖 App 的模块，只能按名字认这个错误。
 */
export class BleOutOfRangeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'BleOutOfRangeError';
  }
}

/**
 * 车在不在蓝牙范围内：扫一眼目标广播，扫不到就别去连。
 *
 * 蓝牙连接超时 3 秒，但一次锁车还要算上认证与回执；人已经走远时，这三秒和后面
 * 那些步骤全是白等。扫描比建连便宜得多（实测 1.5 s 一轮就能覆盖车旁范围），
 * 而且能明确回答「这台车现在根本没在广播」——那是「走云端」的充分理由，
 * 与「车在附近但这次握手失败」不是一回事，后者仍值得用蓝牙重试。
 *
 * 扫不到不等于一定在范围外（广播是间歇的、人体遮挡也会丢包），所以只在
 * **连续两轮都没扫到** 时才判定不在范围内；扫到一次就按在范围内处理。
 */
async function vehicleInBleRange(mac: string): Promise<boolean> {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const result = await bridge.scanTarget(mac, 1500);
      if (result.targetSeen) return true;
    } catch {
      // 扫描失败（权限、控制器被占用）不能当成「车不在附近」：那会让车旁的人
      // 也被推去走云端。返回 true 让调用方照常尝试蓝牙。
      return true;
    }
  }
  return false;
}

/**
 * 前台车控入口。先确认车在不在蓝牙范围内，不在就直接抛 `BleOutOfRangeError`
 * 让路由改走云端，不再花时间做注定失败的建连。
 *
 * 只对**临时建连**的场景做这个判断：常驻连接已连着时（`link.connected`）说明
 * 车就在旁边，没必要多扫一轮。
 */
async function executePreparedV2(vin: string, commandCode: number, expectCommandAck = true, auth?: ControlAuthContext, commandId?: string, args?: Record<string, unknown>, shouldAbort?: () => boolean) {
  if (rangingCollectorOnly) throw new Error('ranging-collector: no command');
  const startedAt = Date.now();
  const checkShouldAbort = (): void => {
    if (shouldAbort?.()) throw new Error('BLE operation cancelled before send');
  };
  const account = activeAccount();
  let context = contexts.get(account, vin);
  if (!context) {
    // 离线冷启动/快速点击时先装载本地 Vault（纯本地，不发 HTTP）。
    await hydrateVault(String(account), vin);
    context = contexts.get(account, vin);
  }
  if (!context) throw new Error('BLE V2 vehicle context is not prepared');
  // 手动/云端/AI/组件触发的 1=解锁 2=闭锁属于人工意图，记录后自动重试遇到反向手动操作即放弃。
  if (typeof recordManualControl === 'function') {
    if (commandCode === 1) recordManualControl('unlock');
    else if (commandCode === 2) recordManualControl('lock');
  }
  // 门为 false（总开关关闭）：不允许走蓝牙。落一条 disabled 回退诊断后抛错，路由随之走云端。
  if (currentVehicleTypeCode && !effectiveBleEnabled({ vehicleTypeCode: currentVehicleTypeCode })) {
    diagBleFallback({ reason: 'disabled', elapsedMs: Date.now() - startedAt });
    throw new Error('蓝牙钥匙已关闭');
  }
  // 新 P1-2：理论车型跳过 holdLink（全仓唯一 requestPermissions 点），新装 App 永不弹权限。
  // 前台点击车控时在这里补申请一次；后台/无界面（appForeground=false）不弹窗，保持静默回退。
  if (appForeground) {
    const granted = await bridge.permissionStatus().then((status) => status.granted).catch(() => false);
    checkShouldAbort();
    if (!granted) {
      await bridge.requestPermissions().catch(() => {});
      checkShouldAbort();
    }
  }
  // 车根本不在广播：蓝牙这条路当前走不通，直接回退云端（终点落一条 outOfRange 诊断）。
  // 已有常驻链路/连接中（含退避、认证）时绝不走两轮短扫，直接交给 executeV2 复用或即时补连。
  if (!link.connected && !link.holding) {
    const inRange = await vehicleInBleRange(context.mac);
    // P0-2：扫描返回后先认回合取消，再判 outOfRange；取消绝不能被当成可回退云端的范围错误。
    checkShouldAbort();
    if (!inRange) {
      diagBleFallback({ reason: 'outOfRange', elapsedMs: Date.now() - startedAt });
      throw new BleOutOfRangeError('车辆不在蓝牙范围内');
    }
  }
  // 持链认证中：手控绝不能被当成离车走两轮短扫（扫描还会抢占同一控制器/误报 outOfRange）。
  // 先做有界等待认证结束再重检；仍未完成则明确报忙态，由路由按失败处理。
  if (!link.connected && link.authenticating) {
    void bridge.logProximity(`manual command waiting for link authentication`);
    const deadline = Date.now() + 6000;
    while (link.authenticating && Date.now() < deadline) {
      checkShouldAbort();
      await new Promise<void>((resolve) => setTimeout(resolve, 100));
    }
    checkShouldAbort();
    if (link.authenticating) {
      diagBleFallback({ reason: 'handshake', elapsedMs: Date.now() - startedAt });
      throw new Error('BLE link authenticating');
    }
  }
  // 进入 executeV2（beginBleOperation 会消费派生票）前最后一次写前取消检查。
  checkShouldAbort();
  const ack = await executeV2({ ...context, commandCode, expectCommandAck, auth, commandId, args, shouldAbort });
  // 车端回了非 200 且非 163（163 = 已动作但语义未定）：落一条 ack 回退诊断。
  if (ack.code !== 200 && ack.code !== 163) {
    diagBleFallback({ reason: 'ack', elapsedMs: Date.now() - startedAt });
  } else if (commandCode === 1 || commandCode === 2) {
    emitBleAutomationEvent(commandCode === 1 ? 'unlock' : 'lock', {
      deviceAddress: context.mac,
      vin,
      source: 'manual',
    });
  }
  return ack;
}

/** Automatic preparation is HTTP-only; radio control remains an explicit call. */
/**
 * 后台靠近解闭锁。
 *
 * 分工（用户已确认）：App 在前台才持有连接；退到后台就释放连接、只跑扫描。
 * 人靠过来/走开时才临时连一次、认证、发一条解/闭锁指令，然后断开。
 *
 * 扫描节奏与解闭锁判定都不在 JS 定时器里：息屏进 Doze 后 RN 的 setTimeout 不触发
 * （实测被踢后数分钟零重连），所以扫描环跑在原生侧、按窗回传 RSSI 事件，JS 只做
 * 状态判定与执行。事件本身在后台仍可达（实测「断开→改通知」在后台照常执行）。
 */
/** 判距器按当前生效阈值构建；标定完成后会用新阈值重建。 */
let proximityTracker = new ProximityTracker();
/**
 * 被抑制时多久复查一次 WiFi / 坐标。
 *
 * 抑制条件的真实变化都是分钟级的（走出 WiFi 覆盖、离开那个地点），20 s 足够及时；
 * 又不必像判距那样 1.5 s 一轮——抑制期间既不扫蓝牙、也不该频繁唤醒定位。
 */
const SUPPRESSION_RECHECK_MS = 20_000;
/** 已标定的阈值；空表示还没标定，用的是 DEFAULT_PROXIMITY_CONFIG。 */
let calibration: ProximityCalibration | null = null;
/**
 * 「哪些 WiFi / 哪些地点附近不执行」的名单。空名单时整条抑制链一次探针都不会发，
 * 所以没配过的人不会为这个功能付任何耗电。
 */
let suppression: ProximitySuppression = DEFAULT_SUPPRESSION;
/** 当前车偏好（含抑制规则）是否已由 App 装载；未装载前不擅自 holdLink/起扫。 */
let suppressionReady = false;
/** 例外规则代次：规则/定位权限变化即递增，最终写前同步复核据此拒绝旧快照。 */
let suppressionGeneration = 0;
/** 权限检查代次：权限缓存失效/新探测启动即递增，旧探测结果不得回写缓存。 */
let permissionCheckGeneration = 0;
/** 最近一次自动解闭锁抑制原因（wifi/place/unknown/in_car_locked）；无抑制为 null。 */
let lastSuppressionReason: string | null = null;
/** 最近一次扫描/连接态 RSSI 读数；未知为 null。 */
let lastRssi: number | null = null;
let proximityEnabled = false;
/**
 * 二代「只测距采集」实验模式运行态：与 proximityEnabled 相互独立。
 *
 * 采集模式只复用纯广播扫描链（startProximityScan/decideScanAction/抑制），
 * 永不进连接态、永不发令；所有发令入口与连接入口都以 rangingCollectorOnly 短路。
 */
let rangingCollectorEnabled = false;
let rangingCollectorOnly = false;
let rangingCollectorVin: string | undefined;
let rangingRounds: Array<number | null> = [];
/** 近场扫描（自动解闭锁或只测距采集）是否处于运行态。 */
function scanFeatureActive(): boolean {
  return proximityEnabled || rangingCollectorEnabled;
}
let proximityVin: string | undefined;
let proximityMac: string | undefined;
let proximityBusy = false;
/**
 * 动作轮次：每次 `runProximityAction` 起一轮自增。
 *
 * 忙锁的回收必须按轮次：切车会把 `proximityBusy` 复位，新车可能已经开了新一轮，
 * 旧车异步链异常退出时若无条件置 false，会把新车的忙锁抹掉（旧车误放新车）。
 */
let proximityRun = 0;
/**
 * 动作忙锁的最近一次置位时刻。
 *
 * `proximityBusy` 挡住连接态 RSSI 的入口（见 xpeng-ble-link-rssi 监听器），一旦
 * 漏复位，判距就彻底停摆：2026-11-23 实测 12:06 之后 sample 一条不写、而 probe 读数
 * 照常刷到 12:44（1511 条），功能静默失效 9 小时。根因是 runProximityActionWithRetry
 * 里两条早退（!vin / !context）直接 return，绕过了复位。
 *
 * 两条早退已补复位；这里再加一道超时兜底——即便将来又漏一处，最多卡 30 秒，
 * 不会整天停摆。取 30 秒：正常一次动作（建连 1.2~1.7 s + 三次握手 + 回执）远小于它。
 */
const PROXIMITY_BUSY_TTL_MS = 30_000;
let proximityBusyAt = 0;

/** 忙锁是否仍然有效；过期就当没锁，并顺手复位。 */
function proximityBusyActive(): boolean {
  if (!proximityBusy) return false;
  if (Date.now() - proximityBusyAt <= PROXIMITY_BUSY_TTL_MS) return true;
  proximityBusy = false;
  void bridge.logProximity('proximity busy lock expired after 30s, reset');
  return false;
}

/**
 * 当前排着的重试等待。关闭开关/切车时必须取消并放醒它：否则旧的 5/10/20 s 重试
 * 链会在重新开启后复活，或者忙锁一直被它顶到 TTL 过期。
 */
let proximityRetryWait: { cancel: () => void; finish: () => void } | null = null;

function cancelProximityRetryWait(): void {
  const wait = proximityRetryWait;
  if (!wait) return;
  proximityRetryWait = null;
  wait.cancel();
  wait.finish();
}

function waitForProximityRetry(delayMs: number): Promise<void> {
  return new Promise<void>((resolve) => {
    let settled = false;
    const finish = (): void => {
      if (settled) return;
      settled = true;
      if (proximityRetryWait?.finish === finish) proximityRetryWait = null;
      resolve();
    };
    const cancel = nativeTimeoutScheduler.schedule(delayMs, finish);
    proximityRetryWait = { cancel, finish };
  });
}

/** 永久性前置错误（权限/蓝牙关闭/设备不支持）重试与回滚都没有意义。 */
function isPermanentProximityFailure(error: unknown): boolean {
  return error instanceof BlePreconditionError;
}

/** 单调手控意图序号：只取消「本动作启动之后」新增的手控，不误杀启动前/后续合法新动作。 */
let manualControlSeq = 0;
let lastManualControl: { action: ProximityAction; at: number; seq: number } | null = null;

function recordManualControl(action: ProximityAction | null): void {
  if (!action) return;
  manualControlSeq += 1;
  lastManualControl = { action, at: Date.now(), seq: manualControlSeq };
  // 人工反向操作与旧自动动作结论相反，清掉沉降窗里的旧预期避免挡住新动作。
  if (lastActionLock && lastActionLock.expectedLocked !== (action === 'lock')) {
    lastActionLock = null;
  }
}

type AutoActionContext = {
  action: ProximityAction;
  vin: string;
  vehicleGen: number;
  accountGen: number;
  run: number;
  startedAt: number;
  manualSeqAtStart: number;
  suppressionGenAtStart: number;
};

class ProximitySafetyBlockedError extends Error {
  readonly reason: string;
  constructor(reason: string) {
    super(`proximity safety blocked: ${reason}`);
    this.name = 'ProximitySafetyBlockedError';
    this.reason = reason;
  }
}

function isProximitySafetyBlocked(error: unknown): error is ProximitySafetyBlockedError {
  return error instanceof ProximitySafetyBlockedError
    || (typeof error === 'object' && error !== null
      && (error as { name?: unknown }).name === 'ProximitySafetyBlockedError'
      && typeof (error as { reason?: unknown }).reason === 'string');
}

/** 固定异常分类：诊断只落固定 token，绝不透传任意异常原文或 MAC。 */
function actionErrorCode(error: unknown): string {
  if (isProximitySafetyBlocked(error)) return error.reason;
  const text = error instanceof Error ? `${error.name} ${error.message}` : String(error ?? '');
  if (/timeout|超时/i.test(text)) return 'timeout';
  if (/permission|denied|权限/i.test(text)) return 'permission_denied';
  if (/cancel|abort/i.test(text)) return 'cancelled';
  if (/not connected|未连接/i.test(text)) return 'not_connected';
  if (/already running|busy/i.test(text)) return 'busy';
  if (/not supported|unsupported/i.test(text)) return 'unsupported';
  if (/disconnect|断连|断开/i.test(text)) return 'disconnected';
  if (/auth|verify|handshake|hmac/i.test(text)) return 'auth_failed';
  if (/out of range|不在蓝牙范围/i.test(text)) return 'out_of_range';
  if (/material|no unused/i.test(text)) return 'material_unavailable';
  if (/cloud|mqtt/i.test(text)) return 'cloud_error';
  return 'error';
}

function createAutoActionContext(action: ProximityAction, vin: string, vehicleGen: number, accountGen: number, run: number): AutoActionContext {
  return {
    action,
    vin,
    vehicleGen,
    accountGen,
    run,
    startedAt: Date.now(),
    manualSeqAtStart: manualControlSeq,
    suppressionGenAtStart: suppressionGeneration,
  };
}

function autoActionStale(ctx: AutoActionContext): boolean {
  return vehicleChainStale(ctx.vehicleGen, ctx.accountGen)
    || proximityVin !== ctx.vin
    || proximityRun !== ctx.run
    || !proximityEnabled;
}

/** 单次自动动作的安全门控；初始尝试与每次重试前共用同一套判据。 */
function proximityGateBlock(
  action: ProximityAction,
  now: number,
): { reason: string; logReason: string } | null {
  const moving = vehicleMoving;
  const movingAge = moving ? now - moving.at : undefined;
  const seated = vehicleSeated;
  const seatAge = seated ? now - seated.at : undefined;
  const notInPark = vehicleNotInPark;
  const shiftAge = notInPark ? now - notInPark.at : undefined;
  const movingFlipAge = vehicleMovingFlippedAt === null ? null : now - vehicleMovingFlippedAt;
  const movingSettling = movingFlipAge !== null && movingFlipAge <= MOVING_FLIP_TRUST_MS;
  const movingVerdict = movingSettling ? true : (moving?.moving ?? null);
  const movingAgeArg = movingSettling ? 0 : movingAge;
  const gate = action === 'unlock'
    ? decideUnlockGate({
        moving: movingVerdict,
        ageMs: movingAgeArg,
        driverSeated: seated?.seated ?? null,
        seatAgeMs: seatAge,
        notInPark: notInPark?.notInPark ?? null,
        shiftAgeMs: shiftAge,
      })
    : decideLockGate({ moving: movingVerdict, ageMs: movingAgeArg });
  if (gate !== 'block') return null;
  const movingFresh = moving?.moving === true && (movingAge === undefined || movingAge <= MOVING_STATE_TTL_MS);
  const seatFresh = seated?.seated === true && (seatAge === undefined || seatAge <= SEAT_STATE_TTL_MS);
  const shiftFresh = notInPark?.notInPark === true && (shiftAge === undefined || shiftAge <= MOVING_STATE_TTL_MS);
  if (movingSettling) return { reason: 'vehicle_moving_state_flipped', logReason: 'vehicle moving (state just flipped)' };
  if (movingFresh) return { reason: 'vehicle_moving', logReason: 'vehicle moving' };
  if (action === 'unlock' && seatFresh) return { reason: 'driver_seated', logReason: 'driver seated' };
  if (action === 'unlock' && shiftFresh) return { reason: 'not_in_park', logReason: 'not in park' };
  return { reason: 'vehicle_moving', logReason: 'vehicle moving' };
}

function knownLockedState(now: number): boolean | null {
  if (!vehicleLocked) return null;
  if (now - vehicleLocked.at > LOCK_STATE_TTL_MS) return null;
  return vehicleLocked.locked;
}

/** 自动动作任一阶段共用的同步安全复核：归属/启用态、标定、手控时序、锁态前提、车况门控。 */
function proximitySafetySyncBlocker(ctx: AutoActionContext, now: number = Date.now()): string | null {
  if (autoActionStale(ctx)) return 'stale_or_disabled';
  if (rangingCollectorOnly) return 'ranging_collector';
  if (calibrating) return 'calibrating';
  if (suppressionGeneration !== ctx.suppressionGenAtStart) return 'suppression_changed';
  if (lastManualControl && lastManualControl.seq > ctx.manualSeqAtStart) {
    return `manual_${lastManualControl.action}`;
  }
  const action = ctx.action;
  const locked = knownLockedState(now);
  if (action === 'unlock' && locked === false) return 'already_unlocked';
  if (action === 'lock' && locked === true) return 'already_locked';
  if (lastActionLock && now - lastActionLock.at <= LOCK_STATE_TTL_MS) {
    if (action === 'unlock' && lastActionLock.expectedLocked === false) return 'already_unlocked';
    if (action === 'lock' && lastActionLock.expectedLocked === true) return 'already_locked';
  }
  const gate = proximityGateBlock(action, now);
  if (gate) return gate.reason;
  return null;
}

/** 自动动作全路径统一安全复核：先同步判据，再异步抑制探测，返回后再次同步复核。 */
async function proximitySafetyBlocker(ctx: AutoActionContext): Promise<string | null> {
  const sync = proximitySafetySyncBlocker(ctx);
  if (sync) return sync;
  const suppressed = await isSuppressed();
  if (suppressed === 'stale') return 'suppressed_stale';
  if (suppressed !== 'clear') return `suppressed_${suppressed}`;
  return proximitySafetySyncBlocker(ctx, Date.now());
}

function assertProximitySafeNow(ctx: AutoActionContext): void {
  const blocker = proximitySafetySyncBlocker(ctx);
  if (blocker) throw new ProximitySafetyBlockedError(blocker);
}

function logAutoActionCancelled(action: ProximityAction, blocker: string, stage: string): void {
  if (blocker === 'calibrating') {
    void bridge.logProximity(`action=${action} abandoned: calibrating`);
  } else if (blocker === 'vehicle_moving' || blocker === 'vehicle_moving_state_flipped') {
    void bridge.logProximity(`action=${action} blocked: vehicle moving`);
  } else if (blocker === 'driver_seated') {
    void bridge.logProximity(`action=${action} blocked: driver seated`);
  } else if (blocker === 'not_in_park') {
    void bridge.logProximity(`action=${action} blocked: not in park`);
  } else {
    void bridge.logProximity(`action=${action} ${stage}: ${blocker}`);
  }
}
/** 原生扫描是否真的在跑；与「开关是否打开」是两件事，不能互相代替。 */
let scanRunning = false;
/** 是否有一次 startScanUnlessSuppressed 正在异步启动中（尚未置 scanRunning）。 */
let scanStarting = false;
/**
 * 起扫轮次：每次进入 startScanUnlessSuppressed 自增。
 *
 * `finally` 只回收**自己那一轮**的 `scanStarting`：切车会把 `scanStarting` 复位、
 * 新车可能已经开了一轮，旧车异常退出时若无条件置 false，会把新车的在途锁抹掉，
 * 于是两轮扫描并发启动、互相打断。与 `calibrationRun` 同理。
 */
let scanStartRun = 0;
/** App 是否在前台；前台持连接、后台只扫描，两者互斥（车端连上就不广播）。 */
let appForeground = AppState.currentState === 'active';

/**
 * 车辆是否在行驶（`speed > 0`）。
 *
 * 只存布尔：`speed` 的单位未证实，但「大于 0 即在动」与单位无关。
 * 初值 null 表示还没收到过车辆状态——此时门控放行，不能因为缺数据就挡住解锁。
 */
let vehicleMoving: { moving: boolean; at: number } | null = null;

/**
 * 行驶状态最近一次翻转的时刻。
 *
 * 车端会在一份真实行驶快照之后几十毫秒补推一条**查询前的旧快照**，把 moving
 * 覆盖成「未动」——2026-12-01 21:29:30.382 speed=3.4 → 21:29:30.450 speed=0，
 * 4 秒后在 17 km/h 行驶中解锁。翻转后留不可信窗口，期间保守按「在动」拦住。
 */
let vehicleMovingFlippedAt: number | null = null;

/**
 * 车辆是否处于非 P 档（`instant.drive.shift_state !== SHIFT_STATE_PARK`）。
 *
 * 2026-12-03 22:45:43 实测：车已挂 D 档（shift=1），旧快照仍推着 speed=0 与
 * driver_seat=0 撑破了 10 s 座椅翻转窗。非 P 档下绝不该自动解锁。
 */
let vehicleNotInPark: { notInPark: boolean; at: number } | null = null;

/**
 * 车辆是否已锁（`driver_door_lock_st === 1`）。
 *
 * 用来校准判距器的「是否解锁」状态——解闭锁的真实结果只有车知道，本地"我发成功了"
 * 不可靠（失败时状态会停错）。初值 null = 不知道，校准器会维持原值不覆盖。
 */
let vehicleLocked: { locked: boolean; at: number } | null = null;
/** 最近一次刚成功的自动解闭锁动作期望的锁状态，用于在云端推送滞后窗口内忽略旧推送。 */
let lastActionLock: { expectedLocked: boolean; at: number } | null = null;
/** 「人在车内时车落锁」闩锁状态，防止车内持续旧快照撑破座椅翻转窗后二次误解锁。 */
let inCarLockState: InCarLockState = INITIAL_IN_CAR_LOCK_STATE;
/**
 * 判距层信任的「车锁/主驾座椅」快照，过滤查询前旧快照的污染（方案 1a 判距层）。
 * App 每帧送来最新的 lock/seat，这里只采纳不与离开累积矛盾的帧，其余维持上一条可信值。
 */
let trustedSafetyState: TrustedSafetyState = INITIAL_TRUSTED_SAFETY_STATE;
/**
 * 本动作轮次是否已在极弱信号下先试过云端（附加 B），用于避免 BLE 失败后的兜底再重复走一次云端。
 * 存轮次号而非布尔：每次 runProximityAction 递增 proximityRun，旧轮次的值自然失效。
 */
let cloudLockTriedForRun = -1;

function markActionLockSettling(action: ProximityAction): void {
  vehicleLocked = null;
  lastActionLock = { expectedLocked: action === 'lock', at: Date.now() };
  inCarLockState = action === 'unlock'
    ? { confirmedUnlocked: true, lockedWhileInCar: false, weakExitFrames: 0 }
    : INITIAL_IN_CAR_LOCK_STATE;
  // 动作成功后不在沉降窗内主动续期：车端云端同步滞后 1–3 s，此时发 st=19
  // 会拿到动作前旧锁回执，而该回执还会开启 6 s IPUSH 窗口，挡掉车端随后
  // 推上来的真正新状态（2026-12-06 12:26 / 21:47 重复动作）。
  // 静默期 = 沉降窗 + 2 s；到期后强制续期一次，随后恢复 30 s 周期。
  vehicleStateRefreshNotBefore = Date.now() + LOCK_SETTLE_MS + 2_000;
}

/**
 * 驾驶位是否有人（`instant.seat.driver_seat_state === 1`）。
 *
 * 用来区分「等红灯」与「走回车旁」：两者在车速、车锁、信号强度上完全一致
 * （车速都归零、车都锁着、车内信号都很强），唯一差别就是驾驶位有没有人。
 * 2026-11-19 上下车实测确认该字段双向可靠：人不在 0、坐上 1、下车后刷新回 0。
 *
 * 与车速同样带保质期：它只在状态变化时推送，人下车不落锁不熄火时可能长期停在 1，
 * 过期即视为不知道，退回不拦（见 decideUnlockGate）。
 */
let vehicleSeated: { seated: boolean; at: number } | null = null;

/**
 * 座椅值最近一次翻转的时刻。
 *
 * 车端同一次刷新可能先推 1 再推 0（实测 7 ms 间隔），只看「最后一条 + 新鲜度」
 * 的话，7 ms 的抖动就等于「驾驶位刚刚没人了」——2026-11-30 22:08:33 就是这样
 * 在车内 -39 dBm 处自动解锁。翻转后留一个不可信窗口，期间退回车内强信号兜底。
 */
let vehicleSeatFlippedAt: number | null = null;

/**
 * 云端锁车通道：蓝牙发不出去时用它兜底。
 *
 * 闭锁天然发生在"人已走远、蓝牙已断"的时刻，而 BLE 指令必须有一条活着的链路。
 * 2026-11-20 实测：车锁着走远，阈值闭锁因闭锁线被标定到 -108（-93-15，蓝牙根本
 * 到不了）永远触发不了，只剩"失联 9 秒"兜底，可它触发时链路刚断，`action=lock
 * failed: BLE link is not connected`，车一直没锁。云端 MQTT（service_type 9 /
 * cmd_type 1）不依赖近距离，正是补这个缺口。
 *
 * 由 App 层注入（car₂ 依赖本模块同层组件，反向 import 会成环）：
 * 先执行 BLE，失败再发云端；返回是否最终成功。
 *
 * 参数 `expectedVin` 是发起时那一辆车的 vin：云端闭锁跨几秒的 await（补连、下发、等回执），
 * 这期间用户完全可能切了车——不核对就会把「锁 A 车」的意图发到 B 车上。注入方
 * （`App.tsx`）在真正下发前再比一次当前车 vin，对不上就直接放弃并返回 false。
 */
let cloudLock: ((expectedVin: string, assertSafe: () => void) => Promise<boolean>) | null = null;

/**
 * 周期拉一次车辆状态的通道（App 层用 carLink.readStatus 实现）。
 *
 * 为什么必须周期拉：车速 / 驾驶位 / 车锁这三个字段**只在状态变化时推送**
 * （实测静止车辆 60 秒零推送）。而解闭锁的两个否决门控都靠保质期判断新鲜度，
 * 停在路口等红灯恰恰是「状态不再变化」的典型——于是门控会在 60 秒后自动失效。
 * 2026-11-24 实测：12:00:09 起连续 21 次 `blocked: driver seated` 拦了 90 秒，
 * 12:01:44 座椅状态过期，随即在车内自动解锁。不刷新就等于「任何超过 60 秒的红灯
 * 都会被解锁」，这不是偶发，是设计上的必然。
 *
 * 同理，解锁/闭锁成功后本地缓存的车锁状态会停在旧值：下一轮 calibrate 又把它
 * 校准回「未解锁/已解锁」，于是动作被反复重发（同一天实测连解 4 次、连锁 7 次）。
 * 周期刷新是这条的根治手段，TTL 只是刷新失败时的兜底。
 */
let refreshVehicleState: (() => Promise<void>) | null = null;

/** 上一次成功续期车辆状态的时刻。 */
let vehicleStateRefreshedAt = 0;
/** 动作成功后的主动续期禁入截止时刻；避免用旧回执触发 IPUSH 窗口。 */
let vehicleStateRefreshNotBefore = 0;

/**
 * 车辆状态的续期周期。必须明显小于最短的门控保质期（座椅 60 s），
 * 取 30 s 留出一次读状态的往返（实测 3–12 s）与一次心跳错过的余量。
 */
const VEHICLE_STATE_REFRESH_MS = 30_000;

/**
 * 车锁状态的保质期。
 *
 * 比续期周期长一档：正常情况每 30 s 就会被刷新，这里留到 90 s 才判过期，
 * 容得下两次刷新失败（例如后台网络短暂断掉），又不会让一份几分钟前的锁状态
 * 一直推翻刚成功的解闭锁动作。过期即视为"不知道"，判距器维持原值。
 */
const LOCK_STATE_TTL_MS = 90_000;

/** 车速字符串 -> 是否在动。解析不出数字时返回 null（按"不知道"处理）。 */
function parseMoving(speed: unknown): boolean | null {
  const n = typeof speed === 'number' ? speed : Number.parseFloat(String(speed ?? ''));
  if (!Number.isFinite(n)) return null;
  return n > 0;
}

/**
 * 判一次「现在该不该被抑制」。
 *
 * 省电靠两件事：配置为空时一次探针都不发；有坐标配置时先读 WiFi，命中就不再唤醒定位。
 *
 * 拿不到定位返回 `'unknown'`，**按"抑制"处理**：配了坐标规则却拿不到位置时，无法
 * 证明人不在抑制区，这时放行等于让那条规则静默失效——2026-11-12 的「设了 100 米
 * 还在一直解闭锁」就是这么来的。宁可少解锁一次，也不能在明确设了禁区的屋里解锁。
 * 定位是异步的，拿不到也会在下一个复查周期重试，人一走出屋子立刻恢复。
 *
 * 位置优先用系统缓存的 last-known（120 s 内直接用）；缓存过期时允许原生要一次新定位，
 * 上限 6 s。原先是 `timeoutMs=0`（永不请求），配合"过期即无位置"的判法，导致静止在家时
 * 系统不更新 last-known → 永远拿不到位置 → 100 m 半径规则永不生效（2026-11-12 故障）。
 * 实测主动请求 4 s 内可返回；6 s 上限保证"人站在车边"时解锁不会被拖长。
 */
/** 缓存精确权限结果，避免每 20 秒的复查都跨桥问一次原生。 */
let preciseLocationKnown: boolean | null = null;

async function lacksPreciseLocation(): Promise<boolean | 'stale'> {
  if (preciseLocationKnown !== null) return !preciseLocationKnown;
  const accountGen = accountGeneration;
  const suppressionGen = suppressionGeneration;
  const checkGen = ++permissionCheckGeneration;
  let known: boolean;
  try {
    const status = await wifiBridge.permissionStatus();
    // 老版本原生模块没有 precise 字段：退回"只要授权了就算有"，保持向后兼容。
    const value = status.precise ?? status.granted;
    known = value === true;
  } catch {
    known = false;
  }
  // 权限等待期间切号/改规则/发起更新的权限探测：旧结果直接丢弃，绝不覆盖新缓存。
  if (
    accountGen !== accountGeneration ||
    suppressionGen !== suppressionGeneration ||
    checkGen !== permissionCheckGeneration
  ) {
    return 'stale';
  }
  preciseLocationKnown = known;
  return !known;
}

type SuppressionProbeResult = 'clear' | 'stale' | 'wifi' | 'place' | 'unknown';

async function isSuppressed(): Promise<SuppressionProbeResult> {
  const vehicleGen = vehicleGeneration;
  const accountGen = accountGeneration;
  const suppressionGen = suppressionGeneration;
  const stillCurrent = (): boolean =>
    !isProximityWriteStale(
      {
        vehicleGeneration: vehicleGen,
        accountGeneration: accountGen,
        suppressionGeneration: suppressionGen,
      },
      {
        vehicleGeneration,
        accountGeneration,
        suppressionGeneration,
      },
      { checkSuppression: true },
    );
  const writeReason = (reason: Exclude<SuppressionProbeResult, 'stale'>): typeof reason => {
    if (stillCurrent()) lastSuppressionReason = reason === 'clear' ? null : reason;
    return reason;
  };
  const plan = suppressionPlan(suppression);
  if (!plan.probeWifi) {
    return writeReason('clear');
  }
  // 没有精确定位时抑制整体不可用：读不到 SSID、坐标误差 1~3 km。此时**放行**
  // （当作没配规则），而不是当成"在禁区里"——后者会让功能永久不解锁，
  // 而前者最坏只是在该挡的地方没挡，用户仍能手动解闭锁。
  const lacks = await lacksPreciseLocation();
  if (lacks === 'stale' || !stillCurrent()) return 'stale';
  if (lacks) {
    writeReason('clear');
    void bridge.logProximity('suppression skipped: no precise location');
    return 'clear';
  }
  let ssid: string | null = null;
  try { ssid = await wifiBridge.currentSsid(); } catch { ssid = null; }
  if (!stillCurrent()) return 'stale';
  if (suppressReason({ rules: suppression, ssid, location: null }) === 'wifi') {
    return writeReason('wifi');
  }
  if (!plan.probeLocation) {
    return writeReason('clear');
  }
  let location: GeoPoint | null = null;
  try {
    const fix = await wifiBridge.currentLocation(120_000, 6_000);
    if (fix && Number.isFinite(fix.lat) && Number.isFinite(fix.lon)) location = { lat: fix.lat, lon: fix.lon };
  } catch { location = null; }
  if (!stillCurrent()) return 'stale';
  // 有坐标规则却拿不到位置：不能证明自己在禁区外，按抑制处理。
  if (location === null) {
    return writeReason('unknown');
  }
  const reason = suppressReason({ rules: suppression, ssid: null, location });
  return writeReason(reason ?? 'clear');
}

/** 停扫后的统一恢复入口：任何早退/异常/取消都必须按现有条件安全恢复扫描。 */
async function recoverActionScan(stale: () => boolean, mac: string | undefined): Promise<void> {
  if (!stale() && !calibrating) {
    if (
      decideScanDuringAction({
        enabled: proximityEnabled,
        foreground: appForeground,
        hasMac: Boolean(mac),
        linkHeld: link.holding,
      }) === 'resume'
    ) {
      await resumeScanIfNeeded('action finished');
    }
  }
}

/** 一条靠近/离开动作：临时连一次、认证、发指令。失败只记录，不打断扫描环。 */
/**
 * 发一条动作；失败按 RETRY_POLICY 重试。
 *
 * 2026-11-12 真车实测：走到 50 m 外触发闭锁，两次都失败（`BLE operation timeout`
 * 等满 10 s、`GATT disconnected: 133`），原实现 catch 完就结束，而状态机早已把
 * nearby 置 false，于是**再也不重试**——用户看到的是"只解锁、从不闭锁"。
 * 闭锁恰好发生在信号最弱、人正走远的时刻，一次失败就放弃等于功能不成立。
 */
async function runProximityActionWithRetry(action: ProximityAction, attempt = 1, run = proximityRun, ctx?: AutoActionContext): Promise<void> {
  const vin = ctx?.vin ?? proximityVin;
  const vehicleGen = ctx?.vehicleGen ?? vehicleGeneration;
  const accountGen = ctx?.accountGen ?? accountGeneration;
  /** 这条动作链是否已经不再属于当前这辆车（切车 / 切号 / 判距目标被改）。 */
  const stale = (): boolean => vehicleChainStale(vehicleGen, accountGen) || proximityVin !== vin;
  // 归属/启用态检查：进入重试链（含云端兜底跨 >30s 后的回跳）前，动作必须仍属于
  // 当前轮次/车辆且自动解闭锁仍开启；否则直接放弃，杜绝并发/乱序/关开关后强发。
  if (stale() || proximityRun !== run || !proximityEnabled) {
    if (proximityRun === run) proximityBusy = false;
    void bridge.logProximity(`action=${action} abandoned before retry: stale/superseded/disabled`);
    return;
  }
  // 这两条早退必须自己复位忙锁：调用方 runProximityAction 已把 proximityBusy 置 true，
  // 直接 return 会让它永远停在 true，连接态 RSSI 全被丢弃，判距静默停摆
  // （2026-11-23 实测停了 9 小时）。重试链的上一环也会在 finally 里复位，
  // 但早退发生在 try 之外，等不到那里。
  if (!vin) {
    if (proximityRun === run) proximityBusy = false;
    void bridge.logProximity(`action=${action} abandoned: no target vin`);
    return;
  }
  const activeCtx = ctx ?? createAutoActionContext(action, vin, vehicleGen, accountGen, run);
  const context = contexts.get(activeAccount(), vin);
  if (!context) {
    if (proximityRun === run) proximityBusy = false;
    void bridge.logProximity(`action=${action} abandoned: no vehicle context`);
    return;
  }
  const mac = proximityMac;
  let scanStopped = false;
  try {
    if (scanRunning) {
      scanRunning = false;
      scanStopped = true;
      await Promise.resolve().then(() => bridge.stopProximityScan('action starting')).catch(() => {});
    }
    // 停扫描期间切了车：这条动作属于旧车，立即中止（不能把 A 车的解/闭锁发到 B 车）。
    if (scanStopped && stale()) {
      if (proximityRun === run) proximityBusy = false;
      void bridge.logProximity(`action=${action} abandoned: vehicle switched`);
      return;
    }
    // 首次/每次重试真正下发前统一完整安全复核（锁态/主驾/P 档/行驶/抑制/手控时序/标定/归属）。
    const attemptBlocker = await proximitySafetyBlocker(activeCtx);
    if (attemptBlocker !== null) {
      logAutoActionCancelled(action, attemptBlocker, `attempt ${attempt} cancelled`);
      if (proximityRun === run) proximityBusy = false;
      if (
        attemptBlocker !== 'stale_or_disabled'
        && !(action === 'unlock' && attemptBlocker === 'already_unlocked')
        && !(action === 'lock' && attemptBlocker === 'already_locked')
        && !stale()
        && proximityRun === run
      ) {
        proximityTracker.markActionFailed(action);
      }
      return;
    }
    let failed = false;
  let lastError: unknown = null;
  let cancelledReason: string | null = null;
  let safetyAbort: string | null = null;
  // executeV2 在取材/握手/命令写帧前多次调用；transport.write 的最后一次求值即最终写前同步拦截。
  const shouldAbort = (): boolean => {
    const blocker = proximitySafetySyncBlocker(activeCtx);
    if (blocker) {
      safetyAbort = blocker;
      return true;
    }
    return false;
  };
  try {
    await executeV2({ ...context, commandCode: action === 'unlock' ? 1 : 2, shouldAbort });
    // 认证与下发可能跨数秒：切车后这条指令已发到旧车，结果只能丢弃。
    if (stale()) {
      void bridge.logProximity(`action=${action} result dropped: vehicle switched`);
      return;
    }
    void bridge.logProximity(`action=${action} ok${attempt > 1 ? ` (retry ${attempt - 1})` : ''}`);
    markActionLockSettling(action);
    emitBleAutomationEvent(action === 'unlock' ? 'auto_unlock' : 'auto_lock', {
      ...(mac ? { deviceAddress: mac } : {}),
      vin,
      source: 'proximity',
    });
  } catch (error) {
    if (safetyAbort !== null) {
      cancelledReason = safetyAbort;
    } else if (isProximitySafetyBlocked(error)) {
      cancelledReason = error.reason;
    } else {
      failed = true;
      lastError = error;
      void bridge.logProximity(`action=${action} failed: ${actionErrorCode(error)}`);
    }
  } finally {
    // 恢复判距；重试期间也要恢复，否则下一次靠近就再也不会触发。
    await recoverActionScan(stale, mac);
  }
  if (stale()) return;
  if (cancelledReason !== null) {
    void bridge.logProximity(`action=${action} cancelled before send: ${cancelledReason}`);
    if (proximityRun === run) proximityBusy = false;
    if (
      cancelledReason !== 'stale_or_disabled'
      && !(action === 'unlock' && cancelledReason === 'already_unlocked')
      && !(action === 'lock' && cancelledReason === 'already_locked')
    ) {
      proximityTracker.markActionFailed(action);
    }
    return;
  }
  if (!failed) {
    // 自动锁车成功要告诉用户：这是发生在后台、人已经走开的动作，不给反馈的话
    // 用户无法确认车到底锁没锁（2026-11-15 就是因为没有反馈，只能掏出官方 App 核对）。
    if (action === 'lock') {
      void bridge.notifyEvent('已自动锁车', '离开车辆后已自动上锁').catch(() => {});
    }
    return;
  }
  // 闭锁天然发生在"人已走远、蓝牙已断"的时刻，BLE 这条路在这种场景下基本必失败
  // （2026-11-20 实测：`action=lock failed: BLE link is not connected`）。先走云端兜底——
  // 它不依赖距离，是这种场景下唯一能可靠把车锁上的通道。云端成功就不再空耗 BLE 重试。
  if (shouldRunCloudFallback({ action, cloudAvailable: Boolean(cloudLock), cloudTriedThisRun: cloudLockTriedForRun === run }) && cloudLock) {
    // 云端兜底可能跨十几秒（补连 + 下发 + 等回执）。先确认仍属于本轮，再恢复忙锁：
    // TTL 可能已经过期，只更新时间戳而不恢复 proximityBusy 会让入口提前放行。
    if (stale() || proximityRun !== run || !proximityEnabled) return;
    const preCloudBlocker = await proximitySafetyBlocker(activeCtx);
    if (preCloudBlocker !== null) {
      void bridge.logProximity(`action=lock cancelled before cloud send: ${preCloudBlocker}`);
      if (proximityRun === run) proximityBusy = false;
      if (preCloudBlocker !== 'stale_or_disabled' && preCloudBlocker !== 'already_locked') {
        proximityTracker.markActionFailed('lock');
      }
      return;
    }
    proximityBusy = true;
    proximityBusyAt = Date.now();
    let cloudResult: boolean | null = null;
    let cloudBlocked: string | null = null;
    let cloudError: unknown = null;
    try {
      // 把发起时那一辆车与本次调用的同步守卫一起传进去：云端兜底会跨几秒 await，
      // 注入方必须在真正 send 前调用本次闭包，交叠轮次绝不共享/清空守卫。
      const ok = await cloudLock(vin, () => assertProximitySafeNow(activeCtx));
      cloudResult = ok;
    } catch (error) {
      if (isProximitySafetyBlocked(error)) cloudBlocked = error.reason;
      else cloudError = error;
    }
    if (stale() || proximityRun !== run || !proximityEnabled) {
      if (proximityRun === run) proximityBusy = false;
      return;
    }
    if (cloudBlocked !== null) {
      void bridge.logProximity(`action=lock cancelled before cloud send: ${cloudBlocked}`);
      if (proximityRun === run) proximityBusy = false;
      if (cloudBlocked !== 'stale_or_disabled' && cloudBlocked !== 'already_locked') {
        proximityTracker.markActionFailed('lock');
      }
      return;
    }
    if (cloudError !== null) {
      void bridge.logProximity(`action=lock cloud fallback error: ${actionErrorCode(cloudError)}`);
    }
    const ok = cloudResult === true;
    if (ok) {
      void bridge.logProximity('action=lock ok (cloud fallback)');
      void bridge.notifyEvent('已自动锁车', '离开车辆后已通过云端上锁').catch(() => {});
      // 同上：云端锁成功也要立刻清缓存并进入沉降窗，否则会连续重复下发。
      markActionLockSettling('lock');
      emitBleAutomationEvent('auto_lock', { ...(mac ? { deviceAddress: mac } : {}), vin, source: 'proximity' });
      // 云端兜底成功也是操作成功：executeV2 失败时留下的 operationError 不清，
      // uiState() 会恒返回 phase:'error'，走远后蓝牙状态一直显示「异常」。
      operationError = undefined;
      publishState();
      return;
    }
    void bridge.logProximity('action=lock cloud fallback failed');
  }
  // 闭锁重试前若人又回到附近，放弃：不能把人锁在车边。
  // 不再把"车解锁"当成"人回到车边"：车锁着也可能是人站在车旁正准备解锁，
  // 车开着也可能是人已走远但车没锁。那不是一个可用的"人在附近"判据。
  // 这里只按重试次数退避，不再因状态提前放弃。
  const decision = decideRetry({ action, failed, attempt });
  if (!decision.retry) {
    void bridge.logProximity(
      `action=${action} give up after ${attempt} attempt(s): ${decision.abandonReason ?? 'unknown'}`,
    );
    // 判距器在 push() 时已经翻转了 unlocked；动作最终失败必须回滚，否则后台 MQTT 车锁
    // 缓存过期后 calibrate 拿不到真值纠正，后续再靠近/再走远都不再触发（P0-3）。
    // 但只有「仍属于本轮的当前链」且非永久前置错误才回滚：永久错误保留原状态防止
    // 立刻重试，旧 run 成功后也不能被迟到失败反向翻转。
    if (!stale() && proximityRun === run && !isPermanentProximityFailure(lastError)) {
      proximityTracker.markActionFailed(action);
    }
    return;
  }
  void bridge.logProximity(`action=${action} retry #${attempt} in ${decision.delayMs} ms`);
  // 等待也必须原生计时：后台 JS setTimeout 不触发，重试链会永久挂起、busy 锁不释放。
  // 等待期间忙锁保持 true（挡住别的触发），但 TTL 要续上——整条重试链可达 35 s+。
  // 先确认仍属于本轮；TTL 过期时还要把 proximityBusy 重新置 true，不能只更新时间戳。
  if (stale() || proximityRun !== run) return;
  proximityBusy = true;
  proximityBusyAt = Date.now();
  await waitForProximityRetry(decision.delayMs);
  // 重试归属判据只能按轮次：等待后 proximityBusy 必然仍为 true（本链自己持有），
  // 用 proximityBusyActive() 会把本轮自己的重试挡死（原实现的死代码）。
  if (!shouldRetryRun({ run, activeRun: proximityRun, stale: stale(), enabled: proximityEnabled })) return;
  // 每轮重试都必须重新完整复核安全前置（锁态/主驾/P 档/静止/抑制/手动冲突/标定），
  // 不能只凭首次触发时的快照盲重发：期间车已被手动解锁或用户已接管时必须放弃。
  const retryBlocker = await proximitySafetyBlocker(activeCtx);
  if (retryBlocker !== null) {
    void bridge.logProximity(`action=${action} retry #${attempt} cancelled: ${retryBlocker}`);
    if (proximityRun === run) proximityBusy = false;
    if (
      retryBlocker !== 'stale_or_disabled'
      && !(action === 'unlock' && retryBlocker === 'already_unlocked')
      && !(action === 'lock' && retryBlocker === 'already_locked')
      && !stale()
      && proximityRun === run
      && !isPermanentProximityFailure(lastError)
    ) {
      proximityTracker.markActionFailed(action);
    }
    return;
  }
  proximityBusy = true;
  proximityBusyAt = Date.now();
    try {
      await runProximityActionWithRetry(action, attempt + 1, run, activeCtx);
    } finally {
      if (proximityRun === run) proximityBusy = false;
    }
  } finally {
    if (scanStopped) await recoverActionScan(stale, mac);
  }
}

async function runProximityAction(action: ProximityAction, triggerRssi: number | null = null): Promise<void> {
  if (rangingCollectorOnly) return;
  if (calibrating) return;
  if (proximityBusyActive()) return;
  const vin = proximityVin;
  if (!vin) return;
  const context = contexts.get(activeAccount(), vin);
  if (!context) return;
  const vehicleGen = vehicleGeneration;
  const accountGen = accountGeneration;
  /** 抑制检查与停扫描都可能跨几百毫秒：链是否还属于这辆车必须每次重算。 */
  const stale = (): boolean => vehicleChainStale(vehicleGen, accountGen) || proximityVin !== vin;
  proximityBusy = true;
  proximityBusyAt = Date.now();
  const run = ++proximityRun;
  // 动作启动即固化时间戳/手控序号：仅取消「本动作启动之后」的新增手控意图。
  const autoCtx = createAutoActionContext(action, vin, vehicleGen, accountGen, run);
  // release 包下 JS 的 console.warn 不进 logcat，触发链只能靠原生打点观察。
  void bridge.logProximity(`action=${action} start`);
  const mac = proximityMac;
  // 首次动作同样走完整安全复核（抑制/标定/锁态/车况/手控/归属），不再只查抑制与行驶。
  const initialBlocker = await proximitySafetyBlocker(autoCtx);
  // 等 WiFi / 定位那几秒里切了车：这条动作属于旧车，忙锁也要自己复位。
  if (stale() || initialBlocker === 'stale_or_disabled') {
    if (proximityRun === run) proximityBusy = false;
    void bridge.logProximity(`action=${action} abandoned: vehicle switched`);
    return;
  }
  if (initialBlocker !== null) {
    logAutoActionCancelled(action, initialBlocker, 'cancelled');
    if (proximityRun === run) proximityBusy = false;
    return;
  }
  // 附加 B：极弱信号下蓝牙大概率写失败/超时，优先走云端锁车，省掉 ~1.7 s 蓝牙白等。
  // 云端失败（无网/地库）不直接放弃，往下继续走蓝牙兜底；本轮已试过云端就记下
  // `cloudLockTriedForRun`，避免 BLE 失败后的兜底再重复发一次云端（不重复/乱序）。
  if (action === 'lock' && cloudLock && shouldPreferCloudLock({ action, rssi: triggerRssi })) {
    cloudLockTriedForRun = run;
    void bridge.logProximity(`action=lock very weak (rssi=${triggerRssi}) -> cloud first`);
    // 云端可能跨 >PROXIMITY_BUSY_TTL_MS(30s)：进入前先续期忙锁，避免 TTL 过期把
    // 本轮的忙锁复位、放行并发重复动作。
    proximityBusy = true;
    proximityBusyAt = Date.now();
    let cloudOk = false;
    let cloudBlocked: string | null = null;
    let cloudError: unknown = null;
    const preCloudBlocker = await proximitySafetyBlocker(autoCtx);
    if (preCloudBlocker !== null) {
      void bridge.logProximity(`action=lock cancelled before cloud send: ${preCloudBlocker}`);
      if (proximityRun === run) proximityBusy = false;
      return;
    }
    try {
      cloudOk = await cloudLock(vin, () => assertProximitySafeNow(autoCtx));
    } catch (error) {
      if (isProximitySafetyBlocked(error)) cloudBlocked = error.reason;
      else cloudError = error;
    }
    // 归属/启用态检查（成功分支与转 BLE 前都必过）：切车/切号/关开关或已起新一轮 →
    // 放弃，不并发、不乱序、关开关后不再强发。归属自己时才释放忙锁。
    if (stale() || proximityRun !== run || !proximityEnabled) {
      if (proximityRun === run) proximityBusy = false;
      void bridge.logProximity('action=lock cloud first abandoned: stale/superseded/disabled');
      return;
    }
    if (cloudBlocked !== null) {
      void bridge.logProximity(`action=lock cancelled before cloud send: ${cloudBlocked}`);
      if (proximityRun === run) proximityBusy = false;
      return;
    }
    if (cloudError !== null) {
      void bridge.logProximity(`action=lock cloud first error: ${actionErrorCode(cloudError)} -> ble fallback`);
      cloudOk = false;
    }
    if (cloudOk) {
      void bridge.logProximity('action=lock ok (cloud first)');
      void bridge.notifyEvent('已自动锁车', '离开车辆后已通过云端上锁').catch(() => {});
      markActionLockSettling('lock');
      emitBleAutomationEvent('auto_lock', {
        ...(proximityMac ? { deviceAddress: proximityMac } : {}),
        vin,
        source: 'proximity',
      });
      operationError = undefined;
      publishState();
      if (proximityRun === run) proximityBusy = false;
      return;
    }
    // 失败转 BLE 兜底：云端耗时可能已把忙锁 TTL 拖过期，转 BLE 前重新续上忙锁。
    proximityBusy = true;
    proximityBusyAt = Date.now();
    void bridge.logProximity('action=lock cloud first failed -> ble fallback');
  }
  // 建连前必须停扫描：实测扫描在跑时 GATT 建连直接吃 `133`
  // (GATT_CONN_FAIL_ESTABLISH)，重试也落在同一窗口里失败。两者共用同一个控制器。
  let scanStopped = false;
  try {
    if (scanRunning) {
      scanRunning = false;
      scanStopped = true;
      await Promise.resolve().then(() => bridge.stopProximityScan('action starting')).catch(() => {});
      // 停扫描那一下也可能碰上切车：此处再拦一道，不把旧车的动作发出去。
      if (stale()) {
        if (proximityRun === run) proximityBusy = false;
        void bridge.logProximity(`action=${action} abandoned: vehicle switched`);
        return;
      }
    }
    await runProximityActionWithRetry(action, 1, run, autoCtx);
  } finally {
    if (scanStopped) await recoverActionScan(stale, mac);
    if (proximityRun === run) proximityBusy = false;
  }
}

const SCAN_HIT_SUMMARY_ROUNDS = 20;
let scanHitWindow = {
  rounds: 0,
  targetHits: 0,
  allHits: 0,
  rssiMin: null as number | null,
  rssiMax: null as number | null,
};

function resetScanHitWindow(): void {
  scanHitWindow = { rounds: 0, targetHits: 0, allHits: 0, rssiMin: null, rssiMax: null };
}

/** 低频扫描命中汇总：只记轮数/命中数/RSSI 区间，绝不写设备地址或 MAC。 */
function recordScanHitSummary(rssi: number | null, rawHits: number | undefined): void {
  const w = scanHitWindow;
  w.rounds += 1;
  w.allHits += typeof rawHits === 'number' && Number.isFinite(rawHits) && rawHits > 0
    ? Math.trunc(rawHits) : 0;
  if (typeof rssi === 'number') {
    w.targetHits += 1;
    w.rssiMin = w.rssiMin === null ? rssi : Math.min(w.rssiMin, rssi);
    w.rssiMax = w.rssiMax === null ? rssi : Math.max(w.rssiMax, rssi);
  }
  if (w.rounds < SCAN_HIT_SUMMARY_ROUNDS) return;
  if (w.targetHits > 0 || w.allHits > 0) {
    void bridge.logProximity(
      `scan hits summary: win=${w.rounds} target=${w.targetHits} all=${w.allHits} ` +
      `rssi=${w.rssiMin === null ? '?' : w.rssiMin}..${w.rssiMax === null ? '?' : w.rssiMax}`,
    );
  }
  resetScanHitWindow();
}

const proximityEmitter = new NativeEventEmitter(NativeModules.XpengBle);
proximityEmitter.addListener('xpeng-ble-proximity-rssi', (value) => {
  const event = value as unknown as { mac: string; rssi: number | null; round: number; hits?: number };
  // 标定期间不做判距（采样走连接态，见 startCalibration）。
  if (calibrating) return;
  if (!scanFeatureActive() || !proximityMac) return;
  if (event.mac.toUpperCase() !== proximityMac) return;
  recordScanHitSummary(event.rssi, event.hits);
  if (rangingCollectorOnly) {
    recordRangingRound(event.rssi);
    return;
  }
  // 扫到车了（任何强度）：从扫描态转连接态。
  //
  // 为什么"有信号就切"而不是设一个可疑门槛：连接态 RSSI 每 1.5 s 刷新、零丢失
  // （2026-11-19 实测，走动 32 dB 全程跟随），所以切过去信息只会更准、不会更差；
  // 而门槛本身需要额外标定、还会让"该精测时没切"。这是自用项目，接受在
  // 有信号/无信号交界处反复建连——建链 1.2~1.7 s，且 ble-link 自带退避，
  // 不会疯狂重试。真正的耗电大头（人在家里且车停得近）已由抑制检查挡住。
  if (
    typeof event.rssi === 'number'
    && !link.connected
    && !link.holding
    && !link.authenticating
    && !proximityBusyActive()
  ) {
    void enterLinkMode();
    return;
  }
  // 动作/重试在途：不喂样本（与连接态 feed 的 busy 守卫对齐）。否则旧快照
  // lock=1/seat=1 会在 tracker 已翻「已锁」时被写进 trustedSafetyState，吞掉失败回滚。
  if (proximityBusyActive()) return;
  feedProximity(event.rssi, event.hits);
});

/** 上一次建连失败的时刻；用于 5 秒退避，避免"扫到就建连"反复撞墙。 */
let lastLinkFailureAt: number | null = null;

/** 本次断开是否已处理；连上时复位。退避期会持续上报非连接态，只该处理一次。 */
let disconnectHandled = false;

/**
 * 详细日志开关。
 *
 * 关着时只记关键事件（触发、建连、抑制、失败）；打开后把每轮 RSSI、状态切换、
 * 建连耗时都写进日志文件。不分开的话每轮 1.5 s 一条明细几分钟就把 8 MB 滚满，
 * 真正要查的那几行会被冲掉。
 */
let verboseLog = false;

/**
 * 扫描态 → 连接态：停扫描、建常驻连接，之后改读连接态 RSSI 判距。
 *
 * 必须先停扫描再建连：两者共用同一个控制器，扫描在跑时建连直接吃 `133`
 * （GATT_CONN_FAIL_ESTABLISH）。
 */
async function enterLinkMode(): Promise<void> {
  if (rangingCollectorOnly) return;
  const mac = proximityMac;
  if (!mac || link.connected) return;
  if (link.authenticating) {
    void bridge.logProximity(`link trigger ignored: authenticating gen=${link.generation}`);
    return;
  }
  if (link.holding) return;
  // 建连失败后 5 秒内不再尝试：扫描马上又会扫到车，否则会变成
  // "扫描→建连失败→退回扫描→再建连失败"的快速循环（车端连接槽被占用时尤其糟）。
  if (decideLinkAttempt({ lastFailureAtMs: lastLinkFailureAt, nowMs: Date.now() }) === 'wait') {
    return;
  }
  void bridge.logProximity('switch scan -> link (target seen)');
  const linkStartAt = Date.now();
  const vehicleGen = vehicleGeneration;
  const accountGen = accountGeneration;
  if (scanRunning) {
    scanRunning = false;
    await bridge.stopProximityScan('switching to link mode').catch(() => {});
    // 停扫描期间切了车：绝不能再替旧车建链（否则旧车 GATT 会抢在新车之前建连）。
    if (scanChainStale(vehicleGen, accountGen, mac)) return;
  }
  // holdLink 内部会拉起前台保活服务并建链；失败时保持扫描态，不阻塞功能。
  await holdLink(mac).catch(() => {});
  // holdLink 已自废旧车链路；这里拦住后面的两步：不能给旧车开连接态探针，
  // 也不能用旧车的 MAC 重启扫描。
  if (scanChainStale(vehicleGen, accountGen, mac)) return;
  if (!link.connected) {
    lastLinkFailureAt = Date.now();
    // hold 失败后 BleLink 已进入退避重连。必须显式 release：onStateChange 受
    // disconnectHandled 保护，可能把本次失败当成"上次断链已处理"而跳过释放。
    // 释放会清掉 held、退避定时器与重鉴权，避免与扫描争同一个控制器。
    linkFeedMac = null;
    await bridge.stopLinkRssiProbe().catch(() => {});
    await link.release().catch(() => {});
    void bridge.logProximity('link mode failed, released held link, staying on scan (backoff 5s)');
    if (proximityEnabled && !scanRunning) {
      if (scanChainStale(vehicleGen, accountGen, mac)) return;
      await resumeScanIfNeeded('link mode failed').catch(() => {});
    }
    return;
  }
  // 连上了就清掉失败时刻，下次正常切换不受影响。
  lastLinkFailureAt = null;
  // 建连耗时是排查"解锁慢"的关键：它直接加在响应时间上。
  void bridge.logProximity(`link mode ready in ${Date.now() - linkStartAt} ms`);
  await startLinkRssiFeed(mac);
  // 链路在启动探针期间被切走：startLinkRssiFeed 内部会自废探针，这里再把这条
  // 仍属于旧车的常驻连接放掉，不让旧车 GATT 活到新车。
  if (scanChainStale(vehicleGen, accountGen, mac)) await releaseHoldIfOwner(mac);
}

/** 判距器喂样本（扫描态与连接态共用同一条判定路径）。 */
/**
 * 标定进行中的标记。
 *
 * 标定期间读数只进标定样本，**不参与判距**：否则用户站在"希望解锁的位置"静置
 * 十几秒，会先触发一次自动解锁，把标定过程变成一次真实车控动作。
 */
let calibrating = false;
/**
 * 标定轮次编号：只有「自己开的那一轮」才能关掉 `calibrating`。
 *
 * 切车会把 `calibrating` 置 false，用户完全可能立刻在新车上再开一轮；旧车那一条
 * 异步链醒来后无条件 `calibrating = false` 会把新车的标定标记抹掉（判距于是会在标定
 * 窗口里插一脚）。用递增编号占位，旧链只能改自己的那一轮。
 */
let calibrationRun = 0;

/**
 * 车辆状态快过期时补拉一次。
 *
 * 门控的保质期是拿"最后一次收到状态"的时刻算的，而车停稳后不再推送，
 * 所以不主动续期就必然过期（见 refreshVehicleState 注入处的注释）。
 */
async function refreshVehicleStateIfStale(): Promise<void> {
  if (!refreshVehicleState) return;
  if (!proximityEnabled) return;
  const now = Date.now();
  if (!shouldRefreshVehicleState({
    nowMs: now,
    refreshedAtMs: vehicleStateRefreshedAt,
    refreshIntervalMs: VEHICLE_STATE_REFRESH_MS,
    notBeforeMs: vehicleStateRefreshNotBefore,
  })) return;
  // 静默期到点后的这一次续期已完成，之后回到正常 30 s 周期。
  vehicleStateRefreshNotBefore = 0;
  // 先记时刻再拉：读状态本身要 3–12 s，期间每 1.5 s 一轮判距都会经过这里，
  // 不先标记就会并发发出好几次同样的查询。
  vehicleStateRefreshedAt = now;
  try {
    await refreshVehicleState();
  } catch (error) {
    void bridge.logProximity(
      `vehicle state refresh failed: ${actionErrorCode(error)}`,
    );
  }
}

function feedProximity(rssi: number | null, scanHits?: number): void {
  if (typeof rssi === 'number' && Number.isFinite(rssi)) lastRssi = rssi;
  if (calibrating) return;
  // 每轮判距前检查状态新鲜度，快过期就补一次真实状态。
  //
  // 放在这里而不是定时器里：判距本身就是 1.5 s 一跳的心跳，而且只有判距在跑时
  // 才需要这份状态。独立定时器会在人不在车旁时也持续唤醒网络，纯属浪费。
  void refreshVehicleStateIfStale();
  // 每轮先用车辆真实锁状态校准「是否解锁」，再判距。
  // 这样解闭锁失败后状态不会卡死：动作失败时车锁没变，下一轮校准会把状态拉回真值，
  // 于是还能重新触发（2026-11-12 真车实测过闭锁失败后"只解锁、从不闭锁"）。
  // 过期的车锁状态不能拿来校准：它与门控的过期语义必须对称。
  //
  // 门控（车速 30 s / 座椅 60 s）过期即放行，而这里原先**永不过期**：
  // 解锁成功后车端会推 driver_door_lock_st=0，但后台收不到、我们又没主动读，
  // 缓存就一直停在"已锁"，于是每轮 calibrate 把判距器压回未解锁 → 4.5 s 后再发一次
  // unlock。2026-11-24 实测 22 秒内连解 4 次，直到用户切回前台刷新状态才停；
  // 同一天离车后连续 7 次云端闭锁也是同一机制（缓存停在"未锁"）。
  // 现在周期刷新是主手段，这里过期只是刷新失败时的兜底：宁可回到"不知道"、
  // 让判距器维持原值，也不能用一份过期状态反复推翻刚做成功的动作。
  // 判距层（方案 1a）：先把本轮最新的车锁/座椅帧（可能被查询前旧快照污染）过一遍
  // 可信归约，再用**可信值**校准判距器。旧快照的「lock=1 且主驾从 0 倒退回 1」在
  // 离开累积阶段被判为陈旧、维持上一条可信值，不把判距器压回已锁、不清空 farTimes。
  //
  // 源头层（car.ts/acceptPush）已尽量不把旧快照送进来；这是第二道防线，也负责回放
  // 单测：即使 raw 帧带着旧快照进来，判距层仍能稳住。
  const reduced = reduceSafetyState(
    trustedSafetyState,
    {
      locked: vehicleLocked ? vehicleLocked.locked : null,
      seated: vehicleSeated ? vehicleSeated.seated : null,
      lockedAt: vehicleLocked ? vehicleLocked.at : undefined,
    },
    { trackerUnlocked: proximityTracker.isUnlocked, rssi, now: Date.now(), inCarRssi: IN_CAR_LOCKED_RSSI },
  );
  if (reduced.stale) {
    void bridge.logProximity(
      `stale door/seat frame ignored: lock=1 seat=1 regression while departing (rssi=${rssi ?? '?'})`,
    );
  }
  trustedSafetyState = reduced.state;
  const trustedLockedAt = trustedSafetyState.locked === null
    ? null
    : { locked: trustedSafetyState.locked, at: trustedSafetyState.lockedAt };
  const { locked: effectiveLocked, settled } = resolveCalibrationLock({
    vehicleLocked: trustedLockedAt,
    lastAction: lastActionLock,
    nowMs: Date.now(),
    lockTtlMs: LOCK_STATE_TTL_MS,
  });
  if (settled) lastActionLock = null;
  proximityTracker.calibrate(effectiveLocked);
  inCarLockState = stepInCarLockState(inCarLockState, { effectiveLocked, rssi });
  // 每轮明细只在开关打开时记：这是排查"为什么没触发/为什么触发了"唯一的一手数据。
  //
  // 紧凑单行（约 40 字节）：开关打开时它就是日志的全部内容，一天 57600 轮，
  // 每多一个字节一天就多 56 KB。字段用单字母 + 冒号，? 表示不知道。
  //   s=信号  u=判距器是否已解锁  m=当前态(1 连接/0 扫描)  l=车锁  v=车速在动
  if (shouldLogSample({ verbose: verboseLog })) {
    // h=本轮窗口收到的原始广播条数（仅扫描态有；连接态传 undefined 记 ?）：
    //   h=0 且 s=? -> 系统整轮没把广播递给我们（息屏挂起扫描就是这种形态）；
    //   h>=1 但 s=? -> 递送了，只是不是这台车。
    // 屏幕亮/灭由原生单独记一行 `screen ON/OFF`，拿它与 h=0 的时段对照即可定位挂起。
    void bridge.logProximity(
      `s=${rssi ?? '?'} u=${proximityTracker.isUnlocked ? 1 : 0} m=${link.connected ? 1 : 0} ` +
      `l=${vehicleLocked ? (vehicleLocked.locked ? 1 : 0) : '?'} ` +
      `v=${vehicleMoving ? (vehicleMoving.moving ? 1 : 0) : '?'} ` +
      `h=${typeof scanHits === 'number' ? scanHits : '?'}`,
    );
  }
  const action = proximityTracker.push(Date.now(), rssi);
  if (action) {
    if (!shouldDispatchProximityAction({ collectorOnly: rangingCollectorOnly })) return;
    // 车内强信号兜底（第二道）：座椅值不可信，或人在车内期间车由开变锁时启用。
    //
    // 根治等红灯误解锁的是 driver_seat_state（decideUnlockGate），但它有三个失效口：
    // ① 60 s 保质期 + MQTT 断开时续期拉不到真值（2026-11-29 12:06:53）；
    // ② 推送抖动：同一次刷新先推 1 再推 0（2026-11-30 22:08:33）；
    // ③ 长持续旧快照：人刚解锁上车后，车端连续 12.2 s 推 driver_seat=0 lock=1，
    //    撑破 10 s 翻转窗（2026-12-03 22:45:43）。
    //
    // 用两条条件共同兜底：① `inCarLockState.lockedWhileInCar`（在车内极近信号下看到
    // 车由开变锁，在离车或重新解锁前绝不自动解锁）；② `!seatTrusted`（座椅未知/过期/刚翻转）。
    // 正常从车外走近时，车本就是锁着的且信号从车外升上来，两条都不会误拦。
    const seatNow = Date.now();
    const seatTrusted = seatStateTrusted({
      known: vehicleSeated !== null,
      ageMs: vehicleSeated === null ? null : seatNow - vehicleSeated.at,
      flipAgeMs: vehicleSeatFlippedAt === null ? null : seatNow - vehicleSeatFlippedAt,
    });
    if (
      action === 'unlock' &&
      (inCarLockState.lockedWhileInCar || !seatTrusted) &&
      isInCarLockedConfirmation({ locked: effectiveLocked, rssi })
    ) {
      proximityTracker.dismissApproach();
      const why = inCarLockState.lockedWhileInCar ? 'locked while in car'
        : vehicleSeated === null ? 'seat unknown'
          : seatNow - vehicleSeated.at > SEAT_STATE_TTL_MS ? 'seat stale'
            : 'seat just flipped';
      lastSuppressionReason = 'in_car_locked';
      void bridge.logProximity(`unlock suppressed: in-car locked (${why}) rssi=${rssi}`);
    } else {
      logProximityTrigger(action, rssi);
      emitBleAutomationEvent(action === 'unlock' ? 'near' : 'leave', {
        ...(proximityMac ? { deviceAddress: proximityMac } : {}),
        vin: proximityVin,
        source: 'proximity',
      });
      void runProximityAction(action, typeof rssi === 'number' ? rssi : null);
    }
  }
}

// 连接态 RSSI：与扫描态走同一条判距路径，只是样本来源不同。
proximityEmitter.addListener('xpeng-ble-link-rssi', (value) => {
  const event = value as unknown as { rssi: number | null; mac?: string; generation?: number };
  if (!proximityEnabled || !proximityMac) return;
  if (typeof event.mac === 'string' && event.mac.toUpperCase() !== proximityMac.toUpperCase()) return;
  if (typeof event.generation === 'number' && event.generation !== link.generation) return;
  if (rangingCollectorOnly) return;
  if (calibrating) return;
  // 用带超时的判断：忙锁若漏复位，这里会永久丢样本、判距静默停摆。
  if (proximityBusyActive()) return;
  // 只在连接态下采纳：链路已断时这条流可能还有残留回调。
  if (!link.connected) return;
  feedProximity(typeof event.rssi === 'number' ? event.rssi : null);
});

/**
 * 探针当前为哪台车在跑；null 表示没在跑。
 *
 * 用来让「启动连接态探针」这件事幂等：建连有多个入口（扫描切连接、前台 holdLink、
 * 手动车控、退避重连），它们可能在极短时间内先后都调到这里。重复 start 会把探针
 * 重启一次、日志刷两条，而这些路径不需要各自维护自己的生命周期。
 */
let linkFeedMac: string | null = null;

/**
 * 任一路径建连成功后的统一收敛：停扫描、启动连接态探针。
 *
 * 为什么必须收在一处：车端在已有 GATT 连接时**停止广播**（2026-11-12 实测），
 * 所以「连着却还在扫描」拿到的全是 null；而扫描回调又因 `link.connected` 为真
 * 不会再去走 enterLinkMode。两者叠加就是判距彻底失明——2026-11-24 实测：
 * BleLink 的退避重连抢在扫描回调之前建连，之后用户站在车旁 23 秒，
 * 判距器收到 0 个有效 RSSI，最终只能手动解锁。
 */
async function onLinkEstablished(mac: string): Promise<void> {
  if (rangingCollectorOnly) return;
  const target = (mac ?? '').toUpperCase();
  if (!proximityEnabled || !proximityMac) return;
  // 建链事件可能是旧车迟到的回调（退避重连、手动车控建链跨切车）。当前活跃目标是
  // proximityMac（判距扫描目标）或 holdTarget（刚备好的待持链路）：两者都不匹配时
  // 这条链属于旧车，直接忽略，否则会把新车的扫描/探针指向旧车。
  const activeTargets = new Set<string>([proximityMac.toUpperCase()]);
  if (holdTarget) activeTargets.add(holdTarget.mac.toUpperCase());
  if (!activeTargets.has(target)) {
    void bridge.logProximity(`link established for ${redactor.hash(target)} ignored: not current target`);
    return;
  }
  // 标定期间探针归标定独占（间隔 500 ms 且样本直接进标定器），不能在这里重启它。
  if (calibrating) return;
  const vehicleGen = vehicleGeneration;
  const accountGen = accountGeneration;
  if (scanRunning) {
    scanRunning = false;
    await bridge.stopProximityScan('link established').catch(() => {});
    // 停扫描期间切了车：这条链属于旧车，不能把探针指向它。
    if (scanChainStale(vehicleGen, accountGen, target)) return;
    void bridge.logProximity('scan stopped: link established');
  }
  if (linkFeedMac === target) return;
  linkFeedMac = target;
  // MAC 不进明文日志：同一个会话里它与诊断行里的车一一对应，但不可反查。
  void bridge.logProximity(`starting link rssi feed for ${redactor.hash(target)}`);
  await startLinkRssiFeed(target).catch(() => {});
}

/**
 * 进入连接态后必须启动 RSSI 读取探针。
 *
 * 连接态没有"广播包"这个被动来源，读数只能主动 `readRemoteRssi` 去要。
 * 不启动探针就永远没有连接态读数，判距会停在切换前那一刻。
 */
async function startLinkRssiFeed(mac: string): Promise<void> {
  if (rangingCollectorOnly) return;
  const upper = mac.toUpperCase();
  const vehicleGen = vehicleGeneration;
  const accountGen = accountGeneration;
  linkFeedMac = upper;
  // 已进入连接态：扫描失败的恢复不再有意义，清掉待恢复标记，避免抑制复查
  // 一直走 recoverScanIfNeeded 的 link.connected 早退而跳过断链复查。
  scanRecoverPending = false;
  // 连接态同样受抑制约束：后台扫描切入连接后必须重启 20 s 复查定时器，
  // 否则驶入家/地点抑制区会一直保持连接（2026-12-06 21:55 实测 38.6 分钟）。
  // 原生 scheduleSuppressionTimer 会先移除旧定时器，重复调用不会叠加或泄漏。
  if (proximityEnabled) {
    await bridge.scheduleSuppressionTimer(SUPPRESSION_RECHECK_MS).catch(() => {});
  }
  // 排定时器期间切了车：这条探针属于旧车，不能再往新车的链路里塞读数。
  if (scanChainStale(vehicleGen, accountGen, upper)) return;
  // 扫描态几乎每轮都扫不到车，漏扫窗口里塞满 null（实测一天 26687/26813 轮为空）。
  // 切连接态后若沿用，前 10 轮漏扫率 >0.4，解锁会被一直挡着直到窗口被稀释——
  // 2026-11-20 实测：标定 -93 却要等到 -61（走到门口）才解锁，白等约 10 秒。
  // 实测连接态 100/100 轮零漏扫，旧窗口对新环境毫无参考价值，直接清空。
  proximityTracker.resetMisses();
  await bridge.startLinkRssiProbe(upper, 1500).catch((error) => {
    void bridge.logProximity(
      `link rssi probe failed: ${actionErrorCode(error)}`,
    );
  });
  if (!scanChainStale(vehicleGen, accountGen, upper)) return;
  // 探针是在切车之前启的：只有它仍归这条 MAC 时才停，新车可能已换上自己的探针。
  if (linkFeedMac === upper) {
    linkFeedMac = null;
    await bridge.stopLinkRssiProbe().catch(() => {});
  }
}

/** 扫描失败后的自动恢复计时器（原生侧，后台 JS 定时器不可靠）。 */
let scanRecoverPending = false;

proximityEmitter.addListener('xpeng-ble-proximity-failed', (value) => {
  const event = value as unknown as { code: number; stage?: string; message?: string };
  // 原实现只打一行 warn 就结束：扫描死了、`scanRunning` 仍为 true、通知仍写「运行中」，
  // 于是功能静静地再也不工作——用户看到的就是「开着却一直不解锁」。
  // 现在把状态复位并安排恢复；失败原因留痕，事后能判断是权限、控制器还是被抢占。
  // stage=refresh 是「每 30 s 换活跃窗口」那次 stop/start 失败：原实现只写日志，
  // JS 会盲等到下一个 30 s 窗口；现在同走 15 s 短恢复。
  void bridge.logProximity(
    `scan failed: code=${event.code}${event.stage ? ` stage=${event.stage}` : ''}` +
    `${event.message ? ` message=${redactor.text(event.message)}` : ''}`,
  );
  scanRunning = false;
  if (scanRecoverPending) return;
  scanRecoverPending = true;
  // 间隔 15 s：控制器被别的 App 抢占、蓝牙刚开启等瞬态原因需要一点时间才恢复，
  // 立即重试通常还是同一个失败。
  void bridge.scheduleSuppressionTimer(15_000).catch(() => {});
});

/**
 * 扫描恢复：`scanRecoverPending` 为真时由抑制复查的同一个原生心跳驱动。
 *
 * 与抑制复查共用一个定时器是刻意的：两者都只在后台、都只在扫描没跑时才有意义，
 * 两套定时器只会让「现在到底在等什么」变得难以判断。
 */
async function recoverScanIfNeeded(): Promise<void> {
  if (!scanRecoverPending) return;
  // 不再按前后台拦截：两态架构下前台也可能是扫描态（连接态掉线后退回），
  // 拦住会让功能在前台静默失效。
  if (!scanFeatureActive() || scanRunning || link.connected) {
    // 功能关闭、扫描已恢复或已切入连接态时，这次恢复目标已经失效。
    // 不清掉会一直命中本函数，连接态下永远跳过 releaseLinkIfSuppressed()。
    scanRecoverPending = false;
    return;
  }
  scanRecoverPending = false;
  void bridge.logProximity('scan recovering');
  await startScanUnlessSuppressed();
}
/**
 * 抑制复查到点了：重新判一次 WiFi / 坐标。
 *
 * 仍命中就什么都不做（定时器会自己续下一次）；一旦不再命中，说明人已经走出那个
 * 禁区，此时才把蓝牙扫描真正拉起来——这是抑制期间唯一会进入扫描的入口。
 */
proximityEmitter.addListener('xpeng-ble-suppression-due', () => {
  if (!scanFeatureActive() || !proximityMac) {
    scanRecoverPending = false;
    return;
  }
  // 连接态与扫描态都要受抑制约束。已切入连接态时扫描恢复标记已失效，
  // 清掉后按抑制复查决定是否断链；留着会一直短路这条路径。
  if (link.connected) {
    scanRecoverPending = false;
    void releaseLinkIfSuppressed();
    return;
  }
  // 扫描失败后的恢复优先：它要先跑，才能决定要不要重新起扫。
  if (scanRecoverPending) {
    void recoverScanIfNeeded();
    return;
  }
  if (scanRunning) return;
  void startScanUnlessSuppressed();
});

/**
 * 连接态下复查抑制：命中就主动断开，退回扫描态（扫描态自己会再被抑制挡住）。
 *
 * 断开后不立即重连：抑制复查定时器会继续跑，等走出禁区才重新拉起。
 */
async function releaseLinkIfSuppressed(): Promise<void> {
  // 抑制复查可能跨几百毫秒（读 WiFi 名 / 定位）。这期间切了车，就绝不能拿旧车的
  // 判断去放掉新车链路、改保活通知、排抑制定时器。入口锁住代次，每个 await 后复检。
  const vehicleGen = vehicleGeneration;
  const accountGen = accountGeneration;
  const suppressed = await isSuppressed();
  if (vehicleChainStale(vehicleGen, accountGen)) return;
  if (suppressed === 'stale') {
    // 探测期间规则/账号代次变化：不能当作 clear 放行，等待下一次复查重新探测。
    await bridge.scheduleSuppressionTimer(SUPPRESSION_RECHECK_MS).catch(() => {});
    return;
  }
  const suppressedReason = suppressed === 'clear' ? null : suppressed;
  const action = decideLinkUnderSuppression({ suppressed: suppressedReason, connected: link.connected });
  void bridge.logProximity(`link suppression check: ${suppressedReason ?? 'clear'} -> ${action}`);
  if (action !== 'release') return;
  await link.release().catch(() => {});
  if (vehicleChainStale(vehicleGen, accountGen)) return;
  await bridge.startKeepAlive(
    suppressedReason === 'wifi' ? '已连接指定 WiFi，暂不自动解闭锁'
      : suppressedReason === 'place' ? '在指定地点附近，暂不自动解闭锁'
        : '无法获取位置，暂不自动解闭锁',
  ).catch((error) => logKeepAliveFailure('suppression-hold', error));
  if (vehicleChainStale(vehicleGen, accountGen)) return;
  await bridge.scheduleSuppressionTimer(SUPPRESSION_RECHECK_MS).catch(() => {});
}

/**
 * 判距触发点日志。
 *
 * 用户报告"解锁太晚"时，唯一能分辨的是这几件事的先后：扫描何时在跑、何时扫到、
 * 何时判出靠近、何时开始建连。判距器的每次 push 都落一行不划算（1.5 s 一轮刷屏），
 * 所以只在触发时刻记一行，带上当轮 RSSI 与触发前已经历的轮数。
 */
function logProximityTrigger(action: ProximityAction, rssi: number | null): void {
  void bridge.logProximity(`trigger ${action} rssi=${rssi ?? 'none'} foregroundGated=${appForeground}`);
}

/** 手动操作也要落盘：事后才能分辨"人点的"和"自动触发的"。 */
function logUserAction(message: string): void {
  void bridge.logProximity(`user ${message}`);
  const manual = /^command door\.(lock|unlock)\b/i.exec(message);
  if (manual) recordManualControl(manual[1].toLowerCase() === 'unlock' ? 'unlock' : 'lock');
}

const permissionCheckInFlight: { current: Promise<BleConnectPermissions> | null } = { current: null };

function sanitizeMissingPermissions(missing: readonly string[] | undefined): string {
  if (!missing || missing.length === 0) return '-';
  return missing.map((item) => String(item).split('.').pop() || 'unknown').join(',');
}

/**
 * 前台按需校验并申请蓝牙权限（Android 12+ 即 BLUETOOTH_SCAN/CONNECT 由原生 missing 给出）。
 * 后台只查状态、绝不弹窗；同一时刻的多个申请合并成一个，避免循环弹窗。
 */
function ensureBleScanPermission(): Promise<BleConnectPermissions> {
  if (permissionCheckInFlight.current) return permissionCheckInFlight.current;
  const task = ensureBleScanPermissionInner().finally(() => {
    if (permissionCheckInFlight.current === task) permissionCheckInFlight.current = null;
  });
  permissionCheckInFlight.current = task;
  return task;
}

async function ensureBleScanPermissionInner(): Promise<BleConnectPermissions> {
  const empty: BleConnectPermissions = { supported: true, granted: false, bluetoothEnabled: false, missing: [] };
  const initial = await bridge.permissionStatus().catch(() => null);
  if (initial?.granted) return initial;
  if (!appForeground) return initial ?? empty;
  const before = initial ?? empty;
  void bridge.logProximity(`permission request start missing=${sanitizeMissingPermissions(before.missing)}`);
  const after = await bridge.requestPermissions().catch(() => null);
  const status = after ?? (await bridge.permissionStatus().catch(() => null)) ?? empty;
  if (status.granted) {
    void bridge.logProximity('permission granted');
    return status;
  }
  void bridge.logProximity(`permission denied missing=${sanitizeMissingPermissions(status.missing)}`);
  return status;
}

/**
 * 开启自动解闭锁/测距、无持有链路、非标定中且权限已授予时恢复扫描。
 * 只检查权限状态，不主动申请——后台或前台恢复路径都不允许循环弹窗。
 */
async function resumeScanIfNeeded(reason: string): Promise<void> {
  if (!scanFeatureActive() || calibrating || link.connected || link.holding) return;
  if (!proximityMac || scanRunning || scanStarting) return;
  const mac = proximityMac;
  const vehicleGen = vehicleGeneration;
  const accountGen = accountGeneration;
  // 恢复路径永远只 check 不 request：禁止任何恢复路径间接再次弹权限窗。
  const status = await bridge.permissionStatus().catch(() => null);
  if (!status?.granted) {
    void bridge.logProximity(`scan resume skipped: permission not granted (${reason})`);
    return;
  }
  if (scanChainStale(vehicleGen, accountGen, mac)) return;
  if (!scanFeatureActive() || calibrating || link.connected || link.holding || !proximityMac) return;
  if (scanRunning || scanStarting || proximityMac !== mac) return;
  await startScanUnlessSuppressed().catch(() => {});
}

/**
 * 开启/关闭「靠近自动解闭锁」，并把扫描拉起或停掉。
 * 持久化由设置页负责；这里只做运行态。
 */
export type ProximityEnableResult = { ok: boolean; permissionDenied?: boolean; missing?: string[] };
/** 开关调用代次：权限弹窗期间又关掉/重开时，迟到回包不得覆盖最新意图。 */
let proximityEnableSeq = 0;

async function setProximityEnabled(
  enabled: boolean,
  vin?: string,
  options?: { requestPermission?: boolean },
): Promise<ProximityEnableResult | void> {
  // 采集模式与自动解闭锁互斥：采集期间不接管判距开关。
  if (rangingCollectorOnly) return;
  // P0-3：开启必须同时满足「车型开放近场」与「本车蓝牙总开关开着」；关闭无条件放行。
  if (enabled) {
    const typeCode = currentVehicleTypeCode ?? '';
    if (!proximityAutoUnlockSupported(typeCode) || !effectiveBleEnabled({ vehicleTypeCode: typeCode })) return;
  }
  const enableSeq = ++proximityEnableSeq;
  const vehicleGen = vehicleGeneration;
  const accountGen = accountGeneration;
  proximityEnabled = enabled;
  if (!enabled) {
    proximityMac = undefined;
    inCarLockState = INITIAL_IN_CAR_LOCK_STATE;
    // 关掉功能必须结束在途动作链：否则 5/10/20 s 后旧重试会复活，或忙锁顶到 TTL。
    proximityRun += 1;
    proximityBusy = false;
    proximityBusyAt = 0;
    cancelProximityRetryWait();
    // 关闭判距后扫描恢复已无意义；不清掉会让连接态抑制复查永久短路。
    scanRecoverPending = false;
    // 关掉功能后连接态可能还留着；若不取消，原生复查定时器会一直自续。
    await bridge.cancelSuppressionTimer().catch(() => {});
  }
  const target = enabled ? (vin ?? proximityVin ?? holdTarget?.vin) : undefined;
  const mac = target && (holdTarget?.vin === target ? holdTarget.mac : contexts.get(activeAccount(), target)?.mac);
  if (enabled) {
    // 只有用户明确的前台启用动作（requestPermission=true）可以发起权限申请；
    // 切车/恢复等自动路径只 check 不 request，绝不重复弹系统权限窗。
    const permission = options?.requestPermission
      ? await ensureBleScanPermission()
      : (await bridge.permissionStatus().catch(() => null)) ?? {
          supported: true, granted: false, bluetoothEnabled: false, missing: [],
        };
    if (
      enableSeq !== proximityEnableSeq
      || vehicleGeneration !== vehicleGen
      || accountGeneration !== accountGen
    ) return { ok: false };
    if (calibrating) return { ok: false };
    if (!permission.granted) {
      // 拒权可靠回滚：开关/目标/扫描/重试/抑制定时器一并恢复，避免半开静默恢复。
      proximityEnabled = false;
      proximityVin = undefined;
      proximityMac = undefined;
      scanRecoverPending = false;
      proximityRun += 1;
      proximityBusy = false;
      proximityBusyAt = 0;
      cancelProximityRetryWait();
      if (scanRunning) {
        scanRunning = false;
        await bridge.stopProximityScan('proximity permission denied').catch(() => {});
      }
      await bridge.cancelSuppressionTimer().catch(() => {});
      void bridge.logProximity(
        `proximity enable denied: missing=${sanitizeMissingPermissions(permission.missing)}`,
      );
      return { ok: false, permissionDenied: true, missing: permission.missing };
    }
  }
  // 判据只能是「扫描有没有真的在跑」：开关可能先于物料就绪被拨开，也可能来自冷启动
  // 恢复，那些情况下开关已为「开」而扫描没跑，按开关状态早退会让功能静默失效。
  const action = decideScanAction({ enabled, scanRunning, hasTarget: Boolean(mac), foreground: appForeground, linkConnected: link.connected });
  if (action === 'stop') {
    scanRunning = false;
    proximityVin = undefined;
    await bridge.stopProximityScan('proximity disabled').catch(() => {});
    await bridge.cancelSuppressionTimer().catch(() => {});
    return { ok: true };
  }
  if (!target || !mac) return { ok: true };
  proximityVin = target;
  proximityMac = mac.toUpperCase();
  if (appForeground) void maybeRefreshVault('proximity_online').catch(() => {});
  // 已持有链路时 decideScanAction 返回 none（连接与扫描互斥），但此时不是"什么都
  // 不做"——连接态要接着判距，否则刚打开开关而链路恰好已在，判距永远不启动。
  if (link.connected) {
    await startLinkRssiFeed(mac.toUpperCase()).catch(() => {});
    return { ok: true };
  }
  if (action === 'none') return { ok: true };
  await startScanUnlessSuppressed();
  return { ok: true };
}

/**
 * 起扫描；但抑制条件命中时**根本不启动扫描**，只留一个轻量的复查定时器。
 *
 * 抑制看的是连着哪个 WiFi、人在哪个坐标，与蓝牙毫无关系。放在扫描前面判，人待在
 * 禁区的整段时间就一轮蓝牙都不用扫——既不耗电，也不会因为白跑判距而出现「明明在
 * 禁区里却停过一次扫描再恢复」的抖动。条件是会变的（走出 WiFi 覆盖、离开那个地点），
 * 所以留一个原生复查定时器，命中就继续不扫，一旦不命中立刻把扫描拉起来。
 */
/**
 * 起扫前用一次短扫描播种判距器。
 *
 * 扫不到（车不广播、人离得远）时**不播种**：保持默认"不在附近"，这样真正走近时
 * 仍会正常触发解锁。只有确实扫到、且强度足以判断远近时才写入状态。
 */
async function seedProximityState(mac: string, isStale: () => boolean): Promise<void> {
  try {
    const result = await bridge.scanTarget(mac, 1500);
    if (!result.targetSeen || typeof result.rssi !== 'number') return;
    // 1.5 s 播种扫描可能跨切车/切号/改规则：旧链返回不得写入新车状态。
    if (isStale()) return;
    if (Number.isFinite(result.rssi)) lastRssi = result.rssi;
    if (isStale()) return;
    proximityTracker.seed(result.rssi);
    void bridge.logProximity(`seeded rssi=${result.rssi} unlocked=${proximityTracker.isUnlocked}`);
  } catch {
    // 播种失败不影响正常判距，让它照旧从"不在附近"起步。
  }
}

async function startScanUnlessSuppressed(): Promise<void> {
  // 建连失败时 onStateChange 与 enterLinkMode 的失败分支都会要求退回扫描，
  // 两者之间隔着 await isSuppressed()（此时 scanRunning 尚未置位）。没有在途锁
  // 就会并发跑两次：双倍定位检查，scanTarget/startProximityScan 互相打断。
  if (scanStarting) return;
  scanStarting = true;
  const run = ++scanStartRun;
  const vehicleGen = vehicleGeneration;
  const accountGen = accountGeneration;
  const suppressionGen = suppressionGeneration;
  try {
    const mac = proximityMac;
    if (!mac) return;
    // 权限未授予时不进入扫描/恢复循环：原生日志只记脱敏后的权限名。
    const permission = await bridge.permissionStatus().catch(() => null);
    if (scanChainStale(vehicleGen, accountGen, mac)) {
      await rollbackStaleScan(mac);
      return;
    }
    if (!permission?.granted) {
      scanRunning = false;
      void bridge.logProximity(
        `scan start skipped: permission not granted missing=${sanitizeMissingPermissions(permission?.missing)} (${rangingCollectorOnly ? 'ranging' : 'proximity'})`,
      );
      return;
    }
    if (link.holding) {
      scanRunning = false;
      void bridge.logProximity(`scan start skipped: link held gen=${link.generation}`);
      return;
    }
    const suppressed = await isSuppressed();
    // 定位/读 WiFi 名可能要几秒：这期间切到 B 车的话，这一轮属于 A 车的扫描到此结束，
    // 绝不能把 A 车的 MAC 塞给原生扫描器。
    if (scanChainStale(vehicleGen, accountGen, mac)) {
      await rollbackStaleScan(mac);
      return;
    }
    if (suppressed === 'stale') {
      // 规则/权限探测期间代次失效：本轮起扫作废并安排复查，绝不能当 clear 放行。
      scanRunning = false;
      await bridge.scheduleSuppressionTimer(SUPPRESSION_RECHECK_MS).catch(() => {});
      return;
    }
    void bridge.logProximity(`suppression check: ${suppressed}`);
    if (suppressed !== 'clear') {
      scanRunning = false;
      void bridge.logProximity(`scan held by ${suppressed}`);
      // 服务仍要拉起：它是复查定时器与后续扫描的载体，也是用户在通知条上看到
      // 「功能在跑」的依据。停掉的只是耗电的蓝牙扫描。
      await bridge.startKeepAlive(
        suppressed === 'wifi' ? '已连接指定 WiFi，暂不自动解闭锁'
          : suppressed === 'place' ? '在指定地点附近，暂不自动解闭锁'
            : '无法获取位置，暂不自动解闭锁',
      ).catch((error) => logKeepAliveFailure('suppression-hold', error));
      await bridge.scheduleSuppressionTimer(SUPPRESSION_RECHECK_MS).catch(() => {});
      return;
    }
    // 只清「抑制复查」的定时器；扫描失败后的恢复定时器由 scanRecoverPending 驱动，
    // 这里无脑取消会把刚排上的恢复一并抹掉。
    if (!scanRecoverPending) {
      await bridge.cancelSuppressionTimer().catch(() => {});
      if (scanChainStale(vehicleGen, accountGen, mac)) {
        await rollbackStaleScan(mac);
        return;
      }
    }
    scanRunning = true;
    // 扫描必须挂在 connectedDevice 前台服务下：息屏进 Doze 后普通后台进程会被冻结，
    // 服务既抬进程优先级也持唤醒锁。服务只能趁 App 还在前台时拉起。
    await bridge.startKeepAlive(
      rangingCollectorOnly ? '蓝牙测距采集中（不动车）' : '靠近自动解闭锁运行中',
    ).catch((error) => {
      logKeepAliveFailure('proximity-scan', error);
    });
    // 起扫前先看一眼当前信号，用它播种判距器。
    // 不播种的话，判距器从"不在附近"起步，而人可能本来就在车边（手动解锁完退出 App
    // 就是这种情形），第一眼看到 -35 就会当成"刚走近"补发一次解锁。
    // 这里不产生动作，只确立"已经在附近/还不在附近"这个前提。
    if (scanChainStale(vehicleGen, accountGen, mac)) {
      await rollbackStaleScan(mac);
      return;
    }
    await seedProximityState(
      mac,
      () =>
        scanChainStale(vehicleGen, accountGen, mac) ||
        suppressionGen !== suppressionGeneration,
    );
    // 播种要扫 1.5 s：切车/切号/改规则都可能发生在这段里。旧车的 RSSI 已写进判距器，
    // 但扫描绝不能启动；规则代次变化须撤销本轮起扫并安排复查，绝不在新例外地点误起扫。
    if (
      scanChainStale(vehicleGen, accountGen, mac) ||
      suppressionGen !== suppressionGeneration
    ) {
      await rollbackStaleScan(mac);
      await bridge.scheduleSuppressionTimer(SUPPRESSION_RECHECK_MS).catch(() => {});
      return;
    }
    try {
      await bridge.startProximityScan(mac);
      if (scanChainStale(vehicleGen, accountGen, mac)) {
        // 原生扫描已按旧车 MAC 起好：不回滚就是一颗幽灵扫描（新车的扫描目标会被它挡住）。
        await rollbackStaleScan(mac);
        return;
      }
      void bridge.logProximity('scan started');
    } catch (error) {
      // 启动失败跟扫描中途失败是同一类故障，必须走同一条恢复路径：原实现只把
      // scanRunning 置 false 然后放弃，功能从此静默失效。
      scanRunning = false;
      void bridge.logProximity(
        `scan start failed: ${actionErrorCode(error)}`,
      );
      // 失败的同时已经切车：恢复定时器属于旧车，排上去只会给新车徒增一次无谓唤醒。
      if (!scanRecoverPending && !scanChainStale(vehicleGen, accountGen, mac)) {
        scanRecoverPending = true;
        await bridge.scheduleSuppressionTimer(15_000).catch(() => {});
      }
    }
  } finally {
    // 只回收自己那一轮：切车后新车可能已经开了新一轮，旧车的 finally 不能把
    // 新车的 `scanStarting` 抹掉（否则并发再起一轮扫描，互相打断）。
    if (scanStartRun === run) scanStarting = false;
  }
}

/**
 * 前后台切换。
 *
 * 2026-11-19 起不再由前后台决定"连还是扫"：判距改成两态自动切换——
 * 扫描态扫到车就进连接态，链路掉线就退回扫描态（见 enterLinkMode / onStateChange）。
 *
 * 原实现在退到后台时无条件 `release()` 断连，那会直接抵消刚建立的连接态：
 * 人走到车边、刚切成连接态，一锁屏就被断回扫描，连接态白建。现在只在
 * **没有开判距功能**时才维持"前台连、后台断"的旧行为。
 */
async function setForeground(foreground: boolean): Promise<void> {
  appForeground = foreground;
  if (foreground) void maybeRefreshVault('foreground').catch(() => {});
  // 前后台切换横跨多个 await（停扫、排定时器、读抑制、释放链路）。这期间切了车，
  // 旧车的这些操作绝不能落到新车上（尤其是放掉新车链路、改保活通知、排定时器）。
  // 入口锁代次，每个 await 返回后立即复检。
  const vehicleGen = vehicleGeneration;
  const accountGen = accountGeneration;
  if (rangingCollectorOnly) {
    // 采集模式只跑扫描态：前后台切换不建链、不改判距开关，仅确保扫描/抑制复查在跑。
    if (!scanRunning && proximityMac) {
      await resumeScanIfNeeded('ranging collector').catch(() => {});
    }
    return;
  }
  if (foreground) {
    // 开着判距时连接态由自动切换管理，不在这里抢占；关着判距时才沿用
    // "前台持连接"的老语义（车控需要链路）。
    if (proximityEnabled) {
      // 前台仍然不能扫描与连接并存（争控制器），若正在扫描则停掉，
      // 下一轮判断会按需重新进入连接态。
      if (scanRunning) {
        scanRunning = false;
        await bridge.stopProximityScan('app foregrounded').catch(() => {});
        if (vehicleChainStale(vehicleGen, accountGen)) return;
      }
      // 前台同样要跑抑制复查：否则人在家里（标记地点）且车停得近、又开着 App 时，
      // 连接会一直被保持——这正是"家里离车近就持续耗电"的场景。
      await bridge.scheduleSuppressionTimer(SUPPRESSION_RECHECK_MS).catch(() => {});
      if (vehicleChainStale(vehicleGen, accountGen)) return;
      // 命中抑制时不主动建链：进了前台就无脑 holdLink 会把刚被抑制断开的连接
      // 又接回去，形成每 20 秒"断开→重连"的抖动。车控本身会退回云端，不依赖这条链路。
      const suppressedNow = await isSuppressed();
      if (vehicleChainStale(vehicleGen, accountGen)) return;
      if (suppressedNow === 'stale') {
        await bridge.scheduleSuppressionTimer(SUPPRESSION_RECHECK_MS).catch(() => {});
        return;
      }
      if (suppressedNow !== 'clear') {
        void bridge.logProximity(`foreground: suppressed by ${suppressedNow}, not linking`);
        await link.release().catch(() => {});
        if (vehicleChainStale(vehicleGen, accountGen)) return;
        syncKeepAlive();
        return;
      }
      syncKeepAlive();
      // 前台不再无条件重持链路。判距开着时"连还是扫"由两态机决定：没有连接就应
      // 去扫描，扫到车再由 enterLinkMode 切连接态。在这里抢先 holdLink 会：
      // ① 与扫描争控制器（必然吃 133 超时）；② 建连失败后 BleLink 进入退避重连，
      // 而前台又不扫描，两边都推进不了。2026-11-25 实测 13:27 就是这条路把链路
      // 重新 held 住、随后空转 9.5 小时。
      // 只有"本来就没开判距"时才需要前台持连接给车控用（见下方非判距分支）。
      //
      // 这里必须同时排除 link.connected：连接态判距正靠这条链路读数，此时再起扫描
      // 会与连接争同一个控制器（扫码必吃 133），而且车在连接时不广播，扫描每轮只能
      // 得到 s=? 白白污染判距窗口。2026-11-26 20:48:54 实测：切前台时链路已连上，
      // 却因漏判这一点又起了扫描，连接态与扫描态并存整整 35 分钟。
      if (!scanRunning && !link.connected && proximityMac) {
        await resumeScanIfNeeded('foreground').catch(() => {});
      }
      return;
    }
    if (scanRunning) {
      scanRunning = false;
      await bridge.stopProximityScan('app foregrounded').catch(() => {});
      if (vehicleChainStale(vehicleGen, accountGen)) return;
    }
    await bridge.cancelSuppressionTimer().catch(() => {});
    if (vehicleChainStale(vehicleGen, accountGen)) return;
    // P0-1：总开关关闭时切前台绝不能复活常驻连接与保活服务。
    if (currentVehicleTypeCode && !effectiveBleEnabled({ vehicleTypeCode: currentVehicleTypeCode })) return;
    // 新 P1-1：只有已实车验证（verified/DF）才允许前台常驻。理论车型 prepareV2 虽写了
    // holdTarget，但绝不能因切一次前后台就 syncKeepAlive()+holdLink 复活占槽。
    if (bleTier(currentVehicleTypeCode ?? '') !== 'verified') return;
    syncKeepAlive();
    if (holdTarget) {
      await holdLink(holdTarget.mac);
      if (vehicleChainStale(vehicleGen, accountGen)) return;
    }
    return;
  }
  // 退后台：开着判距时保留**已建立**的连接（否则刚建立的连接态会被立刻断掉），
  // 只确保抑制复查定时器在跑——连接态同样要受抑制约束。
  //
  // 但"链路正在退避重连"（held 且未连上）必须放掉：那是 BleLink 内部的无限重试，
  // 后台没人会来连，它只会与扫描争控制器、每 13 s 打一条超时。
  // 2026-11-25 实测：13:27 回前台时 holdLink 重持链路、13:27:37 又退后台，链路始终
  // 没连上，于是空转 9.5 小时（2537 次 `BLE operation timeout`），直到 22:43 扫描
  // 抢到连接才结束。已有连接的路径不受影响。
  if (proximityEnabled) {
    await bridge.scheduleSuppressionTimer(SUPPRESSION_RECHECK_MS).catch(() => {});
    if (vehicleChainStale(vehicleGen, accountGen)) return;
    if (!link.connected) {
      // 后台只该扫描。释放会把 held 清掉、停掉内部重试定时器。
      await link.release().catch(() => {});
      if (vehicleChainStale(vehicleGen, accountGen)) return;
      linkFeedMac = null;
      await bridge.stopLinkRssiProbe().catch(() => {});
      if (vehicleChainStale(vehicleGen, accountGen)) return;
      if (!scanRunning) await resumeScanIfNeeded('background').catch(() => {});
    }
    return;
  }
  await link.release().catch(() => {});
  if (vehicleChainStale(vehicleGen, accountGen)) return;
  // 后台/恢复路径到此为止：只释放连接，绝不调用 setProximityEnabled 之类可能再次弹权限窗的入口。
}

function applyCalibration(next: ProximityCalibration | null): void {
  calibration = next;
  const config: ProximityConfig = next
    ? { ...DEFAULT_PROXIMITY_CONFIG, nearRssi: next.nearRssi }
    : DEFAULT_PROXIMITY_CONFIG;
  // 重建判距器，避免带着上一组阈值的内部状态（nearby/计时）继续跑。
  proximityTracker = new ProximityTracker(config);
}

/**
 * 在给定距离静置采样，按平均值生成阈值。调用方负责在采完后落盘（设置页做）。
 * 采样窗口时长与次数由 `durationMs` 决定，原生每 5 s 一轮。
 */
/**
 * 标定：在「你希望解锁的位置」静置采样，用**持连接**读数算阈值。
 *
 * 2026-11-19 改成持连接采样，原因有二：
 * ① 判距本身已经跑在连接态上（扫描态扫到车就切连接），标定必须采同一种量纲，
 *    否则标定出来的阈值与实际判据不是一回事；
 * ② 持连接零丢失、无选择偏差（广播在远端只有强包能到达，读数被幸存者偏差抬高）。
 *
 * 站位语义也随之改变：以前是"贴到门把手"（那是广播最强处），现在是**站到你希望
 * 它自动解锁的那个位置**——阈值直接对应你的实际期望，不再需要一个偏移量去猜。
 */
async function startCalibration(durationMs = 15000): Promise<{
  ok: boolean; reason?: string; calibration?: ProximityCalibration; count: number;
}> {
  if (rangingCollectorOnly) return { ok: false, reason: 'ranging-collector', count: 0 };
  const mac = proximityMac ?? (holdTarget ? holdTarget.mac.toUpperCase() : undefined);
  if (!mac) return { ok: false, reason: 'no-target', count: 0 };
  // 标定横跨一次建链 + 十几秒采样：切车就发生在这个窗口里。代次一变立刻中止，
  // 否则会把旧车的读数算成新车的阈值，或拿旧车 MAC 把连接态探针重新拉起来。
  const vehicleGen = vehicleGeneration;
  const accountGen = accountGeneration;
  const stale = (): boolean => vehicleChainStale(vehicleGen, accountGen);
  const run = ++calibrationRun;
  // 立即置位（而不是等 holdLink 完成）：标定点击后、建链/认证期间就可能到达
  // 自动解闭锁触发与重试，必须先挡住，避免两路同时抢占同一个 BleSession。
  calibrating = true;
  const current = (): boolean => calibrationRun === run;
  /** 只回收自己那一轮：新车/新一轮标定已开始的话，`calibrating` 不能被旧链抹掉。 */
  const release = (): void => {
    if (current()) calibrating = false;
  };
  const aborted = { ok: false, reason: 'vehicle-switched', count: 0 };
  const superseded = { ok: false, reason: 'superseded', count: 0 };
  let sub: { remove(): void } | null = null;
  let probeStarted = false;
  let released = false;
  let restored = false;
  const restore = async (): Promise<void> => {
    if (restored || !current() || calibrating || stale()) return;
    restored = true;
    if (link.connected) await startLinkRssiFeed(mac).catch(() => {});
    else if (proximityEnabled) await setProximityEnabled(true).catch(() => {});
  };
  try {
    // 标定要用连接态读数：先确保链路在。没连就建一条（同时把扫描停掉，两者互斥）。
    if (scanRunning) {
      scanRunning = false;
      await bridge.stopProximityScan('calibration start').catch(() => {});
      if (!current()) return superseded;
      if (stale()) return aborted;
    }
    if (!link.connected) {
      await holdLink(mac).catch(() => {});
      if (!current()) return superseded;
      if (stale()) return aborted;
      if (!link.connected) return { ok: false, reason: 'no-target', count: 0 };
    }
    const samples: number[] = [];
    // 标定期间由这里独占收集，判距路径不参与（见 feedProximity 的 calibrating 判断）。
    sub = proximityEmitter.addListener('xpeng-ble-link-rssi', (value) => {
      const e = value as unknown as { rssi: number | null; mac?: string; generation?: number };
      if (typeof e.mac === 'string' && e.mac.toUpperCase() !== mac.toUpperCase()) return;
      if (typeof e.generation === 'number' && e.generation !== link.generation) return;
      if (typeof e.rssi === 'number') samples.push(e.rssi);
    });
    await bridge.startLinkRssiProbe(mac, 500).catch(() => {});
    probeStarted = true;
    if (!current()) return superseded;
    if (stale()) return aborted;
    await new Promise<void>((r) => setTimeout(r, durationMs));
    // 采样窗口里切了车：样本属于旧车，一条都不能拿去算新车的阈值。
    if (!current()) return superseded;
    if (stale()) return aborted;
    await bridge.stopLinkRssiProbe().catch(() => {});
    probeStarted = false;
    if (!current()) return superseded;
    sub.remove();
    sub = null;
    release();
    released = true;
    if (stale()) return aborted;
    // 用中位数：抗多径弱值也抗单次强值。12 秒窗口的最强值不代表日常站位强度。
    const result = buildCalibrationFromMedian(samples);
    await restore();
    if (result.ok) return { ok: true, calibration: result.calibration, count: result.calibration.sampleCount };
    return { ok: false, reason: result.reason, count: result.count };
  } finally {
    // 失败/取消/切车都必须清掉标定标记并恢复探针/扫描；旧轮次不碰新一轮状态。
    // 本次标定自己的订阅必须无条件移除：被新一轮替换时 current() 为假，
    // 若放进 current() 分支会让旧订阅永久泄漏、持续往旧 samples 数组里塞读数。
    if (sub) {
      sub.remove();
      sub = null;
    }
    if (current()) {
      if (probeStarted) {
        probeStarted = false;
        await bridge.stopLinkRssiProbe().catch(() => {});
      }
      if (current()) {
        if (!released) {
          release();
          released = true;
        }
        await restore();
      }
    }
  }
}

/** 当前生效阈值（用于界面显示）。 */
/** 当前生效的阈值（单一值，解闭锁共用）。 */
function currentThresholds(): { nearRssi: number; calibrated: boolean } {
  const c = calibration;
  return c
    ? { nearRssi: c.nearRssi, calibrated: true }
    : { nearRssi: DEFAULT_PROXIMITY_CONFIG.nearRssi, calibrated: false };
}

// >>> ranging-collector:start
/** 每 N 轮写一次紧凑摘要（10 轮 ≈ 15 s）。 */
const RANGING_FLUSH_EVERY_ROUNDS = 10;
/**
 * 长跑期只保留最近 N 轮原始样本用于滚动摘要（约 N×1.5s ≈ 15 分钟）。
 *
 * 后台常开采集数日若无限追加，会累积数十万条记录占满内存；摘要本身已是纯聚合，
 * 保留最近窗口即可反映当前近场分布，旧样本对判距趋势与直方图没有价值。
 */
const RANGING_WINDOW_MAX_ROUNDS = 600;
/** 累计入窗轮次（不受滑动窗口截断影响，仅用于控制写摘要节奏）。 */
let rangingRoundsSeen = 0;

function resetRangingAccumulator(): void {
  rangingRounds = [];
  rangingRoundsSeen = 0;
}

/** 把当前累积的轮次聚合为紧凑摘要并写入快照（纯聚合，不带 MAC/VIN/坐标）。 */
function flushRangingSummary(): void {
  const vin = rangingCollectorVin;
  if (!vin || rangingRounds.length === 0) return;
  const summary = summarizeRangingRounds({
    rounds: rangingRounds,
    at: Date.now(),
    nearRssi: DEFAULT_PROXIMITY_CONFIG.nearRssi,
  });
  try {
    recordRangingSummary(vin, summary);
  } catch {
    // 快照写入失败静默，绝不影响采集与扫描。
  }
}

/** 每轮广播 RSSI（null=整轮漏扫）进入采集聚合；每 N 轮写一份摘要。 */
function recordRangingRound(rssi: number | null): void {
  if (!rangingCollectorEnabled) return;
  rangingRounds.push(typeof rssi === 'number' && Number.isFinite(rssi) ? Math.round(rssi) : null);
  // 滑动窗口上限：只留最近 RANGING_WINDOW_MAX_ROUNDS 轮，后台常开数日内存仍有界。
  if (rangingRounds.length > RANGING_WINDOW_MAX_ROUNDS) {
    rangingRounds.splice(0, rangingRounds.length - RANGING_WINDOW_MAX_ROUNDS);
  }
  // 写摘要节奏用独立累计计数：窗口截断后数组长度恒定，不能再靠 length % N 触发。
  rangingRoundsSeen += 1;
  if (rangingRoundsSeen % RANGING_FLUSH_EVERY_ROUNDS === 0) flushRangingSummary();
}

/** 清空采集运行态并 flush 旧车摘要（停扫由调用方负责）。 */
function clearRangingCollectorState(): void {
  flushRangingSummary();
  rangingCollectorEnabled = false;
  rangingCollectorOnly = false;
  rangingCollectorVin = undefined;
  resetRangingAccumulator();
}

function collectorMacFor(vin: string | undefined): string | undefined {
  if (!vin) return undefined;
  if (holdTarget?.vin === vin) return holdTarget.mac;
  if (sessionStore.current.kind !== 'active') return undefined;
  return contexts.get(activeAccount(), vin)?.mac;
}

async function stopRangingCollector(): Promise<void> {
  clearRangingCollectorState();
  if (proximityEnabled) return;
  scanRecoverPending = false;
  if (scanRunning) {
    scanRunning = false;
    await bridge.stopProximityScan('ranging collector disabled').catch(() => {});
  }
  proximityVin = undefined;
  proximityMac = undefined;
  await bridge.cancelSuppressionTimer().catch(() => {});
  await bridge.stopKeepAlive().catch(() => {});
}

/**
 * 二代「参与靠近解闭锁测距采集（只测距、不动车）」开关。
 *
 * on：仅当 `experimentalRangingVisible(当前车型)` 为真才启动纯广播扫描；
 * off：立即停扫并 flush。采集模式只复用扫描链（含省电抑制/1.5 s/窗口），
 * 永不进入连接态、永不派发任何自动解闭锁或蓝牙控车指令。
 */
let rangingEnableSeq = 0;

export async function setRangingCollectorEnabled(vin: string, on: boolean): Promise<ProximityEnableResult> {
  const id = typeof vin === 'string' ? vin.trim() : '';
  if (!on) {
    rangingEnableSeq += 1;
    await stopRangingCollector();
    return { ok: true };
  }
  if (!experimentalRangingVisible(currentVehicleTypeCode ?? '')) {
    rangingEnableSeq += 1;
    await stopRangingCollector();
    return { ok: true };
  }
  const seq = ++rangingEnableSeq;
  const vehicleGen = vehicleGeneration;
  const accountGen = accountGeneration;
  // 只查不申请：显式用户开启由 App 先调用统一的 requestBleScanPermission，
  // prepareV2/切车等恢复路径直接走到这里时不弹系统权限窗。
  const permission = (await bridge.permissionStatus().catch(() => null)) ?? {
    supported: true, granted: false, bluetoothEnabled: false, missing: [],
  };
  if (seq !== rangingEnableSeq || vehicleGeneration !== vehicleGen || accountGeneration !== accountGen) {
    return { ok: false };
  }
  if (!permission.granted) {
    // 拒权可靠回滚：清掉采集运行态/停扫/恢复原状，并把拒绝结果回传调用方。
    await stopRangingCollector().catch(() => {});
    void bridge.logProximity(
      `ranging scan deferred: permission not granted missing=${sanitizeMissingPermissions(permission.missing)}`,
    );
    return { ok: false, permissionDenied: true, missing: permission.missing };
  }
  if (!rangingCollectorEnabled || rangingCollectorVin !== id) {
    flushRangingSummary();
    resetRangingAccumulator();
  }
  rangingCollectorEnabled = true;
  rangingCollectorOnly = true;
  rangingCollectorVin = id;
  // 采集只跑扫描态：若此前残留链路，先停连接态探针并释放链路。
  if (link.connected || link.current.kind !== 'idle') {
    linkFeedMac = null;
    await bridge.stopLinkRssiProbe().catch(() => {});
    await link.release().catch(() => {});
    if (seq !== rangingEnableSeq || vehicleChainStale(vehicleGen, accountGen)) return { ok: false };
  }
  const mac = collectorMacFor(id);
  if (!id || !mac) return { ok: true };
  const upper = mac.toUpperCase();
  if (scanRunning && proximityMac && proximityMac !== upper) {
    scanRunning = false;
    await bridge.stopProximityScan('ranging collector target changed').catch(() => {});
    if (seq !== rangingEnableSeq || vehicleChainStale(vehicleGen, accountGen)) return { ok: false };
  }
  proximityVin = id;
  proximityMac = upper;
  const action = decideScanAction({
    enabled: true,
    scanRunning,
    hasTarget: true,
    foreground: appForeground,
    linkConnected: false,
  });
  if (action === 'start') await startScanUnlessSuppressed();
  return { ok: true };
}
// <<< ranging-collector:end

export const bleLink = {
  permissions: () => bridge.permissionStatus(),
  requestPermissions: () => bridge.requestPermissions(),
  /** 用户明确的前台启用动作调用：统一合并的前台权限检查/申请（后台只查不弹）。 */
  requestBleScanPermission: () => ensureBleScanPermission(),
  scan: (timeoutMs = 5000) => bridge.scan(timeoutMs),
  execute,
  get contextState(): BleV2ContextState { return { ...contextState }; },
  get uiState(): BleV2UiState { return uiState(); },
  subscribe(listener: (state: BleV2UiState) => void) {
    stateListeners.add(listener);
    listener(uiState());
    return () => { stateListeners.delete(listener); };
  },
  get vaultState(): BleV2VaultUiState { return currentVaultState(); },
  subscribeVault(listener: (state: BleV2VaultUiState) => void) {
    vaultListeners.add(listener);
    listener(currentVaultState());
    return () => { vaultListeners.delete(listener); };
  },
  hydrateFromVault: (uid: string | number, vin: string) => hydrateVault(uid, vin),
  maybeRefreshVault: (trigger: BleV2RefreshTrigger) => maybeRefreshVault(trigger),
  setNetworkAvailable,
  clearCurrentVehicleVault,
  clearAccountVault,
  retryPendingVaultClears,
  prepareV2,
  autoPrepareV2,
  syncVehicleBleFlag,
  /** 切车：清空上一辆车的扫描/连接/判距/标定状态，并按新车能力决定是否停用 BLE。 */
  switchVehicle,
  executePreparedV2,
  setProximityEnabled,
  setRangingCollectorEnabled,
  setForeground,
  /**
   * 更新车辆坐标快照（来自 MQTT `interval.drive`）。
   *
   * 传 null 表示当前没有可信坐标（例如 `coordValid` 为 0），此时距离粗筛会让路、
   * 退化成正常扫描——缺数据只该少省点电，不该让功能停摆。
   */
  /**
   * 更新「车辆是否在行驶」；传 null 表示当前不知道，门控会放行。
   *
   * 记下收到时刻：MQTT 只在状态变化时推送，状态可能很久不更新。门控据此判断
   * 是否过期（见 MOVING_STATE_TTL_MS），避免车已停下却因缓存仍停在"在动"而永久不解锁。
   */
  setVehicleMoving(moving: boolean | null) {
    if (moving !== null && vehicleMoving !== null && vehicleMoving.moving !== moving) {
      vehicleMovingFlippedAt = Date.now();
    }
    vehicleMoving = moving === null ? null : { moving, at: Date.now() };
  },
  /** 更新车辆是否处于非 P 档；传 null 表示不知道，门控退回不拦。 */
  setVehicleNotInPark(notInPark: boolean | null) {
    vehicleNotInPark = notInPark === null ? null : { notInPark, at: Date.now() };
  },
  /** 详细日志开关（运行时值）；落盘由设置页负责。verified（P5/DF）时联动原生明细诊断。 */
  setVerboseLog(enabled: boolean) {
    verboseLog = enabled;
    if (bleTier(currentVehicleTypeCode ?? '') === 'verified') {
      setDiagDetail(enabled);
      xpSetBleDiagnosticsVerbose(enabled);
    }
  },
  /** 更新车辆锁状态；传 null 表示不知道，判距器维持原值。 */
  setVehicleLocked(locked: boolean | null) {
    vehicleLocked = locked === null ? null : { locked, at: Date.now() };
  },
  /** 注入云端锁车兜底（App 层用 carLink.send 实现）；每次调用透传本次同步守卫闭包。 */
  setCloudLockFallback(fn: ((expectedVin: string, assertSafe: () => void) => Promise<boolean>) | null) { cloudLock = fn; },
  /** 更新驾驶位是否有人；传 null 表示不知道。取值一变就记下翻转时刻。 */
  setVehicleSeated(seated: boolean | null) {
    if (seated !== null && vehicleSeated !== null && vehicleSeated.seated !== seated) {
      vehicleSeatFlippedAt = Date.now();
    }
    vehicleSeated = seated === null ? null : { seated, at: Date.now() };
  },
  /** 注入周期拉车辆状态的实现（App 层用 carLink.readStatus）。 */
  setVehicleStateRefresher(fn: (() => Promise<void>) | null) { refreshVehicleState = fn; },
  /**
   * 站位对照采样：一个站位一次调用，自动跑完「持连接」与「断开采广播」两遍。
   *
   * 为什么必须自动跑两遍：车端在已有 GATT 连接时不广播（2026-11-12 实测），
   * 两条测量路径物理互斥，只能先后做。让用户自己去"断开再打开"既容易做错，
   * 也无法保证两遍落在同一站位、同一姿态——那样采到的两条曲线就没法比。
   *
   * 参数 `station` 只用于写进日志，事后对齐用（例如 1m/3m/5m）。
   * 两遍各采 `holdMs`，期间原生按 `intervalMs` 逐点读，读数落日志。
   */
  startLinkRssiProbe: async (intervalMs = 1500) => {
    const mac = proximityMac ?? holdTarget?.mac.toUpperCase();
    if (!mac) throw new Error('没有可用的车辆 MAC：先让数字钥匙物料就绪');
    await bridge.startLinkRssiProbe(mac, intervalMs);
    return mac;
  },
  stopLinkRssiProbe: () => bridge.stopLinkRssiProbe(),
  readLinkRssi: () => {
    const mac = proximityMac ?? holdTarget?.mac.toUpperCase();
    if (!mac) return Promise.reject(new Error('没有可用的车辆 MAC'));
    return bridge.readLinkRssi(mac);
  },
  currentThresholds,
  /** 应用一组阈值（标定结果或冷启动恢复的历史值）。 */
  applyCalibration,
  /** 现场标定：站到你希望解锁的位置静置，用持连接读数算阈值。 */
  startCalibration,
  parseStoredCalibration: parseCalibration,
  serializeCalibration,
  logUserAction,
  get calibration() { return calibration; },
  /** 抑制名单（运行时值）；落盘由设置页负责，与开关、标定值同一套约定。 */
  setSuppression(next: ProximitySuppression) {
    suppression = next;
    suppressionReady = true;
    suppressionGeneration += 1;
    preciseLocationKnown = null;
    permissionCheckGeneration += 1;
    // P1-4 / P1②：偏好变化后旧抑制代次下的已激活 key 失效，非阻塞统一触发一次激活。
    for (const key of vaultActivatedKeys) {
      if (key.startsWith(`${accountGeneration}:${vehicleGeneration}:`)) vaultActivatedKeys.delete(key);
    }
    void activateVaultIfHydrated().catch(() => {});
  },
  get suppression() { return suppression; },
  currentWifiSsid: () => wifiBridge.currentSsid(),
  /** 二期只读设备感知：原生缺失/抛错一律安全降级，不弹权限框。 */
  deviceBattery: async (): Promise<{ level: number | null; isCharging: boolean | null }> => {
    try {
      if (!wifiBridge || typeof wifiBridge.deviceBattery !== 'function') {
        return { level: null, isCharging: null };
      }
      const raw = await wifiBridge.deviceBattery();
      if (!raw || typeof raw !== 'object') return { level: null, isCharging: null };
      const candidate = raw.level ?? raw.percent;
      const level =
        typeof candidate === 'number' && Number.isFinite(candidate)
          ? Math.max(0, Math.min(100, Math.round(candidate * 100) / 100))
          : null;
      const charging =
        typeof raw.isCharging === 'boolean'
          ? raw.isCharging
          : typeof raw.charging === 'boolean'
            ? raw.charging
            : null;
      return { level, isCharging: charging };
    } catch {
      return { level: null, isCharging: null };
    }
  },
  networkTransport: async (): Promise<'wifi' | 'cellular' | 'none'> => {
    try {
      if (!wifiBridge || typeof wifiBridge.networkTransport !== 'function') return 'none';
      const raw = await wifiBridge.networkTransport();
      return raw === 'wifi' || raw === 'cellular' ? raw : 'none';
    } catch {
      return 'none';
    }
  },
  isIgnoringBatteryOptimizations: async (): Promise<boolean | null> => {
    try {
      if (!wifiBridge || typeof wifiBridge.isIgnoringBatteryOptimizations !== 'function') return null;
      const raw = await wifiBridge.isIgnoringBatteryOptimizations();
      return typeof raw === 'boolean' ? raw : null;
    } catch {
      return null;
    }
  },
  reverseGeocode: async (lat: number, lon: number, timeoutMs = 3500): Promise<string | null> => {
    if (
      typeof lat !== 'number' ||
      typeof lon !== 'number' ||
      !Number.isFinite(lat) ||
      !Number.isFinite(lon) ||
      lat < -90 ||
      lat > 90 ||
      lon < -180 ||
      lon > 180
    ) {
      return null;
    }
    try {
      if (!wifiBridge || typeof wifiBridge.reverseGeocode !== 'function') return null;
      const timeout =
        typeof timeoutMs === 'number' && Number.isFinite(timeoutMs) && timeoutMs > 0
          ? timeoutMs
          : 3500;
      const raw = await wifiBridge.reverseGeocode(lat, lon, timeout);
      if (typeof raw !== 'string') return null;
      const trimmed = raw.trim();
      return trimmed ? trimmed : null;
    } catch {
      return null;
    }
  },
  bluetoothEnabled: async (): Promise<boolean | null> => {
    try {
      const status = await bridge.permissionStatus();
      if (!status || status.granted !== true) return null;
      return typeof status.bluetoothEnabled === 'boolean' ? status.bluetoothEnabled : null;
    } catch {
      return null;
    }
  },
  get lastSuppressionReason(): string | null { return lastSuppressionReason; },
  get lastRssi(): number | null { return lastRssi; },
  locationPermission: () => wifiBridge.permissionStatus(),
  // 授权结果会变（用户随时可能收回精确权限），每次请求后清掉缓存。
  requestLocationPermission: async () => {
    const status = await wifiBridge.requestPermissions();
    preciseLocationKnown = null;
    suppressionGeneration += 1;
    permissionCheckGeneration += 1;
    return status;
  },
  currentLocation: (maxAgeMs = 120_000, timeoutMs = 8_000) => wifiBridge.currentLocation(maxAgeMs, timeoutMs),
  get foreground() { return appForeground; },
  get proximityEnabled() { return proximityEnabled; },
  get rangingCollectorEnabled() { return rangingCollectorEnabled; },
  /** 已准备好的车辆 VIN（`prepareV2` 成功后才非空）。召唤会话靠它取 V2 车控上下文。 */
  currentVin: () => holdTarget?.vin ?? null,
  /** 当前车的车型代码（`switchVehicle` 写入）；直线召唤「仅 P5」门禁靠它。 */
  currentTypeCode: () => currentVehicleTypeCode,
  /** 已准备车辆的 BLE 地址：原生按 MAC 管理链路，写帧必须指明走哪一条。 */
  currentMac: () => holdTarget?.mac ?? null,
  executeV2,
};
