/**
 * 方案 1a + 附加 B 的回归与边界单测。
 *
 * 1) 真实日志回放：用 2026-12-20 12:30:48–12:31:56 段（P5 vin=bac90be4，阈值 -85 dBm）的
 *    真实 (rssi, lock, driver_seat) 序列，对比「旧逻辑（无陈旧帧过滤，leaveMs=8 s）」与
 *    「新逻辑（判距层陈旧帧过滤 + leaveMs=5 s）」。旧逻辑要复现现场 51.2 s 的迟到闭锁，
 *    新逻辑要在跌破 -85 dBm 后 6~7 s 内闭锁。
 *
 * 2) 边界：真实手动远程锁车、真实重新坐回主驾，都不得被判为陈旧帧过滤掉。
 * 3) 附加 B：极弱信号云端优先的判定，以及「本轮已走过云端就不再重复云端兜底」。
 *
 * 说明：car.ts / ble.ts 顶层 import 了 react-native，node 下无法加载。这里用生产同一份
 * 纯逻辑（reduceSafetyState / resolveCalibrationLock / ProximityTracker / shouldPreferCloudLock /
 * shouldRunCloudFallback）按 feedProximity 的相同顺序驱动，不复制判距状态机本身。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  ProximityTracker,
  reduceSafetyState,
  resolveCalibrationLock,
  shouldPreferCloudLock,
  shouldRunCloudFallback,
  isContradictoryStaleFrame,
  INITIAL_TRUSTED_SAFETY_STATE,
  IN_CAR_LOCKED_RSSI,
  type ProximityConfig,
  type TrustedSafetyState,
  type ProximityAction,
} from '../packages/protocol/src/proximity.ts';

interface ReplaySample {
  t: number;
  rssi: number;
  lock: boolean | null;
  seat: boolean | null;
}

// 真实日志 12:30:48–12:31:56（每栏来自 `probe: link-rssi` 与 `user vehicle-state` 的实测值，
// lock/seat 按状态推送时点前向保持）。12:30:54 与 12:31:18 附近的 lock=1/seat=1 两次旧快照，
// 是打断离开累积的元凶。t 为相对首样本的毫秒偏移。
const SAMPLES_RAW: Array<{ t: number; rssi: number; lock: number | null; seat: number | null }> = [
  { t: 0, rssi: -51, lock: null, seat: null },
  { t: 1490, rssi: -58, lock: 0, seat: 1 },
  { t: 2990, rssi: -66, lock: 0, seat: 0 },
  { t: 4499, rssi: -61, lock: 0, seat: 0 },
  { t: 5995, rssi: -82, lock: 0, seat: 0 },
  { t: 7521, rssi: -80, lock: 1, seat: 1 },
  { t: 9014, rssi: -82, lock: 1, seat: 1 },
  { t: 10525, rssi: -88, lock: 1, seat: 1 },
  { t: 12041, rssi: -87, lock: 1, seat: 1 },
  { t: 13549, rssi: -87, lock: 1, seat: 1 },
  { t: 15064, rssi: -91, lock: 1, seat: 1 },
  { t: 16562, rssi: -89, lock: 1, seat: 1 },
  { t: 18071, rssi: -92, lock: 1, seat: 1 },
  { t: 19580, rssi: -90, lock: 1, seat: 1 },
  { t: 21083, rssi: -91, lock: 1, seat: 1 },
  { t: 22602, rssi: -92, lock: 1, seat: 1 },
  { t: 24107, rssi: -90, lock: 0, seat: 0 },
  { t: 25605, rssi: -86, lock: 0, seat: 0 },
  { t: 27108, rssi: -90, lock: 0, seat: 0 },
  { t: 28630, rssi: -91, lock: 0, seat: 0 },
  { t: 30125, rssi: -92, lock: 0, seat: 0 },
  { t: 31637, rssi: -93, lock: 1, seat: 1 },
  { t: 33129, rssi: -90, lock: 1, seat: 1 },
  { t: 34627, rssi: -90, lock: 1, seat: 1 },
  { t: 36133, rssi: -93, lock: 1, seat: 1 },
  { t: 37643, rssi: -93, lock: 1, seat: 1 },
  { t: 39151, rssi: -88, lock: 1, seat: 1 },
  { t: 40644, rssi: -91, lock: 1, seat: 1 },
  { t: 42157, rssi: -94, lock: 1, seat: 1 },
  { t: 43667, rssi: -93, lock: 1, seat: 1 },
  { t: 45180, rssi: -95, lock: 1, seat: 1 },
  { t: 46667, rssi: -95, lock: 1, seat: 1 },
  { t: 48173, rssi: -91, lock: 1, seat: 1 },
  { t: 49677, rssi: -92, lock: 1, seat: 1 },
  { t: 51192, rssi: -96, lock: 1, seat: 1 },
  { t: 52694, rssi: -93, lock: 0, seat: 0 },
  { t: 54196, rssi: -95, lock: 0, seat: 0 },
  { t: 55696, rssi: -95, lock: 0, seat: 0 },
  { t: 57192, rssi: -94, lock: 0, seat: 0 },
  { t: 58705, rssi: -97, lock: 0, seat: 0 },
  { t: 60209, rssi: -97, lock: 0, seat: 0 },
  { t: 61720, rssi: -97, lock: 0, seat: 0 },
  { t: 63217, rssi: -97, lock: 0, seat: 0 },
];

const SAMPLES: ReplaySample[] = SAMPLES_RAW.map((s) => ({
  t: s.t,
  rssi: s.rssi,
  lock: s.lock === null ? null : s.lock === 1,
  seat: s.seat === null ? null : s.seat === 1,
}));

const NEAR_RSSI = -85; // 现场标定阈值
const LOCK_TTL_MS = 90_000;
const FIRST_BELOW_85 = (() => {
  const s = SAMPLES.find((x) => x.rssi < NEAR_RSSI);
  return s ? s.t : null;
})()!;

function baseConfig(leaveMs: number): ProximityConfig {
  return { nearRssi: NEAR_RSSI, enterMs: 1500, leaveMs, enterSamples: 3, leaveSamples: 3 };
}

/**
 * 按 feedProximity 的顺序回放一段样本，返回首次 'lock' 触发时刻（ms，相对首样本）。
 * - useStaleGuard=false 模拟旧逻辑：直接把 raw lock 拿来 calibrate。
 * - useStaleGuard=true  模拟新逻辑：先经 reduceSafetyState 归约出可信锁，再 resolveCalibrationLock。
 */
function replay(opts: { leaveMs: number; useStaleGuard: boolean }): number | null {
  const tracker = new ProximityTracker(baseConfig(opts.leaveMs));
  let trusted: TrustedSafetyState = INITIAL_TRUSTED_SAFETY_STATE;
  let lockAt: number | null = null;
  // 真实「车锁状态帧收到的时刻」= 最后一次 lock 值变更的时刻（对应生产中
  // App 每次状态推送更新 vehicleLocked.at）。不要每轮都用 s.t，否则 lock TTL 永不超时。
  let lockChangedAt = 0;
  let prevRawLock: boolean | null | undefined = undefined;
  for (const s of SAMPLES) {
    if (s.lock !== prevRawLock) {
      lockChangedAt = s.t;
      prevRawLock = s.lock;
    }
    if (opts.useStaleGuard) {
      const reduced = reduceSafetyState(
        trusted,
        { locked: s.lock, seated: s.seat, lockedAt: lockChangedAt },
        { trackerUnlocked: tracker.isUnlocked, rssi: s.rssi, now: s.t, inCarRssi: IN_CAR_LOCKED_RSSI },
      );
      trusted = reduced.state;
      const vehicleLocked = trusted.locked === null ? null : { locked: trusted.locked, at: trusted.lockedAt };
      const { locked } = resolveCalibrationLock({
        vehicleLocked,
        lastAction: null,
        nowMs: s.t,
        lockTtlMs: LOCK_TTL_MS,
      });
      tracker.calibrate(locked);
    } else {
      tracker.calibrate(s.lock);
    }
    const action = tracker.push(s.t, s.rssi);
    if (action === 'lock' && lockAt === null) lockAt = s.t;
  }
  return lockAt;
}

test('真实日志回放：旧逻辑（无陈旧帧过滤, leaveMs=8s）复现现场 51.2s 迟到闭锁', () => {
  const oldLockAt = replay({ leaveMs: 8000, useStaleGuard: false });
  assert.ok(oldLockAt !== null, '旧逻辑应在窗口内最终闭锁');
  const deltaMs = oldLockAt! - FIRST_BELOW_85;
  assert.ok(
    deltaMs >= 50_000 && deltaMs <= 52_500,
    `旧逻辑应在跌破 -85 dBm 后约 51.2s 闭锁，实际 ${(deltaMs / 1000).toFixed(2)}s`,
  );
});

test('真实日志回放：新逻辑（判距层陈旧帧过滤 + leaveMs=5s）在跌破 -85 dBm 后 6~7s 内闭锁', () => {
  const newLockAt = replay({ leaveMs: 5000, useStaleGuard: true });
  assert.ok(newLockAt !== null, '新逻辑必须能触发闭锁');
  const deltaMs = newLockAt! - FIRST_BELOW_85;
  assert.ok(
    deltaMs >= 6_000 && deltaMs <= 7_000,
    `新逻辑应在跌破 -85 dBm 后 6~7s 闭锁，实际 ${(deltaMs / 1000).toFixed(2)}s`,
  );
});

test('真实日志回放结果稳定可复现（同一输入两次结果一致且触发点固定）', () => {
  const a = replay({ leaveMs: 5000, useStaleGuard: true });
  const b = replay({ leaveMs: 5000, useStaleGuard: true });
  assert.equal(a, b);
  assert.equal(a, 16_562); // 首次 weak 样本 10525ms（-88）后第 5 个弱样本处（16562ms）触发，落差 6.04s
});

// ── 边界：真实状态变更不得被陈旧帧过滤误伤 ──────────────────────────────────

test('边界：用户走远时用 App/钥匙主动远程锁车（lock=1 但主驾无人）不被过滤', () => {
  // 人已下车：driver_seat=0，仅 lock 变 1；tracker 仍认为车开着、信号很弱。
  const rejected = isContradictoryStaleFrame({
    incomingLocked: true,
    incomingSeated: false,
    trustedSeated: false,
    trackerUnlocked: true,
    rssi: -95,
  });
  assert.equal(rejected, false, '真实远程锁车不得被判为陈旧帧');
  const { state, stale } = reduceSafetyState(
    { locked: false, lockedAt: 0, seated: false },
    { locked: true, seated: false },
    { trackerUnlocked: true, rssi: -95, now: 1_000 },
  );
  assert.equal(stale, false);
  assert.equal(state.locked, true, '真实锁车状态必须被采纳');
});

test('边界：用户真实重新坐回主驾（先开门解锁 lock=0，再落座）不被过滤', () => {
  // 先到 lock=0 的解锁帧：直接采纳。
  const unlock = reduceSafetyState(
    { locked: true, lockedAt: 0, seated: false },
    { locked: false, seated: false },
    { trackerUnlocked: false, rssi: -80, now: 1_000 },
  );
  assert.equal(unlock.stale, false);
  assert.equal(unlock.state.locked, false);
  // 再落座（seat=1，lock 仍 0）：采纳。
  const seat = reduceSafetyState(
    unlock.state,
    { locked: false, seated: true },
    { trackerUnlocked: true, rssi: -82, now: 2_500 },
  );
  assert.equal(seat.stale, false);
  assert.equal(seat.state.seated, true, '真实落座必须被采纳');
});

test('边界：人在车内（lock=1 且信号在车内强度）不判为陈旧帧', () => {
  // 主驾有人、信号 -45（车内强度 >= -60）：物理自洽，不是旧快照。
  assert.equal(
    isContradictoryStaleFrame({
      incomingLocked: true,
      incomingSeated: true,
      trustedSeated: false,
      trackerUnlocked: true,
      rssi: -45,
    }),
    false,
  );
});

test('边界：断链/漏扫 rssi===null 不再放行旧快照（不打断失联闭锁）', () => {
  // 人快步走远断链正靠 9s 失联兜底闭锁时，旧快照 lock=1/seat=1 不能因 rssi=null 被放行。
  assert.equal(
    isContradictoryStaleFrame({
      incomingLocked: true,
      incomingSeated: true,
      trustedSeated: false,
      trackerUnlocked: true,
      rssi: null,
    }),
    true,
    'rssi=null（断链）仍应是陈旧帧：断链不可能在车内，不能把 lock=1 吞成真值',
  );
  // 但真正观测到车内强信号时仍放行。
  assert.equal(
    isContradictoryStaleFrame({
      incomingLocked: true, incomingSeated: true, trustedSeated: false, trackerUnlocked: true, rssi: -50,
    }),
    false,
  );
});

test('边界：重回驾驶座后车内落锁（lock=1/seat=1、信号车内强度）不被过滤', () => {
  // 人重新坐回主驾（先解开→已落座，受信 seated=true），车端随后落锁推来 lock=1/seat=1，
  // 信号仍在车内强度。这是真实状态，不得视为陈旧帧。
  assert.equal(
    isContradictoryStaleFrame({
      incomingLocked: true,
      incomingSeated: true,
      trustedSeated: true, // 已确实坐在主驾
      trackerUnlocked: true,
      rssi: -48,
    }),
    false,
  );
  const { state, stale } = reduceSafetyState(
    { locked: false, lockedAt: 1_000, seated: true },
    { locked: true, seated: true },
    { trackerUnlocked: true, rssi: -48, now: 2_000 },
  );
  assert.equal(stale, false);
  assert.equal(state.locked, true, '重回驾驶座后的真实车内落锁必须被采纳');
  assert.equal(state.seated, true);
});

// ── 附加 B：极弱信号云端优先 + 不重复云端 ─────────────────────────────────

test('shouldPreferCloudLock：仅闭锁且 RSSI ≤ 门限（-90）才云端优先', () => {
  assert.equal(shouldPreferCloudLock({ action: 'lock', rssi: -95 }), true);
  assert.equal(shouldPreferCloudLock({ action: 'lock', rssi: -90 }), true);
  assert.equal(shouldPreferCloudLock({ action: 'lock', rssi: -89 }), false, '未到门限仍蓝牙优先');
  assert.equal(shouldPreferCloudLock({ action: 'lock', rssi: null }), false, 'RSSI 未知不抢云端');
  assert.equal(shouldPreferCloudLock({ action: 'unlock', rssi: -95 }), false, '只对 lock 生效');
});

test('shouldRunCloudFallback：本轮已走过云端就不再重复云端兜底', () => {
  assert.equal(shouldRunCloudFallback({ action: 'lock', cloudAvailable: true, cloudTriedThisRun: false }), true);
  assert.equal(shouldRunCloudFallback({ action: 'lock', cloudAvailable: true, cloudTriedThisRun: true }), false);
  assert.equal(shouldRunCloudFallback({ action: 'lock', cloudAvailable: false, cloudTriedThisRun: false }), false);
  assert.equal(shouldRunCloudFallback({ action: 'unlock', cloudAvailable: true, cloudTriedThisRun: false }), false);
});

/**
 * 编排模型：镜像 runProximityAction / runProximityActionWithRetry 的通道顺序与单次成功守卫，
 * 用生产纯函数决定「云端优先 / 云端兜底」。断言：最终最多成功一次、无 unlock 误动作、
 * 离线（云端失败）时仍走蓝牙兜底。
 */
function simulateLock(input: {
  rssi: number;
  cloudAvailable: boolean;
  cloudOk: boolean;
  bleOk: boolean;
}): { successChannel: 'cloud' | 'ble' | null; cloudCalls: number; bleCalls: number; actions: ProximityAction[] } {
  let successChannel: 'cloud' | 'ble' | null = null;
  let cloudCalls = 0;
  let bleCalls = 0;
  const actions: ProximityAction[] = [];
  let cloudTried = false;

  const tryCloud = (): boolean => {
    if (!input.cloudAvailable) return false;
    cloudCalls += 1;
    return input.cloudOk;
  };
  const tryBle = (): boolean => {
    bleCalls += 1;
    return input.bleOk;
  };

  // 附加 B：极弱信号先云端。
  if (shouldPreferCloudLock({ action: 'lock', rssi: input.rssi }) && input.cloudAvailable) {
    cloudTried = true;
    if (tryCloud()) {
      actions.push('lock');
      return { successChannel: 'cloud', cloudCalls, bleCalls, actions };
    }
  }
  // BLE 兜底（极弱云失败 / 普通强信号）。
  if (tryBle()) {
    actions.push('lock');
    return { successChannel: 'ble', cloudCalls, bleCalls, actions };
  }
  // BLE 失败后云端兜底（本轮未试过云端时）。
  if (shouldRunCloudFallback({ action: 'lock', cloudAvailable: input.cloudAvailable, cloudTriedThisRun: cloudTried })) {
    if (tryCloud()) {
      actions.push('lock');
      return { successChannel: 'cloud', cloudCalls, bleCalls, actions };
    }
  }
  return { successChannel: null, cloudCalls, bleCalls, actions };
}

test('附加B 编排：极弱信号 + 云端可用 → 只走云端成功，蓝牙一次都不试（省 ~1.7s 超时）', () => {
  const r = simulateLock({ rssi: -97, cloudAvailable: true, cloudOk: true, bleOk: true });
  assert.equal(r.successChannel, 'cloud');
  assert.equal(r.cloudCalls, 1);
  assert.equal(r.bleCalls, 0, '云端先成功就不该再碰蓝牙');
  assert.deepEqual(r.actions, ['lock'], '最终只锁一次，不重复');
});

test('附加B 编排：极弱信号 + 云端失败（无网/地库）→ 蓝牙兜底成功', () => {
  const r = simulateLock({ rssi: -95, cloudAvailable: true, cloudOk: false, bleOk: true });
  assert.equal(r.successChannel, 'ble');
  assert.equal(r.cloudCalls, 1);
  assert.equal(r.bleCalls, 1);
  assert.deepEqual(r.actions, ['lock']);
});

test('附加B 编排：极弱信号 + 云端离线 + 蓝牙也失败 → 不重复云端、最终不误报成功', () => {
  const r = simulateLock({ rssi: -95, cloudAvailable: false, cloudOk: false, bleOk: false });
  assert.equal(r.successChannel, null, '两条通道都失败时不得误报成功');
  assert.equal(r.cloudCalls, 0, '云端不可用时不发云端');
  assert.deepEqual(r.actions, []);
});

test('附加B 编排：强信号 + 蓝牙失败 → 仍走云端兜底（保留既有兜底能力）', () => {
  const r = simulateLock({ rssi: -70, cloudAvailable: true, cloudOk: true, bleOk: false });
  assert.equal(r.successChannel, 'cloud');
  assert.equal(r.bleCalls, 1, '强信号先试蓝牙');
  assert.equal(r.cloudCalls, 1, '蓝牙失败后走云端兜底');
  assert.deepEqual(r.actions, ['lock']);
});
