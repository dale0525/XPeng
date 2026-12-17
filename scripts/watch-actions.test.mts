import { test } from 'node:test';
import assert from 'node:assert/strict';
import { WATCH_ACTIONS } from '../apps/mobile/src/core/watch-actions.ts';
import { WATCH_COMMANDS } from '../apps/mobile/src/core/watch-protocol.ts';

test('every allowed watch command has exactly one phone-side action', () => {
  assert.deepEqual(
    Object.keys(WATCH_ACTIONS).sort(),
    [...WATCH_COMMANDS].sort(),
  );
});

test('lock and unlock keep explicit directions instead of toggling', () => {
  assert.equal(WATCH_ACTIONS.lock.id, 'doorLock');
  assert.equal(WATCH_ACTIONS.lock.options?.doorDirection, 'lock');
  assert.equal(WATCH_ACTIONS.unlock.id, 'doorLock');
  assert.equal(WATCH_ACTIONS.unlock.options?.doorDirection, 'unlock');
});

test('air-conditioning targets are explicit too', () => {
  assert.equal(WATCH_ACTIONS.acOn.id, 'acOn');
  assert.equal(WATCH_ACTIONS.acOn.options?.acDirection, 'on');
  assert.equal(WATCH_ACTIONS.acOff.id, 'acOn');
  assert.equal(WATCH_ACTIONS.acOff.options?.acDirection, 'off');
});

test('one-shot actions carry no direction override', () => {
  for (const cmd of ['flash', 'windowVent'] as const) {
    const action = WATCH_ACTIONS[cmd];
    assert.equal(action.id, cmd);
    assert.equal(action.options, undefined);
  }
});
