/**
 * 安全敏感操作确认卡（Issue #37）。
 *
 * 严格消费 `#35` 冻结的 `PendingConfirmation`：60s TTL、一次性确认。本组件只负责把
 * 「待确认 → 执行中 / 已取消 / 已过期」的状态流转画出来，真正的签发/消费由引擎（#36）
 * 经 `AiController.confirmPending` 完成。
 *
 * P0-2 加固：
 * - `actionLockRef` 同步防双击；点击前用 `Date.now()` 实时复检票据是否过期；
 * - 初始相位按剩余秒数判定（已过期直接进 expired，不闪可点态）；
 * - 监听 `AppState` active 立即重算倒计时（RN 定时器后台会挂起）；
 * - 归零时经 `onExpire` 通知父组件解除控制器的 `awaiting_confirmation`；
 * - 执行中若长时间未回落（控制器未清空挂起态），自动解锁回「待确认」避免永久卡死。
 *
 * 视觉：暖琥珀警示容器（复用 `--c-warning*` 语义 Token，明暗双主题自适应），零硬编码
 * hex、零动态 className、零渐变阴影。
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { AppState, Pressable, Text, View } from 'react-native';
import type { PendingConfirmation } from '@xpeng/protocol/src/ai-contracts';
import { usePalette } from '../core/theme';
import { Icon } from './icons';
import { SpinnerIcon } from './atoms';

type ConfirmPhase = 'pending' | 'executing' | 'cancelled' | 'expired';

/** 60s 有效期剩余秒数（向上取整，最小 0）。 */
function remainingSeconds(expiresAt: number): number {
  return Math.max(0, Math.ceil((expiresAt - Date.now()) / 1000));
}

/** 执行态兜底解锁时长：超过仍未卸载（控制器没清挂起态）就回落到待确认。 */
const EXECUTING_FALLBACK_MS = 9000;

export function AiConfirmCard({
  pending,
  onConfirm,
  onCancel,
  onExpire,
}: {
  pending: PendingConfirmation;
  onConfirm: () => void;
  onCancel: () => void;
  /** 倒计时归零时通知父组件（用于解除控制器的 awaiting_confirmation 并记录历史回落态）。 */
  onExpire?: () => void;
}): React.JSX.Element {
  const palette = usePalette();
  const [phase, setPhase] = useState<ConfirmPhase>(() =>
    remainingSeconds(pending.expiresAt) <= 0 ? 'expired' : 'pending',
  );
  const [seconds, setSeconds] = useState<number>(() => remainingSeconds(pending.expiresAt));
  const actionLockRef = useRef(false);
  const expiredNotifiedRef = useRef(false);

  const notifyExpire = useCallback((): void => {
    if (expiredNotifiedRef.current) return;
    expiredNotifiedRef.current = true;
    onExpire?.();
  }, [onExpire]);

  // 初始即已过期：挂载后立刻通知一次（不闪可点态）。
  useEffect(() => {
    if (phase === 'expired') notifyExpire();
  }, [phase, notifyExpire]);

  // 倒计时：仅在 pending 时逐秒递减，归零转 expired 并通知。
  useEffect(() => {
    if (phase !== 'pending') return undefined;
    const tick = (): void => {
      const next = remainingSeconds(pending.expiresAt);
      setSeconds(next);
      if (next <= 0) {
        setPhase('expired');
        notifyExpire();
      }
    };
    tick();
    const timer = setInterval(tick, 1000);
    return () => clearInterval(timer);
  }, [phase, pending.expiresAt, notifyExpire]);

  // 回前台立即重算（后台定时器被系统挂起期间可能已过期）。
  useEffect(() => {
    const sub = AppState.addEventListener('change', (next) => {
      if (next !== 'active') return;
      const s = remainingSeconds(pending.expiresAt);
      setSeconds(s);
      if (s <= 0 && phase === 'pending') {
        setPhase('expired');
        notifyExpire();
      }
    });
    return () => sub.remove();
  }, [pending.expiresAt, phase, notifyExpire]);

  // 执行中兜底：控制器若迟迟不清空挂起态，解锁回待确认，避免永久卡在「执行中」。
  useEffect(() => {
    if (phase !== 'executing') return undefined;
    const timer = setTimeout(() => {
      actionLockRef.current = false;
      setPhase(remainingSeconds(pending.expiresAt) <= 0 ? 'expired' : 'pending');
    }, EXECUTING_FALLBACK_MS);
    return () => clearTimeout(timer);
  }, [phase, pending.expiresAt]);

  const settled = phase === 'cancelled' || phase === 'expired';
  const executing = phase === 'executing';

  const badgeText = executing
    ? '执行中'
    : phase === 'cancelled'
      ? '已取消'
      : phase === 'expired'
        ? '已过期'
        : `${seconds}s 内有效`;

  const approve = (): void => {
    if (actionLockRef.current || settled || executing) return;
    if (Date.now() >= pending.expiresAt) {
      setPhase('expired');
      notifyExpire();
      return;
    }
    actionLockRef.current = true;
    setPhase('executing');
    onConfirm();
  };

  const cancel = (): void => {
    if (actionLockRef.current || settled || executing) return;
    if (Date.now() >= pending.expiresAt) {
      setPhase('expired');
      notifyExpire();
      return;
    }
    actionLockRef.current = true;
    setPhase('cancelled');
    onCancel();
  };

  return (
    <View
      testID="ai-confirm-card"
      className="w-full rounded-lg border border-warning bg-warning-container p-3.5"
      style={{ gap: 10 }}>
      {/* 顶部状态条 */}
      <View className="flex-row items-center justify-between gap-2 border-b border-warning pb-2">
        <View className="flex-row items-center gap-1.5">
          <Text className="text-[16px] font-icon" style={{ color: palette.warning }}>
            {Icon.priority_high}
          </Text>
          <Text className="text-[10px] font-label font-semibold" style={{ color: palette['on-warning-container'] }}>
            安全确认 // 敏感车控
          </Text>
        </View>
        <View
          testID="ai-confirm-countdown"
          className="rounded px-2 py-0.5 border border-warning"
          style={{ backgroundColor: settled || executing ? 'transparent' : palette.warning }}>
          <Text
            className="text-[10px] font-label font-bold tabular-nums"
            style={{ color: settled || executing ? palette['on-warning-container'] : palette['on-warning'] }}>
            {badgeText}
          </Text>
        </View>
      </View>

      {/* 标题与风险提示 */}
      <View style={{ gap: 4 }}>
        <Text className="text-[15px] font-body font-bold" style={{ color: palette['on-warning-container'] }}>
          {`需要确认：${pending.summary}`}
        </Text>
        <Text className="text-[12px] font-body" style={{ color: palette['on-warning-container'] }}>
          该操作需人工二次确认后执行；60 秒内未操作将自动失效，不可重复点击。
        </Text>
      </View>

      {/* 内嵌参数摘要条 */}
      <View
        className="rounded border border-warning px-2.5 py-1.5"
        style={{ backgroundColor: palette['surface-container-low'] }}>
        <Text
          className="text-[11px] font-label tabular-nums"
          style={{ color: palette['on-warning-container'] }}>
          {`动作：${pending.summary} · 风险：${pending.riskLevel}`}
        </Text>
      </View>

      {/* 双按钮 / 执行态 / 回落态 */}
      {executing ? (
        <View className="flex-row items-center justify-center gap-2 h-11">
          <SpinnerIcon size={16} color={palette['on-warning-container']} />
          <Text className="text-[13px] font-label" style={{ color: palette['on-warning-container'] }}>
            正在执行…
          </Text>
        </View>
      ) : settled ? (
        <View
          testID="ai-confirm-settled"
          className="flex-row items-center justify-center h-11 rounded border border-dashed border-outline-variant">
          <Text className="text-[12px] font-label" style={{ color: palette['on-surface-variant'] }}>
            {phase === 'expired' ? '已过期（超时未操作）' : '已取消'}
          </Text>
        </View>
      ) : (
        <View className="flex-row gap-2.5">
          <Pressable
            testID="ai-confirm-cancel"
            onPress={cancel}
            disabled={executing}
            accessibilityRole="button"
            accessibilityLabel="取消执行"
            className="flex-1 h-11 rounded items-center justify-center border border-warning active:translate-y-[1px]"
            style={{ backgroundColor: palette['surface-container-low'] }}>
            <Text className="text-[13px] font-label" style={{ color: palette['on-warning-container'] }}>
              取消
            </Text>
          </Pressable>
          <Pressable
            testID="ai-confirm-approve"
            onPress={approve}
            disabled={executing}
            accessibilityRole="button"
            accessibilityLabel="确认执行"
            className="flex-1 h-11 rounded items-center justify-center active:translate-y-[1px]"
            style={{ backgroundColor: palette.warning }}>
            <Text className="text-[13px] font-label font-bold" style={{ color: palette['on-warning'] }}>
              确认执行
            </Text>
          </Pressable>
        </View>
      )}
    </View>
  );
}
