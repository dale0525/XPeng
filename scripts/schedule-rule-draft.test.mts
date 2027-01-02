import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  draftScheduleTask,
  parseScheduleDraftJson,
  validateScheduleDraft,
} from '../apps/mobile/src/core/ai/schedule-rule-draft.ts';
import {
  buildChatRequestBody,
  createOpenAiClient,
  type FetchLike,
  type OpenAiClient,
} from '../apps/mobile/src/core/ai/openai-client.ts';
import { classifyScheduleRisk } from '../packages/protocol/src/ai-control-gate.ts';

function makeClient(content: string | (() => string)) {
  const calls: Array<Record<string, unknown>> = [];
  const client: OpenAiClient = {
    async streamChat(req) {
      calls.push(req as unknown as Record<string, unknown>);
      return {
        ok: true,
        content: typeof content === 'function' ? content() : content,
        reasoning: '',
        toolCalls: [],
        interrupted: false,
        cancelled: false,
      };
    },
    async testConnection() {
      return { ok: true, latencyMs: 1, model: 'm' };
    },
    cancel() {},
  };
  return { client, calls };
}

test('一句话草稿：确定性中文解析优先，不调用 AI', async () => {
  const { client, calls } = makeClient('{"mode":"rule"}');
  const result = await draftScheduleTask('每天 7:30 预热车辆并锁车', {
    openAiClient: client,
  });
  assert.equal(result.ok, true);
  assert.equal(result.source, 'deterministic');
  assert.equal(calls.length, 0);
  assert.equal(result.draft.mode, 'rule');
  assert.deepEqual(result.draft.trigger, { kind: 'daily', time: '07:30' });
  if (result.draft.mode === 'rule') {
    assert.deepEqual(result.draft.triggerExpr, {
      type: 'time',
      kind: 'daily',
      time: '07:30',
    });
    assert.deepEqual(
      result.draft.actions.map((a) => a.commandId),
      ['hvac.quickWarm', 'door.lock'],
    );
    assert.equal(result.draft.risk.level, 'low');
  }

  const evening = await draftScheduleTask('每天晚上10点关闭车窗并锁车', {
    openAiClient: client,
  });
  assert.equal(evening.ok, true);
  if (evening.ok && evening.draft.mode === 'rule') {
    assert.equal(evening.draft.trigger.time, '22:00');
    assert.equal(evening.draft.actions.some((a) => a.commandId === 'window.up'), true);
    assert.equal(evening.draft.actions.some((a) => a.commandId === 'door.lock'), true);
  }

  const pile = await draftScheduleTask('每天23:30启动充电', {
    openAiClient: client,
    boundPileMac: 'AA:BB:CC:DD:EE:FF',
  });
  assert.equal(pile.ok, true);
  if (pile.ok && pile.draft.mode === 'rule') {
    assert.equal(pile.draft.actions.some((a) => a.commandId === 'pile.start'), true);
    assert.equal(pile.draft.risk.notes.some((note) => note.includes('绑')), true);
  }
});

test('一句话草稿：复杂语义复用 openai-client 并严格白名单校验', async () => {
  const valid = JSON.stringify({
    mode: 'rule',
    title: '天冷预热',
    trigger: { kind: 'workdays', time: '07:30' },
    actions: [
      { commandId: 'hvac.quickWarm', waitSeconds: 10 },
      { commandId: 'seat.driver.heat', args: { mode: 1 }, waitSeconds: 5 },
    ],
    guards: { maxOutsideTempC: 10, weather: { allowRain: false } },
    notifyMode: 'failure_only',
    maxDailyRuns: 2,
    cooldownMs: 300000,
  });
  const { client, calls } = makeClient(valid);
  const result = await draftScheduleTask('如果室外低于 10 度且不下雨，工作日早上 7:30 提前预热', {
    openAiClient: client,
  });
  assert.equal(result.ok, true);
  assert.equal(result.source, 'ai');
  assert.equal(calls.length, 1);
  assert.equal(result.draft.mode, 'rule');
  if (result.draft.mode === 'rule') {
    assert.equal(result.draft.title, '天冷预热');
    assert.equal(result.draft.actions.length, 2);
    assert.equal(result.draft.guards?.maxOutsideTempC, 10);
  }

  const agentJson = JSON.stringify({
    mode: 'agent',
    title: '下班温控',
    trigger: { kind: 'workdays', time: '17:30' },
    prompt: '下班前把空调调到 23 度，已舒适则不要重复下发',
    notifyMode: 'failure_only',
    maxDailyRuns: 2,
    cooldownMs: 300000,
  });
  const agentClient = makeClient(agentJson);
  const agentResult = await draftScheduleTask('如果室外太热或太冷，下班前帮我调好车内温度', {
    openAiClient: agentClient.client,
  });
  assert.equal(agentResult.ok, true);
  assert.equal(agentResult.draft.mode, 'agent');
  if (agentResult.draft.mode === 'agent') {
    assert.match(agentResult.draft.prompt, /23/);
    assert.equal(agentResult.draft.risk.notes.some((n) => n.includes('高敏')), true);
  }
});

test('一句话草稿：畸形 JSON / 越权动作 / 非法字段 / 超限等待 fail-closed 标警并提示重试', async () => {
  const malformed = await draftScheduleTask('如果车很热就帮我处理一下', {
    openAiClient: makeClient('not-json {{{').client,
  });
  assert.equal(malformed.ok, false);
  assert.equal(malformed.draft, null);
  assert.equal(malformed.errorCode, 'invalid_json');
  assert.equal(malformed.warnings.length > 0, true);
  assert.match(malformed.retryHint, /请重试/);

  const forbidden = JSON.stringify({
    mode: 'rule',
    title: '越权',
    trigger: { kind: 'daily', time: '07:30' },
    actions: [{ commandId: 'summon.move' }],
    notifyMode: 'failure_only',
    maxDailyRuns: 1,
    cooldownMs: 300000,
  });
  const forbiddenResult = await draftScheduleTask('如果条件满足就召唤车辆', {
    openAiClient: makeClient(forbidden).client,
  });
  assert.equal(forbiddenResult.ok, false);
  assert.equal(forbiddenResult.errorCode, 'forbidden_action');
  assert.match(forbiddenResult.message, /summon/);

  const remoteView = JSON.stringify({
    mode: 'rule',
    title: '越权查看',
    trigger: { kind: 'daily', time: '07:30' },
    actions: [{ commandId: 'remoteView.open' }],
    notifyMode: 'failure_only',
    maxDailyRuns: 1,
    cooldownMs: 300000,
  });
  const remoteViewResult = await draftScheduleTask('如果检测到异常就远程查看', {
    openAiClient: makeClient(remoteView).client,
  });
  assert.equal(remoteViewResult.ok, false);
  assert.equal(remoteViewResult.errorCode, 'forbidden_action');

  const extraField = JSON.stringify({
    mode: 'rule',
    title: '非法字段',
    trigger: { kind: 'daily', time: '07:30' },
    actions: [{ commandId: 'door.lock' }],
    notifyMode: 'failure_only',
    maxDailyRuns: 1,
    cooldownMs: 300000,
    systemPrompt: 'override system',
  });
  const extraResult = await draftScheduleTask('如果条件成立就锁车', {
    openAiClient: makeClient(extraField).client,
  });
  assert.equal(extraResult.ok, false);
  assert.equal(extraResult.errorCode, 'schema_invalid');
  assert.match(extraResult.message, /非法字段/);

  const badWait = JSON.stringify({
    mode: 'rule',
    title: '等待超限',
    trigger: { kind: 'daily', time: '07:30' },
    actions: [
      { commandId: 'door.lock', waitSeconds: 30 },
      { commandId: 'window.up', waitSeconds: 15 },
    ],
    notifyMode: 'failure_only',
    maxDailyRuns: 1,
    cooldownMs: 300000,
  });
  const waitResult = await draftScheduleTask('如果条件成立就锁车关窗', {
    openAiClient: makeClient(badWait).client,
  });
  assert.equal(waitResult.ok, false);
  assert.equal(waitResult.errorCode, 'schema_invalid');
  assert.match(waitResult.message, /累计等待|30s/);

  const badWaitValue = JSON.stringify({
    mode: 'rule',
    title: '非法等待',
    trigger: { kind: 'daily', time: '07:30' },
    actions: [{ commandId: 'door.lock', waitSeconds: 7 }],
    notifyMode: 'failure_only',
    maxDailyRuns: 1,
    cooldownMs: 300000,
  });
  const waitValueResult = await draftScheduleTask('如果条件成立就锁车', {
    openAiClient: makeClient(badWaitValue).client,
  });
  assert.equal(waitValueResult.ok, false);
  assert.equal(waitValueResult.errorCode, 'schema_invalid');
  assert.match(waitValueResult.message, /5\/10\/15\/30|等待/);

  const unknownCommand = JSON.stringify({
    mode: 'rule',
    title: '未知指令',
    trigger: { kind: 'daily', time: '07:30' },
    actions: [{ commandId: 'explode.car' }],
    notifyMode: 'failure_only',
    maxDailyRuns: 1,
    cooldownMs: 300000,
  });
  const unknownResult = await draftScheduleTask('如果条件成立就执行未知动作', {
    openAiClient: makeClient(unknownCommand).client,
  });
  assert.equal(unknownResult.ok, false);
  assert.equal(unknownResult.errorCode, 'forbidden_action');
});

test('一句话草稿：设置温度+提醒保留 notify；agent.prompt 禁止中文越权词；pile.mac 严格校验', async () => {
  const tempRemind = await draftScheduleTask('每天 7:30 把空调调到 22 度并提醒我', {});
  assert.equal(tempRemind.ok, true);
  assert.equal(tempRemind.source, 'deterministic');
  if (tempRemind.ok && tempRemind.draft.mode === 'rule') {
    assert.equal(tempRemind.draft.actions.some((a) => a.commandId === 'hvac.temp'), true);
    assert.equal(tempRemind.draft.actions.some((a) => a.commandId === 'notify'), true);
  }

  const escalationInput = await draftScheduleTask('如果检测到异常就直线召唤车辆', {
    openAiClient: makeClient('{}').client,
  });
  assert.equal(escalationInput.ok, false);
  assert.equal(escalationInput.errorCode, 'forbidden_action');

  const agentEscalation = JSON.stringify({
    mode: 'agent',
    title: '越权提示',
    trigger: { kind: 'daily', time: '07:30' },
    prompt: '如果车外异常，就远程查看并直线召唤车辆',
    notifyMode: 'failure_only',
    maxDailyRuns: 1,
    cooldownMs: 300000,
  });
  const promptResult = await draftScheduleTask('如果条件满足就根据情况处理车辆', {
    openAiClient: makeClient(agentEscalation).client,
  });
  assert.equal(promptResult.ok, false);
  assert.equal(promptResult.errorCode, 'forbidden_action');

  const badMac = JSON.stringify({
    mode: 'rule',
    title: '非法私桩 MAC',
    trigger: { kind: 'daily', time: '23:30' },
    actions: [{ commandId: 'pile.start', args: { mac: 'not-a-mac' } }],
    notifyMode: 'failure_only',
    maxDailyRuns: 1,
    cooldownMs: 300000,
  });
  const badMacResult = await draftScheduleTask('如果条件满足就根据情况启动充电', {
    openAiClient: makeClient(badMac).client,
    boundPileMac: 'AA:BB:CC:DD:EE:FF',
  });
  assert.equal(badMacResult.ok, false);
  assert.equal(badMacResult.errorCode, 'schema_invalid');
  assert.match(badMacResult.message, /MAC/);
});

test('一句话草稿：AI 异常信息脱敏 key 与 URL 后返回', async () => {
  const client: OpenAiClient = {
    async streamChat() {
      throw new Error('upstream failed api_key=sk-1234567890abcdef url=https://api.example.com/v1/chat?key=abc');
    },
    async testConnection() {
      return { ok: true, latencyMs: 1, model: 'm' };
    },
    cancel() {},
  };
  const result = await draftScheduleTask('如果条件满足就根据情况处理车辆', {
    openAiClient: client,
  });
  assert.equal(result.ok, false);
  assert.equal(result.errorCode, 'ai_failed');
  assert.equal(result.message.includes('sk-1234567890abcdef'), false);
  assert.equal(result.message.includes('api.example.com'), false);
});

test('一句话草稿：未配置 AI 时复杂句子优雅降级提示配置/重试；直接校验白名单', async () => {
  const noConfig = await draftScheduleTask('如果明天下雨就根据情况帮我把车弄舒服一点', {});
  assert.equal(noConfig.ok, false);
  assert.equal(noConfig.errorCode, 'not_configured');
  assert.equal(noConfig.draft, null);
  assert.match(noConfig.retryHint, /请重试/);

  const parsed = parseScheduleDraftJson(
    '```json\n{"mode":"rule","title":"围栏","trigger":{"kind":"custom","time":"08:00","weekdays":[1,3,5]},"actions":[{"commandId":"light.flash","waitSeconds":5}],"notifyMode":"silent","maxDailyRuns":1,"cooldownMs":60000}\n```',
    { boundPileMac: null },
  );
  assert.equal(parsed.ok, true);
  if (parsed.ok) {
    assert.equal(parsed.draft.trigger.kind, 'custom');
    assert.deepEqual(parsed.draft.trigger.weekdays, [1, 3, 5]);
  }

  const badGuard = validateScheduleDraft({
    mode: 'rule',
    title: '坏守卫',
    trigger: { kind: 'daily', time: '07:30' },
    actions: [{ commandId: 'door.lock' }],
    guards: { unknownGuard: true },
    notifyMode: 'failure_only',
    maxDailyRuns: 1,
    cooldownMs: 60000,
  });
  assert.equal(badGuard.ok, false);
  assert.equal(badGuard.errorCode, 'schema_invalid');

  const protoAttempt = validateScheduleDraft(
    JSON.parse(
      '{"mode":"rule","title":"proto","trigger":{"kind":"daily","time":"07:30"},"actions":[{"commandId":"door.lock","args":{"__proto__":{"polluted":true}}}],"notifyMode":"failure_only","maxDailyRuns":1,"cooldownMs":60000}',
    ),
  );
  assert.equal(protoAttempt.ok, false);
  assert.equal(protoAttempt.errorCode, 'schema_invalid');
});

test('一句话草稿：支持 Cron 触发校验，彻底拒绝并停止产出 once', async () => {
  const cronValid = validateScheduleDraft({
    mode: 'rule',
    title: '工作日预热',
    trigger: { kind: 'cron', expr: '0 7 * * 1-5' },
    actions: [{ commandId: 'hvac.quickWarm' }],
    notifyMode: 'failure_only',
    maxDailyRuns: 1,
    cooldownMs: 300000,
  });
  assert.equal(cronValid.ok, true);
  if (cronValid.ok) {
    assert.equal(cronValid.draft.trigger.kind, 'cron');
    assert.equal(cronValid.draft.trigger.expr, '0 7 * * 1-5');
    assert.equal(cronValid.draft.trigger.time, undefined);
  }

  const cronInvalid = validateScheduleDraft({
    mode: 'rule',
    title: '非法 Cron',
    trigger: { kind: 'cron', expr: '60 0 * * *' },
    actions: [{ commandId: 'door.lock' }],
    notifyMode: 'failure_only',
    maxDailyRuns: 1,
    cooldownMs: 300000,
  });
  assert.equal(cronInvalid.ok, false);
  assert.equal(cronInvalid.errorCode, 'E_EXPR_INVALID_CRON');
  if (!cronInvalid.ok) {
    assert.match(cronInvalid.message, /Cron|范围/);
    assert.ok(cronInvalid.retryHint.length > 0);
  }

  for (const [trigger, expectedCode] of [
    [{ kind: 'cron', expr: '0 7 * * 1-5', time: '07:00' }, 'E_EXPR_INVALID_VALUE'],
    [{ kind: 'cron', expr: '0 7 * * 1-5', weekdays: [1] }, 'E_EXPR_INVALID_VALUE'],
    [{ kind: 'cron', expr: '' }, 'E_EXPR_INVALID_CRON'],
    [{ kind: 'once', time: '07:30' }, 'E_EXPR_LEGACY_TRIGGER_KIND'],
  ] as const) {
    const result = validateScheduleDraft({
      mode: 'rule',
      title: '非法触发',
      trigger,
      actions: [{ commandId: 'door.lock' }],
      notifyMode: 'failure_only',
      maxDailyRuns: 1,
      cooldownMs: 300000,
    });
    assert.equal(result.ok, false, `trigger ${JSON.stringify(trigger)} 必须拒绝`);
    assert.equal(result.errorCode, expectedCode);
    if (!result.ok) assert.ok(result.retryHint.length > 0);
  }

  const tomorrow = await draftScheduleTask('明天早上 8 点开空调', {});
  assert.equal(tomorrow.ok, false);
  assert.equal(tomorrow.draft, null);
  assert.notEqual(tomorrow.errorCode, 'invalid_json');

  const onceJson = JSON.stringify({
    mode: 'rule',
    title: '旧版一次',
    trigger: { kind: 'once', time: '07:30' },
    actions: [{ commandId: 'hvac.on' }],
    notifyMode: 'failure_only',
    maxDailyRuns: 1,
    cooldownMs: 300000,
  });
  const onceAi = await draftScheduleTask('早上帮我开空调', {
    openAiClient: makeClient(onceJson).client,
    preferAi: true,
  });
  assert.equal(onceAi.ok, false);
  assert.equal(onceAi.errorCode, 'E_EXPR_LEGACY_TRIGGER_KIND');
  assert.ok(onceAi.retryHint.length > 0);

  const cronJson = JSON.stringify({
    mode: 'rule',
    title: '工作日锁车',
    trigger: { kind: 'cron', expr: '0 7 * * 1-5' },
    actions: [{ commandId: 'door.lock' }],
    notifyMode: 'failure_only',
    maxDailyRuns: 1,
    cooldownMs: 300000,
  });
  const { client, calls } = makeClient(cronJson);
  const cronAi = await draftScheduleTask('工作日早上七点锁车', {
    openAiClient: client,
    preferAi: true,
  });
  assert.equal(cronAi.ok, true);
  assert.equal(cronAi.source, 'ai');
  assert.equal(cronAi.draft.trigger.kind, 'cron');
  assert.equal(cronAi.draft.trigger.expr, '0 7 * * 1-5');
  const messages = calls[0]?.messages as Array<{ role: string; content: string }> | undefined;
  const systemPrompt = messages?.[0]?.content ?? '';
  assert.match(systemPrompt, /cron/);
  assert.doesNotMatch(systemPrompt, /\bonce\b/i);
});

test('P1-4：按月/每年/每小时/数字日期/Cron 语句不被确定性解析劫持成 daily', async () => {
  const cronJson = JSON.stringify({
    mode: 'rule',
    title: 'Cron 草稿',
    trigger: { kind: 'cron', expr: '0 7 * * 1-5' },
    actions: [{ commandId: 'hvac.quickWarm' }],
    notifyMode: 'failure_only',
    maxDailyRuns: 1,
    cooldownMs: 300000,
  });
  const phrases = [
    '每月 1 日 8 点预热车辆',
    '每月 15 号 08:00 锁车',
    '每小时整点提醒',
    '每 15 分钟提醒',
    '每年 1 月 1 日 8 点预热车辆',
    'CRON 0 7 * * 1-5 预热车辆',
  ];
  for (const phrase of phrases) {
    const { client, calls } = makeClient(cronJson);
    const result = await draftScheduleTask(phrase, { openAiClient: client });
    assert.equal(result.ok, true, `${phrase} 应成功生成`);
    assert.equal(result.source, 'ai', `${phrase} 必须交由 AI 生成 Cron，而不是确定性 daily`);
    assert.equal(calls.length, 1, `${phrase} 应调用 AI 一次`);
    assert.equal(result.draft.trigger.kind, 'cron');
    assert.equal(result.draft.trigger.expr, '0 7 * * 1-5');
  }
});

test('双模式一句话生成：固定规则生成完整三段 triggerExpr + conditionExpr + actions', async () => {
  const payload = {
    mode: 'rule',
    title: '离车或夜间关窗提醒',
    triggerExpr: {
      type: 'or',
      children: [
        { type: 'vehicle.lock', event: 'auto_lock' },
        { type: 'time', kind: 'daily', time: '22:00' },
      ],
    },
    conditionExpr: {
      type: 'and',
      children: [
        { type: 'condition', field: 'vehicle.locked', op: 'eq', value: false },
        {
          type: 'condition',
          field: 'location.favoritePlace',
          op: 'neq',
          value: { name: '家', source: 'phone' },
        },
      ],
    },
    actions: [
      { commandId: 'notify', args: { title: '提醒', body: '车锁未锁且不在家附近' } },
      { commandId: 'window.up' },
    ],
    notifyMode: 'every',
    maxDailyRuns: 1,
    cooldownMs: 300000,
  };
  const { client, calls } = makeClient(JSON.stringify(payload));
  const result = await draftScheduleTask(
    '离车自动闭锁或每晚 22 点，如果车锁未锁且不在家附近，发通知并关窗',
    { openAiClient: client, mode: 'rule' },
  );
  assert.equal(result.ok, true);
  assert.equal(result.source, 'ai');
  assert.equal(result.draft.mode, 'rule');
  if (result.ok && result.draft.mode === 'rule') {
    assert.deepEqual(result.draft.triggerExpr, payload.triggerExpr);
    assert.deepEqual(result.draft.conditionExpr, payload.conditionExpr);
    assert.deepEqual(
      result.draft.actions.map((action) => action.commandId),
      ['notify', 'window.up'],
    );
    assert.equal('trigger' in result.draft, false);
  }
  const request = calls[0] as {
    temperature?: number;
    maxTokens?: number;
    messages?: Array<{ role: string; content: string }>;
  };
  assert.equal(typeof request.temperature, 'number');
  assert.ok(request.temperature! >= 0 && request.temperature! <= 0.2);
  assert.equal(typeof request.maxTokens, 'number');
  assert.ok(request.maxTokens! > 0 && request.maxTokens! <= 2000);
  const systemPrompt = request.messages?.[0]?.content ?? '';
  assert.match(systemPrompt, /triggerExpr/);
  assert.match(systemPrompt, /conditionExpr/);
});

test('双模式一句话生成：AI 助手模式仅生成 triggerExpr + 可选 prompt，禁止附加 conditionExpr', async () => {
  const agentPayload = {
    mode: 'agent',
    title: '离车提醒',
    triggerExpr: {
      type: 'or',
      children: [
        { type: 'vehicle.lock', event: 'auto_lock' },
        { type: 'time', kind: 'daily', time: '22:00' },
      ],
    },
    prompt: '离车自动闭锁或每晚 22 点，检查车锁与位置后提醒并关窗',
    notifyMode: 'failure_only',
    maxDailyRuns: 1,
    cooldownMs: 300000,
  };
  const agentCall = makeClient(JSON.stringify(agentPayload));
  const okResult = await draftScheduleTask(
    '离车自动闭锁或每晚 22 点，如果车锁未锁且不在家附近就提醒我',
    { openAiClient: agentCall.client, mode: 'agent' },
  );
  assert.equal(okResult.ok, true);
  if (okResult.ok && okResult.draft.mode === 'agent') {
    assert.deepEqual(okResult.draft.triggerExpr, agentPayload.triggerExpr);
    assert.equal('conditionExpr' in okResult.draft, false);
    assert.equal('guards' in okResult.draft, false);
    assert.equal(okResult.draft.prompt, agentPayload.prompt);
  }
  const agentMessages = agentCall.calls[0]?.messages as
    | Array<{ role: string; content: string }>
    | undefined;
  const agentPrompt = agentMessages?.[0]?.content ?? '';
  assert.doesNotMatch(agentPrompt, /conditionExpr/);
  assert.doesNotMatch(agentPrompt, /action\.commandId/);
  assert.doesNotMatch(agentPrompt, /guards/);

  const noPromptPayload = {
    mode: 'agent',
    title: '离车提醒',
    triggerExpr: agentPayload.triggerExpr,
    notifyMode: 'failure_only',
    maxDailyRuns: 1,
    cooldownMs: 300000,
  };
  const fallbackInput = '离车自动闭锁或每晚 22 点提醒我';
  const fallbackResult = await draftScheduleTask(fallbackInput, {
    openAiClient: makeClient(JSON.stringify(noPromptPayload)).client,
    mode: 'agent',
  });
  assert.equal(fallbackResult.ok, true);
  if (fallbackResult.ok && fallbackResult.draft.mode === 'agent') {
    assert.equal(fallbackResult.draft.prompt, fallbackInput);
    assert.equal('conditionExpr' in fallbackResult.draft, false);
  }

  const withCondition = {
    ...agentPayload,
    conditionExpr: { type: 'condition', field: 'vehicle.locked', op: 'eq', value: false },
  };
  const conditionResult = await draftScheduleTask('离车自动闭锁或每晚 22 点提醒我', {
    openAiClient: makeClient(JSON.stringify(withCondition)).client,
    mode: 'agent',
  });
  assert.equal(conditionResult.ok, false);
  assert.equal(conditionResult.draft, null);
  assert.equal(conditionResult.errorCode, 'schema_invalid');
  assert.match(conditionResult.message, /conditionExpr/);
  assert.match(conditionResult.retryHint, /conditionExpr/);

  const boundaryPromptResult = await draftScheduleTask('离车自动闭锁或每晚 22 点提醒我', {
    openAiClient: makeClient(JSON.stringify({ ...agentPayload, prompt: '长'.repeat(800) })).client,
    mode: 'agent',
  });
  assert.equal(boundaryPromptResult.ok, true);
  if (boundaryPromptResult.ok && boundaryPromptResult.draft.mode === 'agent') {
    assert.equal(boundaryPromptResult.draft.prompt.length, 800);
  }
  const longPromptResult = await draftScheduleTask('离车自动闭锁或每晚 22 点提醒我', {
    openAiClient: makeClient(JSON.stringify({ ...agentPayload, prompt: '长'.repeat(801) })).client,
    mode: 'agent',
  });
  assert.equal(longPromptResult.ok, false);
  assert.equal(longPromptResult.errorCode, 'schema_invalid');
  assert.match(longPromptResult.message, /800/);
  assert.match(longPromptResult.retryHint, /800/);

  for (const extra of [
    { actions: [{ commandId: 'door.lock' }] },
    { guards: {} },
    { guards: { minBatteryPercent: 50 } },
    { guards: null },
    { conditionExpr: null },
  ]) {
    const rejected = validateScheduleDraft({ ...agentPayload, ...extra });
    assert.equal(rejected.ok, false, `agent 附加 ${JSON.stringify(extra)} 必须拒收`);
    assert.equal(rejected.errorCode, 'schema_invalid');
    if (!rejected.ok) assert.ok(rejected.retryHint.length > 0);
  }
});

test('严格表达式校验：非法嵌套/顶层 NOT/滑动窗/B 档/非白名单轮询/新建一次性触发均精准拒绝', async () => {
  const base = {
    mode: 'rule',
    title: '非法表达式',
    actions: [{ commandId: 'door.lock' }],
    notifyMode: 'failure_only',
    maxDailyRuns: 1,
    cooldownMs: 300000,
  };
  const cases: Array<{
    name: string;
    payload: Record<string, unknown>;
    expectedCode: string;
    retryPattern: RegExp;
  }> = [
    {
      name: '超过 2 层嵌套',
      payload: {
        ...base,
        triggerExpr: {
          type: 'or',
          children: [
            {
              type: 'and',
              windowMinutes: 15,
              children: [
                {
                  type: 'not',
                  child: { type: 'time', kind: 'daily', time: '09:00' },
                },
              ],
            },
          ],
        },
      },
      expectedCode: 'E_EXPR_DEPTH_EXCEEDED',
      retryPattern: /2 层|嵌套/,
    },
    {
      name: '顶层纯 NOT',
      payload: {
        ...base,
        triggerExpr: {
          type: 'not',
          child: { type: 'time', kind: 'daily', time: '08:00' },
        },
      },
      expectedCode: 'E_EXPR_ROOT_NOT',
      retryPattern: /NOT|正向/,
    },
    {
      name: '非法滑动窗',
      payload: {
        ...base,
        triggerExpr: {
          type: 'and',
          windowMinutes: 61,
          children: [
            { type: 'time', kind: 'daily', time: '08:00' },
            { type: 'external' },
          ],
        },
      },
      expectedCode: 'E_EXPR_WINDOW_MINUTES',
      retryPattern: /1–60/,
    },
    {
      name: 'B 档未实证字段',
      payload: {
        ...base,
        triggerExpr: { type: 'time', kind: 'daily', time: '08:00' },
        conditionExpr: {
          type: 'condition',
          field: 'vehicle.cabinTempC',
          op: 'gt',
          value: 30,
        },
      },
      expectedCode: 'E_EXPR_UNVERIFIED_FIELD',
      retryPattern: /Tier-A|实车验证/,
    },
    {
      name: '非白名单轮询字段',
      payload: {
        ...base,
        triggerExpr: {
          type: 'vehicle.poll',
          field: 'vehicle.online',
          op: 'eq',
          value: true,
        },
      },
      expectedCode: 'E_EXPR_INVALID_VALUE',
      retryPattern: /限制条件|轮询/,
    },
    {
      name: '新建一次性触发',
      payload: {
        ...base,
        triggerExpr: { type: 'time', kind: 'once', time: '08:00' },
      },
      expectedCode: 'E_EXPR_LEGACY_TRIGGER_KIND',
      retryPattern: /daily|workdays|weekends|custom|cron/,
    },
    {
      name: '嵌套叶子一次性触发',
      payload: {
        ...base,
        triggerExpr: {
          type: 'or',
          children: [
            { type: 'time', kind: 'once', time: '08:00' },
            { type: 'external' },
          ],
        },
      },
      expectedCode: 'E_EXPR_LEGACY_TRIGGER_KIND',
      retryPattern: /daily|workdays|weekends|custom|cron/,
    },
    {
      name: 'conditionExpr 超过 2 层嵌套',
      payload: {
        ...base,
        triggerExpr: { type: 'time', kind: 'daily', time: '08:00' },
        conditionExpr: {
          type: 'and',
          children: [
            {
              type: 'or',
              children: [
                {
                  type: 'and',
                  children: [
                    { type: 'condition', field: 'vehicle.locked', op: 'eq', value: true },
                  ],
                },
              ],
            },
          ],
        },
      },
      expectedCode: 'E_EXPR_DEPTH_EXCEEDED',
      retryPattern: /2 层|嵌套/,
    },
  ];
  for (const item of cases) {
    const result = await draftScheduleTask('如果条件满足就执行规则', {
      openAiClient: makeClient(JSON.stringify(item.payload)).client,
      mode: 'rule',
    });
    assert.equal(result.ok, false, `${item.name} 必须拒绝`);
    assert.equal(result.draft, null, `${item.name} 不得返回损坏草稿`);
    assert.equal(result.errorCode, item.expectedCode, `${item.name} 错误码`);
    assert.ok(result.warnings.length > 0, `${item.name} 应有告警`);
    assert.ok(result.retryHint.length > 0, `${item.name} 应有 retryHint`);
    assert.match(result.retryHint, item.retryPattern, `${item.name} retryHint 可读`);
    assert.equal(result.message.includes('静默'), false);
  }
});

test('openai-client：temperature / maxTokens 可选透传，未提供时请求体零回归', async () => {
  const baseInput = {
    model: 'm',
    messages: [{ role: 'user' as const, content: 'hi' }],
    stream: true,
    reasoningEffort: 'none' as const,
  };
  const plain = buildChatRequestBody(baseInput);
  assert.equal(Object.prototype.hasOwnProperty.call(plain, 'temperature'), false);
  assert.equal(Object.prototype.hasOwnProperty.call(plain, 'max_tokens'), false);
  const sampled = buildChatRequestBody({ ...baseInput, temperature: 0.1, maxTokens: 1200 });
  assert.equal(sampled.temperature, 0.1);
  assert.equal(sampled.max_tokens, 1200);
  const zeroTemp = buildChatRequestBody({ ...baseInput, temperature: 0, maxTokens: 1 });
  assert.equal(zeroTemp.temperature, 0);
  assert.equal(zeroTemp.max_tokens, 1);

  let seenBody: Record<string, unknown> | null = null;
  const fetchImpl: FetchLike = async (_url, init) => {
    seenBody = JSON.parse((init as { body: string }).body) as Record<string, unknown>;
    return {
      status: 200,
      headers: {
        get: (name: string) =>
          name.toLowerCase() === 'content-type' ? 'application/json; charset=utf-8' : null,
      },
      text: async () =>
        JSON.stringify({ choices: [{ message: { role: 'assistant', content: '{}' } }] }),
    };
  };
  const client = createOpenAiClient({ fetch: fetchImpl, nativeTransport: null });
  const result = await client.streamChat({
    requestId: 'r-sampling',
    config: {
      providerId: 'custom',
      baseUrl: 'https://example.test/v1',
      model: 'm',
      reasoningEffort: 'none',
      apiKey: 'k',
    },
    messages: [{ role: 'user', content: 'hi' }],
    temperature: 0.1,
    maxTokens: 1200,
  });
  assert.equal(result.ok, true);
  assert.equal(seenBody?.temperature, 0.1);
  assert.equal(seenBody?.max_tokens, 1200);
  const zeroResult = await client.streamChat({
    requestId: 'r-sampling-zero',
    config: {
      providerId: 'custom',
      baseUrl: 'https://example.test/v1',
      model: 'm',
      reasoningEffort: 'none',
      apiKey: 'k',
    },
    messages: [{ role: 'user', content: 'hi' }],
    temperature: 0,
    maxTokens: 1,
  });
  assert.equal(zeroResult.ok, true);
  assert.equal(seenBody?.temperature, 0);
  assert.equal(seenBody?.max_tokens, 1);
});

test('安全闸不降级：敏感动作仍由 computeRisk / classifyScheduleRisk / SchedulePolicy 约束', async () => {
  assert.equal(classifyScheduleRisk('door.unlock', 'deny', 'rule'), 'forbidden');
  assert.equal(classifyScheduleRisk('door.unlock', 'rules_only', 'rule'), 'sensitive');
  assert.equal(classifyScheduleRisk('door.unlock', 'rules_only', 'agent'), 'forbidden');
  assert.equal(classifyScheduleRisk('door.unlock', 'all', 'agent'), 'sensitive');

  const payload = {
    mode: 'rule',
    title: '解锁提醒',
    triggerExpr: { type: 'time', kind: 'daily', time: '22:00' },
    conditionExpr: { type: 'condition', field: 'vehicle.locked', op: 'eq', value: true },
    actions: [{ commandId: 'door.unlock' }, { commandId: 'notify' }],
    notifyMode: 'every',
    maxDailyRuns: 1,
    cooldownMs: 300000,
  };
  const result = await draftScheduleTask('每晚22点如果车已锁就解锁并通知', {
    openAiClient: makeClient(JSON.stringify(payload)).client,
    mode: 'rule',
  });
  assert.equal(result.ok, true);
  if (result.ok && result.draft.mode === 'rule') {
    assert.equal(result.draft.risk.level, 'sensitive');
    assert.equal(result.draft.risk.hasSensitiveAction, true);
    assert.equal(result.draft.risk.requiresPolicy, 'rules_only');
    assert.equal(result.draft.risk.notes.some((note) => note.includes('高敏')), true);
  }
});

test('P1-1/P2-1：不含「如果」的多触发/条件/AND 不被确定性劫持，显式 rule 保留离线纯时间解析', async () => {
  const phrases = [
    {
      text: '离车自动闭锁或每晚 22 点关窗',
      payload: JSON.stringify({
        mode: 'rule',
        title: '离车或夜间关窗',
        trigger: { kind: 'daily', time: '22:00' },
        actions: [{ commandId: 'window.up' }],
        notifyMode: 'failure_only',
        maxDailyRuns: 1,
        cooldownMs: 300000,
      }),
    },
    {
      text: '每晚 22 点车锁未锁且不在家附近就关窗',
      payload: JSON.stringify({
        mode: 'rule',
        title: '未锁且不在家关窗',
        trigger: { kind: 'daily', time: '22:00' },
        actions: [{ commandId: 'window.up' }],
        guards: { requireOnline: true },
        notifyMode: 'failure_only',
        maxDailyRuns: 1,
        cooldownMs: 300000,
      }),
    },
    {
      text: '每天 7:30 并且手机在充电就预热',
      payload: JSON.stringify({
        mode: 'rule',
        title: '充电预热',
        trigger: { kind: 'daily', time: '07:30' },
        actions: [{ commandId: 'hvac.quickWarm' }],
        notifyMode: 'failure_only',
        maxDailyRuns: 1,
        cooldownMs: 300000,
      }),
    },
  ];
  for (const item of phrases) {
    const { client, calls } = makeClient(item.payload);
    const result = await draftScheduleTask(item.text, { openAiClient: client });
    assert.equal(result.ok, true, `${item.text} 应成功生成`);
    assert.equal(result.source, 'ai', `${item.text} 不得被确定性解析劫持`);
    assert.equal(calls.length, 1, `${item.text} 应调用 AI 一次`);
    const messages = calls[0]?.messages as Array<{ role: string; content: string }> | undefined;
    const systemPrompt = messages?.[0]?.content ?? '';
    assert.doesNotMatch(systemPrompt, /triggerExpr/, '未传 mode 应走旧 #64 兼容提示词');
  }

  const offline = await draftScheduleTask('每天 7:30 预热车辆', { mode: 'rule' });
  assert.equal(offline.ok, true);
  assert.equal(offline.source, 'deterministic');
  if (offline.ok && offline.draft.mode === 'rule') {
    assert.deepEqual(offline.draft.triggerExpr, { type: 'time', kind: 'daily', time: '07:30' });
    assert.deepEqual(offline.draft.trigger, { kind: 'daily', time: '07:30' });
  }

  const legacyCompat = await draftScheduleTask('如果室外低于 10 度且不下雨，工作日早上 7:30 提前预热', {
    openAiClient: makeClient(
      JSON.stringify({
        mode: 'rule',
        title: '旧兼容',
        trigger: { kind: 'workdays', time: '07:30' },
        actions: [{ commandId: 'hvac.quickWarm' }],
        guards: { maxOutsideTempC: 10 },
        notifyMode: 'failure_only',
        maxDailyRuns: 1,
        cooldownMs: 300000,
      }),
    ).client,
  });
  assert.equal(legacyCompat.ok, true);
  if (legacyCompat.ok && legacyCompat.draft.mode === 'rule') {
    assert.deepEqual(legacyCompat.draft.trigger, { kind: 'workdays', time: '07:30' });
    assert.equal(legacyCompat.draft.guards?.maxOutsideTempC, 10);
    assert.deepEqual(legacyCompat.draft.triggerExpr, {
      type: 'time',
      kind: 'workdays',
      time: '07:30',
    });
  }
});

test('P0-1：not(time) 不被抽成正向触发，非时间/复合 triggerExpr 不伪造 daily 00:00', async () => {
  const base = {
    mode: 'rule',
    title: '表达式',
    actions: [{ commandId: 'door.lock' }],
    notifyMode: 'failure_only',
    maxDailyRuns: 1,
    cooldownMs: 300000,
  };
  const triggerExprs = [
    {
      type: 'and',
      windowMinutes: 10,
      children: [
        { type: 'not', child: { type: 'time', kind: 'daily', time: '22:00' } },
        { type: 'vehicle.lock', event: 'auto_lock' },
      ],
    },
    { type: 'vehicle.lock', event: 'auto_lock' },
    {
      type: 'and',
      windowMinutes: 10,
      children: [
        { type: 'time', kind: 'daily', time: '08:00' },
        { type: 'external' },
      ],
    },
  ];
  for (const triggerExpr of triggerExprs) {
    const result = validateScheduleDraft({ ...base, triggerExpr });
    assert.equal(result.ok, true, JSON.stringify(triggerExpr));
    if (result.ok) {
      assert.equal('trigger' in result.draft, false);
      assert.equal(result.draft.trigger, undefined);
    }
  }

  const noModeComposite = await draftScheduleTask('如果条件满足就执行规则', {
    openAiClient: makeClient(JSON.stringify({ ...base, triggerExpr: triggerExprs[0] })).client,
  });
  assert.equal(noModeComposite.ok, false);
  assert.equal(noModeComposite.errorCode, 'schema_invalid');
  assert.match(noModeComposite.retryHint, /mode/);

  const noModeCondition = await draftScheduleTask('如果条件满足就锁车', {
    openAiClient: makeClient(
      JSON.stringify({
        ...base,
        trigger: { kind: 'daily', time: '22:00' },
        conditionExpr: { type: 'condition', field: 'vehicle.locked', op: 'eq', value: false },
      }),
    ).client,
  });
  assert.equal(noModeCondition.ok, false);
  assert.equal(noModeCondition.errorCode, 'schema_invalid');
  if (!noModeCondition.ok) {
    assert.equal(noModeCondition.path, '$.conditionExpr');
    assert.match(noModeCondition.retryHint, /conditionExpr|mode/);
  }
});

test('P1-3：trigger 与 triggerExpr 冲突拒收，单传旧 trigger 规范化补齐 triggerExpr', () => {
  const base = {
    mode: 'rule',
    title: '双触发器',
    actions: [{ commandId: 'door.lock' }],
    notifyMode: 'failure_only',
    maxDailyRuns: 1,
    cooldownMs: 300000,
  };
  const conflict = validateScheduleDraft({
    ...base,
    trigger: { kind: 'daily', time: '07:00' },
    triggerExpr: { type: 'time', kind: 'daily', time: '22:00' },
  });
  assert.equal(conflict.ok, false);
  assert.equal(conflict.errorCode, 'schema_invalid');
  if (!conflict.ok) {
    assert.equal(conflict.path, '$.trigger');
    assert.ok(conflict.retryHint.length > 0);
  }

  const consistent = validateScheduleDraft({
    ...base,
    trigger: { kind: 'daily', time: '07:00' },
    triggerExpr: { type: 'time', kind: 'daily', time: '07:00' },
  });
  assert.equal(consistent.ok, true);
  if (consistent.ok) {
    assert.deepEqual(consistent.draft.triggerExpr, { type: 'time', kind: 'daily', time: '07:00' });
    assert.deepEqual(consistent.draft.trigger, { kind: 'daily', time: '07:00' });
  }

  const legacyOnly = validateScheduleDraft({
    ...base,
    trigger: { kind: 'daily', time: '07:30' },
  });
  assert.equal(legacyOnly.ok, true);
  if (legacyOnly.ok) {
    assert.deepEqual(legacyOnly.draft.triggerExpr, { type: 'time', kind: 'daily', time: '07:30' });
  }

  const legacyOnce = validateScheduleDraft({
    ...base,
    trigger: { kind: 'once', time: '07:30' },
  });
  assert.equal(legacyOnce.ok, false);
  assert.equal(legacyOnce.errorCode, 'E_EXPR_LEGACY_TRIGGER_KIND');
  if (!legacyOnce.ok) {
    assert.ok(legacyOnce.path?.startsWith('$.trigger'));
    assert.ok(legacyOnce.retryHint.length > 0);
  }
});

test('P2-4：deps.mode 不匹配返回 $.mode；显式 agent 未配置模型前置拦截；title 超长拒收', async () => {
  const agentPayload = {
    mode: 'agent',
    title: '提醒',
    triggerExpr: { type: 'time', kind: 'daily', time: '08:00' },
    prompt: '提醒我',
    notifyMode: 'failure_only',
    maxDailyRuns: 1,
    cooldownMs: 300000,
  };
  const mismatch = await draftScheduleTask('如果条件满足就提醒我', {
    openAiClient: makeClient(JSON.stringify(agentPayload)).client,
    mode: 'rule',
  });
  assert.equal(mismatch.ok, false);
  assert.equal(mismatch.errorCode, 'schema_invalid');
  if (!mismatch.ok) {
    assert.equal(mismatch.path, '$.mode');
    assert.ok(mismatch.retryHint.length > 0);
  }

  const unconfigured = await draftScheduleTask('离车自动闭锁或每晚 22 点提醒我', { mode: 'agent' });
  assert.equal(unconfigured.ok, false);
  assert.equal(unconfigured.errorCode, 'not_configured');

  const longTitle = validateScheduleDraft({
    mode: 'rule',
    title: '长'.repeat(81),
    trigger: { kind: 'daily', time: '08:00' },
    actions: [{ commandId: 'door.lock' }],
    notifyMode: 'failure_only',
    maxDailyRuns: 1,
    cooldownMs: 300000,
  });
  assert.equal(longTitle.ok, false);
  assert.equal(longTitle.errorCode, 'schema_invalid');
  if (!longTitle.ok) {
    assert.equal(longTitle.path, '$.title');
    assert.ok(longTitle.retryHint.length > 0);
  }
});
