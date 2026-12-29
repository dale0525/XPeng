/**
 * OpenAI 兼容 Chat Completions 的 SSE / 非流式响应解析器（纯 TS，零 RN 依赖）。
 *
 * 设计目标（Issue #36）：
 * - 完整处理 `data: {...}`、`data: [DONE]`、`\r\n` / `\n`、注释行、跨 TCP chunk 半行；
 * - 逐块回调可见正文 `delta.content`；
 * - 累积 `delta.tool_calls[index]` 的 id / type / function.name / function.arguments 分片，
 *   结束后按 index 有序输出完整工具调用；
 * - 思考草稿隔离：`delta.reasoning_content` 只走 `onThinking`，不进入可见正文；
 *   `（含跨块拆分、未闭合草稿与普通 `<` 文本）严格过滤，
 *   绝不把草稿吐给正文，也不吞掉非 think 的合法字符；
 * - 非 SSE 普通 JSON 响应走同一套隔离逻辑。
 */

export interface ToolCall {
  id: string;
  type: 'function';
  function: {
    name: string;
    arguments: string;
  };
}

export interface ParsedCompletion {
  content: string;
  reasoning: string;
  toolCalls: ToolCall[];
  finishReason?: string;
  /** 服务端在 200 SSE/JSON 中返回了 error 对象时的错误消息（供上层失败分类）。 */
  error?: string;
}

export interface SseParserCallbacks {
  onContent?(delta: string): void;
  onThinking?(delta: string): void;
  onToolCalls?(toolCalls: ToolCall[]): void;
  onFinishReason?(reason: string): void;
}

const OPEN_THINK = '<think>';
const CLOSE_THINK = '</think>';

function longestTagPrefixSuffix(text: string, tag: string): number {
  const lowerText = text.toLowerCase();
  const lowerTag = tag.toLowerCase();
  const max = Math.min(lowerTag.length - 1, lowerText.length);
  for (let len = max; len >= 1; len -= 1) {
    if (lowerText.endsWith(lowerTag.slice(0, len))) return len;
  }
  return 0;
}

/**
 * 流式 `think` 标签隔离器。
 *
 * 可见态：把 `<think>` 之前的内容当正文吐出；遇到可能跨块的标签前缀（如末尾 `<` / `<thi`）
 * 先留在内部缓冲，等下一块拼完再判断。若最终不是完整标签，finish 时原样冲回正文，
 * 因此普通文本里的 `<`（例如 `a < b`、`x <this`）不会被吞掉。
 *
 * 思考态：`</think>` 之前的内容全部归入 thinking；未闭合到流结束的草稿直接丢弃，
 * 绝不回吐为正文。
 */
class ThinkFilter {
  private buffer = '';
  /** 思考嵌套深度：`<THINK>` 可大小写混用，嵌套时按层数配对，避免内层闭合提前跳回正文。 */
  private thinkDepth = 0;

  feed(chunk: string): { visible: string; thinking: string } {
    if (!chunk) return { visible: '', thinking: '' };
    this.buffer += chunk;
    let visible = '';
    let thinking = '';
    while (this.buffer.length > 0) {
      const lower = this.buffer.toLowerCase();
      const openIdx = lower.indexOf(OPEN_THINK);
      const closeIdx = lower.indexOf(CLOSE_THINK);
      let idx = -1;
      let isOpen = false;
      if (this.thinkDepth === 0) {
        // 正文态只认开启标签；孤立 `</think>` 当作普通文本保留。
        idx = openIdx;
        isOpen = true;
      } else if (openIdx >= 0 && (closeIdx < 0 || openIdx < closeIdx)) {
        idx = openIdx;
        isOpen = true;
      } else if (closeIdx >= 0) {
        idx = closeIdx;
        isOpen = false;
      }
      if (idx >= 0) {
        const tagLength = isOpen ? OPEN_THINK.length : CLOSE_THINK.length;
        const before = this.buffer.slice(0, idx);
        if (this.thinkDepth > 0) thinking += before;
        else visible += before;
        this.buffer = this.buffer.slice(idx + tagLength);
        if (isOpen) this.thinkDepth += 1;
        else this.thinkDepth = Math.max(0, this.thinkDepth - 1);
        continue;
      }
      const hold = Math.max(
        longestTagPrefixSuffix(this.buffer, OPEN_THINK),
        this.thinkDepth > 0 ? longestTagPrefixSuffix(this.buffer, CLOSE_THINK) : 0,
      );
      const emit = this.buffer.slice(0, this.buffer.length - hold);
      if (emit) {
        if (this.thinkDepth > 0) thinking += emit;
        else visible += emit;
      }
      this.buffer = this.buffer.slice(this.buffer.length - hold);
      break;
    }
    return { visible, thinking };
  }

  finish(): { visible: string; thinking: string } {
    if (!this.buffer) return { visible: '', thinking: '' };
    const residue = this.buffer;
    this.buffer = '';
    if (this.thinkDepth > 0) return { visible: '', thinking: residue };
    return { visible: residue, thinking: '' };
  }
}

function appendFragment(current: string, next: string): string {
  if (!next) return current;
  if (!current) return next;
  // 个别兼容端点会在后续分片重复发送完整 id/name，避免无脑拼成重复串。
  if (next === current) return current;
  return current + next;
}

function isCompleteJson(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed) return false;
  if (!(trimmed.startsWith('{') || trimmed.startsWith('['))) return false;
  try {
    JSON.parse(trimmed);
    return true;
  } catch {
    return false;
  }
}

function contentToString(value: unknown): string {
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) {
    let out = '';
    for (const item of value) {
      if (typeof item === 'string') out += item;
      else if (item && typeof item === 'object') {
        const text = (item as Record<string, unknown>).text;
        if (typeof text === 'string') out += text;
      }
    }
    return out;
  }
  return '';
}

interface AccToolCall {
  id: string;
  type: string;
  function: { name: string; arguments: string };
}

function normalizeToolCall(entry: AccToolCall): ToolCall {
  return {
    id: entry.id,
    type: (entry.type || 'function') as 'function',
    function: {
      name: entry.function.name,
      arguments: entry.function.arguments,
    },
  };
}

export class SseParser {
  private readonly callbacks: SseParserCallbacks;
  private lineBuffer = '';
  private eventData: string[] = [];
  private done = false;
  private readonly filter = new ThinkFilter();
  private visible = '';
  private reasoning = '';
  private finishReason: string | undefined;
  private providerError: string | undefined;
  private readonly toolCalls = new Map<number, AccToolCall>();

  constructor(callbacks: SseParserCallbacks = {}) {
    this.callbacks = callbacks;
  }

  /** 喂入任意切分的文本块（可半行、半标签、多个事件）。 */
  feed(chunk: string): void {
    if (typeof chunk !== 'string' || chunk.length === 0) return;
    this.lineBuffer += chunk;
    let nl = this.lineBuffer.indexOf('\n');
    while (nl >= 0) {
      let line = this.lineBuffer.slice(0, nl);
      this.lineBuffer = this.lineBuffer.slice(nl + 1);
      if (line.endsWith('\r')) line = line.slice(0, -1);
      this.processLine(line);
      nl = this.lineBuffer.indexOf('\n');
    }
  }

  /** 冲刷残余行/事件/标签缓冲，返回完整解析结果。 */
  finish(): ParsedCompletion {
    if (this.lineBuffer.length > 0) {
      let line = this.lineBuffer;
      this.lineBuffer = '';
      if (line.endsWith('\r')) line = line.slice(0, -1);
      this.processLine(line);
    }
    this.dispatchEvent();
    this.flushFilter();
    const calls = this.collectToolCalls();
    if (calls.length > 0) this.callbacks.onToolCalls?.(calls.map((call) => ({ ...call, function: { ...call.function } })));
    return {
      content: this.visible,
      reasoning: this.reasoning,
      toolCalls: calls,
      ...(this.finishReason !== undefined ? { finishReason: this.finishReason } : {}),
      ...(this.providerError ? { error: this.providerError } : {}),
    };
  }

  private processLine(line: string): void {
    if (line === '') {
      this.dispatchEvent();
      return;
    }
    if (line.startsWith(':')) return; // SSE 注释行
    if (line.startsWith('data:')) {
      let data = line.slice(5);
      if (data.startsWith(' ')) data = data.slice(1);
      // 容忍服务器漏掉空行分隔：上一条已是完整 JSON / [DONE] 时先派发。
      if (this.eventData.length > 0) {
        const pending = this.eventData.join('\n').trim();
        if (pending === '[DONE]' || isCompleteJson(pending)) this.dispatchEvent();
      }
      this.eventData.push(data);
      return;
    }
    // event/id/retry 等字段与解析无关；空 data 批次由空行处理。
  }

  private dispatchEvent(): void {
    if (this.eventData.length === 0) return;
    const raw = this.eventData.join('\n').trim();
    this.eventData = [];
    if (!raw) return;
    if (raw === '[DONE]') {
      this.done = true;
      return;
    }
    if (this.done) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return;
    }
    if (Array.isArray(parsed)) {
      for (const item of parsed) this.consumePayload(item);
      return;
    }
    this.consumePayload(parsed);
  }

  private consumePayload(payload: unknown): void {
    if (!payload || typeof payload !== 'object') return;
    const root = payload as Record<string, unknown>;
    if (root.error !== undefined && root.error !== null && root.error !== false && root.error !== '') {
      if (!this.providerError) {
        const err = root.error;
        if (typeof err === 'string') this.providerError = err.trim();
        else if (err && typeof err === 'object') {
          const message = (err as Record<string, unknown>).message;
          if (typeof message === 'string' && message.trim()) this.providerError = message.trim();
        }
        if (!this.providerError) {
          try {
            this.providerError = JSON.stringify(err);
          } catch {
            this.providerError = '服务端返回错误';
          }
        }
      }
      return;
    }
    const choices = root.choices;
    if (!Array.isArray(choices) || choices.length === 0) return;
    const choice = choices[0];
    if (!choice || typeof choice !== 'object') return;
    const rec = choice as Record<string, unknown>;
    if (typeof rec.finish_reason === 'string' && rec.finish_reason) {
      this.finishReason = rec.finish_reason;
      this.callbacks.onFinishReason?.(rec.finish_reason);
    }
    const delta =
      rec.delta && typeof rec.delta === 'object'
        ? (rec.delta as Record<string, unknown>)
        : rec.message && typeof rec.message === 'object'
          ? (rec.message as Record<string, unknown>)
          : null;
    if (!delta) return;

    const reasoningDelta = delta.reasoning_content;
    if (typeof reasoningDelta === 'string' && reasoningDelta.length > 0) {
      this.reasoning += reasoningDelta;
      this.callbacks.onThinking?.(reasoningDelta);
    }

    const contentDelta = contentToString(delta.content);
    if (contentDelta.length > 0) this.consumeContent(contentDelta);

    const toolDelta = delta.tool_calls;
    if (Array.isArray(toolDelta)) {
      for (let i = 0; i < toolDelta.length; i += 1) {
        const part = toolDelta[i];
        if (!part || typeof part !== 'object') continue;
        const item = part as Record<string, unknown>;
        const rawIndex = item.index;
        const index = typeof rawIndex === 'number' && Number.isInteger(rawIndex) && rawIndex >= 0 ? rawIndex : i;
        let acc = this.toolCalls.get(index);
        if (!acc) {
          acc = { id: '', type: '', function: { name: '', arguments: '' } };
          this.toolCalls.set(index, acc);
        }
        if (typeof item.id === 'string') acc.id = appendFragment(acc.id, item.id);
        if (typeof item.type === 'string') acc.type = appendFragment(acc.type, item.type);
        const fn = item.function;
        if (fn && typeof fn === 'object') {
          const fnRec = fn as Record<string, unknown>;
          if (typeof fnRec.name === 'string') {
            acc.function.name = appendFragment(acc.function.name, fnRec.name);
          }
          if (typeof fnRec.arguments === 'string') {
            acc.function.arguments += fnRec.arguments;
          }
        }
      }
    }
  }

  private consumeContent(raw: string): void {
    const out = this.filter.feed(raw);
    this.emitFilterOut(out);
  }

  private emitFilterOut(out: { visible: string; thinking: string }): void {
    if (out.thinking) {
      this.reasoning += out.thinking;
      this.callbacks.onThinking?.(out.thinking);
    }
    if (out.visible) {
      this.visible += out.visible;
      this.callbacks.onContent?.(out.visible);
    }
  }

  private flushFilter(): void {
    this.emitFilterOut(this.filter.finish());
  }

  private collectToolCalls(): ToolCall[] {
    return [...this.toolCalls.entries()]
      .sort((a, b) => a[0] - b[0])
      .map(([, call]) => normalizeToolCall(call));
  }
}

/**
 * 解析非 SSE 的普通 JSON 响应（`stream:false` 或服务端忽略 stream）。
 * 同样剥离 `message.reasoning_content` 与正文里的 `<think>...</think>`。
 */
export function parseNonStreamingCompletion(input: string | unknown): ParsedCompletion {
  let root: unknown = input;
  if (typeof input === 'string') {
    root = JSON.parse(input);
  }
  if (!root || typeof root !== 'object') {
    return { content: '', reasoning: '', toolCalls: [] };
  }
  const rec = root as Record<string, unknown>;
  const choices = rec.choices;
  if (!Array.isArray(choices) || choices.length === 0) {
    return { content: '', reasoning: '', toolCalls: [] };
  }
  const choice = choices[0];
  if (!choice || typeof choice !== 'object') {
    return { content: '', reasoning: '', toolCalls: [] };
  }
  const choiceRec = choice as Record<string, unknown>;
  const message =
    choiceRec.message && typeof choiceRec.message === 'object'
      ? (choiceRec.message as Record<string, unknown>)
      : {};
  let reasoning = typeof message.reasoning_content === 'string' ? message.reasoning_content : '';
  const rawContent = contentToString(message.content);
  let content = '';
  if (rawContent) {
    const filter = new ThinkFilter();
    const fed = filter.feed(rawContent);
    const flushed = filter.finish();
    content = fed.visible + flushed.visible;
    reasoning += fed.thinking + flushed.thinking;
  }
  const toolCalls: ToolCall[] = [];
  if (Array.isArray(message.tool_calls)) {
    for (let i = 0; i < message.tool_calls.length; i += 1) {
      const raw = message.tool_calls[i];
      if (!raw || typeof raw !== 'object') continue;
      const tc = raw as Record<string, unknown>;
      const fn = tc.function && typeof tc.function === 'object' ? (tc.function as Record<string, unknown>) : {};
      let args = '';
      if (typeof fn.arguments === 'string') args = fn.arguments;
      else if (fn.arguments !== undefined) {
        try {
          args = JSON.stringify(fn.arguments);
        } catch {
          args = String(fn.arguments);
        }
      }
      toolCalls.push({
        id: typeof tc.id === 'string' ? tc.id : '',
        type: 'function',
        function: {
          name: typeof fn.name === 'string' ? fn.name : '',
          arguments: args,
        },
      });
    }
  }
  const finishReason = typeof choiceRec.finish_reason === 'string' ? choiceRec.finish_reason : undefined;
  return {
    content,
    reasoning,
    toolCalls,
    ...(finishReason !== undefined ? { finishReason } : {}),
  };
}
