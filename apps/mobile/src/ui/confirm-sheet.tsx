/**
 * 防误触二次确认底部抽屉（定稿屏 3 · 确认远程启动）。
 *
 * 面板高度随内容自适应（禁止 ScrollView / 固定高度）：内容只有图标块、标题、
 * 正文、2 列机制凹槽与双按钮，任何一屏都放得下，固定高度只会在小屏留白或截断。
 * busy 期间所有关闭路径（遮罩、返回键、取消键）一律短路，主按钮 disabled 防重复提交。
 */
import type * as React from 'react';
import { Modal, Pressable, Text, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { themeVars, usePalette, useScheme } from '../core/theme';
import { SpinnerIcon } from './atoms';
import { Icon, type IconName } from './icons';

export function ConfirmSheet({
  visible,
  onClose,
  busy,
  icon,
  title,
  body,
  facts,
  confirmLabel,
  busyLabel = '启动中…',
  cancelLabel = '取消',
  onConfirm,
  testID = 'confirm-remote-start-sheet',
  confirmTestID = 'confirm-remote-start-submit',
  cancelTestID = 'confirm-remote-start-cancel',
}: {
  visible: boolean;
  onClose: () => void;
  busy: boolean;
  icon: IconName;
  title: string;
  body: string;
  facts: readonly [
    { icon: IconName; label: string },
    { icon: IconName; label: string },
  ];
  confirmLabel: string;
  busyLabel?: string;
  cancelLabel?: string;
  onConfirm: () => void;
  testID?: string;
  confirmTestID?: string;
  cancelTestID?: string;
}): React.JSX.Element {
  const palette = usePalette();
  const scheme = useScheme();
  const insets = useSafeAreaInsets();

  // busy 时关闭/提交一律短路：防误触关闭把在途请求的反馈丢掉，也防重复提交。
  const close = () => {
    if (busy) return;
    onClose();
  };
  const confirm = () => {
    if (busy) return;
    onConfirm();
  };

  return (
    <Modal visible={visible} transparent animationType="fade" onRequestClose={close}>
      {/* Modal 渲染在独立根节点上，取不到页面根节点的 --c-* 变量，必须自注入。 */}
      <View style={themeVars(scheme)} className="flex-1 justify-end">
        <Pressable
          onPress={close}
          accessibilityRole="button"
          accessibilityLabel="关闭确认抽屉"
          className="absolute inset-0"
          style={{ backgroundColor: 'rgba(23,23,23,0.55)' }}
        />
        <View
          testID={testID}
          className="w-full bg-surface-container-lowest rounded-t-xl border-t border-outline-variant">
          <View className="items-center pt-3 pb-2">
            <View
              className="w-10 h-1 rounded-full"
              style={{ backgroundColor: palette['outline-variant'] }}
            />
          </View>
          <View
            className="w-full h-px"
            style={{ backgroundColor: palette['outline-variant'] }}
          />
          <View
            className="px-5 pt-5 flex-col"
            style={{ paddingBottom: Math.max(insets.bottom, 24) }}>
            <View
              className="w-12 h-12 rounded-lg items-center justify-center mb-4"
              style={{
                backgroundColor: palette['primary-container'],
                borderWidth: 1,
                borderColor: palette['outline-variant'],
              }}>
              <Text className="text-[24px] font-icon" style={{ color: palette['on-primary-container'] }}>
                {Icon[icon]}
              </Text>
            </View>
            <Text className="text-[24px] font-headline font-bold text-on-surface" numberOfLines={2}>
              {title}
            </Text>
            <Text
              className="mt-2 text-[14px] font-body text-on-surface-variant"
              style={{ lineHeight: 20 }}>
              {body}
            </Text>
            <View
              className="mt-4 rounded-lg p-3 flex-row"
              style={{
                backgroundColor: palette['surface-container-highest'],
                borderWidth: 1,
                borderColor: palette['outline-variant'],
                gap: 12,
              }}>
              {facts.map((fact, index) => (
                <View
                  key={index}
                  className="flex-1 flex-row items-center min-w-0"
                  style={{
                    gap: 8,
                    paddingLeft: index === 1 ? 12 : 0,
                    borderLeftWidth: index === 1 ? 1 : 0,
                    borderLeftColor: palette['outline-variant'],
                  }}>
                  <Text
                    className="text-[18px] font-icon shrink-0"
                    style={{ color: palette.primary }}>
                    {Icon[fact.icon]}
                  </Text>
                  <Text
                    className="text-[13px] font-label text-on-surface flex-shrink"
                    numberOfLines={1}>
                    {fact.label}
                  </Text>
                </View>
              ))}
            </View>
            <View className="mt-6 flex-row" style={{ gap: 12 }}>
              <Pressable
                testID={cancelTestID}
                onPress={close}
                disabled={busy}
                accessibilityRole="button"
                accessibilityLabel={cancelLabel}
                className="flex-1 min-h-[48px] px-4 py-2.5 rounded-lg items-center justify-center"
                style={{
                  backgroundColor: palette['surface-container-high'],
                  borderWidth: 1,
                  borderColor: palette['outline-variant'],
                  borderBottomWidth: 2,
                  borderBottomColor: palette['on-surface'],
                  opacity: busy ? 0.45 : 1,
                }}>
                <Text className="text-[14px] font-body font-semibold text-on-surface" numberOfLines={1}>
                  {cancelLabel}
                </Text>
              </Pressable>
              <Pressable
                testID={confirmTestID}
                onPress={confirm}
                disabled={busy}
                accessibilityRole="button"
                accessibilityLabel={busy ? busyLabel : confirmLabel}
                className="flex-1 min-h-[48px] px-4 py-2.5 rounded-lg flex-row items-center justify-center"
                style={{
                  gap: 6,
                  backgroundColor: palette.primary,
                  borderWidth: 1,
                  borderColor: palette['on-surface'],
                  borderBottomWidth: 2,
                  borderBottomColor: palette['on-surface'],
                  opacity: busy ? 0.8 : 1,
                }}>
                {busy ? <SpinnerIcon size={18} color={palette['on-primary']} /> : null}
                <Text className="text-[14px] font-body font-semibold text-on-primary" numberOfLines={1}>
                  {busy ? busyLabel : confirmLabel}
                </Text>
              </Pressable>
            </View>
          </View>
        </View>
      </View>
    </Modal>
  );
}
