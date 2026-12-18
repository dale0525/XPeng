import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';
import {
  APP_ONLY_COMMAND_IDS,
  CUSTOM_COMMAND_IDS,
} from '../apps/mobile/src/core/quick-commands.ts';

const here = dirname(fileURLToPath(import.meta.url));
const KOTLIN_WIDGET_SHORTCUTS = resolve(
  here,
  '../apps/mobile/android/app/src/main/java/com/logiconsole/xpcarinfo/widgets/WidgetShortcuts.kt',
);
const CUSTOM_COMMAND_SHEET = resolve(here, '../apps/mobile/src/ui/screens/CustomCommandSheet.tsx');
const WIDGET_BRIDGE = resolve(here, '../apps/mobile/src/core/widget-bridge.ts');
const DRAWABLE_DIR = resolve(here, '../apps/mobile/android/app/src/main/res/drawable');

/**
 * 从 Kotlin `WidgetShortcuts.META` 里抽取键集合。
 *
 * META 的每一项形如 `"doorLock" to Meta(R.string.xxx, R.drawable.xxx)`。这里只抓
 * `"<id>" to Meta(` 这种精确模式，避免误抓 APP_ONLY_IDS / DEFAULT_IDS 里的字符串。
 */
function parseKotlinMetaKeys(source: string): string[] {
  const keys: string[] = [];
  const re = /"([A-Za-z][A-Za-z0-9]*)"\s+to\s+Meta\(/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(source)) !== null) {
    keys.push(match[1]);
  }
  return keys;
}

test('Kotlin META 与 TS CUSTOM_COMMAND_IDS 对齐（App-only 除外）', () => {
  const kotlin = parseKotlinMetaKeys(readFileSync(KOTLIN_WIDGET_SHORTCUTS, 'utf8'));
  const ts = CUSTOM_COMMAND_IDS.filter((id) => !APP_ONLY_COMMAND_IDS.includes(id));

  // 两侧都不能有重复项。
  assert.equal(new Set(kotlin).size, kotlin.length, 'Kotlin META 出现重复键');
  assert.equal(new Set(ts).size, ts.length, 'TS CUSTOM_COMMAND_IDS 出现重复项');

  // 集合必须完全一致：任何一侧多/少一个 id 都会让桌面键位与点下去的动作错位。
  assert.deepEqual(
    [...kotlin].sort(),
    [...ts].sort(),
    'Kotlin META 键集合与 TS CUSTOM_COMMAND_IDS（App-only 除外）不一致',
  );
  assert.equal(kotlin.length, ts.length);
});

test('新增的除霜指令在两侧都存在', () => {
  const kotlin = new Set(parseKotlinMetaKeys(readFileSync(KOTLIN_WIDGET_SHORTCUTS, 'utf8')));
  for (const id of ['defrostFront', 'defrostRear']) {
    assert.ok(kotlin.has(id), `Kotlin META 缺少 ${id}`);
    assert.ok(CUSTOM_COMMAND_IDS.includes(id as never), `TS CUSTOM_COMMAND_IDS 缺少 ${id}`);
  }
});

test('App-only 指令不出现在 Kotlin META（组件侧过滤）', () => {
  const kotlin = new Set(parseKotlinMetaKeys(readFileSync(KOTLIN_WIDGET_SHORTCUTS, 'utf8')));
  for (const id of APP_ONLY_COMMAND_IDS) {
    assert.ok(!kotlin.has(id), `App-only 指令 ${id} 不应出现在组件 META 中`);
  }
});

test('P2-1 已选的不支持项可取消、但不支持新增', () => {
  const sheet = readFileSync(CUSTOM_COMMAND_SHEET, 'utf8');
  // toggle 守卫：不支持的项仅在「尚未选中」时拒绝，已选项仍可取消。
  assert.match(sheet, /if \(!supported && !prev\.includes\(id\)\) return prev;/);
  // 卡片：仅未选中的不支持项禁用，已选项保持可点。
  assert.match(sheet, /onPress=\{\(\) => toggle\(option\.id\)\}/);
  assert.match(sheet, /disabled=\{!supported && !selectedOption\}/);
  assert.match(
    sheet,
    /accessibilityState=\{\{ checked: selectedOption, disabled: !supported && !selectedOption \}\}/,
  );
  // 提示文案同步：明确告知已选的不支持项可点按取消。
  assert.match(sheet, /已选的不支持项可点按取消/);
  // 旧形态（整卡 disabled + onPress 置空）不得回流。
  assert.ok(!sheet.includes('onPress={supported ? () => toggle(option.id) : undefined}'));
  assert.ok(!sheet.includes('disabled={!supported}'));
});

test('P3-7 可用车辆指令数量从 CUSTOM_COMMAND_OPTIONS.length 取，不再硬编码 17', () => {
  const sheet = readFileSync(CUSTOM_COMMAND_SHEET, 'utf8');
  assert.ok(!sheet.includes('可用车辆指令（17）'), 'CustomCommandSheet 仍硬编码「可用车辆指令（17）」');
  assert.match(sheet, /可用车辆指令（\$\{CUSTOM_COMMAND_OPTIONS\.length\}）/);
});

test('P3-2 widget-bridge 删除被拦截遮蔽的 tailgateOpen 死分支', () => {
  const bridge = readFileSync(WIDGET_BRIDGE, 'utf8');
  const resolveStart = bridge.indexOf('async function resolveCommand(');
  const resolveEnd = bridge.indexOf('/** 非开关类快捷指令', resolveStart);
  assert.ok(resolveStart > 0 && resolveEnd > resolveStart, '未找到 resolveCommand 函数体');
  const resolveBody = bridge.slice(resolveStart, resolveEnd);
  assert.ok(!resolveBody.includes("case 'tailgateOpen'"), 'resolveCommand 仍保留 tailgateOpen 死分支');
  assert.ok(!resolveBody.includes('bleTrunkSupported'), 'resolveCommand 仍做尾门能力判定');
  // 拦截与待确认标记消费必须保留。
  assert.match(bridge, /if \(id === 'tailgateOpen'\) \{[\s\S]*?请在 App 中确认[\s\S]*?detail: 'needs-confirm'/);
  assert.match(bridge, /export async function consumeWidgetPendingConfirm/);
});

test('P3-8 前后除霜使用独立矢量图标且文件存在', () => {
  const kotlin = readFileSync(KOTLIN_WIDGET_SHORTCUTS, 'utf8');
  assert.match(
    kotlin,
    /"defrostFront"\s+to\s+Meta\(R\.string\.widget_label_defrost_front,\s*R\.drawable\.ic_widget_defrost_front\)/,
  );
  assert.match(
    kotlin,
    /"defrostRear"\s+to\s+Meta\(R\.string\.widget_label_defrost_rear,\s*R\.drawable\.ic_widget_defrost_rear\)/,
  );
  for (const name of ['ic_widget_defrost_front.xml', 'ic_widget_defrost_rear.xml']) {
    const xml = readFileSync(resolve(DRAWABLE_DIR, name), 'utf8');
    assert.match(xml, /@color\/widget_ink/, `${name} 应使用 @color/widget_ink tint`);
    assert.match(xml, /android:pathData=/, `${name} 缺少矢量路径`);
  }
});
