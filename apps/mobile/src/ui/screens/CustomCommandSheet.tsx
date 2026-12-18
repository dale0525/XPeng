import { useEffect, useState } from 'react';
import type * as React from 'react';
import { Pressable, ScrollView, Text, View } from 'react-native';
import { Keycap, SheetShell } from '../components';
import { AppOnlyTag } from '../app-only-tag';
import { Icon } from '../icons';
import {
  canSaveQuickCommands,
  normalizeQuickCommands,
  quickCommandSupported,
  type CustomCommandId,
} from '../../core/quick-commands';
import type { CloudCapabilities } from '@xpeng/protocol/src/cloud-capability';
import { usePalette } from '../../core/theme';

export type { CustomCommandId } from '../../core/quick-commands';

export const CUSTOM_COMMAND_OPTIONS: ReadonlyArray<{
  id: CustomCommandId;
  label: string;
  short: string;
  icon: keyof typeof Icon;
  appOnly?: boolean;
  badge?: string;
}> = [
  { id: 'doorLock', label: '中控锁', short: '中控锁', icon: 'lock' },
  { id: 'acOn', label: '空调开关', short: '空调', icon: 'ac_unit' },
  { id: 'tailgateOpen', label: '电动尾门', short: '电动尾门', icon: 'bluetooth', badge: '需蓝牙' },
  { id: 'flash', label: '闪灯', short: '闪灯', icon: 'flashlight_on' },
  { id: 'tempPark', label: '开启临停', short: '开启临停', icon: 'local_parking' },
  { id: 'windowVent', label: '车窗通风', short: '车窗通风', icon: 'air' },
  { id: 'windowClose', label: '关闭车窗', short: '关闭车窗', icon: 'window' },
  { id: 'shadeOpen', label: '打开遮阳帘', short: '开遮阳帘', icon: 'wb_sunny' },
  { id: 'shadeClose', label: '关闭遮阳帘', short: '关遮阳帘', icon: 'blinds_closed' },
  { id: 'horn', label: '鸣笛', short: '鸣笛', icon: 'campaign' },
  { id: 'quickCool', label: '极速降温 18°C', short: '极速降温', icon: 'severe_cold' },
  { id: 'quickWarm', label: '极速升温 32°C', short: '极速升温', icon: 'local_fire_department' },
  { id: 'highTempSterilize', label: '高温抑菌 32°C', short: '高温抑菌', icon: 'sanitizer' },
  { id: 'sentinelOn', label: '哨兵模式', short: '哨兵模式', icon: 'visibility' },
  { id: 'remoteStart', label: '远程启动', short: '远程启动', icon: 'power_settings_new', appOnly: true },
  { id: 'defrostFront', label: '前挡除霜', short: '前挡除霜', icon: 'air' },
  { id: 'defrostRear', label: '后挡除霜', short: '后挡除霜', icon: 'window' },
];

const MAX_COMMANDS = 4;

export function CustomCommandSheet(props: {
  visible: boolean;
  selected: readonly CustomCommandId[];
  onCancel: () => void;
  onSave: (ids: CustomCommandId[]) => void;
  caps: CloudCapabilities;
  trunkSupported: boolean;
}): React.JSX.Element {
  const { visible, selected, onCancel, onSave, caps, trunkSupported } = props;
  const palette = usePalette();
  const [draft, setDraft] = useState<CustomCommandId[]>([...selected]);
  const [hint, setHint] = useState<string | null>(null);
  const canSave = canSaveQuickCommands(draft);

  useEffect(() => {
    if (visible) {
      setDraft([...selected]);
      setHint(null);
    }
  }, [visible, selected]);

  const toggle = (id: CustomCommandId) => {
    setHint(null);
    const supported = quickCommandSupported(id, caps, trunkSupported);
    setDraft((prev) => {
      // 只禁止「新增」本车不支持的项；已选中的不支持项（旧配置或切车残留）必须能取消，
      // 否则槽位被永久占住、满 4 项时其它卡片也加不进去。
      if (!supported && !prev.includes(id)) return prev;
      if (prev.includes(id)) return prev.filter((item) => item !== id);
      if (prev.length >= MAX_COMMANDS) {
        setHint('最多选择 4 项，请先取消一项');
        return prev;
      }
      return [...prev, id];
    });
  };

  const hasUnsupportedSelected = draft.some(
    (id) => !quickCommandSupported(id, caps, trunkSupported),
  );

  return (
    <SheetShell
      visible={visible}
      onClose={onCancel}
      title="自定义快捷指令"
      height="88%"
      right={
        <Text className="text-[12px] font-label font-bold text-primary-fixed-dim tabular-nums">
          {`已选 ${draft.length} / 4`}
        </Text>
      }
      footer={
        <View className="flex-row items-center gap-3 px-4 py-3">
          <Keycap
            onPress={onCancel}
            accessibilityLabel="取消"
            className="flex-1 h-11 rounded bg-surface-container-low items-center justify-center">
            <Text className="text-[13px] font-label text-on-surface">取消</Text>
          </Keycap>
          <Keycap
            onPress={canSave ? () => onSave(normalizeQuickCommands(draft)) : undefined}
            disabled={!canSave}
            accessibilityLabel="保存配置"
            className="flex-[1.4] h-11 rounded bg-primary items-center justify-center">
            <Text className="text-[13px] font-label text-on-primary">保存配置</Text>
          </Keycap>
        </View>
      }>
      <View className="px-4 py-3 bg-surface-dim border-b border-outline-variant">
        <View className="flex-row items-center justify-between mb-2">
          <Text className="text-[10px] font-label text-on-surface-variant">当前键位顺序（01–04）</Text>
          <Text className="text-[10px] font-label text-on-surface-variant">最多 4 个键位</Text>
        </View>
        <View className="flex-row gap-2">
          {Array.from({ length: 4 }).map((_, index) => {
            const id = draft[index];
            const option = CUSTOM_COMMAND_OPTIONS.find((item) => item.id === id);
            const filled = option !== undefined;
            const appOnly = option?.appOnly === true;
            const indexText = (
              <Text
                className="text-[10px] font-label tabular-nums font-bold"
                style={{ color: filled ? palette['primary-fixed-dim'] : palette['on-surface-variant'] }}>
                {`0${index + 1}`}
              </Text>
            );
            return (
              <View
                key={index}
                className="flex-1 h-[52px] px-1 py-1.5 justify-between border"
                style={{
                  backgroundColor: filled ? palette['surface-container-low'] : palette['surface-container'],
                  borderColor: filled ? palette.primary : palette['outline-variant'],
                }}>
                {appOnly ? (
                  <View className="flex-row items-center justify-between">
                    {indexText}
                    <AppOnlyTag testID="custom-slot-remoteStart-badge" />
                  </View>
                ) : (
                  indexText
                )}
                <Text
                  className="text-[11px] font-body font-medium"
                  style={{ color: filled ? palette['on-surface'] : palette['on-surface-variant'] }}
                  numberOfLines={1}>
                  {option?.short ?? '—'}
                </Text>
              </View>
            );
          })}
        </View>
        <Text className="text-[10px] font-label text-on-surface-variant mt-2">
          同步应用于首页快捷控制与桌面组件（「仅 App 内」指令不同步至桌面）
        </Text>
      </View>

      <View className="px-4 py-3">
        <View className="flex-row items-center justify-between mb-1">
          <Text className="text-[10px] font-label text-on-surface-variant">
            {`可用车辆指令（${CUSTOM_COMMAND_OPTIONS.length}）`}
          </Text>
          <Text className="text-[10px] font-label text-on-surface-variant">
            {draft.length >= MAX_COMMANDS ? '已选满 4 项 · 取消某项后可替换' : `已选 ${draft.length} 项`}
          </Text>
        </View>
        {hint ? (
          <Text className="text-[10px] font-label text-accent mb-2">{hint}</Text>
        ) : null}
        {hasUnsupportedSelected ? (
          <Text className="text-[10px] font-label text-on-surface-variant mb-2">
            已选的不支持项可点按取消
          </Text>
        ) : null}
        {!canSave ? (
          <Text className="text-[10px] font-label text-accent mb-2">请选满 4 项快捷指令</Text>
        ) : null}
      </View>

      <ScrollView
        className="flex-1"
        contentContainerClassName="px-4 pb-4 flex-row flex-wrap gap-2"
        showsVerticalScrollIndicator={false}>
        {CUSTOM_COMMAND_OPTIONS.map((option) => {
          const selectedOption = draft.includes(option.id);
          const supported = quickCommandSupported(option.id, caps, trunkSupported);
          return (
            <Pressable
              key={option.id}
              testID={option.id === 'remoteStart' ? 'custom-command-remoteStart' : undefined}
              onPress={() => toggle(option.id)}
              disabled={!supported && !selectedOption}
              accessibilityRole="checkbox"
              accessibilityState={{ checked: selectedOption, disabled: !supported && !selectedOption }}
              className="basis-[47.5%] flex-grow min-h-[52px] px-2.5 py-2.5 flex-row items-center justify-between gap-2 border active:translate-y-[1px]"
              style={{
                // 选中卡 = primary-fixed/45（45% ≈ 0x73）底 + primary 边；未选卡 = surface-container-lowest + outline-variant。
                backgroundColor: selectedOption
                  ? `${palette['primary-fixed']}73`
                  : palette['surface-container-lowest'],
                borderColor: selectedOption ? palette.primary : palette['outline-variant'],
                // 不支持的已选项仍可点按取消，保持正常不透明度；未选的不支持项才置灰。
                opacity: supported || selectedOption ? 1 : 0.4,
              }}>
              <View className="flex-row items-center gap-1.5 flex-1 min-w-0">
                <Text
                  className="text-[16px] font-icon shrink-0"
                  style={{ color: selectedOption ? palette.primary : palette['on-surface-variant'] }}>
                  {Icon[option.icon]}
                </Text>
                <View className="flex-shrink min-w-0">
                  <Text
                    className="text-[12px] font-body"
                    style={{ color: palette['on-surface'] }}
                    numberOfLines={1}
                    ellipsizeMode="tail">
                    {option.label}
                  </Text>
                  {option.appOnly ? (
                    <View className="mt-0.5">
                      <AppOnlyTag />
                    </View>
                  ) : null}
                  {option.badge ? (
                    <View className="mt-0.5">
                      <AppOnlyTag label={option.badge} tone="neutral" />
                    </View>
                  ) : null}
                  {!supported ? (
                    <View className="mt-0.5">
                      <AppOnlyTag label="本车不支持" tone="neutral" />
                    </View>
                  ) : null}
                </View>
              </View>
              <View
                className="w-4 h-4 shrink-0 items-center justify-center border"
                style={{
                  backgroundColor: selectedOption
                    ? palette.primary
                    : palette['surface-container-lowest'],
                  borderColor: selectedOption ? palette.primary : palette['outline'],
                }}>
                {selectedOption ? (
                  <Text className="text-[12px] font-icon text-on-primary">{Icon.check}</Text>
                ) : null}
              </View>
            </Pressable>
          );
        })}
      </ScrollView>
    </SheetShell>
  );
}
