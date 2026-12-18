import { test } from 'node:test';
import assert from 'node:assert/strict';
import { BleSession, type BleStage, type BleTransport } from '../packages/protocol/src/ble-session.ts';
import { fromHex, toHex } from '../packages/protocol/src/bytes.ts';
import { BleV2MaterialService } from '../packages/protocol/src/ble-v2-material.ts';

class FakeTransport implements BleTransport {
  writes: string[] = [];
  data = new Set<(data: Uint8Array) => void>();
  lost = new Set<(reason: string) => void>();
  closed = 0;
  failAuth = false;
  reply = true;
  mixed = false;
  ack = '007002000000c8000000';
  /** 第 N 次 write 只记录、不回包（用于把某次 exchange 挂住）。 */
  holdAt = 0;
  connect = async (_mac: string) => {};
  disconnect = async () => { this.closed++; };
  onData(cb: (data: Uint8Array) => void) { this.data.add(cb); return () => this.data.delete(cb); }
  onDisconnect(cb: (reason: string) => void) { this.lost.add(cb); return () => this.lost.delete(cb); }
  emit(hex: string) { for (const cb of this.data) cb(fromHex(hex)); }
  async write(data: Uint8Array) {
    const hex = toHex(data);
    this.writes.push(hex);
    if (this.holdAt > 0 && this.writes.length === this.holdAt) return;
    if (!this.reply) return;
    // Responses arrive before the write promise settles, as Android callbacks may do.
    if (hex.startsWith('ef0104')) this.emit('ffdba7e0');
    else if (hex.startsWith('ef0110')) this.emit((this.mixed ? '02fc9800000000000000' : '') + (this.failAuth ? '08000e00000000000000' : '08000144463030482e32'));
    else if (hex.startsWith('ed1118')) this.emit((this.mixed ? '02fc9800000000000000' : '') + '0281000000000000000002fc9800000000000000');
    else this.emit(this.ack);
  }
}

const authCipher = fromHex('db61b5b113d0870e6482ace4772c27e2');
const command = fromHex('ed1109000200000000020102');
const options = { mac: 'AA:BB:CC:DD:EE:01', keyMac: 'AA:BB:CC:DD:EE:01', appN: fromHex('d4e5fee5'),
  createAuthCipher: async () => authCipher, frame: command, commandCode: 2, timeoutMs: 50 };

test('subscribes before writes, authenticates then waits for matching vehicle ACK', async () => {
  const io = new FakeTransport();
  const result = await new BleSession(io).execute(options);
  assert.equal(result.code, 200);
  assert.equal(io.writes[0], 'ef0104d4e5fee5');
  assert.equal(io.writes[1], 'ef0110445d815ca9d94afbea9e0836a1a12167');
  assert.ok(io.writes[2].startsWith('ed11180011'));
  assert.equal(io.writes[3], toHex(command));
  assert.equal(io.closed, 1);
  assert.equal(io.data.size, 0);
});

test('vehicle ACK is returned even when its first byte differs from the sent command code', async () => {
  const io = new FakeTransport();
  io.ack = '00700100002aa3000000';
  const result = await new BleSession(io).execute({ ...options, commandCode: 2, timeoutMs: 50 });
  assert.deepEqual(result, { commandCode: 2, code: 163 });
});

test('fire-and-forget command writes the frame without waiting for a 0x0070 ACK', async () => {
  // 直线召唤的激活命令是 0x03：真车整场会话没有 0x0070 控制回执，只有 0318/0225 状态帧。
  // 若默认等 0070，会把已成功写出的激活帧误报成「回执超时」。
  const io = new FakeTransport();
  io.ack = ''; // 保持握手回执，但不回任何 0070 记录
  const result = await new BleSession(io).execute({ ...options, expectCommandAck: false, timeoutMs: 50 });
  assert.deepEqual(result, { commandCode: 2, code: 200 });
  assert.equal(io.writes[3], toHex(command));
  assert.equal(io.closed, 1);
  assert.equal(io.data.size, 0);
});

test('reports operation stages from preparation through disconnection', async () => {
  const io = new FakeTransport();
  const stages: BleStage[] = [];
  await new BleSession(io, stage => stages.push(stage)).execute(options);
  assert.deepEqual(stages, ['connecting', 'authenticating', 'authenticated', 'command', 'disconnected']);
});

test('KDF uses the explicit target-module keyString rather than a transport address', async () => {
  const io = new FakeTransport();
  await new BleSession(io).execute({ ...options, mac: 'AA:BB:CC:DD:EE:FF' });
  assert.equal(io.writes[1], 'ef0110445d815ca9d94afbea9e0836a1a12167');
});

test('handshake ACKs can follow unrelated ten-byte records', async () => {
  const io = new FakeTransport(); io.mixed = true;
  const result = await new BleSession(io).execute(options);
  assert.equal(result.code, 200);
});

test('rejected authentication never sends third handshake or command', async () => {
  const io = new FakeTransport(); io.failAuth = true;
  await assert.rejects(new BleSession(io).execute(options), /authentication.*0e/i);
  assert.equal(io.writes.length, 2);
  assert.equal(io.closed, 1);
});

test('timeout stops the operation and releases event handlers', async () => {
  const io = new FakeTransport(); io.reply = false;
  await assert.rejects(new BleSession(io).execute({ ...options, timeoutMs: 5 }), /timeout/i);
  assert.equal(io.writes.length, 1);
  assert.equal(io.data.size, 0);
  assert.equal(io.closed, 1);
});

test('disconnect during a pending handshake rejects immediately', async () => {
  const io = new FakeTransport(); io.reply = false;
  const operation = new BleSession(io).execute(options);
  await Promise.resolve();
  for (const cb of io.lost) cb('link lost');
  await assert.rejects(operation, /disconnected: link lost/);
  assert.equal(io.writes.length, 1);
  assert.equal(io.data.size, 0);
});

test('missing key computation fails without transmitting a command', async () => {
  const io = new FakeTransport();
  await assert.rejects(new BleSession(io).execute({ ...options,
    createAuthCipher: async () => { throw new Error('key material unavailable'); },
  }), /key material unavailable/);
  assert.equal(io.writes.length, 2);
  assert.equal(io.closed, 1);
});

// ── 握手/指令回执超时改由注入调度器驱动（P0-2） ──
//
// RN 的 setTimeout 在后台/息屏会被暂停；BleSession 必须能把超时交给原生计时，
// 且成功/失败后都要取消计时，不能把原生计时器留在那里。

test('response timeout is scheduled through the injected scheduler and rejects when it fires', async () => {
  const io = new FakeTransport(); io.reply = false;
  let due: (() => void) | undefined;
  let delayMs = -1;
  let cancels = 0;
  const scheduler = {
    schedule(ms: number, run: () => void) { delayMs = ms; due = run; return () => { cancels += 1; }; },
  };
  const session = new BleSession(io, undefined, scheduler);
  const operation = session.execute({ ...options, timeoutMs: 1234 });
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(delayMs, 1234, '超时必须交给注入调度器，而不是内部 setTimeout');
  assert.ok(due, '调度器必须拿到到点回调');
  due!();
  await assert.rejects(operation, /timeout/i);
  assert.equal(io.closed, 1);
  assert.equal(io.data.size, 0);
  assert.ok(cancels >= 1, '超时失败后必须取消计时');
});

test('successful handshake and command cancel every scheduled timeout', async () => {
  const io = new FakeTransport();
  let cancels = 0;
  const scheduler = {
    schedule(_ms: number, _run: () => void) { return () => { cancels += 1; }; },
  };
  const result = await new BleSession(io, undefined, scheduler).execute({ ...options, timeoutMs: 50 });
  assert.equal(result.code, 200);
  assert.ok(cancels >= 4, `每次 exchange 成功后都必须取消计时，实际取消 ${cancels} 次`);
});


// ── stale-due 回归（review 第 2 轮） ──
//
// 旧 exchange 的计时器即使迟到触发，也不能把当前正在等待的 exchange 打 reject。
// 回退形态：删掉 `if (this.waiter !== pending) return;` 后，本用例会以
// `BLE response timeout` 失败（而不是正常拿到 200）。

test('stale timeout due from an earlier exchange cannot fail the next exchange', async () => {
  const io = new FakeTransport();
  io.holdAt = 3; // 第三次写（第三段握手）先挂住，让 execute 停在第三个 exchange
  const dues: Array<() => void> = [];
  const scheduler = {
    schedule(_ms: number, run: () => void) { dues.push(run); return () => {}; },
  };
  const session = new BleSession(io, undefined, scheduler);
  const operation = session.execute({ ...options, timeoutMs: 1000 });
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(io.writes.length, 3, '应已发出三帧并停在第三段握手');
  assert.ok(dues.length >= 3, '三个 exchange 都应各自排过时');
  // 模拟旧计时器迟到：这是第一个 exchange 的 due，不是当前 waiter。
  dues[0]();
  // 给当前（第三个）exchange 回包，操作应正常完成。
  io.emit('0281000000000000000002fc9800000000000000');
  const result = await operation;
  assert.equal(result.code, 200, '旧 due 不得误伤当前 exchange');
  assert.equal(io.closed, 1);
});

// ── 少烧料：零写帧才归还一次性材料（W2 · 材料归还优化） ──
//
// `take()` 返回的 `release()` 只应在「一帧写帧都没发出去」时调用：连接没建起来/
// 握手还没开始。一旦写过任何帧就绝不归还（防重放）。`BleSession.writesSent` 是
// 判据的唯一来源，下面四个 case 把它钉死。

function materialFeed(): BleV2MaterialService {
  return new BleV2MaterialService(async (path: string) => {
    if (path.includes('getXpKeyAuthData')) {
      return { cardNo: 'CARD', authDataList: ['AAAA', 'BBBB', 'CCCC'] };
    }
    return { verifyCodes: { '1': { code: '00112233', index: 1 } } };
  });
}

test('take() release()：连接失败 0 写 → 归还且队列长度复原', async () => {
  const svc = materialFeed();
  const material = await svc.take(1, 'VIN');
  assert.equal(svc.describe(1, 'VIN')!.authDataRemaining, 2);
  const io = new FakeTransport();
  io.connect = async () => { throw new Error('gatt connect failed'); };
  const session = new BleSession(io);
  await assert.rejects(session.execute({ ...options, timeoutMs: 50 }));
  assert.equal(session.writesSent, 0, '连接失败必须零写帧');
  if (session.writesSent === 0) material.release();
  assert.equal(svc.describe(1, 'VIN')!.authDataRemaining, 3, '零写帧归还后队列应复原');
});

test('take() release()：握手第 2 段失败（已写 ≥1）→ 不归还', async () => {
  const svc = materialFeed();
  const material = await svc.take(1, 'VIN');
  const io = new FakeTransport(); io.failAuth = true;
  const session = new BleSession(io);
  await assert.rejects(session.execute({ ...options, timeoutMs: 50 }), /authentication/i);
  assert.ok(session.writesSent >= 1, '握手失败时已发过写帧');
  if (session.writesSent === 0) material.release();
  assert.equal(svc.describe(1, 'VIN')!.authDataRemaining, 2, '已写帧绝不归还');
});

test('take() release()：成功下发 → 不归还', async () => {
  const svc = materialFeed();
  const material = await svc.take(1, 'VIN');
  const io = new FakeTransport();
  const session = new BleSession(io);
  const ack = await session.execute({ ...options, timeoutMs: 50 });
  assert.equal(ack.code, 200);
  assert.ok(session.writesSent >= 1);
  if (session.writesSent === 0) material.release();
  assert.equal(svc.describe(1, 'VIN')!.authDataRemaining, 2, '成功下发不归还');
});

test('release() 幂等：连调两次不重复入队', async () => {
  const svc = materialFeed();
  const material = await svc.take(1, 'VIN');
  assert.equal(svc.describe(1, 'VIN')!.authDataRemaining, 2);
  material.release();
  material.release();
  assert.equal(svc.describe(1, 'VIN')!.authDataRemaining, 3, '重复 release 只生效一次');
});

test('release() 跨 reset 不污染新队列（代次/队列实例校验）', async () => {
  const svc = materialFeed();
  const stale = await svc.take(1, 'VIN');
  assert.equal(svc.describe(1, 'VIN')!.authDataRemaining, 2);
  svc.reset();
  const fresh = await svc.take(1, 'VIN'); // reset 后 refill 3 条，取 1 → 剩 2
  stale.release(); // 旧代次的归还必须被忽略，不能 unshift 进新队列
  assert.equal(svc.describe(1, 'VIN')!.authDataRemaining, 2, '旧代次 release 不得污染新队列');
  fresh.release();
  assert.equal(svc.describe(1, 'VIN')!.authDataRemaining, 3, '当代次 release 仍正常入队');
});
