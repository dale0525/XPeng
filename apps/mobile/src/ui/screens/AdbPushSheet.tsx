/**
 * 「车机应用安装（ADB）」单页渐进式推装界面。
 *
 * 遵循现有明暗双主题 Design Token：静态 className 只写语义类，动态颜色一律走
 * `usePalette()`（`style={{ color: palette.xxx }}`），不硬编码浅/深底色。所有状态迁移在
 * `core/adb-push-state.ts` 的 reducer 里，本文件只负责把状态画出来与把用户操作转发给
 * `core/adb-push.ts` 的原生门面。
 *
 * 关键设计（对应审查整改）：
 * - 已装应用列表用 `FlatList` 渲染，仅在 `onViewableItemsChanged` 判定为可见的行才请求图标；
 * - 已装应用只在用户主动点「加载已装应用」或切到该页并触发加载时枚举，连接成功不自动枚举；
 * - ABI 预检由 effect 在「选定 APK × 已连接设备」就绪或任一方变化时触发，带序号丢弃过期结果，
 *   预检未完成禁用安装；
 * - 外部分享在任意连接状态下都展示导入进度 / 坏包大白话错误 / 元数据（含架构 ABI）。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator,
  FlatList,
  Image,
  Keyboard,
  PermissionsAndroid,
  Platform,
  Pressable,
  ScrollView,
  Text,
  TextInput,
  View,
  type HostInstance,
  type TextInputInstance,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { usePalette } from '../../core/theme';
import {
  adbPush,
  isAdbPushAvailable,
  onAdbConnectionState,
  onAdbProgress,
  onAdbScanResult,
  onAdbShareReceived,
} from '../../core/adb-push';
import {
  adbPushReducer,
  INSTALL_NOTICES,
  shouldReopenForResult,
  canStartInstall,
  filterInstalledApps,
  formatBytes,
  formatHistoryDisplay,
  initialAdbPushState,
  isAbiBlocked,
  parseHostPort,
  applyShare,
  acceptPick,
  type ShareCursor,
  translateAdbError,
  type AdbApkInfo,
  type AdbPushProgress,
  type AdbPushResult,
  type AdbPushState,
  type AdbShareState,
  type InstalledAppItem,
} from '../../core/adb-push-state';
import { Icon } from '../icons';
import { Keycap, SheetShell } from '../components';
import { useKeyboardInputReveal, useKeyboardInset } from '../use-keyboard-inset';

let jobSeq = 0;
let requestSeq = 0;

const STAGE_TEXT: Record<string, string> = {
  pushing: '正在推送安装包',
  installing: '正在车机上安装',
  fallback_launched: '已唤起车机系统安装器',
  cleaning: '正在清理临时文件',
  cancelling: '正在取消安装',
};

export function AdbPushSheet({
  visible,
  onClose,
  onRequestOpen,
  bottomInset,
}: {
  visible: boolean;
  onClose: () => void;
  onRequestOpen?: () => void;
  bottomInset?: number;
}): React.JSX.Element {
  const palette = usePalette();
  const insets = useSafeAreaInsets();
  const keyboardInset = useKeyboardInset();
  const listRef = useRef<FlatList<InstalledAppItem>>(null);
  const { onInputFocus, onInputBlur, onScroll, scheduleReveal, reset } =
    useKeyboardInputReveal(
      () => listRef.current?.getNativeScrollRef() ?? null,
      keyboardInset,
    );
  useEffect(() => {
    reset();
  }, [visible, reset]);
  const effectiveBottomInset = Math.max(bottomInset ?? insets.bottom ?? 0, 0);
  const actionFooterPaddingBottom = keyboardInset > 0 ? 16 : Math.max(effectiveBottomInset, 16);
  const notificationAskedRef = useRef(false);
  const [dismissedShareKey, setDismissedShareKey] = useState<string | null>(null);
  const [state, setState] = useState(initialAdbPushState);
  const [notice, setNotice] = useState<string | null>(null);
  const [visiblePkgs, setVisiblePkgs] = useState<Set<string>>(() => new Set());
  const mountedRef = useRef(true);
  const stateRef = useRef(state);
  const visibleRef = useRef(visible);
  visibleRef.current = visible;
  const openRef = useRef(onRequestOpen);
  openRef.current = onRequestOpen;
  // 同一批桥接回调也必须看到上一条动作的结果。
  const dispatch = useCallback((action: Parameters<typeof adbPushReducer>[1]) => {
    const previous = stateRef.current;
    const next = adbPushReducer(previous, action);
    stateRef.current = next;
    setState(next);
    if (shouldReopenForResult(previous, next, visibleRef.current)) openRef.current?.();
  }, []);
  const abiSeq = useRef(0);
  const connectSeq = useRef(0);
  const pickSeq = useRef(0);
  const listSeq = useRef(0);
  const shareCursor = useRef<ShareCursor>({ latestAcceptedShare: null, abandonedSeq: 0 });

  const releaseSelection = useCallback((selectionId: string | null) => {
    if (!selectionId || !isAdbPushAvailable) return;
    void adbPush.releaseSelection(selectionId).catch(() => {});
  }, []);

  const applyShareRef = useRef<(share: AdbShareState | null) => void>(() => {});
  applyShareRef.current = (share) => {
    applyShare(shareCursor.current, share, stateRef.current, {
      open: () => { pickSeq.current++; onRequestOpen?.(); },
      ack: (id, seq) => { void adbPush.ackShare(id, seq).catch(() => {}); },
      release: releaseSelection,
      dispatch,
    });
  };


  const requestNotificationPermission = useCallback(() => {
    if (Platform.OS !== 'android' || Number(Platform.Version) < 33) return;
    if (notificationAskedRef.current) return;
    notificationAskedRef.current = true;
    void (async () => {
      try {
        const granted = await PermissionsAndroid.check(PermissionsAndroid.PERMISSIONS.POST_NOTIFICATIONS);
        if (granted) return;
        await PermissionsAndroid.request(PermissionsAndroid.PERMISSIONS.POST_NOTIFICATIONS, {
          title: '开启推装进度通知',
          message: '用于在通知栏显示车机安装进度与取消按钮。拒绝也不会影响继续推装。',
          buttonPositive: '允许',
          buttonNegative: '暂不',
        });
      } catch {
        // 权限申请失败时优雅降级，继续推装。
      }
    })();
  }, []);

  // 仅在用户打开本面板时按需申请通知权限（App 启动时不弹窗），同一会话只问一次。
  useEffect(() => {
    if (visible) requestNotificationPermission();
  }, [visible, requestNotificationPermission]);

  // 挂载：先订阅事件，再消费冷/热启动分享（避免消费结果早于订阅而漏事件）。
  useEffect(() => {
    mountedRef.current = true;
    if (!isAdbPushAvailable) {
      setNotice('当前安装包未包含车机应用安装（ADB）原生模块');
      return () => {
        mountedRef.current = false;
      };
    }

    const offScan = onAdbScanResult((devices) => {
      for (const d of devices) dispatch({ type: 'scan/hit', device: d });
    });
    const offState = onAdbConnectionState((event) => {
      // 单一权威来源：connected / error 由 connectAndInspect 的 Promise 结果发布（含 connectId）；
      // 事件仅补充 waiting_auth 与运行期 closed，避免双写与过期事件覆盖。
      if (event.status === 'waiting_auth') {
        dispatch({ type: 'connect/waiting_auth', connectId: event.connectId });
      } else if (event.status === 'closed') {
        dispatch({
          type: 'connect/error',
          errorCode: 'NETWORK_LOST',
          errorDetail: event.errorDetail ?? null,
          connectId: event.connectId,
        });
      }
    });
    const offProgress = onAdbProgress((p) => {
      dispatch({
        type: 'push/progress',
        jobId: p.jobId ?? undefined,
        stage: p.stage,
        done: p.done,
        total: p.total,
        message: p.message,
      });
    });
    const offShare = onAdbShareReceived((share) => applyShareRef.current(share));

    void adbPush
      .listHistory()
      .then((entries) => {
        if (mountedRef.current) dispatch({ type: 'history/set', entries });
      })
      .catch(() => {});
    void adbPush
      .consumePendingShare()
      .then((share) => {
        if (mountedRef.current) applyShareRef.current(share);
      })
      .catch(() => {});

    return () => {
      mountedRef.current = false;
      offScan();
      offState();
      offProgress();
      offShare();
      if (isAdbPushAvailable) void adbPush.stopScan().catch(() => {});
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // ABI 预检：选定 APK 与设备组合就绪 / 任一方变化即重检；按 token 丢弃过期结果。
  useEffect(() => {
    const seq = ++abiSeq.current;
    const apk = state.apk;
    const device = state.connection.device;
    const token = state.abiToken;
    if (!apk || !device || !apk.abiScan) {
      dispatch({ type: 'abi/clear', token });
      return;
    }
    dispatch({ type: 'abi/pending', token });
    if (!isAdbPushAvailable) return;
    adbPush
      .checkAbiCompat(apk.abiScan, device.abis)
      .then((abi) => {
        if (mountedRef.current && seq === abiSeq.current) dispatch({ type: 'abi/set', abi, token });
      })
      .catch(() => {
        // 预检失败不能静默清空：置 abi/error 禁用安装并提供「重试预检」。
        if (mountedRef.current && seq === abiSeq.current) dispatch({ type: 'abi/error', token });
      });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [state.apk?.selectionId, state.connection.device, state.abiToken]);

  const refreshHistory = useCallback(() => {
    if (!isAdbPushAvailable) return;
    void adbPush
      .listHistory()
      .then((entries) => {
        if (mountedRef.current) dispatch({ type: 'history/set', entries });
      })
      .catch(() => {});
  }, []);

  const handleCancelConnect = useCallback(() => {
    connectSeq.current = ++requestSeq;
    if (isAdbPushAvailable) void adbPush.disconnect().catch(() => {});
    dispatch({ type: 'connect/cancel', connectId: connectSeq.current });
  }, [dispatch]);

  const handleClose = useCallback(() => {
    const snapshot = stateRef.current;
    if (!snapshot.busy) {
      pickSeq.current++;
      listSeq.current++;
      shareCursor.current.abandonedSeq = shareCursor.current.latestAcceptedShare?.shareSeq ?? 0;
      releaseSelection(snapshot.apk?.selectionId ?? null);
      releaseSelection(snapshot.pendingShare?.apk?.selectionId ?? null);
      dispatch({ type: 'selection/abandon' });
      handleCancelConnect();
    }
    visibleRef.current = false;
    onClose();
  }, [onClose, releaseSelection, dispatch, handleCancelConnect]);

  // ── 扫描 ──
  const handleScan = useCallback(() => {
    if (!isAdbPushAvailable) return;
    if (state.scanning) {
      void adbPush.stopScan().catch(() => {});
      dispatch({ type: 'scan/stop' });
      return;
    }
    setNotice(null);
    dispatch({ type: 'scan/start' });
    adbPush
      .startScan(null)
      .catch((e: unknown) => setNotice(translateAdbError(errorCodeOf(e, 'SCAN_FAILED'), messageOf(e))))
      .finally(() => {
        if (mountedRef.current) dispatch({ type: 'scan/stop' });
      });
  }, [state.scanning]);

  // ── 连接 ──
  const handleConnect = useCallback(
    (host: string, port: number) => {
      if (!isAdbPushAvailable || stateRef.current.busy) return;
      setNotice(null);
      const seq = ++requestSeq;
      connectSeq.current = seq;
      void adbPush.disconnect().catch(() => {});
      dispatch({ type: 'connect/start', host, port, connectId: seq });
      adbPush
        .connectAndInspect(host, port, seq)
        .then((device) => {
          if (!mountedRef.current || seq !== connectSeq.current) return;
          dispatch({ type: 'connect/connected', device, connectId: device.connectId });
          refreshHistory();
        })
        .catch((e: unknown) => {
          if (!mountedRef.current || seq !== connectSeq.current) return;
          const connectId = (e as { userInfo?: { connectId?: number } })?.userInfo?.connectId ?? seq;
          dispatch({ type: 'connect/error', errorCode: errorCodeOf(e), errorDetail: messageOf(e), connectId });
        });
    },
    [refreshHistory],
  );

  const handleManualConnect = useCallback(() => {
    const parsed = parseHostPort(state.manualInput);
    if (!parsed.ok) {
      setNotice(parsed.error);
      return;
    }
    handleConnect(parsed.host, parsed.port);
  }, [state.manualInput, handleConnect]);



  // ── 已装应用 ──
  const handleLoadApps = useCallback(() => {
    if (!isAdbPushAvailable || state.apps.status === 'loading') return;
    const seq = ++listSeq.current;
    dispatch({ type: 'apps/loading' });
    adbPush
      .listInstalledApps(false)
      .then((result) => {
        if (!mountedRef.current || seq !== listSeq.current) return;
        if (result.status === 'ok') dispatch({ type: 'apps/ready', items: result.items });
        else dispatch({ type: 'apps/permission_denied', message: translateAdbError('APPS_PERMISSION_DENIED', result.message ?? null) });
      })
      .catch((e: unknown) => {
        if (mountedRef.current && seq === listSeq.current) {
          dispatch({ type: 'apps/error', message: translateAdbError(errorCodeOf(e, 'APPS_PERMISSION_DENIED'), messageOf(e)) });
        }
      });
  }, [state.apps.status]);

  const selectApkInfo = useCallback(
    (apk: AdbApkInfo, seq: number) => {
      if (!acceptPick(seq, pickSeq.current, mountedRef.current, stateRef.current.busy, apk, releaseSelection)) return;
      const prev = stateRef.current.apk?.selectionId ?? null;
      if (prev && prev !== apk.selectionId) releaseSelection(prev);
      dispatch({ type: 'apk/selected', apk });
    },
    [releaseSelection],
  );

  const handleSelectApp = useCallback(
    (app: InstalledAppItem) => {
      if (!isAdbPushAvailable) return;
      const seq = ++pickSeq.current;
      setNotice(null);
      adbPush
        .inspectApkParts({
          kind: 'installed',
          packageName: app.packageName,
          label: app.label,
          versionName: app.versionName,
        })
        .then((apk) => {
          selectApkInfo(apk, seq);
        })
        .catch((e: unknown) => mountedRef.current && seq === pickSeq.current && setNotice(translateAdbError(errorCodeOf(e, 'INVALID_APK'), messageOf(e))));
    },
    [selectApkInfo],
  );

  const handlePickLocal = useCallback(() => {
    if (!isAdbPushAvailable) return;
    const seq = ++pickSeq.current;
    setNotice(null);
    adbPush
      .pickLocalApk()
      .then((apk) => {
        if (apk) selectApkInfo(apk, seq);
      })
      .catch((e: unknown) => mountedRef.current && seq === pickSeq.current && setNotice(translateAdbError(errorCodeOf(e, 'SHARE_COPY_FAILED'), messageOf(e))));
  }, [selectApkInfo]);

  // ── 推装 ──
  const startInstallWith = useCallback((apk: AdbApkInfo, options?: { abiOverride?: boolean }) => {
    if (!isAdbPushAvailable) return;
    if (stateRef.current.busy) return;
    if (options?.abiOverride && !stateRef.current.abiOverride) {
      dispatch({ type: 'abi/accept_anyway' });
    }
    const snapshot = stateRef.current;
    if (!canStartInstall(snapshot) || snapshot.apk !== apk) return;
    pickSeq.current++;
    setNotice(null);
    const jobId = `job-${Date.now()}-${++jobSeq}`;
    dispatch({ type: 'push/start', jobId });
    adbPush
      .startInstall({
        jobId,
        selectionId: apk.selectionId,
        source: apk.source,
        parts: apk.parts.map((p) => ({ path: p.path, splitName: p.splitName })),
        packageName: apk.packageName,
        allowDowngrade: false,
        allowFallback: true,
      })
      .then((result) => {
        if (!mountedRef.current) return;
        applyResult(dispatch, result, jobId);
      })
      .catch((e: unknown) => {
        if (mountedRef.current) {
          dispatch({ type: 'push/error', jobId, errorCode: errorCodeOf(e), errorDetail: messageOf(e) });
        }
      });
  }, [dispatch]);

  const handleInstall = useCallback((options?: { abiOverride?: boolean }) => {
    requestNotificationPermission();
    const snapshot = stateRef.current;
    if (snapshot.apk === null) return;
    if (!options?.abiOverride && !canStartInstall(snapshot)) return;
    startInstallWith(snapshot.apk, options);
  }, [requestNotificationPermission, startInstallWith]);

  const handleCancelInstall = useCallback(() => {
    if (!isAdbPushAvailable) return;
    const jobId = stateRef.current.activeJob?.jobId ?? null;
    if (!jobId || stateRef.current.progress?.stage === 'cleaning') return;
    dispatch({ type: 'push/cancelling', jobId });
    void adbPush.cancelInstall(jobId).catch(() => {});
  }, []);

  const handleRetry = useCallback(() => {
    const snapshot = stateRef.current;
    if (snapshot.busy) return;
    // 严格使用失败任务自己的 selection 与 target（若已被 B 替换，不得重试 B）。
    const retryJob = snapshot.retryJob;
    const apkToRetry = retryJob?.apk ?? snapshot.apk;
    const target = retryJob?.target ?? snapshot.target;
    const retried = adbPushReducer(snapshot, { type: 'retry' });
    dispatch({ type: 'retry' });
    if (retried.connection.status === 'connected' && apkToRetry && canStartInstall(retried)) {
      startInstallWith(apkToRetry);
    } else if (retried.connection.status !== 'connected' && target) {
      handleConnect(target.host, target.port);
    }
  }, [handleConnect, startInstallWith]);

  const handleDeleteHistory = useCallback(
    (host: string, port: number) => {
      if (!isAdbPushAvailable) return;
      adbPush
        .removeHistory(host, port)
        .then(() => adbPush.listHistory())
        .then((entries) => {
          if (mountedRef.current) dispatch({ type: 'history/set', entries });
        })
        .catch(() => {});
    },
    [],
  );

  const handleEditAlias = useCallback(
    async (host: string, port: number, alias: string): Promise<boolean> => {
      if (!isAdbPushAvailable) {
        setNotice(translateAdbError('HISTORY_SAVE_FAILED'));
        return false;
      }
      try {
        const trimmed = alias.trim();
        await adbPush.saveHistoryAlias(host, port, trimmed === '' ? null : trimmed);
        const entries = await adbPush.listHistory();
        if (mountedRef.current) dispatch({ type: 'history/set', entries });
        return true;
      } catch {
        if (mountedRef.current) setNotice(translateAdbError('HISTORY_SAVE_FAILED'));
        return false;
      }
    },
    [dispatch],
  );

  const filteredApps = useMemo(
    () => filterInstalledApps(state.apps.items, state.apps.query),
    [state.apps.items, state.apps.query],
  );

  const connected = state.connection.status === 'connected';
  const connecting = state.connection.status === 'connecting' || state.connection.status === 'waiting_auth';
  const locked = state.busy || connecting;
  const showProgress = state.busy && state.progress !== null;
  const abiBlocked = isAbiBlocked(state);
  const listData = connected && state.source === 'apps' && state.apps.status === 'ready' ? filteredApps : [];

  const onViewableItemsChanged = useRef(({ viewableItems }: { viewableItems: Array<{ item: unknown }> }) => {
    const next = new Set<string>();
    for (const token of viewableItems) {
      const item = token.item as InstalledAppItem | undefined;
      if (item?.packageName) next.add(item.packageName);
    }
    setVisiblePkgs(next);
  }).current;
  const viewabilityConfig = useRef({ itemVisiblePercentThreshold: 10 }).current;

  useEffect(() => {
    // 数据源切换时清空可见集合，避免过期包名残留。
    setVisiblePkgs(new Set());
  }, [state.source, state.apps.status]);

  const shareKey = `${state.share.shareSeq}:${state.share.shareId ?? ''}`;
  const showShareBanner =
    state.share.status === 'copying' ||
    (state.share.status === 'error' && dismissedShareKey !== shareKey) ||
    (state.share.status === 'ready' && state.apk?.source === 'share' && state.apk === state.share.apk);

  const header = (
    <>
      {notice ? (
        <View className="border border-error bg-error-container px-3 py-2.5">
          <Text className="text-[12px] font-body text-on-error-container">{notice}</Text>
        </View>
      ) : null}

      {!state.busy && state.pendingShare ? (
        <Keycap
          onPress={() => {
            const current = stateRef.current;
            if (current.busy || !current.pendingShare) return;
            pickSeq.current++;
            releaseSelection(current.apk?.selectionId ?? null);
            dispatch({ type: 'share/switch' });
          }}
          accessibilityLabel="切换到新收到的分享包"
          className="min-h-[48px] items-center justify-center bg-surface-container-low">
          <Text className="text-[13px] font-label text-primary">切换到新收到的分享包</Text>
        </Keycap>
      ) : null}
      {showShareBanner ? (
        <ShareBanner
          palette={palette}
          share={state.share}
          apk={state.connection.status === 'connected' ? null : state.share.apk ?? null}
          onDismiss={state.share.status === 'error' ? () => setDismissedShareKey(shareKey) : undefined}
        />
      ) : null}

      {!connected ? (
        <TargetSection
          state={state}
          palette={palette}
          connecting={connecting}
          disabled={!isAdbPushAvailable}
          onScan={handleScan}
          onConnect={handleConnect}
          onCancelConnect={handleCancelConnect}
          onDeleteHistory={handleDeleteHistory}
          onEditAlias={handleEditAlias}
          onManualInput={(text) => dispatch({ type: 'manual/input', text })}
          onManualConnect={handleManualConnect}
          onInputFocus={onInputFocus}
          onInputBlur={onInputBlur}
        />
      ) : (
        <ConnectedHeader
          state={state}
          palette={palette}
          onReconnect={() => { if (!locked) handleCancelConnect(); }}
        />
      )}

      {connected ? (
        <>
          <SourceTabs
            source={state.source}
            palette={palette}
            disabled={locked}
            onSelect={(source) => {
              if (locked) return;
              dispatch({ type: 'source/select', source });
            }}
          />

          {state.source === 'apps' ? (
            <AppsControl
              state={state}
              palette={palette}
              disabled={!isAdbPushAvailable || locked}
              matchedCount={filteredApps.length}
              onQuery={(text) => dispatch({ type: 'apps/query', text })}
              onLoad={handleLoadApps}
              onPickLocal={handlePickLocal}
              onInputFocus={onInputFocus}
              onInputBlur={onInputBlur}
            />
          ) : null}

          {state.source === 'local' ? (
            <LocalSection
              palette={palette}
              disabled={!isAdbPushAvailable || locked}
              onPickLocal={handlePickLocal}
              apk={state.apk && state.apk.source === 'local' ? state.apk : null}
            />
          ) : null}

          {state.source === 'share' ? (
            <ShareSection palette={palette} share={state.share} apk={state.apk && state.apk.source === 'share' ? state.apk : null} />
          ) : null}
        </>
      ) : null}
    </>
  );

  const scrollFooter = (
    <>
      {connected && state.apk ? <SelectedApkCard apk={state.apk} palette={palette} /> : null}

      {connected && state.abiChecking ? (
        <View className="flex-row items-center gap-2 px-1 py-1">
          <ActivityIndicator size="small" color={palette.primary} />
          <Text className="text-[11px] font-label text-on-surface-variant">正在校验应用架构与车机是否兼容…</Text>
        </View>
      ) : null}
    </>
  );

  const actionFooter = (
    <>
      {connected && state.abiError && state.apk ? (
        <View className="border border-error bg-error-container px-3 py-3">
          <View className="flex-row items-center gap-2">
            <Text className="text-[14px] font-icon text-on-error-container">{Icon.gpp_maybe}</Text>
            <Text className="text-[12px] font-body flex-1 text-on-error-container">
              应用架构校验未能完成，为避免装错包，请重试校验后再安装。
            </Text>
          </View>
          <Keycap
            onPress={() => dispatch({ type: 'abi/retry' })}
            accessibilityLabel="重试预检"
            className="mt-2.5 min-h-[48px] rounded items-center justify-center"
            style={{ backgroundColor: palette.primary }}>
            <Text className="text-[12px] font-label text-on-primary">重试架构校验</Text>
          </Keycap>
        </View>
      ) : null}

      {connected && abiBlocked ? (
        <View className="border border-warning px-3 py-3" style={{ backgroundColor: palette['warning-container'] }}>
          <View className="flex-row items-center gap-2">
            <Text className="text-[14px] font-icon" style={{ color: palette['on-warning-container'] }}>{Icon.gpp_maybe}</Text>
            <Text className="text-[12px] font-body flex-1" style={{ color: palette['on-warning-container'] }}>
              {state.abi?.reason ?? '应用架构可能与车机不兼容'}
            </Text>
          </View>
          <View className="flex-row gap-2 mt-2.5">
            <Keycap
              onPress={() => {
                releaseSelection(stateRef.current.apk?.selectionId ?? null);
                dispatch({ type: 'abi/change_package' });
              }}
              accessibilityLabel="取消换包"
              className="flex-1 min-h-[48px] rounded items-center justify-center"
              style={{ backgroundColor: palette['surface-container-low'] }}>
              <Text className="text-[12px] font-label text-on-surface">取消换包</Text>
            </Keycap>
            <Keycap
              onPress={() => handleInstall({ abiOverride: true })}
              accessibilityLabel="仍尝试安装"
              className="flex-1 min-h-[48px] rounded items-center justify-center"
              style={{ backgroundColor: palette.primary }}>
              <Text className="text-[12px] font-label text-on-primary">仍尝试安装</Text>
            </Keycap>
          </View>
        </View>
      ) : null}

      {connected && !showProgress && state.result === null ? (
        <Keycap
          onPress={() => handleInstall()}
          disabled={!canStartInstall(state)}
          accessibilityLabel="开始推装"
          className="w-full min-h-[48px] rounded items-center justify-center"
          style={{ backgroundColor: canStartInstall(state) ? palette.primary : palette['surface-container-low'] }}>
          <View className="flex-row items-center gap-2">
            {state.abiChecking ? <ActivityIndicator size="small" color={palette['on-surface-variant']} /> : null}
            <Text
              className="text-[14px] font-label"
              style={{ color: canStartInstall(state) ? palette['on-primary'] : palette['on-surface-variant'] }}>
              {state.apk ? (state.abiChecking ? '正在校验架构…' : state.abiError ? '请先重试架构校验' : '开始推装') : '请先选择一个安装包'}
            </Text>
          </View>
        </Keycap>
      ) : null}

      {showProgress && state.progress ? (
        <ProgressCard progress={state.progress} palette={palette} cancelling={state.cancelling} onCancel={handleCancelInstall} />
      ) : null}

      {state.result ? (
        <ResultCard result={state.result} palette={palette} onRetry={handleRetry} onClose={handleClose} />
      ) : null}
    </>
  );

  const hasActionFooter =
    (connected && state.abiError && state.apk !== null) ||
    (connected && abiBlocked) ||
    (connected && !showProgress && state.result === null) ||
    showProgress ||
    state.result !== null;

  return (
    <SheetShell visible={visible} onClose={handleClose} title="车机应用安装（ADB）" titleAccent height="92%" largeCloseTarget avoidKeyboard>
      <View className="flex-1" onLayout={scheduleReveal}>
        {state.lastResultNotice ? (
          <View className="mx-4 mt-3 px-3 py-2 flex-row items-center gap-2 bg-surface-container-low">
            <View className="flex-1 gap-1">
              <Text className="text-[13px] font-body font-bold text-on-surface">上次推装：{state.lastResultNotice.title}</Text>
              <Text className="text-[12px] font-body text-on-surface-variant">{state.lastResultNotice.detail}</Text>
            </View>
            <Keycap
              accessibilityLabel="关闭上次推装提示"
              onPress={() => dispatch({ type: 'notice/dismiss' })}
              className="min-h-[48px] min-w-[48px] items-center justify-center"
              style={{ minWidth: 48, minHeight: 48 }}>
              <Text className="text-[12px] font-label text-primary">关闭</Text>
            </Keycap>
          </View>
        ) : null}
        <FlatList
          ref={listRef}
          onScroll={onScroll}
          onLayout={scheduleReveal}
          scrollEventThrottle={16}
          data={listData}
          keyExtractor={(app) => app.packageName}
          renderItem={({ item }) => (
            <AppRow
              app={item}
              palette={palette}
              active={visiblePkgs.has(item.packageName)}
              selected={state.apk?.packageName === item.packageName}
              disabled={locked}
              onSelect={() => handleSelectApp(item)}
            />
          )}
          ListHeaderComponent={
            <View className="gap-4 px-4 pt-3" onLayout={scheduleReveal}>
              {header}
            </View>
          }
          ListFooterComponent={<View className="gap-3 px-4 pb-4">{scrollFooter}</View>}
          onViewableItemsChanged={onViewableItemsChanged}
          viewabilityConfig={viewabilityConfig}
          keyboardShouldPersistTaps="handled"
          showsVerticalScrollIndicator={false}
          style={{ flex: 1 }}
          extraData={`${state.apk?.selectionId ?? ''}|${locked}|${visiblePkgs.size}`}
        />
        {hasActionFooter ? (
          <View
            className="border-t border-outline-variant bg-surface-container px-4 pt-3 gap-3"
            style={{ paddingBottom: actionFooterPaddingBottom }}>
            {actionFooter}
          </View>
        ) : null}
      </View>
    </SheetShell>
  );
}

function applyResult(
  dispatch: (action: Parameters<typeof adbPushReducer>[1]) => void,
  result: AdbPushResult,
  jobId?: string,
): void {
  switch (result.kind) {
    case 'success':
      dispatch({ type: 'push/success', jobId, rawOutput: result.rawOutput });
      break;
    case 'fallback':
      dispatch({ type: 'push/fallback', jobId, remotePath: result.remotePath });
      break;
    case 'cancelled':
      dispatch({ type: 'push/cancelled', jobId });
      break;
    case 'error':
      dispatch({ type: 'push/error', jobId, errorCode: result.errorCode, errorDetail: result.errorDetail });
      break;
  }
}

// ───────────────────────────── 子组件 ─────────────────────────────

function SectionTitle({ children, right }: { children: string; right?: React.ReactNode }) {
  return (
    <View className="flex-row items-center justify-between">
      <Text className="text-[11px] font-label text-on-surface-variant">{children}</Text>
      {right}
    </View>
  );
}

function TargetSection({
  state,
  palette,
  connecting,
  disabled,
  onScan,
  onConnect,
  onCancelConnect,
  onDeleteHistory,
  onEditAlias,
  onManualInput,
  onManualConnect,
  onInputFocus,
  onInputBlur,
}: {
  state: AdbPushState;
  palette: Record<string, string>;
  connecting: boolean;
  disabled: boolean;
  onScan: () => void;
  onConnect: (host: string, port: number) => void;
  onCancelConnect: () => void;
  onDeleteHistory: (host: string, port: number) => void;
  onEditAlias: (host: string, port: number, alias: string) => Promise<boolean>;
  onManualInput: (text: string) => void;
  onManualConnect: () => void;
  onInputFocus: (input: HostInstance | null) => void;
  onInputBlur: (input: HostInstance | null) => void;
}): React.JSX.Element {
  const manualParsed = parseHostPort(state.manualInput);
  const aliasInputRef = useRef<TextInputInstance>(null);
  const manualInputRef = useRef<TextInputInstance>(null);
  const [editingKey, setEditingKey] = useState<string | null>(null);
  const [aliasDraft, setAliasDraft] = useState('');
  const [aliasSaving, setAliasSaving] = useState(false);
  const aliasSavingRef = useRef(false);
  const errCode = state.connection.status === 'error' ? state.connection.errorCode : null;

  const submitAlias = (host: string, port: number) => {
    if (aliasSavingRef.current) return;
    aliasSavingRef.current = true;
    setAliasSaving(true);
    void onEditAlias(host, port, aliasDraft)
      .catch(() => false)
      .then((ok) => {
        if (ok) {
          Keyboard.dismiss();
          setEditingKey(null);
        }
      })
      .finally(() => {
        aliasSavingRef.current = false;
        setAliasSaving(false);
      });
  };

  return (
    <View className="gap-3">
      <SectionTitle>连接车机</SectionTitle>

      {errCode ? (
        <View className="border border-error bg-error-container px-3 py-3 gap-2">
          <View className="flex-row items-center gap-2">
            <Text className="text-[16px] font-icon" style={{ color: palette['on-error-container'] }}>{Icon.gpp_maybe}</Text>
            <Text className="text-[12px] font-body text-on-error-container flex-1">
              {translateAdbError(errCode, state.connection.errorDetail)}
            </Text>
          </View>
          <ErrorDetailToggle detail={state.connection.errorDetail} palette={palette} tone="error" />
          {state.target ? (
            <Keycap
              onPress={() => onConnect(state.target!.host, state.target!.port)}
              disabled={disabled}
              accessibilityLabel="重试连接"
              className="min-h-[48px] rounded items-center justify-center"
              style={{ backgroundColor: palette.primary }}>
              <Text className="text-[12px] font-label text-on-primary">重试连接</Text>
            </Keycap>
          ) : null}
        </View>
      ) : null}

      {state.connection.status === 'waiting_auth' ? (
        <View className="border px-3 py-3 gap-2" style={{ backgroundColor: palette['surface-container-low'], borderColor: palette['outline'] }}>
          <View className="flex-row items-center gap-2">
            <ActivityIndicator size="small" color={palette.primary} />
            <Text className="text-[13px] font-body text-on-surface flex-1">请在车机大屏点击「始终允许调试」</Text>
          </View>
          <Text className="text-[11px] font-label text-on-surface-variant">
            首次连接需在车机端确认本手机的调试授权，确认后会自动继续。
          </Text>
          <Keycap onPress={onCancelConnect} accessibilityLabel="取消连接" className="min-h-[48px] rounded items-center justify-center bg-surface-container-low">
            <Text className="text-[12px] font-label text-on-surface">取消连接</Text>
          </Keycap>
        </View>
      ) : state.connection.status === 'connecting' ? (
        <View className="flex-row items-center gap-2 border border-outline-variant px-3 py-3">
          <ActivityIndicator size="small" color={palette.primary} />
          <Text className="text-[13px] font-body text-on-surface flex-1">正在连接车机…</Text>
          <Pressable onPress={onCancelConnect} accessibilityRole="button" accessibilityLabel="取消连接" className="min-h-[48px] px-3 items-center justify-center">
            <Text className="text-[12px] font-label text-on-surface">取消</Text>
          </Pressable>
        </View>
      ) : (
        <Keycap
          onPress={onScan}
          disabled={disabled}
          accessibilityLabel={state.scanning ? '停止扫描' : '扫描局域网车机'}
          className="w-full min-h-[48px] rounded items-center justify-center"
          style={{ backgroundColor: disabled ? palette['surface-container-low'] : palette.primary }}>
          <View className="flex-row items-center gap-2">
            {state.scanning ? <ActivityIndicator size="small" color={palette['on-primary']} /> : (
              <Text className="text-[15px] font-icon" style={{ color: disabled ? palette['on-surface-variant'] : palette['on-primary'] }}>{Icon.wifi}</Text>
            )}
            <Text className="text-[14px] font-label" style={{ color: disabled ? palette['on-surface-variant'] : palette['on-primary'] }}>
              {state.scanning ? '正在扫描局域网车机…点击停止' : '扫描局域网车机（1~3 秒）'}
            </Text>
          </View>
        </Keycap>
      )}

      {!connecting && state.scanResults.length > 0 ? (
        <View className="gap-1.5">
          <SectionTitle>扫描结果</SectionTitle>
          {state.scanResults.map((device) => (
            <DeviceRow
              key={`${device.host}:${device.port}`}
              title={`${device.host}:${device.port}`}
              subtitle={device.latencyMs !== undefined ? `${device.latencyMs} ms` : '局域网'}
              icon={Icon.directions_car}
              palette={palette}
              onPress={() => onConnect(device.host, device.port)}
            />
          ))}
        </View>
      ) : null}

      {!connecting && state.history.length > 0 ? (
        <View className="gap-1.5">
          <SectionTitle>历史常用车机</SectionTitle>
          {state.history.map((entry) => {
            const key = `${entry.host}:${entry.port}`;
            const editing = editingKey === key;
            const display = formatHistoryDisplay(entry);
            return (
              <View key={key} className="gap-1.5">
                <DeviceRow
                  title={display.title}
                  subtitle={display.subtitle}
                  icon={Icon.history}
                  palette={palette}
                  onPress={() => onConnect(entry.host, entry.port)}
                  onDelete={() => onDeleteHistory(entry.host, entry.port)}
                  onEdit={() => {
                    setEditingKey(editing ? null : key);
                    setAliasDraft(entry.alias ?? '');
                  }}
                />
                {editing ? (
                  <View className="flex-row items-stretch gap-2 pl-2">
                    <TextInput
                      ref={aliasInputRef}
                      onFocus={() => onInputFocus(aliasInputRef.current)}
                      onBlur={() => onInputBlur(aliasInputRef.current)}
                      value={aliasDraft}
                      onChangeText={setAliasDraft}
                      editable={!aliasSaving}
                      autoCapitalize="none"
                      autoCorrect={false}
                      returnKeyType="done"
                      onSubmitEditing={() => submitAlias(entry.host, entry.port)}
                      placeholder="设置别名（留空则清除）"
                      placeholderTextColor={palette['on-surface-variant']}
                      className="flex-1 min-w-0 min-h-[48px] bg-inset border border-ink rounded px-3 text-[12px] font-label text-on-surface"
                      style={{ paddingVertical: 0, includeFontPadding: false, textAlignVertical: 'center' }}
                    />
                    <Keycap
                      onPress={() => submitAlias(entry.host, entry.port)}
                      disabled={aliasSaving}
                      accessibilityLabel="保存别名"
                      className="min-h-[48px] min-w-[64px] px-3 rounded items-center justify-center"
                      style={{ backgroundColor: aliasSaving ? palette['surface-container-highest'] : palette.primary }}>
                      <Text className="text-[12px] font-label" style={{ color: aliasSaving ? palette['on-surface-variant'] : palette['on-primary'] }}>
                        {aliasSaving ? '保存中…' : '保存'}
                      </Text>
                    </Keycap>
                  </View>
                ) : null}
              </View>
            );
          })}
        </View>
      ) : null}

      <View className="gap-1.5">
        <SectionTitle>手动输入</SectionTitle>
        <View className="flex-row items-stretch gap-2">
          <TextInput
            ref={manualInputRef}
            onFocus={() => onInputFocus(manualInputRef.current)}
            onBlur={() => onInputBlur(manualInputRef.current)}
            value={state.manualInput}
            onChangeText={onManualInput}
            keyboardType="numbers-and-punctuation"
            autoCapitalize="none"
            autoCorrect={false}
            placeholder="例如 192.168.1.5:5050"
            placeholderTextColor={palette['on-surface-variant']}
            editable={!disabled}
            className="flex-1 min-w-0 min-h-[48px] bg-inset border border-ink rounded px-3 text-[13px] font-label text-on-surface"
            style={{ paddingVertical: 0, includeFontPadding: false, textAlignVertical: 'center' }}
          />
          <Keycap
            onPress={onManualConnect}
            disabled={disabled || !manualParsed.ok}
            accessibilityLabel="连接手动输入的地址"
            className="min-h-[48px] px-4 rounded items-center justify-center"
            style={{ backgroundColor: !disabled && manualParsed.ok ? palette.primary : palette['surface-container-low'] }}>
            <Text className="text-[12px] font-label" style={{ color: !disabled && manualParsed.ok ? palette['on-primary'] : palette['on-surface-variant'] }}>
              连接
            </Text>
          </Keycap>
        </View>
        {state.manualInput.trim() !== '' && !manualParsed.ok ? (
          <Text className="text-[11px] font-label" style={{ color: palette.error, flexShrink: 1 }}>{manualParsed.error}</Text>
        ) : (
          <Text className="text-[11px] font-label text-on-surface-variant">
            默认端口 5050；跨网段（如 Tailscale）请直接填 IP，不走局域网扫描。
          </Text>
        )}
      </View>
    </View>
  );
}

function DeviceRow({
  title,
  subtitle,
  icon,
  palette,
  onPress,
  onDelete,
  onEdit,
}: {
  title: string;
  subtitle: string;
  icon: string;
  palette: Record<string, string>;
  onPress: () => void;
  onDelete?: () => void;
  onEdit?: () => void;
}): React.JSX.Element {
  return (
    <View className="flex-row items-center border border-outline-variant" style={{ backgroundColor: palette['surface-container-low'] }}>
      <Pressable
        onPress={onPress}
        accessibilityRole="button"
        accessibilityLabel={`连接 ${title}`}
        className="flex-1 min-w-0 min-h-[52px] flex-row items-center gap-2.5 px-3 py-2 active:translate-y-[1px]">
        <Text className="text-[18px] font-icon" style={{ color: palette.primary }}>{icon}</Text>
        <View className="flex-1 min-w-0">
          <Text className="text-[14px] font-body text-on-surface" numberOfLines={1} ellipsizeMode="tail">{title}</Text>
          <Text className="text-[11px] font-label text-on-surface-variant mt-0.5" style={{ flexShrink: 1 }}>{subtitle}</Text>
        </View>
        <Text className="text-[16px] font-icon" style={{ color: palette['on-surface-variant'] }}>{Icon.chevron_right}</Text>
      </Pressable>
      {onEdit ? (
        <Pressable
          onPress={onEdit}
          accessibilityRole="button"
          accessibilityLabel={`编辑别名 ${title}`}
          className="w-12 min-h-[52px] items-center justify-center"
          style={{ minWidth: 48, minHeight: 48 }}>
          <Text className="text-[16px] font-icon" style={{ color: palette['on-surface-variant'] }}>{Icon.tune}</Text>
        </Pressable>
      ) : null}
      {onDelete ? (
        <Pressable
          onPress={onDelete}
          accessibilityRole="button"
          accessibilityLabel={`删除 ${title}`}
          className="w-12 min-h-[52px] items-center justify-center"
          style={{ minWidth: 48, minHeight: 48 }}>
          <Text className="text-[16px] font-icon" style={{ color: palette['on-surface-variant'] }}>{Icon.close}</Text>
        </Pressable>
      ) : null}
    </View>
  );
}

function ConnectedHeader({
  state,
  palette,
  onReconnect,
}: {
  state: AdbPushState;
  palette: Record<string, string>;
  onReconnect: () => void;
}): React.JSX.Element {
  const device = state.connection.device;
  const abis = device?.abis?.join(' · ') ?? '—';
  return (
    <View className="border border-outline-variant px-3 py-3" style={{ backgroundColor: palette['surface-container-high'] }}>
      <View className="flex-row items-center justify-between">
        <View className="flex-row items-center gap-2 flex-1 pr-2">
          <Text className="text-[18px] font-icon" style={{ color: palette.primary }}>{Icon.check_circle}</Text>
          <View className="flex-1">
            <Text className="text-[14px] font-body font-bold text-on-surface" numberOfLines={1} ellipsizeMode="tail">
              {device?.model || '车机已连接'}
            </Text>
            <Text className="text-[11px] font-label text-on-surface-variant mt-0.5" style={{ flexShrink: 1 }}>
              {`${abis}${device?.androidRelease ? ` · Android ${device.androidRelease}` : ''}`}
            </Text>
          </View>
        </View>
        <Pressable onPress={onReconnect} accessibilityRole="button" accessibilityLabel="重新连接" className="min-h-[48px] px-2 items-center justify-center">
          <Text className="text-[11px] font-label text-on-surface">重新连接</Text>
        </Pressable>
      </View>
    </View>
  );
}

function SourceTabs({
  source,
  palette,
  disabled,
  onSelect,
}: {
  source: 'apps' | 'local' | 'share';
  palette: Record<string, string>;
  disabled: boolean;
  onSelect: (source: 'apps' | 'local' | 'share') => void;
}): React.JSX.Element {
  const tabs: Array<{ key: 'apps' | 'local' | 'share'; label: string }> = [
    { key: 'apps', label: '手机已装 App' },
    { key: 'local', label: '选择本地 APK' },
  ];
  if (source === 'share') tabs.push({ key: 'share', label: '外部分享' });
  return (
    <View className="flex-row gap-1.5">
      {tabs.map((tab) => {
        const active = source === tab.key;
        return (
          <Pressable
            key={tab.key}
            onPress={() => onSelect(tab.key)}
            disabled={disabled}
            accessibilityRole="button"
            accessibilityState={{ selected: active, disabled }}
            accessibilityLabel={tab.label}
            className="flex-1 min-h-[48px] items-center justify-center border active:translate-y-[1px]"
            style={{
              backgroundColor: active ? palette.primary : palette['surface-container-low'],
              borderColor: active ? palette.primary : palette['outline-variant'],
              opacity: disabled ? 0.6 : 1,
            }}>
            <Text className="text-[12px] font-label" style={{ color: active ? palette['on-primary'] : palette['on-surface'] }}>
              {tab.label}
            </Text>
          </Pressable>
        );
      })}
    </View>
  );
}

function AppsControl({
  state,
  palette,
  disabled,
  matchedCount,
  onQuery,
  onLoad,
  onPickLocal,
  onInputFocus,
  onInputBlur,
}: {
  state: AdbPushState;
  palette: Record<string, string>;
  disabled: boolean;
  matchedCount: number;
  onQuery: (text: string) => void;
  onLoad: () => void;
  onPickLocal: () => void;
  onInputFocus: (input: HostInstance | null) => void;
  onInputBlur: (input: HostInstance | null) => void;
}): React.JSX.Element | null {
  const queryInputRef = useRef<TextInputInstance>(null);
  if (state.apps.status === 'loading') {
    return (
      <View className="flex-row items-center gap-2 px-2 py-4">
        <ActivityIndicator size="small" color={palette.primary} />
        <Text className="text-[12px] font-body text-on-surface-variant">正在读取已安装应用…</Text>
      </View>
    );
  }
  if (state.apps.status === 'permission_denied' || state.apps.status === 'error') {
    return (
      <View className="border border-outline-variant px-3 py-3 gap-2" style={{ backgroundColor: palette['surface-container-low'] }}>
        <Text className="text-[12px] font-body text-on-surface">
          {state.apps.message ?? '未能读取已安装应用列表（可能被系统限制了「获取应用列表」权限）。'}
        </Text>
        <Text className="text-[11px] font-label text-on-surface-variant">
          常见于 HyperOS 等定制系统。请改用「选择本地 APK」直接安装。
        </Text>
        <View className="flex-row gap-2 mt-1">
          <Keycap onPress={onLoad} disabled={disabled} accessibilityLabel="重试读取应用列表" className="flex-1 min-h-[48px] rounded items-center justify-center bg-surface-container-low">
            <Text className="text-[12px] font-label text-on-surface">重试</Text>
          </Keycap>
          <Keycap onPress={onPickLocal} disabled={disabled} accessibilityLabel="选择本地 APK" className="flex-1 min-h-[48px] rounded items-center justify-center" style={{ backgroundColor: palette.primary }}>
            <Text className="text-[12px] font-label text-on-primary">选择本地 APK</Text>
          </Keycap>
        </View>
      </View>
    );
  }
  if (state.apps.status === 'idle') {
    return (
      <Keycap onPress={onLoad} disabled={disabled} accessibilityLabel="加载已安装应用" className="w-full min-h-[48px] rounded items-center justify-center bg-surface-container-low">
        <Text className="text-[12px] font-label text-on-surface">加载已安装应用</Text>
      </Keycap>
    );
  }
  // ready：搜索框（列表行由 FlatList 渲染）
  return (
    <View className="gap-2">
      <TextInput
        ref={queryInputRef}
        onFocus={() => onInputFocus(queryInputRef.current)}
        onBlur={() => onInputBlur(queryInputRef.current)}
        value={state.apps.query}
        onChangeText={onQuery}
        autoCapitalize="none"
        autoCorrect={false}
        placeholder="搜索应用名或包名"
        placeholderTextColor={palette['on-surface-variant']}
        className="w-full min-h-[48px] bg-inset border border-ink rounded px-3 text-[13px] font-label text-on-surface"
        style={{ paddingVertical: 0, includeFontPadding: false, textAlignVertical: 'center' }}
      />
      {matchedCount === 0 ? (
        <Text className="text-[12px] font-label text-on-surface-variant px-1 py-2">没有匹配的应用</Text>
      ) : null}
    </View>
  );
}

function AppRow({
  app,
  palette,
  active,
  selected,
  disabled,
  onSelect,
}: {
  app: InstalledAppItem;
  palette: Record<string, string>;
  active: boolean;
  selected: boolean;
  disabled: boolean;
  onSelect: () => void;
}): React.JSX.Element {
  return (
    <View className="px-4">
      <Pressable
        onPress={onSelect}
        disabled={disabled}
        accessibilityRole="button"
        accessibilityState={{ selected, disabled }}
        accessibilityLabel={`选择 ${app.label}`}
        className="flex-row items-center gap-2.5 border px-3 py-2.5 active:translate-y-[1px]"
        style={{
          backgroundColor: selected ? palette['surface-container-highest'] : palette['surface-container-low'],
          borderColor: selected ? palette.primary : palette['outline-variant'],
          opacity: disabled ? 0.6 : 1,
        }}>
        <AppIcon packageName={app.packageName} palette={palette} active={active} />
        <View className="flex-1">
          <View className="flex-row items-center gap-1.5">
            <Text className="text-[14px] font-body text-on-surface flex-shrink" numberOfLines={1} ellipsizeMode="tail">
              {app.label}
            </Text>
            {app.isSplit ? (
              <Text className="text-[11px] font-label px-1 py-0.5" style={{ color: palette['on-primary-container'], backgroundColor: palette['primary-container'] }}>
                分包
              </Text>
            ) : null}
          </View>
          <Text className="text-[11px] font-label text-on-surface-variant mt-0.5" style={{ flexShrink: 1 }}>
            {`${app.packageName} · ${app.versionName ?? '—'} · ${formatBytes(app.totalBytes)}`}
          </Text>
        </View>
        {selected ? (
          <Text className="text-[16px] font-icon" style={{ color: palette.primary }}>{Icon.check_circle}</Text>
        ) : null}
      </Pressable>
    </View>
  );
}

function AppIcon({
  packageName,
  palette,
  active,
}: {
  packageName: string;
  palette: Record<string, string>;
  active: boolean;
}): React.JSX.Element {
  const [uri, setUri] = useState<string | null>(null);
  useEffect(() => {
    // 仅当该行处于可见区域时才请求图标，避免一次拉起全部行。
    if (!active || uri || !isAdbPushAvailable) return;
    let alive = true;
    adbPush
      .getAppIcon(packageName)
      .then((b64) => {
        if (alive && b64) setUri(`data:image/png;base64,${b64}`);
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [active, packageName, uri]);
  if (uri) {
    return <Image source={{ uri }} style={{ width: 40, height: 40, borderRadius: 8 }} />;
  }
  return (
    <View className="w-10 h-10 rounded items-center justify-center" style={{ backgroundColor: palette['surface-container-highest'] }}>
      <Text className="text-[18px] font-icon" style={{ color: palette['on-surface-variant'] }}>{Icon.directions_car}</Text>
    </View>
  );
}

function LocalSection({
  palette,
  disabled,
  onPickLocal,
  apk,
}: {
  palette: Record<string, string>;
  disabled: boolean;
  onPickLocal: () => void;
  apk: AdbApkInfo | null;
}): React.JSX.Element {
  return (
    <Keycap
      onPress={onPickLocal}
      disabled={disabled}
      accessibilityLabel="选择本地 APK 文件"
      className="w-full min-h-[48px] rounded items-center justify-center"
      style={{ backgroundColor: disabled ? palette['surface-container-low'] : palette.primary }}>
      <Text className="text-[14px] font-label" style={{ color: disabled ? palette['on-surface-variant'] : palette['on-primary'] }}>
        {apk ? '重新选择 APK' : '选择本地 APK 文件'}
      </Text>
    </Keycap>
  );
}

function ShareSection({
  palette,
  share,
  apk,
}: {
  palette: Record<string, string>;
  share: AdbShareState;
  apk: AdbApkInfo | null;
}): React.JSX.Element | null {
  if (share.status === 'copying') {
    return (
      <View className="flex-row items-center gap-2 border border-outline-variant px-3 py-3">
        <ActivityIndicator size="small" color={palette.primary} />
        <Text className="text-[12px] font-body text-on-surface-variant">正在读取分享的安装包…</Text>
      </View>
    );
  }
  if (share.status === 'error') {
    // 错误提示由顶部唯一的 ShareBanner 展示，避免同屏重复错误卡。
    return null;
  }
  if (apk) {
    return (
      <View className="border border-outline-variant" style={{ backgroundColor: palette['surface-container-low'] }}>
        <View className="px-3 py-2.5">
          <Text className="text-[12px] font-body text-on-surface">已从外部导入分享的安装包</Text>
          <Text className="text-[11px] font-label text-on-surface-variant mt-1">
            {`${apk.packageName ?? '未知包名'}${apk.versionName ? ` · v${apk.versionName}` : ''}`}
          </Text>
        </View>
        <MetaRow label="体积" value={formatBytes(apk.sizeBytes)} palette={palette} bordered />
        <MetaRow label="架构" value={abiText(apk)} palette={palette} bordered />
      </View>
    );
  }
  return (
    <Text className="text-[12px] font-label text-on-surface-variant px-1">
      从文件管理器或其它应用「分享」APK 到本应用即可直接推装。
    </Text>
  );
}

/** 未连接时也展示的分享导入状态（进度 / 坏包 / 元数据含 ABI）。 */
function ShareBanner({
  palette,
  share,
  apk,
  onDismiss,
}: {
  palette: Record<string, string>;
  share: AdbShareState;
  apk: AdbApkInfo | null;
  onDismiss?: () => void;
}): React.JSX.Element | null {
  if (share.status === 'copying') {
    return (
      <View className="flex-row items-center gap-2 border border-outline-variant px-3 py-2.5" style={{ backgroundColor: palette['surface-container-low'] }}>
        <ActivityIndicator size="small" color={palette.primary} />
        <Text className="text-[12px] font-body text-on-surface flex-1">正在导入分享的安装包…</Text>
      </View>
    );
  }
  if (share.status === 'error') {
    return (
      <View className="border border-error bg-error-container px-3 py-2.5 gap-1.5">
        <View className="flex-row items-start gap-2">
          <Text className="text-[12px] font-body text-on-error-container flex-1">
            {translateAdbError(share.errorCode ?? 'SHARE_NOT_APK', share.errorDetail)}
          </Text>
          {onDismiss ? (
            <Pressable
              onPress={onDismiss}
              accessibilityRole="button"
              accessibilityLabel="关闭分享错误提示"
              className="min-h-[48px] min-w-[48px] items-center justify-center"
              style={{ minWidth: 48, minHeight: 48 }}>
              <Text className="text-[16px] font-icon text-on-error-container">{Icon.close}</Text>
            </Pressable>
          ) : null}
        </View>
        <Text className="text-[11px] font-label text-on-error-container opacity-80">
          请从文件管理器重新分享 APK，或改用「选择本地 APK」重新选择文件。
        </Text>
        <ErrorDetailToggle detail={share.errorDetail} palette={palette} tone="error" />
      </View>
    );
  }
  if (share.status === 'ready' && apk) {
    return (
      <View className="border border-outline-variant px-3 py-2.5 gap-1" style={{ backgroundColor: palette['surface-container-low'] }}>
        <Text className="text-[12px] font-body text-on-surface">
          {`已导入分享安装包：${apk.label || apk.packageName || 'APK'}`}
        </Text>
        <Text className="text-[11px] font-label text-on-surface-variant">
          {`${apk.packageName ?? '未知包名'}${apk.versionName ? ` · v${apk.versionName}` : ''} · ${formatBytes(apk.sizeBytes)}`}
        </Text>
        <Text className="text-[11px] font-label text-on-surface-variant">
          {`架构 ${abiText(apk)}`}
        </Text>
      </View>
    );
  }
  return null;
}

function SelectedApkCard({ apk, palette }: { apk: AdbApkInfo; palette: Record<string, string> }): React.JSX.Element {
  return (
    <View className="border border-outline-variant" style={{ backgroundColor: palette['surface-container-low'] }}>
      <View className="px-3 py-2.5" style={{ borderBottomWidth: 1, borderColor: palette['outline-variant'] }}>
        <Text className="text-[14px] font-body font-bold text-on-surface">
          {apk.label || apk.packageName || '安装包'}
        </Text>
        <Text className="text-[11px] font-label text-on-surface-variant mt-0.5">
          {`${apk.packageName ?? '未知包名'}${apk.versionName ? ` · v${apk.versionName}` : ''}`}
        </Text>
      </View>
      <MetaRow label="体积" value={formatBytes(apk.sizeBytes)} palette={palette} />
      <MetaRow label="架构" value={abiText(apk)} palette={palette} bordered />
      <MetaRow label="分片数量" value={`${apk.parts.length} 个`} palette={palette} bordered />
    </View>
  );
}

function ProgressCard({
  progress,
  palette,
  cancelling,
  onCancel,
}: {
  progress: AdbPushProgress;
  palette: Record<string, string>;
  cancelling: boolean;
  onCancel: () => void;
}): React.JSX.Element {
  const cleaning = progress.stage === 'cleaning';
  const label = cleaning ? STAGE_TEXT.cleaning : cancelling ? '正在取消' : STAGE_TEXT[progress.stage] ?? '正在处理';
  const indeterminate = cancelling || progress.stage !== 'pushing' || progress.total <= 0;
  const width = indeterminate ? '35%' : `${Math.max(0, Math.min(100, progress.percent))}%`;
  return (
    <View className="border border-outline-variant px-3 py-3 gap-2" style={{ backgroundColor: palette['surface-container-low'] }}>
      <View className="flex-row items-center justify-between">
        <Text className="text-[13px] font-body text-on-surface">{label}…</Text>
        <Text className="text-[11px] font-label text-on-surface tabular-nums">
          {progress.stage === 'pushing' && progress.total > 0 && !cancelling
            ? `${progress.percent}% · ${formatBytes(progress.done)} / ${formatBytes(progress.total)}`
            : ''}
        </Text>
      </View>
      <View className="w-full h-2 rounded overflow-hidden" style={{ backgroundColor: palette['surface-container-highest'] }}>
        <View className="h-full rounded" style={{ width, backgroundColor: cancelling ? palette['on-surface-variant'] : palette.primary }} />
      </View>
      {progress.message && !cleaning ? (
        <Text className="text-[11px] font-label text-on-surface-variant">{progress.message}</Text>
      ) : null}
      <Keycap onPress={onCancel} disabled={cleaning || cancelling} accessibilityLabel="取消推装" className="w-full min-h-[48px] rounded items-center justify-center bg-surface-container-low">
        <View className="flex-row items-center gap-1.5">
          <Text className="text-[13px] font-icon" style={{ color: palette.error }}>{Icon.cancel}</Text>
          <Text className="text-[12px] font-label text-on-surface">{cleaning ? '清理中…' : cancelling ? '正在取消…' : '取消推装'}</Text>
        </View>
      </Keycap>
    </View>
  );
}

function ResultCard({
  result,
  palette,
  onRetry,
  onClose,
}: {
  result: AdbPushResult;
  palette: Record<string, string>;
  onRetry: () => void;
  onClose: () => void;
}): React.JSX.Element {
  let title = '';
  let body = '';
  let accent = palette.primary;
  let icon: string = Icon.check_circle;
  let detail: string | null = null;
  if (result.kind === 'success') {
    title = INSTALL_NOTICES.success.title;
    body = INSTALL_NOTICES.success.detail;
    accent = palette.success ?? palette.primary;
  } else if (result.kind === 'fallback') {
    title = INSTALL_NOTICES.fallback.title;
    body = INSTALL_NOTICES.fallback.detail;
    accent = palette.warning ?? palette.primary;
    icon = Icon.info;
  } else if (result.kind === 'cancelled') {
    title = '已取消';
    body = '本次推送已取消，可以重新开始。';
    accent = palette['on-surface-variant'];
    icon = Icon.cancel;
  } else {
    title = '推送失败';
    body = translateAdbError(result.errorCode, result.errorDetail);
    detail = result.errorDetail;
    accent = palette.error;
    icon = Icon.gpp_maybe;
  }
  const showRetry = result.kind === 'error' || result.kind === 'cancelled';
  return (
    <View className="border px-3 py-3 gap-2" style={{ backgroundColor: palette['surface-container-low'], borderColor: accent }}>
      <ScrollView
        style={{ maxHeight: 180 }}
        nestedScrollEnabled
        showsVerticalScrollIndicator={false}
        contentContainerStyle={{ gap: 8 }}>
        <View className="flex-row items-center gap-2">
          <Text className="text-[18px] font-icon" style={{ color: accent }}>{icon}</Text>
          <Text className="text-[14px] font-body font-bold text-on-surface flex-1">{title}</Text>
        </View>
        <Text className="text-[12px] font-body text-on-surface-variant">{body}</Text>
        <ErrorDetailToggle detail={detail} palette={palette} boundedDetail={false} />
      </ScrollView>
      <View className="flex-row gap-2 mt-1">
        {showRetry ? (
          <Keycap onPress={onRetry} accessibilityLabel="重试" className="flex-1 min-h-[48px] rounded items-center justify-center" style={{ backgroundColor: palette.primary }}>
            <Text className="text-[12px] font-label text-on-primary">重试</Text>
          </Keycap>
        ) : null}
        <Keycap onPress={onClose} accessibilityLabel="完成" className="flex-1 min-h-[48px] rounded items-center justify-center bg-surface-container-low">
          <Text className="text-[12px] font-label text-on-surface">完成</Text>
        </Keycap>
      </View>
    </View>
  );
}

function MetaRow({
  label,
  value,
  palette,
  bordered,
}: {
  label: string;
  value: string;
  palette: Record<string, string>;
  bordered?: boolean;
}): React.JSX.Element {
  return (
    <View
      className="flex-row items-start gap-3 px-3 py-2"
      style={bordered ? { borderTopWidth: 1, borderColor: palette['outline-variant'] } : undefined}>
      <Text className="text-[11px] font-label text-on-surface-variant" style={{ width: 52 }}>{label}</Text>
      <Text
        className="text-[11px] font-label text-on-surface tabular-nums"
        style={{ flex: 1, flexShrink: 1, textAlign: 'right' }}>
        {value}
      </Text>
    </View>
  );
}

function ErrorDetailToggle({
  detail,
  palette,
  tone = 'surface',
  boundedDetail = true,
}: {
  detail: string | null | undefined;
  palette: Record<string, string>;
  tone?: 'surface' | 'error';
  boundedDetail?: boolean;
}): React.JSX.Element | null {
  const [expanded, setExpanded] = useState(false);
  useEffect(() => {
    setExpanded(false);
  }, [detail]);
  if (!detail) return null;
  const color = tone === 'error' ? palette['on-error-container'] : palette['on-surface-variant'];
  const linkColor = tone === 'error' ? palette['on-error-container'] : palette.primary;
  return (
    <View>
      <Pressable
        onPress={() => setExpanded((v) => !v)}
        accessibilityRole="button"
        accessibilityLabel={expanded ? '收起技术详情' : '查看技术详情'}
        className="min-h-[48px] self-start justify-center">
        <Text className="text-[11px] font-label" style={{ color: linkColor }}>
          {expanded ? '收起技术详情' : '查看技术详情'}
        </Text>
      </Pressable>
      {expanded ? (
        boundedDetail ? (
          <ScrollView
            style={{ maxHeight: 140 }}
            nestedScrollEnabled
            showsVerticalScrollIndicator={false}>
            <Text selectable className="text-[10px] font-label" style={{ color }}>
              {detail}
            </Text>
          </ScrollView>
        ) : (
          <Text selectable className="text-[10px] font-label" style={{ color }}>
            {detail}
          </Text>
        )
      ) : null}
    </View>
  );
}

// ───────────────────────────── 工具 ─────────────────────────────

function abiText(apk: AdbApkInfo): string {
  const scan = apk.abiScan;
  if (!scan) return '未知';
  if (scan.isPureJava) return '通用（纯 Java）';
  if (scan.abis.length === 0) return '未知';
  return scan.abis.join('/');
}

function messageOf(e: unknown): string | null {
  if (e instanceof Error) return e.message;
  if (typeof e === 'object' && e !== null && 'message' in e) {
    const m = (e as { message?: unknown }).message;
    if (typeof m === 'string') return m;
  }
  return null;
}

function errorCodeOf(e: unknown, fallback = 'UNKNOWN'): string {
  if (typeof e === 'object' && e !== null && 'code' in e) {
    const c = (e as { code?: unknown }).code;
    if (typeof c === 'string') return c;
  }
  return fallback;
}
