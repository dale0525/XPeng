import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  createScheduleRuleEngine,
  dryRunRule,
  resolveScheduleEngineStore,
  type ScheduleEngineStore,
  type ScheduleRuleEngineDeps,
} from '../apps/mobile/src/core/schedule-rule-engine.ts';
import {
  getScheduleTemplate,
  listScheduleTemplates,
  pruneScheduleTemplate,
} from '../apps/mobile/src/core/schedule-templates.ts';
import {
  assertControlAllowed,
  resetControlGate,
} from '../packages/protocol/src/ai-control-gate.ts';
import { base64Encode } from '../packages/protocol/src/bytes.ts';
import { syntheticAuthFrame } from './remote-start-vectors.mts';
import type {
  RuleScheduleTask,
  ScheduleRunLog,
  ScheduleTask,
} from '../packages/protocol/src/schedule-contracts.ts';

function makeTask(overrides: Partial<RuleScheduleTask> = {}): RuleScheduleTask {
  const now = 1_800_000_000_000;
  return {
    id: 'task_rule_1',
    uid: 'uid_test',
    vin: 'VIN_TEST_0001',
    title: '规则测试任务',
    enabled: true,
    trigger: { kind: 'daily', time: '07:30' },
    notifyMode: 'failure_only',
    maxDailyRuns: 5,
    cooldownMs: 300_000,
    externalTriggerEnabled: false,
    createdAt: now,
    updatedAt: now,
    mode: 'rule',
    actions: [],
    ...overrides,
  };
}

interface FakeStoreOptions {
  policy?: 'deny' | 'rules_only' | 'all';
  boundPileMac?: string | null;
  logs?: ScheduleRunLog[];
  claimSlot?: (input: { taskId: string; slot: string; vin: string }) => Promise<boolean>;
  epoch?: number;
}

function makeFakeStore(task: ScheduleTask | null, opts: FakeStoreOptions = {}) {
  const logs: ScheduleRunLog[] = [...(opts.logs ?? [])];
  const claims: Array<{ taskId: string; slot: string; vin: string }> = [];
  const policy = opts.policy ?? 'deny';
  const boundPileMac = opts.boundPileMac ?? null;
  const epoch = opts.epoch ?? 3;
  const base: ScheduleEngineStore = {
    async getTask(id) {
      return task && task.id === id ? task : null;
    },
    async getPolicy() {
      return policy;
    },
    async getEpoch() {
      return epoch;
    },
    async getBoundPileMac() {
      return boundPileMac;
    },
    async claimSlot(input) {
      claims.push(input);
      if (opts.claimSlot) return opts.claimSlot(input);
      return true;
    },
    async isSlotClaimed() {
      return false;
    },
    async appendLog(log) {
      logs.push(log);
      return log;
    },
    async listLogs() {
      return [...logs];
    },
    async updateLog(
      id,
      patch,
    ) {
      const index = logs.findIndex((item) => item.id === id);
      if (index < 0) return null;
      const merged = { ...logs[index]!, ...patch };
      logs[index] = merged;
      return merged;
    },
    async verifyExternalTriggerToken(token) {
      return token === 'good-token';
    },
  };
  const store = resolveScheduleEngineStore(base);
  return { store, logs, claims, policy, boundPileMac };
}

function baseDeps(store: ScheduleEngineStore, overrides: Partial<ScheduleRuleEngineDeps> = {}): ScheduleRuleEngineDeps {
  return {
    store,
    now: () => 1_800_000_000_000,
    sleep: async () => {},
    ...overrides,
  };
}

test('规则引擎：按序执行车控/等待/私桩/通知，并写入脱敏日志与 ScheduleAuth', async () => {
  const task = makeTask({
    actions: [
      { commandId: 'hvac.on' },
      { commandId: 'hvac.temp', args: { temperature: 23 }, waitSeconds: 5 },
      { commandId: 'pile.start', waitSeconds: 10 },
      { commandId: 'notify', args: { title: '完成通知', body: '任务成功' } },
    ],
  });
  const fake = makeFakeStore(task, { boundPileMac: 'AA:BB:CC:DD:EE:FF' });
  const sent: Array<{ id: string; auth: Record<string, unknown> }> = [];
  const pileCalls: Array<Record<string, unknown>> = [];
  const sleeps: number[] = [];
  const notified: Array<Record<string, unknown>> = [];
  const engine = createScheduleRuleEngine(
    baseDeps(fake.store, {
      sendCommand: async (def, _timeout, auth) => {
        sent.push({ id: def.id, auth: auth as unknown as Record<string, unknown> });
        return { ok: true };
      },
      pileRunner: async (request) => {
        pileCalls.push(request as unknown as Record<string, unknown>);
        return { ok: true };
      },
      notifier: async (payload) => {
        notified.push(payload as unknown as Record<string, unknown>);
      },
      sleep: async (ms) => {
        sleeps.push(ms);
      },
      getVehicleContext: async () => ({ vehicleTypeCode: 'EA', function: {} }),
    }),
  );

  const result = await engine.executeTask(task, {
    slot: 'slot-1',
    triggerSource: 'alarm',
    now: 1_800_000_000_000,
  });

  assert.equal(result.status, 'success');
  assert.equal(result.ok, true);
  assert.deepEqual(sent.map((item) => item.id), ['hvac.on', 'hvac.temp']);
  assert.equal((sent[0]!.auth as { origin?: string }).origin, 'schedule');
  assert.equal((sent[0]!.auth as { mode?: string }).mode, 'rule');
  assert.equal((sent[0]!.auth as { uid?: string }).uid, 'uid_test');
  assert.equal((sent[0]!.auth as { vin?: string }).vin, 'VIN_TEST_0001');
  assert.equal((sent[0]!.auth as { epoch?: number }).epoch, 3);
  assert.equal((sent[0]!.auth as { boundPileMac?: string }).boundPileMac, 'AA:BB:CC:DD:EE:FF');
  assert.equal(pileCalls.length, 1);
  assert.equal((pileCalls[0] as { mac?: string }).mac, 'AA:BB:CC:DD:EE:FF');
  assert.equal((pileCalls[0] as { action?: string }).action, 'start');
  assert.equal((pileCalls[0] as { auth?: { origin?: string } }).auth?.origin, 'schedule');
  assert.deepEqual(sleeps, [5000, 10000]);
  assert.equal(notified.length, 1);
  assert.equal(result.steps.length, 4);
  assert.equal(result.log?.status, 'success');
  assert.equal(result.log?.slot, 'slot-1');
  assert.equal(fake.logs.length, 1);
  assert.equal(fake.claims.length, 1);
  assert.equal(JSON.stringify(result.log).includes('uid_test'), false);
});

test('规则引擎：前置条件不满足时跳过并记录中文原因，零物理下发', async () => {
  const task = makeTask({
    guards: { minBatteryPercent: 80 },
    actions: [{ commandId: 'door.lock' }],
  });
  const fake = makeFakeStore(task);
  let sends = 0;
  let notifies = 0;
  const engine = createScheduleRuleEngine(
    baseDeps(fake.store, {
      sendCommand: async () => {
        sends += 1;
        return { ok: true };
      },
      notifier: async () => {
        notifies += 1;
      },
      guardsDeps: {
        getPrivacySettings: async () => null,
        getVehicleSnapshot: async () => ({ batteryPercent: 50 }),
      },
    }),
  );
  const result = await engine.executeTask(task, { slot: 'slot-guard' });
  assert.equal(result.status, 'skipped');
  assert.match(result.message ?? '', /车辆电量 50% 低于要求的 80%/);
  assert.equal(sends, 0);
  assert.equal(notifies, 0);
  assert.equal(result.guards?.ok, false);
  assert.equal(result.guards?.snapshot.vehicleBatteryPercent, 50);
  assert.equal(fake.logs.length, 1);
  assert.equal(fake.logs[0]!.status, 'skipped');
  assert.match(fake.logs[0]!.skippedReason ?? '', /车辆电量 50% 低于要求的 80%/);
  assert.equal(fake.claims.length, 0);
});

test('规则引擎：会话 relogin / anonymous / cloudOffline 跳过并给中文原因', async () => {
  const task = makeTask({ actions: [{ commandId: 'door.lock' }] });
  for (const scenario of [
    {
      name: 'relogin',
      deps: { getSessionState: () => ({ kind: 'relogin' }) },
      pattern: /登录已失效/,
      code: 'E_SESSION_RELOGIN',
    },
    {
      name: 'anonymous',
      deps: { getSessionState: () => ({ kind: 'anonymous' }) },
      pattern: /当前未登录/,
      code: 'E_SESSION_ANONYMOUS',
    },
    {
      name: 'cloudOffline',
      deps: {
        getSessionState: () => ({ kind: 'active' }),
        isCloudOffline: () => true,
      },
      pattern: /离线/,
      code: 'E_CLOUD_OFFLINE',
    },
  ]) {
    const fake = makeFakeStore(task);
    let sends = 0;
    const engine = createScheduleRuleEngine(
      baseDeps(fake.store, {
        ...scenario.deps,
        sendCommand: async () => {
          sends += 1;
          return { ok: true };
        },
      }),
    );
    const result = await engine.executeTask(task, { slot: `slot_${scenario.name}` });
    assert.equal(result.status, 'skipped', scenario.name);
    assert.match(result.message ?? '', scenario.pattern, scenario.name);
    assert.equal(result.errorCode, scenario.code, scenario.name);
    assert.equal(sends, 0, scenario.name);
    assert.equal(fake.logs[0]?.status, 'skipped', scenario.name);
  }
});

test('规则引擎：高敏动作三档策略与一次性 ScheduleGrant 绑定', async () => {
  const task = makeTask({
    actions: [{ commandId: 'door.unlock' }],
  });
  const denied = makeFakeStore(task, { policy: 'deny' });
  let deniedSends = 0;
  const deniedEngine = createScheduleRuleEngine(
    baseDeps(denied.store, {
      sendCommand: async () => {
        deniedSends += 1;
        return { ok: true };
      },
      getVehicleContext: async () => ({ vehicleTypeCode: 'EA', function: {} }),
    }),
  );
  const deniedResult = await deniedEngine.executeTask(task, { slot: 'slot_deny' });
  assert.equal(deniedResult.status, 'failed');
  assert.equal(deniedResult.errorCode, 'forbidden');
  assert.match(deniedResult.message ?? '', /deny/);
  assert.equal(deniedSends, 0);

  const allowed = makeFakeStore(task, { policy: 'rules_only' });
  const auths: Array<Record<string, unknown>> = [];
  const allowedEngine = createScheduleRuleEngine(
    baseDeps(allowed.store, {
      sendCommand: async (_def, _timeout, auth) => {
        auths.push(auth as unknown as Record<string, unknown>);
        return { ok: true };
      },
      getVehicleContext: async () => ({ vehicleTypeCode: 'EA', function: {} }),
    }),
  );
  const allowedResult = await allowedEngine.executeTask(task, { slot: 'slot_rules' });
  assert.equal(allowedResult.status, 'success');
  assert.equal(auths.length, 1);
  const grant = auths[0]!.grant as {
    commandId: string;
    mode: string;
    taskId: string;
    slot: string;
    uid: string;
    vin: string;
  };
  assert.equal(grant.commandId, 'door.unlock');
  assert.equal(grant.mode, 'rule');
  assert.equal(grant.taskId, task.id);
  assert.equal(grant.slot, 'slot_rules');
  assert.equal(grant.uid, 'uid_test');
  assert.equal(grant.vin, 'VIN_TEST_0001');
});

test('规则引擎：remote.start 适配 executeRemoteStart 且高敏需 grant', async () => {
  const task = makeTask({ actions: [{ commandId: 'remote.start' }] });
  const fake = makeFakeStore(task, { policy: 'all' });
  const calls: Array<Record<string, unknown>> = [];
  const engine = createScheduleRuleEngine(
    baseDeps(fake.store, {
      executeRemoteStart: async (input) => {
        calls.push(input as unknown as Record<string, unknown>);
        return { ok: true };
      },
    }),
  );
  const result = await engine.executeTask(task, { slot: 'slot_remote' });
  assert.equal(result.status, 'success');
  assert.equal(calls.length, 1);
  const auth = calls[0]!.auth as { origin?: string; grant?: { commandId?: string } };
  assert.equal(auth.origin, 'schedule');
  assert.equal(auth.grant?.commandId, 'remote.start');
});

test('规则引擎：remote.start deps.remoteStart 经真实 assertControlAllowed 校验 argsHash 一致', async () => {
  resetControlGate();
  const task = makeTask({ actions: [{ commandId: 'remote.start' }] });
  const fake = makeFakeStore(task, { policy: 'all', epoch: 7 });
  let checked = 0;
  let capturedAuth: Record<string, unknown> | null = null;
  const engine = createScheduleRuleEngine(
    baseDeps(fake.store, {
      now: () => 1_800_000_000_000,
      remoteStart: {
        fetchAuthData: async () => [base64Encode(syntheticAuthFrame(131, 1))],
        sendCommand: async (def, _timeout, auth) => {
          capturedAuth = auth as unknown as Record<string, unknown>;
          assert.doesNotThrow(() => {
            assertControlAllowed(auth, def.id, task.vin, 1_800_000_000_000, {
              uid: task.uid,
              args: def.msgContent,
              boundPileMac: null,
            });
            checked += 1;
          });
          return { ok: true, msgId: 'm1', echo: { code: 200, msg: '成功' } };
        },
      },
    }),
  );
  const result = await engine.executeTask(task, { slot: 'slot_remote_real' });
  assert.equal(result.status, 'success', result.message);
  assert.equal(checked, 1);
  assert.equal(capturedAuth?.origin, 'schedule');
  const grant = (capturedAuth as { grant?: { grantId?: string } } | null)?.grant;
  assert.ok(grant?.grantId);
  // finally 撤销后同一 grant 不能再次通过真实闸门。
  assert.throws(() =>
    assertControlAllowed(capturedAuth, 'remote.start', task.vin, 1_800_000_000_000, {
      uid: task.uid,
      args: (capturedAuth as { grant?: { argsHash?: string } }).grant?.argsHash ?? {},
    }),
  );
});

test('规则引擎：remote.start 使用 executeRemoteStart 时真实闸门校验 argsHash', async () => {
  resetControlGate();
  const task = makeTask({ actions: [{ commandId: 'remote.start' }] });
  const fake = makeFakeStore(task, { policy: 'all', epoch: 2 });
  let checked = 0;
  const engine = createScheduleRuleEngine(
    baseDeps(fake.store, {
      now: () => 1_800_000_000_000,
      executeRemoteStart: async (input) => {
        const auth = input.auth as { origin?: string; grant?: { argsHash?: string } };
        assert.equal(auth.origin, 'schedule');
        assertControlAllowed(input.auth, 'remote.start', task.vin, 1_800_000_000_000, {
          uid: task.uid,
          args: {},
          boundPileMac: null,
        });
        checked += 1;
        return { ok: true };
      },
    }),
  );
  const result = await engine.executeTask(task, { slot: 'slot_remote_exec' });
  assert.equal(result.status, 'success', result.message);
  assert.equal(checked, 1);
});

test('规则引擎：未绑桩私桩动作 fail-closed 并引导绑定', async () => {
  const task = makeTask({ actions: [{ commandId: 'pile.start' }] });
  const fake = makeFakeStore(task);
  let pileCalls = 0;
  const engine = createScheduleRuleEngine(
    baseDeps(fake.store, {
      pileRunner: async () => {
        pileCalls += 1;
      },
    }),
  );
  const result = await engine.executeTask(task, { slot: 'slot_unbound' });
  assert.equal(result.status, 'failed');
  assert.equal(result.errorCode, 'forbidden');
  assert.match(result.message ?? '', /车控 → 连接充电桩/);
  assert.equal(pileCalls, 0);
});

test('规则引擎：私桩错误统一映射中文（7f03 01 / E_BUSY / 蓝牙关闭 / 权限 / 超范围）', async () => {
  const cases: Array<{ error: unknown; pattern: RegExp }> = [
    { error: Object.assign(new Error('unexpected start-charging reply shape: payload=7f03 01'), { code: 'E_PILE_REJECTED' }), pattern: /未插枪.*已充满.*重复启动/ },
    { error: Object.assign(new Error('busy'), { code: 'E_BUSY' }), pattern: /正忙/ },
    { error: Object.assign(new Error('bluetooth off'), { code: 'E_BLUETOOTH_OFF' }), pattern: /蓝牙未开启/ },
    { error: Object.assign(new Error('permission denied'), { code: 'E_PERMISSION' }), pattern: /缺少蓝牙权限/ },
    { error: new Error('车辆不在蓝牙范围内'), pattern: /不在蓝牙范围/ },
  ];
  for (const item of cases) {
    const task = makeTask({ actions: [{ commandId: 'pile.start' }] });
    const fake = makeFakeStore(task, { boundPileMac: 'AA:BB:CC:DD:EE:FF' });
    const engine = createScheduleRuleEngine(
      baseDeps(fake.store, {
        pileRunner: async () => {
          throw item.error;
        },
      }),
    );
    const result = await engine.executeTask(task, { slot: 'slot_pile_err' });
    assert.equal(result.status, 'failed');
    assert.match(result.message ?? '', item.pattern);
  }
});

test('规则引擎：写后失败绝不重试整条任务；写前 429 指数退避最多 2 次', async () => {
  const task = makeTask({
    actions: [{ commandId: 'door.lock' }, { commandId: 'window.up' }],
  });
  const fake = makeFakeStore(task);
  let sendCalls = 0;
  const engine = createScheduleRuleEngine(
    baseDeps(fake.store, {
      sendCommand: async (def) => {
        sendCalls += 1;
        if (def.id === 'window.up') throw new Error('网络中断');
        return { ok: true };
      },
      getVehicleContext: async () => ({ vehicleTypeCode: 'EA', function: {} }),
    }),
  );
  const wroteResult = await engine.executeTask(task, { slot: 'slot_write_fail' });
  assert.equal(wroteResult.status, 'failed');
  assert.equal(sendCalls, 2);
  assert.equal(wroteResult.steps[0]?.status, 'success');
  assert.equal(wroteResult.steps[1]?.status, 'failed');

  const preTask = makeTask({ actions: [{ commandId: 'door.lock' }] });
  const preFake = makeFakeStore(preTask);
  let contextAttempts = 0;
  const sleeps: number[] = [];
  let preSends = 0;
  const preEngine = createScheduleRuleEngine(
    baseDeps(preFake.store, {
      retryBaseDelayMs: 10,
      getVehicleContext: async () => {
        contextAttempts += 1;
        if (contextAttempts <= 2) {
          const err = new Error('rate limited 429');
          (err as { status?: number }).status = 429;
          throw err;
        }
        return { vehicleTypeCode: 'EA', function: {} };
      },
      sendCommand: async () => {
        preSends += 1;
        return { ok: true };
      },
      sleep: async (ms) => {
        sleeps.push(ms);
      },
    }),
  );
  const preResult = await preEngine.executeTask(preTask, { slot: 'slot_pre_retry' });
  assert.equal(preResult.status, 'success');
  assert.equal(contextAttempts, 3);
  assert.deepEqual(sleeps, [10, 20]);
  assert.equal(preSends, 1);

  const authTask = makeTask({ actions: [{ commandId: 'door.lock' }] });
  const authFake = makeFakeStore(authTask);
  let authAttempts = 0;
  const authSleeps: number[] = [];
  const authEngine = createScheduleRuleEngine(
    baseDeps(authFake.store, {
      retryBaseDelayMs: 10,
      getVehicleContext: async () => {
        authAttempts += 1;
        throw new Error('auth 12010101 登录已失效');
      },
      sendCommand: async () => ({ ok: true }),
      sleep: async (ms) => {
        authSleeps.push(ms);
      },
    }),
  );
  const authResult = await authEngine.executeTask(authTask, { slot: 'slot_auth_no_retry' });
  assert.equal(authResult.status, 'failed');
  assert.equal(authAttempts, 1);
  assert.deepEqual(authSleeps, []);
});

test('规则引擎：冷却 / 日配额 / slot 幂等跳过', async () => {
  const now = 1_800_000_000_000;
  const task = makeTask({ actions: [{ commandId: 'door.lock' }], maxDailyRuns: 1, cooldownMs: 60_000 });
  const recentLog: ScheduleRunLog = {
    id: 'log_prev',
    taskId: task.id,
    taskTitle: task.title,
    mode: 'rule',
    triggerSource: 'alarm',
    slot: 'prev',
    status: 'success',
    steps: [],
    durationMs: 1,
    redactedSummary: 'ok',
    createdAt: now - 10_000,
  };
  const cooldownFake = makeFakeStore(task, { logs: [recentLog] });
  let sends = 0;
  const cooldownEngine = createScheduleRuleEngine(
    baseDeps(cooldownFake.store, {
      now: () => now,
      sendCommand: async () => {
        sends += 1;
        return { ok: true };
      },
    }),
  );
  const cooldownResult = await cooldownEngine.executeTask(task, { slot: 'slot_cool', now });
  assert.equal(cooldownResult.status, 'skipped');
  assert.equal(cooldownResult.errorCode, 'E_COOLDOWN');
  assert.equal(sends, 0);

  const oldLog = { ...recentLog, createdAt: now - 120_000 };
  const quotaFake = makeFakeStore(task, { logs: [oldLog] });
  const quotaEngine = createScheduleRuleEngine(
    baseDeps(quotaFake.store, {
      now: () => now,
      sendCommand: async () => {
        sends += 1;
        return { ok: true };
      },
    }),
  );
  const quotaResult = await quotaEngine.executeTask(task, { slot: 'slot_quota', now });
  assert.equal(quotaResult.status, 'skipped');
  assert.equal(quotaResult.errorCode, 'E_QUOTA');
  assert.equal(sends, 0);

  const slotFake = makeFakeStore(task, { claimSlot: async () => false });
  const slotEngine = createScheduleRuleEngine(
    baseDeps(slotFake.store, {
      now: () => now,
      sendCommand: async () => {
        sends += 1;
        return { ok: true };
      },
    }),
  );
  const slotResult = await slotEngine.executeTask(task, { slot: 'slot_dup', now });
  assert.equal(slotResult.status, 'skipped');
  assert.equal(slotResult.errorCode, 'E_SLOT_CLAIMED');
  assert.equal(sends, 0);
});

test('规则引擎：总预算剩余不足 15s 主动中断后续动作并记录超时', async () => {
  let clock = 1_800_000_000_000;
  const task = makeTask({
    actions: [{ commandId: 'door.lock' }, { commandId: 'window.up' }],
  });
  const fake = makeFakeStore(task);
  const sentIds: string[] = [];
  const engine = createScheduleRuleEngine(
    baseDeps(fake.store, {
      now: () => clock,
      getVehicleContext: async () => ({ vehicleTypeCode: 'EA', function: {} }),
      sendCommand: async (def) => {
        sentIds.push(def.id);
        if (def.id === 'door.lock') clock += 61_000;
        return { ok: true };
      },
    }),
  );
  const result = await engine.executeTask(task, { slot: 'slot_budget', now: clock });
  assert.deepEqual(sentIds, ['door.lock']);
  assert.equal(result.status, 'failed');
  assert.equal(result.errorCode, 'E_BUDGET_TIMEOUT');
  assert.equal(result.timeout, true);
  assert.equal(result.steps[1]?.status, 'skipped');
  assert.match(result.message ?? '', /剩余执行预算不足/);
});

test('规则引擎：dryRunRule 真实拉取守卫、零物理出口/零槽位/零日志/零通知', async () => {
  const task = makeTask({
    guards: { maxOutsideTempC: 10 },
    actions: [{ commandId: 'door.lock' }, { commandId: 'pile.start', waitSeconds: 5 }],
  });
  const fake = makeFakeStore(task, { boundPileMac: 'AA:BB:CC:DD:EE:FF' });
  let sends = 0;
  let piles = 0;
  let notifies = 0;
  let weatherCalls = 0;
  const result = await dryRunRule(
    task,
    baseDeps(fake.store, {
      sendCommand: async () => {
        sends += 1;
        return { ok: true };
      },
      pileRunner: async () => {
        piles += 1;
      },
      notifier: async () => {
        notifies += 1;
      },
      guardsDeps: {
        getPrivacySettings: async () => ({ allowLocation: true, allowWifi: false }),
        currentLocation: async () => ({ lat: 31.23, lon: 121.47 }),
        weatherClient: {
          async getWeather() {
            weatherCalls += 1;
            return { ok: true, temperatureC: 8, weatherText: '晴', precipitationProbabilityPercent: 0 } as never;
          },
        },
      },
    }),
    { slot: 'dry-slot', now: 1_800_000_000_000 },
  );
  assert.equal(result.dryRun, true);
  assert.equal(result.wouldRun, true);
  assert.equal(result.guards.snapshot.outsideTempC, 8);
  assert.deepEqual(result.plannedCommands, ['door.lock', 'pile.start']);
  assert.equal(result.actions.find((a) => a.commandId === 'pile.start')?.riskLevel, 'low');
  assert.equal(sends, 0);
  assert.equal(piles, 0);
  assert.equal(notifies, 0);
  assert.equal(weatherCalls, 1);
  assert.equal(fake.claims.length, 0);
  assert.equal(fake.logs.length, 0);
});

test('规则引擎：超限 waitSeconds 拒绝、最后一步不等待、异常释放单飞锁', async () => {
  const badTask = makeTask({
    actions: [{ commandId: 'door.lock', waitSeconds: 60 }],
  });
  const badFake = makeFakeStore(badTask);
  let badSends = 0;
  const badEngine = createScheduleRuleEngine(
    baseDeps(badFake.store, {
      sendCommand: async () => {
        badSends += 1;
        return { ok: true };
      },
    }),
  );
  const badResult = await badEngine.executeTask(badTask, { slot: 'slot_bad_wait' });
  assert.equal(badResult.status, 'failed');
  assert.equal(badResult.errorCode, 'E_INVALID_WAIT');
  assert.equal(badSends, 0);

  const lastTask = makeTask({
    actions: [{ commandId: 'door.lock', waitSeconds: 5 }],
  });
  const lastFake = makeFakeStore(lastTask);
  const sleeps: number[] = [];
  const lastEngine = createScheduleRuleEngine(
    baseDeps(lastFake.store, {
      sleep: async (ms) => {
        sleeps.push(ms);
      },
      sendCommand: async () => ({ ok: true }),
    }),
  );
  const lastResult = await lastEngine.executeTask(lastTask, { slot: 'slot_last_wait' });
  assert.equal(lastResult.status, 'success', lastResult.message);
  assert.deepEqual(sleeps, []);

  const errTask = makeTask({ actions: [{ commandId: 'door.lock' }] });
  const errFake = makeFakeStore(errTask);
  let errClock = 1_800_000_000_000;
  let first = true;
  const errEngine = createScheduleRuleEngine(
    baseDeps(errFake.store, {
      now: () => errClock,
      getVehicleContext: async () => ({ vehicleTypeCode: 'EA', function: {} }),
      sendCommand: async () => {
        if (first) {
          first = false;
          throw new Error('boom');
        }
        return { ok: true };
      },
    }),
  );
  const failed = await errEngine.executeTask(errTask, { slot: 'slot_err_lock' });
  assert.equal(failed.status, 'failed');
  errClock += 400_000;
  const retry = await errEngine.executeTask(errTask, { slot: 'slot_err_lock_2' });
  assert.notEqual(retry.errorCode, 'E_IN_FLIGHT');
  assert.equal(retry.status, 'success', retry.message);
});

test('规则引擎：通知 title/taskTitle/skippedReason 统一脱敏', async () => {
  const task = makeTask({
    title: '敏感标题 13800138000',
    actions: [{ commandId: 'door.lock' }],
    guards: { minBatteryPercent: 90 },
    notifyMode: 'every',
  });
  const fake = makeFakeStore(task);
  const notifications: Array<Record<string, unknown>> = [];
  const engine = createScheduleRuleEngine(
    baseDeps(fake.store, {
      notifier: async (payload) => {
        notifications.push(payload as unknown as Record<string, unknown>);
      },
      getVehicleSnapshot: async () => ({ batteryPercent: 10, online: true, pileConnected: false }),
    }),
  );
  const result = await engine.executeTask(task, { slot: 'slot_notify_redact' });
  assert.equal(result.status, 'skipped');
  assert.equal(notifications.length, 1);
  const payload = notifications[0]!;
  const serialized = JSON.stringify(payload);
  assert.equal(serialized.includes('13800138000'), false);
  assert.match(String(payload.title ?? ''), /定时任务/);
  assert.match(String(payload.taskTitle ?? ''), /敏感标题/);
});

test('规则引擎：单飞防重入，并发第二次触发跳过', async () => {
  const task = makeTask({ actions: [{ commandId: 'door.lock' }] });
  const fake = makeFakeStore(task);
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let inSend = false;
  const engine = createScheduleRuleEngine(
    baseDeps(fake.store, {
      getVehicleContext: async () => ({ vehicleTypeCode: 'EA', function: {} }),
      sendCommand: async () => {
        inSend = true;
        await gate;
        return { ok: true };
      },
    }),
  );
  const first = engine.executeTask(task, { slot: 'slot_1' });
  while (!inSend) await new Promise((resolve) => setTimeout(resolve, 1));
  const second = await engine.executeTask(task, { slot: 'slot_2' });
  assert.equal(second.status, 'skipped');
  assert.equal(second.errorCode, 'E_IN_FLIGHT');
  release();
  const firstResult = await first;
  assert.equal(firstResult.status, 'success');
});

test('模板库：五类模板、能力裁剪回退与绑桩/风险标注', () => {
  assert.equal(listScheduleTemplates().length, 5);
  const names = listScheduleTemplates().map((template) => template.name);
  for (const expected of ['冬日早晨预热', '睡前忘锁/关窗巡检', '低电量充电提醒', '地库私桩谷电充电', '下班前智能温控']) {
    assert.equal(names.includes(expected), true, expected);
  }
  const aiTemplate = getScheduleTemplate('offwork-climate-ai')!;
  assert.equal(aiTemplate.mode, 'agent');
  assert.equal(aiTemplate.risk.level, 'low');
  const aiPruned = pruneScheduleTemplate(aiTemplate, { vehicleTypeCode: 'EA' });
  assert.equal(aiPruned.available, true);
  assert.equal(aiPruned.risk.level, 'low');

  const winter = getScheduleTemplate('winter-morning-preheat')!;
  const prunedSupported = pruneScheduleTemplate(winter, {
    vehicleTypeCode: 'EA',
    function: {},
    boundPileMac: null,
  });
  assert.equal(prunedSupported.available, true);
  assert.equal(prunedSupported.actions?.some((a) => a.commandId === 'hvac.quickWarm'), true);
  assert.equal(prunedSupported.actions?.some((a) => a.commandId === 'seat.driver.heat'), true);

  const prunedFallback = pruneScheduleTemplate(winter, {
    vehicleTypeCode: 'DJ',
    function: {},
  });
  assert.equal(prunedFallback.available, true);
  assert.equal(prunedFallback.actions?.some((a) => a.commandId === 'hvac.quickWarm'), false);
  assert.equal(prunedFallback.actions?.some((a) => a.commandId === 'hvac.temp'), true);
  assert.equal(prunedFallback.actions?.some((a) => a.commandId === 'seat.driver.heat'), false);
  assert.equal(prunedFallback.withheldActions.some((item) => item.commandId === 'hvac.quickWarm'), true);

  const legacy = pruneScheduleTemplate(winter, { vehicleTypeCode: 'DM' });
  assert.equal(legacy.available, false);
  assert.match(legacy.skipReason ?? '', /MONA M03/);

  const pile = getScheduleTemplate('garage-offpeak-pile-charge')!;
  const pileUnbound = pruneScheduleTemplate(pile, { vehicleTypeCode: 'EA' });
  assert.equal(pileUnbound.available, true);
  assert.equal(pileUnbound.actions?.some((action) => action.commandId === 'pile.start'), true);
  assert.match(pileUnbound.risk.notes.join(' '), /车控 → 连接充电桩/);
  const pileBound = pruneScheduleTemplate(pile, {
    vehicleTypeCode: 'EA',
    boundPileMac: 'aa-bb-cc-dd-ee-ff',
  });
  assert.equal(pileBound.available, true);
  assert.equal(pileBound.risk.level, 'low');

  const sensitive = pruneScheduleTemplate(
    {
      ...winter,
      id: 'sensitive-test',
      actions: [{ commandId: 'door.unlock' }],
    },
    { vehicleTypeCode: 'EA' },
  );
  assert.equal(sensitive.risk.hasSensitiveAction, true);
  assert.equal(sensitive.risk.requiresPolicy, 'rules_only');
});
