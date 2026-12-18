import { test } from 'node:test';
import assert from 'node:assert/strict';
import { crc32 } from 'node:zlib';
import {
  buildRemoteStartContent,
  buildRemoteStartToken,
  crc32Variant,
  isRemoteStartSuccess,
  parseRemoteStartReply,
  remoteStartFailureMessage,
  remoteStartFrame,
  remoteStartPrefix,
} from '../packages/protocol/src/remote-start.ts';
import { base64Encode, toHex, utf8 } from '../packages/protocol/src/bytes.ts';
import {
  OFFICIAL_SAMPLE_FRAME_CRC,
  expectedRemoteStartToken,
  syntheticAuthFrame,
} from './remote-start-vectors.mts';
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
  REMOTE_START_NO_AUTH_FEEDBACK,
  REMOTE_START_SHOW_LOCK_NOW,
  __resetConsumedFrames,
  createRemoteStartService,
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
  assert.equal(reply.driverDoorLockSt, 0);
  assert.equal(reply.tempLockSt, 1);
  assert.equal(reply.trunkAjarSt, 0);
});

test('parseRemoteStartReply also accepts direct msg_content and nested instant.door', () => {
  const direct = parseRemoteStartReply({ code: 200, msg: '成功', driver_door_lock_st: 1 });
  assert.equal(direct.code, 200);
  assert.equal(direct.driverDoorLockSt, 1);

  const nested = parseRemoteStartReply({
    code: 200,
    msg: '成功',
    instant: { door: { driver_door_lock_st: 0, temp_lock_st: 1 } },
  });
  assert.equal(nested.driverDoorLockSt, 0);
  assert.equal(nested.tempLockSt, 1);
});

test('parseRemoteStartReply returns undefined fields safely when missing or malformed', () => {
  for (const frame of [{}, null, undefined, 'not json', 42, []]) {
    const reply = parseRemoteStartReply(frame);
    assert.equal(reply.code, undefined);
    assert.equal(reply.msg, undefined);
    assert.equal(reply.driverDoorLockSt, undefined);
    assert.equal(reply.tempLockSt, undefined);
  }
});

test('default switch constants and feedback copy are pinned', () => {
  // Spec 改：登录链路已打通，云端远程启动正式启用（P0b 服务）。
  assert.equal(REMOTE_START_CLOUD_ENABLED, true);
  assert.equal(REMOTE_START_SHOW_LOCK_NOW, true);
  assert.equal(REMOTE_START_DISABLED_FEEDBACK, '云端远程启动协议待实车联调，暂未下发指令');
  assert.equal(REMOTE_START_ENDED_FEEDBACK, '远程启动已结束');
  assert.equal(REMOTE_START_EXPIRED_FEEDBACK, '2 分钟启动窗口已结束，如需请重新操作');
});

test('sendRemoteStart 无可用授权帧时返回明确失败且不下发指令', async () => {
  __resetConsumedFrames();
  let sent = 0;
  const service = createRemoteStartService({
    enabled: true,
    fetchAuthData: () => [],
    sendCommand: () => {
      sent += 1;
      return { ok: true };
    },
  });
  assert.deepEqual(await service.sendRemoteStart({ vin: 'LDC61A2A1NG123456' }), {
    ok: false,
    message: REMOTE_START_NO_AUTH_FEEDBACK,
  });
  assert.equal(sent, 0);
});

test('sendRemoteStart 用 131B 合成授权帧构 token 下发 ct=6 并解析 code=200 成功', async () => {
  __resetConsumedFrames();
  const authData = syntheticAuthFrame(131, 0x11);
  const sentCommands: Array<{ msgContent: { cmd_type: number; token?: string } }> = [];
  const service = createRemoteStartService({
    enabled: true,
    fetchAuthData: () => [base64Encode(authData)],
    sendCommand: (command) => {
      sentCommands.push(command);
      return { ok: true, echo: { code: 200, msg: '成功' } };
    },
  });
  assert.deepEqual(await service.sendRemoteStart({ vin: 'VIN1' }), { ok: true, code: 200 });
  assert.equal(sentCommands.length, 1);
  assert.equal(sentCommands[0].msgContent.cmd_type, 6);
  assert.equal(sentCommands[0].msgContent.token, expectedRemoteStartToken(authData));
});

// ─────────────────────────────────────────────────────────────────────────────
// P0a：远程启动 token 构帧 + 回执解析
// ─────────────────────────────────────────────────────────────────────────────

test('P1-4: 合成向量经独立 zlib 计算的 token 与 buildRemoteStartToken 一致（130/131/132）', () => {
  for (const len of [130, 131, 132]) {
    const authData = syntheticAuthFrame(len, len);
    assert.equal(authData.length, len);
    // 合成帧自身形状自洽：magic + authLen。
    assert.equal(toHex(authData.subarray(0, 6)), '5850424b5448');
    assert.equal((authData[8] << 8) | authData[9], len);

    const frame = remoteStartFrame(authData);
    const independentCrc = (crc32(frame, 0xffffffff) ^ 0xffffffff) >>> 0;
    assert.equal(crc32Variant(frame), independentCrc, `${len}B: variant CRC 应等于独立 zlib 计算`);

    const expected = expectedRemoteStartToken(authData);
    assert.equal(buildRemoteStartToken(authData), expected, `${len}B: token 应逐字节等于独立计算`);
    assert.match(expected, new RegExp(`^[0-9a-f]{${expected.length}}$`));
  }
});

test('P1-4: crc32Variant 已知答案向量（KAT）', () => {
  // zlib.crc32("123456789") = 0xcbf43926；本协议变体再 ^0xFFFFFFFF = 0x2dfd2d88。
  assert.equal(crc32Variant(utf8('123456789')), 0x2dfd2d88);
  assert.equal(crc32Variant(new Uint8Array(0)), 0);
  // std zlib 值另作锚点，证明差异只来自最终异或语义。
  assert.equal(crc32(utf8('123456789')), 0xcbf43926);
});

test('P1-4: 官方样本 frame(132B) 的 variant CRC 常量保留（不含密钥字节）', () => {
  // 来源：历史真实官方 132B frame 的 variant CRC（prefix[2:6] 大端）。仅保留数字。
  assert.equal(OFFICIAL_SAMPLE_FRAME_CRC, 0x65322255);
});

test('P0a: buildRemoteStartToken 复现 278 字符 token（合成向量 + 独立 oracle）', () => {
  const authData = syntheticAuthFrame(131, 0x5a);
  const frame = remoteStartFrame(authData);
  assert.equal(frame.length, 132, 'frame = authData ‖ [0x01] 应为 132 B');
  assert.equal(frame[frame.length - 1], 0x01, '末尾追加 cmd=0x01');
  assert.equal((frame[8] << 8) | frame[9], 131, '内层 authLen[8:10] 保持 131');

  const crc = crc32Variant(frame);
  const independentCrc = (crc32(frame, 0xffffffff) ^ 0xffffffff) >>> 0;
  assert.equal(crc, independentCrc);

  const prefix = remoteStartPrefix(frame);
  assert.deepEqual(Array.from(prefix.subarray(0, 7)), [
    0x00,
    frame.length & 0xff,
    (crc >>> 24) & 0xff,
    (crc >>> 16) & 0xff,
    (crc >>> 8) & 0xff,
    crc & 0xff,
    0x00,
  ]);

  const token = buildRemoteStartToken(authData);
  assert.equal(token.length, 278);
  assert.equal(token, expectedRemoteStartToken(authData));
});

test('P1-3/P2-5: 130B→276 hex；131B→278；132B→frame 133 / hex 280', () => {
  const t130 = buildRemoteStartToken(syntheticAuthFrame(130, 0x11));
  assert.equal(t130.length, 276, '130B authData → frame 131 → hex 276');
  assert.match(t130, /^[0-9a-f]{276}$/);
  assert.equal(t130.slice(2, 4), '83', '前缀长度字节 = frame 131 = 0x83');

  const t131 = buildRemoteStartToken(syntheticAuthFrame(131, 0x11));
  assert.equal(t131.length, 278);
  assert.match(t131, /^[0-9a-f]{278}$/);
  // 前缀 7 B（14 hex）：[00][len=0x84][crc 4B][00]。
  assert.equal(t131.slice(0, 2), '00');
  assert.equal(t131.slice(2, 4), '84');
  assert.equal(t131.slice(12, 14), '00');

  const auth132 = syntheticAuthFrame(132, 0x22);
  const frame132 = remoteStartFrame(auth132);
  assert.equal(frame132.length, 133);
  const t132 = buildRemoteStartToken(auth132);
  assert.equal(t132.length, 280, '132B authData → frame 133 → hex 280');
  assert.match(t132, /^[0-9a-f]{280}$/);
  assert.equal(t132.slice(2, 4), '85', '前缀长度字节 = frame 133 = 0x85');
});

test('P0a: buildRemoteStartToken 输入校验清晰报错', () => {
  assert.throws(
    () => buildRemoteStartToken(null as unknown as Uint8Array),
    /Uint8Array/,
  );
  assert.throws(() => buildRemoteStartToken(new Uint8Array(0)), /too short/);
  assert.throws(
    () => buildRemoteStartToken(new Uint8Array([0x58, 0x50, 0x42])),
    /too short/,
  );
  const wrongMagic = syntheticAuthFrame(131, 0x33);
  wrongMagic[0] = 0x00;
  assert.throws(() => buildRemoteStartToken(wrongMagic), /magic "XPBKTH"/);
});

test('P1-3: 长度边界 254 合法、255 拒绝', () => {
  const okFrame = syntheticAuthFrame(254, 0x44);
  const token = buildRemoteStartToken(okFrame);
  // frame = 255 → prefix 7 + 255 = 262 B → 524 hex。
  assert.equal(token.length, 524);
  assert.equal(token.slice(2, 4), 'ff', '254B authData → frame 255 = 0xff，单字节不溢出');

  assert.throws(() => buildRemoteStartToken(syntheticAuthFrame(255, 0x45)), /too long/);
});

test('P0a: 内部纯函数各自给出正确形状与 CRC', () => {
  const authData = syntheticAuthFrame(131, 0x55);
  const frame = remoteStartFrame(authData);
  assert.equal(frame.length, 132);
  assert.deepEqual(Array.from(frame.subarray(0, 131)), Array.from(authData));
  assert.equal(frame[131], 0x01);

  const prefix = remoteStartPrefix(frame);
  assert.equal(prefix.length, 7);
  assert.equal(prefix[0], 0x00);
  assert.equal(prefix[1], 0x84);
  assert.equal(prefix[6], 0x00);

  const independentCrc = (crc32(frame, 0xffffffff) ^ 0xffffffff) >>> 0;
  assert.equal(crc32Variant(frame), independentCrc);
});

test('P0a: parseRemoteStartReply 兼容 code 200 与 0，并容错 msg/desc/error_message', () => {
  const ok200 = parseRemoteStartReply({ msg_content: { code: 200, msg: '成功', temp_lock_st: 1, driver_door_lock_st: 0 } });
  assert.equal(ok200.code, 200);
  assert.equal(ok200.msg, '成功');
  assert.equal(ok200.tempLockSt, 1);
  assert.equal(ok200.driverDoorLockSt, 0);

  const ok0 = parseRemoteStartReply({ code: 0 });
  assert.equal(ok0.code, 0);
  assert.equal(ok0.msg, undefined);
  assert.equal(ok0.driverDoorLockSt, undefined);

  assert.equal(parseRemoteStartReply({ code: 300, desc: '操作失败' }).msg, '操作失败');
  assert.equal(parseRemoteStartReply({ code: 300, error_message: 'boom' }).msg, 'boom');
  // 缺失字段不抛错，返回 undefined
  const empty = parseRemoteStartReply(undefined);
  assert.equal(empty.code, undefined);
  assert.equal(empty.msg, undefined);
});

test('P0a: isRemoteStartSuccess 兼容 200/0，其余为 false', () => {
  assert.equal(isRemoteStartSuccess(200), true);
  assert.equal(isRemoteStartSuccess(0), true);
  assert.equal(isRemoteStartSuccess(300), false);
  assert.equal(isRemoteStartSuccess(12010101), false);
  assert.equal(isRemoteStartSuccess(undefined), false);
});

test('P0a/P2-1/P2-5: remoteStartFailureMessage 码表 + 未知名回退 msg + 仅 undefined 才超时', () => {
  assert.equal(remoteStartFailureMessage(300), '操作失败，请重试');
  assert.equal(remoteStartFailureMessage(10905), '车辆已下电，当前不可用');
  assert.equal(remoteStartFailureMessage(10907), '请关闭车门与前后盖再重试');
  assert.equal(remoteStartFailureMessage(10912), '请关闭车门与前后盖再重试');
  assert.equal(remoteStartFailureMessage(10906), '主驾有人，锁车不可用');
  assert.equal(remoteStartFailureMessage(10908), '当前锁车不可用');
  assert.equal(remoteStartFailureMessage(10910), '请驻车后重试');
  assert.equal(remoteStartFailureMessage(12010101), '登录状态已过期，请重新登录');
  assert.equal(remoteStartFailureMessage(12010104), '登录状态已过期，请重新登录');
  assert.equal(remoteStartFailureMessage(12010206), '登录状态已过期，请重新登录');
  assert.equal(remoteStartFailureMessage(12010203), '登录状态已过期，请重新登录');
  // P2-5：未知码带服务端 msg 时回退到服务端文案。
  assert.equal(remoteStartFailureMessage(999999, '服务端自定义原因'), '服务端自定义原因');
  assert.equal(remoteStartFailureMessage(999999), '远程启动失败（999999）');
  // P2-1：只有 code === undefined 才是超时；code 0 不再当超时。
  assert.equal(remoteStartFailureMessage(undefined), '远程启动请求超时，请稍后重试');
  assert.equal(remoteStartFailureMessage(undefined, 'x'), '远程启动请求超时，请稍后重试');
  assert.notEqual(remoteStartFailureMessage(0), '远程启动请求超时，请稍后重试');
  assert.equal(remoteStartFailureMessage(0), '远程启动失败（0）');
});
