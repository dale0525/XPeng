/**
 * 离线地理与天气码纯函数（Issue #48，供 Wave 2 的位置/天气只读工具复用）。
 *
 * 零外部依赖、零 IO、零随机性：
 * - GCJ-02 ↔ WGS-84 双向纠偏（境外坐标直通，避免把境外坐标误加国内偏移）；
 * - Haversine 球面距离（米/公里，输入均为十进制度 `{ lat, lon }`）；
 * - 公里级模糊坐标 `roundCoordKm`（四舍五入到两位小数，`toFixed(2)`）；
 * - 常用地点命中判定（最近且位于半径内，调用方需先把坐标纠到同一坐标系）；
 * - WMO `weather_code` → 中文天气现象映射（含未知码中文兜底）。
 */

/** 经纬度坐标（十进制度）。 */
export interface LatLon {
  lat: number;
  lon: number;
}

/** Haversine 使用的地球平均半径（米）。 */
export const EARTH_RADIUS_M = 6371000;

// GCJ-02 偏移算法常量（克拉索夫斯基椭球，与国内公开实现一致）。
const GCJ_PI = Math.PI;
const GCJ_A = 6378245.0;
const GCJ_EE = 0.00669342162296594323;

/** 是否在中国大陆范围内（境外坐标 GCJ-02 与 WGS-84 视为同一坐标，直通不改写；非有限数视为不可纠偏）。 */
export function outOfChina(lat: number, lon: number): boolean {
  if (!Number.isFinite(lat) || !Number.isFinite(lon)) return true;
  return lon < 72.004 || lon > 137.8347 || lat < 0.8293 || lat > 55.8271;
}

function transformLat(x: number, y: number): number {
  let ret =
    -100.0 + 2.0 * x + 3.0 * y + 0.2 * y * y + 0.1 * x * y + 0.2 * Math.sqrt(Math.abs(x));
  ret += ((20.0 * Math.sin(6.0 * x * GCJ_PI) + 20.0 * Math.sin(2.0 * x * GCJ_PI)) * 2.0) / 3.0;
  ret += ((20.0 * Math.sin(y * GCJ_PI) + 40.0 * Math.sin((y / 3.0) * GCJ_PI)) * 2.0) / 3.0;
  ret += ((160.0 * Math.sin((y / 12.0) * GCJ_PI) + 320 * Math.sin((y * GCJ_PI) / 30.0)) * 2.0) / 3.0;
  return ret;
}

function transformLon(x: number, y: number): number {
  let ret =
    300.0 + x + 2.0 * y + 0.1 * x * x + 0.1 * x * y + 0.1 * Math.sqrt(Math.abs(x));
  ret += ((20.0 * Math.sin(6.0 * x * GCJ_PI) + 20.0 * Math.sin(2.0 * x * GCJ_PI)) * 2.0) / 3.0;
  ret += ((20.0 * Math.sin(x * GCJ_PI) + 40.0 * Math.sin((x / 3.0) * GCJ_PI)) * 2.0) / 3.0;
  ret += ((150.0 * Math.sin((x / 12.0) * GCJ_PI) + 300.0 * Math.sin((x / 30.0) * GCJ_PI)) * 2.0) / 3.0;
  return ret;
}

function gcjDelta(lat: number, lon: number): { dLat: number; dLon: number } {
  const dLatRaw = transformLat(lon - 105.0, lat - 35.0);
  const dLonRaw = transformLon(lon - 105.0, lat - 35.0);
  const radLat = (lat / 180.0) * GCJ_PI;
  let magic = Math.sin(radLat);
  magic = 1 - GCJ_EE * magic * magic;
  const sqrtMagic = Math.sqrt(magic);
  const dLat = (dLatRaw * 180.0) / (((GCJ_A * (1 - GCJ_EE)) / (magic * sqrtMagic)) * GCJ_PI);
  const dLon = (dLonRaw * 180.0) / ((GCJ_A / sqrtMagic) * Math.cos(radLat) * GCJ_PI);
  return { dLat, dLon };
}

/** WGS-84 → GCJ-02（火星坐标）；境外坐标直通返回原值。 */
export function wgs84ToGcj02(lat: number, lon: number): LatLon {
  if (!Number.isFinite(lat) || !Number.isFinite(lon)) return { lat, lon };
  if (outOfChina(lat, lon)) return { lat, lon };
  const { dLat, dLon } = gcjDelta(lat, lon);
  return { lat: lat + dLat, lon: lon + dLon };
}

/**
 * GCJ-02 → WGS-84；境外坐标直通返回原值。
 *
 * 采用迭代反解（对正向偏移在 WGS 点反复求差），往返误差 < 1e-7 度（约厘米级），
 * 而不是「直接减一次偏移」那种会残留数百米误差的近似做法。
 */
export function gcj02ToWgs84(lat: number, lon: number): LatLon {
  if (!Number.isFinite(lat) || !Number.isFinite(lon)) return { lat, lon };
  if (outOfChina(lat, lon)) return { lat, lon };
  let wgsLat = lat;
  let wgsLon = lon;
  for (let i = 0; i < 10; i += 1) {
    const gcj = wgs84ToGcj02(wgsLat, wgsLon);
    const nextLat = lat - (gcj.lat - wgsLat);
    const nextLon = lon - (gcj.lon - wgsLon);
    const converged = Math.abs(nextLat - wgsLat) < 1e-9 && Math.abs(nextLon - wgsLon) < 1e-9;
    wgsLat = nextLat;
    wgsLon = nextLon;
    if (converged) break;
  }
  return { lat: wgsLat, lon: wgsLon };
}

/**
 * Haversine 球面距离（米）。输入均为十进制度 `{ lat, lon }`，两输入必须已处于同一坐标系
 * （GCJ-02 与 WGS-84 混用会产生数百米偏差，调用方先用上面的纠偏函数对齐）。
 */
export function haversineDistanceMeters(a: LatLon, b: LatLon): number;
export function haversineDistanceMeters(
  lat1: number,
  lon1: number,
  lat2: number,
  lon2: number,
): number;
export function haversineDistanceMeters(
  a: LatLon | number,
  b: LatLon | number,
  c?: number,
  d?: number,
): number {
  let lat1: number;
  let lon1: number;
  let lat2: number;
  let lon2: number;
  if (typeof a === 'number') {
    lat1 = a;
    lon1 = b as number;
    lat2 = c as number;
    lon2 = d as number;
  } else {
    lat1 = a.lat;
    lon1 = a.lon;
    lat2 = (b as LatLon).lat;
    lon2 = (b as LatLon).lon;
  }
  if (
    !Number.isFinite(lat1) ||
    !Number.isFinite(lon1) ||
    !Number.isFinite(lat2) ||
    !Number.isFinite(lon2)
  ) {
    return Number.NaN;
  }
  const rad = Math.PI / 180;
  const dLat = (lat2 - lat1) * rad;
  const dLon = (lon2 - lon1) * rad;
  const rLat1 = lat1 * rad;
  const rLat2 = lat2 * rad;
  const h =
    Math.sin(dLat / 2) ** 2 + Math.cos(rLat1) * Math.cos(rLat2) * Math.sin(dLon / 2) ** 2;
  return 2 * EARTH_RADIUS_M * Math.asin(Math.min(1, Math.sqrt(h)));
}

/** Haversine 球面距离（公里）。 */
export function haversineDistanceKm(a: LatLon, b: LatLon): number;
export function haversineDistanceKm(
  lat1: number,
  lon1: number,
  lat2: number,
  lon2: number,
): number;
export function haversineDistanceKm(
  a: LatLon | number,
  b: LatLon | number,
  c?: number,
  d?: number,
): number {
  if (typeof a === 'number') {
    return haversineDistanceMeters(a, b as number, c as number, d as number) / 1000;
  }
  return haversineDistanceMeters(a, b as LatLon) / 1000;
}

/** `haversineDistance` 是 `haversineDistanceMeters` 的别名（米）。 */
export function haversineDistance(a: LatLon, b: LatLon): number;
export function haversineDistance(
  lat1: number,
  lon1: number,
  lat2: number,
  lon2: number,
): number;
export function haversineDistance(
  a: LatLon | number,
  b: LatLon | number,
  c?: number,
  d?: number,
): number {
  if (typeof a === 'number') {
    return haversineDistanceMeters(a, b as number, c as number, d as number);
  }
  return haversineDistanceMeters(a, b as LatLon);
}

function roundTwo(value: number): number {
  const rounded = Number(value.toFixed(2));
  return Object.is(rounded, -0) ? 0 : rounded;
}

/**
 * 公里级模糊坐标：经纬度四舍五入到两位小数（`toFixed(2)`，约 1 km 级）。
 * 输入顺序与其余地理函数一致：`(lat, lon)`。
 */
export function roundCoordKm(lat: number, lon: number): LatLon {
  if (!Number.isFinite(lat) || !Number.isFinite(lon)) return { lat, lon };
  return { lat: roundTwo(lat), lon: roundTwo(lon) };
}

/** 常用地点（与靠近自动解闭锁「地点名单」`SuppressionPlace` 兼容的结构）。 */
export interface FrequentPlaceLike {
  id?: string;
  name: string;
  lat: number;
  lon: number;
  /** 命中半径（米）；缺省使用 `defaultRadiusM`。 */
  radiusM?: number;
}

export interface FrequentPlaceMatch {
  place: FrequentPlaceLike;
  name: string;
  distanceM: number;
  distanceKm: number;
}

/**
 * 常用地点命中判定：返回半径内距离最近的地点；无命中/无位置返回 null。
 * 位置与地点坐标须已处于同一坐标系（先用 GCJ/WGS 纠偏对齐）。
 */
export function matchFrequentPlace(
  places: readonly FrequentPlaceLike[] | null | undefined,
  location: LatLon | null | undefined,
  defaultRadiusM = 100,
): FrequentPlaceMatch | null {
  if (!Array.isArray(places) || !location) return null;
  if (
    typeof location.lat !== 'number' ||
    !Number.isFinite(location.lat) ||
    typeof location.lon !== 'number' ||
    !Number.isFinite(location.lon)
  ) {
    return null;
  }
  let best: FrequentPlaceMatch | null = null;
  for (const place of places) {
    if (!place || typeof place !== 'object') continue;
    if (
      typeof place.lat !== 'number' ||
      !Number.isFinite(place.lat) ||
      typeof place.lon !== 'number' ||
      !Number.isFinite(place.lon)
    ) {
      continue;
    }
    const radius =
      typeof place.radiusM === 'number' && Number.isFinite(place.radiusM) && place.radiusM > 0
        ? place.radiusM
        : defaultRadiusM;
    const distanceM = haversineDistanceMeters(location, { lat: place.lat, lon: place.lon });
    if (distanceM <= radius && (best === null || distanceM < best.distanceM)) {
      best = {
        place,
        name: typeof place.name === 'string' ? place.name : '',
        distanceM,
        distanceKm: distanceM / 1000,
      };
    }
  }
  return best;
}

/** WMO weather_code → 中文天气现象（Open-Meteo 常用码表）。 */
const WMO_WEATHER_TEXT: Readonly<Record<number, string>> = {
  0: '晴',
  1: '大部晴朗',
  2: '局部多云',
  3: '阴',
  45: '雾',
  48: '雾凇',
  51: '小毛毛雨',
  53: '中毛毛雨',
  55: '大毛毛雨',
  56: '轻微冻毛毛雨',
  57: '强冻毛毛雨',
  61: '小雨',
  63: '中雨',
  65: '大雨',
  66: '轻微冻雨',
  67: '强冻雨',
  71: '小雪',
  73: '中雪',
  75: '大雪',
  77: '雪粒',
  80: '小阵雨',
  81: '中阵雨',
  82: '强阵雨',
  85: '小阵雪',
  86: '大阵雪',
  95: '雷阵雨',
  96: '雷阵雨伴小冰雹',
  99: '雷阵雨伴大冰雹',
};

/**
 * WMO `weather_code` → 中文天气现象；未知/非法码返回清晰中文兜底（绝不返回 undefined/英文）。
 */
export function wmoWeatherCodeToChinese(code: number | null | undefined): string {
  if (typeof code !== 'number' || !Number.isFinite(code)) return '未知天气现象';
  if (!Number.isInteger(code)) return `未知天气现象（天气码 ${code}）`;
  return WMO_WEATHER_TEXT[code] ?? `未知天气现象（天气码 ${code}）`;
}

/** `weatherCodeToChinese` 是 `wmoWeatherCodeToChinese` 的短别名。 */
export const weatherCodeToChinese = wmoWeatherCodeToChinese;
