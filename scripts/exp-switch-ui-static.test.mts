/**
 * Issue #22 · WP-C：设置页「多车型适配实验室」UI + App 接线 + debugSeams 静态断言。
 *
 * Settings.tsx / App.tsx 依赖 react-native，Node 加载不了 → 沿用 settings-tristate /
 * health-report-ui-static 的静态源码断言口径。守：
 *   1) 03.6 区块落在 03.5 之后、04 之前，按 experimentalRangingVisible/experimentalV3Visible
 *      独立显隐，UI 层无车型码字面量、无 hex、无动态 className；
 *   2) 两个开关默认关、按车分桶持久化（'1'/'0' + parseExpEnabled），文案照 Issue 原文；
 *   3) App 接线：setRangingCollectorEnabled / runV3ReadOnlyCollection / resetV3Materials，
 *      含 4 处擦除挂载（登出 runtime 自动、开关 OFF、清空日志、切车/无车）；
 *   4) debugSeams 新增：EF/HA/ED 预设、debug-exp-state、debug-health-dirty-sample、
 *      debug.active-vin，且脏样本经脱敏器 0 命中。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  DEBUG_ACTIVE_VIN_KEY,
  DEBUG_ACTIVE_VIN_PRESETS,
  DEBUG_DIRTY_SAMPLE_LINES,
  DEBUG_VEHICLE_PRESETS,
} from '../apps/mobile/src/core/debug-seams.ts';
import {
  experimentalRangingVisible,
  experimentalV3Visible,
  v3ControlSupported,
} from '../packages/protocol/src/vehicle-capability.ts';
import { parseExpEnabled } from '../apps/mobile/src/core/storage-keys.ts';
import { createRedactor } from '../packages/protocol/src/diagnostic-log.ts';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const SETTINGS = join(ROOT, 'apps/mobile/src/ui/screens/Settings.tsx');
const APP = join(ROOT, 'apps/mobile/App.tsx');
const RUNTIME = join(ROOT, 'apps/mobile/src/core/ble-v3-runtime.ts');
const RUNNER = join(ROOT, 'apps/mobile/src/ui/command-runner.ts');
const read = (path: string): string => readFileSync(path, 'utf8');

/** 与 `no-dynamic-classname.test.mts` 同口径：抓 `className={...}` 里含 `?`/`${` 的表达式。 */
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

test('03.6 区块位于 03.5 与 04 之间，按两个纯函数各自独立显隐', () => {
  const src = read(SETTINGS);
  const s035 = src.indexOf('>本车蓝牙数字钥匙<');
  const s036 = src.indexOf('>多车型适配实验室<');
  const s04 = src.indexOf('>靠近自动解闭锁<');
  assert.ok(s035 > 0 && s036 > s035 && s04 > s036, '多车型适配实验室必须落在蓝牙数字钥匙之后、靠近自动解闭锁之前');
  assert.match(src, /experimentalRangingVisible\(typeCode\)/, '二代测距显隐未走纯函数');
  assert.match(src, /experimentalV3Visible\(typeCode\)/, '三代实验显隐未走纯函数');
  assert.match(src, /\{showExpRanging \|\| showExpV3 \? \(/, '整段 03.6 未按两个可见性联合守卫');
  assert.match(src, /\{showExpRanging \? \(/, '二代测距开关未独立显隐');
  assert.match(src, /\{showExpV3 \? \(/, '三代实验开关未独立显隐');
  assert.match(src, /v3ControlSupported\(typeCode\)/, '未用 v3ControlSupported 决定 DS/GB 说明');
  // 车型显隐矩阵与契约纯函数一致。
  for (const code of ['EF', 'EA', 'FA', 'HA']) {
    assert.equal(experimentalRangingVisible(code), true, `${code} 应显示二代测距开关`);
    assert.equal(experimentalV3Visible(code), false, `${code} 不应显示三代开关`);
  }
  for (const code of ['FC', 'FJ', 'HE', 'GB', 'DS']) {
    assert.equal(experimentalV3Visible(code), true, `${code} 应显示三代开关`);
    assert.equal(experimentalRangingVisible(code), false, `${code} 不应显示二代测距开关`);
  }
  for (const code of ['DF', 'DG', 'DB', 'DM', 'ED']) {
    assert.equal(experimentalRangingVisible(code), false, `${code} 应整段隐藏`);
    assert.equal(experimentalV3Visible(code), false, `${code} 应整段隐藏`);
  }
  assert.equal(v3ControlSupported('DS'), false);
  assert.equal(v3ControlSupported('GB'), false);
  assert.equal(v3ControlSupported('FC'), true);
});

test('Settings 无车型码字面量、无 hex、无动态 className', () => {
  const src = read(SETTINGS);
  const codeLiteral = /(['"])(?:DF|DG|DB|DC|DE|DM|DP|DS|EE|ED|EF|EH|EA|FA|FC|FE|FF|FH|FJ|FK|GA|GB|HA|HE|HR)(['"])/;
  assert.ok(!codeLiteral.test(src), 'Settings.tsx 出现车型码字面量');
  assert.ok(!/===\s*['"](?:DF|EF|HA|ED|FC)['"]/.test(src), 'Settings.tsx 直接比较车型码');
  assert.ok(!/#[0-9A-Fa-f]{3,8}\b/.test(src), 'Settings.tsx 出现硬编码 hex 颜色');
  const offenders = dynamicClassNameExpressions(src);
  assert.deepEqual(offenders, [], `动态 className 会把 NativeWind 拖进重解析：\n${offenders.join('\n')}`);
});

test('03.6 文案照 Issue 原文 + DS/GB 仅只读说明 + testID 齐全', () => {
  const src = read(SETTINGS);
  assert.match(src, /参与靠近解闭锁测距采集（只测距、不动车）/);
  assert.match(src, /App 会无感记录蓝牙信号强弱，绝不会自动解锁或锁车/);
  assert.match(src, /一键复制车型体检报告/);
  assert.match(src, /开启三代蓝牙实验模式（未实车验证）/);
  assert.match(src, /自动获取三代一次性蓝牙凭证并尝试近场控车（解锁、锁车、车窗、尾门）/);
  assert.match(src, /若失败或不在车旁会自动退回云端网络，且绝不创建或删除车辆钥匙。随时可一键关闭。/);
  assert.match(src, /仅作只读凭证与蓝牙信息采集、绝不发车控指令/);
  assert.match(src, /testID="exp-ranging-row"/);
  assert.match(src, /testID="exp-ranging-desc"/);
  assert.match(src, /testID="exp-v3-row"/);
  assert.match(src, /testID="exp-v3-desc"/);
  assert.match(src, /testID="exp-v3-nocontrol-note"/);
  assert.match(src, /\{!v3ControlOk \? \(/, 'DS/GB 说明未按 v3ControlSupported 条件渲染');
});

test('开关默认关闭：parseExpEnabled 缺省关，App 状态初值 false，落盘写 1/0', () => {
  assert.equal(parseExpEnabled(null), false);
  assert.equal(parseExpEnabled(''), false);
  assert.equal(parseExpEnabled('0'), false);
  assert.equal(parseExpEnabled('1'), true);
  const app = read(APP);
  assert.match(app, /const \[expRangingEnabled, setExpRangingEnabled\] = useState\(false\)/);
  assert.match(app, /const \[expV3Enabled, setExpV3Enabled\] = useState\(false\)/);
  assert.match(app, /setExpRangingEnabled\(parseExpEnabled\(rangingRaw\)\)/);
  assert.match(app, /setExpV3Enabled\(parseExpEnabled\(v3Raw\)\)/);
  assert.match(app, /native\.storageSet\(expRangingKey\(vin\), on \? '1' : '0'\)/);
  assert.match(app, /native\.storageSet\(expV3Key\(vin\), on \? '1' : '0'\)/);
});

test('App 接线：A/B 开关动作、多车读回、4 处擦除挂载', () => {
  const app = read(APP);
  // A：只调 setRangingCollectorEnabled（纯广播测距，零发令）。
  assert.match(app, /import \{[^}]*setRangingCollectorEnabled[^}]*\} from '\.\/src\/core\/ble'/);
  assert.match(app, /const result = await setRangingCollectorEnabled\(vin, on\)/);
  // B：ON 且三代 → runV3ReadOnlyCollection；OFF → resetV3Materials('switch_off')。
  assert.match(app, /void runV3ReadOnlyCollection\(\{ vin, typeCode: code \}\)/);
  assert.ok(app.includes("resetV3Materials('switch_off')"), '开关 OFF 缺少擦除调用');
  assert.match(app, /if \(experimentalV3Visible\(code\)\)/);
  // 切车/切换活跃 VIN 读回两个开关桶值。
  assert.match(app, /native\.storageGet\(expRangingKey\(vin\)\)/);
  assert.match(app, /native\.storageGet\(expV3Key\(vin\)\)/);
  assert.match(app, /setExpRangingEnabled\(parseExpEnabled\(rangingRaw\)\)/);
  assert.match(app, /setExpV3Enabled\(parseExpEnabled\(v3Raw\)\)/);

  // 4 处擦除挂载：
  // ① 登出：runtime 自动订阅会话；
  const runtime = read(RUNTIME);
  assert.ok(runtime.includes("resetV3Materials('logout')"), 'runtime 缺少登出擦除');
  // ② 开关 OFF：command-runner + App 开关 OFF；
  const runner = read(RUNNER);
  assert.ok(runner.includes("resetV3Materials('exp_v3_off')"), 'command-runner 缺少开关 OFF 擦除');
  assert.ok(app.includes("resetV3Materials('switch_off')"), 'App 缺少开关 OFF 擦除');
  // ③ 清空日志：clearHealthSnapshots 之后擦除；
  const clearAt = app.indexOf("await clearHealthSnapshots().catch(() => {});\n      resetV3Materials('clear_logs');");
  assert.ok(clearAt > 0, "清空日志缺少 resetV3Materials('clear_logs') 挂载");
  // ④ 切车/无车：setActiveVehicle(null) 后擦除，以及真实切车时擦除；
  const nullAt = app.indexOf('setActiveVehicle(null);');
  assert.ok(nullAt > 0, '找不到 setActiveVehicle(null)');
  const afterNull = app.slice(nullAt, nullAt + 200);
  assert.ok(afterNull.includes("resetV3Materials('vehicle_change');"), 'setActiveVehicle(null) 缺少擦除挂载');
  assert.ok(
    app.includes("if (previousVin && previousVin !== next.vin) resetV3Materials('vehicle_change');"),
    '切车缺少擦除挂载',
  );
});

test('debugSeams：预设含 EF/HA/ED，回显/脏样本/active-vin 输入输出契约', () => {
  for (const code of ['EF', 'HA', 'ED']) {
    assert.ok((DEBUG_VEHICLE_PRESETS as readonly string[]).includes(code), `DEBUG_VEHICLE_PRESETS 缺 ${code}`);
  }
  assert.ok((DEBUG_VEHICLE_PRESETS as readonly string[]).includes('EA'), 'EA 预设应已存在');
  assert.ok((DEBUG_VEHICLE_PRESETS as readonly string[]).includes('FA'), 'FA 预设应已存在');
  assert.equal(DEBUG_ACTIVE_VIN_KEY, 'debug.active-vin');
  assert.deepEqual(
    DEBUG_ACTIVE_VIN_PRESETS.map((preset) => preset.id),
    ['vinA', 'vinB'],
  );
  for (const preset of DEBUG_ACTIVE_VIN_PRESETS) {
    assert.equal(preset.vin.length, 17, `${preset.id} 应为 17 位 VIN`);
  }

  const settings = read(SETTINGS);
  assert.match(settings, /testID="debug-exp-state"/);
  assert.match(settings, /testID="debug-health-dirty-sample"/);
  assert.match(settings, /testID=\{`debug-active-vin-\$\{preset\.id\}`\}/);
  assert.match(settings, /DEBUG_ACTIVE_VIN_PRESETS\.map\(\(preset\)/);
  const guardIdx = settings.indexOf('{debugSeams ? (');
  const expStateAt = settings.indexOf('testID="debug-exp-state"');
  const dirtyAt = settings.indexOf('testID="debug-health-dirty-sample"');
  assert.ok(expStateAt > guardIdx, 'debug-exp-state 未落在 debugSeams 守卫内');
  assert.ok(dirtyAt > guardIdx, 'debug-health-dirty-sample 未落在 debugSeams 守卫内');

  const app = read(APP);
  // 回显字符串格式：rangingVisible=/v3Visible=/ranging=/v3=/vinHash=，值来自 App 派生。
  assert.match(
    app,
    /rangingVisible=\$\{experimentalRangingVisible\(capabilityVehicle\?\.vehicleTypeCode \?\? ''\) \? 'true' : 'false'\} v3Visible=\$\{experimentalV3Visible\(capabilityVehicle\?\.vehicleTypeCode \?\? ''\) \? 'true' : 'false'\} ranging=\$\{expRangingEnabled \? '1' : '0'\} v3=\$\{expV3Enabled \? '1' : '0'\} vinHash=\$\{redactor\.hash\(expTargetVin\)\}/,
    'debug-exp-state 格式/派生不符契约',
  );
  assert.match(app, /const debugExpState = debugSeamsOn/);
  assert.match(app, /onDebugHealthDirtySample=\{debugSeamsOn \? debugHealthDirtySample : undefined\}/);
  assert.match(app, /debugExpState=\{debugExpState\}/);
  assert.match(app, /debugActiveVin=\{debugActiveVinValid\}/);
  assert.match(app, /onDebugActiveVinChange=\{changeDebugActiveVin\}/);
  assert.match(app, /DEBUG_DIRTY_SAMPLE_LINES/);
  assert.match(app, /native\.storageSet\(DEBUG_ACTIVE_VIN_KEY, next\)/);
  assert.match(app, /native\.storageGet\(DEBUG_ACTIVE_VIN_KEY\)/);
});

test('debug-health-dirty-sample：脏输入经 JS 脱敏器后 0 命中（假 VIN/MAC/手机号/车牌/eyJ/V3 裸 hex）', () => {
  const sample = DEBUG_DIRTY_SAMPLE_LINES.join('\n');
  assert.ok(sample.includes('LSVAM4187N2000001'), '脏样本应含假 17 位 VIN');
  assert.ok(sample.includes('AA:BB:CC:DD:EE:FF'), '脏样本应含假 MAC');
  assert.ok(sample.includes('13800138000'), '脏样本应含假手机号');
  assert.ok(sample.includes('粤A12345'), '脏样本应含假车牌');
  assert.match(sample, /eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/, '脏样本应含 eyJ JWT');
  const v3Hex = /[0-9a-fA-F]{112,}/.exec(sample);
  assert.ok(v3Hex, '脏样本应含 ≥56B V3 裸 hex token');

  const redactor = createRedactor('salt-exp-dirty-sample');
  for (const line of DEBUG_DIRTY_SAMPLE_LINES) {
    // 必须以 ctl / fallback 开头，体检快照观察者才会收进 ble trace。
    assert.match(line, /^(?:ctl|fallback) /, '脏样本行前缀不会被快照采集');
    const scrubbed = redactor.text(line);
    for (const raw of [
      'LSVAM4187N2000001',
      'AA:BB:CC:DD:EE:FF',
      '13800138000',
      '粤A12345',
      v3Hex[0],
    ]) {
      assert.ok(!scrubbed.includes(raw), `脱敏后仍命中脏样本：${raw}`);
    }
    assert.ok(!/\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/.test(scrubbed), '脱敏后仍命中 eyJ JWT');
  }
});
