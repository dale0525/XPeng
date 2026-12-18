/**
 * 发版更新日志提取脚本的契约：CHANGELOG.md 单一真源的守门人。
 *
 * 这层测试钉住「什么该原样透传、什么必须阻断」。它守两条红线：
 *  1) 正文原样透传——含 `${{ }}`、反引号、引号、CRLF 也必须一字不改，否则写进
 *     Release 的文案会被 shell/YAML 吃掉一部分；
 *  2) 缺节/空节/仅分组标题一律阻断——否则会产出空白 Release。
 * 相邻版本节边界不得越界，避免把下一个版本的条目混进本版本。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { extractChangelog } from './extract-changelog.mts';

function withChangelog(content: string, run: (path: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), 'changelog-'));
  const path = join(dir, 'CHANGELOG.md');
  writeFileSync(path, content, 'utf8');
  try {
    run(path);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const SAMPLE = `# 更新日志

## v0.16.0 — 2025-02-10

### 新增
- 远程启动前授权倒计时确认
- 桌面微件显示剩余电量

### 修复
- 修复地库弱网下车辆状态不刷新

## v0.15.0 — 2025-01-01

### 新增
- 首次发布
`;

test('正常提取：去掉版本标题行、去首尾空行，保留 ### 与列表', () => {
  withChangelog(SAMPLE, (path) => {
    const body = extractChangelog('0.16.0', path);
    assert.equal(
      body,
      ['### 新增', '- 远程启动前授权倒计时确认', '- 桌面微件显示剩余电量', '', '### 修复', '- 修复地库弱网下车辆状态不刷新'].join('\n'),
    );
  });
});

test('版本号可带前导 v，忽略与标题的 v 前缀差异', () => {
  withChangelog(SAMPLE, (path) => {
    assert.equal(extractChangelog('v0.16.0', path), extractChangelog('0.16.0', path));
    assert.equal(extractChangelog('v0.15.0', path), '### 新增\n- 首次发布');
  });
});

test('标题行兼容 em dash / 普通 dash 与无日期写法', () => {
  const content = [
    '# 更新日志',
    '',
    '## v1.2.3 - 2024-12-31',
    '- dash 也是合法标题',
    '',
    '## v1.2.2',
    '- 无日期也认',
  ].join('\n');
  withChangelog(content, (path) => {
    assert.equal(extractChangelog('1.2.3', path), '- dash 也是合法标题');
    assert.equal(extractChangelog('1.2.2', path), '- 无日期也认');
  });
});

test('版本缺失：找不到精确匹配的节时抛错并给出修复指引', () => {
  withChangelog(SAMPLE, (path) => {
    assert.throws(
      () => extractChangelog('9.9.9', path),
      (err: Error) => /找不到 v9\.9\.9 的章节/.test(err.message) && /CHANGELOG\.md/.test(err.message),
    );
  });
});

test('文件缺失：抛出明确的中文修复指引', () => {
  const missing = join(mkdtempSync(join(tmpdir(), 'changelog-')), 'nope.md');
  assert.throws(
    () => extractChangelog('1.0.0', missing),
    (err: Error) => /找不到更新日志文件/.test(err.message),
  );
});

test('空节阻断：章节只有空白正文', () => {
  const content = ['# 更新日志', '', '## v1.0.0 — 2025-01-01', '', '   ', '', '## v0.9.0 — 2024-12-01', '- 旧版'].join('\n');
  withChangelog(content, (path) => {
    assert.throws(
      () => extractChangelog('1.0.0', path),
      (err: Error) => /v1\.0\.0 的章节正文为空/.test(err.message),
    );
  });
});

test('仅分组标题阻断：有 ### 但没有实质条目', () => {
  const content = ['# 更新日志', '', '## v1.0.0 — 2025-01-01', '### 新增', '### 修复', '', '## v0.9.0 — 2024-12-01', '- 旧版'].join('\n');
  withChangelog(content, (path) => {
    assert.throws(
      () => extractChangelog('1.0.0', path),
      (err: Error) => /仅剩分组标题/.test(err.message),
    );
  });
});

test('相邻节不越界：只取到下一个 ## 之前', () => {
  withChangelog(SAMPLE, (path) => {
    const body = extractChangelog('0.16.0', path);
    assert.ok(!body.includes('首次发布'), '不能把 v0.15.0 的条目带进来');
    assert.ok(!body.includes('v0.15.0'), '不能带出下一个版本标题');
  });
});

test('注入安全：${{ }}、反引号、单双引号原样透传', () => {
  const content = [
    '# 更新日志',
    '',
    '## v2.0.0 — 2025-03-01',
    '- 修复 ${{ secrets.FOO }} 泄漏',
    '- 支持 `inline code` 与 \\`nested\\`',
    "- 单引号 'quote' 与双引号 \"quote\" 均保留",
    '- 模板 {{ placeholder }} 保留',
  ].join('\n');
  withChangelog(content, (path) => {
    const body = extractChangelog('2.0.0', path);
    assert.ok(body.includes('- 修复 ${{ secrets.FOO }} 泄漏'));
    assert.ok(body.includes('- 支持 `inline code` 与 \\`nested\\`'));
    assert.ok(body.includes("- 单引号 'quote' 与双引号 \"quote\" 均保留"));
    assert.ok(body.includes('- 模板 {{ placeholder }} 保留'));
  });
});

test('CRLF 原样保留，不被转成 LF 或截断', () => {
  const content = '# 更新日志\r\n\r\n## v3.0.0 — 2025-04-01\r\n- 第一行\r\n- 第二行\r\n';
  withChangelog(content, (path) => {
    const body = extractChangelog('3.0.0', path);
    assert.equal(body, '- 第一行\r\n- 第二行');
  });
});

test('HTML 注释里的示例标题不算真实版本节，不能误提取', () => {
  const content = [
    '# 更新日志',
    '',
    '> 说明文字',
    '',
    '<!--',
    '示例：',
    '',
    '## v0.15.0 — 2025-01-01',
    '- 这只是示例，不是真的 v0.15.0',
    '-->',
  ].join('\n');
  withChangelog(content, (path) => {
    assert.throws(
      () => extractChangelog('0.15.0', path),
      (err: Error) => /找不到 v0\.15\.0 的章节/.test(err.message),
    );
  });
});
