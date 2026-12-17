/**
 * 「仅 App 内」/「需蓝牙」能力角标（定稿屏 5 自定义快捷指令抽屉）。
 *
 * 字号强制 10px（设计稿 leading-none，低于 10px 在 360dp 窄屏读不清）。
 * 选中卡上的「仅 App 内」用 surface-container-lowest 底 + primary 边 + on-primary-container 字
 * （primary 叠浅底对比度 ~4.07:1 < 4.5，故字色改用更深的 on-primary-container，明暗均 ≥4.5:1）；
 * 未选卡上的「需蓝牙」用 surface-container 底 + outline-variant 边 + on-surface-variant 字。
 */
import type * as React from 'react';
import { Text, View } from 'react-native';
import { usePalette } from '../core/theme';

export function AppOnlyTag({
  label = '仅 App 内',
  tone = 'accent',
  testID,
}: {
  label?: string;
  tone?: 'accent' | 'neutral';
  testID?: string;
}): React.JSX.Element {
  const palette = usePalette();
  const accent = tone === 'accent';
  const color = accent ? palette['on-primary-container'] : palette['on-surface-variant'];
  return (
    <View
      testID={testID}
      style={{
        alignSelf: 'flex-start',
        paddingHorizontal: 4,
        paddingVertical: 1,
        borderRadius: 2,
        borderWidth: 1,
        borderColor: accent ? palette.primary : palette['outline-variant'],
        backgroundColor: accent ? palette['surface-container-lowest'] : palette['surface-container'],
      }}>
      <Text
        className="font-label"
        style={{ fontSize: 10, lineHeight: 12, color }}
        numberOfLines={1}
        maxFontSizeMultiplier={1.15}>
        {label}
      </Text>
    </View>
  );
}
