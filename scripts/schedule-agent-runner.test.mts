import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  createScheduleAgentRunner,
  dryRunAgentTask,
  type ScheduleAgentRunnerDeps,
} from '../apps/mobile/src/core/ai/schedule-agent-runner.ts';
import { maskAiApiKey } from '../apps/mobile/src/core/ai/tool-engine.ts';
import { buildToolRegistry } from '../apps/mobile/src/core/ai/tool-registry.ts';
import { createScheduleRuntime } from '../apps/mobile/src/core/schedule-runtime.ts';
import { resolveScheduleEngineStore } from '../apps/mobile/src/core/schedule-rule-engine.ts';
import {
  hasScheduleTaskRunner,
  __resetScheduleTaskRegistryForTest,
} from '../apps/mobile/src/core/schedule-task-registry.ts';
import type {
  ChatCompletionResult,
  OpenAiClient,
  StreamChatRequest,
  ToolCall,
} from '../apps/mobile/src/core/ai/openai-client.ts';
import type { NormalizedVehicleContext } from '../apps/mobile/src/core/ai/vehicle-tools.ts';
import type {
  AgentScheduleTask,
  RuleScheduleTask,
  ScheduleRunLog,
  ScheduleTask,
} from '../packages/protocol/src/schedule-contracts.ts';

const API_KEY = 'sk-test-1234567890abcd';
const NOW = 1_800_000_000_000;

function makeAgentTask(overrides: Partial<AgentScheduleTask> = {}): AgentScheduleTask {
  return {
    id: 'task_agent_1',
    uid: 'uid_agent',
    vin: 'VIN_AGENT_0001',
    title: 'AI 定时温控',
    enabled: true,
    trigger: { kind: 'workdays', time: '17:30' },
    notifyMode: 'failure_only',
    maxDailyRuns: 3,
    cooldownMs: 300_000,
    externalTriggerEnabled: false,
    createdAt: NOW,
    updatedAt: NOW,
    mode: 'agent',
    prompt: '下班前把空调调到舒适温度',
    ...overrides,
  };
}

function makeRuleTask(overrides: Partial<RuleScheduleTask> = {}): RuleScheduleTask {
  return {
    id: 'task_rule_rt',
    uid: 'uid_agent',
    vin: 'VIN_AGENT_0001',
    title: '规则运行时任务',
    enabled: true,
    trigger: { kind: 'daily', time: '07:00' },
    notifyMode: 'failure_only',
    maxDailyRuns: 3,
    cooldownMs: 300_000,
    externalTriggerEnabled: true,
    createdAt: NOW,
    updatedAt: NOW,
    mode: 'rule',
    actions: [{ commandId: 'door.lock' }],
    ...overrides,
  };
}

function makeCtx(overrides: Partial<NormalizedVehicleContext> = {}): NormalizedVehicleContext {
  return {
    uid: 'uid_agent',
    vin: 'VIN_AGENT_0001',
    vehicleTypeCode: 'DP',
    vehicleTypeName: 'P7+',
    function: {},
    equipment: { camera360: true },
    permissions: { remoteControl: { isPermanent: true, expireTime: null } },
    status: {
      instant: {
        hvac: { hvac_on: 0, hvac_defrost: 0, hvac_temp: 24 },
        door: { driver_door_lock_st: 1, trunk_ajar_st: 0 },
        seat: {
          driver_seat_heat: 0,
          passenger_seat_heat: 0,
          driver_seat_ventilation: 0,
          passenger_seat_ventilation: 0,
          left_rear_seat_heat: 0,
          right_rear_seat_heat: 0,
        },
        ext: { soldier_camera_status: 0 },
        window: { front_left_window_position: 0, sky_sun_shade_position: 0 },
      },
      battery: { soc: 80 },
    } as never,
    isOwner: true,
    location: null,
    locationAvailable: false,
    ...overrides,
  };
}

function tc(id: string, name: string, args: Record<string, unknown>): ToolCall {
  return {
    id,
    type: 'function',
    function: { name, arguments: JSON.stringify(args) },
  };
}

function okResult(content: string, toolCalls: ToolCall[] = []): ChatCompletionResult {
  return {
    ok: true,
    content,
    reasoning: '',
    toolCalls,
    interrupted: false,
    cancelled: false,
  };
}

function errorResult(errorCode: string, content = ''): ChatCompletionResult {
  return {
    ok: false,
    content,
    reasoning: '',
    toolCalls: [],
    interrupted: false,
    cancelled: false,
    errorCode: errorCode as never,
    errorMessage: errorCode,
  };
}

function makeFakeClient(scripts: Array<(req: StreamChatRequest) => ChatCompletionResult | Promise<ChatCompletionResult>>) {
  const calls: StreamChatRequest[] = [];
  let index = 0;
  const client: OpenAiClient = {
    async streamChat(req) {
      calls.push({ ...req, messages: req.messages.map((m) => ({ ...m })) });
      const script = scripts[index];
      index += 1;
      if (!script) throw new Error(`unexpected extra model call #${index}`);
      return script(req);
    },
    async testConnection() {
      return { ok: true, latencyMs: 1, model: 'm' };
    },
    cancel() {},
  };
  return { client, calls };
}

function makeFakeStore(task: ScheduleTask | null, opts: {
  policy?: 'deny' | 'rules_only' | 'all';
  boundPileMac?: string | null;
  logs?: ScheduleRunLog[];
  claimSlot?: (input: { taskId: string; slot: string; vin: string }) => Promise<boolean>;
  verifyToken?: (token: string | null | undefined) => Promise<boolean>;
} = {}) {
  const logs: ScheduleRunLog[] = [...(opts.logs ?? [])];
  const claims: Array<{ taskId: string; slot: string; vin: string }> = [];
  const base = {
    async getTask(id: string) {
      return task && task.id === id ? task : null;
    },
    async getPolicy() {
      return opts.policy ?? 'deny';
    },
    async getEpoch() {
      return 5;
    },
    async getBoundPileMac() {
      return opts.boundPileMac ?? null;
    },
    async claimSlot(input: { taskId: string; slot: string; vin: string }) {
      claims.push(input);
      if (opts.claimSlot) return opts.claimSlot(input);
      return true;
    },
    async isSlotClaimed() {
      return false;
    },
    async appendLog(log: ScheduleRunLog) {
      logs.push(log);
      return log;
    },
    async listLogs() {
      return [...logs];
    },
    async verifyExternalTriggerToken(token: string | null | undefined) {
      if (opts.verifyToken) return opts.verifyToken(token);
      return token === 'good-token';
    },
  };
  return { store: resolveScheduleEngineStore(base), logs, claims };
}

function baseAgentDeps(
  store: ReturnType<typeof makeFakeStore>['store'],
  overrides: Partial<ScheduleAgentRunnerDeps> = {},
): ScheduleAgentRunnerDeps {
  return {
    store,
    now: () => NOW,
    sleep: async () => {},
    sessionStore: {
      init: async () => {},
      getState: () => ({ kind: 'active' }),
    },
    getConfigSummary: async () => ({
      configured: true,
      providerId: 'deepseek',
      baseUrl: 'https://api.deepseek.com',
      model: 'deepseek-chat',
      reasoningEffort: 'none',
      hasApiKey: true,
      maskedKey: maskAiApiKey(API_KEY),
    }),
    getApiKey: async () => API_KEY,
    getVehicleContext: async () => makeCtx(),
    ...overrides,
  };
}

test('AI 后台执行器：主动 sessionStore.init 后复用工具引擎执行低风险动作并写日志', async () => {
  const task = makeAgentTask();
  const fake = makeFakeStore(task);
  let initCalls = 0;
  const { client, calls } = makeFakeClient([
    () => okResult('', [tc('c1', 'control_vehicle', { commandId: 'hvac.on' })]),
    () => okResult('已为您打开空调'),
  ]);
  const sent: Array<{ id: string; auth: Record<string, unknown> }> = [];
  const notifies: Array<Record<string, unknown>> = [];
  const runner = createScheduleAgentRunner(
    baseAgentDeps(fake.store, {
      sessionStore: {
        init: async () => {
          initCalls += 1;
        },
        getState: () => ({ kind: 'active' }),
      },
      openAiClient: client,
      sendCommand: async (def, _timeout, auth) => {
        sent.push({ id: def.id, auth: auth as unknown as Record<string, unknown> });
        return { ok: true, msgId: 'm1', echo: { cmd_type: 1 } };
      },
      notifier: async (payload) => {
        notifies.push(payload as unknown as Record<string, unknown>);
      },
    }),
  );
  const result = await runner.executeTask(task, { slot: 'agent-slot-1' });
  assert.equal(result.status, 'success', result.message);
  assert.equal(result.ok, true);
  assert.equal(initCalls, 1);
  assert.equal(calls.length, 2);
  assert.equal(sent.length, 1);
  assert.equal(sent[0]!.id, 'hvac.on');
  assert.equal((sent[0]!.auth as { origin?: string }).origin, 'agent');
  assert.equal(result.log?.status, 'success');
  assert.equal(fake.logs.length, 1);
  assert.equal(fake.claims.length, 1);
  assert.equal(notifies.length, 0);
  assert.equal(result.steps.some((step) => step.commandId === 'hvac.on'), true);
});

test('AI 后台执行器：deny / rules_only 下高敏动作严禁自动签票，立即中断并返回 needs_confirmation 通知', async () => {
  for (const policy of ['deny', 'rules_only'] as const) {
    const task = makeAgentTask({ notifyMode: 'every' });
    const fake = makeFakeStore(task, { policy });
    const { client, calls } = makeFakeClient([
      () => okResult('', [tc('c1', 'control_vehicle', { commandId: 'door.unlock' })]),
    ]);
    let sends = 0;
    const notifies: Array<Record<string, unknown>> = [];
    const runner = createScheduleAgentRunner(
      baseAgentDeps(fake.store, {
        openAiClient: client,
        sendCommand: async () => {
          sends += 1;
          return { ok: true, msgId: 'm1' };
        },
        notifier: async (payload) => {
          notifies.push(payload as unknown as Record<string, unknown>);
        },
      }),
    );
    const result = await runner.executeTask(task, { slot: `slot_${policy}` });
    assert.equal(result.status, 'needs_confirmation', policy);
    assert.equal(result.errorCode, 'needs_confirmation', policy);
    assert.equal(result.pendingAction, 'door.unlock', policy);
    assert.equal(sends, 0, policy);
    assert.equal(calls.length, 1, policy);
    assert.equal(fake.logs[0]?.status, 'needs_confirmation', policy);
    assert.equal(fake.logs[0]?.pendingAction, 'door.unlock', policy);
    assert.equal(notifies.length, 1, policy);
    assert.equal(notifies[0]!.status, 'needs_confirmation', policy);
    assert.equal(notifies[0]!.pendingAction, 'door.unlock', policy);
  }
});

test('AI 后台执行器：policy=all 才放行高敏动作（一次性确认票绑定仍生效）', async () => {
  const task = makeAgentTask();
  const fake = makeFakeStore(task, { policy: 'all' });
  const { client } = makeFakeClient([
    () => okResult('', [tc('c1', 'control_vehicle', { commandId: 'door.unlock' })]),
    () => okResult('已解锁车门'),
  ]);
  const auths: Array<Record<string, unknown>> = [];
  const runner = createScheduleAgentRunner(
    baseAgentDeps(fake.store, {
      openAiClient: client,
      sendCommand: async (def, _timeout, auth) => {
        auths.push({ id: def.id, auth });
        return { ok: true, msgId: 'm1', echo: { cmd_type: 0 } };
      },
    }),
  );
  const result = await runner.executeTask(task, { slot: 'slot_all' });
  assert.equal(result.status, 'success', result.message);
  assert.equal(auths.length, 1);
  const auth = auths[0]!.auth as { origin?: string; ticket?: { commandId?: string } };
  assert.equal(auth.origin, 'agent');
  assert.equal(auth.ticket?.commandId, 'door.unlock');
});

test('AI 后台执行器：绑桩 pile.start 在 schedule AI 任务中可执行且保持绑桩上下文', async () => {
  const task = makeAgentTask();
  const fake = makeFakeStore(task, { boundPileMac: 'AA:BB:CC:DD:EE:FF' });
  const { client } = makeFakeClient([
    () => okResult('', [tc('c1', 'control_vehicle', { commandId: 'pile.start' })]),
    () => okResult('已启动私桩充电'),
  ]);
  const pileCalls: Array<Record<string, unknown>> = [];
  const runner = createScheduleAgentRunner(
    baseAgentDeps(fake.store, {
      boundPileMac: 'AA:BB:CC:DD:EE:FF',
      openAiClient: client,
      getVehicleContext: async () => makeCtx({ boundPileMac: 'AA:BB:CC:DD:EE:FF' }),
      pileRunner: async (request) => {
        pileCalls.push(request as unknown as Record<string, unknown>);
        return { ok: true };
      },
    }),
  );
  const result = await runner.executeTask(task, { slot: 'slot_pile_agent' });
  assert.equal(result.status, 'success', result.message);
  assert.equal(pileCalls.length, 1);
  const req = pileCalls[0] as {
    mac?: string;
    action?: string;
    auth?: { origin?: string; boundPileMac?: string };
  };
  assert.equal(req.mac, 'AA:BB:CC:DD:EE:FF');
  assert.equal(req.action, 'start');
  assert.equal(req.auth?.origin, 'agent');
  assert.equal(typeof req.epoch, 'number');
  assert.equal(req.boundPileMac, 'AA:BB:CC:DD:EE:FF');
});

test('AI 后台执行器：relogin / anonymous / cloudOffline 跳过并写中文原因，不调用模型', async () => {
  for (const scenario of [
    { kind: 'relogin', pattern: /登录已失效/, code: 'E_SESSION_RELOGIN' },
    { kind: 'anonymous', pattern: /当前未登录/, code: 'E_SESSION_ANONYMOUS' },
    { kind: 'cloudOffline', pattern: /离线/, code: 'E_CLOUD_OFFLINE' },
  ]) {
    const task = makeAgentTask();
    const fake = makeFakeStore(task);
    const { client, calls } = makeFakeClient([]);
    const runner = createScheduleAgentRunner(
      baseAgentDeps(fake.store, {
        openAiClient: client,
        sessionStore: { init: async () => {}, getState: () => ({ kind: scenario.kind }) },
        ...(scenario.kind === 'cloudOffline'
          ? { isCloudOffline: () => true, sessionStore: { init: async () => {}, getState: () => ({ kind: 'active' }) } }
          : {}),
      }),
    );
    const result = await runner.executeTask(task, { slot: `slot_${scenario.kind}` });
    assert.equal(result.status, 'skipped', scenario.kind);
    assert.equal(result.errorCode, scenario.code, scenario.kind);
    assert.match(result.message ?? '', scenario.pattern, scenario.kind);
    assert.equal(calls.length, 0, scenario.kind);
  }
});

test('AI 后台执行器：写前 429 指数退避重试 2 次；auth 不重试；写后错误不重试', async () => {
  const task = makeAgentTask();
  const fake = makeFakeStore(task);
  const retrySleeps: number[] = [];
  const retryClient = makeFakeClient([
    () => errorResult('rate_limited'),
    () => errorResult('network'),
    () => okResult('最终成功'),
  ]);
  const retryRunner = createScheduleAgentRunner(
    baseAgentDeps(fake.store, {
      openAiClient: retryClient.client,
      retryBaseDelayMs: 10,
      sleep: async (ms) => {
        retrySleeps.push(ms);
      },
    }),
  );
  const retryResult = await retryRunner.executeTask(task, { slot: 'slot_retry' });
  assert.equal(retryResult.status, 'success', retryResult.message);
  assert.equal(retryClient.calls.length, 3);
  assert.deepEqual(retrySleeps, [10, 20]);

  const authFake = makeFakeStore(task);
  const authSleeps: number[] = [];
  const authClient = makeFakeClient([() => errorResult('auth')]);
  const authRunner = createScheduleAgentRunner(
    baseAgentDeps(authFake.store, {
      openAiClient: authClient.client,
      retryBaseDelayMs: 10,
      sleep: async (ms) => {
        authSleeps.push(ms);
      },
    }),
  );
  const authResult = await authRunner.executeTask(task, { slot: 'slot_auth' });
  assert.equal(authResult.status, 'failed');
  assert.equal(authResult.errorCode, 'auth');
  assert.equal(authClient.calls.length, 1);
  assert.deepEqual(authSleeps, []);

  const writeFake = makeFakeStore(task);
  const writeClient = makeFakeClient([
    () => okResult('', [tc('c1', 'control_vehicle', { commandId: 'hvac.on' })]),
    () => errorResult('network'),
  ]);
  let writeSends = 0;
  const writeRunner = createScheduleAgentRunner(
    baseAgentDeps(writeFake.store, {
      openAiClient: writeClient.client,
      sendCommand: async () => {
        writeSends += 1;
        return { ok: true, msgId: 'm1', echo: { cmd_type: 1 } };
      },
    }),
  );
  const writeResult = await writeRunner.executeTask(task, { slot: 'slot_written' });
  assert.equal(writeResult.status, 'failed');
  assert.equal(writeSends, 1);
  assert.equal(writeClient.calls.length, 2);
});

test('AI 后台执行器：总预算不足 15s 时中断且不发起物理写入', async () => {
  let clock = NOW;
  const task = makeAgentTask();
  const fake = makeFakeStore(task);
  const { client } = makeFakeClient([
    () => {
      clock += 61_000;
      return okResult('', [tc('c1', 'control_vehicle', { commandId: 'hvac.on' })]);
    },
  ]);
  let sends = 0;
  const runner = createScheduleAgentRunner(
    baseAgentDeps(fake.store, {
      now: () => clock,
      openAiClient: client,
      sendCommand: async () => {
        sends += 1;
        return { ok: true, msgId: 'm1' };
      },
    }),
  );
  const result = await runner.executeTask(task, { slot: 'slot_budget' });
  assert.equal(result.status, 'failed');
  assert.equal(result.errorCode, 'E_BUDGET_TIMEOUT');
  assert.equal(result.timeout, true);
  assert.equal(sends, 0);
  assert.equal(fake.logs[0]?.status, 'failed');
});

test('AI 后台执行器：dryRunAgentTask 真实求值守卫/可用动作，零模型调用/物理出口/配额/槽位/日志', async () => {
  const task = makeAgentTask({ guards: { maxOutsideTempC: 10 } });
  const fake = makeFakeStore(task, { boundPileMac: 'AA:BB:CC:DD:EE:FF' });
  let modelCalls = 0;
  let weatherCalls = 0;
  let sends = 0;
  let piles = 0;
  let notifies = 0;
  const result = await dryRunAgentTask(
    task,
    baseAgentDeps(fake.store, {
      boundPileMac: 'AA:BB:CC:DD:EE:FF',
      getVehicleContext: async () => makeCtx({ boundPileMac: 'AA:BB:CC:DD:EE:FF' }),
      openAiClient: {
        async streamChat() {
          modelCalls += 1;
          return okResult('');
        },
        async testConnection() {
          return { ok: true, latencyMs: 1, model: 'm' };
        },
        cancel() {},
      },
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
    { slot: 'dry-agent' },
  );
  assert.equal(result.dryRun, true);
  assert.equal(result.wouldRun, true);
  assert.equal(result.guards.snapshot.outsideTempC, 8);
  assert.equal(result.availableActions.some((action) => action.commandId === 'pile.start'), true);
  assert.equal(modelCalls, 0);
  assert.equal(weatherCalls, 1);
  assert.equal(sends, 0);
  assert.equal(piles, 0);
  assert.equal(notifies, 0);
  assert.equal(fake.claims.length, 0);
  assert.equal(fake.logs.length, 0);
});

test('工具注册表：绑桩条件开放 pile.start/stop，schedule 裁剪 remoteView，未绑桩中文引导', () => {
  const unbound = buildToolRegistry({
    vehicle: {
      vin: 'V1',
      vehicleTypeCode: 'DP',
      permissions: { remoteControl: { isPermanent: true } },
      equipment: { camera360: true },
    },
    isOwner: true,
    origin: 'agent',
    boundPileMac: null,
  });
  assert.equal(unbound.actions.some((a) => a.id === 'pile.start'), false);
  assert.match(unbound.pileGuidance ?? '', /车控 → 连接充电桩/);
  const unboundResolved = unbound.resolveControlAction({ commandId: 'pile.start' });
  assert.equal(unboundResolved.ok, false);
  assert.match(unboundResolved.reason ?? '', /车控 → 连接充电桩/);

  const boundAgent = buildToolRegistry({
    vehicle: {
      vin: 'V1',
      vehicleTypeCode: 'DP',
      permissions: { remoteControl: { isPermanent: true } },
      equipment: { camera360: true },
    },
    isOwner: true,
    origin: 'agent',
    boundPileMac: 'aa-bb-cc-dd-ee-ff',
  });
  assert.equal(boundAgent.actions.some((a) => a.id === 'pile.start'), true);
  assert.equal(boundAgent.actions.some((a) => a.id === 'pile.stop'), true);
  assert.equal(boundAgent.actions.some((a) => a.id.startsWith('summon.')), false);
  assert.equal(boundAgent.actions.some((a) => a.id === 'remoteView.open'), true);
  assert.equal(boundAgent.pileGuidance, null);

  const boundSchedule = buildToolRegistry({
    vehicle: {
      vin: 'V1',
      vehicleTypeCode: 'DP',
      permissions: { remoteControl: { isPermanent: true } },
      equipment: { camera360: true },
    },
    isOwner: true,
    origin: 'schedule',
    boundPileMac: 'aa-bb-cc-dd-ee-ff',
  });
  assert.equal(boundSchedule.actions.some((a) => a.id === 'pile.start'), true);
  assert.equal(boundSchedule.actions.some((a) => a.id === 'pile.stop'), true);
  assert.equal(boundSchedule.actions.some((a) => a.id.startsWith('remoteView.')), false);
  assert.equal(boundSchedule.actions.some((a) => a.id.startsWith('summon.')), false);
});

test('运行时：注册 #62 runner、路由规则/AI、外部 token 校验、立即执行与通知出口', async () => {
  __resetScheduleTaskRegistryForTest();
  const ruleTask = makeRuleTask();
  const fake = makeFakeStore(ruleTask);
  const sent: string[] = [];
  const notifies: Array<Record<string, unknown>> = [];
  let runtimeNow = NOW;
  const runtime = createScheduleRuntime({
    store: fake.store,
    now: () => runtimeNow,
    sessionStore: { init: async () => {}, getState: () => ({ kind: 'active' }) },
    sendCommand: async (def) => {
      sent.push(def.id);
      return { ok: true, msgId: 'm1' };
    },
    notifier: async (payload) => {
      notifies.push(payload as unknown as Record<string, unknown>);
    },
  });
  assert.equal(hasScheduleTaskRunner(), true);
  const viaRegistry = await (await import('../apps/mobile/src/core/schedule-task-registry.ts')).runScheduleTask({
    taskId: ruleTask.id,
    slot: 'rt-1',
    triggerSource: 'alarm',
    vin: ruleTask.vin,
    uid: ruleTask.uid,
  });
  assert.equal(viaRegistry.status, 'success');
  assert.deepEqual(sent, ['door.lock']);
  runtimeNow += 400_000;

  const badExternal = await runtime.triggerExternal({ taskId: ruleTask.id, token: 'bad-token' });
  assert.equal(badExternal.status, 'failed');
  assert.equal(badExternal.errorCode, 'forbidden');
  assert.equal((await runtime.verifyExternalTriggerToken('good-token')), true);
  assert.equal((await runtime.verifyExternalTriggerToken('bad-token')), false);

  const goodExternal = await runtime.triggerExternal({
    taskId: ruleTask.id,
    token: 'good-token',
    slot: 'ext-1',
  });
  assert.equal(goodExternal.status, 'success');
  runtimeNow += 400_000;

  const runNow = await runtime.runNow({ taskId: ruleTask.id, slot: 'manual-1' });
  assert.equal(runNow.status, 'success');

  await runtime.dispatchNotification({
    taskId: ruleTask.id,
    taskTitle: ruleTask.title,
    title: '测试通知',
    body: '测试正文',
    status: 'success',
  });
  assert.equal(notifies.length, 1);

  const disabledExternalTask = makeRuleTask({ id: 'task_no_ext', externalTriggerEnabled: false });
  const fake2 = makeFakeStore(disabledExternalTask);
  const runtime2 = createScheduleRuntime({
    store: fake2.store,
    autoRegister: false,
    now: () => NOW,
    sendCommand: async () => ({ ok: true }),
  });
  const disabledResult = await runtime2.triggerExternal({
    taskId: disabledExternalTask.id,
    token: 'good-token',
  });
  assert.equal(disabledResult.status, 'failed');
  assert.match(disabledResult.message ?? '', /未开启外部触发/);

  runtime.dispose();
  assert.equal(hasScheduleTaskRunner(), false);
  runtime2.dispose();
});

test('静态边界：schedule-runtime 与规则引擎不 import native-schedule', () => {
  const runtimeSource = readFileSync(
    new URL('../apps/mobile/src/core/schedule-runtime.ts', import.meta.url),
    'utf8',
  );
  const engineSource = readFileSync(
    new URL('../apps/mobile/src/core/schedule-rule-engine.ts', import.meta.url),
    'utf8',
  );
  assert.equal(/from\s+['"][^'"]*native-schedule/.test(runtimeSource), false);
  assert.equal(/native-schedule/.test(engineSource), false);
});
