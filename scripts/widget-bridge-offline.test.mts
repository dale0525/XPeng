/**
 * Issue #56 R1-2 行为回归测试：
 * 1. 组件离线回退不写永久热缓存，云端恢复/换车后下一次调用能重新拉取新车辆；
 * 2. clearWidgetSnapshot 与并发写入共用串行队列 + 代次守卫，旧代次写入不会在清除后复活快照；
 * 3. clearRemoteCapabilitiesCache 之后完成的旧探测不得写回缓存；
 * 4. 会话失效源头捕获 uid 并通知监听者，Headless 侧无需界面即可清理账号缓存。
 *
 * widget-bridge.ts / session.ts 依赖 react-native 与原生模块，Node 下不能直接加载。
 * 这里沿用仓库既有做法（scripts/pile-session.test.mts）：用 Node 模块解析钩子把
 * react-native 替换成 fake 原生桥，并仅在 widget-bridge 的依赖解析上注入最小 fake
 * car/ble/session/native 门面；被测逻辑仍是生产模块本身。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { StorageKey, selectedVinKey, vehicleCacheKey } from '../apps/mobile/src/core/storage-keys.ts';
import { writeVehicleCache, type VehicleCacheStorage } from '../apps/mobile/src/core/vehicle-cache.ts';
import {
  clearRemoteCapabilitiesCache,
  getCachedRemoteCapabilities,
  probeRemoteCapabilities,
} from '../apps/mobile/src/core/remote-capabilities.ts';
import type { Vehicle, VehicleStatus } from '../packages/protocol/src/vehicles.ts';

const hasRegisterHooks = typeof registerHooks === 'function';

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

function dataUrl(code: string): string {
  return `data:text/javascript,${encodeURIComponent(code)}`;
}

function fakeVehicle(vin: string): Vehicle {
  return {
    vin,
    plateNo: 'TEST0000',
    vehicleTypeCode: 'TEST',
    vehicleTypeName: 'Test Model',
    totalMileage: 1234,
    relationType: 1,
    vehicleAppearance: {
      vehicleColorCode: 'C1',
      vehicleColorName: 'Test Color',
      pictureLeft: null,
      topViewUrl: null,
      diagramVersion: 1,
    },
    ownerInfo: null,
    permissions: { remoteControl: { isPermanent: true, expireTime: null } },
    equipment: { camera360: false },
    function: {},
  };
}

const STATUS_FIXTURE = {
  instant: {
    charge: { battery_soc: 50, time_to_complete_charge_min: 0 },
    odometer: { avalible_driving_distance: 300 },
    door: {
      driver_door_lock_st: 1,
      driver_door_ajar_st: 0,
      passenger_door_ajar_st: 0,
      rear_left_door_ajar_st: 0,
      rear_right_door_ajar_st: 0,
      trunk_ajar_st: 0,
    },
    hvac: { hvac_on: 0, hvac_inner_temp: 22, hvac_temp: 24 },
  },
} as unknown as VehicleStatus;

// ── widget-bridge 依赖的最小 fake ─────────────────────────────────────────────

const storage = new Map<string, string>();
const control = {
  getCalls: [] as string[],
  setCalls: [] as Array<{ key: string; value: string }>,
  removeCalls: [] as string[],
  refreshCount: 0,
  storageGetHook: null as null | ((key: string) => Promise<string | null> | null),
  storageSetHook: null as null | ((key: string, value: string) => Promise<void> | null),
};

const fakeNative = {
  async storageGet(key: string): Promise<string | null> {
    control.getCalls.push(key);
    const hooked = control.storageGetHook?.(key);
    if (hooked) return hooked;
    return storage.get(key) ?? null;
  },
  async storageSet(key: string, value: string): Promise<void> {
    control.setCalls.push({ key, value });
    const hooked = control.storageSetHook?.(key, value);
    if (hooked) await hooked;
    storage.set(key, value);
  },
  async storageRemove(key: string): Promise<void> {
    control.removeCalls.push(key);
    storage.delete(key);
  },
  async refreshWidgets(): Promise<number> {
    control.refreshCount += 1;
    return 1;
  },
};

const vehicleStorageAdapter: VehicleCacheStorage = {
  get: (key) => fakeNative.storageGet(key),
  set: (key, value) => fakeNative.storageSet(key, value),
  remove: (key) => fakeNative.storageRemove(key),
};

const widgetSession: { current: any } = {
  current: { kind: 'active', session: { uid: 1001 } },
};
const sessionCalls: Array<{ path: string; body: unknown }> = [];
let cloudHandler: (path: string, body: unknown) => Promise<any> = async () => ({ vehicles: [] });
const invalidationListeners = new Set<(uid: number | string | null) => void>();
const sessionInitControl = {
  gate: null as null | (() => Promise<void>),
  entered: null as null | (() => void),
};
const fakeSessionStore = {
  get current() {
    return widgetSession.current;
  },
  async init() {
    sessionInitControl.entered?.();
    if (sessionInitControl.gate) await sessionInitControl.gate();
  },
  call(path: string, body?: unknown) {
    sessionCalls.push({ path, body });
    return cloudHandler(path, body);
  },
  async refreshNow() {
    return widgetSession.current.session;
  },
  subscribe() {
    return () => {};
  },
  onSessionInvalidated(fn: (uid: number | string | null) => void) {
    invalidationListeners.add(fn);
    return () => invalidationListeners.delete(fn);
  },
};

const syncedVehicles: Vehicle[] = [];
const bleState = {
  connected: false,
  syncGate: null as null | (() => Promise<void>),
  syncEntered: null as null | (() => void),
};
const fakeBleLink = {
  get uiState() {
    return { connected: bleState.connected };
  },
  async syncVehicleBleFlag(vehicle: Vehicle): Promise<void> {
    syncedVehicles.push(vehicle);
    bleState.syncEntered?.();
    if (bleState.syncGate) await bleState.syncGate();
  },
  async autoPrepareV2(_vehicle: Vehicle): Promise<void> {},
  async executePreparedV2(): Promise<void> {},
};

const carState = {
  linkState: 'online' as 'idle' | 'connecting' | 'online' | 'offline',
  status: null as VehicleStatus | null,
  connects: [] as Array<{ vin: string; uid: number }>,
  connectGate: null as null | (() => Promise<void>),
  readGate: null as null | (() => Promise<void>),
  readEntered: null as null | (() => void),
  sends: [] as Array<{ id: string }>,
};
const fakeCarLink = {
  get linkState() {
    return carState.linkState;
  },
  get status() {
    return carState.status;
  },
  async connect(vin: string, uid: number): Promise<void> {
    carState.connects.push({ vin, uid });
    if (carState.connectGate) await carState.connectGate();
    carState.linkState = 'online';
  },
  async readStatus(): Promise<VehicleStatus> {
    carState.readEntered?.();
    if (carState.readGate) await carState.readGate();
    return STATUS_FIXTURE;
  },
  subscribe() {
    return () => {};
  },
  async send(def: { id: string }): Promise<{ ok: boolean; msgId: string }> {
    carState.sends.push(def);
    return { ok: true, msgId: 'test-msg' };
  },
};

(globalThis as any).__xpengWidgetTest = {
  native: fakeNative,
  readSelectedVin: async (uid: string | number) => storage.get(selectedVinKey(uid)) ?? null,
  StorageKey,
  xpLog: () => {},
  carLink: fakeCarLink,
  bleLink: fakeBleLink,
  sessionStore: fakeSessionStore,
};

const carStubUrl = dataUrl(`export const carLink = globalThis.__xpengWidgetTest.carLink;`);
const bleStubUrl = dataUrl(`export const bleLink = globalThis.__xpengWidgetTest.bleLink;`);
const sessionStubUrl = dataUrl(`export const sessionStore = globalThis.__xpengWidgetTest.sessionStore;`);
const nativeStubUrl = dataUrl(`
export const native = globalThis.__xpengWidgetTest.native;
export const readSelectedVin = globalThis.__xpengWidgetTest.readSelectedVin;
export const StorageKey = globalThis.__xpengWidgetTest.StorageKey;
export const xpLog = globalThis.__xpengWidgetTest.xpLog;
`);

// ── 真实 session.ts 所需的 react-native fake ─────────────────────────────────

const rnFake = {
  storage: new Map<string, string>(),
  log: [] as string[],
};
(globalThis as any).__xpengRnFake = rnFake;
const reactNativeStubUrl = dataUrl(`
export const NativeModules = {
  XpengNet: {
    async storageGet(k) { return globalThis.__xpengRnFake.storage.get(k) ?? null; },
    async storageSet(k, v) { globalThis.__xpengRnFake.storage.set(k, v); },
    async storageRemove(k) { globalThis.__xpengRnFake.storage.delete(k); },
    async post() { throw new Error('unexpected network in test'); },
    log(_level, _tag, message) { globalThis.__xpengRnFake.log.push(String(message)); },
    async refreshWidgets() { return 0; },
    scheduleTimer() { return null; },
    cancelTimer() { return null; },
  },
};
export class NativeEventEmitter {
  constructor() {}
  addListener() { return { remove() {} }; }
  removeAllListeners() {}
}
`);

if (hasRegisterHooks) {
  registerHooks({
    resolve(
      specifier: string,
      context: any,
      nextResolve: (specifier: string, context: any) => any,
    ) {
      if (specifier === 'react-native') {
        return { url: reactNativeStubUrl, shortCircuit: true };
      }
      const parent = String(context?.parentURL ?? '');
      if (parent.includes('/apps/mobile/src/core/widget-bridge.ts')) {
        if (specifier === './car') return { url: carStubUrl, shortCircuit: true };
        if (specifier === './ble') return { url: bleStubUrl, shortCircuit: true };
        if (specifier === './session') return { url: sessionStubUrl, shortCircuit: true };
        if (specifier === './native') return { url: nativeStubUrl, shortCircuit: true };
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
}

const bridge: any = hasRegisterHooks
  ? await import('../apps/mobile/src/core/widget-bridge.ts')
  : null;
const sessionModule: any = hasRegisterHooks
  ? await import('../apps/mobile/src/core/session.ts')
  : null;

async function resetScenario(): Promise<void> {
  storage.clear();
  control.getCalls.length = 0;
  control.setCalls.length = 0;
  control.removeCalls.length = 0;
  control.refreshCount = 0;
  control.storageGetHook = null;
  control.storageSetHook = null;
  sessionCalls.length = 0;
  sessionInitControl.gate = null;
  sessionInitControl.entered = null;
  syncedVehicles.length = 0;
  bleState.syncGate = null;
  bleState.syncEntered = null;
  carState.linkState = 'online';
  carState.status = null;
  carState.connects.length = 0;
  carState.connectGate = null;
  carState.readGate = null;
  carState.readEntered = null;
  carState.sends.length = 0;
  widgetSession.current = { kind: 'active', session: { uid: 1001 } };
  cloudHandler = async () => ({ vehicles: [] });
  clearRemoteCapabilitiesCache();
  if (bridge) {
    bridge.invalidateVehicleCache();
    await bridge.clearWidgetSnapshot();
  }
}

async function waitUntil(predicate: () => boolean, label: string): Promise<void> {
  for (let i = 0; i < 100; i++) {
    if (predicate()) return;
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
  }
  assert.fail(`等待超时：${label}`);
}

test('离线回退不写热缓存：云端恢复后下一次 ensureVehicle 重新拉取新车辆', { skip: !hasRegisterHooks }, async () => {
  await resetScenario();
  const uid = 1001;
  const vehicleA = fakeVehicle('TESTVIN0000000001');
  const vehicleB = fakeVehicle('TESTVIN0000000002');

  assert.equal(await writeVehicleCache(vehicleStorageAdapter, uid, [vehicleA], null, 1), true);
  storage.set(selectedVinKey(uid), vehicleA.vin);

  let online = false;
  cloudHandler = async () => {
    if (!online) throw new Error('offline');
    return { vehicles: [vehicleB] };
  };
  const vehicleCalls = () =>
    sessionCalls.filter((c) => c.path === '/biz/v5/vehicle/v2/myVehicles').length;

  const first = await bridge.runWidgetCommand('refresh');
  assert.equal(first.ok, true);
  assert.equal(vehicleCalls(), 1);
  assert.deepEqual(syncedVehicles.map((v) => v.vin), [vehicleA.vin], '离线应回退本地车辆档案');

  // 联网恢复且车辆列表/默认车变化：不能被第一次的离线回退永久锁死。
  online = true;
  const second = await bridge.runWidgetCommand('refresh');
  assert.equal(second.ok, true);
  assert.equal(vehicleCalls(), 2, '上一次离线回退不得阻止下一次重新拉取云端车辆');
  assert.deepEqual(
    syncedVehicles.map((v) => v.vin),
    [vehicleA.vin, vehicleB.vin],
    '恢复联网后应切到云端返回的新车辆',
  );
});

test('clearWidgetSnapshot 代次守卫：在途读旧值的旧代次写入直接丢弃', { skip: !hasRegisterHooks }, async () => {
  await resetScenario();
  const oldSnapshot = JSON.stringify({ soc: 88, lockState: 1 });
  storage.set(StorageKey.widgetSnapshot, oldSnapshot);

  const readGate = deferred<string | null>();
  let readEnteredResolve!: () => void;
  const readEntered = new Promise<void>((resolve) => {
    readEnteredResolve = resolve;
  });
  control.storageGetHook = (key) => {
    if (key !== StorageKey.widgetSnapshot) return null;
    readEnteredResolve();
    return readGate.promise;
  };

  const staleWrite = bridge.publishStatus(STATUS_FIXTURE);
  await readEntered;
  const cleared = bridge.clearWidgetSnapshot();
  readGate.resolve(oldSnapshot);
  await staleWrite;
  await cleared;

  assert.equal(
    control.setCalls.filter((c) => c.key === StorageKey.widgetSnapshot).length,
    0,
    '清除后旧代次写入必须被丢弃，不得再次落盘',
  );
  assert.equal(storage.get(StorageKey.widgetSnapshot) ?? null, null, '清除后 widget.snapshot 不得复活');

  // 清除之后的新代次写入照常生效。
  control.storageGetHook = null;
  await bridge.publishStatus(STATUS_FIXTURE);
  assert.ok(storage.get(StorageKey.widgetSnapshot), '新代次写入应正常恢复落盘');
});

test('clearWidgetSnapshot 串行队列：清除排在在途存储写入之后，最终为空', { skip: !hasRegisterHooks }, async () => {
  await resetScenario();
  const setGate = deferred<void>();
  let setEnteredResolve!: () => void;
  const setEntered = new Promise<void>((resolve) => {
    setEnteredResolve = resolve;
  });
  control.storageSetHook = (key) => {
    if (key !== StorageKey.widgetSnapshot) return null;
    setEnteredResolve();
    return setGate.promise;
  };

  const write = bridge.publishStatus(STATUS_FIXTURE);
  await setEntered;
  const cleared = bridge.clearWidgetSnapshot();
  setGate.resolve();
  await write;
  await cleared;

  assert.equal(
    storage.get(StorageKey.widgetSnapshot) ?? null,
    null,
    '在途写入完成后清除任务必须执行，最终不得残留旧快照',
  );
});

test('remote-capabilities 代次守卫：清缓存后完成的旧探测不写回', async () => {
  clearRemoteCapabilitiesCache();
  const gate = deferred<string[]>();
  let called = false;
  const pending = probeRemoteCapabilities(async () => {
    called = true;
    return gate.promise;
  }, 'TESTVINCAP');
  assert.equal(called, true);
  clearRemoteCapabilitiesCache();
  gate.resolve(['WHEEL_HEAT']);
  const result = await pending;
  assert.equal(result.result, 'ok');
  assert.equal(getCachedRemoteCapabilities('TESTVINCAP'), null, '失效前发出的旧探测不得写回新代次缓存');

  // 新代次探测仍正常写入缓存。
  const fresh = await probeRemoteCapabilities(async () => ['AUTO_PARK'], 'TESTVINCAP');
  assert.equal(fresh.result, 'ok');
  assert.deepEqual(getCachedRemoteCapabilities('TESTVINCAP'), ['AUTO_PARK']);
  clearRemoteCapabilitiesCache();
});

test('widget-bridge 在途同步蓝牙开关后若已换号/登出，不再继续建连', { skip: !hasRegisterHooks }, async () => {
  await resetScenario();
  const uid = 1001;
  cloudHandler = async () => ({ vehicles: [fakeVehicle('TESTVIN0000000003')] });
  const gate = deferred<void>();
  let enteredResolve!: () => void;
  const entered = new Promise<void>((resolve) => {
    enteredResolve = resolve;
  });
  bleState.syncGate = () => gate.promise;
  bleState.syncEntered = () => enteredResolve();

  const pending = bridge.runWidgetCommand('refresh');
  await entered;
  // 同步蓝牙开关期间登出/换号。
  widgetSession.current = { kind: 'anonymous' };
  gate.resolve();
  const outcome = await pending;
  assert.deepEqual(outcome, { ok: false, reason: 'anonymous', detail: '未登录' });
});

test('会话失效源头捕获 uid：冷启动过期与显式 logout 均通知监听者', { skip: !hasRegisterHooks }, async () => {
  const { sessionStore } = sessionModule;
  rnFake.storage.clear();
  rnFake.log.length = 0;
  const uid = 424242;
  const expiredAt = Date.now() - 10_000;
  const saved = {
    accessToken: 'fake-at',
    refreshToken: 'fake-rt',
    uid,
    issuedAt: expiredAt - 100,
    expiresAt: expiredAt,
    refreshExpiresAt: expiredAt,
  };
  rnFake.storage.set(StorageKey.deviceId, 'a'.repeat(32));
  rnFake.storage.set(StorageKey.session, JSON.stringify({ session: saved, lastRefreshAt: expiredAt }));

  const seen: Array<number | string | null> = [];
  const unsub = sessionStore.onSessionInvalidated((invalidatedUid: number | string | null) => {
    seen.push(invalidatedUid);
  });
  await sessionStore.init();
  assert.equal(sessionStore.current.kind, 'relogin');
  assert.deepEqual(seen, [uid], '冷启动过期转 relogin 前必须通知失效 uid');
  assert.equal(sessionStore.lastInvalidatedUid, uid);
  assert.equal(rnFake.storage.get(StorageKey.session) ?? null, null);

  const now = Date.now();
  const nextUid = 515151;
  await sessionStore.adopt({
    accessToken: 'fake-at',
    refreshToken: 'fake-rt',
    uid: nextUid,
    issuedAt: now,
    expiresAt: now + 7_200_000,
    refreshExpiresAt: now + 7_776_000_000,
  });
  try {
    await sessionStore.logout();
  } finally {
    if (sessionStore.current.kind === 'active') await sessionStore.logout();
  }
  assert.equal(sessionStore.current.kind, 'anonymous');
  assert.deepEqual(seen, [uid, nextUid], '显式 logout 清除前也必须通知失效 uid');
  assert.equal(sessionStore.lastInvalidatedUid, nextUid);
  unsub();
});

test('widget-bridge 命令代次守卫：同 uid 在途同步蓝牙/建连期间 invalidateVehicleCache 后旧命令中止', { skip: !hasRegisterHooks }, async () => {
  await resetScenario();
  cloudHandler = async () => ({ vehicles: [fakeVehicle('TESTVIN0000000005')] });

  // 阶段一：同步蓝牙开关期间切车/重登 → 旧命令不得继续建连/下发。
  const syncGate = deferred<void>();
  let syncEnteredResolve!: () => void;
  const syncEntered = new Promise<void>((resolve) => {
    syncEnteredResolve = resolve;
  });
  bleState.syncGate = () => syncGate.promise;
  bleState.syncEntered = () => syncEnteredResolve();

  const pending1 = bridge.runWidgetCommand('flash');
  await syncEntered;
  bridge.invalidateVehicleCache();
  syncGate.resolve();
  const outcome1 = await pending1;
  assert.equal(outcome1.ok, false, '旧代次命令必须中止');
  assert.equal(carState.sends.length, 0, '同步蓝牙期间切车后不得向车辆发送指令');

  await resetScenario();
  cloudHandler = async () => ({ vehicles: [fakeVehicle('TESTVIN0000000005')] });

  // 阶段二：建连期间切车/重登 → 旧命令不得等链路落定后继续下发。
  carState.linkState = 'connecting';
  const connectGate = deferred<void>();
  carState.connectGate = () => connectGate.promise;
  const pending2 = bridge.runWidgetCommand('flash');
  await waitUntil(() => carState.connects.length === 1, '进入 carLink.connect');
  bridge.invalidateVehicleCache();
  connectGate.resolve();
  const outcome2 = await pending2;
  assert.equal(outcome2.ok, false, '建连期间切车后旧命令必须中止');
  assert.equal(carState.sends.length, 0, '建连期间切车后不得向车辆发送指令');
});

test('widget-bridge 快照代次守卫：clearWidgetSnapshot 前启动的旧命令完成时不复活旧快照字段', { skip: !hasRegisterHooks }, async () => {
  await resetScenario();
  cloudHandler = async () => ({ vehicles: [fakeVehicle('TESTVIN0000000006')] });
  const readGate = deferred<void>();
  let readEnteredResolve!: () => void;
  const readEntered = new Promise<void>((resolve) => {
    readEnteredResolve = resolve;
  });
  carState.readGate = () => readGate.promise;
  carState.readEntered = () => readEnteredResolve();

  const pending = bridge.runWidgetCommand('flash');
  await readEntered;
  assert.equal(carState.sends.length, 1, '旧命令应已走到下发后的回读阶段');
  await bridge.clearWidgetSnapshot();
  readGate.resolve();
  await pending;

  assert.equal(
    storage.get(StorageKey.widgetSnapshot) ?? null,
    null,
    '清除后到达的旧命令不得以新代次把旧读数/反馈写回快照',
  );
  assert.equal(
    control.setCalls.filter((c) => c.key === StorageKey.widgetSnapshot).length,
    0,
    '旧命令的 finish 写入必须被代次守卫丢弃',
  );
});

test('widget-bridge 冷启 init 期间失效换号：旧命令中止，不向 B 下发也不写 B 快照', { skip: !hasRegisterHooks }, async () => {
  await resetScenario();
  const uidA = 1001;
  const uidB = 2002;
  cloudHandler = async () => ({ vehicles: [fakeVehicle('TESTVIN0000000007')] });
  widgetSession.current = { kind: 'loading' };

  const initGate = deferred<void>();
  let initEnteredResolve!: () => void;
  const initEntered = new Promise<void>((resolve) => {
    initEnteredResolve = resolve;
  });
  sessionInitControl.gate = () => initGate.promise;
  sessionInitControl.entered = () => initEnteredResolve();

  const pending = bridge.runWidgetCommand('flash');
  await initEntered;
  // 等待 init 期间：旧账号失效并已激活新账号 B。
  for (const listener of invalidationListeners) listener(uidA);
  widgetSession.current = { kind: 'active', session: { uid: uidB } };
  initGate.resolve();
  const outcome = await pending;

  assert.equal(outcome.ok, false, '旧命令必须中止');
  assert.equal(sessionCalls.length, 0, '不得以新账号 B 的 uid 拉取车辆或发业务请求');
  assert.equal(carState.connects.length, 0, '不得向 B 发起连接');
  assert.equal(carState.sends.length, 0, '不得向 B 发送指令');
  assert.equal(
    control.setCalls.filter((c) => c.key === StorageKey.widgetSnapshot).length,
    0,
    '不得写入新账号 B 的快照',
  );
});

test('widget-bridge 模块初始化即订阅会话失效，Headless 可直接清理账号缓存与快照', { skip: !hasRegisterHooks }, async () => {
  await resetScenario();
  const uid = 7777;
  const vehicle = fakeVehicle('TESTVIN0000000004');
  assert.equal(await writeVehicleCache(vehicleStorageAdapter, uid, [vehicle], null, 1), true);
  storage.set(StorageKey.widgetSnapshot, JSON.stringify({ soc: 66 }));
  const probe = await probeRemoteCapabilities(async () => ['WHEEL_HEAT'], 'TESTVINHEADLESS');
  assert.equal(probe.result, 'ok');
  assert.ok(getCachedRemoteCapabilities('TESTVINHEADLESS'));
  assert.ok(invalidationListeners.size >= 1, 'widget-bridge 应在模块加载时注册失效监听');

  for (const listener of invalidationListeners) listener(uid);
  await waitUntil(
    () =>
      (storage.get(vehicleCacheKey(uid)) ?? null) === null &&
      (storage.get(StorageKey.widgetSnapshot) ?? null) === null &&
      getCachedRemoteCapabilities('TESTVINHEADLESS') === null,
    '会话失效清理完成',
  );
});
