/**
 * 自动化表达式树公共契约与纯校验函数（Issue #73 / T0）。
 *
 * 零 React Native / 零 IO / 零异常抛出：
 * - `TriggerExpr`：时间/Cron、外部连招、车辆近场/解闭锁/BLE、手机本地事件、
 *   低频车况轮询与 OR / AND(1–60 分钟滑动窗) / NOT 组合；
 * - `ConditionExpr`：Tier-A 已实证限制条件（五类）+ AND / OR / NOT 组合；
 * - `validateTriggerExprJson` / `validateConditionExprJson` 同时接受 JSON 字符串
 *   或已解析对象，统一返回结构化错误码、路径、可读消息与 `retryHint`。
 */
import {
  SCHEDULE_ACTIVE_TRIGGER_KINDS,
  SCHEDULE_POLL_INTERVAL_MINUTES,
  isActiveScheduleTriggerKind,
  validateScheduleCronExpression,
  type ScheduleActiveTriggerKind,
  type SchedulePollIntervalMinutes,
} from './schedule-contracts.ts';

/** 表达式最大嵌套深度（根节点深度 0；超过 2 层拒绝）。 */
export const SCHEDULE_EXPR_MAX_DEPTH = 2;
/** 单棵表达式树最大节点数（组合节点与叶子均计数）。 */
export const SCHEDULE_EXPR_MAX_NODES = 64;
/** TriggerExpr AND 滑动窗最小分钟数。 */
export const SCHEDULE_TRIGGER_AND_WINDOW_MIN_MINUTES = 1;
/** TriggerExpr AND 滑动窗最大分钟数。 */
export const SCHEDULE_TRIGGER_AND_WINDOW_MAX_MINUTES = 60;
/** 表达式 JSON 字符串入参最大字符数（防 DoS）。 */
export const SCHEDULE_EXPR_MAX_JSON_CHARS = 32_768;
/** 单个字符串字段/取值最大字符数（防 DoS）。 */
export const SCHEDULE_EXPR_MAX_STRING_CHARS = 256;
/** `in` / `notIn` 列表取值最大元素数（防 DoS）。 */
export const SCHEDULE_EXPR_MAX_LIST_ITEMS = 64;

/** 统一结构化错误码。 */
export const SCHEDULE_EXPR_ERROR_CODES = [
  'E_EXPR_INVALID_JSON',
  'E_EXPR_NOT_OBJECT',
  'E_EXPR_MISSING_TYPE',
  'E_EXPR_UNKNOWN_TYPE',
  'E_EXPR_UNKNOWN_FIELD',
  'E_EXPR_UNVERIFIED_FIELD',
  'E_EXPR_UNKNOWN_OPERATOR',
  'E_EXPR_INVALID_VALUE',
  'E_EXPR_INVALID_CRON',
  'E_EXPR_EMPTY_CHILDREN',
  'E_EXPR_DEPTH_EXCEEDED',
  'E_EXPR_NODE_LIMIT',
  'E_EXPR_WINDOW_MINUTES',
  'E_EXPR_ROOT_NOT',
  'E_EXPR_NO_POSITIVE_TRIGGER',
  'E_EXPR_LEGACY_TRIGGER_KIND',
] as const;

export type ScheduleExprErrorCode = (typeof SCHEDULE_EXPR_ERROR_CODES)[number];

export interface ScheduleExprValidationOk<T> {
  ok: true;
  value: T;
}

export interface ScheduleExprValidationError {
  ok: false;
  code: ScheduleExprErrorCode;
  path: string;
  message: string;
  retryHint: string;
  /** 出错位置对应的原始值（便于 T4 AI 生成定位修复）。 */
  value: unknown;
}

export type ScheduleExprValidationResult<T> =
  | ScheduleExprValidationOk<T>
  | ScheduleExprValidationError;

// ── Tier-A 已实证限制条件枚举 ────────────────────────────────────────────────

export type ScheduleConditionCategory =
  | 'security'
  | 'energy'
  | 'climate'
  | 'time_location'
  | 'environment_phone';

export type ScheduleConditionOperator =
  | 'eq'
  | 'neq'
  | 'lt'
  | 'lte'
  | 'gt'
  | 'gte'
  | 'between'
  | 'in'
  | 'notIn';

export type ScheduleConditionValueKind =
  | 'boolean'
  | 'number'
  | 'string'
  | 'enum'
  | 'favoritePlace';

export interface FavoritePlaceConditionValue {
  name: string;
  source: 'parking' | 'phone';
}

export type ScheduleConditionValue =
  | boolean
  | number
  | string
  | number[]
  | string[]
  | FavoritePlaceConditionValue;

export type ScheduleConditionField =
  // 门窗安全
  | 'vehicle.locked'
  | 'vehicle.doorFrontLeftOpen'
  | 'vehicle.doorFrontRightOpen'
  | 'vehicle.doorRearLeftOpen'
  | 'vehicle.doorRearRightOpen'
  | 'vehicle.trunkOpen'
  | 'vehicle.sentryEnabled'
  | 'vehicle.abnormalVibration'
  | 'vehicle.remoteStartActive'
  // 能源健康
  | 'vehicle.batteryPercent'
  | 'vehicle.charging'
  | 'vehicle.scheduledCharging'
  /** 旧 `ScheduleGuards.requireOnline`：车辆云端在线（true=online）。 */
  | 'vehicle.online'
  /** 旧 `ScheduleGuards.requirePileConnected`：蓝牙近距离检测到已绑定私桩并连接。 */
  | 'vehicle.pileConnected'
  | 'vehicle.tirePressureWarning'
  // 空调舒适
  | 'vehicle.climateOn'
  | 'vehicle.climateAuto'
  | 'vehicle.defrostOn'
  | 'vehicle.rapidTempControlOn'
  | 'vehicle.highTempSterilizationOn'
  // 时间与位置
  | 'time.minuteOfDay'
  | 'time.weekday'
  | 'location.favoritePlace'
  | 'location.bleNearCar'
  | 'location.distanceToCarM'
  // 环境与手机
  | 'weather.outsideTempC'
  | 'weather.apparentTempC'
  | 'weather.raining'
  | 'weather.snowing'
  | 'phone.batteryPercent'
  | 'phone.charging'
  | 'phone.network'
  | 'phone.wifiSsid';

/**
 * 低频云端 `READ_STATUS` 轮询可用的车辆字段显式白名单。
 * 注意：`vehicle.online`（MQTT/云端在线）与 `vehicle.pileConnected`（蓝牙私桩近场）
 * 仅作为 `ConditionExpr` 限制条件，不属于云端 `READ_STATUS` 可获取字段，禁止用于 `vehicle.poll`。
 */
export const SCHEDULE_POLLABLE_VEHICLE_FIELDS = [
  // 门窗安全
  'vehicle.locked',
  'vehicle.doorFrontLeftOpen',
  'vehicle.doorFrontRightOpen',
  'vehicle.doorRearLeftOpen',
  'vehicle.doorRearRightOpen',
  'vehicle.trunkOpen',
  'vehicle.sentryEnabled',
  'vehicle.abnormalVibration',
  'vehicle.remoteStartActive',
  // 能源健康
  'vehicle.batteryPercent',
  'vehicle.charging',
  'vehicle.scheduledCharging',
  'vehicle.tirePressureWarning',
  // 空调舒适
  'vehicle.climateOn',
  'vehicle.climateAuto',
  'vehicle.defrostOn',
  'vehicle.rapidTempControlOn',
  'vehicle.highTempSterilizationOn',
] as const satisfies readonly ScheduleConditionField[];

/** 低频车况轮询可用的车辆字段（显式白名单，排除仅限 ConditionExpr 的在线/私桩近场字段）。 */
export type ScheduleVehiclePollField = (typeof SCHEDULE_POLLABLE_VEHICLE_FIELDS)[number];

export interface ScheduleConditionFieldSpec {
  field: ScheduleConditionField;
  category: ScheduleConditionCategory;
  valueKind: ScheduleConditionValueKind;
  operators: readonly ScheduleConditionOperator[];
  min?: number;
  max?: number;
  integer?: boolean;
  enumValues?: readonly string[];
  /** 是否允许 `in` / `notIn` 数组取值（如 time.weekday）。 */
  allowListOperators?: boolean;
}

const BOOL_OPS = ['eq', 'neq'] as const;
const NUMBER_OPS = ['eq', 'neq', 'lt', 'lte', 'gt', 'gte', 'between'] as const;
const STRING_OPS = ['eq', 'neq', 'in', 'notIn'] as const;
const ENUM_OPS = ['eq', 'neq', 'in', 'notIn'] as const;
const WEEKDAY_OPS = ['eq', 'neq', 'in', 'notIn'] as const;
const FAVORITE_PLACE_OPS = ['eq', 'neq'] as const;

/** Tier-A 首批已实证限制条件字段表（严禁混入 B 档未实证字段）。 */
export const SCHEDULE_TIER_A_CONDITION_FIELDS: readonly ScheduleConditionFieldSpec[] = [
  { field: 'vehicle.locked', category: 'security', valueKind: 'boolean', operators: BOOL_OPS },
  { field: 'vehicle.doorFrontLeftOpen', category: 'security', valueKind: 'boolean', operators: BOOL_OPS },
  { field: 'vehicle.doorFrontRightOpen', category: 'security', valueKind: 'boolean', operators: BOOL_OPS },
  { field: 'vehicle.doorRearLeftOpen', category: 'security', valueKind: 'boolean', operators: BOOL_OPS },
  { field: 'vehicle.doorRearRightOpen', category: 'security', valueKind: 'boolean', operators: BOOL_OPS },
  { field: 'vehicle.trunkOpen', category: 'security', valueKind: 'boolean', operators: BOOL_OPS },
  { field: 'vehicle.sentryEnabled', category: 'security', valueKind: 'boolean', operators: BOOL_OPS },
  { field: 'vehicle.abnormalVibration', category: 'security', valueKind: 'boolean', operators: BOOL_OPS },
  { field: 'vehicle.remoteStartActive', category: 'security', valueKind: 'boolean', operators: BOOL_OPS },

  {
    field: 'vehicle.batteryPercent',
    category: 'energy',
    valueKind: 'number',
    operators: NUMBER_OPS,
    min: 0,
    max: 100,
  },
  { field: 'vehicle.charging', category: 'energy', valueKind: 'boolean', operators: BOOL_OPS },
  { field: 'vehicle.scheduledCharging', category: 'energy', valueKind: 'boolean', operators: BOOL_OPS },
  // 旧 guards.requireOnline：车辆云端在线；T1 无损映射为 `vehicle.online eq true`。
  { field: 'vehicle.online', category: 'energy', valueKind: 'boolean', operators: BOOL_OPS },
  // 旧 guards.requirePileConnected：蓝牙近距离检测到已绑定私桩；T1 映射为 `vehicle.pileConnected eq true`。
  { field: 'vehicle.pileConnected', category: 'energy', valueKind: 'boolean', operators: BOOL_OPS },
  { field: 'vehicle.tirePressureWarning', category: 'energy', valueKind: 'boolean', operators: BOOL_OPS },

  { field: 'vehicle.climateOn', category: 'climate', valueKind: 'boolean', operators: BOOL_OPS },
  { field: 'vehicle.climateAuto', category: 'climate', valueKind: 'boolean', operators: BOOL_OPS },
  { field: 'vehicle.defrostOn', category: 'climate', valueKind: 'boolean', operators: BOOL_OPS },
  { field: 'vehicle.rapidTempControlOn', category: 'climate', valueKind: 'boolean', operators: BOOL_OPS },
  {
    field: 'vehicle.highTempSterilizationOn',
    category: 'climate',
    valueKind: 'boolean',
    operators: BOOL_OPS,
  },

  {
    field: 'time.minuteOfDay',
    category: 'time_location',
    valueKind: 'number',
    operators: NUMBER_OPS,
    min: 0,
    max: 1439,
    integer: true,
  },
  {
    field: 'time.weekday',
    category: 'time_location',
    valueKind: 'number',
    operators: WEEKDAY_OPS,
    min: 0,
    max: 6,
    integer: true,
    allowListOperators: true,
  },
  {
    field: 'location.favoritePlace',
    category: 'time_location',
    valueKind: 'favoritePlace',
    operators: FAVORITE_PLACE_OPS,
  },
  { field: 'location.bleNearCar', category: 'time_location', valueKind: 'boolean', operators: BOOL_OPS },
  {
    field: 'location.distanceToCarM',
    category: 'time_location',
    valueKind: 'number',
    operators: NUMBER_OPS,
    min: 0,
    max: 10000,
  },

  {
    field: 'weather.outsideTempC',
    category: 'environment_phone',
    valueKind: 'number',
    operators: NUMBER_OPS,
    min: -100,
    max: 100,
  },
  {
    field: 'weather.apparentTempC',
    category: 'environment_phone',
    valueKind: 'number',
    operators: NUMBER_OPS,
    min: -100,
    max: 100,
  },
  { field: 'weather.raining', category: 'environment_phone', valueKind: 'boolean', operators: BOOL_OPS },
  { field: 'weather.snowing', category: 'environment_phone', valueKind: 'boolean', operators: BOOL_OPS },
  {
    field: 'phone.batteryPercent',
    category: 'environment_phone',
    valueKind: 'number',
    operators: NUMBER_OPS,
    min: 0,
    max: 100,
  },
  { field: 'phone.charging', category: 'environment_phone', valueKind: 'boolean', operators: BOOL_OPS },
  {
    field: 'phone.network',
    category: 'environment_phone',
    valueKind: 'enum',
    operators: ENUM_OPS,
    enumValues: ['wifi', 'cellular', 'none'],
  },
  {
    field: 'phone.wifiSsid',
    category: 'environment_phone',
    valueKind: 'string',
    operators: STRING_OPS,
  },
];

const CONDITION_FIELD_MAP = new Map<string, ScheduleConditionFieldSpec>(
  SCHEDULE_TIER_A_CONDITION_FIELDS.map((spec) => [spec.field, spec]),
);

/** B 档未实证字段黑名单：一律拒绝并提示待实车验证后再开放。 */
export const SCHEDULE_UNVERIFIED_B_FIELDS = [
  'cabinTempC',
  'cabinTemperature',
  'interiorTempC',
  'seatLevel',
  'seatPosition',
  'seatHeatingLevel',
  'seatVentilationLevel',
  'windowOpenPercent',
  'windowPosition',
  'sunroofOpenPercent',
  'sunshadeOpenPercent',
  'curtainOpenPercent',
  'tirePressureRaw',
  'tirePressureKpa',
  'tirePressure',
  'speedKmh',
  'speed',
  'gear',
  'gearPosition',
  'chargingPowerKw',
  'chargingPower',
  'chargingState',
  'charging_state',
] as const;

const UNVERIFIED_B_FIELD_SET = new Set<string>(
  SCHEDULE_UNVERIFIED_B_FIELDS.flatMap((name) => {
    const lower = name.toLowerCase();
    return [lower, `vehicle.${lower}`];
  }),
);

function isUnverifiedBField(name: string): boolean {
  const lower = name.trim().toLowerCase();
  if (UNVERIFIED_B_FIELD_SET.has(lower)) return true;
  const stripped = lower.startsWith('vehicle.') ? lower.slice('vehicle.'.length) : lower;
  return UNVERIFIED_B_FIELD_SET.has(stripped);
}

// ── 表达式类型 ────────────────────────────────────────────────────────────────

export interface ScheduleTimeTriggerExpr {
  type: 'time';
  /** 叶子触发器稳定 id（多触发器 `alarms.v2` 复合键与日志归因用）。 */
  triggerId?: string;
  kind: ScheduleActiveTriggerKind;
  /** `HH:mm`；非 `cron` 必填。 */
  time?: string;
  /** 标准 5 段 Cron 表达式；`kind === 'cron'` 必填。 */
  expr?: string;
  /** `custom` 模式必填（0=周日 … 6=周六）。 */
  weekdays?: number[];
  windowSeconds?: number;
}

export interface ScheduleExternalTriggerExpr {
  type: 'external';
  triggerId?: string;
}

export interface ScheduleVehicleProximityTriggerExpr {
  type: 'vehicle.proximity';
  triggerId?: string;
  event: 'near' | 'leave';
  maxDistanceM?: number;
}

export interface ScheduleVehicleLockTriggerExpr {
  type: 'vehicle.lock';
  triggerId?: string;
  event: 'auto_unlock' | 'auto_lock' | 'lock' | 'unlock';
}

export interface ScheduleVehicleBleTriggerExpr {
  type: 'vehicle.ble';
  triggerId?: string;
  event: 'connected' | 'disconnected';
}

export interface ScheduleVehiclePollTriggerExpr {
  type: 'vehicle.poll';
  triggerId?: string;
  field: ScheduleVehiclePollField;
  op: ScheduleConditionOperator;
  value: ScheduleConditionValue;
  /** 缺省 30 分钟；仅允许 15 / 30 / 60。 */
  intervalMinutes?: SchedulePollIntervalMinutes;
}

export interface SchedulePhoneWifiTriggerExpr {
  type: 'phone.wifi';
  triggerId?: string;
  event: 'connected' | 'disconnected';
  ssid?: string;
}

export interface SchedulePhoneBluetoothTriggerExpr {
  type: 'phone.bluetooth';
  triggerId?: string;
  event: 'connected' | 'disconnected';
  deviceAddress?: string;
  deviceName?: string;
}

export interface SchedulePhoneChargingTriggerExpr {
  type: 'phone.charging';
  triggerId?: string;
  event: 'started' | 'stopped';
}

export interface SchedulePhoneBatteryTriggerExpr {
  type: 'phone.battery';
  triggerId?: string;
  direction: 'below' | 'above';
  thresholdPercent: number;
}

export interface ScheduleTriggerOrExpr {
  type: 'or';
  children: TriggerExpr[];
}

export interface ScheduleTriggerAndExpr {
  type: 'and';
  /** 滑动时间窗（1–60 整数分钟）。 */
  windowMinutes: number;
  children: TriggerExpr[];
}

export interface ScheduleTriggerNotExpr {
  type: 'not';
  child: TriggerExpr;
}

export type TriggerExpr =
  | ScheduleTimeTriggerExpr
  | ScheduleExternalTriggerExpr
  | ScheduleVehicleProximityTriggerExpr
  | ScheduleVehicleLockTriggerExpr
  | ScheduleVehicleBleTriggerExpr
  | ScheduleVehiclePollTriggerExpr
  | SchedulePhoneWifiTriggerExpr
  | SchedulePhoneBluetoothTriggerExpr
  | SchedulePhoneChargingTriggerExpr
  | SchedulePhoneBatteryTriggerExpr
  | ScheduleTriggerOrExpr
  | ScheduleTriggerAndExpr
  | ScheduleTriggerNotExpr;

export interface ScheduleConditionLeafExpr {
  type: 'condition';
  field: ScheduleConditionField;
  op: ScheduleConditionOperator;
  value: ScheduleConditionValue;
}

export interface ScheduleConditionAndExpr {
  type: 'and';
  children: ConditionExpr[];
}

export interface ScheduleConditionOrExpr {
  type: 'or';
  children: ConditionExpr[];
}

export interface ScheduleConditionNotExpr {
  type: 'not';
  child: ConditionExpr;
}

export type ConditionExpr =
  | ScheduleConditionLeafExpr
  | ScheduleConditionAndExpr
  | ScheduleConditionOrExpr
  | ScheduleConditionNotExpr;

// ── 校验实现 ──────────────────────────────────────────────────────────────────

function fail(
  code: ScheduleExprErrorCode,
  path: string,
  message: string,
  retryHint: string,
  value: unknown,
): ScheduleExprValidationError {
  return { ok: false, code, path, message, retryHint, value };
}

function hasOwn(obj: Record<string, unknown>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(obj, key);
}

function safeDescribe(value: unknown): string {
  if (typeof value === 'string') return JSON.stringify(value);
  if (
    typeof value === 'number' ||
    typeof value === 'boolean' ||
    value === null ||
    value === undefined
  ) {
    return String(value);
  }
  if (typeof value === 'bigint') return `${value.toString()}n`;
  if (typeof value === 'symbol') return value.toString();
  if (typeof value === 'function') return '[function]';
  try {
    const json = JSON.stringify(value);
    if (typeof json === 'string') {
      return json.length > 80 ? `${json.slice(0, 77)}...` : json;
    }
  } catch {
    // fall through
  }
  try {
    return Object.prototype.toString.call(value);
  } catch {
    return '[unprintable]';
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function parseJsonObject(
  input: unknown,
): { ok: true; value: Record<string, unknown> } | ScheduleExprValidationError {
  let raw: unknown = input;
  if (typeof input === 'string') {
    if (input.length > SCHEDULE_EXPR_MAX_JSON_CHARS) {
      return fail(
        'E_EXPR_INVALID_VALUE',
        '$',
        `表达式 JSON 字符串长度超过上限 ${SCHEDULE_EXPR_MAX_JSON_CHARS}`,
        `请精简表达式，JSON 字符串长度不得超过 ${SCHEDULE_EXPR_MAX_JSON_CHARS} 字符`,
        input.slice(0, 80),
      );
    }
    try {
      raw = JSON.parse(input);
    } catch {
      return fail(
        'E_EXPR_INVALID_JSON',
        '$',
        '表达式不是合法 JSON',
        '请输出严格 JSON 对象（不要包含注释、尾随逗号或 Markdown 代码块）',
        input,
      );
    }
  }
  if (!isPlainObject(raw)) {
    return fail(
      'E_EXPR_NOT_OBJECT',
      '$',
      '表达式必须是 JSON 对象',
      '请输出包含 type 字段的 JSON 对象，而不是数组、字符串或 null',
      raw,
    );
  }
  return { ok: true, value: raw };
}

function checkUnknownKeys(
  obj: Record<string, unknown>,
  allowedKeys: readonly string[],
  path: string,
): ScheduleExprValidationError | null {
  const allowed = new Set(allowedKeys);
  for (const key of Object.keys(obj)) {
    if (allowed.has(key)) continue;
    if (isUnverifiedBField(key)) {
      return fail(
        'E_EXPR_UNVERIFIED_FIELD',
        `${path}.${key}`,
        `字段 ${key} 属于 B 档未实证限制字段，暂不开放`,
        '请改用 Tier-A 已实证字段；B 档字段（车内温度、座椅档位、车窗开度、胎压原始值、车速、挡位、充电功率等）需实车验证后再开放',
        obj[key],
      );
    }
    return fail(
      'E_EXPR_UNKNOWN_FIELD',
      `${path}.${key}`,
      `存在未知字段：${key}`,
      `请删除未知字段，仅保留允许字段：${allowedKeys.join(', ')}`,
      obj[key],
    );
  }
  return null;
}

interface ExprState {
  nodes: number;
}

interface TriggerNodeResult {
  error: ScheduleExprValidationError | null;
  hasPositive: boolean;
}

function enterNode(
  state: ExprState,
  depth: number,
  path: string,
  value: unknown,
): ScheduleExprValidationError | null {
  if (depth > SCHEDULE_EXPR_MAX_DEPTH) {
    return fail(
      'E_EXPR_DEPTH_EXCEEDED',
      path,
      `表达式嵌套深度超过上限 ${SCHEDULE_EXPR_MAX_DEPTH} 层`,
      `请减少与/或/非嵌套层级，最多 ${SCHEDULE_EXPR_MAX_DEPTH} 层`,
      value,
    );
  }
  state.nodes += 1;
  if (state.nodes > SCHEDULE_EXPR_MAX_NODES) {
    return fail(
      'E_EXPR_NODE_LIMIT',
      path,
      `表达式节点数超过上限 ${SCHEDULE_EXPR_MAX_NODES}`,
      `请精简表达式，节点总数不得超过 ${SCHEDULE_EXPR_MAX_NODES} 个`,
      value,
    );
  }
  return null;
}

function readType(
  obj: Record<string, unknown>,
  path: string,
): { ok: true; type: string } | ScheduleExprValidationError {
  if (
    !hasOwn(obj, 'type') ||
    obj.type === undefined ||
    obj.type === null ||
    obj.type === ''
  ) {
    return fail(
      'E_EXPR_MISSING_TYPE',
      `${path}.type`,
      '表达式节点缺少 type 字段',
      '每个节点必须提供明确的字符串 type',
      obj.type,
    );
  }
  if (typeof obj.type !== 'string') {
    return fail(
      'E_EXPR_UNKNOWN_TYPE',
      `${path}.type`,
      '表达式节点 type 必须是字符串',
      '请提供受支持的字符串 type',
      obj.type,
    );
  }
  return { ok: true, type: obj.type };
}

function validateChildrenArray(
  obj: Record<string, unknown>,
  path: string,
): { ok: true; children: unknown[] } | ScheduleExprValidationError {
  if (!Array.isArray(obj.children) || obj.children.length === 0) {
    return fail(
      'E_EXPR_EMPTY_CHILDREN',
      `${path}.children`,
      '组合节点 children 必须是非空数组',
      '请至少提供 1 个子节点',
      obj.children,
    );
  }
  return { ok: true, children: obj.children };
}

function validateConditionFieldName(
  raw: unknown,
  path: string,
): { ok: true; spec: ScheduleConditionFieldSpec } | ScheduleExprValidationError {
  if (typeof raw !== 'string' || !raw.trim()) {
    return fail(
      'E_EXPR_INVALID_VALUE',
      path,
      '条件字段 field 必须是非空字符串',
      `请从 Tier-A 已实证字段中选择：${SCHEDULE_TIER_A_CONDITION_FIELDS.map((item) => item.field).join(', ')}`,
      raw,
    );
  }
  const spec = CONDITION_FIELD_MAP.get(raw);
  if (spec) return { ok: true, spec };
  if (isUnverifiedBField(raw)) {
    return fail(
      'E_EXPR_UNVERIFIED_FIELD',
      path,
      `字段 ${raw} 属于 B 档未实证限制字段，暂不开放`,
      '请改用 Tier-A 已实证字段（如 weather.outsideTempC / weather.apparentTempC / vehicle.batteryPercent 等）；B 档字段需实车验证后再开放',
      raw,
    );
  }
  return fail(
    'E_EXPR_UNKNOWN_FIELD',
    path,
    `未知条件字段：${raw}`,
    `请从 Tier-A 已实证字段中选择：${SCHEDULE_TIER_A_CONDITION_FIELDS.map((item) => item.field).join(', ')}`,
    raw,
  );
}

function validateConditionOp(
  spec: ScheduleConditionFieldSpec,
  rawOp: unknown,
  path: string,
): { ok: true; op: ScheduleConditionOperator } | ScheduleExprValidationError {
  if (typeof rawOp !== 'string' || !spec.operators.includes(rawOp as ScheduleConditionOperator)) {
    return fail(
      'E_EXPR_UNKNOWN_OPERATOR',
      path,
      `字段 ${spec.field} 不支持算子 ${safeDescribe(rawOp)}`,
      `允许的算子：${spec.operators.join(' / ')}`,
      rawOp,
    );
  }
  return { ok: true, op: rawOp as ScheduleConditionOperator };
}

function validateConditionValue(
  spec: ScheduleConditionFieldSpec,
  op: ScheduleConditionOperator,
  value: unknown,
  path: string,
): ScheduleExprValidationError | null {
  const isListOp = op === 'in' || op === 'notIn';
  const isBetween = op === 'between';

  if (spec.valueKind === 'boolean') {
    if (typeof value !== 'boolean') {
      return fail(
        'E_EXPR_INVALID_VALUE',
        path,
        `字段 ${spec.field} 需要布尔值`,
        '请将 value 设为 true 或 false',
        value,
      );
    }
    return null;
  }

  if (spec.valueKind === 'number') {
    if (isListOp) {
      if (!spec.allowListOperators) {
        return fail(
          'E_EXPR_UNKNOWN_OPERATOR',
          path,
          `字段 ${spec.field} 不支持列表算子 ${op}`,
          `允许的算子：${spec.operators.join(' / ')}`,
          op,
        );
      }
      if (
        !Array.isArray(value) ||
        value.length === 0 ||
        value.length > SCHEDULE_EXPR_MAX_LIST_ITEMS
      ) {
        return fail(
          'E_EXPR_INVALID_VALUE',
          path,
          `字段 ${spec.field} 的 ${op} 取值必须是非空数字数组且不超过 ${SCHEDULE_EXPR_MAX_LIST_ITEMS} 项`,
          `请提供 1–${SCHEDULE_EXPR_MAX_LIST_ITEMS} 项的非空数字数组，例如 [1, 2, 3]`,
          value,
        );
      }
      for (let index = 0; index < value.length; index += 1) {
        const item = value[index];
        if (typeof item !== 'number' || !Number.isFinite(item)) {
          return fail(
            'E_EXPR_INVALID_VALUE',
            path,
            `字段 ${spec.field} 的数组元素必须是有限数字`,
            '请检查数组中的每个数字',
            item,
          );
        }
        if (spec.integer === true && !Number.isInteger(item)) {
          return fail(
            'E_EXPR_INVALID_VALUE',
            path,
            `字段 ${spec.field} 的数组元素必须是整数`,
            '请使用整数取值',
            item,
          );
        }
        if (spec.min !== undefined && item < spec.min) {
          return fail(
            'E_EXPR_INVALID_VALUE',
            path,
            `字段 ${spec.field} 取值 ${item} 小于下限 ${spec.min}`,
            `请使用 ${spec.min}–${spec.max ?? ''} 范围内的值`,
            item,
          );
        }
        if (spec.max !== undefined && item > spec.max) {
          return fail(
            'E_EXPR_INVALID_VALUE',
            path,
            `字段 ${spec.field} 取值 ${item} 大于上限 ${spec.max}`,
            `请使用 ${spec.min ?? ''}–${spec.max} 范围内的值`,
            item,
          );
        }
      }
      return null;
    }

    if (isBetween) {
      if (
        !Array.isArray(value) ||
        value.length !== 2 ||
        typeof value[0] !== 'number' ||
        typeof value[1] !== 'number'
      ) {
        return fail(
          'E_EXPR_INVALID_VALUE',
          path,
          `字段 ${spec.field} 的 between 取值必须是 [min, max] 两个数字`,
          '请提供 [下限, 上限] 两个数字且下限 ≤ 上限',
          value,
        );
      }
      const [lower, upper] = value as [number, number];
      for (const item of [lower, upper]) {
        if (!Number.isFinite(item)) {
          return fail(
            'E_EXPR_INVALID_VALUE',
            path,
            `字段 ${spec.field} 的 between 取值必须是有限数字`,
            '请提供 [下限, 上限] 两个有限数字',
            item,
          );
        }
        if (spec.integer === true && !Number.isInteger(item)) {
          return fail(
            'E_EXPR_INVALID_VALUE',
            path,
            `字段 ${spec.field} 的 between 取值必须是整数`,
            '请使用整数边界',
            item,
          );
        }
        if (spec.min !== undefined && item < spec.min) {
          return fail(
            'E_EXPR_INVALID_VALUE',
            path,
            `字段 ${spec.field} 取值 ${item} 小于下限 ${spec.min}`,
            `请使用 ${spec.min}–${spec.max ?? ''} 范围内的值`,
            item,
          );
        }
        if (spec.max !== undefined && item > spec.max) {
          return fail(
            'E_EXPR_INVALID_VALUE',
            path,
            `字段 ${spec.field} 取值 ${item} 大于上限 ${spec.max}`,
            `请使用 ${spec.min ?? ''}–${spec.max} 范围内的值`,
            item,
          );
        }
      }
      if (lower > upper) {
        return fail(
          'E_EXPR_INVALID_VALUE',
          path,
          `字段 ${spec.field} 的 between 下限 ${lower} 大于上限 ${upper}`,
          '请保证 [下限, 上限] 顺序正确',
          value,
        );
      }
      return null;
    }

    if (typeof value !== 'number' || !Number.isFinite(value)) {
      return fail(
        'E_EXPR_INVALID_VALUE',
        path,
        `字段 ${spec.field} 需要有限数字`,
        '请将 value 设为有限数字',
        value,
      );
    }
    if (spec.integer === true && !Number.isInteger(value)) {
      return fail(
        'E_EXPR_INVALID_VALUE',
        path,
        `字段 ${spec.field} 需要整数`,
        '请使用整数取值',
        value,
      );
    }
    if (spec.min !== undefined && value < spec.min) {
      return fail(
        'E_EXPR_INVALID_VALUE',
        path,
        `字段 ${spec.field} 取值 ${value} 小于下限 ${spec.min}`,
        `请使用 ${spec.min}–${spec.max ?? ''} 范围内的值`,
        value,
      );
    }
    if (spec.max !== undefined && value > spec.max) {
      return fail(
        'E_EXPR_INVALID_VALUE',
        path,
        `字段 ${spec.field} 取值 ${value} 大于上限 ${spec.max}`,
        `请使用 ${spec.min ?? ''}–${spec.max} 范围内的值`,
        value,
      );
    }
    return null;
  }

  if (spec.valueKind === 'string') {
    if (isListOp) {
      if (
        !Array.isArray(value) ||
        value.length === 0 ||
        value.length > SCHEDULE_EXPR_MAX_LIST_ITEMS
      ) {
        return fail(
          'E_EXPR_INVALID_VALUE',
          path,
          `字段 ${spec.field} 的 ${op} 取值必须是非空字符串数组且不超过 ${SCHEDULE_EXPR_MAX_LIST_ITEMS} 项`,
          `请提供 1–${SCHEDULE_EXPR_MAX_LIST_ITEMS} 项的非空字符串数组`,
          value,
        );
      }
      for (let index = 0; index < value.length; index += 1) {
        const item = value[index];
        if (
          typeof item !== 'string' ||
          !item.trim() ||
          item.length > SCHEDULE_EXPR_MAX_STRING_CHARS
        ) {
          return fail(
            'E_EXPR_INVALID_VALUE',
            path,
            `字段 ${spec.field} 的数组元素必须是长度不超过 ${SCHEDULE_EXPR_MAX_STRING_CHARS} 的非空字符串`,
            `请检查数组中的每个字符串（最长 ${SCHEDULE_EXPR_MAX_STRING_CHARS} 字符）`,
            item,
          );
        }
      }
      return null;
    }
    if (
      typeof value !== 'string' ||
      !value.trim() ||
      value.length > SCHEDULE_EXPR_MAX_STRING_CHARS
    ) {
      return fail(
        'E_EXPR_INVALID_VALUE',
        path,
        `字段 ${spec.field} 需要非空字符串（最长 ${SCHEDULE_EXPR_MAX_STRING_CHARS} 字符）`,
        `请将 value 设为非空字符串，长度不超过 ${SCHEDULE_EXPR_MAX_STRING_CHARS} 字符`,
        value,
      );
    }
    return null;
  }

  if (spec.valueKind === 'enum') {
    const allowed = spec.enumValues ?? [];
    if (isListOp) {
      if (
        !Array.isArray(value) ||
        value.length === 0 ||
        value.length > SCHEDULE_EXPR_MAX_LIST_ITEMS
      ) {
        return fail(
          'E_EXPR_INVALID_VALUE',
          path,
          `字段 ${spec.field} 的 ${op} 取值必须是允许枚举值组成的非空数组且不超过 ${SCHEDULE_EXPR_MAX_LIST_ITEMS} 项`,
          `允许值：${allowed.join(' / ')}`,
          value,
        );
      }
      for (let index = 0; index < value.length; index += 1) {
        const item = value[index];
        if (typeof item !== 'string' || !allowed.includes(item)) {
          return fail(
            'E_EXPR_INVALID_VALUE',
            path,
            `字段 ${spec.field} 的 ${op} 取值包含不允许的枚举值`,
            `允许值：${allowed.join(' / ')}`,
            item,
          );
        }
      }
      return null;
    }
    if (typeof value !== 'string' || !allowed.includes(value)) {
      return fail(
        'E_EXPR_INVALID_VALUE',
        path,
        `字段 ${spec.field} 取值 ${safeDescribe(value)} 不在允许枚举内`,
        `允许值：${allowed.join(' / ')}`,
        value,
      );
    }
    return null;
  }

  if (spec.valueKind === 'favoritePlace') {
    if (!isPlainObject(value)) {
      return fail(
        'E_EXPR_INVALID_VALUE',
        path,
        `字段 ${spec.field} 需要 { name, source } 对象`,
        "请提供 { name: '常用地点名', source: 'parking' | 'phone' }",
        value,
      );
    }
    for (const key of Object.keys(value)) {
      if (key !== 'name' && key !== 'source') {
        return fail(
          'E_EXPR_INVALID_VALUE',
          `${path}.${key}`,
          `常用地点条件存在未知字段：${key}`,
          '仅允许 name 与 source 两个字段',
          value[key],
        );
      }
    }
    if (
      typeof value.name !== 'string' ||
      !value.name.trim() ||
      value.name.length > SCHEDULE_EXPR_MAX_STRING_CHARS
    ) {
      return fail(
        'E_EXPR_INVALID_VALUE',
        `${path}.name`,
        `常用地点条件 name 必须是非空字符串（最长 ${SCHEDULE_EXPR_MAX_STRING_CHARS} 字符）`,
        `请填写常用地点名称，长度不超过 ${SCHEDULE_EXPR_MAX_STRING_CHARS} 字符`,
        value.name,
      );
    }
    if (value.source !== 'parking' && value.source !== 'phone') {
      return fail(
        'E_EXPR_INVALID_VALUE',
        `${path}.source`,
        "常用地点 source 必须是 'parking' 或 'phone'",
        '车位常用地点用 parking，手机定位常用地点用 phone',
        value.source,
      );
    }
    return null;
  }

  return fail(
    'E_EXPR_INVALID_VALUE',
    path,
    `字段 ${spec.field} 取值非法`,
    '请检查字段类型与取值',
    value,
  );
}

// ── TriggerExpr 校验 ──────────────────────────────────────────────────────────

function validateTimeTriggerLeaf(
  obj: Record<string, unknown>,
  path: string,
): ScheduleExprValidationError | null {
  const unknown = checkUnknownKeys(
    obj,
    ['type', 'triggerId', 'kind', 'time', 'expr', 'weekdays', 'windowSeconds'],
    path,
  );
  if (unknown) return unknown;
  const kind = obj.kind;
  if (kind === 'once') {
    return fail(
      'E_EXPR_LEGACY_TRIGGER_KIND',
      `${path}.kind`,
      '旧版一次性触发 once 已停用，禁止新建或新排程',
      '请改用 daily / workdays / weekends / custom / cron 之一',
      kind,
    );
  }
  if (!isActiveScheduleTriggerKind(kind)) {
    return fail(
      'E_EXPR_INVALID_VALUE',
      `${path}.kind`,
      `不支持的时间触发类型：${safeDescribe(kind)}`,
      `允许值：${SCHEDULE_ACTIVE_TRIGGER_KINDS.join(' / ')}（禁止 once）`,
      kind,
    );
  }
  if (obj.windowSeconds !== undefined) {
    if (
      typeof obj.windowSeconds !== 'number' ||
      !Number.isInteger(obj.windowSeconds) ||
      obj.windowSeconds < 0 ||
      obj.windowSeconds > 3600
    ) {
      return fail(
        'E_EXPR_INVALID_VALUE',
        `${path}.windowSeconds`,
        'windowSeconds 必须是 0–3600 的整数秒',
        '请填写 0 到 3600 之间的整数秒，或省略该字段',
        obj.windowSeconds,
      );
    }
  }
  if (kind === 'cron') {
    if (obj.time !== undefined || obj.weekdays !== undefined) {
      return fail(
        'E_EXPR_INVALID_VALUE',
        path,
        'cron 触发禁止同时设置 time 或 weekdays',
        'cron 仅使用 expr 字段；时间/星期条件请改用 daily/workdays/weekends/custom',
        obj.time ?? obj.weekdays,
      );
    }
    const cron = validateScheduleCronExpression(obj.expr);
    if (!cron.ok) {
      return fail(
        'E_EXPR_INVALID_CRON',
        `${path}.expr`,
        `Cron 表达式非法（${cron.code}）：${cron.message}`,
        '请提供标准 5 段 Cron（minute hour dom month dow，例如 "0 7 * * 1-5"）；禁止 @macro、英文星期、?/L/W/#、*/0、越界与倒序区间',
        obj.expr,
      );
    }
    return null;
  }
  if (obj.expr !== undefined) {
    return fail(
      'E_EXPR_INVALID_VALUE',
      `${path}.expr`,
      `kind=${kind} 时禁止设置 expr`,
      '仅 kind=cron 使用 expr；其他类型请使用 time/weekdays',
      obj.expr,
    );
  }
  if (typeof obj.time !== 'string' || !/^([01]\d|2[0-3]):[0-5]\d$/.test(obj.time)) {
    return fail(
      'E_EXPR_INVALID_VALUE',
      `${path}.time`,
      'time 必须是 24 小时制 HH:mm',
      '请提供 HH:mm 格式时间，例如 "07:30"',
      obj.time,
    );
  }
  if (kind === 'custom') {
    const weekdays = obj.weekdays;
    let validWeekdays = Array.isArray(weekdays) && weekdays.length > 0;
    if (validWeekdays && Array.isArray(weekdays)) {
      for (let index = 0; index < weekdays.length; index += 1) {
        const day = weekdays[index];
        if (
          typeof day !== 'number' ||
          !Number.isInteger(day) ||
          day < 0 ||
          day > 6
        ) {
          validWeekdays = false;
          break;
        }
      }
    }
    if (!validWeekdays) {
      return fail(
        'E_EXPR_INVALID_VALUE',
        `${path}.weekdays`,
        'custom 触发必须提供 0–6 的星期数组',
        '请提供非空数组，0=周日 … 6=周六',
        obj.weekdays,
      );
    }
  } else if (obj.weekdays !== undefined) {
    return fail(
      'E_EXPR_INVALID_VALUE',
      `${path}.weekdays`,
      `kind=${kind} 时禁止设置 weekdays`,
      '仅 kind=custom 使用 weekdays',
      obj.weekdays,
    );
  }
  return null;
}

function validateVehiclePollLeaf(
  obj: Record<string, unknown>,
  path: string,
): ScheduleExprValidationError | null {
  const unknown = checkUnknownKeys(
    obj,
    ['type', 'triggerId', 'field', 'op', 'value', 'intervalMinutes'],
    path,
  );
  if (unknown) return unknown;
  if (obj.intervalMinutes !== undefined) {
    if (
      typeof obj.intervalMinutes !== 'number' ||
      !(SCHEDULE_POLL_INTERVAL_MINUTES as readonly number[]).includes(obj.intervalMinutes)
    ) {
      return fail(
        'E_EXPR_INVALID_VALUE',
        `${path}.intervalMinutes`,
        `轮询间隔 ${safeDescribe(obj.intervalMinutes)} 分钟不受支持`,
        `仅允许 ${SCHEDULE_POLL_INTERVAL_MINUTES.join(' / ')} 分钟档位（缺省 30 分钟）`,
        obj.intervalMinutes,
      );
    }
  }
  const field = validateConditionFieldName(obj.field, `${path}.field`);
  if (!field.ok) return field;
  if (!(SCHEDULE_POLLABLE_VEHICLE_FIELDS as readonly string[]).includes(field.spec.field)) {
    const isVehicleField = field.spec.field.startsWith('vehicle.');
    return fail(
      'E_EXPR_INVALID_VALUE',
      `${path}.field`,
      isVehicleField
        ? `轮询触发不支持车辆字段：${field.spec.field}`
        : `轮询触发不支持非车辆字段：${field.spec.field}`,
      isVehicleField
        ? '该字段仅支持作为限制条件（ConditionExpr），不可用于低频云端车况轮询触发；vehicle.poll 仅支持 READ_STATUS 可获取的车辆状态字段（车锁/门窗/尾门/充电/电量/胎压/空调/哨兵等）'
        : '低频车况轮询仅支持 READ_STATUS 可获取的车辆状态字段（车锁/门窗/尾门/充电/电量/胎压/空调/哨兵等）',
      field.spec.field,
    );
  }
  const op = validateConditionOp(field.spec, obj.op, `${path}.op`);
  if (!op.ok) return op;
  if (!hasOwn(obj, 'value')) {
    return fail(
      'E_EXPR_INVALID_VALUE',
      `${path}.value`,
      '轮询触发缺少 value',
      '请为轮询字段提供合法比较值',
      undefined,
    );
  }
  return validateConditionValue(field.spec, op.op, obj.value, `${path}.value`);
}

function validateTriggerIdField(
  obj: Record<string, unknown>,
  path: string,
): ScheduleExprValidationError | null {
  if (!hasOwn(obj, 'triggerId')) return null;
  const triggerId = obj.triggerId;
  if (
    typeof triggerId !== 'string' ||
    !triggerId.trim() ||
    triggerId.length > SCHEDULE_EXPR_MAX_STRING_CHARS
  ) {
    return fail(
      'E_EXPR_INVALID_VALUE',
      `${path}.triggerId`,
      `triggerId 必须是非空字符串（最长 ${SCHEDULE_EXPR_MAX_STRING_CHARS} 字符）`,
      '请提供 trim 后非空的 triggerId，或省略该字段',
      triggerId,
    );
  }
  return null;
}

function validateTriggerLeaf(
  type: string,
  obj: Record<string, unknown>,
  path: string,
): ScheduleExprValidationError | null {
  const triggerIdError = validateTriggerIdField(obj, path);
  if (triggerIdError) return triggerIdError;
  if (type === 'time') return validateTimeTriggerLeaf(obj, path);
  if (type === 'external') return checkUnknownKeys(obj, ['type', 'triggerId'], path);
  if (type === 'vehicle.proximity') {
    const unknown = checkUnknownKeys(obj, ['type', 'triggerId', 'event', 'maxDistanceM'], path);
    if (unknown) return unknown;
    if (obj.event !== 'near' && obj.event !== 'leave') {
      return fail(
        'E_EXPR_INVALID_VALUE',
        `${path}.event`,
        "vehicle.proximity.event 必须是 'near' 或 'leave'",
        '靠近车辆用 near，离开车辆用 leave',
        obj.event,
      );
    }
    if (obj.maxDistanceM !== undefined) {
      if (
        typeof obj.maxDistanceM !== 'number' ||
        !Number.isFinite(obj.maxDistanceM) ||
        obj.maxDistanceM <= 0 ||
        obj.maxDistanceM > 1000
      ) {
        return fail(
          'E_EXPR_INVALID_VALUE',
          `${path}.maxDistanceM`,
          'maxDistanceM 必须是 0–1000 之间的有限正数',
          '请填写大于 0 且不超过 1000 的距离（米），或省略该字段',
          obj.maxDistanceM,
        );
      }
    }
    return null;
  }
  if (type === 'vehicle.lock') {
    const unknown = checkUnknownKeys(obj, ['type', 'triggerId', 'event'], path);
    if (unknown) return unknown;
    if (
      obj.event !== 'auto_unlock' &&
      obj.event !== 'auto_lock' &&
      obj.event !== 'lock' &&
      obj.event !== 'unlock'
    ) {
      return fail(
        'E_EXPR_INVALID_VALUE',
        `${path}.event`,
        `vehicle.lock.event 非法：${safeDescribe(obj.event)}`,
        "允许值：'auto_unlock' / 'auto_lock' / 'lock' / 'unlock'",
        obj.event,
      );
    }
    return null;
  }
  if (type === 'vehicle.ble') {
    const unknown = checkUnknownKeys(obj, ['type', 'triggerId', 'event'], path);
    if (unknown) return unknown;
    if (obj.event !== 'connected' && obj.event !== 'disconnected') {
      return fail(
        'E_EXPR_INVALID_VALUE',
        `${path}.event`,
        "vehicle.ble.event 必须是 'connected' 或 'disconnected'",
        "请使用 'connected' 或 'disconnected'",
        obj.event,
      );
    }
    return null;
  }
  if (type === 'vehicle.poll') return validateVehiclePollLeaf(obj, path);
  if (type === 'phone.wifi') {
    const unknown = checkUnknownKeys(obj, ['type', 'triggerId', 'event', 'ssid'], path);
    if (unknown) return unknown;
    if (obj.event !== 'connected' && obj.event !== 'disconnected') {
      return fail(
        'E_EXPR_INVALID_VALUE',
        `${path}.event`,
        "phone.wifi.event 必须是 'connected' 或 'disconnected'",
        "请使用 'connected' 或 'disconnected'",
        obj.event,
      );
    }
    if (
      obj.ssid !== undefined &&
      (typeof obj.ssid !== 'string' ||
        !obj.ssid.trim() ||
        obj.ssid.length > SCHEDULE_EXPR_MAX_STRING_CHARS)
    ) {
      return fail(
        'E_EXPR_INVALID_VALUE',
        `${path}.ssid`,
        `phone.wifi.ssid 必须是非空字符串（最长 ${SCHEDULE_EXPR_MAX_STRING_CHARS} 字符）`,
        `请填写具体 Wi-Fi 名称（最长 ${SCHEDULE_EXPR_MAX_STRING_CHARS} 字符），或省略该字段表示任意 Wi-Fi`,
        obj.ssid,
      );
    }
    return null;
  }
  if (type === 'phone.bluetooth') {
    const unknown = checkUnknownKeys(
      obj,
      ['type', 'triggerId', 'event', 'deviceAddress', 'deviceName'],
      path,
    );
    if (unknown) return unknown;
    if (obj.event !== 'connected' && obj.event !== 'disconnected') {
      return fail(
        'E_EXPR_INVALID_VALUE',
        `${path}.event`,
        "phone.bluetooth.event 必须是 'connected' 或 'disconnected'",
        "请使用 'connected' 或 'disconnected'",
        obj.event,
      );
    }
    for (const key of ['deviceAddress', 'deviceName'] as const) {
      const value = obj[key];
      if (
        value !== undefined &&
        (typeof value !== 'string' ||
          !value.trim() ||
          value.length > SCHEDULE_EXPR_MAX_STRING_CHARS)
      ) {
        return fail(
          'E_EXPR_INVALID_VALUE',
          `${path}.${key}`,
          `${key} 必须是非空字符串（最长 ${SCHEDULE_EXPR_MAX_STRING_CHARS} 字符）`,
          '请填写已配对蓝牙设备地址或名称，或省略该字段',
          value,
        );
      }
    }
    return null;
  }
  if (type === 'phone.charging') {
    const unknown = checkUnknownKeys(obj, ['type', 'triggerId', 'event'], path);
    if (unknown) return unknown;
    if (obj.event !== 'started' && obj.event !== 'stopped') {
      return fail(
        'E_EXPR_INVALID_VALUE',
        `${path}.event`,
        "phone.charging.event 必须是 'started' 或 'stopped'",
        "手机开始充电用 'started'，停止充电用 'stopped'",
        obj.event,
      );
    }
    return null;
  }
  if (type === 'phone.battery') {
    const unknown = checkUnknownKeys(
      obj,
      ['type', 'triggerId', 'direction', 'thresholdPercent'],
      path,
    );
    if (unknown) return unknown;
    if (obj.direction !== 'below' && obj.direction !== 'above') {
      return fail(
        'E_EXPR_INVALID_VALUE',
        `${path}.direction`,
        "phone.battery.direction 必须是 'below' 或 'above'",
        "电量跌破阈值用 'below'，升破阈值用 'above'",
        obj.direction,
      );
    }
    if (
      typeof obj.thresholdPercent !== 'number' ||
      !Number.isFinite(obj.thresholdPercent) ||
      obj.thresholdPercent < 0 ||
      obj.thresholdPercent > 100
    ) {
      return fail(
        'E_EXPR_INVALID_VALUE',
        `${path}.thresholdPercent`,
        'thresholdPercent 必须是 0–100 的有限数字',
        '请填写 0 到 100 之间的电量阈值',
        obj.thresholdPercent,
      );
    }
    return null;
  }
  return fail(
    'E_EXPR_UNKNOWN_TYPE',
    `${path}.type`,
    `不支持的触发节点类型：${type}`,
    "允许的 type：time / external / vehicle.proximity / vehicle.lock / vehicle.ble / vehicle.poll / phone.wifi / phone.bluetooth / phone.charging / phone.battery / or / and / not",
    type,
  );
}

function validateTriggerNode(
  raw: unknown,
  path: string,
  depth: number,
  state: ExprState,
): TriggerNodeResult {
  const nodeError = enterNode(state, depth, path, raw);
  if (nodeError) return { error: nodeError, hasPositive: false };
  if (!isPlainObject(raw)) {
    return {
      error: fail(
        'E_EXPR_NOT_OBJECT',
        path,
        '表达式节点必须是 JSON 对象',
        '请为每个节点提供包含 type 的 JSON 对象',
        raw,
      ),
      hasPositive: false,
    };
  }
  const typeResult = readType(raw, path);
  if (!typeResult.ok) return { error: typeResult, hasPositive: false };
  const type = typeResult.type;

  if (type === 'or' || type === 'and') {
    const allowed =
      type === 'and' ? ['type', 'windowMinutes', 'children'] : ['type', 'children'];
    const unknown = checkUnknownKeys(raw, allowed, path);
    if (unknown) return { error: unknown, hasPositive: false };
    if (type === 'and') {
      const windowMinutes = raw.windowMinutes;
      if (
        typeof windowMinutes !== 'number' ||
        !Number.isInteger(windowMinutes) ||
        windowMinutes < SCHEDULE_TRIGGER_AND_WINDOW_MIN_MINUTES ||
        windowMinutes > SCHEDULE_TRIGGER_AND_WINDOW_MAX_MINUTES
      ) {
        return {
          error: fail(
            'E_EXPR_WINDOW_MINUTES',
            `${path}.windowMinutes`,
            `AND 滑动窗 windowMinutes 非法：${safeDescribe(windowMinutes)}`,
            `windowMinutes 必须是 ${SCHEDULE_TRIGGER_AND_WINDOW_MIN_MINUTES}–${SCHEDULE_TRIGGER_AND_WINDOW_MAX_MINUTES} 的整数分钟`,
            windowMinutes,
          ),
          hasPositive: false,
        };
      }
    }
    const children = validateChildrenArray(raw, path);
    if (!children.ok) return { error: children, hasPositive: false };
    let anyPositive = false;
    for (let index = 0; index < children.children.length; index += 1) {
      const childResult = validateTriggerNode(
        children.children[index],
        `${path}.children[${index}]`,
        depth + 1,
        state,
      );
      if (childResult.error) return { error: childResult.error, hasPositive: false };
      if (type === 'or' && !childResult.hasPositive) {
        return {
          error: fail(
            'E_EXPR_NO_POSITIVE_TRIGGER',
            `${path}.children[${index}]`,
            'OR 分支缺少正向驱动触发（不允许孤立 NOT 或全 NOT 的 AND 分支）',
            '请为该 OR 分支加入至少一个正向触发叶子（如 time / external / phone.* / vehicle.*）',
            children.children[index],
          ),
          hasPositive: false,
        };
      }
      if (childResult.hasPositive) anyPositive = true;
    }
    if (type === 'and' && !anyPositive) {
      return {
        error: fail(
          'E_EXPR_NO_POSITIVE_TRIGGER',
          `${path}.children`,
          'AND 组合至少需要 1 个正向驱动触发分支（不能全部被 NOT 抑制）',
          '请为 AND 加入至少一个正向触发叶子（如 time / external / phone.* / vehicle.*）',
          children.children,
        ),
        hasPositive: false,
      };
    }
    return { error: null, hasPositive: true };
  }

  if (type === 'not') {
    const unknown = checkUnknownKeys(raw, ['type', 'child'], path);
    if (unknown) return { error: unknown, hasPositive: false };
    if (!hasOwn(raw, 'child')) {
      return {
        error: fail(
          'E_EXPR_INVALID_VALUE',
          `${path}.child`,
          'NOT 节点缺少 child',
          '请在 child 中提供被静默抑制的子表达式',
          undefined,
        ),
        hasPositive: false,
      };
    }
    const childResult = validateTriggerNode(raw.child, `${path}.child`, depth + 1, state);
    if (childResult.error) return { error: childResult.error, hasPositive: false };
    // NOT 为静默抑制，不贡献正向驱动分支（抑制单调，不做双重否定翻转）。
    return { error: null, hasPositive: false };
  }

  const leafError = validateTriggerLeaf(type, raw, path);
  if (leafError) return { error: leafError, hasPositive: false };
  return { error: null, hasPositive: true };
}

// ── ConditionExpr 校验 ────────────────────────────────────────────────────────

function validateConditionLeaf(
  obj: Record<string, unknown>,
  path: string,
): ScheduleExprValidationError | null {
  const unknown = checkUnknownKeys(obj, ['type', 'field', 'op', 'value'], path);
  if (unknown) return unknown;
  const field = validateConditionFieldName(obj.field, `${path}.field`);
  if (!field.ok) return field;
  const op = validateConditionOp(field.spec, obj.op, `${path}.op`);
  if (!op.ok) return op;
  if (!hasOwn(obj, 'value')) {
    return fail(
      'E_EXPR_INVALID_VALUE',
      `${path}.value`,
      `条件 ${field.spec.field} 缺少 value`,
      '请为条件提供合法比较值',
      undefined,
    );
  }
  return validateConditionValue(field.spec, op.op, obj.value, `${path}.value`);
}

function validateConditionNode(
  raw: unknown,
  path: string,
  depth: number,
  state: ExprState,
): ScheduleExprValidationError | null {
  const nodeError = enterNode(state, depth, path, raw);
  if (nodeError) return nodeError;
  if (!isPlainObject(raw)) {
    return fail(
      'E_EXPR_NOT_OBJECT',
      path,
      '表达式节点必须是 JSON 对象',
      '请为每个节点提供包含 type 的 JSON 对象',
      raw,
    );
  }
  const typeResult = readType(raw, path);
  if (!typeResult.ok) return typeResult;
  const type = typeResult.type;

  if (type === 'and' || type === 'or') {
    const unknown = checkUnknownKeys(raw, ['type', 'children'], path);
    if (unknown) return unknown;
    const children = validateChildrenArray(raw, path);
    if (!children.ok) return children;
    for (let index = 0; index < children.children.length; index += 1) {
      const childError = validateConditionNode(
        children.children[index],
        `${path}.children[${index}]`,
        depth + 1,
        state,
      );
      if (childError) return childError;
    }
    return null;
  }

  if (type === 'not') {
    const unknown = checkUnknownKeys(raw, ['type', 'child'], path);
    if (unknown) return unknown;
    if (!hasOwn(raw, 'child')) {
      return fail(
        'E_EXPR_INVALID_VALUE',
        `${path}.child`,
        'NOT 节点缺少 child',
        '请在 child 中提供被取反的子条件',
        undefined,
      );
    }
    return validateConditionNode(raw.child, `${path}.child`, depth + 1, state);
  }

  if (type === 'condition') return validateConditionLeaf(raw, path);

  return fail(
    'E_EXPR_UNKNOWN_TYPE',
    `${path}.type`,
    `不支持的限制条件节点类型：${type}`,
    "允许的 type：condition / and / or / not",
    type,
  );
}

// ── 公共入口 ──────────────────────────────────────────────────────────────────

/** 校验 TriggerExpr：接受 JSON 字符串或已解析对象，绝不抛未捕获异常。 */
export function validateTriggerExprJson(
  input: unknown,
): ScheduleExprValidationResult<TriggerExpr> {
  const parsed = parseJsonObject(input);
  if (!parsed.ok) return parsed;
  const root = parsed.value;
  if (hasOwn(root, 'type') && root.type === 'not') {
    return fail(
      'E_EXPR_ROOT_NOT',
      '$.type',
      'TriggerExpr 顶层禁止纯 NOT（整棵树至少需要 1 个正向驱动分支）',
      '请在 NOT 外再包一层 OR/AND，并加入至少一个正向触发分支（如 time / external / phone.*）',
      root.type,
    );
  }
  const state: ExprState = { nodes: 0 };
  const outcome = validateTriggerNode(root, '$', 0, state);
  if (outcome.error) return outcome.error;
  if (!outcome.hasPositive) {
    return fail(
      'E_EXPR_NO_POSITIVE_TRIGGER',
      '$',
      'TriggerExpr 整棵树缺少正向驱动分支（不能全部被 NOT 抑制）',
      '至少保留一个不在 NOT 下的正向触发叶子（如 time / external / phone.* / vehicle.*）',
      root,
    );
  }
  return { ok: true, value: root as unknown as TriggerExpr };
}

/** 校验 ConditionExpr：接受 JSON 字符串或已解析对象，绝不抛未捕获异常。 */
export function validateConditionExprJson(
  input: unknown,
): ScheduleExprValidationResult<ConditionExpr> {
  const parsed = parseJsonObject(input);
  if (!parsed.ok) return parsed;
  const state: ExprState = { nodes: 0 };
  const error = validateConditionNode(parsed.value, '$', 0, state);
  if (error) return error;
  return { ok: true, value: parsed.value as unknown as ConditionExpr };
}
