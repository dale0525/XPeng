/**
 * 自动化事件历史 JS 桥（Issue #74 / T1，`eventHistory.v1`）。
 *
 * 原生 `AutomationEventHistoryStore` 是唯一同步写入者；本模块只负责构造/校验
 * `ScheduleEventHistoryEntry` 并委托 `native-schedule.ts` 的 T0 预留原生调用，
 * 不维护第二份内存副本，也不直接读写存储。
 */
import {
  SCHEDULE_EVENT_HISTORY_SCHEMA,
  SCHEDULE_TRIGGER_SOURCES,
  type ScheduleEventHistoryCursor,
  type ScheduleEventHistoryEntry,
  type ScheduleEventHistoryPage,
  type ScheduleEventHistoryQuery,
  type ScheduleTriggerSource,
} from '@xpeng/protocol/src/schedule-contracts.ts';
import {
  appendEventHistory as appendNativeEventHistory,
  clearEventHistory as clearNativeEventHistory,
  generateSecureToken,
  getEventHistoryCursor as getNativeEventHistoryCursor,
  listEventHistory as listNativeEventHistory,
  readEventHistory as readNativeEventHistory,
  setEventHistoryCursor as setNativeEventHistoryCursor,
} from './native-schedule.ts';

export {
  appendNativeEventHistory as appendEventHistory,
  clearNativeEventHistory as clearEventHistory,
  getNativeEventHistoryCursor as getEventHistoryCursor,
  listNativeEventHistory as listEventHistory,
  readNativeEventHistory as readEventHistory,
  setNativeEventHistoryCursor as setEventHistoryCursor,
};

/** 兼容别名：构造 eventHistory.v1 记录。 */
export const buildEventHistoryEntry = buildScheduleEventHistoryEntry;

export interface ScheduleEventInput {
  source: ScheduleTriggerSource;
  type: string;
  occurredAt?: number;
  eventId?: string;
  payload?: Record<string, unknown>;
}

let fallbackEventSeq = 0;

function nextEventId(): string {
  try {
    return `evt_${generateSecureToken()}`;
  } catch {
    fallbackEventSeq += 1;
    return `evt_${Date.now().toString(36)}_${fallbackEventSeq.toString(36)}`;
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isValidSource(value: unknown): value is ScheduleTriggerSource {
  return (
    typeof value === 'string' &&
    (SCHEDULE_TRIGGER_SOURCES as readonly string[]).includes(value)
  );
}

/** 从业务事件输入构造 `eventHistory.v1` 记录；非法入参返回 null。 */
export function buildScheduleEventHistoryEntry(
  input: ScheduleEventInput | null | undefined,
): ScheduleEventHistoryEntry | null {
  if (!isPlainObject(input)) return null;
  const source = input.source;
  if (!isValidSource(source)) return null;
  const type = typeof input.type === 'string' ? input.type.trim() : '';
  if (!type) return null;
  let occurredAt: number;
  if (input.occurredAt === undefined) {
    occurredAt = Date.now();
  } else if (
    typeof input.occurredAt === 'number' &&
    Number.isFinite(input.occurredAt) &&
    input.occurredAt >= 0
  ) {
    occurredAt = input.occurredAt;
  } else {
    return null;
  }
  const eventId =
    typeof input.eventId === 'string' && input.eventId.trim()
      ? input.eventId.trim()
      : nextEventId();
  const payload = isPlainObject(input.payload) ? input.payload : {};
  return {
    schemaVersion: SCHEDULE_EVENT_HISTORY_SCHEMA,
    eventId,
    source,
    type,
    occurredAt,
    payload,
  };
}

/** 构造并追加一条事件历史；原生缺失/入参非法安全返回 false。 */
export async function appendScheduleEvent(
  input: ScheduleEventInput | null | undefined,
): Promise<boolean> {
  const entry = buildScheduleEventHistoryEntry(input);
  if (!entry) return false;
  return appendNativeEventHistory(entry);
}

/** 追加一条已构造好的事件历史记录（校验 schema 后委托原生）。 */
export async function appendScheduleEventHistoryEntry(
  entry: ScheduleEventHistoryEntry | null | undefined,
): Promise<boolean> {
  if (!isPlainObject(entry)) return false;
  if (
    entry.schemaVersion !== undefined &&
    entry.schemaVersion !== SCHEDULE_EVENT_HISTORY_SCHEMA
  ) {
    return false;
  }
  return appendNativeEventHistory(entry);
}

/** 语义别名：记录一条自动化事件。 */
export const recordScheduleEvent = appendScheduleEvent;
export const appendEventHistoryEntry = appendScheduleEventHistoryEntry;
export const queryScheduleEvents = listScheduleEvents;
export const clearScheduleEventHistory = clearScheduleEvents;

/** 分页读取事件历史；委托原生，缺失时返回空页。 */
export async function listScheduleEvents(
  query: ScheduleEventHistoryQuery = {},
): Promise<ScheduleEventHistoryPage> {
  return listNativeEventHistory(query);
}

/** 按 eventId 读取单条事件历史。 */
export async function readScheduleEvent(
  eventId: string,
): Promise<ScheduleEventHistoryEntry | null> {
  return readNativeEventHistory(eventId);
}

/** 读取持久化事件历史游标。 */
export async function getScheduleEventCursor(): Promise<ScheduleEventHistoryCursor | null> {
  return getNativeEventHistoryCursor();
}

/** 写入/清空持久化事件历史游标（原生单调推进，不允许回退）。 */
export async function setScheduleEventCursor(
  cursor: ScheduleEventHistoryCursor | null,
): Promise<boolean> {
  return setNativeEventHistoryCursor(cursor);
}

/** 清空事件历史与游标。 */
export async function clearScheduleEvents(): Promise<boolean> {
  return clearNativeEventHistory();
}

/** 游标稳定排序比较：先 occurredAt 后 eventId。 */
export function compareScheduleEventCursors(
  left: ScheduleEventHistoryCursor,
  right: ScheduleEventHistoryCursor,
): number {
  if (left.occurredAt !== right.occurredAt) return left.occurredAt < right.occurredAt ? -1 : 1;
  if (left.eventId === right.eventId) return 0;
  return left.eventId < right.eventId ? -1 : 1;
}

/** 判断游标 `candidate` 是否严格位于 `current` 之后。 */
export function isScheduleEventCursorAfter(
  candidate: ScheduleEventHistoryCursor,
  current: ScheduleEventHistoryCursor,
): boolean {
  return compareScheduleEventCursors(candidate, current) > 0;
}

/** 由事件记录生成对应游标。 */
export function cursorForScheduleEvent(
  entry: Pick<ScheduleEventHistoryEntry, 'occurredAt' | 'eventId'>,
): ScheduleEventHistoryCursor {
  return { occurredAt: entry.occurredAt, eventId: entry.eventId };
}
