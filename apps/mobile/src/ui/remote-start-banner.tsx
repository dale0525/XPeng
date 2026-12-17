/**
 * 车控首页的远程启动 2 分钟倒计时横幅（定稿屏 1 常规态 / 屏 2 临期警示态）。
 *
 * 挂载/卸载由父级（Control.tsx）条件渲染控制；组件内部只做挂载淡入 + 轻微上移
 * （220ms ease-out），不阻塞首帧。颜色全部走 `usePalette()` inline style：
 * 随阶段切换的是整组语义色（primary ↔ warning），写死 className 无法在运行时换色。
 */
import { useEffect, useRef } from 'react';
import type * as React from 'react';
import { Animated, Easing, Text, View } from 'react-native';
import { formatMMSS, litSegments, REMOTE_START_SEGMENTS } from '../core/remote-start';
import { usePalette } from '../core/theme';
import { Icon } from './icons';
import { Keycap } from './components';

export function RemoteStartBanner({
  remainingSec,
  tone,
  showLockNow = false,
  onLockNow,
  lockNowBusy = false,
}: {
  remainingSec: number;
  tone: 'normal' | 'warning';
  /** 是否在横幅右侧渲染「立即锁车」键帽；默认 false。 */
  showLockNow?: boolean;
  onLockNow?: (() => void) | null;
  lockNowBusy?: boolean;
}): React.JSX.Element | null {
  const palette = usePalette();
  const appear = useRef(new Animated.Value(0)).current;
  const visible = remainingSec > 0;

  useEffect(() => {
    if (!visible) return;
    const anim = Animated.timing(appear, {
      toValue: 1,
      duration: 220,
      easing: Easing.out(Easing.cubic),
      useNativeDriver: true,
    });
    anim.start();
    return () => anim.stop();
  }, [appear, visible]);

  if (!visible) return null;

  const warning = tone === 'warning';
  const accent = warning ? palette.warning : palette.primary;
  const track = warning ? palette['warning-track'] : palette['remote-start-track'];
  const titleColor = warning ? palette['on-warning-container'] : palette['on-surface'];
  const subColor = warning ? palette['on-warning-container'] : palette['on-surface-variant'];
  const lit = litSegments(remainingSec);
  const translateY = appear.interpolate({ inputRange: [0, 1], outputRange: [-8, 0] });

  return (
    <Animated.View
      testID="control-remote-start-banner"
      style={{
        opacity: appear,
        transform: [{ translateY }],
        backgroundColor: warning ? palette['warning-container'] : palette['surface-container-lowest'],
        borderColor: accent,
        borderWidth: 1,
        borderLeftWidth: warning ? 1 : 4,
        borderRadius: 6,
        padding: warning ? 14 : 12,
        gap: warning ? 12 : 10,
      }}>
      <View
        className="flex-row justify-between"
        style={{ gap: warning ? 12 : 8, alignItems: showLockNow ? 'flex-start' : 'center' }}>
        <View className="flex-row items-start flex-1 min-w-0" style={{ gap: warning ? 10 : 8 }}>
          <Text
            className="font-icon shrink-0"
            style={{
              fontSize: warning ? 22 : 20,
              lineHeight: warning ? 26 : 24,
              color: accent,
              marginTop: 1,
            }}>
            {Icon.power_settings_new}
          </Text>
          <View className="flex-1 min-w-0">
            <Text
              testID="control-remote-start-title"
              className="text-[14px] font-body font-semibold"
              style={{ color: titleColor, lineHeight: 20 }}
              numberOfLines={1}>
              {warning ? '远程启动即将结束' : '远程启动生效中'}
            </Text>
            <Text
              className="text-[12px] font-body"
              style={{
                color: subColor,
                lineHeight: 16,
                marginTop: 2,
                opacity: warning ? 0.8 : 1,
              }}
              numberOfLines={1}>
              请在倒计时内踩刹车挂挡
            </Text>
          </View>
        </View>
        <View className="items-end shrink-0" style={{ gap: 6 }}>
          <Text
            testID="control-remote-start-countdown"
            className="text-[24px] font-display font-bold"
            style={{
              color: accent,
              lineHeight: 26,
              letterSpacing: -0.5,
              fontVariant: ['tabular-nums'],
            }}
            numberOfLines={1}>
            {formatMMSS(remainingSec)}
          </Text>
          {showLockNow ? (
            <Keycap
              testID="remote-start-lock-now"
              onPress={onLockNow ?? undefined}
              disabled={lockNowBusy || !onLockNow}
              accessibilityLabel="立即锁车"
              className="min-h-[44px] px-3 items-center justify-center"
              radius={4}
              borderColor={warning ? palette.warning : palette['outline-variant']}
              borderBottomWidth={2}
              style={{
                backgroundColor: warning
                  ? palette['warning-container']
                  : palette['surface-container-lowest'],
              }}>
              <Text
                className="text-[11px] font-label font-semibold"
                style={{ color: warning ? palette['on-warning-container'] : palette['on-surface'] }}
                numberOfLines={1}>
                {lockNowBusy ? '锁车中…' : '立即锁车'}
              </Text>
            </Keycap>
          ) : null}
        </View>
      </View>
      <View
        testID="control-remote-start-segments"
        className="flex-row w-full"
        style={{ gap: 2, height: warning ? 6 : 8 }}>
        {Array.from({ length: REMOTE_START_SEGMENTS }).map((_, index) => (
          <View
            key={index}
            style={{
              flex: 1,
              borderRadius: 1,
              backgroundColor: index < lit ? accent : track,
            }}
          />
        ))}
      </View>
    </Animated.View>
  );
}
