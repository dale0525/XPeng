/**
 * 蓝牙充电桩会话状态机与操作级授权的单元测试（Issue #55）。
 *
 * 这里直接驱动 `packages/protocol/src/pile-session.ts` + `pile-frame.ts`，
 * 用 fake `PileTransport` 覆盖握手、启停充电、拒绝/异常回执、断链/超时；
 * `connectPile` 依赖 react-native 原生桥，Node 下无法加载，改用源码接线断言钉住
 * 其 human 直通与异常清理路径。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { PileTransport } from '../packages/protocol/src/pile-session.ts';
import {
  PileSession,
  PileSessionError,
  START_CHARGE_FRAME,
  STATUS_ACK_FRAME,
  STOP_CHARGE_FRAME,
  generateHandshakeMaterial,
} from '../packages/protocol/src/pile-session.ts';
import { buildPileCommandFrame, parsePileFrame } from '../packages/protocol/src/pile-frame.ts';
import { fromHex, toHex } from '../packages/protocol/src/bytes.ts';
import {
  ControlGateError,
  beginBleOperation,
  runBleOperationFrames,
  writeBleOperationFrame,
} from '../packages/protocol/src/ai-control-gate.ts';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

/**
 * `apps/mobile/src/core/pile.ts` 顶层导入 `react-native` 与无扩展名的协议子路径，
 * Node 默认加载不了。这里用 Node 的模块解析钩子把 `react-native` 替换成 fake 原生桥、
 * 为协议子路径补 `.ts`，从而在不改生产代码的前提下真实执行 `connectPile` 失败清理路径。
 * 旧版 Node（无 registerHooks）自动跳过该用例，其余协议层测试仍照常执行。
 */
interface PileFakeState {
  connectCalls: string[];
  writeCalls: string[];
  disconnects: string[];
  listenerCount: number;
  connectError: string | null;
  writeError: string | null;
}

const pileFake: PileFakeState = {
  connectCalls: [],
  writeCalls: [],
  disconnects: [],
  listenerCount: 0,
  connectError: null,
  writeError: null,
};
(globalThis as Record<string, unknown>).__xpengPileFake = pileFake;

const reactNativeStubUrl = `data:text/javascript,${encodeURIComponent(`
export const NativeModules = {
  XpengBle: {
    async connectProfile(mac) {
      const fake = globalThis.__xpengPileFake;
      fake.connectCalls.push(mac);
      if (fake.connectError) throw new Error(fake.connectError);
    },
    async write(mac, hex) {
      const fake = globalThis.__xpengPileFake;
      fake.writeCalls.push(hex);
      if (fake.writeError) throw new Error(fake.writeError);
    },
    async writeWithOrigin() {
      throw new Error('human pile write must not use writeWithOrigin');
    },
    async disconnect(mac) {
      globalThis.__xpengPileFake.disconnects.push(mac);
    },
    async dumpServices() {
      return [];
    },
  },
};
export class NativeEventEmitter {
  addListener() {
    const fake = globalThis.__xpengPileFake;
    fake.listenerCount += 1;
    return { remove() { fake.listenerCount -= 1; } };
  }
}
`)}`;

const hasRegisterHooks = typeof registerHooks === 'function';
if (hasRegisterHooks) {
  registerHooks({
    resolve(
      specifier: string,
      context: unknown,
      nextResolve: (specifier: string, context: unknown) => unknown,
    ) {
      if (specifier === 'react-native') return { url: reactNativeStubUrl, shortCircuit: true };
      try {
        return nextResolve(specifier, context);
      } catch (error) {
        if (!specifier.endsWith('.ts')) {
          try {
            return nextResolve(`${specifier}.ts`, context);
          } catch {
            // 保留原始解析错误。
          }
        }
        throw error;
      }
    },
  });
}

/** Frames captured from the real pile in two independent sessions. */
const SESSION_A = {
  write1: '6829ff8b38ebf07e01ee6a6393',
  notify1: '692922a756036c7e01ee6a96ea',
  write2: '68503f881ae1eed841eb87ff898b1b70ae8438fc',
  notify2: '694a000a010200160f00eeee1711',
} as const;

const SESSION_B = {
  write1: '6829ff36cf1fb2121eef6a3003',
  notify1: '6929223fd47734121eef6a9dbe',
  write2: '68503bb8f9938b7219ff971008ee052602841a98',
  notify2: '694a0008010200160f00eeeed176',
} as const;

/** Captured 2026-11-13 from official App 5.19.0, one continuous session. */
const START_ACK = '7f03050052afa29bb27d';
const STOP_ACK = '7f040500ffffffff72c6';
const STATUS_1 = '68a51ab054710088dd';
const STATUS_2 = '68a53eb0547100096f';

/** Replays scripted notifications and records every write. */
class ScriptedTransport implements PileTransport {
  readonly writes: string[] = [];
  readonly timeoutArgs: number[] = [];
  private readonly queue: string[];

  constructor(notifications: string[]) {
    this.queue = [...notifications];
  }

  async write(frame: Uint8Array): Promise<void> {
    this.writes.push(toHex(frame));
  }

  async nextNotification(timeoutMs: number): Promise<Uint8Array> {
    this.timeoutArgs.push(timeoutMs);
    const next = this.queue.shift();
    if (next === undefined) throw new Error('no scripted notification left');
    return fromHex(next);
  }
}

/** A transport that honors the caller's timeout without leaving dangling timers. */
class TimeoutTransport implements PileTransport {
  readonly writes: string[] = [];

  async write(frame: Uint8Array): Promise<void> {
    this.writes.push(toHex(frame));
  }

  nextNotification(timeoutMs: number): Promise<Uint8Array> {
    return new Promise((_resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`pile notification timeout after ${timeoutMs} ms`)), timeoutMs);
      timer.unref?.();
    });
  }
}

/** A transport whose link drops mid-exchange. */
class DropTransport implements PileTransport {
  readonly writes: string[] = [];
  private readonly failAfterWrites: number;

  constructor(failAfterWrites: number) {
    this.failAfterWrites = failAfterWrites;
  }

  async write(frame: Uint8Array): Promise<void> {
    this.writes.push(toHex(frame));
    if (this.writes.length > this.failAfterWrites) throw new Error('GATT link lost');
  }

  async nextNotification(): Promise<Uint8Array> {
    throw new Error('GATT link lost');
  }
}

test('正常握手：write1 -> notify1 -> write2 -> notify2', async () => {
  const transport = new ScriptedTransport([SESSION_A.notify1, SESSION_A.notify2]);
  const session = new PileSession(transport);
  const { notify1, notify2 } = await session.connect({
    connectWrite1: fromHex(SESSION_A.write1),
    connectWrite2: fromHex(SESSION_A.write2),
  });

  assert.deepEqual(transport.writes, [SESSION_A.write1, SESSION_A.write2]);
  assert.equal(notify1.class, 1);
  assert.equal(notify2.class, 2);
});

test('本地生成的握手材料可驱动完整握手，不依赖服务端密钥', async () => {
  const transport = new ScriptedTransport([SESSION_B.notify1, SESSION_B.notify2]);
  const session = new PileSession(transport);
  const material = generateHandshakeMaterial();

  await session.connect(material);

  assert.deepEqual(transport.writes, [toHex(material.connectWrite1), toHex(material.connectWrite2)]);
  const w1 = parsePileFrame(material.connectWrite1);
  const w2 = parsePileFrame(material.connectWrite2);
  assert.equal(w1.class, 1);
  assert.equal(w1.payload[0], 0xff);
  assert.equal(w2.class, 2);
  assert.equal(w2.payload[15], 0x84);
});

test('启动充电成功：写启动帧并按状态帧回 ACK', async () => {
  const transport = new ScriptedTransport([
    SESSION_A.notify1,
    SESSION_A.notify2,
    START_ACK,
    STATUS_1,
    STATUS_2,
  ]);
  const session = new PileSession(transport);
  await session.connect({
    connectWrite1: fromHex(SESSION_A.write1),
    connectWrite2: fromHex(SESSION_A.write2),
  });

  const status = await session.startCharging();

  assert.deepEqual(transport.writes, [
    SESSION_A.write1,
    SESSION_A.write2,
    toHex(START_CHARGE_FRAME),
    toHex(STATUS_ACK_FRAME),
    toHex(STATUS_ACK_FRAME),
  ]);
  assert.equal(status.length, 2);
  assert.equal(status[0]!.class, 5);
});

test('启动充电成功但无状态帧仍算成功（0x7f 00 才是成功判据）', async () => {
  const transport = new ScriptedTransport([SESSION_A.notify1, SESSION_A.notify2, START_ACK]);
  const session = new PileSession(transport);
  await session.connect({
    connectWrite1: fromHex(SESSION_A.write1),
    connectWrite2: fromHex(SESSION_A.write2),
  });

  const status = await session.startCharging(200);
  assert.deepEqual(status, []);
  assert.deepEqual(transport.writes.slice(2), [toHex(START_CHARGE_FRAME)]);
});

test('结束充电成功：写结束帧并回状态 ACK', async () => {
  const transport = new ScriptedTransport([SESSION_A.notify1, SESSION_A.notify2, STOP_ACK, STATUS_2]);
  const session = new PileSession(transport);
  await session.connect({
    connectWrite1: fromHex(SESSION_A.write1),
    connectWrite2: fromHex(SESSION_A.write2),
  });

  const status = await session.stopCharging();

  assert.deepEqual(transport.writes, [
    SESSION_A.write1,
    SESSION_A.write2,
    toHex(STOP_CHARGE_FRAME),
    toHex(STATUS_ACK_FRAME),
  ]);
  assert.equal(status.length, 1);
});

test('未完成握手不能启动/结束充电', async () => {
  const transport = new ScriptedTransport([]);
  const session = new PileSession(transport);
  await assert.rejects(() => session.startCharging(), /requires a completed handshake/);
  await assert.rejects(() => session.stopCharging(), /requires a completed handshake/);
});

test('拒绝回执（首字节 01）明确报桩拒绝，不误报超时', async () => {
  const rejectionAck = toHex(
    buildPileCommandFrame(3, Uint8Array.from([0x01, 0x52, 0xaf, 0xa2, 0x9b]), true),
  );
  const transport = new ScriptedTransport([
    SESSION_A.notify1,
    SESSION_A.notify2,
    rejectionAck,
    STATUS_1,
  ]);
  const session = new PileSession(transport);
  await session.connect({
    connectWrite1: fromHex(SESSION_A.write1),
    connectWrite2: fromHex(SESSION_A.write2),
  });

  await assert.rejects(() => session.startCharging(), /桩拒绝了命令/);
  // 拒绝后不得再发状态 ACK。
  assert.deepEqual(transport.writes.slice(2), [toHex(START_CHARGE_FRAME)]);
});

test('异常回执状态（非 00/01）被拒绝', async () => {
  const badAck = toHex(buildPileCommandFrame(3, Uint8Array.from([0x07]), true));
  const transport = new ScriptedTransport([SESSION_A.notify1, SESSION_A.notify2, badAck]);
  const session = new PileSession(transport);
  await session.connect({
    connectWrite1: fromHex(SESSION_A.write1),
    connectWrite2: fromHex(SESSION_A.write2),
  });

  await assert.rejects(() => session.startCharging(), /unexpected command ack payload/);
});

test('握手通知类不符或帧损坏时拒绝', async () => {
  const wrongClass = new ScriptedTransport([SESSION_A.notify2]);
  await assert.rejects(
    () =>
      new PileSession(wrongClass).connect({
        connectWrite1: fromHex(SESSION_A.write1),
        connectWrite2: fromHex(SESSION_A.write2),
      }),
    /expected class 1, got 2/,
  );

  const broken = fromHex(SESSION_A.notify1);
  broken[broken.length - 1] = (broken[broken.length - 1]! ^ 0xff) & 0xff;
  const corrupt = new ScriptedTransport([toHex(broken)]);
  await assert.rejects(
    () =>
      new PileSession(corrupt).connect({
        connectWrite1: fromHex(SESSION_A.write1),
        connectWrite2: fromHex(SESSION_A.write2),
      }),
    /undecodable frame/,
  );
});

test('断链异常：传输层报错归一为 PileSessionError，不再写后续帧', async () => {
  const drop = new DropTransport(1);
  const session = new PileSession(drop);
  await assert.rejects(
    () =>
      session.connect({
        connectWrite1: fromHex(SESSION_A.write1),
        connectWrite2: fromHex(SESSION_A.write2),
      }),
    (error: unknown) => error instanceof PileSessionError && /GATT link lost/.test(error.message),
  );
  assert.equal(drop.writes.length, 1);
});

test('超时：等待通知超时归一为 PileSessionError', async () => {
  const transport = new TimeoutTransport();
  const session = new PileSession(transport);
  await assert.rejects(
    () =>
      session.connect(
        { connectWrite1: fromHex(SESSION_A.write1), connectWrite2: fromHex(SESSION_A.write2) },
        15,
      ),
    (error: unknown) => error instanceof PileSessionError && /timeout|timed out/i.test(error.message),
  );
  assert.equal(transport.writes.length, 1);
});

test('帧编解码：固定命令帧与状态 ACK 与抓包逐字节一致', () => {
  assert.equal(toHex(START_CHARGE_FRAME), '7e0307000000000000000c29');
  assert.equal(toHex(STOP_CHARGE_FRAME), '7e0405ffffffff01616b');
  assert.equal(toHex(STATUS_ACK_FRAME), '69a1002bb5');

  const start = parsePileFrame(START_CHARGE_FRAME);
  assert.equal(start.command, true);
  assert.equal(start.commandId, 3);
  assert.deepEqual([...start.payload], new Array(7).fill(0));

  const badCrc = Uint8Array.from(START_CHARGE_FRAME);
  badCrc[badCrc.length - 1] = (badCrc[badCrc.length - 1]! ^ 0xff) & 0xff;
  assert.throws(() => parsePileFrame(badCrc), /CRC mismatch/);
});

test('beginBleOperation({channel:"pile", auth: undefined}) 对 human 直通', async () => {
  const grant = beginBleOperation({ channel: 'pile', auth: undefined, commandId: 'pile.connect' });
  assert.equal(grant.origin, 'human');
  assert.equal(grant.isAgent, false);
  assert.equal(grant.channel, 'pile');
  assert.equal(grant.nextFrameAllowance(), null);
  assert.equal(grant.isActive(), true);

  const writes: string[] = [];
  const bridge = {
    async write(mac: string, hex: string) {
      writes.push(`${mac}:${hex}`);
    },
    async writeWithOrigin() {
      throw new Error('human 直通不应走 agent 写帧通道');
    },
  };
  await writeBleOperationFrame(bridge, 'AA:BB', '7e03', grant);
  assert.deepEqual(writes, ['AA:BB:7e03']);

  // human 句柄的 finish/revoke 是无副作用空操作。
  grant.finish();
  grant.revoke();
  assert.equal(grant.isActive(), true);
});

test('agent 经 pile 渠道在操作启动前即被 forbidden 硬拒', async () => {
  assert.throws(
    () =>
      beginBleOperation({
        channel: 'pile',
        auth: { origin: 'agent' },
        commandId: 'pile.connect',
      }),
    (error: unknown) => error instanceof ControlGateError && error.code === 'forbidden',
  );
  await assert.rejects(
    runBleOperationFrames({
      channel: 'pile',
      auth: { origin: 'agent' },
      commandId: 'pile.connect',
      bridge: { async write() {} },
      mac: 'AA:BB',
      frames: ['7e03'],
    }),
    (error: unknown) => error instanceof ControlGateError && error.code === 'forbidden',
  );
});

test('runBleOperationFrames human 直通逐帧写出', async () => {
  const writes: string[] = [];
  const result = await runBleOperationFrames({
    channel: 'pile',
    auth: undefined,
    commandId: 'pile.connect',
    bridge: {
      async write(mac: string, hex: string) {
        writes.push(`${mac}:${hex}`);
      },
    },
    mac: 'AA:BB',
    frames: ['7e03', '7e04'],
  });
  assert.deepEqual(result, { frames: 2 });
  assert.deepEqual(writes, ['AA:BB:7e03', 'AA:BB:7e04']);
});

test('connectPile 执行失败时断开链路并释放订阅（fake 原生桥）', { skip: !hasRegisterHooks }, async () => {
  pileFake.connectCalls = [];
  pileFake.writeCalls = [];
  pileFake.disconnects = [];
  pileFake.listenerCount = 0;
  pileFake.connectError = null;
  pileFake.writeError = null;

  const { connectPile } = await import('../apps/mobile/src/core/pile.ts');

  // 1) GATT 建连失败：必须断开已登记的链路并释放事件订阅。
  pileFake.connectError = 'GATT_CONN_FAILED_ESTABLISHMENT';
  await assert.rejects(
    () => connectPile('AA:BB:CC:DD:EE:FF'),
    /GATT_CONN_FAILED_ESTABLISHMENT/,
  );
  assert.deepEqual(pileFake.connectCalls, ['AA:BB:CC:DD:EE:FF']);
  assert.deepEqual(pileFake.disconnects, ['AA:BB:CC:DD:EE:FF']);
  assert.equal(pileFake.listenerCount, 0);
  assert.equal(pileFake.writeCalls.length, 0);

  // 2) 建连成功但握手写帧失败：同样必须断开并释放订阅。
  pileFake.connectError = null;
  pileFake.writeError = 'handshake write failed';
  await assert.rejects(() => connectPile('11:22:33:44:55:66'), /handshake write failed/);
  assert.deepEqual(pileFake.connectCalls, ['AA:BB:CC:DD:EE:FF', '11:22:33:44:55:66']);
  assert.deepEqual(pileFake.disconnects, ['AA:BB:CC:DD:EE:FF', '11:22:33:44:55:66']);
  assert.equal(pileFake.listenerCount, 0);
  assert.equal(pileFake.writeCalls.length, 1);
});

test('connectPile 接线：human 直通、握手后返回会话、失败撤销授权并断开清理', () => {
  const pile = readFileSync(join(ROOT, 'apps/mobile/src/core/pile.ts'), 'utf8');
  const connectStart = pile.indexOf('export async function connectPile(');
  assert.ok(connectStart >= 0, 'connectPile 入口不见了');
  const connectEnd = pile.indexOf('/** Read the connected device', connectStart);
  assert.ok(connectEnd > connectStart, 'connectPile 结束边界不见了');
  const connectFn = pile.slice(connectStart, connectEnd);

  assert.match(connectFn, /options: \{ timeoutMs\?: number; auth\?: ControlAuthContext \} = \{\}/);
  assert.match(
    connectFn,
    /beginBleOperation\(\{ channel: 'pile', auth: options\.auth, commandId: 'pile\.connect' \}\)/,
  );
  assert.match(connectFn, /transport\.setGrant\(grant\)/);
  assert.match(connectFn, /const session = new PileSession\(transport\)/);
  assert.match(connectFn, /await session\.connect\(generateHandshakeMaterial\(\)\)/);
  assert.match(connectFn, /startCharging: \(\) => session\.startCharging\(\)/);
  assert.match(connectFn, /stopCharging: \(\) => session\.stopCharging\(\)/);
  assert.match(
    pile,
    /if \(grant\) return writeBleOperationFrame\(bridge, this\.mac, toHex\(frame\), grant\)/,
  );
  assert.match(pile, /return bridge\.write\(this\.mac, toHex\(frame\)\)/);

  const catchAt = connectFn.indexOf('} catch (error) {');
  assert.ok(catchAt >= 0, 'connectPile 缺少失败清理 catch 块');
  const catchBlock = connectFn.slice(catchAt);
  const revokeAt = catchBlock.indexOf('grant.revoke();');
  const disconnectAt = catchBlock.indexOf('await transport.disconnect().catch(() => {});');
  const throwAt = catchBlock.indexOf('throw error;');
  assert.ok(revokeAt >= 0, 'catch 块缺少 grant.revoke()');
  assert.ok(disconnectAt > revokeAt, 'catch 块必须先撤销授权再断开链路');
  assert.ok(throwAt > disconnectAt, 'catch 块必须在清理后重新抛出原始错误');
});
