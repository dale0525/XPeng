import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  SCHEDULE_EVENT_HISTORY_SCHEMA,
  type RuleScheduleTask,
} from '../packages/protocol/src/schedule-contracts.ts';
import {
  guardsToConditionExpr,
  normalizeScheduleTask,
} from '../apps/mobile/src/core/schedule-normalize.ts';
import {
  ScheduleStoreError,
  __resetScheduleStoreForTest,
  __setScheduleStoreDepsForTest,
  appendScheduleLog,
  claimScheduleSlot,
  getScheduleTask,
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
        children: [
          { type: 'time', triggerId: 'dup', kind: 'daily', time: '07:30' },
          { type: 'time', triggerId: 'dup', kind: 'daily', time: '08:30' },
        ],
      },
    }),
  );
  assert.equal(duplicate, null);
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
      status: 'ok',
      steps: [],
      durationMs: 1,
      redactedSummary: 'ok',
      createdAt: BASE_TIME,
    });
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
