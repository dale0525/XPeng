/**
 * 车况摘要的纯函数：只读展示用，不发起任何指令。
 *
 * 单独成文件是为了让「五门是否全关」「车窗平均开度」「充电上限标尺」这些边界能被
 * 单测覆盖：旧版把尾门漏在五门之外，导致尾门开着也显示「全关」；充电上限标尺则把
 * `undefined` 之外的所有脏值都当成 0% 画了出来。
 */
import type { VehicleStatus } from '@xpeng/protocol/src/vehicles';
import type { BleV2UiState } from '../core/ble';
import type { LinkState } from '../core/car';

const DASH = '—';

/** 可接受的遥测入参：只有有限数字才算「有值」。 */
type Numeric = number | null | undefined;

/**
 * 只有 `typeof === 'number' && Number.isFinite` 才认。
 *
 * 旧判据是 `=== undefined`，于是 `null` / `NaN` / `Infinity` 全被 `clamp()` 变成 0：
 * 充电上限会凭空画一条贴在 0% 的橙线，总里程会显示成 `NaN`。
 */
function finiteOrNull(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function clampPct(value: number): number {
  return Math.max(0, Math.min(100, value));
}

export function fiveDoorText(status: VehicleStatus | null): string {
  const door = status?.instant?.door;
  if (!door) return DASH;
  const values = [
    door.driver_door_ajar_st,
    door.passenger_door_ajar_st,
    door.rear_left_door_ajar_st,
    door.rear_right_door_ajar_st,
    door.trunk_ajar_st,
  ];
  if (values.some((v) => typeof v !== 'number')) return DASH;
  return values.every((v) => v === 0) ? '全关' : '未全关';
}

export function windowPercent(status: VehicleStatus | null): string {
  const w = status?.instant?.window;
  if (!w) return DASH;
  const values = [
    w.front_left_window_position,
    w.front_right_window_position,
    w.rear_left_window_position,
    w.rear_right_window_position,
  ];
  if (values.some((v) => typeof v !== 'number')) return DASH;
  return String(Math.round(values.reduce((sum, v) => sum + v, 0) / values.length));
}

/** 车控页电量条格数（与旧版 40 格一致）。 */
export const SOC_TICK_COUNT = 40;

export interface BatteryReadout {
  /** 是否真的有电量读数（`soc === 0` 也算有；只有缺失/null/NaN 才算无）。 */
  known: boolean;
  /** `'68%'` / `'—'`。 */
  socText: string;
  /** 是否在充电（充电时长为正数）。 */
  charging: boolean;
  /** `'充电中 · 约 N 分钟充满'` / `'未充电'` / `null`（无充电时长时不说未充电）。 */
  chargeText: string | null;
  /** 电量行完整文案：`'SOC 68% · 未充电'` / `'SOC —'`。 */
  socLine: string;
  /** 已亮格数；无读数恒为 0，调用方要另搞置灰以区分真实 0%。 */
  filledTicks: number;
}

/**
 * 车控页电量读数摘要（纯函数，UI 与单测共用）。
 *
 * 重点是不伪造事实：
 * - 无电量 → `SOC —`（不带 `%`，也不带「未充电」）；
 * - 有电量但没读到充电时长 → 只输出 `SOC <n>%`，不断言「未充电」；
 * - 真实 0% → `known === true`、`SOC 0%`，与无读数可区分。
 */
export function batteryReadout(
  charge?: {
    battery_soc?: Numeric;
    time_to_complete_charge_min?: Numeric;
  } | null,
): BatteryReadout {
  const soc = finiteOrNull(charge?.battery_soc);
  const known = soc !== null;
  const socText = known ? `${soc}%` : DASH;
  const chargeMin = finiteOrNull(charge?.time_to_complete_charge_min);
  const charging = chargeMin !== null && chargeMin > 0;
  const chargeText =
    chargeMin === null ? null : charging ? `充电中 · 约 ${chargeMin} 分钟充满` : '未充电';
  const socLine = !known
    ? `SOC ${DASH}`
    : chargeText
      ? `SOC ${socText} · ${chargeText}`
      : `SOC ${socText}`;
  const filledTicks = known
    ? Math.round((Math.max(0, Math.min(100, soc)) / 100) * SOC_TICK_COUNT)
    : 0;
  return { known, socText, charging, chargeText, socLine, filledTicks };
}

/**
 * 充电上限刻度：缺失时 `socPct` / `limitPct` 为 null，调用方不得渲染填充或
 * 橙色上限标线（旧版只判 undefined，`null` / `NaN` 会被夹成 0 假画一条 0% 橙线）。
 */
export function chargeGauge(soc?: Numeric, limit?: Numeric): {
  socPct: number | null;
  limitPct: number | null;
} {
  const s = finiteOrNull(soc);
  const l = finiteOrNull(limit);
  return {
    socPct: s === null ? null : clampPct(s),
    limitPct: l === null ? null : clampPct(l),
  };
}

/** 标尺长度：0%~100% 之间 10% 一格，共 11 根。 */
export const CHARGE_TICK_COUNT = 11;

/** 底部标值的字号（px）与字距（px）。 */
export const CHARGE_LABEL_FONT_SIZE = 9;
/** SpaceMono 实测等宽字宽（`0` / `9` / `%` / 粗体全为 0.612em）。 */
export const CHARGE_LABEL_CHAR_EM = 0.612;
/**
 * 标值字距。负值用于在 360dp 窄屏下给 `90%(center)` 与 `100%(end)` 挤出正向间隙：
 * 9px 下 `90%` 半宽 8.3 + `100%` 宽 22.0 恰好等于 90% 与 100% 的间距 30.2，
 * 不留字距两者会贴在一起。
 */
export const CHARGE_LABEL_LETTER_SPACING = -0.4;
/** 底部标值的绝对定位槽宽：容纳 9px 的 `100%`（约 20.8px）并留余量。 */
export const CHARGE_LABEL_SLOT_WIDTH = 24;

/**
 * 标值贴边阈值（百分比）：**只**在两端附近才改左右贴齐，其余区间一律居中。
 *
 * 不能用碰撞阈值兼职：旧版拿 13 当贴边阈值，于是最常见的 `limit = 90%` 被改成
 * `align: 'end'`（文字整体左移半个字宽 ≈ 8dp），而它离 100% 只差 10% 不该删锚点。
 */
export const CHARGE_LABEL_EDGE_PCT = 5;

/**
 * 锚点碰撞阈值（百分比）：上限值离 0% / 50% / 100% 小于等于它时隐藏被撞的锚点。
 *
 * 9% 是按 9px 标值实测字宽算出来的：`90%`（居中）与 `100%`（右贴齐）在 302px 轨道上
 * 还剩约 1.5px 间隙，而 `91%` 居中后与 `100%` 只差 27.2px 会压字——所以阈值取 9，
 * 既保住 `limit = 90%` 的四枚标值，又不会让 91%~100% 压住 100% 锚点。
 */
export const CHARGE_LABEL_COLLISION_PCT = 9;

export type ChargeGaugeTick = { pct: number; isMajor: boolean };

export type ChargeGaugeLabel = {
  pct: number;
  text: string;
  /** 以哪个边贴住 `pct` 位置：`start` 左贴齐、`center` 居中、`end` 右贴齐。 */
  align: 'start' | 'center' | 'end';
  isLimit: boolean;
};

export type ChargeGaugeLayout = {
  socPct: number | null;
  limitPct: number | null;
  socExceedsLimit: boolean;
  ticks: ChargeGaugeTick[];
  labels: ChargeGaugeLabel[];
};

function limitLabelAlign(limitPct: number): 'start' | 'center' | 'end' {
  // 只把真贴住两端的（≤5% / ≥95%）改成左右贴齐，避免标值被推出轨道；
  // 中间区间必须居中，否则 90% 会左偏半个字宽、与橙色竖线对不上。
  if (limitPct <= CHARGE_LABEL_EDGE_PCT) return 'start';
  if (limitPct >= 100 - CHARGE_LABEL_EDGE_PCT) return 'end';
  return 'center';
}

/** 标值的文字宽度（px，不含任何槽位留白）。 */
export function chargeLabelWidth(text: string): number {
  const chars = text.length;
  if (chars === 0) return 0;
  return (
    chars * CHARGE_LABEL_CHAR_EM * CHARGE_LABEL_FONT_SIZE + (chars - 1) * CHARGE_LABEL_LETTER_SPACING
  );
}

/**
 * 标值在轨道上的真实文字边界（px）。
 *
 * 渲染层用固定槽宽 + `alignItems` 实现 start/center/end，等效文字边界与槽宽无关，
 * 所以这里能直接算出边界给单测断言「相邻标值不重叠、不越出轨道」。
 */
export function chargeLabelBounds(
  label: ChargeGaugeLabel,
  trackWidth: number,
): { left: number; right: number } {
  const anchor = (label.pct / 100) * trackWidth;
  const width = chargeLabelWidth(label.text);
  if (label.align === 'start') return { left: anchor, right: anchor + width };
  if (label.align === 'end') return { left: anchor - width, right: anchor };
  return { left: anchor - width / 2, right: anchor + width / 2 };
}

/**
 * 充电上限标尺的**单一坐标事实源**：刻度、上限标线、底部标值都读这里的 pct，
 * 渲染层只负责把 pct 换成像素，不许各自换算（旧版的刻度是 `justify-between`
 * 撑开的，和 `left: pct%` 的标线并不是同一个坐标系，越靠右偏差越大）。
 *
 * 标值去重：上限值落在 0% / 50% / 100% 附近（阈值见 `CHARGE_LABEL_COLLISION_PCT`）
 * 时隐藏被撞的锚点，只保留高亮的上限值——否则 100% 上限会渲染成 `0% 50% 100% 100%`。
 */
export function buildChargeGaugeLayout(soc?: Numeric, limit?: Numeric): ChargeGaugeLayout {
  const { socPct, limitPct } = chargeGauge(soc, limit);
  const step = 100 / (CHARGE_TICK_COUNT - 1);
  const ticks: ChargeGaugeTick[] = Array.from({ length: CHARGE_TICK_COUNT }, (_, index) => {
    const pct = index * step;
    return { pct, isMajor: pct === 50 };
  });

  const labels: ChargeGaugeLabel[] = [];
  if (limitPct !== null) {
    labels.push({
      pct: limitPct,
      text: `${Math.round(limitPct)}%`,
      align: limitLabelAlign(limitPct),
      isLimit: true,
    });
  }
  for (const anchor of [0, 50, 100]) {
    if (limitPct !== null && Math.abs(limitPct - anchor) <= CHARGE_LABEL_COLLISION_PCT) continue;
    labels.push({
      pct: anchor,
      text: `${anchor}%`,
      align: anchor === 0 ? 'start' : anchor === 100 ? 'end' : 'center',
      isLimit: false,
    });
  }
  // 同一位置理论上只会剩下上限标签；按 pct 排序只是为了渲染顺序可预测。
  labels.sort((a, b) => a.pct - b.pct || Number(b.isLimit) - Number(a.isLimit));

  return {
    socPct,
    limitPct,
    socExceedsLimit: socPct !== null && limitPct !== null && socPct > limitPct,
    ticks,
    labels,
  };
}

export type TotalMileage = { text: string; digits: number };

/**
 * 总里程格式化：取整 + 稳定千分位。
 *
 * 不用 `toLocaleString()`：取值受设备 locale 影响，某些区域会用窄空格或点号分组，
 * 数值列宽与读法都会变。这里只保留 ASCII 逗号分组。
 * 负数（`< 0`）是上游异常遥测，返回 null 让界面显示 `—`，不要伪造一个负里程。
 */
export function formatTotalMileage(value: Numeric): TotalMileage | null {
  const n = finiteOrNull(value);
  if (n === null || n < 0) return null;
  const rounded = Math.round(n);
  const digitsText = String(rounded);
  return { text: digitsText.replace(/\B(?=(\d{3})+(?!\d))/g, ','), digits: digitsText.length };
}

/**
 * 总里程字号阶梯（Android 确定性取值，不做自动缩放）。
 *
 * 窄屏 360dp：内容宽 360 - 32 容器 = 328，Panel 边框后三列各 ≈108px，减去单元格
 * p-2.5 左右共 20px，可用文字宽 ≈88px。SpaceGrotesk 数字经 `tnum` 为 0.641em/位
 * （实测零字宽 0.641em），逗号 0.251em。按 89px 预算并留 ≥ 8% 余量：
 * - 4 位  `8,520`    → 2.815em × 28px ≈ 78.8px：与左右两列 28px 完全一致；
 * - 5 位  `72,907`   → 3.456em × 23px ≈ 79.5px（ 24px 为 82.9px，余量只剩 7%）
 * - 6 位  `123,456`  → 4.097em × 20px ≈ 81.9px（余量 8%）；
 * - 7 位+ `1,234,567`→ 4.989em × 16px ≈ 79.8px。
 */
export function mileageFontSize(digits: number): number {
  if (!Number.isFinite(digits) || digits <= 4) return 28;
  if (digits === 5) return 23;
  if (digits === 6) return 20;
  return 16;
}

/** 顶栏状态胶囊的四种视觉态：实心绿 / 中性橙点 / 淡红 / 空心虚线。 */
export type StatusTone = 'connected' | 'connecting' | 'error' | 'inactive';

export type StatusView = {
  tone: StatusTone;
  text: string;
  accessibilityLabel: string;
};

/**
 * 云端 MQTT 状态 → 顶栏胶囊。
 *
 * `connecting` / `idle` 必须落到「连接中」而不是红色离线：冷启动与切回前台时链路
 * 本来就在 `idle → connecting` 之间，旧版把它们和真正的断开一起画成红点，用户每次
 * 打开 App 都先看到一次假故障。
 */
export function mqttStatusView(state: LinkState): StatusView {
  if (state === 'online') {
    return { tone: 'connected', text: '在线', accessibilityLabel: '云端连接状态：在线' };
  }
  if (state === 'offline') {
    return { tone: 'error', text: '离线', accessibilityLabel: '云端连接状态：离线' };
  }
  return { tone: 'connecting', text: '连接中', accessibilityLabel: '云端连接状态：连接中' };
}

/**
 * 蓝牙真实状态 → 顶栏胶囊。
 *
 * 入参就是 `ble.ts` 的 `phase` / `connected`。顺序很重要：
 * - `authenticating` 阶段 `ble.ts` 会发 `connected: true`（它把认证中也算活跃链路），
 *   但数字钥匙还没认证通过，此时必须显示「连接中」，不能被 `connected` 短路成绿色
 *   「已连」——否则用户会在指令必然失败的时刻以为已经就绪；
 * - `error` 不能退化成「未连」（用户需要知道是异常而不是没开）；
 * - `preparing` / `backoff` 属于过渡态，一律「连接中」。
 */
export function bluetoothStatusView(phase: BleV2UiState['phase'], connected: boolean): StatusView {
  if (phase === 'authenticating') {
    return { tone: 'connecting', text: '连接中', accessibilityLabel: '蓝牙连接状态：连接中' };
  }
  if (phase === 'error') {
    return { tone: 'error', text: '异常', accessibilityLabel: '蓝牙连接状态：异常' };
  }
  if (connected || phase === 'authenticated' || phase === 'command') {
    return { tone: 'connected', text: '已连', accessibilityLabel: '蓝牙连接状态：已连接' };
  }
  switch (phase) {
    case 'preparing':
    case 'connecting':
    case 'backoff':
      return { tone: 'connecting', text: '连接中', accessibilityLabel: '蓝牙连接状态：连接中' };
    default:
      // idle / ready / disconnected：材料在手但没有链路，属于「未连」而不是故障。
      return { tone: 'inactive', text: '未连', accessibilityLabel: '蓝牙连接状态：未连接' };
  }
}

/**
 * 刻度线颜色：按「该刻度是否被电量填充盖住」分开取色。
 *
 * 浅色主题下填充是 `ink` #171717、旧刻度是 `outline` #171717——同一个色，刻度在有电
 * 区域完全隐身（对比度 1.00:1）。现在空余区用深色系、有电区用反色系：
 * 浅色 主刻度 #171717 on #DDDAD3 ≈ 15:1 / 反色 #F2F0EA on #171717 ≈ 16:1；
 * 深色 主刻度 #F2F0EA on #11110F ≈ 17:1 / 反色 #171717 on #F2F0EA ≈ 16:1。
 * 有电区主刻度必须比次刻度（`surface-variant`：浅 ≈12:1 / 深 ≈13:1）更醒目，所以用
 * `inverse-on-surface`（填充色的对比色）而不是 `surface`——深色下 `surface` 比
 * `surface-variant` 更接近填充色，主次层次会反掉。
 * `socPct > 0` 不能省：0% 时填充宽为 0，0% 刻度并不在填充上。
 */
export function chargeTickColor(
  palette: Record<string, string>,
  tick: ChargeGaugeTick,
  socPct: number | null,
): string {
  const covered = socPct !== null && socPct > 0 && tick.pct <= socPct;
  if (tick.isMajor) return covered ? palette['inverse-on-surface'] : palette['on-surface'];
  return covered ? palette['surface-variant'] : palette['on-surface-variant'];
}

export type StatusChipStyle = {
  backgroundColor: string;
  borderWidth: number;
  borderStyle: 'solid' | 'dashed';
  borderColor: string;
  textColor: string;
  markColor: string;
};

/**
 * 胶囊视觉：**实心高亮 vs 空心虚线**，全部取 `colors.ts` 的双主题变量。
 *
 * `inactive` 的虚线描边走 `on-surface-variant` 而不是 `outline-variant`：后者在浅色
 * `#C4C0B8` on `#E7E4DD` 只有 1.4:1、深色 `#34322D` on `#161614` 只有 1.8:1，虚线
 * 等于看不见，「空心」这条区分就废了。改用 on-surface-variant：浅色 6.2:1、深色 8:1。
 */
export function statusChipStyle(palette: Record<string, string>, tone: StatusTone): StatusChipStyle {
  switch (tone) {
    case 'connected':
      // 实心安全绿，与桌面组件 widget_pill_safe 同源；浅色 7.2:1 / 深色 7.5:1。
      return {
        backgroundColor: palette['secondary-container'],
        borderWidth: 1,
        borderStyle: 'solid',
        borderColor: palette['secondary-fixed'],
        textColor: palette['on-secondary-container'],
        markColor: palette['secondary-fixed'],
      };
    case 'connecting':
      // 中性底 + 橙点：过渡态用橙色提醒，但不用红（红只留给真故障）。
      return {
        backgroundColor: palette['tertiary-container'],
        borderWidth: 1,
        borderStyle: 'solid',
        borderColor: palette['outline-variant'],
        textColor: palette['on-tertiary-container'],
        markColor: palette.accent,
      };
    case 'error':
      return {
        backgroundColor: palette['error-container'],
        borderWidth: 1,
        borderStyle: 'solid',
        borderColor: palette.error,
        textColor: palette['on-error-container'],
        markColor: palette.error,
      };
    case 'inactive':
      return {
        backgroundColor: 'transparent',
        borderWidth: 1,
        borderStyle: 'dashed',
        borderColor: palette['on-surface-variant'],
        textColor: palette['on-surface-variant'],
        markColor: palette['on-surface-variant'],
      };
  }
}