/**
 * 前置条件表达式求值器（Issue #76 / T2）。
 *
 * 复用 T0 `schedule-expr.ts` 的 Tier-A 已实证字段表、值类型与三值语义：
 * - 缺失/读取失败/隐私开关关闭 → `unknown`，整体按 fail-closed 视为不满足；
 * - `and` / `or` / `not` 使用 Kleene 三值逻辑（false 吸收 AND、true 吸收 OR、NOT unknown=unknown）；
 * - 仅按表达式实际引用的字段懒加载车况/天气/位置/Wi-Fi/手机快照，隐私硬门控与
 *   `schedule-guards.ts` 保持一致：`allowLocation=false` 不碰定位/天气，`allowWifi=false` 不读 SSID。
 */
import {
  normalizeAiPrivacySettings,
  type AiPrivacySettings,
} from '@xpeng/protocol/src/ai-contracts.ts';
import {
  SCHEDULE_TIER_A_CONDITION_FIELDS,
  validateConditionExprJson,
  type ConditionExpr,
  type ScheduleConditionField,
  type ScheduleConditionLeafExpr,
  type ScheduleConditionOperator,
  type ScheduleConditionValue,
} from '@xpeng/protocol/src/schedule-expr.ts';
import {
  gcj02ToWgs84,
  matchFrequentPlace,
  type FrequentPlaceLike,
} from '@xpeng/protocol/src/geo.ts';
import {
  getAppAndDeviceContext,
  getLocationContext,
  getWeatherContext,
  getWifiContext,
} from './ai/context-tools.ts';
import type {
  ScheduleGuardDeps,
  ScheduleGuardReport,
  ScheduleGuardSnapshotSummary,
  ScheduleGuardViolation,
} from './schedule-guards.ts';

export interface ScheduleConditionContext {
  fields: Partial<Record<ScheduleConditionField, unknown>>;
  reasons?: Partial<Record<ScheduleConditionField, string>>;
  warnings?: string[];
  snapshot?: Partial<ScheduleGuardSnapshotSummary>;
  /** 常用地点原始坐标来源可用性；仅在按原始坐标采集（非 matchedPlace 兜底）时写入。 */
  locationFavoriteSourceAvailability?: { parking: boolean; phone: boolean };
}

export interface ScheduleConditionCollectOptions {
  /** 仅收集这些字段；缺省由表达式推导。空数组表示不读取任何外部数据。 */
  fields?: readonly ScheduleConditionField[];
  now?: number;
}

export interface ScheduleConditionDeps extends ScheduleGuardDeps {}

export type ScheduleConditionTruth = 'true' | 'false' | 'unknown';

export interface ScheduleConditionViolation {
  code: string;
  field?: ScheduleConditionField;
  path: string;
  message: string;
  expected?: unknown;
  actual?: unknown;
  unknown?: boolean;
}

export interface ScheduleConditionEvaluationResult {
  ok: boolean;
  status: ScheduleConditionTruth | 'invalid';
  value: boolean | null;
  errorCode?: string;
  skippedReason?: string;
  evaluated: ScheduleConditionField[];
  unknownFields: ScheduleConditionField[];
  violations: ScheduleConditionViolation[];
  warnings: string[];
  snapshot: ScheduleGuardSnapshotSummary;
}

interface LeafEval {
  truth: ScheduleConditionTruth;
  violation?: ScheduleConditionViolation;
}

const FIELD_SPEC_MAP = new Map(
  SCHEDULE_TIER_A_CONDITION_FIELDS.map((spec) => [spec.field, spec] as const),
);

const VEHICLE_FIELDS: ReadonlySet<ScheduleConditionField> = new Set([
  'vehicle.locked',
  'vehicle.doorFrontLeftOpen',
  'vehicle.doorFrontRightOpen',
  'vehicle.doorRearLeftOpen',
  'vehicle.doorRearRightOpen',
  'vehicle.trunkOpen',
  'vehicle.sentryEnabled',
  'vehicle.abnormalVibration',
  'vehicle.remoteStartActive',
  'vehicle.batteryPercent',
  'vehicle.charging',
  'vehicle.scheduledCharging',
  'vehicle.online',
  'vehicle.pileConnected',
  'vehicle.tirePressureWarning',
  'vehicle.climateOn',
  'vehicle.climateAuto',
  'vehicle.defrostOn',
  'vehicle.rapidTempControlOn',
  'vehicle.highTempSterilizationOn',
]);

const WEATHER_FIELDS: ReadonlySet<ScheduleConditionField> = new Set([
  'weather.outsideTempC',
  'weather.apparentTempC',
  'weather.raining',
  'weather.snowing',
]);

const LOCATION_FIELDS: ReadonlySet<ScheduleConditionField> = new Set([
  'location.favoritePlace',
  'location.distanceToCarM',
]);

const PHONE_APP_FIELDS: ReadonlySet<ScheduleConditionField> = new Set([
  'phone.batteryPercent',
  'phone.charging',
  'phone.network',
]);

const EMPTY_SNAPSHOT: ScheduleGuardSnapshotSummary = {
  vehicleBatteryPercent: null,
  vehicleOnline: null,
  pileConnected: null,
  outsideTempC: null,
  apparentTempC: null,
  weatherText: null,
  precipitationProbabilityPercent: null,
  phoneBatteryPercent: null,
  phoneCharging: null,
  networkTransport: null,
  wifiConnected: null,
  matchedPlace: null,
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function finiteNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function finiteBoolean(value: unknown): boolean | null {
  return typeof value === 'boolean' ? value : null;
}

function nonEmptyString(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed ? trimmed : null;
}

function pathGet(source: unknown, path: readonly string[]): unknown {
  let cursor: unknown = source;
  for (const key of path) {
    if (!isRecord(cursor)) return undefined;
    cursor = cursor[key];
  }
  return cursor;
}

function numAt(source: unknown, path: readonly string[]): number | null {
  return finiteNumber(pathGet(source, path));
}

function strAt(source: unknown, path: readonly string[]): string | null {
  const value = pathGet(source, path);
  return typeof value === 'string' ? value : null;
}

function triAt(source: unknown, path: readonly string[]): boolean | null {
  const value = numAt(source, path);
  if (value === 0) return false;
  if (value === 1) return true;
  return null;
}

function chargeFromRemainingMinutes(minutes: number | null): boolean | null {
  if (minutes === null) return null;
  if (minutes > 0) return true;
  if (minutes === 0) return false;
  return null;
}

function formatValue(value: unknown): string {
  if (typeof value === 'string') return JSON.stringify(value);
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (Array.isArray(value)) return `[${value.map(formatValue).join(', ')}]`;
  if (isRecord(value)) {
    const name = typeof value.name === 'string' ? value.name : '';
    const source = typeof value.source === 'string' ? value.source : '';
    if (name || source) return `${name || '未命名'}(${source || '未知来源'})`;
  }
  try {
    const json = JSON.stringify(value);
    return typeof json === 'string' ? json : String(value);
  } catch {
    return String(value);
  }
}

function favoritePlaceEquals(actual: unknown, expected: unknown): boolean {
  if (!isRecord(actual) || !isRecord(expected)) return false;
  const actualName = typeof actual.name === 'string' ? actual.name.trim() : '';
  const expectedName = typeof expected.name === 'string' ? expected.name.trim() : '';
  if (!actualName || actualName !== expectedName) return false;
  if (typeof expected.source === 'string' && expected.source.trim()) {
    return actual.source === expected.source;
  }
  return true;
}

function scalarEquals(actual: unknown, expected: unknown): boolean {
  if (isRecord(actual) || isRecord(expected)) return favoritePlaceEquals(actual, expected);
  if (typeof actual === 'string' && typeof expected === 'string') {
    return actual.trim() === expected.trim();
  }
  return actual === expected;
}

function scalarIn(actual: unknown, expected: unknown): boolean {
  if (!Array.isArray(expected)) return false;
  if (Array.isArray(actual)) return actual.some((item) => expected.some((e) => scalarEquals(item, e)));
  return expected.some((item) => scalarEquals(actual, item));
}

function evaluateLeafValue(
  leaf: ScheduleConditionLeafExpr,
  actual: unknown,
  favoriteSourceAvailability?: { parking: boolean; phone: boolean },
): LeafEval {
  const expected = leaf.value as ScheduleConditionValue;
  const op: ScheduleConditionOperator = leaf.op;
  const spec = FIELD_SPEC_MAP.get(leaf.field);
  const valueKind = spec?.valueKind ?? 'string';

  if (valueKind === 'favoritePlace') {
    if (favoriteSourceAvailability && isRecord(expected)) {
      const source = typeof expected.source === 'string' ? expected.source.trim() : '';
      if (
        (source === 'parking' || source === 'phone') &&
        favoriteSourceAvailability[source] === false
      ) {
        return { truth: 'unknown' };
      }
    }
    const items = Array.isArray(actual) ? actual : [actual];
    const matched = items.some((item) => favoritePlaceEquals(item, expected));
    const truth = op === 'eq' ? matched : !matched;
    return { truth: truth ? 'true' : 'false' };
  }

  if (valueKind === 'boolean') {
    if (typeof actual !== 'boolean') return { truth: 'unknown' };
    if (typeof expected !== 'boolean') return { truth: 'unknown' };
    const truth = op === 'eq' ? actual === expected : actual !== expected;
    return { truth: truth ? 'true' : 'false' };
  }

  if (valueKind === 'number') {
    const actualNumber = finiteNumber(actual);
    if (actualNumber === null) return { truth: 'unknown' };
    let truth = false;
    switch (op) {
      case 'eq':
        truth = typeof expected === 'number' && actualNumber === expected;
        break;
      case 'neq':
        truth = typeof expected === 'number' && actualNumber !== expected;
        break;
      case 'lt':
        truth = typeof expected === 'number' && actualNumber < expected;
        break;
      case 'lte':
        truth = typeof expected === 'number' && actualNumber <= expected;
        break;
      case 'gt':
        truth = typeof expected === 'number' && actualNumber > expected;
        break;
      case 'gte':
        truth = typeof expected === 'number' && actualNumber >= expected;
        break;
      case 'between': {
        if (!Array.isArray(expected) || expected.length !== 2) return { truth: 'unknown' };
        const [lower, upper] = expected;
        if (typeof lower !== 'number' || typeof upper !== 'number') return { truth: 'unknown' };
        truth = actualNumber >= lower && actualNumber <= upper;
        break;
      }
      case 'in':
      case 'notIn': {
        if (!Array.isArray(expected)) return { truth: 'unknown' };
        const hit = expected.some((item) => item === actualNumber);
        truth = op === 'in' ? hit : !hit;
        break;
      }
      default:
        return { truth: 'unknown' };
    }
    return { truth: truth ? 'true' : 'false' };
  }

  // enum / string / 其他值类型
  if (Array.isArray(actual)) {
    if (op === 'eq') return { truth: scalarIn(actual, [expected]) ? 'true' : 'false' };
    if (op === 'neq') return { truth: scalarIn(actual, [expected]) ? 'false' : 'true' };
    return { truth: 'unknown' };
  }
  if (actual === null || actual === undefined) return { truth: 'unknown' };
  if (typeof actual !== 'string' && typeof actual !== 'number') return { truth: 'unknown' };
  let truth = false;
  switch (op) {
    case 'eq':
      truth = scalarEquals(actual, expected);
      break;
    case 'neq':
      truth = !scalarEquals(actual, expected);
      break;
    case 'in':
      if (!Array.isArray(expected)) return { truth: 'unknown' };
      truth = scalarIn(actual, expected);
      break;
    case 'notIn':
      if (!Array.isArray(expected)) return { truth: 'unknown' };
      truth = !scalarIn(actual, expected);
      break;
    default:
      return { truth: 'unknown' };
  }
  return { truth: truth ? 'true' : 'false' };
}

function collectConditionFields(expr: ConditionExpr, out = new Set<ScheduleConditionField>()): Set<ScheduleConditionField> {
  if (expr.type === 'condition') {
    out.add(expr.field);
  } else if (expr.type === 'not') {
    collectConditionFields(expr.child, out);
  } else {
    for (const child of expr.children) collectConditionFields(child, out);
  }
  return out;
}

interface CompositeEval {
  truth: ScheduleConditionTruth;
  value?: unknown;
  unknownFields: ScheduleConditionField[];
  violations: ScheduleConditionViolation[];
}

function collectLeafEvaluations(
  expr: ConditionExpr,
  context: ScheduleConditionContext,
  path: string,
  evaluated: Set<ScheduleConditionField>,
): CompositeEval {
  if (expr.type === 'condition') {
    const field = expr.field;
    evaluated.add(field);
    const actual = context.fields[field];
    const reason = context.reasons?.[field];
    if (actual === undefined || actual === null) {
      const message =
        reason ??
        `字段 ${field} 当前未知，无法确认条件，已跳过本定时任务`;
      return {
        truth: 'unknown',
        value: actual,
        unknownFields: [field],
        violations: [
          {
            code: 'condition_unknown',
            field,
            path,
            message,
            expected: expr.value,
            actual: null,
            unknown: true,
          },
        ],
      };
    }
    const leafResult = evaluateLeafValue(
      expr,
      actual,
      context.locationFavoriteSourceAvailability,
    );
    if (leafResult.truth === 'unknown') {
      return {
        truth: 'unknown',
        value: actual,
        unknownFields: [field],
        violations: [
          {
            code: 'condition_unknown',
            field,
            path,
            message:
              reason ??
              `字段 ${field} 取值无法确认（当前值 ${formatValue(actual)}），已跳过本定时任务`,
            expected: expr.value,
            actual,
            unknown: true,
          },
        ],
      };
    }
    if (leafResult.truth === 'false') {
      return {
        truth: 'false',
        value: actual,
        unknownFields: [],
        violations: [
          {
            code: 'condition_failed',
            field,
            path,
            message: `条件不满足：${field} ${expr.op} ${formatValue(expr.value)}（当前值 ${formatValue(actual)}）`,
            expected: expr.value,
            actual,
          },
        ],
      };
    }
    return { truth: 'true', value: actual, unknownFields: [], violations: [] };
  }

  if (expr.type === 'not') {
    const child = collectLeafEvaluations(
      expr.child,
      context,
      `${path}.child`,
      evaluated,
    );
    if (child.truth === 'unknown') {
      return { truth: 'unknown', unknownFields: child.unknownFields, violations: child.violations };
    }
    if (child.truth === 'true') {
      return {
        truth: 'false',
        unknownFields: [],
        violations: [
          {
            code: 'condition_failed',
            path,
            message: '条件不满足：NOT 子条件成立',
          },
        ],
      };
    }
    return { truth: 'true', unknownFields: [], violations: [] };
  }

  if (expr.type === 'and') {
    const children: CompositeEval[] = [];
    for (let index = 0; index < expr.children.length; index += 1) {
      children.push(
        collectLeafEvaluations(
          expr.children[index]!,
          context,
          `${path}.children[${index}]`,
          evaluated,
        ),
      );
    }
    const failed = children.filter((child) => child.truth === 'false');
    if (failed.length > 0) {
      return {
        truth: 'false',
        unknownFields: [],
        violations: failed.flatMap((child) => child.violations),
      };
    }
    const unknown = children.filter((child) => child.truth === 'unknown');
    if (unknown.length > 0) {
      return {
        truth: 'unknown',
        unknownFields: [...new Set(unknown.flatMap((child) => child.unknownFields))],
        violations: unknown.flatMap((child) => child.violations),
      };
    }
    return { truth: 'true', unknownFields: [], violations: [] };
  }

  // or：已通过分支的子 violations 绝不向上传播。
  const children: CompositeEval[] = [];
  for (let index = 0; index < expr.children.length; index += 1) {
    children.push(
      collectLeafEvaluations(
        expr.children[index]!,
        context,
        `${path}.children[${index}]`,
        evaluated,
      ),
    );
  }
  if (children.some((child) => child.truth === 'true')) {
    return { truth: 'true', unknownFields: [], violations: [] };
  }
  const unknown = children.filter((child) => child.truth === 'unknown');
  if (unknown.length > 0) {
    return {
      truth: 'unknown',
      unknownFields: [...new Set(unknown.flatMap((child) => child.unknownFields))],
      violations: unknown.flatMap((child) => child.violations),
    };
  }
  return {
    truth: 'false',
    unknownFields: [],
    violations: children.flatMap((child) => child.violations),
  };
}

function buildSkippedReason(
  status: ScheduleConditionTruth,
  unknownFields: readonly ScheduleConditionField[],
  violations: readonly ScheduleConditionViolation[],
): string | undefined {
  if (status === 'true') return undefined;
  const first = violations[0];
  if (status === 'unknown') {
    if (first?.message) return first.message;
    if (unknownFields.length > 0) {
      return `字段 ${unknownFields.join('、')} 当前未知，无法确认条件，已跳过本定时任务`;
    }
    return '限制条件无法确认，已跳过本定时任务';
  }
  if (first?.message) return first.message;
  return '限制条件不满足，已跳过本定时任务';
}

function normalizeContextInput(input: unknown): ScheduleConditionContext {
  if (isRecord(input) && isRecord(input.fields)) {
    return {
      fields: input.fields as Partial<Record<ScheduleConditionField, unknown>>,
      ...(isRecord(input.reasons)
        ? { reasons: input.reasons as Partial<Record<ScheduleConditionField, string>> }
        : {}),
      ...(Array.isArray(input.warnings)
        ? { warnings: input.warnings.filter((item): item is string => typeof item === 'string') }
        : {}),
      ...(isRecord(input.snapshot)
        ? { snapshot: input.snapshot as Partial<ScheduleGuardSnapshotSummary> }
        : {}),
      ...(isRecord(input.locationFavoriteSourceAvailability)
        ? {
            locationFavoriteSourceAvailability: {
              parking: input.locationFavoriteSourceAvailability.parking === true,
              phone: input.locationFavoriteSourceAvailability.phone === true,
            },
          }
        : {}),
    };
  }
  return { fields: isRecord(input) ? (input as Partial<Record<ScheduleConditionField, unknown>>) : {} };
}

/** 同步求值已收集好的条件快照。 */
export function evaluateConditionExpr(
  expr: unknown,
  contextInput: ScheduleConditionContext | Partial<Record<ScheduleConditionField, unknown>>,
): ScheduleConditionEvaluationResult {
  const context = normalizeContextInput(contextInput);
  const validated = validateConditionExprJson(expr);
  if (!validated.ok) {
    return {
      ok: false,
      status: 'invalid',
      value: null,
      errorCode: validated.code,
      skippedReason: `限制条件非法（${validated.code}）：${validated.message}`,
      evaluated: [],
      unknownFields: [],
      violations: [
        {
          code: validated.code,
          path: validated.path,
          message: validated.message,
        },
      ],
      warnings: [...(context.warnings ?? [])],
      snapshot: { ...EMPTY_SNAPSHOT, ...(context.snapshot ?? {}) },
    };
  }
  const evaluatedSet = new Set<ScheduleConditionField>();
  const result = collectLeafEvaluations(
    validated.value,
    context,
    '$',
    evaluatedSet,
  );
  const status: ScheduleConditionTruth = result.truth;
  const unknownFields = result.unknownFields;
  const violations = result.violations;
  const snapshot: ScheduleGuardSnapshotSummary = {
    ...EMPTY_SNAPSHOT,
    ...(context.snapshot ?? {}),
  };
  const skippedReason = buildSkippedReason(status, unknownFields, violations);
  return {
    ok: status === 'true',
    status,
    value: status === 'true' ? true : status === 'false' ? false : null,
    ...(skippedReason ? { skippedReason } : {}),
    evaluated: [...evaluatedSet],
    unknownFields,
    violations: status === 'true' ? [] : violations,
    warnings: [...(context.warnings ?? [])],
    snapshot,
  };
}

export const evaluateScheduleConditionExpr = evaluateConditionExpr;

function deriveWeatherBooleans(
  weatherCode: number | null,
  weatherText: string | null,
): { raining?: boolean; snowing?: boolean } {
  const text = weatherText ?? '';
  const hasSnow = /雪/.test(text);
  const hasRain = /雨|雷|阵雨|毛毛雨/.test(text);
  if (text) {
    return {
      raining: hasRain,
      snowing: hasSnow,
    };
  }
  if (weatherCode !== null) {
    const snow = (weatherCode >= 71 && weatherCode <= 77) || weatherCode === 85 || weatherCode === 86;
    const rain =
      (weatherCode >= 51 && weatherCode <= 67) ||
      (weatherCode >= 80 && weatherCode <= 82) ||
      (weatherCode >= 95 && weatherCode <= 99);
    return { raining: rain, snowing: snow };
  }
  return {};
}

function validReserveChargeStart(raw: string | null): boolean {
  if (raw === null) return false;
  const text = raw.trim();
  if (!text) return false;
  return (
    /^(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d)?$/.test(text) ||
    /^\d{4}-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01])[ T](?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d{1,9})?)?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)?$/.test(
      text,
    )
  );
}

async function safeRead<T>(fn: (() => T | Promise<T>) | undefined | null, fallback: T): Promise<T> {
  if (typeof fn !== 'function') return fallback;
  try {
    const value = await fn();
    return value === null || value === undefined ? fallback : value;
  } catch {
    return fallback;
  }
}

function extractRawVehicleStatus(input: unknown): unknown {
  if (!isRecord(input)) return null;
  if (isRecord(input.raw)) return input.raw;
  if (isRecord(input.instant)) return input;
  if (isRecord(input.status)) return input.status;
  return input;
}

function validCoordinate(value: unknown): value is { lat: number; lon: number } {
  return (
    isRecord(value) &&
    finiteNumber(value.lat) !== null &&
    finiteNumber(value.lon) !== null
  );
}

async function resolveConditionPlaces(
  deps: ScheduleConditionDeps,
): Promise<readonly FrequentPlaceLike[]> {
  let raw: unknown = null;
  if (deps.getFrequentPlaces) {
    try {
      raw = await deps.getFrequentPlaces();
    } catch {
      raw = null;
    }
  } else if (deps.frequentPlaces !== undefined) {
    try {
      raw =
        typeof deps.frequentPlaces === 'function'
          ? await deps.frequentPlaces()
          : deps.frequentPlaces;
    } catch {
      raw = null;
    }
  }
  if (!raw) return [];
  if (Array.isArray(raw)) return raw as FrequentPlaceLike[];
  if (isRecord(raw) && Array.isArray(raw.places)) {
    return raw.places as FrequentPlaceLike[];
  }
  return [];
}

/** 按表达式实际引用的字段按需采集条件上下文（隐私 fail-closed）。 */
export async function collectScheduleConditionContext(
  deps: ScheduleConditionDeps,
  options: ScheduleConditionCollectOptions = {},
): Promise<ScheduleConditionContext> {
  const fields = new Set<ScheduleConditionField>(options.fields ?? []);
  const now = options.now ?? (deps.now ? deps.now() : Date.now());
  const context: ScheduleConditionContext = {
    fields: {},
    reasons: {},
    warnings: [],
    snapshot: { ...EMPTY_SNAPSHOT },
  };
  const setField = (field: ScheduleConditionField, value: unknown) => {
    if (value !== undefined && value !== null) {
      context.fields[field] = value;
    }
  };
  const setReason = (field: ScheduleConditionField, reason: string) => {
    context.reasons![field] = reason;
  };
  const setUnknownReason = (field: ScheduleConditionField, reason: string) => {
    if (!(field in context.fields)) setReason(field, reason);
  };

  let privacy: AiPrivacySettings;
  try {
    privacy = normalizeAiPrivacySettings(
      deps.getPrivacySettings ? await deps.getPrivacySettings() : null,
    );
  } catch {
    privacy = normalizeAiPrivacySettings(null);
  }

  const needsVehicle = [...fields].some((field) => VEHICLE_FIELDS.has(field));
  const needsWeather = [...fields].some((field) => WEATHER_FIELDS.has(field));
  const needsLocation = fields.has('location.favoritePlace') ||
    (fields.has('location.distanceToCarM') && !deps.getDistanceToCarM);
  const needsBleNear = fields.has('location.bleNearCar');
  const needsPhoneApp = [...fields].some((field) => PHONE_APP_FIELDS.has(field));
  const needsWifi = fields.has('phone.wifiSsid');

  // ── 时间字段（纯本地计算，不触碰任何隐私源） ──────────────────────────────
  if (fields.has('time.minuteOfDay') || fields.has('time.weekday')) {
    const date = new Date(now);
    if (Number.isFinite(date.getTime())) {
      setField('time.minuteOfDay', date.getHours() * 60 + date.getMinutes());
      setField('time.weekday', date.getDay());
    } else {
      setReason('time.minuteOfDay', '当前时间无效，无法确认时间条件，已跳过本定时任务');
      setReason('time.weekday', '当前时间无效，无法确认时间条件，已跳过本定时任务');
    }
  }

  // ── 车辆状态 ──────────────────────────────────────────────────────────────
  if (needsVehicle) {
    let snapshot: Record<string, unknown> | null = null;
    let raw: unknown = null;
    try {
      if (deps.getVehicleSnapshot) {
        const value = await deps.getVehicleSnapshot();
        snapshot = isRecord(value) ? value : null;
        raw = extractRawVehicleStatus(value);
      } else if (deps.getVehicleStatus) {
        const value = await deps.getVehicleStatus();
        raw = extractRawVehicleStatus(value);
        snapshot = isRecord(value) ? value : null;
      }
    } catch {
      context.warnings!.push('读取车辆状态失败');
    }
    const inst = isRecord(raw) ? pathGet(raw, ['instant']) : null;
    const digital = isRecord(raw) ? pathGet(raw, ['digital_vehicle']) : null;
    const snapshotSoc =
      finiteNumber(snapshot?.batteryPercent) ??
      finiteNumber(snapshot?.soc) ??
      finiteNumber(pathGet(snapshot, ['battery', 'soc']));
    const soc = snapshotSoc ?? numAt(inst, ['charge', 'battery_soc']);
    setField('vehicle.batteryPercent', soc);
    if (soc !== null) context.snapshot!.vehicleBatteryPercent = soc;

    const locked = triAt(inst, ['door', 'driver_door_lock_st']);
    setField('vehicle.locked', locked);
    setField('vehicle.doorFrontLeftOpen', triAt(inst, ['door', 'driver_door_ajar_st']));
    setField('vehicle.doorFrontRightOpen', triAt(inst, ['door', 'passenger_door_ajar_st']));
    setField('vehicle.doorRearLeftOpen', triAt(inst, ['door', 'rear_left_door_ajar_st']));
    setField('vehicle.doorRearRightOpen', triAt(inst, ['door', 'rear_right_door_ajar_st']));
    setField('vehicle.trunkOpen', triAt(inst, ['door', 'trunk_ajar_st']));
    setField('vehicle.sentryEnabled', triAt(inst, ['ext', 'soldier_camera_status']));
    setField('vehicle.abnormalVibration', triAt(digital, ['sentinel', 'abnormal_vibration']));
    setField('vehicle.remoteStartActive', triAt(inst, ['power', 'remote_start_status']));

    const charging = chargeFromRemainingMinutes(
      numAt(inst, ['charge', 'time_to_complete_charge_min']),
    );
    setField('vehicle.charging', charging);

    const reserveRaw = strAt(inst, ['charge', 'reserve_charge_start_time']);
    const repeatType = numAt(inst, ['charge', 'repeat_type']);
    let scheduled: boolean | null = null;
    if (validReserveChargeStart(reserveRaw)) scheduled = true;
    else if (repeatType !== null) scheduled = repeatType > 0;
    else if (reserveRaw !== null && !reserveRaw.trim()) scheduled = false;
    setField('vehicle.scheduledCharging', scheduled);

    const warnValues = [
      triAt(inst, ['tpms', 'tpms_pressure_fl_warn']),
      triAt(inst, ['tpms', 'tpms_pressure_fr_warn']),
      triAt(inst, ['tpms', 'tpms_pressure_rl_warn']),
      triAt(inst, ['tpms', 'tpms_pressure_rr_warn']),
    ];
    let tireWarning: boolean | null = null;
    if (warnValues.some((value) => value === true)) tireWarning = true;
    else if (warnValues.every((value) => value === false)) tireWarning = false;
    setField('vehicle.tirePressureWarning', tireWarning);

    setField('vehicle.climateOn', triAt(inst, ['hvac', 'hvac_on']));
    setField('vehicle.climateAuto', triAt(inst, ['hvac', 'hvac_auto']));
    setField('vehicle.defrostOn', triAt(inst, ['hvac', 'hvac_defrost']));
    const quickWarm = triAt(inst, ['hvac', 'hvac_quick_warm_mode']);
    const quickCool = triAt(inst, ['hvac', 'hvac_quick_cool_mode']);
    let rapid: boolean | null = null;
    if (quickWarm === true || quickCool === true) rapid = true;
    else if (quickWarm === false && quickCool === false) rapid = false;
    setField('vehicle.rapidTempControlOn', rapid);
    setField('vehicle.highTempSterilizationOn', triAt(inst, ['hvac', 'hvac_high_temp_mode']));

    if (fields.has('vehicle.online')) {
      let online = finiteBoolean(snapshot?.online);
      if (online === null && deps.isVehicleOnline) {
        online = finiteBoolean(await safeRead(deps.isVehicleOnline, null));
      }
      if (online === null && deps.getMqttInfo) {
        const mqtt = await safeRead(deps.getMqttInfo, null);
        if (isRecord(mqtt) && typeof mqtt.linkState === 'string') {
          if (mqtt.linkState === 'online') online = true;
          else if (mqtt.linkState === 'offline') online = false;
        }
      }
      setField('vehicle.online', online);
      if (online !== null) context.snapshot!.vehicleOnline = online;
    }
    if (fields.has('vehicle.pileConnected')) {
      let pile = finiteBoolean(snapshot?.pileConnected);
      if (pile === null && deps.isPileConnected) {
        pile = finiteBoolean(await safeRead(deps.isPileConnected, null));
      }
      setField('vehicle.pileConnected', pile);
      if (pile !== null) context.snapshot!.pileConnected = pile;
    }
    if (!raw && !snapshot) {
      for (const field of fields) {
        if (VEHICLE_FIELDS.has(field)) {
          setUnknownReason(field, '未获取到车辆状态，无法确认车辆条件，已跳过本定时任务');
        }
      }
    }
  }

  // ── 天气（allowLocation 硬门控） ───────────────────────────────────────────
  if (needsWeather) {
    if (!privacy.allowLocation) {
      const reason = '未开启位置信息共享权限，无法查询室外天气，已跳过本定时任务';
      for (const field of fields) {
        if (WEATHER_FIELDS.has(field)) setReason(field, reason);
      }
    } else {
      try {
        const weather = await getWeatherContext(deps);
        if (!weather.ok || !weather.data.ok) {
          const reason = '室外天气暂不可用，无法确认天气条件，已跳过本定时任务';
          for (const field of fields) {
            if (WEATHER_FIELDS.has(field)) setReason(field, reason);
          }
        } else {
          const outside = finiteNumber(weather.data.temperatureC);
          const apparent =
            finiteNumber(weather.data.apparentTemperatureC) ?? outside;
          setField('weather.outsideTempC', outside);
          setField('weather.apparentTempC', apparent);
          const booleans = deriveWeatherBooleans(
            finiteNumber(weather.data.weatherCode),
            nonEmptyString(weather.data.weatherText),
          );
          setField('weather.raining', booleans.raining);
          setField('weather.snowing', booleans.snowing);
          context.snapshot!.outsideTempC = outside;
          context.snapshot!.apparentTempC = apparent;
          context.snapshot!.weatherText = weather.data.weatherText ?? null;
          context.snapshot!.precipitationProbabilityPercent =
            finiteNumber(weather.data.precipitationProbabilityPercent);
          if (weather.data.temperatureC === null) {
            setReason('weather.outsideTempC', '室外气温数据缺失，已跳过本定时任务');
          }
          if (
            weather.data.apparentTemperatureC === null &&
            weather.data.temperatureC === null
          ) {
            setReason('weather.apparentTempC', '体感温度数据缺失，已跳过本定时任务');
          }
          if (booleans.raining === undefined) {
            setReason('weather.raining', '天气现象数据缺失，已跳过本定时任务');
          }
          if (booleans.snowing === undefined) {
            setReason('weather.snowing', '天气现象数据缺失，已跳过本定时任务');
          }
        }
      } catch {
        const reason = '读取室外天气失败，无法确认天气条件，已跳过本定时任务';
        for (const field of fields) {
          if (WEATHER_FIELDS.has(field)) setReason(field, reason);
        }
      }
    }
  }

  // ── 位置 / 常用地点 / 人车距离（allowLocation 硬门控） ─────────────────────
  if (needsLocation) {
    if (!privacy.allowLocation) {
      const reason = '未开启位置信息共享权限，无法确认位置或常用地点，已跳过本定时任务';
      for (const field of fields) {
        if (LOCATION_FIELDS.has(field)) setReason(field, reason);
      }
    } else {
      try {
        const location = await getLocationContext(deps);
        if (location.ok) {
          if (fields.has('location.distanceToCarM')) {
            const distance = finiteNumber(location.data.distanceM);
            setField('location.distanceToCarM', distance);
            if (distance === null) {
              setReason('location.distanceToCarM', '无法获取人车距离，已跳过本定时任务');
            }
          }
          if (fields.has('location.favoritePlace')) {
            const phoneCoord = validCoordinate(location.data.phone)
              ? { lat: location.data.phone.lat, lon: location.data.phone.lon }
              : null;
            const vehicleCoord = validCoordinate(location.data.vehicle)
              ? gcj02ToWgs84(location.data.vehicle.lat, location.data.vehicle.lon)
              : null;
            const places = await resolveConditionPlaces(deps);
            const candidates: Array<{ name: string; source: 'parking' | 'phone' }> = [];
            const pushCandidate = (name: string, source: 'parking' | 'phone') => {
              const trimmed = name.trim();
              if (!trimmed) return;
              if (candidates.some((item) => item.name === trimmed && item.source === source)) return;
              candidates.push({ name: trimmed, source });
            };
            if (phoneCoord) {
              const matched = matchFrequentPlace(
                places,
                phoneCoord,
                typeof deps.defaultPlaceRadiusM === 'number' &&
                  Number.isFinite(deps.defaultPlaceRadiusM) &&
                  deps.defaultPlaceRadiusM > 0
                  ? deps.defaultPlaceRadiusM
                  : 100,
              );
              if (matched) pushCandidate(matched.name, 'phone');
            }
            if (vehicleCoord) {
              const matched = matchFrequentPlace(
                places,
                vehicleCoord,
                typeof deps.defaultPlaceRadiusM === 'number' &&
                  Number.isFinite(deps.defaultPlaceRadiusM) &&
                  deps.defaultPlaceRadiusM > 0
                  ? deps.defaultPlaceRadiusM
                  : 100,
              );
              if (matched) pushCandidate(matched.name, 'parking');
            }
            if (phoneCoord || vehicleCoord) {
              // 有原始坐标时不走 matchedPlace 兜底：记录来源坐标可用性供缺失来源判 unknown。
              context.locationFavoriteSourceAvailability = {
                parking: vehicleCoord !== null,
                phone: phoneCoord !== null,
              };
              if (vehicleCoord === null || phoneCoord === null) {
                setReason(
                  'location.favoritePlace',
                  '手机或车辆其中一方定位不可用，无法确认缺失来源的常用地点条件，已跳过本定时任务',
                );
              }
            }
            if (candidates.length > 0) {
              setField('location.favoritePlace', candidates);
              context.snapshot!.matchedPlace = true;
            } else if (!phoneCoord && !vehicleCoord) {
              // 两个原始坐标都不可用时才兜底 context-tools 的 matchedPlace。
              const matched = location.data.matchedPlace;
              if (matched && typeof matched.name === 'string' && matched.name.trim()) {
                setField('location.favoritePlace', [
                  { name: matched.name.trim(), source: 'parking' },
                  { name: matched.name.trim(), source: 'phone' },
                ]);
                context.snapshot!.matchedPlace = true;
              } else {
                context.snapshot!.matchedPlace = null;
                setReason(
                  'location.favoritePlace',
                  '当前手机与车辆定位均不可用，无法确认常用地点条件，已跳过本定时任务',
                );
              }
            } else {
              // 定位成功且有有效坐标但未命中常用地点：已知为空集，eq=false、neq=true。
              context.snapshot!.matchedPlace = false;
              setField('location.favoritePlace', []);
            }
          }
        } else {
          const reason =
            location.reason === 'privacy_disabled'
              ? '未开启位置信息共享权限，无法确认位置或常用地点，已跳过本定时任务'
              : '定位不可用，无法确认位置或常用地点，已跳过本定时任务';
          for (const field of fields) {
            if (LOCATION_FIELDS.has(field)) setReason(field, reason);
          }
        }
      } catch {
        const reason = '读取定位失败，无法确认位置或常用地点，已跳过本定时任务';
        for (const field of fields) {
          if (LOCATION_FIELDS.has(field)) setReason(field, reason);
        }
      }
    }
  }
  if (needsBleNear) {
    let near: boolean | null = null;
    if (deps.isBleNearCar) {
      near = finiteBoolean(await safeRead(deps.isBleNearCar, null));
    } else if (deps.getBleInfo) {
      const info = await safeRead(deps.getBleInfo, null);
      if (isRecord(info)) near = finiteBoolean(info.connected);
    } else if (privacy.allowLocation && deps.getDistanceToCarM) {
      const distance = finiteNumber(await safeRead(deps.getDistanceToCarM, null));
      if (distance !== null) near = distance <= 10;
    }
    setField('location.bleNearCar', near);
    if (near === null) {
      setReason('location.bleNearCar', '蓝牙近车状态未知，无法确认近车条件，已跳过本定时任务');
    }
  }
  if (fields.has('location.distanceToCarM') && deps.getDistanceToCarM && !privacy.allowLocation) {
    // 显式注入的测距仍视为位置敏感信息，隐私关闭时不读取。
    setReason('location.distanceToCarM', '未开启位置信息共享权限，无法确认人车距离，已跳过本定时任务');
  } else if (fields.has('location.distanceToCarM') && deps.getDistanceToCarM) {
    const distance = finiteNumber(await safeRead(deps.getDistanceToCarM, null));
    if (distance !== null) {
      setField('location.distanceToCarM', distance);
    } else {
      setReason('location.distanceToCarM', '无法获取人车距离，已跳过本定时任务');
    }
  }

  // ── 手机/App 上下文（零敏感，不依赖隐私开关） ─────────────────────────────
  if (needsPhoneApp) {
    try {
      const appContext = await getAppAndDeviceContext(deps);
      if (appContext.ok) {
        const battery = finiteNumber(appContext.data.device.batteryPercent);
        const charging = finiteBoolean(appContext.data.device.charging);
        const transport = appContext.data.network.transport;
        setField('phone.batteryPercent', battery);
        setField('phone.charging', charging);
        setField('phone.network', transport);
        context.snapshot!.phoneBatteryPercent = battery;
        context.snapshot!.phoneCharging = charging;
        context.snapshot!.networkTransport = transport;
      }
    } catch {
      context.warnings!.push('读取手机状态失败');
    }
  }

  // ── Wi-Fi SSID（allowWifi 硬门控） ─────────────────────────────────────────
  if (needsWifi) {
    if (!privacy.allowWifi) {
      setReason(
        'phone.wifiSsid',
        '未开启 Wi-Fi 信息共享权限，无法读取当前 Wi-Fi，已跳过本定时任务',
      );
    } else {
      try {
        const wifi = await getWifiContext(deps);
        if (wifi.ok && nonEmptyString(wifi.data.ssid)) {
          setField('phone.wifiSsid', wifi.data.ssid);
          context.snapshot!.wifiConnected = true;
        } else {
          context.snapshot!.wifiConnected = false;
          setReason(
            'phone.wifiSsid',
            wifi.ok ? '手机当前未连接 Wi-Fi，无法确认 Wi-Fi 条件，已跳过本定时任务' : '无法读取当前 Wi-Fi，已跳过本定时任务',
          );
        }
      } catch {
        setReason('phone.wifiSsid', '读取当前 Wi-Fi 失败，已跳过本定时任务');
      }
    }
  }

  return context;
}

/** 从任务条件表达式按需采集并求值，输出与 `ScheduleGuardReport` 兼容的结构。 */
export async function evaluateScheduleConditionExprWithDeps(
  expr: unknown,
  deps: ScheduleConditionDeps,
  options: { now?: number } = {},
): Promise<ScheduleGuardReport> {
  const validated = validateConditionExprJson(expr);
  if (!validated.ok) {
    const result = evaluateConditionExpr(expr, { fields: {} });
    return conditionResultToGuardReport(result);
  }
  const needed = [...collectConditionFields(validated.value)];
  const context = await collectScheduleConditionContext(deps, {
    fields: needed,
    now: options.now,
  });
  return conditionResultToGuardReport(evaluateConditionExpr(validated.value, context));
}

function toGuardPrimitive(value: unknown): string | number | boolean | undefined {
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
    return value;
  }
  if (value === null) return undefined;
  if (Array.isArray(value)) return value.map((item) => String(item)).join(',');
  if (isRecord(value)) return formatValue(value);
  return undefined;
}

export function conditionResultToGuardReport(
  result: ScheduleConditionEvaluationResult,
): ScheduleGuardReport {
  const violations: ScheduleGuardViolation[] = result.violations.map((item) => {
    const expected = toGuardPrimitive(item.expected);
    const actual = toGuardPrimitive(item.actual);
    return {
      code: item.code,
      guard: item.field ?? item.path,
      message: item.message,
      ...(expected !== undefined ? { expected } : {}),
      ...(actual !== undefined ? { actual } : {}),
    };
  });
  return {
    ok: result.ok,
    ...(result.skippedReason ? { skippedReason: result.skippedReason } : {}),
    warnings: [...result.warnings],
    violations,
    evaluated: result.evaluated.map((field) => String(field)),
    snapshot: result.snapshot,
  };
}

/** 仅收集表达式实际引用的字段名（供按需采集与测试断言）。 */
export function listConditionExprFields(expr: unknown): ScheduleConditionField[] {
  const validated = validateConditionExprJson(expr);
  if (!validated.ok) return [];
  return [...collectConditionFields(validated.value)];
}

export const evaluateConditionExprWithDeps = evaluateScheduleConditionExprWithDeps;
