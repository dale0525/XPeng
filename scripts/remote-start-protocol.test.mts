import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  buildRemoteStartContent,
  parseRemoteStartReply,
} from '../packages/protocol/src/remote-start.ts';
import {
  REMOTE_START_COMMAND,
  buildRemoteStartCommand,
  remoteStartCommand,
} from '../packages/protocol/src/commands.ts';
import {
  REMOTE_START_CLOUD_ENABLED,
  REMOTE_START_DISABLED_FEEDBACK,
  REMOTE_START_ENDED_FEEDBACK,
  REMOTE_START_EXPIRED_FEEDBACK,
  REMOTE_START_SHOW_LOCK_NOW,
  createRemoteStartService,
  sendRemoteStart,
} from '../apps/mobile/src/core/remote-start-service.ts';

test('buildRemoteStartContent returns the ct=6 shape and rejects empty tokens', () => {
  assert.deepEqual(buildRemoteStartContent('dynamic-token'), {
    cmd_type: 6,
    token: 'dynamic-token',
  });
  for (const bad of ['', '   ', '\n\t']) {
    assert.throws(() => buildRemoteStartContent(bad), /token/);
  }
});

test('remote start command definition stays out of the static pool', () => {
  assert.equal(REMOTE_START_COMMAND.serviceType, 9);
  assert.equal(REMOTE_START_COMMAND.cmdType, 6);
  assert.deepEqual(REMOTE_START_COMMAND.msgContent, { cmd_type: 6 });
  assert.deepEqual(remoteStartCommand('tok').msgContent, { cmd_type: 6, token: 'tok' });
  assert.deepEqual(buildRemoteStartCommand('tok').msgContent, { cmd_type: 6, token: 'tok' });
});

test('parseRemoteStartReply reads code, msg and door fields from an st=9 reply', () => {
  const reply = parseRemoteStartReply({
    service_type: 9,
    msg_content: {
      code: 200,
      msg: '成功',
      driver_door_lock_st: 0,
      temp_lock_st: 1,
      trunk_ajar_st: 0,
    },
  });
  assert.equal(reply.code, 200);
  assert.equal(reply.msg, '成功');
  assert.equal(reply.driver_door_lock_st, 0);
  assert.equal(reply.temp_lock_st, 1);
  assert.equal(reply.trunk_ajar_st, 0);
});

test('parseRemoteStartReply also accepts direct msg_content and nested instant.door', () => {
  const direct = parseRemoteStartReply({ code: 200, msg: '成功', driver_door_lock_st: 1 });
  assert.equal(direct.code, 200);
  assert.equal(direct.driver_door_lock_st, 1);

  const nested = parseRemoteStartReply({
    code: 200,
    msg: '成功',
    instant: { door: { driver_door_lock_st: 0, temp_lock_st: 1 } },
  });
  assert.equal(nested.driver_door_lock_st, 0);
  assert.equal(nested.temp_lock_st, 1);
});

test('parseRemoteStartReply returns undefined fields safely when missing or malformed', () => {
  for (const frame of [{}, null, undefined, 'not json', 42, []]) {
    const reply = parseRemoteStartReply(frame);
    assert.equal(reply.code, undefined);
    assert.equal(reply.msg, undefined);
    assert.equal(reply.driver_door_lock_st, undefined);
    assert.equal(reply.temp_lock_st, undefined);
  }
});

test('default switch constants and feedback copy are pinned', () => {
  assert.equal(REMOTE_START_CLOUD_ENABLED, false);
  assert.equal(REMOTE_START_SHOW_LOCK_NOW, false);
  assert.equal(REMOTE_START_DISABLED_FEEDBACK, '云端远程启动协议待实车联调，暂未下发指令');
  assert.equal(REMOTE_START_ENDED_FEEDBACK, '远程启动已结束');
  assert.equal(REMOTE_START_EXPIRED_FEEDBACK, '2 分钟启动窗口已结束，如需请重新操作');
});

test('default sendRemoteStart returns disabled with zero dependency calls', async () => {
  let calls = 0;
  const spy = () => {
    calls += 1;
    throw new Error('must not be called while disabled');
  };
  const service = createRemoteStartService({
    getToken: spy as never,
    fetchToken: spy as never,
    send: spy as never,
    transport: spy as never,
    sendCommand: spy as never,
  });
  assert.deepEqual(await service.sendRemoteStart({ vin: 'LDC61A2A1NG123456', token: 'tok' }), {
    ok: false,
    reason: 'disabled',
  });
  assert.deepEqual(await sendRemoteStart({ vin: 'LDC61A2A1NG123456' }), {
    ok: false,
    reason: 'disabled',
  });
  assert.equal(calls, 0);
});

test('enabled skeleton resolves token then calls the injected transport', async () => {
  const sent: Array<{ vin: string; content: { cmd_type: 6; token: string } }> = [];
  const service = createRemoteStartService({
    enabled: true,
    getToken: async () => 'server-token',
    send: async (command) => {
      sent.push(command);
      return { ok: true };
    },
  });
  assert.deepEqual(await service.sendRemoteStart({ vin: 'VIN1' }), { ok: true });
  assert.deepEqual(sent, [{ vin: 'VIN1', content: { cmd_type: 6, token: 'server-token' } }]);

  const missing = createRemoteStartService({ enabled: true, getToken: async () => '  ' });
  assert.deepEqual(await missing.sendRemoteStart({ vin: 'VIN1' }), {
    ok: false,
    reason: 'missing-token',
  });
});
