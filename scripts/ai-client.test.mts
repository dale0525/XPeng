/**
 * AI SSE 解析 / OpenAI 兼容客户端 / 原生桥传输单测（Issue #36）。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  SseParser,
  parseNonStreamingCompletion,
} from '../apps/mobile/src/core/ai/sse-parser.ts';
import {
  buildChatRequestBody,
  classifyHttpError,
  createFetchStreamTransport,
  createNativeAiStreamTransport,
  createOpenAiClient,
  type FetchLike,
  type FetchResponseLike,
  type StreamTransport,
  type StreamTransportHandlers,
  type StreamTransportRequest,
} from '../apps/mobile/src/core/ai/openai-client.ts';
import { testAiConnection } from '../apps/mobile/src/core/ai/index.ts';

const SECRET = 'sk-super-secret-cdef';

function sseChunk(obj: unknown, includeDone = false): string {
  return `${JSON.stringify(obj)}${includeDone ? '\n\ndata: [DONE]\n\n' : '\n\n'}`;
}

function completion(content = '', reasoning = '', toolCalls: unknown[] = []) {
  return {
    choices: [
      {
        message: {
          role: 'assistant',
          content,
          ...(reasoning ? { reasoning_content: reasoning } : {}),
          ...(toolCalls.length ? { tool_calls: toolCalls } : {}),
        },
      },
    ],
  };
}

test('SSE parser: 分块/CRLF/注释/[DONE] 与 思考标签隔离', () => {
  const events: string[] = [];
  const thoughts: string[] = [];
  const parser = new SseParser({
    onContent: (delta) => events.push(delta),
    onThinking: (delta) => thoughts.push(delta),
  });
  const chunks = [
    ': keep-alive\r\n\r\n',
    'data: {"choices":[{"delta":{"reasoning_content":"先想"}}]}\r\n\r\n',
    'data: {"choices":[{"delta":{"content":"<thi',
    'nk>草稿</think>你好"}}]}\n\n',
    'data: {"choices":[{"delta":{"tool_calls":[{"index":1,"id":"b","type":"function","function":{"name":"report_unsupported","arguments":"{\\"feature\\":\\"x"}}]}}]}\n\n',
    'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"a","type":"function","function":{"name":"get_vehicle_snapshot","arguments":"{}"}}]}}]}\n\n',
    'data: {"choices":[{"delta":{"tool_calls":[{"index":1,"function":{"arguments":"y\\"}"}}]}}]}\n\n',
    'data: {"choices":[{"delta":{},"finish_reason":"tool_calls"}]}\n\n',
    'data: [DONE]\n\n',
  ];
  for (const chunk of chunks) parser.feed(chunk);
  const result = parser.finish();
  assert.equal(thoughts.join(''), '先想草稿');
  assert.equal(events.join(''), '你好');
  assert.equal(result.content, '你好');
  assert.equal(result.reasoning, '先想草稿');
  assert.equal(result.toolCalls.length, 2);
  assert.equal(result.toolCalls[0]!.id, 'a');
  assert.equal(result.toolCalls[0]!.function.name, 'get_vehicle_snapshot');
  assert.equal(result.toolCalls[1]!.function.arguments, '{"feature":"xy"}');
});

test('SSE parser: 非流式 JSON 兜底与 reasoning_content 脱敏', () => {
  const parsed = parseNonStreamingCompletion(
    JSON.stringify(completion('<think>秘密思考</think>正文', '思考草稿', [{
      id: 'call1',
      type: 'function',
      function: { name: 'control_vehicle', arguments: '{"commandId":"door.lock"}' },
    }])),
  );
  assert.equal(parsed.content, '正文');
  assert.equal(parsed.reasoning.includes('秘密思考'), true);
  assert.equal(parsed.toolCalls.length, 1);
  assert.equal(parsed.toolCalls[0]!.function.name, 'control_vehicle');
});

test('请求体: reasoning_effort=none 严格省略，其余按档位携带，tools 存在才携带', () => {
  const none = buildChatRequestBody({
    model: 'm',
    messages: [{ role: 'user', content: 'hi' }],
    stream: true,
    reasoningEffort: 'none',
  });
  assert.equal(Object.prototype.hasOwnProperty.call(none, 'reasoning_effort'), false);
  assert.equal(Object.prototype.hasOwnProperty.call(none, 'tools'), false);
  const high = buildChatRequestBody({
    model: 'm',
    messages: [{ role: 'user', content: 'hi' }],
    stream: true,
    reasoningEffort: 'high',
    tools: [{ type: 'function', function: { name: 'a', description: 'd', parameters: {} } }],
  });
  assert.equal(high.reasoning_effort, 'high');
  assert.equal(Array.isArray(high.tools), true);
  assert.equal(high.tool_choice, 'auto');
  for (const effort of ['low', 'medium', 'high', 'xhigh', 'max'] as const) {
    const body = buildChatRequestBody({
      model: 'm',
      messages: [{ role: 'user', content: 'hi' }],
      stream: true,
      reasoningEffort: effort,
    });
    assert.equal(body.reasoning_effort, effort);
  }
  // 普通含 < 文本不得被误判为思考标签吞掉。
  const plainEvents: string[] = [];
  const plain = new SseParser({ onContent: (d) => plainEvents.push(d) });
  plain.feed('data: {"choices":[{"delta":{"content":"1 < 2 且 a <th"}}]}\n\n');
  plain.feed('data: {"choices":[{"delta":{"content":"is 不是标签"}}]}\n\n');
  const plainResult = plain.finish();
  assert.equal(plainEvents.join(''), '1 < 2 且 a <this 不是标签');
  assert.equal(plainResult.content, '1 < 2 且 a <this 不是标签');
});

test('非流式 JSON 回退: 200 application/json 收集后解析，Authorization 仅头携带', async () => {
  let seenUrl = '';
  let seenInit: Record<string, unknown> | null = null;
  const fetchImpl: FetchLike = async (url, init) => {
    seenUrl = url;
    seenInit = init as unknown as Record<string, unknown>;
    return {
      status: 200,
      headers: { get: (name: string) => (name.toLowerCase() === 'content-type' ? 'application/json; charset=utf-8' : null) },
      text: async () => JSON.stringify(completion('你好世界', '思考', [])),
    };
  };
  const client = createOpenAiClient({ fetch: fetchImpl, nativeTransport: null });
  const result = await client.streamChat({
    requestId: 'r-json',
    config: {
      providerId: 'custom',
      baseUrl: 'https://example.test/v1/',
      model: 'test-model',
      reasoningEffort: 'none',
      apiKey: SECRET,
    },
    messages: [{ role: 'user', content: 'hello' }],
  });
  assert.equal(seenUrl, 'https://example.test/v1/chat/completions');
  assert.equal(result.ok, true);
  assert.equal(result.content, '你好世界');
  assert.equal(result.reasoning, '思考');
  assert.equal(result.interrupted, false);
  const headers = (seenInit as { headers: Record<string, string> }).headers;
  assert.equal(headers.Authorization, `Bearer ${SECRET}`);
  const body = JSON.parse((seenInit as { body: string }).body) as Record<string, unknown>;
  assert.equal(body.stream, true);
  assert.equal(Object.prototype.hasOwnProperty.call(body, 'reasoning_effort'), false);
  assert.equal(JSON.stringify(result).includes(SECRET), false);
});

test('流式 SSE + 原生桥传输: requestId 精确过滤、思考草稿隔离、监听清理', async () => {
  const listeners = new Map<string, Set<(payload: unknown) => void>>();
  const removed: string[] = [];
  const emitter = {
    addListener(eventName: string, listener: (payload: unknown) => void) {
      if (!listeners.has(eventName)) listeners.set(eventName, new Set());
      listeners.get(eventName)!.add(listener);
      return {
        remove() {
          removed.push(eventName);
          listeners.get(eventName)?.delete(listener);
        },
      };
    },
  };
  const emit = (eventName: string, payload: unknown) => {
    for (const listener of [...(listeners.get(eventName) ?? [])]) listener(payload);
  };
  const started: Array<{ id: string; url: string; headers: Record<string, string>; body: string }> = [];
  const cancelled: string[] = [];
  let nativeAdds = 0;
  let nativeRemoves = 0;
  const nativeModule = {
    async start(requestId: string, url: string, headers: Record<string, string>, body: string) {
      started.push({ id: requestId, url, headers, body });
    },
    cancel(requestId: string) {
      cancelled.push(requestId);
    },
    addListener() {
      nativeAdds += 1;
    },
    removeListeners() {
      nativeRemoves += 1;
    },
  };
  const transport = createNativeAiStreamTransport(nativeModule, emitter);
  const client2 = createOpenAiClient({ nativeTransport: transport });

  const content: string[] = [];
  const thinking: string[] = [];
  const pending = client2.streamChat({
    requestId: 'req-native-1',
    config: {
      providerId: 'qwen',
      baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
      model: 'qwen',
      reasoningEffort: 'high',
      apiKey: SECRET,
    },
    messages: [{ role: 'user', content: '开空调' }],
    onContentDelta: (d) => content.push(d),
    onThinkingDelta: (d) => thinking.push(d),
  });
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(started.length, 1);
  assert.equal(started[0]!.url, 'https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions');
  assert.equal(started[0]!.headers.Authorization, `Bearer ${SECRET}`);
  const body = JSON.parse(started[0]!.body) as Record<string, unknown>;
  assert.equal(body.reasoning_effort, 'high');
  assert.equal(body.stream, true);

  emit('aiStreamOpen', { requestId: 'other-request', status: 200, contentType: 'text/event-stream' });
  emit('aiStreamOpen', { requestId: 'req-native-1', status: 200, contentType: 'text/event-stream' });
  emit('aiStreamChunk', { requestId: 'other-request', chunk: '噪声' });
  emit('aiStreamChunk', {
    requestId: 'req-native-1',
    chunk: 'data: {"choices":[{"delta":{"reasoning_content":"想"}}]}\n\n',
  });
  emit('aiStreamChunk', {
    requestId: 'req-native-1',
    chunk: 'data: {"choices":[{"delta":{"content":"好的"}}]}\n\n',
  });
  emit('aiStreamChunk', {
    requestId: 'req-native-1',
    chunk: 'data: {"choices":[{"delta":{"content":"，已发送"}}]}\n\n',
  });
  emit('aiStreamDone', { requestId: 'other-request', status: 200 });
  emit('aiStreamDone', { requestId: 'req-native-1', status: 200 });
  const result = await pending;
  assert.equal(result.ok, true);
  assert.equal(result.content, '好的，已发送');
  assert.equal(result.reasoning, '想');
  assert.equal(content.join(''), '好的，已发送');
  assert.equal(thinking.join(''), '想');
  assert.equal(listeners.get('aiStreamOpen')?.size, 0);
  assert.equal(listeners.get('aiStreamChunk')?.size, 0);
  assert.equal(listeners.get('aiStreamDone')?.size, 0);
  assert.equal(listeners.get('aiStreamError')?.size, 0);
  assert.ok(removed.length >= 4);
  assert.equal(nativeAdds, 0, '原生事件订阅交给 NativeEventEmitter，禁止重复手调 addListener');
  assert.equal(nativeRemoves, 0, '清理只走 subscription.remove，禁止重复手调 removeListeners');
  assert.equal(cancelled.length, 0);

  // cancel 会调用原生 cancel 并清理监听。
  const p = client2.streamChat({
    requestId: 'req-native-cancel',
    config: {
      baseUrl: 'https://example.test',
      model: 'm',
      reasoningEffort: 'none',
      apiKey: SECRET,
    },
    messages: [{ role: 'user', content: 'x' }],
  });
  await new Promise((resolve) => setTimeout(resolve, 0));
  emit('aiStreamOpen', { requestId: 'req-native-cancel', status: 200, contentType: 'text/event-stream' });
  emit('aiStreamChunk', {
    requestId: 'req-native-cancel',
    chunk: 'data: {"choices":[{"delta":{"content":"部分"}}]}\n\n',
  });
  client2.cancel('req-native-cancel');
  const cancelledResult = await p;
  assert.equal(cancelledResult.cancelled, true);
  assert.equal(cancelledResult.interrupted, true);
  assert.equal(cancelledResult.content, '部分');
  assert.equal(cancelledResult.errorCode, 'cancelled');
  assert.equal(cancelled.includes('req-native-cancel'), true);
  assert.equal(listeners.get('aiStreamChunk')?.size, 0);
});

test('取消/超时保留已吐正文并标记 interrupted；超时映射 network', async () => {
  const handlersRef: { value: StreamTransportHandlers | null } = { value: null };
  let cancelledId = '';
  const transport: StreamTransport = {
    start(request: StreamTransportRequest, handlers: StreamTransportHandlers) {
      handlersRef.value = handlers;
      handlers.onOpen({ status: 200, contentType: 'text/event-stream' });
      handlers.onChunk('data: {"choices":[{"delta":{"content":"半句"}}]}\n\n');
    },
    cancel(id: string) {
      cancelledId = id;
    },
  };
  const client = createOpenAiClient({ streamTransport: transport, nativeTransport: null });
  const pending = client.streamChat({
    requestId: 'cancel-1',
    config: {
      baseUrl: 'https://example.test',
      model: 'm',
      reasoningEffort: 'none',
      apiKey: SECRET,
    },
    messages: [{ role: 'user', content: 'x' }],
  });
  client.cancel('cancel-1');
  const res = await pending;
  assert.equal(res.ok, false);
  assert.equal(res.cancelled, true);
  assert.equal(res.interrupted, true);
  assert.equal(res.content, '半句');
  assert.equal(res.errorCode, 'cancelled');
  assert.equal(cancelledId, 'cancel-1');

  let timeoutFn: (() => void) | null = null;
  const timeoutClient = createOpenAiClient({
    streamTransport: {
      start(_req, handlers) {
        handlers.onOpen({ status: 200, contentType: 'text/event-stream' });
        handlers.onChunk('data: {"choices":[{"delta":{"content":"等待"}}]}\n\n');
      },
    },
    nativeTransport: null,
    setTimeout(fn) {
      timeoutFn = fn;
      return 1;
    },
    clearTimeout() {},
    timeoutMs: 1000,
  });
  const timeoutPending = timeoutClient.streamChat({
    requestId: 'timeout-1',
    config: {
      baseUrl: 'https://example.test',
      model: 'm',
      reasoningEffort: 'none',
      apiKey: SECRET,
    },
    messages: [{ role: 'user', content: 'x' }],
  });
  assert.ok(timeoutFn);
  timeoutFn!();
  const timeoutRes = await timeoutPending;
  assert.equal(timeoutRes.errorCode, 'network');
  assert.equal(timeoutRes.interrupted, true);
  assert.equal(timeoutRes.content, '等待');
  assert.equal(timeoutRes.errorMessage.includes('超时'), true);
});

test('HTTP/传输错误分类: 401/429/400 tools/400 reasoning/5xx/非 HTTPS/缺 Key', async () => {
  const mkFetch = (status: number, body: string, contentType = 'application/json'): FetchLike => async () => ({
    status,
    headers: { get: (name: string) => (name.toLowerCase() === 'content-type' ? contentType : null) },
    text: async () => body,
  });
  const config = (overrides: Record<string, unknown> = {}) => ({
    baseUrl: 'https://example.test/v1',
    model: 'm',
    reasoningEffort: 'none' as const,
    apiKey: SECRET,
    ...overrides,
  });

  const c401 = createOpenAiClient({ fetch: mkFetch(401, `{"error":{"message":"bad key ${SECRET}"}}`), nativeTransport: null });
  const r401 = await c401.streamChat({ config: config(), messages: [{ role: 'user', content: 'x' }] });
  assert.equal(r401.errorCode, 'auth');
  assert.equal(r401.errorMessage.includes(SECRET), false);

  const c429 = createOpenAiClient({ fetch: mkFetch(429, '{"error":{"message":"too many"}}'), nativeTransport: null });
  assert.equal((await c429.streamChat({ config: config(), messages: [] })).errorCode, 'rate_limited');

  const cTools = createOpenAiClient({
    fetch: mkFetch(400, '{"error":{"message":"This model does not support tools / function calling"}}'),
    nativeTransport: null,
  });
  const rTools = await cTools.streamChat({ config: config(), messages: [] });
  assert.equal(rTools.errorCode, 'invalid_response');
  assert.equal(rTools.errorMessage.includes('工具调用'), true);

  const cReason = createOpenAiClient({
    fetch: mkFetch(400, '{"error":{"message":"Unsupported parameter: reasoning_effort"}}'),
    nativeTransport: null,
  });
  const rReason = await cReason.streamChat({ config: config({ reasoningEffort: 'high' }), messages: [] });
  assert.equal(rReason.errorCode, 'invalid_response');
  assert.equal(rReason.errorMessage.includes('reasoning_effort'), true);

  const c500 = createOpenAiClient({ fetch: mkFetch(503, 'oops'), nativeTransport: null });
  assert.equal((await c500.streamChat({ config: config(), messages: [] })).errorCode, 'server');

  let called = false;
  const cHttp = createOpenAiClient({
    fetch: async () => { called = true; throw new Error('should not fetch'); },
    nativeTransport: null,
  });
  const rHttp = await cHttp.streamChat({
    config: config({ baseUrl: 'http://insecure.test/v1' }),
    messages: [],
  });
  assert.equal(rHttp.errorCode, 'blocked');
  assert.equal(rHttp.errorMessage.includes('https'), true);
  assert.equal(called, false);

  const rNoKey = await cHttp.streamChat({
    config: config({ apiKey: '' }),
    messages: [],
  });
  assert.equal(rNoKey.errorCode, 'not_configured');

  const cNet = createOpenAiClient({
    fetch: async () => { throw new Error('socket hang up'); },
    nativeTransport: null,
  });
  const rNet = await cNet.streamChat({ config: config(), messages: [] });
  assert.equal(rNet.errorCode, 'network');
  assert.equal(rNet.errorMessage.includes(SECRET), false);
});

test('fetch 流式 reader (Uint8Array) 与 testConnection 真实探测/鉴权/超时', async () => {
  const encoder = new TextEncoder();
  const chunks = [
    encoder.encode('data: {"choices":[{"delta":{"content":"流"}}]}\n\n'),
    encoder.encode('data: {"choices":[{"delta":{"content":"式"}}]}\n\n'),
    encoder.encode('data: [DONE]\n\n'),
  ];
  let idx = 0;
  const fetchStream: FetchLike = async () => ({
    status: 200,
    headers: { get: (name: string) => (name.toLowerCase() === 'content-type' ? 'text/event-stream' : null) },
    body: {
      getReader() {
        return {
          async read() {
            if (idx >= chunks.length) return { done: true };
            return { done: false, value: chunks[idx++] };
          },
        };
      },
    },
  });
  const transport = createFetchStreamTransport(fetchStream);
  const client = createOpenAiClient({ streamTransport: transport, nativeTransport: null });
  const lens: string[] = [];
  const streamed = await client.streamChat({
    config: {
      baseUrl: 'https://example.test',
      model: 'm',
      reasoningEffort: 'none',
      apiKey: SECRET,
    },
    messages: [{ role: 'user', content: 'x' }],
    onContentDelta: (d) => lens.push(d),
  });
  assert.equal(streamed.ok, true);
  assert.equal(streamed.content, '流式');
  assert.deepEqual(lens, ['流', '式']);

  let now = 1000;
  const testFetch: FetchLike = async (url, init) => {
    assert.equal(url, 'https://example.test/v1/chat/completions');
    const body = JSON.parse(init.body!) as Record<string, unknown>;
    assert.equal(body.stream, false);
    assert.equal(body.max_tokens, 1);
    assert.equal(Object.prototype.hasOwnProperty.call(body, 'reasoning_effort'), false);
    return {
      status: 200,
      headers: { get: () => 'application/json' },
      text: async () => JSON.stringify({ model: 'probe-model' }),
    };
  };
  const probe = createOpenAiClient({
    fetch: testFetch,
    nativeTransport: null,
    clock: () => now += 12,
  });
  const ok = await probe.testConnection({
    config: {
      baseUrl: 'https://example.test/v1',
      model: 'm',
      reasoningEffort: 'none',
      apiKey: SECRET,
    },
  });
  assert.equal(ok.ok, true);
  assert.equal(ok.model, 'm', '探活成功优先返回本地规范化模型名');
  assert.equal(typeof ok.latencyMs, 'number');
  assert.equal(ok.latencyMs! > 0, true);

  const badKeyProbe = createOpenAiClient({
    fetch: async () => ({
      status: 401,
      headers: { get: () => 'application/json' },
      text: async () => `{"error":{"message":"invalid ${SECRET}"}}`,
    }),
    nativeTransport: null,
  });
  const bad = await badKeyProbe.testConnection({
    config: {
      baseUrl: 'https://example.test/v1',
      model: 'm',
      reasoningEffort: 'none',
      apiKey: SECRET,
    },
  });
  assert.equal(bad.ok, false);
  assert.equal(bad.errorCode, 'auth');
  assert.equal((bad.message ?? '').includes(SECRET), false);

  // 分类函数导出校验
  assert.equal(classifyHttpError(400, 'tools not supported').message.includes('工具调用'), true);
});

test('传输错误结构化映射与配置校验（非 HTTPS 不泄露 Key）', () => {
  assert.equal(classifyHttpError(401, 'x').code, 'auth');
  assert.equal(classifyHttpError(402, 'Insufficient balance').code, 'rate_limited');
  assert.equal(classifyHttpError(402, 'Insufficient balance').message.includes('余额'), true);
  assert.equal(classifyHttpError(400, 'Unsupported parameter: reasoning_effort').message.includes('reasoning_effort'), true);
  const mixed = classifyHttpError(400, 'thinking model does not support tools');
  assert.equal(mixed.message.includes('工具调用'), true);
  assert.equal(mixed.message.includes('reasoning_effort'), false);
});

test('think 标签大小写不敏感、嵌套计数与跨块闭合', () => {
  const events: string[] = [];
  const thoughts: string[] = [];
  const parser = new SseParser({
    onContent: (d) => events.push(d),
    onThinking: (d) => thoughts.push(d),
  });
  parser.feed('data: {"choices":[{"delta":{"content":"<THINK>外<think>内"}}]}\n\n');
  parser.feed('data: {"choices":[{"delta":{"content":"</th"}}]}\n\n');
  parser.feed('data: {"choices":[{"delta":{"content":"ink>仍外</THINK>可见"}}]}\n\n');
  const result = parser.finish();
  assert.equal(events.join(''), '可见');
  assert.equal(result.content, '可见');
  assert.equal(thoughts.join(''), '外内仍外');
  assert.equal(result.reasoning, '外内仍外');
});

test('testConnection 复用原生 transport、超时/402/400 reasoning_effort 与 testAiConnection 缺省 Key 回退', async () => {
  let resolveCalls = 0;
  const nativeTransport: StreamTransport = {
    start(_req, handlers) {
      handlers.onOpen({ status: 200, contentType: 'application/json' });
      handlers.onChunk(JSON.stringify({ model: 'native-probe' }));
      handlers.onDone({ status: 200, contentType: 'application/json' });
    },
  };
  const client = createOpenAiClient({
    resolveNative: () => {
      resolveCalls += 1;
      return nativeTransport;
    },
  });
  const cfg = {
    baseUrl: 'https://example.test/v1',
    model: 'm',
    reasoningEffort: 'none' as const,
    apiKey: SECRET,
  };
  const first = await client.testConnection({ config: cfg });
  const second = await client.testConnection({ config: cfg });
  assert.equal(first.ok, true);
  assert.equal(first.model, 'm');
  assert.equal(second.ok, true);
  assert.equal(resolveCalls, 1, '原生 transport 按 client 实例缓存，不能每次探测都重建');

  let timeoutFn: (() => void) | null = null;
  const timeoutClient = createOpenAiClient({
    streamTransport: { start() {} },
    nativeTransport: null,
    setTimeout(fn) {
      timeoutFn = fn;
      return 1;
    },
    clearTimeout() {},
  });
  const timeoutPending = timeoutClient.testConnection({ config: cfg, timeoutMs: 10 });
  assert.ok(timeoutFn);
  timeoutFn!();
  const timeoutResult = await timeoutPending;
  assert.equal(timeoutResult.ok, false);
  assert.equal(timeoutResult.errorCode, 'network');
  assert.match(timeoutResult.message ?? '', /超时/);

  const httpProbe = async (status: number, body: string) => {
    const probeClient = createOpenAiClient({
      fetch: async () => ({
        status,
        headers: { get: () => 'application/json' },
        text: async () => body,
      }),
      nativeTransport: null,
    });
    return probeClient.testConnection({ config: cfg });
  };
  const p402 = await httpProbe(402, '{"error":{"message":"Insufficient balance"}}');
  assert.equal(p402.errorCode, 'rate_limited');
  const p400 = await httpProbe(400, '{"error":{"message":"Unsupported parameter: reasoning_effort"}}');
  assert.equal(p400.errorCode, 'invalid_response');
  assert.match(p400.message ?? '', /reasoning_effort/);

  let keyCalls = 0;
  let seenConfig: Record<string, unknown> | null = null;
  const fakeClient = {
    async streamChat() {
      throw new Error('not used');
    },
    async testConnection(request: { config: Record<string, unknown> }) {
      seenConfig = request.config;
      return { ok: true, latencyMs: 1, model: 'draft-probe' };
    },
    cancel() {},
  };
  const draft = {
    providerId: 'custom' as const,
    baseUrl: 'https://example.test/v1',
    model: 'm',
    reasoningEffort: 'none' as const,
    apiKey: '   ',
  };
  const savedSummary = {
    configured: true,
    providerId: 'custom' as const,
    baseUrl: 'https://example.test/v1',
    model: 'm',
    reasoningEffort: 'none' as const,
    hasApiKey: true,
    maskedKey: 'sk-****cdef',
  };
  const bridged = await testAiConnection(draft, {
    openAiClient: fakeClient,
    getConfigSummary: async () => savedSummary,
    getApiKey: async () => {
      keyCalls += 1;
      return SECRET;
    },
  });
  assert.equal(bridged.ok, true);
  assert.equal(keyCalls, 1);
  assert.equal(seenConfig?.apiKey, SECRET);
  assert.equal(draft.apiKey, '   ', '测试连接绝不写回草稿');
  assert.equal(JSON.stringify(bridged).includes(SECRET), false);

  seenConfig = null;
  await testAiConnection(
    { ...draft, apiKey: '' },
    { openAiClient: fakeClient, getConfigSummary: async () => savedSummary, getApiKey: async () => null },
  );
  assert.equal(seenConfig?.apiKey, undefined, '无 Key 时不得伪造空 key');
});

test('R2 P1-3 testAiConnection 复用旧 Key 前校验规范化 HTTPS origin', async () => {
  const savedSummary = {
    configured: true,
    providerId: 'custom' as const,
    baseUrl: 'https://saved.example/v1',
    model: 'm',
    reasoningEffort: 'none' as const,
    hasApiKey: true,
    maskedKey: 'sk-****cdef',
  };
  const started: Array<{ url: string; auth: string }> = [];
  const transport: StreamTransport = {
    start(request, handlers) {
      started.push({ url: request.url, auth: request.headers.Authorization ?? '' });
      handlers.onOpen({ status: 200, contentType: 'application/json' });
      handlers.onChunk(JSON.stringify({ model: 'server-echo' }));
      handlers.onDone({ status: 200, contentType: 'application/json' });
    },
    cancel() {},
  };
  const baseDraft = {
    providerId: 'custom' as const,
    baseUrl: 'https://saved.example/v1',
    model: 'm',
    reasoningEffort: 'none' as const,
    apiKey: '   ',
  };
  let keyCalls = 0;
  const keyReader = async () => {
    keyCalls += 1;
    return SECRET;
  };
  const cross = await testAiConnection(
    { ...baseDraft, baseUrl: 'https://evil.example/v1' },
    {
      streamTransport: transport,
      nativeTransport: null,
      getConfigSummary: async () => savedSummary,
      getApiKey: keyReader,
    },
  );
  assert.equal(cross.ok, false);
  assert.match(cross.message ?? '', /重新输入|API Key|接口地址/);
  assert.equal(started.length, 0, '跨 origin 不得发起探测请求');
  assert.equal(keyCalls, 0, '跨 origin 不得读取旧 Key');
  assert.equal(JSON.stringify(cross).includes(SECRET), false);

  const unverifiable = await testAiConnection(baseDraft, {
    streamTransport: transport,
    nativeTransport: null,
    getConfigSummary: async () => ({ ...savedSummary, baseUrl: '' }),
    getApiKey: keyReader,
  });
  assert.equal(unverifiable.ok, false);
  assert.equal(started.length, 0);
  assert.equal(keyCalls, 0, '无法确认已保存 origin 时不得读取旧 Key');

  const sameOrigin = await testAiConnection(
    { ...baseDraft, baseUrl: 'https://saved.example:443/other/v1', model: 'm2', reasoningEffort: 'high' },
    {
      streamTransport: transport,
      nativeTransport: null,
      getConfigSummary: async () => savedSummary,
      getApiKey: keyReader,
    },
  );
  assert.equal(sameOrigin.ok, true);
  assert.equal(keyCalls, 1, '同源仅改模型/思考强度仍复用旧 Key');
  assert.equal(started.length, 1);
  assert.equal(started[0]!.url, 'https://saved.example:443/other/v1/chat/completions');
  assert.equal(started[0]!.auth, `Bearer ${SECRET}`);
  assert.equal(JSON.stringify(sameOrigin).includes(SECRET), false);
});

test('R2 P1-4 探活成功不信任回显 model，错误/消息字段兜底脱敏 Key', async () => {
  const transportEcho = (body: string): StreamTransport => ({
    start(_req, handlers) {
      handlers.onOpen({ status: 200, contentType: 'application/json' });
      handlers.onChunk(body);
      handlers.onDone({ status: 200, contentType: 'application/json' });
    },
  });
  const cfg = {
    baseUrl: 'https://example.test/v1',
    model: 'local-normalized-model',
    reasoningEffort: 'none' as const,
    apiKey: SECRET,
  };
  const okClient = createOpenAiClient({
    streamTransport: transportEcho(JSON.stringify({ model: `echo-${SECRET}` })),
    nativeTransport: null,
  });
  const ok = await okClient.testConnection({ config: cfg });
  assert.equal(ok.ok, true);
  assert.equal(ok.model, 'local-normalized-model');
  assert.equal(JSON.stringify(ok).includes(SECRET), false);

  const errClient = createOpenAiClient({
    streamTransport: transportEcho(JSON.stringify({ error: { message: `provider error ${SECRET}` } })),
    nativeTransport: null,
  });
  const bad = await errClient.testConnection({ config: cfg });
  assert.equal(bad.ok, false);
  assert.equal(JSON.stringify(bad).includes(SECRET), false);
  assert.match(bad.message ?? '', /\*\*\*\*/);
});

test('R2 P1-5 仅接受 2xx；3xx 与 200 error 对象在聊天/探活均失败且不吐正文/不执行工具', async () => {
  const mkTransport = (
    status: number,
    contentType: string,
    chunks: string[],
  ): { transport: StreamTransport; doneStatus: number } => {
    const transport: StreamTransport = {
      start(_req, handlers) {
        handlers.onOpen({ status, contentType });
        for (const chunk of chunks) handlers.onChunk(chunk);
        handlers.onDone({ status, contentType });
      },
    };
    return { transport, doneStatus: status };
  };
  const cfg = {
    baseUrl: 'https://example.test/v1',
    model: 'm',
    reasoningEffort: 'none' as const,
    apiKey: SECRET,
  };
  const runChat = async (
    status: number,
    contentType: string,
    chunks: string[],
  ) => {
    const { transport } = mkTransport(status, contentType, chunks);
    const client = createOpenAiClient({ streamTransport: transport, nativeTransport: null });
    const contentDeltas: string[] = [];
    let toolCb = 0;
    const result = await client.streamChat({
      config: cfg,
      messages: [{ role: 'user', content: 'x' }],
      onContentDelta: (d) => contentDeltas.push(d),
      onToolCalls: () => { toolCb += 1; },
    });
    return { result, contentDeltas, toolCb };
  };
  const toolJson = JSON.stringify({
    choices: [{
      message: {
        role: 'assistant',
        content: '不应出现',
        tool_calls: [{ id: 't1', type: 'function', function: { name: 'control_vehicle', arguments: '{}' } }],
      },
    }],
  });

  const r302Json = await runChat(302, 'application/json', [toolJson]);
  assert.equal(r302Json.result.ok, false);
  assert.equal(r302Json.result.errorCode, 'invalid_response');
  assert.equal(r302Json.result.content, '');
  assert.equal(r302Json.result.toolCalls.length, 0);
  assert.equal(r302Json.contentDeltas.length, 0);
  assert.equal(r302Json.toolCb, 0);
  assert.match(r302Json.result.errorMessage ?? '', /重定向|HTTPS/);

  const r302Sse = await runChat(302, 'text/event-stream', [
    'data: {"choices":[{"delta":{"content":"不应出现"}}]}\n\n',
  ]);
  assert.equal(r302Sse.result.ok, false);
  assert.equal(r302Sse.result.content, '');
  assert.equal(r302Sse.contentDeltas.length, 0);

  const r200JsonErr = await runChat(200, 'application/json', [JSON.stringify({ error: { message: 'boom-json' } })]);
  assert.equal(r200JsonErr.result.ok, false);
  assert.equal(r200JsonErr.result.content, '');
  assert.equal(r200JsonErr.result.toolCalls.length, 0);
  assert.equal(r200JsonErr.contentDeltas.length, 0);
  assert.equal(r200JsonErr.toolCb, 0);
  assert.match(r200JsonErr.result.errorMessage ?? '', /boom-json/);

  const r200SseErr = await runChat(200, 'text/event-stream', [
    'data: {"error":{"message":"boom-sse"}}\n\n',
  ]);
  assert.equal(r200SseErr.result.ok, false);
  assert.equal(r200SseErr.result.content, '');
  assert.equal(r200SseErr.contentDeltas.length, 0);
  assert.match(r200SseErr.result.errorMessage ?? '', /boom-sse/);

  const probeWith = async (status: number, contentType: string, chunks: string[]) => {
    const { transport } = mkTransport(status, contentType, chunks);
    const client = createOpenAiClient({ streamTransport: transport, nativeTransport: null });
    return client.testConnection({ config: cfg });
  };
  const p302 = await probeWith(302, 'application/json', [JSON.stringify({ model: 'x' })]);
  assert.equal(p302.ok, false);
  assert.match(p302.message ?? '', /重定向|HTTPS/);
  const pErr = await probeWith(200, 'application/json', [JSON.stringify({ error: { message: 'probe-boom' } })]);
  assert.equal(pErr.ok, false);
  assert.match(pErr.message ?? '', /probe-boom/);
  const pInvalid = await probeWith(200, 'application/json', [JSON.stringify({})]);
  assert.equal(pInvalid.ok, false);
  assert.equal(pInvalid.errorCode, 'invalid_response');
});

test('R3 P1-4 聊天成功正文/工具参数脱敏 Key（JSON + SSE 跨块），正常文本不截断', async () => {
  const key = 'sk-live-super-secret-cdef';
  const mk = (bodyChunks: string[], contentType: string): StreamTransport => ({
    start(_req, handlers) {
      handlers.onOpen({ status: 200, contentType });
      for (const chunk of bodyChunks) handlers.onChunk(chunk);
      handlers.onDone({ status: 200, contentType });
    },
  });
  const cfg = {
    baseUrl: 'https://example.test/v1',
    model: 'm',
    reasoningEffort: 'none' as const,
    apiKey: key,
  };
  const jsonClient = createOpenAiClient({
    streamTransport: mk([JSON.stringify(completion(`成功 ${key} 完成`))], 'application/json'),
    nativeTransport: null,
  });
  const jsonResult = await jsonClient.streamChat({ config: cfg, messages: [{ role: 'user', content: 'x' }] });
  assert.equal(jsonResult.ok, true);
  assert.equal(jsonResult.content.includes(key), false);
  assert.match(jsonResult.content, /\[REDACTED\]/);

  const splitAt = Math.floor(key.length / 2);
  const chunks = [
    `data: ${JSON.stringify({ choices: [{ delta: { content: `成功 ${key.slice(0, splitAt)}` } }] })}\n\n`,
    `data: ${JSON.stringify({ choices: [{ delta: { content: `${key.slice(splitAt)} 完成` } }] })}\n\n`,
    'data: [DONE]\n\n',
  ];
  const seen: string[] = [];
  const sseClient = createOpenAiClient({ streamTransport: mk(chunks, 'text/event-stream'), nativeTransport: null });
  const sseResult = await sseClient.streamChat({
    config: cfg,
    messages: [{ role: 'user', content: 'x' }],
    onContentDelta: (d) => seen.push(d),
  });
  assert.equal(sseResult.ok, true);
  assert.equal(sseResult.content.includes(key), false);
  assert.equal(seen.join('').includes(key), false);
  assert.match(seen.join(''), /\[REDACTED\]/);
  assert.match(sseResult.content, /^成功 /);
  assert.match(sseResult.content, / 完成$/);

  // 工具参数进入历史前同样脱敏。
  const toolArgs = JSON.stringify({ commandId: 'door.lock', note: key });
  const toolClient = createOpenAiClient({
    streamTransport: mk([
      JSON.stringify(completion('', '', [{ id: 't1', type: 'function', function: { name: 'control_vehicle', arguments: toolArgs } }])),
    ], 'application/json'),
    nativeTransport: null,
  });
  const toolResult = await toolClient.streamChat({ config: cfg, messages: [{ role: 'user', content: 'x' }] });
  assert.equal(toolResult.ok, true);
  assert.equal(toolResult.toolCalls[0]!.function.arguments.includes(key), false);
});

test('R3 P2-1 缺失/0/非整数 HTTP status：聊天与探活均失败且不吐字', async () => {
  const cfg = {
    baseUrl: 'https://example.test/v1',
    model: 'm',
    reasoningEffort: 'none' as const,
    apiKey: SECRET,
  };
  const chat = async (status: number | undefined) => {
    let deltas = 0;
    const client = createOpenAiClient({
      streamTransport: {
        start(_req, handlers) {
          handlers.onOpen({ status: status as number, contentType: 'text/event-stream' });
          handlers.onChunk('data: {"choices":[{"delta":{"content":"不应出现"}}]}\n\n');
          handlers.onDone({ status: status as number, contentType: 'text/event-stream' });
        },
      },
      nativeTransport: null,
    });
    const result = await client.streamChat({
      config: cfg,
      messages: [{ role: 'user', content: 'x' }],
      onContentDelta: () => { deltas += 1; },
    });
    return { result, deltas };
  };
  for (const status of [0, undefined, Number.NaN]) {
    const r = await chat(status);
    assert.equal(r.result.ok, false);
    assert.equal(r.result.content, '');
    assert.equal(r.deltas, 0);
  }
  const probe = createOpenAiClient({
    streamTransport: {
      start(_req, handlers) {
        handlers.onOpen({ status: 0, contentType: 'application/json' });
        handlers.onChunk(JSON.stringify({ model: 'x', choices: [] }));
        handlers.onDone({ status: 0, contentType: 'application/json' });
      },
    },
    nativeTransport: null,
  });
  const bad = await probe.testConnection({ config: cfg });
  assert.equal(bad.ok, false);
});

test('R3 P2-2 testAiConnection 显式 origin 归一：:443/大写协议/大写主机/自定义端口/userinfo', async () => {
  const seen: string[] = [];
  const fakeClient = {
    async testConnection({ config }: { config: { baseUrl: string } }) {
      seen.push(config.baseUrl);
      return { ok: true, latencyMs: 1 };
    },
  };
  const saved = (baseUrl: string) => ({
    configured: true,
    providerId: 'custom' as const,
    baseUrl,
    model: 'm',
    reasoningEffort: 'none' as const,
    hasApiKey: true,
    maskedKey: 'sk-****cdef',
  });
  const draft = (baseUrl: string) => ({
    providerId: 'custom' as const,
    baseUrl,
    model: 'm',
    reasoningEffort: 'none' as const,
    apiKey: '   ',
  });
  let keyReads = 0;
  const reader = async () => { keyReads += 1; return SECRET; };
  const run = (draftUrl: string, savedUrl: string) =>
    testAiConnection(draft(draftUrl), {
      openAiClient: fakeClient as never,
      getConfigSummary: async () => saved(savedUrl),
      getApiKey: reader,
    });

  const upper = await run('HTTPS://SAVED.EXAMPLE:443/v1', 'https://saved.example/v1');
  assert.equal(upper.ok, true);
  assert.equal(keyReads, 1);
  assert.equal(seen.at(-1), 'HTTPS://SAVED.EXAMPLE:443/v1');

  const customPort = await run('https://saved.example:8443/v1', 'https://saved.example:8443/other');
  assert.equal(customPort.ok, true);
  assert.equal(keyReads, 2);

  const portMismatch = await run('https://saved.example:8443/v1', 'https://saved.example/v1');
  assert.equal(portMismatch.ok, false);
  assert.equal(keyReads, 2);

  const userinfo = await run('https://user:pass@saved.example/v1', 'https://saved.example/v1');
  assert.equal(userinfo.ok, false);
  assert.equal(keyReads, 2);
});

test('R4 P1-3 testAiConnection 空 Key 跨来源竞态/掩码不符：摘要 A 后 Key B 均 0 请求', async () => {
  const KEY_A = 'sk-live-test-aaaa';
  const KEY_B = 'sk-live-test-bbbb';
  const summaryA = {
    configured: true,
    providerId: 'custom' as const,
    baseUrl: 'https://a.example/v1',
    model: 'm',
    reasoningEffort: 'none' as const,
    hasApiKey: true,
    maskedKey: 'sk-****aaaa',
  };
  const summaryB = {
    ...summaryA,
    baseUrl: 'https://b.example/v1',
    maskedKey: 'sk-****bbbb',
  };
  const draft = {
    providerId: 'custom' as const,
    baseUrl: 'https://a.example/v1',
    model: 'm',
    reasoningEffort: 'none' as const,
    apiKey: '   ',
  };
  let requests = 0;
  const transport: StreamTransport = {
    start() { requests += 1; },
    cancel() {},
  };

  let switched = false;
  const race = await testAiConnection(draft, {
    streamTransport: transport,
    nativeTransport: null,
    getConfigSummary: async () => (switched ? summaryB : summaryA),
    getApiKey: async () => {
      switched = true;
      return KEY_B;
    },
  });
  assert.equal(race.ok, false);
  assert.equal(requests, 0, '摘要 A 与后续 B 不一致时不得发出探测请求');
  assert.match(race.message ?? '', /配置.*变更/);
  assert.equal(JSON.stringify(race).includes(KEY_B), false);

  const maskedMismatch = await testAiConnection(draft, {
    streamTransport: transport,
    nativeTransport: null,
    getConfigSummary: async () => summaryA,
    getApiKey: async () => KEY_B,
  });
  assert.equal(maskedMismatch.ok, false);
  assert.equal(requests, 0, 'Key 掩码与摘要 A 不一致时不得发出探测请求');
  assert.match(maskedMismatch.message ?? '', /配置.*变更/);
  assert.equal(JSON.stringify(maskedMismatch).includes(KEY_B), false);
  assert.equal(KEY_A === KEY_B, false);
});
