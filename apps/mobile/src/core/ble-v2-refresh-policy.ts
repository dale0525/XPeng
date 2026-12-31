/**
 * BLE V2 离线材料刷新策略（纯函数 + 常量，零 IO、零 React Native 依赖）。
 *
 * 所有时间判断通过注入的 `nowMs` 完成，便于 Node 单测覆盖完整 11 条优先级分支。
 */

export const BLE_V2_BATCH_SIZE = 300;
export const BLE_V2_LOW_WATERMARK = 100;
export const BLE_V2_CRITICAL_WATERMARK = 50;
export const BLE_V2_OFFLINE_REFILL_WATERMARK = 200;
export const BLE_V2_OFFLINE_REFILL_AGE_MS = 24 * 60 * 60 * 1000;
export const BLE_V2_MAX_AGE_MS = 72 * 60 * 60 * 1000;
export const BLE_V2_COOLDOWN_MS = 12 * 60 * 60 * 1000;
export const BLE_V2_MANUAL_DEBOUNCE_MS = 60 * 1000;
export const BLE_V2_BACKOFF_SCHEDULE_MS = [60_000, 5 * 60_000, 15 * 60_000, 60 * 60_000] as const;

export type BleV2RefreshTrigger =
  | 'cold_start'
  | 'network_online'
  | 'foreground'
  | 'proximity_online'
  | 'manual'
  | 'rejection';

export type BleV2RefreshAction = 'none' | 'append' | 'replace';

export type BleV2RefreshReason =
  | 'offline'
  | 'manual_debounce'
  | 'manual'
  | 'backoff'
  | 'empty'
  | 'missing_context'
  | 'car_rejected'
  | 'critical_low'
  | 'cooldown'
  | 'stale_72h'
  | 'low_watermark'
  | 'offline_consumed'
  | 'in_flight_write'
  | 'fresh';

export interface BleV2RefreshPolicyInput {
  remaining: number;
  hasBleInfo: boolean;
  hasVerifyCode: boolean;
  fetchedAtMs: number | null;
  lastAttemptMs: number | null;
  failCount: number;
  lastRejectedAtMs: number | null;
  offlineConsumedSinceRefresh: boolean;
  lastManualAttemptMs: number | null;
  online: boolean;
  hasInFlightBleWrite: boolean;
  trigger: BleV2RefreshTrigger;
  nowMs: number;
}

export interface BleV2RefreshDecision {
  action: BleV2RefreshAction;
  reason: BleV2RefreshReason;
  bypassCooldown: boolean;
}

export function bleV2BackoffDelayMs(failCount: number): number {
  if (!Number.isFinite(failCount) || failCount <= 0) return 0;
  const index = Math.min(Math.floor(failCount) - 1, BLE_V2_BACKOFF_SCHEDULE_MS.length - 1);
  return BLE_V2_BACKOFF_SCHEDULE_MS[Math.max(0, index)];
}

function decide(input: BleV2RefreshPolicyInput, action: BleV2RefreshAction,
  reason: BleV2RefreshReason, bypassCooldown: boolean): BleV2RefreshDecision {
  return { action, reason, bypassCooldown };
}

export function decideBleV2Refresh(input: BleV2RefreshPolicyInput): BleV2RefreshDecision {
  const { remaining, fetchedAtMs, lastAttemptMs, failCount, lastRejectedAtMs,
    offlineConsumedSinceRefresh, lastManualAttemptMs, online, hasInFlightBleWrite, trigger, nowMs } = input;
  const writeAction: BleV2RefreshAction = hasInFlightBleWrite ? 'append' : 'replace';

  // 1. 离线：任何触发都不允许刷新。
  if (!online) return decide(input, 'none', 'offline', false);

  // 2. 手动刷新：1 分钟防抖，不受背景 failCount 退避阻断；绕过 12h 冷却。
  if (trigger === 'manual') {
    if (lastManualAttemptMs != null && nowMs - lastManualAttemptMs < BLE_V2_MANUAL_DEBOUNCE_MS) {
      return decide(input, 'none', 'manual_debounce', false);
    }
    return decide(input, writeAction, 'manual', true);
  }

  // 3. 指数退避：1m → 5m → 15m → 1h（封顶）。
  if (failCount > 0 && lastAttemptMs != null && nowMs - lastAttemptMs < bleV2BackoffDelayMs(failCount)) {
    return decide(input, 'none', 'backoff', false);
  }

  // 4. 缺失核心数据（车端上下文 / verifyCode / 队列为空）：强刷。
  if (!input.hasBleInfo || !input.hasVerifyCode || remaining === 0) {
    return decide(input, writeAction, remaining === 0 ? 'empty' : 'missing_context', true);
  }

  // 5. 车端拒收待强刷。
  if (lastRejectedAtMs != null && (fetchedAtMs == null || lastRejectedAtMs >= fetchedAtMs)) {
    return decide(input, writeAction, 'car_rejected', true);
  }

  // 6. 紧急低水位（< 50）：穿透 12h 冷却。
  if (remaining < BLE_V2_CRITICAL_WATERMARK) {
    return decide(input, 'append', 'critical_low', true);
  }

  // 7. 常规 12h 成功冷却。
  if (fetchedAtMs != null && nowMs - fetchedAtMs < BLE_V2_COOLDOWN_MS) {
    return decide(input, 'none', 'cooldown', false);
  }

  // 8. 周期保鲜 > 72h。
  if (fetchedAtMs == null || nowMs - fetchedAtMs > BLE_V2_MAX_AGE_MS) {
    if (!hasInFlightBleWrite) return decide(input, 'replace', 'stale_72h', false);
    if (remaining < BLE_V2_LOW_WATERMARK) {
      return decide(input, 'append', 'low_watermark', false);
    }
    if (offlineConsumedSinceRefresh
      && (remaining < BLE_V2_OFFLINE_REFILL_WATERMARK
        || (fetchedAtMs != null && nowMs - fetchedAtMs > BLE_V2_OFFLINE_REFILL_AGE_MS))) {
      return decide(input, 'append', 'offline_consumed', false);
    }
    return decide(input, 'none', 'in_flight_write', false);
  }

  // 9. 离线消耗恢复联网。
  if (offlineConsumedSinceRefresh
    && (remaining < BLE_V2_OFFLINE_REFILL_WATERMARK
      || (fetchedAtMs != null && nowMs - fetchedAtMs > BLE_V2_OFFLINE_REFILL_AGE_MS))) {
    return decide(input, 'append', 'offline_consumed', false);
  }

  // 10. 低水位补仓。
  if (remaining < BLE_V2_LOW_WATERMARK) {
    return decide(input, 'append', 'low_watermark', false);
  }

  // 11. 其余新鲜态。
  return decide(input, 'none', 'fresh', false);
}
