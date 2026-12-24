/**
 * 无真车 Debug Seam 预设（Spec §3）——纯函数单测。
 *
 * 只校验预设数据形态与「能演示能力差异」的关键位，并把 function 预设喂给
 * `resolveCloudCapabilities` 反证其确实产生不同能力（防止预设与判定脱节）。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEBUG_VEHICLE_PRESETS, debugFunctionPreset, debugSimFor } from '../apps/mobile/src/core/debug-seams.ts';
import { resolveCloudCapabilities } from '../packages/protocol/src/cloud-capability.ts';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const APP = join(ROOT, 'apps/mobile/App.tsx');
const SEAMS = join(ROOT, 'apps/mobile/src/core/debug-seams.ts');

test('暴露 11 款预设车型代号（顺序固定；含 Issue #22 新增 EF/HA/ED）', () => {
  assert.deepEqual(
    [...DEBUG_VEHICLE_PRESETS],
    ['DF', 'FA', 'EA', 'FC', 'FJ', 'HE', 'DM', 'GB', 'EF', 'HA', 'ED'],
  );
});

test('预设注释与 Spec §3 对齐：8 个代号 = 7 款车型（P7+ 占 FC/FJ 两个代号）', () => {
  const source = readFileSync(SEAMS, 'utf8');
  for (const needle of ['P5=DF', 'G6=FA', 'G9=EA', 'P7+=FC·FJ', 'X9=HE', 'M03 老款=DM', 'G9L=GB', 'P7i=EF', '老款 X9=HA', '老款 P7=ED']) {
    assert.ok(source.includes(needle), `debug-seams.ts 注释缺 ${needle}`);
  }
  assert.ok(source.includes('7 款预设车型'), '注释未说明与 Spec 7 款车型的对应关系');
});

test('debugFunctionPreset 只返回布尔值', () => {
  for (const code of DEBUG_VEHICLE_PRESETS) {
    const preset = debugFunctionPreset(code);
    for (const [key, value] of Object.entries(preset)) {
      assert.equal(typeof value, 'boolean', `${code}.${key} 必须是布尔`);
    }
  }
});

test('P5(DF)：主驾加热/通风 + 副驾加热硬件位为真，方向盘/后视镜为假', () => {
  const preset = debugFunctionPreset('DF');
  assert.equal(preset.DRIVER_SEAT_HEAT_HARDWARE, true);
  assert.equal(preset.DRIVER_SEAT_WIND_HARDWARE, true);
  assert.equal(preset.PASSENGER_SEAT_HEAT_HARDWARE, true);
  assert.equal(preset.WHEEL_HEAT, false);
  assert.equal(preset.FRONT_MIRROR_HEAT, false);

  const caps = resolveCloudCapabilities({ vehicleTypeCode: 'DF', function: preset });
  assert.equal(caps.driverSeatHeat, true);
  assert.equal(caps.driverSeatWind, true);
  assert.equal(caps.passengerSeatHeat, true);
  assert.equal(caps.steeringHeat, false);
  assert.equal(caps.mirrorHeat, false);
  assert.equal(caps.mqttTrunk, false);
});

test('FC / FJ：全座椅硬件位 + 方向盘 + 后视镜全开', () => {
  for (const code of ['FC', 'FJ']) {
    const preset = debugFunctionPreset(code);
    for (const key of [
      'DRIVER_SEAT_HEAT_HARDWARE',
      'DRIVER_SEAT_WIND_HARDWARE',
      'PASSENGER_SEAT_HEAT_HARDWARE',
      'PASSENGER_SEAT_WIND_HARDWARE',
      'WHEEL_HEAT',
      'FRONT_MIRROR_HEAT',
    ]) {
      assert.equal(preset[key], true, `${code}.${key}`);
    }
    const caps = resolveCloudCapabilities({ vehicleTypeCode: code, function: preset });
    assert.equal(caps.steeringHeat, true);
    assert.equal(caps.mirrorHeat, true);
  }
  // 后排只认随包表：FC 全排开放，FJ 后排关闭。
  assert.equal(resolveCloudCapabilities({ vehicleTypeCode: 'FC', function: debugFunctionPreset('FC') }).backSeatHeat, true);
  assert.equal(resolveCloudCapabilities({ vehicleTypeCode: 'FJ', function: debugFunctionPreset('FJ') }).backSeatHeat, false);
});

test('HE：全部功能位为真', () => {
  const preset = debugFunctionPreset('HE');
  assert.ok(Object.keys(preset).length > 0);
  assert.ok(Object.values(preset).every((value) => value === true), 'HE 应全 true');
});

test('DM：预设极速三模式位为假，override 仍开极速降温/升温（高温抑菌隐藏）', () => {
  const preset = debugFunctionPreset('DM');
  assert.equal(preset.OPEN_QUICK_COLD, false);
  assert.equal(preset.OPEN_QUICK_WARM, false);
  assert.equal(preset.OPEN_HIGH_TEMP, false);
  // 极速降温/升温由 `CLOUD_CAPABILITY_OVERRIDES.DM` 纠偏为 true（不看 function 位）；
  // 高温抑菌仍跟随包表 false。
  const caps = resolveCloudCapabilities({ vehicleTypeCode: 'DM', function: preset });
  assert.equal(caps.quickCool, true);
  assert.equal(caps.quickWarm, true);
  assert.equal(caps.source.quickCool, 'override');
  assert.equal(caps.source.quickWarm, 'override');
  assert.equal(caps.highTemp, false);
});

test('debugSimFor：默认 null，已知指令返回约定形态', () => {
  assert.equal(debugSimFor('door.lock'), null);
  assert.equal(debugSimFor('unknown.cmd'), null);
  const trunk = debugSimFor('trunk.open');
  assert.ok(trunk);
  assert.equal(trunk.receipt, 'ok');
  assert.equal(trunk.readbackValue, 1);
  const reject = debugSimFor('hvac.highTemp');
  assert.ok(reject);
  assert.equal(reject.receipt, 'reject');
  assert.equal(typeof reject.code, 'number');
  const noChange = debugSimFor('seat.passenger.heat');
  assert.ok(noChange);
  assert.equal(noChange.noChange, true);
});

test('F10 取证预设：light.flash 正式进 DEBUG_SIMS（code=1 + 多行中文拒因）', () => {
  const flash = debugSimFor('light.flash');
  assert.ok(flash, 'light.flash 模拟预设未进 DEBUG_SIMS');
  assert.equal(flash.receipt, 'reject');
  assert.equal(flash.code, 1);
  assert.equal(typeof flash.msg, 'string');
  assert.ok((flash.msg ?? '').length >= 30, '拒因文案太短，无法验证 3 行完整展示');
  assert.match(flash.msg ?? '', /[\u4e00-\u9fff]/);
});

test('P1-3 App 接线：debugFunctionPreset 注入 capabilityVehicle，caps/trunkSupported 统一走它', () => {
  const app = readFileSync(APP, 'utf8');
  // 预设函数真的被 App 引用（不再是零调用点的死函数）。
  assert.match(app, /import \{ DEBUG_VEHICLE_PRESETS, debugFunctionPreset \} from '\.\/src\/core\/debug-seams';/);
  assert.match(app, /const debugFunction = typeOverride \? debugFunctionPreset\(typeOverride\) : null;/);
  // P1-1（R6）：capabilityVehicle 在唯一入口用 toKeyTypeCode 把车型代号归一一次，
  // 并在覆盖生效时注入 debugFunctionPreset 的 function 预设。
  assert.match(
    app,
    /const capabilityVehicle = vehicle[\s\S]{0,60}?vehicleTypeCode: toKeyTypeCode\(typeOverride \?\? vehicle\.vehicleTypeCode\)[\s\S]{0,160}?function: debugFunction[\s\S]{0,80}?: vehicle;/,
    'capabilityVehicle 未在唯一入口用 toKeyTypeCode 归一并注入 debugFunction 预设',
  );
  // 归一函数从 vehicle-capability 真源导入，不是本地临时实现。
  assert.match(
    app,
    /import \{[^}]*toKeyTypeCode[^}]*\} from '@xpeng\/protocol\/src\/vehicle-capability';/,
    'App 未从 vehicle-capability 导入 toKeyTypeCode',
  );
  // 原值保留用于展示：SettingsScreen 仍收到真实 vehicle（信息行读 vehicle.vehicleTypeCode）。
  assert.match(app, /<SettingsScreen[\s\S]{0,120}?vehicle=\{vehicle\}/, 'SettingsScreen 未保留真实 vehicle 供信息行展示');
  // caps / trunkSupported 的派生统一走 capabilityVehicle（不再用真实 vehicle.function）。
  assert.match(
    app,
    /const caps = resolveCloudCapabilities\(\{\s*vehicleTypeCode: capabilityVehicle\?\.vehicleTypeCode \?\? '',\s*function: capabilityVehicle\?\.function,\s*\}\);/,
    'caps 未走 capabilityVehicle 派生',
  );
  assert.match(
    app,
    /bleTrunkSupported\(capabilityVehicle\?\.vehicleTypeCode \?\? ''\) \|\| caps\.mqttTrunk;/,
    'trunkSupported 未走 capabilityVehicle 派生',
  );
  // 真实下发仍用真实 vehicle（command-runner 只收真实 vehicle）。
  assert.match(app, /<ControlScreen[\s\S]{0,120}?vehicle=\{vehicle\}/);
  // 四个面板都收到 App 解析出的 caps（含 Debug function 预设），保证切换预设时四处能力判定一致。
  assert.match(app, /<ControlScreen[\s\S]{0,200}?caps=\{caps\}/, 'ControlScreen 未收到 App 的 caps');
  assert.match(app, /<BodySecuritySheet[\s\S]{0,200}?caps=\{caps\}/, 'BodySecuritySheet 未收到 App 的 caps');
  assert.match(app, /<ClimateControlSheet[\s\S]{0,220}?caps=\{caps\}/, 'ClimateControlSheet 未收到 App 的 caps');
  assert.match(app, /<StatusScreen[\s\S]{0,200}?caps=\{caps\}/, 'StatusScreen 未收到 App 的 caps');
  // 同时保留既有的 capabilityTypeCodeOverride 透传。
  assert.match(app, /<ControlScreen[\s\S]{0,200}?capabilityTypeCodeOverride=\{typeOverride\}/);
  assert.match(app, /<BodySecuritySheet[\s\S]{0,200}?capabilityTypeCodeOverride=\{typeOverride\}/);
  assert.match(app, /<ClimateControlSheet[\s\S]{0,220}?capabilityTypeCodeOverride=\{typeOverride\}/);
  assert.match(app, /<StatusScreen[\s\S]{0,200}?capabilityTypeCodeOverride=\{typeOverride\}/);
});

test('P1-6 / P3-4 App 改用 diag 包装，并补 cloudcap 行（每 vin 一次）', () => {
  const app = readFileSync(APP, 'utf8');
  assert.match(app, /diagVehicleFunctions\(\{/);
  assert.match(app, /diagStatusSchema\(\{ vin: schemaVin, status: s \}\)/);
  assert.match(app, /diagRemoteCapabilities\(/);
  // 不再有直接 diagLog(xxxLogLine(redactor, ...)) 的三类快照调用。
  assert.ok(!/diagLog\(\s*(vehicleFunctionsLogLine|statusSchemaLogLine|remoteCapabilitiesLogLine)\(/.test(app));
  // cloudcap 车型能力概况：切车/能力派生时按 vin 写一条（与界面同一份 caps）。
  assert.match(app, /cloudCapabilityLogLine, resolveCloudCapabilities/);
  assert.match(app, /diagLog\(cloudCapabilityLogLine\(/);
  assert.match(app, /const cloudCapLoggedVins = useRef<Set<string>>\(new Set\(\)\)/);
  assert.match(app, /if \(cloudCapLoggedVins\.current\.has\(vehicle\.vin\)\) return;/);
  assert.match(app, /cloudCapLoggedVins\.current\.add\(vehicle\.vin\)/);
});

test('体检快照接线：vehiclefunctions 由车辆 REST 信息触发，不再依赖 MQTT 状态推送', () => {
  const app = readFileSync(APP, 'utf8');
  const statusStart = app.indexOf('const unsubStatus = carLink.subscribeStatus(');
  assert.ok(statusStart > 0, '找不到 subscribeStatus 接线');
  const statusEnd = app.indexOf('\n    });', statusStart);
  assert.ok(statusEnd > statusStart, '找不到 subscribeStatus 回调结尾');
  const statusBlock = app.slice(statusStart, statusEnd);
  // vehiclefunctions 的数据源是 REST `vehicle.function`，挂在状态回调里等于「没有首条 instant
  // 推送就永远不写」；statusschema 仍属 MQTT 状态，触发点保持原样。
  assert.ok(
    !statusBlock.includes('diagVehicleFunctions'),
    'vehiclefunctions 不得再挂在 MQTT 状态回调里',
  );
  assert.match(statusBlock, /diagStatusSchema\(\{ vin: schemaVin, status: s \}\)/, 'statusschema 仍由状态推送触发');
  const functionsAt = app.indexOf('diagVehicleFunctions({');
  assert.ok(functionsAt > statusEnd, 'vehiclefunctions 应写在独立的车辆 effect 里');
  assert.match(app, /\}, \[vehicle, snapshotEpoch\]\);/, 'vehiclefunctions effect 缺 vehicle 依赖');
  // 桶被清空/换盐重造时复位四个「每 vin 一次」的去重标记（否则 [cloud] 四行再也写不回来）。
  // 先切出监听块再逐句 includes：只钉「块内包含这几句复位」，换序/换行距不误红。
  const listenerAt = app.indexOf('setHealthSnapshotResetListener(() => {');
  assert.ok(listenerAt > 0, '缺少桶重造复位监听');
  const listenerBlock = app.slice(listenerAt, app.indexOf('\n    });', listenerAt));
  for (const call of [
    'functionsLoggedVins.current.clear();',
    'statusSchemaSigRef.current = {};',
    'remoteCapLoggedVins.current.clear();',
    'cloudCapLoggedVins.current.clear();',
    'clearRemoteCapabilitiesCache();',
  ]) {
    assert.ok(listenerBlock.includes(call), `桶重造复位块缺少 ${call}`);
  }
  assert.match(app, /return \(\) => setHealthSnapshotResetListener\(null\);/, '复位监听未在卸载时摘除');
});

test('P3-7 / P3-9 / P3-10 / P2-4 App 壳修正', () => {
  const app = readFileSync(APP, 'utf8');
  // P3-7：错字修复，注释不再写「DEBUG_TYPE_CODES 里的 5 个合法代号」。
  assert.ok(!app.includes('动态渲渲'), 'App.tsx 仍有错字「动态渲渲」');
  assert.match(app, /动态渲染/);
  assert.ok(!app.includes('DEBUG_TYPE_CODES 里的 5 个合法代号'), '注释仍停在 5 个合法代号');
  assert.match(app, /DEBUG_TYPE_CODES ∪ DEBUG_VEHICLE_PRESETS/);
  // P3-9：未登录/无 vehicle 时只消费标记，不置可见。
  assert.match(app, /if \(!vehicleRef\.current\) return;\s*setWidgetTrunkConfirmVisible\(true\);/);
  // P3-10：覆盖派生表达式只留一份（widget effect 与渲染共用 typeOverride）。
  assert.equal((app.match(/__DEV__ && debugSeams/g) ?? []).length, 1, 'App.tsx 仍有重复的覆盖派生表达式');
  assert.match(app, /const widgetIds = effectiveWidgetQuickCommands\(quickCommands, caps, trunkSupported\);/);
  // saveQuickCommands 合并写入配置键 + 组件四项池，只重画一次。
  assert.match(app, /lastWidgetPoolRef\.current = serialized;/);
  assert.match(app, /storageSet\(StorageKey\.quickCommands, JSON\.stringify\(ids\)\)/);
  assert.match(app, /storageSet\(StorageKey\.widgetQuickCommands, serialized\)/);
  // P2-4：StatusScreen 收到 capabilityTypeCodeOverride。
  assert.match(app, /<StatusScreen[\s\S]{0,120}?capabilityTypeCodeOverride=\{typeOverride\}/);
});

test('体检快照实时刷新：statusSchemaSignature 把充电口 4 个枚举的原始值纳入签名', () => {
  const app = readFileSync(APP, 'utf8');
  const setStart = app.indexOf('const STATUS_SCHEMA_SIGNATURE_VALUE_PATHS = new Set([');
  assert.ok(setStart > 0, '缺少充电口值签名白名单 STATUS_SCHEMA_SIGNATURE_VALUE_PATHS');
  const setEnd = app.indexOf(']);', setStart);
  assert.ok(setEnd > setStart, '白名单 Set 未闭合');
  const setBlock = app.slice(setStart, setEnd);
  for (const path of [
    'instant.charge.fast_charge_port_status',
    'instant.charge.slow_charge_port_status',
    'instant.charge.charge_gun_status',
    'instant.charge.charge_connector_status',
  ]) {
    assert.ok(setBlock.includes(path), `签名白名单缺 ${path}`);
  }
  // 签名叶子只有这 4 个路径把原始数值（v:${value}）计入，其余仍按类型——值变化才重写、不刷屏。
  assert.ok(
    app.includes("STATUS_SCHEMA_SIGNATURE_VALUE_PATHS.has(path) && typeof value === 'number'"),
    '签名未按充电口值分叉',
  );
  assert.ok(app.includes('`v:${value}`'), '签名未把充电口原始值纳入');
});
