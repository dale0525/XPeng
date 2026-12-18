/**
 * 路由层的车型能力接线（`sendVehicleCommand`）。
 *
 * 守三条本期明写的边界：
 * 1. 闪灯：DF/DG 的 `isSupportBleFindCar=false`，直走云端（0 次 BLE、不烧材料）；
 *    EF/EA/FA/HA 走蓝牙优先、失败回退云端；
 * 2. 尾门（BLE-only）：蓝牙失败**不回头走云端**（无云端尾门载荷）；
 * 3. 本车蓝牙总开关关闭：可云端执行的指令直走云端，纯蓝牙能力（尾门）明确失败。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { sendVehicleCommand } from '../packages/protocol/src/ble-v2-routing.ts';
import { setBleKeyEnabledFlag } from '../packages/protocol/src/ble-v2-context.ts';
import type { CommandDef } from '../packages/protocol/src/commands.ts';

const def = (id: string): CommandDef => ({ id } as CommandDef);

interface CallLog { ble: number; send: number; order: string[] }

function makeLinks(bleBehavior: 'ok' | 'fail' = 'ok') {
  const log: CallLog = { ble: 0, send: 0, order: [] };
  const links = {
    async send(): Promise<{ ok: boolean; msgId: string; error?: string }> {
      log.send += 1;
      log.order.push('send');
      return { ok: true, msgId: 'cloud' };
    },
    async executePreparedV2(): Promise<{ code: number }> {
      log.ble += 1;
      log.order.push('ble');
      if (bleBehavior === 'fail') throw new Error('BLE link is not connected');
      return { code: 200 };
    },
  };
  return { log, links };
}

test('闪灯在 DF/DG：0 次 BLE，直走云端', async () => {
  setBleKeyEnabledFlag(null);
  for (const code of ['DF', 'DG']) {
    const { log, links } = makeLinks('fail');
    const result = await sendVehicleCommand({ vin: 'V', vehicleTypeCode: code }, def('light.flash'), links);
    assert.equal(log.ble, 0, `${code} 闪灯不应触达 BLE`);
    assert.equal(log.send, 1);
    assert.equal(result.ok, true);
  }
});

test('闪灯在 EF/EA/FA/HA：蓝牙优先，失败回退云端', async () => {
  setBleKeyEnabledFlag(null);
  for (const code of ['EF', 'EA', 'FA', 'HA']) {
    const { log, links } = makeLinks('fail');
    const result = await sendVehicleCommand({ vin: 'V', vehicleTypeCode: code }, def('light.flash'), links);
    assert.deepEqual(log.order, ['ble', 'send'], `${code} 应先蓝牙后云端`);
    assert.equal(log.ble, 1);
    assert.equal(log.send, 1);
    assert.equal(result.ok, true);
  }
});

test('闪灯在 EF：蓝牙成功则不重复下发云端', async () => {
  setBleKeyEnabledFlag(null);
  const { log, links } = makeLinks('ok');
  const result = await sendVehicleCommand({ vin: 'V', vehicleTypeCode: 'EF' }, def('light.flash'), links);
  assert.equal(log.ble, 1);
  assert.equal(log.send, 0);
  assert.equal(result.ok, true);
});

test('尾门（BLE-only）：蓝牙失败后绝不回退云端', async () => {
  setBleKeyEnabledFlag(null);
  for (const code of ['DF', 'EF']) {
    const { log, links } = makeLinks('fail');
    const result = await sendVehicleCommand({ vin: 'V', vehicleTypeCode: code }, def('trunk.open'), links);
    assert.equal(log.ble, 1, `${code} 尾门应尝试一次蓝牙`);
    assert.equal(log.send, 0, `${code} 尾门失败不得走云端`);
    assert.equal(result.ok, false);
  }
});

test('普通车控在 DF：蓝牙失败后回退云端', async () => {
  setBleKeyEnabledFlag(null);
  const { log, links } = makeLinks('fail');
  const result = await sendVehicleCommand({ vin: 'V', vehicleTypeCode: 'DF' }, def('door.unlock'), links);
  assert.deepEqual(log.order, ['ble', 'send']);
  assert.equal(result.ok, true);
});

test('总开关关闭：可云端执行的指令直走云端（0 次 BLE）', async () => {
  setBleKeyEnabledFlag('0');
  for (const id of ['door.unlock', 'light.flash', 'window.up']) {
    // 即使是 EF（本来会走蓝牙的普通指令 / 闪灯），关闭后也必须直走云端
    const { log, links } = makeLinks('fail');
    const result = await sendVehicleCommand({ vin: 'V', vehicleTypeCode: 'EF' }, def(id), links);
    assert.equal(log.ble, 0, `${id} 关闭总开关后不应触达 BLE`);
    assert.equal(log.send, 1, `${id} 应走云端`);
    assert.equal(result.ok, true);
  }
  setBleKeyEnabledFlag(null);
});

test('总开关关闭：纯蓝牙尾门明确失败，不走云端', async () => {
  setBleKeyEnabledFlag('0');
  const { log, links } = makeLinks('fail');
  const result = await sendVehicleCommand({ vin: 'V', vehicleTypeCode: 'DF' }, def('trunk.open'), links);
  assert.equal(log.ble, 0);
  assert.equal(log.send, 0);
  assert.equal(result.ok, false);
  assert.match(result.error ?? '', /蓝牙钥匙已关闭/);
  setBleKeyEnabledFlag(null);
});

test('关闭总开关不改变 unsupported 车型的“走云端”行为', async () => {
  setBleKeyEnabledFlag(null);
  const { log, links } = makeLinks('fail');
  const result = await sendVehicleCommand({ vin: 'V', vehicleTypeCode: 'FE' }, def('door.lock'), links);
  assert.equal(log.ble, 0);
  assert.equal(log.send, 1);
  assert.equal(result.ok, true);
});
