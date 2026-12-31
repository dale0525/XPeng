/**
 * 冷启动无法读取车辆信息且无本地缓存时的失败空态页（Issue #56）。
 *
 * 两个明确出口：
 * 1. 「重试」：重新执行 `loadVehicleAndConnect`；
 * 2. 「直连小鹏蓝牙私桩（免登录）」：复用 #55 `ChargerProvider` 的 `useOpenCharger()`，
 *    不依赖登录态与车辆数据。
 * 颜色全部走语义令牌，明暗主题自动适配。
 */
import type * as React from 'react';
import { Pressable, Text, View } from 'react-native';
import { usePalette } from '../../core/theme';
import { SpinnerIcon } from '../atoms';
import { Icon } from '../icons';
import { useOpenCharger } from './ConnectChargerSheet';

export function VehicleLoadFailureView({
  reason,
  onRetry,
  retrying = false,
}: {
  /** 区分断网与云端不可达，给出不同原因说明。 */
  reason: 'offline' | 'cloud';
  onRetry: () => void;
  retrying?: boolean;
}): React.JSX.Element {
  const palette = usePalette();
  const openCharger = useOpenCharger();
  const detail =
    reason === 'offline'
      ? '当前设备未连接网络，且本机没有可用的车辆缓存。请检查网络后重试，或直连小鹏蓝牙私桩（免登录）。'
      : '当前无法连接小鹏云，且本机没有可用的车辆缓存。请稍后重试，或直连小鹏蓝牙私桩（免登录）。';

  return (
    <View
      testID="vehicle-load-failure"
      className="flex-1 items-center justify-center px-6 bg-background">
      <View className="w-full max-w-[360px] gap-3 rounded-box border border-outline-variant bg-surface-container-low px-5 py-6">
        <View className="flex-row items-center gap-2">
          <Text
            className="text-[20px] font-icon"
            style={{ color: palette['on-surface-variant'] }}>
            {Icon.info}
          </Text>
          <Text className="flex-1 text-[16px] font-headline font-bold text-on-surface">
            无法读取车辆信息
          </Text>
        </View>
        <Text className="text-[12px] font-body text-on-surface-variant leading-relaxed">
          {detail}
        </Text>
        <Pressable
          onPress={onRetry}
          disabled={retrying}
          accessibilityRole="button"
          accessibilityLabel="重试读取车辆信息"
          accessibilityState={{ disabled: retrying }}
          className="mt-1 min-h-[48px] px-5 py-3 rounded bg-primary items-center justify-center flex-row gap-2 active:translate-y-[1px]"
          style={{ opacity: retrying ? 0.6 : 1 }}>
          {retrying ? <SpinnerIcon size={16} color={palette['on-primary']} /> : null}
          <Text className="text-[13px] font-label font-bold text-on-primary">
            {retrying ? '重试中…' : '重试'}
          </Text>
        </Pressable>
        <Pressable
          onPress={openCharger}
          accessibilityRole="button"
          accessibilityLabel="直连小鹏蓝牙私桩（免登录）"
          className="min-h-[48px] px-5 py-3 rounded border border-outline bg-surface-container-low items-center justify-center active:translate-y-[1px]">
          <Text className="text-[13px] font-label font-bold text-on-surface">
            直连小鹏蓝牙私桩（免登录）
          </Text>
        </Pressable>
      </View>
    </View>
  );
}
