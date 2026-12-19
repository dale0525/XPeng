/**
 * UX 验收接缝「模拟车型」的静态源码断言（W5 席）。
 *
 * `App.tsx` / `Settings.tsx` 依赖 react-native，在 Node 里加载不了，只能像
 * `multi-car-static.test.mts` / `settings-tristate.test.mts` 那样对源码做静态断言。
 * 这里守四件事：
 *   1) 覆盖生效必须是 `__DEV__ && debugSeams && DEBUG_TYPE_CODES.includes(...)` 三条件；
 *   2) 安全边界：debugSeams 关闭（或 Release __DEV__=false）时，残留的
 *      `debug.vehicleTypeCode` 也不能影响任何判定；
 *   3) Settings 的「模拟车型」行落在 debugSeams 守卫内，选项来自 DEBUG_TYPE_CODES，
 *      不硬编码车型码字面量；
 *   4) `vehicle-capability.ts` 仍是纯数据/纯函数，没有混入存储或调试逻辑。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const APP = join(ROOT, 'apps/mobile/App.tsx');
const SETTINGS = join(ROOT, 'apps/mobile/src/ui/screens/Settings.tsx');
const KEYS = join(ROOT, 'apps/mobile/src/core/storage-keys.ts');
const CAPABILITY = join(ROOT, 'packages/protocol/src/vehicle-capability.ts');
const read = (path: string): string => readFileSync(path, 'utf8');

test('覆盖生效条件是 __DEV__ && debugSeams && DEBUG_TYPE_CODES 三条件', () => {
  const app = read(APP);
  const match = app.match(/const typeOverride =[\s\S]{0,260}?;/);
  assert.ok(match, 'App.tsx 缺少 typeOverride 派生（模拟车型生效条件）');
  const gate = match[0];
  // 双门：__DEV__（Release 折叠）必须先于 debugSeams（用户可开关），两者同时出现。
  assert.match(gate, /__DEV__\s*&&\s*debugSeams/, '生效条件缺 __DEV__ 或 debugSeams（Release 绕过门禁）');
  // 成员校验：只接受 DEBUG_TYPE_CODES 里的 5 个合法代号（脏值当作无覆盖）。
  assert.match(
    gate,
    /DEBUG_TYPE_CODES[\s\S]*?\.includes\(debugVehicleType\)/,
    '生效条件缺 DEBUG_TYPE_CODES 成员校验',
  );
  // 三条件写在同一表达式里，缺任一个都不会派生覆盖值。
  const devAt = gate.indexOf('__DEV__');
  const seamsAt = gate.indexOf('debugSeams');
  const codesAt = gate.indexOf('DEBUG_TYPE_CODES');
  assert.ok(devAt >= 0 && seamsAt > devAt && codesAt > seamsAt, '三条件顺序/缺项不对');
});

test('覆盖只派生 capabilityVehicle 的能力判定输入，不改真实车、不碰车控链路', () => {
  const app = read(APP);
  // 派生对象在唯一入口用 toKeyTypeCode 把 vehicleTypeCode 归一（carTypeCode → 配置键），
  // 无覆盖时仍返回真实 vehicle；原值保留给信息行展示（见下方 SettingsScreen 断言）。
  assert.match(
    app,
    /const capabilityVehicle = vehicle[\s\S]{0,60}?vehicleTypeCode: toKeyTypeCode\(typeOverride \?\? vehicle\.vehicleTypeCode\)[\s\S]{0,180}?: vehicle;/,
    'capabilityVehicle 必须在唯一入口用 toKeyTypeCode 归一 vehicleTypeCode',
  );
  // 归一函数来自 vehicle-capability 真源。
  assert.match(
    app,
    /import \{[^}]*toKeyTypeCode[^}]*\} from '@xpeng\/protocol\/src\/vehicle-capability';/,
    'App 未从 vehicle-capability 导入 toKeyTypeCode',
  );
  // 原值保留用于展示：SettingsScreen 同时收到真实 vehicle 与归一后的 capabilityVehicle。
  assert.match(app, /<SettingsScreen[\s\S]{0,120}?vehicle=\{vehicle\}/, 'SettingsScreen 未保留真实 vehicle 供信息行展示');
  // 传给 SettingsScreen 的新 prop（能力判定用）；其它组件/后台服务不接这个覆盖。
  assert.match(app, /capabilityVehicle=\{capabilityVehicle \?\? vehicle\}/, 'App 未把 capabilityVehicle 传给 SettingsScreen');
  // 覆盖值经存储键读写；关闭时删键。
  assert.match(app, /storageGet\(StorageKey\.debugVehicleTypeOverride\)/);
  assert.match(app, /storageSet\(StorageKey\.debugVehicleTypeOverride, code\)/);
  assert.match(app, /storageRemove\(StorageKey\.debugVehicleTypeOverride\)/);
  // 存储键定义沿用既有 debug 命名。
  const keys = read(KEYS);
  assert.match(keys, /debugVehicleTypeOverride: 'debug\.vehicleTypeCode'/, 'storage-keys.ts 缺模拟车型键');
});

test('Settings 模拟车型行在 debugSeams 守卫内，选项来自 DEBUG_TYPE_CODES 且无车型码字面量', () => {
  const settings = read(SETTINGS);
  // 从唯一真源 import 常量（不自己维护一份车型码）。
  assert.match(settings, /from '@xpeng\/protocol\/src\/vehicle-capability'/);
  assert.match(settings, /DEBUG_TYPE_CODES/);
  // 选项由 DEBUG_TYPE_CODES.map 驱动，而不是硬编码 5 个代号数组。
  assert.match(settings, /DEBUG_TYPE_CODES\.map\(\(code\)/, '选项未由 DEBUG_TYPE_CODES 驱动');
  assert.match(settings, /onDebugVehicleTypeChange\(code\)/);
  // 行只在 debugSeams 三元守卫为真时渲染。
  const guardIdx = settings.indexOf('{debugSeams ? (');
  assert.ok(guardIdx > 0, '找不到 debugSeams 渲染守卫');
  const rowIdx = settings.indexOf('模拟车型（仅调试');
  assert.ok(rowIdx > guardIdx, '模拟车型行未落在 debugSeams 守卫内');
  // 不出现车型码字面量（与 settings-tristate 同口径）。
  assert.ok(
    !/(['"])(?:DF|DG|DB|DC|DE|DM|EF|EA|FA|HA|FE)(['"])/.test(settings),
    'Settings.tsx 出现车型码字面量，选项应来自 DEBUG_TYPE_CODES',
  );
  // 三态能力判定改用 capabilityVehicle 的车型代号（真实车辆信息仍用 vehicle）。
  assert.match(settings, /const typeCode = capabilityVehicle\.vehicleTypeCode;/, '能力判定未走 capabilityVehicle');
});

test('vehicle-capability.ts 仍是纯数据/纯函数：无 debug / AsyncStorage / storageGet', () => {
  const cap = read(CAPABILITY);
  assert.ok(!/AsyncStorage/.test(cap), 'vehicle-capability.ts 混入了 AsyncStorage');
  assert.ok(!/storageGet/.test(cap), 'vehicle-capability.ts 混入了 storageGet');
  // 小写 debug 标识（存储/调试逻辑）；全大写常量 DEBUG_TYPE_CODES 不算。
  assert.ok(!/\bdebug\b/.test(cap), 'vehicle-capability.ts 混入了 debug 逻辑');
});
