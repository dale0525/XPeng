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

/** 深路径取数值；缺失/非有限数返回 null。 */
function num(source: unknown, path: readonly string[]): number | null {
  let cursor: unknown = source;
  for (const key of path) {
    if (cursor === null || typeof cursor !== 'object') return null;
    cursor = (cursor as Record<string, unknown>)[key];
  }
  return typeof cursor === 'number' && Number.isFinite(cursor) ? cursor : null;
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
    battery: {
      soc: num(inst, ['charge', 'battery_soc']),
      rangeKm: num(inst, ['odometer', 'avalible_driving_distance']),
      // 充电判定沿用仓库既有已验证口径（widget-bridge）：time_to_complete_charge_min > 0 → true；
      // === 0 → false；缺失/负数/-1 → null。charging_state 语义未实证，仅作原始值保留。
      charging: chargeFromRemainingMinutes(num(inst, ['charge', 'time_to_complete_charge_min'])),
      rawChargingState: num(inst, ['charge', 'charging_state']),
      chargeGunStatus: num(inst, ['charge', 'charge_gun_status']),
      timeToCompleteChargeMin: num(inst, ['charge', 'time_to_complete_charge_min']),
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
      recorderStatus: num(inst, ['ext', 'soldier_camera_status']),
    },
    hvac: {
      on: tri(inst, ['hvac', 'hvac_on']),
      temp: num(inst, ['hvac', 'hvac_temp']),
      innerTemp: num(inst, ['hvac', 'hvac_inner_temp']),
      windSpeed: num(inst, ['hvac', 'hvac_wind_speed']),
      defrost: tri(inst, ['hvac', 'hvac_defrost']),
      quickCool: tri(inst, ['hvac', 'hvac_quick_cool_mode']),
      quickWarm: tri(inst, ['hvac', 'hvac_quick_warm_mode']),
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
    steeringWheelHeat: num(inst, ['hvac', 'steering_heat']),
    mirrorHeat: num(inst, ['hvac', 'mirror_heat']),
    remoteStart: tri(inst, ['power', 'remote_start_status']),
  };
}
