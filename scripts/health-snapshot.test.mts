/**
 * 车型体检快照纯逻辑层（Issue #20 · W1）单测。
 *
 * 覆盖：schema 往返/坏 JSON/版本不符、压缩与裁剪规则、链路环上限/合并/截断、
 * 报告确定性与 ≤4000 字符、cloudcap / keyMeta 段、负向隐私锁死、
 * summarize* 只出形状/存在性/数量/哈希、shouldProbeKeyMeta 全组合。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  HEALTH_SNAPSHOT_VERSION,
  HEALTH_SNAPSHOT_MAX_CHARS,
  HEALTH_TRACE_MAX_LINES,
  HEALTH_CLOUD_TRACE_MAX_LINES,
  HEALTH_TRACE_LINE_MAX_CHARS,
  HEALTH_REPORT_MAX_CHARS,
  HEALTH_BUCKET_MAX,
  HEALTH_KEY_META_TTL_MS,
  HEALTH_KEY_META_FAIL_TTL_MS,
  parseHealthSnapshot,
  serializeHealthSnapshot,
  trimSnapshot,
  compactDiagLineForSnapshot,
  appendTraceLine,
  shouldProbeKeyMeta,
  summarizeCreateCheck,
  summarizeCardInfoOwn,
  summarizeBleInfo,
  renderHealthReport,
  type HealthSnapshot,
  type TraceLine,
} from '../apps/mobile/src/core/health-snapshot.ts';
import { shortHash } from '../packages/protocol/src/diagnostic-log.ts';

const FAKE_VIN = 'L1N12345678901234';
const FAKE_MAC = 'AA:BB:CC:DD:EE:FF';
const FAKE_MOBILE = '13812345678';
const FAKE_PLATE = '粤B12345';
const LAT = 22.543096;
const LON = 114.057865;

const CAP_KEYS_19 = [
  'AUTO_PARK',
  'BLE_FLASH_LIGHT_HORN',
  'BLE_MUTUAL_AUTHENTICATION_REOPEN_SOFTWARE',
  'DRIVER_SEAT_HEAT_HARDWARE',
  'REMOTE_START_4G',
  'SENTINEL_MODE',
  'SUN_SHADE_SOFTWARE',
  'WIFI_FACTOR_CDUID',
  'FRONT_MIRROR_HEAT',
  'WHEEL_HEAT',
  'REMOTE_AC',
  'FIND_CAR',
  'LOCK',
  'UNLOCK',
  'TRUNK_OPEN',
  'WINDOW_OPEN',
  'HVAC_ON',
  'SEAT_HEAT',
  'STEER_HEAT',
] as const;

const NOW = Date.UTC(2026, 11, 7, 10, 22);

function baseSnapshot(overrides: Partial<HealthSnapshot> = {}): HealthSnapshot {
  return {
    v: 1,
    bucket: '3f9a1c02',
    updatedAt: NOW,
    typeCode: 'DF',
    cloud: {},
    ble: { trace: [] },
    cloudTrace: [],
    ...overrides,
  };
}

// ── 1. schema ──

test('schema 常量与 Spec §3.1 一致', () => {
  assert.equal(HEALTH_SNAPSHOT_VERSION, 1);
  assert.equal(HEALTH_SNAPSHOT_MAX_CHARS, 8000);
  assert.equal(HEALTH_TRACE_MAX_LINES, 24);
  assert.equal(HEALTH_CLOUD_TRACE_MAX_LINES, 12);
  assert.equal(HEALTH_TRACE_LINE_MAX_CHARS, 180);
  assert.equal(HEALTH_REPORT_MAX_CHARS, 4000);
  assert.equal(HEALTH_BUCKET_MAX, 8);
  assert.equal(HEALTH_KEY_META_TTL_MS, 24 * 3600_000);
  assert.equal(HEALTH_KEY_META_FAIL_TTL_MS, 6 * 3600_000);
});

test('serialize / parse 往返（含全部子字段）', () => {
  const snap = baseSnapshot({
    cloud: {
      cloudCap: 'cloudcap type=DF seatHeat=1 zone=1/0/3/4',
      vehicleFunctions: { type: 'DF', total: 96, on: ['AUTO_HOLD', 'WHEEL_HEAT'], at: NOW },
      statusSchema: { fields: 312, domains: 'instant(3/2)', sig: '9c1e77a0', at: NOW },
      remoteCapabilities: { result: 'ok', count: 2, keys: ['WHEEL_HEAT', 'AUTO_PARK'], at: NOW },
      keyMeta: {
        at: NOW,
        result: 'partial',
        createCheck: { hasBleKey: true, hasNfcPhoneKey: false, fields: 'hasBleKey:boolean' },
        cardInfo: { cardCount: 1, fields: 'cardNo:string(16)', cardNoHashes: ['abcd1234'], statuses: [1] },
        bleInfo: {
          slaveCount: 2,
          fields: 'macAddress:string(17)',
          slaveFields: 'mac:string(17)',
          macHash: '7f3a1b02',
          hasPartNo: true,
          hvShape: 'string(3)',
        },
      },
    },
    ble: {
      cap: {
        typeCode: 'DF',
        bleKeyVersion: 2,
        mtu: 160,
        findCar: false,
        mqttTrunk: false,
        tier: 'verified',
        at: NOW,
      },
      trace: [{ at: NOW, line: 'ctl cmd=1 ack=200' }],
    },
    cloudTrace: [{ at: NOW, line: 'cloudcmd cap=trunk cmd=trunk.open ref=abcd1234' }],
  });
  const raw = serializeHealthSnapshot(snap);
  const parsed = parseHealthSnapshot(raw);
  assert.ok(parsed);
  assert.deepEqual(parsed, trimSnapshot(snap));
  assert.equal(parsed.v, 1);
  assert.equal(parsed.bucket, '3f9a1c02');
  assert.deepEqual(parsed.cloud.remoteCapabilities?.keys, ['WHEEL_HEAT', 'AUTO_PARK']);
  assert.equal(parsed.cloud.keyMeta?.bleInfo?.macHash, '7f3a1b02');
});

test('parse：坏 JSON / 非对象 / 版本不符 / 空值 → null', () => {
  assert.equal(parseHealthSnapshot(null), null);
  assert.equal(parseHealthSnapshot(''), null);
  assert.equal(parseHealthSnapshot('   '), null);
  assert.equal(parseHealthSnapshot('{bad json'), null);
  assert.equal(parseHealthSnapshot('[]'), null);
  assert.equal(parseHealthSnapshot('"x"'), null);
  assert.equal(parseHealthSnapshot(JSON.stringify({ v: 2, bucket: 'abcd1234' })), null);
  assert.equal(parseHealthSnapshot(JSON.stringify({ v: 1, bucket: '' })), null);
  assert.equal(parseHealthSnapshot(JSON.stringify({ bucket: 'abcd1234' })), null);
});

test('trimSnapshot / serialize：超长时裁剪到 ≤8000，且不修改入参', () => {
  const on = Array.from({ length: 2000 }, (_, i) => `FUNCTION_KEY_${String(i).padStart(4, '0')}`);
  const trace: TraceLine[] = Array.from({ length: 30 }, (_, i) => ({
    at: NOW + i,
    line: `ctl cmd=${i} ${'x'.repeat(200)}`,
  }));
  const snap = baseSnapshot({
    cloud: {
      vehicleFunctions: { type: 'DF', total: 2000, on, at: NOW },
      remoteCapabilities: { result: 'ok', count: 19, keys: [...CAP_KEYS_19], at: NOW },
    },
    ble: { trace },
    cloudTrace: Array.from({ length: 20 }, (_, i) => ({ at: NOW + i, line: `cloudcmd cmd=${i}` })),
  });
  const trimmed = trimSnapshot(snap);
  const serialized = serializeHealthSnapshot(snap);
  assert.ok(serialized.length <= HEALTH_SNAPSHOT_MAX_CHARS, `序列化长度 ${serialized.length}`);
  assert.ok(trimmed.ble.trace.length <= HEALTH_TRACE_MAX_LINES);
  assert.ok(trimmed.cloudTrace.length <= HEALTH_CLOUD_TRACE_MAX_LINES);
  // 不修改入参
  assert.equal(snap.ble.trace.length, 30);
  assert.equal(snap.cloud.vehicleFunctions?.on.length, 2000);
  // 解析回来仍合法
  const parsed = parseHealthSnapshot(serialized);
  assert.ok(parsed);
  assert.ok(parsed.ble.trace.every((line) => line.line.length <= HEALTH_TRACE_LINE_MAX_CHARS));
});

// ── 2. 行压缩 ──

test('compact vehiclefunctions：只留 =1 键 + total，丢弃 =0 与敏感/非法键', () => {
  const line =
    'vehiclefunctions vin=3f9a1c02 type=DF total=4 ::AUTO_HOLD=1 findCar=0 WHEEL_HEAT=1 token=*** bad$key=1';
  const patch = compactDiagLineForSnapshot(line, NOW);
  assert.ok(patch?.cloud?.vehicleFunctions);
  assert.deepEqual(patch.cloud.vehicleFunctions, {
    type: 'DF',
    total: 4,
    on: ['AUTO_HOLD', 'WHEEL_HEAT'],
    at: NOW,
  });
});

test('compact statusschema：fields/domains/sig 摘要确定且不含原始值', () => {
  const line =
    'statusschema vin=3f9a1c02 fields=6 ::' +
    'instant.seat.driver_seat_heat=1 instant.hvac.hvac_on=true instant.vin=string ' +
    'interval.drive.latitude=number interval.drive.mileage=number digital_vehicle.door.open=number';
  const patch = compactDiagLineForSnapshot(line, NOW);
  const summary = patch?.cloud?.statusSchema;
  assert.ok(summary);
  assert.equal(summary.fields, 6);
  assert.equal(summary.domains, 'digital_vehicle(1/1),instant(3/3),interval(2/1)');
  assert.equal(summary.at, NOW);
  const canonical = [
    'digital_vehicle.door.open=number',
    'instant.hvac.hvac_on=boolean',
    'instant.seat.driver_seat_heat=number',
    'instant.vin=string',
    'interval.drive.latitude=number',
    'interval.drive.mileage=number',
  ].join('\n');
  assert.equal(summary.sig, shortHash('schema', canonical));
  // 观测值变化不影响 sig（按 path=type 归一）。
  const line2 = line.replace('driver_seat_heat=1', 'driver_seat_heat=3');
  assert.equal(compactDiagLineForSnapshot(line2, NOW)?.cloud?.statusSchema?.sig, summary.sig);
  // 确定性：两次调用一致。
  assert.deepEqual(compactDiagLineForSnapshot(line, NOW), patch);
  // 不存全量叶子。
  assert.ok(!JSON.stringify(patch).includes('driver_seat_heat'));
});

test('compact remotecap / cloudcap / cap / 链路行 / 未知前缀', () => {
  const ok = compactDiagLineForSnapshot(
    'remotecap vin=3f9a1c02 result=ok count=2 keys=WHEEL_HEAT,AUTO_PARK',
    NOW,
  );
  assert.deepEqual(ok?.cloud?.remoteCapabilities, {
    result: 'ok',
    count: 2,
    keys: ['WHEEL_HEAT', 'AUTO_PARK'],
    at: NOW,
  });

  const err = compactDiagLineForSnapshot(
    'remotecap vin=3f9a1c02 result=error code=502 shape=capabilities:array(1),vin:string(5)',
    NOW,
  );
  assert.deepEqual(err?.cloud?.remoteCapabilities, {
    result: 'error',
    code: 502,
    shape: 'capabilities:array(1),vin:string(5)',
    at: NOW,
  });

  const errNoCode = compactDiagLineForSnapshot('remotecap vin=3f9a1c02 result=error code=-', NOW);
  assert.deepEqual(errNoCode?.cloud?.remoteCapabilities, { result: 'error', at: NOW });

  const capLine = compactDiagLineForSnapshot(
    'cap typeCode=FE bleKeyVersion=3 mtu=200 findCar=1 mqttTrunk=1 tier=unsupported',
    NOW,
  );
  assert.deepEqual(capLine?.bleCap, {
    typeCode: 'FE',
    bleKeyVersion: 3,
    mtu: 200,
    findCar: true,
    mqttTrunk: true,
    tier: 'unsupported',
    at: NOW,
  });
  const capUnlisted = compactDiagLineForSnapshot(
    'cap typeCode=DJ bleKeyVersion=-1 mtu=-1 findCar=false mqttTrunk=false tier=unsupported',
    NOW,
  );
  assert.equal(capUnlisted?.bleCap?.bleKeyVersion, null);
  assert.equal(capUnlisted?.bleCap?.mtu, null);
  assert.equal(capUnlisted?.bleCap?.findCar, false);

  const cloudCap = 'cloudcap type=DF seatHeat=1 zone=1/0/3/4';
  assert.deepEqual(compactDiagLineForSnapshot(cloudCap, NOW), { cloud: { cloudCap } });

  assert.deepEqual(compactDiagLineForSnapshot('ctl cmd=1 ack=200', NOW), {
    bleTrace: { at: NOW, line: 'ctl cmd=1 ack=200' },
  });
  assert.deepEqual(compactDiagLineForSnapshot('fallback reason=ack elapsedMs=10', NOW), {
    bleTrace: { at: NOW, line: 'fallback reason=ack elapsedMs=10' },
  });
  for (const prefix of ['cloudcmd', 'cloudack', 'cloudreject', 'clouddiff']) {
    const line = `${prefix} cap=trunk cmd=trunk.open ref=abcd1234`;
    assert.deepEqual(compactDiagLineForSnapshot(line, NOW), {
      cloudTrace: { at: NOW, line },
    });
  }

  assert.equal(compactDiagLineForSnapshot('myVehicles count=1', NOW), null);
  assert.equal(compactDiagLineForSnapshot('switchVehicle from=a -> to=b', NOW), null);
  assert.equal(compactDiagLineForSnapshot('', NOW), null);
});

// ── 3. 链路环 ──

test('appendTraceLine：超上限丢最旧、单行截断到 180、连续重复合并', () => {
  let list: TraceLine[] = [];
  for (let i = 0; i < 100; i += 1) {
    list = appendTraceLine(list, { at: NOW + i, line: `ctl cmd=${i}` }, HEALTH_TRACE_MAX_LINES, 180);
  }
  assert.equal(list.length, HEALTH_TRACE_MAX_LINES);
  assert.equal(list[0].line, 'ctl cmd=76');
  assert.equal(list[list.length - 1].line, 'ctl cmd=99');

  const long = 'x'.repeat(300);
  const truncated = appendTraceLine([], { at: NOW, line: long }, 24, HEALTH_TRACE_LINE_MAX_CHARS);
  assert.equal(truncated[0].line.length, HEALTH_TRACE_LINE_MAX_CHARS);

  let merged = appendTraceLine([], { at: NOW, line: 'ctl cmd=1' }, 24, 180);
  merged = appendTraceLine(merged, { at: NOW + 1000, line: 'ctl cmd=1' }, 24, 180);
  merged = appendTraceLine(merged, { at: NOW + 2000, line: 'ctl cmd=1' }, 24, 180);
  assert.equal(merged.length, 1);
  assert.equal(merged[0].line, 'ctl cmd=1 ×3');
  assert.equal(merged[0].at, NOW + 2000);

  // 非连续重复不合并。
  let nonConsecutive = appendTraceLine([], { at: NOW, line: 'a' }, 24, 180);
  nonConsecutive = appendTraceLine(nonConsecutive, { at: NOW + 1, line: 'b' }, 24, 180);
  nonConsecutive = appendTraceLine(nonConsecutive, { at: NOW + 2, line: 'a' }, 24, 180);
  assert.equal(nonConsecutive.length, 3);

  // 合并后仍不超单行上限。
  let maxed = appendTraceLine([], { at: NOW, line: 'y'.repeat(180) }, 24, 180);
  maxed = appendTraceLine(maxed, { at: NOW + 1, line: 'y'.repeat(180) }, 24, 180);
  assert.ok(maxed[0].line.length <= 180);
  assert.ok(maxed[0].line.endsWith(' ×2'));

  // maxLines=0 → 空。
  assert.deepEqual(appendTraceLine([{ at: NOW, line: 'a' }], { at: NOW, line: 'b' }, 0, 180), []);
});

// ── 4. keyMeta 节流 ──

test('shouldProbeKeyMeta：非 unsupported 恒 false；无记录 true；24h/6h 边界', () => {
  const t0 = 1_700_000_000_000;
  assert.equal(shouldProbeKeyMeta({ tier: 'verified', now: t0 }), false);
  assert.equal(shouldProbeKeyMeta({ tier: 'theoretical', now: t0 }), false);
  assert.equal(
    shouldProbeKeyMeta({ tier: 'verified', lastAttemptAt: t0 - 100 * 3600_000, lastResult: 'error', now: t0 }),
    false,
  );
  assert.equal(shouldProbeKeyMeta({ tier: 'unsupported', now: t0 }), true);
  assert.equal(shouldProbeKeyMeta({ tier: 'unsupported', lastAttemptAt: null, now: t0 }), true);

  // ok：24h 前恰好可探测，差 1ms 不可。
  assert.equal(
    shouldProbeKeyMeta({ tier: 'unsupported', lastAttemptAt: t0, lastResult: 'ok', now: t0 + HEALTH_KEY_META_TTL_MS }),
    true,
  );
  assert.equal(
    shouldProbeKeyMeta({
      tier: 'unsupported',
      lastAttemptAt: t0,
      lastResult: 'ok',
      now: t0 + HEALTH_KEY_META_TTL_MS - 1,
    }),
    false,
  );

  // 失败/partial：6h 边界。
  for (const lastResult of ['error', 'partial'] as const) {
    assert.equal(
      shouldProbeKeyMeta({
        tier: 'unsupported',
        lastAttemptAt: t0,
        lastResult,
        now: t0 + HEALTH_KEY_META_FAIL_TTL_MS,
      }),
      true,
    );
    assert.equal(
      shouldProbeKeyMeta({
        tier: 'unsupported',
        lastAttemptAt: t0,
        lastResult,
        now: t0 + HEALTH_KEY_META_FAIL_TTL_MS - 1,
      }),
      false,
    );
  }
  // 时钟回拨 → 不探测。
  assert.equal(
    shouldProbeKeyMeta({ tier: 'unsupported', lastAttemptAt: t0, lastResult: 'ok', now: t0 - 1 }),
    false,
  );
});

// ── 5. summarize*：只出形状/存在性/数量/哈希 ──

const hashForTest = (value: string): string => shortHash('test-salt', value);

test('summarizeCreateCheck：只留布尔存在性与字段形状', () => {
  const payload = {
    hasBleKey: true,
    hasNfcPhoneKey: false,
    vin: FAKE_VIN,
    uid: 25400867,
    extra: 'raw-secret-value',
  };
  const out = summarizeCreateCheck(payload);
  assert.deepEqual(out, {
    hasBleKey: true,
    hasNfcPhoneKey: false,
    fields: 'extra:string(16),hasBleKey:boolean,hasNfcPhoneKey:boolean,uid:number,vin:string(17)',
  });
  const json = JSON.stringify(out);
  for (const secret of [FAKE_VIN, '25400867', 'raw-secret-value']) {
    assert.ok(!json.includes(secret), `summarizeCreateCheck 泄漏 ${secret}`);
  }
  assert.deepEqual(summarizeCreateCheck(null), { hasBleKey: null, hasNfcPhoneKey: null, fields: '-' });
});

test('summarizeCardInfoOwn：数量/形状/status 枚举/cardNo 哈希，不复制任何原始值', () => {
  const card1 = {
    cardNo: '6222000012345678',
    status: 1,
    nickName: '张三',
    effectiveTime: '2026-01-01',
    validTime: '2027-01-01',
    cardType: 2,
    deviceId: 'dev-raw-123',
    userId: 25400867,
    shareFrom: 'owner-raw-uid',
    vin: FAKE_VIN,
    createTime: '2026-01-01',
    updateTime: '2026-02-01',
    channel: 1,
    protocol: 2,
  };
  const card2 = { cardNo: '6222000087654321', status: 0, nickName: '李四', vin: FAKE_VIN };
  const out = summarizeCardInfoOwn({ cardList: [card1, card2], vin: FAKE_VIN }, hashForTest);
  assert.equal(out.cardCount, 2);
  assert.equal(
    out.fields,
    Object.keys(card1)
      .sort()
      .map((key) => {
        const v = (card1 as Record<string, unknown>)[key];
        if (typeof v === 'string') return `${key}:string(${v.length})`;
        if (typeof v === 'number') return `${key}:number`;
        return `${key}:${typeof v}`;
      })
      .join(','),
  );
  assert.deepEqual(out.statuses, [1, 0]);
  assert.deepEqual(out.cardNoHashes, [
    shortHash('test-salt', '6222000012345678'),
    shortHash('test-salt', '6222000087654321'),
  ]);
  assert.ok(out.cardNoHashes.every((h) => /^[0-9a-f]{8}$/.test(h)));
  const json = JSON.stringify(out);
  for (const secret of [
    '6222000012345678',
    '6222000087654321',
    '张三',
    '李四',
    'dev-raw-123',
    '25400867',
    'owner-raw-uid',
    FAKE_VIN,
    '2026-01-01',
    '2027-01-01',
    '2026-02-01',
  ]) {
    assert.ok(!json.includes(secret), `summarizeCardInfoOwn 泄漏 ${secret}`);
  }
  assert.deepEqual(summarizeCardInfoOwn({ cardList: [] }, hashForTest), {
    cardCount: 0,
    fields: '-',
    cardNoHashes: [],
    statuses: [],
  });
});

test('summarizeBleInfo：数量/形状/mac 哈希/partNo 存在性/hv 形状，不复制原始值', () => {
  const payload = {
    hv: 'VIN',
    macAddress: FAKE_MAC,
    partNo: 'PART-NO-RAW-001',
    slaveMacList: [
      { mac: '11:22:33:44:55:66', name: 'slave-a' },
      { mac: '66:55:44:33:22:11', name: 'slave-b' },
    ],
    uid: 25400867,
    vin: FAKE_VIN,
  };
  const out = summarizeBleInfo(payload, hashForTest);
  assert.equal(out.slaveCount, 2);
  assert.equal(out.fields, 'hv:string(3),macAddress:string(17),partNo:string(15),slaveMacList:array(2),uid:number,vin:string(17)');
  assert.equal(out.slaveFields, 'mac:string(17),name:string(7)');
  assert.equal(out.macHash, shortHash('test-salt', 'aabbccddeeff'));
  assert.ok(/^[0-9a-f]{8}$/.test(out.macHash ?? ''));
  assert.equal(out.hasPartNo, true);
  assert.equal(out.hvShape, 'string(3)');
  const json = JSON.stringify(out);
  for (const secret of [FAKE_MAC, 'PART-NO-RAW-001', '11:22:33:44:55:66', 'slave-a', FAKE_VIN, '25400867']) {
    assert.ok(!json.includes(secret), `summarizeBleInfo 泄漏 ${secret}`);
  }
  assert.deepEqual(summarizeBleInfo(null, hashForTest), {
    slaveCount: 0,
    fields: '-',
    slaveFields: '-',
    macHash: null,
    hasPartNo: false,
    hvShape: null,
  });
});

test('summarizeBleInfo：MAC 去分隔符/小写归一后哈希，同安装稳定、跨盐不可关联、只出 8 位 hex', () => {
  const payloadUpper = { macAddress: 'AA:BB:CC:DD:EE:FF', slaveMacList: [] };
  const payloadLowerDash = { macAddress: 'aa-bb-cc-dd-ee-ff', slaveMacList: [] };
  const hashSaltA = (value: string): string => shortHash('salt-install-a', value);
  const hashSaltB = (value: string): string => shortHash('salt-install-b', value);
  const a1 = summarizeBleInfo(payloadUpper, hashSaltA);
  const a2 = summarizeBleInfo(payloadLowerDash, hashSaltA);
  assert.equal(a1.macHash, a2.macHash, '同一 MAC 不同大小写/分隔符必须同哈希');
  assert.equal(a1.macHash, shortHash('salt-install-a', 'aabbccddeeff'));
  assert.match(a1.macHash ?? '', /^[0-9a-f]{8}$/);
  const b = summarizeBleInfo(payloadUpper, hashSaltB);
  assert.notEqual(a1.macHash, b.macHash, '跨盐不可关联');
  const json = JSON.stringify(a1);
  assert.ok(!json.includes(FAKE_MAC));
  assert.ok(!json.includes('aabbccddeeff'));
});

test('summarizeCardInfoOwn：cardNo 哈希只出 8 位 hex 且跨盐不可关联', () => {
  const payload = { cardList: [{ cardNo: '6222000012345678', status: 1 }] };
  const a = summarizeCardInfoOwn(payload, (v) => shortHash('salt-a', v));
  const b = summarizeCardInfoOwn(payload, (v) => shortHash('salt-b', v));
  assert.match(a.cardNoHashes[0] ?? '', /^[0-9a-f]{8}$/);
  assert.match(b.cardNoHashes[0] ?? '', /^[0-9a-f]{8}$/);
  assert.notEqual(a.cardNoHashes[0], b.cardNoHashes[0]);
  assert.ok(!JSON.stringify(a).includes('6222000012345678'));
});

// ── 6. 报告渲染 ──

function fullSnapshot(): HealthSnapshot {
  return baseSnapshot({
    cloud: {
      cloudCap:
        'cloudcap type=DF src=frontSeatHeat:function,frontSeatWind:function,backSeatHeat:table,backSeatWind:table,frontDeforest:table,rearDeforest:table,mqttTrunk:table,quickCool:table,quickWarm:table,highTemp:table,steeringHeat:function,mirrorHeat:function seatHeat=1 seatWind=1 backHeat=0 backWind=0 defrostF=0 defrostR=0 trunk=0 quick=1/1/1 steer=0 mirror=0 zone=1/0/3/4',
      vehicleFunctions: {
        type: 'DF',
        total: 96,
        on: ['AUTO_HOLD', 'BLE_FLASH_LIGHT_HORN', 'DRIVER_SEAT_HEAT_HARDWARE'],
        at: NOW,
      },
      statusSchema: {
        fields: 312,
        domains: 'digital_vehicle(4/23),instant(8/188),interval(2/41)',
        sig: '9c1e77a0',
        at: NOW,
      },
      remoteCapabilities: { result: 'ok', count: 19, keys: [...CAP_KEYS_19], at: NOW },
    },
    ble: {
      cap: {
        typeCode: 'DF',
        bleKeyVersion: 2,
        mtu: 160,
        findCar: false,
        mqttTrunk: false,
        tier: 'verified',
        at: NOW,
      },
      trace: [
        { at: NOW - 60_000, line: 'ctl cmd=1 ack=200 msgId=0x70 controlId=- controlState=-' },
        { at: NOW - 30_000, line: 'fallback reason=outOfRange elapsedMs=1512' },
      ],
    },
    cloudTrace: [
      { at: NOW - 60_000, line: 'cloudcmd cap=hvacDefrost cmd=hvac.defrostFront.on st=3 ct=16 cv=1 mode=- zone=- src=cloud ref=5d0c1a2b' },
      { at: NOW - 30_000, line: 'cloudack cap=hvacDefrost cmd=hvac.defrostFront.on ref=5d0c1a2b code=200 ok=1 elapsedMs=842' },
    ],
  });
}

test('renderHealthReport：含全部段落、cloudcap 与 19 个能力键，确定性且 ≤4000', () => {
  const input = {
    appVersion: '0.19.0',
    appVersionCode: 10639,
    capturedAt: NOW,
    modelName: 'P5',
    typeCode: 'DF',
    snapshot: fullSnapshot(),
  };
  const report = renderHealthReport(input);
  assert.ok(report.startsWith('=== 小鹏友 · 车型体检报告 v1 ===\n'));
  assert.match(report, /^app: v0\.19\.0 \(10639\) \| 采集: \d{4}-\d{2}-\d{2} \d{2}:\d{2}$/m);
  assert.ok(report.includes('car: P5 (DF) | 车系: P5'));
  assert.ok(report.includes('[cloud]'));
  assert.ok(report.includes('cloudcap type=DF src=frontSeatHeat:function'));
  assert.ok(report.includes('vehiclefunctions type=DF total=96 on=3 ::AUTO_HOLD,BLE_FLASH_LIGHT_HORN,DRIVER_SEAT_HEAT_HARDWARE'));
  assert.ok(report.includes('statusschema fields=312 domains=digital_vehicle(4/23),instant(8/188),interval(2/41) sig=9c1e77a0'));
  assert.ok(report.includes('remotecap vin=3f9a1c02 result=ok count=19 keys='));
  for (const key of CAP_KEYS_19) {
    assert.ok(report.includes(key), `19 个能力键被误伤：${key}`);
  }
  assert.ok(report.includes('[ble]'));
  assert.ok(report.includes('cap typeCode=DF bleKeyVersion=2 mtu=160 findCar=0 mqttTrunk=0 tier=verified'));
  assert.ok(report.includes('trace (2):'));
  assert.ok(report.includes('ctl cmd=1 ack=200'));
  assert.ok(report.includes('[cloud trace]'));
  assert.ok(report.includes('cloudcmd cap=hvacDefrost'));
  assert.ok(report.length <= HEALTH_REPORT_MAX_CHARS, `报告长度 ${report.length}`);
  // 确定性：同输入两次输出完全一致。
  assert.equal(renderHealthReport(input), report);
});

test('renderHealthReport：unsupported 车型输出 cloudkey 摘要段（无原始值）', () => {
  const snap = baseSnapshot({
    typeCode: 'FE',
    cloud: {
      keyMeta: {
        at: NOW,
        result: 'ok',
        createCheck: {
          hasBleKey: false,
          hasNfcPhoneKey: false,
          fields: 'hasBleKey:boolean,hasNfcPhoneKey:boolean',
        },
        cardInfo: {
          cardCount: 1,
          fields: 'cardNo:string(16),nickName:string(2),status:number',
          cardNoHashes: ['4a1c9f02'],
          statuses: [1],
        },
        bleInfo: {
          slaveCount: 3,
          fields: 'hv:string(3),macAddress:string(17),partNo:string(15),slaveMacList:array(3),uid:number,vin:string(17)',
          slaveFields: 'mac:string(17),name:string(4)',
          macHash: '7f3a1b02',
          hasPartNo: true,
          hvShape: 'string(3)',
        },
      },
    },
    ble: {
      cap: {
        typeCode: 'FE',
        bleKeyVersion: 3,
        mtu: 200,
        findCar: true,
        mqttTrunk: true,
        tier: 'unsupported',
        at: NOW,
      },
      trace: [],
    },
  });
  const report = renderHealthReport({
    appVersion: '0.19.0',
    appVersionCode: 10639,
    capturedAt: NOW,
    modelName: 'G7',
    typeCode: 'FE',
    snapshot: snap,
  });
  assert.ok(report.includes('cap typeCode=FE bleKeyVersion=3 mtu=200 findCar=1 mqttTrunk=1 tier=unsupported'));
  assert.ok(report.includes('cloudkey: create/check hasBleKey=0 hasNfcPhoneKey=0 fields=hasBleKey:boolean,hasNfcPhoneKey:boolean'));
  assert.ok(report.includes('cards=1 fields=cardNo:string(16),nickName:string(2),status:number hashes=4a1c9f02 statuses=1'));
  assert.ok(report.includes('bleinfo slaves=3 fields=hv:string(3),macAddress:string(17),partNo:string(15),slaveMacList:array(3),uid:number,vin:string(17)'));
  assert.ok(report.includes('slaveFields=mac:string(17),name:string(4)'));
  assert.ok(report.includes('mac=7f3a1b02'));
  assert.ok(report.length <= HEALTH_REPORT_MAX_CHARS);
});

test('renderHealthReport：cloudkey 分段控长，优先保留 bleinfo/cards 且不截半个字段形状', () => {
  const longFields = Array.from({ length: 40 }, (_, i) => `field_${i}:string(${i + 1})`).join(',');
  const snap = baseSnapshot({
    typeCode: 'FE',
    cloud: {
      keyMeta: {
        at: NOW,
        result: 'ok',
        createCheck: { hasBleKey: true, hasNfcPhoneKey: false, fields: longFields },
        cardInfo: {
          cardCount: 2,
          fields: 'cardNo:string(16),nickName:string(2),status:number',
          cardNoHashes: ['4a1c9f02'],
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
      cap: {
        typeCode: 'FE',
        bleKeyVersion: 3,
        mtu: 200,
        findCar: true,
        mqttTrunk: true,
        tier: 'unsupported',
        at: NOW,
      },
      trace: [],
    },
  });
  const report = renderHealthReport({
    appVersion: '0.19.0',
    appVersionCode: 10639,
    capturedAt: NOW,
    modelName: 'G7',
    typeCode: 'FE',
    snapshot: snap,
  });
  const keyLine = report.split('\n').find((line) => line.startsWith('cloudkey: '));
  assert.ok(keyLine, '报告缺少 cloudkey 行');
  assert.ok(keyLine!.length <= 400, `cloudkey 行超长：${keyLine!.length}`);
  assert.ok(keyLine!.includes('bleinfo slaves=2'), '超长时丢失 bleinfo');
  assert.ok(keyLine!.includes('mac=7f3a1b02'), '超长时丢失 bleinfo mac');
  assert.ok(keyLine!.includes('cards=2'), '超长时丢失 cards 摘要');
  assert.ok(keyLine!.includes('cardNo:string(16)'), '超长时丢失 cards 字段形状');
  // 任何 `name:type(n)` 形状都必须是完整的，不得出现 `vin:string(1` 这类截断。
  for (const token of keyLine!.match(/[A-Za-z0-9_]+:string\(\d+\)?/g) ?? []) {
    assert.match(token, /:string\(\d+\)$/, `字段形状被截断：${token}`);
  }
  assert.ok(!keyLine!.includes('vin:string(1)'), '字段形状被二次改写');
});

test('renderHealthReport：remotecap error 行保留 shape=', () => {
  const snap = baseSnapshot({
    cloud: {
      remoteCapabilities: {
        result: 'error',
        code: 502,
        shape: 'capabilities:array(1),vin:string(5)',
        at: NOW,
      },
    },
  });
  const report = renderHealthReport({
    appVersion: '0.19.0',
    appVersionCode: 10639,
    capturedAt: NOW,
    modelName: 'P5',
    typeCode: 'DF',
    snapshot: snap,
  });
  assert.ok(report.includes('remotecap vin=3f9a1c02 result=error code=502 shape=capabilities:array(1),vin:string(5)'));
});

test('renderHealthReport：极限输入（100 条 trace + 200 个 function 键）裁剪到 ≤4000 并标省略', () => {
  const longLine = (i: number) =>
    `ctl cmd=${i} ack=200 ` + 'z'.repeat(150);
  const trace = Array.from({ length: 100 }, (_, i) => ({ at: NOW + i, line: longLine(i) }));
  const on = Array.from({ length: 200 }, (_, i) => `FUNCTION_KEY_${String(i).padStart(4, '0')}`);
  const snap = baseSnapshot({
    cloud: {
      cloudCap: fullSnapshot().cloud.cloudCap,
      vehicleFunctions: { type: 'DF', total: 200, on, at: NOW },
      statusSchema: fullSnapshot().cloud.statusSchema,
      remoteCapabilities: { result: 'ok', count: 19, keys: [...CAP_KEYS_19], at: NOW },
    },
    ble: { cap: fullSnapshot().ble.cap, trace },
    cloudTrace: Array.from({ length: 30 }, (_, i) => ({
      at: NOW + i,
      line: `cloudcmd cap=trunk cmd=trunk.open ref=abcd${String(i).padStart(4, '0')} ` + 'q'.repeat(100),
    })),
  });
  const report = renderHealthReport({
    appVersion: '0.19.0',
    appVersionCode: 10639,
    capturedAt: NOW,
    modelName: 'P5',
    typeCode: 'DF',
    snapshot: snap,
  });
  assert.ok(report.length <= HEALTH_REPORT_MAX_CHARS, `报告长度 ${report.length}`);
  assert.ok(report.includes('条已省略'), report.slice(-500));
  assert.ok(report.includes('…(+'));
  // 已省略标记之外仍保留固定头与 [cloud] 摘要。
  assert.ok(report.includes('=== 小鹏友 · 车型体检报告 v1 ==='));
  assert.ok(report.includes('[cloud]'));
});

// ── 7. 负向隐私锁死 ──

test('负向隐私锁死：脏输入进快照 → 报告 0 命中原始敏感值', () => {
  const b64Material = Buffer.from('XPBKTH').toString('base64') + 'AAAA';
  const hexMaterial = '5850424b5448deadbeef';
  const dirtyTrace = [
    `ctl vin=${FAKE_VIN} mac=${FAKE_MAC} mobile=${FAKE_MOBILE} plateNo=${FAKE_PLATE}`,
    `fallback lat=${LAT} lon=${LON} accessToken=SECRETTOKEN123 cardNo=6222000012345678 nickName=张三`,
    `ctl XPBKTHabc123 ${b64Material} ${hexMaterial} 地点 粤B12345`,
  ];
  const snap = baseSnapshot({
    cloud: {
      cloudCap: `cloudcap type=DF accessToken=SECRETTOKEN123 cardNo=6222000012345678 nickName=张三 vin=${FAKE_VIN}`,
      vehicleFunctions: {
        type: 'DF',
        total: 3,
        on: [FAKE_VIN, 'AUTO_HOLD', 'WHEEL_HEAT'],
        at: NOW,
      },
      statusSchema: {
        fields: 1,
        domains: `dirty=${FAKE_MAC}`,
        sig: '9c1e77a0',
        at: NOW,
      },
      remoteCapabilities: {
        result: 'ok',
        count: 2,
        keys: ['WHEEL_HEAT', FAKE_VIN],
        at: NOW,
      },
      keyMeta: {
        at: NOW,
        result: 'ok',
        createCheck: {
          hasBleKey: false,
          hasNfcPhoneKey: false,
          fields: 'hasBleKey:boolean',
        },
        cardInfo: {
          cardCount: 1,
          fields: 'cardNo:string(16)',
          cardNoHashes: ['4a1c9f02'],
          statuses: [1],
        },
        bleInfo: {
          slaveCount: 1,
          fields: 'macAddress:string(17)',
          slaveFields: 'mac:string(17)',
          macHash: '7f3a1b02',
          hasPartNo: true,
          hvShape: 'string(3)',
        },
      },
    },
    ble: {
      cap: {
        typeCode: 'DF',
        bleKeyVersion: 2,
        mtu: 160,
        findCar: false,
        mqttTrunk: false,
        tier: 'verified',
        at: NOW,
      },
      trace: dirtyTrace.map((line, i) => ({ at: NOW + i, line })),
    },
    cloudTrace: [{ at: NOW, line: `cloudcmd cmd=x vin=${FAKE_VIN} accessToken=SECRETTOKEN123` }],
  });
  const report = renderHealthReport({
    appVersion: '0.19.0',
    appVersionCode: 10639,
    capturedAt: NOW,
    modelName: 'P5',
    typeCode: 'DF',
    snapshot: snap,
  });
  const secrets = [
    FAKE_VIN,
    FAKE_MAC,
    FAKE_MOBILE,
    FAKE_PLATE,
    String(LAT),
    String(LON),
    'XPBKTHabc123',
    b64Material,
    hexMaterial,
    'SECRETTOKEN123',
    '6222000012345678',
    '张三',
  ];
  for (const secret of secrets) {
    assert.ok(!report.includes(secret), `报告泄漏原始值「${secret}」：\n${report}`);
  }
  assert.ok(report.includes('vin:'), '17 位 VIN 应被替换为 vin:<hash>');
  assert.ok(report.includes('mac:'), '明文 MAC 应被替换为 mac:<hash>');
  assert.ok(report.includes('***'), '敏感键值应被擦成 ***');
  assert.ok(report.includes('XPBKTH:***'), '材料串应整段擦除');
  assert.ok(report.includes('lat=***'));
  assert.ok(report.includes('lon=***'));
  assert.ok(report.length <= HEALTH_REPORT_MAX_CHARS);
});
