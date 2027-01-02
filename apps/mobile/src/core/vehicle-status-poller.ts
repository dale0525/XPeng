/**
 * 第二梯队低频车况轮询器（Issue #77 / T3a）。
 *
 * 纯函数 + 可注入时钟/读取器/任务门控，供 Headless/runtime 在后台按 15 / 30 / 60 分钟档位
 * 复用 `carLink.readStatus()` 拉取 `VehicleStatus` 并做白名单快照 diff：
 * - 首次拉取仅建立基线，绝不产出变化事件（防误触）；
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
  SCHEDULE_POLLABLE_VEHICLE_FIELDS,
  type ScheduleEventHistoryEntry,
  type SchedulePollIntervalMinutes,
  type ScheduleVehiclePollField,
} from '@xpeng/protocol';
import type { VehicleStatus } from '@xpeng/protocol/src/vehicles.ts';

export const VEHICLE_POLL_INTERVAL_MINUTES = SCHEDULE_POLL_INTERVAL_MINUTES;
export const VEHICLE_POLL_DEFAULT_INTERVAL_MINUTES = SCHEDULE_POLL_DEFAULT_INTERVAL_MINUTES;
export const VEHICLE_POLL_MIN_INTERVAL_MS = 15 * 60_000;
export const VEHICLE_POLL_DEFAULT_BACKOFF_BASE_MS = 15 * 60_000;
export const VEHICLE_POLL_DEFAULT_BACKOFF_MAX_MS = 4 * 60 * 60_000;

export type VehicleStatusPollValue = boolean | number | string;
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
    | 'read_failed';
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
    finiteNumber(at(status, ['instant', 'charge', 'battery_soc'])),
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
export function extractVehicleStatusSnapshot(
  status: VehicleStatus | null | undefined,
): VehicleStatusSnapshot {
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
    positiveFinite(options.backoffBaseMs) ?? VEHICLE_POLL_DEFAULT_BACKOFF_BASE_MS;
  const backoffMaxMs = Math.max(
    backoffBaseMs,
    positiveFinite(options.backoffMaxMs) ?? VEHICLE_POLL_DEFAULT_BACKOFF_MAX_MS,
  );

  let baseline: VehicleStatusSnapshot | null = null;
  let baselineEstablished = false;
  let consecutiveFailures = 0;
  let lastAttemptAt: number | null = null;
  let lastSuccessAt: number | null = null;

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

  function reset(): void {
    baseline = null;
    baselineEstablished = false;
    consecutiveFailures = 0;
    lastAttemptAt = null;
    lastSuccessAt = null;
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

  async function poll(): Promise<VehicleStatusPollResult> {
    const now = clock();
    let enabled = false;
    try {
      enabled = (await options.hasEnabledPollTasks()) === true;
    } catch {
      enabled = false;
    }
    if (!enabled) {
      reset();
      return {
        ...resultBase(),
        skipped: true,
        reason: 'no_enabled_tasks',
      };
    }

    if (lastAttemptAt !== null) {
      const allowedAt = nextAllowedAt();
      if (now < lastAttemptAt || (allowedAt !== null && now < allowedAt)) {
        return {
          ...resultBase(),
          skipped: true,
          reason: consecutiveFailures > 0 ? 'backoff' : 'throttled',
        };
      }
    }

    lastAttemptAt = now;
    let rawStatus: VehicleStatus | null | undefined;
    let errorMessage: string | undefined;
    try {
      rawStatus = await options.readStatus();
    } catch (error) {
      rawStatus = null;
      errorMessage = error instanceof Error ? error.message : String(error);
    }
    if (!rawStatus || typeof rawStatus !== 'object') {
      consecutiveFailures += 1;
      const failure = resultBase();
      failure.reason = 'read_failed';
      failure.error = errorMessage ?? 'read_status_unavailable';
      return failure;
    }

    const snapshot = extractVehicleStatusSnapshot(rawStatus);
    consecutiveFailures = 0;
    lastSuccessAt = now;

    if (!baselineEstablished || baseline === null) {
      baseline = snapshot;
      baselineEstablished = true;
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
      const entry = buildPollEventEntry(change, now, options);
      events.push(entry);
      if (options.appendEvent) {
        try {
          await options.appendEvent(entry);
        } catch {
          // 事件落盘失败不影响轮询结果与后续节流。
        }
      }
    }
    return {
      ...resultBase(),
      ok: true,
      changes,
      events,
    };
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

  return { poll, reset, getState };
}
