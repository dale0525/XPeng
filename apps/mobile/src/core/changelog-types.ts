/**
 * 跨版本更新日志的共享数据契约（P0）：类型、拉取窗口解析、正文占位判定、
 * 轻量 Markdown 解析与折叠策略。
 *
 * 这一组全是纯函数，不 import react-native，可在 Node 里直接单测；UI 层与
 * 数据层都只按这里的签名对接，避免各自复制一份解析逻辑。
 */

export interface ChangelogRelease {
  version: string;
  tag: string;
  date: string | null;
  notes: string;
  isLatest: boolean;
}

export interface ReleasesWindow {
  latest: ChangelogRelease;
  releases: ChangelogRelease[];
  truncated: boolean;
}

export type InlineSpan = { type: 'text' | 'bold' | 'code'; text: string };

export type ChangelogBlock =
  | { type: 'heading'; level: 2 | 3; spans: InlineSpan[] }
  | { type: 'bullet' | 'ordered' | 'paragraph'; spans: InlineSpan[] };

/** GitHub release 列表项里本模块用得到的字段。 */
interface RawRelease {
  tag_name?: unknown;
  body?: unknown;
  draft?: unknown;
  prerelease?: unknown;
  published_at?: unknown;
}

const FORMAL_TAG = /^v?\d+\.\d+\.\d+$/;

/** 严格 x.y.z 数字比较：`0.10.0` 必须大于 `0.9.0`，不能用字符串或创建序。 */
function parseSemver(version: string): [number, number, number] {
  const m = /^(\d+)\.(\d+)\.(\d+)$/.exec(version);
  if (!m) return [0, 0, 0];
  return [Number(m[1]), Number(m[2]), Number(m[3])];
}

function compareSemver(a: string, b: string): number {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  for (let i = 0; i < 3; i += 1) {
    if (pa[i] !== pb[i]) return pa[i] - pb[i];
  }
  return 0;
}

function dateOf(publishedAt: unknown): string | null {
  if (typeof publishedAt !== 'string') return null;
  return /^\d{4}-\d{2}-\d{2}/.test(publishedAt) ? publishedAt.slice(0, 10) : null;
}

/**
 * 解析 `/releases?per_page=100` 返回的 JSON 数组，产出 `(installedVersion, latest]`
 * 区间的正式版窗口。草稿、预发布、非 x.y.z tag 一律丢弃；latest 取剩余正式版里
 * semver 最大者。没有更高正式版时返回 null（调用方按「已是最新」处理）。
 */
export function parseReleases(
  jsonText: string,
  installedVersion: string,
  perPageCap = 100,
): ReleasesWindow | null {
  const parsed = JSON.parse(jsonText) as unknown;
  if (!Array.isArray(parsed)) {
    throw new Error('releases 响应不是数组');
  }
  const rawItems = parsed as RawRelease[];

  const formal: Array<{ version: string; tag: string; date: string | null; notes: string }> = [];
  for (const item of rawItems) {
    if (!item || typeof item !== 'object') continue;
    if (item.draft === true) continue;
    if (item.prerelease === true) continue;
    const tag = typeof item.tag_name === 'string' ? item.tag_name : '';
    if (!FORMAL_TAG.test(tag)) continue;
    formal.push({
      version: tag.replace(/^v/, ''),
      tag,
      date: dateOf(item.published_at),
      notes: (typeof item.body === 'string' ? item.body : '').trim(),
    });
  }

  if (formal.length === 0) return null;

  // 本页最旧正式版（截断判定用），与创建序无关。
  let oldest = formal[0];
  for (const r of formal) {
    if (compareSemver(r.version, oldest.version) < 0) oldest = r;
  }

  const sortedDesc = [...formal].sort((a, b) => compareSemver(b.version, a.version));
  const newest = sortedDesc[0];
  if (compareSemver(newest.version, installedVersion) <= 0) return null;

  const inRange = sortedDesc.filter((r) => compareSemver(r.version, installedVersion) > 0);
  const releases: ChangelogRelease[] = inRange.map((r) => ({
    version: r.version,
    tag: r.tag,
    date: r.date,
    notes: r.notes,
    isLatest: r.version === newest.version,
  }));

  // 满页（原始条目数达上限）且最旧正式版仍高于本地版本，才可能有下一页更旧版本。
  const truncated =
    rawItems.length >= perPageCap && compareSemver(oldest.version, installedVersion) > 0;

  return { latest: releases[0], releases, truncated };
}

/**
 * 判断一段正文是否「等于没有说明」：trim 后为空，或通篇只剩 GitHub 自动拼接的
 * `**Full Changelog**: https://.../compare/...` 链接。UI 据此展示温和占位文案。
 */
export function isEmptyOrAutoNotes(notes: string): boolean {
  const lines = notes
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0);
  if (lines.length === 0) return true;
  if (lines.length === 1) {
    return /^\*\*Full Changelog\*\*:\s*https?:\/\/\S+\/compare\/\S+$/.test(lines[0]);
  }
  return false;
}

function parseInline(text: string): InlineSpan[] {
  const spans: InlineSpan[] = [];
  const re = /(\*\*[^*]+\*\*|`[^`]+`)/g;
  let last = 0;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    if (m.index > last) spans.push({ type: 'text', text: text.slice(last, m.index) });
    const token = m[0];
    if (token.startsWith('**')) {
      spans.push({ type: 'bold', text: token.slice(2, -2) });
    } else {
      spans.push({ type: 'code', text: token.slice(1, -1) });
    }
    last = m.index + token.length;
  }
  if (last < text.length) spans.push({ type: 'text', text: text.slice(last) });
  if (spans.length === 0 && text.length > 0) spans.push({ type: 'text', text });
  return spans;
}

/**
 * 轻量零依赖 Markdown 解析：支持 `## `/`### ` 标题、`- `/`* ` 无序、
 * `1. ` 有序、`**加粗**`、`` `行内代码` `` 与普通段落。未识别语法一律降级为
 * 纯文本，绝不抛错——历史 GitHub Release 的格式千奇百怪，宁可裸奔不可白屏。
 */
export function parseChangelogMarkdown(md: string): ChangelogBlock[] {
  const blocks: ChangelogBlock[] = [];
  const lines = md.replace(/\r\n?/g, '\n').split('\n');
  let paragraph: string[] = [];
  const flush = (): void => {
    if (paragraph.length > 0) {
      blocks.push({ type: 'paragraph', spans: parseInline(paragraph.join(' ')) });
      paragraph = [];
    }
  };

  for (const rawLine of lines) {
    const line = rawLine.replace(/\s+$/, '');
    if (line.trim() === '') {
      flush();
      continue;
    }
    const heading = /^(#{2,3})\s+(.*)$/.exec(line);
    if (heading) {
      flush();
      blocks.push({
        type: 'heading',
        level: heading[1].length === 2 ? 2 : 3,
        spans: parseInline(heading[2].trim()),
      });
      continue;
    }
    const bullet = /^[-*]\s+(.*)$/.exec(line);
    if (bullet) {
      flush();
      blocks.push({ type: 'bullet', spans: parseInline(bullet[1].trim()) });
      continue;
    }
    const ordered = /^\d+\.\s+(.*)$/.exec(line);
    if (ordered) {
      flush();
      blocks.push({ type: 'ordered', spans: parseInline(ordered[1].trim()) });
      continue;
    }
    paragraph.push(line.trim());
  }
  flush();
  return blocks;
}

/**
 * 折叠策略：≤3 个版本全部展开；>3 时最新 3 个展开，更早的收进 collapsible。
 * releases 必须已按版本倒序（`parseReleases` 保证），这里只按位置切片。
 */
export function computeFoldState(releases: ChangelogRelease[]): {
  expanded: string[];
  collapsible: string[];
} {
  if (releases.length <= 3) {
    return { expanded: releases.map((r) => r.version), collapsible: [] };
  }
  return {
    expanded: releases.slice(0, 3).map((r) => r.version),
    collapsible: releases.slice(3).map((r) => r.version),
  };
}
