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
import { base64Encode } from '../packages/protocol/src/bytes.ts';
import { syntheticAuthFrame } from './remote-start-vectors.mts';
import {
  assertControlAllowed,
  consumeControlAuth,
  issueScheduleGrant,
  resetControlGate,
  revokeAllScheduleGrants,
  revokeScheduleGrant,
} from '../packages/protocol/src/ai-control-gate.ts';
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
import {
  executeVehicleAction,
  resolveTicketArgs,
  type NormalizedVehicleContext,
  type VehicleToolRuntime,
} from '../apps/mobile/src/core/ai/vehicle-tools.ts';
import {
  SCHEDULE_PENDING_CONFIRM_TTL_MS,
  type AgentScheduleTask,
  type RuleScheduleTask,
  type ScheduleRunLog,
  type ScheduleTask,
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
  let epoch = 5;
  const base = {
    async getTask(id: string) {
      return task && task.id === id ? task : null;
    },
    async getPolicy() {
      return opts.policy ?? 'deny';
    },
    async getEpoch() {
      return epoch;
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
    async updateLog(
      id: string,
      patch: Partial<Pick<ScheduleRunLog, 'status' | 'steps' | 'skippedReason' | 'errorCode' | 'redactedSummary' | 'pendingOutcome' | 'pendingResolvedAt'>>,
    ) {
      const index = logs.findIndex((item) => item.id === id);
      if (index < 0) return null;
      const merged = { ...logs[index]!, ...patch };
      logs[index] = merged;
      return merged;
    },
    async verifyExternalTriggerToken(token: string | null | undefined) {
      if (opts.verifyToken) return opts.verifyToken(token);
      return token === 'good-token';
    },
  };
  return {
    store: resolveScheduleEngineStore(base),
    logs,
    claims,
    getEpoch: () => epoch,
    bumpEpoch: () => {
      epoch += 1;
      revokeAllScheduleGrants();
      return epoch;
    },
  };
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
  assert.equal((sent[0]!.auth as { origin?: string }).origin, 'schedule');
  assert.equal((sent[0]!.auth as { mode?: string }).mode, 'agent');
  assert.equal((sent[0]!.auth as { policy?: string }).policy, 'deny');
  assert.equal((sent[0]!.auth as { uid?: string }).uid, 'uid_agent');
  assert.equal((sent[0]!.auth as { vin?: string }).vin, 'VIN_AGENT_0001');
  assert.equal((sent[0]!.auth as { epoch?: number }).epoch, 5);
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

test('AI 后台执行器：policy=all 才放行高敏动作（一次性 ScheduleGrant 绑定生效）', async () => {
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
  const auth = auths[0]!.auth as {
    origin?: string;
    mode?: string;
    policy?: string;
    taskId?: string;
    grant?: { commandId?: string; mode?: string; taskId?: string };
  };
  assert.equal(auth.origin, 'schedule');
  assert.equal(auth.mode, 'agent');
  assert.equal(auth.policy, 'all');
  assert.equal(auth.taskId, task.id);
  assert.equal(auth.grant?.commandId, 'door.unlock');
  assert.equal(auth.grant?.mode, 'agent');
  assert.equal(auth.grant?.taskId, task.id);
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
    epoch?: number;
    boundPileMac?: string;
    auth?: { origin?: string; boundPileMac?: string; epoch?: number };
  };
  assert.equal(req.mac, 'AA:BB:CC:DD:EE:FF');
  assert.equal(req.action, 'start');
  assert.equal(req.auth?.origin, 'schedule');
  assert.equal(req.auth?.boundPileMac, 'AA:BB:CC:DD:EE:FF');
  assert.equal(typeof req.epoch, 'number');
  assert.equal(typeof req.auth?.epoch, 'number');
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

test('AI 后台执行器：绑桩 pile.start 经真实 assertControlAllowed；policy=all 高敏 grant 经真实闸门且 finally 撤销', async () => {
  resetControlGate();
  const task = makeAgentTask();
  const boundMac = 'AA:BB:CC:DD:EE:FF';
  const pileFake = makeFakeStore(task, { boundPileMac: boundMac });
  const pileClient = makeFakeClient([
    () => okResult('', [tc('c1', 'control_vehicle', { commandId: 'pile.start' })]),
    () => okResult('已启动充电'),
  ]);
  let pileChecked = 0;
  const pileRunner = createScheduleAgentRunner(
    baseAgentDeps(pileFake.store, {
      boundPileMac: boundMac,
      openAiClient: pileClient.client,
      getVehicleContext: async () => makeCtx({ boundPileMac: boundMac }),
      pileRunner: async (request) => {
        const auth = request.auth as { origin?: string };
        assert.equal(auth.origin, 'schedule');
        assert.doesNotThrow(() =>
          assertControlAllowed(request.auth, `pile.${request.action}`, task.vin, NOW, {
            uid: task.uid,
            args: { mac: request.mac, action: request.action },
            boundPileMac: request.boundPileMac,
            mac: request.mac,
          }),
        );
        pileChecked += 1;
        return { ok: true };
      },
    }),
  );
  const pileResult = await pileRunner.executeTask(task, { slot: 'slot_pile_real_gate' });
  assert.equal(pileResult.status, 'success', pileResult.message);
  assert.equal(pileChecked, 1);

  const allFake = makeFakeStore(task, { policy: 'all' });
  const allClient = makeFakeClient([
    () => okResult('', [tc('c1', 'control_vehicle', { commandId: 'door.unlock' })]),
    () => okResult('已解锁'),
  ]);
  let capturedAuth: unknown = null;
  let capturedMsgContent: Record<string, unknown> | null = null;
  const allRunner = createScheduleAgentRunner(
    baseAgentDeps(allFake.store, {
      openAiClient: allClient.client,
      sendCommand: async (def, _timeout, auth) => {
        capturedAuth = auth;
        capturedMsgContent = def.msgContent;
        assert.doesNotThrow(() =>
          assertControlAllowed(auth, def.id, task.vin, NOW, {
            uid: task.uid,
            args: def.msgContent,
            boundPileMac: null,
          }),
        );
        return { ok: true, msgId: 'm1', echo: { cmd_type: 0 } };
      },
    }),
  );
  const allResult = await allRunner.executeTask(task, { slot: 'slot_all_real_gate' });
  assert.equal(allResult.status, 'success', allResult.message);
  assert.ok(capturedAuth);
  assert.ok(capturedMsgContent);
  assert.throws(() =>
    assertControlAllowed(capturedAuth as never, 'door.unlock', task.vin, NOW, {
      uid: task.uid,
      args: capturedMsgContent!,
    }),
  );
});

test('AI 后台执行器：执行中 bumpScheduleEpoch 撤销 grant 后物理下发被拒', async () => {
  resetControlGate();
  const task = makeAgentTask();
  const fake = makeFakeStore(task, { policy: 'all' });
  const { client } = makeFakeClient([
    () => okResult('', [tc('c1', 'control_vehicle', { commandId: 'door.unlock' })]),
    () => okResult('已解锁'),
  ]);
  let denied = 0;
  const runner = createScheduleAgentRunner(
    baseAgentDeps(fake.store, {
      openAiClient: client,
      sendCommand: async (def, _timeout, auth) => {
        fake.bumpEpoch();
        try {
          assertControlAllowed(auth, def.id, task.vin, NOW, {
            uid: task.uid,
            args: def.msgContent,
          });
        } catch {
          denied += 1;
          return { ok: false, msgId: '', error: 'epoch 已变化，授权撤销' };
        }
        return { ok: true, msgId: 'm1', echo: { cmd_type: 0 } };
      },
    }),
  );
  const result = await runner.executeTask(task, { slot: 'slot_epoch_revoke' });
  assert.equal(denied, 1);
  assert.notEqual(result.status, 'success');
});

test('R2 N-P1-2：schedule remote.start 在 fetchAuthData 期间 bumpScheduleEpoch 后严禁签发/下发 stepGrant', async () => {
  resetControlGate();
  const task = makeAgentTask();
  const fake = makeFakeStore(task, { policy: 'all' });
  const { client } = makeFakeClient([
    () => okResult('', [tc('c1', 'control_vehicle', { commandId: 'remote.start' })]),
    () => okResult('已远程启动'),
  ]);
  let fetchCalls = 0;
  let remoteSends = 0;
  const runner = createScheduleAgentRunner(
    baseAgentDeps(fake.store, {
      openAiClient: client,
      remoteStart: {
        fetchAuthData: async () => {
          fetchCalls += 1;
          fake.bumpEpoch();
          return [base64Encode(syntheticAuthFrame(131, 2))];
        },
        sendCommand: async () => {
          remoteSends += 1;
          return { ok: true, msgId: 'm1', echo: { code: 200, msg: '成功' } };
        },
      },
    }),
  );
  const result = await runner.executeTask(task, { slot: 'slot_remote_epoch_bump' });
  assert.equal(fetchCalls, 1);
  assert.equal(remoteSends, 0);
  assert.notEqual(result.status, 'success');
});

test('R2 N-P1-2：schedule 高敏 BLE 写前可证明失败回退云端时派生并消费独立 stepGrant，finally 撤销', async () => {
  resetControlGate();
  const ctx = makeCtx({ vehicleTypeCode: 'DF' });
  const registry = buildToolRegistry({
    vehicle: {
      vin: ctx.vin,
      vehicleTypeCode: 'DF',
      permissions: ctx.permissions,
      equipment: ctx.equipment,
      function: ctx.function,
    },
    isOwner: true,
    now: NOW,
  });
  const args = resolveTicketArgs('door.unlock', {}, 'DF', {});
  const makeAuth = (grant: ReturnType<typeof issueScheduleGrant>) => ({
    origin: 'schedule' as const,
    mode: 'agent' as const,
    policy: 'all' as const,
    uid: ctx.uid,
    vin: ctx.vin,
    epoch: 5,
    boundPileMac: null,
    taskId: 'task_agent_1',
    slot: 'slot_ble_fallback',
    grant,
  });

  const run = async (cloudConsumes: boolean) => {
    const parentGrant = issueScheduleGrant({
      uid: ctx.uid,
      vin: ctx.vin,
      epoch: 5,
      commandId: 'door.unlock',
      args,
      mode: 'agent',
      taskId: 'task_agent_1',
      now: NOW,
    });
    const auth = makeAuth(parentGrant);
    let bleCalls = 0;
    let cloudCalls = 0;
    let bleGrantId = '';
    let cloudGrantId = '';
    let capturedCloudAuth: unknown = null;
    const runtime: VehicleToolRuntime = {
      clock: () => NOW,
      pendingWindowMs: 10,
      getBinding: () => ({ uid: ctx.uid, vin: ctx.vin, epoch: 5 }),
      getContext: () => ctx,
      isTurnAlive: () => true,
      getScheduleEpoch: () => 5,
      bleWrite: async (req) => {
        bleCalls += 1;
        const reqAuth = req.auth as { origin?: string; grant?: { grantId?: string } };
        assert.equal(reqAuth.origin, 'schedule');
        bleGrantId = reqAuth.grant?.grantId ?? '';
        // authorizedBleWrite 已在进入回调前消费本步 stepGrant。
        assert.throws(() =>
          assertControlAllowed(req.auth, req.commandId ?? 'door.unlock', ctx.vin, NOW, {
            uid: ctx.uid,
            args: req.args ?? {},
            boundPileMac: null,
          }),
        );
        const err = new Error('车辆不在蓝牙范围内');
        err.name = 'BleOutOfRangeError';
        throw err;
      },
      sendCommand: async (def, _timeout, cloudAuth) => {
        cloudCalls += 1;
        capturedCloudAuth = cloudAuth;
        const rec = cloudAuth as { origin?: string; grant?: { grantId?: string } };
        assert.equal(rec.origin, 'schedule');
        cloudGrantId = rec.grant?.grantId ?? '';
        if (cloudConsumes) {
          assert.doesNotThrow(() =>
            assertControlAllowed(cloudAuth, def.id, ctx.vin, NOW, {
              uid: ctx.uid,
              args: def.msgContent,
              boundPileMac: null,
            }),
          );
        }
        return { ok: true, msgId: 'cloud' };
      },
    };
    const outcome = await executeVehicleAction({
      registry,
      actionId: 'door.unlock',
      args: {},
      auth: auth as never,
      expectedUid: ctx.uid,
      expectedVin: ctx.vin,
      expectedEpoch: 5,
      runtime,
    });
    return {
      outcome,
      bleCalls,
      cloudCalls,
      bleGrantId,
      cloudGrantId,
      parentGrant,
      auth,
      capturedCloudAuth,
    };
  };

  const consumedRun = await run(true);
  assert.equal(consumedRun.outcome.ok, true, consumedRun.outcome.message);
  assert.equal(consumedRun.bleCalls, 1);
  assert.equal(consumedRun.cloudCalls, 1);
  assert.ok(consumedRun.bleGrantId);
  assert.ok(consumedRun.cloudGrantId);
  assert.notEqual(consumedRun.cloudGrantId, consumedRun.bleGrantId);
  assert.throws(() =>
    assertControlAllowed(consumedRun.auth as never, 'door.unlock', ctx.vin, NOW, {
      uid: ctx.uid,
      args,
      boundPileMac: null,
    }),
  );
  assert.throws(() =>
    assertControlAllowed(consumedRun.capturedCloudAuth as never, 'door.unlock', ctx.vin, NOW, {
      uid: ctx.uid,
      args,
      boundPileMac: null,
    }),
  );
  assert.equal(revokeScheduleGrant(consumedRun.cloudGrantId), false);

  // 下游未消费 stepGrant 时，finally 必须撤销，不得残留可重放授权。
  const revokedRun = await run(false);
  assert.equal(revokedRun.outcome.ok, true, revokedRun.outcome.message);
  assert.ok(revokedRun.cloudGrantId);
  assert.throws(() =>
    assertControlAllowed(revokedRun.capturedCloudAuth as never, 'door.unlock', ctx.vin, NOW, {
      uid: ctx.uid,
      args,
      boundPileMac: null,
    }),
  );
});

test('R2 N-P1-2：已被撤销/已消费的 scheduleAuth.grant 传入 executeVehicleAction 立即拒绝', async () => {
  resetControlGate();
  const ctx = makeCtx({ vehicleTypeCode: 'DF' });
  const registry = buildToolRegistry({
    vehicle: {
      vin: ctx.vin,
      vehicleTypeCode: 'DF',
      permissions: ctx.permissions,
      equipment: ctx.equipment,
      function: ctx.function,
    },
    isOwner: true,
    now: NOW,
  });
  const args = resolveTicketArgs('door.unlock', {}, 'DF', {});
  const issueParent = () =>
    issueScheduleGrant({
      uid: ctx.uid,
      vin: ctx.vin,
      epoch: 5,
      commandId: 'door.unlock',
      args,
      mode: 'agent',
      taskId: 'task_agent_1',
      now: NOW,
    });
  const authWith = (grant: ReturnType<typeof issueScheduleGrant>) => ({
    origin: 'schedule' as const,
    mode: 'agent' as const,
    policy: 'all' as const,
    uid: ctx.uid,
    vin: ctx.vin,
    epoch: 5,
    boundPileMac: null,
    taskId: 'task_agent_1',
    grant,
  });
  let sends = 0;
  let bles = 0;
  const runtime: VehicleToolRuntime = {
    clock: () => NOW,
    pendingWindowMs: 10,
    getBinding: () => ({ uid: ctx.uid, vin: ctx.vin, epoch: 5 }),
    getContext: () => ctx,
    isTurnAlive: () => true,
    getScheduleEpoch: () => 5,
    bleWrite: async () => {
      bles += 1;
      return { code: 200 };
    },
    sendCommand: async () => {
      sends += 1;
      return { ok: true, msgId: 'm1' };
    },
  };

  const revokedGrant = issueParent();
  assert.equal(revokeScheduleGrant(revokedGrant.grantId), true);
  const revokedOutcome = await executeVehicleAction({
    registry,
    actionId: 'door.unlock',
    args: {},
    auth: authWith(revokedGrant) as never,
    expectedUid: ctx.uid,
    expectedVin: ctx.vin,
    expectedEpoch: 5,
    runtime,
  });
  assert.equal(revokedOutcome.ok, false);
  assert.equal(revokedOutcome.status, 'blocked');
  assert.match(revokedOutcome.message, /不存在或已被使用/);

  const consumedGrant = issueParent();
  assert.doesNotThrow(() =>
    consumeControlAuth(authWith(consumedGrant) as never, 'door.unlock', ctx.vin, NOW, {
      uid: ctx.uid,
      args,
      epoch: 5,
      boundPileMac: null,
    }),
  );
  const consumedOutcome = await executeVehicleAction({
    registry,
    actionId: 'door.unlock',
    args: {},
    auth: authWith(consumedGrant) as never,
    expectedUid: ctx.uid,
    expectedVin: ctx.vin,
    expectedEpoch: 5,
    runtime,
  });
  assert.equal(consumedOutcome.ok, false);
  assert.equal(consumedOutcome.status, 'blocked');
  assert.match(consumedOutcome.message, /不存在或已被使用/);
  assert.equal(sends, 0);
  assert.equal(bles, 0);
});

test('R2 P2-2：getEpoch 抛异常时 fail-closed，不回落 0 放行高敏签票/下发', async () => {
  resetControlGate();
  const task = makeAgentTask();
  const fake = makeFakeStore(task, { policy: 'all' });
  const failingStore = {
    ...fake.store,
    async getEpoch() {
      throw new Error('storage down');
    },
  };
  const { client } = makeFakeClient([
    () => okResult('', [tc('c1', 'control_vehicle', { commandId: 'door.unlock' })]),
    () => okResult('已解锁'),
  ]);
  let sends = 0;
  const runner = createScheduleAgentRunner(
    baseAgentDeps(failingStore, {
      openAiClient: client,
      sendCommand: async () => {
        sends += 1;
        return { ok: true, msgId: 'm1', echo: { cmd_type: 0 } };
      },
    }),
  );
  const result = await runner.executeTask(task, { slot: 'slot_epoch_throw' });
  assert.equal(sends, 0);
  assert.notEqual(result.status, 'success');
});

test('AI 后台执行器：其余高敏动作在 deny/rules_only 下均拦截并返回 needs_confirmation', async () => {
  const sensitiveActions = [
    'door.unlock',
    'trunk.open',
    'trunk.close',
    'window.down',
    'light.horn',
    'temp.park',
    'remote.start',
  ];
  for (const policy of ['deny', 'rules_only'] as const) {
    for (const commandId of sensitiveActions) {
      resetControlGate();
      const task = makeAgentTask();
      const fake = makeFakeStore(task, { policy });
      const { client } = makeFakeClient([
        () => okResult('', [tc('c1', 'control_vehicle', { commandId })]),
      ]);
      let sends = 0;
      const runner = createScheduleAgentRunner(
        baseAgentDeps(fake.store, {
          openAiClient: client,
          sendCommand: async () => {
            sends += 1;
            return { ok: true };
          },
          executeRemoteStart: async () => {
            sends += 1;
            return { ok: true };
          },
        }),
      );
      const result = await runner.executeTask(task, { slot: `slot_${policy}_${commandId}` });
      assert.equal(result.status, 'needs_confirmation', `${policy}:${commandId}`);
      assert.equal(result.pendingAction, commandId, `${policy}:${commandId}`);
      assert.equal(sends, 0, `${policy}:${commandId}`);
    }
  }
});

test('AI 后台执行器：maxToolSteps=3 封顶；上下文缺失/抛错 fail-closed；冷却/配额/槽位/单飞幂等', async () => {
  resetControlGate();
  const task = makeAgentTask();
  const fake = makeFakeStore(task);
  const { client, calls } = makeFakeClient([
    () =>
      okResult('', [
        tc('c1', 'control_vehicle', { commandId: 'hvac.on' }),
        tc('c2', 'control_vehicle', { commandId: 'window.up' }),
        tc('c3', 'control_vehicle', { commandId: 'door.lock' }),
        tc('c4', 'control_vehicle', { commandId: 'shade.close' }),
      ]),
    () => okResult('已执行'),
  ]);
  let sends = 0;
  const capRunner = createScheduleAgentRunner(
    baseAgentDeps(fake.store, {
      openAiClient: client,
      sendCommand: async () => {
        sends += 1;
        return { ok: true, msgId: 'm', echo: {} };
      },
    }),
  );
  await capRunner.executeTask(task, { slot: 'slot_cap' });
  assert.equal(sends <= 3, true);
  assert.equal(calls.length <= 2, true);

  const ctxFake = makeFakeStore(task);
  const ctxClient = makeFakeClient([() => okResult('不应调用模型')]);
  let ctxSends = 0;
  const ctxRunner = createScheduleAgentRunner(
    baseAgentDeps(ctxFake.store, {
      openAiClient: ctxClient.client,
      getVehicleContext: async () => {
        throw new Error('ctx failed');
      },
      sendCommand: async () => {
        ctxSends += 1;
        return { ok: true };
      },
    }),
  );
  const ctxResult = await ctxRunner.executeTask(task, { slot: 'slot_ctx_fail' });
  assert.notEqual(ctxResult.status, 'success');
  assert.equal(ctxSends, 0);
  assert.equal(ctxClient.calls.length, 0);

  let clock = NOW;
  const quotaFake = makeFakeStore(task);
  const quotaClient = makeFakeClient([() => okResult('已跳过')]);
  const quotaRunner = createScheduleAgentRunner(
    baseAgentDeps(quotaFake.store, {
      now: () => clock,
      openAiClient: quotaClient.client,
    }),
  );
  const first = await quotaRunner.executeTask(task, { slot: 'slot_quota_1' });
  assert.equal(first.status, 'success', first.message);
  clock += 1_000;
  const second = await quotaRunner.executeTask(task, { slot: 'slot_quota_2' });
  assert.equal(second.status, 'skipped');
  assert.match(second.message ?? '', /冷却|配额/);

  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let started = false;
  const flightFake = makeFakeStore(task);
  const flightClient = makeFakeClient([
    () => {
      started = true;
      return gate.then(() => okResult('已完成'));
    },
  ]);
  const flightRunner = createScheduleAgentRunner(
    baseAgentDeps(flightFake.store, { openAiClient: flightClient.client }),
  );
  const firstFlight = flightRunner.executeTask(task, { slot: 'slot_flight_1' });
  while (!started) await new Promise((resolve) => setTimeout(resolve, 1));
  const secondFlight = await flightRunner.executeTask(task, { slot: 'slot_flight_2' });
  assert.equal(secondFlight.status, 'skipped');
  assert.equal(secondFlight.errorCode, 'E_IN_FLIGHT');
  release();
  assert.equal((await firstFlight).status, 'success');
});

test('AI 后台执行器：deps.remoteStart 写前校验预算并标记已写，写后网络错误绝不重试', async () => {
  resetControlGate();
  const task = makeAgentTask();
  const fake = makeFakeStore(task, { policy: 'all' });
  const { client, calls } = makeFakeClient([
    () => okResult('', [tc('c1', 'control_vehicle', { commandId: 'remote.start' })]),
    () => errorResult('network'),
  ]);
  let remoteSends = 0;
  const runner = createScheduleAgentRunner(
    baseAgentDeps(fake.store, {
      openAiClient: client,
      remoteStart: {
        fetchAuthData: async () => [base64Encode(syntheticAuthFrame(131, 1))],
        sendCommand: async () => {
          remoteSends += 1;
          return { ok: true, msgId: 'm1', echo: { code: 200, msg: '成功' } };
        },
      },
    }),
  );
  const result = await runner.executeTask(task, { slot: 'slot_remote_no_retry' });
  assert.equal(remoteSends, 1);
  assert.equal(calls.length, 2);
  assert.notEqual(result.status, 'success');
});

test('AI 后台执行器：dryRun 在 deny/rules_only 下不把高敏动作标 allowed 或放进 plannedCommands', async () => {
  const task = makeAgentTask();
  for (const policy of ['deny', 'rules_only'] as const) {
    const fake = makeFakeStore(task, { policy });
    const result = await dryRunAgentTask(
      task,
      baseAgentDeps(fake.store, {
        getVehicleContext: async () => makeCtx(),
      }),
      { slot: `dry_${policy}` },
    );
    assert.equal(result.dryRun, true);
    assert.equal(result.policy, policy);
    const unlock = result.availableActions.find((a) => a.commandId === 'door.unlock');
    if (unlock) {
      assert.equal(unlock.riskLevel, 'forbidden', policy);
      assert.equal(unlock.status, 'forbidden', policy);
      assert.equal(unlock.requiresGrant, false, policy);
    }
    assert.equal(result.plannedCommands.includes('door.unlock'), false, policy);
  }
});

function makePendingLog(overrides: Partial<ScheduleRunLog> = {}): ScheduleRunLog {
  return {
    id: 'log_pending_1',
    taskId: 'task_confirm_1',
    taskTitle: '确认执行测试',
    mode: 'rule',
    triggerSource: 'alarm',
    slot: 'slot_pending',
    status: 'needs_confirmation',
    steps: [{ commandId: 'door.unlock', status: 'pending', detail: '等待人工确认' }],
    durationMs: 120,
    redactedSummary: '高敏动作等待人工确认',
    pendingAction: 'door.unlock',
    pendingActionArgs: {},
    createdAt: NOW,
    ...overrides,
  };
}

function makeConfirmTask(overrides: Partial<RuleScheduleTask> = {}): RuleScheduleTask {
  return makeRuleTask({
    id: 'task_confirm_1',
    uid: 'uid_confirm',
    vin: 'VIN_CONFIRM_0001',
    actions: [{ commandId: 'hvac.on' }, { commandId: 'door.unlock' }],
    ...overrides,
  });
}

function makeConfirmRuntime(
  task: RuleScheduleTask,
  log: ScheduleRunLog,
  opts: {
    sessionUid?: string;
    linkVin?: string | null;
    policy?: 'deny' | 'rules_only' | 'all';
    sendCommand?: (def: { id: string }, timeoutMs: number, auth: unknown) => Promise<unknown>;
    pileRunner?: (request: unknown) => Promise<unknown>;
    boundPileMac?: string | null;
    getEpoch?: () => Promise<number>;
  } = {},
) {
  const fake = makeFakeStore(task, {
    policy: opts.policy ?? 'deny',
    logs: [log],
    ...(opts.boundPileMac !== undefined ? { boundPileMac: opts.boundPileMac } : {}),
  });
  const store = opts.getEpoch ? { ...fake.store, getEpoch: opts.getEpoch } : fake.store;
  const sent: Array<{ id: string; auth: Record<string, unknown> }> = [];
  const runtime = createScheduleRuntime({
    store,
    autoRegister: false,
    now: () => NOW + 1000,
    sessionStore: {
      init: async () => {},
      getState: () => ({
        kind: 'active',
        session: { uid: opts.sessionUid ?? task.uid },
      }),
    },
    carLink: {
      vin: opts.linkVin === undefined ? task.vin : opts.linkVin,
      linkState: 'online',
    },
    getVehicleContext: async () => ({
      vehicleTypeCode: 'EA',
      function: {},
      status: null,
      uid: task.uid,
      isOwner: true,
    }),
    sendCommand: async (def, _timeout, auth) => {
      sent.push({ id: def.id, auth: auth as unknown as Record<string, unknown> });
      if (opts.sendCommand) return opts.sendCommand(def, _timeout, auth);
      return { ok: true, msgId: 'm1' };
    },
    pileRunner: (request) => {
      if (opts.pileRunner) return opts.pileRunner(request) as never;
      return Promise.resolve({ ok: true }) as never;
    },
  });
  return { fake, runtime, sent };
}

test('人工确认执行：approve=true 只执行唯一待确认动作，不改全局策略，写结果日志并防重放', async () => {
  resetControlGate();
  const task = makeConfirmTask();
  const log = makePendingLog({ taskId: task.id });
  const { fake, runtime, sent } = makeConfirmRuntime(task, log, { policy: 'deny' });
  const result = await runtime.confirmPendingAction({
    taskId: task.id,
    logId: log.id,
    approve: true,
    now: NOW + 1000,
  });
  assert.equal(result.ok, true, result.message);
  assert.equal(result.status, 'success');
  assert.deepEqual(sent.map((item) => item.id), ['door.unlock']);
  assert.equal(sent[0]!.auth.origin, 'schedule');
  assert.equal(sent[0]!.auth.policy, 'all');
  assert.ok(sent[0]!.auth.grant, '高敏确认动作必须携带一次性 grant');
  assert.equal(await fake.store.getPolicy(), 'deny', '全局策略绝不能被人工确认修改');
  const original = fake.logs.find((item) => item.id === log.id);
  assert.equal(original?.pendingOutcome, 'confirmed');
  assert.equal(original?.status, 'success');
  assert.equal(original?.steps[0]?.status, 'success');
  assert.equal(result.logId, log.id);
  assert.equal(fake.logs.length, 1, '只回写原日志，不追加第二条同状态日志，避免重复卡片与配额双计');
  assert.equal(fake.logs.filter((item) => item.id !== log.id).length, 0);
  // 防重放：同一 logId 第二次必须明确报错且不再下发。
  const replay = await runtime.confirmPendingAction({
    taskId: task.id,
    logId: log.id,
    approve: true,
    now: NOW + 2000,
  });
  assert.equal(replay.ok, false);
  assert.equal(replay.errorCode, 'E_PENDING_ALREADY_RESOLVED');
  assert.equal(sent.length, 1);
  runtime.dispose();
});

test('人工确认执行：使用 pendingActionArgs 还原动作参数（hvac.temp=24℃）且只下发该动作', async () => {
  const task = makeConfirmTask();
  const log = makePendingLog({
    taskId: task.id,
    pendingAction: 'hvac.temp',
    pendingActionArgs: { temperature: 24 },
  });
  let capturedDef: { id: string; msgContent?: Record<string, unknown> } | null = null;
  const { runtime, sent } = makeConfirmRuntime(task, log, {
    sendCommand: async (def) => {
      capturedDef = def as { id: string; msgContent?: Record<string, unknown> };
      return { ok: true, msgId: 'm1' };
    },
  });
  const result = await runtime.confirmPendingAction({
    taskId: task.id,
    logId: log.id,
    approve: true,
    now: NOW + 1000,
  });
  assert.equal(result.ok, true, result.message);
  assert.deepEqual(sent.map((item) => item.id), ['hvac.temp']);
  assert.equal(capturedDef?.id, 'hvac.temp');
  assert.equal(capturedDef?.msgContent?.cmd_value, 24);
  runtime.dispose();
});

test('人工确认执行：approve=false 取消不发任何指令，标记 dismissed 且不可再执行', async () => {
  const task = makeConfirmTask();
  const log = makePendingLog({ taskId: task.id });
  const { fake, runtime, sent } = makeConfirmRuntime(task, log);
  const result = await runtime.confirmPendingAction({
    taskId: task.id,
    logId: log.id,
    approve: false,
    now: NOW + 1000,
  });
  assert.equal(result.ok, true);
  assert.equal(result.status, 'skipped');
  assert.equal(result.pendingOutcome, 'dismissed');
  assert.equal(sent.length, 0);
  const original = fake.logs.find((item) => item.id === log.id);
  assert.equal(original?.pendingOutcome, 'dismissed');
  assert.equal(original?.status, 'skipped');
  assert.equal(await fake.store.getPolicy(), 'deny');
  const replay = await runtime.confirmPendingAction({
    taskId: task.id,
    logId: log.id,
    approve: true,
    now: NOW + 2000,
  });
  assert.equal(replay.ok, false);
  assert.equal(replay.errorCode, 'E_PENDING_ALREADY_RESOLVED');
  assert.equal(sent.length, 0);
  runtime.dispose();
});

test('人工确认执行：getEpoch 抛错时 fail-closed 拒绝执行且不下发', async () => {
  resetControlGate();
  const task = makeConfirmTask();
  const log = makePendingLog({ taskId: task.id });
  const { fake, runtime, sent } = makeConfirmRuntime(task, log, {
    getEpoch: async () => {
      throw new Error('storage down');
    },
  });
  const result = await runtime.confirmPendingAction({
    taskId: task.id,
    logId: log.id,
    approve: true,
    now: NOW + 1000,
  });
  assert.equal(result.ok, false);
  assert.equal(result.errorCode, 'E_EPOCH');
  assert.equal(sent.length, 0);
  assert.equal(fake.logs.length, 1);
  assert.equal(fake.logs[0]?.status, 'failed');
  runtime.dispose();
});

test('人工确认执行：永久禁止动作（summon.*）即使人工确认仍硬拒绝', async () => {
  resetControlGate();
  const task = makeConfirmTask();
  const log = makePendingLog({ taskId: task.id, pendingAction: 'summon.forward' });
  const { fake, runtime, sent } = makeConfirmRuntime(task, log, { policy: 'all' });
  const result = await runtime.confirmPendingAction({
    taskId: task.id,
    logId: log.id,
    approve: true,
    now: NOW + 1000,
  });
  assert.equal(result.ok, false);
  assert.equal(result.errorCode, 'forbidden');
  assert.equal(sent.length, 0);
  assert.equal(fake.logs.find((item) => item.id === log.id)?.pendingOutcome, 'confirmed');
  runtime.dispose();
});

test('人工确认执行：uid/vin 归属不匹配、过期日志均明确报错且不下发', async () => {
  resetControlGate();
  const task = makeConfirmTask();
  const log = makePendingLog({ taskId: task.id });
  const uidMismatch = makeConfirmRuntime(task, log, { sessionUid: 'uid_other' });
  const r1 = await uidMismatch.runtime.confirmPendingAction({
    taskId: task.id,
    logId: log.id,
    approve: true,
    now: NOW + 1000,
  });
  assert.equal(r1.ok, false);
  assert.equal(r1.errorCode, 'E_UID_MISMATCH');
  assert.equal(uidMismatch.sent.length, 0);
  uidMismatch.runtime.dispose();

  const vinMismatch = makeConfirmRuntime(task, log, { linkVin: 'VIN_OTHER_0001' });
  const r2 = await vinMismatch.runtime.confirmPendingAction({
    taskId: task.id,
    logId: log.id,
    approve: true,
    now: NOW + 1000,
  });
  assert.equal(r2.ok, false);
  assert.equal(r2.errorCode, 'E_VIN_MISMATCH');
  assert.equal(vinMismatch.sent.length, 0);
  vinMismatch.runtime.dispose();

  const expiredLog = makePendingLog({
    taskId: task.id,
    createdAt: NOW - SCHEDULE_PENDING_CONFIRM_TTL_MS - 1,
  });
  const expired = makeConfirmRuntime(task, expiredLog);
  const r3 = await expired.runtime.confirmPendingAction({
    taskId: task.id,
    logId: expiredLog.id,
    approve: true,
    now: NOW,
  });
  assert.equal(r3.ok, false);
  assert.equal(r3.errorCode, 'E_PENDING_EXPIRED');
  assert.equal(expired.sent.length, 0);
  assert.equal(
    expired.fake.logs.find((item) => item.id === expiredLog.id)?.pendingOutcome,
    'expired',
  );
  expired.runtime.dispose();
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
