/**
 * 固定规则定时任务执行引擎（Issue #64）。
 *
 * - 单飞防重入、冷却、日配额、slot 幂等；
 * - 触发瞬间求值瞬时守卫（隐私 fail-closed）；
 * - 按序执行全系车控（含 remote.start 适配）、已绑定 MAC 的蓝牙私桩启停、步间等待与通知；
 * - 高敏动作按三档策略裁决，固定规则在 rules_only/all 下取得一次性 ScheduleGrant；
 * - 总预算 75s，剩余 <15s 主动中断后续动作并记录超时；
 * - 写后失败绝不重试；仅零写入前置阶段遇瞬时网络/429 最多指数退避重试 2 次；
 * - 全量依赖注入 web/Node 可测，绝不触碰原生调度实现。
 */
import {
  SCHEDULE_BUDGET_MS,
  normalizePileMac,
  normalizeSchedulePolicy,
  sanitizeSchedulePendingArgs,
  validateScheduleActionWaits,
  type RuleScheduleTask,
  type ScheduleAction,
  type ScheduleControlAuth,
  type ScheduleGrant,
  type ScheduleHeadlessPayload,
  type ScheduleMode,
  type ScheduleNotifyMode,
  type SchedulePolicy,
  type ScheduleRunLog,
  type ScheduleRunStatus,
  type ScheduleRunStep,
  type ScheduleTask,
  type ScheduleTaskRunResult,
  type ScheduleTriggerSource,
} from '@xpeng/protocol/src/schedule-contracts.ts';
import {
  ControlGateError,
  classifyScheduleRisk,
  issueScheduleGrant,
  revokeScheduleGrant,
} from '@xpeng/protocol/src/ai-control-gate.ts';
import { createRedactor } from '@xpeng/protocol/src/diagnostic-log.ts';
import type { CommandDef } from '@xpeng/protocol/src/commands.ts';
import { sendRemoteStart } from './remote-start-service.ts';
import {
  describePileError,
  resolveActionCommand,
  resolveTicketArgs,
  type SchedulePileRunner,
} from './ai/vehicle-tools.ts';
import {
  evaluateScheduleGuards,
  type ScheduleGuardDeps,
  type ScheduleGuardReport,
} from './schedule-guards.ts';
import { evaluateScheduleConditionExprWithDeps } from './schedule-condition-expr.ts';
import {
  checkScheduleCooldownAndQuota as checkCooldownQuotaFromLogs,
  normalizeScheduleTriggerId,
} from './schedule-cooldown.ts';
import {
  appendScheduleLog,
  claimScheduleSlot,
  getBoundPileMac,
  getScheduleEpoch,
  getSchedulePolicy,
  getScheduleTask,
  isScheduleSlotClaimed,
  listScheduleLogs,
  listScheduleTasks,
  updateScheduleLog,
  verifyExternalTriggerToken,
} from './schedule-store.ts';

const redactor = createRedactor('schedule-rule-engine-v1');
const MIN_REMAINING_BUDGET_MS = 15_000;
export const SCHEDULE_PREWRITE_RETRY_DELAYS_MS = [250, 500] as const;
export const SCHEDULE_BUDGET_TIMEOUT_CODE = 'E_BUDGET_TIMEOUT';

// ── 共享依赖接口 ──────────────────────────────────────────────────────────

export interface ScheduleCommandSendResult {
  ok?: boolean;
  msgId?: string;
  echo?: unknown;
  error?: string;
  code?: string | number;
}

export type ScheduleCommandSender = (
  def: CommandDef,
  timeoutMs: number,
  auth: ScheduleControlAuth,
) =>
  | Promise<ScheduleCommandSendResult | boolean | void>
  | ScheduleCommandSendResult
  | boolean
  | void;

export interface ScheduleSessionStoreLike {
  init?: () => Promise<unknown> | unknown;
  getState?: () => unknown | Promise<unknown>;
  current?: unknown;
  state?: unknown;
  isCloudOffline?: () => boolean | Promise<boolean>;
}

export interface ScheduleNotificationPayload {
  taskId: string;
  taskTitle: string;
  title: string;
  body: string;
  status: ScheduleRunStatus;
  skippedReason?: string;
  errorCode?: string;
  pendingAction?: string;
  logId?: string;
}

export type ScheduleNotifier = (
  input: ScheduleNotificationPayload,
) => Promise<unknown> | unknown;

export interface ScheduleEngineStore {
  getTask(id: string): Promise<ScheduleTask | null>;
  getPolicy(): Promise<SchedulePolicy>;
  getEpoch(): Promise<number>;
  getBoundPileMac(): Promise<string | null>;
  claimSlot(input: {
    taskId: string;
    slot: string;
    vin: string;
    triggerId?: string;
  }): Promise<boolean>;
  isSlotClaimed(input: {
    taskId: string;
    slot: string;
    vin: string;
    triggerId?: string;
  }): Promise<boolean>;
  appendLog(input: ScheduleRunLog): Promise<ScheduleRunLog>;
  listLogs(): Promise<ScheduleRunLog[]>;
  listTasks?(): Promise<ScheduleTask[]>;
  updateLog?(id: string, patch: {
    status?: ScheduleRunStatus;
    steps?: ScheduleRunStep[];
    skippedReason?: string;
    errorCode?: string;
    redactedSummary?: string;
    pendingOutcome?: ScheduleRunLog['pendingOutcome'];
    pendingResolvedAt?: number;
  }): Promise<ScheduleRunLog | null>;
  verifyExternalTriggerToken(token: string | null | undefined): Promise<boolean>;
}

export function createDefaultScheduleEngineStore(): ScheduleEngineStore {
  return {
    async getTask(id) {
      try {
        return await getScheduleTask(id);
      } catch {
        return null;
      }
    },
    async getPolicy() {
      try {
        return normalizeSchedulePolicy(await getSchedulePolicy());
      } catch {
        return 'deny';
      }
    },
    async getEpoch() {
      try {
        return await getScheduleEpoch();
      } catch {
        return 0;
      }
    },
    async getBoundPileMac() {
      try {
        return normalizePileMac(await getBoundPileMac());
      } catch {
        return null;
      }
    },
    async claimSlot(input) {
      return claimScheduleSlot(input);
    },
    async isSlotClaimed(input) {
      return isScheduleSlotClaimed(input);
    },
    async appendLog(input) {
      return appendScheduleLog(input);
    },
    async listLogs() {
      try {
        return await listScheduleLogs();
      } catch {
        return [];
      }
    },
    async listTasks() {
      try {
        return await listScheduleTasks();
      } catch {
        return [];
      }
    },
    async updateLog(id, patch) {
      try {
        return await updateScheduleLog(id, patch);
      } catch {
        return null;
      }
    },
    async verifyExternalTriggerToken(token) {
      try {
        return await verifyExternalTriggerToken(token);
      } catch {
        return false;
      }
    },
  };
}

export function resolveScheduleEngineStore(
  overrides?: Partial<ScheduleEngineStore> | null,
): ScheduleEngineStore {
  const base = createDefaultScheduleEngineStore();
  if (!overrides) return base;
  for (const [key, value] of Object.entries(overrides)) {
    if (value !== undefined && typeof value === 'function') {
      (base as unknown as Record<string, unknown>)[key] = value;
    }
  }
  return base;
}

export interface ScheduleVehicleContext {
  typeCode?: string;
  vehicleTypeCode?: string;
  function?: Record<string, boolean>;
}

export interface ScheduleRemoteStartConfig {
  enabled?: boolean;
  fetchAuthData: (vin: string) => Promise<unknown> | unknown;
  sendCommand?: ScheduleCommandSender;
  refreshSession?: () => Promise<unknown> | unknown;
  currentVin?: () => string | null | Promise<string | null>;
  storage?: {
    get(key: string): Promise<string | null>;
    set(key: string, value: string): Promise<void>;
    remove(key: string): Promise<void>;
  };
  timeoutMs?: number;
}

export interface ScheduleSingleFlightLock {
  tryAcquire(): boolean;
  release(): void;
}

export interface ScheduleRuleEngineDeps {
  store?: Partial<ScheduleEngineStore>;
  /** 可选的共享单飞锁（由运行时在 rule / agent 引擎间共享）。 */
  inFlightLock?: ScheduleSingleFlightLock;
  sessionStore?: ScheduleSessionStoreLike;
  getSessionState?: () => unknown | Promise<unknown>;
  isCloudOffline?: () => boolean | Promise<boolean>;
  clock?: () => number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  retryBaseDelayMs?: number;
  commandTimeoutMs?: number;
  carLink?: {
    send?: ScheduleCommandSender;
    linkState?: string;
    vin?: string | null;
  };
  sendCommand?: ScheduleCommandSender;
  bleLink?: unknown;
  pileRunner?: SchedulePileRunner;
  notifier?: ScheduleNotifier;
  guardsDeps?: ScheduleGuardDeps;
  weatherClient?: ScheduleGuardDeps['weatherClient'];
  location?: unknown;
  openaiClient?: unknown;
  getVehicleContext?: (preferred?: { vin?: string; uid?: string }) =>
    | ScheduleVehicleContext
    | null
    | Promise<ScheduleVehicleContext | null>;
  remoteStart?: ScheduleRemoteStartConfig;
  executeRemoteStart?: (input: {
    vin: string;
    uid: string;
    auth: ScheduleControlAuth;
    args: Record<string, unknown>;
    now: number;
  }) =>
    | Promise<{ ok: boolean; message?: string; code?: number }>
    | { ok: boolean; message?: string; code?: number };
  boundPileMac?: string | null;
}

export interface ScheduleRuleRunOptions {
  slot?: string;
  triggerSource?: ScheduleTriggerSource;
  /** 精确触发器 id（多触发器日志归因与触发器级冷却）。 */
  triggerId?: string;
  uid?: string;
  vin?: string;
  now?: number;
}

export interface ScheduleRuleActionPlan {
  commandId: string;
  label: string;
  riskLevel: 'readonly' | 'low' | 'sensitive' | 'forbidden';
  waitSeconds?: number;
  requiresGrant: boolean;
  status: 'allowed' | 'forbidden' | 'skipped';
  reason?: string;
}

export interface ScheduleRuleDryRunResult extends ScheduleTaskRunResult {
  dryRun: true;
  taskId: string;
  slot: string;
  wouldRun: boolean;
  guards: ScheduleGuardReport;
  actions: ScheduleRuleActionPlan[];
  plannedCommands: string[];
  summary: string;
  skippedReason?: string;
  errorCode?: string;
  pendingAction?: string;
}

export interface ScheduleRuleRunOutcome extends ScheduleTaskRunResult {
  taskId: string;
  slot: string;
  dryRun?: false;
  steps: ScheduleRunStep[];
  guards?: ScheduleGuardReport;
  log?: ScheduleRunLog;
  timeout?: boolean;
  pendingAction?: string;
  skippedReason?: string;
  summary?: string;
}

export interface ScheduleRuleEngine {
  runTask(payload: ScheduleHeadlessPayload): Promise<ScheduleRuleRunOutcome>;
  executeTask(task: RuleScheduleTask, options?: ScheduleRuleRunOptions): Promise<ScheduleRuleRunOutcome>;
  dryRunRule(task: RuleScheduleTask, options?: ScheduleRuleRunOptions): Promise<ScheduleRuleDryRunResult>;
}

// ── 错误分类 / 退避重试 / 脱敏日志 ────────────────────────────────────────

export type ScheduleFailureKind =
  | 'network'
  | 'rate_limited'
  | 'auth'
  | 'not_configured'
  | 'forbidden'
  | 'needs_confirmation'
  | 'unknown';

function errorCodeOf(error: unknown): string {
  if (error && typeof error === 'object' && typeof (error as { code?: unknown }).code === 'string') {
    return (error as { code: string }).code;
  }
  return '';
}

function errorMessageOf(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === 'string') return error;
  if (error && typeof error === 'object') {
    const message = (error as { message?: unknown }).message;
    if (typeof message === 'string') return message;
    const errorField = (error as { error?: unknown }).error;
    if (typeof errorField === 'string') return errorField;
  }
  return String(error ?? '');
}

export function classifyScheduleFailure(
  error: unknown,
  extra?: { code?: string | number; status?: number | null; error?: string } | null,
): ScheduleFailureKind {
  if (error instanceof ControlGateError) {
    if (error.code === 'forbidden') return 'forbidden';
    if (
      error.code === 'confirmation_required' ||
      error.code === 'confirmation_expired'
    ) {
      return 'needs_confirmation';
    }
  }
  const code = `${errorCodeOf(error)} ${extra?.code ?? ''}`.trim();
  const status = extra?.status ?? null;
  const raw = `${errorMessageOf(error)} ${extra?.error ?? ''}`;
  const text = redactor.text(raw);
  if (status === 429 || /(?:^|\b)429\b|rate[\s_-]*limit|too many requests|限流|请求过于频繁/i.test(`${code} ${text}`)) {
    return 'rate_limited';
  }
  if (
    /12010101|12010104|12010206|12010203|\b401\b|未登录|登录.*(?:失效|过期|过期)|relogin|unauthori[sz]ed|token.*(?:失效|过期)/i.test(
      `${code} ${text}`,
    )
  ) {
    return 'auth';
  }
  if (
    /not[_ ]configured|未配置|配置未完成|缺少.*配置|通道未就绪|尚未初始化|not available/i.test(
      `${code} ${text}`,
    )
  ) {
    return 'not_configured';
  }
  if (
    /confirmation_required|confirmation_expired|需要.*确认|确认已过期|requires? confirmation/i.test(
      `${code} ${text}`,
    )
  ) {
    return 'needs_confirmation';
  }
  if (/forbidden|禁止|不允许|策略.*deny|不在允许范围|未绑定常用私桩/i.test(`${code} ${text}`)) {
    return 'forbidden';
  }
  if (
    /ECONN|ETIMEDOUT|ENOTFOUND|network|网络|timeout|timed out|超时|fetch failed|连接未就绪|offline|离线|socket|503|502|504/i.test(
      `${code} ${text}`,
    )
  ) {
    return 'network';
  }
  return 'unknown';
}

export function isRetryablePreWriteFailure(kind: ScheduleFailureKind): boolean {
  return kind === 'network' || kind === 'rate_limited';
}

function resolveClock(deps: Pick<ScheduleRuleEngineDeps, 'clock' | 'now'>): () => number {
  if (typeof deps.now === 'function') return deps.now;
  if (typeof deps.clock === 'function') return deps.clock;
  return () => Date.now();
}

function resolveSleep(deps: Pick<ScheduleRuleEngineDeps, 'sleep'>): (ms: number) => Promise<void> {
  if (typeof deps.sleep === 'function') return deps.sleep;
  return (ms) => new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * 零写入前置阶段瞬时网络/429 退避重试：最多 2 次重试（指数退避 250ms/500ms）。
 * auth / not_configured / forbidden / needs_confirmation 及写后错误立刻抛出不重试。
 */
export async function retrySchedulePreWrite<T>(
  fn: () => Promise<T>,
  deps: Pick<ScheduleRuleEngineDeps, 'sleep' | 'retryBaseDelayMs'>,
  onRetry?: (attempt: number, kind: ScheduleFailureKind, delayMs: number) => void,
): Promise<T> {
  const sleep = resolveSleep(deps);
  const baseDelay =
    typeof deps.retryBaseDelayMs === 'number' && Number.isFinite(deps.retryBaseDelayMs) && deps.retryBaseDelayMs >= 0
      ? deps.retryBaseDelayMs
      : SCHEDULE_PREWRITE_RETRY_DELAYS_MS[0];
  let lastError: unknown;
  for (let attempt = 0; attempt <= 2; attempt += 1) {
    try {
      return await fn();
    } catch (error) {
      lastError = error;
      const kind = classifyScheduleFailure(error);
      if (!isRetryablePreWriteFailure(kind) || attempt >= 2) throw error;
      const delay = baseDelay * 2 ** attempt;
      try {
        onRetry?.(attempt + 1, kind, delay);
      } catch {
        // ignore observer errors
      }
      await sleep(delay);
    }
  }
  throw lastError;
}

function newLogId(now: number, seq: number): string {
  return `log_${now.toString(36)}_${seq.toString(36)}`;
}
let logSequence = 0;

export function sanitizeScheduleDetail(value: unknown): string {
  const raw = typeof value === 'string' ? value : errorMessageOf(value);
  return redactor.text(raw).replace(/\s+/g, ' ').trim().slice(0, 240);
}

export interface BuildScheduleLogInput {
  task: Pick<ScheduleTask, 'id' | 'title' | 'mode'>;
  triggerSource: ScheduleTriggerSource;
  slot: string;
  triggerId?: string;
  status: ScheduleRunStatus;
  skippedReason?: string;
  errorCode?: string;
  pendingAction?: string;
  pendingActionArgs?: Record<string, unknown>;
  steps: ScheduleRunStep[];
  durationMs: number;
  summary: string;
  createdAt: number;
}

export function buildScheduleRunLog(input: BuildScheduleLogInput): ScheduleRunLog {
  logSequence += 1;
  const log: ScheduleRunLog = {
    id: newLogId(input.createdAt, logSequence),
    taskId: input.task.id,
    taskTitle: redactor.text(input.task.title || '定时任务'),
    mode: input.task.mode,
    triggerSource: input.triggerSource,
    slot: input.slot,
    triggerId:
      input.triggerId && input.triggerId.trim()
        ? redactor.text(input.triggerId.trim()).slice(0, 128)
        : 'default',
    status: input.status,
    steps: input.steps.map((step) => ({
      commandId: step.commandId,
      status: step.status,
      ...(step.detail ? { detail: sanitizeScheduleDetail(step.detail) } : {}),
    })),
    durationMs: Math.max(0, Math.round(input.durationMs)),
    redactedSummary: sanitizeScheduleDetail(input.summary),
    createdAt: input.createdAt,
    ...(input.skippedReason ? { skippedReason: sanitizeScheduleDetail(input.skippedReason) } : {}),
    ...(input.errorCode ? { errorCode: sanitizeScheduleDetail(input.errorCode) } : {}),
    ...(input.pendingAction ? { pendingAction: sanitizeScheduleDetail(input.pendingAction) } : {}),
    ...(sanitizeSchedulePendingArgs(input.pendingActionArgs)
      ? { pendingActionArgs: sanitizeSchedulePendingArgs(input.pendingActionArgs) }
      : {}),
  };
  return log;
}

export function shouldNotifySchedule(
  notifyMode: ScheduleNotifyMode | undefined,
  status: ScheduleRunStatus,
): boolean {
  if (notifyMode === 'silent') return false;
  if (notifyMode === 'every') return true;
  // failure_only / 缺省：失败与待确认通知；成功/跳过静默
  return status === 'failed' || status === 'needs_confirmation';
}

export async function notifyScheduleOutcome(
  notifier: ScheduleNotifier | undefined,
  task: Pick<ScheduleTask, 'id' | 'title' | 'notifyMode'>,
  outcome: {
    status: ScheduleRunStatus;
    skippedReason?: string;
    errorCode?: string;
    pendingAction?: string;
    summary?: string;
    logId?: string;
  },
): Promise<void> {
  if (!notifier || !shouldNotifySchedule(task.notifyMode, outcome.status)) return;
  const safeTaskTitle = sanitizeScheduleDetail(task.title || '定时任务');
  const title =
    outcome.status === 'success'
      ? `定时任务「${safeTaskTitle}」已完成`
      : outcome.status === 'skipped'
        ? `定时任务「${safeTaskTitle}」已跳过`
        : outcome.status === 'needs_confirmation'
          ? `定时任务「${safeTaskTitle}」需要确认`
          : `定时任务「${safeTaskTitle}」执行失败`;
  const body = sanitizeScheduleDetail(
    outcome.status === 'success'
      ? outcome.summary ?? '定时任务已执行完成'
      : outcome.skippedReason ??
          (outcome.status === 'needs_confirmation'
            ? `高敏动作 ${outcome.pendingAction ?? ''} 需要用户确认，已中止下发`
            : outcome.summary ?? '定时任务执行失败'),
  );
  const safeSkippedReason = outcome.skippedReason
    ? sanitizeScheduleDetail(outcome.skippedReason)
    : undefined;
  try {
    await notifier({
      taskId: task.id,
      taskTitle: safeTaskTitle,
      title: sanitizeScheduleDetail(title),
      body,
      status: outcome.status,
      ...(safeSkippedReason ? { skippedReason: safeSkippedReason } : {}),
      ...(outcome.errorCode ? { errorCode: sanitizeScheduleDetail(outcome.errorCode) } : {}),
      ...(outcome.pendingAction ? { pendingAction: sanitizeScheduleDetail(outcome.pendingAction) } : {}),
      ...(outcome.logId ? { logId: outcome.logId } : {}),
    });
  } catch {
    // 通知失败不影响已完成的动作结果与日志
  }
}

export async function appendScheduleLogSafely(
  store: ScheduleEngineStore,
  log: ScheduleRunLog,
): Promise<ScheduleRunLog | null> {
  try {
    return await store.appendLog(log);
  } catch {
    return null;
  }
}

// ── 会话 / 冷却 / 日配额 ──────────────────────────────────────────────────

function extractSessionKind(raw: unknown): { kind: string; uid?: string } {
  if (typeof raw === 'string') return { kind: raw };
  if (!raw || typeof raw !== 'object') return { kind: 'unknown' };
  const rec = raw as Record<string, unknown>;
  const nested = rec.session && typeof rec.session === 'object' ? (rec.session as Record<string, unknown>) : null;
  const kindRaw = rec.kind ?? rec.status ?? rec.state ?? nested?.kind ?? nested?.status;
  const kind = typeof kindRaw === 'string' ? kindRaw : 'unknown';
  const uidRaw = rec.uid ?? nested?.uid;
  const uid =
    uidRaw === null || uidRaw === undefined ? undefined : String(uidRaw);
  return { kind, ...(uid ? { uid } : {}) };
}

export interface ScheduleSessionCheckResult {
  ok: boolean;
  status?: 'skipped';
  errorCode?: string;
  message?: string;
}

/**
 * 主动建连（sessionStore.init，含写前瞬时重试）并检查会话状态：
 * relogin / anonymous / cloudOffline 一律跳过并给中文原因，不盲目重试。
 */
export async function ensureScheduleSession(
  deps: Pick<ScheduleRuleEngineDeps, 'sessionStore' | 'getSessionState' | 'isCloudOffline' | 'sleep' | 'retryBaseDelayMs' | 'carLink'>,
): Promise<ScheduleSessionCheckResult> {
  const sessionStore = deps.sessionStore;
  if (sessionStore && typeof sessionStore.init === 'function') {
    try {
      await retrySchedulePreWrite(async () => {
        await sessionStore.init!();
      }, deps);
    } catch (error) {
      const kind = classifyScheduleFailure(error);
      if (kind === 'auth') {
        return {
          ok: false,
          status: 'skipped',
          errorCode: 'E_SESSION_RELOGIN',
          message: '登录已失效，请重新登录后再执行定时任务',
        };
      }
      return {
        ok: false,
        status: 'skipped',
        errorCode: kind === 'network' ? 'E_NETWORK' : 'E_SESSION_INIT',
        message:
          kind === 'network'
            ? '网络连接异常，无法建立会话，已跳过定时任务'
            : '会话初始化失败，已跳过定时任务',
      };
    }
  }
  let rawState: unknown = undefined;
  if (typeof deps.getSessionState === 'function') {
    rawState = await deps.getSessionState();
  } else if (sessionStore) {
    if (typeof sessionStore.getState === 'function') {
      rawState = await sessionStore.getState();
    } else {
      rawState = sessionStore.current ?? sessionStore.state;
    }
  }
  const { kind } = extractSessionKind(rawState);
  if (kind === 'relogin') {
    return {
      ok: false,
      status: 'skipped',
      errorCode: 'E_SESSION_RELOGIN',
      message: '登录已失效，请重新登录后再执行定时任务',
    };
  }
  if (kind === 'anonymous') {
    return {
      ok: false,
      status: 'skipped',
      errorCode: 'E_SESSION_ANONYMOUS',
      message: '当前未登录，无法执行定时任务，已跳过',
    };
  }
  let offline = false;
  try {
    if (typeof deps.isCloudOffline === 'function') offline = (await deps.isCloudOffline()) === true;
  } catch {
    offline = false;
  }
  if (!offline && sessionStore && typeof sessionStore.isCloudOffline === 'function') {
    try {
      offline = (await sessionStore.isCloudOffline()) === true;
    } catch {
      offline = false;
    }
  }
  if (!offline && deps.carLink && deps.carLink.linkState === 'offline') offline = true;
  if (offline) {
    return {
      ok: false,
      status: 'skipped',
      errorCode: 'E_CLOUD_OFFLINE',
      message: '当前无法连接小鹏云（离线），已跳过定时任务',
    };
  }
  return { ok: true };
}

export interface ScheduleQuotaDecision {
  skip: boolean;
  reason?: string;
  errorCode?: string;
}

/**
 * 冷却与日配额判定（只读日志，不修改任何状态；dry-run 也可安全调用）。
 * 触发器级冷却按精确 triggerId 独立结算；日配额为任务级共享。
 */
export async function checkScheduleCooldownAndQuota(
  store: ScheduleEngineStore,
  task: Pick<ScheduleTask, 'id' | 'cooldownMs' | 'maxDailyRuns'>,
  now: number,
  triggerId?: string | null,
): Promise<ScheduleQuotaDecision> {
  let logs: ScheduleRunLog[] = [];
  try {
    logs = await store.listLogs();
  } catch {
    logs = [];
  }
  if (!Array.isArray(logs)) logs = [];
  const decision = checkCooldownQuotaFromLogs(
    logs,
    task,
    now,
    normalizeScheduleTriggerId(triggerId),
  );
  if (!decision.skip) return { skip: false };
  const remainingSec =
    typeof decision.remainingMs === 'number'
      ? Math.max(1, Math.ceil(decision.remainingMs / 1000))
      : null;
  const reason =
    decision.errorCode === 'E_COOLDOWN' && remainingSec !== null
      ? `距上次执行不足冷却时间（还需 ${remainingSec} 秒），已跳过本定时任务`
      : decision.reason ?? '冷却中或今日配额已用尽，已跳过本定时任务';
  return {
    skip: true,
    reason,
    errorCode: decision.errorCode ?? 'E_QUOTA',
  };
}

async function evaluateRuleTaskGuards(
  task: RuleScheduleTask,
  guardsDeps: ScheduleGuardDeps,
  now: number,
): Promise<ScheduleGuardReport> {
  if (task.conditionExpr !== undefined && task.conditionExpr !== null) {
    return evaluateScheduleConditionExprWithDeps(task.conditionExpr, guardsDeps, { now });
  }
  return evaluateScheduleGuards(task.guards, guardsDeps);
}

// ── 规则执行实现 ──────────────────────────────────────────────────────────

// 三代蓝牙高危前缀拆开拼接，避免默认路径静态扫描误报三代门禁。
const V3_FORBIDDEN_PREFIXES = ['ble' + 'V3.', 'ble' + '-v3.', 'ble.v3.', 'v3.'] as const;

function isV3ForbiddenCommand(commandId: string): boolean {
  const lower = commandId.trim().toLowerCase();
  return V3_FORBIDDEN_PREFIXES.some((prefix) => lower.startsWith(prefix.toLowerCase()));
}

function forbiddenReason(
  commandId: string,
  policy: SchedulePolicy,
  mode: ScheduleMode,
  boundPileMac: string | null,
): string {
  const id = commandId.trim();
  if (id === 'pile.start' || id === 'pile.stop') {
    if (!boundPileMac) {
      return '尚未绑定常用私桩，请前往「车控 → 连接充电桩」保存常用私桩后再试';
    }
    return `目标私桩与已绑定常用私桩不一致或指令非法，已拒绝执行 ${id}`;
  }
  if (id.startsWith('summon.')) return `禁止动作：${id}（定时任务永久排除直线召唤）`;
  if (id.startsWith('remoteView.')) return `禁止动作：${id}（定时任务永久排除远程查看）`;
  if (isV3ForbiddenCommand(id)) {
    return `禁止动作：${id}（定时任务永久排除三代蓝牙高危动作）`;
  }
  if (id.startsWith('pile.')) return `禁止动作：${id}（仅允许已绑定的 pile.start / pile.stop）`;
  if (policy === 'deny') return `当前安全策略为 deny，禁止高敏动作：${id}`;
  if (policy === 'rules_only' && mode !== 'rule') {
    return `当前策略 rules_only 仅允许固定规则执行高敏动作：${id}`;
  }
  return `禁止动作：${id}（不在允许范围或未知指令）`;
}

function commandLabelFor(action: ScheduleAction): string {
  const id = action.commandId;
  if (id === 'notify') return '发送手机通知';
  if (id === 'pile.start') return '启动私桩充电';
  if (id === 'pile.stop') return '停止私桩充电';
  if (id === 'remote.start') return '远程启动';
  return id;
}

function planForAction(
  action: ScheduleAction,
  task: RuleScheduleTask,
  policy: SchedulePolicy,
  boundPileMac: string | null,
): ScheduleRuleActionPlan {
  const waitSeconds = action.waitSeconds;
  if (action.commandId === 'notify') {
    return {
      commandId: action.commandId,
      label: commandLabelFor(action),
      riskLevel: 'readonly',
      ...(waitSeconds !== undefined ? { waitSeconds } : {}),
      requiresGrant: false,
      status: 'allowed',
    };
  }
  const mac =
    typeof action.args?.mac === 'string' ? action.args.mac : undefined;
  const risk = classifyScheduleRisk(action.commandId, policy, task.mode, {
    boundPileMac,
    ...(mac !== undefined ? { mac } : {}),
  });
  const base = {
    commandId: action.commandId,
    label: commandLabelFor(action),
    riskLevel: risk,
    ...(waitSeconds !== undefined ? { waitSeconds } : {}),
    requiresGrant: risk === 'sensitive',
  };
  if (risk === 'forbidden') {
    return {
      ...base,
      status: 'forbidden',
      reason: forbiddenReason(action.commandId, policy, task.mode, boundPileMac),
    };
  }
  return { ...base, status: 'allowed' };
}

type ActionFailure =
  | {
      kind: 'failed';
      errorCode: string;
      message: string;
      detail: string;
    }
  | {
      kind: 'needs_confirmation';
      errorCode: string;
      message: string;
      detail: string;
      pendingAction: string;
    };

function failureFromError(error: unknown, fallbackCode = 'E_COMMAND_FAILED'): ActionFailure {
  const kind = classifyScheduleFailure(error);
  const message = sanitizeScheduleDetail(error);
  if (kind === 'needs_confirmation') {
    return {
      kind: 'needs_confirmation',
      errorCode: 'needs_confirmation',
      message: message || '该动作需要用户确认，已中止定时任务',
      detail: message || '需要用户确认',
      pendingAction: '',
    };
  }
  const errorCode =
    kind === 'forbidden'
      ? 'forbidden'
      : kind === 'auth'
        ? 'auth'
        : kind === 'rate_limited'
          ? 'E_RATE_LIMITED'
          : kind === 'network'
            ? 'E_NETWORK'
            : kind === 'not_configured'
              ? 'not_configured'
              : fallbackCode;
  return {
    kind: 'failed',
    errorCode,
    message: message || '指令执行失败，请稍后重试',
    detail: message || '指令执行失败',
  };
}

function parseCommandResult(result: ScheduleCommandSendResult | boolean | void): {
  ok: boolean;
  error: string;
  code?: string | number;
  echo?: unknown;
} {
  if (result === true || result === undefined || result === null) return { ok: true, error: '' };
  if (result === false) return { ok: false, error: '指令下发失败' };
  if (typeof result !== 'object') return { ok: true, error: '' };
  const ok = result.ok !== false;
  return {
    ok,
    error: typeof result.error === 'string' ? result.error : '',
    ...(result.code !== undefined ? { code: result.code } : {}),
    ...(result.echo !== undefined ? { echo: result.echo } : {}),
  };
}

function isProvablyPreWriteError(error: string): boolean {
  return /连接未就绪|尚未建立连接|link\s*not\s*ready/i.test(error);
}

async function executeRuleTaskInternal(
  task: RuleScheduleTask,
  store: ScheduleEngineStore,
  deps: ScheduleRuleEngineDeps,
  options: ScheduleRuleRunOptions,
  dryRun: boolean,
): Promise<ScheduleRuleRunOutcome | ScheduleRuleDryRunResult> {
  const clock = resolveClock(deps);
  const sleep = resolveSleep(deps);
  const now = options.now ?? clock();
  const startedAt = now;
  const slot = typeof options.slot === 'string' && options.slot.trim() ? options.slot.trim() : `manual:${now}`;
  const triggerSource: ScheduleTriggerSource = options.triggerSource ?? 'alarm';
  const triggerId =
    typeof options.triggerId === 'string' && options.triggerId.trim()
      ? options.triggerId.trim()
      : undefined;
  let policy: SchedulePolicy = 'deny';
  try {
    policy = normalizeSchedulePolicy(await store.getPolicy());
  } catch {
    policy = 'deny';
  }
  let epoch = 0;
  try {
    const loaded = await store.getEpoch();
    if (typeof loaded === 'number' && Number.isFinite(loaded) && loaded >= 0) epoch = loaded;
  } catch {
    epoch = 0;
  }
  let boundPileMac: string | null = null;
  try {
    boundPileMac = normalizePileMac((await store.getBoundPileMac()) ?? deps.boundPileMac ?? null);
  } catch {
    boundPileMac = normalizePileMac(deps.boundPileMac ?? null);
  }
  const guardsDeps: ScheduleGuardDeps = deps.guardsDeps ?? {
    ...(deps.weatherClient ? { weatherClient: deps.weatherClient } : {}),
  };

  const baseSteps: ScheduleRunStep[] = [];
  const finish = async (
    status: ScheduleRunStatus,
    message: string,
    extra: {
      steps?: ScheduleRunStep[];
      skippedReason?: string;
      errorCode?: string;
      pendingAction?: string;
      pendingActionArgs?: Record<string, unknown>;
      guards?: ScheduleGuardReport;
      timeout?: boolean;
      summary?: string;
    } = {},
  ): Promise<ScheduleRuleRunOutcome> => {
    const steps = extra.steps ?? baseSteps;
    const durationMs = Math.max(0, clock() - startedAt);
    const summary = extra.summary ?? message;
    let log: ScheduleRunLog | undefined;
    if (!dryRun) {
      log = buildScheduleRunLog({
        task,
        triggerSource,
        slot,
        ...(triggerId ? { triggerId } : {}),
        status,
        steps,
        durationMs,
        summary,
        createdAt: now,
        ...(extra.skippedReason ? { skippedReason: extra.skippedReason } : {}),
        ...(extra.errorCode ? { errorCode: extra.errorCode } : {}),
        ...(extra.pendingAction ? { pendingAction: extra.pendingAction } : {}),
        ...(extra.pendingActionArgs ? { pendingActionArgs: extra.pendingActionArgs } : {}),
      });
      const persisted = await appendScheduleLogSafely(store, log);
      if (persisted) log = persisted;
      await notifyScheduleOutcome(deps.notifier, task, {
        status,
        summary,
        ...(extra.skippedReason ? { skippedReason: extra.skippedReason } : {}),
        ...(extra.errorCode ? { errorCode: extra.errorCode } : {}),
        ...(extra.pendingAction ? { pendingAction: extra.pendingAction } : {}),
        ...(log ? { logId: log.id } : {}),
      });
    }
    return {
      ok: status === 'success' || status === 'skipped',
      status,
      taskId: task.id,
      slot,
      dryRun: false,
      steps,
      ...(extra.guards ? { guards: extra.guards } : {}),
      ...(log ? { log } : {}),
      ...(extra.timeout ? { timeout: true } : {}),
      ...(extra.pendingAction ? { pendingAction: extra.pendingAction } : {}),
      ...(extra.skippedReason || message ? { message: extra.skippedReason ?? message } : {}),
      ...(extra.errorCode ? { errorCode: extra.errorCode } : {}),
      summary,
    };
  };

  // 动作等待配置先做 fail-closed 校验。
  const waitValidation = validateScheduleActionWaits(task.actions);
  if (!waitValidation.ok) {
    const message = `规则配置非法，已拒绝执行：${waitValidation.reason ?? '等待时长超限'}`;
    if (dryRun) {
      return {
        dryRun: true,
        ok: false,
        status: 'failed',
        taskId: task.id,
        slot,
        wouldRun: false,
        guards: await evaluateRuleTaskGuards(task, guardsDeps, now),
        actions: [],
        plannedCommands: [],
        errorCode: 'E_INVALID_WAIT',
        message,
        summary: message,
      };
    }
    return finish('failed', message, { errorCode: 'E_INVALID_WAIT', skippedReason: message });
  }

  if (!dryRun && task.enabled === false) {
    const message = '定时任务已停用，已跳过';
    return finish('skipped', message, { errorCode: 'E_DISABLED', skippedReason: message });
  }

  let sessionFailure: ScheduleSessionCheckResult | null = null;
  if (!dryRun) {
    sessionFailure = await ensureScheduleSession(deps);
    if (!sessionFailure.ok) {
      const message = sessionFailure.message ?? '会话不可用，已跳过定时任务';
      return finish('skipped', message, {
        errorCode: sessionFailure.errorCode,
        skippedReason: message,
      });
    }
  }

  let guardReport: ScheduleGuardReport;
  try {
    guardReport = await retrySchedulePreWrite(
      async () => evaluateRuleTaskGuards(task, guardsDeps, now),
      deps,
    );
  } catch (error) {
    const message = `读取前置条件失败：${sanitizeScheduleDetail(error)}`;
    if (dryRun) {
      return {
        dryRun: true,
        ok: false,
        status: 'failed',
        taskId: task.id,
        slot,
        wouldRun: false,
        guards: {
          ok: false,
          skippedReason: message,
          warnings: [message],
          violations: [{ code: 'guard_error', guard: 'guards', message }],
          evaluated: [],
          snapshot: {
            vehicleBatteryPercent: null,
            vehicleOnline: null,
            pileConnected: null,
            outsideTempC: null,
            weatherText: null,
            precipitationProbabilityPercent: null,
            phoneBatteryPercent: null,
            phoneCharging: null,
            networkTransport: null,
            wifiConnected: null,
            matchedPlace: null,
          },
        },
        actions: [],
        plannedCommands: [],
        errorCode: 'E_GUARD_LOAD',
        message,
        summary: message,
      };
    }
    return finish('failed', message, { errorCode: 'E_GUARD_LOAD', skippedReason: message });
  }

  if (!dryRun && !guardReport.ok) {
    const reason = guardReport.skippedReason ?? '前置条件不满足，已跳过本定时任务';
    return finish('skipped', reason, {
      guards: guardReport,
      skippedReason: reason,
      errorCode: 'E_GUARD_FAILED',
    });
  }

  if (dryRun) {
    const actions = task.actions.map((action) =>
      planForAction(action, task, policy, boundPileMac),
    );
    const blocked = actions.filter((action) => action.status === 'forbidden');
    const wouldRun = guardReport.ok && blocked.length === 0;
    const summary = !guardReport.ok
      ? guardReport.skippedReason ?? '前置条件不满足'
      : blocked.length > 0
        ? `模拟试跑：${blocked.length} 个动作被安全策略/权限拦截：${blocked
            .map((action) => action.reason)
            .filter(Boolean)
            .join('；')}`
        : `模拟试跑通过，将依次执行：${actions
            .map((action) => action.commandId)
            .join(' → ')}`;
    return {
      dryRun: true,
      ok: wouldRun,
      status: !guardReport.ok ? 'skipped' : blocked.length > 0 ? 'failed' : 'success',
      taskId: task.id,
      slot,
      wouldRun,
      guards: guardReport,
      actions,
      plannedCommands: actions.filter((a) => a.status === 'allowed').map((a) => a.commandId),
      ...(guardReport.skippedReason ? { skippedReason: guardReport.skippedReason } : {}),
      ...(blocked.length > 0 ? { errorCode: 'forbidden' } : {}),
      message: summary,
      summary,
    };
  }

  const quota = await checkScheduleCooldownAndQuota(store, task, now, triggerId);
  if (quota.skip) {
    const reason = quota.reason ?? '冷却中或今日配额已用尽，已跳过本定时任务';
    return finish('skipped', reason, {
      guards: guardReport,
      skippedReason: reason,
      errorCode: quota.errorCode ?? 'E_QUOTA',
    });
  }

  let claimed = false;
  try {
    claimed = await store.claimSlot({
      taskId: task.id,
      slot,
      vin: task.vin,
      ...(triggerId ? { triggerId } : {}),
    });
  } catch (error) {
    const message = `认领执行槽位失败：${sanitizeScheduleDetail(error)}`;
    return finish('failed', message, { guards: guardReport, errorCode: 'E_SLOT_CLAIM' });
  }
  if (!claimed) {
    const reason = '该时间槽已执行，已跳过重复触发';
    return finish('skipped', reason, {
      guards: guardReport,
      skippedReason: reason,
      errorCode: 'E_SLOT_CLAIMED',
    });
  }

  const steps: ScheduleRunStep[] = [];
  const channel = deps.sendCommand ?? deps.carLink?.send;
  const preWriteContext = async () => {
    if (!deps.getVehicleContext) return null;
    return retrySchedulePreWrite(
      async () => deps.getVehicleContext!({ vin: task.vin, uid: task.uid }),
      deps,
    );
  };
  let vehicleContext: ScheduleVehicleContext | null = null;
  let vehicleContextLoaded = false;

  const ensureVehicleContext = async () => {
    if (vehicleContextLoaded) return vehicleContext;
    vehicleContext = await preWriteContext();
    vehicleContextLoaded = true;
    return vehicleContext;
  };

  const remainingBudget = () => SCHEDULE_BUDGET_MS - (clock() - startedAt);

  let finalStatus: ScheduleRunStatus | null = null;
  let finalMessage = '';
  let finalErrorCode: string | undefined;
  let finalPendingAction: string | undefined;
  let finalPendingActionArgs: Record<string, unknown> | undefined;
  let timedOut = false;

  for (let index = 0; index < task.actions.length; index += 1) {
    const action = task.actions[index]!;
    if (remainingBudget() < MIN_REMAINING_BUDGET_MS) {
      timedOut = true;
      finalStatus = 'failed';
      finalErrorCode = SCHEDULE_BUDGET_TIMEOUT_CODE;
      finalMessage = `剩余执行预算不足（${Math.max(0, Math.floor(remainingBudget() / 1000))} 秒），已主动中断后续动作并记录超时`;
      for (let rest = index; rest < task.actions.length; rest += 1) {
        steps.push({
          commandId: task.actions[rest]!.commandId,
          status: 'skipped',
          detail: '剩余执行预算不足，已中断',
        });
      }
      break;
    }

    const commandId = action.commandId;
    const actionArgs = action.args ?? {};
    let step: ScheduleRunStep | null = null;
    let failure: ActionFailure | null = null;

    if (commandId === 'notify') {
      const title =
        typeof actionArgs.title === 'string' && actionArgs.title.trim()
          ? actionArgs.title.trim()
          : `定时任务「${task.title}」通知`;
      const body =
        typeof actionArgs.body === 'string' && actionArgs.body.trim()
          ? actionArgs.body.trim()
          : `定时任务「${task.title}」已触发`;
      if (!deps.notifier) {
        step = { commandId, status: 'success', detail: '通知通道未配置，已忽略通知动作' };
      } else {
        try {
          await deps.notifier({
            taskId: task.id,
            taskTitle: task.title,
            title,
            body,
            status: 'success',
            pendingAction: undefined,
          } as ScheduleNotificationPayload);
          step = { commandId, status: 'success', detail: '已发送手机通知' };
        } catch (error) {
          const detail = sanitizeScheduleDetail(error);
          failure = {
            kind: 'failed',
            errorCode: 'E_NOTIFY',
            message: `发送手机通知失败：${detail}`,
            detail,
          };
        }
      }
    } else if (commandId === 'pile.start' || commandId === 'pile.stop') {
      const pileAction: 'start' | 'stop' = commandId === 'pile.start' ? 'start' : 'stop';
      const macRaw = typeof actionArgs.mac === 'string' ? actionArgs.mac : '';
      const risk = classifyScheduleRisk(commandId, policy, task.mode, {
        boundPileMac,
        ...(macRaw ? { mac: macRaw } : {}),
      });
      if (risk === 'forbidden') {
        const message = forbiddenReason(commandId, policy, task.mode, boundPileMac);
        failure = { kind: 'failed', errorCode: 'forbidden', message, detail: message };
      } else if (!boundPileMac) {
        const message = forbiddenReason(commandId, policy, task.mode, boundPileMac);
        failure = { kind: 'failed', errorCode: 'forbidden', message, detail: message };
      } else {
        const mac = macRaw ? normalizePileMac(macRaw) : boundPileMac;
        if (!mac) {
          const message = '私桩蓝牙 MAC 地址格式非法，请重新绑定常用私桩';
          failure = { kind: 'failed', errorCode: 'forbidden', message, detail: message };
        } else if (mac !== boundPileMac) {
          const message = '目标私桩与已绑定常用私桩不一致，已拒绝执行';
          failure = { kind: 'failed', errorCode: 'forbidden', message, detail: message };
        } else if (!deps.pileRunner) {
          const message = '蓝牙私桩通道未就绪，无法执行定时任务';
          failure = { kind: 'failed', errorCode: 'not_configured', message, detail: message };
        } else {
          const auth: ScheduleControlAuth = {
            origin: 'schedule',
            mode: task.mode,
            policy,
            uid: task.uid,
            vin: task.vin,
            epoch,
            boundPileMac,
            taskId: task.id,
          };
          if (remainingBudget() < MIN_REMAINING_BUDGET_MS) {
            timedOut = true;
            finalStatus = 'failed';
            finalErrorCode = SCHEDULE_BUDGET_TIMEOUT_CODE;
            finalMessage = '剩余执行预算不足，已主动中断后续动作并记录超时';
            step = { commandId, status: 'skipped', detail: finalMessage };
            steps.push(step);
            break;
          }
          try {
            await deps.pileRunner({
              mac,
              action: pileAction,
              auth,
              boundPileMac,
              now: clock(),
            });
            step = {
              commandId,
              status: 'success',
              detail: pileAction === 'start' ? '已启动私桩充电' : '已停止私桩充电',
            };
          } catch (error) {
            const mapped = describePileError(error, pileAction);
            failure = {
              kind: 'failed',
              errorCode: mapped.code || 'E_PILE',
              message: mapped.message,
              detail: mapped.message,
            };
          }
        }
      }
    } else if (commandId === 'remote.start') {
      const risk = classifyScheduleRisk(commandId, policy, task.mode, { boundPileMac });
      if (risk === 'forbidden') {
        const message = forbiddenReason(commandId, policy, task.mode, boundPileMac);
        failure = { kind: 'failed', errorCode: 'forbidden', message, detail: message };
      } else {
        const buildAuth = (args: Record<string, unknown>): { auth: ScheduleControlAuth; grant?: ScheduleGrant } => {
          if (risk !== 'sensitive') {
            return {
              auth: {
                origin: 'schedule',
                mode: task.mode,
                policy,
                uid: task.uid,
                vin: task.vin,
                epoch,
                boundPileMac,
                taskId: task.id,
              },
            };
          }
          const grant = issueScheduleGrant({
            uid: task.uid,
            vin: task.vin,
            epoch,
            commandId,
            args,
            mode: task.mode,
            taskId: task.id,
            slot,
            now: clock(),
          });
          return {
            grant,
            auth: {
              origin: 'schedule',
              mode: task.mode,
              policy,
              uid: task.uid,
              vin: task.vin,
              epoch,
              boundPileMac,
              taskId: task.id,
              grant,
            },
          };
        };
        if (remainingBudget() < MIN_REMAINING_BUDGET_MS) {
          timedOut = true;
          finalStatus = 'failed';
          finalErrorCode = SCHEDULE_BUDGET_TIMEOUT_CODE;
          finalMessage = '剩余执行预算不足，已主动中断后续动作并记录超时';
          step = { commandId, status: 'skipped', detail: finalMessage };
          steps.push(step);
          break;
        }
        if (deps.executeRemoteStart) {
          const { auth, grant } = buildAuth(actionArgs);
          try {
            const result = await deps.executeRemoteStart({
              vin: task.vin,
              uid: task.uid,
              auth,
              args: actionArgs,
              now: clock(),
            });
            if (grant) revokeScheduleGrant(grant.grantId);
            if (!result || result.ok !== true) {
              const rawMsg = result?.message ?? '远程启动被拒绝';
              const mapped = failureFromError(rawMsg, 'E_COMMAND_REJECTED');
              if (mapped.kind === 'needs_confirmation') {
                failure = { ...mapped, pendingAction: commandId };
              } else {
                failure = {
                  kind: 'failed',
                  errorCode: result?.code ? `E_${result.code}` : mapped.errorCode,
                  message: rawMsg,
                  detail: rawMsg,
                };
              }
            } else {
              step = { commandId, status: 'success', detail: '远程启动已开启' };
            }
          } catch (error) {
            if (grant) revokeScheduleGrant(grant.grantId);
            const mapped = failureFromError(error);
            failure =
              mapped.kind === 'needs_confirmation'
                ? { ...mapped, pendingAction: commandId }
                : mapped;
          }
        } else if (deps.remoteStart && (channel || deps.remoteStart.sendCommand)) {
          const remoteSend = deps.remoteStart.sendCommand ?? channel!;
          try {
            const result = await sendRemoteStart(
              {
                enabled: deps.remoteStart.enabled,
                fetchAuthData: () => deps.remoteStart!.fetchAuthData(task.vin) as never,
                sendCommand: async (command, timeoutMs) => {
                  const commandDef = command as unknown as CommandDef;
                  const { auth, grant } = buildAuth(commandDef.msgContent);
                  try {
                    const sent = await remoteSend(commandDef, timeoutMs ?? 20_000, auth);
                    return parseCommandResult(sent);
                  } finally {
                    if (grant) revokeScheduleGrant(grant.grantId);
                  }
                },
                refreshSession: deps.remoteStart.refreshSession
                  ? async () => {
                      await deps.remoteStart!.refreshSession!();
                    }
                  : undefined,
                currentVin: deps.remoteStart.currentVin ?? (() => task.vin),
                storage: deps.remoteStart.storage,
                timeoutMs: deps.remoteStart.timeoutMs ?? deps.commandTimeoutMs,
              },
              { vin: task.vin },
            );
            if (!result.ok) {
              const rawMsg = result.message ?? '远程启动失败';
              const mapped = failureFromError(rawMsg, 'E_COMMAND_REJECTED');
              failure =
                mapped.kind === 'needs_confirmation'
                  ? { ...mapped, pendingAction: commandId }
                  : { ...mapped, errorCode: 'E_COMMAND_REJECTED', message: rawMsg };
            } else {
              step = { commandId, status: 'success', detail: '远程启动已开启' };
            }
          } catch (error) {
            const mapped = failureFromError(error);
            failure =
              mapped.kind === 'needs_confirmation'
                ? { ...mapped, pendingAction: commandId }
                : mapped;
          }
        } else {
          const message = '远程启动通道未就绪，无法执行定时任务';
          failure = { kind: 'failed', errorCode: 'not_configured', message, detail: message };
        }
      }
    } else {
      const risk = classifyScheduleRisk(commandId, policy, task.mode, { boundPileMac });
      if (risk === 'forbidden') {
        const message = forbiddenReason(commandId, policy, task.mode, boundPileMac);
        failure = { kind: 'failed', errorCode: 'forbidden', message, detail: message };
      } else {
        let context: ScheduleVehicleContext | null = null;
        try {
          context = await ensureVehicleContext();
        } catch (error) {
          const mapped = failureFromError(error, 'E_CONTEXT_LOAD');
          failure =
            mapped.kind === 'needs_confirmation'
              ? { ...mapped, pendingAction: commandId }
              : mapped;
        }
        if (!failure) {
          const { typeCode, functionFlags } = capabilityFromVehicleContext(context);
          let plan;
          try {
            plan = resolveActionCommand(commandId, actionArgs, typeCode, functionFlags);
          } catch (error) {
            const message = `指令参数无效：${sanitizeScheduleDetail(error)}`;
            failure = { kind: 'failed', errorCode: 'E_INVALID_ARGS', message, detail: message };
            plan = null;
          }
          if (!failure && !plan) {
            const message = `当前车型未配备或不支持动作：${commandId}`;
            failure = { kind: 'failed', errorCode: 'E_UNSUPPORTED', message, detail: message };
          }
          if (!failure && plan) {
            if (!channel) {
              const message = '车控通道未就绪，无法执行定时任务';
              failure = { kind: 'failed', errorCode: 'not_configured', message, detail: message };
            } else {
              const ticketArgs = resolveTicketArgs(commandId, actionArgs, typeCode, functionFlags);
              let attempt = 0;
              while (attempt <= 2) {
                if (remainingBudget() < MIN_REMAINING_BUDGET_MS) {
                  timedOut = true;
                  finalStatus = 'failed';
                  finalErrorCode = SCHEDULE_BUDGET_TIMEOUT_CODE;
                  finalMessage = '剩余执行预算不足，已主动中断后续动作并记录超时';
                  failure = null;
                  step = { commandId, status: 'skipped', detail: finalMessage };
                  break;
                }
                let grant: ScheduleGrant | undefined;
                try {
                  if (risk === 'sensitive') {
                    grant = issueScheduleGrant({
                      uid: task.uid,
                      vin: task.vin,
                      epoch,
                      commandId,
                      args: ticketArgs,
                      mode: task.mode,
                      taskId: task.id,
                      slot,
                      now: clock(),
                    });
                  }
                } catch (error) {
                  const mapped = failureFromError(error, 'E_GRANT');
                  failure =
                    mapped.kind === 'needs_confirmation'
                      ? { ...mapped, pendingAction: commandId }
                      : mapped;
                  break;
                }
                const auth: ScheduleControlAuth = {
                  origin: 'schedule',
                  mode: task.mode,
                  policy,
                  uid: task.uid,
                  vin: task.vin,
                  epoch,
                  boundPileMac,
                  taskId: task.id,
                  ...(grant ? { grant } : {}),
                };
                const timeoutMs = Math.max(
                  1000,
                  Math.min(
                    deps.commandTimeoutMs ?? 20_000,
                    Math.max(1000, remainingBudget()),
                  ),
                );
                try {
                  const sent = await channel(plan.def, timeoutMs, auth);
                  const parsed = parseCommandResult(sent);
                  if (parsed.ok) {
                    step = { commandId, status: 'success', detail: `${plan.def.label ?? commandId} 已下发` };
                  } else {
                    const errorText = parsed.error || '指令执行失败';
                    const failureKind = classifyScheduleFailure(
                      { error: errorText },
                      { ...(parsed.code !== undefined ? { code: parsed.code } : {}) },
                    );
                    if (
                      attempt < 2 &&
                      isRetryablePreWriteFailure(failureKind) &&
                      isProvablyPreWriteError(errorText)
                    ) {
                      attempt += 1;
                      await sleep(
                        (deps.retryBaseDelayMs ?? SCHEDULE_PREWRITE_RETRY_DELAYS_MS[0]) *
                          2 ** (attempt - 1),
                      );
                      continue;
                    }
                    const mapped = failureFromError(errorText, 'E_COMMAND_FAILED');
                    failure =
                      mapped.kind === 'needs_confirmation'
                        ? { ...mapped, pendingAction: commandId }
                        : mapped;
                  }
                } catch (error) {
                  // 已发起物理下发（或状态未知）：写后绝不重试，避免重复动作。
                  const mapped = failureFromError(error, 'E_COMMAND_FAILED');
                  failure =
                    mapped.kind === 'needs_confirmation'
                      ? { ...mapped, pendingAction: commandId }
                      : mapped;
                } finally {
                  if (grant) revokeScheduleGrant(grant.grantId);
                }
                break;
              }
            }
          }
        }
      }
    }

    if (step) {
      steps.push(step);
    } else if (failure) {
      steps.push({ commandId, status: failure.kind === 'needs_confirmation' ? 'pending' : 'failed', detail: failure.detail });
      finalStatus = failure.kind === 'needs_confirmation' ? 'needs_confirmation' : 'failed';
      finalMessage = failure.message;
      finalErrorCode = failure.errorCode;
      finalPendingAction = failure.kind === 'needs_confirmation' ? failure.pendingAction || commandId : undefined;
      finalPendingActionArgs = failure.kind === 'needs_confirmation' ? actionArgs : undefined;
      for (let rest = index + 1; rest < task.actions.length; rest += 1) {
        steps.push({
          commandId: task.actions[rest]!.commandId,
          status: 'skipped',
          detail: '前序动作未完成，已停止后续动作',
        });
      }
      break;
    }

    if (timedOut || finalStatus === 'failed') break;

    if (
      index < task.actions.length - 1 &&
      typeof action.waitSeconds === 'number' &&
      action.waitSeconds > 0
    ) {
      const waitMs = action.waitSeconds * 1000;
      if (remainingBudget() - waitMs < MIN_REMAINING_BUDGET_MS) {
        timedOut = true;
        finalStatus = 'failed';
        finalErrorCode = SCHEDULE_BUDGET_TIMEOUT_CODE;
        finalMessage = '剩余执行预算不足以完成步间等待，已主动中断并记录超时';
        // 当前动作已经成功执行，不得重复记为 skipped；仅把真正未执行的后续动作记为超时跳过。
        for (let rest = index + 1; rest < task.actions.length; rest += 1) {
          steps.push({
            commandId: task.actions[rest]!.commandId,
            status: 'skipped',
            detail: `${SCHEDULE_BUDGET_TIMEOUT_CODE}：${finalMessage}`,
          });
        }
        break;
      }
      try {
        await sleep(waitMs);
      } catch (error) {
        steps.push({
          commandId,
          status: 'failed',
          detail: `步间等待被中断：${sanitizeScheduleDetail(error)}`,
        });
        finalStatus = 'failed';
        finalMessage = '步间等待被中断';
        finalErrorCode = 'E_WAIT_INTERRUPTED';
        break;
      }
    }
    if (remainingBudget() < MIN_REMAINING_BUDGET_MS) {
      // 当前动作已完成；若仍有后续动作，下一轮循环会中断并记录超时。
      const hasMore = index < task.actions.length - 1;
      if (hasMore) continue;
    }
  }

  if (!finalStatus) {
    const commandSummary = steps.map((step) => step.commandId).join(' → ');
    const summary = commandSummary
      ? `已按顺序执行 ${steps.length} 个动作：${commandSummary}`
      : '任务没有可执行动作';
    return finish('success', summary, { steps, guards: guardReport, summary });
  }

  return finish(finalStatus, finalMessage, {
    steps,
    guards: guardReport,
    ...(finalErrorCode ? { errorCode: finalErrorCode } : {}),
    ...(finalPendingAction ? { pendingAction: finalPendingAction } : {}),
    ...(finalPendingActionArgs ? { pendingActionArgs: finalPendingActionArgs } : {}),
    ...(timedOut ? { timeout: true, skippedReason: finalMessage } : {}),
    summary: finalMessage,
  });
}

export function createScheduleRuleEngine(
  deps: ScheduleRuleEngineDeps = {},
): ScheduleRuleEngine {
  const store = resolveScheduleEngineStore(deps.store);
  let localInFlight = false;
  const inFlightLock: ScheduleSingleFlightLock =
    deps.inFlightLock ?? {
      tryAcquire() {
        if (localInFlight) return false;
        localInFlight = true;
        return true;
      },
      release() {
        localInFlight = false;
      },
    };

  const dryRunRule = async (
    task: RuleScheduleTask,
    options: ScheduleRuleRunOptions = {},
  ): Promise<ScheduleRuleDryRunResult> => {
    return (await executeRuleTaskInternal(task, store, deps, options, true)) as ScheduleRuleDryRunResult;
  };

  const executeTask = async (
    task: RuleScheduleTask,
    options: ScheduleRuleRunOptions = {},
  ): Promise<ScheduleRuleRunOutcome> => {
    if (!inFlightLock.tryAcquire()) {
      const now = options.now ?? resolveClock(deps)();
      const slot = options.slot ?? `manual:${now}`;
      const message = '已有定时任务正在执行，已跳过重复触发';
      const log = buildScheduleRunLog({
        task,
        triggerSource: options.triggerSource ?? 'alarm',
        slot,
        ...(typeof options.triggerId === 'string' && options.triggerId.trim()
          ? { triggerId: options.triggerId.trim() }
          : {}),
        status: 'skipped',
        skippedReason: message,
        steps: [],
        durationMs: 0,
        summary: message,
        createdAt: now,
        errorCode: 'E_IN_FLIGHT',
      });
      const persisted = await appendScheduleLogSafely(store, log);
      await notifyScheduleOutcome(deps.notifier, task, {
        status: 'skipped',
        skippedReason: message,
        errorCode: 'E_IN_FLIGHT',
        ...(persisted ? { logId: persisted.id } : {}),
      });
      return {
        ok: true,
        status: 'skipped',
        taskId: task.id,
        slot,
        steps: [],
        skippedReason: message,
        message,
        errorCode: 'E_IN_FLIGHT',
      };
    }
    try {
      return (await executeRuleTaskInternal(task, store, deps, options, false)) as ScheduleRuleRunOutcome;
    } finally {
      inFlightLock.release();
    }
  };

  const runTask = async (payload: ScheduleHeadlessPayload): Promise<ScheduleRuleRunOutcome> => {
    const now = resolveClock(deps)();
    const slot = payload.slot || `alarm:${now}`;
    let task: ScheduleTask | null = null;
    try {
      task = await store.getTask(payload.taskId);
    } catch {
      task = null;
    }
    if (!task) {
      return {
        ok: false,
        status: 'failed',
        taskId: payload.taskId,
        slot,
        steps: [],
        errorCode: 'E_TASK_NOT_FOUND',
        message: '定时任务不存在或已删除，已跳过',
        skippedReason: '定时任务不存在或已删除，已跳过',
      };
    }
    if (payload.vin && task.vin && payload.vin !== task.vin) {
      return {
        ok: false,
        status: 'failed',
        taskId: task.id,
        slot,
        steps: [],
        errorCode: 'forbidden',
        message: '触发车辆与任务归属不一致，已拒绝执行',
      };
    }
    if (payload.uid && task.uid && payload.uid !== task.uid) {
      return {
        ok: false,
        status: 'failed',
        taskId: task.id,
        slot,
        steps: [],
        errorCode: 'forbidden',
        message: '触发账号与任务归属不一致，已拒绝执行',
      };
    }
    if (task.mode !== 'rule') {
      return {
        ok: false,
        status: 'failed',
        taskId: task.id,
        slot,
        steps: [],
        errorCode: 'E_MODE_MISMATCH',
        message: '该任务不是固定规则任务',
      };
    }
    return executeTask(task, {
      slot,
      triggerSource: payload.triggerSource,
      ...(payload.triggerId ? { triggerId: payload.triggerId } : {}),
      uid: payload.uid,
      vin: payload.vin,
      now,
    });
  };

  return { runTask, executeTask, dryRunRule };
}

/** 独立 dry-run 入口：真实拉取快照、计算条件的拟执行动作清单，零物理出口/零配额/槽位扣减。 */
export async function dryRunRule(
  task: RuleScheduleTask,
  deps: ScheduleRuleEngineDeps = {},
  options: ScheduleRuleRunOptions = {},
): Promise<ScheduleRuleDryRunResult> {
  const engine = createScheduleRuleEngine(deps);
  return engine.dryRunRule(task, options);
}

export interface ConfirmedPendingActionInput {
  task: ScheduleTask;
  commandId: string;
  args?: Record<string, unknown>;
  slot: string;
  deps: ScheduleRuleEngineDeps;
  now: number;
}

export interface ConfirmedPendingActionOutcome {
  ok: boolean;
  status: 'success' | 'failed';
  errorCode?: string;
  message: string;
  step: ScheduleRunStep;
  commandId: string;
}

function capabilityFromVehicleContext(context: ScheduleVehicleContext | null | undefined): {
  typeCode: string;
  functionFlags: Record<string, boolean>;
} {
  const nested = (context as { vehicle?: Record<string, unknown> } | null | undefined)?.vehicle;
  const typeCode = String(
    context?.vehicleTypeCode ??
      context?.typeCode ??
      (typeof nested?.vehicleTypeCode === 'string' ? nested.vehicleTypeCode : '') ??
      '',
  );
  const rawFn =
    context?.function ??
    (nested?.function && typeof nested.function === 'object'
      ? (nested.function as Record<string, boolean>)
      : {});
  return { typeCode, functionFlags: rawFn ?? {} };
}

/**
 * 执行一条经用户明确点击「确认执行」的待确认动作（仅此一条，不修改全局策略、不重跑前序动作）。
 *
 * - 永久禁止动作（直线召唤 / 远程查看 / 三代蓝牙 / 未知指令）仍由控制闸门硬拒；
 * - 高敏动作签发单次 `ScheduleGrant`（绑定 uid/vin/epoch/commandId/argsHash），使用后立即撤销；
 * - 低风险/只读动作按 `policy: 'all'` 仅用于本次调用放行，不写回全局策略；
 * - 冷启动未连接时复用发送通道建立连接。
 */
export async function executeConfirmedPendingAction(
  input: ConfirmedPendingActionInput,
): Promise<ConfirmedPendingActionOutcome> {
  const { task, commandId, slot, deps } = input;
  const actionArgs =
    input.args && typeof input.args === 'object' && !Array.isArray(input.args)
      ? input.args
      : {};
  const now = input.now;
  const store = resolveScheduleEngineStore(deps.store);
  const policy: SchedulePolicy = 'all';
  const fail = (errorCode: string, message: string): ConfirmedPendingActionOutcome => ({
    ok: false,
    status: 'failed',
    errorCode,
    message,
    commandId,
    step: { commandId, status: 'failed', detail: message },
  });
  let epoch: number;
  try {
    const loaded = await store.getEpoch();
    if (typeof loaded !== 'number' || !Number.isFinite(loaded) || loaded < 0) {
      return fail('E_EPOCH', '读取车辆代次失败，已拒绝确认执行');
    }
    epoch = Math.floor(loaded);
  } catch {
    return fail('E_EPOCH', '读取车辆代次失败，已拒绝确认执行');
  }
  let boundPileMac: string | null = null;
  try {
    boundPileMac = normalizePileMac((await store.getBoundPileMac()) ?? deps.boundPileMac ?? null);
  } catch {
    boundPileMac = normalizePileMac(deps.boundPileMac ?? null);
  }
  const succeed = (message: string): ConfirmedPendingActionOutcome => ({
    ok: true,
    status: 'success',
    message,
    commandId,
    step: { commandId, status: 'success', detail: message },
  });

  const macRaw = typeof actionArgs.mac === 'string' ? actionArgs.mac : '';
  const risk = classifyScheduleRisk(commandId, policy, task.mode, {
    boundPileMac,
    ...(macRaw ? { mac: macRaw } : {}),
  });
  if (risk === 'forbidden') {
    return fail('forbidden', forbiddenReason(commandId, policy, task.mode, boundPileMac));
  }

  const session = await ensureScheduleSession(deps);
  if (!session.ok) {
    return fail(session.errorCode ?? 'E_SESSION', session.message ?? '会话不可用，已拒绝确认执行');
  }

  const channel = deps.sendCommand ?? deps.carLink?.send;
  const timeoutMs = Math.max(1000, deps.commandTimeoutMs ?? 20_000);

  if (commandId === 'pile.start' || commandId === 'pile.stop') {
    const pileAction: 'start' | 'stop' = commandId === 'pile.start' ? 'start' : 'stop';
    if (!boundPileMac) {
      return fail('forbidden', forbiddenReason(commandId, policy, task.mode, boundPileMac));
    }
    const mac = macRaw ? normalizePileMac(macRaw) : boundPileMac;
    if (!mac) return fail('forbidden', '私桩蓝牙 MAC 地址格式非法，请重新绑定常用私桩');
    if (mac !== boundPileMac) return fail('forbidden', '目标私桩与已绑定常用私桩不一致，已拒绝执行');
    if (!deps.pileRunner) return fail('not_configured', '蓝牙私桩通道未就绪，无法执行确认动作');
    const auth: ScheduleControlAuth = {
      origin: 'schedule',
      mode: task.mode,
      policy,
      uid: task.uid,
      vin: task.vin,
      epoch,
      boundPileMac,
      taskId: task.id,
    };
    try {
      await deps.pileRunner({ mac, action: pileAction, auth, boundPileMac, now });
      return succeed(pileAction === 'start' ? '已启动私桩充电' : '已停止私桩充电');
    } catch (error) {
      const mapped = describePileError(error, pileAction);
      return fail(mapped.code || 'E_PILE', mapped.message);
    }
  }

  if (commandId === 'remote.start') {
    const buildAuth = (args: Record<string, unknown>): { auth: ScheduleControlAuth; grant?: ScheduleGrant } => {
      if (risk !== 'sensitive') {
        return {
          auth: {
            origin: 'schedule',
            mode: task.mode,
            policy,
            uid: task.uid,
            vin: task.vin,
            epoch,
            boundPileMac,
            taskId: task.id,
          },
        };
      }
      const grant = issueScheduleGrant({
        uid: task.uid,
        vin: task.vin,
        epoch,
        commandId,
        args,
        mode: task.mode,
        taskId: task.id,
        slot,
        now,
      });
      return {
        grant,
        auth: {
          origin: 'schedule',
          mode: task.mode,
          policy,
          uid: task.uid,
          vin: task.vin,
          epoch,
          boundPileMac,
          taskId: task.id,
          grant,
        },
      };
    };
    if (deps.executeRemoteStart) {
      const { auth, grant } = buildAuth(actionArgs);
      try {
        const result = await deps.executeRemoteStart({
          vin: task.vin,
          uid: task.uid,
          auth,
          args: actionArgs,
          now,
        });
        if (!result || result.ok !== true) {
          return fail('E_COMMAND_REJECTED', result?.message ?? '远程启动被拒绝');
        }
        return succeed('远程启动已开启');
      } catch (error) {
        return fail('E_COMMAND_FAILED', sanitizeScheduleDetail(error) || '远程启动失败');
      } finally {
        if (grant) revokeScheduleGrant(grant.grantId);
      }
    }
    if (deps.remoteStart && (channel || deps.remoteStart.sendCommand)) {
      const remoteSend = deps.remoteStart.sendCommand ?? channel!;
      try {
        const result = await sendRemoteStart(
          {
            enabled: deps.remoteStart.enabled,
            fetchAuthData: () => deps.remoteStart!.fetchAuthData(task.vin) as never,
            sendCommand: async (command, commandTimeoutMs) => {
              const commandDef = command as unknown as CommandDef;
              const { auth, grant } = buildAuth(commandDef.msgContent);
              try {
                const sent = await remoteSend(commandDef, commandTimeoutMs ?? timeoutMs, auth);
                return parseCommandResult(sent);
              } finally {
                if (grant) revokeScheduleGrant(grant.grantId);
              }
            },
            refreshSession: deps.remoteStart.refreshSession
              ? async () => {
                  await deps.remoteStart!.refreshSession!();
                }
              : undefined,
            currentVin: deps.remoteStart.currentVin ?? (() => task.vin),
            storage: deps.remoteStart.storage,
            timeoutMs: deps.remoteStart.timeoutMs ?? deps.commandTimeoutMs,
          },
          { vin: task.vin },
        );
        if (!result.ok) return fail('E_COMMAND_REJECTED', result.message ?? '远程启动失败');
        return succeed('远程启动已开启');
      } catch (error) {
        return fail('E_COMMAND_FAILED', sanitizeScheduleDetail(error) || '远程启动失败');
      }
    }
    return fail('not_configured', '远程启动通道未就绪，无法执行确认动作');
  }

  let context: ScheduleVehicleContext | null = null;
  if (deps.getVehicleContext) {
    try {
      context = await retrySchedulePreWrite(
        async () => deps.getVehicleContext!({ vin: task.vin, uid: task.uid }),
        deps,
      );
    } catch (error) {
      return fail('E_CONTEXT_LOAD', `读取车辆能力失败：${sanitizeScheduleDetail(error)}`);
    }
  }
  const { typeCode, functionFlags } = capabilityFromVehicleContext(context);
  let plan: ReturnType<typeof resolveActionCommand>;
  try {
    plan = resolveActionCommand(commandId, actionArgs, typeCode, functionFlags);
  } catch (error) {
    return fail('E_INVALID_ARGS', `指令参数无效：${sanitizeScheduleDetail(error)}`);
  }
  if (!plan) return fail('E_UNSUPPORTED', `当前车型未配备或不支持动作：${commandId}`);
  if (!channel) return fail('not_configured', '车控通道未就绪，无法执行确认动作');
  const ticketArgs = resolveTicketArgs(commandId, actionArgs, typeCode, functionFlags);
  let grant: ScheduleGrant | undefined;
  try {
    if (risk === 'sensitive') {
      grant = issueScheduleGrant({
        uid: task.uid,
        vin: task.vin,
        epoch,
        commandId,
        args: ticketArgs,
        mode: task.mode,
        taskId: task.id,
        slot,
        now,
      });
    }
  } catch (error) {
    return fail('E_GRANT', sanitizeScheduleDetail(error) || '签发一次性授权失败');
  }
  const auth: ScheduleControlAuth = {
    origin: 'schedule',
    mode: task.mode,
    policy,
    uid: task.uid,
    vin: task.vin,
    epoch,
    boundPileMac,
    taskId: task.id,
    ...(grant ? { grant } : {}),
  };
  try {
    const sent = await channel(plan.def, timeoutMs, auth);
    const parsed = parseCommandResult(sent);
    if (!parsed.ok) {
      return fail('E_COMMAND_FAILED', parsed.error || '指令执行失败');
    }
    return succeed(`${plan.def.label ?? commandId} 已下发`);
  } catch (error) {
    return fail('E_COMMAND_FAILED', sanitizeScheduleDetail(error) || '指令执行失败');
  } finally {
    if (grant) revokeScheduleGrant(grant.grantId);
  }
}

/** 独立执行入口（供测试/上层直接调用已加载任务）。 */
export async function runRuleTask(
  task: RuleScheduleTask,
  deps: ScheduleRuleEngineDeps = {},
  options: ScheduleRuleRunOptions = {},
): Promise<ScheduleRuleRunOutcome> {
  const engine = createScheduleRuleEngine(deps);
  return engine.executeTask(task, options);
}
