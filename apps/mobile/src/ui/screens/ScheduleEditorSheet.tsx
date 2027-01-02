/**
 * 定时任务编辑器（固定规则 / AI 助手 + 模拟演练预览）。
 *
 * 终审设计 S2/S3：一句话草稿、双模式、触发方式/时间/精度/外部连招、
 * 前置条件标签、按真实车型能力裁剪的动作列表、步间等待（仅 5/10/15/30s 且累计 ≤30s）、
 * 蓝牙私桩绑定引导、暖琥珀风险提示与「模拟演练 · 未下发车辆」预览。
 */
import { useEffect, useMemo, useRef, useState } from 'react';
import type * as React from 'react';
import {
  Clipboard,
  Modal,
  Pressable,
  ScrollView,
  Text,
  TextInput,
  ToastAndroid,
  useWindowDimensions,
  View,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import type { Vehicle } from '@xpeng/protocol/src/vehicles';
import {
  SCHEDULE_DEFAULT_COOLDOWN_MS,
  type RuleScheduleTask,
  type ScheduleAction,
  type ScheduleGuards,
  type ScheduleMode,
  type ScheduleTask,
  type ScheduleTrigger,
  type ScheduleTriggerKind,
} from '@xpeng/protocol/src/schedule-contracts';
import { SheetShell } from '../components';
import { Icon } from '../icons';
import { useScheme } from '../../core/theme';
import { aiConfigStore } from '../../core/ai-config-store';
import { carLink } from '../../core/car';
import {
  deleteScheduleTask,
  getExternalTriggerConfig,
  getSchedulePolicy,
  saveScheduleTask,
  ScheduleStoreError,
} from '../../core/schedule-store';
import { getScheduleRuntime, syncScheduleAlarms } from '../../core/schedule-task';
import { draftScheduleTask } from '../../core/ai/schedule-rule-draft';
import { getScheduleTemplate, pruneScheduleTemplate } from '../../core/schedule-templates';
import { scheduleTheme } from '../schedule/schedule-theme';
import {
  CONDITION_PRESETS,
  SCHEDULE_MAX_TOTAL_WAIT_SECONDS,
  TRIGGER_KIND_OPTIONS,
  actionHintFor,
  actionLabelFor,
  applyConditionPreset,
  applyDraftAutoExpand,
  availableWaitOptions,
  buildExternalTriggerTemplate,
  buildGuardTags,
  createManualConfigExpandState,
  describeGuardReport,
  formatMinutesAsTime,
  formatTimeHHmm,
  isAgentMissingModelTask,
  isLegacyOnceTask,
  isPileAction,
  listAvailableRuleActions,
  newTaskId,
  nextWaitSeconds,
  parseTimeMinutes,
  removeGuardTag,
  setActionWait,
  setManualConfigExpanded,
  summarizeGuardSnapshot,
  summarizeVehicleStatus,
  toggleManualConfigExpanded,
  totalWaitSeconds,
  triggerSummary,
  type ManualConfigExpandState,
  type ScheduleActionOption,
} from '../schedule/schedule-ui-model';
import {
  CRON_PRESETS,
  describeCronExpression,
  getNextCronOccurrences,
  parseCronExpression,
} from '../schedule/schedule-cron';

type PrecisionMode = 'exact' | 'eco';

function defaultGuards(): ScheduleGuards {
  return { minBatteryPercent: 20 };
}

function defaultActionsFor(options: readonly ScheduleActionOption[]): ScheduleAction[] {
  const byId = new Map(options.map((option) => [option.commandId, option]));
  const picked: ScheduleAction[] = [];
  for (const id of ['hvac.temp', 'seat.driver.heat']) {
    const option = byId.get(id);
    if (!option) continue;
    picked.push({
      commandId: option.commandId,
      ...(option.defaultArgs ? { args: { ...option.defaultArgs } } : {}),
      ...(picked.length === 1 ? { waitSeconds: 5 } : {}),
    });
  }
  if (picked.length > 0) return picked;
  const fallback = options[0];
  return fallback
    ? [
        {
          commandId: fallback.commandId,
          ...(fallback.defaultArgs ? { args: { ...fallback.defaultArgs } } : {}),
        },
      ]
    : [];
}

function cloneGuards(guards: ScheduleGuards | undefined): ScheduleGuards {
  if (!guards) return {};
  return JSON.parse(JSON.stringify(guards)) as ScheduleGuards;
}

function cloneActions(actions: ScheduleAction[]): ScheduleAction[] {
  return JSON.parse(JSON.stringify(actions)) as ScheduleAction[];
}

function maskedMac(mac: string | null): string {
  if (!mac) return '';
  const tail = mac.replace(/[^0-9A-Fa-f]/g, '').slice(-4).toUpperCase();
  return `••••••••${tail}`;
}

function toast(message: string): void {
  try {
    ToastAndroid.show(message, ToastAndroid.SHORT);
  } catch {
    // 非 Android 环境静默降级
  }
}

function pad2(value: number): string {
  return String(value).padStart(2, '0');
}

function formatCronOccurrence(ms: number): string {
  const d = new Date(ms);
  const weekdays = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${weekdays[d.getDay()]} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

export interface ScheduleEditorSheetProps {
  visible: boolean;
  vehicle: Vehicle;
  uid: string;
  caps?: unknown;
  trunkSupported?: boolean;
  boundPileMac: string | null;
  hasModelKey: boolean;
  initialTask?: ScheduleTask | null;
  initialTemplateId?: string | null;
  onClose: () => void;
  onSaved: () => void | Promise<void>;
  onOpenConfig: () => void;
  onGoControl: () => void;
}

export function ScheduleEditorSheet({
  visible,
  vehicle,
  uid,
  boundPileMac,
  hasModelKey: hasModelKeyProp,
  initialTask,
  initialTemplateId,
  onClose,
  onSaved,
  onOpenConfig,
  onGoControl,
}: ScheduleEditorSheetProps): React.JSX.Element {
  const scheme = useScheme();
  const theme = scheduleTheme(scheme);
  const { height: winHeight } = useWindowDimensions();
  const insets = useSafeAreaInsets();
  const [mode, setMode] = useState<ScheduleMode>('rule');
  const [title, setTitle] = useState('');
  const [triggerKind, setTriggerKind] = useState<ScheduleTriggerKind>('daily');
  const [time, setTime] = useState('07:30');
  const [cronExpr, setCronExpr] = useState('0 7 * * *');
  const [weekdays, setWeekdays] = useState<number[]>([1, 2, 3, 4, 5]);
  const [precision, setPrecision] = useState<PrecisionMode>('exact');
  const [externalTriggerEnabled, setExternalTriggerEnabled] = useState(false);
  const [guards, setGuards] = useState<ScheduleGuards>(defaultGuards);
  const [guardsExpanded, setGuardsExpanded] = useState(true);
  const [showConditionPicker, setShowConditionPicker] = useState(false);
  const [actions, setActions] = useState<ScheduleAction[]>([]);
  const [showActionPicker, setShowActionPicker] = useState(false);
  const [prompt, setPrompt] = useState('');
  const [notifyMode, setNotifyMode] = useState<ScheduleTask['notifyMode']>('failure_only');
  const [maxDailyRuns, setMaxDailyRuns] = useState(1);
  const [cooldownMs, setCooldownMs] = useState(SCHEDULE_DEFAULT_COOLDOWN_MS);
  const [createdAt, setCreatedAt] = useState<number>(() => Date.now());
  const [taskId, setTaskId] = useState<string>(() => newTaskId());
  const [draftInput, setDraftInput] = useState('');
  const [draftBusy, setDraftBusy] = useState(false);
  const [draftError, setDraftError] = useState<string | null>(null);
  const [needsKeyGuide, setNeedsKeyGuide] = useState(false);
  const [hasModelKey, setHasModelKey] = useState(hasModelKeyProp);
  const [manualExpand, setManualExpand] = useState<ManualConfigExpandState>(() =>
    createManualConfigExpandState({
      hasModelKey: hasModelKeyProp,
      isEditing: Boolean(initialTask),
      fromTemplate: Boolean(initialTemplateId),
      mode: initialTask?.mode ?? 'rule',
    }),
  );
  const draftAutoKeyRef = useRef(0);
  const syncedOpenSessionRef = useRef<string | null>(null);
  const openSessionKey = visible
    ? `${initialTask?.id ?? ''}|${initialTemplateId ?? ''}|${initialTask ? 'edit' : initialTemplateId ? 'template' : 'new'}`
    : '';
  if (!visible) {
    syncedOpenSessionRef.current = null;
  } else if (syncedOpenSessionRef.current !== openSessionKey) {
    // visible 打开的首帧同步对齐 prop，避免旧 agent/有 Key 状态在 effect 前闪现。
    syncedOpenSessionRef.current = openSessionKey;
    setHasModelKey(hasModelKeyProp);
    setManualExpand(
      createManualConfigExpandState({
        hasModelKey: hasModelKeyProp,
        isEditing: Boolean(initialTask),
        fromTemplate: Boolean(initialTemplateId),
        mode: initialTask?.mode ?? 'rule',
      }),
    );
  }
  const [errorText, setErrorText] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [disabling, setDisabling] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [dryRunBusy, setDryRunBusy] = useState(false);
  const [dryRun, setDryRun] = useState<
    | {
        badge: string;
        snapshotText: string;
        vehicleText: string;
        guardLines: Array<{ ok: boolean; text: string }>;
        reasoning: string;
        plans: Array<{ label: string; risk: string; status: string; reason?: string; waitSeconds?: number }>;
        summary: string;
        wouldRun: boolean;
      }
    | null
  >(null);
  const [externalToken, setExternalToken] = useState('');

  const actionOptions = useMemo(
    () =>
      listAvailableRuleActions({
        vehicleTypeCode: vehicle.vehicleTypeCode,
        function: vehicle.function,
        boundPileMac,
      }),
    [vehicle.vehicleTypeCode, vehicle.function, boundPileMac],
  );

  const guardTags = useMemo(() => buildGuardTags(guards), [guards]);
  const totalWait = useMemo(() => totalWaitSeconds(actions), [actions]);
  const hasUnboundPile = mode === 'rule' && actions.some((action) => isPileAction(action)) && !boundPileMac;
  const isAgentDegraded = isAgentMissingModelTask(initialTask ?? null, hasModelKey);
  const isNewAgentMissingModel = !hasModelKey && mode === 'agent' && !initialTask;
  const cronParse = useMemo(
    () => (triggerKind === 'cron' ? parseCronExpression(cronExpr) : null),
    [triggerKind, cronExpr],
  );
  const cronOccurrences = useMemo(() => {
    if (triggerKind !== 'cron' || !cronParse?.ok) return [];
    return getNextCronOccurrences(cronExpr, Date.now(), 3);
  }, [triggerKind, cronExpr, cronParse?.ok]);
  const cronError = useMemo(() => {
    if (triggerKind !== 'cron' || !cronParse) return null;
    if (!cronParse.ok) return cronParse.message;
    if (cronOccurrences.length === 0) {
      return 'Cron 表达式在 8 年内没有可触发时刻（E_CRON_NO_OCCURRENCE）';
    }
    return null;
  }, [triggerKind, cronParse, cronOccurrences.length]);
  const cronDescription = useMemo(
    () => (triggerKind === 'cron' && cronParse?.ok ? describeCronExpression(cronExpr) : ''),
    [triggerKind, cronExpr, cronParse?.ok],
  );

  // 依赖值通过 ref 读取：切车/绑定变化不应重置正在编辑的表单草稿，仅在重新打开或切换任务/模板时初始化。
  const vehicleRef = useRef(vehicle);
  vehicleRef.current = vehicle;
  const boundPileMacRef = useRef(boundPileMac);
  boundPileMacRef.current = boundPileMac;
  const actionOptionsRef = useRef(actionOptions);
  actionOptionsRef.current = actionOptions;

  // 打开时按任务/模板/新建重置表单与读取实时依赖（模型配置、外部口令）。
  useEffect(() => {
    if (!visible) return;
    let cancelled = false;
    const currentVehicle = vehicleRef.current;
    const currentBoundPileMac = boundPileMacRef.current;
    const currentActionOptions = actionOptionsRef.current;
    setErrorText(null);
    setDraftError(null);
    setNeedsKeyGuide(false);
    setDryRun(null);
    setShowActionPicker(false);
    setShowConditionPicker(false);
    setDisabling(false);
    setDraftInput('');
    // visible 打开时先用父级 prop 同步初始化，避免旧 agent 首帧露成可编辑态或有 Key 时闪现引导条。
    setHasModelKey(hasModelKeyProp);
    setManualExpand(
      createManualConfigExpandState({
        hasModelKey: hasModelKeyProp,
        isEditing: Boolean(initialTask),
        fromTemplate: Boolean(initialTemplateId),
        mode: initialTask?.mode ?? 'rule',
      }),
    );
    aiConfigStore
      .getConfigSummary()
      .then((summary) => {
        if (cancelled) return;
        const configured = summary.configured === true;
        if (configured === hasModelKeyProp) return;
        setHasModelKey(configured);
        setManualExpand(
          createManualConfigExpandState({
            hasModelKey: configured,
            isEditing: Boolean(initialTask),
            fromTemplate: Boolean(initialTemplateId),
            mode: initialTask?.mode ?? 'rule',
          }),
        );
      })
      .catch(() => {
        if (cancelled) return;
        // 异步校验失败时保留 prop 同步值，不把首帧误判为无 Key/有 Key。
        setHasModelKey(hasModelKeyProp);
      });
    getExternalTriggerConfig()
      .then((config) => {
        if (!cancelled) setExternalToken(config.token || '');
      })
      .catch(() => {
        if (!cancelled) setExternalToken('');
      });

    if (initialTask) {
      setMode(initialTask.mode);
      setTitle(initialTask.title);
      setTriggerKind(initialTask.trigger.kind);
      setTime(formatTimeHHmm(initialTask.trigger.time));
      setCronExpr(
        initialTask.trigger.kind === 'cron' && typeof initialTask.trigger.expr === 'string'
          ? initialTask.trigger.expr
          : '0 7 * * *',
      );
      setWeekdays(
        initialTask.trigger.kind === 'custom'
          ? [...(initialTask.trigger.weekdays ?? [1, 2, 3, 4, 5])]
          : [1, 2, 3, 4, 5],
      );
      setPrecision(
        typeof initialTask.trigger.windowSeconds === 'number' && initialTask.trigger.windowSeconds > 0
          ? 'eco'
          : 'exact',
      );
      setExternalTriggerEnabled(initialTask.externalTriggerEnabled === true);
      setGuards(cloneGuards(initialTask.guards));
      setActions(
        initialTask.mode === 'rule'
          ? cloneActions(initialTask.actions)
          : defaultActionsFor(currentActionOptions),
      );
      setPrompt(initialTask.mode === 'agent' ? initialTask.prompt : '');
      setNotifyMode(initialTask.notifyMode);
      setMaxDailyRuns(initialTask.maxDailyRuns);
      setCooldownMs(initialTask.cooldownMs);
      setCreatedAt(initialTask.createdAt);
      setTaskId(initialTask.id);
    } else if (initialTemplateId) {
      const template = getScheduleTemplate(initialTemplateId);
      if (template) {
        const pruned = pruneScheduleTemplate(template, {
          vehicleTypeCode: currentVehicle.vehicleTypeCode,
          function: currentVehicle.function,
          boundPileMac: currentBoundPileMac,
        });
        setMode(pruned.mode);
        setTitle(pruned.title || pruned.name);
        setTriggerKind(pruned.trigger.kind);
        setTime(formatTimeHHmm(pruned.trigger.time));
        setCronExpr(
          pruned.trigger.kind === 'cron' && typeof pruned.trigger.expr === 'string'
            ? pruned.trigger.expr
            : '0 7 * * *',
        );
        setWeekdays([...(pruned.trigger.weekdays ?? [1, 2, 3, 4, 5])]);
        setPrecision(
          typeof pruned.trigger.windowSeconds === 'number' && pruned.trigger.windowSeconds > 0
            ? 'eco'
            : 'exact',
        );
        setExternalTriggerEnabled(false);
        setGuards(cloneGuards(pruned.guards));
        setActions(
          pruned.mode === 'rule' && Array.isArray(pruned.actions) && pruned.actions.length > 0
            ? cloneActions(pruned.actions)
            : defaultActionsFor(currentActionOptions),
        );
        setPrompt(pruned.mode === 'agent' ? pruned.prompt ?? '' : '');
        setNotifyMode(pruned.notifyMode);
        setMaxDailyRuns(pruned.maxDailyRuns);
        setCooldownMs(pruned.cooldownMs);
        setCreatedAt(Date.now());
        setTaskId(newTaskId());
        if (!pruned.available) {
          setErrorText(pruned.skipReason ?? '当前车型不满足该模板能力要求，已按可用能力裁剪');
        }
      }
    } else {
      setMode('rule');
      setTitle('');
      setTriggerKind('daily');
      setTime('07:30');
      setCronExpr('0 7 * * *');
      setWeekdays([1, 2, 3, 4, 5]);
      setPrecision('exact');
      setExternalTriggerEnabled(false);
      setGuards(defaultGuards());
      setActions(defaultActionsFor(currentActionOptions));
      setPrompt('');
      setNotifyMode('failure_only');
      setMaxDailyRuns(1);
      setCooldownMs(SCHEDULE_DEFAULT_COOLDOWN_MS);
      setCreatedAt(Date.now());
      setTaskId(newTaskId());
    }
    return () => {
      cancelled = true;
    };
  }, [visible, initialTask?.id, initialTemplateId]);

  const buildTrigger = (): ScheduleTrigger => {
    if (triggerKind === 'cron') {
      const trigger: ScheduleTrigger = { kind: 'cron', expr: cronExpr.trim() };
      if (precision === 'eco') trigger.windowSeconds = 300;
      return trigger;
    }
    const trigger: ScheduleTrigger = { kind: triggerKind, time: formatTimeHHmm(time) };
    if (triggerKind === 'custom') trigger.weekdays = [...weekdays].sort((a, b) => a - b);
    if (precision === 'eco') trigger.windowSeconds = 300;
    return trigger;
  };

  const buildTask = (overrideTitle?: string): ScheduleTask => {
    const now = Date.now();
    const base = {
      id: taskId,
      uid: uid || initialTask?.uid || '',
      vin: vehicle.vin,
      title: (overrideTitle ?? title).trim() || '未命名定时任务',
      enabled: initialTask?.enabled ?? true,
      trigger: buildTrigger(),
      ...(guardTags.length > 0 ? { guards: cloneGuards(guards) } : {}),
      notifyMode,
      maxDailyRuns,
      cooldownMs,
      externalTriggerEnabled,
      createdAt,
      updatedAt: now,
    };
    if (mode === 'rule') {
      const task: RuleScheduleTask = {
        ...base,
        mode: 'rule',
        actions: cloneActions(actions),
      };
      return task;
    }
    return { ...base, mode: 'agent', prompt: prompt.trim() };
  };

  const applyDraft = (draft: NonNullable<Awaited<ReturnType<typeof draftScheduleTask>>['draft']>): void => {
    setMode(draft.mode);
    if (draft.title) setTitle(draft.title);
    setTriggerKind(draft.trigger.kind);
    if (draft.trigger.kind === 'cron') {
      setCronExpr(draft.trigger.expr ?? '');
    } else {
      setTime(formatTimeHHmm(draft.trigger.time));
    }
    if (draft.trigger.kind === 'custom') setWeekdays([...(draft.trigger.weekdays ?? [1, 2, 3, 4, 5])]);
    setPrecision(
      typeof draft.trigger.windowSeconds === 'number' && draft.trigger.windowSeconds > 0 ? 'eco' : 'exact',
    );
    setGuards(cloneGuards(draft.guards));
    if (draft.mode === 'rule') {
      setActions(cloneActions(draft.actions));
      setPrompt('');
    } else {
      setPrompt(draft.prompt);
    }
    setNotifyMode(draft.notifyMode);
    setMaxDailyRuns(draft.maxDailyRuns);
    setCooldownMs(draft.cooldownMs);
    draftAutoKeyRef.current += 1;
    setManualExpand((prev) => applyDraftAutoExpand(prev, `draft-${draftAutoKeyRef.current}`));
  };

  const runDraft = async (): Promise<void> => {
    const text = draftInput.trim();
    if (!text) {
      setDraftError('请先输入一句话描述，例如「每天 7:30 预热车辆」');
      return;
    }
    if (mode === 'agent' && !hasModelKey) {
      setNeedsKeyGuide(true);
      setDraftError('AI 助手模式需要先配置模型密钥');
      return;
    }
    setDraftBusy(true);
    setDraftError(null);
    setNeedsKeyGuide(false);
    try {
      const result = await draftScheduleTask(text, {
        getConfigSummary: () => aiConfigStore.getConfigSummary(),
        getApiKey: () => aiConfigStore.getApiKey(),
        boundPileMac,
      });
      if (result.ok) {
        applyDraft(result.draft);
        toast(result.source === 'ai' ? 'AI 已生成草稿' : '已解析为一句话草稿');
      } else {
        setDraftError(result.message);
        if (result.errorCode === 'not_configured') setNeedsKeyGuide(true);
      }
    } catch (error) {
      setDraftError(error instanceof Error ? error.message : '一句话生成失败，请重试');
    } finally {
      setDraftBusy(false);
    }
  };

  const copyExternalTemplate = async (): Promise<void> => {
    try {
      let token = externalToken;
      if (!token) {
        const config = await getExternalTriggerConfig();
        token = config.token || '';
        if (token) setExternalToken(token);
      }
      if (!token) {
        toast('请先在「安全与外部连招」生成安全调用口令');
        return;
      }
      const template = buildExternalTriggerTemplate(taskId, token);
      Clipboard.setString(template);
      toast('已复制外部触发 URI');
    } catch {
      toast('复制失败，请稍后重试');
    }
  };

  const openModelConfig = (): void => {
    onClose();
    onOpenConfig();
  };

  const runDryRun = async (): Promise<void> => {
    if (dryRunBusy) return;
    if (isAgentDegraded) {
      setNeedsKeyGuide(true);
      setErrorText('未配置模型密钥，当前只读降级视图不支持试跑');
      return;
    }
    if (isNewAgentMissingModel) {
      setNeedsKeyGuide(true);
      setErrorText('需先配置 AI 模型后才能创建 AI 助手任务');
      return;
    }
    if (triggerKind === 'once') {
      setErrorText('旧版一次性任务（已停用），请先改选有效触发周期后再试跑');
      return;
    }
    if (triggerKind === 'cron' && cronError) {
      setErrorText(cronError);
      return;
    }
    if (mode === 'rule' && actions.length === 0) {
      setErrorText('请至少添加一个执行动作后再试跑');
      return;
    }
    if (hasUnboundPile) {
      setErrorText('尚未绑定常用私桩，请前往「车控 → 连接充电桩」保存常用私桩后再试跑');
      return;
    }
    if (mode === 'agent' && !prompt.trim()) {
      setErrorText('请填写 AI 任务提示词后再试跑');
      return;
    }
    if (mode === 'agent' && !hasModelKey) {
      setNeedsKeyGuide(true);
      setErrorText('AI 助手模式需要先配置模型密钥');
      return;
    }
    setDryRunBusy(true);
    setErrorText(null);
    try {
      const task = buildTask();
      const runtime = getScheduleRuntime();
      const result =
        task.mode === 'rule'
          ? await runtime.ruleEngine.dryRunRule(task, { now: Date.now() })
          : await runtime.agentEngine.dryRunAgentTask(task, { now: Date.now() });
      const policy = await getSchedulePolicy().catch(() => 'deny' as const);
      const plansSource =
        result && 'actions' in result
          ? (result as { actions: Array<{ label: string; riskLevel: string; status: string; reason?: string; waitSeconds?: number }> }).actions
          : ((result as { availableActions?: Array<{ label: string; riskLevel: string; status: string; reason?: string; waitSeconds?: number }> }).availableActions ?? []);
      const plans = plansSource.map((item) => ({
        label: item.label,
        risk: item.riskLevel,
        status: item.status,
        ...(item.reason ? { reason: item.reason } : {}),
        ...(item.waitSeconds !== undefined ? { waitSeconds: item.waitSeconds } : {}),
      }));
      const guardReport = result?.guards;
      setDryRun({
        badge: '模拟演练 · 未下发车辆',
        snapshotText: summarizeGuardSnapshot(guardReport?.snapshot),
        vehicleText: summarizeVehicleStatus(carLink.status),
        guardLines: describeGuardReport(guardReport ? guards : undefined, guardReport),
        reasoning:
          task.mode === 'agent'
            ? `${result.summary}（当前策略：${policy}，单次最多 3 步工具调用）`
            : result.summary || '固定规则按序执行，无 AI 推理',
        plans,
        summary: result.summary,
        wouldRun: result.wouldRun === true,
      });
    } catch (error) {
      setErrorText(error instanceof Error ? error.message : '模拟试跑失败，请重试');
    } finally {
      setDryRunBusy(false);
    }
  };

  const saveTask = async (): Promise<void> => {
    if (saving) return;
    setErrorText(null);
    if (!uid && !initialTask?.uid) {
      setErrorText('当前未登录，无法保存定时任务');
      return;
    }
    if (isAgentDegraded) {
      setNeedsKeyGuide(true);
      setErrorText('未配置模型密钥，当前只读降级视图禁止保存修改；请先配置模型或删除任务');
      return;
    }
    if (isNewAgentMissingModel) {
      setNeedsKeyGuide(true);
      setErrorText('需先配置 AI 模型后才能创建 AI 助手任务');
      return;
    }
    if (triggerKind === 'once') {
      setErrorText('旧版一次性任务（已停用）不能保存，请先改选新的触发周期');
      return;
    }
    if (triggerKind === 'cron' && cronError) {
      setErrorText(cronError);
      return;
    }
    if (!title.trim()) {
      setErrorText('请填写任务名称');
      return;
    }
    if (mode === 'rule') {
      if (actions.length === 0) {
        setErrorText('请至少添加一个执行动作');
        return;
      }
      if (hasUnboundPile) {
        setErrorText('尚未绑定常用私桩，请前往「车控 → 连接充电桩」保存常用私桩后再保存任务');
        return;
      }
      if (totalWait > SCHEDULE_MAX_TOTAL_WAIT_SECONDS) {
        setErrorText(`累计步间等待不能超过 ${SCHEDULE_MAX_TOTAL_WAIT_SECONDS} 秒`);
        return;
      }
    } else {
      if (!prompt.trim()) {
        setErrorText('请填写 AI 任务提示词');
        return;
      }
      if (!hasModelKey) {
        setNeedsKeyGuide(true);
        setErrorText('AI 助手模式需要先配置模型密钥；可切换到固定规则完成编排');
        return;
      }
    }
    setSaving(true);
    try {
      const task = buildTask();
      await saveScheduleTask(task);
      toast('任务已保存');
      await onSaved();
      onClose();
    } catch (error) {
      if (error instanceof ScheduleStoreError) {
        setErrorText(error.message);
      } else {
        setErrorText(error instanceof Error ? error.message : '保存失败，请重试');
      }
    } finally {
      setSaving(false);
    }
  };

  const disableDegradedTask = async (): Promise<void> => {
    if (!initialTask || initialTask.enabled !== true || disabling) return;
    setDisabling(true);
    setErrorText(null);
    try {
      // 仅关闭启用开关；严格保留 agent 模式与其余全部字段原封不动。
      const nextTask: ScheduleTask = {
        ...initialTask,
        enabled: false,
      };
      await saveScheduleTask(nextTask);
      await syncScheduleAlarms();
      toast('任务已停用');
      await onSaved();
      onClose();
    } catch (error) {
      setErrorText(error instanceof Error ? error.message : '停用定时任务失败，请重试');
    } finally {
      setDisabling(false);
    }
  };

  const deleteTask = async (): Promise<void> => {
    if (deleting) return;
    if (!initialTask) return;
    setDeleting(true);
    setErrorText(null);
    try {
      await deleteScheduleTask(initialTask.id);
      await syncScheduleAlarms();
      setConfirmDelete(false);
      toast('定时任务已删除');
      await onSaved();
      onClose();
    } catch (error) {
      setErrorText(error instanceof Error ? error.message : '删除定时任务失败，请重试');
    } finally {
      setDeleting(false);
    }
  };

  const updateActionWait = (index: number): void => {
    const nextWait = nextWaitSeconds(actions, index);
    const result = setActionWait(actions, index, nextWait);
    if (!result.ok) {
      setErrorText(result.reason ?? '步间等待不合法');
      return;
    }
    setErrorText(null);
    setActions(result.actions);
  };

  const moveAction = (index: number): void => {
    setActions((prev) => {
      if (prev.length <= 1) return prev;
      const next = [...prev];
      const target = index >= prev.length - 1 ? 0 : index + 1;
      const [item] = next.splice(index, 1);
      if (item) next.splice(target, 0, item);
      return next;
    });
  };

  const removeAction = (index: number): void => {
    setActions((prev) => prev.filter((_, i) => i !== index));
  };

  const addAction = (option: ScheduleActionOption): void => {
    const next: ScheduleAction = {
      commandId: option.commandId,
      ...(option.defaultArgs ? { args: { ...option.defaultArgs } } : {}),
    };
    setActions((prev) => [...prev, next]);
    setShowActionPicker(false);
    setErrorText(null);
  };

  const toggleWeekday = (day: number): void => {
    setWeekdays((prev) => (prev.includes(day) ? prev.filter((item) => item !== day) : [...prev, day].sort((a, b) => a - b)));
  };

  const adjustTime = (deltaMinutes: number): void => {
    setTime(formatMinutesAsTime(parseTimeMinutes(time) + deltaMinutes));
  };

  const tabBase = { minHeight: 48, minWidth: 48 } as const;
  const saveBlocked =
    isAgentDegraded ||
    isNewAgentMissingModel ||
    triggerKind === 'once' ||
    (triggerKind === 'cron' && Boolean(cronError));
  const manualSummary =
    mode === 'rule'
      ? `${triggerSummary(buildTrigger())} · 条件 ${guardTags.length} 项 · 动作 ${actions.length} 个`
      : `${triggerSummary(buildTrigger())} · 条件 ${guardTags.length} 项 · 提示词 ${prompt.trim().length} 字`;
  const footerError =
    errorText ??
    (isNewAgentMissingModel ? '需先配置 AI 模型后才能创建 AI 助手任务' : null) ??
    (triggerKind === 'cron' && cronError ? cronError : null);

  return (
    <>
      <SheetShell
      visible={visible}
      onClose={onClose}
      title={initialTask ? '编辑定时任务' : '新建定时任务'}
      height="92%"
      largeCloseTarget
      avoidKeyboard
      surfaceColor={theme.canvas}
      footer={
        <View className="px-4 py-3 gap-2">
          <View
            className="w-full rounded-md px-3 py-2"
            style={{ backgroundColor: footerError ? theme.errorBg : theme.cardAlt }}>
            <Text
              className="text-[12px] font-label text-center"
              style={{ color: footerError ? theme.errorText : theme.textMuted }}
              numberOfLines={2}
              ellipsizeMode="tail">
              {footerError ??
                (triggerKind === 'cron'
                  ? 'Cron 合法 · 最近 3 次预计运行已实时预览'
                  : `累计步间等待 ${totalWait}s / ${SCHEDULE_MAX_TOTAL_WAIT_SECONDS}s`)}
            </Text>
          </View>
          <View className="flex-row items-center gap-2.5">
            <Pressable
              testID="schedule-dry-run"
              onPress={() => void runDryRun()}
              disabled={saveBlocked}
              accessibilityRole="button"
              accessibilityLabel="模拟试跑"
              className="flex-1 min-h-[48px] items-center justify-center rounded-lg"
              style={{
                borderWidth: 1,
                borderColor: theme.hairline,
                backgroundColor: theme.cardAlt,
                opacity: saveBlocked ? 0.5 : 1,
              }}>
              <Text
                className="text-[13px] font-label font-semibold"
                style={{ color: theme.text, paddingVertical: 14, paddingHorizontal: 12 }}>
                {dryRunBusy ? '演练中…' : '模拟试跑'}
              </Text>
            </Pressable>
            <Pressable
              testID="schedule-save"
              onPress={() => void saveTask()}
              disabled={saveBlocked || saving}
              accessibilityRole="button"
              accessibilityLabel="保存任务"
              className="flex-1 min-h-[48px] items-center justify-center rounded-lg"
              style={{
                backgroundColor: theme.primaryAction,
                borderBottomWidth: 3,
                borderBottomColor: theme.hairline,
                opacity: saving || saveBlocked ? 0.5 : 1,
              }}>
              <Text
                className="text-[13px] font-label font-bold"
                style={{ color: theme.onPrimaryAction, paddingVertical: 14, paddingHorizontal: 12 }}>
                {saving ? '保存中…' : '保存任务'}
              </Text>
            </Pressable>
          </View>
        </View>
      }>
      <ScrollView
        className="flex-1"
        contentContainerClassName="px-4 py-4 gap-4"
        showsVerticalScrollIndicator={false}
        keyboardShouldPersistTaps="handled">
        {/* 模式切换：仅已配模型或旧 agent 降级态可见 */}
        {hasModelKey || isAgentDegraded ? (
          <View
            className="flex-row rounded-lg p-1"
            style={{ backgroundColor: theme.cardAlt, borderWidth: 1, borderColor: theme.hairline }}>
            {(['rule', 'agent'] as const).map((item) => {
              const selected = mode === item;
              return (
                <Pressable
                  key={item}
                  onPress={() => {
                    if (isAgentDegraded) return;
                    setMode(item);
                    setErrorText(null);
                    if (item === 'agent') {
                      setManualExpand((prev) => setManualConfigExpanded(prev, true));
                      if (!hasModelKey) setNeedsKeyGuide(true);
                    }
                  }}
                  disabled={isAgentDegraded}
                  accessibilityRole="button"
                  accessibilityLabel={item === 'rule' ? '固定规则' : 'AI 助手'}
                  accessibilityState={{ selected, disabled: isAgentDegraded }}
                  className="flex-1 min-h-[48px] items-center justify-center rounded-md"
                  style={{
                    backgroundColor: selected ? theme.selectedBg : 'transparent',
                    opacity: isAgentDegraded && !selected ? 0.45 : 1,
                  }}>
                  <Text
                    className="text-[13px] font-label font-semibold"
                    style={{ color: selected ? theme.selectedText : theme.textMuted, paddingVertical: 14 }}>
                    {item === 'rule' ? '固定规则' : 'AI 助手'}
                  </Text>
                </Pressable>
              );
            })}
          </View>
        ) : null}

        {/* 未配置 AI 模型（新建/规则编辑）：精简引导条，点击关闭编辑器并复用 onOpenConfig */}
        {!hasModelKey && !isAgentDegraded && !isNewAgentMissingModel ? (
          <Pressable
            testID="schedule-ai-guide"
            onPress={openModelConfig}
            accessibilityRole="button"
            accessibilityLabel="去配置 AI 模型"
            className="min-h-[48px] flex-row items-center justify-between gap-2 rounded-lg px-3 py-2.5"
            style={{
              backgroundColor: theme.card,
              borderWidth: 1,
              borderColor: theme.accent,
            }}>
            <Text className="flex-1 text-[12px] font-body" style={{ color: theme.text }}>
              配置 AI 模型后可解锁一句话生成与 AI 助手定时任务
            </Text>
            <Text className="text-[11px] font-label font-bold" style={{ color: theme.accentInk }}>
              去配置模型
            </Text>
          </Pressable>
        ) : null}

        {/* 一句话草稿：仅已配置模型且固定规则模式展示；无 Key 时完全隐藏 */}
        {mode === 'rule' && hasModelKey && !isAgentDegraded ? (
          <View
            className="rounded-lg p-3 gap-2.5"
            style={{ backgroundColor: theme.card, borderWidth: 1, borderColor: theme.hairline }}>
            <Text className="text-[11px] font-label" style={{ color: theme.textMuted }}>
              AI 解析就绪 · 单次最多 3 步 · 限时防烧额度 · 沿用隐私开关
            </Text>
            <TextInput
              testID="schedule-one-sentence"
              value={draftInput}
              onChangeText={setDraftInput}
              placeholder="一句话描述，如：每天 7:30 预热车辆并锁车"
              placeholderTextColor={theme.textMuted}
              multiline
              className="text-[13px] font-body rounded-md px-3 py-2.5"
              style={{
                minHeight: 48,
                color: theme.text,
                backgroundColor: theme.inputBg,
                borderWidth: 1,
                borderColor: theme.hairline,
                textAlignVertical: 'top',
              }}
              numberOfLines={2}
            />
            <View className="flex-row items-center gap-2">
              <Pressable
                testID="schedule-one-sentence-generate"
                onPress={() => void runDraft()}
                accessibilityRole="button"
                accessibilityLabel="一句话生成"
                className="min-h-[48px] items-center justify-center rounded-md px-3"
                style={{ backgroundColor: theme.accent }}>
                <Text
                  className="text-[12px] font-label font-bold"
                  style={{ color: theme.onAccent, paddingVertical: 14 }}>
                  {draftBusy ? '生成中…' : '一句话生成'}
                </Text>
              </Pressable>
              {draftError ? (
                <Text
                  className="flex-1 text-[11px] font-label"
                  style={{ color: theme.errorText }}
                  numberOfLines={2}
                  ellipsizeMode="tail">
                  {draftError}
                </Text>
              ) : (
                <Text className="flex-1 text-[11px] font-label" style={{ color: theme.textMuted }}>
                  AI 按白名单生成可编辑草稿，保存前仍可手动调整
                </Text>
              )}
            </View>
            {needsKeyGuide ? (
              <View
                className="rounded-md p-3 gap-2"
                style={{ backgroundColor: theme.amberBg, borderWidth: 1, borderColor: theme.amberBorder }}>
                <Text className="text-[12px] font-body" style={{ color: theme.amberText }}>
                  这句话需要模型解析；请先完成模型配置，或换用更明确的简单指令。
                </Text>
                <Pressable
                  testID="schedule-draft-key-guide"
                  onPress={openModelConfig}
                  accessibilityRole="button"
                  accessibilityLabel="去配置模型密钥"
                  className="min-h-[48px] items-center justify-center rounded-md"
                  style={{ backgroundColor: theme.amberPrimaryBg }}>
                  <Text
                    className="text-[12px] font-label font-bold"
                    style={{ color: theme.amberPrimaryText, paddingVertical: 14 }}>
                    去配置模型密钥
                  </Text>
                </Pressable>
              </View>
            ) : null}
          </View>
        ) : null}

        {/* 存量旧 agent 任务清空 Key：只读降级视图，禁止无 Key 保存/静默覆写为 rule */}
        {isAgentDegraded ? (
          <View
            testID="schedule-agent-degraded"
            className="rounded-lg p-3 gap-3"
            style={{ backgroundColor: theme.card, borderWidth: 1, borderColor: theme.amberBorder }}>
            <View className="flex-row items-center gap-2 flex-wrap">
              <View
                className="rounded px-2 py-0.5"
                style={{ backgroundColor: theme.aiBadgeBg }}>
                <Text className="text-[10px] font-label font-semibold" style={{ color: theme.aiBadgeText }}>
                  AI 助手
                </Text>
              </View>
              <View
                testID="schedule-agent-degraded-badge"
                className="rounded px-2 py-0.5"
                style={{
                  backgroundColor: theme.amberBg,
                  borderWidth: 1,
                  borderColor: theme.amberBorder,
                }}>
                <Text className="text-[10px] font-label font-semibold" style={{ color: theme.amberText }}>
                  未配置模型
                </Text>
              </View>
            </View>
            <Text className="text-[12px] font-body" style={{ color: theme.amberText }}>
              当前未配置模型密钥，任务以只读降级视图展示：可查看原任务描述、停用任务、删除任务或前往配置模型；配置模型前禁止保存修改，也不会静默覆盖为固定规则。
            </Text>
            <View className="gap-1">
              <Text className="text-[10px] font-label" style={{ color: theme.textMuted }}>
                任务名称
              </Text>
              <Text className="text-[14px] font-body font-semibold" style={{ color: theme.text }}>
                {title || '未命名定时任务'}
              </Text>
            </View>
            <View className="gap-1">
              <Text className="text-[10px] font-label" style={{ color: theme.textMuted }}>
                触发计划
              </Text>
              <Text className="text-[12px] font-label tabular-nums" style={{ color: theme.text }}>
                {triggerSummary(buildTrigger())}
              </Text>
            </View>
            <View className="gap-1">
              <Text className="text-[10px] font-label" style={{ color: theme.textMuted }}>
                原任务描述（只读）
              </Text>
              <TextInput
                testID="schedule-agent-prompt-readonly"
                value={prompt}
                editable={false}
                multiline
                className="text-[13px] font-body rounded-md px-3 py-2.5"
                style={{
                  minHeight: 96,
                  color: theme.text,
                  backgroundColor: theme.inputBg,
                  borderWidth: 1,
                  borderColor: theme.hairline,
                  textAlignVertical: 'top',
                }}
              />
            </View>
            {guardTags.length > 0 ? (
              <View className="gap-1">
                <Text className="text-[10px] font-label" style={{ color: theme.textMuted }}>
                  前置条件
                </Text>
                <Text className="text-[12px] font-label" style={{ color: theme.text }}>
                  {guardTags.map((tag) => tag.label).join(' · ')}
                </Text>
              </View>
            ) : null}
            {initialTask?.enabled === true ? (
              <Pressable
                testID="schedule-agent-degraded-disable"
                onPress={() => void disableDegradedTask()}
                disabled={disabling}
                accessibilityRole="button"
                accessibilityLabel="停用任务"
                className="min-h-[48px] items-center justify-center rounded-md px-3"
                style={{
                  backgroundColor: theme.cardAlt,
                  borderWidth: 1,
                  borderColor: theme.hairline,
                  opacity: disabling ? 0.5 : 1,
                }}>
                <Text
                  className="text-[12px] font-label font-semibold"
                  style={{ color: theme.text, paddingVertical: 14 }}>
                  {disabling ? '停用中…' : '停用任务'}
                </Text>
              </Pressable>
            ) : null}
            <Pressable
              testID="schedule-agent-config-cta"
              onPress={openModelConfig}
              accessibilityRole="button"
              accessibilityLabel="去配置模型密钥"
              className="min-h-[48px] items-center justify-center rounded-md"
              style={{ backgroundColor: theme.amberPrimaryBg }}>
              <Text
                className="text-[12px] font-label font-bold"
                style={{ color: theme.amberPrimaryText, paddingVertical: 14 }}>
                去配置模型密钥
              </Text>
            </Pressable>
          </View>
        ) : isNewAgentMissingModel ? (
          <View
            testID="schedule-agent-missing-model-guide"
            className="rounded-lg p-3 gap-3"
            style={{ backgroundColor: theme.card, borderWidth: 1, borderColor: theme.amberBorder }}>
            <View className="flex-row items-center gap-2 flex-wrap">
              <View className="rounded px-2 py-0.5" style={{ backgroundColor: theme.aiBadgeBg }}>
                <Text className="text-[10px] font-label font-semibold" style={{ color: theme.aiBadgeText }}>
                  AI 助手
                </Text>
              </View>
              <View className="rounded px-2 py-0.5" style={{ backgroundColor: theme.amberBg, borderWidth: 1, borderColor: theme.amberBorder }}>
                <Text className="text-[10px] font-label font-semibold" style={{ color: theme.amberText }}>
                  未配置模型
                </Text>
              </View>
            </View>
            <Text className="text-[12px] font-body" style={{ color: theme.amberText }}>
              该模板为 AI 助手任务，需先配置 AI 模型后才能创建；请先完成模型配置，或关闭后选择固定规则模板。
            </Text>
            <Pressable
              testID="schedule-agent-missing-model-config"
              onPress={openModelConfig}
              accessibilityRole="button"
              accessibilityLabel="去配置 AI 模型"
              className="min-h-[48px] items-center justify-center rounded-md px-3"
              style={{ backgroundColor: theme.amberPrimaryBg }}>
              <Text
                className="text-[12px] font-label font-bold"
                style={{ color: theme.amberPrimaryText, paddingVertical: 14 }}>
                去配置模型
              </Text>
            </Pressable>
          </View>
        ) : (
          <>
            {/* 手动配置折叠栏：实时精简摘要 + ≥48dp 触控热区 */}
            <Pressable
              testID="schedule-manual-toggle"
              onPress={() => setManualExpand((prev) => toggleManualConfigExpanded(prev))}
              accessibilityRole="button"
              accessibilityLabel="展开或收起手动配置"
              accessibilityState={{ expanded: manualExpand.expanded }}
              className="min-h-[48px] flex-row items-center justify-between gap-2 rounded-lg px-3 py-2.5"
              style={{
                backgroundColor: theme.card,
                borderWidth: 1,
                borderColor: theme.hairline,
              }}>
              <View className="flex-1 min-w-0">
                <Text className="text-[11px] font-label" style={{ color: theme.accentInk }}>
                  手动配置
                </Text>
                <Text
                  testID="schedule-manual-summary"
                  className="text-[11px] font-label tabular-nums"
                  style={{ color: theme.textMuted }}
                  numberOfLines={2}
                  ellipsizeMode="tail">
                  {manualSummary}
                </Text>
              </View>
              <Text className="text-[18px] font-icon" style={{ color: theme.text }}>
                {manualExpand.expanded ? Icon.expand_less : Icon.expand_more}
              </Text>
            </Pressable>

            {manualExpand.expanded ? (
              <>

        {/* 01 触发方式 */}
        <View className="gap-2.5">
          <View className="flex-row items-center justify-between">
            <Text className="text-[11px] font-label" style={{ color: theme.accentInk }}>
              01 // 触发方式
            </Text>
            <Text className="text-[10px] font-label" style={{ color: theme.textMuted }}>
              SCHEDULE
            </Text>
          </View>
          <TextInput
            testID="schedule-title"
            value={title}
            onChangeText={setTitle}
            placeholder="任务名称（如：冬日早晨预热）"
            placeholderTextColor={theme.textMuted}
            className="text-[14px] font-body rounded-md px-3"
            style={{
              minHeight: 48,
              color: theme.text,
              backgroundColor: theme.inputBg,
              borderWidth: 1,
              borderColor: theme.hairline,
            }}
          />
          {triggerKind === 'once' ? (
            <View
              testID="schedule-legacy-once-notice"
              className="rounded-md px-3 py-2.5"
              style={{ backgroundColor: theme.amberBg, borderWidth: 1, borderColor: theme.amberBorder }}>
              <Text className="text-[12px] font-body" style={{ color: theme.amberText }}>
                旧版一次性任务（已停用），请改选新的触发周期后保存迁移，或直接删除任务。
              </Text>
            </View>
          ) : null}
          <View className="flex-row flex-wrap gap-1">
            {TRIGGER_KIND_OPTIONS.map((option) => {
              const selected = triggerKind === option.kind;
              return (
                <Pressable
                  key={option.kind}
                  testID={`schedule-trigger-kind-${option.kind}`}
                  onPress={() => {
                    setTriggerKind(option.kind);
                    if (option.kind === 'cron' && !cronExpr.trim()) setCronExpr('0 7 * * *');
                    setErrorText(null);
                  }}
                  accessibilityRole="button"
                  accessibilityLabel={option.label}
                  accessibilityState={{ selected }}
                  className="min-w-[88px] flex-1 min-h-[48px] items-center justify-center rounded-md"
                  style={{
                    backgroundColor: selected ? theme.selectedBg : theme.cardAlt,
                    borderWidth: 1,
                    borderColor: selected ? theme.accent : theme.hairline,
                  }}>
                  <Text
                    className="text-[11px] font-label"
                    style={{ color: selected ? theme.selectedText : theme.text, paddingVertical: 14, paddingHorizontal: 4 }}>
                    {option.label}
                  </Text>
                </Pressable>
              );
            })}
          </View>
          {triggerKind === 'custom' ? (
            <View className="flex-row flex-wrap gap-1.5">
              {['周日', '周一', '周二', '周三', '周四', '周五', '周六'].map((label, day) => {
                const selected = weekdays.includes(day);
                return (
                  <Pressable
                    key={label}
                    onPress={() => toggleWeekday(day)}
                    accessibilityRole="button"
                    accessibilityLabel={label}
                    className="min-w-[48px] min-h-[48px] items-center justify-center rounded-md"
                    style={{
                      backgroundColor: selected ? theme.selectedBg : theme.cardAlt,
                      borderWidth: 1,
                      borderColor: selected ? theme.accent : theme.hairline,
                    }}>
                    <Text
                      className="text-[11px] font-label"
                      style={{ color: selected ? theme.selectedText : theme.text, paddingVertical: 14, paddingHorizontal: 8 }}>
                      {label}
                    </Text>
                  </Pressable>
                );
              })}
            </View>
          ) : null}
          {triggerKind === 'cron' ? (
            <View testID="schedule-cron-panel" className="gap-2">
              <View className="flex-row gap-1">
                {['分', '时', '日', '月', '周'].map((label) => (
                  <View key={label} className="flex-1 items-center">
                    <Text
                      className="text-[11px] font-label tabular-nums"
                      style={{ color: theme.textMuted }}>
                      {label}
                    </Text>
                  </View>
                ))}
              </View>
              <TextInput
                testID="schedule-cron-input"
                value={cronExpr}
                onChangeText={(text) => {
                  setCronExpr(text);
                  setErrorText(null);
                }}
                placeholder="0 7 * * 1-5"
                placeholderTextColor={theme.textMuted}
                autoCapitalize="none"
                autoCorrect={false}
                className="text-[14px] font-body rounded-md px-3"
                style={{
                  minHeight: 48,
                  color: theme.text,
                  backgroundColor: theme.inputBg,
                  borderWidth: 1,
                  borderColor: cronError ? theme.errorText : theme.inputBorder,
                  fontFamily: 'monospace',
                  fontVariant: ['tabular-nums'],
                }}
              />
              <Text className="text-[10px] font-label" style={{ color: theme.textMuted }}>
                字段顺序：分(0-59) 时(0-23) 日(1-31) 月(1-12) 周(0-7，0/7 为周日) · 本地时区
              </Text>
              <View className="flex-row flex-wrap gap-1.5">
                {CRON_PRESETS.map((preset) => {
                  const selected = cronExpr.trim() === preset.expr;
                  return (
                    <Pressable
                      key={preset.id}
                      testID={`schedule-cron-preset-${preset.id}`}
                      onPress={() => {
                        setCronExpr(preset.expr);
                        setErrorText(null);
                      }}
                      accessibilityRole="button"
                      accessibilityLabel={`快捷示例 ${preset.label}`}
                      className="min-h-[48px] items-center justify-center rounded-full px-3"
                      style={{
                        backgroundColor: selected ? theme.selectedBg : theme.cardAlt,
                        borderWidth: 1,
                        borderColor: selected ? theme.accent : theme.hairline,
                      }}>
                      <Text
                        className="text-[11px] font-label tabular-nums"
                        style={{
                          color: selected ? theme.selectedText : theme.text,
                          paddingVertical: 12,
                        }}>
                        {preset.label}
                      </Text>
                    </Pressable>
                  );
                })}
              </View>
              {cronError ? (
                <View
                  testID="schedule-cron-error"
                  className="rounded-md px-3 py-2.5"
                  style={{ backgroundColor: theme.errorBg, borderWidth: 1, borderColor: theme.errorText }}>
                  <Text className="text-[12px] font-body" style={{ color: theme.errorText }}>
                    {cronError}
                  </Text>
                </View>
              ) : (
                <>
                  <Text
                    testID="schedule-cron-description"
                    className="text-[12px] font-body"
                    style={{ color: theme.text }}>
                    {`解析：${cronDescription}`}
                  </Text>
                  <View
                    testID="schedule-cron-preview"
                    className="rounded-md p-2.5 gap-1"
                    style={{ backgroundColor: theme.card, borderWidth: 1, borderColor: theme.hairline }}>
                    <Text className="text-[11px] font-label" style={{ color: theme.accentInk }}>
                      最近 3 次预计运行（本地时区）
                    </Text>
                    {cronOccurrences.map((ms, index) => (
                      <Text
                        key={`${ms}-${index}`}
                        className="text-[12px] font-label tabular-nums"
                        style={{ color: theme.text }}>
                        {`${index + 1}. ${formatCronOccurrence(ms)}`}
                      </Text>
                    ))}
                  </View>
                </>
              )}
            </View>
          ) : (
            <>
              <View
                className="flex-row items-center justify-between rounded-md px-2"
                style={{ minHeight: 56, backgroundColor: theme.card, borderWidth: 1, borderColor: theme.hairline }}>
                <Pressable
                  onPress={() => adjustTime(-15)}
                  accessibilityRole="button"
                  accessibilityLabel="提前 15 分钟"
                  className="min-w-[48px] min-h-[48px] items-center justify-center rounded-md"
                  style={{ backgroundColor: theme.cardAlt }}>
                  <Text
                    className="text-[10px] font-label"
                    style={{ color: theme.text, paddingVertical: 14, paddingHorizontal: 4 }}>
                    -15m
                  </Text>
                </Pressable>
                <Pressable
                  onPress={() => adjustTime(-1)}
                  accessibilityRole="button"
                  accessibilityLabel="提前 1 分钟"
                  className="min-w-[48px] min-h-[48px] items-center justify-center rounded-md"
                  style={{ backgroundColor: theme.cardAlt }}>
                  <Text
                    className="text-[10px] font-label"
                    style={{ color: theme.text, paddingVertical: 14, paddingHorizontal: 4 }}>
                    -1m
                  </Text>
                </Pressable>
                <Text
                  testID="schedule-time"
                  className="text-[24px] font-headline font-bold tabular-nums"
                  style={{ color: theme.text }}>
                  {formatTimeHHmm(time)}
                </Text>
                <Pressable
                  onPress={() => adjustTime(1)}
                  accessibilityRole="button"
                  accessibilityLabel="延后 1 分钟"
                  className="min-w-[48px] min-h-[48px] items-center justify-center rounded-md"
                  style={{ backgroundColor: theme.cardAlt }}>
                  <Text
                    className="text-[10px] font-label"
                    style={{ color: theme.text, paddingVertical: 14, paddingHorizontal: 4 }}>
                    +1m
                  </Text>
                </Pressable>
                <Pressable
                  onPress={() => adjustTime(15)}
                  accessibilityRole="button"
                  accessibilityLabel="延后 15 分钟"
                  className="min-w-[48px] min-h-[48px] items-center justify-center rounded-md"
                  style={{ backgroundColor: theme.cardAlt }}>
                  <Text
                    className="text-[10px] font-label"
                    style={{ color: theme.text, paddingVertical: 14, paddingHorizontal: 4 }}>
                    +15m
                  </Text>
                </Pressable>
              </View>
              <View className="flex-row gap-2">
                {(['exact', 'eco'] as const).map((item) => {
                  const selected = precision === item;
                  return (
                    <Pressable
                      key={item}
                      onPress={() => setPrecision(item)}
                      accessibilityRole="button"
                      accessibilityLabel={item === 'exact' ? '准点模式' : '省电窗口'}
                      className="flex-1 min-h-[48px] items-center justify-center rounded-md"
                      style={{
                        backgroundColor: selected ? theme.selectedBg : theme.cardAlt,
                        borderWidth: 1,
                        borderColor: selected ? theme.accent : theme.hairline,
                        borderBottomWidth: selected ? 3 : 1,
                      }}>
                      <Text
                        className="text-[12px] font-label"
                        style={{ color: selected ? theme.selectedText : theme.text, paddingVertical: 14 }}>
                        {item === 'exact' ? '准点模式' : '省电窗口'}
                      </Text>
                    </Pressable>
                  );
                })}
              </View>
            </>
          )}
          <View
            className="flex-row items-center justify-between rounded-md px-3 py-2 gap-2"
            style={{ backgroundColor: theme.card, borderWidth: 1, borderColor: theme.hairline }}>
            <View className="flex-1">
              <Text className="text-[12px] font-body" style={{ color: theme.text }}>
                支持外部连招触发
              </Text>
              <Text
                className="text-[11px] font-label"
                style={{ color: theme.textMuted }}
                numberOfLines={2}
                ellipsizeMode="tail">
                {`xpeng://schedule/trigger?taskId=${taskId} · 口令在「安全与外部连招」管理`}
              </Text>
            </View>
            <Pressable
              onPress={() => void copyExternalTemplate()}
              accessibilityRole="button"
              accessibilityLabel="复制外部触发 URI"
              className="min-w-[48px] min-h-[48px] items-center justify-center rounded-md"
              style={{ backgroundColor: theme.cardAlt }}>
              <Text
                className="text-[14px] font-icon"
                style={{ color: theme.text, paddingVertical: 14, paddingHorizontal: 12 }}>
                {Icon.checklist}
              </Text>
            </Pressable>
            <Pressable
              onPress={() => setExternalTriggerEnabled((prev) => !prev)}
              accessibilityRole="switch"
              accessibilityLabel="支持外部连招触发"
              accessibilityState={{ checked: externalTriggerEnabled }}
              className="min-w-[48px] min-h-[48px] items-center justify-center">
              <View
                className="w-12 h-7 rounded-full p-0.5 flex-row items-center"
                style={{
                  backgroundColor: externalTriggerEnabled ? theme.switchOnBg : theme.switchOffBg,
                  borderWidth: 1,
                  borderColor: theme.hairline,
                  justifyContent: externalTriggerEnabled ? 'flex-end' : 'flex-start',
                }}>
                <View
                  className="w-5 h-5 rounded-full"
                  style={{
                    backgroundColor: externalTriggerEnabled ? theme.switchOnThumb : theme.switchOffThumb,
                  }}
                />
              </View>
            </Pressable>
          </View>
          <Text className="text-[11px] font-label" style={{ color: theme.textMuted }}>
            {`当前计划：${triggerSummary(buildTrigger())}`}
          </Text>
        </View>

        {/* 02 前置条件 */}
        <View className="gap-2.5">
          <View className="flex-row items-center justify-between">
            <Pressable
              onPress={() => setGuardsExpanded((prev) => !prev)}
              accessibilityRole="button"
              accessibilityLabel="展开或收起前置条件"
              className="flex-row items-center"
              style={{ minHeight: 48, gap: 4 }}>
              <Text className="text-[11px] font-label" style={{ color: theme.accentInk }}>
                {`02 // 前置条件 · ${guardTags.length} 项`}
              </Text>
              <Text className="text-[14px] font-icon" style={{ color: theme.accentInk }}>
                {guardsExpanded ? Icon.expand_less : Icon.expand_more}
              </Text>
            </Pressable>
            <Text className="text-[10px] font-label" style={{ color: theme.textMuted }}>
              GUARD
            </Text>
          </View>
          {guardsExpanded ? (
            <>
              <View className="flex-row flex-wrap gap-2">
                {guardTags.map((tag) => (
                  <View
                    key={tag.key}
                    className="flex-row items-center rounded-md"
                    style={{
                      minHeight: 48,
                      backgroundColor: theme.card,
                      borderWidth: 1,
                      borderColor: theme.hairline,
                    }}>
                    <Text
                      className="text-[12px] font-label pl-3 pr-1"
                      style={{ color: theme.text, maxWidth: 230 }}
                      numberOfLines={2}
                      ellipsizeMode="tail">
                      {tag.label}
                    </Text>
                    <Pressable
                      testID={`schedule-guard-remove-${tag.key}`}
                      onPress={() => setGuards((prev) => removeGuardTag(prev, tag.key))}
                      accessibilityRole="button"
                      accessibilityLabel={`移除条件 ${tag.label}`}
                      hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}
                      className="min-w-[48px] min-h-[48px] items-center justify-center">
                      <Text
                        className="text-[16px] font-icon"
                        style={{ color: theme.textMuted }}>
                        {Icon.close}
                      </Text>
                    </Pressable>
                  </View>
                ))}
              </View>
              <Pressable
                onPress={() => setShowConditionPicker((prev) => !prev)}
                accessibilityRole="button"
                accessibilityLabel="添加前置条件"
                className="min-h-[48px] flex-row items-center justify-center gap-1.5 rounded-md"
                style={{ borderWidth: 1, borderStyle: 'dashed', borderColor: theme.hairline }}>
                <Text className="text-[16px] font-icon" style={{ color: theme.text }}>
                  {Icon.add}
                </Text>
                <Text className="text-[12px] font-label" style={{ color: theme.text }}>
                  添加条件
                </Text>
              </Pressable>
              {showConditionPicker ? (
                <View className="gap-1.5">
                  {CONDITION_PRESETS.map((preset) => (
                    <View
                      key={preset.id}
                      className="min-h-[48px] flex-row items-center justify-between rounded-md px-3"
                      style={{ backgroundColor: theme.cardAlt, borderWidth: 1, borderColor: theme.hairline }}>
                      <View className="flex-1 pr-2">
                        <Text className="text-[12px] font-label" style={{ color: theme.text }}>
                          {preset.label}
                        </Text>
                        <Text className="text-[10px] font-label" style={{ color: theme.textMuted }}>
                          {preset.hint}
                        </Text>
                      </View>
                      <Pressable
                        onPress={() => {
                          setGuards((prev) => applyConditionPreset(prev, preset.id));
                          setShowConditionPicker(false);
                        }}
                        accessibilityRole="button"
                        accessibilityLabel={`添加 ${preset.label}`}
                        className="min-w-[48px] min-h-[48px] justify-center px-2">
                        <Text className="text-[12px] font-label" style={{ color: theme.accentInk }}>
                          添加
                        </Text>
                      </Pressable>
                    </View>
                  ))}
                </View>
              ) : null}
            </>
          ) : null}
        </View>

        {/* 03 执行动作 / AI 提示词 */}
        <View className="gap-2.5">
          <View className="flex-row items-center justify-between">
            <Text className="text-[11px] font-label" style={{ color: theme.accentInk }}>
              {mode === 'rule' ? '03 // 执行动作 · 按顺序执行' : '03 // AI 任务提示词'}
            </Text>
            <Text className="text-[10px] font-label tabular-nums" style={{ color: theme.textMuted }}>
              {mode === 'rule' ? `${actions.length} STEPS` : 'MAX 3 STEPS'}
            </Text>
          </View>

          {mode === 'rule' ? (
            <>
              {hasUnboundPile ? (
                <View
                  testID="schedule-pile-binding-guide"
                  className="rounded-md px-3 py-2.5 gap-1"
                  style={{ backgroundColor: theme.amberBg, borderWidth: 1, borderColor: theme.amberBorder }}>
                  <Text className="text-[11px] font-body" style={{ color: theme.amberText }}>
                    尚未绑定常用私桩，请前往「车控 → 连接充电桩」保存常用私桩；未绑定前无法保存或试跑含私桩动作的任务。
                  </Text>
                  <Pressable
                    onPress={() => {
                      onClose();
                      onGoControl();
                    }}
                    accessibilityRole="button"
                    accessibilityLabel="去车控连接充电桩"
                    className="min-h-[48px] justify-center self-start">
                    <Text className="text-[12px] font-label font-bold" style={{ color: theme.amberText }}>
                      去车控 → 连接充电桩
                    </Text>
                  </Pressable>
                </View>
              ) : null}
              {actions.map((action, index) => {
                const hint = actionHintFor(action);
                const pile = isPileAction(action);
                const options = availableWaitOptions(actions, index);
                return (
                  <View
                    key={`${action.commandId}-${index}`}
                    className="rounded-md"
                    style={{
                      backgroundColor: theme.card,
                      borderWidth: 1,
                      borderColor: theme.hairline,
                    }}>
                    <View className="flex-row items-center gap-1 px-1" style={{ minHeight: 56 }}>
                      <Pressable
                        className="min-w-[48px] min-h-[48px] items-center justify-center"
                        testID={`schedule-action-move-${index}`}
                        onPress={() => moveAction(index)}
                        accessibilityRole="button"
                        accessibilityLabel="调整动作顺序">
                        <Text
                          className="text-[16px] font-icon"
                          style={{ color: theme.textMuted, paddingVertical: 14, paddingHorizontal: 14 }}>
                          {Icon.swap_vert}
                        </Text>
                      </Pressable>
                      <Text
                        className="text-[11px] font-label tabular-nums w-5"
                        style={{ color: theme.textMuted }}>
                        {String(index + 1).padStart(2, '0')}
                      </Text>
                      <View className="flex-1 min-w-0">
                        <Text
                          className="text-[13px] font-body"
                          style={{ color: theme.text }}
                          numberOfLines={2}
                          ellipsizeMode="tail">
                          {actionLabelFor(action)}
                        </Text>
                        {hint ? (
                          <Text
                            className="text-[10px] font-label"
                            style={{ color: pile && !boundPileMac ? theme.amberText : theme.textMuted }}
                            numberOfLines={2}
                            ellipsizeMode="tail">
                            {pile && !boundPileMac
                              ? '尚未绑定常用私桩，请前往「车控 → 连接充电桩」保存常用私桩'
                              : hint}
                          </Text>
                        ) : null}
                      </View>
                      <Pressable
                        className="min-w-[48px] min-h-[48px] items-center justify-center rounded-md"
                        style={{
                          backgroundColor: action.waitSeconds ? theme.accent : theme.cardAlt,
                        }}
                        testID={`schedule-action-wait-${index}`}
                        onPress={() => updateActionWait(index)}
                        accessibilityRole="button"
                        accessibilityLabel={`步间等待 ${action.waitSeconds ?? 0} 秒`}>
                        <Text
                          className="text-[11px] font-label tabular-nums"
                          style={{
                            color: action.waitSeconds ? theme.onAccent : theme.textMuted,
                            paddingVertical: 14,
                            paddingHorizontal: 6,
                          }}>
                          {action.waitSeconds ? `${action.waitSeconds}s` : '等待'}
                        </Text>
                      </Pressable>
                      <Pressable
                        className="min-w-[48px] min-h-[48px] items-center justify-center"
                        testID={`schedule-action-remove-${index}`}
                        onPress={() => removeAction(index)}
                        accessibilityRole="button"
                        accessibilityLabel="删除动作">
                        <Text
                          className="text-[16px] font-icon"
                          style={{ color: theme.errorText, paddingVertical: 14, paddingHorizontal: 14 }}>
                          {Icon.close}
                        </Text>
                      </Pressable>
                    </View>
                    {pile && !boundPileMac ? (
                      <View
                        className="mx-3 mb-2 rounded-md px-3 py-2"
                        style={{ backgroundColor: theme.amberBg, borderWidth: 1, borderColor: theme.amberBorder }}>
                        <Text className="text-[11px] font-body" style={{ color: theme.amberText }}>
                          尚未绑定常用私桩，请前往「车控 → 连接充电桩」保存常用私桩；未绑定时该动作会被安全策略拦截。
                        </Text>
                        <Pressable
                          onPress={() => {
                            onClose();
                            onGoControl();
                          }}
                          accessibilityRole="button"
                          accessibilityLabel="去车控连接充电桩"
                          className="min-h-[48px] justify-center self-start">
                          <Text className="text-[12px] font-label font-bold" style={{ color: theme.amberText }}>
                            去车控 → 连接充电桩
                          </Text>
                        </Pressable>
                      </View>
                    ) : pile && boundPileMac ? (
                      <Text
                        className="text-[10px] font-label px-3 pb-2"
                        style={{ color: theme.textMuted }}>
                        {`仅近车蓝牙范围有效 · 已绑定常用私桩 ${maskedMac(boundPileMac)}`}
                      </Text>
                    ) : null}
                    <Text
                      className="text-[10px] font-label px-3 pb-2"
                      style={{ color: theme.textMuted }}>
                      {`可选等待：${options.length > 0 ? options.join('/') + 's' : '已达累计上限'}`}
                    </Text>
                  </View>
                );
              })}
              <Pressable
                onPress={() => setShowActionPicker((prev) => !prev)}
                accessibilityRole="button"
                accessibilityLabel="添加动作"
                className="min-h-[48px] flex-row items-center justify-center gap-1.5 rounded-md"
                style={{ borderWidth: 1, borderStyle: 'dashed', borderColor: theme.hairline }}>
                <Text className="text-[16px] font-icon" style={{ color: theme.text }}>
                  {Icon.add}
                </Text>
                <Text className="text-[12px] font-label" style={{ color: theme.text }}>
                  添加动作
                </Text>
              </Pressable>
              {showActionPicker ? (
                <View className="gap-1.5">
                  {actionOptions.map((option) => (
                    <View
                      key={option.commandId}
                      className="min-h-[48px] flex-row items-center justify-between rounded-md px-3"
                      style={{ backgroundColor: theme.cardAlt, borderWidth: 1, borderColor: theme.hairline }}>
                      <View className="flex-row items-center gap-2 flex-1 min-w-0">
                        <Text
                          className="text-[10px] font-label px-1.5 py-0.5 rounded"
                          style={{ color: theme.textMuted, backgroundColor: theme.card }}>
                          {option.tag}
                        </Text>
                        <Text
                          className="text-[12px] font-body flex-1"
                          style={{ color: theme.text }}
                          numberOfLines={2}
                          ellipsizeMode="tail">
                          {option.label}
                        </Text>
                      </View>
                      <Pressable
                        onPress={() => addAction(option)}
                        accessibilityRole="button"
                        accessibilityLabel={`添加 ${option.label}`}
                        className="min-w-[48px] min-h-[48px] justify-center px-2">
                        <Text className="text-[12px] font-label" style={{ color: theme.accentInk }}>
                          添加
                        </Text>
                      </Pressable>
                    </View>
                  ))}
                </View>
              ) : null}
            </>
          ) : (
            <>
              <TextInput
                testID="schedule-agent-prompt"
                value={prompt}
                onChangeText={setPrompt}
                placeholder="例如：下班前把车内温度调到舒适的 23℃"
                placeholderTextColor={theme.textMuted}
                multiline
                className="text-[13px] font-body rounded-md px-3 py-2.5"
                style={{
                  minHeight: 120,
                  color: theme.text,
                  backgroundColor: theme.inputBg,
                  borderWidth: 1,
                  borderColor: theme.hairline,
                  textAlignVertical: 'top',
                }}
              />
              <Text className="text-[11px] font-label" style={{ color: theme.textMuted }}>
                单次最多 3 步 · 限时防烧额度 · 沿用隐私开关；高敏动作按三档安全策略裁决
              </Text>
            </>
          )}
        </View>

              </>
            ) : null}
          </>
        )}

        {initialTask ? (
          <Pressable
            testID="schedule-delete-task"
            onPress={() => setConfirmDelete(true)}
            accessibilityRole="button"
            accessibilityLabel="删除定时任务"
            className="min-h-[48px] items-center justify-center rounded-lg"
            style={{ borderWidth: 1, borderColor: theme.errorText, backgroundColor: theme.errorBg }}>
            <Text
              className="text-[12px] font-label font-semibold"
              style={{ color: theme.errorText, paddingVertical: 14 }}>
              删除任务
            </Text>
          </Pressable>
        ) : null}

        <Text className="text-[10px] font-label" style={{ color: theme.textMuted }}>
          {`提醒：定时任务不执行直线召唤、远程查看与三代蓝牙；步间等待仅 5/10/15/30s 且累计不超过 30s`}
        </Text>
        <View style={{ height: tabBase.minHeight }} />
      </ScrollView>
      </SheetShell>

      <Modal
        visible={visible && dryRun !== null}
        transparent
        animationType="fade"
        onRequestClose={() => setDryRun(null)}>
        <View className="flex-1 justify-end" style={{ backgroundColor: theme.overlay }}>
          {dryRun ? (
            <View
              testID="schedule-dry-run-preview"
              className="w-full rounded-t-xl overflow-hidden"
              style={{ backgroundColor: theme.canvas, maxHeight: '88%' }}>
              <View
                className="flex-row items-center justify-between px-4 py-3"
                style={{ borderBottomWidth: 1, borderBottomColor: theme.hairline }}>
                <View className="flex-1 min-w-0">
                  <View
                    className="self-start rounded px-2 py-1"
                    style={{ backgroundColor: theme.accent }}>
                    <Text className="text-[11px] font-label font-bold" style={{ color: theme.onAccent }}>
                      {dryRun.badge}
                    </Text>
                  </View>
                </View>
                <Pressable
                  testID="schedule-dry-run-close"
                  onPress={() => setDryRun(null)}
                  accessibilityRole="button"
                  accessibilityLabel="关闭模拟演练"
                  className="min-w-[48px] min-h-[48px] items-center justify-center rounded-md"
                  style={{ backgroundColor: theme.cardAlt, borderWidth: 1, borderColor: theme.hairline }}>
                  <Text className="text-[16px] font-icon" style={{ color: theme.text }}>
                    {Icon.close}
                  </Text>
                </Pressable>
              </View>
              <ScrollView
                style={{
                  flexGrow: 0,
                  flexShrink: 1,
                  maxHeight: Math.max(200, Math.round(winHeight * 0.62)),
                }}
                contentContainerClassName="px-4 py-4 gap-3"
                showsVerticalScrollIndicator
                nestedScrollEnabled>
                <Text className="text-[12px] font-body" style={{ color: theme.text }}>
                  {`当前环境快照：${dryRun.snapshotText}`}
                </Text>
                <Text className="text-[12px] font-body" style={{ color: theme.text }}>
                  {`车况：${dryRun.vehicleText}`}
                </Text>
                <View className="gap-1.5">
                  <Text className="text-[11px] font-label" style={{ color: theme.accentInk }}>
                    B 前置条件判定
                  </Text>
                  {dryRun.guardLines.map((line, index) => (
                    <Text
                      key={`${line.text}-${index}`}
                      className="text-[12px] font-body"
                      style={{ color: line.ok ? theme.successText : theme.errorText }}>
                      {`${line.ok ? '✓' : '—'} ${line.text}`}
                    </Text>
                  ))}
                </View>
                <View className="gap-1">
                  <Text className="text-[11px] font-label" style={{ color: theme.accentInk }}>
                    C AI 决策理由
                  </Text>
                  <Text className="text-[12px] font-body" style={{ color: theme.text }}>
                    {dryRun.reasoning}
                  </Text>
                </View>
                <View className="gap-1.5">
                  <View className="flex-row items-center justify-between">
                    <Text className="text-[11px] font-label" style={{ color: theme.accentInk }}>
                      D 拟执行动作清单
                    </Text>
                    <Text className="text-[10px] font-label" style={{ color: theme.textMuted }}>
                      仅演练，未下发
                    </Text>
                  </View>
                  {dryRun.plans.length === 0 ? (
                    <Text className="text-[12px] font-body" style={{ color: theme.textMuted }}>
                      无可用动作（可能被安全策略或车型能力拦截）
                    </Text>
                  ) : (
                    dryRun.plans.map((plan, index) => (
                      <View
                        key={`${plan.label}-${index}`}
                        className="rounded-md px-2.5 py-2"
                        style={{ backgroundColor: theme.cardAlt }}>
                        <Text
                          className="text-[12px] font-body"
                          style={{ color: plan.status === 'forbidden' ? theme.errorText : theme.text }}>
                          {`${index + 1}. ${plan.label} · ${plan.risk} · ${plan.status}${
                            plan.waitSeconds ? ` · 等待 ${plan.waitSeconds}s` : ''
                          }`}
                        </Text>
                        {plan.reason ? (
                          <Text
                            className="text-[10px] font-label"
                            style={{ color: theme.textMuted }}>
                            {plan.reason}
                          </Text>
                        ) : null}
                      </View>
                    ))
                  )}
                </View>
                <Text
                  className="text-[11px] font-label"
                  style={{ color: dryRun.wouldRun ? theme.successText : theme.errorText }}>
                  {dryRun.summary}
                </Text>
              </ScrollView>
              {errorText ? (
                <View
                  testID="schedule-dry-run-error"
                  className="px-4 py-2"
                  style={{ backgroundColor: theme.errorBg, borderTopWidth: 1, borderTopColor: theme.errorText }}>
                  <Text
                    className="text-[11px] font-label"
                    style={{ color: theme.errorText }}
                    numberOfLines={2}
                    ellipsizeMode="tail">
                    {errorText}
                  </Text>
                </View>
              ) : null}
              <View
                className="flex-row gap-2.5 px-4 py-3"
                style={{
                  borderTopWidth: 1,
                  borderTopColor: theme.hairline,
                  paddingBottom: Math.max(12, insets.bottom),
                }}>
                <Pressable
                  onPress={() => setDryRun(null)}
                  accessibilityRole="button"
                  accessibilityLabel="返回修改"
                  className="flex-1 min-h-[48px] items-center justify-center rounded-md"
                  style={{ borderWidth: 1, borderColor: theme.hairline, backgroundColor: theme.cardAlt }}>
                  <Text
                    className="text-[12px] font-label"
                    style={{ color: theme.text, paddingVertical: 14 }}>
                    返回修改
                  </Text>
                </Pressable>
                <Pressable
                  onPress={() => void saveTask()}
                  accessibilityRole="button"
                  accessibilityLabel="确认并保存任务"
                  className="flex-1 min-h-[48px] items-center justify-center rounded-md"
                  style={{ backgroundColor: theme.primaryAction }}>
                  <Text
                    className="text-[12px] font-label font-bold"
                    style={{ color: theme.onPrimaryAction, paddingVertical: 14 }}>
                    确认并保存任务
                  </Text>
                </Pressable>
              </View>
            </View>
          ) : null}
        </View>
      </Modal>

      <Modal
        visible={confirmDelete}
        transparent
        animationType="fade"
        onRequestClose={() => {
          if (!deleting) setConfirmDelete(false);
        }}>
        <View
          className="flex-1 items-center justify-center px-6"
          style={{ backgroundColor: theme.overlay }}>
          <View
            testID="schedule-delete-confirm"
            className="w-full rounded-xl p-4 gap-3"
            style={{ backgroundColor: theme.amberBg, borderWidth: 2, borderColor: theme.amberBorder }}>
            <Text className="text-[16px] font-body font-bold" style={{ color: theme.amberText }}>
              删除这个定时任务？
            </Text>
            <Text className="text-[12px] font-body" style={{ color: theme.amberText }}>
              删除后将同时取消对应的原生闹钟，且不可恢复；已有执行记录仍保留在最近 7 天记录中。
            </Text>
            <View className="flex-row gap-2.5 pt-1">
              <Pressable
                testID="schedule-delete-cancel"
                onPress={() => {
                  if (!deleting) setConfirmDelete(false);
                }}
                disabled={deleting}
                accessibilityRole="button"
                accessibilityLabel="取消删除"
                className="flex-1 min-h-[48px] items-center justify-center rounded-md"
                style={{ backgroundColor: theme.amberBg, borderWidth: 1, borderColor: theme.amberBorder }}>
                <Text className="text-[13px] font-label font-semibold" style={{ color: theme.amberText }}>
                  取消
                </Text>
              </Pressable>
              <Pressable
                testID="schedule-delete-confirm-btn"
                onPress={() => void deleteTask()}
                disabled={deleting}
                accessibilityRole="button"
                accessibilityLabel="确认删除任务"
                className="flex-1 min-h-[48px] items-center justify-center rounded-md"
                style={{ backgroundColor: theme.amberPrimaryBg, opacity: deleting ? 0.6 : 1 }}>
                <Text className="text-[13px] font-label font-bold" style={{ color: theme.amberPrimaryText }}>
                  {deleting ? '删除中…' : '确认删除'}
                </Text>
              </Pressable>
            </View>
          </View>
        </View>
      </Modal>
    </>
  );
}
