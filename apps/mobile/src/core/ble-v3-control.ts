/**
 * 三代蓝牙数字钥匙（V3）只读拓扑探测 + best-effort 控车编排（Issue #22 · WP-B）。
 *
 * 分级契约（R8）：
 * - B1 只读取证（可靠交付）：`probeV3Topology` 连上 → 枚举真实 GATT 拓扑（UUID +
 *   properties + negotiatedMtu + cccd）→ 立即 `disconnect()` 回退云端；**绝不写任何帧**；
 * - B2 best-effort 控车：`attemptV3Control` 仅对 `v3ControlSupported(typeCode)` 为真的
 *   三代车型发 Auth0/Auth1/RKE；R2 的 DS/GB 直接跳过（绝不发 RKE）；严格超时 + 任何
 *   失败/超时/MTU 不足都在 finally 里立即 `V3Session.close()` + `disconnect()`，并
 *   返回脱敏后的 `V3LinkSurvey`（phases / fallbackReason / elapsedMs / mtuTooSmall）。
 *
 * 本文件不依赖 React Native（依赖全部注入），Node 单测可直接加载。
 */
import { RkeAction, RkeStatus } from '@xpeng/protocol/src/ble-v3-types.ts';
import type { V3Peripheral, V3Random, V3SafeLogger } from '@xpeng/protocol/src/ble-v3-types.ts';
import { V3Session, V3SessionError } from '@xpeng/protocol/src/ble-v3-session.ts';
import { v3ControlSupported } from '@xpeng/protocol/src/vehicle-capability.ts';
import type { V3LinkPhase, V3LinkSurvey } from '@xpeng/protocol/src/health-ranging-types.ts';
import type { TimeoutScheduler } from '@xpeng/protocol/src/timers.ts';
import type { GattTopology } from './ble-v3-transport-types.ts';
import {
  V3MtuTooSmallError,
  createV3Peripheral,
  toLinkSurveyServices,
  type V3TransportLike,
} from './ble-v3-transport.ts';
import {
  hasV3AuthData,
  peekV3Mac,
  registerV3Session,
  takeV3AuthData,
} from './ble-v3-memory.ts';

/** 单次手动控车指令 → V3 RKE action（仅解锁/锁车/车窗/尾门，不含靠近自动与召唤）。 */
export const V3_RKE_ACTION_BY_COMMAND: Record<string, number> = {
  'door.unlock': RkeAction.CAR_CTRL_UNLOCK,
  'door.lock': RkeAction.CAR_CTRL_LOCK,
  'window.down': RkeAction.CAR_CTRL_OPEN_WINDOW,
  'window.up': RkeAction.CAR_CTRL_CLOSE_WINDOW,
  'trunk.open': RkeAction.CAR_CTRL_UNLOCK_TRUNK,
  'trunk.close': RkeAction.CAR_CTRL_CLOSE_TRUNK,
};

/** 指令 id → V3 RKE action；未映射返回 undefined（保持云端执行）。 */
export function v3RkeActionForCommand(commandId: string): number | undefined {
  if (typeof commandId !== 'string') return undefined;
  return Object.prototype.hasOwnProperty.call(V3_RKE_ACTION_BY_COMMAND, commandId)
    ? V3_RKE_ACTION_BY_COMMAND[commandId]
    : undefined;
}

export interface V3TopologyProbeDeps {
  createTransport: () => V3TransportLike;
  now: () => number;
  /** 建连/服务发现总超时（ms），缺省由传输层决定。 */
  timeoutMs?: number;
}

export interface V3TopologyProbeResult {
  found: boolean;
  matched: boolean;
  survey: V3LinkSurvey;
  fallbackReason?: string;
}

function classifyConnectError(error: unknown): string {
  const text = error instanceof Error ? `${error.message}` : '';
  if (/timeout/i.test(text)) return 'connect_timeout';
  if (/E_MTU|mtu/i.test(text)) return 'mtu_too_small';
  return 'connect_failed';
}

function buildSurvey(
  at: number,
  topology: GattTopology | null,
  extra: Partial<V3LinkSurvey>,
): V3LinkSurvey {
  const services = toLinkSurveyServices(topology);
  const mtu = topology?.negotiatedMtu;
  const cccd = topology?.cccd;
  return {
    at,
    found: services.length > 0,
    ...(typeof mtu === 'number' && Number.isFinite(mtu) && mtu > 0 ? { mtu } : {}),
    ...(typeof cccd === 'string' && cccd && cccd !== '-' ? { cccd } : {}),
    ...(services.length > 0 ? { services } : {}),
    ...extra,
  };
}

/**
 * B1 只读拓扑探测：连上 → 取真实 GATT 拓扑（native 自发现）→ **立即断开**。
 *
 * 预设特征不匹配时 native 已把拓扑回传并 close()，这里仍无条件再 `disconnect()`
 * 一次确保绝不死占车端连接槽；全程不写任何帧（不发 Auth0/Auth1/RKE）。
 */
export async function probeV3Topology(
  deps: V3TopologyProbeDeps,
  mac: string,
  opts?: { timeoutMs?: number },
): Promise<V3TopologyProbeResult> {
  const startedAt = deps.now();
  const transport = deps.createTransport();
  let topology: GattTopology | null = null;
  let matched = false;
  let fallbackReason: string | undefined;
  try {
    const timeoutMs = opts?.timeoutMs ?? deps.timeoutMs;
    await transport.connect({ mac, ...(timeoutMs !== undefined ? { timeoutMs } : {}) });
    topology = transport.topology ?? (await transport.dumpServices());
    matched = transport.matched === true;
    if (!matched) fallbackReason = 'preset_not_found';
  } catch (error) {
    fallbackReason = classifyConnectError(error);
  } finally {
    try {
      await transport.disconnect();
    } catch {
      // 断开失败静默：回退云端不因断开异常阻断。
    }
  }
  const elapsedMs = Math.max(0, deps.now() - startedAt);
  const survey = buildSurvey(startedAt, topology, {
    ...(fallbackReason !== undefined ? { fallbackReason } : {}),
    elapsedMs,
  });
  return {
    found: survey.found,
    matched,
    survey,
    ...(fallbackReason !== undefined ? { fallbackReason } : {}),
  };
}

class V3DeadlineError extends Error {
  constructor() {
    super('v3_deadline');
    this.name = 'V3DeadlineError';
  }
}

function withDeadline<T>(
  promise: Promise<T>,
  ms: number,
  scheduler: TimeoutScheduler,
  onTimeout: () => void,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const cancel = scheduler.schedule(ms, () => {
      if (settled) return;
      settled = true;
      try {
        onTimeout();
      } catch {
        // 超时清理失败静默。
      }
      reject(new V3DeadlineError());
    });
    promise.then(
      (value) => {
        if (settled) return;
        settled = true;
        cancel();
        resolve(value);
      },
      (error) => {
        if (settled) return;
        settled = true;
        cancel();
        reject(error);
      },
    );
  });
}

export interface V3ControlDeps extends V3TopologyProbeDeps {
  random: V3Random;
  scheduler: TimeoutScheduler;
  logger?: V3SafeLogger;
  /** 单次 Auth0/Auth1/RKE 回执超时（ms，默认 1500）。 */
  sessionTimeoutMs?: number;
  /** 整次 V3 控车总超时（ms，默认 5000；超时立即 close + 断开）。 */
  overallTimeoutMs?: number;
  recordSurvey?: (vin: string, survey: V3LinkSurvey) => void;
}

export interface V3ControlOptions {
  vin: string;
  typeCode: string;
  mac: string;
  action: number;
  timeoutMs?: number;
  sessionTimeoutMs?: number;
  overallTimeoutMs?: number;
}

export interface V3ControlResult {
  ok: boolean;
  survey: V3LinkSurvey;
  fallbackReason?: string;
  skipped: boolean;
  elapsedMs: number;
}

/**
 * B2 best-effort V3 控车。
 *
 * 硬门禁：
 * - `v3ControlSupported(typeCode) === false`（DS/GB 等）→ 直接跳过，绝不建连、绝不发 RKE；
 * - 内存无可用一次性凭证 → 直接回退，不建连；
 * - 建连失败/预设特征不匹配/MTU 不足/鉴权失败/超时/RKE 拒绝 → 立即 close + disconnect，
 *   返回 fallbackReason 供云端平滑接管；
 * - 只有 RKE 回执 `status === SUCCESS` 才返回 `ok: true`。
 */
export async function attemptV3Control(
  deps: V3ControlDeps,
  opts: V3ControlOptions,
): Promise<V3ControlResult> {
  const startedAt = deps.now();
  const record = (survey: V3LinkSurvey): void => {
    try {
      deps.recordSurvey?.(opts.vin, survey);
    } catch {
      // 写入快照失败静默。
    }
  };

  // R2：官方标注不支持车控的三代代号只做只读取证，绝不发 RKE（连建连都不做）。
  if (!v3ControlSupported(opts.typeCode)) {
    const survey = buildSurvey(startedAt, null, {
      fallbackReason: 'control_unsupported',
      elapsedMs: 0,
    });
    record(survey);
    return { ok: false, survey, fallbackReason: 'control_unsupported', skipped: true, elapsedMs: 0 };
  }

  if (!hasV3AuthData(opts.vin)) {
    const survey = buildSurvey(startedAt, null, {
      fallbackReason: 'no_material',
      elapsedMs: 0,
    });
    record(survey);
    return { ok: false, survey, fallbackReason: 'no_material', skipped: true, elapsedMs: 0 };
  }

  const transport = deps.createTransport();
  let topology: GattTopology | null = null;
  let matched = false;
  let ok = false;
  let fallbackReason: string | undefined;
  let mtuTooSmall = false;
  const phases: V3LinkPhase[] = [];
  let session: V3Session | null = null;

  const finish = (): V3ControlResult => {
    const elapsedMs = Math.max(0, deps.now() - startedAt);
    const survey = buildSurvey(startedAt, topology, {
      ...(mtuTooSmall ? { mtuTooSmall: true } : {}),
      ...(phases.length > 0 ? { phases } : {}),
      ...(fallbackReason !== undefined ? { fallbackReason } : {}),
      elapsedMs,
    });
    record(survey);
    return {
      ok,
      survey,
      ...(fallbackReason !== undefined ? { fallbackReason } : {}),
      skipped: false,
      elapsedMs,
    };
  };

  try {
    try {
      const timeoutMs = opts.timeoutMs ?? deps.timeoutMs;
      await transport.connect({ mac: opts.mac, ...(timeoutMs !== undefined ? { timeoutMs } : {}) });
      topology = transport.topology ?? (await transport.dumpServices());
      matched = transport.matched === true;
    } catch (error) {
      fallbackReason = classifyConnectError(error);
      return finish();
    }
    if (!matched) {
      fallbackReason = 'preset_not_found';
      return finish();
    }

    // 预设命中后才消费一次性凭证（取走即出队，防重放）。
    const token = takeV3AuthData(opts.vin);
    if (!token) {
      fallbackReason = 'no_material';
      return finish();
    }

    const rawPeripheral = createV3Peripheral(transport);
    const guardedPeripheral: V3Peripheral = {
      async write(data: Uint8Array): Promise<void> {
        try {
          await rawPeripheral.write(data);
        } catch (error) {
          if (error instanceof V3MtuTooSmallError) mtuTooSmall = true;
          throw error;
        }
      },
      onData(callback: (data: Uint8Array) => void): () => void {
        return rawPeripheral.onData(callback);
      },
    };

    const sessionTimeoutMs =
      opts.sessionTimeoutMs ?? deps.sessionTimeoutMs ?? 1500;
    const overallTimeoutMs = opts.overallTimeoutMs ?? deps.overallTimeoutMs ?? 5000;
    session = new V3Session({
      peripheral: guardedPeripheral,
      random: deps.random,
      scheduler: deps.scheduler,
      ...(deps.logger !== undefined ? { logger: deps.logger } : {}),
      timeoutMs: sessionTimeoutMs,
    });
    registerV3Session(session);

    let deadlineState = 'idle';
    const current = session;
    const attempt = (async (): Promise<boolean> => {
      await current.authenticate({ token: token.authData });
      phases.push({ stage: 'auth0', status: 'ok' }, { stage: 'auth1', status: 'ok' });
      const rke = await current.sendCarControl(opts.action);
      if (rke.status === RkeStatus.SUCCESS) {
        phases.push({ stage: 'rke', status: 'ok' });
        return true;
      }
      phases.push({
        stage: 'rke',
        status: 'error',
        code: rke.errorCode !== undefined ? rke.errorCode : rke.status,
      });
      fallbackReason = 'rke_rejected';
      return false;
    })();

    try {
      ok = await withDeadline(attempt, overallTimeoutMs, deps.scheduler, () => {
        deadlineState = current.state;
        try {
          current.close();
        } catch {
          // 关闭失败静默。
        }
      });
    } catch (error) {
      ok = false;
      const pushAuthOk = (): void => {
        if (!phases.some((p) => p.stage === 'auth0')) {
          phases.push({ stage: 'auth0', status: 'ok' }, { stage: 'auth1', status: 'ok' });
        }
      };
      if (error instanceof V3DeadlineError) {
        if (deadlineState === 'auth1_sent') {
          phases.push({ stage: 'auth0', status: 'ok' });
          phases.push({ stage: 'auth1', status: 'timeout', code: 'deadline' });
          fallbackReason = 'auth_timeout';
        } else if (deadlineState === 'rke_pending' || deadlineState === 'ready') {
          pushAuthOk();
          phases.push({ stage: 'rke', status: 'timeout', code: 'deadline' });
          fallbackReason = 'rke_timeout';
        } else {
          phases.push({ stage: 'auth0', status: 'timeout', code: 'deadline' });
          fallbackReason = 'auth_timeout';
        }
      } else if (error instanceof V3SessionError) {
        const stage = error.stage === 'auth1' ? 'auth1' : error.stage === 'rke' ? 'rke' : 'auth0';
        if (stage === 'auth1') phases.push({ stage: 'auth0', status: 'ok' });
        if (stage === 'rke') pushAuthOk();
        const status = error.code === 'timeout' ? 'timeout' : 'error';
        const code =
          error.errorCode !== undefined
            ? error.errorCode
            : error.status !== undefined
              ? error.status
              : error.code;
        phases.push({ stage, status, ...(code !== undefined ? { code } : {}) });
        if (stage === 'rke') {
          fallbackReason = error.code === 'timeout' ? 'rke_timeout' : 'rke_failed';
        } else {
          fallbackReason = error.code === 'timeout' ? 'auth_timeout' : 'auth_failed';
        }
      } else {
        phases.push({ stage: 'auth0', status: 'error', code: 'unknown' });
        fallbackReason = 'auth_failed';
      }
      if (mtuTooSmall) {
        fallbackReason = 'mtu_too_small';
        const last = phases[phases.length - 1];
        if (last) {
          phases[phases.length - 1] = { ...last, code: 'mtu_too_small' };
        }
      }
    }
    return finish();
  } finally {
    if (session) {
      try {
        session.close();
      } catch {
        // close 幂等；失败静默。
      }
    }
    registerV3Session(null);
    try {
      await transport.disconnect();
    } catch {
      // 立即断开是硬要求：失败也静默，绝不把异常抛回云端回退链路。
    }
  }
}

/** 只读：某车当前是否已有 V3 建连目标 MAC（仅内存；undefined 表示尚未探测到）。 */
export function v3MacForVin(vin: string): string | undefined {
  return peekV3Mac(vin);
}
