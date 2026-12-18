/**
 * W5 UI 收纳的接线静态断言。
 *
 * 纯逻辑（能力解析/指令载荷/防闪回）已由各自单测覆盖；这里守的是「这些能力真的接到了
 * 面板上」——UI 依赖 react-native，在 Node 里加载不了，只能像 `multi-car-static.test.mts`
 * 那样对源码做静态断言。守四件事：
 *   1) 温控面板接入 `resolveCloudCapabilities` / `seatCommand` / `SeatLevelCapsule` / `onShareLog`；
 *   2) 三个面板（温控/车控/车身控制）的尾门门禁都考虑云端 `mqttTrunk`；
 *   3) 二次确认抽屉 `TrunkConfirmSheet` 存在并按下发 `runner.runId` + `trunk_ajar_st` 方向，
 *      pending 只表示 submitting（取消/关闭不被禁用，确认后不立即关闭，反馈在抽屉里可见）；
 *   4) 车控页快捷位走 `effectiveQuickCommands` 过滤；
 *   5) 双路径尾门门禁仅在 `!caps.mqttTrunk` 时才要求蓝牙条件；
 *   6) 除霜共用状态位注明局限、pending 有「待确认」标识；
 *   7) `StatusScreen` 接受 `capabilityTypeCodeOverride`；四个面板接受 `caps` prop（Debug function 预设透传）。
 * 动态 className 由 `no-dynamic-classname.test.mts` 统一守卫。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const APP = join(ROOT, 'apps/mobile');
const read = (relative: string): string => readFileSync(join(APP, relative), 'utf8');

test('ClimateControlSheet 接入云端能力分区', () => {
  const source = read('src/ui/screens/ClimateControlSheet.tsx');
  assert.match(source, /resolveCloudCapabilities\(\{/, '未调用 resolveCloudCapabilities');
  assert.match(source, /seatCommand\(/, '未使用 seatCommand 生成座椅指令');
  assert.match(source, /SeatLevelCapsule/, '未使用 SeatLevelCapsule 档位胶囊');
  assert.match(source, /onShareLog/, '缺少 onShareLog 导出日志入口');
  // 「理论兼容」角标 + pendingField 乐观值渲染是收纳面板的核心行为。
  assert.match(source, /AppOnlyTag/, '缺少 AppOnlyTag「理论兼容」角标');
  assert.match(source, /pendingField\(/, '未用 pendingField 渲染乐观值');
});

test('车控页与车身控制页的尾门门禁都纳入云端 mqttTrunk', () => {
  for (const rel of [
    'src/ui/screens/Control.tsx',
    'src/ui/screens/BodySecuritySheet.tsx',
  ]) {
    const source = read(rel);
    assert.match(source, /bleTrunkSupported/, `${rel} 缺 bleTrunkSupported`);
    assert.match(source, /mqttTrunk/, `${rel} 尾门门禁未纳入 mqttTrunk`);
    assert.match(source, /resolveCloudCapabilities\(\{/, `${rel} 未调用 resolveCloudCapabilities`);
  }
});

test('双路径车型只在无云端通道时才要求蓝牙条件（蓝牙关/未就绪不置灰）', () => {
  const control = read('src/ui/screens/Control.tsx');
  // 点击拦截：仅 !caps.mqttTrunk 时才走蓝牙门禁；有云端兜底的车型直接进确认抽屉。
  assert.match(control, /if \(!caps\.mqttTrunk && bleV2\) \{/, 'Control 点击拦截未限定无云端通道');
  // 置灰：!trunkSupported || (!caps.mqttTrunk && bleV2 && (蓝牙关 || 链路未就绪))。
  assert.match(
    control,
    /!trunkSupported \|\|\s*\(!caps\.mqttTrunk && bleV2 && \(bleKeyEnabled === false \|\| !trunkLinkReady\)\)/,
    'Control disabledFor 尾门表达式未限定无云端通道',
  );
  const body = read('src/ui/screens/BodySecuritySheet.tsx');
  assert.match(
    body,
    /const trunkBlocked =\s*!trunkSupported \|\| \(!caps\.mqttTrunk && trunkBleCapable && \(!trunkBleEnabled \|\| !trunkLinkReady\)\);/,
    'BodySecuritySheet trunkBlocked 未限定无云端通道',
  );
  // P5(DF, mqttTrunk=false) 仍保留原蓝牙门禁文案（零回归）。
  assert.match(body, /当前车型不支持电动尾门/);
  assert.match(body, /蓝牙钥匙已关闭/);
  assert.match(body, /需蓝牙连接/);
});

test('TrunkConfirmSheet 存在并按下发 runner.runId + trunk_ajar_st 方向', () => {
  const path = join(APP, 'src/ui/screens/TrunkConfirmSheet.tsx');
  assert.ok(existsSync(path), 'TrunkConfirmSheet.tsx 不存在');
  const source = readFileSync(path, 'utf8');
  assert.match(source, /runner\.runId/, '确认后未调用 runner.runId');
  assert.match(source, /trunk_ajar_st/, '未按 trunk_ajar_st 判定开/关方向');
  assert.match(source, /SheetShell/, '未用 SheetShell 包裹');
});

test('TrunkConfirmSheet 不因 pending 卡死：取消/关闭键始终可用，确认后不立即关闭', () => {
  const source = read('src/ui/screens/TrunkConfirmSheet.tsx');
  // pending 只表示本次提交在途，不得把 55 秒回读窗口算进去。
  assert.match(source, /const pending = submitting;/, 'pending 不再只表示 submitting');
  assert.ok(!/const pending = submitting \|\|/.test(source), 'pending 又混入了 stateOf 回读窗口');
  // SheetShell 的 onClose 不被禁用/置空。
  assert.match(source, /onClose=\{onClose\}/, 'SheetShell onClose 被替换（关闭键不可用）');
  assert.ok(!/onClose=\{pending/.test(source), 'SheetShell onClose 仍被 pending 禁用');
  // 取消键不 disabled，且始终绑定 onClose。
  const cancelStart = source.indexOf('accessibilityLabel="取消"');
  assert.ok(cancelStart > 0, '取消键不见了');
  const cancelBlock = source.slice(Math.max(0, cancelStart - 400), cancelStart + 400);
  assert.match(cancelBlock, /onPress=\{onClose\}/, '取消键不再调用 onClose');
  assert.ok(!/disabled=\{pending\}/.test(cancelBlock), '取消键仍被 pending 禁用');
  // 确认后不得立即 onClose()，保持打开展示反馈。
  assert.ok(!source.includes('onClose()'), '确认后仍立即 onClose()，反馈不可见');
  assert.match(source, /runner\.stateOf\(commandId\) === 'pending'/, '未按 stateOf(commandId) 判断待确认窗口');
  assert.match(source, /runner\.feedback/, '未展示 runner.feedback');
  assert.match(source, /已下发·待确认（最长约 55 秒回读确认）/, '缺少待确认窗口说明');
});

test('ClimateControlSheet 除霜共用状态位注明局限且 pending 有「待确认」标识', () => {
  const source = read('src/ui/screens/ClimateControlSheet.tsx');
  assert.match(source, /runner\.pendingField\('instant\.hvac\.hvac_defrost'/, '除霜未用 pendingField 渲染');
  assert.match(source, /前后除霜共用状态回读，开启任一路均显示为开/, '缺少共用状态位局限说明');
  assert.match(source, /defrostRead\.pending/, '除霜 pending 未参与渲染');
  assert.match(source, /待确认/, '除霜 pending 缺「待确认」标识');
});

test('StatusScreen 接受 capabilityTypeCodeOverride 覆盖能力判定车型代号', () => {
  const source = read('src/ui/screens/Status.tsx');
  assert.match(source, /capabilityTypeCodeOverride\?: string \| null;/, 'StatusScreen 缺 capabilityTypeCodeOverride 入参');
  assert.match(
    source,
    /vehicleTypeCode: capabilityTypeCodeOverride \?\? vehicle\?\.vehicleTypeCode \?\? '',/,
    'StatusScreen caps 未用 capabilityTypeCodeOverride 覆盖',
  );
});

test('四个面板接受 caps prop（Debug function 预设透传），未传时自行解析', () => {
  for (const rel of [
    'src/ui/screens/Control.tsx',
    'src/ui/screens/BodySecuritySheet.tsx',
    'src/ui/screens/ClimateControlSheet.tsx',
    'src/ui/screens/Status.tsx',
  ]) {
    const source = read(rel);
    assert.match(source, /caps\?: CloudCapabilities \| null;/, `${rel} 缺可选 caps prop`);
    assert.match(source, /capsProp \?\?\s*resolveCloudCapabilities\(\{/, `${rel} 未优先使用透传 caps`);
  }
});

test('Control 快捷位走 effectiveQuickCommands 过滤', () => {
  const source = read('src/ui/screens/Control.tsx');
  assert.match(source, /effectiveQuickCommands\(/, '未用 effectiveQuickCommands 过滤快捷位');
  assert.match(source, /TrunkConfirmSheet/, '车控页未接二次确认抽屉');
});

test('components 导出 SeatLevelCapsule', () => {
  const source = read('src/ui/components.tsx');
  assert.match(source, /export function SeatLevelCapsule\(/, '缺少 SeatLevelCapsule 导出');
});

test('ClimateControlSheet 一键情景按 caps 三项门禁且全 false 整组隐藏', () => {
  const source = read('src/ui/screens/ClimateControlSheet.tsx');
  assert.match(
    source,
    /const hasQuickPreset = caps\.quickCool \|\| caps\.quickWarm \|\| caps\.highTemp;/,
    '缺少三合一一键情景总门禁',
  );
  assert.match(source, /\{hasQuickPreset \? \(/, '「一键情景」标题未按总门禁整组隐藏');
  assert.match(source, /\{caps\.quickCool \? \(/, '极速降温未按 caps.quickCool 显隐');
  assert.match(source, /\{caps\.quickWarm \? \(/, '极速升温未按 caps.quickWarm 显隐');
  assert.match(source, /\{caps\.highTemp \? \(/, '高温抑菌未按 caps.highTemp 显隐');
});

test('ClimateControlSheet 除霜分区标题动态 + 共用回读提示仅前后除霜都支持时显示', () => {
  const source = read('src/ui/screens/ClimateControlSheet.tsx');
  assert.match(
    source,
    /const hasFrontOrRearDefrost = caps\.frontDeforest \|\| caps\.rearDeforest;/,
    '缺少除霜是否有支持项的判定',
  );
  assert.match(
    source,
    /hasFrontOrRearDefrost && caps\.mirrorHeat\s*\?\s*'除霜与后视镜'\s*:\s*hasFrontOrRearDefrost\s*\?\s*'除霜'\s*:\s*'后视镜加热'/,
    '除霜分区标题未按「除霜+后视镜 / 仅除霜 / 仅后视镜」动态',
  );
  assert.match(source, /<CloudGroup title=\{defrostGroupTitle\}>/, '分组标题未使用动态值');
  assert.match(
    source,
    /\{caps\.frontDeforest && caps\.rearDeforest \? \(/,
    '前后除霜共用回读提示未限定 frontDeforest && rearDeforest',
  );
  assert.match(source, /前后除霜共用状态回读，开启任一路均显示为开/, '缺少共用回读局限说明');
});

test('SeatLevelCapsule 关(0) 选中态中性化，仅 1-3 用 primary 高亮', () => {
  const source = read('src/ui/components.tsx');
  assert.match(
    source,
    /const offSelectedBg =\s*scheme === 'dark' \? palette\['surface-container-highest'\] : palette\['inverse-surface'\];/,
    '关态选中底色未用中性 token',
  );
  assert.match(
    source,
    /const offSelectedFg = scheme === 'dark' \? palette\['on-surface'\] : palette\['inverse-on-surface'\];/,
    '关态选中前景未用中性 token',
  );
  assert.ok(
    !/offSelectedBg[^\n]*palette\.(primary|accent)/.test(source),
    '关态选中底色混入 primary/accent 强调色',
  );
  assert.ok(
    !/offSelectedFg[^\n]*palette\.(primary|accent)/.test(source),
    '关态选中前景混入 primary/accent 强调色',
  );
  assert.match(
    source,
    /selected\s*\?\s*level\.value === 0\s*\?\s*offSelectedBg\s*:\s*palette\.primary/s,
    '选中底色分支未区分关态（中性）与 1-3（primary）',
  );
  assert.match(
    source,
    /selected\s*\?\s*level\.value === 0\s*\?\s*offSelectedFg\s*:\s*palette\['on-primary'\]/s,
    '选中前景分支未区分关态（中性）与 1-3（primary）',
  );
});

test('尾门反馈文案统一为「开启尾门 / 关闭尾门」，UI 文件不含「后备箱」反馈文案', () => {
  for (const rel of [
    'src/ui/screens/Control.tsx',
    'src/ui/screens/BodySecuritySheet.tsx',
    'src/ui/screens/TrunkConfirmSheet.tsx',
    'src/ui/screens/ClimateControlSheet.tsx',
  ]) {
    assert.ok(!read(rel).includes('后备箱'), `${rel} 仍含「后备箱」反馈文案`);
  }
  const commands = readFileSync(join(ROOT, 'packages/protocol/src/commands.ts'), 'utf8');
  assert.ok(!commands.includes('后备箱'), '指令 label 仍是「后备箱」反馈文案');
  assert.match(commands, /id: 'trunk\.open',\s*\n\s*label: '开启尾门'/, 'trunk.open 反馈文案未改为「开启尾门」');
  assert.match(commands, /id: 'trunk\.close',\s*\n\s*label: '关闭尾门'/, 'trunk.close 反馈文案未改为「关闭尾门」');
});
