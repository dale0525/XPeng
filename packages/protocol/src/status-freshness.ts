/**
 * 车端状态推送的新鲜度判定。
 *
 * 抽在这里（而不是留在 `apps/mobile/src/core/car.ts`）是因为 car.ts 顶层 import 了
 * React Native——node 下无法加载，规则就没法测。这里只依赖纯数据。
 *
 * 实测（2026-11-14，PILE_DIAG 日志）一次 st=19 查询后的到达顺序：
 *
 *     01:59:59.398  match=true   ttcc=0    查询回执（结束充电后的正确值）
 *     02:00:00.417  match=false  ttcc=0    推送，仍正确
 *     02:00:02.587  match=false  ttcc=331  **3.19 s 后旧快照，把界面盖回「充电中」**
 *
 * 旧快照的 `msg_id` 与更早那次查询的完全一致，是**重放**——下行报文没有时间戳，
 * 无法比较新旧，但同一个 msg_id 再出现一次就明确是旧报文。因此：
 *
 *  1. 查询回执永远采纳（它是权威快照）；
 *  2. 回执到达后开一个窗口，窗口内的推送不采纳（挡住紧跟着的迟到快照）；
 *  3. 同一个 msg_id 只采纳一次（挡住重放，窗口足够长时才生效）。
 *
 * 记录 msg_id 会累积，超过上限就整体清空——这是去重不是历史，丢旧的无妨。
 */
/** 去重集合的上限；超过就整体清空。 */
export const SEEN_PUSH_LIMIT = 64;
/** 查询回执之后忽略非回执推送的窗口长度（毫秒）；实测迟到快照在 3.19 s 后到。 */
export const IPUSH_WINDOW_MS = 6000;

/**
 * 状态帧 `msg_content` 的顶层状态域键（实测 st=19 的 `instant` / `interval` /
 * `digital_vehicle`）。非状态下行（st=12 等车控回执）不含这些键，也没有 `instant`。
 */
export const STATUS_DOMAIN_KEYS = ['instant', 'interval', 'digital_vehicle'] as const;

/** 状态查询通道的 service_type（与 `commands.ts` 的 `READ_STATUS.serviceType` 同值）。 */
export const STATUS_SERVICE_TYPE = 19;

/**
 * 下行报文是否属于「状态帧」。
 *
 * 判据（任一成立）：`service_type === 19`（状态查询/推送通道）或 `msg_content` 顶层带
 * 状态域键（`instant` / `interval` / `digital_vehicle`）。
 *
 * 为什么必须区分：`handleDownlink` 处理订阅主题上的全部下行，车控回执（st=12 等）本来
 * 就不带 `instant`——把「收到一条车控回执」记成 `statusdrop reason=no-instant` 等于
 * 在健康车的体检报告里伪造「状态被丢弃」。只有状态帧才允许记 statusdrop。
 */
export function isStatusFrame(input: { serviceType?: unknown; content?: unknown }): boolean {
  // 与 `numericToken` 同口径：数字串 `'19'` 也算状态帧；但 `null` / `''` / `undefined`
  // 必须先排除（`Number(null) === 0`、`Number('') === 0` 否则会被误当数字）。
  const raw = input?.serviceType;
  if (raw !== null && raw !== undefined && raw !== '') {
    const st = typeof raw === 'number' ? raw : Number(raw);
    if (st === STATUS_SERVICE_TYPE) return true;
  }
  const content = input?.content;
  if (!content || typeof content !== 'object' || Array.isArray(content)) return false;
  const record = content as Record<string, unknown>;
  return STATUS_DOMAIN_KEYS.some((key) => Object.prototype.hasOwnProperty.call(record, key));
}

/** 推送被拒的原因（体检报告要能回答「状态为什么没到」）。 */
export type PushRejectReason = 'in-flight' | 'ignore-window' | 'replay';

export interface PushVerdict {
  accepted: boolean;
  /** 仅在 `accepted === false` 时出现。 */
  reason?: PushRejectReason;
}

export interface AcceptPushArgs {
  isReply: boolean;
  msgId: string;
  now: number;
  ignoreUntil: number;
  seen: Set<string>;
  /**
   * 主动 st=19 查询在途时，非回执推送很可能是「查询前旧快照」，应整体丢弃。
   * 必须短路在写 `seen` **之前**返回 false：否则这些被拦截的 msg_id 会提前
   * 进去重集，回执后同一 msg_id 的真快照反而被当成重放而丢掉。
   */
  statusQueryInFlight?: boolean;
}

/**
 * 与 `acceptPush` 同一套判定，但把「为什么没采纳」一并返回，供诊断行记录。
 * 布尔入口 `acceptPush` 保留给既有调用方与单测，行为完全不变。
 */
export function acceptPushVerdict(args: AcceptPushArgs): PushVerdict {
  const { isReply, msgId, now, ignoreUntil, seen, statusQueryInFlight } = args;
  if (isReply) return { accepted: true };
  if (statusQueryInFlight) return { accepted: false, reason: 'in-flight' };
  if (now < ignoreUntil) return { accepted: false, reason: 'ignore-window' };
  if (msgId && seen.has(msgId)) return { accepted: false, reason: 'replay' };
  if (msgId) {
    if (seen.size >= SEEN_PUSH_LIMIT) seen.clear();
    seen.add(msgId);
  }
  return { accepted: true };
}

export function acceptPush(args: AcceptPushArgs): boolean {
  return acceptPushVerdict(args).accepted;
}



/**
 * st=19 查询的回执是否**终结**这次等待。
 *
 * 车端对一次查询回两段，`msg_ref` 相同（实测 `work/live/p2-probe.jsonl:1-2`）：
 *
 *     0.942s  code=200 只有 digital_vehicle、**无 instant**    ← 受理确认，不是结果
 *     1.110s  code=200 带 instant/interval                   ← 真正的完整快照
 *
 * 第一段就删掉 pending 的话，0.17–0.42 s 后到达的第二段永远配不上，续期每 30 s
 * 必失败一次（2026-11-30 全天 1117 次 `readStatus returned null`）。所以判据不是
 * 「收到回执」，而是「收到带 instant 的回执」。
 *
 * 放这里而非 car.ts：car.ts 顶层 import 了 React Native，node 下无法加载，规则没法测。
 */
export function statusReplySettles(input: {
  ok: boolean;
  /** 回执的 msg_content；缺 instant 即受理确认帧。 */
  echo: { instant?: unknown } | null | undefined;
}): boolean {
  if (!input.ok) return true;
  if (!input.echo) return true;
  return input.echo.instant !== undefined;
}
