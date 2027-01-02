/**
 * 标准 5 段 Cron 纯函数实现（Issue #70）。
 *
 * 零第三方依赖：语义严格对齐 `packages/protocol/src/schedule-cron-vectors.json`：
 * - 5 段：minute hour dom month dow（0/7 均映射周日）；
 * - 支持 `*`、数字、`,` 列表、`-` 范围、`/` 正整数步长（左侧仅 `*` 或 `a-b`）；
 * - DOM / DOW 原始字段均非 `*` 时采用标准 Vixie OR 并集；
 * - 校验顺序与错误码严格复用 `SCHEDULE_CRON_ERROR_CODES`；
 * - 本地墙钟 → 瞬时严格对齐 `java.time.LocalDateTime.atZone`：
 *   春季缺口顺延 gap 时长、秋季重叠只取首次出现、严格 `> afterMillis`、8 年上限。
 */
import {
  SCHEDULE_CRON_ERROR_CODES,
  type ScheduleCronErrorCode,
} from '@xpeng/protocol/src/schedule-contracts.ts';

export { SCHEDULE_CRON_ERROR_CODES };
export type { ScheduleCronErrorCode } from '@xpeng/protocol/src/schedule-contracts.ts';

export interface ParsedCronExpression {
  minute: number[];
  hour: number[];
  dom: number[];
  month: number[];
  dow: number[];
  /** DOM 原始字段文本是否不是恰好 `*`（`*` + `/1` 也视为受限）。 */
  domRestricted: boolean;
  /** DOW 原始字段文本是否不是恰好 `*`（`*` + `/1` 也视为受限）。 */
  dowRestricted: boolean;
  /** 规范化后的 5 段表达式（单空格分隔）。 */
  normalized: string;
}

export type CronParseSuccess = ParsedCronExpression & {
  ok: true;
  ast: ParsedCronExpression;
};

export type CronParseFailure = {
  ok: false;
  code: ScheduleCronErrorCode;
  message: string;
};

export type CronParseResult = CronParseSuccess | CronParseFailure;

const FIELD_DEFS = [
  { key: 'minute', label: '分钟', min: 0, max: 59 },
  { key: 'hour', label: '小时', min: 0, max: 23 },
  { key: 'dom', label: '日', min: 1, max: 31 },
  { key: 'month', label: '月', min: 1, max: 12 },
  { key: 'dow', label: '周', min: 0, max: 7 },
] as const;

type FieldKey = (typeof FIELD_DEFS)[number]['key'];

const ERROR_MESSAGES: Record<ScheduleCronErrorCode, string> = {
  E_CRON_FIELD_COUNT: 'Cron 表达式必须为 5 段（分 时 日 月 周）',
  E_CRON_OUT_OF_RANGE: 'Cron 字段数值超出允许范围',
  E_CRON_RANGE_ORDER: 'Cron 范围起点不能大于终点',
  E_CRON_STEP_INVALID: 'Cron 步长必须为正整数，且左侧只能是 * 或 a-b 范围',
  E_CRON_SYNTAX: 'Cron 表达式语法非法（不支持名称、?、L、W、#、@ 宏）',
  E_CRON_NO_OCCURRENCE: 'Cron 表达式在 8 年内没有可触发时刻',
};

function failure(code: ScheduleCronErrorCode, detail?: string): CronParseFailure {
  const base = ERROR_MESSAGES[code];
  return {
    ok: false,
    code,
    message: detail ? `${base}：${detail}` : base,
  };
}

function parseFieldValues(
  rawField: string,
  field: (typeof FIELD_DEFS)[number],
): { values: number[]; error?: CronParseFailure } {
  const items = rawField.split(',');
  const values = new Set<number>();
  const add = (value: number) => {
    values.add(field.key === 'dow' ? value % 7 : value);
  };

  for (const item of items) {
    if (!item) {
      return { values: [], error: failure('E_CRON_SYNTAX', `${field.label}字段存在空列表项`) };
    }
    if (item.includes('/')) {
      const slash = item.indexOf('/');
      const left = item.slice(0, slash);
      const stepText = item.slice(slash + 1);
      if (!/^\d+$/.test(stepText) || Number(stepText) <= 0) {
        return {
          values: [],
          error: failure('E_CRON_STEP_INVALID', `${field.label}字段步长 "${stepText}" 非法`),
        };
      }
      if (left !== '*' && !/^\d+-\d+$/.test(left)) {
        return {
          values: [],
          error: failure('E_CRON_STEP_INVALID', `${field.label}字段步长左侧 "${left}" 非法`),
        };
      }
      const step = Number(stepText);
      let start: number;
      let end: number;
      if (left === '*') {
        start = field.min;
        end = field.max;
      } else {
        const [aText, bText] = left.split('-');
        start = Number(aText);
        end = Number(bText);
        if (
          !Number.isInteger(start) ||
          !Number.isInteger(end) ||
          start < field.min ||
          start > field.max ||
          end < field.min ||
          end > field.max
        ) {
          return {
            values: [],
            error: failure('E_CRON_OUT_OF_RANGE', `${field.label}字段 ${left} 超出范围`),
          };
        }
        if (start > end) {
          return {
            values: [],
            error: failure('E_CRON_RANGE_ORDER', `${field.label}字段范围 ${left} 起点大于终点`),
          };
        }
      }
      for (let value = start; value <= end; value += step) add(value);
      continue;
    }

    if (item === '*') {
      for (let value = field.min; value <= field.max; value += 1) add(value);
      continue;
    }
    if (/^\d+$/.test(item)) {
      const value = Number(item);
      if (value < field.min || value > field.max) {
        return {
          values: [],
          error: failure('E_CRON_OUT_OF_RANGE', `${field.label}字段 ${item} 超出范围`),
        };
      }
      add(value);
      continue;
    }
    if (/^\d+-\d+$/.test(item)) {
      const [aText, bText] = item.split('-');
      const a = Number(aText);
      const b = Number(bText);
      if (a < field.min || a > field.max || b < field.min || b > field.max) {
        return {
          values: [],
          error: failure('E_CRON_OUT_OF_RANGE', `${field.label}字段 ${item} 超出范围`),
        };
      }
      if (a > b) {
        return {
          values: [],
          error: failure('E_CRON_RANGE_ORDER', `${field.label}字段范围 ${item} 起点大于终点`),
        };
      }
      for (let value = a; value <= b; value += 1) add(value);
      continue;
    }
    return {
      values: [],
      error: failure('E_CRON_SYNTAX', `${field.label}字段包含不支持的语法 "${item}"`),
    };
  }

  return { values: [...values].sort((a, b) => a - b) };
}

function daysInMonth(year: number, month: number): number {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

function dayMatchesAst(
  ast: Pick<ParsedCronExpression, 'dom' | 'dow' | 'domRestricted' | 'dowRestricted'>,
  year: number,
  month: number,
  day: number,
): boolean {
  const domMatch = ast.dom.includes(day);
  const dow = new Date(Date.UTC(year, month - 1, day)).getUTCDay();
  const dowMatch = ast.dow.includes(dow);
  if (ast.domRestricted && ast.dowRestricted) return domMatch || dowMatch;
  if (ast.domRestricted) return domMatch;
  if (ast.dowRestricted) return dowMatch;
  return true;
}

function hasAnyDateOccurrence(
  ast: Pick<ParsedCronExpression, 'month' | 'dom' | 'dow' | 'domRestricted' | 'dowRestricted'>,
  startYear: number,
  startMonth: number,
  startDay: number,
): boolean {
  let year = startYear;
  let month = startMonth;
  let day = startDay;
  const limitYear = startYear + 8;
  while (year < limitYear || (year === limitYear && month === startMonth && day <= startDay)) {
    if (ast.month.includes(month) && dayMatchesAst(ast, year, month, day)) return true;
    day += 1;
    if (day > daysInMonth(year, month)) {
      day = 1;
      month += 1;
      if (month > 12) {
        month = 1;
        year += 1;
      }
    }
  }
  return false;
}

/**
 * 解析并校验 5 段 Cron 表达式。
 * 成功返回结构化 AST（同时提供 `ast` 与顶层字段），失败返回统一错误码与中文提示。
 */
export function parseCronExpression(expr: string): CronParseResult {
  if (typeof expr !== 'string') {
    return failure('E_CRON_FIELD_COUNT');
  }
  const trimmed = expr.trim();
  if (!trimmed) return failure('E_CRON_FIELD_COUNT');
  if (trimmed.startsWith('@')) {
    return failure('E_CRON_SYNTAX', '不支持 @daily 等宏');
  }
  const rawFields = trimmed.split(/\s+/);
  if (rawFields.length !== 5) {
    return failure('E_CRON_FIELD_COUNT', `当前为 ${rawFields.length} 段`);
  }

  const parsedFields: Record<FieldKey, number[]> = {
    minute: [],
    hour: [],
    dom: [],
    month: [],
    dow: [],
  };
  for (let i = 0; i < FIELD_DEFS.length; i += 1) {
    const def = FIELD_DEFS[i]!;
    const result = parseFieldValues(rawFields[i]!, def);
    if (result.error) return result.error;
    parsedFields[def.key] = result.values;
  }

  const ast: ParsedCronExpression = {
    minute: parsedFields.minute,
    hour: parsedFields.hour,
    dom: parsedFields.dom,
    month: parsedFields.month,
    dow: parsedFields.dow,
    domRestricted: rawFields[2] !== '*',
    dowRestricted: rawFields[4] !== '*',
    normalized: rawFields.join(' '),
  };

  if (!hasAnyDateOccurrence(ast, 2026, 1, 1)) {
    return failure('E_CRON_NO_OCCURRENCE');
  }

  return { ok: true, ast, ...ast };
}

// ── 时区与本地墙钟 → 瞬时 ──────────────────────────────────────────────────

interface ZonedParts {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
}

interface CronTimeOps {
  getZonedParts(instantMs: number): ZonedParts;
  wallToInstant(year: number, month: number, day: number, hour: number, minute: number): number;
  stableDayOffset(year: number, month: number, day: number): number | null;
}

const formatterCache = new Map<string, Intl.DateTimeFormat>();

function getFormatter(timeZone: string): Intl.DateTimeFormat {
  let formatter = formatterCache.get(timeZone);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat('en-US', {
      timeZone,
      calendar: 'gregory',
      numberingSystem: 'latn',
      hourCycle: 'h23',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    });
    formatterCache.set(timeZone, formatter);
  }
  return formatter;
}

function resolveDefaultTimeZone(): string {
  const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
  if (!tz) throw new Error('Intl timeZone unavailable');
  return tz;
}

function getZonedPartsWithFormatter(instantMs: number, formatter: Intl.DateTimeFormat): ZonedParts {
  const parts = formatter.formatToParts(new Date(instantMs));
  let year = 1970;
  let month = 1;
  let day = 1;
  let hour = 0;
  let minute = 0;
  let second = 0;
  for (const part of parts) {
    if (part.type === 'year') year = Number(part.value);
    else if (part.type === 'month') month = Number(part.value);
    else if (part.type === 'day') day = Number(part.value);
    else if (part.type === 'hour') hour = Number(part.value) % 24;
    else if (part.type === 'minute') minute = Number(part.value);
    else if (part.type === 'second') second = Number(part.value);
  }
  return { year, month, day, hour, minute, second };
}

function getZonedParts(instantMs: number, timeZone: string): ZonedParts {
  return getZonedPartsWithFormatter(instantMs, getFormatter(timeZone));
}

function getOffsetMs(instantMs: number, timeZone: string): number {
  const p = getZonedParts(instantMs, timeZone);
  const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
  const wholeSecond = Math.floor(instantMs / 1000) * 1000;
  return asUtc - wholeSecond;
}

/**
 * 本地墙钟 → UTC 瞬时，严格对齐 `java.time.LocalDateTime.atZone`：
 * - 正常：唯一瞬时；
 * - 春季 gap：使用跃迁前 offset 计算，等价于顺延 gap 时长；
 * - 秋季 overlap：取较早瞬时（首次出现）。
 */
function localWallToInstant(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  timeZone: string,
): number {
  const naive = Date.UTC(year, month - 1, day, hour, minute, 0, 0);
  const probeSpan = 36 * 3600_000;
  const offsetBefore = getOffsetMs(naive - probeSpan, timeZone);
  const offsetAfter = getOffsetMs(naive + probeSpan, timeZone);
  const offsets = offsetBefore === offsetAfter ? [offsetBefore] : [offsetBefore, offsetAfter];
  const matches: number[] = [];
  for (const offset of offsets) {
    const candidate = naive - offset;
    const p = getZonedParts(candidate, timeZone);
    if (
      p.year === year &&
      p.month === month &&
      p.day === day &&
      p.hour === hour &&
      p.minute === minute
    ) {
      matches.push(candidate);
    }
  }
  if (matches.length > 0) {
    // 秋季重叠：较早瞬时即首次出现（较早 offset）。
    return Math.min(...matches);
  }
  // 春季缺口：偏移前 offset 为较小值（跳变后 offset 更大），得到顺延 gap 后的瞬时。
  const gapOffset = Math.min(offsetBefore, offsetAfter);
  return naive - gapOffset;
}

function nextOccurrenceFromAst(
  ast: ParsedCronExpression,
  afterMillis: number,
  ops: CronTimeOps,
): number | null {
  if (!Number.isFinite(afterMillis)) return null;
  const localAfter = ops.getZonedParts(afterMillis);
  const startYear = localAfter.year;
  const startMonth = localAfter.month;
  const startDay = localAfter.day;
  const limitYear = startYear + 8;
  // 8 年上限：若起点是 2/29，则上限收敛到 2/28。
  const limitMonth = startMonth;
  const limitDay = startMonth === 2 && startDay === 29 ? 28 : startDay;

  let year = startYear;
  let month = startMonth;
  let day = startDay;
  const seen = new Set<number>();
  let cachedDayKey = '';
  let cachedDayOffset: number | null = null;

  while (
    year < limitYear ||
    (year === limitYear && (month < limitMonth || (month === limitMonth && day <= limitDay)))
  ) {
    if (
      ast.month.includes(month) &&
      dayMatchesAst(ast, year, month, day)
    ) {
      const dayKey = `${year}-${month}-${day}`;
      if (dayKey !== cachedDayKey) {
        cachedDayKey = dayKey;
        cachedDayOffset = ops.stableDayOffset(year, month, day);
      }
      for (const hour of ast.hour) {
        for (const minute of ast.minute) {
          const naive = Date.UTC(year, month - 1, day, hour, minute);
          // O(1) 快剪：兼容全球 ±14h 时区与春季 DST 缺口，跳过不可能 > afterMillis 的本地墙钟。
          if (naive < afterMillis - 18 * 3600_000) continue;
          // 当日无时区偏移跳变时直接按固定偏移计算，避免 Hermes Intl 每候选调用 formatToParts。
          const instant =
            cachedDayOffset !== null
              ? naive - cachedDayOffset
              : ops.wallToInstant(year, month, day, hour, minute);
          if (instant <= afterMillis) continue;
          if (seen.has(instant)) continue;
          seen.add(instant);
          return instant;
        }
      }
    }
    day += 1;
    if (day > daysInMonth(year, month)) {
      day = 1;
      month += 1;
      if (month > 12) {
        month = 1;
        year += 1;
      }
    }
  }
  return null;
}

function createIntlOps(timeZone: string): CronTimeOps {
  const formatter = getFormatter(timeZone);
  return {
    getZonedParts: (instantMs) => getZonedPartsWithFormatter(instantMs, formatter),
    wallToInstant: (year, month, day, hour, minute) =>
      localWallToInstant(year, month, day, hour, minute, timeZone),
    stableDayOffset: (year, month, day) => {
      const dayStart = Date.UTC(year, month - 1, day, 0, 0, 0);
      const dayEnd = Date.UTC(year, month - 1, day, 23, 59, 0);
      const offsetBefore = getOffsetMs(dayStart - 18 * 3600_000, timeZone);
      const offsetAfter = getOffsetMs(dayEnd + 18 * 3600_000, timeZone);
      return offsetBefore === offsetAfter ? offsetBefore : null;
    },
  };
}

const LOCAL_DATE_OPS: CronTimeOps = {
  getZonedParts(instantMs: number): ZonedParts {
    const d = new Date(instantMs);
    return {
      year: d.getFullYear(),
      month: d.getMonth() + 1,
      day: d.getDate(),
      hour: d.getHours(),
      minute: d.getMinutes(),
      second: d.getSeconds(),
    };
  },
  wallToInstant(year: number, month: number, day: number, hour: number, minute: number): number {
    return new Date(year, month - 1, day, hour, minute, 0, 0).getTime();
  },
  stableDayOffset(year: number, month: number, day: number): number | null {
    const startOffset = -new Date(year, month - 1, day, 0, 0, 0).getTimezoneOffset() * 60000;
    const endOffset = -new Date(year, month - 1, day, 23, 59, 0).getTimezoneOffset() * 60000;
    return startOffset === endOffset ? startOffset : null;
  },
};

function runWithCronOps<T>(
  timeZone: string | undefined,
  run: (ops: CronTimeOps) => T,
  onError: () => T,
): T {
  if (timeZone) {
    try {
      return run(createIntlOps(timeZone));
    } catch {
      return onError();
    }
  }
  try {
    return run(createIntlOps(resolveDefaultTimeZone()));
  } catch {
    try {
      return run(LOCAL_DATE_OPS);
    } catch {
      return onError();
    }
  }
}

/**
 * 下一次触发时刻（严格大于 `afterMillis`）；非法表达式或 8 年内无触发返回 null。
 */
export function nextCronTriggerAt(
  expr: string,
  afterMillis: number,
  timeZone?: string,
): number | null {
  const parsed = parseCronExpression(expr);
  if (!parsed.ok) return null;
  return runWithCronOps(
    timeZone,
    (ops) => nextOccurrenceFromAst(parsed.ast, afterMillis, ops),
    () => null,
  );
}

/** 最近 `count` 次触发时刻（用于编辑器最近 3 次预览）。 */
export function getNextCronOccurrences(
  expr: string,
  afterMillis: number,
  count: number,
  timeZone?: string,
): number[] {
  if (!Number.isFinite(afterMillis) || !Number.isFinite(count) || count <= 0) return [];
  const parsed = parseCronExpression(expr);
  if (!parsed.ok) return [];
  const total = Math.min(10, Math.floor(count));
  return runWithCronOps(
    timeZone,
    (ops) => {
      const out: number[] = [];
      let cursor = afterMillis;
      for (let i = 0; i < total; i += 1) {
        const next = nextOccurrenceFromAst(parsed.ast, cursor, ops);
        if (next === null) break;
        out.push(next);
        cursor = next;
      }
      return out;
    },
    () => [],
  );
}

// ── 中文人话描述与快捷示例 ─────────────────────────────────────────────────

const WEEKDAY_NAMES = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'] as const;

function pad2(value: number): string {
  return String(value).padStart(2, '0');
}

function timeLabel(hour: number, minute: number): string {
  return `${pad2(hour)}:${pad2(minute)}`;
}

function formatTimes(minutes: number[], hours: number[]): string {
  const times: string[] = [];
  for (const hour of hours) {
    for (const minute of minutes) {
      times.push(timeLabel(hour, minute));
      if (times.length > 8) break;
    }
    if (times.length > 8) break;
  }
  if (times.length === 0) return '';
  return times.length > 8 ? `${times.slice(0, 8).join('、')} 等` : times.join('、');
}

function describeDow(dow: number[]): string {
  const days = [...new Set(dow)].sort((a, b) => a - b);
  if (days.length === 7) return '每天';
  if (days.length === 5 && [1, 2, 3, 4, 5].every((d) => days.includes(d))) return '工作日';
  if (days.length === 2 && days.includes(0) && days.includes(6)) return '周末';
  if (days.length === 1) return `每${WEEKDAY_NAMES[days[0]!]}`;
  return `每${days.map((d) => WEEKDAY_NAMES[d]).join('、')}`;
}

function describeDom(dom: number[]): string {
  const days = [...new Set(dom)].sort((a, b) => a - b);
  if (days.length === 31) return '每天';
  return `每月 ${days.join('、')} 日`;
}

function describeMonths(month: number[]): string {
  const months = [...new Set(month)].sort((a, b) => a - b);
  if (months.length === 12) return '';
  return `${months.join('、')} 月`;
}

/**
 * 生成简洁准确的中文 Cron 人话描述；非法表达式返回明确提示。
 */
export function describeCronExpression(expr: string): string {
  const parsed = parseCronExpression(expr);
  if (!parsed.ok) return `无效的 Cron 表达式（${parsed.message}）`;
  const ast = parsed.ast;
  const rawFields = ast.normalized.split(/\s+/);
  const [rawMinute, rawHour, rawDom, rawMonth, rawDow] = rawFields as [
    string,
    string,
    string,
    string,
    string,
  ];

  const minuteStep = /^\*\/(\d+)$/.exec(rawMinute);
  if (
    minuteStep &&
    rawHour === '*' &&
    rawDom === '*' &&
    rawMonth === '*' &&
    rawDow === '*'
  ) {
    return `每 ${Number(minuteStep[1])} 分钟`;
  }

  if (
    rawMinute === '*' &&
    rawHour === '*' &&
    rawDom === '*' &&
    rawMonth === '*' &&
    rawDow === '*'
  ) {
    return '每分钟';
  }

  if (
    ast.minute.length === 1 &&
    /^\*\/(\d+)$/.test(rawHour) &&
    rawDom === '*' &&
    rawMonth === '*' &&
    rawDow === '*'
  ) {
    const hourStep = /^\*\/(\d+)$/.exec(rawHour)!;
    const step = Number(hourStep[1]);
    const minute = ast.minute[0]!;
    return minute === 0 ? `每 ${step} 小时整点` : `每 ${step} 小时第 ${minute} 分`;
  }

  if (rawMinute === '0' && rawHour === '*' && rawDom === '*' && rawMonth === '*' && rawDow === '*') {
    return '每小时整点';
  }
  if (ast.minute.length === 1 && rawHour === '*' && rawDom === '*' && rawMonth === '*' && rawDow === '*') {
    return `每小时第 ${ast.minute[0]} 分`;
  }

  const time = formatTimes(ast.minute, ast.hour);
  const monthText = describeMonths(ast.month);

  if (!ast.domRestricted && !ast.dowRestricted) {
    if (!monthText) return `每天 ${time}`;
    return `每年 ${monthText} 每天 ${time}`;
  }

  if (!ast.domRestricted && ast.dowRestricted) {
    const dowText = describeDow(ast.dow);
    if (!monthText) return `${dowText} ${time}`;
    return `每年 ${monthText} ${dowText} ${time}`;
  }

  if (ast.domRestricted && !ast.dowRestricted) {
    const domText = describeDom(ast.dom);
    if (domText === '每天') {
      return monthText ? `每年 ${monthText} 每天 ${time}` : `每天 ${time}`;
    }
    if (!monthText) return `${domText} ${time}`;
    const months = [...new Set(ast.month)].sort((a, b) => a - b);
    const days = [...new Set(ast.dom)].sort((a, b) => a - b);
    return `每年 ${months.join('、')} 月 ${days.join('、')} 日 ${time}`;
  }

  // DOM 与 DOW 均受限：标准 Vixie OR 并集。
  const domText = describeDom(ast.dom);
  const dowText = describeDow(ast.dow);
  if (monthText) {
    return `每年 ${monthText} 的 ${domText}或${dowText} ${time}`;
  }
  return `${domText}或${dowText} ${time}`;
}

export interface CronPreset {
  id: string;
  label: string;
  expr: string;
  description: string;
}

/** 常用快捷示例（全部合法且可直接预览最近 3 次触发时刻）。 */
export const CRON_PRESETS: readonly CronPreset[] = [
  {
    id: 'workdays-0700',
    label: '工作日 07:00',
    expr: '0 7 * * 1-5',
    description: '工作日 07:00',
  },
  {
    id: 'daily-2230',
    label: '每天 22:30',
    expr: '30 22 * * *',
    description: '每天 22:30',
  },
  {
    id: 'weekends-2300',
    label: '周末 23:00',
    expr: '0 23 * * 0,6',
    description: '周末 23:00',
  },
  {
    id: 'every-15-minutes',
    label: '每 15 分钟',
    expr: '*/15 * * * *',
    description: '每 15 分钟',
  },
  {
    id: 'monthly-first-0800',
    label: '每月 1 日 08:00',
    expr: '0 8 1 * *',
    description: '每月 1 日 08:00',
  },
  {
    id: 'weekly-monday-0900',
    label: '每周一 09:00',
    expr: '0 9 * * 1',
    description: '每周一 09:00',
  },
];
