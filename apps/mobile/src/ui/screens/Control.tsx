import type * as React from 'react';
import { useEffect, useState } from 'react';
import { Image, Pressable, Text, View } from 'react-native';
import type { Vehicle, VehicleStatus } from '@xpeng/protocol/src/vehicles';
import { bleFindCarViaBle, bleTrunkSupported, straightSummonSupported, toKeyTypeCode, isLegacyMonaUnsupported } from '@xpeng/protocol/src/vehicle-capability';
import { resolveCloudCapabilities, type CloudCapabilities } from '@xpeng/protocol/src/cloud-capability';
import { effectiveQuickCommands, type CustomCommandId } from '../../core/quick-commands';
import { usePalette, useScheme } from '../../core/theme';
import { FeedbackBar, Keycap, ScreenScroll, SpinnerIcon } from '../components';
import { Icon, type IconName } from '../icons';
import { TEMP_PARK_COMMAND, useBleConnected, useCommandRunner, type CommandOutcome } from '../command-runner';
import { fiveDoorText, windowPercent, batteryReadout, SOC_TICK_COUNT } from '../vehicle-summary';
import { quickCommandId } from '../quick-dispatch';
import { RemoteStartBanner } from '../remote-start-banner';
import { TrunkConfirmSheet } from './TrunkConfirmSheet';
import { REMOTE_START_SHOW_LOCK_NOW } from '../../core/remote-start-service';
import { bannerVisible, formatMMSS } from '../../core/remote-start';
import { vehicleImageSource } from '../../core/vehicle-image';
import { useOpenCharger } from './ConnectChargerSheet';

const CAR_GLOW = require('../../assets/car/car-glow.webp');
const DASH = '—';
/**
 * 底部反馈条每条预留的滚动区底部 padding（px）：约一条 3 行失败提示的高度。
 * 宁可多留一点，也不能让最后一行内容被固定层遮住。
 */
const FEEDBACK_BAR_SLOT = 84;

const QUICK_META: Record<CustomCommandId, { label: string; icon: IconName }> = {
  doorLock: { label: '中控锁', icon: 'lock' },
  acOn: { label: '空调', icon: 'ac_unit' },
  flash: { label: '闪灯', icon: 'flashlight_on' },
  windowClose: { label: '关闭车窗', icon: 'window' },
  windowVent: { label: '车窗通风', icon: 'air' },
  shadeOpen: { label: '打开遮阳帘', icon: 'wb_sunny' },
  shadeClose: { label: '关闭遮阳帘', icon: 'blinds_closed' },
  quickCool: { label: '极速降温', icon: 'severe_cold' },
  quickWarm: { label: '极速升温', icon: 'local_fire_department' },
  highTempSterilize: { label: '高温抑菌', icon: 'sanitizer' },
  sentinelOn: { label: '哨兵模式', icon: 'shield' },
  horn: { label: '鸣笛', icon: 'volume_up' },
  tailgateOpen: { label: '电动尾门', icon: 'luggage' },
  defrostFront: { label: '前挡除霜', icon: 'ac_unit' },
  defrostRear: { label: '后挡除霜', icon: 'heat' },
  tempPark: { label: '开启临停', icon: 'local_parking' },
  remoteStart: { label: '远程启动', icon: 'power_settings_new' },
};

/** 远程启动窗口视图（App 侧 `useRemoteStartWindow` 唯一订阅后透传）。 */
export interface RemoteStartView {
  active: boolean;
  remainingSec: number;
  phase: 'normal' | 'warning';
  litSegments: number;
}

export interface RemoteFeedbackView {
  kind: 'success' | 'failed' | 'unconfirmed' | 'idle';
  text: string;
}

export function ControlScreen(props: {
  vehicle: Vehicle;
  /**
   * 仅调试接缝：只覆盖「能力判定用的车型代号」（召唤/尾门显隐与置灰），不替换真实 vehicle。
   * 命令下发仍走下面的 useCommandRunner(vehicle)，切模拟车型只改界面呈现、不改真实车控路由。
   */
  capabilityTypeCodeOverride?: string | null;
  /**
   * 仅调试接缝：App 按覆盖车型 + function 预设算好的能力表透传；未传时组件按真实 vehicle 解析。
   */
  caps?: CloudCapabilities | null;
  status: VehicleStatus | null;
  bottomInset: number;
  /**
   * 底部 Tab 栏占据的高度（含安全区）。固定反馈层必须停在这条线之上；
   * 页面区本身铺满全屏（Tab 栏是绝对定位的兄弟节点），所以不能直接用 `bottom-0`。
   */
  bottomOverlayInset: number;
  /** 当前车「本车蓝牙数字钥匙」总开关；null=尚未读到（冷启动占位）。 */
  bleKeyEnabled: boolean | null;
  /** 数字钥匙材料是否已准备好（可触发单次按需建连，即使未持常驻连接）。 */
  bleContextReady: boolean;
  quickCommands: readonly CustomCommandId[];
  onCustomize: () => void;
  onUnsupported: (label: string) => void;
  onRemoteView: () => void;
  onSummon: () => void;
  onOpenClimate: () => void;
  onOpenBodySecurity: (section: 'doors' | 'security') => void;
  isOwner: boolean;
  remoteStart: RemoteStartView;
  remoteStartAvailable: boolean;
  remoteStartReason: string | null;
  onRemoteStartPress: () => void;
  remoteFeedback?: RemoteFeedbackView | null;
  /** 关闭远程启动反馈条（App 持有其状态，时长与车控条各自独立）。 */
  onDismissRemoteFeedback?: () => void;
  /** 离线降级态：当前无法连接小鹏云（仅近车蓝牙、蓝牙私桩与已缓存信息可用）。 */
  cloudOffline?: boolean;
  /** 纯云端能力离线点击时的提示出口（未传时回退既有 onUnsupported）。 */
  onOfflineBlocked?: (feature: string) => void;
}): React.JSX.Element {
  const {
    vehicle,
    capabilityTypeCodeOverride,
    caps: capsProp = null,
    status,
    bottomInset,
    bottomOverlayInset,
    bleKeyEnabled,
    bleContextReady,
    quickCommands,
    onCustomize,
    onUnsupported,
    onRemoteView,
    onSummon,
    onOpenClimate,
    onOpenBodySecurity,
    isOwner,
    remoteStart,
    remoteStartAvailable,
    remoteStartReason,
    onRemoteStartPress,
    remoteFeedback,
    onDismissRemoteFeedback,
    cloudOffline = false,
    onOfflineBlocked,
  } = props;

  const palette = usePalette();
  const scheme = useScheme();
  const openCharger = useOpenCharger();
  const bleConnected = useBleConnected();
  const runner = useCommandRunner(vehicle);
  const [temp, setTemp] = useState<number | null>(null);
  const [trunkConfirmVisible, setTrunkConfirmVisible] = useState(false);

  const i = status?.instant;
  const d = i?.door;
  const w = i?.window;
  const h = i?.hvac;
  const c = i?.charge;
  const solar = i?.solarRoof;
  const ext = i?.ext;
  const lockSt = d?.driver_door_lock_st;
  // 三态必须分开：`driver_door_lock_st === 1` 已锁止、`=== 0` 已解锁、`== null` 未同步。
  // 把「未同步」并进「已解锁」会让没读过状态的页面直接亮红灯，并进「已锁止」则会
  // 把高风险态藏起来。
  const locked = lockSt === 1;
  const unlocked = lockSt === 0;
  const tailgateOpen = (d?.trunk_ajar_st ?? 0) > 0;
  // 能力判定用 judgeCode：调试接缝可覆盖车型代号；真实下发仍用上面的 vehicle。
  const judgeCode = capabilityTypeCodeOverride ?? vehicle.vehicleTypeCode;
  // 2024 款老款 MONA M03（carTypeCode D01 → 配置键 DM）止损提示：与设置页能力判定同源，
  // 先经 toKeyTypeCode 归一（D01→DM、D01A→DP），只用纯函数判定，不在此处硬编码车型码。
  const legacyMonaUnsupported = isLegacyMonaUnsupported(toKeyTypeCode(judgeCode));
  // 能力表优先用 App 透传的（Debug function 预设）；未传时按覆盖车型代号自行解析。
  const caps =
    capsProp ??
    resolveCloudCapabilities({
      vehicleTypeCode: capabilityTypeCodeOverride ?? vehicle.vehicleTypeCode,
      function: vehicle.function,
    });
  const bleV2 = bleTrunkSupported(judgeCode);
  const summonSupported = straightSummonSupported(judgeCode);
  // 本地蓝牙链路可用（已连上或数字钥匙材料/V2 上下文已就绪）；
  // 离线态只有本地路由确实可执行时才放行，否则点击应给出离线提示。
  const bleLinkReady = bleConnected || bleContextReady;
  // 理论车型不常驻建连，但材料就绪时尾门可单次按需建连。
  const trunkLinkReady = bleLinkReady;
  // 尾门支持 = 蓝牙（二代）或 云端 mqttTrunk 任一为真。云端-only 不要求蓝牙就绪。
  const trunkSupported = bleV2 || caps.mqttTrunk;
  const summonBlocked = bleKeyEnabled === false || !bleConnected;
  const offline = cloudOffline === true;
  const offlineBlocked = (feature: string): void => {
    if (onOfflineBlocked) {
      onOfflineBlocked(feature);
      return;
    }
    onUnsupported(`${feature}（离线不可用）`);
  };
  /**
   * 本地蓝牙可执行的快捷指令：离线时仍放行；其余纯云端指令给出明确离线提示。
   * 门锁/车窗走二代蓝牙命令码，闪灯需车型支持蓝牙寻车，尾门需车型支持蓝牙尾门；
   * 蓝牙钥匙总开关明确关闭或 V2 蓝牙上下文未就绪时不放行（离线无法回退云端）。
   */
  const isLocalBleQuick = (id: CustomCommandId): boolean => {
    if (bleKeyEnabled === false || !bleLinkReady) return false;
    if (id === 'doorLock' || id === 'windowClose' || id === 'windowVent') return true;
    if (id === 'flash') return bleFindCarViaBle(judgeCode);
    if (id === 'tailgateOpen') return bleV2;
    return false;
  };

  const remoteTemp = h?.hvac_temp;
  // 远端目标温度变化（含弹窗重开后的新快照）时清掉本地乐观值，避免卡在旧预设。
  useEffect(() => {
    setTemp(null);
  }, [remoteTemp]);

  // 电量读数全部由纯函数算（可单测）：无数据时是 `SOC —`，不伪造「未充电」也不画格。
  const battery = batteryReadout(c);
  const socKnown = battery.known;
  const socText = battery.socText;
  const socLine = battery.socLine;
  const charging = battery.charging;
  const range =
    status?.instant?.odometer?.avalible_driving_distance === undefined
      ? DASH
      : String(Math.round(status.instant.odometer.avalible_driving_distance));
  // 无电量不画任何格（而不是画 0 格）：与真实 0% 靠「整排放灰」区分（见下方刻度条）。
  const filledTicks = battery.filledTicks;

  const lockText = locked ? '已锁止' : unlocked ? '已解锁' : DASH;
  const tailgateText =
    d?.trunk_ajar_st === undefined ? DASH : tailgateOpen ? '已开启' : '已关闭';
  const shadePercent =
    w?.sky_sun_shade_position === undefined ? DASH : String(w.sky_sun_shade_position);
  const solarText =
    solar?.solarWorkStatus === undefined
      ? DASH
      : solar.solarWorkStatus === 1
        ? '太阳能采光'
        : '太阳能待机';
  const sentinelOn = ext?.soldier_camera_status === 1;
  const sentinelText =
    ext?.soldier_camera_status === undefined ? DASH : sentinelOn ? '哨兵已开启' : '哨兵未开启';

  const targetTemp = temp ?? remoteTemp;
  const targetText = targetTemp === undefined ? DASH : String(targetTemp);
  const innerText = h?.hvac_inner_temp === undefined ? DASH : String(h.hvac_inner_temp);
  const tempPending = runner.stateOf('hvac.temp') === 'pending';

  function stateFor(id: CustomCommandId): CommandOutcome {
    const commandId = quickCommandId(id, {
      locked,
      tailgateOpen,
      sentinelOn,
      hvacOn: h?.hvac_on === 1,
      defrostOn: (h?.hvac_defrost ?? 0) > 0,
    });
    return commandId ? runner.stateOf(commandId) : 'idle';
  }

  function runQuick(id: CustomCommandId) {
    if (offline && !isLocalBleQuick(id)) {
      offlineBlocked(QUICK_META[id].label);
      return;
    }
    if (id === 'tailgateOpen') {
      if (!trunkSupported) {
        onUnsupported('电动尾门');
        return;
      }
      // 仅无云端通道（!caps.mqttTrunk）时才要求蓝牙条件：有云端兜底的车型蓝牙关/未就绪
      // 不置灰也不拦截，点击直接确认后由路由自动兜底云端。
      if (!caps.mqttTrunk && bleV2) {
        if (bleKeyEnabled === false) {
          onUnsupported('电动尾门（蓝牙钥匙已关闭）');
          return;
        }
        if (!trunkLinkReady) {
          onUnsupported('电动尾门（需蓝牙连接）');
          return;
        }
      }
      // 开/关都需二次确认，由确认抽屉按实时状态决定方向。
      // 再次点击尾门键帽不走 runCommand（不置 pending），这里显式清掉上一次的键帽失败态。
      const tailgateCommandId = quickCommandId('tailgateOpen', {
        locked,
        tailgateOpen,
        sentinelOn,
        hvacOn: h?.hvac_on === 1,
        defrostOn: (h?.hvac_defrost ?? 0) > 0,
      });
      if (tailgateCommandId) runner.clearFailed(tailgateCommandId);
      setTrunkConfirmVisible(true);
      return;
    }
    if (id === 'tempPark') {
      void runner.run(TEMP_PARK_COMMAND);
      return;
    }
    const commandId = quickCommandId(id, {
      locked,
      tailgateOpen,
      sentinelOn,
      hvacOn: h?.hvac_on === 1,
      defrostOn: (h?.hvac_defrost ?? 0) > 0,
    });
    if (commandId) void runner.runId(commandId);
  }

  async function changeTemp(delta: number) {
    if (offline) {
      offlineBlocked('空调温度调节');
      return;
    }
    if (tempPending) return;
    const next = await runner.changeTemp(targetTemp ?? 22, delta);
    setTemp(next);
  }

  const openRemoteView = () => {
    if (offline) {
      offlineBlocked('远程查看');
      return;
    }
    if (isOwner) onRemoteView();
    else onUnsupported('远程查看（仅车主可用）');
  };

  const openClimate = () => {
    if (offline) {
      offlineBlocked('空调与温控');
      return;
    }
    onOpenClimate();
  };

  const handleRemoteStartPress = () => {
    if (offline) {
      offlineBlocked('远程启动');
      return;
    }
    onRemoteStartPress();
  };

  const activeFor = (id: CustomCommandId): boolean => {
    if (id === 'doorLock') return locked;
    if (id === 'tailgateOpen') return tailgateOpen;
    if (id === 'acOn') return h?.hvac_on === 1;
    if (id === 'sentinelOn') return sentinelOn;
    return false;
  };

  const disabledFor = (id: CustomCommandId): boolean => {
    if (id === 'tailgateOpen') {
      return (
        !trunkSupported ||
        (!caps.mqttTrunk && bleV2 && (bleKeyEnabled === false || !trunkLinkReady))
      );
    }
    return false;
  };

  const iconFor = (id: CustomCommandId): IconName => {
    // 未知态显示锁止图标：`lock_open` 会被读成「车是开着的」，那是我们在没有状态时
    // 最不该给的暗示。
    if (id === 'doorLock') return unlocked ? 'lock_open' : 'lock';
    return QUICK_META[id].icon;
  };

  // 横幅的「立即锁车」只在联调开关打开时出现；键帽显隐由 showLockNow 显式门控，
  // 回调缺失时键帽置为禁用，避免出现可点却无动作的键帽。
  const lockNow = REMOTE_START_SHOW_LOCK_NOW ? () => void runner.runId('door.lock') : null;

  // 两条反馈各自独立：远程启动（App 持有）与车控（command-runner 持有）不再用 `??` 互斥——
  // 上一版后到的会顶掉先到的，用户只看到一条。最多同时两条：远程启动在上、车控固定在最下。
  const remoteNote = remoteFeedback && remoteFeedback.text ? remoteFeedback : null;
  const runnerFeedback = runner.feedback;
  const runnerNote = runnerFeedback
    ? { kind: runnerFeedback.kind, text: `指令反馈：${runnerFeedback.text}` }
    : null;
  const feedbackCount = (remoteNote ? 1 : 0) + (runnerNote ? 1 : 0);

  return (
    <View className="flex-1">
      <ScreenScroll bottomInset={bottomInset + feedbackCount * FEEDBACK_BAR_SLOT}>

      {/* 2024 款老款 MONA M03 止损提示：温和非遮挡，只在 DM 命中时出现，切车即消失。 */}
      {legacyMonaUnsupported ? (
        <View
          testID="legacy-mona-hint"
          className="mt-1 rounded-box border border-outline-variant bg-surface-container-highest px-4 py-3"
          accessibilityRole="text">
          <Text className="text-[13px] font-body font-bold text-on-surface leading-snug">
            暂不支持 2024 款 MONA M03 云端状态与车控
          </Text>
          <Text className="mt-1 text-[12px] font-body text-on-surface-variant leading-relaxed">
            该年款采用独立通信协议，实时状态、云端控车与蓝牙钥匙暂不可用（新款 M03 不受影响）。
          </Text>
        </View>
      ) : null}

      {/* 车图展台 */}
      <View className="w-full">
        <View className="w-full" style={{ height: 168 }}>
          {scheme === 'dark' ? (
            <Image source={CAR_GLOW} className="absolute inset-0 w-full h-full" resizeMode="contain" />
          ) : null}
          <Image source={vehicleImageSource(vehicle)} className="w-full h-full" resizeMode="contain" />
        </View>
        <View
          className="w-full h-px"
          style={{ backgroundColor: scheme === 'dark' ? '#6B6860' : palette.ink }}
        />
      </View>

      {/* 续航与 40 格刻度 */}
      <View className="pt-2.5 pb-1">
        <View className="flex-row items-end justify-between">
          <View className="flex-row items-baseline gap-1">
            <Text
              className="text-on-surface font-headline font-bold tabular-nums"
              style={{ fontSize: 76, lineHeight: 70, letterSpacing: -3 }}>
              {range}
            </Text>
            <Text className="text-[11px] font-label text-on-surface-variant pb-2">km</Text>
          </View>
          <View className="items-end pb-2">
            <Text className="text-[12px] font-body text-on-surface-variant leading-snug">
              {/* 已解锁是高风险提示态，用 error 文字色单独强调，其余仍是次要文字色。 */}
              <Text style={unlocked ? { color: palette.error } : undefined}>{lockText}</Text>
              {` · ${fiveDoorText(status)} · 尾门${tailgateText}`}
            </Text>
            <Text className="text-[12px] font-body text-on-surface-variant leading-snug">
              {`窗 ${windowPercent(status)}% · 帘 ${shadePercent}% · ${solarText}`}
            </Text>
          </View>
        </View>
        {/*
          40 格刻度：无电量读数时整排放灰（不画任何格）——与真实 0% 区分开：
          真实 0% 是一排正常对比的灰色刻度，而「不知道」整排都淡下去。
        */}
        <View
          testID="soc-ticks"
          className="mt-2.5 flex-row justify-between items-center h-3"
          style={socKnown ? undefined : { opacity: 0.35 }}>
          {Array.from({ length: SOC_TICK_COUNT }).map((_, index) => (
            <View
              key={index}
              className="w-[2px] h-3"
              style={{ backgroundColor: index < filledTicks ? palette['on-surface'] : palette['outline-variant'] }}
            />
          ))}
        </View>
        <View className="mt-1.5 flex-row items-center justify-between">
          <Text
            testID="soc-line"
            className="text-[11px] font-label tracking-wider"
            style={{ color: charging ? palette.secondary : palette['on-surface-variant'] }}>
            {socLine}
          </Text>
          <Text className="text-[11px] font-label text-on-surface-variant tabular-nums">
            {`${socText} / 100`}
          </Text>
        </View>
      </View>

      {/* 远程启动倒计时横幅：未生效不渲染、不占高 */}
      {remoteStart.active && bannerVisible(remoteStart.remainingSec) ? (
        <View className="mt-3">
          <RemoteStartBanner
            remainingSec={remoteStart.remainingSec}
            tone={remoteStart.phase}
            showLockNow={REMOTE_START_SHOW_LOCK_NOW}
            onLockNow={lockNow}
            lockNowBusy={runner.stateOf('door.lock') === 'pending'}
          />
        </View>
      ) : null}

      {/* 快捷控制 */}
      <View className="mt-4">
        <View className="flex-row items-center justify-between mb-1.5">
          <Text className="text-[11px] font-label text-on-surface-variant">快捷控制</Text>
          <Pressable
            onPress={onCustomize}
            accessibilityRole="button"
            accessibilityLabel="自定义快捷控制"
            className="min-h-[44px] min-w-[44px] flex-row items-center justify-end gap-1 active:translate-y-[1px]">
            <Text className="text-[14px] font-icon text-on-surface">{Icon.tune}</Text>
            <Text className="text-[12px] font-label text-on-surface">自定义</Text>
          </Pressable>
        </View>
        <View className="flex-row gap-2">
          {effectiveQuickCommands(quickCommands, caps, trunkSupported).map(({ id, supported }) => {
            if (id === 'remoteStart') {
              return (
                <RemoteStartKeycap
                  key={id}
                  remoteStart={remoteStart}
                  available={remoteStartAvailable && !offline}
                  reason={offline ? '当前无法连接小鹏云，远程启动暂不可用' : remoteStartReason}
                  onPress={handleRemoteStartPress}
                />
              );
            }
            const outcome = stateFor(id);
            const pending = outcome === 'pending';
            // 失败态必须自解释：云控拒收后键帽回 error 边框 + 感叹号角标，而不是默默变回常态；
            // 8 秒后自动回常态（command-runner 的失败键帽计时器），再次点击/成功/手动关提示/切车
            // 都会提前清。
            const failed = outcome === 'failed';
            const active = activeFor(id);
            const disabled = !supported || disabledFor(id);
            // 中控锁不是「选中态」而是风险指示器：已解锁用 error 红警示，已锁止与未同步
            // 都回到常态铝面板底。其余快捷键保持原有的「已开启 = primary」语义。
            const risk = id === 'doorLock' && unlocked;
            const highlight = !risk && id !== 'doorLock' && active;
            const background = risk
              ? palette.error
              : highlight
                ? palette.primary
                : palette.surface;
            const foreground = risk
              ? palette['on-error']
              : highlight
                ? palette['on-primary']
                : palette['on-surface'];
            const iconColor = failed ? palette.error : foreground;
            // 禁用态（尾门无蓝牙/非 DF）不再整卡压 opacity：实色底 + 虚线边框 + 高对比
            // 文案，低亮度屏幕上也能看清是什么键。点击仍走 runQuick 给出原因提示。
            if (disabled) {
              return (
                <Pressable
                  key={id}
                  onPress={() => (supported ? runQuick(id) : onUnsupported('当前车型不支持'))}
                  accessibilityRole="button"
                  accessibilityLabel={QUICK_META[id].label}
                  testID={`quick-keycap-${id}`}
                  className="flex-1 items-center justify-center gap-1.5 py-2.5 px-1 rounded-lg"
                  style={{
                    backgroundColor: palette['surface-variant'],
                    borderWidth: 1,
                    borderStyle: 'dashed',
                    borderColor: palette.outline,
                  }}>
                  <Text
                    className="text-[20px] font-icon"
                    style={{ color: palette['on-surface-variant'] }}>
                    {Icon[iconFor(id)]}
                  </Text>
                  <Text
                    className="text-[12px] font-body font-medium"
                    style={{ color: palette['on-surface'] }}
                    numberOfLines={1}>
                    {QUICK_META[id].label}
                  </Text>
                </Pressable>
              );
            }
            return (
              <Keycap
                key={id}
                testID={`quick-keycap-${id}`}
                onPress={() => runQuick(id)}
                disabled={pending}
                accessibilityLabel={QUICK_META[id].label}
                className="flex-1 items-center justify-center gap-1.5 py-2.5 px-1 rounded-lg"
                radius={8}
                borderColor={failed ? palette.error : undefined}
                style={{
                  backgroundColor: background,
                }}>
                {/* 已锁止的安全常态用一颗 6dp 绿点指示，与桌面组件的键帽角标同一套语义；
                    未同步态不画点，避免把「不知道」装成「已锁好」。 */}
                {id === 'doorLock' && locked ? (
                  <View
                    pointerEvents="none"
                    className="absolute top-1.5 right-1.5 w-1.5 h-1.5 rounded-full"
                    style={{ backgroundColor: palette.secondary }}
                  />
                ) : null}
                {/* 失败角标：与锁止绿点同一位置、同一尺寸，用户不需要学第二套语义。 */}
                {failed ? (
                  <Text
                    className="absolute top-1 right-1 text-[11px] font-icon"
                    style={{ color: palette.error }}>
                    {Icon.priority_high}
                  </Text>
                ) : null}
                {pending ? (
                  <SpinnerIcon size={20} color={foreground} />
                ) : (
                  <Text className="text-[20px] font-icon" style={{ color: iconColor }}>
                    {Icon[iconFor(id)]}
                  </Text>
                )}
                <Text
                  className="text-[12px] font-body font-medium"
                  style={{ color: failed ? palette.error : foreground }}
                  numberOfLines={1}>
                  {pending ? '执行中…' : QUICK_META[id].label}
                </Text>
              </Keycap>
            );
          })}
        </View>
      </View>

      {/* 空调与温控凹槽：外层普通 View，左右两区平级，避免嵌套 Pressable 手势穿透 */}
      <View className="mt-4 flex-row items-center justify-between bg-inset border border-outline-variant rounded-lg pl-3.5 pr-2.5 py-2.5">
        <Pressable
          onPress={openClimate}
          accessibilityRole="button"
          accessibilityLabel="打开空调与温控"
          className="flex-1 min-h-[44px] justify-center active:translate-y-[1px]">
          <View className="flex-row items-center gap-0.5">
            <Text className="text-[14px] font-body font-medium text-on-surface">空调与温控</Text>
            <Text className="text-[16px] font-icon text-on-surface-variant">{Icon.chevron_right}</Text>
          </View>
          <Text className="text-[11px] font-label text-on-surface-variant mt-0.5">
            {`车内 ${innerText}°C`}
          </Text>
        </Pressable>
        <View className="flex-row items-center gap-2.5">
          <Pressable
            onPress={() => void changeTemp(-1)}
            disabled={tempPending}
            hitSlop={{ top: 5, bottom: 5, left: 5, right: 5 }}
            accessibilityLabel="降低温度"
            className="w-[34px] h-[34px] rounded-full bg-inverse-surface items-center justify-center active:translate-y-[1px]">
            <Text className="text-[18px] font-icon text-inverse-on-surface">{Icon.remove}</Text>
          </Pressable>
          <View className="items-center min-w-[46px]">
            <Text className="text-[13px] font-label font-bold text-on-surface tabular-nums">
              {`${targetText}°C`}
            </Text>
            <View className="flex-row items-end gap-[2px] mt-1 h-2">
              {[0, 1, 2, 3, 4].map((tick) => (
                <View
                  key={tick}
                  style={{
                    width: tick === 2 ? 1.5 : 1,
                    height: tick === 2 ? 8 : 6,
                    backgroundColor: tick === 2 ? palette.accent : palette['outline-variant'],
                  }}
                />
              ))}
            </View>
          </View>
          <Pressable
            onPress={() => void changeTemp(1)}
            disabled={tempPending}
            hitSlop={{ top: 5, bottom: 5, left: 5, right: 5 }}
            accessibilityLabel="升高温度"
            className="w-[34px] h-[34px] rounded-full bg-inverse-surface items-center justify-center active:translate-y-[1px]">
            <Text className="text-[18px] font-icon text-inverse-on-surface">{Icon.add}</Text>
          </Pressable>
        </View>
      </View>

      {/* 三栏专享入口 + 两行收纳入口 */}
      <View className="mt-4 border-t border-b border-outline-variant">
        <View className="flex-row border-b border-outline-variant">
          <FeatureCell icon="videocam" label="远程查看" onPress={openRemoteView} rightBorder />
          {summonSupported ? (
            <FeatureCell
              icon="swap_vert"
              label="直线召唤·蓝牙"
              note={summonBlocked ? (bleKeyEnabled === false ? '蓝牙钥匙已关闭' : '需蓝牙') : undefined}
              inactive={summonBlocked}
              onPress={() => {
                if (bleKeyEnabled === false) onUnsupported('直线召唤（蓝牙钥匙已关闭）');
                else if (summonBlocked) onUnsupported('直线召唤（需蓝牙连接）');
                else onSummon();
              }}
              rightBorder
            />
          ) : null}
          <FeatureCell
            icon="ev_station"
            label="连接充电桩·蓝牙"
            onPress={openCharger}
          />
        </View>
        <Pressable
          onPress={() => onOpenBodySecurity('doors')}
          className="flex-row items-center justify-between px-1 py-2.5 border-b border-outline-variant min-h-[44px] active:bg-surface-container">
          <Text className="text-[14px] font-body text-on-surface">车门与窗帘</Text>
          <View className="flex-row items-center gap-1">
            <Text
              className="text-[12px] font-body text-on-surface-variant flex-shrink ml-3"
              numberOfLines={1}
              ellipsizeMode="tail">
              {`${fiveDoorText(status)} · 窗 ${windowPercent(status)}% · 帘 ${shadePercent}%`}
            </Text>
            <Text className="text-[16px] font-icon text-on-surface-variant">{Icon.chevron_right}</Text>
          </View>
        </Pressable>
        <Pressable
          onPress={() => onOpenBodySecurity('security')}
          className="flex-row items-center justify-between px-1 py-2.5 min-h-[44px] active:bg-surface-container">
          <Text className="text-[14px] font-body text-on-surface">寻车与哨兵</Text>
          <View className="flex-row items-center gap-1">
            <Text
              className="text-[12px] font-body text-on-surface-variant flex-shrink ml-3"
              numberOfLines={1}
              ellipsizeMode="tail">
              {sentinelText}
            </Text>
            <Text className="text-[16px] font-icon text-on-surface-variant">{Icon.chevron_right}</Text>
          </View>
        </Pressable>
      </View>
      </ScreenScroll>

      {/*
        底部固定反馈层：贴合 Tab 栏正上方（父容器为 flex-1 的页面区），不随滚动掉出。
        失败条可点关闭；两条同时存在时各自计时、各自关闭。放在 ScreenScroll 之外是关键：
        绝对定位层若留在 ScrollView 内容里，会跟着内容一起滚出视口。
      */}
      {feedbackCount > 0 ? (
        <View
          testID="feedback-stack"
          className="absolute left-0 right-0 px-4 pb-1.5 bg-background"
          style={{ bottom: bottomOverlayInset }}>
          {remoteNote ? (
            <FeedbackBar
              kind={remoteNote.kind}
              text={remoteNote.text}
              testID="feedback-bar-remote"
              onDismiss={onDismissRemoteFeedback}
            />
          ) : null}
          {runnerNote ? (
            <FeedbackBar
              kind={runnerNote.kind}
              text={runnerNote.text}
              testID="feedback-bar"
              onDismiss={() => runner.dismissFeedback(runnerFeedback?.id)}
            />
          ) : null}
        </View>
      ) : null}
      <TrunkConfirmSheet
        visible={trunkConfirmVisible}
        vehicle={vehicle}
        status={status}
        onClose={() => setTrunkConfirmVisible(false)}
      />
    </View>
  );
}

/**
 * 远程启动键帽：四种态都画在同一个 Pressable 上（不用 Keycap 的 disabled，避免整卡
 * opacity 把对比度压到 4.5:1 以下）。未生效且门禁不可用时仍可点击——点击会走 App 的
 * `onRemoteStartPress` 给出具体原因提示。
 */
function RemoteStartKeycap({
  remoteStart,
  available,
  reason,
  onPress,
}: {
  remoteStart: RemoteStartView;
  available: boolean;
  reason: string | null;
  onPress: () => void;
}) {
  const palette = usePalette();
  const active = remoteStart.active;
  const warning = active && remoteStart.phase === 'warning';
  const degraded = !active && !available;

  const background = active
    ? warning
      ? palette['warning-container']
      : palette.primary
    : degraded
      ? palette['surface-variant']
      : palette.surface;
  const borderColor = active
    ? warning
      ? palette.warning
      : palette.primary
    : degraded
      ? palette.outline
      : palette.outline;
  const iconColor = active
    ? warning
      ? palette.warning
      : palette['on-primary']
    : degraded
      ? palette['on-surface-variant']
      : palette['on-surface'];
  const countdownColor = active
    ? warning
      ? palette.warning
      : palette['on-primary']
    : palette['on-surface'];
  const labelColor = active
    ? warning
      ? palette['on-warning-container']
      : palette['on-primary']
    : degraded
      ? palette['on-surface']
      : palette['on-surface'];

  return (
    <Pressable
      testID="quick-keycap-remoteStart"
      onPress={onPress}
      accessibilityRole="button"
      accessibilityLabel="远程启动"
      accessibilityState={degraded ? { disabled: true } : undefined}
      accessibilityHint={!active && reason ? reason : undefined}
      className="flex-1 items-center justify-center gap-1.5 py-2.5 px-1 rounded-lg"
      style={{
        backgroundColor: background,
        borderWidth: 1,
        borderStyle: degraded ? 'dashed' : 'solid',
        borderColor,
      }}>
      <Text className="text-[20px] font-icon" style={{ color: iconColor }}>
        {Icon[QUICK_META.remoteStart.icon]}
      </Text>
      {active ? (
        <>
          <Text
            className="text-[12px] font-body font-medium tabular-nums"
            style={{ color: countdownColor }}
            numberOfLines={1}>
            {formatMMSS(remoteStart.remainingSec)}
          </Text>
          <Text
            className="text-[11px] font-label"
            style={{ color: labelColor }}
            numberOfLines={1}>
            {QUICK_META.remoteStart.label}
          </Text>
        </>
      ) : (
        <Text
          className="text-[12px] font-body font-medium"
          style={{ color: countdownColor }}
          numberOfLines={1}>
          {QUICK_META.remoteStart.label}
        </Text>
      )}
    </Pressable>
  );
}

function FeatureCell({
  icon,
  label,
  note,
  inactive,
  onPress,
  rightBorder,
}: {
  icon: IconName;
  label: string;
  /** 不可用时的补充提示（如「需蓝牙」）；不可用时才有意义。 */
  note?: string;
  inactive?: boolean;
  onPress: () => void;
  rightBorder?: boolean;
}) {
  const palette = usePalette();
  const textColor = inactive ? palette['on-surface-variant'] : palette['on-surface'];
  return (
    <Pressable
      onPress={onPress}
      className="flex-1 items-center justify-center gap-1 py-2.5 min-h-[44px]"
      style={{
        // 分隔竖线：仅「可用」且需要右分隔时画单边实线；不可用态完全不带任何单边边框，
        // 否则 borderRightColor≠borderColor 会让 Android 的 DashPathEffect 整框失效退化为实线。
        borderRightWidth: rightBorder && !inactive ? 1 : 0,
        borderRightColor: palette['outline-variant'],
      }}>
      <Text className="text-[18px] font-icon" style={{ color: textColor }}>
        {Icon[icon]}
      </Text>
      <Text className="text-[12px] font-body" style={{ color: textColor }} numberOfLines={1}>
        {label}
      </Text>
      {note ? (
        <Text
          className="text-[11px] font-label"
          style={{ color: palette['on-surface-variant'] }}
          numberOfLines={1}>
          {note}
        </Text>
      ) : null}
      {inactive ? (
        // 虚线圆角框用独立绝对定位图层 + 静态 className 绘制（同 Keycap 已验证写法）：
        // 四边同宽同色，Android 才能真实渲染虚线；inset 4px 与相邻分隔线留出呼吸感。
        <View
          pointerEvents="none"
          className="absolute border border-dashed border-outline"
          style={{ top: 4, right: 4, bottom: 4, left: 4, borderRadius: 8 }}
        />
      ) : null}
    </Pressable>
  );
}
