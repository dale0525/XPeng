/**
 * 车辆位置解析共用纯函数（Issue #73 / T0）。
 *
 * 统一 `App.tsx` 与 `tool-engine.ts` 的 GCJ-02 车辆坐标校验与字段提取：
 * 有限数值、经纬度合法范围、排除 (0, 0) 哨兵值；零 RN / 零 IO 依赖。
 */
import type { VehicleStatus } from './vehicles.ts';

/** 解析后的车辆位置（GCJ-02 坐标 + 可选航向角）。 */
export interface VehicleLocation {
  lat: number;
  lon: number;
  headingDeg: number | null;
}

/** 从状态帧提取车辆位置的结果；`hasDrive` 区分“无 drive”与“drive 存在但坐标不可信”。 */
export interface VehicleStatusLocationResult {
  hasDrive: boolean;
  location: VehicleLocation | null;
}

/** 校验单个坐标是否为合法 GCJ-02 值（有限数值、范围合法、非 (0, 0)）。 */
export function isValidGcj02Coordinate(lat: unknown, lon: unknown): boolean {
  if (
    typeof lat !== 'number' ||
    typeof lon !== 'number' ||
    !Number.isFinite(lat) ||
    !Number.isFinite(lon) ||
    lat < -90 ||
    lat > 90 ||
    lon < -180 ||
    lon > 180
  ) {
    return false;
  }
  if (lat === 0 && lon === 0) return false;
  return true;
}

/**
 * 从最新状态帧提取车辆位置。
 *
 * - 默认（`allowAliases=false`）：与 `App.tsx` 原 `vehicleLocationFromAiStatus` 等价，
 *   仅读取 `latitude` / `longitude` 与 `angle`；
 * - `allowAliases=true`：与 `tool-engine.ts` 原 `extractStatusLocation` 等价，
 *   兼容 `lat` / `lon` 与 `headingDeg` 别名，并按 drive 已知字段判定 `hasDrive`。
 */
export function extractVehicleLocationFromStatus(
  status: VehicleStatus | null | undefined,
  options: { allowAliases?: boolean } = {},
): VehicleStatusLocationResult {
  const allowAliases = options.allowAliases === true;
  const drive = (
    status as { interval?: { drive?: Record<string, unknown> } } | null | undefined
  )?.interval?.drive;
  if (!drive || typeof drive !== 'object') {
    return { hasDrive: false, location: null };
  }
  const hasDrive =
    allowAliases
      ? 'latitude' in drive ||
        'longitude' in drive ||
        'lat' in drive ||
        'lon' in drive ||
        'coordValid' in drive
      : true;
  if (!hasDrive) return { hasDrive: false, location: null };
  if (typeof drive.coordValid === 'number' && drive.coordValid === 0) {
    return { hasDrive, location: null };
  }
  const lat = allowAliases
    ? typeof drive.latitude === 'number'
      ? drive.latitude
      : drive.lat
    : drive.latitude;
  const lon = allowAliases
    ? typeof drive.longitude === 'number'
      ? drive.longitude
      : drive.lon
    : drive.longitude;
  if (!isValidGcj02Coordinate(lat, lon)) {
    return { hasDrive, location: null };
  }
  const headingRaw = allowAliases
    ? typeof drive.angle === 'number'
      ? drive.angle
      : typeof drive.headingDeg === 'number'
        ? drive.headingDeg
        : null
    : drive.angle;
  return {
    hasDrive,
    location: {
      lat: lat as number,
      lon: lon as number,
      headingDeg:
        typeof headingRaw === 'number' && Number.isFinite(headingRaw) ? headingRaw : null,
    },
  };
}

/** 与 `App.tsx` 原 `vehicleLocationFromAiStatus` 等价的位置提取入口。 */
export function vehicleLocationFromStatus(
  status: VehicleStatus | null | undefined,
): VehicleLocation | null {
  return extractVehicleLocationFromStatus(status, { allowAliases: false }).location;
}
