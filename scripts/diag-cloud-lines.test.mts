/**
 * Issue #11 Phase 2 · W7b：`diag.ts` 的 7 个云控 / 体检快照日志出口。
 *
 * 这层是 App 侧把 protocol 纯函数构造函数接进 `diagLog` 的薄壳，必须守住三件事：
 * - 7 个出口每一条都能落出一行格式稳定的文本（grep 友好）；
 * - 明细闸门只关 BLE 明细（`diagBleFallback` / `diagBleCommand`）：4 类云控行与 3 类
 *   体检快照行始终写（与 cap 行一致）。云控行必须恒写：19 款不在 BLE 能力表里的车型
 *   `bleTier=unsupported` 会把闸门关掉，复用闸门就等于吞掉它们唯一的云控证据；
 * - 经过 App 侧 redactor（含材料段预擦）后，输出里没有原始 vin / token / 坐标。
 *
 * 用 `setDiagSink` 把 `diagLog` 的落盘输出抓下来（生产出口是原生 xpLog，Node 里没有）。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  diagBleCapability,
  diagBleCommand,
  diagBleFallback,
  diagCloudAck,
  diagCloudCommand,
  diagCloudDiff,
  diagCloudReject,
  diagRemoteCapabilities,
  diagStatusSchema,
  diagVehicleFunctions,
  setDiagDetail,
  setDiagSink,
} from '../apps/mobile/src/core/diag.ts';

/** 用收集器把 `diagLog` 的落盘输出抓下来（生产出口是原生 xpLog，Node 里没有）。 */
function captureDiag(fn: () => void): string[] {
  const lines: string[] = [];
  setDiagSink((tag, line) => {
    assert.equal(tag, 'diag');
    lines.push(line);
  });
  try {
    fn();
  } finally {
    setDiagSink(null);
  }
  return lines;
}

const VIN_A = 'LDC61A2A1NG654321';
const ACCESS_TOKEN = 'at_' + 'e3b0c44298fc1c14';
const LAT = 22.543096;
const LON = 114.057865;

const HASH8 = /[0-9a-f]{8}/;

// ---- 7 个出口的单行格式 --------------------------------------------------------------

test('diagCloudCommand emits a cloudcmd line with hashed ref and no raw msgId', () => {
  setDiagDetail(true);
  const lines = captureDiag(() =>
    diagCloudCommand({
      capability: 'defrostFront',
      commandId: 'hvac.defrostFront',
      serviceType: 3,
      cmdType: 4,
      cmdValue: 1,
      mode: 2,
      zone: 0,
      source: 'cloud',
      msgId: '0xabc123',
    }),
  );
  assert.equal(lines.length, 1);
  assert.match(
    lines[0],
    /^cloudcmd cap=defrostFront cmd=hvac\.defrostFront st=3 ct=4 cv=1 mode=2 zone=0 src=cloud ref=[0-9a-f]{8}$/,
  );
  assert.ok(!lines[0].includes('0xabc123'), lines[0]);
});

test('diagCloudAck emits a cloudack line with code, ok and elapsed', () => {
  setDiagDetail(true);
  const lines = captureDiag(() =>
    diagCloudAck({
      capability: 'seat',
      commandId: 'seat.driver.heat',
      msgId: 'm-1',
      code: 200,
      ok: true,
      elapsedMs: 1234,
    }),
  );
  assert.deepEqual(
    lines.map((l) => l.replace(HASH8, '<h>')),
    ['cloudack cap=seat cmd=seat.driver.heat ref=<h> code=200 ok=1 elapsedMs=1234'],
  );
  assert.ok(!lines[0].includes('m-1'), lines[0]);
});

test('diagCloudReject emits a cloudreject line and redacts the reason', () => {
  setDiagDetail(true);
  const lines = captureDiag(() =>
    diagCloudReject({
      capability: 'seat',
      commandId: 'seat.driver.heat',
      code: 500,
      message: '前置条件不满足',
    }),
  );
  assert.deepEqual(lines, [
    'cloudreject cap=seat cmd=seat.driver.heat code=500 reason=前置条件不满足',
  ]);
});

test('diagCloudDiff emits a clouddiff line for a whitelisted observable field', () => {
  setDiagDetail(true);
  const lines = captureDiag(() =>
    diagCloudDiff({
      capability: 'seat',
      commandId: 'seat.driver.heat',
      field: 'instant.seat.driver_seat_heat',
      expect: 2,
      read: 1,
      elapsedSec: 30,
    }),
  );
  assert.deepEqual(lines, [
    'clouddiff cap=seat cmd=seat.driver.heat field=instant.seat.driver_seat_heat expect=2 read=1 elapsedSec=30',
  ]);
});

test('diagVehicleFunctions emits a vehiclefunctions line with hashed vin', () => {
  setDiagDetail(true);
  const lines = captureDiag(() =>
    diagVehicleFunctions({
      vin: VIN_A,
      typeCode: 'DF',
      functions: { remoteAc: true, findCar: false },
    }),
  );
  assert.equal(lines.length, 1);
  assert.match(
    lines[0],
    /^vehiclefunctions vin=[0-9a-f]{8} type=DF total=2 :: findCar=0 remoteAc=1$/,
  );
  assert.ok(!lines[0].includes(VIN_A), lines[0]);
});

test('diagStatusSchema emits a statusschema line writing only types for sensitive paths', () => {
  setDiagDetail(true);
  const lines = captureDiag(() =>
    diagStatusSchema({
      vin: VIN_A,
      status: {
        instant: { seat: { driver_seat_heat: 1 } },
        interval: { drive: { latitude: LAT, longitude: LON } },
      },
    }),
  );
  assert.equal(lines.length, 1);
  assert.match(lines[0], /^statusschema vin=[0-9a-f]{8} fields=\d+ :: /);
  assert.ok(lines[0].includes('instant.seat.driver_seat_heat=1'), lines[0]);
  assert.ok(lines[0].includes('interval.drive.latitude=number'), lines[0]);
  assert.ok(lines[0].includes('interval.drive.longitude=number'), lines[0]);
  assert.ok(!lines[0].includes(VIN_A), lines[0]);
  assert.ok(!lines[0].includes(String(LAT)), lines[0]);
  assert.ok(!lines[0].includes(String(LON)), lines[0]);
});

test('diagRemoteCapabilities emits a remotecap line with sorted deduped keys', () => {
  setDiagDetail(true);
  const lines = captureDiag(() =>
    diagRemoteCapabilities({
      vin: VIN_A,
      result: 'ok',
      keys: ['WHEEL_HEAT', 'lower', 'FRONT_MIRROR_HEAT', 'WHEEL_HEAT'],
    }),
  );
  assert.equal(lines.length, 1);
  assert.match(
    lines[0],
    /^remotecap vin=[0-9a-f]{8} result=ok count=2 keys=FRONT_MIRROR_HEAT,WHEEL_HEAT$/,
  );
  assert.ok(!lines[0].includes(VIN_A), lines[0]);
});

// ---- 明细闸门 ----------------------------------------------------------------------

test('detail gate only suppresses BLE detail lines; 4 cloud lines and 3 snapshot lines always log', () => {
  setDiagDetail(false);
  try {
    // 4 类云控行恒写：关掉明细（多数云端车型的 bleTier=unsupported 会把闸门关掉）时也必须留证据。
    const cloudCmd = captureDiag(() =>
      diagCloudCommand({
        capability: 'trunk',
        commandId: 'trunk.open',
        serviceType: 9,
        source: 'ble',
      }),
    );
    assert.equal(cloudCmd.length, 1, 'cloudcmd 必须无视明细闸门');
    assert.match(cloudCmd[0], /^cloudcmd /);

    const cloudAck = captureDiag(() =>
      diagCloudAck({ capability: 'seat', commandId: 'x', ok: true, elapsedMs: 10 }),
    );
    assert.equal(cloudAck.length, 1, 'cloudack 必须无视明细闸门');
    assert.match(cloudAck[0], /^cloudack /);

    const cloudReject = captureDiag(() =>
      diagCloudReject({ capability: 'seat', commandId: 'x', code: 500 }),
    );
    assert.equal(cloudReject.length, 1, 'cloudreject 必须无视明细闸门');
    assert.match(cloudReject[0], /^cloudreject /);

    const cloudDiff = captureDiag(() =>
      diagCloudDiff({
        capability: 'seat',
        commandId: 'x',
        field: 'instant.seat.driver_seat_heat',
        expect: 1,
        read: 0,
        elapsedSec: 5,
      }),
    );
    assert.equal(cloudDiff.length, 1, 'clouddiff 必须无视明细闸门');
    assert.match(cloudDiff[0], /^clouddiff /);

    // 体检快照行不受闸门限制：每 vin 每会话一次的低频事实，关掉明细也要留证据。
    const functions = captureDiag(() =>
      diagVehicleFunctions({ vin: VIN_A, typeCode: 'DF', functions: { findCar: true } }),
    );
    assert.equal(functions.length, 1, 'vehiclefunctions 必须无视明细闸门');
    assert.match(functions[0], /^vehiclefunctions vin=[0-9a-f]{8} /);

    const schema = captureDiag(() =>
      diagStatusSchema({ vin: VIN_A, status: { instant: { door: { trunk_ajar_st: 1 } } } }),
    );
    assert.equal(schema.length, 1, 'statusschema 必须无视明细闸门');
    assert.match(schema[0], /^statusschema vin=[0-9a-f]{8} /);

    const remote = captureDiag(() =>
      diagRemoteCapabilities({ vin: VIN_A, result: 'ok', keys: ['WHEEL_HEAT'] }),
    );
    assert.equal(remote.length, 1, 'remotecap 必须无视明细闸门');
    assert.match(remote[0], /^remotecap vin=[0-9a-f]{8} /);

    // cap 行同样不受闸门限制（切车必写的车型能力概况）。
    const cap = captureDiag(() =>
      diagBleCapability({
        typeCode: 'FC',
        bleKeyVersion: 2,
        bleMtu: 247,
        isSupportBleFindCar: false,
        isSupportMqttTrunk: true,
        tier: 'unsupported',
      }),
    );
    assert.equal(cap.length, 1, 'cap 行必须无视明细闸门');
    assert.match(cap[0], /^cap typeCode=FC /);

    // BLE 明细行仍受闸门：关掉明细就一条都不写。
    assert.deepEqual(
      captureDiag(() => diagBleFallback({ reason: 'ack', elapsedMs: 10 })),
      [],
      'fallback 必须受明细闸门约束',
    );
    assert.deepEqual(
      captureDiag(() => diagBleCommand({ commandCode: 9, ackCode: 500 })),
      [],
      'ctl 必须受明细闸门约束',
    );
  } finally {
    setDiagDetail(true);
  }
});

// ---- 隐私红线：输出里没有原始 vin / token / 坐标 -------------------------------------

test('all 7 lines never contain raw vin, token or coordinates', () => {
  setDiagDetail(true);
  const secrets = [VIN_A, ACCESS_TOKEN, String(LAT), String(LON), '13812345678', '车主小明'];
  const status = {
    instant: { seat: { driver_seat_heat: 1 }, hvac: { hvac_temp: 23.5 } },
    interval: { drive: { latitude: LAT, longitude: LON } },
    ownerInfo: { nickName: '车主小明', mobile: '13812345678', token: ACCESS_TOKEN, vin: VIN_A },
  };
  const lines: string[] = [];
  lines.push(
    ...captureDiag(() =>
      diagCloudCommand({
        capability: 'seat',
        commandId: 'seat.driver.heat',
        serviceType: 3,
        source: 'cloud',
        msgId: VIN_A,
      }),
    ),
    ...captureDiag(() =>
      diagCloudAck({ capability: 'seat', commandId: 'seat.driver.heat', msgId: VIN_A, ok: true, elapsedMs: 1 }),
    ),
    ...captureDiag(() =>
      diagCloudReject({ capability: 'seat', commandId: 'x', code: 1, message: `token=${ACCESS_TOKEN}` }),
    ),
    ...captureDiag(() =>
      diagCloudDiff({
        capability: 'seat',
        commandId: 'x',
        field: 'interval.drive.latitude',
        expect: 1,
        read: 0,
        elapsedSec: 1,
      }),
    ),
    ...captureDiag(() =>
      diagVehicleFunctions({
        vin: VIN_A,
        typeCode: 'DF',
        functions: { token: true, findCar: true } as unknown as Record<string, boolean>,
      }),
    ),
    ...captureDiag(() => diagStatusSchema({ vin: VIN_A, status })),
    ...captureDiag(() =>
      diagRemoteCapabilities({ vin: VIN_A, result: 'error', code: 502 }),
    ),
  );
  assert.equal(lines.length, 7);
  for (const line of lines) {
    for (const secret of secrets) {
      assert.ok(!line.includes(secret), `日志行泄漏原文「${secret}」：${line}`);
    }
  }
});
