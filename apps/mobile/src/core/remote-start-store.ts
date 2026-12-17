/**
 * 远程启动窗口的模块级 store：单一状态 + 订阅集合（仿 `theme-store.ts`）。
 *
 * 本文件**不静态 import react-native / native**，Node 单测可直接 import；默认单例的
 * 存储桥在真正读写时才按需取 `./native`（见 `nativeStorage`），取不到时退化为空存储。
 * React hook 与 1Hz 倒计时不在这里（保持零 RN 依赖），由 UI 层基于 `subscribe` 实现。
 */
import { remoteStartExpiresAtKey, StorageKey } from './storage-keys.ts';
import {
  reduceWindow,
  REMOTE_START_WINDOW_MS,
  restoreWindow,
  type RemoteStartEffect,
} from './remote-start.ts';

/** 调试注入的短窗口（25 秒）：用来观察警示态（≤ 30 秒）切换。 */
const DEBUG_SHORT_WINDOW_MS = 25_000;

export interface RemoteStartSnapshot {
  /** 当前窗口属于哪辆车（null = 尚未拿到车辆）。 */
  vin: string | null;
  /** 授权窗口到期时刻（ms 时间戳）；null = 无生效窗口。 */
  expiresAt: number | null;
  /** 窗口是否由调试接缝注入（持久化；生效期间忽略真实遥测）。 */
  mockOverride: boolean;
  /** 调试接缝的「模拟在线」门禁覆盖：null=未设置，true/false=覆盖可用性判定。 */
  mockOnline: boolean | null;
}

export interface RemoteStartStorage {
  get(key: string): Promise<string | null>;
  set(key: string, value: string): Promise<void>;
  remove(key: string): Promise<void>;
}

export interface RemoteStartStoreDeps {
  storage: RemoteStartStorage;
  now?: () => number;
}

export type DebugInjectKind = 'start-120' | 'start-25' | 'end' | 'clear';
export type DebugOnlineMode = 'online' | 'offline' | 'auto';

export interface RemoteStartStore {
  getSnapshot(): RemoteStartSnapshot;
  subscribe(listener: () => void): () => void;
  /** 冷启动/切车：读该车窗口与调试接缝，恢复或静默清理陈旧持久化。 */
  hydrate(vin: string | null, now?: number): Promise<RemoteStartEffect>;
  /** 车端遥测 `remote_start_status`（rss）：驱动窗口开启/结束。 */
  syncTelemetry(rss: number | undefined | null, vin: string | null, now?: number): RemoteStartEffect;
  /** 1Hz 计时：窗口自然到期时清除并返回 `ended-expired`。 */
  tick(now?: number): RemoteStartEffect;
  /** 调试接缝：注入/结束模拟窗口。返回 effect 供 UI 反馈。 */
  debugInject(kind: DebugInjectKind, now?: number): RemoteStartEffect;
  /** 调试接缝：覆盖在线门禁。写/清 `debug.remoteStartOnline`。 */
  setDebugOnline(mode: DebugOnlineMode): void;
  /** 关闭调试模式时调用：清窗口、模拟标记与在线覆盖，并删掉对应持久化。 */
  clearMock(): void;
}

/** 存储里的到期时刻：空串/垃圾一律按「没有窗口」，绝不产出 NaN 去算倒计时。 */
function parseExpiresAt(raw: string | null): number | null {
  if (raw === null) return null;
  const trimmed = raw.trim();
  if (trimmed === '') return null;
  const value = Number(trimmed);
  return Number.isFinite(value) ? value : null;
}

/** `debug.remoteStartOnline` 的取值：'1' 强制在线 / '0' 强制离线 / 其它 = 自动。 */
function parseOnline(raw: string | null): boolean | null {
  if (raw === '1') return true;
  if (raw === '0') return false;
  return null;
}

export function createRemoteStartStore(deps: RemoteStartStoreDeps): RemoteStartStore {
  const { storage } = deps;
  const clock = deps.now ?? Date.now;
  const listeners = new Set<() => void>();
  let snapshot: RemoteStartSnapshot = {
    vin: null,
    expiresAt: null,
    mockOverride: false,
    mockOnline: null,
  };

  const at = (now?: number): number => now ?? clock();

  const emit = () => {
    for (const listener of listeners) listener();
  };

  /** 只在真的变了时才替换快照引用并通知（useSyncExternalStore 依赖引用稳定）。 */
  const patch = (next: Partial<RemoteStartSnapshot>): void => {
    const merged: RemoteStartSnapshot = { ...snapshot, ...next };
    if (
      merged.vin === snapshot.vin &&
      merged.expiresAt === snapshot.expiresAt &&
      merged.mockOverride === snapshot.mockOverride &&
      merged.mockOnline === snapshot.mockOnline
    ) {
      return;
    }
    snapshot = merged;
    emit();
  };

  // 落盘一律 fire-and-forget 并吞错：存储失败只能让持久化降级，不能让 UI 状态回滚或崩。
  const persist = (key: string, value: string): void => {
    try {
      void Promise.resolve(storage.set(key, value)).catch(() => {});
    } catch {}
  };
  const forget = (key: string): void => {
    try {
      void Promise.resolve(storage.remove(key)).catch(() => {});
    } catch {}
  };

  const hydrate = async (vin: string | null, now?: number): Promise<RemoteStartEffect> => {
    const current = at(now);
    let rawExpires: string | null = null;
    let rawMock: string | null = null;
    let rawOnline: string | null = null;
    try {
      [rawExpires, rawMock, rawOnline] = await Promise.all([
        storage.get(remoteStartExpiresAtKey(vin)),
        storage.get(StorageKey.debugRemoteStartMock),
        storage.get(StorageKey.debugRemoteStartOnline),
      ]);
    } catch {
      // 读失败按「都没有」处理：冷启动最坏退化成无窗口，不能卡住 App。
    }

    const storedExpires = parseExpiresAt(rawExpires);
    const storedMock = rawMock === '1';
    const mockOnline = parseOnline(rawOnline);
    const restored = restoreWindow(storedExpires, current);
    const key = remoteStartExpiresAtKey(vin);

    // 窗口不生效（过期/损坏/不存在）就清掉持久化；模拟标记只在有生效窗口时才有意义，
    // 否则下次冷启动会拿着一个无窗口的 mock 标记去屏蔽真实遥测。
    if (restored.state.expiresAt === null) {
      if (rawExpires !== null) forget(key);
      if (storedMock) forget(StorageKey.debugRemoteStartMock);
    }

    patch({
      vin,
      expiresAt: restored.state.expiresAt,
      mockOverride: storedMock && restored.state.expiresAt !== null,
      mockOnline,
    });
    return restored.effect;
  };

  const syncTelemetry = (
    rss: number | undefined | null,
    vin: string | null,
    now?: number,
  ): RemoteStartEffect => {
    const current = at(now);
    // 切车：窗口属于上一辆车，不能带过来；以传入 vin 为准，该车自己的窗口由 App 调 hydrate 读回。
    const switched = vin !== snapshot.vin;
    const base: RemoteStartSnapshot = switched
      ? { ...snapshot, vin, expiresAt: null, mockOverride: false }
      : snapshot;
    // 调试接缝生效时忽略真实遥测：真车的 rss=0 会把模拟窗口冲掉。
    const ignore = base.mockOverride || base.mockOnline === true;
    const key = remoteStartExpiresAtKey(vin);
    const prev = base.expiresAt;
    const next = ignore
      ? { state: { expiresAt: prev }, effect: null as RemoteStartEffect }
      : reduceWindow({ expiresAt: prev }, { type: 'telemetry', rss }, current);

    if (next.effect === null) {
      // 切车本身也要更新 vin（窗口置空），单次 patch 只发一次通知。
      if (switched) patch({ vin, expiresAt: base.expiresAt, mockOverride: base.mockOverride });
      return null;
    }

    const expiresAt = next.state.expiresAt;
    if (expiresAt !== null) {
      persist(key, String(expiresAt));
    } else if (prev !== null) {
      forget(key);
    }
    patch({ vin, expiresAt, mockOverride: base.mockOverride });
    return next.effect;
  };

  const tick = (now?: number): RemoteStartEffect => {
    const current = at(now);
    const prev = snapshot.expiresAt;
    const next = reduceWindow({ expiresAt: prev }, { type: 'tick' }, current);
    if (next.effect === null) return null;

    if (next.state.expiresAt === null) {
      forget(remoteStartExpiresAtKey(snapshot.vin));
      // 模拟窗口到期：mock 标记一并清掉，否则会继续屏蔽真实遥测。
      if (snapshot.mockOverride) forget(StorageKey.debugRemoteStartMock);
      patch({ expiresAt: null, mockOverride: false });
    } else {
      patch({ expiresAt: next.state.expiresAt });
    }
    return next.effect;
  };

  const debugInject = (kind: DebugInjectKind, now?: number): RemoteStartEffect => {
    const current = at(now);
    const key = remoteStartExpiresAtKey(snapshot.vin);

    if (kind === 'start-120' || kind === 'start-25') {
      const expiresAt = current + (kind === 'start-120' ? REMOTE_START_WINDOW_MS : DEBUG_SHORT_WINDOW_MS);
      persist(key, String(expiresAt));
      persist(StorageKey.debugRemoteStartMock, '1');
      patch({ expiresAt, mockOverride: true });
      return 'started';
    }

    // end 与 clear 都清窗口与模拟标记；差别只在 effect（UI 反馈）与 mockOnline 的去留。
    forget(key);
    forget(StorageKey.debugRemoteStartMock);
    patch({ expiresAt: null, mockOverride: false });
    return kind === 'end' ? 'ended-telemetry' : null;
  };

  const setDebugOnline = (mode: DebugOnlineMode): void => {
    const next = mode === 'online' ? true : mode === 'offline' ? false : null;
    if (next === null) forget(StorageKey.debugRemoteStartOnline);
    else persist(StorageKey.debugRemoteStartOnline, next ? '1' : '0');
    patch({ mockOnline: next });
  };

  const clearMock = (): void => {
    forget(remoteStartExpiresAtKey(snapshot.vin));
    forget(StorageKey.debugRemoteStartMock);
    forget(StorageKey.debugRemoteStartOnline);
    patch({ expiresAt: null, mockOverride: false, mockOnline: null });
  };

  return {
    getSnapshot: () => snapshot,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    hydrate,
    syncTelemetry,
    tick,
    debugInject,
    setDebugOnline,
    clearMock,
  };
}

interface NativeStorageBridge {
  storageGet(key: string): Promise<string | null>;
  storageSet(key: string, value: string): Promise<void>;
  storageRemove(key: string): Promise<void>;
}

/**
 * 默认单例的存储：按需取原生门面，模块顶层不静态 import `./native`。
 *
 * `native.ts` 依赖 react-native，静态 import 会让本文件无法被 Node 单测直接加载；
 * 惰性 `require('./native')` 在 Metro 打包里照常解析依赖，在 Node 里抛错被吞掉，
 * 退化成空存储（读写全返回 null / 无操作）。读写错误一律吞掉。
 */
function nativeStorage(): RemoteStartStorage {
  const load = (): NativeStorageBridge | null => {
    try {
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const mod = require('./native') as { native?: NativeStorageBridge } | undefined;
      return mod && mod.native ? mod.native : null;
    } catch {
      return null;
    }
  };
  return {
    get: async (key) => {
      try {
        const value = await load()?.storageGet(key);
        return value ?? null;
      } catch {
        return null;
      }
    },
    set: async (key, value) => {
      try {
        await load()?.storageSet(key, value);
      } catch {}
    },
    remove: async (key) => {
      try {
        await load()?.storageRemove(key);
      } catch {}
    },
  };
}

/**
 * 默认单例：App 直接使用，不需要注入存储（原生门面按需取）。
 * 单测请用 `createRemoteStartStore` 注入内存存储，避免碰真机存储。
 */
export const remoteStartStore: RemoteStartStore = createRemoteStartStore({ storage: nativeStorage() });
