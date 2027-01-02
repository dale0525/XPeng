/**
 * 安全与外部连招抽屉（终审设计 S5）。
 *
 * - 三档高敏动作后台执行策略：禁止（默认）/ 在固定规则中允许 / 全都允许（高风险）；
 * - 从「禁止」切到任一允许档必须弹暖琥珀二次确认；取消/保持禁止一律还原为 deny；
 * - 外部触发总开关、掩码口令复制/重置；
 * - 澎湃连招 / Tasker 模板一键复制（URI 含真实口令，展示时脱敏）。
 */
import { useEffect, useState } from 'react';
import type * as React from 'react';
import {
  Clipboard,
  Modal,
  Pressable,
  ScrollView,
  Text,
  ToastAndroid,
  View,
} from 'react-native';
import type { SchedulePolicy, ScheduleTask } from '@xpeng/protocol/src/schedule-contracts';
import { SheetShell } from '../components';
import { Icon } from '../icons';
import { useScheme } from '../../core/theme';
import {
  getExternalTriggerConfig,
  getSchedulePolicy,
  listScheduleTasks,
  rotateExternalTriggerToken,
  setExternalTriggerConfig,
  setSchedulePolicy,
  type ScheduleExternalTriggerConfig,
} from '../../core/schedule-store';
import { scheduleTheme } from '../schedule/schedule-theme';
import {
  POLICY_OPTIONS,
  buildExternalTriggerTemplate,
  buildShortcutTemplates,
  cancelPolicyChange,
  confirmPolicyChange,
  maskExternalToken,
  requestPolicyChange,
} from '../schedule/schedule-ui-model';

function toast(message: string): void {
  try {
    ToastAndroid.show(message, ToastAndroid.SHORT);
  } catch {
    // 非 Android 环境静默降级
  }
}

const SENSITIVE_ACTIONS = [
  '解锁车门',
  '电动尾门',
  '降窗',
  '寻车鸣笛',
  '临时停车',
  '远程启动',
];

export interface ScheduleSecuritySheetProps {
  visible: boolean;
  onClose: () => void;
  onChanged?: () => void | Promise<void>;
}

export function ScheduleSecuritySheet({
  visible,
  onClose,
  onChanged,
}: ScheduleSecuritySheetProps): React.JSX.Element {
  const scheme = useScheme();
  const theme = scheduleTheme(scheme);
  const [policy, setPolicy] = useState<SchedulePolicy>('deny');
  const [pendingPolicy, setPendingPolicy] = useState<Exclude<SchedulePolicy, 'deny'> | null>(null);
  const [savingPolicy, setSavingPolicy] = useState(false);
  const [config, setConfig] = useState<ScheduleExternalTriggerConfig>({ enabled: false, token: '' });
  const [tasks, setTasks] = useState<ScheduleTask[]>([]);
  const [busy, setBusy] = useState(false);
  const [errorText, setErrorText] = useState<string | null>(null);

  useEffect(() => {
    if (!visible) return;
    let cancelled = false;
    setPendingPolicy(null);
    setErrorText(null);
    Promise.all([getSchedulePolicy(), getExternalTriggerConfig(), listScheduleTasks()])
      .then(([nextPolicy, nextConfig, nextTasks]) => {
        if (cancelled) return;
        setPolicy(nextPolicy);
        setConfig(nextConfig);
        setTasks(nextTasks);
      })
      .catch((error) => {
        if (!cancelled) setErrorText(error instanceof Error ? error.message : '读取安全配置失败');
      });
    return () => {
      cancelled = true;
    };
  }, [visible]);

  const selectPolicy = async (next: SchedulePolicy): Promise<void> => {
    if (savingPolicy) return;
    const decision = requestPolicyChange(policy, next);
    if (decision.kind === 'confirm') {
      setPendingPolicy(decision.to);
      return;
    }
    setSavingPolicy(true);
    try {
      const saved = await setSchedulePolicy(decision.policy);
      setPolicy(saved);
      setErrorText(null);
      await onChanged?.();
    } catch (error) {
      setErrorText(error instanceof Error ? error.message : '保存安全策略失败');
    } finally {
      setSavingPolicy(false);
    }
  };

  const confirmAllow = async (): Promise<void> => {
    if (!pendingPolicy || savingPolicy) return;
    setSavingPolicy(true);
    try {
      const target = confirmPolicyChange(pendingPolicy);
      const saved = await setSchedulePolicy(target);
      setPolicy(saved);
      setPendingPolicy(null);
      setErrorText(null);
      await onChanged?.();
      toast('已更新高敏动作后台执行策略');
    } catch (error) {
      setErrorText(error instanceof Error ? error.message : '保存安全策略失败');
    } finally {
      setSavingPolicy(false);
    }
  };

  const cancelAllow = async (): Promise<void> => {
    const restored = cancelPolicyChange();
    setPendingPolicy(null);
    setPolicy(restored);
    try {
      await setSchedulePolicy(restored);
      await onChanged?.();
    } catch (error) {
      setErrorText(error instanceof Error ? error.message : '还原安全策略失败');
    }
  };

  const toggleExternal = async (next: boolean): Promise<void> => {
    if (busy) return;
    setBusy(true);
    try {
      const saved = await setExternalTriggerConfig({ enabled: next });
      setConfig(saved);
      setErrorText(null);
      await onChanged?.();
    } catch (error) {
      setErrorText(error instanceof Error ? error.message : '更新外部触发开关失败');
    } finally {
      setBusy(false);
    }
  };

  const copyToken = (): void => {
    if (!config.token) {
      toast('尚未生成口令，请先开启外部触发或重置口令');
      return;
    }
    Clipboard.setString(config.token);
    toast('已复制安全调用口令');
  };

  const resetToken = async (): Promise<void> => {
    if (busy) return;
    setBusy(true);
    try {
      const saved = await rotateExternalTriggerToken();
      setConfig(saved);
      setErrorText(null);
      toast('口令已重置，旧口令立即失效');
      await onChanged?.();
    } catch (error) {
      setErrorText(error instanceof Error ? error.message : '重置口令失败');
    } finally {
      setBusy(false);
    }
  };

  const templateTask = tasks.find((task) => task.externalTriggerEnabled) ?? null;
  const shortcutTemplates = templateTask
    ? buildShortcutTemplates(templateTask.id, config.token || '')
    : [];

  const copyShortcut = (payload: string): void => {
    if (!config.token) {
      toast('请先开启外部触发生成口令');
      return;
    }
    Clipboard.setString(payload);
    toast('已复制连招模板 URI');
  };

  const pendingTitle = pendingPolicy === 'all' ? '全都允许（高风险）' : '在固定规则中允许';
  const displayTemplate = templateTask
    ? buildExternalTriggerTemplate(templateTask.id, maskExternalToken(config.token))
    : 'xpeng://schedule/trigger?taskId=<任务ID>&token=<口令>';

  return (
    <>
      <SheetShell
        visible={visible}
        onClose={onClose}
        title="安全与外部连招"
        height="90%"
        largeCloseTarget
        surfaceColor={theme.canvas}>
        <ScrollView
          className="flex-1"
          contentContainerClassName="px-4 py-4 gap-4"
          showsVerticalScrollIndicator={false}>
          {errorText ? (
            <View
              className="rounded-md px-3 py-2"
              style={{ backgroundColor: theme.errorBg, borderWidth: 1, borderColor: theme.errorText }}>
              <Text className="text-[11px] font-label" style={{ color: theme.errorText }}>
                {errorText}
              </Text>
            </View>
          ) : null}

          <View className="gap-2">
            <View className="flex-row items-center justify-between">
              <Text className="text-[11px] font-label" style={{ color: theme.accentInk }}>
                01 // 高敏动作后台执行策略
              </Text>
              <Text className="text-[10px] font-label" style={{ color: theme.textMuted }}>
                SAFETY_LOCK
              </Text>
            </View>
            <View
              className="rounded-md px-3 py-2.5 flex-row items-start gap-2"
              style={{ backgroundColor: theme.card, borderWidth: 1, borderColor: theme.hairline }}>
              <Text className="text-[16px] font-icon" style={{ color: theme.textMuted }}>
                {Icon.shield}
              </Text>
              <Text className="flex-1 text-[11px] font-body" style={{ color: theme.textMuted }}>
                高敏动作包括：{SENSITIVE_ACTIONS.join('、')}。默认禁止后台自动执行；即使允许，每次执行仍需一次性授权，切车/登出立即失效。
              </Text>
            </View>
            <View className="gap-2">
              {POLICY_OPTIONS.map((option) => {
                const selected = policy === option.policy;
                return (
                  <Pressable
                    key={option.policy}
                    testID={`schedule-policy-${option.policy}`}
                    onPress={() => void selectPolicy(option.policy)}
                    disabled={savingPolicy}
                    accessibilityRole="radio"
                    accessibilityState={{ selected, checked: selected }}
                    accessibilityLabel={option.title}
                    className="min-h-[64px] flex-row items-center gap-3 rounded-lg px-3 py-2.5"
                    style={{
                      backgroundColor: theme.card,
                      borderWidth: selected ? 2 : 1,
                      borderColor: selected
                        ? option.highRisk
                          ? theme.amberBorder
                          : theme.accent
                        : theme.hairline,
                      opacity: savingPolicy ? 0.6 : 1,
                    }}>
                    <View
                      className="w-6 h-6 rounded-full items-center justify-center"
                      style={{ borderWidth: 2, borderColor: selected ? theme.accent : theme.textMuted }}>
                      {selected ? (
                        <View
                          className="w-3 h-3 rounded-full"
                          style={{ backgroundColor: theme.accent }}
                        />
                      ) : null}
                    </View>
                    <View className="flex-1 min-w-0">
                      <View className="flex-row items-center gap-2">
                        <Text className="text-[14px] font-body font-semibold" style={{ color: theme.text }}>
                          {option.title}
                        </Text>
                        {option.highRisk ? (
                          <View
                            className="rounded px-1.5 py-0.5"
                            style={{ backgroundColor: theme.amberBg, borderWidth: 1, borderColor: theme.amberBorder }}>
                            <Text className="text-[10px] font-label" style={{ color: theme.amberText }}>
                              高风险
                            </Text>
                          </View>
                        ) : null}
                      </View>
                      <Text
                        className="text-[11px] font-body"
                        style={{ color: theme.textMuted }}
                        numberOfLines={2}
                        ellipsizeMode="tail">
                        {option.description}
                      </Text>
                    </View>
                  </Pressable>
                );
              })}
            </View>
          </View>

          <View className="gap-2">
            <View className="flex-row items-center justify-between">
              <Text className="text-[11px] font-label" style={{ color: theme.accentInk }}>
                02 // 外部连招触发
              </Text>
              <Text className="text-[10px] font-label" style={{ color: theme.textMuted }}>
                DEEP_LINK
              </Text>
            </View>
            <View
              className="rounded-lg p-3 gap-3"
              style={{ backgroundColor: theme.card, borderWidth: 1, borderColor: theme.hairline }}>
              <View className="flex-row items-center justify-between gap-2">
                <View className="flex-1">
                  <Text className="text-[13px] font-body font-semibold" style={{ color: theme.text }}>
                    允许外部连招触发
                  </Text>
                  <Text className="text-[11px] font-label" style={{ color: theme.textMuted }}>
                    仅接受带正确安全口令的 xpeng://schedule/trigger 深链
                  </Text>
                </View>
                <Pressable
                  testID="schedule-external-toggle"
                  onPress={() => void toggleExternal(!config.enabled)}
                  disabled={busy}
                  accessibilityRole="switch"
                  accessibilityState={{ checked: config.enabled }}
                  accessibilityLabel="外部触发总开关"
                  className="min-w-[48px] min-h-[48px] items-center justify-center">
                  <View
                    className="w-12 h-7 rounded-full p-0.5 flex-row items-center"
                    style={{
                      backgroundColor: config.enabled ? theme.switchOnBg : theme.switchOffBg,
                      borderWidth: 1,
                      borderColor: theme.hairline,
                      justifyContent: config.enabled ? 'flex-end' : 'flex-start',
                    }}>
                    <View
                      className="w-5 h-5 rounded-full"
                      style={{
                        backgroundColor: config.enabled ? theme.switchOnThumb : theme.switchOffThumb,
                      }}
                    />
                  </View>
                </Pressable>
              </View>
              <View className="flex-row items-center gap-2">
                <View className="flex-1 rounded-md px-3 py-2" style={{ backgroundColor: theme.inputBg }}>
                  <Text className="text-[10px] font-label" style={{ color: theme.textMuted }}>
                    安全调用口令（已脱敏）
                  </Text>
                  <Text
                    className="text-[12px] font-label tabular-nums"
                    style={{ color: theme.text }}
                    numberOfLines={1}>
                    {maskExternalToken(config.token)}
                  </Text>
                </View>
                <Pressable
                  testID="schedule-token-copy"
                  onPress={copyToken}
                  accessibilityRole="button"
                  accessibilityLabel="复制口令"
                  className="min-w-[48px] min-h-[48px] px-2.5 items-center justify-center rounded-md"
                  style={{ backgroundColor: theme.cardAlt, borderWidth: 1, borderColor: theme.hairline }}>
                  <Text className="text-[12px] font-label font-semibold" style={{ color: theme.text }}>
                    复制
                  </Text>
                </Pressable>
                <Pressable
                  testID="schedule-token-reset"
                  onPress={() => void resetToken()}
                  disabled={busy}
                  accessibilityRole="button"
                  accessibilityLabel="重置口令"
                  className="min-w-[48px] min-h-[48px] px-2.5 items-center justify-center rounded-md"
                  style={{
                    backgroundColor: theme.cardAlt,
                    borderWidth: 1,
                    borderColor: theme.hairline,
                    opacity: busy ? 0.6 : 1,
                  }}>
                  <Text className="text-[12px] font-label font-semibold" style={{ color: theme.text }}>
                    重置
                  </Text>
                </Pressable>
              </View>
              <Text
                className="text-[11px] font-label"
                style={{ color: theme.textMuted }}
                numberOfLines={2}
                ellipsizeMode="tail">
                {displayTemplate}
              </Text>
            </View>
          </View>

          <View className="gap-2">
            <View className="flex-row items-center justify-between">
              <Text className="text-[11px] font-label" style={{ color: theme.accentInk }}>
                03 // 连招模板一键复制
              </Text>
              <Text className="text-[10px] font-label" style={{ color: theme.textMuted }}>
                SHORTCUTS
              </Text>
            </View>
            {!templateTask ? (
              <View
                className="rounded-md px-3 py-2.5"
                style={{ backgroundColor: theme.card, borderWidth: 1, borderColor: theme.hairline }}>
                <Text className="text-[11px] font-body" style={{ color: theme.textMuted }}>
                  当前没有开启「支持外部连招触发」的定时任务；请先到定时任务列表编辑任务并开启外部触发，这里会生成对应 URI 模板。
                </Text>
              </View>
            ) : !config.token ? (
              <View
                className="rounded-md px-3 py-2.5"
                style={{ backgroundColor: theme.amberBg, borderWidth: 1, borderColor: theme.amberBorder }}>
                <Text className="text-[11px] font-body" style={{ color: theme.amberText }}>
                  尚未生成安全口令；请先开启外部触发总开关或重置口令后再复制连招模板。
                </Text>
              </View>
            ) : (
              shortcutTemplates.map((template) => (
                <View
                  key={template.id}
                  className="rounded-lg p-3 gap-2"
                  style={{ backgroundColor: theme.card, borderWidth: 1, borderColor: theme.hairline }}>
                  <View className="flex-row items-start justify-between gap-2">
                    <View className="flex-1 min-w-0">
                      <Text className="text-[13px] font-body font-semibold" style={{ color: theme.text }}>
                        {template.title}
                      </Text>
                      <Text
                        className="text-[11px] font-label"
                        style={{ color: theme.textMuted }}
                        numberOfLines={2}
                        ellipsizeMode="tail">
                        {template.description}
                      </Text>
                    </View>
                    <Pressable
                      testID={`schedule-shortcut-copy-${template.id}`}
                      onPress={() => copyShortcut(template.payload)}
                      accessibilityRole="button"
                      accessibilityLabel={`复制${template.title}模板`}
                      className="min-h-[48px] px-3 items-center justify-center rounded-md"
                      style={{ backgroundColor: theme.selectedBg }}>
                      <Text className="text-[11px] font-label font-semibold" style={{ color: theme.selectedText }}>
                        复制
                      </Text>
                    </Pressable>
                  </View>
                  <Text
                    className="text-[10px] font-label"
                    style={{ color: theme.textMuted }}
                    numberOfLines={2}
                    ellipsizeMode="middle">
                    {`xpeng://schedule/trigger?taskId=${encodeURIComponent(templateTask.id)}&token=${maskExternalToken(config.token)}`}
                  </Text>
                </View>
              ))
            )}
          </View>
        </ScrollView>
      </SheetShell>

      <Modal
        visible={pendingPolicy !== null}
        transparent
        animationType="fade"
        onRequestClose={() => void cancelAllow()}>
        <View
          className="flex-1 items-center justify-center px-6"
          style={{ backgroundColor: theme.overlay }}>
          <View
            testID="schedule-policy-confirm"
            className="w-full rounded-xl p-4 gap-3"
            style={{
              backgroundColor: theme.amberBg,
              borderWidth: 2,
              borderColor: theme.amberBorder,
            }}>
            <View className="flex-row items-center gap-2">
              <Text className="text-[20px] font-icon" style={{ color: theme.amberText }}>
                {Icon.gpp_maybe}
              </Text>
              <Text className="flex-1 text-[16px] font-body font-bold" style={{ color: theme.amberText }}>
                {`开启「${pendingTitle}」？`}
              </Text>
            </View>
            <Text className="text-[12px] font-body" style={{ color: theme.amberText }}>
              {pendingPolicy === 'all'
                ? '高风险：固定规则与 AI 助手都可能在后台自动执行解锁车门、尾门、降窗、鸣笛、临停与远程启动。请确认你理解并接受该风险。'
                : '允许后，你手动编排的固定规则可在后台自动执行高敏动作；AI 助手仍被严格禁止。'}
            </Text>
            <View className="flex-row gap-2.5 pt-1">
              <Pressable
                testID="schedule-policy-confirm-cancel"
                onPress={() => void cancelAllow()}
                accessibilityRole="button"
                accessibilityLabel="取消并保持禁止"
                className="flex-1 min-h-[48px] items-center justify-center rounded-md"
                style={{ backgroundColor: theme.amberBg, borderWidth: 1, borderColor: theme.amberBorder }}>
                <Text className="text-[13px] font-label font-semibold" style={{ color: theme.amberText }}>
                  取消并保持禁止
                </Text>
              </Pressable>
              <Pressable
                testID="schedule-policy-confirm-allow"
                onPress={() => void confirmAllow()}
                disabled={savingPolicy}
                accessibilityRole="button"
                accessibilityLabel="确认开启"
                className="flex-1 min-h-[48px] items-center justify-center rounded-md"
                style={{ backgroundColor: theme.amberPrimaryBg, opacity: savingPolicy ? 0.6 : 1 }}>
                <Text className="text-[13px] font-label font-bold" style={{ color: theme.amberPrimaryText }}>
                  {savingPolicy ? '保存中…' : '确认开启'}
                </Text>
              </Pressable>
            </View>
          </View>
        </View>
      </Modal>
    </>
  );
}
