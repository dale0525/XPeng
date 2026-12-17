import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  APP_ONLY_COMMAND_IDS,
  CUSTOM_COMMAND_IDS,
  DEFAULT_CUSTOM_COMMAND_IDS,
  canSaveQuickCommands,
  isAppOnlyCommand,
  normalizeQuickCommands,
  parseQuickCommands,
} from '../apps/mobile/src/core/quick-commands.ts';

const DEFAULTS = ['doorLock', 'acOn', 'tailgateOpen', 'flash'];

test('falls back to the four designed shortcuts when nothing is stored', () => {
  assert.deepEqual(parseQuickCommands(null), DEFAULTS);
  assert.deepEqual(parseQuickCommands('not json'), DEFAULTS);
  assert.deepEqual(parseQuickCommands('{}'), DEFAULTS);
  assert.deepEqual([...DEFAULT_CUSTOM_COMMAND_IDS], DEFAULTS);
});

test('exposes all fifteen quick commands with remoteStart appended last', () => {
  assert.equal(CUSTOM_COMMAND_IDS.length, 15);
  assert.equal(CUSTOM_COMMAND_IDS[14], 'remoteStart');
  assert.deepEqual(CUSTOM_COMMAND_IDS.slice(0, 14), [
    'doorLock', 'acOn', 'flash', 'horn', 'windowClose', 'windowVent',
    'shadeOpen', 'shadeClose', 'quickCool', 'quickWarm', 'highTempSterilize',
    'sentinelOn', 'tailgateOpen', 'tempPark',
  ]);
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
