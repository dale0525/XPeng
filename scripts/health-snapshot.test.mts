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
  assert.equal(HEALTH_CLOUD_TRACE_MAX_LINES, 24);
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

test('compact statusschema：保留充电口 4 个原始整数枚举，且不影响 sig', () => {
  const line =
    'statusschema vin=3f9a1c02 fields=8 ::' +
    'instant.charge.fast_charge_port_status=2 instant.charge.slow_charge_port_status=2 ' +
    'instant.charge.charge_gun_status=0 instant.charge.charge_connector_status=1 ' +
    'instant.seat.driver_seat_heat=1 instant.vin=string';
  const patch = compactDiagLineForSnapshot(line, NOW);
  const ss = patch?.cloud?.statusSchema;
  assert.deepEqual(ss?.chargePort, { fast: 2, slow: 2, gun: 0, conn: 1 });
  // sig 仍按 path=type 计算：4 个 charge 路径只贡献 `=number`，原始值不进 canonical。
  const canonical = [
    'instant.charge.charge_connector_status=number',
    'instant.charge.charge_gun_status=number',
    'instant.charge.fast_charge_port_status=number',
    'instant.charge.slow_charge_port_status=number',
    'instant.seat.driver_seat_heat=number',
    'instant.vin=string',
  ].join('\n');
  assert.equal(ss?.sig, shortHash('schema', canonical));
  // 只改 charge 值 → sig 不变，但 chargePort 反映最新值（实时刷新的数据基础）。
  const line2 = line.replace('fast_charge_port_status=2', 'fast_charge_port_status=0');
  const ss2 = compactDiagLineForSnapshot(line2, NOW)?.cloud?.statusSchema;
  assert.equal(ss2?.sig, ss?.sig);
  assert.equal(ss2?.chargePort?.fast, 0);
});

test('compact statusschema：充电口仅收非负安全整数，缺失/非整数/负数/越界一律记 -', () => {
  const line =
    'statusschema vin=3f9a1c02 fields=8 ::' +
    'instant.charge.fast_charge_port_status=2.5 ' + // 非整数
    'instant.charge.slow_charge_port_status=-1 ' + // 负整数
    'instant.charge.charge_gun_status=99999999999999999999 ' + // 越界（非安全整数）
    // conn 缺失
    'instant.seat.driver_seat_heat=1 instant.vin=string instant.hvac.hvac_on=true';
  const cp = compactDiagLineForSnapshot(line, NOW)?.cloud?.statusSchema?.chargePort;
  // 4 个字段均无效/缺失：chargePort 为空对象，渲染时全部记 `-`。
  assert.deepEqual(cp, {});

  // 部分有效：只保留合法字段。
  const partial = compactDiagLineForSnapshot(
    'statusschema vin=3f9a1c02 fields=2 ::' +
      'instant.charge.fast_charge_port_status=0 instant.vin=string',
    NOW,
  )?.cloud?.statusSchema?.chargePort;
  assert.deepEqual(partial, { fast: 0 });

  // 行内完全没有充电口字段：不带 chargePort 键（旧车/旧快照输出不变）。
  const none = compactDiagLineForSnapshot(
    'statusschema vin=3f9a1c02 fields=1 ::instant.vin=string',
    NOW,
  )?.cloud?.statusSchema;
  assert.equal(none?.chargePort, undefined);
});

test('chargePort 归一化：旧快照无该字段不报错；新快照读回/序列化往返保留并校验', () => {
  const base = {
    v: 1,
    bucket: '3f9a1c02',
    updatedAt: NOW,
    typeCode: 'DF',
    ble: { trace: [] },
    cloudTrace: [],
  };
  // 旧快照（无 chargePort）：解析不报错，字段为 undefined。
  const oldSnap = parseHealthSnapshot(
    JSON.stringify({
      ...base,
      cloud: { statusSchema: { fields: 312, domains: 'instant(8/188)', sig: '9c1e77a0', at: NOW } },
    }),
  );
  assert.ok(oldSnap);
  assert.equal(oldSnap?.cloud.statusSchema?.chargePort, undefined);

  // 新快照：normalizeCloud 保留合法 chargePort。
  const newSnap = parseHealthSnapshot(
    JSON.stringify({
      ...base,
      cloud: {
        statusSchema: {
          fields: 312,
          domains: 'instant(8/188)',
          sig: '9c1e77a0',
          at: NOW,
          chargePort: { fast: 2, slow: 2, gun: 0, conn: 1 },
        },
      },
    }),
  );
  assert.deepEqual(newSnap?.cloud.statusSchema?.chargePort, { fast: 2, slow: 2, gun: 0, conn: 1 });

  // 脏字段（非整数/负数/字符串）逐个丢弃，只留合法项。
  const dirty = parseHealthSnapshot(
    JSON.stringify({
      ...base,
      cloud: {
        statusSchema: {
          fields: 1,
          domains: 'instant(1/1)',
          sig: 'aaaaaaaa',
          at: NOW,
          chargePort: { fast: 2.5, slow: -1, gun: 3, conn: 'x' },
        },
      },
    }),
  );
  assert.deepEqual(dirty?.cloud.statusSchema?.chargePort, { gun: 3 });

  // 序列化 → 解析往返仍保留。
  const roundtrip = parseHealthSnapshot(serializeHealthSnapshot(newSnap!));
  assert.deepEqual(roundtrip?.cloud.statusSchema?.chargePort, { fast: 2, slow: 2, gun: 0, conn: 1 });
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

test('renderStatusSchema：行尾追加脱敏 chargePort（缺失记 -），无 chargePort 时保持旧格式', () => {
  const withPort = baseSnapshot({
    cloud: {
      statusSchema: {
        fields: 312,
        domains: 'instant(8/188)',
        sig: '9c1e77a0',
        at: NOW,
        chargePort: { fast: 2, slow: 2, gun: 0, conn: 1 },
      },
    },
  });
  const report = renderHealthReport({
    appVersion: '0.21.5',
    appVersionCode: 1,
    capturedAt: NOW,
    modelName: 'P5',
    typeCode: 'DF',
    snapshot: withPort,
  });
  assert.ok(
    report.includes(
      'statusschema fields=312 domains=instant(8/188) sig=9c1e77a0 chargePort=fast:2,slow:2,gun:0,conn:1',
    ),
    report,
  );

  // 部分缺失：缺失字段渲染 `-`（只给 fast:0）。
  const partial = baseSnapshot({
    cloud: {
      statusSchema: { fields: 1, domains: 'instant(1/1)', sig: 'aaaaaaaa', at: NOW, chargePort: { fast: 0 } },
    },
  });
  const partialReport = renderHealthReport({
    appVersion: '0.21.5',
    appVersionCode: 1,
    capturedAt: NOW,
    modelName: 'P5',
    typeCode: 'DF',
    snapshot: partial,
  });
  assert.ok(partialReport.includes('chargePort=fast:0,slow:-,gun:-,conn:-'), partialReport);
});

test('renderHealthReport：带 chargePort 的满载报告仍 ≤4000，chargePort 不被 trace 裁剪丢掉', () => {
  const trace = Array.from({ length: 220 }, (_, i) => ({
    at: NOW - i * 1000,
    line: `cloudcmd cap=hvacDefrost cmd=hvac.defrostFront.on st=3 ct=16 cv=1 mode=- zone=- src=cloud ref=${i.toString(16)}`,
  }));
  const snap = fullSnapshot();
  snap.cloud.statusSchema = {
    fields: 312,
    domains: 'digital_vehicle(4/23),instant(8/188),interval(2/41)',
    sig: '9c1e77a0',
    at: NOW,
    chargePort: { fast: 2, slow: 2, gun: 0, conn: 1 },
  };
  snap.cloudTrace = trace;
  const report = renderHealthReport({
    appVersion: '0.21.5',
    appVersionCode: 1,
    capturedAt: NOW,
    modelName: 'P5',
    typeCode: 'DF',
    snapshot: snap,
  });
  assert.ok(report.length <= HEALTH_REPORT_MAX_CHARS, `报告长度 ${report.length}`);
  assert.ok(report.includes('chargePort=fast:2,slow:2,gun:0,conn:1'), 'chargePort 被误裁');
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

// ── 8. 多车型适配实验室：三段摘要 schema / 报告段落 / 4000 预算 ──

import {
  HEALTH_REPORT_RANGING_MAX_CHARS,
  HEALTH_REPORT_CLOUD_KEY_MAX_CHARS,
  HEALTH_REPORT_V3_MAX_CHARS,
  normalizeRangingSummary,
  normalizeV3CloudKeySurvey,
  normalizeV3LinkSurvey,
} from '../apps/mobile/src/core/health-snapshot.ts';
import type {
  RangingSummary,
  V3CloudKeySurvey,
  V3LinkSurvey,
} from '../packages/protocol/src/health-ranging-types.ts';

const FAKE_TOKEN_MATERIAL = 'a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6';

function rangingFixture(overrides: Partial<RangingSummary> = {}): RangingSummary {
  return {
    at: NOW,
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

function v3CloudKeyFixture(): V3CloudKeySurvey {
  return {
    at: NOW,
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
      { api: 'keyListByProtocol', status: 'blocked', code: 'IFAA' },
      { api: 'getAuthData', status: 'ok', code: 0, count: 3 },
    ],
  };
}

function v3LinkFixture(): V3LinkSurvey {
  return {
    at: NOW,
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

function sectionLines(report: string, header: string): string[] {
  const lines = report.split('\n');
  const start = lines.findIndex((line) => line.startsWith(header));
  if (start < 0) return [];
  const out = [lines[start]];
  for (let i = start + 1; i < lines.length; i += 1) {
    if (!lines[i].startsWith('  ')) break;
    out.push(lines[i]);
  }
  return out;
}

test('ble.ranging / v3cloud / v3link：schema 往返、白名单归一化、脏字段与材料丢弃', () => {
  const snap = baseSnapshot({
    ble: {
      cap: {
        typeCode: 'EF',
        bleKeyVersion: 2,
        mtu: 160,
        findCar: false,
        mqttTrunk: false,
        tier: 'theoretical',
        at: NOW,
      },
      trace: [{ at: NOW, line: 'ctl cmd=1 ack=200' }],
      ranging: {
        ...rangingFixture(),
        // 脏附加字段（非契约）：必须被丢弃。
        mac: FAKE_MAC,
        vin: FAKE_VIN,
        lat: LAT,
        lon: LON,
        mobile: FAKE_MOBILE,
      } as RangingSummary,
      v3cloud: {
        ...v3CloudKeyFixture(),
        mac: FAKE_MAC,
        vin: FAKE_VIN,
        token: FAKE_TOKEN_MATERIAL,
        steps: [
          ...v3CloudKeyFixture().steps,
          { api: FAKE_VIN, status: 'ok', code: 0 },
          { api: 'getKeyInfo', status: 'bogus', code: 0 },
          { api: 'getKeyInfo', status: 'error', code: FAKE_MAC, shape: FAKE_TOKEN_MATERIAL },
        ],
      } as V3CloudKeySurvey,
      v3link: {
        ...v3LinkFixture(),
        vin: FAKE_VIN,
        mac: FAKE_MAC,
        services: [
          ...(v3LinkFixture().services ?? []),
          { uuid: FAKE_MAC, chars: [{ uuid: '0000ed28-0003', props: ['WRITE'] }] },
          { uuid: FAKE_TOKEN_MATERIAL, chars: [] },
        ],
        phases: [
          ...(v3LinkFixture().phases ?? []),
          { stage: 'auth0', status: FAKE_MAC, code: 1 },
          { stage: 'rke', status: 'ok', code: 0 },
        ],
      } as V3LinkSurvey,
    },
  });
  const raw = serializeHealthSnapshot(snap);
  const parsed = parseHealthSnapshot(raw);
  assert.ok(parsed);
  assert.deepEqual(parsed, trimSnapshot(snap));
  // 摘要字段按契约完整往返。
  assert.deepEqual(parsed.ble.ranging, rangingFixture());
  assert.equal(parsed.ble.v3cloud?.keyIdHit, true);
  assert.equal(parsed.ble.v3cloud?.authDataCount, 3);
  assert.deepEqual(
    parsed.ble.v3cloud?.steps.map((s) => `${s.api}:${s.status}`),
    ['getKeyInfoList:ok', 'getKeyInfo:absent', 'keyListByProtocol:blocked', 'getAuthData:ok', 'getKeyInfo:error'],
  );
  assert.equal(parsed.ble.v3link?.found, true);
  assert.equal(parsed.ble.v3link?.mtu, 247);
  assert.equal(parsed.ble.v3link?.mtuTooSmall, true);
  assert.equal(parsed.ble.v3link?.cccd, 'indication');
  assert.equal(parsed.ble.v3link?.services?.length, 1, 'MAC / 长 hex 形态的 UUID 必须被丢弃');
  assert.equal(parsed.ble.v3link?.services?.[0].uuid, '0000ed28-0000-1000-8000-00805f9b34fb');
  assert.deepEqual(
    parsed.ble.v3link?.phases?.map((p) => `${p.stage}:${p.status}`),
    ['auth0:ok', 'auth1:timeout', 'rke:ok'],
  );
  // 快照 JSON 零材料/零标识泄漏。
  for (const secret of [FAKE_VIN, FAKE_MAC, FAKE_MOBILE, String(LAT), String(LON), FAKE_TOKEN_MATERIAL]) {
    assert.ok(!raw.includes(secret), `快照 JSON 泄漏「${secret}」`);
  }
  // 缺关键数值的 ranging 整块丢弃；非法子字段不阻止其余合法字段。
  const bad = parseHealthSnapshot(
    JSON.stringify({
      ...JSON.parse(raw),
      ble: { trace: [], ranging: { at: NOW, n: 1, hist: [1], trend: 1 }, v3cloud: { at: NOW, steps: 'x' } },
    }),
  );
  assert.equal(bad?.ble.ranging, undefined);
  assert.deepEqual(bad?.ble.v3cloud, { at: NOW, steps: [], keyIdHit: false });
  assert.deepEqual(normalizeRangingSummary(null), undefined);
  assert.deepEqual(normalizeV3CloudKeySurvey(null), undefined);
  assert.deepEqual(normalizeV3LinkSurvey(null), undefined);
});

test('ble.ranging 摘要体量：JSON.stringify ≤ 250 字节（含上限边界值）', () => {
  const typical = rangingFixture();
  const typicalBytes = Buffer.byteLength(JSON.stringify(typical), 'utf8');
  assert.ok(typicalBytes <= 250, `典型 ranging 体量 ${typicalBytes} > 250`);
  const worst = rangingFixture({
    win: 1_000_000,
    n: 1_000_000,
    miss: 1_000_000,
    hist: [1_000_000, 1_000_000, 1_000_000, 1_000_000, 1_000_000, 1_000_000, 1_000_000, 1_000_000],
    p50: -9999,
    p90: -9999,
    nearHits: 1_000_000,
    farHits: 1_000_000,
  });
  const worstBytes = Buffer.byteLength(JSON.stringify(worst), 'utf8');
  assert.ok(worstBytes <= 250, `上限边界 ranging 体量 ${worstBytes} > 250`);
});

test('trimSnapshot：24+12 饱和 trace + 三段摘要仍 ≤8000 且摘要保留', () => {
  const trace: TraceLine[] = Array.from({ length: 24 }, (_, i) => ({
    at: NOW + i,
    line: `ctl cmd=${i} ack=200 ${'x'.repeat(150)}`,
  }));
  const cloudTrace: TraceLine[] = Array.from({ length: 12 }, (_, i) => ({
    at: NOW + i,
    line: `cloudcmd cap=hvac cmd=hvac.on ref=abcd${i} ${'y'.repeat(130)}`,
  }));
  const snap = baseSnapshot({
    cloud: {
      cloudCap: fullSnapshot().cloud.cloudCap,
      vehicleFunctions: fullSnapshot().cloud.vehicleFunctions,
      statusSchema: fullSnapshot().cloud.statusSchema,
      remoteCapabilities: fullSnapshot().cloud.remoteCapabilities,
    },
    ble: {
      cap: fullSnapshot().ble.cap,
      trace,
      ranging: rangingFixture(),
      v3cloud: v3CloudKeyFixture(),
      v3link: v3LinkFixture(),
    },
    cloudTrace,
  });
  const serialized = serializeHealthSnapshot(snap);
  assert.ok(
    serialized.length <= HEALTH_SNAPSHOT_MAX_CHARS,
    `饱和序列化长度 ${serialized.length} 超过 8000`,
  );
  const trimmed = trimSnapshot(snap);
  assert.ok(trimmed.ble.trace.length <= HEALTH_TRACE_MAX_LINES);
  assert.ok(trimmed.cloudTrace.length <= HEALTH_CLOUD_TRACE_MAX_LINES);
  // 摘要不被 trace 裁剪挤掉。
  assert.deepEqual(trimmed.ble.ranging, rangingFixture());
  assert.ok(trimmed.ble.v3cloud);
  assert.ok(trimmed.ble.v3link);
  const parsed = parseHealthSnapshot(serialized);
  assert.ok(parsed);
  assert.deepEqual(parsed.ble.ranging, rangingFixture());
  assert.ok(parsed.ble.v3cloud && parsed.ble.v3link);
});

test('renderHealthReport：新增三段渲染含关键字、各段硬上限、排在 trace 前、无敏感值', () => {
  const snap = baseSnapshot({
    cloud: fullSnapshot().cloud,
    ble: {
      cap: fullSnapshot().ble.cap,
      trace: fullSnapshot().ble.trace,
      ranging: rangingFixture(),
      v3cloud: v3CloudKeyFixture(),
      v3link: v3LinkFixture(),
    },
    cloudTrace: fullSnapshot().cloudTrace,
  });
  const input = {
    appVersion: '0.19.0',
    appVersionCode: 10639,
    capturedAt: NOW,
    modelName: 'P7i',
    typeCode: 'EF',
    snapshot: snap,
  };
  const report = renderHealthReport(input);
  // 关键字齐。
  for (const keyword of [
    '[ranging]',
    'hist=0/0/1/2/3/2/0/0',
    'p50=-72',
    'p90=-65',
    'trend=1',
    'near=3',
    'far=2',
    '[cloud key]',
    'keyIdHit=1',
    'auth=3',
    'steps=getKeyInfoList:ok',
    'getKeyInfo:absent',
    'getKeyInfo:absent'.length > 0 ? 'keyListByProtocol:blocked' : '',
    '[v3]',
    'found=1',
    'mtu=247',
    'mtuTooSmall=1',
    'cccd=indication',
    'fallback=mtuTooSmall',
    'phases=auth0:ok(0) auth1:timeout(7)',
    'topo svc=1 chars=2',
  ]) {
    if (keyword) assert.ok(report.includes(keyword), `报告缺少关键字「${keyword}」：\n${report}`);
  }
  // 段落顺序：[ranging] → [cloud key] → [v3] → trace → [cloud trace]。
  const rangingAt = report.indexOf('[ranging]');
  const cloudKeyAt = report.indexOf('[cloud key]');
  const v3At = report.indexOf('[v3]');
  const traceAt = report.indexOf('trace (2):');
  const cloudTraceAt = report.indexOf('[cloud trace]');
  assert.ok(rangingAt > 0 && cloudKeyAt > rangingAt && v3At > cloudKeyAt, '三段顺序应为 ranging → cloud key → v3');
  assert.ok(traceAt > v3At, '三段必须排在 trace 之前');
  assert.ok(cloudTraceAt > traceAt);
  // 各段硬上限。
  const rangingSection = sectionLines(report, '[ranging]');
  const cloudKeySection = sectionLines(report, '[cloud key]');
  const v3Section = sectionLines(report, '[v3]');
  assert.ok(rangingSection.join('\n').length <= HEALTH_REPORT_RANGING_MAX_CHARS);
  assert.ok(cloudKeySection.join('\n').length <= HEALTH_REPORT_CLOUD_KEY_MAX_CHARS);
  assert.ok(v3Section.join('\n').length <= HEALTH_REPORT_V3_MAX_CHARS);
  assert.equal(HEALTH_REPORT_RANGING_MAX_CHARS, 220);
  assert.equal(HEALTH_REPORT_CLOUD_KEY_MAX_CHARS, 150);
  assert.equal(HEALTH_REPORT_V3_MAX_CHARS, 220);
  // 隐私：三段不得含 MAC/VIN/手机号/车牌/坐标/材料。
  for (const secret of [FAKE_VIN, FAKE_MAC, FAKE_MOBILE, FAKE_PLATE, String(LAT), String(LON), FAKE_TOKEN_MATERIAL]) {
    assert.ok(!report.includes(secret), `报告泄漏「${secret}」：\n${report}`);
  }
  assert.ok(report.length <= HEALTH_REPORT_MAX_CHARS);
  assert.equal(renderHealthReport(input), report, '含三段的报告渲染必须确定');
});

test('renderHealthReport：脏三段输入（材料藏在允许字段里）→ 报告 0 命中敏感值', () => {
  const dirtyTrace: TraceLine[] = [];
  const snap = baseSnapshot({
    ble: {
      trace: dirtyTrace,
      ranging: rangingFixture(),
      v3cloud: {
        at: NOW,
        keyIdHit: false,
        steps: [
          { api: 'getKeyInfoList', status: 'error', code: FAKE_VIN, shape: `x=${FAKE_MAC}` },
          { api: `k${FAKE_MOBILE}`, status: 'ok' },
          { api: 'getKeyInfo', status: 'blocked', code: 403, keyIdHash: FAKE_TOKEN_MATERIAL },
        ],
      } as V3CloudKeySurvey,
      v3link: {
        at: NOW,
        found: false,
        fallbackReason: FAKE_PLATE,
        cccd: FAKE_MOBILE,
        services: [{ uuid: `00:11:22:33:44:55`, chars: [{ uuid: 'zz', props: ['WRITE'] }] }],
        phases: [{ stage: 'auth0', status: `lat=${LAT}` }, { stage: 'auth1', status: 'error', code: 1 }],
      } as V3LinkSurvey,
    },
  });
  const report = renderHealthReport({
    appVersion: '0.19.0',
    appVersionCode: 10639,
    capturedAt: NOW,
    modelName: 'P7i',
    typeCode: 'EF',
    snapshot: snap,
  });
  for (const secret of [
    FAKE_VIN,
    FAKE_MAC,
    FAKE_MOBILE,
    FAKE_PLATE,
    String(LAT),
    String(LON),
    FAKE_TOKEN_MATERIAL,
    '00:11:22:33:44:55',
  ]) {
    assert.ok(!report.includes(secret), `脏三段输入泄漏「${secret}」：\n${report}`);
  }
  assert.ok(report.includes('[ranging]'));
  assert.ok(report.includes('[cloud key]'));
  assert.ok(report.includes('[v3]'));
  assert.ok(report.length <= HEALTH_REPORT_MAX_CHARS);
});

test('renderHealthReport：未触发三段时不输出对应段、绝不写死「未接入」', () => {
  const base = renderHealthReport({
    appVersion: '0.19.0',
    appVersionCode: 10639,
    capturedAt: NOW,
    modelName: 'P5',
    typeCode: 'DF',
    snapshot: fullSnapshot(),
  });
  for (const header of ['[ranging]', '[cloud key]', '[v3]']) {
    assert.ok(!base.includes(header), `未触发时不应输出 ${header}`);
  }
  assert.ok(!base.includes('未接入'), '绝不写死「未接入」');
  // 仅触发 ranging：只多出 [ranging]。
  const onlyRanging = renderHealthReport({
    appVersion: '0.19.0',
    appVersionCode: 10639,
    capturedAt: NOW,
    modelName: 'P7i',
    typeCode: 'EF',
    snapshot: baseSnapshot({
      ble: { trace: [], ranging: rangingFixture() },
    }),
  });
  assert.ok(onlyRanging.includes('[ranging]'));
  assert.ok(!onlyRanging.includes('[cloud key]'));
  assert.ok(!onlyRanging.includes('[v3]'));
});

test('renderHealthReport：新增三段超长时渲染即硬截断到各自上限', () => {
  const manySteps: V3CloudKeySurvey['steps'] = Array.from({ length: 8 }, (_, i) => ({
    api: `getKeyInfoList${i}`,
    status: 'ok' as const,
    code: 0,
    keyIdLen: 16,
    keyIdHash: 'abcd1234',
    count: 3,
    shape: 'aVeryLongFieldShapeName:array(3),anotherLongFieldName:string(17)',
  }));
  const manyServices: NonNullable<V3LinkSurvey['services']> = Array.from({ length: 4 }, (_, i) => ({
    uuid: `0000ed2${i}-0000-1000-8000-00805f9b34fb`,
    chars: Array.from({ length: 6 }, (_, j) => ({
      uuid: `0000ed2${i}-000${j}-1000-8000-00805f9b34fb`,
      props: ['WRITE', 'NOTIFY', 'INDICATE', 'READ'],
    })),
  }));
  const snap = baseSnapshot({
    ble: {
      trace: [],
      ranging: rangingFixture({
        hist: [1_000_000, 1_000_000, 1_000_000, 1_000_000, 1_000_000, 1_000_000, 1_000_000, 1_000_000],
      }),
      v3cloud: { at: NOW, keyIdHit: true, authDataCount: 3, steps: manySteps },
      v3link: {
        at: NOW,
        found: true,
        mtu: 247,
        cccd: 'indication',
        services: manyServices,
        phases: Array.from({ length: 6 }, (_, i) => ({ stage: 'auth0' as const, status: 'error', code: i })),
      },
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
  const rangingSection = sectionLines(report, '[ranging]');
  const cloudKeySection = sectionLines(report, '[cloud key]');
  const v3Section = sectionLines(report, '[v3]');
  assert.ok(rangingSection.join('\n').length <= HEALTH_REPORT_RANGING_MAX_CHARS);
  assert.ok(cloudKeySection.join('\n').length <= HEALTH_REPORT_CLOUD_KEY_MAX_CHARS);
  assert.ok(v3Section.join('\n').length <= HEALTH_REPORT_V3_MAX_CHARS);
  assert.ok(report.length <= HEALTH_REPORT_MAX_CHARS);
});

test('P0-2：多标准 SIG 服务 + 1 厂商服务 → 厂商 Service/Char UUID 与 INDICATE 在 ≤220 预算内可见', () => {
  const vendor = '0000ed28-0000-1000-8000-00805f9b34fb';
  const vendorAuth = '0000ed28-0001-1000-8000-00805f9b34fb';
  const vendorMode = '0000ed28-0002-1000-8000-00805f9b34fb';
  const snap = baseSnapshot({
    ble: {
      trace: [],
      v3link: {
        at: NOW,
        found: true,
        mtu: 247,
        cccd: 'indication',
        services: [
          {
            uuid: '00001800-0000-1000-8000-00805f9b34fb',
            chars: [{ uuid: '00002a00-0000-1000-8000-00805f9b34fb', props: ['READ'] }],
          },
          { uuid: '00001801-0000-1000-8000-00805f9b34fb', chars: [] },
          { uuid: '0000180a-0000-1000-8000-00805f9b34fb', chars: [] },
          {
            uuid: vendor,
            chars: [
              {
                uuid: vendorAuth,
                props: ['READ', 'WRITE', 'WRITE_NO_RESPONSE', 'NOTIFY', 'INDICATE'],
              },
              { uuid: vendorMode, props: ['READ'] },
            ],
          },
        ],
      },
    },
  });
  const report = renderHealthReport({
    appVersion: '0.19.0',
    appVersionCode: 10639,
    capturedAt: NOW,
    modelName: 'P7i',
    typeCode: 'EF',
    snapshot: snap,
  });
  const line = sectionLines(report, '[v3]').join('\n');
  assert.ok(line.length <= HEALTH_REPORT_V3_MAX_CHARS, `[v3] 段 ${line.length} 超 220：\n${line}`);
  assert.ok(line.includes(vendor), `未渲染厂商 Service UUID：\n${line}`);
  assert.ok(line.includes(vendorAuth), `未渲染厂商特征 UUID：\n${line}`);
  assert.ok(line.includes('INDICATE'), `未保留 INDICATE 属性：\n${line}`);
  assert.ok(line.includes('1800'), `标准服务未压成短 UUID：\n${line}`);
  assert.ok(!line.includes('00001800-0000-1000-8000-00805f9b34fb'), `标准服务 UUID 未压缩：\n${line}`);
});

test('P0-2：normalizeV3LinkSurvey 厂商服务前置再 slice、props slice(0,5) 保留 INDICATE', () => {
  const vendor = '0000ed28-0000-1000-8000-00805f9b34fb';
  const out = normalizeV3LinkSurvey({
    at: NOW,
    found: true,
    services: [
      { uuid: '00001800-0000-1000-8000-00805f9b34fb', chars: [] },
      { uuid: '00001801-0000-1000-8000-00805f9b34fb', chars: [] },
      { uuid: '00001808-0000-1000-8000-00805f9b34fb', chars: [] },
      { uuid: '0000180a-0000-1000-8000-00805f9b34fb', chars: [] },
      {
        uuid: vendor,
        chars: [
          {
            uuid: '0000ed28-0001-1000-8000-00805f9b34fb',
            props: ['READ', 'WRITE', 'WRITE_NO_RESPONSE', 'NOTIFY', 'INDICATE', 'EXTRA_PROP'],
          },
        ],
      },
    ],
  });
  assert.ok(out);
  assert.equal(out.services.length, 4, '应保留厂商 + 3 个标准服务');
  assert.equal(out.services[0].uuid, vendor, '厂商服务必须排在最前');
  assert.deepEqual(
    out.services[0].chars[0].props,
    ['READ', 'WRITE', 'WRITE_NO_RESPONSE', 'NOTIFY', 'INDICATE'],
    'props slice(0,5) 保留 INDICATE 且丢弃第 6 个',
  );
  assert.ok(out.services.slice(1).every((svc) => svc.uuid.startsWith('000018')));
});

test('P1-2：card-info/own 步与 array(N){...} 形状不再被 normalizeV3CloudKeySurvey 丢弃', () => {
  const out = normalizeV3CloudKeySurvey({
    at: NOW,
    keyIdHit: true,
    authDataCount: 1,
    steps: [
      { api: 'card-info/own', status: 'ok', shape: 'array(2){keyId:string(32),mac:string(17)}' },
      { api: 'getAuthData', status: 'ok', shape: 'authDataList:array(1){id:number,sig:string(64)}' },
    ],
  });
  assert.ok(out);
  assert.deepEqual(
    out.steps.map((s) => `${s.api}:${s.status}`),
    ['card-info/own:ok', 'getAuthData:ok'],
    'card-info/own 与数组响应步必须保留',
  );
  assert.equal(out.steps[0].shape, 'array(2){keyId:string(32),mac:string(17)}');
  assert.equal(out.steps[1].shape, 'authDataList:array(1){id:number,sig:string(64)}');
});

test('P2-8：云端 shape `keyId:string(32)` 尾 `)` 不被误擦且段内可见（≤150）', () => {
  const report = renderHealthReport({
    appVersion: '0.19.0',
    appVersionCode: 10639,
    capturedAt: NOW,
    modelName: 'P7i',
    typeCode: 'EF',
    snapshot: baseSnapshot({
      ble: {
        trace: [],
        v3cloud: {
          at: NOW,
          keyIdHit: true,
          steps: [{ api: 'getKeyInfo', status: 'ok', code: 0, keyIdLen: 32, shape: 'keyId:string(32)' }],
        },
      },
    }),
  });
  const line = sectionLines(report, '[cloud key]').join('\n');
  assert.ok(line.length <= HEALTH_REPORT_CLOUD_KEY_MAX_CHARS, `[cloud key] 段 ${line.length} 超 150：\n${line}`);
  assert.ok(line.includes('s=keyId:string(32))'), `shape 尾部括号被误擦：\n${line}`);
});

test('renderHealthReport：典型满载 + 三段 ≤4000 且五段标题齐；饱和 trace + 三段 ≤4000 且标条已省略', () => {
  const withSections = (snap: HealthSnapshot): HealthSnapshot => ({
    ...snap,
    ble: { ...snap.ble, ranging: rangingFixture(), v3cloud: v3CloudKeyFixture(), v3link: v3LinkFixture() },
  });
  const input = {
    appVersion: '0.19.0',
    appVersionCode: 10639,
    capturedAt: NOW,
    modelName: 'P5',
    typeCode: 'DF',
  };
  // 典型满载。
  const typical = renderHealthReport({ ...input, snapshot: withSections(fullSnapshot()) });
  assert.ok(typical.length <= HEALTH_REPORT_MAX_CHARS, `典型报告长度 ${typical.length}`);
  for (const title of ['=== 小鹏友', '[cloud]', '[ble]', '[ranging]', '[cloud key]', '[v3]', '[cloud trace]']) {
    assert.ok(typical.includes(title), `典型报告缺少标题「${title}」`);
  }
  assert.ok(typical.includes('ctl cmd=1 ack=200'), '典型报告不应把 trace 挤没');
  assert.ok(typical.includes('trace (2):'));
  // 饱和 trace（24 条 ble + 12 条 cloudtrace，每行 180 字符）。
  const satTrace: TraceLine[] = Array.from({ length: 24 }, (_, i) => ({
    at: NOW + i,
    line: `ctl cmd=${i} ack=200 msgId=0x70 controlId=- controlState=- trace=${'x'.repeat(100)}`,
  }));
  const satCloudTrace: TraceLine[] = Array.from({ length: 12 }, (_, i) => ({
    at: NOW + i,
    line: `cloudcmd cap=hvacDefrost cmd=hvac.defrostFront.on ref=abcd${i} src=cloud ${'y'.repeat(80)}`,
  }));
  const saturated = renderHealthReport({
    ...input,
    snapshot: withSections(
      baseSnapshot({
        cloud: fullSnapshot().cloud,
        ble: { cap: fullSnapshot().ble.cap, trace: satTrace },
        cloudTrace: satCloudTrace,
      }),
    ),
  });
  assert.ok(saturated.length <= HEALTH_REPORT_MAX_CHARS, `饱和报告长度 ${saturated.length}`);
  assert.ok(saturated.includes('条已省略'), '饱和场景应触发 trace 逐行裁剪并标省略');
  for (const title of ['[ranging]', '[cloud key]', '[v3]', '[cloud trace]']) {
    assert.ok(saturated.includes(title), `饱和报告缺少标题「${title}」`);
  }
});

test('固定段护栏：头 + cloud + ble + ranging + cloudkey + v3（0 trace）合计 < 4000', () => {
  const longCap = `cloudcap type=DF ${Array.from({ length: 30 }, (_, i) => `k${i}=1`).join(' ')}`;
  const on = Array.from({ length: 512 }, (_, i) => `FUNCTION_KEY_${String(i).padStart(4, '0')}`);
  const manyKeys = Array.from({ length: 19 }, (_, i) => `REMOTE_CAPABILITY_KEY_${String(i).padStart(2, '0')}`);
  const longShapeSteps: V3CloudKeySurvey['steps'] = Array.from({ length: 8 }, (_, i) => ({
    api: `getKeyInfoList${i}`,
    status: 'ok',
    code: 0,
    keyIdLen: 16,
    keyIdHash: 'abcd1234',
    count: 3,
    shape: 'fieldShapeNameA:array(3),fieldShapeNameB:string(17)',
  }));
  const longServices: NonNullable<V3LinkSurvey['services']> = Array.from({ length: 4 }, (_, i) => ({
    uuid: `0000ed2${i}-0000-1000-8000-00805f9b34fb`,
    chars: Array.from({ length: 6 }, (_, j) => ({
      uuid: `0000ed2${i}-000${j}-1000-8000-00805f9b34fb`,
      props: ['WRITE', 'NOTIFY', 'INDICATE', 'READ'],
    })),
  }));
  const snap = baseSnapshot({
    cloud: {
      cloudCap: longCap,
      vehicleFunctions: { type: 'DF', total: 512, on, at: NOW },
      statusSchema: {
        fields: 512,
        domains: Array.from({ length: 30 }, (_, i) => `domain_${i}(3/2)`).join(','),
        sig: '9c1e77a0',
        at: NOW,
      },
      remoteCapabilities: { result: 'ok', count: 19, keys: manyKeys, at: NOW },
      keyMeta: {
        at: NOW,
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
          fields: 'hv:string(3),macAddress:string(17),partNo:string(15),slaveMacList:array(2),uid:number,vin:string(17)',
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
      ranging: rangingFixture(),
      v3cloud: { at: NOW, keyIdHit: true, authDataCount: 3, steps: longShapeSteps },
      v3link: {
        at: NOW,
        found: true,
        mtu: 247,
        mtuTooSmall: true,
        cccd: 'indication',
        services: longServices,
        phases: Array.from({ length: 6 }, (_, i) => ({ stage: 'auth0' as const, status: 'error', code: i })),
        fallbackReason: 'mtuTooSmall',
        elapsedMs: 1200,
      },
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
  assert.ok(report.length < HEALTH_REPORT_MAX_CHARS, `固定段合计 ${report.length} 应严格 < 4000`);
  for (const title of ['[cloud]', '[ble]', '[ranging]', '[cloud key]', '[v3]']) {
    assert.ok(report.includes(title), `固定段护栏场景缺少标题「${title}」`);
  }
  assert.ok(!report.includes('条已省略'));
});

// ── 7. v0.23.2：GATT 行压缩与 trace 预算公平 ──

test('GATT 长行压缩：180 字符内保留 2801/2802 props、实际 mtu 与 cccd', () => {
  const items = [
    '0000ed28-abab-406d-832d-7ad799b479f7/0000ed28-abab-9c8c-2801-b1a015e46d6c props=WRITE,WRITE_NO_RESPONSE',
    '0000ed28-abab-406d-832d-7ad799b479f7/0000ed28-abab-9c8c-2802-d3df573ff530 props=NOTIFY',
    ...Array.from({ length: 8 }, (_, i) =>
      '0000ed28-abab-406d-832d-7ad799b479f7/0000ed28-abab-9c8c-28' +
      String(10 + i) + '-000000000000 props=READ,NOTIFY'),
  ];
  const long = `ble gatt services=${items.join(',')} mtu=247 cccd=indicate`;
  assert.ok(long.length > HEALTH_TRACE_LINE_MAX_CHARS + 100, `样本长度 ${long.length}`);
  const out = appendTraceLine([], { at: NOW, line: long }, HEALTH_TRACE_MAX_LINES, HEALTH_TRACE_LINE_MAX_CHARS);
  assert.equal(out.length, 1);
  const line = out[0]!.line;
  assert.ok(line.length <= HEALTH_TRACE_LINE_MAX_CHARS, `压缩后仍超长：${line.length}`);
  assert.ok(line.includes('2801 props=WRITE,WRITE_NO_RESPONSE'), line);
  assert.ok(line.includes('2802 props=NOTIFY'), line);
  assert.ok(line.includes('mtu=247'), line);
  assert.ok(line.includes('cccd=indicate'), line);
  assert.ok(!line.includes('0000ed28-abab-'), 'UUID 应缩成短形式');
  assert.match(line, /,\(\+\d+\)/, '超出 180 字符时保留省略计数');
});

test('GATT 极限多服务：预留省略标记空间后仍保留 2801/2802 props、mtu 与完整 cccd', () => {
  const items = [
    '0000ed28-abab-406d-832d-7ad799b479f7/0000ed28-abab-9c8c-2801-b1a015e46d6c props=WRITE,WRITE_NO_RESPONSE,NOTIFY',
    '0000ed28-abab-406d-832d-7ad799b479f7/0000ed28-abab-9c8c-2802-d3df573ff530 props=NOTIFY,INDICATE',
    ...Array.from({ length: 60 }, (_, i) =>
      '0000ed28-abab-406d-832d-7ad799b479f7/0000ed28-abab-9c8c-' +
      String(3000 + i) + '-000000000000 props=READ,WRITE,WRITE_NO_RESPONSE,NOTIFY,INDICATE'),
  ];
  const long = `ble gatt services=${items.join(',')} mtu=517 cccd=indicate`;
  const out = appendTraceLine([], { at: NOW, line: long }, HEALTH_TRACE_MAX_LINES, HEALTH_TRACE_LINE_MAX_CHARS);
  const line = out[0]!.line;
  assert.ok(line.length <= HEALTH_TRACE_LINE_MAX_CHARS, `压缩后仍超长：${line.length}`);
  assert.ok(line.includes('2801 props=WRITE,WRITE_NO_RESPONSE,NOTIFY'), line);
  assert.ok(line.includes('2802 props=NOTIFY,INDICATE'), line);
  assert.ok(line.includes('mtu=517'), line);
  assert.ok(line.includes('cccd=indicate'), line);
  assert.match(line, /,\(\+\d+\)/);
});

test('报告预算公平：BLE trace 与云控 trace 各自保底，不因裁剪先归零', () => {
  const bleTrace: TraceLine[] = Array.from({ length: 24 }, (_, i) => ({
    at: NOW + i,
    line: `bleline=${String(i).padStart(2, '0')} vin=${FAKE_VIN} ${'b'.repeat(100)}`,
  }));
  const cloudTrace: TraceLine[] = Array.from({ length: 24 }, (_, i) => ({
    at: NOW + i,
    line: `cloudcmd cap=trunk cmd=trunk.open ref=${String(i).padStart(8, '0')} src=cloud ${'c'.repeat(80)}`,
  }));
  const report = renderHealthReport({
    appVersion: '0.23.2',
    appVersionCode: 2302,
    capturedAt: NOW,
    modelName: 'P5',
    typeCode: 'DF',
    snapshot: baseSnapshot({
      cloud: { cloudCap: 'cloudcap type=DF marker=mandatory seatHeat=1' },
      ble: { trace: bleTrace },
      cloudTrace,
    }),
  });
  assert.ok(report.length <= HEALTH_REPORT_MAX_CHARS, `报告超长：${report.length}`);
  assert.ok(report.includes('cloudcap type=DF marker=mandatory'), '必填段必须完整保留');
  const bleLines = report.match(/^  \S+ .*bleline=/gm) ?? [];
  const cloudLines = report.match(/^  \S+ .*cloudcmd /gm) ?? [];
  assert.ok(bleLines.length >= 4, `BLE trace 保底不足：${bleLines.length}`);
  assert.ok(cloudLines.length >= 4, `cloud trace 保底不足：${cloudLines.length}`);
  assert.ok(report.includes('条已省略'));
  assert.ok(!report.includes(FAKE_VIN), 'trace 中的 VIN 仍必须脱敏');
});
