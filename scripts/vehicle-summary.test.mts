import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { VehicleStatus } from '../packages/protocol/src/vehicles.ts';
import {
  batteryReadout,
  bluetoothStatusView,
  buildChargeGaugeLayout,
  chargeLabelBounds,
  chargeLabelWidth,
  chargeTickColor,
  chargeGauge,
  fiveDoorText,
  formatTotalMileage,
  mileageFontSize,
  mqttStatusView,
  statusChipStyle,
  windowPercent,
  CHARGE_LABEL_COLLISION_PCT,
  CHARGE_LABEL_EDGE_PCT,
  CHARGE_LABEL_SLOT_WIDTH,
  CHARGE_TICK_COUNT,
  SOC_TICK_COUNT,
  type ChargeGaugeLabel,
} from '../apps/mobile/src/ui/vehicle-summary.ts';
import { DARK_COLORS, LIGHT_COLORS } from '../apps/mobile/src/core/colors.ts';

function withDoor(door: Record<string, number | undefined>): VehicleStatus {
  return { instant: { door } } as unknown as VehicleStatus;
}

function withWindow(window: Record<string, number | undefined>): VehicleStatus {
  return { instant: { window } } as unknown as VehicleStatus;
}

const CLOSED = {
  driver_door_ajar_st: 0,
  passenger_door_ajar_st: 0,
  rear_left_door_ajar_st: 0,
  rear_right_door_ajar_st: 0,
  trunk_ajar_st: 0,
};

test('five doors all closed reports 全关', () => {
  assert.equal(fiveDoorText(withDoor(CLOSED)), '全关');
});

test('an open tailgate counts as 未全关 (the old bug missed trunk)', () => {
  assert.equal(fiveDoorText(withDoor({ ...CLOSED, trunk_ajar_st: 1 })), '未全关');
});

test('any single door ajar reports 未全关', () => {
  assert.equal(fiveDoorText(withDoor({ ...CLOSED, rear_left_door_ajar_st: 1 })), '未全关');
});

test('missing door data shows — instead of guessing closed', () => {
  assert.equal(fiveDoorText(null), '—');
  assert.equal(fiveDoorText(withDoor({ ...CLOSED, trunk_ajar_st: undefined })), '—');
});

test('window percent averages the four windows', () => {
  const status = withWindow({
    front_left_window_position: 0,
    front_right_window_position: 0,
    rear_left_window_position: 0,
    rear_right_window_position: 100,
  });
  assert.equal(windowPercent(status), '25');
});

test('missing window data shows — instead of a fabricated 0', () => {
  assert.equal(windowPercent(null), '—');
  assert.equal(
    windowPercent(
      withWindow({
        front_left_window_position: 0,
        front_right_window_position: 0,
        rear_left_window_position: 0,
        rear_right_window_position: undefined,
      }),
    ),
    '—',
  );
});

test('charge gauge leaves both fill and limit marker null when data is missing', () => {
  assert.deepEqual(chargeGauge(undefined, undefined), { socPct: null, limitPct: null });
});

test('charge gauge clamps present values and never fabricates 0% for undefined', () => {
  assert.deepEqual(chargeGauge(72, 90), { socPct: 72, limitPct: 90 });
  assert.deepEqual(chargeGauge(undefined, 80), { socPct: null, limitPct: 80 });
  assert.deepEqual(chargeGauge(120, -5), { socPct: 100, limitPct: 0 });
});

// ---- 充电上限标尺：单一坐标事实源 + 标值去重 -------------------------------------

test('charge gauge treats null / NaN / Infinity as missing instead of 0%', () => {
  for (const bad of [null, NaN, Infinity, -Infinity]) {
    assert.deepEqual(chargeGauge(bad, bad), { socPct: null, limitPct: null });
  }
  assert.deepEqual(chargeGauge(null, 90), { socPct: null, limitPct: 90 });
  assert.deepEqual(chargeGauge(72, null), { socPct: 72, limitPct: null });
});

test('charge layout draws 11 evenly spaced ticks with 50% as the only major tick', () => {
  const layout = buildChargeGaugeLayout(72, 90);
  assert.equal(layout.ticks.length, CHARGE_TICK_COUNT);
  assert.deepEqual(
    layout.ticks.map((t) => t.pct),
    [0, 10, 20, 30, 40, 50, 60, 70, 80, 90, 100],
  );
  assert.deepEqual(
    layout.ticks.filter((t) => t.isMajor).map((t) => t.pct),
    [50],
  );
});

test('charge layout keeps the limit label and hides anchors it would collide with', () => {
  const texts = (labels: ChargeGaugeLabel[]) => labels.map((l) => l.text);
  const at = (soc: number, limit: number) => buildChargeGaugeLayout(soc, limit);

  // 100% 上限不能渲染成 `0% 50% 100% 100%`。
  assert.deepEqual(texts(at(72, 100).labels), ['0%', '50%', '100%']);
  assert.equal(at(72, 100).labels.filter((l) => l.isLimit).length, 1);
  assert.equal(at(72, 100).labels.at(-1)?.align, 'end');

  // 0% 上限左贴齐，同样不重复 0%。
  assert.deepEqual(texts(at(0, 0).labels), ['0%', '50%', '100%']);
  assert.equal(at(0, 0).labels[0].isLimit, true);
  assert.equal(at(0, 0).labels[0].align, 'start');

  // 50% 上限与 50% 锚点撞车：只留高亮的上限标签。
  assert.deepEqual(texts(at(30, 50).labels), ['0%', '50%', '100%']);
  assert.equal(at(30, 50).labels[1].isLimit, true);

  // 55% 与 50% 只差 5%，属于碰撞阈值内，隐藏锚点。
  assert.deepEqual(texts(at(30, 55).labels), ['0%', '55%', '100%']);
  // 68% 离 50% / 100% 都够远，四个标值都在。
  assert.deepEqual(texts(at(60, 68).labels), ['0%', '50%', '68%', '100%']);
  // 80% 同理：四个标值都在，上限标签居中。
  assert.deepEqual(texts(at(60, 80).labels), ['0%', '50%', '80%', '100%']);
  assert.equal(at(60, 80).labels.find((l) => l.isLimit)?.align, 'center');
  // 90% 是最常见的一档：必须四枚标值齐全，且 90% 居中压在橙色竖线上（不能右贴齐左偏）。
  assert.deepEqual(texts(at(50, 90).labels), ['0%', '50%', '90%', '100%']);
  const limit90 = at(50, 90).labels.find((l) => l.isLimit);
  assert.equal(limit90?.align, 'center');
  assert.equal(at(50, 90).labels.at(-1)?.text, '100%');
  assert.equal(at(50, 90).labels.at(-1)?.align, 'end');
  // 91%~100% 离 100% 只差 ≤9%，居中后确实会压字，这时才隐藏 100% 锚点。
  assert.deepEqual(texts(at(50, 91).labels), ['0%', '50%', '91%']);
  // 95% 是贴边区：上限标签右贴齐，100% 锚点隐藏。
  assert.deepEqual(texts(at(50, 95).labels), ['0%', '50%', '95%']);
  assert.equal(at(50, 95).labels.find((l) => l.isLimit)?.align, 'end');
});

test('charge layout never emits duplicate label text and keeps every pct inside the track', () => {
  for (let limit = 0; limit <= 100; limit += 1) {
    const layout = buildChargeGaugeLayout(limit, limit);
    const texts = layout.labels.map((l) => l.text);
    assert.equal(new Set(texts).size, texts.length, `limit=${limit} 出现重复标值 ${texts.join(' ')}`);
    assert.equal(texts.filter((t) => t === `${limit}%`).length, 1);
    for (const label of layout.labels) {
      assert.ok(label.pct >= 0 && label.pct <= 100, `limit=${limit} 标值越界 ${label.pct}`);
      assert.ok(['start', 'center', 'end'].includes(label.align));
    }
  }
});

test('charge layout marks an over-limit SOC, and edge limits stay flush inside the track', () => {
  assert.equal(buildChargeGaugeLayout(95, 90).socExceedsLimit, true);
  assert.equal(buildChargeGaugeLayout(72, 90).socExceedsLimit, false);
  assert.equal(buildChargeGaugeLayout(90, 90).socExceedsLimit, false);
  assert.equal(buildChargeGaugeLayout(100, 90).socExceedsLimit, true);
  // 缺失值不得被当成 0% 参与超限判断。
  assert.equal(buildChargeGaugeLayout(null, 0).socExceedsLimit, false);
  assert.equal(buildChargeGaugeLayout(50, null).socExceedsLimit, false);
  // 贴着两端的上限值改为左右贴齐，标值不会被推出轨道。
  const nearEdge = buildChargeGaugeLayout(10, 5);
  assert.equal(nearEdge.labels.find((l) => l.isLimit)?.align, 'start');
  const nearRight = buildChargeGaugeLayout(10, 96);
  assert.equal(nearRight.labels.find((l) => l.isLimit)?.align, 'end');
});

test('charge layout collision threshold is expressed in percent, not pixels', () => {
  assert.equal(CHARGE_LABEL_COLLISION_PCT, 9);
  assert.equal(CHARGE_LABEL_EDGE_PCT, 5);
  // 碰撞阈值只管隐藏锚点：正好 9% 距离隐藏，10% 距离保留。
  const inside = buildChargeGaugeLayout(10, 50 + CHARGE_LABEL_COLLISION_PCT);
  assert.ok(!inside.labels.some((l) => !l.isLimit && l.text === '50%'));
  const outside = buildChargeGaugeLayout(10, 50 + CHARGE_LABEL_COLLISION_PCT + 1);
  assert.ok(outside.labels.some((l) => !l.isLimit && l.text === '50%'));
  // 贴边阈值只管对齐方式，两者不再互相兼职：
  // 90% 既不该被删 100% 锚点，也不该被当成贴边改成右对齐。
  const nearRight = buildChargeGaugeLayout(10, 90).labels.find((l) => l.isLimit);
  assert.equal(nearRight?.align, 'center');
  const edgeRight = buildChargeGaugeLayout(10, 95).labels.find((l) => l.isLimit);
  assert.equal(edgeRight?.align, 'end');
  const edgeLeft = buildChargeGaugeLayout(10, CHARGE_LABEL_EDGE_PCT).labels.find((l) => l.isLimit);
  assert.equal(edgeLeft?.align, 'start');
  const nearLeft = buildChargeGaugeLayout(10, CHARGE_LABEL_EDGE_PCT + 1).labels.find((l) => l.isLimit);
  assert.equal(nearLeft?.align, 'center');
});

// ---- 底部标值几何：360dp / 393dp 下不重叠、不越界 -------------------------------

/** 360dp 屏：360 - 32（px-4）- 2（卡片边框）- 24（p-3）= 302px 轨道内容宽。 */
const TRACK_360DP = 302;
/** 393dp 屏（Pixel 4a）：393 - 32 - 2 - 24 = 335px，这里按审查给的 332 更保守地断言。 */
const TRACK_393DP = 332;

test('label slot is wide enough for the widest `100%` at 9px', () => {
  assert.ok(chargeLabelWidth('100%') <= CHARGE_LABEL_SLOT_WIDTH);
  assert.ok(chargeLabelWidth('100%') > chargeLabelWidth('90%'));
});

test('visible labels never overlap and never leave the track at 360dp / 393dp', () => {
  for (const trackWidth of [TRACK_360DP, TRACK_393DP]) {
    for (let limit = 0; limit <= 100; limit += 1) {
      for (const soc of [null, 0, limit]) {
        const layout = buildChargeGaugeLayout(soc, limit);
        const boxes = layout.labels.map((label) => ({
          label,
          box: chargeLabelBounds(label, trackWidth),
        }));
        for (const { label, box } of boxes) {
          assert.ok(
            box.left >= -0.01 && box.right <= trackWidth + 0.01,
            `limit=${limit} ${label.text} 越出轨道：[${box.left.toFixed(2)}, ${box.right.toFixed(2)}] / ${trackWidth}`,
          );
        }
        for (let i = 1; i < boxes.length; i += 1) {
          const prev = boxes[i - 1];
          const next = boxes[i];
          const gap = next.box.left - prev.box.right;
          assert.ok(
            gap > 0,
            `limit=${limit} @${trackWidth}px：「${prev.label.text}」与「${next.label.text}」重叠 ${(-gap).toFixed(2)}px`,
          );
        }
      }
    }
  }
});

test('the 90% limit label keeps a positive gap to the 100% anchor at 360dp', () => {
  const layout = buildChargeGaugeLayout(50, 90);
  const limit = layout.labels.find((l) => l.isLimit)!;
  const anchor = layout.labels.find((l) => !l.isLimit && l.text === '100%')!;
  const gap = chargeLabelBounds(anchor, TRACK_360DP).left - chargeLabelBounds(limit, TRACK_360DP).right;
  assert.ok(gap > 0.5, `90% 与 100% 只剩 ${gap.toFixed(2)}px 间隙`);
});

// ---- 总里程：格式化与字号阶梯 ---------------------------------------------------

test('total mileage rounds, groups by ASCII comma and reports digit count', () => {
  assert.deepEqual(formatTotalMileage(0), { text: '0', digits: 1 });
  assert.deepEqual(formatTotalMileage(852), { text: '852', digits: 3 });
  assert.deepEqual(formatTotalMileage(8520), { text: '8,520', digits: 4 });
  assert.deepEqual(formatTotalMileage(72907), { text: '72,907', digits: 5 });
  assert.deepEqual(formatTotalMileage(123456), { text: '123,456', digits: 6 });
  assert.deepEqual(formatTotalMileage(1234567), { text: '1,234,567', digits: 7 });
  // 上游浮点长尾取整，不能显示 8520.599999…
  assert.deepEqual(formatTotalMileage(8520.4), { text: '8,520', digits: 4 });
  assert.deepEqual(formatTotalMileage(8520.5), { text: '8,521', digits: 4 });
});

test('total mileage shows null for missing or non-finite values instead of NaN', () => {
  for (const bad of [null, undefined, NaN, Infinity, -Infinity]) {
    assert.equal(formatTotalMileage(bad), null);
  }
});

test('negative mileage is bad telemetry: null instead of a fabricated -1,234 km', () => {
  for (const bad of [-1, -0.4, -1234567]) {
    assert.equal(formatTotalMileage(bad), null);
  }
});

test('mileage font ladder keeps 4-digit values equal to the other two columns', () => {
  assert.equal(mileageFontSize(1), 28);
  assert.equal(mileageFontSize(3), 28);
  assert.equal(mileageFontSize(4), 28);
  assert.equal(mileageFontSize(5), 23);
  assert.equal(mileageFontSize(6), 20);
  assert.equal(mileageFontSize(7), 16);
  assert.equal(mileageFontSize(9), 16);
  assert.equal(mileageFontSize(0), 28);
  assert.equal(mileageFontSize(NaN), 28);
});

test('widest 4/5/6/7 digit mileage fits the ~89px column at its ladder size', () => {
  // SpaceGrotesk `tnum` 数字 0.641em/位（实测 `zero` 字宽），逗号 0.251em。
  const COLUMN_PX = 89;
  const DIGIT_EM = 0.641;
  const COMMA_EM = 0.251;
  for (const digits of [4, 5, 6, 7]) {
    const fontSize = mileageFontSize(digits);
    const commas = digits > 3 ? Math.floor((digits - 1) / 3) : 0;
    const width = (digits * DIGIT_EM + commas * COMMA_EM) * fontSize;
    assert.ok(
      width <= COLUMN_PX * 0.95,
      `${digits} 位在 ${fontSize}px 下需 ${width.toFixed(1)}px，剩余余量不足 5%`,
    );
  }
});

// ---- 顶栏状态映射 ---------------------------------------------------------------

test('mqtt status maps idle / connecting to 连接中 instead of a red offline pill', () => {
  for (const state of ['idle', 'connecting'] as const) {
    const view = mqttStatusView(state);
    assert.equal(view.tone, 'connecting');
    assert.equal(view.text, '连接中');
    assert.notEqual(view.tone, 'error');
  }
  assert.deepEqual(mqttStatusView('online'), {
    tone: 'connected',
    text: '在线',
    accessibilityLabel: '云端连接状态：在线',
  });
  assert.deepEqual(mqttStatusView('offline'), {
    tone: 'error',
    text: '离线',
    accessibilityLabel: '云端连接状态：离线',
  });
});

test('bluetooth status maps every ble.ts phase to one of four tones', () => {
  const tone = (phase: string, connected = false) =>
    bluetoothStatusView(phase as Parameters<typeof bluetoothStatusView>[0], connected).tone;

  // `ble.ts` 的 BleStage 只有 connecting / authenticating / authenticated / command /
  // disconnected 五个值，没有 'connected'——旧版那个分支是死代码。
  for (const phase of ['authenticated', 'command']) {
    assert.equal(tone(phase), 'connected', `${phase} 应为已连接`);
  }
  assert.equal(tone('ready', true), 'connected', '真实 GATT 链路优先于 phase');

  // `ble.ts` 在 authenticating 阶段就发 connected: true，但数字钥匙还没认证通过，
  // 此时必须是「连接中」，不能被 connected 短路成绿色「已连」。
  assert.equal(tone('authenticating', true), 'connecting', 'authenticating + connected 必须仍为连接中');
  assert.equal(bluetoothStatusView('authenticating', true).text, '连接中');

  for (const phase of ['preparing', 'connecting', 'authenticating', 'backoff']) {
    assert.equal(tone(phase), 'connecting', `${phase} 应为连接中`);
    assert.notEqual(tone(phase), 'inactive');
  }

  assert.equal(tone('error'), 'error');
  assert.notEqual(tone('error'), 'inactive');
  assert.equal(bluetoothStatusView('error', false).text, '异常');

  for (const phase of ['idle', 'ready', 'disconnected']) {
    assert.equal(tone(phase), 'inactive', `${phase} 应为未连`);
    assert.notEqual(tone(phase), 'error');
  }
});

// ---- 状态胶囊配色（明暗双主题） -------------------------------------------------

function channelLuminance(hex: string): number {
  const value = hex.replace('#', '');
  const channels = [value.slice(0, 2), value.slice(2, 4), value.slice(4, 6)].map((c) => {
    const v = parseInt(c, 16) / 255;
    return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * channels[0] + 0.7152 * channels[1] + 0.0722 * channels[2];
}

function contrast(fg: string, bg: string): number {
  const a = channelLuminance(fg);
  const b = channelLuminance(bg);
  return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
}

test('status chips reuse the semantic palette and stay readable in both themes', () => {
  for (const [name, palette] of [
    ['light', LIGHT_COLORS],
    ['dark', DARK_COLORS],
  ] as const) {
    const connected = statusChipStyle(palette, 'connected');
    const connecting = statusChipStyle(palette, 'connecting');
    const error = statusChipStyle(palette, 'error');
    const inactive = statusChipStyle(palette, 'inactive');

    // 实心 vs 空心虚线：这是第一眼就能分辨的差别。
    assert.equal(connected.borderStyle, 'solid');
    assert.equal(connected.backgroundColor, palette['secondary-container']);
    assert.equal(inactive.borderStyle, 'dashed');
    assert.equal(inactive.backgroundColor, 'transparent');
    assert.equal(connecting.borderStyle, 'solid');
    assert.equal(error.borderStyle, 'solid');

    // 文字对比度：小字需 ≥ 4.5:1；未连的胶囊是透明的，按页面底色算。
    const page = palette.background;
    for (const [tone, chip] of [
      ['connected', connected],
      ['connecting', connecting],
      ['error', error],
      ['inactive', inactive],
    ] as const) {
      const bg = chip.backgroundColor === 'transparent' ? page : chip.backgroundColor;
      const ratio = contrast(chip.textColor, bg);
      assert.ok(ratio >= 4.5, `${name}/${tone} 文字对比度只有 ${ratio.toFixed(2)}:1`);
    }
    // 安全绿实心胶囊要达到与桌面组件同级的可读性。
    assert.ok(contrast(connected.textColor, connected.backgroundColor) >= 7, `${name} 安全绿胶囊对比度不足`);
    // 空心虚线必须真的看得见（不是 outline-variant 那种 1.4:1）。
    const dashedRatio = contrast(inactive.borderColor, page);
    assert.ok(dashedRatio >= 3, `${name} 虚线描边对比度只有 ${dashedRatio.toFixed(2)}:1`);
  }
});

test('gauge ticks stay visible on both the filled and the empty part in both themes', () => {
  // 浅色旧版：填充 ink #171717、刻度 outline #171717 → 1.00:1，刻度在有电区隐身。
  for (const [name, palette] of [
    ['light', LIGHT_COLORS],
    ['dark', DARK_COLORS],
  ] as const) {
    const fill = palette.ink;
    const empty = palette['surface-dim'];
    const layout = buildChargeGaugeLayout(72, 90);
    for (const tick of layout.ticks) {
      const color = chargeTickColor(palette, tick, layout.socPct);
      // 有电区对填充色、空余区对空轨道底色，各算各的，不能拿同一个底色混算。
      const covered = tick.pct <= 72;
      const ratio = contrast(color, covered ? fill : empty);
      assert.ok(
        ratio >= 4.5,
        `${name} ${tick.pct}% 刻度（${tick.isMajor ? '主' : '次'}，${covered ? '有电区' : '空余区'}）对比度只有 ${ratio.toFixed(2)}:1`,
      );
    }
    // 主刻度必须在同一区域内比次刻度更醒目（都在有电区时对 fill 比）。
    const major = layout.ticks.find((t) => t.isMajor)!;
    const minor = layout.ticks.find((t) => t.pct === 60)!;
    assert.ok(
      contrast(chargeTickColor(palette, major, 72), fill) >
        contrast(chargeTickColor(palette, minor, 72), fill),
      `${name} 有电区 50% 主刻度没有比次刻度更醒目`,
    );
    // 两个区域取色必须真的不同（旧版两边都是同一个颜色）。
    for (const tick of layout.ticks) {
      if (tick.pct === 0 || tick.pct > 72) continue;
      assert.notEqual(
        chargeTickColor(palette, tick, 72),
        chargeTickColor(palette, tick, 0),
        `${name} ${tick.pct}% 刻度在有电区与空余区用了同一个颜色`,
      );
    }
    // 0% 时填充宽度为 0，0% 刻度必须按空余区取色，不能画成反色（反色在空余区看不见）。
    assert.equal(
      chargeTickColor(palette, layout.ticks[0], 0),
      chargeTickColor(palette, layout.ticks[1], 0),
    );
  }
});


// ── 电量读数：无数据时不得伪造事实 ──

test('batteryReadout：无 charge 数据输出 SOC —（无 %、无「未充电」、不画格）', () => {
  for (const charge of [undefined, null, {}, { battery_soc: undefined }]) {
    const readout = batteryReadout(charge as never);
    assert.equal(readout.known, false);
    assert.equal(readout.socText, '—');
    assert.equal(readout.chargeText, null);
    assert.equal(readout.socLine, 'SOC —');
    assert.equal(readout.filledTicks, 0);
    assert.ok(!readout.socLine.includes('%'), `无数据文案不得带百分号：${readout.socLine}`);
    assert.ok(!readout.socLine.includes('未充电'), `无数据文案不得断言未充电：${readout.socLine}`);
  }
});

test('batteryReadout：真实 0% 是「有读数」，与无数据可区分', () => {
  const readout = batteryReadout({ battery_soc: 0, time_to_complete_charge_min: 0 });
  assert.equal(readout.known, true);
  assert.equal(readout.socText, '0%');
  assert.equal(readout.filledTicks, 0);
  assert.equal(readout.socLine, 'SOC 0% · 未充电');
});

test('batteryReadout：有电量但没读到充电时长时不断言「未充电」', () => {
  const readout = batteryReadout({ battery_soc: 68 });
  assert.equal(readout.known, true);
  assert.equal(readout.chargeText, null);
  assert.equal(readout.socLine, 'SOC 68%');
});

test('batteryReadout：充电中按剩余分钟展示，格数按 40 格换算', () => {
  const readout = batteryReadout({ battery_soc: 68, time_to_complete_charge_min: 42 });
  assert.equal(readout.charging, true);
  assert.equal(readout.chargeText, '充电中 · 约 42 分钟充满');
  assert.equal(readout.socLine, 'SOC 68% · 充电中 · 约 42 分钟充满');
  assert.equal(readout.filledTicks, Math.round((68 / 100) * SOC_TICK_COUNT));
});

test('batteryReadout：脏值（NaN/字符串）当无数据处理，不画格', () => {
  const readout = batteryReadout({ battery_soc: Number.NaN as never });
  assert.equal(readout.known, false);
  assert.equal(readout.filledTicks, 0);
  assert.equal(readout.socLine, 'SOC —');
});
