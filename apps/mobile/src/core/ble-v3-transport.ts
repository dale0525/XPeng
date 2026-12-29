/**
 * 三代蓝牙数字钥匙（V3）原生传输适配器（Issue #22 · WP-B）。
 *
 * 复用既有 UUID 无关 GATT 栈（`XpengBleModule.kt`）：native 侧新增 `connectV3` /
 * `dumpV3Topology`，本文件把它包成 WP0 契约 `V3NativeTransport`（hex 收发）并再包一层
 * `V3Peripheral`（`Uint8Array` ↔ hex，与协议层 `packV3Message` / `unpackV3Message` 对接）。
 *
 * 红线：
 * - 单帧必须放得进协商 MTU（`<= negotiatedMtu - 3`）：超限抛 `V3MtuTooSmallError`，
 *   绝不盲截断坏帧（R7），由上层记 `mtuTooSmall` 后立即断开回退云端；
 * - 本文件不假定 V3 的 Service/Write/Notify UUID：`connect` 的 profile 可缺省，
 *   匹配失败由 native 回传真实拓扑并立即断开。
 */
import { fromHex, toHex } from '@xpeng/protocol/src/bytes.ts';
import { unpackV3Message } from '@xpeng/protocol/src/ble-v3-codec.ts';
import { beginBleOperation, writeBleOperationFrame } from '@xpeng/protocol/src/ai-control-gate.ts';
import type { BleOperationGrant } from '@xpeng/protocol/src/ai-control-gate.ts';
import type { ControlAuthContext } from '@xpeng/protocol/src/ai-contracts';
import type { V3Peripheral } from '@xpeng/protocol/src/ble-v3-types.ts';
import type { V3LinkService } from '@xpeng/protocol/src/health-ranging-types.ts';
import type {
  GattTopology,
  V3ConnectOptions,
  V3NativeTransport,
} from './ble-v3-transport-types.ts';

/** 单帧超过 `negotiatedMtu - 3` 时抛出的固定错误（不含任何报文内容）。 */
export class V3MtuTooSmallError extends Error {
  readonly code = 'mtu_too_small' as const;
  constructor() {
    super('mtu_too_small');
    this.name = 'V3MtuTooSmallError';
  }
}

/** 原生 `connectV3` 的返回：`matched=false` 时 native 已把真实拓扑回传并立即断开。 */
export interface V3ConnectResult {
  matched: boolean;
  topology: GattTopology;
}

/** 原生桥（可注入替身以便 Node 单测；生产由 `ble-v3-runtime.ts` 提供）。 */
export interface V3BleBridge {
  connectV3(opts: V3ConnectOptions): Promise<V3ConnectResult>;
  write(mac: string, hex: string): Promise<void>;
  writeWithOrigin?(mac: string, hex: string, origin: string, allowance: string | null): Promise<void>;
  disconnect(mac: string): Promise<void>;
  dumpV3Topology(mac: string): Promise<GattTopology>;
  onData(cb: (mac: string, hex: string) => void): () => void;
}

/**
 * 传输适配器的内部扩展面：在 WP0 `V3NativeTransport` 契约之上补 `matched` / `topology`
 * 两个只读观测字段，供编排层判断「预设特征是否命中、真实拓扑是什么」。
 */
export interface V3TransportLike extends V3NativeTransport {
  readonly matched: boolean;
  readonly topology: GattTopology | null;
}

function normalizeTopology(raw: unknown): GattTopology {
  const source = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  const rawServices = Array.isArray(source.services) ? source.services : [];
  const services = rawServices.map((item) => {
    const svc = item && typeof item === 'object' ? (item as Record<string, unknown>) : {};
    const rawChars = Array.isArray(svc.characteristics) ? svc.characteristics : [];
    const characteristics = rawChars.map((c) => {
      const ch = c && typeof c === 'object' ? (c as Record<string, unknown>) : {};
      const props = Array.isArray(ch.properties)
        ? ch.properties.filter((p): p is string => typeof p === 'string')
        : [];
      return {
        uuid: typeof ch.uuid === 'string' ? ch.uuid : '',
        ...(typeof ch.handle === 'number' && Number.isFinite(ch.handle) ? { handle: ch.handle } : {}),
        properties: props,
      };
    });
    return {
      service: typeof svc.service === 'string' ? svc.service : '',
      characteristics,
    };
  });
  const mtu = source.negotiatedMtu;
  const cccd = source.cccd;
  return {
    services,
    ...(typeof mtu === 'number' && Number.isFinite(mtu) ? { negotiatedMtu: mtu } : {}),
    ...(typeof cccd === 'string' && cccd ? { cccd } : {}),
  };
}

/** 把 `GattTopology` 压成 `[v3]` 摘要里的服务/特征拓扑（UUID + 属性名，不含材料）。 */
export function toLinkSurveyServices(topology: GattTopology | null | undefined): V3LinkService[] {
  if (!topology || !Array.isArray(topology.services)) return [];
  return topology.services
    .filter((svc) => typeof svc?.service === 'string' && svc.service.length > 0)
    .map((svc) => ({
      uuid: svc.service,
      chars: (Array.isArray(svc.characteristics) ? svc.characteristics : [])
        .filter((c) => typeof c?.uuid === 'string' && c.uuid.length > 0)
        .map((c) => ({
          uuid: c.uuid,
          props: Array.isArray(c.properties) ? c.properties.filter((p) => typeof p === 'string') : [],
        })),
    }));
}

/** 单帧长度是否放得进协商 MTU（`<= negotiatedMtu - 3`）；MTU 未知返回 false。 */
export function frameFitsNegotiatedMtu(frameLength: number, negotiatedMtu: number | undefined): boolean {
  if (!Number.isFinite(frameLength) || frameLength <= 0) return false;
  if (typeof negotiatedMtu !== 'number' || !Number.isFinite(negotiatedMtu) || negotiatedMtu <= 0) return false;
  return frameLength <= negotiatedMtu - 3;
}

/**
 * 把原生桥包成 WP0 契约 `V3NativeTransport`。
 *
 * - `connect` 调 native `connectV3`（可缺省 profile 走自发现）；
 * - `write` 先校验 hex 与 MTU（`negotiatedMtu - 3`），超限直接抛 `V3MtuTooSmallError`；
 * - `onData` 只派发当前 MAC 的下行 hex（native 事件已带 mac）。
 */
export function createV3NativeTransport(bridge: V3BleBridge, auth?: ControlAuthContext): V3TransportLike {
  let currentMac = '';
  let currentMatched = false;
  let currentTopology: GattTopology | null = null;
  const listeners = new Set<(hex: string) => void>();
  let bridgeSub: (() => void) | null = null;

  /** 每次 connect 的独立尝试：携带自己的 grant、取消标记与唯一序号。 */
  interface V3Attempt {
    readonly seq: number;
    cancelled: boolean;
    readonly grant: BleOperationGrant;
    readonly mac: string;
  }
  let attemptSeq = 0;
  let currentAttempt: V3Attempt | undefined;

  const ensureSubscribed = (): void => {
    if (bridgeSub) return;
    bridgeSub = bridge.onData((mac, hex) => {
      if (!currentMac || mac.toUpperCase() !== currentMac) return;
      for (const listener of [...listeners]) listener(hex);
    });
  };

  const unsubscribe = (): void => {
    if (!bridgeSub) return;
    const sub = bridgeSub;
    bridgeSub = null;
    try {
      sub();
    } catch {
      // 解绑失败静默。
    }
  };

  const disconnect = async (): Promise<void> => {
    // 取消并撤销任何在途/当前尝试：迟到的 connectV3 返回时不得再发布状态。
    const attempt = currentAttempt;
    currentAttempt = undefined;
    if (attempt) {
      attempt.cancelled = true;
      attempt.grant.revoke();
    }
    const mac = currentMac;
    currentMac = '';
    currentMatched = false;
    currentTopology = null;
    unsubscribe();
    if (mac) {
      try {
        await bridge.disconnect(mac);
      } catch {
        // 断开失败静默：上层已按失败回退云端，不因断开异常阻断流程。
      }
    }
  };

  return {
    get matched(): boolean {
      return currentMatched;
    },
    get topology(): GattTopology | null {
      return currentTopology;
    },
    async connect(opts: V3ConnectOptions): Promise<void> {
      const mac = typeof opts.mac === 'string' ? opts.mac.trim().toUpperCase() : '';
      if (!mac) throw new Error('v3_invalid_mac');
      if (currentAttempt || (currentMac && currentMac !== mac)) await disconnect();
      // 操作级授权：agent 在此即被硬拒（ble-v3 属 forbidden 渠道），零建链/零写帧。
      const grant = beginBleOperation({ channel: 'ble-v3', auth, commandId: 'ble-v3.connect' });
      const attempt: V3Attempt = { seq: ++attemptSeq, cancelled: false, grant, mac };
      currentAttempt = attempt;
      let result: Awaited<ReturnType<typeof bridge.connectV3>>;
      try {
        result = await bridge.connectV3({ ...opts, mac });
      } catch (error) {
        // 建链失败：立即收回本尝试的 grant，仅当仍是当前时清空，不留悬空句柄。
        attempt.grant.revoke();
        if (currentAttempt === attempt) currentAttempt = undefined;
        throw error;
      }
      // 迟到返回：期间已 disconnect 或被新尝试取代 → 不发布匹配/连接态，撤销 grant。
      if (attempt.cancelled || currentAttempt !== attempt) {
        attempt.grant.revoke();
        if (currentAttempt === attempt) currentAttempt = undefined;
        // 仅在没有针对同一 MAC 的更新 currentAttempt、且当前已发布连接不是本 MAC 时，
        // 才清理这条迟到的原生连接；否则会误断刚成功的新连接（桥只按 MAC 断开，不区分尝试）。
        const newerSameMac = currentAttempt !== undefined && currentAttempt.mac === attempt.mac;
        if (!newerSameMac && currentMac !== attempt.mac) {
          try {
            await bridge.disconnect(attempt.mac);
          } catch {
            // 迟到清理失败不向上冒泡。
          }
        }
        return;
      }
      currentMac = mac;
      currentMatched = result.matched === true;
      currentTopology = normalizeTopology(result.topology);
      ensureSubscribed();
    },
    async write(hex: string): Promise<void> {
      if (!currentMac) throw new Error('v3_not_connected');
      if (hex.length === 0 || hex.length % 2 !== 0 || !/^[0-9a-fA-F]*$/.test(hex)) {
        throw new Error('v3_invalid_hex');
      }
      const bytes = fromHex(hex);
      const mtu = currentTopology?.negotiatedMtu;
      if (!frameFitsNegotiatedMtu(bytes.length, mtu)) throw new V3MtuTooSmallError();
      const attempt = currentAttempt;
      if (!attempt || attempt.cancelled) throw new Error('v3_not_connected');
      await writeBleOperationFrame(bridge, currentMac, hex, attempt.grant);
    },
    onData(cb: (hex: string) => void): () => void {
      listeners.add(cb);
      ensureSubscribed();
      return () => {
        listeners.delete(cb);
      };
    },
    async dumpServices(): Promise<GattTopology> {
      if (!currentMac) throw new Error('v3_not_connected');
      const topology = normalizeTopology(await bridge.dumpV3Topology(currentMac));
      currentTopology = topology;
      return topology;
    },
    disconnect,
  };
}

/**
 * 把 `V3TransportLike` 包成协议层 `V3Peripheral`：
 * - `write(data)`：MTU 门禁 → `toHex` → 传输层写（`packV3Message` 产出的信封由会话层给到）；
 * - `onData`：hex → `unpackV3Message` 校验完整信封 → 原字节派发给会话层。
 */
export function createV3Peripheral(transport: V3TransportLike): V3Peripheral {
  return {
    async write(data: Uint8Array): Promise<void> {
      const mtu = transport.topology?.negotiatedMtu;
      if (!frameFitsNegotiatedMtu(data.length, mtu)) throw new V3MtuTooSmallError();
      await transport.write(toHex(data));
    },
    onData(callback: (data: Uint8Array) => void): () => void {
      return transport.onData((hex) => {
        if (hex.length === 0 || hex.length % 2 !== 0 || !/^[0-9a-fA-F]*$/.test(hex)) return;
        let bytes: Uint8Array;
        try {
          bytes = fromHex(hex);
        } catch {
          return;
        }
        const frame = unpackV3Message(bytes);
        if (frame === null || frame.total !== bytes.length) return;
        callback(bytes);
      });
    },
  };
}
