/**
 * 通用防闪回与状态确认纯函数状态机（Spec §1.3）。
 *
 * 车端状态上报可能滞后 7–50 秒。有状态回读的云端指令下发后，界面进入「已下发·待确认」
 * 乐观态；窗口内旧状态推送不得把控件冲回旧值，直到读回匹配（确认生效）、回执拒收
 * （回滚并提示）或 55 秒超时（清除乐观态并诚实提示未检测到变化）。
 *
 * 无回读字段（方向盘/后视镜）与共用字段（前/后除霜，发令前已等于期望值）只按回执
 * 语义处理，不等待也不伪造常驻状态。
 *
 * 这里只依赖纯数据（`VehicleStatus` 仅作类型），node 下可直接加载测试；RN 侧的
 * 定时器、日志与 UI 接线由调用方负责。
 */
import type { VehicleStatus } from './vehicles.ts';

/** 乐观态最长保持窗口（毫秒）；覆盖车端 7–50 秒慢上报。 */
export const PENDING_WINDOW_MS = 55_000;
/** 下发后延迟主动回读的时刻（毫秒，相对下发时刻）。 */
export const DELAYED_READS_MS = [8_000, 30_000, 56_000] as const;

const CONFIRMED_TEXT = '已确认生效';
const UNCONFIRMED_TEXT = '指令已下发，但未检测到状态变化，可导出日志反馈';
const RECEIPT_ONLY_TEXT = '指令已下发（无状态回读）';
const DEFROST_SHARED_TEXT = '指令已下发（共用状态位，仅回执确认）';
const DEFAULT_REJECT_TEXT = '指令被车辆拒绝，请稍后重试';

/** 前/后除霜共用的状态字段。 */
const DEFROST_SHARED_FIELD = 'instant.hvac.hvac_defrost';

export type PendingKind = 'readback' | 'receipt-only';

export interface PendingEntry {
  /** 唯一键：commandId 或 `seat.<zone>.<heat|vent>` / `hvac.defrostFront` / `trunk.open` 等。 */
  key: string;
  commandId: string;
  /** 能力名，用于日志。 */
  capability: string;
  kind: PendingKind;
  /** 回读字段路径，如 `instant.seat.driver_seat_heat`。 */
  field?: string;
  /** 期望值（0/1 或 0–3 档）。 */
  expected?: number;
  /** 下发前已知值；除霜共用字段据此判定是否降级为纯回执语义。 */
  prior?: number;
  issuedAt: number;
  /** issuedAt + PENDING_WINDOW_MS。 */
  pendingUntil: number;
}

export interface PendingState {
  entries: Record<string, PendingEntry>;
}

export type PendingOutcome = 'confirmed' | 'unconfirmed' | 'failed';

export interface PendingTransition {
  key: string;
  commandId: string;
  capability: string;
  outcome: PendingOutcome;
  text: string;
  diff?: { field: string; expect: number; read: number; elapsedSec: number };
}

export type PendingEvent =
  | { type: 'issued'; entry: PendingEntry }
  | { type: 'receipt'; key: string; ok: boolean; code?: number; msg?: string; now: number }
  | { type: 'status'; status: VehicleStatus; now: number }
  | { type: 'tick'; now: number }
  | { type: 'reset' };

export function createPendingState(): PendingState {
  return { entries: {} };
}

/**
 * 是否按「纯回执」结算：
 * - 调用方显式标记的 `receipt-only`（方向盘/后视镜等无回读字段）；
 * - 前/后除霜共用 `hvac_defrost`，且发令前字段值已等于期望值（状态位无法区分本次动作）。
 */
function isReceiptOnly(entry: PendingEntry): boolean {
  if (entry.kind === 'receipt-only') return true;
  return (
    entry.field === DEFROST_SHARED_FIELD &&
    entry.prior !== undefined &&
    entry.expected !== undefined &&
    entry.prior === entry.expected
  );
}

/** 按点路径取数值；任一层缺失或非数值返回 undefined。 */
function readNestedNumber(status: unknown, field: string): number | undefined {
  let cur: unknown = status;
  for (const segment of field.split('.')) {
    if (cur === null || typeof cur !== 'object') return undefined;
    cur = (cur as Record<string, unknown>)[segment];
  }
  return typeof cur === 'number' ? cur : undefined;
}

function toTransition(
  entry: PendingEntry,
  outcome: PendingOutcome,
  text: string,
  diff?: PendingTransition['diff'],
): PendingTransition {
  return {
    key: entry.key,
    commandId: entry.commandId,
    capability: entry.capability,
    outcome,
    text,
    ...(diff ? { diff } : {}),
  };
}

function cloneState(state: PendingState): PendingState {
  return { entries: { ...state.entries } };
}

export function reducePending(
  state: PendingState,
  event: PendingEvent,
): { state: PendingState; transitions: PendingTransition[] } {
  const transitions: PendingTransition[] = [];

  switch (event.type) {
    case 'issued':
      // 同 key 已存在则覆盖：新指令取代旧 pending。
      return {
        state: { entries: { ...state.entries, [event.entry.key]: { ...event.entry } } },
        transitions,
      };

    case 'reset':
      return { state: createPendingState(), transitions };

    case 'receipt': {
      const entry = state.entries[event.key];
      if (!entry) return { state: cloneState(state), transitions };

      if (!event.ok) {
        const entries = { ...state.entries };
        delete entries[event.key];
        const text = event.msg && event.msg.trim() ? event.msg : DEFAULT_REJECT_TEXT;
        transitions.push(toTransition(entry, 'failed', text));
        return { state: { entries }, transitions };
      }

      if (isReceiptOnly(entry)) {
        const entries = { ...state.entries };
        delete entries[event.key];
        const text = entry.kind === 'receipt-only' ? RECEIPT_ONLY_TEXT : DEFROST_SHARED_TEXT;
        transitions.push(toTransition(entry, 'confirmed', text));
        return { state: { entries }, transitions };
      }

      // 有回读字段：回执只代表受理，继续等状态回读或超时。
      return { state: cloneState(state), transitions };
    }

    case 'status': {
      const entries = { ...state.entries };
      for (const entry of Object.values(state.entries)) {
        if (entry.kind !== 'readback') continue;
        if (isReceiptOnly(entry)) continue;
        if (!entry.field || entry.expected === undefined) continue;

        const read = readNestedNumber(event.status, entry.field);
        if (read === undefined) continue;

        // 期望关：必须回读 ===0；期望开：回读 >0 即确认（兼容 0–3 档位与 0/1 布尔）。
        const matched = entry.expected === 0 ? read === 0 : read > 0;
        if (!matched) continue;

        delete entries[entry.key];
        const diff =
          entry.expected > 0 && read !== entry.expected
            ? {
                field: entry.field,
                expect: entry.expected,
                read,
                elapsedSec: Math.max(0, Math.round((event.now - entry.issuedAt) / 1000)),
              }
            : undefined;
        transitions.push(toTransition(entry, 'confirmed', CONFIRMED_TEXT, diff));
      }
      return { state: { entries }, transitions };
    }

    case 'tick': {
      const entries = { ...state.entries };
      for (const entry of Object.values(state.entries)) {
        if (event.now < entry.pendingUntil) continue;
        delete entries[entry.key];
        transitions.push(toTransition(entry, 'unconfirmed', UNCONFIRMED_TEXT));
      }
      return { state: { entries }, transitions };
    }
  }
}

export function displayValueFor(
  state: PendingState,
  key: string,
  field: string,
  readback: number | undefined,
): { value: number | undefined; pending: boolean; expected?: number } {
  const entry = state.entries[key];
  if (entry && entry.field === field && entry.expected !== undefined) {
    return { value: entry.expected, pending: true, expected: entry.expected };
  }
  return { value: readback, pending: false };
}
