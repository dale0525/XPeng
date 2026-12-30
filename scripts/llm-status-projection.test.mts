/**
 * 纯白名单车况投影单测（Issue #35）。
 *
 * 覆盖：全敏感样本注入零泄露；老款 MONA M03 `DM` / 二代 / 三代能力目录裁剪；
 * `locationAvailable` 标记；字符串字段二次防御。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  buildVehicleCapabilities,
  projectLlmVehicleSnapshot,
} from '../packages/protocol/src/llm-status-projection.ts';

const VIN = 'LDC61A2A1NG123456';
const PLATE = '粤B12345';
const MOBILE = '13812345678';
const UID = '1234567890';
const NICK = '车主小明';
const LIVE_URL = 'rtmp://live.xiaopeng.com/live/abcdef?token=deadbeef';
const LAT = '22.543096';
const LON = '114.057865';
const DEVICE_ID = 'deviceId-abcdef012345';
const AUTH_KEY = 'authKey-material-001122334455';
const SK = 'sk-ABCDEFGHIJKLMNOPQRST';
const WIFI_SSID = 'HomeNet-Secret-5G';
const PLACE_NAME = '车主家-详细地址';

function makeStatus(): Record<string, unknown> {
  return {
    instant: {
      door: {
        driver_door_lock_st: 1,
        driver_door_ajar_st: 0,
        passenger_door_ajar_st: 0,
        rear_left_door_ajar_st: 0,
        rear_right_door_ajar_st: 0,
        trunk_ajar_st: 0,
        temp_lock_st: 0,
      },
      window: {
        front_left_window_position: 100,
        front_right_window_position: 100,
        rear_left_window_position: 100,
        rear_right_window_position: 100,
        sky_sun_shade_position: 0,
      },
      hvac: {
        hvac_on: 1,
        hvac_temp: 24,
        hvac_inner_temp: 26,
        hvac_wind_speed: 3,
        hvac_auto: 1,
        hvac_defrost: 0,
        hvac_quick_warm_mode: 0,
        hvac_quick_cool_mode: 0,
        hvac_high_temp_mode: 1,
        steering_wheel_heat: 2,
        hvac_mirror_heat_mode: 1,
      },
      charge: {
        battery_soc: 78,
        charging_state: 1,
        charge_gun_status: 2,
        charge_gun_lock_status: 1,
        slow_charge_port_status: 2,
        fast_charge_port_status: 0,
        charge_connector_status: 1,
        max_range_charge: 90,
        reserve_charge_start_time: '22:00',
        repeat_type: 1,
        battery_keep_warm_status: 0,
        time_to_complete_charge_min: 42,
      },
      odometer: { total_mileage: 12345, avalible_driving_distance: 320, range_type: 1 },
      tpms: {
        tpms_pressure_fl: 240,
        tpms_pressure_fr: 241,
        tpms_pressure_rl: 238,
        tpms_pressure_rr: 239,
        tpms_pressure_fl_warn: 0,
        tpms_pressure_fr_warn: 0,
        tpms_pressure_rl_warn: 0,
        tpms_pressure_rr_warn: 0,
      },
      seat: {
        driver_seat_state: 1,
        driver_seat_heat: 1,
        passenger_seat_heat: 0,
        left_rear_seat_heat: 0,
        right_rear_seat_heat: 0,
        driver_seat_ventilation: 0,
        passenger_seat_ventilation: 0,
        left_rear_seat_ventilation: 0,
        right_rear_seat_ventilation: 0,
      },
      ext: { sentinel_mode_sensitivity: 2, soldier_camera_status: 1, sentinel_mode_video_enable: 1, repairMode: 1 },
      power: { remote_start_status: 0, car_igon_state: 2, car_power_state: 1 },
      drive: { shift_state: 4 },
      solarRoof: {
        solarWorkStatus: 1,
        solarFaultStatus: 0,
        solarVentilateStatus: 1,
        solarVentilateToday: 3,
        solarVentilateLengthToday: 45,
      },
      trunkPower: { powerSwitch: 0, timeToPowerOffInMin: 30 },
      chargeStatistics: {
        usageElectricity: 49.2,
        chargeTime: 20789000,
        completeTime: 1793216936000,
        addedRange: 328,
      },
      equipment: { avm_exist: 1 },
    },
    interval: {
      charge: { electricity: 12.3, charge_rate: 7.1, voltage: 380 },
      drive: { latitude: Number(LAT), longitude: Number(LON), angle: 90, speed: '12.500000', coordValid: 1, coordType: 0 },
    },
    // 以下均为注入的敏感样本，投影绝不能带出。
    digital_vehicle: {
      parking: { vehicle_ready: 1, cur_uid: Number(UID) },
      sentinel: { cur_uid: Number(UID), abnormal_vibration: 1, abnormal_vibration_st: 1734850892972 },
      ota: JSON.stringify({ status: 99, timestamp: 1793283403350 }),
      camera_live_url: LIVE_URL,
      deviceId: DEVICE_ID,
      authKey: AUTH_KEY,
      ownerInfo: { nickName: NICK, mobile: MOBILE, uid: Number(UID) },
    },
    wifiSsid: WIFI_SSID,
    placeName: PLACE_NAME,
    plateNo: PLATE,
    mobile: MOBILE,
    uid: Number(UID),
  };
}

test('全敏感样本注入后 JSON.stringify(snapshot) 不出现任何敏感原文', () => {
  const snapshot = projectLlmVehicleSnapshot({
    status: makeStatus() as never,
    vehicle: {
      vin: VIN,
      vehicleTypeCode: 'DF',
      vehicleTypeName: `${VIN} ${PLATE} ${MOBILE} ${SK}`,
    },
    // 汽车定位：只允许转成 locationAvailable 布尔，坐标本身绝不进入输出。
    location: { lat: Number(LAT), lon: Number(LON) },
    vin: VIN,
  });

  const json = JSON.stringify(snapshot);
  const forbidden = [VIN, PLATE, 'B12345', MOBILE, UID, NICK, LIVE_URL, LAT, LON, DEVICE_ID, AUTH_KEY, SK, 'rtmp://', WIFI_SSID, PLACE_NAME];
  for (const raw of forbidden) {
    assert.ok(!json.includes(raw), `快照泄露敏感原文：${raw}\n${json}`);
  }
  // 正常车况字段被正确投影。
  assert.equal(snapshot.battery.soc, 78);
  assert.equal(snapshot.battery.rangeKm, 320);
  assert.equal(snapshot.battery.charging, true);
  assert.equal(snapshot.doors.locked, true);
  assert.equal(snapshot.hvac.on, true);
  assert.equal(snapshot.hvac.temp, 24);
  assert.equal(snapshot.seats.driverHeat, 1);
  assert.equal(snapshot.sentinel.enabled, true);
  // 新增白名单字段：挡位/车速/电源/落座/充放电/里程/空调/临停/哨兵/OTA/太阳能/后备箱供电/环视/刷新时间。
  assert.equal(snapshot.shiftState, 4);
  assert.equal(snapshot.speedRaw, 12.5);
  assert.equal(snapshot.speedUnitVerified, false);
  assert.equal(snapshot.carPowerState, 1);
  assert.equal(snapshot.carIgonState, 2);
  assert.equal(snapshot.vehicleReady, true);
  assert.equal(snapshot.driverSeatOccupied, true);
  assert.equal(snapshot.battery.chargeGunLockStatus, 1);
  assert.equal(snapshot.battery.slowChargePortStatus, 2);
  assert.equal(snapshot.battery.fastChargePortStatus, 0);
  assert.equal(snapshot.battery.chargeConnectorStatus, 1);
  assert.equal(snapshot.battery.maxRangeCharge, 90);
  assert.equal(snapshot.battery.reserveChargeStartTime, '22:00');
  assert.equal(snapshot.battery.repeatType, 1);
  assert.equal(snapshot.battery.batteryKeepWarmStatus, 0);
  assert.equal(snapshot.battery.electricity, 12.3);
  assert.equal(snapshot.battery.chargeRate, 7.1);
  assert.equal(snapshot.battery.voltage, 380);
  assert.equal(snapshot.totalMileage, 12345);
  assert.equal(snapshot.rangeType, 1);
  assert.equal(snapshot.chargeStatistics.usageElectricity, 49.2);
  assert.equal(snapshot.chargeStatistics.addedRange, 328);
  assert.equal(snapshot.hvac.auto, true);
  assert.equal(snapshot.hvac.highTempMode, true);
  assert.equal(snapshot.doors.tempLock, false);
  assert.equal(snapshot.steeringWheelHeat, 2);
  assert.equal(snapshot.mirrorHeat, 1);
  assert.equal(snapshot.sentinel.videoEnabled, true);
  assert.equal(snapshot.sentinel.abnormalVibration, true);
  assert.equal(snapshot.sentinel.abnormalVibrationAt, 1734850892972);
  assert.equal(snapshot.sentinel.recorderStatus, null);
  assert.equal(snapshot.repairMode, 1);
  assert.equal(snapshot.otaStatus, 99);
  assert.equal(snapshot.solarRoof.workStatus, 1);
  assert.equal(snapshot.solarRoof.ventilateLengthToday, 45);
  assert.equal(snapshot.trunkPower.powerSwitch, 0);
  assert.equal(snapshot.trunkPower.timeToPowerOffInMin, 30);
  assert.equal(snapshot.avmExist, true);
  // VIN 只留尾 4 位。
  assert.equal(snapshot.vinTail, VIN.slice(-4));
  assert.ok(!snapshot.vinTail.includes(VIN));
});

test('能力目录随车型裁剪：DM 老款 / 二代 DF / 三代 DS', () => {
  const dm = buildVehicleCapabilities('DM');
  assert.ok(!dm.includes('ble.key'));
  assert.ok(!dm.includes('ble.control'));
  assert.ok(!dm.includes('summon.straight'));
  assert.ok(!dm.includes('ble.v3'));

  const df = buildVehicleCapabilities('DF');
  assert.ok(df.includes('ble.key'));
  assert.ok(df.includes('ble.control'));
  assert.ok(df.includes('proximity.autoUnlock'));
  assert.ok(df.includes('summon.straight'));

  const ds = buildVehicleCapabilities('DS');
  assert.ok(ds.includes('ble.v3'));
  assert.ok(!ds.includes('ble.v3.control'), 'DS 三代不支持车控');
  assert.ok(!ds.includes('summon.straight'));

  // carTypeCode 归一（D55 → DF）。
  assert.deepEqual(buildVehicleCapabilities('D55'), buildVehicleCapabilities('DF'));
});

test('locationAvailable 标记：有坐标 true、无坐标 false，坐标不进入输出', () => {
  const withLoc = projectLlmVehicleSnapshot({ typeCode: 'DF', location: { lat: Number(LAT), lon: Number(LON) } });
  assert.equal(withLoc.locationAvailable, true);
  assert.ok(!JSON.stringify(withLoc).includes(LAT));

  const noLoc = projectLlmVehicleSnapshot({ typeCode: 'DF' });
  assert.equal(noLoc.locationAvailable, false);

  const explicitFalse = projectLlmVehicleSnapshot({ typeCode: 'DF', location: { lat: 1, lon: 2 }, locationAvailable: false });
  assert.equal(explicitFalse.locationAvailable, false);
});

test('字符串字段二次防御：modelName / typeCode 里的敏感形状被擦除', () => {
  const snapshot = projectLlmVehicleSnapshot({
    modelName: `${VIN} ${PLATE} ${MOBILE} ${SK}`,
    typeCode: VIN,
  });
  const json = JSON.stringify(snapshot);
  for (const raw of [VIN, PLATE, 'B12345', MOBILE, SK]) {
    assert.ok(!json.includes(raw), `字符串字段未二次脱敏：${raw}`);
  }
  // 未识别车型不应泄露任何车况，只有安全默认目录。
  assert.ok(snapshot.capabilities.includes('status.read'));
});

test('三态布尔：0→false、1→true、-1/缺失/非法→null（绝不误报）', () => {
  const snapshot = projectLlmVehicleSnapshot({
    typeCode: 'DF',
    status: {
      instant: {
        door: {
          // locked: -1 → 未知
          driver_door_lock_st: -1,
          // driver ajar 缺失 → null；passenger 0 → false；rear_left 1 → true；rear_right 2（非法）→ null
          passenger_door_ajar_st: 0,
          rear_left_door_ajar_st: 1,
          rear_right_door_ajar_st: 2,
          // trunk 缺失 → null
        },
        tpms: {
          tpms_pressure_fl_warn: 0,
          tpms_pressure_fr_warn: 1,
          tpms_pressure_rl_warn: -1,
          // rr 缺失
        },
        hvac: { hvac_on: -1 },
        // power.remote_start_status 缺失
      },
    } as never,
  });

  assert.equal(snapshot.doors.locked, null, '-1 锁定态 → null');
  assert.equal(snapshot.doors.driverAjar, null, '缺失 → null');
  assert.equal(snapshot.doors.passengerAjar, false, '0 → false');
  assert.equal(snapshot.doors.rearLeftAjar, true, '1 → true');
  assert.equal(snapshot.doors.rearRightAjar, null, '非 0/1 → null');
  assert.equal(snapshot.trunk.ajar, null, '缺失 → null');

  assert.equal(snapshot.tyres.flWarn, false, '0 → false');
  assert.equal(snapshot.tyres.frWarn, true, '1 → true');
  assert.equal(snapshot.tyres.rlWarn, null, '-1 → null');
  assert.equal(snapshot.tyres.rrWarn, null, '缺失 → null');

  assert.equal(snapshot.hvac.on, null, 'hvac -1 → null');
  assert.equal(snapshot.remoteStart, null, 'remote_start 缺失 → null');
});

test('充电语义：time_to_complete_charge_min>0→true、0→false、缺失/-1→null；charging_state 仅原料', () => {
  const charging = projectLlmVehicleSnapshot({
    typeCode: 'DF',
    status: { instant: { charge: { time_to_complete_charge_min: 45, charging_state: 0 } } } as never,
  });
  assert.equal(charging.battery.charging, true, '剩余分钟 45>0 → 充电中（即便 charging_state=0）');
  assert.equal(charging.battery.rawChargingState, 0, 'charging_state 仅作原始值保留');

  const notCharging = projectLlmVehicleSnapshot({
    typeCode: 'DF',
    status: { instant: { charge: { time_to_complete_charge_min: 0, charging_state: 1 } } } as never,
  });
  assert.equal(notCharging.battery.charging, false, '剩余 0 分钟 → false');
  assert.equal(notCharging.battery.rawChargingState, 1);

  const negative = projectLlmVehicleSnapshot({
    typeCode: 'DF',
    status: { instant: { charge: { time_to_complete_charge_min: -1, charging_state: 1 } } } as never,
  });
  assert.equal(negative.battery.charging, null, '-1 → null');

  const missing = projectLlmVehicleSnapshot({ typeCode: 'DF' });
  assert.equal(missing.battery.charging, null, '缺失 → null');
  assert.equal(missing.battery.rawChargingState, null);
});

test('新增字段三态安全：缺失返回 null（绝不伪造 0/false），车速单位恒未实证', () => {
  const snapshot = projectLlmVehicleSnapshot({ typeCode: 'DF' });
  assert.equal(snapshot.statusReceivedAt, null);
  assert.equal(snapshot.remoteStartRemainingSec, null);
  assert.equal(snapshot.shiftState, null);
  assert.equal(snapshot.speedRaw, null);
  assert.equal(snapshot.speedUnitVerified, false);
  assert.equal(snapshot.carPowerState, null);
  assert.equal(snapshot.carIgonState, null);
  assert.equal(snapshot.vehicleReady, null);
  assert.equal(snapshot.driverSeatOccupied, null);
  assert.equal(snapshot.battery.chargeGunLockStatus, null);
  assert.equal(snapshot.battery.slowChargePortStatus, null);
  assert.equal(snapshot.battery.fastChargePortStatus, null);
  assert.equal(snapshot.battery.chargeConnectorStatus, null);
  assert.equal(snapshot.battery.maxRangeCharge, null);
  assert.equal(snapshot.battery.reserveChargeStartTime, null);
  assert.equal(snapshot.battery.repeatType, null);
  assert.equal(snapshot.battery.batteryKeepWarmStatus, null);
  assert.equal(snapshot.battery.electricity, null);
  assert.equal(snapshot.battery.chargeRate, null);
  assert.equal(snapshot.battery.voltage, null);
  assert.equal(snapshot.doors.tempLock, null);
  assert.equal(snapshot.hvac.auto, null);
  assert.equal(snapshot.hvac.highTempMode, null);
  assert.equal(snapshot.sentinel.videoEnabled, null);
  assert.equal(snapshot.sentinel.abnormalVibration, null);
  assert.equal(snapshot.sentinel.abnormalVibrationAt, null);
  assert.equal(snapshot.sentinel.recorderStatus, null);
  assert.equal(snapshot.steeringWheelHeat, null);
  assert.equal(snapshot.mirrorHeat, null);
  assert.equal(snapshot.totalMileage, null);
  assert.equal(snapshot.rangeType, null);
  assert.equal(snapshot.chargeStatistics.usageElectricity, null);
  assert.equal(snapshot.chargeStatistics.chargeTime, null);
  assert.equal(snapshot.chargeStatistics.completeTime, null);
  assert.equal(snapshot.chargeStatistics.addedRange, null);
  assert.equal(snapshot.repairMode, null);
  assert.equal(snapshot.otaStatus, null);
  assert.equal(snapshot.solarRoof.workStatus, null);
  assert.equal(snapshot.solarRoof.faultStatus, null);
  assert.equal(snapshot.solarRoof.ventilateStatus, null);
  assert.equal(snapshot.solarRoof.ventilateToday, null);
  assert.equal(snapshot.solarRoof.ventilateLengthToday, null);
  assert.equal(snapshot.trunkPower.powerSwitch, null);
  assert.equal(snapshot.trunkPower.timeToPowerOffInMin, null);
  assert.equal(snapshot.avmExist, null);
});

test('存量协议缺口修复：加热按真实字段读取（旧空键忽略），哨兵录像状态不误复用', () => {
  const real = projectLlmVehicleSnapshot({
    typeCode: 'DF',
    status: {
      instant: {
        hvac: { steering_wheel_heat: 3, hvac_mirror_heat_mode: 2 },
        ext: { soldier_camera_status: 1, sentinel_mode_video_enable: 0 },
      },
    } as never,
  });
  assert.equal(real.steeringWheelHeat, 3);
  assert.equal(real.mirrorHeat, 2);
  assert.equal(real.sentinel.enabled, true);
  assert.equal(real.sentinel.recorderStatus, null, '不得再复用 soldier_camera_status');
  assert.equal(real.sentinel.videoEnabled, false);

  const legacyKeys = projectLlmVehicleSnapshot({
    typeCode: 'DF',
    status: {
      instant: {
        hvac: { steering_heat: 5, mirror_heat: 4 },
        ext: { soldier_camera_status: 0 },
      },
    } as never,
  });
  assert.equal(legacyKeys.steeringWheelHeat, null, '旧空键 steering_heat 不再读取');
  assert.equal(legacyKeys.mirrorHeat, null, '旧空键 mirror_heat 不再读取');
  assert.equal(legacyKeys.sentinel.recorderStatus, null);
});

test('车速字符串解析、OTA JSON 解析与可选调用方入参边界', () => {
  const statusWith = (speed: unknown, ota?: unknown) =>
    ({
      interval: { drive: { speed } },
      digital_vehicle: ota === undefined ? undefined : { ota },
    }) as never;
  assert.equal(projectLlmVehicleSnapshot({ status: statusWith('0.000000') }).speedRaw, 0);
  assert.equal(projectLlmVehicleSnapshot({ status: statusWith(' 88.5 ') }).speedRaw, 88.5);
  for (const bad of ['', '   ', 'abc', null, undefined, Number.NaN]) {
    assert.equal(
      projectLlmVehicleSnapshot({ status: statusWith(bad) }).speedRaw,
      null,
      `speed=${String(bad)} 应为 null`,
    );
  }
  assert.equal(projectLlmVehicleSnapshot({ status: statusWith('0', '{"status":42}') }).otaStatus, 42);
  assert.equal(projectLlmVehicleSnapshot({ status: statusWith('0', '{}') }).otaStatus, null);
  assert.equal(projectLlmVehicleSnapshot({ status: statusWith('0', 'not-json') }).otaStatus, null);
  assert.equal(projectLlmVehicleSnapshot({ status: statusWith('0', '{"status":"x"}') }).otaStatus, null);

  const withInputs = projectLlmVehicleSnapshot({
    typeCode: 'DF',
    statusReceivedAt: 1_700_000_000_123,
    remoteStartRemainingSec: 75,
  });
  assert.equal(withInputs.statusReceivedAt, 1_700_000_000_123);
  assert.equal(withInputs.remoteStartRemainingSec, 75);
  const invalidInputs = projectLlmVehicleSnapshot({
    typeCode: 'DF',
    statusReceivedAt: Number.NaN,
    remoteStartRemainingSec: null,
  });
  assert.equal(invalidInputs.statusReceivedAt, null);
  assert.equal(invalidInputs.remoteStartRemainingSec, null);
});

test('零敏感泄露：投影不含精确坐标 / SSID / 地点名 / VIN / 车牌 / Token', () => {
  const snapshot = projectLlmVehicleSnapshot({
    status: makeStatus() as never,
    vehicle: { vin: VIN, vehicleTypeCode: 'DF', vehicleTypeName: 'P5' },
    vin: VIN,
    location: { lat: Number(LAT), lon: Number(LON) },
    typeCode: 'DF',
  });
  const json = JSON.stringify(snapshot);
  for (const raw of [LAT, LON, WIFI_SSID, PLACE_NAME, VIN, PLATE, MOBILE, AUTH_KEY, SK]) {
    assert.ok(!json.includes(raw), `快照泄露敏感原文：${raw}\n${json}`);
  }
  assert.ok(!/wifiSsid|placeName/.test(json));
});

test('Issue #48 复审：预约充电时间按实证格式白名单校验，自由文本一律 null', () => {
  const withReserve = (value: unknown) =>
    projectLlmVehicleSnapshot({
      typeCode: 'DF',
      status: { instant: { charge: { reserve_charge_start_time: value } } } as never,
    }).battery.reserveChargeStartTime;
  assert.equal(withReserve('SecretHome 114.057865,22.543096'), null);
  assert.equal(withReserve('22:00 四季花城'), null);
  for (const invalid of [
    '25:61',
    '25:99',
    '24:00',
    '22:60',
    '22:00:60',
    '999999',
    '01234567890123456789',
    '2026-13-01 10:00',
    '2026-12-32 10:00',
    '2026-12-07 24:00',
    '2026-12-07 10:60',
    '2026-12-07 10:00:60',
  ]) {
    assert.equal(withReserve(invalid), null, `非法时间应拒绝：${invalid}`);
  }
  assert.equal(withReserve(''), null);
  assert.equal(withReserve('   '), null);
  assert.equal(withReserve(2200), null);
  for (const valid of [
    '22:00',
    '07:30:45',
    '2026-12-07 10:22',
    '2026-12-07 10:22:33',
    '2026-12-07T10:22:33Z',
    '2026-12-07T10:22:33+08:00',
  ]) {
    assert.equal(withReserve(valid), valid, `合法格式应保留：${valid}`);
  }
});

test('Issue #48 复审：speedRaw 仅接受合法非负十进制数值，拒绝十六进制/非有限/负数', () => {
  const withSpeed = (speed: unknown) =>
    projectLlmVehicleSnapshot({
      typeCode: 'DF',
      status: { interval: { drive: { speed } } } as never,
    }).speedRaw;
  for (const bad of [
    '0x10',
    '0X10',
    'NaN',
    'Infinity',
    '-Infinity',
    '',
    '   ',
    '-1',
    '-0.5',
    '+12.5',
    '1e3',
    '12.5abc',
    '12.',
    null,
    undefined,
    Number.NaN,
    Number.POSITIVE_INFINITY,
    -1,
  ]) {
    assert.equal(withSpeed(bad), null, `speed=${String(bad)} 应为 null`);
  }
  assert.equal(withSpeed('0.000000'), 0);
  assert.equal(withSpeed(' 88.5 '), 88.5);
  assert.equal(withSpeed('12'), 12);
  assert.equal(withSpeed(12.5), 12.5);
  assert.equal(withSpeed(0), 0);
});
