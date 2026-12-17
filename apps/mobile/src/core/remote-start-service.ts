/**
 * 远程启动服务层：开关保护 + 可注入依赖的最小骨架。
 *
 * 云端 `service_type:9 / cmd_type:6` 的真实 `<TOKEN>` 签发链与下发参数尚未实车联调
 * （docs/research/xpeng-app-teardown.md §5.6），因此默认开关 `REMOTE_START_CLOUD_ENABLED`
 * 恒为 false：`sendRemoteStart` 必须立即返回 `{ ok: false, reason: 'disabled' }`，且
 * 不触碰网络、蓝牙、存储或任何注入的传输依赖。
 *
 * 本模块零 RN 依赖，可被 Node 单测直接 import。
 */
import { buildRemoteStartContent } from '../../../../packages/protocol/src/remote-start.ts';

/** 云端远程启动总开关：协议待实车联调，保持关闭。 */
export const REMOTE_START_CLOUD_ENABLED = false;

/** 是否在界面上直接展示门锁相关入口：同样等联调后再打开。 */
export const REMOTE_START_SHOW_LOCK_NOW = false;

export const REMOTE_START_DISABLED_FEEDBACK = '云端远程启动协议待实车联调，暂未下发指令';
export const REMOTE_START_ENDED_FEEDBACK = '远程启动已结束';
export const REMOTE_START_EXPIRED_FEEDBACK = '2 分钟启动窗口已结束，如需请重新操作';

export interface RemoteStartInput {
  vin: string;
  token?: string;
}

export type RemoteStartFailureReason = 'disabled' | 'missing-token' | 'failed' | 'unsupported';

export interface RemoteStartResult {
  ok: boolean;
  reason?: RemoteStartFailureReason;
  message?: string;
}

export interface RemoteStartTransportCommand {
  vin: string;
  content: { cmd_type: 6; token: string };
}

export interface RemoteStartTransportResult {
  ok: boolean;
  message?: string;
}

export type RemoteStartTokenProvider = (
  input: RemoteStartInput,
) => Promise<string | null | undefined> | string | null | undefined;

export type RemoteStartTransportFn = (
  command: RemoteStartTransportCommand,
) =>
  | Promise<RemoteStartTransportResult | boolean | void>
  | RemoteStartTransportResult
  | boolean
  | void;

export type RemoteStartTransport = RemoteStartTransportFn | { send: RemoteStartTransportFn };

export interface RemoteStartDeps {
  /** 测试/调用方可覆盖开关；默认取 `REMOTE_START_CLOUD_ENABLED`。 */
  enabled?: boolean;
  /** 取服务端签发的动态 token；input.token 已给时不会调用。 */
  getToken?: RemoteStartTokenProvider;
  fetchToken?: RemoteStartTokenProvider;
  /** 下发传输依赖；真实 MQTT 链路联调后再接。 */
  send?: RemoteStartTransport;
  transport?: RemoteStartTransport;
  sendCommand?: RemoteStartTransport;
}

export interface RemoteStartService {
  sendRemoteStart(input: RemoteStartInput): Promise<RemoteStartResult>;
}

export function createRemoteStartService(deps: RemoteStartDeps = {}): RemoteStartService {
  const enabled = deps.enabled ?? REMOTE_START_CLOUD_ENABLED;
  return {
    async sendRemoteStart(input: RemoteStartInput): Promise<RemoteStartResult> {
      if (!enabled) return { ok: false, reason: 'disabled' };

      const provider = deps.getToken ?? deps.fetchToken;
      let token: string | null | undefined = typeof input.token === 'string' ? input.token : undefined;
      if (!token && provider) {
        try {
          token = await provider(input);
        } catch (e) {
          return { ok: false, reason: 'failed', message: errorText(e) };
        }
      }
      if (typeof token !== 'string' || token.trim() === '') {
        return { ok: false, reason: 'missing-token' };
      }

      const rawSend = deps.send ?? deps.transport ?? deps.sendCommand;
      const send = typeof rawSend === 'function' ? rawSend : rawSend?.send;
      if (!send) return { ok: false, reason: 'unsupported' };

      let content: { cmd_type: 6; token: string };
      try {
        content = buildRemoteStartContent(token);
      } catch (e) {
        return { ok: false, reason: 'missing-token', message: errorText(e) };
      }

      try {
        const outcome = await send({ vin: input.vin, content });
        if (outcome === false) return { ok: false, reason: 'failed' };
        if (outcome && typeof outcome === 'object' && outcome.ok === false) {
          return {
            ok: false,
            reason: 'failed',
            ...(outcome.message ? { message: outcome.message } : {}),
          };
        }
        return { ok: true };
      } catch (e) {
        return { ok: false, reason: 'failed', message: errorText(e) };
      }
    },
  };
}

function errorText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

const defaultService = createRemoteStartService();

/** 默认入口（使用默认 deps）：同样受 `REMOTE_START_CLOUD_ENABLED` 保护。 */
export function sendRemoteStart(input: RemoteStartInput): Promise<RemoteStartResult> {
  return defaultService.sendRemoteStart(input);
}
