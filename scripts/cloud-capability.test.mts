/**
 * 云端专属车控能力表（`cloud-capability.ts`）的行为契约。
 *
 * 期望值逐车型从官方随包 `*VehicleAbilityConfig.json`（25 车型）独立抄录为字面量，
 * 不复用实现里的转录表，避免「测试跟着实现一起错」。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  CLOUD_CAPABILITIES,
  CLOUD_CAPABILITY_OVERRIDES,
  SEAT_ZONE_CMD_TYPE,
  seatZoneCmdType,
  resolveCloudCapabilities,
  cloudCapabilityLogLine,
  type CloudCapability,
  type CloudCapabilityOverride,
} from '../packages/protocol/src/cloud-capability.ts';

const ALL_CODES = [
  'DB', 'DC', 'DE', 'DF', 'DG', 'DM', 'DP', 'DS',
  'EA', 'ED', 'EE', 'EF', 'EH',
  'FA', 'FC', 'FE', 'FF', 'FH', 'FJ', 'FK',
  'GA', 'GB',
  'HA', 'HE', 'HR',
] as const;

// 从官方 JSON 抄录的「true 集合」（未列出的车型一律 false）。
const TRUE_SETS: Record<keyof CloudCapability, readonly string[]> = {
  frontSeatHeat: ['EA', 'EE', 'EH', 'FA', 'FC', 'FF', 'FK', 'HA', 'HE', 'HR'],
  frontSeatWind: ['EA', 'EE', 'EH', 'FC', 'FF', 'FK', 'HA', 'HE', 'HR'],
  backSeatHeat: ['FC', 'HA', 'HE', 'HR'],
  backSeatWind: ['FC', 'HA', 'HE', 'HR'],
  frontDeforest: ['DM', 'DP', 'DS', 'EA', 'EE', 'EF', 'EH', 'FA', 'FC', 'FE', 'FF', 'FH', 'FJ', 'FK', 'GA', 'GB', 'HA', 'HE', 'HR'],
  rearDeforest: ['DP', 'DS', 'EA', 'EE', 'EF', 'EH', 'FA', 'FC', 'FE', 'FF', 'FH', 'FJ', 'FK', 'GA', 'GB', 'HA', 'HE', 'HR'],
  mqttTrunk: ['DG', 'DM', 'DP', 'DS', 'EA', 'EE', 'EF', 'EH', 'FA', 'FC', 'FE', 'FF', 'FH', 'FJ', 'FK', 'GA', 'GB', 'HA', 'HE', 'HR'],
  quickCool: ['DB', 'DC', 'DE', 'DF', 'DG', 'DP', 'DS', 'EA', 'ED', 'EE', 'EF', 'EH', 'FA', 'FC', 'FE', 'FF', 'FH', 'FJ', 'FK', 'GA', 'GB', 'HA', 'HE', 'HR'],
  quickWarm: ['DB', 'DC', 'DE', 'DF', 'DG', 'DP', 'DS', 'EA', 'ED', 'EE', 'EF', 'EH', 'FA', 'FC', 'FE', 'FF', 'FH', 'FJ', 'FK', 'GA', 'GB', 'HA', 'HE', 'HR'],
  highTemp: ['DB', 'DC', 'DE', 'DF', 'DG', 'DP', 'DS', 'EA', 'ED', 'EE', 'EF', 'EH', 'FA', 'FC', 'FE', 'FF', 'FH', 'FJ', 'FK', 'GA', 'GB', 'HA', 'HE', 'HR'],
};

test('CLOUD_CAPABILITIES 收录官方 25 款车型，不含 default/Android 配置', () => {
  assert.deepEqual(Object.keys(CLOUD_CAPABILITIES).sort(), [...ALL_CODES].sort());
  assert.equal(Object.keys(CLOUD_CAPABILITIES).length, 25);
  assert.ok(!('default' in CLOUD_CAPABILITIES));
});

test('25 款车型逐字段与官方 JSON 转录一致', () => {
  for (const code of ALL_CODES) {
    const cap = CLOUD_CAPABILITIES[code];
    assert.ok(cap, `${code} 应在表内`);
    for (const field of Object.keys(TRUE_SETS) as (keyof CloudCapability)[]) {
      const expected = TRUE_SETS[field].includes(code);
      assert.equal(cap[field], expected, `${code}.${field}`);
    }
  }
});

test('P5(DF)：除霜/云端尾门/方向盘/后视镜全隐藏；极速三模式开放；座椅按硬件位 2A 开放', () => {
  const caps = resolveCloudCapabilities({
    vehicleTypeCode: 'DF',
    function: {
      DRIVER_SEAT_HEAT_HARDWARE: true,
      DRIVER_SEAT_WIND_HARDWARE: true,
      PASSENGER_SEAT_HEAT_HARDWARE: true,
      PASSENGER_SEAT_WIND_HARDWARE: false,
    },
  });
  assert.equal(caps.frontDeforest, false);
  assert.equal(caps.rearDeforest, false);
  assert.equal(caps.mqttTrunk, false);
  assert.equal(caps.steeringHeat, false);
  assert.equal(caps.mirrorHeat, false);
  assert.equal(caps.quickCool, true);
  assert.equal(caps.quickWarm, true);
  assert.equal(caps.highTemp, true);
  assert.equal(caps.driverSeatHeat, true);
  assert.equal(caps.driverSeatWind, true);
  assert.equal(caps.passengerSeatHeat, true);
  assert.equal(caps.passengerSeatWind, false);
  assert.equal(caps.frontSeatHeat, true);
  assert.equal(caps.frontSeatWind, true);
  assert.equal(caps.backSeatHeat, false);
  assert.equal(caps.backSeatWind, false);
  assert.equal(caps.source.frontSeatHeat, 'function');
  assert.equal(caps.source.frontSeatWind, 'function');
  assert.equal(caps.source.steeringHeat, 'default');
  assert.equal(caps.source.mirrorHeat, 'default');
  assert.equal(caps.source.mqttTrunk, 'table');
  assert.deepEqual(caps.seatZoneCmdType, { driver: 1, passenger: 0, leftRear: 3, rightRear: 4 });
});

test('DM：随包表三项全隐；override 只开极速降温/升温，高温抑菌保持隐藏', () => {
  const caps = resolveCloudCapabilities({ vehicleTypeCode: 'DM' });
  assert.equal(caps.quickCool, true);
  assert.equal(caps.quickWarm, true);
  assert.equal(caps.source.quickCool, 'override');
  assert.equal(caps.source.quickWarm, 'override');
  assert.equal(caps.highTemp, false);
  assert.equal(caps.source.highTemp, 'table');
  assert.equal(caps.frontDeforest, true);
  assert.equal(caps.rearDeforest, false);
  assert.equal(caps.mqttTrunk, true);
  // 纠偏只发生在 OVERRIDES：官方 JSON 转录基线（`CLOUD_CAPABILITIES.DM`）一个字段都不改。
  assert.equal(CLOUD_CAPABILITIES.DM.quickCool, false);
  assert.equal(CLOUD_CAPABILITIES.DM.quickWarm, false);
  assert.equal(CLOUD_CAPABILITIES.DM.highTemp, false);
});

test('FC/FJ：副驾座区 cmd_type 覆盖为 2，其余座区沿用默认', () => {
  for (const code of ['FC', 'FJ']) {
    assert.equal(seatZoneCmdType(code).passenger, 2, `${code}.passenger`);
    assert.equal(seatZoneCmdType(code).driver, 1);
    assert.equal(seatZoneCmdType(code).leftRear, 3);
    assert.equal(seatZoneCmdType(code).rightRear, 4);
    const caps = resolveCloudCapabilities({ vehicleTypeCode: code });
    assert.equal(caps.seatZoneCmdType.passenger, 2, `${code} resolved passenger`);
  }
  assert.equal(SEAT_ZONE_CMD_TYPE.default.passenger, 0);
  // default 键不是车型。
  assert.ok(!('default' in CLOUD_CAPABILITIES));
  assert.deepEqual(seatZoneCmdType('ZZ'), { driver: 1, passenger: 0, leftRear: 3, rightRear: 4 });
});

test('随包表：后排座椅只对 FC/HA/HE/HR 开放，且 function 位不能打开后排', () => {
  for (const code of ALL_CODES) {
    const caps = resolveCloudCapabilities({
      vehicleTypeCode: code,
      function: { BACK_SEAT_HEAT: true, REAR_SEAT_HEAT: true, BACK_SEAT_WIND: true, REAR_SEAT_WIND: true },
    });
    const expected = ['FC', 'HA', 'HE', 'HR'].includes(code);
    assert.equal(caps.backSeatHeat, expected, `${code}.backSeatHeat`);
    assert.equal(caps.backSeatWind, expected, `${code}.backSeatWind`);
  }
});

test('前排座椅 2A：功能位 true 或硬件位 true 或随包表 true 任一成立即开放', () => {
  // 随包表为 false 的 DG：仅硬件位可打开主驾加热。
  const hw = resolveCloudCapabilities({ vehicleTypeCode: 'DG', function: { DRIVER_SEAT_HEAT_HARDWARE: true } });
  assert.equal(hw.driverSeatHeat, true);
  assert.equal(hw.passengerSeatHeat, false);
  assert.equal(hw.source.frontSeatHeat, 'function');

  // 随包表为 true 的 EA：即使 function 显式 false，2A 规则仍开放。
  const tableWins = resolveCloudCapabilities({
    vehicleTypeCode: 'EA',
    function: { DRIVER_SEAT_HEAT: false, PASSENGER_SEAT_HEAT: false, DRIVER_SEAT_WIND: false },
  });
  assert.equal(tableWins.driverSeatHeat, true);
  assert.equal(tableWins.passengerSeatHeat, true);
  assert.equal(tableWins.driverSeatWind, true);
  assert.equal(tableWins.passengerSeatWind, true);

  // 功能位显式 true 可打开表里没有的座区。
  const fnOn = resolveCloudCapabilities({
    vehicleTypeCode: 'DB',
    function: { PASSENGER_SEAT_WIND: true },
  });
  assert.equal(fnOn.passengerSeatWind, true);
  assert.equal(fnOn.driverSeatWind, false);
  assert.equal(fnOn.frontSeatWind, true);
});

test('除霜与极速三模式：Override > 随包表，不看 function', () => {
  const caps = resolveCloudCapabilities({
    vehicleTypeCode: 'DF',
    function: { FRONT_DEFOREST: true, REAR_DEFOREST: true, QUICK_COOL: true },
  });
  assert.equal(caps.frontDeforest, false);
  assert.equal(caps.rearDeforest, false);
  assert.equal(caps.source.frontDeforest, 'table');
});

test('方向盘加热与后视镜加热：只看 function 位，缺键为 false', () => {
  const on = resolveCloudCapabilities({
    vehicleTypeCode: 'EA',
    function: { WHEEL_HEAT_DM: true, FRONT_MIRROR_HEAT: true },
  });
  assert.equal(on.steeringHeat, true);
  assert.equal(on.mirrorHeat, true);
  assert.equal(on.source.steeringHeat, 'function');
  assert.equal(on.source.mirrorHeat, 'function');

  const wheel = resolveCloudCapabilities({ vehicleTypeCode: 'EA', function: { WHEEL_HEAT: true } });
  assert.equal(wheel.steeringHeat, true);
  assert.equal(wheel.mirrorHeat, false);
  assert.equal(wheel.source.mirrorHeat, 'default');

  const off = resolveCloudCapabilities({
    vehicleTypeCode: 'EA',
    function: { WHEEL_HEAT: false, WHEEL_HEAT_DM: false, FRONT_MIRROR_HEAT: false },
  });
  assert.equal(off.steeringHeat, false);
  assert.equal(off.mirrorHeat, false);
  assert.equal(off.source.steeringHeat, 'function');
  assert.equal(off.source.mirrorHeat, 'function');
});

test('后视镜加热：服务端真实键 REAR_MIRROR_HEAT 生效，向后兼容 FRONT_MIRROR_HEAT', () => {
  // G6(FA) 抽样：服务端真实键是 REAR_MIRROR_HEAT。
  const rear = resolveCloudCapabilities({ vehicleTypeCode: 'FA', function: { REAR_MIRROR_HEAT: true } });
  assert.equal(rear.mirrorHeat, true);
  assert.equal(rear.source.mirrorHeat, 'function');

  // 向后兼容旧键 FRONT_MIRROR_HEAT。
  const front = resolveCloudCapabilities({ vehicleTypeCode: 'EA', function: { FRONT_MIRROR_HEAT: true } });
  assert.equal(front.mirrorHeat, true);
  assert.equal(front.source.mirrorHeat, 'function');

  // 两键均缺：维持 false / default 回落。
  const none = resolveCloudCapabilities({ vehicleTypeCode: 'FA', function: {} });
  assert.equal(none.mirrorHeat, false);
  assert.equal(none.source.mirrorHeat, 'default');

  // 任一为 true 即 true（即使另一键显式 false）。
  const mixed = resolveCloudCapabilities({
    vehicleTypeCode: 'FA',
    function: { REAR_MIRROR_HEAT: false, FRONT_MIRROR_HEAT: true },
  });
  assert.equal(mixed.mirrorHeat, true);
  assert.equal(mixed.source.mirrorHeat, 'function');
});

test('未知车型：全部按 false 保守隐藏，source=default', () => {
  const caps = resolveCloudCapabilities({ vehicleTypeCode: 'ZZ' });
  assert.equal(caps.frontSeatHeat, false);
  assert.equal(caps.backSeatHeat, false);
  assert.equal(caps.frontDeforest, false);
  assert.equal(caps.mqttTrunk, false);
  assert.equal(caps.quickCool, false);
  assert.equal(caps.source.frontDeforest, 'default');
  assert.equal(caps.source.mqttTrunk, 'default');
});

test('P5(DF) 的 mqttTrunk 恒 false：即使 Override 也不能打开', () => {
  const overrides = CLOUD_CAPABILITY_OVERRIDES as Record<string, CloudCapabilityOverride>;
  overrides.DF = { mqttTrunk: true };
  try {
    const caps = resolveCloudCapabilities({ vehicleTypeCode: 'DF' });
    assert.equal(caps.mqttTrunk, false);
  } finally {
    delete overrides.DF;
  }
});

test('Override 优先级最高：覆盖随包表与 function', () => {
  const overrides = CLOUD_CAPABILITY_OVERRIDES as Record<string, CloudCapabilityOverride>;
  overrides.DG = {
    frontSeatHeat: true,
    frontDeforest: true,
    rearDeforest: true,
    mqttTrunk: false,
    quickCool: false,
  };
  try {
    const caps = resolveCloudCapabilities({
      vehicleTypeCode: 'DG',
      function: { DRIVER_SEAT_HEAT: false, DRIVER_SEAT_HEAT_HARDWARE: false },
    });
    assert.equal(caps.frontSeatHeat, true);
    assert.equal(caps.driverSeatHeat, true);
    assert.equal(caps.passengerSeatHeat, true);
    assert.equal(caps.frontDeforest, true);
    assert.equal(caps.rearDeforest, true);
    assert.equal(caps.mqttTrunk, false);
    assert.equal(caps.quickCool, false);
    assert.equal(caps.source.frontSeatHeat, 'override');
    assert.equal(caps.source.frontDeforest, 'override');
    assert.equal(caps.source.rearDeforest, 'override');
    assert.equal(caps.source.mqttTrunk, 'override');
    assert.equal(caps.source.quickCool, 'override');
  } finally {
    delete overrides.DG;
  }
});

test('Override 可显式纠偏 steeringHeat/mirrorHeat，且对 mqttTrunk 生效（DF 仍恒 false）', () => {
  const overrides = CLOUD_CAPABILITY_OVERRIDES as Record<string, CloudCapabilityOverride>;
  // 类型层：直接写 steeringHeat/mirrorHeat 必须可编译（不再依赖内部强转）。
  const typed: CloudCapabilityOverride = { steeringHeat: true, mirrorHeat: true, mqttTrunk: false };
  overrides.DG = typed;
  overrides.DF = { steeringHeat: true, mirrorHeat: true, mqttTrunk: true };
  try {
    const dg = resolveCloudCapabilities({
      vehicleTypeCode: 'DG',
      function: { WHEEL_HEAT: false, FRONT_MIRROR_HEAT: false },
    });
    assert.equal(dg.steeringHeat, true);
    assert.equal(dg.mirrorHeat, true);
    assert.equal(dg.source.steeringHeat, 'override');
    assert.equal(dg.source.mirrorHeat, 'override');
    assert.equal(dg.mqttTrunk, false);
    assert.equal(dg.source.mqttTrunk, 'override');

    // DF 的 mqttTrunk 恒 false，override 只能开 steeringHeat/mirrorHeat。
    const df = resolveCloudCapabilities({ vehicleTypeCode: 'DF' });
    assert.equal(df.steeringHeat, true);
    assert.equal(df.mirrorHeat, true);
    assert.equal(df.mqttTrunk, false);
  } finally {
    delete overrides.DG;
    delete overrides.DF;
  }
});

test('Override 只纠偏 DM 的极速降温/升温，其余 24 款无 override', () => {
  // 只钉这一条精确值（不整表 deepEqual）：将来任何合法纠偏的增删都要在这里单独确认。
  assert.deepEqual(CLOUD_CAPABILITY_OVERRIDES.DM, { quickCool: true, quickWarm: true });
  for (const code of ALL_CODES) {
    if (code === 'DM') continue;
    assert.equal(CLOUD_CAPABILITY_OVERRIDES[code], undefined, `${code} 不应预置 override`);
  }
});

test('cloudCapabilityLogLine：单行纯文本，含关键读数且无敏感值', () => {
  const caps = resolveCloudCapabilities({
    vehicleTypeCode: 'DF',
    function: {
      DRIVER_SEAT_HEAT_HARDWARE: true,
      DRIVER_SEAT_WIND_HARDWARE: true,
      PASSENGER_SEAT_HEAT_HARDWARE: true,
      PASSENGER_SEAT_WIND_HARDWARE: false,
    },
  });
  const line = cloudCapabilityLogLine('DF', caps);
  assert.ok(!line.includes('\n'), '日志必须是单行');
  assert.match(line, /^cloudcap type=DF src=\S+ /);
  for (const token of [
    'seatHeat=1',
    'seatWind=1',
    'backHeat=0',
    'backWind=0',
    'defrostF=0',
    'defrostR=0',
    'trunk=0',
    'quick=1/1/1',
    'steer=0',
    'mirror=0',
    'zone=1/0/3/4',
  ]) {
    assert.ok(line.includes(token), `日志缺少 ${token}: ${line}`);
  }
  // 不出现任何 VIN/令牌形态的长串。
  assert.ok(!/[A-Za-z0-9]{17,}/.test(line), '日志不应包含长串敏感值');
});
