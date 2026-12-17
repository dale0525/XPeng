import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { NativeTimerScheduler } from '../packages/protocol/src/timers.ts';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

test('native scheduler routes a due event back to its callback exactly once', () => {
  const calls: Array<{ key: string; delayMs: number }> = [];
  const bridge = {
    schedule(key: string, delayMs: number) { calls.push({ key, delayMs }); },
    cancel() {},
  };
  const scheduler = new NativeTimerScheduler(bridge, 't');
  let runs = 0;
  scheduler.schedule(5000, () => { runs += 1; });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].delayMs, 5000);
  scheduler.handleDue(calls[0].key);
  assert.equal(runs, 1);
  // 迟到的重复 due 不能再次触发（原生重复事件/已取消后的事件）。
  scheduler.handleDue(calls[0].key);
  assert.equal(runs, 1);
});

test('cancel removes the timer and ignores its late due event', () => {
  let scheduledKey = '';
  let cancelledKey = '';
  const bridge = {
    schedule(key: string) { scheduledKey = key; },
    cancel(key: string) { cancelledKey = key; },
  };
  const scheduler = new NativeTimerScheduler(bridge, 't');
  let runs = 0;
  const cancel = scheduler.schedule(1000, () => { runs += 1; });
  cancel();
  assert.equal(cancelledKey, scheduledKey, '取消必须把原生计时也删掉，不能只丢回调');
  scheduler.handleDue(scheduledKey);
  assert.equal(runs, 0, '已取消的计时到点后不得执行回调');
});

test('missing or failed native schedule falls back to JS timer so foreground does not regress', async () => {
  const bridge = {
    schedule() { return Promise.reject(new Error('native unavailable')); },
    cancel() {},
  };
  const scheduler = new NativeTimerScheduler(bridge, 't');
  let runs = 0;
  scheduler.schedule(5, () => { runs += 1; });
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(runs, 1, '原生计时失败时必须退回 JS 计时，否则前台超时也失效');
});

test('cancel after fallback clears the JS fallback timer too', async () => {
  const bridge = {
    schedule() { return Promise.reject(new Error('native unavailable')); },
    cancel() {},
  };
  const scheduler = new NativeTimerScheduler(bridge, 't');
  let runs = 0;
  const cancel = scheduler.schedule(5, () => { runs += 1; });
  // 等 fallback 已经挂上，再取消。
  await Promise.resolve();
  await Promise.resolve();
  cancel();
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(runs, 0);
});

test('synchronous native schedule throw falls back to JS timer', async () => {
  const bridge = {
    schedule() { throw new Error('bridge not initialized'); },
    cancel() {},
  };
  const scheduler = new NativeTimerScheduler(bridge, 't');
  let runs = 0;
  scheduler.schedule(5, () => { runs += 1; });
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(runs, 1);
});

test('cancelling before a rejected schedule promise lands does not start a fallback timer', async () => {
  let rejectSchedule!: (e: Error) => void;
  const bridge = {
    schedule() { return new Promise((_resolve, reject) => { rejectSchedule = reject; }); },
    cancel() {},
  };
  const scheduler = new NativeTimerScheduler(bridge, 't');
  let runs = 0;
  const cancel = scheduler.schedule(5, () => { runs += 1; });
  cancel();
  rejectSchedule(new Error('late rejection'));
  await Promise.resolve();
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(runs, 0, '取消后迟到的 schedule reject 不得再挂 fallback');
});

// ── XpengNet isFinite / invalidated 守卫（review 第 2 轮） ──
//
// JS 侧可测：非有限延迟不得入队；取消后不得再触发回调。
// 原生侧私有字段无法从 Node 直测，用源码顺序断言守住回退形态（删守卫即变红）。

test('NativeTimerScheduler never queues NaN or Infinity delays', async () => {
  const schedules: Array<{ key: string; delayMs: number }> = [];
  const bridge = {
    schedule(key: string, delayMs: number) { schedules.push({ key, delayMs }); },
    cancel() {},
  };
  const scheduler = new NativeTimerScheduler(bridge, 't');
  let runs = 0;
  scheduler.schedule(Number.NaN, () => { runs += 1; });
  scheduler.schedule(Number.POSITIVE_INFINITY, () => { runs += 1; });
  assert.equal(schedules.length, 0, 'NaN/Infinity 不得进入原生队列');
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(runs, 0);
});

test('XpengNet scheduleTimer guards isFinite and invalidated, and cleans timers on main thread', () => {
  const src = readFileSync(
    join(ROOT, 'apps/mobile/android/app/src/main/java/com/logiconsole/xpcarinfo/bridge/XpengNetModule.kt'),
    'utf8',
  );
  // 回退形态：删 isFinite 分支会让 NaN.toLong()==0 立即触发；删 invalidated 分支会在
  // invalidate 后继续 emitDeviceEvent；删 remove(key, runnable) 会误删同 key 新计时。
  assert.match(src, /if \(!delayMs\.isFinite\(\)\)/);
  assert.match(src, /@Volatile private var invalidated = false/);
  assert.match(src, /if \(invalidated\) \{ promise\.resolve\(null\); return@post \}/);
  assert.match(src, /namedTimers\.remove\(key, run\)/);
  assert.match(src, /if \(!invalidated && ctx\.hasActiveReactInstance\(\)\)/);
  assert.match(src, /mainHandler\.post \{[\s\S]{0,200}namedTimers\.values\.toList\(\)/,
    'invalidate 的计时器清理必须串行在 mainHandler');
});
