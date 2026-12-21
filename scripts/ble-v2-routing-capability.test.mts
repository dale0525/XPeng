/**
 * 路由层的车型能力接线（`sendVehicleCommand`）。
 *
 * 守本期明写的边界：
 * 1. 闪灯：DF/DG 的 `isSupportBleFindCar=false`，直走云端（0 次 BLE、不烧材料）；
 *    EF/EA/FA/HA 走蓝牙优先、失败回退云端；
 * 2. 尾门（Spec §1.2 四分支）：二代车型蓝牙优先 + 云端兜底；非二代且支持云端直走云端；
 *    P5（mqttTrunk=false）仅 BLE、失败不回退云端并保留「车辆不在蓝牙范围内」文案；
 *    既不支持蓝牙也不支持云端则明确拒绝；
 * 3. 本车蓝牙总开关关闭：可云端执行的指令直走云端，纯蓝牙能力（P5 尾门）明确失败。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  BLE_ONLY_V2_COMMAND_IDS,
  isBleOnlyCommand,
  sendVehicleCommand,
} from '../packages/protocol/src/ble-v2-routing.ts';
import { setBleKeyEnabledFlag } from '../packages/protocol/src/ble-v2-context.ts';
import type { CommandDef } from '../packages/protocol/src/commands.ts';

const def = (id: string): CommandDef => ({ id } as CommandDef);

interface CallLog { ble: number; send: number; order: string[] }

function makeLinks(
  bleBehavior: 'ok' | 'fail' | 'outOfRange' | 'unconfirmed' | 'rangingCollector' = 'ok',
  cloudOk = true,
) {
  const log: CallLog = { ble: 0, send: 0, order: [] };
  const links = {
    async send(): Promise<{ ok: boolean; msgId: string; error?: string }> {
      log.send += 1;
      log.order.push('send');
      return cloudOk
        ? { ok: true, msgId: 'cloud' }
        : { ok: false, msgId: '', error: '云端失败' };
    },
    async executePreparedV2(): Promise<{ code: number }> {
      log.ble += 1;
      log.order.push('ble');
      if (bleBehavior === 'outOfRange') {
        const error = new Error('vehicle not advertising');
        error.name = 'BleOutOfRangeError';
        throw error;
      }
      if (bleBehavior === 'fail') throw new Error('BLE link is not connected');
      if (bleBehavior === 'rangingCollector') throw new Error('ranging-collector: no command');
      if (bleBehavior === 'unconfirmed') return { code: 163 };
      return { code: 200 };
    },
  };
  return { log, links };
}

test('BLE_ONLY_V2_COMMAND_IDS 已清空，trunk 不再是 BLE-only', () => {
  assert.deepEqual([...BLE_ONLY_V2_COMMAND_IDS], []);
  assert.equal(isBleOnlyCommand('trunk.open'), false);
  assert.equal(isBleOnlyCommand('trunk.close'), false);
  assert.equal(isBleOnlyCommand('door.unlock'), false);
});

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

// ── 尾门四分支 ──

test('尾门分支①：二代车型（EF）蓝牙可用 → 先 BLE，成功不重复云端', async () => {
  setBleKeyEnabledFlag(null);
  const { log, links } = makeLinks('ok');
  const result = await sendVehicleCommand({ vin: 'V', vehicleTypeCode: 'EF' }, def('trunk.open'), links);
  assert.deepEqual(log.order, ['ble']);
  assert.equal(log.ble, 1);
  assert.equal(log.send, 0);
  assert.equal(result.ok, true);
});

test('尾门分支①：163 unconfirmed 视为已送达，不重复云端', async () => {
  setBleKeyEnabledFlag(null);
  const { log, links } = makeLinks('unconfirmed');
  const result = await sendVehicleCommand({ vin: 'V', vehicleTypeCode: 'EF' }, def('trunk.close'), links);
  assert.equal(log.ble, 1);
  assert.equal(log.send, 0);
  assert.equal(result.unconfirmed, true);
});

test('尾门分支②：二代车型（EF）蓝牙失败且 mqttTrunk=true → 云端兜底', async () => {
  setBleKeyEnabledFlag(null);
  const { log, links } = makeLinks('fail');
  const result = await sendVehicleCommand({ vin: 'V', vehicleTypeCode: 'EF' }, def('trunk.open'), links);
  assert.deepEqual(log.order, ['ble', 'send']);
  assert.equal(result.ok, true);
});

test('尾门分支②：蓝牙与云端都失败 → 错误信息合并两边原因', async () => {
  setBleKeyEnabledFlag(null);
  const { log, links } = makeLinks('fail', false);
  const result = await sendVehicleCommand({ vin: 'V', vehicleTypeCode: 'EF' }, def('trunk.open'), links);
  assert.equal(result.ok, false);
  assert.match(result.error ?? '', /BLE link is not connected/);
  assert.match(result.error ?? '', /云端重试失败：云端失败/);
});

test('尾门分支③：非二代车型（FE）但 mqttTrunk=true → 0 次 BLE 直走云端', async () => {
  setBleKeyEnabledFlag(null);
  const { log, links } = makeLinks('fail');
  const result = await sendVehicleCommand({ vin: 'V', vehicleTypeCode: 'FE' }, def('trunk.open'), links);
  assert.equal(log.ble, 0);
  assert.equal(log.send, 1);
  assert.equal(result.ok, true);
});

test('尾门分支④：P5(DF) mqttTrunk=false → 仅 BLE，失败绝不回退云端', async () => {
  setBleKeyEnabledFlag(null);
  const { log, links } = makeLinks('fail');
  const result = await sendVehicleCommand({ vin: 'V', vehicleTypeCode: 'DF' }, def('trunk.open'), links);
  assert.equal(log.ble, 1, 'DF 尾门应尝试一次蓝牙');
  assert.equal(log.send, 0, 'DF 尾门失败不得走云端');
  assert.equal(result.ok, false);
});

test('尾门分支④：P5(DF) 蓝牙不在范围 → 保留「车辆不在蓝牙范围内」文案', async () => {
  setBleKeyEnabledFlag(null);
  const { log, links } = makeLinks('outOfRange');
  const result = await sendVehicleCommand({ vin: 'V', vehicleTypeCode: 'DF' }, def('trunk.close'), links);
  assert.equal(log.send, 0);
  assert.equal(result.ok, false);
  assert.match(result.error ?? '', /车辆不在蓝牙范围内/);
});

test('尾门分支④：既不支持蓝牙也不支持云端（DB）→ 明确拒绝', async () => {
  setBleKeyEnabledFlag(null);
  const { log, links } = makeLinks('ok');
  const result = await sendVehicleCommand({ vin: 'V', vehicleTypeCode: 'DB' }, def('trunk.open'), links);
  assert.equal(log.ble, 0);
  assert.equal(log.send, 0);
  assert.equal(result.ok, false);
  assert.match(result.error ?? '', /当前车型不支持云端尾门/);
});

test('仅测距采集：BLE 抛采集哨兵且云端失败 → 提示改走云端且不泄漏内部串', async () => {
  setBleKeyEnabledFlag(null);
  const { log, links } = makeLinks('rangingCollector', false);
  const result = await sendVehicleCommand({ vin: 'V', vehicleTypeCode: 'FA' }, def('light.flash'), links);
  assert.equal(log.ble, 1);
  assert.equal(log.send, 1);
  assert.equal(result.ok, false);
  assert.match(result.error ?? '', /已开启仅测距采集/);
  assert.ok(!(result.error ?? '').includes('ranging-collector: no command'));
  assert.match(result.error ?? '', /云端发送失败：云端失败/);
});

test('仅测距采集：BLE 抛采集哨兵但云端成功 → 成功路径不受影响', async () => {
  setBleKeyEnabledFlag(null);
  const { log, links } = makeLinks('rangingCollector', true);
  const result = await sendVehicleCommand({ vin: 'V', vehicleTypeCode: 'FA' }, def('light.flash'), links);
  assert.equal(log.ble, 1);
  assert.equal(log.send, 1);
  assert.equal(result.ok, true);
});

test('仅测距采集：尾门分支双路失败同样不泄漏内部串', async () => {
  setBleKeyEnabledFlag(null);
  const { log, links } = makeLinks('rangingCollector', false);
  const result = await sendVehicleCommand({ vin: 'V', vehicleTypeCode: 'EF' }, def('trunk.open'), links);
  assert.equal(log.ble, 1);
  assert.equal(log.send, 1);
  assert.equal(result.ok, false);
  assert.match(result.error ?? '', /已开启仅测距采集/);
  assert.ok(!(result.error ?? '').includes('ranging-collector: no command'));
  assert.match(result.error ?? '', /云端发送失败：云端失败/);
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

test('总开关关闭：二代车型尾门（EF, mqttTrunk=true）直走云端', async () => {
  setBleKeyEnabledFlag('0');
  const { log, links } = makeLinks('fail');
  const result = await sendVehicleCommand({ vin: 'V', vehicleTypeCode: 'EF' }, def('trunk.open'), links);
  assert.equal(log.ble, 0);
  assert.equal(log.send, 1);
  assert.equal(result.ok, true);
  setBleKeyEnabledFlag(null);
});

test('总开关关闭：纯蓝牙尾门（DF）明确失败，不走云端', async () => {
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
