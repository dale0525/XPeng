/**
 * 定时任务执行记录抽屉（终审设计 S4）。
 *
 * - 5 个等宽 `flex-1` 筛选胶囊（全部 / 成功 / 已跳过 / 待确认 / 失败），390px 不截断；
 * - 跳过原因、中文车辆拒因、AI 决策摘要与建议、耗时/时间 `tabular-nums`；
 * - 清空全部记录前弹暖琥珀确认框，取消/确认均为 ≥48dp 热区。
 */
import { useEffect, useMemo, useRef, useState } from 'react';
import type * as React from 'react';
import { Modal, Pressable, ScrollView, Text, View } from 'react-native';
import type { ScheduleRunLog } from '@xpeng/protocol/src/schedule-contracts';
import { SheetShell } from '../components';
import { Icon } from '../icons';
import { useScheme } from '../../core/theme';
import { clearScheduleLogs, listScheduleLogs } from '../../core/schedule-store';
import { scheduleTheme } from '../schedule/schedule-theme';
import {
  LOG_FILTER_OPTIONS,
  filterScheduleLogs,
  formatDurationMs,
  formatLogTime,
  formatRunStatusLabel,
  logSummaryText,
  suggestFailureAdvice,
  type LogFilterKey,
} from '../schedule/schedule-ui-model';

function statusColors(
  theme: ReturnType<typeof scheduleTheme>,
  status: ScheduleRunLog['status'],
): { bg: string; text: string } {
  if (status === 'success') return { bg: theme.successBg, text: theme.successText };
  if (status === 'skipped') return { bg: theme.skippedBg, text: theme.skippedText };
  if (status === 'needs_confirmation') return { bg: theme.amberBg, text: theme.amberText };
  return { bg: theme.errorBg, text: theme.errorText };
}

export interface ScheduleLogsSheetProps {
  visible: boolean;
  onClose: () => void;
  onChanged?: () => void | Promise<void>;
  /** 外部确认执行后递增，触发记录列表重新加载。 */
  refreshSignal?: number;
}

export function ScheduleLogsSheet({
  visible,
  onClose,
  onChanged,
  refreshSignal = 0,
}: ScheduleLogsSheetProps): React.JSX.Element {
  const scheme = useScheme();
  const theme = scheduleTheme(scheme);
  const [logs, setLogs] = useState<ScheduleRunLog[]>([]);
  const [filter, setFilter] = useState<LogFilterKey>('all');
  const [loading, setLoading] = useState(false);
  const [confirmClear, setConfirmClear] = useState(false);
  const [clearing, setClearing] = useState(false);
  const [errorText, setErrorText] = useState<string | null>(null);
  const reloadSeqRef = useRef(0);

  const reload = async (): Promise<void> => {
    const seq = ++reloadSeqRef.current;
    setLoading(true);
    try {
      const next = await listScheduleLogs();
      if (seq !== reloadSeqRef.current) return;
      setLogs([...next].sort((a, b) => b.createdAt - a.createdAt));
      setErrorText(null);
    } catch (error) {
      if (seq !== reloadSeqRef.current) return;
      setErrorText(error instanceof Error ? error.message : '读取执行记录失败');
    } finally {
      if (seq === reloadSeqRef.current) setLoading(false);
    }
  };

  useEffect(() => {
    if (!visible) {
      reloadSeqRef.current += 1;
      return;
    }
    setConfirmClear(false);
    setErrorText(null);
    void reload();
    return () => {
      reloadSeqRef.current += 1;
    };
  }, [visible, refreshSignal]);

  const filtered = useMemo(() => filterScheduleLogs(logs, filter), [logs, filter]);

  const doClear = async (): Promise<void> => {
    if (clearing) return;
    setClearing(true);
    try {
      await clearScheduleLogs();
      setConfirmClear(false);
      await reload();
      await onChanged?.();
    } catch (error) {
      setErrorText(error instanceof Error ? error.message : '清空执行记录失败');
    } finally {
      setClearing(false);
    }
  };

  return (
    <>
      <SheetShell
        visible={visible}
        onClose={() => {
          if (clearing) return;
          onClose();
        }}
        title="执行记录"
        height="88%"
        largeCloseTarget
        surfaceColor={theme.canvas}
        right={
          <Pressable
            onPress={() => setConfirmClear(true)}
            disabled={logs.length === 0 || clearing}
            accessibilityRole="button"
            accessibilityLabel="清空执行记录"
            className="min-h-[48px] px-3 items-center justify-center rounded-md"
            style={{
              borderWidth: 1,
              borderColor: theme.hairline,
              backgroundColor: theme.cardAlt,
              opacity: logs.length === 0 ? 0.45 : 1,
            }}>
            <Text className="text-[12px] font-label" style={{ color: theme.text }}>
              清空
            </Text>
          </Pressable>
        }>
        <View className="flex-1">
          <View
            className="flex-row items-center gap-1 px-4 pt-3 pb-2"
            style={{ borderBottomWidth: 1, borderBottomColor: theme.hairline }}>
            {LOG_FILTER_OPTIONS.map((option) => {
              const active = filter === option.key;
              return (
                <Pressable
                  key={option.key}
                  testID={`schedule-logs-filter-${option.key}`}
                  onPress={() => setFilter(option.key)}
                  accessibilityRole="button"
                  accessibilityLabel={`筛选 ${option.label}`}
                  accessibilityState={{ selected: active }}
                  className="flex-1 min-h-[48px] items-center justify-center rounded-md px-1"
                  style={{
                    backgroundColor: active ? theme.selectedBg : theme.cardAlt,
                    borderWidth: 1,
                    borderColor: active ? theme.accent : theme.hairline,
                  }}>
                  <Text
                    className="text-[12px] font-label"
                    style={{ color: active ? theme.selectedText : theme.text }}
                    numberOfLines={1}>
                    {option.label}
                  </Text>
                </Pressable>
              );
            })}
          </View>

          {errorText ? (
            <View
              className="mx-4 mt-3 rounded-md px-3 py-2"
              style={{ backgroundColor: theme.errorBg, borderWidth: 1, borderColor: theme.errorText }}>
              <Text className="text-[11px] font-label" style={{ color: theme.errorText }}>
                {errorText}
              </Text>
            </View>
          ) : null}

          {filtered.length === 0 ? (
            <View className="flex-1 items-center justify-center px-6 gap-3">
              <Text className="text-[36px] font-icon" style={{ color: theme.textMuted }}>
                {Icon.history}
              </Text>
              <Text className="text-[14px] font-body" style={{ color: theme.text }}>
                {loading ? '正在读取执行记录…' : '暂无相关执行记录'}
              </Text>
              <Text className="text-[11px] font-label text-center" style={{ color: theme.textMuted }}>
                执行记录仅保留最近 7 天，最多 200 条；敏感字段已脱敏
              </Text>
            </View>
          ) : (
            <ScrollView
              className="flex-1"
              contentContainerClassName="px-4 py-3 gap-3"
              showsVerticalScrollIndicator={false}>
              {filtered.map((log) => {
                const colors = statusColors(theme, log.status);
                const advice = suggestFailureAdvice(log);
                const isAgent = log.mode === 'agent';
                return (
                  <View
                    key={log.id}
                    testID={`schedule-log-${log.id}`}
                    className="rounded-lg p-3 gap-2"
                    style={{
                      backgroundColor: theme.card,
                      borderWidth: 1,
                      borderColor: theme.hairline,
                    }}>
                    <View className="flex-row items-start justify-between gap-2">
                      <View className="flex-1 min-w-0">
                        <Text
                          className="text-[14px] font-body font-semibold"
                          style={{ color: theme.text }}
                          numberOfLines={2}
                          ellipsizeMode="tail">
                          {log.taskTitle || '未命名定时任务'}
                        </Text>
                        <Text
                          className="text-[11px] font-label tabular-nums"
                          style={{ color: theme.textMuted }}>
                          {`${formatLogTime(log.createdAt)} · ${formatDurationMs(log.durationMs)}`}
                        </Text>
                      </View>
                      <View
                        className="rounded px-2 py-1"
                        style={{ backgroundColor: colors.bg }}>
                        <Text className="text-[11px] font-label font-semibold tabular-nums" style={{ color: colors.text }}>
                          {formatRunStatusLabel(log.status)}
                        </Text>
                      </View>
                    </View>

                    {isAgent ? (
                      <Text
                        className="text-[11px] font-label"
                        style={{ color: theme.accentInk }}>
                        AI 助手任务 · 摘要
                      </Text>
                    ) : null}
                    <Text
                      className="text-[12px] font-body"
                      style={{ color: log.status === 'failed' ? theme.errorText : theme.text }}
                      numberOfLines={2}
                      ellipsizeMode="tail">
                      {logSummaryText(log)}
                    </Text>

                    {log.steps.length > 0 ? (
                      <View className="gap-1">
                        {log.steps.slice(0, 6).map((step, index) => (
                          <Text
                            key={`${log.id}-step-${index}`}
                            className="text-[11px] font-label"
                            style={{
                              color:
                                step.status === 'failed'
                                  ? theme.errorText
                                  : step.status === 'skipped'
                                    ? theme.textMuted
                                    : theme.text,
                            }}
                            numberOfLines={2}
                            ellipsizeMode="tail">
                            {`${step.status === 'success' ? '✓' : step.status === 'failed' ? '✗' : '—'} ${step.commandId}${
                              step.detail ? ` · ${step.detail}` : ''
                            }`}
                          </Text>
                        ))}
                      </View>
                    ) : null}

                    {log.pendingAction ? (
                      <Text
                        className="text-[11px] font-label"
                        style={{ color: theme.amberText }}
                        numberOfLines={2}
                        ellipsizeMode="tail">
                        {`待确认动作：${log.pendingAction}`}
                      </Text>
                    ) : null}

                    {advice ? (
                      <View
                        className="rounded-md px-2.5 py-2"
                        style={{ backgroundColor: theme.amberBg, borderWidth: 1, borderColor: theme.amberBorder }}>
                        <Text
                          className="text-[11px] font-label"
                          style={{ color: theme.amberText }}
                          numberOfLines={2}
                          ellipsizeMode="tail">
                          {advice}
                        </Text>
                      </View>
                    ) : null}
                  </View>
                );
              })}
            </ScrollView>
          )}
        </View>
      </SheetShell>

      <Modal
        visible={confirmClear}
        transparent
        animationType="fade"
        onRequestClose={() => {
          if (!clearing) setConfirmClear(false);
        }}>
        <View
          className="flex-1 items-center justify-center px-6"
          style={{ backgroundColor: theme.overlay }}>
          <View
            className="w-full rounded-xl p-4 gap-3"
            style={{
              backgroundColor: theme.amberBg,
              borderWidth: 2,
              borderColor: theme.amberBorder,
            }}>
            <Text className="text-[16px] font-body font-bold" style={{ color: theme.amberText }}>
              清空全部执行记录？
            </Text>
            <Text className="text-[12px] font-body" style={{ color: theme.amberText }}>
              清空后不可恢复，将删除最近 7 天的全部成功、已跳过、待确认与失败记录；不会删除定时任务本身。
            </Text>
            <View className="flex-row gap-2.5 pt-1">
              <Pressable
                testID="schedule-logs-clear-cancel"
                onPress={() => {
                  if (!clearing) setConfirmClear(false);
                }}
                disabled={clearing}
                accessibilityRole="button"
                accessibilityLabel="取消清空"
                className="flex-1 min-h-[48px] items-center justify-center rounded-md"
                style={{ backgroundColor: theme.amberBg, borderWidth: 1, borderColor: theme.amberBorder }}>
                <Text className="text-[13px] font-label font-semibold" style={{ color: theme.amberText }}>
                  取消
                </Text>
              </Pressable>
              <Pressable
                testID="schedule-logs-clear-confirm"
                onPress={() => void doClear()}
                disabled={clearing}
                accessibilityRole="button"
                accessibilityLabel="确认清空"
                className="flex-1 min-h-[48px] items-center justify-center rounded-md"
                style={{ backgroundColor: theme.amberPrimaryBg, opacity: clearing ? 0.6 : 1 }}>
                <Text className="text-[13px] font-label font-bold" style={{ color: theme.amberPrimaryText }}>
                  {clearing ? '清空中…' : '确认清空'}
                </Text>
              </Pressable>
            </View>
          </View>
        </View>
      </Modal>
    </>
  );
}
