import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  SCHEDULE_EXPR_MAX_DEPTH,
  SCHEDULE_EXPR_MAX_NODES,
  SCHEDULE_TIER_A_CONDITION_FIELDS,
  SCHEDULE_UNVERIFIED_B_FIELDS,
  validateConditionExprJson,
  validateTriggerExprJson,
} from '../packages/protocol/src/schedule-expr.ts';

test('TriggerExpr：合法多源触发器与 OR/AND/NOT 组合通过', () => {
  const expr = {
    type: 'or',
    children: [
      { type: 'time', kind: 'daily', time: '07:30' },
      { type: 'time', kind: 'cron', expr: '0 7 * * 1-5' },
      { type: 'external' },
      { type: 'vehicle.proximity', event: 'near', maxDistanceM: 50 },
      { type: 'vehicle.lock', event: 'auto_unlock' },
      { type: 'vehicle.ble', event: 'connected' },
      {
        type: 'and',
        windowMinutes: 10,
        children: [
          { type: 'phone.wifi', event: 'connected', ssid: 'HomeWiFi' },
          { type: 'phone.charging', event: 'started' },
          { type: 'phone.battery', direction: 'below', thresholdPercent: 20 },
          { type: 'phone.bluetooth', event: 'connected', deviceName: 'XPENG' },
          { type: 'vehicle.poll', field: 'vehicle.locked', op: 'eq', value: true, intervalMinutes: 30 },
        ],
      },
      {
        type: 'not',
        child: { type: 'phone.wifi', event: 'connected', ssid: 'OfficeWiFi' },
      },
    ],
  };
  const result = validateTriggerExprJson(expr);
  assert.equal(result.ok, true);
  assert.deepEqual(result.value, expr);

  // JSON 字符串入口同样支持。
  const fromString = validateTriggerExprJson(JSON.stringify(expr));
  assert.equal(fromString.ok, true);

  // AND 滑动窗边界 1 与 60 均合法。
  for (const windowMinutes of [1, 60]) {
    const ok = validateTriggerExprJson({
      type: 'and',
      windowMinutes,
      children: [{ type: 'time', kind: 'daily', time: '08:00' }, { type: 'external' }],
    });
    assert.equal(ok.ok, true);
  }
});

test('TriggerExpr：嵌套深度上限 2 层，超过拒绝并带 retryHint', () => {
  const okDepth2 = {
    type: 'or',
    children: [
      {
        type: 'and',
        windowMinutes: 15,
        children: [{ type: 'time', kind: 'daily', time: '09:00' }, { type: 'external' }],
      },
    ],
  };
  assert.equal(validateTriggerExprJson(okDepth2).ok, true);

  const tooDeep = {
    type: 'or',
    children: [
      {
        type: 'and',
        windowMinutes: 15,
        children: [
          {
            type: 'not',
            child: { type: 'time', kind: 'daily', time: '09:00' },
          },
        ],
      },
    ],
  };
  const result = validateTriggerExprJson(tooDeep);
  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.equal(result.code, 'E_EXPR_DEPTH_EXCEEDED');
  assert.ok(result.path.startsWith('$.children[0].children[0].child'));
  assert.ok(result.retryHint.length > 0);
  assert.equal(SCHEDULE_EXPR_MAX_DEPTH, 2);
});

test('TriggerExpr：AND 滑动窗只接受 1–60 整数分钟', () => {
  for (const windowMinutes of [0, 61, 1.5, -5, Number.NaN, '30', undefined]) {
    const result = validateTriggerExprJson({
      type: 'and',
      windowMinutes,
      children: [{ type: 'time', kind: 'daily', time: '08:00' }, { type: 'external' }],
    });
    assert.equal(result.ok, false, `windowMinutes=${String(windowMinutes)} 应被拒绝`);
    if (result.ok) continue;
    assert.equal(result.code, 'E_EXPR_WINDOW_MINUTES');
    assert.equal(result.path, '$.windowMinutes');
    assert.ok(result.retryHint.includes('1–60'));
  }
});

test('TriggerExpr：顶层纯 NOT 与全树被 NOT 抑制均拒绝', () => {
  const rootNot = validateTriggerExprJson({
    type: 'not',
    child: { type: 'time', kind: 'daily', time: '08:00' },
  });
  assert.equal(rootNot.ok, false);
  if (!rootNot.ok) {
    assert.equal(rootNot.code, 'E_EXPR_ROOT_NOT');
    assert.ok(rootNot.retryHint.length > 0);
  }

  const allNegated = validateTriggerExprJson({
    type: 'or',
    children: [
      { type: 'not', child: { type: 'external' } },
      { type: 'not', child: { type: 'time', kind: 'daily', time: '08:00' } },
    ],
  });
  assert.equal(allNegated.ok, false);
  if (!allNegated.ok) {
    assert.equal(allNegated.code, 'E_EXPR_NO_POSITIVE_TRIGGER');
    assert.ok(allNegated.retryHint.length > 0);
  }

  const mixed = validateTriggerExprJson({
    type: 'and',
    windowMinutes: 30,
    children: [
      { type: 'not', child: { type: 'phone.wifi', event: 'connected', ssid: 'Office' } },
      { type: 'external' },
    ],
  });
  assert.equal(mixed.ok, true);
});

test('表达式：节点数超过上限拒绝', () => {
  const children = Array.from({ length: SCHEDULE_EXPR_MAX_NODES }, () => ({
    type: 'external' as const,
  }));
  const result = validateTriggerExprJson({ type: 'or', children });
  assert.equal(result.ok, false);
  if (!result.ok) {
    assert.equal(result.code, 'E_EXPR_NODE_LIMIT');
    assert.ok(result.retryHint.includes(String(SCHEDULE_EXPR_MAX_NODES)));
  }
  const conditionChildren = Array.from({ length: SCHEDULE_EXPR_MAX_NODES }, () => ({
    type: 'condition' as const,
    field: 'vehicle.locked' as const,
    op: 'eq' as const,
    value: true,
  }));
  const cond = validateConditionExprJson({ type: 'or', children: conditionChildren });
  assert.equal(cond.ok, false);
  if (!cond.ok) assert.equal(cond.code, 'E_EXPR_NODE_LIMIT');
});

test('TriggerExpr：once 旧触发类型拒绝新建，非法时间/Cron 值拒绝', () => {
  const once = validateTriggerExprJson({ type: 'time', kind: 'once', time: '08:00' });
  assert.equal(once.ok, false);
  if (!once.ok) {
    assert.equal(once.code, 'E_EXPR_LEGACY_TRIGGER_KIND');
    assert.equal(once.path, '$.kind');
    assert.ok(once.retryHint.includes('daily'));
  }
  const badTime = validateTriggerExprJson({ type: 'time', kind: 'daily', time: '25:99' });
  assert.equal(badTime.ok, false);
  if (!badTime.ok) assert.equal(badTime.code, 'E_EXPR_INVALID_VALUE');

  const badCron = validateTriggerExprJson({ type: 'time', kind: 'cron', expr: '* * *' });
  assert.equal(badCron.ok, false);
  if (!badCron.ok) assert.equal(badCron.code, 'E_EXPR_INVALID_VALUE');

  const badCustom = validateTriggerExprJson({ type: 'time', kind: 'custom', time: '08:00' });
  assert.equal(badCustom.ok, false);
  if (!badCustom.ok) assert.equal(badCustom.code, 'E_EXPR_INVALID_VALUE');

  const pollBadInterval = validateTriggerExprJson({
    type: 'vehicle.poll',
    field: 'vehicle.batteryPercent',
    op: 'lte',
    value: 20,
    intervalMinutes: 20,
  });
  assert.equal(pollBadInterval.ok, false);
  if (!pollBadInterval.ok) assert.equal(pollBadInterval.code, 'E_EXPR_INVALID_VALUE');
});

test('ConditionExpr：Tier-A 五类条件全部放行，室外气温与体感温度独立', () => {
  const fieldNames = SCHEDULE_TIER_A_CONDITION_FIELDS.map((item) => item.field);
  assert.ok(fieldNames.includes('weather.outsideTempC'));
  assert.ok(fieldNames.includes('weather.apparentTempC'));
  assert.notEqual('weather.outsideTempC', 'weather.apparentTempC');
  for (const category of ['security', 'energy', 'climate', 'time_location', 'environment_phone']) {
    assert.ok(SCHEDULE_TIER_A_CONDITION_FIELDS.some((item) => item.category === category));
  }

  const expr = {
    type: 'and',
    children: [
      {
        type: 'or',
        children: [
          { type: 'condition', field: 'vehicle.locked', op: 'eq', value: true },
          { type: 'condition', field: 'vehicle.doorFrontLeftOpen', op: 'eq', value: false },
          { type: 'condition', field: 'vehicle.doorFrontRightOpen', op: 'eq', value: false },
          { type: 'condition', field: 'vehicle.doorRearLeftOpen', op: 'eq', value: false },
          { type: 'condition', field: 'vehicle.doorRearRightOpen', op: 'eq', value: false },
          { type: 'condition', field: 'vehicle.trunkOpen', op: 'eq', value: false },
          { type: 'condition', field: 'vehicle.sentryEnabled', op: 'eq', value: true },
          { type: 'condition', field: 'vehicle.abnormalVibration', op: 'eq', value: false },
          { type: 'condition', field: 'vehicle.remoteStartActive', op: 'eq', value: false },
          { type: 'condition', field: 'vehicle.batteryPercent', op: 'between', value: [20, 80] },
          { type: 'condition', field: 'vehicle.charging', op: 'eq', value: true },
          { type: 'condition', field: 'vehicle.scheduledCharging', op: 'eq', value: true },
          { type: 'condition', field: 'vehicle.tirePressureWarning', op: 'eq', value: false },
          { type: 'condition', field: 'vehicle.climateOn', op: 'eq', value: true },
          { type: 'condition', field: 'vehicle.climateAuto', op: 'eq', value: true },
          { type: 'condition', field: 'vehicle.defrostOn', op: 'eq', value: false },
          { type: 'condition', field: 'vehicle.rapidTempControlOn', op: 'eq', value: false },
          { type: 'condition', field: 'vehicle.highTempSterilizationOn', op: 'eq', value: false },
          { type: 'condition', field: 'time.minuteOfDay', op: 'gte', value: 420 },
          { type: 'condition', field: 'time.weekday', op: 'in', value: [1, 2, 3, 4, 5] },
          {
            type: 'condition',
            field: 'location.favoritePlace',
            op: 'eq',
            value: { name: '家', source: 'parking' },
          },
          { type: 'condition', field: 'location.bleNearCar', op: 'eq', value: true },
          { type: 'condition', field: 'location.distanceToCarM', op: 'lte', value: 200 },
          { type: 'condition', field: 'weather.outsideTempC', op: 'lte', value: 35 },
          { type: 'condition', field: 'weather.apparentTempC', op: 'gte', value: 10 },
          { type: 'condition', field: 'weather.raining', op: 'eq', value: false },
          { type: 'condition', field: 'weather.snowing', op: 'eq', value: false },
          { type: 'condition', field: 'phone.batteryPercent', op: 'gte', value: 30 },
          { type: 'condition', field: 'phone.charging', op: 'eq', value: true },
          { type: 'condition', field: 'phone.network', op: 'in', value: ['wifi', 'cellular'] },
          { type: 'condition', field: 'phone.wifiSsid', op: 'eq', value: 'HomeWiFi' },
        ],
      },
      { type: 'not', child: { type: 'condition', field: 'phone.charging', op: 'eq', value: false } },
    ],
  };
  const result = validateConditionExprJson(expr);
  assert.equal(result.ok, true);
  assert.deepEqual(result.value, expr);

  const phonePlace = validateConditionExprJson({
    type: 'condition',
    field: 'location.favoritePlace',
    op: 'eq',
    value: { name: '公司', source: 'phone' },
  });
  assert.equal(phonePlace.ok, true);
});

test('ConditionExpr：B 档未实证字段全部拒收，未知字段/算子/取值结构化报错', () => {
  for (const field of SCHEDULE_UNVERIFIED_B_FIELDS) {
    const result = validateConditionExprJson({
      type: 'condition',
      field,
      op: 'eq',
      value: true,
    });
    assert.equal(result.ok, false, `B 档字段 ${field} 必须被拒绝`);
    if (result.ok) continue;
    assert.equal(result.code, 'E_EXPR_UNVERIFIED_FIELD');
    assert.equal(result.path, '$.field');
    assert.ok(result.retryHint.length > 0);
  }

  const unknownField = validateConditionExprJson({
    type: 'condition',
    field: 'vehicle.moonPhase',
    op: 'eq',
    value: 1,
  });
  assert.equal(unknownField.ok, false);
  if (!unknownField.ok) assert.equal(unknownField.code, 'E_EXPR_UNKNOWN_FIELD');

  const badOp = validateConditionExprJson({
    type: 'condition',
    field: 'vehicle.locked',
    op: 'contains',
    value: true,
  });
  assert.equal(badOp.ok, false);
  if (!badOp.ok) {
    assert.equal(badOp.code, 'E_EXPR_UNKNOWN_OPERATOR');
    assert.ok(badOp.retryHint.includes('eq'));
  }

  const badNumber = validateConditionExprJson({
    type: 'condition',
    field: 'vehicle.batteryPercent',
    op: 'gte',
    value: 120,
  });
  assert.equal(badNumber.ok, false);
  if (!badNumber.ok) assert.equal(badNumber.code, 'E_EXPR_INVALID_VALUE');

  const badBetween = validateConditionExprJson({
    type: 'condition',
    field: 'vehicle.batteryPercent',
    op: 'between',
    value: [80, 20],
  });
  assert.equal(badBetween.ok, false);
  if (!badBetween.ok) assert.equal(badBetween.code, 'E_EXPR_INVALID_VALUE');

  const badPlace = validateConditionExprJson({
    type: 'condition',
    field: 'location.favoritePlace',
    op: 'eq',
    value: { name: '家', source: 'gps' },
  });
  assert.equal(badPlace.ok, false);
  if (!badPlace.ok) assert.equal(badPlace.code, 'E_EXPR_INVALID_VALUE');
});

test('ConditionExpr：嵌套深度上限、未知字段与非法 JSON 安全拦截', () => {
  const depth3 = validateConditionExprJson({
    type: 'or',
    children: [
      {
        type: 'and',
        children: [
          {
            type: 'not',
            child: { type: 'condition', field: 'vehicle.locked', op: 'eq', value: true },
          },
        ],
      },
    ],
  });
  assert.equal(depth3.ok, false);
  if (!depth3.ok) assert.equal(depth3.code, 'E_EXPR_DEPTH_EXCEEDED');

  const unknownNodeField = validateConditionExprJson({
    type: 'condition',
    field: 'vehicle.locked',
    op: 'eq',
    value: true,
    unexpected: 1,
  });
  assert.equal(unknownNodeField.ok, false);
  if (!unknownNodeField.ok) assert.equal(unknownNodeField.code, 'E_EXPR_UNKNOWN_FIELD');

  const bFieldKey = validateConditionExprJson({
    type: 'condition',
    field: 'vehicle.locked',
    op: 'eq',
    value: true,
    cabinTempC: 25,
  });
  assert.equal(bFieldKey.ok, false);
  if (!bFieldKey.ok) assert.equal(bFieldKey.code, 'E_EXPR_UNVERIFIED_FIELD');

  for (const input of ['{bad json', '[]', 'null', null, 42, [], { type: 'or', children: [] }]) {
    const result = validateConditionExprJson(input);
    assert.equal(result.ok, false);
    if (!result.ok) {
      assert.ok(result.code.length > 0);
      assert.ok(result.path.length > 0);
      assert.ok(result.message.length > 0);
      assert.ok(result.retryHint.length > 0);
    }
  }

  const badJson = validateTriggerExprJson('{not-json');
  assert.equal(badJson.ok, false);
  if (!badJson.ok) assert.equal(badJson.code, 'E_EXPR_INVALID_JSON');

  const unknownType = validateTriggerExprJson({ type: 'teleport' });
  assert.equal(unknownType.ok, false);
  if (!unknownType.ok) {
    assert.equal(unknownType.code, 'E_EXPR_UNKNOWN_TYPE');
    assert.ok(unknownType.retryHint.length > 0);
  }

  const unknownTriggerField = validateTriggerExprJson({
    type: 'external',
    extra: true,
  });
  assert.equal(unknownTriggerField.ok, false);
  if (!unknownTriggerField.ok) assert.equal(unknownTriggerField.code, 'E_EXPR_UNKNOWN_FIELD');
});
