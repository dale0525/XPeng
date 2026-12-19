/**
 * 车型体检快照的纯逻辑层（Issue #20 · Spec §3.1 / §3.4 / §3.5）。
 *
 * 这里只有常量、类型与纯函数：不 import react-native、不 import ./native、不碰存储与网络，
 * 因此可以被 `node --test` 直接加载。存储（SharedPreferences 分桶、去抖落盘）与 App 接线
 * 在 `health-snapshot-store.ts`（W2）；本文件只负责：
 * - 快照 schema 的解析 / 序列化 / 裁剪（≤ 8000 字符/桶）；
 * - 把已脱敏的诊断日志行压缩成快照补丁（vehiclefunctions / statusschema 只留摘要）；
 * - 链路环的追加（截断 / 连续重复合并 / 丢最旧）；
 * - keyMeta 节流判定与云端钥匙元数据形状摘要（只出形状/存在性/数量/8 位 hex 哈希）；
 * - 体检报告渲染（≤ 4000 字符，确定性，且输出前再过一道脱敏 + 材料段预擦）。
 *
 * 隐私红线：本文件任何路径都不复制原始 vin / uid / mac / macAddress / name / partNo /
 * nickName / deviceId / userId / shareFrom / cardNo / effectiveTime / validTime / createTime /
 * updateTime 值；`summarize*` 只输出 fieldShapes（键名+类型/长度）、布尔存在性、数量、
 * status 数值枚举与 8 位 hex 哈希。`renderHealthReport` 末尾也会统一过脱敏器兜底。
 */
import {
  createRedactor,
  fieldShape,
  fieldShapes,
  shortHash,
} from '@xpeng/protocol/src/diagnostic-log.ts';
import type { BleTier } from '@xpeng/protocol/src/vehicle-capability.ts';

export const HEALTH_SNAPSHOT_VERSION = 1;
export const HEALTH_SNAPSHOT_MAX_CHARS = 8000; // 单桶序列化 JSON 上限
export const HEALTH_TRACE_MAX_LINES = 24; // BLE 链路环
export const HEALTH_CLOUD_TRACE_MAX_LINES = 12; // 云控链路环
export const HEALTH_TRACE_LINE_MAX_CHARS = 180;
export const HEALTH_REPORT_MAX_CHARS = 4000; // 复制/分享报告上限
export const HEALTH_BUCKET_MAX = 8; // LRU 桶上限
export const HEALTH_KEY_META_TTL_MS = 24 * 3600_000;
export const HEALTH_KEY_META_FAIL_TTL_MS = 6 * 3600_000;

/** 快照里保存的单条链路行：`at` = epoch ms；`line` = 已脱敏单行（≤180 字符）。 */
export interface TraceLine {
  at: number;
  line: string;
}

/** 云端钥匙元数据概况（仅 unsupported 车型；全部为形状/存在性/数量/哈希）。 */
export interface KeyMetaSnapshot {
  at: number;
  result: 'ok' | 'partial' | 'error';
  createCheck?: { hasBleKey: boolean | null; hasNfcPhoneKey: boolean | null; fields: string };
  cardInfo?: { cardCount: number; fields: string; cardNoHashes: string[]; statuses: number[] };
  bleInfo?: {
    slaveCount: number;
    fields: string;
    slaveFields: string;
    macHash: string | null;
    hasPartNo: boolean;
    hvShape: string | null;
  };
}

export interface HealthSnapshot {
  v: 1;
  bucket: string; // 安装级盐哈希（8 位 hex），绝不存明文 VIN
  updatedAt: number; // epoch ms
  typeCode: string; // 最近一次已知车型代号（非隐私）
  cloud: {
    cloudCap?: string; // 脱敏后的 `cloudcap …` 行（≤400）
    vehicleFunctions?: { type: string; total: number; on: string[]; at: number };
    statusSchema?: { fields: number; domains: string; sig: string; at: number };
    remoteCapabilities?: {
      result: 'ok' | 'error';
      count?: number;
      keys?: string[];
      code?: number;
      shape?: string;
      at: number;
    };
    keyMeta?: KeyMetaSnapshot; // 仅 unsupported 车型
  };
  ble: {
    cap?: {
      typeCode: string;
      bleKeyVersion: number | null;
      mtu: number | null;
      findCar: boolean | null;
      mqttTrunk: boolean | null;
      tier: BleTier;
      at: number;
    };
    trace: TraceLine[]; // gatt / auth / ctl / msgid / fallback
  };
  cloudTrace: TraceLine[]; // cloudcmd / cloudack / cloudreject / clouddiff
}

/**
 * `compactDiagLineForSnapshot` 的返回值：只带本次行对应的字段，由调用方（store）
 * 合并进当前桶的 `HealthSnapshot`。
 *
 * - `cloud`：合并进 `snapshot.cloud`（浅合并，同键覆盖）；
 * - `bleCap`：覆盖 `snapshot.ble.cap`；
 * - `bleTrace`：追加进 `snapshot.ble.trace`（走 `appendTraceLine`）；
 * - `cloudTrace`：追加进 `snapshot.cloudTrace`（走 `appendTraceLine`）。
 */
export interface SnapshotPatch {
  cloud?: Partial<HealthSnapshot['cloud']>;
  bleCap?: NonNullable<HealthSnapshot['ble']['cap']>;
  bleTrace?: TraceLine;
  cloudTrace?: TraceLine;
}

// ---- 基础校验 / 归一化 ----------------------------------------------------------------

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function asFiniteNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function asString(value: unknown): string | null {
  return typeof value === 'string' ? value : null;
}

function normalizeLineText(line: string, maxChars: number): string {
  const collapsed = line.replace(/\s*\r?\n\s*/g, ' ').trim();
  return collapsed.slice(0, Math.max(0, maxChars));
}

function normalizeTraceList(value: unknown, maxLines: number): TraceLine[] {
  if (!Array.isArray(value)) return [];
  const out: TraceLine[] = [];
  for (const item of value) {
    if (!isRecord(item)) continue;
    const at = asFiniteNumber(item.at);
    const line = asString(item.line);
    if (at === null || line === null) continue;
    out.push({ at, line: normalizeLineText(line, HEALTH_TRACE_LINE_MAX_CHARS) });
  }
  return out.slice(-maxLines);
}

function normalizeKeyMeta(value: unknown): KeyMetaSnapshot | undefined {
  if (!isRecord(value)) return undefined;
  const at = asFiniteNumber(value.at);
  const result = value.result;
  if (at === null || (result !== 'ok' && result !== 'partial' && result !== 'error')) {
    return undefined;
  }
  const out: KeyMetaSnapshot = { at, result };
  if (isRecord(value.createCheck)) {
    const cc = value.createCheck;
    out.createCheck = {
      hasBleKey: typeof cc.hasBleKey === 'boolean' ? cc.hasBleKey : null,
      hasNfcPhoneKey: typeof cc.hasNfcPhoneKey === 'boolean' ? cc.hasNfcPhoneKey : null,
      fields: (asString(cc.fields) ?? '-').slice(0, 400),
    };
  }
  if (isRecord(value.cardInfo)) {
    const ci = value.cardInfo;
    out.cardInfo = {
      cardCount: asFiniteNumber(ci.cardCount) ?? 0,
      fields: (asString(ci.fields) ?? '-').slice(0, 400),
      cardNoHashes: Array.isArray(ci.cardNoHashes)
        ? ci.cardNoHashes
            .filter((h): h is string => typeof h === 'string')
            .slice(0, 8)
            .map((h) => h.slice(0, 16))
        : [],
      statuses: Array.isArray(ci.statuses)
        ? ci.statuses
            .filter((s): s is number => typeof s === 'number' && Number.isFinite(s))
            .slice(0, 32)
        : [],
    };
  }
  if (isRecord(value.bleInfo)) {
    const bi = value.bleInfo;
    out.bleInfo = {
      slaveCount: asFiniteNumber(bi.slaveCount) ?? 0,
      fields: (asString(bi.fields) ?? '-').slice(0, 400),
      slaveFields: (asString(bi.slaveFields) ?? '-').slice(0, 400),
      macHash: asString(bi.macHash)?.slice(0, 16) ?? null,
      hasPartNo: bi.hasPartNo === true,
      hvShape: asString(bi.hvShape)?.slice(0, 64) ?? null,
    };
  }
  return out;
}

function normalizeCloud(value: unknown): HealthSnapshot['cloud'] {
  if (!isRecord(value)) return {};
  const out: HealthSnapshot['cloud'] = {};
  if (typeof value.cloudCap === 'string' && value.cloudCap) {
    out.cloudCap = normalizeLineText(value.cloudCap, 400);
  }
  if (isRecord(value.vehicleFunctions)) {
    const vf = value.vehicleFunctions;
    const on = Array.isArray(vf.on)
      ? vf.on
          .filter((k): k is string => typeof k === 'string' && /^[A-Za-z0-9_.-]+$/.test(k))
          .slice(0, 512)
      : [];
    out.vehicleFunctions = {
      type: (asString(vf.type) ?? '-').slice(0, 16),
      total: asFiniteNumber(vf.total) ?? on.length,
      on,
      at: asFiniteNumber(vf.at) ?? 0,
    };
  }
  if (isRecord(value.statusSchema)) {
    const ss = value.statusSchema;
    out.statusSchema = {
      fields: asFiniteNumber(ss.fields) ?? 0,
      domains: (asString(ss.domains) ?? '-').slice(0, 400),
      sig: (asString(ss.sig) ?? '-').slice(0, 32),
      at: asFiniteNumber(ss.at) ?? 0,
    };
  }
  if (isRecord(value.remoteCapabilities)) {
    const rc = value.remoteCapabilities;
    const result = rc.result === 'ok' || rc.result === 'error' ? rc.result : null;
    if (result) {
      const entry: NonNullable<HealthSnapshot['cloud']['remoteCapabilities']> = {
        result,
        at: asFiniteNumber(rc.at) ?? 0,
      };
      if (result === 'ok') {
        const keys = Array.isArray(rc.keys)
          ? rc.keys
              .filter((k): k is string => typeof k === 'string' && /^[A-Z0-9_]+$/.test(k))
              .slice(0, 256)
          : undefined;
        if (keys) entry.keys = keys;
        const count = asFiniteNumber(rc.count);
        entry.count = count ?? keys?.length ?? 0;
      } else {
        const code = asFiniteNumber(rc.code);
        if (code !== null) entry.code = code;
        const shape = asString(rc.shape);
        if (shape !== null) entry.shape = shape.slice(0, 400);
      }
      out.remoteCapabilities = entry;
    }
  }
  const keyMeta = normalizeKeyMeta(value.keyMeta);
  if (keyMeta) out.keyMeta = keyMeta;
  return out;
}

function normalizeBle(value: unknown): HealthSnapshot['ble'] {
  if (!isRecord(value)) return { trace: [] };
  const out: HealthSnapshot['ble'] = {
    trace: normalizeTraceList(value.trace, HEALTH_TRACE_MAX_LINES),
  };
  if (isRecord(value.cap)) {
    const cap = value.cap;
    const tier: BleTier =
      cap.tier === 'verified' || cap.tier === 'theoretical' || cap.tier === 'unsupported'
        ? cap.tier
        : 'unsupported';
    out.cap = {
      typeCode: (asString(cap.typeCode) ?? '-').slice(0, 16),
      bleKeyVersion: asFiniteNumber(cap.bleKeyVersion),
      mtu: asFiniteNumber(cap.mtu),
      findCar: typeof cap.findCar === 'boolean' ? cap.findCar : null,
      mqttTrunk: typeof cap.mqttTrunk === 'boolean' ? cap.mqttTrunk : null,
      tier,
      at: asFiniteNumber(cap.at) ?? 0,
    };
  }
  return out;
}

// ---- schema 解析 / 序列化 / 裁剪 -------------------------------------------------------

/**
 * 解析落盘 JSON。坏 JSON / 非对象 / 版本不符一律返回 `null`（调用方建空桶）。
 * 结构上宽容归一（缺失数组补空、非法子字段丢弃），保证后续纯函数不因脏数据抛异常。
 */
export function parseHealthSnapshot(raw: string | null): HealthSnapshot | null {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!isRecord(parsed)) return null;
  if (parsed.v !== HEALTH_SNAPSHOT_VERSION) return null;
  const bucket = asString(parsed.bucket)?.slice(0, 32) ?? '';
  if (!bucket) return null;
  return {
    v: HEALTH_SNAPSHOT_VERSION,
    bucket,
    updatedAt: asFiniteNumber(parsed.updatedAt) ?? 0,
    typeCode: (asString(parsed.typeCode) ?? '').slice(0, 16),
    cloud: normalizeCloud(parsed.cloud),
    ble: normalizeBle(parsed.ble),
    cloudTrace: normalizeTraceList(parsed.cloudTrace, HEALTH_CLOUD_TRACE_MAX_LINES),
  };
}

/** 浅拷贝 + 归一化，保证 `trimSnapshot` 是纯函数（不改调用方对象）。 */
function cloneSnapshot(snapshot: HealthSnapshot): HealthSnapshot {
  const raw = JSON.stringify(snapshot);
  const parsed = parseHealthSnapshot(raw);
  if (parsed) return parsed;
  // 调用方传入了不符合 schema 的对象：退回到逐字段归一。
  return {
    v: HEALTH_SNAPSHOT_VERSION,
    bucket: asString(snapshot?.bucket)?.slice(0, 32) ?? '',
    updatedAt: asFiniteNumber(snapshot?.updatedAt) ?? 0,
    typeCode: (asString(snapshot?.typeCode) ?? '').slice(0, 16),
    cloud: normalizeCloud(snapshot?.cloud),
    ble: normalizeBle(snapshot?.ble),
    cloudTrace: normalizeTraceList(snapshot?.cloudTrace, HEALTH_CLOUD_TRACE_MAX_LINES),
  };
}

/**
 * 裁剪快照，保证序列化 JSON ≤ `HEALTH_SNAPSHOT_MAX_CHARS`（8000）。
 *
 * 裁剪顺序：旧 ble trace → 旧 cloudTrace → 截断 `vehicleFunctions.on` 列表 →
 * 截断 `remotecap` keys → 丢弃 keyMeta / 截短字符串。返回新对象，不修改入参。
 */
export function trimSnapshot(snapshot: HealthSnapshot): HealthSnapshot {
  const snap = cloneSnapshot(snapshot);
  snap.ble.trace = snap.ble.trace.slice(-HEALTH_TRACE_MAX_LINES);
  snap.cloudTrace = snap.cloudTrace.slice(-HEALTH_CLOUD_TRACE_MAX_LINES);

  const tooLong = (): boolean => JSON.stringify(snap).length > HEALTH_SNAPSHOT_MAX_CHARS;

  while (tooLong()) {
    if (snap.ble.trace.length > 0) {
      snap.ble.trace.shift();
      continue;
    }
    if (snap.cloudTrace.length > 0) {
      snap.cloudTrace.shift();
      continue;
    }
    const on = snap.cloud.vehicleFunctions?.on;
    if (on && on.length > 0) {
      on.pop();
      continue;
    }
    const keys = snap.cloud.remoteCapabilities?.keys;
    if (keys && keys.length > 0) {
      keys.pop();
      continue;
    }
    if (snap.cloud.cloudCap && snap.cloud.cloudCap.length > 16) {
      snap.cloud.cloudCap = snap.cloud.cloudCap.slice(0, Math.floor(snap.cloud.cloudCap.length / 2));
      continue;
    }
    if (snap.cloud.keyMeta) {
      delete snap.cloud.keyMeta;
      continue;
    }
    break;
  }

  const serialized = JSON.stringify(snap);
  if (serialized.length > HEALTH_SNAPSHOT_MAX_CHARS) {
    // 兜底：极端脏输入（例如超长自由文本字段）下也保证长度上限。
    return parseHealthSnapshot(serialized.slice(0, HEALTH_SNAPSHOT_MAX_CHARS)) ?? {
      ...snap,
      cloud: {},
      ble: { trace: [] },
      cloudTrace: [],
    };
  }
  return snap;
}

/** 裁剪后序列化（单桶 JSON 恒 ≤ 8000 字符）。 */
export function serializeHealthSnapshot(snapshot: HealthSnapshot): string {
  return JSON.stringify(trimSnapshot(snapshot));
}

// ---- 诊断行压缩 ----------------------------------------------------------------------

const CLOUD_CAP_MAX_CHARS = 400;
const CAPABILITY_KEY_RE = /^[A-Z0-9_]+$/;

function fieldToken(text: string, name: string): string | undefined {
  const match = new RegExp(`(?:^|\\s)${name}=([^\\s]+)`).exec(text);
  return match ? match[1] : undefined;
}

function parseOptionalNumber(raw: string | undefined): number | null {
  if (raw === undefined || raw === '' || raw === '-') return null;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

function parseOptionalBool(raw: string | undefined): boolean | null {
  if (raw === undefined || raw === '' || raw === '-') return null;
  if (raw === 'true' || raw === '1') return true;
  if (raw === 'false' || raw === '0') return false;
  return null;
}

function statusValueType(raw: string): string {
  if (/^-?\d+(?:\.\d+)?$/.test(raw)) return 'number';
  if (raw === 'true' || raw === 'false') return 'boolean';
  if (raw === 'string' || raw === 'number' || raw === 'boolean' || raw === 'object' || raw === 'null') {
    return raw;
  }
  return 'string';
}

function compactStatusSchema(text: string, now: number): SnapshotPatch {
  const fieldsMatch = /(?:^|\s)fields=(\d+)/.exec(text);
  const sep = text.indexOf(' ::');
  const tail = sep >= 0 ? text.slice(sep + 3).trim() : '';
  const entries = new Map<string, string>();
  if (tail) {
    for (const token of tail.split(/\s+/)) {
      const eq = token.lastIndexOf('=');
      if (eq <= 0) continue;
      const path = token.slice(0, eq);
      if (!/^[A-Za-z0-9_.-]+$/.test(path)) continue;
      entries.set(path, statusValueType(token.slice(eq + 1)));
    }
  }
  const paths = Array.from(entries.keys()).sort();
  const domains = new Map<string, { leaves: number; subs: Set<string> }>();
  for (const path of paths) {
    const segments = path.split('.');
    const domain = segments[0] || '-';
    const sub = segments.length > 1 ? segments[1] : '';
    let bucket = domains.get(domain);
    if (!bucket) {
      bucket = { leaves: 0, subs: new Set<string>() };
      domains.set(domain, bucket);
    }
    bucket.leaves += 1;
    if (sub) bucket.subs.add(sub);
  }
  const domainsText =
    Array.from(domains.keys())
      .sort()
      .map((domain) => {
        const bucket = domains.get(domain)!;
        return `${domain}(${bucket.leaves}/${bucket.subs.size})`;
      })
      .join(',') || '-';
  const canonical = paths.map((path) => `${path}=${entries.get(path)}`).join('\n');
  const sig = shortHash('schema', canonical);
  const fields = fieldsMatch ? Number(fieldsMatch[1]) : entries.size;
  return {
    cloud: {
      statusSchema: {
        fields: Number.isFinite(fields) ? fields : entries.size,
        domains: domainsText.slice(0, 400),
        sig,
        at: now,
      },
    },
  };
}

function compactRemoteCapabilities(text: string, now: number): SnapshotPatch | null {
  const resultMatch = /(?:^|\s)result=(ok|error)(?:\s|$)/.exec(text);
  if (!resultMatch) return null;
  const result = resultMatch[1] as 'ok' | 'error';
  if (result === 'ok') {
    const count = parseOptionalNumber(fieldToken(text, 'count'));
    const rawKeys = fieldToken(text, 'keys');
    const keys =
      rawKeys && rawKeys !== '-'
        ? rawKeys.split(',').filter((key) => CAPABILITY_KEY_RE.test(key))
        : [];
    return {
      cloud: {
        remoteCapabilities: {
          result: 'ok',
          count: count ?? keys.length,
          keys,
          at: now,
        },
      },
    };
  }
  const entry: NonNullable<HealthSnapshot['cloud']['remoteCapabilities']> = {
    result: 'error',
    at: now,
  };
  const code = parseOptionalNumber(fieldToken(text, 'code'));
  if (code !== null) entry.code = code;
  const shape = fieldToken(text, 'shape');
  if (shape !== undefined && shape !== '') entry.shape = shape.slice(0, 400);
  return { cloud: { remoteCapabilities: entry } };
}

/**
 * 把一行已脱敏诊断日志压缩为快照补丁；不相关的前缀返回 `null`。
 *
 * - `vehiclefunctions` → 只留 `type/total/on(=1 的键)`；
 * - `statusschema` → 只留 `fields/domains/sig` 摘要（不存全量叶子）；
 * - `remotecap` / `cloudcap` / `cap` → 结构化摘要或原样（长度受控）；
 * - `ctl` / `fallback` → `bleTrace`；`cloudcmd/cloudack/cloudreject/clouddiff` → `cloudTrace`；
 * - 其它 → `null`。
 */
export function compactDiagLineForSnapshot(line: string, now: number = Date.now()): SnapshotPatch | null {
  if (typeof line !== 'string') return null;
  const text = line.trim();
  if (!text) return null;

  if (text.startsWith('vehiclefunctions ')) {
    const type = fieldToken(text, 'type') ?? '-';
    const sep = text.indexOf(' ::');
    const tail = sep >= 0 ? text.slice(sep + 3).trim() : '';
    const on: string[] = [];
    if (tail) {
      for (const token of tail.split(/\s+/)) {
        const eq = token.lastIndexOf('=');
        if (eq <= 0) continue;
        const key = token.slice(0, eq);
        if (token.slice(eq + 1) !== '1') continue;
        if (!/^[A-Za-z0-9_.-]+$/.test(key)) continue;
        on.push(key);
      }
    }
    const total = parseOptionalNumber(fieldToken(text, 'total')) ?? on.length;
    return {
      cloud: {
        vehicleFunctions: {
          type: type.slice(0, 16),
          total,
          on,
          at: now,
        },
      },
    };
  }

  if (text.startsWith('statusschema ')) return compactStatusSchema(text, now);

  if (text.startsWith('remotecap ')) return compactRemoteCapabilities(text, now);

  if (text.startsWith('cloudcap ')) {
    return { cloud: { cloudCap: normalizeLineText(text, CLOUD_CAP_MAX_CHARS) } };
  }

  if (text.startsWith('cap ')) {
    const tierRaw = fieldToken(text, 'tier');
    const tier: BleTier =
      tierRaw === 'verified' || tierRaw === 'theoretical' || tierRaw === 'unsupported'
        ? tierRaw
        : 'unsupported';
    return {
      bleCap: {
        typeCode: (fieldToken(text, 'typeCode') ?? '-').slice(0, 16),
        bleKeyVersion: parseOptionalNumber(fieldToken(text, 'bleKeyVersion')),
        mtu: parseOptionalNumber(fieldToken(text, 'mtu')),
        findCar: parseOptionalBool(fieldToken(text, 'findCar')),
        mqttTrunk: parseOptionalBool(fieldToken(text, 'mqttTrunk')),
        tier,
        at: now,
      },
    };
  }

  if (text.startsWith('ctl ') || text.startsWith('fallback ')) {
    return { bleTrace: { at: now, line: normalizeLineText(text, HEALTH_TRACE_LINE_MAX_CHARS) } };
  }

  if (
    text.startsWith('cloudcmd ') ||
    text.startsWith('cloudack ') ||
    text.startsWith('cloudreject ') ||
    text.startsWith('clouddiff ')
  ) {
    return {
      cloudTrace: { at: now, line: normalizeLineText(text, HEALTH_TRACE_LINE_MAX_CHARS) },
    };
  }

  return null;
}

// ---- 链路环 --------------------------------------------------------------------------

/**
 * 追加一条链路记录：单行截断到 `maxChars`（默认 180）；连续重复行合并为 ` ×N`
 * （更新为最新时间戳）；超过 `maxLines` 丢最旧。返回新数组，不修改入参。
 */
export function appendTraceLine(
  list: readonly TraceLine[],
  entry: TraceLine,
  maxLines: number = HEALTH_TRACE_MAX_LINES,
  maxChars: number = HEALTH_TRACE_LINE_MAX_CHARS,
): TraceLine[] {
  const cap = Math.max(1, maxChars);
  const out = list.map((item) => ({ at: item.at, line: item.line }));
  if (maxLines <= 0) return out.slice(0, 0);
  const at = typeof entry.at === 'number' && Number.isFinite(entry.at) ? entry.at : Date.now();
  const rawLine = typeof entry.line === 'string' ? normalizeLineText(entry.line, Number.MAX_SAFE_INTEGER) : '';
  if (!rawLine) return out.slice(-maxLines);
  const base = rawLine.slice(0, cap);

  if (out.length > 0) {
    const last = out[out.length - 1];
    const suffixMatch = / ×(\d+)$/.exec(last.line);
    const lastBase = (suffixMatch ? last.line.slice(0, last.line.length - suffixMatch[0].length) : last.line).slice(0, cap);
    if (lastBase === base) {
      const count = suffixMatch ? Number(suffixMatch[1]) + 1 : 2;
      const suffix = ` ×${count}`;
      const body = base.slice(0, Math.max(1, cap - suffix.length));
      out[out.length - 1] = { at, line: `${body}${suffix}` };
      return out.slice(-maxLines);
    }
  }

  out.push({ at, line: base });
  return out.slice(-maxLines);
}

// ---- keyMeta 节流与摘要 ---------------------------------------------------------------

export interface KeyMetaProbeState {
  tier: BleTier;
  lastAttemptAt?: number | null;
  lastResult?: KeyMetaSnapshot['result'] | null;
  now?: number;
}

/**
 * 是否需要为当前车型探测云端钥匙元数据：
 * - `tier !== 'unsupported'` → 恒 false；
 * - 无记录（`lastAttemptAt` 缺失）→ true；
 * - 上次 `ok` 且距今 ≥ 24h → true；
 * - 上次失败/partial 且距今 ≥ 6h → true；
 * - 否则 false。
 */
export function shouldProbeKeyMeta(state: KeyMetaProbeState): boolean {
  if (!state || state.tier !== 'unsupported') return false;
  const lastAttemptAt = state.lastAttemptAt;
  if (typeof lastAttemptAt !== 'number' || !Number.isFinite(lastAttemptAt)) return true;
  const now = typeof state.now === 'number' && Number.isFinite(state.now) ? state.now : Date.now();
  const elapsed = now - lastAttemptAt;
  if (elapsed < 0) return false;
  if (state.lastResult === 'ok') return elapsed >= HEALTH_KEY_META_TTL_MS;
  return elapsed >= HEALTH_KEY_META_FAIL_TTL_MS;
}

function shapeFieldsOf(payload: unknown): string {
  return fieldShapes(isRecord(payload) ? payload : null);
}

/** create/check 响应 → 只留两个布尔存在性与字段形状。 */
export function summarizeCreateCheck(payload: unknown): NonNullable<KeyMetaSnapshot['createCheck']> {
  const rec = isRecord(payload) ? payload : null;
  return {
    hasBleKey: typeof rec?.hasBleKey === 'boolean' ? rec.hasBleKey : null,
    hasNfcPhoneKey: typeof rec?.hasNfcPhoneKey === 'boolean' ? rec.hasNfcPhoneKey : null,
    fields: shapeFieldsOf(payload),
  };
}

/**
 * card-info/own 响应 → 卡数量、字段形状、status 数值枚举、cardNo 哈希（前 8 张）。
 * 原始 cardNo / nickName / deviceId / userId / shareFrom / vin 值绝不进入返回值。
 */
export function summarizeCardInfoOwn(
  payload: unknown,
  hash: (value: string) => string,
): NonNullable<KeyMetaSnapshot['cardInfo']> {
  const rec = isRecord(payload) ? payload : null;
  const rawList = rec && Array.isArray(rec.cardList) ? rec.cardList : [];
  const cards = rawList.filter(isRecord);
  const first = cards[0];
  const fields = first ? fieldShapes(first) : '-';
  const statuses: number[] = [];
  for (const card of cards) {
    if (typeof card.status === 'number' && Number.isFinite(card.status)) {
      statuses.push(card.status);
    }
  }
  const cardNoHashes: string[] = [];
  for (const card of cards.slice(0, 8)) {
    const cardNo = card.cardNo;
    cardNoHashes.push(
      typeof cardNo === 'string' && cardNo.trim() ? hash(cardNo).slice(0, 8) : '-',
    );
  }
  return {
    cardCount: rawList.length,
    fields,
    cardNoHashes,
    statuses: statuses.slice(0, 32),
  };
}

/**
 * getBleInfo 响应 → 从机数量、字段形状、macAddress 哈希、partNo 存在性、hv 形状。
 * 原始 macAddress / partNo / hv / vin / uid 值绝不进入返回值。
 */
export function summarizeBleInfo(
  payload: unknown,
  hash: (value: string) => string,
): NonNullable<KeyMetaSnapshot['bleInfo']> {
  const rec = isRecord(payload) ? payload : null;
  const slaveList = rec && Array.isArray(rec.slaveMacList) ? rec.slaveMacList : [];
  const slaveRecords = slaveList.filter(isRecord);
  const macAddress =
    rec && typeof rec.macAddress === 'string' && rec.macAddress.trim() ? rec.macAddress : null;
  // 与 `LogScrubber.macHash` 同口径：先去分隔符（`:`/`-`）并小写归一，再交给安装级盐哈希；
  // 同一根 MAC 的大小写/分隔符写法必须落到同一个 8 位 hex。
  const normalizedMac = macAddress ? macAddress.trim().replace(/[:-]/g, '').toLowerCase() : '';
  const hv = rec ? rec.hv : undefined;
  return {
    slaveCount: slaveList.length,
    fields: shapeFieldsOf(payload),
    slaveFields: slaveRecords.length > 0 ? fieldShapes(slaveRecords[0]) : '-',
    macHash: normalizedMac ? hash(normalizedMac).slice(0, 8) : null,
    hasPartNo: !!(rec && typeof rec.partNo === 'string'),
    hvShape: hv === undefined ? null : fieldShape(hv),
  };
}

// ---- 报告渲染 ------------------------------------------------------------------------

export interface HealthReportInput {
  appVersion: string;
  appVersionCode?: number | string;
  capturedAt: number;
  modelName: string;
  typeCode: string;
  snapshot: HealthSnapshot;
}

const REPORT_REDACTOR = createRedactor();
const XPBKTH_B64_PREFIXES = ['WFBCS1RI', 'WFBLS1RI'];
const EXTRA_SENSITIVE_KEYS = [
  'shareFrom',
  'macAddress',
  'partNo',
  'effectiveTime',
  'validTime',
  'createTime',
  'updateTime',
  'name',
  'hv',
];
const SHAPE_VALUE_SRC = String.raw`(?:string\(\d+\)|array\(\d+\)|object\(\d+\)|number|boolean|null|undefined|function)`;

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

const MATERIAL_PREFIX_PATTERN = new RegExp(
  // `(?::\*+)*`：吃掉已脱敏形态 `XPBKTH:***` / `XPBKTH:***:***` 后再归一回规范单形态，
  // 保证多次对同一报告脱敏（render 内部一道 + buildHealthReport 出口再一道）时长度不增长。
  `(?:${['XPBKTH', ...XPBKTH_B64_PREFIXES].map(escapeRegExp).join('|')})(?::\\*+)*[A-Za-z0-9+/=_-]*`,
  'g',
);
const EXTRA_SENSITIVE_PATTERN = new RegExp(
  `(?<![\\w-])(?:${EXTRA_SENSITIVE_KEYS.map(escapeRegExp).join('|')})"?\\s*[:=]\\s*` +
    `(?!${SHAPE_VALUE_SRC}(?:[,;\\s]|$))` +
    `("[^"]*"|'[^']*'|[^\\s,;}"'&]+)`,
  'gi',
);

/** 与 `diag.ts` 的 `scrubMaterials` 同口径的纯函数版本（本文件不依赖 diag.ts）。 */
function scrubReportMaterials(text: string): string {
  let out = text;
  out = out.replace(MATERIAL_PREFIX_PATTERN, 'XPBKTH:***');
  out = out.replace(/5850424[bB]5448[0-9A-Fa-f]*/g, 'XPBKTH:***');
  out = out.replace(/\b(ki|ed|sn)["']?\s*[:=]\s*["']?[0-9A-Fa-f]+["']?/gi, '$1=***');
  return out;
}

function redactReportText(text: string): string {
  let out = scrubReportMaterials(text);
  out = REPORT_REDACTOR.text(out);
  out = out.replace(EXTRA_SENSITIVE_PATTERN, (match) => {
    const sep = match.search(/[:=]/);
    const name = (sep >= 0 ? match.slice(0, sep) : match).replace(/["\s]+$/, '');
    return `${name}=***`;
  });
  return out;
}

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

function formatDateTime(ms: number): string {
  const d = new Date(ms);
  if (Number.isNaN(d.getTime())) return '-';
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

function formatClock(ms: number): string {
  const d = new Date(ms);
  if (Number.isNaN(d.getTime())) return '--:--';
  return `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

function boolBit(value: boolean | null | undefined): string {
  if (value === null || value === undefined) return '-';
  return value ? '1' : '0';
}

function truncateKeyList(keys: readonly string[], maxChars: number): string {
  if (keys.length === 0) return '-';
  const shown: string[] = [];
  let used = 0;
  for (const key of keys) {
    const extra = (shown.length > 0 ? 1 : 0) + key.length;
    if (used + extra > maxChars) break;
    shown.push(key);
    used += extra;
  }
  if (shown.length === 0) return '-';
  const omitted = keys.length - shown.length;
  return `${shown.join(',')}${omitted > 0 ? `(+${omitted})` : ''}`;
}

function renderVehicleFunctions(vf: NonNullable<HealthSnapshot['cloud']['vehicleFunctions']>): string {
  return `vehiclefunctions type=${vf.type || '-'} total=${vf.total} on=${vf.on.length} ::${truncateKeyList(vf.on, 600)}`;
}

function renderStatusSchema(ss: NonNullable<HealthSnapshot['cloud']['statusSchema']>): string {
  return `statusschema fields=${ss.fields} domains=${ss.domains || '-'} sig=${ss.sig || '-'}`;
}

function renderRemoteCapabilities(
  rc: NonNullable<HealthSnapshot['cloud']['remoteCapabilities']>,
  bucket: string,
): string {
  if (rc.result === 'error') {
    const code = typeof rc.code === 'number' && Number.isFinite(rc.code) ? String(rc.code) : '-';
    const shape = rc.shape ? ` shape=${rc.shape}` : '';
    return `remotecap vin=${bucket} result=error code=${code}${shape}`;
  }
  const keys = (rc.keys ?? []).filter((key) => CAPABILITY_KEY_RE.test(key));
  const count = typeof rc.count === 'number' && Number.isFinite(rc.count) ? rc.count : keys.length;
  return `remotecap vin=${bucket} result=ok count=${count} keys=${truncateKeyList(keys, 400)}`;
}

function renderBleCap(cap: NonNullable<HealthSnapshot['ble']['cap']>): string {
  const keyVersion = cap.bleKeyVersion === null ? '-' : String(cap.bleKeyVersion);
  const mtu = cap.mtu === null ? '-' : String(cap.mtu);
  return (
    `cap typeCode=${cap.typeCode || '-'} bleKeyVersion=${keyVersion} mtu=${mtu}` +
    ` findCar=${boolBit(cap.findCar)} mqttTrunk=${boolBit(cap.mqttTrunk)} tier=${cap.tier}`
  );
}

const KEY_META_MAX_CHARS = 400;

/**
 * 按逗号边界裁剪字段形状/枚举列表，绝不把单个 `name:type` 形状截成半个
 * （例如 `vin:string(1`）；被裁掉的项目用 `(+N)` 标出。
 */
function truncateCsvTokens(text: string, maxChars: number): string {
  const source = typeof text === 'string' && text ? text : '-';
  if (source.length <= maxChars) return source;
  if (maxChars <= 0) return '-';
  const items = source.split(',');
  const kept: string[] = [];
  let used = 0;
  let omitted = 0;
  for (let i = 0; i < items.length; i += 1) {
    const item = items[i];
    const extra = (kept.length > 0 ? 1 : 0) + item.length;
    // 预留 `(+N)` 尾部空间。
    if (used + extra > maxChars - 6) {
      omitted = items.length - i;
      break;
    }
    kept.push(item);
    used += extra;
  }
  if (kept.length === 0) return `(+${items.length})`;
  return omitted > 0 ? `${kept.join(',')}(+${omitted})` : kept.join(',');
}

function renderKeyMeta(meta: KeyMetaSnapshot): string {
  const build = (
    createFieldsMax: number,
    cardFieldsMax: number,
    bleFieldsMax: number,
    slaveFieldsMax: number,
    hashesMax: number,
    statusesMax: number,
  ): string => {
    const create = meta.createCheck
      ? `create/check hasBleKey=${boolBit(meta.createCheck.hasBleKey)}` +
        ` hasNfcPhoneKey=${boolBit(meta.createCheck.hasNfcPhoneKey)}` +
        ` fields=${truncateCsvTokens(meta.createCheck.fields, createFieldsMax)}`
      : 'create/check -';
    let cards = 'cards=- fields=-';
    if (meta.cardInfo) {
      const ci = meta.cardInfo;
      const parts = [
        `cards=${ci.cardCount}`,
        `fields=${truncateCsvTokens(ci.fields, cardFieldsMax)}`,
      ];
      if (ci.cardNoHashes.length > 0) {
        const hashes = ci.cardNoHashes
          .slice(0, 8)
          .map((hash) => hash.slice(0, 8))
          .join(',');
        parts.push(`hashes=${truncateCsvTokens(hashes, hashesMax)}`);
      }
      if (ci.statuses.length > 0) {
        parts.push(`statuses=${truncateCsvTokens(ci.statuses.slice(0, 32).join(','), statusesMax)}`);
      }
      cards = parts.join(' ');
    }
    let bleInfo = 'bleinfo -';
    if (meta.bleInfo) {
      const bi = meta.bleInfo;
      bleInfo =
        `bleinfo slaves=${bi.slaveCount}` +
        ` fields=${truncateCsvTokens(bi.fields, bleFieldsMax)}` +
        ` slaveFields=${truncateCsvTokens(bi.slaveFields, slaveFieldsMax)}` +
        ` mac=${(bi.macHash ?? '-').slice(0, 8)}`;
    }
    return `cloudkey: ${create} | ${cards} | ${bleInfo}`;
  };
  // 分段控长：优先保留 bleinfo 与 cards 摘要（完整形状 token），create 字段预算最后压缩。
  const levels: ReadonlyArray<[number, number, number, number, number, number]> = [
    [120, 120, 160, 90, 80, 80],
    [0, 90, 140, 70, 70, 60],
    [0, 50, 110, 50, 50, 40],
    [0, 0, 90, 40, 40, 30],
    [0, 0, 40, 20, 20, 10],
  ];
  for (const [cf, kf, bf, sf, hf, stf] of levels) {
    const out = build(cf, kf, bf, sf, hf, stf);
    if (out.length <= KEY_META_MAX_CHARS) return out;
  }
  return build(0, 0, 40, 20, 20, 10).slice(0, KEY_META_MAX_CHARS);
}

function renderTraceBlock(
  title: string,
  lines: readonly TraceLine[],
  limit: number,
  total: number,
): string[] {
  const out: string[] = [`${title} (${total}):`];
  if (total === 0) return out;
  const shown = limit > 0 ? lines.slice(Math.max(0, lines.length - limit)) : [];
  for (const item of shown) {
    out.push(`  ${formatClock(item.at)} ${normalizeLineText(item.line, HEALTH_TRACE_LINE_MAX_CHARS)}`);
  }
  const omitted = total - shown.length;
  if (omitted > 0) out.push(`  …(+${omitted} 条已省略)`);
  return out;
}

function buildReport(
  input: HealthReportInput,
  snap: HealthSnapshot,
  bleLimit: number,
  cloudLimit: number,
): string {
  const modelName = (typeof input.modelName === 'string' && input.modelName.trim()) || '-';
  const typeCode = (typeof input.typeCode === 'string' && input.typeCode.trim()) || snap.typeCode || '-';
  const version = String(input.appVersion ?? '-').replace(/^v/i, '') || '-';
  const versionCode =
    input.appVersionCode === undefined || input.appVersionCode === null || input.appVersionCode === ''
      ? '-'
      : String(input.appVersionCode);

  const lines: string[] = [];
  lines.push('=== 小鹏友 · 车型体检报告 v1 ===');
  lines.push(`app: v${version} (${versionCode}) | 采集: ${formatDateTime(input.capturedAt)}`);
  lines.push(`car: ${modelName} (${typeCode}) | 车系: ${modelName}`);

  lines.push('[cloud]');
  if (snap.cloud.cloudCap) lines.push(normalizeLineText(snap.cloud.cloudCap, CLOUD_CAP_MAX_CHARS));
  if (snap.cloud.vehicleFunctions) lines.push(renderVehicleFunctions(snap.cloud.vehicleFunctions));
  if (snap.cloud.statusSchema) lines.push(renderStatusSchema(snap.cloud.statusSchema));
  if (snap.cloud.remoteCapabilities) {
    lines.push(renderRemoteCapabilities(snap.cloud.remoteCapabilities, snap.bucket));
  }

  lines.push('[ble]');
  if (snap.ble.cap) lines.push(renderBleCap(snap.ble.cap));
  if (snap.cloud.keyMeta) lines.push(renderKeyMeta(snap.cloud.keyMeta));
  const bleTraceTotal = snap.ble.trace.length;
  if (bleTraceTotal > 0) {
    lines.push(...renderTraceBlock('trace', snap.ble.trace, bleLimit, bleTraceTotal));
  }

  lines.push('[cloud trace]');
  const cloudTraceTotal = snap.cloudTrace.length;
  if (cloudTraceTotal > 0) {
    lines.push(...renderTraceBlock('cloud trace', snap.cloudTrace, cloudLimit, cloudTraceTotal));
  }

  return lines.join('\n');
}

/**
 * 渲染紧凑体检报告（Spec §3.4）。
 *
 * - 输入先 `trimSnapshot`，输出恒 ≤ `HEALTH_REPORT_MAX_CHARS`（4000 字符）；
 * - 超长时从最旧的 BLE trace 行开始丢，再丢最旧 cloudTrace 行，段尾标 `…(+N 条已省略)`；
 * - 返回前整段再过一道材料段预擦 + redactor（含 8 位 hex 幂等放行与能力键白名单保护），
 *   保证即使调用方塞进脏快照也不输出任何原始敏感值。
 */
export function renderHealthReport(input: HealthReportInput): string {
  const snap = trimSnapshot(input.snapshot);
  const bleTotal = snap.ble.trace.length;
  const cloudTotal = snap.cloudTrace.length;
  let bleLimit = Math.min(bleTotal, HEALTH_TRACE_MAX_LINES);
  let cloudLimit = Math.min(cloudTotal, HEALTH_CLOUD_TRACE_MAX_LINES);

  let report = buildReport(input, snap, bleLimit, cloudLimit);
  while (report.length > HEALTH_REPORT_MAX_CHARS && bleLimit > 0) {
    bleLimit -= 1;
    report = buildReport(input, snap, bleLimit, cloudLimit);
  }
  while (report.length > HEALTH_REPORT_MAX_CHARS && cloudLimit > 0) {
    cloudLimit -= 1;
    report = buildReport(input, snap, bleLimit, cloudLimit);
  }
  const redacted = redactReportText(report);
  return redacted.length > HEALTH_REPORT_MAX_CHARS
    ? redacted.slice(0, HEALTH_REPORT_MAX_CHARS)
    : redacted;
}
