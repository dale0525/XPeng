/**
 * 演示模式的激活判断与启动逻辑（仅 `__DEV__`）。
 *
 * 这个模块整体只在 `if (__DEV__)` 分支里被 `require` 引入；release 打包时 `__DEV__`
 * 被内联为 false，死分支与这里的 fixture 引用会被一起摇掉，release bundle 不含任何
 * 演示字符串、也不含任何演示入口。
 *
 * 激活标志持久化在 `StorageKey.demoMode`（`debug.demoMode`）：
 * - 首次通过登录页的「演示模式」按钮激活，或启动时读到此标志即进入演示态；
 * - 从演示态在设置页「退出登录」会清除该标志（见 App.tsx 的 onLogout 分支）。
 *
 * 演示态下 App 完全离线：不发任何真实网络请求、不连 MQTT/BLE，车辆/资料/状态全部
 * 来自 `demo-data`，桌面组件快照也写脱敏 fixture。
 */
import type { Session } from '@xpeng/protocol/src/session';
import { LogBox } from 'react-native';
import type { UserProfile, Vehicle, VehicleStatus } from '@xpeng/protocol/src/vehicles';
import { native, StorageKey, xpLog } from '../native';
import { sessionStore } from '../session';
import {
  DEMO_PROFILE,
  DEMO_SESSION,
  DEMO_STATUS,
  DEMO_VEHICLES,
  DEMO_WIDGET_SNAPSHOT,
} from './demo-data';

export { DEMO_PROFILE, DEMO_SESSION, DEMO_STATUS, DEMO_VEHICLES, DEMO_WIDGET_SNAPSHOT };

export type { Session, UserProfile, Vehicle, VehicleStatus };

/** 内存激活标志：进程内为真即视为演示态（持久标志在 `StorageKey.demoMode`）。 */
let active = false;

/** 演示态下车/资料/状态的取值入口：暴露普通函数名，避免 release bundle 残留 `DEMO_` 标识。 */
export function getVehicles(): Vehicle[] {
  return DEMO_VEHICLES;
}
export function getProfile(): UserProfile {
  return DEMO_PROFILE;
}
export function getStatus(): VehicleStatus {
  return DEMO_STATUS;
}

export function isDemoActive(): boolean {
  return active;
}

/** 写脱敏桌面快照，供三档原生组件渲染。 */
export async function writeDemoWidgetSnapshot(): Promise<void> {
  await native.storageSet(StorageKey.widgetSnapshot, JSON.stringify(DEMO_WIDGET_SNAPSHOT));
  await native.refreshWidgets().catch(() => 0);
}

/** 注入虚构 active 会话（绕过真实登录与续期）并写桌面快照。 */
async function enterDemoState(): Promise<void> {
  active = true;
  // 演示态下忽略开发警告横幅，保证 README 截图干净（仅 demo 路径生效）。
  LogBox.ignoreAllLogs();
  await writeDemoWidgetSnapshot();
  sessionStore.adoptDemoSession(DEMO_SESSION);
}

/**
 * 登录页「演示模式」按钮：置持久标志 + 注入演示会话，驱动 App 进入演示态。
 */
export async function activateDemo(): Promise<void> {
  xpLog('demo', 'activate');
  await native.storageSet(StorageKey.demoMode, '1');
  await enterDemoState();
}

/**
 * App 启动时调用：若持久标志为开则直接进入演示态（不跑真实 `sessionStore.init()`）。
 * @returns 是否已进入演示态。
 */
export async function bootstrapDemo(): Promise<boolean> {
  const flag = await native.storageGet(StorageKey.demoMode);
  if (flag !== '1') return false;
  xpLog('demo', 'bootstrap from flag');
  await enterDemoState();
  return true;
}

/** 退出演示：清标志 + 清桌面快照 + 登出回到登录页。 */
export async function deactivateDemo(): Promise<void> {
  xpLog('demo', 'deactivate');
  active = false;
  await native.storageRemove(StorageKey.demoMode);
  await native.storageRemove(StorageKey.widgetSnapshot).catch(() => {});
  await native.refreshWidgets().catch(() => 0);
  await sessionStore.logout();
}
