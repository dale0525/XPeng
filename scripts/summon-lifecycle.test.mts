/**
 * 召唤会话所有权/串行化接缝单测（Issue #35 · R3 P1-2）。
 *
 * `summon.ts` 依赖 react-native 无法在 Node 直接加载，故把「进入/退出并发时 grant 与
 * 回调归属」抽到纯 TS `SummonCoordinator`，这里直接测试真实协调器：
 * ① 已有活跃人工会话时第二次进入失败不得动原会话 grant/回调；
 * ② 退出异步等待期间发起新进入，旧退出收尾不得清空新会话 grant/回调。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SummonCoordinator } from '../apps/mobile/src/core/summon-lifecycle.ts';
import { ControlGateError } from '../packages/protocol/src/ai-control-gate.ts';
import type { BleOperationGrant } from '../packages/protocol/src/ai-control-gate.ts';
import type { ControlAuthContext } from '../packages/protocol/src/ai-contracts.ts';

interface FakeGrant extends BleOperationGrant {
  readonly id: number;
  readonly isAlive: boolean;
}

function makeGrant(id: number): FakeGrant {
  let alive = true;
  return {
    id,
    origin: 'human',
    channel: 'summon',
    isAgent: false,
    nextFrameAllowance: () => null,
    finish: () => { alive = false; },
    revoke: () => { alive = false; },
    isActive: () => alive,
    get isAlive() { return alive; },
  } as FakeGrant;
}

function harness() {
  const grants: FakeGrant[] = [];
  let grantSeq = 0;
  let active = false;
  let interrupt: ((message: string) => void) | null = null;
  let enterImpl: () => Promise<void> = async () => { active = true; };
  let exitImpl: () => Promise<void> = async () => { active = false; };
  let enterCalls = 0;
  const coordinator = new SummonCoordinator({
    beginGrant: (auth?: ControlAuthContext) => {
      if (auth?.origin === 'agent') throw new ControlGateError('forbidden', 'summon forbidden for agent');
      const g = makeGrant(++grantSeq);
      grants.push(g);
      return g as BleOperationGrant;
    },
    isSessionActive: () => active,
    enterSession: () => { enterCalls += 1; return enterImpl(); },
    exitSession: () => exitImpl(),
    setInterruptCallback: (cb) => { interrupt = cb; },
  });
  return {
    coordinator,
    grants,
    getActive: () => active,
    setActive: (v: boolean) => { active = v; },
    getInterrupt: () => interrupt,
    setEnter: (fn: () => Promise<void>) => { enterImpl = fn; },
    setExit: (fn: () => Promise<void>) => { exitImpl = fn; },
    getEnterCalls: () => enterCalls,
  };
}

const agent: ControlAuthContext = { origin: 'agent', uid: 'uid-1', vin: 'VIN123' };

test('① 活跃人工召唤会话中第二次进入被拒：原会话 grant/回调保持不变且仍可写帧', async () => {
  const h = harness();
  const cbA = (_m: string) => {};
  const first = await h.coordinator.enter(cbA);
  assert.equal(first.ok, true);
  assert.equal(h.getActive(), true);
  const originalGrant = h.coordinator.currentGrant();
  assert.ok(originalGrant && originalGrant.isActive());
  assert.equal(h.getInterrupt(), cbA);

  // agent 第二次进入：beginGrant 抛 forbidden → 被拒，且绝不撤销原 grant。
  const second = await h.coordinator.enter((_m: string) => {}, agent);
  assert.equal(second.ok, false);
  assert.equal(h.coordinator.currentGrant(), originalGrant, '原会话 grant 不得被替换/清空');
  assert.equal(originalGrant!.isActive(), true, '原会话 grant 必须仍有效（心跳/松手可继续写帧）');
  assert.equal(h.getInterrupt(), cbA, '原会话中断回调不得被覆盖');

  // 该 grant 仍可用于写帧（模拟松手）。
  assert.doesNotThrow(() => originalGrant!.nextFrameAllowance());
});

test('① 活跃会话中第二次 human 进入为幂等：不替换原 grant/回调，新申请的局部 grant 被撤销', async () => {
  const h = harness();
  const cbA = (_m: string) => {};
  await h.coordinator.enter(cbA);
  const originalGrant = h.coordinator.currentGrant();
  const second = await h.coordinator.enter((_m: string) => {});
  assert.equal(second.ok, true);
  assert.equal(h.coordinator.currentGrant(), originalGrant);
  assert.equal(h.getInterrupt(), cbA);
  // 第二次申请了一个局部 grant，但必须已被撤销（不是活跃的那个）。
  const local = h.grants[h.grants.length - 1]!;
  assert.notEqual(local, originalGrant);
  assert.equal(local.isActive(), false, '被拒的第二次进入应用完即撤销其局部 grant');
});

test('② 退出异步等待期间发起新进入：旧退出收尾不得清空新会话 grant/回调', async () => {
  const h = harness();
  const cbA = (_m: string) => {};
  await h.coordinator.enter(cbA);
  const grantA = h.coordinator.currentGrant();
  assert.ok(grantA && grantA.isActive());

  // 让退出挂起（模拟异步退出等待）。
  let releaseExit!: () => void;
  const exitGate = new Promise<void>((resolve) => { releaseExit = resolve; });
  h.setExit(async () => { await exitGate; h.setActive(false); });

  const exitP = h.coordinator.exit();
  // 退出等待期间发起新进入（串行队列：会排在退出之后）。
  const cbB = (_m: string) => {};
  const enterP = h.coordinator.enter(cbB);

  releaseExit();
  await exitP;
  const newEnter = await enterP;

  assert.equal(newEnter.ok, true);
  assert.equal(h.getActive(), true);
  const grantB = h.coordinator.currentGrant();
  assert.ok(grantB, '新会话必须有 grant');
  assert.notEqual(grantB, grantA, '新会话应使用新 grant');
  assert.equal(grantB!.isActive(), true, '旧退出收尾不得清空新会话 grant');
  assert.equal(h.getInterrupt(), cbB, '新会话回调应为 cbB，不被旧退出清空');
  assert.equal(grantA!.isActive(), false, '旧会话 grant 已被其自身退出收尾关闭');
});

test('R4 退出抛错且会话已停用后清空残留：再次进入须真实执行 enterSession 并接管新 grant/回调', async () => {
  const h = harness();
  const cbA = (_m: string) => {};
  await h.coordinator.enter(cbA);
  const grantA = h.coordinator.currentGrant();
  assert.ok(grantA && grantA.isActive());
  assert.equal(h.getEnterCalls(), 1);

  // 退出把真实会话置为停用后抛错（模拟退出异常）。
  h.setExit(async () => { h.setActive(false); throw new Error('exit boom'); });
  await assert.rejects(h.coordinator.exit(), /exit boom/, '退出异常应向调用方冒泡');

  // 尽管退出抛错，会话已停用，残留 grant 必须被清理。
  assert.equal(h.coordinator.currentGrant(), undefined, '退出异常且会话已停用后不得残留 grant');
  assert.equal(grantA!.isActive(), false, '旧 grant 必须已关闭');
  assert.equal(h.getInterrupt(), null, '旧回调必须已清空');

  // 再次进入必须真实执行第 2 次 enterSession 并接管。
  h.setEnter(async () => { h.setActive(true); });
  const cbB = (_m: string) => {};
  const second = await h.coordinator.enter(cbB);
  assert.equal(second.ok, true);
  assert.equal(h.getEnterCalls(), 2, '再次进入必须真实调用 enterSession，而非误判残留直接报成功');
  assert.equal(h.getActive(), true);
  const grantB = h.coordinator.currentGrant();
  assert.ok(grantB && grantB !== grantA, '必须接管为新 grant');
  assert.equal(grantB!.isActive(), true);
  assert.equal(h.getInterrupt(), cbB, '必须接管为新回调');
});
