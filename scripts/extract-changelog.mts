/**
 * 从 CHANGELOG.md 提取指定版本号的章节正文，供发版流水线写入 GitHub Release。
 *
 * 纯 Node、零依赖。CHANGELOG.md 是发版更新日志的单一真源：CI 打 tag 时按 tag
 * 版本号取出对应 `## v<X.Y.Z>` 节的正文，原样放进 Release，彻底替代 GitHub
 * 自动按 PR 拼接的笔记。缺节/空节必须阻断发布，避免产生空白 Release。
 *
 * 用法：
 *   node --experimental-strip-types scripts/extract-changelog.mts <version> [changelogPath=CHANGELOG.md]
 *
 * 成功：正文（去掉版本标题行、去首尾空行，保留 `###` 与列表原样）写至 stdout，退出码 0。
 * 失败：向 stderr 打印中文修复指引，非 0 退出。
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

// 版本标题行：`## v<X.Y.Z>`，兼容可选 v 前缀、em dash/dash + 日期、尾随空白。
// 分组小标题 `### 新增` 不会被误判（`^##\s` 要求第三节是空白，`###` 第三节是 `#`）。
const VERSION_HEADING_RE =
  /^##\s+v?(\d+\.\d+\.\d+)(?:\s+(?:—|–|-)\s*\d{4}-\d{2}-\d{2})?\s*$/;
// 任意二级标题（下个版本节的边界）。三级标题 `###` 不匹配。
const ANY_H2_RE = /^##\s/;

function stripCR(line: string): string {
  return line.endsWith('\r') ? line.slice(0, -1) : line;
}

/**
 * 逐行标记「行首是否处于 HTML 注释内」。CHANGELOG.md 首版用 HTML 注释承载填写示例，
 * 其中可能出现 `## v0.15.0` 这类伪标题；必须排除，否则会把它当成真实版本节发布出去。
 */
function markCommentLines(lines: string[]): boolean[] {
  const flags: boolean[] = [];
  let inComment = false;
  for (const line of lines) {
    const bare = stripCR(line);
    flags.push(inComment);
    let pos = 0;
    while (pos < bare.length) {
      if (inComment) {
        const end = bare.indexOf('-->', pos);
        if (end === -1) break;
        inComment = false;
        pos = end + 3;
      } else {
        const start = bare.indexOf('<!--', pos);
        if (start === -1) break;
        inComment = true;
        pos = start + 4;
      }
    }
  }
  return flags;
}

function usage(): string {
  return '用法: node --experimental-strip-types scripts/extract-changelog.mts <version> [changelogPath=CHANGELOG.md]';
}

/**
 * 提取指定版本节的正文。成功返回正文字符串（不含版本标题行、已去首尾空行，
 * 内部 `###`、列表、CRLF 等原样保留）；任一强校验不通过时抛出带中文修复指引的 Error。
 */
export function extractChangelog(version: string, changelogPath = 'CHANGELOG.md'): string {
  const target = version.trim().replace(/^v/, '');
  if (!/^\d+\.\d+\.\d+$/.test(target)) {
    throw new Error(
      `版本号格式无效："${version}"。\n` +
        `应为 X.Y.Z（可带前导 v），例如 0.15.0 或 v0.15.0。\n` +
        `修复：检查发版 tag 是否形如 v<X.Y.Z>。`,
    );
  }

  let content: string;
  try {
    content = readFileSync(changelogPath, 'utf8');
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') {
      throw new Error(
        `找不到更新日志文件：${resolve(changelogPath)}（CHANGELOG.md）。\n` +
          `修复：在仓库根目录新建 CHANGELOG.md，并为 v${target} 手写一节（见 .agents/skills/android-release/SKILL.md）。`,
      );
    }
    throw new Error(`读取 ${resolve(changelogPath)} 失败：${(err as Error).message}`);
  }

  const lines = content.split('\n');
  const inComment = markCommentLines(lines);

  let start = -1;
  for (let i = 0; i < lines.length; i += 1) {
    if (inComment[i]) continue;
    const m = VERSION_HEADING_RE.exec(stripCR(lines[i]));
    if (m && m[1] === target) {
      start = i;
      break;
    }
  }
  if (start === -1) {
    throw new Error(
      `CHANGELOG.md 中找不到 v${target} 的章节（缺少以 "## v${target}" 开头的标题行）。\n` +
        `修复：在 CHANGELOG.md 中按倒序补一节，标题形如 "## v${target} — <YYYY-MM-DD>"，` +
        `正文用 "### 新增 / ### 修复 / ### 优化" 分组、条目用 "- " 列表，只写用户可见变化。`,
    );
  }

  let end = lines.length;
  for (let i = start + 1; i < lines.length; i += 1) {
    if (inComment[i]) continue;
    if (ANY_H2_RE.test(stripCR(lines[i]))) {
      end = i;
      break;
    }
  }

  const bodyLines = lines.slice(start + 1, end);
  // 去掉首尾空行（含仅由 \r 构成的 CRLF 空行），但保留正文内部所有原样内容。
  while (bodyLines.length > 0 && bodyLines[0].trim() === '') bodyLines.shift();
  while (bodyLines.length > 0 && bodyLines[bodyLines.length - 1].trim() === '') bodyLines.pop();

  // 行按 '\n' 切开、再按 '\n' 拼回，可原样还原 CRLF；但最后一行会残留一个孤立
  // 的 '\r'（它本是最后那条 CRLF 的 CR），去掉它，避免正文尾部多一个裸回车。
  const body = bodyLines.join('\n').replace(/\r$/, '');
  const hasSubstance = bodyLines.some((line) => {
    const t = stripCR(line).trim();
    if (t === '') return false;
    // 分组小标题（### 新增 等）不算实质条目。
    if (/^#{1,6}\s/.test(t)) return false;
    return true;
  });

  if (body.trim() === '' || !hasSubstance) {
    throw new Error(
      `v${target} 的章节正文为空${body.trim() === '' ? '' : '（仅剩分组标题，没有任何 "- " 条目或正文行）'}。\n` +
        `修复：为 v${target} 补上面向车主的更新条目（至少一条 "- " 列表项），再重新发版。`,
    );
  }

  return body;
}

function main(): void {
  const [version, changelogPath = 'CHANGELOG.md'] = process.argv.slice(2);
  if (!version) {
    console.error(usage());
    process.exit(2);
  }
  try {
    const body = extractChangelog(version, changelogPath);
    process.stdout.write(body.endsWith('\n') ? body : `${body}\n`);
  } catch (err) {
    console.error((err as Error).message);
    process.exit(1);
  }
}

const invokedDirectly = (() => {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return resolve(entry) === resolve(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
})();

if (invokedDirectly) {
  main();
}
