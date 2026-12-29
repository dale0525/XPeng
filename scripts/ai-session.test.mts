/**
 * AI 会话隔离 / 竞态丢弃 / 停止保留正文单测（Issue #36）。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type {
  AiConfigSummary,
  ControlAuthContext,
} from '../packages/protocol/src/ai-contracts.ts';
import type { VehicleStatus } from '../packages/protocol/src/vehicles.ts';
import { AiSessionStore } from '../apps/mobile/src/core/ai/ai-session-store.ts';
import { createAiController } from '../apps/mobile/src/core/ai/index.ts';
import type {
  ChatCompletionResult,
  OpenAiClient,
  StreamChatRequest,
  ToolCall,
} from '../apps/mobile/src/core/ai/openai-client.ts';
import type { NormalizedVehicleContext } from '../apps/mobile/src/core/ai/vehicle-tools.ts';

const SECRET = 'sk-test-session-0001-cdef';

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

function ctxFor(vin: string, uid = 'u1'): NormalizedVehicleContext {
  return {
    uid,
    vin,
    vehicleTypeCode: 'DP',
    vehicleTypeName: 'P7+',
    function: {},
    equipment: { camera360: true },
    permissions: { remoteControl: { isPermanent: true, expireTime: null } },
    status: { instant: { hvac: { hvac_on: 0 } }, battery: { soc: 50 } } as unknown as VehicleStatus,
    isOwner: true,
    location: null,
    locationAvailable: false,
  };
}

function toolCall(id: string, name: string, args: Record<string, unknown>): ToolCall {
  return { id, type: 'function', function: { name, arguments: JSON.stringify(args) } };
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

async function waitUntil(predicate: () => boolean, timeoutMs = 1500): Promise<void> {
  const started = Date.now();
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) throw new Error('waitUntil timeout');
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
}

test('AiSessionStore: (uid, vin) 隔离 + 单调 epoch + abort + 失效监听', () => {
  const store = new AiSessionStore({ uid: 'u1', vin: 'VIN_A' });
  const initial = store.getBinding();
  assert.deepEqual(initial, { uid: 'u1', vin: 'VIN_A', epoch: 0 });
  const signal0 = store.signal;
  assert.equal(signal0.aborted, false);
  const events: Array<{ reason: string; previousEpoch: number; currentEpoch: number }> = [];
  const unsub = store.onInvalidate((event) => {
    events.push({
      reason: String(event.reason),
      previousEpoch: event.previous.epoch,
      currentEpoch: event.current.epoch,
    });
  });

  const b = store.setActiveVehicle('u1', 'VIN_B');
  assert.equal(b.epoch, 1);
  assert.equal(signal0.aborted, true, '旧 epoch signal 必须立即 abort');
  assert.equal(store.isCurrent(initial), false);
  assert.equal(store.isCurrent(b), true);
  assert.equal(store.signal.aborted, false, '新 epoch signal 未 abort');

  const aAgain = store.setActiveVehicle('u1', 'VIN_A');
  assert.equal(aAgain.epoch, 2);
  assert.equal(store.isCurrent(initial), false, 'A→B→A 后旧 A 绑定必须失效');
  assert.equal(store.isCurrent(b), false);
  assert.equal(store.isCurrent(aAgain), true);

  const otherAccount = store.setActiveVehicle('u2', 'VIN_A', 'account-switch');
  assert.equal(store.isCurrent(aAgain), false);
  assert.equal(otherAccount.uid, 'u2');

  const cleared = store.clear('clear');
  assert.equal(cleared.epoch, 4);
  assert.equal(store.isCurrent(otherAccount), false);
  assert.equal(store.isCurrent(cleared), true);
  assert.equal(events.length, 4);
  assert.equal(events[0]!.reason, 'vehicle-switch');
  assert.equal(events[1]!.currentEpoch, 2);
  assert.equal(events[3]!.reason, 'clear');
  unsub();
  store.clear('after-unsub');
  assert.equal(events.length, 4, '取消订阅后不再收到事件');
});

test('切车清理: 在途流式 A 的迟到回调/结果全部丢弃（A→B→A 仍失效）', async () => {
  let currentVin = 'VIN_A';
  let pendingRequest: StreamChatRequest | null = null;
  let resolveModel!: (result: ChatCompletionResult) => void;
  const cancelledIds: string[] = [];
  const client: OpenAiClient = {
    streamChat(req) {
      pendingRequest = req;
      req.onContentDelta?.('A的');
      return new Promise<ChatCompletionResult>((resolve) => {
        resolveModel = resolve;
      });
    },
    async testConnection() {
      return { ok: true, latencyMs: 1 };
    },
    cancel(requestId?: string) {
      if (requestId) cancelledIds.push(requestId);
      else cancelledIds.push('*');
    },
  };
  const logs: string[] = [];
  const controller = createAiController({
    getConfigSummary: async () => summary(),
    getConfig: async () => ({
      providerId: 'deepseek',
      baseUrl: 'https://api.deepseek.com',
      model: 'deepseek-chat',
      reasoningEffort: 'high',
    }),
    getApiKey: async () => SECRET,
    openAiClient: client,
    getVehicleContext: async () => ctxFor(currentVin),
    diagLog: (line) => logs.push(line),
  });

  const sending = controller.sendMessage('问 A');
  await waitUntil(() => controller.getState().status === 'streaming');
  assert.equal(controller.getState().messages[1]!.content, 'A的');

  // A → B：必须清空消息/步骤，保留配置摘要，abort 在途请求。
  currentVin = 'VIN_B';
  controller.onVehicleChanged('VIN_B');
  let state = controller.getState();
  assert.equal(state.status, 'idle');
  assert.equal(state.messages.length, 0);
  assert.equal(state.steps.length, 0);
  assert.equal(state.pendingConfirmation, null);
  assert.equal(state.configSummary.configured, true, '切车保留配置摘要');
  assert.equal(cancelledIds.length, 1);

  // 在途旧 A 的模型回调与最终结果必须全部丢弃。
  pendingRequest!.onContentDelta?.('迟到正文');
  pendingRequest!.onThinkingDelta?.('迟到思考');
  assert.equal(controller.getState().messages.length, 0);
  // B → A 后旧 A 的 epoch 也不匹配，仍必须丢弃。
  currentVin = 'VIN_A';
  controller.onVehicleChanged('VIN_A');
  resolveModel(okResult('A的旧回复', [toolCall('c1', 'control_vehicle', { commandId: 'door.unlock' })]));
  await sending;
  state = controller.getState();
  assert.equal(state.status, 'idle');
  assert.equal(state.messages.length, 0, 'A→B→A 旧 A 结果不得写回');
  assert.equal(state.steps.length, 0);
  assert.equal(state.pendingConfirmation, null);
  assert.equal(logs.length, 0, '对话文本/密钥不得写入 diagLog');
});

test('切车/清空在敏感确认挂起时: 清卡、不执行、旧 sendMessage 收敛', async () => {
  const commands: string[] = [];
  let callCount = 0;
  const client: OpenAiClient = {
    async streamChat(req) {
      callCount += 1;
      if (callCount === 1) {
        return okResult('', [toolCall('c1', 'control_vehicle', { commandId: 'door.unlock' })]);
      }
      throw new Error('切车后不应再请求模型');
    },
    async testConnection() {
      return { ok: true };
    },
    cancel() {},
  };
  let currentVin = 'VIN_A';
  const controller = createAiController({
    getConfigSummary: async () => summary(),
    getConfig: async () => ({
      providerId: 'deepseek',
      baseUrl: 'https://api.deepseek.com',
      model: 'deepseek-chat',
      reasoningEffort: 'high',
    }),
    getApiKey: async () => SECRET,
    openAiClient: client,
    getVehicleContext: async () => ctxFor(currentVin),
    sendCommand: async (def, _timeout, auth) => {
      commands.push(def.id);
      void auth;
      return { ok: true, msgId: 'm' };
    },
  });
  const sending = controller.sendMessage('解锁');
  await waitUntil(() => controller.getState().pendingConfirmation !== null);
  assert.equal(controller.getState().pendingConfirmation?.commandId, 'door.unlock');

  currentVin = 'VIN_B';
  controller.onVehicleChanged('VIN_B');
  await sending;
  const state = controller.getState();
  assert.equal(state.pendingConfirmation, null);
  assert.equal(state.messages.length, 0);
  assert.equal(state.steps.length, 0);
  assert.equal(state.status, 'idle');
  assert.equal(commands.length, 0, '切车不得执行上一辆车的挂起动作');
  assert.equal(callCount, 1, 'abort 后不再继续请求模型收尾');
});

test('stop() 保留已吐正文并标记 interrupted，丢弃迟到增量且不执行后续工具', async () => {
  let pendingRequest: StreamChatRequest | null = null;
  let resolveModel!: (result: ChatCompletionResult) => void;
  const commands: string[] = [];
  const cancelledIds: string[] = [];
  const client: OpenAiClient = {
    streamChat(req) {
      pendingRequest = req;
      req.onContentDelta?.('半');
      req.onContentDelta?.('句');
      return new Promise<ChatCompletionResult>((resolve) => {
        resolveModel = resolve;
      });
    },
    async testConnection() {
      return { ok: true };
    },
    cancel(requestId?: string) {
      if (requestId) cancelledIds.push(requestId);
    },
  };
  const controller = createAiController({
    getConfigSummary: async () => summary(),
    getConfig: async () => ({
      providerId: 'deepseek',
      baseUrl: 'https://api.deepseek.com',
      model: 'deepseek-chat',
      reasoningEffort: 'high',
    }),
    getApiKey: async () => SECRET,
    openAiClient: client,
    getVehicleContext: async () => ctxFor('VIN_A'),
    sendCommand: async (def) => {
      commands.push(def.id);
      return { ok: true, msgId: 'm' };
    },
  });
  const sending = controller.sendMessage('讲个长回答');
  await waitUntil(() => controller.getState().status === 'streaming');
  const mid = controller.getState();
  assert.equal(mid.messages[1]!.content, '半句');
  assert.equal(mid.messages[1]!.streaming, true);

  controller.stop();
  let state = controller.getState();
  assert.equal(state.status, 'stopped');
  assert.equal(state.messages.length, 2, '保留用户与已输出 assistant 正文');
  assert.equal(state.messages[1]!.content, '半句');
  assert.equal(state.messages[1]!.streaming, false);
  assert.equal(state.messages[1]!.interrupted, true);
  assert.equal(cancelledIds.length, 1);

  // 模型迟到增量/最终结果 + 工具调用都必须被丢弃。
  pendingRequest!.onContentDelta?.('不应追加');
  pendingRequest!.onThinkingDelta?.('不应出现');
  resolveModel(
    okResult('半句不应追加', [toolCall('c1', 'control_vehicle', { commandId: 'door.unlock' })]),
  );
  await sending;
  state = controller.getState();
  assert.equal(state.status, 'stopped');
  assert.equal(state.messages[1]!.content, '半句');
  assert.equal(state.messages[1]!.streaming, false);
  assert.equal(state.messages[1]!.interrupted, true);
  assert.equal(state.steps.length, 0, '停止后不得开始执行工具');
  assert.equal(commands.length, 0);
  assert.equal(state.pendingConfirmation, null);
});

test('clearConversation / reset / dispose: 清挂起、清配置密钥摘要、释放订阅与中止在途', async () => {
  let callCount = 0;
  let pendingRequest: StreamChatRequest | null = null;
  let resolveModel!: (result: ChatCompletionResult) => void;
  let cancelledCount = 0;
  const client: OpenAiClient = {
    streamChat(req) {
      callCount += 1;
      if (callCount === 1) {
        return Promise.resolve(okResult('正常回答'));
      }
      pendingRequest = req;
      return new Promise<ChatCompletionResult>((resolve) => {
        resolveModel = resolve;
      });
    },
    async testConnection() {
      return { ok: true };
    },
    cancel() {
      cancelledCount += 1;
    },
  };
  const controller = createAiController({
    getConfigSummary: async () => summary(),
    getConfig: async () => ({
      providerId: 'deepseek',
      baseUrl: 'https://api.deepseek.com',
      model: 'deepseek-chat',
      reasoningEffort: 'high',
    }),
    getApiKey: async () => SECRET,
    openAiClient: client,
    getVehicleContext: async () => ctxFor('VIN_A'),
  });

  await controller.sendMessage('你好');
  let state = controller.getState();
  assert.equal(state.messages.length, 2);
  assert.equal(state.configSummary.configured, true);
  assert.equal(JSON.stringify(state).includes(SECRET), false, '状态/摘要绝不含明文 Key');

  // clearConversation 保留配置，清消息。
  controller.clearConversation();
  state = controller.getState();
  assert.equal(state.messages.length, 0);
  assert.equal(state.status, 'idle');
  assert.equal(state.configSummary.configured, true);

  // reset 清消息 + 摘要回到默认（不保留明文 Key 缓存）。
  controller.reset();
  state = controller.getState();
  assert.equal(state.messages.length, 0);
  assert.equal(state.steps.length, 0);
  assert.equal(state.pendingConfirmation, null);
  assert.equal(state.status, 'idle');
  assert.equal(state.configSummary.configured, false);
  assert.equal(state.configSummary.maskedKey, '');
  assert.equal(state.configSummary.hasApiKey, false);

  // dispose 中止在途并释放订阅。
  const sent = controller.sendMessage('在途');
  await waitUntil(() => pendingRequest !== null);
  let notifiedAfterDispose = 0;
  const unsub = controller.subscribe(() => {
    notifiedAfterDispose += 1;
  });
  const beforeDispose = notifiedAfterDispose;
  controller.dispose();
  assert.equal(cancelledCount, 1);
  resolveModel(okResult('不应写回'));
  await sent;
  assert.equal(notifiedAfterDispose, beforeDispose, 'dispose 后不再通知监听者');
  assert.equal(controller.getState().status, 'idle', 'dispose 后在途结果不得写回');
  unsub();
});

test('P2-6 stop() 非空中断正文同步补入 conversation，下一条消息不出现连续 user', async () => {
  let callCount = 0;
  let resolveModel!: (result: ChatCompletionResult) => void;
  const secondMessages: Array<{ role: string; content: string | null }> = [];
  const client: OpenAiClient = {
    streamChat(req) {
      callCount += 1;
      if (callCount === 1) {
        req.onContentDelta?.('中断的半句');
        return new Promise<ChatCompletionResult>((resolve) => {
          resolveModel = resolve;
        });
      }
      secondMessages.push(
        ...req.messages.map((message) => ({ role: message.role, content: message.content })),
      );
      return Promise.resolve(okResult('第二轮正常回答'));
    },
    async testConnection() {
      return { ok: true };
    },
    cancel() {},
  };
  const controller = createAiController({
    getConfigSummary: async () => summary(),
    getConfig: async () => ({
      providerId: 'deepseek',
      baseUrl: 'https://api.deepseek.com',
      model: 'deepseek-chat',
      reasoningEffort: 'high',
    }),
    getApiKey: async () => SECRET,
    openAiClient: client,
    getVehicleContext: async () => ctxFor('VIN_A'),
  });
  const first = controller.sendMessage('第一问');
  await waitUntil(() => controller.getState().status === 'streaming');
  controller.stop();
  resolveModel(okResult('迟到的完整回答'));
  await first;

  await controller.sendMessage('第二问');
  const userIndexes = secondMessages
    .map((message, index) => (message.role === 'user' ? index : -1))
    .filter((index) => index >= 0);
  assert.equal(userIndexes.length, 2);
  assert.equal(
    secondMessages[userIndexes[1]! - 1]!.role,
    'assistant',
    '第二问之前必须是中断的 assistant 正文，不能连续两条 user',
  );
  assert.equal(secondMessages[userIndexes[1]! - 1]!.content, '中断的半句');
});
