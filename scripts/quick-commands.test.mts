import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  APP_ONLY_COMMAND_IDS,
  CUSTOM_COMMAND_IDS,
  DEFAULT_CUSTOM_COMMAND_IDS,
  canSaveQuickCommands,
  effectiveQuickCommands,
  effectiveWidgetQuickCommands,
  isAppOnlyCommand,
  normalizeQuickCommands,
  parseQuickCommands,
  quickCommandSupported,
} from '../apps/mobile/src/core/quick-commands.ts';
import type { CloudCapabilities } from '../packages/protocol/src/cloud-capability.ts';

const DEFAULTS = ['doorLock', 'acOn', 'tailgateOpen', 'flash'];

test('falls back to the four designed shortcuts when nothing is stored', () => {
  assert.deepEqual(parseQuickCommands(null), DEFAULTS);
  assert.deepEqual(parseQuickCommands('not json'), DEFAULTS);
  assert.deepEqual(parseQuickCommands('{}'), DEFAULTS);
  assert.deepEqual([...DEFAULT_CUSTOM_COMMAND_IDS], DEFAULTS);
});

test('exposes all seventeen quick commands with defrost appended after remoteStart', () => {
  assert.equal(CUSTOM_COMMAND_IDS.length, 17);
  assert.equal(CUSTOM_COMMAND_IDS[14], 'remoteStart');
  assert.deepEqual(CUSTOM_COMMAND_IDS.slice(0, 14), [
    'doorLock', 'acOn', 'flash', 'horn', 'windowClose', 'windowVent',
    'shadeOpen', 'shadeClose', 'quickCool', 'quickWarm', 'highTempSterilize',
    'sentinelOn', 'tailgateOpen', 'tempPark',
  ]);
  assert.deepEqual(CUSTOM_COMMAND_IDS.slice(14), ['remoteStart', 'defrostFront', 'defrostRear']);
});

test('keeps only known shortcut ids in stored order and caps at four', () => {
  const saved = JSON.stringify(['flash', 'notAnId', 'windowClose', 'acOn', 'tempPark', 'shadeOpen']);
  assert.deepEqual(parseQuickCommands(saved), ['flash', 'windowClose', 'acOn', 'tempPark']);
});

test('drops the removed remoteUnlock and fills the empty slot with a real default', () => {
  const saved = JSON.stringify(['doorLock', 'remoteUnlock', 'acOn', 'flash']);
  assert.deepEqual(parseQuickCommands(saved), ['doorLock', 'acOn', 'flash', 'tailgateOpen']);
});

test('never returns duplicate or empty slots', () => {
  const saved = JSON.stringify(['flash', 'flash', 'remoteUnlock', 'acOn']);
  assert.deepEqual(parseQuickCommands(saved), ['flash', 'acOn', 'doorLock', 'tailgateOpen']);
});

test('remoteStart can be saved, parsed and normalized in the app', () => {
  const saved = ['remoteStart', 'doorLock', 'acOn', 'flash'];
  assert.equal(canSaveQuickCommands(saved), true);
  assert.deepEqual(parseQuickCommands(JSON.stringify(saved)), saved);
  assert.deepEqual(normalizeQuickCommands(saved as never), saved);
});

test('app-only commands are listed and detected by id', () => {
  assert.deepEqual([...APP_ONLY_COMMAND_IDS], ['remoteStart']);
  assert.equal(isAppOnlyCommand('remoteStart'), true);
  for (const id of CUSTOM_COMMAND_IDS.filter((item) => item !== 'remoteStart')) {
    assert.equal(isAppOnlyCommand(id), false, `${id} 不应被当作 App-only`);
  }
  assert.equal(isAppOnlyCommand('notAnId'), false);
});

test('save validation requires exactly four unique known commands', () => {
  assert.equal(canSaveQuickCommands(['doorLock', 'acOn', 'flash', 'horn']), true);
  assert.equal(canSaveQuickCommands(['doorLock', 'acOn', 'flash', 'remoteStart']), true);
  assert.equal(canSaveQuickCommands(['doorLock', 'acOn', 'flash']), false);
  assert.equal(canSaveQuickCommands(['doorLock', 'doorLock', 'flash', 'horn']), false);
  assert.equal(canSaveQuickCommands(['doorLock', 'acOn', 'flash', 'remoteUnlock']), false);
});

test('normalizing a draft matches what startup loading would produce', () => {
  const draft = ['flash', 'flash', 'acOn', 'remoteUnlock' as never];
  assert.deepEqual(normalizeQuickCommands(draft), parseQuickCommands(JSON.stringify(draft)));
});

/** 构造一份 caps；未指定的字段按 false（与「该车型不支持」一致）。 */
function caps(overrides: Partial<CloudCapabilities> = {}): CloudCapabilities {
  return {
    frontSeatHeat: false,
    frontSeatWind: false,
    backSeatHeat: false,
    backSeatWind: false,
    frontDeforest: false,
    rearDeforest: false,
    mqttTrunk: false,
    quickCool: false,
    quickWarm: false,
    highTemp: false,
    steeringHeat: false,
    mirrorHeat: false,
    driverSeatHeat: false,
    passengerSeatHeat: false,
    driverSeatWind: false,
    passengerSeatWind: false,
    seatZoneCmdType: { driver: 1, passenger: 0, leftRear: 3, rightRear: 4 },
    source: {
      frontSeatHeat: 'default',
      frontSeatWind: 'default',
      backSeatHeat: 'default',
      backSeatWind: 'default',
      frontDeforest: 'default',
      rearDeforest: 'default',
      mqttTrunk: 'default',
      quickCool: 'default',
      quickWarm: 'default',
      highTemp: 'default',
      steeringHeat: 'default',
      mirrorHeat: 'default',
    },
    ...overrides,
  };
}

test('quickCommandSupported 白名单恒 true，能力项随 caps/trunkSupported 变化', () => {
  const allFalse = caps();
  for (const id of [
    'doorLock', 'acOn', 'flash', 'horn', 'windowClose', 'windowVent',
    'shadeOpen', 'shadeClose', 'sentinelOn', 'tempPark', 'remoteStart',
  ] as const) {
    assert.equal(quickCommandSupported(id, allFalse, false), true, `${id} 白名单项应恒为 true`);
  }
  // tailgateOpen 跟随 trunkSupported 参数，不看 caps.mqttTrunk。
  assert.equal(quickCommandSupported('tailgateOpen', caps({ mqttTrunk: true }), false), false);
  assert.equal(quickCommandSupported('tailgateOpen', allFalse, true), true);
  // 极速三模式 / 除霜跟随 caps 对应项。
  assert.equal(quickCommandSupported('quickCool', caps({ quickCool: true }), false), true);
  assert.equal(quickCommandSupported('quickWarm', caps({ quickWarm: true }), false), true);
  assert.equal(quickCommandSupported('highTempSterilize', caps({ highTemp: true }), false), true);
  assert.equal(quickCommandSupported('defrostFront', caps({ frontDeforest: true }), false), true);
  assert.equal(quickCommandSupported('defrostRear', caps({ rearDeforest: true }), false), true);
  assert.equal(quickCommandSupported('defrostFront', allFalse, false), false);
  assert.equal(quickCommandSupported('defrostRear', allFalse, false), false);
});

test('effectiveQuickCommands 保持顺序并逐项标注支持情况', () => {
  const result = effectiveQuickCommands(
    ['doorLock', 'tailgateOpen', 'defrostFront', 'quickCool'] as never,
    caps({ frontDeforest: true, quickCool: false }),
    true,
  );
  assert.deepEqual(result, [
    { id: 'doorLock', supported: true },
    { id: 'tailgateOpen', supported: true },
    { id: 'defrostFront', supported: true },
    { id: 'quickCool', supported: false },
  ]);
});

test('effectiveWidgetQuickCommands 过滤 App-only/不支持项并补齐到 4 项', () => {
  // remoteStart（App-only）与 tailgateOpen（不支持）被过滤，剩余保持顺序，再补齐。
  const picked = effectiveWidgetQuickCommands(
    ['remoteStart', 'doorLock', 'tailgateOpen', 'acOn'] as never,
    caps({ frontDeforest: true }),
    false,
  );
  assert.equal(picked.length, 4);
  assert.deepEqual(picked, ['doorLock', 'acOn', 'flash', 'horn']);
  assert.ok(!picked.includes('remoteStart'));
  assert.ok(!picked.includes('tailgateOpen'));
});

test('effectiveWidgetQuickCommands 保留用户选中的支持项并补齐', () => {
  const picked = effectiveWidgetQuickCommands(
    ['defrostFront', 'defrostRear', 'quickCool', 'doorLock'] as never,
    caps({ frontDeforest: true, rearDeforest: true, quickCool: true }),
    false,
  );
  assert.deepEqual(picked, ['defrostFront', 'defrostRear', 'quickCool', 'doorLock']);
});

test('effectiveWidgetQuickCommands 在能力受限时仍凑齐 4 个恒支持项', () => {
  // 全部能力为 false、不支持尾门：仍应从白名单项凑齐 4 个。
  const picked = effectiveWidgetQuickCommands([], caps(), false);
  assert.equal(picked.length, 4);
  assert.deepEqual(picked, ['doorLock', 'acOn', 'flash', 'horn']);
});

test('旧存储（无除霜 id）解析结果不变，不因新增项而错位', () => {
  const saved = JSON.stringify(['doorLock', 'acOn', 'tailgateOpen', 'flash']);
  assert.deepEqual(parseQuickCommands(saved), DEFAULTS);
});
