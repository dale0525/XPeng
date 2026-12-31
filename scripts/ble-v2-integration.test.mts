/**
 * Issue #57 / 3C：BLE V2 离线 Vault 与 refresh coordinator 的真实生产代码集成测试。
 *
 * 这里直接 import `apps/mobile/src/core/ble-v2-coordinator.ts`（ble.ts 使用的同一个
 * 协调器）以及 3A/3B 的 VaultStore / MaterialService / ContextService / 策略函数；
 * 不复制实现、不 mock 协调器逻辑，只注入内存 Vault backend 与可控网络 call。
 */
import assert from 'node:assert/strict';
import { createRequire, registerHooks } from 'node:module';
import { test } from 'node:test';
import {
  BleV2MaterialService,
  digestAuthData,
  isBleV2MaterialExhaustedError,
  type BleV2MaterialCall,
} from '../packages/protocol/src/ble-v2-material.ts';
import { BleV2ContextService } from '../packages/protocol/src/ble-v2-context.ts';
import {
  BleV2VaultStore,
  createSerialLock,
  createMemoryBleV2VaultBackend,
  type BleV2VaultBackend,
  type BleV2VaultRecord,
} from '../apps/mobile/src/core/ble-v2-vault.ts';
import {
  BLE_V2_OFFLINE_EXHAUSTED_MESSAGE,
  BLE_V2_OFFLINE_REJECTED_MESSAGE,
  BleV2VaultCoordinator,
  type BleV2Generation,
} from '../apps/mobile/src/core/ble-v2-coordinator.ts';
import {
  BleSession,
  isBleAuthenticationRejectedError,
  type BleTransport,
} from '../packages/protocol/src/ble-session.ts';
import { BleLink } from '../packages/protocol/src/ble-link.ts';
import { fromHex, toHex } from '../packages/protocol/src/bytes.ts';

const UID_A = 'uid-a';
const UID_B = 'uid-b';
const VIN_A = 'LDC61A2A1NG123456';
const VIN_B = 'LDC61A2A1NG654321';
const MAC_A = 'AA:BB:CC:DD:EE:01';
const MAC_B = 'AA:BB:CC:DD:EE:02';
const authPath = '/digital-key/v1/key/ble/getXpKeyAuthData';
const verifyPath = '/digital-key/v1/key/common/getVerifyCode';
const infoPath = '/digital-key/v2/key/ble/getBleInfo';
const NOW0 = 1_800_000_000_000;

const flush = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

async function waitFor(predicate: () => boolean, label: string): Promise<void> {
  for (let i = 0; i < 100; i += 1) {
    if (predicate()) return;
    await flush();
  }
  throw new Error(`timed out waiting for ${label}`);
}

function contextFixture(vin: string, mac = MAC_A) {
  return { vin, mac, keyMac: mac, messageId: 1 };
}

function baseRecord(nowMs: number, overrides: Partial<BleV2VaultRecord> = {}): BleV2VaultRecord {
  return {
    version: 1,
    uid: UID_A,
    vin: VIN_A,
    bleInfo: contextFixture(VIN_A),
    cardNo: 'card-fixture',
    verifyCode: { code: '123456', index: 1 },
    authDataList: ['b25l', 'dHdv', 'dHJlZQ=='],
    consumedDigests: [],
    fetchedAtMs: nowMs - 60_000,
    lastAttemptMs: nowMs - 60_000,
    failCount: 0,
    lastRejectedAtMs: null,
    offlineConsumedSinceRefresh: false,
    ...overrides,
  };
}

interface Harness {
  backend: BleV2VaultBackend;
  store: BleV2VaultStore;
  materials: BleV2MaterialService;
  contexts: BleV2ContextService;
  coordinator: BleV2VaultCoordinator;
  calls: Array<{ path: string; body: unknown }>;
  gen: BleV2Generation;
  clock: { nowMs: number };
  authList: string[];
  verifyCode: string;
  failWrite: { value: boolean };
  failClear: { value: boolean };
  diagnostics: string[];
  activated: Array<{ uid: string; vin: string; mac: string }>;
  lock: ReturnType<typeof createSerialLock>;
  setMac(mac: string): void;
  setExtra(extra: Record<string, unknown> | null): void;
  setGate(gatePromise: Promise<void> | null): void;
}

function makeHarness(options: { online?: boolean; nowMs?: number } = {}): Harness {
  const nowMs = options.nowMs ?? NOW0;
  const memory = createMemoryBleV2VaultBackend();
  const failWrite = { value: false };
  const failClear = { value: false };
  const backend: BleV2VaultBackend = {
    readBleMaterial: (uid, vin) => memory.readBleMaterial(uid, vin),
    writeBleMaterial: (uid, vin, payload) => (
      failWrite.value ? Promise.resolve(false) : memory.writeBleMaterial(uid, vin, payload)
    ),
    deleteBleMaterial: (uid, vin) => memory.deleteBleMaterial(uid, vin),
    clearBleMaterialsForAccount: (uid) => (
      failClear.value ? Promise.reject(new Error('native clear failed')) : memory.clearBleMaterialsForAccount(uid)
    ),
    retryPendingBleMaterialClears: () => memory.retryPendingBleMaterialClears(),
  };
  const store = new BleV2VaultStore(backend);
  const calls: Array<{ path: string; body: unknown }> = [];
  const clock = { nowMs };
  const gen: BleV2Generation = { accountGeneration: 0, vehicleGeneration: 0 };
  let gate: Promise<void> | null = null;
  const authList = ['b25l', 'dHdv'];
  const state: { authList: string[]; verifyCode: string; mac: string; extra: Record<string, unknown> | null } = {
    authList, verifyCode: '123456', mac: MAC_A, extra: null,
  };

  const materialCall: BleV2MaterialCall = async (path, body) => {
    calls.push({ path, body });
    if (gate) await gate;
    if (path === authPath) {
      return { cardNo: 'card-fetched', authDataList: [...state.authList] };
    }
    if (path === verifyPath) {
      return { verifyCodes: { '1': { code: state.verifyCode, index: 1 } } };
    }
    throw new Error(`unexpected material path ${path}`);
  };
  const contextCall: BleV2MaterialCall = async (path, body) => {
    calls.push({ path, body });
    if (gate) await gate;
    if (path === infoPath) return { macAddress: state.mac, ...(state.extra ?? {}) };
    throw new Error(`unexpected context path ${path}`);
  };
  const materials = new BleV2MaterialService(materialCall);
  const contexts = new BleV2ContextService(contextCall, materials);
  const diagnostics: string[] = [];
  const activated: Array<{ uid: string; vin: string; mac: string }> = [];
  const lock = createSerialLock();
  const coordinator = new BleV2VaultCoordinator({
    store,
    materials,
    contexts,
    lock,
    fetchContext: (account, vin) => contexts.fetchRemote(account, vin),
    getGeneration: () => gen,
    now: () => clock.nowMs,
    online: options.online !== false,
    diagnostic: (line) => diagnostics.push(line),
    onContextActivated: (uid, vin, context) => { activated.push({ uid, vin, mac: context.mac }); },
  });

  return {
    backend,
    store,
    materials,
    contexts,
    coordinator,
    calls,
    gen,
    clock,
    get authList() { return state.authList; },
    set authList(value: string[]) { state.authList = value; },
    get verifyCode() { return state.verifyCode; },
    set verifyCode(value: string) { state.verifyCode = value; },
    failWrite,
    failClear,
    diagnostics,
    activated,
    lock,
    setMac(mac) { state.mac = mac; },
    setExtra(extra) { state.extra = extra; },
    setGate(next) {
      gate = next;
    },
  };
}

function makeDeferredGate(): {
  promise: Promise<void>;
  release: () => void;
  reject: (reason?: unknown) => void;
} {
  let release = (): void => {};
  let reject = (_reason?: unknown): void => {};
  const promise = new Promise<void>((resolve, rej) => {
    release = resolve;
    reject = rej;
  });
  return { promise, release, reject };
}

test('1. 离线冷启动：hydrate 加载 bleInfo/verifyCode/authDataList，0 次 HTTP', async () => {
  const h = makeHarness({ online: false });
  await h.store.save(baseRecord(h.clock.nowMs));
  const record = await h.coordinator.hydrate(UID_A, VIN_A);
  assert.equal(record?.vin, VIN_A);
  assert.equal(h.calls.length, 0, 'offline hydrate must not issue HTTP');
  assert.deepEqual(h.contexts.peek(UID_A, VIN_A), contextFixture(VIN_A));
  assert.equal(h.materials.hasMaterial(UID_A, VIN_A), true);
  assert.deepEqual(h.materials.peekVerifyCode(UID_A, VIN_A), { code: '123456', index: 1 });
  assert.equal(h.materials.remaining(UID_A, VIN_A), 3);
  const view = h.coordinator.getView(UID_A, VIN_A);
  assert.equal(view.hasCache, true);
  assert.equal(view.remaining, 3);
  assert.equal(view.online, false);
  assert.equal(view.fetchedAtMs, h.clock.nowMs - 60_000);
  const verify = await h.coordinator.authVerifyCode(UID_A, VIN_A);
  assert.equal(verify, '123456');
  assert.equal(h.materials.remaining(UID_A, VIN_A), 3);
  assert.equal(h.calls.length, 0);
});

test('2. peekVerifyCode / 鉴权取 verifyCode 不消耗 authData（离线与在线）', async () => {
  const offline = makeHarness({ online: false });
  await offline.store.save(baseRecord(offline.clock.nowMs));
  const code = await offline.coordinator.authVerifyCode(UID_A, VIN_A);
  assert.equal(code, '123456');
  assert.equal(offline.calls.length, 0);
  assert.equal(offline.materials.remaining(UID_A, VIN_A), 3);
  assert.deepEqual(offline.materials.exportSnapshot(UID_A, VIN_A)?.consumedDigests, []);
  // 直接连续 peek 也不消耗队首。
  const before = offline.materials.exportSnapshot(UID_A, VIN_A)!;
  assert.equal(offline.materials.peekVerifyCode(UID_A, VIN_A)?.code, '123456');
  assert.deepEqual(offline.materials.exportSnapshot(UID_A, VIN_A), before);

  const online = makeHarness({ online: true });
  online.authList = ['b25l', 'dHdv'];
  const onlineCode = await online.coordinator.authVerifyCode(UID_A, VIN_A);
  assert.equal(onlineCode, '123456');
  assert.equal(online.calls.length, 2, 'online auth material prep fetches auth + verify only');
  assert.equal(online.materials.remaining(UID_A, VIN_A), 2);
  assert.deepEqual(online.materials.exportSnapshot(UID_A, VIN_A)?.consumedDigests, []);
});

test('3. save() false：拒绝发帧并归还内存队首/摘要，Vault 保持旧记录', async () => {
  const h = makeHarness({ online: false });
  const seeded = baseRecord(h.clock.nowMs);
  await h.store.save(seeded);
  await h.coordinator.hydrate(UID_A, VIN_A);
  h.failWrite.value = true;
  await assert.rejects(
    h.coordinator.prepareWrite(UID_A, VIN_A),
    /本地离线蓝牙凭证保存失败，已取消本次蓝牙指令/,
  );
  const snapshot = h.materials.exportSnapshot(UID_A, VIN_A)!;
  assert.equal(h.materials.remaining(UID_A, VIN_A), 3);
  assert.deepEqual(snapshot.authDataList, ['b25l', 'dHdv', 'dHJlZQ==']);
  assert.deepEqual(snapshot.consumedDigests, []);
  const persisted = await h.store.load(UID_A, VIN_A);
  assert.deepEqual(persisted?.authDataList, ['b25l', 'dHdv', 'dHJlZQ==']);
  assert.deepEqual(persisted?.consumedDigests, []);
  assert.equal(persisted?.offlineConsumedSinceRefresh, false);
  // 恢复写入后首条仍是 b25l（没有因为落盘失败丢队首）。
  h.failWrite.value = false;
  const commit = await h.coordinator.prepareWrite(UID_A, VIN_A);
  assert.equal(commit.material.message, 'b25l');
});

test('4. 零写帧失败归还队首并落盘；发过写帧后失败绝不归还', async () => {
  const h = makeHarness({ online: false });
  await h.store.save(baseRecord(h.clock.nowMs));
  await h.coordinator.hydrate(UID_A, VIN_A);

  const commit1 = await h.coordinator.prepareWrite(UID_A, VIN_A);
  assert.equal(commit1.material.message, 'b25l');
  assert.equal(h.materials.remaining(UID_A, VIN_A), 2);
  assert.deepEqual(
    await h.store.load(UID_A, VIN_A).then((r) => r?.consumedDigests),
    [digestAuthData('b25l')],
  );
  // 写前失败：writesAfter === writesBefore → 归还并写回 Vault。
  await h.coordinator.handleWriteFailure(commit1, 10, 10);
  assert.equal(h.materials.remaining(UID_A, VIN_A), 3);
  const restored = await h.store.load(UID_A, VIN_A);
  assert.deepEqual(restored?.authDataList, ['b25l', 'dHdv', 'dHJlZQ==']);
  assert.deepEqual(restored?.consumedDigests, []);
  assert.equal(restored?.offlineConsumedSinceRefresh, false);

  const commit2 = await h.coordinator.prepareWrite(UID_A, VIN_A);
  assert.equal(commit2.material.message, 'b25l');
  // 已发过 1 帧写帧：绝不归还。
  await h.coordinator.handleWriteFailure(commit2, 10, 11);
  assert.equal(h.materials.remaining(UID_A, VIN_A), 2);
  const afterFrame = await h.store.load(UID_A, VIN_A);
  assert.deepEqual(afterFrame?.authDataList, ['dHdv', 'dHJlZQ==']);
  assert.deepEqual(afterFrame?.consumedDigests, [digestAuthData('b25l')]);
  assert.equal(afterFrame?.offlineConsumedSinceRefresh, true);
  const next = await h.coordinator.prepareWrite(UID_A, VIN_A);
  assert.equal(next.material.message, 'dHdv');
});

test('5. 离线余量 0：抛出明确中文错误并给出离线凭证用完提示', async () => {
  const h = makeHarness({ online: false });
  await h.store.save(baseRecord(h.clock.nowMs, { authDataList: ['b25l'] }));
  await h.coordinator.hydrate(UID_A, VIN_A);

  const last = await h.coordinator.prepareWrite(UID_A, VIN_A);
  assert.equal(last.material.message, 'b25l');
  const view = h.coordinator.getView(UID_A, VIN_A);
  assert.equal(view.remaining, 0);
  assert.equal(view.hint, BLE_V2_OFFLINE_EXHAUSTED_MESSAGE);
  assert.equal(BLE_V2_OFFLINE_EXHAUSTED_MESSAGE, '离线蓝牙凭证已用完，请联网补充，或使用实体钥匙 / NFC 卡');

  await assert.rejects(
    h.coordinator.prepareWrite(UID_A, VIN_A),
    (error: unknown) => {
      assert.equal((error as Error).message, BLE_V2_OFFLINE_EXHAUSTED_MESSAGE);
      assert.equal(isBleV2MaterialExhaustedError(error), true);
      return true;
    },
  );
  assert.equal(h.calls.length, 0);
});

test('6. 离线连续 2 次拒收提示；ACK 200 / 恢复联网强刷清零计数', async () => {
  const h = makeHarness({ online: false });
  await h.store.save(baseRecord(h.clock.nowMs));
  await h.coordinator.hydrate(UID_A, VIN_A);

  await h.coordinator.noteRejection(UID_A, VIN_A);
  assert.equal(h.coordinator.getView(UID_A, VIN_A).rejectedStreak, 1);
  assert.equal(h.coordinator.getView(UID_A, VIN_A).hint, null);
  await h.coordinator.noteRejection(UID_A, VIN_A);
  const view = h.coordinator.getView(UID_A, VIN_A);
  assert.equal(view.rejectedStreak, 2);
  assert.equal(view.hint, BLE_V2_OFFLINE_REJECTED_MESSAGE);
  assert.equal(
    BLE_V2_OFFLINE_REJECTED_MESSAGE,
    '本地蓝牙凭证可能已失效，请联网刷新；离线应急请使用实体钥匙 / NFC 卡',
  );
  const persisted = await h.store.load(UID_A, VIN_A);
  assert.ok(persisted?.lastRejectedAtMs !== null);

  // 任意 ACK 200 清零连续拒收计数（不改 lastRejectedAtMs，直到刷新成功覆盖）。
  h.coordinator.noteAckSuccess(UID_A, VIN_A);
  assert.equal(h.coordinator.getView(UID_A, VIN_A).rejectedStreak, 0);
  assert.equal(h.coordinator.getView(UID_A, VIN_A).hint, null);

  // 再次离线拒收 2 次后恢复联网：network_online 强刷并清零。
  await h.coordinator.noteRejection(UID_A, VIN_A);
  await h.coordinator.noteRejection(UID_A, VIN_A);
  assert.equal(h.coordinator.getView(UID_A, VIN_A).hint, BLE_V2_OFFLINE_REJECTED_MESSAGE);
  h.authList = ['bmV3MQ==', 'bmV3Mg=='];
  const refreshPromise = h.coordinator.setNetworkAvailable(true, { uid: UID_A, vin: VIN_A });
  assert.ok(refreshPromise, 'offline -> online with target should trigger network_online refresh');
  const outcome = await refreshPromise;
  assert.equal(outcome.attempted, true);
  assert.equal(outcome.ok, true);
  assert.equal(outcome.mode, 'replace');
  assert.equal(outcome.decision.reason, 'car_rejected');
  assert.ok(h.calls.some((c) => c.path === infoPath));
  assert.ok(h.calls.some((c) => c.path === authPath));
  assert.ok(h.calls.some((c) => c.path === verifyPath));
  const after = h.coordinator.getView(UID_A, VIN_A);
  assert.equal(after.online, true);
  assert.equal(after.rejectedStreak, 0);
  assert.equal(after.hint, null);
  assert.equal(after.remaining, 2);
  const record = await h.store.load(UID_A, VIN_A);
  assert.equal(record?.lastRejectedAtMs, null);
  assert.equal(record?.failCount, 0);
  assert.equal(record?.offlineConsumedSinceRefresh, false);
});

test('7. 并发 take 与刷新串行：atomicReplace 过滤已消费；在途写帧降级 append', async () => {
  // 7a: 手动刷新拉取期间并发 take（无在途写帧）→ 合并时 atomicReplace 过滤已消费摘要。
  const h1 = makeHarness({ online: true });
  await h1.store.save(baseRecord(h1.clock.nowMs));
  await h1.coordinator.hydrate(UID_A, VIN_A);
  h1.authList = ['b25l', 'dHdv', 'dHJlZQ==', 'Zm91cg=='];
  const gate1 = makeDeferredGate();
  h1.setGate(gate1.promise);
  const refresh1 = h1.coordinator.maybeRefresh(UID_A, VIN_A, 'manual');
  await waitFor(() => h1.calls.some((c) => c.path === authPath), 'refresh auth request');

  const commit1 = await h1.coordinator.prepareWrite(UID_A, VIN_A);
  assert.equal(commit1.material.message, 'b25l');
  assert.equal(h1.materials.remaining(UID_A, VIN_A), 2);
  gate1.release();
  const outcome1 = await refresh1;
  assert.equal(outcome1.attempted, true);
  assert.equal(outcome1.ok, true);
  assert.equal(outcome1.mode, 'replace');
  const snap1 = h1.materials.exportSnapshot(UID_A, VIN_A)!;
  assert.deepEqual(snap1.authDataList, ['dHdv', 'dHJlZQ==', 'Zm91cg==']);
  assert.deepEqual(snap1.consumedDigests, [digestAuthData('b25l')]);
  assert.equal(h1.materials.remaining(UID_A, VIN_A), 3);
  const next1 = await h1.coordinator.prepareWrite(UID_A, VIN_A);
  assert.equal(next1.material.message, 'dHdv');
  assert.deepEqual(h1.coordinator.getView(UID_A, VIN_A).lastAction, 'consume');

  // 7b: 刷新拉取期间出现写帧 → merge 时降级为 appendMerge（保留当前队首 + 追加）。
  const h2 = makeHarness({ online: true });
  await h2.store.save(baseRecord(h2.clock.nowMs));
  await h2.coordinator.hydrate(UID_A, VIN_A);
  h2.authList = ['Zm91cg==', 'Zml2ZQ=='];
  const gate2 = makeDeferredGate();
  h2.setGate(gate2.promise);
  const refresh2 = h2.coordinator.maybeRefresh(UID_A, VIN_A, 'manual');
  await waitFor(() => h2.calls.some((c) => c.path === authPath), 'refresh2 auth request');

  const commit2 = await h2.coordinator.prepareWrite(UID_A, VIN_A);
  assert.equal(commit2.material.message, 'b25l');
  h2.coordinator.beginWrite(UID_A, VIN_A);
  try {
    gate2.release();
    const outcome2 = await refresh2;
    assert.equal(outcome2.attempted, true);
    assert.equal(outcome2.ok, true);
    assert.equal(outcome2.mode, 'append');
    const snap2 = h2.materials.exportSnapshot(UID_A, VIN_A)!;
    assert.deepEqual(snap2.authDataList, ['dHdv', 'dHJlZQ==', 'Zm91cg==', 'Zml2ZQ==']);
    assert.deepEqual(snap2.consumedDigests, [digestAuthData('b25l')]);
    assert.equal(h2.materials.remaining(UID_A, VIN_A), 4);
  } finally {
    h2.coordinator.endWrite(UID_A, VIN_A);
  }
  const next2 = await h2.coordinator.prepareWrite(UID_A, VIN_A);
  assert.equal(next2.material.message, 'dHdv');
});

test('8. 刷新在途时 generation 变化：响应直接丢弃，不写回 Vault', async () => {
  const h = makeHarness({ online: true });
  const seeded = baseRecord(h.clock.nowMs);
  await h.store.save(seeded);
  await h.coordinator.hydrate(UID_A, VIN_A);
  h.authList = ['bmV3MQ==', 'bmV3Mg=='];
  const gate = makeDeferredGate();
  h.setGate(gate.promise);
  const refresh = h.coordinator.maybeRefresh(UID_A, VIN_A, 'manual');
  await waitFor(() => h.calls.some((c) => c.path === authPath), 'refresh auth request');
  // 模拟切车/切号：在途刷新响应必须被丢弃。
  h.gen.vehicleGeneration += 1;
  gate.release();
  const outcome = await refresh;
  assert.equal(outcome.attempted, true);
  assert.equal(outcome.discarded, true);
  assert.equal(outcome.ok, false);
  // 内存队列未被替换。
  const snap = h.materials.exportSnapshot(UID_A, VIN_A)!;
  assert.deepEqual(snap.authDataList, ['b25l', 'dHdv', 'dHJlZQ==']);
  assert.deepEqual(snap.consumedDigests, []);
  assert.equal(h.materials.remaining(UID_A, VIN_A), 3);
  // Vault 文件保持原样（未写回 fetchedAt/failCount/材料）。
  const persisted = await h.store.load(UID_A, VIN_A);
  assert.deepEqual(persisted, seeded);
  assert.equal(h.coordinator.getView(UID_A, VIN_A).refreshing, false);
});

test('多车隔离：clearVehicle 只删当前 (uid, vin)，同账号他车保留', async () => {
  const h = makeHarness({ online: false });
  await h.store.save(baseRecord(h.clock.nowMs));
  await h.store.save(baseRecord(h.clock.nowMs, {
    vin: VIN_B,
    bleInfo: contextFixture(VIN_B, MAC_B),
    authDataList: ['b3RoZXI='],
  }));
  await h.store.save(baseRecord(h.clock.nowMs, {
    uid: UID_B,
    bleInfo: contextFixture(VIN_A),
    authDataList: ['YWNjb3VudGI='],
  }));
  await h.coordinator.hydrate(UID_A, VIN_A);
  await h.coordinator.hydrate(UID_A, VIN_B);

  const deleted = await h.coordinator.clearVehicle(UID_A, VIN_A);
  assert.equal(deleted, true);
  assert.equal(await h.store.load(UID_A, VIN_A), null);
  assert.ok(await h.store.load(UID_A, VIN_B));
  assert.ok(await h.store.load(UID_B, VIN_A));
  assert.equal(h.contexts.get(UID_A, VIN_A), undefined);
  assert.equal(h.contexts.get(UID_A, VIN_B)?.vin, VIN_B);
  assert.equal(h.coordinator.getView(UID_A, VIN_A).hasCache, false);
  assert.equal(h.coordinator.getView(UID_A, VIN_B).hasCache, true);
});

// ── 审查回归：P1 ①–⑧/⑩ 与 P2 ①/② ──

test('P1① 纯缓存命中不重置 failCount/lastAttemptMs/离线消费/新鲜度/拒收时间', async () => {
  const h = makeHarness({ online: true });
  const now = h.clock.nowMs;
  const auth150 = Array.from({ length: 150 }, (_, i) => `m-${i}`);
  const seeded = baseRecord(now, {
    authDataList: auth150,
    fetchedAtMs: now - 13 * 3600_000,
    lastAttemptMs: now - 3600_000,
    failCount: 2,
    lastRejectedAtMs: now - 1800_000,
    offlineConsumedSinceRefresh: true,
  });
  await h.store.save(seeded);
  await h.coordinator.hydrate(UID_A, VIN_A);
  const outcome = await h.coordinator.recordPrepareSuccess(UID_A, VIN_A, { freshContext: false, freshMaterial: false });
  assert.equal(outcome.ok, true);
  const persisted = await h.store.load(UID_A, VIN_A);
  assert.equal(persisted?.fetchedAtMs, seeded.fetchedAtMs);
  assert.equal(persisted?.lastAttemptMs, seeded.lastAttemptMs);
  assert.equal(persisted?.failCount, 2);
  assert.equal(persisted?.offlineConsumedSinceRefresh, true);
  assert.equal(persisted?.lastRejectedAtMs, seeded.lastRejectedAtMs);
  assert.equal(persisted?.authDataList.length, 150);
  assert.equal(h.coordinator.getView(UID_A, VIN_A).fetchedAtMs, seeded.fetchedAtMs);
});

class FakeAuthTransport implements BleTransport {
  writes: string[] = [];
  data = new Set<(data: Uint8Array) => void>();
  lost = new Set<(reason: string) => void>();
  failAuth = false;
  connect = async (_mac: string) => {};
  disconnect = async () => {};
  onData(cb: (data: Uint8Array) => void) { this.data.add(cb); return () => this.data.delete(cb); }
  onDisconnect(cb: (reason: string) => void) { this.lost.add(cb); return () => this.lost.delete(cb); }
  emit(hex: string) { for (const cb of this.data) cb(fromHex(hex)); }
  async write(data: Uint8Array) {
    const hex = toHex(data);
    this.writes.push(hex);
    if (hex.startsWith('ef0104')) this.emit('ffdba7e0');
    else if (hex.startsWith('ef0110')) {
      this.emit(this.failAuth ? '08000e00000000000000' : '08000144463030482e32');
    } else if (hex.startsWith('ed1118')) this.emit('0281000000000000000002fc9800000000000000');
    else this.emit('007002000000c800000000');
  }
}

test('P1② 鉴权拒收分类覆盖单次/持链，普通断连与超时不归类', async () => {
  const authCipher = fromHex('db61b5b113d0870e6482ace4772c27e2');
  const options = {
    mac: MAC_A, keyMac: MAC_A, appN: fromHex('d4e5fee5'),
    createAuthCipher: async () => authCipher,
    frame: fromHex('ed1109000200000000020102'), commandCode: 2, timeoutMs: 20,
  };
  const io = new FakeAuthTransport();
  io.failAuth = true;
  await assert.rejects(new BleSession(io).execute(options), (error) => isBleAuthenticationRejectedError(error));

  const ioDrop = new FakeAuthTransport();
  ioDrop.write = async (data: Uint8Array) => {
    ioDrop.writes.push(toHex(data));
    if (ioDrop.writes.length === 1) for (const cb of ioDrop.lost) cb('link lost');
  };
  await assert.rejects(new BleSession(ioDrop).execute(options), (error) => !isBleAuthenticationRejectedError(error));

  const ioHold = new FakeAuthTransport();
  ioHold.failAuth = true;
  const rejected: string[] = [];
  const link = new BleLink(ioHold, async () => ({
    appN: fromHex('d4e5fee5'), keyMac: MAC_A, createAuthCipher: async () => authCipher,
  }), {
    baseDelayMs: 5, maxDelayMs: 5, reauthIntervalMs: 60_000,
    onAuthRejected: (context) => rejected.push(context),
  });
  await link.hold(MAC_A);
  await waitFor(() => rejected.length > 0, 'hold auth rejection');
  assert.deepEqual(rejected, ['hold']);
  await link.release();
});

test('P1④ 保存失败保留旧快照与旧冷却并返回 ok:false', async () => {
  const h = makeHarness({ online: true });
  const now = h.clock.nowMs;
  const seeded = baseRecord(now, {
    fetchedAtMs: now - 3600_000, failCount: 2, lastAttemptMs: now - 7200_000,
  });
  await h.store.save(seeded);
  await h.coordinator.hydrate(UID_A, VIN_A);
  h.failWrite.value = true;
  const prepare = await h.coordinator.recordPrepareSuccess(UID_A, VIN_A, { freshContext: false, freshMaterial: true });
  assert.deepEqual(prepare, { ok: false, reason: 'save_failed' });
  assert.equal(h.coordinator.getView(UID_A, VIN_A).fetchedAtMs, seeded.fetchedAtMs);

  h.authList = ['bmV3MQ=='];
  const outcome = await h.coordinator.maybeRefresh(UID_A, VIN_A, 'manual');
  assert.equal(outcome.attempted, true);
  assert.equal(outcome.ok, false);
  assert.equal(outcome.reason, 'save_failed');
  assert.equal(h.coordinator.getView(UID_A, VIN_A).fetchedAtMs, seeded.fetchedAtMs);
  assert.deepEqual(h.materials.exportSnapshot(UID_A, VIN_A)?.authDataList, seeded.authDataList);
  assert.equal(h.materials.remaining(UID_A, VIN_A), seeded.authDataList.length);
  const persisted = await h.store.load(UID_A, VIN_A);
  assert.equal(persisted?.fetchedAtMs, seeded.fetchedAtMs);
});

test('P1⑤ getBleInfo 拓扑字段解析、持久化与往返', async () => {
  const h = makeHarness({ online: true });
  h.setExtra({
    hv: 'H.2', partNo: '8810005DF10000',
    slaveMacList: [{ name: 'BLEFR', mac: 'dc:0d:30:b0:94:c4', hv: 'H.3', partNo: '8810016DG10000' }],
  });
  const outcome = await h.coordinator.maybeRefresh(UID_A, VIN_A, 'manual');
  assert.equal(outcome.ok, true);
  const ctx = h.contexts.get(UID_A, VIN_A)!;
  assert.equal(ctx.hv, 'H.2');
  assert.equal(ctx.partNo, '8810005DF10000');
  assert.deepEqual(ctx.slaveMacList, [
    { name: 'BLEFR', mac: 'DC:0D:30:B0:94:C4', hv: 'H.3', partNo: '8810016DG10000' },
  ]);
  const persisted = await h.store.load(UID_A, VIN_A);
  assert.deepEqual(persisted?.bleInfo, ctx);
  const h2 = makeHarness({ online: false });
  await h2.store.save(persisted!);
  await h2.coordinator.hydrate(UID_A, VIN_A);
  assert.deepEqual(h2.contexts.get(UID_A, VIN_A), ctx);
});

test('P1⑥ 空候选批不覆盖旧可用队列并返回 empty_after_dedupe', async () => {
  const h = makeHarness({ online: true });
  const now = h.clock.nowMs;
  await h.store.save(baseRecord(now, { authDataList: ['b25l', 'dHdv', 'dHJlZQ=='] }));
  await h.coordinator.hydrate(UID_A, VIN_A);
  const commit = await h.coordinator.prepareWrite(UID_A, VIN_A);
  assert.equal(commit.material.message, 'b25l');
  h.authList = ['b25l'];
  const outcome = await h.coordinator.maybeRefresh(UID_A, VIN_A, 'manual');
  assert.equal(outcome.ok, false);
  assert.equal(outcome.reason, 'empty_after_dedupe');
  assert.equal(h.materials.remaining(UID_A, VIN_A), 2);
  assert.deepEqual(h.materials.exportSnapshot(UID_A, VIN_A)?.authDataList, ['dHdv', 'dHJlZQ==']);
  const persisted = await h.store.load(UID_A, VIN_A);
  assert.equal(persisted?.fetchedAtMs, now - 60_000);
  assert.ok((persisted?.failCount ?? 0) > 0);
});

test('P1⑦ fetchRemote 纯拉取不写缓存；落盘后激活并同步新 MAC', async () => {
  const h = makeHarness({ online: true });
  await h.store.save(baseRecord(h.clock.nowMs));
  await h.coordinator.hydrate(UID_A, VIN_A);
  h.setMac(MAC_B);
  const freshContexts = new BleV2ContextService(async () => ({ macAddress: MAC_B }), h.materials);
  const fetched = await freshContexts.fetchRemote(UID_A, VIN_A);
  assert.equal(fetched.mac, MAC_B);
  assert.equal(freshContexts.get(UID_A, VIN_A), undefined);

  await h.coordinator.clearVehicle(UID_A, VIN_A);
  assert.equal(h.contexts.get(UID_A, VIN_A), undefined);
  h.authList = ['bmV3Mg=='];
  const outcome = await h.coordinator.maybeRefresh(UID_A, VIN_A, 'manual');
  assert.equal(outcome.ok, true);
  assert.equal(h.contexts.get(UID_A, VIN_A)?.mac, MAC_B);
  assert.deepEqual(h.activated.at(-1), { uid: UID_A, vin: VIN_A, mac: MAC_B });
  const persisted = await h.store.load(UID_A, VIN_A);
  assert.equal(persisted?.bleInfo?.mac, MAC_B);
  assert.equal(h.coordinator.getView(UID_A, VIN_A).hasCache, true);
});

test('P1⑩ clearAccount 排空每车锁，原生删除失败返回 ok:false', async () => {
  const h = makeHarness({ online: false });
  await h.store.save(baseRecord(h.clock.nowMs));
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const pending = h.lock.run(JSON.stringify([UID_A, VIN_A]), async () => { await gate; });
  let settled = false;
  const clearing = h.coordinator.clearAccount(UID_A).then((result) => {
    settled = true;
    return result;
  });
  await flush();
  assert.equal(settled, false, 'clearAccount must drain per-vehicle lock first');
  release();
  await pending;
  assert.deepEqual(await clearing, { ok: true, count: 1 });

  await h.store.save(baseRecord(h.clock.nowMs));
  h.failClear.value = true;
  assert.deepEqual(await h.coordinator.clearAccount(UID_A), { ok: false, count: 0 });
  assert.notEqual(await h.store.load(UID_A, VIN_A), null);
});

test('P2① 手动失败尝试不写 lastManualSucceededAtMs，成功才更新', async () => {
  const h = makeHarness({ online: true });
  await h.store.save(baseRecord(h.clock.nowMs));
  await h.coordinator.hydrate(UID_A, VIN_A);
  h.failWrite.value = true;
  const failed = await h.coordinator.maybeRefresh(UID_A, VIN_A, 'manual');
  assert.equal(failed.ok, false);
  const afterFail = h.coordinator.getView(UID_A, VIN_A);
  assert.equal(afterFail.manualLastAttemptMs, h.clock.nowMs);
  assert.equal(afterFail.manualLastSucceededAtMs, null);
  assert.equal(afterFail.manualInDebounce, true);
  h.failWrite.value = false;
  h.clock.nowMs += 61_000;
  const ok = await h.coordinator.maybeRefresh(UID_A, VIN_A, 'manual');
  assert.equal(ok.ok, true);
  const afterOk = h.coordinator.getView(UID_A, VIN_A);
  assert.equal(afterOk.manualLastSucceededAtMs, h.clock.nowMs);
  assert.ok(afterOk.manualLastSucceededAtMs! >= afterOk.manualLastAttemptMs!);
});


test('P1-2 prepare 候选隔离：保存失败不触碰旧队列/上下文/冷却，成功后提交', async () => {
  const h = makeHarness({ online: true });
  const now = h.clock.nowMs;
  const seeded = baseRecord(now, {
    authDataList: ['old-1', 'old-2'],
    fetchedAtMs: now - 3_600_000,
    lastRejectedAtMs: now - 1_800_000,
    offlineConsumedSinceRefresh: true,
  });
  await h.store.save(seeded);
  await h.coordinator.hydrate(UID_A, VIN_A);
  const newMaterials = ['bmV3LTE=', 'bmV3LTI='];
  h.authList = newMaterials;
  h.setMac(MAC_B);

  const fetchedContext = await h.contexts.fetchRemote(UID_A, VIN_A);
  const incoming = await h.materials.prepareAppend(UID_A, VIN_A);
  assert.equal(h.contexts.get(UID_A, VIN_A)?.mac, MAC_A);
  assert.deepEqual(h.materials.exportSnapshot(UID_A, VIN_A)?.authDataList, ['old-1', 'old-2']);

  h.failWrite.value = true;
  const failed = await h.coordinator.recordPrepareSuccess(UID_A, VIN_A, {
    freshContext: true,
    freshMaterial: true,
    context: fetchedContext,
    materialIncoming: incoming,
  });
  assert.deepEqual(failed, { ok: false, reason: 'save_failed' });
  assert.equal(h.contexts.get(UID_A, VIN_A)?.mac, MAC_A);
  assert.deepEqual(h.materials.exportSnapshot(UID_A, VIN_A)?.authDataList, ['old-1', 'old-2']);
  const persistedAfterFail = await h.store.load(UID_A, VIN_A);
  assert.equal(persistedAfterFail?.fetchedAtMs, seeded.fetchedAtMs);
  assert.equal(h.coordinator.getView(UID_A, VIN_A).fetchedAtMs, seeded.fetchedAtMs);

  h.failWrite.value = false;
  const succeeded = await h.coordinator.recordPrepareSuccess(UID_A, VIN_A, {
    freshContext: true,
    freshMaterial: true,
    context: fetchedContext,
    materialIncoming: incoming,
  });
  assert.equal(succeeded.ok, true);
  assert.equal(h.contexts.get(UID_A, VIN_A)?.mac, MAC_B);
  assert.deepEqual(h.materials.exportSnapshot(UID_A, VIN_A)?.authDataList, newMaterials);
  const persisted = await h.store.load(UID_A, VIN_A);
  assert.equal(persisted?.bleInfo?.mac, MAC_B);
  assert.deepEqual(persisted?.authDataList, newMaterials);
});

test('P1-8 刷新失败写回保留并发写入的最新 meta 字段', async () => {
  const h = makeHarness({ online: true });
  const now = h.clock.nowMs;
  const seeded = baseRecord(now, {
    fetchedAtMs: now - 60_000,
    lastRejectedAtMs: null,
    offlineConsumedSinceRefresh: false,
  });
  await h.store.save(seeded);
  await h.coordinator.hydrate(UID_A, VIN_A);
  const gate = makeDeferredGate();
  h.setGate(gate.promise);
  const refresh = h.coordinator.maybeRefresh(UID_A, VIN_A, 'manual');
  await waitFor(() => h.calls.some((c) => c.path === infoPath), 'refresh context request');
  h.clock.nowMs += 5_000;
  await h.coordinator.noteRejection(UID_A, VIN_A);
  const rejectedAt = h.clock.nowMs;
  assert.equal((await h.store.load(UID_A, VIN_A))?.lastRejectedAtMs, rejectedAt);
  gate.reject(new Error('network down'));
  const outcome = await refresh;
  assert.equal(outcome.ok, false);
  const afterFetchFailure = await h.store.load(UID_A, VIN_A);
  assert.equal(afterFetchFailure?.lastRejectedAtMs, rejectedAt);
  assert.equal(afterFetchFailure?.fetchedAtMs, seeded.fetchedAtMs);
  assert.equal(afterFetchFailure?.failCount, 1);
});

test('P1-9 300→299→append 保存失败不触碰活动队列，零写 release 恢复 300', async () => {
  const h = makeHarness({ online: true });
  const now = h.clock.nowMs;
  const threeHundred = Array.from({ length: 300 }, (_, i) => `m-${i}`);
  await h.store.save(baseRecord(now, { authDataList: threeHundred }));
  await h.coordinator.hydrate(UID_A, VIN_A);
  const commit = await h.coordinator.prepareWrite(UID_A, VIN_A);
  assert.equal(commit.material.message, 'm-0');
  assert.equal(h.materials.remaining(UID_A, VIN_A), 299);
  h.coordinator.beginWrite(UID_A, VIN_A);
  h.authList = Array.from({ length: 5 }, (_, i) => `bmV3LTE${i}`);
  h.failWrite.value = true;
  let outcome: Awaited<ReturnType<typeof h.coordinator.maybeRefresh>>;
  try {
    outcome = await h.coordinator.maybeRefresh(UID_A, VIN_A, 'manual');
  } finally {
    h.coordinator.endWrite(UID_A, VIN_A);
  }
  assert.equal(outcome.ok, false);
  assert.equal(outcome.reason, 'save_failed');
  assert.equal(outcome.mode, 'append');
  assert.equal(h.materials.remaining(UID_A, VIN_A), 299);
  assert.deepEqual(h.materials.exportSnapshot(UID_A, VIN_A)?.authDataList, threeHundred.slice(1));

  h.failWrite.value = false;
  await h.coordinator.handleWriteFailure(commit, 0, 0);
  assert.equal(h.materials.remaining(UID_A, VIN_A), 300);
  const snap = h.materials.exportSnapshot(UID_A, VIN_A)!;
  assert.equal(snap.authDataList.length, 300);
  assert.equal(snap.authDataList[0], 'm-0');
  assert.deepEqual(snap.consumedDigests, []);
  const persisted = await h.store.load(UID_A, VIN_A);
  assert.equal(persisted?.authDataList.length, 300);
  assert.equal(persisted?.authDataList[0], 'm-0');
});

test('P2-1 生产 consumeNext 登记在途预留，零写归还恢复队首并落盘', async () => {
  const h = makeHarness({ online: false });
  const now = h.clock.nowMs;
  const threeHundred = Array.from({ length: 300 }, (_, i) => `m-${i}`);
  await h.store.save(baseRecord(now, { authDataList: threeHundred }));
  await h.coordinator.hydrate(UID_A, VIN_A);
  const commit = await h.coordinator.prepareWrite(UID_A, VIN_A);
  assert.equal(commit.material.message, 'm-0');
  assert.equal(h.materials.remaining(UID_A, VIN_A), 299);
  // 在途预留 1 条：补仓不得把队列顶满到 300，归还后仍应恢复 300 且队首为 m-0。
  h.materials.appendMerge(UID_A, VIN_A, {
    authDataList: Array.from({ length: 5 }, (_, i) => `n-${i}`),
  });
  assert.equal(h.materials.remaining(UID_A, VIN_A), 299);
  await h.coordinator.handleWriteFailure(commit, 1, 1);
  assert.equal(h.materials.remaining(UID_A, VIN_A), 300);
  assert.equal(h.materials.exportSnapshot(UID_A, VIN_A)?.authDataList[0], 'm-0');
  const persisted = await h.store.load(UID_A, VIN_A);
  assert.equal(persisted?.authDataList.length, 300);
  assert.equal(persisted?.authDataList[0], 'm-0');
  assert.equal(persisted?.offlineConsumedSinceRefresh, false);
  const next = await h.coordinator.prepareWrite(UID_A, VIN_A);
  assert.equal(next.material.message, 'm-0');
});


// ── Round 3：真实 ble.ts 门面集成回归（P1① / P1② / P1⑤） ──
interface BleModuleTestFake {
  storage: Map<string, string>;
  vault: Map<string, string>;
  logs: string[];
  calls: string[];
  readCalls: number;
  writeCalls: number;
  deleteCalls: number;
  clearCalls: number;
  retryCalls: number;
  retryCount: number;
  permissionCalls: number;
  failVaultWrite: boolean;
  failClear: boolean;
  failRetry: boolean;
  permissionHook: (() => unknown) | null;
  clearGate: Promise<void> | null;
  clearGateQueue: Array<Promise<void>>;
  netCall: ((path: string, body: unknown) => Promise<unknown>) | null;
  sessionState: unknown;
  setSession?: (next: unknown) => void;
}

const bleFake: BleModuleTestFake = {
  storage: new Map(),
  vault: new Map(),
  logs: [],
  calls: [],
  readCalls: 0,
  writeCalls: 0,
  deleteCalls: 0,
  clearCalls: 0,
  retryCalls: 0,
  retryCount: 0,
  permissionCalls: 0,
  failVaultWrite: false,
  failClear: false,
  failRetry: false,
  permissionHook: null,
  clearGate: null,
  clearGateQueue: [],
  netCall: null,
  sessionState: { kind: 'loading' },
};
(globalThis as Record<string, unknown>).__bleModuleTestFake = bleFake;

const bleReactNativeStubUrl = `data:text/javascript,${encodeURIComponent(`
const f = globalThis.__bleModuleTestFake;
const granted = () => ({ supported: true, granted: true, bluetoothEnabled: true, missing: [] });
export const AppState = {
  currentState: 'active',
  addEventListener() { return { remove() {} }; },
};
export const NativeModules = {
  XpengNet: {
    async storageGet(k) { return f.storage.get(k) ?? null; },
    async storageSet(k, v) { f.storage.set(k, v); },
    async storageRemove(k) { f.storage.delete(k); },
    async post() { throw new Error('unexpected XpengNet.post'); },
    log(_level, _tag, message) { f.logs.push(String(message)); },
    async refreshWidgets() { return 0; },
    scheduleTimer() { return 'timer'; },
    cancelTimer() { return null; },
  },
  XpengBle: {
    permissionStatus() {
      f.permissionCalls += 1;
      if (f.permissionHook) return Promise.resolve(f.permissionHook());
      return Promise.resolve(granted());
    },
    requestPermissions() {
      f.permissionCalls += 1;
      if (f.permissionHook) return Promise.resolve(f.permissionHook());
      return Promise.resolve(granted());
    },
    async scan() { return []; },
    async scanTarget() { return { targetSeen: false, rssi: null, total: 0 }; },
    async stopScan() {},
    async connect() { throw new Error('connect unavailable'); },
    async connectTracked() { throw new Error('connect unavailable'); },
    async connectProfile() { throw new Error('connect unavailable'); },
    async dumpServices() { return []; },
    async write() {},
    async disconnect() {},
    async startKeepAlive() {},
    async updateKeepAlive() {},
    async stopKeepAlive() {},
    async notifyEvent() {},
    async scheduleKeepAliveTimer() {},
    async cancelKeepAliveTimers() {},
    async scheduleSuppressionTimer() {},
    async cancelSuppressionTimer() {},
    async startProximityScan() { f.calls.push('startProximityScan'); },
    async stopProximityScan() {},
    async logProximity(line) { f.logs.push(String(line)); },
    async readLinkRssi() {},
    async startLinkRssiProbe() {},
    async stopLinkRssiProbe() {},
    setDiagnosticsVerbose() {},
    async readBleMaterial(uid, vin) {
      f.readCalls += 1;
      return f.vault.get(JSON.stringify([uid, vin])) ?? null;
    },
    async writeBleMaterial(uid, vin, payload) {
      f.writeCalls += 1;
      if (f.failVaultWrite) return false;
      f.vault.set(JSON.stringify([uid, vin]), payload);
      return true;
    },
    async deleteBleMaterial(uid, vin) {
      f.deleteCalls += 1;
      f.vault.delete(JSON.stringify([uid, vin]));
      return true;
    },
    async clearBleMaterialsForAccount(uid) {
      f.clearCalls += 1;
      const queuedGate = f.clearGateQueue.shift();
      if (queuedGate) await queuedGate;
      else if (f.clearGate) await f.clearGate;
      if (f.failClear) throw new Error('E_BLE_VAULT_CLEAR_FAILED');
      let count = 0;
      for (const key of Array.from(f.vault.keys())) {
        const parsed = JSON.parse(key);
        if (String(parsed[0]) === String(uid)) {
          f.vault.delete(key);
          count += 1;
        }
      }
      return count;
    },
    async retryPendingBleMaterialClears() {
      f.retryCalls += 1;
      if (f.failRetry) throw new Error('E_BLE_VAULT_CLEAR_FAILED');
      return f.retryCount;
    },
  },
  XpengWifiLocation: {
    async permissionStatus() { return { granted: true, locationEnabled: true, precise: true }; },
    async requestPermissions() { return { granted: true, locationEnabled: true, precise: true }; },
    async currentSsid() { return ''; },
    async currentLocation() { return null; },
    async deviceBattery() { return null; },
    async networkTransport() { return 'wifi'; },
    async isIgnoringBatteryOptimizations() { return true; },
    async reverseGeocode() { return null; },
  },
};
export class NativeEventEmitter {
  constructor() {}
  addListener() { return { remove() {} }; }
  removeAllListeners() {}
}
`)}`;

const bleSessionStubUrl = `data:text/javascript,${encodeURIComponent(`
const f = globalThis.__bleModuleTestFake;
const listeners = new Set();
f.setSession = (next) => {
  f.sessionState = next;
  for (const fn of Array.from(listeners)) {
    try { fn(next); } catch {}
  }
};
export const sessionStore = {
  get current() { return f.sessionState; },
  subscribe(fn) {
    listeners.add(fn);
    return () => { listeners.delete(fn); };
  },
  call(path, body) {
    if (!f.netCall) return Promise.reject(new Error('unexpected net call ' + path));
    return f.netCall(path, body);
  },
};
`)}`;

const hasBleTestHooks = typeof registerHooks === 'function';
if (hasBleTestHooks) {
  registerHooks({
    resolve(
      specifier: string,
      context: unknown,
      nextResolve: (specifier: string, context: unknown) => unknown,
    ) {
      if (specifier === 'react-native') {
        return { url: bleReactNativeStubUrl, shortCircuit: true };
      }
      const parent = String((context as { parentURL?: unknown } | undefined)?.parentURL ?? '');
      if (parent.includes('/apps/mobile/src/core/ble.ts') && specifier === './session') {
        return { url: bleSessionStubUrl, shortCircuit: true };
      }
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
  (globalThis as Record<string, unknown>).require = createRequire(
    new URL('../apps/mobile/src/core/ble.ts', import.meta.url),
  );
}

const bleModule: any = hasBleTestHooks
  ? await import('../apps/mobile/src/core/ble.ts')
  : null;
const bleLink: any = bleModule?.bleLink ?? null;

function bleTestVehicle(vin: string, vehicleTypeCode = 'DF') {
  return { vin, vehicleTypeCode } as any;
}

function bleVaultRecord(uid: string, vin: string, mac: string, authDataList: string[]) {
  const now = Date.now();
  return {
    version: 1,
    uid,
    vin,
    bleInfo: { vin, mac, keyMac: mac, messageId: 1 },
    cardNo: 'card-fixture',
    verifyCode: { code: '123456', index: 1 },
    authDataList,
    consumedDigests: [],
    fetchedAtMs: now - 60_000,
    lastAttemptMs: now - 60_000,
    failCount: 0,
    lastRejectedAtMs: null,
    offlineConsumedSinceRefresh: false,
  };
}

function seedBleVault(uid: string, vin: string, mac: string, authDataList = ['b25l', 'dHdv']) {
  bleFake.vault.set(
    JSON.stringify([uid, vin]),
    JSON.stringify(bleVaultRecord(uid, vin, mac, authDataList)),
  );
}

function defaultBleNetCall(vin = VIN_A, mac = MAC_A) {
  return async (path: string): Promise<unknown> => {
    if (path === infoPath) return { macAddress: mac };
    if (path === authPath) return { cardNo: 'card-fetched', authDataList: ['b25l', 'dHdv'] };
    if (path === verifyPath) return { verifyCodes: { '1': { code: '123456', index: 1 } } };
    throw new Error(`unexpected net path ${path} for ${vin}`);
  };
}

async function resetBleHarness(): Promise<void> {
  if (!bleLink) return;
  bleFake.setSession?.({ kind: 'anonymous' });
  await flush();
  await bleLink.switchVehicle(null);
  bleFake.storage.clear();
  bleFake.vault.clear();
  bleFake.logs.length = 0;
  bleFake.calls.length = 0;
  bleFake.readCalls = 0;
  bleFake.writeCalls = 0;
  bleFake.deleteCalls = 0;
  bleFake.clearCalls = 0;
  bleFake.retryCalls = 0;
  bleFake.retryCount = 0;
  bleFake.permissionCalls = 0;
  bleFake.failVaultWrite = false;
  bleFake.failClear = false;
  bleFake.failRetry = false;
  bleFake.permissionHook = null;
  bleFake.clearGate = null;
  bleFake.clearGateQueue = [];
  bleFake.netCall = defaultBleNetCall();
  bleLink.setNetworkAvailable(true);
  bleFake.setSession?.({ kind: 'active', session: { uid: UID_A } });
  await flush();
}

test('Round3 P1① 拉取候选后网络切离线仍严格走提交判定，未提交 context 不写回', { skip: !hasBleTestHooks }, async () => {
  // a-1：只取回 context 后离线、材料不齐且无已提交缓存 → 失败且不写回。
  await resetBleHarness();
  await bleLink.switchVehicle(bleTestVehicle(VIN_A));
  await flush();
  bleFake.netCall = async (path: string) => {
    if (path === infoPath) {
      bleLink.setNetworkAvailable(false);
      return { macAddress: MAC_A };
    }
    throw new Error(`unexpected net path ${path}`);
  };
  await assert.rejects(bleLink.prepareV2(VIN_A), /当前离线，无法获取蓝牙凭证/);
  assert.equal(bleLink.currentVin(), null);
  assert.equal(bleLink.contextState.kind, 'error');
  assert.equal(bleFake.writeCalls, 0);
  assert.equal(bleFake.vault.size, 0);

  // a-2：context + 材料候选都取回后切离线，保存失败仍走提交判定并拒绝写回未提交 context。
  await resetBleHarness();
  await bleLink.switchVehicle(bleTestVehicle(VIN_A));
  await flush();
  let dropOnAuth = true;
  bleFake.netCall = async (path: string) => {
    if (path === infoPath) return { macAddress: MAC_A };
    if (path === authPath) {
      if (dropOnAuth) {
        dropOnAuth = false;
        bleLink.setNetworkAvailable(false);
      }
      return { cardNo: 'card-fetched', authDataList: ['b25l', 'dHdv'] };
    }
    if (path === verifyPath) return { verifyCodes: { '1': { code: '123456', index: 1 } } };
    throw new Error(`unexpected net path ${path}`);
  };
  bleFake.failVaultWrite = true;
  await assert.rejects(bleLink.prepareV2(VIN_A), /本地离线蓝牙凭证保存失败/);
  assert.ok(bleFake.writeCalls >= 1, '即使此刻已离线也必须尝试提交候选');
  assert.equal(bleLink.currentVin(), null);
  assert.equal(bleLink.contextState.kind, 'error');
  assert.equal(bleFake.vault.size, 0);

  // a-3：同样候选取回后切离线，但落盘成功 → 仍通过提交判定并提交活动上下文。
  await resetBleHarness();
  await bleLink.switchVehicle(bleTestVehicle(VIN_A));
  await flush();
  dropOnAuth = true;
  bleFake.netCall = async (path: string) => {
    if (path === infoPath) return { macAddress: MAC_A };
    if (path === authPath) {
      if (dropOnAuth) {
        dropOnAuth = false;
        bleLink.setNetworkAvailable(false);
      }
      return { cardNo: 'card-fetched', authDataList: ['b25l', 'dHdv'] };
    }
    if (path === verifyPath) return { verifyCodes: { '1': { code: '123456', index: 1 } } };
    throw new Error(`unexpected net path ${path}`);
  };
  const ready = await bleLink.prepareV2(VIN_A);
  assert.equal(ready.mac, MAC_A);
  assert.equal(bleLink.currentVin(), VIN_A);
  assert.equal(bleLink.currentMac(), MAC_A);
  assert.equal(bleLink.contextState.kind, 'ready');
  assert.ok(bleFake.vault.has(JSON.stringify([UID_A, VIN_A])));
});

test('Round3 P1② 按 (accountGen, vehicleGen, mac) 共享激活任务：A 等待时切 B 不受阻且同 key 不重复启用', { skip: !hasBleTestHooks }, async () => {
  await resetBleHarness();
  bleLink.setNetworkAvailable(false);
  seedBleVault(UID_A, VIN_A, MAC_A);
  seedBleVault(UID_A, VIN_B, MAC_B);
  await bleLink.switchVehicle(bleTestVehicle(VIN_A));
  await bleLink.hydrateFromVault(UID_A, VIN_A);
  assert.equal(bleLink.currentVin(), VIN_A);
  assert.equal(bleLink.currentMac(), MAC_A);
  await bleLink.setProximityEnabled(true, VIN_A);

  let gateEntered = false;
  let releaseGate!: (value: unknown) => void;
  const gatePromise = new Promise((resolve) => { releaseGate = resolve; });
  bleFake.permissionHook = () => {
    if (!gateEntered) {
      gateEntered = true;
      return gatePromise;
    }
    return { supported: true, granted: true, bluetoothEnabled: true, missing: [] };
  };
  let aDone = false;
  bleLink.setSuppression({ wifiSsids: [], places: [] });
  const hydrateA = bleLink.hydrateFromVault(UID_A, VIN_A).then(() => { aDone = true; });
  await waitFor(() => gateEntered, 'A activation permission query');
  assert.equal(aDone, false);

  await bleLink.switchVehicle(bleTestVehicle(VIN_B));
  await bleLink.hydrateFromVault(UID_A, VIN_B);
  assert.equal(bleLink.currentVin(), VIN_B);
  assert.equal(bleLink.currentMac(), MAC_B);
  await bleLink.setProximityEnabled(true, VIN_B);
  bleFake.permissionCalls = 0;
  bleLink.setSuppression({ wifiSsids: [], places: [] });
  await bleLink.hydrateFromVault(UID_A, VIN_B);
  const firstEnableCalls = bleFake.permissionCalls;
  assert.ok(firstEnableCalls >= 1, 'B 激活应独立完成近场启用');
  assert.equal(bleLink.contextState.kind, 'ready');
  assert.equal(bleLink.currentVin(), VIN_B);

  // 同 key 重复激活不得再次触发近场启用。
  await bleLink.hydrateFromVault(UID_A, VIN_B);
  assert.equal(bleFake.permissionCalls, firstEnableCalls);

  // 放醒过期的 A 任务：其收尾不得阻断或清除 B 的激活状态。
  releaseGate({ supported: true, granted: true, bluetoothEnabled: true, missing: [] });
  await hydrateA;
  assert.equal(bleLink.currentVin(), VIN_B);
  assert.equal(bleLink.currentMac(), MAC_B);
  assert.equal(bleLink.contextState.kind, 'ready');
  await bleLink.hydrateFromVault(UID_A, VIN_B);
  assert.equal(bleFake.permissionCalls, firstEnableCalls);
});

test('Round3 P1⑤/P2① 清理失败后同 uid 重登，前台 retryPendingVaultClears 不 abort/不清新会话', { skip: !hasBleTestHooks }, async () => {
  await resetBleHarness();
  bleLink.setNetworkAvailable(false);
  seedBleVault(UID_A, VIN_A, MAC_A, ['b25l']);
  await bleLink.switchVehicle(bleTestVehicle(VIN_A));
  await bleLink.hydrateFromVault(UID_A, VIN_A);
  assert.equal(bleLink.currentMac(), MAC_A);

  bleFake.failClear = true;
  const failed = await bleLink.clearAccountVault(UID_A);
  assert.deepEqual(failed, { ok: false, count: 0 });
  assert.equal(bleFake.clearCalls, 1);
  assert.ok(bleFake.logs.some((line) => line.includes('blevault clear_account ok=0 reason=native_delete_failed')));

  // 登出后同 uid 重登，新会话写入并装载自己的新上下文。
  bleFake.setSession?.({ kind: 'anonymous' });
  await flush();
  bleFake.setSession?.({ kind: 'active', session: { uid: UID_A } });
  await flush();
  seedBleVault(UID_A, VIN_A, MAC_B, ['dHdv']);
  await bleLink.hydrateFromVault(UID_A, VIN_A);
  assert.equal(bleLink.currentVin(), VIN_A);
  assert.equal(bleLink.currentMac(), MAC_B);
  assert.equal(bleLink.contextState.kind, 'ready');

  const clearCallsBefore = bleFake.clearCalls;
  bleFake.retryCount = 1;
  const retried = await bleLink.retryPendingVaultClears();
  assert.deepEqual(retried, { ok: true, count: 1 });
  assert.equal(bleFake.retryCalls, 1);
  assert.equal(bleFake.clearCalls, clearCallsBefore, 'retry 不得从 JS 再按旧 uid 调用 clearAccount');
  assert.equal(bleLink.currentVin(), VIN_A);
  assert.equal(bleLink.currentMac(), MAC_B);
  assert.equal(bleLink.contextState.kind, 'ready');
  assert.ok(bleFake.vault.has(JSON.stringify([UID_A, VIN_A])));
  const persisted = JSON.parse(bleFake.vault.get(JSON.stringify([UID_A, VIN_A]))!);
  assert.equal(persisted.bleInfo.mac, MAC_B);
});


test('Round4 P1-2 同 epoch 重复清理去重：一次退出两次调用只执行一次原生删除', { skip: !hasBleTestHooks }, async () => {
  await resetBleHarness();
  await bleLink.switchVehicle(bleTestVehicle(VIN_A));
  await flush();
  seedBleVault(UID_A, VIN_A, MAC_A, ['b25sZA==']);
  await bleLink.hydrateFromVault(UID_A, VIN_A);
  const gate = makeDeferredGate();
  bleFake.clearGate = gate.promise;
  bleFake.clearCalls = 0;

  const first = bleLink.clearAccountVault(UID_A);
  const second = bleLink.clearAccountVault(UID_A);
  assert.equal(second, first, '同一 uid/sessionEpoch 的重复清理必须复用同一 promise');
  await waitFor(() => bleFake.clearCalls === 1, 'native clear entered');
  const third = bleLink.clearAccountVault(UID_A);
  assert.equal(third, first);
  await flush();
  assert.equal(bleFake.clearCalls, 1, '重复清理调用只能触发一次原生删除');

  gate.release();
  assert.deepEqual(await first, { ok: true, count: 1 });
  assert.equal(bleFake.clearCalls, 1);
  assert.equal(bleFake.vault.size, 0);
});

test('Round4 P1-2 清理未完成时同 uid 重登：新会话等待旧清理屏障后再装载并保留新写入', { skip: !hasBleTestHooks }, async () => {
  await resetBleHarness();
  seedBleVault(UID_A, VIN_A, MAC_A, ['b2xk']);
  await bleLink.switchVehicle(bleTestVehicle(VIN_A));
  await bleLink.hydrateFromVault(UID_A, VIN_A);
  assert.equal(bleLink.currentMac(), MAC_A);
  assert.ok(bleFake.vault.has(JSON.stringify([UID_A, VIN_A])));

  const gate = makeDeferredGate();
  bleFake.clearGate = gate.promise;
  bleFake.clearCalls = 0;
  const clearing = bleLink.clearAccountVault(UID_A);
  await waitFor(() => bleFake.clearCalls === 1, 'old clear entered native delete');

  // 旧清理尚未完成：同 uid 登出后立即重登（sessionEpoch 变化），新会话准备新上下文/材料。
  bleFake.setSession?.({ kind: 'anonymous' });
  await flush();
  bleFake.setSession?.({ kind: 'active', session: { uid: UID_A } });
  await flush();
  bleFake.netCall = async (path: string) => {
    if (path === infoPath) return { macAddress: MAC_B };
    if (path === authPath) return { cardNo: 'card-new', authDataList: ['bmV3LTE=', 'bmV3LTI='] };
    if (path === verifyPath) return { verifyCodes: { '1': { code: '123456', index: 1 } } };
    throw new Error(`unexpected net path ${path}`);
  };
  bleFake.readCalls = 0;
  bleFake.writeCalls = 0;
  let prepDone = false;
  const prep = bleLink.prepareV2(VIN_A).then((value: unknown) => {
    prepDone = true;
    return value;
  });
  await flush();
  await flush();
  assert.equal(prepDone, false, '新会话 prepare 必须等待旧清理屏障');
  assert.equal(bleFake.readCalls, 0, '屏障完成前不得读取磁盘');
  assert.equal(bleFake.writeCalls, 0, '屏障完成前不得写入磁盘');

  gate.release();
  assert.deepEqual(await clearing, { ok: true, count: 1 });
  const prepared = await prep;
  assert.equal((prepared as { mac: string }).mac, MAC_B);
  assert.equal(prepDone, true);
  assert.equal(bleFake.clearCalls, 1);
  assert.equal(bleLink.currentVin(), VIN_A);
  assert.equal(bleLink.currentMac(), MAC_B);
  assert.equal(bleLink.contextState.kind, 'ready');
  const persisted = JSON.parse(bleFake.vault.get(JSON.stringify([UID_A, VIN_A]))!);
  assert.equal(persisted.bleInfo.mac, MAC_B);
  assert.deepEqual(persisted.authDataList, ['bmV3LTE=', 'bmV3LTI=']);
});


test('Round4 P1-2 排队清理固定入队 epoch，屏障覆盖同一 uid 全部旧清理', { skip: !hasBleTestHooks }, async () => {
  await resetBleHarness();
  seedBleVault(UID_A, VIN_A, MAC_A, ['b2xk']);
  await bleLink.switchVehicle(bleTestVehicle(VIN_A));
  await bleLink.hydrateFromVault(UID_A, VIN_A);

  const gate1 = makeDeferredGate();
  const gate2 = makeDeferredGate();
  bleFake.clearGateQueue = [gate1.promise, gate2.promise];
  bleFake.clearCalls = 0;
  const clear1 = bleLink.clearAccountVault(UID_A);
  await waitFor(() => bleFake.clearCalls === 1, 'first clear entered native delete');

  // 同 uid 第一次重登（epoch E2）并排队发起第二次清理。
  bleFake.setSession?.({ kind: 'anonymous' });
  await flush();
  bleFake.setSession?.({ kind: 'active', session: { uid: UID_A } });
  await flush();
  const clear2 = bleLink.clearAccountVault(UID_A);
  await flush();
  assert.equal(bleFake.clearCalls, 1, '第二次清理必须排队等待第一次清理完成');

  // 第二次清理尚未开始执行前再次重登（epoch E3），并立即发起新会话 prepare。
  bleFake.setSession?.({ kind: 'anonymous' });
  await flush();
  bleFake.setSession?.({ kind: 'active', session: { uid: UID_A } });
  await flush();
  bleFake.netCall = async (path: string) => {
    if (path === infoPath) return { macAddress: MAC_B };
    if (path === authPath) return { cardNo: 'card-queued', authDataList: ['bmV3LTE='] };
    if (path === verifyPath) return { verifyCodes: { '1': { code: '123456', index: 1 } } };
    throw new Error(`unexpected net path ${path}`);
  };
  bleFake.readCalls = 0;
  bleFake.writeCalls = 0;
  let prepDone = false;
  const prep = bleLink.prepareV2(VIN_A).then((value: unknown) => {
    prepDone = true;
    return value;
  });
  await flush();
  await flush();
  assert.equal(prepDone, false);
  assert.equal(bleFake.readCalls, 0);
  assert.equal(bleFake.writeCalls, 0);

  gate1.release();
  await waitFor(() => bleFake.clearCalls === 2, 'second clear entered native delete');
  await flush();
  await flush();
  assert.equal(prepDone, false, '第一条清理完成后仍须等待排队的第二条清理');
  assert.equal(bleFake.readCalls, 0);
  assert.equal(bleFake.writeCalls, 0);

  gate2.release();
  const [r1, r2, prepared] = await Promise.all([clear1, clear2, prep]);
  assert.deepEqual(r1, { ok: true, count: 1 });
  assert.deepEqual(r2, { ok: true, count: 0 });
  assert.equal((prepared as { mac: string }).mac, MAC_B);
  assert.equal(prepDone, true);
  assert.equal(bleLink.currentVin(), VIN_A);
  assert.equal(bleLink.currentMac(), MAC_B);
  const persisted = JSON.parse(bleFake.vault.get(JSON.stringify([UID_A, VIN_A]))!);
  assert.equal(persisted.bleInfo.mac, MAC_B);
  assert.deepEqual(persisted.authDataList, ['bmV3LTE=']);
});
