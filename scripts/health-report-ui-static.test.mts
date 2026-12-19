/**
 * 设置页「03 // 诊断与日志」车型体检报告 UI 的静态源码断言（W3 席）。
 *
 * Settings.tsx 依赖 react-native，在 Node 里加载不了，只能像 `settings-tristate.test.mts`
 * 那样对源码做静态断言。这里守五件事：
 *   1) 03 卡片顶部新增主按钮 / 一行状态提示 / 低强调次操作行，props 契约与 App 侧一致
 *      （reportBusy / reportHint / onCopyReport / onShareReport / onOpenCommunity /
 *      lastReportPreview / onDebugHealthTrace，均为可选属性且默认值安全）；
 *   2) 主按钮落在 03 卡片顶部（在既有「日志文件」「分享诊断日志」之前），既有行顺序不变；
 *   3) 既有「分享诊断日志 / 保存到下载目录 / 清空日志 / DIAGNOSTIC_PRIVACY_NOTE」仍在；
 *   4) 调试接缝（debugSeams 守卫内）有 debug-health-trace 与 debug-health-report-preview；
 *   5) 沿用 `no-dynamic-classname` 口径：无动态 className、无 hex 颜色、无车型码字面量。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const SETTINGS = join(ROOT, 'apps/mobile/src/ui/screens/Settings.tsx');

function readSettings(): string {
  return readFileSync(SETTINGS, 'utf8');
}

/** 与 `no-dynamic-classname.test.mts` 同口径：抓 `className={...}` 里含 `?` 或 `${` 的表达式。 */
function dynamicClassNameExpressions(source: string): string[] {
  const found: string[] = [];
  const marker = 'className={';
  let index = source.indexOf(marker);
  while (index >= 0) {
    let depth = 1;
    let cursor = index + marker.length;
    while (cursor < source.length && depth > 0) {
      if (source[cursor] === '{') depth += 1;
      else if (source[cursor] === '}') depth -= 1;
      cursor += 1;
    }
    const expr = source.slice(index + marker.length, cursor - 1);
    const trimmed = expr.trim();
    const allowed =
      /^(['"])[^'"]*\1$/.test(trimmed) ||
      (/^`[^`]*`$/.test(trimmed) && !trimmed.includes('${')) ||
      trimmed === 'className';
    if (!allowed) found.push(expr.replace(/\s+/g, ' ').trim().slice(0, 140));
    index = source.indexOf(marker, cursor);
  }
  return found;
}

test('props 契约与 App 侧一致：新增可选属性 + 解构默认值', () => {
  const src = readSettings();
  // 类型声明（可选属性，默认值安全）。
  assert.match(src, /reportBusy\?: boolean;/);
  assert.match(src, /reportHint\?: string;/);
  assert.match(src, /onCopyReport\?: \(\) => void;/);
  assert.match(src, /onShareReport\?: \(\) => void;/);
  assert.match(src, /onOpenCommunity\?: \(\) => void;/);
  assert.match(src, /lastReportPreview\?: string \| null;/);
  assert.match(src, /onDebugHealthTrace\?: \(\) => void;/);
  // 解构默认值：reportBusy=false、reportHint=''、lastReportPreview=null。
  assert.match(src, /\breportBusy = false,/);
  assert.match(src, /\breportHint = '',/);
  assert.match(src, /\blastReportPreview = null,/);
  assert.match(src, /\bonCopyReport,/);
  assert.match(src, /\bonShareReport,/);
  assert.match(src, /\bonOpenCommunity,/);
  assert.match(src, /\bonDebugHealthTrace,/);
});

test('03 卡片顶部主按钮：一键复制车型体检报告（整行 bg-primary / 44px / disabled=reportBusy||logBusy）', () => {
  const src = readSettings();
  assert.match(src, /一键复制车型体检报告/);
  assert.match(src, /testID="health-copy-report"/);
  assert.match(src, /accessibilityLabel="一键复制车型体检报告"/);
  assert.match(src, /onPress=\{onCopyReport\}/);
  assert.match(src, /disabled=\{reportBusy \|\| logBusy\}/);
  // 主按钮整行 bg-primary 且 min-h-[44px]。
  const copyBlock = src.slice(
    src.indexOf('testID="health-copy-report"'),
    src.indexOf('testID="health-report-hint"'),
  );
  assert.match(copyBlock, /bg-primary/);
  assert.match(copyBlock, /min-h-\[44px\]/);
  assert.match(copyBlock, /w-full/);
  assert.match(copyBlock, /text-on-primary/);
});

test('一行极简状态提示：取 reportHint，11px font-label，numberOfLines=2 兜底', () => {
  const src = readSettings();
  assert.match(src, /testID="health-report-hint"/);
  const hintBlock = src.slice(
    src.indexOf('testID="health-report-hint"'),
    src.indexOf('{reportHint}'),
  );
  assert.match(hintBlock, /numberOfLines=\{2\}/);
  assert.match(hintBlock, /text-\[11px\] font-label text-on-surface-variant/);
  assert.match(src, /\{reportHint\}/);
});

test('低强调次操作行：分享精简报告 › 与 前往社区反馈帖 #18 ›（Pressable / min-h-[44px]）', () => {
  const src = readSettings();
  assert.match(src, /testID="health-share-report"/);
  assert.match(src, /分享精简报告 ›/);
  assert.match(src, /accessibilityLabel="分享精简报告"/);
  assert.match(src, /onPress=\{onShareReport\}/);
  assert.match(src, /testID="health-open-community"/);
  assert.match(src, /前往社区反馈帖 #18 ›/);
  assert.match(src, /accessibilityLabel="前往社区反馈帖 #18"/);
  assert.match(src, /onPress=\{onOpenCommunity\}/);
  const shareBlock = src.slice(
    src.indexOf('testID="health-share-report"'),
    src.indexOf('testID="health-open-community"'),
  );
  assert.ok(src.lastIndexOf('<Pressable', src.indexOf('testID="health-share-report"')) > 0);
  assert.match(shareBlock, /min-h-\[44px\]/);
  assert.ok(src.lastIndexOf('<Pressable', src.indexOf('testID="health-open-community"')) > 0);
  const communityBlock = src.slice(
    src.indexOf('testID="health-open-community"'),
    src.indexOf('</Pressable>', src.indexOf('testID="health-open-community"')),
  );
  assert.match(communityBlock, /min-h-\[44px\]/);
});

test('主按钮在 03 卡片顶部：位于「日志文件」与既有「分享诊断日志」之前', () => {
  const src = readSettings();
  const diagTitle = src.indexOf('03 // 诊断与日志');
  const copyAt = src.indexOf('testID="health-copy-report"');
  const logFileAt = src.indexOf('>日志文件<', diagTitle);
  const shareLogAt = src.indexOf('分享诊断日志', diagTitle);
  assert.ok(diagTitle > 0, '缺少 03 // 诊断与日志 区块标题');
  assert.ok(copyAt > diagTitle, '主按钮未落在 03 // 诊断与日志 卡片内');
  assert.ok(logFileAt > copyAt, '主按钮应在「日志文件」行之前（03 卡片最顶部）');
  assert.ok(shareLogAt > copyAt, '主按钮应在「分享诊断日志」之前');
  // 既有行顺序不变：日志文件 → 详细判距日志 → 隐私提示 → 分享诊断日志 → 保存到下载目录 → 清空日志。
  const verboseAt = src.indexOf('详细判距日志', diagTitle);
  const privacyAt = src.indexOf('DIAGNOSTIC_PRIVACY_NOTE', diagTitle);
  const saveLogAt = src.indexOf('保存到下载目录', diagTitle);
  const clearLogAt = src.indexOf('清空日志', diagTitle);
  assert.ok(verboseAt > logFileAt);
  assert.ok(privacyAt > verboseAt);
  assert.ok(shareLogAt > privacyAt);
  assert.ok(saveLogAt > shareLogAt);
  assert.ok(clearLogAt > saveLogAt);
});

test('既有 03 区块行为/文案不变', () => {
  const src = readSettings();
  assert.match(src, /分享诊断日志/);
  assert.match(src, /保存到下载目录/);
  assert.match(src, /清空日志/);
  assert.match(src, /DIAGNOSTIC_PRIVACY_NOTE/);
  assert.match(src, /详细判距日志/);
  assert.match(src, /onShareLog/);
  assert.match(src, /onSaveLog/);
  assert.match(src, /onClearLog/);
  assert.match(src, /日志只存在本机，导出后也保持脱敏/);
  assert.match(src, /导出日志会附带脱敏的车型能力体检快照/);
});

test('调试接缝：debugSeams 守卫内追加 debug-health-trace 与 debug-health-report-preview', () => {
  const src = readSettings();
  const guardIdx = src.indexOf('{debugSeams ? (');
  assert.ok(guardIdx > 0, '找不到 debugSeams 渲染守卫');
  const traceAt = src.indexOf('testID="debug-health-trace"');
  const previewAt = src.indexOf('testID="debug-health-report-preview"');
  assert.ok(traceAt > guardIdx, 'debug-health-trace 未落在 debugSeams 守卫内');
  assert.ok(previewAt > guardIdx, 'debug-health-report-preview 未落在 debugSeams 守卫内');
  // 按钮文案与回调；仅 onDebugHealthTrace 存在时渲染。
  assert.match(src, /注入示例蓝牙链路记录/);
  assert.match(src, /onPress=\{onDebugHealthTrace\}/);
  assert.match(src, /\{onDebugHealthTrace \? \(/);
  // 预览仅 lastReportPreview 非空时渲染，内容为报告文本。
  assert.match(src, /\{lastReportPreview \? \(/);
  assert.match(src, /\{lastReportPreview\}/);
  // Release/无 props 时整张调试卡不渲染（避免空卡）。
  assert.match(src, /\{onDebugHealthTrace \|\| lastReportPreview \? \(/);
});

test('沿用 no-dynamic-classname 口径：无 hex 颜色、无动态 className、无车型码字面量', () => {
  const src = readSettings();
  assert.ok(!/#[0-9A-Fa-f]{3,8}\b/.test(src), 'Settings.tsx 出现硬编码 hex 颜色');
  const offenders = dynamicClassNameExpressions(src);
  assert.deepEqual(offenders, [], `动态 className 会把 NativeWind 拖进重解析：\n${offenders.join('\n')}`);
  // 与 settings-tristate.test.mts 同口径：严禁车型码字面量。
  const codeLiteral = /(['"])(?:DF|DG|DB|DC|DE|DM|EF|EA|FA|HA|FE)(['"])/;
  assert.ok(!codeLiteral.test(src), 'Settings.tsx 出现车型码字面量');
  assert.ok(!/===\s*['"](?:DF|DG|DB|DC|DE|DM|EF|EA|FA|HA|FE)['"]/.test(src));
});
