import type { ReactNode } from 'react';
import { Text, View } from 'react-native';
import type { Vehicle, VehicleStatus } from '@xpeng/protocol/src/vehicles';
import { resolveCloudCapabilities, type CloudCapabilities } from '@xpeng/protocol/src/cloud-capability';
import { ScreenScroll, SectionLabel } from '../components';
import { usePalette } from '../../core/theme';
import {
  buildChargeGaugeLayout,
  chargeTickColor,
  formatTotalMileage,
  mileageFontSize,
  CHARGE_LABEL_FONT_SIZE,
  CHARGE_LABEL_LETTER_SPACING,
  CHARGE_LABEL_SLOT_WIDTH,
  type ChargeGaugeLabel,
  type ChargeGaugeLayout,
} from '../vehicle-summary';

const EMPTY = '—';

/** 三列仪表数值行统一高度：28px 字号的字体盒（asc 0.984 + desc 0.292 = 1.276em ≈ 35.7px）。 */
const VALUE_ROW_HEIGHT = 36;
/** SpaceGrotesk 基线到行盒底边的距离比例（hhea descent 0.292em），用于跨字号对齐基线。 */
const GLYPH_DESCENT_EM = 0.292;
/** 三列数值的基准字号：所有字号阶梯都按它的基线对齐。 */
const VALUE_BASE_FONT_SIZE = 28;
/** 轨道高度（h-5 = 20px）与主/次刻度高度。 */
const TRACK_HEIGHT = 20;
const MAJOR_TICK_HEIGHT = 12;
const MINOR_TICK_HEIGHT = 7;

type Scalar = number | string | null | undefined;

function readout(value: Scalar, unit = ''): string {
  const text = value === null || value === undefined || value === '' ? EMPTY : String(value);
  return unit ? `${text} ${unit}` : text;
}

function minutes(value: Scalar): string {
  if (value === null || value === undefined || value === '') return EMPTY;
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? `${n} 分钟` : '未充电';
}

function portText(value?: number): string {
  if (value === undefined) return EMPTY;
  return value === 0 ? '已关闭' : '已打开';
}

function keepWarmText(value?: number): string {
  if (value === undefined) return EMPTY;
  return value === 0 ? '待机' : '保温中';
}

function formatChargeDuration(ms?: number): string {
  if (ms === undefined || ms <= 0) return EMPTY;
  return `${Math.round(ms / 60000)} min`;
}

function formatCompleteTime(ts?: number): string {
  if (ts === undefined || ts <= 0) return EMPTY;
  const d = new Date(ts);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

function pressureBar(kpa?: number): string {
  return kpa === undefined ? EMPTY : (kpa / 100).toFixed(1);
}

function compass(angle?: number): string {
  if (angle === undefined) return EMPTY;
  const names = ['北', '东北', '东', '东南', '南', '西南', '西', '西北'];
  return names[Math.round((((angle % 360) + 360) % 360) / 45) % 8];
}

function coordText(type?: number): string {
  if (type === undefined) return EMPTY;
  if (type === 2) return 'GCJ-02';
  return String(type);
}

function powerText(state?: number): string {
  if (state === undefined) return EMPTY;
  return state === 0 ? '已下电' : '已上电';
}

function Metric({
  label,
  value,
  unit,
  valueFontSize = 28,
  borderRight,
  testID,
  accessibilityLabel,
}: {
  label: string;
  value: string;
  unit?: string;
  valueFontSize?: number;
  borderRight?: boolean;
  testID?: string;
  accessibilityLabel?: string;
}) {
  const palette = usePalette();
  return (
    <View
      className="flex-1 p-2.5 justify-between"
      style={{
        borderRightWidth: borderRight ? 1 : 0,
        borderRightColor: palette['outline-variant'],
      }}>
      {/* 小标题也必须单行限缩放：系统大字下折行会把数值行顶下去，三列底对齐随之破掉。 */}
      <Text
        className="text-[11px] font-label text-on-surface-variant mb-1"
        numberOfLines={1}
        maxFontSizeMultiplier={1.15}>
        {label}
      </Text>
      {/* 三列共用同一行盒高度：小字号按 descent 差额补底边距，数字底边严格齐平。 */}
      <View className="flex-row items-end" style={{ height: VALUE_ROW_HEIGHT }}>
        <Text
          className="font-headline font-bold text-on-surface tabular-nums"
          style={{
            fontSize: valueFontSize,
            includeFontPadding: false,
            paddingBottom: Math.round(GLYPH_DESCENT_EM * (VALUE_BASE_FONT_SIZE - valueFontSize)),
          }}
          numberOfLines={1}
          ellipsizeMode="clip"
          maxFontSizeMultiplier={1}
          testID={testID}
          accessibilityLabel={accessibilityLabel}>
          {value}
          {unit ? <Text className="text-[11px] font-label font-normal text-on-surface-variant">{` ${unit}`}</Text> : null}
        </Text>
      </View>
    </View>
  );
}

/**
 * 绝对定位在 `pct` 处的元素左边缘：贴住 0%/100% 的首尾元素向内收，不裁出轨道。
 *
 * 刻度、上限标线、底部标值全部走这一个换算，保证三条图层共享同一个坐标系。
 */
function anchoredLeft(pct: number, width: number, align: 'start' | 'center' | 'end' = 'center') {
  if (align === 'start') return { left: `${pct}%` as const, marginLeft: 0 };
  if (align === 'end') return { left: `${pct}%` as const, marginLeft: -width };
  if (pct <= 0) return { left: 0, marginLeft: 0 };
  if (pct >= 100) return { left: `${pct}%` as const, marginLeft: -width };
  return { left: `${pct}%` as const, marginLeft: -width / 2 };
}

/**
 * 充电上限卡片：填充条、11 根刻度、上限竖线、底部标值全部按同一个 `pct` 换算像素。
 *
 * 刻度配色由 `chargeTickColor()` 按「是否被电量覆盖」分色（浅色下填充与旧刻度同色，
 * 有电区刻度会隐身），50% 主刻度另用 2px 宽 + 12px 高与次刻度拉开层次。
 */
function ChargeLimitCard({ layout }: { layout: ChargeGaugeLayout }) {
  const palette = usePalette();
  const { socPct, limitPct, socExceedsLimit, ticks, labels } = layout;
  const socText = socPct === null ? EMPTY : `${Math.round(socPct)}%`;
  const limitText = limitPct === null ? EMPTY : `${Math.round(limitPct)}%`;

  return (
    <View
      className="mt-3 bg-surface-container border border-outline-variant p-3"
      testID="status-charge-card"
      accessibilityLabel={`充电上限标尺：当前电量 ${socText}，充电上限 ${limitText}${
        socExceedsLimit ? '，已超出上限' : ''
      }`}>
      <View className="flex-row items-center justify-between mb-2">
        <Text className="text-[11px] font-label text-on-surface" testID="status-charge-soc" numberOfLines={1}>
          {`当前电量 ${socText}`}
        </Text>
        <Text
          className="text-[11px] font-label text-on-surface-variant"
          testID="status-charge-limit"
          numberOfLines={1}>
          {`充电上限 · 只读 ${limitText}`}
        </Text>
      </View>
      {/*
        轨道本身不画边框：边框会把内容原点右移 1px，而底部标值行没有边框，两者
        的 pct → 像素就差了 1px。改画一层绝对定位的边框覆盖层，四个图层共享同一基准。
      */}
      <View
        className="relative w-full bg-surface-dim overflow-hidden"
        style={{ height: TRACK_HEIGHT }}
        testID="status-charge-gauge">
        {socPct !== null ? (
          <View
            style={{
              position: 'absolute',
              left: 0,
              top: 0,
              bottom: 0,
              width: `${socPct}%`,
              backgroundColor: palette.ink,
            }}
            testID="status-charge-fill"
          />
        ) : null}
        {ticks.map((tick) => {
          const width = tick.isMajor ? 2 : 1;
          return (
            <View
              key={`tick-${tick.pct}`}
              style={{
                position: 'absolute',
                bottom: 0,
                width,
                height: tick.isMajor ? MAJOR_TICK_HEIGHT : MINOR_TICK_HEIGHT,
                backgroundColor: chargeTickColor(palette, tick, socPct),
                zIndex: 2,
                ...anchoredLeft(tick.pct, width),
              }}
            />
          );
        })}
        {limitPct !== null ? (
          <>
            <View
              style={{
                position: 'absolute',
                top: 0,
                bottom: 0,
                width: 2,
                backgroundColor: palette.accent,
                zIndex: 3,
                ...anchoredLeft(limitPct, 2),
              }}
              testID="status-charge-limit-marker"
            />
            {/* 顶部指示块：电量超过上限时也能一眼找到目标上限的位置。 */}
            <View
              style={{
                position: 'absolute',
                top: 0,
                width: 8,
                height: 4,
                backgroundColor: palette.accent,
                zIndex: 4,
                ...anchoredLeft(limitPct, 8),
              }}
            />
          </>
        ) : null}
        <View
          className="absolute inset-0 border border-outline-variant"
          style={{ zIndex: 1 }}
          pointerEvents="none"
        />
      </View>
      <View className="relative mt-1" style={{ height: 14 }}>
        {labels.map((label: ChargeGaugeLabel) => (
          <View
            key={`${label.isLimit ? 'limit' : 'anchor'}-${label.pct}`}
            style={{
              position: 'absolute',
              top: 0,
              width: CHARGE_LABEL_SLOT_WIDTH,
              alignItems:
                label.align === 'start' ? 'flex-start' : label.align === 'center' ? 'center' : 'flex-end',
              ...anchoredLeft(label.pct, CHARGE_LABEL_SLOT_WIDTH, label.align),
            }}>
            <Text
              className="font-label"
              style={{
                fontSize: CHARGE_LABEL_FONT_SIZE,
                letterSpacing: CHARGE_LABEL_LETTER_SPACING,
                color: label.isLimit ? palette['on-primary-container'] : palette['on-surface-variant'],
                fontWeight: label.isLimit ? '700' : '400',
              }}
              numberOfLines={1}
              maxFontSizeMultiplier={1}
              testID={label.isLimit ? 'status-charge-limit-label' : undefined}>
              {label.text}
            </Text>
          </View>
        ))}
      </View>
    </View>
  );
}

function SpecRow({ label, value, last }: { label: string; value: string; last?: boolean }) {
  const palette = usePalette();
  return (
    <View
      className="flex-row items-center justify-between py-2"
      style={last ? undefined : { borderBottomWidth: 1, borderBottomColor: palette['outline-variant'] }}>
      <Text className="text-[12px] font-body text-on-surface-variant flex-shrink">{label}</Text>
      <Text
        className="text-[11px] font-label text-on-surface tabular-nums flex-shrink ml-3 text-right"
        numberOfLines={1}>
        {value}
      </Text>
    </View>
  );
}

function StatCell({
  label,
  value,
  borderRight,
  borderBottom,
}: {
  label: string;
  value: string;
  borderRight?: boolean;
  borderBottom?: boolean;
}) {
  const palette = usePalette();
  return (
    <View
      className="flex-1 p-3"
      style={{
        borderRightWidth: borderRight ? 1 : 0,
        borderRightColor: palette['outline-variant'],
        borderBottomWidth: borderBottom ? 1 : 0,
        borderBottomColor: palette['outline-variant'],
      }}>
      <Text className="text-[11px] font-label text-on-surface-variant mb-1">{label}</Text>
      <Text className="text-[13px] font-label font-bold text-on-surface tabular-nums" numberOfLines={1}>
        {value}
      </Text>
    </View>
  );
}

function Wireframe() {
  return (
    <View style={{ width: 112, height: 176 }}>
      {/* 车身 */}
      <View
        className="absolute border border-ink bg-surface-container"
        style={{ left: 22, right: 22, top: 10, bottom: 10, borderRadius: 24 }}
      />
      {/* 前后风挡 */}
      <View className="absolute border border-ink bg-inset" style={{ left: 29, right: 29, top: 38, height: 22 }} />
      <View className="absolute border border-ink bg-inset" style={{ left: 29, right: 29, top: 118, height: 22 }} />
      {/* 车顶 */}
      <View className="absolute border border-ink" style={{ left: 34, right: 34, top: 62, height: 54 }} />
      {/* 中轴虚线 */}
      <View
        className="absolute border-l border-ink"
        style={{ left: 56, top: 16, height: 146, borderStyle: 'dashed', opacity: 0.5 }}
      />
      {/* 轮子 */}
      <View className="absolute border border-ink bg-surface-variant" style={{ left: 12, top: 28, width: 9, height: 28 }} />
      <View className="absolute border border-ink bg-surface-variant" style={{ right: 12, top: 28, width: 9, height: 28 }} />
      <View className="absolute border border-ink bg-surface-variant" style={{ left: 12, bottom: 28, width: 9, height: 28 }} />
      <View className="absolute border border-ink bg-surface-variant" style={{ right: 12, bottom: 28, width: 9, height: 28 }} />
      {/* 后视镜 */}
      <View className="absolute border border-ink bg-inset" style={{ left: 14, top: 56, width: 8, height: 7 }} />
      <View className="absolute border border-ink bg-inset" style={{ right: 14, top: 56, width: 8, height: 7 }} />
    </View>
  );
}

function Panel({ children }: { children: ReactNode }) {
  return <View className="bg-surface-container border border-outline-variant">{children}</View>;
}

export function StatusScreen({
  status,
  bottomInset,
  vehicle,
  capabilityTypeCodeOverride = null,
  caps: capsProp = null,
  cloudOffline = false,
}: {
  status: VehicleStatus | null;
  bottomInset: number;
  /** 用于按车型能力展开座椅只读展示；未传时回退现有主驾展示。 */
  vehicle?: Vehicle;
  /** 仅调试接缝：只覆盖能力判定用的车型代号，不替换真实 vehicle。 */
  capabilityTypeCodeOverride?: string | null;
  /** 仅调试接缝：App 按覆盖车型 + function 预设算好的能力表透传；未传时组件自行解析。 */
  caps?: CloudCapabilities | null;
  /** 离线降级态：当前无法连接小鹏云，读数为缓存/非实时。 */
  cloudOffline?: boolean;
}) {
  const palette = usePalette();
  // 能力表优先用 App 透传的（Debug function 预设）；未传时按覆盖车型代号自行解析。
  const caps =
    capsProp ??
    resolveCloudCapabilities({
      vehicleTypeCode: capabilityTypeCodeOverride ?? vehicle?.vehicleTypeCode ?? '',
      function: vehicle?.function,
    });
  const charge = status?.instant?.charge;
  const odometer = status?.instant?.odometer;
  const tpms = status?.instant?.tpms;
  const power = status?.instant?.power;
  const stats = status?.instant?.chargeStatistics;
  const drive = status?.interval?.drive;
  const ext = status?.instant?.ext;
  const seat = status?.instant?.seat;

  const soc = charge?.battery_soc;
  const limit = charge?.max_range_charge;
  const gauge = buildChargeGaugeLayout(soc, limit);
  const mileage = formatTotalMileage(odometer?.total_mileage);
  const mileageText = mileage?.text ?? EMPTY;
  const mileageSize = mileageFontSize(mileage?.digits ?? 1);
  const tpmsValues = [
    tpms?.tpms_pressure_fl_warn,
    tpms?.tpms_pressure_fr_warn,
    tpms?.tpms_pressure_rl_warn,
    tpms?.tpms_pressure_rr_warn,
  ];
  const tpmsNormal =
    tpmsValues.some((v) => v === undefined)
      ? null
      : tpmsValues.every((v) => v === 0);
  const remoteStart = power?.remote_start_status;
  const sentinel = ext?.soldier_camera_status;
  const sensitivity = ext?.sentinel_mode_sensitivity;

  // 座椅只读展示：按车型能力展开已支持座区；无 vehicle 或无可支持座区时回退现有主驾展示。
  const seatLevel = (v: number | undefined): string =>
    v === undefined ? EMPTY : v > 0 ? `${v} 档` : '关';
  const seatRows: Array<{ label: string; value: string }> = [];
  if (vehicle) {
    if (caps.driverSeatHeat)
      seatRows.push({ label: '主驾加热', value: seatLevel(seat?.driver_seat_heat) });
    if (caps.driverSeatWind)
      seatRows.push({ label: '主驾通风', value: seatLevel(seat?.driver_seat_ventilation) });
    if (caps.passengerSeatHeat)
      seatRows.push({ label: '副驾加热', value: seatLevel(seat?.passenger_seat_heat) });
    if (caps.passengerSeatWind)
      seatRows.push({ label: '副驾通风', value: seatLevel(seat?.passenger_seat_ventilation) });
    if (caps.backSeatHeat) {
      seatRows.push({ label: '左后加热', value: seatLevel(seat?.left_rear_seat_heat) });
      seatRows.push({ label: '右后加热', value: seatLevel(seat?.right_rear_seat_heat) });
    }
    if (caps.backSeatWind) {
      seatRows.push({ label: '左后通风', value: seatLevel(seat?.left_rear_seat_ventilation) });
      seatRows.push({ label: '右后通风', value: seatLevel(seat?.right_rear_seat_ventilation) });
    }
  }
  if (seatRows.length === 0) {
    seatRows.push({
      label: '主驾座椅',
      // 只有两个字段都读到了才敢断言开/关：`seat` 对象存在但子字段缺失时输出
      // 「加热关 · 通风关」等于把「不知道」说成「已关闭」（与车控页电量行同一类假事实）。
      value:
        seat === undefined ||
        seat.driver_seat_heat === undefined ||
        seat.driver_seat_ventilation === undefined
          ? EMPTY
          : `${seat.driver_seat_heat > 0 ? '加热开' : '加热关'} · ${
              seat.driver_seat_ventilation > 0 ? '通风开' : '通风关'
            }`,
    });
  }
  const sysRows: Array<{ label: string; value: string }> = [
    {
      label: '远程启动',
      value: remoteStart === undefined ? EMPTY : remoteStart === 1 ? '运行中' : '未启动',
    },
    {
      label: '哨兵影像',
      value: sentinel === undefined ? EMPTY : sentinel === 1 ? '开启' : '关闭',
    },
    {
      label: '哨兵灵敏度',
      value:
        sensitivity === undefined
          ? EMPTY
          : (['低', '中', '高'] as const)[sensitivity - 1] ?? String(sensitivity),
    },
    {
      label: '维修模式',
      value: ext?.repairMode === undefined ? EMPTY : ext.repairMode === 1 ? '开启' : '关闭',
    },
    ...seatRows,
  ];

  return (
    <ScreenScroll bottomInset={bottomInset}>
      {cloudOffline ? (
        <View
          testID="status-offline-banner"
          className="mb-4 rounded-box border border-outline-variant bg-surface-container-highest px-4 py-3"
          accessibilityRole="text">
          <Text className="text-[13px] font-body font-bold text-on-surface">
            当前离线：无法连接小鹏云
          </Text>
          <Text className="mt-1 text-[12px] font-body text-on-surface-variant leading-relaxed">
            车辆状态可能不是实时数据，仅近车蓝牙与私桩可用。
          </Text>
        </View>
      ) : null}
      <View className="mb-5">
        <SectionLabel
          right={<Text className="text-[11px] font-label text-on-surface-variant">只读遥测</Text>}>
          电池与充电系统
        </SectionLabel>
        <Panel>
          <View className="flex-row">
            <Metric
              label="剩余续航 (km)"
              value={readout(odometer?.avalible_driving_distance === undefined ? undefined : Math.round(odometer.avalible_driving_distance))}
              borderRight
            />
            <Metric label="电量 (%)" value={readout(soc)} borderRight />
            <Metric
              label="总里程 (km)"
              value={mileageText}
              valueFontSize={mileageSize}
              testID="status-total-mileage"
              accessibilityLabel={`总里程 ${mileageText === EMPTY ? EMPTY : `${mileageText} 公里`}`}
            />
          </View>
        </Panel>

        <ChargeLimitCard layout={gauge} />

        <View className="mt-3 border-t border-outline-variant">
          <SpecRow label="快充口状态" value={portText(charge?.fast_charge_port_status)} />
          <SpecRow label="慢充口状态" value={portText(charge?.slow_charge_port_status)} />
          <SpecRow label="预计充满" value={minutes(charge?.time_to_complete_charge_min)} />
          <SpecRow
            label="预约充电"
            value={
              charge?.reserve_charge_start_time === undefined ||
              charge.reserve_charge_start_time === ''
                ? '未设置'
                : charge.reserve_charge_start_time
            }
          />
          <SpecRow label="电池保温" value={keepWarmText(charge?.battery_keep_warm_status)} last />
        </View>
      </View>

      <View className="mb-5">
        <SectionLabel
          right={<Text className="text-[11px] font-label text-on-surface-variant">最近一次</Text>}>
          上次充电统计
        </SectionLabel>
        <View className="border border-outline-variant bg-surface-container">
          <View className="flex-row">
            <StatCell
              label="用电量"
              value={
                stats?.usageElectricity === undefined
                  ? EMPTY
                  : `${stats.usageElectricity.toFixed(1)} kWh`
              }
              borderRight
              borderBottom
            />
            <StatCell label="充电时长" value={formatChargeDuration(stats?.chargeTime)} borderBottom />
          </View>
          <View className="flex-row">
            <StatCell label="完成时间" value={formatCompleteTime(stats?.completeTime)} borderRight />
            <StatCell
              label="增加续航"
              value={stats?.addedRange === undefined ? EMPTY : `+${stats.addedRange} km`}
            />
          </View>
        </View>
      </View>

      <View className="mb-5">
        <SectionLabel
          right={
            <View className="flex-row items-center gap-1.5">
              <View
                className="w-1.5 h-1.5 rounded-full"
                style={{
                  backgroundColor:
                    tpmsNormal === null
                      ? palette.outline
                      : tpmsNormal
                        ? palette['secondary-fixed']
                        : palette.error,
                }}
              />
              <Text className="text-[11px] font-label text-on-surface-variant">
                {tpmsNormal === null ? EMPTY : tpmsNormal ? '四轮正常' : '胎压异常'}
              </Text>
            </View>
          }>
          四轮胎压监测
        </SectionLabel>
        <View className="bg-surface-container border border-outline-variant p-3">
          <View className="flex-row items-center gap-2">
            <View className="flex-1 justify-between h-44 py-2">
              <TireCell label="左前 FL" value={pressureBar(tpms?.tpms_pressure_fl)} />
              <TireCell label="左后 RL" value={pressureBar(tpms?.tpms_pressure_rl)} />
            </View>
            <View className="items-center justify-center">
              <Wireframe />
            </View>
            <View className="flex-1 justify-between h-44 py-2">
              <TireCell label="右前 FR" value={pressureBar(tpms?.tpms_pressure_fr)} right />
              <TireCell label="右后 RR" value={pressureBar(tpms?.tpms_pressure_rr)} right />
            </View>
          </View>
        </View>
      </View>

      <View className="mb-5">
        <SectionLabel
          right={<Text className="text-[11px] font-label text-on-surface-variant">GNSS</Text>}>
          定位与行驶遥测
        </SectionLabel>
        <View className="border-t border-outline-variant">
          <SpecRow
            label="经纬度"
            value={
              drive?.latitude === undefined || drive?.longitude === undefined
                ? EMPTY
                : `${drive.latitude.toFixed(4)}°N, ${drive.longitude.toFixed(4)}°E`
            }
          />
          <SpecRow
            label="航向角"
            value={drive?.angle === undefined ? EMPTY : `${drive.angle}° ${compass(drive.angle)}`}
          />
          <SpecRow
            label="车速"
            value={drive?.speed === undefined ? EMPTY : `${drive.speed} km/h`}
          />
          <SpecRow label="坐标系" value={coordText(drive?.coordType)} />
          <SpecRow label="电源状态" value={powerText(power?.car_power_state)} last />
        </View>
      </View>

      <View>
        <SectionLabel
          right={<Text className="text-[11px] font-label text-on-surface-variant">SYS-REG</Text>}>
          低频只读状态
        </SectionLabel>
        <View className="border-t border-outline-variant">
          {sysRows.map((row, index) => (
            <SpecRow
              key={row.label}
              label={row.label}
              value={row.value}
              last={index === sysRows.length - 1}
            />
          ))}
        </View>
      </View>
    </ScreenScroll>
  );
}

function TireCell({ label, value, right }: { label: string; value: string; right?: boolean }) {
  return (
    <View
      className="bg-surface-dim border border-outline-variant p-2"
      style={{ alignItems: right ? 'flex-end' : 'flex-start' }}>
      <Text className="text-[11px] font-label text-on-surface-variant">{label}</Text>
      <Text className="text-[13px] font-label font-bold text-on-surface tabular-nums mt-0.5">
        {value}
        <Text className="text-[11px] font-label font-normal text-on-surface-variant"> bar</Text>
      </Text>
    </View>
  );
}
