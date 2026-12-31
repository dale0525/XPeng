/**
 * 车辆档案本地缓存纯模块单测：注入内存 fake storage，不加载 RN。
 *
 * 覆盖：写入/读取命中、按 uid 隔离与清除、坏 JSON/版本不符/uid 不匹配回退、
 * 空列表不覆盖已有缓存、无效 uid 边界、存储抛异常降级。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { UserProfile, Vehicle } from '../packages/protocol/src/vehicles.ts';
import { StorageKey, vehicleCacheKey } from '../apps/mobile/src/core/storage-keys.ts';
import {
  VEHICLE_CACHE_VERSION,
  clearVehicleCache,
  readVehicleCache,
  writeVehicleCache,
  type VehicleCacheStorage,
} from '../apps/mobile/src/core/vehicle-cache.ts';

function makeStorage(initial?: Record<string, string>): VehicleCacheStorage & {
  map: Map<string, string>;
  setCalls: number;
} {
  const map = new Map<string, string>(Object.entries(initial ?? {}));
  const state = {
    map,
    setCalls: 0,
    get: async (key: string) => map.get(key) ?? null,
    set: async (key: string, value: string) => {
      state.setCalls += 1;
      map.set(key, value);
    },
    remove: async (key: string) => {
      map.delete(key);
    },
  };
  return state;
}

function fakeVehicle(vin: string): Vehicle {
  return {
    vin,
    plateNo: 'TEST0000',
    vehicleTypeCode: 'TEST',
    vehicleTypeName: 'Test Model',
    totalMileage: 1234,
    relationType: 1,
    vehicleAppearance: {
      vehicleColorCode: 'C1',
      vehicleColorName: 'Test Color',
      pictureLeft: null,
      topViewUrl: null,
      diagramVersion: 1,
    },
    ownerInfo: null,
    permissions: { remoteControl: { isPermanent: true, expireTime: null } },
    equipment: { camera360: false },
    function: {},
  };
}

function fakeProfile(uid: number): UserProfile {
  return {
    uid,
    nickName: `user-${uid}`,
    mobile: '000****0000',
    headImg: null,
    type: 1,
  };
}

const VEHICLE_A = fakeVehicle('TESTVIN0000000001');
const VEHICLE_B = fakeVehicle('TESTVIN0000000002');
const PROFILE_A = fakeProfile(1001);
const PROFILE_B = fakeProfile(2002);
const NOW = 1_700_000_000_000;

test('storage-keys: vehicleCacheKey 按 uid 生成独立键', () => {
  assert.equal(StorageKey.vehicleCache, 'vehicle.cache');
  assert.equal(vehicleCacheKey('1001'), 'vehicle.cache.1001');
  assert.equal(vehicleCacheKey(1001), 'vehicle.cache.1001');
  assert.equal(vehicleCacheKey(' 1001 '), 'vehicle.cache.1001');
  assert.notEqual(vehicleCacheKey('1001'), vehicleCacheKey('2002'));
});

test('写入后可完整读回 vehicles / profile / updatedAt / version', async () => {
  const storage = makeStorage();
  const ok = await writeVehicleCache(storage, '1001', [VEHICLE_A], PROFILE_A, NOW);
  assert.equal(ok, true);
  assert.equal(storage.setCalls, 1);

  const hit = await readVehicleCache(storage, '1001');
  assert.ok(hit);
  assert.equal(hit.version, VEHICLE_CACHE_VERSION);
  assert.equal(hit.uid, '1001');
  assert.deepEqual(hit.vehicles, [VEHICLE_A]);
  assert.deepEqual(hit.profile, PROFILE_A);
  assert.equal(hit.updatedAt, NOW);

  // 数字 uid 与字符串 uid 指向同一个桶。
  const byNumber = await readVehicleCache(storage, 1001);
  assert.deepEqual(byNumber, hit);
});

test('profile 为 null 时也能正常读写', async () => {
  const storage = makeStorage();
  assert.equal(await writeVehicleCache(storage, '1001', [VEHICLE_A], null, NOW), true);
  const hit = await readVehicleCache(storage, '1001');
  assert.ok(hit);
  assert.equal(hit.profile, null);
});

test('按 uid 严格隔离：A 的缓存不会被 B 读到，清 A 不影响 B', async () => {
  const storage = makeStorage();
  await writeVehicleCache(storage, '1001', [VEHICLE_A], PROFILE_A, NOW);
  await writeVehicleCache(storage, '2002', [VEHICLE_B], PROFILE_B, NOW + 1);

  const a = await readVehicleCache(storage, '1001');
  const b = await readVehicleCache(storage, '2002');
  assert.equal(a?.vehicles[0].vin, VEHICLE_A.vin);
  assert.equal(b?.vehicles[0].vin, VEHICLE_B.vin);
  assert.equal((await readVehicleCache(storage, '3003')), null);

  await clearVehicleCache(storage, '1001');
  assert.equal(await readVehicleCache(storage, '1001'), null);
  const bAfter = await readVehicleCache(storage, '2002');
  assert.ok(bAfter);
  assert.equal(bAfter.vehicles[0].vin, VEHICLE_B.vin);
});

test('损坏 JSON 安全回退 null', async () => {
  const storage = makeStorage({ [vehicleCacheKey('1001')]: '{not json' });
  assert.equal(await readVehicleCache(storage, '1001'), null);
});

test('版本号不兼容（version=2 或缺失）安全回退 null', async () => {
  const base = {
    version: VEHICLE_CACHE_VERSION,
    uid: '1001',
    vehicles: [VEHICLE_A],
    profile: PROFILE_A,
    updatedAt: NOW,
  };
  const wrongVersion = makeStorage({
    [vehicleCacheKey('1001')]: JSON.stringify({ ...base, version: 2 }),
  });
  assert.equal(await readVehicleCache(wrongVersion, '1001'), null);

  const { version: _dropped, ...missingVersion } = base;
  const noVersion = makeStorage({
    [vehicleCacheKey('1001')]: JSON.stringify(missingVersion),
  });
  assert.equal(await readVehicleCache(noVersion, '1001'), null);
});

test('缓存内 uid 与请求 uid 不一致安全回退 null', async () => {
  const storage = makeStorage({
    [vehicleCacheKey('1001')]: JSON.stringify({
      version: VEHICLE_CACHE_VERSION,
      uid: '2002',
      vehicles: [VEHICLE_B],
      profile: PROFILE_B,
      updatedAt: NOW,
    }),
  });
  assert.equal(await readVehicleCache(storage, '1001'), null);
});

test('字段缺失或类型错误安全回退 null', async () => {
  const valid = {
    version: VEHICLE_CACHE_VERSION,
    uid: '1001',
    vehicles: [VEHICLE_A],
    profile: PROFILE_A,
    updatedAt: NOW,
  };
  const cases: unknown[] = [
    null,
    [],
    { ...valid, vehicles: undefined },
    { ...valid, vehicles: 'nope' },
    { ...valid, profile: undefined },
    { ...valid, profile: 'nope' },
    { ...valid, updatedAt: 'yesterday' },
    { ...valid, updatedAt: Number.NaN },
  ];
  for (const value of cases) {
    const storage = makeStorage({ [vehicleCacheKey('1001')]: JSON.stringify(value) });
    assert.equal(await readVehicleCache(storage, '1001'), null);
  }
});

test('空列表不覆盖已有有效缓存', async () => {
  const storage = makeStorage();
  assert.equal(await writeVehicleCache(storage, '1001', [VEHICLE_A], PROFILE_A, NOW), true);
  const setCallsBefore = storage.setCalls;
  const rawBefore = storage.map.get(vehicleCacheKey('1001'));

  assert.equal(await writeVehicleCache(storage, '1001', [], PROFILE_A, NOW + 1000), false);
  assert.equal(storage.setCalls, setCallsBefore);
  assert.equal(storage.map.get(vehicleCacheKey('1001')), rawBefore);

  const hit = await readVehicleCache(storage, '1001');
  assert.ok(hit);
  assert.deepEqual(hit.vehicles, [VEHICLE_A]);
  assert.equal(hit.updatedAt, NOW);
});

test('缓存内容 vehicles 为空数组时读取视为无效（返回 null）', async () => {
  const storage = makeStorage({
    [vehicleCacheKey('1001')]: JSON.stringify({
      version: VEHICLE_CACHE_VERSION,
      uid: '1001',
      vehicles: [],
      profile: PROFILE_A,
      updatedAt: NOW,
    }),
  });
  assert.equal(await readVehicleCache(storage, '1001'), null);
});

test('clearVehicleCache 清除后读取返回 null', async () => {
  const storage = makeStorage();
  await writeVehicleCache(storage, '1001', [VEHICLE_A], PROFILE_A, NOW);
  await clearVehicleCache(storage, '1001');
  assert.equal(storage.map.has(vehicleCacheKey('1001')), false);
  assert.equal(await readVehicleCache(storage, '1001'), null);
  // 重复清除也安全。
  await clearVehicleCache(storage, '1001');
});

test('无效/空 uid 边界安全处理', async () => {
  const storage = makeStorage();
  for (const badUid of ['', '   ', Number.NaN, Number.POSITIVE_INFINITY]) {
    assert.equal(await readVehicleCache(storage, badUid), null);
    assert.equal(await writeVehicleCache(storage, badUid, [VEHICLE_A], PROFILE_A, NOW), false);
    await clearVehicleCache(storage, badUid);
  }
  assert.equal(storage.setCalls, 0);
  assert.equal(storage.map.size, 0);

  // 无效 uid 的清除不得误删其它账号缓存。
  await writeVehicleCache(storage, '1001', [VEHICLE_A], PROFILE_A, NOW);
  await clearVehicleCache(storage, '');
  assert.ok(await readVehicleCache(storage, '1001'));
});

test('storage 抛异常时读取降级 null、写入返回 false、清除不抛', async () => {
  const throwing: VehicleCacheStorage = {
    get: async () => {
      throw new Error('storage get failed');
    },
    set: async () => {
      throw new Error('storage set failed');
    },
    remove: async () => {
      throw new Error('storage remove failed');
    },
  };
  assert.equal(await readVehicleCache(throwing, '1001'), null);
  assert.equal(await writeVehicleCache(throwing, '1001', [VEHICLE_A], PROFILE_A, NOW), false);
  await clearVehicleCache(throwing, '1001');

  // 同步 throw（非 async）也不得崩溃。
  const syncThrow: VehicleCacheStorage = {
    get: () => {
      throw new Error('sync get');
    },
    set: () => {
      throw new Error('sync set');
    },
    remove: () => {
      throw new Error('sync remove');
    },
  };
  assert.equal(await readVehicleCache(syncThrow, '1001'), null);
  assert.equal(await writeVehicleCache(syncThrow, '1001', [VEHICLE_A], PROFILE_A, NOW), false);
  await clearVehicleCache(syncThrow, '1001');
});

test('未传 now 时 updatedAt 使用当前时间', async () => {
  const storage = makeStorage();
  const before = Date.now();
  assert.equal(await writeVehicleCache(storage, '1001', [VEHICLE_A], PROFILE_A), true);
  const after = Date.now();
  const hit = await readVehicleCache(storage, '1001');
  assert.ok(hit);
  assert.ok(hit.updatedAt >= before && hit.updatedAt <= after);
});

test('缓存 JSON 不含 token/密钥/密码字段', async () => {
  const storage = makeStorage();
  await writeVehicleCache(storage, '1001', [VEHICLE_A], PROFILE_A, NOW);
  const raw = storage.map.get(vehicleCacheKey('1001')) ?? '';
  const parsed = JSON.parse(raw) as Record<string, unknown>;
  assert.deepEqual(Object.keys(parsed).sort(), [
    'profile',
    'uid',
    'updatedAt',
    'vehicles',
    'version',
  ]);
});

test('vehicles 含坏元素（null/非对象/缺或空 vin/基础类型错误）时读取 null，写入 false 且不覆盖已有缓存', async () => {
  const storage = makeStorage();
  assert.equal(await writeVehicleCache(storage, '1001', [VEHICLE_A], PROFILE_A, NOW), true);
  const rawBefore = storage.map.get(vehicleCacheKey('1001'));
  const setCallsBefore = storage.setCalls;

  const badLists: unknown[][] = [
    [null],
    [undefined],
    ['not-object'],
    [42],
    [[]],
    [{}],
    [{ vin: '' }],
    [{ vin: '   ' }],
    [{ vin: 12345 }],
    [{ ...VEHICLE_A, vehicleAppearance: { ...VEHICLE_A.vehicleAppearance, diagramVersion: '1' } }],
    [{ ...VEHICLE_A, permissions: { remoteControl: null } }],
    [{ ...VEHICLE_A, equipment: null }],
    [{ ...VEHICLE_A, function: [] }],
  ];
  for (const badList of badLists) {
    assert.equal(
      await writeVehicleCache(storage, '1001', badList as unknown as Vehicle[], PROFILE_A, NOW + 1000),
      false,
    );
    const raw = JSON.stringify({
      version: VEHICLE_CACHE_VERSION,
      uid: '1001',
      vehicles: badList,
      profile: PROFILE_A,
      updatedAt: NOW,
    });
    const reader = makeStorage({ [vehicleCacheKey('1001')]: raw });
    assert.equal(await readVehicleCache(reader, '1001'), null);
  }

  assert.equal(storage.setCalls, setCallsBefore);
  assert.equal(storage.map.get(vehicleCacheKey('1001')), rawBefore);
  const hit = await readVehicleCache(storage, '1001');
  assert.ok(hit);
  assert.deepEqual(hit.vehicles, [VEHICLE_A]);
});

test('profile.uid 与目标 uid 不一致时读取 null，写入 false 且不覆盖已有缓存', async () => {
  const storage = makeStorage();
  assert.equal(await writeVehicleCache(storage, '1001', [VEHICLE_A], PROFILE_A, NOW), true);
  const rawBefore = storage.map.get(vehicleCacheKey('1001'));
  const setCallsBefore = storage.setCalls;

  const mismatchedNumber = { ...PROFILE_A, uid: 2002 } as UserProfile;
  const mismatchedString = { ...PROFILE_A, uid: '2002' } as unknown as UserProfile;
  assert.equal(await writeVehicleCache(storage, '1001', [VEHICLE_A], mismatchedNumber, NOW + 1), false);
  assert.equal(await writeVehicleCache(storage, '1001', [VEHICLE_A], mismatchedString, NOW + 1), false);
  assert.equal(storage.setCalls, setCallsBefore);
  assert.equal(storage.map.get(vehicleCacheKey('1001')), rawBefore);

  for (const badUid of [2002, '2002', null, undefined, {}]) {
    const reader = makeStorage({
      [vehicleCacheKey('1001')]: JSON.stringify({
        version: VEHICLE_CACHE_VERSION,
        uid: '1001',
        vehicles: [VEHICLE_A],
        profile: { ...PROFILE_A, uid: badUid },
        updatedAt: NOW,
      }),
    });
    assert.equal(await readVehicleCache(reader, '1001'), null);
  }

  const hit = await readVehicleCache(storage, '1001');
  assert.ok(hit);
  assert.equal(hit.profile?.uid, PROFILE_A.uid);
});

test('显式字段投影：剔除嵌套 token/accessToken/password/secret，完整保留真实 Vehicle 与 UserProfile 字段', async () => {
  const pollutedVehicle = {
    ...VEHICLE_A,
    token: 'leak-value-1',
    extra: { token: 'leak-value-2' },
    vehicleAppearance: { ...VEHICLE_A.vehicleAppearance, token: 'leak-value-3' },
    ownerInfo: {
      uid: 900000000,
      nickName: 'owner',
      mobile: '138****0000',
      headImg: null,
      accessToken: 'leak-value-4',
    },
    permissions: {
      ...VEHICLE_A.permissions,
      token: 'leak-value-5',
      remoteControl: { ...VEHICLE_A.permissions.remoteControl, refreshToken: 'leak-value-6' },
    },
    equipment: { camera360: true, secret: 'leak-value-7' },
    function: {
      DRIVER_SEAT_HEAT: true,
      WHEEL_HEAT: false,
      token: 'leak-value-8',
      accessToken: 'leak-value-9',
      nested: { token: 'leak-value-10' },
    },
  } as unknown as Vehicle;
  const pollutedProfile = {
    ...PROFILE_A,
    type: 4,
    accessToken: 'leak-value-11',
    password: 'leak-value-12',
    extra: { token: 'leak-value-13' },
  } as unknown as UserProfile;

  const storage = makeStorage();
  assert.equal(await writeVehicleCache(storage, '1001', [pollutedVehicle], pollutedProfile, NOW), true);
  const raw = storage.map.get(vehicleCacheKey('1001')) ?? '';
  const secrets = Array.from({ length: 13 }, (_, i) => 'leak-' + 'value-' + (i + 1));
  for (const secret of secrets) {
    assert.equal(raw.includes(secret), false, `缓存 JSON 泄漏了合成字段值：${secret}`);
  }
  const serializedParsed = JSON.stringify(JSON.parse(raw));
  for (const key of ['token', 'accessToken', 'refreshToken', 'password', 'secret', 'extra', 'nested']) {
    assert.equal(serializedParsed.includes(`"${key}"`), false, `缓存 JSON 泄漏了合成键：${key}`);
  }

  const hit = await readVehicleCache(storage, '1001');
  assert.ok(hit);
  const v = hit.vehicles[0] as unknown as Record<string, any>;
  assert.equal(v.vin, VEHICLE_A.vin);
  assert.equal(v.plateNo, VEHICLE_A.plateNo);
  assert.equal(v.vehicleTypeCode, VEHICLE_A.vehicleTypeCode);
  assert.equal(v.vehicleTypeName, VEHICLE_A.vehicleTypeName);
  assert.equal(v.totalMileage, VEHICLE_A.totalMileage);
  assert.equal(v.relationType, VEHICLE_A.relationType);
  assert.deepEqual(v.vehicleAppearance, VEHICLE_A.vehicleAppearance);
  assert.equal(v.ownerInfo.uid, 900000000);
  assert.equal(v.ownerInfo.nickName, 'owner');
  assert.equal(v.ownerInfo.mobile, '138****0000');
  assert.equal(v.ownerInfo.headImg, null);
  assert.deepEqual(v.permissions, VEHICLE_A.permissions);
  assert.deepEqual(v.equipment, { camera360: true });
  assert.deepEqual(v.function, { DRIVER_SEAT_HEAT: true, WHEEL_HEAT: false });
  assert.equal('token' in v, false);
  assert.equal('extra' in v, false);
  assert.equal('token' in v.vehicleAppearance, false);
  assert.equal('accessToken' in v.ownerInfo, false);
  assert.equal('token' in v.permissions, false);
  assert.equal('refreshToken' in v.permissions.remoteControl, false);
  assert.equal('secret' in v.equipment, false);
  assert.equal('token' in v.function, false);
  assert.equal('accessToken' in v.function, false);
  assert.equal('nested' in v.function, false);

  const p = hit.profile as unknown as Record<string, any>;
  assert.ok(p);
  assert.equal(p.uid, PROFILE_A.uid);
  assert.equal(p.nickName, PROFILE_A.nickName);
  assert.equal(p.mobile, PROFILE_A.mobile);
  assert.equal(p.headImg, PROFILE_A.headImg);
  assert.equal(p.type, 4);
  assert.equal('accessToken' in p, false);
  assert.equal('password' in p, false);
  assert.equal('extra' in p, false);

  // 即使旧缓存原文里已经混入嵌套敏感字段，读取侧投影也不得原样回传。
  const pollutedReader = makeStorage({
    [vehicleCacheKey('1001')]: JSON.stringify({
      version: VEHICLE_CACHE_VERSION,
      uid: '1001',
      vehicles: [pollutedVehicle],
      profile: pollutedProfile,
      updatedAt: NOW,
    }),
  });
  const fromRaw = await readVehicleCache(pollutedReader, '1001');
  assert.ok(fromRaw);
  for (const secret of secrets) {
    assert.equal(JSON.stringify(fromRaw).includes(secret), false);
  }
  assert.deepEqual(fromRaw.vehicles[0].vehicleAppearance, VEHICLE_A.vehicleAppearance);
  assert.deepEqual(fromRaw.vehicles[0].function, { DRIVER_SEAT_HEAT: true, WHEEL_HEAT: false });
  assert.equal(fromRaw.profile?.type, 4);
});

test('function 能力位只保留严格布尔值：连带敏感键名与字符串/数字/null/对象一并丢弃，读写两侧均生效', async () => {
  const pollutedFunction = {
    sessionKey: 'marker',
    DRIVER_SEAT_HEAT: 'false',
    token: true,
    secret_flag: true,
    numeric: 1,
    nullable: null,
    nested: { token: 'marker' },
    list: [true],
    WHEEL_HEAT: true,
    AC: false,
  };
  const pollutedVehicle = { ...VEHICLE_A, function: pollutedFunction } as unknown as Vehicle;

  // 写入侧投影。
  const storage = makeStorage();
  assert.equal(await writeVehicleCache(storage, '1001', [pollutedVehicle], PROFILE_A, NOW), true);
  const raw = storage.map.get(vehicleCacheKey('1001')) ?? '';
  for (const leaked of ['sessionKey', 'marker', 'numeric', 'nullable', 'nested', 'list', 'secret_flag']) {
    assert.equal(raw.includes(leaked), false, `缓存 JSON 不应包含非法能力位：${leaked}`);
  }
  const parsedRaw = JSON.parse(raw) as { vehicles: Array<{ function: Record<string, unknown> }> };
  assert.deepEqual(parsedRaw.vehicles[0].function, { WHEEL_HEAT: true, AC: false });
  assert.equal('DRIVER_SEAT_HEAT' in parsedRaw.vehicles[0].function, false);
  assert.equal('token' in parsedRaw.vehicles[0].function, false);

  const hit = await readVehicleCache(storage, '1001');
  assert.ok(hit);
  assert.deepEqual(hit.vehicles[0].function, { WHEEL_HEAT: true, AC: false });
  for (const key of ['sessionKey', 'DRIVER_SEAT_HEAT', 'token', 'secret_flag', 'numeric', 'nullable', 'nested', 'list']) {
    assert.equal(key in hit.vehicles[0].function, false, `读回对象不应包含非法能力位：${key}`);
  }

  // 读取侧投影：旧缓存原文里已混入非法值时也不得原样回传。
  const pollutedReader = makeStorage({
    [vehicleCacheKey('1001')]: JSON.stringify({
      version: VEHICLE_CACHE_VERSION,
      uid: '1001',
      vehicles: [pollutedVehicle],
      profile: PROFILE_A,
      updatedAt: NOW,
    }),
  });
  const fromRaw = await readVehicleCache(pollutedReader, '1001');
  assert.ok(fromRaw);
  assert.deepEqual(fromRaw.vehicles[0].function, { WHEEL_HEAT: true, AC: false });

  // 合法布尔能力位（开与关）完整保留。
  const cleanVehicle = {
    ...VEHICLE_A,
    function: { DRIVER_SEAT_HEAT: true, AC: false },
  } as unknown as Vehicle;
  const cleanStorage = makeStorage();
  assert.equal(await writeVehicleCache(cleanStorage, '1001', [cleanVehicle], PROFILE_A, NOW), true);
  const cleanRaw = cleanStorage.map.get(vehicleCacheKey('1001')) ?? '';
  assert.equal(cleanRaw.includes('"DRIVER_SEAT_HEAT":true'), true);
  assert.equal(cleanRaw.includes('"AC":false'), true);
  const cleanHit = await readVehicleCache(cleanStorage, '1001');
  assert.ok(cleanHit);
  assert.deepEqual(cleanHit.vehicles[0].function, { DRIVER_SEAT_HEAT: true, AC: false });
});
