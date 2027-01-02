/**
 * 定时任务公共契约（Issue #62，Wave 0 前置基座）。
 *
 * 纯类型与纯函数常量，零 IO、零运行时依赖：供 `ai-control-gate.ts`、
 * `apps/mobile/src/core/schedule-store.ts`、`schedule-task-registry.ts`、Sub-2 原生调度
 * 与 Sub-3 后台运行器共享，Node 单测可直接 import。
 */
import type { ConditionExpr, TriggerExpr } from './schedule-expr.ts';

function safeDescribe(value: unknown): string {
  if (typeof value === 'string') return JSON.stringify(value);
  if (
    typeof value === 'number' ||
    typeof value === 'boolean' ||
    value === null ||
    value === undefined
  ) {
    return String(value);
  }
  if (typeof value === 'bigint') return `${value.toString()}n`;
  if (typeof value === 'symbol') return value.toString();
  if (typeof value === 'function') return '[function]';
  try {
    const json = JSON.stringify(value);
    if (typeof json === 'string') {
      return json.length > 80 ? `${json.slice(0, 77)}...` : json;
    }
  } catch {
    // fall through
  }
  try {
    return Object.prototype.toString.call(value);
  } catch {
    return '[unprintable]';
  }
}

/** 三档高敏安全策略；缺失/非法值一律 fail-closed 回落 `deny`。 */
export type SchedulePolicy = 'deny' | 'rules_only' | 'all';

export const DEFAULT_SCHEDULE_POLICY: SchedulePolicy = 'deny';

/** 定时任务模式：固定规则或受控 AI。 */
export type ScheduleMode = 'rule' | 'agent';

/** 后台单次执行预算（ms）：AI 步数/规则步间等待都需落在 75–90s 窗口内。 */
export const SCHEDULE_BUDGET_MS = 75_000;
/** 无界面执行容器硬超时（ms）。 */
export const SCHEDULE_HEADLESS_TIMEOUT_MS = 90_000;
/** AI 定时任务单次最多工具步数。 */
export const SCHEDULE_MAX_TOOL_STEPS = 3;
/** 执行记录最多保留条数。 */
export const SCHEDULE_MAX_LOGS = 200;
/** 执行记录保留天数。 */
export const SCHEDULE_LOG_RETENTION_DAYS = 7;
/** 同任务默认冷却（ms）。 */
export const SCHEDULE_DEFAULT_COOLDOWN_MS = 300_000;
/** 固定规则步间短等待仅允许的秒数。 */
export const SCHEDULE_ALLOWED_WAIT_SECONDS = [5, 10, 15, 30] as const;
/** 单规则累计等待上限（ms）。 */
export const SCHEDULE_MAX_TOTAL_WAIT_MS = 30_000;
/** 待人工确认动作的有效期（ms）；过期后拒绝执行并标记 expired。 */
export const SCHEDULE_PENDING_CONFIRM_TTL_MS = 10 * 60_000;

/** 规范化安全策略：非法/缺失值 fail-closed 回落 `deny`。 */
export function normalizeSchedulePolicy(raw: unknown): SchedulePolicy {
  return raw === 'rules_only' || raw === 'all' || raw === 'deny' ? raw : DEFAULT_SCHEDULE_POLICY;
}

/** 规范化蓝牙 MAC：严格匹配冒号/短横线/纯 12 位 hex 三种标准格式，输出大写冒号分隔；非法返回 null。 */
export function normalizePileMac(raw: string | null | undefined): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const isColon = /^[0-9a-fA-F]{2}(?::[0-9a-fA-F]{2}){5}$/.test(trimmed);
  const isDash = /^[0-9a-fA-F]{2}(?:-[0-9a-fA-F]{2}){5}$/.test(trimmed);
  const isPlain = /^[0-9a-fA-F]{12}$/.test(trimmed);
  if (!isColon && !isDash && !isPlain) return null;
  const compact = trimmed.replace(/[:-]/g, '').toUpperCase();
  return compact
    .match(/.{2}/g)!
    .join(':');
}

/** 单步等待校验结果。 */
export interface ScheduleWaitValidation {
  ok: boolean;
  totalWaitMs: number;
  reason?: string;
}

/** 校验单个步间等待秒数：只允许 5 / 10 / 15 / 30 秒。 */
export function validateScheduleWaitSeconds(waitSeconds: unknown): { ok: boolean; reason?: string } {
  if (waitSeconds === undefined || waitSeconds === null) return { ok: true };
  if (
    typeof waitSeconds !== 'number' ||
    !Number.isInteger(waitSeconds) ||
    !(SCHEDULE_ALLOWED_WAIT_SECONDS as readonly number[]).includes(waitSeconds)
  ) {
    return {
      ok: false,
      reason: `不支持的步间等待 ${safeDescribe(waitSeconds)}s：仅允许 ${SCHEDULE_ALLOWED_WAIT_SECONDS.join('/')} 秒`,
    };
  }
  return { ok: true };
}

/** 规则动作：单条云端/蓝牙命令，可在步后等待 5/10/15/30 秒。 */
export interface ScheduleAction {
  commandId: string;
  args?: Record<string, unknown>;
  /** 本步执行完成后的等待秒数；仅允许 5 / 10 / 15 / 30。 */
  waitSeconds?: number;
}

/** 校验一条规则的全部动作：等待取值合法且累计 ≤ 30s（30_000ms）。 */
export function validateScheduleActionWaits(
  actions: readonly ScheduleAction[],
): ScheduleWaitValidation {
  if (!Array.isArray(actions)) {
    return { ok: false, totalWaitMs: 0, reason: '规则动作列表非法' };
  }
  let totalWaitMs = 0;
  for (const action of actions) {
    if (!action || typeof action !== 'object' || Array.isArray(action)) {
      return { ok: false, totalWaitMs, reason: '规则动作列表包含非法元素' };
    }
    if (typeof action.commandId !== 'string' || !action.commandId.trim()) {
      return { ok: false, totalWaitMs, reason: '规则动作缺少有效 commandId' };
    }
    const wait = validateScheduleWaitSeconds(action.waitSeconds);
    if (!wait.ok) return { ok: false, totalWaitMs, reason: wait.reason };
    if (typeof action.waitSeconds === 'number') totalWaitMs += action.waitSeconds * 1000;
  }
  if (totalWaitMs > SCHEDULE_MAX_TOTAL_WAIT_MS) {
    return {
      ok: false,
      totalWaitMs,
      reason: `单规则累计等待 ${totalWaitMs / 1000}s 超过 ${SCHEDULE_MAX_TOTAL_WAIT_MS / 1000}s 上限`,
    };
  }
  return { ok: true, totalWaitMs };
}

/** 通知策略：每次通知 / 仅失败或待确认通知 / 静默。 */
export type ScheduleNotifyMode = 'every' | 'failure_only' | 'silent';

/**
 * 触发方式。
 *
 * - `'once'` 已停用：仅保留用于存量旧任务反序列化防崩溃，禁止新写入或调度。
 * - `'cron'` 使用标准 5 段 Cron 表达式（见 `ScheduleTrigger.expr`）。
 */
export type ScheduleTriggerKind = 'cron' | 'daily' | 'workdays' | 'weekends' | 'custom' | 'once';

/** 可新建/可排程的触发类型（不含仅用于存量反序列化识别的 `once`）。 */
export const SCHEDULE_ACTIVE_TRIGGER_KINDS = [
  'daily',
  'workdays',
  'weekends',
  'custom',
  'cron',
] as const;

export type ScheduleActiveTriggerKind = (typeof SCHEDULE_ACTIVE_TRIGGER_KINDS)[number];

/** 已停用的旧版触发类型；仅允许旧数据读取，禁止新建/新排程。 */
export const SCHEDULE_LEGACY_TRIGGER_KINDS = ['once'] as const;

export type ScheduleLegacyTriggerKind = (typeof SCHEDULE_LEGACY_TRIGGER_KINDS)[number];

export function isLegacyScheduleTriggerKind(kind: unknown): kind is ScheduleLegacyTriggerKind {
  return kind === 'once';
}

export function isActiveScheduleTriggerKind(kind: unknown): kind is ScheduleActiveTriggerKind {
  return (
    typeof kind === 'string' &&
    (SCHEDULE_ACTIVE_TRIGGER_KINDS as readonly string[]).includes(kind)
  );
}

/** 新建/新排程触发类型校验：`once` 与未知类型一律拒绝，不抛异常。 */
export function validateNewScheduleTriggerKind(
  kind: unknown,
): { ok: boolean; code?: string; message?: string } {
  if (isActiveScheduleTriggerKind(kind)) return { ok: true };
  if (isLegacyScheduleTriggerKind(kind)) {
    return {
      ok: false,
      code: 'E_TRIGGER_ONCE_LEGACY',
      message: '旧版一次性触发 once 仅用于存量数据识别，禁止新建或新排程',
    };
  }
  return {
    ok: false,
    code: 'E_TRIGGER_KIND_INVALID',
    message: `不支持的触发类型：${safeDescribe(kind)}`,
  };
}

/** 标准 5 段 Cron 统一错误码（Kotlin 侧镜像同字面量）。 */
export const SCHEDULE_CRON_ERROR_CODES = [
  'E_CRON_FIELD_COUNT',
  'E_CRON_OUT_OF_RANGE',
  'E_CRON_RANGE_ORDER',
  'E_CRON_STEP_INVALID',
  'E_CRON_SYNTAX',
  'E_CRON_NO_OCCURRENCE',
] as const;

/** 标准 5 段 Cron 错误码联合类型。 */
export type ScheduleCronErrorCode = (typeof SCHEDULE_CRON_ERROR_CODES)[number];

/** 标准 5 段 Cron 校验成功结果（含规范化表达式与展开字段，供纯函数调用方复用）。 */
export interface ScheduleCronValidationSuccess {
  ok: true;
  normalized: string;
  minute: number[];
  hour: number[];
  dom: number[];
  month: number[];
  dow: number[];
  domRestricted: boolean;
  dowRestricted: boolean;
}

export interface ScheduleCronValidationFailure {
  ok: false;
  code: ScheduleCronErrorCode;
  message: string;
}

export type ScheduleCronValidationResult =
  | ScheduleCronValidationSuccess
  | ScheduleCronValidationFailure;

const SCHEDULE_CRON_FIELD_DEFS = [
  { key: 'minute', label: '分钟', min: 0, max: 59 },
  { key: 'hour', label: '小时', min: 0, max: 23 },
  { key: 'dom', label: '日', min: 1, max: 31 },
  { key: 'month', label: '月', min: 1, max: 12 },
  { key: 'dow', label: '周', min: 0, max: 7 },
] as const;

const SCHEDULE_CRON_ERROR_MESSAGES: Record<ScheduleCronErrorCode, string> = {
  E_CRON_FIELD_COUNT: 'Cron 表达式必须为 5 段（分 时 日 月 周）',
  E_CRON_OUT_OF_RANGE: 'Cron 字段数值超出允许范围',
  E_CRON_RANGE_ORDER: 'Cron 范围起点不能大于终点',
  E_CRON_STEP_INVALID: 'Cron 步长必须为正整数，且左侧只能是 * 或 a-b 范围',
  E_CRON_SYNTAX: 'Cron 表达式语法非法（不支持名称、?、L、W、#、@ 宏）',
  E_CRON_NO_OCCURRENCE: 'Cron 表达式在 8 年内没有可触发时刻',
};

function cronFailure(code: ScheduleCronErrorCode, detail?: string): ScheduleCronValidationFailure {
  const base = SCHEDULE_CRON_ERROR_MESSAGES[code];
  return {
    ok: false,
    code,
    message: detail ? `${base}：${detail}` : base,
  };
}

function parseCronFieldValues(
  rawField: string,
  field: (typeof SCHEDULE_CRON_FIELD_DEFS)[number],
): { values: number[]; error?: ScheduleCronValidationFailure } {
  const items = rawField.split(',');
  const values = new Set<number>();
  const add = (value: number) => {
    values.add(field.key === 'dow' ? value % 7 : value);
  };
  for (const item of items) {
    if (!item) {
      return {
        values: [],
        error: cronFailure('E_CRON_SYNTAX', `${field.label}字段存在空列表项`),
      };
    }
    if (item.includes('/')) {
      const slash = item.indexOf('/');
      const left = item.slice(0, slash);
      const stepText = item.slice(slash + 1);
      if (!/^\d+$/.test(stepText) || Number(stepText) <= 0) {
        return {
          values: [],
          error: cronFailure('E_CRON_STEP_INVALID', `${field.label}字段步长 "${stepText}" 非法`),
        };
      }
      if (left !== '*' && !/^\d+-\d+$/.test(left)) {
        return {
          values: [],
          error: cronFailure('E_CRON_STEP_INVALID', `${field.label}字段步长左侧 "${left}" 非法`),
        };
      }
      const step = Number(stepText);
      let start: number;
      let end: number;
      if (left === '*') {
        start = field.min;
        end = field.max;
      } else {
        const [aText, bText] = left.split('-');
        start = Number(aText);
        end = Number(bText);
        if (
          !Number.isInteger(start) ||
          !Number.isInteger(end) ||
          start < field.min ||
          start > field.max ||
          end < field.min ||
          end > field.max
        ) {
          return {
            values: [],
            error: cronFailure('E_CRON_OUT_OF_RANGE', `${field.label}字段 ${left} 超出范围`),
          };
        }
        if (start > end) {
          return {
            values: [],
            error: cronFailure('E_CRON_RANGE_ORDER', `${field.label}字段范围 ${left} 起点大于终点`),
          };
        }
      }
      for (let value = start; value <= end; value += step) add(value);
      continue;
    }
    if (item === '*') {
      for (let value = field.min; value <= field.max; value += 1) add(value);
      continue;
    }
    if (/^\d+$/.test(item)) {
      const value = Number(item);
      if (value < field.min || value > field.max) {
        return {
          values: [],
          error: cronFailure('E_CRON_OUT_OF_RANGE', `${field.label}字段 ${item} 超出范围`),
        };
      }
      add(value);
      continue;
    }
    if (/^\d+-\d+$/.test(item)) {
      const [aText, bText] = item.split('-');
      const a = Number(aText);
      const b = Number(bText);
      if (a < field.min || a > field.max || b < field.min || b > field.max) {
        return {
          values: [],
          error: cronFailure('E_CRON_OUT_OF_RANGE', `${field.label}字段 ${item} 超出范围`),
        };
      }
      if (a > b) {
        return {
          values: [],
          error: cronFailure('E_CRON_RANGE_ORDER', `${field.label}字段范围 ${item} 起点大于终点`),
        };
      }
      for (let value = a; value <= b; value += 1) add(value);
      continue;
    }
    return {
      values: [],
      error: cronFailure('E_CRON_SYNTAX', `${field.label}字段包含不支持的语法 "${item}"`),
    };
  }
  return { values: [...values].sort((a, b) => a - b) };
}

function cronDaysInMonth(year: number, month: number): number {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

function cronDayMatches(
  ast: Pick<
    ScheduleCronValidationSuccess,
    'dom' | 'dow' | 'domRestricted' | 'dowRestricted'
  >,
  year: number,
  month: number,
  day: number,
): boolean {
  const domMatch = ast.dom.includes(day);
  const dow = new Date(Date.UTC(year, month - 1, day)).getUTCDay();
  const dowMatch = ast.dow.includes(dow);
  if (ast.domRestricted && ast.dowRestricted) return domMatch || dowMatch;
  if (ast.domRestricted) return domMatch;
  if (ast.dowRestricted) return dowMatch;
  return true;
}

function cronHasAnyDateOccurrence(
  ast: Pick<
    ScheduleCronValidationSuccess,
    'month' | 'dom' | 'dow' | 'domRestricted' | 'dowRestricted'
  >,
  startYear: number,
  startMonth: number,
  startDay: number,
): boolean {
  let year = startYear;
  let month = startMonth;
  let day = startDay;
  const limitYear = startYear + 8;
  while (year < limitYear || (year === limitYear && month === startMonth && day <= startDay)) {
    if (ast.month.includes(month) && cronDayMatches(ast, year, month, day)) return true;
    day += 1;
    if (day > cronDaysInMonth(year, month)) {
      day = 1;
      month += 1;
      if (month > 12) {
        month = 1;
        year += 1;
      }
    }
  }
  return false;
}

/**
 * 校验标准 5 段 Cron 表达式（与 `schedule-cron-vectors.json` 规则一致）：
 * 禁止 @macro、英文星期、`?`/`L`/`W`/`#`、步长 0、越界与倒序区间，并检查 8 年内可触发。
 */
export function validateScheduleCronExpression(expr: unknown): ScheduleCronValidationResult {
  if (typeof expr !== 'string') return cronFailure('E_CRON_FIELD_COUNT');
  const trimmed = expr.trim();
  if (!trimmed) return cronFailure('E_CRON_FIELD_COUNT');
  if (trimmed.startsWith('@')) return cronFailure('E_CRON_SYNTAX', '不支持 @daily 等宏');
  const rawFields = trimmed.split(/\s+/);
  if (rawFields.length !== 5) {
    return cronFailure('E_CRON_FIELD_COUNT', `当前为 ${rawFields.length} 段`);
  }
  const parsedFields: Record<(typeof SCHEDULE_CRON_FIELD_DEFS)[number]['key'], number[]> = {
    minute: [],
    hour: [],
    dom: [],
    month: [],
    dow: [],
  };
  for (let i = 0; i < SCHEDULE_CRON_FIELD_DEFS.length; i += 1) {
    const def = SCHEDULE_CRON_FIELD_DEFS[i]!;
    const result = parseCronFieldValues(rawFields[i]!, def);
    if (result.error) return result.error;
    parsedFields[def.key] = result.values;
  }
  const result: ScheduleCronValidationSuccess = {
    ok: true,
    normalized: rawFields.join(' '),
    minute: parsedFields.minute,
    hour: parsedFields.hour,
    dom: parsedFields.dom,
    month: parsedFields.month,
    dow: parsedFields.dow,
    domRestricted: rawFields[2] !== '*',
    dowRestricted: rawFields[4] !== '*',
  };
  if (!cronHasAnyDateOccurrence(result, 2026, 1, 1)) {
    return cronFailure('E_CRON_NO_OCCURRENCE');
  }
  return result;
}

/** 时间触发定义（本地时间 HH:mm 或标准 5 段 Cron 表达式）。 */
export interface ScheduleTrigger {
  kind: ScheduleTriggerKind;
  /** `HH:mm`（24 小时制）；非 `cron` 必填，`cron` 禁止设置。 */
  time?: string;
  /**
   * 标准 5 段 Cron 表达式（`minute hour dom month dow`）。
   * `kind === 'cron'` 时必填，与 `time` / `weekdays` 互斥。
   */
  expr?: string;
  /** `custom` 模式的星期列表（0=周日 … 6=周六）；`cron` 禁止设置。 */
  weekdays?: number[];
  /** 准点宽限窗口（秒）；缺省由运行器决定。 */
  windowSeconds?: number;
}

/** 执行前车况/环境守卫（纯数据，由 Sub-3 求值）。 */
export interface ScheduleGuards {
  minBatteryPercent?: number;
  requireOnline?: boolean;
  requirePileConnected?: boolean;
  maxOutsideTempC?: number;
  minOutsideTempC?: number;
  weather?: {
    allowRain?: boolean;
    minTempC?: number;
    maxTempC?: number;
  };
  phone?: {
    requireCharging?: boolean;
    minBatteryPercent?: number;
    requireWifi?: boolean;
  };
}

/** 任务公共字段。 */
export interface ScheduleTaskBase {
  id: string;
  uid: string;
  vin: string;
  title: string;
  enabled: boolean;
  trigger: ScheduleTrigger;
  /** 多触发器表达式树（Wave 1/2 新模型；缺省时回退旧 `trigger` 单触发器）。 */
  triggerExpr?: TriggerExpr;
  guards?: ScheduleGuards;
  notifyMode: ScheduleNotifyMode;
  maxDailyRuns: number;
  cooldownMs: number;
  externalTriggerEnabled: boolean;
  createdAt: number;
  updatedAt: number;
}

/** 固定规则任务：顺序动作列表。 */
export interface RuleScheduleTask extends ScheduleTaskBase {
  mode: 'rule';
  actions: ScheduleAction[];
  /** 限制条件表达式树（仅固定规则模式配置；AI 助手模式不含配置层限制条件）。 */
  conditionExpr?: ConditionExpr;
}

/** AI 任务：自然语言提示词，由受控 AI 上下文执行。 */
export interface AgentScheduleTask extends ScheduleTaskBase {
  mode: 'agent';
  prompt: string;
}

/** 定时任务联合类型。 */
export type ScheduleTask = RuleScheduleTask | AgentScheduleTask;

/** 触发来源（Wave 0 冻结全集；新增来源不得破坏旧日志反序列化）。 */
export const SCHEDULE_TRIGGER_SOURCES = [
  'alarm',
  'external',
  'manual',
  'ble',
  'poll',
  'phone',
] as const;

export type ScheduleTriggerSource = (typeof SCHEDULE_TRIGGER_SOURCES)[number];

/** BLE / 车辆近场与解闭锁事件全集（协议与原生桥共用，防止枚举漂移）。 */
export const SCHEDULE_BLE_EVENT_TYPES = [
  'connected',
  'disconnected',
  'near',
  'leave',
  'auto_unlock',
  'auto_lock',
  'unlock',
  'lock',
] as const;

export type ScheduleBleEventType = (typeof SCHEDULE_BLE_EVENT_TYPES)[number];

/** `alarms.v2` 复合键：(taskId, triggerId)。 */
export interface ScheduleAlarmKeyV2 {
  taskId: string;
  triggerId: string;
}

/** 前缀保证 v2 复合键与旧版单键（裸 taskId）永不冲突。 */
export const SCHEDULE_ALARM_KEY_V2_PREFIX = 'alarms.v2:';

function isNonEmptyKeyPart(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

/** 是否以保留前缀 `alarms.v2:` 开头（裸 V1 taskId 禁止使用，防与 V2 复合键伪造碰撞）。 */
export function isReservedScheduleAlarmKeyV2TaskId(taskId: unknown): boolean {
  return typeof taskId === 'string' && taskId.trim().startsWith(SCHEDULE_ALARM_KEY_V2_PREFIX);
}

/** 旧版裸 V1 taskId 合法性：非空字符串且不得占用 `alarms.v2:` 保留前缀。 */
export function isValidLegacyScheduleAlarmTaskId(taskId: unknown): taskId is string {
  return isNonEmptyKeyPart(taskId) && !isReservedScheduleAlarmKeyV2TaskId(taskId);
}

/** 确定性编码 `alarms.v2` 复合键；非法入参/保留前缀 taskId 返回 null。 */
export function encodeScheduleAlarmKeyV2(
  input: ScheduleAlarmKeyV2 | null | undefined,
): string | null {
  if (
    !input ||
    typeof input !== 'object' ||
    !isNonEmptyKeyPart(input.taskId) ||
    !isNonEmptyKeyPart(input.triggerId) ||
    isReservedScheduleAlarmKeyV2TaskId(input.taskId)
  ) {
    return null;
  }
  return `${SCHEDULE_ALARM_KEY_V2_PREFIX}${JSON.stringify([input.taskId, input.triggerId])}`;
}

/** 解析 `alarms.v2` 复合键；旧版单键/非规范空白 JSON/保留前缀一律返回 null。 */
export function parseScheduleAlarmKeyV2(key: unknown): ScheduleAlarmKeyV2 | null {
  if (typeof key !== 'string' || !key.startsWith(SCHEDULE_ALARM_KEY_V2_PREFIX)) return null;
  const payload = key.slice(SCHEDULE_ALARM_KEY_V2_PREFIX.length);
  try {
    const parsed: unknown = JSON.parse(payload);
    if (!Array.isArray(parsed) || parsed.length !== 2) return null;
    if (!isNonEmptyKeyPart(parsed[0]) || !isNonEmptyKeyPart(parsed[1])) return null;
    if (isReservedScheduleAlarmKeyV2TaskId(parsed[0])) return null;
    // 拒绝含多余空白的非规范 JSON（必须与 encode 输出逐字节一致）。
    if (JSON.stringify(parsed) !== payload) return null;
    return { taskId: parsed[0], triggerId: parsed[1] };
  } catch {
    return null;
  }
}

export function isScheduleAlarmKeyV2(key: unknown): boolean {
  return parseScheduleAlarmKeyV2(key) !== null;
}

/** 旧版 3 元组 slots key：`[taskId, slot, vin]`。 */
export interface ScheduleSlotKeyV1 {
  taskId: string;
  slot: string;
  vin: string;
}

/** 新版 4 元组 slots key：`[taskId, slot, vin, triggerId]`（前 3 位与旧版同构兼容）。 */
export interface ScheduleSlotKeyV2 extends ScheduleSlotKeyV1 {
  triggerId: string;
}

export type ParsedScheduleSlotKey =
  | ({ version: 1 } & ScheduleSlotKeyV1)
  | ({ version: 2 } & ScheduleSlotKeyV2);

/** 编码旧版 3 元组 slots key（与 `schedule-store.ts` 既有格式一致）；非法入参返回 null。 */
export function encodeScheduleSlotKeyV1(
  input: ScheduleSlotKeyV1 | null | undefined,
): string | null {
  if (
    !input ||
    typeof input !== 'object' ||
    !isNonEmptyKeyPart(input.taskId) ||
    !isNonEmptyKeyPart(input.slot) ||
    !isNonEmptyKeyPart(input.vin)
  ) {
    return null;
  }
  return JSON.stringify([input.taskId, input.slot, input.vin]);
}

/** 编码新版 4 元组 slots key；非法入参返回 null。 */
export function encodeScheduleSlotKeyV2(
  input: ScheduleSlotKeyV2 | null | undefined,
): string | null {
  if (
    !input ||
    typeof input !== 'object' ||
    !isNonEmptyKeyPart(input.taskId) ||
    !isNonEmptyKeyPart(input.slot) ||
    !isNonEmptyKeyPart(input.vin) ||
    !isNonEmptyKeyPart(input.triggerId)
  ) {
    return null;
  }
  return JSON.stringify([input.taskId, input.slot, input.vin, input.triggerId]);
}

/** 解析 slots key：明确区分旧 3 元组（version=1）与新 4 元组（version=2），非法返回 null。 */
export function parseScheduleSlotKey(key: unknown): ParsedScheduleSlotKey | null {
  if (typeof key !== 'string') return null;
  try {
    const parsed: unknown = JSON.parse(key);
    if (!Array.isArray(parsed)) return null;
    if (parsed.length === 3) {
      if (
        !isNonEmptyKeyPart(parsed[0]) ||
        !isNonEmptyKeyPart(parsed[1]) ||
        !isNonEmptyKeyPart(parsed[2])
      ) {
        return null;
      }
      return { version: 1, taskId: parsed[0], slot: parsed[1], vin: parsed[2] };
    }
    if (parsed.length === 4) {
      if (
        !isNonEmptyKeyPart(parsed[0]) ||
        !isNonEmptyKeyPart(parsed[1]) ||
        !isNonEmptyKeyPart(parsed[2]) ||
        !isNonEmptyKeyPart(parsed[3])
      ) {
        return null;
      }
      return {
        version: 2,
        taskId: parsed[0],
        slot: parsed[1],
        vin: parsed[2],
        triggerId: parsed[3],
      };
    }
    return null;
  } catch {
    return null;
  }
}

export function parseLegacyScheduleSlotKey(key: unknown): ScheduleSlotKeyV1 | null {
  const parsed = parseScheduleSlotKey(key);
  return parsed && parsed.version === 1
    ? { taskId: parsed.taskId, slot: parsed.slot, vin: parsed.vin }
    : null;
}

export function parseScheduleSlotKeyV2(key: unknown): ScheduleSlotKeyV2 | null {
  const parsed = parseScheduleSlotKey(key);
  return parsed && parsed.version === 2
    ? {
        taskId: parsed.taskId,
        slot: parsed.slot,
        vin: parsed.vin,
        triggerId: parsed.triggerId,
      }
    : null;
}

/** 低频车况轮询档位（#72：15 / 30 默认 / 60 分钟）。 */
export const SCHEDULE_POLL_INTERVAL_MINUTES = [15, 30, 60] as const;

export type SchedulePollIntervalMinutes = (typeof SCHEDULE_POLL_INTERVAL_MINUTES)[number];

export const SCHEDULE_POLL_DEFAULT_INTERVAL_MINUTES: SchedulePollIntervalMinutes = 30;

/** `eventHistory.v1` 事件历史 schema 版本常量。 */
export const SCHEDULE_EVENT_HISTORY_SCHEMA = 'eventHistory.v1' as const;

export type ScheduleEventHistorySchemaVersion = typeof SCHEDULE_EVENT_HISTORY_SCHEMA;

/** 事件历史游标：按 `(occurredAt, eventId)` 稳定分页，避免同毫秒事件重复/漏读。 */
export interface ScheduleEventHistoryCursor {
  occurredAt: number;
  eventId: string;
}

/** 单条事件历史记录（`eventHistory.v1`）。 */
export interface ScheduleEventHistoryEntry {
  schemaVersion: ScheduleEventHistorySchemaVersion;
  eventId: string;
  source: ScheduleTriggerSource;
  type: string;
  occurredAt: number;
  payload: Record<string, unknown>;
}

/** 事件历史查询参数（cursor 为上一页返回的 nextCursor）。 */
export interface ScheduleEventHistoryQuery {
  cursor?: ScheduleEventHistoryCursor | null;
  limit?: number;
  source?: ScheduleTriggerSource;
  type?: string;
  since?: number;
  until?: number;
}

/** 事件历史分页结果。 */
export interface ScheduleEventHistoryPage {
  schemaVersion: ScheduleEventHistorySchemaVersion;
  entries: ScheduleEventHistoryEntry[];
  nextCursor: ScheduleEventHistoryCursor | null;
}

/** 日志执行状态。 */
export type ScheduleRunStatus = 'success' | 'skipped' | 'needs_confirmation' | 'failed';

/** 待人工确认动作的最终处置结果（防重放标记）。 */
export type SchedulePendingOutcome = 'confirmed' | 'dismissed' | 'expired';

const PENDING_SENSITIVE_KEY_RE = /token|password|passwd|passcode|secret|authorization|cookie|api[-_]?key|access[-_]?key|private[-_]?key|credential|otp|sms|ble[-_ ]?key|link[-_ ]?key|session[-_ ]?key|hmac[-_ ]?key|ssid/i;

function sanitizePendingValue(value: unknown, depth: number): unknown {
  if (value === null || value === undefined) return null;
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'boolean') return value;
  if (typeof value === 'string') {
    const redacted = value
      .replace(
        /(token|password|passwd|passcode|secret|authorization|api[-_]?key|ble[-_ ]?key|link[-_ ]?key|session[-_ ]?key|hmac[-_ ]?key|ssid)\s*[:=]\s*\S+/gi,
        '$1=[redacted]',
      )
      .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [redacted]')
      .replace(/XPBKTH\S*/gi, '[redacted]')
      .replace(/\b[0-9a-fA-F]{32,}\b/g, '[redacted]');
    return redacted.slice(0, 200);
  }
  if (depth >= 4) return '[truncated]';
  if (Array.isArray(value)) {
    return value.slice(0, 20).map((item) => sanitizePendingValue(item, depth + 1));
  }
  if (typeof value === 'object') {
    const out: Record<string, unknown> = {};
    let count = 0;
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      if (count >= 40) break;
      if (!key || PENDING_SENSITIVE_KEY_RE.test(key)) continue;
      out[key] = sanitizePendingValue(item, depth + 1);
      count += 1;
    }
    return out;
  }
  return null;
}

/** 脱敏待确认动作参数：剔除 token/密码/密钥类键并截断超长字符串/数组，绝不落盘明文凭证。 */
export function sanitizeSchedulePendingArgs(raw: unknown): Record<string, unknown> | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const out: Record<string, unknown> = {};
  let count = 0;
  for (const [key, item] of Object.entries(raw as Record<string, unknown>)) {
    if (count >= 40) break;
    if (!key || PENDING_SENSITIVE_KEY_RE.test(key)) continue;
    out[key] = sanitizePendingValue(item, 0);
    count += 1;
  }
  return count > 0 ? out : undefined;
}

/** 单步执行记录（白名单字段）。 */
export interface ScheduleRunStep {
  commandId: string;
  status: 'success' | 'skipped' | 'failed' | 'pending';
  detail?: string;
}

/**
 * 定时任务执行日志（白名单字段）。
 *
 * 写入前必经 `createRedactor` 与额外擦除，绝不落盘明文 VIN / 车牌 / 手机号 / 坐标 /
 * SSID / API Key / 蓝牙密钥。
 */
export interface ScheduleRunLog {
  id: string;
  taskId: string;
  taskTitle: string;
  mode: ScheduleMode;
  triggerSource: ScheduleTriggerSource;
  /** 命中的具体触发器 id（多触发器/表达式树归因；旧日志缺省）。 */
  triggerId?: string;
  slot: string;
  status: ScheduleRunStatus;
  skippedReason?: string;
  errorCode?: string;
  steps: ScheduleRunStep[];
  durationMs: number;
  redactedSummary: string;
  pendingAction?: string;
  /** 脱敏后的待确认动作参数（仅 needs_confirmation 日志写入）。 */
  pendingActionArgs?: Record<string, unknown>;
  /** 待确认动作处置完成时刻（防重放；undefined 表示仍待确认）。 */
  pendingResolvedAt?: number;
  /** 待确认动作最终处置结果（confirmed / dismissed / expired）。 */
  pendingOutcome?: SchedulePendingOutcome;
  createdAt: number;
}

/**
 * 定时任务一次性授权凭证（Issue #62）。
 *
 * 强绑定 `uid + vin + epoch + commandId + argsHash`，带过期时刻与单次消费语义；
 * 由 `ai-control-gate.ts` 的 `issueScheduleGrant` 签发并登记，切车/登出递增 epoch
 * 或显式撤销后立即失效。
 */
export interface ScheduleGrant {
  grantId: string;
  uid: string;
  vin: string;
  epoch: number;
  commandId: string;
  /** 规范化参数的短哈希（与 `ai-control-gate.ts` 的 canonicalArgsHash 对齐）。 */
  argsHash: string;
  mode: ScheduleMode;
  taskId?: string;
  slot?: string;
  issuedAt: number;
  expiresAt: number;
}

/** 定时任务控制鉴权上下文（`origin: 'schedule'`）。 */
export interface ScheduleControlAuth {
  origin: 'schedule';
  mode: ScheduleMode;
  /** 当前安全策略；缺省/非法由闸门 fail-closed 视为 `deny`。 */
  policy?: SchedulePolicy;
  uid?: string;
  vin?: string;
  epoch?: number;
  /** 已绑定常用私桩 MAC；未绑定则 `pile.start/pile.stop` fail-closed 拒绝。 */
  boundPileMac?: string | null;
  /** 高敏动作的一次性授权凭证。 */
  grant?: ScheduleGrant | null;
  taskId?: string;
}

/** 无界面执行入参（Sub-2 原生调度 → Sub-3 运行器）。 */
export interface ScheduleHeadlessPayload {
  taskId: string;
  slot: string;
  triggerSource: ScheduleTriggerSource;
  /** 命中的具体触发器 id（可选，兼容旧原生 payload）。 */
  triggerId?: string;
  /** 对应 eventHistory.v1 事件 id（可选）。 */
  eventId?: string;
  vin: string;
  uid: string;
  token?: string;
  enqueuedAt?: number;
}

/** 执行结果（供 Headless 入口回写日志/通知）。 */
export interface ScheduleTaskRunResult {
  ok: boolean;
  status: ScheduleRunStatus;
  errorCode?: string;
  message?: string;
}

/** Sub-3 注册到解耦接缝的执行器。 */
export type ScheduleTaskRunner = (
  payload: ScheduleHeadlessPayload,
) => Promise<ScheduleTaskRunResult> | ScheduleTaskRunResult;

/** Sub-2 `native-schedule.ts` 实现的独立原生调度桥契约（不修改 `native.ts`）。 */
export interface NativeScheduleBridge {
  scheduleAlarm(input: {
    taskId: string;
    triggerId?: string;
    triggerAt: number;
    slot: string;
    title?: string;
  }): Promise<void> | void;
  cancelAlarm(taskId: string): Promise<void> | void;
  cancelAllAlarms(): Promise<void> | void;
  canScheduleExactAlarms?(): Promise<boolean> | boolean;
  requestExactAlarmPermission?(): Promise<boolean> | boolean;
  notify?(input: {
    taskId: string;
    title: string;
    body: string;
    logId?: string;
  }): Promise<void> | void;
  cancelNotification?(taskId: string): Promise<void> | void;
}
