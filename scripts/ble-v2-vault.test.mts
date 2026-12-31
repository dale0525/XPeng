import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { registerHooks } from 'node:module';
import { test } from 'node:test';
import {
  BleV2MaterialExhaustedError,
  BleV2MaterialService,
  digestAuthData,
  isBleV2MaterialExhaustedError,
  type BleV2MaterialCall,
  type BleV2MaterialSnapshot,
} from '../packages/protocol/src/ble-v2-material.ts';
import {
  BleV2VaultStore,
  createSerialLock,
  createMemoryBleV2VaultBackend,
  createNativeBleV2VaultBackend,
  formatBleV2VaultStatus,
  isValidBleV2Context,
  type BleV2VaultBackend,
  type BleV2VaultRecord,
} from '../apps/mobile/src/core/ble-v2-vault.ts';

const authPath = '/digital-key/v1/key/ble/getXpKeyAuthData';
const verifyPath = '/digital-key/v1/key/common/getVerifyCode';
const verifyResponse = () => ({ verifyCodes: {
  '1': { code: '123456', index: 7 },
  '2': { code: 'abcdef', index: 8 },
} });
const authResponse = () => ({ cardNo: 'card-fixture', authDataList: ['b25l', 'dHdv'] });

function fixture() {
  const calls: { path: string; body: unknown }[] = [];
  const call: BleV2MaterialCall = async (path, body) => {
    calls.push({ path, body });
    return path === authPath ? authResponse() : verifyResponse();
  };
  return { calls, service: new BleV2MaterialService(call) };
}

test('digestAuthData is deterministic SHA-256 prefix hex and contains no plaintext', () => {
  const message = 'c2VjcmV0LW1hdGVyaWFs';
  const digest = digestAuthData(message);
  assert.match(digest, /^[0-9a-f]{16}$/);
  assert.equal(digest, digestAuthData(message));
  assert.notEqual(digest, digestAuthData(`${message}x`));
  assert.equal(digest, createHash('sha256').update(message, 'utf8').digest('hex').slice(0, 16));
  assert.equal(digest.includes('secret'), false);
  assert.equal(digest.includes(message), false);
  const unicode = '蓝牙凭证-αβγ-😀';
  assert.equal(digestAuthData(unicode), createHash('sha256').update(unicode, 'utf8').digest('hex').slice(0, 16));
});

test('peekVerifyCode / remaining / hasMaterial are read-only and FIFO is preserved', async () => {
  const { service } = fixture();
  assert.equal(service.peekVerifyCode('account-a', 'vin-a'), null);
  assert.equal(service.hasMaterial('account-a', 'vin-a'), false);
  await service.prepare('account-a', 'vin-a');
  assert.equal(service.remaining('account-a', 'vin-a'), 2);
  assert.equal(service.hasMaterial('account-a', 'vin-a'), true);
  const peeked = service.peekVerifyCode('account-a', 'vin-a');
  assert.deepEqual(peeked, { code: '123456', index: 7 });
  assert.equal(service.remaining('account-a', 'vin-a'), 2, 'peekVerifyCode must not consume authData');
  peeked!.code = 'mutated';
  assert.equal(service.peekVerifyCode('account-a', 'vin-a')!.code, '123456');
  assert.equal((await service.take('account-a', 'vin-a')).message, 'b25l');
  assert.equal(service.remaining('account-a', 'vin-a'), 1);
  assert.equal(service.consumeNext('account-a', 'vin-a')?.message, 'dHdv');
  assert.equal(service.consumeNext('account-a', 'vin-a'), null);
  assert.equal(service.takePending('account-a', 'vin-a'), null);
  assert.equal(service.hasMaterial('account-a', 'vin-a'), false);
});

test('appendMerge keeps unconsumed FIFO head, dedupes and filters consumed digests', async () => {
  const { service } = fixture();
  await service.prepare('account-a', 'vin-a');
  assert.equal((await service.take('account-a', 'vin-a')).message, 'b25l');
  service.appendMerge('account-a', 'vin-a', {
    cardNo: 'card-new',
    verifyCode: { code: 'aabbcc', index: 2 },
    authDataList: ['b25l', 'dHdv', 'dHdv', '', 'dGhyZWU='],
  });
  const snapshot = service.exportSnapshot('account-a', 'vin-a')!;
  assert.deepEqual(snapshot.authDataList, ['dHdv', 'dGhyZWU=']);
  assert.equal(snapshot.cardNo, 'card-new');
  assert.deepEqual(snapshot.verifyCode, { code: 'aabbcc', index: 2 });
  assert.deepEqual(snapshot.consumedDigests, [digestAuthData('b25l')]);
  assert.equal(service.remaining('account-a', 'vin-a'), 2);
  assert.equal(service.consumeNext('account-a', 'vin-a')?.message, 'dHdv');
  assert.equal(service.consumeNext('account-a', 'vin-a')?.message, 'dGhyZWU=');
});

test('atomicReplace filters consumed digests and invalidates old release', async () => {
  const { service } = fixture();
  const stale = await service.take('account-a', 'vin-a');
  assert.equal(stale.message, 'b25l');
  service.atomicReplace('account-a', 'vin-a', {
    cardNo: 'card-2',
    verifyCode: { code: 'ffeedd', index: 3 },
    authDataList: ['b25l', 'dHdv', 'dHdv', 'Zm91cg=='],
  });
  const replaced = service.exportSnapshot('account-a', 'vin-a')!;
  assert.deepEqual(replaced.authDataList, ['dHdv', 'Zm91cg==']);
  assert.equal(replaced.cardNo, 'card-2');
  assert.deepEqual(replaced.consumedDigests, [digestAuthData('b25l')]);
  stale.release();
  assert.deepEqual(service.exportSnapshot('account-a', 'vin-a')!.authDataList, ['dHdv', 'Zm91cg==']);
  assert.deepEqual(service.exportSnapshot('account-a', 'vin-a')!.consumedDigests, [digestAuthData('b25l')]);
});

test('zero-write release restores head once, removes digest and is ignored after reset', async () => {
  const { service } = fixture();
  await service.prepare('account-a', 'vin-a');
  const material = await service.take('account-a', 'vin-a');
  assert.deepEqual(service.exportSnapshot('account-a', 'vin-a')!.consumedDigests, [digestAuthData('b25l')]);
  material.release();
  material.release();
  assert.equal(service.remaining('account-a', 'vin-a'), 2);
  assert.deepEqual(service.exportSnapshot('account-a', 'vin-a')!.consumedDigests, []);
  const again = service.consumeNext('account-a', 'vin-a')!;
  assert.equal(again.message, 'b25l');
  service.atomicReplace('account-a', 'vin-a', {
    cardNo: 'card-new',
    verifyCode: { code: 'aabbcc' },
    authDataList: ['Zm91cg=='],
  });
  again.release();
  assert.deepEqual(service.exportSnapshot('account-a', 'vin-a')!.authDataList, ['Zm91cg==']);
  const beforeReset = service.consumeNext('account-a', 'vin-a')!;
  service.reset();
  await service.prepare('account-a', 'vin-a');
  beforeReset.release();
  assert.equal(service.remaining('account-a', 'vin-a'), 2);
});

test('exportSnapshot / importSnapshot roundtrip, filters, and trims 300/600', async () => {
  const { service } = fixture();
  await service.prepare('account-a', 'vin-a');
  await service.take('account-a', 'vin-a');
  const snapshot = service.exportSnapshot('account-a', 'vin-a')!;
  const offline = new BleV2MaterialService(async () => { throw new Error('network must not be called'); });
  offline.importSnapshot('account-a', 'vin-a', {
    ...snapshot,
    authDataList: ['', 'b25l', 'dHdv', 'dHdv', 'dGhyZWU='],
    consumedDigests: ['', digestAuthData('b25l')],
  });
  const imported = offline.exportSnapshot('account-a', 'vin-a')!;
  assert.deepEqual(imported.authDataList, ['dHdv', 'dGhyZWU=']);
  assert.deepEqual(imported.consumedDigests, [digestAuthData('b25l')]);
  assert.deepEqual(imported.verifyCode, snapshot.verifyCode);
  assert.equal(imported.cardNo, 'card-fixture');
  assert.equal(offline.remaining('account-a', 'vin-a'), 2);

  const hugeMessages = Array.from({ length: 350 }, (_, i) => `msg-${i}`);
  const hugeDigests = Array.from({ length: 700 }, (_, i) => `digest-${i}`);
  offline.importSnapshot('b', 'vin-b', {
    cardNo: null,
    verifyCode: null,
    authDataList: hugeMessages,
    consumedDigests: hugeDigests,
  });
  const capped = offline.exportSnapshot('b', 'vin-b')!;
  assert.equal(capped.authDataList.length, 300);
  assert.equal(capped.authDataList[0], 'msg-0');
  assert.equal(capped.authDataList[299], 'msg-299');
  assert.equal(capped.consumedDigests.length, 600);
  assert.equal(capped.consumedDigests[0], 'digest-100');
  assert.equal(capped.consumedDigests[599], 'digest-699');
  assert.equal(capped.cardNo, null);
  assert.equal(capped.verifyCode, null);
  assert.equal(offline.hasMaterial('b', 'vin-b'), false);
  assert.equal(offline.consumeNext('b', 'vin-b'), null);
});

test('consumed digests stay bounded to the latest 600 on consumption', async () => {
  const service = new BleV2MaterialService(async () => { throw new Error('no network'); });
  const first = Array.from({ length: 300 }, (_, i) => `m-${i}`);
  const second = Array.from({ length: 300 }, (_, i) => `n-${i}`);
  service.importSnapshot('a', 'v', {
    cardNo: 'card', verifyCode: { code: 'aabb' }, authDataList: first, consumedDigests: [],
  });
  for (let i = 0; i < 300; i++) {
    const taken = service.consumeNext('a', 'v');
    assert.equal(taken?.message, `m-${i}`);
    taken?.confirmSent();
  }
  assert.equal(service.exportSnapshot('a', 'v')!.consumedDigests.length, 300);
  service.appendMerge('a', 'v', { authDataList: second });
  for (let i = 0; i < 300; i++) {
    const taken = service.consumeNext('a', 'v');
    assert.equal(taken?.message, `n-${i}`);
    taken?.confirmSent();
  }
  assert.equal(service.exportSnapshot('a', 'v')!.consumedDigests.length, 600);
  service.appendMerge('a', 'v', { authDataList: ['z-0', 'z-1'] });
  assert.equal(service.consumeNext('a', 'v')?.message, 'z-0');
  assert.equal(service.consumeNext('a', 'v')?.message, 'z-1');
  const digests = service.exportSnapshot('a', 'v')!.consumedDigests;
  assert.equal(digests.length, 600);
  assert.equal(digests[0], digestAuthData('m-2'));
  assert.equal(digests[599], digestAuthData('z-1'));
});

test('exhausted material throws a distinguishable error and keeps legacy message', async () => {
  const service = new BleV2MaterialService(async path => path === authPath
    ? { cardNo: 'c', authDataList: ['b25l'] } : verifyResponse());
  assert.equal((await service.take('a', 'v')).message, 'b25l');
  await assert.rejects(service.take('a', 'v'), (error: unknown) => {
    assert.equal(error instanceof BleV2MaterialExhaustedError, true);
    assert.equal(isBleV2MaterialExhaustedError(error), true);
    assert.match(String(error), /no unused material/i);
    return true;
  });
  assert.equal(isBleV2MaterialExhaustedError(new Error('other')), false);
});

test('refresh / prepareAppend dedupe concurrent same-key network fetches', async () => {
  let authCalls = 0;
  const service = new BleV2MaterialService(async path => {
    if (path === authPath) {
      authCalls++;
      await Promise.resolve();
      return { cardNo: 'c', authDataList: ['b25l', 'dHdv'] };
    }
    return verifyResponse();
  });
  const [incoming, refreshed] = await Promise.all([
    service.prepareAppend('a', 'v'),
    service.refresh('a', 'v', 'append'),
  ]);
  assert.equal(authCalls, 1);
  assert.deepEqual(incoming.authDataList, ['b25l', 'dHdv']);
  assert.deepEqual(refreshed.authDataList, ['b25l', 'dHdv']);
  assert.equal(service.remaining('a', 'v'), 2);
});

const UID = 'uid-a';
const VIN = 'LSJA0000000000001';

function validRecord(overrides: Partial<BleV2VaultRecord> = {}): BleV2VaultRecord {
  const vin = overrides.vin ?? VIN;
  const record: BleV2VaultRecord = {
    version: 1,
    uid: UID,
    vin,
    bleInfo: { vin, mac: 'AA:BB:CC:DD:EE:FF', keyMac: 'AA:BB:CC:DD:EE:FF', messageId: 1 },
    cardNo: 'card-1',
    verifyCode: { code: 'aabbcc', index: 7 },
    authDataList: ['b25l', 'dHdv'],
    consumedDigests: ['0123456789abcdef'],
    fetchedAtMs: 1_000,
    lastAttemptMs: 2_000,
    failCount: 1,
    lastRejectedAtMs: null,
    offlineConsumedSinceRefresh: false,
    ...overrides,
  };
  if (!overrides.bleInfo && overrides.bleInfo !== null) record.bleInfo = { ...record.bleInfo!, vin };
  return record;
}

function spyBackend() {
  const memory = createMemoryBleV2VaultBackend();
  let deletes = 0;
  const backend: BleV2VaultBackend = {
    readBleMaterial: (uid, vin) => memory.readBleMaterial(uid, vin),
    writeBleMaterial: (uid, vin, payloadJson) => memory.writeBleMaterial(uid, vin, payloadJson),
    deleteBleMaterial: (uid, vin) => {
      deletes++;
      return memory.deleteBleMaterial(uid, vin);
    },
    clearBleMaterialsForAccount: uid => memory.clearBleMaterialsForAccount(uid),
    retryPendingBleMaterialClears: () => memory.retryPendingBleMaterialClears(),
  };
  return { backend, memory, deletes: () => deletes };
}

test('BleV2VaultStore saves and loads a valid record with bleInfo', async () => {
  const store = new BleV2VaultStore(createMemoryBleV2VaultBackend());
  const record = validRecord();
  assert.equal(await store.save(record), true);
  assert.deepEqual(await store.load(UID, VIN), record);
  assert.equal(await store.load(UID, 'other-vin'), null);
});

test('BleV2VaultStore trims authDataList to 300 and consumedDigests to latest 600 on save', async () => {
  const store = new BleV2VaultStore(createMemoryBleV2VaultBackend());
  await store.save(validRecord({
    authDataList: Array.from({ length: 305 }, (_, i) => `item-${i}`),
    consumedDigests: Array.from({ length: 650 }, (_, i) => `d-${i}`),
  }));
  const loaded = await store.load(UID, VIN);
  assert.equal(loaded!.authDataList.length, 300);
  assert.equal(loaded!.authDataList[0], 'item-0');
  assert.equal(loaded!.consumedDigests.length, 600);
  assert.equal(loaded!.consumedDigests[0], 'd-50');
  assert.equal(loaded!.consumedDigests[599], 'd-649');
});

test('BleV2VaultStore silently deletes corrupted or mismatched records', async () => {
  const badPayloads: string[] = [
    '{broken-json',
    JSON.stringify({ ...validRecord(), version: 2 }),
    JSON.stringify({ ...validRecord(), uid: 'other-uid' }),
    JSON.stringify({ ...validRecord(), vin: 'OTHER-VIN' }),
    JSON.stringify({ ...validRecord(), bleInfo: { vin: VIN, mac: 'bad-mac', keyMac: 'AA:BB:CC:DD:EE:FF', messageId: 1 } }),
    JSON.stringify({ ...validRecord(), bleInfo: { vin: VIN, mac: 'AA:BB:CC:DD:EE:FF', keyMac: 'AA:BB:CC:DD:EE:FF', messageId: 'one' } }),
    JSON.stringify({ ...validRecord(), verifyCode: { code: '' } }),
    JSON.stringify({ ...validRecord(), verifyCode: { code: 7 } }),
    JSON.stringify({ ...validRecord(), authDataList: ['ok', ''] }),
    JSON.stringify({ ...validRecord(), authDataList: Array.from({ length: 301 }, (_, i) => `m${i}`) }),
    JSON.stringify({ ...validRecord(), consumedDigests: [1] }),
    JSON.stringify({ ...validRecord(), consumedDigests: Array.from({ length: 601 }, (_, i) => `d${i}`) }),
    JSON.stringify({ ...validRecord(), fetchedAtMs: 'yesterday' }),
    JSON.stringify({ ...validRecord(), lastAttemptMs: null, failCount: -1 }),
    JSON.stringify({ ...validRecord(), failCount: 1.5 }),
    JSON.stringify({ ...validRecord(), lastRejectedAtMs: 'later' }),
    JSON.stringify({ ...validRecord(), offlineConsumedSinceRefresh: 'no' }),
    JSON.stringify({ ...validRecord(), cardNo: '' }),
  ];
  for (const payload of badPayloads) {
    const { backend, memory, deletes } = spyBackend();
    await memory.writeBleMaterial(UID, VIN, payload);
    const store = new BleV2VaultStore(backend);
    assert.equal(await store.load(UID, VIN), null, `should reject payload: ${payload.slice(0, 80)}`);
    assert.equal(deletes(), 1);
    assert.equal(await memory.readBleMaterial(UID, VIN), null);
  }
});

test('BleV2VaultStore load never throws when backend read/delete fails', async () => {
  let deleted = 0;
  const backend: BleV2VaultBackend = {
    readBleMaterial: async () => { throw new Error('native read failed'); },
    writeBleMaterial: async () => false,
    deleteBleMaterial: async () => { deleted++; throw new Error('native delete failed'); },
    clearBleMaterialsForAccount: async () => 0,
    retryPendingBleMaterialClears: async () => 0,
  };
  const store = new BleV2VaultStore(backend);
  assert.equal(await store.load(UID, VIN), null);
  assert.equal(deleted, 1);
  assert.equal(await store.save(validRecord()), false);
});

test('BleV2VaultStore clearAccount isolates accounts and vins', async () => {
  const store = new BleV2VaultStore(createMemoryBleV2VaultBackend());
  await store.save(validRecord({ uid: 'uid-a', vin: 'vin-1' }));
  await store.save(validRecord({ uid: 'uid-a', vin: 'vin-2' }));
  await store.save(validRecord({ uid: 'uid-b', vin: 'vin-1' }));
  assert.equal(await store.clearAccount('uid-a'), 2);
  assert.equal(await store.load('uid-a', 'vin-1'), null);
  assert.equal(await store.load('uid-a', 'vin-2'), null);
  assert.notEqual(await store.load('uid-b', 'vin-1'), null);
  assert.equal(await store.delete('uid-b', 'vin-1'), true);
  assert.equal(await store.load('uid-b', 'vin-1'), null);
});

test('createSerialLock serializes same-key tasks and keeps keys independent', async () => {
  const lock = createSerialLock();
  const log: string[] = [];
  const delay = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));
  const slow = lock.run('u:v', async () => {
    log.push('a-start');
    await delay(20);
    log.push('a-end');
    return 'a';
  });
  const fast = lock.run('u:v', async () => {
    log.push('b-start');
    await delay(1);
    log.push('b-end');
    return 'b';
  });
  const other = lock.run('u:other', async () => {
    log.push('c-start');
    return 'c';
  });
  assert.equal(await other, 'c');
  assert.deepEqual(await Promise.all([slow, fast]), ['a', 'b']);
  assert.deepEqual(log.filter(entry => entry.startsWith('a') || entry.startsWith('b')),
    ['a-start', 'a-end', 'b-start', 'b-end']);
  await assert.rejects(lock.run('u:v', async () => { throw new Error('boom'); }), /boom/);
  assert.equal(await lock.run('u:v', async () => 'after'), 'after');
});

test('keyed serial lock keeps read-modify-write vault updates ordered', async () => {
  const store = new BleV2VaultStore(createMemoryBleV2VaultBackend());
  await store.save(validRecord({ authDataList: ['a', 'b'] }));
  const lock = createSerialLock();
  const key = `${UID}:${VIN}`;
  const task = () => lock.run(key, async () => {
    const record = await store.load(UID, VIN);
    await new Promise<void>(resolve => setTimeout(resolve, 5));
    record!.authDataList = record!.authDataList.slice(1);
    await store.save(record!);
  });
  await Promise.all([task(), task()]);
  assert.deepEqual((await store.load(UID, VIN))!.authDataList, []);
});

test('isValidBleV2Context validates fields; native backend missing clear/retry rejects', async () => {
  const valid = { vin: VIN, mac: 'AA:BB:CC:DD:EE:FF', keyMac: '11:22:33:44:55:66', messageId: 1 };
  assert.equal(isValidBleV2Context(valid), true);
  assert.equal(isValidBleV2Context(null), false);
  assert.equal(isValidBleV2Context({ ...valid, vin: '' }), false);
  assert.equal(isValidBleV2Context({ ...valid, mac: 'AABBCCDDEEFF' }), false);
  assert.equal(isValidBleV2Context({ ...valid, keyMac: 'nope' }), false);
  assert.equal(isValidBleV2Context({ ...valid, messageId: 1.5 }), false);
  const backend = createNativeBleV2VaultBackend();
  assert.equal(await backend.readBleMaterial(UID, VIN), null);
  assert.equal(await backend.writeBleMaterial(UID, VIN, '{}'), false);
  assert.equal(await backend.deleteBleMaterial(UID, VIN), false);
  await assert.rejects(backend.clearBleMaterialsForAccount(UID), /ble_vault_unavailable/);
  await assert.rejects(backend.retryPendingBleMaterialClears(), /ble_vault_unavailable/);
  assert.equal(await createMemoryBleV2VaultBackend().retryPendingBleMaterialClears(), 0);
  assert.match(formatBleV2VaultStatus(12, 1_000, 1_000), /剩余 12 条/);
  assert.match(formatBleV2VaultStatus(0, null), /用完/);
});

test('P2② 在途 take 预留容量：appendMerge 补满后零写 release 不超过 300', async () => {
  const service = new BleV2MaterialService(async () => { throw new Error('no network'); });
  const first = Array.from({ length: 300 }, (_, i) => `m-${i}`);
  service.importSnapshot('a', 'v', {
    cardNo: 'card', verifyCode: { code: 'aabb' }, authDataList: first, consumedDigests: [],
  });
  const pending = await service.take('a', 'v');
  assert.equal(service.remaining('a', 'v'), 299);
  service.appendMerge('a', 'v', {
    authDataList: Array.from({ length: 5 }, (_, i) => `n-${i}`),
  });
  assert.equal(service.remaining('a', 'v'), 299);
  pending.release();
  assert.equal(service.remaining('a', 'v'), 300);
  const snap = service.exportSnapshot('a', 'v')!;
  assert.equal(snap.authDataList.length, 300);
  assert.equal(snap.authDataList[0], 'm-0');
  // 落盘后 Vault 与内存严格一致且 <= 300。
  const store = new BleV2VaultStore(createMemoryBleV2VaultBackend());
  await store.save(validRecord({
    cardNo: snap.cardNo, verifyCode: snap.verifyCode,
    authDataList: snap.authDataList, consumedDigests: snap.consumedDigests,
  }));
  const loaded = await store.load(UID, VIN);
  assert.equal(loaded?.authDataList.length, 300);
  assert.deepEqual(loaded?.authDataList, snap.authDataList);
});

test('P1⑤ bleInfo 额外拓扑字段校验与往返', async () => {
  const valid = {
    vin: VIN, mac: 'AA:BB:CC:DD:EE:FF', keyMac: '11:22:33:44:55:66', messageId: 1,
    hv: 'H.2', partNo: '8810005DF10000',
    slaveMacList: [{ name: 'BLEFR', mac: 'dc:0d:30:b0:94:c4', hv: 'H.3', partNo: '8810016DG10000' }],
  };
  assert.equal(isValidBleV2Context(valid), true);
  assert.equal(isValidBleV2Context({ ...valid, slaveMacList: [{ name: 'BLEFR', mac: 'bad' }] }), false);
  assert.equal(isValidBleV2Context({ ...valid, slaveMacList: [{ name: '', mac: 'AA:BB:CC:DD:EE:11' }] }), false);
  assert.equal(isValidBleV2Context({ ...valid, hv: '' }), false);
  const store = new BleV2VaultStore(createMemoryBleV2VaultBackend());
  assert.equal(await store.save(validRecord({ bleInfo: valid })), true);
  const loaded = await store.load(UID, VIN);
  assert.deepEqual(loaded?.bleInfo, valid);
});


// ── P1⑩：真实 native.ts 门面异常透传 + VaultStore 无文件/失败区分 ──
const vaultNativeFake = {
  mode: 'fail' as 'fail' | 'empty' | 'count',
  calls: [] as string[],
  retryCalls: 0,
  hasClear: true,
  hasRetry: true,
};
(globalThis as Record<string, unknown>).__xpengVaultNativeFake = vaultNativeFake;
const vaultNativeStubUrl = `data:text/javascript,${encodeURIComponent(`
export const NativeModules = {
  XpengNet: {
    log() {},
    scheduleTimer() { return Promise.resolve(null); },
    cancelTimer() { return Promise.resolve(null); },
  },
  XpengBle: {
    readBleMaterial() { return Promise.resolve(null); },
    writeBleMaterial() { return Promise.resolve(false); },
    deleteBleMaterial() { return Promise.resolve(false); },
    get clearBleMaterialsForAccount() {
      const fake = globalThis.__xpengVaultNativeFake;
      if (!fake.hasClear) return undefined;
      return (uid) => {
        fake.calls.push(uid);
        if (fake.mode === 'fail') return Promise.reject(new Error('clear failed'));
        return Promise.resolve(fake.mode === 'count' ? 1 : 0);
      };
    },
    get retryPendingBleMaterialClears() {
      const fake = globalThis.__xpengVaultNativeFake;
      if (!fake.hasRetry) return undefined;
      return () => {
        fake.retryCalls += 1;
        if (fake.mode === 'fail') return Promise.reject(new Error('retry failed'));
        return Promise.resolve(fake.mode === 'count' ? 2 : 0);
      };
    },
  },
};
export class NativeEventEmitter {
  constructor() {}
  addListener() { return { remove() {} }; }
  removeAllListeners() {}
}
`)}`;
const hasVaultRegisterHooks = typeof registerHooks === 'function';
if (hasVaultRegisterHooks) {
  registerHooks({
    resolve(
      specifier: string,
      context: unknown,
      nextResolve: (specifier: string, context: unknown) => unknown,
    ) {
      if (specifier === 'react-native') return { url: vaultNativeStubUrl, shortCircuit: true };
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

test('P1⑩ native 门面透传清理异常，缺失方法 reject；Vault 区分无文件(0)与删除失败', async () => {
  if (!hasVaultRegisterHooks) return;
  const nativeMod = await import('../apps/mobile/src/core/native.ts') as {
    clearBleMaterialsForAccount(uid: string): Promise<number>;
    retryPendingBleMaterialClears(): Promise<number>;
  };
  vaultNativeFake.hasClear = false;
  vaultNativeFake.hasRetry = false;
  await assert.rejects(nativeMod.clearBleMaterialsForAccount(UID), /ble_vault_unavailable/);
  await assert.rejects(nativeMod.retryPendingBleMaterialClears(), /ble_vault_unavailable/);
  vaultNativeFake.hasClear = true;
  vaultNativeFake.hasRetry = true;
  vaultNativeFake.mode = 'fail';
  await assert.rejects(nativeMod.clearBleMaterialsForAccount(UID), /clear failed/);
  await assert.rejects(nativeMod.retryPendingBleMaterialClears(), /retry failed/);
  vaultNativeFake.mode = 'empty';
  assert.equal(await nativeMod.clearBleMaterialsForAccount(UID), 0);
  assert.equal(await nativeMod.retryPendingBleMaterialClears(), 0);
  vaultNativeFake.mode = 'count';
  assert.equal(await nativeMod.clearBleMaterialsForAccount(UID), 1);
  assert.equal(await nativeMod.retryPendingBleMaterialClears(), 2);

  const rejectingBackend: BleV2VaultBackend = {
    readBleMaterial: async () => null,
    writeBleMaterial: async () => true,
    deleteBleMaterial: async () => true,
    clearBleMaterialsForAccount: async () => { throw new Error('native clear failed'); },
    retryPendingBleMaterialClears: async () => { throw new Error('native retry failed'); },
  };
  assert.deepEqual(await new BleV2VaultStore(rejectingBackend).clearAccountWithResult(UID), {
    ok: false,
    count: 0,
  });
  assert.deepEqual(await new BleV2VaultStore(rejectingBackend).retryPendingClears(), {
    ok: false,
    count: 0,
  });
  const emptyBackend: BleV2VaultBackend = {
    readBleMaterial: async () => null,
    writeBleMaterial: async () => true,
    deleteBleMaterial: async () => true,
    clearBleMaterialsForAccount: async () => 0,
    retryPendingBleMaterialClears: async () => 0,
  };
  assert.deepEqual(await new BleV2VaultStore(emptyBackend).clearAccountWithResult(UID), {
    ok: true,
    count: 0,
  });
  assert.deepEqual(await new BleV2VaultStore(emptyBackend).retryPendingClears(), {
    ok: true,
    count: 0,
  });
});
