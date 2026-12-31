import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  BLE_V2_BACKOFF_SCHEDULE_MS,
  BLE_V2_BATCH_SIZE,
  BLE_V2_COOLDOWN_MS,
  BLE_V2_CRITICAL_WATERMARK,
  BLE_V2_LOW_WATERMARK,
  BLE_V2_MANUAL_DEBOUNCE_MS,
  BLE_V2_MAX_AGE_MS,
  BLE_V2_OFFLINE_REFILL_AGE_MS,
  BLE_V2_OFFLINE_REFILL_WATERMARK,
  bleV2BackoffDelayMs,
  decideBleV2Refresh,
  type BleV2RefreshPolicyInput,
  type BleV2RefreshTrigger,
} from '../apps/mobile/src/core/ble-v2-refresh-policy.ts';

const NOW = 1_800_000_000_000;
const MIN = 60 * 1000;
const HOUR = 60 * MIN;

function input(overrides: Partial<BleV2RefreshPolicyInput> = {}): BleV2RefreshPolicyInput {
  return {
    remaining: 250,
    hasBleInfo: true,
    hasVerifyCode: true,
    fetchedAtMs: NOW - 13 * HOUR,
    lastAttemptMs: null,
    failCount: 0,
    lastRejectedAtMs: null,
    offlineConsumedSinceRefresh: false,
    lastManualAttemptMs: null,
    online: true,
    hasInFlightBleWrite: false,
    trigger: 'foreground',
    nowMs: NOW,
    ...overrides,
  };
}

test('constants match the documented refresh policy values', () => {
  assert.equal(BLE_V2_BATCH_SIZE, 300);
  assert.equal(BLE_V2_LOW_WATERMARK, 100);
  assert.equal(BLE_V2_CRITICAL_WATERMARK, 50);
  assert.equal(BLE_V2_OFFLINE_REFILL_WATERMARK, 200);
  assert.equal(BLE_V2_OFFLINE_REFILL_AGE_MS, 24 * HOUR);
  assert.equal(BLE_V2_MAX_AGE_MS, 72 * HOUR);
  assert.equal(BLE_V2_COOLDOWN_MS, 12 * HOUR);
  assert.equal(BLE_V2_MANUAL_DEBOUNCE_MS, MIN);
  assert.deepEqual([...BLE_V2_BACKOFF_SCHEDULE_MS], [60_000, 300_000, 900_000, 3_600_000]);
});

test('bleV2BackoffDelayMs maps failCount to 1m → 5m → 15m → 1h cap', () => {
  assert.equal(bleV2BackoffDelayMs(0), 0);
  assert.equal(bleV2BackoffDelayMs(-3), 0);
  assert.equal(bleV2BackoffDelayMs(1), 60_000);
  assert.equal(bleV2BackoffDelayMs(2), 5 * MIN);
  assert.equal(bleV2BackoffDelayMs(3), 15 * MIN);
  assert.equal(bleV2BackoffDelayMs(4), HOUR);
  assert.equal(bleV2BackoffDelayMs(10), HOUR);
});

test('priority 1: offline forbids any refresh including manual', () => {
  const triggers: BleV2RefreshTrigger[] = [
    'cold_start', 'network_online', 'foreground', 'proximity_online', 'manual', 'rejection',
  ];
  for (const trigger of triggers) {
    assert.deepEqual(
      decideBleV2Refresh(input({ online: false, trigger, remaining: 0, failCount: 9 })),
      { action: 'none', reason: 'offline', bypassCooldown: false },
    );
  }
});

test('priority 2: manual refresh debounces 1m, bypasses cooldown/backoff, append when writing', () => {
  assert.deepEqual(
    decideBleV2Refresh(input({ trigger: 'manual', fetchedAtMs: NOW - HOUR, remaining: 250 })),
    { action: 'replace', reason: 'manual', bypassCooldown: true },
  );
  assert.deepEqual(
    decideBleV2Refresh(input({ trigger: 'manual', hasInFlightBleWrite: true })),
    { action: 'append', reason: 'manual', bypassCooldown: true },
  );
  assert.deepEqual(
    decideBleV2Refresh(input({ trigger: 'manual', lastManualAttemptMs: NOW - 30_000 })),
    { action: 'none', reason: 'manual_debounce', bypassCooldown: false },
  );
  assert.equal(
    decideBleV2Refresh(input({ trigger: 'manual', lastManualAttemptMs: NOW - MIN })).action,
    'replace',
  );
  // 手动刷新不受背景 failCount 退避阻断
  assert.deepEqual(
    decideBleV2Refresh(input({
      trigger: 'manual', failCount: 4, lastAttemptMs: NOW - 1, fetchedAtMs: NOW - HOUR,
    })),
    { action: 'replace', reason: 'manual', bypassCooldown: true },
  );
});

test('priority 3: exponential backoff blocks triggers until due then falls through', () => {
  assert.deepEqual(
    decideBleV2Refresh(input({ failCount: 1, lastAttemptMs: NOW - 59_000, remaining: 0 })),
    { action: 'none', reason: 'backoff', bypassCooldown: false },
  );
  assert.deepEqual(
    decideBleV2Refresh(input({ failCount: 2, lastAttemptMs: NOW - 4 * MIN })),
    { action: 'none', reason: 'backoff', bypassCooldown: false },
  );
  assert.deepEqual(
    decideBleV2Refresh(input({ failCount: 3, lastAttemptMs: NOW - 14 * MIN })),
    { action: 'none', reason: 'backoff', bypassCooldown: false },
  );
  assert.deepEqual(
    decideBleV2Refresh(input({ failCount: 4, lastAttemptMs: NOW - 59 * MIN })),
    { action: 'none', reason: 'backoff', bypassCooldown: false },
  );
  assert.deepEqual(
    decideBleV2Refresh(input({ failCount: 8, lastAttemptMs: NOW - 59 * MIN })),
    { action: 'none', reason: 'backoff', bypassCooldown: false },
  );
  assert.deepEqual(
    decideBleV2Refresh(input({ failCount: 1, lastAttemptMs: NOW - MIN, remaining: 0 })),
    { action: 'replace', reason: 'empty', bypassCooldown: true },
  );
});

test('priority 4: missing context or empty queue forces refresh bypassing cooldown', () => {
  assert.deepEqual(
    decideBleV2Refresh(input({ remaining: 0, fetchedAtMs: NOW - HOUR })),
    { action: 'replace', reason: 'empty', bypassCooldown: true },
  );
  assert.deepEqual(
    decideBleV2Refresh(input({ remaining: 0, hasInFlightBleWrite: true })),
    { action: 'append', reason: 'empty', bypassCooldown: true },
  );
  assert.deepEqual(
    decideBleV2Refresh(input({ hasBleInfo: false, fetchedAtMs: NOW - HOUR })),
    { action: 'replace', reason: 'missing_context', bypassCooldown: true },
  );
  assert.deepEqual(
    decideBleV2Refresh(input({ hasVerifyCode: false, hasInFlightBleWrite: true })),
    { action: 'append', reason: 'missing_context', bypassCooldown: true },
  );
});

test('priority 5: car rejection forces refresh at or after fetchedAt', () => {
  assert.deepEqual(
    decideBleV2Refresh(input({ lastRejectedAtMs: NOW - HOUR, fetchedAtMs: NOW - 2 * HOUR })),
    { action: 'replace', reason: 'car_rejected', bypassCooldown: true },
  );
  assert.deepEqual(
    decideBleV2Refresh(input({ lastRejectedAtMs: NOW, fetchedAtMs: NOW, hasInFlightBleWrite: true })),
    { action: 'append', reason: 'car_rejected', bypassCooldown: true },
  );
  assert.deepEqual(
    decideBleV2Refresh(input({ lastRejectedAtMs: NOW, fetchedAtMs: null })),
    { action: 'replace', reason: 'car_rejected', bypassCooldown: true },
  );
  assert.deepEqual(
    decideBleV2Refresh(input({ lastRejectedAtMs: NOW - 2 * HOUR, fetchedAtMs: NOW - HOUR })),
    { action: 'none', reason: 'cooldown', bypassCooldown: false },
  );
});

test('priority 6: critical low remaining < 50 pierces 12h cooldown', () => {
  assert.deepEqual(
    decideBleV2Refresh(input({ remaining: 49, fetchedAtMs: NOW - HOUR })),
    { action: 'append', reason: 'critical_low', bypassCooldown: true },
  );
  assert.deepEqual(
    decideBleV2Refresh(input({ remaining: 50, fetchedAtMs: NOW - HOUR })),
    { action: 'none', reason: 'cooldown', bypassCooldown: false },
  );
});

test('priority 7: 12h cooldown blocks low watermark and foreground until elapsed', () => {
  assert.deepEqual(
    decideBleV2Refresh(input({ remaining: 80, fetchedAtMs: NOW - 11 * HOUR })),
    { action: 'none', reason: 'cooldown', bypassCooldown: false },
  );
  assert.deepEqual(
    decideBleV2Refresh(input({ remaining: 80, fetchedAtMs: NOW - 12 * HOUR })),
    { action: 'append', reason: 'low_watermark', bypassCooldown: false },
  );
  assert.deepEqual(
    decideBleV2Refresh(input({ remaining: 250, fetchedAtMs: NOW - HOUR, trigger: 'proximity_online' })),
    { action: 'none', reason: 'cooldown', bypassCooldown: false },
  );
});

test('priority 8: >72h stale refresh replaces when idle and defers/degrades during write', () => {
  const stale = NOW - 73 * HOUR;
  assert.deepEqual(
    decideBleV2Refresh(input({ fetchedAtMs: stale, remaining: 250 })),
    { action: 'replace', reason: 'stale_72h', bypassCooldown: false },
  );
  assert.deepEqual(
    decideBleV2Refresh(input({ fetchedAtMs: null, remaining: 250 })),
    { action: 'replace', reason: 'stale_72h', bypassCooldown: false },
  );
  assert.deepEqual(
    decideBleV2Refresh(input({ fetchedAtMs: stale, remaining: 250, hasInFlightBleWrite: true })),
    { action: 'none', reason: 'in_flight_write', bypassCooldown: false },
  );
  assert.deepEqual(
    decideBleV2Refresh(input({ fetchedAtMs: stale, remaining: 80, hasInFlightBleWrite: true })),
    { action: 'append', reason: 'low_watermark', bypassCooldown: false },
  );
  assert.deepEqual(
    decideBleV2Refresh(input({
      fetchedAtMs: stale, remaining: 150, hasInFlightBleWrite: true, offlineConsumedSinceRefresh: true,
    })),
    { action: 'append', reason: 'offline_consumed', bypassCooldown: false },
  );
  assert.deepEqual(
    decideBleV2Refresh(input({
      fetchedAtMs: stale, remaining: 250, hasInFlightBleWrite: true, offlineConsumedSinceRefresh: true,
    })),
    { action: 'append', reason: 'offline_consumed', bypassCooldown: false },
  );
  assert.deepEqual(
    decideBleV2Refresh(input({ fetchedAtMs: NOW - 72 * HOUR, remaining: 250 })),
    { action: 'none', reason: 'fresh', bypassCooldown: false },
  );
});

test('priority 9: offline consumption triggers append on reconnect for <200 or >24h age', () => {
  assert.deepEqual(
    decideBleV2Refresh(input({ remaining: 199, fetchedAtMs: NOW - 13 * HOUR, offlineConsumedSinceRefresh: true })),
    { action: 'append', reason: 'offline_consumed', bypassCooldown: false },
  );
  assert.deepEqual(
    decideBleV2Refresh(input({ remaining: 250, fetchedAtMs: NOW - 25 * HOUR, offlineConsumedSinceRefresh: true })),
    { action: 'append', reason: 'offline_consumed', bypassCooldown: false },
  );
  assert.deepEqual(
    decideBleV2Refresh(input({ remaining: 250, fetchedAtMs: NOW - 13 * HOUR, offlineConsumedSinceRefresh: true })),
    { action: 'none', reason: 'fresh', bypassCooldown: false },
  );
  assert.deepEqual(
    decideBleV2Refresh(input({ remaining: 150, fetchedAtMs: NOW - 2 * HOUR, offlineConsumedSinceRefresh: true })),
    { action: 'none', reason: 'cooldown', bypassCooldown: false },
  );
});

test('priority 10: low watermark < 100 appends after cooldown', () => {
  assert.deepEqual(
    decideBleV2Refresh(input({ remaining: 99, fetchedAtMs: NOW - 13 * HOUR })),
    { action: 'append', reason: 'low_watermark', bypassCooldown: false },
  );
  assert.deepEqual(
    decideBleV2Refresh(input({ remaining: 100, fetchedAtMs: NOW - 13 * HOUR })),
    { action: 'none', reason: 'fresh', bypassCooldown: false },
  );
});

test('priority 11: fresh material stays idle for all non-manual triggers', () => {
  const triggers: BleV2RefreshTrigger[] = [
    'cold_start', 'network_online', 'foreground', 'proximity_online', 'rejection',
  ];
  for (const trigger of triggers) {
    assert.deepEqual(
      decideBleV2Refresh(input({ trigger, remaining: 250, fetchedAtMs: NOW - 13 * HOUR })),
      { action: 'none', reason: 'fresh', bypassCooldown: false },
    );
  }
});
