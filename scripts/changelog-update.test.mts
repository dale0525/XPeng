/**
 * 跨版本更新日志数据层单测（P0 契约 + 纯函数）。全部离线合成 fixture，不联网。
 *
 * 覆盖：单版本、跨 4+ 版本、draft/prerelease 过滤、空正文/仅 Compare 链接判定、
 * 创建序与 semver 序不一致、满页 vs 非满页 truncated、本地版本 >= 线上返回 null、
 * computeFoldState 阈值、parseChangelogMarkdown 各种语法与兜底纯文本。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  computeFoldState,
  isEmptyOrAutoNotes,
  parseChangelogMarkdown,
  parseReleases,
  type ChangelogBlock,
  type ChangelogRelease,
} from '../apps/mobile/src/core/changelog-types.ts';

interface RawItem {
  tag_name: string;
  draft?: boolean;
  prerelease?: boolean;
  published_at?: string | null;
  body?: string | null;
}

function rel(tag: string, opts: Partial<RawItem> = {}): RawItem {
  return {
    tag_name: tag,
    draft: opts.draft ?? false,
    prerelease: opts.prerelease ?? false,
    published_at: opts.published_at === undefined ? '2024-01-01T00:00:00Z' : opts.published_at,
    body: opts.body === undefined ? `notes for ${tag}` : opts.body,
  };
}

const json = (items: RawItem[]): string => JSON.stringify(items);

function release(version: string): ChangelogRelease {
  return { version, tag: `v${version}`, date: null, notes: '', isLatest: false };
}

// ── parseReleases：单版本 ─────────────────────────────────────────────────────

test('parseReleases: single newer release yields a one-item window', () => {
  const raw = json([
    rel('v0.16.0', { published_at: '2024-06-01T12:34:56Z', body: '  ## 新增\n- 远程启动  ' }),
  ]);
  const w = parseReleases(raw, '0.15.0');
  assert.ok(w, '应识别出新版本');
  assert.equal(w.latest.version, '0.16.0');
  assert.equal(w.latest.tag, 'v0.16.0');
  assert.equal(w.latest.date, '2024-06-01');
  assert.equal(w.latest.notes, '## 新增\n- 远程启动');
  assert.equal(w.latest.isLatest, true);
  assert.equal(w.releases.length, 1);
  assert.deepEqual(w.releases.map((r) => r.version), ['0.16.0']);
  assert.equal(w.releases[0].isLatest, true);
  assert.equal(w.truncated, false);
});

// ── parseReleases：跨 4+ 版本，含等版本排除 ──────────────────────────────────

test('parseReleases: 4+ versions sorted descending, equal-to-installed excluded', () => {
  const raw = json([
    rel('v0.13.0'),
    rel('v0.16.0'),
    rel('v0.14.0'),
    rel('v0.13.1'),
    rel('v0.15.0'),
    rel('v0.12.0'), // == installed，必须排除
  ]);
  const w = parseReleases(raw, '0.12.0');
  assert.ok(w);
  assert.equal(w.latest.version, '0.16.0');
  assert.deepEqual(
    w.releases.map((r) => r.version),
    ['0.16.0', '0.15.0', '0.14.0', '0.13.1', '0.13.0'],
  );
  assert.deepEqual(
    w.releases.map((r) => r.isLatest),
    [true, false, false, false, false],
  );
  // 未满页，不报截断。
  assert.equal(w.truncated, false);
});

// ── parseReleases：draft / prerelease 过滤 ───────────────────────────────────

test('parseReleases: draft and prerelease are dropped, latest falls back to newest formal', () => {
  const raw = json([
    rel('v0.18.0', { draft: true }),
    rel('v0.17.0', { prerelease: true }),
    rel('v0.16.0'),
    rel('v0.15.0'),
    rel('not-a-version'),
    rel('v0.14'),
  ]);
  const w = parseReleases(raw, '0.15.0');
  assert.ok(w);
  assert.equal(w.latest.version, '0.16.0', 'draft/prerelease 与畸形 tag 不得当选');
  assert.deepEqual(w.releases.map((r) => r.version), ['0.16.0']);
});

test('parseReleases: only draft/prerelease newer than installed => null', () => {
  const raw = json([rel('v0.20.0', { draft: true }), rel('v0.19.0', { prerelease: true })]);
  assert.equal(parseReleases(raw, '0.15.0'), null);
});

// ── parseReleases：创建序与 semver 序不一致 ─────────────────────────────────

test('parseReleases: latest uses semver, not creation order (0.10.0 > 0.9.0)', () => {
  // 创建序把 0.9.0 放在最前，若按数组序会误判。
  const raw = json([rel('v0.9.0'), rel('v0.10.0'), rel('v0.11.0')]);
  const w = parseReleases(raw, '0.8.0');
  assert.ok(w);
  assert.equal(w.latest.version, '0.11.0');
  assert.deepEqual(w.releases.map((r) => r.version), ['0.11.0', '0.10.0', '0.9.0']);
});

test('parseReleases: sorted by semver across multi-digit minor versions', () => {
  const raw = json([rel('v0.9.0'), rel('v0.10.0')]);
  const w = parseReleases(raw, '0.9.0');
  assert.ok(w);
  assert.equal(w.latest.version, '0.10.0');
  assert.deepEqual(w.releases.map((r) => r.version), ['0.10.0']);
});

// ── parseReleases：truncated 精确判定 ───────────────────────────────────────

test('parseReleases: full page with oldest formal still newer than installed => truncated', () => {
  const raw = json([rel('v1.3.0'), rel('v1.2.0'), rel('v1.1.0')]);
  const w = parseReleases(raw, '1.0.0', 3);
  assert.ok(w);
  assert.equal(w.truncated, true);
});

test('parseReleases: non-full page is never truncated even if oldest still newer', () => {
  const raw = json([rel('v1.3.0'), rel('v1.2.0')]); // 2 < cap 3
  const w = parseReleases(raw, '1.0.0', 3);
  assert.ok(w);
  assert.equal(w.truncated, false);
});

test('parseReleases: full page but oldest formal reaches installed => not truncated', () => {
  // 满页但最旧正式版 == installed，说明区间已被本页覆盖完。
  const raw = json([rel('v1.2.0'), rel('v1.1.0'), rel('v1.0.0')]);
  const w = parseReleases(raw, '1.0.0', 3);
  assert.ok(w);
  assert.equal(w.truncated, false);
});

test('parseReleases: full page counted on raw entries, not filtered formal ones', () => {
  // 原始 3 条（含 1 条 draft）达到 cap，正式版最旧仍 > installed => 截断。
  const raw = json([rel('v1.3.0'), rel('v1.2.0', { draft: true }), rel('v1.1.0')]);
  const w = parseReleases(raw, '1.0.0', 3);
  assert.ok(w);
  assert.equal(w.truncated, true);
});

// ── parseReleases：本地版本 >= 线上返回 null ────────────────────────────────

test('parseReleases: installed >= latest => null', () => {
  assert.equal(parseReleases(json([rel('v1.9.0')]), '2.0.0'), null);
  assert.equal(parseReleases(json([rel('v1.0.0')]), '1.0.0'), null);
  assert.equal(parseReleases(json([]), '1.0.0'), null);
});

test('parseReleases: date missing becomes null', () => {
  const w = parseReleases(json([rel('v1.1.0', { published_at: null })]), '1.0.0');
  assert.ok(w);
  assert.equal(w.latest.date, null);
});

test('parseReleases: non-array response throws', () => {
  assert.throws(() => parseReleases(JSON.stringify({ message: 'rate limited' }), '1.0.0'));
});

// ── isEmptyOrAutoNotes ──────────────────────────────────────────────────────

test('isEmptyOrAutoNotes: empty and whitespace-only are empty', () => {
  assert.equal(isEmptyOrAutoNotes(''), true);
  assert.equal(isEmptyOrAutoNotes('   '), true);
  assert.equal(isEmptyOrAutoNotes('\n\n\t\n'), true);
});

test('isEmptyOrAutoNotes: only Full Changelog compare link is treated as empty', () => {
  assert.equal(
    isEmptyOrAutoNotes('**Full Changelog**: https://github.com/o/r/compare/v0.13.0...v0.14.0'),
    true,
  );
  assert.equal(
    isEmptyOrAutoNotes(
      '\n\n**Full Changelog**: https://github.com/o/r/compare/v0.13.0...v0.14.0\n\n',
    ),
    true,
  );
});

test('isEmptyOrAutoNotes: real content (even alongside a compare link) is not empty', () => {
  assert.equal(isEmptyOrAutoNotes('- 修复了若干问题'), false);
  assert.equal(
    isEmptyOrAutoNotes(
      '### 修复\n- 修了个 bug\n\n**Full Changelog**: https://github.com/o/r/compare/a...b',
    ),
    false,
  );
});

// ── computeFoldState ────────────────────────────────────────────────────────

test('computeFoldState: <= 3 releases all expanded, nothing collapsible', () => {
  for (const n of [0, 1, 2, 3]) {
    const versions = Array.from({ length: n }, (_, i) => `0.${n - i}.0`);
    const s = computeFoldState(versions.map(release));
    assert.deepEqual(s.expanded, versions);
    assert.deepEqual(s.collapsible, []);
  }
});

test('computeFoldState: > 3 keeps newest 3 expanded, rest collapsible', () => {
  const versions = ['0.16.0', '0.15.0', '0.14.0', '0.13.1', '0.13.0'];
  const s = computeFoldState(versions.map(release));
  assert.deepEqual(s.expanded, ['0.16.0', '0.15.0', '0.14.0']);
  assert.deepEqual(s.collapsible, ['0.13.1', '0.13.0']);
});

// ── parseChangelogMarkdown ──────────────────────────────────────────────────

test('parseChangelogMarkdown: ## and ### headings map to levels 2 and 3', () => {
  const blocks = parseChangelogMarkdown("## What's Changed\n### 新增");
  assert.deepEqual(blocks, [
    { type: 'heading', level: 2, spans: [{ type: 'text', text: "What's Changed" }] },
    { type: 'heading', level: 3, spans: [{ type: 'text', text: '新增' }] },
  ]);
});

test('parseChangelogMarkdown: bullet (- and *) and ordered lists', () => {
  const blocks = parseChangelogMarkdown('- 支持远程启动\n* 另一项\n1. 第一步\n2. 第二步');
  assert.deepEqual(blocks, [
    { type: 'bullet', spans: [{ type: 'text', text: '支持远程启动' }] },
    { type: 'bullet', spans: [{ type: 'text', text: '另一项' }] },
    { type: 'ordered', spans: [{ type: 'text', text: '第一步' }] },
    { type: 'ordered', spans: [{ type: 'text', text: '第二步' }] },
  ]);
});

test('parseChangelogMarkdown: bold and inline code split into spans in order', () => {
  const blocks = parseChangelogMarkdown('这是 **加粗** 和 `代码` 的段落');
  assert.deepEqual(blocks, [
    {
      type: 'paragraph',
      spans: [
        { type: 'text', text: '这是 ' },
        { type: 'bold', text: '加粗' },
        { type: 'text', text: ' 和 ' },
        { type: 'code', text: '代码' },
        { type: 'text', text: ' 的段落' },
      ],
    },
  ]);
});

test('parseChangelogMarkdown: bold/code inside a bullet', () => {
  const blocks = parseChangelogMarkdown('- 修复 **登录** 的 `token` 问题');
  assert.deepEqual(blocks, [
    {
      type: 'bullet',
      spans: [
        { type: 'text', text: '修复 ' },
        { type: 'bold', text: '登录' },
        { type: 'text', text: ' 的 ' },
        { type: 'code', text: 'token' },
        { type: 'text', text: ' 问题' },
      ],
    },
  ]);
});

test('parseChangelogMarkdown: unrecognised syntax degrades to plain paragraph text, never throws', () => {
  const blocks = parseChangelogMarkdown('#### 四级标题\n> 一段引用\n*斜体不识别*');
  const asParagraphs = blocks as Extract<ChangelogBlock, { type: 'paragraph' }>[];
  assert.equal(asParagraphs.length, 1, '连续普通行合并为一个段落');
  assert.equal(asParagraphs[0].type, 'paragraph');
  const plain = asParagraphs[0].spans.map((s) => s.text).join('');
  assert.equal(plain, '#### 四级标题 > 一段引用 *斜体不识别*');
  for (const span of asParagraphs[0].spans) {
    assert.equal(span.type, 'text', '未识别语法应全部降级为纯文本');
  }
});

test('parseChangelogMarkdown: empty input yields no blocks', () => {
  assert.deepEqual(parseChangelogMarkdown(''), []);
  assert.deepEqual(parseChangelogMarkdown('\n\n   \n'), []);
});

// ── 集成：窗口 → 折叠 → 正文解析 ─────────────────────────────────────────────

test('window releases feed computeFoldState and parseChangelogMarkdown consistently', () => {
  const raw = json([
    rel('v0.16.0', { body: '## 新增\n- A `x`' }),
    rel('v0.15.0', { body: '### 修复\n- B' }),
    rel('v0.14.0', { body: '' }),
    rel('v0.13.1', { body: '**Full Changelog**: https://github.com/o/r/compare/a...b' }),
    rel('v0.13.0'),
  ]);
  const w = parseReleases(raw, '0.12.0');
  assert.ok(w);
  const fold = computeFoldState(w.releases);
  assert.deepEqual(fold.expanded, ['0.16.0', '0.15.0', '0.14.0']);
  assert.deepEqual(fold.collapsible, ['0.13.1', '0.13.0']);

  assert.equal(isEmptyOrAutoNotes(w.releases[2].notes), true, '空正文版本判为无说明');
  assert.equal(isEmptyOrAutoNotes(w.releases[3].notes), true, '仅 Compare 链接判为无说明');

  const blocks = parseChangelogMarkdown(w.releases[0].notes);
  assert.deepEqual(blocks[0], { type: 'heading', level: 2, spans: [{ type: 'text', text: '新增' }] });
  assert.deepEqual(blocks[1], {
    type: 'bullet',
    spans: [
      { type: 'text', text: 'A ' },
      { type: 'code', text: 'x' },
    ],
  });
});
