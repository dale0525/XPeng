import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createCipheriv } from 'node:crypto';
import { BleLink, type BleLinkAuthMaterial, type BleLinkTimers, type BleLinkState } from '../packages/protocol/src/ble-link.ts';
import { BleSession, type BleCommandOptions, type BleTransport } from '../packages/protocol/src/ble-session.ts';
import type { TimeoutScheduler } from '../packages/protocol/src/timers.ts';
import { fromHex, toHex } from '../packages/protocol/src/bytes.ts';
import { ProximityTracker } from '../packages/protocol/src/proximity.ts';
import { bleTier } from '../packages/protocol/src/vehicle-capability.ts';

class ScriptedTransport implements BleTransport {
  connected = false;
  connects: string[] = [];
  connectGenerations: number[] = [];
  disconnectGenerations: number[] = [];
  writes: string[] = [];
  disconnects = 0;
  reply = true;
  mode: 'v1' | 'v2' = 'v1';
  v2?: { keyHex: string; random: number };
  data = new Set<(data: Uint8Array) => void>();
  lost = new Set<(reason: string) => void>();

  async connect(mac: string, options?: { generation?: number }) {
    this.connects.push(mac);
    this.connectGenerations.push(options?.generation ?? 0);
    this.connected = true;
  }
  async disconnect(options?: { generation?: number }) {
    this.disconnectGenerations.push(options?.generation ?? 0);
    this.disconnects += 1;
    this.connected = false;
  }
  onData(cb: (data: Uint8Array) => void) { this.data.add(cb); return () => this.data.delete(cb); }
  onDisconnect(cb: (reason: string) => void) { this.lost.add(cb); return () => this.lost.delete(cb); }
  emit(data: Uint8Array) { for (const cb of [...this.data]) cb(data); }
  emitHex(hex: string) { this.emit(fromHex(hex)); }
  drop(reason: string) { this.connected = false; for (const cb of [...this.lost]) cb(reason); }

  private emitV2Reply() {
    const keyHex = this.v2!.keyHex;
    const random = this.v2!.random;
    const reply = Buffer.alloc(16);
    reply.writeUInt32LE((random + 1) >>> 0);
    const cipher = createCipheriv('aes-128-cbc', Buffer.from(keyHex, 'hex'), Buffer.alloc(16));
    cipher.setAutoPadding(false);
    const encrypted = Buffer.concat([cipher.update(reply), cipher.final()]);
    this.emitHex('02810000000000000000');
    const records: Uint8Array[] = [];
    for (let index = 0; index < 3; index += 1) {
      const record = Buffer.alloc(10);
      record.set([0, 0x82, 2, 0x31 + index]);
      encrypted.subarray(index * 6, index * 6 + 6).copy(record, 4);
      records.push(record);
    }
    // 乱序 + 分片重组：必须三片齐全且校验 rand+1 才放行。
    this.emit(records[1]!);
    this.emit(records[0]!);
    this.emit(records[2]!);
  }

  async write(data: Uint8Array) {
    const hex = toHex(data);
    this.writes.push(hex);
    if (!this.reply) return;
    if (hex.startsWith('ef0104')) this.emitHex('ffdba7e0');
    else if (hex.startsWith('ef0110')) this.emitHex('08000144463030482e32');
    else if (hex.startsWith('ed1118')) {
      if (this.mode === 'v2') this.emitV2Reply();
      else this.emitHex('0281000000000000000002fc9800000000000000');
    } else {
      this.emitHex('007002000000c8000000');
    }
  }
}

class SingleSlotTransport extends ScriptedTransport {
  active = new Map<number, string>();
  events: string[] = [];
  connectSignals: Array<AbortSignal | undefined> = [];
  beforeOpen?: (gen: number, mac: string) => Promise<void> | void;
  beforeClose?: (gen: number) => Promise<void> | void;
  onWriteGate?: () => Promise<void> | undefined;

  async connect(mac: string, options?: { signal?: AbortSignal; generation?: number }) {
    const gen = options?.generation ?? 0;
    this.connectSignals.push(options?.signal);
    await this.beforeOpen?.(gen, mac);
    if (this.active.size > 0) throw new Error('GATT slot busy');
    this.connects.push(mac);
    this.connectGenerations.push(gen);
    this.active.set(gen, mac);
    this.events.push(`connect:${gen}`);
    this.connected = true;
  }

  async disconnect(options?: { generation?: number }) {
    const gen = options?.generation ?? 0;
    this.disconnectGenerations.push(gen);
    this.disconnects += 1;
    const gate = this.beforeClose?.(gen);
    if (gate) await gate;
    this.active.delete(gen);
    if (this.active.size === 0) this.connected = false;
    this.events.push(`disconnect:${gen}`);
  }

  async write(data: Uint8Array) {
    const gate = this.onWriteGate?.();
    this.onWriteGate = undefined;
    if (gate) await gate;
    await super.write(data);
  }
}

const A = 'AA:BB:CC:DD:EE:01';
const B = 'AA:BB:CC:DD:EE:02';
const authCipher = fromHex('db61b5b113d0870e6482ace4772c27e2');

function v1Material(mac: string): Promise<BleLinkAuthMaterial> {
  return Promise.resolve({
    appN: fromHex('d4e5fee5'),
    keyMac: mac,
    createAuthCipher: async () => authCipher,
  });
}

function commandOptions(mac = A, extra: Partial<BleCommandOptions> = {}): BleCommandOptions {
  return {
    mac,
    keyMac: mac,
    appN: fromHex('d4e5fee5'),
    createAuthCipher: async () => authCipher,
    frame: fromHex('ed1109000200000000020102'),
    commandCode: 2,
    timeoutMs: 80,
    ...extra,
  } as BleCommandOptions;
}

class ManualTimers implements BleLinkTimers {
  retryEntry?: { mac: string; delayMs: number; run: () => void };
  reauthEntry?: { mac: string; delayMs: number; run: () => void };
  retry(mac: string, delayMs: number, run: () => void) { this.retryEntry = { mac, delayMs, run }; }
  reauth(mac: string, delayMs: number, run: () => void) { this.reauthEntry = { mac, delayMs, run }; }
  cancelRetry() { this.retryEntry = undefined; }
  cancelReauth() { this.reauthEntry = undefined; }
  fireRetry() {
    const entry = this.retryEntry;
    this.retryEntry = undefined;
    entry?.run();
  }
  fireReauth() {
    const entry = this.reauthEntry;
    this.reauthEntry = undefined;
    entry?.run();
  }
}

class ManualTimeouts implements TimeoutScheduler {
  private entries: Array<{ active: boolean; run: () => void }> = [];
  schedule(_ms: number, run: () => void): () => void {
    const entry = { active: true, run };
    this.entries.push(entry);
    return () => { entry.active = false; };
  }
  fireAll(): void {
    for (const entry of [...this.entries]) {
      if (!entry.active) continue;
      entry.active = false;
      entry.run();
    }
  }
}

async function waitFor(predicate: () => boolean, max = 50): Promise<void> {
  for (let i = 0; i < max; i += 1) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
  assert.fail('condition not reached');
}

function settle(ms = 20) { return new Promise((resolve) => setTimeout(resolve, ms)); }

test('回放日志 RSSI 序列 (0,-72)→(1503,-65)→(3010,-67)→(4511,-69)：认证中触发解锁不撞 already running', async () => {
  const io = new ScriptedTransport();
  const timers = new ManualTimers();
  const diagnostic: string[] = [];
  const states: BleLinkState[] = [];
  const link = new BleLink(io, v1Material, {
    timers,
    reauthIntervalMs: 120_000,
    baseDelayMs: 5,
    onDiagnostic: (line) => diagnostic.push(line),
    onStateChange: (state) => states.push(state),
  });
  const tracker = new ProximityTracker();
  // 先让真实 BleLink 进入“已建连、正在认证”阶段：与故障日志里的时间线一致。
  io.reply = false;
  const holding = link.hold(A);
  await waitFor(() => io.writes.length >= 1);
  assert.equal(link.authenticating, true);
  assert.equal(link.connected, false, '认证未完成前不能宣称 ready');
  assert.equal(link.phase, 'authenticating');
  assert.ok(states.some((s) => s.kind === 'authenticating'));

  const pushed = [
    tracker.push(0, -72),
    tracker.push(1503, -65),
    tracker.push(3010, -67),
    tracker.push(4511, -69),
  ];
  assert.deepEqual(pushed.slice(0, 2), [undefined, undefined]);
  assert.equal(pushed[2], 'unlock', '日志序列第三帧应触发解锁，且只触发一次');
  assert.equal(pushed[3], undefined, '第四帧不得重复触发解锁');

  // 解锁触发落在认证窗口内：BleLink.execute 必须拒绝为“认证中”，绝不能进入
  // BleSession 并发撞出 “BLE operation already running”。
  await assert.rejects(
    link.execute(commandOptions(A)),
    /BLE link authenticating/,
  );
  assert.equal(diagnostic.some((line) => /already running/i.test(line)), false);
  assert.ok(diagnostic.some((line) => line.includes('event=execute_rejected reason=link_authenticating')));
  assert.ok(link.generation >= 1, '持链首次代次必须从 1 起分配');
  assert.ok(diagnostic.some((line) => line.includes(`gen=${link.generation}`) && line.includes('phase=authenticating')));

  // 车端回包完成认证；同一链路随后可正常执行命令。
  io.reply = true;
  io.emitHex('ffdba7e0');
  await holding;
  assert.equal(link.connected, true);
  assert.equal(link.phase, 'ready');
  const ack = await link.execute(commandOptions(A));
  assert.equal(ack.code, 200);
  await link.release();
});

test('认证超时：底层 disconnect 必须真正执行，下次 hold 不报 pending', async () => {
  const io = new ScriptedTransport();
  io.reply = false;
  const timers = new ManualTimers();
  const timeouts = new ManualTimeouts();
  const diagnostic: string[] = [];
  const states: BleLinkState[] = [];
  const link = new BleLink(io, v1Material, {
    timers,
    timeouts,
    baseDelayMs: 5,
    reauthIntervalMs: 120_000,
    onDiagnostic: (line) => diagnostic.push(line),
    onStateChange: (state) => states.push(state),
  });
  const genBeforeAttempt = link.generation;
  const holding = link.hold(A);
  await waitFor(() => io.writes.length >= 1);
  assert.equal(link.phase, 'authenticating');
  timeouts.fireAll();
  await holding;
  assert.equal(io.disconnects, 1, '认证超时必须真正断开并归还原生 GATT 槽');
  assert.equal(link.connected, false);
  assert.equal(link.current.kind, 'backoff');
  assert.ok(diagnostic.some((line) => line.includes('release=executed')));
  assert.ok(diagnostic.some((line) => line.includes('phase=authenticating') && line.includes('t=+')));
  assert.ok(timers.retryEntry, '失败后应排退避重试');

  // 下一次 hold 必须等释放屏障完成再重连；不能因旧槽残留报 BLE operation pending。
  io.reply = true;
  await link.hold(A);
  assert.equal(link.connected, true);
  assert.equal(io.connects.length, 2);
  assert.ok(link.generation > genBeforeAttempt);
  assert.equal(diagnostic.some((line) => /pending/i.test(line)), false);
  await link.release();
});

test('真实 GATT 8 断链：执行断连回收旧代次并退避重连；旧代次迟到回调不能关闭新链路', async () => {
  const io = new ScriptedTransport();
  const timers = new ManualTimers();
  const diagnostic: string[] = [];
  const states: BleLinkState[] = [];
  const link = new BleLink(io, v1Material, {
    timers,
    baseDelayMs: 5,
    reauthIntervalMs: 120_000,
    onDiagnostic: (line) => diagnostic.push(line),
    onStateChange: (state) => states.push(state),
  });
  await link.hold(A);
  assert.equal(link.connected, true);
  const oldCb = [...io.lost][0];
  assert.ok(oldCb, '存在旧代次断连回调');
  const oldGen = link.generation;
  io.drop('GATT disconnected: 8');
  await waitFor(() => states.some((s) => s.kind === 'backoff'));
  assert.equal(io.disconnects, 1, '异常断开也要真实 disconnect 回收当前代次槽位');
  assert.ok(diagnostic.some((line) => line.includes('event=drop') && line.includes('reason=gatt_disconnected_8')));
  assert.ok(diagnostic.some((line) => line.includes('release=executed')));
  assert.ok(timers.retryEntry, '断链后应排退避重连');

  timers.fireRetry();
  await waitFor(() => link.connected && link.generation > oldGen);
  assert.equal(io.connects.length, 2);
  const disconnectsAfterReconnect = io.disconnects;
  // 旧代次回调迟到：只能记 drop_stale，绝不能把新链路关掉/再排重连。
  oldCb('GATT disconnected: 8 late');
  await settle();
  assert.equal(link.connected, true, '旧代次回调不能影响新链路');
  assert.equal(io.disconnects, disconnectsAfterReconnect);
  assert.equal(link.current.kind, 'connected');
  assert.ok(diagnostic.some((line) => line.includes('event=drop_stale')));
  await link.release();
});

test('自动重连后监听器仍在：再次断链继续回收并按退避重连', async () => {
  const io = new ScriptedTransport();
  const timers = new ManualTimers();
  const diagnostic: string[] = [];
  const states: BleLinkState[] = [];
  const link = new BleLink(io, v1Material, {
    timers,
    baseDelayMs: 5,
    reauthIntervalMs: 120_000,
    onDiagnostic: (line) => diagnostic.push(line),
    onStateChange: (state) => states.push(state),
  });
  await link.hold(A);
  const firstGen = link.generation;
  io.drop('GATT disconnected: 8');
  await waitFor(() => link.current.kind === 'backoff');
  timers.fireRetry();
  await waitFor(() => link.connected && link.generation > firstGen);
  const secondGen = link.generation;
  const reconnectDisconnects = io.disconnects;
  assert.equal(io.lost.size, 1, '每代只绑定一个断链监听器');
  // 第二次断链必须由重建后的监听器接住，不能变成“聋子链路”。
  io.drop('GATT disconnected: 8');
  await waitFor(() => link.current.kind === 'backoff');
  assert.equal(link.connected, false);
  assert.ok(link.generation > secondGen);
  assert.equal(io.disconnects, reconnectDisconnects + 1, '再次断链也要真实释放槽位');
  assert.ok(timers.retryEntry, '再次断链后必须重新排退避重连');
  assert.ok(diagnostic.filter((line) => line.includes('event=drop reason=gatt_disconnected_8')).length >= 2);
  await link.release();
});

test('权限检查期间 release：迟到建连返回后立即定向断开、不占槽', async () => {
  const io = new ScriptedTransport();
  const timers = new ManualTimers();
  const diagnostic: string[] = [];
  let releaseConnect!: () => void;
  const gate = new Promise<void>((resolve) => { releaseConnect = resolve; });
  let connectStarted = false;
  const originalConnect = io.connect.bind(io);
  io.connect = async (mac: string) => {
    connectStarted = true;
    await gate;
    io.connects.push(mac);
    io.connected = true;
  };
  const link = new BleLink(io, v1Material, {
    timers,
    baseDelayMs: 5,
    reauthIntervalMs: 120_000,
    onDiagnostic: (line) => diagnostic.push(line),
  });
  const holding = link.hold(A);
  await waitFor(() => connectStarted);
  const outcome = await link.release();
  assert.equal(outcome, 'executed');
  releaseConnect();
  await holding;
  assert.equal(io.connected, false, '迟到建连必须被释放，不能留在原生槽里');
  assert.ok(diagnostic.some((line) => line.includes('late_connect_cleanup')), '必须观测到迟到建连清理');
  assert.equal(link.holding, false);
  // 下一次 hold 必须能正常建连，不能被残留槽挡成 pending/busy。
  io.connect = originalConnect;
  await link.hold(A);
  assert.equal(link.connected, true);
  assert.equal(link.current.kind, 'connected');
  await link.release();
});

test('未知帧诊断只记 unknown 与长度，绝不回显原始字节', async () => {
  const diagnostic: string[] = [];
  let onData: ((data: Uint8Array) => void) | undefined;
  const transport: BleTransport = {
    async connect() {},
    async write() {
      onData?.(fromHex('deadbeef0011223344'));
    },
    async disconnect() {},
    onData(cb) { onData = cb; return () => { onData = undefined; }; },
    onDisconnect() { return () => {}; },
  };
  const timeouts = new ManualTimeouts();
  const session = new BleSession(transport, undefined, timeouts, (line) => diagnostic.push(line));
  const pending = session.authenticate({
    mac: A,
    keyMac: A,
    appN: fromHex('d4e5fee5'),
    createAuthCipher: async () => authCipher,
    timeoutMs: 50,
  });
  await waitFor(() => diagnostic.some((line) => line.includes('rx frame=unknown len=9')));
  timeouts.fireAll();
  await assert.rejects(pending);
  const joined = diagnostic.join('\n');
  assert.match(joined, /rx frame=unknown len=9/);
  assert.ok(!/dead|beef/i.test(joined), '未知帧不得泄漏前两字节或原始内容');
});

test('诊断错误码只输出固定白名单，不透传任意原始错误消息', async () => {
  const io = new ScriptedTransport();
  const timers = new ManualTimers();
  const diagnostic: string[] = [];
  let failConnect = true;
  io.connect = async (mac: string) => {
    if (failConnect) {
      failConnect = false;
      throw new Error('boom secret-token: vault-secret-value device AA:BB:CC:DD:EE:FF');
    }
    io.connects.push(mac);
    io.connected = true;
  };
  const link = new BleLink(io, v1Material, {
    timers,
    baseDelayMs: 5,
    reauthIntervalMs: 120_000,
    onDiagnostic: (line) => diagnostic.push(line),
  });
  await link.hold(A);
  const joined = diagnostic.join('\n');
  assert.ok(joined.includes('event=connect_failed reason=other'));
  assert.ok(!joined.includes('secret-token'));
  assert.ok(!joined.includes('AA:BB:CC:DD:EE:FF'));
  await link.release();
});

test('release 取消在途认证：不残留重试定时器，且断连只执行一次', async () => {
  const io = new ScriptedTransport();
  io.reply = false;
  const timers = new ManualTimers();
  const diagnostic: string[] = [];
  const link = new BleLink(io, v1Material, {
    timers,
    baseDelayMs: 5,
    reauthIntervalMs: 120_000,
    onDiagnostic: (line) => diagnostic.push(line),
  });
  const holding = link.hold(A);
  await waitFor(() => io.writes.length >= 1 && link.authenticating);
  await link.release();
  await holding;
  assert.equal(link.connected, false);
  assert.equal(link.authenticating, false);
  assert.equal(link.current.kind, 'idle');
  assert.equal(io.disconnects, 1);
  assert.equal(timers.retryEntry, undefined);
  assert.equal(timers.reauthEntry, undefined);
  assert.ok(diagnostic.some((line) => line.includes('release=executed')));
  assert.ok(diagnostic.some((line) => line.includes('event=release_request')));
});

test('切车隔离：hold B 先释放 A 的车端槽位，再重连 B', async () => {
  const io = new ScriptedTransport();
  const timers = new ManualTimers();
  const link = new BleLink(io, v1Material, { timers, reauthIntervalMs: 120_000 });
  await link.hold(A);
  assert.equal(link.connected, true);
  await link.hold(B);
  assert.equal(link.connected, true);
  assert.deepEqual(io.connects, [A, B]);
  assert.equal(io.disconnects, 1, '切车必须先断开旧车链路');
  assert.equal(link.current.kind === 'connected' && link.current.mac, B);
  await link.release();
  assert.equal(io.disconnects, 2);
});

test('并发：认证/标定占用会话期间自动解锁不抢占，恢复后正常下发；P5/V2 材料兼容', async () => {
  // P5（DF）是已实车验证车型；V2 材料走 verifyKey 加密校验路径。
  assert.equal(bleTier('DF'), 'verified');
  const verifyKey = '00112233445566778899aabbccddeeff';
  const verifyRandom = 0x12345678;
  const io = new ScriptedTransport();
  io.reply = false;
  io.mode = 'v2';
  io.v2 = { keyHex: verifyKey, random: verifyRandom };
  const timers = new ManualTimers();
  const diagnostic: string[] = [];
  const v2Material = async (mac: string): Promise<BleLinkAuthMaterial> => ({
    appN: fromHex('d4e5fee5'),
    keyMac: mac,
    verifyKey,
    verifyRandom,
  });
  const link = new BleLink(io, v2Material, {
    timers,
    reauthIntervalMs: 120_000,
    onDiagnostic: (line) => diagnostic.push(line),
  });
  // 认证未完成前，任何命令（包括标定/自动解锁）都不能抢占 BleSession。
  io.reply = false;
  const holding = link.hold(A);
  await waitFor(() => io.writes.length >= 1 && link.authenticating);
  await assert.rejects(
    link.execute({
      mac: A,
      keyMac: A,
      appN: fromHex('d4e5fee5'),
      verifyKey,
      verifyRandom,
      frame: fromHex('ed1109000200000000020102'),
      commandCode: 2,
      timeoutMs: 80,
    } as BleCommandOptions),
    /BLE link authenticating/,
  );
  assert.equal(diagnostic.some((line) => /already running/i.test(line)), false);
  io.reply = true;
  io.emitHex('ffdba7e0');
  await holding;
  assert.equal(link.connected, true);
  assert.ok(io.writes.some((w) => w.startsWith('ed1118')));
  const ack = await link.execute({
    mac: A,
    keyMac: A,
    appN: fromHex('d4e5fee5'),
    verifyKey,
    verifyRandom,
    frame: fromHex('ed1109000200000000020102'),
    commandCode: 2,
    timeoutMs: 80,
  } as BleCommandOptions);
  assert.equal(ack.code, 200);
  await link.release();
});

test('所有连接代次从 1 起唯一单调：临时连接不复用 0/持链代次，释放按同代次', async () => {
  const io = new ScriptedTransport();
  const timers = new ManualTimers();
  const link = new BleLink(io, v1Material, { timers, reauthIntervalMs: 120_000 });
  await link.hold(A);
  const heldGen = link.generation;
  assert.ok(heldGen >= 1, '持链首次代次必须 >= 1');
  await link.release();
  const first = await link.execute(commandOptions(A));
  const second = await link.execute(commandOptions(A));
  assert.equal(first.code, 200);
  assert.equal(second.code, 200);
  assert.ok(io.connectGenerations.length >= 3, '持链 + 两次临时连接都应传代次');
  assert.ok(io.connectGenerations.every((gen) => gen >= 1), '任何连接都不得使用 gen=0');
  assert.equal(new Set(io.connectGenerations).size, io.connectGenerations.length, '连接代次必须唯一不重复');
  assert.deepEqual(io.disconnectGenerations, io.connectGenerations, '每次释放必须绑定并传回该次连接代次');
  const tempGens = io.connectGenerations.slice(1);
  assert.ok(tempGens.every((gen) => gen > heldGen && gen >= 2), '临时连接代次不得与首次持链冲突');
});

test('同步预写拒绝被 Promise.all 接管：零 unhandledRejection', async () => {
  const unhandled: unknown[] = [];
  const handler = (reason: unknown) => { unhandled.push(reason); };
  process.on('unhandledRejection', handler);
  try {
    const transport: BleTransport = {
      async connect() {},
      write() { throw new Error('guard blocked'); },
      async disconnect() {},
      onData() { return () => {}; },
      onDisconnect() { return () => {}; },
    };
    const timeouts = new ManualTimeouts();
    const session = new BleSession(transport, undefined, timeouts, () => {});
    await assert.rejects(session.execute(commandOptions(A)), /guard blocked/);
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.deepEqual(unhandled, [], '同步写入拒绝不得产生未处理 Promise 拒绝');
  } finally {
    process.off('unhandledRejection', handler);
  }
});

test('临时连接权限等待期间取消：迟到 open(1) 后仍按 gen=1 清理，不缓存提前断开 Promise', async () => {
  const io = new SingleSlotTransport();
  const timers = new ManualTimers();
  let entered!: () => void;
  const enteredP = new Promise<void>((resolve) => { entered = resolve; });
  let releaseGate!: () => void;
  const gate = new Promise<void>((resolve) => { releaseGate = resolve; });
  io.beforeOpen = async (gen) => {
    if (gen !== 1) return;
    entered();
    await gate;
  };
  const link = new BleLink(io, v1Material, { timers, reauthIntervalMs: 120_000 });
  const controller = new AbortController();
  const operation = link.execute(commandOptions(A, { signal: controller.signal }));
  await enteredP;
  controller.abort(new Error('vehicle switched'));
  await waitFor(() => io.disconnectGenerations.includes(1));
  assert.equal(io.connectSignals[0]?.aborted, true, '临时连接必须收到本次 AbortController.signal 并在取消后 abort');
  assert.equal(io.active.size, 0, '权限等待期间尚未占槽');
  releaseGate();
  await assert.rejects(operation, /vehicle switched/);
  assert.equal(io.active.size, 0, '迟到 open(1) 必须被清理，不能永久占槽');
  const gen1Disconnects = io.disconnectGenerations.filter((gen) => gen === 1).length;
  assert.ok(gen1Disconnects >= 2, '取消时断开一次、迟到 open 后必须再独立 disconnect(1)，不能复用缓存 Promise');
  assert.deepEqual(io.connectGenerations, [1]);
  assert.equal(link.holding, false);
  await link.hold(A);
  assert.equal(io.active.size, 1, '清理后 hold 可正常建连');
  await link.release();
  assert.equal(io.active.size, 0);
});

test('临时连接未结束时并发 hold：先释放 gen=1 再由 gen=2 接管，无槽泄漏', async () => {
  const io = new SingleSlotTransport();
  const timers = new ManualTimers();
  let releaseWrite!: () => void;
  const writeGate = new Promise<void>((resolve) => { releaseWrite = resolve; });
  let paused!: () => void;
  const pausedP = new Promise<void>((resolve) => { paused = resolve; });
  io.onWriteGate = () => {
    paused();
    return writeGate;
  };
  const link = new BleLink(io, v1Material, { timers, reauthIntervalMs: 120_000 });
  const temp = link.execute(commandOptions(A));
  await pausedP;
  assert.equal(io.active.size, 1, '临时连接 gen=1 已占用唯一槽');
  assert.equal(io.connectGenerations[0], 1);
  const holding = link.hold(A);
  await settle(5);
  assert.deepEqual(io.connectGenerations, [1], 'hold 必须等待临时操作收尾，不能在 gen=1 占用时抢入 gen=2');
  assert.equal(io.disconnectGenerations.length, 0, 'hold 等待期间不得提前释放任何代次');
  releaseWrite();
  const ack = await temp;
  assert.equal(ack.code, 200);
  await holding;
  assert.equal(link.connected, true);
  assert.ok(io.connectGenerations.includes(2), '临时连接收尾后 hold 应以新代次 gen=2 接管');
  assert.equal(io.disconnectGenerations.filter((gen) => gen === 1).length, 1, '临时操作必须按自己的 gen=1 释放，不能因 held 标志跳过');
  assert.ok(io.events.indexOf('disconnect:1') >= 0 && io.events.indexOf('disconnect:1') < io.events.indexOf('connect:2'), '先释放 gen=1 再由 hold 接管 gen=2');
  assert.deepEqual([...io.active.keys()], [2], '最终只留 hold 的 gen=2 槽，无 gen=1 泄漏');
  await link.release();
  assert.equal(io.active.size, 0, 'release 后无残留槽');
  assert.equal(io.disconnectGenerations.filter((gen) => gen === 2).length, 1);
});

test('等待 ephemeral.done 期间 release：旧 hold 醒来不复活、不分配/连接新代次', async () => {
  const io = new SingleSlotTransport();
  const timers = new ManualTimers();
  let entered!: () => void;
  const enteredP = new Promise<void>((resolve) => { entered = resolve; });
  let releaseGate!: () => void;
  const gate = new Promise<void>((resolve) => { releaseGate = resolve; });
  io.beforeOpen = async (gen) => {
    if (gen !== 1) return;
    entered();
    await gate;
  };
  const link = new BleLink(io, v1Material, { timers, reauthIntervalMs: 120_000 });
  const temp = link.execute(commandOptions(A));
  await enteredP;
  const holding = link.hold(A);
  await settle(5);
  assert.equal(link.holding, false, '等待 ephemeral 收尾期间不得提前置 holding');
  const releaseResult = await link.release();
  assert.equal(releaseResult, 'skipped_stale_gen');
  releaseGate();
  await assert.rejects(temp, /link released/);
  await holding;
  assert.equal(link.holding, false, 'release 之后旧 hold 醒来不得恢复 holding');
  assert.deepEqual(io.connectGenerations, [1], '旧 hold 不得在 release 后发起 connect(3)');
  assert.equal(io.active.size, 0, 'release 后无残留槽');
});

test('已建连后取消延迟断开：必须等 closed(1) 完成才允许 connect(2)，不撞忙', async () => {
  const io = new SingleSlotTransport();
  const timers = new ManualTimers();
  let releaseWrite!: () => void;
  const writeGate = new Promise<void>((resolve) => { releaseWrite = resolve; });
  let writePaused!: () => void;
  const pausedP = new Promise<void>((resolve) => { writePaused = resolve; });
  io.onWriteGate = () => {
    writePaused();
    return writeGate;
  };
  let releaseClose!: () => void;
  const closeGate = new Promise<void>((resolve) => { releaseClose = resolve; });
  let closeStarted!: () => void;
  const closeStartedP = new Promise<void>((resolve) => { closeStarted = resolve; });
  io.beforeClose = async (gen) => {
    if (gen !== 1) return;
    closeStarted();
    await closeGate;
  };
  const link = new BleLink(io, v1Material, { timers, reauthIntervalMs: 120_000 });
  const controller = new AbortController();
  const operation = link.execute(commandOptions(A, { signal: controller.signal }));
  await pausedP;
  assert.equal(io.active.size, 1, '临时连接 gen=1 已占用唯一槽');
  let operationSettled = false;
  void operation.then(() => { operationSettled = true; }, () => { operationSettled = true; });
  controller.abort(new Error('vehicle switched'));
  await closeStartedP;
  assert.equal(io.active.size, 1, 'closed(1) 尚未完成时槽位仍占用');
  assert.equal(operationSettled, false, 'execute 必须等待取消触发的延迟断开完成');
  const holding = link.hold(A);
  await settle(5);
  assert.equal(io.connectGenerations.includes(2), false, 'closed(1) 完成前不得发起 connect(2)');
  assert.equal(io.active.size, 1);
  releaseClose();
  releaseWrite();
  await assert.rejects(operation, /vehicle switched/);
  await holding;
  assert.equal(link.connected, true);
  assert.ok(io.events.includes('disconnect:1'));
  assert.ok(io.events.indexOf('disconnect:1') < io.events.indexOf('connect:2'), '必须先完成 disconnect(1) 再 connect(2)');
  assert.deepEqual([...io.active.keys()], [2], '最终只留 gen=2 槽');
  await link.release();
  assert.equal(io.active.size, 0, 'release 后无残留槽');
});

test('切车 hold(B) 等 A 延迟关闭期间外部 release 先完成：旧 hold(B) 不得 connect(B) 或置 holding', async () => {
  const io = new SingleSlotTransport();
  const timers = new ManualTimers();
  let releaseClose!: () => void;
  const closeGate = new Promise<void>((resolve) => { releaseClose = resolve; });
  let closeStarted!: () => void;
  const closeStartedP = new Promise<void>((resolve) => { closeStarted = resolve; });
  io.beforeClose = async (gen) => {
    if (gen !== 1) return;
    closeStarted();
    await closeGate;
  };
  const link = new BleLink(io, v1Material, { timers, reauthIntervalMs: 120_000 });
  await link.hold(A);
  assert.equal(link.connected, true);
  assert.equal(io.active.size, 1);
  const switchHold = link.hold(B);
  await closeStartedP;
  const externalRelease = await link.release();
  assert.equal(externalRelease, 'skipped_stale_gen');
  assert.equal(link.holding, false);
  assert.equal(link.connected, false);
  releaseClose();
  await switchHold;
  assert.equal(link.holding, false, '外部 release 后旧 hold(B) 醒来不得恢复 holding');
  assert.equal(link.connected, false, '旧 hold(B) 不得完成 B 的连接认证');
  assert.deepEqual(io.connects, [A], '旧 hold(B) 不得发起 connect(B)');
  assert.equal(io.connectGenerations.length, 1, '不得为 B 分配新的连接代次');
  assert.equal(io.active.size, 0, 'A 延迟关闭完成后无残留槽');
});
