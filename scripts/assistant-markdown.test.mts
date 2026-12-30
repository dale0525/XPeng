/**
 * 助手 Markdown 解析与渲染契约测试。
 *
 * 解析器为纯 TS 零依赖模块，直接由 `node --test` 验证；渲染组件只做静态契约
 * 断言（RN 组件无法在 Node 中直接加载）。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  MAX_TABLE_CELLS,
  MAX_TABLE_COLS,
  MAX_TABLE_ROWS,
  TABLE_COLUMN_MAX_WIDTH,
  TABLE_COLUMN_MIN_WIDTH,
  computeListMarkerWidth,
  computeTableColumnWidths,
  isSafeLinkUrl,
  parseInline,
  parseMarkdown,
  type Block,
  type InlineNode,
} from '../apps/mobile/src/core/ai/markdown.ts';
import { DARK_COLORS, LIGHT_COLORS } from '../apps/mobile/src/core/colors.ts';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const RENDERER = join(ROOT, 'apps/mobile/src/ui/AssistantMarkdown.tsx');
const ASSISTANT = join(ROOT, 'apps/mobile/src/ui/screens/Assistant.tsx');
const read = (path: string): string => readFileSync(path, 'utf8');

function textOf(nodes: InlineNode[]): string {
  return nodes
    .map((node) => {
      if (node.type === 'text' || node.type === 'code') return node.text;
      if (node.type === 'break') return '\n';
      return textOf(node.children);
    })
    .join('');
}

function hasType(nodes: InlineNode[], type: InlineNode['type']): boolean {
  return nodes.some((node) => node.type === type);
}

test('标题 H1–H6 分级解析并保留行内格式', () => {
  const blocks = parseMarkdown('# H1\n## H2\n### H3\n#### H4\n##### H5\n###### H6');
  assert.equal(blocks.length, 6);
  blocks.forEach((block, index) => {
    assert.equal(block.type, 'heading');
    if (block.type === 'heading') {
      assert.equal(block.level, index + 1);
      assert.equal(textOf(block.inlines), `H${index + 1}`);
    }
  });
  const formatted = parseMarkdown('## **加粗** 标题');
  assert.equal(formatted[0]?.type, 'heading');
  if (formatted[0]?.type === 'heading') {
    assert.equal(formatted[0].inlines[0]?.type, 'bold');
  }
  assert.equal(parseMarkdown('####### 七级不是标题')[0]?.type, 'paragraph');
});

test('段落与软/硬换行', () => {
  const soft = parseMarkdown('第一行\n第二行');
  assert.equal(soft[0]?.type, 'paragraph');
  if (soft[0]?.type === 'paragraph') {
    const br = soft[0].inlines.find((n) => n.type === 'break');
    assert.equal(br?.type, 'break');
    if (br?.type === 'break') assert.equal(br.hard, false);
  }
  const hardSpaces = parseMarkdown('第一行  \n第二行');
  if (hardSpaces[0]?.type === 'paragraph') {
    const br = hardSpaces[0].inlines.find((n) => n.type === 'break');
    assert.equal(br?.type, 'break');
    if (br?.type === 'break') assert.equal(br.hard, true);
  }
  const hardBackslash = parseMarkdown('第一行\\\n第二行');
  if (hardBackslash[0]?.type === 'paragraph') {
    const br = hardBackslash[0].inlines.find((n) => n.type === 'break');
    assert.equal(br?.type, 'break');
    if (br?.type === 'break') assert.equal(br.hard, true);
  }
  assert.deepEqual(parseMarkdown('   \n\n'), []);
});

test('加粗/斜体/删除线/行内代码与转义', () => {
  const nodes = parseInline('**粗** __也粗__ *斜* _也斜_ ~~删~~ `代码` \\*不是斜\\*');
  assert.equal(nodes.filter((n) => n.type === 'bold').length, 2);
  assert.equal(nodes.filter((n) => n.type === 'italic').length, 2);
  assert.equal(nodes.filter((n) => n.type === 'strike').length, 1);
  assert.equal(nodes.filter((n) => n.type === 'code').length, 1);
  assert.equal(textOf(nodes), '粗 也粗 斜 也斜 删 代码 *不是斜*');
});

test('snake_case 与 URL 下划线不被误伤', () => {
  const snake = parseInline('foo_bar_baz __bold__ foo__bar__baz');
  assert.equal(snake.filter((n) => n.type === 'italic').length, 0);
  assert.equal(snake.filter((n) => n.type === 'bold').length, 1);
  assert.ok(textOf(snake).includes('foo_bar_baz'));
  assert.ok(textOf(snake).includes('foo__bar__baz'));

  const url = parseInline('看 https://example.com/_path_/a_b_c?x=1_2 这个地址');
  assert.equal(url.filter((n) => n.type === 'italic').length, 0);
  assert.equal(url.filter((n) => n.type === 'bold').length, 0);
  assert.ok(textOf(url).includes('https://example.com/_path_/a_b_c?x=1_2'));

  const linkLabel = parseInline('[https://example.com/_path_](https://example.com/_path_)');
  assert.equal(linkLabel.length, 1);
  assert.equal(linkLabel[0]?.type, 'link');
  if (linkLabel[0]?.type === 'link') {
    assert.equal(textOf(linkLabel[0].children), 'https://example.com/_path_');
  }
});

test('有序/无序列表与多级缩进、行内组合', () => {
  const blocks = parseMarkdown(
    [
      '- 第一项 **加粗** `code` [链接](https://example.com)',
      '  - 子项 *斜体*',
      '    1. 孙项',
      '- 第二项',
      '',
      '3. 从三开始',
      '4. 第四项',
    ].join('\n'),
  );
  assert.equal(blocks[0]?.type, 'list');
  if (blocks[0]?.type === 'list') {
    assert.equal(blocks[0].ordered, false);
    assert.equal(blocks[0].items.length, 2);
    const firstBlocks = blocks[0].items[0]!.blocks;
    assert.equal(firstBlocks[0]?.type, 'paragraph');
    if (firstBlocks[0]?.type === 'paragraph') {
      assert.ok(hasType(firstBlocks[0].inlines, 'bold'));
      assert.ok(hasType(firstBlocks[0].inlines, 'code'));
      assert.ok(hasType(firstBlocks[0].inlines, 'link'));
    }
    const nested = firstBlocks.find((b) => b.type === 'list');
    assert.ok(nested && nested.type === 'list');
    if (nested && nested.type === 'list') {
      assert.equal(nested.ordered, false);
      const grand = nested.items[0]!.blocks.find((b) => b.type === 'list');
      assert.ok(grand && grand.type === 'list');
      if (grand && grand.type === 'list') assert.equal(grand.ordered, true);
    }
  }
  const ordered = blocks[1];
  assert.equal(ordered?.type, 'list');
  if (ordered?.type === 'list') {
    assert.equal(ordered.ordered, true);
    assert.equal(ordered.start, 3);
    assert.equal(ordered.items.length, 2);
  }
});

test('围栏代码块：语言、缩进、未闭合流式态、内部语法不解析', () => {
  const closed = parseMarkdown('```ts\nconst a = **not bold**;\n  indented();\n```\n后文');
  assert.equal(closed[0]?.type, 'code');
  if (closed[0]?.type === 'code') {
    assert.equal(closed[0].language, 'ts');
    assert.equal(closed[0].text, 'const a = **not bold**;\n  indented();');
  }
  assert.equal(closed[1]?.type, 'paragraph');

  const streaming = parseMarkdown('```js\nconst x = [1, 2');
  assert.equal(streaming.length, 1);
  assert.equal(streaming[0]?.type, 'code');
  if (streaming[0]?.type === 'code') {
    assert.equal(streaming[0].language, 'js');
    assert.equal(streaming[0].text, 'const x = [1, 2');
  }

  const indentedFence = parseMarkdown('  ```\n  line1\n    line2\n  ```');
  assert.equal(indentedFence[0]?.type, 'code');
  if (indentedFence[0]?.type === 'code') assert.equal(indentedFence[0].text, 'line1\n  line2');

  const tilde = parseMarkdown('~~~py\nprint(1)\n~~~');
  assert.equal(tilde[0]?.type, 'code');
  if (tilde[0]?.type === 'code') assert.equal(tilde[0].language, 'py');
});

test('引用块：连行、嵌套与内部块', () => {
  const blocks = parseMarkdown('> 第一行\n> **第二行**\n>> 嵌套引用\n> - 列表项');
  assert.equal(blocks.length, 1);
  assert.equal(blocks[0]?.type, 'blockquote');
  if (blocks[0]?.type === 'blockquote') {
    const inner = blocks[0].blocks;
    assert.equal(inner[0]?.type, 'paragraph');
    if (inner[0]?.type === 'paragraph') {
      assert.ok(textOf(inner[0].inlines).includes('第一行'));
      assert.ok(hasType(inner[0].inlines, 'bold'));
    }
    assert.ok(inner.some((b: Block) => b.type === 'blockquote'));
    assert.ok(inner.some((b: Block) => b.type === 'list'));
  }
});

test('分隔线三种写法', () => {
  for (const marker of ['---', '***', '___', '- - -', '* * *']) {
    const blocks = parseMarkdown(`上\n\n${marker}\n\n下`);
    assert.deepEqual(blocks.map((b) => b.type), ['paragraph', 'hr', 'paragraph']);
  }
});

test('GFM 表格：对齐、转义竖线、流式半截行不崩溃', () => {
  const blocks = parseMarkdown(
    [
      '| 名称 | 值 | 备注 |',
      '| :--- | :---: | ---: |',
      '| **电量** | `80%` | a \\| b |',
      '| 只有一列 |',
      '| 多 | 出 | 的 | 列 |',
    ].join('\n'),
  );
  assert.equal(blocks[0]?.type, 'table');
  if (blocks[0]?.type === 'table') {
    assert.deepEqual(blocks[0].align, ['left', 'center', 'right']);
    assert.equal(blocks[0].header.length, 3);
    assert.equal(blocks[0].rows.length, 3);
    assert.ok(hasType(blocks[0].header[0]!, 'text'));
    const firstRow = blocks[0].rows[0]!;
    assert.ok(hasType(firstRow[0]!, 'bold'));
    assert.ok(hasType(firstRow[1]!, 'code'));
    assert.equal(textOf(firstRow[2]!), 'a | b');
    assert.equal(blocks[0].rows[1]!.length, 3);
    assert.equal(textOf(blocks[0].rows[1]![1]!), '');
    assert.equal(blocks[0].rows[2]!.length, 3);
  }

  const streamingHeader = parseMarkdown('| A | B |\n| ---');
  assert.equal(streamingHeader.length, 1);
  assert.equal(streamingHeader[0]?.type, 'paragraph');
  if (streamingHeader[0]?.type === 'paragraph') {
    assert.equal(textOf(streamingHeader[0].inlines), '| A | B |\n| ---');
  }
});

test('流式半截表格分隔行单调切换，无 table → paragraph → table 抖动', () => {
  const header = '|A|B|\n';
  for (const delimiter of ['|:-|:-|', '| --- | --- |']) {
    let seenTable = false;
    for (let len = 1; len <= delimiter.length; len += 1) {
      const prefix = delimiter.slice(0, len);
      const blocks = parseMarkdown(header + prefix);
      const type = blocks[0]?.type;
      if (type === 'table') {
        seenTable = true;
      } else if (seenTable) {
        assert.fail(`分隔行前缀 ${JSON.stringify(prefix)} 从 table 回退为 ${type}`);
      }
    }
    assert.equal(seenTable, true, `完整分隔行 ${delimiter} 应解析为表格`);
    assert.equal(parseMarkdown(header + delimiter)[0]?.type, 'table');
  }
  assert.equal(parseMarkdown(header + '|:-')[0]?.type, 'paragraph');
  assert.equal(parseMarkdown(header + '|:-|')[0]?.type, 'paragraph');
  assert.equal(parseMarkdown(header + '|:-|:-')[0]?.type, 'table');
  assert.equal(parseMarkdown(header + '|:-|:-|')[0]?.type, 'table');
});

test('表格列/行/单元格超限或列数不匹配时安全回退为段落', () => {
  const cols200 = Array.from({ length: 200 }, (_, i) => `h${i}`);
  const header200 = `|${cols200.join('|')}|`;
  const rows200 = Array.from({ length: 200 }, () => '|x|').join('\n');
  const mismatch = parseMarkdown(`${header200}\n|---|\n${rows200}`);
  assert.equal(mismatch.length, 1);
  assert.equal(mismatch[0]?.type, 'paragraph');
  if (mismatch[0]?.type === 'paragraph') {
    const text = textOf(mismatch[0].inlines);
    assert.ok(text.includes('h199'));
    assert.ok(text.includes('|x|'));
  }

  const cols21 = Array.from({ length: MAX_TABLE_COLS + 1 }, (_, i) => `h${i}`);
  const overCols = parseMarkdown(
    `|${cols21.join('|')}|\n|${cols21.map(() => '---').join('|')}|`,
  );
  assert.equal(overCols.length, 1);
  assert.equal(overCols[0]?.type, 'paragraph');
  if (overCols[0]?.type === 'paragraph') {
    assert.ok(textOf(overCols[0].inlines).includes(`h${MAX_TABLE_COLS}`));
  }

  const rows101 = Array.from({ length: MAX_TABLE_ROWS + 1 }, () => '|x|y|').join('\n');
  const overRows = parseMarkdown(`|A|B|\n|---|---|\n${rows101}`);
  assert.equal(overRows.length, 1);
  assert.equal(overRows[0]?.type, 'paragraph');

  const cols20 = Array.from({ length: MAX_TABLE_COLS }, (_, i) => `h${i}`);
  const rows50 = Array.from(
    { length: 50 },
    () => `|${cols20.map(() => 'x').join('|')}|`,
  ).join('\n');
  assert.ok(MAX_TABLE_COLS * 50 + MAX_TABLE_COLS > MAX_TABLE_CELLS);
  const overCells = parseMarkdown(
    `|${cols20.join('|')}|\n|${cols20.map(() => '---').join('|')}|\n${rows50}`,
  );
  assert.equal(overCells.length, 1);
  assert.equal(overCells[0]?.type, 'paragraph');
});

test('表格共享列宽估算：短表头 + 长首列时所有行同列同宽', () => {
  const header = [parseInline('A'), parseInline('B')];
  const rows = [
    [parseInline('x'.repeat(50)), parseInline('y')],
    [parseInline('short'), parseInline('z'.repeat(20))],
  ];
  const widths = computeTableColumnWidths(header, rows);
  assert.deepEqual(widths, [TABLE_COLUMN_MAX_WIDTH, 20 * 7 + 16]);
  assert.ok(widths[0]! > widths[1]!);
  assert.ok(widths[0]! <= TABLE_COLUMN_MAX_WIDTH);
  assert.ok(widths[1]! >= TABLE_COLUMN_MIN_WIDTH);
  const renderer = read(RENDERER);
  assert.match(renderer, /computeTableColumnWidths\(block\.header, block\.rows\)/);
  assert.equal((renderer.match(/width=\{columnWidths\[cellIndex\]/g) ?? []).length, 2);
});

test('尾部空白与列表空行性能守卫（均 <50ms）', () => {
  const spaces = ' '.repeat(20000);

  const paraStart = performance.now();
  const para = parseMarkdown(`a${spaces}b`);
  const paraMs = performance.now() - paraStart;
  assert.equal(para[0]?.type, 'paragraph');
  if (para[0]?.type === 'paragraph') {
    assert.equal(textOf(para[0].inlines), `a${spaces}b`);
  }
  assert.ok(paraMs < 50, `段落尾部空白耗时 ${paraMs.toFixed(2)}ms`);

  const headStart = performance.now();
  const heading = parseMarkdown(`# a${spaces}b`);
  const headMs = performance.now() - headStart;
  assert.equal(heading[0]?.type, 'heading');
  if (heading[0]?.type === 'heading') {
    assert.equal(heading[0].level, 1);
    assert.equal(textOf(heading[0].inlines), `a${spaces}b`);
  }
  assert.ok(headMs < 50, `标题尾部空白耗时 ${headMs.toFixed(2)}ms`);

  const listStart = performance.now();
  const list = parseMarkdown(`- a${'\n'.repeat(20000)}  b`);
  const listMs = performance.now() - listStart;
  assert.equal(list[0]?.type, 'list');
  if (list[0]?.type === 'list') {
    assert.equal(list[0].items.length, 1);
    const texts = list[0].items[0]!.blocks
      .filter((b): b is Extract<Block, { type: 'paragraph' }> => b.type === 'paragraph')
      .map((b) => textOf(b.inlines));
    assert.deepEqual(texts, ['a', 'b']);
  }
  assert.ok(listMs < 50, `列表空行耗时 ${listMs.toFixed(2)}ms`);
});

test('链接仅允许安全协议，拒绝 javascript:/data:/file: 等', () => {
  for (const url of ['https://example.com/a?b=1', 'http://example.com', 'mailto:a@b.com', 'HTTPS://EXAMPLE.COM']) {
    assert.equal(isSafeLinkUrl(url), true, `应允许 ${url}`);
  }
  for (const url of [
    'javascript:alert(1)',
    'JavaScript:alert(1)',
    'data:text/html,<script>alert(1)</script>',
    'file:///etc/passwd',
    'vbscript:msgbox(1)',
    '//example.com',
    'https://',
    'https:///path',
    'mailto:',
    'https://example.com/a b',
    'https://example.com/\u0000x',
  ]) {
    assert.equal(isSafeLinkUrl(url), false, `应拒绝 ${url}`);
  }

  const nodes = parseInline(
    '[安全](https://example.com) [不安全](javascript:alert(1)) [数据](data:text/html,x) [文件](file:///etc/passwd)',
  );
  const links = nodes.filter((n) => n.type === 'link');
  assert.equal(links.length, 1);
  if (links[0]?.type === 'link') {
    assert.equal(links[0].href, 'https://example.com');
    assert.equal(textOf(links[0].children), '安全');
  }
  assert.equal(textOf(nodes).includes('javascript:alert(1)'), true);
  assert.equal(textOf(nodes).includes('data:text/html,x'), true);
  assert.equal(textOf(nodes).includes('file:///etc/passwd'), true);
  // 未闭合/半截链接退化为字面文本
  const half = parseInline('[半截](https://example.com/a');
  assert.equal(half.filter((n) => n.type === 'link').length, 0);
  assert.equal(textOf(half), '[半截](https://example.com/a');
});

test('链接目标与主机校验：拒绝裸空格/空主机，支持合法 title', () => {
  for (const url of [
    'https://a.com:8080/path',
    'https://user@example.com',
    'https://[::1]:443/x',
    'https://例子.中国/',
    'https://a.com./',
    'mailto:?subject=Hi',
    'https://[2001:db8::192.0.2.1]',
    'https://[::ffff:192.0.2.1]',
    'https://127.0.0.1',
  ]) {
    assert.equal(isSafeLinkUrl(url), true, `应允许 ${url}`);
  }
  for (const url of [
    'https://?x',
    'https:///a',
    'https://#bar',
    'https://:80',
    'https://a..com',
    'https://-bad.com',
    'https://a.com:abc',
    'https://[abc]',
    'https://[1:2:3:4:5:6:7]',
    'https://[192.0.2.1::]',
    'https://999.999.999.999',
    'https://127.0.0.01',
  ]) {
    assert.equal(isSafeLinkUrl(url), false, `应拒绝 ${url}`);
  }
  const chineseLink = parseInline('[官网](https://例子.中国/)');
  assert.equal(chineseLink[0]?.type, 'link');
  if (chineseLink[0]?.type === 'link') assert.equal(chineseLink[0].href, 'https://例子.中国/');
  for (const source of [
    '[x](https://a.com/a b)',
    '[x](https://?x)',
    '[x](https:///a)',
    '[x](https://#bar)',
    '[x](https://a.com/a "title" extra)',
  ]) {
    const nodes = parseInline(source);
    assert.equal(nodes.filter((n) => n.type === 'link').length, 0, source);
    assert.equal(textOf(nodes), source, source);
  }
  const titled = parseInline('[x](https://a.com/a "title")');
  assert.equal(titled.length, 1);
  assert.equal(titled[0]?.type, 'link');
  if (titled[0]?.type === 'link') {
    assert.equal(titled[0].href, 'https://a.com/a');
    assert.equal(textOf(titled[0].children), 'x');
  }
  const singleQuoted = parseInline("[x](https://a.com/a 'title')");
  assert.equal(singleQuoted[0]?.type, 'link');
  if (singleQuoted[0]?.type === 'link') assert.equal(singleQuoted[0].href, 'https://a.com/a');
});

test('裸 URL 掩码不吞闭合强调符与中文句读，保留路径下划线', () => {
  const boldUrl = parseInline('**https://example.com/a_b**');
  assert.equal(boldUrl.length, 1);
  assert.equal(boldUrl[0]?.type, 'bold');
  if (boldUrl[0]?.type === 'bold') {
    assert.equal(textOf(boldUrl[0].children), 'https://example.com/a_b');
  }

  const mixed = parseInline('https://a.cn，**重点**');
  assert.equal(textOf(mixed), 'https://a.cn，重点');
  const bold = mixed.find((n) => n.type === 'bold');
  assert.ok(bold && bold.type === 'bold');
  if (bold && bold.type === 'bold') assert.equal(textOf(bold.children), '重点');

  const italicUrl = parseInline('_https://example.com/a_b_');
  assert.equal(italicUrl.length, 1);
  assert.equal(italicUrl[0]?.type, 'italic');
  if (italicUrl[0]?.type === 'italic') {
    assert.equal(textOf(italicUrl[0].children), 'https://example.com/a_b');
  }

  for (const url of [
    'https://a.com/a_(b)_c',
    'https://a.com/__init__/x',
    'https://a.com/a_(b)',
    'https://a.com/a_b)',
  ]) {
    const nodes = parseInline(url);
    assert.equal(nodes.length, 1, url);
    assert.equal(nodes[0]?.type, 'text', url);
    if (nodes[0]?.type === 'text') assert.equal(nodes[0].text, url);
  }
});

test('列表内分隔线优先终止列表，不吞后续正文', () => {
  const blocks = parseMarkdown('- a\n- - -\n正文');
  assert.deepEqual(blocks.map((b) => b.type), ['list', 'hr', 'paragraph']);
  if (blocks[0]?.type === 'list') {
    assert.equal(blocks[0].items.length, 1);
    const first = blocks[0].items[0]!.blocks[0];
    assert.equal(first?.type, 'paragraph');
    if (first?.type === 'paragraph') assert.equal(textOf(first.inlines), 'a');
  }
  if (blocks[2]?.type === 'paragraph') assert.equal(textOf(blocks[2].inlines), '正文');
});

test('列表末尾空行/越界流式前缀零崩溃且结构合理', () => {
  const listCases = ['- a\n', '1. a\r\n', '- a\n\n', '- a\n  '];
  for (const source of listCases) {
    assert.doesNotThrow(() => parseMarkdown(source), source);
    const blocks = parseMarkdown(source);
    assert.equal(blocks.length, 1, source);
    assert.equal(blocks[0]?.type, 'list', source);
    if (blocks[0]?.type === 'list') {
      assert.equal(blocks[0].items.length, 1, source);
      const para = blocks[0].items[0]!.blocks[0];
      assert.equal(para?.type, 'paragraph', source);
      if (para?.type === 'paragraph') assert.equal(textOf(para.inlines), 'a', source);
    }
  }
  const quoted = parseMarkdown('> - a\n> ');
  assert.equal(quoted.length, 1);
  assert.equal(quoted[0]?.type, 'blockquote');
  if (quoted[0]?.type === 'blockquote') {
    const list = quoted[0].blocks[0];
    assert.equal(list?.type, 'list');
    if (list?.type === 'list') {
      const para = list.items[0]!.blocks[0];
      assert.equal(para?.type, 'paragraph');
      if (para?.type === 'paragraph') assert.equal(textOf(para.inlines), 'a');
    }
  }
});

test('列表内缩进分隔线与围栏代码块不被外层 hr 拆碎', () => {
  const ordered = parseMarkdown('1. a\n   ---\n   b\n2. c');
  assert.equal(ordered.length, 1);
  assert.equal(ordered[0]?.type, 'list');
  if (ordered[0]?.type === 'list') {
    assert.equal(ordered[0].items.length, 2);
    const first = ordered[0].items[0]!.blocks;
    assert.deepEqual(first.map((b) => b.type), ['paragraph', 'hr', 'paragraph']);
    const texts = first
      .filter((b): b is Extract<Block, { type: 'paragraph' }> => b.type === 'paragraph')
      .map((b) => textOf(b.inlines));
    assert.deepEqual(texts, ['a', 'b']);
    const second = ordered[0].items[1]!.blocks[0];
    assert.equal(second?.type, 'paragraph');
    if (second?.type === 'paragraph') assert.equal(textOf(second.inlines), 'c');
  }

  const fenced = parseMarkdown(
    '- a\n  ```yaml\n  ---\n  x: y\n  ```\n- b\n\n正文',
  );
  assert.deepEqual(fenced.map((b) => b.type), ['list', 'paragraph']);
  if (fenced[0]?.type === 'list') {
    assert.equal(fenced[0].items.length, 2);
    const first = fenced[0].items[0]!.blocks;
    assert.deepEqual(first.map((b) => b.type), ['paragraph', 'code']);
    const code = first[1];
    assert.equal(code?.type, 'code');
    if (code?.type === 'code') {
      assert.equal(code.language, 'yaml');
      assert.equal(code.text, '---\nx: y');
    }
    const second = fenced[0].items[1]!.blocks[0];
    assert.equal(second?.type, 'paragraph');
    if (second?.type === 'paragraph') assert.equal(textOf(second.inlines), 'b');
  }
  if (fenced[1]?.type === 'paragraph') assert.equal(textOf(fenced[1].inlines), '正文');
});

test('嵌套列表内围栏不越界，未闭合围栏退缩进不吞同级项与标题', () => {
  const closed = parseMarkdown(
    '- 外层\n  - ```js\n    x\n    ```\n- 末项\n\n# 总结\n正文',
  );
  assert.deepEqual(closed.map((b) => b.type), ['list', 'heading', 'paragraph']);
  if (closed[0]?.type === 'list') {
    assert.equal(closed[0].items.length, 2);
    const first = closed[0].items[0]!.blocks;
    assert.deepEqual(first.map((b) => b.type), ['paragraph', 'list']);
    if (first[0]?.type === 'paragraph') assert.equal(textOf(first[0].inlines), '外层');
    const nested = first[1];
    assert.equal(nested?.type, 'list');
    if (nested?.type === 'list') {
      assert.equal(nested.items.length, 1);
      const code = nested.items[0]!.blocks[0];
      assert.equal(code?.type, 'code');
      if (code?.type === 'code') {
        assert.equal(code.language, 'js');
        assert.equal(code.text, 'x');
      }
    }
    const second = closed[0].items[1]!.blocks[0];
    assert.equal(second?.type, 'paragraph');
    if (second?.type === 'paragraph') assert.equal(textOf(second.inlines), '末项');
  }
  if (closed[1]?.type === 'heading') {
    assert.equal(closed[1].level, 1);
    assert.equal(textOf(closed[1].inlines), '总结');
  }
  if (closed[2]?.type === 'paragraph') assert.equal(textOf(closed[2].inlines), '正文');

  const unclosed = parseMarkdown(
    '- 外层\n  - ```js\n    x\n- 末项\n\n# 总结\n正文',
  );
  assert.deepEqual(unclosed.map((b) => b.type), ['list', 'heading', 'paragraph']);
  if (unclosed[0]?.type === 'list') {
    assert.equal(unclosed[0].items.length, 2);
    const first = unclosed[0].items[0]!.blocks;
    assert.deepEqual(first.map((b) => b.type), ['paragraph', 'list']);
    const nested = first[1];
    assert.equal(nested?.type, 'list');
    if (nested?.type === 'list') {
      const code = nested.items[0]!.blocks[0];
      assert.equal(code?.type, 'code');
      if (code?.type === 'code') {
        assert.equal(code.language, 'js');
        assert.equal(code.text, 'x');
      }
    }
    const second = unclosed[0].items[1]!.blocks[0];
    assert.equal(second?.type, 'paragraph');
    if (second?.type === 'paragraph') assert.equal(textOf(second.inlines), '末项');
  }
  if (unclosed[1]?.type === 'heading') assert.equal(textOf(unclosed[1].inlines), '总结');
  if (unclosed[2]?.type === 'paragraph') assert.equal(textOf(unclosed[2].inlines), '正文');

  for (const source of [
    '- a\n  ```js\n  x\n正文',
    '- 外层\n  - ```js\n    x\n正文',
  ]) {
    const blocks = parseMarkdown(source);
    assert.deepEqual(blocks.map((b) => b.type), ['list', 'paragraph'], source);
    if (blocks[1]?.type === 'paragraph') {
      assert.equal(textOf(blocks[1].inlines), '正文', source);
    }
  }

  const tilde = parseMarkdown('- a\n  ~~~\n  - - -\n  ~~~\n- b');
  assert.equal(tilde.length, 1);
  assert.equal(tilde[0]?.type, 'list');
  if (tilde[0]?.type === 'list') {
    assert.equal(tilde[0].items.length, 2);
    const first = tilde[0].items[0]!.blocks;
    assert.deepEqual(first.map((b) => b.type), ['paragraph', 'code']);
    const code = first[1];
    assert.equal(code?.type, 'code');
    if (code?.type === 'code') assert.equal(code.text, '- - -');
    const second = tilde[0].items[1]!.blocks[0];
    assert.equal(second?.type, 'paragraph');
    if (second?.type === 'paragraph') assert.equal(textOf(second.inlines), 'b');
  }
});

test('重复超限表格区域一次消费为单个段落（≤5 块且 <50ms）', () => {
  const source = '|-|\n'.repeat(5000);
  const start = performance.now();
  const blocks = parseMarkdown(source);
  const elapsed = performance.now() - start;
  assert.ok(blocks.length <= 5, `重复超限表格生成了 ${blocks.length} 个块`);
  assert.equal(blocks.length, 1);
  assert.equal(blocks[0]?.type, 'paragraph');
  if (blocks[0]?.type === 'paragraph') {
    assert.ok(textOf(blocks[0].inlines).includes('|-|'));
  }
  assert.ok(elapsed < 50, `重复超限表格耗时 ${elapsed.toFixed(2)}ms`);
});

test('超宽表回退段落在列表起始处停止，不吞并后续列表', () => {
  const cols21 = Array.from({ length: MAX_TABLE_COLS + 1 }, (_, i) => `h${i}`);
  const source = `|${cols21.join('|')}|\n|${cols21.map(() => '---').join('|')}|\n- a | b`;
  const blocks = parseMarkdown(source);
  assert.deepEqual(blocks.map((b) => b.type), ['paragraph', 'list']);
  if (blocks[0]?.type === 'paragraph') {
    const text = textOf(blocks[0].inlines);
    assert.ok(text.includes('h20'));
    assert.ok(!text.includes('a | b'));
  }
  if (blocks[1]?.type === 'list') {
    assert.equal(blocks[1].items.length, 1);
    const para = blocks[1].items[0]!.blocks[0];
    assert.equal(para?.type, 'paragraph');
    if (para?.type === 'paragraph') assert.equal(textOf(para.inlines), 'a | b');
  }
});

test('有序列表序号宽度自适应，引用条/分隔线/表格网格对比度达标', () => {
  assert.equal(computeListMarkerWidth(false, 1, 1), 12);
  assert.equal(computeListMarkerWidth(true, 1, 1), 24);
  assert.equal(computeListMarkerWidth(true, 1000, 1), 44);
  assert.ok(computeListMarkerWidth(true, 1000, 1) >= 4 * 7 + 8);
  assert.equal(computeListMarkerWidth(true, 999, 2), 44);
  const renderer = read(RENDERER);
  assert.match(renderer, /computeListMarkerWidth\(block\.ordered, block\.start, block\.items\.length\)/);
  assert.match(renderer, /minWidth: markerWidth/);
  assert.ok(!renderer.includes('width: block.ordered ? 24 : 12'));

  const hexToRgb = (hex: string): [number, number, number] => {
    let h = hex.trim().replace('#', '');
    if (h.length === 3) h = h.split('').map((c) => c + c).join('');
    return [
      parseInt(h.slice(0, 2), 16),
      parseInt(h.slice(2, 4), 16),
      parseInt(h.slice(4, 6), 16),
    ];
  };
  const luminance = (hex: string): number => {
    const [r, g, b] = hexToRgb(hex).map((channel) => {
      const c = channel / 255;
      return c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
    });
    return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
  };
  const contrast = (fg: string, bg: string): number => {
    const lf = luminance(fg);
    const lb = luminance(bg);
    return (Math.max(lf, lb) + 0.05) / (Math.min(lf, lb) + 0.05);
  };
  for (const [name, palette] of [
    ['light', LIGHT_COLORS],
    ['dark', DARK_COLORS],
  ] as const) {
    const lineColor = palette['on-surface-variant']!;
    for (const bgToken of ['surface-container-low', 'surface-container-high']) {
      const ratio = contrast(lineColor, palette[bgToken]!);
      assert.ok(ratio >= 3, `${name} ${lineColor} on ${bgToken} = ${ratio.toFixed(2)} < 3`);
    }
  }
});

test('嵌套组合：加粗含斜体、引用含列表、列表含行内格式', () => {
  const boldItalic = parseInline('**加粗 *斜体* 加粗**');
  assert.equal(boldItalic.length, 1);
  assert.equal(boldItalic[0]?.type, 'bold');
  if (boldItalic[0]?.type === 'bold') {
    assert.ok(boldItalic[0].children.some((n) => n.type === 'italic'));
  }

  const triple = parseInline('***又粗又斜***');
  assert.equal(triple[0]?.type, 'bold');
  if (triple[0]?.type === 'bold') {
    assert.ok(triple[0].children.some((n) => n.type === 'italic'));
  }

  const quoteList = parseMarkdown('> - **项** 与 `code`\n>   - [链接](https://example.com)');
  assert.equal(quoteList[0]?.type, 'blockquote');
  if (quoteList[0]?.type === 'blockquote') {
    const list = quoteList[0].blocks[0];
    assert.equal(list?.type, 'list');
  }
});

test('未闭合流式前缀全部安全降级为字面文本', () => {
  const cases = [
    '**半截加粗',
    '__半截__',
    '~~半截删除',
    '`半截代码',
    '```js\n半截代码块',
    '[文字](https://example.com',
    '[文字]',
    '**粗 *斜',
    '| A | B |\n| ---',
    '| A | B |\n| --- | --- |\n| 1',
    '> 引用未闭合',
    '- 列表未闭合',
  ];
  for (const source of cases) {
    assert.doesNotThrow(() => parseMarkdown(source), `解析不应抛错：${source}`);
  }
  assert.equal(textOf(parseInline('**半截加粗')), '**半截加粗');
  assert.equal(textOf(parseInline('~~半截删除')), '~~半截删除');
  assert.equal(textOf(parseInline('`半截代码')), '`半截代码');
  assert.equal(textOf(parseInline('[文字]')), '[文字]');
  assert.equal(textOf(parseInline('**粗 *斜')), '**粗 *斜');
});

test('HTML 标签按字面文本保留，不生成 HTML 节点', () => {
  const blocks = parseMarkdown('<script>alert(1)</script>\n\n<b>加粗</b>');
  assert.equal(blocks.length, 2);
  for (const block of blocks) assert.equal(block.type, 'paragraph');
  if (blocks[0]?.type === 'paragraph') {
    assert.equal(textOf(blocks[0].inlines), '<script>alert(1)</script>');
  }
  if (blocks[1]?.type === 'paragraph') {
    assert.equal(textOf(blocks[1].inlines), '<b>加粗</b>');
  }
});

test('超长文本/重复分隔符/长 URL 保持线性且不抛错', () => {
  const longStars = '*'.repeat(20000);
  const longUnderscores = 'a_b_c_'.repeat(4000);
  const longBackticks = '`a'.repeat(8000);
  const longUrl = `https://example.com/${'a_b_'.repeat(5000)}`;
  const start = Date.now();
  assert.equal(textOf(parseInline(longStars)), longStars);
  assert.ok(textOf(parseInline(longUnderscores)).includes('a_b_c_'));
  assert.doesNotThrow(() => parseInline(longBackticks));
  assert.ok(textOf(parseInline(longUrl)).includes('https://example.com/'));
  assert.doesNotThrow(() => parseMarkdown(`${longUrl}\n\n${'- 列表项 '.repeat(2000)}`));
  const elapsed = Date.now() - start;
  assert.ok(elapsed < 2000, `长文本解析耗时过长：${elapsed}ms`);
});

test('链接长按防误触守卫：短按打开、长按复制并拦截跳转、下次短按恢复、非安全协议拦截', () => {
  const renderer = read(RENDERER);
  const start = renderer.indexOf('export const LINK_LONG_PRESS_GUARD_MS');
  const end = renderer.indexOf('\ntype Palette', start);
  assert.ok(start >= 0 && end > start, '未找到链接按压守卫 helper');
  const helperSource = renderer.slice(start, end).replace(/\bexport\s+/g, '');
  const helperJs =
    stripTypeScriptTypes(helperSource) +
    '; return { createLinkPressGuard, LINK_LONG_PRESS_GUARD_MS };';
  const helper = new Function('isSafeLinkUrl', helperJs)(isSafeLinkUrl) as {
    LINK_LONG_PRESS_GUARD_MS: number;
    createLinkPressGuard: (
      href: string,
      actions: {
        openUrl: (href: string) => void;
        copyUrl: (href: string) => void;
        showCopied: () => void;
      },
    ) => {
      onPressIn: (now?: number) => void;
      onPressOut: (now?: number) => void;
      onPress: (now?: number) => boolean;
      onLongPress: () => boolean;
    };
  };
  assert.equal(helper.LINK_LONG_PRESS_GUARD_MS, 450);

  const events: string[] = [];
  const href = 'https://example.com/a';
  const actions = {
    openUrl: (url: string) => events.push(`open:${url}`),
    copyUrl: (url: string) => events.push(`copy:${url}`),
    showCopied: () => events.push('toast'),
  };
  const guard = helper.createLinkPressGuard(href, actions);

  guard.onPressIn(1000);
  guard.onPressOut(1120);
  assert.equal(guard.onPress(1120), true);
  assert.deepEqual(events, [`open:${href}`]);

  events.length = 0;
  guard.onPressIn(2000);
  assert.equal(guard.onLongPress(), true);
  guard.onPressOut(3200);
  assert.equal(guard.onPress(3200), false);
  assert.deepEqual(events, [`copy:${href}`, 'toast']);

  events.length = 0;
  guard.onPressIn(4000);
  guard.onPressOut(4080);
  assert.equal(guard.onPress(4080), true);
  assert.deepEqual(events, [`open:${href}`]);

  events.length = 0;
  guard.onPressIn(6000);
  guard.onPressOut(6600);
  assert.equal(guard.onPress(6600), false);
  assert.deepEqual(events, [], '漏发 onLongPress 时超过阈值释放也不得打开');

  events.length = 0;
  guard.onPressIn(7000);
  assert.equal(guard.onPress(7500), false);
  guard.onPressOut(7500);
  assert.deepEqual(events, []);

  events.length = 0;
  guard.onPressIn(8000);
  guard.onPressOut(8050);
  assert.equal(guard.onPress(8050), true);
  assert.deepEqual(events, [`open:${href}`]);

  const unsafeEvents: string[] = [];
  const unsafe = helper.createLinkPressGuard('javascript:alert(1)', {
    openUrl: (url) => unsafeEvents.push(`open:${url}`),
    copyUrl: (url) => unsafeEvents.push(`copy:${url}`),
    showCopied: () => unsafeEvents.push('toast'),
  });
  unsafe.onPressIn(0);
  unsafe.onPressOut(50);
  assert.equal(unsafe.onPress(50), false);
  unsafe.onPressIn(100);
  assert.equal(unsafe.onLongPress(), false);
  unsafe.onPressOut(700);
  assert.equal(unsafe.onPress(700), false);
  assert.deepEqual(unsafeEvents, []);
});

test('resolveTableColumnWidths：未测量原样、窄表放大、2 列收敛、宽表保持原宽', () => {
  const renderer = read(RENDERER);
  const start = renderer.indexOf('export function resolveTableColumnWidths');
  const end = renderer.indexOf('\nfunction TableCell(', start);
  assert.ok(start >= 0 && end > start, '未找到表格列宽纯函数');
  const helperSource = renderer.slice(start, end).replace(/\bexport\s+/g, '');
  const helperJs =
    stripTypeScriptTypes(helperSource) + '; return resolveTableColumnWidths;';
  const resolve = new Function('TABLE_COLUMN_MIN_WIDTH', helperJs)(
    TABLE_COLUMN_MIN_WIDTH,
  ) as (rawWidths: readonly number[], containerWidth: number) => number[];

  const raw = [88, 76];
  const unmeasured = resolve(raw, 0);
  assert.deepEqual(unmeasured, [88, 76]);
  assert.notEqual(unmeasured, raw, '未测量时应返回副本而非原数组');

  const narrow = resolve([88, 76], 300);
  assert.deepEqual(narrow, [160, 140]);
  assert.equal(narrow.reduce((sum, width) => sum + width, 0), 300);

  for (const [rawWidths, containerWidth] of [
    [[240, 100], 300],
    [[240, 88], 300],
    [[240, 76], 280],
  ] as const) {
    const effective = resolve(rawWidths, containerWidth);
    assert.equal(effective.length, 2);
    assert.equal(effective.reduce((sum, width) => sum + width, 0), containerWidth);
    assert.ok(effective[0]! >= TABLE_COLUMN_MIN_WIDTH, `${rawWidths} 首列低于下限`);
    assert.ok(effective[1]! >= TABLE_COLUMN_MIN_WIDTH, `${rawWidths} 次列低于下限`);
    assert.ok(effective[0]! > effective[1]!, `${rawWidths} 应保持长首列权重`);
  }
  assert.deepEqual(resolve([240, 76], 280), [204, 76]);

  const wide = resolve([140, 100, 120, 100, 140], 300);
  assert.deepEqual(wide, [140, 100, 120, 100, 140]);
});

test('链接长按接入复制与轻提示，表格使用固定列宽与实测容器宽度', () => {
  const renderer = read(RENDERER);
  assert.match(renderer, /Clipboard\.setString\(href\)/);
  assert.match(renderer, /ToastAndroid\.show\(/);
  assert.match(renderer, /onPressIn=\{\(\) => guard\.onPressIn\(\)\}/);
  assert.match(renderer, /onPressOut=\{\(\) => guard\.onPressOut\(\)\}/);
  assert.match(renderer, /onLongPress=\{\(\) => guard\.onLongPress\(\)\}/);
  assert.match(renderer, /onPress=\{\(\) => guard\.onPress\(\)\}/);

  const cellStart = renderer.indexOf('function TableCell(');
  const cellEnd = renderer.indexOf('function TableBlock(', cellStart);
  assert.ok(cellStart >= 0 && cellEnd > cellStart);
  const cell = renderer.slice(cellStart, cellEnd);
  assert.match(cell, /width: width/);
  assert.match(cell, /flexGrow: 0/);
  assert.match(cell, /flexShrink: 0/);
  assert.ok(!cell.includes('flexBasis'));
  assert.ok(!cell.includes('minWidth: width'));
  assert.ok(!cell.includes('maxWidth: width'));
  assert.match(cell, /last\s*\?\s*\{\}\s*:\s*\{\s*borderRightWidth:\s*1/);
  assert.match(cell, /width: '100%'/);
  assert.match(cell, /flexShrink: 1/);

  const tableStart = renderer.indexOf('function TableBlock(');
  const tableEnd = renderer.indexOf('function BlockView(', tableStart);
  assert.ok(tableStart >= 0 && tableEnd > tableStart);
  const table = renderer.slice(tableStart, tableEnd);
  assert.match(table, /onLayout=\{/);
  assert.match(table, /Math\.floor\(event\.nativeEvent\.layout\.width - 2\)/);
  assert.match(table, /resolveTableColumnWidths\(rawColumnWidths, containerWidth\)/);
  assert.equal((table.match(/width: totalWidth/g) ?? []).length, 3);
  assert.ok(!table.includes('contentContainerStyle'));
  assert.ok(!table.includes('flexBasis'));
  assert.ok(!table.includes('flexGrow: 1'));
  assert.equal((table.match(/width=\{columnWidths\[cellIndex\]/g) ?? []).length, 2);
  assert.equal((table.match(/last=\{cellIndex === columnWidths\.length - 1\}/g) ?? []).length, 2);
});

test('渲染组件与助手页接入的静态安全/体验契约', () => {
  const renderer = read(RENDERER);
  const assistant = read(ASSISTANT);

  // 助手消息接入 Markdown 渲染；用户消息保持纯文本原样。
  assert.match(assistant, /import \{ AssistantMarkdown \} from '\.\.\/AssistantMarkdown'/);
  assert.match(assistant, /<AssistantMarkdown content=\{message\.content\}/);
  assert.match(assistant, /if \(message\.role === 'user'\)/);
  const userBranch = assistant.slice(
    assistant.indexOf("if (message.role === 'user')"),
    assistant.indexOf('return (\n    <View className="flex-col"', assistant.indexOf("if (message.role === 'user')")),
  );
  assert.match(userBranch, /\{message\.content\}/);
  assert.ok(!userBranch.includes('AssistantMarkdown'), '用户消息不得套用 Markdown 渲染');

  // 安全链接：渲染层二次校验 + Linking.openURL + catch。
  assert.match(renderer, /isSafeLinkUrl\(/);
  assert.match(renderer, /Linking\.openURL\(/);
  assert.match(renderer, /\.catch\(/);
  // 代码块/表格可横向滚动，文本保留 selectable。
  assert.match(renderer, /ScrollView/);
  assert.match(renderer, /horizontal/);
  assert.match(renderer, /selectable/);
  assert.ok(!renderer.includes('dangerouslySetInnerHTML'));
  // 新 UI 文件不写死 hex。
  assert.ok(!/#[0-9A-Fa-f]{3,8}\b/.test(renderer), '渲染组件不得出现硬编码 hex');
});
