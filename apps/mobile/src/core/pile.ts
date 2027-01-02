/**
 * Bluetooth charging pile connection profile.
 *
 * Everything here comes from captured traffic; none of it is guessed. See
 * `work/ble-capture/pile-identity/protocol-evidence.md`.
 *
 * The pile's service UUID was recovered, but the 128-bit UUIDs of its write and
 * notify characteristics were not: the HCI slice has no complete characteristic
 * declaration. Both are therefore addressed by attribute handle, which is enough
 * for a GATT client.
 */

import { NativeEventEmitter, NativeModules } from 'react-native';
import { fromHex, toHex } from '@xpeng/protocol/src/bytes';
import { beginBleOperation, writeBleOperationFrame } from '@xpeng/protocol/src/ai-control-gate';
import type { BleOperationGrant, ControlAuthContext } from '@xpeng/protocol/src/ai-control-gate';
import type { PileHandshakeMaterial, PileTransport } from '@xpeng/protocol/src/pile-session';
import { PileSession, generateHandshakeMaterial } from '@xpeng/protocol/src/pile-session';
import type { ScheduleControlAuth } from '@xpeng/protocol/src/schedule-contracts';
import { normalizePileMac } from '@xpeng/protocol/src/schedule-contracts';
import { createJsTimeoutScheduler } from '@xpeng/protocol/src/timers';
import type { TimeoutScheduler } from '@xpeng/protocol/src/timers';

/** Service UUID present in the captured service discovery. */
export const PILE_SERVICE_UUID = '1b7e8251-2877-41c3-b46e-cf057c562023';

/** Attribute handles, confirmed on two independent connections. */
export const PILE_NOTIFY_HANDLE = 0x0003;
export const PILE_WRITE_HANDLE = 0x0006;

export interface PileNative {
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
  writeWithOrigin?(mac: string, hex: string, origin: string, allowance: string | null): Promise<void>;
  disconnect(mac: string): Promise<void>;
}

/** 最小事件源形状（与 RN NativeEventEmitter 兼容，便于纯单测注入假事件源）。 */
export interface PileEventEmitter {
  addListener(event: string, listener: (value: unknown) => void): { remove(): void };
}

const bridge = NativeModules.XpengBle as PileNative;

/** Transport that routes frames through the native GATT bridge. */
class PileNativeTransport implements PileTransport {
  private mac = '';
  private grant?: BleOperationGrant;
  private readonly nativeBridge: PileNative;
  private readonly emitter: PileEventEmitter;
  private readonly scheduler: TimeoutScheduler;
  private queue: Uint8Array[] = [];
  private waiters: Array<{
    resolve: (value: Uint8Array) => void;
    reject: (error: Error) => void;
    cancel: () => void;
  }> = [];
  private subscription: { remove(): void } | null = null;
  private dropSubscription: { remove(): void } | null = null;
  private readonly dropListeners = new Set<(reason: string) => void>();
  private closed = false;

  constructor(options: {
    bridge?: PileNative;
    emitter?: PileEventEmitter;
    scheduler?: TimeoutScheduler;
  } = {}) {
    this.nativeBridge = options.bridge ?? bridge;
    this.emitter = options.emitter ?? new NativeEventEmitter(NativeModules.XpengBle);
    this.scheduler = resolveTimeoutScheduler(options.scheduler);
  }

  async connect(mac: string, timeoutMs = 15000): Promise<void> {
    if (this.closed) throw new Error('pile transport closed');
    this.mac = mac.toUpperCase();
    this.subscription = this.emitter.addListener('xpeng-ble-data', (value) => {
      const event = value as unknown as { mac: string; hex: string };
      if (event.mac.toUpperCase() !== this.mac) return;
      this.push(fromHex(event.hex));
    });
    // 桩侧或系统主动断链（信号丢失、桩断电）不会通过 promise 暴露：原生只在
    // `xpeng-ble-disconnect` 上报。不监听的话界面会一直显示「已连接」。
    this.dropSubscription = this.emitter.addListener('xpeng-ble-disconnect', (value) => {
      const event = value as unknown as { mac: string; reason: string };
      if (event.mac.toUpperCase() !== this.mac) return;
      this.failWaiters(new Error(event.reason));
      for (const listener of this.dropListeners) listener(event.reason);
    });
    await this.nativeBridge.connectProfile(mac, PILE_SERVICE_UUID, null, null, PILE_WRITE_HANDLE, PILE_NOTIFY_HANDLE, false, timeoutMs);
    if (this.closed) {
      // 超时/取消后才落地的迟到连接：立即清理订阅并断开，严禁继续建会话。
      this.subscription?.remove();
      this.subscription = null;
      this.dropSubscription?.remove();
      this.dropSubscription = null;
      this.dropListeners.clear();
      await this.nativeBridge.disconnect(this.mac);
      throw new Error('pile transport closed');
    }
  }

  onDrop(listener: (reason: string) => void): () => void {
    this.dropListeners.add(listener);
    return () => { this.dropListeners.delete(listener); };
  }

  /** 绑定本次桩操作的授权句柄（human 无状态直通，agent 为有效 grant）。 */
  setGrant(grant: BleOperationGrant | undefined) { this.grant = grant; }

  write(frame: Uint8Array): Promise<void> {
    if (this.closed) return Promise.reject(new Error('pile transport closed'));
    const bridge = this.nativeBridge;
    const grant = this.grant;
    if (!grant) return Promise.reject(new Error('pile transport 缺少操作授权，拒绝写帧'));
    if (grant) return writeBleOperationFrame(bridge, this.mac, toHex(frame), grant);
    return bridge.write(this.mac, toHex(frame));
  }

  nextNotification(timeoutMs = 5000): Promise<Uint8Array> {
    if (this.closed) return Promise.reject(new Error('pile transport closed'));
    const queued = this.queue.shift();
    if (queued) return Promise.resolve(queued);
    return new Promise<Uint8Array>((resolve, reject) => {
      const waiter = { resolve, reject, cancel: () => {} };
      this.waiters.push(waiter);
      waiter.cancel = this.scheduler.schedule(timeoutMs, () => {
        this.waiters = this.waiters.filter((w) => w !== waiter);
        reject(new Error(`pile notification timeout after ${timeoutMs} ms`));
      });
    });
  }

  async disconnect(): Promise<void> {
    this.closed = true;
    this.grant?.finish();
    this.grant = undefined;
    this.queue = [];
    this.failWaiters(new Error('pile transport closed'));
    this.subscription?.remove();
    this.subscription = null;
    this.dropSubscription?.remove();
    this.dropSubscription = null;
    this.dropListeners.clear();
    await this.nativeBridge.disconnect(this.mac);
  }

  private push(frame: Uint8Array) {
    const waiter = this.waiters.shift();
    if (!waiter) {
      this.queue.push(frame);
      return;
    }
    waiter.cancel();
    waiter.resolve(frame);
  }

  private failWaiters(error: Error) {
    for (const waiter of this.waiters) {
      waiter.cancel();
      waiter.reject(error);
    }
    this.waiters = [];
  }
}

/**
 * Connect to a pile and complete the handshake with locally generated frames.
 *
 * Verified on real hardware 2026-11-07: the pile accepts client-generated
 * handshake payloads, so no server secret is needed. The first link attempt often
 * fails with status 133 (`GATT_CONN_FAILED_ESTABLISHMENT`) — the official app hits
 * this too and recovers by reconnecting with an auto (background) connect. That
 * retry lives in the native module so the JS layer only connects once.
 */
export async function connectPile(
  mac: string,
  options: { timeoutMs?: number; auth?: ControlAuthContext } = {},
): Promise<{
  session: PileSession;
  transport: PileNativeTransport;
  startCharging: () => Promise<unknown>;
  stopCharging: () => Promise<unknown>;
}> {
  const timeoutMs = options.timeoutMs ?? 15000;
  // 操作级授权：agent 在此即被硬拒（pile 属 forbidden 渠道），零建链/零写帧。
  const grant = beginBleOperation({ channel: 'pile', auth: options.auth, commandId: 'pile.connect' });
  const transport = new PileNativeTransport();
  transport.setGrant(grant);
  try {
    await transport.connect(mac, timeoutMs);
    const session = new PileSession(transport);
    await session.connect(generateHandshakeMaterial());
    return {
      session,
      transport,
      startCharging: () => session.startCharging(),
      stopCharging: () => session.stopCharging(),
    };
  } catch (error) {
    grant.revoke();
    await transport.disconnect().catch(() => {});
    throw error;
  }
}

/** Read the connected device's full GATT layout; used to recover unknown UUIDs. */
export function dumpPileServices(mac: string) {
  return bridge.dumpServices(mac);
}

/** 定时任务私桩启停动作。 */
export type PileCommandAction = 'start' | 'stop';

/** 动作级稳定 commandId（安全闸与日志绑定的键）。 */
export type PileCommandId = 'pile.start' | 'pile.stop';

export type PileCommandErrorCode =
  | 'E_BUSY'
  | 'E_PERMISSION'
  | 'E_INVALID_ACTION'
  | 'E_INVALID_MAC'
  | 'E_UNBOUND_PILE'
  | 'E_MAC_MISMATCH'
  | 'E_TIMEOUT';

/** 判定错误是否属于蓝牙权限缺失（原生权限拒绝或错误文案含权限关键字）。 */
function isPilePermissionError(error: unknown): boolean {
  if (!error) return false;
  const code = (error as { code?: unknown }).code;
  if (typeof code === 'string' && /permission/i.test(code)) return true;
  const message = error instanceof Error ? error.message : String(error);
  return /permission|权限|BLUETOOTH_CONNECT/i.test(message);
}

/** 私桩无界面启停结构化错误（含稳定 code 与中文原因）。 */
export class PileCommandError extends Error {
  readonly code: PileCommandErrorCode;

  constructor(code: PileCommandErrorCode, message: string) {
    super(message);
    this.name = 'PileCommandError';
    this.code = code;
  }
}

export interface RunPileCommandOptions {
  /** 目标私桩 MAC；必须与已绑定常用私桩一致。 */
  mac: string;
  action: PileCommandAction;
  /** 控制鉴权上下文（仅接受 `origin: 'schedule'` 或 `origin: 'agent'`）。 */
  auth?: ControlAuthContext | null;
  /** 已绑定常用私桩 MAC；缺省取 `auth.boundPileMac`。 */
  boundPileMac?: string | null;
  /** 可注入 fake BLE bridge（纯单测用）；缺省走原生 `NativeModules.XpengBle`。 */
  bridge?: PileNative;
  /** 可注入假事件源（纯单测用）。 */
  emitter?: PileEventEmitter;
  /** 可注入超时调度器；缺省用 `nativeTimeoutScheduler` 或 JS 定时器回落。 */
  scheduler?: TimeoutScheduler;
  now?: number;
  /** 整体超时（ms），超时必断开连接。 */
  timeoutMs?: number;
  connectTimeoutMs?: number;
  commandTimeoutMs?: number;
  /** 可注入握手材料（纯单测用）。 */
  handshakeMaterial?: PileHandshakeMaterial;
}

export interface PileCommandResult {
  ok: true;
  mac: string;
  action: PileCommandAction;
  commandId: PileCommandId;
}

let pileCommandInFlight = false;

/** 惰性取原生调度器；Node 单测环境拿不到时回落 JS 定时器（仅前台/测试）。 */
function resolveTimeoutScheduler(injected?: TimeoutScheduler): TimeoutScheduler {
  if (injected) return injected;
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const mod = require('./native') as { nativeTimeoutScheduler?: TimeoutScheduler } | undefined;
    if (mod?.nativeTimeoutScheduler) return mod.nativeTimeoutScheduler;
  } catch {
    // Node 单测无原生模块：回落到 JS 定时器。
  }
  return createJsTimeoutScheduler();
}

/** 用可注入调度器为整个私桩操作加硬超时；超时后由调用方 finally 断开链路。 */
function withSchedulerTimeout<T>(
  scheduler: TimeoutScheduler,
  timeoutMs: number,
  run: () => Promise<T>,
  message: string,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    let cancel: (() => void) | null = null;
    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      cancel?.();
      fn();
    };
    cancel = scheduler.schedule(timeoutMs, () => {
      finish(() => reject(new PileCommandError('E_TIMEOUT', message)));
    });
    run().then(
      (value) => finish(() => resolve(value)),
      (error) => finish(() => reject(error)),
    );
  });
}

/**
 * 定时任务私桩无界面启停封装（Issue #62）。
 *
 * 严格约束：
 * - 必须携带 `origin: 'schedule'` 或 `origin: 'agent'` 鉴权，否则 `E_PERMISSION`；
 * - 必须已绑定常用私桩 MAC 且目标 MAC 与之一致，未绑/不匹配 fail-closed，**绝不后台盲扫**；
 * - 经控制闸门 `assertControlAllowed` / `beginBleOperation` 校验（已绑桩定级 low；
 *   agent 来源走 `writeWithOrigin`，绝不降级为无鉴权直写）；
 * - 单实例锁：并发调用直接抛 `E_BUSY`；
 * - 接入可注入超时调度器（生产为原生计时），超时抛 `E_TIMEOUT`；
 * - `finally` 必定 `disconnect` 释放 GATT 链路与授权。
 */
export async function runPileCommand(options: RunPileCommandOptions): Promise<PileCommandResult> {
  if (!options || typeof options !== 'object') {
    throw new PileCommandError('E_INVALID_ACTION', '私桩命令参数非法');
  }
  const auth = options.auth;
  if (!auth || (auth.origin !== 'schedule' && auth.origin !== 'agent')) {
    throw new PileCommandError('E_PERMISSION', '启停私桩缺少有效的定时任务或 AI 授权上下文');
  }
  const action = options.action;
  if (action !== 'start' && action !== 'stop') {
    throw new PileCommandError('E_INVALID_ACTION', `不支持的私桩动作：${String(action)}`);
  }
  const targetMac = normalizePileMac(options.mac);
  if (!targetMac) {
    throw new PileCommandError('E_INVALID_MAC', `私桩 MAC 地址格式非法：${String(options.mac)}`);
  }
  const authBoundPileMac =
    auth.origin === 'schedule'
      ? auth.boundPileMac
      : (auth as { boundPileMac?: string | null }).boundPileMac;
  const bound = normalizePileMac(options.boundPileMac ?? authBoundPileMac);
  if (!bound) {
    throw new PileCommandError(
      'E_UNBOUND_PILE',
      '未绑定常用私桩 MAC，拒绝执行定时启停（禁止后台盲扫）',
    );
  }
  if (bound !== targetMac) {
    throw new PileCommandError(
      'E_MAC_MISMATCH',
      '目标私桩 MAC 与已绑定常用私桩不匹配，拒绝执行定时启停',
    );
  }
  if (pileCommandInFlight) {
    throw new PileCommandError('E_BUSY', '已有私桩操作进行中，请稍后重试');
  }
  pileCommandInFlight = true;

  const commandId: PileCommandId = action === 'start' ? 'pile.start' : 'pile.stop';
  const effectiveAuth: ControlAuthContext =
    auth.origin === 'schedule'
      ? ({ ...auth, boundPileMac: bound } as ScheduleControlAuth)
      : auth;
  const now = options.now ?? Date.now();
  const args = { mac: targetMac, action };
  const scheduler = resolveTimeoutScheduler(options.scheduler);
  let grant: BleOperationGrant | undefined;
  let transport: PileNativeTransport | undefined;
  try {
    // 控制闸门统一校验：beginBleOperation 内部按来源 + pile 渠道强制绑桩 MAC；
    // agent 来源必须通过 writeWithOrigin 写帧。
    grant = beginBleOperation({
      channel: 'pile',
      auth: effectiveAuth,
      boundPileMac: bound,
      commandId,
      mac: targetMac,
      vin: effectiveAuth.vin ?? null,
      args,
      now,
    });
    transport = new PileNativeTransport({
      bridge: options.bridge,
      emitter: options.emitter,
      scheduler,
    });
    transport.setGrant(grant);

    const timeoutMs = options.timeoutMs ?? 30_000;
    const connectTimeoutMs = options.connectTimeoutMs ?? 15_000;
    const commandTimeoutMs = options.commandTimeoutMs ?? 5_000;
    const activeTransport = transport;
    await withSchedulerTimeout(
      scheduler,
      timeoutMs,
      async () => {
        await activeTransport.connect(targetMac, connectTimeoutMs);
        const session = new PileSession(activeTransport);
        await session.connect(options.handshakeMaterial ?? generateHandshakeMaterial());
        if (action === 'start') await session.startCharging(commandTimeoutMs);
        else await session.stopCharging(commandTimeoutMs);
      },
      `定时启停私桩超时（${timeoutMs} ms）`,
    );
    return { ok: true, mac: targetMac, action, commandId };
  } catch (error) {
    if (error instanceof PileCommandError) throw error;
    if (isPilePermissionError(error)) {
      throw new PileCommandError(
        'E_PERMISSION',
        '缺少蓝牙权限，无法连接私桩（请授予附近设备/蓝牙权限）',
      );
    }
    throw error;
  } finally {
    grant?.revoke();
    if (transport) await transport.disconnect().catch(() => {});
    pileCommandInFlight = false;
  }
}
