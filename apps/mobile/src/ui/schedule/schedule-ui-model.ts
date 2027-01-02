/**
 * 定时任务 UI 共享纯逻辑（可被 Node 单测直接 import，零 React Native 依赖）。
 *
 * 覆盖：步间等待白名单/累计上限、三档安全策略切换确认状态机、触发时间计算、
 * 条件标签、动作目录按车型能力裁剪、日志/口令/模板格式化。
 */
import {
  SCHEDULE_ALLOWED_WAIT_SECONDS,
  SCHEDULE_MAX_TOTAL_WAIT_MS,
  SCHEDULE_PENDING_CONFIRM_TTL_MS,
  validateScheduleActionWaits,
  type ScheduleAction,
  type ScheduleGuards,
  type ScheduleMode,
  type SchedulePolicy,
  type ScheduleRunLog,
  type ScheduleRunStatus,
  type ScheduleTask,
  type ScheduleTrigger,
  type ScheduleTriggerKind,
} from '@xpeng/protocol/src/schedule-contracts.ts';
import { resolveCloudCapabilities } from '@xpeng/protocol/src/cloud-capability.ts';
import {
  bleTier,
  bleTrunkSupported,
  isLegacyMonaUnsupported,
  toKeyTypeCode,
} from '@xpeng/protocol/src/vehicle-capability.ts';
import type { VehicleStatus } from '@xpeng/protocol/src/vehicles.ts';
import {
  describeCronExpression,
  nextCronTriggerAt,
} from './schedule-cron.ts';

export const SCHEDULE_WAIT_OPTIONS: readonly number[] = [...SCHEDULE_ALLOWED_WAIT_SECONDS];
export const SCHEDULE_MAX_TOTAL_WAIT_SECONDS = SCHEDULE_MAX_TOTAL_WAIT_MS / 1000;

// ── 步间等待 ───────────────────────────────────────────────────────────────

export function totalWaitSeconds(actions: readonly ScheduleAction[]): number {
  return actions.reduce((sum, action) => {
    const wait = typeof action.waitSeconds === 'number' && Number.isFinite(action.waitSeconds)
      ? action.waitSeconds
      : 0;
    return sum + Math.max(0, wait);
  }, 0);
}

/** 当前动作可选的等待秒数（排除累计超 30s 的选项）。 */
export function availableWaitOptions(
  actions: readonly ScheduleAction[],
  index: number,
): number[] {
  const current = actions[index];
  if (!current) return [...SCHEDULE_WAIT_OPTIONS];
  const otherTotal = totalWaitSeconds(actions) - (current.waitSeconds ?? 0);
  return SCHEDULE_WAIT_OPTIONS.filter(
    (seconds) => otherTotal + seconds <= SCHEDULE_MAX_TOTAL_WAIT_SECONDS,
  );
}

export interface SetActionWaitResult {
  ok: boolean;
  actions: ScheduleAction[];
  reason?: string;
}

export function setActionWait(
  actions: readonly ScheduleAction[],
  index: number,
  waitSeconds: number | undefined,
): SetActionWaitResult {
  if (index < 0 || index >= actions.length) {
    return { ok: false, actions: [...actions], reason: '动作不存在' };
  }
  if (waitSeconds !== undefined) {
    if (!SCHEDULE_WAIT_OPTIONS.includes(waitSeconds)) {
      return {
        ok: false,
        actions: [...actions],
        reason: `仅支持 ${SCHEDULE_WAIT_OPTIONS.join('/')} 秒等待`,
      };
    }
  }
  const next = actions.map((action, i) => {
    if (i !== index) return { ...action };
    const copy: ScheduleAction = { ...action };
    if (waitSeconds === undefined) delete copy.waitSeconds;
    else copy.waitSeconds = waitSeconds;
    return copy;
  });
  const validation = validateScheduleActionWaits(next);
  if (!validation.ok) {
    return { ok: false, actions: [...actions], reason: validation.reason ?? '步间等待不合法' };
  }
  return { ok: true, actions: next };
}

/** 点击动作的等待胶囊时循环：不等待 → 5 → 10 → 15 → 30 → 不等待（跳过超累计上限项）。 */
export function nextWaitSeconds(
  actions: readonly ScheduleAction[],
  index: number,
): number | undefined {
  const current = actions[index]?.waitSeconds;
  const allowed = availableWaitOptions(actions, index);
  const sequence: Array<number | undefined> = [undefined, ...allowed];
  const currentPos = sequence.findIndex((value) => value === current);
  if (currentPos < 0) return sequence[1] ?? undefined;
  return sequence[(currentPos + 1) % sequence.length];
}

// ── 三档安全策略切换 ───────────────────────────────────────────────────────

export type PolicyChangeDecision =
  | { kind: 'apply'; policy: SchedulePolicy }
  | { kind: 'confirm'; from: 'deny'; to: Exclude<SchedulePolicy, 'deny'> };

/**
 * 选择策略时的状态机：从 `deny` 切到任一允许档必须二次确认；其余直接生效。
 */
export function requestPolicyChange(
  current: SchedulePolicy,
  next: SchedulePolicy,
): PolicyChangeDecision {
  if (current === next) return { kind: 'apply', policy: current };
  if (current === 'deny' && next !== 'deny') {
    return { kind: 'confirm', from: 'deny', to: next };
  }
  return { kind: 'apply', policy: next };
}

/** 确认开启允许档。 */
export function confirmPolicyChange(target: Exclude<SchedulePolicy, 'deny'>): SchedulePolicy {
  return target === 'all' ? 'all' : 'rules_only';
}

/** 取消/保持禁止必须还原为 deny。 */
export function cancelPolicyChange(): SchedulePolicy {
  return 'deny';
}

export const POLICY_OPTIONS: ReadonlyArray<{
  policy: SchedulePolicy;
  title: string;
  description: string;
  highRisk?: boolean;
}> = [
  {
    policy: 'deny',
    title: '禁止（默认）',
    description: '后台定时任务绝不自动执行高敏动作，触发时仅发通知待手动确认',
  },
  {
    policy: 'rules_only',
    title: '在固定规则中允许',
    description: '仅允许您手动编排的固定规则自动执行，AI 助手仍严格禁止',
  },
  {
    policy: 'all',
    title: '全都允许',
    description: '固定规则与 AI 助手均可在后台直接执行高敏动作（高风险）',
    highRisk: true,
  },
];

export function policyLabel(policy: SchedulePolicy): string {
  if (policy === 'rules_only') return '在固定规则中允许';
  if (policy === 'all') return '全都允许';
  return '禁止（默认）';
}

// ── 触发时间 ───────────────────────────────────────────────────────────────

export const LEGACY_ONCE_BADGE_TEXT = '旧版一次性任务（已停用）';
export const AGENT_MISSING_MODEL_BADGE_TEXT = '未配置模型';

export const TRIGGER_KIND_OPTIONS: ReadonlyArray<{ kind: ScheduleTriggerKind; label: string }> = [
  { kind: 'daily', label: '每天' },
  { kind: 'workdays', label: '工作日' },
  { kind: 'weekends', label: '周末' },
  { kind: 'custom', label: '自定义周几' },
  { kind: 'cron', label: 'Cron 表达式' },
];

export function triggerKindLabel(kind: ScheduleTriggerKind): string {
  if (kind === 'once') return LEGACY_ONCE_BADGE_TEXT;
  return TRIGGER_KIND_OPTIONS.find((item) => item.kind === kind)?.label ?? kind;
}

export function isLegacyOnceTrigger(trigger: ScheduleTrigger | null | undefined): boolean {
  return trigger?.kind === 'once';
}

export function isLegacyOnceTask(task: ScheduleTask | null | undefined): boolean {
  return task?.trigger?.kind === 'once';
}

/** 存量旧 agent 任务在清空模型 Key 后进入只读降级态（禁止无 Key 保存/覆写为 rule）。 */
export function isAgentMissingModelTask(
  task: ScheduleTask | null | undefined,
  hasModelKey: boolean,
): boolean {
  return !!task && task.mode === 'agent' && !hasModelKey;
}

export interface ManualConfigExpandInput {
  hasModelKey: boolean;
  isEditing: boolean;
  fromTemplate: boolean;
  mode?: ScheduleMode;
}

/**
 * 手动配置区默认展开/折叠状态（5 场景）：
 * 1. 新建固定规则 + 已配 AI 模型 → 默认折叠（false）；
 * 2. applyDraft 成功回填 → 由 applyDraftAutoExpand 自动展开一次；
 * 3. 套用常用模板 → 默认展开（true）；
 * 4. 编辑已有固定规则任务 → 默认展开（true）；
 * 5. 未配置 AI 模型 → 默认展开（true）。
 */
export function computeManualConfigExpanded(input: ManualConfigExpandInput): boolean {
  if (!input.hasModelKey) return true;
  if (input.mode === 'agent') return true;
  if (input.isEditing) return true;
  if (input.fromTemplate) return true;
  return false;
}

export const defaultManualConfigExpanded = computeManualConfigExpanded;

export interface ManualConfigExpandState {
  expanded: boolean;
  lastAutoExpandedDraftKey: string | null;
}

export function createManualConfigExpandState(input: ManualConfigExpandInput): ManualConfigExpandState {
  return { expanded: computeManualConfigExpanded(input), lastAutoExpandedDraftKey: null };
}

/** applyDraft 成功仅触发一次自动展开；同一 draftKey 不重复覆盖用户后续手动收起。 */
export function applyDraftAutoExpand(
  state: ManualConfigExpandState,
  draftKey = 'draft',
): ManualConfigExpandState {
  if (state.lastAutoExpandedDraftKey === draftKey) return state;
  return { expanded: true, lastAutoExpandedDraftKey: draftKey };
}

export function setManualConfigExpanded(
  state: ManualConfigExpandState,
  expanded: boolean,
): ManualConfigExpandState {
  return { ...state, expanded };
}

export function toggleManualConfigExpanded(state: ManualConfigExpandState): ManualConfigExpandState {
  return { ...state, expanded: !state.expanded };
}

const WEEKDAY_LABELS = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'] as const;

export function formatTimeHHmm(time: string | null | undefined): string {
  const match = /^(\d{1,2}):(\d{2})$/.exec(String(time ?? '').trim());
  if (!match) return '07:30';
  const h = Math.max(0, Math.min(23, Number(match[1])));
  const m = Math.max(0, Math.min(59, Number(match[2])));
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
}

export function parseTimeMinutes(time: string): number {
  const [h, m] = formatTimeHHmm(time).split(':').map(Number);
  return (h ?? 0) * 60 + (m ?? 0);
}

export function formatMinutesAsTime(totalMinutes: number): string {
  const normalized = ((Math.round(totalMinutes) % 1440) + 1440) % 1440;
  return `${String(Math.floor(normalized / 60)).padStart(2, '0')}:${String(normalized % 60).padStart(2, '0')}`;
}

export function adjustTimeMinutes(time: string, deltaMinutes: number): string {
  return formatMinutesAsTime(parseTimeMinutes(time) + deltaMinutes);
}

export function formatWeekdays(weekdays: readonly number[] | undefined): string {
  const sorted = [...new Set((weekdays ?? []).filter((day) => Number.isInteger(day) && day >= 0 && day <= 6))].sort(
    (a, b) => a - b,
  );
  if (sorted.length === 0) return '未选星期';
  if (sorted.length === 7) return '每天';
  if (sorted.length === 5 && [1, 2, 3, 4, 5].every((day) => sorted.includes(day))) return '工作日';
  if (sorted.length === 2 && sorted.includes(0) && sorted.includes(6)) return '周末';
  return sorted.map((day) => WEEKDAY_LABELS[day]).join('、');
}

export function triggerSummary(trigger: ScheduleTrigger): string {
  if (trigger.kind === 'once') {
    const legacyTime = typeof trigger.time === 'string' ? ` ${formatTimeHHmm(trigger.time)}` : '';
    return `${LEGACY_ONCE_BADGE_TEXT}${legacyTime}`;
  }
  const precision = trigger.windowSeconds && trigger.windowSeconds > 0 ? '省电窗口' : '准点模式';
  if (trigger.kind === 'cron') {
    const desc = describeCronExpression(trigger.expr ?? '');
    return trigger.windowSeconds && trigger.windowSeconds > 0 ? `${desc} · ${precision}` : desc;
  }
  const time = formatTimeHHmm(trigger.time);
  if (trigger.kind === 'custom') {
    return `${formatWeekdays(trigger.weekdays)} ${time} · ${precision}`;
  }
  return `${triggerKindLabel(trigger.kind)} ${time} · ${precision}`;
}

/**
 * 下一次触发时刻（严格晚于 afterMillis），语义与原生 ScheduleTime.nextTriggerAt 对齐。
 * 返回 null 表示时间/星期非法、Cron 非法或无触发，或旧版 once 已停用。
 */
export function nextTriggerAt(
  trigger: ScheduleTrigger,
  afterMillis: number,
  nowForOnce?: number,
): number | null {
  const kind = trigger.kind;
  if (kind === 'once') return null;
  if (kind === 'cron') {
    const expr = typeof trigger.expr === 'string' ? trigger.expr.trim() : '';
    if (!expr) return null;
    return nextCronTriggerAt(expr, afterMillis);
  }
  const time = formatTimeHHmm(trigger.time);
  const [hour, minute] = time.split(':').map(Number);
  if (!Number.isFinite(hour) || !Number.isFinite(minute)) return null;
  let allowedDays: Set<number> | null = null;
  if (kind === 'workdays') allowedDays = new Set([1, 2, 3, 4, 5]);
  else if (kind === 'weekends') allowedDays = new Set([0, 6]);
  else if (kind === 'custom') {
    const days = (trigger.weekdays ?? []).filter((day) => Number.isInteger(day) && day >= 0 && day <= 6);
    if (days.length === 0) return null;
    allowedDays = new Set(days);
  } else {
    allowedDays = new Set([0, 1, 2, 3, 4, 5, 6]);
  }
  const base = new Date(afterMillis);
  const start = new Date(base.getFullYear(), base.getMonth(), base.getDate());
  for (let offset = 0; offset <= 7; offset += 1) {
    const day = new Date(start.getFullYear(), start.getMonth(), start.getDate() + offset);
    if (!allowedDays.has(day.getDay())) continue;
    const candidate = new Date(day.getFullYear(), day.getMonth(), day.getDate(), hour!, minute!, 0, 0);
    if (candidate.getTime() > afterMillis) {
      return candidate.getTime();
    }
  }
  return null;
}

export function formatSlot(ms: number): string {
  const d = new Date(ms);
  const pad = (value: number) => String(value).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function dayDiff(from: Date, to: Date): number {
  const a = new Date(from.getFullYear(), from.getMonth(), from.getDate()).getTime();
  const b = new Date(to.getFullYear(), to.getMonth(), to.getDate()).getTime();
  return Math.round((b - a) / 86_400_000);
}

export function formatRelativeRun(triggerAt: number | null, now: number): string {
  if (triggerAt === null) return '未安排（已过触发时间）';
  const d = new Date(triggerAt);
  const time = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  const diff = dayDiff(new Date(now), d);
  const dayLabel = diff === 0 ? '今天' : diff === 1 ? '明天' : diff === -1 ? '昨天' : `${d.getMonth() + 1}月${d.getDate()}日`;
  return `${dayLabel} ${time}`;
}

export function nextRunText(trigger: ScheduleTrigger, now: number): string {
  const next = nextTriggerAt(trigger, now, now);
  return `下次预计运行：${formatRelativeRun(next, now)}`;
}

export interface ScheduleAlarmInputLike {
  taskId: string;
  triggerAt: number;
  slot: string;
  title: string;
  vin: string;
  uid: string;
  triggerKind: ScheduleTriggerKind;
  time?: string;
  cronExpr?: string;
  weekdays?: number[];
  powerSaving: boolean;
  enabled: boolean;
}

/** 由任务列表生成原生闹钟全量同步快照（只含启用且有合法下一次触发的任务；旧版 once 直接跳过）。 */
export function buildScheduleAlarmInputs(
  tasks: readonly ScheduleTask[],
  now: number,
): ScheduleAlarmInputLike[] {
  const out: ScheduleAlarmInputLike[] = [];
  for (const task of tasks) {
    if (!task.enabled) continue;
    if (isLegacyOnceTask(task)) continue;
    const triggerAt = nextTriggerAt(task.trigger, now, now);
    if (triggerAt === null) continue;
    const entry: ScheduleAlarmInputLike = {
      taskId: task.id,
      triggerAt,
      slot: formatSlot(triggerAt),
      title: task.title,
      vin: task.vin,
      uid: task.uid,
      triggerKind: task.trigger.kind,
      powerSaving: typeof task.trigger.windowSeconds === 'number' && task.trigger.windowSeconds > 0,
      enabled: true,
    };
    if (task.trigger.kind === 'cron') {
      const expr = typeof task.trigger.expr === 'string' ? task.trigger.expr.trim() : '';
      if (expr) entry.cronExpr = expr;
    } else {
      entry.time = formatTimeHHmm(task.trigger.time);
    }
    if (task.trigger.weekdays?.length) entry.weekdays = [...task.trigger.weekdays];
    out.push(entry);
  }
  return out;
}

// ── 前置条件标签 ───────────────────────────────────────────────────────────

export interface GuardTag {
  key: string;
  label: string;
}

export function buildGuardTags(guards?: ScheduleGuards): GuardTag[] {
  if (!guards) return [];
  const tags: GuardTag[] = [];
  if (guards.minBatteryPercent !== undefined) {
    tags.push({ key: 'minBatteryPercent', label: `车况 · 电量 ≥ ${guards.minBatteryPercent}%` });
  }
  if (guards.requireOnline === true) tags.push({ key: 'requireOnline', label: '车况 · 车辆在线' });
  if (guards.requirePileConnected === true) {
    tags.push({ key: 'requirePileConnected', label: '车况 · 已连接私桩' });
  }
  if (guards.maxOutsideTempC !== undefined) {
    tags.push({ key: 'maxOutsideTempC', label: `天气 · 室外 < ${guards.maxOutsideTempC}℃` });
  }
  if (guards.minOutsideTempC !== undefined) {
    tags.push({ key: 'minOutsideTempC', label: `天气 · 室外 ≥ ${guards.minOutsideTempC}℃` });
  }
  if (guards.weather?.allowRain !== undefined) {
    tags.push({
      key: 'weather.allowRain',
      label: `天气 · ${guards.weather.allowRain ? '允许降雨' : '避开降雨'}`,
    });
  }
  if (guards.weather?.minTempC !== undefined) {
    tags.push({ key: 'weather.minTempC', label: `天气 · 体感 ≥ ${guards.weather.minTempC}℃` });
  }
  if (guards.weather?.maxTempC !== undefined) {
    tags.push({ key: 'weather.maxTempC', label: `天气 · 体感 < ${guards.weather.maxTempC}℃` });
  }
  if (guards.phone?.requireCharging === true) tags.push({ key: 'phone.requireCharging', label: '手机 · 充电中' });
  if (guards.phone?.minBatteryPercent !== undefined) {
    tags.push({ key: 'phone.minBatteryPercent', label: `手机 · 电量 ≥ ${guards.phone.minBatteryPercent}%` });
  }
  if (guards.phone?.requireWifi === true) tags.push({ key: 'phone.requireWifi', label: '手机 · 已连 Wi-Fi' });
  return tags;
}

export function removeGuardTag(guards: ScheduleGuards | undefined, key: string): ScheduleGuards {
  if (!guards) return {};
  const next: ScheduleGuards = { ...guards };
  if (key.startsWith('weather.')) {
    const field = key.slice('weather.'.length);
    if (next.weather) {
      const weather = { ...next.weather };
      delete (weather as Record<string, unknown>)[field];
      if (Object.keys(weather).length === 0) delete next.weather;
      else next.weather = weather;
    }
    return next;
  }
  if (key.startsWith('phone.')) {
    const field = key.slice('phone.'.length);
    if (next.phone) {
      const phone = { ...next.phone };
      delete (phone as Record<string, unknown>)[field];
      if (Object.keys(phone).length === 0) delete next.phone;
      else next.phone = phone;
    }
    return next;
  }
  delete (next as Record<string, unknown>)[key];
  return next;
}

export interface ConditionPreset {
  id: string;
  label: string;
  hint: string;
  apply: (guards: ScheduleGuards) => ScheduleGuards;
}

export const CONDITION_PRESETS: readonly ConditionPreset[] = [
  {
    id: 'battery20',
    label: '车况 · 电量 ≥ 20%',
    hint: '低电量时不自动执行',
    apply: (guards) => ({ ...guards, minBatteryPercent: 20 }),
  },
  {
    id: 'online',
    label: '车况 · 车辆在线',
    hint: '离线时自动跳过',
    apply: (guards) => ({ ...guards, requireOnline: true }),
  },
  {
    id: 'pile',
    label: '车况 · 已连接私桩',
    hint: '需绑定常用私桩且在蓝牙范围',
    apply: (guards) => ({ ...guards, requirePileConnected: true }),
  },
  {
    id: 'cold',
    label: '天气 · 室外 < 10℃',
    hint: '低于 10℃ 才执行',
    apply: (guards) => ({ ...guards, maxOutsideTempC: 10 }),
  },
  {
    id: 'hot',
    label: '天气 · 室外 ≥ 32℃',
    hint: '高温才执行',
    apply: (guards) => ({ ...guards, minOutsideTempC: 32 }),
  },
  {
    id: 'noRain',
    label: '天气 · 避开降雨',
    hint: '降雨概率高时跳过',
    apply: (guards) => ({ ...guards, weather: { ...(guards.weather ?? {}), allowRain: false } }),
  },
  {
    id: 'charging',
    label: '手机 · 充电中',
    hint: '手机正在充电才执行',
    apply: (guards) => ({ ...guards, phone: { ...(guards.phone ?? {}), requireCharging: true } }),
  },
  {
    id: 'wifi',
    label: '手机 · 已连 Wi-Fi',
    hint: '需在设置中开启 Wi-Fi 权限',
    apply: (guards) => ({ ...guards, phone: { ...(guards.phone ?? {}), requireWifi: true } }),
  },
];

export function applyConditionPreset(guards: ScheduleGuards | undefined, presetId: string): ScheduleGuards {
  const preset = CONDITION_PRESETS.find((item) => item.id === presetId);
  if (!preset) return guards ? { ...guards } : {};
  return preset.apply(guards ? { ...guards } : {});
}

// ── 动作目录（按真实车型能力裁剪） ──────────────────────────────────────────

export interface ScheduleActionOption {
  commandId: string;
  label: string;
  tag: string;
  defaultArgs?: Record<string, unknown>;
  requiresPileBinding?: boolean;
}

export interface ActionCatalogContext {
  vehicleTypeCode?: string | null;
  function?: Record<string, boolean>;
  boundPileMac?: string | null;
}

export function listAvailableRuleActions(
  context: ActionCatalogContext,
): ScheduleActionOption[] {
  const typeCode = toKeyTypeCode(String(context.vehicleTypeCode ?? ''));
  if (isLegacyMonaUnsupported(typeCode)) return [];
  const caps = resolveCloudCapabilities({
    vehicleTypeCode: typeCode,
    function: context.function ?? {},
  });
  const tier = bleTier(typeCode);
  const trunkSupported = tier !== 'unsupported' && bleTrunkSupported(typeCode);
  const out: ScheduleActionOption[] = [];
  const add = (commandId: string, label: string, tag: string, defaultArgs?: Record<string, unknown>) => {
    out.push({ commandId, label, tag, ...(defaultArgs ? { defaultArgs } : {}) });
  };

  if (caps.quickWarm) add('hvac.quickWarm', '极速升温', 'AC');
  if (caps.quickCool) add('hvac.quickCool', '极速降温', 'AC');
  if (caps.highTemp) add('hvac.highTemp', '高温抑菌', 'AC');
  add('hvac.temp', '设置空调温度 24℃', 'AC', { temperature: 24 });
  add('hvac.on', '打开空调', 'AC');
  add('hvac.off', '关闭空调', 'AC');
  if (caps.frontDeforest) add('hvac.defrostFront.on', '前挡除霜', 'AC');
  if (caps.rearDeforest) add('hvac.defrostRear.on', '后挡除霜', 'AC');
  if (caps.driverSeatHeat) add('seat.driver.heat', '主驾座椅加热', 'SEAT', { mode: 2 });
  if (caps.passengerSeatHeat) add('seat.passenger.heat', '副驾座椅加热', 'SEAT', { mode: 2 });
  if (caps.backSeatHeat) {
    add('seat.leftRear.heat', '左后座椅加热', 'SEAT', { mode: 2 });
    add('seat.rightRear.heat', '右后座椅加热', 'SEAT', { mode: 2 });
  }
  if (caps.driverSeatWind) add('seat.driver.vent', '主驾座椅通风', 'SEAT', { mode: 2 });
  if (caps.passengerSeatWind) add('seat.passenger.vent', '副驾座椅通风', 'SEAT', { mode: 2 });
  if (caps.steeringHeat) add('steering.heatOn', '方向盘加热', 'SEAT');
  if (caps.mirrorHeat) add('mirror.heatOn', '后视镜加热', 'SEAT');
  add('door.lock', '锁车', 'DOOR');
  add('door.unlock', '解锁车门', 'DOOR');
  add('window.up', '全车车窗关闭', 'DOOR');
  add('window.down', '全车车窗通风', 'DOOR');
  if (caps.mqttTrunk || trunkSupported) {
    add('trunk.open', '开启尾门', 'DOOR');
    add('trunk.close', '关闭尾门', 'DOOR');
  }
  add('shade.open', '打开遮阳帘', 'DOOR');
  add('shade.close', '关闭遮阳帘', 'DOOR');
  add('light.flash', '闪灯', 'LIGHT');
  add('light.horn', '鸣笛', 'LIGHT');
  add('sentinel.on', '开启哨兵', 'GUARD');
  add('sentinel.off', '关闭哨兵', 'GUARD');
  add('temp.park', '开启临停', 'DOOR');
  add('remote.start', '远程启动', 'POWER');
  out.push({ commandId: 'pile.start', label: '蓝牙私桩开启充电', tag: 'PILE', requiresPileBinding: true });
  out.push({ commandId: 'pile.stop', label: '蓝牙私桩停止充电', tag: 'PILE', requiresPileBinding: true });
  add('notify', '发送系统通知', 'PUSH', { title: '定时任务提醒', body: '定时任务已执行' });
  return out;
}

export function actionLabelFor(action: ScheduleAction): string {
  const id = action.commandId;
  if (id === 'notify') {
    const title = typeof action.args?.title === 'string' ? action.args.title.trim() : '';
    return title ? `发送系统通知：${title}` : '发送系统通知';
  }
  if (id === 'hvac.temp') {
    const temp = action.args?.temperature ?? action.args?.temp ?? action.args?.value;
    return `开启空调 · ${typeof temp === 'number' ? `${temp}℃` : '24℃'}`;
  }
  if (id.startsWith('seat.')) {
    const [, zone, kind] = id.split('.');
    const zoneLabel = zone === 'driver' ? '主驾' : zone === 'passenger' ? '副驾' : zone === 'leftRear' ? '左后' : '右后';
    const mode = action.args?.mode ?? action.args?.level;
    const suffix = typeof mode === 'number' ? ` · ${mode} 挡` : '';
    return `${zoneLabel}座椅${kind === 'vent' ? '通风' : '加热'}${suffix}`;
  }
  if (id === 'hvac.quickWarm') return '极速升温';
  if (id === 'hvac.quickCool') return '极速降温';
  if (id === 'hvac.on') return '打开空调';
  if (id === 'hvac.off') return '关闭空调';
  if (id === 'door.lock') return '锁车';
  if (id === 'door.unlock') return '解锁车门';
  if (id === 'window.up') return '全车车窗关闭';
  if (id === 'window.down') return '全车车窗通风';
  if (id === 'trunk.open') return '开启尾门';
  if (id === 'trunk.close') return '关闭尾门';
  if (id === 'shade.open') return '打开遮阳帘';
  if (id === 'shade.close') return '关闭遮阳帘';
  if (id === 'light.flash') return '闪灯';
  if (id === 'light.horn') return '鸣笛';
  if (id === 'sentinel.on') return '开启哨兵';
  if (id === 'sentinel.off') return '关闭哨兵';
  if (id === 'temp.park') return '开启临停';
  if (id === 'remote.start') return '远程启动';
  if (id === 'pile.start') return '蓝牙私桩开启充电';
  if (id === 'pile.stop') return '蓝牙私桩停止充电';
  if (id === 'hvac.defrostFront.on') return '前挡除霜';
  if (id === 'hvac.defrostRear.on') return '后挡除霜';
  if (id === 'steering.heatOn') return '方向盘加热';
  if (id === 'mirror.heatOn') return '后视镜加热';
  return id;
}

export function isPileAction(action: ScheduleAction): boolean {
  return action.commandId === 'pile.start' || action.commandId === 'pile.stop';
}

/** 编辑器动作行副标题（蓝牙私桩近车提示等）。 */
export function actionHintFor(action: ScheduleAction): string | null {
  if (isPileAction(action)) return '仅近车蓝牙范围有效';
  if (action.commandId === 'remote.start') return '高敏动作，受三档安全策略约束';
  return null;
}

// ── 日志/口令/模板格式化 ──────────────────────────────────────────────────

export function formatRunStatusLabel(status: ScheduleRunStatus): string {
  if (status === 'success') return '成功';
  if (status === 'skipped') return '已跳过';
  if (status === 'needs_confirmation') return '待确认';
  return '失败';
}

export type LogFilterKey = 'all' | 'success' | 'skipped' | 'pending' | 'failed';

export const LOG_FILTER_OPTIONS: ReadonlyArray<{ key: LogFilterKey; label: string }> = [
  { key: 'all', label: '全部' },
  { key: 'success', label: '成功' },
  { key: 'skipped', label: '已跳过' },
  { key: 'pending', label: '待确认' },
  { key: 'failed', label: '失败' },
];

export function filterScheduleLogs(
  logs: readonly ScheduleRunLog[],
  filter: LogFilterKey,
): ScheduleRunLog[] {
  if (filter === 'all') return [...logs];
  const status: ScheduleRunStatus =
    filter === 'pending' ? 'needs_confirmation' : filter;
  return logs.filter((log) => log.status === status);
}

function pad2(value: number): string {
  return String(value).padStart(2, '0');
}

export function formatLogTime(ms: number, now: number = Date.now()): string {
  const d = new Date(ms);
  const diff = dayDiff(new Date(now), d);
  const time = `${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
  const day = diff === 0 ? '今天' : diff === -1 ? '昨天' : diff === -2 ? '前天' : `${d.getMonth() + 1}月${d.getDate()}日`;
  return `${day} ${time}`;
}

export function formatDurationMs(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return '—';
  if (ms < 1000) return `${Math.round(ms)}ms`;
  return `${(ms / 1000).toFixed(1)}s`;
}

/** 中文车辆拒绝原因映射（把车端错误码/原始消息归一为可读文案）。 */
export function localizeVehicleRejectReason(raw: string): string {
  const text = String(raw ?? '').trim();
  if (!text) return '车辆未返回明确原因';
  const lower = text.toLowerCase();
  if (/timeout|超时|未回执/.test(lower)) return '车辆未回执（超时），请确认车辆网络与信号';
  if (/12010101|未登录|登录.*失效|relogin/.test(lower)) return '登录已失效，请重新登录后再执行';
  if (/offline|离线|连接未就绪/.test(lower)) return '车辆当前离线，无法下发指令';
  if (/permission|权限|无权限/.test(lower)) return '当前账号没有远程控车权限';
  if (/unsupported|不支持|未配备/.test(lower)) return '当前车型未配备或不支持该动作';
  if (/e_timeout|近车蓝牙|蓝牙.*信号/.test(lower)) return '未检测到近车蓝牙信号，无法连接私人充电桩';
  if (/e_unbound_pile|未绑定.*私桩/.test(lower)) return '尚未绑定常用私桩，请前往「车控 → 连接充电桩」保存';
  if (/e_mac_mismatch|不匹配/.test(lower)) return '目标私桩与已绑定常用私桩不一致';
  if (/deny|forbidden|禁止|策略/.test(lower)) return '当前安全策略禁止该动作';
  if (/confirmation|需要.*确认/.test(lower)) return '涉及高敏动作，需要人工确认后执行';
  return text;
}

export function suggestFailureAdvice(log: ScheduleRunLog): string | null {
  if (log.status !== 'failed' && log.status !== 'needs_confirmation') return null;
  const detail = `${log.skippedReason ?? ''} ${log.redactedSummary ?? ''} ${log.pendingAction ?? ''}`;
  if (log.status === 'needs_confirmation' || /高敏|确认|pending/.test(detail)) {
    return '建议：请在「安全与外部连招」确认策略，或等待通知后手动确认';
  }
  if (/蓝牙|私桩|pile/i.test(detail)) {
    return '建议：请确认车辆停放于充电桩蓝牙覆盖范围内，且已在「车控 → 连接充电桩」绑定常用私桩';
  }
  if (/网络|离线|超时|timeout|offline/i.test(detail)) {
    return '建议：请检查手机与车辆网络连接后重试';
  }
  if (/权限|登录|relogin/i.test(detail)) {
    return '建议：请重新登录并确认账号具备远程控车权限';
  }
  return '建议：请检查触发条件与安全策略后重试';
}

/** 深链确认入口校验：仅接受未消费、未过期且仍待确认的同一任务日志。 */
export function isPendingConfirmationLogValid(
  log: ScheduleRunLog | null | undefined,
  taskId: string,
  now: number,
): boolean {
  if (!log || log.taskId !== taskId) return false;
  if (log.status !== 'needs_confirmation') return false;
  if (log.pendingOutcome) return false;
  if (!log.pendingAction) return false;
  if (typeof log.createdAt !== 'number' || !Number.isFinite(log.createdAt)) return false;
  return now - log.createdAt <= SCHEDULE_PENDING_CONFIRM_TTL_MS;
}

export function logSummaryText(log: ScheduleRunLog): string {
  if (log.status === 'skipped') {
    const reason = log.skippedReason || log.redactedSummary || '前置条件不满足';
    return `跳过原因：${reason}`;
  }
  if (log.status === 'needs_confirmation') {
    return log.redactedSummary || '涉及高敏动作，已推送系统通知待确认，超时未操作已自动取消';
  }
  if (log.status === 'failed') {
    const reason = localizeVehicleRejectReason(log.skippedReason || log.redactedSummary || '');
    return `失败原因：${reason}`;
  }
  return log.redactedSummary || '已执行';
}

export function maskExternalToken(token: string | null | undefined): string {
  const clean = typeof token === 'string' ? token.trim() : '';
  if (!clean) return '尚未生成';
  if (clean.length <= 8) return `${clean.slice(0, 2)}••••`;
  return `${clean.slice(0, 4)}••••${clean.slice(-4)}`;
}

export function buildExternalTriggerTemplate(
  taskId: string,
  token: string,
  baseUrl = 'xpeng://schedule/trigger',
): string {
  const safeTask = encodeURIComponent(taskId.trim() || 'task_id');
  const safeToken = encodeURIComponent(token.trim() || '<安全调用口令>');
  return `${baseUrl}?taskId=${safeTask}&token=${safeToken}`;
}

export function buildShortcutTemplates(
  taskId: string,
  token: string,
): Array<{ id: string; title: string; description: string; payload: string }> {
  const uri = buildExternalTriggerTemplate(taskId, token);
  return [
    {
      id: 'hyperos',
      title: '小米澎湃自动连招',
      description: '在澎湃连招中添加「打开链接」动作，粘贴下方 URI',
      payload: uri,
    },
    {
      id: 'tasker',
      title: 'Tasker',
      description: 'Tasker → 系统 → 发送 Intent（ACTION_VIEW），Data 填下方 URI',
      payload: uri,
    },
  ];
}

// ── 试跑预览/快照格式化 ────────────────────────────────────────────────────

export function summarizeVehicleStatus(status: VehicleStatus | null | undefined): string {
  if (!status) return '暂无实时车况';
  const charge = status.instant?.charge;
  const odometer = status.instant?.odometer;
  const hvac = status.instant?.hvac;
  const door = status.instant?.door;
  const soc = typeof charge?.battery_soc === 'number' ? `${charge.battery_soc}%` : '—';
  const range =
    typeof odometer?.avalible_driving_distance === 'number'
      ? `${odometer.avalible_driving_distance} km`
      : '—';
  const inner = typeof hvac?.hvac_inner_temp === 'number' ? `${hvac.hvac_inner_temp}℃` : '—';
  const locked = door?.driver_door_lock_st === 1 ? '已锁止' : '未锁止';
  return `SOC ${soc} · ${range} · 车内 ${inner} · ${locked}`;
}

export function summarizeGuardSnapshot(
  snapshot: {
    vehicleBatteryPercent: number | null;
    vehicleOnline: boolean | null;
    pileConnected: boolean | null;
    outsideTempC: number | null;
    weatherText: string | null;
    precipitationProbabilityPercent: number | null;
    phoneBatteryPercent: number | null;
    phoneCharging: boolean | null;
    networkTransport: string | null;
    wifiConnected: boolean | null;
    matchedPlace: boolean | null;
  } | null | undefined,
): string {
  if (!snapshot) return '暂无环境数据';
  const parts: string[] = [];
  if (snapshot.vehicleBatteryPercent !== null) parts.push(`电量 ${snapshot.vehicleBatteryPercent}%`);
  if (snapshot.vehicleOnline !== null) parts.push(snapshot.vehicleOnline ? '车辆在线' : '车辆离线');
  if (snapshot.pileConnected !== null) parts.push(snapshot.pileConnected ? '私桩已连接' : '私桩未连接');
  if (snapshot.outsideTempC !== null) parts.push(`室外 ${snapshot.outsideTempC}℃`);
  if (snapshot.weatherText) parts.push(snapshot.weatherText);
  if (snapshot.phoneBatteryPercent !== null) parts.push(`手机 ${snapshot.phoneBatteryPercent}%`);
  if (snapshot.phoneCharging !== null) parts.push(snapshot.phoneCharging ? '充电中' : '未充电');
  if (snapshot.wifiConnected !== null) parts.push(snapshot.wifiConnected ? '已连 Wi-Fi' : '未连 Wi-Fi');
  if (snapshot.networkTransport) parts.push(`网络 ${snapshot.networkTransport}`);
  return parts.length > 0 ? parts.join(' · ') : '暂无环境数据';
}

export interface GuardCheckLine {
  ok: boolean;
  text: string;
}

/** 将 dry-run guards 报告与任务真实 guards 映射成「✓/—」中文判定行（仅列出实际配置的条件）。 */
export function describeGuardReport(
  guards: ScheduleGuards | null | undefined,
  report: {
    ok: boolean;
    evaluated?: string[];
    violations?: Array<{ guard: string; message: string; expected?: string | number | boolean; actual?: string | number | boolean | null }>;
    warnings?: string[];
    skippedReason?: string;
    snapshot?: Parameters<typeof summarizeGuardSnapshot>[0];
  } | null | undefined,
): GuardCheckLine[] {
  if (!report) return [];
  const lines: GuardCheckLine[] = [];
  const snap = report.snapshot;
  const violations = report.violations ?? [];
  const violationFor = (guard: string) => violations.find((item) => item.guard === guard);
  const fmt = (value: number) => (Number.isInteger(value) ? String(value) : value.toFixed(1));
  const addLine = (guard: string, label: string, ok: boolean, violationMessage?: string) => {
    const violation = violationFor(guard);
    const passed = ok && !violation;
    lines.push({
      ok: passed,
      text: passed ? `${label}（命中）` : `${label}（${violation?.message ?? violationMessage ?? '未命中'}）`,
    });
  };

  if (guards?.minBatteryPercent !== undefined) {
    const actual = snap?.vehicleBatteryPercent;
    const known = actual !== null && actual !== undefined;
    addLine(
      'minBatteryPercent',
      `电量 ≥ ${guards.minBatteryPercent}%（当前 ${known ? `${fmt(actual)}%` : '未知'}）`,
      known && actual >= guards.minBatteryPercent,
      '未获取到车辆电量',
    );
  }
  if (guards?.requireOnline === true) {
    const actual = snap?.vehicleOnline;
    const known = actual !== null && actual !== undefined;
    addLine(
      'requireOnline',
      `车辆在线（当前 ${known ? (actual ? '在线' : '离线') : '未知'}）`,
      actual === true,
      '未获取到车辆在线状态',
    );
  }
  if (guards?.requirePileConnected === true) {
    const actual = snap?.pileConnected;
    const known = actual !== null && actual !== undefined;
    addLine(
      'requirePileConnected',
      `已连接私桩（当前 ${known ? (actual ? '已连接' : '未连接') : '未知'}）`,
      actual === true,
      '未获取到充电桩连接状态',
    );
  }
  if (guards?.maxOutsideTempC !== undefined) {
    const actual = snap?.outsideTempC;
    const known = actual !== null && actual !== undefined;
    addLine(
      'maxOutsideTempC',
      `室外 < ${guards.maxOutsideTempC}℃（当前 ${known ? `${fmt(actual)}℃` : '未知'}）`,
      known && actual < guards.maxOutsideTempC,
      '未获取到室外温度',
    );
  }
  if (guards?.minOutsideTempC !== undefined) {
    const actual = snap?.outsideTempC;
    const known = actual !== null && actual !== undefined;
    addLine(
      'minOutsideTempC',
      `室外 > ${guards.minOutsideTempC}℃（当前 ${known ? `${fmt(actual)}℃` : '未知'}）`,
      known && actual > guards.minOutsideTempC,
      '未获取到室外温度',
    );
  }
  if (guards?.weather?.allowRain !== undefined) {
    const allowRain = guards.weather.allowRain;
    const text = snap?.weatherText ?? '';
    const precip = snap?.precipitationProbabilityPercent;
    const rainy = /雨|雪|雷/.test(text) || (typeof precip === 'number' && precip >= 50);
    addLine(
      'weather.allowRain',
      `${allowRain ? '允许降雨' : '避开降雨'}（当前 ${text || '未知'}${typeof precip === 'number' ? ` · 降水 ${fmt(precip)}%` : ''}）`,
      allowRain || !rainy,
      '当前天气不允许执行',
    );
  }
  if (guards?.weather?.maxTempC !== undefined) {
    const actual = snap?.outsideTempC;
    const known = actual !== null && actual !== undefined;
    addLine(
      'weather.maxTempC',
      `体感 ≤ ${guards.weather.maxTempC}℃（当前 ${known ? `${fmt(actual)}℃` : '未知'}）`,
      known && actual <= guards.weather.maxTempC,
      '未获取到室外温度',
    );
  }
  if (guards?.weather?.minTempC !== undefined) {
    const actual = snap?.outsideTempC;
    const known = actual !== null && actual !== undefined;
    addLine(
      'weather.minTempC',
      `体感 > ${guards.weather.minTempC}℃（当前 ${known ? `${fmt(actual)}℃` : '未知'}）`,
      known && actual > guards.weather.minTempC,
      '未获取到室外温度',
    );
  }
  if (guards?.phone?.requireCharging === true) {
    const actual = snap?.phoneCharging;
    const known = actual !== null && actual !== undefined;
    addLine(
      'phone.requireCharging',
      `手机充电中（当前 ${known ? (actual ? '充电中' : '未充电') : '未知'}）`,
      actual === true,
      '未获取到手机充电状态',
    );
  }
  if (guards?.phone?.minBatteryPercent !== undefined) {
    const actual = snap?.phoneBatteryPercent;
    const known = actual !== null && actual !== undefined;
    addLine(
      'phone.minBatteryPercent',
      `手机电量 ≥ ${guards.phone.minBatteryPercent}%（当前 ${known ? `${fmt(actual)}%` : '未知'}）`,
      known && actual >= guards.phone.minBatteryPercent,
      '未获取到手机电量',
    );
  }
  if (guards?.phone?.requireWifi === true) {
    const actual = snap?.wifiConnected;
    const known = actual !== null && actual !== undefined;
    addLine(
      'phone.requireWifi',
      `已连接 Wi-Fi（当前 ${known ? (actual ? '已连接' : '未连接') : '未知'}）`,
      actual === true,
      '未获取到 Wi-Fi 状态',
    );
  }
  for (const violation of violations) {
    if (!lines.some((line) => !line.ok && line.text.includes(violation.message))) {
      lines.push({ ok: false, text: violation.message });
    }
  }
  for (const warning of report.warnings ?? []) {
    lines.push({ ok: true, text: warning });
  }
  if (lines.length === 0) {
    lines.push({ ok: report.ok, text: report.ok ? '无前置条件，直接执行' : report.skippedReason ?? '前置条件不满足' });
  }
  return lines;
}

export function isRuleOrAgent(task: ScheduleTask): ScheduleMode {
  return task.mode;
}

export function newTaskId(now: number = Date.now()): string {
  const rand = Math.floor(Math.random() * 0xffffffff)
    .toString(16)
    .padStart(8, '0');
  return `task_${now.toString(36)}_${rand}`;
}
