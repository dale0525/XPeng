import type * as React from 'react';
import type { ReactNode } from 'react';
import { useEffect, useRef, useState } from 'react';
import { Pressable, Text, View } from 'react-native';
import type { UserProfile, Vehicle } from '@xpeng/protocol/src/vehicles';
import type { AiConfigSummary } from '@xpeng/protocol/src/ai-contracts';
import { vehicleModelLabel } from '@xpeng/protocol/src/vehicle-model';
import { DIAGNOSTIC_PRIVACY_NOTE } from '@xpeng/protocol/src/diagnostic-log';
import {
  bleTier,
  DEBUG_TYPE_CODES,
  experimentalRangingVisible,
  experimentalV3Visible,
  proximityAutoUnlockSupported,
  unsupportedReason,
  v3ControlSupported,
} from '@xpeng/protocol/src/vehicle-capability';
import type { LinkState } from '../../core/car';
import type { BleV2VaultUiState } from '../../core/ble';
import { formatBleV2VaultStatus } from '../../core/ble-v2-vault';
import { BLE_V2_MANUAL_DEBOUNCE_MS } from '../../core/ble-v2-refresh-policy';
import { ConfirmSheet } from '../confirm-sheet';
import { DEBUG_ACTIVE_VIN_PRESETS, DEBUG_VEHICLE_PRESETS } from '../../core/debug-seams';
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

/**
 * 「模拟车型」选项标签（仅调试接缝展示，不是能力判定；判定仍只经 vehicle-capability 纯函数）。
 * 覆盖 `DEBUG_TYPE_CODES`（5 态演示）与 `DEBUG_VEHICLE_PRESETS`（Spec §3 的 7 款预设车型）
 * 的并集；标签带公开车型名（P5 / G6 / G9 / P7+ / X9 / M03 老款 / G9L / G3i）方便 UX
 * 审计师辨认。没来得及写标签的代号由 `debugTypeLabel` 回退显示代号本身，保证选项永远可选。
 */
const DEBUG_TYPE_LABELS: Record<string, string> = {
  DF: 'DF · P5 已验证',
  DG: 'DG(G3i) · 理论/近场',
  FA: 'FA(G6) · 理论',
  FE: 'FE · 三代不支持',
  DB: 'DB · 硬件不支持',
  EA: 'EA(G9) · 理论',
  FC: 'FC(P7+) · 理论',
  FJ: 'FJ(P7+) · 理论',
  HE: 'HE(X9) · 理论',
  DM: 'DM(M03 老款) · 理论',
  GB: 'GB(G9L) · 理论',
  EF: 'EF(P7i) · 二代测距',
  HA: 'HA(老款 X9) · 二代测距',
  ED: 'ED(老款 P7) · 硬件不支持',
};

/** 代号 → 标签；未知代号回退显示代号本身。 */
function debugTypeLabel(code: string): string {
  return DEBUG_TYPE_LABELS[code] ?? code;
}

/**
 * 选择器遍历的代号全集：`DEBUG_TYPE_CODES` ∪ `DEBUG_VEHICLE_PRESETS`，按首次出现顺序去重。
 * 两边都是只读元组，这里展开成数组再 Set 去重，保证既有 5 个代号与 7 款预设车型都可选。
 */
const DEBUG_TYPE_OPTIONS: readonly string[] = Array.from(
  new Set<string>([...DEBUG_TYPE_CODES.map((code) => code), ...DEBUG_VEHICLE_PRESETS]),
);

export function SettingsScreen(props: {
  bottomInset: number;
  session: Extract<SessionState, { kind: 'active' }>['session'];
  /** 真实车辆信息（车型名/车牌/VIN/里程等继续用它显示）。 */
  vehicle: Vehicle;
  /** 能力判定专用的车型载体（仅调试接缝会换掉 vehicleTypeCode；关闭时与 vehicle 相同）。 */
  capabilityVehicle: Vehicle;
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
  /** 当前车已生效的「本车蓝牙数字钥匙」总开关值（W2 席 App.tsx 传入）；null=尚未读到。 */
  bleKeyEnabled: boolean | null;
  /** 落盘并即时生效的总开关回调（W2 席 App.tsx 传入）。 */
  onBleKeyChange: (on: boolean) => void;
  /** BLE V2 离线材料保险库展示状态（仅剩余条数/时间/刷新态，不含任何材料内容）。 */
  bleVault: BleV2VaultUiState;
  /** 设置页「立即刷新」：走 manual 防抖/强刷策略。 */
  onRefreshBleVault: () => void;
  /** 设置页「清除本地凭证」确认后调用；只删当前车辆，反馈由 App setNotice 展示。 */
  onClearBleVault: () => Promise<void> | void;
  /** 03.6 多车型适配实验室：当前车已持久化的二代只测距开关值（默认关）。 */
  expRangingEnabled: boolean;
  onExpRangingChange: (on: boolean) => void;
  /** 03.6 多车型适配实验室：当前车已持久化的三代蓝牙实验开关值（默认关）。 */
  expV3Enabled: boolean;
  onExpV3Change: (on: boolean) => void;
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
  /** 车型体检报告：复制/分享进行中（默认 false），与 logBusy 一同禁用 03 卡片操作。 */
  reportBusy?: boolean;
  /** 车型体检报告：采集状态提示（由 App 按四态计算，默认空串）。 */
  reportHint?: string;
  onCopyReport?: () => void;
  onShareReport?: () => void;
  onOpenCommunity?: () => void;
  /** 最近一次复制/分享的报告文本预览（仅 `__DEV__ && debugSeams` 下由 App 传入）。 */
  lastReportPreview?: string | null;
  /** 调试接缝：注入示例蓝牙链路记录（仅 `__DEV__ && debugSeams` 下由 App 传入）。 */
  onDebugHealthTrace?: () => void;
  /** 调试接缝：注入脏样本（假 VIN/MAC/手机号/车牌/eyJ/V3 裸 hex）验证擦除器 0 命中。 */
  onDebugHealthDirtySample?: () => void;
  /** 调试接缝：03.6 开关可见性与持久值回显（`rangingVisible=/v3Visible=/ranging=/v3=/vinHash=`）。 */
  debugExpState?: string | null;
  /** 调试接缝：活跃 VIN 覆盖（R4，验证多车独立记忆）。 */
  debugActiveVin?: string;
  onDebugActiveVinChange?: (vin: string) => void;
  /** 调试接缝总开关（默认 false，release 下不可见也不渲染调试分区）。 */
  debugSeams: boolean;
  onToggleDebugSeams: () => void;
  /** 调试接缝「模拟车型」当前值（'' = 不覆盖）。 */
  debugVehicleType: string;
  /** 选择模拟车型：'' 表示不覆盖。 */
  onDebugVehicleTypeChange: (code: string) => void;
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
  /** 打开「车机应用安装（ADB）」全流程界面（全车型可见）。 */
  onOpenAdbPush: () => void;
  /** AI 车控助手模型配置摘要（Issue #37）：展示模型名与思考强度。 */
  aiConfigSummary: AiConfigSummary;
  /** 打开 AI 模型配置弹窗。 */
  onOpenAiConfig: () => void;
}): React.JSX.Element {
  const {
    bottomInset,
    session,
    vehicle,
    capabilityVehicle,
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
    bleKeyEnabled,
    onBleKeyChange,
    bleVault,
    onRefreshBleVault,
    onClearBleVault,
    expRangingEnabled,
    onExpRangingChange,
    expV3Enabled,
    onExpV3Change,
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
    reportBusy = false,
    reportHint = '',
    onCopyReport,
    onShareReport,
    onOpenCommunity,
    lastReportPreview = null,
    onDebugHealthTrace,
    onDebugHealthDirtySample,
    debugExpState = null,
    debugActiveVin = '',
    onDebugActiveVinChange,
    debugSeams,
    onToggleDebugSeams,
    debugVehicleType,
    onDebugVehicleTypeChange,
    onDebugRemoteStart,
    onDebugOnline,
    onDebugUpdateFixture,
    mockOnline,
    watchGatewayEnabled,
    watchGatewayAvailable,
    watchGatewayConnection,
    onWatchGatewayChange,
    onOpenAdbPush,
    aiConfigSummary,
    onOpenAiConfig,
  } = props;
  const palette = usePalette();
  // 车辆档案 / 账号详情默认收起（低频字段不占首屏），可展开查看完整信息。
  const [accountOpen, setAccountOpen] = useState(false);
  const [vehicleOpen, setVehicleOpen] = useState(false);
  const [clearBleVaultVisible, setClearBleVaultVisible] = useState(false);
  const [clearingBleVault, setClearingBleVault] = useState(false);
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

  // 三态能力判定只经由 vehicle-capability 的纯函数，UI 层不出现任何车型码硬编码。
  // 用 capabilityVehicle：调试接缝下换掉车型代号，否则就是同一个真实 vehicle。
  const typeCode = capabilityVehicle.vehicleTypeCode;
  const bleKeyTier = bleTier(typeCode);
  const bleKeyUnsupportedReason = unsupportedReason(typeCode);
  const [bleVaultClock, setBleVaultClock] = useState(0);
  const manualDebounceLeftMs = bleVault.manualLastAttemptMs !== null
    ? Math.max(0, BLE_V2_MANUAL_DEBOUNCE_MS - Math.max(0, Date.now() - bleVault.manualLastAttemptMs))
    : 0;
  const bleVaultManualInDebounce = manualDebounceLeftMs > 0;
  useEffect(() => {
    if (manualDebounceLeftMs <= 0) return;
    const timer = setTimeout(() => setBleVaultClock((n) => n + 1), manualDebounceLeftMs + 50);
    return () => clearTimeout(timer);
  }, [manualDebounceLeftMs, bleVaultClock]);
  const bleVaultManualSucceeded = bleVault.manualLastSucceededAtMs !== null
    && bleVault.manualLastAttemptMs !== null
    && bleVault.manualLastSucceededAtMs >= bleVault.manualLastAttemptMs;
  const bleVaultGateDisabled =
    bleKeyEnabled === false || bleKeyTier === 'unsupported' || expV3Enabled;
  const bleVaultRefreshDisabled =
    !bleVault.online || bleVault.refreshing || bleVaultManualInDebounce || bleVaultGateDisabled;
  const bleVaultRefreshLabel = bleVault.refreshing
    ? '刷新中…'
    : bleVaultGateDisabled
      ? '当前不可刷新'
      : !bleVault.online
        ? '当前离线，联网后可刷新'
        : bleVaultManualInDebounce
          ? (bleVaultManualSucceeded ? '1 分钟内已刷新' : '请 1 分钟后再试')
          : '立即刷新';
  const confirmClearBleVault = async () => {
    if (clearingBleVault) return;
    setClearingBleVault(true);
    try {
      await onClearBleVault();
    } catch {
      // 反馈由 App 的 setNotice 统一展示；这里只收拢抽屉状态。
    }
    setClearingBleVault(false);
    setClearBleVaultVisible(false);
  };
  const proximityOpen = proximityAutoUnlockSupported(typeCode);
  // 03.6 多车型适配实验室：两开关各自独立显隐，车型门禁只经纯函数（无车型码字面量）。
  const showExpRanging = experimentalRangingVisible(typeCode);
  const showExpV3 = experimentalV3Visible(typeCode);
  const v3ControlOk = v3ControlSupported(typeCode);
  // 近场开关仅在「车型开放近场」且「本车蓝牙钥匙总开关开启」时可用；总开关关闭时整区置灰但保留可见。
  const nearFieldDisabled = !proximityOpen || !bleKeyEnabled;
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
    <>
    <ScreenScroll bottomInset={bottomInset}>
      {/* 车辆与钥匙：首屏即触达高频操作（切换车辆 / 蓝牙数字钥匙 / 靠近自动解闭锁） */}
      <Group label="车辆与钥匙">
        {vehicles.length > 1 ? (
          <Card>
            <View className="flex-row items-center justify-between px-3 py-2.5 min-h-[44px]">
              <View className="flex-1 pr-3">
                <Text className="text-[14px] font-body text-on-surface">切换车辆</Text>
                <Text className="text-[11px] font-label text-on-surface-variant mt-0.5">
                  {`当前共 ${vehicles.length} 辆车`}
                </Text>
              </View>
              <Pressable
                onPress={onOpenVehicleSwitch}
                accessibilityRole="button"
                accessibilityLabel="切换车辆"
                className="min-h-[44px] flex-row items-center gap-0.5 pl-2 active:translate-y-[1px]">
                <Text className="text-[11px] font-label text-on-surface">去切换</Text>
                <Text className="text-[11px] font-label text-on-surface">&gt;</Text>
              </Pressable>
            </View>
          </Card>
        ) : null}

        {/* 本车蓝牙数字钥匙（三态能力矩阵）：判定只经 bleTier / unsupportedReason 纯函数 */}
        <Card>
          {bleKeyTier === 'verified' ? (
            <>
              <View className="flex-row items-center justify-between px-3 py-2.5 min-h-[44px]">
                <Text className="text-[14px] font-body text-on-surface">本车蓝牙数字钥匙</Text>
                <HardwareSwitch
                  value={bleKeyEnabled ?? false}
                  onChange={onBleKeyChange}
                  accessibilityLabel="本车蓝牙数字钥匙"
                />
              </View>
              <View className="px-3 py-2.5 border-t border-outline-variant">
                <Text className="text-[11px] font-label text-on-surface-variant">
                  蓝牙优先控车，失败自动改走云端网络。
                </Text>
              </View>
            </>
          ) : null}

          {bleKeyTier === 'theoretical' ? (
            <>
              <View className="px-3 py-3 border-b border-outline-variant bg-surface-container-low min-h-[44px]">
                <Text className="text-[11px] font-body text-on-surface-variant">
                  当前车型为理论兼容（未实车验证）。若蓝牙控车异常，可导出诊断日志反馈开发者，或随时关闭本车蓝牙改走纯云端。
                </Text>
              </View>
              <View className="flex-row items-center justify-between px-3 py-2.5 border-b border-outline-variant min-h-[44px]">
                <Text className="text-[14px] font-body text-on-surface">本车蓝牙数字钥匙</Text>
                <HardwareSwitch
                  value={bleKeyEnabled ?? false}
                  onChange={onBleKeyChange}
                  accessibilityLabel="本车蓝牙数字钥匙"
                />
              </View>
              {bleKeyEnabled === false ? (
                <View className="px-3 py-2.5 border-b border-outline-variant">
                  <Text className="text-[11px] font-label text-on-surface-variant">
                    已关闭：车控全部走云端；电动尾门等仅蓝牙能力不可用
                  </Text>
                </View>
              ) : null}
              <View className="flex-row items-center justify-between px-3 py-2.5 min-h-[44px]">
                <View className="flex-1 pr-3">
                  <Text className="text-[12px] font-body text-on-surface-variant">
                    蓝牙控车异常时可导出脱敏诊断日志反馈开发者
                  </Text>
                </View>
                <Pressable
                  onPress={onShareLog}
                  disabled={logBusy}
                  accessibilityRole="button"
                  accessibilityLabel="导出日志反馈"
                  style={logBusy ? { opacity: 0.4 } : undefined}
                  className="min-h-[44px] flex-row items-center gap-0.5 pl-2 active:translate-y-[1px]">
                  <Text className="text-[11px] font-label text-on-surface">导出日志反馈</Text>
                  <Text className="text-[11px] font-label text-on-surface">&gt;</Text>
                </Pressable>
              </View>
            </>
          ) : null}

          {bleKeyTier === 'verified' || bleKeyTier === 'theoretical' ? (
            <View className="px-3 py-2.5 border-t border-outline-variant">
              <View className="flex-row items-center justify-between min-h-[24px]">
                <Text className="text-[14px] font-body text-on-surface">离线蓝牙凭证</Text>
                <Text
                  testID="ble-vault-status"
                  className="text-[12px] font-label text-on-surface-variant">
                  {formatBleV2VaultStatus(bleVault.remaining, bleVault.fetchedAtMs)}
                </Text>
              </View>
              {bleVault.hint ? (
                <Text
                  testID="ble-vault-hint"
                  className="text-[11px] font-label text-on-surface-variant mt-1">
                  {bleVault.hint}
                </Text>
              ) : null}
              <View className="flex-row gap-2 mt-2">
                <Pressable
                  testID="ble-vault-refresh"
                  onPress={onRefreshBleVault}
                  disabled={bleVaultRefreshDisabled}
                  accessibilityRole="button"
                  accessibilityLabel={bleVaultRefreshLabel}
                  style={bleVaultRefreshDisabled ? { opacity: 0.4 } : undefined}
                  className="flex-1 min-h-[48px] px-3 py-2 flex-row items-center justify-center gap-1 border border-outline-variant bg-surface-container-low active:translate-y-[1px]">
                  {bleVault.refreshing ? (
                    <SpinnerIcon size={12} className="text-on-surface" />
                  ) : null}
                  <Text className="text-[11px] font-label text-on-surface text-center">
                    {bleVaultRefreshLabel}
                  </Text>
                </Pressable>
                <Pressable
                  testID="ble-vault-clear"
                  onPress={() => setClearBleVaultVisible(true)}
                  disabled={clearingBleVault}
                  accessibilityRole="button"
                  accessibilityLabel="清除本地凭证"
                  style={clearingBleVault ? { opacity: 0.4 } : undefined}
                  className="flex-1 min-h-[48px] px-3 py-2 items-center justify-center border border-outline-variant bg-surface-container-low active:translate-y-[1px]">
                  <Text className="text-[11px] font-label text-on-surface">
                    清除本地凭证
                  </Text>
                </Pressable>
              </View>
            </View>
          ) : null}

          {bleKeyTier === 'unsupported' ? (
            <View className="px-3 py-3">
              <Text className="text-[12px] font-body text-on-surface-variant">
                {bleKeyUnsupportedReason === 'legacy-hardware'
                  ? '当前车型蓝牙数字钥匙暂不受支持（硬件方案不支持，车控将通过云端网络执行）'
                  : '当前车型蓝牙数字钥匙暂不受支持（车控将通过云端网络执行）'}
              </Text>
            </View>
          ) : null}
        </Card>

        {/* 多车型适配实验室（Issue #22）：按当前车型显隐，两个开关独立、默认关闭、按车分桶 */}
        {showExpRanging || showExpV3 ? (
          <Card>
            <View className="px-3 py-2.5 border-b border-outline-variant">
              <Text className="text-[14px] font-body text-on-surface">多车型适配实验室</Text>
              <Text className="text-[11px] font-label text-on-surface-variant mt-0.5">
                仅对部分车型开放，用于验证蓝牙近场能力，按车独立记忆
              </Text>
            </View>
            {showExpRanging ? (
              <>
                <View
                  testID="exp-ranging-row"
                  className="flex-row items-center justify-between px-3 py-2.5 border-b border-outline-variant min-h-[44px]">
                  <View className="flex-1 pr-3">
                    <Text className="text-[14px] font-body text-on-surface">
                      参与靠近解闭锁测距采集（只测距、不动车）
                    </Text>
                  </View>
                  <HardwareSwitch
                    value={expRangingEnabled}
                    onChange={onExpRangingChange}
                    accessibilityLabel="参与靠近解闭锁测距采集（只测距、不动车）"
                  />
                </View>
                <View testID="exp-ranging-desc" className="px-3 py-2.5 border-b border-outline-variant">
                  <Text className="text-[11px] font-label text-on-surface-variant">
                    开启后您平时在车旁正常走动时，App 会无感记录蓝牙信号强弱，绝不会自动解锁或锁车；走近走远几次后点顶部『一键复制车型体检报告』即可
                  </Text>
                </View>
              </>
            ) : null}
            {showExpV3 ? (
              <>
                <View
                  testID="exp-v3-row"
                  className="flex-row items-center justify-between px-3 py-2.5 border-b border-outline-variant min-h-[44px]">
                  <View className="flex-1 pr-3">
                    <Text className="text-[14px] font-body text-on-surface">
                      开启三代蓝牙实验模式（未实车验证）
                    </Text>
                  </View>
                  <HardwareSwitch
                    value={expV3Enabled}
                    onChange={onExpV3Change}
                    accessibilityLabel="开启三代蓝牙实验模式（未实车验证）"
                  />
                </View>
                <View testID="exp-v3-desc" className="px-3 py-2.5">
                  <Text className="text-[11px] font-label text-on-surface-variant">
                    开启后将使用本人账号自动获取三代一次性蓝牙凭证并尝试近场控车（解锁、锁车、车窗、尾门）；
                  </Text>
                  <Text className="text-[11px] font-label text-on-surface-variant mt-0.5">
                    若失败或不在车旁会自动退回云端网络，且绝不创建或删除车辆钥匙。随时可一键关闭。
                  </Text>
                  {!v3ControlOk ? (
                    <Text
                      testID="exp-v3-nocontrol-note"
                      className="text-[11px] font-label text-on-surface-variant mt-1">
                      当前车型仅作只读凭证与蓝牙信息采集、绝不发车控指令。
                    </Text>
                  ) : null}
                </View>
              </>
            ) : null}
          </Card>
        ) : null}

        {/* 靠近自动解闭锁 */}
        <Card>
          {bleKeyTier === 'unsupported' ? (
            <View className="px-3 py-3 border-b border-outline-variant">
              <Text className="text-[12px] font-body text-on-surface-variant">
                当前车型不支持蓝牙数字钥匙，靠近自动解闭锁不可用
              </Text>
            </View>
          ) : (
            <>
              {!proximityOpen ? (
                <View className="px-3 py-3 border-b border-outline-variant">
                  <Text className="text-[12px] font-body text-on-surface-variant">
                    当前车型靠近自动解闭锁暂未开放（待实车验证后支持）
                  </Text>
                </View>
              ) : null}
              {bleKeyEnabled === false ? (
                <View className="px-3 py-3 border-b border-outline-variant">
                  <Text className="text-[12px] font-body text-on-surface-variant">
                    蓝牙钥匙已关闭
                  </Text>
                </View>
              ) : null}
            </>
          )}
          <View className="flex-row items-center justify-between px-3 py-2.5 border-b border-outline-variant min-h-[44px]">
            <Text className="text-[14px] font-body text-on-surface">靠近自动解闭锁</Text>
            <HardwareSwitch
              value={proximityEnabled}
              onChange={onProximityChange}
              disabled={nearFieldDisabled}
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
              disabled={nearFieldDisabled}
              style={nearFieldDisabled ? { opacity: 0.4 } : undefined}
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
              disabled={nearFieldDisabled}
              style={nearFieldDisabled ? { opacity: 0.4 } : undefined}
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
      </Group>

      {/* 偏好与扩展 */}
      <Group label="偏好与扩展">
        <Card>
          <View className="px-3 py-2.5 border-b border-outline-variant">
            <Text className="text-[14px] font-body text-on-surface">外观与主题</Text>
            <Text className="text-[11px] font-label text-on-surface-variant mt-0.5">切换后即时生效</Text>
          </View>
          <View className="p-3">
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
          </View>
        </Card>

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

        <Card>
          <Pressable
            testID="settings-open-adb-push"
            onPress={onOpenAdbPush}
            accessibilityRole="button"
            accessibilityLabel="车机应用安装（ADB）"
            className="flex-row items-center justify-between px-3 py-2.5 min-h-[44px] active:translate-y-[1px]">
            <View className="flex-1 pr-3">
              <Text className="text-[14px] font-body text-on-surface">车机应用安装（ADB）</Text>
              <Text className="text-[11px] font-label text-on-surface-variant mt-0.5">
                通过无线 ADB 把手机上的应用推送到车机并安装
              </Text>
            </View>
            <Text className="text-[11px] font-label text-on-surface">去安装 &gt;</Text>
          </Pressable>
        </Card>

        <Card>
          <Pressable
            testID="settings-open-ai-assistant"
            onPress={onOpenAiConfig}
            accessibilityRole="button"
            accessibilityLabel="AI 车控助手模型配置"
            className="flex-row items-center justify-between px-3 py-2.5 min-h-[44px] active:translate-y-[1px]">
            <View className="flex-1 pr-3">
              <Text className="text-[14px] font-body text-on-surface">AI 车控助手</Text>
              <Text
                numberOfLines={1}
                className="text-[11px] font-label text-on-surface-variant mt-0.5 tabular-nums">
                {aiConfigSummary.configured
                  ? `${aiConfigSummary.model || '—'} · ${aiConfigSummary.reasoningEffort}`
                  : '未配置 · 点击配置模型密钥'}
              </Text>
            </View>
            <Text className="text-[11px] font-label text-on-surface">
              {aiConfigSummary.configured ? '管理 >' : '去配置 >'}
            </Text>
          </Pressable>
        </Card>
      </Group>

      {/* 车辆档案与账户：低频字段收进「详情」，首屏不占满 */}
      <Group label="车辆档案与账户">
        <Card>
          <Pressable
            onPress={() => setAccountOpen((open) => !open)}
            accessibilityRole="button"
            accessibilityLabel={accountOpen ? '收起账号详情' : '展开账号详情'}
            className="flex-row items-center justify-between px-3 py-2.5 min-h-[44px] active:translate-y-[1px]">
            <Text className="text-[14px] font-body text-on-surface">当前账号</Text>
            <View className="flex-row items-center gap-1 flex-shrink ml-3">
              <Text className="text-[12px] font-label text-on-surface-variant flex-shrink" numberOfLines={1}>
                {`${profile?.nickName || '—'} · ${profile?.mobile ? maskMobile(profile.mobile) : '—'}`}
              </Text>
              <Text className="text-[12px] font-label text-on-surface">{accountOpen ? '收起' : '详情'} ›</Text>
            </View>
          </Pressable>
          {accountOpen ? (
            <View>
              <HairlineRow label="昵称" value={profile?.nickName || '—'} />
              <HairlineRow label="手机号" value={profile?.mobile ? maskMobile(profile.mobile) : '—'} />
              <HairlineRow label="令牌剩余时间" value={formatSpan(session.expiresAt - Date.now())} last />
            </View>
          ) : null}
          <View className="flex-row items-center justify-between px-3 py-2.5 border-t border-outline-variant bg-surface-dim">
            <Text className="text-[11px] font-label text-on-surface-variant">退出后需重新登录</Text>
            <Keycap
              onPress={onLogout}
              accessibilityLabel="退出登录"
              className="min-h-[44px] px-3.5 rounded bg-surface-container-low items-center justify-center">
              <Text className="text-[11px] font-label text-on-surface">退出登录</Text>
            </Keycap>
          </View>
        </Card>

        <Card>
          <Pressable
            onPress={() => setVehicleOpen((open) => !open)}
            accessibilityRole="button"
            accessibilityLabel={vehicleOpen ? '收起车辆档案详情' : '展开车辆档案详情'}
            className="flex-row items-center justify-between px-3 py-2.5 min-h-[44px] active:translate-y-[1px]">
            <Text className="text-[14px] font-body text-on-surface">车辆档案</Text>
            <View className="flex-row items-center gap-1 flex-shrink ml-3">
              <Text className="text-[12px] font-label text-on-surface-variant flex-shrink" numberOfLines={1}>
                {`${vehicleModelLabel(vehicle) || '—'} · ${vehicle.totalMileage === undefined ? '—' : `${vehicle.totalMileage.toLocaleString()} km`}`}
              </Text>
              <Text className="text-[12px] font-label text-on-surface">{vehicleOpen ? '收起' : '详情'} ›</Text>
            </View>
          </Pressable>
          {vehicleOpen ? (
            <View>
              <HairlineRow label="车型名" value={vehicleModelLabel(vehicle) || '—'} />
              <HairlineRow label="车牌" value={vehicle.plateNo || '—'} />
              <HairlineRow label="车型代码" value={vehicle.vehicleTypeCode || '—'} />
              <HairlineRow label="VIN" value={maskVin(vehicle.vin)} />
              <HairlineRow
                label="车辆总里程"
                value={vehicle.totalMileage === undefined ? '—' : `${vehicle.totalMileage.toLocaleString()} km`}
                last
              />
            </View>
          ) : null}
        </Card>
      </Group>

      {/* 诊断与关于 */}
      <Group label="诊断与关于">
        <Card>
          <View className="px-3 py-2.5 border-b border-outline-variant">
            <Text className="text-[14px] font-body text-on-surface">诊断与车型体检</Text>
          </View>
          <View className="px-3 py-2.5 border-b border-outline-variant">
            <Keycap
              testID="health-copy-report"
              onPress={onCopyReport}
              disabled={reportBusy || logBusy}
              accessibilityLabel="一键复制车型体检报告"
              className="w-full min-h-[44px] rounded bg-primary items-center justify-center">
              <Text className="text-[12px] font-label text-on-primary">一键复制车型体检报告</Text>
            </Keycap>
            <Text
              testID="health-report-hint"
              numberOfLines={2}
              className="text-[11px] font-label text-on-surface-variant mt-2">
              {reportHint}
            </Text>
            <View className="flex-row flex-wrap items-center gap-x-4 mt-1">
              <Pressable
                testID="health-share-report"
                onPress={onShareReport}
                disabled={reportBusy || logBusy}
                accessibilityRole="button"
                accessibilityLabel="分享精简报告"
                style={reportBusy || logBusy ? { opacity: 0.4 } : undefined}
                className="min-h-[44px] flex-row items-center active:translate-y-[1px]">
                <Text className="text-[11px] font-label text-on-surface">分享精简报告 ›</Text>
              </Pressable>
              <Pressable
                testID="health-open-community"
                onPress={onOpenCommunity}
                accessibilityRole="button"
                accessibilityLabel="前往社区反馈帖 #18"
                className="min-h-[44px] flex-row items-center active:translate-y-[1px]">
                <Text className="text-[11px] font-label text-on-surface">前往社区反馈帖 #18 ›</Text>
              </Pressable>
            </View>
          </View>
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
            <Text className="text-[11px] font-body text-on-surface-variant mt-1">
              导出日志会附带脱敏的车型能力体检快照（云端能力项/状态字段目录，不含任何个人隐私）
            </Text>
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

        <Card>
          <View className="px-3 py-2.5 border-b border-outline-variant">
            <Text className="text-[14px] font-body text-on-surface">通讯与遥测连接</Text>
          </View>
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
          <HairlineRow label="往返延迟" value={latencyMs === null ? '— ms' : `${latencyMs} ms`} />
          <HairlineRow
            label="MQTT 凭据剩余"
            value={mqttExpireAt === null ? '—' : formatSpan(Math.max(0, mqttExpireAt - Date.now()))}
          />
          <View className="flex-row items-center justify-between px-3 py-2.5 bg-surface-dim">
            <Text className="text-[11px] font-label text-on-surface-variant">遥测链路</Text>
            <Keycap
              onPress={onReconnect}
              accessibilityLabel="重新连接"
              className="min-h-[44px] px-3.5 rounded bg-surface-container-low items-center justify-center">
              <Text className="text-[11px] font-label text-on-surface">重新连接</Text>
            </Keycap>
          </View>
        </Card>

        <Card>
          <View className="px-3 py-2.5 border-b border-outline-variant">
            <Text className="text-[14px] font-body text-on-surface">关于客户端与更新</Text>
          </View>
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
                  <Text className="bg-primary text-on-primary text-[11px] leading-[14px] font-label font-bold px-1.5 py-0.5">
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
                    <Text className="text-[11px] leading-[14px] font-label text-on-surface-variant tabular-nums">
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
      </Group>

      {debugSeams ? (
        <View testID="debug-remote-start-section">
          <Section title="远程启动调试">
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
              <View className="px-3 py-2.5 border-t border-outline-variant">
                <Text className="text-[11px] font-label text-on-surface-variant">
                  模拟车型（仅调试：只改能力判定的车型代号，不发假帧、不 mock BLE；关闭调试或 Release 包即失效）
                </Text>
                <View className="flex-row flex-wrap gap-2 mt-2">
                  <DebugButton
                    testID="debug-type-none"
                    label="不覆盖"
                    active={debugVehicleType === ''}
                    onPress={() => onDebugVehicleTypeChange('')}
                  />
                  {DEBUG_TYPE_OPTIONS.map((code) => (
                    <DebugButton
                      key={code}
                      testID={`debug-type-${code}`}
                      label={debugTypeLabel(code)}
                      active={debugVehicleType === code}
                      onPress={() => onDebugVehicleTypeChange(code)}
                    />
                  ))}
                </View>
              </View>
            </Card>
          </Section>
          <Section title="模拟更新数据">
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
          {/* 车型体检报告调试接缝：仅当 App 在 `__DEV__ && debugSeams` 下传入对应 props 时渲染。 */}
          {onDebugHealthTrace || lastReportPreview ? (
          <Section title="车型体检报告调试">
            <Card>
              <View className="px-3 py-2.5 border-b border-outline-variant">
                <Text className="text-[11px] font-label text-on-surface-variant">
                  仅调试接缝：注入示例蓝牙链路记录，并展示最近一次复制/分享的报告文本（零网络）。
                </Text>
              </View>
              {onDebugHealthTrace ? (
                <View className="flex-row flex-wrap gap-2 px-3 py-2.5 border-b border-outline-variant">
                  <DebugButton
                    testID="debug-health-trace"
                    label="注入示例蓝牙链路记录"
                    onPress={onDebugHealthTrace}
                  />
                </View>
              ) : null}
              {onDebugHealthDirtySample ? (
                <View className="flex-row flex-wrap gap-2 px-3 py-2.5 border-b border-outline-variant">
                  <DebugButton
                    testID="debug-health-dirty-sample"
                    label="注入脏样本验证脱敏"
                    onPress={onDebugHealthDirtySample}
                  />
                </View>
              ) : null}
              {lastReportPreview ? (
                <View className="px-3 py-2.5">
                  <Text
                    testID="debug-health-report-preview"
                    className="text-[11px] font-label text-on-surface-variant">
                    {lastReportPreview}
                  </Text>
                </View>
              ) : null}
            </Card>
          </Section>
          ) : null}
          <Section title="多车型适配实验室调试">
            <Card>
              <View className="px-3 py-2.5 border-b border-outline-variant">
                <Text className="text-[11px] font-label text-on-surface-variant">
                  仅调试接缝：回显实验开关可见性与当前车持久值，并切换活跃 VIN 验证多车独立记忆（零网络 / 零真车）。
                </Text>
              </View>
              <View className="px-3 py-2.5 border-b border-outline-variant">
                <Text
                  testID="debug-exp-state"
                  className="text-[11px] font-label text-on-surface-variant">
                  {debugExpState ??
                    'rangingVisible=false v3Visible=false ranging=0 v3=0 vinHash=-'}
                </Text>
              </View>
              <View className="px-3 py-2.5">
                <Text className="text-[11px] font-label text-on-surface-variant">
                  活跃 VIN（仅调试：切到不同 VIN 后实验开关各自读写自己的分桶）
                </Text>
                <View className="flex-row flex-wrap gap-2 mt-2">
                  <DebugButton
                    testID="debug-active-vin-none"
                    label="真实车辆"
                    active={debugActiveVin === ''}
                    onPress={() => onDebugActiveVinChange?.('')}
                  />
                  {DEBUG_ACTIVE_VIN_PRESETS.map((preset) => (
                    <DebugButton
                      key={preset.id}
                      testID={`debug-active-vin-${preset.id}`}
                      label={preset.label}
                      active={debugActiveVin === preset.vin}
                      onPress={() => onDebugActiveVinChange?.(preset.vin)}
                    />
                  ))}
                </View>
              </View>
            </Card>
          </Section>
        </View>
      ) : null}
    </ScreenScroll>
    <ConfirmSheet
      visible={clearBleVaultVisible}
      onClose={() => setClearBleVaultVisible(false)}
      busy={clearingBleVault}
      icon="vpn_key"
      title="清除本地蓝牙凭证"
      body="将删除当前车辆的本机离线蓝牙凭证；重新联网后可再次获取，不影响其他车辆。"
      facts={[
        { icon: 'directions_car', label: '仅当前车辆' },
        { icon: 'sync', label: '联网可重新获取' },
      ]}
      confirmLabel="清除本地凭证"
      busyLabel="清除中…"
      cancelLabel="取消"
      onConfirm={() => { void confirmClearBleVault(); }}
      testID="confirm-clear-ble-vault-sheet"
      confirmTestID="confirm-clear-ble-vault-confirm"
      cancelTestID="confirm-clear-ble-vault-cancel"
    />
    </>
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

function Group({ label, children }: { label: string; children: ReactNode }) {
  return (
    <View className="mb-5">
      <SectionLabel>{label}</SectionLabel>
      <View className="gap-2">{children}</View>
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
