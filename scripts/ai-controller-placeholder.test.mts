/**
 * AI 控制器基础不变量单测（Issue #35 R1 F6，Issue #36 接入真实引擎后继续锁死）。
 *
 * 锁死两条不可妥协的实现约束：
 * - `getState()` / `subscribe` 对外一律给**不可变快照**，外部改动不污染内部状态；
 * - `clearConversation` / `onVehicleChanged` / `reset` / `dispose` / `stop` 递增代际，
 *   在途异步（读取配置摘要）回到后若代际已变则**丢弃**，不写回旧会话。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createAiController } from '../apps/mobile/src/core/ai/index.ts';
import type { AiConfigSummary } from '../packages/protocol/src/ai-contracts.ts';
import type { OpenAiClient } from '../apps/mobile/src/core/ai/openai-client.ts';

function fakeClient(): OpenAiClient {
  return {
    async streamChat() {
      return {
        ok: true,
        content: '你好，我是车控助手。',
        reasoning: '',
        toolCalls: [],
        interrupted: false,
        cancelled: false,
      };
    },
    async testConnection() {
      return { ok: true, latencyMs: 1, model: 'deepseek-chat' };
    },
    cancel() {},
  };
}

function summary(): AiConfigSummary {
  return {
    configured: true,
    providerId: 'deepseek',
    baseUrl: 'https://api.deepseek.com',
    model: 'deepseek-chat',
    reasoningEffort: 'high',
    hasApiKey: true,
    maskedKey: 'sk-****cdef',
  };
}

test('getState 返回不可变快照：外部改动不影响内部状态', () => {
  const controller = createAiController({ getConfigSummary: async () => summary() });
  const snapshot = controller.getState();
  snapshot.messages.push({ id: 'x', role: 'user', content: 'injected', createdAt: 0 });
  (snapshot as { status: string }).status = 'hacked';
  const fresh = controller.getState();
  assert.equal(fresh.messages.length, 0, '外部 push 不应污染内部消息数组');
  assert.equal(fresh.status, 'idle', '外部改 status 不应污染内部状态');
});

test('subscribe 收到独立快照对象，逐次不同引用', async () => {
  const controller = createAiController({
    getConfigSummary: async () => summary(),
    getConfig: async () => ({
      providerId: 'deepseek',
      baseUrl: 'https://api.deepseek.com',
      model: 'deepseek-chat',
      reasoningEffort: 'high',
    }),
    getApiKey: async () => 'sk-test-session-0001-cdef',
    openAiClient: fakeClient(),
  });
  const received: Array<{ messages: unknown[]; status: string }> = [];
  const unsubscribe = controller.subscribe((state) => received.push(state));
  await controller.sendMessage('你好');
  assert.equal(received.length >= 2, true, '订阅应立即回放 + 每次 emit');
  const first = received[0]!;
  const last = received[received.length - 1]!;
  assert.notEqual(first, last, '每次 emit 应为新对象');
  assert.equal(controller.getState().messages.length, 2);
  assert.equal(controller.getState().status, 'done');
  // 改动订阅收到的快照不影响内部。
  last.messages.push({ id: 'y' });
  assert.equal(controller.getState().messages.length, 2);
  unsubscribe();
});

test('clearConversation 后在途异步摘要结果被丢弃（generation 防陈旧写回）', async () => {
  let release!: (value: AiConfigSummary) => void;
  const gate = new Promise<AiConfigSummary>((resolve) => { release = resolve; });
  const controller = createAiController({ getConfigSummary: () => gate });
  const inFlight = controller.sendMessage('hi');
  // 在途期间清空会话 → 递增 generation。
  controller.clearConversation();
  release(summary());
  await inFlight;
  const state = controller.getState();
  assert.equal(state.messages.length, 0, '陈旧异步结果不得写回已清空的会话');
  assert.equal(state.status, 'idle');
  assert.equal(state.configSummary.configured, false, '陈旧摘要也不得覆盖重置后的默认摘要');
});

test('stop() 后在途异步摘要结果被丢弃（不会把 stopped 覆盖成 done、不写消息）', async () => {
  let release!: (value: AiConfigSummary) => void;
  const gate = new Promise<AiConfigSummary>((resolve) => { release = resolve; });
  const controller = createAiController({ getConfigSummary: () => gate });
  const inFlight = controller.sendMessage('hi');
  // 在途期间用户点停止 → 同步递增 generation。
  controller.stop();
  assert.equal(controller.getState().status, 'stopped');
  release(summary());
  await inFlight;
  const state = controller.getState();
  assert.equal(state.status, 'stopped', 'stop 后的在途结果不得把状态改写为 done');
  assert.equal(state.messages.length, 0, 'stop 后的在途结果不得写入消息');
});
