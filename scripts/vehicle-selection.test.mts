/**
 * 多车「当前活跃车」选择的契约。
 *
 * 选择规则只有一条主线：**优先持久化的 vin，未命中回退列表第一辆，空列表返回 null**。
 * 三种情形分别对应三种真实事故：
 *
 * - 不看持久化 vin → 用户切到 B 车后重启，界面回到 A 车（选了个「不是他选的车」）；
 * - 未命中不回退 → 车辆被解绑后界面永远停在「正在读取车辆信息…」；
 * - 空列表随手挑一辆 → 冷启动闪出别人的/不存在的车。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  normalizeVin,
  selectVehicle,
  vehicleCodeLabel,
  vehiclePlateLabel,
} from '../packages/protocol/src/vehicle-selection.ts';

const A = { vin: 'LDC61A2A1NG123456', plateNo: '粤B12345', vehicleTypeCode: 'D55' };
const B = { vin: 'LDC61A2A1NG654321', plateNo: '', vehicleTypeCode: 'DF' };

test('preferred vin wins over list order', () => {
  assert.equal(selectVehicle([A, B], B.vin)?.vin, B.vin);
  assert.equal(selectVehicle([A, B], A.vin)?.vin, A.vin);
});

test('a preferred vin that no longer exists falls back to the first vehicle', () => {
  // 车辆被解绑/转让后，持久化里的 vin 还在，但列表里已经没有了。
  assert.equal(selectVehicle([A, B], 'LDC00000000000000'), A);
});

test('an empty or missing preferred value falls back to the first vehicle', () => {
  for (const preferred of [null, undefined, '', '   ']) {
    assert.equal(selectVehicle([A, B], preferred), A, `preferred=${String(preferred)}`);
  }
});

test('an empty list selects nothing instead of inventing a vehicle', () => {
  assert.equal(selectVehicle([], A.vin), null);
  assert.equal(selectVehicle(null, A.vin), null);
  assert.equal(selectVehicle(undefined, null), null);
});

test('vin comparison trims whitespace on both sides but stays case sensitive', () => {
  const stored = { vin: '  LDC61A2A1NG654321  ' };
  assert.equal(selectVehicle([A, stored], B.vin)?.vin, stored.vin);
  assert.equal(normalizeVin('  x  '), 'x');
  assert.equal(normalizeVin(42), '');
  // 车架号标准是大写；服务端原样下发，不做大小写归一以免掩盖上游异常。
  assert.equal(selectVehicle([B], B.vin.toLowerCase()), B);
});

test('plate line prefers the plate, otherwise only the last six VIN chars', () => {
  assert.equal(vehiclePlateLabel(A), '粤B12345');
  assert.equal(vehiclePlateLabel(B), 'VIN 尾号 654321');
  // 完整 17 位永远不出现：这条也是隐私红线（截图/分享日志时不该带车架号）。
  assert.ok(!vehiclePlateLabel(B).includes(B.vin));
  assert.equal(vehiclePlateLabel({ vin: '', plateNo: ' ' }), '—');
});

test('code line prefers vehicleTypeCode and falls back to the server type name', () => {
  assert.equal(vehicleCodeLabel({ vehicleTypeCode: 'DF' }), 'DF');
  assert.equal(vehicleCodeLabel({ vehicleTypeCode: '', vehicleTypeName: 'P5' }), 'P5');
  assert.equal(vehicleCodeLabel({}), '');
});