/**
 * 定时任务双层节流（Issue #76 / T2）：
 * - 触发器级冷却：同一任务内按精确 `triggerId` 独立结算，互不干扰；
 * - 任务级日配额：同一任务所有触发器共享，跨本地自然日重置。
 *
 * 纯函数，不触碰存储/原生；规则引擎与 AI 执行器共用同一判定口径。
 */
import {
  SCHEDULE_DEFAULT_COOLDOWN_MS,
  type ScheduleRunLog,
} from '@xpeng/protocol/src/schedule-contracts.ts';

export const SCHEDULE_DEFAULT_TRIGGER_ID = 'default';

export interface ScheduleCooldownTaskLike {
  id: string;
  cooldownMs?: number;
  maxDailyRuns?: number;
}

export interface ScheduleCooldownDecision {
  skip: boolean;
  errorCode?: 'E_COOLDOWN' | 'E_QUOTA';
  layer?: 'trigger' | 'task';
  triggerId?: string;
  remainingMs?: number;
  reason?: string;
}

/** 归一 triggerId：缺失/空白视为旧任务的 default 触发器。 */
export function normalizeScheduleTriggerId(triggerId?: string | null): string {
  if (typeof triggerId !== 'string') return SCHEDULE_DEFAULT_TRIGGER_ID;
  const trimmed = triggerId.trim();
  return trimmed || SCHEDULE_DEFAULT_TRIGGER_ID;
}

/** 本地自然日 key（YYYY-MM-DD），用于任务级日配额跨天重置。 */
export function scheduleLocalDateKey(nowMs: number): string {
  const date = new Date(nowMs);
  const year = date.getFullYear();
  const month = date.getMonth() + 1;
  const day = date.getDate();
  return `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

function isExecutedLog(log: ScheduleRunLog): boolean {
  return log.status !== 'skipped';
}

/**
 * 结算触发器级冷却与任务级日配额。
 *
 * 只有真正进入执行的日志（status !== 'skipped'）占用冷却与配额；跳过日志不占额度。
 */
export function checkScheduleCooldownAndQuota(
  logs: readonly ScheduleRunLog[],
  task: ScheduleCooldownTaskLike,
  now: number,
  triggerId?: string | null,
): ScheduleCooldownDecision {
  const effectiveTriggerId = normalizeScheduleTriggerId(triggerId);
  const executed = logs.filter(
    (log) => log && log.taskId === task.id && isExecutedLog(log),
  );

  const cooldownMs =
    typeof task.cooldownMs === 'number' &&
    Number.isFinite(task.cooldownMs) &&
    task.cooldownMs > 0
      ? Math.floor(task.cooldownMs)
      : SCHEDULE_DEFAULT_COOLDOWN_MS;

  // 第一层：触发器级冷却（各 triggerId 独立结算）。
  let lastTriggerRunAt: number | null = null;
  for (const log of executed) {
    if (normalizeScheduleTriggerId(log.triggerId) !== effectiveTriggerId) continue;
    if (typeof log.createdAt !== 'number' || !Number.isFinite(log.createdAt)) continue;
    if (log.createdAt > now) continue;
    if (lastTriggerRunAt === null || log.createdAt > lastTriggerRunAt) {
      lastTriggerRunAt = log.createdAt;
    }
  }
  if (lastTriggerRunAt !== null) {
    const elapsed = now - lastTriggerRunAt;
    if (elapsed < cooldownMs) {
      const remainingMs = cooldownMs - elapsed;
      const triggerSuffix =
        effectiveTriggerId === SCHEDULE_DEFAULT_TRIGGER_ID
          ? ''
          : `（触发器 ${effectiveTriggerId}）`;
      return {
        skip: true,
        errorCode: 'E_COOLDOWN',
        layer: 'trigger',
        triggerId: effectiveTriggerId,
        remainingMs,
        reason: `距上次执行不足冷却时间${triggerSuffix}，已跳过本定时任务`,
      };
    }
  }

  // 第二层：任务级日配额（所有触发器共享）。
  const maxDailyRuns =
    typeof task.maxDailyRuns === 'number' &&
    Number.isFinite(task.maxDailyRuns) &&
    task.maxDailyRuns >= 0
      ? Math.floor(task.maxDailyRuns)
      : 1;
  const today = scheduleLocalDateKey(now);
  const todayRuns = executed.filter(
    (log) =>
      typeof log.createdAt === 'number' &&
      Number.isFinite(log.createdAt) &&
      scheduleLocalDateKey(log.createdAt) === today,
  ).length;
  if (todayRuns >= maxDailyRuns) {
    return {
      skip: true,
      errorCode: 'E_QUOTA',
      layer: 'task',
      triggerId: effectiveTriggerId,
      reason: `今日执行次数已达上限（${maxDailyRuns} 次），已跳过本定时任务`,
    };
  }

  return { skip: false, triggerId: effectiveTriggerId };
}

/** 兼容别名。 */
export const evaluateScheduleCooldownQuota = checkScheduleCooldownAndQuota;
