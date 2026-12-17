/**
 * 远程启动（云端 MQTT 路线）的协议纯函数：`service_type:9 / msg_content.cmd_type:6`。
 *
 * 事实来源：docs/research/xpeng-app-teardown.md §5.6 —— 官方 App 发出的真实请求是
 * `{"cmd_type":6,"token":"<TOKEN>"}`。`<TOKEN>` 由服务端动态签发（XPBKTH 数字钥匙帧），
 * 客户端不能本地生成，也不能入库或打印。本模块零 RN 依赖，可被 Node 单测直接 import。
 */

/** 远程启动 `msg_content` 的形状：`{ cmd_type: 6, token }`。 */
export interface RemoteStartContent {
  cmd_type: 6;
  token: string;
}

/** 构造远程启动的 `msg_content`。token 为空（含纯空白）直接抛错，绝不发空 token 请求。 */
export function buildRemoteStartContent(token: string): RemoteStartContent {
  if (typeof token !== 'string' || token.trim() === '') {
    throw new Error('remote start token is required');
  }
  return { cmd_type: 6, token: token.trim() };
}

/** st=9 回执里用得到的字段；缺失时一律为 undefined，不猜默认值。 */
export interface RemoteStartReply {
  code?: number;
  msg?: string;
  driver_door_lock_st?: number;
  temp_lock_st?: number;
  driver_door_ajar_st?: number;
  passenger_door_ajar_st?: number;
  rear_left_door_ajar_st?: number;
  rear_right_door_ajar_st?: number;
  trunk_ajar_st?: number;
}

const DOOR_FIELDS = [
  'driver_door_lock_st',
  'temp_lock_st',
  'driver_door_ajar_st',
  'passenger_door_ajar_st',
  'rear_left_door_ajar_st',
  'rear_right_door_ajar_st',
  'trunk_ajar_st',
] as const;

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function finiteNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function text(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

/**
 * 解析 st=9 回执。
 *
 * 兼容三种常见入参：完整下行报文（`{ msg_content: {...} }`）、已取出的 `msg_content`、
 * 以及门锁字段挂在 `instant.door` 下的结构。字段缺失或报文非法时不抛错，对应字段为
 * undefined。
 */
export function parseRemoteStartReply(frame: unknown): RemoteStartReply {
  let root: Record<string, unknown> | undefined;
  if (typeof frame === 'string') {
    try {
      root = asRecord(JSON.parse(frame));
    } catch {
      root = undefined;
    }
  } else {
    root = asRecord(frame);
  }
  if (!root) return {};

  const rawContent =
    typeof root.msg_content === 'string'
      ? (() => {
          try {
            return JSON.parse(root.msg_content as string);
          } catch {
            return undefined;
          }
        })()
      : root.msg_content;
  const content = asRecord(rawContent) ?? root;
  const instant = asRecord(content.instant) ?? asRecord(root.instant);
  const door = asRecord(content.door) ?? asRecord(instant?.door) ?? asRecord(root.door);

  const reply: RemoteStartReply = {};
  const code = finiteNumber(content.code) ?? finiteNumber(root.code);
  if (code !== undefined) reply.code = code;
  const msg = text(content.msg) ?? text(root.msg);
  if (msg !== undefined) reply.msg = msg;

  for (const field of DOOR_FIELDS) {
    const value =
      finiteNumber(content[field]) ??
      finiteNumber(door?.[field]) ??
      finiteNumber(root[field]);
    if (value !== undefined) reply[field] = value;
  }
  return reply;
}
