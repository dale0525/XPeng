/**
 * per-vin 存储与老用户平滑迁移的契约。
 *
 * 两条要求同时成立才算对：
 * 1. 单车老用户升级后，原来的开关/标定/例外名单照旧生效（不能丢配置）；
 * 2. 第二辆车不能继承第一辆车的标定值（否则 B 车的解锁距离会按 A 车的车况算，
 *    表现是「走近 B 车不解锁」或「离得还远就解锁」）。
 *
 * 唯一能同时满足的规则：**首次读取时把旧全局值迁进该车桶，并删除旧键**。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  PROXIMITY_LEGACY_KEY,
  StorageKey,
  proximityPrefKey,
  selectedVinKey,
} from '../apps/mobile/src/core/storage-keys.ts';
import {
  hasScopedTarget,
  parseProximityEnabled,
  planLegacyClear,
  planScopedRead,
  serializeProximityEnabled,
} from '../apps/mobile/src/core/proximity-store.ts';

test('selected vin is scoped per account uid', () => {
  assert.equal(selectedVinKey(1234567890), `${StorageKey.selectedVin}.1234567890`);
  assert.equal(selectedVinKey('9876543210'), `${StorageKey.selectedVin}.9876543210`);
  assert.notEqual(selectedVinKey(1), selectedVinKey(2));
  // 数字与字符串 uid 必须落到同一个键，否则同一账号会有两份选择。
  assert.equal(selectedVinKey(42), selectedVinKey('42'));
});

test('proximity config is bucketed per vin, with the legacy global key as fallback', () => {
  for (const kind of ['autoUnlock', 'calibration', 'suppression'] as const) {
    const scoped = proximityPrefKey(kind, 'LDC61A2A1NG123456');
    assert.equal(scoped, `${PROXIMITY_LEGACY_KEY[kind]}.LDC61A2A1NG123456`);
    // 没有 vin 时退回旧全局键：冷启动早于车辆列表，此时建桶等于给「不知道哪辆车」建桶。
    assert.equal(proximityPrefKey(kind, ''), PROXIMITY_LEGACY_KEY[kind]);
    assert.equal(proximityPrefKey(kind, null), PROXIMITY_LEGACY_KEY[kind]);
  }
  assert.notEqual(
    proximityPrefKey('calibration', 'LDC61A2A1NG123456'),
    proximityPrefKey('calibration', 'LDC61A2A1NG654321'),
  );
});

test('the car bucket wins once it exists', () => {
  const plan = planScopedRead('{scoped:1}', '{legacy:1}');
  assert.equal(plan.value, '{scoped:1}');
  assert.equal(plan.source, 'scoped');
  assert.equal(plan.write, null);
  assert.equal(plan.clearLegacy, false, '迁移已完成，不再动旧键');
});

test('first read of a vin inherits the legacy value, writes the bucket and clears the legacy key', () => {
  const plan = planScopedRead(null, '{legacy:1}');
  assert.equal(plan.value, '{legacy:1}');
  assert.equal(plan.source, 'legacy');
  assert.equal(plan.write, '{legacy:1}', '必须写进本车桶，下不为例');
  assert.equal(plan.clearLegacy, true, '必须删旧键，否则第二辆车会误继承');
});

test('a second vehicle gets defaults after the first migrated the legacy key', () => {
  // 模拟顺序：A 车首读 → 迁移并删旧键；随后切 B 车。
  let legacy: string | null = '{calibration-A}';
  const a = planScopedRead(null, legacy);
  assert.equal(a.value, '{calibration-A}');
  if (a.clearLegacy) legacy = null;
  const b = planScopedRead(null, legacy);
  assert.equal(b.value, null, 'B 车必须落回默认值，而不是 A 车的标定');
  assert.equal(b.source, 'none');
  assert.equal(b.write, null);
});

test('no stored value anywhere means defaults and no writes', () => {
  const plan = planScopedRead(null, null);
  assert.deepEqual(plan, { value: null, source: 'none', write: null, clearLegacy: false });
  // 空串也要按「没存过」处理：旧版本可能写过空串，把它当值会覆盖默认阈值。
  assert.equal(planScopedRead('', '').source, 'none');
  assert.equal(planScopedRead(undefined, undefined).source, 'none');
});

test('proximity switch serialisation matches the legacy representation', () => {
  assert.equal(serializeProximityEnabled(true), '1');
  assert.equal(serializeProximityEnabled(false), '0');
  assert.equal(parseProximityEnabled('1'), true);
  for (const raw of ['0', '', null, undefined, 'true']) {
    assert.equal(parseProximityEnabled(raw), false, `raw=${String(raw)}`);
  }
});

test('the legacy key is only removed after the bucket write actually succeeded', () => {
  const scoped = proximityPrefKey('calibration', 'LDC61A2A1NG123456');
  const legacy = PROXIMITY_LEGACY_KEY.calibration;
  assert.equal(planLegacyClear(true, scoped, legacy), true, '写成功必须清旧键，否则下一辆车误继承');
  assert.equal(planLegacyClear(false, scoped, legacy), false, '写失败绝不能清旧键，否则老用户配置凭空消失');
  // vin 为空时「分桶键」就是旧全局键本身：删它等于删刚写进去的值。
  assert.equal(planLegacyClear(true, legacy, legacy), false);
});

test('writing a bucket also consumes the legacy key, so a later switch cannot inherit it', () => {
  const legacy = PROXIMITY_LEGACY_KEY.calibration;
  // 用户在 A 车上调了标定（写成功），旧键被消费；随后首次切换到 B 车。
  let legacyStore: string | null = '{calibration-A-legacy}';
  const aScoped = proximityPrefKey('calibration', 'LDC61A2A1NG123456');
  if (planLegacyClear(true, aScoped, legacy)) legacyStore = null;
  const b = planScopedRead(null, legacyStore);
  assert.equal(b.source, 'none', 'B 车不能继承 A 车的标定');
  assert.equal(b.value, null);
});

test('a failed bucket write keeps the legacy key so the next read can still migrate', () => {
  const legacy = PROXIMITY_LEGACY_KEY.calibration;
  // 写入失败（低存储/重启瞬断）时旧键必须留着：下一辆车首次读取仍能迁到，
  // 即少量多继承一次，也绝不能把老用户的配置发掉。
  let legacyStore: string | null = '{calibration-A-legacy}';
  const aScoped = proximityPrefKey('calibration', 'LDC61A2A1NG123456');
  if (planLegacyClear(false, aScoped, legacy)) legacyStore = null;
  const next = planScopedRead(null, legacyStore);
  assert.equal(next.source, 'legacy');
  assert.equal(next.value, '{calibration-A-legacy}');
  assert.equal(next.clearLegacy, true, '这一次读取成功后要补上删除');
});

test('saving without a vin target is refused instead of writing the legacy global key', () => {
  assert.equal(hasScopedTarget('LDC61A2A1NG123456'), true);
  for (const vin of ['', '   ', null, undefined]) {
    assert.equal(hasScopedTarget(vin), false, `vin=${String(vin)}`);
  }
  // 空 vin 时 proximityPrefKey 的兜底确实是旧全局键（供「读」兼容），所以「写」必须
  // 自己挡下来，不能依赖键名区分。
  assert.equal(proximityPrefKey('autoUnlock', ''), PROXIMITY_LEGACY_KEY.autoUnlock);
  assert.equal(proximityPrefKey('autoUnlock', '   '), PROXIMITY_LEGACY_KEY.autoUnlock);
});