/**
 * 小鹏友助手键盘避让与安全区回归测试。
 *
 * 输入栏高度/侧边安全区/消息区跟随逻辑抽为纯函数，这里直接做边界单测；
 * 组件层只保留关键语义的静态契约，避免写死 JSX/变量名/依赖数组。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  COMPOSER_BORDER,
  COMPOSER_INPUT_BORDER,
  COMPOSER_INPUT_BOUNDS,
  COMPOSER_INPUT_MAX_HEIGHT,
  COMPOSER_INPUT_MIN_HEIGHT,
  COMPOSER_NEAR_BOTTOM_THRESHOLD,
  COMPOSER_SINGLE_LINE_TOTAL,
  COMPOSER_VERTICAL_CHROME,
  MIN_MESSAGE_VIEWPORT,
  clampComposerInputHeight,
  computeComposerLayout,
  composerSidePadding,
  isNearConversationBottom,
  type ComposerLayout,
} from '../apps/mobile/src/ui/assistant-composer-layout.ts';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel: string): string => readFileSync(join(ROOT, rel), 'utf8');

const HOOK = read('apps/mobile/src/ui/use-keyboard-inset.ts');
const ASSISTANT = read('apps/mobile/src/ui/screens/Assistant.tsx');
const APP = read('apps/mobile/App.tsx');
const COMPONENTS = read('apps/mobile/src/ui/components.tsx');

const totalComposerHeight = (layout: ComposerLayout): number =>
  Math.max(layout.maxHeight + COMPOSER_INPUT_BORDER, layout.actionHeight) +
  layout.verticalPadding * 2 +
  COMPOSER_BORDER;

const boundsOf = (layout: ComposerLayout) => ({ minHeight: layout.minHeight, maxHeight: layout.maxHeight });

test('输入框高度上下界：常规竖屏保持 44–120dp', () => {
  assert.deepEqual(boundsOf(computeComposerLayout(700, 0)), { minHeight: 44, maxHeight: 120 });
  assert.deepEqual(boundsOf(computeComposerLayout(700, 350)), { minHeight: 44, maxHeight: 120 });
  assert.deepEqual(boundsOf(computeComposerLayout(700, 350)), COMPOSER_INPUT_BOUNDS);
});

test('小窗口/横屏/分屏紧视口：H-K=110dp 时输入框 44dp、消息区保留 43dp 不溢出', () => {
  const layout = computeComposerLayout(460, 350); // H - K = 110dp
  assert.equal(layout.minHeight, 44);
  assert.equal(layout.maxHeight, 44);
  assert.equal(layout.verticalPadding, 10);
  assert.equal(layout.actionHeight, 44);
  assert.equal(totalComposerHeight(layout), COMPOSER_SINGLE_LINE_TOTAL);
  assert.ok(110 - totalComposerHeight(layout) >= 43 - 1e-6, '长草稿下消息区至少剩 43dp');
  assert.equal(clampComposerInputHeight(200, layout), 44, '长草稿被夹到 44dp，不得挤空消息区');
});

test('紧视口长草稿消息区保底：H-K=128.3dp 时输入框 57.3dp、消息区保留 48dp', () => {
  const layout = computeComposerLayout(478.3, 350); // H - K = 128.3dp
  assert.ok(Math.abs(layout.maxHeight - 57.3) < 1e-6, `输入框最大高度应为 57.3dp，实际 ${layout.maxHeight}`);
  const total = totalComposerHeight(layout);
  assert.ok(128.3 - total >= MIN_MESSAGE_VIEWPORT - 1e-6, '消息区至少保留 48dp');
  assert.ok(total <= 128.3 + 1e-6, '输入栏总高不得超过可用高度');
  assert.equal(clampComposerInputHeight(200, layout), layout.maxHeight);
});

test('常规竖屏 H-K=500dp：消息区保留 48dp 且输入框上限仍为 120dp', () => {
  const layout = computeComposerLayout(500, 0);
  assert.equal(layout.maxHeight, COMPOSER_INPUT_MAX_HEIGHT);
  assert.equal(layout.minHeight, COMPOSER_INPUT_MIN_HEIGHT);
  assert.ok(500 - totalComposerHeight(layout) >= MIN_MESSAGE_VIEWPORT, '常规视口消息区充足');
  assert.equal(clampComposerInputHeight(200, layout), COMPOSER_INPUT_MAX_HEIGHT);
});

test('极端紧视口 H-K=40dp：压缩内边距/按钮并收敛下限，输入栏总高不超出 40dp', () => {
  const layout = computeComposerLayout(40, 0);
  assert.equal(layout.maxHeight, 37, '极端视口输入框高度应收敛到 37dp');
  assert.equal(layout.minHeight, layout.maxHeight, '下限不得强行撑破可用高度');
  assert.equal(layout.verticalPadding, 0);
  assert.equal(layout.actionHeight, 39);
  assert.equal(totalComposerHeight(layout), 40);
  assert.ok(totalComposerHeight(layout) <= 40, '输入栏（含按钮）总高度不得超过 40dp');
  assert.equal(clampComposerInputHeight(10, layout), layout.maxHeight);
});

test('未测量容器高度 H=0/非法值回退 44–120dp', () => {
  const fallback = computeComposerLayout(0, 350);
  assert.deepEqual(boundsOf(fallback), COMPOSER_INPUT_BOUNDS);
  assert.equal(fallback.verticalPadding, 10);
  assert.equal(fallback.actionHeight, 44);
  assert.deepEqual(boundsOf(computeComposerLayout(-10, 350)), COMPOSER_INPUT_BOUNDS);
  assert.deepEqual(boundsOf(computeComposerLayout(Number.NaN, 350)), COMPOSER_INPUT_BOUNDS);
});

test('内容高度夹取：单行 44、多行自适应、超 120dp 截断交给内部滚动', () => {
  assert.equal(clampComposerInputHeight(20, COMPOSER_INPUT_BOUNDS), COMPOSER_INPUT_MIN_HEIGHT);
  assert.equal(clampComposerInputHeight(102, COMPOSER_INPUT_BOUNDS), 102);
  assert.equal(clampComposerInputHeight(120, COMPOSER_INPUT_BOUNDS), COMPOSER_INPUT_MAX_HEIGHT);
  assert.equal(clampComposerInputHeight(200, COMPOSER_INPUT_BOUNDS), COMPOSER_INPUT_MAX_HEIGHT);
  assert.equal(clampComposerInputHeight(Number.NaN, COMPOSER_INPUT_BOUNDS), COMPOSER_INPUT_MIN_HEIGHT);
});

test('横屏三键导航侧边安全区：左右至少 16dp，并避开 48dp 导航栏', () => {
  assert.deepEqual(composerSidePadding(0, 0), { paddingLeft: 16, paddingRight: 16 });
  assert.deepEqual(composerSidePadding(0, 48), { paddingLeft: 16, paddingRight: 48 });
  assert.deepEqual(composerSidePadding(48, 0), { paddingLeft: 48, paddingRight: 16 });
  assert.deepEqual(composerSidePadding(Number.NaN, -5), { paddingLeft: 16, paddingRight: 16 });
});

test('消息区离底 48dp 保护：48dp 内才跟随最新消息', () => {
  assert.equal(COMPOSER_NEAR_BOTTOM_THRESHOLD, 48);
  assert.equal(isNearConversationBottom(600, 1000, 400), true); // 贴底
  assert.equal(isNearConversationBottom(553, 1000, 400), true); // 距底 47dp
  assert.equal(isNearConversationBottom(552, 1000, 400), false); // 距底 48dp
  assert.equal(isNearConversationBottom(0, 1000, 400), false);
});

test('useKeyboardInset：Android 监听 didShow/didHide 并补回底部导航栏 inset', () => {
  assert.match(HOOK, /keyboardDidShow/, '缺少 Android keyboardDidShow 监听');
  assert.match(HOOK, /keyboardDidHide/, '缺少 Android keyboardDidHide 监听');
  assert.match(HOOK, /useSafeAreaInsets\(\)/, '未读取安全区 insets');
  assert.match(HOOK, /Platform\.OS === 'android'[\s\S]{0,160}insets\.bottom/, 'Android 键盘高度未补回 insets.bottom');
});

test('Assistant 静态语义：动态收敛高度、侧边安全区、多行输入与消息区跟随', () => {
  assert.match(ASSISTANT, /useKeyboardInset\(\)/, '未使用键盘高度 hook');
  assert.match(ASSISTANT, /computeComposerLayout\(/, '未按容器高度/底部占用计算输入栏布局');
  assert.match(ASSISTANT, /clampComposerInputHeight\(/, '输入框高度未走统一夹取');
  assert.match(ASSISTANT, /composerSidePadding\(/, '输入栏未应用左右安全区');
  assert.match(ASSISTANT, /isNearConversationBottom\(/, '消息区未使用离底阈值判断');
  assert.match(ASSISTANT, /onLayout=/, '根容器未测量实际可用高度');
  assert.match(ASSISTANT, /multiline/, '输入框未开启多行');
  assert.match(ASSISTANT, /submitBehavior="newline"/, '多行输入回车未固定为换行');
  assert.match(ASSISTANT, /maxHeight:\s*\w+\.maxHeight/, 'TextInput maxHeight 未受动态上限约束');
  assert.match(ASSISTANT, /paddingTop:\s*\w+\.verticalPadding/, '输入栏未使用动态垂直内边距');
  assert.match(ASSISTANT, /height:\s*\w+\.actionHeight/, '发送/停止按钮未使用动态高度');
  assert.match(ASSISTANT, /keyboardShouldPersistTaps="handled"/, '消息区未设置 keyboardShouldPersistTaps');
  assert.match(ASSISTANT, /scrollToEnd\(/, '消息区未自动滚动到最新消息');
  assert.match(ASSISTANT, /Math\.max\(\s*layoutBottomInset\s*,\s*effectiveBottomInset\s*\)/, '收键盘动画期间未保留较大的 layoutBottomInset');
  assert.match(ASSISTANT, /finished[\s\S]{0,500}setLayoutBottomInset\(target\)/, '未在动画 finished 后才放宽 layoutBottomInset');
  assert.match(ASSISTANT, /bottomAnimationSeqRef/, '未用序号防止快速收/弹键盘竞态回写旧值');
  assert.ok(!/KeyboardAvoidingView/.test(ASSISTANT), 'Assistant 不应依赖 edge-to-edge 下失效的 KeyboardAvoidingView');
});

test('App 静态语义：键盘弹出时隐藏 BottomNav', () => {
  assert.match(APP, /useKeyboardInset\(\)/, 'Shell 未订阅键盘高度');
  assert.match(APP, /keyboardInset\s*>\s*0[\s\S]{0,120}<BottomNav/, 'BottomNav 未随键盘显隐联动');
});

test('SheetShell 静态语义：用同一键盘 inset 避让（AiConfigSheet 等不回归）', () => {
  assert.ok(!/KeyboardAvoidingView/.test(COMPONENTS), 'SheetShell 仍依赖 edge-to-edge 下失效的 KeyboardAvoidingView');
  assert.match(COMPONENTS, /useKeyboardInset\(\)/, 'SheetShell 未订阅键盘高度');
  assert.match(COMPONENTS, /avoidKeyboard[\s\S]{0,160}paddingBottom:\s*keyboardInset/, 'SheetShell 未按键盘高度抬起面板');
});
