/**
 * 定时任务三档安全闸与绑桩私桩封装单测（Issue #62）。
 *
 * 覆盖：三档策略 × 风险级别 × 模式的完整矩阵、永久红线、绑桩 pile low/未绑拒、
 * ScheduleGrant 全量绑定校验（过期/错 uid/错 vin/错 epoch/参数漂移/单次消费/撤销）、
 * human 与 agent 通道零回归、schedule BLE 渠道出口，以及 runPileCommand 的
 * 成功 / 7f03 01 拒绝 / E_BUSY / 缺权限 / 超时必 disconnect / 未绑 MAC 拒。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { fromHex, toHex } from '../packages/protocol/src/bytes.ts';
import { createRedactor } from '../packages/protocol/src/diagnostic-log.ts';
import {
  __resetScheduleStoreForTest,
  __setScheduleStoreDepsForTest,
  appendScheduleLog,
} from '../apps/mobile/src/core/schedule-store.ts';
import type { ScheduleRunLog } from '../packages/protocol/src/schedule-contracts.ts';
import { buildPileCommandFrame } from '../packages/protocol/src/pile-frame.ts';
import { START_CHARGE_FRAME, STOP_CHARGE_FRAME } from '../packages/protocol/src/pile-session.ts';
import {
  ControlGateError,
  SENSITIVE_COMMAND_IDS,
  assertControlAllowed,
  authorizedBleWrite,
  beginBleOperation,
  classifyCommandRisk,
  classifyScheduleRisk,
  consumeControlAuth,
  issueConfirmationTicket,
  issueScheduleGrant,
  performBleWrite,
  resetControlGate,
  revokeAllScheduleGrants,
  revokeScheduleGrant,
  revokeScheduleGrants,
  runBleOperationFrames,
  writeBleOperationFrame,
} from '../packages/protocol/src/ai-control-gate.ts';
import type { IssueScheduleGrantInput } from '../packages/protocol/src/ai-control-gate.ts';
import type { ControlAuthContext } from '../packages/protocol/src/ai-contracts.ts';
import type { ScheduleControlAuth } from '../packages/protocol/src/schedule-contracts.ts';
import type { PileEventEmitter, PileNative } from '../apps/mobile/src/core/pile.ts';

const UID = 'uid-1001';
const VIN = 'LDC61A2A1NG123456';
const OTHER_VIN = 'LDC61A2A1NG999999';
const PILE_MAC = 'AA:BB:CC:DD:EE:FF';
const OTHER_MAC = '11:22:33:44:55:66';
const BASE_TIME = 1_700_000_000_000;

const SENSITIVE_IDS = [
  'door.unlock',
  'trunk.open',
  'trunk.close',
  'window.down',
  'light.horn',
  'temp.park',
  'remote.start',
] as const;
const REDLINE_IDS = [
  'summon.start',
  'remoteView.front',
  'bleV3.rke',
  'ble-v3.write',
  'ble.v3.frame',
  'v3.charge',
] as const;
const POLICIES = ['deny', 'rules_only', 'all'] as const;
const MODES = ['rule', 'agent'] as const;

function scheduleAuth(overrides: Partial<ScheduleControlAuth> = {}): ScheduleControlAuth {
  return {
    origin: 'schedule',
    mode: 'rule',
    policy: 'all',
    uid: UID,
    vin: VIN,
    epoch: 0,
    boundPileMac: PILE_MAC,
    ...overrides,
  };
}

function grantFor(overrides: Partial<IssueScheduleGrantInput> = {}) {
  return issueScheduleGrant({
    uid: UID,
    vin: VIN,
    epoch: 0,
    commandId: 'door.unlock',
    args: {},
    mode: 'rule',
    now: 0,
    ...overrides,
  });
}

function expectGateError(fn: () => unknown, code: string, message?: RegExp): void {
  assert.throws(fn, (error: unknown) => {
    assert.ok(error instanceof ControlGateError, 'expected ControlGateError');
    assert.equal(error.code, code);
    if (message) assert.match(error.message, message);
    return true;
  });
}

async function expectAsyncGateError(fn: () => Promise<unknown>, code: string): Promise<void> {
  await assert.rejects(fn, (error: unknown) => {
    assert.ok(error instanceof ControlGateError, 'expected ControlGateError');
    assert.equal(error.code, code);
    return true;
  });
}

/** 纯 TS 假超时调度器：记录定时器并手动触发，避免真实等待。 */
function createFakeScheduler() {
  const timers: Array<{ delayMs: number; run: () => void; cancelled: boolean }> = [];
  return {
    timers,
    scheduler: {
      schedule(delayMs: number, run: () => void) {
        const timer = { delayMs, run, cancelled: false };
        timers.push(timer);
        return () => {
          timer.cancelled = true;
        };
      },
    },
    fire() {
      for (const timer of [...timers]) {
        if (!timer.cancelled) timer.run();
      }
    },
  };
}

async function waitFor(cond: () => boolean, tries = 200): Promise<void> {
  for (let i = 0; i < tries; i += 1) {
    if (cond()) return;
    await new Promise((resolve) => setImmediate(resolve));
  }
  throw new Error('waitFor timed out');
}

// 捕获的真实私桩帧（与 scripts/pile-session.test.mts 同源）。
const SESSION_A = {
  write1: '6829ff8b38ebf07e01ee6a6393',
  notify1: '692922a756036c7e01ee6a96ea',
  write2: '68503f881ae1eed841eb87ff898b1b70ae8438fc',
  notify2: '694a000a010200160f00eeee1711',
} as const;
const START_ACK = '7f03050052afa29bb27d';
const STOP_ACK = '7f040500ffffffff72c6';
const STATUS_1 = '68a51ab054710088dd';
const STATUS_2 = '68a53eb0547100096f';
const HANDSHAKE = {
  connectWrite1: fromHex(SESSION_A.write1),
  connectWrite2: fromHex(SESSION_A.write2),
};

function rejectAck(commandId: number): string {
  return toHex(
    buildPileCommandFrame(commandId, Uint8Array.from([0x01, 0x52, 0xaf, 0xa2, 0x9b]), true),
  );
}

interface FakePileEnv {
  connectCalls: string[];
  writeCalls: string[];
  disconnectCalls: string[];
  writeWithOriginCalls: number;
  writeOrigins: Array<{ mac: string; hex: string; origin: string; allowance: string | null }>;
  mode: 'success' | 'reject-start' | 'reject-stop' | 'hang';
  bridge: PileNative;
  emitter: PileEventEmitter;
  emitData(mac: string, hex: string): void;
  listenerCount(): number;
}

function createFakePileEnv(): FakePileEnv {
  const listeners = new Map<string, Set<(value: unknown) => void>>();
  const startHex = toHex(START_CHARGE_FRAME).toLowerCase();
  const stopHex = toHex(STOP_CHARGE_FRAME).toLowerCase();
  const processWrite = async (mac: string, hex: string) => {
    const lower = hex.toLowerCase();
    env.writeCalls.push(lower);
    if (env.mode === 'hang') return;
    if (lower === SESSION_A.write1.toLowerCase()) {
      env.emitData(mac, SESSION_A.notify1);
    } else if (lower === SESSION_A.write2.toLowerCase()) {
      env.emitData(mac, SESSION_A.notify2);
    } else if (lower === startHex) {
      if (env.mode === 'reject-start') {
        env.emitData(mac, rejectAck(3));
      } else {
        env.emitData(mac, START_ACK);
        env.emitData(mac, STATUS_1);
        env.emitData(mac, STATUS_2);
      }
    } else if (lower === stopHex) {
      if (env.mode === 'reject-stop') {
        env.emitData(mac, rejectAck(4));
      } else {
        env.emitData(mac, STOP_ACK);
        env.emitData(mac, STATUS_1);
        env.emitData(mac, STATUS_2);
      }
    }
  };
  const env: FakePileEnv = {
    connectCalls: [],
    writeCalls: [],
    disconnectCalls: [],
    writeWithOriginCalls: 0,
    writeOrigins: [],
    mode: 'success',
    bridge: {
      async connectProfile(mac: string) {
        env.connectCalls.push(mac);
      },
      async write(mac: string, hex: string) {
        await processWrite(mac, hex);
      },
      async writeWithOrigin(
        mac: string,
        hex: string,
        origin: string,
        allowance: string | null,
      ) {
        env.writeWithOriginCalls += 1;
        env.writeOrigins.push({ mac, hex, origin, allowance });
        await processWrite(mac, hex);
      },
      async disconnect(mac: string) {
        env.disconnectCalls.push(mac);
      },
      async dumpServices() {
        return [];
      },
    },
    emitter: {
      addListener(event, listener) {
        let set = listeners.get(event);
        if (!set) {
          set = new Set();
          listeners.set(event, set);
        }
        set.add(listener);
        return {
          remove() {
            set?.delete(listener);
          },
        };
      },
    },
    emitData(mac, hex) {
      const set = listeners.get('xpeng-ble-data');
      if (!set) return;
      for (const listener of [...set]) listener({ mac, hex });
    },
    listenerCount() {
      let count = 0;
      for (const set of listeners.values()) count += set.size;
      return count;
    },
  };
  return env;
}

const reactNativeStubUrl = `data:text/javascript,${encodeURIComponent(`
export const NativeModules = {
  XpengBle: {
    async connectProfile() {},
    async write() {},
    async disconnect() {},
    async dumpServices() { return []; },
  },
};
export class NativeEventEmitter {
  addListener() { return { remove() {} }; }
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

const pileModule = hasRegisterHooks
  ? await import('../apps/mobile/src/core/pile.ts')
  : null;

// ---------------------------------------------------------------------------
// 风险分级矩阵
// ---------------------------------------------------------------------------

test('高敏集合与 spec 对齐，且基础 classifyCommandRisk 保持原行为', () => {
  assert.deepEqual([...SENSITIVE_COMMAND_IDS].sort(), [...SENSITIVE_IDS].sort());
  assert.equal(classifyCommandRisk('status.read'), 'readonly');
  assert.equal(classifyCommandRisk('hvac.on'), 'low');
  assert.equal(classifyCommandRisk('door.unlock'), 'sensitive');
  assert.equal(classifyCommandRisk('remoteView.front'), 'sensitive');
  assert.equal(classifyCommandRisk('summon.start'), 'forbidden');
  assert.equal(classifyCommandRisk('pile.startCharging'), 'forbidden');
  assert.equal(classifyCommandRisk('pile.start'), 'forbidden');
  assert.equal(classifyCommandRisk('pile.stop'), 'forbidden');
  assert.equal(classifyCommandRisk('pile.start', { boundPileMac: PILE_MAC }), 'low');
  assert.equal(classifyCommandRisk('pile.stop', { boundPileMac: PILE_MAC, mac: PILE_MAC }), 'low');
  assert.equal(
    classifyCommandRisk('pile.start', { boundPileMac: PILE_MAC, mac: OTHER_MAC }),
    'forbidden',
  );
  assert.equal(classifyCommandRisk('bleV3.rke'), 'forbidden');
  assert.equal(classifyCommandRisk('totally.unknown'), 'forbidden');
  assert.equal(classifyCommandRisk(''), 'forbidden');
});

test('三档策略 × 模式 × 风险级别完整矩阵', () => {
  for (const policy of POLICIES) {
    for (const mode of MODES) {
      assert.equal(classifyScheduleRisk('status.read', policy, mode), 'readonly');
      assert.equal(classifyScheduleRisk('hvac.on', policy, mode), 'low');
      for (const id of SENSITIVE_IDS) {
        const expected =
          policy === 'deny'
            ? 'forbidden'
            : policy === 'rules_only' && mode === 'agent'
              ? 'forbidden'
              : 'sensitive';
        assert.equal(classifyScheduleRisk(id, policy, mode), expected, `${policy}/${mode}/${id}`);
      }
      for (const id of REDLINE_IDS) {
        assert.equal(classifyScheduleRisk(id, policy, mode), 'forbidden', `${policy}/${mode}/${id}`);
      }
      assert.equal(classifyScheduleRisk('totally.unknown', policy, mode), 'forbidden');
      assert.equal(classifyScheduleRisk('', policy, mode), 'forbidden');
      // 绑桩 pile.start/stop 在三档下均为 low；未绑/不匹配/其他 pile 指令 forbidden。
      assert.equal(
        classifyScheduleRisk('pile.start', policy, mode, { boundPileMac: PILE_MAC }),
        'low',
      );
      assert.equal(
        classifyScheduleRisk('pile.stop', policy, mode, { boundPileMac: PILE_MAC, mac: PILE_MAC }),
        'low',
      );
      assert.equal(classifyScheduleRisk('pile.start', policy, mode, {}), 'forbidden');
      assert.equal(
        classifyScheduleRisk('pile.stop', policy, mode, { boundPileMac: PILE_MAC, mac: OTHER_MAC }),
        'forbidden',
      );
      assert.equal(
        classifyScheduleRisk('pile.connect', policy, mode, { boundPileMac: PILE_MAC }),
        'forbidden',
      );
    }
  }

  // 非法/缺失策略 fail-closed 回落 deny
  assert.equal(classifyScheduleRisk('door.unlock', 'all', 'rule'), 'sensitive');
  for (const bad of ['bogus', '', 'ALL', 'RULES_ONLY', null, undefined]) {
    assert.equal(classifyScheduleRisk('door.unlock', bad, 'rule'), 'forbidden', String(bad));
  }
  // 非法模式直接 forbidden
  assert.equal(classifyScheduleRisk('hvac.on', 'all', 'bogus'), 'forbidden');
  assert.equal(classifyScheduleRisk('status.read', 'all', undefined), 'forbidden');
});

// ---------------------------------------------------------------------------
// assertControlAllowed：三档策略与永久红线
// ---------------------------------------------------------------------------

test('schedule 只读/低风险与绑桩 pile 在三档策略下均无需凭证', () => {
  resetControlGate();
  for (const policy of POLICIES) {
    for (const mode of MODES) {
      const auth = scheduleAuth({ policy, mode });
      assert.doesNotThrow(() =>
        assertControlAllowed(auth, 'status.read', VIN, 1000, { uid: UID }),
      );
      assert.doesNotThrow(() => assertControlAllowed(auth, 'hvac.on', VIN, 1000, { uid: UID }));
      assert.doesNotThrow(() =>
        assertControlAllowed(auth, 'pile.start', VIN, 1000, {
          uid: UID,
          args: { mac: PILE_MAC, action: 'start' },
        }),
      );
      assert.doesNotThrow(() =>
        assertControlAllowed(auth, 'pile.stop', VIN, 1000, {
          uid: UID,
          args: { mac: PILE_MAC, action: 'stop' },
        }),
      );
    }
  }
});

test('schedule 高敏动作：deny 全拒，rules_only 仅规则，all 规则与 AI 均需合法 grant', () => {
  for (const policy of POLICIES) {
    for (const mode of MODES) {
      resetControlGate();
      const expected =
        policy === 'deny'
          ? 'forbidden'
          : policy === 'rules_only' && mode === 'agent'
            ? 'forbidden'
            : 'ok';
      for (const id of SENSITIVE_IDS) {
        const auth = scheduleAuth({ policy, mode });
        if (expected === 'forbidden') {
          expectGateError(
            () => assertControlAllowed(auth, id, VIN, 1000, { uid: UID, args: {} }),
            'forbidden',
          );
        } else {
          expectGateError(
            () => assertControlAllowed(auth, id, VIN, 1000, { uid: UID, args: {} }),
            'confirmation_required',
          );
        }

        const grant = grantFor({ commandId: id, mode, args: {}, now: 0 });
        const authWithGrant = scheduleAuth({ policy, mode, grant });
        if (expected === 'forbidden') {
          expectGateError(
            () => assertControlAllowed(authWithGrant, id, VIN, 1000, { uid: UID, args: {} }),
            'forbidden',
          );
        } else {
          assert.doesNotThrow(() =>
            assertControlAllowed(authWithGrant, id, VIN, 1000, { uid: UID, args: {} }),
          );
        }
      }
    }
  }
});

test('永久红线：任何策略与合法 grant 下 summon/remoteView/bleV3/v3/未知指令恒 forbidden', () => {
  resetControlGate();
  const allRedline = [...REDLINE_IDS, 'totally.unknown', ''];
  for (const id of allRedline) {
    for (const policy of POLICIES) {
      for (const mode of MODES) {
        const grant = id ? grantFor({ commandId: id, mode, now: 0 }) : undefined;
        const auth = scheduleAuth({ policy, mode, grant });
        expectGateError(
          () => assertControlAllowed(auth, id, VIN, 1000, { uid: UID, args: {} }),
          'forbidden',
        );
      }
    }
  }
});

test('绑桩 pile：已绑放行、未绑/不匹配/其他 pile 指令 fail-closed 并给中文原因', () => {
  resetControlGate();
  const unbound = scheduleAuth({ policy: 'all', boundPileMac: null });
  expectGateError(
    () => assertControlAllowed(unbound, 'pile.start', VIN, 1000, { uid: UID }),
    'forbidden',
    /未绑定常用私桩/,
  );
  expectGateError(
    () => assertControlAllowed(unbound, 'pile.stop', VIN, 1000, { uid: UID }),
    'forbidden',
    /未绑定常用私桩/,
  );

  const bound = scheduleAuth({ policy: 'deny' });
  expectGateError(
    () =>
      assertControlAllowed(bound, 'pile.start', VIN, 1000, {
        uid: UID,
        mac: OTHER_MAC,
      }),
    'forbidden',
    /不匹配/,
  );
  expectGateError(
    () => assertControlAllowed(bound, 'pile.connect', VIN, 1000, { uid: UID }),
    'forbidden',
  );
  expectGateError(
    () => assertControlAllowed(bound, 'pile.startCharging', VIN, 1000, { uid: UID }),
    'forbidden',
  );
  // context 提供 boundPileMac 也可生效（绑桩信息透传）。
  const contextBound = scheduleAuth({ policy: 'deny', boundPileMac: null });
  assert.doesNotThrow(() =>
    assertControlAllowed(contextBound, 'pile.start', VIN, 1000, {
      uid: UID,
      boundPileMac: PILE_MAC,
      mac: PILE_MAC,
    }),
  );
});

// ---------------------------------------------------------------------------
// ScheduleGrant 绑定与单次消费
// ---------------------------------------------------------------------------

test('ScheduleGrant：过期/错 uid/错 vin/错 epoch/参数漂移/错动作/错模式/伪造/撤销全拒', () => {
  resetControlGate();
  const ctx = { uid: UID, args: {} };

  // 过期
  {
    const grant = grantFor({ now: 1000, ttlMs: 1000 });
    expectGateError(
      () => assertControlAllowed(scheduleAuth({ grant }), 'door.unlock', VIN, 2000, ctx),
      'confirmation_expired',
      /过期/,
    );
  }
  // 错 uid
  {
    const grant = grantFor({ uid: 'uid-other' });
    expectGateError(
      () => assertControlAllowed(scheduleAuth({ grant }), 'door.unlock', VIN, 1000, ctx),
      'confirmation_required',
      /账号不匹配/,
    );
  }
  // 错 vin
  {
    const grant = grantFor({ vin: OTHER_VIN });
    expectGateError(
      () => assertControlAllowed(scheduleAuth({ grant }), 'door.unlock', VIN, 1000, ctx),
      'confirmation_required',
      /车辆不匹配/,
    );
  }
  // 错 epoch
  {
    const grant = grantFor({ epoch: 0 });
    expectGateError(
      () =>
        assertControlAllowed(scheduleAuth({ epoch: 1, grant }), 'door.unlock', VIN, 1000, ctx),
      'confirmation_required',
      /epoch/,
    );
  }
  // 参数漂移
  {
    const grant = grantFor({ args: { level: 1 } });
    expectGateError(
      () =>
        assertControlAllowed(scheduleAuth({ grant }), 'door.unlock', VIN, 1000, {
          uid: UID,
          args: { level: 2 },
        }),
      'confirmation_required',
      /参数不匹配/,
    );
  }
  // 错动作
  {
    const grant = grantFor({ commandId: 'door.unlock' });
    expectGateError(
      () => assertControlAllowed(scheduleAuth({ grant }), 'remote.start', VIN, 1000, ctx),
      'confirmation_required',
      /动作不匹配/,
    );
  }
  // 错模式
  {
    const grant = grantFor({ mode: 'rule' });
    expectGateError(
      () =>
        assertControlAllowed(scheduleAuth({ mode: 'agent', grant }), 'door.unlock', VIN, 1000, ctx),
      'confirmation_required',
      /模式不匹配/,
    );
  }
  // 伪造 grantId（不在协议表内）
  {
    const grant = grantFor();
    expectGateError(
      () =>
        assertControlAllowed(scheduleAuth({ grant: { ...grant, grantId: 'sg_forged' } }), 'door.unlock', VIN, 1000, ctx),
      'confirmation_required',
    );
  }
  // 篡改票面 uid
  {
    const grant = grantFor();
    expectGateError(
      () =>
        assertControlAllowed(scheduleAuth({ grant: { ...grant, uid: 'uid-other' } }), 'door.unlock', VIN, 1000, ctx),
      'confirmation_required',
    );
  }
  // 发起者 uid 与目标账号不匹配
  {
    const grant = grantFor();
    expectGateError(
      () =>
        assertControlAllowed(scheduleAuth({ grant }), 'door.unlock', VIN, 1000, {
          uid: 'uid-other',
          args: {},
        }),
      'confirmation_required',
      /发起者 UID/,
    );
  }
  // 显式撤销
  {
    const grant = grantFor();
    assert.equal(revokeScheduleGrant(grant.grantId), true);
    assert.equal(revokeScheduleGrant(grant.grantId), false);
    expectGateError(
      () => assertControlAllowed(scheduleAuth({ grant }), 'door.unlock', VIN, 1000, ctx),
      'confirmation_required',
    );
  }
  // resetControlGate 清空在途凭证
  {
    const grant = grantFor();
    resetControlGate();
    expectGateError(
      () => assertControlAllowed(scheduleAuth({ grant }), 'door.unlock', VIN, 1000, ctx),
      'confirmation_required',
    );
  }
});

test('ScheduleGrant：严格单次消费，第二次即失效；consumeControlAuth 返回可信 expiresAt', () => {
  resetControlGate();
  const grant = grantFor({ now: 500, ttlMs: 10_000 });
  const auth = scheduleAuth({ grant });
  assert.doesNotThrow(() =>
    assertControlAllowed(auth, 'door.unlock', VIN, 1000, { uid: UID, args: {} }),
  );
  expectGateError(
    () => assertControlAllowed(auth, 'door.unlock', VIN, 1000, { uid: UID, args: {} }),
    'confirmation_required',
  );

  const grant2 = grantFor({ commandId: 'remote.start', now: 500, ttlMs: 10_000 });
  const result = consumeControlAuth(scheduleAuth({ grant: grant2 }), 'remote.start', VIN, 1000, {
    uid: UID,
    args: {},
  });
  assert.deepEqual(result, { expiresAt: 10_500 });
  expectGateError(
    () =>
      assertControlAllowed(scheduleAuth({ grant: grant2 }), 'remote.start', VIN, 1000, {
        uid: UID,
        args: {},
      }),
    'confirmation_required',
  );

  const low = consumeControlAuth(scheduleAuth(), 'hvac.on', VIN, 1000, { uid: UID });
  assert.deepEqual(low, { expiresAt: 61_000 });
});

test('批量撤销：按 taskId 精确撤销，revokeAllScheduleGrants 清空全部', () => {
  resetControlGate();
  const ctx = { uid: UID, args: {} };
  const g1 = grantFor({ commandId: 'door.unlock', taskId: 't1' });
  const g2 = grantFor({ commandId: 'door.unlock', taskId: 't2' });
  const g3 = grantFor({ commandId: 'remote.start', taskId: 't2' });
  assert.equal(revokeScheduleGrants({ taskId: 't1' }), 1);
  expectGateError(
    () => assertControlAllowed(scheduleAuth({ grant: g1 }), 'door.unlock', VIN, 1000, ctx),
    'confirmation_required',
  );
  assert.doesNotThrow(() =>
    assertControlAllowed(scheduleAuth({ grant: g2 }), 'door.unlock', VIN, 1000, ctx),
  );
  assert.equal(revokeAllScheduleGrants(), 1);
  expectGateError(
    () => assertControlAllowed(scheduleAuth({ grant: g3 }), 'remote.start', VIN, 1000, ctx),
    'confirmation_required',
  );
});

// ---------------------------------------------------------------------------
// human / agent 通道零回归
// ---------------------------------------------------------------------------

test('human 通道直通且行为不变（含 forbidden/未知指令）', () => {
  resetControlGate();
  assert.doesNotThrow(() =>
    assertControlAllowed({ origin: 'human' }, 'summon.start', VIN, 0),
  );
  assert.doesNotThrow(() => assertControlAllowed(undefined, 'unknown.command', VIN, 0));
  assert.doesNotThrow(() => assertControlAllowed(null, 'pile.start', VIN, 0));
  assert.deepEqual(consumeControlAuth({ origin: 'human' }, 'door.unlock', VIN, 0), {
    expiresAt: 60_000,
  });
});

test('agent 通道：低风险直通、高敏需票、forbidden 持票仍拒、已绑桩 pile 合法放行', () => {
  resetControlGate();
  const agentAuth: ControlAuthContext = { origin: 'agent', uid: UID, vin: VIN };
  assert.doesNotThrow(() => assertControlAllowed(agentAuth, 'hvac.on', VIN, 0, { uid: UID }));
  expectGateError(
    () => assertControlAllowed(agentAuth, 'door.unlock', VIN, 0, { uid: UID, args: {} }),
    'confirmation_required',
  );
  const ticket = issueConfirmationTicket({
    uid: UID,
    vin: VIN,
    commandId: 'door.unlock',
    args: { a: 1 },
    now: 0,
  });
  const withTicket: ControlAuthContext = { ...agentAuth, ticket };
  assert.doesNotThrow(() =>
    assertControlAllowed(withTicket, 'door.unlock', VIN, 100, { uid: UID, args: { a: 1 } }),
  );
  expectGateError(
    () => assertControlAllowed(withTicket, 'door.unlock', VIN, 100, { uid: UID, args: { a: 1 } }),
    'confirmation_required',
  );

  expectGateError(
    () => assertControlAllowed(agentAuth, 'summon.start', VIN, 0, { uid: UID }),
    'forbidden',
  );
  // 已绑定常用私桩且 MAC 一致时，agent 的 pile.start/stop 合法定级 low。
  assert.doesNotThrow(() =>
    assertControlAllowed(agentAuth, 'pile.start', VIN, 0, {
      uid: UID,
      boundPileMac: PILE_MAC,
      mac: PILE_MAC,
    }),
  );
  assert.doesNotThrow(() =>
    assertControlAllowed(agentAuth, 'pile.stop', VIN, 0, {
      uid: UID,
      boundPileMac: PILE_MAC,
      mac: 'aa-bb-cc-dd-ee-ff',
    }),
  );
  // 未绑桩 / 缺目标 MAC / MAC 不一致 / 非启停命令一律 forbidden（禁止后台盲扫）。
  expectGateError(
    () => assertControlAllowed(agentAuth, 'pile.start', VIN, 0, { uid: UID, mac: PILE_MAC }),
    'forbidden',
  );
  expectGateError(
    () =>
      assertControlAllowed(agentAuth, 'pile.start', VIN, 0, {
        uid: UID,
        boundPileMac: PILE_MAC,
      }),
    'forbidden',
  );
  expectGateError(
    () =>
      assertControlAllowed(agentAuth, 'pile.start', VIN, 0, {
        uid: UID,
        boundPileMac: PILE_MAC,
        mac: OTHER_MAC,
      }),
    'forbidden',
  );
  expectGateError(
    () =>
      assertControlAllowed(agentAuth, 'pile.startCharging', VIN, 0, {
        uid: UID,
        boundPileMac: PILE_MAC,
        mac: PILE_MAC,
      }),
    'forbidden',
  );
});

test('agent BLE 出口：已绑桩 pile 走 writeWithOrigin，未绑/不匹配/summon/ble-v3 硬拒', async () => {
  resetControlGate();
  const agentAuth: ControlAuthContext = { origin: 'agent', uid: UID, vin: VIN };
  const calls: string[] = [];
  const bridge = {
    async write(mac: string, hex: string) {
      calls.push(`write:${mac}:${hex}`);
    },
    async writeWithOrigin(
      mac: string,
      hex: string,
      origin: string,
      allowance: string | null,
    ) {
      assert.equal(origin, 'agent');
      assert.equal(typeof allowance, 'string');
      assert.ok((allowance ?? '').length > 0);
      calls.push(`origin:${origin}:${mac}:${hex}`);
    },
  };

  // 未绑桩 / MAC 不匹配 / 非启停动作：零桥调用拒绝。
  await expectAsyncGateError(
    () =>
      performBleWrite({
        channel: 'pile',
        bridge,
        mac: PILE_MAC,
        hex: '7e03',
        auth: agentAuth,
        commandId: 'pile.start',
        args: { mac: PILE_MAC, action: 'start' },
      }),
    'forbidden',
  );
  await expectAsyncGateError(
    () =>
      performBleWrite({
        channel: 'pile',
        bridge,
        mac: OTHER_MAC,
        hex: '7e03',
        auth: agentAuth,
        boundPileMac: PILE_MAC,
        commandId: 'pile.start',
        args: { mac: OTHER_MAC, action: 'start' },
      }),
    'forbidden',
  );
  await expectAsyncGateError(
    () =>
      performBleWrite({
        channel: 'pile',
        bridge,
        mac: PILE_MAC,
        hex: '7e03',
        auth: agentAuth,
        boundPileMac: PILE_MAC,
        commandId: 'pile.connect',
        args: { mac: PILE_MAC, action: 'start' },
      }),
    'forbidden',
  );
  assert.equal(calls.length, 0);

  // 已绑桩 + MAC 一致：走 writeWithOrigin('agent', allowance)，绝不走无鉴权直写。
  await performBleWrite({
    channel: 'pile',
    bridge,
    mac: PILE_MAC,
    hex: '7e03',
    auth: agentAuth,
    boundPileMac: PILE_MAC,
    commandId: 'pile.start',
    vin: VIN,
    args: { mac: PILE_MAC, action: 'start' },
  });
  assert.deepEqual(calls, [`origin:agent:${PILE_MAC}:7e03`]);

  // 操作级句柄：agent + pile 绑桩合法，逐帧领取一次性 allowance 并走 writeWithOrigin。
  const grant = beginBleOperation({
    channel: 'pile',
    auth: agentAuth,
    boundPileMac: PILE_MAC,
    commandId: 'pile.stop',
    mac: PILE_MAC,
    vin: VIN,
    args: { mac: PILE_MAC, action: 'stop' },
    now: BASE_TIME,
  });
  assert.equal(grant.origin, 'agent');
  assert.equal(grant.isAgent, true);
  const allowance = grant.nextFrameAllowance(BASE_TIME + 1);
  assert.equal(typeof allowance, 'string');
  await writeBleOperationFrame(bridge, PILE_MAC, '7e04', grant, BASE_TIME + 1);
  grant.finish();
  assert.equal(calls.length, 2);
  assert.match(calls[1]!, new RegExp(`^origin:agent:${PILE_MAC}:7e04$`));

  // 缺 writeWithOrigin 的旧桥绝不降级直写。
  const legacyBridge = {
    async write(mac: string, hex: string) {
      calls.push(`legacy-write:${mac}:${hex}`);
    },
  };
  await expectAsyncGateError(
    () =>
      performBleWrite({
        channel: 'pile',
        bridge: legacyBridge,
        mac: PILE_MAC,
        hex: '7e05',
        auth: agentAuth,
        boundPileMac: PILE_MAC,
        commandId: 'pile.start',
        args: { mac: PILE_MAC, action: 'start' },
      }),
    'blocked',
  );
  assert.equal(calls.length, 2);

  await expectAsyncGateError(
    () =>
      performBleWrite({
        channel: 'summon',
        bridge,
        mac: PILE_MAC,
        hex: '7e03',
        auth: agentAuth,
        commandId: 'summon.start',
      }),
    'forbidden',
  );
  await expectAsyncGateError(
    () =>
      runBleOperationFrames({
        channel: 'summon',
        auth: agentAuth,
        commandId: 'summon.start',
        bridge,
        mac: PILE_MAC,
        frames: ['7e03'],
      }),
    'forbidden',
  );
  expectGateError(
    () =>
      beginBleOperation({
        channel: 'pile',
        auth: agentAuth,
        commandId: 'pile.start',
        mac: PILE_MAC,
        vin: VIN,
        args: { mac: PILE_MAC, action: 'start' },
      }),
    'forbidden',
  );
});

// ---------------------------------------------------------------------------
// schedule BLE 出口
// ---------------------------------------------------------------------------

test('schedule BLE 出口：拒 summon/ble-v3，绑桩 pile 与 ble-v2 低风险可直写', async () => {
  resetControlGate();
  const auth = scheduleAuth({ policy: 'all', mode: 'rule' });
  const calls: string[] = [];
  const bridge = {
    async write(mac: string, hex: string) {
      calls.push(`write:${mac}:${hex}`);
    },
    async writeWithOrigin(mac: string, hex: string, origin: string) {
      calls.push(`origin:${origin}:${mac}:${hex}`);
    },
  };

  await expectAsyncGateError(
    () =>
      authorizedBleWrite(
        { channel: 'summon', auth, commandId: 'summon.start', vin: VIN },
        async () => {
          calls.push('unexpected-summon-write');
        },
      ),
    'forbidden',
  );
  await expectAsyncGateError(
    () =>
      authorizedBleWrite(
        { channel: 'ble-v3', auth, commandId: 'bleV3.rke', vin: VIN },
        async () => {
          calls.push('unexpected-v3-write');
        },
      ),
    'forbidden',
  );
  await expectAsyncGateError(
    () =>
      performBleWrite({
        channel: 'pile',
        bridge,
        mac: PILE_MAC,
        hex: '7e03',
        auth,
        commandId: 'pile.connect',
        vin: VIN,
        args: {},
      }),
    'forbidden',
  );
  assert.equal(calls.length, 0);

  // 绑桩 pile.start 直写（不走 writeWithOrigin）
  await performBleWrite({
    channel: 'pile',
    bridge,
    mac: PILE_MAC,
    hex: '7e03',
    auth,
    commandId: 'pile.start',
    vin: VIN,
    args: { mac: PILE_MAC, action: 'start' },
  });
  // ble-v2 低风险直写
  await performBleWrite({
    channel: 'ble-v2',
    bridge,
    mac: PILE_MAC,
    hex: '7e04',
    auth,
    commandId: 'hvac.on',
    vin: VIN,
    args: {},
  });
  assert.deepEqual(calls, [`write:${PILE_MAC}:7e03`, `write:${PILE_MAC}:7e04`]);

  // 操作级授权句柄
  const grant = beginBleOperation({
    channel: 'pile',
    auth,
    commandId: 'pile.start',
    mac: PILE_MAC,
    vin: VIN,
    args: { mac: PILE_MAC, action: 'start' },
    now: BASE_TIME,
  });
  assert.equal(grant.origin, 'schedule');
  assert.equal(grant.channel, 'pile');
  assert.equal(grant.isAgent, false);
  assert.equal(grant.nextFrameAllowance(BASE_TIME + 1), null);
  assert.equal(grant.isActive(BASE_TIME + 1), true);
  await writeBleOperationFrame(bridge, PILE_MAC, '7e05', grant, BASE_TIME + 1);
  grant.finish();
  assert.equal(grant.isActive(BASE_TIME + 1), false);
  assert.deepEqual(calls[2], `write:${PILE_MAC}:7e05`);

  expectGateError(
    () =>
      beginBleOperation({
        channel: 'summon',
        auth,
        commandId: 'summon.start',
        vin: VIN,
      }),
    'forbidden',
  );
});

// ---------------------------------------------------------------------------
// runPileCommand：绑桩直连、无界面启停封装
// ---------------------------------------------------------------------------

test('runPileCommand：start/stop 成功直连并 finally 断开', { skip: !hasRegisterHooks }, async () => {
  resetControlGate();
  assert.ok(pileModule);
  for (const action of ['start', 'stop'] as const) {
    const env = createFakePileEnv();
    const scheduler = createFakeScheduler();
    const auth = scheduleAuth({ policy: 'deny', mode: 'rule' });
    const result = await pileModule.runPileCommand({
      mac: 'aa-bb-cc-dd-ee-ff',
      action,
      auth,
      bridge: env.bridge,
      emitter: env.emitter,
      scheduler: scheduler.scheduler,
      handshakeMaterial: HANDSHAKE,
    });
    assert.deepEqual(result, {
      ok: true,
      mac: PILE_MAC,
      action,
      commandId: action === 'start' ? 'pile.start' : 'pile.stop',
    });
    assert.deepEqual(env.connectCalls, [PILE_MAC]);
    assert.deepEqual(env.disconnectCalls, [PILE_MAC]);
    assert.equal(env.listenerCount(), 0);
    assert.equal(env.writeWithOriginCalls, 0);
    const expectedFrame = toHex(
      action === 'start' ? START_CHARGE_FRAME : STOP_CHARGE_FRAME,
    ).toLowerCase();
    assert.ok(env.writeCalls.includes(expectedFrame), '应写出对应启停命令帧');
    assert.equal(scheduler.timers.every((timer) => timer.cancelled), true);
  }
});

test('runPileCommand：桩回执 7f03 01 拒绝时抛错并断开', { skip: !hasRegisterHooks }, async () => {
  resetControlGate();
  assert.ok(pileModule);
  const env = createFakePileEnv();
  env.mode = 'reject-start';
  const scheduler = createFakeScheduler();
  await assert.rejects(
    () =>
      pileModule.runPileCommand({
        mac: PILE_MAC,
        action: 'start',
        auth: scheduleAuth(),
        bridge: env.bridge,
        emitter: env.emitter,
        scheduler: scheduler.scheduler,
        handshakeMaterial: HANDSHAKE,
      }),
    /桩拒绝了命令/,
  );
  assert.deepEqual(env.disconnectCalls, [PILE_MAC]);
  assert.equal(env.listenerCount(), 0);
});

test('runPileCommand：agent 已绑桩走 writeWithOrigin 且未绑/不匹配 fail-closed', { skip: !hasRegisterHooks }, async () => {
  resetControlGate();
  assert.ok(pileModule);
  const env = createFakePileEnv();
  const scheduler = createFakeScheduler();
  const agentAuth = { origin: 'agent', uid: UID, vin: VIN } as const;
  const result = await pileModule.runPileCommand({
    mac: 'aa-bb-cc-dd-ee-ff',
    action: 'start',
    auth: agentAuth,
    boundPileMac: PILE_MAC,
    bridge: env.bridge,
    emitter: env.emitter,
    scheduler: scheduler.scheduler,
    handshakeMaterial: HANDSHAKE,
  });
  assert.deepEqual(result, {
    ok: true,
    mac: PILE_MAC,
    action: 'start',
    commandId: 'pile.start',
  });
  assert.ok(env.writeWithOriginCalls >= 1);
  assert.equal(env.writeOrigins.every((item) => item.origin === 'agent'), true);
  assert.equal(env.writeOrigins.every((item) => typeof item.allowance === 'string' && item.allowance.length > 0), true);
  assert.deepEqual(env.disconnectCalls, [PILE_MAC]);
  assert.equal(env.listenerCount(), 0);
});

test('日志脱敏：裸坐标正序/逆序均擦除，正常数字不误伤', async () => {
  __resetScheduleStoreForTest();
  const map = new Map<string, string>();
  __setScheduleStoreDepsForTest({
    storageGet: async (key) => map.get(key) ?? null,
    storageSet: async (key, value) => {
      map.set(key, value);
    },
    storageRemove: async (key) => {
      map.delete(key);
    },
    now: () => BASE_TIME,
    createRedactor: () => createRedactor('schedule-coord-test'),
  });
  const entry = await appendScheduleLog({
    id: 'log_coord_1',
    taskId: 'task_1',
    taskTitle: '坐标脱敏',
    mode: 'rule',
    triggerSource: 'manual',
    slot: 'coord-slot',
    status: 'success',
    steps: [
      {
        commandId: 'door.lock',
        status: 'success',
        detail:
          '正序 31.230, 121.473 逆序 121.473, 31.230 以及 121.473，31.230 正常值 12.34, 56.78 与版本 v1.2.3',
      },
    ],
    durationMs: 10,
    redactedSummary: 'summary 121.473, 31.230 31.230,121.473',
    skippedReason: '位置 121.473, 31.230',
    createdAt: BASE_TIME,
  } as ScheduleRunLog);
  const serialized = JSON.stringify(entry);
  assert.equal(serialized.includes('31.230'), false);
  assert.equal(serialized.includes('121.473'), false);
  assert.equal(serialized.includes('12.34, 56.78'), true);
  assert.equal(serialized.includes('v1.2.3'), true);
  __resetScheduleStoreForTest();
  __setScheduleStoreDepsForTest(null);
});

test('R2 N-P1-1：agent ble-v2 禁止 pile.*，consumeControlAuth 缺 MAC 硬拒，schedule 写帧合并 boundPileMac', async () => {
  resetControlGate();
  const agentAuth = { origin: 'agent' as const, uid: UID, vin: VIN };
  for (const commandId of ['pile.start', 'pile.stop'] as const) {
    await assert.rejects(
      () =>
        authorizedBleWrite(
          {
            channel: 'ble-v2',
            auth: agentAuth,
            commandId,
            boundPileMac: PILE_MAC,
            mac: PILE_MAC,
          },
          async () => {},
        ),
      (error: unknown) => error instanceof ControlGateError && error.code === 'forbidden',
    );
    assert.throws(
      () =>
        beginBleOperation({
          channel: 'ble-v2',
          auth: agentAuth,
          commandId,
          boundPileMac: PILE_MAC,
          mac: PILE_MAC,
        }),
      (error: unknown) => error instanceof ControlGateError && error.code === 'forbidden',
    );
    assert.throws(
      () =>
        consumeControlAuth(agentAuth, commandId, VIN, BASE_TIME, {
          uid: UID,
          boundPileMac: PILE_MAC,
        }),
      (error: unknown) => error instanceof ControlGateError && error.code === 'forbidden',
    );
    assert.throws(
      () =>
        consumeControlAuth(agentAuth, commandId, VIN, BASE_TIME, {
          uid: UID,
          boundPileMac: PILE_MAC,
          mac: OTHER_MAC,
        }),
      (error: unknown) => error instanceof ControlGateError && error.code === 'forbidden',
    );
  }

  let writes = 0;
  const args = { mac: PILE_MAC, action: 'start' };
  await authorizedBleWrite(
    {
      channel: 'pile',
      auth: scheduleAuth(),
      commandId: 'pile.start',
      mac: PILE_MAC,
      args,
      now: BASE_TIME,
    },
    async (allowance) => {
      assert.equal(allowance, null);
      writes += 1;
    },
  );
  await authorizedBleWrite(
    {
      channel: 'pile',
      auth: scheduleAuth({ boundPileMac: null }),
      boundPileMac: PILE_MAC,
      commandId: 'pile.start',
      mac: PILE_MAC,
      args,
      now: BASE_TIME,
    },
    async (allowance) => {
      assert.equal(allowance, null);
      writes += 1;
    },
  );
  assert.equal(writes, 2);
});

test('runPileCommand：缺权限/未绑 MAC/不匹配/非法参数均 fail-closed 且不建链', { skip: !hasRegisterHooks }, async () => {
  resetControlGate();
  assert.ok(pileModule);
  const env = createFakePileEnv();
  const scheduler = createFakeScheduler();
  const base = {
    mac: PILE_MAC,
    action: 'start' as const,
    bridge: env.bridge,
    emitter: env.emitter,
    scheduler: scheduler.scheduler,
    handshakeMaterial: HANDSHAKE,
  };

  // 缺授权上下文
  await assert.rejects(
    () => pileModule.runPileCommand(base),
    (error: unknown) =>
      error instanceof pileModule.PileCommandError && error.code === 'E_PERMISSION',
  );
  // human 上下文不开放；agent 未带 boundPileMac 时必须 fail-closed 为未绑桩
  await assert.rejects(
    () => pileModule.runPileCommand({ ...base, auth: { origin: 'human' } }),
    (error: unknown) =>
      error instanceof pileModule.PileCommandError && error.code === 'E_PERMISSION',
  );
  await assert.rejects(
    () =>
      pileModule.runPileCommand({
        ...base,
        auth: { origin: 'agent', uid: UID, vin: VIN } as unknown as ScheduleControlAuth,
      }),
    (error: unknown) =>
      error instanceof pileModule.PileCommandError && error.code === 'E_UNBOUND_PILE',
  );
  // 未绑定常用私桩 MAC
  await assert.rejects(
    () =>
      pileModule.runPileCommand({
        ...base,
        auth: scheduleAuth({ boundPileMac: null }),
      }),
    (error: unknown) =>
      error instanceof pileModule.PileCommandError &&
      error.code === 'E_UNBOUND_PILE' &&
      /未绑定常用私桩/.test(error.message),
  );
  // 目标 MAC 与绑定不匹配
  await assert.rejects(
    () => pileModule.runPileCommand({ ...base, mac: OTHER_MAC, auth: scheduleAuth() }),
    (error: unknown) =>
      error instanceof pileModule.PileCommandError && error.code === 'E_MAC_MISMATCH',
  );
  // 非法动作 / 非法 MAC
  await assert.rejects(
    () =>
      pileModule.runPileCommand({
        ...base,
        action: 'explode' as unknown as 'start',
        auth: scheduleAuth(),
      }),
    (error: unknown) =>
      error instanceof pileModule.PileCommandError && error.code === 'E_INVALID_ACTION',
  );
  await assert.rejects(
    () => pileModule.runPileCommand({ ...base, mac: 'not-a-mac', auth: scheduleAuth() }),
    (error: unknown) =>
      error instanceof pileModule.PileCommandError && error.code === 'E_INVALID_MAC',
  );

  assert.equal(env.connectCalls.length, 0, 'fail-closed 时绝不建链/不盲扫');
  assert.equal(env.writeCalls.length, 0);
});

test('runPileCommand：并发单实例锁报 E_BUSY', { skip: !hasRegisterHooks }, async () => {
  resetControlGate();
  assert.ok(pileModule);
  const env = createFakePileEnv();
  env.mode = 'hang';
  const scheduler = createFakeScheduler();
  const options = {
    mac: PILE_MAC,
    action: 'start' as const,
    auth: scheduleAuth(),
    bridge: env.bridge,
    emitter: env.emitter,
    scheduler: scheduler.scheduler,
    handshakeMaterial: HANDSHAKE,
  };

  const first = pileModule.runPileCommand(options);
  await waitFor(() => env.writeCalls.length >= 1);
  await assert.rejects(
    () => pileModule.runPileCommand({ ...options, action: 'stop' }),
    (error: unknown) => error instanceof pileModule.PileCommandError && error.code === 'E_BUSY',
  );

  scheduler.fire();
  await assert.rejects(
    () => first,
    (error: unknown) => error instanceof pileModule.PileCommandError && error.code === 'E_TIMEOUT',
  );
  assert.deepEqual(env.disconnectCalls, [PILE_MAC]);
  assert.equal(env.listenerCount(), 0);
});

test('runPileCommand：超时抛 E_TIMEOUT 且必 disconnect 释放链路与锁', { skip: !hasRegisterHooks }, async () => {
  resetControlGate();
  assert.ok(pileModule);
  const env = createFakePileEnv();
  env.mode = 'hang';
  const scheduler = createFakeScheduler();

  const pending = pileModule.runPileCommand({
    mac: PILE_MAC,
    action: 'stop',
    auth: scheduleAuth(),
    bridge: env.bridge,
    emitter: env.emitter,
    scheduler: scheduler.scheduler,
    handshakeMaterial: HANDSHAKE,
  });
  await waitFor(() => env.writeCalls.length >= 1);
  // P1-2：整体超时 + 通知等待均接入注入的 TimeoutScheduler（不再用 JS setTimeout）。
  const overallTimer = scheduler.timers.find((timer) => timer.delayMs === 30_000);
  const notifyTimer = scheduler.timers.find((timer) => timer.delayMs === 5_000);
  assert.ok(overallTimer, '应调度整体 30s 超时定时器');
  assert.ok(notifyTimer, '下一帧通知等待应调度 5s 定时器');
  scheduler.fire();

  await assert.rejects(
    () => pending,
    (error: unknown) =>
      error instanceof pileModule.PileCommandError &&
      error.code === 'E_TIMEOUT' &&
      /超时/.test(error.message),
  );
  assert.deepEqual(env.disconnectCalls, [PILE_MAC]);
  assert.equal(env.listenerCount(), 0);

  // 锁已释放：随后一次正常操作可成功。
  const env2 = createFakePileEnv();
  const scheduler2 = createFakeScheduler();
  const result = await pileModule.runPileCommand({
    mac: PILE_MAC,
    action: 'stop',
    auth: scheduleAuth(),
    bridge: env2.bridge,
    emitter: env2.emitter,
    scheduler: scheduler2.scheduler,
    handshakeMaterial: HANDSHAKE,
  });
  assert.equal(result.ok, true);
  assert.equal(result.commandId, 'pile.stop');
});

// ---------------------------------------------------------------------------
// 盲审 P0/P1/P2 对抗性回归
// ---------------------------------------------------------------------------

test('P0-1 schedule BLE 出口：错 MAC、非启停指令、ble-v2 私桩动作均硬拒且零桥调用', async () => {
  resetControlGate();
  const auth = scheduleAuth({ policy: 'all', mode: 'rule' });
  const calls: string[] = [];
  const bridge = {
    async write(mac: string, hex: string) {
      calls.push(`write:${mac}:${hex}`);
    },
    async writeWithOrigin(mac: string, hex: string, origin: string) {
      calls.push(`origin:${origin}:${mac}:${hex}`);
    },
  };

  // 目标 MAC 与 boundPileMac 不一致（之前未透传 mac 导致直写）。
  await expectAsyncGateError(
    () =>
      performBleWrite({
        channel: 'pile',
        bridge,
        mac: OTHER_MAC,
        hex: '7e03',
        auth,
        commandId: 'pile.start',
        args: { mac: PILE_MAC, action: 'start' },
      }),
    'forbidden',
  );

  // pile 渠道非 pile.start/stop（未绑桩也不得放行）。
  const deniedAuth = scheduleAuth({ policy: 'deny', mode: 'rule', boundPileMac: null });
  await expectAsyncGateError(
    () =>
      authorizedBleWrite(
        { channel: 'pile', auth: deniedAuth, commandId: 'hvac.on', mac: PILE_MAC },
        async () => {
          calls.push('unexpected-pile-write');
        },
      ),
    'forbidden',
  );
  // ble-v2 渠道禁止 pile.*。
  await expectAsyncGateError(
    () =>
      authorizedBleWrite(
        { channel: 'ble-v2', auth, commandId: 'pile.start', mac: PILE_MAC },
        async () => {
          calls.push('unexpected-v2-pile-write');
        },
      ),
    'forbidden',
  );

  // beginBleOperation：缺 mac / 错 mac / 非启停指令 / ble-v2 + pile.* 均拒。
  expectGateError(
    () =>
      beginBleOperation({
        channel: 'pile',
        auth,
        commandId: 'pile.start',
        vin: VIN,
        args: { mac: PILE_MAC, action: 'start' },
        now: BASE_TIME,
      }),
    'forbidden',
  );
  expectGateError(
    () =>
      beginBleOperation({
        channel: 'pile',
        auth,
        commandId: 'pile.stop',
        mac: OTHER_MAC,
        vin: VIN,
        args: { mac: PILE_MAC, action: 'stop' },
        now: BASE_TIME,
      }),
    'forbidden',
  );
  expectGateError(
    () =>
      beginBleOperation({
        channel: 'pile',
        auth,
        commandId: 'pile.connect',
        mac: PILE_MAC,
        vin: VIN,
        args: { mac: PILE_MAC, action: 'start' },
        now: BASE_TIME,
      }),
    'forbidden',
  );
  expectGateError(
    () =>
      beginBleOperation({
        channel: 'ble-v2',
        auth,
        commandId: 'pile.start',
        mac: PILE_MAC,
        vin: VIN,
        args: { mac: PILE_MAC, action: 'start' },
        now: BASE_TIME,
      }),
    'forbidden',
  );
  assert.equal(calls.length, 0, '硬拒时绝不触发桥写帧');
});

test('P0-1 schedule grant 写帧前先经 nextFrameAllowance：撤销/过期/超帧预算均零写出', async () => {
  resetControlGate();
  const auth = scheduleAuth({ policy: 'all', mode: 'rule' });
  const calls: string[] = [];
  const bridge = {
    async write(mac: string, hex: string) {
      calls.push(`write:${mac}:${hex}`);
    },
  };

  const revoked = beginBleOperation({
    channel: 'pile',
    auth,
    commandId: 'pile.start',
    mac: PILE_MAC,
    vin: VIN,
    args: { mac: PILE_MAC, action: 'start' },
    now: BASE_TIME,
  });
  revoked.revoke();
  await expectAsyncGateError(
    () => writeBleOperationFrame(bridge, PILE_MAC, '7e03', revoked, BASE_TIME + 1),
    'cancelled',
  );

  const expired = beginBleOperation({
    channel: 'pile',
    auth,
    commandId: 'pile.start',
    mac: PILE_MAC,
    vin: VIN,
    args: { mac: PILE_MAC, action: 'start' },
    now: BASE_TIME,
  });
  await expectAsyncGateError(
    () => writeBleOperationFrame(bridge, PILE_MAC, '7e03', expired, BASE_TIME + 30_000),
    'confirmation_expired',
  );

  const budget = beginBleOperation({
    channel: 'pile',
    auth,
    commandId: 'pile.start',
    mac: PILE_MAC,
    vin: VIN,
    args: { mac: PILE_MAC, action: 'start' },
    now: BASE_TIME,
    maxFrames: 1,
  });
  await writeBleOperationFrame(bridge, PILE_MAC, '7e03', budget, BASE_TIME + 1);
  await expectAsyncGateError(
    () => writeBleOperationFrame(bridge, PILE_MAC, '7e04', budget, BASE_TIME + 2),
    'blocked',
  );
  assert.deepEqual(calls, [`write:${PILE_MAC}:7e03`]);
});

test('P1-3 normalizeArgs：循环引用抛结构化错误，__proto__ 不与 {} 同哈希', () => {
  resetControlGate();
  const circular: Record<string, unknown> = { a: 1 };
  circular.self = circular;
  expectGateError(() => grantFor({ args: circular }), 'blocked', /循环引用/);

  // JSON.parse 生成的 __proto__ 自有属性不得污染归一化结果。
  const protoArgs = JSON.parse('{"__proto__":{"evil":1}}') as Record<string, unknown>;
  const grant = grantFor({ commandId: 'door.unlock', args: {}, now: 0 });
  expectGateError(
    () =>
      assertControlAllowed(scheduleAuth({ grant }), 'door.unlock', VIN, 1000, {
        uid: UID,
        args: protoArgs,
      }),
    'confirmation_required',
    /参数不匹配/,
  );
});

test('P2-1 issueScheduleGrant 拒绝空 uid/vin/commandId 与非法 epoch；verify 校验 epoch/taskId 一致性', () => {
  resetControlGate();
  for (const bad of [{ uid: '  ' }, { vin: '' }, { commandId: '   ' }]) {
    expectGateError(() => grantFor(bad), 'blocked', /签发定时任务授权失败/);
  }
  for (const badEpoch of [NaN, Infinity, -1, Number.NEGATIVE_INFINITY]) {
    expectGateError(() => grantFor({ epoch: badEpoch }), 'blocked', /epoch/);
  }

  // auth.epoch 与 context.epoch 不一致（即使 grant.epoch 与 context 一致）。
  const epochGrant = grantFor({ epoch: 1, now: 0 });
  expectGateError(
    () =>
      assertControlAllowed(scheduleAuth({ epoch: 0, grant: epochGrant }), 'door.unlock', VIN, 1000, {
        uid: UID,
        args: {},
        epoch: 1,
      }),
    'confirmation_required',
    /发起者 epoch/,
  );

  // auth.taskId 与 grant.taskId 不一致。
  const taskGrant = grantFor({ taskId: 'task-a', now: 0 });
  expectGateError(
    () =>
      assertControlAllowed(
        scheduleAuth({ grant: taskGrant, taskId: 'task-b' }),
        'door.unlock',
        VIN,
        1000,
        { uid: UID, args: {} },
      ),
    'confirmation_required',
    /任务不匹配/,
  );
});

test('runPileCommand：connectProfile 权限拒绝映射 E_PERMISSION、必断链并释放锁', { skip: !hasRegisterHooks }, async () => {
  resetControlGate();
  assert.ok(pileModule);
  const env = createFakePileEnv();
  env.bridge.connectProfile = async (mac: string) => {
    env.connectCalls.push(mac);
    const error = new Error('BLUETOOTH_CONNECT permission denied: 缺少蓝牙权限');
    (error as { code?: string }).code = 'E_PERMISSION';
    throw error;
  };
  const scheduler = createFakeScheduler();
  await assert.rejects(
    () =>
      pileModule.runPileCommand({
        mac: PILE_MAC,
        action: 'start',
        auth: scheduleAuth(),
        bridge: env.bridge,
        emitter: env.emitter,
        scheduler: scheduler.scheduler,
        handshakeMaterial: HANDSHAKE,
      }),
    (error: unknown) =>
      error instanceof pileModule.PileCommandError &&
      error.code === 'E_PERMISSION' &&
      /权限/.test(error.message),
  );
  assert.deepEqual(env.disconnectCalls, [PILE_MAC]);
  assert.equal(env.listenerCount(), 0);
  assert.equal(scheduler.timers.every((timer) => timer.cancelled), true);

  // 锁已释放：下一次正常操作可成功。
  const env2 = createFakePileEnv();
  const scheduler2 = createFakeScheduler();
  const result = await pileModule.runPileCommand({
    mac: PILE_MAC,
    action: 'start',
    auth: scheduleAuth(),
    bridge: env2.bridge,
    emitter: env2.emitter,
    scheduler: scheduler2.scheduler,
    handshakeMaterial: HANDSHAKE,
  });
  assert.equal(result.ok, true);
});

test('P1-2 runPileCommand：单步通知等待走注入 scheduler（5s）并可超时断链', { skip: !hasRegisterHooks }, async () => {
  resetControlGate();
  assert.ok(pileModule);
  const env = createFakePileEnv();
  env.mode = 'hang';
  const scheduler = createFakeScheduler();
  const pending = pileModule.runPileCommand({
    mac: PILE_MAC,
    action: 'start',
    auth: scheduleAuth(),
    bridge: env.bridge,
    emitter: env.emitter,
    scheduler: scheduler.scheduler,
    handshakeMaterial: HANDSHAKE,
  });
  await waitFor(() => env.writeCalls.length >= 1);
  const notifyTimer = scheduler.timers.find((timer) => timer.delayMs === 5_000);
  assert.ok(notifyTimer, '通知等待必须走注入的 TimeoutScheduler');
  notifyTimer.run();
  await assert.rejects(() => pending, /pile notification timeout after 5000 ms/);
  assert.deepEqual(env.disconnectCalls, [PILE_MAC]);
  assert.equal(env.listenerCount(), 0);
  const overall = scheduler.timers.find((timer) => timer.delayMs === 30_000);
  assert.equal(overall?.cancelled, true);
});

test('P1-2 runPileCommand：超时后迟到的 connectProfile 落地不得写出僵尸帧', { skip: !hasRegisterHooks }, async () => {
  resetControlGate();
  assert.ok(pileModule);
  const env = createFakePileEnv();
  let resolveConnect: (() => void) | null = null;
  env.bridge.connectProfile = async (mac: string) => {
    env.connectCalls.push(mac);
    await new Promise<void>((resolve) => {
      resolveConnect = resolve;
    });
  };
  const scheduler = createFakeScheduler();
  const pending = pileModule.runPileCommand({
    mac: PILE_MAC,
    action: 'start',
    auth: scheduleAuth(),
    bridge: env.bridge,
    emitter: env.emitter,
    scheduler: scheduler.scheduler,
    handshakeMaterial: HANDSHAKE,
  });
  await waitFor(() => env.connectCalls.length >= 1);
  const overall = scheduler.timers.find((timer) => timer.delayMs === 30_000);
  assert.ok(overall);
  overall.run();
  await assert.rejects(
    () => pending,
    (error: unknown) =>
      error instanceof pileModule.PileCommandError && error.code === 'E_TIMEOUT',
  );
  assert.equal(env.writeCalls.length, 0);
  assert.equal(env.listenerCount(), 0);

  // 迟到连接落地：transport 已 closed，必须立即清理并拒绝，严禁继续写帧。
  assert.ok(resolveConnect);
  resolveConnect();
  await waitFor(() => env.disconnectCalls.length >= 2);
  assert.equal(env.writeCalls.length, 0, '迟到连接不得写出僵尸帧');
  assert.equal(env.listenerCount(), 0);
});
