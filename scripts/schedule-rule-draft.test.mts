import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  draftScheduleTask,
  parseScheduleDraftJson,
  validateScheduleDraft,
} from '../apps/mobile/src/core/ai/schedule-rule-draft.ts';
import type { OpenAiClient } from '../apps/mobile/src/core/ai/openai-client.ts';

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
  assert.equal(cronInvalid.errorCode, 'schema_invalid');
  if (!cronInvalid.ok) assert.match(cronInvalid.message, /Cron|范围/);

  for (const trigger of [
    { kind: 'cron', expr: '0 7 * * 1-5', time: '07:00' },
    { kind: 'cron', expr: '0 7 * * 1-5', weekdays: [1] },
    { kind: 'cron', expr: '' },
    { kind: 'once', time: '07:30' },
  ]) {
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
    assert.equal(result.errorCode, 'schema_invalid');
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
  assert.equal(onceAi.errorCode, 'schema_invalid');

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
