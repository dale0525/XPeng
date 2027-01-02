import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  SCHEDULE_TRIGGER_NOT_DEFAULT_SUPPRESSION_MS,
  ScheduleTriggerExprEvaluator,
  createScheduleTriggerExprEvaluator,
  evaluateTriggerExpr,
} from '../apps/mobile/src/core/schedule-trigger-expr.ts';

const OR_EXPR = {
  type: 'or',
  children: [
    { type: 'external', triggerId: 'ext' },
    { type: 'vehicle.lock', triggerId: 'lock', event: 'lock' },
  ],
};

const AND_EXPR = {
  type: 'and',
  windowMinutes: 10,
  children: [
    { type: 'vehicle.ble', triggerId: 'a', event: 'connected' },
    { type: 'vehicle.lock', triggerId: 'b', event: 'lock' },
  ],
};

test('触发表达式：非法/空树 fail-closed 且不抛异常', () => {
  for (const bad of [
    null,
    undefined,
    '',
    'not-json',
    {},
    { type: 'or', children: [] },
    { type: 'not', child: { type: 'external' } },
    { type: 'or', children: [{ type: 'not', child: { type: 'external' } }] },
    {
      type: 'and',
      windowMinutes: 10,
      children: [{ type: 'not', child: { type: 'external' } }],
    },
    { type: 'time', kind: 'once', time: '07:30' },
    {
      type: 'and',
      windowMinutes: 0,
      children: [{ type: 'external' }, { type: 'vehicle.lock', event: 'lock' }],
    },
  ]) {
    const evaluator = new ScheduleTriggerExprEvaluator(bad);
    assert.equal(evaluator.valid, false);
    const result = evaluator.evaluate({ type: 'external', occurredAt: 1000 });
    assert.equal(result.ok, false);
    assert.equal(result.triggered, false);
    assert.ok(result.errorCode);
  }
  assert.equal(
    evaluateTriggerExpr(OR_EXPR, { type: 'external', occurredAt: 1000 }).triggered,
    true,
  );
});

test('触发表达式：OR 任一分支命中即触发并精确归因 triggerId', () => {
  const evaluator = createScheduleTriggerExprEvaluator(OR_EXPR);
  const external = evaluator.evaluate({ type: 'external', occurredAt: 1000 });
  assert.equal(external.ok, true);
  assert.equal(external.triggered, true);
  assert.equal(external.triggerId, 'ext');
  const lock = evaluator.evaluate({ type: 'vehicle.lock', event: 'lock', occurredAt: 2000 });
  assert.equal(lock.triggered, true);
  assert.equal(lock.triggerId, 'lock');
  const unlock = evaluator.evaluate({ type: 'vehicle.lock', event: 'unlock', occurredAt: 3000 });
  assert.equal(unlock.triggered, false);
  assert.equal(unlock.matched, false);
});

test('触发表达式：AND 1–60 分钟滑动窗消费防连发（A→B→A→B 不重复误触发）', () => {
  const evaluator = new ScheduleTriggerExprEvaluator(AND_EXPR);
  const a1 = evaluator.evaluate({ type: 'vehicle.ble', event: 'connected', occurredAt: 0 });
  assert.equal(a1.triggered, false);
  const b1 = evaluator.evaluate({ type: 'vehicle.lock', event: 'lock', occurredAt: 60_000 });
  assert.equal(b1.triggered, true);
  assert.equal(b1.triggerId, 'b');
  assert.deepEqual(b1.triggerIds, ['a', 'b']);

  // 旧窗口记录已被消费：随后单独的 A / B 不应因旧记录立即连发。
  const a2 = evaluator.evaluate({ type: 'vehicle.ble', event: 'connected', occurredAt: 120_000 });
  assert.equal(a2.triggered, false);
  const b2 = evaluator.evaluate({ type: 'vehicle.lock', event: 'lock', occurredAt: 180_000 });
  assert.equal(b2.triggered, true, '新的一对 A+B 仍可正常触发');
  const extraB = evaluator.evaluate({ type: 'vehicle.lock', event: 'lock', occurredAt: 240_000 });
  assert.equal(extraB.triggered, false, '同窗口剩余记录不得再次连发');
});

test('触发表达式：AND 超窗失效、乱序到达仍按 occurredAt 正确配对', () => {
  const expired = new ScheduleTriggerExprEvaluator(AND_EXPR);
  assert.equal(
    expired.evaluate({ type: 'vehicle.ble', event: 'connected', occurredAt: 0 }).triggered,
    false,
  );
  assert.equal(
    expired.evaluate({
      type: 'vehicle.lock',
      event: 'lock',
      occurredAt: 10 * 60_000 + 1,
    }).triggered,
    false,
  );

  const outOfOrder = new ScheduleTriggerExprEvaluator(AND_EXPR);
  assert.equal(
    outOfOrder.evaluate({ type: 'vehicle.lock', event: 'lock', occurredAt: 5_000 }).triggered,
    false,
  );
  const lateA = outOfOrder.evaluate({
    type: 'vehicle.ble',
    event: 'connected',
    occurredAt: 2_000,
  });
  assert.equal(lateA.triggered, true);
  assert.equal(lateA.triggerId, 'a');
});

test('触发表达式：2 层 OR/AND/NOT 静默抑制期内屏蔽正向触发', () => {
  const nested = {
    type: 'or',
    children: [
      {
        type: 'and',
        windowMinutes: 5,
        children: [
          { type: 'vehicle.ble', triggerId: 'near-ble', event: 'connected' },
          { type: 'vehicle.proximity', triggerId: 'near', event: 'near', maxDistanceM: 50 },
        ],
      },
      { type: 'external', triggerId: 'ext' },
    ],
  };
  const evaluator = new ScheduleTriggerExprEvaluator(nested);
  assert.equal(
    evaluator.evaluate({
      type: 'vehicle.proximity',
      event: 'near',
      distanceM: 100,
      occurredAt: 1_000,
    }).triggered,
    false,
  );
  assert.equal(
    evaluator.evaluate({
      type: 'vehicle.proximity',
      event: 'near',
      distanceM: 20,
      occurredAt: 2_000,
    }).triggered,
    false,
  );
  const combined = evaluator.evaluate({
    type: 'vehicle.ble',
    event: 'connected',
    occurredAt: 3_000,
  });
  assert.equal(combined.triggered, true);
  assert.equal(combined.triggerId, 'near-ble');

  const suppressExpr = {
    type: 'and',
    windowMinutes: 10,
    children: [
      { type: 'external', triggerId: 'ext' },
      { type: 'not', child: { type: 'vehicle.lock', triggerId: 'quiet', event: 'lock' } },
    ],
  };
  const suppressionMs = 5_000;
  const quiet = new ScheduleTriggerExprEvaluator(suppressExpr, {
    notSuppressionMs: suppressionMs,
  });
  const quietEvent = quiet.evaluate({ type: 'vehicle.lock', event: 'lock', occurredAt: 10_000 });
  assert.equal(quietEvent.triggered, false);
  assert.equal(quietEvent.suppressed, true);
  const blocked = quiet.evaluate({ type: 'external', occurredAt: 12_000 });
  assert.equal(blocked.triggered, false);
  assert.equal(blocked.suppressed, true);
  const after = quiet.evaluate({ type: 'external', occurredAt: 10_000 + suppressionMs + 1 });
  assert.equal(after.triggered, true);
  assert.equal(after.triggerId, 'ext');
  assert.equal(
    new ScheduleTriggerExprEvaluator(OR_EXPR, { notSuppressionMs: 0 }).evaluate({
      type: 'external',
      occurredAt: 1,
    }).triggered,
    true,
  );
  assert.equal(SCHEDULE_TRIGGER_NOT_DEFAULT_SUPPRESSION_MS, 600_000);
});

test('触发表达式：phone.battery / vehicle.poll 叶子按阈值比较，reset 清空窗口状态', () => {
  const batteryExpr = {
    type: 'phone.battery',
    triggerId: 'low-battery',
    direction: 'below',
    thresholdPercent: 20,
  };
  const battery = new ScheduleTriggerExprEvaluator(batteryExpr);
  assert.equal(battery.evaluate({ type: 'phone.battery', percent: 25, occurredAt: 1 }).triggered, false);
  assert.equal(battery.evaluate({ type: 'phone.battery', percent: 15, occurredAt: 2 }).triggered, true);

  const pollExpr = {
    type: 'vehicle.poll',
    triggerId: 'poll-lock',
    field: 'vehicle.locked',
    op: 'eq',
    value: true,
  };
  const poll = new ScheduleTriggerExprEvaluator(pollExpr);
  assert.equal(
    poll.evaluate({ type: 'vehicle.poll', field: 'vehicle.locked', value: false, occurredAt: 1 }).triggered,
    false,
  );
  const hit = poll.evaluate({
    type: 'vehicle.poll',
    field: 'vehicle.locked',
    value: true,
    occurredAt: 2,
  });
  assert.equal(hit.triggered, true);
  assert.equal(hit.triggerId, 'poll-lock');

  const window = new ScheduleTriggerExprEvaluator(AND_EXPR);
  window.evaluate({ type: 'vehicle.ble', event: 'connected', occurredAt: 1 });
  window.reset();
  assert.equal(
    window.evaluate({ type: 'vehicle.lock', event: 'lock', occurredAt: 2 }).triggered,
    false,
    'reset 后旧 A 记录应被清空',
  );
});

test('触发表达式：深度超过 T0 两层上限的 NOT 组合 fail-closed', () => {
  const tooDeep = {
    type: 'or',
    children: [
      {
        type: 'and',
        windowMinutes: 10,
        children: [
          { type: 'vehicle.lock', triggerId: 'branch-lock', event: 'lock' },
          { type: 'not', child: { type: 'vehicle.ble', triggerId: 'ble-block', event: 'connected' } },
        ],
      },
    ],
  };
  const evaluator = new ScheduleTriggerExprEvaluator(tooDeep);
  assert.equal(evaluator.valid, false);
  const result = evaluator.evaluate({ type: 'vehicle.lock', event: 'lock', occurredAt: 1_000 });
  assert.equal(result.ok, false);
  assert.equal(result.triggered, false);
  assert.equal(result.errorCode, 'E_EXPR_DEPTH_EXCEEDED');
});
