/**
 * 双物理出口安全闸单测（Issue #35）。
 *
 * 覆盖：human 直通；agent 敏感动作无票/过期 60s/重复消费/跨 UID/跨 VIN/跨动作/篡改参数
 * 全拒；forbidden 持票仍拒；未知命令 fail-closed；全部确认集覆盖；BLE 写帧安全出口校验。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  BLE_OPERATION_TTL_MS,
  BLE_WRITE_NONCE_TTL_MS,
  CONFIRMATION_TICKET_TTL_MS,
  ControlGateError,
  SENSITIVE_COMMAND_IDS,
  assertControlAllowed,
  authorizedBleWrite,
  beginBleOperation,
  canonicalArgsHash,
  canonicalizeArgs,
  classifyCommandRisk,
  consumeBleWriteNonce,
  issueBleWriteNonce,
  issueConfirmationTicket,
  performBleWrite,
  resetControlGate,
  runBleOperationFrames,
  writeBleOperationFrame,
} from '../packages/protocol/src/ai-control-gate.ts';
import { createV3NativeTransport } from '../apps/mobile/src/core/ble-v3-transport.ts';
import type { AgentControlAuth, ControlAuthContext } from '../packages/protocol/src/ai-contracts.ts';

const UID = 'uid-1001';
const VIN = 'LDC61A2A1NG123456';

function agent(partial: Partial<AgentControlAuth> = {}): AgentControlAuth {
  return { origin: 'agent', uid: UID, vin: VIN, ...partial };
}

function expectSyncGateError(fn: () => void, code: string): void {
  assert.throws(fn, (error: unknown) => {
    assert.ok(error instanceof ControlGateError, 'expected ControlGateError');
    assert.equal(error.code, code);
    return true;
  });
}

test('human（缺省）always 直通：即使 forbidden 动作也不拦截', () => {
  assert.doesNotThrow(() => assertControlAllowed({ origin: 'human' }, 'summon.start', VIN, 0));
  assert.doesNotThrow(() => assertControlAllowed(undefined, 'summon.start', VIN, 0));
  assert.doesNotThrow(() => assertControlAllowed(null, 'unknown.command', VIN, 0));
});

test('classifyCommandRisk 分级正确，未知命令 fail-closed 归 forbidden', () => {
  assert.equal(classifyCommandRisk('status.read'), 'readonly');
  assert.equal(classifyCommandRisk('hvac.on'), 'low');
  assert.equal(classifyCommandRisk('seat.driver.heat'), 'low');
  assert.equal(classifyCommandRisk('door.lock'), 'low');
  assert.equal(classifyCommandRisk('door.unlock'), 'sensitive');
  assert.equal(classifyCommandRisk('remoteView.front'), 'sensitive');
  assert.equal(classifyCommandRisk('summon.start'), 'forbidden');
  assert.equal(classifyCommandRisk('pile.startCharging'), 'forbidden');
  assert.equal(classifyCommandRisk('bleV3.rke'), 'forbidden');
  assert.equal(classifyCommandRisk('totally.unknown.command'), 'forbidden');
  assert.equal(classifyCommandRisk(''), 'forbidden');
});

test('agent 低风险/只读可直接执行，无需凭证', () => {
  resetControlGate();
  assert.doesNotThrow(() => assertControlAllowed(agent(), 'hvac.on', VIN, 0, { uid: UID }));
  assert.doesNotThrow(() => assertControlAllowed(agent(), 'status.read', VIN, 0, { uid: UID }));
});

test('agent 敏感动作无票被拒（confirmation_required）', () => {
  resetControlGate();
  expectSyncGateError(
    () => assertControlAllowed(agent(), 'door.unlock', VIN, 0, { uid: UID, args: {} }),
    'confirmation_required',
  );
});

test('合法一次性凭证通过且严格单次消费（防重放）', () => {
  resetControlGate();
  const ticket = issueConfirmationTicket({ uid: UID, vin: VIN, commandId: 'door.unlock', args: {}, now: 0 });
  assert.equal(ticket.expiresAt - ticket.issuedAt, CONFIRMATION_TICKET_TTL_MS);
  assert.doesNotThrow(() => assertControlAllowed(agent({ ticket }), 'door.unlock', VIN, 1000, { uid: UID, args: {} }));
  // 第二次消费同一张票必然被拒（已销毁）。
  expectSyncGateError(
    () => assertControlAllowed(agent({ ticket }), 'door.unlock', VIN, 2000, { uid: UID, args: {} }),
    'confirmation_required',
  );
});

test('60s TTL：59.999s 有效，60s 整即过期', () => {
  resetControlGate();
  const t0 = 1_000;
  const ticketA = issueConfirmationTicket({ uid: UID, vin: VIN, commandId: 'door.unlock', args: {}, now: t0 });
  assert.doesNotThrow(() =>
    assertControlAllowed(agent({ ticket: ticketA }), 'door.unlock', VIN, t0 + 59_999, { uid: UID, args: {} }),
  );
  const ticketB = issueConfirmationTicket({ uid: UID, vin: VIN, commandId: 'trunk.open', args: {}, now: t0 });
  expectSyncGateError(
    () => assertControlAllowed(agent({ ticket: ticketB }), 'trunk.open', VIN, t0 + 60_000, { uid: UID, args: {} }),
    'confirmation_expired',
  );
});

test('跨 UID / 跨 VIN / 跨动作 / 篡改参数 全部拒绝', () => {
  resetControlGate();
  // 跨 UID（凭证绑定 uid-1001，目标账号 uid-9999）。
  const tUid = issueConfirmationTicket({ uid: UID, vin: VIN, commandId: 'door.unlock', args: {}, now: 0 });
  expectSyncGateError(
    () => assertControlAllowed(agent({ ticket: tUid }), 'door.unlock', VIN, 1, { uid: 'uid-9999', args: {} }),
    'confirmation_required',
  );
  // 跨 VIN。
  const tVin = issueConfirmationTicket({ uid: UID, vin: VIN, commandId: 'door.unlock', args: {}, now: 0 });
  expectSyncGateError(
    () => assertControlAllowed(agent({ ticket: tVin }), 'door.unlock', 'LDCOTHER000000000', 1, { uid: UID, args: {} }),
    'confirmation_required',
  );
  // 跨动作（凭证 door.unlock，实际 trunk.open）。
  const tAct = issueConfirmationTicket({ uid: UID, vin: VIN, commandId: 'door.unlock', args: {}, now: 0 });
  expectSyncGateError(
    () => assertControlAllowed(agent({ ticket: tAct }), 'trunk.open', VIN, 1, { uid: UID, args: {} }),
    'confirmation_required',
  );
  // 篡改参数（凭证 args {mode:1}，实际 {mode:2}）。
  const tArg = issueConfirmationTicket({ uid: UID, vin: VIN, commandId: 'trunk.open', args: { mode: 1 }, now: 0 });
  expectSyncGateError(
    () => assertControlAllowed(agent({ ticket: tArg }), 'trunk.open', VIN, 1, { uid: UID, args: { mode: 2 } }),
    'confirmation_required',
  );
});

test('forbidden 动作即便持有效凭证也一律硬拒', () => {
  resetControlGate();
  const ticket = issueConfirmationTicket({ uid: UID, vin: VIN, commandId: 'summon.start', args: {}, now: 0 });
  expectSyncGateError(
    () => assertControlAllowed(agent({ ticket }), 'summon.start', VIN, 1, { uid: UID, args: {} }),
    'forbidden',
  );
});

test('全部敏感确认集（含 remoteView.*）逐一：无票拒，持票过', () => {
  resetControlGate();
  const ids = [...SENSITIVE_COMMAND_IDS, 'remoteView.front', 'remoteView.close'];
  for (const commandId of ids) {
    resetControlGate();
    expectSyncGateError(
      () => assertControlAllowed(agent(), commandId, VIN, 0, { uid: UID, args: {} }),
      'confirmation_required',
    );
    const ticket = issueConfirmationTicket({ uid: UID, vin: VIN, commandId, args: {}, now: 0 });
    assert.doesNotThrow(
      () => assertControlAllowed(agent({ ticket }), commandId, VIN, 1, { uid: UID, args: {} }),
      `sensitive ${commandId} 持票应放行`,
    );
  }
});

test('canonicalArgsHash 键序无关、值归一化', () => {
  const a = canonicalArgsHash({ b: 2, a: 1, nested: { y: true, x: null } });
  const b = canonicalArgsHash({ nested: { x: null, y: true }, a: 1, b: 2 });
  assert.equal(a, b);
  assert.notEqual(canonicalArgsHash({ a: 1 }), canonicalArgsHash({ a: 2 }));
  // undefined / NaN 归一为 null，因此等价。
  assert.equal(canonicalArgsHash({ a: undefined }), canonicalArgsHash({ a: null }));
  assert.match(canonicalizeArgs({ a: 1, b: [2, 3] }), /^\{"a":1,"b":\[2,3\]\}$/);
});

// ── BLE 写帧安全出口 ──────────────────────────────────────────────────────
// 以下按「四个适配器（ble-v2 / summon / pile / ble-v3）统一调用的原生桥出口」
// `performBleWrite` 做离线记录型假桥测试，等价于真实适配器路径（不依赖真车/原生）。

interface RecordedCall { method: 'write' | 'writeWithOrigin'; mac: string; hex: string; origin?: string; allowance?: string | null }

function recordingBridge() {
  const calls: RecordedCall[] = [];
  const consumed = new Set<string>();
  return {
    calls,
    write: async (mac: string, hex: string) => { calls.push({ method: 'write', mac, hex }); },
    writeWithOrigin: async (mac: string, hex: string, origin: string, allowance: string | null) => {
      // 复刻原生契约：空白/重复标记拒绝（纵深防御）。
      if (allowance === null || allowance.trim().length === 0) throw new Error('native: blank allowance');
      if (consumed.has(allowance)) throw new Error('native: replay');
      consumed.add(allowance);
      calls.push({ method: 'writeWithOrigin', mac, hex, origin, allowance });
    },
  };
}

const MAC = 'AA:BB:CC:DD:EE:FF';
const HEX = '01020304';

test('performBleWrite human 对四渠道直通既有 write，不调 writeWithOrigin（零行为回归）', async () => {
  for (const channel of ['ble-v2', 'summon', 'pile', 'ble-v3'] as const) {
    const bridge = recordingBridge();
    await performBleWrite({ channel, bridge, mac: MAC, hex: HEX });
    assert.deepEqual(bridge.calls, [{ method: 'write', mac: MAC, hex: HEX }], `${channel} human 应只走 write`);
  }
});

test('performBleWrite agent：summon / pile / 三代渠道硬拒，零原生桥调用', async () => {
  resetControlGate();
  for (const channel of ['summon', 'pile', 'ble-v3'] as const) {
    const bridge = recordingBridge();
    await assert.rejects(
      performBleWrite({ channel, bridge, mac: MAC, hex: HEX, auth: agent() }),
      (error: unknown) => {
        assert.ok(error instanceof ControlGateError);
        assert.equal(error.code, 'forbidden');
        return true;
      },
    );
    assert.equal(bridge.calls.length, 0, `${channel} 渠道 agent 不应产生任何原生桥调用`);
  }
});

test('performBleWrite agent v2：走 writeWithOrigin(agent, 一次性标记)，token 每次不同', async () => {
  resetControlGate();
  const bridge = recordingBridge();
  await performBleWrite({ channel: 'ble-v2', bridge, mac: MAC, hex: HEX, auth: agent(), now: 10 });
  await performBleWrite({ channel: 'ble-v2', bridge, mac: MAC, hex: HEX, auth: agent(), now: 20 });
  assert.equal(bridge.calls.length, 2);
  for (const call of bridge.calls) {
    assert.equal(call.method, 'writeWithOrigin');
    assert.equal(call.origin, 'agent');
    assert.ok(call.allowance && call.allowance.length > 0, 'allowance 非空');
    assert.ok(!String(call.allowance).includes(HEX), 'allowance 不含帧明文');
  }
  assert.notEqual(bridge.calls[0]!.allowance, bridge.calls[1]!.allowance, '每次写帧应使用新的一次性标记');
});

test('performBleWrite agent v2 敏感动作无票：拒绝且零原生桥调用（无票即拦）', async () => {
  resetControlGate();
  const bridge = recordingBridge();
  await assert.rejects(
    performBleWrite({ channel: 'ble-v2', bridge, mac: MAC, hex: HEX, auth: agent(), commandId: 'door.unlock', vin: VIN, args: {}, now: 1 }),
    (error: unknown) => {
      assert.ok(error instanceof ControlGateError);
      assert.equal(error.code, 'confirmation_required');
      return true;
    },
  );
  assert.equal(bridge.calls.length, 0);
});

test('performBleWrite agent v2 敏感动作持票：写帧成功', async () => {
  resetControlGate();
  const ticket = issueConfirmationTicket({ uid: UID, vin: VIN, commandId: 'door.unlock', args: {}, now: 0 });
  const bridge = recordingBridge();
  await performBleWrite({
    channel: 'ble-v2', bridge, mac: MAC, hex: HEX,
    auth: agent({ ticket }), commandId: 'door.unlock', vin: VIN, args: {}, now: 1,
  });
  assert.equal(bridge.calls.length, 1);
  assert.equal(bridge.calls[0]!.method, 'writeWithOrigin');
  assert.equal(bridge.calls[0]!.origin, 'agent');
});

test('performBleWrite agent v2 标记重放：重复同一 allowance 被拒', async () => {
  resetControlGate();
  const nonce = issueBleWriteNonce(0);
  const bridge = recordingBridge();
  await performBleWrite({ channel: 'ble-v2', bridge, mac: MAC, hex: HEX, auth: agent(), writeNonce: nonce, now: 1 });
  const before = bridge.calls.length;
  await assert.rejects(
    performBleWrite({ channel: 'ble-v2', bridge, mac: MAC, hex: HEX, auth: agent(), writeNonce: nonce, now: 2 }),
    (error: unknown) => {
      assert.ok(error instanceof ControlGateError);
      assert.equal(error.code, 'confirmation_required');
      return true;
    },
  );
  assert.equal(bridge.calls.length, before, '重放请求不得产生新的原生桥调用');
});

test('performBleWrite agent v2：旧桥无 writeWithOrigin 时拒绝，不退化直写', async () => {
  resetControlGate();
  let wrote = 0;
  const legacy = { write: async () => { wrote += 1; } };
  await assert.rejects(
    performBleWrite({ channel: 'ble-v2', bridge: legacy, mac: MAC, hex: HEX, auth: agent(), now: 1 }),
    (error: unknown) => {
      assert.ok(error instanceof ControlGateError);
      assert.equal(error.code, 'blocked');
      return true;
    },
  );
  assert.equal(wrote, 0);
});

test('authorizedBleWrite 直接出口：human 传 null，agent v2 传非空 allowance', async () => {
  resetControlGate();
  let humanAllowance: string | null | undefined = 'sentinel';
  await authorizedBleWrite({ channel: 'ble-v2' }, async (allowance) => { humanAllowance = allowance; });
  assert.equal(humanAllowance, null);
  let agentAllowance: string | null | undefined = null;
  await authorizedBleWrite({ channel: 'ble-v2', auth: agent(), now: 1 }, async (allowance) => { agentAllowance = allowance; });
  assert.ok(typeof agentAllowance === 'string' && agentAllowance.length > 0);
});

test('consumeBleWriteNonce 直接消费单次语义', () => {
  resetControlGate();
  const nonce = issueBleWriteNonce(0);
  assert.doesNotThrow(() => consumeBleWriteNonce(nonce, 1));
  expectSyncGateError(() => consumeBleWriteNonce(nonce, 2), 'confirmation_required');
});

test('ControlAuthContext 类型别名可用（防止契约漂移）', () => {
  const human: ControlAuthContext = { origin: 'human' };
  const ai: ControlAuthContext = { origin: 'agent', uid: UID, vin: VIN };
  assert.equal(human.origin, 'human');
  assert.equal(ai.origin, 'agent');
});

// ── 操作级 BLE 授权（R2 P1-1）：一次确认覆盖一次操作的全部帧 ──────────────────

const ALL_CHANNELS = ['ble-v2', 'summon', 'pile', 'ble-v3'] as const;

test('操作级 human：四渠道均经既有 write 直通（零行为回归）', async () => {
  for (const channel of ALL_CHANNELS) {
    const bridge = recordingBridge();
    const result = await runBleOperationFrames({ channel, bridge, mac: MAC, frames: ['aa', 'bb'] });
    assert.equal(result.frames, 2);
    assert.deepEqual(bridge.calls.map((c) => c.method), ['write', 'write']);
  }
});

test('操作级 agent：summon / pile / ble-v3 在操作启动前硬拒，零原生桥调用', async () => {
  resetControlGate();
  for (const channel of ['summon', 'pile', 'ble-v3'] as const) {
    const bridge = recordingBridge();
    await assert.rejects(
      runBleOperationFrames({ channel, bridge, mac: MAC, frames: ['aa'], auth: agent() }),
      (error: unknown) => {
        assert.ok(error instanceof ControlGateError);
        assert.equal(error.code, 'forbidden');
        return true;
      },
    );
    assert.equal(bridge.calls.length, 0, `${channel} agent 不得产生任何桥调用`);
  }
});

test('真实适配器 ble-v3：agent connect 在建链前被拒，假桥 0 调用；human 直通建链+写帧', async () => {
  resetControlGate();
  const calls = { connect: 0, write: 0, disconnect: 0 };
  const fakeV3 = {
    connectV3: async () => { calls.connect += 1; return { matched: true, topology: { services: [], negotiatedMtu: 185 } }; },
    write: async () => { calls.write += 1; },
    disconnect: async () => { calls.disconnect += 1; },
    dumpV3Topology: async () => ({ services: [] }),
    onData: () => () => {},
  } as never;

  const agentTransport = createV3NativeTransport(fakeV3, agent());
  await assert.rejects(agentTransport.connect({ mac: MAC } as never), (error: unknown) => {
    assert.ok(error instanceof ControlGateError);
    assert.equal(error.code, 'forbidden');
    return true;
  });
  assert.equal(calls.connect, 0, 'agent 不得触发 connectV3');
  assert.equal(calls.write, 0, 'agent 不得写帧');

  const humanTransport = createV3NativeTransport(fakeV3);
  await humanTransport.connect({ mac: MAC } as never);
  await humanTransport.write('01');
  await humanTransport.write('02');
  assert.equal(calls.connect, 1);
  assert.equal(calls.write, 2, 'human 写帧应直通原生 write');
});

test('操作级 agent 二代多帧敏感操作：一张凭证完成全部帧，每帧不同 allowance', async () => {
  resetControlGate();
  const ticket = issueConfirmationTicket({ uid: UID, vin: VIN, commandId: 'door.unlock', args: {}, now: 0 });
  const bridge = recordingBridge();
  const result = await runBleOperationFrames({
    channel: 'ble-v2', bridge, mac: MAC, frames: ['01', '02', '03'],
    auth: agent({ ticket }), commandId: 'door.unlock', vin: VIN, args: {}, now: 1,
  });
  assert.equal(result.frames, 3);
  assert.equal(bridge.calls.length, 3);
  const allowances = new Set<string>();
  for (const call of bridge.calls) {
    assert.equal(call.method, 'writeWithOrigin');
    assert.equal(call.origin, 'agent');
    assert.ok(call.allowance && call.allowance.length > 0);
    allowances.add(call.allowance!);
  }
  assert.equal(allowances.size, 3, '每帧应使用不同的一次性 allowance');
});

test('操作级 grant：finish 后不能再写帧，且同一凭证不能开第二次操作', async () => {
  resetControlGate();
  const ticket = issueConfirmationTicket({ uid: UID, vin: VIN, commandId: 'door.unlock', args: {}, now: 0 });
  const bridge = recordingBridge();
  const grant = beginBleOperation({ channel: 'ble-v2', auth: agent({ ticket }), commandId: 'door.unlock', vin: VIN, args: {}, now: 1 });
  await writeBleOperationFrame(bridge, MAC, '01', grant, 2);
  grant.finish();
  await assert.rejects(writeBleOperationFrame(bridge, MAC, '02', grant, 3), (error: unknown) => {
    assert.ok(error instanceof ControlGateError);
    assert.equal(error.code, 'cancelled');
    return true;
  });
  // 同一张一次性凭证已被 begin 消费，不能再开第二次操作。
  expectSyncGateError(
    () => beginBleOperation({ channel: 'ble-v2', auth: agent({ ticket }), commandId: 'door.unlock', vin: VIN, args: {}, now: 4 }),
    'confirmation_required',
  );
});

test('操作级 grant：revoke / 过期 / 超帧预算后帧一律硬拒', async () => {
  resetControlGate();
  const ticket = issueConfirmationTicket({ uid: UID, vin: VIN, commandId: 'door.unlock', args: {}, now: 0 });
  const bridge = recordingBridge();

  // revoke
  const g1 = beginBleOperation({ channel: 'ble-v2', auth: agent({ ticket }), commandId: 'door.unlock', vin: VIN, args: {}, now: 1 });
  await writeBleOperationFrame(bridge, MAC, '01', g1, 2);
  g1.revoke();
  await assert.rejects(writeBleOperationFrame(bridge, MAC, '02', g1, 3), (e: unknown) => (e as ControlGateError).code === 'cancelled');

  // 过期
  resetControlGate();
  const ticket2 = issueConfirmationTicket({ uid: UID, vin: VIN, commandId: 'door.unlock', args: {}, now: 0 });
  const g2 = beginBleOperation({ channel: 'ble-v2', auth: agent({ ticket: ticket2 }), commandId: 'door.unlock', vin: VIN, args: {}, now: 0, ttlMs: 1000 });
  await writeBleOperationFrame(bridge, MAC, '03', g2, 500);
  await assert.rejects(writeBleOperationFrame(bridge, MAC, '04', g2, 1000), (e: unknown) => (e as ControlGateError).code === 'confirmation_expired');

  // 超帧预算
  resetControlGate();
  const ticket3 = issueConfirmationTicket({ uid: UID, vin: VIN, commandId: 'door.unlock', args: {}, now: 0 });
  const g3 = beginBleOperation({ channel: 'ble-v2', auth: agent({ ticket: ticket3 }), commandId: 'door.unlock', vin: VIN, args: {}, now: 0, maxFrames: 2 });
  await writeBleOperationFrame(bridge, MAC, '05', g3, 1);
  await writeBleOperationFrame(bridge, MAC, '06', g3, 2);
  await assert.rejects(writeBleOperationFrame(bridge, MAC, '07', g3, 3), (e: unknown) => (e as ControlGateError).code === 'blocked');
});

test('操作级 agent 二代：无票 / 错参操作均确认拒绝且零桥调用', async () => {
  resetControlGate();
  // 无票
  const noTicket = recordingBridge();
  await assert.rejects(
    runBleOperationFrames({ channel: 'ble-v2', bridge: noTicket, mac: MAC, frames: ['01'], auth: agent(), commandId: 'door.unlock', vin: VIN, args: {}, now: 1 }),
    (e: unknown) => (e as ControlGateError).code === 'confirmation_required',
  );
  assert.equal(noTicket.calls.length, 0, '无票时不得调用原生桥');

  // 错参：凭证绑定 args={level:1}，操作用 {level:2}
  const ticket = issueConfirmationTicket({ uid: UID, vin: VIN, commandId: 'door.unlock', args: { level: 1 }, now: 0 });
  const wrongArgs = recordingBridge();
  await assert.rejects(
    runBleOperationFrames({ channel: 'ble-v2', bridge: wrongArgs, mac: MAC, frames: ['01'], auth: agent({ ticket }), commandId: 'door.unlock', vin: VIN, args: { level: 2 }, now: 1 }),
    (e: unknown) => (e as ControlGateError).code === 'confirmation_required',
  );
  assert.equal(wrongArgs.calls.length, 0, '参数篡改时不得调用原生桥');
});

test('操作级 agent 二代：低风险动作无需凭证也能在一张 grant 下完成多帧', async () => {
  resetControlGate();
  const bridge = recordingBridge();
  const result = await runBleOperationFrames({
    channel: 'ble-v2', bridge, mac: MAC, frames: ['01', '02'],
    auth: agent(), commandId: 'door.lock', vin: VIN, args: {}, now: 1,
  });
  assert.equal(result.frames, 2);
  assert.equal(bridge.calls.length, 2);
  assert.ok(BLE_OPERATION_TTL_MS > 0);
});

// ── R3 P1-1：ble.ts 二代操作显式帧预算 ─────────────────────────────────────

test('P1-1 ble.ts 二代操作显式设置有限 maxFrames，且预算内可完成、超预算硬停', async () => {
  const bleSrc = readFileSync(new URL('../apps/mobile/src/core/ble.ts', import.meta.url), 'utf8');
  // 生产常量必须存在且为正整数（严禁 0 表示无限）。
  const budgetMatch = bleSrc.match(/export const BLE_V2_MAX_FRAMES_PER_OPERATION\s*=\s*(\d+)/);
  assert.ok(budgetMatch, '缺少 BLE_V2_MAX_FRAMES_PER_OPERATION 常量');
  const budget = Number(budgetMatch![1]);
  assert.ok(Number.isInteger(budget) && budget > 0, '帧预算必须为正整数，禁止 0（无限）');
  // 协议必要帧：三段握手 + 命令帧 = 4，预算须不小于它且留有有限余量。
  assert.ok(budget >= 4 && budget <= 32, `帧预算 ${budget} 应为“必要帧+有限余量”的合理值`);
  // 生产接线必须把该常量传给 beginBleOperation（不是缺失→默认 0 无限）。
  assert.match(
    bleSrc,
    /beginBleOperation\(\{[\s\S]{0,200}?channel:\s*'ble-v2'[\s\S]{0,200}?maxFrames:\s*BLE_V2_MAX_FRAMES_PER_OPERATION/,
    'ble.ts 的 beginBleOperation 必须显式传 maxFrames: BLE_V2_MAX_FRAMES_PER_OPERATION',
  );

  // 合法（4 帧协议必要帧）在真实预算内可完成。
  resetControlGate();
  const okBridge = recordingBridge();
  const ok = await runBleOperationFrames({
    channel: 'ble-v2', bridge: okBridge, mac: MAC, frames: ['01', '02', '03', '04'],
    auth: agent(), commandId: 'door.lock', vin: VIN, args: {}, now: 1, maxFrames: budget,
  });
  assert.equal(ok.frames, 4);
  assert.equal(okBridge.calls.length, 4);

  // 超过预算（budget+1 帧）在写第 budget+1 帧前被闸门硬拒，且不再调用原生写帧。
  resetControlGate();
  const overBridge = recordingBridge();
  const frames = Array.from({ length: budget + 1 }, (_v, i) => (i % 2 === 0 ? '01' : '02'));
  await assert.rejects(
    runBleOperationFrames({
      channel: 'ble-v2', bridge: overBridge, mac: MAC, frames,
      auth: agent(), commandId: 'door.lock', vin: VIN, args: {}, now: 1, maxFrames: budget,
    }),
    (error: unknown) => {
      assert.ok(error instanceof ControlGateError);
      assert.equal(error.code, 'blocked');
      return true;
    },
  );
  assert.equal(overBridge.calls.length, budget, '超预算后不得再产生原生写帧');
});

// ── R3 P1-3：V3 异步建链取消/失败失效与清理 ───────────────────────────────

const V3_MAC = 'AA:BB:CC:DD:EE:01';

function v3Bridge(connect: () => Promise<unknown>) {
  const calls = { connect: 0, write: 0, disconnect: [] as string[] };
  const bridge = {
    connectV3: () => { calls.connect += 1; return connect(); },
    write: async () => { calls.write += 1; },
    disconnect: async (mac: string) => { calls.disconnect.push(mac); },
    dumpV3Topology: async () => ({ services: [] }),
    onData: () => () => {},
  } as never;
  return { bridge, calls };
}

test('P1-3 ① 延迟 connectV3 期间先 disconnect 再 resolve：不发布 matched，且主动清理迟到原生连接', async () => {
  resetControlGate();
  let resolveConnect!: (value: unknown) => void;
  const { bridge, calls } = v3Bridge(() => new Promise((resolve) => { resolveConnect = resolve; }));
  const transport = createV3NativeTransport(bridge);
  const connectP = transport.connect({ mac: V3_MAC } as never);
  await new Promise((r) => setTimeout(r, 0)); // 确保 connectV3 已调用、处于挂起
  await transport.disconnect(); // 建链返回前取消
  resolveConnect({ matched: true, topology: { services: [], negotiatedMtu: 185 } });
  await connectP;

  assert.equal(transport.matched, false, '取消后不得发布 matched=true');
  assert.equal(transport.topology, null, '取消后不得发布连接态拓扑');
  assert.deepEqual(calls.disconnect, [V3_MAC], '迟到的原生连接必须被主动 disconnect 清理');
  await assert.rejects(transport.write('01'), /v3_not_connected/, '不得出现“已匹配但 v3_not_connected”矛盾态');
});

test('P1-3 ② connectV3 失败抛错：句柄收回，后续写帧干净拒绝', async () => {
  resetControlGate();
  const { bridge } = v3Bridge(async () => { throw new Error('connect failed'); });
  const transport = createV3NativeTransport(bridge);
  await assert.rejects(transport.connect({ mac: V3_MAC } as never), /connect failed/);
  assert.equal(transport.matched, false);
  await assert.rejects(transport.write('01'), /v3_not_connected/);
});

test('P1-3 ③ connectV3 失败后重新 connect：新会话正常建立并可写帧', async () => {
  resetControlGate();
  let mode: 'reject' | 'ok' = 'reject';
  const { bridge, calls } = v3Bridge(async () => {
    if (mode === 'reject') throw new Error('boom');
    return { matched: true, topology: { services: [], negotiatedMtu: 185 } };
  });
  const transport = createV3NativeTransport(bridge);
  await assert.rejects(transport.connect({ mac: V3_MAC } as never), /boom/);
  mode = 'ok';
  await transport.connect({ mac: V3_MAC } as never);
  assert.equal(transport.matched, true);
  await transport.write('01');
  assert.equal(calls.write, 1, '重新连接后应能正常写帧');
});

// ── R4 P1：同/异 MAC 重连交错，旧尝试迟到不得误断新连接 ─────────────────────

interface PendingConnect {
  mac: string;
  resolve: (value: unknown) => void;
  reject: (error: unknown) => void;
}

/** 按 MAC 记录原生连接状态的假桥：可手动按 MAC 完成/失败建链，写入按 MAC 是否已连接判定。 */
function v3MacBridge() {
  const connected = new Set<string>();
  const calls = { connect: [] as string[], write: [] as string[], disconnect: [] as string[] };
  const pending: PendingConnect[] = [];
  const bridge = {
    connectV3: (opts: { mac: string }) => {
      calls.connect.push(opts.mac);
      return new Promise<unknown>((resolve, reject) => { pending.push({ mac: opts.mac, resolve, reject }); });
    },
    write: async (mac: string) => {
      if (!connected.has(mac)) throw new Error(`write to disconnected ${mac}`);
      calls.write.push(mac);
    },
    disconnect: async (mac: string) => {
      connected.delete(mac);
      calls.disconnect.push(mac);
    },
    dumpV3Topology: async () => ({ services: [] }),
    onData: () => () => {},
  } as never;
  const settle = (mac: string, topology: { services: never[]; negotiatedMtu: number }) => {
    const index = pending.findLastIndex((p) => p.mac === mac);
    assert.ok(index >= 0, `没有待完成的 ${mac} 建链`);
    const [entry] = pending.splice(index, 1);
    connected.add(mac);
    entry!.resolve({ matched: true, topology });
  };
  const fail = (mac: string, error: Error) => {
    const index = pending.findLastIndex((p) => p.mac === mac);
    assert.ok(index >= 0, `没有待完成的 ${mac} 建链`);
    const [entry] = pending.splice(index, 1);
    entry!.reject(error);
  };
  return { bridge, calls, connected, settle, fail };
}

const MAC_A = 'AA:BB:CC:DD:EE:0A';
const MAC_B = 'AA:BB:CC:DD:EE:0B';
const TOPO_HI = { services: [] as never[], negotiatedMtu: 185 };
const TOPO_LO = { services: [] as never[], negotiatedMtu: 130 };

test('R4-P1 ① 显式 disconnect 后旧尝试迟到 resolve：断开该 MAC，且不发布 matched', async () => {
  resetControlGate();
  const fake = v3MacBridge();
  const transport = createV3NativeTransport(fake.bridge);
  const connectP = transport.connect({ mac: MAC_A } as never);
  await new Promise((r) => setTimeout(r, 0));
  await transport.disconnect();
  fake.settle(MAC_A, TOPO_HI); // 迟到建链成功
  await connectP;

  assert.equal(transport.matched, false, '取消后不得发布 matched');
  assert.deepEqual(fake.calls.disconnect, [MAC_A], '必须清理迟到的原生连接');
  assert.equal(fake.connected.has(MAC_A), false);
  await assert.rejects(transport.write('01'), /v3_not_connected/);
});

test('R4-P1 ② 异 MAC 重叠：B(mac2) 先成功，A(mac1) 迟到仅断 mac1，mac2 仍可写', async () => {
  resetControlGate();
  const fake = v3MacBridge();
  const transport = createV3NativeTransport(fake.bridge);
  const aP = transport.connect({ mac: MAC_A } as never); // A 在途
  await new Promise((r) => setTimeout(r, 0));

  const bP = transport.connect({ mac: MAC_B } as never); // B 触发取消 A 后新建
  await new Promise((r) => setTimeout(r, 0));
  fake.settle(MAC_B, TOPO_HI); // B 先成功
  await bP;
  assert.equal(transport.matched, true);
  assert.equal(transport.topology?.negotiatedMtu, 185);

  fake.settle(MAC_A, TOPO_LO); // A 迟到 resolve
  await aP;

  assert.deepEqual(fake.calls.disconnect, [MAC_A], '只应断开迟到的 mac1');
  assert.equal(fake.connected.has(MAC_B), true, 'mac2 必须保持连接');
  assert.equal(transport.matched, true, '不应被迟到尝试覆盖为未匹配');
  assert.equal(transport.topology?.negotiatedMtu, 185);
  await transport.write('01'); // 必须写入成功（B 仍连接）
  assert.deepEqual(fake.calls.write, [MAC_B]);
});

test('R4-P1 ③ 同 MAC 重叠：B 先成功(MTU185)，A 迟到(MTU130)不得断 mac，B 仍可写', async () => {
  resetControlGate();
  const fake = v3MacBridge();
  const transport = createV3NativeTransport(fake.bridge);
  const aP = transport.connect({ mac: MAC_A } as never); // A 在途（同 MAC）
  await new Promise((r) => setTimeout(r, 0));

  const bP = transport.connect({ mac: MAC_A } as never); // B 同 MAC
  await new Promise((r) => setTimeout(r, 0));
  fake.settle(MAC_A, TOPO_HI); // B 先成功
  await bP;
  assert.equal(transport.matched, true);
  assert.equal(transport.topology?.negotiatedMtu, 185);

  fake.settle(MAC_A, TOPO_LO); // A 迟到 resolve（MTU 不同）
  await aP;

  assert.deepEqual(fake.calls.disconnect, [], '同 MAC 有新尝试时不得断开该 MAC');
  assert.equal(fake.connected.has(MAC_A), true, 'mac 必须保持连接');
  assert.equal(transport.matched, true);
  assert.equal(transport.topology?.negotiatedMtu, 185, 'B 的 MTU 185 不得被 A 的 130 覆盖');
  await transport.write('01');
  assert.deepEqual(fake.calls.write, [MAC_A]);
});
