/**
 * 电动尾门二次确认抽屉（云端尾门路径）。
 *
 * 开/关都是会改变车辆物理状态的写操作，主 App（车控页 / 车身控制页 / 桌面组件拉起）统一走这里
 * 二次确认，不再一点即发。确认后按 `status.instant.door.trunk_ajar_st` 当前方向下发
 * `trunk.open` / `trunk.close`。
 *
 * 交互契约：
 * - `pending` 只表示「本次提交请求在途」（`submitting`）；取消键与右上角关闭键始终可用，
 *   绝不因为 55 秒回读窗口把抽屉锁死。
 * - 确认后不立即关闭：保持打开展示 `runner.feedback`（已确认生效 / 被拒 / 55 秒未检测到变化），
 *   直到状态结算或用户主动关闭；用户关闭后由共享 runner store 在车控页 / 车身页继续体现状态。
 */
import type * as React from 'react';
import { useState } from 'react';
import { ScrollView, Text, View } from 'react-native';
import type { Vehicle, VehicleStatus } from '@xpeng/protocol/src/vehicles';
import { FeedbackBar, Keycap, SheetShell, SpinnerIcon } from '../components';
import { usePalette } from '../../core/theme';
import { useCommandRunner } from '../command-runner';

const AWAITING_CONFIRM_TEXT = '已下发·待确认（最长约 55 秒回读确认）';

export function TrunkConfirmSheet({
  visible,
  vehicle,
  status,
  onClose,
}: {
  visible: boolean;
  vehicle: Vehicle;
  status: VehicleStatus | null;
  onClose: () => void;
}): React.JSX.Element {
  const runner = useCommandRunner(vehicle);
  const palette = usePalette();
  const [submitting, setSubmitting] = useState(false);

  const trunkOpen = (status?.instant?.door?.trunk_ajar_st ?? 0) > 0;
  const commandId = trunkOpen ? 'trunk.close' : 'trunk.open';
  // pending 只代表「本次提交在途」：取消键 / 关闭键永远不被它禁用。
  const pending = submitting;
  // 已下发但回读尚未匹配（最长 55 秒窗口）：保持抽屉打开并展示待确认说明。
  const awaitingConfirm = runner.stateOf(commandId) === 'pending';
  const actionLabel = trunkOpen ? '关闭' : '开启';

  const confirm = async () => {
    if (pending) return;
    setSubmitting(true);
    try {
      // 不立即关闭抽屉：留在原地展示反馈，结算后由用户主动关闭。
      await runner.runId(commandId);
    } finally {
      setSubmitting(false);
    }
  };

  const feedback = pending
    ? { kind: 'idle' as const, text: '正在下发尾门指令…' }
    : awaitingConfirm
      ? { kind: 'idle' as const, text: AWAITING_CONFIRM_TEXT }
      : runner.feedback
        ? { kind: runner.feedback.kind, text: `指令反馈：${runner.feedback.text}` }
        : { kind: 'idle' as const, text: '确认后将下发尾门指令' };

  return (
    <SheetShell
      visible={visible}
      onClose={onClose}
      title="电动尾门"
      height="42%"
      footer={
        <FeedbackBar
          kind={feedback.kind}
          text={feedback.text}
          onDismiss={runner.feedback ? () => runner.dismissFeedback(runner.feedback?.id) : undefined}
        />
      }>
      {/* 失败提示固定 3 行后 footer 会变高：抽屉只有 42% 高，children 必须可滚动，
          否则矮屏 + 失败态会把「确认/取消」按钮挤出可视区。 */}
      <ScrollView
        className="flex-1"
        contentContainerClassName="px-4 py-5 gap-4"
        showsVerticalScrollIndicator={false}>
        <Text className="text-[15px] font-body text-on-surface">
          {`确认${actionLabel}尾门？`}
        </Text>
        <Text className="text-[12px] font-label text-on-surface-variant">
          尾门开合会移动车体部件，请确认车辆周围无障碍物与人员。
        </Text>
        <View className="flex-row gap-2.5 pt-1">
          <Keycap
            onPress={onClose}
            accessibilityLabel="取消"
            className="flex-1 min-h-[48px] items-center justify-center rounded-lg bg-surface-container-low"
            radius={8}>
            <Text className="text-[14px] font-body font-semibold text-on-surface">取消</Text>
          </Keycap>
          <Keycap
            testID="trunk-confirm-submit"
            onPress={() => void confirm()}
            disabled={pending}
            accessibilityLabel={`确认${actionLabel}尾门`}
            className="flex-1 min-h-[48px] items-center justify-center rounded-lg"
            radius={8}
            style={{ backgroundColor: palette.primary }}>
            {pending ? (
              <SpinnerIcon size={18} color={palette['on-primary']} />
            ) : (
              <Text className="text-[14px] font-body font-semibold text-on-primary">
                {`确认${actionLabel}`}
              </Text>
            )}
          </Keycap>
        </View>
      </ScrollView>
    </SheetShell>
  );
}
