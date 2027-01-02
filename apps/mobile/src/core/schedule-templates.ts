/**
 * 内置高频定时任务模板库（Issue #64）。
 *
 * 每个模板都是普通数据 + 能力裁剪函数：按车型能力（#62 复用协议能力表）与已绑定常用私桩
 * 剔除不支持的步骤，并复用 `classifyScheduleRisk` 标注风险等级 / 最低安全策略。
 */
import type { ActionRiskLevel } from '@xpeng/protocol/src/ai-contracts.ts';
import { classifyScheduleRisk } from '@xpeng/protocol/src/ai-control-gate.ts';
import {
  SCHEDULE_DEFAULT_COOLDOWN_MS,
  normalizePileMac,
  type ScheduleAction,
  type ScheduleGuards,
  type ScheduleMode,
  type ScheduleNotifyMode,
  type SchedulePolicy,
  type ScheduleTrigger,
} from '@xpeng/protocol/src/schedule-contracts.ts';
import { resolveCloudCapabilities } from '@xpeng/protocol/src/cloud-capability.ts';
import {
  bleTier,
  bleTrunkSupported,
  isLegacyMonaUnsupported,
  toKeyTypeCode,
} from '@xpeng/protocol/src/vehicle-capability.ts';

export type TemplateRequirement =
  | 'quickWarm'
  | 'quickCool'
  | 'highTemp'
  | 'driverSeatHeat'
  | 'passengerSeatHeat'
  | 'backSeatHeat'
  | 'mqttTrunk'
  | 'bleTrunk'
  | 'frontDeforest'
  | 'rearDeforest'
  | 'boundPile';

export interface ScheduleTemplateAction extends ScheduleAction {
  /** 该动作依赖的车型能力 / 绑桩前提；缺失时尝试回退或剔除。 */
  requires?: TemplateRequirement[];
  /** 能力不可用时的替代动作（仍会再经能力校验）。 */
  fallback?: ScheduleAction;
}

export interface ScheduleTemplateRisk {
  /** 模板内最高风险等级（能力裁剪后动态重算）。 */
  level: ActionRiskLevel;
  /** 最低需要开启的定时任务安全策略；缺省 deny 即可执行低风险动作。 */
  requiresPolicy?: SchedulePolicy;
  /** 是否含 L2 高敏动作（需要一次性授权）。 */
  hasSensitiveAction: boolean;
  /** 风险标注文案（面向用户解释）。 */
  notes: string[];
}

export interface ScheduleTemplate {
  id: string;
  name: string;
  title: string;
  description: string;
  mode: ScheduleMode;
  trigger: ScheduleTrigger;
  guards?: ScheduleGuards;
  actions?: ScheduleTemplateAction[];
  prompt?: string;
  notifyMode: ScheduleNotifyMode;
  maxDailyRuns: number;
  cooldownMs: number;
  /** 必须保留的动作；若裁剪后缺失则模板不可用。 */
  requiredCommands?: string[];
  risk: ScheduleTemplateRisk;
}

export interface PrunedScheduleTemplate extends Omit<ScheduleTemplate, 'actions' | 'risk'> {
  actions?: ScheduleAction[];
  available: boolean;
  withheldActions: Array<{ commandId: string; reason: string }>;
  risk: ScheduleTemplateRisk;
  skipReason?: string;
}

export interface TemplateVehicleContext {
  vehicleTypeCode?: string | null;
  function?: Record<string, boolean>;
  boundPileMac?: string | null;
}

const RISK_RANK: Record<ActionRiskLevel, number> = {
  readonly: 0,
  low: 1,
  sensitive: 2,
  forbidden: 3,
};

function highestRisk(levels: readonly ActionRiskLevel[]): ActionRiskLevel {
  let highest: ActionRiskLevel = 'readonly';
  for (const level of levels) {
    if (RISK_RANK[level] > RISK_RANK[highest]) highest = level;
  }
  return highest;
}

export const BUILTIN_SCHEDULE_TEMPLATES: readonly ScheduleTemplate[] = [
  {
    id: 'winter-morning-preheat',
    name: '冬日早晨预热',
    title: '冬日早晨预热',
    description: '工作日早晨出门前，室外低于 10℃ 时提前开启极速升温并设定 24℃ 空调。',
    mode: 'rule',
    trigger: { kind: 'workdays', time: '07:30' },
    guards: { maxOutsideTempC: 10, requireOnline: true },
    actions: [
      {
        commandId: 'hvac.quickWarm',
        requires: ['quickWarm'],
        fallback: { commandId: 'hvac.temp', args: { temperature: 24 } },
        waitSeconds: 10,
      },
      {
        commandId: 'seat.driver.heat',
        args: { mode: 1 },
        requires: ['driverSeatHeat'],
        waitSeconds: 5,
      },
    ],
    notifyMode: 'failure_only',
    maxDailyRuns: 2,
    cooldownMs: SCHEDULE_DEFAULT_COOLDOWN_MS,
    risk: {
      level: 'low',
      hasSensitiveAction: false,
      notes: ['全部为舒适类低风险指令，无需高敏授权', '若车型无极速升温则自动回退为 24℃ 空调'],
    },
  },
  {
    id: 'bedtime-lock-window-check',
    name: '睡前忘锁/关窗巡检',
    title: '睡前忘锁/关窗巡检',
    description: '每晚睡前自动落锁并关闭全车车窗，避免忘锁或忘关窗。',
    mode: 'rule',
    trigger: { kind: 'daily', time: '22:30' },
    guards: { requireOnline: true },
    actions: [
      { commandId: 'door.lock' },
      { commandId: 'window.up', waitSeconds: 5 },
      { commandId: 'notify', args: { title: '睡前巡检完成', body: '已执行落锁与关窗' } },
    ],
    notifyMode: 'failure_only',
    maxDailyRuns: 1,
    cooldownMs: SCHEDULE_DEFAULT_COOLDOWN_MS,
    risk: {
      level: 'low',
      hasSensitiveAction: false,
      notes: ['落锁/关窗为低风险指令；如遇敏感动作不会自动确认'],
    },
  },
  {
    id: 'low-battery-charge-reminder',
    name: '低电量充电提醒',
    title: '低电量充电提醒',
    description: '晚间提醒用户检查车辆电量并及时充电（不会触发任何车控或私桩写入）。',
    mode: 'rule',
    trigger: { kind: 'daily', time: '20:00' },
    guards: { requireOnline: true },
    actions: [
      {
        commandId: 'notify',
        args: { title: '低电量充电提醒', body: '请检查车辆电量，电量偏低时请及时安排充电' },
      },
    ],
    notifyMode: 'every',
    maxDailyRuns: 1,
    cooldownMs: SCHEDULE_DEFAULT_COOLDOWN_MS,
    risk: {
      level: 'low',
      hasSensitiveAction: false,
      notes: ['仅发送本地通知，不执行任何车控动作'],
    },
  },
  {
    id: 'garage-offpeak-pile-charge',
    name: '地库私桩谷电充电',
    title: '地库私桩谷电充电',
    description: '夜间谷电时段启动已绑定常用蓝牙私桩充电，10 秒后发通知告知结果。',
    mode: 'rule',
    trigger: { kind: 'daily', time: '23:30' },
    guards: { requirePileConnected: true },
    actions: [
      { commandId: 'pile.start', waitSeconds: 10 },
      { commandId: 'notify', args: { title: '谷电充电已启动', body: '已通过常用蓝牙私桩启动充电' } },
    ],
    requiredCommands: ['pile.start'],
    notifyMode: 'failure_only',
    maxDailyRuns: 1,
    cooldownMs: SCHEDULE_DEFAULT_COOLDOWN_MS,
    risk: {
      level: 'low',
      hasSensitiveAction: false,
      notes: ['仅允许已绑定常用私桩 MAC 的 pile.start/pile.stop，禁止后台盲扫'],
    },
  },
  {
    id: 'offwork-climate-ai',
    name: '下班前智能温控',
    title: '下班前智能温控',
    description: '工作日下班前由受控 AI 根据车况与室外温度，将车内空调调节到舒适温度（如 23℃）。',
    mode: 'agent',
    trigger: { kind: 'workdays', time: '17:30' },
    guards: { requireOnline: true },
    prompt:
      '下班前请查看当前车况与室外温度，在车辆在线时把空调温度调到舒适的 23℃；如果车况显示空调已开启且温度合适则不要重复下发。只允许使用舒适类低风险温控动作，不要执行解锁、尾门、车窗、远程启动、远程查看或直线召唤。',
    notifyMode: 'failure_only',
    maxDailyRuns: 2,
    cooldownMs: SCHEDULE_DEFAULT_COOLDOWN_MS,
    risk: {
      level: 'low',
      hasSensitiveAction: false,
      notes: ['AI 受控任务，单轮最多 3 步工具调用、总预算 75 秒', '提示词约束只执行低风险温控动作，高敏动作按三档策略拦截'],
    },
  },
];

/** 别名：兼容按「内置模板库」语义引用。 */
export const SCHEDULE_TEMPLATES = BUILTIN_SCHEDULE_TEMPLATES;

export function getScheduleTemplate(id: string): ScheduleTemplate | null {
  const key = typeof id === 'string' ? id.trim() : '';
  return BUILTIN_SCHEDULE_TEMPLATES.find((template) => template.id === key) ?? null;
}

export const getScheduleTemplateById = getScheduleTemplate;

export function listScheduleTemplates(): readonly ScheduleTemplate[] {
  return BUILTIN_SCHEDULE_TEMPLATES;
}

function requirementSatisfied(
  requirement: TemplateRequirement,
  context: {
    caps: ReturnType<typeof resolveCloudCapabilities>;
    trunkSupported: boolean;
    boundPileMac: string | null;
  },
): boolean {
  switch (requirement) {
    case 'quickWarm':
      return context.caps.quickWarm;
    case 'quickCool':
      return context.caps.quickCool;
    case 'highTemp':
      return context.caps.highTemp;
    case 'driverSeatHeat':
      return context.caps.driverSeatHeat;
    case 'passengerSeatHeat':
      return context.caps.passengerSeatHeat;
    case 'backSeatHeat':
      return context.caps.backSeatHeat;
    case 'mqttTrunk':
      return context.caps.mqttTrunk;
    case 'bleTrunk':
      return context.trunkSupported;
    case 'frontDeforest':
      return context.caps.frontDeforest;
    case 'rearDeforest':
      return context.caps.rearDeforest;
    case 'boundPile':
      return context.boundPileMac !== null;
  }
}

function requirementReason(requirement: TemplateRequirement): string {
  if (requirement === 'boundPile') {
    return '尚未绑定常用私桩，请前往「车控 → 连接充电桩」保存常用私桩';
  }
  return `当前车型不支持该能力（${requirement}）`;
}

function riskOfActions(
  actions: readonly ScheduleAction[],
  mode: ScheduleMode,
  boundPileMac: string | null,
  baseNotes: readonly string[],
): ScheduleTemplateRisk {
  const levels: ActionRiskLevel[] = [];
  const notes = new Set(baseNotes);
  for (const action of actions) {
    if (action.commandId === 'notify') {
      levels.push('readonly');
      continue;
    }
    if (action.commandId === 'pile.start' || action.commandId === 'pile.stop') {
      // 未绑定私桩时模板仍可选择，由编辑器展示绑定引导并阻止保存/试跑。
      levels.push('low');
      if (!boundPileMac) {
        notes.add('尚未绑定常用私桩：保存/试跑前需前往「车控 → 连接充电桩」绑定');
      }
      continue;
    }
    const level = classifyScheduleRisk(action.commandId, 'all', mode, {
      boundPileMac,
      ...(typeof action.args?.mac === 'string' ? { mac: action.args.mac } : {}),
    });
    levels.push(level);
  }
  const level = highestRisk(levels);
  const hasSensitiveAction = levels.includes('sensitive');
  let requiresPolicy: SchedulePolicy | undefined;
  if (hasSensitiveAction) {
    requiresPolicy = mode === 'agent' ? 'all' : 'rules_only';
    notes.add(
      mode === 'agent'
        ? '包含高敏动作：需将安全策略设为「全部允许（all）」并由一次性授权放行'
        : '包含高敏动作：需将安全策略设为「仅规则（rules_only）」或以上并由一次性授权放行',
    );
  }
  if (levels.includes('forbidden')) {
    notes.add('包含定时任务永久禁止的动作，已按 fail-closed 剔除');
  }
  if (actions.some((action) => action.commandId.startsWith('pile.'))) {
    notes.add('蓝牙私桩动作仅支持已绑定常用私桩 MAC');
  }
  return {
    level,
    ...(requiresPolicy ? { requiresPolicy } : {}),
    hasSensitiveAction,
    notes: [...notes],
  };
}

/**
 * 按车型能力与绑桩状态裁剪模板：不支持的动作被剔除或回退，并重新标注风险。
 */
export function pruneScheduleTemplate(
  templateOrId: ScheduleTemplate | string,
  vehicle: TemplateVehicleContext = {},
): PrunedScheduleTemplate {
  const template =
    typeof templateOrId === 'string' ? getScheduleTemplate(templateOrId) : templateOrId;
  if (!template) {
    throw new Error(`未知定时任务模板：${String(templateOrId)}`);
  }
  const typeCode = toKeyTypeCode(String(vehicle.vehicleTypeCode ?? ''));
  const boundPileMac = normalizePileMac(vehicle.boundPileMac ?? null);
  const caps = resolveCloudCapabilities({
    vehicleTypeCode: typeCode,
    function: vehicle.function ?? {},
  });
  const trunkSupported = bleTier(typeCode) !== 'unsupported' && bleTrunkSupported(typeCode);
  const context = { caps, trunkSupported, boundPileMac };
  const withheldActions: Array<{ commandId: string; reason: string }> = [];
  const actions: ScheduleAction[] = [];

  if (isLegacyMonaUnsupported(typeCode)) {
    const legacyRisk = riskOfActions([], template.mode, boundPileMac, template.risk.notes);
    return {
      ...template,
      actions: template.actions ? [] : undefined,
      available: false,
      withheldActions: (template.actions ?? []).map((action) => ({
        commandId: action.commandId,
        reason: '2024 款老款 MONA M03 暂不支持云端状态与车控',
      })),
      risk:
        template.mode === 'agent' && !Array.isArray(template.actions)
          ? { ...legacyRisk, level: template.risk.level }
          : legacyRisk,
      skipReason: '2024 款老款 MONA M03 暂不支持云端状态与车控',
    };
  }

  if (Array.isArray(template.actions)) {
    for (const action of template.actions) {
      const requirements = action.requires ?? [];
      const missing = requirements.find((req) => !requirementSatisfied(req, context));
      if (!missing) {
        // 剥离模板专用字段，只输出 #62 契约动作。
        const clean: ScheduleAction = { commandId: action.commandId };
        if (action.args !== undefined) clean.args = { ...action.args };
        if (action.waitSeconds !== undefined) clean.waitSeconds = action.waitSeconds;
        actions.push(clean);
        continue;
      }
      if (action.fallback) {
        const fallbackClean: ScheduleAction = { commandId: action.fallback.commandId };
        if (action.fallback.args !== undefined) fallbackClean.args = { ...action.fallback.args };
        if (action.fallback.waitSeconds !== undefined) {
          fallbackClean.waitSeconds = action.fallback.waitSeconds;
        }
        actions.push(fallbackClean);
        withheldActions.push({
          commandId: action.commandId,
          reason: `${requirementReason(missing)}，已回退为 ${action.fallback.commandId}`,
        });
        continue;
      }
      withheldActions.push({ commandId: action.commandId, reason: requirementReason(missing) });
    }
  }

  const required = template.requiredCommands ?? [];
  const missingRequired = required.filter(
    (commandId) => !actions.some((action) => action.commandId === commandId),
  );
  const available = missingRequired.length === 0;
  const skipReason =
    missingRequired.length > 0
      ? missingRequired
          .map((commandId) => {
            const withheld = withheldActions.find((item) => item.commandId === commandId);
            return withheld?.reason ?? `缺少必需动作：${commandId}`;
          })
          .join('；')
      : undefined;
  const computedRisk = riskOfActions(actions, template.mode, boundPileMac, template.risk.notes);
  const risk =
    template.mode === 'agent' && !Array.isArray(template.actions)
      ? { ...computedRisk, level: template.risk.level }
      : computedRisk;
  const pruned: PrunedScheduleTemplate = {
    ...template,
    ...(template.actions ? { actions } : {}),
    available,
    withheldActions,
    risk,
    ...(skipReason ? { skipReason } : {}),
  };
  return pruned;
}

/** 模板能力裁剪别名。 */
export const adaptScheduleTemplateForVehicle = pruneScheduleTemplate;

/** 返回模板声明动作（供调用方做风险/等待二次校验）。 */
export function templateActionsForRisk(
  template: Pick<ScheduleTemplate, 'actions'>,
): readonly ScheduleTemplateAction[] {
  return template.actions ?? [];
}
