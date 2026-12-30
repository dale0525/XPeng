/**
 * 喂给大模型的纯白名单车况投影（Issue #35）。
 *
 * 这是「大模型能看到的唯一车况入口」——所有字段显式列举，输出里**不存在**任何可反查的
 * 敏感原文：完整 VIN（仅留尾 4 位）、车牌、手机号、UID、Token、设备 ID、Cookie、
 * 精确经纬度、`camera_live_url`、蓝牙密钥、昵称/头像。字符串字段额外过一遍
 * `diagnostic-log` 的脱敏器做二次防御。
 *
 * 能力目录随车型（老款 MONA M03 `DM` / 二代 / 三代等）经 `vehicle-capability.ts` 裁剪。
 */
import { createRedactor } from './diagnostic-log.ts';
import {
  bleKeyConfigOf,
  bleTier,
  isLegacyMonaUnsupported,
  proximityAutoUnlockSupported,
  straightSummonSupported,
  toKeyTypeCode,
  v3ControlSupported,
} from './vehicle-capability.ts';
import type { LlmVehicleSnapshot } from './ai-contracts.ts';
import type { VehicleStatus } from './vehicles.ts';

/** 投影专用脱敏器：固定盐只为输出稳定（不含任何秘密）；二次防御字符串字段。 */
const projectionRedactor = createRedactor('llm-status-projection-v1');

function clean(value: string): string {
  return projectionRedactor.text(value);
}

/** 深路径取值；任一层缺失返回 undefined。 */
function at(source: unknown, path: readonly string[]): unknown {
  let cursor: unknown = source;
  for (const key of path) {
    if (cursor === null || typeof cursor !== 'object') return undefined;
    cursor = (cursor as Record<string, unknown>)[key];
  }
  return cursor;
}

/** 深路径取数值；缺失/非有限数返回 null。 */
function num(source: unknown, path: readonly string[]): number | null {
  const value = at(source, path);
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

/** 深路径取字符串；缺失/非字符串/空串返回 null，非空串再过脱敏器。 */
function str(source: unknown, path: readonly string[]): string | null {
  const value = at(source, path);
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed ? clean(trimmed) : null;
}

/** 有限数值入参归一：非有限数/缺失一律 null（严格三态，不伪造 0）。 */
function numInput(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

/**
 * 车速解析：`interval.drive.speed` 真实类型为 string（实车样例 `'0.000000'`）。
 * 只接受合法**非负十进制**数值字符串（不带正负号/十六进制/科学计数/NaN/Infinity）；
 * 负数无实证依据且物理车速非负，一并拒绝返回 null。数值型入参也按同一非负有限规则收敛。
 */
function parseSpeed(raw: unknown): number | null {
  if (typeof raw === 'number') {
    return Number.isFinite(raw) && raw >= 0 ? raw : null;
  }
  if (typeof raw !== 'string') return null;
  const text = raw.trim();
  if (!text) return null;
  if (!/^(?:\d+(?:\.\d+)?|\.\d+)$/.test(text)) return null;
  const parsed = Number(text);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : null;
}

/**
 * 预约充电开始时间白名单（实车样例 `'22:00'`）：
 * - `HH:mm` / `HH:mm:ss`（严格分量范围：时 00-23、分/秒 00-59）；
 * - `YYYY-MM-DD HH:mm(:ss)?` 或 ISO 日期时间（月 01-12、日 01-31、时 00-23、
 *   分/秒 00-59，可选小数秒与 Z/偏移）。
 * 不接受任意纯数字时间戳兜底；自由文本或任何夹带位置/名称的字符串一律 null，禁止透传泄露。
 */
const RESERVE_CHARGE_TIME_PATTERNS: readonly RegExp[] = [
  /^(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d)?$/,
  /^\d{4}-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01])[ T](?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d{1,9})?)?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)?$/,
];

function validReserveChargeStartTime(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const text = raw.trim();
  if (!text) return null;
  return RESERVE_CHARGE_TIME_PATTERNS.some((pattern) => pattern.test(text)) ? clean(text) : null;
}

/** OTA 状态解析：`digital_vehicle.ota` 是 JSON 字符串（或对象），只取数值 status；枚举含义未实证。 */
function parseOtaStatus(digitalVehicle: unknown): number | null {
  const raw = at(digitalVehicle, ['ota']);
  let value: unknown = raw;
  if (typeof raw === 'string') {
    const text = raw.trim();
    if (!text) return null;
    try {
      value = JSON.parse(text);
    } catch {
      return null;
    }
  }
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    const status = (value as Record<string, unknown>).status;
    return typeof status === 'number' && Number.isFinite(status) ? status : null;
  }
  return null;
}

/**
 * 深路径取三态布尔：严格区分 `0 → false`、`1 → true`、其它值（`-1` / 未同步 / `null` /
 * `undefined` / 非 0|1）→ `null`（未知/未同步）。**严禁**把 `-1` 或缺失值误报为 true/false。
 */
function tri(source: unknown, path: readonly string[]): boolean | null {
  const value = num(source, path);
  if (value === null) return null;
  if (value === 0) return false;
  if (value === 1) return true;
  return null;
}

/**
 * 充电判定：沿用仓库既有已验证口径（`widget-bridge`）——以剩余充电分钟数 `> 0` 判定充电中。
 * `> 0 → true`，`=== 0 → false`，缺失/负数/`-1` → `null`。**不**用 `charging_state` 布尔化。
 */
function chargeFromRemainingMinutes(minutes: number | null): boolean | null {
  if (minutes === null) return null;
  if (minutes > 0) return true;
  if (minutes === 0) return false;
  return null;
}

/**
 * 车型能力目录（随车型裁剪，供大模型「知道这台车能做什么」）。
 *
 * - 老款 MONA M03 `DM`（legacy-hardware）→ 仅 `info.only`；
 * - 二代在册车型 → `ble.key` / `ble.control`，DF/DG 还有 `proximity.autoUnlock`，DF 有 `summon.straight`；
 * - 三代（bleKeyVersion === 3）→ `ble.v3`；支持车控的三代再加 `ble.v3.control`。
 */
export function buildVehicleCapabilities(typeCode: string | null | undefined): string[] {
  const key = toKeyTypeCode(typeCode ?? '');
  if (isLegacyMonaUnsupported(key)) return ['info.only'];
  const caps: string[] = ['status.read'];
  const tier = bleTier(key);
  if (tier === 'verified' || tier === 'theoretical') {
    caps.push('ble.key', 'ble.control');
  }
  if (proximityAutoUnlockSupported(key)) caps.push('proximity.autoUnlock');
  if (straightSummonSupported(key)) caps.push('summon.straight');
  const config = bleKeyConfigOf(key);
  if (config?.bleKeyVersion === 3) {
    caps.push('ble.v3');
    if (v3ControlSupported(key)) caps.push('ble.v3.control');
  }
  if (config?.isSupportMqttTrunk) caps.push('cloud.trunk');
  return caps;
}

export interface LlmVehicleSnapshotInput {
  status?: VehicleStatus | null;
  vehicle?: {
    vin?: string | null;
    vehicleTypeCode?: string | null;
    vehicleTypeName?: string | null;
  } | null;
  typeCode?: string | null;
  modelName?: string | null;
  vin?: string | null;
  /** 定位能力输入：只用于推导 `locationAvailable` 布尔，坐标本身绝不进入输出。 */
  location?: { lat?: number | null; lon?: number | null } | null;
  locationAvailable?: boolean | null;
  /** 本地最近一次状态接收时间（ms）；由调用方传入 `runtime.lastStatusAt`。 */
  statusReceivedAt?: number | null;
  /** 远程启动本地剩余倒计时（秒）；由调用方按本地计时传入。 */
  remoteStartRemainingSec?: number | null;
}

function hasCoordinates(location: LlmVehicleSnapshotInput['location']): boolean {
  if (!location) return false;
  const { lat, lon } = location;
  return (
    typeof lat === 'number' &&
    Number.isFinite(lat) &&
    typeof lon === 'number' &&
    Number.isFinite(lon)
  );
}

/**
 * 生成纯白名单脱敏车况快照。
 *
 * 注意：本函数**只读取显式白名单字段**，输入里即便混入敏感值（完整 VIN、车牌、手机号、
 * Token、坐标、直播地址…）也不会被带出；字符串字段再经脱敏器二次防御。
 */
export function projectLlmVehicleSnapshot(input: LlmVehicleSnapshotInput = {}): LlmVehicleSnapshot {
  const status = input.status ?? null;
  const inst = status ? (status as unknown as { instant?: unknown }).instant : undefined;
  const interval = status ? (status as unknown as { interval?: unknown }).interval : undefined;
  const digitalVehicle = status
    ? (status as unknown as { digital_vehicle?: unknown }).digital_vehicle
    : undefined;

  const rawVin = String(input.vin ?? input.vehicle?.vin ?? '');
  const vinTail = rawVin.length >= 4 ? rawVin.slice(-4) : '';
  const typeCode = clean(String(input.typeCode ?? input.vehicle?.vehicleTypeCode ?? ''));
  const modelName = clean(String(input.modelName ?? input.vehicle?.vehicleTypeName ?? ''));

  const locationAvailable =
    input.locationAvailable === true || (input.locationAvailable !== false && hasCoordinates(input.location));

  return {
    modelName,
    typeCode,
    vinTail: clean(vinTail),
    locationAvailable,
    capabilities: buildVehicleCapabilities(input.typeCode ?? input.vehicle?.vehicleTypeCode ?? '').map(clean),
    statusReceivedAt: numInput(input.statusReceivedAt),
    battery: {
      soc: num(inst, ['charge', 'battery_soc']),
      rangeKm: num(inst, ['odometer', 'avalible_driving_distance']),
      // 充电判定沿用仓库既有已验证口径（widget-bridge）：time_to_complete_charge_min > 0 → true；
      // === 0 → false；缺失/负数/-1 → null。charging_state 语义未实证，仅作原始值保留。
      charging: chargeFromRemainingMinutes(num(inst, ['charge', 'time_to_complete_charge_min'])),
      rawChargingState: num(inst, ['charge', 'charging_state']),
      chargeGunStatus: num(inst, ['charge', 'charge_gun_status']),
      timeToCompleteChargeMin: num(inst, ['charge', 'time_to_complete_charge_min']),
      chargeGunLockStatus: num(inst, ['charge', 'charge_gun_lock_status']),
      slowChargePortStatus: num(inst, ['charge', 'slow_charge_port_status']),
      fastChargePortStatus: num(inst, ['charge', 'fast_charge_port_status']),
      chargeConnectorStatus: num(inst, ['charge', 'charge_connector_status']),
      maxRangeCharge: num(inst, ['charge', 'max_range_charge']),
      reserveChargeStartTime: validReserveChargeStartTime(
        at(inst, ['charge', 'reserve_charge_start_time']),
      ),
      repeatType: num(inst, ['charge', 'repeat_type']),
      batteryKeepWarmStatus: num(inst, ['charge', 'battery_keep_warm_status']),
      // 实时电参原始值：语义/单位待实证，不换算、不硬标单位。
      electricity: num(interval, ['charge', 'electricity']),
      chargeRate: num(interval, ['charge', 'charge_rate']),
      voltage: num(interval, ['charge', 'voltage']),
    },
    tyres: {
      fl: num(inst, ['tpms', 'tpms_pressure_fl']),
      fr: num(inst, ['tpms', 'tpms_pressure_fr']),
      rl: num(inst, ['tpms', 'tpms_pressure_rl']),
      rr: num(inst, ['tpms', 'tpms_pressure_rr']),
      flWarn: tri(inst, ['tpms', 'tpms_pressure_fl_warn']),
      frWarn: tri(inst, ['tpms', 'tpms_pressure_fr_warn']),
      rlWarn: tri(inst, ['tpms', 'tpms_pressure_rl_warn']),
      rrWarn: tri(inst, ['tpms', 'tpms_pressure_rr_warn']),
    },
    doors: {
      locked: tri(inst, ['door', 'driver_door_lock_st']),
      driverAjar: tri(inst, ['door', 'driver_door_ajar_st']),
      passengerAjar: tri(inst, ['door', 'passenger_door_ajar_st']),
      rearLeftAjar: tri(inst, ['door', 'rear_left_door_ajar_st']),
      rearRightAjar: tri(inst, ['door', 'rear_right_door_ajar_st']),
      tempLock: tri(inst, ['door', 'temp_lock_st']),
    },
    windows: {
      frontLeft: num(inst, ['window', 'front_left_window_position']),
      frontRight: num(inst, ['window', 'front_right_window_position']),
      rearLeft: num(inst, ['window', 'rear_left_window_position']),
      rearRight: num(inst, ['window', 'rear_right_window_position']),
      sunshade: num(inst, ['window', 'sky_sun_shade_position']),
    },
    trunk: { ajar: tri(inst, ['door', 'trunk_ajar_st']) },
    sentinel: {
      enabled: tri(inst, ['ext', 'soldier_camera_status']),
      sensitivity: num(inst, ['ext', 'sentinel_mode_sensitivity']),
      // 协议没有独立的哨兵录像状态字段，绝不误复用 soldier_camera_status。
      recorderStatus: null,
      videoEnabled: tri(inst, ['ext', 'sentinel_mode_video_enable']),
      abnormalVibration: tri(digitalVehicle, ['sentinel', 'abnormal_vibration']),
      // `abnormal_vibration_st` 的时间单位/语义未实证，仅透出原始数值不换算。
      abnormalVibrationAt: num(digitalVehicle, ['sentinel', 'abnormal_vibration_st']),
    },
    hvac: {
      on: tri(inst, ['hvac', 'hvac_on']),
      temp: num(inst, ['hvac', 'hvac_temp']),
      innerTemp: num(inst, ['hvac', 'hvac_inner_temp']),
      windSpeed: num(inst, ['hvac', 'hvac_wind_speed']),
      defrost: tri(inst, ['hvac', 'hvac_defrost']),
      quickCool: tri(inst, ['hvac', 'hvac_quick_cool_mode']),
      quickWarm: tri(inst, ['hvac', 'hvac_quick_warm_mode']),
      auto: tri(inst, ['hvac', 'hvac_auto']),
      highTempMode: tri(inst, ['hvac', 'hvac_high_temp_mode']),
    },
    seats: {
      driverHeat: num(inst, ['seat', 'driver_seat_heat']),
      passengerHeat: num(inst, ['seat', 'passenger_seat_heat']),
      leftRearHeat: num(inst, ['seat', 'left_rear_seat_heat']),
      rightRearHeat: num(inst, ['seat', 'right_rear_seat_heat']),
      driverVent: num(inst, ['seat', 'driver_seat_ventilation']),
      passengerVent: num(inst, ['seat', 'passenger_seat_ventilation']),
      leftRearVent: num(inst, ['seat', 'left_rear_seat_ventilation']),
      rightRearVent: num(inst, ['seat', 'right_rear_seat_ventilation']),
    },
    // 已知字段路径：方向盘加热 `steering_wheel_heat`、后视镜加热 `hvac_mirror_heat_mode`；
    // 部分车型缺失这两个字段，严格返回 null；原始编码未在多车型逐一实车验证。
    steeringWheelHeat: num(inst, ['hvac', 'steering_wheel_heat']),
    mirrorHeat: num(inst, ['hvac', 'hvac_mirror_heat_mode']),
    remoteStart: tri(inst, ['power', 'remote_start_status']),
    remoteStartRemainingSec: numInput(input.remoteStartRemainingSec),
    shiftState: num(inst, ['drive', 'shift_state']),
    // speedRaw 仅解析非负十进制字符串；单位未实证，绝不自称 km/h。
    speedRaw: parseSpeed(at(interval, ['drive', 'speed'])),
    speedUnitVerified: false,
    carPowerState: num(inst, ['power', 'car_power_state']),
    carIgonState: num(inst, ['power', 'car_igon_state']),
    // `parking.vehicle_ready` 的路径与 0|1 编码未多车型实证，仅按严格三态原值投影。
    vehicleReady: tri(digitalVehicle, ['parking', 'vehicle_ready']),
    driverSeatOccupied: tri(inst, ['seat', 'driver_seat_state']),
    totalMileage: num(inst, ['odometer', 'total_mileage']),
    rangeType: num(inst, ['odometer', 'range_type']),
    chargeStatistics: {
      usageElectricity: num(inst, ['chargeStatistics', 'usageElectricity']),
      chargeTime: num(inst, ['chargeStatistics', 'chargeTime']),
      completeTime: num(inst, ['chargeStatistics', 'completeTime']),
      addedRange: num(inst, ['chargeStatistics', 'addedRange']),
    },
    repairMode: num(inst, ['ext', 'repairMode']),
    otaStatus: parseOtaStatus(digitalVehicle),
    solarRoof: {
      workStatus: num(inst, ['solarRoof', 'solarWorkStatus']),
      faultStatus: num(inst, ['solarRoof', 'solarFaultStatus']),
      ventilateStatus: num(inst, ['solarRoof', 'solarVentilateStatus']),
      ventilateToday: num(inst, ['solarRoof', 'solarVentilateToday']),
      ventilateLengthToday: num(inst, ['solarRoof', 'solarVentilateLengthToday']),
    },
    trunkPower: {
      powerSwitch: num(inst, ['trunkPower', 'powerSwitch']),
      timeToPowerOffInMin: num(inst, ['trunkPower', 'timeToPowerOffInMin']),
    },
    avmExist: tri(inst, ['equipment', 'avm_exist']),
  };
}
