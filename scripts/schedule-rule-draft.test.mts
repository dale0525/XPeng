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
