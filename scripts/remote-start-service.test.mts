/**
 * 远程启动服务层（Issue #13 P0b）单测：全 mock，零网络。
 *
 * 覆盖：成功（200/0）、失败码翻译、空授权、去重、登录过期续期重试、超时、
 * 130/131/132 B 帧兼容选取。协议纯函数（`buildRemoteStartToken` /
 * `parseRemoteStartReply` / `isRemoteStartSuccess` / `remoteStartFailureMessage`）
 * 由 P0a 提供，本文件只验证服务层编排是否把它们接对。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  REMOTE_START_CLOUD_ENABLED,
  REMOTE_START_LOGIN_EXPIRED_FEEDBACK,
  REMOTE_START_NO_AUTH_FEEDBACK,
  REMOTE_START_SHOW_LOCK_NOW,
  REMOTE_START_TIMEOUT_FEEDBACK,
  REMOTE_START_VEHICLE_SWITCHED_FEEDBACK,
  __lastSelectedFrameLength,
  __resetConsumedFrames,
  sendRemoteStart,
  type RemoteStartCommand,
  type RemoteStartCommandResult,
  type RemoteStartDeps,
  type RemoteStartStorage,
} from '../apps/mobile/src/core/remote-start-service.ts';
import { remoteStartFailureMessage } from '../packages/protocol/src/remote-start.ts';
import { base64Encode } from '../packages/protocol/src/bytes.ts';
import { syntheticAuthFrame } from './remote-start-vectors.mts';

const VIN = 'LDC61A2A1NG123456';

// ── 合成合法的服务端 XPBKTH 帧 ───────────────────────────────────────────────
//
// 复用 `remote-start-vectors.mts` 的合成帧：magic + authLen 正确、TLV(KI,ED,SN)
// 长度自洽、内容为 seed 派生的固定伪随机字节。seed 不同则帧字节不同，便于去重区分。
const b64 = (len: number, seed: number): string => base64Encode(syntheticAuthFrame(len, seed));

interface SentCommand {
  command: RemoteStartCommand;
  timeoutMs?: number;
}

type TestDeps = Partial<RemoteStartDeps> & Pick<RemoteStartDeps, 'fetchAuthData' | 'sendCommand'>;

function makeDeps(over: TestDeps): RemoteStartDeps {
  return { enabled: true, ...over };
}

/** 常见成功通道：记录下发、返回 200 回执。 */
function okSend(sent: SentCommand[], echo: unknown = { code: 200, msg: '成功' }, result: Partial<RemoteStartCommandResult> = {}) {
  return (command: RemoteStartCommand, timeoutMs?: number): RemoteStartCommandResult => {
    sent.push({ command, timeoutMs });
    return { ok: true, echo, ...result };
  };
}

function resetAll(): void {
  __resetConsumedFrames();
}

// ── 开关契约 ────────────────────────────────────────────────────────────────

test('云端远程启动开关与门锁入口已打开', () => {
  assert.equal(REMOTE_START_CLOUD_ENABLED, true);
  assert.equal(REMOTE_START_SHOW_LOCK_NOW, true);
});

test('disabled 路径保留：enabled=false 立即返回且不触达任何依赖', async () => {
  resetAll();
  let calls = 0;
  const deps = makeDeps({
    enabled: false,
    fetchAuthData: () => {
      calls += 1;
      return [];
    },
    sendCommand: () => {
      calls += 1;
      return { ok: true };
    },
  });
  const r = await sendRemoteStart(deps, { vin: VIN });
  assert.deepEqual(r, { ok: false, reason: 'disabled' });
  assert.equal(calls, 0);
});

// ── 成功 ────────────────────────────────────────────────────────────────────

test('成功：回执 code=200 → { ok:true, code:200 }，下发的是 ct=6 且 token 非空', async () => {
  resetAll();
  const sent: SentCommand[] = [];
  const deps = makeDeps({
    fetchAuthData: () => [b64(131, 1)],
    sendCommand: okSend(sent),
  });
  const r = await sendRemoteStart(deps, { vin: VIN });
  assert.deepEqual(r, { ok: true, code: 200 });
  assert.equal(sent.length, 1);
  assert.equal(sent[0].command.serviceType, 9);
  assert.equal(sent[0].command.msgContent.cmd_type, 6);
  assert.equal(typeof sent[0].command.msgContent.token, 'string');
  assert.ok((sent[0].command.msgContent.token ?? '').length > 0);
});

test('成功：回执 code=0 也判定为成功', async () => {
  resetAll();
  const sent: SentCommand[] = [];
  const deps = makeDeps({
    fetchAuthData: () => [b64(131, 2)],
    sendCommand: okSend(sent, { code: 0 }),
  });
  assert.deepEqual(await sendRemoteStart(deps, { vin: VIN }), { ok: true, code: 0 });
});

// ── 失败码翻译 ──────────────────────────────────────────────────────────────

test('失败码 300 / 10905 / 12010101 各自翻译成对应文案并回传 code', async () => {
  resetAll();
  const codes = [300, 10905, 12010101];
  const messages: string[] = [];
  for (const code of codes) {
    const deps = makeDeps({
      fetchAuthData: () => [b64(131, 100 + code % 50)],
      sendCommand: () => ({ ok: false, echo: { code } }),
    });
    const r = await sendRemoteStart(deps, { vin: VIN });
    assert.equal(r.ok, false, `code=${code} 必须是失败`);
    assert.equal(r.code, code);
    assert.equal(r.message, remoteStartFailureMessage(code));
    assert.ok(r.message && r.message.length > 0, `code=${code} 必须有文案`);
    messages.push(r.message as string);
  }
  assert.equal(new Set(messages).size, codes.length, '各失败码的文案应互不相同');
});

// ── 空授权 / 无合法帧 ───────────────────────────────────────────────────────

test('空 authDataList → 明确错误文案，且不发送指令', async () => {
  resetAll();
  let sends = 0;
  for (const empty of [[], { authDataList: [] }, null, undefined]) {
    const deps = makeDeps({
      fetchAuthData: () => empty,
      sendCommand: () => {
        sends += 1;
        return { ok: true, echo: { code: 200 } };
      },
    });
    const r = await sendRemoteStart(deps, { vin: VIN });
    assert.deepEqual(r, { ok: false, message: REMOTE_START_NO_AUTH_FEEDBACK });
  }
  assert.equal(sends, 0);
});

test('全是非法帧（非 XPBKTH 或长度不符）→ 无可用授权，不发送', async () => {
  resetAll();
  let sends = 0;
  const deps = makeDeps({
    fetchAuthData: () => [base64Encode(new Uint8Array(131).fill(0x7a)), b64(100, 3)],
    sendCommand: () => {
      sends += 1;
      return { ok: true, echo: { code: 200 } };
    },
  });
  assert.deepEqual(await sendRemoteStart(deps, { vin: VIN }), {
    ok: false,
    message: REMOTE_START_NO_AUTH_FEEDBACK,
  });
  assert.equal(sends, 0);
});

test('P1-5：非法 base64 / authLen 不符 → 严格拒绝，不静默接受，不下发', async () => {
  resetAll();
  const badAuthLen = syntheticAuthFrame(131, 7);
  badAuthLen[9] ^= 0xff; // authLen 与真实长度不一致
  const badTlv = syntheticAuthFrame(131, 8);
  badTlv[16] = 0x58;
  badTlv[17] = 0x58; // 把首个 TLV tag 改成 'XX'（KI 丢失）
  const cases = [
    '!!!not-base64!!!',
    base64Encode(badAuthLen),
    base64Encode(badTlv),
  ];
  for (const bad of cases) {
    __resetConsumedFrames();
    let sends = 0;
    const deps = makeDeps({
      fetchAuthData: () => [bad],
      sendCommand: () => {
        sends += 1;
        return { ok: true, echo: { code: 200 } };
      },
    });
    assert.deepEqual(await sendRemoteStart(deps, { vin: VIN }), {
      ok: false,
      message: REMOTE_START_NO_AUTH_FEEDBACK,
    });
    assert.equal(sends, 0);
  }
});

test('去重：同一批只有一个帧时，第二次调用不重用该帧并报无可用授权', async () => {
  resetAll();
  const sent: SentCommand[] = [];
  const deps = makeDeps({
    fetchAuthData: () => [b64(131, 10)],
    sendCommand: okSend(sent),
  });
  const first = await sendRemoteStart(deps, { vin: VIN });
  assert.equal(first.ok, true);
  assert.equal(sent.length, 1);

  const second = await sendRemoteStart(deps, { vin: VIN });
  assert.deepEqual(second, { ok: false, message: REMOTE_START_NO_AUTH_FEEDBACK });
  assert.equal(sent.length, 1, '第二次不得复用已消费帧，也不得再发送');
});

test('去重：同一批有多个帧时，第二次取到另一个帧并成功', async () => {
  resetAll();
  const sent: SentCommand[] = [];
  const deps = makeDeps({
    fetchAuthData: () => [b64(131, 20), b64(131, 21)],
    sendCommand: okSend(sent),
  });
  assert.equal((await sendRemoteStart(deps, { vin: VIN })).ok, true);
  assert.equal((await sendRemoteStart(deps, { vin: VIN })).ok, true);
  assert.equal(sent.length, 2);
  assert.notEqual(
    sent[0].command.msgContent.token,
    sent[1].command.msgContent.token,
    '两次下发的 token 应来自不同帧',
  );
});

// ── 登录过期 → 刷新重试 ─────────────────────────────────────────────────────

test('登录过期：刷新一次后取帧成功并完成下发', async () => {
  resetAll();
  const expired = Object.assign(new Error('登录状态已过期'), { code: 12010101 });
  let fetchCalls = 0;
  let refreshCalls = 0;
  const sent: SentCommand[] = [];
  const deps = makeDeps({
    fetchAuthData: () => {
      fetchCalls += 1;
      if (fetchCalls === 1) throw expired;
      return [b64(131, 30)];
    },
    refreshSession: async () => {
      refreshCalls += 1;
    },
    sendCommand: okSend(sent),
  });
  const r = await sendRemoteStart(deps, { vin: VIN });
  assert.deepEqual(r, { ok: true, code: 200 });
  assert.equal(refreshCalls, 1);
  assert.equal(fetchCalls, 2);
  assert.equal(sent.length, 1);
});

test('登录过期：刷新后仍失效 → 翻译为重新登录文案', async () => {
  resetAll();
  for (const code of [12010101, 12010104, 12010206, 12010203]) {
    __resetConsumedFrames();
    const expired = Object.assign(new Error('登录状态已过期'), { code });
    let fetchCalls = 0;
    let refreshCalls = 0;
    const deps = makeDeps({
      fetchAuthData: () => {
        fetchCalls += 1;
        throw expired;
      },
      refreshSession: async () => {
        refreshCalls += 1;
      },
      sendCommand: () => ({ ok: true, echo: { code: 200 } }),
    });
    const r = await sendRemoteStart(deps, { vin: VIN });
    assert.deepEqual(r, { ok: false, code, message: REMOTE_START_LOGIN_EXPIRED_FEEDBACK });
    assert.equal(refreshCalls, 1, `code=${code} 只应刷新一次`);
    assert.equal(fetchCalls, 2, `code=${code} 取帧重试一次`);
  }
});

test('登录过期：刷新本身失败 → 重新登录文案，不再取帧', async () => {
  resetAll();
  const expired = Object.assign(new Error('登录状态已过期'), { code: 12010206 });
  let fetchCalls = 0;
  const deps = makeDeps({
    fetchAuthData: () => {
      fetchCalls += 1;
      throw expired;
    },
    refreshSession: async () => {
      throw new Error('refresh failed');
    },
    sendCommand: () => ({ ok: true, echo: { code: 200 } }),
  });
  const r = await sendRemoteStart(deps, { vin: VIN });
  assert.deepEqual(r, {
    ok: false,
    code: 12010206,
    message: REMOTE_START_LOGIN_EXPIRED_FEEDBACK,
  });
  assert.equal(fetchCalls, 1, '刷新失败后不再重试取帧');
});

// ── 超时 / 无回执 ───────────────────────────────────────────────────────────

test('超时：无回执且无 error → 超时文案，code 为 undefined', async () => {
  resetAll();
  const deps = makeDeps({
    fetchAuthData: () => [b64(131, 40)],
    sendCommand: () => ({ ok: false, msgId: '' }),
  });
  const r = await sendRemoteStart(deps, { vin: VIN });
  assert.deepEqual(r, { ok: false, message: REMOTE_START_TIMEOUT_FEEDBACK });
  assert.equal(r.code, undefined);
});

test('P2-2：echo 缺失且 error 有值时透传 error 文案（不误报超时）', async () => {
  resetAll();
  const deps = makeDeps({
    fetchAuthData: () => [b64(131, 42)],
    sendCommand: () => ({ ok: false, msgId: '', error: '连接未就绪' }),
  });
  assert.deepEqual(await sendRemoteStart(deps, { vin: VIN }), {
    ok: false,
    message: '连接未就绪',
  });
});

test('超时：发送通道抛错也按超时文案处理', async () => {
  resetAll();
  const deps = makeDeps({
    fetchAuthData: () => [b64(131, 41)],
    sendCommand: () => {
      throw new Error('socket closed');
    },
  });
  assert.deepEqual(await sendRemoteStart(deps, { vin: VIN }), {
    ok: false,
    message: REMOTE_START_TIMEOUT_FEEDBACK,
  });
});

// ── 130/131/132 B 兼容选取 ──────────────────────────────────────────────────

test('帧选取：仅有 130 B / 132 B 时兼容并记录实际长度', async () => {
  resetAll();
  for (const len of [130, 132]) {
    __resetConsumedFrames();
    const sent: SentCommand[] = [];
    const deps = makeDeps({
      fetchAuthData: () => [b64(len, len)],
      sendCommand: okSend(sent),
    });
    assert.equal((await sendRemoteStart(deps, { vin: VIN })).ok, true, `${len}B 帧应可用`);
    assert.equal(__lastSelectedFrameLength(), len);
    assert.equal(sent.length, 1);
  }
});

test('帧选取：同时存在 130 B 与 131 B 时优先 131 B', async () => {
  resetAll();
  const sent: SentCommand[] = [];
  const deps = makeDeps({
    // 130 B 排在前面，但 131 B 应被优先选中。
    fetchAuthData: () => [b64(130, 50), b64(131, 51)],
    sendCommand: okSend(sent),
  });
  assert.equal((await sendRemoteStart(deps, { vin: VIN })).ok, true);
  assert.equal(__lastSelectedFrameLength(), 131);
});

test('帧选取：无 131 B 时 130→132 依次兜底（去重后取下一个合法帧）', async () => {
  resetAll();
  const sent: SentCommand[] = [];
  const deps = makeDeps({
    fetchAuthData: () => [b64(130, 60), b64(132, 61)],
    sendCommand: okSend(sent),
  });
  assert.equal((await sendRemoteStart(deps, { vin: VIN })).ok, true);
  assert.equal(__lastSelectedFrameLength(), 130);
  assert.equal((await sendRemoteStart(deps, { vin: VIN })).ok, true);
  assert.equal(__lastSelectedFrameLength(), 132);
});

// ── P1-6 切车校验 ─────────────────────────────────────────────────────────

test('P1-6：下发前 carLink 当前 VIN 与取帧 VIN 不一致 → 失败且不下发', async () => {
  resetAll();
  let sends = 0;
  const deps = makeDeps({
    fetchAuthData: () => [b64(131, 90)],
    currentVin: () => 'VIN_OTHER',
    sendCommand: () => {
      sends += 1;
      return { ok: true, echo: { code: 200 } };
    },
  });
  assert.deepEqual(await sendRemoteStart(deps, { vin: VIN }), {
    ok: false,
    message: REMOTE_START_VEHICLE_SWITCHED_FEEDBACK,
  });
  assert.equal(sends, 0, '切车后不得下发指令');
});

test('P1-6：当前 VIN 与取帧 VIN 一致 → 正常下发', async () => {
  resetAll();
  const sent: SentCommand[] = [];
  const deps = makeDeps({
    fetchAuthData: () => [b64(131, 91)],
    currentVin: () => VIN,
    sendCommand: okSend(sent),
  });
  assert.deepEqual(await sendRemoteStart(deps, { vin: VIN }), { ok: true, code: 200 });
  assert.equal(sent.length, 1);
});

// ── P2-5 发送失败后帧不可复用 ──────────────────────────────────────────────

test('P2-5：发送失败后已选帧被消费，下次不再取到同帧', async () => {
  resetAll();
  let sends = 0;
  const deps = makeDeps({
    fetchAuthData: () => [b64(131, 92)],
    sendCommand: () => {
      sends += 1;
      throw new Error('publish failed');
    },
  });
  const first = await sendRemoteStart(deps, { vin: VIN });
  assert.deepEqual(first, { ok: false, message: REMOTE_START_TIMEOUT_FEEDBACK });
  const second = await sendRemoteStart(deps, { vin: VIN });
  assert.deepEqual(second, { ok: false, message: REMOTE_START_NO_AUTH_FEEDBACK });
  assert.equal(sends, 1, '第二次因无未消费帧而不下发');
});

// ── 去重持久化（按 vin） ───────────────────────────────────────────────────

test('去重持久化：重启（清内存）后仍从注入存储恢复同一 vin 的已消费指纹', async () => {
  resetAll();
  const store = new Map<string, string>();
  const storage: RemoteStartStorage = {
    get: async (key) => store.get(key) ?? null,
    set: async (key, value) => {
      store.set(key, value);
    },
    remove: async (key) => {
      store.delete(key);
    },
  };
  const sent: SentCommand[] = [];
  const deps = makeDeps({
    fetchAuthData: () => [b64(131, 93)],
    sendCommand: okSend(sent),
    storage,
  });
  assert.equal((await sendRemoteStart(deps, { vin: VIN })).ok, true);
  assert.equal(sent.length, 1);
  // 有持久化写入，且按 vin 分桶。
  assert.ok([...store.keys()].some((k) => k.includes(VIN)), '应按 vin 写入存储键');

  // 模拟进程重启：清内存，保留 storage。
  __resetConsumedFrames();
  const r = await sendRemoteStart(deps, { vin: VIN });
  assert.deepEqual(r, { ok: false, message: REMOTE_START_NO_AUTH_FEEDBACK });
  assert.equal(sent.length, 1, '重启后仍应识别已消费帧，不再下发');
});
