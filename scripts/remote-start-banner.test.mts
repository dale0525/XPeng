/**
 * 倒计时横幅「立即锁车」键帽（Issue #13 · v0.16.0 Batch 1 · U1）。
 *
 * 横幅是纯展示组件，依赖 react-native / NativeWind，无法在 Node 测试器里真渲染
 * （项目未装 react-test-renderer）。这里按仓库惯例用**源码契约**钉死 U1 的
 * 不可见行为：props 开关语义、键帽 testID、忙碌文案、触控高度、窄屏数字与配色口径。
 * 一旦有人把 showLockNow 改回「靠 onLockNow 有无推断」、把键帽 testID 改回
 * control- 前缀、或写死颜色，这些断言会失败。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const SRC = readFileSync(join(ROOT, 'apps/mobile/src/ui/remote-start-banner.tsx'), 'utf8');

test('showLockNow 是可选的显式开关，默认 false，键帽严格受它控制', () => {
  assert.match(SRC, /export function RemoteStartBanner\(/);
  // 声明与默认值。
  assert.match(SRC, /showLockNow\?: boolean;/, '缺少 showLockNow?: boolean 声明');
  assert.match(SRC, /showLockNow = false,/, 'showLockNow 默认值必须为 false');
  // 键帽只在 showLockNow 为真时渲染，而不是根据回调是否传入推断。
  assert.match(SRC, /\{showLockNow \? \(/, '键帽必须由 showLockNow 门控');
  assert.ok(
    !SRC.includes('typeof onLockNow === function') &&
      !/typeof onLockNow === 'function'/.test(SRC),
    '不得再用 onLockNow 是否为函数来推断是否显示键帽',
  );
});

test('保留现有回调/忙碌 props，并保留四个既有 testID', () => {
  assert.match(SRC, /onLockNow\?: \(\(\) => void\) \| null;/);
  assert.match(SRC, /lockNowBusy\?: boolean;/);
  for (const id of [
    'control-remote-start-banner',
    'control-remote-start-title',
    'control-remote-start-countdown',
    'control-remote-start-segments',
  ]) {
    assert.ok(SRC.includes(`testID="${id}"`), `既有 testID 被改动：${id}`);
  }
});

test('键帽 testID 为 remote-start-lock-now，忙碌时显示「锁车中…」并禁用', () => {
  assert.match(SRC, /testID="remote-start-lock-now"/);
  assert.ok(
    !SRC.includes('control-remote-start-lock-now'),
    '键帽 testID 不应沿用 control- 前缀',
  );
  // 忙碌文案必须可见，且由 lockNowBusy 驱动；防重靠 disabled。
  assert.match(SRC, /\{lockNowBusy \? '锁车中…' : '立即锁车'\}/, '忙碌文案未接线');
  assert.match(SRC, /disabled=\{lockNowBusy \|\| !onLockNow\}/, '忙碌或回调缺失时应禁用键帽');
});

test('showLockNow=true 但缺 onLockNow 时键帽 disabled，避免可点无动作', () => {
  // disabled 表达式必须同时覆盖 lockNowBusy 与 onLockNow 缺失两种情况。
  assert.match(
    SRC,
    /disabled=\{lockNowBusy \|\| !onLockNow\}/,
    'onLockNow 缺失时键帽必须 disabled，不能只靠 lockNowBusy',
  );
  // 键帽仍由 showLockNow 门控渲染，即便回调缺失也不会出现可点却无动作的键帽。
  assert.match(SRC, /\{showLockNow \? \(/);
});

test('lockNowBusy=true 时键帽 disabled 且显示「锁车中…」', () => {
  assert.match(SRC, /disabled=\{lockNowBusy \|\| !onLockNow\}/, 'lockNowBusy 必须进入 disabled');
  assert.match(SRC, /\{lockNowBusy \? '锁车中…' : '立即锁车'\}/, '忙碌文案未接线');
});

test('键帽触控高度 ≥44dp，倒计时等宽数字且不换行（360dp 窄屏不挤压）', () => {
  assert.match(SRC, /min-h-\[44px\]/, '键帽触控高度必须 ≥44dp');
  assert.match(SRC, /fontVariant: \['tabular-nums'\]/, '倒计时必须用等宽数字');
  // 倒计时单行显示，避免窄屏被挤出换行。
  const countdownBlock = SRC.slice(
    SRC.indexOf('testID="control-remote-start-countdown"'),
    SRC.indexOf('{showLockNow ? ('),
  );
  assert.match(countdownBlock, /numberOfLines=\{1\}/, '倒计时数字应限定单行');
});

test('颜色全部走 usePalette()，不写死 hex，也不使用 dark: 或动态 className', () => {
  assert.match(SRC, /usePalette\(\)/);
  assert.ok(!/#[0-9a-fA-F]{3,8}\b/.test(SRC), '禁止写死颜色值（应走 palette）');
  assert.ok(!SRC.includes('dark:'), '禁止使用 dark: 变体');
  assert.ok(!/className=\{[^}]*\?/.test(SRC), '禁止运行时拼/条件生成 className');
});

test('临期琥珀态复用既有 tone/phase 与 palette，不新造断点', () => {
  // 阶段由父级传入的 tone 决定，不在组件里重算秒数阈值。
  assert.match(SRC, /const warning = tone === 'warning';/);
  assert.match(SRC, /palette\['warning-container'\]/);
  assert.match(SRC, /palette\['on-warning-container'\]/);
  assert.match(SRC, /palette\['warning-track'\]/);
  // 进度轨仍用既有 litSegments 纯函数，倒计时公式保持不动（改动在 remote-start.ts 之外）。
  assert.match(SRC, /litSegments\(remainingSec\)/);
  assert.ok(!/REMOTE_START_WARNING_SEC/.test(SRC), '不应在横幅内新建临期断点');
});
