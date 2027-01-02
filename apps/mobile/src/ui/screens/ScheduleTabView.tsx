/**
 * 定时任务主列表（终审设计 S1）。
 *
 * - 可折叠可靠性健康条（精确闹钟 / 电池优化 / 通知）+「去设置」深链，非阻塞；
 * - 任务卡片：固定规则 / AI 助手徽章、触发摘要、下次预计运行、上次状态圆点与结果、
 *   机械开关 ≥48dp；
 * - 空态隐藏任务卡但保留健康条，抬升「常用模板」为主引导卡；
 * - 底部固定「+ 新建定时任务」；打开编辑器 / 执行记录 / 安全与外部连招抽屉。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type * as React from 'react';
import { AppState, Pressable, ScrollView, Text, View } from 'react-native';
import type { ScheduleRunLog, ScheduleTask } from '@xpeng/protocol/src/schedule-contracts';
import type { Vehicle } from '@xpeng/protocol/src/vehicles';
import { Icon } from '../icons';
import { useScheme } from '../../core/theme';
import { sessionStore } from '../../core/session';
import {
  getBoundPileMac,
  listScheduleLogs,
  listScheduleTasks,
  saveScheduleTask,
} from '../../core/schedule-store';
import {
  getReliabilityStatus,
  openBatterySettings,
  openExactAlarmSettings,
  openNotificationSettings,
  type ScheduleReliabilityStatus,
} from '../../core/native-schedule';
import { syncScheduleAlarms } from '../../core/schedule-task';
import { listScheduleTemplates, pruneScheduleTemplate } from '../../core/schedule-templates';
import { scheduleTheme } from '../schedule/schedule-theme';
import {
  formatLogTime,
  formatRunStatusLabel,
  formatTimeHHmm,
  isAgentMissingModelTask,
  isLegacyOnceTask,
  logSummaryText,
  nextRunText,
  triggerSummary,
} from '../schedule/schedule-ui-model';
import { ScheduleEditorSheet } from './ScheduleEditorSheet';
import { ScheduleLogsSheet } from './ScheduleLogsSheet';
import { ScheduleSecuritySheet } from './ScheduleSecuritySheet';

function reliabilityIssues(status: ScheduleReliabilityStatus | null): string[] {
  if (!status) return [];
  const issues: string[] = [];
  if (!status.exactAlarmAllowed) issues.push('精确闹钟未授权');
  if (!status.batteryOptimizationIgnored) issues.push('电池优化未关闭');
  if (!status.notificationsUsable) issues.push('通知权限未开启');
  return issues;
}

function reliabilityRows(status: ScheduleReliabilityStatus | null): Array<{ label: string; ok: boolean; detail: string }> {
  if (!status) return [];
  return [
    {
      label: '精确闹钟权限（SCHEDULE_EXACT_ALARM）',
      ok: status.exactAlarmAllowed,
      detail: status.exactAlarmAllowed ? '已授权' : '未授权',
    },
    {
      label: '后台电池优化白名单',
      ok: status.batteryOptimizationIgnored,
      detail: status.batteryOptimizationIgnored ? '已加入白名单' : '未关闭',
    },
    {
      label: '定时任务通知权限',
      ok: status.notificationsUsable,
      detail: status.notificationsUsable ? '可正常通知' : '通知不可用',
    },
  ];
}

function lastStatusColor(theme: ReturnType<typeof scheduleTheme>, log: ScheduleRunLog | undefined): string {
  if (!log) return theme.textMuted;
  if (log.status === 'success') return theme.statusDotOk;
  if (log.status === 'skipped') return theme.statusDotSkip;
  if (log.status === 'needs_confirmation') return theme.amberBorder;
  return theme.statusDotFail;
}

export interface ScheduleTabViewProps {
  vehicle: Vehicle;
  bottomInset: number;
  bottomOverlayInset: number;
  hasModelKey: boolean;
  onGoControl: () => void;
  onOpenConfig: () => void;
  logsVisible?: boolean;
  onLogsVisibleChange?: (visible: boolean) => void;
  logsRefreshSeq?: number;
  securityVisible?: boolean;
  onSecurityVisibleChange?: (visible: boolean) => void;
  editorVisible?: boolean;
  onEditorVisibleChange?: (visible: boolean) => void;
}

export function ScheduleTabView({
  vehicle,
  bottomOverlayInset,
  hasModelKey,
  onGoControl,
  onOpenConfig,
  logsVisible,
  onLogsVisibleChange,
  logsRefreshSeq = 0,
  securityVisible,
  onSecurityVisibleChange,
  editorVisible,
  onEditorVisibleChange,
}: ScheduleTabViewProps): React.JSX.Element {
  const scheme = useScheme();
  const theme = scheduleTheme(scheme);
  const [tasks, setTasks] = useState<ScheduleTask[]>([]);
  const [logs, setLogs] = useState<ScheduleRunLog[]>([]);
  const [boundPileMac, setBoundPileMac] = useState<string | null>(null);
  const [reliability, setReliability] = useState<ScheduleReliabilityStatus | null>(null);
  const [reliabilityExpanded, setReliabilityExpanded] = useState(false);
  const [loading, setLoading] = useState(true);
  const [notice, setNotice] = useState<string | null>(null);
  const [now, setNow] = useState(() => Date.now());
  const [localEditorVisible, setLocalEditorVisible] = useState(false);
  const [editorTask, setEditorTask] = useState<ScheduleTask | null>(null);
  const [editorTemplateId, setEditorTemplateId] = useState<string | null>(null);
  const [localLogsVisible, setLocalLogsVisible] = useState(false);
  const [localSecurityVisible, setLocalSecurityVisible] = useState(false);
  const reloadSeqRef = useRef(0);

  const editorOpen = editorVisible ?? localEditorVisible;
  const setEditorOpen = onEditorVisibleChange ?? setLocalEditorVisible;
  const logsOpen = logsVisible ?? localLogsVisible;
  const setLogsOpen = onLogsVisibleChange ?? setLocalLogsVisible;
  const securityOpen = securityVisible ?? localSecurityVisible;
  const setSecurityOpen = onSecurityVisibleChange ?? setLocalSecurityVisible;

  const uid = sessionStore.current.kind === 'active' ? String(sessionStore.current.session.uid) : '';

  const reload = useCallback(async (): Promise<void> => {
    const seq = ++reloadSeqRef.current;
    try {
      const [allTasks, allLogs, pileMac, status] = await Promise.all([
        listScheduleTasks().catch(() => []),
        listScheduleLogs().catch(() => []),
        getBoundPileMac().catch(() => null),
        getReliabilityStatus().catch(() => null),
      ]);
      if (seq !== reloadSeqRef.current) return;
      const activeUid = sessionStore.current.kind === 'active' ? String(sessionStore.current.session.uid) : '';
      setTasks(allTasks.filter((task) => task.vin === vehicle.vin && (!activeUid || task.uid === activeUid)));
      setLogs(allLogs);
      setBoundPileMac(pileMac);
      setReliability(status);
      setNow(Date.now());
      setNotice(null);
    } catch (error) {
      if (seq !== reloadSeqRef.current) return;
      setNotice(error instanceof Error ? error.message : '读取定时任务失败');
    } finally {
      if (seq === reloadSeqRef.current) setLoading(false);
    }
  }, [vehicle.vin]);

  useEffect(() => {
    void reload();
    const sub = AppState.addEventListener('change', (next) => {
      if (next === 'active') void reload();
    });
    return () => {
      reloadSeqRef.current += 1;
      sub.remove();
    };
  }, [reload]);

  const latestLogByTask = useMemo(() => {
    const map = new Map<string, ScheduleRunLog>();
    for (const log of logs) {
      const existing = map.get(log.taskId);
      if (!existing || log.createdAt > existing.createdAt) map.set(log.taskId, log);
    }
    return map;
  }, [logs]);

  const templates = useMemo(
    () =>
      listScheduleTemplates().map((template) => ({
        template,
        pruned: pruneScheduleTemplate(template, {
          vehicleTypeCode: vehicle.vehicleTypeCode,
          function: vehicle.function,
          boundPileMac,
        }),
      })),
    [vehicle.vehicleTypeCode, vehicle.function, boundPileMac],
  );

  const issues = reliabilityIssues(reliability);
  const rows = reliabilityRows(reliability);
  const healthy = reliability !== null && issues.length === 0;

  const goSettings = (): void => {
    if (!reliability) return;
    if (!reliability.exactAlarmAllowed) {
      void openExactAlarmSettings();
    } else if (!reliability.batteryOptimizationIgnored) {
      void openBatterySettings();
    } else if (!reliability.notificationsUsable) {
      void openNotificationSettings();
    } else {
      void openExactAlarmSettings();
    }
  };

  const toggleTask = async (task: ScheduleTask): Promise<void> => {
    if (isLegacyOnceTask(task)) return;
    try {
      await saveScheduleTask({ ...task, enabled: !task.enabled, updatedAt: Date.now() });
      await reload();
      await syncScheduleAlarms();
    } catch (error) {
      setNotice(error instanceof Error ? error.message : '切换任务开关失败');
    }
  };

  const openNew = (templateId: string | null = null): void => {
    setEditorTask(null);
    setEditorTemplateId(templateId);
    setEditorOpen(true);
  };

  const openEdit = (task: ScheduleTask): void => {
    setEditorTask(task);
    setEditorTemplateId(null);
    setEditorOpen(true);
  };

  const handleSaved = async (): Promise<void> => {
    await reload();
    await syncScheduleAlarms();
  };

  return (
    <View className="flex-1" style={{ backgroundColor: theme.canvas }}>
      <ScrollView
        className="flex-1"
        contentContainerClassName="px-4 pt-3 gap-3"
        contentContainerStyle={{ paddingBottom: 16 }}
        showsVerticalScrollIndicator={false}>
        {/* 可靠性健康条（可折叠、非阻塞） */}
        <View
          className="rounded-lg overflow-hidden"
          style={{
            backgroundColor: healthy ? theme.card : theme.amberBg,
            borderWidth: 1,
            borderColor: healthy ? theme.hairline : theme.amberBorder,
          }}>
          <View className="flex-row items-center gap-2 px-3">
            <Pressable
              testID="schedule-health-toggle"
              onPress={() => setReliabilityExpanded((prev) => !prev)}
              accessibilityRole="button"
              accessibilityLabel="展开或收起调度可靠性详情"
              accessibilityState={{ expanded: reliabilityExpanded }}
              className="flex-1 min-h-[48px] flex-row items-center gap-2">
              <Text
                className="text-[16px] font-icon"
                style={{ color: healthy ? theme.statusDotOk : theme.amberText }}>
                {healthy ? Icon.verified_user : Icon.gpp_maybe}
              </Text>
              <Text
                className="flex-1 text-[12px] font-label"
                style={{ color: healthy ? theme.text : theme.amberText }}
                numberOfLines={2}
                ellipsizeMode="tail">
                {reliability === null
                  ? '正在检查定时任务可靠性…'
                  : healthy
                    ? '定时任务可靠性正常'
                    : `${issues.join(' · ')}`}
              </Text>
              <Text
                className="text-[16px] font-icon"
                style={{ color: healthy ? theme.textMuted : theme.amberText }}>
                {reliabilityExpanded ? Icon.expand_less : Icon.expand_more}
              </Text>
            </Pressable>
            <Pressable
              testID="schedule-health-settings"
              onPress={goSettings}
              accessibilityRole="button"
              accessibilityLabel="去设置"
              className="min-w-[48px] min-h-[48px] px-2 items-center justify-center">
              <Text
                className="text-[12px] font-label font-semibold"
                style={{ color: healthy ? theme.accentInk : theme.amberText }}>
                去设置
              </Text>
            </Pressable>
          </View>
          {reliabilityExpanded ? (
            <View
              className="px-3 pb-2 gap-1.5"
              style={{
                borderTopWidth: 1,
                borderTopColor: healthy ? theme.hairline : theme.amberBorder,
                paddingTop: 8,
              }}>
              {rows.map((row) => (
                <View key={row.label} className="flex-row items-center justify-between gap-2">
                  <Text
                    className="flex-1 text-[11px] font-label"
                    style={{ color: healthy ? theme.text : theme.amberText }}
                    numberOfLines={2}
                    ellipsizeMode="tail">
                    {row.label}
                  </Text>
                  <Text
                    className="text-[11px] font-label"
                    style={{ color: row.ok ? theme.statusDotOk : theme.errorText }}>
                    {row.detail}
                  </Text>
                </View>
              ))}
            </View>
          ) : null}
        </View>

        {notice ? (
          <View
            className="rounded-md px-3 py-2"
            style={{ backgroundColor: theme.errorBg, borderWidth: 1, borderColor: theme.errorText }}>
            <Text className="text-[11px] font-label" style={{ color: theme.errorText }}>
              {notice}
            </Text>
          </View>
        ) : null}

        {/* 空态引导卡：隐藏任务卡，抬升常用模板为主引导 */}
        {!loading && tasks.length === 0 ? (
          <View
            testID="schedule-empty-state"
            className="rounded-lg p-4 gap-2"
            style={{ backgroundColor: theme.cardElevated, borderWidth: 1, borderColor: theme.accent }}>
            <View className="flex-row items-center gap-2">
              <Text className="text-[20px] font-icon" style={{ color: theme.accentInk }}>
                {Icon.schedule}
              </Text>
              <Text className="text-[16px] font-body font-bold" style={{ color: theme.text }}>
                还没有定时任务
              </Text>
            </View>
            <Text className="text-[12px] font-body" style={{ color: theme.textMuted }}>
              从下方常用模板一键开始，或新建固定规则 / AI 助手任务；后台执行受三档安全策略保护。
            </Text>
          </View>
        ) : null}

        {/* 任务卡片 */}
        {tasks.map((task) => {
          const lastLog = latestLogByTask.get(task.id);
          const modeLabel = task.mode === 'rule' ? '固定规则' : 'AI 助手';
          const modeBg = task.mode === 'rule' ? theme.fixedBadgeBg : theme.aiBadgeBg;
          const modeText = task.mode === 'rule' ? theme.fixedBadgeText : theme.aiBadgeText;
          const legacyOnce = isLegacyOnceTask(task);
          const agentMissingModel = isAgentMissingModelTask(task, hasModelKey);
          return (
            <View
              key={task.id}
              testID={`schedule-task-${task.id}`}
              className="rounded-lg p-3 gap-2"
              style={{
                backgroundColor: theme.card,
                borderWidth: 1,
                borderColor: theme.hairline,
                opacity: task.enabled ? 1 : 0.62,
              }}>
              <View className="flex-row items-start gap-2">
                <Pressable
                  onPress={() => openEdit(task)}
                  accessibilityRole="button"
                  accessibilityLabel={`编辑任务 ${task.title}`}
                  className="flex-1 min-w-0 gap-1.5">
                  <View className="flex-row items-center gap-2 flex-wrap">
                    <View className="rounded px-2 py-0.5" style={{ backgroundColor: modeBg }}>
                      <Text className="text-[10px] font-label font-semibold" style={{ color: modeText }}>
                        {modeLabel}
                      </Text>
                    </View>
                    {legacyOnce ? (
                      <View
                        testID={`schedule-task-legacy-once-${task.id}`}
                        className="rounded px-2 py-0.5"
                        style={{
                          backgroundColor: theme.amberBg,
                          borderWidth: 1,
                          borderColor: theme.amberBorder,
                        }}>
                        <Text
                          className="text-[10px] font-label font-semibold"
                          style={{ color: theme.amberText }}>
                          旧版一次性任务（已停用）
                        </Text>
                      </View>
                    ) : null}
                    {agentMissingModel ? (
                      <View
                        testID={`schedule-task-missing-model-${task.id}`}
                        className="rounded px-2 py-0.5"
                        style={{
                          backgroundColor: theme.amberBg,
                          borderWidth: 1,
                          borderColor: theme.amberBorder,
                        }}>
                        <Text
                          className="text-[10px] font-label font-semibold"
                          style={{ color: theme.amberText }}>
                          未配置模型
                        </Text>
                      </View>
                    ) : null}
                    {lastLog ? (
                      <View
                        className="flex-row items-center gap-1 rounded px-2 py-0.5"
                        style={{
                          backgroundColor:
                            lastLog.status === 'success'
                              ? theme.successBg
                              : lastLog.status === 'needs_confirmation'
                                ? theme.amberBg
                                : lastLog.status === 'failed'
                                  ? theme.errorBg
                                  : theme.skippedBg,
                        }}>
                        <View
                          className="w-1.5 h-1.5 rounded-full"
                          style={{ backgroundColor: lastStatusColor(theme, lastLog) }}
                        />
                        <Text
                          className="text-[10px] font-label"
                          style={{
                            color:
                              lastLog.status === 'success'
                                ? theme.successText
                                : lastLog.status === 'needs_confirmation'
                                  ? theme.amberText
                                  : lastLog.status === 'failed'
                                    ? theme.errorText
                                    : theme.skippedText,
                          }}>
                          {formatRunStatusLabel(lastLog.status)}
                        </Text>
                      </View>
                    ) : null}
                  </View>
                  <Text
                    className="text-[15px] font-body font-semibold"
                    style={{ color: theme.text }}
                    numberOfLines={2}
                    ellipsizeMode="tail">
                    {task.title || '未命名定时任务'}
                  </Text>
                  <Text
                    className="text-[12px] font-label tabular-nums"
                    style={{ color: theme.textMuted }}
                    numberOfLines={2}
                    ellipsizeMode="tail">
                    {legacyOnce
                      ? `原定一次性触发 ${formatTimeHHmm(task.trigger.time)}`
                      : triggerSummary(task.trigger)}
                  </Text>
                  <Text
                    className="text-[12px] font-label tabular-nums"
                    style={{ color: task.enabled && !legacyOnce ? theme.accentInk : theme.textMuted }}
                    numberOfLines={2}
                    ellipsizeMode="tail">
                    {legacyOnce
                      ? '旧版一次性任务已停用 · 不会自动运行'
                      : task.enabled
                        ? nextRunText(task.trigger, now)
                        : '已暂停 · 不会自动运行'}
                  </Text>
                  <Text
                    className="text-[11px] font-label tabular-nums"
                    style={{ color: theme.textMuted }}
                    numberOfLines={2}
                    ellipsizeMode="tail">
                    {lastLog
                      ? `${formatLogTime(lastLog.createdAt, now)} ${formatRunStatusLabel(lastLog.status)} · ${logSummaryText(lastLog)}`
                      : '尚未执行'}
                  </Text>
                </Pressable>
                <Pressable
                  testID={`schedule-task-switch-${task.id}`}
                  className="min-w-[48px] min-h-[48px] items-center justify-center"
                  onPress={() => void toggleTask(task)}
                  disabled={legacyOnce}
                  accessibilityRole="switch"
                  accessibilityState={{ checked: task.enabled, disabled: legacyOnce }}
                  accessibilityLabel={`${task.enabled ? '暂停' : '启用'}任务 ${task.title}`}
                  style={{ opacity: legacyOnce ? 0.45 : 1 }}>
                  <View
                    className="w-12 h-7 rounded-full p-0.5 flex-row items-center"
                    style={{
                      backgroundColor: task.enabled ? theme.switchOnBg : theme.switchOffBg,
                      borderWidth: 1,
                      borderColor: theme.hairline,
                      justifyContent: task.enabled ? 'flex-end' : 'flex-start',
                    }}>
                    <View
                      className="w-5 h-5 rounded-full"
                      style={{
                        backgroundColor: task.enabled ? theme.switchOnThumb : theme.switchOffThumb,
                      }}
                    />
                  </View>
                </Pressable>
              </View>
            </View>
          );
        })}

        {/* 常用模板 */}
        <View
          className="rounded-lg p-3 gap-2.5"
          style={
            tasks.length === 0
              ? { backgroundColor: theme.cardElevated, borderWidth: 2, borderColor: theme.accent }
              : { backgroundColor: theme.card, borderWidth: 1, borderColor: theme.hairline }
          }>
          <View className="flex-row items-center justify-between">
            <Text
              className="text-[11px] font-label tracking-widest"
              style={{ color: tasks.length === 0 ? theme.accentInk : theme.textMuted }}>
              常用模板
            </Text>
            <Text className="text-[10px] font-label" style={{ color: theme.textMuted }}>
              {tasks.length === 0 ? '从这里开始' : '一键预填'}
            </Text>
          </View>
          <View className="flex-row flex-wrap gap-2">
            {templates.map(({ template, pruned }) => {
              const missingModel = template.mode === 'agent' && !hasModelKey;
              const disabled = !pruned.available || missingModel;
              return (
                <Pressable
                  key={template.id}
                  testID={`schedule-template-${template.id}`}
                  onPress={() => {
                    if (missingModel) {
                      setNotice('该模板为 AI 助手任务，需先配置 AI 模型');
                      return;
                    }
                    if (!pruned.available) {
                      setNotice(pruned.skipReason ?? '当前车型或绑桩状态不满足该模板要求');
                      return;
                    }
                    openNew(template.id);
                  }}
                  accessibilityRole="button"
                  accessibilityLabel={`模板 ${template.name}`}
                  className="min-h-[48px] flex-row items-center gap-1.5 rounded-md px-3"
                  style={{
                    backgroundColor: disabled ? theme.cardAlt : theme.cardElevated,
                    borderWidth: 1,
                    borderColor: disabled ? theme.hairline : theme.accent,
                    opacity: disabled ? 0.55 : 1,
                  }}>
                  <Text className="text-[14px] font-icon" style={{ color: disabled ? theme.textMuted : theme.accentInk }}>
                    {Icon.add}
                  </Text>
                  <Text
                    className="text-[12px] font-label"
                    style={{ color: disabled ? theme.textMuted : theme.text }}
                    numberOfLines={2}
                    ellipsizeMode="tail">
                    {template.name}
                  </Text>
                </Pressable>
              );
            })}
          </View>
          {templates.some(({ template, pruned }) => !pruned.available || (template.mode === 'agent' && !hasModelKey)) ? (
            <Text className="text-[10px] font-label" style={{ color: theme.textMuted }}>
              {`部分模板不可用：${templates
                .filter(({ template, pruned }) => !pruned.available || (template.mode === 'agent' && !hasModelKey))
                .map(({ template, pruned }) => `${template.name}（${template.mode === 'agent' && !hasModelKey ? '需先配置 AI 模型' : pruned.skipReason ?? '不可用'}）`)
                .join('；')}`}
            </Text>
          ) : null}
          {templates.some(({ template }) => template.mode === 'agent' && !hasModelKey) ? (
            <Pressable
              testID="schedule-template-model-guide"
              onPress={onOpenConfig}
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
          ) : null}
        </View>

        <Text className="text-[10px] font-label" style={{ color: theme.textMuted }}>
          {loading ? '正在读取定时任务…' : '定时任务仅在满足前置条件时执行；高敏动作默认禁止后台自动执行'}
        </Text>
      </ScrollView>

      {/* 底部固定「+ 新建定时任务」 */}
      <View
        className="px-4 pt-2"
        style={{
          backgroundColor: theme.canvas,
          borderTopWidth: 1,
          borderTopColor: theme.hairline,
          paddingBottom: Math.max(bottomOverlayInset + 8, 12),
        }}>
        <Pressable
          testID="schedule-new-task"
          onPress={() => openNew(null)}
          accessibilityRole="button"
          accessibilityLabel="新建定时任务"
          className="min-h-[52px] flex-row items-center justify-center gap-2 rounded-lg"
          style={{
            backgroundColor: theme.primaryAction,
            borderBottomWidth: 3,
            borderBottomColor: theme.hairline,
          }}>
          <Text className="text-[18px] font-icon" style={{ color: theme.onPrimaryAction }}>
            {Icon.add}
          </Text>
          <Text className="text-[14px] font-label font-bold" style={{ color: theme.onPrimaryAction }}>
            新建定时任务
          </Text>
        </Pressable>
      </View>

      <ScheduleEditorSheet
        visible={editorOpen}
        vehicle={vehicle}
        uid={uid}
        boundPileMac={boundPileMac}
        hasModelKey={hasModelKey}
        initialTask={editorTask}
        initialTemplateId={editorTemplateId}
        onClose={() => setEditorOpen(false)}
        onSaved={handleSaved}
        onOpenConfig={() => {
          setEditorOpen(false);
          onOpenConfig();
        }}
        onGoControl={() => {
          setEditorOpen(false);
          onGoControl();
        }}
      />
      <ScheduleLogsSheet
        visible={logsOpen}
        refreshSignal={logsRefreshSeq}
        onClose={() => setLogsOpen(false)}
        onChanged={reload}
      />
      <ScheduleSecuritySheet
        visible={securityOpen}
        onClose={() => setSecurityOpen(false)}
        onChanged={reload}
      />
    </View>
  );
}
