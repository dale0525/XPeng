/**
 * 共享控制层的防闪回规格映射（Spec §1.3 / contracts.md `pendingField` 契约）与
 * 云控日志接线（P0-1）单测。
 *
 * `pendingSpecFor` / `pendingFieldValue` / `cloudCapabilityFor` 是纯函数，但它们和整个
 * `command-runner` 同文件，而后者在顶层 import 了 `react` / `react-native`（Node 无法
 * 直接加载 .tsx/RN 入口）。因此这里从源码中抽出 `SEAT_ZONE_FIELD` / `readNestedNumber` /
 * `statusWithField` / `pendingSpecFor` / `pendingFieldValue` 等纯逻辑块，落到临时模块后
 * 用 Node 类型剥离真实执行——测的是源码本身，不是重写的副本。
 *
 * 其余「接线」部分（订阅状态 / 延迟回读 / reducer 事件 / Debug Seam 门 / 真实下发链路 /
 * 共享 store / 云控日志出口）无法在 Node 里跑，用源码断言钉死契约。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const RUNNER_PATH = join(ROOT, 'apps/mobile/src/ui/command-runner.ts');
const source = readFileSync(RUNNER_PATH, 'utf8');

function extractPureBlock(): string {
  const start = source.indexOf('const SEAT_ZONE_FIELD');
  const end = source.indexOf('/** Debug Seam 总开关');
  assert.ok(start > 0, '找不到 SEAT_ZONE_FIELD 起始');
  assert.ok(end > start, '找不到 Debug Seam 总开关 终止标记');
  return source.slice(start, end);
}

const tmpDir = mkdtempSync(join(tmpdir(), 'cmd-runner-'));
const purePath = join(tmpDir, 'pure.mts');
// 纯逻辑块里的 `pendingFieldValue` 复用 protocol 的 `displayValueFor`（P3-1）：
// 临时模块不在仓库目录下，用绝对 file URL 注入同一份实现。
const PENDING_COMMAND_URL = pathToFileURL(join(ROOT, 'packages/protocol/src/pending-command.ts')).href;
writeFileSync(
  purePath,
  `import { displayValueFor } from '${PENDING_COMMAND_URL}';\n${extractPureBlock()}`,
  'utf8',
);
const pureMod = await import(pathToFileURL(purePath).href);
const pendingSpecFor = pureMod.pendingSpecFor as (
  def: { id: string; msgContent: Record<string, unknown> },
  status: unknown,
) => Record<string, unknown> | null;
const pendingFieldValue = pureMod.pendingFieldValue as (
  state: { entries: Record<string, unknown> },
  field: string,
  readback: number | undefined,
) => { value: number | undefined; pending: boolean };
const cloudCapabilityFor = pureMod.cloudCapabilityFor as (
  def: { id: string; group?: string; msgContent?: Record<string, unknown> },
  spec: { kind: string; capability: string } | null,
) => string;
const commandZone = pureMod.commandZone as (def: {
  id: string;
  msgContent: Record<string, unknown>;
}) => number | undefined;
const resultCode = pureMod.resultCode as (error: string | undefined) => number | undefined;

function def(id: string, msgContent: Record<string, unknown> = {}): { id: string; msgContent: Record<string, unknown> } {
  return { id, msgContent };
}

function pendingEntry(overrides: Record<string, unknown>): Record<string, unknown> {
  return {
    key: 'k',
    commandId: 'k',
    capability: 'defrost',
    kind: 'readback',
    field: 'instant.hvac.hvac_defrost',
    expected: 1,
    issuedAt: 1_000,
    pendingUntil: 56_000,
    ...overrides,
  };
}

test('trunk.open / trunk.close → trunk_ajar_st，expected 1 / 0', () => {
  assert.deepEqual(pendingSpecFor(def('trunk.open'), null), {
    kind: 'readback',
    capability: 'mqttTrunk',
    field: 'instant.door.trunk_ajar_st',
    expected: 1,
  });
  assert.deepEqual(pendingSpecFor(def('trunk.close'), null), {
    kind: 'readback',
    capability: 'mqttTrunk',
    field: 'instant.door.trunk_ajar_st',
    expected: 0,
  });
});

test('前/后除霜 → hvac_defrost，expected 1/0 且带 prior 回读', () => {
  assert.deepEqual(
    pendingSpecFor(def('hvac.defrostFront.on'), { instant: { hvac: { hvac_defrost: 0 } } }),
    { kind: 'readback', capability: 'defrost', field: 'instant.hvac.hvac_defrost', expected: 1, prior: 0 },
  );
  assert.deepEqual(
    pendingSpecFor(def('hvac.defrostRear.off'), { instant: { hvac: { hvac_defrost: 1 } } }),
    { kind: 'readback', capability: 'defrost', field: 'instant.hvac.hvac_defrost', expected: 0, prior: 1 },
  );
  // 无当前状态时不带 prior（reducer 会按有回读语义处理）。
  assert.deepEqual(pendingSpecFor(def('hvac.defrostFront.on'), null), {
    kind: 'readback',
    capability: 'defrost',
    field: 'instant.hvac.hvac_defrost',
    expected: 1,
  });
});

test('座椅 heat/vent → 由 id 推导字段，expected=msgContent.mode，prior=当前回读', () => {
  assert.deepEqual(
    pendingSpecFor(def('seat.driver.heat', { mode: 2 }), { instant: { seat: { driver_seat_heat: 1 } } }),
    {
      kind: 'readback',
      capability: 'seatHeat',
      field: 'instant.seat.driver_seat_heat',
      expected: 2,
      prior: 1,
    },
  );
  assert.deepEqual(pendingSpecFor(def('seat.leftRear.vent', { mode: 3 }), null), {
    kind: 'readback',
    capability: 'seatWind',
    field: 'instant.seat.left_rear_seat_ventilation',
    expected: 3,
  });
  assert.deepEqual(pendingSpecFor(def('seat.rightRear.vent', { mode: 1 }), null), {
    kind: 'readback',
    capability: 'seatWind',
    field: 'instant.seat.right_rear_seat_ventilation',
    expected: 1,
  });
  // 缺 mode 无法判定，返回 null（回落到旧行为）。
  assert.equal(pendingSpecFor(def('seat.driver.heat', {}), null), null);
});

test('后视镜 / 方向盘加热 → receipt-only（无字段、无期望值）', () => {
  assert.deepEqual(pendingSpecFor(def('mirror.heatOn'), null), {
    kind: 'receipt-only',
    capability: 'mirrorHeat',
  });
  assert.deepEqual(pendingSpecFor(def('mirror.heatOff'), null), {
    kind: 'receipt-only',
    capability: 'mirrorHeat',
  });
  assert.deepEqual(pendingSpecFor(def('steering.heatOn'), null), {
    kind: 'receipt-only',
    capability: 'steeringHeat',
  });
  assert.deepEqual(pendingSpecFor(def('steering.heatOff'), null), {
    kind: 'receipt-only',
    capability: 'steeringHeat',
  });
});

test('门锁 / 窗 / 空调 / 极速 / 哨兵 / 闪灯 → null（保持旧行为）', () => {
  for (const id of [
    'door.lock',
    'door.unlock',
    'window.up',
    'hvac.on',
    'hvac.quickCool',
    'sentinel.on',
    'light.flash',
  ]) {
    assert.equal(pendingSpecFor(def(id), null), null, id);
  }
});

test('pendingFieldValue：无 pending 回退真实回读', () => {
  const state = { entries: {} };
  assert.deepEqual(pendingFieldValue(state, 'instant.hvac.hvac_defrost', 1), { value: 1, pending: false });
});

test('pendingFieldValue：同 field 多条 pending 时取 issuedAt 最新者（与插入顺序无关）', () => {
  const field = 'instant.hvac.hvac_defrost';
  const older = pendingEntry({
    key: 'hvac.defrostFront.on',
    commandId: 'hvac.defrostFront.on',
    expected: 1,
    issuedAt: 2_000,
    pendingUntil: 57_000,
  });
  const newer = pendingEntry({
    key: 'hvac.defrostRear.off',
    commandId: 'hvac.defrostRear.off',
    expected: 0,
    issuedAt: 3_000,
    pendingUntil: 58_000,
  });
  // 旧条目先插入：应取 issuedAt 更大的新条目（expected=0）。
  const oldFirst = { entries: { [older.key as string]: older, [newer.key as string]: newer } };
  assert.deepEqual(pendingFieldValue(oldFirst, field, 1), { value: 0, pending: true });
  // 新条目先插入：结果不变，证明不是按 Object.values 顺序命中。
  const newFirst = { entries: { [newer.key as string]: newer, [older.key as string]: older } };
  assert.deepEqual(pendingFieldValue(newFirst, field, 1), { value: 0, pending: true });
  // 其它 field 不受影响。
  assert.deepEqual(pendingFieldValue(newFirst, 'instant.door.trunk_ajar_st', 1), {
    value: 1,
    pending: false,
  });
});

test('pendingFieldValue：单条 pending 与 displayValueFor 语义一致', () => {
  const entry = pendingEntry({
    key: 'seat.driver.heat',
    commandId: 'seat.driver.heat',
    capability: 'seatHeat',
    field: 'instant.seat.driver_seat_heat',
    expected: 2,
  });
  const state = { entries: { 'seat.driver.heat': entry } };
  assert.deepEqual(pendingFieldValue(state, 'instant.seat.driver_seat_heat', 0), {
    value: 2,
    pending: true,
  });
});

test('cloudCapabilityFor：有 spec 用 spec.capability，旧指令按指令族归并', () => {
  // 有防闪回规格的云端指令（与 clouddiff 的 cap 保持同一名字）。
  assert.equal(
    cloudCapabilityFor({ id: 'trunk.open', group: 'door', msgContent: {} }, { kind: 'readback', capability: 'mqttTrunk' }),
    'mqttTrunk',
  );
  assert.equal(
    cloudCapabilityFor({ id: 'seat.driver.heat', group: 'hvac', msgContent: {} }, { kind: 'readback', capability: 'seatHeat' }),
    'seatHeat',
  );
  assert.equal(
    cloudCapabilityFor({ id: 'steering.heatOn', group: 'hvac', msgContent: {} }, { kind: 'receipt-only', capability: 'steeringHeat' }),
    'steeringHeat',
  );
  // 旧指令（无 spec）。
  const legacy: Array<[string, string, string]> = [
    ['door.lock', 'door', 'door'],
    ['window.up', 'window', 'window'],
    ['shade.open', 'window', 'shade'],
    ['hvac.on', 'hvac', 'hvac'],
    ['hvac.temp', 'hvac', 'hvacTemp'],
    ['light.flash', 'light', 'light'],
    ['sentinel.on', 'sentinel', 'sentinel'],
    ['temp.park', 'door', 'tempPark'],
  ];
  for (const [id, group, expected] of legacy) {
    assert.equal(cloudCapabilityFor({ id, group, msgContent: {} }, null), expected, id);
  }
});

test('commandZone：只有座椅指令带座区 cmd_type', () => {
  assert.equal(commandZone(def('seat.passenger.heat', { cmd_type: 2 })), 2);
  assert.equal(commandZone(def('seat.driver.heat', { cmd_type: 1 })), 1);
  assert.equal(commandZone(def('hvac.defrostFront.on', { cmd_type: 4 })), undefined);
  assert.equal(commandZone(def('trunk.open', { cmd_type: 2 })), undefined);
});

test('resultCode：从错误文案还原回执码', () => {
  assert.equal(resultCode('BLE acknowledgement code: 163'), 163);
  assert.equal(resultCode('车辆返回 40101'), 40101);
  // 下行回执带上了 `：<msg>` 原因后缀（car.ts），反抽 code 的正则不得被后缀破坏。
  assert.equal(resultCode('车辆返回 40101：温度条件不满足'), 40101);
  assert.equal(resultCode('车辆返回 40101：'), 40101);
  assert.equal(resultCode('车辆未回执（超时）'), undefined);
  assert.equal(resultCode(undefined), undefined);
});

test('接线：共享 store / 断连 reset / 切车 reset / reducer 事件 / pendingField 契约', () => {
  assert.match(source, /export function pendingSpecFor/);
  // 订阅车端状态推送并喂给 reducer。
  assert.match(source, /carLink\.subscribeStatus/);
  // 三个延迟回读时刻来自 DELAYED_READS_MS。
  assert.match(source, /DELAYED_READS_MS/);
  assert.match(source, /scheduleDelayedReads/);
  // reducer 事件五种全部接线。
  for (const event of ['issued', 'receipt', 'status', 'tick', 'reset']) {
    assert.match(source, new RegExp(`type: '${event}'`), `缺少 ${event} 事件`);
  }
  // 切车 / 卸载 reset（vin 变化时清旧车 store）。
  assert.match(source, /vehicle\.vin/);
  assert.match(source, /activeVin !== vehicle\.vin/);
  // Debug Seam 双重门。
  assert.match(source, /__DEV__ && debugSeamsEnabled/);
  // P3-3：isBleOnlyCommand 守卫保留并注明当前不可达（BLE_ONLY 列表为空）。
  assert.match(source, /isBleOnlyCommand\(def\.id\)/);
  assert.match(source, /BLE_ONLY_V2_COMMAND_IDS` 当前为空/);
  assert.match(source, /保留作未来/);

  // ── P2-2 / P1-2：按 vin 共享的进程级 store ──
  assert.match(source, /useSyncExternalStore\(store\.subscribe, store\.getSnapshot/, '未用 useSyncExternalStore 订阅共享 store');
  assert.match(source, /const stores = new Map<string, RunnerStore>\(\)/, '缺少按 vin 的模块级 store 表');
  // 同 vin 多实例共享同一份 store（storeFor 按 vin 取/建）。
  assert.match(source, /let store = stores\.get\(vehicle\.vin\)/);
  // 断连（offline / idle）reset pending + 清延迟回读定时器。
  assert.match(source, /carLink\.subscribe\(\(link\) => \{/);
  assert.match(source, /link === 'offline' \|\| link === 'idle'/);
  assert.match(source, /resetStore\(store\)/);
  assert.match(source, /clearStoreTimers\(store\)/);
  // pendingField 返回 { value, pending }，字段参数名对齐 contracts.md，且复用 displayValueFor。
  assert.match(source, /pendingField = useCallback/);
  assert.match(source, /field: string, readback: number \| undefined/);
  assert.match(source, /pendingFieldValue\(snapshot\.pending, field, readback\)/);
  assert.match(source, /displayValueFor\(state, latest\.key, field, readback\)/);
  // stateOf 对 pending 返回 'pending'。
  assert.match(source, /if \(pending\) return 'pending'/);
  // 真实下发链路未被换掉（真车用真实 vehicle，而非模拟代号）。
  assert.match(source, /sendVehicleCommand\(vehicle, def/);
  assert.match(source, /executePreparedV2: \(vin, code\) => bleLink\.executePreparedV2\(vin, code\)/);
  // 规格映射用的是实时车端状态。
  assert.match(source, /pendingSpecFor\(def, carLink\.status\)/);
});

test('P0-1：云控四类日志行在 command-runner 内真实接线（不是死包装）', () => {
  // 四个出口必须从 diag 导入并被调用。
  assert.match(
    source,
    /import \{ diagCloudAck, diagCloudCommand, diagCloudDiff, diagCloudReject \} from '\.\.\/core\/diag';/,
    'command-runner 未从 core/diag 引入四个云控日志出口',
  );
  assert.match(source, /diagCloudCommand\(\{/, 'run() 未写 cloudcmd 行');
  assert.match(source, /diagCloudAck\(\{/, 'run() 未写 cloudack 行');
  assert.match(source, /diagCloudReject\(\{/, '失败时未写 cloudreject 行');
  assert.match(source, /diagCloudDiff\(\{/, 'applyTransitions 未对 t.diff 写 clouddiff 行');
  // 字段来源：能力名、指令 id、serviceType、msgContent 参数、通道与 msgId。
  assert.match(source, /capability,/);
  assert.match(source, /commandId: def\.id/);
  assert.match(source, /serviceType: def\.serviceType/);
  assert.match(source, /source: vehicle \? commandSource\(def, vehicle\) : 'cloud'/);
  assert.match(source, /cmdValue/);
  assert.match(source, /zone/);
  assert.match(source, /msgId/);
  assert.match(source, /elapsedMs:/);
  // clouddiff 的字段来自 reducer 的 diff（field/expect/read/elapsedSec）。
  assert.match(source, /if \(t\.diff\) \{/);
  assert.match(source, /field: t\.diff\.field/);
  assert.match(source, /expect: t\.diff\.expect/);
  assert.match(source, /read: t\.diff\.read/);
  assert.match(source, /elapsedSec: t\.diff\.elapsedSec/);
  // 旧指令（无 spec）与调温同样落 cloudcmd / cloudack。
  assert.match(source, /logCloudOutcome\(vehicle, def, null, result, startedAt\)/);
  assert.match(source, /logCloudOutcome\(store\.vehicle, def, null, result, startedAt\)/);
});
