import { useEffect, useRef, useState } from 'react';
import type * as React from 'react';
import { Pressable, ScrollView, Text, View, type ScrollViewInstance } from 'react-native';
import type { Vehicle, VehicleStatus } from '@xpeng/protocol/src/vehicles';
import { bleFindCarViaBle, bleTrunkSupported } from '@xpeng/protocol/src/vehicle-capability';
import { resolveCloudCapabilities, type CloudCapabilities } from '@xpeng/protocol/src/cloud-capability';
import { FeedbackBar, Keycap, SheetShell, SpinnerIcon } from '../components';
import { TrunkConfirmSheet } from './TrunkConfirmSheet';
import { Icon, type IconName } from '../icons';
import { TEMP_PARK_COMMAND, useBleConnected, useCommandRunner } from '../command-runner';
import { fiveDoorText, windowPercent } from '../vehicle-summary';
import { usePalette } from '../../core/theme';
import { formatMMSS } from '../../core/remote-start';

const DASH = '—';

export type RemoteStartSummary = {
  active: boolean;
  remainingSec: number;
  phase: 'normal' | 'warning';
  litSegments: number;
};

const IDLE_REMOTE_START: RemoteStartSummary = {
  active: false,
  remainingSec: 0,
  phase: 'normal',
  litSegments: 0,
};

export function BodySecuritySheet({
  visible,
  onClose,
  vehicle,
  capabilityTypeCodeOverride = null,
  caps: capsProp = null,
  status,
  bleKeyEnabled,
  bleContextReady,
  initialSection = 'doors',
  remoteStart = IDLE_REMOTE_START,
  remoteStartAvailable = true,
  remoteStartReason = null,
  onRemoteStartPress,
  remoteFeedback = null,
  onDismissRemoteFeedback,
  cloudOffline = false,
  onOfflineBlocked,
}: {
  visible: boolean;
  onClose: () => void;
  vehicle: Vehicle;
  /**
   * 仅调试接缝：只覆盖「能力判定用的车型代号」（尾门三种禁用原因），不替换真实 vehicle。
   * 命令下发仍走 useCommandRunner(vehicle)，切模拟车型只改界面呈现、不改真实车控路由。
   */
  capabilityTypeCodeOverride?: string | null;
  /** 仅调试接缝：App 按覆盖车型 + function 预设算好的能力表透传；未传时组件自行解析。 */
  caps?: CloudCapabilities | null;
  status: VehicleStatus | null;
  /** 当前车「本车蓝牙数字钥匙」总开关；null=尚未读到（冷启动占位，不当作已关闭）。 */
  bleKeyEnabled: boolean | null;
  /** 数字钥匙材料是否已准备好（理论车型不常驻，但可触发单次按需建连）。 */
  bleContextReady: boolean;
  initialSection?: 'doors' | 'security';
  remoteStart?: RemoteStartSummary;
  remoteStartAvailable?: boolean;
  remoteStartReason?: string | null;
  onRemoteStartPress?: () => void;
  remoteFeedback?: { kind: 'success' | 'failed' | 'unconfirmed' | 'idle'; text: string } | null;
  /** 手动关掉远程启动反馈条（仅当 footer 正在显示远程启动反馈时生效）。 */
  onDismissRemoteFeedback?: () => void;
  /** 离线降级态：当前无法连接小鹏云（仅已就绪本地蓝牙能力与私桩可用）。 */
  cloudOffline?: boolean;
  /** 纯云端能力离线点击时的提示出口（App 负责展示 notice）。 */
  onOfflineBlocked?: (feature: string) => void;
}): React.JSX.Element {
  const runner = useCommandRunner(vehicle);
  const bleConnected = useBleConnected();
  const palette = usePalette();
  const scrollRef = useRef<ScrollViewInstance>(null);
  const [securityY, setSecurityY] = useState(0);
  const [trunkConfirmVisible, setTrunkConfirmVisible] = useState(false);
  const [offlineFeedback, setOfflineFeedback] = useState<string | null>(null);

  const d = status?.instant?.door;
  const w = status?.instant?.window;
  const ext = status?.instant?.ext;
  const solar = status?.instant?.solarRoof;
  const lockSt = d?.driver_door_lock_st;
  // 三态分开：1 已锁止 / 0 已解锁 / null 未同步。未同步绝不能当「已解锁」亮红灯。
  const locked = lockSt === 1;
  const unlocked = lockSt === 0;
  const tailgateOpen = (d?.trunk_ajar_st ?? 0) > 0;
  const sentinelOn = ext?.soldier_camera_status === 1;
  const lockText = locked ? '已锁止' : unlocked ? '已解锁' : DASH;
  // 门锁状态点：已解锁用 error（高风险）、已锁止用 secondary（安全常态）、未知用 outline。
  const lockDot = unlocked ? palette.error : locked ? palette.secondary : palette.outline;
  const tailgateText =
    d?.trunk_ajar_st === undefined ? DASH : tailgateOpen ? '已开' : '已关';
  const sentinelText =
    ext?.soldier_camera_status === undefined ? DASH : sentinelOn ? '哨兵已开启' : '哨兵未开启';
  // 能力判定用 judgeCode：调试接缝可覆盖车型代号；真实下发仍用上面的 vehicle。
  const judgeCode = capabilityTypeCodeOverride ?? vehicle.vehicleTypeCode;
  // 能力表优先用 App 透传的（Debug function 预设）；未传时按覆盖车型代号自行解析。
  const caps =
    capsProp ??
    resolveCloudCapabilities({
      vehicleTypeCode: capabilityTypeCodeOverride ?? vehicle.vehicleTypeCode,
      function: vehicle.function,
    });
  const trunkBleCapable = bleTrunkSupported(judgeCode);
  // 尾门支持 = 蓝牙（二代）或 云端 mqttTrunk 任一；云端-only 不要求蓝牙就绪。
  const trunkSupported = trunkBleCapable || caps.mqttTrunk;
  // 不再直读模块全局，改由 App 传入（避免拨开关瞬间 React 先重渲染读到旧值）。
  const trunkBleEnabled = bleKeyEnabled !== false;
  const offline = cloudOffline === true;
  const offlineBlocked = (feature: string): void => {
    // Sheet 是 Modal，App 顶部 notice 被遮挡；同步写一份页内反馈条保证用户看得见。
    setOfflineFeedback(`${feature}：当前无法连接小鹏云，仅近车蓝牙与私桩可用`);
    onOfflineBlocked?.(feature);
  };
  // 本地蓝牙链路可用（已连上或数字钥匙材料/V2 上下文已就绪）；离线态仅放行真正可走本地的动作。
  const bleLinkReady = bleConnected || bleContextReady;
  const localBleAvailable = bleKeyEnabled !== false && bleLinkReady;
  // 理论车型不常驻建连，但材料就绪时尾门可单次按需建连。
  const trunkLinkReady = bleLinkReady;
  // 仅无云端通道时才需要蓝牙门禁（云端兜底车型蓝牙关/未就绪仍可点击，由路由兜底云端）。
  const trunkBlocked =
    !trunkSupported || (!caps.mqttTrunk && trunkBleCapable && (!trunkBleEnabled || !trunkLinkReady));
  const shade = w?.sky_sun_shade_position === undefined ? DASH : String(w.sky_sun_shade_position);
  const solarText =
    solar?.solarWorkStatus === undefined
      ? DASH
      : solar.solarWorkStatus === 1
        ? '太阳能采光'
        : '太阳能待机';

  useEffect(() => {
    if (!visible) return;
    if (initialSection === 'security') {
      const timer = setTimeout(() => {
        scrollRef.current?.scrollTo({ y: Math.max(0, securityY - 8), animated: false });
      }, 60);
      return () => clearTimeout(timer);
    }
    scrollRef.current?.scrollTo({ y: 0, animated: false });
    return undefined;
  }, [visible, initialSection, securityY]);

  useEffect(() => {
    if (!offlineFeedback) return undefined;
    const timer = setTimeout(() => setOfflineFeedback(null), 3200);
    return () => clearTimeout(timer);
  }, [offlineFeedback]);

  const stateOf = (id: string) => runner.stateOf(id);

  const runDoorLock = (): void => {
    if (offline && !localBleAvailable) {
      offlineBlocked(locked ? '解锁' : '中控锁');
      return;
    }
    void runner.runId(locked ? 'door.unlock' : 'door.lock');
  };

  const runTrunkConfirm = (): void => {
    if (offline && !(trunkBleEnabled && trunkBleCapable && trunkLinkReady)) {
      offlineBlocked('电动尾门');
      return;
    }
    setTrunkConfirmVisible(true);
  };

  const runTempPark = (): void => {
    if (offline) {
      offlineBlocked('开启临停');
      return;
    }
    void runner.run(TEMP_PARK_COMMAND);
  };

  const runWindowCommand = (commandId: 'window.down' | 'window.up', feature: string): void => {
    if (offline && !localBleAvailable) {
      offlineBlocked(feature);
      return;
    }
    void runner.runId(commandId);
  };

  const runShadeCommand = (commandId: 'shade.open' | 'shade.close', feature: string): void => {
    if (offline) {
      offlineBlocked(feature);
      return;
    }
    void runner.runId(commandId);
  };

  const runSecurityCommand = (
    commandId: 'light.flash' | 'light.horn' | 'sentinel.on' | 'sentinel.off',
    feature: string,
  ): void => {
    const localFlash =
      commandId === 'light.flash' && bleFindCarViaBle(judgeCode) && localBleAvailable;
    if (offline && !localFlash) {
      offlineBlocked(feature);
      return;
    }
    void runner.runId(commandId);
  };

  const handleRemoteStartPress = (): void => {
    if (offline) {
      offlineBlocked('远程启动');
      return;
    }
    onRemoteStartPress?.();
  };

  const localFeedback = runner.feedback
    ? { kind: runner.feedback.kind, text: `指令反馈：${runner.feedback.text}` }
    : {
        kind: 'idle' as const,
        text: `指令反馈：${locked ? '车辆已锁止' : unlocked ? '车辆已解锁' : '车辆锁状态未知'}`,
      };
  const remoteShown = Boolean(remoteFeedback && remoteFeedback.text.length > 0);
  const feedback = offlineFeedback
    ? { kind: 'failed' as const, text: offlineFeedback }
    : remoteShown
      ? remoteFeedback!
      : localFeedback;
  // footer 的失败提示也要能点掉：优先关页内离线提示，其次远程启动反馈，最后车控 runner 当前条。
  const dismissFeedback = offlineFeedback
    ? () => setOfflineFeedback(null)
    : remoteShown
      ? onDismissRemoteFeedback
      : runner.feedback
        ? () => runner.dismissFeedback(runner.feedback?.id)
        : undefined;

  return (
    <>
    <SheetShell
      visible={visible}
      onClose={onClose}
      title="车身控制与安全"
      titleAccent
      height="90%"
      footer={
        <FeedbackBar
          testID="feedback-bar"
          kind={feedback.kind}
          text={feedback.text}
          onDismiss={dismissFeedback}
        />
      }>
      <ScrollView
        ref={scrollRef}
        className="flex-1"
        contentContainerClassName="px-4 pb-4"
        showsVerticalScrollIndicator={false}>
        {/* 01 门锁与车门 */}
        <View className="py-3.5 border-b border-outline-variant">
          <View className="flex-row items-center justify-between mb-2.5">
            <View className="flex-row items-center gap-1.5">
              <Text className="text-[15px] font-body font-semibold text-on-surface">门锁与车门</Text>
            </View>
            <View className="flex-row items-center gap-1.5">
              <View
                className="w-1.5 h-1.5 rounded-full"
                style={{ backgroundColor: lockDot }}
              />
              <Text className="text-[10px] font-label text-on-surface-variant">
                {`${lockText} · ${fiveDoorText(status)} · 尾门${tailgateText}`}
              </Text>
            </View>
          </View>
          <View className="flex-row flex-wrap gap-2.5">
            <DoorKeycap
              icon={unlocked ? 'lock_open' : 'lock'}
              title="中控锁"
              note={
                locked ? '已锁止 · 点按解锁' : unlocked ? '已解锁 · 点按锁止' : '状态未同步 · 点按锁止'
              }
              risk={unlocked}
              pending={stateOf(locked ? 'door.unlock' : 'door.lock') === 'pending'}
              onPress={runDoorLock}
            />
            {trunkBlocked ? (
              <View className="basis-[48%] flex-grow min-h-[72px] bg-surface-dim border border-dashed border-tertiary-fixed rounded px-3 py-3 justify-between items-start">
                <Text className="text-[20px] font-icon text-tertiary">{Icon.luggage}</Text>
                <View>
                  <Text
                    className="text-[14px] font-body font-semibold leading-tight"
                    style={{ color: palette['on-surface'] }}>
                    电动尾门
                  </Text>
                  <Text
                    className="text-[10px] font-label mt-0.5"
                    style={{ color: palette['on-surface-variant'] }}
                    numberOfLines={1}>
                    {!trunkSupported
                      ? '当前车型不支持电动尾门'
                      : bleKeyEnabled === false
                        ? '蓝牙钥匙已关闭'
                        : '需蓝牙连接'}
                  </Text>
                </View>
              </View>
            ) : (
              <DoorKeycap
                icon="luggage"
                title="电动尾门"
                note={tailgateOpen ? '已开启 · 点按关闭' : '已关闭 · 点按开启'}
                pending={stateOf(tailgateOpen ? 'trunk.close' : 'trunk.open') === 'pending'}
                onPress={runTrunkConfirm}
              />
            )}
            <DoorKeycap
              icon="local_parking"
              title="开启临停"
              note="临时停靠"
              pending={stateOf(TEMP_PARK_COMMAND.id) === 'pending'}
              onPress={runTempPark}
            />
            <RemoteStartKeycap
              state={remoteStart}
              available={remoteStartAvailable && !offline}
              reason={offline ? '当前无法连接小鹏云，远程启动暂不可用' : remoteStartReason}
              onPress={handleRemoteStartPress}
            />
          </View>
        </View>

        {/* 02 车窗与天幕 */}
        <View className="py-3.5 border-b border-outline-variant">
          <View className="flex-row items-center justify-between mb-2.5">
            <View className="flex-row items-center gap-1.5">
              <Text className="text-[15px] font-body font-semibold text-on-surface">车窗与天幕</Text>
            </View>
            <Text className="text-[10px] font-label text-on-surface-variant">
              {`四窗 ${windowPercent(status)}% · 遮阳帘 ${shade}% · ${solarText}`}
            </Text>
          </View>
          <View className="flex-row flex-wrap gap-2">
            <WindowKeycap
              icon="air"
              label="车窗通风"
              pending={stateOf('window.down') === 'pending'}
              onPress={() => runWindowCommand('window.down', '车窗通风')}
            />
            <WindowKeycap
              icon="window"
              label="关闭车窗"
              pending={stateOf('window.up') === 'pending'}
              onPress={() => runWindowCommand('window.up', '关闭车窗')}
            />
            <WindowKeycap
              icon="wb_sunny"
              label="打开遮阳帘"
              pending={stateOf('shade.open') === 'pending'}
              onPress={() => runShadeCommand('shade.open', '打开遮阳帘')}
            />
            <WindowKeycap
              icon="blinds_closed"
              label="关闭遮阳帘"
              pending={stateOf('shade.close') === 'pending'}
              onPress={() => runShadeCommand('shade.close', '关闭遮阳帘')}
            />
          </View>
        </View>

        {/* 03 寻车与哨兵 */}
        <View
          className="py-3.5"
          onLayout={(event) => setSecurityY(event.nativeEvent.layout.y)}>
          <View className="flex-row items-center justify-between mb-2.5">
            <View className="flex-row items-center gap-1.5">
              <Text className="text-[15px] font-body font-semibold text-on-surface">寻车与哨兵</Text>
            </View>
            <View className="flex-row items-center gap-1.5">
              <View
                className="w-1.5 h-1.5 rounded-full"
                style={{ backgroundColor: sentinelOn ? palette['secondary-fixed'] : palette.outline }}
              />
              <Text className="text-[10px] font-label text-on-surface-variant">
                {sentinelText}
              </Text>
            </View>
          </View>
          <View className="flex-row gap-2">
            <SecurityKeycap
              icon="highlight"
              label="闪灯"
              pending={stateOf('light.flash') === 'pending'}
              onPress={() => runSecurityCommand('light.flash', '闪灯')}
            />
            <SecurityKeycap
              icon="volume_up"
              label="鸣笛"
              pending={stateOf('light.horn') === 'pending'}
              onPress={() => runSecurityCommand('light.horn', '鸣笛')}
            />
            <SecurityKeycap
              icon="shield"
              label={sentinelOn ? '关闭哨兵模式' : '开启哨兵模式'}
              pending={stateOf(sentinelOn ? 'sentinel.off' : 'sentinel.on') === 'pending'}
              onPress={() =>
                runSecurityCommand(
                  sentinelOn ? 'sentinel.off' : 'sentinel.on',
                  sentinelOn ? '关闭哨兵模式' : '开启哨兵模式',
                )
              }
            />
          </View>
        </View>

        {trunkBleCapable && !trunkLinkReady ? (
          <View className="bg-inset border border-outline-variant rounded px-3 py-2.5 flex-row items-start gap-2">
            <Text className="text-[16px] font-icon text-on-surface-variant">{Icon.bluetooth_disabled}</Text>
            <Text className="flex-1 text-[12px] font-body text-on-surface-variant">
              {caps.mqttTrunk
                ? '蓝牙未连接时，电动尾门将自动走云端兜底；直线召唤暂不可用'
                : '蓝牙未连接时，电动尾门与直线召唤暂不可用'}
            </Text>
          </View>
        ) : null}
      </ScrollView>
    </SheetShell>
    <TrunkConfirmSheet
      visible={trunkConfirmVisible}
      vehicle={vehicle}
      status={status}
      onClose={() => setTrunkConfirmVisible(false)}
    />
    </>
  );
}

function DoorKeycap({
  icon,
  title,
  note,
  risk,
  pending,
  onPress,
}: {
  icon: IconName;
  title: string;
  note: string;
  /** 已解锁是高风险警示态：error 底 + on-error 字；已锁止与未同步都用常态铝面板底。 */
  risk?: boolean;
  pending: boolean;
  onPress: () => void;
}) {
  const palette = usePalette();
  const background = risk ? palette.error : palette['surface-container-low'];
  const foreground = risk ? palette['on-error'] : palette['on-surface'];
  return (
    <Keycap
      onPress={onPress}
      disabled={pending}
      accessibilityLabel={title}
      className="basis-[48%] flex-grow min-h-[72px] rounded px-3 py-3 justify-between items-start"
      style={{ backgroundColor: background }}>
      {pending ? (
        <SpinnerIcon size={20} color={foreground} />
      ) : (
        <Text className="text-[20px] font-icon" style={{ color: foreground }}>
          {Icon[icon]}
        </Text>
      )}
      <View>
        <Text
          className="text-[14px] font-body font-semibold leading-tight"
          style={{ color: foreground }}>
          {title}
        </Text>
        <Text
          className="text-[10px] font-label mt-0.5"
          style={{
            color: risk ? palette['on-error'] : palette['on-surface-variant'],
            opacity: risk ? 0.9 : 1,
          }}
          numberOfLines={1}>
          {note}
        </Text>
      </View>
    </Keycap>
  );
}

function RemoteStartKeycap({
  state,
  available,
  reason,
  onPress,
}: {
  state: RemoteStartSummary;
  available: boolean;
  reason: string | null;
  onPress: () => void;
}) {
  const palette = usePalette();

  // 不可用（离线 / 未同步 / 无权限）：实色底 + 虚线边框降级态，不加整卡 opacity，
  // 仍可点击，由 App 弹出不可用原因提示。
  if (!available && !state.active) {
    return (
      <Pressable
        testID="body-remote-start-keycap"
        onPress={onPress}
        accessibilityRole="button"
        accessibilityLabel="远程启动"
        className="basis-[48%] flex-grow min-h-[72px] rounded bg-surface-dim border border-dashed border-tertiary-fixed px-3 py-3 justify-between items-start">
        <Text className="text-[20px] font-icon text-tertiary">{Icon.power_settings_new}</Text>
        <View>
          <Text className="text-[14px] font-body font-semibold leading-tight text-tertiary">
            远程启动
          </Text>
          <Text className="text-[10px] font-label mt-0.5 text-tertiary" numberOfLines={1}>
            {reason ?? '暂不可用'}
          </Text>
        </View>
      </Pressable>
    );
  }

  // 生效中：常规态 primary 点亮，临期（≤30s）切 warning 警示语义。
  if (state.active) {
    const warning = state.phase === 'warning';
    const background = warning ? palette['warning-container'] : palette.primary;
    const foreground = warning ? palette['on-warning-container'] : palette['on-primary'];
    const noteColor = warning ? palette.warning : palette['on-primary'];
    const borderColor = warning ? palette.warning : palette['primary-fixed-dim'];
    return (
      <Keycap
        testID="body-remote-start-keycap"
        onPress={onPress}
        accessibilityLabel="远程启动"
        borderColor={borderColor}
        borderBottomWidth={2}
        className="basis-[48%] flex-grow min-h-[72px] rounded px-3 py-3 justify-between items-start"
        style={{ backgroundColor: background }}>
        <Text className="text-[20px] font-icon" style={{ color: foreground }}>
          {Icon.power_settings_new}
        </Text>
        <View>
          <Text
            className="text-[14px] font-body font-semibold leading-tight"
            style={{ color: foreground }}>
            远程启动
          </Text>
          <Text
            className="text-[10px] font-label mt-0.5 tabular-nums"
            style={{ color: noteColor }}
            numberOfLines={1}>
            {`生效中 · ${formatMMSS(state.remainingSec)}`}
          </Text>
        </View>
      </Keycap>
    );
  }

  return (
    <Keycap
      testID="body-remote-start-keycap"
      onPress={onPress}
      accessibilityLabel="远程启动"
      className="basis-[48%] flex-grow min-h-[72px] rounded px-3 py-3 justify-between items-start"
      style={{ backgroundColor: palette['surface-container-low'] }}>
      <Text className="text-[20px] font-icon text-on-surface">{Icon.power_settings_new}</Text>
      <View>
        <Text className="text-[14px] font-body font-semibold leading-tight text-on-surface">
          远程启动
        </Text>
        <Text className="text-[10px] font-label mt-0.5 text-on-surface-variant" numberOfLines={1}>
          2 分钟启动窗口
        </Text>
      </View>
    </Keycap>
  );
}

function WindowKeycap({
  icon,
  label,
  pending,
  onPress,
}: {
  icon: IconName;
  label: string;
  pending: boolean;
  onPress: () => void;
}) {
  return (
    <Keycap
      onPress={onPress}
      disabled={pending}
      accessibilityLabel={label}
      className="basis-[48%] flex-grow h-[54px] rounded bg-surface-container-low px-3 flex-row items-center gap-2.5">
      {pending ? (
        <SpinnerIcon size={18} className="text-on-surface" />
      ) : (
        <Text className="text-[20px] font-icon text-on-surface">{Icon[icon]}</Text>
      )}
      <Text className="text-[14px] font-body font-medium text-on-surface" numberOfLines={1}>
        {label}
      </Text>
    </Keycap>
  );
}

function SecurityKeycap({
  icon,
  label,
  pending,
  onPress,
}: {
  icon: IconName;
  label: string;
  pending: boolean;
  onPress: () => void;
}) {
  return (
    <Keycap
      onPress={onPress}
      disabled={pending}
      accessibilityLabel={label}
      className="flex-1 min-h-[64px] rounded bg-surface-container-low px-2 py-2.5 items-center justify-center gap-1.5">
      {pending ? (
        <SpinnerIcon size={18} className="text-on-surface" />
      ) : (
        <Text className="text-[20px] font-icon text-on-surface">{Icon[icon]}</Text>
      )}
      <Text className="text-[14px] font-body font-medium text-on-surface text-center" numberOfLines={1}>
        {label}
      </Text>
    </Keycap>
  );
}
