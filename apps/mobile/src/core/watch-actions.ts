/**
 * 手表动作 → 桌面组件车控管线的映射（纯逻辑、可被 Node 单测直接加载）。
 *
 * 与 `watch-gateway.ts` 分开的原因只有一个：`watch-gateway` 依赖 react-native 的
 * 事件与权限接口，Node 测试无法加载；把这份无副作用的映射单独放出来，测试可以
 * 覆盖「每个手表动作都有明确方向」这个契约。
 */
import type { WidgetCommandOptions } from './widget-bridge';
import type { WatchCommandId } from './watch-protocol';

export interface WatchAction {
  id: 'doorLock' | 'acOn' | 'flash' | 'windowVent';
  options?: WidgetCommandOptions;
}

/**
 * 手表动作按显式目标下发。
 *
 * `lock`/`unlock` 与 `acOn`/`acOff` 必须带方向；不能退化成组件上的「按实时状态
 * 取反」——手表显示的状态可能旧几秒，取反会把「锁车」翻成解锁。
 */
export const WATCH_ACTIONS: Record<WatchCommandId, WatchAction> = {
  lock: { id: 'doorLock', options: { doorDirection: 'lock' } },
  unlock: { id: 'doorLock', options: { doorDirection: 'unlock' } },
  acOn: { id: 'acOn', options: { acDirection: 'on' } },
  acOff: { id: 'acOn', options: { acDirection: 'off' } },
  flash: { id: 'flash' },
  windowVent: { id: 'windowVent' },
};
