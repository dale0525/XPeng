/**
 * 定时任务公共契约、脱敏存储基座与解耦注册表单测（Issue #62）。
 *
 * 纯 TS：注入 fake storage / clock / createRedactor，覆盖常量、短等待约束、策略回落、
 * 外部触发 token、绑桩 MAC、任务 CRUD、槽位幂等、单写者串行队列、200 条/7 天脱敏日志环、
 * epoch 递增与 grant 撤销、以及 schedule-task-registry 注册/调用/未注册行为。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  DEFAULT_SCHEDULE_POLICY,
  SCHEDULE_ACTIVE_TRIGGER_KINDS,
  SCHEDULE_ALARM_KEY_V2_PREFIX,
  SCHEDULE_ALLOWED_WAIT_SECONDS,
  SCHEDULE_BLE_EVENT_TYPES,
  SCHEDULE_BUDGET_MS,
  SCHEDULE_DEFAULT_COOLDOWN_MS,
  SCHEDULE_EVENT_HISTORY_SCHEMA,
  SCHEDULE_HEADLESS_TIMEOUT_MS,
  SCHEDULE_LOG_RETENTION_DAYS,
  SCHEDULE_MAX_LOGS,
  SCHEDULE_MAX_TOOL_STEPS,
  SCHEDULE_MAX_TOTAL_WAIT_MS,
  SCHEDULE_PENDING_CONFIRM_TTL_MS,
  SCHEDULE_POLL_DEFAULT_INTERVAL_MINUTES,
  SCHEDULE_POLL_INTERVAL_MINUTES,
  SCHEDULE_TRIGGER_SOURCES,
  encodeScheduleAlarmKeyV2,
  encodeScheduleSlotKeyV1,
  encodeScheduleSlotKeyV2,
  isLegacyScheduleTriggerKind,
  isScheduleAlarmKeyV2,
  normalizePileMac,
  normalizeSchedulePolicy,
  parseLegacyScheduleSlotKey,
  parseScheduleAlarmKeyV2,
  parseScheduleSlotKey,
  parseScheduleSlotKeyV2,
  sanitizeSchedulePendingArgs,
  validateNewScheduleTriggerKind,
  validateScheduleActionWaits,
  validateScheduleWaitSeconds,
} from '../packages/protocol/src/schedule-contracts.ts';
import type {
  AgentScheduleTask,
  RuleScheduleTask,
  ScheduleHeadlessPayload,
  ScheduleRunLog,
} from '../packages/protocol/src/schedule-contracts.ts';
import {
  ControlGateError,
  assertControlAllowed,
  issueScheduleGrant,
  resetControlGate,
} from '../packages/protocol/src/ai-control-gate.ts';
import { createRedactor } from '../packages/protocol/src/diagnostic-log.ts';
import {
  ScheduleStoreError,
  __resetScheduleStoreForTest,
  __setScheduleStoreDepsForTest,
  appendScheduleLog,
  bumpScheduleEpoch,
  claimScheduleSlot,
  clearScheduleLogs,
  deleteScheduleTask,
  getBoundPileMac,
  getExternalTriggerConfig,
  getScheduleEpoch,
  getSchedulePolicy,
  getScheduleTask,
  isScheduleSlotClaimed,
  listScheduleLogs,
  listScheduleTasks,
  rotateExternalTriggerToken,
  saveScheduleTask,
  setBoundPileMac,
  setExternalTriggerConfig,
  setSchedulePolicy,
  updateScheduleLog,
  verifyExternalTriggerToken,
} from '../apps/mobile/src/core/schedule-store.ts';
import {
  ScheduleTaskRegistryError,
  __resetScheduleTaskRegistryForTest,
  getScheduleTaskRunner,
  hasScheduleTaskRunner,
  registerScheduleTaskRunner,
  runScheduleTask,
  unregisterScheduleTaskRunner,
} from '../apps/mobile/src/core/schedule-task-registry.ts';
import { StorageKey } from '../apps/mobile/src/core/storage-keys.ts';
import {
  __setScheduleNativeForTest,
  appendEventHistory,
  cancelPoll,
  checkPhonePermission,
  clearEventHistory,
  getEventHistoryCursor,
  getPairedBluetoothDevices,
  getPairedBluetoothDevicesWithStatus,
  getPhonePermissionStatus,
  getPollStatus,
  listEventHistory,
  readEventHistory,
  reportBleEvent,
  schedulePoll,
  setEventHistoryCursor,
  startPhoneEventListener,
  stopPhoneEventListener,
  syncAlarms,
  upsertAlarm,
} from '../apps/mobile/src/core/native-schedule.ts';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const UID = 'uid-1001';
const VIN = 'LDC61A2A1NG123456';
const BASE_TIME = 1_700_000_000_000;

function createFakeStorage() {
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
  const fake = createFakeStorage();
  let now = BASE_TIME;
  __setScheduleStoreDepsForTest({
    storageGet: fake.storageGet,
    storageSet: fake.storageSet,
    storageRemove: fake.storageRemove,
    now: () => now,
    createRedactor: () => createRedactor('schedule-test-salt'),
  });
  return {
    fake,
    getNow: () => now,
    advance: (ms: number) => {
      now += ms;
    },
    setNow: (value: number) => {
      now = value;
    },
  };
}

function makeRuleTask(overrides: Partial<RuleScheduleTask> = {}): RuleScheduleTask {
  return {
    id: 'task-1',
    uid: UID,
    vin: VIN,
    title: '通勤预热',
    mode: 'rule',
    enabled: true,
    trigger: { kind: 'daily', time: '07:30' },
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

function makeAgentTask(overrides: Partial<AgentScheduleTask> = {}): AgentScheduleTask {
  return {
    id: 'agent-1',
    uid: UID,
    vin: VIN,
    title: 'AI 预热',
    mode: 'agent',
    enabled: true,
    trigger: { kind: 'workdays', time: '07:30' },
    notifyMode: 'failure_only',
    maxDailyRuns: 2,
    cooldownMs: 300_000,
    externalTriggerEnabled: false,
    createdAt: BASE_TIME,
    updatedAt: BASE_TIME,
    prompt: '检查车况并开启空调',
    ...overrides,
  };
}

function makeLog(overrides: Partial<ScheduleRunLog> = {}): ScheduleRunLog {
  return {
    id: 'log-1',
    taskId: 'task-1',
    taskTitle: '通勤预热',
    mode: 'rule',
    triggerSource: 'alarm',
    slot: '2027-01-02T07:30',
    status: 'success',
    steps: [{ commandId: 'hvac.on', status: 'success' }],
    durationMs: 1234,
    redactedSummary: '已开启空调',
    createdAt: BASE_TIME,
    ...overrides,
  };
}

test('契约常量与策略/MAC/短等待纯函数', () => {
  assert.equal(DEFAULT_SCHEDULE_POLICY, 'deny');
  assert.equal(SCHEDULE_MAX_TOOL_STEPS, 3);
  assert.equal(SCHEDULE_BUDGET_MS, 75_000);
  assert.equal(SCHEDULE_HEADLESS_TIMEOUT_MS, 90_000);
  assert.equal(SCHEDULE_MAX_LOGS, 200);
  assert.equal(SCHEDULE_LOG_RETENTION_DAYS, 7);
  assert.equal(SCHEDULE_DEFAULT_COOLDOWN_MS, 300_000);
  assert.deepEqual([...SCHEDULE_ALLOWED_WAIT_SECONDS], [5, 10, 15, 30]);
  assert.equal(SCHEDULE_MAX_TOTAL_WAIT_MS, 30_000);

  // 策略：非法/缺失 fail-closed 回落 deny
  assert.equal(normalizeSchedulePolicy('deny'), 'deny');
  assert.equal(normalizeSchedulePolicy('rules_only'), 'rules_only');
  assert.equal(normalizeSchedulePolicy('all'), 'all');
  for (const bad of ['bogus', '', 'ALL', null, undefined, 1, {}]) {
    assert.equal(normalizeSchedulePolicy(bad), 'deny');
  }

  // MAC 规范化
  assert.equal(normalizePileMac('aa:bb:cc:dd:ee:ff'), 'AA:BB:CC:DD:EE:FF');
  assert.equal(normalizePileMac('AA-BB-CC-DD-EE-FF'), 'AA:BB:CC:DD:EE:FF');
  assert.equal(normalizePileMac(' aabbccddeeff '), 'AA:BB:CC:DD:EE:FF');
  for (const bad of ['', '   ', null, undefined, 'AA:BB', 'ZZ:BB:CC:DD:EE:FF', 'AA:BB:CC:DD:EE:FF:00']) {
    assert.equal(normalizePileMac(bad), null);
  }
});

test('短等待：仅允许 5/10/15/30 秒且单规则累计 ≤ 30s', () => {
  for (const sec of [5, 10, 15, 30]) {
    assert.deepEqual(validateScheduleWaitSeconds(sec), { ok: true });
  }
  assert.deepEqual(validateScheduleWaitSeconds(undefined), { ok: true });
  assert.deepEqual(validateScheduleWaitSeconds(null), { ok: true });
  for (const bad of [0, 1, 4, 7, 20, 31, 60, -5, 10.5, '10', NaN, Infinity]) {
    const result = validateScheduleWaitSeconds(bad);
    assert.equal(result.ok, false, `应拒绝 ${String(bad)}`);
    assert.match(result.reason ?? '', /5\/10\/15\/30/);
  }

  assert.deepEqual(
    validateScheduleActionWaits([
      { commandId: 'a', waitSeconds: 5 },
      { commandId: 'b', waitSeconds: 10 },
      { commandId: 'c', waitSeconds: 15 },
    ]),
    { ok: true, totalWaitMs: 30_000 },
  );
  assert.deepEqual(validateScheduleActionWaits([{ commandId: 'a' }, { commandId: 'b' }]), {
    ok: true,
    totalWaitMs: 0,
  });
  const over = validateScheduleActionWaits([
    { commandId: 'a', waitSeconds: 15 },
    { commandId: 'b', waitSeconds: 15 },
    { commandId: 'c', waitSeconds: 5 },
  ]);
  assert.equal(over.ok, false);
  assert.equal(over.totalWaitMs, 35_000);
  assert.match(over.reason ?? '', /累计等待 35s 超过 30s 上限/);
  const badStep = validateScheduleActionWaits([{ commandId: 'a', waitSeconds: 7 }]);
  assert.equal(badStep.ok, false);
  assert.match(badStep.reason ?? '', /5\/10\/15\/30/);
  const nonArray = validateScheduleActionWaits(null as unknown as []);
  assert.equal(nonArray.ok, false);

  // P2-3：拒绝非对象元素与缺少有效 commandId 的动作项
  const nullElem = validateScheduleActionWaits([null] as unknown as []);
  assert.equal(nullElem.ok, false);
  const missingCommand = validateScheduleActionWaits([{ waitSeconds: 5 }] as unknown as []);
  assert.equal(missingCommand.ok, false);
  assert.match(missingCommand.reason ?? '', /commandId/);
  assert.equal(normalizePileMac(':::aa--bb::ccddeeff---'), null);
});

test('StorageKey 与协议导出接缝齐备', () => {
  assert.equal(StorageKey.pileMac, 'pile.mac');
  assert.equal(StorageKey.schedulePolicy, 'schedule.policy');
  assert.equal(StorageKey.scheduleTasks, 'schedule.tasks');
  assert.equal(StorageKey.scheduleLogs, 'schedule.logs');
  assert.equal(StorageKey.scheduleSlots, 'schedule.slots');
  assert.equal(StorageKey.scheduleExternalTrigger, 'schedule.externalTrigger');
  assert.equal(StorageKey.scheduleEpoch, 'schedule.epoch');
  assert.equal(StorageKey.scheduleRevocations, 'schedule.revocations');
  assert.equal((StorageKey as Record<string, unknown>).scheduleGrants, undefined);
  const indexSrc = readFileSync(join(ROOT, 'packages/protocol/src/index.ts'), 'utf8');
  assert.match(indexSrc, /export \* from '\.\/schedule-contracts\.ts'/);
});

test('解耦接缝：registry 仅依赖契约、store 不 import ble、契约零 import', () => {
  const registrySrc = readFileSync(
    join(ROOT, 'apps/mobile/src/core/schedule-task-registry.ts'),
    'utf8',
  );
  const registryImports = [...registrySrc.matchAll(/from\s+['"]([^'"]+)['"]/g)].map((m) => m[1]);
  assert.deepEqual(registryImports, ['@xpeng/protocol/src/schedule-contracts.ts']);

  const storeSrc = readFileSync(join(ROOT, 'apps/mobile/src/core/schedule-store.ts'), 'utf8');
  const storeImports = [...storeSrc.matchAll(/from\s+['"]([^'"]+)['"]/g)].map((m) => m[1]);
  assert.ok(!storeImports.includes('./ble'), 'store 不应 import ble');
  assert.ok(!storeImports.includes('./ble.ts'), 'store 不应 import ble');
  assert.ok(
    !storeImports.some((spec) => spec.includes('schedule-runtime') || spec.includes('native-schedule')),
    'store 不应依赖 Sub-2/Sub-3 实现',
  );

  const contractsSrc = readFileSync(
    join(ROOT, 'packages/protocol/src/schedule-contracts.ts'),
    'utf8',
  );
  const contractsImports = [...contractsSrc.matchAll(/from\s+['"]([^'"]+)['"]/g)].map(
    (m) => m[1],
  );
  assert.deepEqual(contractsImports, ['./schedule-expr.ts']);
  assert.ok(
    !/^\s*import\s+(?!type\b)/m.test(contractsSrc),
    'schedule-contracts 只允许 import type，保持运行时零依赖',
  );
});

test('schedule-task-registry：未注册 fail-closed、注册/调用/覆盖/反注册', async () => {
  __resetScheduleTaskRegistryForTest();
  const payload: ScheduleHeadlessPayload = {
    taskId: 'task-1',
    slot: '2027-01-02T07:30',
    triggerSource: 'alarm',
    vin: VIN,
    uid: UID,
  };
  assert.equal(hasScheduleTaskRunner(), false);
  assert.equal(getScheduleTaskRunner(), null);
  await assert.rejects(
    () => runScheduleTask(payload),
    (error: unknown) =>
      error instanceof ScheduleTaskRegistryError && error.code === 'E_NO_RUNNER',
  );
  assert.throws(
    () => registerScheduleTaskRunner(null as unknown as () => void),
    (error: unknown) =>
      error instanceof ScheduleTaskRegistryError && error.code === 'E_INVALID_RUNNER',
  );

  const seen: ScheduleHeadlessPayload[] = [];
  const runner = async (input: ScheduleHeadlessPayload) => {
    seen.push(input);
    return { ok: true, status: 'success' as const };
  };
  const unregister = registerScheduleTaskRunner(runner);
  assert.equal(hasScheduleTaskRunner(), true);
  assert.equal(getScheduleTaskRunner(), runner);
  assert.deepEqual(await runScheduleTask(payload), { ok: true, status: 'success' });
  assert.deepEqual(seen, [payload]);

  // 覆盖注册后，旧的反注册函数不得误删后来者
  const runner2 = () => ({ ok: false, status: 'skipped' as const, message: '跳过' });
  registerScheduleTaskRunner(runner2);
  assert.equal(getScheduleTaskRunner(), runner2);
  unregister();
  assert.equal(getScheduleTaskRunner(), runner2);
  assert.equal(unregisterScheduleTaskRunner(runner), false);
  assert.deepEqual(await runScheduleTask(payload), {
    ok: false,
    status: 'skipped',
    message: '跳过',
  });
  assert.equal(unregisterScheduleTaskRunner(runner2), true);
  assert.equal(hasScheduleTaskRunner(), false);
  assert.equal(unregisterScheduleTaskRunner(), false);

  __resetScheduleTaskRegistryForTest();
  assert.equal(hasScheduleTaskRunner(), false);
});

test('策略读写：默认 deny，非法值 fail-closed 回落 deny', async () => {
  const { fake } = setupStore();
  assert.equal(await getSchedulePolicy(), 'deny');
  assert.equal(await setSchedulePolicy('all'), 'all');
  assert.equal(await getSchedulePolicy(), 'all');
  assert.equal(fake.map.get(StorageKey.schedulePolicy), 'all');
  assert.equal(await setSchedulePolicy('rules_only'), 'rules_only');
  assert.equal(await getSchedulePolicy(), 'rules_only');
  assert.equal(await setSchedulePolicy('bogus'), 'deny');
  assert.equal(await getSchedulePolicy(), 'deny');
  assert.equal(fake.map.get(StorageKey.schedulePolicy), 'deny');
  fake.map.set(StorageKey.schedulePolicy, 'not-a-policy');
  assert.equal(await getSchedulePolicy(), 'deny');
  fake.map.delete(StorageKey.schedulePolicy);
  assert.equal(await getSchedulePolicy(), 'deny');
});

test('外部触发：token 自动生成、校验、轮换与关闭', async () => {
  const { fake } = setupStore();
  assert.deepEqual(await getExternalTriggerConfig(), { enabled: false, token: '' });
  assert.equal(await verifyExternalTriggerToken(''), false);
  assert.equal(await verifyExternalTriggerToken(null), false);

  const enabled = await setExternalTriggerConfig({ enabled: true });
  assert.equal(enabled.enabled, true);
  assert.equal(enabled.token.length, 32);
  assert.equal(await verifyExternalTriggerToken(enabled.token), true);
  assert.equal(await verifyExternalTriggerToken(` ${enabled.token} `), true);
  assert.equal(await verifyExternalTriggerToken('wrong-token'), false);
  assert.equal(await verifyExternalTriggerToken(''), false);

  const rotated = await rotateExternalTriggerToken();
  assert.notEqual(rotated.token, enabled.token);
  assert.equal(rotated.enabled, true);
  assert.equal(await verifyExternalTriggerToken(enabled.token), false);
  assert.equal(await verifyExternalTriggerToken(rotated.token), true);

  const disabled = await setExternalTriggerConfig({ enabled: false });
  assert.equal(disabled.enabled, false);
  assert.equal(await verifyExternalTriggerToken(rotated.token), false);

  // 损坏存储回落关闭态
  fake.map.set(StorageKey.scheduleExternalTrigger, '{bad json');
  assert.deepEqual(await getExternalTriggerConfig(), { enabled: false, token: '' });

  // 开启但显式清空 token 时自动补发
  const regenerated = await setExternalTriggerConfig({ enabled: true, token: null });
  assert.equal(regenerated.enabled, true);
  assert.equal(regenerated.token.length, 32);
});

test('私桩绑定 MAC：规范化存取、解绑与非法拒绝', async () => {
  const { fake } = setupStore();
  assert.equal(await getBoundPileMac(), null);
  assert.equal(await setBoundPileMac('aa-bb-cc-dd-ee-ff'), 'AA:BB:CC:DD:EE:FF');
  assert.equal(await getBoundPileMac(), 'AA:BB:CC:DD:EE:FF');
  assert.equal(fake.map.get(StorageKey.pileMac), 'AA:BB:CC:DD:EE:FF');
  assert.equal(await setBoundPileMac('112233445566'), '11:22:33:44:55:66');
  assert.equal(await getBoundPileMac(), '11:22:33:44:55:66');

  await assert.rejects(
    () => setBoundPileMac('not-a-mac'),
    (error: unknown) => error instanceof ScheduleStoreError && error.code === 'E_INVALID_MAC',
  );
  assert.equal(await getBoundPileMac(), '11:22:33:44:55:66');

  assert.equal(await setBoundPileMac(null), null);
  assert.equal(await getBoundPileMac(), null);
  assert.equal(fake.map.has(StorageKey.pileMac), false);
  fake.map.set(StorageKey.pileMac, 'garbage');
  assert.equal(await getBoundPileMac(), null);
});

test('规则 CRUD：保存校验短等待、更新不重复、删除撤销在途授权', async () => {
  setupStore();
  const saved = await saveScheduleTask(makeRuleTask());
  assert.equal(saved.id, 'task-1');
  assert.equal(saved.createdAt, BASE_TIME);
  assert.equal(saved.updatedAt, BASE_TIME);
  assert.deepEqual(await getScheduleTask('task-1'), saved);

  // 缺时间戳自动补齐
  const noTimes = makeRuleTask({ id: 'task-notime' }) as unknown as Record<string, unknown>;
  delete noTimes.createdAt;
  delete noTimes.updatedAt;
  const filled = await saveScheduleTask(noTimes as unknown as RuleScheduleTask);
  assert.equal(filled.createdAt, BASE_TIME);
  assert.equal(filled.updatedAt, BASE_TIME);

  // 更新同 id 不重复
  await saveScheduleTask({ ...saved, title: '更新标题' });
  assert.equal((await listScheduleTasks()).length, 2);
  assert.equal((await getScheduleTask('task-1'))?.title, '更新标题');

  // 非法短等待与累计超限
  await assert.rejects(
    () =>
      saveScheduleTask(
        makeRuleTask({ id: 'bad-wait', actions: [{ commandId: 'hvac.on', waitSeconds: 7 }] }),
      ),
    (error: unknown) => error instanceof ScheduleStoreError && error.code === 'E_INVALID_WAIT',
  );
  await assert.rejects(
    () =>
      saveScheduleTask(
        makeRuleTask({
          id: 'bad-total',
          actions: [
            { commandId: 'a', waitSeconds: 15 },
            { commandId: 'b', waitSeconds: 15 },
            { commandId: 'c', waitSeconds: 5 },
          ],
        }),
      ),
    (error: unknown) =>
      error instanceof ScheduleStoreError &&
      error.code === 'E_INVALID_WAIT' &&
      /累计等待/.test(error.message),
  );
  await assert.rejects(
    () => saveScheduleTask(makeRuleTask({ id: '' })),
    (error: unknown) => error instanceof ScheduleStoreError && error.code === 'E_INVALID_TASK',
  );
  await assert.rejects(
    () =>
      saveScheduleTask({
        ...makeRuleTask({ id: 'bad-mode' }),
        mode: 'bogus',
      } as unknown as RuleScheduleTask),
    (error: unknown) =>
      error instanceof ScheduleStoreError &&
      error.code === 'E_INVALID_TASK' &&
      /模式非法/.test(error.message),
  );
  await assert.rejects(
    () =>
      saveScheduleTask(
        makeRuleTask({ id: 'bad-command', actions: [{ commandId: '   ' }] }),
      ),
    (error: unknown) => error instanceof ScheduleStoreError && error.code === 'E_INVALID_TASK',
  );

  // AI 任务
  const agentTask = makeAgentTask();
  const savedAgent = await saveScheduleTask(agentTask);
  assert.equal(savedAgent.mode, 'agent');
  await assert.rejects(
    () => saveScheduleTask({ ...agentTask, id: 'agent-empty', prompt: '   ' }),
    (error: unknown) => error instanceof ScheduleStoreError && error.code === 'E_INVALID_TASK',
  );

  // 删除任务撤销该 taskId 的在途 grant
  const grant = issueScheduleGrant({
    uid: UID,
    vin: VIN,
    epoch: 0,
    commandId: 'door.unlock',
    args: {},
    mode: 'rule',
    taskId: 'task-1',
    now: BASE_TIME,
  });
  const auth = {
    origin: 'schedule' as const,
    mode: 'rule' as const,
    policy: 'all' as const,
    uid: UID,
    vin: VIN,
    epoch: 0,
    grant,
  };
  assert.equal(await deleteScheduleTask('task-1'), true);
  assert.equal(await getScheduleTask('task-1'), null);
  assert.equal(await deleteScheduleTask('task-1'), false);
  assert.throws(
    () => assertControlAllowed(auth, 'door.unlock', VIN, BASE_TIME + 1000, { uid: UID, args: {} }),
    (error: unknown) =>
      error instanceof ControlGateError && error.code === 'confirmation_required',
  );
});

test('槽位幂等：同 taskId+slot+vin 重复认领被拒、并发仅一个成功、7 天后释放', async () => {
  const { advance } = setupStore();
  const input = { taskId: 'task-1', slot: '2027-01-02T07:30', vin: VIN };
  assert.equal(await isScheduleSlotClaimed(input), false);
  assert.equal(await claimScheduleSlot(input), true);
  assert.equal(await claimScheduleSlot(input), false);
  assert.equal(await isScheduleSlotClaimed(input), true);
  assert.equal(await claimScheduleSlot({ ...input, slot: '2027-01-02T08:00' }), true);
  assert.equal(await claimScheduleSlot({ ...input, vin: 'LDC61A2A1NG999999' }), true);
  assert.equal(await claimScheduleSlot({ ...input, taskId: 'task-2' }), true);

  const concurrent = { taskId: 'task-3', slot: '2027-01-02T09:00', vin: VIN };
  const results = await Promise.all([
    claimScheduleSlot(concurrent),
    claimScheduleSlot(concurrent),
    claimScheduleSlot(concurrent),
  ]);
  assert.equal(results.filter(Boolean).length, 1);

  // P2-2：`|` 拼接碰撞不再互相影响
  assert.equal(await claimScheduleSlot({ taskId: 'a|b', slot: 'c', vin: VIN }), true);
  assert.equal(await claimScheduleSlot({ taskId: 'a', slot: 'b|c', vin: VIN }), true);

  // 超过 7 天后旧槽位释放，可重新认领（读路径同步视为释放）
  advance(8 * 24 * 3600_000);
  assert.equal(await isScheduleSlotClaimed(input), false);
  assert.equal(await claimScheduleSlot(input), true);
});

test('脱敏日志：白名单字段落盘、额外字段丢弃、明文敏感信息不落盘', async () => {
  const { fake, getNow } = setupStore();
  const rawInput = {
    ...makeLog({
      taskTitle: '解锁 LDC61A2A1NG123456 粤B12345 13800138000',
      redactedSummary:
        'VIN LDC61A2A1NG123456 车牌 粤B12345 手机 13800138000 坐标 lat 22.5431 lon 114.0579 ssid MyHomeWiFi apiKey sk-live-abcdef1234567890 bleKey myblekeysecret bluetoothKey=XPBKTHABCDEF1234567890== hex 0123456789abcdef0123456789abcdef JSON {"bleKey":"JSON_BLE_SECRET_999"} bleKey="space secret token" ssid "My Home WiFi" apiKey plain-api-key-12345 loc 22.54312, 114.05791',
      steps: [
        {
          commandId: 'door.unlock',
          status: 'success',
          detail:
            'phone 13800138000 bleKey myblekeysecret bluetoothKey=0123456789abcdef0123456789abcdef01234567',
        },
      ],
      skippedReason: '车主手机 13800138000 不在附近',
      errorCode: 'E_TEST',
      pendingAction: 'door.unlock 13800138000',
      createdAt: getNow(),
    }),
    extraSecret: 'SHOULD_NOT_PERSIST',
    rawVin: VIN,
  };
  const entry = await appendScheduleLog(rawInput as unknown as ScheduleRunLog);
  const expectedKeys = [
    'createdAt',
    'durationMs',
    'errorCode',
    'id',
    'mode',
    'pendingAction',
    'redactedSummary',
    'skippedReason',
    'slot',
    'status',
    'steps',
    'taskId',
    'taskTitle',
    'triggerSource',
  ];
  assert.deepEqual(Object.keys(entry).sort(), expectedKeys);

  const storedRaw = fake.map.get(StorageKey.scheduleLogs) ?? '';
  const stored = JSON.parse(storedRaw);
  assert.equal(stored.length, 1);
  assert.deepEqual(Object.keys(stored[0]).sort(), expectedKeys);
  for (const secret of [
    'LDC61A2A1NG123456',
    '粤B12345',
    '13800138000',
    '22.5431',
    '114.0579',
    'MyHomeWiFi',
    'sk-live-abcdef1234567890',
    'myblekeysecret',
    'XPBKTHABCDEF1234567890',
    '0123456789abcdef0123456789abcdef',
    'JSON_BLE_SECRET_999',
    'space secret token',
    'My Home WiFi',
    'plain-api-key-12345',
    '22.54312',
    '114.05791',
    'SHOULD_NOT_PERSIST',
  ]) {
    assert.ok(!storedRaw.includes(secret), `日志不应包含明文 ${secret}`);
  }
  assert.ok(storedRaw.includes('blekey:***'));
  assert.ok(storedRaw.includes('ssid:***'));
  assert.ok(storedRaw.includes('coord:***'));

  // 最小字段：未提供可选字段时不落盘
  const minimal = await appendScheduleLog({
    id: 'log-min',
    taskId: 't',
    taskTitle: '标题',
    mode: 'rule',
    triggerSource: 'manual',
    slot: 's',
    status: 'skipped',
    steps: [],
    durationMs: 0,
    redactedSummary: '',
    createdAt: getNow(),
  });
  assert.deepEqual(Object.keys(minimal).sort(), [
    'createdAt',
    'durationMs',
    'id',
    'mode',
    'redactedSummary',
    'slot',
    'status',
    'steps',
    'taskId',
    'taskTitle',
    'triggerSource',
  ]);
});

test('日志环：200 条上限与 7 天保留裁剪', async () => {
  const { advance, getNow } = setupStore();
  for (let i = 0; i < 205; i += 1) {
    await appendScheduleLog(makeLog({ id: `log-${i}`, createdAt: BASE_TIME }));
  }
  let logs = await listScheduleLogs();
  assert.equal(logs.length, SCHEDULE_MAX_LOGS);
  assert.equal(logs[0]?.id, 'log-5');
  assert.equal(logs[logs.length - 1]?.id, 'log-204');

  advance(SCHEDULE_LOG_RETENTION_DAYS * 24 * 3600_000 + 1000);
  await appendScheduleLog(makeLog({ id: 'log-new', createdAt: getNow() }));
  logs = await listScheduleLogs();
  assert.equal(logs.length, 1);
  assert.equal(logs[0]?.id, 'log-new');

  await clearScheduleLogs();
  assert.deepEqual(await listScheduleLogs(), []);
});

test('单写者串行队列：并发保存与追加日志不丢更新', async () => {
  setupStore();
  await Promise.all(
    Array.from({ length: 12 }, (_, i) =>
      saveScheduleTask(makeRuleTask({ id: `task-${i}`, title: `任务 ${i}` })),
    ),
  );
  const tasks = await listScheduleTasks();
  assert.equal(tasks.length, 12);
  assert.deepEqual(
    tasks.map((task) => task.id).sort(),
    Array.from({ length: 12 }, (_, i) => `task-${i}`).sort(),
  );

  await Promise.all(
    Array.from({ length: 8 }, (_, i) =>
      appendScheduleLog(makeLog({ id: `log-${i}`, createdAt: BASE_TIME })),
    ),
  );
  assert.equal((await listScheduleLogs()).length, 8);

  await Promise.all([
    saveScheduleTask(makeRuleTask({ id: 'task-mix' })),
    appendScheduleLog(makeLog({ id: 'log-mix', createdAt: BASE_TIME })),
    claimScheduleSlot({ taskId: 'task-mix', slot: 'slot-mix', vin: VIN }),
  ]);
  assert.equal((await listScheduleTasks()).length, 13);
  assert.equal((await listScheduleLogs()).length, 9);
  assert.equal(
    await isScheduleSlotClaimed({ taskId: 'task-mix', slot: 'slot-mix', vin: VIN }),
    true,
  );
});

test('epoch：切车/登出递增并撤销在途 grant，旧 epoch 立即失效', async () => {
  const { fake } = setupStore();
  assert.equal(await getScheduleEpoch(), 0);
  fake.map.set(StorageKey.scheduleEpoch, 'bogus');
  assert.equal(await getScheduleEpoch(), 0);
  fake.map.delete(StorageKey.scheduleEpoch);

  const grant1 = issueScheduleGrant({
    uid: UID,
    vin: VIN,
    epoch: 0,
    commandId: 'door.unlock',
    args: { a: 1 },
    mode: 'rule',
    now: BASE_TIME,
  });
  const auth1 = {
    origin: 'schedule' as const,
    mode: 'rule' as const,
    policy: 'all' as const,
    uid: UID,
    vin: VIN,
    epoch: 0,
    grant: grant1,
  };
  assert.doesNotThrow(() =>
    assertControlAllowed(auth1, 'door.unlock', VIN, BASE_TIME + 100, {
      uid: UID,
      args: { a: 1 },
    }),
  );

  const grant2 = issueScheduleGrant({
    uid: UID,
    vin: VIN,
    epoch: 0,
    commandId: 'remote.start',
    args: {},
    mode: 'rule',
    now: BASE_TIME,
  });
  const auth2 = {
    origin: 'schedule' as const,
    mode: 'rule' as const,
    policy: 'all' as const,
    uid: UID,
    vin: VIN,
    epoch: 0,
    grant: grant2,
  };

  assert.equal(await bumpScheduleEpoch('vehicle_switch'), 1);
  assert.equal(await getScheduleEpoch(), 1);
  assert.equal(fake.map.get(StorageKey.scheduleEpoch), '1');
  assert.throws(
    () =>
      assertControlAllowed(auth2, 'remote.start', VIN, BASE_TIME + 100, {
        uid: UID,
        args: {},
      }),
    (error: unknown) =>
      error instanceof ControlGateError && error.code === 'confirmation_required',
  );
  const revocations = JSON.parse(fake.map.get(StorageKey.scheduleRevocations) ?? '[]');
  assert.equal(revocations.length, 1);
  assert.equal(revocations[0].epoch, 1);
  assert.equal(revocations[0].reason, 'vehicle_switch');
  assert.equal(revocations[0].at, BASE_TIME);

  assert.equal(await bumpScheduleEpoch('logout'), 2);
  const revocations2 = JSON.parse(fake.map.get(StorageKey.scheduleRevocations) ?? '[]');
  assert.deepEqual(
    revocations2.map((item: { reason: string }) => item.reason),
    ['vehicle_switch', 'logout'],
  );

  // 旧 epoch 凭证即使未被撤销也因 epoch 不符失效
  const grant3 = issueScheduleGrant({
    uid: UID,
    vin: VIN,
    epoch: 2,
    commandId: 'door.unlock',
    args: {},
    mode: 'rule',
    now: BASE_TIME,
  });
  const staleAuth = {
    origin: 'schedule' as const,
    mode: 'rule' as const,
    policy: 'all' as const,
    uid: UID,
    vin: VIN,
    epoch: 1,
    grant: grant3,
  };
  assert.throws(
    () => assertControlAllowed(staleAuth, 'door.unlock', VIN, BASE_TIME + 100, { uid: UID, args: {} }),
    (error: unknown) =>
      error instanceof ControlGateError && error.code === 'confirmation_required',
  );
});

test('P0-2 脱敏兜底：JSON 蓝牙密钥、多词引号值、空格 API Key、裸坐标与 XPBKTH 均擦除', async () => {
  const { fake, getNow } = setupStore();
  const entry = await appendScheduleLog(
    makeLog({
      id: 'log-p0-2',
      createdAt: getNow(),
      redactedSummary: [
        JSON.stringify({ bleKey: 'MY_SECRET_BLE_KEY' }),
        'bleKey="space secret"',
        'ssid "My Home WiFi"',
        'apiKey plainApiKeyToken123',
        'loc 22.54312, 114.05791',
        'XPBKTHsecretTokenValue',
      ].join(' | '),
    }),
  );
  const storedRaw = fake.map.get(StorageKey.scheduleLogs) ?? '';
  for (const secret of [
    'MY_SECRET_BLE_KEY',
    'space secret',
    'My Home WiFi',
    'plainApiKeyToken123',
    '22.54312',
    '114.05791',
    'XPBKTHsecretTokenValue',
  ]) {
    assert.ok(!storedRaw.includes(secret), `不应泄漏 ${secret}`);
  }
  assert.ok(!storedRaw.includes('XPBKTH'));
  assert.match(entry.redactedSummary, /blekey:\*\*\*/);
});

test('P1-1 外部触发 token 使用 CSPRNG，禁用 Math.random', async () => {
  // 注入确定性 CSPRNG。
  {
    const fake = createFakeStorage();
    __resetScheduleStoreForTest();
    resetControlGate();
    __setScheduleStoreDepsForTest({
      storageGet: fake.storageGet,
      storageSet: fake.storageSet,
      storageRemove: fake.storageRemove,
      now: () => BASE_TIME,
      createRedactor: () => createRedactor('schedule-test-salt'),
      randomBytes: (byteLength: number) => {
        assert.equal(byteLength, 16);
        return new Uint8Array(16).fill(0xab);
      },
    });
    const config = await setExternalTriggerConfig({ enabled: true });
    assert.equal(config.token, 'ab'.repeat(16));
    assert.equal(await verifyExternalTriggerToken(config.token), true);
  }
  // 随机源字节不足：拒绝生成弱 token。
  {
    const fake = createFakeStorage();
    __resetScheduleStoreForTest();
    __setScheduleStoreDepsForTest({
      storageGet: fake.storageGet,
      storageSet: fake.storageSet,
      storageRemove: fake.storageRemove,
      now: () => BASE_TIME,
      randomBytes: () => new Uint8Array(8),
    });
    await assert.rejects(
      () => setExternalTriggerConfig({ enabled: true }),
      (error: unknown) => error instanceof ScheduleStoreError && error.code === 'E_NO_CSPRNG',
    );
  }
  // 缺省使用 globalThis.crypto：即使 Math.random 被禁也能生成 32 位 hex。
  {
    setupStore();
    const originalRandom = Math.random;
    Math.random = () => {
      throw new Error('Math.random 不得用于生成鉴权 token');
    };
    try {
      const config = await setExternalTriggerConfig({ enabled: true });
      assert.match(config.token, /^[0-9a-f]{32}$/);
      assert.equal(await verifyExternalTriggerToken(config.token), true);
    } finally {
      Math.random = originalRandom;
    }
  }
});

test('P1-4 写盘失败抛 E_STORAGE_WRITE（fail-closed）且串行队列可恢复', async () => {
  __resetScheduleStoreForTest();
  resetControlGate();
  const fake = createFakeStorage();
  let failSet = true;
  __setScheduleStoreDepsForTest({
    storageGet: fake.storageGet,
    storageSet: async (key: string, value: string) => {
      if (failSet) throw new Error('disk full');
      await fake.storageSet(key, value);
    },
    storageRemove: fake.storageRemove,
    now: () => BASE_TIME,
    createRedactor: () => createRedactor('schedule-test-salt'),
  });

  const isStorageWrite = (error: unknown) =>
    error instanceof ScheduleStoreError &&
    error.code === 'E_STORAGE_WRITE' &&
    /写入定时任务存储失败/.test(error.message);

  await assert.rejects(() => setSchedulePolicy('all'), isStorageWrite);
  assert.equal(await getSchedulePolicy(), 'deny');
  await assert.rejects(() => setBoundPileMac('AA:BB:CC:DD:EE:FF'), isStorageWrite);
  assert.equal(await getBoundPileMac(), null);
  await assert.rejects(() => saveScheduleTask(makeRuleTask()), isStorageWrite);
  assert.deepEqual(await listScheduleTasks(), []);
  await assert.rejects(
    () => claimScheduleSlot({ taskId: 't', slot: 's', vin: VIN }),
    isStorageWrite,
  );
  await assert.rejects(() => appendScheduleLog(makeLog({ createdAt: BASE_TIME })), isStorageWrite);
  await assert.rejects(() => setExternalTriggerConfig({ enabled: true }), isStorageWrite);
  await assert.rejects(() => bumpScheduleEpoch('logout'), isStorageWrite);

  // 串行队列在任务抛错后恢复：恢复写盘后同一队列可继续成功。
  failSet = false;
  assert.equal(await setSchedulePolicy('all'), 'all');
  assert.equal(await getSchedulePolicy(), 'all');
  assert.equal(await claimScheduleSlot({ taskId: 't', slot: 's', vin: VIN }), true);
});

test('P2-1 saveScheduleTask 禁用或修改动作时撤销该任务在途 grant', async () => {
  setupStore();
  const baseTask = makeRuleTask({ id: 'task-revoke' });
  await saveScheduleTask(baseTask);
  const makeAuth = (grant: ReturnType<typeof issueScheduleGrant>) => ({
    origin: 'schedule' as const,
    mode: 'rule' as const,
    policy: 'all' as const,
    uid: UID,
    vin: VIN,
    epoch: 0,
    grant,
  });
  const issue = () =>
    issueScheduleGrant({
      uid: UID,
      vin: VIN,
      epoch: 0,
      commandId: 'door.unlock',
      args: {},
      mode: 'rule',
      taskId: 'task-revoke',
      now: BASE_TIME,
    });

  // 仅改标题：不撤销，凭证仍可用。
  const g1 = issue();
  await saveScheduleTask({ ...baseTask, title: '改名' });
  assert.doesNotThrow(() =>
    assertControlAllowed(makeAuth(g1), 'door.unlock', VIN, BASE_TIME + 100, {
      uid: UID,
      args: {},
    }),
  );

  // 禁用：撤销在途 grant。
  const g2 = issue();
  await saveScheduleTask({ ...baseTask, title: '改名', enabled: false });
  assert.throws(
    () =>
      assertControlAllowed(makeAuth(g2), 'door.unlock', VIN, BASE_TIME + 100, {
        uid: UID,
        args: {},
      }),
    (error: unknown) =>
      error instanceof ControlGateError && error.code === 'confirmation_required',
  );

  // 修改动作：撤销在途 grant。
  await saveScheduleTask({
    ...baseTask,
    enabled: true,
    actions: [{ commandId: 'light.flash', waitSeconds: 5 }],
  });
  const g3 = issue();
  await saveScheduleTask({
    ...baseTask,
    enabled: true,
    actions: [{ commandId: 'hvac.on', waitSeconds: 10 }],
  });
  assert.throws(
    () =>
      assertControlAllowed(makeAuth(g3), 'door.unlock', VIN, BASE_TIME + 100, {
        uid: UID,
        args: {},
      }),
    (error: unknown) =>
      error instanceof ControlGateError && error.code === 'confirmation_required',
  );
});

test('待确认参数脱敏与日志处置字段：敏感键剔除、长串/深嵌套截断，updateScheduleLog 保留原字段', async () => {
  const sanitized = sanitizeSchedulePendingArgs({
    temperature: 24,
    token: 'drop-me',
    nested: {
      password: 'pw',
      note: 'Bearer ' + 'abc.def',
      bleNote: 'XPBKTH' + 'ABC123xyz',
      hash: 'a'.repeat(40),
    },
    bleKey: 'drop',
    link_key: 'drop',
    sessionKey: 'drop',
    'hmac-key': 'drop',
    ssid: 'HomeWifi',
    list: Array.from({ length: 25 }, (_, index) => index),
    longText: 'x'.repeat(300),
  });
  assert.ok(sanitized);
  assert.equal(sanitized.temperature, 24);
  assert.equal('token' in sanitized, false);
  assert.equal('bleKey' in sanitized, false);
  assert.equal('link_key' in sanitized, false);
  assert.equal('sessionKey' in sanitized, false);
  assert.equal('hmac-key' in sanitized, false);
  assert.equal('ssid' in sanitized, false);
  const nested = sanitized.nested as Record<string, unknown>;
  assert.equal('password' in nested, false);
  assert.equal(nested.note, 'Bearer [redacted]');
  assert.equal(nested.bleNote, '[redacted]');
  assert.equal(nested.hash, '[redacted]');
  assert.equal((sanitized.list as unknown[]).length, 20);
  assert.equal((sanitized.longText as string).length, 200);
  assert.equal(sanitizeSchedulePendingArgs({ token: 'only-secret' }), undefined);
  assert.equal(sanitizeSchedulePendingArgs(['array']), undefined);

  const { fake, getNow } = setupStore();
  const entry = await appendScheduleLog(
    makeLog({
      id: 'pending_log_1',
      status: 'needs_confirmation',
      pendingAction: 'door.unlock',
      pendingActionArgs: { temperature: 23, token: 'should-drop' },
      createdAt: getNow(),
    }),
  );
  assert.deepEqual(entry.pendingActionArgs, { temperature: 23 });
  const updated = await updateScheduleLog('pending_log_1', {
    status: 'success',
    steps: [{ commandId: 'door.unlock', status: 'success' }],
    pendingOutcome: 'confirmed',
    pendingResolvedAt: getNow() + 500,
  });
  assert.ok(updated);
  assert.equal(updated.steps[0]?.status, 'success');
  assert.equal(updated.pendingOutcome, 'confirmed');
  assert.equal(updated.pendingResolvedAt, getNow() + 500);
  assert.deepEqual(updated.pendingActionArgs, { temperature: 23 });
  assert.equal(updated.pendingAction, 'door.unlock');
  const persisted = JSON.parse(fake.map.get(StorageKey.scheduleLogs) ?? '[]');
  assert.equal(persisted[0].pendingOutcome, 'confirmed');
  assert.equal(await updateScheduleLog('missing', { status: 'failed' }), null);
  assert.ok(SCHEDULE_PENDING_CONFIRM_TTL_MS > 0);
});

test('P2-2 日志 7 天窗口：旧 createdAt 拒绝落盘、读路径过滤过期记录', async () => {
  const { fake, advance, getNow } = setupStore();
  const fresh = await appendScheduleLog(makeLog({ id: 'fresh', createdAt: getNow() }));
  assert.equal(fresh.id, 'fresh');

  // 超过 7 天后补发旧 createdAt：明确拒绝，不伪造已落盘。
  advance(SCHEDULE_LOG_RETENTION_DAYS * 24 * 3600_000 + 1000);
  await assert.rejects(
    () => appendScheduleLog(makeLog({ id: 'stale', createdAt: BASE_TIME })),
    (error: unknown) =>
      error instanceof ScheduleStoreError &&
      error.code === 'E_LOG_EXPIRED' &&
      /7 天/.test(error.message),
  );
  assert.deepEqual(await listScheduleLogs(), []);

  // 读路径直接过滤存储中的过期记录。
  const now = getNow();
  fake.map.set(
    StorageKey.scheduleLogs,
    JSON.stringify([
      makeLog({ id: 'old', createdAt: now - 8 * 24 * 3600_000 }),
      makeLog({ id: 'new', createdAt: now }),
    ]),
  );
  const logs = await listScheduleLogs();
  assert.deepEqual(
    logs.map((log) => log.id),
    ['new'],
  );
});

test('T0 契约：once 仅用于旧数据识别，新建/新排程拒绝且保留 active 列表', () => {
  assert.equal(isLegacyScheduleTriggerKind('once'), true);
  assert.equal(isLegacyScheduleTriggerKind('daily'), false);
  assert.equal(SCHEDULE_ACTIVE_TRIGGER_KINDS.includes('once' as never), false);
  assert.deepEqual(SCHEDULE_ACTIVE_TRIGGER_KINDS, [
    'daily',
    'workdays',
    'weekends',
    'custom',
    'cron',
  ]);
  assert.equal(validateNewScheduleTriggerKind('cron').ok, true);
  const legacy = validateNewScheduleTriggerKind('once');
  assert.equal(legacy.ok, false);
  assert.equal(legacy.code, 'E_TRIGGER_ONCE_LEGACY');
  const invalid = validateNewScheduleTriggerKind('moon');
  assert.equal(invalid.ok, false);
  assert.equal(invalid.code, 'E_TRIGGER_KIND_INVALID');
});

test('T0 契约：ScheduleTriggerSource 扩展、alarms.v2 复合键与 slots 键兼容旧 3 元组', () => {
  assert.deepEqual([...SCHEDULE_TRIGGER_SOURCES], [
    'alarm',
    'external',
    'manual',
    'ble',
    'poll',
    'phone',
  ]);

  const alarmKey = encodeScheduleAlarmKeyV2({ taskId: 'task|1', triggerId: 't-1' });
  assert.ok(alarmKey);
  assert.ok(alarmKey!.startsWith(SCHEDULE_ALARM_KEY_V2_PREFIX));
  assert.equal(alarmKey, encodeScheduleAlarmKeyV2({ taskId: 'task|1', triggerId: 't-1' }));
  assert.deepEqual(parseScheduleAlarmKeyV2(alarmKey), { taskId: 'task|1', triggerId: 't-1' });
  assert.equal(isScheduleAlarmKeyV2(alarmKey), true);
  // 旧版单键（裸 taskId）不会被误识别为 v2 复合键。
  assert.equal(parseScheduleAlarmKeyV2('task|1'), null);
  assert.equal(isScheduleAlarmKeyV2('task|1'), false);
  assert.equal(encodeScheduleAlarmKeyV2({ taskId: '', triggerId: 't-1' }), null);
  assert.equal(parseScheduleAlarmKeyV2(`${SCHEDULE_ALARM_KEY_V2_PREFIX}[1,2,3]`), null);
  // V1 裸 taskId 禁用保留前缀，且解析拒绝非规范空白 JSON / 伪造串。
  assert.equal(encodeScheduleAlarmKeyV2({ taskId: 'alarms.v2:forged', triggerId: 't' }), null);
  assert.equal(encodeScheduleAlarmKeyV2({ taskId: '  alarms.v2:x', triggerId: 't' }), null);
  assert.equal(parseScheduleAlarmKeyV2('alarms.v2:["task", "t"]'), null);
  assert.equal(parseScheduleAlarmKeyV2('alarms.v2: [ "task" , "t" ]'), null);
  assert.equal(isScheduleAlarmKeyV2('alarms.v2:forged'), false);
  assert.equal(isScheduleAlarmKeyV2('alarms.v2:["alarms.v2:x","t"]'), false);
  const specialAlarmKey = encodeScheduleAlarmKeyV2({
    taskId: 'task:"|\\',
    triggerId: 'trg:"|\\',
  });
  assert.ok(specialAlarmKey);
  assert.deepEqual(parseScheduleAlarmKeyV2(specialAlarmKey), {
    taskId: 'task:"|\\',
    triggerId: 'trg:"|\\',
  });
  assert.deepEqual([...SCHEDULE_BLE_EVENT_TYPES], [
    'connected',
    'disconnected',
    'near',
    'leave',
    'auto_unlock',
    'auto_lock',
    'unlock',
    'lock',
  ]);

  const legacySlotKey = encodeScheduleSlotKeyV1({ taskId: 'task-1', slot: '2026-01-01T07:30', vin: 'VIN1' });
  assert.equal(legacySlotKey, JSON.stringify(['task-1', '2026-01-01T07:30', 'VIN1']));
  const v2SlotKey = encodeScheduleSlotKeyV2({
    taskId: 'task-1',
    slot: '2026-01-01T07:30',
    vin: 'VIN1',
    triggerId: 't-1',
  });
  assert.equal(
    v2SlotKey,
    JSON.stringify(['task-1', '2026-01-01T07:30', 'VIN1', 't-1']),
  );
  assert.deepEqual(parseScheduleSlotKey(legacySlotKey), {
    version: 1,
    taskId: 'task-1',
    slot: '2026-01-01T07:30',
    vin: 'VIN1',
  });
  assert.deepEqual(parseScheduleSlotKey(v2SlotKey), {
    version: 2,
    taskId: 'task-1',
    slot: '2026-01-01T07:30',
    vin: 'VIN1',
    triggerId: 't-1',
  });
  assert.deepEqual(parseLegacyScheduleSlotKey(legacySlotKey), {
    taskId: 'task-1',
    slot: '2026-01-01T07:30',
    vin: 'VIN1',
  });
  assert.equal(parseLegacyScheduleSlotKey(v2SlotKey), null);
  assert.deepEqual(parseScheduleSlotKeyV2(v2SlotKey), {
    taskId: 'task-1',
    slot: '2026-01-01T07:30',
    vin: 'VIN1',
    triggerId: 't-1',
  });
  assert.equal(parseScheduleSlotKeyV2(legacySlotKey), null);
  assert.equal(parseScheduleSlotKey('[1,2]'), null);
  assert.equal(encodeScheduleSlotKeyV2({ taskId: 'a', slot: 'b', vin: 'c', triggerId: '' }), null);

  assert.equal(SCHEDULE_EVENT_HISTORY_SCHEMA, 'eventHistory.v1');
  assert.deepEqual([...SCHEDULE_POLL_INTERVAL_MINUTES], [15, 30, 60]);
  assert.equal(SCHEDULE_POLL_DEFAULT_INTERVAL_MINUTES, 30);
});

test('T0 桥接预留：native-schedule eventHistory/poll/phone/ble 在原生缺失时安全 no-op 回退', async () => {
  const entry = {
    schemaVersion: SCHEDULE_EVENT_HISTORY_SCHEMA,
    eventId: 'evt-1',
    source: 'phone' as const,
    type: 'wifi.connected',
    occurredAt: BASE_TIME,
    payload: { ssid: 'Home' },
  };
  for (const resolver of [() => null, () => ({} as never)]) {
    __setScheduleNativeForTest(resolver);
    try {
      assert.equal(await appendEventHistory(entry), false);
      assert.deepEqual(await listEventHistory(), {
        schemaVersion: 'eventHistory.v1',
        entries: [],
        nextCursor: null,
      });
      assert.equal(await readEventHistory('evt-1'), null);
      assert.equal(await getEventHistoryCursor(), null);
      assert.equal(await setEventHistoryCursor({ occurredAt: BASE_TIME, eventId: 'evt-1' }), false);
      assert.equal(await clearEventHistory(), false);

      assert.equal(
        await schedulePoll({ taskId: 'task-1', intervalMinutes: 30, fields: ['vehicle.locked'] }),
        false,
      );
      assert.equal(await cancelPoll('task-1'), false);
      assert.deepEqual(await getPollStatus(), {
        supported: false,
        scheduled: false,
        taskIds: [],
        intervalMinutes: null,
        lastPolledAt: null,
        nextPollAt: null,
      });

      assert.equal(await checkPhonePermission('bluetooth'), false);
      assert.deepEqual(await getPairedBluetoothDevices(), []);
      assert.equal(await startPhoneEventListener({ wifi: true, charging: true }), false);
      assert.equal(await stopPhoneEventListener(), false);

      assert.equal(await reportBleEvent({ event: 'connected', taskId: 'task-1' }), false);
    } finally {
      __setScheduleNativeForTest(null);
    }
  }
});

test('T0 桥接：native-schedule triggerId 透传、T3b 配置校验/结构化状态与委托', async () => {
  const alarms: Array<Record<string, unknown>> = [];
  const syncBatches: Array<Array<Record<string, unknown>>> = [];
  const listQueries: unknown[] = [];
  const pollInputs: unknown[] = [];
  const cancelPollArgs: string[] = [];
  const phoneConfigs: unknown[] = [];
  const bleInputs: unknown[] = [];
  const syncResult = {
    scheduled: 1,
    exact: 1,
    inexact: 0,
    failed: 0,
    removed: 0,
    degraded: false,
  };
  const native = {
    upsertAlarm: async (alarm: Record<string, unknown>) => {
      alarms.push(alarm);
      return syncResult;
    },
    syncAlarms: async (batch: Array<Record<string, unknown>>) => {
      syncBatches.push(batch);
      return syncResult;
    },
    listEventHistory: async (query: unknown) => {
      listQueries.push(query);
      return { schemaVersion: 'eventHistory.v1', entries: [], nextCursor: null };
    },
    schedulePoll: async (input: unknown) => {
      pollInputs.push(input);
      return true;
    },
    cancelPoll: async (taskId: string) => {
      cancelPollArgs.push(taskId);
      return true;
    },
    getPollStatus: async () => [] as never,
    checkPhonePermission: async () => true,
    getPhonePermissionStatus: async () => ({ granted: false, status: 'location_disabled' }),
    getPairedBluetoothDevicesWithStatus: async () => ({
      status: 'unavailable_no_permission',
      devices: [],
    }),
    startPhoneEventListener: async (config: unknown) => {
      phoneConfigs.push(config);
      return true;
    },
    reportBleEvent: async (input: unknown) => {
      bleInputs.push(input);
      return true;
    },
  };
  __setScheduleNativeForTest(() => native as never);
  try {
    await upsertAlarm({ taskId: 'task-1', triggerId: '   ', triggerAt: 1, slot: 's' });
    await upsertAlarm({ taskId: 'task-1', triggerId: ' trg-1 ', triggerAt: 1, slot: 's' });
    assert.equal('triggerId' in alarms[0]!, false);
    assert.equal(alarms[1]!.triggerId, 'trg-1');
    await syncAlarms([{ taskId: 'task-1', triggerId: 'trg-2', triggerAt: 1, slot: 's' }]);
    assert.equal(syncBatches[0]![0]!.triggerId, 'trg-2');

    await listEventHistory({
      cursor: { occurredAt: BASE_TIME, eventId: ' evt-1 ' },
      limit: Number.NaN,
      source: 'phone',
      type: '  wifi.connected  ',
      since: Number.POSITIVE_INFINITY,
      until: Number.NaN,
    } as never);
    assert.deepEqual(listQueries[0], {
      cursor: { occurredAt: BASE_TIME, eventId: 'evt-1' },
      source: 'phone',
      type: 'wifi.connected',
    });

    assert.equal(
      await schedulePoll({
        taskId: ' task-1 ',
        triggerId: ' t-1 ',
        intervalMinutes: 30,
        fields: [' vehicle.locked ', '   ', 123 as never],
      }),
      true,
    );
    assert.deepEqual(pollInputs[0], {
      taskId: 'task-1',
      triggerId: 't-1',
      intervalMinutes: 30,
      fields: ['vehicle.locked'],
    });

    assert.equal(await cancelPoll(), true);
    assert.equal(cancelPollArgs.at(-1), '');
    assert.equal(await cancelPoll('   '), false);
    assert.equal(await cancelPoll(''), false);
    assert.equal(await cancelPoll(null as never), false);
    assert.equal(await cancelPoll(42 as never), false);
    assert.equal(await cancelPoll(' task-1 '), true);
    assert.equal(cancelPollArgs.at(-1), 'task-1');

    const firstFallback = await getPollStatus();
    firstFallback.taskIds.push('polluted');
    assert.deepEqual((await getPollStatus()).taskIds, []);

    assert.deepEqual(await getPhonePermissionStatus('location'), {
      granted: false,
      status: 'location_disabled',
    });
    assert.deepEqual(await getPairedBluetoothDevicesWithStatus(), {
      status: 'unavailable_no_permission',
      devices: [],
    });

    assert.equal(await startPhoneEventListener({ wifiSsids: ['   '] }), false);
    assert.equal(await startPhoneEventListener({ bluetoothDevices: [{}] }), false);
    assert.equal(await startPhoneEventListener({ bluetoothDevices: [{ address: '   ' }] }), false);
    assert.equal(
      await startPhoneEventListener({
        batteryThresholds: [{ direction: 'below', thresholdPercent: 101 }],
      }),
      false,
    );
    assert.equal(
      await startPhoneEventListener({
        batteryThresholds: [{ direction: 'sideways', thresholdPercent: 20 } as never],
      }),
      false,
    );
    assert.equal(
      await startPhoneEventListener({
        bluetoothDevices: [{ address: ' AA ', name: '   ' }],
        batteryThresholds: [{ direction: 'below', thresholdPercent: 20 }],
      }),
      true,
    );
    assert.deepEqual(phoneConfigs.at(-1), {
      bluetoothDevices: [{ address: 'AA' }],
      batteryThresholds: [{ direction: 'below', thresholdPercent: 20 }],
    });

    for (const event of ['leave', 'auto_unlock', 'auto_lock'] as const) {
      assert.equal(await reportBleEvent({ event }), true);
    }
    assert.equal(await reportBleEvent({ event: 'left' as never }), false);
    assert.deepEqual(
      bleInputs.map((item) => (item as { event: string }).event),
      ['leave', 'auto_unlock', 'auto_lock'],
    );
  } finally {
    __setScheduleNativeForTest(null);
  }
});

test('T0 桥接：原生抛异常与缺失方法安全回落（含结构化 unsupported 与数组隔离）', async () => {
  const throwing = {
    upsertAlarm: async () => {
      throw new Error('boom');
    },
    listEventHistory: async () => {
      throw new Error('boom');
    },
    schedulePoll: async () => {
      throw new Error('boom');
    },
    cancelPoll: async () => {
      throw new Error('boom');
    },
    getPollStatus: async () => {
      throw new Error('boom');
    },
    getPhonePermissionStatus: async () => {
      throw new Error('boom');
    },
    getPairedBluetoothDevicesWithStatus: async () => {
      throw new Error('boom');
    },
    startPhoneEventListener: async () => {
      throw new Error('boom');
    },
    reportBleEvent: async () => {
      throw new Error('boom');
    },
  };
  __setScheduleNativeForTest(() => throwing as never);
  try {
    assert.deepEqual(await upsertAlarm({ taskId: 'task-1', triggerAt: 1, slot: 's' }), {
      scheduled: 0,
      exact: 0,
      inexact: 0,
      failed: 0,
      removed: 0,
      degraded: false,
    });
    assert.deepEqual(await listEventHistory(), {
      schemaVersion: 'eventHistory.v1',
      entries: [],
      nextCursor: null,
    });
    assert.equal(await schedulePoll({ taskId: 'task-1', intervalMinutes: 30 }), false);
    assert.equal(await cancelPoll('task-1'), false);
    assert.deepEqual(await getPollStatus(), {
      supported: false,
      scheduled: false,
      taskIds: [],
      intervalMinutes: null,
      lastPolledAt: null,
      nextPollAt: null,
    });
    assert.deepEqual(await getPhonePermissionStatus('bluetooth'), {
      granted: false,
      status: 'unsupported',
    });
    assert.deepEqual(await getPairedBluetoothDevicesWithStatus(), {
      status: 'unsupported',
      devices: [],
    });
    assert.equal(await startPhoneEventListener({ wifi: true }), false);
    assert.equal(await reportBleEvent({ event: 'connected' }), false);
  } finally {
    __setScheduleNativeForTest(null);
  }

  __setScheduleNativeForTest(() => ({ checkPhonePermission: async () => true } as never));
  try {
    // 旧布尔签名保持兼容；缺少结构化原生方法时结构化查询诚实回落 unsupported。
    assert.equal(await checkPhonePermission('notifications'), true);
    assert.deepEqual(await getPhonePermissionStatus('notifications'), {
      granted: false,
      status: 'unsupported',
    });
  } finally {
    __setScheduleNativeForTest(null);
  }

  __setScheduleNativeForTest(() => ({} as never));
  try {
    const first = await getPollStatus();
    first.taskIds.push('polluted');
    assert.deepEqual((await getPollStatus()).taskIds, []);
    assert.deepEqual(await getPhonePermissionStatus('location'), {
      granted: false,
      status: 'unsupported',
    });
    assert.deepEqual(await getPairedBluetoothDevicesWithStatus(), {
      status: 'unsupported',
      devices: [],
    });
  } finally {
    __setScheduleNativeForTest(null);
  }
});
