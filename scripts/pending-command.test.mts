/**
 * 通用防闪回与状态确认状态机（Spec §1.3）。
 *
 * 这里只测纯函数边界：`reducePending` / `displayValueFor` / `createPendingState`
 * 以及 `vehicle-runtime` 的切车清理契约。所有期望值来自 Spec 文案与判据，不重算实现。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  DELAYED_READS_MS,
  PENDING_WINDOW_MS,
  createPendingState,
  displayValueFor,
  reducePending,
  type PendingEntry,
  type PendingState,
  type PendingTransition,
} from '../packages/protocol/src/pending-command.ts';
import {
  createVehicleRuntime,
  resetForDisconnect,
  resetForSwitch,
} from '../packages/protocol/src/vehicle-runtime.ts';
import type { VehicleStatus } from '../packages/protocol/src/vehicles.ts';

const ISSUED_AT = 1_000;
const PENDING_UNTIL = ISSUED_AT + PENDING_WINDOW_MS;

function statusWith(path: string, value: number | undefined): VehicleStatus {
  const root: Record<string, unknown> = {};
  const parts = path.split('.');
  let cur = root;
  for (let i = 0; i < parts.length - 1; i++) {
    const next: Record<string, unknown> = {};
    cur[parts[i]] = next;
    cur = next;
  }
  if (value !== undefined) cur[parts[parts.length - 1]] = value;
  return root as unknown as VehicleStatus;
}

function readback(overrides: Partial<PendingEntry> = {}): PendingEntry {
  return {
    key: 'seat.driver.heat',
    commandId: 'cmd-1',
    capability: 'frontSeatHeat',
    kind: 'readback',
    field: 'instant.seat.driver_seat_heat',
    expected: 2,
    prior: 0,
    issuedAt: ISSUED_AT,
    pendingUntil: PENDING_UNTIL,
    ...overrides,
  };
}

function issue(entry: PendingEntry, state: PendingState = createPendingState()) {
  return reducePending(state, { type: 'issued', entry });
}

test('常量按 Spec：55 秒窗口与 8/30/56 秒延迟回读', () => {
  assert.equal(PENDING_WINDOW_MS, 55_000);
  assert.deepEqual([...DELAYED_READS_MS], [8_000, 30_000, 56_000]);
});

test('乐观态窗口内旧值推送不回写，且入参 state 不被修改', () => {
  const { state, transitions } = issue(readback({ expected: 2, prior: 0 }));
  assert.deepEqual(transitions, []);
  assert.equal(state.entries['seat.driver.heat']?.expected, 2);

  const frozenBefore = structuredClone(state);
  const result = reducePending(state, {
    type: 'status',
    status: statusWith('instant.seat.driver_seat_heat', 0),
    now: 5_000,
  });

  assert.deepEqual(result.transitions, []);
  assert.equal(result.state.entries['seat.driver.heat']?.commandId, 'cmd-1');
  assert.deepEqual(state, frozenBefore, 'reducePending 不得修改入参 state');
  assert.deepEqual(
    displayValueFor(result.state, 'seat.driver.heat', 'instant.seat.driver_seat_heat', 0),
    { value: 2, pending: true, expected: 2 },
    '窗口内必须展示乐观期望值，而不是旧回读 0',
  );
});

test('回读匹配后确认生效并清除乐观态', () => {
  const { state } = issue(readback({ expected: 2, prior: 0 }));
  const result = reducePending(state, {
    type: 'status',
    status: statusWith('instant.seat.driver_seat_heat', 2),
    now: 9_000,
  });

  assert.equal(result.transitions.length, 1);
  const t = result.transitions[0];
  assert.equal(t.key, 'seat.driver.heat');
  assert.equal(t.commandId, 'cmd-1');
  assert.equal(t.capability, 'frontSeatHeat');
  assert.equal(t.outcome, 'confirmed');
  assert.equal(t.text, '已确认生效');
  assert.equal(t.diff, undefined, '回读与期望一致时不带 diff');
  assert.deepEqual(result.state.entries, {});
  assert.deepEqual(
    displayValueFor(result.state, 'seat.driver.heat', 'instant.seat.driver_seat_heat', 2),
    { value: 2, pending: false },
  );
});

test('座椅档位兼容：期望 1/2/3 时回读 >0 即确认，0 档必须回读 ===0', () => {
  for (const [expected, read] of [[1, 1], [1, 3], [2, 1], [3, 2], [3, 3]] as const) {
    const { state } = issue(readback({ expected, prior: 0 }));
    const result = reducePending(state, {
      type: 'status',
      status: statusWith('instant.seat.driver_seat_heat', read),
      now: 11_000,
    });
    assert.equal(result.transitions[0]?.outcome, 'confirmed', `expect=${expected} read=${read}`);
    assert.deepEqual(result.state.entries, {});
  }

  // 期望开但回读 0：不确认、不闪回。
  const onState = issue(readback({ expected: 2, prior: 0 })).state;
  const stillOn = reducePending(onState, {
    type: 'status',
    status: statusWith('instant.seat.driver_seat_heat', 0),
    now: 11_000,
  });
  assert.deepEqual(stillOn.transitions, []);
  assert.ok(stillOn.state.entries['seat.driver.heat']);

  // 期望关（0）且回读 0：确认。
  const offState = issue(readback({ expected: 0, prior: 2 })).state;
  const off = reducePending(offState, {
    type: 'status',
    status: statusWith('instant.seat.driver_seat_heat', 0),
    now: 11_000,
  });
  assert.equal(off.transitions[0]?.outcome, 'confirmed');
  assert.equal(off.transitions[0]?.diff, undefined);

  // 期望关但回读仍非 0：保持 pending。
  const offState2 = issue(readback({ expected: 0, prior: 2 })).state;
  const stillOff = reducePending(offState2, {
    type: 'status',
    status: statusWith('instant.seat.driver_seat_heat', 1),
    now: 11_000,
  });
  assert.deepEqual(stillOff.transitions, []);
  assert.ok(stillOff.state.entries['seat.driver.heat']);
});

test('档位差异确认时带 diff（字段、期望、真实值、耗时秒）', () => {
  const { state } = issue(readback({ expected: 3, prior: 0, issuedAt: 1_000, pendingUntil: PENDING_UNTIL }));
  const result = reducePending(state, {
    type: 'status',
    status: statusWith('instant.seat.driver_seat_heat', 1),
    now: 11_000,
  });

  assert.equal(result.transitions[0]?.outcome, 'confirmed');
  assert.equal(result.transitions[0]?.text, '已确认生效');
  assert.deepEqual(result.transitions[0]?.diff, {
    field: 'instant.seat.driver_seat_heat',
    expect: 3,
    read: 1,
    elapsedSec: 10,
  });
  // 确认后采用真实回读值，不再保留乐观期望值。
  assert.deepEqual(
    displayValueFor(result.state, 'seat.driver.heat', 'instant.seat.driver_seat_heat', 1),
    { value: 1, pending: false },
  );
});

test('点路径缺失时不确认也不崩，保持 pending', () => {
  const { state } = issue(readback());
  const result = reducePending(state, {
    type: 'status',
    status: {} as VehicleStatus,
    now: 5_000,
  });
  assert.deepEqual(result.transitions, []);
  assert.ok(result.state.entries['seat.driver.heat']);
});

test('除霜共用字段：prior === expected 时降级为 receipt-only，ok 回执即确认', () => {
  const entry = readback({
    key: 'hvac.defrostFront',
    commandId: 'cmd-defrost',
    capability: 'frontDeforest',
    field: 'instant.hvac.hvac_defrost',
    expected: 1,
    prior: 1,
  });
  const { state } = issue(entry);
  // issued 不改变调用方给的 kind。
  assert.equal(state.entries['hvac.defrostFront']?.kind, 'readback');

  // 降级后不再等状态回读。
  const afterStatus = reducePending(state, {
    type: 'status',
    status: statusWith('instant.hvac.hvac_defrost', 0),
    now: 5_000,
  });
  assert.deepEqual(afterStatus.transitions, []);
  assert.ok(afterStatus.state.entries['hvac.defrostFront']);

  const result = reducePending(afterStatus.state, {
    type: 'receipt',
    key: 'hvac.defrostFront',
    ok: true,
    now: 6_000,
  });
  assert.equal(result.transitions.length, 1);
  assert.equal(result.transitions[0]?.outcome, 'confirmed');
  assert.equal(result.transitions[0]?.text, '指令已下发（共用状态位，仅回执确认）');
  assert.deepEqual(result.state.entries, {});
});

test('除霜共用字段：prior !== expected 时仍按 readback 等状态匹配', () => {
  const { state } = issue(
    readback({
      key: 'hvac.defrostFront',
      field: 'instant.hvac.hvac_defrost',
      expected: 1,
      prior: 0,
    }),
  );
  const receipt = reducePending(state, { type: 'receipt', key: 'hvac.defrostFront', ok: true, now: 2_000 });
  assert.deepEqual(receipt.transitions, []);
  assert.ok(receipt.state.entries['hvac.defrostFront']);

  const result = reducePending(receipt.state, {
    type: 'status',
    status: statusWith('instant.hvac.hvac_defrost', 1),
    now: 8_000,
  });
  assert.equal(result.transitions[0]?.outcome, 'confirmed');
  assert.equal(result.transitions[0]?.text, '已确认生效');
});

test('receipt-only：ok 回执即时确认且不伪造常驻态，失败回执按拒收处理', () => {
  const entry = readback({
    key: 'steering.heatOn',
    commandId: 'cmd-steer',
    capability: 'steeringHeat',
    kind: 'receipt-only',
    field: undefined,
    expected: undefined,
    prior: undefined,
  });
  const { state } = issue(entry);

  const status = reducePending(state, {
    type: 'status',
    status: statusWith('instant.seat.driver_seat_heat', 0),
    now: 2_000,
  });
  assert.deepEqual(status.transitions, []);
  assert.ok(status.state.entries['steering.heatOn']);

  const ok = reducePending(status.state, { type: 'receipt', key: 'steering.heatOn', ok: true, now: 3_000 });
  assert.equal(ok.transitions.length, 1);
  assert.equal(ok.transitions[0]?.outcome, 'confirmed');
  assert.equal(ok.transitions[0]?.text, '指令已下发（无状态回读）');
  assert.deepEqual(ok.state.entries, {});

  const failed = reducePending(state, {
    type: 'receipt',
    key: 'steering.heatOn',
    ok: false,
    code: 400,
    msg: '车辆不支持方向盘加热',
    now: 3_000,
  });
  assert.equal(failed.transitions[0]?.outcome, 'failed');
  assert.equal(failed.transitions[0]?.text, '车辆不支持方向盘加热');
  assert.deepEqual(failed.state.entries, {});
});

test('readback 的 ok 回执只表示受理，保持 pending 直到回读或超时', () => {
  const { state } = issue(readback());
  const result = reducePending(state, { type: 'receipt', key: 'seat.driver.heat', ok: true, now: 2_000 });
  assert.deepEqual(result.transitions, []);
  assert.ok(result.state.entries['seat.driver.heat']);
});

test('拒收回滚：立刻清除 pending 并回退到上一已知值，缺省文案用中文通用提示', () => {
  const { state } = issue(readback({ expected: 2, prior: 1 }));
  const result = reducePending(state, {
    type: 'receipt',
    key: 'seat.driver.heat',
    ok: false,
    code: 500,
    msg: '座椅加热不可用',
    now: 2_000,
  });

  assert.equal(result.transitions.length, 1);
  assert.equal(result.transitions[0]?.outcome, 'failed');
  assert.equal(result.transitions[0]?.text, '座椅加热不可用');
  assert.deepEqual(result.state.entries, {});
  assert.deepEqual(
    displayValueFor(result.state, 'seat.driver.heat', 'instant.seat.driver_seat_heat', 1),
    { value: 1, pending: false },
    '拒收后必须回到真实回读值（上一已知状态）',
  );

  const noMsg = reducePending(state, { type: 'receipt', key: 'seat.driver.heat', ok: false, now: 2_000 });
  assert.equal(noMsg.transitions[0]?.text, '指令被车辆拒绝，请稍后重试');
});

test('55 秒超时：tick 清除乐观态并诚实提示未检测到变化', () => {
  const { state } = issue(readback({ expected: 2, prior: 0, issuedAt: ISSUED_AT, pendingUntil: PENDING_UNTIL }));

  const before = reducePending(state, { type: 'tick', now: PENDING_UNTIL - 1 });
  assert.deepEqual(before.transitions, []);
  assert.ok(before.state.entries['seat.driver.heat']);

  const at = reducePending(before.state, { type: 'tick', now: PENDING_UNTIL });
  assert.equal(at.transitions.length, 1);
  assert.equal(at.transitions[0]?.outcome, 'unconfirmed');
  assert.equal(at.transitions[0]?.text, '指令已下发，但未检测到状态变化，可导出日志反馈');
  assert.deepEqual(at.state.entries, {});
  assert.deepEqual(
    displayValueFor(at.state, 'seat.driver.heat', 'instant.seat.driver_seat_heat', 0),
    { value: 0, pending: false },
    '超时后不再返回乐观值，采用真实回读值',
  );
});

test('reset 清空全部 pending 且不产生 transition', () => {
  let state = issue(readback({ key: 'a', commandId: 'c1' })).state;
  state = issue(readback({ key: 'b', commandId: 'c2' }), state).state;
  const result = reducePending(state, { type: 'reset' });
  assert.deepEqual(result.transitions, []);
  assert.deepEqual(result.state.entries, {});
  assert.deepEqual(Object.keys(state.entries).sort(), ['a', 'b'], 'reset 不得修改入参');
});

test('同 key 新指令覆盖旧 pending，后续回执按新条目结算', () => {
  let state = issue(readback({ key: 'seat.driver.heat', commandId: 'old', expected: 1, prior: 0 })).state;
  const overridden = issue(
    readback({ key: 'seat.driver.heat', commandId: 'new', expected: 3, prior: 0 }),
    state,
  );
  assert.deepEqual(overridden.transitions, []);
  assert.equal(overridden.state.entries['seat.driver.heat']?.commandId, 'new');
  assert.equal(overridden.state.entries['seat.driver.heat']?.expected, 3);
  assert.equal(Object.keys(overridden.state.entries).length, 1);

  const result = reducePending(overridden.state, {
    type: 'status',
    status: statusWith('instant.seat.driver_seat_heat', 1),
    now: 5_000,
  });
  assert.equal(result.transitions[0]?.commandId, 'new');
  assert.equal(result.transitions[0]?.diff?.expect, 3);
  assert.equal(result.transitions[0]?.diff?.read, 1);
});

test('未知 key 的回执/状态不影响现有 pending', () => {
  const { state } = issue(readback());
  const receipt = reducePending(state, { type: 'receipt', key: 'unknown', ok: false, msg: 'x', now: 2_000 });
  assert.deepEqual(receipt.transitions, []);
  assert.ok(receipt.state.entries['seat.driver.heat']);

  const tick = reducePending(state, { type: 'tick', now: 1_500 });
  assert.deepEqual(tick.transitions, []);
});

test('displayValueFor：字段不匹配或无 pending 时返回真实回读值', () => {
  const { state } = issue(readback({ field: 'instant.seat.driver_seat_heat', expected: 2 }));
  assert.deepEqual(displayValueFor(state, 'seat.driver.heat', 'instant.seat.passenger_seat_heat', 0), {
    value: 0,
    pending: false,
  });
  assert.deepEqual(displayValueFor(createPendingState(), 'seat.driver.heat', 'instant.seat.driver_seat_heat', 0), {
    value: 0,
    pending: false,
  });
  assert.deepEqual(displayValueFor(state, 'seat.driver.heat', 'instant.seat.driver_seat_heat', undefined), {
    value: 2,
    pending: true,
    expected: 2,
  });
});

test('多个 pending 同时存在时只结算匹配项', () => {
  let state = issue(readback({ key: 'seat.driver.heat', field: 'instant.seat.driver_seat_heat', expected: 1 })).state;
  state = issue(
    readback({
      key: 'trunk.open',
      commandId: 'cmd-trunk',
      capability: 'mqttTrunk',
      field: 'instant.door.trunk_ajar_st',
      expected: 1,
      prior: 0,
    }),
    state,
  ).state;

  const status = {
    instant: { seat: { driver_seat_heat: 1 }, door: { trunk_ajar_st: 0 } },
  } as unknown as VehicleStatus;
  const result = reducePending(state, { type: 'status', status, now: 5_000 });
  assert.equal(result.transitions.length, 1);
  assert.equal(result.transitions[0]?.key, 'seat.driver.heat');
  assert.deepEqual(Object.keys(result.state.entries), ['trunk.open']);
});

test('切车与断连清理 vehicle-runtime 中的 pending 状态', () => {
  const runtime = createVehicleRuntime();
  assert.deepEqual(runtime.pending, { entries: {} });

  runtime.pending = issue(readback()).state;
  assert.ok(runtime.pending.entries['seat.driver.heat']);
  resetForSwitch(runtime, 'LDC61A2A1NG654321', '1234567890');
  assert.deepEqual(runtime.pending, { entries: {} }, '切车必须清空 pending，避免旧车乐观态串到新车');

  runtime.pending = issue(readback()).state;
  resetForDisconnect(runtime);
  assert.deepEqual(runtime.pending, { entries: {} }, '断连必须清空 pending');
});
