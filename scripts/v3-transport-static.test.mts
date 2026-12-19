/**
 * Issue #22 · WP-B 三代 V3 传输 + 只读材料 + 内存存储/4 处擦除 + 双层脱敏 静态/单测。
 *
 * 覆盖：
 * 1. 只读材料服务：请求路径集合 ⊆ 只读白名单（+ getAuthData 精确豁免），零写/删/分享/激活/应急
 *    接口；survey 绝不含材料明文；FIFO 一次性消费；失败/IFAA 拦截仍写 survey；节点节流防重；
 * 2. 拓扑记录-断开-回退编排：未知特征 → 记录真实拓扑 + 立即 disconnect + 不发 Auth0/RKE；
 *    R2（DS/GB）绝不建连/发 RKE；R7 单帧超 negotiatedMtu-3 记 mtuTooSmall 后断开回退；
 *    成功路径（MockV3Car 端到端）Auth0/Auth1/RKE 全绿且 finally 断开；
 * 3. 4 处擦除：V3Session.close() + 队列 reset() + clearBleDiag()；
 * 4. 负向隐私（JS + Kotlin 静态）：真实 V3 token 布局裸 hex 与 V3 密钥键名全擦；
 * 5. 原生 Kotlin 桥接/传输静态门禁。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { concat, fromHex, toHex } from '../packages/protocol/src/bytes.ts';
import { packV3Message } from '../packages/protocol/src/ble-v3-codec.ts';
import { MockV3Car } from '../packages/protocol/src/ble-v3-mock-car.ts';
import { RkeAction } from '../packages/protocol/src/ble-v3-types.ts';
import type { TimeoutScheduler } from '../packages/protocol/src/timers.ts';
import { createRedactor } from '../packages/protocol/src/diagnostic-log.ts';
import type { GattTopology } from '../apps/mobile/src/core/ble-v3-transport-types.ts';
import {
  V3MtuTooSmallError,
  createV3NativeTransport,
  createV3Peripheral,
  frameFitsNegotiatedMtu,
  toLinkSurveyServices,
  type V3BleBridge,
  type V3TransportLike,
} from '../apps/mobile/src/core/ble-v3-transport.ts';
import {
  V3_ERASE_REASONS,
  __resetV3MemoryForTest,
  __setV3MemoryDepsForTest,
  addV3ResetListener,
  hasV3AuthData,
  peekV3KeyId,
  peekV3Mac,
  putV3Materials,
  registerV3Session,
  resetV3Materials,
  takeV3AuthData,
  v3MemoryStats,
} from '../apps/mobile/src/core/ble-v3-memory.ts';
import {
  V3_ALLOWED_PATH_SUFFIXES,
  V3_READONLY_PATHS,
  __resetV3ProbeThrottleForTest,
  createV3MaterialService,
  probeV3CloudKey,
} from '../apps/mobile/src/core/ble-v3-material-service.ts';
import {
  V3_RKE_ACTION_BY_COMMAND,
  attemptV3Control,
  probeV3Topology,
  v3RkeActionForCommand,
} from '../apps/mobile/src/core/ble-v3-control.ts';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const MOBILE = join(ROOT, 'apps/mobile');
const readMobile = (rel: string): string => readFileSync(join(MOBILE, rel), 'utf8');
const readSrc = (rel: string): string => readFileSync(join(ROOT, rel), 'utf8');

const VIN = 'LSVAA00000000001';
const KEY_ID = 'ab'.repeat(16);
const MAC = 'AA:BB:CC:DD:EE:FF';
const AUTH_1 = '01'.repeat(56);
const AUTH_2 = '02'.repeat(56);
const TOKEN_BYTES = concat(
  new Uint8Array(8).fill(0x33),
  new Uint8Array(16).fill(0x22),
  new Uint8Array(32).fill(0x11),
  new Uint8Array(10).fill(0x44),
);
const TOKEN_HEX = toHex(TOKEN_BYTES);

class ManualScheduler implements TimeoutScheduler {
  #now = 0;
  #seq = 0;
  #timers = new Map<number, { due: number; run: () => void }>();
  schedule(delayMs: number, run: () => void): () => void {
    const id = ++this.#seq;
    this.#timers.set(id, { due: this.#now + delayMs, run });
    return () => {
      this.#timers.delete(id);
    };
  }
  advance(ms: number): void {
    this.#now += ms;
    let progressed = true;
    while (progressed) {
      progressed = false;
      for (const [id, timer] of [...this.#timers]) {
        if (timer.due <= this.#now) {
          this.#timers.delete(id);
          timer.run();
          progressed = true;
        }
      }
    }
  }
}

class FixedRandom {
  nextUint32(): number {
    return 0x11223344;
  }
}

const UNKNOWN_TOPOLOGY: GattTopology = {
  services: [
    {
      service: '0000aaaa-1111-2222-3333-444444444444',
      characteristics: [
        { uuid: '0000bbbb-1111-2222-3333-444444444444', handle: 7, properties: ['WRITE', 'WRITE_NO_RESPONSE'] },
        { uuid: '0000cccc-1111-2222-3333-444444444444', handle: 9, properties: ['INDICATE'] },
      ],
    },
  ],
  negotiatedMtu: 247,
  cccd: 'indicate',
};

function makeMockTransport(opts: {
  matched: boolean;
  topology: GattTopology;
  failConnect?: Error;
  car?: MockV3Car;
}) {
  const writes: string[] = [];
  let connects = 0;
  let disconnects = 0;
  const topology = opts.topology;
  const transport: V3TransportLike = {
    get matched(): boolean {
      return opts.matched;
    },
    get topology(): GattTopology | null {
      return topology;
    },
    async connect(): Promise<void> {
      connects += 1;
      if (opts.failConnect) throw opts.failConnect;
    },
    async write(hex: string): Promise<void> {
      writes.push(hex);
      if (opts.car) await opts.car.write(fromHex(hex));
    },
    onData(cb: (hex: string) => void): () => void {
      if (opts.car) {
        return opts.car.onData((bytes) => cb(toHex(bytes)));
      }
      return () => {};
    },
    async dumpServices(): Promise<GattTopology> {
      return topology;
    },
    async disconnect(): Promise<void> {
      disconnects += 1;
      if (opts.car) opts.car.disconnect();
    },
  };
  return {
    transport,
    writes,
    get connects(): number {
      return connects;
    },
    get disconnects(): number {
      return disconnects;
    },
  };
}

// ── 1. 只读材料服务：路径白名单 + 脱敏 survey + 一次性消费 + 节流 ───────────────

test('材料服务只调只读白名单路径（含 getAuthData），零写/删/分享/激活/应急接口', async () => {
  __resetV3MemoryForTest();
  __resetV3ProbeThrottleForTest();
  const requested: string[] = [];
  const call = async (path: string, body?: unknown): Promise<unknown> => {
    requested.push(path);
    void body;
    if (path.endsWith('getKeyInfoList')) return { keyList: [{ keyId: KEY_ID }] };
    if (path.endsWith('keyListByProtocol')) return { list: [] };
    if (path.endsWith('getKeyInfo')) return { keyId: KEY_ID, status: 1 };
    if (path.endsWith('card-info/own')) return { cardList: [{ cardNo: 'CARD-NO-X' }] };
    if (path.endsWith('getBleInfo')) return { macAddress: MAC, name: 'BLE' };
    if (path.endsWith('getAuthData')) {
      return {
        keyId: KEY_ID,
        authDataList: [
          { sortId: 2, authData: AUTH_2 },
          { sortId: 1, authData: AUTH_1 },
        ],
      };
    }
    throw new Error(`unexpected path ${path}`);
  };
  const recorded: unknown[] = [];
  const probe = await probeV3CloudKey({
    vin: VIN,
    call,
    hash: (v) => `h${v.length}`.padEnd(8, '0').slice(0, 8),
    now: () => 1000,
    minIntervalMs: 60_000,
    recordSurvey: (vin, survey) => recorded.push({ vin, survey }),
  });
  assert.ok(probe);
  assert.equal(probe.skipped, false);
  const survey = probe.survey;
  assert.equal(survey.keyIdHit, true);
  assert.equal(survey.authDataCount, 2);
  assert.equal(recorded.length, 1);

  // 请求路径集合 ⊆ 只读白名单（后缀精确匹配）。
  const allowedPaths = new Set<string>(Object.values(V3_READONLY_PATHS));
  for (const path of requested) {
    assert.ok(allowedPaths.has(path), `出现白名单外路径：${path}`);
    assert.ok(
      V3_ALLOWED_PATH_SUFFIXES.some((suffix) => path.endsWith(suffix)),
      `路径后缀不在白名单：${path}`,
    );
  }
  const requestedNames = new Set(requested.map((p) => p.split('/').pop()));
  assert.ok(requestedNames.has('getKeyInfoList'));
  assert.ok(requestedNames.has('getAuthData'));
  assert.ok(requestedNames.has('getBleInfo'));
  for (const forbidden of ['createKey', 'deleteKey', 'shareKey', 'activate', 'create', 'getEmergencyAuthData']) {
    assert.ok(!requested.some((p) => p.includes(forbidden)), `出现写/应急接口：${forbidden}`);
  }

  // survey 绝不含材料明文/原值。
  const surveyJson = JSON.stringify(survey);
  for (const secret of [KEY_ID, MAC, AUTH_1, AUTH_2, VIN, 'CARD-NO-X']) {
    assert.ok(!surveyJson.includes(secret), 'survey 泄漏材料/标识明文');
  }
  const authStep = survey.steps.find((s) => s.api === 'getAuthData');
  assert.ok(authStep);
  assert.equal(authStep.status, 'ok');
  assert.equal(authStep.keyIdLen, KEY_ID.length);
  assert.match(String(authStep.keyIdHash), /^[0-9a-f]{8}$/);
  assert.equal(authStep.count, 2);
  const listStep = survey.steps.find((s) => s.api === 'getKeyInfoList');
  assert.ok(listStep && listStep.status === 'ok');
  assert.equal(listStep.keyIdLen, KEY_ID.length);

  // 内存态：mac/keyId 可读，凭证 FIFO 一次性消费（sortId 升序，取走即删）。
  assert.equal(peekV3Mac(VIN), MAC);
  assert.equal(peekV3KeyId(VIN), KEY_ID);
  assert.equal(hasV3AuthData(VIN), true);
  assert.equal(takeV3AuthData(VIN)?.authData, AUTH_1);
  assert.equal(takeV3AuthData(VIN)?.authData, AUTH_2);
  assert.equal(takeV3AuthData(VIN), null);
  assert.equal(hasV3AuthData(VIN), false);

  // 节点节流：同 vin 窗口内不重复请求。
  const before = requested.length;
  const second = await probeV3CloudKey({
    vin: VIN,
    call,
    hash: (v) => v,
    now: () => 2000,
    minIntervalMs: 60_000,
    recordSurvey: () => {},
  });
  assert.ok(second && second.skipped === true);
  assert.equal(requested.length, before, '节流窗口内不应重复请求');

  // 4 处擦除之一（exp_v3_off）复位节流与材料。
  resetV3Materials('exp_v3_off');
  assert.equal(peekV3Mac(VIN), undefined);
  assert.equal(v3MemoryStats().tokens, 0);
  const third = await probeV3CloudKey({
    vin: VIN,
    call,
    hash: (v) => v,
    now: () => 3000,
    minIntervalMs: 60_000,
    recordSurvey: () => {},
  });
  assert.ok(third && third.skipped === false);
  assert.ok(requested.length > before, '擦除后节流应复位');
});

test('材料服务：IFAA 拦截/业务错误仍写 V3CloudKeySurvey（status=blocked/error，无材料）', async () => {
  __resetV3MemoryForTest();
  __resetV3ProbeThrottleForTest();
  const blockedCall = async (): Promise<unknown> => {
    const error = new Error('ifaa required') as Error & { code?: number; desc?: string };
    error.code = 11090002;
    error.desc = 'ifaaRequest required';
    throw error;
  };
  const recordedBlocked: unknown[] = [];
  const blocked = await probeV3CloudKey({
    vin: VIN,
    call: blockedCall,
    hash: (v) => v,
    now: () => 100,
    minIntervalMs: 0,
    recordSurvey: (_vin, survey) => recordedBlocked.push(survey),
  });
  assert.ok(blocked);
  assert.equal(blocked.survey.keyIdHit, false);
  assert.equal(recordedBlocked.length, 1);
  assert.ok(blocked.survey.steps.length >= 3);
  for (const step of blocked.survey.steps) assert.equal(step.status, 'blocked');
  assert.equal(hasV3AuthData(VIN), false);

  __resetV3ProbeThrottleForTest();
  const errorCall = async (): Promise<unknown> => {
    const error = new Error('boom') as Error & { code?: number };
    error.code = 50001;
    throw error;
  };
  const recordedError: unknown[] = [];
  const errored = await probeV3CloudKey({
    vin: VIN,
    call: errorCall,
    hash: (v) => v,
    now: () => 200,
    minIntervalMs: 0,
    recordSurvey: (_vin, survey) => recordedError.push(survey),
  });
  assert.ok(errored);
  assert.equal(recordedError.length, 1);
  for (const step of errored.survey.steps) {
    assert.equal(step.status, 'error');
    assert.equal(step.code, 50001);
  }
});

test('材料服务源码：只读白名单路径字面量，零写/删/分享/激活/应急接口字面量', () => {
  const src = readMobile('src/core/ble-v3-material-service.ts');
  const paths = new Set(src.match(/\/xp-smart-digital-key-boot\/[A-Za-z0-9/_-]+/g) ?? []);
  assert.deepEqual([...paths].sort(), [...new Set(Object.values(V3_READONLY_PATHS).filter((p) => p.includes('xp-smart-digital-key-boot')))].sort());
  for (const forbidden of [
    'createKey',
    'deleteKey',
    'shareKey',
    'ble/activate',
    'ble/create',
    'getEmergencyAuthData',
    'getXpKeyAuthData',
    'getVerifyCode',
  ]) {
    assert.ok(!src.includes(forbidden), `材料服务出现禁止字面量：${forbidden}`);
  }
  assert.ok(!/\bactivate\b/.test(src), '材料服务出现 activate');
  assert.ok(!/\bcreate\b/.test(src), '材料服务出现 create 端点词');
  // 只读服务不落盘、不自行组网。
  assert.doesNotMatch(src, /storageSet|storageGet|AsyncStorage|localStorage|writeFile|fetch\(/);
});

// ── 2. 拓扑记录-断开-回退 / R2 / R7 / 端到端成功 ───────────────────────────────

test('拓扑自发现：未知特征 → 记录真实拓扑 + 立即断开回退，且不发 Auth0/RKE', async () => {
  __resetV3MemoryForTest();
  putV3Materials(VIN, { keyId: KEY_ID, macAddress: MAC, authDataList: [{ sortId: 1, authData: AUTH_1 }] });
  const mock = makeMockTransport({ matched: false, topology: UNKNOWN_TOPOLOGY });
  const probe = await probeV3Topology(
    { createTransport: () => mock.transport, now: () => 1000 },
    MAC,
  );
  assert.equal(probe.found, true);
  assert.equal(probe.matched, false);
  assert.equal(probe.fallbackReason, 'preset_not_found');
  assert.equal(mock.connects, 1);
  assert.equal(mock.disconnects, 1);
  assert.equal(mock.writes.length, 0, '只读拓扑探测绝不写帧');
  assert.equal(probe.survey.found, true);
  assert.equal(probe.survey.mtu, 247);
  assert.equal(probe.survey.cccd, 'indicate');
  assert.equal(probe.survey.fallbackReason, 'preset_not_found');
  assert.equal(probe.survey.services?.[0]?.uuid, UNKNOWN_TOPOLOGY.services[0].service);
  assert.deepEqual(probe.survey.services?.[0]?.chars[0]?.props, ['WRITE', 'WRITE_NO_RESPONSE']);

  // best-effort 控车：未命中预设 → 记录拓扑 + 立即断开 + 不发任何 Auth0/RKE 帧。
  const recorded: unknown[] = [];
  const mock2 = makeMockTransport({ matched: false, topology: UNKNOWN_TOPOLOGY });
  const result = await attemptV3Control(
    {
      createTransport: () => mock2.transport,
      now: () => 2000,
      random: new FixedRandom(),
      scheduler: new ManualScheduler(),
      recordSurvey: (_vin, survey) => recorded.push(survey),
    },
    { vin: VIN, typeCode: 'FC', mac: MAC, action: RkeAction.CAR_CTRL_UNLOCK },
  );
  assert.equal(result.ok, false);
  assert.equal(result.fallbackReason, 'preset_not_found');
  assert.equal(mock2.writes.length, 0, '未命中预设绝不发 Auth0/RKE');
  assert.equal(mock2.disconnects, 1, '失败后必须立即断开');
  assert.equal(recorded.length, 1);
  assert.equal(result.survey.services?.[0]?.uuid, UNKNOWN_TOPOLOGY.services[0].service);
  // 未命中预设不消费凭证。
  assert.equal(hasV3AuthData(VIN), true);
});

test('R2：DS/GB（v3ControlSupported=false）绝不建连、绝不发 RKE', async () => {
  __resetV3MemoryForTest();
  for (const typeCode of ['DS', 'GB']) {
    putV3Materials(VIN, { keyId: KEY_ID, macAddress: MAC, authDataList: [{ sortId: 1, authData: AUTH_1 }] });
    let factoryCalls = 0;
    const result = await attemptV3Control(
      {
        createTransport: () => {
          factoryCalls += 1;
          return makeMockTransport({ matched: true, topology: UNKNOWN_TOPOLOGY }).transport;
        },
        now: () => 100,
        random: new FixedRandom(),
        scheduler: new ManualScheduler(),
      },
      { vin: VIN, typeCode, mac: MAC, action: RkeAction.CAR_CTRL_UNLOCK },
    );
    assert.equal(result.ok, false, `${typeCode} 不得控车成功`);
    assert.equal(result.skipped, true, `${typeCode} 应跳过`);
    assert.equal(result.fallbackReason, 'control_unsupported');
    assert.equal(factoryCalls, 0, `${typeCode} 不得创建传输/建连`);
    assert.equal(result.survey.fallbackReason, 'control_unsupported');
    assert.equal(hasV3AuthData(VIN), true, `${typeCode} 不得消费凭证`);
  }
});

test('R7：单帧超 negotiatedMtu-3 → mtuTooSmall 记录后断开回退（绝不盲截断/不写帧）', async () => {
  __resetV3MemoryForTest();
  putV3Materials(VIN, { keyId: KEY_ID, macAddress: MAC, authDataList: [{ sortId: 1, authData: TOKEN_HEX }] });
  const tinyMtuTopology: GattTopology = {
    services: UNKNOWN_TOPOLOGY.services,
    negotiatedMtu: 23,
    cccd: 'indicate',
  };
  const mock = makeMockTransport({ matched: true, topology: tinyMtuTopology });
  const scheduler = new ManualScheduler();
  const result = await attemptV3Control(
    {
      createTransport: () => mock.transport,
      now: () => 500,
      random: new FixedRandom(),
      scheduler,
    },
    { vin: VIN, typeCode: 'FC', mac: MAC, action: RkeAction.CAR_CTRL_UNLOCK },
  );
  assert.equal(result.ok, false);
  assert.equal(result.fallbackReason, 'mtu_too_small');
  assert.equal(result.survey.mtuTooSmall, true);
  assert.equal(result.survey.mtu, 23);
  assert.equal(mock.writes.length, 0, '超限帧绝不能写出');
  assert.equal(mock.disconnects, 1, '超限后必须立即断开');
  assert.ok(result.survey.phases && result.survey.phases.length > 0);
});

test('best-effort 成功路径（MockV3Car 端到端）：Auth0/Auth1/RKE 全绿且 finally 断开', async () => {
  __resetV3MemoryForTest();
  putV3Materials(VIN, { keyId: KEY_ID, macAddress: MAC, authDataList: [{ sortId: 1, authData: TOKEN_HEX }] });
  const car = new MockV3Car({ token: TOKEN_HEX, r1: 0x55667788 });
  const matchedTopology: GattTopology = {
    services: UNKNOWN_TOPOLOGY.services,
    negotiatedMtu: 247,
    cccd: 'indicate',
  };
  const mock = makeMockTransport({ matched: true, topology: matchedTopology, car });
  const scheduler = new ManualScheduler();
  const result = await attemptV3Control(
    {
      createTransport: () => mock.transport,
      now: () => 1000,
      random: new FixedRandom(),
      scheduler,
    },
    { vin: VIN, typeCode: 'FC', mac: MAC, action: RkeAction.CAR_CTRL_UNLOCK },
  );
  assert.equal(result.ok, true);
  assert.equal(result.fallbackReason, undefined);
  assert.equal(mock.disconnects, 1);
  assert.ok(mock.writes.length >= 3, '应发出 Auth0/Auth1/RKE 三帧');
  const stages = (result.survey.phases ?? []).map((p) => `${p.stage}:${p.status}`);
  assert.deepEqual(stages, ['auth0:ok', 'auth1:ok', 'rke:ok']);
  assert.equal(result.survey.found, true);
  assert.equal(result.survey.mtu, 247);
  assert.equal(hasV3AuthData(VIN), false, '一次性凭证消费即出队');
  // 车辆收到 RKE 后模拟器不保留材料。
  assert.equal(JSON.stringify(result.survey).includes(TOKEN_HEX), false);
});

test('指令映射只覆盖单次手动控车（解锁/锁车/车窗/尾门）', () => {
  assert.equal(v3RkeActionForCommand('door.unlock'), RkeAction.CAR_CTRL_UNLOCK);
  assert.equal(v3RkeActionForCommand('door.lock'), RkeAction.CAR_CTRL_LOCK);
  assert.equal(v3RkeActionForCommand('window.down'), RkeAction.CAR_CTRL_OPEN_WINDOW);
  assert.equal(v3RkeActionForCommand('window.up'), RkeAction.CAR_CTRL_CLOSE_WINDOW);
  assert.equal(v3RkeActionForCommand('trunk.open'), RkeAction.CAR_CTRL_UNLOCK_TRUNK);
  assert.equal(v3RkeActionForCommand('trunk.close'), RkeAction.CAR_CTRL_CLOSE_TRUNK);
  assert.equal(v3RkeActionForCommand('hvac.on'), undefined);
  assert.equal(v3RkeActionForCommand('summon'), undefined);
  assert.equal(Object.keys(V3_RKE_ACTION_BY_COMMAND).length, 6);
});

test('传输适配器：hex 收发 + MTU 门禁 + unpackV3Message 校验 + 按 mac 过滤', async () => {
  const written: string[] = [];
  const disconnected: string[] = [];
  const listeners = new Set<(mac: string, hex: string) => void>();
  const topology: GattTopology = { services: [], negotiatedMtu: 30, cccd: 'indicate' };
  const bridge: V3BleBridge = {
    async connectV3(opts) {
      return { matched: true, topology: { ...topology, negotiatedMtu: opts.mac ? 30 : 30 } };
    },
    async write(mac, hex) {
      written.push(`${mac}:${hex}`);
    },
    async disconnect(mac) {
      disconnected.push(mac);
    },
    async dumpV3Topology() {
      return topology;
    },
    onData(cb) {
      listeners.add(cb);
      return () => listeners.delete(cb);
    },
  };
  const transport = createV3NativeTransport(bridge);
  await transport.connect({ mac: MAC.toLowerCase(), timeoutMs: 1000 });
  assert.equal(transport.matched, true);
  assert.equal(transport.topology?.negotiatedMtu, 30);
  assert.equal(frameFitsNegotiatedMtu(27, 30), true);
  assert.equal(frameFitsNegotiatedMtu(28, 30), false);

  // 合法帧（<= 30-3=27B）可写。
  const payload = new Uint8Array(5).fill(0x01);
  const frame = packV3Message(1, payload);
  assert.equal(frame.length, 9);
  await transport.write(toHex(frame));
  assert.equal(written.length, 1);
  assert.ok(written[0].startsWith(`${MAC}:`));

  // 超 MTU 的 hex 直接拒绝（V3MtuTooSmallError），不落到 native write。
  const big = new Uint8Array(28).fill(0x02);
  await assert.rejects(() => transport.write(toHex(big)), V3MtuTooSmallError);

  // onData 只派发当前 mac，且经 unpackV3Message 校验（坏帧/半帧丢弃）。
  const peripheral = createV3Peripheral(transport);
  const received: Uint8Array[] = [];
  const off = peripheral.onData((bytes) => received.push(bytes));
  for (const listener of listeners) {
    listener('11:22:33:44:55:66', toHex(frame)); // 其它 mac → 丢弃
    listener(MAC, 'zz-not-hex');
    listener(MAC, '0102'); // 半帧 → 丢弃
    listener(MAC, toHex(frame));
  }
  off();
  assert.equal(received.length, 1);
  assert.equal(toHex(received[0]), toHex(frame));

  // peripheral.write 做 bytes → hex。
  const beforeWrites = written.length;
  await peripheral.write(frame);
  assert.equal(written.length, beforeWrites + 1);
  await peripheral.write(new Uint8Array(28).fill(0x02)).catch((error) => {
    assert.ok(error instanceof V3MtuTooSmallError);
  });

  await transport.disconnect();
  assert.deepEqual(disconnected, [MAC]);
  assert.deepEqual(toLinkSurveyServices(UNKNOWN_TOPOLOGY).length, 1);
});

// ── 3. 4 处擦除 ────────────────────────────────────────────────────────────

test('4 处擦除：V3Session.close() + 队列 reset() + clearBleDiag()，幂等且挂载点齐全', () => {
  __resetV3MemoryForTest();
  assert.deepEqual([...V3_ERASE_REASONS], [
    'logout',
    'clear_health_snapshots',
    'set_active_vehicle_null',
    'exp_v3_off',
  ]);
  let sessionClosed = 0;
  let bleDiagCleared = 0;
  let listenerCalls = 0;
  __setV3MemoryDepsForTest({
    clearBleDiag: () => {
      bleDiagCleared += 1;
    },
  });
  putV3Materials(VIN, {
    keyId: KEY_ID,
    macAddress: MAC,
    authDataList: [
      { sortId: 1, authData: AUTH_1 },
      { sortId: 2, authData: AUTH_2 },
    ],
  });
  registerV3Session({
    close: () => {
      sessionClosed += 1;
    },
  });
  const off = addV3ResetListener(() => {
    listenerCalls += 1;
  });
  assert.equal(v3MemoryStats().hasSession, true);
  assert.equal(v3MemoryStats().tokens, 2);

  resetV3Materials('logout');
  assert.equal(sessionClosed, 1, '擦除必须先 close 会话（协议层 fill(0)）');
  assert.equal(bleDiagCleared, 1, '擦除必须清原生 BLE 诊断环');
  assert.equal(listenerCalls, 1, '擦除必须复位节流等监听器');
  assert.equal(v3MemoryStats().buckets, 0);
  assert.equal(v3MemoryStats().tokens, 0);
  assert.equal(v3MemoryStats().hasSession, false);
  assert.equal(takeV3AuthData(VIN), null);
  assert.equal(peekV3Mac(VIN), undefined);
  assert.equal(peekV3KeyId(VIN), undefined);

  // 幂等：再擦一次不抛、不再 close 已清会话。
  resetV3Materials('clear_health_snapshots');
  assert.equal(sessionClosed, 1);
  assert.equal(bleDiagCleared, 2);
  off();

  // 挂载点：command-runner 在 expV3 OFF / 切车时调用 resetV3Materials；runtime 导出给 WP-C。
  const runner = readMobile('src/ui/command-runner.ts');
  assert.ok(runner.includes("resetV3Materials('exp_v3_off')"), '缺少三代开关 OFF 擦除挂载');
  assert.ok(runner.includes('resetV3Materials('), '缺少 command-runner 擦除调用');
  const runtime = readMobile('src/core/ble-v3-runtime.ts');
  assert.match(runtime, /export \{ resetV3Materials \}/, 'runtime 未导出 resetV3Materials 供 WP-C 接线');
  const memory = readMobile('src/core/ble-v3-memory.ts');
  assert.match(memory, /export function resetV3Materials\(/);
  // 材料绝不落盘：内存模块/编排/材料服务不得出现持久化写 API。
  for (const rel of [
    'src/core/ble-v3-memory.ts',
    'src/core/ble-v3-material-service.ts',
    'src/core/ble-v3-control.ts',
    'src/core/ble-v3-transport.ts',
  ]) {
    const src = readMobile(rel);
    assert.doesNotMatch(src, /storageSet|storageGet|AsyncStorage|localStorage|writeFile/, `${rel} 不得持久化 V3 材料`);
  }
});

// ── 4. 负向隐私（JS + Kotlin 静态/源码口径）────────────────────────────────

test('双层脱敏：JS redactor 对真实 V3 token 布局裸 hex 与密钥键名 0 命中', () => {
  const redactor = createRedactor('salt-v3-negative');
  const scrubbed = redactor.text(
    `raw=${TOKEN_HEX} authKey=${'11'.repeat(32)} sessionKey=${'ab'.repeat(256)} ` +
      `hmacKey=${'cd'.repeat(16)} keyId=${'22'.repeat(16)} authData=${'ef'.repeat(56)}`,
  );
  const tokenHex = TOKEN_HEX.toLowerCase();
  assert.ok(!scrubbed.toLowerCase().includes(tokenHex));
  for (const part of [TOKEN_BYTES.slice(0, 8), TOKEN_BYTES.slice(8, 24), TOKEN_BYTES.slice(24, 56), TOKEN_BYTES.slice(56)]) {
    assert.ok(!scrubbed.toLowerCase().includes(toHex(part)), 'V3 token 子段泄漏');
  }
  for (const raw of ['11'.repeat(32), 'ab'.repeat(256), 'cd'.repeat(16), '22'.repeat(16), 'ef'.repeat(56)]) {
    assert.ok(!scrubbed.includes(raw), 'V3 密钥键值泄漏');
  }
  for (const key of ['authKey', 'sessionKey', 'hmacKey', 'keyId', 'authData']) {
    assert.ok(scrubbed.includes(`${key}=***`), `${key} 未擦成 ***`);
  }
  // 报告字段 keyIdLen/keyIdHash 不被误擦。
  const report = redactor.text('cloudkey getAuthData status=ok keyIdLen=16 keyIdHash=abcdef12 count=3');
  assert.ok(report.includes('keyIdLen=16'));
  assert.ok(report.includes('keyIdHash=abcdef12'));
});

test('双层脱敏：Kotlin LogScrubber 已补 authKey/sessionKey/hmacKey/keyId 与 ≥56B 裸 hex 规则', () => {
  const kotlin = readSrc(
    'apps/mobile/android/app/src/main/java/com/logiconsole/xpcarinfo/bridge/LogScrubber.kt',
  );
  for (const key of ['authKey', 'sessionKey', 'hmacKey', 'keyId']) {
    assert.ok(kotlin.includes(`"${key}"`), `LogScrubber 缺少敏感键 ${key}`);
  }
  assert.match(kotlin, /\{112,\}/, 'LogScrubber 缺少 ≥112 hex（56B）裸 token 规则');
  assert.ok(kotlin.includes('v3token:***'), 'LogScrubber 缺少 v3token 擦除标记');
  // JS 侧同口径。
  const js = readSrc('packages/protocol/src/diagnostic-log.ts');
  for (const key of ['authKey', 'sessionKey', 'hmacKey', 'keyId']) {
    assert.ok(js.includes(`'${key}'`), `diagnostic-log 缺少敏感键 ${key}`);
  }
  assert.match(js, /\{112,\}/, 'diagnostic-log 缺少 ≥112 hex 裸 token 规则');
  assert.ok(js.includes('v3token:***'));
  // Kotlin JVM 负向单测必须存在（gradle testDebugUnitTest 执行）。
  const kotlinTest = 'android/app/src/test/java/com/logiconsole/xpcarinfo/bridge/BleV3BridgeTest.kt';
  assert.ok(existsSync(join(MOBILE, kotlinTest)), '缺少 BleV3BridgeTest.kt');
  const testSrc = readMobile(kotlinTest);
  assert.ok(testSrc.includes('LogScrubber.scrubLine'), 'Kotlin 负向脱敏用例未调用 LogScrubber.scrubLine');
  assert.ok(testSrc.includes('v3token:***'), 'Kotlin 负向脱敏用例未断言 v3token:***');
});

// ── 5. 原生 Kotlin 桥接/传输静态门禁 ─────────────────────────────────────────

test('原生桥：复用 GATT 栈（connectV3/dumpV3Topology）+ 拓扑记录-断开 + R7 MTU 守卫', () => {
  const bridge = readSrc(
    'apps/mobile/android/app/src/main/java/com/logiconsole/xpcarinfo/bridge/BleV3Bridge.kt',
  );
  for (const token of ['frameFitsMtu', 'maxWritePayload', 'propertiesToNames', 'buildTopology', 'hexToBytes', 'bytesToHex']) {
    assert.ok(bridge.includes(token), `BleV3Bridge 缺少 ${token}`);
  }
  const moduleSrc = readSrc(
    'apps/mobile/android/app/src/main/java/com/logiconsole/xpcarinfo/bridge/XpengBleModule.kt',
  );
  assert.match(moduleSrc, /@ReactMethod fun connectV3\(/);
  assert.match(moduleSrc, /@ReactMethod fun dumpV3Topology\(/);
  assert.match(moduleSrc, /private fun onV3ServicesDiscovered\(g: BluetoothGatt\)/);
  assert.match(moduleSrc, /logBleDiag\("gatt services=\$servicesSummary mtu=\$negotiatedMtu cccd=\$cccdKind"\)/);
  assert.match(moduleSrc, /close\("V3 topology recorded \(preset not found\)"\)/);
  assert.match(moduleSrc, /BleV3Bridge\.frameFitsMtu\(bytes\.size, link\.negotiatedMtu\)/);
  assert.match(moduleSrc, /if \(v3Discover\) \{ onV3ServicesDiscovered\(g\); return@post \}/);
  assert.match(moduleSrc, /if \(v3Discover\) p\?\.resolve\(buildV3Result\(g, matched = true\)\) else p\?\.resolve\(null\)/);
  // 拓扑回传字段与 GattTopology 契约对齐。
  for (const field of ['"matched"', '"topology"', '"services"', '"service"', '"characteristics"', '"negotiatedMtu"', '"cccd"', '"properties"']) {
    assert.ok(moduleSrc.includes(field), `XpengBleModule 拓扑回传缺少字段 ${field}`);
  }
});
