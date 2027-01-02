import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  SCHEDULE_EVENT_HISTORY_SCHEMA,
  SCHEDULE_POLL_DEFAULT_INTERVAL_MINUTES,
  SCHEDULE_POLL_INTERVAL_MINUTES,
  SCHEDULE_POLLABLE_VEHICLE_FIELDS,
} from '../packages/protocol/src/index.ts';
import type { VehicleStatus } from '@xpeng/protocol/src/vehicles.ts';
import {
  VEHICLE_POLL_DEFAULT_BACKOFF_MAX_MS,
  VEHICLE_POLL_MIN_INTERVAL_MS,
  batteryPercentFromSoc,
  createVehicleStatusPoller,
  diffVehicleStatusSnapshots,
  extractVehicleStatusSnapshot,
  isValidPollIntervalMinutes,
  resolvePollIntervalMinutes,
  type VehicleStatusPollerState,
} from '../apps/mobile/src/core/vehicle-status-poller.ts';

const MINUTE = 60_000;

function baseStatus(): any {
  return {
    instant: {
      door: {
        temp_lock_st: 0,
        driver_door_lock_st: 1,
        driver_door_ajar_st: 0,
        passenger_door_ajar_st: 0,
        rear_left_door_ajar_st: 0,
        rear_right_door_ajar_st: 0,
        trunk_ajar_st: 0,
      },
      window: {
        front_left_window_position: 0,
        front_right_window_position: 0,
        rear_left_window_position: 0,
        rear_right_window_position: 0,
        sky_sun_shade_position: 0,
      },
      hvac: {
        hvac_on: 0,
        hvac_auto: 0,
        hvac_defrost: 0,
        hvac_quick_warm_mode: 0,
        hvac_quick_cool_mode: 0,
        hvac_high_temp_mode: 0,
      },
      charge: {
        battery_soc: 80,
        time_to_complete_charge_min: 0,
        reserve_charge_start_time: '',
      },
      tpms: {
        tpms_pressure_fl_warn: 0,
        tpms_pressure_fr_warn: 0,
        tpms_pressure_rl_warn: 0,
        tpms_pressure_rr_warn: 0,
      },
      ext: { soldier_camera_status: 0 },
      power: { remote_start_status: 0 },
      odometer: { total_mileage: 1000, avalible_driving_distance: 300 },
      seat: { driver_seat_heat: 0 },
    },
    interval: {
      charge: { electricity: 0, charge_rate: 0, voltage: 0 },
      drive: { latitude: 0, longitude: 0, speed: '0' },
    },
    digital_vehicle: {
      sentinel: { abnormal_vibration: 0 },
    },
    // 非白名单字段：用于证明不会进入快照或触发变化。
    vehicle: { online: true, pileConnected: false },
  };
}

function changedStatus(): any {
  const status = baseStatus();
  status.instant.door.driver_door_lock_st = 0;
  status.instant.door.driver_door_ajar_st = 1;
  status.instant.door.passenger_door_ajar_st = 1;
  status.instant.door.rear_left_door_ajar_st = 1;
  status.instant.door.rear_right_door_ajar_st = 1;
  status.instant.door.trunk_ajar_st = 1;
  status.instant.ext.soldier_camera_status = 1;
  status.digital_vehicle.sentinel.abnormal_vibration = 1;
  status.instant.power.remote_start_status = 1;
  status.instant.charge.battery_soc = 20;
  status.instant.charge.time_to_complete_charge_min = 45;
  status.instant.charge.reserve_charge_start_time = '22:00';
  status.instant.tpms.tpms_pressure_fl_warn = 1;
  status.instant.hvac.hvac_on = 1;
  status.instant.hvac.hvac_auto = 1;
  status.instant.hvac.hvac_defrost = 1;
  status.instant.hvac.hvac_quick_warm_mode = 1;
  status.instant.hvac.hvac_high_temp_mode = 1;
  // 非白名单字段同时变化，必须被忽略。
  status.instant.window.front_left_window_position = 50;
  status.instant.door.temp_lock_st = 1;
  status.instant.odometer.total_mileage = 9999;
  status.instant.seat.driver_seat_heat = 2;
  status.vehicle.online = false;
  status.vehicle.pileConnected = true;
  return status;
}

function asStatus(value: unknown): VehicleStatus {
  return value as VehicleStatus;
}

test('档位校验：仅 15/30/60 合法，默认 30，严格拒绝 <15 与非法值', () => {
  assert.deepEqual([...SCHEDULE_POLL_INTERVAL_MINUTES], [15, 30, 60]);
  assert.equal(SCHEDULE_POLL_DEFAULT_INTERVAL_MINUTES, 30);
  for (const value of [15, 30, 60]) {
    assert.equal(isValidPollIntervalMinutes(value), true);
    assert.equal(resolvePollIntervalMinutes(value), value);
  }
  for (const value of [0, 1, 5, 14, 14.9, 29, 45, 90, -15, Number.NaN, '30']) {
    assert.equal(isValidPollIntervalMinutes(value), false, `${String(value)} 应被拒绝`);
    assert.equal(resolvePollIntervalMinutes(value), null);
  }
  assert.equal(resolvePollIntervalMinutes(undefined), 30);
  assert.equal(resolvePollIntervalMinutes(null), 30);

  for (const bad of [5, 14, 45]) {
    assert.throws(
      () =>
        createVehicleStatusPoller({
          readStatus: async () => null,
          hasEnabledPollTasks: () => true,
          intervalMinutes: bad,
        }),
      (error: unknown) =>
        error instanceof Error &&
        (error as { code?: string }).code === 'E_POLL_INTERVAL',
    );
  }
  const defaultPoller = createVehicleStatusPoller({
    readStatus: async () => asStatus(baseStatus()),
    hasEnabledPollTasks: () => true,
    now: () => 1000,
  });
  assert.equal(defaultPoller.getState().lastAttemptAt, null);
});

test('任务门控：无启用轮询任务时不拉取、不产出事件并清空旧基线', async () => {
  let now = 1_000_000;
  let gate = false;
  let reads = 0;
  const poller = createVehicleStatusPoller({
    now: () => now,
    intervalMinutes: 15,
    hasEnabledPollTasks: () => gate,
    readStatus: async () => {
      reads += 1;
      return asStatus(baseStatus());
    },
  });

  const skipped = await poller.poll();
  assert.equal(skipped.skipped, true);
  assert.equal(skipped.reason, 'no_enabled_tasks');
  assert.equal(skipped.ok, false);
  assert.equal(skipped.events.length, 0);
  assert.equal(reads, 0);

  gate = true;
  const first = await poller.poll();
  assert.equal(first.ok, true);
  assert.equal(first.baselineOnly, true);
  assert.equal(reads, 1);

  gate = false;
  now += 20 * MINUTE;
  const disabled = await poller.poll();
  assert.equal(disabled.reason, 'no_enabled_tasks');
  assert.equal(reads, 1);
  assert.equal(poller.getState().baselineEstablished, false);
  assert.equal(poller.getState().snapshot, null);

  gate = true;
  now += 20 * MINUTE;
  const rebaseline = await poller.poll();
  assert.equal(rebaseline.baselineOnly, true);
  assert.equal(rebaseline.events.length, 0, '任务恢复后首拉必须重新建基线，不能对比旧快照误触');
  assert.equal(reads, 2);
});

test('首次拉取仅建基线不产出事件；后续无变化不产出，有变化才产出', async () => {
  let now = 5_000_000;
  let current = baseStatus();
  const appended: unknown[] = [];
  const poller = createVehicleStatusPoller({
    now: () => now,
    intervalMinutes: 30,
    taskId: 'task-1',
    triggerId: 'trigger-a',
    vin: 'VIN1',
    hasEnabledPollTasks: () => true,
    readStatus: async () => asStatus(current),
    createEventId: () => `evt-${appended.length + 1}`,
    appendEvent: async (entry) => {
      appended.push(entry);
      return true;
    },
  });

  const first = await poller.poll();
  assert.equal(first.ok, true);
  assert.equal(first.baselineOnly, true);
  assert.equal(first.baselineEstablished, true);
  assert.deepEqual(first.changes, []);
  assert.deepEqual(first.events, []);
  assert.equal(appended.length, 0);
  assert.equal(first.nextAllowedAt, now + 30 * MINUTE);

  now += 30 * MINUTE;
  const same = await poller.poll();
  assert.equal(same.ok, true);
  assert.equal(same.baselineOnly, false);
  assert.deepEqual(same.changes, []);
  assert.deepEqual(same.events, []);

  current = baseStatus();
  current.instant.door.driver_door_lock_st = 0;
  current.instant.charge.battery_soc = 15;
  current.instant.charge.time_to_complete_charge_min = 30;
  now += 30 * MINUTE;
  const changed = await poller.poll();
  assert.equal(changed.ok, true);
  assert.deepEqual(
    changed.changes.map((item) => item.field).sort(),
    ['vehicle.batteryPercent', 'vehicle.charging', 'vehicle.locked'],
  );
  const battery = changed.changes.find((item) => item.field === 'vehicle.batteryPercent');
  assert.deepEqual(battery, {
    field: 'vehicle.batteryPercent',
    previous: 80,
    current: 15,
  });
  assert.equal(changed.events.length, 3);
  for (const entry of changed.events) {
    assert.equal(entry.schemaVersion, SCHEDULE_EVENT_HISTORY_SCHEMA);
    assert.equal(entry.schemaVersion, 'eventHistory.v1');
    assert.equal(entry.source, 'poll');
    assert.equal(entry.type, 'vehicle.changed');
    assert.equal(entry.occurredAt, now);
    assert.equal(entry.payload.taskId, 'task-1');
    assert.equal(entry.payload.triggerId, 'trigger-a');
    assert.equal(entry.payload.vin, 'VIN1');
  }
  assert.equal(appended.length, 3);
});

test('白名单 18 项字段精准 diff，非白名单字段（online/pileConnected 等）被排除', async () => {
  assert.equal(SCHEDULE_POLLABLE_VEHICLE_FIELDS.length, 18);
  const baseline = baseStatus();
  const snapshot = extractVehicleStatusSnapshot(asStatus(baseline));
  assert.deepEqual(Object.keys(snapshot).sort(), [...SCHEDULE_POLLABLE_VEHICLE_FIELDS].sort());
  assert.equal(Object.keys(snapshot).length, 18);
  assert.equal(snapshot['vehicle.locked'], true);
  assert.equal(snapshot['vehicle.batteryPercent'], 80);
  assert.equal(snapshot['vehicle.charging'], false);
  assert.equal(snapshot['vehicle.scheduledCharging'], false);
  assert.equal(snapshot['vehicle.tirePressureWarning'], false);
  assert.equal('vehicle.online' in snapshot, false);
  assert.equal('vehicle.pileConnected' in snapshot, false);

  let now = 10_000_000;
  let current = baseline;
  const poller = createVehicleStatusPoller({
    now: () => now,
    intervalMinutes: 15,
    hasEnabledPollTasks: () => true,
    readStatus: async () => asStatus(current),
    createEventId: (() => {
      let seq = 0;
      return () => `evt-all-${++seq}`;
    })(),
  });
  await poller.poll();

  current = changedStatus();
  now += 15 * MINUTE;
  const result = await poller.poll();
  assert.equal(result.changes.length, 18);
  assert.deepEqual(
    result.changes.map((item) => item.field).sort(),
    [...SCHEDULE_POLLABLE_VEHICLE_FIELDS].sort(),
  );
  const byField = Object.fromEntries(result.changes.map((item) => [item.field, item]));
  assert.deepEqual(byField['vehicle.locked'], {
    field: 'vehicle.locked',
    previous: true,
    current: false,
  });
  assert.deepEqual(byField['vehicle.doorFrontLeftOpen'], {
    field: 'vehicle.doorFrontLeftOpen',
    previous: false,
    current: true,
  });
  assert.deepEqual(byField['vehicle.doorFrontRightOpen'], {
    field: 'vehicle.doorFrontRightOpen',
    previous: false,
    current: true,
  });
  assert.deepEqual(byField['vehicle.doorRearLeftOpen'], {
    field: 'vehicle.doorRearLeftOpen',
    previous: false,
    current: true,
  });
  assert.deepEqual(byField['vehicle.doorRearRightOpen'], {
    field: 'vehicle.doorRearRightOpen',
    previous: false,
    current: true,
  });
  assert.deepEqual(byField['vehicle.trunkOpen'], {
    field: 'vehicle.trunkOpen',
    previous: false,
    current: true,
  });
  assert.deepEqual(byField['vehicle.sentryEnabled'], {
    field: 'vehicle.sentryEnabled',
    previous: false,
    current: true,
  });
  assert.deepEqual(byField['vehicle.abnormalVibration'], {
    field: 'vehicle.abnormalVibration',
    previous: false,
    current: true,
  });
  assert.deepEqual(byField['vehicle.remoteStartActive'], {
    field: 'vehicle.remoteStartActive',
    previous: false,
    current: true,
  });
  assert.deepEqual(byField['vehicle.batteryPercent'], {
    field: 'vehicle.batteryPercent',
    previous: 80,
    current: 20,
  });
  assert.deepEqual(byField['vehicle.charging'], {
    field: 'vehicle.charging',
    previous: false,
    current: true,
  });
  assert.deepEqual(byField['vehicle.scheduledCharging'], {
    field: 'vehicle.scheduledCharging',
    previous: false,
    current: true,
  });
  assert.deepEqual(byField['vehicle.tirePressureWarning'], {
    field: 'vehicle.tirePressureWarning',
    previous: false,
    current: true,
  });
  assert.deepEqual(byField['vehicle.climateOn'], {
    field: 'vehicle.climateOn',
    previous: false,
    current: true,
  });
  assert.deepEqual(byField['vehicle.climateAuto'], {
    field: 'vehicle.climateAuto',
    previous: false,
    current: true,
  });
  assert.deepEqual(byField['vehicle.defrostOn'], {
    field: 'vehicle.defrostOn',
    previous: false,
    current: true,
  });
  assert.deepEqual(byField['vehicle.rapidTempControlOn'], {
    field: 'vehicle.rapidTempControlOn',
    previous: false,
    current: true,
  });
  assert.deepEqual(byField['vehicle.highTempSterilizationOn'], {
    field: 'vehicle.highTempSterilizationOn',
    previous: false,
    current: true,
  });
  assert.equal(result.events.length, 18);
  assert.equal(
    result.changes.some((item) => item.field === 'vehicle.online'),
    false,
  );
  assert.equal(
    result.changes.some((item) => item.field === 'vehicle.pileConnected'),
    false,
  );
});

test('缺失态不产生伪变化、不覆盖旧基线；未知→已知不误触发', async () => {
  const previous = { 'vehicle.locked': true, 'vehicle.batteryPercent': 80 } as const;
  const withMissing = { 'vehicle.locked': false };
  assert.deepEqual(
    diffVehicleStatusSnapshots(previous, withMissing as never),
    [
      {
        field: 'vehicle.locked',
        previous: true,
        current: false,
      },
    ],
  );

  let now = 20_000_000;
  let current = baseStatus();
  const poller = createVehicleStatusPoller({
    now: () => now,
    intervalMinutes: 15,
    hasEnabledPollTasks: () => true,
    readStatus: async () => asStatus(current),
  });
  await poller.poll();

  current = baseStatus();
  delete current.instant.charge.battery_soc;
  delete current.instant.door.driver_door_ajar_st;
  now += 15 * MINUTE;
  const missing = await poller.poll();
  assert.deepEqual(missing.changes, []);
  assert.equal(missing.snapshot?.['vehicle.batteryPercent'], 80, '缺失态不得覆盖旧基线');
  assert.equal(missing.snapshot?.['vehicle.doorFrontLeftOpen'], false);

  current = baseStatus();
  current.instant.charge.battery_soc = 20;
  current.instant.door.driver_door_ajar_st = 1;
  now += 15 * MINUTE;
  const restored = await poller.poll();
  assert.deepEqual(
    restored.changes.map((item) => item.field).sort(),
    ['vehicle.batteryPercent', 'vehicle.doorFrontLeftOpen'],
  );

  // 首次基线缺字段 → 后续首次出现只补基线，不产出变化事件。
  let now2 = 30_000_000;
  let current2 = baseStatus();
  delete current2.instant.charge.battery_soc;
  const poller2 = createVehicleStatusPoller({
    now: () => now2,
    intervalMinutes: 15,
    hasEnabledPollTasks: () => true,
    readStatus: async () => asStatus(current2),
  });
  const first = await poller2.poll();
  assert.equal(first.baselineOnly, true);
  assert.equal(first.snapshot?.['vehicle.batteryPercent'], undefined);
  current2 = baseStatus();
  current2.instant.charge.battery_soc = 55;
  now2 += 15 * MINUTE;
  const bootstrap = await poller2.poll();
  assert.deepEqual(bootstrap.changes, [], '未知→已知不是变化');
  assert.equal(bootstrap.snapshot?.['vehicle.batteryPercent'], 55);
  current2.instant.charge.battery_soc = 54;
  now2 += 15 * MINUTE;
  const real = await poller2.poll();
  assert.deepEqual(real.changes, [
    { field: 'vehicle.batteryPercent', previous: 55, current: 54 },
  ]);
});

test('最小间隔节流：不足 15 分钟跳过且不发请求；30 分钟档位按档位节流', async () => {
  let now = 40_000_000;
  let reads = 0;
  const poller15 = createVehicleStatusPoller({
    now: () => now,
    intervalMinutes: 15,
    hasEnabledPollTasks: () => true,
    readStatus: async () => {
      reads += 1;
      return asStatus(baseStatus());
    },
  });
  await poller15.poll();
  assert.equal(reads, 1);
  now += 14 * MINUTE;
  const throttled = await poller15.poll();
  assert.equal(throttled.skipped, true);
  assert.equal(throttled.reason, 'throttled');
  assert.equal(reads, 1);
  now += MINUTE;
  const allowed = await poller15.poll();
  assert.equal(allowed.ok, true);
  assert.equal(reads, 2);

  let now30 = 50_000_000;
  let reads30 = 0;
  const poller30 = createVehicleStatusPoller({
    now: () => now30,
    intervalMinutes: 30,
    hasEnabledPollTasks: () => true,
    readStatus: async () => {
      reads30 += 1;
      return asStatus(baseStatus());
    },
  });
  await poller30.poll();
  now30 += 15 * MINUTE;
  assert.equal((await poller30.poll()).skipped, true);
  assert.equal(reads30, 1);
  now30 += 15 * MINUTE;
  assert.equal((await poller30.poll()).ok, true);
  assert.equal(reads30, 2);

  assert.ok(VEHICLE_POLL_MIN_INTERVAL_MS >= 15 * MINUTE);
});

test('连续失败指数退避、封顶、成功清零并复位', async () => {
  let now = 60_000_000;
  let fail = true;
  let reads = 0;
  const poller = createVehicleStatusPoller({
    now: () => now,
    intervalMinutes: 15,
    hasEnabledPollTasks: () => true,
    readStatus: async () => {
      reads += 1;
      if (fail) throw new Error('network down');
      return asStatus(baseStatus());
    },
  });

  const first = await poller.poll();
  assert.equal(first.ok, false);
  assert.equal(first.reason, 'read_failed');
  assert.equal(first.consecutiveFailures, 1);
  assert.equal(first.nextAllowedAt, now + 15 * MINUTE);
  assert.equal(reads, 1);

  // 第 2 次失败：退避 30 分钟。
  now += 15 * MINUTE;
  const second = await poller.poll();
  assert.equal(second.consecutiveFailures, 2);
  assert.equal(second.nextAllowedAt, now + 30 * MINUTE);
  assert.equal(reads, 2);

  // 未到退避窗口跳过，不发请求。
  now += 29 * MINUTE;
  const throttled = await poller.poll();
  assert.equal(throttled.skipped, true);
  assert.equal(throttled.reason, 'backoff');
  assert.equal(reads, 2);

  now += MINUTE;
  const third = await poller.poll();
  assert.equal(third.consecutiveFailures, 3);
  assert.equal(third.nextAllowedAt, now + 60 * MINUTE);

  // 继续失败直到封顶 4 小时。
  for (let expectedDelayMin of [120, 240, 240]) {
    now = poller.getState().nextAllowedAt!;
    const failed = await poller.poll();
    assert.equal(failed.ok, false);
    assert.equal(failed.nextAllowedAt, now + expectedDelayMin * MINUTE);
  }
  const capped = poller.getState();
  assert.equal(capped.consecutiveFailures, 6);
  assert.equal(
    capped.nextAllowedAt! - capped.lastAttemptAt!,
    VEHICLE_POLL_DEFAULT_BACKOFF_MAX_MS,
  );
  assert.ok(VEHICLE_POLL_DEFAULT_BACKOFF_MAX_MS <= 4 * 60 * MINUTE);

  // 成功：退避清零，恢复按档位节流。
  fail = false;
  now = poller.getState().nextAllowedAt!;
  const success = await poller.poll();
  assert.equal(success.ok, true);
  assert.equal(success.baselineOnly, true);
  assert.equal(success.consecutiveFailures, 0);
  assert.equal(success.nextAllowedAt, now + 15 * MINUTE);

  // 成功后再次失败从 15 分钟重新开始，而不是沿用旧上限。
  fail = true;
  now += 15 * MINUTE;
  const resetFailure = await poller.poll();
  assert.equal(resetFailure.consecutiveFailures, 1);
  assert.equal(resetFailure.nextAllowedAt, now + 15 * MINUTE);
});

test('事件构造与 appendEvent 落盘兼容 eventHistory.v1，落盘异常不阻断轮询', async () => {
  let now = 70_000_000;
  let current = baseStatus();
  const appended: unknown[] = [];
  const poller = createVehicleStatusPoller({
    now: () => now,
    intervalMinutes: 15,
    hasEnabledPollTasks: () => true,
    readStatus: async () => asStatus(current),
    createEventId: () => 'evt-poll-1',
    appendEvent: async (entry) => {
      appended.push(entry);
      throw new Error('disk full');
    },
  });
  await poller.poll();
  current = baseStatus();
  current.instant.door.trunk_ajar_st = 1;
  now += 15 * MINUTE;
  const result = await poller.poll();
  assert.equal(result.ok, true);
  assert.equal(result.events.length, 1);
  assert.deepEqual(result.events[0], {
    schemaVersion: 'eventHistory.v1',
    eventId: 'evt-poll-1',
    source: 'poll',
    type: 'vehicle.changed',
    occurredAt: now,
    payload: {
      field: 'vehicle.trunkOpen',
      previous: false,
      current: true,
    },
  });
  assert.equal(appended.length, 1);
});

test('风控红线：轮询器源码不引用 session/refreshNow', () => {
  const source = readFileSync(
    fileURLToPath(new URL('../apps/mobile/src/core/vehicle-status-poller.ts', import.meta.url)),
    'utf8',
  );
  assert.doesNotMatch(source, /refreshNow/);
  assert.doesNotMatch(source, /from\s+['"]\.\/session(?:\.ts)?['"]/);
  assert.doesNotMatch(source, /import\s*\([^)]*session/);
});

test('P2-8 子路径导入 protocol 契约避免触碰 barrel 副作用', () => {
  const source = readFileSync(
    fileURLToPath(new URL('../apps/mobile/src/core/vehicle-status-poller.ts', import.meta.url)),
    'utf8',
  );
  assert.doesNotMatch(source, /from\s+['"]@xpeng\/protocol['"]/);
  assert.match(source, /@xpeng\/protocol\/src\/schedule-contracts\.ts/);
  assert.match(source, /@xpeng\/protocol\/src\/schedule-expr\.ts/);
});

test('P1-2 batteryPercentFromSoc 仅接受 0..100 有限数值，拒绝 -1 哨兵与越界', async () => {
  assert.equal(batteryPercentFromSoc(-1), null);
  assert.equal(batteryPercentFromSoc(-0.1), null);
  assert.equal(batteryPercentFromSoc(100.1), null);
  assert.equal(batteryPercentFromSoc(150), null);
  assert.equal(batteryPercentFromSoc(Number.NaN), null);
  assert.equal(batteryPercentFromSoc(Number.POSITIVE_INFINITY), null);
  assert.equal(batteryPercentFromSoc('80'), null);
  assert.equal(batteryPercentFromSoc(null), null);
  assert.equal(batteryPercentFromSoc(undefined), null);
  assert.equal(batteryPercentFromSoc(0), 0);
  assert.equal(batteryPercentFromSoc(100), 100);
  assert.equal(batteryPercentFromSoc(62.5), 62.5);

  let now = 80_000_000;
  let current = baseStatus();
  const poller = createVehicleStatusPoller({
    now: () => now,
    intervalMinutes: 15,
    hasEnabledPollTasks: () => true,
    readStatus: async () => asStatus(current),
  });
  await poller.poll();

  let expectedLocked = true;
  for (const badSoc of [-1, 150, Number.NaN]) {
    current = baseStatus();
    current.instant.charge.battery_soc = badSoc;
    current.instant.door.driver_door_lock_st = expectedLocked ? 0 : 1; // 伴随其它字段交替变化
    expectedLocked = !expectedLocked;
    now += 15 * MINUTE;
    const result = await poller.poll();
    assert.equal(result.ok, true);
    assert.deepEqual(result.changes, [
      { field: 'vehicle.locked', previous: !expectedLocked, current: expectedLocked },
    ]);
    assert.equal(result.snapshot?.['vehicle.batteryPercent'], 80, '非法 SOC 不得覆盖基线');
  }
});

test('P1-1 initialState/onStateChange 跨冷启动恢复基线与退避节流，并过滤损坏字段', async () => {
  let now = 90_000_000;
  let current = baseStatus();
  let persisted: VehicleStatusPollerState | null = null;
  const events: unknown[] = [];
  const poller1 = createVehicleStatusPoller({
    now: () => now,
    intervalMinutes: 15,
    hasEnabledPollTasks: () => true,
    readStatus: async () => asStatus(current),
    onStateChange: (state) => {
      persisted = JSON.parse(JSON.stringify(state)) as VehicleStatusPollerState;
    },
    createEventId: (() => {
      let seq = 0;
      return () => `evt-cold-${++seq}`;
    })(),
    appendEvent: (entry) => {
      events.push(entry);
      return true;
    },
  });
  await poller1.poll();
  assert.ok(persisted, '状态变更后必须调用 onStateChange 持久化');

  // 冷启动：从持久化状态恢复基线，直接对变更做 diff，而非把第一次当新基线吞掉。
  current.instant.door.driver_door_lock_st = 0;
  now += 15 * MINUTE;
  const poller2 = createVehicleStatusPoller({
    now: () => now,
    intervalMinutes: 15,
    initialState: persisted!,
    hasEnabledPollTasks: () => true,
    readStatus: async () => asStatus(current),
    createEventId: () => 'evt-cold-restart',
    appendEvent: (entry) => {
      events.push(entry);
      return true;
    },
  });
  const afterRestart = await poller2.poll();
  assert.equal(afterRestart.baselineOnly, false);
  assert.deepEqual(afterRestart.changes, [
    { field: 'vehicle.locked', previous: true, current: false },
  ]);
  assert.equal(events.length, 1);

  // 恢复连续失败退避与 lastAttemptAt：冷启动后仍在退避窗口内则跳过且不拉取。
  let failReads = 0;
  const failing = createVehicleStatusPoller({
    now: () => now,
    intervalMinutes: 15,
    hasEnabledPollTasks: () => true,
    readStatus: async () => {
      failReads += 1;
      throw new Error('network down');
    },
    onStateChange: (state) => {
      persisted = JSON.parse(JSON.stringify(state)) as VehicleStatusPollerState;
    },
  });
  await failing.poll();
  now = failing.getState().nextAllowedAt!;
  await failing.poll(); // consecutiveFailures = 2，退避 30 分钟
  const savedBackoff = persisted!;
  assert.equal(savedBackoff.consecutiveFailures, 2);
  now += 5 * MINUTE;
  const coldBackoff = createVehicleStatusPoller({
    now: () => now,
    intervalMinutes: 15,
    initialState: savedBackoff,
    hasEnabledPollTasks: () => true,
    readStatus: async () => asStatus(baseStatus()),
  });
  const throttled = await coldBackoff.poll();
  assert.equal(throttled.skipped, true);
  assert.equal(throttled.reason, 'backoff');
  assert.equal(failReads, 2);
  assert.equal(coldBackoff.getState().consecutiveFailures, 2);

  // 损坏 initialState 过滤：非白名单字段、错误类型、非法 SOC、负计数、NaN 时间戳全部剔除。
  const sanitized = createVehicleStatusPoller({
    now: () => now,
    hasEnabledPollTasks: () => true,
    readStatus: async () => asStatus(baseStatus()),
    initialState: {
      baselineEstablished: true,
      snapshot: {
        'vehicle.locked': 'true' as unknown as boolean,
        'vehicle.batteryPercent': -1,
        'vehicle.charging': false,
        'vehicle.online': true,
      } as never,
      consecutiveFailures: -4,
      lastAttemptAt: Number.NaN,
      lastSuccessAt: -10,
      nextAllowedAt: -1,
    },
  });
  const cleanState = sanitized.getState();
  assert.equal(cleanState.baselineEstablished, true);
  assert.deepEqual(cleanState.snapshot, { 'vehicle.charging': false });
  assert.equal(cleanState.consecutiveFailures, 0);
  assert.equal(cleanState.lastAttemptAt, null);
  assert.equal(cleanState.lastSuccessAt, null);
  assert.equal(cleanState.nextAllowedAt, null);

  const allCorruptSnapshot = createVehicleStatusPoller({
    hasEnabledPollTasks: () => true,
    readStatus: async () => asStatus(baseStatus()),
    initialState: {
      baselineEstablished: true,
      snapshot: { 'vehicle.batteryPercent': 101 } as never,
    },
  });
  assert.equal(allCorruptSnapshot.getState().baselineEstablished, false);
  assert.equal(allCorruptSnapshot.getState().snapshot, null);

  // onStateChange 同步抛错 / Promise reject 均不破坏主流程；reset() 也触发状态清空通知。
  const seen: VehicleStatusPollerState[] = [];
  const resilient = createVehicleStatusPoller({
    now: () => 123_456,
    hasEnabledPollTasks: () => true,
    readStatus: async () => asStatus(baseStatus()),
    onStateChange: (state) => {
      seen.push(state);
      if (state.baselineEstablished) return Promise.reject(new Error('disk full'));
      throw new Error('sync persist failure');
    },
  });
  const ok = await resilient.poll();
  assert.equal(ok.ok, true);
  assert.equal(ok.baselineEstablished, true);
  assert.ok(seen.length >= 1);
  resilient.reset();
  assert.equal(seen.at(-1)?.baselineEstablished, false);
  assert.equal(resilient.getState().snapshot, null);
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

test('P1-3 inFlight 并发互斥：Promise.all([poll(), poll()]) 只发一次请求，重入返回 throttled', async () => {
  const gate = deferred<boolean>();
  const readGate = deferred<unknown>();
  let reads = 0;
  let gateCalls = 0;
  const poller = createVehicleStatusPoller({
    intervalMinutes: 15,
    hasEnabledPollTasks: () => {
      gateCalls += 1;
      return gate.promise;
    },
    readStatus: async () => {
      reads += 1;
      return (await readGate.promise) as VehicleStatus;
    },
  });

  const p1 = poller.poll();
  const p2 = poller.poll();
  gate.resolve(true);
  // 等待 p1 进入 readStatus 再完成读取。
  await new Promise((resolve) => setTimeout(resolve, 0));
  readGate.resolve(baseStatus());
  const [r1, r2] = await Promise.all([p1, p2]);
  assert.equal(r1.ok, true);
  assert.equal(r1.baselineOnly, true);
  assert.equal(r2.ok, false);
  assert.equal(r2.skipped, true);
  assert.equal(r2.reason, 'throttled');
  assert.equal(reads, 1);
  assert.equal(gateCalls, 1);

  // inFlight 释放后可再次正常轮询（推进时钟避免节流干扰另测）。
});

test('P1-3 在途期间 reset() 推进 epoch，迟到的 readStatus / hasEnabledPollTasks 结果被丢弃', async () => {
  let now = 100_000_000;
  // 1) 在途 readStatus 迟到：不写基线、不发事件。
  let readStarted!: () => void;
  const readEntered = new Promise<void>((resolve) => {
    readStarted = resolve;
  });
  const lateRead = deferred<unknown>();
  let appended = 0;
  const poller = createVehicleStatusPoller({
    now: () => now,
    intervalMinutes: 15,
    hasEnabledPollTasks: () => true,
    readStatus: async () => {
      readStarted();
      return (await lateRead.promise) as VehicleStatus;
    },
    appendEvent: () => {
      appended += 1;
      return true;
    },
  });

  const inflight = poller.poll();
  await readEntered;
  poller.reset();
  lateRead.resolve(changedStatus());
  const stale = await inflight;
  assert.equal(stale.skipped, true);
  assert.equal(stale.reason, 'epoch_stale');
  assert.equal(poller.getState().baselineEstablished, false);
  assert.equal(poller.getState().snapshot, null);
  assert.equal(appended, 0);

  // 2) 已有基线后在途 readStatus 迟到：不覆盖 reset 后的基线。
  const lateSecond = deferred<unknown>();
  let secondStarted!: () => void;
  const secondEntered = new Promise<void>((resolve) => {
    secondStarted = resolve;
  });
  let call = 0;
  const poller2 = createVehicleStatusPoller({
    now: () => now,
    intervalMinutes: 15,
    hasEnabledPollTasks: () => true,
    readStatus: () => {
      call += 1;
      if (call === 1) return Promise.resolve(asStatus(baseStatus()));
      secondStarted();
      return lateSecond.promise as Promise<VehicleStatus>;
    },
  });
  assert.equal((await poller2.poll()).baselineOnly, true);
  now += 15 * MINUTE;
  const p2 = poller2.poll();
  await secondEntered;
  poller2.reset();
  lateSecond.resolve(changedStatus());
  const stale2 = await p2;
  assert.equal(stale2.skipped, true);
  assert.equal(stale2.reason, 'epoch_stale');
  assert.equal(poller2.getState().baselineEstablished, false);
  assert.equal(poller2.getState().lastAttemptAt, null);

  // 3) 在途 hasEnabledPollTasks 返回前 reset()：直接丢弃，连 readStatus 都不调用。
  const lateGate = deferred<boolean>();
  let gateEntered!: () => void;
  const gateStarted = new Promise<void>((resolve) => {
    gateEntered = resolve;
  });
  let readsAfterReset = 0;
  const poller3 = createVehicleStatusPoller({
    now: () => now,
    hasEnabledPollTasks: () => {
      gateEntered();
      return lateGate.promise;
    },
    readStatus: async () => {
      readsAfterReset += 1;
      return asStatus(baseStatus());
    },
  });
  const p3 = poller3.poll();
  await gateStarted;
  poller3.reset();
  lateGate.resolve(true);
  const stale3 = await p3;
  assert.equal(stale3.skipped, true);
  assert.equal(stale3.reason, 'epoch_stale');
  assert.equal(readsAfterReset, 0);
  assert.equal(poller3.getState().lastAttemptAt, null);
});

test('P1-3 时钟回拨 now < lastAttemptAt 自恢复，不在回拨窗口内永久自锁', async () => {
  let now = 120_000_000;
  let reads = 0;
  const poller = createVehicleStatusPoller({
    now: () => now,
    intervalMinutes: 30,
    hasEnabledPollTasks: () => true,
    readStatus: async () => {
      reads += 1;
      return asStatus(baseStatus());
    },
  });
  await poller.poll();
  assert.equal(reads, 1);

  now -= 90 * MINUTE; // 回拨 90 分钟（小于 lastAttemptAt）
  const afterRollback = await poller.poll();
  assert.equal(afterRollback.skipped, false);
  assert.equal(afterRollback.ok, true);
  assert.equal(reads, 2);
  assert.equal(poller.getState().lastAttemptAt, now);

  // 回拨校正后仍恢复正常的最小间隔节流。
  now += 5 * MINUTE;
  assert.equal((await poller.poll()).reason, 'throttled');
  assert.equal(reads, 2);
  now += 25 * MINUTE;
  assert.equal((await poller.poll()).ok, true);
  assert.equal(reads, 3);
});

test('P1-3 null/数组/空对象/非 plain object 按读失败处理，不覆盖基线、不清零退避', async () => {
  assert.deepEqual(extractVehicleStatusSnapshot(null), {});
  assert.deepEqual(extractVehicleStatusSnapshot([] as unknown as VehicleStatus), {});
  assert.deepEqual(extractVehicleStatusSnapshot({} as VehicleStatus), {});

  let now = 130_000_000;
  let nextResponse: unknown = baseStatus();
  const poller = createVehicleStatusPoller({
    now: () => now,
    intervalMinutes: 15,
    hasEnabledPollTasks: () => true,
    readStatus: async () => nextResponse as VehicleStatus,
  });
  await poller.poll();
  const baselineSnapshot = poller.getState().snapshot!;
  assert.equal(baselineSnapshot['vehicle.batteryPercent'], 80);

  const cases: Array<{ label: string; value: unknown }> = [
    { label: 'null', value: null },
    { label: 'array', value: [1, 2, 3] },
    { label: 'empty plain object {}', value: {} },
    { label: 'non-plain Date', value: new Date() },
    { label: 'only non-pollable fields', value: { vehicle: { online: true } } },
  ];

  let expectedFailures = 0;
  for (const item of cases) {
    // 对齐当前节流/退避允许时间，保证每次都真实发起读取。
    now = poller.getState().nextAllowedAt ?? now;
    nextResponse = item.value;
    const result = await poller.poll();
    expectedFailures += 1;
    assert.equal(result.ok, false, `${item.label} 应失败`);
    assert.equal(result.reason, 'read_failed', `${item.label} reason`);
    assert.equal(result.consecutiveFailures, expectedFailures, `${item.label} 必须递增失败计数`);
    assert.deepEqual(result.changes, []);
    assert.equal(result.events.length, 0);
    assert.deepEqual(result.snapshot, baselineSnapshot, `${item.label} 不得覆盖基线`);
  }

  // 退避未被清零：下一次退避窗口为 backoffBase(15m) * 2^(failures-1)，远大于 15 分钟节流。
  assert.equal(poller.getState().consecutiveFailures, cases.length);
  assert.ok(poller.getState().nextAllowedAt! - poller.getState().lastAttemptAt! >= 120 * MINUTE);

  // 后续正常响应清零失败计数。
  now = poller.getState().nextAllowedAt!;
  nextResponse = baseStatus();
  const recovered = await poller.poll();
  assert.equal(recovered.ok, true);
  assert.equal(recovered.consecutiveFailures, 0);
});

test('P1-3 hasEnabledPollTasks 抛异常 fail-closed 跳过并保留退避；仅明确 false 才 reset', async () => {
  let now = 140_000_000;
  let gateMode: 'throw' | 'ok' | 'false' | 'undefined' = 'ok';
  let failRead = true;
  let reads = 0;
  const poller = createVehicleStatusPoller({
    now: () => now,
    intervalMinutes: 15,
    hasEnabledPollTasks: () => {
      if (gateMode === 'throw') throw new Error('task store unavailable');
      if (gateMode === 'false') return false;
      if (gateMode === 'undefined') return undefined as unknown as boolean;
      return true;
    },
    readStatus: async () => {
      reads += 1;
      if (failRead) throw new Error('network down');
      return asStatus(baseStatus());
    },
  });

  await poller.poll(); // failure 1
  now = poller.getState().nextAllowedAt!;
  await poller.poll(); // failure 2 -> backoff 30m
  const beforeGateError = poller.getState();
  assert.equal(beforeGateError.consecutiveFailures, 2);

  now += 35 * MINUTE; // 已超过退避窗口，若门控放行本来会发请求
  gateMode = 'throw';
  const gateErrorResult = await poller.poll();
  assert.equal(gateErrorResult.skipped, true);
  assert.equal(gateErrorResult.reason, 'gate_unavailable');
  assert.equal(reads, 2, '门控异常时严禁发起 readStatus');
  assert.deepEqual(poller.getState(), beforeGateError, '门控异常不得 reset 或改写状态');

  gateMode = 'undefined';
  const nonBoolean = await poller.poll();
  assert.equal(nonBoolean.skipped, true);
  assert.equal(nonBoolean.reason, 'gate_unavailable');
  assert.deepEqual(poller.getState(), beforeGateError);

  // 明确返回 false 才清空基线、节流与退避。
  gateMode = 'false';
  const disabled = await poller.poll();
  assert.equal(disabled.skipped, true);
  assert.equal(disabled.reason, 'no_enabled_tasks');
  assert.equal(poller.getState().consecutiveFailures, 0);
  assert.equal(poller.getState().lastAttemptAt, null);
  assert.equal(poller.getState().snapshot, null);
  assert.equal(poller.getState().nextAllowedAt, null);
  assert.equal(reads, 2);
});

test('P2-1 30/60 分钟档位默认退避基数与档位间隔对齐并按指数增长', async () => {
  for (const [interval, expectedFirst, expectedSecond, expectedThird] of [
    [30, 30, 60, 120],
    [60, 60, 120, 240],
  ] as const) {
    let now = 150_000_000;
    const poller = createVehicleStatusPoller({
      now: () => now,
      intervalMinutes: interval,
      hasEnabledPollTasks: () => true,
      readStatus: async () => {
        throw new Error('always fails');
      },
    });
    for (const expectedMin of [expectedFirst, expectedSecond, expectedThird]) {
      const attemptAt = now;
      const failed = await poller.poll();
      assert.equal(failed.reason, 'read_failed');
      assert.equal(failed.nextAllowedAt! - attemptAt, expectedMin * MINUTE);
      now = failed.nextAllowedAt!;
    }
  }
});

test('hvac_quick_cool_mode=1 映射 rapidTempControlOn，四轮 TPMS 部分缺失按规则三态处理', async () => {
  let now = 160_000_000;
  // 基线四轮 warn 全 0 -> tirePressureWarning=false。
  let current = baseStatus();
  const poller = createVehicleStatusPoller({
    now: () => now,
    intervalMinutes: 15,
    hasEnabledPollTasks: () => true,
    readStatus: async () => asStatus(current),
  });
  const first = await poller.poll();
  assert.equal(first.snapshot?.['vehicle.rapidTempControlOn'], false);
  assert.equal(first.snapshot?.['vehicle.tirePressureWarning'], false);

  // quick_cool=1（quick_warm=0）-> rapidTempControlOn=true；某一轮 warn=1 其余缺失 -> tirePressureWarning=true。
  current = baseStatus();
  current.instant.hvac.hvac_quick_warm_mode = 0;
  current.instant.hvac.hvac_quick_cool_mode = 1;
  delete (current.instant.tpms as Record<string, unknown>).tpms_pressure_fr_warn;
  delete (current.instant.tpms as Record<string, unknown>).tpms_pressure_rl_warn;
  delete (current.instant.tpms as Record<string, unknown>).tpms_pressure_rr_warn;
  current.instant.tpms.tpms_pressure_fl_warn = 1;
  now += 15 * MINUTE;
  const changed = await poller.poll();
  assert.deepEqual(changed.changes.map((c) => c.field).sort(), [
    'vehicle.rapidTempControlOn',
    'vehicle.tirePressureWarning',
  ]);

  // 补充纯函数边界：warm 缺失 + cool=1 仍为 true；四轮全 0 为 false；仅部分 0 且无 1 为 null。
  const partialCoolOnly = baseStatus();
  delete (partialCoolOnly.instant.hvac as Record<string, unknown>).hvac_quick_warm_mode;
  partialCoolOnly.instant.hvac.hvac_quick_cool_mode = 1;
  assert.equal(extractVehicleStatusSnapshot(asStatus(partialCoolOnly))['vehicle.rapidTempControlOn'], true);

  const partialZeroOnly = baseStatus();
  delete (partialZeroOnly.instant.tpms as Record<string, unknown>).tpms_pressure_rl_warn;
  assert.equal(extractVehicleStatusSnapshot(asStatus(partialZeroOnly))['vehicle.tirePressureWarning'], undefined);

  const allFourZero = baseStatus();
  assert.equal(extractVehicleStatusSnapshot(asStatus(allFourZero))['vehicle.tirePressureWarning'], false);
});
