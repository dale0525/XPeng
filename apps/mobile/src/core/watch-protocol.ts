/**
 * 小米手表 Watch Gateway 的消息协议。
 *
 * 纯 TypeScript、无 react-native 依赖：手机端 `watch-gateway.ts`、原生桥接回调和
 * `scripts/watch-protocol.test.mts` 都直接加载这一份。手表快应用里有一份等价的 JS
 * 实现（`watch/vela/src/common/protocol.js`），改协议时两边必须同时改。
 *
 * 传输：小米 Vela `system.interconnect` ↔ 手机端 XMS Wearable SDK。
 * 消息体：UTF-8 JSON 字符串。手表每次请求带自增 `id`，手机用同一个 `id` 回
 * `ack` 或带 `id` 的 `state`。手机主动推送的 `state` 不带 `id`。
 *
 * 只开放有限个显式动作，且刻意不开放任意 `{service_type, cmd_type}` 透传：
 * 手表端发的是「锁车/解锁/开空调/关空调/闪灯」这样的目标动作，而不是「切换」。
 * 手机端用 `widget-bridge.ts` 已有的车控流程执行，但由手表指定方向，避免手表上的
 * 旧状态把「锁车」翻成一次解锁。车型限制、登录态、BLE 准备、回读都不变。
 */

import type { VehicleStatus } from '@xpeng/protocol/src/vehicles';

export const WATCH_PROTOCOL_VERSION = 1;

/** 手表发来的原始字符串上限；正常消息只有几十字节，超过即拒收。 */
export const WATCH_MAX_MESSAGE_CHARS = 4096;

/**
 * 允许手表触发的目标动作（不是切换语义）。
 *
 * 手表界面根据自己看到的当前状态显示「锁车」或「解锁」；点下去发送的是显式方向，
 * 手机端据此构造 `door.lock` / `door.unlock` / `hvac.on` / `hvac.off`。这样即使
 * 手表显示的状态比车端旧了几秒，也不会把「锁车」执行成一次解锁。
 */
export const WATCH_COMMANDS = ['lock', 'unlock', 'acOn', 'acOff', 'flash', 'windowVent'] as const;
export type WatchCommandId = (typeof WATCH_COMMANDS)[number];

const WATCH_COMMAND_SET: ReadonlySet<string> = new Set(WATCH_COMMANDS);

/** 手机发给手表的状态。`-1` 一律表示未知，绝不能被读成 0（关/未锁）。 */
export interface WatchState {
  /** 电量百分比，未知为 null。 */
  soc: number | null;
  /** 剩余续航 km，未知为 null。 */
  rangeKm: number | null;
  /** 预计充满分钟数；未在充电或未知为 null。 */
  chargeRemainMin: number | null;
  charging: boolean;
  /** 1 已锁 / 0 已解锁 / -1 未知。 */
  lock: -1 | 0 | 1;
  /** 五门（含尾门）是否全关：1 全关 / 0 有门未关 / -1 未知。 */
  doorsClosed: -1 | 0 | 1;
  /** 空调开关：1 开 / 0 关 / -1 未知。 */
  ac: -1 | 0 | 1;
  /** 手机到小鹏云的 MQTT 链路是否在线。 */
  online: boolean;
  /** 手机与车的 BLE 数字钥匙链路是否已连接。 */
  bleConnected: boolean;
  /** 这份状态的采集时刻；没有收到过车况时为 0。 */
  updatedAt: number;
}

export interface WatchStateContext {
  linkState: string;
  bleConnected: boolean;
  /** 单测注入固定时钟；生产不传。 */
  now?: number;
}

export type WatchIncoming =
  | { id: number; op: 'get' }
  | { id: number; op: 'cmd'; cmd: WatchCommandId };

export type WatchOutgoing =
  | { v: 1; op: 'state'; id?: number; state: WatchState; error?: string }
  | {
      v: 1;
      op: 'ack';
      id: number;
      cmd: WatchCommandId;
      ok: boolean;
      state: WatchState;
      error?: string;
    }
  | { v: 1; op: 'error'; id?: number; error: string };

export type WatchParseResult =
  | { ok: true; message: WatchIncoming }
  | { ok: false; id: number | null; error: string };

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isRequestId(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

/**
 * 解析手表发来的消息。
 *
 * 任何畸形消息都返回 `{ok:false}` 而不是抛异常：这条链路是后台事件，抛出来只会让
 * 一次测量丢在无人看的日志里。能拿到合法 id 时一并返回，方便回一条 `error` 让手表
 * 结束「等待中」状态。
 */
export function parseWatchMessage(raw: unknown): WatchParseResult {
  if (typeof raw !== 'string') {
    return { ok: false, id: null, error: '消息格式错误' };
  }
  if (raw.length > WATCH_MAX_MESSAGE_CHARS) {
    return { ok: false, id: null, error: '消息过大' };
  }

  // 小米 interconnect 的 JS 侧既可以传对象，也可以传字符串；手机 SDK 只给字节。
  // 官方示例里字符串类型会经过一层 JSON 编码，因此这里允许「JSON 字符串里再套一层
  // JSON 字符串」，最多剥两层，避免因为传输层多包一层引号而把整条请求丢掉。
  let parsed: unknown = raw;
  for (let i = 0; i < 3 && typeof parsed === 'string'; i += 1) {
    try {
      parsed = JSON.parse(parsed);
    } catch {
      return { ok: false, id: null, error: '消息不是合法 JSON' };
    }
  }
  if (!isRecord(parsed)) {
    return { ok: false, id: null, error: '消息格式错误' };
  }

  const id = isRequestId(parsed.id) ? parsed.id : null;
  if (parsed.v !== WATCH_PROTOCOL_VERSION) {
    return { ok: false, id, error: '协议版本不支持' };
  }
  if (id === null) {
    return { ok: false, id: null, error: '请求 ID 无效' };
  }

  if (parsed.op === 'get') {
    return { ok: true, message: { id, op: 'get' } };
  }
  if (parsed.op === 'cmd') {
    if (typeof parsed.cmd !== 'string' || !WATCH_COMMAND_SET.has(parsed.cmd)) {
      return { ok: false, id, error: '指令不支持' };
    }
    return { ok: true, message: { id, op: 'cmd', cmd: parsed.cmd as WatchCommandId } };
  }
  return { ok: false, id, error: '操作不支持' };
}

export function encodeWatchOutgoing(message: WatchOutgoing): string {
  return JSON.stringify(message);
}

function numberOrNull(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function intOrNull(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? Math.round(value) : null;
}

function triState(value: unknown): -1 | 0 | 1 {
  if (value === 1) return 1;
  if (value === 0) return 0;
  return -1;
}

/**
 * 五门（四个车门 + 尾门）是否全关。任一位置不是数字就判未知，不能把缺失字段当 0。
 */
function fiveDoorClosed(door: Record<string, unknown> | undefined): -1 | 0 | 1 {
  if (!door) return -1;
  const values = [
    door.driver_door_ajar_st,
    door.passenger_door_ajar_st,
    door.rear_left_door_ajar_st,
    door.rear_right_door_ajar_st,
    door.trunk_ajar_st,
  ];
  if (values.some((value) => typeof value !== 'number')) return -1;
  return values.every((value) => value === 0) ? 1 : 0;
}

/**
 * 把车况折算成手表需要的少量字段。
 *
 * 与桌面组件快照的口径保持一致：三态用 1/0/-1，未知不能落成 0。没有 `status`
 * 时仍返回一份 state（读数全空、`updatedAt=0`），手表据此显示「未同步」而不是报错。
 */
export function buildWatchState(
  status: VehicleStatus | null,
  ctx: WatchStateContext,
): WatchState {
  const instant = (status?.instant ?? {}) as unknown as {
    door?: Record<string, unknown>;
    hvac?: Record<string, unknown>;
    charge?: Record<string, unknown>;
    odometer?: Record<string, unknown>;
  };
  const charge = instant.charge;
  const chargeMin = numberOrNull(charge?.time_to_complete_charge_min);
  const charging = chargeMin !== null && chargeMin > 0;

  return {
    soc: intOrNull(charge?.battery_soc),
    rangeKm: intOrNull(instant.odometer?.avalible_driving_distance),
    chargeRemainMin: charging ? Math.round(chargeMin) : null,
    charging,
    lock: triState(instant.door?.driver_door_lock_st),
    doorsClosed: fiveDoorClosed(instant.door),
    ac: triState(instant.hvac?.hvac_on),
    online: ctx.linkState === 'online',
    bleConnected: ctx.bleConnected,
    updatedAt: status ? (ctx.now ?? Date.now()) : 0,
  };
}
