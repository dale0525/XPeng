/**
 * 离线演示的脱敏 fixture（仅 `__DEV__` 下由 `demo-bootstrap` 条件 require）。
 *
 * 用途：在模拟器上实拍真实 App 页面（供 README 截图），全程不连真车、不依赖 MQTT。
 *
 * **脱敏红线**：这里出现的每个值都是人为构造的明显虚构值，不含任何真实手机号/车牌/
 * VIN/位置/WiFi SSID/BLE MAC/里程。车牌统一 `粤B·D0xxx` 系列、VIN 统一
 * `L1N***********xxx`（17 位，中间全 `*`）、昵称「演示用户」、坐标 `0.000000`。
 *
 * 这个文件整体只在 `if (__DEV__)` 分支里被 `require`，release 打包时 `__DEV__`
 * 被内联为 false，死分支被摇掉，fixture 字符串不会进入 release bundle。
 */
import type { Session } from '@xpeng/protocol/src/session';
import type { UserProfile, Vehicle, VehicleStatus } from '@xpeng/protocol/src/vehicles';

/**
 * 演示会话：字段齐全但令牌全为明显的假值（非 JWT 的纯文本字面量）。演示路径下 App
 * 不会用这份会话发任何真实网络请求（车辆/资料/状态全走注入），因此签名与密钥池都
 * 不会被触发。过期时间给到远期，避免任何冷启动判定把它当失效会话处理。
 */
const FAR_FUTURE = Date.now() + 365 * 24 * 60 * 60 * 1000;

export const DEMO_SESSION: Session = {
  accessToken: 'demo-access-token-fake-not-a-jwt',
  refreshToken: 'demo-refresh-token-fake-not-a-jwt',
  uid: 900000000,
  issuedAt: Date.now(),
  expiresAt: FAR_FUTURE,
  refreshExpiresAt: FAR_FUTURE,
};

/** 演示账号资料：虚拟昵称，无真实手机号（掩码值明显是虚构的）。 */
export const DEMO_PROFILE: UserProfile = {
  uid: 900000000,
  nickName: '演示用户',
  mobile: '138****0000',
  headImg: null,
  // 1 = 车主本人（真机口径），让远程启动等「仅车主」入口在截图里可见。
  type: 1,
};

/** 车型能力表：只影响各控件是否出现，这里按「全功能演示」给齐。 */
const DEMO_FUNCTIONS: Record<string, boolean> = {
  remoteStart: true,
  sentinel: true,
  trunk: true,
  sunroof: true,
  seatHeat: true,
  seatVentilation: true,
  tailgate: true,
  charge: true,
  batteryPreheat: true,
};

function vehicle(input: {
  vinSuffix: string;
  plateNo: string;
  code: string;
  name: string;
  colorCode: string;
  colorName: string;
  mileage: number;
}): Vehicle {
  return {
    // 17 位虚构 VIN：前缀 L1N + 中间全 * + 三位序号。
    vin: `L1N***********${input.vinSuffix}`,
    plateNo: input.plateNo,
    vehicleTypeCode: input.code,
    vehicleTypeName: input.name,
    totalMileage: input.mileage,
    relationType: 1,
    vehicleAppearance: {
      vehicleColorCode: input.colorCode,
      vehicleColorName: input.colorName,
      pictureLeft: null,
      topViewUrl: null,
      diagramVersion: 1,
    },
    ownerInfo: {
      uid: 900000000,
      nickName: '演示用户',
      mobile: '138****0000',
      headImg: null,
    },
    permissions: {
      remoteControl: { isPermanent: true, expireTime: null },
    },
    equipment: { camera360: true },
    function: DEMO_FUNCTIONS,
  };
}

/**
 * 多车 fixture：4 辆不同 `vehicleTypeCode`，覆盖代表车型 P5 / G6 / G9 / X9，
 * 用于演示「多车型切换」。车牌与 VIN 全部为虚构值。
 */
export const DEMO_VEHICLES: Vehicle[] = [
  vehicle({
    vinSuffix: '001',
    plateNo: '粤B·D0001',
    code: 'DF',
    name: 'P5',
    colorCode: 'DEMO-WHITE',
    colorName: '演示白',
    mileage: 12300,
  }),
  vehicle({
    vinSuffix: '002',
    plateNo: '粤B·D0002',
    code: 'F30',
    name: 'G6',
    colorCode: 'DEMO-GREY',
    colorName: '演示灰',
    mileage: 8600,
  }),
  vehicle({
    vinSuffix: '003',
    plateNo: '粤B·D0003',
    code: 'E38',
    name: 'G9',
    colorCode: 'DEMO-BLACK',
    colorName: '演示黑',
    mileage: 20900,
  }),
  vehicle({
    vinSuffix: '004',
    plateNo: '粤B·D0004',
    code: 'H93',
    name: 'X9',
    colorCode: 'DEMO-BLUE',
    colorName: '演示蓝',
    mileage: 15300,
  }),
];

/**
 * 完整车辆状态：字段与 `VehicleStatus` 一一对应，读数取示范值
 * （SOC 68% / 续航 412km / 胎压 2.4bar / 整百里程 12300km）。
 * 定位坐标用明显虚构的 `0.000000, 0.000000`。
 */
/** 上次充电完成时间：昨天 21:15（动态计算，格式化后展示「昨天时间」）。 */
const DEMO_LAST_CHARGE_AT = (() => {
  const d = new Date();
  d.setDate(d.getDate() - 1);
  d.setHours(21, 15, 0, 0);
  return d.getTime();
})();

export const DEMO_STATUS: VehicleStatus = {
  instant: {
    door: {
      temp_lock_st: 0,
      driver_door_lock_st: 1,
      driver_door_ajar_st: 0,
      passenger_door_ajar_st: 0,
      rear_left_door_ajar_st: 0,
      rear_right_door_ajar_st: 0,
      trunk_ajar_st: 0,
    },
    window: {
      front_left_window_position: 0,
      front_right_window_position: 0,
      rear_left_window_position: 0,
      rear_right_window_position: 0,
      sky_sun_shade_position: 0,
    },
    hvac: {
      hvac_on: 0,
      hvac_temp: 22,
      hvac_inner_temp: 24,
      hvac_wind_speed: 0,
      hvac_auto: 0,
      hvac_defrost: 0,
      hvac_quick_warm_mode: 0,
      hvac_quick_cool_mode: 0,
      hvac_high_temp_mode: 0,
    },
    charge: {
      battery_soc: 68,
      charging_state: 0,
      charge_gun_status: 0,
      charge_gun_lock_status: 0,
      slow_charge_port_status: 0,
      fast_charge_port_status: 0,
      max_range_charge: 90,
      reserve_charge_start_time: '',
      time_to_complete_charge: 0,
      time_to_complete_charge_min: 0,
      battery_keep_warm_status: 0,
      repeat_type: 0,
      charge_connector_status: 0,
    },
    odometer: {
      total_mileage: 12300,
      avalible_driving_distance: 412,
      range_type: 1,
    },
    tpms: {
      tpms_pressure_fl: 240,
      tpms_pressure_fr: 240,
      tpms_pressure_rl: 240,
      tpms_pressure_rr: 240,
      tpms_pressure_fl_warn: 0,
      tpms_pressure_fr_warn: 0,
      tpms_pressure_rl_warn: 0,
      tpms_pressure_rr_warn: 0,
    },
    seat: {
      driver_seat_state: 0,
      driver_seat_heat: 0,
      passenger_seat_heat: 0,
      left_rear_seat_heat: 0,
      right_rear_seat_heat: 0,
      driver_seat_ventilation: 0,
      passenger_seat_ventilation: 0,
      left_rear_seat_ventilation: 0,
      right_rear_seat_ventilation: 0,
    },
    solarRoof: {
      solarWorkStatus: 0,
      solarFaultStatus: 0,
      solarVentilateStatus: 0,
      solarVentilateToday: 0,
      solarVentilateLengthToday: 0,
    },
    trunkPower: { powerSwitch: 0, timeToPowerOffInMin: 0 },
    ext: {
      sentinel_mode_sensitivity: 0,
      soldier_camera_status: 0,
      sentinel_mode_video_enable: 0,
      repairMode: 0,
    },
    power: {
      remote_start_status: 0,
      car_igon_state: 0,
      car_power_state: 0,
    },
    drive: { shift_state: 4 },
    chargeStatistics: {
      usageElectricity: 38.6,
      chargeTime: 46 * 60000,
      completeTime: DEMO_LAST_CHARGE_AT,
      addedRange: 265,
    },
    equipment: { avm_exist: 1 },
  },
  interval: {
    charge: { electricity: 0, charge_rate: 0, voltage: 0 },
    drive: {
      coordType: 0,
      latitude: 0,
      longitude: 0,
      angle: 0,
      speed: '0',
      coordValid: 1,
    },
  },
  digital_vehicle: null,
};

/**
 * 桌面组件快照（三档组件共用一份，键名与原生 `WidgetSnapshot.kt` 逐字一致）。
 * 写入 `StorageKey.widgetSnapshot`（`widget.snapshot`，SharedPreferences `xpeng`）。
 */
export const DEMO_WIDGET_SNAPSHOT: Record<string, unknown> = {
  soc: 68,
  rangeKm: 412,
  updatedAt: Date.now(),
  isCharging: false,
  chargeRemainMin: null,
  lockState: 1,
  fiveDoorClosed: 1,
  acOn: 0,
  innerTemp: 24,
  targetTemp: 22,
  vehicleTypeCode: DEMO_VEHICLES[0]?.vehicleTypeCode ?? null,
  online: true,
  bleConnected: false,
  pendingAction: null,
  feedbackAction: null,
  feedbackTone: null,
  feedbackText: null,
  feedbackUpdatedAt: 0,
};
