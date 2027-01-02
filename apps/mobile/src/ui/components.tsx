/**
 * C1 铝面板的硬件化原语：顶栏、底部三段导航、物理键帽、凹槽、Sheet 外壳。
 *
 * 所有颜色都走 `--c-*` 语义 Token；明暗差异只允许出现在这里（键帽边框、
 * 激活块等需要 inline style 的硬件质感），业务组件不写 `dark:`。
 *
 * className 一律静态：随状态变化的颜色/边框/透明度全部走 `style`，避免
 * NativeWind 在运行时重新解析 class 字符串把 JS 线程拖进死循环。
 */
import type { ReactNode } from 'react';
import type * as React from 'react';
import { useState } from 'react';
import {
  Modal,
  Pressable,
  ScrollView,
  Text,
  View,
  type ViewStyle,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { themeVars, usePalette, useScheme } from '../core/theme';
import type { BleV2UiState } from '../core/ble';
import type { LinkState } from '../core/car';
import { Icon, type IconName } from './icons';
import { SpinnerIcon } from './atoms';
import { useKeyboardInset } from './use-keyboard-inset';
import {
  bluetoothStatusView,
  mqttStatusView,
  statusChipStyle,
  type StatusView,
} from './vehicle-summary';

export type TabKey = 'control' | 'status' | 'assistant' | 'settings';

/**
 * 物理键帽的按压/禁用透明度。
 *
 * 边框**不能**放在这里：NativeWind 的 interop 把 `props.style` 当作内联目标，
 * 一旦 `style` 是函数（Pressable 的 `({pressed}) => ...` 形式），
 * `assignToTarget` 会把整个 style 替换成 className 派生对象，键帽的 1px 硬边 +
 * 3px 硬底边随之丢失。边框改由 `Keycap` 内一个静态 className 的绝对定位层绘制，
 * 这里只负责透明度。
 */
export function keycapStyle(_scheme: 'light' | 'dark', disabled?: boolean): ViewStyle {
  return { opacity: disabled ? 0.45 : 1 };
}

export function TopBar({
  vehicleLabel,
  mqttState,
  bluetoothPhase,
  bluetoothConnected,
  onRefresh,
  onPressVehicle,
}: {
  vehicleLabel: string;
  /** 云端 MQTT 链路状态（`car.ts` 的 LinkState）。 */
  mqttState: LinkState;
  /** `ble.ts` 的 phase；与 `bluetoothConnected` 一起映射成四种视觉态。 */
  bluetoothPhase: BleV2UiState['phase'];
  /** GATT 链路是否真的建立（不是「材料就绪」）。 */
  bluetoothConnected: boolean;
  onRefresh: () => void | Promise<void>;
  /**
   * 多车账号的切车入口；单车账号传 null，顶栏保持原来的纯文本样式且不可点。
   *
   * 入口不能“一直显形但不可点”：单车用户看到可点的车辆标题、点了没反应，比没有入口
   * 更让人困惑。所以由 App 按车辆数决定传不传。
   */
  onPressVehicle?: (() => void) | null;
}) {
  const palette = usePalette();
  const [refreshing, setRefreshing] = useState(false);
  const mqtt = mqttStatusView(mqttState);
  const bluetooth = bluetoothStatusView(bluetoothPhase, bluetoothConnected);

  const pressRefresh = async () => {
    if (refreshing) return;
    setRefreshing(true);
    try {
      await onRefresh();
    } finally {
      setRefreshing(false);
    }
  };

  return (
    <View className="w-full flex-row items-center justify-between gap-2 px-4 py-3 border-b border-hairline bg-background">
      {/* 左侧必须可收缩（flex-1 min-w-0），360dp 窄屏下车名才不会被两个胶囊挤没。 */}
      <View className="flex-row items-center gap-2 flex-1 min-w-0">
        <Text className="text-[20px] font-icon text-on-surface">{Icon.directions_car}</Text>
        {onPressVehicle ? (
          <Pressable
            onPress={onPressVehicle}
            accessibilityRole="button"
            accessibilityLabel="切换车辆"
            className="flex-row items-center gap-0.5 flex-shrink min-h-[44px] active:translate-y-[1px]">
            <Text
              className="text-[13px] font-label font-bold text-on-surface tracking-wider flex-shrink"
              numberOfLines={1}
              ellipsizeMode="tail">
              {vehicleLabel}
            </Text>
            <Text className="text-[15px] font-icon text-on-surface-variant">{Icon.expand_more}</Text>
          </Pressable>
        ) : (
          <Text
            className="text-[13px] font-label font-bold text-on-surface tracking-wider flex-shrink"
            numberOfLines={1}
            ellipsizeMode="tail">
            {vehicleLabel}
          </Text>
        )}
      </View>
      <View className="flex-row items-center gap-1.5 shrink-0">
        <StatusChip view={mqtt} mark="dot" testID="topbar-mqtt-status" />
        <StatusChip view={bluetooth} mark="bluetooth" testID="topbar-ble-status" />
        <Pressable
          onPress={pressRefresh}
          disabled={refreshing}
          accessibilityRole="button"
          accessibilityLabel="刷新状态"
          className="w-11 h-11 items-center justify-center rounded-lg active:bg-surface-container">
          {refreshing ? (
            <SpinnerIcon size={18} color={palette['on-surface-variant']} />
          ) : (
            <Text className="text-[18px] font-icon text-on-surface-variant">{Icon.refresh}</Text>
          )}
        </Pressable>
      </View>
    </View>
  );
}

/**
 * 顶栏状态胶囊：**实心高亮 vs 空心虚线**，配色全走 `colors.ts` 的双主题变量。
 *
 * 纯 `View` 展示，不加点击（不与多车切换、刷新按钮抢点击）。
 */
function StatusChip({
  view,
  mark,
  testID,
}: {
  view: StatusView;
  mark: 'dot' | 'bluetooth';
  testID: string;
}) {
  const palette = usePalette();
  const chip = statusChipStyle(palette, view.tone);
  return (
    <View
      className="flex-row items-center gap-1 rounded px-1.5 py-0.5"
      style={{
        backgroundColor: chip.backgroundColor,
        borderWidth: chip.borderWidth,
        borderStyle: chip.borderStyle,
        borderColor: chip.borderColor,
      }}
      accessible
      accessibilityLabel={view.accessibilityLabel}
      testID={testID}>
      {mark === 'dot' ? (
        <View className="w-1.5 h-1.5 rounded-full" style={{ backgroundColor: chip.markColor }} />
      ) : (
        <Text
          className="text-[12px] font-icon"
          style={{ color: chip.markColor }}
          maxFontSizeMultiplier={1.15}>
          {Icon.bluetooth}
        </Text>
      )}
      <Text
        className="text-[11px] font-label"
        style={{ color: chip.textColor }}
        numberOfLines={1}
        maxFontSizeMultiplier={1.15}>
        {view.text}
      </Text>
    </View>
  );
}

export function OfflineBanner({
  onRetry,
  message = '云端连接已断开',
  retryLabel = '重试',
  retryAccessibilityLabel = '重试连接',
  retrying = false,
}: {
  onRetry: () => void;
  /** 默认保持既有「云端连接已断开」；冷启动离线降级传非阻断说明文案。 */
  message?: string;
  retryLabel?: string;
  retryAccessibilityLabel?: string;
  /** 重试在途态：禁用按钮防重复点击。 */
  retrying?: boolean;
}) {
  return (
    <View className="w-full flex-row items-center justify-between px-4 py-2 bg-error-container border-b border-hairline">
      <Text
        className="flex-1 text-[12px] font-body font-medium text-on-error-container"
        numberOfLines={2}>
        {message}
      </Text>
      <Pressable
        onPress={onRetry}
        disabled={retrying}
        accessibilityRole="button"
        accessibilityLabel={retrying ? '正在重试联网' : retryAccessibilityLabel}
        accessibilityState={{ disabled: retrying }}
        className="min-h-[44px] min-w-[44px] flex-row items-center justify-end gap-1">
        <Text className="text-[14px] font-icon text-on-error-container">{Icon.refresh}</Text>
        <Text className="text-[11px] font-label font-bold text-on-error-container">
          {retrying ? '重试中…' : retryLabel}
        </Text>
      </Pressable>
    </View>
  );
}

const TABS: Array<{ key: TabKey; label: string; icon: IconName }> = [
  { key: 'control', label: '车控', icon: 'tune' },
  { key: 'status', label: '状态', icon: 'analytics' },
  { key: 'assistant', label: '助手', icon: 'hub' },
  { key: 'settings', label: '设置', icon: 'settings' },
];

export function BottomNav({
  active,
  onChange,
  insetBottom,
}: {
  active: TabKey;
  onChange: (k: TabKey) => void;
  insetBottom: number;
}) {
  const palette = usePalette();
  return (
    <View
      className="absolute bottom-0 left-0 right-0 bg-surface-container border-t border-hairline"
      style={{ paddingBottom: Math.max(insetBottom, 0) }}>
      <View className="h-[52px] flex-row">
        {TABS.map((tab) => {
          const on = tab.key === active;
          return (
            <Pressable
              key={tab.key}
              onPress={() => onChange(tab.key)}
              accessibilityRole="tab"
              accessibilityState={{ selected: on }}
              accessibilityLabel={tab.label}
              className="flex-1 items-center justify-center active:translate-y-[1px]">
              {on ? (
                <View
                  pointerEvents="none"
                  className="absolute top-0 left-0 right-0 h-[2px]"
                  style={{ backgroundColor: palette.accent }}
                />
              ) : null}
              <Text
                className="text-[20px] font-icon"
                style={{ color: on ? palette['on-surface'] : palette['on-surface-variant'] }}>
                {Icon[tab.icon]}
              </Text>
              <Text
                className="text-[11px] font-label mt-0.5"
                style={{
                  color: on ? palette['on-surface'] : palette['on-surface-variant'],
                  fontWeight: on ? '700' : '400',
                }}>
                {tab.label}
              </Text>
            </Pressable>
          );
        })}
      </View>
    </View>
  );
}

export function SectionLabel({ children, right }: { children: ReactNode; right?: ReactNode }) {
  return (
    <View className="flex-row items-center justify-between mb-2">
      <Text className="text-[11px] font-label text-on-surface-variant tracking-widest">{children}</Text>
      {right}
    </View>
  );
}

export function HairlineRow({
  label,
  value,
  last,
  valueTone = 'default',
}: {
  label: string;
  value: string;
  last?: boolean;
  valueTone?: 'default' | 'accent' | 'muted' | 'error';
}) {
  const palette = usePalette();
  const toneColor =
    valueTone === 'accent'
      ? palette.accent
      : valueTone === 'muted'
        ? palette['on-surface-variant']
        : valueTone === 'error'
          ? palette.error
          : palette['on-surface'];
  return (
    <View
      className="flex-row items-center justify-between px-3 py-2.5"
      style={last ? undefined : { borderBottomWidth: 1, borderBottomColor: palette['outline-variant'] }}>
      <Text className="text-[14px] font-body text-on-surface-variant flex-shrink">{label}</Text>
      <Text
        className="text-[11px] font-label flex-shrink ml-3 text-right"
        style={{ color: toneColor }}
        numberOfLines={1}
        ellipsizeMode="middle">
        {value}
      </Text>
    </View>
  );
}

export function Keycap({
  children,
  onPress,
  onPressIn,
  onPressOut,
  disabled,
  className,
  style,
  accessibilityLabel,
  radius = 4,
  borderColor,
  borderBottomWidth,
  testID,
}: {
  children: ReactNode;
  onPress?: () => void;
  onPressIn?: () => void;
  onPressOut?: () => void;
  disabled?: boolean;
  className?: string;
  style?: ViewStyle;
  accessibilityLabel?: string;
  radius?: number;
  /** 覆盖键帽四边边框色；不传时保持既有明暗边框行为。 */
  borderColor?: string;
  /** 覆盖键帽底边宽度（物理硬底边）；不传时保持既有 3px。 */
  borderBottomWidth?: number;
  testID?: string;
}) {
  const scheme = useScheme();
  const [pressed, setPressed] = useState(false);
  const overlayStyle: ViewStyle = {
    borderRadius: radius,
    ...(borderColor ? { borderColor } : null),
    ...(borderBottomWidth !== undefined ? { borderBottomWidth } : null),
  };
  return (
    <Pressable
      testID={testID}
      onPress={onPress}
      onPressIn={() => {
        setPressed(true);
        onPressIn?.();
      }}
      onPressOut={() => {
        setPressed(false);
        onPressOut?.();
      }}
      disabled={disabled}
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel}
      className={className}
      style={[
        keycapStyle(scheme, disabled),
        pressed ? { transform: [{ translateY: 1 }] } : null,
        style,
      ]}>
      {children}
      {/* 边框用静态 className 画在独立图层：不受 NativeWind 对 style 的合并顺序影响。 */}
      {disabled ? (
        scheme === 'dark' ? (
          <View
            pointerEvents="none"
            className="absolute inset-0 border border-dashed border-[#45433D]"
            style={overlayStyle}
          />
        ) : (
          <View
            pointerEvents="none"
            className="absolute inset-0 border border-dashed border-outline"
            style={overlayStyle}
          />
        )
      ) : scheme === 'dark' ? (
        <View
          pointerEvents="none"
          className="absolute inset-0 border border-[#45433D] border-b-[3px] border-b-[#0A0A08]"
          style={{ ...overlayStyle, borderTopColor: '#5C5950' }}
        />
      ) : (
        <View
          pointerEvents="none"
          className="absolute inset-0 border border-outline border-b-[3px]"
          style={overlayStyle}
        />
      )}
    </Pressable>
  );
}

export function HardwareSwitch({
  value,
  onChange,
  accessibilityLabel,
  disabled = false,
}: {
  value: boolean;
  onChange: (next: boolean) => void;
  accessibilityLabel?: string;
  /** 置灰不可拖动：例如车型不支持这个开关时，拨开也没效果。 */
  disabled?: boolean;
}) {
  const palette = usePalette();
  return (
    <Pressable
      onPress={() => onChange(!value)}
      disabled={disabled}
      accessibilityRole="switch"
      accessibilityState={{ checked: value, disabled }}
      accessibilityLabel={accessibilityLabel}
      style={disabled ? { opacity: 0.4 } : undefined}
      className="min-h-[44px] justify-center pl-2">
      <View
        className="w-12 h-6 border border-ink p-0.5 flex-row items-center"
        style={{
          backgroundColor: value ? palette['secondary-container'] : palette['surface-dim'],
          justifyContent: value ? 'flex-end' : 'flex-start',
        }}>
        <View className="w-5 h-full bg-surface-container-low border border-ink" />
      </View>
    </Pressable>
  );
}

export function SeatLevelCapsule({
  value,
  onChange,
  disabled = false,
  pending = false,
  testID,
}: {
  value: 0 | 1 | 2 | 3;
  onChange: (mode: 0 | 1 | 2 | 3) => void;
  disabled?: boolean;
  pending?: boolean;
  testID?: string;
}): React.JSX.Element {
  const palette = usePalette();
  const scheme = useScheme();
  const locked = disabled || pending;
  // 「关（0）」选中态用中性色，不用亮橙 primary：避免把「关闭」误读成高亮开启。
  // 浅色用深炭底 + 浅字；暗色用微亮中性灰底（键帽自带清晰边框）。
  const offSelectedBg =
    scheme === 'dark' ? palette['surface-container-highest'] : palette['inverse-surface'];
  const offSelectedFg = scheme === 'dark' ? palette['on-surface'] : palette['inverse-on-surface'];
  const levels: ReadonlyArray<{ value: 0 | 1 | 2 | 3; label: string }> = [
    { value: 0, label: '关' },
    { value: 1, label: '1' },
    { value: 2, label: '2' },
    { value: 3, label: '3' },
  ];
  return (
    <View testID={testID} className="flex-row items-center gap-1">
      {levels.map((level) => {
        const selected = level.value === value;
        // 只有 1/2/3 选中时才用亮橙 primary；「关」选中退回中性（非强调）态。
        const background = selected
          ? level.value === 0
            ? offSelectedBg
            : palette.primary
          : palette['surface-variant'];
        const foreground = selected
          ? level.value === 0
            ? offSelectedFg
            : palette['on-primary']
          : palette['on-surface-variant'];
        return (
          <Keycap
            key={level.value}
            onPress={() => {
              if (locked) return;
              onChange(level.value);
            }}
            disabled={disabled}
            accessibilityLabel={selected ? `${level.label}（当前）` : level.label}
            className="flex-1 min-h-[44px] items-center justify-center rounded"
            radius={6}
            style={{
              backgroundColor: background,
              opacity: disabled ? 0.45 : pending ? 0.75 : 1,
            }}>
            <Text
              className="text-[13px] font-label"
              style={{ color: foreground }}
              numberOfLines={1}
              maxFontSizeMultiplier={1.15}>
              {level.label}
            </Text>
          </Keycap>
        );
      })}
      {pending ? (
        <Text
          className="text-[11px] font-label ml-1"
          style={{ color: palette['accent-ink'] }}
          numberOfLines={1}
          maxFontSizeMultiplier={1.15}>
          待确认
        </Text>
      ) : null}
    </View>
  );
}

/**
 * 反馈条：成功/普通提示保持单行简洁；失败/拒收换成醒目错误语义（警示容器 + 边框 +
 * 感叹号图标 + 固定 3 行完整拒因），并支持点击关闭。
 *
 * `maxLines` 只约束普通提示；失败提示固定 3 行——服务端的中文拒因往往一次说不完，
 * 截成 2 行等于让用户看不到原因。
 *
 * 无障碍：只有真的传了 `onDismiss` 才渲染成可点的按钮并播报「关闭提示」；没接关闭
 * 回调的宿主（未接线的 footer）用普通 View，不声明按不动的按钮角色。
 */
export function FeedbackBar({
  kind,
  text,
  testID,
  maxLines = 2,
  onDismiss,
}: {
  kind: 'success' | 'failed' | 'unconfirmed' | 'idle';
  text: string;
  testID?: string;
  /** 普通提示的最大行数（默认 2）；失败提示固定 3 行，不受它影响。 */
  maxLines?: number;
  /** 传入后整条可点击关闭（失败提示用）；缺省时失败态渲染为不可点的普通 View。 */
  onDismiss?: () => void;
}) {
  const palette = usePalette();
  const alert = kind === 'failed';
  const dotColor =
    kind === 'success'
      ? palette.success
      : kind === 'failed'
        ? palette.error
        : kind === 'unconfirmed'
          ? palette.accent
          : palette.outline;
  const content = (
    <>
      {alert ? (
        <Text
          className="text-[16px] font-icon shrink-0"
          style={{ color: palette['on-error-container'] }}>
          {Icon.priority_high}
        </Text>
      ) : (
        <View className="mt-1 w-1.5 h-1.5 rounded-full shrink-0" style={{ backgroundColor: dotColor }} />
      )}
      <Text
        className="flex-1 text-[11px] font-label text-center"
        style={{ color: alert ? palette['on-error-container'] : palette['on-surface-variant'] }}
        numberOfLines={alert ? 3 : maxLines}
        ellipsizeMode="tail">
        {text}
      </Text>
    </>
  );
  if (alert && onDismiss) {
    return (
      <Pressable
        testID={testID ?? 'feedback-bar'}
        onPress={onDismiss}
        accessibilityRole="button"
        accessibilityLabel="关闭提示"
        className="w-full flex-row items-start gap-2 border border-error bg-error-container rounded-lg px-3 py-2.5 active:translate-y-[1px]">
        {content}
      </Pressable>
    );
  }
  if (alert) {
    return (
      <View
        testID={testID ?? 'feedback-bar'}
        className="w-full flex-row items-start gap-2 border border-error bg-error-container rounded-lg px-3 py-2.5">
        {content}
      </View>
    );
  }
  return (
    <View
      testID={testID ?? 'feedback-bar'}
      className="w-full flex-row items-center justify-center gap-2 border-t border-hairline px-3 py-2.5">
      <View className="w-1.5 h-1.5 rounded-full shrink-0" style={{ backgroundColor: dotColor }} />
      <Text
        className="text-[11px] font-label text-center"
        style={{ color: palette['on-surface-variant'], flexShrink: 1 }}
        numberOfLines={maxLines}
        ellipsizeMode="tail">
        {text}
      </Text>
    </View>
  );
}

export function SheetShell({
  visible,
  onClose,
  title,
  titleAccent = true,
  right,
  children,
  footer,
  height = '88%',
  maxHeight,
  autoHeight = false,
  avoidKeyboard,
  largeCloseTarget = false,
  surfaceColor,
}: {
  visible: boolean;
  onClose: () => void;
  title: string;
  titleAccent?: boolean;
  right?: ReactNode;
  children: ReactNode;
  footer?: ReactNode;
  height?: ViewStyle['height'];
  /** 内容自适应时的最大高度上限（例如 `86%`）；与 `height` 一起交给面板。 */
  maxHeight?: ViewStyle['maxHeight'];
  /** 高度按内容自适应（仅受 maxHeight 约束）：内容超出时可滚动，不足时不留空白。 */
  autoHeight?: boolean;
  avoidKeyboard?: boolean;
  /** 需要满足 48dp 触控热区的页面开启；默认 false 保持其余弹窗 44dp 不变。 */
  largeCloseTarget?: boolean;
  /** 可选抽屉背景色（定时任务等独立主题抽屉覆盖默认 bg-surface-container）。 */
  surfaceColor?: string;
}) {
  const scheme = useScheme();
  const insets = useSafeAreaInsets();
  const keyboardInset = useKeyboardInset();

  const panel = (
    <View
      className="w-full bg-surface-container border-t border-outline rounded-t-xl overflow-hidden"
      style={{
        ...(autoHeight ? { maxHeight } : { height, maxHeight }),
        ...(surfaceColor ? { backgroundColor: surfaceColor } : {}),
      }}>
      <View className="w-full items-center pt-2.5 pb-1.5">
        <View className="w-10 h-1 rounded-full bg-outline" />
      </View>
      <View className="flex-row items-center justify-between px-4 py-3 border-b border-outline-variant">
        <View className="flex-row items-center gap-2 flex-shrink">
          {titleAccent ? <View className="w-1.5 h-4 bg-accent" /> : null}
          <Text
            className="text-[20px] font-headline font-bold text-on-surface tracking-tight"
            numberOfLines={1}>
            {title}
          </Text>
        </View>
        <View className="flex-row items-center gap-2.5">
          {right}
          <Keycap
            onPress={onClose}
            accessibilityLabel="关闭"
            className="w-11 h-11 items-center justify-center rounded-[6px] bg-surface-container-low"
            style={{ width: largeCloseTarget ? 48 : 44, height: largeCloseTarget ? 48 : 44 }}
            radius={6}>
            <Text className="text-[18px] font-icon text-on-surface">{Icon.close}</Text>
          </Keycap>
        </View>
      </View>
      {autoHeight ? (
        <View style={{ flexShrink: 1 }}>{children}</View>
      ) : (
        <View className="flex-1">{children}</View>
      )}
      {footer ? (
        <View
          className="border-t border-outline-variant bg-surface-container"
          style={{
            paddingBottom: Math.max(insets.bottom, 8),
            ...(surfaceColor ? { backgroundColor: surfaceColor } : {}),
          }}>
          {footer}
        </View>
      ) : null}
    </View>
  );

  return (
    <Modal visible={visible} transparent animationType="slide" onRequestClose={onClose}>
      <View className="flex-1 justify-end bg-black/45" style={themeVars(scheme)}>
        <View
          className="flex-1 justify-end"
          style={avoidKeyboard ? { paddingBottom: keyboardInset } : undefined}>
          {panel}
        </View>
      </View>
    </Modal>
  );
}

export function ScreenScroll({
  children,
  bottomInset,
}: {
  children: ReactNode;
  bottomInset: number;
}) {
  return (
    <ScrollView
      className="flex-1 bg-background"
      contentContainerClassName="px-4 pt-3"
      contentContainerStyle={{ paddingBottom: bottomInset }}
      showsVerticalScrollIndicator={false}>
      {children}
    </ScrollView>
  );
}

export { SpinnerIcon };
