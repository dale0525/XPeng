/**
 * 登录页与「车机应用安装（ADB）」弹窗的键盘避让回归测试。
 *
 * 纯逻辑部分直接执行 keyboard-input-reveal.ts（覆盖旧偏移归零、目标 scrollTo 值、
 * 合并定时器重测、失焦保护）；组件层只保留关键语义的静态契约。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  computeRevealScrollY,
  createInputRevealController,
} from '../apps/mobile/src/ui/keyboard-input-reveal.ts';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel: string): string => readFileSync(join(ROOT, rel), 'utf8');

const HOOK = read('apps/mobile/src/ui/use-keyboard-inset.ts');
const LOGIN = read('apps/mobile/src/ui/screens/Login.tsx');
const ADB = read('apps/mobile/src/ui/screens/AdbPushSheet.tsx');
const COMPONENTS = read('apps/mobile/src/ui/components.tsx');

function createFakeTimers() {
  let now = 0;
  let nextId = 1;
  const pending = new Map<number, { at: number; callback: () => void }>();
  return {
    scheduleTimer(callback: () => void, delayMs: number) {
      const id = nextId++;
      pending.set(id, { at: now + delayMs, callback });
      return id as unknown as ReturnType<typeof setTimeout>;
    },
    cancelTimer(timer: ReturnType<typeof setTimeout>) {
      pending.delete(timer as unknown as number);
    },
    advance(ms: number) {
      now += ms;
      for (const [id, task] of [...pending.entries()].sort((a, b) => a[1].at - b[1].at)) {
        if (task.at <= now) {
          pending.delete(id);
          task.callback();
        }
      }
    },
    pendingCount: () => pending.size,
  };
}

function makeInput(y: number, height = 48) {
  return {
    measureInWindow(cb: (x: number, y: number, width: number, height: number) => void) {
      cb(0, y, 200, height);
    },
  };
}

function makeScroll(frameY: number, height: number) {
  const calls: Array<{ y: number; animated?: boolean }> = [];
  return {
    calls,
    measureInWindow(cb: (x: number, y: number, width: number, height: number) => void) {
      cb(0, frameY, 320, height);
    },
    scrollTo(options: { y: number; animated?: boolean }) {
      calls.push(options);
    },
  };
}

test('computeRevealScrollY：视口边界、上方/下方滚动与钳制', () => {
  const viewport = { y: 100, height: 300 }; // 可视 116..384
  assert.equal(computeRevealScrollY(0, { y: 200, height: 48 }, viewport, 16), null);
  assert.equal(computeRevealScrollY(0, { y: 400, height: 48 }, viewport, 16), 64);
  assert.equal(computeRevealScrollY(100, { y: 60, height: 48 }, viewport, 16), 44);
  assert.equal(computeRevealScrollY(0, { y: 60, height: 48 }, viewport, 16), null, '顶部越界不得滚成负数');
  assert.equal(computeRevealScrollY(0, { y: 400, height: 48 }, { y: 0, height: 0 }, 16), null);
});

test('useKeyboardInputReveal 纯逻辑：重开/实例切换清旧偏移，目标 scrollTo 准确', () => {
  const timers = createFakeTimers();
  const scrollA = makeScroll(100, 300);
  let currentScroll: ReturnType<typeof makeScroll> | null = scrollA;
  const controller = createInputRevealController({
    getScroll: () => currentScroll,
    getKeyboardInset: () => 300,
    scheduleTimer: timers.scheduleTimer,
    cancelTimer: timers.cancelTimer,
  });
  controller.syncScrollInstance();
  const input = makeInput(400, 48); // bottom 448 > bottomLimit 384 => delta 64

  // 旧偏移 320 未清时会得到 384；reset 后必须从 0 算出 64。
  controller.onScroll(320);
  controller.onInputFocus(input);
  timers.advance(80);
  assert.equal(scrollA.calls.at(-1)?.y, 384);

  controller.reset();
  assert.equal(timers.pendingCount(), 0, 'reset 应清掉未触发定时器');
  controller.onInputFocus(input);
  assert.equal(timers.pendingCount(), 1);
  controller.reset();
  timers.advance(80);
  assert.equal(scrollA.calls.length, 1, 'reset 后旧定时器不得再触发滚动');
  controller.onInputFocus(input);
  timers.advance(80);
  assert.equal(scrollA.calls.at(-1)?.y, 64, 'reset 后旧偏移归零，目标应为 64');

  // 滚动实例切换（Modal 隐藏卸载后重开）：旧偏移、焦点与待执行定时器全部作废。
  controller.onScroll(320);
  controller.onInputFocus(input);
  assert.equal(timers.pendingCount(), 1);
  const scrollB = makeScroll(100, 300);
  currentScroll = scrollB;
  controller.syncScrollInstance();
  assert.equal(timers.pendingCount(), 0, '实例切换应清掉旧定时器');
  timers.advance(80);
  assert.equal(scrollB.calls.length, 0, '实例切换后旧焦点不得在新实例上滚动');
  controller.onInputFocus(input);
  timers.advance(80);
  assert.equal(scrollB.calls.at(-1)?.y, 64, '新实例偏移必须从 0 起算');

  // 发出 scrollTo 后不预写偏移：未收到真实 onScroll 时重复测量仍按旧偏移 0 计算。
  controller.reset();
  const scrollC = makeScroll(100, 300);
  currentScroll = scrollC;
  controller.syncScrollInstance();
  controller.onInputFocus(input);
  timers.advance(80);
  assert.equal(scrollC.calls.at(-1)?.y, 64);
  controller.scheduleReveal();
  timers.advance(80);
  assert.equal(scrollC.calls.at(-1)?.y, 64, 'scrollTo 未确认前不得把 64 记成新偏移导致滚到 128');
});

test('useKeyboardInputReveal 纯逻辑：动态布局合并定时器重测，失焦仅清当前 ref', () => {
  const timers = createFakeTimers();
  const scroll = makeScroll(100, 300);
  let keyboardInset = 300;
  const controller = createInputRevealController({
    getScroll: () => scroll,
    getKeyboardInset: () => keyboardInset,
    scheduleTimer: timers.scheduleTimer,
    cancelTimer: timers.cancelTimer,
  });
  controller.syncScrollInstance();
  const inputA = makeInput(400, 48);
  const inputB = makeInput(500, 48);

  controller.onInputFocus(inputA);
  controller.scheduleReveal();
  controller.scheduleReveal();
  assert.equal(timers.pendingCount(), 1, '重复布局触发应合并为单个待执行定时器');
  timers.advance(80);
  assert.equal(scroll.calls.length, 1, '合并后只应测量/滚动一次');
  assert.equal(scroll.calls[0].y, 64);

  // 旧输入的迟到 blur 不得清掉新输入已排期的重测。
  controller.onInputFocus(inputA);
  controller.onInputFocus(inputB);
  controller.onInputBlur(inputA);
  assert.equal(timers.pendingCount(), 1, '旧 ref 的 onBlur 不应清掉当前聚焦输入的定时器');
  timers.advance(80);
  assert.equal(scroll.calls.length, 2);
  assert.equal(scroll.calls.at(-1)?.y, 164);

  // 当前 ref 失焦后不再排期。
  controller.onInputBlur(inputB);
  controller.scheduleReveal();
  assert.equal(timers.pendingCount(), 0);
  timers.advance(80);
  assert.equal(scroll.calls.length, 2);

  // 键盘收起时不排期，重新弹出后可恢复。
  controller.onInputFocus(inputA);
  keyboardInset = 0;
  controller.scheduleReveal();
  assert.equal(timers.pendingCount(), 0, '键盘未弹出时不得测量');
  keyboardInset = 300;
  controller.scheduleReveal();
  assert.equal(timers.pendingCount(), 1);
  timers.advance(80);
  assert.equal(scroll.calls.length, 3);
});

test('useKeyboardInputReveal hook：复用纯控制器并在实例/键盘/失焦时接线', () => {
  assert.match(HOOK, /createInputRevealController/, 'hook 未复用纯控制器');
  assert.match(HOOK, /syncScrollInstance\(\)/, '未在滚动实例变化时同步重置');
  assert.match(HOOK, /onInputBlur/, '未暴露失焦清理');
  assert.match(HOOK, /scheduleReveal/, '未暴露合并重测触发方法');
  assert.match(HOOK, /reset/, '未暴露 reset');
  assert.match(HOOK, /useEffect\(\(\) => \{\s*controller\.scheduleReveal\(\);\s*\}, \[keyboardInset, controller\]\)/, '键盘高度变化后未触发合并重测');
});

test('Login 静态语义：去掉失效的 KeyboardAvoidingView，按键盘 inset 收缩并滚动跟随输入框', () => {
  assert.ok(!/KeyboardAvoidingView/.test(LOGIN), 'Login 仍依赖 edge-to-edge 下失效的 KeyboardAvoidingView');
  assert.match(LOGIN, /useKeyboardInset\(\)/, 'Login 未订阅键盘高度');
  assert.match(LOGIN, /useKeyboardInputReveal\(/, 'Login 未复用输入框滚动跟随 hook');
  assert.match(LOGIN, /paddingBottom:\s*Math\.max\(insets\.bottom,\s*keyboardInset\)/, 'Login 根容器未按键盘高度收缩');
  assert.match(LOGIN, /<ScrollView[\s\S]{0,300}ref=\{scrollRef\}/, 'Login ScrollView 未挂 ref');
  assert.match(LOGIN, /<ScrollView[\s\S]{0,600}onScroll=\{onScroll\}/, 'Login ScrollView 未同步滚动偏移');
  assert.match(LOGIN, /<ScrollView[\s\S]{0,700}onLayout=\{scheduleReveal\}/, 'Login ScrollView 视口变化未触发重测');
  assert.match(LOGIN, /<ScrollView[\s\S]{0,800}onContentSizeChange=\{scheduleReveal\}/, 'Login 内容高度变化未触发重测');
  assert.match(LOGIN, /ref=\{phoneInput\}[\s\S]{0,120}onFocus=\{\(\) => onInputFocus\(phoneInput\.current\)\}[\s\S]{0,80}onBlur=\{\(\) => onInputBlur\(phoneInput\.current\)\}/, '手机号输入框聚焦/失焦未接线');
  assert.match(LOGIN, /ref=\{codeInput\}[\s\S]{0,120}onFocus=\{\(\) => onInputFocus\(codeInput\.current\)\}[\s\S]{0,80}onBlur=\{\(\) => onInputBlur\(codeInput\.current\)\}/, '验证码输入框聚焦/失焦未接线');

  const requestCodeBody = LOGIN.match(/function requestCode\(\)[\s\S]*?\n  \}/)?.[0] ?? '';
  assert.match(requestCodeBody, /Keyboard\.dismiss\(\)[\s\S]{0,120}setCaptcha\('sms'\)/, '获取验证码打开滑块前未收起键盘');
  const submitCodeBody = LOGIN.match(/async function submitCode\([\s\S]*?\n  \}/)?.[0] ?? '';
  assert.match(submitCodeBody, /Keyboard\.dismiss\(\)[\s\S]{0,120}setCaptcha\('login'\)/, '登录滑块前未收起键盘');
});

test('AdbPushSheet 静态语义：SheetShell 启用 avoidKeyboard，全部输入框聚焦/失焦与动态布局重测', () => {
  assert.match(ADB, /<SheetShell[\s\S]{0,300}avoidKeyboard/, 'AdbPushSheet 未启用 SheetShell 的 avoidKeyboard 避让');
  assert.match(ADB, /useKeyboardInset\(\)/, 'AdbPushSheet 未订阅键盘高度');
  assert.match(ADB, /useKeyboardInputReveal\(/, 'AdbPushSheet 未复用输入框滚动跟随 hook');
  assert.match(ADB, /useEffect\(\(\) => \{\s*reset\(\);\s*\}, \[visible, reset\]\)/, 'AdbPushSheet 未在 visible 变化（关闭/重开）时重置滚动状态');
  assert.match(ADB, /<FlatList[\s\S]{0,400}ref=\{listRef\}/, 'AdbPushSheet FlatList 未挂 ref');
  assert.match(ADB, /<FlatList[\s\S]{0,600}onScroll=\{onScroll\}/, 'AdbPushSheet FlatList 未同步滚动偏移');
  assert.match(ADB, /<FlatList[\s\S]{0,700}onLayout=\{scheduleReveal\}/, 'AdbPushSheet 视口变化未触发合并重测');
  assert.match(ADB, /<View className="flex-1" onLayout=\{scheduleReveal\}>/, 'AdbPushSheet 容器变化未触发合并重测');
  assert.match(ADB, /ListHeaderComponent=\{[\s\S]{0,180}onLayout=\{scheduleReveal\}/, 'AdbPushSheet 列表头动态内容变化未触发合并重测');
  assert.match(ADB, /ref=\{aliasInputRef\}[\s\S]{0,120}onFocus=\{\(\) => onInputFocus\(aliasInputRef\.current\)\}[\s\S]{0,80}onBlur=\{\(\) => onInputBlur\(aliasInputRef\.current\)\}/, '设备别名输入框聚焦/失焦未接线');
  assert.match(ADB, /ref=\{manualInputRef\}[\s\S]{0,120}onFocus=\{\(\) => onInputFocus\(manualInputRef\.current\)\}[\s\S]{0,80}onBlur=\{\(\) => onInputBlur\(manualInputRef\.current\)\}/, '手动 IP:端口输入框聚焦/失焦未接线');
  assert.match(ADB, /ref=\{queryInputRef\}[\s\S]{0,120}onFocus=\{\(\) => onInputFocus\(queryInputRef\.current\)\}[\s\S]{0,80}onBlur=\{\(\) => onInputBlur\(queryInputRef\.current\)\}/, '应用搜索输入框聚焦/失焦未接线');
  assert.match(ADB, /keyboardInset > 0 \? 16 : Math\.max\(effectiveBottomInset, 16\)/, '底部操作栏键盘弹出时未去掉重复底部安全区留白');
  assert.match(COMPONENTS, /avoidKeyboard[\s\S]{0,160}paddingBottom:\s*keyboardInset/, 'SheetShell 统一避让机制回归');
});
