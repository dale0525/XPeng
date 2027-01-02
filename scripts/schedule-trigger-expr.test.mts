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

test('反例 P1-1：携带匹配 triggerId 但谓词不满足时一律不命中（5 类叶子）', () => {
  const cases: Array<{ expr: Record<string, unknown>; event: Record<string, unknown> }> = [
    {
      expr: { type: 'vehicle.poll', triggerId: 'same', field: 'vehicle.locked', op: 'eq', value: true },
      event: { type: 'vehicle.poll', triggerId: 'same', field: 'vehicle.locked', value: false },
    },
    {
      expr: { type: 'vehicle.lock', triggerId: 'same', event: 'lock' },
      event: { type: 'vehicle.lock', triggerId: 'same', event: 'unlock' },
    },
    {
      expr: { type: 'phone.battery', triggerId: 'same', direction: 'below', thresholdPercent: 20 },
      event: { type: 'phone.battery', triggerId: 'same', percent: 60 },
    },
    {
      expr: { type: 'phone.wifi', triggerId: 'same', event: 'connected', ssid: 'HomeWiFi' },
      event: { type: 'phone.wifi', triggerId: 'same', event: 'connected', ssid: 'OfficeWiFi' },
    },
    {
      expr: { type: 'vehicle.proximity', triggerId: 'same', event: 'near', maxDistanceM: 50 },
      event: { type: 'vehicle.proximity', triggerId: 'same', event: 'near', distanceM: 150 },
    },
  ];
  for (const item of cases) {
    const evaluator = new ScheduleTriggerExprEvaluator(item.expr);
    assert.equal(evaluator.valid, true);
    const result = evaluator.evaluate({ ...item.event, occurredAt: 1_000 } as never);
    assert.equal(result.triggered, false, `${String(item.expr.type)} 谓词不满足不得因 triggerId 相同而触发`);
    assert.equal(result.matched, false);
  }
});

test('反例 P2-1：乱序超过 512 条驱逐按对象精确删除最旧 occurrence，不误删新记录', () => {
  const evaluator = new ScheduleTriggerExprEvaluator({
    type: 'vehicle.lock',
    triggerId: 'lock',
    event: 'lock',
  });
  const base = 1_000_000_000;
  // 逆序（从新到旧）插入同一叶子路径，list 头部是最大时间戳，尾部才是全局最旧。
  for (let index = 513; index >= 1; index -= 1) {
    evaluator.evaluate({
      type: 'vehicle.lock',
      event: 'lock',
      occurredAt: base + index * 1_000,
    });
  }
  // prune 在下一次 evaluate 入口执行；用不匹配的事件触发一次裁剪。
  evaluator.evaluate({ type: 'external', occurredAt: base + 514_000 });
  const internal = evaluator as unknown as {
    occurrences: Map<string, Array<{ occurredAt: number }>>;
  };
  const remaining = internal.occurrences.get('$') ?? [];
  const times = remaining.map((item) => item.occurredAt);
  assert.equal(times.length, 512);
  assert.equal(Math.min(...times), base + 2_000, '最旧的 base+1000 被驱逐');
  assert.equal(times.includes(base + 513_000), true, '最新且最早插入的记录不得被误删');
});

test('反例 P2-2：显式 eventId 有界去重，重放不重复触发也不重新入窗', () => {
  const expr = {
    type: 'and',
    windowMinutes: 10,
    children: [
      { type: 'vehicle.lock', triggerId: 'l', event: 'lock' },
      { type: 'vehicle.ble', triggerId: 'b', event: 'connected' },
    ],
  };
  const evaluator = new ScheduleTriggerExprEvaluator(expr);
  assert.equal(
    evaluator.evaluate({ type: 'vehicle.lock', event: 'lock', eventId: 'evt-A', occurredAt: 10_000 }).triggered,
    false,
  );
  assert.equal(
    evaluator.evaluate({ type: 'vehicle.ble', event: 'connected', eventId: 'evt-B', occurredAt: 11_000 }).triggered,
    true,
  );
  // 消费后重放旧 eventId 不得再次入窗；新 ble 单独到来时无可用 A 记录。
  for (const [eventId, type, ev, at] of [
    ['evt-A', 'vehicle.lock', 'lock', 12_000],
    ['evt-B', 'vehicle.ble', 'connected', 12_100],
  ] as const) {
    const result = evaluator.evaluate({ type, event: ev, eventId, occurredAt: at } as never);
    assert.equal(result.triggered, false, `重放 ${eventId} 不应触发`);
  }
  const freshBle = evaluator.evaluate({
    type: 'vehicle.ble',
    event: 'connected',
    eventId: 'evt-B2',
    occurredAt: 13_000,
  });
  assert.equal(freshBle.triggered, false, '旧重放 A 若重新入窗，这里会错误触发 AND');
});

test('反例 P2-2：vehicle.poll 缺少 field fail-closed，NOT 区间延长保留最早 start', () => {
  const poll = new ScheduleTriggerExprEvaluator({
    type: 'vehicle.poll',
    triggerId: 'p',
    field: 'vehicle.locked',
    op: 'eq',
    value: true,
  });
  assert.equal(poll.evaluate({ type: 'vehicle.poll', value: true, occurredAt: 1_000 }).triggered, false);

  const withNot = new ScheduleTriggerExprEvaluator(
    {
      type: 'and',
      windowMinutes: 10,
      children: [
        { type: 'external', triggerId: 'go' },
        { type: 'not', child: { type: 'vehicle.lock', triggerId: 'quiet', event: 'lock' } },
      ],
    },
    { notSuppressionMs: 10_000 },
  );
  // t=100s 开始抑制 [100s,110s]；t=108s 再次命中延长到 118s，最早 start 仍是 100s。
  withNot.evaluate({ type: 'vehicle.lock', event: 'lock', occurredAt: 100_000 });
  withNot.evaluate({ type: 'vehicle.lock', event: 'lock', occurredAt: 108_000 });
  // 乱序事件 occurredAt=103s 若被错算成 [108s,118s] 就会逃逸。
  const late = withNot.evaluate({ type: 'external', occurredAt: 103_000 });
  assert.equal(late.triggered, false, '乱序事件不得因区间延长丢失最早 start 而逃逸抑制');
  assert.equal(late.suppressed, true);
  // 抑制期结束后可正常触发。
  assert.equal(withNot.evaluate({ type: 'external', occurredAt: 119_000 }).triggered, true);
});
