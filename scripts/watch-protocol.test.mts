import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  WATCH_MAX_MESSAGE_CHARS,
  buildWatchState,
  encodeWatchOutgoing,
  parseWatchMessage,
} from '../apps/mobile/src/core/watch-protocol.ts';
import type { VehicleStatus } from '../packages/protocol/src/vehicles.ts';

const NOW = 1_700_000_000_000;

function status(overrides: {
  battery_soc?: unknown;
  range?: unknown;
  chargeMin?: unknown;
  lock?: unknown;
  ac?: unknown;
  door?: Record<string, unknown>;
} = {}): VehicleStatus {
  return {
    instant: {
      charge: {
        battery_soc: overrides.battery_soc ?? 78,
        time_to_complete_charge_min: overrides.chargeMin ?? 0,
      },
      odometer: { avalible_driving_distance: overrides.range ?? 412 },
      door: {
        driver_door_lock_st: overrides.lock ?? 1,
        driver_door_ajar_st: 0,
        passenger_door_ajar_st: 0,
        rear_left_door_ajar_st: 0,
        rear_right_door_ajar_st: 0,
        trunk_ajar_st: 0,
        ...(overrides.door ?? {}),
      },
      hvac: { hvac_on: overrides.ac ?? 0 },
    },
  } as unknown as VehicleStatus;
}

test('valid get and command messages round-trip through the parser', () => {
  assert.deepEqual(parseWatchMessage('{"v":1,"id":3,"op":"get"}'), {
    ok: true,
    message: { id: 3, op: 'get' },
  });
  for (const cmd of ['lock', 'unlock', 'acOn', 'acOff', 'flash', 'windowVent']) {
    assert.deepEqual(parseWatchMessage(JSON.stringify({ v: 1, id: 4, op: 'cmd', cmd })), {
      ok: true,
      message: { id: 4, op: 'cmd', cmd },
    });
  }
});

test('a JSON string wrapped one extra level is still accepted', () => {
  const inner = '{"v":1,"id":5,"op":"get"}';
  assert.deepEqual(parseWatchMessage(JSON.stringify(inner)), {
    ok: true,
    message: { id: 5, op: 'get' },
  });
});

test('unknown commands are refused instead of being forwarded to car control', () => {
  for (const cmd of ['doorLock', 'door.unlock', 'hvac.on']) {
    const result = parseWatchMessage(JSON.stringify({ v: 1, id: 7, op: 'cmd', cmd }));
    assert.equal(result.ok, false);
    if (!result.ok) {
      assert.equal(result.id, 7);
      assert.equal(result.error, '指令不支持');
    }
  }
});

test('malformed, oversized, wrong-version and unknown-op messages are refused', () => {
  for (const raw of [
    'not json',
    '[]',
    '{"v":2,"id":1,"op":"get"}',
    '{"v":1,"id":1,"op":"explode"}',
    'x'.repeat(WATCH_MAX_MESSAGE_CHARS + 1),
  ]) {
    const result = parseWatchMessage(raw);
    assert.equal(result.ok, false, raw.slice(0, 80));
  }
});

test('an invalid request id cannot be used to correlate a reply', () => {
  for (const id of [0, -1, 1.5, '3', null, undefined]) {
    const result = parseWatchMessage(JSON.stringify({ v: 1, id, op: 'get' }));
    assert.equal(result.ok, false, `id=${String(id)}`);
    if (!result.ok) assert.equal(result.id, null);
  }
});

test('non-string input is refused without throwing', () => {
  for (const raw of [null, 42, { v: 1, id: 1, op: 'get' }]) {
    const result = parseWatchMessage(raw);
    assert.equal(result.ok, false);
  }
});

test('state mapping preserves unknowns and charging details', () => {
  const state = buildWatchState(status({ chargeMin: 125, lock: 1, ac: 1 }), {
    linkState: 'online',
    bleConnected: true,
    now: NOW,
  });
  assert.deepEqual(state, {
    soc: 78,
    rangeKm: 412,
    chargeRemainMin: 125,
    charging: true,
    lock: 1,
    doorsClosed: 1,
    ac: 1,
    online: true,
    bleConnected: true,
    updatedAt: NOW,
  });
});

test('a door that is not fully closed is not reported as closed', () => {
  const state = buildWatchState(status({ door: { trunk_ajar_st: 1 } }), {
    linkState: 'offline',
    bleConnected: false,
    now: NOW,
  });
  assert.equal(state.doorsClosed, 0);
  assert.equal(state.online, false);
});

test('non-0/1 values and missing fields become unknown, never zero', () => {
  const state = buildWatchState(
    status({ lock: 2, ac: -1, door: { driver_door_ajar_st: undefined } }),
    { linkState: 'online', bleConnected: false, now: NOW },
  );
  assert.equal(state.lock, -1);
  assert.equal(state.ac, -1);
  assert.equal(state.doorsClosed, -1);
});

test('a missing car status yields a complete unknown state with updatedAt=0', () => {
  const state = buildWatchState(null, { linkState: 'idle', bleConnected: false, now: NOW });
  assert.deepEqual(state, {
    soc: null,
    rangeKm: null,
    chargeRemainMin: null,
    charging: false,
    lock: -1,
    doorsClosed: -1,
    ac: -1,
    online: false,
    bleConnected: false,
    updatedAt: 0,
  });
});

test('outgoing messages serialize to compact JSON with the version', () => {
  const state = buildWatchState(status(), { linkState: 'online', bleConnected: true, now: NOW });
  const raw = encodeWatchOutgoing({ v: 1, op: 'state', id: 9, state });
  const parsed = JSON.parse(raw);
  assert.equal(parsed.v, 1);
  assert.equal(parsed.id, 9);
  assert.equal(parsed.op, 'state');
  assert.equal(parsed.state.soc, 78);
});
