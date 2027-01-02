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
let installed = false;
let activeDisposers: Array<() => void> = [];

/** 注册一个自动化插件（同名覆盖）；返回反注册函数。 */
export function registerSchedulePlugin(plugin: ScheduleAutomationPlugin): () => void {
  if (!plugin || typeof plugin.name !== 'string' || !plugin.name.trim()) return () => {};
  registeredPlugins.set(plugin.name.trim(), plugin);
  return () => {
    if (registeredPlugins.get(plugin.name.trim()) === plugin) {
      registeredPlugins.delete(plugin.name.trim());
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

/** 安装内置 BLE 桥与已注册插件；幂等，返回卸载函数。 */
export function installSchedulePlugins(): () => void {
  if (installed) {
    return () => {
      uninstallSchedulePlugins();
    };
  }
  installed = true;
  const disposers: Array<() => void> = [];

  disposers.push(
    subscribeBleAutomationEvent((event) => {
      const input = toScheduleBleEventInput(event);
      if (!input) return;
      void reportBleEvent(input);
    }),
  );

  for (const plugin of registeredPlugins.values()) {
    try {
      const dispose = plugin.install();
      if (typeof dispose === 'function') disposers.push(dispose);
    } catch {
      // 插件失败不得影响定时任务主运行时。
    }
  }
  activeDisposers = disposers;

  return () => {
    uninstallSchedulePlugins();
  };
}

/** 卸载已安装的插件与 BLE 旁路订阅。 */
export function uninstallSchedulePlugins(): void {
  if (!installed && activeDisposers.length === 0) return;
  const disposers = activeDisposers;
  activeDisposers = [];
  installed = false;
  for (const dispose of disposers.reverse()) {
    try {
      dispose();
    } catch {
      // 卸载失败静默忽略。
    }
  }
}

/** 兼容别名：安装内置自动化插件。 */
export const initSchedulePlugins = installSchedulePlugins;

/** 测试专用：重置插件注册表与安装态。 */
export function __resetSchedulePluginsForTest(): void {
  uninstallSchedulePlugins();
  registeredPlugins.clear();
}
