/**
 * 第二梯队低频车况轮询器（Issue #77 / T3a）。
 *
 * 纯函数 + 可注入时钟/读取器/任务门控，供 Headless/runtime 在后台按 15 / 30 / 60 分钟档位
 * 复用 `carLink.readStatus()` 拉取 `VehicleStatus` 并做白名单快照 diff：
 * - 首次拉取仅建立基线，绝不产出变化事件（防误触）；支持 initialState/onStateChange 跨冷启动恢复；
 * - 仅比较 `SCHEDULE_POLLABLE_VEHICLE_FIELDS` 的 18 个云端可轮询字段，非白名单字段
 *   （如 `vehicle.online` / `vehicle.pileConnected`）与缺失态不触发伪变化；
 * - 最小间隔节流（至少 15 分钟）+ 连续失败指数退避（带上限，成功后清零）；
 * - 无启用轮询任务时跳过且不发请求，并清空基线避免旧快照误触；
 * - 绝不导入会话模块，也不触发任何隐式 AT/RT 续期逻辑。
 */
import {
  SCHEDULE_EVENT_HISTORY_SCHEMA,
  SCHEDULE_POLL_DEFAULT_INTERVAL_MINUTES,
  SCHEDULE_POLL_INTERVAL_MINUTES,
  type ScheduleEventHistoryEntry,
  type SchedulePollIntervalMinutes,
} from '@xpeng/protocol/src/schedule-contracts.ts';
import {
  SCHEDULE_POLLABLE_VEHICLE_FIELDS,
  type ScheduleVehiclePollField,
} from '@xpeng/protocol/src/schedule-expr.ts';
import type { VehicleStatus } from '@xpeng/protocol/src/vehicles.ts';

export const VEHICLE_POLL_INTERVAL_MINUTES = SCHEDULE_POLL_INTERVAL_MINUTES;
export const VEHICLE_POLL_DEFAULT_INTERVAL_MINUTES = SCHEDULE_POLL_DEFAULT_INTERVAL_MINUTES;
export const VEHICLE_POLL_MIN_INTERVAL_MS = 15 * 60_000;
export const VEHICLE_POLL_DEFAULT_BACKOFF_BASE_MS = 15 * 60_000;
export const VEHICLE_POLL_DEFAULT_BACKOFF_MAX_MS = 4 * 60 * 60_000;

export type VehicleStatusPollValue = boolean | number;
export type VehicleStatusSnapshot = Partial<
  Record<ScheduleVehiclePollField, VehicleStatusPollValue>
>;

export interface VehicleStatusChange {
  field: ScheduleVehiclePollField;
  previous: VehicleStatusPollValue;
  current: VehicleStatusPollValue;
}

export interface VehicleStatusPollResult {
  ok: boolean;
  skipped: boolean;
  reason?:
    | 'no_enabled_tasks'
    | 'throttled'
    | 'backoff'
    | 'read_failed'
    | 'gate_unavailable'
    | 'epoch_stale';
  error?: string;
  baselineEstablished: boolean;
  /** 本次仅建立基线，未产出任何变化事件。 */
  baselineOnly: boolean;
  changes: VehicleStatusChange[];
  events: ScheduleEventHistoryEntry[];
  snapshot: VehicleStatusSnapshot | null;
  consecutiveFailures: number;
  nextAllowedAt: number | null;
}

export interface VehicleStatusPollerOptions {
  /** 真实调用 `carLink.readStatus()`；测试注入 fake。 */
  readStatus: () =>
    | VehicleStatus
    | null
    | undefined
    | Promise<VehicleStatus | null | undefined>;
  /** 任务门控：是否存在已启用且含 vehicle.poll 触发器的自动化任务。 */
  hasEnabledPollTasks: () => boolean | Promise<boolean>;
  now?: () => number;
  /** 轮询档位；缺省 30 分钟，非法（含 <15 分钟）在创建时拒绝。 */
  intervalMinutes?: SchedulePollIntervalMinutes | number;
  /** 最小间隔节流下限，至少 15 分钟（小于 15 会被抬到 15）。 */
  minIntervalMs?: number;
  backoffBaseMs?: number;
  backoffMaxMs?: number;
  taskId?: string;
  triggerId?: string;
  vin?: string;
  createEventId?: () => string;
  appendEvent?: (entry: ScheduleEventHistoryEntry) => boolean | Promise<boolean>;
  /** 冷启动恢复的持久化状态；非法/损坏字段按白名单与合法区间过滤。 */
  initialState?: Partial<VehicleStatusPollerState>;
  /** 状态变更后的持久化回调；同步或异步异常均被隔离，不破坏轮询主流程。 */
  onStateChange?: (state: VehicleStatusPollerState) => void | Promise<void>;
}

export interface VehicleStatusPollerState {
  baselineEstablished: boolean;
  snapshot: VehicleStatusSnapshot | null;
  consecutiveFailures: number;
  lastAttemptAt: number | null;
  lastSuccessAt: number | null;
  nextAllowedAt: number | null;
}

export interface VehicleStatusPoller {
  poll(): Promise<VehicleStatusPollResult>;
  reset(): void;
  getState(): VehicleStatusPollerState;
}

export class VehicleStatusPollerError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = 'VehicleStatusPollerError';
    this.code = code;
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function at(source: unknown, path: readonly string[]): unknown {
  let cursor: unknown = source;
  for (const key of path) {
    if (cursor === null || typeof cursor !== 'object') return undefined;
    cursor = (cursor as Record<string, unknown>)[key];
  }
  return cursor;
}

function finiteNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

/** SOC 仅接受 0..100 有限数值；`-1`（未同步哨兵）与越界值一律返回 null。 */
export function batteryPercentFromSoc(value: unknown): number | null {
  return typeof value === 'number' &&
    Number.isFinite(value) &&
    value >= 0 &&
    value <= 100
    ? value
    : null;
}

/** 严格三态：0 → false，1 → true，其它/缺失 → null（未知，不伪造成 false）。 */
function tri(value: unknown): boolean | null {
  const num = finiteNumber(value);
  if (num === 0) return false;
  if (num === 1) return true;
  return null;
}

function chargeFromRemainingMinutes(minutes: unknown): boolean | null {
  const value = finiteNumber(minutes);
  if (value === null) return null;
  if (value > 0) return true;
  if (value === 0) return false;
  return null;
}

function scheduledChargingFromStartTime(value: unknown): boolean | null {
  if (typeof value !== 'string') return null;
  return value.trim().length > 0;
}

function tirePressureWarningFromFour(values: readonly unknown[]): boolean | null {
  const nums = values.map(finiteNumber);
  if (nums.some((item) => item === 1)) return true;
  if (nums.length === 4 && nums.every((item) => item === 0)) return false;
  return null;
}

function rapidTempFromPair(warm: unknown, cool: unknown): boolean | null {
  const warmNum = finiteNumber(warm);
  const coolNum = finiteNumber(cool);
  if (warmNum === 1 || coolNum === 1) return true;
  if (warmNum === 0 && coolNum === 0) return false;
  return null;
}

const POLL_FIELD_READERS: Record<
  ScheduleVehiclePollField,
  (status: unknown) => VehicleStatusPollValue | null
> = {
  'vehicle.locked': (status) => tri(at(status, ['instant', 'door', 'driver_door_lock_st'])),
  'vehicle.doorFrontLeftOpen': (status) =>
    tri(at(status, ['instant', 'door', 'driver_door_ajar_st'])),
  'vehicle.doorFrontRightOpen': (status) =>
    tri(at(status, ['instant', 'door', 'passenger_door_ajar_st'])),
  'vehicle.doorRearLeftOpen': (status) =>
    tri(at(status, ['instant', 'door', 'rear_left_door_ajar_st'])),
  'vehicle.doorRearRightOpen': (status) =>
    tri(at(status, ['instant', 'door', 'rear_right_door_ajar_st'])),
  'vehicle.trunkOpen': (status) => tri(at(status, ['instant', 'door', 'trunk_ajar_st'])),
  'vehicle.sentryEnabled': (status) =>
    tri(at(status, ['instant', 'ext', 'soldier_camera_status'])),
  'vehicle.abnormalVibration': (status) =>
    tri(at(status, ['digital_vehicle', 'sentinel', 'abnormal_vibration'])),
  'vehicle.remoteStartActive': (status) =>
    tri(at(status, ['instant', 'power', 'remote_start_status'])),
  'vehicle.batteryPercent': (status) =>
    batteryPercentFromSoc(at(status, ['instant', 'charge', 'battery_soc'])),
  'vehicle.charging': (status) =>
    chargeFromRemainingMinutes(at(status, ['instant', 'charge', 'time_to_complete_charge_min'])),
  'vehicle.scheduledCharging': (status) =>
    scheduledChargingFromStartTime(at(status, ['instant', 'charge', 'reserve_charge_start_time'])),
  'vehicle.tirePressureWarning': (status) =>
    tirePressureWarningFromFour([
      at(status, ['instant', 'tpms', 'tpms_pressure_fl_warn']),
      at(status, ['instant', 'tpms', 'tpms_pressure_fr_warn']),
      at(status, ['instant', 'tpms', 'tpms_pressure_rl_warn']),
      at(status, ['instant', 'tpms', 'tpms_pressure_rr_warn']),
    ]),
  'vehicle.climateOn': (status) => tri(at(status, ['instant', 'hvac', 'hvac_on'])),
  'vehicle.climateAuto': (status) => tri(at(status, ['instant', 'hvac', 'hvac_auto'])),
  'vehicle.defrostOn': (status) => tri(at(status, ['instant', 'hvac', 'hvac_defrost'])),
  'vehicle.rapidTempControlOn': (status) =>
    rapidTempFromPair(
      at(status, ['instant', 'hvac', 'hvac_quick_warm_mode']),
      at(status, ['instant', 'hvac', 'hvac_quick_cool_mode']),
    ),
  'vehicle.highTempSterilizationOn': (status) =>
    tri(at(status, ['instant', 'hvac', 'hvac_high_temp_mode'])),
};

/** 判断是否为受支持的 15 / 30 / 60 分钟档位（严格拒绝 `< 15` 与其它值）。 */
export function isValidPollIntervalMinutes(
  value: unknown,
): value is SchedulePollIntervalMinutes {
  return (
    typeof value === 'number' &&
    (SCHEDULE_POLL_INTERVAL_MINUTES as readonly number[]).includes(value)
  );
}

/** 解析轮询档位：缺省回落 30；非法（含 `< 15`）返回 null。 */
export function resolvePollIntervalMinutes(
  value: unknown,
): SchedulePollIntervalMinutes | null {
  if (value === undefined || value === null) return SCHEDULE_POLL_DEFAULT_INTERVAL_MINUTES;
  return isValidPollIntervalMinutes(value) ? value : null;
}

/** 从 VehicleStatus 读取白名单 18 项字段；缺失/未知字段不写入快照。 */
export function extractVehicleStatusSnapshot(status: unknown): VehicleStatusSnapshot {
  const out: VehicleStatusSnapshot = {};
  if (!isPlainObject(status)) return out;
  for (const field of SCHEDULE_POLLABLE_VEHICLE_FIELDS) {
    const value = POLL_FIELD_READERS[field](status);
    if (value !== null && value !== undefined) out[field] = value;
  }
  return out;
}

/**
 * 仅比较白名单内且前后均有已知值的字段；缺失态（undefined/null）不产生伪变化。
 */
export function diffVehicleStatusSnapshots(
  previous: VehicleStatusSnapshot,
  current: VehicleStatusSnapshot,
): VehicleStatusChange[] {
  const changes: VehicleStatusChange[] = [];
  for (const field of SCHEDULE_POLLABLE_VEHICLE_FIELDS) {
    const next = current[field];
    if (next === undefined) continue;
    const prev = previous[field];
    if (prev === undefined) continue;
    if (!Object.is(prev, next)) {
      changes.push({ field, previous: prev, current: next });
    }
  }
  return changes;
}

function mergeSnapshot(
  previous: VehicleStatusSnapshot,
  current: VehicleStatusSnapshot,
): VehicleStatusSnapshot {
  const merged: VehicleStatusSnapshot = { ...previous };
  for (const field of SCHEDULE_POLLABLE_VEHICLE_FIELDS) {
    const value = current[field];
    if (value !== undefined) merged[field] = value;
  }
  return merged;
}

function sanitizePersistedSnapshot(raw: unknown): VehicleStatusSnapshot {
  const out: VehicleStatusSnapshot = {};
  if (!isPlainObject(raw)) return out;
  for (const field of SCHEDULE_POLLABLE_VEHICLE_FIELDS) {
    const value = raw[field];
    if (field === 'vehicle.batteryPercent') {
      const soc = batteryPercentFromSoc(value);
      if (soc !== null) out[field] = soc;
    } else if (typeof value === 'boolean') {
      out[field] = value;
    }
  }
  return out;
}

function timestampOrNull(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
}

let fallbackEventSeq = 0;

function defaultEventId(occurredAt: number): string {
  fallbackEventSeq += 1;
  return `evt_poll_${occurredAt.toString(36)}_${fallbackEventSeq.toString(36)}`;
}

function buildPollEventEntry(
  change: VehicleStatusChange,
  occurredAt: number,
  options: VehicleStatusPollerOptions,
): ScheduleEventHistoryEntry {
  const generated = options.createEventId ? options.createEventId() : defaultEventId(occurredAt);
  const eventId = typeof generated === 'string' && generated.trim()
    ? generated.trim()
    : defaultEventId(occurredAt);
  const payload: Record<string, unknown> = {
    field: change.field,
    previous: change.previous,
    current: change.current,
  };
  if (typeof options.taskId === 'string' && options.taskId.trim()) {
    payload.taskId = options.taskId.trim();
  }
  if (typeof options.triggerId === 'string' && options.triggerId.trim()) {
    payload.triggerId = options.triggerId.trim();
  }
  if (typeof options.vin === 'string' && options.vin.trim()) {
    payload.vin = options.vin.trim();
  }
  return {
    schemaVersion: SCHEDULE_EVENT_HISTORY_SCHEMA,
    eventId,
    source: 'poll',
    type: 'vehicle.changed',
    occurredAt,
    payload,
  };
}

function positiveFinite(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : null;
}

/** 创建有状态低频轮询器；非法档位（含 `< 15`）立即抛出 `E_POLL_INTERVAL`。 */
export function createVehicleStatusPoller(
  options: VehicleStatusPollerOptions,
): VehicleStatusPoller {
  if (!options || typeof options !== 'object') {
    throw new VehicleStatusPollerError('E_POLL_OPTIONS', '轮询器缺少配置');
  }
  if (typeof options.readStatus !== 'function') {
    throw new VehicleStatusPollerError('E_POLL_READ_STATUS', '轮询器缺少 readStatus');
  }
  if (typeof options.hasEnabledPollTasks !== 'function') {
    throw new VehicleStatusPollerError('E_POLL_TASK_GATE', '轮询器缺少任务门控');
  }
  const intervalMinutes = resolvePollIntervalMinutes(options.intervalMinutes);
  if (intervalMinutes === null) {
    throw new VehicleStatusPollerError(
      'E_POLL_INTERVAL',
      '轮询间隔仅支持 15 / 30 / 60 分钟档位，拒绝低于 15 分钟或非法档位',
    );
  }
  const clock = typeof options.now === 'function' ? options.now : () => Date.now();
  const minIntervalMs = Math.max(
    VEHICLE_POLL_MIN_INTERVAL_MS,
    positiveFinite(options.minIntervalMs) ?? VEHICLE_POLL_MIN_INTERVAL_MS,
  );
  const intervalMs = intervalMinutes * 60_000;
  const backoffBaseMs =
    positiveFinite(options.backoffBaseMs) ??
    Math.max(intervalMs, VEHICLE_POLL_DEFAULT_BACKOFF_BASE_MS);
  const backoffMaxMs = Math.max(
    backoffBaseMs,
    positiveFinite(options.backoffMaxMs) ?? VEHICLE_POLL_DEFAULT_BACKOFF_MAX_MS,
  );

  const initial = options.initialState;
  const restoredSnapshot = sanitizePersistedSnapshot(initial?.snapshot);
  const restoredBaselineEstablished =
    initial?.baselineEstablished === true && Object.keys(restoredSnapshot).length > 0;
  let baseline: VehicleStatusSnapshot | null = restoredBaselineEstablished
    ? restoredSnapshot
    : null;
  let baselineEstablished = restoredBaselineEstablished;
  let consecutiveFailures =
    typeof initial?.consecutiveFailures === 'number' &&
    Number.isInteger(initial.consecutiveFailures) &&
    initial.consecutiveFailures >= 0
      ? initial.consecutiveFailures
      : 0;
  let lastAttemptAt = timestampOrNull(initial?.lastAttemptAt);
  let lastSuccessAt = timestampOrNull(initial?.lastSuccessAt);
  let inFlight = false;
  let epoch = 0;

  function requiredDelayMs(): number {
    const throttle = Math.max(intervalMs, minIntervalMs);
    if (consecutiveFailures <= 0) return throttle;
    const exponent = Math.min(consecutiveFailures - 1, 30);
    const backoff = Math.min(backoffMaxMs, backoffBaseMs * 2 ** exponent);
    return Math.max(throttle, backoff);
  }

  function nextAllowedAt(): number | null {
    if (lastAttemptAt === null) return null;
    return lastAttemptAt + requiredDelayMs();
  }

  function snapshotCopy(): VehicleStatusSnapshot | null {
    return baseline ? { ...baseline } : null;
  }

  function getState(): VehicleStatusPollerState {
    return {
      baselineEstablished,
      snapshot: snapshotCopy(),
      consecutiveFailures,
      lastAttemptAt,
      lastSuccessAt,
      nextAllowedAt: nextAllowedAt(),
    };
  }

  async function notifyStateChange(): Promise<void> {
    if (!options.onStateChange) return;
    try {
      await options.onStateChange(getState());
    } catch {
      // 持久化回调异常不破坏轮询主流程。
    }
  }

  function resetStateValues(): void {
    baseline = null;
    baselineEstablished = false;
    consecutiveFailures = 0;
    lastAttemptAt = null;
    lastSuccessAt = null;
  }

  function resetInternal(): void {
    epoch += 1;
    resetStateValues();
  }

  function reset(): void {
    resetInternal();
    void notifyStateChange();
  }

  function resultBase(): VehicleStatusPollResult {
    return {
      ok: false,
      skipped: false,
      baselineEstablished,
      baselineOnly: false,
      changes: [],
      events: [],
      snapshot: snapshotCopy(),
      consecutiveFailures,
      nextAllowedAt: nextAllowedAt(),
    };
  }

  function skippedResult(reason: VehicleStatusPollResult['reason']): VehicleStatusPollResult {
    return { ...resultBase(), ok: false, skipped: true, reason };
  }

  async function recordFailure(message: string): Promise<VehicleStatusPollResult> {
    consecutiveFailures += 1;
    await notifyStateChange();
    return {
      ...resultBase(),
      ok: false,
      reason: 'read_failed',
      error: message,
    };
  }

  async function poll(): Promise<VehicleStatusPollResult> {
    if (inFlight) {
      return skippedResult('throttled');
    }
    inFlight = true;
    const startEpoch = epoch;
    try {
      let gateValue: unknown;
      try {
        gateValue = await options.hasEnabledPollTasks();
      } catch {
        // 门控读取异常 fail-closed 跳过，绝不清空已有基线/节流/退避状态。
        return skippedResult('gate_unavailable');
      }
      if (startEpoch !== epoch) return skippedResult('epoch_stale');
      if (gateValue === false) {
        resetInternal();
        await notifyStateChange();
        return skippedResult('no_enabled_tasks');
      }
      if (gateValue !== true) {
        return skippedResult('gate_unavailable');
      }

      const now = clock();
      // 时钟回拨（now < lastAttemptAt）时清除旧节流锚点，避免在回拨窗口内永久自锁。
      if (lastAttemptAt !== null && now < lastAttemptAt) {
        lastAttemptAt = null;
      }
      if (lastAttemptAt !== null) {
        const allowedAt = nextAllowedAt();
        if (allowedAt !== null && now < allowedAt) {
          return skippedResult(consecutiveFailures > 0 ? 'backoff' : 'throttled');
        }
      }

      lastAttemptAt = now;
      await notifyStateChange();
      if (startEpoch !== epoch) return skippedResult('epoch_stale');

      let rawStatus: unknown;
      let errorMessage: string | undefined;
      try {
        rawStatus = await options.readStatus();
      } catch (error) {
        rawStatus = null;
        errorMessage = error instanceof Error ? error.message : String(error);
      }
      if (startEpoch !== epoch) {
        // 在途期间外部 reset()/停用已推进 epoch：旧响应不得写基线或发事件。
        return skippedResult('epoch_stale');
      }
      if (!isPlainObject(rawStatus)) {
        return await recordFailure(errorMessage ?? 'invalid_status');
      }

      const snapshot = extractVehicleStatusSnapshot(rawStatus);
      if (Object.keys(snapshot).length === 0) {
        // 如 `{}` 确认帧/无 instant 帧：按读失败处理，不覆盖基线、不清零退避。
        return await recordFailure('empty_pollable_snapshot');
      }

      consecutiveFailures = 0;
      lastSuccessAt = now;

      if (!baselineEstablished || baseline === null) {
        baseline = snapshot;
        baselineEstablished = true;
        await notifyStateChange();
        return {
          ...resultBase(),
          ok: true,
          baselineEstablished: true,
          baselineOnly: true,
          snapshot: snapshotCopy(),
        };
      }

      const changes = diffVehicleStatusSnapshots(baseline, snapshot);
      baseline = mergeSnapshot(baseline, snapshot);
      const events: ScheduleEventHistoryEntry[] = [];
      for (const change of changes) {
        events.push(buildPollEventEntry(change, now, options));
      }
      for (const entry of events) {
        if (!options.appendEvent) break;
        try {
          await options.appendEvent(entry);
        } catch {
          // 事件落盘失败不影响轮询结果与后续节流。
        }
      }
      if (startEpoch !== epoch) return skippedResult('epoch_stale');
      await notifyStateChange();
      return {
        ...resultBase(),
        ok: true,
        changes,
        events,
      };
    } finally {
      inFlight = false;
    }
  }

  return { poll, reset, getState };
}
