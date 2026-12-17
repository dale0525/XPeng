import type * as React from 'react';
import type { ReactNode } from 'react';
import { useRef } from 'react';
import { Pressable, Text, View } from 'react-native';
import type { UserProfile, Vehicle } from '@xpeng/protocol/src/vehicles';
import { vehicleModelLabel } from '@xpeng/protocol/src/vehicle-model';
import { DIAGNOSTIC_PRIVACY_NOTE } from '@xpeng/protocol/src/diagnostic-log';
import type { LinkState } from '../../core/car';
import type { SessionState } from '../../core/session';
import type { ThemeMode } from '../../core/theme';
import type { UpdateState } from '../../core/update';
import type { ReleasesWindow } from '../../core/changelog-types';
import type { DebugUpdateName } from '../update-changelog-modal';
import { HairlineRow, HardwareSwitch, Keycap, ScreenScroll, SectionLabel, SpinnerIcon } from '../components';
import { usePalette } from '../../core/theme';

const THEME_OPTIONS: Array<{ key: ThemeMode; label: string }> = [
  { key: 'system', label: '跟随系统' },
  { key: 'light', label: '浅色' },
  { key: 'dark', label: '深色' },
];

export function SettingsScreen(props: {
  bottomInset: number;
  session: Extract<SessionState, { kind: 'active' }>['session'];
  vehicle: Vehicle;
  profile: UserProfile | null;
  linkState: LinkState;
  latencyMs: number | null;
  mqttExpireAt: number | null;
  theme: ThemeMode;
  onThemeChange: (m: ThemeMode) => void;
  onReconnect: () => void;
  onLogout: () => void;
  versionName: string;
  versionCode?: number;
  update: UpdateState;
  onCheckUpdate: () => void;
  onDownload: () => void;
  /** 当前可用版本的完整窗口（含跨度与各版日志），用于「关于客户端」驻留盒与打开弹窗。 */
  updateWindow: ReleasesWindow | null;
  /** 重新打开跨版本更新日志弹窗（由 App 维护可见性）。 */
  onOpenChangelog: () => void;
  proximityEnabled: boolean;
  onProximityChange: (enabled: boolean) => void;
  /** 当前车是否支持 BLE V2（数字钥匙）。不支持时「靠近自动解闭锁」整块只读。 */
  bleSupported: boolean;
  thresholds: { nearRssi: number; calibrated: boolean };
  onRecalibrate: () => void;
  verboseLog: boolean;
  onVerboseLogChange: (enabled: boolean) => void;
  bluetoothReady: boolean;
  onUnsupported: (label: string) => void;
  suppressionSummary: string;
  onEditSuppression: () => void;
  /** 引导用户关闭电池优化（息屏后台扫描/原生计时的前提）。 */
  onOpenBatterySettings: () => void;
  /** 打开应用详情页（厂商自启动/后台运行白名单通常在这里）。 */
  onOpenAppDetails: () => void;
  /** 账号下全部车辆；长度 > 1 时才出现「切换车辆」入口。 */
  vehicles: readonly Vehicle[];
  onOpenVehicleSwitch: () => void;
  /** 诊断日志文件体积（原生 logInfo）。 */
  logBytes: number | null;
  logBusy: boolean;
  onShareLog: () => void | Promise<void>;
  onSaveLog: () => void | Promise<void>;
  onClearLog: () => void | Promise<void>;
  /** 调试接缝总开关（默认 false，release 下不可见也不渲染调试分区）。 */
  debugSeams: boolean;
  onToggleDebugSeams: () => void;
  onDebugRemoteStart: (kind: 'start-120' | 'start-25' | 'end' | 'clear') => void;
  onDebugOnline: (mode: 'online' | 'offline' | 'auto') => void;
  /** 注入预置更新数据 fixture，驱动弹窗各态显示（仅调试分区）。 */
  onDebugUpdateFixture: (name: DebugUpdateName) => void;
  /** 调试接缝的在线门禁覆盖：null = 按真实链路。 */
  mockOnline: boolean | null;
  /** 小米手表 Watch Gateway 的开关与可用性。 */
  watchGatewayEnabled: boolean;
  watchGatewayAvailable: boolean;
  watchGatewayConnection: { running: boolean; connected: boolean; error: string | null };
  onWatchGatewayChange: (enabled: boolean) => void;
}): React.JSX.Element {
  const {
    bottomInset,
    session,
    vehicle,
    profile,
    linkState,
    latencyMs,
    mqttExpireAt,
    theme,
    onThemeChange,
    onReconnect,
    onLogout,
    versionName,
    versionCode,
    update,
    onCheckUpdate,
    onDownload,
    updateWindow,
    onOpenChangelog,
    proximityEnabled,
    onProximityChange,
    bleSupported,
    thresholds,
    onRecalibrate,
    verboseLog,
    onVerboseLogChange,
    bluetoothReady,
    onUnsupported,
    suppressionSummary,
    onEditSuppression,
    onOpenBatterySettings,
    onOpenAppDetails,
    vehicles,
    onOpenVehicleSwitch,
    logBytes,
    logBusy,
    onShareLog,
    onSaveLog,
    onClearLog,
    debugSeams,
    onToggleDebugSeams,
    onDebugRemoteStart,
    onDebugOnline,
    onDebugUpdateFixture,
    mockOnline,
    watchGatewayEnabled,
    watchGatewayAvailable,
    watchGatewayConnection,
    onWatchGatewayChange,
  } = props;
  const palette = usePalette();
  // 版本行连续点击计数：3 秒内 5 次才切换调试接缝，避免误触（不改变该行显示内容）。
  const versionTapRef = useRef<{ count: number; firstAt: number }>({ count: 0, firstAt: 0 });
  const handleVersionTap = () => {
    const now = Date.now();
    const state = versionTapRef.current;
    if (state.count === 0 || now - state.firstAt > 3000) {
      versionTapRef.current = { count: 1, firstAt: now };
      return;
    }
    const count = state.count + 1;
    if (count >= 5) {
      versionTapRef.current = { count: 0, firstAt: 0 };
      onToggleDebugSeams();
      return;
    }
    versionTapRef.current = { count, firstAt: state.firstAt };
  };
  const watchGatewayText = !watchGatewayAvailable
    ? '实验性 / 开发者自建功能：当前安装包未包含 XMS 手表 SDK，无法启用。'
    : !watchGatewayEnabled
      ? '实验性 / 开发者自建功能。在小米 Vela 手表上查看车况，发送锁车/解锁、空调、闪灯指令。'
      : watchGatewayConnection.connected
        ? '实验性功能已连接手表，可查看车况与发送指令。'
        : watchGatewayConnection.running
          ? '实验性功能已开启，等待手表连接（请确认小米运动健康与蓝牙）。'
          : '实验性功能已开启，正在启动…';

  const linkText =
    linkState === 'online'
      ? '已连接'
      : linkState === 'connecting'
        ? '连接中'
        : linkState === 'offline'
          ? '未连接'
          : '—';
  const online = linkState === 'online';

  // 「关于客户端」驻留盒：仅当有可用新版本窗口且处于 available/下载中/安装中时展示。
  const latestVersion = updateWindow?.latest.version ?? null;
  const showResident =
    latestVersion !== null &&
    (update.kind === 'available' ||
      update.kind === 'downloading' ||
      update.kind === 'installing');
  const residentDate = updateWindow?.latest.date ?? null;
  const residentCount = updateWindow?.releases.length ?? 0;
  const residentSubtitle =
    residentCount <= 1
      ? residentDate
        ? `发布于 ${residentDate}`
        : ''
      : `包含 ${residentCount} 个版本更新${residentDate ? ` · 发布于 ${residentDate}` : ''}`;
  const residentPercent =
    update.kind === 'downloading' && update.total > 0
      ? Math.min(100, Math.round((update.done / update.total) * 100))
      : 0;
  const residentBarWidth =
    update.kind === 'installing'
      ? '100%'
      : update.kind === 'downloading' && update.total > 0
        ? `${residentPercent}%`
        : '30%';

  return (
    <ScreenScroll bottomInset={bottomInset}>
      <Section title="01 // 账户信息">
        <Card>
          <HairlineRow label="昵称" value={profile?.nickName || '—'} />
          <HairlineRow label="手机号" value={profile?.mobile ? maskMobile(profile.mobile) : '—'} />
          <HairlineRow label="令牌剩余时间" value={formatSpan(session.expiresAt - Date.now())} />
          <View className="flex-row items-center justify-between px-3 py-2.5 bg-surface-dim">
            <Text className="text-[10px] font-label text-on-surface-variant">AUTH SESSION</Text>
            <Keycap
              onPress={onLogout}
              accessibilityLabel="退出登录"
              className="min-h-[44px] px-3.5 rounded bg-surface-container-low items-center justify-center">
              <Text className="text-[11px] font-label text-on-surface">退出登录</Text>
            </Keycap>
          </View>
        </Card>
      </Section>

      <Section title="02 // 车辆档案">
        <Card>
          <HairlineRow label="车型名" value={vehicleModelLabel(vehicle) || '—'} />
          <HairlineRow label="车牌" value={vehicle.plateNo || '—'} />
          <HairlineRow label="车型代码" value={vehicle.vehicleTypeCode || '—'} />
          <HairlineRow label="VIN" value={maskVin(vehicle.vin)} />
          <HairlineRow
            label="车辆总里程"
            value={
              vehicle.totalMileage === undefined
                ? '—'
                : `${vehicle.totalMileage.toLocaleString()} km`
            }
            last={vehicles.length <= 1}
          />
          {/* 多车账号才出现切换入口；单车用户看到的车辆档案与以前完全一致。 */}
          {vehicles.length > 1 ? (
            <View className="flex-row items-center justify-between px-3 py-2.5 border-t border-outline-variant min-h-[44px]">
              <View className="flex-1 pr-3">
                <Text className="text-[14px] font-body text-on-surface-variant">切换车辆</Text>
                <Text className="text-[11px] font-label text-on-surface mt-0.5">
                  {`当前共 ${vehicles.length} 辆车`}
                </Text>
              </View>
              <Pressable
                onPress={onOpenVehicleSwitch}
                accessibilityRole="button"
                accessibilityLabel="切换车辆"
                className="min-h-[44px] flex-row items-center gap-0.5 pl-2 active:translate-y-[1px]">
                {/* 右侧不再重复「共 N 辆」：左侧已经写明，两遍只会让这一行显得拥挤。 */}
                <Text className="text-[11px] font-label text-on-surface">去切换</Text>
                <Text className="text-[11px] font-label text-on-surface">&gt;</Text>
              </Pressable>
            </View>
          ) : null}
        </Card>
      </Section>

      {/*
        诊断与日志独立成块：多车用户实测遇到问题的第一反应是「找日志」——之前它埋在
        「靠近自动解闭锁」卡片里，只有懂代码的用户才找得到。分享是主按钮（一步到系统分享
        面板），保存到下载是次按钮（能给电脑或 Issue 上传用）。
      */}
      <Section title="03 // 诊断与日志">
        <Card>
          <View className="flex-row items-center justify-between px-3 py-2.5 border-b border-outline-variant min-h-[44px]">
            <Text className="text-[14px] font-body text-on-surface-variant">日志文件</Text>
            <Text className="text-[11px] font-label text-on-surface tabular-nums">
              {logBytes === null ? '—' : formatBytes(logBytes)}
            </Text>
          </View>
          <View className="flex-row items-center justify-between px-3 py-2.5 border-b border-outline-variant min-h-[44px]">
            <View className="flex-1 pr-3">
              <Text className="text-[14px] font-body text-on-surface">详细判距日志</Text>
              <Text className="text-[11px] font-label text-on-surface-variant mt-0.5">
                打开后记录每轮 RSSI 与状态切换
              </Text>
            </View>
            <HardwareSwitch
              value={verboseLog}
              onChange={onVerboseLogChange}
              accessibilityLabel="详细判距日志"
            />
          </View>
          <View className="px-3 py-2.5 border-b border-outline-variant">
            <Text className="text-[11px] font-body text-on-surface-variant">{DIAGNOSTIC_PRIVACY_NOTE}</Text>
          </View>
          <View className="flex-row gap-2 px-3 py-2.5 border-b border-outline-variant">
            <Keycap
              onPress={onShareLog}
              disabled={logBusy}
              accessibilityLabel="分享诊断日志"
              className="flex-1 min-h-[44px] rounded bg-primary items-center justify-center">
              <Text className="text-[11px] font-label text-on-primary">分享诊断日志</Text>
            </Keycap>
            <Keycap
              onPress={onSaveLog}
              disabled={logBusy}
              accessibilityLabel="保存到下载目录"
              className="flex-1 min-h-[44px] rounded bg-surface-container-low items-center justify-center">
              <Text className="text-[11px] font-label text-on-surface">保存到下载目录</Text>
            </Keycap>
          </View>
          <View className="flex-row items-center justify-between px-3 py-2.5 min-h-[44px]">
            <Text className="text-[11px] font-label text-on-surface-variant">
              日志只存在本机，导出后也保持脱敏
            </Text>
            <Keycap
              onPress={onClearLog}
              disabled={logBusy}
              accessibilityLabel="清空日志"
              className="min-h-[44px] px-3.5 rounded bg-surface-container-low items-center justify-center">
              <Text className="text-[11px] font-label text-on-surface">清空日志</Text>
            </Keycap>
          </View>
        </Card>
      </Section>

      <Section title="04 // 靠近自动解闭锁">
        <Card>
          {!bleSupported ? (
            // 非 DF 车型没有 BLE V2 数字钥匙，判距无从谈起。不禁用开关的话，用户拨开
            // 只会看到「功能开着但什么都不发生」——那比直接说“不支持”更让人迷惑。
            <View className="px-3 py-3 border-b border-outline-variant">
              <Text className="text-[12px] font-body text-on-surface-variant">
                当前车型不支持蓝牙数字钥匙，靠近自动解闭锁不可用（云端车控不受影响）。
              </Text>
            </View>
          ) : null}
          <View className="flex-row items-center justify-between px-3 py-2.5 border-b border-outline-variant min-h-[44px]">
            <Text className="text-[14px] font-body text-on-surface">靠近自动解闭锁</Text>
            <HardwareSwitch
              value={proximityEnabled}
              onChange={onProximityChange}
              disabled={!bleSupported}
              accessibilityLabel="靠近自动解闭锁"
            />
          </View>
          <View className="flex-row items-center justify-between px-3 py-2.5 border-b border-outline-variant min-h-[44px]">
            <View>
              <Text className="text-[14px] font-body text-on-surface-variant">触发阈值</Text>
              <Text className="text-[11px] font-label text-on-surface mt-0.5 tabular-nums">
                {`${thresholds.nearRssi} dBm`}
              </Text>
            </View>
            <Pressable
              onPress={() => (bluetoothReady ? onRecalibrate() : onUnsupported('蓝牙未连接'))}
              disabled={!bleSupported}
              style={!bleSupported ? { opacity: 0.4 } : undefined}
              className="min-h-[44px] flex-row items-center gap-0.5 pl-2 active:translate-y-[1px]">
              <Text className="text-[11px] font-label text-on-surface">重新标定</Text>
              <Text className="text-[11px] font-label text-on-surface">&gt;</Text>
            </Pressable>
          </View>
          <View className="flex-row items-center justify-between px-3 py-2.5 border-b border-outline-variant min-h-[44px]">
            <View className="flex-1 pr-3">
              <Text className="text-[14px] font-body text-on-surface-variant">例外规则</Text>
              <Text className="text-[11px] font-label text-on-surface mt-0.5">
                {suppressionSummary}
              </Text>
            </View>
            <Pressable
              onPress={onEditSuppression}
              disabled={!bleSupported}
              style={!bleSupported ? { opacity: 0.4 } : undefined}
              className="min-h-[44px] flex-row items-center gap-0.5 pl-2 active:translate-y-[1px]">
              <Text className="text-[11px] font-label text-on-surface">设置例外</Text>
              <Text className="text-[11px] font-label text-on-surface">&gt;</Text>
            </Pressable>
          </View>
          <View className="px-3 py-2.5">
            <Text className="text-[14px] font-body text-on-surface-variant">后台保活设置</Text>
            <Text className="text-[11px] font-label text-on-surface-variant mt-0.5">
              息屏自动解闭锁需要持续后台扫描；请关闭本应用的电池优化限制，并在应用详情中允许自启动/后台运行。
            </Text>
            <View className="flex-row gap-2 mt-2">
              <Keycap
                onPress={onOpenBatterySettings}
                accessibilityLabel="打开电池优化设置"
                className="flex-1 min-h-[44px] rounded bg-surface-container-low items-center justify-center">
                <Text className="text-[11px] font-label text-on-surface">电池优化</Text>
              </Keycap>
              <Keycap
                onPress={onOpenAppDetails}
                accessibilityLabel="打开应用详情与自启动设置"
                className="flex-1 min-h-[44px] rounded bg-surface-container-low items-center justify-center">
                <Text className="text-[11px] font-label text-on-surface">应用详情 / 自启动</Text>
              </Keycap>
            </View>
          </View>
        </Card>
      </Section>

      <Section title="05 // 通讯与遥测连接">
        <Card>
          <View className="flex-row items-center justify-between px-3 py-2.5 border-b border-outline-variant">
            <Text className="text-[14px] font-body text-on-surface-variant">云端状态</Text>
            <View className="flex-row items-center gap-1.5">
              <View
                className="w-1.5 h-1.5 rounded-full"
                style={{ backgroundColor: online ? palette['secondary-fixed'] : palette.error }}
              />
              <Text className="text-[11px] font-label text-on-surface">{linkText}</Text>
            </View>
          </View>
          <HairlineRow
            label="往返延迟"
            value={latencyMs === null ? '— ms' : `${latencyMs} ms`}
          />
          <HairlineRow
            label="MQTT 凭据剩余"
            value={mqttExpireAt === null ? '—' : formatSpan(Math.max(0, mqttExpireAt - Date.now()))}
          />
          <View className="flex-row items-center justify-between px-3 py-2.5 bg-surface-dim">
            <Text className="text-[10px] font-label text-on-surface-variant">TELEMETRY LINK</Text>
            <Keycap
              onPress={onReconnect}
              accessibilityLabel="重新连接"
              className="min-h-[44px] px-3.5 rounded bg-surface-container-low items-center justify-center">
              <Text className="text-[11px] font-label text-on-surface">重新连接</Text>
            </Keycap>
          </View>
        </Card>
      </Section>

      <Section title="06 // 小米手表（实验性）">
        <Card>
          <View className="flex-row items-center justify-between px-3 py-2.5 border-b border-outline-variant min-h-[44px]">
            <View className="flex-1 pr-3">
              <Text className="text-[14px] font-body text-on-surface">手表遥控</Text>
              <Text className="text-[11px] font-label text-on-surface-variant mt-0.5">
                {watchGatewayText}
              </Text>
              {watchGatewayEnabled && watchGatewayConnection.error ? (
                <Text className="text-[11px] font-label text-on-surface-variant mt-0.5">
                  {watchGatewayConnection.error}
                </Text>
              ) : null}
            </View>
            <HardwareSwitch
              value={watchGatewayAvailable && watchGatewayEnabled}
              onChange={onWatchGatewayChange}
              disabled={!watchGatewayAvailable}
              accessibilityLabel="小米手表遥控"
            />
          </View>
          <View className="px-3 py-2.5">
            <Text className="text-[11px] font-label text-on-surface-variant">
              实验性 / 开发者自建功能，官方 Release 包不包含 XMS SDK；需自行获取 SDK，并用与手表 rpk 相同的签名编译安装，默认关闭。开启后保持前台服务并申请 CPU 唤醒（息屏时保持连接；系统省电策略仍可能中断），需要「附近设备」权限、已配对的小米 Vela 手表和「小米运动健康」；控制当前选中的车辆。
            </Text>
          </View>
        </Card>
      </Section>

      <Section title="07 // 外观与主题">
        <View className="bg-surface-dim border border-ink p-1 flex-row gap-1">
          {THEME_OPTIONS.map((option) => {
            const selected = theme === option.key;
            return (
              <Pressable
                key={option.key}
                onPress={() => onThemeChange(option.key)}
                className="flex-1 min-h-[44px] items-center justify-center border active:translate-y-[1px]"
                style={{
                  backgroundColor: selected ? palette.ink : palette['surface-container-low'],
                  borderColor: selected ? palette.ink : palette['outline-variant'],
                }}>
                <Text
                  className="text-[11px] font-label"
                  style={{ color: selected ? palette['inverse-on-surface'] : palette['on-surface'] }}>
                  {option.label}
                </Text>
              </Pressable>
            );
          })}
        </View>
      </Section>

      <Section title="08 // 关于客户端">
        <Card>
          <Pressable onPress={handleVersionTap}>
            <HairlineRow
              label="当前版本"
              value={
                versionName === '—'
                  ? '—'
                  : `v${versionName}${versionCode ? ` (Build ${versionCode})` : ''}`
              }
            />
          </Pressable>
          {showResident && updateWindow ? (
            <View className="p-4" style={{ gap: 14 }}>
              <View className="bg-primary-container border border-primary/30 p-3" style={{ gap: 6 }}>
                <View className="flex-row items-center" style={{ gap: 8 }}>
                  <Text className="bg-primary text-on-primary text-[10px] leading-[12px] font-label font-bold px-1.5 py-0.5">
                    NEW
                  </Text>
                  <Text className="text-[15px] leading-[20px] font-body font-semibold text-on-surface">
                    {`发现新版本 v${latestVersion}`}
                  </Text>
                </View>
                {residentSubtitle ? (
                  <Text className="text-[12px] leading-[16px] font-body text-on-surface-variant">
                    {residentSubtitle}
                  </Text>
                ) : null}
                {update.kind === 'downloading' || update.kind === 'installing' ? (
                  <View className="mt-1" style={{ gap: 4 }}>
                    <View
                      className="w-full h-1.5 rounded overflow-hidden"
                      style={{
                        backgroundColor: palette['surface-container-highest'],
                        borderWidth: 1,
                        borderColor: palette['outline-variant'],
                      }}>
                      <View
                        className="h-full rounded"
                        style={{ width: residentBarWidth, backgroundColor: palette.primary }}
                      />
                    </View>
                    <Text className="text-[10px] leading-[12px] font-label text-on-surface-variant tabular-nums">
                      {update.kind === 'installing' ? '正在唤起系统安装器…' : `下载中 ${residentPercent}%`}
                    </Text>
                  </View>
                ) : null}
              </View>
              <View className="flex-row" style={{ gap: 12 }}>
                <Pressable
                  testID="settings-view-changelog"
                  onPress={onOpenChangelog}
                  accessibilityRole="button"
                  accessibilityLabel="查看更新日志"
                  className="flex-1 min-h-[44px] px-3 items-center justify-center"
                  style={{
                    backgroundColor: palette['surface-container-high'],
                    borderWidth: 1,
                    borderColor: palette['on-surface'],
                    borderBottomWidth: 3,
                    borderBottomColor: palette['on-surface'],
                  }}>
                  <Text className="text-[13px] font-label font-semibold text-on-surface">查看更新日志</Text>
                </Pressable>
                {update.kind === 'downloading' || update.kind === 'installing' ? (
                  <View
                    testID="settings-update-busy"
                    className="flex-1 min-h-[44px] px-3 flex-row items-center justify-center"
                    style={{
                      gap: 6,
                      backgroundColor: palette['primary-container'],
                      borderWidth: 1,
                      borderColor: palette.primary,
                      opacity: 0.8,
                    }}>
                    <SpinnerIcon size={14} color={palette['on-primary-container']} />
                    <Text className="text-[13px] font-label font-semibold text-on-primary-container">
                      {update.kind === 'installing' ? '正在安装…' : '下载中…'}
                    </Text>
                  </View>
                ) : (
                  <Pressable
                    testID="settings-update-now"
                    onPress={onDownload}
                    accessibilityRole="button"
                    accessibilityLabel="立即更新"
                    className="flex-1 min-h-[44px] px-3 items-center justify-center"
                    style={{
                      backgroundColor: palette.primary,
                      borderWidth: 1,
                      borderColor: palette['on-surface'],
                      borderBottomWidth: 3,
                      borderBottomColor: palette['on-surface'],
                    }}>
                    <Text className="text-[13px] font-label font-semibold text-on-primary">立即更新</Text>
                  </Pressable>
                )}
              </View>
            </View>
          ) : (
            <View className="flex-row items-center justify-between gap-3 px-3 py-2.5">
              <View className="flex-1">
                <Text className="text-[12px] font-body text-on-surface-variant">
                  {updateStatusText(update)}
                </Text>
                {update.kind === 'downloading' ? (
                  <View className="mt-2 h-1.5 bg-surface-dim border border-outline-variant overflow-hidden">
                    <View
                      className="h-full bg-accent"
                      style={{
                        width:
                          update.total > 0
                            ? `${Math.min(100, Math.round((update.done / update.total) * 100))}%`
                            : '30%',
                      }}
                    />
                  </View>
                ) : null}
              </View>
              <UpdateButton
                update={update}
                onCheck={onCheckUpdate}
                onDownload={onDownload}
              />
            </View>
          )}
        </Card>
      </Section>

      {debugSeams ? (
        <View testID="debug-remote-start-section">
          <Section title="08 // 远程启动调试">
            <Card>
              <View className="px-3 py-2.5 border-b border-outline-variant">
                <Text className="text-[11px] font-label text-on-surface-variant">
                  仅本地模拟，零网络 / 零蓝牙；关闭调试模式时自动清空。
                </Text>
              </View>
              <View className="flex-row flex-wrap gap-2 px-3 py-2.5 border-b border-outline-variant">
                <DebugButton
                  testID="debug-rs-start-120"
                  label="模拟生效 120s"
                  onPress={() => onDebugRemoteStart('start-120')}
                />
                <DebugButton
                  testID="debug-rs-start-25"
                  label="模拟临期 25s"
                  onPress={() => onDebugRemoteStart('start-25')}
                />
                <DebugButton
                  testID="debug-rs-end"
                  label="模拟车端结束"
                  onPress={() => onDebugRemoteStart('end')}
                />
                <DebugButton
                  testID="debug-rs-clear"
                  label="清空模拟"
                  onPress={() => onDebugRemoteStart('clear')}
                />
              </View>
              <View className="px-3 py-2.5">
                <Text className="text-[11px] font-label text-on-surface-variant">
                  {mockOnline === true
                    ? '在线门禁：放行在线已同步'
                    : mockOnline === false
                      ? '在线门禁：模拟离线不可用'
                      : '在线门禁：按真实链路'}
                </Text>
                <View className="flex-row flex-wrap gap-2 mt-2">
                  <DebugButton
                    testID="debug-rs-online-on"
                    label="放行在线已同步"
                    active={mockOnline === true}
                    onPress={() => onDebugOnline('online')}
                  />
                  <DebugButton
                    testID="debug-rs-online-off"
                    label="模拟离线不可用"
                    active={mockOnline === false}
                    onPress={() => onDebugOnline('offline')}
                  />
                  <DebugButton
                    testID="debug-rs-online-auto"
                    label="恢复正常门禁"
                    active={mockOnline === null}
                    onPress={() => onDebugOnline('auto')}
                  />
                </View>
              </View>
            </Card>
          </Section>
          <Section title="08 // 模拟更新数据">
            <Card>
              <View className="px-3 py-2.5 border-b border-outline-variant">
                <Text className="text-[11px] font-label text-on-surface-variant">
                  注入预置更新数据，驱动「发现新版本」弹窗各态（零网络）：单版本 / 跨版本折叠 / 空日志 / 下载中 / 下载失败。
                </Text>
              </View>
              <View className="flex-row flex-wrap gap-2 px-3 py-2.5">
                <DebugButton
                  testID="debug-update-fixture-single"
                  label="单版本"
                  onPress={() => onDebugUpdateFixture('single')}
                />
                <DebugButton
                  testID="debug-update-fixture-folding"
                  label="跨版本折叠"
                  onPress={() => onDebugUpdateFixture('folding')}
                />
                <DebugButton
                  testID="debug-update-fixture-empty-old"
                  label="空 / 仅对比旧版"
                  onPress={() => onDebugUpdateFixture('empty-old')}
                />
                <DebugButton
                  testID="debug-update-fixture-downloading"
                  label="下载中"
                  onPress={() => onDebugUpdateFixture('downloading')}
                />
                <DebugButton
                  testID="debug-update-fixture-failed"
                  label="下载失败"
                  onPress={() => onDebugUpdateFixture('failed')}
                />
              </View>
            </Card>
          </Section>
        </View>
      ) : null}
    </ScreenScroll>
  );
}

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <View className="mb-5">
      <SectionLabel>{title}</SectionLabel>
      {children}
    </View>
  );
}

function Card({ children }: { children: ReactNode }) {
  return (
    <View className="bg-surface-container-high border border-outline-variant">{children}</View>
  );
}

function DebugButton({
  testID,
  label,
  active = false,
  onPress,
}: {
  testID: string;
  label: string;
  active?: boolean;
  onPress: () => void;
}) {
  const palette = usePalette();
  return (
    <Pressable
      testID={testID}
      onPress={onPress}
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={{ selected: active }}
      className="min-h-[44px] px-3 py-2 items-center justify-center border active:translate-y-[1px]"
      style={{
        backgroundColor: active ? palette.primary : palette['surface-container-low'],
        borderColor: active ? palette.primary : palette.outline,
      }}>
      <Text
        className="text-[11px] font-label"
        style={{ color: active ? palette['on-primary'] : palette['on-surface'] }}>
        {label}
      </Text>
    </Pressable>
  );
}

function updateStatusText(update: UpdateState): string {
  switch (update.kind) {
    case 'idle':
      return '点击检查是否有可用更新';
    case 'checking':
      return '正在向服务器查询版本信息…';
    case 'current':
      return `当前已是最新版本 v${update.version}`;
    case 'available':
      return `发现新版本 v${update.release.version}`;
    case 'downloading':
      return update.total > 0
        ? `下载中 ${Math.min(100, Math.round((update.done / update.total) * 100))}%`
        : `下载中 ${formatBytes(update.done)}`;
    case 'installing':
      return '正在唤起系统安装器…';
    case 'failed':
      return update.message;
  }
}

function UpdateButton({
  update,
  onCheck,
  onDownload,
}: {
  update: UpdateState;
  onCheck: () => void;
  onDownload: () => void;
}) {
  if (update.kind === 'checking' || update.kind === 'downloading' || update.kind === 'installing') {
    return (
      <Keycap disabled className="min-h-[44px] px-3.5 rounded bg-surface-container-low items-center justify-center">
        <SpinnerIcon size={12} className="text-on-surface" />
      </Keycap>
    );
  }
  if (update.kind === 'available') {
    return (
      <Keycap
        onPress={onDownload}
        accessibilityLabel="下载并安装"
        className="min-h-[44px] px-3.5 rounded bg-primary items-center justify-center">
        <Text className="text-[11px] font-label text-on-primary">下载并安装</Text>
      </Keycap>
    );
  }
  return (
    <Keycap
      onPress={onCheck}
      accessibilityLabel={update.kind === 'failed' ? '重试' : '检查更新'}
      className="min-h-[44px] px-3.5 rounded bg-surface-container-low items-center justify-center">
      <Text className="text-[11px] font-label text-on-surface">
        {update.kind === 'failed' ? '重试' : '检查更新'}
      </Text>
    </Keycap>
  );
}

function maskVin(vin: string): string {
  if (!vin) return '—';
  return vin.length > 6 ? `${vin.slice(0, -6)}******` : vin;
}

function maskMobile(mobile: string): string {
  if (!mobile || mobile.length < 11) return mobile || '—';
  return `${mobile.slice(0, 3)}******${mobile.slice(-2)}`;
}

function formatSpan(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000));
  const days = Math.floor(total / 86400);
  const hours = Math.floor((total % 86400) / 3600);
  const mins = Math.floor((total % 3600) / 60);
  if (days > 0) return `${days} 天 ${hours} 小时`;
  if (hours > 0) return `${hours} 小时 ${mins} 分`;
  if (mins > 0) return `${mins} 分`;
  return '不足 1 分';
}

function formatBytes(n: number): string {
  if (n < 1024 * 1024) return `${Math.round(n / 1024)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}
