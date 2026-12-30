/**
 * 零依赖 Markdown 解析器（助手消息渲染用）。
 *
 * 设计目标：
 * - 纯函数、可被 `node --test` 直接单测，不依赖 React Native；
 * - 只做聊天场景需要的 GFM 子集：标题 / 段落换行 / 加粗斜体删除线 / 行内代码 /
 *   围栏代码块 / 引用 / 分隔线 / 多级列表 / 表格 / 安全链接；
 * - 面向流式输出：任何未闭合语法都退化为字面文本，绝不抛错；
 * - 线性扫描 + 有限嵌套，不使用可回溯正则，避免 ReDoS 与栈溢出。
 */

export type InlineNode =
  | { type: 'text'; text: string }
  | { type: 'code'; text: string }
  | { type: 'bold'; children: InlineNode[] }
  | { type: 'italic'; children: InlineNode[] }
  | { type: 'strike'; children: InlineNode[] }
  | { type: 'link'; href: string; children: InlineNode[] }
  | { type: 'break'; hard: boolean };

export type TableAlign = 'left' | 'center' | 'right' | null;

export type ListItem = { blocks: Block[] };

export type Block =
  | { type: 'paragraph'; inlines: InlineNode[] }
  | { type: 'heading'; level: number; inlines: InlineNode[] }
  | { type: 'code'; language: string | null; text: string }
  | { type: 'blockquote'; blocks: Block[] }
  | { type: 'list'; ordered: boolean; start: number; items: ListItem[] }
  | { type: 'table'; align: TableAlign[]; header: InlineNode[][]; rows: InlineNode[][][] }
  | { type: 'hr' };

const MAX_BLOCK_DEPTH = 24;
const MAX_INLINE_FRAMES = 128;
const MAX_URL_LENGTH = 2048;
export const MAX_TABLE_COLS = 20;
export const MAX_TABLE_ROWS = 100;
export const MAX_TABLE_CELLS = 1000;
export const TABLE_COLUMN_MIN_WIDTH = 76;
export const TABLE_COLUMN_MAX_WIDTH = 240;

function isAsciiAlphaNum(c: string): boolean {
  return (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9');
}

function isUnicodeHostChar(ch: string): boolean {
  const cp = ch.codePointAt(0) ?? 0;
  if (cp < 0x80) return false;
  return (
    (cp >= 0x00c0 && cp <= 0x02ff) ||
    (cp >= 0x0300 && cp <= 0x036f) ||
    (cp >= 0x0370 && cp <= 0x1fff) ||
    (cp >= 0x2c00 && cp <= 0x2fef) ||
    (cp >= 0x3040 && cp <= 0x30ff) ||
    (cp >= 0x3400 && cp <= 0x4dbf) ||
    (cp >= 0x4e00 && cp <= 0x9fff) ||
    (cp >= 0xa000 && cp <= 0xd7af) ||
    (cp >= 0xf900 && cp <= 0xfaff) ||
    (cp >= 0xff66 && cp <= 0xffdc)
  );
}

function isValidHostname(host: string): boolean {
  if (!host || host.length > 253) return false;
  let normalized = host;
  if (normalized.endsWith('.')) normalized = normalized.slice(0, -1);
  if (!normalized || normalized.startsWith('.') || normalized.includes('..')) return false;
  const labels = normalized.split('.');
  let hasValidLabel = false;
  for (const label of labels) {
    if (!label || label.length > 63) return false;
    if (label.startsWith('-') || label.endsWith('-')) return false;
    for (const ch of label) {
      if ((ch.codePointAt(0) ?? 0) <= 0x7f) {
        if (!isAsciiAlphaNum(ch) && ch !== '-') return false;
        if (isAsciiAlphaNum(ch)) hasValidLabel = true;
      } else {
        if (!isUnicodeHostChar(ch)) return false;
        hasValidLabel = true;
      }
    }
  }
  return hasValidLabel;
}

function isValidIpv4(part: string): boolean {
  const octets = part.split('.');
  if (octets.length !== 4) return false;
  for (const octet of octets) {
    if (!octet || octet.length > 3) return false;
    if (octet.length > 1 && octet[0] === '0') return false;
    let value = 0;
    for (let i = 0; i < octet.length; i += 1) {
      const c = octet[i]!;
      if (c < '0' || c > '9') return false;
      value = value * 10 + (c.charCodeAt(0) - 48);
    }
    if (value > 255) return false;
  }
  return true;
}

function isValidIpv6Literal(inner: string): boolean {
  if (!inner || !inner.includes(':') || inner.includes('%')) return false;
  const compressionParts = inner.split('::');
  if (compressionParts.length > 2) return false;
  const hasCompression = compressionParts.length === 2;
  const parseSide = (side: string, allowIpv4: boolean): number | null => {
    if (side === '') return 0;
    const groups = side.split(':');
    let count = 0;
    for (let i = 0; i < groups.length; i += 1) {
      const group = groups[i]!;
      if (!group) return null;
      if (group.includes('.')) {
        if (!allowIpv4 || i !== groups.length - 1 || !isValidIpv4(group)) return null;
        count += 2;
        continue;
      }
      if (group.length > 4) return null;
      for (let j = 0; j < group.length; j += 1) {
        const c = group[j]!;
        const isHex =
          (c >= '0' && c <= '9') || (c >= 'a' && c <= 'f') || (c >= 'A' && c <= 'F');
        if (!isHex) return null;
      }
      count += 1;
    }
    return count;
  };
  const leftCount = parseSide(compressionParts[0]!, !hasCompression);
  if (leftCount === null) return false;
  if (!hasCompression) return leftCount === 8;
  const rightCount = parseSide(compressionParts[1]!, true);
  if (rightCount === null) return false;
  return leftCount + rightCount < 8;
}

function isValidPort(port: string): boolean {
  if (!port || port.length > 5) return false;
  let value = 0;
  for (let i = 0; i < port.length; i += 1) {
    const c = port[i]!;
    if (c < '0' || c > '9') return false;
    value = value * 10 + (c.charCodeAt(0) - 48);
  }
  return value > 0 && value <= 65535;
}

function isValidHttpAuthority(authority: string): boolean {
  if (!authority) return false;
  let hostPort = authority;
  const at = authority.lastIndexOf('@');
  if (at >= 0) {
    if (at === 0) return false;
    hostPort = authority.slice(at + 1);
  }
  if (!hostPort) return false;
  if (hostPort.startsWith('[')) {
    const close = hostPort.indexOf(']');
    if (close <= 1) return false;
    const inner = hostPort.slice(1, close);
    if (!isValidIpv6Literal(inner)) return false;
    const after = hostPort.slice(close + 1);
    if (!after) return true;
    if (!after.startsWith(':')) return false;
    return isValidPort(after.slice(1));
  }
  const colon = hostPort.indexOf(':');
  let host = hostPort;
  if (colon >= 0) {
    if (hostPort.indexOf(':', colon + 1) >= 0) return false;
    host = hostPort.slice(0, colon);
    if (!isValidPort(hostPort.slice(colon + 1))) return false;
  }
  if (/^\d+\.\d+\.\d+\.\d+$/.test(host)) return isValidIpv4(host);
  return isValidHostname(host);
}

/**
 * 仅允许 http(s) 与 mailto 链接。
 * 显式拒绝 javascript:/data:/file:/vbscript: 等协议、控制字符、空白与超长 URL；
 * http(s) 还必须带有非空且合法的主机名。
 */
export function isSafeLinkUrl(raw: string): boolean {
  if (typeof raw !== 'string') return false;
  const url = raw.trim();
  if (!url || url.length > MAX_URL_LENGTH) return false;
  if (/[\u0000-\u001f\u007f\s]/.test(url)) return false;
  if (/^https?:\/\//i.test(url)) {
    const rest = url.slice(url.indexOf('://') + 3);
    let authorityEnd = rest.length;
    for (let i = 0; i < rest.length; i += 1) {
      const c = rest[i]!;
      if (c === '/' || c === '?' || c === '#') {
        authorityEnd = i;
        break;
      }
    }
    return isValidHttpAuthority(rest.slice(0, authorityEnd));
  }
  if (/^mailto:/i.test(url)) {
    const rest = url.slice(url.indexOf(':') + 1);
    if (!rest || rest.startsWith('/') || rest.startsWith('#')) return false;
    if (rest.startsWith('?')) return rest.length > 1;
    return true;
  }
  return false;
}

function appendText(nodes: InlineNode[], text: string): void {
  if (!text) return;
  const last = nodes[nodes.length - 1];
  if (last && last.type === 'text') {
    last.text += text;
    return;
  }
  nodes.push({ type: 'text', text });
}

function appendNode(nodes: InlineNode[], node: InlineNode): void {
  if (node.type === 'text') {
    appendText(nodes, node.text);
    return;
  }
  nodes.push(node);
}

function trimTrailingSpaces(nodes: InlineNode[], count: number): void {
  let remaining = count;
  while (remaining > 0 && nodes.length > 0) {
    const last = nodes[nodes.length - 1];
    if (!last || last.type !== 'text') break;
    let removed = 0;
    while (removed < remaining && last.text.endsWith(' ')) {
      last.text = last.text.slice(0, -1);
      removed += 1;
    }
    remaining -= removed;
    if (last.text.length === 0) nodes.pop();
    if (removed === 0) break;
  }
}

type BacktickRuns = {
  runs: Array<{ start: number; len: number }>;
  runByStart: Map<number, number>;
  nextSame: number[];
};

function indexBackticks(text: string): BacktickRuns {
  const runs: Array<{ start: number; len: number }> = [];
  for (let i = 0; i < text.length; ) {
    if (text[i] === '`') {
      let j = i;
      while (j < text.length && text[j] === '`') j += 1;
      runs.push({ start: i, len: j - i });
      i = j;
    } else {
      i += 1;
    }
  }
  const nextSame = new Array<number>(runs.length).fill(-1);
  const lastByLen = new Map<number, number>();
  for (let k = runs.length - 1; k >= 0; k -= 1) {
    const run = runs[k]!;
    const next = lastByLen.get(run.len);
    if (next !== undefined) nextSame[k] = next;
    lastByLen.set(run.len, k);
  }
  const runByStart = new Map<number, number>();
  for (let k = 0; k < runs.length; k += 1) runByStart.set(runs[k]!.start, k);
  return { runs, runByStart, nextSame };
}

/** 单次线性扫描建立括号配对表，避免链接解析在流式残缺输入上反复扫到末尾。 */
function matchParens(text: string): Int32Array {
  const match = new Int32Array(text.length);
  match.fill(-1);
  const stack: number[] = [];
  for (let i = 0; i < text.length; i += 1) {
    const c = text[i];
    if (c === '(') {
      stack.push(i);
    } else if (c === ')' && stack.length > 0) {
      const open = stack.pop()!;
      match[open] = i;
    }
  }
  return match;
}

const URL_MASK_HARD_STOP = '，。；：！？、（）【】《》“”‘’…—*~`]>"\'<|';

function isUrlWhitespace(c: string): boolean {
  return c === ' ' || c === '\t' || c === '\n' || c === '\r' || c === '\f' || c === '\v';
}

/**
 * 标记裸 URL / mailto 所在区间，避免其中的下划线/星号被误当作强调语法。
 * 内部括号与双下划线保留；遇中文句读/强调闭合符/未配对右括号停止，并剥离尾部强调下划线。
 */
function buildUrlMask(text: string): Uint8Array {
  const mask = new Uint8Array(text.length);
  const scheme = /(?:https?:\/\/|mailto:)/gi;
  let match: RegExpExecArray | null;
  while ((match = scheme.exec(text)) !== null) {
    const start = match.index;
    const prev = start > 0 ? text[start - 1]! : '';
    if (prev && /[A-Za-z0-9]/.test(prev)) continue;
    let end = scheme.lastIndex;
    let depth = 0;
    while (end < text.length) {
      const c = text[end]!;
      if (isUrlWhitespace(c) || URL_MASK_HARD_STOP.includes(c)) break;
      if (c === '(') {
        depth += 1;
      } else if (c === ')') {
        if (depth === 0) break;
        depth -= 1;
      }
      end += 1;
    }
    while (end > start && text[end - 1] === '_') end -= 1;
    for (let k = start; k < end; k += 1) mask[k] = 1;
    scheme.lastIndex = end;
  }
  return mask;
}

function isValidLinkTitle(raw: string): boolean {
  if (raw.length < 2) return false;
  const first = raw[0]!;
  const last = raw[raw.length - 1]!;
  if (first === '"' || first === "'") {
    if (last !== first) return false;
    for (let i = 1; i < raw.length - 1; i += 1) {
      if (raw[i] === first && raw[i - 1] !== '\\') return false;
    }
    return true;
  }
  if (first === '(' && last === ')') {
    const inner = raw.slice(1, -1);
    return !inner.includes('(') && !inner.includes(')');
  }
  return false;
}

function extractLinkUrl(rawDest: string): string | null {
  const trimmed = rawDest.trim();
  if (!trimmed) return null;
  let dest: string;
  let rest: string;
  if (trimmed.startsWith('<')) {
    const close = trimmed.indexOf('>');
    if (close < 0) return null;
    dest = trimmed.slice(1, close).trim();
    rest = trimmed.slice(close + 1).trim();
  } else {
    let end = 0;
    while (end < trimmed.length && !isUrlWhitespace(trimmed[end]!)) end += 1;
    dest = trimmed.slice(0, end).trim();
    rest = trimmed.slice(end).trim();
  }
  if (!dest) return null;
  if (!rest) return dest;
  return isValidLinkTitle(rest) ? dest : null;
}

type RootFrame = { kind: 'root'; nodes: InlineNode[] };
type LinkFrame = { kind: 'link'; start: number; nodes: InlineNode[] };
type FormatFrame = {
  kind: 'format';
  format: 'strong' | 'em' | 'strike';
  char: string;
  len: number;
  raw: string;
  nodes: InlineNode[];
};
type Frame = RootFrame | LinkFrame | FormatFrame;

function makeFormatFrame(format: FormatFrame['format'], char: string, len: number): FormatFrame {
  return {
    kind: 'format',
    format,
    char,
    len,
    raw: char.repeat(len),
    nodes: [],
  };
}

function findFormatFrame(
  stack: Frame[],
  char: string,
  remaining: number,
): { index: number; frame: FormatFrame } | null {
  let emCandidate: { index: number; frame: FormatFrame } | null = null;
  for (let k = stack.length - 1; k >= 1; k -= 1) {
    const frame = stack[k]!;
    if (frame.kind === 'link') break;
    if (frame.kind !== 'format' || frame.char !== char) continue;
    if (frame.len > remaining) continue;
    if (frame.len === 2) {
      // `***text***`：内层 em 在上、外层 strong 在下，先闭合内层。
      if (remaining === 3 && emCandidate) return emCandidate;
      return { index: k, frame };
    }
    if (!emCandidate) emCandidate = { index: k, frame };
    if (remaining === 1) return emCandidate;
  }
  return emCandidate;
}

function isEscapableChar(ch: string): boolean {
  return '\\`*_{}[]()#+-.!|~>'.includes(ch);
}

/**
 * 行内解析：单次扫描 + 有限帧栈。
 * 未闭合的格式/链接帧在结束时整体回滚为字面文本。
 */
export function parseInline(source: string): InlineNode[] {
  const text = typeof source === 'string' ? source : '';
  const n = text.length;
  const backticks = indexBackticks(text);
  const parenMatch = matchParens(text);
  const urlMask = buildUrlMask(text);
  const root: RootFrame = { kind: 'root', nodes: [] };
  const stack: Frame[] = [root];

  const currentNodes = (): InlineNode[] => stack[stack.length - 1]!.nodes;

  const rollbackTop = (): void => {
    const top = stack.pop();
    if (!top || top.kind === 'root') return;
    const parent = stack[stack.length - 1]!;
    if (top.kind === 'link') {
      appendText(parent.nodes, '[');
    } else {
      appendText(parent.nodes, top.raw);
    }
    for (const node of top.nodes) appendNode(parent.nodes, node);
  };

  let i = 0;
  while (i < n) {
    const ch = text[i]!;

    if (ch === '\n') {
      const hard = i >= 2 && text[i - 1] === ' ' && text[i - 2] === ' ';
      if (hard) trimTrailingSpaces(currentNodes(), 2);
      currentNodes().push({ type: 'break', hard });
      i += 1;
      continue;
    }

    if (ch === '\\') {
      const next = text[i + 1];
      if (next === '\n') {
        currentNodes().push({ type: 'break', hard: true });
        i += 2;
        continue;
      }
      if (next !== undefined && isEscapableChar(next)) {
        appendText(currentNodes(), next);
        i += 2;
        continue;
      }
      appendText(currentNodes(), '\\');
      i += 1;
      continue;
    }

    if (ch === '`') {
      const runIdx = backticks.runByStart.get(i);
      if (runIdx !== undefined) {
        const run = backticks.runs[runIdx]!;
        const nextIdx = backticks.nextSame[runIdx]!;
        if (nextIdx >= 0) {
          const closeRun = backticks.runs[nextIdx]!;
          let code = text.slice(i + run.len, closeRun.start).replace(/\n/g, ' ');
          if (
            code.length >= 2 &&
            code.startsWith(' ') &&
            code.endsWith(' ') &&
            code.trim().length > 0
          ) {
            code = code.slice(1, -1);
          }
          currentNodes().push({ type: 'code', text: code });
          i = closeRun.start + closeRun.len;
          continue;
        }
        appendText(currentNodes(), text.slice(i, i + run.len));
        i += run.len;
        continue;
      }
    }

    if (ch === '[') {
      if (stack.length < MAX_INLINE_FRAMES) {
        stack.push({ kind: 'link', start: i, nodes: [] });
        i += 1;
        continue;
      }
      appendText(currentNodes(), '[');
      i += 1;
      continue;
    }

    if (ch === ']') {
      let linkIdx = -1;
      for (let k = stack.length - 1; k >= 1; k -= 1) {
        if (stack[k]!.kind === 'link') {
          linkIdx = k;
          break;
        }
      }
      if (linkIdx < 0) {
        appendText(currentNodes(), ']');
        i += 1;
        continue;
      }
      while (stack.length - 1 > linkIdx) rollbackTop();
      const linkFrame = stack[linkIdx] as LinkFrame;
      if (text[i + 1] === '(') {
        const openParen = i + 1;
        const closeParen = parenMatch[openParen] ?? -1;
        if (closeParen > openParen) {
          const rawDest = text.slice(openParen + 1, closeParen);
          const url = extractLinkUrl(rawDest);
          if (url !== null && isSafeLinkUrl(url)) {
            stack.pop();
            appendNode(currentNodes(), { type: 'link', href: url, children: linkFrame.nodes });
            i = closeParen + 1;
            continue;
          }
          const raw = text.slice(linkFrame.start, closeParen + 1);
          stack.pop();
          appendText(currentNodes(), raw);
          i = closeParen + 1;
          continue;
        }
      }
      stack.pop();
      const parentNodes = currentNodes();
      appendText(parentNodes, '[');
      for (const node of linkFrame.nodes) appendNode(parentNodes, node);
      appendText(parentNodes, ']');
      i += 1;
      continue;
    }

    if (ch === '*' || ch === '_' || ch === '~') {
      let j = i;
      while (j < n && text[j] === ch) j += 1;
      const runLen = j - i;
      if (urlMask[i] === 1) {
        appendText(currentNodes(), text.slice(i, j));
        i = j;
        continue;
      }
      if (ch === '~' && runLen !== 2) {
        appendText(currentNodes(), text.slice(i, j));
        i = j;
        continue;
      }
      if (ch !== '~' && runLen > 3) {
        appendText(currentNodes(), text.slice(i, j));
        i = j;
        continue;
      }
      const prev = i > 0 ? text[i - 1]! : '';
      const next = j < n ? text[j]! : '';
      const prevSpace = prev === '' || /\s/.test(prev);
      const nextSpace = next === '' || /\s/.test(next);
      const prevAlnum = /[A-Za-z0-9]/.test(prev);
      const nextAlnum = /[A-Za-z0-9]/.test(next);
      let canOpen = !nextSpace;
      let canClose = !prevSpace;
      if (ch === '_' && prevAlnum && nextAlnum) {
        canOpen = false;
        canClose = false;
      }

      let remaining = runLen;
      if (canClose) {
        while (remaining > 0) {
          const candidate = findFormatFrame(stack, ch, remaining);
          if (!candidate) break;
          while (stack.length - 1 > candidate.index) rollbackTop();
          const frame = stack.pop() as FormatFrame;
          const nodeType =
            frame.format === 'strong' ? 'bold' : frame.format === 'em' ? 'italic' : 'strike';
          appendNode(currentNodes(), { type: nodeType, children: frame.nodes });
          remaining -= frame.len;
        }
      }
      if (remaining > 0 && canOpen && stack.length < MAX_INLINE_FRAMES) {
        if (ch === '~') {
          stack.push(makeFormatFrame('strike', ch, 2));
          remaining = 0;
        } else if (remaining === 3) {
          stack.push(makeFormatFrame('strong', ch, 2));
          stack.push(makeFormatFrame('em', ch, 1));
          remaining = 0;
        } else if (remaining >= 2) {
          stack.push(makeFormatFrame('strong', ch, 2));
          remaining = 0;
        } else {
          stack.push(makeFormatFrame('em', ch, 1));
          remaining = 0;
        }
      }
      if (remaining > 0) appendText(currentNodes(), ch.repeat(remaining));
      i = j;
      continue;
    }

    let k = i + 1;
    while (k < n) {
      const c = text[k]!;
      if (
        c === '\\' ||
        c === '`' ||
        c === '[' ||
        c === ']' ||
        c === '*' ||
        c === '_' ||
        c === '~' ||
        c === '\n'
      ) {
        break;
      }
      k += 1;
    }
    appendText(currentNodes(), text.slice(i, k));
    i = k;
  }

  while (stack.length > 1) rollbackTop();
  return root.nodes;
}

// ── 块级解析 ────────────────────────────────────────────────────────────────

function isBlank(line: string): boolean {
  return line.trim() === '';
}

function isSpaceOrTab(c: string): boolean {
  return c === ' ' || c === '\t';
}

function trimSpaceTab(s: string): string {
  let start = 0;
  let end = s.length;
  while (start < end && isSpaceOrTab(s[start]!)) start += 1;
  while (end > start && isSpaceOrTab(s[end - 1]!)) end -= 1;
  return s.slice(start, end);
}

function trimStartSpaceTab(s: string): string {
  let start = 0;
  while (start < s.length && isSpaceOrTab(s[start]!)) start += 1;
  return s.slice(start);
}

function indentOf(line: string): number {
  let indent = 0;
  for (let i = 0; i < line.length; i += 1) {
    const c = line[i];
    if (c === ' ') indent += 1;
    else if (c === '\t') indent += 4;
    else break;
  }
  return indent;
}

function stripIndent(line: string, columns: number): string {
  let removed = 0;
  let i = 0;
  while (i < line.length && removed < columns) {
    const c = line[i];
    if (c === ' ') {
      removed += 1;
      i += 1;
    } else if (c === '\t') {
      removed += 4;
      i += 1;
    } else {
      break;
    }
  }
  return line.slice(i);
}

type FenceInfo = { char: string; len: number; indent: number; language: string | null };

function parseFenceStart(line: string): FenceInfo | null {
  let indent = 0;
  while (indent < line.length && line[indent] === ' ' && indent < 4) indent += 1;
  if (indent > 3) return null;
  const ch = line[indent];
  if (ch !== '`' && ch !== '~') return null;
  let j = indent;
  while (j < line.length && line[j] === ch) j += 1;
  const len = j - indent;
  if (len < 3) return null;
  const rest = trimSpaceTab(line.slice(j));
  if (ch === '`' && rest.includes('`')) return null;
  let langEnd = 0;
  while (langEnd < rest.length && !isSpaceOrTab(rest[langEnd]!)) langEnd += 1;
  const language = rest ? rest.slice(0, langEnd) : null;
  return { char: ch, len, indent, language };
}

function isFenceClose(line: string, fence: FenceInfo): boolean {
  let indent = 0;
  while (indent < line.length && line[indent] === ' ' && indent < 4) indent += 1;
  if (indent > 3) return false;
  let j = indent;
  while (j < line.length && line[j] === fence.char) j += 1;
  if (j - indent < fence.len) return false;
  return trimSpaceTab(line.slice(j)) === '';
}

function trackFence(current: FenceInfo | null, line: string): FenceInfo | null {
  if (current === null) return parseFenceStart(line);
  return isFenceClose(line, current) ? null : current;
}

function matchHeading(line: string): { level: number; text: string } | null {
  let indent = 0;
  while (indent < line.length && line[indent] === ' ' && indent < 4) indent += 1;
  if (indent > 3) return null;
  let j = indent;
  while (j < line.length && line[j] === '#') j += 1;
  const level = j - indent;
  if (level < 1 || level > 6) return null;
  if (j < line.length && line[j] !== ' ' && line[j] !== '\t') return null;
  let content = trimSpaceTab(line.slice(j));
  let hashStart = content.length;
  while (hashStart > 0 && content[hashStart - 1] === '#') hashStart -= 1;
  if (hashStart < content.length && hashStart > 0 && isSpaceOrTab(content[hashStart - 1]!)) {
    content = trimSpaceTab(content.slice(0, hashStart));
  }
  return { level, text: content };
}

function isHr(line: string): boolean {
  const trimmed = line.trim();
  if (trimmed.length < 3) return false;
  const ch = trimmed[0]!;
  if (ch !== '-' && ch !== '*' && ch !== '_') return false;
  let count = 0;
  for (const c of trimmed) {
    if (c === ch) count += 1;
    else if (c !== ' ' && c !== '\t') return false;
  }
  return count >= 3;
}

function matchQuote(line: string): string | null {
  let indent = 0;
  while (indent < line.length && line[indent] === ' ' && indent < 4) indent += 1;
  if (indent > 3 || line[indent] !== '>') return null;
  let start = indent + 1;
  if (line[start] === ' ') start += 1;
  return line.slice(start);
}

type ListItemMatch = {
  indent: number;
  ordered: boolean;
  start: number;
  content: string;
  contentIndent: number;
};

function matchListItem(line: string): ListItemMatch | null {
  const indent = indentOf(line);
  const rest = stripIndent(line, indent);
  if (!rest) return null;
  let ordered = false;
  let start = 1;
  let markerLen = 0;
  if (rest[0] === '-' || rest[0] === '*' || rest[0] === '+') {
    markerLen = 1;
  } else {
    let digits = 0;
    while (digits < rest.length && rest[digits]! >= '0' && rest[digits]! <= '9') digits += 1;
    if (digits === 0 || digits > 9) return null;
    const delim = rest[digits];
    if (delim !== '.' && delim !== ')') return null;
    start = Number(rest.slice(0, digits));
    if (!Number.isFinite(start)) start = 1;
    ordered = true;
    markerLen = digits + 1;
  }
  const afterMarker = rest[markerLen];
  if (afterMarker !== undefined && afterMarker !== ' ' && afterMarker !== '\t') return null;
  let spaces = 0;
  let p = markerLen;
  while (p < rest.length && (rest[p] === ' ' || rest[p] === '\t')) {
    spaces += rest[p] === '\t' ? 4 : 1;
    p += 1;
  }
  const content = rest.slice(p);
  const contentIndent = indent + markerLen + Math.max(spaces, 1);
  return { indent, ordered, start, content, contentIndent };
}

function splitTableRow(line: string): string[] {
  let s = line.trim();
  if (s.startsWith('|')) s = s.slice(1);
  if (s.endsWith('|') && s[s.length - 2] !== '\\') s = s.slice(0, -1);
  const cells: string[] = [];
  let cur = '';
  for (let i = 0; i < s.length; i += 1) {
    const c = s[i]!;
    if (c === '\\' && s[i + 1] === '|') {
      cur += '|';
      i += 1;
      continue;
    }
    if (c === '|') {
      cells.push(cur.trim());
      cur = '';
      continue;
    }
    cur += c;
  }
  cells.push(cur.trim());
  return cells;
}

function parseAlignCell(cell: string): TableAlign | undefined {
  let t = trimSpaceTab(cell);
  if (!t) return undefined;
  const left = t.startsWith(':');
  const right = t.endsWith(':');
  if (left) t = t.slice(1);
  if (right) t = t.slice(0, -1);
  if (!t) return undefined;
  for (let i = 0; i < t.length; i += 1) {
    if (t[i] !== '-') return undefined;
  }
  if (left && right) return 'center';
  if (right) return 'right';
  if (left) return 'left';
  return null;
}

function isTableStart(lines: string[], index: number): boolean {
  const header = lines[index];
  if (header === undefined || !header.includes('|')) return false;
  const headerCells = splitTableRow(header);
  if (headerCells.length === 0) return false;
  const delim = lines[index + 1];
  if (delim === undefined || !delim.includes('|')) return false;
  const cells = splitTableRow(delim);
  if (cells.length !== headerCells.length) return false;
  return cells.every((cell) => parseAlignCell(cell) !== undefined);
}

function isBlockStartAt(lines: string[], index: number): boolean {
  const line = lines[index];
  if (line === undefined) return false;
  if (parseFenceStart(line)) return true;
  if (matchHeading(line)) return true;
  if (isHr(line)) return true;
  if (matchQuote(line) !== null) return true;
  if (matchListItem(line)) return true;
  if (isTableStart(lines, index)) return true;
  return false;
}

function paragraphSource(lines: string[]): string {
  return lines
    .map((line) => {
      const leftTrimmed = trimStartSpaceTab(line);
      let end = leftTrimmed.length;
      while (end > 0 && isSpaceOrTab(leftTrimmed[end - 1]!)) end -= 1;
      if (end === leftTrimmed.length) return leftTrimmed;
      return leftTrimmed.length - end >= 2
        ? `${leftTrimmed.slice(0, end)}  `
        : leftTrimmed.slice(0, end);
    })
    .join('\n');
}

function parseTable(lines: string[], start: number): { block: Block; next: number } | null {
  if (start >= lines.length || !isTableStart(lines, start)) return null;
  const headerCells = splitTableRow(lines[start]!);
  const delimCells = splitTableRow(lines[start + 1]!);
  if (headerCells.length === 0 || delimCells.length !== headerCells.length) return null;
  let overLimit = headerCells.length > MAX_TABLE_COLS;
  const rawRows: string[][] = [];
  let i = start + 2;
  let totalCells = headerCells.length;
  while (i < lines.length) {
    const line = lines[i]!;
    if (isBlank(line) || !line.includes('|')) break;
    if (
      parseFenceStart(line) ||
      matchHeading(line) ||
      isHr(line) ||
      matchQuote(line) !== null ||
      matchListItem(line) !== null
    ) {
      break;
    }
    if (!overLimit) {
      if (rawRows.length >= MAX_TABLE_ROWS || totalCells + headerCells.length > MAX_TABLE_CELLS) {
        overLimit = true;
      } else {
        rawRows.push(splitTableRow(line));
        totalCells += headerCells.length;
      }
    }
    i += 1;
  }
  if (overLimit) {
    return {
      block: {
        type: 'paragraph',
        inlines: parseInline(paragraphSource(lines.slice(start, i))),
      },
      next: i,
    };
  }
  const align: TableAlign[] = [];
  for (let c = 0; c < headerCells.length; c += 1) {
    const parsed = parseAlignCell(delimCells[c]!);
    align.push(parsed === undefined ? null : parsed);
  }
  const header = headerCells.map((cell) => parseInline(cell));
  const rows: InlineNode[][][] = rawRows.map((cells) => {
    const row: InlineNode[][] = [];
    for (let c = 0; c < headerCells.length; c += 1) {
      row.push(parseInline(cells[c] ?? ''));
    }
    return row;
  });
  return { block: { type: 'table', align, header, rows }, next: i };
}

function parseList(
  lines: string[],
  start: number,
  depth: number,
): { block: Block; next: number } | null {
  if (start >= lines.length) return null;
  const first = matchListItem(lines[start]!);
  if (!first) return null;
  const baseIndent = first.indent;
  const ordered = first.ordered;
  const startNumber = ordered ? first.start : 1;
  const items: ListItem[] = [];
  let i = start;

  while (i < lines.length) {
    if (isHr(lines[i]!)) break;
    const item = matchListItem(lines[i]!);
    if (!item || item.indent !== baseIndent || item.ordered !== ordered) break;
    const itemLines: string[] = [item.content];
    const contentIndent = item.contentIndent;
    let itemFence: FenceInfo | null = parseFenceStart(item.content);
    let nestedBaseIndent: number | null =
      matchListItem(item.content) !== null ? indentOf(item.content) : null;
    i += 1;

    while (i < lines.length) {
      const line = lines[i]!;
      if (isBlank(line)) {
        if (itemFence !== null) {
          itemLines.push('');
          i += 1;
          continue;
        }
        let k = i + 1;
        while (k < lines.length && isBlank(lines[k]!)) k += 1;
        if (k < lines.length) {
          const nextIndent = indentOf(lines[k]!);
          const nextItem = matchListItem(lines[k]!);
          const nextIsSameList =
            nextItem !== null && nextItem.indent === baseIndent && nextItem.ordered === ordered;
          if (!nextIsSameList && (nextIndent >= contentIndent || nextIndent > baseIndent)) {
            itemLines.push('');
            i = k;
            continue;
          }
        }
        break;
      }
      const ind = indentOf(line);
      if (ind >= contentIndent) {
        const stripped = stripIndent(line, contentIndent);
        itemLines.push(stripped);
        if (itemFence !== null) {
          itemFence = trackFence(itemFence, stripped);
        } else {
          const relIndent = indentOf(stripped);
          const nestedItem = matchListItem(stripped);
          if (nestedItem !== null) {
            nestedBaseIndent = relIndent;
          } else if (nestedBaseIndent !== null && relIndent > nestedBaseIndent) {
            // 子列表项内部的围栏由递归解析处理，外层不得误当作本项围栏。
          } else {
            if (nestedBaseIndent !== null && relIndent <= nestedBaseIndent) nestedBaseIndent = null;
            itemFence = trackFence(null, stripped);
          }
        }
        i += 1;
        continue;
      }
      break;
    }

    while (itemLines.length > 0 && itemLines[itemLines.length - 1] === '') itemLines.pop();
    items.push({ blocks: parseBlocks(itemLines, depth + 1) });

    let j = i;
    while (j < lines.length && isBlank(lines[j]!)) j += 1;
    if (j > i) {
      if (j < lines.length) {
        const next = matchListItem(lines[j]!);
        if (next && next.indent === baseIndent && next.ordered === ordered) {
          i = j;
          continue;
        }
      }
    }
  }

  return {
    block: { type: 'list', ordered, start: startNumber, items },
    next: i,
  };
}

function parseBlocks(lines: string[], depth: number): Block[] {
  if (depth > MAX_BLOCK_DEPTH) {
    const text = lines.filter((line) => !isBlank(line)).join('\n');
    return text ? [{ type: 'paragraph', inlines: parseInline(text) }] : [];
  }
  const blocks: Block[] = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i]!;
    if (isBlank(line)) {
      i += 1;
      continue;
    }

    const fence = parseFenceStart(line);
    if (fence) {
      const codeLines: string[] = [];
      i += 1;
      while (i < lines.length) {
        const current = lines[i]!;
        if (isFenceClose(current, fence)) {
          i += 1;
          break;
        }
        codeLines.push(fence.indent > 0 ? stripIndent(current, fence.indent) : current);
        i += 1;
      }
      blocks.push({ type: 'code', language: fence.language, text: codeLines.join('\n') });
      continue;
    }

    const heading = matchHeading(line);
    if (heading) {
      blocks.push({ type: 'heading', level: heading.level, inlines: parseInline(heading.text) });
      i += 1;
      continue;
    }

    if (isHr(line)) {
      blocks.push({ type: 'hr' });
      i += 1;
      continue;
    }

    if (matchQuote(line) !== null) {
      const quoteLines: string[] = [];
      while (i < lines.length) {
        const quoted = matchQuote(lines[i]!);
        if (quoted === null) break;
        quoteLines.push(quoted);
        i += 1;
      }
      blocks.push({ type: 'blockquote', blocks: parseBlocks(quoteLines, depth + 1) });
      continue;
    }

    const table = parseTable(lines, i);
    if (table) {
      blocks.push(table.block);
      i = table.next;
      continue;
    }

    const list = parseList(lines, i, depth);
    if (list) {
      blocks.push(list.block);
      i = list.next;
      continue;
    }

    const paraLines: string[] = [line];
    i += 1;
    while (i < lines.length) {
      const nextLine = lines[i]!;
      if (isBlank(nextLine)) break;
      if (isBlockStartAt(lines, i)) break;
      paraLines.push(nextLine);
      i += 1;
    }
    blocks.push({ type: 'paragraph', inlines: parseInline(paragraphSource(paraLines)) });
  }

  return blocks;
}

function inlineDisplayText(nodes: InlineNode[]): string {
  let out = '';
  for (const node of nodes) {
    if (node.type === 'text' || node.type === 'code') {
      out += node.text;
    } else if (node.type === 'break') {
      out += ' ';
    } else {
      out += inlineDisplayText(node.children);
    }
  }
  return out;
}

function displayUnits(text: string): number {
  let units = 0;
  for (const ch of text) {
    const code = ch.codePointAt(0) ?? 0;
    units += code >= 0x2e80 ? 2 : 1;
  }
  return units;
}

/** 按表头与全部数据行各列最大显示宽度估算共享列宽（所有行严格同宽）。 */
export function computeTableColumnWidths(
  header: InlineNode[][],
  rows: InlineNode[][][],
): number[] {
  const colCount = header.length;
  if (colCount === 0) return [];
  const maxUnits = new Array<number>(colCount).fill(0);
  const consider = (row: InlineNode[][]): void => {
    for (let c = 0; c < colCount; c += 1) {
      const units = displayUnits(inlineDisplayText(row[c] ?? []));
      if (units > maxUnits[c]!) maxUnits[c] = units;
    }
  };
  consider(header);
  for (const row of rows) consider(row);
  return maxUnits.map((units) => {
    const estimated = Math.ceil(units * 7 + 16);
    return Math.max(TABLE_COLUMN_MIN_WIDTH, Math.min(TABLE_COLUMN_MAX_WIDTH, estimated));
  });
}

/** 有序列表序号最小宽度估算：按最大序号位数自适应，使用 minWidth 避免裁切。 */
export function computeListMarkerWidth(ordered: boolean, start: number, itemCount: number): number {
  if (!ordered) return 12;
  const last = start + Math.max(1, itemCount) - 1;
  const digits = String(Math.max(1, last)).length;
  return Math.max(24, digits * 8 + 12);
}

/** 解析助手 Markdown 为块级 AST；任何输入都不抛错，空输入返回空数组。 */
export function parseMarkdown(md: string): Block[] {
  if (typeof md !== 'string' || md.length === 0) return [];
  const normalized = md.replace(/\r\n?/g, '\n');
  const lines = normalized.split('\n');
  return parseBlocks(lines, 0);
}
