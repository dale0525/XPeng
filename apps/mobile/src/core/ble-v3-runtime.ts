/**
 * 三代蓝牙数字钥匙（V3）RN 运行时接线（Issue #22 · WP-B）。
 *
 * 把纯逻辑模块（`ble-v3-material-service.ts` / `ble-v3-control.ts` / `ble-v3-transport.ts`）
 * 与真实原生桥、会话网络、原生计时器、体检快照存储接起来。所有对外入口都受三代实验
 * 开关/车型门禁隔离（调用方只在开关 ON 时调用；本文件再按 `experimentalV3Visible` /
 * `v3ControlSupported` 兜底一次）。
 *
 * 导出给 WP-C 的接线点：
 * - `runV3ReadOnlyCollection({ vin, typeCode })`：开关打开/当前车为三代时的后台无感
 *   只读采集（云端凭证探测 + 实车 GATT 拓扑记录后立即断开）；
 * - `tryV3BestEffortControl({ vin, typeCode, commandId })`：`command-runner` 单次手动控车
 *   的 V3 best-effort 尝试（失败/超时即时断开回退云端）；
 * - `resetV3Materials(reason)`：4 处擦除（登出 / clearHealthSnapshots / 切车无车 /
 *   三代实验开关 OFF）统一入口。
 */
import { NativeEventEmitter, NativeModules } from 'react-native';
import { randomBytes } from '@xpeng/protocol/src/bytes.ts';
import {
  experimentalV3Visible,
  v3ControlSupported,
} from '@xpeng/protocol/src/vehicle-capability.ts';
import type { V3Random } from '@xpeng/protocol/src/ble-v3-types.ts';
import type { V3CloudKeySurvey, V3LinkSurvey } from '@xpeng/protocol/src/health-ranging-types.ts';
import type { GattTopology, V3ConnectOptions } from './ble-v3-transport-types.ts';
import type { V3BleBridge, V3ConnectResult } from './ble-v3-transport.ts';
import { createV3NativeTransport } from './ble-v3-transport.ts';
import { probeV3CloudKey } from './ble-v3-material-service.ts';
import {
  attemptV3Control,
  probeV3Topology,
  v3RkeActionForCommand,
} from './ble-v3-control.ts';
import {
  hasV3AuthData,
  peekV3Mac,
  resetV3Materials,
  v3ResetGeneration,
} from './ble-v3-memory.ts';
import { nativeTimeoutScheduler } from './native.ts';
import { redactor } from './diag.ts';
import { sessionStore } from './session.ts';
import { captureNativeBleTrace, recordV3LinkSurvey } from './health-snapshot-store.ts';

export { resetV3Materials };

interface XpengBleV3Native {
  connectV3(
    mac: string,
    serviceUuid: string | null,
    writeUuid: string | null,
    readUuid: string | null,
    writeHandle: number | null,
    readHandle: number | null,
    timeoutMs: number,
  ): Promise<{ matched?: boolean; topology?: unknown }>;
  dumpV3Topology(mac: string): Promise<unknown>;
  write(mac: string, hex: string): Promise<void>;
  disconnect(mac: string): Promise<void>;
}

const bleNative = NativeModules.XpengBle as XpengBleV3Native | undefined;

let sharedBridge: V3BleBridge | null = null;

/** P1-4③：按 MAC/VIN 记录正在进行的 best-effort V3 控车，防止并发的 V3 建连双重下发。 */
const v3ControlInFlight = new Set<string>();

function getNativeBridge(): V3BleBridge {
  if (sharedBridge) return sharedBridge;
  if (!bleNative) throw new Error('XpengBle 原生模块未注册：V3 传输不可用');
  const emitter = new NativeEventEmitter(NativeModules.XpengBle);
  const listeners = new Set<(mac: string, hex: string) => void>();
  emitter.addListener('xpeng-ble-data', (value) => {
    const event = value as unknown as { mac?: unknown; hex?: unknown };
    if (typeof event?.mac !== 'string' || typeof event?.hex !== 'string') return;
    for (const listener of [...listeners]) listener(event.mac, event.hex);
  });
  sharedBridge = {
    async connectV3(opts: V3ConnectOptions): Promise<V3ConnectResult> {
      const raw = await bleNative!.connectV3(
        opts.mac,
        opts.serviceUuid ?? null,
        opts.writeUuid ?? null,
        opts.notifyUuid ?? null,
        opts.writeHandle ?? null,
        opts.notifyHandle ?? null,
        typeof opts.timeoutMs === 'number' && Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0
          ? opts.timeoutMs
          : 3000,
      );
      const topology = (raw?.topology ?? { services: [] }) as GattTopology;
      return { matched: raw?.matched === true, topology };
    },
    write(mac: string, hex: string): Promise<void> {
      return bleNative!.write(mac, hex);
    },
    disconnect(mac: string): Promise<void> {
      return bleNative!.disconnect(mac);
    },
    async dumpV3Topology(mac: string): Promise<GattTopology> {
      const raw = await bleNative!.dumpV3Topology(mac);
      return (raw ?? { services: [] }) as GattTopology;
    },
    onData(cb: (mac: string, hex: string) => void): () => void {
      listeners.add(cb);
      return () => {
        listeners.delete(cb);
      };
    },
  };
  return sharedBridge;
}

let logoutHookInstalled = false;

/**
 * 登出擦除挂载：本运行时仅在三代实验模式路径被加载；一旦加载就订阅会话状态，
 * 变为 anonymous / relogin 时立即 `resetV3Materials('logout')`（4 处擦除之一）。
 */
function installSessionLogoutReset(): void {
  if (logoutHookInstalled) return;
  logoutHookInstalled = true;
  try {
    sessionStore.subscribe((state) => {
      if (state.kind === 'anonymous' || state.kind === 'relogin') {
        resetV3Materials('logout');
      }
    });
  } catch {
    // 订阅失败静默：不影响 V3 其它路径。
  }
}

installSessionLogoutReset();

function createRandom(): V3Random {
  return {
    nextUint32(): number {
      const bytes = randomBytes(4);
      return ((bytes[0] | (bytes[1] << 8) | (bytes[2] << 16) | (bytes[3] << 24)) >>> 0);
    },
  };
}

export interface V3RuntimeOptions {
  vin: string;
  typeCode: string;
  /** 业务请求注入（缺省走 sessionStore.call）。 */
  call?: (path: string, body?: unknown) => Promise<unknown>;
  /** keyId 打码哈希注入（缺省走 diag redactor）。 */
  hash?: (value: string) => string;
}

export interface V3ReadOnlyCollectionResult {
  cloudSurvey: V3CloudKeySurvey | null;
  linkSurvey: V3LinkSurvey | null;
}

/**
 * B1 只读采集（可靠交付）：云端只读凭证探测 + 实车 GATT 拓扑记录后立即断开。
 *
 * 仅当车型可见三代实验开关（`bleKeyVersion===3`）时才执行；对 DS/GB 同样只做只读
 * 凭证/拓扑取证，绝不发 RKE。所有结果自动脱敏进体检快照（`recordV3CloudKeySurvey`
 * 由 `probeV3CloudKey` 内部调用；`recordV3LinkSurvey` 在此调用）。
 */
export async function runV3ReadOnlyCollection(
  opts: V3RuntimeOptions,
): Promise<V3ReadOnlyCollectionResult> {
  if (!experimentalV3Visible(opts.typeCode)) return { cloudSurvey: null, linkSurvey: null };
  const gen = v3ResetGeneration();
  const call = opts.call ?? ((path: string, body?: unknown) => sessionStore.call(path, body));
  const hash = opts.hash ?? ((value: string) => redactor.hash(value));
  const probe = await probeV3CloudKey({ vin: opts.vin, call, hash });
  const cloudSurvey = probe?.survey ?? null;
  // 擦除代次已变（关开关/登出/切车/清日志）→ 中止后续建连，不复活已清材料。
  if (v3ResetGeneration() !== gen) return { cloudSurvey: null, linkSurvey: null };
  const mac = peekV3Mac(opts.vin);
  if (!mac) return { cloudSurvey, linkSurvey: null };
  // 建连前再复核代次：擦除已发生则绝不发起 GATT 建连。
  if (v3ResetGeneration() !== gen) return { cloudSurvey, linkSurvey: null };
  let linkSurvey: V3LinkSurvey | null = null;
  try {
    const result = await probeV3Topology(
      {
        createTransport: () => createV3NativeTransport(getNativeBridge()),
        now: () => Date.now(),
      },
      mac,
    );
    linkSurvey = result.survey;
    try {
      recordV3LinkSurvey(opts.vin, linkSurvey);
    } catch {
      // 快照写入失败静默。
    }
  } catch {
    linkSurvey = null;
  } finally {
    // P0-2：探测结束后把原生 BleDiagRing 里本次 `gatt` 拓扑行回流进三代快照。
    void captureNativeBleTrace(opts.vin).catch(() => {});
  }
  return { cloudSurvey, linkSurvey };
}

export interface V3BestEffortResult {
  ok: boolean;
  fallbackReason?: string;
  survey?: V3LinkSurvey;
}

/**
 * B2 best-effort 控车：仅供 `command-runner` 在三代实验开关 ON 时调用。
 *
 * - `v3ControlSupported(typeCode)===false`（DS/GB）→ 直接返回 `control_unsupported`，
 *   绝不建连/发 RKE（R2）；
 * - 无建连目标 MAC / 无一次性凭证 → 立即回退云端（并异步补一次只读采集）；
 * - 其余走 `attemptV3Control`（严格超时 + finally 立即断开），结果写 `[v3]` 快照。
 */
export async function tryV3BestEffortControl(
  opts: V3RuntimeOptions & { commandId: string },
): Promise<V3BestEffortResult> {
  if (!experimentalV3Visible(opts.typeCode) || !v3ControlSupported(opts.typeCode)) {
    return { ok: false, fallbackReason: 'control_unsupported' };
  }
  const action = v3RkeActionForCommand(opts.commandId);
  if (action === undefined) return { ok: false, fallbackReason: 'unsupported_command' };

  const mac = peekV3Mac(opts.vin);
  const lockKey = mac ?? `vin:${opts.vin}`;
  // P1-4③：同一目标已有 V3 建连在途时直接跳过，防蓝牙+云端双重下发。
  if (v3ControlInFlight.has(lockKey)) {
    return { ok: false, fallbackReason: 'in_flight' };
  }
  v3ControlInFlight.add(lockKey);

  const now = Date.now();
  const recordFallback = (reason: string): V3BestEffortResult => {
    const survey: V3LinkSurvey = { at: now, found: false, fallbackReason: reason, elapsedMs: 0 };
    try {
      recordV3LinkSurvey(opts.vin, survey);
    } catch {
      // 快照写入失败静默。
    }
    return { ok: false, fallbackReason: reason, survey };
  };

  try {
    if (!mac) {
      void runV3ReadOnlyCollection(opts).catch(() => {});
      return recordFallback('no_mac');
    }
    if (!hasV3AuthData(opts.vin)) {
      void runV3ReadOnlyCollection(opts).catch(() => {});
      return recordFallback('no_material');
    }

    try {
      const result = await attemptV3Control(
        {
          createTransport: () => createV3NativeTransport(getNativeBridge()),
          now: () => Date.now(),
          random: createRandom(),
          scheduler: nativeTimeoutScheduler,
          sessionTimeoutMs: 1500,
          overallTimeoutMs: 5000,
          recordSurvey: (vin, survey) => recordV3LinkSurvey(vin, survey),
        },
        { vin: opts.vin, typeCode: opts.typeCode, mac, action },
      );
      return {
        ok: result.ok,
        ...(result.fallbackReason !== undefined ? { fallbackReason: result.fallbackReason } : {}),
        survey: result.survey,
      };
    } catch {
      return recordFallback('v3_error');
    } finally {
      // P0-2：控车结束后把原生 BleDiagRing 里本次 `gatt` 拓扑行回流进三代快照。
      void captureNativeBleTrace(opts.vin).catch(() => {});
    }
  } finally {
    v3ControlInFlight.delete(lockKey);
  }
}
