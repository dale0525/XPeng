/**
 * 方案 1b：切车时「未就绪/空车型」帧不得误判 unsupported 而关蓝牙；
 * 真正不支持蓝牙的车型、或用户明确禁用蓝牙时仍要正常关闭。
 *
 * 纯函数 decideBleSwitchForVehicle / resolveBleKeyEnabled 单测（不依赖 react-native）。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  decideBleSwitchForVehicle,
  isBleSwitchNotReady,
  resolveBleKeyEnabled,
} from '../packages/protocol/src/ble-v2-context.ts';

test('isBleSwitchNotReady：仅“有车对象但车型空”为真（同步判定）', () => {
  assert.equal(isBleSwitchNotReady({ hasVehicle: true, typeCode: '' }), true);
  assert.equal(isBleSwitchNotReady({ hasVehicle: true, typeCode: '   ' }), true);
  assert.equal(isBleSwitchNotReady({ hasVehicle: true, typeCode: 'DF' }), false);
  assert.equal(isBleSwitchNotReady({ hasVehicle: false, typeCode: '' }), false, '无车走登出清理，不属未就绪帧');
});

test('瞬态空车型帧（有车对象但 typeCode 空/空白）→ 不关蓝牙（ignore-not-ready）', () => {
  // 2026-12-20 12:32:36 冷启动瞬态：vin 已知但 typeCode 还没就绪。
  assert.equal(decideBleSwitchForVehicle({ hasVehicle: true, typeCode: '', bleEnabled: false }), 'ignore-not-ready');
  assert.equal(decideBleSwitchForVehicle({ hasVehicle: true, typeCode: '   ', bleEnabled: false }), 'ignore-not-ready');
});

test('真不支持蓝牙的车型（如 DB/DJ）→ 仍正常关蓝牙（disable）', () => {
  assert.equal(decideBleSwitchForVehicle({ hasVehicle: true, typeCode: 'DB', bleEnabled: false }), 'disable');
  assert.equal(decideBleSwitchForVehicle({ hasVehicle: true, typeCode: 'DJ', bleEnabled: false }), 'disable');
});

test('用户明确禁用蓝牙（DF 但开关存储为 0）→ 仍正常关蓝牙（disable）', () => {
  assert.equal(resolveBleKeyEnabled('DF', '0'), false);
  assert.equal(decideBleSwitchForVehicle({ hasVehicle: true, typeCode: 'DF', bleEnabled: false }), 'disable');
});

test('正常车型且开关未关 → 按正常切车流程（keep）', () => {
  assert.equal(resolveBleKeyEnabled('DF', null), true);
  assert.equal(resolveBleKeyEnabled('DF', '1'), true);
  assert.equal(decideBleSwitchForVehicle({ hasVehicle: true, typeCode: 'DF', bleEnabled: true }), 'keep');
});

test('无车（登出/未选中）→ 关蓝牙（disable）', () => {
  assert.equal(decideBleSwitchForVehicle({ hasVehicle: false, typeCode: '', bleEnabled: false }), 'disable');
});
