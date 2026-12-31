/**
 * 车控反馈载体（S 级快修二期 · 项 3）的单测。
 *
 * 两部分：
 * 1) `command-runner.ts` 的反馈纯逻辑块（时长 / ID 守卫）直接从源码抽出执行——
 *    测的是源码本身，不是重写的副本；
 * 2) 接线静态断言：反馈 ID 守卫、按 commandId 的键帽回收定时器、手动关闭联动、
 *    调温失败回滚、固定底栏两条独立反馈与失败态键帽。UI 依赖 react-native，Node
 *    里加载不了，与仓库既有 `*-static.test.mts` 同口径。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const APP = join(ROOT, 'apps/mobile');
const readApp = (relative: string): string => readFileSync(join(APP, relative), 'utf8');
const runnerSource = readApp('src/ui/command-runner.ts');

function extractFeedbackBlock(): string {
  const start = runnerSource.indexOf('const FEEDBACK_HOLD_MS');
  const end = runnerSource.indexOf('// ---- 反馈纯逻辑块结束');
  assert.ok(start > 0, '找不到 FEEDBACK_HOLD_MS 起始');
  assert.ok(end > start, '找不到反馈纯逻辑块结束标记');
  return runnerSource.slice(start, end);
}

const tmpDir = mkdtempSync(join(tmpdir(), 'feedback-timing-'));
const purePath = join(tmpDir, 'pure.mts');
writeFileSync(purePath, extractFeedbackBlock(), 'utf8');
const pure = await import(pathToFileURL(purePath).href);

const feedbackHoldMs = pure.feedbackHoldMs as (kind: string) => number;
const keycapHoldMs = pure.keycapHoldMs as (outcome: string) => number;
const isCurrentFeedback = pure.isCurrentFeedback as (
  current: { id: number } | null,
  id: number,
) => boolean;

// ── 1. 时长与守卫（动态执行源码块）────────────────────────────

test('反馈时长分层：失败/拒收 8 秒，成功与普通提示 3 秒', () => {
  assert.equal(feedbackHoldMs('failed'), 8000);
  assert.equal(feedbackHoldMs('success'), 3000);
  assert.equal(feedbackHoldMs('unconfirmed'), 3000);
  assert.equal(feedbackHoldMs('idle'), 3000);
});

test('键帽时长：失败 8 秒，其余沿用 3 秒', () => {
  assert.equal(keycapHoldMs('failed'), 8000);
  assert.equal(keycapHoldMs('success'), 3000);
  assert.equal(keycapHoldMs('unconfirmed'), 3000);
  assert.equal(keycapHoldMs('idle'), 3000);
});

test('ID 守卫：只有仍是同一条反馈才允许定时清除', () => {
  assert.equal(isCurrentFeedback(null, 1), false);
  assert.equal(isCurrentFeedback({ id: 7 }, 7), true);
  // 新提示（id=8）到达后，旧计时器（id=7）不得再清。
  assert.equal(isCurrentFeedback({ id: 8 }, 7), false);
});

// ── 2. command-runner 接线 ──

test('每条反馈都有唯一递增 ID，计时回调按 ID 守卫后才清', () => {
  assert.match(runnerSource, /feedbackSeq \+= 1;/);
  assert.match(runnerSource, /const entry: CommandFeedback = \{ \.\.\.feedback, id: feedbackSeq \};/);
  assert.match(runnerSource, /if \(!isCurrentFeedback\(store\.feedback, entry\.id\)\) return;/);
  assert.match(runnerSource, /dismissStoreFeedback\(store, entry\.id\)/);
});

test('键帽回收按 commandId 分开计时（失败 8 秒），不再用单一计时器', () => {
  assert.match(runnerSource, /stateTimers: Map<string, ReturnType<typeof setTimeout>>/);
  assert.match(runnerSource, /function scheduleStateIdle\(store: RunnerStore, id: string, outcome: CommandOutcome\): void \{/);
  assert.match(runnerSource, /const holdMs = keycapHoldMs\(outcome\);/);
  // 再次点击（pending）必须立刻撤掉失败态的回收计时。
  assert.match(
    runnerSource,
    /if \(outcome === 'pending' \|\| outcome === 'idle'\) cancelStateTimer\(store, id\);/,
  );
});

test('手动关闭失败提示条 → 对应键帽失败态立即提前清除', () => {
  assert.match(
    runnerSource,
    /if \(current\.kind === 'failed' && current\.commandId && store\.states\[current\.commandId\] === 'failed'\) \{/,
  );
  assert.match(runnerSource, /cancelStateTimer\(store, current\.commandId\)/);
  assert.match(runnerSource, /store\.states = \{ \.\.\.store\.states, \[current\.commandId\]: 'idle' \};/);
});

test('失败反馈都带 commandId（键帽联动的前提）', () => {
  const failedSites = runnerSource.match(/kind: 'failed'/g) ?? [];
  assert.ok(failedSites.length >= 3, `失败反馈漏点：只找到 ${failedSites.length} 处`);
  // changeTemp 走独立文案，单独断言。
  assert.match(runnerSource, /text: result\.ok \? `目标温度 \$\{next\}°C · 已下发` : `目标温度 \$\{next\}°C · \$\{result\.error \?\? '下发失败'\}`,[\s\S]{0,80}commandId: def\.id,/);
});

test('调温失败回滚：changeTempCommand 返回 null，UI 据此清掉乐观值', () => {
  assert.match(runnerSource, /async function changeTempCommand\([\s\S]*?\): Promise<number \| null> \{/);
  assert.match(runnerSource, /return result\.ok \? next : null;/);
  const control = readApp('src/ui/screens/Control.tsx');
  assert.match(control, /const next = await runner\.changeTemp\(/);
  assert.match(control, /setTemp\(next\);/);
});

// ── 3. UI 接线（Control / components）─────────────────────────

test('车控页：反馈层固定在底部，放在 ScreenScroll 之外且压在 Tab 栏正上方', () => {
  const control = readApp('src/ui/screens/Control.tsx');
  const stackAt = control.indexOf('testID="feedback-stack"');
  const scrollCloseAt = control.indexOf('</ScreenScroll>');
  assert.ok(stackAt > 0, '缺少固定反馈层');
  assert.ok(stackAt > scrollCloseAt, '反馈层必须在 ScreenScroll 之外（否则随内容滚走）');
  // 不能贴 `bottom-0`：页面区铺满全屏而 Tab 栏是绝对定位的兄弟节点，`bottom-0` 会被 Tab 栏盖住。
  assert.match(control, /className="absolute left-0 right-0 px-4 pb-1\.5 bg-background"/);
  assert.match(control, /style=\{\{ bottom: bottomOverlayInset \}\}/);
  assert.match(control, /bottomOverlayInset: number;/);
  // App 必须把 Tab 栏高度传进来。
  const app = readApp('App.tsx');
  assert.match(app, /bottomOverlayInset=\{52 \+ insets\.bottom\}/);
  // 滚动区补底部 padding，防最后一行被固定层遮住。
  assert.match(control, /bottomInset \+ feedbackCount \* FEEDBACK_BAR_SLOT/);
});

test('车控页：远程启动与车控反馈分开渲染，最多两条，不再 `??` 互斥', () => {
  const control = readApp('src/ui/screens/Control.tsx');
  assert.ok(!/remoteFeedback\s*\?\?/.test(control), '远程启动反馈仍与车控反馈互斥');
  assert.match(control, /testID="feedback-bar-remote"/);
  assert.match(control, /testID="feedback-bar"/);
  assert.match(control, /onDismiss=\{onDismissRemoteFeedback\}/);
  assert.match(control, /onDismiss=\{\(\) => runner\.dismissFeedback\(runnerFeedback\?\.id\)\}/);
  // F8：失败态固定 3 行，不再靠调用方传 maxLines={3}。
  assert.ok(!control.includes('maxLines={3}'), 'Control 不应再传 maxLines={3}（失败态固定 3 行）');
});

test('车控页：失败键帽有 error 边框 + 图标，并由 failed 态驱动', () => {
  const control = readApp('src/ui/screens/Control.tsx');
  assert.match(control, /const outcome = stateFor\(id\);/);
  assert.match(control, /const failed = outcome === 'failed';/);
  assert.match(control, /borderColor=\{failed \? palette\.error : undefined\}/);
  assert.match(control, /style=\{\{ color: palette\.error \}\}>\s*\{Icon\.priority_high\}/);
});

test('F8 FeedbackBar：失败态醒目容器 + 固定 3 行 + 有 onDismiss 才可点（缺省用普通 View）', () => {
  const components = readApp('src/ui/components.tsx');
  assert.match(components, /border border-error bg-error-container/);
  // F8：失败态固定 3 行（不再「至少 3 行」），普通提示才看 maxLines。
  assert.match(components, /numberOfLines=\{alert \? 3 : maxLines\}/);
  // 可点分支只在 alert && onDismiss 时出现。
  assert.match(components, /if \(alert && onDismiss\) \{[\s\S]{0,260}onPress=\{onDismiss\}[\s\S]{0,260}accessibilityLabel="关闭提示"/);
  // 没传 onDismiss 时用普通 View，不声明按不动的按钮角色/关闭标签。
  assert.match(components, /if \(alert\) \{[\s\S]{0,260}<View[\s\S]{0,120}bg-error-container rounded-lg px-3 py-2\.5">/);
  assert.ok(!/disabled=\{!onDismiss\}/.test(components), '不应再用 disabled 假按钮');
});

test('G8 TrunkConfirmSheet：children 可滚动，失败条 3 行时确认/取消按钮不被裁切', () => {
  const trunk = readApp('src/ui/screens/TrunkConfirmSheet.tsx');
  assert.match(trunk, /import \{ ScrollView, Text, View \} from 'react-native';/);
  // children 区是 flex-1 的 ScrollView（42% 面板高度下按钮可滚出被 footer 压缩的区域）。
  assert.match(
    trunk,
    /<ScrollView\s*\n\s*className="flex-1"\s*\n\s*contentContainerClassName="px-4 py-5 gap-4"\s*\n\s*showsVerticalScrollIndicator=\{false\}>/,
  );
  // 确认/取消按钮必须在 ScrollView 之内（不能留在固定区被 footer 挤掉）。
  const scrollStart = trunk.indexOf('<ScrollView');
  const scrollEnd = trunk.indexOf('</ScrollView>');
  assert.ok(scrollStart > 0 && scrollEnd > scrollStart);
  assert.ok(trunk.indexOf('trunk-confirm-submit') > scrollStart);
  assert.ok(trunk.indexOf('trunk-confirm-submit') < scrollEnd);
  // footer（失败提示条）仍固定在 Sheet 底部，不随内容滚动。
  assert.ok(trunk.indexOf('<FeedbackBar') < scrollStart);
});

test('F8 Sheet footer 接上 dismiss（Climate / Trunk / Body 含远程启动）', () => {
  const climate = readApp('src/ui/screens/ClimateControlSheet.tsx');
  assert.match(climate, /onDismiss=\{runner\.feedback \? \(\) => runner\.dismissFeedback\(runner\.feedback\?\.id\) : undefined\}/);
  const trunk = readApp('src/ui/screens/TrunkConfirmSheet.tsx');
  assert.match(trunk, /onDismiss=\{runner\.feedback \? \(\) => runner\.dismissFeedback\(runner\.feedback\?\.id\) : undefined\}/);
  const body = readApp('src/ui/screens/BodySecuritySheet.tsx');
  assert.match(body, /onDismissRemoteFeedback\?: \(\) => void;/);
  assert.match(
    body,
    /const dismissFeedback = offlineFeedback\s*\n?\s*\? \(\) => setOfflineFeedback\(null\)\s*\n?\s*: remoteShown\s*\n?\s*\? onDismissRemoteFeedback\s*\n?\s*: runner\.feedback\s*\n?\s*\? \(\) => runner\.dismissFeedback\(runner\.feedback\?\.id\)\s*\n?\s*: undefined;/,
  );
  assert.match(body, /<FeedbackBar[\s\S]{0,200}onDismiss=\{dismissFeedback\}/);
  const app = readApp('App.tsx');
  assert.match(app, /remoteFeedback=\{remoteFeedback\}\s*\n\s*onDismissRemoteFeedback=\{\(\) => setRemoteFeedback\(null\)\}/);
});

test('F7 尾门键帽再次点击清 failed；被覆盖的失败提示同时清旧键帽', () => {
  // runQuick 的 tailgateOpen 分支（只弹确认抽屉、不走 runCommand）显式 clearFailed。
  const control = readApp('src/ui/screens/Control.tsx');
  const branch = control.slice(
    control.indexOf("if (id === 'tailgateOpen') {"),
    control.indexOf("if (id === 'tempPark') {"),
  );
  assert.ok(branch.length > 0);
  assert.match(branch, /const tailgateCommandId = quickCommandId\('tailgateOpen', \{/);
  assert.match(branch, /if \(tailgateCommandId\) runner\.clearFailed\(tailgateCommandId\);/);
  assert.match(branch, /setTrunkConfirmVisible\(true\);/);
  // clearFailedState 只清 failed、撤计时并回 idle；hook 暴露 clearFailed。
  assert.match(runnerSource, /function clearFailedState\(store: RunnerStore, id: string\): void \{/);
  assert.match(runnerSource, /if \(store\.states\[id\] !== 'failed'\) return;/);
  assert.match(runnerSource, /const clearFailed = useCallback\(\(id: string\): void => clearFailedState\(store, id\), \[store\]\);/);
  assert.match(runnerSource, /dismissFeedback,\s*\n\s*clearFailed,/);
  // A 失败被 B 提示顶掉时，被覆盖的 failed commandId 也清掉。
  assert.match(
    runnerSource,
    /previous\?\.kind === 'failed' &&\s*\n\s*previous\.commandId &&\s*\n\s*previous\.commandId !== feedback\.commandId &&\s*\n\s*store\.states\[previous\.commandId\] === 'failed'/,
  );
});