/**
 * 小米手表 Watch Gateway 的 JS 侧编排。
 *
 * 手机是唯一持有小鹏登录态与车控路由的一端；手表只是通过 XMS Wearable SDK 的
 * `system.interconnect`（Vela 侧）发一组很小的 JSON 请求。这里负责：
 *
 * - 在登录态生效时启动原生监听（并拉起前台服务保活），退出/失效时停止；
 * - 把手表请求串行化，转给已有的 `runWidgetCommand()`——手表给出显式方向，车型限制、
 *   BLE 准备、云端回退都复用桌面组件那一套，不另造车控语义；
 * - 把结果与当前车辆状态回给手表。手表不带 token、不直接连小鹏云。
 *
 * 不主动向手表推状态：手表端在打开时以及 60 秒以上的陈旧状态上主动 `get`。这样
 * 不会因为手机后台一直有 MQTT 状态而反复刷 BLE 通知，也不会让没有打开的手表
 * 白白消耗电量。
 */
import { PermissionsAndroid, Platform } from 'react-native';
import { bleLink } from './ble';
import { carLink } from './car';
import {
  native,
  onWatchMessage,
  onWatchStatus,
  StorageKey,
  watchNative,
} from './native';
import { sessionStore } from './session';
import { WATCH_ACTIONS } from './watch-actions';
import { runWidgetCommand, type WidgetCommandOutcome } from './widget-bridge';
import {
  WATCH_PROTOCOL_VERSION,
  buildWatchState,
  encodeWatchOutgoing,
  parseWatchMessage,
  type WatchCommandId,
  type WatchOutgoing,
  type WatchState,
} from './watch-protocol';

let installed = false;
let gatewayRunning = false;
let gatewayUnavailable = false;
let starting: Promise<void> | null = null;
let enabledSetting = false;
let sessionActive = false;
let opChain: Promise<void> = Promise.resolve();

/** 设置页展示的原生连接状态；与本地开关/可用性分开，由原生状态事件驱动。 */
export interface WatchGatewayConnection {
  running: boolean;
  connected: boolean;
  error: string | null;
}

let connectionState: WatchGatewayConnection = { running: false, connected: false, error: null };
const connectionListeners = new Set<(state: WatchGatewayConnection) => void>();

export function subscribeWatchGatewayConnection(
  listener: (state: WatchGatewayConnection) => void,
): () => void {
  connectionListeners.add(listener);
  listener(connectionState);
  return () => {
    connectionListeners.delete(listener);
  };
}

function publishConnection(patch: Partial<WatchGatewayConnection>): void {
  const next = { ...connectionState, ...patch };
  if (
    next.running === connectionState.running &&
    next.connected === connectionState.connected &&
    next.error === connectionState.error
  ) {
    return;
  }
  connectionState = next;
  for (const listener of connectionListeners) listener(connectionState);
}

/** 在 `apps/mobile/index.js` 里调用一次；重复调用是空操作。 */
export function installWatchGateway(): void {
  if (installed) return;
  installed = true;

  if (!watchNative) return;

  onWatchMessage((data) => {
    // 原生事件是逐条到的；一条命令最长可能跑 20 秒，串行化避免两条车控交错。
    opChain = opChain
      .then(() => handleIncoming(data))
      .catch(() => {
        // 单条消息失败不能中断后续队列；手表端最终会超时或收到错误回执。
      });
  });

  onWatchStatus((status) => {
    publishConnection({
      running: status.running,
      connected: status.connected,
      error: status.error ?? null,
    });
  });

  sessionStore.subscribe((session) => {
    sessionActive = session.kind === 'active';
    syncGateway();
  });

  void readWatchGatewayEnabled()
    .then((enabled) => {
      enabledSetting = enabled;
      syncGateway();
    })
    .catch(() => {});
}

/** 设置页读取开关用；缺省/读取失败按关闭处理。 */
export async function readWatchGatewayEnabled(): Promise<boolean> {
  try {
    return (await native.storageGet(StorageKey.watchGateway)) === 'true';
  } catch {
    return false;
  }
}

/**
 * 设置页开关：写入持久化值并立即按「开关 + 登录态」同步原生监听。
 *
 * 权限申请放在 App 的开关回调里（需要 Activity），这里只负责状态和启动/停止。
 */
export async function setWatchGatewayEnabled(enabled: boolean): Promise<void> {
  enabledSetting = enabled;
  try {
    await native.storageSet(StorageKey.watchGateway, enabled ? 'true' : 'false');
  } catch {
    // 内存态仍按新开关生效；写盘失败下次再同步。
  }
  syncGateway();
}

/** 这个安装包是否具备手表通信能力（有原生模块且编入了 XMS SDK）。 */
export async function detectWatchGatewayAvailability(): Promise<boolean> {
  if (!watchNative) return false;
  try {
    return await watchNative.isAvailable();
  } catch {
    return false;
  }
}

/**
 * Android 12+ 的附近设备权限。`connectedDevice` 类型的前台服务要求它；
 * 不请求的话前台服务会 `startForeground` 失败，只剩 App 活着时能收消息。
 */
export async function requestWatchGatewayPermission(): Promise<boolean> {
  if (Platform.OS !== 'android' || Number(Platform.Version) < 31) return true;
  try {
    const permission = PermissionsAndroid.PERMISSIONS.BLUETOOTH_CONNECT;
    if (!permission) return true;
    if (await PermissionsAndroid.check(permission)) return true;
    return (await PermissionsAndroid.request(permission)) === PermissionsAndroid.RESULTS.GRANTED;
  } catch {
    return false;
  }
}

function syncGateway(): void {
  if (enabledSetting && sessionActive) void startGateway();
  else void stopGateway();
}

async function startGateway(): Promise<void> {
  if (!watchNative || gatewayUnavailable) return;
  if (gatewayRunning || starting) return;
  starting = (async () => {
    try {
      const available = await watchNative.isAvailable();
      if (!available) {
        gatewayUnavailable = true;
        publishConnection({ running: false, connected: false, error: 'XMS Wearable SDK 未编译' });
        return;
      }
      const status = await watchNative.start();
      if (!status.available) {
        gatewayUnavailable = true;
        publishConnection({
          running: false,
          connected: false,
          error: status.error ?? 'XMS Wearable SDK 不可用',
        });
        return;
      }
      gatewayRunning = true;
      publishConnection({
        running: status.running,
        connected: status.connected,
        error: status.error ?? null,
      });
    } catch (e) {
      publishConnection({ running: false, connected: false, error: errText(e) });
    } finally {
      starting = null;
    }
  })();
  await starting;
}

async function stopGateway(): Promise<void> {
  if (!watchNative) return;
  if (starting) await starting;
  if (gatewayRunning) {
    try {
      await watchNative.stop();
      gatewayRunning = false;
    } catch {
      // 停止失败也继续发布断开状态；下次启用时会重新 start。
    }
  }
  publishConnection({ running: false, connected: false, error: null });
}

async function handleIncoming(raw: string): Promise<void> {
  const parsed = parseWatchMessage(raw);
  if (!parsed.ok) {
    if (parsed.id !== null) {
      await sendOutgoing({
        v: WATCH_PROTOCOL_VERSION,
        op: 'error',
        id: parsed.id,
        error: parsed.error,
      });
    }
    return;
  }

  if (parsed.message.op === 'get') {
    await handleGet(parsed.message.id);
    return;
  }
  await handleCommand(parsed.message.id, parsed.message.cmd);
}

async function handleGet(id: number): Promise<void> {
  if (sessionStore.current.kind !== 'active') {
    await sendOutgoing({
      v: WATCH_PROTOCOL_VERSION,
      op: 'state',
      id,
      state: currentWatchState(),
      error: sessionStore.current.kind === 'loading' ? '手机正在启动' : '手机未登录',
    });
    return;
  }

  const outcome = await runWidgetCommand('refresh');
  const state = currentWatchState();
  if (outcome.ok) {
    await sendOutgoing({ v: WATCH_PROTOCOL_VERSION, op: 'state', id, state });
    return;
  }
  await sendOutgoing({
    v: WATCH_PROTOCOL_VERSION,
    op: 'state',
    id,
    state,
    error: shortError(outcome),
  });
}

async function handleCommand(id: number, cmd: WatchCommandId): Promise<void> {
  if (sessionStore.current.kind !== 'active') {
    await sendOutgoing({
      v: WATCH_PROTOCOL_VERSION,
      op: 'ack',
      id,
      cmd,
      ok: false,
      state: currentWatchState(),
      error: sessionStore.current.kind === 'loading' ? '手机正在启动' : '手机未登录',
    });
    return;
  }

  const action = WATCH_ACTIONS[cmd];
  const outcome = await runWidgetCommand(action.id, action.options);
  const state = currentWatchState();
  if (outcome.ok) {
    await sendOutgoing({ v: WATCH_PROTOCOL_VERSION, op: 'ack', id, cmd, ok: true, state });
    return;
  }
  await sendOutgoing({
    v: WATCH_PROTOCOL_VERSION,
    op: 'ack',
    id,
    cmd,
    ok: false,
    state,
    error: shortError(outcome),
  });
}

function currentWatchState(): WatchState {
  const active = sessionStore.current.kind === 'active';
  return buildWatchState(active ? carLink.status : null, {
    linkState: active ? carLink.linkState : 'idle',
    bleConnected: active ? bleLink.uiState.connected : false,
  });
}

async function sendOutgoing(message: WatchOutgoing): Promise<boolean> {
  if (!watchNative) return false;
  try {
    return await watchNative.send(encodeWatchOutgoing(message));
  } catch {
    return false;
  }
}

function shortError(outcome: WidgetCommandOutcome): string {
  if (outcome.ok) return '';
  const detail = outcome.detail || '操作失败';
  return detail.length > 32 ? `${detail.slice(0, 32)}…` : detail;
}

function errText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}
