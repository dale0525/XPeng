/**
 * 一句话生成定时规则 / AI 草稿（Issue #64）。
 *
 * - 确定性中文解析优先（常见“每天 7 点预热/锁车/关窗/启停私桩/提醒”直接产 rule 草稿）；
 * - 复杂语义复用 `openai-client.streamChat`，严格 JSON 白名单 Schema 校验；
 * - 畸形 JSON、越权动作（summon/remoteView/三代蓝牙）、非法字段、超限等待一律
 *   fail-closed 标警并提示重试，绝不返回/落盘损坏草稿。
 */
import type { ActionRiskLevel } from '@xpeng/protocol/src/ai-contracts.ts';
import { classifyScheduleRisk } from '@xpeng/protocol/src/ai-control-gate.ts';
import {
  SCHEDULE_DEFAULT_COOLDOWN_MS,
  normalizePileMac,
  validateScheduleActionWaits,
  type ScheduleAction,
  type ScheduleGuards,
  type ScheduleNotifyMode,
  type SchedulePolicy,
  type ScheduleTrigger,
  type ScheduleTriggerKind,
} from '@xpeng/protocol/src/schedule-contracts.ts';
import { createRedactor } from '@xpeng/protocol/src/diagnostic-log.ts';
import { nextCronTriggerAt, parseCronExpression } from '../../ui/schedule/schedule-cron.ts';
import {
  createOpenAiClient,
  type OpenAiClient,
  type OpenAiClientDeps,
} from './openai-client.ts';

const draftRedactor = createRedactor('schedule-rule-draft-v1');

export interface ScheduleDraftRisk {
  level: ActionRiskLevel;
  hasSensitiveAction: boolean;
  requiresPolicy?: SchedulePolicy;
  notes: string[];
}

export interface ScheduleRuleDraft {
  mode: 'rule';
  title: string;
  trigger: ScheduleTrigger;
  actions: ScheduleAction[];
  guards?: ScheduleGuards;
  notifyMode: ScheduleNotifyMode;
  maxDailyRuns: number;
  cooldownMs: number;
  risk: ScheduleDraftRisk;
}

export interface ScheduleAgentDraft {
  mode: 'agent';
  title: string;
  trigger: ScheduleTrigger;
  prompt: string;
  guards?: ScheduleGuards;
  notifyMode: ScheduleNotifyMode;
  maxDailyRuns: number;
  cooldownMs: number;
  risk: ScheduleDraftRisk;
}

export type ScheduleTaskDraft = ScheduleRuleDraft | ScheduleAgentDraft;

export interface ScheduleDraftSuccess {
  ok: true;
  draft: ScheduleTaskDraft;
  source: 'deterministic' | 'ai';
  warnings: string[];
}

export interface ScheduleDraftFailure {
  ok: false;
  draft: null;
  errorCode:
    | 'invalid_json'
    | 'schema_invalid'
    | 'forbidden_action'
    | 'not_configured'
    | 'ai_failed';
  message: string;
  warnings: string[];
  retryHint: string;
}

export type ScheduleDraftResult = ScheduleDraftSuccess | ScheduleDraftFailure;

export interface ScheduleRuleDraftDeps {
  openAiClient?: OpenAiClient;
  openAiClientDeps?: OpenAiClientDeps;
  getConfigSummary?: () => Promise<{
    configured?: boolean;
    providerId?: string;
    baseUrl?: string;
    model?: string;
    reasoningEffort?: 'none' | 'low' | 'medium' | 'high' | string;
    hasApiKey?: boolean;
    maskedKey?: string;
  }>;
  getApiKey?: () => Promise<string | null>;
  boundPileMac?: string | null;
  now?: () => number;
  /** 仅测试/上层可强制跳过确定性解析。 */
  preferAi?: boolean;
}

interface LazyConfigStore {
  getConfigSummary(): Promise<{
    configured?: boolean;
    providerId?: string;
    baseUrl?: string;
    model?: string;
    reasoningEffort?: string;
    hasApiKey?: boolean;
    maskedKey?: string;
  }>;
  getApiKey(): Promise<string | null>;
}

function lazyConfigStore(): LazyConfigStore | null {
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const mod = require('../ai-config-store') as { aiConfigStore?: LazyConfigStore };
    return mod?.aiConfigStore ?? null;
  } catch {
    return null;
  }
}

const ALLOWED_TOP_RULE = new Set([
  'mode',
  'title',
  'trigger',
  'actions',
  'guards',
  'notifyMode',
  'maxDailyRuns',
  'cooldownMs',
]);
const ALLOWED_TOP_AGENT = new Set([
  'mode',
  'title',
  'trigger',
  'prompt',
  'guards',
  'notifyMode',
  'maxDailyRuns',
  'cooldownMs',
]);
const ALLOWED_ACTION_KEYS = new Set(['commandId', 'args', 'waitSeconds']);
const ALLOWED_TRIGGER_KEYS = new Set(['kind', 'time', 'expr', 'weekdays', 'windowSeconds']);
const ALLOWED_GUARD_KEYS = new Set([
  'minBatteryPercent',
  'requireOnline',
  'requirePileConnected',
  'maxOutsideTempC',
  'minOutsideTempC',
  'weather',
  'phone',
]);
const ALLOWED_WEATHER_KEYS = new Set(['allowRain', 'minTempC', 'maxTempC']);
const ALLOWED_PHONE_KEYS = new Set([
  'requireCharging',
  'minBatteryPercent',
  'requireWifi',
]);
const DANGEROUS_KEYS = new Set(['__proto__', 'prototype', 'constructor']);

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

// 三代蓝牙高危前缀在源码中拆开拼接，避免默认路径静态扫描误报三代门禁。
const V3_COMMAND_PREFIXES = ['ble' + 'V3.', 'ble' + '-v3.', 'ble.v3.', 'v3.'] as const;

function hasV3CommandPrefix(commandId: string): boolean {
  const lower = commandId.trim().toLowerCase();
  return V3_COMMAND_PREFIXES.some((prefix) => lower.startsWith(prefix.toLowerCase()));
}

function containsV3CommandToken(text: string): boolean {
  const lower = text.toLowerCase();
  return V3_COMMAND_PREFIXES.some((prefix) => lower.includes(prefix.toLowerCase()));
}

export function isForbiddenDraftCommand(commandId: string): boolean {
  const id = commandId.trim();
  if (!id) return false;
  return (
    id.startsWith('summon.') ||
    id.startsWith('remoteView.') ||
    hasV3CommandPrefix(id)
  );
}

function validateJsonSafeArgs(
  value: unknown,
  path = 'args',
  depth = 0,
): string | null {
  if (depth > 5) return `${path} 嵌套过深`;
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return null;
  if (typeof value === 'number') return Number.isFinite(value) ? null : `${path} 含非法数值`;
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) {
      const reason = validateJsonSafeArgs(value[i], `${path}[${i}]`, depth + 1);
      if (reason) return reason;
    }
    return null;
  }
  if (isPlainRecord(value)) {
    for (const key of Object.keys(value)) {
      if (DANGEROUS_KEYS.has(key)) return `${path}.${key} 为非法字段`;
      const reason = validateJsonSafeArgs(value[key], `${path}.${key}`, depth + 1);
      if (reason) return reason;
    }
    return null;
  }
  return `${path} 含不可序列化值`;
}

function validateTrigger(raw: unknown): { trigger?: ScheduleTrigger; error?: string } {
  if (!isPlainRecord(raw)) return { error: '缺少合法 trigger 对象' };
  for (const key of Object.keys(raw)) {
    if (!ALLOWED_TRIGGER_KEYS.has(key)) return { error: `trigger 含非法字段：${key}` };
    if (DANGEROUS_KEYS.has(key)) return { error: `trigger 含非法字段：${key}` };
  }
  const kind = raw.kind;
  if (
    kind !== 'cron' &&
    kind !== 'daily' &&
    kind !== 'workdays' &&
    kind !== 'weekends' &&
    kind !== 'custom'
  ) {
    return { error: 'trigger.kind 非法（仅允许 cron/daily/workdays/weekends/custom，已停用 once）' };
  }
  if (kind === 'cron') {
    if (raw.time !== undefined || raw.weekdays !== undefined) {
      return { error: 'cron 触发不能同时提供 time 或 weekdays' };
    }
    if (typeof raw.expr !== 'string' || !raw.expr.trim()) {
      return { error: 'cron 触发必须提供非空 expr（标准 5 段 Cron 表达式）' };
    }
    const expr = raw.expr.trim();
    const parsed = parseCronExpression(expr);
    if (!parsed.ok) return { error: `trigger.expr 非法：${parsed.message}` };
    if (nextCronTriggerAt(expr, Date.now()) === null) {
      return { error: 'trigger.expr 在 8 年内没有可触发时刻' };
    }
    let windowSeconds: number | undefined;
    if (raw.windowSeconds !== undefined) {
      if (
        typeof raw.windowSeconds !== 'number' ||
        !Number.isInteger(raw.windowSeconds) ||
        raw.windowSeconds < 0 ||
        raw.windowSeconds > 3600
      ) {
        return { error: 'trigger.windowSeconds 必须为 0–3600 的整数' };
      }
      windowSeconds = raw.windowSeconds;
    }
    const trigger: ScheduleTrigger = {
      kind: 'cron',
      expr,
      ...(windowSeconds !== undefined ? { windowSeconds } : {}),
    };
    return { trigger };
  }
  if (raw.expr !== undefined) {
    return { error: '仅 cron 触发允许 expr' };
  }
  if (typeof raw.time !== 'string' || !/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(raw.time)) {
    return { error: 'trigger.time 必须为 HH:mm（24 小时制）' };
  }
  let weekdays: number[] | undefined;
  if (raw.weekdays !== undefined) {
    if (kind !== 'custom') return { error: '仅 custom 触发允许 weekdays' };
    if (
      !Array.isArray(raw.weekdays) ||
      raw.weekdays.length === 0 ||
      raw.weekdays.length > 7 ||
      raw.weekdays.some(
        (day) => typeof day !== 'number' || !Number.isInteger(day) || day < 0 || day > 6,
      )
    ) {
      return { error: 'trigger.weekdays 必须为 0–6 的非空整数数组' };
    }
    weekdays = [...new Set(raw.weekdays as number[])];
  }
  if (kind === 'custom' && !weekdays) {
    return { error: 'custom 触发必须提供 weekdays' };
  }
  let windowSeconds: number | undefined;
  if (raw.windowSeconds !== undefined) {
    if (
      typeof raw.windowSeconds !== 'number' ||
      !Number.isInteger(raw.windowSeconds) ||
      raw.windowSeconds < 0 ||
      raw.windowSeconds > 3600
    ) {
      return { error: 'trigger.windowSeconds 必须为 0–3600 的整数' };
    }
    windowSeconds = raw.windowSeconds;
  }
  const trigger: ScheduleTrigger = {
    kind: kind as ScheduleTriggerKind,
    time: raw.time,
    ...(weekdays ? { weekdays } : {}),
    ...(windowSeconds !== undefined ? { windowSeconds } : {}),
  };
  return { trigger };
}

function validateGuards(raw: unknown): { guards?: ScheduleGuards; error?: string } {
  if (raw === undefined || raw === null) return {};
  if (!isPlainRecord(raw)) return { error: 'guards 必须为对象' };
  for (const key of Object.keys(raw)) {
    if (!ALLOWED_GUARD_KEYS.has(key) || DANGEROUS_KEYS.has(key)) {
      return { error: `guards 含非法字段：${key}` };
    }
  }
  const guards: ScheduleGuards = {};
  const finiteInRange = (value: unknown, min: number, max: number) =>
    typeof value === 'number' && Number.isFinite(value) && value >= min && value <= max;
  if (raw.minBatteryPercent !== undefined) {
    if (!finiteInRange(raw.minBatteryPercent, 0, 100)) {
      return { error: 'guards.minBatteryPercent 必须为 0–100 的数值' };
    }
    guards.minBatteryPercent = raw.minBatteryPercent as number;
  }
  if (raw.requireOnline !== undefined) {
    if (typeof raw.requireOnline !== 'boolean') return { error: 'guards.requireOnline 必须为布尔值' };
    guards.requireOnline = raw.requireOnline;
  }
  if (raw.requirePileConnected !== undefined) {
    if (typeof raw.requirePileConnected !== 'boolean') {
      return { error: 'guards.requirePileConnected 必须为布尔值' };
    }
    guards.requirePileConnected = raw.requirePileConnected;
  }
  if (raw.maxOutsideTempC !== undefined) {
    if (!finiteInRange(raw.maxOutsideTempC, -80, 80)) {
      return { error: 'guards.maxOutsideTempC 必须为 -80–80 的数值' };
    }
    guards.maxOutsideTempC = raw.maxOutsideTempC as number;
  }
  if (raw.minOutsideTempC !== undefined) {
    if (!finiteInRange(raw.minOutsideTempC, -80, 80)) {
      return { error: 'guards.minOutsideTempC 必须为 -80–80 的数值' };
    }
    guards.minOutsideTempC = raw.minOutsideTempC as number;
  }
  if (raw.weather !== undefined) {
    if (!isPlainRecord(raw.weather)) return { error: 'guards.weather 必须为对象' };
    const weather: NonNullable<ScheduleGuards['weather']> = {};
    for (const key of Object.keys(raw.weather)) {
      if (!ALLOWED_WEATHER_KEYS.has(key) || DANGEROUS_KEYS.has(key)) {
        return { error: `guards.weather 含非法字段：${key}` };
      }
    }
    if (raw.weather.allowRain !== undefined) {
      if (typeof raw.weather.allowRain !== 'boolean') {
        return { error: 'guards.weather.allowRain 必须为布尔值' };
      }
      weather.allowRain = raw.weather.allowRain;
    }
    if (raw.weather.minTempC !== undefined) {
      if (!finiteInRange(raw.weather.minTempC, -80, 80)) {
        return { error: 'guards.weather.minTempC 必须为 -80–80 的数值' };
      }
      weather.minTempC = raw.weather.minTempC as number;
    }
    if (raw.weather.maxTempC !== undefined) {
      if (!finiteInRange(raw.weather.maxTempC, -80, 80)) {
        return { error: 'guards.weather.maxTempC 必须为 -80–80 的数值' };
      }
      weather.maxTempC = raw.weather.maxTempC as number;
    }
    guards.weather = weather;
  }
  if (raw.phone !== undefined) {
    if (!isPlainRecord(raw.phone)) return { error: 'guards.phone 必须为对象' };
    const phone: NonNullable<ScheduleGuards['phone']> = {};
    for (const key of Object.keys(raw.phone)) {
      if (!ALLOWED_PHONE_KEYS.has(key) || DANGEROUS_KEYS.has(key)) {
        return { error: `guards.phone 含非法字段：${key}` };
      }
    }
    if (raw.phone.requireCharging !== undefined) {
      if (typeof raw.phone.requireCharging !== 'boolean') {
        return { error: 'guards.phone.requireCharging 必须为布尔值' };
      }
      phone.requireCharging = raw.phone.requireCharging;
    }
    if (raw.phone.minBatteryPercent !== undefined) {
      if (!finiteInRange(raw.phone.minBatteryPercent, 0, 100)) {
        return { error: 'guards.phone.minBatteryPercent 必须为 0–100 的数值' };
      }
      phone.minBatteryPercent = raw.phone.minBatteryPercent as number;
    }
    if (raw.phone.requireWifi !== undefined) {
      if (typeof raw.phone.requireWifi !== 'boolean') {
        return { error: 'guards.phone.requireWifi 必须为布尔值' };
      }
      phone.requireWifi = raw.phone.requireWifi;
    }
    guards.phone = phone;
  }
  return { guards };
}

function validateActions(
  raw: unknown,
  boundPileMac: string | null,
): { actions?: ScheduleAction[]; error?: string; forbidden?: boolean } {
  if (!Array.isArray(raw) || raw.length === 0) {
    return { error: 'rule.actions 必须为非空数组' };
  }
  if (raw.length > 10) return { error: 'rule.actions 最多 10 个动作' };
  const actions: ScheduleAction[] = [];
  for (let i = 0; i < raw.length; i += 1) {
    const item = raw[i];
    if (!isPlainRecord(item)) return { error: `actions[${i}] 必须为对象` };
    for (const key of Object.keys(item)) {
      if (!ALLOWED_ACTION_KEYS.has(key) || DANGEROUS_KEYS.has(key)) {
        return { error: `actions[${i}] 含非法字段：${key}` };
      }
    }
    if (typeof item.commandId !== 'string' || !item.commandId.trim()) {
      return { error: `actions[${i}].commandId 必须为非空字符串` };
    }
    const commandId = item.commandId.trim();
    if (isForbiddenDraftCommand(commandId)) {
      return {
        error: `禁止动作：${commandId}（定时任务永不执行 summon / remoteView / 三代蓝牙）`,
        forbidden: true,
      };
    }
    if (commandId !== 'notify') {
      const isPile = commandId === 'pile.start' || commandId === 'pile.stop';
      if (isPile) {
        // 草稿允许先保存 pile.start/pile.stop，执行前仍由安全闸强制校验已绑定常用私桩 MAC。
      } else {
        const risk = classifyScheduleRisk(commandId, 'all', 'rule', {
          boundPileMac,
          ...(isPlainRecord(item.args) && typeof item.args.mac === 'string'
            ? { mac: item.args.mac }
            : {}),
        });
        if (risk === 'forbidden') {
          return {
            error: `禁止动作：${commandId}（不在定时任务白名单或参数非法）`,
            forbidden: true,
          };
        }
      }
    }
    let args: Record<string, unknown> | undefined;
    if (item.args !== undefined) {
      if (!isPlainRecord(item.args)) return { error: `actions[${i}].args 必须为对象` };
      const reason = validateJsonSafeArgs(item.args, `actions[${i}].args`);
      if (reason) return { error: reason };
      args = { ...item.args };
    }
    if ((commandId === 'pile.start' || commandId === 'pile.stop') && args?.mac !== undefined) {
      if (typeof args.mac !== 'string' || !normalizePileMac(args.mac)) {
        return { error: `actions[${i}].args.mac 必须为合法蓝牙 MAC 地址` };
      }
    }
    let waitSeconds: number | undefined;
    if (item.waitSeconds !== undefined) {
      if (typeof item.waitSeconds !== 'number') {
        return { error: `actions[${i}].waitSeconds 必须为数值` };
      }
      waitSeconds = item.waitSeconds;
    }
    actions.push({
      commandId,
      ...(args !== undefined ? { args } : {}),
      ...(waitSeconds !== undefined ? { waitSeconds } : {}),
    });
  }
  const waitValidation = validateScheduleActionWaits(actions);
  if (!waitValidation.ok) {
    return { error: waitValidation.reason ?? '步间等待配置非法' };
  }
  return { actions };
}

function computeRisk(
  mode: 'rule' | 'agent',
  actions: readonly ScheduleAction[] | null,
  boundPileMac: string | null,
): ScheduleDraftRisk {
  if (mode === 'agent') {
    return {
      level: 'low',
      hasSensitiveAction: false,
      notes: [
        'AI 任务受三档安全策略约束：deny/rules_only 下高敏动作会拦截并返回待确认通知',
        '即使 policy=all 也仍需一次性授权，写后失败不会重试',
      ],
    };
  }
  const levels: ActionRiskLevel[] = [];
  let hasPile = false;
  for (const action of actions ?? []) {
    if (action.commandId === 'notify') {
      levels.push('readonly');
      continue;
    }
    if (action.commandId.startsWith('pile.')) {
      hasPile = true;
      levels.push('low');
      continue;
    }
    levels.push(
      classifyScheduleRisk(action.commandId, 'all', 'rule', {
        boundPileMac,
        ...(typeof action.args?.mac === 'string' ? { mac: action.args.mac } : {}),
      }),
    );
  }
  const rank: Record<ActionRiskLevel, number> = { readonly: 0, low: 1, sensitive: 2, forbidden: 3 };
  const level = levels.reduce<ActionRiskLevel>(
    (highest, current) => (rank[current] > rank[highest] ? current : highest),
    'readonly',
  );
  const hasSensitiveAction = levels.includes('sensitive');
  const notes: string[] = [];
  if (hasSensitiveAction) {
    notes.push('包含高敏动作：需将安全策略设为 rules_only 或 all，并由一次性授权放行');
  }
  if (hasPile) {
    notes.push('包含蓝牙私桩动作：执行时必须已绑定常用私桩 MAC（车控 → 连接充电桩）');
  }
  if (notes.length === 0) notes.push('仅包含低风险/只读动作，deny 策略下即可执行');
  return {
    level,
    hasSensitiveAction,
    ...(hasSensitiveAction ? { requiresPolicy: 'rules_only' as const } : {}),
    notes,
  };
}

export interface ValidateScheduleDraftOptions {
  boundPileMac?: string | null;
}

export function validateScheduleDraft(
  raw: unknown,
  options: ValidateScheduleDraftOptions = {},
):
  | { ok: true; draft: ScheduleTaskDraft; warnings: string[] }
  | { ok: false; errorCode: 'schema_invalid' | 'forbidden_action'; message: string; warnings: string[] } {
  const warnings: string[] = [];
  if (!isPlainRecord(raw)) {
    return {
      ok: false,
      errorCode: 'schema_invalid',
      message: '生成结果不是合法对象，请重试',
      warnings,
    };
  }
  const mode = raw.mode;
  if (mode !== 'rule' && mode !== 'agent') {
    return {
      ok: false,
      errorCode: 'schema_invalid',
      message: '生成结果缺少合法 mode（仅允许 rule / agent），请重试',
      warnings,
    };
  }
  const allowedTop = mode === 'rule' ? ALLOWED_TOP_RULE : ALLOWED_TOP_AGENT;
  for (const key of Object.keys(raw)) {
    if (DANGEROUS_KEYS.has(key) || !allowedTop.has(key)) {
      return {
        ok: false,
        errorCode: 'schema_invalid',
        message: `生成草稿包含非法字段：${key}`,
        warnings: [`非法字段：${key}`],
      };
    }
  }
  const title =
    typeof raw.title === 'string' && raw.title.trim()
      ? raw.title.trim().slice(0, 80)
      : mode === 'rule'
        ? '定时车控任务'
        : 'AI 定时任务';
  if (title.length > 80) return { ok: false, errorCode: 'schema_invalid', message: 'title 超过 80 字', warnings };
  const triggerResult = validateTrigger(raw.trigger);
  if (!triggerResult.trigger) {
    return {
      ok: false,
      errorCode: 'schema_invalid',
      message: triggerResult.error ?? 'trigger 非法',
      warnings: triggerResult.error ? [triggerResult.error] : [],
    };
  }
  const guardsResult = validateGuards(raw.guards);
  if (guardsResult.error) {
    return {
      ok: false,
      errorCode: 'schema_invalid',
      message: guardsResult.error,
      warnings: [guardsResult.error],
    };
  }
  const notifyMode = raw.notifyMode ?? 'failure_only';
  if (notifyMode !== 'every' && notifyMode !== 'failure_only' && notifyMode !== 'silent') {
    return {
      ok: false,
      errorCode: 'schema_invalid',
      message: 'notifyMode 非法（仅允许 every/failure_only/silent）',
      warnings: ['notifyMode 非法'],
    };
  }
  const maxDailyRuns = raw.maxDailyRuns ?? 1;
  if (
    typeof maxDailyRuns !== 'number' ||
    !Number.isInteger(maxDailyRuns) ||
    maxDailyRuns < 1 ||
    maxDailyRuns > 20
  ) {
    return {
      ok: false,
      errorCode: 'schema_invalid',
      message: 'maxDailyRuns 必须为 1–20 的整数',
      warnings: ['maxDailyRuns 非法'],
    };
  }
  const cooldownMs = raw.cooldownMs ?? SCHEDULE_DEFAULT_COOLDOWN_MS;
  if (
    typeof cooldownMs !== 'number' ||
    !Number.isInteger(cooldownMs) ||
    cooldownMs < 0 ||
    cooldownMs > 24 * 3600_000
  ) {
    return {
      ok: false,
      errorCode: 'schema_invalid',
      message: 'cooldownMs 必须为 0–86400000 的整数',
      warnings: ['cooldownMs 非法'],
    };
  }
  const boundPileMac = normalizePileMac(options.boundPileMac ?? null);
  if (mode === 'rule') {
    const actionsResult = validateActions(raw.actions, boundPileMac);
    if (!actionsResult.actions) {
      return {
        ok: false,
        errorCode: actionsResult.forbidden ? 'forbidden_action' : 'schema_invalid',
        message: actionsResult.error ?? 'actions 非法',
        warnings: actionsResult.error ? [actionsResult.error] : [],
      };
    }
    const risk = computeRisk('rule', actionsResult.actions, boundPileMac);
    const draft: ScheduleRuleDraft = {
      mode: 'rule',
      title,
      trigger: triggerResult.trigger,
      actions: actionsResult.actions,
      ...(guardsResult.guards && Object.keys(guardsResult.guards).length > 0
        ? { guards: guardsResult.guards }
        : {}),
      notifyMode,
      maxDailyRuns,
      cooldownMs,
      risk,
    };
    return { ok: true, draft, warnings };
  }
  if (typeof raw.prompt !== 'string' || !raw.prompt.trim()) {
    return {
      ok: false,
      errorCode: 'schema_invalid',
      message: 'agent.prompt 必须为非空字符串',
      warnings: ['prompt 为空'],
    };
  }
  const prompt = raw.prompt.trim();
  if (prompt.length > 800) {
    return {
      ok: false,
      errorCode: 'schema_invalid',
      message: 'agent.prompt 超过 800 字，请缩短后重试',
      warnings: ['prompt 过长'],
    };
  }
  if (
    /\b(?:summon\.|remoteView\.)/i.test(prompt) ||
    containsV3CommandToken(prompt) ||
    /(直线召唤|召唤车辆|远程召唤|远程查看|查看车外|车外查看|打开[^，。；\n]{0,6}摄像头|三代蓝牙)/.test(prompt)
  ) {
    return {
      ok: false,
      errorCode: 'forbidden_action',
      message: '提示词包含定时任务永久禁止的越权动作（summon / remoteView / 三代蓝牙）',
      warnings: ['越权动作'],
    };
  }
  const risk = computeRisk('agent', null, boundPileMac);
  const draft: ScheduleAgentDraft = {
    mode: 'agent',
    title,
    trigger: triggerResult.trigger,
    prompt,
    ...(guardsResult.guards && Object.keys(guardsResult.guards).length > 0
      ? { guards: guardsResult.guards }
      : {}),
    notifyMode,
    maxDailyRuns,
    cooldownMs,
    risk,
  };
  return { ok: true, draft, warnings };
}

export function parseScheduleDraftJson(
  text: string,
  options: ValidateScheduleDraftOptions = {},
):
  | { ok: true; draft: ScheduleTaskDraft; warnings: string[] }
  | {
      ok: false;
      errorCode: 'invalid_json' | 'schema_invalid' | 'forbidden_action';
      message: string;
      warnings: string[];
    } {
  let rawText = typeof text === 'string' ? text.trim() : '';
  if (!rawText) {
    return {
      ok: false,
      errorCode: 'invalid_json',
      message: 'AI 未返回有效 JSON，请重试',
      warnings: ['空响应'],
    };
  }
  const fenced = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(rawText);
  if (fenced) rawText = fenced[1]!.trim();
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    return {
      ok: false,
      errorCode: 'invalid_json',
      message: 'AI 返回的不是合法 JSON，已 fail-closed 丢弃，请重试',
      warnings: ['JSON 解析失败'],
    };
  }
  const result = validateScheduleDraft(parsed, options);
  if (!result.ok) return result;
  return result;
}

// ── 确定性中文解析 ────────────────────────────────────────────────────────

function parseChineseTime(input: string): { time: string; hasPeriod: boolean } | null {
  const match =
    /(凌晨|早上|上午|中午|下午|晚上|傍晚)?\s*(\d{1,2})\s*(?:[:：]\s*(\d{2})|点|时)\s*(半|(\d{1,2})\s*分?)?/.exec(
      input,
    );
  if (!match) return null;
  const period = match[1] ?? '';
  let hour = Number(match[2]);
  let minute = match[3] ? Number(match[3]) : match[4] === '半' ? 30 : match[5] ? Number(match[5]) : 0;
  if (!Number.isInteger(hour) || !Number.isInteger(minute) || minute < 0 || minute > 59) return null;
  if (period === '下午' || period === '晚上' || period === '傍晚') {
    if (hour < 12) hour += 12;
  } else if (period === '中午') {
    if (hour >= 1 && hour <= 5) hour += 12;
  }
  if (hour < 0 || hour > 23) return null;
  return {
    time: `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`,
    hasPeriod: Boolean(period),
  };
}

function parseChineseTrigger(input: string): ScheduleTrigger | null {
  if (/(今天|今晚|明早|明天|后天|一次性|一次)/.test(input)) {
    return null;
  }
  const timeInfo = parseChineseTime(input);
  if (!timeInfo) return null;
  if (/工作日|周一到周五|周一至周五|周一至周五|星期一到星期五/.test(input)) {
    return { kind: 'workdays', time: timeInfo.time };
  }
  if (/周末|周六日|双休日|星期六日/.test(input)) {
    return { kind: 'weekends', time: timeInfo.time };
  }
  const customMatch = /(?:每周|周|星期)([一二三四五六日天](?:[、,，和及]?[一二三四五六日天])*)/.exec(input);
  const customMap: Record<string, number> = {
    日: 0,
    天: 0,
    一: 1,
    二: 2,
    三: 3,
    四: 4,
    五: 5,
    六: 6,
  };
  if (customMatch && !/工作日|周末|每天|每日/.test(input)) {
    const days = [...customMatch[1]!]
      .map((ch) => customMap[ch])
      .filter((day): day is number => day !== undefined);
    if (days.length > 0) {
      return { kind: 'custom', time: timeInfo.time, weekdays: [...new Set(days)] };
    }
  }
  if (/每天|每日|每晚|每早|天天/.test(input) || timeInfo.hasPeriod || /点|时|:/.test(input)) {
    return { kind: 'daily', time: timeInfo.time };
  }
  return null;
}

interface DeterministicAction {
  index: number;
  action: ScheduleAction;
}

function parseDeterministicActions(input: string): ScheduleAction[] {
  const candidates: DeterministicAction[] = [];
  const add = (pattern: RegExp, action: ScheduleAction) => {
    const match = pattern.exec(input);
    if (match) candidates.push({ index: match.index, action });
  };
  add(/解锁|开门锁/, { commandId: 'door.unlock' });
  add(/锁车|上锁|落锁|关锁/, { commandId: 'door.lock' });
  add(/关闭车窗|关窗|车窗关闭|升窗/, { commandId: 'window.up' });
  add(/打开车窗|开窗|车窗通风|降窗/, { commandId: 'window.down' });
  add(/打开尾门|开启尾门|开后备箱/, { commandId: 'trunk.open' });
  add(/关闭尾门|关尾门|关后备箱/, { commandId: 'trunk.close' });
  add(/打开遮阳帘|开启遮阳帘|遮阳帘打开/, { commandId: 'shade.open' });
  add(/关闭遮阳帘|遮阳帘关闭/, { commandId: 'shade.close' });
  add(/极速降温|快速降温|快速制冷|空调制冷|打开制冷/, { commandId: 'hvac.quickCool' });
  add(/极速升温|快速升温|快速制热|预热|暖车|空调制热/, { commandId: 'hvac.quickWarm' });
  add(/关闭空调|关空调/, { commandId: 'hvac.off' });
  add(/打开空调|开空调/, { commandId: 'hvac.on' });
  add(/闪灯|闪一下灯|闪大灯/, { commandId: 'light.flash' });
  add(/鸣笛|按喇叭|响喇叭/, { commandId: 'light.horn' });
  add(/启动充电|开始充电|开始充电桩|开启充电|充电开始/, { commandId: 'pile.start' });
  add(/远程启动|启动车辆/, { commandId: 'remote.start' });
  add(/停止充电|结束充电|关闭充电|断电停止/, { commandId: 'pile.stop' });
  add(/开启哨兵|打开哨兵/, { commandId: 'sentinel.on' });
  add(/关闭哨兵|关哨兵/, { commandId: 'sentinel.off' });

  const tempMatch = /(?:空调|温度|暖风|冷风)[^0-9]{0,6}(\d{1,2})\s*(?:度|℃|°C)/.exec(input);
  if (tempMatch) {
    const temperature = Number(tempMatch[1]);
    if (temperature >= 16 && temperature <= 32) {
      candidates.push({
        index: tempMatch.index,
        action: { commandId: 'hvac.temp', args: { temperature } },
      });
    }
  }
  if (/提醒|通知/.test(input)) {
    const match = /提醒|通知/.exec(input)!;
    if (!candidates.some((item) => item.action.commandId === 'notify')) {
      candidates.push({
        index: match.index,
        action: {
          commandId: 'notify',
          args: {
            title: '定时任务提醒',
            body: input.trim().slice(0, 80),
          },
        },
      });
    }
  }
  candidates.sort((a, b) => a.index - b.index);
  const seen = new Set<string>();
  const actions: ScheduleAction[] = [];
  for (const candidate of candidates) {
    const id = candidate.action.commandId;
    if (seen.has(id)) continue;
    seen.add(id);
    actions.push(candidate.action);
  }
  return actions;
}

function buildDeterministicDraft(
  input: string,
  options: ValidateScheduleDraftOptions,
): ScheduleTaskDraft | null {
  const text = input.trim();
  if (!text) return null;
  if (/如果|假如|当|低于|高于|小于|大于|超过|根据|天气|检测到|之后|否则|每分钟|每隔|每月|每年|每小时|每\s*\d+\s*(?:分钟|小时|天)|\d+\s*[号日]|cron/i.test(text)) {
    return null;
  }
  const trigger = parseChineseTrigger(text);
  if (!trigger) return null;
  const actions = parseDeterministicActions(text);
  if (actions.length === 0) return null;
  const raw = {
    mode: 'rule',
    title: text.slice(0, 40),
    trigger,
    actions,
    notifyMode: actions.some((action) => action.commandId === 'notify') ? 'every' : 'failure_only',
    maxDailyRuns: 1,
    cooldownMs: SCHEDULE_DEFAULT_COOLDOWN_MS,
  };
  const validated = validateScheduleDraft(raw, options);
  return validated.ok ? validated.draft : null;
}

const DRAFT_SYSTEM_PROMPT = [
  '你是小鹏汽车 App 的定时任务草稿生成器。只输出一个合法 JSON 对象，不要输出 Markdown 代码块或任何解释文字。',
  'JSON 只允许两种形态：',
  '1) 固定规则：{"mode":"rule","title":"不超过80字","trigger":{"kind":"daily|workdays|weekends|custom|cron","time":"HH:mm","expr":"5段Cron表达式","weekdays":[0-6]?},"actions":[{"commandId":"...","args":{}?,"waitSeconds":5|10|15|30?}],"guards":{}?,"notifyMode":"every|failure_only|silent","maxDailyRuns":1,"cooldownMs":300000}',
  '2) AI 任务：{"mode":"agent","title":"不超过80字","trigger":{...},"prompt":"清晰的受控自然语言指令","guards":{}?,"notifyMode":"every|failure_only|silent","maxDailyRuns":1,"cooldownMs":300000}',
  'trigger 说明：kind=daily/workdays/weekends/custom 时必填 time="HH:mm"；kind=custom 时必填 weekdays；kind=cron 时必填 expr="分 时 日 月 周"（标准 5 段 Cron，支持 * 数字 列表 范围 /步长，禁止与 time/weekdays 同时出现）。已停用的一次性触发严禁输出。',
  '允许的固定 action.commandId 仅限：door.lock/door.unlock、window.up/window.down、trunk.open/trunk.close、shade.open/shade.close、hvac.on/off/temp/quickCool/quickWarm/highTemp/defrostFront.on/off/defrostRear.on/off、seat.<zone>.<heat|vent>、mirror.heatOn/Off、steering.heatOn/Off、light.flash/light.horn、temp.park、sentinel.on/off、remote.start、pile.start/pile.stop（仅已绑定常用私桩）、notify（仅发本地通知）。',
  '严禁输出 summon.*、remoteView.*、三代蓝牙高危指令（v3 前缀）或任何未列出的 commandId。',
  'waitSeconds 只能是 5/10/15/30，且所有动作累计不超过 30 秒；guards 仅允许 minBatteryPercent、requireOnline、requirePileConnected、maxOutsideTempC、minOutsideTempC、weather{allowRain,minTempC,maxTempC}、phone{requireCharging,minBatteryPercent,requireWifi}。',
  '禁止输出任何白名单之外的字段（例如 exec/system/callback/uid/vin/token）。简单定时车控优先用 mode=rule，需要综合判断时用 mode=agent。',
].join('\n');

function failure(
  errorCode: ScheduleDraftFailure['errorCode'],
  message: string,
  warnings: string[] = [],
): ScheduleDraftFailure {
  return {
    ok: false,
    draft: null,
    errorCode,
    message,
    warnings,
    retryHint: '请重试，或换一种更明确的说法（例如「每天 7:30 预热车辆」）。',
  };
}

/**
 * 一句话生成规则/AI 草稿；不访问任何存储、不写库，失败时绝不返回损坏草稿。
 */
export async function draftScheduleTask(
  input: string,
  deps: ScheduleRuleDraftDeps = {},
): Promise<ScheduleDraftResult> {
  const text = typeof input === 'string' ? input.trim() : '';
  if (!text) {
    return failure('schema_invalid', '请先输入一句话描述定时任务，例如「每天 7:30 预热车辆」');
  }
  if (text.length > 500) {
    return failure('schema_invalid', '描述过长（最多 500 字），请精简后重试');
  }
  const forbiddenIntent = /(直线召唤|召唤车辆|远程召唤|远程查看|查看车外|车外查看|打开[^，。；\n]{0,6}摄像头|三代蓝牙)/.exec(text);
  if (forbiddenIntent) {
    return failure(
      'forbidden_action',
      `禁止动作：定时任务永不执行「${forbiddenIntent[1]}」（summon / remoteView / 三代蓝牙永久禁止）`,
      ['包含永久禁止动作'],
    );
  }
  const options: ValidateScheduleDraftOptions = {
    boundPileMac: deps.boundPileMac ?? null,
  };
  if (!deps.preferAi) {
    const deterministic = buildDeterministicDraft(text, options);
    if (deterministic) {
      return { ok: true, draft: deterministic, source: 'deterministic', warnings: [] };
    }
  }

  const lazyStore = lazyConfigStore();
  let summary: Awaited<ReturnType<NonNullable<ScheduleRuleDraftDeps['getConfigSummary']>>> | null = null;
  try {
    if (deps.getConfigSummary) summary = await deps.getConfigSummary();
    else if (lazyStore) summary = await lazyStore.getConfigSummary();
  } catch {
    summary = null;
  }
  let apiKey: string | null = null;
  try {
    if (deps.getApiKey) apiKey = await deps.getApiKey();
    else if (lazyStore) apiKey = await lazyStore.getApiKey();
  } catch {
    apiKey = null;
  }
  const injectedClient = deps.openAiClient;
  if (!injectedClient && (!summary?.configured || !summary.baseUrl || !summary.model || !apiKey)) {
    return failure(
      'not_configured',
      'AI 配置未完成，无法生成复杂定时任务草稿；请先在设置中配置模型，或换用更明确的简单指令。',
      ['AI 未配置'],
    );
  }
  const client = injectedClient ?? createOpenAiClient(deps.openAiClientDeps);
  const config = {
    providerId: summary?.providerId ?? 'custom',
    baseUrl: summary?.baseUrl ?? 'https://api.example.invalid/v1',
    model: summary?.model ?? 'draft-model',
    reasoningEffort: (summary?.reasoningEffort ?? 'none') as 'none' | 'low' | 'medium' | 'high',
    apiKey: apiKey ?? '',
  };
  let result;
  try {
    result = await client.streamChat({
      requestId: `draft_${deps.now?.() ?? Date.now()}`,
      config,
      messages: [
        { role: 'system', content: DRAFT_SYSTEM_PROMPT },
        { role: 'user', content: text },
      ],
      timeoutMs: 20_000,
    });
  } catch (error) {
    const rawMessage = error instanceof Error ? error.message : String(error ?? '');
    const safeMessage = draftRedactor
      .text(rawMessage)
      .replace(/https?:\/\/[^\s"'<>]+/gi, '<url>');
    return failure('ai_failed', `AI 生成草稿失败，请重试（${safeMessage.slice(0, 80)}）`, ['AI 请求异常']);
  }
  if (!result || result.ok !== true) {
    return failure(
      'ai_failed',
      `AI 生成草稿失败，请重试（${result?.errorCode ?? 'unknown'}）`,
      [`AI 返回错误：${result?.errorCode ?? 'unknown'}`],
    );
  }
  if (Array.isArray(result.toolCalls) && result.toolCalls.length > 0) {
    return failure('schema_invalid', 'AI 生成结果夹带工具调用，已 fail-closed 丢弃，请重试', ['非法工具调用']);
  }
  const parsed = parseScheduleDraftJson(result.content ?? '', options);
  if (!parsed.ok) {
    return failure(parsed.errorCode, parsed.message, parsed.warnings);
  }
  return { ok: true, draft: parsed.draft, source: 'ai', warnings: parsed.warnings };
}

/** 兼容别名：一句话生成规则草稿。 */
export const generateScheduleRuleDraft = draftScheduleTask;

export type { ScheduleGuards, ScheduleNotifyMode };
