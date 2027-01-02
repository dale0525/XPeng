import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type {
  RuleScheduleTask,
  ScheduleHeadlessPayload,
  ScheduleRunLog,
} from '../packages/protocol/src/schedule-contracts.ts';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel: string): string => readFileSync(join(ROOT, rel), 'utf8');
const NOW = 1_800_000_000_000;

let hooksInstalled = false;
function ensureHooks(): void {
  if (hooksInstalled) return;
  hooksInstalled = true;
  const fakeBleUrl = `data:text/javascript,${encodeURIComponent(`
const state = {
  listeners: new Set(),
  subscribeCalls: 0,
  emit(event) { for (const listener of [...state.listeners]) listener(event); },
  reset() { state.listeners.clear(); state.subscribeCalls = 0; },
};
globalThis.__xpengFakeBle = state;
export const bleLink = {};
export function subscribeBleAutomationEvent(listener) {
  state.subscribeCalls += 1;
  state.listeners.add(listener);
  return () => { state.listeners.delete(listener); };
}
`)}`;
  const reactNativeUrl = `data:text/javascript,${encodeURIComponent(`
const dummy = new Proxy({}, { get: (_t, prop) => prop === 'then' ? undefined : () => Promise.resolve(null) });
export const NativeModules = new Proxy({}, { get: () => dummy });
export class NativeEventEmitter { addListener() { return { remove() {} }; } }
export const AppRegistry = { registerHeadlessTask() {} };
export const AppState = { currentState: 'active', addEventListener: () => ({ remove() {} }) };
export const PermissionsAndroid = { PERMISSIONS: {}, RESULTS: {}, check: async () => true, request: async () => 'granted', requestMultiple: async () => ({}) };
export const LogBox = { ignoreLogs() {} };
export default { NativeModules, AppRegistry, AppState, NativeEventEmitter, PermissionsAndroid, LogBox };
`)}`;
  registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === 'react-native') return { url: reactNativeUrl, shortCircuit: true };
      if (
        (specifier === './ble.ts' || specifier === './ble') &&
        context.parentURL &&
        (context.parentURL.endsWith('/schedule-plugins.ts') ||
          context.parentURL.endsWith('/schedule-ble-hooks.ts'))
      ) {
        return { url: fakeBleUrl, shortCircuit: true };
      }
      try {
        return nextResolve(specifier, context);
      } catch (error) {
        if (!specifier.endsWith('.ts')) {
          try {
            return nextResolve(`${specifier}.ts`, context);
          } catch {
            // 保留原始解析错误
          }
        }
        throw error;
      }
    },
  });
}

function fakeBleState(): {
  listeners: Set<unknown>;
  subscribeCalls: number;
  emit(event: Record<string, unknown>): void;
  reset(): void;
} {
  return (globalThis as Record<string, unknown>).__xpengFakeBle as {
    listeners: Set<unknown>;
    subscribeCalls: number;
    emit(event: Record<string, unknown>): void;
    reset(): void;
  };
}

async function waitFor(predicate: () => boolean, timeoutMs = 500): Promise<void> {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) {
      throw new Error('waitFor timeout');
    }
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

function makeTask(overrides: Partial<RuleScheduleTask> = {}): RuleScheduleTask {
  return {
    id: 'task_ble',
    uid: 'uid_ble',
    vin: 'VIN_BLE',
    title: 'BLE 自动化',
    enabled: true,
    trigger: { kind: 'daily', time: '07:30' },
    triggerExpr: {
      type: 'or',
      children: [
        { type: 'vehicle.lock', triggerId: 'lock1', event: 'lock' },
        { type: 'vehicle.lock', triggerId: 'unlock1', event: 'unlock' },
        { type: 'vehicle.lock', triggerId: 'auto-lock1', event: 'auto_lock' },
      ],
    },
    notifyMode: 'failure_only',
    maxDailyRuns: 5,
    cooldownMs: 60_000,
    externalTriggerEnabled: false,
    createdAt: NOW,
    updatedAt: NOW,
    mode: 'rule',
    actions: [{ commandId: 'door.lock' }],
    ...overrides,
  };
}

function makeRuntimeStore(task: RuleScheduleTask) {
  const logs: ScheduleRunLog[] = [];
  const claims = new Set<string>();
  const store = {
    getTask: async (id: string) => (id === task.id ? task : null),
    listTasks: async () => [task],
    getPolicy: async () => 'deny' as const,
    getEpoch: async () => 0,
    getBoundPileMac: async () => null,
    claimSlot: async (input: { taskId: string; slot: string; vin: string }) => {
      const key = `${input.taskId}:${input.slot}`;
      if (claims.has(key)) return false;
      claims.add(key);
      return true;
    },
    isSlotClaimed: async (input: { taskId: string; slot: string; vin: string }) =>
      claims.has(`${input.taskId}:${input.slot}`),
    appendLog: async (log: ScheduleRunLog) => {
      logs.push(log);
      return log;
    },
    listLogs: async () => [...logs],
    verifyExternalTriggerToken: async () => false,
  };
  return { store, logs };
}

test('BLE 钩子：全部 8 类事件经 schedule-plugins 上报原生缓冲并触发转换回调', async () => {
  ensureHooks();
  const plugins = await import('../apps/mobile/src/core/schedule-plugins.ts');
  const bleHooks = await import('../apps/mobile/src/core/schedule-ble-hooks.ts');
  const native = await import('../apps/mobile/src/core/native-schedule.ts');
  plugins.__resetSchedulePluginsForTest();
  const fakeBle = fakeBleState();
  fakeBle.reset();
  const reported: Array<Record<string, unknown>> = [];
  native.__setScheduleNativeForTest(
    () =>
      ({
        reportBleEvent: async (input: Record<string, unknown>) => {
          reported.push(input);
          return true;
        },
      }) as never,
  );
  try {
    const received: Array<{ event: string; type: string; eventType: string }> = [];
    const dispose = bleHooks.installScheduleBleHooks({
      pluginName: 'h-all',
      onEvent: (event, info) => {
        received.push({
          event: String(event.event),
          type: info.triggerEvent.type,
          eventType: info.eventType,
        });
      },
    });
    const allTypes = [
      'connected',
      'disconnected',
      'near',
      'leave',
      'auto_unlock',
      'auto_lock',
      'unlock',
      'lock',
    ] as const;
    allTypes.forEach((eventType, index) => {
      fakeBle.emit({
        event: eventType,
        occurredAt: NOW + index,
        vin: 'VIN_BLE',
        deviceAddress: 'AA:BB:CC:DD:EE:FF',
        source: eventType === 'auto_lock' ? 'cloud_fallback' : 'link',
      });
    });
    await waitFor(() => reported.length === 8 && received.length === 8);
    assert.deepEqual(received.map((item) => item.event), allTypes);
    assert.deepEqual(reported.map((item) => item.event), allTypes);
    assert.equal(received.find((item) => item.event === 'near')?.type, 'vehicle.proximity');
    assert.equal(received.find((item) => item.event === 'leave')?.type, 'vehicle.proximity');
    assert.equal(received.find((item) => item.event === 'connected')?.type, 'vehicle.ble');
    assert.equal(received.find((item) => item.event === 'disconnected')?.type, 'vehicle.ble');
    for (const eventType of ['auto_unlock', 'auto_lock', 'unlock', 'lock']) {
      assert.equal(
        received.find((item) => item.event === eventType)?.type,
        'vehicle.lock',
        eventType,
      );
    }
    assert.equal(bleHooks.bleEventTypeToTriggerType('unknown'), null);
    assert.equal(bleHooks.bleAutomationEventToTriggerEvent({ event: 'bad' } as never), null);
    dispose();
    assert.equal(fakeBle.listeners.size, 0);
  } finally {
    native.__setScheduleNativeForTest(null);
    plugins.__resetSchedulePluginsForTest();
  }
});

test('BLE 钩子：引用计数、晚注册、同名覆盖与幂等卸载安全', async () => {
  ensureHooks();
  const plugins = await import('../apps/mobile/src/core/schedule-plugins.ts');
  const bleHooks = await import('../apps/mobile/src/core/schedule-ble-hooks.ts');
  plugins.__resetSchedulePluginsForTest();
  const fakeBle = fakeBleState();
  fakeBle.reset();
  const releaseBase = plugins.installSchedulePlugins();
  assert.equal(fakeBle.listeners.size, 1);

  const callsA: string[] = [];
  const callsB: string[] = [];
  const disposeA = bleHooks.installScheduleBleHooks({
    pluginName: 'h1',
    onEvent: (event) => callsA.push(String(event.event)),
  });
  assert.equal(fakeBle.listeners.size, 2, '已安装后晚注册插件应立即激活');
  fakeBle.emit({ event: 'connected', occurredAt: NOW });
  assert.deepEqual(callsA, ['connected']);

  const disposeB = bleHooks.installScheduleBleHooks({
    pluginName: 'h1',
    onEvent: (event) => callsB.push(String(event.event)),
  });
  assert.equal(fakeBle.listeners.size, 2, '同名覆盖不得叠加重复订阅');
  fakeBle.emit({ event: 'lock', occurredAt: NOW + 1 });
  assert.deepEqual(callsA, ['connected'], '旧同名插件应已停用');
  assert.deepEqual(callsB, ['lock']);

  disposeA();
  disposeA();
  assert.equal(fakeBle.listeners.size, 2);
  fakeBle.emit({ event: 'unlock', occurredAt: NOW + 2 });
  assert.deepEqual(callsB, ['lock', 'unlock'], '释放旧句柄不得误伤当前同名插件');

  disposeB();
  disposeB();
  assert.equal(fakeBle.listeners.size, 1, '卸载钩子后仍保留主运行时内置 BLE 桥');
  fakeBle.emit({ event: 'near', occurredAt: NOW + 3 });
  assert.deepEqual(callsB, ['lock', 'unlock']);

  releaseBase();
  releaseBase();
  assert.equal(fakeBle.listeners.size, 0);
});

test('BLE 钩子：运行时按 triggerExpr 匹配并触发任务，日志记录 ble 来源与精确 triggerId', async () => {
  ensureHooks();
  const plugins = await import('../apps/mobile/src/core/schedule-plugins.ts');
  const native = await import('../apps/mobile/src/core/native-schedule.ts');
  const runtimeMod = await import('../apps/mobile/src/core/schedule-runtime.ts');
  plugins.__resetSchedulePluginsForTest();
  const fakeBle = fakeBleState();
  fakeBle.reset();
  const reported: Array<Record<string, unknown>> = [];
  native.__setScheduleNativeForTest(
    () =>
      ({
        reportBleEvent: async (input: Record<string, unknown>) => {
          reported.push(input);
          return true;
        },
      }) as never,
  );
  const task = makeTask();
  const fake = makeRuntimeStore(task);
  const sent: string[] = [];
  const runtime = runtimeMod.createScheduleRuntime({
    store: fake.store,
    autoRegister: false,
    enableBleHooks: true,
    now: () => NOW,
    sessionStore: { init: async () => {}, getState: () => ({ kind: 'active', uid: 'uid_ble' }) },
    sendCommand: async (def) => {
      sent.push(def.id);
      return { ok: true, msgId: 'm1' };
    },
  });
  try {
    await waitFor(() => fakeBle.listeners.size >= 2);
    fakeBle.emit({
      event: 'lock',
      occurredAt: NOW,
      vin: 'VIN_BLE',
      deviceAddress: 'AA:BB',
      source: 'link',
    });
    await waitFor(() => fake.logs.length === 1);
    assert.equal(fake.logs[0]?.triggerSource, 'ble');
    assert.equal(fake.logs[0]?.triggerId, 'lock1');
    assert.match(fake.logs[0]?.slot ?? '', /^ble:lock1:/);
    assert.deepEqual(sent, ['door.lock']);

    fakeBle.emit({
      event: 'auto_lock',
      occurredAt: NOW + 1_000,
      vin: 'VIN_BLE',
      source: 'cloud_fallback',
    });
    await waitFor(() => fake.logs.length === 2);
    assert.equal(fake.logs[1]?.triggerSource, 'ble');
    assert.equal(fake.logs[1]?.triggerId, 'auto-lock1');
    await waitFor(() => reported.length === 2);
  } finally {
    runtime.dispose();
    native.__setScheduleNativeForTest(null);
    plugins.__resetSchedulePluginsForTest();
  }
});

test('BLE 原生接线：BleAutomationHandler 使用 eventHistory 单例 + dispatcher，模块仍转发 reportBleEvent', () => {
  const handler = read(
    'apps/mobile/android/app/src/main/java/com/logiconsole/xpcarinfo/schedule/BleAutomationHandler.kt',
  );
  assert.match(handler, /AutomationEventHistoryStore\.get\(/);
  assert.match(handler, /store\.commit\(entry\)/);
  assert.match(handler, /source = "ble"/);
  assert.match(handler, /store\.read\(eventId\)/);
  assert.match(handler, /AutomationTriggerDispatcher\.dispatch\(/);
  assert.match(handler, /private val commitLock = Any\(\)/);
  assert.match(handler, /synchronized\(commitLock\)/);
  assert.doesNotMatch(handler, /getDeclaredField\("instance"\)/);
  assert.match(handler, /getOrElse \{ return@synchronized "failed" \}/);
  for (const eventType of [
    'connected',
    'disconnected',
    'near',
    'leave',
    'auto_unlock',
    'auto_lock',
    'unlock',
    'lock',
  ]) {
    assert.match(handler, new RegExp(`"${eventType}"`));
  }
  const module = read(
    'apps/mobile/android/app/src/main/java/com/logiconsole/xpcarinfo/schedule/XpengScheduleModule.kt',
  );
  assert.match(module, /fun reportBleEvent\(/);
  assert.match(module, /BleAutomationHandler\.handle\(type, payload\)/);
  const hooks = read('apps/mobile/src/core/schedule-ble-hooks.ts');
  assert.match(hooks, /subscribeBleAutomationEvent/);
  assert.match(hooks, /registerSchedulePlugin/);
  assert.match(hooks, /installSchedulePlugins/);
  assert.match(hooks, /reportBleEvent/);
  assert.match(hooks, /vehicle\.proximity/);
  assert.match(hooks, /vehicle\.lock/);
  assert.match(hooks, /vehicle\.ble/);
});

test('BLE 事件转换保留 vin 字段供多车隔离使用', async () => {
  ensureHooks();
  const bleHooks = await import('../apps/mobile/src/core/schedule-ble-hooks.ts');
  const converted = bleHooks.bleAutomationEventToTriggerEvent({
    event: 'lock',
    occurredAt: NOW,
    vin: '  VIN_A  ',
    deviceAddress: 'AA:BB',
  });
  assert.equal(converted?.vin, 'VIN_A');
  assert.equal(converted?.type, 'vehicle.lock');
});

test('反例 P1-3：BLE 运行时按 VIN 与活跃会话 uid 隔离，跨账号事件不写入 evaluator', async () => {
  ensureHooks();
  const plugins = await import('../apps/mobile/src/core/schedule-plugins.ts');
  const native = await import('../apps/mobile/src/core/native-schedule.ts');
  const runtimeMod = await import('../apps/mobile/src/core/schedule-runtime.ts');
  plugins.__resetSchedulePluginsForTest();
  const fakeBle = fakeBleState();
  fakeBle.reset();
  native.__setScheduleNativeForTest(
    () =>
      ({
        reportBleEvent: async () => true,
      }) as never,
  );

  const taskA = makeTask({
    id: 'task-a',
    vin: 'VIN_A',
    uid: 'uid_A',
    triggerExpr: { type: 'vehicle.lock', triggerId: 'a-lock', event: 'lock' },
  });
  const taskB = makeTask({
    id: 'task-b',
    vin: 'VIN_B',
    uid: 'uid_A',
    triggerExpr: { type: 'vehicle.lock', triggerId: 'b-lock', event: 'lock' },
  });
  const taskC = makeTask({
    id: 'task-c',
    vin: 'VIN_A',
    uid: 'uid_B',
    triggerExpr: {
      type: 'and',
      windowMinutes: 10,
      children: [
        { type: 'vehicle.lock', triggerId: 'c-lock', event: 'lock' },
        { type: 'vehicle.ble', triggerId: 'c-ble', event: 'connected' },
      ],
    },
  });
  const allTasks = [taskA, taskB, taskC];
  const logs: ScheduleRunLog[] = [];
  const claimed = new Set<string>();
  const store = {
    getTask: async (id: string) => allTasks.find((item) => item.id === id) ?? null,
    listTasks: async () => [...allTasks],
    getPolicy: async () => 'deny' as const,
    getEpoch: async () => 0,
    getBoundPileMac: async () => null,
    claimSlot: async (input: { taskId: string; slot: string; triggerId?: string }) => {
      const key = `${input.taskId}:${input.slot}:${input.triggerId ?? ''}`;
      if (claimed.has(key)) return false;
      claimed.add(key);
      return true;
    },
    isSlotClaimed: async () => false,
    appendLog: async (log: ScheduleRunLog) => {
      logs.push(log);
      return log;
    },
    listLogs: async () => [...logs],
    verifyExternalTriggerToken: async () => false,
  };
  let sessionState: unknown = { kind: 'active', uid: 'uid_A' };
  const runtime = runtimeMod.createScheduleRuntime({
    store,
    autoRegister: false,
    enableBleHooks: true,
    now: () => NOW,
    getSessionState: () => sessionState,
    sendCommand: async () => ({ ok: true, msgId: 'm1' }),
  });
  try {
    await waitFor(() => fakeBle.listeners.size >= 2);

    // VIN_A 的 lock：A 命中，B 因 VIN 不同不触发，C 因当前会话 uid_A != task.uid_B 不触发。
    fakeBle.emit({ event: 'lock', occurredAt: NOW, vin: 'VIN_A' });
    await waitFor(() => logs.length === 1);
    await new Promise((resolve) => setTimeout(resolve, 40));
    assert.deepEqual(logs.map((item) => item.taskId), ['task-a']);

    // 切到 uid_B 会话：C 的会话校验现在可通过，但若上一轮 C 被跨账号拒绝时写入了 lock 到
    // AND 窗口，这次 connected 会错误凑齐 AND。保持 0 条 C 日志即证明窗口未被污染。
    sessionState = { kind: 'active', uid: 'uid_B' };
    fakeBle.emit({ event: 'connected', occurredAt: NOW + 1_000, vin: 'VIN_A' });
    await new Promise((resolve) => setTimeout(resolve, 80));
    assert.equal(logs.filter((item) => item.taskId === 'task-c').length, 0);
    assert.equal(logs.filter((item) => item.taskId === 'task-b').length, 0);

    // 会话不可用时整体 fail-closed：A 不再触发。
    sessionState = { kind: 'inactive' };
    fakeBle.emit({ event: 'lock', occurredAt: NOW + 5_000, vin: 'VIN_A' });
    await new Promise((resolve) => setTimeout(resolve, 60));
    assert.equal(logs.filter((item) => item.taskId === 'task-a').length, 1);
  } finally {
    runtime.dispose();
    native.__setScheduleNativeForTest(null);
    plugins.__resetSchedulePluginsForTest();
  }
});
