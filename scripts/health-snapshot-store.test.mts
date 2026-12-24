/**
 * 车型体检快照存储与采集接线（Issue #20 · W2）单测。
 *
 * 注入假存储 / 假时钟 / 假原生环，不加载 RN；覆盖 Spec §7.1 的 store 清单：
 * 分桶互不串与无明文 VIN、盐重启稳定、LRU 8 桶、90 天清理、观察者过滤与切车路由、
 * 500ms 去抖与强制 flush、写失败静默、keyMeta 白名单/节流/partial/失败、
 * 原生 BLE 环合并与 L1 脱敏、清空、四态提示判定、报告构建。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  __resetHealthSnapshotStoreForTest,
  __setHealthSnapshotStoreDepsForTest,
  buildHealthReport,
  captureNativeBleTrace,
  clearHealthSnapshots,
  debugAppendTrace,
  debugApplyTypeCodeOverride,
  flushHealthSnapshot,
  getHealthHintState,
  initHealthSnapshotCapture,
  probeUnsupportedKeyMeta,
  setActiveVehicle,
  setHealthSnapshotResetListener,
  type HealthSnapshotStoreDeps,
} from '../apps/mobile/src/core/health-snapshot-store.ts';
import {
  diagBleCapability,
  diagLog,
  diagRemoteCapabilities,
  diagStatusSchema,
  diagVehicleFunctions,
  redactor as diagRedactor,
} from '../apps/mobile/src/core/diag.ts';
import { KEY_META_PATHS, probeKeyMeta } from '../apps/mobile/src/core/key-meta-probe.ts';
import { StorageKey, healthSnapshotKey } from '../apps/mobile/src/core/storage-keys.ts';
import {
  HEALTH_BUCKET_MAX,
  HEALTH_CLOUD_TRACE_MAX_LINES,
  parseHealthSnapshot,
} from '../apps/mobile/src/core/health-snapshot.ts';
import { shortHash } from '../packages/protocol/src/diagnostic-log.ts';
import { cloudCapabilityLogLine, resolveCloudCapabilities } from '../packages/protocol/src/cloud-capability.ts';

const BASE = 1_700_000_000_000;
const VIN_A = 'L1N12345678901234';
const VIN_B = 'L1N99999999999999';
const VIN_FE = 'L1N0000000000FE001';
const DAY = 24 * 3600_000;

interface FakeStorage {
  map: Map<string, string>;
  setCalls: string[];
  removeCalls: string[];
  deps: HealthSnapshotStoreDeps;
}

function makeStorage(now: () => number, overrides: Partial<HealthSnapshotStoreDeps> = {}): FakeStorage {
  const map = new Map<string, string>();
  const setCalls: string[] = [];
  const removeCalls: string[] = [];
  const deps: HealthSnapshotStoreDeps = {
    storageGet: async (key) => map.get(key) ?? null,
    storageSet: async (key, value) => {
      setCalls.push(key);
      map.set(key, value);
    },
    storageRemove: async (key) => {
      removeCalls.push(key);
      map.delete(key);
    },
    recentBleDiag: async () => [],
    now,
    ...overrides,
  };
  return { map, setCalls, removeCalls, deps };
}

let clock = BASE;
const now = (): number => clock;

function setup(overrides: Partial<HealthSnapshotStoreDeps> = {}): FakeStorage {
  __resetHealthSnapshotStoreForTest();
  clock = BASE;
  const storage = makeStorage(now, overrides);
  __setHealthSnapshotStoreDepsForTest(storage.deps);
  return storage;
}

function bucketKeys(storage: FakeStorage): string[] {
  return [...storage.map.keys()].filter((key) => /^diag\.health\.[0-9a-f]{8}$/.test(key));
}

function bucketWrites(storage: FakeStorage): number {
  return storage.setCalls.filter((key) => /^diag\.health\.[0-9a-f]{8}$/.test(key)).length;
}

function snapshotOf(storage: FakeStorage, bucket: string) {
  const raw = storage.map.get(healthSnapshotKey(bucket)) ?? null;
  return parseHealthSnapshot(raw);
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function capDf(): void {
  diagBleCapability({
    typeCode: 'DF',
    bleKeyVersion: 2,
    bleMtu: 160,
    isSupportBleFindCar: false,
    isSupportMqttTrunk: false,
    tier: 'verified',
  });
}

function capFe(): void {
  diagBleCapability({
    typeCode: 'FE',
    bleKeyVersion: 3,
    bleMtu: 200,
    isSupportBleFindCar: true,
    isSupportMqttTrunk: true,
    tier: 'unsupported',
  });
}

test('按桶持久化：两车互不串、桶键与 JSON 无明文 VIN、盐重启后稳定', async () => {
  const storage = setup();
  initHealthSnapshotCapture();
  setActiveVehicle(VIN_A);
  capDf();
  diagLog('cloudcap type=DF src=test seatHeat=1');
  await flushHealthSnapshot();

  const salt = storage.map.get(StorageKey.healthSnapshotSalt);
  assert.ok(salt && /^[0-9a-f]{32}$/.test(salt), 'install salt 应为 32 位 hex');
  const bucketA = shortHash(salt!, VIN_A.toLowerCase());
  assert.equal(bucketKeys(storage).length, 1);
  assert.ok(storage.map.has(healthSnapshotKey(bucketA)));
  for (const [key, value] of storage.map) {
    assert.ok(!key.includes(VIN_A), `存储键含明文 VIN：${key}`);
    assert.ok(!value.includes(VIN_A), `存储值含明文 VIN：${key}`);
  }
  const snapA = snapshotOf(storage, bucketA);
  assert.equal(snapA?.typeCode, 'DF');
  assert.equal(snapA?.ble.cap?.tier, 'verified');
  assert.match(snapA?.cloud.cloudCap ?? '', /^cloudcap type=DF/);

  // 第二辆车：新行只归 B 的桶，A 桶不被污染。
  setActiveVehicle(VIN_B);
  capFe();
  await flushHealthSnapshot();
  const bucketB = shortHash(salt!, VIN_B.toLowerCase());
  assert.notEqual(bucketA, bucketB);
  assert.equal(bucketKeys(storage).length, 2);
  const snapB = snapshotOf(storage, bucketB);
  assert.equal(snapB?.typeCode, 'FE');
  assert.equal(snapB?.ble.cap?.tier, 'unsupported');
  const snapAAfter = snapshotOf(storage, bucketA);
  assert.equal(snapAAfter?.typeCode, 'DF');
  assert.equal(snapAAfter?.ble.cap?.typeCode, 'DF');
  assert.ok(!(storage.map.get(healthSnapshotKey(bucketB)) ?? '').includes(VIN_B));

  // 模拟重启：清空内存态、读同一份假存储 → 盐稳定、桶 id 稳定、旧数据可读回。
  __resetHealthSnapshotStoreForTest();
  __setHealthSnapshotStoreDepsForTest(storage.deps);
  initHealthSnapshotCapture();
  setActiveVehicle(VIN_A);
  diagLog('ctl cmd=1 ack=200 msgId=0x70 controlId=- controlState=-');
  await flushHealthSnapshot();
  assert.equal(storage.map.get(StorageKey.healthSnapshotSalt), salt);
  const snapARestart = snapshotOf(storage, bucketA);
  assert.equal(snapARestart?.typeCode, 'DF');
  assert.equal(snapARestart?.ble.trace.length, 1);
  assert.match(snapARestart?.ble.trace[0].line ?? '', /^ctl cmd=1 ack=200/);
});

test('LRU ≤ 8 桶：写入第 9 个桶时淘汰最旧并删存储键', async () => {
  const storage = setup();
  initHealthSnapshotCapture();
  const vins = Array.from({ length: 9 }, (_, i) => `L1N000000000000${String(i).padStart(2, '0')}`);
  for (let i = 0; i < vins.length; i += 1) {
    clock += 1000;
    setActiveVehicle(vins[i]);
    diagLog('cloudcap type=DF src=lru seatHeat=1');
    await flushHealthSnapshot();
  }
  const salt = storage.map.get(StorageKey.healthSnapshotSalt)!;
  assert.equal(bucketKeys(storage).length, HEALTH_BUCKET_MAX);
  const oldest = shortHash(salt, vins[0].toLowerCase());
  assert.equal(storage.map.has(healthSnapshotKey(oldest)), false, '最旧的桶应被淘汰');
  const index = JSON.parse(storage.map.get(StorageKey.healthSnapshotIndex) ?? '[]');
  assert.equal(index.length, HEALTH_BUCKET_MAX);
  assert.ok(!index.some((entry: { bucket: string }) => entry.bucket === oldest));
  // 最新桶仍在。
  const newest = shortHash(salt, vins[8].toLowerCase());
  assert.ok(storage.map.has(healthSnapshotKey(newest)));
});

test('90 天清理：初始化时删除过期桶并保留新鲜桶', async () => {
  __resetHealthSnapshotStoreForTest();
  clock = BASE;
  const storage = makeStorage(now);
  const salt = 'a'.repeat(32);
  const oldBucket = shortHash(salt, VIN_A.toLowerCase());
  const freshBucket = shortHash(salt, VIN_B.toLowerCase());
  storage.map.set(StorageKey.healthSnapshotSalt, salt);
  storage.map.set(
    healthSnapshotKey(oldBucket),
    JSON.stringify({
      v: 1,
      bucket: oldBucket,
      updatedAt: BASE - 91 * DAY,
      typeCode: 'DF',
      cloud: {},
      ble: { trace: [] },
      cloudTrace: [],
    }),
  );
  storage.map.set(
    healthSnapshotKey(freshBucket),
    JSON.stringify({
      v: 1,
      bucket: freshBucket,
      updatedAt: BASE - 1000,
      typeCode: 'DF',
      cloud: {},
      ble: { trace: [] },
      cloudTrace: [],
    }),
  );
  storage.map.set(
    StorageKey.healthSnapshotIndex,
    JSON.stringify([
      { bucket: oldBucket, updatedAt: BASE - 91 * DAY },
      { bucket: freshBucket, updatedAt: BASE - 1000 },
    ]),
  );
  __setHealthSnapshotStoreDepsForTest(storage.deps);
  initHealthSnapshotCapture();
  await flushHealthSnapshot();
  assert.equal(storage.map.has(healthSnapshotKey(oldBucket)), false, '超过 90 天的桶应被清理');
  assert.equal(storage.map.has(healthSnapshotKey(freshBucket)), true);
  const index = JSON.parse(storage.map.get(StorageKey.healthSnapshotIndex) ?? '[]');
  assert.deepEqual(index.map((e: { bucket: string }) => e.bucket), [freshBucket]);
});

test('观察者过滤：只处理白名单前缀，切车后新行归新车', async () => {
  const storage = setup();
  initHealthSnapshotCapture();
  setActiveVehicle(VIN_A);
  // 非白名单前缀：prepare / switch / vehiclelist 一律忽略（不建桶、不落盘）。
  diagLog('prepare phase=connect vin=3f9a1c02');
  diagLog('switch from=3f9a1c02 to=3f9a1c02');
  diagLog('vehiclelist count=1 typeCodes=DF');
  await flushHealthSnapshot();
  assert.equal(bucketKeys(storage).length, 0);

  diagLog('ctl cmd=1 ack=200 msgId=0x70 controlId=- controlState=-');
  await flushHealthSnapshot();
  const salt = storage.map.get(StorageKey.healthSnapshotSalt)!;
  const bucketA = shortHash(salt, VIN_A.toLowerCase());
  const snapA = snapshotOf(storage, bucketA);
  assert.equal(snapA?.ble.trace.length, 1);
  assert.equal(snapA?.cloudTrace.length, 0);

  // 切到 B：新行归 B；A 不再变化。
  setActiveVehicle(VIN_B);
  diagLog('cloudcmd cap=hvac cmd=hvac.on st=3 ct=16 cv=1 mode=- zone=- src=cloud ref=5d0c1a2b');
  await flushHealthSnapshot();
  const bucketB = shortHash(salt, VIN_B.toLowerCase());
  const snapB = snapshotOf(storage, bucketB);
  assert.equal(snapB?.cloudTrace.length, 1);
  assert.equal(snapB?.ble.trace.length, 0);
  const snapA2 = snapshotOf(storage, bucketA);
  assert.equal(snapA2?.ble.trace.length, 1);
  assert.equal(snapA2?.cloudTrace.length, 0);
});

test('去抖合并：连续 10 行只落盘一次；flush 立即落盘且取消待触发定时器', async () => {
  const storage = setup();
  initHealthSnapshotCapture();
  setActiveVehicle(VIN_A);
  for (let i = 0; i < 10; i += 1) {
    diagLog(`ctl cmd=${i} ack=200 msgId=0x70 controlId=- controlState=-`);
  }
  await delay(20);
  assert.equal(bucketWrites(storage), 0, '去抖窗口内不应落盘');
  await delay(650);
  assert.equal(bucketWrites(storage), 1, '连续 10 行应只触发 1 次落盘');
  const salt = storage.map.get(StorageKey.healthSnapshotSalt)!;
  const bucketA = shortHash(salt, VIN_A.toLowerCase());
  const snap = snapshotOf(storage, bucketA);
  assert.equal(snap?.ble.trace.length, 10);

  // 强制 flush 立即落盘。
  diagLog('ctl cmd=99 ack=200 msgId=0x70 controlId=- controlState=-');
  await flushHealthSnapshot();
  assert.equal(bucketWrites(storage), 2, 'flushHealthSnapshot 应立即落盘');
  await delay(600);
  assert.equal(bucketWrites(storage), 2, 'flush 后旧定时器不得再次落盘');
});

test('写失败静默：不抛错，内存态仍可判定提示并生成报告', async () => {
  __resetHealthSnapshotStoreForTest();
  clock = BASE;
  const map = new Map<string, string>();
  const deps: HealthSnapshotStoreDeps = {
    storageGet: async (key) => map.get(key) ?? null,
    storageSet: async () => {
      throw new Error('storage unavailable');
    },
    storageRemove: async () => {
      throw new Error('storage unavailable');
    },
    recentBleDiag: async () => [],
    now,
  };
  __setHealthSnapshotStoreDepsForTest(deps);
  initHealthSnapshotCapture();
  setActiveVehicle(VIN_A);
  diagLog('cloudcap type=DF src=test seatHeat=1');
  await flushHealthSnapshot();
  assert.equal(await getHealthHintState(VIN_A, 'DF'), 'cloudOnly');
  const report = await buildHealthReport({
    vin: VIN_A,
    typeCode: 'DF',
    modelName: 'P5',
    appVersion: '0.19.0',
    appVersionCode: 10639,
  });
  assert.match(report, /=== 小鹏友 · 车型体检报告 v1 ===/);
  assert.match(report, /cloudcap type=DF/);
  assert.ok(!report.includes(VIN_A), '报告不得含明文 VIN');
});

test('keyMeta：仅调 3 个只读白名单路径、无原始值落盘、节流 24h/6h、partial/失败静默', async () => {
  const storage = setup();
  initHealthSnapshotCapture();
  const requested: string[] = [];
  const fixtures: Record<string, unknown> = {
    [KEY_META_PATHS[0]]: { hasBleKey: false, hasNfcPhoneKey: true },
    [KEY_META_PATHS[1]]: {
      cardList: [
        {
          cardNo: 'CARD-RAW-1234567890',
          status: 1,
          nickName: '昵称原文',
          deviceId: 'DEV-RAW-0001',
          userId: 'UID-RAW-0002',
          shareFrom: 'SHARE-RAW-0003',
          vin: VIN_FE,
          effectiveTime: 111,
          validTime: 222,
          cardType: 3,
          createTime: 333,
          updateTime: 444,
          channel: 'app',
          protocol: 2,
        },
      ],
    },
    [KEY_META_PATHS[2]]: {
      hv: '3.1',
      macAddress: 'AA:BB:CC:DD:EE:FF',
      partNo: 'PART-RAW-9999',
      slaveMacList: [{ mac: 'AA:BB:CC:DD:EE:11' }],
      uid: 25400867,
      vin: VIN_FE,
    },
  };
  const call = async (path: string): Promise<unknown> => {
    requested.push(path);
    return fixtures[path];
  };

  // 支持态车型直接跳过（不发起任何请求）。
  await probeUnsupportedKeyMeta(VIN_A, 'DF', call);
  assert.equal(requested.length, 0);

  await probeUnsupportedKeyMeta(VIN_FE, 'FE', call);
  assert.equal(requested.length, 3);
  assert.ok(requested.every((path) => (KEY_META_PATHS as readonly string[]).includes(path)));
  assert.deepEqual(new Set(requested), new Set(KEY_META_PATHS));
  for (const forbidden of ['ble/create', 'ble/activate', 'getXpKeyAuthData', 'getVerifyCode']) {
    assert.ok(requested.every((path) => !path.includes(forbidden)), `请求命中禁止路径 ${forbidden}`);
  }
  await flushHealthSnapshot();

  const salt = storage.map.get(StorageKey.healthSnapshotSalt)!;
  const bucketFe = shortHash(salt, VIN_FE.toLowerCase());
  const rawJson = storage.map.get(healthSnapshotKey(bucketFe)) ?? '';
  for (const raw of [
    'CARD-RAW-1234567890',
    '昵称原文',
    'DEV-RAW-0001',
    'UID-RAW-0002',
    'SHARE-RAW-0003',
    'AA:BB:CC:DD:EE:FF',
    'PART-RAW-9999',
    VIN_FE,
  ]) {
    assert.ok(!rawJson.includes(raw), `快照 JSON 泄漏原始值「${raw}」`);
  }
  const snap = snapshotOf(storage, bucketFe);
  assert.equal(snap?.cloud.keyMeta?.result, 'ok');
  assert.equal(snap?.cloud.keyMeta?.createCheck?.hasNfcPhoneKey, true);
  assert.equal(snap?.cloud.keyMeta?.cardInfo?.cardCount, 1);
  assert.match(snap?.cloud.keyMeta?.bleInfo?.macHash ?? '', /^[0-9a-f]{8}$/);
  // P1-2：哈希必须基于安装级盐（而非固定盐 keymeta），MAC 归一后哈希。
  assert.equal(
    snap?.cloud.keyMeta?.bleInfo?.macHash,
    shortHash(salt, 'aabbccddeeff'),
    'macHash 应基于安装级盐与归一化 MAC',
  );
  assert.notEqual(
    snap?.cloud.keyMeta?.bleInfo?.macHash,
    shortHash('keymeta', 'aabbccddeeff'),
    '不得再使用固定盐 keymeta',
  );
  assert.equal(
    snap?.cloud.keyMeta?.cardInfo?.cardNoHashes[0],
    shortHash(salt, 'CARD-RAW-1234567890'),
    'cardNo 哈希应基于安装级盐',
  );
  assert.equal(snap?.typeCode, 'FE');

  // 节流：1h 内不重复请求（ok 结果 TTL 24h）。
  clock = BASE + 3600_000;
  const afterFirst = requested.length;
  await probeUnsupportedKeyMeta(VIN_FE, 'FE', call);
  assert.equal(requested.length, afterFirst, '24h 节流窗口内不应再次请求');

  // 超过 24h 后重新探测。
  clock = BASE + 25 * 3600_000;
  await probeUnsupportedKeyMeta(VIN_FE, 'FE', call);
  assert.equal(requested.length, afterFirst + 3, '超过 24h 应重新探测');

  // partial：getBleInfo 失败不影响另外两路，记录 result:'partial'。
  const storage2 = setup();
  initHealthSnapshotCapture();
  const partialCalls: string[] = [];
  const partialCall = async (path: string): Promise<unknown> => {
    partialCalls.push(path);
    if (path === KEY_META_PATHS[2]) throw new Error('ble info down');
    return fixtures[path];
  };
  await probeUnsupportedKeyMeta(VIN_FE, 'FE', partialCall);
  await flushHealthSnapshot();
  const salt2 = storage2.map.get(StorageKey.healthSnapshotSalt)!;
  const snap2 = snapshotOf(storage2, shortHash(salt2, VIN_FE.toLowerCase()));
  assert.equal(snap2?.cloud.keyMeta?.result, 'partial');
  assert.ok(snap2?.cloud.keyMeta?.createCheck);
  assert.equal(snap2?.cloud.keyMeta?.bleInfo, undefined);

  // 全失败：静默记录 result:'error'，不抛；6h 内不重试。
  const storage3 = setup();
  initHealthSnapshotCapture();
  let failingCalls = 0;
  const failingCall = async (): Promise<unknown> => {
    failingCalls += 1;
    throw new Error('offline');
  };
  await probeUnsupportedKeyMeta(VIN_FE, 'FE', failingCall);
  await flushHealthSnapshot();
  const salt3 = storage3.map.get(StorageKey.healthSnapshotSalt)!;
  const snap3 = snapshotOf(storage3, shortHash(salt3, VIN_FE.toLowerCase()));
  assert.equal(snap3?.cloud.keyMeta?.result, 'error');
  assert.equal(failingCalls, 3);
  clock = BASE + 3600_000;
  await probeUnsupportedKeyMeta(VIN_FE, 'FE', failingCall);
  assert.equal(failingCalls, 3, '失败后 6h 内不应重试');
  clock = BASE + 7 * 3600_000;
  await probeUnsupportedKeyMeta(VIN_FE, 'FE', failingCall);
  assert.equal(failingCalls, 6, '失败超过 6h 应重试');
});

test('probeKeyMeta：超时/异常静默返回 null', async () => {
  const startedAt = Date.now();
  const hash = (value: string): string => shortHash('test-salt', value);
  const timedOut = await probeKeyMeta(() => new Promise(() => {}), VIN_FE, hash, 30);
  assert.equal(timedOut, null);
  assert.ok(Date.now() - startedAt < 1000, '超时应快速返回');
  const failed = await probeKeyMeta(async () => {
    throw new Error('boom');
  }, VIN_FE, hash, 30);
  assert.equal(failed, null);
});

test('captureNativeBleTrace：原生环行并入 trace 且先经 JS 脱敏；debugAppendTrace 仅 __DEV__', async () => {
  const storage = setup({
    recentBleDiag: async () => [
      'gatt services=3 mtu=160 cccd=indicate',
      `ble auth stage=car_n ok=true raw=0x1 vin=${VIN_A} mac=AA:BB:CC:DD:EE:FF`,
      'msgid new=0x1a2b seen=0',
    ],
  });
  initHealthSnapshotCapture();
  setActiveVehicle(VIN_A);
  await captureNativeBleTrace(VIN_A);
  await flushHealthSnapshot();
  const salt = storage.map.get(StorageKey.healthSnapshotSalt)!;
  const bucketA = shortHash(salt, VIN_A.toLowerCase());
  const rawJson = storage.map.get(healthSnapshotKey(bucketA)) ?? '';
  assert.ok(!rawJson.includes(VIN_A), '原生环原始 VIN 不得落盘');
  assert.ok(!rawJson.includes('AA:BB:CC:DD:EE:FF'), '原生环原始 MAC 不得落盘');
  const snap = snapshotOf(storage, bucketA);
  assert.equal(snap?.ble.trace.length, 3);
  assert.equal(snap?.ble.trace[0].line, 'ble gatt services=3 mtu=160 cccd=indicate');
  assert.match(snap?.ble.trace[1].line ?? '', /^ble auth stage=car_n/);
  assert.equal(await getHealthHintState(VIN_A, 'DF'), 'cloudAndBle');

  // debugAppendTrace：非 __DEV__ 不写入；__DEV__ 下写入固定 ctl 行。
  const g = globalThis as { __DEV__?: boolean };
  const previousDev = g.__DEV__;
  try {
    g.__DEV__ = false;
    await debugAppendTrace(VIN_B);
    await flushHealthSnapshot();
    const bucketB = shortHash(salt, VIN_B.toLowerCase());
    assert.equal(snapshotOf(storage, bucketB), null);
    g.__DEV__ = true;
    await debugAppendTrace(VIN_B);
    await flushHealthSnapshot();
    const snapB = snapshotOf(storage, bucketB);
    assert.equal(snapB?.ble.trace.length, 1);
    assert.match(snapB?.ble.trace[0].line ?? '', /^ctl cmd=1 ack=200/);
  } finally {
    if (previousDev === undefined) delete g.__DEV__;
    else g.__DEV__ = previousDev;
  }
});

test('清空/登出：clearHealthSnapshots 删除全部桶、索引与盐', async () => {
  const storage = setup();
  initHealthSnapshotCapture();
  setActiveVehicle(VIN_A);
  capDf();
  diagLog('cloudcap type=DF src=test seatHeat=1');
  await flushHealthSnapshot();
  assert.ok(bucketKeys(storage).length > 0);
  setActiveVehicle(null);
  await clearHealthSnapshots();
  const remaining = [...storage.map.keys()].filter((key) => key.startsWith('diag.health'));
  assert.deepEqual(remaining, [], `清空后仍有残留键：${remaining.join(',')}`);
  assert.ok(storage.removeCalls.some((key) => key === StorageKey.healthSnapshotIndex));
});

test('四态提示判定：none / cloudOnly / cloudAndBle / unsupported', async () => {
  const storage = setup();
  initHealthSnapshotCapture();
  setActiveVehicle(VIN_A);
  await flushHealthSnapshot();
  assert.equal(await getHealthHintState(VIN_A, 'DF'), 'none');
  assert.equal(await getHealthHintState('', 'DF'), 'none');

  diagLog('cloudcap type=DF src=test seatHeat=1');
  await flushHealthSnapshot();
  assert.equal(await getHealthHintState(VIN_A, 'DF'), 'cloudOnly');

  diagLog('ctl cmd=1 ack=200 msgId=0x70 controlId=- controlState=-');
  await flushHealthSnapshot();
  assert.equal(await getHealthHintState(VIN_A, 'DF'), 'cloudAndBle');

  // unsupported：无 cap 无云快照 → none；写入 cap 后 → unsupported。
  setActiveVehicle(VIN_FE);
  await flushHealthSnapshot();
  assert.equal(await getHealthHintState(VIN_FE, 'FE'), 'none');
  capFe();
  await flushHealthSnapshot();
  assert.equal(await getHealthHintState(VIN_FE, 'FE'), 'unsupported');
  assert.ok(storage.map.has(healthSnapshotKey(shortHash(
    storage.map.get(StorageKey.healthSnapshotSalt)!,
    VIN_FE.toLowerCase(),
  ))));
});

test('buildHealthReport：含报告头/车型/remotecap/ble cap/trace 且 ≤4000', async () => {
  const storage = setup();
  initHealthSnapshotCapture();
  setActiveVehicle(VIN_A);
  capDf();
  diagLog('vehiclefunctions vin=3f9a1c02 type=DF total=2 ::AUTO_HOLD=1 DOOR=0');
  diagLog('remotecap vin=3f9a1c02 result=ok count=2 keys=AUTO_PARK,LOCK');
  diagLog('ctl cmd=1 ack=200 msgId=0x70 controlId=- controlState=-');
  await flushHealthSnapshot();
  const report = await buildHealthReport({
    vin: VIN_A,
    typeCode: 'DF',
    modelName: 'P5',
    appVersion: '0.19.0',
    appVersionCode: 10639,
  });
  assert.match(report, /=== 小鹏友 · 车型体检报告 v1 ===/);
  assert.match(report, /app: v0\.19\.0 \(10639\)/);
  assert.match(report, /car: P5 \(DF\)/);
  assert.match(report, /\[cloud\]/);
  assert.match(report, /vehiclefunctions type=DF total=2 on=1 ::AUTO_HOLD/);
  assert.match(report, /remotecap vin=[0-9a-f]{8} result=ok count=2 keys=AUTO_PARK,LOCK/);
  assert.match(report, /\[ble\]/);
  assert.match(report, /cap typeCode=DF bleKeyVersion=2 mtu=160/);
  assert.match(report, /trace \(1\):/);
  assert.ok(report.length <= 4000);
  assert.ok(!report.includes(VIN_A), '报告不得含明文 VIN');
  assert.ok(!storage.map.get(healthSnapshotKey(shortHash(
    storage.map.get(StorageKey.healthSnapshotSalt)!,
    VIN_A.toLowerCase(),
  )))!.includes(VIN_A));
});

test('空态判定：remotecap error 不算云端内容，ok 且有有效内容才算', async () => {
  const storage = setup();
  initHealthSnapshotCapture();
  setActiveVehicle(VIN_A);
  diagLog('remotecap vin=3f9a1c02 result=error code=-');
  await flushHealthSnapshot();
  assert.equal(await getHealthHintState(VIN_A, 'DF'), 'none', 'remotecap error 不得绕过空态保护');

  diagLog('remotecap vin=3f9a1c02 result=ok count=0 keys=-');
  await flushHealthSnapshot();
  assert.equal(await getHealthHintState(VIN_A, 'DF'), 'none', 'ok 但无有效内容不算云端内容');

  diagLog('remotecap vin=3f9a1c02 result=ok count=2 keys=AUTO_PARK,LOCK');
  await flushHealthSnapshot();
  assert.equal(await getHealthHintState(VIN_A, 'DF'), 'cloudOnly');

  // keyMeta 失败同样不算云端内容：unsupported 无 cap 时应为 none。
  setActiveVehicle(VIN_FE);
  diagLog('remotecap vin=3f9a1c02 result=error code=-');
  await probeUnsupportedKeyMeta(VIN_FE, 'FE', async () => {
    throw new Error('offline');
  });
  await flushHealthSnapshot();
  assert.equal(await getHealthHintState(VIN_FE, 'FE'), 'none');
});

test('原生 BLE 环增量合并：同一明细只入快照一次，不挤出 ctl，clear 后不串车', async () => {
  let entries: Array<{ seq: number; line: string }> = [
    { seq: 1, line: 'gatt services=3 mtu=160 cccd=indicate' },
    { seq: 2, line: 'auth stage=car_n ok=true authState=- failedReason=-' },
  ];
  let clearBleCalls = 0;
  const storage = setup({
    recentBleDiagSince: async (cursor) => {
      const fresh = entries.filter((entry) => entry.seq > cursor);
      return {
        seq: fresh.length > 0 ? fresh[fresh.length - 1].seq : cursor,
        lines: fresh.map((entry) => entry.line),
      };
    },
    clearBleDiag: async () => {
      clearBleCalls += 1;
      entries = [];
    },
  });
  initHealthSnapshotCapture();
  setActiveVehicle(VIN_A);
  // setActiveVehicle 会串行清一次原生环（防旧车残留），等清环完成后再注入测试数据。
  await delay(0);
  entries = [
    { seq: 1, line: 'gatt services=3 mtu=160 cccd=indicate' },
    { seq: 2, line: 'auth stage=car_n ok=true authState=- failedReason=-' },
  ];
  diagLog('ctl cmd=1 ack=200 msgId=0x70 controlId=- controlState=-');
  await captureNativeBleTrace(VIN_A);
  await captureNativeBleTrace(VIN_A);
  await flushHealthSnapshot();
  const salt = storage.map.get(StorageKey.healthSnapshotSalt)!;
  const bucketA = shortHash(salt, VIN_A.toLowerCase());
  let snap = snapshotOf(storage, bucketA);
  assert.equal(snap?.ble.trace.length, 3, 'ctl + 两条原生明细，不得重复');
  assert.equal(snap?.ble.trace.filter((l) => l.line.includes('gatt')).length, 1);

  entries.push({ seq: 3, line: 'msgid new=0x1a2b seen=0' });
  await captureNativeBleTrace(VIN_A);
  await flushHealthSnapshot();
  snap = snapshotOf(storage, bucketA);
  assert.equal(snap?.ble.trace.length, 4);
  assert.ok(snap?.ble.trace.some((l) => l.line.startsWith('ctl ')), 'ctl 不应被原生明细挤出');
  assert.equal(snap?.ble.trace.filter((l) => l.line.includes('msgid')).length, 1);

  const clearCallsBefore = clearBleCalls;
  await clearHealthSnapshots();
  assert.equal(clearBleCalls, clearCallsBefore + 1, 'clear 应清空原生环');
  setActiveVehicle(VIN_B);
  await delay(0);
  entries = [{ seq: 4, line: 'gatt services=1 mtu=200 cccd=fail' }];
  await captureNativeBleTrace(VIN_B);
  await flushHealthSnapshot();
  const salt2 = storage.map.get(StorageKey.healthSnapshotSalt)!;
  const bucketB = shortHash(salt2, VIN_B.toLowerCase());
  const snapB = snapshotOf(storage, bucketB);
  assert.equal(snapB?.ble.trace.length, 1, 'clear 后新桶只收新行');
  assert.match(snapB?.ble.trace[0].line ?? '', /gatt services=1/);
  assert.equal(snapshotOf(storage, bucketA), null, 'clear 后旧桶不得残留');
});

test('pendingActive：activeBucket 未就绪时的诊断行在 flush 时回放落盘', async () => {
  let releaseSalt!: () => void;
  const saltGate = new Promise<void>((resolve) => {
    releaseSalt = resolve;
  });
  const map = new Map<string, string>();
  const deps: HealthSnapshotStoreDeps = {
    storageGet: async (key) => {
      if (key === StorageKey.healthSnapshotSalt) await saltGate;
      return map.get(key) ?? null;
    },
    storageSet: async (key, value) => {
      map.set(key, value);
    },
    storageRemove: async (key) => {
      map.delete(key);
    },
    recentBleDiag: async () => [],
    now,
  };
  __resetHealthSnapshotStoreForTest();
  clock = BASE;
  __setHealthSnapshotStoreDepsForTest(deps);
  initHealthSnapshotCapture();
  setActiveVehicle(VIN_A);
  diagLog('ctl cmd=1 ack=200 msgId=0x70 controlId=- controlState=-');
  releaseSalt();
  await flushHealthSnapshot();
  const salt = map.get(StorageKey.healthSnapshotSalt)!;
  const bucketA = shortHash(salt, VIN_A.toLowerCase());
  const snapA = parseHealthSnapshot(map.get(healthSnapshotKey(bucketA)) ?? null);
  assert.equal(snapA?.ble.trace.length, 1, 'pendingActive 行必须在 flush 时回放');
  assert.match(snapA?.ble.trace[0].line ?? '', /^ctl cmd=1/);
});

test('A→B 快切车：旧 vin 解析不卡死新 vin，新行只归 B', async () => {
  const storage = setup();
  initHealthSnapshotCapture();
  setActiveVehicle(VIN_A);
  diagLog('ctl cmd=1 ack=200 msgId=0x70 controlId=- controlState=-');
  setActiveVehicle(VIN_B);
  diagLog('cloudcmd cap=hvac cmd=hvac.on st=3 ct=16 cv=1 mode=- zone=- src=cloud ref=5d0c1a2b');
  await flushHealthSnapshot();
  const salt = storage.map.get(StorageKey.healthSnapshotSalt)!;
  const bucketA = shortHash(salt, VIN_A.toLowerCase());
  const bucketB = shortHash(salt, VIN_B.toLowerCase());
  const snapB = snapshotOf(storage, bucketB);
  assert.equal(snapB?.cloudTrace.length, 1, 'B 的 activeBucket 应正确解析并回放');
  assert.equal(snapB?.ble.trace.length, 0, 'A 的 pending 行不得串到 B');
  assert.equal(snapshotOf(storage, bucketA), null, 'A 桶不应有内容');
});

test('串行队列：clear 排在在途 capture/keyMeta 之后先等其落定再清空，旧桶清干净，clear 之后写入进新盐桶', async () => {
  let releaseBatch!: () => void;
  let releaseCall!: () => void;
  const batchGate = new Promise<void>((resolve) => {
    releaseBatch = resolve;
  });
  const callGate = new Promise<void>((resolve) => {
    releaseCall = resolve;
  });
  let batchSeq = 1;
  let clearBleCalls = 0;
  const storage = setup({
    recentBleDiagSince: async () => {
      await batchGate;
      return { seq: batchSeq, lines: ['gatt services=3 mtu=160 cccd=indicate'] };
    },
    clearBleDiag: async () => {
      clearBleCalls += 1;
    },
  });
  initHealthSnapshotCapture();
  setActiveVehicle(VIN_A);
  await flushHealthSnapshot();

  // 在途 capture/keyMeta 排在 clear 之前：队列让它们先完整落定（写旧桶），随后 clear 把它
  // 连盘一起清掉——旧桶绝不在 clear 之后复活。
  const pTrace = captureNativeBleTrace(VIN_A);
  const pMeta = probeUnsupportedKeyMeta(VIN_FE, 'FE', async (path) => {
    await callGate;
    if (path === KEY_META_PATHS[0]) return { hasBleKey: false, hasNfcPhoneKey: false };
    if (path === KEY_META_PATHS[1]) return { cardList: [] };
    return { slaveMacList: [] };
  });
  const pClear = clearHealthSnapshots();
  const clearCallsBefore = clearBleCalls;
  await delay(10);
  // clear 排在两个在途任务之后：它们还没放行，clear 不得提前执行（唯一队列严格串行）。
  assert.equal(clearBleCalls, clearCallsBefore, 'clear 必须排在在途 capture/probe 之后');
  releaseBatch();
  releaseCall();
  await Promise.all([pTrace, pMeta, pClear]);
  assert.ok(clearBleCalls >= clearCallsBefore + 1, 'clear 应清空原生环');
  assert.equal(bucketKeys(storage).length, 0, 'clear 之前的写入必须被清干净');

  // clear 之后的写入用新盐建新桶，不与任何旧桶混。
  const saltBefore = storage.map.get(StorageKey.healthSnapshotSalt);
  batchSeq = 2;
  await captureNativeBleTrace(VIN_A);
  await flushHealthSnapshot();
  const saltAfter = storage.map.get(StorageKey.healthSnapshotSalt)!;
  assert.ok(saltAfter && /^[0-9a-f]{32}$/.test(saltAfter), 'clear 后新盐应为 32 位 hex');
  assert.notEqual(saltAfter, saltBefore, 'clear 后不得复用旧盐');
  const snapA = snapshotOf(storage, shortHash(saltAfter, VIN_A.toLowerCase()));
  assert.equal(snapA?.ble.trace.length, 1, 'clear 之后的 capture 只收新行');
  assert.match(snapA?.ble.trace[0].line ?? '', /gatt/);
});

test('keyMeta inflight 去重：同一 bucket 并发探测只发 3 次请求', async () => {
  setup();
  initHealthSnapshotCapture();
  let calls = 0;
  const call = async (path: string): Promise<unknown> => {
    calls += 1;
    await delay(20);
    if (path === KEY_META_PATHS[0]) return { hasBleKey: false, hasNfcPhoneKey: false };
    if (path === KEY_META_PATHS[1]) return { cardList: [] };
    return { macAddress: 'AA:BB:CC:DD:EE:FF', slaveMacList: [] };
  };
  await Promise.all([
    probeUnsupportedKeyMeta(VIN_FE, 'FE', call),
    probeUnsupportedKeyMeta(VIN_FE, 'FE', call),
    probeUnsupportedKeyMeta(VIN_FE, 'FE', call),
  ]);
  assert.equal(calls, 3, '同一 bucket 并发探测应去重，不得并发 9 次');
  await flushHealthSnapshot();
});

test('flush 串行化：并发 flush 不丢 index 桶', async () => {
  let releaseIndex!: () => void;
  const indexGate = new Promise<void>((resolve) => {
    releaseIndex = resolve;
  });
  let gateArmed = false;
  const map = new Map<string, string>();
  const deps: HealthSnapshotStoreDeps = {
    storageGet: async (key) => map.get(key) ?? null,
    storageSet: async (key, value) => {
      if (gateArmed && key === StorageKey.healthSnapshotIndex) await indexGate;
      map.set(key, value);
    },
    storageRemove: async (key) => {
      map.delete(key);
    },
    recentBleDiag: async () => [],
    now,
  };
  __resetHealthSnapshotStoreForTest();
  clock = BASE;
  __setHealthSnapshotStoreDepsForTest(deps);
  initHealthSnapshotCapture();
  await flushHealthSnapshot();
  setActiveVehicle(VIN_A);
  diagLog('ctl cmd=1 ack=200 msgId=0x70 controlId=- controlState=-');
  gateArmed = true;
  const flushA = flushHealthSnapshot();
  await delay(10);
  setActiveVehicle(VIN_B);
  diagLog('ctl cmd=2 ack=200 msgId=0x70 controlId=- controlState=-');
  const flushB = flushHealthSnapshot();
  releaseIndex();
  await Promise.all([flushA, flushB]);
  const index = JSON.parse(map.get(StorageKey.healthSnapshotIndex) ?? '[]');
  const salt = map.get(StorageKey.healthSnapshotSalt)!;
  const bucketA = shortHash(salt, VIN_A.toLowerCase());
  const bucketB = shortHash(salt, VIN_B.toLowerCase());
  assert.deepEqual(
    new Set(index.map((entry: { bucket: string }) => entry.bucket)),
    new Set([bucketA, bucketB]),
    '并发 flush 后 index 不应丢桶',
  );
});

test('initHealthSnapshotCapture 幂等：重复调用只初始化一次', async () => {
  let indexReads = 0;
  const map = new Map<string, string>();
  const deps: HealthSnapshotStoreDeps = {
    storageGet: async (key) => {
      if (key === StorageKey.healthSnapshotIndex) indexReads += 1;
      return map.get(key) ?? null;
    },
    storageSet: async (key, value) => {
      map.set(key, value);
    },
    storageRemove: async (key) => {
      map.delete(key);
    },
    recentBleDiag: async () => [],
    now,
  };
  __resetHealthSnapshotStoreForTest();
  clock = BASE;
  __setHealthSnapshotStoreDepsForTest(deps);
  initHealthSnapshotCapture();
  initHealthSnapshotCapture();
  await flushHealthSnapshot();
  assert.equal(indexReads, 1, '重复 init 不应并发跑两次清理');
});

test('debugApplyTypeCodeOverride：调试切车型写 ble.cap/typeCode，零 BLE 动作；非 __DEV__ 无效', async () => {
  const storage = setup();
  initHealthSnapshotCapture();
  setActiveVehicle(VIN_FE);
  const g = globalThis as { __DEV__?: boolean };
  const previousDev = g.__DEV__;
  try {
    g.__DEV__ = true;
    await debugApplyTypeCodeOverride('FE');
    await flushHealthSnapshot();
    const salt = storage.map.get(StorageKey.healthSnapshotSalt)!;
    const bucket = shortHash(salt, VIN_FE.toLowerCase());
    const snap = snapshotOf(storage, bucket);
    assert.equal(snap?.typeCode, 'FE');
    assert.equal(snap?.ble.cap?.typeCode, 'FE');
    assert.equal(snap?.ble.cap?.bleKeyVersion, 3);
    assert.equal(snap?.ble.cap?.mtu, 200);
    assert.equal(snap?.ble.cap?.findCar, true);
    assert.equal(snap?.ble.cap?.mqttTrunk, true);
    assert.equal(snap?.ble.cap?.tier, 'unsupported');
    assert.equal(await getHealthHintState(VIN_FE, 'FE'), 'unsupported');

    // 未收录代号：bleKeyVersion/mtu null（渲染为 -），tier unsupported。
    await debugApplyTypeCodeOverride('DJ');
    await flushHealthSnapshot();
    const snap2 = snapshotOf(storage, bucket);
    assert.equal(snap2?.ble.cap?.bleKeyVersion, null);
    assert.equal(snap2?.ble.cap?.mtu, null);
    assert.equal(snap2?.ble.cap?.tier, 'unsupported');

    // 非 __DEV__ 不写。
    g.__DEV__ = false;
    await debugApplyTypeCodeOverride('DF');
    await flushHealthSnapshot();
    const snap3 = snapshotOf(storage, bucket);
    assert.equal(snap3?.ble.cap?.typeCode, 'DJ');
  } finally {
    if (previousDev === undefined) delete g.__DEV__;
    else g.__DEV__ = previousDev;
  }
});

test('队列交错：连续两次 clear 与 ensureSalt/loadIndex/hydrate/getHealthHintState/init/flush 并发调用不死锁，旧盐/旧桶不复活', async () => {
  const storage = setup();
  initHealthSnapshotCapture();
  setActiveVehicle(VIN_A);
  capDf();
  diagLog('cloudcap type=DF src=test seatHeat=1');
  await flushHealthSnapshot();
  const oldSalt = storage.map.get(StorageKey.healthSnapshotSalt)!;
  const oldBucket = shortHash(oldSalt, VIN_A.toLowerCase());
  assert.ok(storage.map.has(healthSnapshotKey(oldBucket)), '清空前应有旧桶');

  const g = globalThis as { __DEV__?: boolean };
  const previousDev = g.__DEV__;
  g.__DEV__ = true;
  try {
    // 同一批并发：两次连续 clear + 各种读/写/初始化/落盘全部排进同一条队列。
    // 若能返回即证明无自等死锁；顺序即入队顺序，两次 clear 天然串行。
    await Promise.all([
      clearHealthSnapshots(),
      getHealthHintState(VIN_A, 'DF'),
      initHealthSnapshotCapture(),
      flushHealthSnapshot(),
      clearHealthSnapshots(),
      debugAppendTrace(VIN_A),
      getHealthHintState(VIN_A, 'DF'),
      flushHealthSnapshot(),
    ]);
  } finally {
    if (previousDev === undefined) delete g.__DEV__;
    else g.__DEV__ = previousDev;
  }
  await flushHealthSnapshot();

  // 旧盐/旧桶绝不复活：两次 clear 各自删盐，最终盐是新生成的（或 debugAppendTrace 新建）。
  const saltAfter = storage.map.get(StorageKey.healthSnapshotSalt);
  assert.ok(saltAfter && /^[0-9a-f]{32}$/.test(saltAfter), '最终应存在 32 位 hex 盐');
  assert.notEqual(saltAfter, oldSalt, '旧盐不得保留或复活');
  assert.equal(
    storage.map.has(healthSnapshotKey(oldBucket)),
    false,
    '基于旧盐的旧桶不得复活',
  );
  // 队列不丢任务：任何残留桶都必须由当前盐派生，且入选索引。
  const index = JSON.parse(storage.map.get(StorageKey.healthSnapshotIndex) ?? '[]');
  const indexed = new Set(index.map((entry: { bucket: string }) => entry.bucket));
  for (const key of bucketKeys(storage)) {
    const bucket = key.slice('diag.health.'.length);
    assert.ok(indexed.has(bucket), `残留桶 ${bucket} 未进入索引（说明写到旧盐派生的桶或队列丢任务）`);
  }
});

test('并发清空串行化：第二次清空等待第一次完成', async () => {
  let releaseClear!: () => void;
  const clearGate = new Promise<void>((resolve) => {
    releaseClear = resolve;
  });
  let active = 0;
  let maxActive = 0;
  let clearCalls = 0;
  let gateArmed = false;
  const storage = setup({
    clearBleDiag: async () => {
      if (!gateArmed) return;
      clearCalls += 1;
      active += 1;
      maxActive = Math.max(maxActive, active);
      await clearGate;
      active -= 1;
    },
  });
  initHealthSnapshotCapture();
  setActiveVehicle(VIN_A);
  diagLog('ctl cmd=1 ack=200 msgId=0x70 controlId=- controlState=-');
  await flushHealthSnapshot();
  gateArmed = true;
  const p1 = clearHealthSnapshots();
  const p2 = clearHealthSnapshots();
  await delay(10);
  assert.equal(clearCalls, 1, '第二次清空必须等待第一次完成');
  releaseClear();
  await Promise.all([p1, p2]);
  assert.equal(clearCalls, 2);
  assert.equal(maxActive, 1, '并发清空不得重叠执行');
  const remaining = [...storage.map.keys()].filter((key) => key.startsWith('diag.health'));
  assert.deepEqual(remaining, []);
});

test('队列语义：clear 之前的在途 init/loadIndex 完整落定后被清空，旧桶/旧索引/旧盐不复活', async () => {
  const salt = 'b'.repeat(32);
  const oldBucket = shortHash(salt, VIN_A.toLowerCase());
  let releaseFirstIndex!: () => void;
  const firstIndexGate = new Promise<void>((resolve) => {
    releaseFirstIndex = resolve;
  });
  let indexReads = 0;
  const map = new Map<string, string>();
  map.set(StorageKey.healthSnapshotSalt, salt);
  map.set(
    healthSnapshotKey(oldBucket),
    JSON.stringify({
      v: 1,
      bucket: oldBucket,
      updatedAt: BASE,
      typeCode: 'DF',
      cloud: {},
      ble: { trace: [] },
      cloudTrace: [],
    }),
  );
  map.set(
    StorageKey.healthSnapshotIndex,
    JSON.stringify([{ bucket: oldBucket, updatedAt: BASE }]),
  );
  const deps: HealthSnapshotStoreDeps = {
    storageGet: async (key) => {
      if (key === StorageKey.healthSnapshotIndex) {
        indexReads += 1;
        if (indexReads === 1) await firstIndexGate;
      }
      return map.get(key) ?? null;
    },
    storageSet: async (key, value) => {
      map.set(key, value);
    },
    storageRemove: async (key) => {
      map.delete(key);
    },
    recentBleDiag: async () => [],
    now,
  };
  __resetHealthSnapshotStoreForTest();
  clock = BASE;
  __setHealthSnapshotStoreDepsForTest(deps);
  // 先启动 init：它的 loadIndex 卡在第一次 index 读取，排在 clear 之前。
  initHealthSnapshotCapture();
  await delay(5);
  assert.equal(indexReads, 1);
  // clear 入队（排在 init 之后）：必须先等在途 init/loadIndex 落定才执行，不会与其互等。
  const pClear = clearHealthSnapshots();
  await delay(5);
  // 队列严格串行：init 仍卡住时 clear 不会提前执行，旧索引尚未被删。
  assert.notEqual(map.get(StorageKey.healthSnapshotIndex), null, 'clear 不应在 init 落定前提前删旧索引');
  releaseFirstIndex();
  await pClear;
  // 在途 init 依旧索引完成清理后，clear 随后把旧桶/旧索引/旧盐全部删掉。
  assert.equal(map.has(healthSnapshotKey(oldBucket)), false, '旧桶应已删除');
  assert.ok(!map.has(StorageKey.healthSnapshotSalt), '旧盐应已删除');
  assert.ok(!map.has(StorageKey.healthSnapshotIndex), '旧索引应已删除');
  // 后续读盘从头开始（新盐 + 空索引），不读回旧索引。
  assert.equal(await getHealthHintState(VIN_A, 'DF'), 'none');
});

test('captureNativeBleTrace：A→B 切车后迟到调用不串车、不推 B 游标', async () => {
  let releaseA!: () => void;
  const aGate = new Promise<void>((resolve) => {
    releaseA = resolve;
  });
  const seenCursors: number[] = [];
  let phase: 'A' | 'B' = 'A';
  const storage = setup({
    recentBleDiagSince: async (cursor) => {
      seenCursors.push(cursor);
      if (phase === 'A') {
        await aGate;
        return { seq: 99, lines: ['gatt A-old mtu=160'] };
      }
      return { seq: cursor + 1, lines: ['gatt B-new mtu=200'] };
    },
  });
  initHealthSnapshotCapture();
  setActiveVehicle(VIN_A);
  const pA = captureNativeBleTrace(VIN_A);
  await delay(5);
  setActiveVehicle(VIN_B);
  phase = 'B';
  const pB = captureNativeBleTrace(VIN_B);
  releaseA();
  await Promise.all([pA, pB]);
  await flushHealthSnapshot();
  const salt = storage.map.get(StorageKey.healthSnapshotSalt)!;
  const bucketA = shortHash(salt, VIN_A.toLowerCase());
  const bucketB = shortHash(salt, VIN_B.toLowerCase());
  assert.equal(snapshotOf(storage, bucketA), null, 'A 迟到 capture 不得写 A 桶');
  const snapB = snapshotOf(storage, bucketB);
  assert.equal(snapB?.ble.trace.length, 1);
  assert.match(snapB?.ble.trace[0].line ?? '', /B-new/);
  assert.deepEqual(seenCursors, [0, 0], 'B 应从游标 0 开始，A 不得推走游标');
});

test('captureNativeBleTrace：并发调用串行化不重复入环', async () => {
  const entries = [
    { seq: 1, line: 'gatt services=3 mtu=160 cccd=indicate' },
    { seq: 2, line: 'auth stage=car_n ok=true authState=- failedReason=-' },
  ];
  const storage = setup({
    recentBleDiagSince: async (cursor) => {
      await delay(10);
      const fresh = entries.filter((entry) => entry.seq > cursor);
      return {
        seq: fresh.length > 0 ? fresh[fresh.length - 1].seq : cursor,
        lines: fresh.map((entry) => entry.line),
      };
    },
  });
  initHealthSnapshotCapture();
  setActiveVehicle(VIN_A);
  await Promise.all([captureNativeBleTrace(VIN_A), captureNativeBleTrace(VIN_A)]);
  await flushHealthSnapshot();
  const salt = storage.map.get(StorageKey.healthSnapshotSalt)!;
  const snap = snapshotOf(storage, shortHash(salt, VIN_A.toLowerCase()));
  assert.equal(snap?.ble.trace.length, 2, '并发 capture 不得重复入环');
  assert.equal(snap?.ble.trace.filter((l) => l.line.includes('gatt')).length, 1);
});

test('旧宿主全量接口：legacy 后缀去重避免重复入环', async () => {
  let windowLines = ['gatt services=3 mtu=160 cccd=indicate', 'auth stage=car_n ok=true'];
  const storage = setup({
    recentBleDiag: async () => [...windowLines],
  });
  initHealthSnapshotCapture();
  setActiveVehicle(VIN_A);
  await captureNativeBleTrace(VIN_A);
  await captureNativeBleTrace(VIN_A);
  await flushHealthSnapshot();
  const salt = storage.map.get(StorageKey.healthSnapshotSalt)!;
  const bucket = shortHash(salt, VIN_A.toLowerCase());
  let snap = snapshotOf(storage, bucket);
  assert.equal(snap?.ble.trace.length, 2, '同一窗口重复拉取不得重复入环');
  windowLines = ['auth stage=car_n ok=true', 'msgid new=0x1a2b seen=0'];
  await captureNativeBleTrace(VIN_A);
  await flushHealthSnapshot();
  snap = snapshotOf(storage, bucket);
  assert.equal(snap?.ble.trace.length, 3, '重叠后缀只取新增尾部');
});

test('flush 写盘期间新脏数据不被抹掉', async () => {
  let releaseBucketWrite!: () => void;
  const bucketWriteGate = new Promise<void>((resolve) => {
    releaseBucketWrite = resolve;
  });
  let gateArmed = false;
  let gateHit!: () => void;
  const hitPromise = new Promise<void>((resolve) => {
    gateHit = resolve;
  });
  const map = new Map<string, string>();
  const deps: HealthSnapshotStoreDeps = {
    storageGet: async (key) => map.get(key) ?? null,
    storageSet: async (key, value) => {
      if (gateArmed && /^diag\.health\.[0-9a-f]{8}$/.test(key)) {
        gateArmed = false;
        gateHit();
        await bucketWriteGate;
      }
      map.set(key, value);
    },
    storageRemove: async (key) => {
      map.delete(key);
    },
    recentBleDiag: async () => [],
    now,
  };
  __resetHealthSnapshotStoreForTest();
  clock = BASE;
  __setHealthSnapshotStoreDepsForTest(deps);
  initHealthSnapshotCapture();
  await flushHealthSnapshot();
  setActiveVehicle(VIN_A);
  diagLog('ctl cmd=1 ack=200 msgId=0x70 controlId=- controlState=-');
  gateArmed = true;
  const pFlush = flushHealthSnapshot();
  await hitPromise;
  clock += 10;
  diagLog('ctl cmd=2 ack=200 msgId=0x70 controlId=- controlState=-');
  releaseBucketWrite();
  await pFlush;
  await flushHealthSnapshot();
  const salt = map.get(StorageKey.healthSnapshotSalt)!;
  const bucket = shortHash(salt, VIN_A.toLowerCase());
  const snap = parseHealthSnapshot(map.get(healthSnapshotKey(bucket)) ?? null);
  assert.equal(snap?.ble.trace.length, 2, '写盘期间新增的脏行不得丢失');
  assert.match(snap?.ble.trace[1].line ?? '', /cmd=2/);
});

test('清空原子性：清空删键 await 期间并发 init/setActiveVehicle/hint/capture/append 全部排队等清空结束，旧盐/旧桶/旧索引不复活', async () => {
  const oldSalt = 'c'.repeat(32);
  const oldBucket = shortHash(oldSalt, VIN_A.toLowerCase());
  const map = new Map<string, string>();
  map.set(StorageKey.healthSnapshotSalt, oldSalt);
  map.set(
    healthSnapshotKey(oldBucket),
    JSON.stringify({
      v: 1,
      bucket: oldBucket,
      updatedAt: BASE,
      typeCode: 'DF',
      cloud: { cloudCap: 'cloudcap type=DF src=old seatHeat=1' },
      ble: { trace: [{ at: BASE, line: 'ctl cmd=7 ack=200 msgId=0x70 controlId=- controlState=-' }] },
      cloudTrace: [],
    }),
  );
  map.set(
    StorageKey.healthSnapshotIndex,
    JSON.stringify([{ bucket: oldBucket, updatedAt: BASE }]),
  );
  const getCalls: string[] = [];
  const setCalls: string[] = [];
  let releaseRemove!: () => void;
  const removeGate = new Promise<void>((resolve) => {
    releaseRemove = resolve;
  });
  let removeGateArmed = true;
  let removeHit!: () => void;
  const removeHitPromise = new Promise<void>((resolve) => {
    removeHit = resolve;
  });
  const deps: HealthSnapshotStoreDeps = {
    storageGet: async (key) => {
      getCalls.push(key);
      return map.get(key) ?? null;
    },
    storageSet: async (key, value) => {
      setCalls.push(key);
      map.set(key, value);
    },
    storageRemove: async (key) => {
      if (removeGateArmed && key === healthSnapshotKey(oldBucket)) {
        removeGateArmed = false;
        removeHit();
        await removeGate;
      }
      map.delete(key);
    },
    recentBleDiag: async () => [],
    recentBleDiagSince: async (cursor) => ({ seq: cursor, lines: [] }),
    clearBleDiag: async () => {},
    now,
  };
  __resetHealthSnapshotStoreForTest();
  clock = BASE;
  __setHealthSnapshotStoreDepsForTest(deps);
  const g = globalThis as { __DEV__?: boolean };
  const previousDev = g.__DEV__;
  g.__DEV__ = true;
  try {
    const pClear = clearHealthSnapshots();
    // clear 已在队列里：紧随其后的并发调用都被排在它之后，绝不会在清空删键窗口内读旧盘。
    initHealthSnapshotCapture();
    setActiveVehicle(VIN_A);
    const pHint = getHealthHintState(VIN_A, 'DF');
    const pCapture = captureNativeBleTrace(VIN_A);
    const pAppend = debugAppendTrace(VIN_A);
    await removeHitPromise;
    const readsAtGate = getCalls.slice();
    // clear 只在同步段清内存，异步段仅读索引并删键；期间排队的操作一个都没跑到。
    assert.ok(!readsAtGate.includes(StorageKey.healthSnapshotSalt), '清空窗口内不得读旧盐');
    assert.ok(
      !readsAtGate.includes(healthSnapshotKey(oldBucket)),
      '清空窗口内不得读旧桶',
    );
    await delay(10);
    assert.equal(getCalls.length, readsAtGate.length, '清空暂停期间排队操作不得读盘');
    assert.equal(map.get(StorageKey.healthSnapshotSalt), oldSalt, '清空尚未删盐');
    releaseRemove();
    await pClear;
    await Promise.all([pHint, pCapture, pAppend]);
    await flushHealthSnapshot();
    const saltAfter = map.get(StorageKey.healthSnapshotSalt);
    assert.ok(saltAfter && /^[0-9a-f]{32}$/.test(saltAfter), '清空后排队操作应重建 32 位 hex 盐');
    assert.notEqual(saltAfter, oldSalt, '旧盐不得保留或复活');
    assert.equal(map.has(healthSnapshotKey(oldBucket)), false, '旧桶不得复活');
    assert.ok(!setCalls.includes(healthSnapshotKey(oldBucket)), '清空后不得再写旧桶');
    const indexAfter = JSON.parse(map.get(StorageKey.healthSnapshotIndex) ?? '[]');
    assert.ok(
      !indexAfter.some((entry: { bucket: string }) => entry.bucket === oldBucket),
      '旧索引不得复活',
    );
    // 清空之后排队的 debugAppendTrace 只写新盐派生的桶（本地合成 ctl 行），旧内容不残留。
    const newBucket = shortHash(saltAfter!, VIN_A.toLowerCase());
    const newSnap = parseHealthSnapshot(map.get(healthSnapshotKey(newBucket)) ?? null);
    assert.equal(newSnap?.ble.trace.length, 1, '只有 clear 之后写入的那条 ctl');
    assert.match(newSnap?.ble.trace[0].line ?? '', /^ctl cmd=1/);
    assert.equal(await getHealthHintState(VIN_A, 'DF'), 'cloudAndBle', '新桶只含 clear 后的新行');
  } finally {
    if (previousDev === undefined) delete g.__DEV__;
    else g.__DEV__ = previousDev;
  }
});

test('切车清环串行：清环延迟时新 B 的 capture 必须等清环完成，A 原生行绝不入 B 桶', async () => {
  let ring: string[] = [];
  let releaseClearB!: () => void;
  const clearBGate = new Promise<void>((resolve) => {
    releaseClearB = resolve;
  });
  let clearCount = 0;
  let captureCalls = 0;
  let clearBDone = false;
  let captureSawRing: string[] = [];
  const storage = setup({
    recentBleDiagSince: async (cursor) => {
      captureCalls += 1;
      captureSawRing = [...ring];
      if (ring.length > 0) {
        return { seq: cursor + ring.length, lines: [...ring] };
      }
      return { seq: cursor, lines: [] };
    },
    clearBleDiag: async () => {
      clearCount += 1;
      if (clearCount === 2) {
        await clearBGate;
        clearBDone = true;
        ring = ['gatt B-new mtu=200'];
      } else {
        ring = [];
      }
    },
  });
  initHealthSnapshotCapture();
  setActiveVehicle(VIN_A);
  await delay(0);
  ring = ['gatt A-old mtu=160'];
  setActiveVehicle(VIN_B);
  const pB = captureNativeBleTrace(VIN_B);
  await delay(10);
  assert.equal(captureCalls, 0, '清环未完成前 B 的 capture 不得读原生环');
  assert.equal(clearBDone, false);
  releaseClearB();
  await pB;
  await flushHealthSnapshot();
  const salt = storage.map.get(StorageKey.healthSnapshotSalt)!;
  const bucketB = shortHash(salt, VIN_B.toLowerCase());
  const snapB = snapshotOf(storage, bucketB);
  assert.equal(snapB?.ble.trace.length, 1);
  assert.match(snapB?.ble.trace[0].line ?? '', /B-new/);
  assert.ok(!(snapB?.ble.trace ?? []).some((l) => l.line.includes('A-old')), 'A 原生行不得入 B 桶');
  assert.ok(!captureSawRing.some((l) => l.includes('A-old')), 'capture 不得在清环前看到 A 行');
});

test('captureNativeBleTrace：A→B→A 极快切车（ABA）旧任务不得写桶或推游标', async () => {
  let releaseA!: () => void;
  const aGate = new Promise<void>((resolve) => {
    releaseA = resolve;
  });
  const seenCursors: number[] = [];
  let call = 0;
  const storage = setup({
    recentBleDiagSince: async (cursor) => {
      seenCursors.push(cursor);
      call += 1;
      if (call === 1) {
        await aGate;
        return { seq: 77, lines: ['gatt A-stale mtu=160'] };
      }
      return { seq: cursor + 1, lines: ['gatt A-fresh mtu=160'] };
    },
  });
  initHealthSnapshotCapture();
  setActiveVehicle(VIN_A);
  const pOld = captureNativeBleTrace(VIN_A);
  await delay(5);
  setActiveVehicle(VIN_B);
  setActiveVehicle(VIN_A);
  releaseA();
  await pOld;
  // 旧任务不得推游标：新 capture 仍从 0 开始，且只收新行。
  await captureNativeBleTrace(VIN_A);
  await flushHealthSnapshot();
  const salt = storage.map.get(StorageKey.healthSnapshotSalt)!;
  const bucketA = shortHash(salt, VIN_A.toLowerCase());
  const snapA = snapshotOf(storage, bucketA);
  assert.equal(snapA?.ble.trace.length, 1);
  assert.match(snapA?.ble.trace[0].line ?? '', /A-fresh/);
  assert.ok(!(snapA?.ble.trace ?? []).some((l) => l.line.includes('A-stale')));
  assert.deepEqual(seenCursors, [0, 0], 'ABA 后新 capture 必须从游标 0 开始');
});

test('buildHealthReport：含 XPBKTH 满载快照出口 ≤4000、多轮脱敏幂等不增长、19 能力键保留、无明文泄漏', async () => {
  const storage = setup();
  const salt = 'd'.repeat(32);
  const CAP19 = [
    'AUTO_HOLD', 'AUTO_PARK', 'BLE_FLASH_LIGHT_HORN', 'DRIVER_SEAT_HEAT_HARDWARE',
    'HVAC_ON', 'HVAC_OFF', 'LOCK', 'UNLOCK', 'TRUNK_OPEN', 'TRUNK_CLOSE',
    'CHARGE_START', 'CHARGE_STOP', 'FIND_CAR', 'WINDOW_OPEN', 'WINDOW_CLOSE',
    'SUNROOF_OPEN', 'SUNROOF_CLOSE', 'MIRROR_HEAT', 'STEERING_HEAT',
  ];
  // 贴近满载：每行 6 个已脱敏标记 `XPBKTH:***`（历史脏数据形态，再擦时必须保持规范单形态）
  // + 长 filler，把 render 后的报告推到约 3900 字符。旧的非幂等正则会在这里把每个
  // `XPBKTH:***` 再擦成 `XPBKTH:***:***`，膨胀到 4000+；修复后必须稳定且不增长。
  const markers = Array.from({ length: 6 }, () => 'XPBKTH:***').join(' ');
  const filler = 'ctl cmd=1 ack=200 msgId=0x70 controlId=- controlState=- trace=' + 'x'.repeat(90);
  const lineOf = (i: number): string => `${markers} n=${i} ${filler}`;
  const trace = Array.from({ length: 24 }, (_, i) => ({ at: BASE + i, line: lineOf(i) }));
  // 同时塞一段真实未脱敏材料，验证最终报告不泄漏原文。
  const rawMaterial = 'XPBKTH' + 'Z'.repeat(40);
  const bucket = shortHash(salt, VIN_A.toLowerCase());
  const snap = {
    v: 1,
    bucket,
    updatedAt: BASE,
    typeCode: 'DF',
    cloud: {
      cloudCap: `cloudcap type=DF material=${rawMaterial} XPBKTH:*** XPBKTH:*** seatHeat=1 zone=1/0/3/4`,
      remoteCapabilities: { result: 'ok', count: 19, keys: CAP19, at: BASE },
    },
    ble: { trace },
    cloudTrace: [],
  };
  storage.map.set(StorageKey.healthSnapshotSalt, salt);
  storage.map.set(healthSnapshotKey(bucket), JSON.stringify(snap));
  initHealthSnapshotCapture();

  const report = await buildHealthReport({
    vin: VIN_A,
    typeCode: 'DF',
    modelName: 'P5',
    appVersion: '0.19.0',
    appVersionCode: 10639,
  });
  assert.ok(report.length > 3500, `满载报告应接近上限，实际 ${report.length}`);
  assert.ok(report.length <= 4000, `报告长度 ${report.length} 超过 4000`);
  for (const key of CAP19) {
    assert.ok(report.includes(key), `19 个能力键被误伤：${key}`);
  }
  // 幂等：对已脱敏报告反复过 redactor，长度不增长、内容稳定，且不得出现 `XPBKTH:***:***` 叠加。
  let prev = report;
  for (let i = 0; i < 6; i += 1) {
    const next = diagRedactor.text(prev);
    assert.equal(next.length, prev.length, `第 ${i + 1} 轮再脱敏出现长度变化：${prev.length} -> ${next.length}`);
    assert.equal(next, prev, '已脱敏报告多轮再脱敏应完全稳定');
    assert.ok(!/XPBKTH:\*\*(?::\*\*)+/.test(next), `出现 XPBKTH 叠加膨胀：${next.slice(0, 120)}`);
    prev = next;
  }
  // 无明文泄漏：真实材料不得出现在最终报告里。
  assert.ok(!report.includes(rawMaterial), '报告泄漏原始 XPBKTH 材料');
  assert.ok(!/XPBKTH[A-Za-z0-9+/=_-]{6,}/.test(report), '报告仍含未脱敏的 XPBKTH 串');
});

// ── 多车型适配实验室：record* 真实实现 + 报告三段预算回归 ──

import {
  recordRangingSummary,
  recordV3CloudKeySurvey,
  recordV3LinkSurvey,
} from '../apps/mobile/src/core/health-snapshot-store.ts';
import type {
  RangingSummary,
  V3CloudKeySurvey,
  V3LinkSurvey,
} from '../packages/protocol/src/health-ranging-types.ts';

const FAKE_MAC = 'AA:BB:CC:DD:EE:FF';
const FAKE_MOBILE = '13812345678';
const FAKE_PLATE = '粤B12345';
const FAKE_TOKEN_MATERIAL = 'a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6';

function rangingOf(overrides: Partial<RangingSummary> = {}): RangingSummary {
  return {
    at: BASE,
    win: 10,
    n: 8,
    miss: 2,
    hist: [0, 0, 1, 2, 3, 2, 0, 0],
    p50: -72,
    p90: -65,
    trend: 1,
    nearHits: 3,
    farHits: 2,
    ...overrides,
  };
}

function cloudKeyOf(): V3CloudKeySurvey {
  return {
    at: BASE,
    keyIdHit: true,
    authDataCount: 3,
    steps: [
      {
        api: 'getKeyInfoList',
        status: 'ok',
        code: 0,
        keyIdLen: 16,
        keyIdHash: 'abcd1234',
        count: 1,
        shape: 'keyList:array(1),vin:string(17)',
      },
      { api: 'getKeyInfo', status: 'absent', code: 404 },
      { api: 'getAuthData', status: 'ok', code: 0, count: 3 },
    ],
  };
}

function v3LinkOf(): V3LinkSurvey {
  return {
    at: BASE,
    found: true,
    mtu: 247,
    mtuTooSmall: true,
    cccd: 'indication',
    elapsedMs: 1200,
    fallbackReason: 'mtuTooSmall',
    services: [
      {
        uuid: '0000ed28-0000-1000-8000-00805f9b34fb',
        chars: [
          { uuid: '0000ed28-0001-1000-8000-00805f9b34fb', props: ['WRITE', 'NOTIFY'] },
          { uuid: '0000ed28-0002-1000-8000-00805f9b34fb', props: ['READ'] },
        ],
      },
    ],
    phases: [
      { stage: 'auth0', status: 'ok', code: 0 },
      { stage: 'auth1', status: 'timeout', code: 7 },
    ],
  };
}

test('recordRangingSummary：串行队列内合并进活跃车桶、去抖落盘、脏字段归一化不落材料', async () => {
  const storage = setup();
  initHealthSnapshotCapture();
  setActiveVehicle(VIN_A);
  // 连续三次写入：只保留最后一次，且去抖窗口内不落盘。
  recordRangingSummary(VIN_A, rangingOf({ n: 3 }));
  recordRangingSummary(VIN_A, rangingOf({ n: 5 }));
  recordRangingSummary(VIN_A, {
    ...rangingOf({ n: 8 }),
    mac: FAKE_MAC,
    vin: VIN_A,
    lat: 22.543096,
    lon: 114.057865,
    mobile: FAKE_MOBILE,
  } as RangingSummary);
  await delay(20);
  assert.equal(bucketWrites(storage), 0, '去抖窗口内不应落盘');
  await delay(650);
  assert.equal(bucketWrites(storage), 1, '连续写入只触发 1 次落盘');
  const salt = storage.map.get(StorageKey.healthSnapshotSalt)!;
  const bucketA = shortHash(salt, VIN_A.toLowerCase());
  const snap = snapshotOf(storage, bucketA);
  assert.deepEqual(snap?.ble.ranging, rangingOf({ n: 8 }), '只保留最后一次摘要且字段归一');
  const raw = storage.map.get(healthSnapshotKey(bucketA)) ?? '';
  for (const secret of [VIN_A, FAKE_MAC, FAKE_MOBILE, '22.543096', '114.057865']) {
    assert.ok(!raw.includes(secret), `快照 JSON 泄漏「${secret}」`);
  }

  // 非活跃车 vin：直接丢弃，不建桶。
  recordRangingSummary(VIN_B, rangingOf());
  await flushHealthSnapshot();
  assert.equal(storage.map.has(healthSnapshotKey(shortHash(salt, VIN_B.toLowerCase()))), false);

  // 非法摘要（缺关键数值）→ no-op，不覆盖既有摘要。
  recordRangingSummary(VIN_A, { at: BASE, n: 1, hist: [1], trend: 1 } as unknown as RangingSummary);
  await flushHealthSnapshot();
  assert.deepEqual(snapshotOf(storage, bucketA)?.ble.ranging, rangingOf({ n: 8 }));
});

test('recordV3CloudKeySurvey / recordV3LinkSurvey：写入真实数据并进报告三段，零材料泄漏', async () => {
  const storage = setup();
  initHealthSnapshotCapture();
  setActiveVehicle(VIN_A);
  recordRangingSummary(VIN_A, rangingOf());
  recordV3CloudKeySurvey(VIN_A, {
    ...cloudKeyOf(),
    mac: FAKE_MAC,
    vin: VIN_A,
    token: FAKE_TOKEN_MATERIAL,
  } as V3CloudKeySurvey);
  recordV3LinkSurvey(VIN_A, {
    ...v3LinkOf(),
    mac: FAKE_MAC,
    vin: VIN_A,
  } as V3LinkSurvey);
  await flushHealthSnapshot();
  const salt = storage.map.get(StorageKey.healthSnapshotSalt)!;
  const bucketA = shortHash(salt, VIN_A.toLowerCase());
  const snap = snapshotOf(storage, bucketA);
  assert.deepEqual(snap?.ble.ranging, rangingOf());
  assert.deepEqual(snap?.ble.v3cloud, cloudKeyOf());
  assert.deepEqual(snap?.ble.v3link, v3LinkOf());
  const raw = storage.map.get(healthSnapshotKey(bucketA)) ?? '';
  for (const secret of [VIN_A, FAKE_MAC, FAKE_MOBILE, FAKE_PLATE, FAKE_TOKEN_MATERIAL]) {
    assert.ok(!raw.includes(secret), `快照 JSON 泄漏「${secret}」`);
  }

  const report = await buildHealthReport({
    vin: VIN_A,
    typeCode: 'EF',
    modelName: 'P7i',
    appVersion: '0.19.0',
    appVersionCode: 10639,
  });
  for (const keyword of [
    '=== 小鹏友 · 车型体检报告 v1 ===',
    '[ranging]',
    'hist=0/0/1/2/3/2/0/0',
    'p50=-72',
    'trend=1',
    '[cloud key]',
    'keyIdHit=1',
    'getKeyInfoList:ok',
    'getAuthData:ok',
    '[v3]',
    'found=1',
    'mtu=247',
    'phases=auth0:ok(0) auth1:timeout(7)',
    'fallback=mtuTooSmall',
  ]) {
    assert.ok(report.includes(keyword), `报告缺少关键字「${keyword}」：\n${report}`);
  }
  for (const secret of [VIN_A, FAKE_MAC, FAKE_MOBILE, FAKE_PLATE, FAKE_TOKEN_MATERIAL]) {
    assert.ok(!report.includes(secret), `报告泄漏「${secret}」`);
  }
  assert.ok(report.length <= 4000, `报告长度 ${report.length}`);
  // 顺序：三段排在 trace 前。
  assert.ok(report.indexOf('[ranging]') < report.indexOf('[cloud key]'));
  assert.ok(report.indexOf('[cloud key]') < report.indexOf('[v3]'));
  assert.ok(report.indexOf('[v3]') < report.indexOf('[cloud trace]'));

  // 覆盖写入：新摘要替换旧摘要。
  recordRangingSummary(VIN_A, rangingOf({ n: 12, p50: -80, trend: -1 }));
  await flushHealthSnapshot();
  assert.equal(snapshotOf(storage, bucketA)?.ble.ranging?.n, 12);
  assert.equal(snapshotOf(storage, bucketA)?.ble.ranging?.trend, -1);
  // 非法 survey（缺 at）→ no-op，不覆盖既有数据。
  recordV3LinkSurvey(VIN_A, { found: false } as unknown as V3LinkSurvey);
  recordV3CloudKeySurvey(VIN_A, { steps: [] } as unknown as V3CloudKeySurvey);
  await flushHealthSnapshot();
  assert.deepEqual(snapshotOf(storage, bucketA)?.ble.v3link, v3LinkOf());
  assert.deepEqual(snapshotOf(storage, bucketA)?.ble.v3cloud, cloudKeyOf());
});

test('record* 串行/清空原子性：clear 排在 record 之后清干净；clear 后写入进新盐桶；登出后记录被丢弃', async () => {
  const storage = setup();
  initHealthSnapshotCapture();
  setActiveVehicle(VIN_A);
  await flushHealthSnapshot();
  const oldSalt = storage.map.get(StorageKey.healthSnapshotSalt)!;
  const oldBucket = shortHash(oldSalt, VIN_A.toLowerCase());
  recordRangingSummary(VIN_A, rangingOf());
  const pClear = clearHealthSnapshots();
  // clear 之后排队的记录（仍为活跃车 A）：按队列顺序在清空完成后再写入新盐桶。
  recordRangingSummary(VIN_A, rangingOf({ n: 99 }));
  await pClear;
  await flushHealthSnapshot();
  assert.equal(storage.map.has(healthSnapshotKey(oldBucket)), false, '清空后旧桶不得残留');
  const newSalt = storage.map.get(StorageKey.healthSnapshotSalt)!;
  assert.notEqual(newSalt, oldSalt);
  const newBucket = shortHash(newSalt, VIN_A.toLowerCase());
  assert.equal(snapshotOf(storage, newBucket)?.ble.ranging?.n, 99, '清空后记录只进新盐桶');

  // 登出（activeVin=null）后迟到的记录直接丢弃，不复活旧桶。
  setActiveVehicle(null);
  await clearHealthSnapshots();
  recordRangingSummary(VIN_A, rangingOf({ n: 7 }));
  recordV3CloudKeySurvey(VIN_A, cloudKeyOf());
  recordV3LinkSurvey(VIN_A, v3LinkOf());
  await flushHealthSnapshot();
  assert.deepEqual(bucketKeys(storage), [], '登出后记录不得建桶或复活旧桶');
});

test('record* LRU ≤8：9 辆车各写入摘要后只保留 8 个桶', async () => {
  const storage = setup();
  initHealthSnapshotCapture();
  const vins = Array.from({ length: 9 }, (_, i) => `L1N000000000000${String(i).padStart(2, '0')}`);
  for (let i = 0; i < vins.length; i += 1) {
    clock += 1000;
    setActiveVehicle(vins[i]);
    recordRangingSummary(vins[i], rangingOf({ at: clock, n: i + 1 }));
    await flushHealthSnapshot();
  }
  const salt = storage.map.get(StorageKey.healthSnapshotSalt)!;
  assert.equal(bucketKeys(storage).length, HEALTH_BUCKET_MAX, '摘要写入同样受 LRU ≤8 约束');
  const oldest = shortHash(salt, vins[0].toLowerCase());
  assert.equal(storage.map.has(healthSnapshotKey(oldest)), false, '最旧的桶应被淘汰');
  const newest = shortHash(salt, vins[8].toLowerCase());
  assert.equal(snapshotOf(storage, newest)?.ble.ranging?.n, 9);
  const index = JSON.parse(storage.map.get(StorageKey.healthSnapshotIndex) ?? '[]');
  assert.equal(index.length, HEALTH_BUCKET_MAX);
});

test('buildHealthReport：典型满载 + 三段 ≤4000 五段标题齐；饱和 trace + 三段 ≤4000 且标条已省略', async () => {
  const CAP19 = [
    'AUTO_HOLD', 'AUTO_PARK', 'BLE_FLASH_LIGHT_HORN', 'DRIVER_SEAT_HEAT_HARDWARE',
    'HVAC_ON', 'HVAC_OFF', 'LOCK', 'UNLOCK', 'TRUNK_OPEN', 'TRUNK_CLOSE',
    'CHARGE_START', 'CHARGE_STOP', 'FIND_CAR', 'WINDOW_OPEN', 'WINDOW_CLOSE',
    'SUNROOF_OPEN', 'SUNROOF_CLOSE', 'MIRROR_HEAT', 'STEERING_HEAT',
  ];
  const salt = 'e'.repeat(32);
  const bucket = shortHash(salt, VIN_A.toLowerCase());
  const baseCloud = {
    cloudCap:
      'cloudcap type=DF src=frontSeatHeat:function,frontSeatWind:function,backSeatHeat:table,backSeatWind:table,frontDeforest:table,rearDeforest:table,mqttTrunk:table,quickCool:table,quickWarm:table,highTemp:table,steeringHeat:function,mirrorHeat:function seatHeat=1 seatWind=1 backHeat=0 backWind=0 defrostF=0 defrostR=0 trunk=0 quick=1/1/1 steer=0 mirror=0 zone=1/0/3/4',
    vehicleFunctions: {
      type: 'DF',
      total: 96,
      on: ['AUTO_HOLD', 'BLE_FLASH_LIGHT_HORN', 'DRIVER_SEAT_HEAT_HARDWARE'],
      at: BASE,
    },
    statusSchema: {
      fields: 312,
      domains: 'digital_vehicle(4/23),instant(8/188),interval(2/41)',
      sig: '9c1e77a0',
      at: BASE,
    },
    remoteCapabilities: { result: 'ok', count: 19, keys: CAP19, at: BASE },
  };
  const cap = {
    typeCode: 'DF',
    bleKeyVersion: 2,
    mtu: 160,
    findCar: false,
    mqttTrunk: false,
    tier: 'verified',
    at: BASE,
  };

  // 典型满载：2 条 ble trace + 2 条 cloud trace + 三段。
  const typicalStorage = setup();
  typicalStorage.map.set(StorageKey.healthSnapshotSalt, salt);
  typicalStorage.map.set(
    healthSnapshotKey(bucket),
    JSON.stringify({
      v: 1,
      bucket,
      updatedAt: BASE,
      typeCode: 'DF',
      cloud: baseCloud,
      ble: {
        cap,
        trace: [
          { at: BASE - 60_000, line: 'ctl cmd=1 ack=200 msgId=0x70 controlId=- controlState=-' },
          { at: BASE - 30_000, line: 'fallback reason=outOfRange elapsedMs=1512' },
        ],
        ranging: rangingOf(),
        v3cloud: cloudKeyOf(),
        v3link: v3LinkOf(),
      },
      cloudTrace: [
        { at: BASE - 60_000, line: 'cloudcmd cap=hvacDefrost cmd=hvac.defrostFront.on st=3 ct=16 cv=1 mode=- zone=- src=cloud ref=5d0c1a2b' },
        { at: BASE - 30_000, line: 'cloudack cap=hvacDefrost cmd=hvac.defrostFront.on ref=5d0c1a2b ok=1 elapsedMs=842' },
      ],
    }),
  );
  initHealthSnapshotCapture();
  const typical = await buildHealthReport({
    vin: VIN_A,
    typeCode: 'DF',
    modelName: 'P5',
    appVersion: '0.19.0',
    appVersionCode: 10639,
  });
  assert.ok(typical.length <= 4000, `典型满载报告长度 ${typical.length}`);
  for (const title of ['=== 小鹏友', '[cloud]', '[ble]', '[ranging]', '[cloud key]', '[v3]', '[cloud trace]']) {
    assert.ok(typical.includes(title), `典型满载报告缺少标题「${title}」`);
  }
  assert.ok(typical.includes('trace (2):'));
  assert.ok(typical.includes('ctl cmd=1 ack=200'));
  for (const key of CAP19) assert.ok(typical.includes(key), `19 个能力键被误伤：${key}`);

  // 饱和 trace：24 条 ble（每行近 180 字符）+ 12 条 cloud trace + 三段。
  const markers = Array.from({ length: 6 }, () => 'XPBKTH:***').join(' ');
  const filler = 'ctl cmd=1 ack=200 msgId=0x70 controlId=- controlState=- trace=' + 'x'.repeat(90);
  const satTrace = Array.from({ length: 24 }, (_, i) => ({
    at: BASE + i,
    line: `${markers} n=${i} ${filler}`,
  }));
  const satCloudTrace = Array.from({ length: 12 }, (_, i) => ({
    at: BASE + i,
    line: `cloudcmd cap=hvacDefrost cmd=hvac.defrostFront.on ref=abcd${i} src=cloud ${'y'.repeat(80)}`,
  }));
  const satStorage = setup();
  satStorage.map.set(StorageKey.healthSnapshotSalt, salt);
  satStorage.map.set(
    healthSnapshotKey(bucket),
    JSON.stringify({
      v: 1,
      bucket,
      updatedAt: BASE,
      typeCode: 'DF',
      cloud: baseCloud,
      ble: {
        cap,
        trace: satTrace,
        ranging: rangingOf(),
        v3cloud: cloudKeyOf(),
        v3link: v3LinkOf(),
      },
      cloudTrace: satCloudTrace,
    }),
  );
  initHealthSnapshotCapture();
  const saturated = await buildHealthReport({
    vin: VIN_A,
    typeCode: 'DF',
    modelName: 'P5',
    appVersion: '0.19.0',
    appVersionCode: 10639,
  });
  assert.ok(saturated.length <= 4000, `饱和报告长度 ${saturated.length}`);
  assert.ok(saturated.includes('条已省略'), '饱和场景应由既有 trace 逐行裁剪吸收并标省略');
  for (const title of ['[ranging]', '[cloud key]', '[v3]', '[cloud trace]']) {
    assert.ok(saturated.includes(title), `饱和报告缺少标题「${title}」`);
  }
  assert.ok(!saturated.includes(VIN_A), '报告不得含明文 VIN');

  // 固定段护栏：0 trace + 满固定段（含 keyMeta）严格 < 4000。
  const fixedStorage = setup();
  fixedStorage.map.set(StorageKey.healthSnapshotSalt, salt);
  fixedStorage.map.set(
    healthSnapshotKey(bucket),
    JSON.stringify({
      v: 1,
      bucket,
      updatedAt: BASE,
      typeCode: 'FE',
      cloud: {
        cloudCap: baseCloud.cloudCap,
        vehicleFunctions: baseCloud.vehicleFunctions,
        statusSchema: baseCloud.statusSchema,
        remoteCapabilities: baseCloud.remoteCapabilities,
        keyMeta: {
          at: BASE,
          result: 'ok',
          createCheck: {
            hasBleKey: true,
            hasNfcPhoneKey: false,
            fields: Array.from({ length: 40 }, (_, i) => `field_${i}:string(${i + 1})`).join(','),
          },
          cardInfo: {
            cardCount: 2,
            fields: 'cardNo:string(16),nickName:string(2),status:number',
            cardNoHashes: ['4a1c9f02', '7f3a1b02'],
            statuses: [1, 0],
          },
          bleInfo: {
            slaveCount: 2,
            fields:
              'hv:string(3),macAddress:string(17),partNo:string(15),slaveMacList:array(2),uid:number,vin:string(17)',
            slaveFields: 'mac:string(17),name:string(4)',
            macHash: '7f3a1b02',
            hasPartNo: true,
            hvShape: 'string(3)',
          },
        },
      },
      ble: {
        cap,
        trace: [],
        ranging: rangingOf({
          hist: [1_000_000, 1_000_000, 1_000_000, 1_000_000, 1_000_000, 1_000_000, 1_000_000, 1_000_000],
        }),
        v3cloud: {
          at: BASE,
          keyIdHit: true,
          authDataCount: 3,
          steps: Array.from({ length: 8 }, (_, i) => ({
            api: `getKeyInfoList${i}`,
            status: 'ok' as const,
            code: 0,
            keyIdLen: 16,
            keyIdHash: 'abcd1234',
            count: 3,
            shape: 'fieldShapeNameA:array(3),fieldShapeNameB:string(17)',
          })),
        },
        v3link: {
          at: BASE,
          found: true,
          mtu: 247,
          mtuTooSmall: true,
          cccd: 'indication',
          services: Array.from({ length: 4 }, (_, i) => ({
            uuid: `0000ed2${i}-0000-1000-8000-00805f9b34fb`,
            chars: Array.from({ length: 6 }, (_, j) => ({
              uuid: `0000ed2${i}-000${j}-1000-8000-00805f9b34fb`,
              props: ['WRITE', 'NOTIFY', 'INDICATE', 'READ'],
            })),
          })),
          phases: Array.from({ length: 6 }, (_, i) => ({
            stage: 'auth0' as const,
            status: 'error',
            code: i,
          })),
          fallbackReason: 'mtuTooSmall',
          elapsedMs: 1200,
        },
      },
      cloudTrace: [],
    }),
  );
  initHealthSnapshotCapture();
  const fixed = await buildHealthReport({
    vin: VIN_A,
    typeCode: 'FE',
    modelName: 'G7',
    appVersion: '0.19.0',
    appVersionCode: 10639,
  });
  assert.ok(fixed.length < 4000, `固定段护栏 ${fixed.length} 应严格 < 4000`);
  for (const title of ['[cloud]', '[ble]', '[ranging]', '[cloud key]', '[v3]']) {
    assert.ok(fixed.includes(title), `固定段护栏场景缺少标题「${title}」`);
  }
  assert.ok(!fixed.includes('条已省略'));
});

test('[cloud] 四行：桶被清空/换盐重造后同一进程内能重新写入（去重标记随桶复位）', async () => {
  const storage = setup();
  initHealthSnapshotCapture();
  setActiveVehicle(VIN_A);

  // 模拟 App 的接线：四个「每 vin 一次」去重标记 + 桶重造时由 store 回调整体复位。
  const loggedCap = new Set<string>();
  const loggedFunctions = new Set<string>();
  const loggedStatusSig: Record<string, string> = {};
  const loggedRemote = new Map<string, 'ok'>();
  setHealthSnapshotResetListener(() => {
    loggedCap.clear();
    loggedFunctions.clear();
    for (const vin of Object.keys(loggedStatusSig)) delete loggedStatusSig[vin];
    loggedRemote.clear();
  });

  const writeCloudRows = (): void => {
    const vin = VIN_A;
    if (!loggedCap.has(vin)) {
      loggedCap.add(vin);
      diagLog(cloudCapabilityLogLine('DF', resolveCloudCapabilities({ vehicleTypeCode: 'DF' })));
    }
    if (!loggedFunctions.has(vin)) {
      loggedFunctions.add(vin);
      diagVehicleFunctions({ vin, typeCode: 'DF', functions: { FRONT_DEFOREST: true } });
    }
    const signature = 'instant.door=object';
    if (loggedStatusSig[vin] !== signature) {
      loggedStatusSig[vin] = signature;
      diagStatusSchema({ vin, status: { instant: { door: { trunk_ajar_st: 1 } } } });
    }
    if (loggedRemote.get(vin) !== 'ok') {
      loggedRemote.set(vin, 'ok');
      diagRemoteCapabilities({ vin, result: 'ok', keys: ['FRONT_DEFOREST'] });
    }
  };

  writeCloudRows();
  await flushHealthSnapshot();
  const saltBefore = storage.map.get(StorageKey.healthSnapshotSalt)!;
  const bucketBefore = shortHash(saltBefore, VIN_A.toLowerCase());
  const snapBefore = snapshotOf(storage, bucketBefore);
  assert.match(snapBefore?.cloud.cloudCap ?? '', /^cloudcap type=DF/, '首次应写入 cloudcap');
  assert.equal(snapBefore?.cloud.vehicleFunctions?.type, 'DF');
  assert.ok(snapBefore?.cloud.statusSchema, '首次应写入 statusschema');
  assert.equal(snapBefore?.cloud.remoteCapabilities?.result, 'ok');

  // 设置页「清空日志」(clearHealthSnapshots)：桶与盐整体作废，去重标记同步复位。
  await clearHealthSnapshots();
  assert.equal(snapshotOf(storage, bucketBefore), null, '清空后旧桶必须消失');
  assert.equal(loggedCap.size, 0, 'cloudcap 去重标记未随桶复位');
  assert.equal(loggedFunctions.size, 0, 'vehiclefunctions 去重标记未随桶复位');
  assert.deepEqual(Object.keys(loggedStatusSig), [], 'statusschema 签名未随桶复位');
  assert.equal(loggedRemote.size, 0, 'remotecap 去重标记未随桶复位');

  // 同一进程内（不重启、不换账号）四行必须能重新写进重造的桶。
  writeCloudRows();
  await flushHealthSnapshot();
  const saltAfter = storage.map.get(StorageKey.healthSnapshotSalt)!;
  const bucketAfter = shortHash(saltAfter, VIN_A.toLowerCase());
  const snapAfter = snapshotOf(storage, bucketAfter);
  assert.match(snapAfter?.cloud.cloudCap ?? '', /^cloudcap type=DF/, '清空后 cloudcap 必须可重写');
  assert.equal(snapAfter?.cloud.vehicleFunctions?.type, 'DF', '清空后 vehiclefunctions 必须可重写');
  assert.ok(snapAfter?.cloud.statusSchema, '清空后 statusschema 必须可重写');
  assert.equal(snapAfter?.cloud.remoteCapabilities?.result, 'ok', '清空后 remotecap 必须可重写');
  setHealthSnapshotResetListener(null);
});

test('vehiclefunctions：不依赖 MQTT 状态推送，车辆 REST 信息（function）就绪即落桶', async () => {
  const storage = setup();
  initHealthSnapshotCapture();
  setActiveVehicle(VIN_A);
  // 全程没有任何状态推送 / 回执 / 原生环，只有 myVehicles 带回的车辆对象。
  diagVehicleFunctions({
    vin: VIN_A,
    typeCode: 'DF',
    functions: { FRONT_DEFOREST: true, REAR_DEFOREST: false, MQTT_TRUNK: true },
  });
  await flushHealthSnapshot();
  const salt = storage.map.get(StorageKey.healthSnapshotSalt)!;
  const snap = snapshotOf(storage, shortHash(salt, VIN_A.toLowerCase()));
  assert.equal(snap?.cloud.vehicleFunctions?.type, 'DF');
  assert.equal(snap?.cloud.vehicleFunctions?.total, 3);
  assert.deepEqual(snap?.cloud.vehicleFunctions?.on, ['FRONT_DEFOREST', 'MQTT_TRUNK']);
  assert.equal(snap?.cloud.statusSchema, undefined, 'statusschema 仍属 MQTT 状态，不得被这一行带出');
});

test('activeVin 未就绪：诊断行先缓冲，绑定活跃车后落桶（不静默丢行）', async () => {
  const storage = setup();
  initHealthSnapshotCapture();
  // 首次 setActiveVehicle 之前（启动初期）落下的行不得被丢掉。
  diagLog('cloudcap type=DF src=early seatHeat=1');
  await flushHealthSnapshot();
  assert.equal(bucketKeys(storage).length, 0, '未绑定活跃车时不得建桶');

  setActiveVehicle(VIN_A);
  await flushHealthSnapshot();
  const salt = storage.map.get(StorageKey.healthSnapshotSalt)!;
  const snap = snapshotOf(storage, shortHash(salt, VIN_A.toLowerCase()));
  assert.match(snap?.cloud.cloudCap ?? '', /^cloudcap type=DF src=early/, '缓冲行必须在绑定时回放');
});

test('setActiveVehicle(null) 单独调用就作废启动首窗口缓冲（不依赖 clearHealthSnapshots）', async () => {
  const storage = setup();
  initHealthSnapshotCapture();
  // 启动首窗口：还没有任何活跃车（门初值 true），这一行进缓冲。
  diagLog('cloudcap type=DF src=startup-window seatHeat=1');
  // 登出，且此时 activeVin 本来就是 null：不得因「已经是 null」早退而漏清缓冲。
  setActiveVehicle(null);
  // 登出后到达的行必须直接丢弃（不再进缓冲）。
  diagLog('cloudcap type=DF src=after-logout seatHeat=1');
  setActiveVehicle(VIN_B);
  await flushHealthSnapshot();
  // B 桶一个键都不该建：两条行都不属于 B。
  assert.deepEqual(bucketKeys(storage), [], '登出窗口的行不得回放进下一个账号/下一辆车的桶');
});

test('登出 + clearHealthSnapshots 完成之后到达的旧账号行不回放进下一车', async () => {
  const storage = setup();
  initHealthSnapshotCapture();
  setActiveVehicle(VIN_A);
  diagLog('cloudcap type=DF src=account-a seatHeat=1');
  setActiveVehicle(null);
  await clearHealthSnapshots();
  // 清空完成之后、下一车绑定之前的窗口里到达的旧账号行。
  diagLog('cloudcap type=DF src=after-clear seatHeat=1');
  setActiveVehicle(VIN_B);
  await flushHealthSnapshot();
  assert.deepEqual(bucketKeys(storage), [], '清空后窗口的行不得复活进下一车的桶');
});

// ── 状态链路诊断（sfix/r3 项 1）：整条链路过 store 落到报告 ──

test('状态链路：statusadopt / statusdrop / statusother / mqttlink / downlink 经观察者进桶并出现在报告', async () => {
  const storage = setup();
  initHealthSnapshotCapture();
  setActiveVehicle(VIN_A);
  // 非状态下行（st=12 车控回执）：不得产生 statusdrop、不得改 lastdrop。
  diagLog('statusother serviceType=12 msgType=2 keys=code,msg');
  // 状态帧（st=19）没带 instant → no-instant(st=19,mt=2)。
  diagLog('statusdrop reason=no-instant serviceType=19 msgType=2 keys=msg,code,interval');
  diagLog('downlink topic=Xmart/Msg/User/a1b2c3d4 serviceType=19 msgType=2 hasVin=true' +
    ' vin=9f8e7d6c current=1a2b3c4d matchedCurrent=true');
  diagLog('mqttlink rc=0 topics=3 names=Xmart/Msg/User/...,Xp/Msg/Push/... sub=count=3 codes=0,0,0');
  diagLog('statusadopt frames=3');
  diagLog('statusdrop reason=timeout elapsedMs=15002');
  await flushHealthSnapshot();

  const salt = storage.map.get(StorageKey.healthSnapshotSalt)!;
  const bucket = shortHash(salt, VIN_A.toLowerCase());
  const snap = snapshotOf(storage, bucket);
  assert.equal(snap?.cloud.status?.frames, 3);
  assert.equal(snap?.cloud.statusDrop?.reason, 'timeout');
  assert.equal(snap?.cloud.mqttLink?.rc, 0);
  assert.equal(snap?.cloud.mqttLink?.names, 'Xmart/Msg/User/...,Xp/Msg/Push/...');
  assert.ok(
    snap?.cloudTrace.some((line) => line.line.startsWith('downlink topic=Xmart/Msg/User/...')),
    'downlink 行未进 cloudTrace 或 topic 未截成通道前缀',
  );

  const report = await buildHealthReport({
    vin: VIN_A,
    typeCode: 'DM',
    modelName: 'M03',
    appVersion: '0.21.1',
  });
  assert.match(report, /^status at=\d{2}:\d{2}:\d{2} frames=3 lastdrop=timeout$/m);
  assert.match(
    report,
    /^mqtt rc=0 topics=3 names=Xmart\/Msg\/User\/\.\.\.,Xp\/Msg\/Push\/\.\.\. sub=count=3 codes=0,0,0$/m,
  );
  assert.match(report, /downlink topic=Xmart\/Msg\/User\/\.\.\./);
  assert.ok(!report.includes('statusother'), '非状态下行不得进报告');
  assert.ok(!report.includes('serviceType=12'), '非状态下行不得进报告');
  // 整份报告（含 trace 行）都不出现 uid / 明文 VIN。
  assert.ok(!report.includes('a1b2c3d4'), '报告泄漏 topic 里的 uid');
  assert.ok(!report.includes(VIN_A), '报告泄漏明文 VIN');
});

test('v0.21.3：30 条高频 downlink 不挤掉 cloudcmd 与 monadownlink 优先行', async () => {
  const storage = setup();
  initHealthSnapshotCapture();
  setActiveVehicle(VIN_A);
  diagLog('cloudcmd cap=hvac cmd=hvac.on st=3 ct=16 cv=1 mode=- zone=- src=cloud ref=5d0c1a2b');
  diagLog('monadownlink topic=Mona/Msg/User/25400867 action=1 serviceType=19 msgType=2 topkeys=code,msg contentkeys=code');
  for (let i = 0; i < 30; i += 1) {
    diagLog(
      `downlink topic=Xmart/Msg/User/a1b2c3d4 serviceType=19 msgType=2 hasVin=true` +
        ` vin=9f8e7d6c current=1a2b3c4d matchedCurrent=true n=${i}`,
    );
  }
  await flushHealthSnapshot();
  const salt = storage.map.get(StorageKey.healthSnapshotSalt)!;
  const bucket = shortHash(salt, VIN_A.toLowerCase());
  const snap = snapshotOf(storage, bucket);
  assert.equal(snap?.cloudTrace.length, HEALTH_CLOUD_TRACE_MAX_LINES);
  assert.ok(
    snap!.cloudTrace.some((item) => item.line.startsWith('cloudcmd ')),
    'cloudcmd 被高频 downlink 挤掉',
  );
  assert.ok(
    snap!.cloudTrace.some((item) => item.line.startsWith('monadownlink topic=Mona/Msg/User/...')),
    'monadownlink 首帧被高频 downlink 挤掉',
  );
  const downs = snap!.cloudTrace.filter((item) => item.line.startsWith('downlink '));
  assert.equal(downs.length, HEALTH_CLOUD_TRACE_MAX_LINES - 2);
  assert.match(downs[downs.length - 1].line, /n=29$/);
  assert.ok(!JSON.stringify(snap).includes('25400867'), '快照 JSON 不得留下 Mona 主题里的 uid');
});

test('实时刷新：充电口开/关状态变化后无需清日志/重启，体检报告 chargePort 自动更新', async () => {
  const storage = setup();
  initHealthSnapshotCapture();
  setActiveVehicle(VIN_A);
  capDf();

  // 关闭态：先推一帧（fast/slow=2，gun/conn=0），写入快照。
  diagStatusSchema({
    vin: VIN_A,
    status: {
      instant: {
        seat: { driver_seat_heat: 1 },
        charge: {
          fast_charge_port_status: 2,
          slow_charge_port_status: 2,
          charge_gun_status: 0,
          charge_connector_status: 0,
        },
      },
    },
  });
  await flushHealthSnapshot();
  const before = await buildHealthReport({
    vin: VIN_A,
    typeCode: 'DF',
    modelName: 'P5',
    appVersion: '0.21.5',
  });
  assert.ok(before.includes('chargePort=fast:2,slow:2,gun:0,conn:0'), before);

  // 开盖后收到新状态 → App 的 statusSchemaSignature 因充电口值变化而改变，再写一次
  // statusschema（同一进程、同一桶，不重启、不清日志）。store 把新行覆盖进快照。
  diagStatusSchema({
    vin: VIN_A,
    status: {
      instant: {
        seat: { driver_seat_heat: 1 },
        charge: {
          fast_charge_port_status: 0,
          slow_charge_port_status: 1,
          charge_gun_status: 1,
          charge_connector_status: 1,
        },
      },
    },
  });
  await flushHealthSnapshot();
  const after = await buildHealthReport({
    vin: VIN_A,
    typeCode: 'DF',
    modelName: 'P5',
    appVersion: '0.21.5',
  });
  assert.ok(after.includes('chargePort=fast:0,slow:1,gun:1,conn:1'), after);
  // 仍是同一桶（未清空、未换盐），且报告不含明文 VIN。
  const salt = storage.map.get(StorageKey.healthSnapshotSalt)!;
  assert.equal(bucketKeys(storage).length, 1, '实时刷新不应新建桶');
  assert.ok(storage.map.has(healthSnapshotKey(shortHash(salt, VIN_A.toLowerCase()))));
  assert.ok(!after.includes(VIN_A));
});
