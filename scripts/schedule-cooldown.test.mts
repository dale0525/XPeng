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
    claimSlot: async (input: { taskId: string; slot: string; vin: string }) => {
      const key = `${input.taskId}:${input.slot}`;
      if (claims.has(key)) return false;
      claims.add(key);
      return true;
    },
    isSlotClaimed: async (input: { taskId: string; slot: string; vin: string }) =>
      claims.has(`${input.taskId}:${input.slot}`),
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
