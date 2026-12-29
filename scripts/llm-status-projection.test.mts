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
        hvac_high_temp_mode: 0,
      },
      charge: {
        battery_soc: 78,
        charging_state: 1,
        charge_gun_status: 2,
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
        driver_seat_heat: 1,
        passenger_seat_heat: 0,
        left_rear_seat_heat: 0,
        right_rear_seat_heat: 0,
        driver_seat_ventilation: 0,
        passenger_seat_ventilation: 0,
        left_rear_seat_ventilation: 0,
        right_rear_seat_ventilation: 0,
      },
      ext: { sentinel_mode_sensitivity: 2, soldier_camera_status: 1, sentinel_mode_video_enable: 1, repairMode: 0 },
      power: { remote_start_status: 0, car_igon_state: 1, car_power_state: 1 },
    },
    interval: {
      charge: { electricity: 12.3, charge_rate: 7.1, voltage: 380 },
      drive: { latitude: Number(LAT), longitude: Number(LON), angle: 90, speed: '0', coordValid: 1, coordType: 0 },
    },
    // 以下均为注入的敏感样本，投影绝不能带出。
    digital_vehicle: {
      camera_live_url: LIVE_URL,
      deviceId: DEVICE_ID,
      authKey: AUTH_KEY,
      ownerInfo: { nickName: NICK, mobile: MOBILE, uid: Number(UID) },
    },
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
  const forbidden = [VIN, PLATE, 'B12345', MOBILE, UID, NICK, LIVE_URL, LAT, LON, DEVICE_ID, AUTH_KEY, SK, 'rtmp://'];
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
