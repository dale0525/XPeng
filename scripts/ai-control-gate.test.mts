/**
 * 双物理出口安全闸单测（Issue #35）。
 *
 * 覆盖：human 直通；agent 敏感动作无票/过期 60s/重复消费/跨 UID/跨 VIN/跨动作/篡改参数
 * 全拒；forbidden 持票仍拒；未知命令 fail-closed；全部确认集覆盖；BLE 写帧安全出口校验。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  BLE_WRITE_NONCE_TTL_MS,
  CONFIRMATION_TICKET_TTL_MS,
  ControlGateError,
  SENSITIVE_COMMAND_IDS,
  assertControlAllowed,
  authorizedBleWrite,
  canonicalArgsHash,
  canonicalizeArgs,
  classifyCommandRisk,
  consumeBleWriteNonce,
  issueBleWriteNonce,
  issueConfirmationTicket,
  resetControlGate,
} from '../packages/protocol/src/ai-control-gate.ts';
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

test('BLE human 对所有渠道直通（零行为回归）', async () => {
  for (const channel of ['ble-v2', 'summon', 'pile', 'ble-v3'] as const) {
    let called = 0;
    const result = await authorizedBleWrite({ channel }, async () => {
      called += 1;
      return 'ok';
    });
    assert.equal(result, 'ok');
    assert.equal(called, 1);
  }
});

test('BLE agent：summon / pile / 三代渠道硬拒，且绝不调用 write', async () => {
  resetControlGate();
  for (const channel of ['summon', 'pile', 'ble-v3'] as const) {
    let called = 0;
    await assert.rejects(
      authorizedBleWrite({ channel, auth: agent() }, async () => {
        called += 1;
      }),
      (error: unknown) => {
        assert.ok(error instanceof ControlGateError);
        assert.equal(error.code, 'forbidden');
        return true;
      },
    );
    assert.equal(called, 0, `${channel} 渠道不应写帧`);
  }
});

test('BLE agent v2：缺一次性标记被拒；有效标记单次消费；重复/过期被拒', async () => {
  resetControlGate();
  // 缺标记。
  await assert.rejects(
    authorizedBleWrite({ channel: 'ble-v2', auth: agent() }, async () => undefined),
    (error: unknown) => {
      assert.ok(error instanceof ControlGateError);
      assert.equal(error.code, 'confirmation_required');
      return true;
    },
  );

  // 有效标记（经 auth.writeNonce）→ 写一次成功。
  const nonce = issueBleWriteNonce(0);
  let called = 0;
  await authorizedBleWrite({ channel: 'ble-v2', auth: agent({ writeNonce: nonce }), now: 1000 }, async () => {
    called += 1;
  });
  assert.equal(called, 1);
  // 重复消费同一标记被拒。
  await assert.rejects(
    authorizedBleWrite({ channel: 'ble-v2', auth: agent({ writeNonce: nonce }), now: 1500 }, async () => undefined),
    (error: unknown) => {
      assert.ok(error instanceof ControlGateError);
      assert.equal(error.code, 'confirmation_required');
      return true;
    },
  );

  // 过期标记被拒。
  const expiring = issueBleWriteNonce(0);
  await assert.rejects(
    authorizedBleWrite({ channel: 'ble-v2', auth: agent({ writeNonce: expiring }), now: BLE_WRITE_NONCE_TTL_MS }, async () => undefined),
    (error: unknown) => {
      assert.ok(error instanceof ControlGateError);
      assert.equal(error.code, 'confirmation_expired');
      return true;
    },
  );
});

test('BLE agent v2 带敏感 commandId 时须同时持凭证与标记', async () => {
  resetControlGate();
  const nonce = issueBleWriteNonce(0);
  // 有 nonce、有 commandId（敏感）但无票 → confirmation_required。
  await assert.rejects(
    authorizedBleWrite(
      { channel: 'ble-v2', auth: agent({ writeNonce: nonce }), commandId: 'door.unlock', vin: VIN, args: {}, now: 1 },
      async () => undefined,
    ),
    (error: unknown) => {
      assert.ok(error instanceof ControlGateError);
      assert.equal(error.code, 'confirmation_required');
      return true;
    },
  );

  // 补上凭证后可写。
  resetControlGate();
  const nonce2 = issueBleWriteNonce(0);
  const ticket = issueConfirmationTicket({ uid: UID, vin: VIN, commandId: 'door.unlock', args: {}, now: 0 });
  let called = 0;
  await authorizedBleWrite(
    { channel: 'ble-v2', auth: agent({ writeNonce: nonce2, ticket }), commandId: 'door.unlock', vin: VIN, args: {}, now: 1 },
    async () => {
      called += 1;
    },
  );
  assert.equal(called, 1);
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
