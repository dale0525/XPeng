/**
 * 车控指令执行的共享状态：pending / success / failed / unconfirmed 与 3 秒反馈。
 *
 * 车控页、空调 Sheet、车身控制 Sheet、尾门确认抽屉都从这里下发，避免各写一套超时、
 * 蓝牙兜底与回读逻辑。
 *
 * 自 Issue #11 起，云端有状态回读的指令（尾门 / 前·后除霜 / 座椅）走 §1.3 的通用
 * 防闪回状态机（reducer 在 `@xpeng/protocol/src/pending-command`）：下发后进入「已下发·
 * 待确认」乐观态，55 秒窗口内旧状态推送不得把控件冲回旧值，直到读回匹配 / 回执拒收 /
 * 超时。方向盘 / 后视镜无回读字段，只按回执语义结算。无回读映射的既有指令（门锁 / 窗 /
 * 空调 / 极速 / 哨兵 / 闪灯）保持旧行为。
 *
 * P2-2 / P1-2：`states / pending / feedback` 不再是组件局部状态，而是**按 vin 的模块级
 * store**（`useSyncExternalStore` 订阅）。同一辆车上挂着的多个 `useCommandRunner(vehicle)`
 * 实例（车控页 / 空调 / 车身 / 尾门抽屉）共享同一份 pending 与反馈——尾门在抽屉里
 * pending 时，车控页快捷位查同一 commandId 也能看到「待确认」，超时文案不再落进一个
 * 已关闭的组件里。
 */
import { useCallback, useEffect, useState, useSyncExternalStore } from 'react';
import type { CommandDef } from '@xpeng/protocol/src/commands';
import { COMMANDS, TEMP_PARK_COMMAND, setTemperature } from '@xpeng/protocol/src/commands';
import {
  bleV2CommandCode,
  isBleOnlyCommand,
  sendVehicleCommand,
} from '@xpeng/protocol/src/ble-v2-routing';
import { bleFindCarViaBle, bleTrunkSupported, experimentalV3Visible, v3ControlSupported } from '@xpeng/protocol/src/vehicle-capability';
import type { Vehicle, VehicleStatus } from '@xpeng/protocol/src/vehicles';
import {
  DELAYED_READS_MS,
  PENDING_WINDOW_MS,
  createPendingState,
  displayValueFor,
  reducePending,
  type PendingEntry,
  type PendingEvent,
  type PendingState,
  type PendingTransition,
} from '@xpeng/protocol/src/pending-command';
import { carLink } from '../core/car';
import { bleLink, effectiveBleEnabled } from '../core/ble';
import { diagCloudAck, diagCloudCommand, diagCloudDiff, diagCloudReject } from '../core/diag';
import { redactor } from '../core/diag';
import { native } from '../core/native';
import { sessionStore } from '../core/session';
import { expV3Key, parseExpEnabled } from '../core/storage-keys';
import { debugSimFor, type DebugCommandSim } from '../core/debug-seams';

export type CommandOutcome = 'idle' | 'pending' | 'success' | 'failed' | 'unconfirmed';

export interface CommandFeedback {
  kind: 'success' | 'failed' | 'unconfirmed';
  text: string;
  /**
   * 单调递增的反馈 ID。定时清除前必须比对它：否则一条 3 秒的旧成功提示的计时器
   * 会把紧接而来的失败提示一并清掉（反之亦然）。
   */
  id: number;
  /** 这条反馈对应的指令 ID（失败态键帽要在提示条被关掉时一起提前复位）；无指令语义时不传。 */
  commandId?: string;
}

// ---- 反馈时长 / ID 守卫（纯逻辑块，Node 单测直接从源码抽出执行）-----------
// 本节不得引用任何模块级运行时状态（store / 定时器 / React），否则抽块就执行不了。

/** 成功 / 普通提示自动消失时长（ms）。 */
const FEEDBACK_HOLD_MS = 3000;
/** 失败 / 拒收提示自动消失时长（ms）：要读完服务端中文拒因，比普通提示停得久。 */
const FEEDBACK_FAILED_HOLD_MS = 8000;
/** 失败态键帽自动恢复常态的时长（ms）；手动关闭对应提示条 / 再次点击 / 成功会提前清。 */
const FAILED_KEYCAP_HOLD_MS = 8000;
/** 成功 / 未确认态键帽恢复常态的时长（ms），沿用旧行为。 */
const KEYCAP_IDLE_HOLD_MS = 3000;

/** 反馈条停留时长：失败/拒收 8 秒（要读完拒因），其余（含 idle 占位）3 秒。 */
export function feedbackHoldMs(kind: CommandFeedback['kind'] | 'idle'): number {
  return kind === 'failed' ? FEEDBACK_FAILED_HOLD_MS : FEEDBACK_HOLD_MS;
}

/** 键帽视觉态停留时长：失败 8 秒（与失败提示同寿命），其余沿用 3 秒。 */
export function keycapHoldMs(outcome: CommandOutcome): number {
  return outcome === 'failed' ? FAILED_KEYCAP_HOLD_MS : KEYCAP_IDLE_HOLD_MS;
}

/** 计时回调守卫：`current` 仍是发起计时的那条反馈才允许清除。 */
export function isCurrentFeedback(current: { id: number } | null, id: number): boolean {
  return current !== null && current.id === id;
}
// ---- 反馈纯逻辑块结束 ----------------------------------------------------------

/** 防闪回规格：一条指令如何判定「真的生效」。 */
export interface PendingSpec {
  kind: 'readback' | 'receipt-only';
  /** 能力名，供日志/反馈。 */
  capability: string;
  /** 回读字段路径（receipt-only 无）。 */
  field?: string;
  /** 期望值（0/1 或 0–3 档）。 */
  expected?: number;
  /** 下发前已知值（除霜共用字段据此降级为纯回执语义）。 */
  prior?: number;
}

const DEFS: Record<string, CommandDef> = Object.fromEntries(
  COMMANDS.map((def) => [def.id, def]),
);

export { TEMP_PARK_COMMAND };

/**
 * 三代 V3 映射的单次手动控车指令（与 `ble-v3-control.ts` 的 `V3_RKE_ACTION_BY_COMMAND`
 * 同源；command-runner 不得静态 import ble-v3-control，故本地维护并需同步）。
 */
const V3_MAPPED_COMMAND_IDS: ReadonlySet<string> = new Set([
  'door.unlock',
  'door.lock',
  'window.down',
  'window.up',
  'trunk.open',
  'trunk.close',
]);

/** 本进程是否曾进入过 expV3=true 路径：仅此时 OFF 分支才需擦除，默认从未开启路径零 import/零调用。 */
let v3PathEverEntered = false;

const TEMP_MIN = 16;
const TEMP_MAX = 30;

function temperatureCommand(celsius: number): CommandDef {
  return {
    id: 'hvac.temp',
    label: '设定温度',
    group: 'hvac',
    ...setTemperature(celsius),
  };
}

// ---- 纯逻辑块（Node 单测直接从源码抽出执行，勿在块内引用模块级运行时状态）----------

/** 座椅座区 → 回读字段中段（`driver` / `passenger` / `left_rear` / `right_rear`）。 */
const SEAT_ZONE_FIELD: Record<string, string> = {
  driver: 'driver',
  passenger: 'passenger',
  leftRear: 'left_rear',
  rightRear: 'right_rear',
};

/** 按点路径取数值；任一层缺失或非数值返回 undefined。 */
function readNestedNumber(status: unknown, field: string): number | undefined {
  let cur: unknown = status;
  for (const segment of field.split('.')) {
    if (cur === null || typeof cur !== 'object') return undefined;
    cur = (cur as Record<string, unknown>)[segment];
  }
  return typeof cur === 'number' ? cur : undefined;
}

/** 构造只含单字段的状态对象（Debug Seam 模拟回读用）。 */
function statusWithField(field: string, value: number): VehicleStatus {
  const root: Record<string, unknown> = {};
  const parts = field.split('.');
  let cur = root;
  for (let i = 0; i < parts.length - 1; i++) {
    const next: Record<string, unknown> = {};
    cur[parts[i]] = next;
    cur = next;
  }
  cur[parts[parts.length - 1]] = value;
  return root as unknown as VehicleStatus;
}

/** `msgContent` 里取有限数值；缺失或非数值返回 undefined（日志里由 `-` 占位）。 */
function numberField(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

/**
 * 把一条指令映射为防闪回规格；无映射返回 `null`（保持旧行为）。
 *
 * 纯函数（只读 `def` 与传入的当前 `status`），便于 Node 侧静态核对契约。
 */
export function pendingSpecFor(def: CommandDef, status: VehicleStatus | null): PendingSpec | null {
  const id = def.id;
  if (id === 'trunk.open') {
    return { kind: 'readback', capability: 'mqttTrunk', field: 'instant.door.trunk_ajar_st', expected: 1 };
  }
  if (id === 'trunk.close') {
    return { kind: 'readback', capability: 'mqttTrunk', field: 'instant.door.trunk_ajar_st', expected: 0 };
  }

  const defrost = /^hvac\.defrost(Front|Rear)\.(on|off)$/.exec(id);
  if (defrost) {
    const on = defrost[2] === 'on';
    const field = 'instant.hvac.hvac_defrost';
    const prior = readNestedNumber(status, field);
    return {
      kind: 'readback',
      capability: 'defrost',
      field,
      expected: on ? 1 : 0,
      ...(prior === undefined ? {} : { prior }),
    };
  }

  const seat = /^seat\.(driver|passenger|leftRear|rightRear)\.(heat|vent)$/.exec(id);
  if (seat) {
    const zone = SEAT_ZONE_FIELD[seat[1]];
    const kind = seat[2];
    const field = `instant.seat.${zone}_seat_${kind === 'heat' ? 'heat' : 'ventilation'}`;
    const expected = typeof def.msgContent?.mode === 'number' ? def.msgContent.mode : undefined;
    if (expected === undefined) return null;
    const prior = readNestedNumber(status, field);
    return {
      kind: 'readback',
      capability: kind === 'heat' ? 'seatHeat' : 'seatWind',
      field,
      expected,
      ...(prior === undefined ? {} : { prior }),
    };
  }

  if (id === 'mirror.heatOn' || id === 'mirror.heatOff') {
    return { kind: 'receipt-only', capability: 'mirrorHeat' };
  }
  if (id === 'steering.heatOn' || id === 'steering.heatOff') {
    return { kind: 'receipt-only', capability: 'steeringHeat' };
  }

  // 门锁 / 窗 / 空调 / 极速 / 哨兵 / 闪灯等保持旧行为。
  return null;
}

/**
 * 某回读字段的 UI 乐观值（contracts.md `pendingField` 契约）。
 *
 * 同一 field 可能同时有多条 pending（例如前/后除霜共用 `hvac_defrost`），按 `issuedAt`
 * 取**最新**一条，避免命中旧指令（P2-3）。命中后复用 protocol 的 `displayValueFor`
 * （按 key 精确匹配该 entry），不再另写一套语义（P3-1）。
 */
export function pendingFieldValue(
  state: PendingState,
  field: string,
  readback: number | undefined,
): { value: number | undefined; pending: boolean } {
  let latest: PendingEntry | undefined;
  for (const entry of Object.values(state.entries)) {
    if (entry.field !== field || entry.expected === undefined) continue;
    if (!latest || entry.issuedAt >= latest.issuedAt) latest = entry;
  }
  if (!latest) return { value: readback, pending: false };
  const view = displayValueFor(state, latest.key, field, readback);
  return { value: view.value, pending: view.pending };
}

/**
 * 云控日志里的能力名（`cloudcmd` / `cloudack` / `cloudreject` / `clouddiff` 的 `cap=`）。
 *
 * 有防闪回规格的指令直接用规格里的能力名（保证四类行与 `clouddiff` 的 cap 一致）；
 * 其余旧指令按指令族归并，避免 `cap=-` 这种无法 grep 的空值。
 */
export function cloudCapabilityFor(def: CommandDef, spec: PendingSpec | null): string {
  if (spec) return spec.capability;
  const id = def.id;
  if (id.startsWith('door.')) return 'door';
  if (id.startsWith('window.')) return 'window';
  if (id === 'shade.open' || id === 'shade.close') return 'shade';
  if (id === 'hvac.temp') return 'hvacTemp';
  if (id.startsWith('hvac.')) return 'hvac';
  if (id.startsWith('light.')) return 'light';
  if (id.startsWith('sentinel.')) return 'sentinel';
  if (id === 'temp.park') return 'tempPark';
  return def.group;
}

/** 座椅指令的座区 `cmd_type`（`zone=` 日志字段）；非座椅指令返回 undefined。 */
export function commandZone(def: CommandDef): number | undefined {
  if (!/^seat\.(driver|passenger|leftRear|rightRear)\.(heat|vent)$/.test(def.id)) return undefined;
  return numberField(def.msgContent.cmd_type);
}

/** 从结果错误文案里还原车端/蓝牙回执码（`车辆返回 40101` / `BLE acknowledgement code: 163`）。 */
export function resultCode(error: string | undefined): number | undefined {
  if (!error) return undefined;
  const match = /BLE acknowledgement code:\s*(\d+)/.exec(error) ?? /车辆返回\s*(\d+)/.exec(error);
  return match ? Number(match[1]) : undefined;
}

/** Debug Seam 总开关（仅 `__DEV__` 下由 App 同步；Release 折叠无效）。 */
let debugSeamsEnabled = false;
export function setCommandRunnerDebugSeams(enabled: boolean): void {
  debugSeamsEnabled = enabled;
}

export function useBleConnected(): boolean {
  const [connected, setConnected] = useState(bleLink.uiState.connected);
  useEffect(() => bleLink.subscribe((state) => setConnected(state.connected)), []);
  return connected;
}

// ---- 按 vin 共享的进程级 store（P2-2 / P1-2）------------------------------------------
//
// 车控页、空调 Sheet、车身控制 Sheet、尾门确认抽屉各挂一个 `useCommandRunner(vehicle)`，
// 但它们操作的是同一辆车：pending / 反馈必须共享。这里按 vin 建一份模块级 store，组件
// 通过 `useSyncExternalStore` 订阅同一份快照；定时器（3 秒回收 / 55 秒超时 / 8·30·56 秒
// 延迟回读 / Debug Seam 回读）也挂在 store 上，切车与断连时统一清掉。

export interface CommandRunnerSnapshot {
  states: Record<string, CommandOutcome>;
  feedback: CommandFeedback | null;
  pending: PendingState;
}

interface RunnerStore {
  vin: string;
  /** 真实车辆（下发用；Debug Seam 只改界面能力判定，绝不换这里）。 */
  vehicle: Vehicle | null;
  states: Record<string, CommandOutcome>;
  feedback: CommandFeedback | null;
  pending: PendingState;
  snapshot: CommandRunnerSnapshot;
  listeners: Set<() => void>;
  /** 反馈条的自动消失计时器（一次只有一条反馈，所以只需一个）。 */
  feedbackTimer: ReturnType<typeof setTimeout> | null;
  /** 每条指令键帽视觉态的回收计时器（失败 8 s / 其它 3 s），按 commandId 分开计时。 */
  stateTimers: Map<string, ReturnType<typeof setTimeout>>;
  tickTimer: ReturnType<typeof setTimeout> | null;
  delayedTimers: Array<ReturnType<typeof setTimeout>>;
  debugTimers: Array<ReturnType<typeof setTimeout>>;
  wired: boolean;
  subscribe: (listener: () => void) => () => void;
  getSnapshot: () => CommandRunnerSnapshot;
}

const stores = new Map<string, RunnerStore>();
/** 最近一次有组件挂载的 vin：切车（vin 变化）时用它找回旧车 store 做 reset。 */
let activeVin: string | null = null;
/** 进程级单调递增的反馈序号（不按 vin 分，报告/日志只需唯一性）。 */
let feedbackSeq = 0;

function emit(store: RunnerStore): void {
  store.snapshot = { states: store.states, feedback: store.feedback, pending: store.pending };
  for (const listener of [...store.listeners]) listener();
}

function clearStoreTimers(store: RunnerStore): void {
  for (const timer of store.delayedTimers) clearTimeout(timer);
  store.delayedTimers = [];
  for (const timer of store.debugTimers) clearTimeout(timer);
  store.debugTimers = [];
  if (store.feedbackTimer) {
    clearTimeout(store.feedbackTimer);
    store.feedbackTimer = null;
  }
  for (const timer of store.stateTimers.values()) clearTimeout(timer);
  store.stateTimers.clear();
  if (store.tickTimer) {
    clearTimeout(store.tickTimer);
    store.tickTimer = null;
  }
}

/** 清空 pending / 视觉态并撤掉所有定时器（断连、切车）。 */
function resetStore(store: RunnerStore): void {
  const { state } = reducePending(store.pending, { type: 'reset' });
  store.pending = state;
  clearStoreTimers(store);
  store.states = {};
  store.feedback = null;
  emit(store);
}

/** 取消某条指令的键帽回收计时（再次点击 / 新结果落地时调）。 */
function cancelStateTimer(store: RunnerStore, id: string): void {
  const timer = store.stateTimers.get(id);
  if (!timer) return;
  clearTimeout(timer);
  store.stateTimers.delete(id);
}

/**
 * 给指令键帽安排自动恢复常态：失败 8 秒、成功/未确认 3 秒。
 *
 * 计时器按 commandId 各存一份，不再用「最后一条指令的单一计时器」：后者在两条指令
 * 相隔不到 3 秒时会把前一条的 failed 状态永久留在键帽上。
 */
function scheduleStateIdle(store: RunnerStore, id: string, outcome: CommandOutcome): void {
  cancelStateTimer(store, id);
  const holdMs = keycapHoldMs(outcome);
  const timer = setTimeout(() => {
    store.stateTimers.delete(id);
    // 期间已被新结果覆盖（例如又点了一次）就不动它，交给新的计时器。
    if (store.states[id] !== outcome) return;
    store.states = { ...store.states, [id]: 'idle' };
    emit(store);
  }, holdMs);
  store.stateTimers.set(id, timer);
}

function setStoreState(store: RunnerStore, id: string, outcome: CommandOutcome): void {
  store.states = { ...store.states, [id]: outcome };
  // pending 由 pending reducer 自己结算；idle 不需要再回收。
  if (outcome === 'pending' || outcome === 'idle') cancelStateTimer(store, id);
  else scheduleStateIdle(store, id, outcome);
  emit(store);
}

/**
 * 立即清掉某条指令的键帽失败态（再次点击该键帽时用；不动其它指令）。
 *
 * 尾门键帽只弹确认抽屉、不走 `runCommand`（不置 pending），所以必须显式调本函数，
 * 否则「再次点击该键帽立即清除失败」在尾门键帽上不成立。
 */
function clearFailedState(store: RunnerStore, id: string): void {
  if (store.states[id] !== 'failed') return;
  cancelStateTimer(store, id);
  store.states = { ...store.states, [id]: 'idle' };
  emit(store);
}

/**
 * 落一条反馈并安排自动消失。
 *
 * 失败/拒收停 8 秒、其余停 3 秒。计时回调**必须**比对 `id`：期间来了新反馈时旧计时器
 * 仍会跑，不比对就会把新提示误清。
 */
function setStoreFeedback(
  store: RunnerStore,
  feedback: Omit<CommandFeedback, 'id'> | null,
): void {
  if (store.feedbackTimer) {
    clearTimeout(store.feedbackTimer);
    store.feedbackTimer = null;
  }
  if (!feedback) {
    store.feedback = null;
    emit(store);
    return;
  }
  // A 指令失败被 B 的提示顶掉时，A 的键帽失败态就没有提示条可点关闭了：这里把被覆盖的
  // 那条 failed 键帽一并清掉，避免「键帽还红着、提示条已换成别的」。
  const previous = store.feedback;
  if (
    previous?.kind === 'failed' &&
    previous.commandId &&
    previous.commandId !== feedback.commandId &&
    store.states[previous.commandId] === 'failed'
  ) {
    cancelStateTimer(store, previous.commandId);
    store.states = { ...store.states, [previous.commandId]: 'idle' };
  }
  feedbackSeq += 1;
  const entry: CommandFeedback = { ...feedback, id: feedbackSeq };
  store.feedback = entry;
  emit(store);
  const holdMs = feedbackHoldMs(entry.kind);
  store.feedbackTimer = setTimeout(() => {
    store.feedbackTimer = null;
    // 硬要求：只清「还是这条」的提示——期间可能已来了新反馈。
    if (!isCurrentFeedback(store.feedback, entry.id)) return;
    dismissStoreFeedback(store, entry.id);
  }, holdMs);
}

/**
 * 关掉一条反馈（手动点掉或计时到点）。`id` 不传表示「关当前这条」。
 *
 * 手动关掉失败提示条时，它对应的键帽失败态必须立刻一起回常态——否则用户点了
 * 「关闭」，键帽还红着 8 秒，两个载体自相矛盾。
 */
function dismissStoreFeedback(store: RunnerStore, id?: number): void {
  const current = store.feedback;
  if (!current) return;
  if (id !== undefined && current.id !== id) return;
  if (store.feedbackTimer) {
    clearTimeout(store.feedbackTimer);
    store.feedbackTimer = null;
  }
  store.feedback = null;
  if (current.kind === 'failed' && current.commandId && store.states[current.commandId] === 'failed') {
    cancelStateTimer(store, current.commandId);
    store.states = { ...store.states, [current.commandId]: 'idle' };
  }
  emit(store);
}

/** 把 reducer 产出的迁移落到 UI（状态 + 反馈 + 按态回收），并补 clouddiff 日志。 */
function applyTransitions(store: RunnerStore, transitions: PendingTransition[]): void {
  if (!transitions.length) return;
  let last: Omit<CommandFeedback, 'id'> | null = null;
  for (const t of transitions) {
    const outcome: CommandOutcome =
      t.outcome === 'confirmed' ? 'success' : t.outcome === 'failed' ? 'failed' : 'unconfirmed';
    store.states = { ...store.states, [t.commandId]: outcome };
    scheduleStateIdle(store, t.commandId, outcome);
    const label = DEFS[t.commandId]?.label;
    last = {
      kind: outcome,
      text: label ? `${label} · ${t.text}` : t.text,
      commandId: t.commandId,
    };
    // P0-1：回读档位与期望不一致（例如期望 2 档、车端实际 3 档）时记 clouddiff，
    // 便于社区按字段纠偏（Spec §1.3 第 4 条 / Key Scenario 4）。
    if (t.diff) {
      diagCloudDiff({
        capability: t.capability,
        commandId: t.commandId,
        field: t.diff.field,
        expect: t.diff.expect,
        read: t.diff.read,
        elapsedSec: t.diff.elapsedSec,
      });
    }
  }
  if (last) setStoreFeedback(store, last);
  else emit(store);
}

/** 到最近一个 pendingUntil 时派发 tick，逐条结算超时。 */
function scheduleTick(store: RunnerStore): void {
  if (store.tickTimer) {
    clearTimeout(store.tickTimer);
    store.tickTimer = null;
  }
  const entries = Object.values(store.pending.entries);
  if (!entries.length) return;
  const soonest = Math.min(...entries.map((entry) => entry.pendingUntil));
  const delay = Math.max(0, soonest - Date.now());
  store.tickTimer = setTimeout(() => {
    store.tickTimer = null;
    applyEvent(store, { type: 'tick', now: Date.now() });
  }, delay);
}

/** 派发一个 reducer 事件并处理副作用。 */
function applyEvent(store: RunnerStore, event: PendingEvent): void {
  const { state, transitions } = reducePending(store.pending, event);
  store.pending = state;
  emit(store);
  applyTransitions(store, transitions);
  scheduleTick(store);
}

function clearDelayedTimers(store: RunnerStore): void {
  for (const timer of store.delayedTimers) clearTimeout(timer);
  store.delayedTimers = [];
}

/** 延迟主动回读：8s / 30s / 56s 三次，弥补车端慢推送。 */
function scheduleDelayedReads(store: RunnerStore): void {
  clearDelayedTimers(store);
  for (const ms of DELAYED_READS_MS) {
    const timer = setTimeout(() => {
      carLink.readStatus().catch(() => {});
    }, ms);
    store.delayedTimers.push(timer);
  }
}

/**
 * 本次下发实际走的是哪条通道（`cloudcmd` 的 `src=` 字段）。
 *
 * `sendVehicleCommand` 只回结果、不回传所选分支，这里按与路由同源的判据还原：
 * - 蓝牙数字钥匙总开关关闭 → 云端；
 * - 闪灯且车型不支持蓝牙寻车 → 云端（路由直走云端）；
 * - 指令没有 BLE 命令码（云端专属：除霜 / 座椅 / 后视镜 / 方向盘等）→ 云端；
 * - 其余蓝牙可执行指令在「链路已连接或材料已就绪」时判为 ble，否则云端。
 */
function commandSource(def: CommandDef, vehicle: Vehicle): 'ble' | 'cloud' {
  if (!effectiveBleEnabled(vehicle)) return 'cloud';
  if (def.id === 'light.flash' && !bleFindCarViaBle(vehicle.vehicleTypeCode)) return 'cloud';
  const bleCapable =
    bleV2CommandCode(def.id) !== undefined ||
    ((def.id === 'trunk.open' || def.id === 'trunk.close') && bleTrunkSupported(vehicle.vehicleTypeCode));
  if (!bleCapable) return 'cloud';
  return bleLink.uiState.connected || bleLink.contextState.kind === 'ready' ? 'ble' : 'cloud';
}

/**
 * 一次下发的结果落 `cloudcmd` / `cloudack` /（失败时）`cloudreject` 三类云控观察行（P0-1）。
 *
 * 必须在 `sendVehicleCommand` 返回后调用：`msgId` 由 carLink 在组帧时生成，只有返回后
 * 才拿得到，写进 `cloudcmd` 的 `ref=` 才能与 `cloudack` 的 `ref=` 对上（同一短哈希）。
 */
function logCloudOutcome(
  vehicle: Vehicle | null,
  def: CommandDef,
  spec: PendingSpec | null,
  result: { ok: boolean; msgId: string; error?: string; unconfirmed?: boolean },
  startedAt: number,
): void {
  const capability = cloudCapabilityFor(def, spec);
  const msgId = result.msgId || undefined;
  const cmdType = numberField(def.msgContent.cmd_type);
  const cmdValueRaw = def.msgContent.cmd_value;
  const cmdValue =
    typeof cmdValueRaw === 'number' || typeof cmdValueRaw === 'string' ? cmdValueRaw : undefined;
  const mode = numberField(def.msgContent.mode);
  const zone = commandZone(def);
  diagCloudCommand({
    capability,
    commandId: def.id,
    serviceType: def.serviceType,
    ...(cmdType !== undefined ? { cmdType } : {}),
    ...(cmdValue !== undefined ? { cmdValue } : {}),
    ...(mode !== undefined ? { mode } : {}),
    ...(zone !== undefined ? { zone } : {}),
    source: vehicle ? commandSource(def, vehicle) : 'cloud',
    ...(msgId ? { msgId } : {}),
  });
  const code = resultCode(result.error);
  diagCloudAck({
    capability,
    commandId: def.id,
    ...(msgId ? { msgId } : {}),
    ...(code !== undefined ? { code } : {}),
    ok: result.ok,
    elapsedMs: Math.max(0, Date.now() - startedAt),
  });
  if (!result.ok) {
    diagCloudReject({
      capability,
      commandId: def.id,
      ...(code !== undefined ? { code } : {}),
      ...(result.error ? { message: result.error } : {}),
    });
  }
}

/** 每 vin 只接一次 carLink 订阅：状态推送喂 reducer，断连清 pending 与延迟定时器。 */
function wireStore(store: RunnerStore): void {
  if (store.wired) return;
  store.wired = true;
  // 断连（offline / idle）：reset pending 并清掉 8/30/56 秒延迟回读与超时定时器
  // （Spec §1.3 第 6 条：切车或断连时 reset 全部 pending 并取消延迟 readStatus 定时器）。
  carLink.subscribe((link) => {
    if (link === 'offline' || link === 'idle') resetStore(store);
  });
  // 订阅车端状态推送：喂给 reducer 判定回读是否匹配。
  carLink.subscribeStatus((status) => {
    applyEvent(store, { type: 'status', status, now: Date.now() });
  });
}

function createStore(vin: string): RunnerStore {
  const pending = createPendingState();
  const store: RunnerStore = {
    vin,
    vehicle: null,
    states: {},
    feedback: null,
    pending,
    snapshot: { states: {}, feedback: null, pending },
    listeners: new Set(),
    feedbackTimer: null,
    stateTimers: new Map(),
    tickTimer: null,
    delayedTimers: [],
    debugTimers: [],
    wired: false,
    subscribe: (listener) => {
      store.listeners.add(listener);
      return () => {
        store.listeners.delete(listener);
      };
    },
    getSnapshot: () => store.snapshot,
  };
  wireStore(store);
  return store;
}

function storeFor(vehicle: Vehicle): RunnerStore {
  let store = stores.get(vehicle.vin);
  if (!store) {
    store = createStore(vehicle.vin);
    stores.set(vehicle.vin, store);
  }
  // 真实下发永远用真实 vehicle（绝不换成模拟车型代号）。
  store.vehicle = vehicle;
  return store;
}

/**
 * 三代蓝牙实验模式 best-effort 尝试（Issue #22 · WP-B）。
 *
 * 门禁顺序（默认关闭路径零 V3 调用）：
 * 1) 车型必须可见三代实验开关（`bleKeyVersion===3`）；
 * 2) 本车 `expV3` 开关必须为 ON；开关 OFF 时触发内存材料擦除（立即切回纯云端）；
 * 3) `v3ControlSupported` 为真（DS/GB 只做只读取证，绝不发 RKE）。
 * 任一不满足直接返回 false 走既有云端链路；V3 失败/超时已在 runtime 内即时断开，
 * 这里无条件回退云端。
 */
async function tryV3Experiment(vehicle: Vehicle, def: CommandDef): Promise<boolean> {
  if (!experimentalV3Visible(vehicle.vehicleTypeCode)) return false;
  let flag: string | null = null;
  try {
    flag = await native.storageGet(expV3Key(vehicle.vin));
  } catch {
    flag = null;
  }
  if (!parseExpEnabled(flag)) {
    // 三代实验开关 OFF：仅当本进程曾进入过 expV3=true（可能有在内存材料）才擦除一次；
    // 默认从未开启过的路径零 import、零 clearBleDiag。
    if (v3PathEverEntered) {
      v3PathEverEntered = false;
      void import('../core/ble-v3-memory')
        .then((mod) => mod.resetV3Materials('exp_v3_off'))
        .catch(() => {});
    }
    return false;
  }
  v3PathEverEntered = true;
  const call = (path: string, body?: unknown): Promise<unknown> => sessionStore.call(path, body);
  const hash = (value: string): string => redactor.hash(value);
  if (!v3ControlSupported(vehicle.vehicleTypeCode)) {
    // R2：DS/GB 等官方标注不支持车控的三代代号只做只读凭证/拓扑取证，绝不发 RKE。
    void import('../core/ble-v3-runtime')
      .then((runtime) =>
        runtime.runV3ReadOnlyCollection({
          vin: vehicle.vin,
          typeCode: vehicle.vehicleTypeCode,
          call,
          hash,
        }),
      )
      .catch(() => {});
    return false;
  }
  try {
    const runtime = await import('../core/ble-v3-runtime');
    const result = await runtime.tryV3BestEffortControl({
      vin: vehicle.vin,
      typeCode: vehicle.vehicleTypeCode,
      commandId: def.id,
      call,
      hash,
    });
    bleLink.logUserAction(
      `command ${def.id} v3 ok=${result.ok}${result.fallbackReason ? ` fallback=${result.fallbackReason}` : ''}`,
    );
    return result.ok;
  } catch {
    return false;
  }
}

/** 下发一条指令；Debug Seam 命中时走模拟回执/回读（仅 UX 验收，不写真实云控日志）。 */
async function runCommand(store: RunnerStore, def: CommandDef): Promise<CommandOutcome> {
  const vehicle = store.vehicle;
  if (!vehicle) return 'failed';
  const spec = pendingSpecFor(def, carLink.status);
  const sim: DebugCommandSim | null = __DEV__ && debugSeamsEnabled ? debugSimFor(def.id) : null;

  // ── Debug Seam：跳过真实下发，按 sim 生成回执/回读（仅 UX 验收）──
  if (sim) {
    setStoreState(store, def.id, 'pending');
    bleLink.logUserAction(`command ${def.id} tap (debug sim)`);
    if (!spec) {
      if (sim.receipt === 'reject') {
        setStoreState(store, def.id, 'failed');
        const debugCode = sim.code !== undefined ? `车辆返回 ${sim.code}：` : '';
        setStoreFeedback(store, {
          kind: 'failed',
          text: `${def.label} · ${debugCode}${sim.msg ?? '指令被车辆拒绝（调试模拟）'}`,
          commandId: def.id,
        });
        return 'failed';
      }
      setStoreState(store, def.id, 'success');
      setStoreFeedback(store, { kind: 'success', text: `${def.label} · 已下发（调试模拟）` });
      return 'success';
    }

    const now = Date.now();
    const entry: PendingEntry = {
      key: def.id,
      commandId: def.id,
      capability: spec.capability,
      kind: spec.kind,
      ...(spec.field ? { field: spec.field } : {}),
      ...(spec.expected !== undefined ? { expected: spec.expected } : {}),
      ...(spec.prior !== undefined ? { prior: spec.prior } : {}),
      issuedAt: now,
      pendingUntil: now + PENDING_WINDOW_MS,
    };
    applyEvent(store, { type: 'issued', entry });
    if (sim.receipt === 'reject') {
      applyEvent(store, {
        type: 'receipt',
        key: def.id,
        ok: false,
        code: sim.code,
        msg:
          sim.msg ??
          `指令被车辆拒绝（调试模拟${sim.code !== undefined ? ` code=${sim.code}` : ''}）`,
        now: Date.now(),
      });
      return 'failed';
    }
    applyEvent(store, { type: 'receipt', key: def.id, ok: true, now: Date.now() });
    if (!store.pending.entries[def.id]) return 'success'; // receipt-only 已在回执结算
    if (sim.noChange) return 'pending'; // 永不匹配，交由 55s 超时结算
    if (sim.readbackValue !== undefined && spec.field) {
      const timer = setTimeout(() => {
        applyEvent(store, {
          type: 'status',
          status: statusWithField(spec.field as string, sim.readbackValue as number),
          now: Date.now(),
        });
      }, sim.readbackDelayMs ?? 1000);
      store.debugTimers.push(timer);
    }
    return 'pending';
  }

  // 理论车型不常驻建连：只要数字钥匙材料已就绪，就允许触发，由 executePreparedV2
  // 走一次性连接（BleSession finally 必断），不能因为未持常驻连接就把尾门挡死。
  // P3-3：`BLE_ONLY_V2_COMMAND_IDS` 当前为空（尾门已改走云端载荷），本守卫恒为 false，
  // 保留作未来「纯蓝牙指令」的防御门，行为不变。
  if (isBleOnlyCommand(def.id) && !bleLink.uiState.connected && bleLink.contextState.kind !== 'ready') {
    const text = !effectiveBleEnabled(vehicle)
      ? '蓝牙钥匙已关闭，该指令需开启蓝牙钥匙后靠近车辆操作'
      : '蓝牙未连接，该指令需要靠近车辆操作';
    setStoreFeedback(store, { kind: 'failed', text, commandId: def.id });
    setStoreState(store, def.id, 'failed');
    return 'failed';
  }

  bleLink.logUserAction(`command ${def.id} tap`);
  // 先将按钮置 pending：V3 best-effort 最坏约 8s（3s 建连 + 5s 总超时），期间必须有反馈。
  setStoreState(store, def.id, 'pending');
  // 三代蓝牙实验模式（默认关闭）：仅 V3 映射指令或本进程曾进入过 expV3=true 时才尝试，
  // 普通空调/座椅等点击绝不进 tryV3Experiment（默认关闭路径零 import、零 clearBleDiag）。
  const v3Applicable = v3PathEverEntered || V3_MAPPED_COMMAND_IDS.has(def.id);
  const v3Ok = v3Applicable ? await tryV3Experiment(vehicle, def) : false;
  const startedAt = Date.now();

  // ── 无防闪回映射：保持旧行为 ──
  if (!spec) {
    const result = v3Ok
      ? { ok: true, msgId: '', unconfirmed: false }
      : await sendVehicleCommand(vehicle, def, {
          send: (command) => carLink.send(command),
          executePreparedV2: (vin, code) => bleLink.executePreparedV2(vin, code),
        });
    // P2-10：V3 蓝牙控车成功时并未走云端，不写虚假 cloudcmd/cloudack。
    if (!v3Ok) logCloudOutcome(vehicle, def, null, result, startedAt);
    bleLink.logUserAction(
      `command ${def.id} result ok=${result.ok}${result.error ? ` err=${result.error}` : ''}`,
    );

    const outcome: CommandOutcome = result.ok
      ? 'success'
      : result.unconfirmed
        ? 'unconfirmed'
        : 'failed';
    setStoreState(store, def.id, outcome);
    setStoreFeedback(store, {
      kind: outcome === 'success' ? 'success' : outcome === 'unconfirmed' ? 'unconfirmed' : 'failed',
      text: result.ok
        ? `${def.label} · 已下发`
        : result.unconfirmed
          ? `${def.label} · 已下发但未确认`
          : `${def.label} · ${result.error ?? '下发失败'}`,
      commandId: def.id,
    });

    carLink.readStatus().catch(() => {});
    const timer = setTimeout(() => {
      carLink.readStatus().catch(() => {});
    }, 6000);
    store.delayedTimers.push(timer);
    return outcome;
  }

  // ── 有防闪回映射：issued → receipt，readback 期间保持 pending ──
  const now = Date.now();
  const entry: PendingEntry = {
    key: def.id,
    commandId: def.id,
    capability: spec.capability,
    kind: spec.kind,
    ...(spec.field ? { field: spec.field } : {}),
    ...(spec.expected !== undefined ? { expected: spec.expected } : {}),
    ...(spec.prior !== undefined ? { prior: spec.prior } : {}),
    issuedAt: now,
    pendingUntil: now + PENDING_WINDOW_MS,
  };
  applyEvent(store, { type: 'issued', entry });
  scheduleDelayedReads(store);

  const result = v3Ok
    ? { ok: true, msgId: '', unconfirmed: false }
    : await sendVehicleCommand(vehicle, def, {
        send: (command) => carLink.send(command),
        executePreparedV2: (vin, code) => bleLink.executePreparedV2(vin, code),
      });
  // P2-10：V3 蓝牙控车成功时并未走云端，不写虚假 cloudcmd/cloudack。
  if (!v3Ok) logCloudOutcome(vehicle, def, spec, result, startedAt);
  bleLink.logUserAction(
    `command ${def.id} result ok=${result.ok}${result.error ? ` err=${result.error}` : ''}`,
  );
  const accepted = result.ok || result.unconfirmed === true;
  applyEvent(store, {
    type: 'receipt',
    key: def.id,
    ok: accepted,
    ...(accepted ? {} : { msg: result.error }),
    now: Date.now(),
  });
  if (!accepted) return 'failed';
  // receipt-only 已在回执结算并移除 pending；有回读的仍在等状态。
  if (!store.pending.entries[def.id]) return 'success';
  return 'pending';
}

/**
 * 调温：把「算下一档 + 下发 + 3 秒反馈」收敛到一处，车控页与空调 Sheet 共用，
 * 避免两边各写一套超时与乐观值逻辑后漂移。
 *
 * 成功时返回实际下发的目标温度；**失败返回 null**：调用方据此清掉乐观值，改回
 * 展示远端真实温度——否则未生效的目标温度会一直留在控件上。
 */
async function changeTempCommand(
  store: RunnerStore,
  base: number,
  delta: number,
): Promise<number | null> {
  const next = Math.min(TEMP_MAX, Math.max(TEMP_MIN, Math.round(base) + delta));
  const def = temperatureCommand(next);
  const startedAt = Date.now();
  setStoreState(store, def.id, 'pending');
  try {
    const result = await carLink.send(def);
    logCloudOutcome(store.vehicle, def, null, result, startedAt);
    setStoreState(store, def.id, result.ok ? 'success' : 'failed');
    setStoreFeedback(store, {
      kind: result.ok ? 'success' : 'failed',
      text: result.ok ? `目标温度 ${next}°C · 已下发` : `目标温度 ${next}°C · ${result.error ?? '下发失败'}`,
      commandId: def.id,
    });
    carLink.readStatus().catch(() => {});
    return result.ok ? next : null;
  } catch (error) {
    setStoreState(store, def.id, 'failed');
    setStoreFeedback(store, {
      kind: 'failed',
      text: error instanceof Error ? error.message : '温度下发失败',
      commandId: def.id,
    });
    return null;
  }
}

export function useCommandRunner(vehicle: Vehicle) {
  const store = storeFor(vehicle);
  const snapshot = useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot);

  // 切车（vin 变化）：旧车的 pending / 定时器 / 视觉态一并清掉，绝不把旧车的乐观态带到新车上。
  useEffect(() => {
    if (activeVin !== null && activeVin !== vehicle.vin) {
      const previous = stores.get(activeVin);
      if (previous) resetStore(previous);
      // 切车擦除：三代内存材料与进行中会话随切车立即清零（4 处擦除之一）。
      void import('../core/ble-v3-memory')
        .then((mod) => mod.resetV3Materials('vehicle_changed'))
        .catch(() => {});
    }
    activeVin = vehicle.vin;
  }, [vehicle.vin]);

  const run = useCallback((def: CommandDef): Promise<CommandOutcome> => runCommand(store, def), [store]);

  const runId = useCallback(
    (id: string): Promise<CommandOutcome> | null => {
      const def = DEFS[id];
      if (!def) return null;
      return runCommand(store, def);
    },
    [store],
  );

  const changeTemp = useCallback(
    (base: number, delta: number): Promise<number | null> => changeTempCommand(store, base, delta),
    [store],
  );

  const stateOf = useCallback(
    (id: string): CommandOutcome => {
      const pending = Object.values(snapshot.pending.entries).some(
        (entry) => entry.commandId === id || entry.key === id,
      );
      if (pending) return 'pending';
      return snapshot.states[id] ?? 'idle';
    },
    [snapshot],
  );

  /**
   * UI 乐观值：某回读字段有 pending 时返回期望值并标记 pending，否则回退真实回读。
   * 契约见 `contracts.md`：`{ value, pending }`；同 field 多条 pending 取 `issuedAt` 最新者。
   */
  const pendingField = useCallback(
    (field: string, readback: number | undefined): { value: number | undefined; pending: boolean } =>
      pendingFieldValue(snapshot.pending, field, readback),
    [snapshot],
  );

  const setFeedback = useCallback(
    (feedback: Omit<CommandFeedback, 'id'> | null): void => setStoreFeedback(store, feedback),
    [store],
  );

  /**
   * 手动关掉反馈条（点/轻点底栏提示，或远程启动条自己的关闭按钮）。
   * 传 id 时只关「还是这条」的那一条，避免关闭动作误杀刚来的新提示。
   */
  const dismissFeedback = useCallback(
    (id?: number): void => dismissStoreFeedback(store, id),
    [store],
  );

  /** 再次点击某键帽时清掉它的失败态（尾门确认抽屉等不走 runCommand 的路径要用）。 */
  const clearFailed = useCallback((id: string): void => clearFailedState(store, id), [store]);

  return {
    run,
    runId,
    changeTemp,
    stateOf,
    feedback: snapshot.feedback,
    setFeedback,
    dismissFeedback,
    clearFailed,
    pendingField,
  };
}
