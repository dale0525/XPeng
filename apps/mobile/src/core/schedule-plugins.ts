/**
 * 自动化插件接线（Issue #74 / T1）。
 *
 * 当前仅把 BLE 只读旁路 `subscribeBleAutomationEvent` 接到 T0 预留的
 * `reportBleEvent` 原生桥；后续 Wave 2 的 BLE/轮询/手机插件可通过
 * `registerSchedulePlugin` 注册，不需要修改 `schedule-task.ts` 主装配。
 */
import { reportBleEvent, type ScheduleBleEventInput } from './native-schedule.ts';
import {
  subscribeBleAutomationEvent,
  type BleAutomationEvent,
} from './ble.ts';

export interface ScheduleAutomationPlugin {
  name: string;
  install(): void | (() => void);
}

const registeredPlugins = new Map<string, ScheduleAutomationPlugin>();
const activePluginDisposers = new Map<
  string,
  { plugin: ScheduleAutomationPlugin; dispose?: () => void }
>();
let installCount = 0;
let builtinBleDispose: (() => void) | null = null;

function activatePlugin(name: string, plugin: ScheduleAutomationPlugin): void {
  try {
    const dispose = plugin.install();
    activePluginDisposers.set(name, {
      plugin,
      ...(typeof dispose === 'function' ? { dispose } : {}),
    });
  } catch {
    // 插件失败不得影响定时任务主运行时。
  }
}

function deactivatePlugin(name: string): void {
  const active = activePluginDisposers.get(name);
  if (!active) return;
  activePluginDisposers.delete(name);
  try {
    active.dispose?.();
  } catch {
    // 卸载失败静默忽略。
  }
}

/** 注册一个自动化插件（同名覆盖）；已安装时立即激活，返回反注册函数。 */
export function registerSchedulePlugin(plugin: ScheduleAutomationPlugin): () => void {
  if (!plugin || typeof plugin.name !== 'string' || !plugin.name.trim()) return () => {};
  const name = plugin.name.trim();
  const existing = registeredPlugins.get(name);
  if (existing && existing !== plugin) deactivatePlugin(name);
  registeredPlugins.set(name, plugin);
  if (installCount > 0 && activePluginDisposers.get(name)?.plugin !== plugin) {
    activatePlugin(name, plugin);
  }
  return () => {
    if (registeredPlugins.get(name) === plugin) {
      registeredPlugins.delete(name);
      if (activePluginDisposers.get(name)?.plugin === plugin) deactivatePlugin(name);
    }
  };
}

/** 把 BLE 旁路事件转成 `reportBleEvent` 入参（只保留 T0 白名单字段）。 */
export function toScheduleBleEventInput(event: BleAutomationEvent): ScheduleBleEventInput | null {
  if (!event || typeof event !== 'object' || typeof event.event !== 'string') return null;
  const payload: Record<string, unknown> = {};
  if (typeof event.vin === 'string' && event.vin.trim()) payload.vin = event.vin.trim();
  if (event.source) payload.source = event.source;
  return {
    event: event.event,
    occurredAt: event.occurredAt,
    ...(event.deviceAddress ? { deviceAddress: event.deviceAddress } : {}),
    ...(Object.keys(payload).length > 0 ? { payload } : {}),
  };
}

/**
 * 安装内置 BLE 桥与已注册插件；引用计数幂等，返回的卸载函数只释放本次安装。
 * 二次调用不会重复订阅，也不会因释放其中一个句柄而误伤主运行时订阅。
 */
export function installSchedulePlugins(): () => void {
  installCount += 1;
  if (installCount > 1) {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      releaseSchedulePlugins();
    };
  }
  builtinBleDispose = subscribeBleAutomationEvent((event) => {
    const input = toScheduleBleEventInput(event);
    if (!input) return;
    void reportBleEvent(input);
  });
  for (const [name, plugin] of registeredPlugins) {
    if (!activePluginDisposers.has(name)) activatePlugin(name, plugin);
  }
  let released = false;
  return () => {
    if (released) return;
    released = true;
    releaseSchedulePlugins();
  };
}

function releaseSchedulePlugins(): void {
  if (installCount <= 0) return;
  installCount -= 1;
  if (installCount > 0) return;
  for (const name of [...activePluginDisposers.keys()].reverse()) deactivatePlugin(name);
  const dispose = builtinBleDispose;
  builtinBleDispose = null;
  try {
    dispose?.();
  } catch {
    // 卸载失败静默忽略。
  }
}

/** 强制卸载已安装的全部插件与 BLE 旁路订阅（重置/测试用）。 */
export function uninstallSchedulePlugins(): void {
  installCount = 0;
  for (const name of [...activePluginDisposers.keys()].reverse()) deactivatePlugin(name);
  const dispose = builtinBleDispose;
  builtinBleDispose = null;
  try {
    dispose?.();
  } catch {
    // 卸载失败静默忽略。
  }
}

/** 兼容别名：安装内置自动化插件。 */
export const initSchedulePlugins = installSchedulePlugins;

/** 测试专用：重置插件注册表与安装态。 */
export function __resetSchedulePluginsForTest(): void {
  uninstallSchedulePlugins();
  registeredPlugins.clear();
}
