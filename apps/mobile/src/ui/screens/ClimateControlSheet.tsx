import { useEffect, useMemo, useRef, useState } from 'react';
import type * as React from 'react';
import { PanResponder, Pressable, ScrollView, Text, View } from 'react-native';
import type { Vehicle, VehicleStatus } from '@xpeng/protocol/src/vehicles';
import { resolveCloudCapabilities, type CloudCapabilities } from '@xpeng/protocol/src/cloud-capability';
import { seatCommand, type SeatKind, type SeatZone } from '@xpeng/protocol/src/commands';
import {
  FeedbackBar,
  HardwareSwitch,
  Keycap,
  SeatLevelCapsule,
  SheetShell,
  SpinnerIcon,
} from '../components';
import { AppOnlyTag } from '../app-only-tag';
import { Icon } from '../icons';
import { useCommandRunner } from '../command-runner';
import { usePalette } from '../../core/theme';
import { tempFromBarX } from '../temp-scale';

const DASH = '—';

export function ClimateControlSheet({
  visible,
  onClose,
  vehicle,
  status,
  capabilityTypeCodeOverride = null,
  caps: capsProp = null,
  onShareLog,
}: {
  visible: boolean;
  onClose: () => void;
  vehicle: Vehicle;
  status: VehicleStatus | null;
  /** 仅调试接缝：只覆盖能力判定用的车型代号，不替换真实 vehicle。 */
  capabilityTypeCodeOverride?: string | null;
  /** 仅调试接缝：App 按覆盖车型 + function 预设算好的能力表透传；未传时组件自行解析。 */
  caps?: CloudCapabilities | null;
  /** 传入时在「理论兼容」说明底部渲染「导出诊断日志」文字链。 */
  onShareLog?: () => void;
}): React.JSX.Element {
  const runner = useCommandRunner(vehicle);
  const [temp, setTemp] = useState<number | null>(null);
  const palette = usePalette();
  const h = status?.instant?.hvac;
  const seat = status?.instant?.seat;
  // 能力表优先用 App 透传的（Debug function 预设）；未传时按覆盖车型代号自行解析。
  const caps =
    capsProp ??
    resolveCloudCapabilities({
      vehicleTypeCode: capabilityTypeCodeOverride ?? vehicle.vehicleTypeCode,
      function: vehicle.function,
    });
  const hvacOn = h?.hvac_on === 1;
  const remoteTemp = h?.hvac_temp;
  const target = temp ?? remoteTemp ?? 22;
  const inner = h?.hvac_inner_temp === undefined ? DASH : String(h.hvac_inner_temp);
  const wind = h?.hvac_wind_speed === undefined ? DASH : String(h.hvac_wind_speed);
  const auto = h?.hvac_auto === undefined ? DASH : h.hvac_auto === 1 ? 'AUTO' : '手动';
  const tempPending = runner.stateOf('hvac.temp') === 'pending';

  // 刻度条拖动/点选：本地预览 + 松手时提交一次，避免连续手势下发多条指令。
  const [preview, setPreview] = useState<number | null>(null);
  const barRef = useRef<React.ComponentRef<typeof View>>(null);
  const barWidthRef = useRef(0);
  const barPageXRef = useRef(0);
  const previewRef = useRef<number | null>(null);
  const displayTemp = preview ?? target;

  // 记录刻度条在窗口中的左缘与宽度，换算改用 pageX（不受子元素 locationX 影响，
  // 避免点选/拖动落到子刻度 View 上时错发 16°C）。
  const measureBar = () => {
    barRef.current?.measureInWindow((x, _y, w) => {
      barPageXRef.current = x;
      barWidthRef.current = w;
    });
  };

  const tempAtPageX = (pageX: number): number | null =>
    tempFromBarX(pageX - barPageXRef.current, barWidthRef.current);

  function commitTemp(next: number) {
    if (tempPending) return;
    // target 非有限（如 NaN）时回退到 22，避免把 NaN 传给命令层。
    const base = Number.isFinite(target) ? Math.round(target) : 22;
    // 已是同一整数目标：无需下发。
    if (Number.isFinite(target) && target === next) return;
    const delta = next - base;
    // 先按用户选择的整数档更新本地展示，避免卡在旧小数。
    setTemp(next);
    // 取整后同档则只更新展示，不发无意义的重复指令。
    if (delta === 0) return;
    void changeTemp(delta, base);
  }

  const tempBarResponder = useMemo(
    () =>
      PanResponder.create({
        // 按下不抢 responder（点选交给 Pressable.onPress）；仅在明确横向拖动时接管，
        // 纵向滑动仍交回外层 ScrollView 正常滚动。
        onStartShouldSetPanResponder: () => false,
        onMoveShouldSetPanResponder: (_evt, g) =>
          !tempPending && Math.abs(g.dx) > 6 && Math.abs(g.dx) > Math.abs(g.dy) * 1.2,
        onPanResponderTerminationRequest: () => true,
        onPanResponderGrant: (evt) => {
          const t = tempAtPageX(evt.nativeEvent.pageX);
          previewRef.current = t;
          setPreview(t);
        },
        onPanResponderMove: (_evt, g) => {
          const t = tempAtPageX(g.moveX);
          previewRef.current = t;
          setPreview(t);
        },
        onPanResponderRelease: () => {
          const t = previewRef.current;
          previewRef.current = null;
          setPreview(null);
          if (t !== null) commitTemp(t);
        },
        onPanResponderTerminate: () => {
          previewRef.current = null;
          setPreview(null);
        },
      }),
    [target, tempPending],
  );

  const handleTempBarPress = (pageX: number) => {
    const t = tempAtPageX(pageX);
    if (t !== null) commitTemp(t);
  };

  // 云端专属车控分区：仅在当前车型支持时渲染，内容全空则整块不出（主车控页不加长）。
  // 前后除霜共用 `instant.hvac.hvac_defrost` 一个状态位：渲染一律取 `pendingField` 的最新值
  // （同字段多条 pending 时取 issuedAt 最新者），发令方向仍按当前渲染值取反（保持既有语义）。
  const defrostRead = runner.pendingField('instant.hvac.hvac_defrost', h?.hvac_defrost);
  const defrostOn = (defrostRead.value ?? 0) > 0;
  const hasFrontOrRearDefrost = caps.frontDeforest || caps.rearDeforest;
  const hasDefrostMirror = hasFrontOrRearDefrost || caps.mirrorHeat;
  // 分区标题按实际支持项动态：除霜+后视镜 / 仅除霜 / 仅后视镜。
  const defrostGroupTitle =
    hasFrontOrRearDefrost && caps.mirrorHeat
      ? '除霜与后视镜'
      : hasFrontOrRearDefrost
        ? '除霜'
        : '后视镜加热';
  // 「一键情景」三项按能力显隐，全不支持时连标题整组隐藏。
  const hasQuickPreset = caps.quickCool || caps.quickWarm || caps.highTemp;
  const hasSteering = caps.steeringHeat;

  interface SeatSpec {
    label: string;
    zone: SeatZone;
    kind: SeatKind;
    field: string;
    readback: number | undefined;
  }
  const seatSpecs: SeatSpec[] = [];
  if (caps.driverSeatHeat)
    seatSpecs.push({ label: '主驾加热', zone: 'driver', kind: 'heat', field: 'instant.seat.driver_seat_heat', readback: seat?.driver_seat_heat });
  if (caps.driverSeatWind)
    seatSpecs.push({ label: '主驾通风', zone: 'driver', kind: 'vent', field: 'instant.seat.driver_seat_ventilation', readback: seat?.driver_seat_ventilation });
  if (caps.passengerSeatHeat)
    seatSpecs.push({ label: '副驾加热', zone: 'passenger', kind: 'heat', field: 'instant.seat.passenger_seat_heat', readback: seat?.passenger_seat_heat });
  if (caps.passengerSeatWind)
    seatSpecs.push({ label: '副驾通风', zone: 'passenger', kind: 'vent', field: 'instant.seat.passenger_seat_ventilation', readback: seat?.passenger_seat_ventilation });
  if (caps.backSeatHeat) {
    seatSpecs.push({ label: '左后加热', zone: 'leftRear', kind: 'heat', field: 'instant.seat.left_rear_seat_heat', readback: seat?.left_rear_seat_heat });
    seatSpecs.push({ label: '右后加热', zone: 'rightRear', kind: 'heat', field: 'instant.seat.right_rear_seat_heat', readback: seat?.right_rear_seat_heat });
  }
  if (caps.backSeatWind) {
    seatSpecs.push({ label: '左后通风', zone: 'leftRear', kind: 'vent', field: 'instant.seat.left_rear_seat_ventilation', readback: seat?.left_rear_seat_ventilation });
    seatSpecs.push({ label: '右后通风', zone: 'rightRear', kind: 'vent', field: 'instant.seat.right_rear_seat_ventilation', readback: seat?.right_rear_seat_ventilation });
  }
  const hasSeat = seatSpecs.length > 0;
  const hasCloudSection = hasDefrostMirror || hasSteering || hasSeat;

  // 弹窗重开或远端目标温度变化时清掉本地乐观值，避免卡在旧预设。
  useEffect(() => {
    setTemp(null);
    // 拖动中被外部异常关闭时，残留的 preview 会覆盖 displayTemp，一并清理。
    previewRef.current = null;
    setPreview(null);
  }, [visible, remoteTemp]);

  const stateOf = (id: string) => runner.stateOf(id);

  async function changeTemp(delta: number, base: number = target) {
    if (tempPending) return;
    const next = await runner.changeTemp(base, delta);
    setTemp(next);
  }

  function runPreset(id: 'hvac.quickCool' | 'hvac.quickWarm' | 'hvac.highTemp', nextTemp: number) {
    setTemp(nextTemp);
    void runner.runId(id);
  }

  const feedback = runner.feedback
    ? { kind: runner.feedback.kind, text: `指令反馈：${runner.feedback.text}` }
    : {
        kind: 'idle' as const,
        text: `指令反馈：空调${hvacOn ? '运行中' : '已关闭'} · 目标 ${target}°C`,
      };

  return (
    <SheetShell
      visible={visible}
      onClose={onClose}
      title="空调与温控"
      maxHeight="86%"
      autoHeight
      footer={
        <FeedbackBar
          kind={feedback.kind}
          text={feedback.text}
          onDismiss={runner.feedback ? () => runner.dismissFeedback(runner.feedback?.id) : undefined}
        />
      }>
      <ScrollView
        style={{ flexShrink: 1 }}
        contentContainerClassName="px-4 py-4 gap-4"
        showsVerticalScrollIndicator={false}>
        <View className="bg-inset border border-outline-variant rounded-lg px-3.5 py-3 flex-row items-center justify-between">
          <View className="flex-1">
            <Text className="text-[11px] font-label text-on-surface-variant">实时舱内遥测</Text>
            <Text className="text-[11px] font-label text-on-surface tabular-nums mt-0.5">
              {`车内实测 ${inner}°C · 风量 ${wind} 档 · ${auto}`}
            </Text>
          </View>
          <View className="flex-row items-center gap-2.5">
            <Text className="text-[11px] font-label text-on-surface">空调开关</Text>
            <HardwareSwitch
              value={hvacOn}
              onChange={() => void runner.runId(hvacOn ? 'hvac.off' : 'hvac.on')}
              accessibilityLabel="空调开关"
            />
          </View>
        </View>

        <View className="bg-surface-container border border-outline-variant rounded-lg p-4 items-center gap-4">
          <View className="w-full flex-row items-center justify-between px-2">
            <Pressable
              onPress={() => void changeTemp(-1)}
              disabled={tempPending}
              accessibilityLabel="降低温度"
              className="w-12 h-12 rounded-full bg-inverse-surface border border-ink items-center justify-center active:translate-y-[2px]">
              <Text className="text-[22px] font-icon text-inverse-on-surface">{Icon.remove}</Text>
            </Pressable>
            <View className="items-center">
              <Text className="text-[11px] font-label text-on-surface-variant">目标温度</Text>
              <Text
                className="text-on-surface font-headline font-bold tabular-nums tracking-tight"
                style={{ fontSize: 40, lineHeight: 44 }}>
                {`${displayTemp}°C`}
              </Text>
            </View>
            <Pressable
              onPress={() => void changeTemp(1)}
              disabled={tempPending}
              accessibilityLabel="升高温度"
              className="w-12 h-12 rounded-full bg-inverse-surface border border-ink items-center justify-center active:translate-y-[2px]">
              <Text className="text-[22px] font-icon text-inverse-on-surface">{Icon.add}</Text>
            </Pressable>
          </View>

          <View className="w-full gap-2 pt-1">
            <View
              ref={barRef}
              className="w-full flex-row items-end justify-between h-6 px-1 border-b border-outline-variant pb-1.5"
              onLayout={measureBar}
              {...tempBarResponder.panHandlers}>
              <Pressable
                onPress={(evt) => handleTempBarPress(evt.nativeEvent.pageX)}
                accessibilityRole="adjustable"
                accessibilityLabel={`目标温度 ${displayTemp} 摄氏度`}
                accessibilityHint="左右拖动或点选刻度条调整温度"
                className="absolute inset-0"
              />
              {Array.from({ length: 15 }).map((_, index) => {
                const value = 16 + index;
                const current = value === displayTemp;
                return (
                  <View
                    key={value}
                    pointerEvents="none"
                    style={{
                      width: current ? 4 : 1,
                      height: current ? 16 : value % 2 === 0 ? 10 : 6,
                      backgroundColor: current
                        ? palette.accent
                        : value % 2 === 0
                          ? palette['on-surface-variant']
                          : palette['outline-variant'],
                    }}
                  />
                );
              })}
            </View>
            <View className="w-full flex-row justify-between items-center">
              <Text className="text-[11px] font-label text-on-surface-variant">16°C</Text>
              <Text className="text-[11px] font-label text-on-surface-variant">
                点选或横拖调温 · 16°C–30°C · 步进 1°C
              </Text>
              <Text className="text-[11px] font-label text-on-surface-variant">30°C</Text>
            </View>
          </View>
        </View>

        {hasQuickPreset ? (
          <View className="gap-2">
            <Text className="text-[11px] font-label text-on-surface-variant">
              一键情景（预设直达 · 含 32°C 强效档）
            </Text>
            <View className="flex-row gap-2.5">
              {caps.quickCool ? (
                <PresetKeycap
                  label="极速降温"
                  temp="18°C"
                  pending={stateOf('hvac.quickCool') === 'pending'}
                  onPress={() => runPreset('hvac.quickCool', 18)}
                />
              ) : null}
              {caps.quickWarm ? (
                <PresetKeycap
                  label="极速升温"
                  temp="32°C"
                  pending={stateOf('hvac.quickWarm') === 'pending'}
                  onPress={() => runPreset('hvac.quickWarm', 32)}
                />
              ) : null}
              {caps.highTemp ? (
                <PresetKeycap
                  label="高温抑菌"
                  temp="32°C"
                  pending={stateOf('hvac.highTemp') === 'pending'}
                  onPress={() => runPreset('hvac.highTemp', 32)}
                />
              ) : null}
            </View>
          </View>
        ) : null}

        {hasDefrostMirror ? (
          <CloudGroup title={defrostGroupTitle}>
            {caps.frontDeforest ? (
              <View className="flex-row items-center justify-between py-1.5">
                <View className="flex-row items-center gap-1.5">
                  <Text className="text-[12px] font-body text-on-surface">前挡除霜</Text>
                  {defrostRead.pending ? (
                    <Text
                      className="text-[11px] font-label"
                      style={{ color: palette['accent-ink'] }}>
                      待确认
                    </Text>
                  ) : null}
                </View>
                <HardwareSwitch
                  value={defrostOn}
                  onChange={(next) => void runner.runId(`hvac.defrostFront.${next ? 'on' : 'off'}`)}
                  accessibilityLabel="前挡除霜"
                />
              </View>
            ) : null}
            {caps.rearDeforest ? (
              <View className="flex-row items-center justify-between py-1.5">
                <View className="flex-row items-center gap-1.5">
                  <Text className="text-[12px] font-body text-on-surface">后挡除霜</Text>
                  {defrostRead.pending ? (
                    <Text
                      className="text-[11px] font-label"
                      style={{ color: palette['accent-ink'] }}>
                      待确认
                    </Text>
                  ) : null}
                </View>
                <HardwareSwitch
                  value={defrostOn}
                  onChange={(next) => void runner.runId(`hvac.defrostRear.${next ? 'on' : 'off'}`)}
                  accessibilityLabel="后挡除霜"
                />
              </View>
            ) : null}
            {caps.frontDeforest && caps.rearDeforest ? (
              <Text className="text-[11px] font-label text-on-surface-variant">
                前后除霜共用状态回读，开启任一路均显示为开
              </Text>
            ) : null}
            {caps.mirrorHeat ? (
              <View className="flex-row items-center justify-between py-1.5">
                <Text className="text-[12px] font-body text-on-surface">后视镜加热</Text>
                <View className="flex-row gap-2 w-32">
                  <ReceiptKeycap
                    label="开"
                    pending={stateOf('mirror.heatOn') === 'pending'}
                    onPress={() => void runner.runId('mirror.heatOn')}
                  />
                  <ReceiptKeycap
                    label="关"
                    pending={stateOf('mirror.heatOff') === 'pending'}
                    onPress={() => void runner.runId('mirror.heatOff')}
                  />
                </View>
              </View>
            ) : null}
          </CloudGroup>
        ) : null}

        {hasSteering ? (
          <CloudGroup title="方向盘加热">
            <View className="flex-row items-center justify-between py-1.5">
              <Text className="text-[12px] font-body text-on-surface">方向盘加热</Text>
              <View className="flex-row gap-2 w-32">
                <ReceiptKeycap
                  label="开"
                  pending={stateOf('steering.heatOn') === 'pending'}
                  onPress={() => void runner.runId('steering.heatOn')}
                />
                <ReceiptKeycap
                  label="关"
                  pending={stateOf('steering.heatOff') === 'pending'}
                  onPress={() => void runner.runId('steering.heatOff')}
                />
              </View>
            </View>
          </CloudGroup>
        ) : null}

        {hasSeat ? (
          <CloudGroup title="座椅加热/通风">
            {seatSpecs.map((spec) => {
              const read = runner.pendingField(spec.field, spec.readback);
              return (
                <View key={spec.field} className="gap-1 py-1">
                  <Text className="text-[11px] font-label text-on-surface">{spec.label}</Text>
                  <SeatLevelCapsule
                    testID={`seat-level-${spec.zone}-${spec.kind}`}
                    value={(read.value ?? 0) as 0 | 1 | 2 | 3}
                    pending={read.pending}
                    onChange={(mode) =>
                      void runner.run(seatCommand(spec.zone, spec.kind, mode, caps.seatZoneCmdType[spec.zone]))
                    }
                  />
                </View>
              );
            })}
          </CloudGroup>
        ) : null}

        {hasCloudSection ? (
          <View className="gap-1 pt-1">
            <Text className="text-[11px] font-label text-on-surface-variant">
              理论兼容项未实车验证，异常可导出日志反馈
            </Text>
            {onShareLog ? (
              <Pressable
                onPress={onShareLog}
                accessibilityRole="button"
                accessibilityLabel="导出诊断日志"
                className="self-start min-h-[44px] justify-center active:translate-y-[1px]">
                <Text
                  className="text-[12px] font-label underline"
                  style={{ color: palette['accent-ink'] }}>
                  导出诊断日志
                </Text>
              </Pressable>
            ) : null}
          </View>
        ) : null}
      </ScrollView>
    </SheetShell>
  );
}

function CloudGroup({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <View className="border-t border-outline-variant pt-3 gap-1">
      <View className="flex-row items-center gap-1.5">
        <Text className="text-[11px] font-label text-on-surface-variant">{title}</Text>
        <AppOnlyTag label="理论兼容" tone="neutral" />
      </View>
      {children}
    </View>
  );
}

function ReceiptKeycap({
  label,
  pending,
  onPress,
}: {
  label: string;
  pending: boolean;
  onPress: () => void;
}) {
  return (
    <Keycap
      onPress={onPress}
      disabled={pending}
      accessibilityLabel={label}
      className="flex-1 min-h-[44px] items-center justify-center rounded bg-surface-container-low"
      radius={6}>
      {pending ? (
        <SpinnerIcon size={16} className="text-on-surface" />
      ) : (
        <Text className="text-[13px] font-label text-on-surface" numberOfLines={1}>
          {label}
        </Text>
      )}
    </Keycap>
  );
}

function PresetKeycap({
  label,
  temp,
  pending,
  onPress,
}: {
  label: string;
  temp: string;
  pending: boolean;
  onPress: () => void;
}) {
  return (
    <Keycap
      onPress={onPress}
      disabled={pending}
      accessibilityLabel={label}
      className="flex-1 items-center justify-center gap-1 py-3 px-2 rounded-lg bg-surface-container-low"
      radius={8}>
      {pending ? (
        <SpinnerIcon size={16} className="text-on-surface" />
      ) : (
        <Text className="text-[15px] font-headline text-on-surface">{label}</Text>
      )}
      <Text className="text-[11px] font-label text-on-surface-variant tabular-nums">{temp}</Text>
    </Keycap>
  );
}
