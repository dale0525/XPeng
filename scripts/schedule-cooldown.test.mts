import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  checkScheduleCooldownAndQuota,
  normalizeScheduleTriggerId,
  scheduleLocalDateKey,
} from '../apps/mobile/src/core/schedule-cooldown.ts';
import {
  buildScheduleRunLog,
  createScheduleRuleEngine,
} from '../apps/mobile/src/core/schedule-rule-engine.ts';
import { createScheduleRuntime } from '../apps/mobile/src/core/schedule-runtime.ts';
import type {
  RuleScheduleTask,
  ScheduleRunLog,
  ScheduleRunStatus,
} from '../packages/protocol/src/schedule-contracts.ts';

const NOW = 1_800_000_000_000;

function makeLog(overrides: Partial<ScheduleRunLog> = {}): ScheduleRunLog {
  return {
    id: `log_${Math.random().toString(36).slice(2)}`,
    taskId: 'task_cd',
    taskTitle: '冷却测试',
    mode: 'rule',
    triggerSource: 'alarm',
    slot: 'slot',
    status: 'success',
    steps: [],
    durationMs: 1,
    redactedSummary: 'ok',
    createdAt: NOW - 10_000,
    ...overrides,
  };
}

function makeRuleTask(overrides: Partial<RuleScheduleTask> = {}): RuleScheduleTask {
  return {
    id: 'task_cd',
    uid: 'uid_cd',
    vin: 'VIN_CD',
    title: '冷却测试任务',
    enabled: true,
    trigger: { kind: 'daily', time: '07:30' },
    notifyMode: 'failure_only',
    maxDailyRuns: 5,
    cooldownMs: 60_000,
    externalTriggerEnabled: false,
    createdAt: NOW,
    updatedAt: NOW,
    mode: 'rule',
    actions: [{ commandId: 'door.lock' }],
    ...overrides,
  };
}

function makeStore(task: RuleScheduleTask, initialLogs: ScheduleRunLog[] = []) {
  const logs = [...initialLogs];
  const claims = new Set<string>();
  let policy: 'deny' | 'rules_only' | 'all' = 'deny';
  const store = {
    logs,
    claims,
    getTask: async (id: string) => (id === task.id ? task : null),
    getPolicy: async () => policy,
    getEpoch: async () => 0,
    getBoundPileMac: async () => null,
    claimSlot: async (input: { taskId: string; slot: string; vin: string; triggerId?: string }) => {
      const key = `${input.taskId}:${input.slot}:${input.triggerId ?? 'default'}`;
      if (claims.has(key)) return false;
      claims.add(key);
      return true;
    },
    isSlotClaimed: async (input: { taskId: string; slot: string; vin: string; triggerId?: string }) =>
      claims.has(`${input.taskId}:${input.slot}:${input.triggerId ?? 'default'}`),
    appendLog: async (log: ScheduleRunLog) => {
      logs.push(log);
      return log;
    },
    listLogs: async () => [...logs],
    verifyExternalTriggerToken: async (token: string | null | undefined) =>
      token === 'good-token',
  };
  return { store, logs, setPolicy: (next: typeof policy) => { policy = next; } };
}

test('双层节流：触发器级冷却按精确 triggerId 独立结算，默认 triggerId 归一', () => {
  assert.equal(normalizeScheduleTriggerId(undefined), 'default');
  assert.equal(normalizeScheduleTriggerId('  '), 'default');
  assert.equal(normalizeScheduleTriggerId(' trigger-a '), 'trigger-a');

  const logs = [
    makeLog({ triggerId: 'trigger-a', createdAt: NOW - 10_000 }),
    makeLog({ triggerId: 'trigger-b', createdAt: NOW - 50_000 }),
  ];
  const task = { id: 'task_cd', cooldownMs: 60_000, maxDailyRuns: 10 };
  const a = checkScheduleCooldownAndQuota(logs, task, NOW, 'trigger-a');
  assert.equal(a.skip, true);
  assert.equal(a.errorCode, 'E_COOLDOWN');
  assert.equal(a.layer, 'trigger');
  assert.equal(a.triggerId, 'trigger-a');
  assert.equal(a.remainingMs, 50_000);

  const b = checkScheduleCooldownAndQuota(logs, task, NOW, 'trigger-b');
  assert.equal(b.skip, true, 'trigger-b 自身冷却未到（50s 前执行，冷却 60s）');
  assert.equal(b.remainingMs, 10_000);

  const c = checkScheduleCooldownAndQuota(logs, task, NOW, 'trigger-c');
  assert.equal(c.skip, false, '不同触发器互不占用冷却');

  const legacy = checkScheduleCooldownAndQuota(
    [makeLog({ triggerId: undefined, createdAt: NOW - 5_000 })],
    task,
    NOW,
    undefined,
  );
  assert.equal(legacy.skip, true);
  assert.equal(legacy.triggerId, 'default');
});

test('双层节流：任务级日配额跨触发器共享、跨本地自然日重置，skipped 日志不占额度', () => {
  const logs = [
    makeLog({ triggerId: 'a', createdAt: NOW - 120_000 }),
    makeLog({ triggerId: 'b', status: 'skipped', createdAt: NOW - 5_000 }),
  ];
  const task = { id: 'task_cd', cooldownMs: 60_000, maxDailyRuns: 1 };
  const secondTrigger = checkScheduleCooldownAndQuota(logs, task, NOW, 'b');
  assert.equal(secondTrigger.skip, true);
  assert.equal(secondTrigger.errorCode, 'E_QUOTA');
  assert.equal(secondTrigger.layer, 'task');

  const skippedOnly = checkScheduleCooldownAndQuota(
    [makeLog({ triggerId: 'b', status: 'skipped', createdAt: NOW - 1_000 })],
    task,
    NOW,
    'b',
  );
  assert.equal(skippedOnly.skip, false, 'skipped 日志不占冷却/配额');

  const yesterday = new Date(NOW);
  yesterday.setDate(yesterday.getDate() - 1);
  const yesterdayLogs = [makeLog({ triggerId: 'a', createdAt: yesterday.getTime() })];
  const nextDay = checkScheduleCooldownAndQuota(yesterdayLogs, task, NOW, 'b');
  assert.equal(nextDay.skip, false, '昨日执行不占今日配额');
  assert.notEqual(scheduleLocalDateKey(yesterday.getTime()), scheduleLocalDateKey(NOW));
});

test('日志精确归因：buildScheduleRunLog 保留 triggerId 与触发来源', () => {
  const log = buildScheduleRunLog({
    task: { id: 't1', title: '多触发器', mode: 'rule' },
    triggerSource: 'ble',
    triggerId: 'lock-trigger',
    slot: 'ble:lock-trigger:1',
    status: 'success',
    steps: [],
    durationMs: 2,
    summary: 'ok',
    createdAt: NOW,
  });
  assert.equal(log.triggerSource, 'ble');
  assert.equal(log.triggerId, 'lock-trigger');
});

test('规则引擎：多触发器独立冷却 + 共享日配额 + 每条日志记录精确 triggerId', async () => {
  const task = makeRuleTask({ maxDailyRuns: 2, cooldownMs: 60_000 });
  const fake = makeStore(task);
  let clock = NOW;
  const sent: string[] = [];
  const engine = createScheduleRuleEngine({
    store: fake.store,
    now: () => clock,
    sessionStore: { init: async () => {}, getState: () => ({ kind: 'active' }) },
    sendCommand: async (def) => {
      sent.push(def.id);
      return { ok: true, msgId: 'm1' };
    },
  });

  const first = await engine.executeTask(task, {
    slot: 'slot-a1',
    triggerSource: 'alarm',
    triggerId: 'trigger-a',
    now: clock,
  });
  assert.equal(first.status, 'success', first.message);
  assert.equal(first.log?.triggerId, 'trigger-a');
  assert.equal(first.log?.triggerSource, 'alarm');

  clock += 5_000;
  const blockedSameTrigger = await engine.executeTask(task, {
    slot: 'slot-a2',
    triggerSource: 'alarm',
    triggerId: 'trigger-a',
    now: clock,
  });
  assert.equal(blockedSameTrigger.status, 'skipped');
  assert.equal(blockedSameTrigger.errorCode, 'E_COOLDOWN');

  const secondTrigger = await engine.executeTask(task, {
    slot: 'slot-b1',
    triggerSource: 'external',
    triggerId: 'trigger-b',
    now: clock,
  });
  assert.equal(secondTrigger.status, 'success', secondTrigger.message);
  assert.equal(secondTrigger.log?.triggerId, 'trigger-b');
  assert.equal(secondTrigger.log?.triggerSource, 'external');

  clock += 5_000;
  const quotaShared = await engine.executeTask(task, {
    slot: 'slot-c1',
    triggerSource: 'manual',
    triggerId: 'trigger-c',
    now: clock,
  });
  assert.equal(quotaShared.status, 'skipped');
  assert.equal(quotaShared.errorCode, 'E_QUOTA', '不同触发器共享任务级日配额');
  assert.equal(sent.length, 2);
});

test('运行时：外部连招接入一等触发器路径并保留 token/开关零降级', async () => {
  const task = makeRuleTask({
    id: 'task_ext',
    externalTriggerEnabled: true,
    maxDailyRuns: 5,
    cooldownMs: 60_000,
    triggerExpr: {
      type: 'or',
      children: [
        { type: 'external', triggerId: 'ext-combo' },
        { type: 'time', triggerId: 'daily', kind: 'daily', time: '07:30' },
      ],
    },
  });
  const fake = makeStore(task);
  let clock = NOW;
  const runtime = createScheduleRuntime({
    store: fake.store,
    autoRegister: false,
    now: () => clock,
    sessionStore: { init: async () => {}, getState: () => ({ kind: 'active' }) },
    sendCommand: async () => ({ ok: true, msgId: 'm1' }),
  });
  try {
    const badToken = await runtime.triggerExternal({ taskId: task.id, token: 'bad' });
    assert.equal(badToken.status, 'failed');
    assert.equal(badToken.errorCode, 'forbidden');

    const disabledTask = makeRuleTask({ id: 'task_ext_off', externalTriggerEnabled: false });
    const disabledFake = makeStore(disabledTask);
    const runtime2 = createScheduleRuntime({
      store: disabledFake.store,
      autoRegister: false,
      now: () => clock,
      sendCommand: async () => ({ ok: true }),
    });
    const disabled = await runtime2.triggerExternal({
      taskId: disabledTask.id,
      token: 'good-token',
    });
    assert.equal(disabled.status, 'failed');
    assert.equal(disabled.errorCode, 'forbidden');
    assert.match(disabled.message ?? '', /未开启外部触发/);
    runtime2.dispose();

    const ok = await runtime.triggerExternal({
      taskId: task.id,
      token: 'good-token',
      slot: 'ext-slot',
      now: clock,
    });
    assert.equal(ok.status, 'success', ok.message);
    assert.equal(ok.log?.triggerSource, 'external');
    assert.equal(ok.log?.triggerId, 'ext-combo');

    clock += 5_000;
    const cooldown = await runtime.triggerExternal({
      taskId: task.id,
      token: 'good-token',
      now: clock,
    });
    assert.equal(cooldown.status, 'skipped');
    assert.equal(cooldown.errorCode, 'E_COOLDOWN');
  } finally {
    runtime.dispose();
  }
});

test('Nit：maxDailyRuns <= 0 与旧实现一致 fail-closed 返回 E_QUOTA（不回落为 1）', () => {
  for (const maxDailyRuns of [0, -1, -5]) {
    const decision = checkScheduleCooldownAndQuota(
      [],
      { id: 'task_cd', cooldownMs: 60_000, maxDailyRuns },
      NOW,
      't1',
    );
    assert.equal(decision.skip, true, `maxDailyRuns=${maxDailyRuns} 应立即拒绝`);
    assert.equal(decision.errorCode, 'E_QUOTA');
    assert.equal(decision.layer, 'task');
  }
});

test('反例 P1-2：停用与跨 uid/vin 外部触发先于 triggerExpr 拒绝，不污染 AND 窗口', async () => {
  const task = makeRuleTask({
    id: 'task_ext_guard',
    externalTriggerEnabled: true,
    cooldownMs: 1_000,
    maxDailyRuns: 10,
    triggerExpr: {
      type: 'and',
      windowMinutes: 10,
      children: [
        { type: 'external', triggerId: 'ext-a' },
        { type: 'external', triggerId: 'ext-b' },
      ],
    },
  });
  const fake = makeStore(task);
  const sent: string[] = [];
  const runtime = createScheduleRuntime({
    store: fake.store,
    autoRegister: false,
    now: () => NOW,
    sessionStore: { init: async () => {}, getState: () => ({ kind: 'active', uid: task.uid }) },
    sendCommand: async (def) => {
      sent.push(def.id);
      return { ok: true, msgId: 'm1' };
    },
  });
  try {
    // 1) 停用任务：携带 triggerId ext-a 调用，直接跳过且不进入 evaluator。
    task.enabled = false;
    const disabled = await runtime.runTask({
      taskId: task.id,
      slot: 'd1',
      triggerSource: 'external',
      token: 'good-token',
      triggerId: 'ext-a',
      vin: task.vin,
      uid: task.uid,
      enqueuedAt: NOW,
    });
    assert.equal(disabled.status, 'skipped');
    assert.equal(disabled.errorCode, 'E_DISABLED');

    // 启用后先到达 ext-b：若停用调用污染了 ext-a，这里会错误满足 AND。
    task.enabled = true;
    const afterDisabled = await runtime.runTask({
      taskId: task.id,
      slot: 'd2',
      triggerSource: 'external',
      token: 'good-token',
      triggerId: 'ext-b',
      vin: task.vin,
      uid: task.uid,
      enqueuedAt: NOW + 1_000,
    });
    assert.equal(afterDisabled.status, 'skipped');
    assert.equal(afterDisabled.errorCode, 'E_TRIGGER_NOT_MATCHED');
    assert.equal(sent.length, 0);

    // 2) 跨 uid / vin：即使 token 正确也 forbidden，且不写入 evaluator。
    task.enabled = true;
    const badUid = await runtime.runTask({
      taskId: task.id,
      slot: 'u1',
      triggerSource: 'external',
      token: 'good-token',
      triggerId: 'ext-a',
      vin: task.vin,
      uid: 'other-uid',
      enqueuedAt: NOW + 2_000,
    });
    assert.equal(badUid.errorCode, 'forbidden');
    const badVin = await runtime.runTask({
      taskId: task.id,
      slot: 'v1',
      triggerSource: 'external',
      token: 'good-token',
      triggerId: 'ext-a',
      vin: 'VIN_OTHER',
      uid: task.uid,
      enqueuedAt: NOW + 2_100,
    });
    assert.equal(badVin.errorCode, 'forbidden');

    // 使用新任务隔离前面 ext-b 的正常窗口记录，专测跨归属污染。
    const task2 = makeRuleTask({
      id: 'task_ext_guard2',
      externalTriggerEnabled: true,
      cooldownMs: 1_000,
      maxDailyRuns: 10,
      triggerExpr: task.triggerExpr,
    });
    const fake2 = makeStore(task2);
    const runtime2 = createScheduleRuntime({
      store: fake2.store,
      autoRegister: false,
      now: () => NOW,
      sessionStore: { init: async () => {}, getState: () => ({ kind: 'active', uid: task2.uid }) },
      sendCommand: async (def) => {
        sent.push(def.id);
        return { ok: true, msgId: 'm2' };
      },
    });
    try {
      const denied = await runtime2.runTask({
        taskId: task2.id,
        slot: 'u2',
        triggerSource: 'external',
        token: 'good-token',
        triggerId: 'ext-a',
        vin: task2.vin,
        uid: 'other-uid',
        enqueuedAt: NOW,
      });
      assert.equal(denied.errorCode, 'forbidden');
      const onlyB = await runtime2.runTask({
        taskId: task2.id,
        slot: 'b2',
        triggerSource: 'external',
        token: 'good-token',
        triggerId: 'ext-b',
        vin: task2.vin,
        uid: task2.uid,
        enqueuedAt: NOW + 1_000,
      });
      assert.equal(onlyB.errorCode, 'E_TRIGGER_NOT_MATCHED', '被拒绝的 ext-a 不得留在窗口中');
      const withA = await runtime2.runTask({
        taskId: task2.id,
        slot: 'a2',
        triggerSource: 'external',
        token: 'good-token',
        triggerId: 'ext-a',
        vin: task2.vin,
        uid: task2.uid,
        enqueuedAt: NOW + 2_000,
      });
      assert.equal(withA.status, 'success', `A+B 均应合法记录后触发: ${withA.message}`);
    } finally {
      runtime2.dispose();
    }

    // triggerExternal 停用也直接跳过。
    const triggerDisabledTask = makeRuleTask({
      id: 'task_te_disabled',
      enabled: false,
      externalTriggerEnabled: true,
      triggerExpr: { type: 'external', triggerId: 'te' },
    });
    const runtime3 = createScheduleRuntime({
      store: makeStore(triggerDisabledTask).store,
      autoRegister: false,
      now: () => NOW,
      sendCommand: async () => ({ ok: true }),
    });
    try {
      const off = await runtime3.triggerExternal({ taskId: triggerDisabledTask.id, token: 'good-token' });
      assert.equal(off.status, 'skipped');
      assert.equal(off.errorCode, 'E_DISABLED');
    } finally {
      runtime3.dispose();
    }
  } finally {
    runtime.dispose();
  }
});

test('P2-4：同任务多触发器同 slot 不撞槽（claimSlot 携带 triggerId 对接 V2 键）', async () => {
  const task = makeRuleTask({ id: 'task_slot_v2', maxDailyRuns: 10, cooldownMs: 1_000 });
  const fake = makeStore(task);
  const sent: string[] = [];
  const engine = createScheduleRuleEngine({
    store: fake.store,
    now: () => NOW,
    sessionStore: { init: async () => {}, getState: () => ({ kind: 'active', uid: task.uid }) },
    sendCommand: async (def) => {
      sent.push(def.id);
      return { ok: true, msgId: 'm1' };
    },
  });
  const runA = await engine.executeTask(task, {
    slot: 'shared-slot',
    triggerSource: 'alarm',
    triggerId: 'trigger-a',
    now: NOW,
  });
  const runB = await engine.executeTask(task, {
    slot: 'shared-slot',
    triggerSource: 'alarm',
    triggerId: 'trigger-b',
    now: NOW + 10_000,
  });
  assert.equal(runA.status, 'success', runA.message);
  assert.equal(runB.status, 'success', runB.message);
  const replayA = await engine.executeTask(task, {
    slot: 'shared-slot',
    triggerSource: 'alarm',
    triggerId: 'trigger-a',
    now: NOW + 20_000,
  });
  assert.equal(replayA.status, 'skipped');
  assert.equal(replayA.errorCode, 'E_SLOT_CLAIMED', '同一 triggerId 同 slot 仍保持幂等');
  assert.deepEqual(sent, ['door.lock', 'door.lock']);

  // Agent runner claimSlot 同样传递 triggerId。
  const agentSource = (await import('node:fs')).readFileSync(
    new URL('../apps/mobile/src/core/ai/schedule-agent-runner.ts', import.meta.url),
    'utf8',
  );
  assert.match(agentSource, /store\.claimSlot\(\{[\s\S]{0,120}triggerId/);
});

test('P2-5：alarm 路径在 enabled/ownership 后求值 triggerExpr（OR time 兼容、AND 真实生效）', async () => {
  const orTask = makeRuleTask({
    id: 'task_alarm_or',
    cooldownMs: 60_000,
    maxDailyRuns: 10,
    triggerExpr: {
      type: 'or',
      children: [
        { type: 'time', triggerId: 't-morning', kind: 'daily', time: '07:30' },
        { type: 'external', triggerId: 't-ext' },
      ],
    },
  });
  const orStore = makeStore(orTask);
  const sentOr: string[] = [];
  const runtime = createScheduleRuntime({
    store: orStore.store,
    autoRegister: false,
    now: () => NOW,
    sessionStore: { init: async () => {}, getState: () => ({ kind: 'active', uid: orTask.uid }) },
    sendCommand: async (def) => {
      sentOr.push(def.id);
      return { ok: true, msgId: 'm1' };
    },
  });
  try {
    const hit = await runtime.runTask({
      taskId: orTask.id,
      slot: 'alarm-1',
      triggerSource: 'alarm',
      triggerId: 't-morning',
      vin: orTask.vin,
      uid: orTask.uid,
      enqueuedAt: NOW,
    });
    assert.equal(hit.status, 'success', hit.message);
    assert.equal(hit.log?.triggerId, 't-morning');

    // 不匹配的 triggerId（且表达式另有 external 叶子）不应触发 time 叶子。
    const miss = await runtime.runTask({
      taskId: orTask.id,
      slot: 'alarm-2',
      triggerSource: 'alarm',
      triggerId: 't-ext',
      vin: orTask.vin,
      uid: orTask.uid,
      enqueuedAt: NOW + 120_000,
    });
    assert.equal(miss.status, 'skipped');
    assert.equal(miss.errorCode, 'E_TRIGGER_NOT_MATCHED');
    assert.equal(sentOr.length, 1);

    // 跨 uid alarm 不进入 evaluator。
    const wrongOwner = await runtime.runTask({
      taskId: orTask.id,
      slot: 'alarm-3',
      triggerSource: 'alarm',
      triggerId: 't-morning',
      vin: orTask.vin,
      uid: 'wrong-uid',
      enqueuedAt: NOW + 240_000,
    });
    assert.equal(wrongOwner.errorCode, 'forbidden');
    assert.equal(sentOr.length, 1);
  } finally {
    runtime.dispose();
  }

  // AND(time, external)：先到达 alarm 只累积时间窗，随后外部连招事件补齐组合才触发。
  const andTask = makeRuleTask({
    id: 'task_alarm_and',
    externalTriggerEnabled: true,
    cooldownMs: 60_000,
    maxDailyRuns: 10,
    triggerExpr: {
      type: 'and',
      windowMinutes: 10,
      children: [
        { type: 'time', triggerId: 't-win', kind: 'daily', time: '07:30' },
        { type: 'external', triggerId: 't-ext-and' },
      ],
    },
  });
  const andStore = makeStore(andTask);
  const sentAnd: string[] = [];
  const runtimeAnd = createScheduleRuntime({
    store: andStore.store,
    autoRegister: false,
    now: () => NOW,
    sessionStore: { init: async () => {}, getState: () => ({ kind: 'active', uid: andTask.uid }) },
    sendCommand: async (def) => {
      sentAnd.push(def.id);
      return { ok: true, msgId: 'm1' };
    },
  });
  try {
    const partial = await runtimeAnd.runTask({
      taskId: andTask.id,
      slot: 'and-alarm',
      triggerSource: 'alarm',
      triggerId: 't-win',
      vin: andTask.vin,
      uid: andTask.uid,
      enqueuedAt: NOW,
    });
    assert.equal(partial.status, 'skipped');
    assert.equal(partial.errorCode, 'E_TRIGGER_NOT_MATCHED');
    assert.equal(sentAnd.length, 0);

    const completed = await runtimeAnd.runTask({
      taskId: andTask.id,
      slot: 'and-ext',
      triggerSource: 'external',
      token: 'good-token',
      vin: andTask.vin,
      uid: andTask.uid,
      enqueuedAt: NOW + 5_000,
    });
    assert.equal(completed.status, 'success', completed.message);
    assert.equal(sentAnd.length, 1);
  } finally {
    runtimeAnd.dispose();
  }
});

test('反例 P1-R2-1：外部触发严格按 开关→token→归属→enabled→evaluator 顺序且错误 token 不泄密不污染窗口', async () => {
  // 1) enabled:false + 错误 token：返回 token 校验失败 forbidden，不泄露 E_DISABLED。
  const disabledTask = makeRuleTask({
    id: 'task_r2_disabled',
    enabled: false,
    externalTriggerEnabled: true,
    cooldownMs: 1_000,
    maxDailyRuns: 10,
    triggerExpr: {
      type: 'and',
      windowMinutes: 10,
      children: [
        { type: 'external', triggerId: 'ext-a' },
        { type: 'external', triggerId: 'ext-b' },
      ],
    },
  });
  const disabledStore = makeStore(disabledTask);
  const runtime = createScheduleRuntime({
    store: disabledStore.store,
    autoRegister: false,
    now: () => NOW,
    sessionStore: { init: async () => {}, getState: () => ({ kind: 'active', uid: disabledTask.uid }) },
    sendCommand: async () => ({ ok: true, msgId: 'm1' }),
  });
  try {
    const badTokenDisabled = await runtime.runTask({
      taskId: disabledTask.id,
      slot: 'r2-d1',
      triggerSource: 'external',
      token: 'bad-token',
      triggerId: 'ext-a',
      vin: disabledTask.vin,
      uid: disabledTask.uid,
      enqueuedAt: NOW,
    });
    assert.equal(badTokenDisabled.status, 'failed');
    assert.equal(badTokenDisabled.errorCode, 'forbidden');
    assert.match(badTokenDisabled.message ?? '', /令牌校验失败/);
    assert.doesNotMatch(badTokenDisabled.message ?? '', /停用|归属不一致/);

    // 正确 token 且归属匹配后才进入 enabled 跳过。
    const goodTokenDisabled = await runtime.runTask({
      taskId: disabledTask.id,
      slot: 'r2-d2',
      triggerSource: 'external',
      token: 'good-token',
      triggerId: 'ext-a',
      vin: disabledTask.vin,
      uid: disabledTask.uid,
      enqueuedAt: NOW + 100,
    });
    assert.equal(goodTokenDisabled.status, 'skipped');
    assert.equal(goodTokenDisabled.errorCode, 'E_DISABLED');

    // 恢复 enabled 后仅来 ext-b：错误 token 调用与 enabled 跳过都未写入 evaluator。
    disabledTask.enabled = true;
    const onlyB = await runtime.runTask({
      taskId: disabledTask.id,
      slot: 'r2-d3',
      triggerSource: 'external',
      token: 'good-token',
      triggerId: 'ext-b',
      vin: disabledTask.vin,
      uid: disabledTask.uid,
      enqueuedAt: NOW + 1_000,
    });
    assert.equal(onlyB.errorCode, 'E_TRIGGER_NOT_MATCHED');
    assert.equal(disabledStore.logs.length, 0);
  } finally {
    runtime.dispose();
  }

  // 2) 跨 uid / 跨 vin + 错误 token：返回令牌失败（先认证），不泄露归属信息、不写窗口。
  const crossTask = makeRuleTask({
    id: 'task_r2_cross',
    enabled: true,
    externalTriggerEnabled: true,
    cooldownMs: 1_000,
    maxDailyRuns: 10,
    triggerExpr: {
      type: 'and',
      windowMinutes: 10,
      children: [
        { type: 'external', triggerId: 'ext-a' },
        { type: 'external', triggerId: 'ext-b' },
      ],
    },
  });
  const crossStore = makeStore(crossTask);
  const runtimeCross = createScheduleRuntime({
    store: crossStore.store,
    autoRegister: false,
    now: () => NOW,
    sessionStore: { init: async () => {}, getState: () => ({ kind: 'active', uid: crossTask.uid }) },
    sendCommand: async () => ({ ok: true }),
  });
  try {
    for (const patch of [
      { uid: 'other-uid' },
      { vin: 'VIN_OTHER' },
    ]) {
      const res = await runtimeCross.runTask({
        taskId: crossTask.id,
        slot: 'r2-x1',
        triggerSource: 'external',
        token: 'bad-token',
        triggerId: 'ext-a',
        vin: patch.vin ?? crossTask.vin,
        uid: patch.uid ?? crossTask.uid,
        enqueuedAt: NOW,
      });
      assert.equal(res.errorCode, 'forbidden');
      assert.match(res.message ?? '', /令牌校验失败/);
      assert.doesNotMatch(res.message ?? '', /归属不一致/);
    }
    // 跨归属 + 停用 + 错误 token 也先被 token 拦截。
    crossTask.enabled = false;
    const crossDisabledBadToken = await runtimeCross.runTask({
      taskId: crossTask.id,
      slot: 'r2-x2',
      triggerSource: 'external',
      token: 'bad-token',
      triggerId: 'ext-a',
      vin: crossTask.vin,
      uid: 'other-uid',
      enqueuedAt: NOW + 100,
    });
    assert.equal(crossDisabledBadToken.errorCode, 'forbidden');
    assert.match(crossDisabledBadToken.message ?? '', /令牌校验失败/);
    assert.notEqual(crossDisabledBadToken.errorCode, 'E_DISABLED');

    crossTask.enabled = true;
    const onlyB = await runtimeCross.runTask({
      taskId: crossTask.id,
      slot: 'r2-x3',
      triggerSource: 'external',
      token: 'good-token',
      triggerId: 'ext-b',
      vin: crossTask.vin,
      uid: crossTask.uid,
      enqueuedAt: NOW + 1_000,
    });
    assert.equal(onlyB.errorCode, 'E_TRIGGER_NOT_MATCHED');
    const withA = await runtimeCross.runTask({
      taskId: crossTask.id,
      slot: 'r2-x4',
      triggerSource: 'external',
      token: 'good-token',
      triggerId: 'ext-a',
      vin: crossTask.vin,
      uid: crossTask.uid,
      enqueuedAt: NOW + 2_000,
    });
    assert.equal(withA.status, 'success', withA.message);
    assert.equal(crossStore.logs.length, 1);
  } finally {
    runtimeCross.dispose();
  }

  // 3) externalTriggerEnabled:false 优先于 token，返回“未开启外部触发” forbidden。
  const offTask = makeRuleTask({
    id: 'task_r2_ext_off',
    enabled: false,
    externalTriggerEnabled: false,
  });
  const runtimeOff = createScheduleRuntime({
    store: makeStore(offTask).store,
    autoRegister: false,
    now: () => NOW,
    sendCommand: async () => ({ ok: true }),
  });
  try {
    const offRes = await runtimeOff.runTask({
      taskId: offTask.id,
      slot: 'r2-off',
      triggerSource: 'external',
      token: 'bad-token',
      vin: 'VIN_WRONG',
      uid: 'uid_wrong',
      enqueuedAt: NOW,
    });
    assert.equal(offRes.status, 'failed');
    assert.equal(offRes.errorCode, 'forbidden');
    assert.match(offRes.message ?? '', /未开启外部触发/);
    assert.doesNotMatch(offRes.message ?? '', /令牌校验失败|停用|归属/);
  } finally {
    runtimeOff.dispose();
  }

  // 4) triggerExternal 同样先认证再授权/enabled。
  const teTask = makeRuleTask({
    id: 'task_r2_te',
    enabled: false,
    externalTriggerEnabled: true,
    uid: 'uid_task_te',
  });
  const runtimeTe = createScheduleRuntime({
    store: makeStore(teTask).store,
    autoRegister: false,
    now: () => NOW,
    getSessionState: () => ({ kind: 'active', uid: 'uid_session_other' }),
    sendCommand: async () => ({ ok: true }),
  });
  try {
    const teWrongToken = await runtimeTe.triggerExternal({ taskId: teTask.id, token: 'bad-token' });
    assert.equal(teWrongToken.errorCode, 'forbidden');
    assert.match(teWrongToken.message ?? '', /令牌校验失败/);
    const teWrongOwner = await runtimeTe.triggerExternal({ taskId: teTask.id, token: 'good-token' });
    assert.equal(teWrongOwner.errorCode, 'forbidden');
    assert.match(teWrongOwner.message ?? '', /归属不一致/);
  } finally {
    runtimeTe.dispose();
  }

  const runtimeTeMatch = createScheduleRuntime({
    store: makeStore(teTask).store,
    autoRegister: false,
    now: () => NOW,
    getSessionState: () => ({ kind: 'active', uid: teTask.uid }),
    sendCommand: async () => ({ ok: true }),
  });
  try {
    const teBadDisabled = await runtimeTeMatch.triggerExternal({ taskId: teTask.id, token: 'bad-token' });
    assert.equal(teBadDisabled.errorCode, 'forbidden');
    assert.match(teBadDisabled.message ?? '', /令牌校验失败/);
    const teGoodDisabled = await runtimeTeMatch.triggerExternal({ taskId: teTask.id, token: 'good-token' });
    assert.equal(teGoodDisabled.status, 'skipped');
    assert.equal(teGoodDisabled.errorCode, 'E_DISABLED');
  } finally {
    runtimeTeMatch.dispose();
  }
});
