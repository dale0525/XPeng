/**
 * 远程启动窗口（P0a 契约前置）：纯函数状态机 + store 工厂 + 主题色板。
 *
 * 这一组是 Batch 1 UI 的契约：倒计时换算、事件表、持久化分桶、调试接缝与色板
 * 对比度都在这里钉死，UI 层只负责订阅与渲染。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DARK_COLORS, LIGHT_COLORS } from '../apps/mobile/src/core/colors.ts';
import {
  StorageKey,
  remoteStartExpiresAtKey,
} from '../apps/mobile/src/core/storage-keys.ts';
import {
  REMOTE_START_MAX_SEC,
  REMOTE_START_SEGMENTS,
  REMOTE_START_WARNING_SEC,
  REMOTE_START_WINDOW_MS,
  availabilityMessage,
  bannerVisible,
  formatMMSS,
  litSegments,
  phaseOf,
  reduceWindow,
  remainingSec,
  remoteStartAvailability,
  restoreWindow,
  type RemoteStartState,
} from '../apps/mobile/src/core/remote-start.ts';
import {
  createRemoteStartStore,
  remoteStartStore,
  type RemoteStartSnapshot,
  type RemoteStartStorage,
} from '../apps/mobile/src/core/remote-start-store.ts';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const APP = join(ROOT, 'apps/mobile');

const NOW = 1_700_000_000_000;
const W = REMOTE_START_WINDOW_MS;
const VIN_A = 'LDC61A2A1NG123456';
const VIN_B = 'LDC61A2A1NG654321';

// ── 常量契约 ──────────────────────────────────────────────────────────────────

test('window constants match the contract', () => {
  assert.equal(REMOTE_START_WINDOW_MS, 120_000);
  assert.equal(REMOTE_START_WARNING_SEC, 30);
  assert.equal(REMOTE_START_SEGMENTS, 24);
  assert.equal(REMOTE_START_MAX_SEC, 120);
});

// ── 时间换算 ──────────────────────────────────────────────────────────────────

test('remainingSec clamps to 0..120 and never produces NaN', () => {
  assert.equal(remainingSec(NOW + 120_000, NOW), 120);
  assert.equal(remainingSec(NOW + 31_000, NOW), 31);
  assert.equal(remainingSec(NOW + 30_000, NOW), 30);
  assert.equal(remainingSec(NOW + 25_000, NOW), 25);
  assert.equal(remainingSec(NOW + 5_000, NOW), 5);
  assert.equal(remainingSec(NOW + 1_000, NOW), 1);
  // 不足 1 秒向上取整成 1：窗口还开着就不能显示 0 秒。
  assert.equal(remainingSec(NOW + 500, NOW), 1);
  assert.equal(remainingSec(NOW + 120_000 - 1, NOW), 120);
  assert.equal(remainingSec(NOW, NOW), 0);
  assert.equal(remainingSec(NOW - 1_000, NOW), 0);
  assert.equal(remainingSec(NOW - 999_999, NOW), 0);
  // 超界钳到 120（时钟回拨/持久化被改大都不能显示 02:05）。
  assert.equal(remainingSec(NOW + 999_999, NOW), 120);
  for (const bad of [null, NaN, Infinity, -Infinity]) {
    assert.equal(remainingSec(bad, NOW), 0, `expiresAt=${String(bad)} 必须按 0`);
  }
  assert.equal(remainingSec(NOW + 60_000, NaN), 0, '时钟非有限必须按 0，不能产出 NaN');
});

test('formatMMSS formats 120 -> 02:00, 108 -> 01:48 and clamps bad input to 00:00', () => {
  assert.equal(formatMMSS(120), '02:00');
  assert.equal(formatMMSS(108), '01:48');
  assert.equal(formatMMSS(60), '01:00');
  assert.equal(formatMMSS(59), '00:59');
  assert.equal(formatMMSS(5), '00:05');
  assert.equal(formatMMSS(1), '00:01');
  assert.equal(formatMMSS(0), '00:00');
  assert.equal(formatMMSS(-1), '00:00');
  assert.equal(formatMMSS(-120), '00:00');
  for (const bad of [NaN, Infinity, -Infinity]) {
    assert.equal(formatMMSS(bad), '00:00', `sec=${String(bad)} 必须按 00:00`);
  }
});

test('phaseOf switches to warning at 30 seconds or below', () => {
  assert.equal(phaseOf(120), 'normal');
  assert.equal(phaseOf(31), 'normal');
  assert.equal(phaseOf(30), 'warning');
  assert.equal(phaseOf(25), 'warning');
  assert.equal(phaseOf(1), 'warning');
  assert.equal(phaseOf(0), 'warning');
});

test('litSegments lights ceil(sec / 5) segments, clamped to 0..24', () => {
  assert.equal(litSegments(120), 24);
  assert.equal(litSegments(119), 24);
  assert.equal(litSegments(116), 24);
  assert.equal(litSegments(115), 23);
  assert.equal(litSegments(31), 7);
  assert.equal(litSegments(30), 6);
  assert.equal(litSegments(26), 6);
  assert.equal(litSegments(25), 5);
  assert.equal(litSegments(21), 5);
  assert.equal(litSegments(20), 4);
  assert.equal(litSegments(6), 2);
  assert.equal(litSegments(5), 1);
  assert.equal(litSegments(4), 1);
  assert.equal(litSegments(1), 1);
  assert.equal(litSegments(0), 0);
  assert.equal(litSegments(-5), 0);
  assert.equal(litSegments(999), 24);
  for (const bad of [NaN, Infinity, -Infinity]) {
    assert.equal(litSegments(bad), bad === Infinity ? 24 : 0, `sec=${String(bad)}`);
  }
});

test('bannerVisible shows only while there is time left', () => {
  assert.equal(bannerVisible(120), true);
  assert.equal(bannerVisible(1), true);
  assert.equal(bannerVisible(0), false);
  assert.equal(bannerVisible(-1), false);
});

// ── 窗口状态机 ────────────────────────────────────────────────────────────────

const EMPTY: RemoteStartState = { expiresAt: null };
const active = (expiresAt: number): RemoteStartState => ({ expiresAt });

test('reduceWindow: missing telemetry (undefined / null) is a no-op in every state', () => {
  const states: RemoteStartState[] = [EMPTY, active(NOW + 60_000), active(NOW - 1_000)];
  for (const state of states) {
    for (const rss of [undefined, null]) {
      const r = reduceWindow(state, { type: 'telemetry', rss }, NOW);
      assert.deepEqual(r, { state, effect: null }, `state=${JSON.stringify(state)} rss=${String(rss)}`);
    }
  }
});

test('reduceWindow: rss=1 with no active window starts a 120s window', () => {
  const r = reduceWindow(EMPTY, { type: 'telemetry', rss: 1 }, NOW);
  assert.deepEqual(r, { state: { expiresAt: NOW + W }, effect: 'started' });
});

test('reduceWindow: repeated rss=1 never resets an active window', () => {
  const state = active(NOW + 60_000);
  for (const now of [NOW, NOW + 1_000, NOW + 59_999]) {
    const r = reduceWindow(state, { type: 'telemetry', rss: 1 }, now);
    assert.deepEqual(r, { state, effect: null }, `now=+${now - NOW}ms 不得重置窗口`);
  }
});

test('reduceWindow: rss=0 ends an active window early with ended-telemetry', () => {
  const r = reduceWindow(active(NOW + 60_000), { type: 'telemetry', rss: 0 }, NOW);
  assert.deepEqual(r, { state: { expiresAt: null }, effect: 'ended-telemetry' });
});

test('reduceWindow: rss=0 with no window is a no-op', () => {
  const r = reduceWindow(EMPTY, { type: 'telemetry', rss: 0 }, NOW);
  assert.deepEqual(r, { state: EMPTY, effect: null });
  // 幂等：窗口已经结束，再收到 0 不再报 effect。
  assert.deepEqual(reduceWindow({ expiresAt: null }, { type: 'telemetry', rss: 0 }, NOW + 1_000), {
    state: EMPTY,
    effect: null,
  });
});

test('reduceWindow: expired window + rss=1 opens a fresh window (started)', () => {
  // 到期边界（expiresAt === now）已算过期。
  const atBoundary = reduceWindow(active(NOW), { type: 'telemetry', rss: 1 }, NOW);
  assert.deepEqual(atBoundary, { state: { expiresAt: NOW + W }, effect: 'started' });
  const longExpired = reduceWindow(active(NOW - 5_000), { type: 'telemetry', rss: 1 }, NOW);
  assert.deepEqual(longExpired, { state: { expiresAt: NOW + W }, effect: 'started' });
});

test('reduceWindow: expired window + rss=0 clears silently as cleared-stale', () => {
  for (const expiresAt of [NOW, NOW - 5_000]) {
    const r = reduceWindow(active(expiresAt), { type: 'telemetry', rss: 0 }, NOW);
    assert.deepEqual(r, { state: { expiresAt: null }, effect: 'cleared-stale' });
  }
});

test('reduceWindow: tick before expiry is a no-op, tick at/after expiry reports ended-expired', () => {
  const state = active(NOW + 1_000);
  assert.deepEqual(reduceWindow(state, { type: 'tick' }, NOW), { state, effect: null });
  assert.deepEqual(reduceWindow(state, { type: 'tick' }, NOW + 999), { state, effect: null });
  for (const now of [NOW + 1_000, NOW + 2_000]) {
    assert.deepEqual(reduceWindow(state, { type: 'tick' }, now), {
      state: { expiresAt: null },
      effect: 'ended-expired',
    });
  }
  // 幂等：已经清空后再 tick 不再报 ended-expired。
  assert.deepEqual(reduceWindow(EMPTY, { type: 'tick' }, NOW + 3_000), { state: EMPTY, effect: null });
});

test('reduceWindow: resume keeps an active window and reports ended-expired after expiry', () => {
  const state = active(NOW + 10_000);
  assert.deepEqual(reduceWindow(state, { type: 'resume' }, NOW), { state, effect: null });
  assert.deepEqual(reduceWindow(state, { type: 'resume' }, NOW + 10_000), {
    state: { expiresAt: null },
    effect: 'ended-expired',
  });
  assert.deepEqual(reduceWindow(EMPTY, { type: 'resume' }, NOW), { state: EMPTY, effect: null });
});

test('reduceWindow: unknown rss values (-1 etc.) are ignored, never guessed as 0 or 1', () => {
  for (const rss of [-1, 2, 7, 0.5, NaN]) {
    for (const state of [EMPTY, active(NOW + 60_000), active(NOW - 1_000)]) {
      const r = reduceWindow(state, { type: 'telemetry', rss }, NOW);
      assert.deepEqual(r, { state, effect: null }, `rss=${String(rss)} 不得改状态`);
    }
  }
});

test('reduceWindow: effects are one-shot (same event twice only reports once)', () => {
  let s: RemoteStartState = EMPTY;
  const first = reduceWindow(s, { type: 'telemetry', rss: 1 }, NOW);
  assert.equal(first.effect, 'started');
  s = first.state;
  assert.equal(reduceWindow(s, { type: 'telemetry', rss: 1 }, NOW).effect, null);
  const ended = reduceWindow(s, { type: 'telemetry', rss: 0 }, NOW);
  assert.equal(ended.effect, 'ended-telemetry');
  s = ended.state;
  assert.equal(reduceWindow(s, { type: 'telemetry', rss: 0 }, NOW).effect, null);
});

// ── 冷启动恢复 ────────────────────────────────────────────────────────────────

test('restoreWindow restores only a live window', () => {
  assert.deepEqual(restoreWindow(NOW + 1_000, NOW), {
    state: { expiresAt: NOW + 1_000 },
    effect: null,
  });
});

test('restoreWindow clears stale / corrupt values as cleared-stale', () => {
  for (const expiresAt of [NOW, NOW - 1, NOW - 120_000, NaN, Infinity]) {
    assert.deepEqual(restoreWindow(expiresAt, NOW), {
      state: { expiresAt: null },
      effect: 'cleared-stale',
    });
  }
});

test('restoreWindow with nothing stored is silent', () => {
  assert.deepEqual(restoreWindow(null, NOW), { state: { expiresAt: null }, effect: null });
});

// ── 可用性判定 ────────────────────────────────────────────────────────────────

test('remoteStartAvailability: only an online link with synced status and permission is available', () => {
  assert.deepEqual(remoteStartAvailability({ link: 'online', statusSynced: true }), {
    available: true,
    reason: null,
  });
  assert.deepEqual(
    remoteStartAvailability({ link: 'online', statusSynced: true, permissionsRemoteControl: true }),
    { available: true, reason: null },
  );
});

test('remoteStartAvailability: every non-online LinkState and empty link is offline', () => {
  // CarLink 的 LinkState：'idle' | 'connecting' | 'online' | 'offline'。
  for (const link of ['idle', 'connecting', 'offline', '', 'ONLINE', 'connected']) {
    assert.deepEqual(
      remoteStartAvailability({ link, statusSynced: true }),
      { available: false, reason: 'offline' },
      `link=${link}`,
    );
  }
  // 离线优先于其它原因。
  assert.deepEqual(
    remoteStartAvailability({ link: 'offline', statusSynced: false, permissionsRemoteControl: false }),
    { available: false, reason: 'offline' },
  );
});

test('remoteStartAvailability: unsynced status blocks before permission is considered', () => {
  assert.deepEqual(remoteStartAvailability({ link: 'online', statusSynced: false }), {
    available: false,
    reason: 'unsynced',
  });
  assert.deepEqual(
    remoteStartAvailability({ link: 'online', statusSynced: false, permissionsRemoteControl: false }),
    { available: false, reason: 'unsynced' },
  );
});

test('remoteStartAvailability: explicit false permission is no-permission, undefined does not block', () => {
  assert.deepEqual(
    remoteStartAvailability({ link: 'online', statusSynced: true, permissionsRemoteControl: false }),
    { available: false, reason: 'no-permission' },
  );
  assert.deepEqual(
    remoteStartAvailability({ link: 'online', statusSynced: true, permissionsRemoteControl: undefined }),
    { available: true, reason: null },
  );
});

test('availabilityMessage maps each reason to its user-facing text', () => {
  assert.equal(availabilityMessage('offline'), '车辆离线，暂不可用');
  assert.equal(availabilityMessage('unsynced'), '车辆状态未同步，请稍后重试');
  assert.equal(availabilityMessage('no-permission'), '当前账号无远程控制权限');
  assert.equal(availabilityMessage(null), '');
});

// ── 存储键 ────────────────────────────────────────────────────────────────────

test('storage keys: new keys and per-vin bucket fall back to the base key on empty vin', () => {
  assert.equal(StorageKey.remoteStartExpiresAt, 'vehicle.remoteStartExpiresAt');
  assert.equal(StorageKey.debugSeams, 'debug.seams');
  assert.equal(StorageKey.debugRemoteStartMock, 'debug.remoteStartMock');
  assert.equal(StorageKey.debugRemoteStartOnline, 'debug.remoteStartOnline');

  assert.equal(remoteStartExpiresAtKey(VIN_A), `${StorageKey.remoteStartExpiresAt}.${VIN_A}`);
  assert.equal(remoteStartExpiresAtKey(VIN_B), `${StorageKey.remoteStartExpiresAt}.${VIN_B}`);
  assert.notEqual(remoteStartExpiresAtKey(VIN_A), remoteStartExpiresAtKey(VIN_B));
  assert.equal(remoteStartExpiresAtKey(''), StorageKey.remoteStartExpiresAt);
  assert.equal(remoteStartExpiresAtKey('   '), StorageKey.remoteStartExpiresAt);
  assert.equal(remoteStartExpiresAtKey(null), StorageKey.remoteStartExpiresAt);
  assert.equal(remoteStartExpiresAtKey(undefined), StorageKey.remoteStartExpiresAt);
});

// ── store 工厂 ────────────────────────────────────────────────────────────────

interface MemoryStorage extends RemoteStartStorage {
  data: Map<string, string>;
}

function memoryStorage(initial: Record<string, string> = {}): MemoryStorage {
  const data = new Map<string, string>(Object.entries(initial));
  return {
    data,
    async get(key) {
      return data.has(key) ? data.get(key)! : null;
    },
    async set(key, value) {
      data.set(key, value);
    },
    async remove(key) {
      data.delete(key);
    },
  };
}

/** 落盘是 fire-and-forget：等一轮宏任务让 Promise 链跑完再断言存储。 */
const flush = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

const keyA = remoteStartExpiresAtKey(VIN_A);
const keyB = remoteStartExpiresAtKey(VIN_B);

test('store: snapshot is reference-stable until something actually changes', () => {
  const store = createRemoteStartStore({ storage: memoryStorage() });
  const s1 = store.getSnapshot();
  assert.deepEqual(s1, { vin: null, expiresAt: null, mockOverride: false, mockOnline: null });
  assert.equal(store.getSnapshot(), s1, '未变化时 getSnapshot 必须返回同一引用');

  let calls = 0;
  const unsubscribe = store.subscribe(() => {
    calls += 1;
  });
  store.syncTelemetry(1, VIN_A, NOW);
  assert.equal(calls, 1);
  const s2 = store.getSnapshot();
  assert.notEqual(s2, s1);
  // 无变化的 tick 不通知订阅者。
  store.tick(NOW + 1_000);
  assert.equal(calls, 1);
  unsubscribe();
  store.tick(NOW + W + 1_000);
  assert.equal(calls, 1, '退订后不得再收到通知');
});

test('store: hydrate restores a live window and keeps its persistence', async () => {
  const storage = memoryStorage({
    [keyA]: String(NOW + 60_000),
    [StorageKey.debugRemoteStartMock]: '1',
    [StorageKey.debugRemoteStartOnline]: '1',
  });
  const store = createRemoteStartStore({ storage, now: () => NOW });
  const effect = await store.hydrate(VIN_A, NOW);
  assert.equal(effect, null, '恢复生效窗口是静默的，不弹提示');
  assert.deepEqual(store.getSnapshot(), {
    vin: VIN_A,
    expiresAt: NOW + 60_000,
    mockOverride: true,
    mockOnline: true,
  });
  await flush();
  assert.equal(storage.data.get(keyA), String(NOW + 60_000), '生效窗口不得被删');
  assert.equal(storage.data.get(StorageKey.debugRemoteStartMock), '1');
});

test('store: hydrate clears a stale window silently and removes its persistence', async () => {
  const storage = memoryStorage({
    [keyA]: String(NOW - 1_000),
    [StorageKey.debugRemoteStartMock]: '1',
    [StorageKey.debugRemoteStartOnline]: '0',
  });
  const store = createRemoteStartStore({ storage });
  const effect = await store.hydrate(VIN_A, NOW);
  assert.equal(effect, 'cleared-stale');
  assert.deepEqual(store.getSnapshot(), {
    vin: VIN_A,
    expiresAt: null,
    mockOverride: false,
    mockOnline: false,
  });
  await flush();
  assert.equal(storage.data.has(keyA), false, '陈旧窗口必须删掉');
  assert.equal(storage.data.has(StorageKey.debugRemoteStartMock), false, '模拟标记必须一并删掉');
  assert.equal(storage.data.get(StorageKey.debugRemoteStartOnline), '0', '在线覆盖不属于窗口，保留');
});

test('store: hydrate with nothing stored is silent and leaves no mock flag behind', async () => {
  const storage = memoryStorage({ [StorageKey.debugRemoteStartMock]: '1' });
  const store = createRemoteStartStore({ storage });
  assert.equal(await store.hydrate(VIN_A, NOW), null);
  assert.deepEqual(store.getSnapshot(), {
    vin: VIN_A,
    expiresAt: null,
    mockOverride: false,
    mockOnline: null,
  });
  await flush();
  assert.equal(storage.data.has(StorageKey.debugRemoteStartMock), false, '无窗口的模拟标记是残留，必须清掉');
});

test('store: hydrate treats corrupt persisted values as absent', async () => {
  const storage = memoryStorage({
    [keyA]: 'not-a-number',
    [StorageKey.debugRemoteStartOnline]: 'garbage',
  });
  const store = createRemoteStartStore({ storage });
  const effect = await store.hydrate(VIN_A, NOW);
  assert.equal(effect, null, '损坏的值按「没存过」静默处理，不弹提示');
  assert.equal(store.getSnapshot().expiresAt, null);
  assert.equal(store.getSnapshot().mockOnline, null);
  await flush();
  assert.equal(storage.data.has(keyA), false, '损坏的到期时刻必须删掉，不能留着下次再读');
});

test('store: hydrate survives storage failures by degrading to no window', async () => {
  const broken: RemoteStartStorage = {
    async get() {
      throw new Error('boom');
    },
    async set() {
      throw new Error('boom');
    },
    async remove() {
      throw new Error('boom');
    },
  };
  const store = createRemoteStartStore({ storage: broken });
  assert.equal(await store.hydrate(VIN_A, NOW), null);
  assert.equal(store.getSnapshot().expiresAt, null);
});

test('store: syncTelemetry starts, does not reset, and ends on rss=0 with persistence', async () => {
  const storage = memoryStorage();
  const store = createRemoteStartStore({ storage });

  assert.equal(store.syncTelemetry(undefined, VIN_A, NOW), null);
  assert.equal(store.syncTelemetry(null, VIN_A, NOW), null);
  assert.equal(store.getSnapshot().expiresAt, null);

  assert.equal(store.syncTelemetry(1, VIN_A, NOW), 'started');
  assert.equal(store.getSnapshot().expiresAt, NOW + W);
  assert.equal(store.getSnapshot().vin, VIN_A);
  await flush();
  assert.equal(storage.data.get(keyA), String(NOW + W));

  // 再次 rss=1 不重置。
  assert.equal(store.syncTelemetry(1, VIN_A, NOW + 10_000), null);
  assert.equal(store.getSnapshot().expiresAt, NOW + W);

  assert.equal(store.syncTelemetry(0, VIN_A, NOW + 20_000), 'ended-telemetry');
  assert.equal(store.getSnapshot().expiresAt, null);
  await flush();
  assert.equal(storage.data.has(keyA), false);
});

test('store: syncTelemetry ignores real telemetry while a debug mock window is active', async () => {
  const storage = memoryStorage();
  const store = createRemoteStartStore({ storage });
  await store.hydrate(VIN_A, NOW);
  assert.equal(store.debugInject('start-120', NOW), 'started');
  const mockExpires = store.getSnapshot().expiresAt;
  assert.equal(mockExpires, NOW + W);
  assert.equal(store.getSnapshot().mockOverride, true);

  // 真车的 rss=0 不能把模拟窗口冲掉。
  assert.equal(store.syncTelemetry(0, VIN_A, NOW + 1_000), null);
  assert.equal(store.syncTelemetry(1, VIN_A, NOW + 2_000), null);
  assert.equal(store.getSnapshot().expiresAt, mockExpires);
  assert.equal(store.getSnapshot().mockOverride, true);
  await flush();
  assert.equal(storage.data.get(keyA), String(mockExpires));
  assert.equal(storage.data.get(StorageKey.debugRemoteStartMock), '1');
});

test('store: syncTelemetry ignores real telemetry when debug online override is forced on', () => {
  const storage = memoryStorage();
  const store = createRemoteStartStore({ storage });
  store.setDebugOnline('online');
  assert.equal(store.syncTelemetry(1, VIN_A, NOW), null);
  assert.equal(store.getSnapshot().expiresAt, null);
  assert.equal(storage.data.get(StorageKey.debugRemoteStartOnline), '1');
});

test('store: debugInject kinds persist and return the documented effects', async () => {
  const storage = memoryStorage();
  const store = createRemoteStartStore({ storage });

  assert.equal(store.debugInject('start-120', NOW), 'started');
  assert.equal(store.getSnapshot().expiresAt, NOW + 120_000);
  assert.equal(store.getSnapshot().mockOverride, true);
  await flush();
  assert.equal(
    storage.data.get(remoteStartExpiresAtKey(null)),
    String(NOW + 120_000),
    'vin 为空时落到基础键',
  );
  assert.equal(storage.data.get(StorageKey.debugRemoteStartMock), '1');

  assert.equal(store.debugInject('start-25', NOW), 'started');
  assert.equal(store.getSnapshot().expiresAt, NOW + 25_000);
  await flush();
  assert.equal(storage.data.get(remoteStartExpiresAtKey(null)), String(NOW + 25_000));

  assert.equal(store.debugInject('end', NOW), 'ended-telemetry');
  assert.equal(store.getSnapshot().expiresAt, null);
  assert.equal(store.getSnapshot().mockOverride, false);
  await flush();
  assert.equal(storage.data.has(remoteStartExpiresAtKey(null)), false);
  assert.equal(storage.data.has(StorageKey.debugRemoteStartMock), false);

  // clear 保留 mockOnline，只清窗口与模拟标记。
  store.setDebugOnline('offline');
  store.debugInject('start-120', NOW);
  assert.equal(store.debugInject('clear', NOW), null);
  assert.equal(store.getSnapshot().expiresAt, null);
  assert.equal(store.getSnapshot().mockOverride, false);
  assert.equal(store.getSnapshot().mockOnline, false);
  await flush();
  assert.equal(storage.data.get(StorageKey.debugRemoteStartOnline), '0');
  assert.equal(storage.data.has(remoteStartExpiresAtKey(null)), false);
});

test('store: tick clears an expired window and drops the mock flag with its persistence', async () => {
  const storage = memoryStorage();
  const store = createRemoteStartStore({ storage });
  store.debugInject('start-25', NOW);
  await flush();

  assert.equal(store.tick(NOW + 24_999), null);
  assert.equal(store.getSnapshot().expiresAt, NOW + 25_000);

  assert.equal(store.tick(NOW + 25_000), 'ended-expired');
  assert.deepEqual(store.getSnapshot(), {
    vin: null,
    expiresAt: null,
    mockOverride: false,
    mockOnline: null,
  });
  await flush();
  assert.equal(storage.data.has(remoteStartExpiresAtKey(null)), false);
  assert.equal(storage.data.has(StorageKey.debugRemoteStartMock), false);

  assert.equal(store.tick(NOW + 30_000), null, '清空后再 tick 不再报 effect');
});

test('store: tick on a real (non-mock) window clears persistence too', async () => {
  const storage = memoryStorage();
  const store = createRemoteStartStore({ storage });
  store.syncTelemetry(1, VIN_A, NOW);
  await flush();
  assert.equal(storage.data.get(keyA), String(NOW + W));

  assert.equal(store.tick(NOW + W), 'ended-expired');
  assert.equal(store.getSnapshot().expiresAt, null);
  assert.equal(store.getSnapshot().mockOverride, false);
  await flush();
  assert.equal(storage.data.has(keyA), false);
});

test('store: setDebugOnline writes 1 / 0 / removes and mirrors into snapshot', async () => {
  const storage = memoryStorage();
  const store = createRemoteStartStore({ storage });

  store.setDebugOnline('online');
  assert.equal(store.getSnapshot().mockOnline, true);
  await flush();
  assert.equal(storage.data.get(StorageKey.debugRemoteStartOnline), '1');

  store.setDebugOnline('offline');
  assert.equal(store.getSnapshot().mockOnline, false);
  await flush();
  assert.equal(storage.data.get(StorageKey.debugRemoteStartOnline), '0');

  store.setDebugOnline('auto');
  assert.equal(store.getSnapshot().mockOnline, null);
  await flush();
  assert.equal(storage.data.has(StorageKey.debugRemoteStartOnline), false);
});

test('store: clearMock drops window, mock flag and online override', async () => {
  const storage = memoryStorage();
  const store = createRemoteStartStore({ storage });
  store.syncTelemetry(1, VIN_A, NOW);
  store.debugInject('start-120', NOW);
  store.setDebugOnline('online');
  await flush();

  store.clearMock();
  assert.deepEqual(store.getSnapshot(), {
    vin: VIN_A,
    expiresAt: null,
    mockOverride: false,
    mockOnline: null,
  });
  await flush();
  assert.equal(storage.data.size, 0, '三个持久化键都必须清掉');
});

test('store: windows are bucketed per vin and switching vin never leaks the old window', async () => {
  const storage = memoryStorage();
  const store = createRemoteStartStore({ storage });

  // A 车开窗。
  assert.equal(store.syncTelemetry(1, VIN_A, NOW), 'started');
  assert.equal(store.getSnapshot().vin, VIN_A);
  assert.equal(store.getSnapshot().expiresAt, NOW + W);
  await flush();
  assert.equal(storage.data.get(keyA), String(NOW + W));
  assert.equal(storage.data.has(keyB), false);

  // 切到 B 车：A 的窗口不能跟着 B 显示，A 的持久化保持不动。
  assert.equal(store.syncTelemetry(0, VIN_B, NOW + 1_000), null, 'B 车没有窗口，rss=0 无事发生');
  assert.equal(store.getSnapshot().vin, VIN_B);
  assert.equal(store.getSnapshot().expiresAt, null);
  assert.equal(storage.data.get(keyA), String(NOW + W), 'A 车的持久化不得被 B 车的事件改写');

  // B 车自己的窗口落到自己的桶。
  assert.equal(store.syncTelemetry(1, VIN_B, NOW + 2_000), 'started');
  assert.equal(store.getSnapshot().expiresAt, NOW + 2_000 + W);
  await flush();
  assert.equal(storage.data.get(keyB), String(NOW + 2_000 + W));
  assert.equal(storage.data.get(keyA), String(NOW + W), '两辆车的桶互不串');

  // hydrate B 车读回的是 B 车自己的窗口。
  await store.hydrate(VIN_B, NOW + 3_000);
  assert.equal(store.getSnapshot().expiresAt, NOW + 2_000 + W);
  // hydrate A 车读回 A 车的。
  await store.hydrate(VIN_A, NOW + 3_000);
  assert.equal(store.getSnapshot().vin, VIN_A);
  assert.equal(store.getSnapshot().expiresAt, NOW + W);
});

test('store: switching vin drops an active mock window and its in-memory override', async () => {
  const storage = memoryStorage();
  const store = createRemoteStartStore({ storage });
  store.debugInject('start-120', NOW);
  assert.equal(store.getSnapshot().mockOverride, true);

  store.syncTelemetry(1, VIN_B, NOW + 1_000);
  assert.equal(store.getSnapshot().vin, VIN_B);
  assert.equal(store.getSnapshot().mockOverride, false, '模拟标记属于上一辆车，不能带过来');
  assert.equal(store.getSnapshot().expiresAt, NOW + 1_000 + W);
});

test('store: default singleton is importable in Node and degrades without native storage', async () => {
  // 默认单例不静态 import react-native / native：Node 里取不到原生门面时应静默降级。
  assert.equal(typeof remoteStartStore.getSnapshot, 'function');
  const before: RemoteStartSnapshot = remoteStartStore.getSnapshot();
  assert.equal(await remoteStartStore.hydrate(null, NOW), null);
  assert.deepEqual(remoteStartStore.getSnapshot(), {
    vin: null,
    expiresAt: null,
    mockOverride: false,
    mockOnline: null,
  });
  assert.equal(typeof before, 'object');
});

// ── 主题色板 ──────────────────────────────────────────────────────────────────

const NEW_KEYS = [
  'warning',
  'on-warning',
  'warning-container',
  'on-warning-container',
  'remote-start-track',
  'warning-track',
];

function channelLuminance(hex: string): number {
  const value = hex.replace('#', '');
  const channels = [value.slice(0, 2), value.slice(2, 4), value.slice(4, 6)].map((c) => {
    const v = parseInt(c, 16) / 255;
    return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * channels[0] + 0.7152 * channels[1] + 0.0722 * channels[2];
}

function contrast(fg: string, bg: string): number {
  const a = channelLuminance(fg);
  const b = channelLuminance(bg);
  return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
}

test('warning palette keys exist in both themes with the contracted values', () => {
  const expected: Record<string, [string, string]> = {
    warning: ['#B45309', '#F59E0B'],
    'on-warning': ['#FFFFFF', '#161614'],
    'warning-container': ['#FEF3C7', '#3B2809'],
    'on-warning-container': ['#78350F', '#FDE68A'],
    'remote-start-track': ['#DCD8D0', '#4A4842'],
    'warning-track': ['#EED39A', '#5C4314'],
  };
  for (const [key, [light, dark]] of Object.entries(expected)) {
    assert.equal(LIGHT_COLORS[key], light, `LIGHT_COLORS['${key}']`);
    assert.equal(DARK_COLORS[key], dark, `DARK_COLORS['${key}']`);
  }
  // 明暗两套键集合必须完全一致（少一个键暗色下就是无配色）。
  assert.deepEqual(Object.keys(LIGHT_COLORS).sort(), Object.keys(DARK_COLORS).sort());
  for (const key of NEW_KEYS) {
    assert.ok(key in LIGHT_COLORS, `LIGHT_COLORS 缺 ${key}`);
    assert.ok(key in DARK_COLORS, `DARK_COLORS 缺 ${key}`);
  }
});

test('warning text pairs stay readable (>= 4.5:1) in both themes', () => {
  for (const [name, palette] of [
    ['light', LIGHT_COLORS],
    ['dark', DARK_COLORS],
  ] as const) {
    const solid = contrast(palette['on-warning'], palette.warning);
    assert.ok(solid >= 4.5, `${name} on-warning/warning 对比度只有 ${solid.toFixed(2)}:1`);
    const container = contrast(palette['on-warning-container'], palette['warning-container']);
    assert.ok(
      container >= 4.5,
      `${name} on-warning-container/warning-container 对比度只有 ${container.toFixed(2)}:1`,
    );
  }
});

test('warning-track is clearly distinguishable from warning-container in both themes', () => {
  for (const [name, palette] of [
    ['light', LIGHT_COLORS],
    ['dark', DARK_COLORS],
  ] as const) {
    const ratio = contrast(palette['warning-track'], palette['warning-container']);
    assert.ok(
      ratio >= 1.25,
      `${name} warning-track 在 warning-container 上只有 ${ratio.toFixed(2)}:1，进度轨会糊进底色`,
    );
    assert.notEqual(palette['warning-track'], palette['warning-container']);
    assert.notEqual(palette['warning-track'], palette['remote-start-track']);
  }
});

test('AppOnlyTag accent text on surface-container-lowest stays readable (>= 4.5:1)', () => {
  for (const [name, palette] of [
    ['light', LIGHT_COLORS],
    ['dark', DARK_COLORS],
  ] as const) {
    const ratio = contrast(palette['on-primary-container'], palette['surface-container-lowest']);
    assert.ok(ratio >= 4.5, `${name} AppOnlyTag 强调字色对比度只有 ${ratio.toFixed(2)}:1`);
  }
  const source = readFileSync(join(APP, 'src/ui/app-only-tag.tsx'), 'utf8');
  assert.ok(
    source.includes("palette['on-primary-container']"),
    'AppOnlyTag 强调态应使用 on-primary-container 字色（primary 叠浅底仅 ~4.07:1）',
  );
});

test('remote-start-track is visible against the card surface in both themes', () => {
  for (const [name, palette] of [
    ['light', LIGHT_COLORS],
    ['dark', DARK_COLORS],
  ] as const) {
    const ratio = contrast(palette['remote-start-track'], palette.surface);
    // 明色 #DCD8D0 对 surface #F2F0EA 实测 1.25:1（铝面板的浅轨，契约给定值），暗色 1.63:1。
    assert.ok(
      ratio >= 1.2,
      `${name} remote-start-track 对 surface 只有 ${ratio.toFixed(2)}:1，空轨道看不见`,
    );
    assert.notEqual(palette['remote-start-track'], palette.surface);
  }
});

test('colors.ts and tailwind.config.js map the same keys 1:1 with var(--c-*)', () => {
  const colorsSource = readFileSync(join(APP, 'src/core/colors.ts'), 'utf8');
  const paletteKeys = (name: string): string[] => {
    const start = colorsSource.indexOf(`export const ${name}`);
    assert.ok(start > 0, `colors.ts 里找不到 ${name}`);
    const open = colorsSource.indexOf('{', start);
    const end = colorsSource.indexOf('\n};', open);
    const block = colorsSource.slice(open, end);
    return [...block.matchAll(/^\s+'([a-z0-9-]+)':/gm)].map((m) => m[1]);
  };
  const lightKeys = paletteKeys('LIGHT_COLORS');
  const darkKeys = paletteKeys('DARK_COLORS');
  assert.deepEqual(darkKeys, lightKeys, '明暗两套键必须一一对应');
  for (const key of NEW_KEYS) {
    assert.ok(lightKeys.includes(key), `colors.ts 缺 ${key}`);
  }

  const twSource = readFileSync(join(APP, 'tailwind.config.js'), 'utf8');
  const colorsStart = twSource.indexOf('colors: {');
  const colorsEnd = twSource.indexOf('fontFamily: {');
  assert.ok(colorsStart > 0 && colorsEnd > colorsStart, 'tailwind.config.js 结构变了，测试取不到 colors 段');
  const twBlock = twSource.slice(colorsStart, colorsEnd);
  const twMap = new Map<string, string>();
  for (const m of twBlock.matchAll(/^\s+'?([a-z0-9-]+)'?:\s*'(var\(--c-[a-z0-9-]+\))',?\s*$/gm)) {
    twMap.set(m[1], m[2]);
  }

  for (const key of NEW_KEYS) {
    assert.equal(twMap.get(key), `var(--c-${key})`, `tailwind.config.js 缺 ${key} 的 var 映射`);
  }
  assert.deepEqual([...twMap.keys()].sort(), [...lightKeys].sort(), 'colors.ts 与 tailwind 必须一一对应');
  for (const key of lightKeys) {
    assert.equal(twMap.get(key), `var(--c-${key})`, `tailwind 的 ${key} 映射错了`);
  }
});
