/**
 * BLE 自动化事件接线（Issue #76 / T2）。
 *
 * TS 侧复用 T1 `schedule-plugins.ts` 的引用计数与晚注册能力，通过
 * `subscribeBleAutomationEvent` 接收全部 8 类 BLE 事件（connected / disconnected /
 * near / leave / auto_unlock / auto_lock / unlock / lock），并把事件转换为触发器表达式
 * 引擎可消费的 `ScheduleTriggerEvent`，供运行时匹配任务并触发执行。
 *
 * 原生 `eventHistory.v1` 上报由 `schedule-plugins.ts` 内置 BLE 桥统一完成，避免重复
 * 写历史；本模块默认不重复调用 `reportBleEvent`（`reportNative=true` 仅用于独立装配/测试）。
 */
import {
  SCHEDULE_BLE_EVENT_TYPES,
  type ScheduleBleEventType,
} from '@xpeng/protocol/src/schedule-contracts.ts';
import {
  subscribeBleAutomationEvent,
  type BleAutomationEvent,
} from './ble.ts';
import {
  installSchedulePlugins,
  registerSchedulePlugin,
  toScheduleBleEventInput,
  type ScheduleAutomationPlugin,
} from './schedule-plugins.ts';
import { reportBleEvent } from './native-schedule.ts';
import type { ScheduleTriggerEvent } from './schedule-trigger-expr.ts';

const BLE_EVENT_SET = new Set<string>(SCHEDULE_BLE_EVENT_TYPES);

export interface ScheduleBleHookEventInfo {
  triggerEvent: ScheduleTriggerEvent;
  eventType: ScheduleBleEventType;
}

export interface ScheduleBleHooksOptions {
  /** 插件名，缺省 `schedule-ble-hooks`；同名覆盖遵循 schedule-plugins 语义。 */
  pluginName?: string;
  /** BLE 事件到达回调；异常会被隔离，不影响其他订阅者。 */
  onEvent?: (
    event: BleAutomationEvent,
    info: ScheduleBleHookEventInfo,
  ) => void | Promise<void>;
  /**
   * 是否由本插件直接调用 `reportBleEvent`。默认 false：`schedule-plugins.ts` 内置桥
   * 已负责上报，重复上报会让原生 eventHistory 出现重复事件。
   */
  reportNative?: boolean;
  now?: () => number;
}

/** 把 BLE 事件映射到触发器叶子类型；未知事件返回 null（fail-closed）。 */
export function bleEventTypeToTriggerType(
  eventType: string,
): ScheduleTriggerEvent['type'] | null {
  if (!BLE_EVENT_SET.has(eventType)) return null;
  if (eventType === 'near' || eventType === 'leave') return 'vehicle.proximity';
  if (
    eventType === 'auto_unlock' ||
    eventType === 'auto_lock' ||
    eventType === 'lock' ||
    eventType === 'unlock'
  ) {
    return 'vehicle.lock';
  }
  if (eventType === 'connected' || eventType === 'disconnected') return 'vehicle.ble';
  return null;
}

/** 把 BLE 自动化事件转成统一触发事件；非法事件返回 null。 */
export function bleAutomationEventToTriggerEvent(
  event: BleAutomationEvent | null | undefined,
  now: () => number = Date.now,
): ScheduleTriggerEvent | null {
  if (!event || typeof event !== 'object') return null;
  const eventType = typeof event.event === 'string' ? event.event.trim() : '';
  const triggerType = bleEventTypeToTriggerType(eventType);
  if (!triggerType) return null;
  const occurredAt =
    typeof event.occurredAt === 'number' &&
    Number.isFinite(event.occurredAt) &&
    event.occurredAt >= 0
      ? event.occurredAt
      : now();
  return {
    type: triggerType,
    event: eventType,
    occurredAt,
    ...(typeof event.deviceAddress === 'string' && event.deviceAddress.trim()
      ? { deviceAddress: event.deviceAddress.trim() }
      : {}),
    ...(typeof event.vin === 'string' && event.vin.trim()
      ? { vin: event.vin.trim() }
      : {}),
  };
}

export function createScheduleBleHookPlugin(
  options: ScheduleBleHooksOptions = {},
): ScheduleAutomationPlugin {
  const name =
    typeof options.pluginName === 'string' && options.pluginName.trim()
      ? options.pluginName.trim()
      : 'schedule-ble-hooks';
  return {
    name,
    install() {
      const dispose = subscribeBleAutomationEvent((event) => {
        const triggerEvent = bleAutomationEventToTriggerEvent(event, options.now ?? Date.now);
        if (!triggerEvent) return;
        const eventType = event.event as ScheduleBleEventType;
        if (options.reportNative === true) {
          const input = toScheduleBleEventInput(event);
          if (input) void reportBleEvent(input);
        }
        if (!options.onEvent) return;
        try {
          const result = options.onEvent(event, { triggerEvent, eventType });
          if (result && typeof (result as Promise<void>).then === 'function') {
            void (result as Promise<void>).catch(() => {});
          }
        } catch {
          // 单个回调失败不得影响 BLE 主链路或其他订阅者。
        }
      });
      return dispose;
    },
  };
}

/**
 * 注册并激活 BLE 自动化钩子插件；内部通过 `schedule-plugins` 引用计数安装，
 * 返回幂等卸载函数（卸载后恢复插件注册表原状，不影响其他安装句柄）。
 */
export function installScheduleBleHooks(options: ScheduleBleHooksOptions = {}): () => void {
  const plugin = createScheduleBleHookPlugin(options);
  const unregister = registerSchedulePlugin(plugin);
  const release = installSchedulePlugins();
  let disposed = false;
  return () => {
    if (disposed) return;
    disposed = true;
    try {
      release();
    } finally {
      unregister();
    }
  };
}
