/**
 * 远程启动授权窗口的纯逻辑：状态机、时间换算、可用性判定。
 *
 * 零 react-native 依赖，Node 单测可直接 import。持久化与订阅在
 * `remote-start-store.ts`；倒计时刷新与渲染在 UI 层。
 *
 * 语义来源：官方 App 的「解锁并启动」把 `instant.power.remote_start_status` 从 0 置 1，
 * 首页图标随之点亮并显示 **120 秒倒计时**（docs/research/xpeng-app-teardown.md §5.6）。
 * 窗口是服务端授权，**不能因为又收到一次 rss=1 就重新计时**，也不能在遥测缺失时猜。
 */

/** 授权窗口时长（ms）：remote_start_status 置 1 起算 120 秒。 */
export const REMOTE_START_WINDOW_MS = 120_000;
/** 剩余 ≤ 30 秒进入警示态（进度轨与文案换 warning 语义）。 */
export const REMOTE_START_WARNING_SEC = 30;
/** 进度轨总格数：24 格 × 5 秒 = 120 秒。 */
export const REMOTE_START_SEGMENTS = 24;
/** 倒计时上限（秒），与服务端窗口一致。 */
export const REMOTE_START_MAX_SEC = 120;

/** 每格代表的秒数。 */
const SEGMENT_SEC = REMOTE_START_MAX_SEC / REMOTE_START_SEGMENTS;

export type RemoteStartState = { expiresAt: number | null };

export type RemoteStartEvent =
  | { type: 'telemetry'; rss: number | undefined | null }
  | { type: 'tick' }
  | { type: 'resume' };

/**
 * 状态机产出的一次性副作用，供 UI 给用户可见反馈：
 * - `started`：窗口开启（含过期后重新收到 rss=1）；
 * - `ended-telemetry`：车端遥测 rss=0（或调试 end）提前结束；
 * - `ended-expired`：tick/resume 发现窗口已自然到期；
 * - `cleared-stale`：冷启动/过期的陈旧窗口被静默清掉（不弹提示）；
 * - `null`：无事发生。
 */
export type RemoteStartEffect = 'started' | 'ended-telemetry' | 'ended-expired' | 'cleared-stale' | null;

export type RemoteStartPhase = 'normal' | 'warning';

export type RemoteStartUnavailableReason = 'offline' | 'unsynced' | 'no-permission';

function clamp(value: number, min: number, max: number): number {
  if (Number.isNaN(value)) return min;
  return Math.min(Math.max(value, min), max);
}

/**
 * 窗口剩余秒数：`clamp(ceil((expiresAt - now) / 1000), 0, 120)`。
 * 没有窗口（null/非有限）一律 0；时钟非有限也按 0，绝不产出 NaN 给 UI。
 */
export function remainingSec(expiresAt: number | null, now: number): number {
  if (expiresAt === null || !Number.isFinite(expiresAt) || !Number.isFinite(now)) return 0;
  return clamp(Math.ceil((expiresAt - now) / 1000), 0, REMOTE_START_MAX_SEC);
}

/** 秒数格式化为 `MM:SS`（120 → `02:00`、108 → `01:48`、0/负值/非有限 → `00:00`）。 */
export function formatMMSS(sec: number): string {
  const total = Number.isFinite(sec) && sec > 0 ? Math.floor(sec) : 0;
  const mm = Math.floor(total / 60);
  const ss = total % 60;
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${pad(mm)}:${pad(ss)}`;
}

/** 剩余秒数对应的视觉阶段：> 30 秒正常，≤ 30 秒（含 0）警示。 */
export function phaseOf(sec: number): RemoteStartPhase {
  return sec > REMOTE_START_WARNING_SEC ? 'normal' : 'warning';
}

/**
 * 进度轨点亮的格数：`clamp(ceil(sec / 5), 0, 24)`。
 * 剩 1~4 秒仍亮 1 格（有窗口就有进度），0 秒才全灭。
 */
export function litSegments(sec: number): number {
  if (Number.isNaN(sec)) return 0;
  return clamp(Math.ceil(sec / SEGMENT_SEC), 0, REMOTE_START_SEGMENTS);
}

/** 倒计时横幅是否该显示：窗口还剩哪怕 1 秒就显示。 */
export function bannerVisible(sec: number): boolean {
  return sec > 0;
}

/**
 * 窗口状态机。所有输入都收敛到这里，便于单测枚举事件表。
 *
 * 到期优先：`expiresAt <= now` 的窗口已经失效。但遥测 `rss=1` 表示车端此刻确实开了窗口，
 * 因此过期后收到 `rss=1` 直接开新窗口（`started`）；`rss=0` 只是把陈旧窗口静默清掉
 * （`cleared-stale`，用户可见的「结束」提示由 tick 的 `ended-expired` 负责，不重复弹）；
 * `tick`/`resume` 发现过期则报 `ended-expired`。
 *
 * 遥测 `rss` 为 undefined/null 视为「没有信号」：不触发任何状态变化（也不触发到期检查），
 * 到期由 tick 负责，避免一次缺字段的下行把有效窗口误清。
 */
export function reduceWindow(
  state: RemoteStartState,
  event: RemoteStartEvent,
  now: number,
): { state: RemoteStartState; effect: RemoteStartEffect } {
  if (event.type === 'telemetry' && (event.rss === undefined || event.rss === null)) {
    return { state, effect: null };
  }

  const expired = state.expiresAt !== null && state.expiresAt <= now;

  if (event.type === 'telemetry') {
    if (event.rss === 1) {
      // 已有生效窗口时不重置：服务端授权不是「再收到一次 1 就续期」。
      if (state.expiresAt !== null && !expired) return { state, effect: null };
      return { state: { expiresAt: now + REMOTE_START_WINDOW_MS }, effect: 'started' };
    }
    if (event.rss === 0) {
      if (expired) return { state: { expiresAt: null }, effect: 'cleared-stale' };
      if (state.expiresAt !== null) return { state: { expiresAt: null }, effect: 'ended-telemetry' };
      return { state, effect: null };
    }
    // 非 0/1 的取值（如 -1 未同步）按未知处理：不改状态，绝不猜。
    return { state, effect: null };
  }

  // tick / resume
  if (expired) return { state: { expiresAt: null }, effect: 'ended-expired' };
  return { state, effect: null };
}

/**
 * 冷启动恢复：只恢复仍在有效期内的窗口；陈旧/损坏的值清掉并报 `cleared-stale`，
 * 由调用方静默清理持久化（不弹提示——用户没看到窗口结束的过程，弹了反而是噪声）。
 */
export function restoreWindow(
  expiresAt: number | null,
  now: number,
): { state: RemoteStartState; effect: RemoteStartEffect } {
  if (expiresAt !== null && Number.isFinite(expiresAt) && expiresAt > now) {
    return { state: { expiresAt }, effect: null };
  }
  return {
    state: { expiresAt: null },
    effect: expiresAt !== null ? 'cleared-stale' : null,
  };
}

export interface RemoteStartAvailabilityInput {
  /** 链路状态。取 `CarLink` 的 `LinkState`：'idle' | 'connecting' | 'online' | 'offline'，只有 'online' 可下发。 */
  link: string;
  /** 车辆状态是否已同步（未同步时不知道 remote_start_status，无从判定与展示）。 */
  statusSynced: boolean;
  /** 账号对该车的远程控制权限；`false` 明确无权限，undefined 视为不限制。 */
  permissionsRemoteControl?: boolean;
}

/**
 * 远程启动入口是否可用，按固定优先级给出唯一原因：
 * 离线 → 状态未同步 → 无远程控制权限 → 可用。
 */
export function remoteStartAvailability(input: RemoteStartAvailabilityInput): {
  available: boolean;
  reason: RemoteStartUnavailableReason | null;
} {
  if (input.link !== 'online') return { available: false, reason: 'offline' };
  if (!input.statusSynced) return { available: false, reason: 'unsynced' };
  if (input.permissionsRemoteControl === false) return { available: false, reason: 'no-permission' };
  return { available: true, reason: null };
}

/** 不可用原因对应的用户可见文案；可用时为空串。 */
export function availabilityMessage(reason: RemoteStartUnavailableReason | null): string {
  switch (reason) {
    case 'offline':
      return '车辆离线，暂不可用';
    case 'unsynced':
      return '车辆状态未同步，请稍后重试';
    case 'no-permission':
      return '当前账号无远程控制权限';
    default:
      return '';
  }
}
