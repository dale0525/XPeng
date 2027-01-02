import { createContext, useCallback, useContext, useEffect, useRef, useState } from 'react';
import type * as React from 'react';
import { Pressable, ScrollView, Text, View } from 'react-native';
import { Keycap, SheetShell, SpinnerIcon } from '../components';
import { Icon } from '../icons';
import { bleLink } from '../../core/ble';
import { connectPile } from '../../core/pile';
import { normalizePileMac } from '@xpeng/protocol/src/schedule-contracts';
import { getBoundPileMac, setBoundPileMac } from '../../core/schedule-store';
import { usePalette } from '../../core/theme';

const PILE_NAME_PREFIX = 'XPAC';

function maskPileMac(mac: string | null | undefined): string {
  const clean = String(mac ?? '').replace(/[^0-9A-Fa-f]/g, '').toUpperCase();
  if (!clean) return '—';
  return `••••••••${clean.slice(-4)}`;
}

type PileState =
  | { kind: 'idle' }
  | { kind: 'searching' }
  | { kind: 'connecting'; name: string; mac: string }
  | { kind: 'connected'; name: string; mac: string }
  | { kind: 'starting'; name: string; mac: string }
  | { kind: 'started'; name: string; mac: string }
  | { kind: 'stopping'; name: string; mac: string }
  | { kind: 'error'; message: string };

function explain(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error);
  const code = (error as { code?: unknown } | null)?.code;
  if (code === 'E_BUSY') return `蓝牙通道正忙（同一地址已有一条链路），请稍后重试。原生返回：${raw}`;
  if (code === 'E_PERMISSION') return `缺少蓝牙权限。原生返回：${raw}`;
  if (code === 'E_BLUETOOTH_OFF') return `系统蓝牙未开启。原生返回：${raw}`;
  if (code === 'E_SCAN') return `蓝牙扫描失败。原生返回：${raw}`;
  if (raw.includes('unexpected start-charging reply shape')) {
    return '充电桩拒绝了启动充电（回执 payload=01：当前条件不满足，桩不细分原因；车已在充电时重复下发也会被拒）。';
  }
  return raw;
}

/**
 * 统一拉起充电桩面板的轻量上下文。
 *
 * 面板本身挂在 `AppContent`（登录态之外），登录页、车控页与后续冷启动失败空态页
 * 只需调用 `useOpenCharger()`，不依赖账号态或车辆数据。
 */
const OpenChargerContext = createContext<(() => void) | null>(null);

export function ChargerProvider({
  openCharger,
  children,
}: {
  openCharger: () => void;
  children: React.ReactNode;
}): React.JSX.Element {
  return <OpenChargerContext.Provider value={openCharger}>{children}</OpenChargerContext.Provider>;
}

export function useOpenCharger(): () => void {
  const open = useContext(OpenChargerContext);
  if (!open) throw new Error('useOpenCharger 必须在 ChargerProvider 内使用');
  return open;
}

export function ConnectChargerSheet(props: {
  visible: boolean;
  onClose: () => void;
  onChargingSettled?: () => void;
}): React.JSX.Element {
  const { visible, onClose } = props;
  const onSettled = useRef(props.onChargingSettled);
  onSettled.current = props.onChargingSettled;
  const [pile, setPile] = useState<PileState>({ kind: 'idle' });
  const [boundMac, setBoundMac] = useState<string | null>(null);
  const [binding, setBinding] = useState(false);
  const boundLoadSeq = useRef(0);
  const [bindNotice, setBindNotice] = useState<string | null>(null);
  const pileRef = useRef<PileState>(pile);
  pileRef.current = pile;
  const live = useRef<Awaited<ReturnType<typeof connectPile>> | null>(null);
  const opening = useRef(false);
  // 每次重连递增：旧链路的 onDrop 不得覆盖新链路的状态。
  const sessionToken = useRef(0);
  const palette = usePalette();

  const connect = useCallback(async () => {
    const token = sessionToken.current + 1;
    sessionToken.current = token;
    // 重连前先安全断开旧链路：同一地址已有链路时原生会以 E_BUSY 拒绝。
    const previous = live.current;
    live.current = null;
    if (previous) {
      try {
        await previous.transport.disconnect();
      } catch {
        // 旧链路可能已经掉了，忽略断开失败，继续重新扫描。
      }
    }
    setPile({ kind: 'searching' });
    try {
      const perms = await bleLink.requestPermissions();
      if (!perms.granted) {
        setPile({
          kind: 'error',
          message: `缺少蓝牙权限：${perms.missing.join('、') || '未知权限'}。请在系统设置里授予后重试。`,
        });
        return;
      }
      const devices = await bleLink.scan(6000);
      const found = devices.find((device) => device.name?.startsWith(PILE_NAME_PREFIX));
      if (!found) {
        const seen = devices.map((d) => d.name).filter((n): n is string => !!n);
        setPile({
          kind: 'error',
          message: seen.length === 0
            ? '扫描完成：一个蓝牙设备都没发现（检查定位/蓝牙权限与系统蓝牙开关）'
            : `未发现 XPAC 前缀的充电桩。本次扫到 ${seen.length} 台：${seen.slice(0, 4).join('、')}`,
        });
        return;
      }
      const name = found.name ?? '充电桩';
      setPile({ kind: 'connecting', name, mac: found.mac });
      const handshake = await connectPile(found.mac);
      if (token !== sessionToken.current) {
        void handshake.transport.disconnect().catch(() => {});
        return;
      }
      live.current = handshake;
      handshake.transport.onDrop((reason) => {
        if (token !== sessionToken.current) return;
        live.current = null;
        setPile({ kind: 'error', message: `充电桩连接已断开：${reason}` });
      });
      setPile({ kind: 'connected', name, mac: found.mac });
    } catch (error) {
      setPile({ kind: 'error', message: explain(error) });
    } finally {
      opening.current = false;
    }
  }, []);

  const startCharging = useCallback(async () => {
    const session = live.current;
    if (!session) return;
    const current = pileRef.current;
    if (current.kind !== 'connected' && current.kind !== 'started') return;
    setPile({ kind: 'starting', name: current.name, mac: current.mac });
    try {
      await session.startCharging();
      setPile({ kind: 'started', name: current.name, mac: current.mac });
      onSettled.current?.();
    } catch (error) {
      setPile({ kind: 'error', message: explain(error) });
    }
  }, []);

  const stopCharging = useCallback(async () => {
    const session = live.current;
    if (!session) return;
    const current = pileRef.current;
    if (current.kind !== 'started' && current.kind !== 'connected') return;
    setPile({ kind: 'stopping', name: current.name, mac: current.mac });
    try {
      await session.stopCharging();
      setPile({ kind: 'connected', name: current.name, mac: current.mac });
      onSettled.current?.();
    } catch (error) {
      setPile({ kind: 'error', message: explain(error) });
    }
  }, []);

  useEffect(() => {
    if (!visible) return;
    const seq = ++boundLoadSeq.current;
    setBindNotice(null);
    void getBoundPileMac()
      .then((mac) => {
        if (seq === boundLoadSeq.current) setBoundMac(mac);
      })
      .catch(() => {
        if (seq === boundLoadSeq.current) setBoundMac(null);
      });
    if (opening.current) {
      return () => {
        boundLoadSeq.current += 1;
      };
    }
    opening.current = true;
    void connect();
    return () => {
      boundLoadSeq.current += 1;
      opening.current = false;
      sessionToken.current += 1;
      const session = live.current;
      live.current = null;
      if (session) void session.transport.disconnect().catch(() => {});
    };
  }, [visible, connect]);

  const retry = useCallback(() => {
    if (opening.current) return;
    opening.current = true;
    void connect();
  }, [connect]);

  const saveAsCommonPile = useCallback(async () => {
    const current = pileRef.current;
    const target =
      current.kind === 'connecting' || current.kind === 'connected' || current.kind === 'starting' ||
      current.kind === 'started' || current.kind === 'stopping'
        ? current.mac
        : null;
    if (!target || binding) return;
    setBinding(true);
    try {
      const saved = await setBoundPileMac(target);
      setBoundMac(saved);
      setBindNotice(`已保存为常用私桩 ${maskPileMac(saved)}`);
    } catch (error) {
      setBindNotice(`保存失败：${error instanceof Error ? error.message : String(error)}`);
    } finally {
      setBinding(false);
    }
  }, [binding]);

  const unbindCommonPile = useCallback(async () => {
    if (binding) return;
    setBinding(true);
    try {
      await setBoundPileMac(null);
      setBoundMac(null);
      setBindNotice('已解除常用私桩绑定');
    } catch (error) {
      setBindNotice(`解除失败：${error instanceof Error ? error.message : String(error)}`);
    } finally {
      setBinding(false);
    }
  }, [binding]);

  const named = pile.kind === 'connecting' || pile.kind === 'connected'
    || pile.kind === 'starting' || pile.kind === 'started' || pile.kind === 'stopping'
    ? pile
    : null;
  const normalizedBoundMac = normalizePileMac(boundMac);
  const namedMac = named ? normalizePileMac(named.mac) : null;
  const name = named?.name ?? '—';
  const mac = named?.mac ?? '—';
  const connected = pile.kind === 'connected' || pile.kind === 'started';
  const busy = pile.kind === 'searching' || pile.kind === 'connecting'
    || pile.kind === 'starting' || pile.kind === 'stopping';
  const canStart = pile.kind === 'connected';
  const canStop = connected;
  const failure = pile.kind === 'error' ? pile.message : null;

  const headline =
    pile.kind === 'searching'
      ? '正在扫描 XPAC 充电桩…'
      : pile.kind === 'connecting'
        ? `正在连接 ${pile.name}`
        : pile.kind === 'connected'
          ? '已连接至附近 XPAC 充电桩'
          : pile.kind === 'starting'
            ? '正在下发启动充电'
            : pile.kind === 'started'
              ? 'XPAC 充电桩供电中'
              : pile.kind === 'stopping'
                ? '正在下发结束充电'
                : pile.kind === 'error'
                  ? '充电桩连接异常'
                  : '未连接充电桩';
  const scanBadge =
    pile.kind === 'searching'
      ? '蓝牙搜索中'
      : pile.kind === 'connecting'
        ? '配对请求中'
        : pile.kind === 'started'
          ? '输出稳定'
          : pile.kind === 'stopping'
            ? '结束中'
            : pile.kind === 'error'
              ? '失败'
              : pile.kind === 'connected'
                ? '自动扫描完成'
                : '待扫描';
  const connectionText =
    pile.kind === 'started'
      ? '蓝牙已连接 · 充电中'
      : pile.kind === 'connected'
        ? '蓝牙已配对 · 待启动'
        : pile.kind === 'connecting'
          ? '配对请求中…'
          : pile.kind === 'searching'
            ? '扫描中…'
            : pile.kind === 'error'
              ? '未连接'
              : '待连接';

  return (
    <SheetShell visible={visible} onClose={onClose} title="连接充电桩" height="62%" right={
      <Text className="text-[10px] font-label text-on-surface-variant bg-surface-dim px-1.5 py-0.5 border border-outline-variant rounded">
        蓝牙 · XPAC
      </Text>
    }>
      <ScrollView
        className="flex-1"
        contentContainerClassName="p-4 gap-4"
        showsVerticalScrollIndicator={false}>
        <View className="bg-surface-dim border border-outline-variant rounded">
          <View className="flex-row items-center justify-between px-3.5 py-2.5 border-b border-outline-variant">
            <View className="flex-row items-center gap-2 flex-shrink">
              <View
                className="w-2 h-2 rounded-full"
                style={{
                  backgroundColor:
                    pile.kind === 'error'
                      ? palette.error
                      : connected
                        ? palette['secondary-fixed']
                        : palette.outline,
                }}
              />
              <Text
                className="text-[12px] font-body font-medium text-on-surface flex-shrink"
                numberOfLines={1}>
                {headline}
              </Text>
            </View>
            <Text className="text-[10px] font-label text-on-surface-variant">{scanBadge}</Text>
          </View>
          <View className="flex-row items-center justify-between px-3.5 py-2.5 border-b border-outline-variant">
            <Text className="text-[12px] font-body text-on-surface-variant">充电桩名称</Text>
            <Text className="text-[11px] font-label text-on-surface" numberOfLines={1}>{name}</Text>
          </View>
          <View className="flex-row items-center justify-between px-3.5 py-2.5 border-b border-outline-variant">
            <Text className="text-[12px] font-body text-on-surface-variant">设备编号</Text>
            <Text className="text-[11px] font-label text-on-surface" numberOfLines={1}>{mac}</Text>
          </View>
          <View className="flex-row items-center justify-between px-3.5 py-2.5 border-b border-outline-variant">
            <Text className="text-[12px] font-body text-on-surface-variant">连接状态</Text>
            <Text className="text-[11px] font-label text-on-surface">{connectionText}</Text>
          </View>
          <View className="flex-row items-center justify-between px-3.5 py-2.5">
            <Text className="text-[12px] font-body text-on-surface-variant">常用私桩</Text>
            <Text className="text-[11px] font-label text-on-surface" numberOfLines={1}>
              {boundMac ? `已绑定 ${maskPileMac(boundMac)}` : '未绑定'}
            </Text>
          </View>
        </View>

        <View className="gap-2">
          {normalizedBoundMac && namedMac && normalizedBoundMac === namedMac ? (
            <Keycap
              onPress={() => void unbindCommonPile()}
              disabled={binding}
              accessibilityLabel="解除绑定常用私桩"
              className="w-full min-h-[48px] rounded bg-surface-container-low border border-outline items-center justify-center flex-row gap-2">
              <Text className="text-[14px] font-icon text-on-surface">{Icon.lock_open}</Text>
              <Text className="text-[12px] font-label text-on-surface">
                {binding ? '处理中…' : '解除绑定'}
              </Text>
            </Keycap>
          ) : (
            <Keycap
              onPress={() => void saveAsCommonPile()}
              disabled={!named || binding}
              accessibilityLabel="保存为常用私桩"
              className="w-full min-h-[48px] rounded bg-surface-container-low border border-outline items-center justify-center flex-row gap-2">
              <Text className="text-[14px] font-icon text-on-surface">{Icon.ev_station}</Text>
              <Text className="text-[12px] font-label text-on-surface">
                {binding ? '保存中…' : '保存为常用私桩'}
              </Text>
            </Keycap>
          )}
          {normalizedBoundMac && (!namedMac || normalizedBoundMac !== namedMac) ? (
            <Pressable
              onPress={() => void unbindCommonPile()}
              disabled={binding}
              accessibilityRole="button"
              accessibilityLabel="解除绑定当前常用私桩"
              className="min-h-[48px] items-center justify-center">
              <Text className="text-[11px] font-label text-on-surface-variant">
                {`当前已绑定 ${maskPileMac(normalizedBoundMac)} · 点击解除绑定`}
              </Text>
            </Pressable>
          ) : null}
          <Text className="text-[11px] font-label text-on-surface-variant">
            {bindNotice ?? '保存为常用私桩后，AI 助手与定时任务可在近车蓝牙范围启停该私桩'}
          </Text>
        </View>

        <View className="gap-2.5">
          <Keycap
            onPress={startCharging}
            disabled={!canStart}
            accessibilityLabel="启动充电"
            className="w-full h-12 rounded bg-primary items-center justify-center flex-row gap-2">
            {pile.kind === 'starting' ? (
              <SpinnerIcon size={18} className="text-on-primary" />
            ) : (
              <Text className="text-[18px] font-icon text-on-primary">{Icon.bolt}</Text>
            )}
            <Text className="text-[13px] font-label text-on-primary tracking-wider">
              {pile.kind === 'starting' ? '启动中…' : '启动充电'}
            </Text>
          </Keycap>
          <View className="flex-row gap-2.5">
            <Keycap
              onPress={stopCharging}
              disabled={!canStop || busy}
              accessibilityLabel="结束充电"
              className="flex-1 h-11 rounded bg-surface-container-low items-center justify-center flex-row gap-1.5">
              {pile.kind === 'stopping' ? (
                <SpinnerIcon size={14} className="text-on-surface" />
              ) : (
                <Text className="text-[16px] font-icon text-on-surface">{Icon.stop_circle}</Text>
              )}
              <Text className="text-[11px] font-label text-on-surface">结束充电</Text>
            </Keycap>
            <Keycap
              onPress={retry}
              disabled={busy}
              accessibilityLabel="重新连接"
              className="flex-1 h-11 rounded bg-surface-container-low items-center justify-center flex-row gap-1.5">
              <Text className="text-[16px] font-icon text-on-surface">{Icon.bluetooth_searching}</Text>
              <Text className="text-[11px] font-label text-on-surface">重新连接</Text>
            </Keycap>
          </View>
        </View>

        {failure ? (
          <View className="bg-error-container border border-outline-variant rounded px-3 py-2.5 flex-row items-start gap-2">
            <Text className="text-[16px] font-icon text-on-error-container">{Icon.gpp_bad}</Text>
            <Text className="flex-1 text-[12px] font-body text-on-error-container">{failure}</Text>
          </View>
        ) : (
          <View className="bg-surface-dim border border-outline-variant rounded px-3 py-2.5 flex-row items-start gap-2">
            <Text className="text-[16px] font-icon text-on-surface-variant">{Icon.info}</Text>
            <Text className="flex-1 text-[12px] font-body text-on-surface-variant">
              若附近未发现 XPAC 桩，请确认手机蓝牙已开启并靠近充电桩后点重新连接
            </Text>
          </View>
        )}
      </ScrollView>
    </SheetShell>
  );
}
