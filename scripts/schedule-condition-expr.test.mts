import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  SCHEDULE_TIER_A_CONDITION_FIELDS,
  type ScheduleConditionField,
} from '../packages/protocol/src/schedule-expr.ts';
import {
  collectScheduleConditionContext,
  evaluateConditionExpr,
  evaluateScheduleConditionExprWithDeps,
  listConditionExprFields,
  type ScheduleConditionDeps,
} from '../apps/mobile/src/core/schedule-condition-expr.ts';
import { dryRunRule } from '../apps/mobile/src/core/schedule-rule-engine.ts';
import { dryRunAgentTask } from '../apps/mobile/src/core/ai/schedule-agent-runner.ts';
import type { AgentScheduleTask, RuleScheduleTask } from '../packages/protocol/src/schedule-contracts.ts';

const NOW = new Date(2026, 0, 5, 8, 30, 0).getTime(); // 星期一 08:30

function sampleFields(): Record<string, unknown> {
  return {
    'vehicle.locked': true,
    'vehicle.doorFrontLeftOpen': false,
    'vehicle.doorFrontRightOpen': false,
    'vehicle.doorRearLeftOpen': false,
    'vehicle.doorRearRightOpen': false,
    'vehicle.trunkOpen': false,
    'vehicle.sentryEnabled': true,
    'vehicle.abnormalVibration': false,
    'vehicle.remoteStartActive': false,
    'vehicle.batteryPercent': 80,
    'vehicle.charging': true,
    'vehicle.scheduledCharging': true,
    'vehicle.online': true,
    'vehicle.pileConnected': true,
    'vehicle.tirePressureWarning': false,
    'vehicle.climateOn': true,
    'vehicle.climateAuto': true,
    'vehicle.defrostOn': false,
    'vehicle.rapidTempControlOn': true,
    'vehicle.highTempSterilizationOn': false,
    'time.minuteOfDay': 510,
    'time.weekday': 1,
    'location.favoritePlace': { name: '家', source: 'parking' },
    'location.bleNearCar': true,
    'location.distanceToCarM': 120,
    'weather.outsideTempC': 18,
    'weather.apparentTempC': 16,
    'weather.raining': true,
    'weather.snowing': false,
    'phone.batteryPercent': 66,
    'phone.charging': true,
    'phone.network': 'wifi',
    'phone.wifiSsid': 'HomeWiFi',
  };
}

function wrongValueFor(field: ScheduleConditionField, value: unknown): unknown {
  if (typeof value === 'boolean') return !value;
  if (typeof value === 'number') return value + 1;
  if (typeof value === 'string') return `${value}-other`;
  if (value && typeof value === 'object' && 'name' in (value as Record<string, unknown>)) {
    return { ...(value as Record<string, unknown>), name: '公司' };
  }
  return null;
}

test('条件表达式：全部 Tier-A 字段按 T0 定义真值/假值/缺失未知 fail-closed', () => {
  const base = sampleFields();
  assert.equal(SCHEDULE_TIER_A_CONDITION_FIELDS.length, Object.keys(base).length);
  for (const spec of SCHEDULE_TIER_A_CONDITION_FIELDS) {
    const actual = base[spec.field];
    assert.notEqual(actual, undefined, `缺少 ${spec.field} 样例`);
    const expr = {
      type: 'condition' as const,
      field: spec.field,
      op: 'eq' as const,
      value: actual,
    };
    const truthy = evaluateConditionExpr(expr, { fields: base });
    assert.equal(truthy.ok, true, `${spec.field} 应满足: ${truthy.skippedReason}`);
    assert.equal(truthy.status, 'true');
    assert.deepEqual(truthy.evaluated, [spec.field]);

    const falseResult = evaluateConditionExpr(expr, {
      fields: { ...base, [spec.field]: wrongValueFor(spec.field, actual) },
    });
    assert.equal(falseResult.ok, false, `${spec.field} 错误值应不满足`);
    assert.equal(falseResult.status, 'false');

    const missingFields = { ...base };
    delete missingFields[spec.field];
    const unknown = evaluateConditionExpr(expr, { fields: missingFields });
    assert.equal(unknown.ok, false, `${spec.field} 缺失必须 fail-closed`);
    assert.equal(unknown.status, 'unknown');
    assert.deepEqual(unknown.unknownFields, [spec.field]);
    assert.match(unknown.skippedReason ?? '', /未知|无法确认/);
  }
});

test('条件表达式：AND/OR/NOT 使用 Kleene 三值逻辑，非法表达式 fail-closed', () => {
  const fields = sampleFields();
  const battery = { type: 'condition', field: 'vehicle.batteryPercent', op: 'gte', value: 80 };
  const charging = { type: 'condition', field: 'vehicle.charging', op: 'eq', value: true };
  const missing = { type: 'condition', field: 'weather.snowing', op: 'eq', value: true };
  const fieldsNoSnow = { ...fields };
  delete fieldsNoSnow['weather.snowing'];

  assert.equal(evaluateConditionExpr({ type: 'and', children: [battery, charging] }, { fields }).ok, true);
  assert.equal(
    evaluateConditionExpr(
      { type: 'and', children: [battery, { ...charging, value: false }] },
      { fields },
    ).status,
    'false',
  );
  assert.equal(
    evaluateConditionExpr({ type: 'and', children: [battery, missing] }, { fields: fieldsNoSnow }).status,
    'unknown',
  );
  assert.equal(
    evaluateConditionExpr(
      {
        type: 'and',
        children: [missing, { ...charging, value: false }],
      },
      { fields: fieldsNoSnow },
    ).status,
    'false',
    'false 吸收 AND',
  );
  assert.equal(
    evaluateConditionExpr({ type: 'or', children: [missing, charging] }, { fields: fieldsNoSnow }).ok,
    true,
    'true 吸收 OR',
  );
  assert.equal(
    evaluateConditionExpr({ type: 'or', children: [missing, { ...charging, value: false }] }, { fields: fieldsNoSnow }).status,
    'unknown',
  );
  assert.equal(
    evaluateConditionExpr({ type: 'not', child: missing }, { fields: fieldsNoSnow }).status,
    'unknown',
  );
  assert.equal(
    evaluateConditionExpr(
      { type: 'not', child: { ...charging, value: false } },
      { fields },
    ).ok,
    true,
  );
  assert.equal(
    evaluateConditionExpr({ type: 'not', child: charging }, { fields }).status,
    'false',
  );

  for (const invalid of [
    null,
    '{}',
    { type: 'condition', field: 'vehicle.unknownField', op: 'eq', value: true },
    { type: 'condition', field: 'vehicle.cabinTempC', op: 'eq', value: 20 },
    { type: 'and', children: [] },
    { type: 'condition', field: 'vehicle.batteryPercent', op: 'gte', value: '80' },
  ]) {
    const result = evaluateConditionExpr(invalid, { fields });
    assert.equal(result.ok, false);
    assert.equal(result.status, 'invalid');
    assert.ok(result.errorCode);
    assert.match(result.skippedReason ?? '', /限制条件非法/);
  }
  assert.deepEqual(listConditionExprFields({ type: 'or', children: [battery, charging] }), [
    'vehicle.batteryPercent',
    'vehicle.charging',
  ]);
});

function makeDeps(overrides: Partial<ScheduleConditionDeps> = {}): ScheduleConditionDeps {
  const rawStatus = {
    instant: {
      door: {
        driver_door_lock_st: 1,
        driver_door_ajar_st: 0,
        passenger_door_ajar_st: 0,
        rear_left_door_ajar_st: 0,
        rear_right_door_ajar_st: 0,
        trunk_ajar_st: 0,
      },
      ext: { soldier_camera_status: 1 },
      power: { remote_start_status: 0 },
      charge: {
        battery_soc: 88,
        time_to_complete_charge_min: 35,
        reserve_charge_start_time: '22:00',
        repeat_type: 1,
      },
      tpms: {
        tpms_pressure_fl_warn: 0,
        tpms_pressure_fr_warn: 0,
        tpms_pressure_rl_warn: 0,
        tpms_pressure_rr_warn: 0,
      },
      hvac: {
        hvac_on: 1,
        hvac_auto: 1,
        hvac_defrost: 0,
        hvac_quick_warm_mode: 0,
        hvac_quick_cool_mode: 1,
        hvac_high_temp_mode: 0,
      },
    },
    digital_vehicle: { sentinel: { abnormal_vibration: 0 } },
  };
  return {
    now: () => NOW,
    getPrivacySettings: async () => ({ allowLocation: true, allowWifi: true }),
    getVehicleSnapshot: async () => ({
      batteryPercent: 88,
      online: true,
      pileConnected: true,
      raw: rawStatus,
    }),
    getBleInfo: () => ({ connected: true }),
    getDistanceToCarM: async () => 120,
    currentLocation: async () => ({ lat: 31.2304, lon: 121.4737 }),
    getVehicleLocation: async () => ({ lat: 31.2304, lon: 121.4737 }),
    getFrequentPlaces: async () => [
      { id: 'p1', name: '家', lat: 31.2304, lon: 121.4737, radiusM: 5000 },
    ],
    weatherClient: {
      getWeather: async () => ({
        temperatureC: 18,
        apparentTemperatureC: 16,
        weatherCode: 61,
        weatherText: '小雨',
        humidityPercent: 70,
        precipitationProbabilityPercent: 80,
        windSpeedKmh: 5,
        observedAt: null,
        approximateLocation: { lat: 31.23, lon: 121.47 },
        source: 'test',
        ok: true,
        unavailableReason: null,
      }),
    },
    getBattery: async () => ({ level: 66, isCharging: true }),
    getNetworkTransport: async () => 'wifi',
    currentSsid: async () => 'HomeWiFi',
    ...overrides,
  };
}

test('条件表达式：按需采集全部 Tier-A 快照（车况/时间/常用地点/人车距离/天气/手机/Wi-Fi）', async () => {
  const deps = makeDeps();
  const expr = {
    type: 'and',
    children: [
      { type: 'condition', field: 'vehicle.locked', op: 'eq', value: true },
      { type: 'condition', field: 'vehicle.doorFrontLeftOpen', op: 'eq', value: false },
      { type: 'condition', field: 'vehicle.sentryEnabled', op: 'eq', value: true },
      { type: 'condition', field: 'vehicle.abnormalVibration', op: 'eq', value: false },
      { type: 'condition', field: 'vehicle.batteryPercent', op: 'gte', value: 80 },
      { type: 'condition', field: 'vehicle.charging', op: 'eq', value: true },
      { type: 'condition', field: 'vehicle.scheduledCharging', op: 'eq', value: true },
      { type: 'condition', field: 'vehicle.online', op: 'eq', value: true },
      { type: 'condition', field: 'vehicle.pileConnected', op: 'eq', value: true },
      { type: 'condition', field: 'vehicle.tirePressureWarning', op: 'eq', value: false },
      { type: 'condition', field: 'vehicle.climateAuto', op: 'eq', value: true },
      { type: 'condition', field: 'vehicle.rapidTempControlOn', op: 'eq', value: true },
      { type: 'condition', field: 'time.minuteOfDay', op: 'between', value: [480, 540] },
      { type: 'condition', field: 'time.weekday', op: 'in', value: [1, 2, 3, 4, 5] },
      {
        type: 'condition',
        field: 'location.favoritePlace',
        op: 'eq',
        value: { name: '家', source: 'parking' },
      },
      { type: 'condition', field: 'location.bleNearCar', op: 'eq', value: true },
      { type: 'condition', field: 'location.distanceToCarM', op: 'lte', value: 200 },
      { type: 'condition', field: 'weather.outsideTempC', op: 'gt', value: 10 },
      { type: 'condition', field: 'weather.apparentTempC', op: 'lte', value: 16 },
      { type: 'condition', field: 'weather.raining', op: 'eq', value: true },
      { type: 'condition', field: 'weather.snowing', op: 'eq', value: false },
      { type: 'condition', field: 'phone.batteryPercent', op: 'gte', value: 60 },
      { type: 'condition', field: 'phone.charging', op: 'eq', value: true },
      { type: 'condition', field: 'phone.network', op: 'eq', value: 'wifi' },
      { type: 'condition', field: 'phone.wifiSsid', op: 'in', value: ['HomeWiFi', 'Office'] },
    ],
  };
  const result = await evaluateScheduleConditionExprWithDeps(expr, deps, { now: NOW });
  assert.equal(result.ok, true, result.skippedReason);
  assert.equal(result.violations.length, 0);
  assert.equal(result.snapshot.vehicleBatteryPercent, 88);
  assert.equal(result.snapshot.vehicleOnline, true);
  assert.equal(result.snapshot.pileConnected, true);
  assert.equal(result.snapshot.outsideTempC, 18);
  assert.equal(result.snapshot.apparentTempC, 16);
  assert.equal(result.snapshot.phoneBatteryPercent, 66);
  assert.equal(result.snapshot.networkTransport, 'wifi');
  assert.equal(result.snapshot.matchedPlace, true);
});

test('条件表达式：隐私硬门控关闭时绝不触碰定位/天气/Wi-Fi，且未知字段 fail-closed', async () => {
  let locationCalls = 0;
  let weatherCalls = 0;
  let ssidCalls = 0;
  const deps = makeDeps({
    getPrivacySettings: async () => ({ allowLocation: false, allowWifi: false }),
    currentLocation: async () => {
      locationCalls += 1;
      return { lat: 31.2, lon: 121.4 };
    },
    getFrequentPlaces: async () => {
      locationCalls += 1;
      return [];
    },
    weatherClient: {
      getWeather: async () => {
        weatherCalls += 1;
        throw new Error('must not be called');
      },
    },
    currentSsid: async () => {
      ssidCalls += 1;
      return 'SecretWifi';
    },
  });
  const expr = {
    type: 'or',
    children: [
      { type: 'condition', field: 'weather.outsideTempC', op: 'gt', value: 10 },
      { type: 'condition', field: 'location.favoritePlace', op: 'eq', value: { name: '家', source: 'parking' } },
      { type: 'condition', field: 'phone.wifiSsid', op: 'in', value: ['HomeWiFi'] },
    ],
  };
  const result = await evaluateScheduleConditionExprWithDeps(expr, deps, { now: NOW });
  assert.equal(result.ok, false);
  assert.equal(locationCalls, 0);
  assert.equal(weatherCalls, 0);
  assert.equal(ssidCalls, 0);
  assert.match(result.skippedReason ?? '', /未开启.*权限|无法确认/);

  const context = await collectScheduleConditionContext(deps, {
    fields: ['weather.outsideTempC', 'location.distanceToCarM', 'phone.wifiSsid'],
    now: NOW,
  });
  assert.equal(context.fields['weather.outsideTempC'], undefined);
  assert.equal(context.fields['location.distanceToCarM'], undefined);
  assert.equal(context.fields['phone.wifiSsid'], undefined);
  assert.match(context.reasons?.['weather.outsideTempC'] ?? '', /位置信息共享权限/);
  assert.match(context.reasons?.['phone.wifiSsid'] ?? '', /Wi-Fi 信息共享权限/);
});

test('条件表达式：规则引擎真实消费 conditionExpr（缺失/不满足跳过，满足才放行）', async () => {
  const task: RuleScheduleTask = {
    id: 'task_cond_rule',
    uid: 'uid1',
    vin: 'VIN1',
    title: '条件规则',
    enabled: true,
    trigger: { kind: 'daily', time: '07:30' },
    conditionExpr: {
      type: 'condition',
      field: 'vehicle.batteryPercent',
      op: 'gte',
      value: 80,
    },
    notifyMode: 'failure_only',
    maxDailyRuns: 3,
    cooldownMs: 60_000,
    externalTriggerEnabled: false,
    createdAt: NOW,
    updatedAt: NOW,
    mode: 'rule',
    actions: [{ commandId: 'door.lock' }],
  };
  const store = {
    getTask: async (id: string) => (id === task.id ? task : null),
    getPolicy: async () => 'deny' as const,
    getEpoch: async () => 0,
    getBoundPileMac: async () => null,
    claimSlot: async () => true,
    isSlotClaimed: async () => false,
    appendLog: async (log: never) => log,
    listLogs: async () => [],
    verifyExternalTriggerToken: async () => false,
  };
  const low = await dryRunRule(
    task,
    {
      store,
      now: () => NOW,
      guardsDeps: {
        getPrivacySettings: async () => ({ allowLocation: false, allowWifi: false }),
        getVehicleSnapshot: async () => ({ batteryPercent: 50, raw: null }),
      },
    },
    { now: NOW },
  );
  assert.equal(low.ok, false);
  assert.equal(low.status, 'skipped');
  assert.match(low.skippedReason ?? '', /vehicle\.batteryPercent/);

  const high = await dryRunRule(
    task,
    {
      store,
      now: () => NOW,
      guardsDeps: {
        getPrivacySettings: async () => ({ allowLocation: false, allowWifi: false }),
        getVehicleSnapshot: async () => ({ batteryPercent: 90, raw: null }),
      },
    },
    { now: NOW },
  );
  assert.equal(high.ok, true, high.skippedReason);
  assert.equal(high.wouldRun, true);
});


test('AI 助手执行路径忽略遗留 conditionExpr，直接进入 AI 决策（规则路径仍消费）', async () => {
  const agentTask = {
    id: 'task_agent_cond',
    uid: 'uid_agent_cond',
    vin: 'VIN_AGENT_COND',
    title: 'AI 忽略条件表达式',
    enabled: true,
    trigger: { kind: 'daily', time: '07:30' },
    notifyMode: 'failure_only',
    maxDailyRuns: 3,
    cooldownMs: 300_000,
    externalTriggerEnabled: false,
    createdAt: NOW,
    updatedAt: NOW,
    mode: 'agent',
    prompt: '打开空调',
    // 模拟历史/误写数据：AI 路径不得读取该字段作为前置门槛。
    conditionExpr: {
      type: 'condition',
      field: 'vehicle.batteryPercent',
      op: 'gte',
      value: 99,
    },
  } as unknown as AgentScheduleTask;
  const store = {
    getTask: async (id: string) => (id === agentTask.id ? agentTask : null),
    getPolicy: async () => 'deny' as const,
    getEpoch: async () => 0,
    getBoundPileMac: async () => null,
    claimSlot: async () => true,
    isSlotClaimed: async () => false,
    appendLog: async (log: never) => log,
    listLogs: async () => [],
    verifyExternalTriggerToken: async () => false,
  };
  const result = await dryRunAgentTask(
    agentTask,
    {
      store,
      now: () => NOW,
      guardsDeps: {
        getPrivacySettings: async () => ({ allowLocation: false, allowWifi: false }),
        getVehicleSnapshot: async () => ({ batteryPercent: 10, raw: null }),
      },
      getVehicleContext: async () => ({
        vin: agentTask.vin,
        uid: agentTask.uid,
        vehicleTypeCode: 'F30',
        vehicleTypeName: 'G6',
        function: {},
        equipment: {},
        permissions: { remoteControl: { isPermanent: true, expireTime: null } },
        status: null,
        isOwner: true,
        location: null,
        locationAvailable: false,
        statusReceivedAt: null,
        remoteStartRemainingSec: null,
        boundPileMac: null,
      }),
    },
    { slot: 'agent-ignore-cond', now: NOW },
  );
  assert.equal(result.ok, true, result.skippedReason);
  assert.equal(result.wouldRun, true);
  assert.equal(result.guards.evaluated.includes('vehicle.batteryPercent'), false);
});

test('反例 P1-4：定位有有效坐标但未命中常用地点时 favoritePlace 为空集，eq=false、neq/NOT(eq)=true', async () => {
  const deps = makeDeps({
    currentLocation: async () => ({ lat: 31.5, lon: 121.5 }),
    getVehicleLocation: async () => null,
    getFrequentPlaces: async () => [
      { id: 'far', name: '远处家', lat: 30.0, lon: 120.0, radiusM: 50 },
    ],
  });
  const context = await collectScheduleConditionContext(deps, {
    fields: ['location.favoritePlace'],
    now: NOW,
  });
  assert.deepEqual(context.fields['location.favoritePlace'], []);

  const eq = { type: 'condition' as const, field: 'location.favoritePlace' as const, op: 'eq' as const, value: { name: '家', source: 'phone' as const } };
  const eqRes = evaluateConditionExpr(eq, context);
  assert.equal(eqRes.status, 'false');
  assert.equal(eqRes.ok, false);

  const neq = evaluateConditionExpr({ ...eq, op: 'neq' }, context);
  assert.equal(neq.status, 'true', '已知空集 neq 应为 true，而不是 unknown');
  const notEq = evaluateConditionExpr({ type: 'not', child: eq }, context);
  assert.equal(notEq.status, 'true');

  // 两个原始坐标均 null 且无 matchedPlace 时才按 unknown fail-closed。
  const noCoordContext = await collectScheduleConditionContext(
    makeDeps({
      currentLocation: async () => null as never,
      getVehicleLocation: async () => null,
    }),
    { fields: ['location.favoritePlace'], now: NOW },
  );
  assert.equal(noCoordContext.fields['location.favoritePlace'], undefined);
  const neqUnknown = evaluateConditionExpr({ ...eq, op: 'neq' }, noCoordContext);
  assert.equal(neqUnknown.status, 'unknown');
  assert.equal(neqUnknown.ok, false);
});

test('P2-3：favoritePlace 按 phone / vehicle 坐标分源匹配，不混用来源', async () => {
  const deps = makeDeps({
    currentLocation: async () => ({ lat: 31.2304, lon: 121.4737 }),
    // 车辆坐标在 80km 外（GCJ-02 转 WGS 后仍远离常用地点），仅手机命中“家”。
    getVehicleLocation: async () => ({ lat: 32.2, lon: 121.4737 }),
    getFrequentPlaces: async () => [
      { id: 'p1', name: '家', lat: 31.2304, lon: 121.4737, radiusM: 100 },
    ],
  });
  const context = await collectScheduleConditionContext(deps, {
    fields: ['location.favoritePlace'],
    now: NOW,
  });
  assert.deepEqual(context.fields['location.favoritePlace'], [
    { name: '家', source: 'phone' },
  ]);
  const base = { type: 'condition' as const, field: 'location.favoritePlace' as const };
  assert.equal(
    evaluateConditionExpr({ ...base, op: 'eq', value: { name: '家', source: 'phone' } }, context).ok,
    true,
  );
  assert.equal(
    evaluateConditionExpr({ ...base, op: 'eq', value: { name: '家', source: 'parking' } }, context).ok,
    false,
    '只有 phone 坐标命中时 parking 来源不得命中',
  );
});

test('P2-3：weather.data.ok=false 不采信部分数值，bleNearCar 距离兜底受 allowLocation 门控', async () => {
  let distanceCalls = 0;
  const weatherDeps = makeDeps({
    weatherClient: {
      getWeather: async () => ({
        temperatureC: 18,
        apparentTemperatureC: 18,
        weatherCode: 0,
        weatherText: '晴',
        humidityPercent: 50,
        precipitationProbabilityPercent: 0,
        windSpeedKmh: 0,
        observedAt: null,
        approximateLocation: { lat: 31.23, lon: 121.47 },
        source: 'bad-partial',
        ok: false,
        unavailableReason: 'unavailable',
      }),
    },
    getPrivacySettings: async () => ({ allowLocation: true, allowWifi: false }),
    isBleNearCar: undefined,
    getBleInfo: undefined,
    getDistanceToCarM: async () => {
      distanceCalls += 1;
      return 3;
    },
  });
  // 先关闭 allowLocation 验证 bleNearCar 的 getDistanceToCarM 兜底不读取距离。
  const noLocDeps: ScheduleConditionDeps = {
    ...weatherDeps,
    getPrivacySettings: async () => ({ allowLocation: false, allowWifi: false }),
  };
  const nearCtx = await collectScheduleConditionContext(noLocDeps, {
    fields: ['location.bleNearCar'],
    now: NOW,
  });
  assert.equal(distanceCalls, 0, 'allowLocation=false 时不得调用 getDistanceToCarM 兜底');
  assert.equal(nearCtx.fields['location.bleNearCar'], undefined);

  const weatherRes = await evaluateScheduleConditionExprWithDeps(
    { type: 'condition', field: 'weather.outsideTempC', op: 'eq', value: 18 },
    weatherDeps,
    { now: NOW },
  );
  assert.equal(weatherRes.ok, false, 'weather.data.ok=false 时即使携带 temperatureC 也不得判真');
});

test('反例 P2-3：组合节点仅向上传播失败/未知分支 violations，已通过分支不污染 skippedReason', () => {
  const falseLeaf = { type: 'condition' as const, field: 'vehicle.locked' as const, op: 'eq' as const, value: false };
  const trueLeaf = { type: 'condition' as const, field: 'vehicle.locked' as const, op: 'eq' as const, value: true };
  const unknownLeaf = { type: 'condition' as const, field: 'vehicle.batteryPercent' as const, op: 'gte' as const, value: 999 };

  const batteryMissing = {
    fields: { 'vehicle.locked': true },
  };
  const expr = {
    type: 'and' as const,
    children: [
      { type: 'or' as const, children: [falseLeaf, trueLeaf] },
      { ...unknownLeaf, field: 'vehicle.sentryEnabled' as const, op: 'eq' as const, value: true },
    ],
  };
  const result = evaluateConditionExpr(expr, batteryMissing);
  assert.equal(result.status, 'unknown');
  assert.deepEqual(result.unknownFields, ['vehicle.sentryEnabled']);
  assert.equal(result.violations.some((item) => item.code === 'condition_failed'), false);
  assert.doesNotMatch(result.skippedReason ?? '', /vehicle\.locked.*条件不满足/);
  assert.match(result.skippedReason ?? '', /vehicle\.sentryEnabled/);
});

test('反例 P2-R2-3：仅一方坐标可用时查询缺失来源的 favoritePlace eq/neq 均为 unknown', async () => {
  const deps = makeDeps({
    currentLocation: async () => ({ lat: 31.2304, lon: 121.4737 }),
    getVehicleLocation: async () => null,
    getFrequentPlaces: async () => [
      { id: 'p1', name: '家', lat: 31.2304, lon: 121.4737, radiusM: 100 },
    ],
  });
  const context = await collectScheduleConditionContext(deps, {
    fields: ['location.favoritePlace'],
    now: NOW,
  });
  assert.deepEqual(context.locationFavoriteSourceAvailability, { parking: false, phone: true });

  const parkingLeaf = {
    type: 'condition' as const,
    field: 'location.favoritePlace' as const,
    value: { name: '家', source: 'parking' as const },
  };
  for (const op of ['eq', 'neq'] as const) {
    const result = evaluateConditionExpr({ ...parkingLeaf, op }, context);
    assert.equal(result.status, 'unknown', `parking ${op} 在车辆坐标缺失时不得误判 true/false`);
    assert.equal(result.ok, false);
  }
  // 已知的 phone 来源仍正常求值。
  assert.equal(
    evaluateConditionExpr(
      { ...parkingLeaf, op: 'eq', value: { name: '家', source: 'phone' } },
      context,
    ).status,
    'true',
  );

  // 反向：仅车辆坐标可用时查询 phone 来源同样 unknown。
  const vehicleOnly = await collectScheduleConditionContext(
    makeDeps({
      currentLocation: async () => null as never,
      getVehicleLocation: async () => ({ lat: 31.2304, lon: 121.4737 }),
      getFrequentPlaces: async () => [],
    }),
    { fields: ['location.favoritePlace'], now: NOW },
  );
  assert.equal(vehicleOnly.locationFavoriteSourceAvailability?.phone, false);
  const phoneNeq = evaluateConditionExpr(
    { ...parkingLeaf, op: 'neq', value: { name: '家', source: 'phone' } },
    vehicleOnly,
  );
  assert.equal(phoneNeq.status, 'unknown');
});
