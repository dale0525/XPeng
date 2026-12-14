/**
 * 切车/断开时的运行时清理契约（`carLink.switchVehicle` / `disconnect` 用的就是这套）。
 *
 * 每一条被清掉的字段都对应一种真实串车：
 * - `lastStatus` 不留：增量合并会把旧车的锁态/电量留在界面与组件快照里；
 * - `seenPushIds` 不清：新车的真实推送可能因「这个 msg_id 见过」被丢弃；
 * - `ignorePushesUntil` 不清：新车刚推送的变化会被当成过期快照挡掉；
 * - `rtt` / `statusQueryAt` 不清：上一辆车的延迟显示在新车上；
 * - `generation` 不递增：旧车在途连接迟到的回执会写进新车的状态。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  beginGeneration,
  createVehicleRuntime,
  isStale,
  resetForDisconnect,
  resetForSwitch,
} from '../packages/protocol/src/vehicle-runtime.ts';
import type { VehicleStatus } from '../packages/protocol/src/vehicles.ts';

const STATUS = { instant: { door: { driver_door_lock_st: 1 } } } as unknown as VehicleStatus;

function dirtyRuntime() {
  const runtime = createVehicleRuntime();
  runtime.vin = 'LDC61A2A1NG123456';
  runtime.uid = '1234567890';
  runtime.lastStatus = STATUS;
  runtime.seenPushIds.add('msg-1');
  runtime.ignorePushesUntil = Date.now() + 6000;
  runtime.statusQueryAt = Date.now();
  runtime.rtt = 120;
  beginGeneration(runtime);
  return runtime;
}

test('switching clears every per-vehicle field and takes the new identity', () => {
  const runtime = dirtyRuntime();
  const gen = resetForSwitch(runtime, ' LDC61A2A1NG654321 ', '9876543210');

  assert.equal(runtime.vin, 'LDC61A2A1NG654321', 'vin 必须换成新车并去掉首尾空白');
  assert.equal(runtime.uid, '9876543210');
  assert.equal(runtime.lastStatus, null, '旧车状态必须清空');
  assert.equal(runtime.seenPushIds.size, 0, '旧车推送去重表必须清空');
  assert.equal(runtime.ignorePushesUntil, 0, '旧车过期推送窗口必须关闭');
  assert.equal(runtime.statusQueryAt, null);
  assert.equal(runtime.rtt, null);
  assert.equal(gen, 2, '首次连接 1 次 + 切车 1 次');
});

test('any callback holding the previous generation is stale after a switch', () => {
  const runtime = dirtyRuntime();
  const oldGen = runtime.generation;
  const newGen = resetForSwitch(runtime, 'LDC61A2A1NG654321', '1234567890');
  assert.ok(isStale(runtime, oldGen), '旧代次的回调必须被判为过期');
  assert.ok(!isStale(runtime, newGen));
});

test('repeated switches keep bumping the generation (no ABA collision)', () => {
  const runtime = dirtyRuntime();
  const gens = [resetForSwitch(runtime, 'A', '1'), resetForSwitch(runtime, 'B', '1'), resetForSwitch(runtime, 'A', '1')];
  assert.equal(new Set(gens).size, 3);
  assert.ok(gens[0] < gens[1] && gens[1] < gens[2]);
});

test('disconnect clears the identity too, so late messages cannot match anything', () => {
  const runtime = dirtyRuntime();
  const gen = resetForDisconnect(runtime);
  assert.equal(runtime.vin, '');
  assert.equal(runtime.uid, '');
  assert.equal(runtime.lastStatus, null);
  assert.equal(runtime.seenPushIds.size, 0);
  assert.equal(runtime.ignorePushesUntil, 0);
  assert.equal(runtime.rtt, null);
  assert.equal(gen, 2);
});

test('a fresh runtime starts empty and stale-free', () => {
  const runtime = createVehicleRuntime();
  assert.equal(runtime.vin, '');
  assert.equal(runtime.uid, '');
  assert.equal(runtime.lastStatus, null);
  assert.equal(runtime.seenPushIds.size, 0);
  assert.equal(runtime.generation, 0);
  assert.ok(!isStale(runtime, 0));
});

test('switch resets a runtime that still holds a foreign status object identity', () => {
  // 引用同一对象不算「还在」：切换后必须读不到任何状态（组件快照靠它决定显示 —）。
  const runtime = dirtyRuntime();
  const staleRef = runtime.lastStatus;
  resetForSwitch(runtime, 'LDC61A2A1NG654321', '1234567890');
  assert.notEqual(runtime.lastStatus, staleRef);
  assert.equal(runtime.lastStatus, null);
});