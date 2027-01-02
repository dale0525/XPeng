/**
 * AI 车控助手对话页（Issue #37）。
 *
 * 只读消费 `#35` 冻结的 `AiControllerState` 契约（消息 / 步骤 / 挂起确认 / 配置摘要 /
 * 状态机），不直接触碰车控与云端；所有数据与动作经 `App.tsx` 注入的回调转发给 `#36` 引擎。
 *
 * 静态红线：零硬编码 hex、零动态 className、零引号型车型码字面量、零敏感世代字样、
 * 零渐变阴影；明暗双主题只经 `--c-*` 语义 Token 与 `usePalette()`。
 */
import { useEffect, useRef, useState } from 'react';
import {
  Animated,
  AppState,
  Easing,
  Pressable,
  ScrollView,
  Text,
  TextInput,
  View,
  type ScrollViewInstance,
} from 'react-native';
import type { Vehicle } from '@xpeng/protocol/src/vehicles';
import { vehicleModelLabel } from '@xpeng/protocol/src/vehicle-model';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import {
  DEFAULT_AI_PRIVACY_SETTINGS,
  type AiConfigSummary,
  type AiControllerState,
  type AiErrorCode,
  type AiMessage,
  type AiPrivacySettings,
  type AiStepStatus,
  type AiToolName,
} from '@xpeng/protocol/src/ai-contracts';
import type { CloudCapabilities } from '@xpeng/protocol/src/cloud-capability';
import { aiConfigStore } from '../../core/ai-config-store';
import { usePalette, useScheme } from '../../core/theme';
import { scheduleTheme } from '../schedule/schedule-theme';
import { Icon } from '../icons';
import { SpinnerIcon } from '../atoms';
import { AiConfirmCard } from '../AiConfirmCard';
import { useKeyboardInset } from '../use-keyboard-inset';
import {
  COMPOSER_INPUT_BOUNDS,
  COMPOSER_INPUT_MIN_HEIGHT,
  clampComposerInputHeight,
  computeComposerLayout,
  composerSidePadding,
  isNearConversationBottom,
} from '../assistant-composer-layout';
import { AssistantMarkdown } from '../AssistantMarkdown';
import { ScheduleTabView } from './ScheduleTabView';

/** 步骤工具名 → 中文短标题（仅展示用途，引擎侧是唯一事实来源）。 */
const TOOL_LABELS: Record<AiToolName, string> = {
  get_vehicle_snapshot: '读取车况（已脱敏）',
  get_vehicle_capabilities: '读取车辆能力',
  control_vehicle: '执行车控指令',
  request_confirmation: '请求人工确认',
  report_unsupported: '不支持的操作',
};

/** AI 控制面错误码 → 中文指引（完备联合键，防止新增错误码漏配文案）。 */
const AI_ERROR_TEXT: Record<AiErrorCode, string> = {
  not_configured: '尚未配置模型，请先到「模型配置」填写密钥',
  network: '网络异常，请检查网络连接后重试',
  auth: '鉴权失败，请检查 API Key 是否正确',
  rate_limited: '请求过于频繁，请稍后重试',
  server: '模型服务异常，请稍后重试',
  invalid_response: '模型返回异常响应，请重试或更换模型',
  forbidden: '该操作被安全策略禁止，AI 无法执行',
  confirmation_required: '该操作需要人工二次确认',
  confirmation_expired: '确认已过期，请重新发起指令',
  cancelled: '已取消',
  blocked: '操作被安全策略拦截',
  unknown: '发生未知错误，请重试',
};

/** 仅这些错误码（模型 / 响应 / 未知）附加「思考强度档位」指引。 */
const EFFORT_HINT_CODES: ReadonlySet<AiErrorCode> = new Set<AiErrorCode>([
  'invalid_response',
  'server',
  'unknown',
]);

type SettledConfirm = { summary: string; outcome: 'confirmed' | 'cancelled' | 'expired' };

function formatClock(ms: number): string {
  const d = new Date(ms);
  const hh = `${d.getHours()}`.padStart(2, '0');
  const mm = `${d.getMinutes()}`.padStart(2, '0');
  return `${hh}:${mm}`;
}

/** 流式吐字末尾的工业风脉冲光标（无字体依赖的方块，Animated 透明度）。 */
function StreamingCursor(): React.JSX.Element {
  const palette = usePalette();
  const opacity = useRef(new Animated.Value(1)).current;
  useEffect(() => {
    const loop = Animated.loop(
      Animated.sequence([
        Animated.timing(opacity, { toValue: 0.2, duration: 600, useNativeDriver: true }),
        Animated.timing(opacity, { toValue: 1, duration: 600, useNativeDriver: true }),
      ]),
    );
    loop.start();
    return () => loop.stop();
  }, [opacity]);
  return (
    <Animated.View
      testID="ai-streaming-cursor"
      className="w-1.5 h-3.5 rounded-[1px] mb-0.5 ml-0.5"
      style={{ opacity, backgroundColor: palette.accent }}
    />
  );
}

function ThinkingIndicator(): React.JSX.Element {
  const palette = usePalette();
  return (
    <View className="flex-row items-center gap-2 py-1">
      <SpinnerIcon size={14} color={palette['on-surface-variant']} />
      <Text className="text-[12px] font-label text-on-surface-variant">思考中…</Text>
    </View>
  );
}

/**
 * 按当前车型硬件能力与位置共享开关动态生成 3–4 条快捷指令。
 * 默认只给零权限依赖的开箱必通示例；仅 allowLocation === true 时追加室外温差/天气示例。
 */
function buildQuickPrompts(
  caps: CloudCapabilities,
  trunkSupported: boolean,
  allowLocation: boolean,
): string[] {
  const prompts: string[] = [
    '现在车内温度、电量和挡位怎么样？',
    '检查一下手机网络和蓝牙近车状态',
  ];
  if (allowLocation) prompts.push('车内和室外现在差多少度？附近天气怎么样？');
  if (caps.steeringHeat) prompts.push('开空调 24°C + 方向盘加热');
  if (trunkSupported) prompts.push('打开电动尾门');
  if (prompts.length < 4) prompts.push('剩余续航跑 120km 够不够');
  return prompts.slice(0, 4);
}

function stepStatusIcon(step: AiStepStatus, palette: Record<string, string>): React.JSX.Element {
  if (step.status === 'running') return <SpinnerIcon size={16} color={palette.accent} />;
  if (step.status === 'done') {
    return (
      <Text className="text-[16px] font-icon" style={{ color: palette.success }}>
        {Icon.check_circle}
      </Text>
    );
  }
  if (step.status === 'error') {
    return (
      <Text className="text-[16px] font-icon" style={{ color: palette.error }}>
        {Icon.cancel}
      </Text>
    );
  }
  return (
    <Text className="text-[16px] font-icon" style={{ color: palette['on-surface-variant'] }}>
      {Icon.schedule}
    </Text>
  );
}

/**
 * 步骤结果轻量格式化：`#36` 将工具结果以 `JSON.stringify` 写入 `step.result`；
 * 仅对 `{` 开头的字符串尝试 `JSON.parse`，优先提取可读 `message` / `reason` 字段，
 * 都不存在时回退短文案（避免把原始 JSON 直接展给用户），非 JSON 则保留原文。
 */
function formatStepResult(raw: string | undefined | null, fallback: string): string {
  const text = typeof raw === 'string' ? raw.trim() : '';
  if (!text) return fallback;
  if (text.startsWith('{')) {
    try {
      const parsed: unknown = JSON.parse(text);
      if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const record = parsed as Record<string, unknown>;
        for (const key of ['message', 'reason'] as const) {
          const value = record[key];
          if (typeof value === 'string' && value.trim()) return value.trim();
        }
        return fallback;
      }
    } catch {
      // 非合法 JSON：按原文本展示。
    }
  }
  return text;
}

/** 多步执行进度卡：动作名作主标题、结果作副标题，含 7s 起车端慢回报读秒与红色中文拒因。 */
function StepProgressCard({ steps, nowTick }: { steps: AiStepStatus[]; nowTick: number }): React.JSX.Element {
  const palette = usePalette();
  return (
    <View
      testID="ai-step-progress"
      className="rounded-lg border border-outline-variant bg-surface-container-low overflow-hidden">
      {steps.map((step, index) => {
        const isLast = index === steps.length - 1;
        const elapsedSec =
          step.status === 'running' && typeof step.startedAt === 'number'
            ? Math.max(0, Math.floor((nowTick - step.startedAt) / 1000))
            : null;
        return (
          <View
            key={step.id}
            className="flex-row items-start gap-2.5 px-3 py-2.5"
            style={isLast ? undefined : { borderBottomWidth: 1, borderBottomColor: palette['outline-variant'] }}>
            <View className="mt-0.5">{stepStatusIcon(step, palette)}</View>
            <View className="flex-1 min-w-0" style={{ gap: 2 }}>
              <Text className="text-[13px] font-body font-medium text-on-surface">{TOOL_LABELS[step.toolName]}</Text>
              {step.status === 'running' ? (
                <Text className="text-[11px] font-label tabular-nums" style={{ color: palette['accent-ink'] }}>
                  {elapsedSec !== null && elapsedSec >= 7
                    ? `车端慢回报，已等待 ${elapsedSec}s`
                    : `已下发 · 等待车端确认（${elapsedSec ?? 0}s）`}
                </Text>
              ) : step.status === 'done' ? (
                <Text className="text-[11px] font-label text-on-surface-variant">
                  {formatStepResult(step.result, '车端已确认')}
                </Text>
              ) : step.status === 'error' ? (
                <View className="rounded border border-error bg-error-container px-2 py-1 mt-0.5">
                  <Text className="text-[11px] font-label" style={{ color: palette['on-error-container'] }}>
                    {formatStepResult(step.result, '执行失败（服务端未返回原因）')}
                  </Text>
                </View>
              ) : (
                <Text className="text-[11px] font-label text-on-surface-variant">等待执行</Text>
              )}
            </View>
          </View>
        );
      })}
    </View>
  );
}

/** 单条消息（仅渲染 user / assistant；tool 消息交由 StepProgressCard 呈现，避免重复）。 */
function MessageBlock({ message }: { message: AiMessage }): React.JSX.Element {
  const palette = usePalette();
  if (message.role === 'user') {
    return (
      <View className="flex-row justify-end">
        <View
          className="max-w-[85%] rounded-lg px-3.5 py-2.5"
          style={{ backgroundColor: palette['inverse-surface'] }}>
          <Text className="text-[13px] font-body" style={{ color: palette['inverse-on-surface'] }}>
            {message.content}
          </Text>
        </View>
      </View>
    );
  }
  return (
    <View className="flex-col" style={{ gap: 4 }}>
      <Text className="text-[10px] font-label text-on-surface-variant tracking-wider tabular-nums">
        {`ASSISTANT // ${formatClock(message.createdAt)}`}
      </Text>
      <View
        className="rounded-lg border border-outline-variant bg-surface-container-low px-3 py-2.5"
        style={{ minWidth: 0 }}>
        <AssistantMarkdown content={message.content} />
        {message.streaming ? (
          <View className="flex-row items-end mt-0.5">
            <StreamingCursor />
          </View>
        ) : null}
        {message.interrupted ? (
          <Text className="text-[10px] font-label text-on-surface-variant mt-1">已停止生成</Text>
        ) : null}
      </View>
    </View>
  );
}

export function AssistantScreen({
  bottomInset,
  bottomOverlayInset,
  vehicle,
  summary,
  state,
  caps,
  trunkSupported,
  networkAvailable,
  legacyUnsupported,
  onSend,
  onStop,
  onClear,
  onConfirm,
  onOpenConfig,
  onGoControl,
  openScheduleSignal = 0,
  openLogsSignal = 0,
  onConsumeOpenSignals,
}: {
  bottomInset: number;
  bottomOverlayInset: number;
  vehicle: Vehicle;
  summary: AiConfigSummary;
  state: AiControllerState;
  caps: CloudCapabilities;
  trunkSupported: boolean;
  networkAvailable: boolean;
  legacyUnsupported: boolean;
  onSend: (text: string) => void;
  onStop: () => void;
  onClear: () => void;
  onConfirm: (approve: boolean) => void;
  onOpenConfig: () => void;
  onGoControl: () => void;
  openScheduleSignal?: number;
  openLogsSignal?: number;
  onConsumeOpenSignals?: () => void;
}): React.JSX.Element {
  const [assistantTab, setAssistantTab] = useState<'chat' | 'schedule'>('chat');
  const [scheduleLogsVisible, setScheduleLogsVisible] = useState(false);
  const [scheduleLogsRefreshSeq, setScheduleLogsRefreshSeq] = useState(0);
  const [scheduleSecurityVisible, setScheduleSecurityVisible] = useState(false);
  const [scheduleEditorVisible, setScheduleEditorVisible] = useState(false);
  const palette = usePalette();
  const scheduleColors = scheduleTheme(useScheme());
  const insets = useSafeAreaInsets();
  const [draft, setDraft] = useState('');
  const [inputHeight, setInputHeight] = useState(COMPOSER_INPUT_MIN_HEIGHT);
  const [containerHeight, setContainerHeight] = useState(0);
  const [nowTick, setNowTick] = useState(Date.now());
  const [settledConfirm, setSettledConfirm] = useState<SettledConfirm | null>(null);
  const [privacy, setPrivacy] = useState<AiPrivacySettings>({ ...DEFAULT_AI_PRIVACY_SETTINGS });
  const keyboardInset = useKeyboardInset();
  const effectiveBottomInset = keyboardInset > 0 ? keyboardInset : bottomOverlayInset;
  const scrollRef = useRef<ScrollViewInstance>(null);
  /** 是否停在会话底部：只有停在底部时，内容/键盘变化才自动跟随最新消息。 */
  const nearBottomRef = useRef(true);
  /** 底部避让高度：键盘隐藏时让出 BottomNav（bottomOverlayInset），弹出时紧贴键盘上沿。 */
  const bottomPadding = useRef(new Animated.Value(bottomOverlayInset)).current;
  /**
   * 布局使用的底部占用：底部占用增大时立即跟随目标；减小（收键盘）时保留较大的旧值，
   * 直到 paddingBottom 动画完成后再放宽，避免长草稿在动画首帧提前展开导致溢出。
   */
  const [layoutBottomInset, setLayoutBottomInset] = useState(effectiveBottomInset);
  const layoutBottomInsetRef = useRef(effectiveBottomInset);
  const bottomAnimationSeqRef = useRef(0);
  const renderBottomInset = Math.max(layoutBottomInset, effectiveBottomInset);
  const composerLayout = computeComposerLayout(containerHeight, renderBottomInset);
  const effectiveInputHeight = clampComposerInputHeight(inputHeight, composerLayout);
  const composerPadding = composerSidePadding(insets.left, insets.right);

  const busy = state.status === 'thinking' || state.status === 'streaming' || state.status === 'tool_running';
  const awaiting = state.status === 'awaiting_confirmation';
  const hasRunningStep = state.steps.some((step) => step.status === 'running');

  // 仅在存在运行中步骤时走 1Hz 读秒；启动首帧立即同步当前时间。
  useEffect(() => {
    if (!hasRunningStep) return undefined;
    setNowTick(Date.now());
    const timer = setInterval(() => setNowTick(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [hasRunningStep]);

  // 回前台立即刷新一次读秒基准。
  useEffect(() => {
    const sub = AppState.addEventListener('change', (next) => {
      if (next === 'active') setNowTick(Date.now());
    });
    return () => sub.remove();
  }, []);

  // 隐私开关订阅：初始读一次，后续实时联动快捷示例，卸载时取消订阅。
  useEffect(() => {
    let cancelled = false;
    aiConfigStore.getPrivacySettings().then((next) => {
      if (!cancelled) setPrivacy(next);
    }).catch(() => {});
    const unsubscribe = aiConfigStore.subscribePrivacySettings((next) => {
      if (!cancelled) setPrivacy(next);
    });
    return () => {
      cancelled = true;
      unsubscribe();
    };
  }, []);

  // 键盘弹出/收起时平滑过渡底部避让高度；动画结束后若仍停在底部则对齐最新消息。
  // 收键盘期间布局继续按旧的大 inset 收敛，finished 后再放宽，避免提前撑开溢出。
  useEffect(() => {
    const target = effectiveBottomInset;
    if (target > layoutBottomInsetRef.current) {
      layoutBottomInsetRef.current = target;
      setLayoutBottomInset(target);
    }
    const seq = ++bottomAnimationSeqRef.current;
    const animation = Animated.timing(bottomPadding, {
      toValue: target,
      duration: 160,
      easing: Easing.out(Easing.cubic),
      useNativeDriver: false,
    });
    animation.start(({ finished }) => {
      if (!finished || bottomAnimationSeqRef.current !== seq) return;
      if (target < layoutBottomInsetRef.current) {
        layoutBottomInsetRef.current = target;
        setLayoutBottomInset(target);
      }
      if (nearBottomRef.current) scrollRef.current?.scrollToEnd({ animated: false });
    });
    return () => {
      bottomAnimationSeqRef.current += 1;
      animation.stop();
    };
  }, [bottomPadding, effectiveBottomInset]);

  // 多行输入增高或小窗口收敛会压缩消息区视口：停在底部时继续对齐最新消息。
  useEffect(() => {
    if (nearBottomRef.current) scrollRef.current?.scrollToEnd({ animated: false });
  }, [effectiveInputHeight]);

  // 切离「定时任务」页签时统一关闭执行记录/安全设置/编辑器，避免回切自动重开。
  useEffect(() => {
    if (assistantTab !== 'schedule') {
      setScheduleLogsVisible(false);
      setScheduleSecurityVisible(false);
      setScheduleEditorVisible(false);
    }
  }, [assistantTab]);

  // 深链通知拉起待确认层后，切到「定时任务」页签；消费后立即由 App 清零，阻断跨主 Tab 重触发。
  useEffect(() => {
    if (openScheduleSignal > 0) {
      setAssistantTab('schedule');
      onConsumeOpenSignals?.();
    }
  }, [openScheduleSignal, onConsumeOpenSignals]);
  useEffect(() => {
    if (openLogsSignal <= 0) return;
    setAssistantTab('schedule');
    setScheduleLogsVisible(true);
    setScheduleLogsRefreshSeq((prev) => prev + 1);
    onConsumeOpenSignals?.();
  }, [openLogsSignal, onConsumeOpenSignals]);

  // 切车即清除已结算确认历史（App 切车会同步清空控制器，这里兜底清本地记录）。
  useEffect(() => {
    setSettledConfirm(null);
  }, [vehicle.vin]);

  // 未配置（或刚清除配置）时同步清掉已结算历史，避免同车重配后残留旧确认记录。
  useEffect(() => {
    if (!summary.configured) setSettledConfirm(null);
  }, [summary.configured]);

  const showComposer = assistantTab === 'chat' && summary.configured && !legacyUnsupported;
  const quickPrompts = buildQuickPrompts(caps, trunkSupported, privacy.allowLocation === true);
  const hasConversation = state.messages.length > 0 || state.steps.length > 0 || state.pendingConfirmation !== null;
  const streamingMessage = state.messages.some((message) => message.streaming);

  const forbiddenStep = state.steps.find((step) => step.errorCode === 'forbidden');
  const forbiddenActive = Boolean(forbiddenStep) || state.error === 'forbidden';
  const forbiddenText =
    (forbiddenStep?.result && forbiddenStep.result.trim()) ||
    '该操作属于高危禁止动作，系统已禁止 AI 自动执行，请前往车控页手动操作';

  const errorText = state.error ? AI_ERROR_TEXT[state.error] : '';
  const errorHint = state.error && EFFORT_HINT_CODES.has(state.error)
    ? '；若提示不支持当前思考强度档位，请到「模型配置」改选较低档位（如 none）'
    : '';

  const recordSettled = (outcome: SettledConfirm['outcome']): void => {
    const summaryText = state.pendingConfirmation?.summary ?? '';
    setSettledConfirm({ summary: summaryText, outcome });
  };

  const submit = (): void => {
    const text = draft.trim();
    if (!text || busy || awaiting) return;
    onSend(text);
    setDraft('');
    setInputHeight(COMPOSER_INPUT_MIN_HEIGHT);
  };

  return (
    <Animated.View
      className="flex-1 bg-background"
      style={{ paddingBottom: assistantTab === 'chat' ? bottomPadding : 0 }}
      onLayout={(event) => {
        const next = event.nativeEvent.layout.height;
        setContainerHeight((prev) => (prev === next ? prev : next));
      }}>
      {/* S1 单行顶栏：左侧双页签（对话 | 定时任务），右侧执行记录 / 安全设置（均 ≥48dp） */}
      <View
        testID="assistant-dual-tab"
        className="flex-row items-center gap-2 px-4 border-b border-hairline"
        style={{
          minHeight: 64,
          backgroundColor: assistantTab === 'schedule' ? scheduleColors.canvas : palette['surface-container'],
          borderBottomColor: assistantTab === 'schedule' ? scheduleColors.hairline : undefined,
        }}>
        <View
          className="flex-1 flex-row items-center rounded-lg border border-outline-variant bg-surface-container p-0.5"
          style={assistantTab === 'schedule' ? { backgroundColor: scheduleColors.card } : undefined}>
          {(['chat', 'schedule'] as const).map((key) => {
            const active = assistantTab === key;
            const label = key === 'chat' ? '对话' : '定时任务';
            return (
              <Pressable
                key={key}
                testID={`assistant-tab-${key}`}
                onPress={() => setAssistantTab(key)}
                accessibilityRole="tab"
                accessibilityState={{ selected: active }}
                accessibilityLabel={label}
                className="flex-1 min-h-[48px] items-center justify-center rounded"
                style={
                  assistantTab === 'schedule' && active
                    ? {
                        borderWidth: 1,
                        borderColor: scheduleColors.hairline,
                        backgroundColor: scheduleColors.cardAlt,
                      }
                    : undefined
                }>
                {active ? (
                  <View
                    pointerEvents="none"
                    className="absolute top-0 left-0 right-0 h-[2px]"
                    style={{ backgroundColor: scheduleColors.indicator }}
                  />
                ) : null}
                <Text
                  className="text-[14px] font-body"
                  style={{
                    color:
                      assistantTab === 'schedule'
                        ? active
                          ? scheduleColors.text
                          : scheduleColors.textMuted
                        : active
                          ? palette['on-surface']
                          : palette['on-surface-variant'],
                    fontWeight: active ? '700' : '400',
                  }}>
                  {label}
                </Text>
              </Pressable>
            );
          })}
        </View>
        {assistantTab === 'schedule' ? (
          <View className="flex-row items-center gap-2">
            <Pressable
              testID="schedule-open-logs"
              onPress={() => setScheduleLogsVisible(true)}
              accessibilityRole="button"
              accessibilityLabel="执行记录"
              className="w-12 h-12 items-center justify-center rounded-lg border border-outline-variant bg-surface-container-low active:translate-y-[1px]"
              style={{ backgroundColor: scheduleColors.card, borderColor: scheduleColors.hairline }}>
              <Text className="text-[18px] font-icon" style={{ color: scheduleColors.text }}>
                {Icon.history}
              </Text>
            </Pressable>
            <Pressable
              testID="schedule-open-security"
              onPress={() => setScheduleSecurityVisible(true)}
              accessibilityRole="button"
              accessibilityLabel="安全与外部连招"
              className="w-12 h-12 items-center justify-center rounded-lg border border-outline-variant bg-surface-container-low active:translate-y-[1px]"
              style={{ backgroundColor: scheduleColors.card, borderColor: scheduleColors.hairline }}>
              <Text className="text-[18px] font-icon" style={{ color: scheduleColors.text }}>
                {Icon.shield}
              </Text>
            </Pressable>
          </View>
        ) : null}
      </View>
      {assistantTab === 'chat' ? (
        <>
      <ScrollView
        ref={scrollRef}
        className="flex-1 bg-background"
        contentContainerClassName="px-4 pt-3"
        contentContainerStyle={{ paddingBottom: Math.max(bottomInset - bottomOverlayInset, 12) }}
        showsVerticalScrollIndicator={false}
        keyboardShouldPersistTaps="handled"
        scrollEventThrottle={16}
        onScroll={(event) => {
          const { contentOffset, contentSize, layoutMeasurement } = event.nativeEvent;
          nearBottomRef.current = isNearConversationBottom(
            contentOffset.y,
            contentSize.height,
            layoutMeasurement.height,
          );
        }}
        onContentSizeChange={() => {
          if (nearBottomRef.current) scrollRef.current?.scrollToEnd({ animated: false });
        }}>
        {/* 顶栏：清空对话（仅已配置且非老款不支持时）/ 打开模型设置（均 ≥ 44px） */}
        <View className="flex-row items-center justify-between mb-3">
          <View className="flex-row items-center gap-2">
            <Text className="text-[10px] font-label text-on-surface-variant tracking-widest">AI TERMINAL</Text>
            <View
              className="w-1.5 h-1.5 rounded-full"
              style={{ backgroundColor: summary.configured ? palette.secondary : palette.outline }}
            />
          </View>
          <View className="flex-row items-center gap-2">
            {summary.configured && !legacyUnsupported ? (
              <Pressable
                testID="ai-clear-conversation"
                onPress={() => {
                  setSettledConfirm(null);
                  onClear();
                }}
                accessibilityRole="button"
                accessibilityLabel="清空对话"
                className="min-h-[44px] h-11 px-3 rounded border border-outline-variant bg-surface-container-low items-center justify-center active:translate-y-[1px]">
                <Text className="text-[11px] font-label text-on-surface">清空对话</Text>
              </Pressable>
            ) : null}
            <Pressable
              testID="ai-open-config"
              onPress={onOpenConfig}
              accessibilityRole="button"
              accessibilityLabel="模型设置"
              className="w-11 h-11 items-center justify-center rounded border border-outline-variant bg-surface-container-low active:translate-y-[1px]">
              <Text className="text-[18px] font-icon text-on-surface">{Icon.settings}</Text>
            </Pressable>
          </View>
        </View>

        {legacyUnsupported ? (
          <View className="rounded-lg border border-outline-variant bg-surface-container-low p-4 mt-2" style={{ gap: 8 }}>
            <View className="flex-row items-center gap-2">
              <Text className="text-[18px] font-icon" style={{ color: palette['on-surface-variant'] }}>
                {Icon.info}
              </Text>
              <Text className="text-[15px] font-body font-semibold text-on-surface">当前车型暂不支持</Text>
            </View>
            <Text className="text-[12px] font-body text-on-surface-variant">
              2024 款 MONA M03 暂不支持云端状态与车控，AI 车控助手暂不可用。请使用实体钥匙或官方 App 完成车辆操作。
            </Text>
          </View>
        ) : !summary.configured ? (
          <View className="rounded-lg border border-outline-variant bg-surface-container p-5" style={{ gap: 16 }}>
            <View style={{ gap: 6 }}>
              <View className="flex-row items-center justify-between">
                <Text className="text-[10px] font-label text-on-surface-variant tracking-wider">
                  AI TERMINAL // 未配置
                </Text>
                <View className="w-2 h-2 rounded-full" style={{ backgroundColor: palette.secondary }} />
              </View>
              <Text className="text-[18px] font-body font-bold text-on-surface">接入大模型，用一句话控车</Text>
              <Text className="text-[12px] font-body text-on-surface-variant">
                接入你自己的大模型密钥，用自然语言查车况、下达多步舒适车控指令。
              </Text>
            </View>

            <View className="rounded-lg border border-outline-variant bg-surface-dim p-4" style={{ gap: 10 }}>
              <View className="flex-row items-center gap-2 border-b border-outline-variant pb-2">
                <Text className="text-[16px] font-icon text-on-surface">{Icon.shield}</Text>
                <Text className="text-[12px] font-label font-semibold text-on-surface">本地隐私边界</Text>
              </View>
              {[
                '完整车架号、车牌、令牌与蓝牙密钥永不外发；位置与 Wi-Fi 名称默认关闭，仅在设置中主动开启后按需提供',
                '所有敏感控车动作必须经过人工二次确认方可执行',
              ].map((line, index) => (
                <View key={line} className="flex-row items-start gap-2.5">
                  <Text className="text-[10px] font-label text-on-surface-variant mt-0.5">{`0${index + 1}`}</Text>
                  <Text className="flex-1 text-[12px] font-body text-on-surface">{line}</Text>
                </View>
              ))}
            </View>

            <Pressable
              testID="ai-go-config"
              onPress={onOpenConfig}
              accessibilityRole="button"
              accessibilityLabel="配置大模型密钥"
              className="w-full h-12 rounded-lg items-center justify-center active:translate-y-[1px]"
              style={{ backgroundColor: palette.primary }}>
              <Text className="text-[13px] font-label font-bold text-on-primary">配置大模型密钥</Text>
            </Pressable>
            <Text className="text-[11px] font-body text-on-surface-variant text-center">
              支持 DeepSeek、通义千问、豆包、智谱、OpenAI 及兼容接口 · 密钥仅加密保存于本机
            </Text>
          </View>
        ) : (
          <>
            {/* 工程信息条 */}
            <View className="flex-row items-center justify-between rounded border border-outline-variant bg-surface-dim px-3 py-2 mb-3">
              <View className="flex-row items-center gap-1.5 flex-1 mr-2 min-w-0">
                <View className="w-1.5 h-1.5 rounded-full" style={{ backgroundColor: palette.secondary }} />
                <Text className="text-[11px] font-label text-on-surface tabular-nums" numberOfLines={1}>
                  {`${summary.model || '—'} · ${summary.reasoningEffort}`}
                </Text>
              </View>
              <Text className="text-[10px] font-label text-on-surface-variant shrink-0">
                切换车辆将自动清空对话
              </Text>
            </View>

            {/* 离线无网提示条 / 错误横幅：空态与多轮态均实时显示（不限演示态） */}
            {!networkAvailable ? (
              <View
                testID="ai-offline-banner"
                className="rounded-lg border border-outline-variant bg-surface-dim px-4 py-2.5 flex-row items-center justify-between gap-2 mb-3">
                <View className="flex-row items-center gap-2 flex-1 min-w-0">
                  <Text className="text-[16px] font-icon shrink-0" style={{ color: palette['on-surface-variant'] }}>
                    {Icon.info}
                  </Text>
                  <Text className="flex-1 text-[12px] font-body text-on-surface">
                    当前无网络连接，AI 助手需要联网使用
                  </Text>
                </View>
                <Pressable
                  testID="ai-back-to-ble"
                  onPress={onGoControl}
                  accessibilityRole="button"
                  accessibilityLabel="切回蓝牙车控"
                  className="shrink-0 min-h-[44px] h-11 px-3 rounded-lg border border-outline items-center justify-center active:translate-y-[1px]"
                  style={{ backgroundColor: palette['surface-container-low'] }}>
                  <Text className="text-[11px] font-label text-on-surface">切回蓝牙车控</Text>
                </Pressable>
              </View>
            ) : null}
            {state.error ? (
              <View
                testID="ai-error-banner"
                className="rounded-lg border border-error bg-error-container px-3 py-2.5 mb-3">
                <Text className="text-[11px] font-label" style={{ color: palette['on-error-container'] }}>
                  {`${errorText}${errorHint}`}
                </Text>
              </View>
            ) : null}

            {/* 已结算确认历史回落条（已确认 / 已取消 / 已过期） */}
            {settledConfirm ? (
              <View
                testID="ai-confirm-history"
                className="rounded-lg border border-dashed border-outline-variant bg-surface-dim px-3 py-2 mb-3">
                <Text className="text-[11px] font-label text-on-surface-variant tabular-nums">
                  {`历史确认：${settledConfirm.summary} · ${
                    settledConfirm.outcome === 'confirmed'
                      ? '已确认'
                      : settledConfirm.outcome === 'cancelled'
                        ? '已取消'
                        : '已过期（超时未操作，不可重复点击）'
                  }`}
                </Text>
              </View>
            ) : null}

            {!hasConversation ? (
              <View className="mt-2">
                <Text className="text-[10px] font-label text-on-surface-variant mb-1">
                  {`${vehicleModelLabel(vehicle) || '—'} // 指令终端就绪`}
                </Text>
                <Text className="text-[18px] font-body font-bold text-on-surface mb-1">发一条车控或查询指令</Text>
                <Text className="text-[12px] font-body text-on-surface-variant mb-4">
                  仅向模型提供脱敏车况，高风险操作将弹出人工确认
                </Text>
                <Text className="text-[10px] font-label text-on-surface-variant mb-2">常用快捷指令</Text>
                <View style={{ gap: 8 }}>
                  {quickPrompts.map((prompt) => (
                    <Pressable
                      key={prompt}
                      testID="ai-quick-prompt"
                      onPress={() => onSend(prompt)}
                      disabled={busy || awaiting}
                      accessibilityRole="button"
                      accessibilityLabel={prompt}
                      style={busy || awaiting ? { opacity: 0.45 } : undefined}
                      className="w-full min-h-[48px] px-3.5 py-3 rounded-lg border border-outline-variant bg-surface-container-low flex-row items-center justify-between active:translate-y-[1px]">
                      <Text className="flex-1 text-[13px] font-body font-medium text-on-surface">{prompt}</Text>
                      <Text className="text-[16px] font-icon" style={{ color: palette['on-surface-variant'] }}>
                        {Icon.arrow_forward}
                      </Text>
                    </Pressable>
                  ))}
                </View>
              </View>
            ) : (
              <View style={{ gap: 14 }}>
                {state.messages
                  .filter((message) => message.role !== 'tool')
                  .map((message) => (
                    <MessageBlock key={message.id} message={message} />
                  ))}
                {state.steps.length > 0 ? <StepProgressCard steps={state.steps} nowTick={nowTick} /> : null}
                {state.pendingConfirmation ? (
                  <AiConfirmCard
                    key={state.pendingConfirmation.ticket.ticketId}
                    pending={state.pendingConfirmation}
                    onConfirm={() => {
                      recordSettled('confirmed');
                      onConfirm(true);
                    }}
                    onCancel={() => {
                      recordSettled('cancelled');
                      onConfirm(false);
                    }}
                    onExpire={() => {
                      recordSettled('expired');
                      onConfirm(false);
                    }}
                  />
                ) : null}
                {forbiddenActive ? (
                  <View className="rounded-lg border border-dashed border-outline bg-surface-container-high p-3.5" style={{ gap: 10 }}>
                    <View className="flex-row items-start gap-2.5">
                      <Text className="text-[18px] font-icon mt-0.5" style={{ color: palette.primary }}>
                        {Icon.gpp_bad}
                      </Text>
                      <Text className="flex-1 text-[13px] font-body text-on-surface">{forbiddenText}</Text>
                    </View>
                    <Pressable
                      testID="ai-go-control"
                      onPress={onGoControl}
                      accessibilityRole="button"
                      accessibilityLabel="前往车控页手动操作"
                      className="w-full h-11 rounded-lg border border-outline items-center justify-center flex-row gap-1.5 active:translate-y-[1px]"
                      style={{ backgroundColor: palette['surface-container'] }}>
                      <Text className="text-[13px] font-label text-on-surface">前往车控页手动操作</Text>
                      <Text className="text-[16px] font-icon text-on-surface">{Icon.arrow_forward}</Text>
                    </Pressable>
                  </View>
                ) : null}
                {state.status === 'thinking' ? <ThinkingIndicator /> : null}
              </View>
            )}
          </>
        )}
      </ScrollView>

      {showComposer ? (
        <View
          className="bg-surface-container border-t border-outline-variant flex-row items-end gap-2.5"
          style={{
            ...composerPadding,
            paddingTop: composerLayout.verticalPadding,
            paddingBottom: composerLayout.verticalPadding,
          }}>
          <View
            className="flex-1 rounded-lg border border-outline-variant bg-surface-dim px-3 justify-center"
            style={{ minHeight: composerLayout.minHeight }}>
            <TextInput
              testID="ai-input"
              value={draft}
              onChangeText={setDraft}
              editable={!busy && !awaiting}
              multiline
              submitBehavior="newline"
              onContentSizeChange={(event) => {
                const next = clampComposerInputHeight(
                  event.nativeEvent.contentSize.height,
                  COMPOSER_INPUT_BOUNDS,
                );
                setInputHeight((prev) => (prev === next ? prev : next));
              }}
              placeholder={
                streamingMessage
                  ? '正在生成回复…'
                  : busy
                    ? '正在执行车端指令…'
                    : '输入指令，如：开空调 24°C…'
              }
              placeholderTextColor={palette['on-surface-variant']}
              className="text-[13px] font-body text-on-surface"
              style={{
                height: effectiveInputHeight,
                maxHeight: composerLayout.maxHeight,
                paddingVertical: 10,
                paddingHorizontal: 0,
                includeFontPadding: false,
                textAlignVertical: effectiveInputHeight > composerLayout.minHeight ? 'top' : 'center',
              }}
            />
          </View>
          {busy ? (
            <Pressable
              testID="ai-stop"
              onPress={onStop}
              accessibilityRole="button"
              accessibilityLabel="停止生成"
              className="px-3.5 rounded-lg flex-row items-center justify-center gap-1.5 active:translate-y-[1px]"
              style={{ backgroundColor: palette.error, height: composerLayout.actionHeight }}>
              <View className="w-2.5 h-2.5 rounded-[1px]" style={{ backgroundColor: palette['on-error'] }} />
              <Text className="text-[13px] font-label font-bold" style={{ color: palette['on-error'] }}>
                停止
              </Text>
            </Pressable>
          ) : (
            <Pressable
              testID="ai-send"
              onPress={submit}
              disabled={!draft.trim() || awaiting}
              accessibilityRole="button"
              accessibilityLabel="发送指令"
              className="rounded-lg items-center justify-center active:translate-y-[1px]"
              style={{
                backgroundColor: palette.primary,
                width: composerLayout.actionHeight,
                height: composerLayout.actionHeight,
                opacity: !draft.trim() || awaiting ? 0.45 : 1,
              }}>
              <Text className="text-[18px] font-icon" style={{ color: palette['on-primary'] }}>
                {Icon.arrow_upward}
              </Text>
            </Pressable>
          )}
        </View>
      ) : null}
        </>
      ) : (
        <ScheduleTabView
          vehicle={vehicle}
          bottomInset={bottomInset}
          bottomOverlayInset={bottomOverlayInset}
          hasModelKey={summary.configured === true}
          onGoControl={onGoControl}
          onOpenConfig={onOpenConfig}
          logsVisible={scheduleLogsVisible}
          onLogsVisibleChange={setScheduleLogsVisible}
          logsRefreshSeq={scheduleLogsRefreshSeq}
          securityVisible={scheduleSecurityVisible}
          onSecurityVisibleChange={setScheduleSecurityVisible}
          editorVisible={scheduleEditorVisible}
          onEditorVisibleChange={setScheduleEditorVisible}
        />
      )}
    </Animated.View>
  );
}
