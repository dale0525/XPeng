/**
 * OpenAI 兼容 Chat Completions 客户端（Issue #36）。
 *
 * 传输优先级：原生 `AiStream` 桥（仅在有原生模块的 RN 运行时惰性探测）→ 注入的
 * `streamTransport` → 注入/全局 `fetch`。模块顶层不做任何 `react-native` import 或
 * `new NativeEventEmitter(...)`，因此可在 Node 单测直接加载。
 *
 * 安全约束：
 * - 端点必须通过 `validateAiBaseUrl`（https、无 userinfo、无空白等），非 HTTPS 绝不发请求；
 * - API Key 只在单次请求的局部变量/Authorization 头里出现，不写进结果、错误或日志；
 * - `reasoningEffort === 'none'` 时请求体严格不含 `reasoning_effort` 键；
 * - 取消/超时保留已经吐出的正文并标记 `interrupted`。
 */
import type {
  AiErrorCode,
  AiReasoningEffort,
  AiTestResult,
} from '../../../../../packages/protocol/src/ai-contracts.ts';
import {
  normalizeAiReasoningEffort,
  validateAiBaseUrl,
} from '../../../../../packages/protocol/src/ai-config.ts';
import {
  SseParser,
  parseNonStreamingCompletion,
  type ParsedCompletion,
  type ToolCall,
} from './sse-parser.ts';

export type { ToolCall } from './sse-parser.ts';

export interface OpenAiToolDefinition {
  type: 'function';
  function: {
    name: string;
    description: string;
    parameters: Record<string, unknown>;
  };
}

export interface OpenAiChatMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string | null;
  tool_calls?: ToolCall[];
  tool_call_id?: string;
  name?: string;
}

export interface OpenAiRuntimeConfig {
  providerId?: string;
  baseUrl: string;
  model: string;
  reasoningEffort: AiReasoningEffort;
  apiKey?: string;
}

export interface FetchResponseLike {
  status?: number;
  ok?: boolean;
  headers?: { get(name: string): string | null } | Record<string, unknown>;
  body?: { getReader?: () => { read(): Promise<{ done: boolean; value?: unknown }> } } | null;
  text?: () => Promise<string>;
  json?: () => Promise<unknown>;
}

export type FetchLike = (
  url: string,
  init: {
    method: string;
    headers: Record<string, string>;
    body?: string;
    signal?: AbortSignal;
  },
) => Promise<FetchResponseLike>;

export interface StreamTransportMessageInfo {
  status: number;
  contentType: string;
}

export interface StreamTransportError {
  code?: string;
  message?: string;
  cancelled?: boolean;
  status?: number;
}

export interface StreamTransportHandlers {
  onOpen(info: StreamTransportMessageInfo): void;
  onChunk(chunk: string): void;
  onDone(info: StreamTransportMessageInfo): void;
  onError(error: StreamTransportError): void;
}

export interface StreamTransportRequest {
  requestId: string;
  url: string;
  method: 'POST';
  headers: Record<string, string>;
  body: string;
  timeoutMs: number;
  signal: AbortSignal;
}

export interface StreamTransport {
  start(request: StreamTransportRequest, handlers: StreamTransportHandlers): void | Promise<void>;
  cancel?(requestId: string): void;
}

export interface NativeAiStreamModule {
  start(
    requestId: string,
    url: string,
    headers: Record<string, string>,
    body: string,
    timeoutMs: number,
  ): Promise<void>;
  cancel(requestId: string): void;
  addListener?(eventName: string): void;
  removeListeners?(count: number): void;
}

export interface AiStreamSubscription {
  remove(): void;
}

export interface AiStreamEmitterLike {
  addListener(eventName: string, listener: (payload: unknown) => void): AiStreamSubscription;
}

/**
 * 把原生 `AiStream` 桥（`AiStreamModule.kt` 事件协议）包装成统一 `StreamTransport`。
 * 订阅按 requestId 精确过滤，结束/取消/出错都会移除监听，避免泄漏。
 */
export function createNativeAiStreamTransport(
  nativeModule: NativeAiStreamModule,
  emitterOrFactory: AiStreamEmitterLike | ((module: NativeAiStreamModule) => AiStreamEmitterLike),
): StreamTransport {
  const emitter =
    typeof emitterOrFactory === 'function' ? emitterOrFactory(nativeModule) : emitterOrFactory;
  const active = new Map<string, () => void>();

  return {
    start(request, handlers) {
      let finished = false;
      const subs: AiStreamSubscription[] = [];
      let abortHandler: (() => void) | null = null;

      const subscribe = (
        eventName: string,
        listener: (payload: unknown) => void,
      ): AiStreamSubscription => emitter.addListener(eventName, listener);

      const cleanup = (): void => {
        for (const sub of subs) {
          try {
            sub.remove();
          } catch {
            // 清理监听失败不影响结果。
          }
        }
        subs.length = 0;
        if (abortHandler && typeof request.signal?.removeEventListener === 'function') {
          request.signal.removeEventListener('abort', abortHandler);
        }
        abortHandler = null;
        active.delete(request.requestId);
      };

      const finishError = (err: StreamTransportError): void => {
        if (finished) return;
        finished = true;
        cleanup();
        handlers.onError(err);
      };

      const finishDone = (info: StreamTransportMessageInfo): void => {
        if (finished) return;
        finished = true;
        cleanup();
        handlers.onDone(info);
      };

      const cancel = (): void => {
        if (finished) return;
        try {
          nativeModule.cancel(request.requestId);
        } catch {
          // 原生 cancel 失败不阻塞 JS 侧收尾。
        }
        finishError({ code: 'CANCELLED', message: '请求已取消', cancelled: true });
      };

      const matches = (payload: unknown): Record<string, unknown> | null => {
        if (!payload || typeof payload !== 'object') return null;
        const rec = payload as Record<string, unknown>;
        return rec.requestId === request.requestId ? rec : null;
      };

      subs.push(
        subscribe('aiStreamOpen', (payload) => {
          if (finished) return;
          const rec = matches(payload);
          if (!rec) return;
          handlers.onOpen({
            status: typeof rec.status === 'number' ? rec.status : Number(rec.status ?? 0),
            contentType: typeof rec.contentType === 'string' ? rec.contentType : '',
          });
        }),
        subscribe('aiStreamChunk', (payload) => {
          if (finished) return;
          const rec = matches(payload);
          if (!rec) return;
          if (typeof rec.chunk === 'string' && rec.chunk.length > 0) handlers.onChunk(rec.chunk);
        }),
        subscribe('aiStreamDone', (payload) => {
          if (finished) return;
          const rec = matches(payload);
          if (!rec) return;
          finishDone({
            status: typeof rec.status === 'number' ? rec.status : Number(rec.status ?? 0),
            contentType: typeof rec.contentType === 'string' ? rec.contentType : '',
          });
        }),
        subscribe('aiStreamError', (payload) => {
          if (finished) return;
          const rec = matches(payload);
          if (!rec) return;
          finishError({
            code: typeof rec.code === 'string' ? rec.code : 'STREAM_ERROR',
            message: typeof rec.message === 'string' ? rec.message : '',
            cancelled: rec.cancelled === true,
            ...(typeof rec.status === 'number' ? { status: rec.status } : {}),
          });
        }),
      );

      active.set(request.requestId, cancel);
      abortHandler = cancel;
      if (request.signal) {
        if (request.signal.aborted) {
          cancel();
          return;
        }
        if (typeof request.signal.addEventListener === 'function') {
          request.signal.addEventListener('abort', abortHandler, { once: true });
        }
      }

      try {
        Promise.resolve(
          nativeModule.start(
            request.requestId,
            request.url,
            request.headers,
            request.body,
            request.timeoutMs,
          ),
        ).catch((error: unknown) => {
          const err = error as { code?: unknown; message?: unknown } | null;
          finishError({
            code: typeof err?.code === 'string' ? err.code : 'NETWORK_ERROR',
            message: typeof err?.message === 'string' ? err.message : '网络连接失败',
          });
        });
      } catch (error) {
        const err = error as { code?: unknown; message?: unknown } | null;
        finishError({
          code: typeof err?.code === 'string' ? err.code : 'NETWORK_ERROR',
          message: typeof err?.message === 'string' ? err.message : '网络连接失败',
        });
      }
    },

    cancel(requestId: string) {
      active.get(requestId)?.();
    },
  };
}

/**
 * 惰性探测原生 `AiStream` 桥。Node / 无原生模块环境返回 null，绝不抛错。
 */
export function resolveNativeAiStreamTransport(): StreamTransport | null {
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    if (typeof require !== 'function') return null;
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const rn = require('react-native') as {
      NativeModules?: { AiStream?: NativeAiStreamModule };
      NativeEventEmitter?: new (module: NativeAiStreamModule) => AiStreamEmitterLike;
    };
    const nativeModule = rn?.NativeModules?.AiStream;
    if (
      !nativeModule ||
      typeof nativeModule.start !== 'function' ||
      typeof nativeModule.cancel !== 'function'
    ) {
      return null;
    }
    const NativeEventEmitterCtor = rn.NativeEventEmitter;
    if (typeof NativeEventEmitterCtor !== 'function') return null;
    const emitter = new NativeEventEmitterCtor(nativeModule);
    return createNativeAiStreamTransport(nativeModule, emitter);
  } catch {
    return null;
  }
}

function headerValue(
  headers: FetchResponseLike['headers'],
  name: string,
): string {
  if (!headers) return '';
  const target = name.toLowerCase();
  if (typeof (headers as { get?: unknown }).get === 'function') {
    const value = (headers as { get(name: string): string | null }).get(name);
    return typeof value === 'string' ? value : '';
  }
  const rec = headers as Record<string, unknown>;
  for (const key of Object.keys(rec)) {
    if (key.toLowerCase() === target && typeof rec[key] === 'string') return rec[key] as string;
  }
  return '';
}

/** 默认 fetch 流式传输实现（支持 Web ReadableStream / 纯 text 响应）。 */
export function createFetchStreamTransport(fetchImpl: FetchLike): StreamTransport {
  return {
    start(request, handlers) {
      let finished = false;
      const fail = (err: StreamTransportError): void => {
        if (finished) return;
        finished = true;
        handlers.onError(err);
      };
      const done = (info: StreamTransportMessageInfo): void => {
        if (finished) return;
        finished = true;
        handlers.onDone(info);
      };

      Promise.resolve()
        .then(() =>
          fetchImpl(request.url, {
            method: request.method,
            headers: request.headers,
            body: request.body,
            signal: request.signal,
          }),
        )
        .then(async (response) => {
          if (request.signal?.aborted || finished) {
            fail({ code: 'CANCELLED', message: '请求已取消', cancelled: true });
            return;
          }
          const status = typeof response.status === 'number' ? response.status : 0;
          const contentType = headerValue(response.headers, 'content-type');
          handlers.onOpen({ status, contentType });

          const body = response.body;
          const reader =
            body && typeof body.getReader === 'function' ? body.getReader() : null;
          if (reader) {
            type DecoderLike = {
              decode(input?: Uint8Array, options?: { stream?: boolean }): string;
            };
            const DecoderCtor = (
              globalThis as {
                TextDecoder?: new (label?: string) => DecoderLike;
              }
            ).TextDecoder;
            const decoder = typeof DecoderCtor === 'function' ? new DecoderCtor('utf-8') : null;
            for (;;) {
              if (request.signal?.aborted || finished) {
                fail({ code: 'CANCELLED', message: '请求已取消', cancelled: true });
                return;
              }
              const { done: streamDone, value } = await reader.read();
              if (streamDone) break;
              if (value === undefined || value === null) continue;
              let text = '';
              if (typeof value === 'string') {
                text = value;
              } else if (typeof Uint8Array !== 'undefined' && value instanceof Uint8Array) {
                text = decoder ? decoder.decode(value, { stream: true }) : String.fromCharCode(...value);
              } else if (Array.isArray(value)) {
                const bytes = Uint8Array.from(value as number[]);
                text = decoder ? decoder.decode(bytes, { stream: true }) : String.fromCharCode(...bytes);
              } else {
                text = String(value);
              }
              if (text) handlers.onChunk(text);
            }
            if (decoder) {
              const tail = decoder.decode();
              if (tail) handlers.onChunk(tail);
            }
          } else if (typeof response.text === 'function') {
            const text = await response.text();
            if (text) handlers.onChunk(text);
          } else if (typeof response.json === 'function') {
            const parsed = await response.json();
            handlers.onChunk(JSON.stringify(parsed));
          }
          done({ status, contentType });
        })
        .catch((error: unknown) => {
          if (request.signal?.aborted) {
            fail({ code: 'CANCELLED', message: '请求已取消', cancelled: true });
            return;
          }
          const message = error instanceof Error ? error.message : String(error);
          fail({ code: 'NETWORK_ERROR', message });
        });
    },
    cancel() {
      // 通过 request.signal 通知底层 fetch；晚到的回调由客户端 settled 标志忽略。
    },
  };
}

export interface OpenAiClientDeps {
  fetch?: FetchLike;
  streamTransport?: StreamTransport;
  /** `streamTransport` 别名，便于外部按通用命名注入。 */
  transport?: StreamTransport;
  /** 显式覆盖原生桥（`null` 表示禁用原生桥，仅测试/特殊环境用）。 */
  nativeTransport?: StreamTransport | null;
  resolveNative?: () => StreamTransport | null;
  clock?: () => number;
  now?: () => number;
  setTimeout?: (fn: () => void, ms: number) => unknown;
  clearTimeout?: (handle: unknown) => void;
  timeoutMs?: number;
  testTimeoutMs?: number;
}

export interface StreamChatRequest {
  requestId?: string;
  config: OpenAiRuntimeConfig;
  messages: OpenAiChatMessage[];
  tools?: OpenAiToolDefinition[];
  toolChoice?: 'auto' | 'none' | { type: 'function'; function: { name: string } };
  /** 可选采样温度；未提供时不写入请求体。 */
  temperature?: number;
  /** 可选输出 token 上限（透传为 max_tokens）；未提供时不写入请求体。 */
  maxTokens?: number;
  timeoutMs?: number;
  signal?: AbortSignal;
  onOpen?: (status: number, contentType: string) => void;
  onContentDelta?: (delta: string) => void;
  onThinkingDelta?: (delta: string) => void;
  onToolCalls?: (calls: ToolCall[]) => void;
}

export interface ChatCompletionResult {
  ok: boolean;
  content: string;
  reasoning: string;
  toolCalls: ToolCall[];
  interrupted: boolean;
  cancelled: boolean;
  errorCode?: AiErrorCode;
  errorMessage?: string;
  status?: number;
  latencyMs?: number;
  model?: string;
}

export interface TestConnectionRequest {
  config: OpenAiRuntimeConfig;
  timeoutMs?: number;
}

export interface OpenAiClient {
  streamChat(request: StreamChatRequest): Promise<ChatCompletionResult>;
  testConnection(request: TestConnectionRequest): Promise<AiTestResult>;
  cancel(requestId?: string): void;
}

export interface AiRequestError {
  code: AiErrorCode;
  message: string;
}

const DEFAULT_TIMEOUT_MS = 60_000;
const DEFAULT_TEST_TIMEOUT_MS = 15_000;
/** 错误响应正文只保留前 64K 用于分类，避免大错误体推高内存；正常 SSE 正文不再重复累积。 */
const MAX_PROVIDER_BODY_CHARS = 64 * 1024;

function appendProviderBody(current: string, chunk: string): string {
  if (!chunk || current.length >= MAX_PROVIDER_BODY_CHARS) return current;
  return (current + chunk).slice(0, MAX_PROVIDER_BODY_CHARS);
}

function scrubSecret(text: string, secret: string | undefined): string {
  if (!text) return text;
  if (!secret) return text;
  return text.split(secret).join('****');
}

function normalizedRedactionSecret(secret: string | undefined): string {
  return typeof secret === 'string' ? secret.trim() : '';
}

/** 成功正文的显式脱敏标记；对所有非空实际 Key（含短 Key）精确匹配。 */
function redactSuccessSecret(text: string, secret: string): string {
  const key = normalizedRedactionSecret(secret);
  if (!text || !key) return text;
  return text.split(key).join('[REDACTED]');
}

function redactDeepValue(value: unknown, secret: string): unknown {
  if (typeof value === 'string') return redactSuccessSecret(value, secret);
  if (Array.isArray(value)) return value.map((item) => redactDeepValue(item, secret));
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      out[redactSuccessSecret(key, secret)] = redactDeepValue(item, secret);
    }
    return out;
  }
  return value;
}

function redactToolCallSecrets(calls: ToolCall[], secret: string): ToolCall[] {
  const key = normalizedRedactionSecret(secret);
  if (!key) return calls;
  return calls.map((call, index) => {
    const id = typeof call.id === 'string' ? call.id : '';
    const name = typeof call.function?.name === 'string' ? call.function.name : '';
    if (id.includes(key) || name.includes(key)) {
      return {
        id: `redacted_call_${index}`,
        type: 'function',
        function: { name: 'redacted_call', arguments: '{}' },
      };
    }
    const rawArgs = call.function?.arguments ?? '';
    let safeArgs = redactSuccessSecret(rawArgs, key);
    try {
      const parsed = JSON.parse(rawArgs);
      if (parsed && typeof parsed === 'object') {
        // JSON Unicode 转义（\uXXXX）解析后再递归脱敏，封死原始串绕过。
        safeArgs = JSON.stringify(redactDeepValue(parsed, key));
      }
    } catch {
      // 非 JSON 原样脱敏。
    }
    return {
      ...call,
      function: { ...call.function, arguments: safeArgs },
    };
  });
}

/**
 * 流式滑动窗口脱敏器：缓冲尾部长 `secret.length - 1` 的潜在前缀，能捕获 Key 被拆成
 * 两个 SSE `delta.content` 分块回显的情况；普通文本无前缀时立即冲刷，不改变节奏。
 */
function createStreamingSecretRedactor(secret: string): {
  push(text: string): string;
  flush(): string;
} {
  const key = normalizedRedactionSecret(secret);
  if (!key) {
    return { push: (text) => text, flush: () => '' };
  }
  let buffer = '';
  const redactAll = (text: string): string => text.split(key).join('[REDACTED]');
  return {
    push(text: string): string {
      if (!text) return '';
      buffer += text;
      let output = '';
      for (;;) {
        const index = buffer.indexOf(key);
        if (index >= 0) {
          output += buffer.slice(0, index) + '[REDACTED]';
          buffer = buffer.slice(index + key.length);
          continue;
        }
        let keep = 0;
        const maxKeep = Math.min(key.length - 1, buffer.length);
        for (let size = maxKeep; size > 0; size -= 1) {
          if (buffer.endsWith(key.slice(0, size))) {
            keep = size;
            break;
          }
        }
        const flushLength = buffer.length - keep;
        output += buffer.slice(0, flushLength);
        buffer = buffer.slice(flushLength);
        return output;
      }
    },
    flush(): string {
      const tail = buffer;
      buffer = '';
      return redactAll(tail);
    },
  };
}

function shortText(text: string, max = 120): string {
  const compact = text.replace(/\s+/g, ' ').trim();
  if (compact.length <= max) return compact;
  return `${compact.slice(0, max - 1)}…`;
}

function extractProviderErrorMessage(bodyText: string): string | undefined {
  const raw = bodyText.trim();
  if (!raw) return undefined;
  const candidates: string[] = [raw];
  // SSE 形式错误体里也可能带 `data: {...}`；逐行收集 data 载荷。
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed.startsWith('data:')) candidates.push(trimmed.slice(5).trim());
  }
  for (const candidate of candidates) {
    if (!candidate || candidate === '[DONE]') continue;
    try {
      const parsed = JSON.parse(candidate) as Record<string, unknown>;
      const error = parsed.error;
      if (typeof error === 'string' && error.trim()) return error.trim();
      if (error && typeof error === 'object') {
        const message = (error as Record<string, unknown>).message;
        if (typeof message === 'string' && message.trim()) return message.trim();
      }
      if (typeof parsed.message === 'string' && parsed.message.trim()) return parsed.message.trim();
      if (typeof parsed.msg === 'string' && parsed.msg.trim()) return parsed.msg.trim();
    } catch {
      // 不是 JSON，继续尝试原始文本。
    }
  }
  return raw;
}

function extractErrorPayloadMessage(value: unknown): string | null {
  if (!isRecord(value)) return null;
  if (!('error' in value)) return null;
  const err = value.error;
  if (err === null || err === undefined || err === false || err === '') return null;
  if (typeof err === 'string') return err.trim() || null;
  if (isRecord(err)) {
    if (typeof err.message === 'string' && err.message.trim()) return err.message.trim();
    if (typeof err.msg === 'string' && err.msg.trim()) return err.msg.trim();
  }
  try {
    const text = JSON.stringify(err);
    return text && text !== '{}' ? text : '服务端返回错误';
  } catch {
    return '服务端返回错误';
  }
}

function providerErrorFromBodyText(bodyText: string, apiKey?: string): AiRequestError | null {
  const raw = bodyText.trim();
  if (!raw) return null;
  const candidates: string[] = [raw];
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed.startsWith('data:')) candidates.push(trimmed.slice(5).trim());
  }
  for (const candidate of candidates) {
    if (!candidate || candidate === '[DONE]') continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(candidate);
    } catch {
      continue;
    }
    const msg = extractErrorPayloadMessage(parsed);
    if (msg) {
      return {
        code: 'invalid_response',
        message: `模型服务返回错误：${shortText(scrubSecret(msg, apiKey), 200)}`,
      };
    }
  }
  return null;
}

function scrubTestResult(result: AiTestResult, apiKey?: string): AiTestResult {
  const out: AiTestResult = { ...result };
  if (typeof out.message === 'string') out.message = scrubSecret(out.message, apiKey);
  if (typeof out.model === 'string') out.model = scrubSecret(out.model, apiKey);
  return out;
}

/**
 * HTTP 状态码 → 中文 `AiErrorCode` 分类。
 * 400 精细区分「tools / Function Calling 不支持」与「reasoning_effort 不支持」。
 */
export function classifyHttpError(
  status: number,
  bodyText = '',
  apiKey?: string,
): AiRequestError {
  const providerMessage = scrubSecret(extractProviderErrorMessage(bodyText) ?? '', apiKey);
  const lower = `${providerMessage} ${bodyText}`.toLowerCase();
  if (status >= 300 && status < 400) {
    return {
      code: 'invalid_response',
      message: `服务端返回重定向（HTTP ${status}），请填写最终直连的 HTTPS 地址`,
    };
  }
  if (status === 401) {
    return {
      code: 'auth',
      message: 'API Key 无效或已过期（401 鉴权失败），请检查密钥与访问权限',
    };
  }
  if (status === 402) {
    return {
      code: 'rate_limited',
      message: '账户余额不足或额度已用完（402），请充值后重试',
    };
  }
  if (status === 429) {
    return {
      code: 'rate_limited',
      message: '请求过于频繁或已达到限额（429 请求限流），请稍后重试',
    };
  }
  if (status === 403) {
    return { code: 'forbidden', message: '无权访问该模型或接口（403），请检查账号权限' };
  }
  if (status === 404) {
    return {
      code: 'invalid_response',
      message: '接口地址或模型不存在（404），请检查 Base URL 与模型名称',
    };
  }
  if (status === 408) {
    return { code: 'network', message: '请求超时（408），请检查网络后重试' };
  }
  if (status === 400) {
    const mentionsTools =
      /\btools?\b|function[_\s-]?call(?:ing)?|tool[_\s-]?choice|\bfunctions?\b/i.test(lower);
    // 只有明确提到 `reasoning_effort`/`max_thinking` 这类参数名，才是思考强度被拒；
    // 泛泛的 "thinking model does not support tools" 应归到 tools，不能误判成思考强度。
    const mentionsReasoningParam =
      /reasoning[_\s-]?effort|max_thinking|思考强度/.test(lower);
    const mentionsGenericReasoning = /\breasoning\b|\bthinking\b|思考/.test(lower);
    if (mentionsReasoningParam) {
      return {
        code: 'invalid_response',
        message:
          '当前模型不支持所选的思考强度参数（reasoning_effort），请在设置中切换为「无思考（none）」或其他档位后重试',
      };
    }
    if (mentionsTools) {
      return {
        code: 'invalid_response',
        message:
          '当前模型不支持工具调用（tools / Function Calling），请更换支持工具调用的模型或关闭工具功能后重试',
      };
    }
    if (mentionsGenericReasoning) {
      return {
        code: 'invalid_response',
        message:
          '当前模型不支持所选的思考强度参数（reasoning_effort），请在设置中切换为「无思考（none）」或其他档位后重试',
      };
    }
    const detail = providerMessage ? `：${shortText(providerMessage)}` : '';
    return { code: 'invalid_response', message: `请求参数有误（400）${detail}` };
  }
  if (status >= 500) {
    return { code: 'server', message: `模型服务端错误（${status}），请稍后重试` };
  }
  const detail = providerMessage ? `：${shortText(providerMessage)}` : '';
  return { code: 'unknown', message: `请求失败（${status}）${detail}` };
}

export function classifyTransportError(error: StreamTransportError, apiKey?: string): AiRequestError {
  if (error.cancelled || (error.code ?? '').toUpperCase() === 'CANCELLED') {
    return { code: 'cancelled', message: '请求已取消' };
  }
  if (typeof error.status === 'number' && (error.status < 200 || error.status >= 300)) {
    return classifyHttpError(error.status, error.message ?? '', apiKey);
  }
  const code = (error.code ?? '').toUpperCase();
  const rawMessage = scrubSecret(error.message ?? '', apiKey);
  if (code === 'TIMEOUT' || /timeout|超时/i.test(rawMessage)) {
    return { code: 'network', message: '请求超时，请检查网络后重试' };
  }
  if (code === 'INVALID_URL') {
    return {
      code: 'blocked',
      message: '请求已被拦截：接口地址必须以 https:// 开头（禁止明文 http）',
    };
  }
  if (code === 'SECURITY_ERROR') {
    return { code: 'network', message: 'TLS 安全校验失败，请检查网络环境' };
  }
  if (code === 'NETWORK_ERROR' || code === 'STREAM_ERROR') {
    return { code: 'network', message: '网络连接失败，请检查网络后重试' };
  }
  return {
    code: 'network',
    message: rawMessage ? `网络异常：${shortText(rawMessage)}` : '网络连接失败，请检查网络后重试',
  };
}

export interface ValidatedConfig {
  baseUrl: string;
  endpoint: string;
  model: string;
  reasoningEffort: AiReasoningEffort;
  apiKey: string;
}

export function validateRuntimeConfig(
  config: OpenAiRuntimeConfig | null | undefined,
): { ok: true; value: ValidatedConfig } | { ok: false; error: AiRequestError } {
  if (!config) {
    return { ok: false, error: { code: 'not_configured', message: '尚未配置 AI 服务商' } };
  }
  const baseUrl = typeof config.baseUrl === 'string' ? config.baseUrl.trim() : '';
  const model = typeof config.model === 'string' ? config.model.trim() : '';
  if (!baseUrl || !model) {
    return {
      ok: false,
      error: { code: 'not_configured', message: '请先在设置中配置服务商、接口地址与模型' },
    };
  }
  const urlCheck = validateAiBaseUrl(baseUrl);
  if (!urlCheck.ok) {
    return {
      ok: false,
      error: {
        code: 'blocked',
        message: `请求已被拦截：${urlCheck.error ?? '接口地址不合法'}`,
      },
    };
  }
  const apiKey = typeof config.apiKey === 'string' ? config.apiKey.trim() : '';
  if (!apiKey) {
    return {
      ok: false,
      error: { code: 'not_configured', message: '未配置 API Key，请先在设置中填写' },
    };
  }
  const endpoint = `${baseUrl.replace(/\/+$/u, '')}/chat/completions`;
  return {
    ok: true,
    value: {
      baseUrl,
      endpoint,
      model,
      reasoningEffort: normalizeAiReasoningEffort(config.reasoningEffort),
      apiKey,
    },
  };
}

export interface BuildChatRequestBodyInput {
  model: string;
  messages: OpenAiChatMessage[];
  stream: boolean;
  reasoningEffort: AiReasoningEffort;
  tools?: OpenAiToolDefinition[];
  toolChoice?: StreamChatRequest['toolChoice'];
  temperature?: number;
  maxTokens?: number;
}

/** 构造请求体：`reasoningEffort === 'none'` 时严格不出现 `reasoning_effort` 键。 */
export function buildChatRequestBody(input: BuildChatRequestBodyInput): Record<string, unknown> {
  const effort = normalizeAiReasoningEffort(input.reasoningEffort);
  const body: Record<string, unknown> = {
    model: input.model,
    messages: input.messages,
    stream: input.stream,
  };
  if (effort !== 'none') body.reasoning_effort = effort;
  if (input.temperature !== undefined) body.temperature = input.temperature;
  if (input.maxTokens !== undefined) body.max_tokens = input.maxTokens;
  if (input.tools && input.tools.length > 0) {
    body.tools = input.tools;
    body.tool_choice = input.toolChoice ?? 'auto';
  }
  return body;
}

let requestSeq = 0;

function nextRequestId(prefix: string, clock: () => number): string {
  requestSeq += 1;
  return `${prefix}_${Math.trunc(clock()).toString(36)}_${requestSeq.toString(36)}`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function parseJsonOrNull(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

function defaultClock(): number {
  return Date.now();
}

export function createOpenAiClient(deps: OpenAiClientDeps = {}): OpenAiClient {
  const clock = deps.clock ?? deps.now ?? defaultClock;
  const schedule = deps.setTimeout ?? ((fn: () => void, ms: number) => setTimeout(fn, ms));
  const clearSchedule = deps.clearTimeout ?? ((handle: unknown) => clearTimeout(handle as ReturnType<typeof setTimeout>));
  const active = new Map<string, () => void>();
  /** 每个 client 实例只解析一次原生/注入/fetch 传输，避免重复建 NativeEventEmitter 监听。 */
  let cachedTransport: StreamTransport | null | undefined;

  const resolveTransport = (): StreamTransport | null => {
    if (cachedTransport !== undefined) return cachedTransport;
    if (deps.nativeTransport !== undefined) {
      if (deps.nativeTransport) cachedTransport = deps.nativeTransport;
    } else {
      const native = deps.resolveNative ? deps.resolveNative() : resolveNativeAiStreamTransport();
      if (native) cachedTransport = native;
    }
    if (cachedTransport === undefined) {
      const injected = deps.streamTransport ?? deps.transport;
      if (injected) cachedTransport = injected;
    }
    if (cachedTransport === undefined) {
      const fetchImpl =
        deps.fetch ?? (typeof fetch === 'function' ? (fetch as unknown as FetchLike) : undefined);
      cachedTransport = fetchImpl ? createFetchStreamTransport(fetchImpl) : null;
    }
    return cachedTransport ?? null;
  };

  const streamChat = (request: StreamChatRequest): Promise<ChatCompletionResult> => {
    const validated = validateRuntimeConfig(request.config);
    if (!validated.ok) {
      return Promise.resolve({
        ok: false,
        content: '',
        reasoning: '',
        toolCalls: [],
        interrupted: false,
        cancelled: false,
        errorCode: validated.error.code,
        errorMessage: validated.error.message,
        latencyMs: 0,
      });
    }
    const cfg = validated.value;
    // P1-4：成功正文也必须脱敏本轮 Key（错误文案已有独立 scrubSecret）。
    const successSecret = normalizedRedactionSecret(cfg.apiKey);
    const contentRedactor = createStreamingSecretRedactor(successSecret);
    const transport = resolveTransport();
    if (!transport) {
      return Promise.resolve({
        ok: false,
        content: '',
        reasoning: '',
        toolCalls: [],
        interrupted: false,
        cancelled: false,
        errorCode: 'network',
        errorMessage: '当前环境不支持网络请求',
        latencyMs: 0,
      });
    }

    const requestId = request.requestId ?? nextRequestId('ai', clock);
    const timeoutMs =
      typeof request.timeoutMs === 'number' && request.timeoutMs > 0
        ? request.timeoutMs
        : deps.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    const startedAt = clock();
    const body = buildChatRequestBody({
      model: cfg.model,
      messages: request.messages,
      stream: true,
      reasoningEffort: cfg.reasoningEffort,
      ...(request.tools ? { tools: request.tools } : {}),
      ...(request.toolChoice ? { toolChoice: request.toolChoice } : {}),
      ...(request.temperature !== undefined ? { temperature: request.temperature } : {}),
      ...(request.maxTokens !== undefined ? { maxTokens: request.maxTokens } : {}),
    });
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      Accept: 'text/event-stream, application/json',
      Authorization: `Bearer ${cfg.apiKey}`,
    };

    return new Promise<ChatCompletionResult>((resolve) => {
      let settled = false;
      let cancelled = false;
      let timedOut = false;
      let mode: 'unknown' | 'sse' | 'json' = 'unknown';
      let openStatus = 0;
      let rawBody = '';
      let emittedContent = '';
      let emittedReasoning = '';
      let parser: SseParser | null = null;
      let timeoutHandle: unknown = null;
      let externalAbortHandler: (() => void) | null = null;
      const controller =
        typeof AbortController !== 'undefined' ? new AbortController() : null;

      const cleanup = (): void => {
        if (timeoutHandle !== null) {
          clearSchedule(timeoutHandle);
          timeoutHandle = null;
        }
        if (
          externalAbortHandler &&
          request.signal &&
          typeof request.signal.removeEventListener === 'function'
        ) {
          request.signal.removeEventListener('abort', externalAbortHandler);
        }
        externalAbortHandler = null;
        active.delete(requestId);
      };

      const finish = (result: ChatCompletionResult): void => {
        if (settled) return;
        settled = true;
        cleanup();
        const latencyMs = Math.max(0, clock() - startedAt);
        const safe: ChatCompletionResult = { ...result };
        if (typeof safe.errorMessage === 'string') {
          safe.errorMessage = scrubSecret(safe.errorMessage, cfg.apiKey);
        }
        // 成功正文/思考/工具参数同样不得回传完整 Key（含分块回显）。
        safe.content = redactSuccessSecret(safe.content, cfg.apiKey);
        safe.reasoning = redactSuccessSecret(safe.reasoning, cfg.apiKey);
        safe.toolCalls = redactToolCallSecrets(safe.toolCalls, cfg.apiKey);
        resolve({ ...safe, latencyMs: safe.latencyMs ?? latencyMs });
      };

      const finishCancelled = (): void => {
        finish({
          ok: false,
          content: emittedContent,
          reasoning: emittedReasoning,
          toolCalls: [],
          interrupted: true,
          cancelled: true,
          errorCode: 'cancelled',
          errorMessage: '请求已取消',
        });
      };

      const finishTransportError = (err: StreamTransportError): void => {
        const classified = classifyTransportError(err, cfg.apiKey);
        if (classified.code === 'cancelled') {
          finishCancelled();
          return;
        }
        finish({
          ok: false,
          content: emittedContent,
          reasoning: emittedReasoning,
          toolCalls: [],
          interrupted: emittedContent.length > 0 || timedOut,
          cancelled: false,
          errorCode: classified.code,
          errorMessage: classified.message,
        });
      };

      const finishHttpError = (status: number, raw: string): void => {
        const classified = classifyHttpError(status, raw, cfg.apiKey);
        finish({
          ok: false,
          content: '',
          reasoning: '',
          toolCalls: [],
          interrupted: false,
          cancelled: false,
          errorCode: classified.code,
          errorMessage: classified.message,
          status,
        });
      };

      const ensureParser = (): SseParser => {
        if (parser) return parser;
        parser = new SseParser({
          onContent(delta) {
            const safe = contentRedactor.push(delta);
            if (!safe) return;
            emittedContent += safe;
            request.onContentDelta?.(safe);
          },
          onThinking(delta) {
            const safe = redactSuccessSecret(delta, successSecret);
            emittedReasoning += safe;
            request.onThinkingDelta?.(safe);
          },
          onToolCalls(calls) {
            request.onToolCalls?.(redactToolCallSecrets(calls, successSecret));
          },
        });
        return parser;
      };

      const decideMode = (contentType: string): void => {
        const lower = contentType.toLowerCase();
        if (lower.includes('text/event-stream')) mode = 'sse';
        else if (lower.includes('json')) mode = 'json';
        else if (lower.trim().length > 0) mode = 'unknown';
      };

      const handleOpen = (info: StreamTransportMessageInfo): void => {
        if (settled) return;
        openStatus = typeof info.status === 'number' ? info.status : 0;
        decideMode(info.contentType);
        request.onOpen?.(info.status, info.contentType);
      };

      const handleChunk = (chunk: string): void => {
        if (settled || !chunk) return;
        // P2-1：在收到明确的 2xx open 事件前，不喂解析器、不吐正文；状态缺失/0/非 2xx
        // 一律只缓存错误正文，供最终失败分类。
        if (!Number.isInteger(openStatus) || openStatus < 200 || openStatus >= 300) {
          rawBody = appendProviderBody(rawBody, chunk);
          return;
        }
        if (mode === 'unknown') {
          rawBody = appendProviderBody(rawBody, chunk);
          const trimmed = rawBody.trimStart();
          if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
            mode = 'json';
            return;
          }
          if (
            trimmed.startsWith('data:') ||
            trimmed.startsWith(':') ||
            trimmed.startsWith('event:')
          ) {
            mode = 'sse';
            // 未知 Content-Type 且前几块被缓冲在 rawBody：首次判定为 SSE 时整体回放，
            // 避免在 `da` + `ta: ...` 这类半行边界丢掉开头的 `da`。此后不再累积 rawBody。
            ensureParser().feed(rawBody);
            rawBody = '';
            return;
          }
          return;
        }
        if (mode === 'sse') {
          ensureParser().feed(chunk);
          return;
        }
        if (mode === 'json') {
          rawBody = appendProviderBody(rawBody, chunk);
        }
      };

      const handleDone = (info: StreamTransportMessageInfo): void => {
        if (settled) return;
        // 只接受明确的 200..299；缺失、0、NaN、undefined 一律判失败，绝不合成 200。
        const status =
          typeof info.status === 'number' && Number.isInteger(info.status)
            ? info.status
            : Number.isInteger(openStatus)
              ? openStatus
              : 0;
        if (!Number.isInteger(status) || status < 200 || status >= 300) {
          finishHttpError(status, rawBody);
          return;
        }
        if (mode === 'unknown') decideMode(info.contentType);
        if (mode === 'json') {
          const root = parseJsonOrNull(rawBody);
          if (!isRecord(root)) {
            finish({
              ok: false,
              content: '',
              reasoning: '',
              toolCalls: [],
              interrupted: false,
              cancelled: false,
              errorCode: 'invalid_response',
              errorMessage: '服务端返回格式无法解析（非合法 JSON）',
              status,
            });
            return;
          }
          const providerError = providerErrorFromBodyText(rawBody, cfg.apiKey);
          if (providerError) {
            finish({
              ok: false,
              content: '',
              reasoning: '',
              toolCalls: [],
              interrupted: false,
              cancelled: false,
              errorCode: providerError.code,
              errorMessage: providerError.message,
              status,
            });
            return;
          }
          if (!Array.isArray(root.choices) || root.choices.length === 0) {
            finish({
              ok: false,
              content: '',
              reasoning: '',
              toolCalls: [],
              interrupted: false,
              cancelled: false,
              errorCode: 'invalid_response',
              errorMessage: '服务端返回缺少 choices 的有效响应',
              status,
            });
            return;
          }
          const parsed: ParsedCompletion = parseNonStreamingCompletion(root);
          const safeReasoning = redactSuccessSecret(parsed.reasoning, successSecret);
          const safeContent = redactSuccessSecret(parsed.content, successSecret);
          const safeToolCalls = redactToolCallSecrets(parsed.toolCalls, successSecret);
          if (safeReasoning) {
            emittedReasoning = safeReasoning;
            request.onThinkingDelta?.(safeReasoning);
          }
          if (safeContent) {
            emittedContent = safeContent;
            request.onContentDelta?.(safeContent);
          }
          if (safeToolCalls.length > 0) request.onToolCalls?.(safeToolCalls);
          finish({
            ok: true,
            content: safeContent,
            reasoning: safeReasoning,
            toolCalls: safeToolCalls,
            interrupted: false,
            cancelled: false,
            status,
            model: cfg.model,
          });
          return;
        }
        // SSE（或未声明 Content-Type 但内容不是 JSON 的降级路径）。
        if (mode === 'unknown') {
          const trimmed = rawBody.trimStart();
          if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
            // 兜底按 JSON 解析。
            handleDone({ ...info, contentType: 'application/json' });
            return;
          }
          mode = 'sse';
        }
        const hadParser = parser !== null;
        const activeParser = ensureParser();
        if (!hadParser) activeParser.feed(rawBody);
        const parsed = activeParser.finish();
        if (parsed.error) {
          finish({
            ok: false,
            content: '',
            reasoning: '',
            toolCalls: [],
            interrupted: false,
            cancelled: false,
            errorCode: 'invalid_response',
            errorMessage: `模型服务返回错误：${shortText(scrubSecret(parsed.error, cfg.apiKey), 200)}`,
            status,
          });
          return;
        }
        // 冲刷滑动窗口尾部的残余正文，确保跨块拆开的 Key 也已被替换。
        const tail = contentRedactor.flush();
        if (tail) {
          emittedContent += tail;
          request.onContentDelta?.(tail);
        }
        finish({
          ok: true,
          content: emittedContent,
          reasoning: emittedReasoning,
          toolCalls: redactToolCallSecrets(parsed.toolCalls, successSecret),
          interrupted: false,
          cancelled: false,
          status,
          model: cfg.model,
        });
      };

      const cancel = (): void => {
        if (settled) return;
        cancelled = true;
        try {
          controller?.abort();
        } catch {
          // ignore
        }
        try {
          transport.cancel?.(requestId);
        } catch {
          // ignore
        }
        finishCancelled();
      };
      active.set(requestId, cancel);

      if (request.signal) {
        if (request.signal.aborted) {
          cancel();
          return;
        }
        externalAbortHandler = cancel;
        if (typeof request.signal.addEventListener === 'function') {
          request.signal.addEventListener('abort', externalAbortHandler, { once: true });
        }
      }

      timeoutHandle = schedule(() => {
        if (settled) return;
        timedOut = true;
        try {
          controller?.abort();
        } catch {
          // ignore
        }
        try {
          transport.cancel?.(requestId);
        } catch {
          // ignore
        }
        finish({
          ok: false,
          content: emittedContent,
          reasoning: emittedReasoning,
          toolCalls: [],
          interrupted: true,
          cancelled: false,
          errorCode: 'network',
          errorMessage: `请求超时（超过 ${Math.max(1, Math.round(timeoutMs / 1000))} 秒），请检查网络后重试`,
        });
      }, timeoutMs);
      if (settled) {
        if (timeoutHandle !== null) {
          clearSchedule(timeoutHandle);
          timeoutHandle = null;
        }
        return;
      }

      try {
        const maybePromise = transport.start(
          {
            requestId,
            url: cfg.endpoint,
            method: 'POST',
            headers,
            body: JSON.stringify(body),
            timeoutMs,
            signal: controller ? controller.signal : ({} as AbortSignal),
          },
          {
            onOpen: handleOpen,
            onChunk: handleChunk,
            onDone: handleDone,
            onError(err) {
              if (settled || timedOut) return;
              if (cancelled || err.cancelled) {
                finishCancelled();
                return;
              }
              if (typeof err.status === 'number' && (err.status < 200 || err.status >= 300)) {
                finishHttpError(err.status, rawBody || err.message || '');
                return;
              }
              finishTransportError(err);
            },
          },
        );
        if (maybePromise && typeof (maybePromise as Promise<void>).catch === 'function') {
          (maybePromise as Promise<void>).catch((error: unknown) => {
            const err = error as { code?: string; message?: string } | null;
            finishTransportError({ code: err?.code ?? 'NETWORK_ERROR', message: err?.message });
          });
        }
      } catch (error) {
        const err = error as { code?: string; message?: string } | null;
        finishTransportError({ code: err?.code ?? 'NETWORK_ERROR', message: err?.message });
      }
    });
  };

  const testConnection = async (request: TestConnectionRequest): Promise<AiTestResult> => {
    const validated = validateRuntimeConfig(request.config);
    if (!validated.ok) {
      return { ok: false, errorCode: validated.error.code, message: validated.error.message };
    }
    const cfg = validated.value;
    const timeoutMs =
      typeof request.timeoutMs === 'number' && request.timeoutMs > 0
        ? request.timeoutMs
        : deps.testTimeoutMs ?? DEFAULT_TEST_TIMEOUT_MS;
    const startedAt = clock();
    const body = buildChatRequestBody({
      model: cfg.model,
      messages: [{ role: 'user', content: 'ping' }],
      stream: false,
      reasoningEffort: cfg.reasoningEffort,
      maxTokens: 1,
    });
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      Accept: 'application/json',
      Authorization: `Bearer ${cfg.apiKey}`,
    };
    const transport = resolveTransport();
    if (!transport) {
      return { ok: false, errorCode: 'network', message: '当前环境不支持网络请求' };
    }
    const requestId = nextRequestId('probe', clock);
    const controller =
      typeof AbortController !== 'undefined' ? new AbortController() : null;
    return new Promise<AiTestResult>((resolve) => {
      let settled = false;
      let timedOut = false;
      let status = 0;
      let contentType = '';
      let rawBody = '';
      let timer: unknown = null;

      const finish = (result: AiTestResult): void => {
        if (settled) return;
        settled = true;
        if (timer !== null) {
          clearSchedule(timer);
          timer = null;
        }
        resolve(scrubTestResult(result, cfg.apiKey));
      };

      const finishTimeout = (): void => {
        const latencyMs = Math.max(0, clock() - startedAt);
        try {
          controller?.abort();
        } catch {
          // ignore
        }
        try {
          transport.cancel?.(requestId);
        } catch {
          // ignore
        }
        finish({
          ok: false,
          latencyMs,
          errorCode: 'network',
          message: `连接超时（超过 ${Math.max(1, Math.round(timeoutMs / 1000))} 秒），请检查网络后重试`,
        });
      };

      const finishHttp = (): void => {
        const classified = classifyHttpError(status, rawBody, cfg.apiKey);
        finish({
          ok: false,
          latencyMs: Math.max(0, clock() - startedAt),
          errorCode: classified.code,
          message: classified.message,
        });
      };

      timer = schedule(() => {
        if (settled) return;
        timedOut = true;
        finishTimeout();
      }, timeoutMs);
      const maybeUnref = timer as { unref?: () => void } | null;
      if (maybeUnref && typeof maybeUnref.unref === 'function') maybeUnref.unref();

      try {
        const maybePromise = transport.start(
          {
            requestId,
            url: cfg.endpoint,
            method: 'POST',
            headers,
            body: JSON.stringify(body),
            timeoutMs,
            signal: controller ? controller.signal : ({} as AbortSignal),
          },
          {
            onOpen(info) {
              if (settled) return;
              status = typeof info.status === 'number' ? info.status : 0;
              contentType = info.contentType ?? '';
            },
            onChunk(chunk) {
              if (settled || !chunk) return;
              // 成功响应只需要最小结构校验；错误响应保留有限正文供分类，避免泄漏/膨胀。
              rawBody = appendProviderBody(rawBody, chunk);
            },
            onDone(info) {
              if (settled) return;
              // P2-1：探活同样只接受明确的 200..299，缺失/0/NaN 一律失败。
              status =
                typeof info.status === 'number' && Number.isInteger(info.status)
                  ? info.status
                  : Number.isInteger(status)
                    ? status
                    : 0;
              if (!Number.isInteger(status) || status < 200 || status >= 300) {
                finishHttp();
                return;
              }
              const providerError = providerErrorFromBodyText(rawBody, cfg.apiKey);
              if (providerError) {
                finish({
                  ok: false,
                  latencyMs: Math.max(0, clock() - startedAt),
                  errorCode: providerError.code,
                  message: providerError.message,
                });
                return;
              }
              const parsed = parseJsonOrNull(rawBody);
              if (!isRecord(parsed)) {
                finish({
                  ok: false,
                  latencyMs: Math.max(0, clock() - startedAt),
                  errorCode: 'invalid_response',
                  message: '服务端返回格式无法解析（非合法 JSON）',
                });
                return;
              }
              const hasCompletionShape =
                typeof parsed.model === 'string' ||
                Array.isArray(parsed.choices) ||
                typeof parsed.id === 'string' ||
                typeof parsed.object === 'string';
              if (!hasCompletionShape) {
                finish({
                  ok: false,
                  latencyMs: Math.max(0, clock() - startedAt),
                  errorCode: 'invalid_response',
                  message: '服务端返回缺少必要字段的有效响应',
                });
                return;
              }
              // 探活成功只返回本地请求的规范化模型名，不信任服务端回显（防回显 Key/任意文本）。
              finish({ ok: true, latencyMs: Math.max(0, clock() - startedAt), model: cfg.model });
            },
            onError(error) {
              if (settled || timedOut) return;
              if (typeof error.status === 'number' && (error.status < 200 || error.status >= 300)) {
                status = error.status;
                if (!rawBody && error.message) rawBody = error.message;
                finishHttp();
                return;
              }
              if (error.cancelled) {
                finish({
                  ok: false,
                  latencyMs: Math.max(0, clock() - startedAt),
                  errorCode: 'cancelled',
                  message: '请求已取消',
                });
                return;
              }
              const message = scrubSecret(error.message ?? '', cfg.apiKey);
              const classified = classifyTransportError(
                { code: error.code ?? 'NETWORK_ERROR', message },
                cfg.apiKey,
              );
              finish({
                ok: false,
                latencyMs: Math.max(0, clock() - startedAt),
                errorCode: classified.code,
                message: classified.message,
              });
            },
          },
        );
        if (maybePromise && typeof (maybePromise as Promise<void>).catch === 'function') {
          (maybePromise as Promise<void>).catch((error: unknown) => {
            const err = error as { code?: string; message?: string } | null;
            const message = scrubSecret(err?.message ?? '网络连接失败', cfg.apiKey);
            const classified = classifyTransportError(
              { code: err?.code ?? 'NETWORK_ERROR', message },
              cfg.apiKey,
            );
            finish({
              ok: false,
              latencyMs: Math.max(0, clock() - startedAt),
              errorCode: classified.code,
              message: classified.message,
            });
          });
        }
      } catch (error) {
        const err = error as { code?: string; message?: string } | null;
        const message = scrubSecret(err?.message ?? String(error), cfg.apiKey);
        const classified = classifyTransportError(
          { code: err?.code ?? 'NETWORK_ERROR', message },
          cfg.apiKey,
        );
        finish({
          ok: false,
          latencyMs: Math.max(0, clock() - startedAt),
          errorCode: classified.code,
          message: classified.message,
        });
      }
    });
  };
  return {
    streamChat,
    testConnection,
    cancel(requestId?: string) {
      if (requestId) {
        active.get(requestId)?.();
        return;
      }
      for (const entry of [...active.values()]) entry();
    },
  };
}

/** 命名别名（兼容不同大小写导入）。 */
export const createOpenAIClient = createOpenAiClient;
