/**
 * 车辆档案本地缓存（离线冷启动用）：纯模块，不静态 import react-native / native。
 *
 * 存储接口由调用方注入（与 `remote-start-store.ts` 的 `RemoteStartStorage` 同形），
 * 因此可被 Node 单测直接加载。缓存按 uid 分桶，内容仅含车辆列表与账号资料
 * （非敏感元数据），不存 token / 密钥 / 密码，也不打印任何字段。
 *
 * 契约：
 * - 读取必须命中合法 JSON、`version === 1`、`uid` 一致、`vehicles` 非空数组；
 *   每个车辆元素与 `profile` 都必须通过严格类型校验（含 `profile.uid` 与目标 uid 一致），
 *   任一不满足或存储抛错都安全回退 `null`。
 * - 写入前同样严格校验并做白名单字段投影（丢弃未知/嵌套敏感字段）；空列表、无效 uid
 *   或非法车辆/profile 直接跳过（返回 false），绝不覆盖已有有效缓存；
 *   成功写入为单次 `set` 原子覆盖。
 * - 清除无效 uid 时安全 noop。
 */
import type { UserProfile, Vehicle } from '@xpeng/protocol/src/vehicles.ts';
import { vehicleCacheKey } from './storage-keys.ts';

export const VEHICLE_CACHE_VERSION = 1;

export interface VehicleCacheStorage {
  get(key: string): Promise<string | null>;
  set(key: string, value: string): Promise<void>;
  remove(key: string): Promise<void>;
}

export interface VehicleCache {
  version: typeof VEHICLE_CACHE_VERSION;
  uid: string;
  vehicles: Vehicle[];
  profile: UserProfile | null;
  updatedAt: number;
}

/** uid 归一化为去空白字符串；空串 / 非有限数字 / 其它类型视为无效。 */
function normalizeUid(uid: string | number): string {
  if (typeof uid === 'number') return Number.isFinite(uid) ? String(uid) : '';
  if (typeof uid === 'string') return uid.trim();
  return '';
}

function isRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function isString(value: unknown): value is string {
  return typeof value === 'string';
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function isNullableString(value: unknown): value is string | null {
  return value === null || typeof value === 'string';
}

function isNullableFiniteNumber(value: unknown): value is number | null {
  return value === null || isFiniteNumber(value);
}

/** 动态能力位键名中剔除任何疑似凭据/密钥字段，避免扩展映射夹带泄漏。 */
function isSensitiveKey(key: string): boolean {
  const normalized = key.toLowerCase().replace(/[^a-z0-9]/g, '');
  if (!normalized) return true;
  return (
    normalized.includes('token') ||
    normalized.includes('password') ||
    normalized.includes('passwd') ||
    normalized.includes('secret') ||
    normalized.includes('credential') ||
    normalized.includes('cookie') ||
    normalized.includes('authorization') ||
    normalized === 'auth' ||
    normalized.includes('apikey') ||
    normalized.includes('accesskey') ||
    normalized.includes('privatekey')
  );
}

function projectOwnerInfo(raw: unknown): Vehicle['ownerInfo'] | undefined {
  if (raw === null) return null;
  if (!isRecord(raw)) return undefined;
  const { uid, nickName, mobile, headImg } = raw;
  if (!isFiniteNumber(uid) || !isString(nickName) || !isString(mobile) || !isNullableString(headImg)) {
    return undefined;
  }
  return { uid, nickName, mobile, headImg };
}

function projectVehicleAppearance(raw: unknown): Vehicle['vehicleAppearance'] | null {
  if (!isRecord(raw)) return null;
  const { vehicleColorCode, vehicleColorName, pictureLeft, topViewUrl, diagramVersion } = raw;
  if (
    !isString(vehicleColorCode) ||
    !isString(vehicleColorName) ||
    !isNullableString(pictureLeft) ||
    !isNullableString(topViewUrl) ||
    !isFiniteNumber(diagramVersion)
  ) {
    return null;
  }
  return { vehicleColorCode, vehicleColorName, pictureLeft, topViewUrl, diagramVersion };
}

/** 校验并投影单辆车：只保留 `Vehicle` 协议字段，未知/嵌套敏感字段一律丢弃。 */
function projectVehicle(raw: unknown): Vehicle | null {
  if (!isRecord(raw)) return null;
  const { vin, plateNo, vehicleTypeCode, vehicleTypeName, totalMileage, relationType } = raw;
  if (!isString(vin) || vin.trim() === '') return null;
  if (
    !isString(plateNo) ||
    !isString(vehicleTypeCode) ||
    !isString(vehicleTypeName) ||
    !isFiniteNumber(totalMileage) ||
    !isFiniteNumber(relationType)
  ) {
    return null;
  }

  const vehicleAppearance = projectVehicleAppearance(raw.vehicleAppearance);
  if (!vehicleAppearance) return null;

  const ownerInfo = projectOwnerInfo(raw.ownerInfo);
  if (ownerInfo === undefined) return null;

  if (!isRecord(raw.permissions)) return null;
  const remoteControlRaw = raw.permissions.remoteControl;
  if (!isRecord(remoteControlRaw)) return null;
  const { isPermanent, expireTime } = remoteControlRaw;
  if (typeof isPermanent !== 'boolean' || !isNullableFiniteNumber(expireTime)) return null;

  if (!isRecord(raw.equipment)) return null;
  const camera360 = raw.equipment.camera360;
  if (typeof camera360 !== 'boolean') return null;

  if (!isRecord(raw.function)) return null;
  const projectedFunction: Record<string, boolean> = {};
  for (const key of Object.keys(raw.function)) {
    if (key === '__proto__' || key === 'constructor' || key === 'prototype') continue;
    if (isSensitiveKey(key)) continue;
    const value = raw.function[key];
    // 协议声明为 `Record<string, boolean>`：只收严格布尔值，字符串/数字/null/对象等一律丢弃。
    if (typeof value === 'boolean') {
      projectedFunction[key] = value;
    }
  }

  return {
    vin,
    plateNo,
    vehicleTypeCode,
    vehicleTypeName,
    totalMileage,
    relationType,
    vehicleAppearance,
    ownerInfo,
    permissions: {
      remoteControl: {
        isPermanent,
        expireTime,
      },
    },
    equipment: { camera360 },
    function: projectedFunction,
  };
}

/** 校验并投影账号资料：`profile.uid` 必须归属目标 uid，未知字段一律丢弃。 */
function projectProfile(raw: unknown, expectedUid: string): UserProfile | null {
  if (!isRecord(raw)) return null;

  const { uid: rawUid, nickName, mobile, headImg, type } = raw;
  if (rawUid === undefined || rawUid === null) return null;

  let uid: number;
  if (isFiniteNumber(rawUid)) {
    if (String(rawUid).trim() !== expectedUid) return null;
    uid = rawUid;
  } else if (isString(rawUid)) {
    const trimmed = rawUid.trim();
    if (trimmed !== expectedUid) return null;
    const parsed = Number(trimmed);
    if (!Number.isFinite(parsed)) return null;
    uid = parsed;
  } else {
    return null;
  }

  if (!isString(nickName) || !isString(mobile) || !isNullableString(headImg) || !isFiniteNumber(type)) {
    return null;
  }
  return { uid, nickName, mobile, headImg, type };
}

export async function readVehicleCache(
  storage: VehicleCacheStorage,
  uid: string | number,
): Promise<VehicleCache | null> {
  const id = normalizeUid(uid);
  if (!id) return null;

  let raw: string | null;
  try {
    raw = await storage.get(vehicleCacheKey(id));
  } catch {
    return null;
  }
  if (typeof raw !== 'string' || raw.trim() === '') return null;

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!isRecord(parsed)) return null;
  if (parsed.version !== VEHICLE_CACHE_VERSION) return null;
  if (typeof parsed.uid !== 'string' || parsed.uid !== id) return null;
  if (!Array.isArray(parsed.vehicles) || parsed.vehicles.length === 0) return null;
  if (typeof parsed.updatedAt !== 'number' || !Number.isFinite(parsed.updatedAt)) return null;

  const vehicles: Vehicle[] = [];
  try {
    for (const item of parsed.vehicles) {
      const vehicle = projectVehicle(item);
      if (!vehicle) return null;
      vehicles.push(vehicle);
    }
  } catch {
    return null;
  }

  let profile: UserProfile | null = null;
  if (parsed.profile !== null) {
    if (!isRecord(parsed.profile)) return null;
    try {
      profile = projectProfile(parsed.profile, id);
    } catch {
      return null;
    }
    if (!profile) return null;
  }

  return {
    version: VEHICLE_CACHE_VERSION,
    uid: id,
    vehicles,
    profile,
    updatedAt: parsed.updatedAt,
  };
}

export async function writeVehicleCache(
  storage: VehicleCacheStorage,
  uid: string | number,
  vehicles: Vehicle[],
  profile: UserProfile | null,
  now?: number,
): Promise<boolean> {
  const id = normalizeUid(uid);
  if (!id) return false;
  if (!Array.isArray(vehicles) || vehicles.length === 0) return false;

  let projectedVehicles: Vehicle[];
  let projectedProfile: UserProfile | null;
  try {
    projectedVehicles = [];
    for (const item of vehicles) {
      const vehicle = projectVehicle(item);
      if (!vehicle) return false;
      projectedVehicles.push(vehicle);
    }
    if (profile === null || profile === undefined) {
      projectedProfile = null;
    } else {
      const projected = projectProfile(profile, id);
      if (!projected) return false;
      projectedProfile = projected;
    }
  } catch {
    return false;
  }

  const cache: VehicleCache = {
    version: VEHICLE_CACHE_VERSION,
    uid: id,
    vehicles: projectedVehicles,
    profile: projectedProfile,
    updatedAt: typeof now === 'number' && Number.isFinite(now) ? now : Date.now(),
  };

  let payload: string;
  try {
    payload = JSON.stringify(cache);
  } catch {
    return false;
  }
  try {
    await storage.set(vehicleCacheKey(id), payload);
    return true;
  } catch {
    return false;
  }
}

export async function clearVehicleCache(
  storage: VehicleCacheStorage,
  uid: string | number,
): Promise<void> {
  const id = normalizeUid(uid);
  if (!id) return;
  try {
    await storage.remove(vehicleCacheKey(id));
  } catch {}
}
