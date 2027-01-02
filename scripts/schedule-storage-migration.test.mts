import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  SCHEDULE_EVENT_HISTORY_SCHEMA,
  type RuleScheduleTask,
} from '../packages/protocol/src/schedule-contracts.ts';
import {
  guardsToConditionExpr,
  normalizeScheduleTask,
  resolveScheduleVehicleLocation,
} from '../apps/mobile/src/core/schedule-normalize.ts';
import {
  ScheduleStoreError,
  __resetScheduleStoreForTest,
  __setScheduleStoreDepsForTest,
  appendScheduleLog,
  claimScheduleSlot,
  getScheduleTask,
  isScheduleSlotClaimed,
  listScheduleLogs,
  listScheduleTasks,
  saveScheduleTask,
} from '../apps/mobile/src/core/schedule-store.ts';
import { StorageKey } from '../apps/mobile/src/core/storage-keys.ts';
import {
  appendScheduleEvent,
  buildScheduleEventHistoryEntry,
  clearScheduleEvents,
  getScheduleEventCursor,
  listScheduleEvents,
  readScheduleEvent,
  setScheduleEventCursor,
} from '../apps/mobile/src/core/schedule-event-history.ts';
import { __setScheduleNativeForTest } from '../apps/mobile/src/core/native-schedule.ts';
import { resetControlGate } from '../packages/protocol/src/ai-control-gate.ts';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel: string): string => readFileSync(join(ROOT, rel), 'utf8');
const BASE_TIME = 1_700_000_000_000;

function makeFakeStorage() {
  const map = new Map<string, string>();
  return {
    map,
    storageGet: async (key: string) => map.get(key) ?? null,
    storageSet: async (key: string, value: string) => {
      map.set(key, value);
    },
    storageRemove: async (key: string) => {
      map.delete(key);
    },
  };
}

function setupStore() {
  __resetScheduleStoreForTest();
  resetControlGate();
  const fake = makeFakeStorage();
  __setScheduleStoreDepsForTest({
    storageGet: fake.storageGet,
    storageSet: fake.storageSet,
    storageRemove: fake.storageRemove,
    now: () => BASE_TIME,
  });
  return fake;
}

function makeLegacyTask(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 'legacy-1',
    uid: 'uid-1',
    vin: 'VIN1234567890',
    title: '通勤',
    mode: 'rule',
    enabled: true,
    trigger: { kind: 'daily', time: '07:30' },
    guards: {
      minBatteryPercent: 20,
      requireOnline: true,
      requirePileConnected: true,
      maxOutsideTempC: 35,
      minOutsideTempC: -10,
      weather: { allowRain: false, minTempC: 5, maxTempC: 30 },
      phone: { requireCharging: true, minBatteryPercent: 30, requireWifi: true },
      placeName: '家',
      wifiSsids: ['HomeWiFi', 'OfficeWiFi'],
    },
    notifyMode: 'every',
    maxDailyRuns: 3,
    cooldownMs: 300_000,
    externalTriggerEnabled: false,
    createdAt: BASE_TIME,
    updatedAt: BASE_TIME,
    actions: [{ commandId: 'hvac.on', waitSeconds: 5 }],
    ...overrides,
  };
}

test('旧单触发器 + 扁平 guards 无损归一化为 T0 表达式', () => {
  const normalized = normalizeScheduleTask(makeLegacyTask());
  assert.ok(normalized);
  assert.deepEqual(normalized!.triggerExpr, {
    type: 'time',
    triggerId: 'default',
    kind: 'daily',
    time: '07:30',
  });
  assert.equal(normalized!.guards?.requireOnline, true);
  const condition = normalized!.mode === 'rule' ? normalized!.conditionExpr : undefined;
  assert.ok(condition);
  const flat = JSON.stringify(condition);
  assert.match(flat, /"field":"vehicle\.online"/);
  assert.match(flat, /"field":"vehicle\.pileConnected"/);
  assert.match(flat, /"field":"weather\.outsideTempC"/);
  assert.match(flat, /"field":"weather\.apparentTempC"/);
  assert.match(flat, /"field":"weather\.raining"/);
  assert.match(flat, /"field":"weather\.snowing"/);
  assert.match(flat, /"field":"location\.favoritePlace"/);
  assert.match(flat, /"field":"phone\.charging"/);
  assert.match(flat, /"field":"phone\.network"/);
  assert.match(flat, /"field":"phone\.wifiSsid"/);
});

test('旧 once 保留反序列化兼容但不生成 triggerExpr；非法结构返回 null', () => {
  const once = normalizeScheduleTask(
    makeLegacyTask({ trigger: { kind: 'once', time: '07:30' } }),
  );
  assert.ok(once);
  assert.equal(once!.trigger.kind, 'once');
  assert.equal(once!.triggerExpr, undefined);

  assert.equal(normalizeScheduleTask(makeLegacyTask({ guards: { minBatteryPercent: 150 } })), null);
  assert.equal(normalizeScheduleTask(makeLegacyTask({ trigger: { kind: 'bogus' } })), null);
  const duplicate = normalizeScheduleTask(
    makeLegacyTask({
      triggerExpr: {
        type: 'and',
        windowMinutes: 5,
        children: [
          { type: 'time', triggerId: 'dup', kind: 'daily', time: '07:30' },
          { type: 'time', triggerId: 'dup', kind: 'daily', time: '08:30' },
        ],
      },
    }),
  );
  assert.equal(duplicate, null);
  const trimmedDuplicate = normalizeScheduleTask(
    makeLegacyTask({
      triggerExpr: {
        type: 'and',
        windowMinutes: 5,
        children: [
          { type: 'time', triggerId: 'dup', kind: 'daily', time: '07:30' },
          { type: 'time', triggerId: ' dup ', kind: 'daily', time: '08:30' },
        ],
      },
    }),
  );
  assert.equal(trimmedDuplicate, null);
  const trimmedId = normalizeScheduleTask(
    makeLegacyTask({
      triggerExpr: {
        type: 'time',
        triggerId: '  t1  ',
        kind: 'daily',
        time: '07:30',
      },
    }),
  );
  assert.equal((trimmedId?.triggerExpr as { triggerId?: string } | undefined)?.triggerId, 't1');

  const onceWithWindow = normalizeScheduleTask(
    makeLegacyTask({ trigger: { kind: 'once', time: '07:30', windowSeconds: 120 } }),
  );
  assert.ok(onceWithWindow);
  assert.equal(onceWithWindow!.trigger.windowSeconds, 120);
  assert.equal(onceWithWindow!.triggerExpr, undefined);
});

test('guardsToConditionExpr 覆盖边界映射且空 guards 不产生表达式', () => {
  assert.equal(guardsToConditionExpr({}), undefined);
  const expr = guardsToConditionExpr({ maxOutsideTempC: 30, minOutsideTempC: 5 });
  assert.deepEqual(expr, {
    type: 'and',
    children: [
      { type: 'condition', field: 'weather.outsideTempC', op: 'lt', value: 30 },
      { type: 'condition', field: 'weather.outsideTempC', op: 'gt', value: 5 },
    ],
  });
});

test('存储读取懒迁移旧任务并回写；保存拒绝保留前缀与非法结构', async () => {
  const fake = setupStore();
  fake.map.set(StorageKey.scheduleTasks, JSON.stringify([makeLegacyTask()]));
  const tasks = await listScheduleTasks();
  assert.equal(tasks.length, 1);
  assert.ok(tasks[0]!.triggerExpr);
  assert.ok(tasks[0]!.mode === 'rule' && tasks[0]!.conditionExpr);
  const persisted = JSON.parse(fake.map.get(StorageKey.scheduleTasks) ?? '[]') as unknown[];
  assert.ok((persisted[0] as Record<string, unknown>).triggerExpr);

  const saved = await saveScheduleTask(makeLegacyTask({ id: 'new-1' }) as unknown as RuleScheduleTask);
  assert.equal(saved.id, 'new-1');
  assert.ok(saved.triggerExpr);
  assert.ok((await getScheduleTask('new-1'))?.triggerExpr);

  await assert.rejects(
    () =>
      saveScheduleTask(
        makeLegacyTask({ id: 'alarms.v2:collision' }) as unknown as RuleScheduleTask,
      ),
    (error: unknown) => error instanceof ScheduleStoreError && error.code === 'E_INVALID_TASK',
  );
  await assert.rejects(
    () =>
      saveScheduleTask(
        makeLegacyTask({ guards: { minBatteryPercent: 'bad' } }) as unknown as RuleScheduleTask,
      ),
    (error: unknown) => error instanceof ScheduleStoreError && error.code === 'E_INVALID_TASK',
  );
});

test('日志白名单放行 ble/poll/phone 来源与 triggerId', async () => {
  setupStore();
  for (const source of ['ble', 'poll', 'phone'] as const) {
    const entry = await appendScheduleLog({
      id: `log-${source}`,
      taskId: 'task-1',
      taskTitle: 'title',
      mode: 'rule',
      triggerSource: source,
      triggerId: 'trigger-a',
      slot: '2027-01-02T07:30',
      status: 'success',
      steps: [],
      durationMs: 1,
      redactedSummary: 'ok',
      createdAt: BASE_TIME,
    });
    assert.equal(entry.status, 'success');
    assert.equal(entry.triggerSource, source);
    assert.equal(entry.triggerId, 'trigger-a');
  }
  const logs = await listScheduleLogs();
  assert.deepEqual(logs.map((log) => log.triggerSource), ['ble', 'poll', 'phone']);
});

test('槽位认领按 triggerId 使用同构 4 元组键并独立去重', async () => {
  const fake = setupStore();
  assert.equal(
    await claimScheduleSlot({
      taskId: 'task-1',
      slot: '2027-01-02T07:30',
      vin: 'VIN123',
      triggerId: 'trigger-a',
    }),
    true,
  );
  assert.equal(
    await claimScheduleSlot({
      taskId: 'task-1',
      slot: '2027-01-02T07:30',
      vin: 'VIN123',
      triggerId: 'trigger-a',
    }),
    false,
  );
  assert.equal(
    await claimScheduleSlot({
      taskId: 'task-1',
      slot: '2027-01-02T07:30',
      vin: 'VIN123',
      triggerId: 'trigger-b',
    }),
    true,
  );
  const slots = JSON.parse(fake.map.get(StorageKey.scheduleSlots) ?? '{}') as Record<string, number>;
  assert.ok('["task-1","2027-01-02T07:30","VIN123","trigger-a"]' in slots);
  assert.ok('["task-1","2027-01-02T07:30","VIN123","trigger-b"]' in slots);
});

test('事件历史桥接构造 schema 记录并透传原生读写/游标/清空', async () => {
  const entry = buildScheduleEventHistoryEntry({
    source: 'ble',
    type: 'connected',
    occurredAt: 100,
    eventId: 'evt-1',
    payload: { vin: 'VIN1' },
  });
  assert.deepEqual(entry, {
    schemaVersion: SCHEDULE_EVENT_HISTORY_SCHEMA,
    eventId: 'evt-1',
    source: 'ble',
    type: 'connected',
    occurredAt: 100,
    payload: { vin: 'VIN1' },
  });
  assert.equal(buildScheduleEventHistoryEntry({ source: 'bogus' as never, type: 'x' }), null);

  let appended: unknown = null;
  let cursorSet: unknown = null;
  let cleared = false;
  __setScheduleNativeForTest(() => ({
    appendEventHistory: async (value: unknown) => {
      appended = value;
      return true;
    },
    listEventHistory: async () => ({
      schemaVersion: SCHEDULE_EVENT_HISTORY_SCHEMA,
      entries: [entry],
      nextCursor: { occurredAt: 100, eventId: 'evt-1' },
    }),
    readEventHistory: async () => entry,
    getEventHistoryCursor: async () => ({ occurredAt: 100, eventId: 'evt-1' }),
    setEventHistoryCursor: async (value: unknown) => {
      cursorSet = value;
      return true;
    },
    clearEventHistory: async () => {
      cleared = true;
      return true;
    },
  }) as never);
  try {
    assert.equal(
      await appendScheduleEvent({
        source: 'ble',
        type: 'connected',
        occurredAt: 100,
        eventId: 'evt-1',
        payload: { vin: 'VIN1' },
      }),
      true,
    );
    assert.deepEqual(appended, entry);
    const page = await listScheduleEvents({ source: 'ble', limit: 10 });
    assert.equal(page.entries.length, 1);
    assert.equal((await readScheduleEvent('evt-1'))?.eventId, 'evt-1');
    assert.equal((await getScheduleEventCursor())?.eventId, 'evt-1');
    assert.equal(await setScheduleEventCursor({ occurredAt: 100, eventId: 'evt-1' }), true);
    assert.deepEqual(cursorSet, { occurredAt: 100, eventId: 'evt-1' });
    assert.equal(await clearScheduleEvents(), true);
    assert.equal(cleared, true);
  } finally {
    __setScheduleNativeForTest(null);
  }
});

test('存量 once windowSeconds 可读且不删库；含损坏条目的读路径不回写截断', async () => {
  const fake = setupStore();
  const once = makeLegacyTask({
    id: 'legacy-once',
    trigger: { kind: 'once', time: '07:30', windowSeconds: 120 },
    guards: undefined,
  });
  const broken = { id: 'broken', mode: 'rule' };
  fake.map.set(StorageKey.scheduleTasks, JSON.stringify([once, broken]));
  const rawBefore = fake.map.get(StorageKey.scheduleTasks);
  const tasks = await listScheduleTasks();
  assert.equal(tasks.length, 1);
  assert.equal(tasks[0]!.id, 'legacy-once');
  assert.equal(tasks[0]!.trigger.windowSeconds, 120);
  assert.equal(tasks[0]!.triggerExpr, undefined);
  assert.equal(fake.map.get(StorageKey.scheduleTasks), rawBefore, '损坏条目存在时不得回写截断磁盘');

  fake.map.set(StorageKey.scheduleTasks, JSON.stringify([once]));
  const single = await listScheduleTasks();
  assert.equal(single.length, 1);
  assert.equal(single[0]!.trigger.windowSeconds, 120);
  const persisted = JSON.parse(fake.map.get(StorageKey.scheduleTasks) ?? '[]') as Array<
    Record<string, unknown>
  >;
  assert.equal(persisted.length, 1);
  assert.equal(persisted[0]!.id, 'legacy-once');
  assert.equal(
    (persisted[0]!.trigger as Record<string, unknown>).windowSeconds,
    120,
  );
});

test('槽位 triggerId trim 与 null/default 双向兼容且与 Kotlin 同构', async () => {
  const fake = setupStore();
  assert.equal(
    await claimScheduleSlot({
      taskId: 'task-1',
      slot: '2027-01-02T07:30',
      vin: 'VIN123',
      triggerId: ' a ',
    }),
    true,
  );
  assert.equal(
    await claimScheduleSlot({
      taskId: 'task-1',
      slot: '2027-01-02T07:30',
      vin: 'VIN123',
      triggerId: 'a',
    }),
    false,
  );
  assert.equal(
    await isScheduleSlotClaimed({
      taskId: 'task-1',
      slot: '2027-01-02T07:30',
      vin: 'VIN123',
      triggerId: 'a',
    }),
    true,
  );
  assert.equal(
    await claimScheduleSlot({
      taskId: 'task-null',
      slot: '2027-01-02T07:30',
      vin: 'VIN123',
    }),
    true,
  );
  assert.equal(
    await isScheduleSlotClaimed({
      taskId: 'task-null',
      slot: '2027-01-02T07:30',
      vin: 'VIN123',
      triggerId: 'default',
    }),
    true,
  );
  assert.equal(
    await claimScheduleSlot({
      taskId: 'task-null',
      slot: '2027-01-02T07:30',
      vin: 'VIN123',
      triggerId: 'default',
    }),
    false,
  );
  assert.equal(
    await claimScheduleSlot({
      taskId: 'task-default',
      slot: '2027-01-02T07:30',
      vin: 'VIN123',
      triggerId: 'default',
    }),
    true,
  );
  assert.equal(
    await isScheduleSlotClaimed({
      taskId: 'task-default',
      slot: '2027-01-02T07:30',
      vin: 'VIN123',
    }),
    true,
  );
  const slots = JSON.parse(fake.map.get(StorageKey.scheduleSlots) ?? '{}') as Record<string, number>;
  assert.ok('["task-1","2027-01-02T07:30","VIN123","a"]' in slots);
  assert.ok('["task-null","2027-01-02T07:30","VIN123"]' in slots);
  assert.ok('["task-default","2027-01-02T07:30","VIN123","default"]' in slots);
});

let scheduleHooksInstalled = false;
function ensureScheduleHooks(): void {
  if (scheduleHooksInstalled) return;
  scheduleHooksInstalled = true;
  const fakeBleUrl = `data:text/javascript,${encodeURIComponent(`
const state = {
  listeners: new Set(),
  subscribeCalls: 0,
  emit(event) { for (const listener of [...state.listeners]) listener(event); },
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
const aiConfig = {
  getPrivacySettings: async () => globalThis.__xpengTestPrivacy ?? { allowLocation: false, allowWifi: false },
};
export const NativeModules = new Proxy({ XpengNet: dummy, XpengAiConfig: aiConfig }, {
  get: (target, prop) => prop in target ? target[prop] : dummy,
});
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
        (context.parentURL.endsWith('/schedule-task.ts') ||
          context.parentURL.endsWith('/schedule-plugins.ts'))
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
            // 保留原始解析错误。
          }
        }
        throw error;
      }
    },
  });
}

test('schedule-task getVehicleLocation 隐私门控真实行为', async () => {
  const status = {
    interval: { drive: { latitude: 31.2, longitude: 121.4, angle: 90 } },
  } as never;
  assert.equal(resolveScheduleVehicleLocation(status, false), null);
  assert.deepEqual(resolveScheduleVehicleLocation(status, true), {
    lat: 31.2,
    lon: 121.4,
    headingDeg: 90,
  });

  ensureScheduleHooks();
  const ai = await import('../apps/mobile/src/core/ai-config-store.ts');
  const mod = await import('../apps/mobile/src/core/schedule-task.ts');
  mod.setScheduleStatusProvider(() => status);
  await ai.aiConfigStore.setPrivacySettings({ allowLocation: false, allowWifi: false });
  try {
    assert.equal(await mod.scheduleContextTools.getVehicleLocation!(), null);
    await ai.aiConfigStore.setPrivacySettings({ allowLocation: true });
    assert.deepEqual(await mod.scheduleContextTools.getVehicleLocation!(), {
      lat: 31.2,
      lon: 121.4,
      headingDeg: 90,
    });
    mod.setScheduleStatusProvider(
      () => ({ interval: { drive: { latitude: 31.2, longitude: 121.4, coordValid: 0 } } }) as never,
    );
    assert.equal(await mod.scheduleContextTools.getVehicleLocation!(), null);
  } finally {
    mod.setScheduleStatusProvider(null);
    await ai.aiConfigStore.setPrivacySettings({ allowLocation: false });
  }
});

test('schedule-plugins 引用计数、晚注册与卸载生命周期行为', async () => {
  ensureScheduleHooks();
  const plugins = await import('../apps/mobile/src/core/schedule-plugins.ts');
  plugins.__resetSchedulePluginsForTest();
  const fakeBle = (globalThis as Record<string, unknown>).__xpengFakeBle as {
    listeners: Set<unknown>;
    subscribeCalls: number;
    emit(event: Record<string, unknown>): void;
  };
  fakeBle.listeners.clear();
  fakeBle.subscribeCalls = 0;
  const reported: Array<Record<string, unknown>> = [];
  __setScheduleNativeForTest(
    () =>
      ({
        reportBleEvent: async (input: Record<string, unknown>) => {
          reported.push(input);
          return true;
        },
      }) as never,
  );
  try {
    let installs = 0;
    let disposes = 0;
    plugins.registerSchedulePlugin({
      name: 'p1',
      install() {
        installs += 1;
        return () => {
          disposes += 1;
        };
      },
    });
    const uninstall1 = plugins.installSchedulePlugins();
    const uninstall2 = plugins.installSchedulePlugins();
    assert.equal(fakeBle.subscribeCalls, 1);
    assert.equal(installs, 1);
    fakeBle.emit({ event: 'connected', occurredAt: 123, vin: 'VIN1', deviceAddress: 'AA', source: 'link' });
    await Promise.resolve();
    assert.equal(reported.length, 1);
    assert.equal(reported[0]!.event, 'connected');

    uninstall2();
    assert.equal(fakeBle.listeners.size, 1, '释放重复句柄不得误伤主运行时订阅');
    assert.equal(disposes, 0);

    let lateInstalls = 0;
    let lateDisposes = 0;
    const unregisterLate = plugins.registerSchedulePlugin({
      name: 'late',
      install() {
        lateInstalls += 1;
        return () => {
          lateDisposes += 1;
        };
      },
    });
    assert.equal(lateInstalls, 1, '安装后晚注册插件应立即激活');
    unregisterLate();
    assert.equal(lateDisposes, 1);

    uninstall1();
    assert.equal(fakeBle.listeners.size, 0);
    assert.equal(disposes, 1);
  } finally {
    __setScheduleNativeForTest(null);
    plugins.__resetSchedulePluginsForTest();
  }
});

test('T1 静态接线：BLE hook / plugins / 车位置注入 / Manifest / Kotlin 文件', () => {
  const ble = read('apps/mobile/src/core/ble.ts');
  assert.match(ble, /export function subscribeBleAutomationEvent/);
  assert.match(ble, /SCHEDULE_BLE_EVENT_TYPES/);
  const plugins = read('apps/mobile/src/core/schedule-plugins.ts');
  assert.match(plugins, /subscribeBleAutomationEvent/);
  assert.match(plugins, /reportBleEvent/);
  const task = read('apps/mobile/src/core/schedule-task.ts');
  assert.match(task, /getVehicleLocation/);
  assert.match(task, /allowLocation/);
  assert.match(task, /installSchedulePlugins\(/);
  const manifest = read('apps/mobile/android/app/src/main/AndroidManifest.xml');
  assert.match(manifest, /android\.intent\.action\.MY_PACKAGE_REPLACED/);
  assert.match(
    manifest,
    /android:name="\.schedule\.PollingAlarmReceiver"[\s\S]*?android:exported="false"/,
  );
  const kotlinDir = 'apps/mobile/android/app/src/main/java/com/logiconsole/xpcarinfo/schedule';
  for (const file of [
    'AutomationEventHistoryStore.kt',
    'AutomationTriggerDispatcher.kt',
    'AutomationBootCoordinator.kt',
    'BleAutomationHandler.kt',
    'PollingAlarmReceiver.kt',
    'PollingAutomationHandler.kt',
    'PhoneAutomationHandler.kt',
    'XpengPhoneEventModule.kt',
  ]) {
    assert.ok(existsSync(join(ROOT, kotlinDir, file)), `缺少 ${file}`);
  }
  const store = read(`${kotlinDir}/ScheduleStore.kt`);
  assert.match(store, /KEY_ALARMS_V2 = "alarms\.v2"/);
  assert.match(store, /KEY_ALARMS_V1 = "alarms\.v1"/);
  const eventStore = read(`${kotlinDir}/AutomationEventHistoryStore.kt`);
  assert.match(eventStore, /eventHistory\.v1/);
  assert.match(eventStore, /fun commit\(/);
  const pkg = read(
    'apps/mobile/android/app/src/main/java/com/logiconsole/xpcarinfo/bridge/XpengNetPackage.kt',
  );
  assert.match(pkg, /XpengPhoneEventModule\(ctx\)/);
});
