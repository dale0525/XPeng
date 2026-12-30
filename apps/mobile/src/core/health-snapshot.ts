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
  formatMonaDownlinkLine,
  isSafeKeyName,
  shortHash,
  MQTT_LINK_MAX_NAMES,
  topicChannelPrefix,
} from '@xpeng/protocol/src/diagnostic-log.ts';
import type { BleTier } from '@xpeng/protocol/src/vehicle-capability.ts';
import type {
  RangingSummary,
  V3CloudKeyStep,
  V3CloudKeySurvey,
  V3LinkPhase,
  V3LinkService,
  V3LinkServiceChar,
  V3LinkSurvey,
} from '@xpeng/protocol/src/health-ranging-types.ts';

export const HEALTH_SNAPSHOT_VERSION = 1;
export const HEALTH_SNAPSHOT_MAX_CHARS = 8000; // 单桶序列化 JSON 上限
export const HEALTH_TRACE_MAX_LINES = 24; // BLE 链路环
export const HEALTH_CLOUD_TRACE_MAX_LINES = 24; // 云控链路环（含 downlink 行）
export const HEALTH_TRACE_LINE_MAX_CHARS = 180;
export const HEALTH_REPORT_MAX_CHARS = 4000; // 复制/分享报告上限
export const HEALTH_BUCKET_MAX = 8; // LRU 桶上限
export const HEALTH_KEY_META_TTL_MS = 24 * 3600_000;
export const HEALTH_KEY_META_FAIL_TTL_MS = 6 * 3600_000;
/** 报告新增三段各自的硬上限（渲染时即截断，永不参与外部 trace 裁剪）。 */
export const HEALTH_REPORT_RANGING_MAX_CHARS = 220;
export const HEALTH_REPORT_CLOUD_KEY_MAX_CHARS = 150;
export const HEALTH_REPORT_V3_MAX_CHARS = 220;
/** 4000 字符总预算下，BLE trace 与 cloud trace 各自优先保留的最少行数（空间不足时再同步缩减）。 */
export const HEALTH_REPORT_TRACE_MIN_LINES = 4;

/** `statusdrop reason=` 允许的原因 token；其它一律归一为 `-`（不得让行内容带任意文本）。 */
const STATUS_DROP_REASON_RE = /^[a-z][a-z-]{0,23}$/;
/** `mqttlink sub=` 只允许 `none` 或 `count=N codes=a,b,c`。 */
const MQTT_LINK_SUB_RE = /^(none|count=\d{1,3} codes=\d{1,3}(?:,\d{1,3}){0,15})$/;

/**
 * `mqttlink names=` 逐项校验：每项必须已经是一个「通道类别前缀」（`topicChannelPrefix`
 * 幂等成立），最多 6 项；任一项不合规就整体归一为 `-`——脏快照里的 uid 原文进不来。
 *
 * 超长按**整项**截断（保留完整前缀、丢弃放不下的整项），不做字符串 slice：切断半个
 * 前缀会让下次解析时该前缀不再幂等，反而把整条 names 判死。
 */
function normalizeMqttLinkNames(raw: string): string {
  const items = raw.split(',');
  if (items.length === 0 || items.length > MQTT_LINK_MAX_NAMES) return '-';
  const kept: string[] = [];
  let length = 0;
  for (const item of items) {
    // `#` / `+` 是 MQTT 通配段（topicChannelPrefix 会原样保留），必须允许；
    // `-` 表示「没有通道前缀」的占位。
    if (!/^[A-Za-z0-9_./+#-]{1,64}$/.test(item)) return '-';
    if (item !== '-' && topicChannelPrefix(item) !== item) return '-';
    const next = kept.length === 0 ? item.length : length + 1 + item.length;
    if (next > 200) break;
    kept.push(item);
    length = next;
  }
  return kept.length > 0 ? kept.join(',') : '-';
}
/** 状态码/返回码归一：只收有限整数并夹到合理范围。 */
function clampStatusNumber(value: number): number {
  return Math.max(-1, Math.min(1_000_000, Math.trunc(value)));
}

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
    statusSchema?: {
      fields: number;
      domains: string;
      sig: string;
      at: number;
      /**
       * 充电口/插枪原始整数枚举（脱敏采集，仅 `/^-?\d+$/` 的非负安全整数）。
       * 用于后续精准定位老款 P7(ED)/P5 的「开/关」映射；缺失字段为 undefined，
       * 渲染时记 `-`。向后兼容：旧快照无此字段时为 undefined。
       */
      chargePort?: { fast?: number; slow?: number; gun?: number; conn?: number };
    };
    remoteCapabilities?: {
      result: 'ok' | 'error';
      count?: number;
      keys?: string[];
      code?: number;
      shape?: string;
      at: number;
    };
    keyMeta?: KeyMetaSnapshot; // 仅 unsupported 车型
    /** 状态帧到达摘要（`statusadopt` 行）：最近一次采纳时刻 + 本次链路帧数。 */
    status?: { at: number; frames: number };
    /** 最近一次状态帧被丢弃的原因（`statusdrop` 行）：回答「状态为什么没到」，不含任何原文。 */
    statusDrop?: {
      at: number;
      reason: string;
      /** 该状态帧的 service_type / msg_type（数字，安全）；timeout/publish-failed 行没有。 */
      serviceType?: number;
      msgType?: number;
      /** 状态帧 `msg_content` 的安全顶层键名摘要（已净化，最多 8 个）；无键名时省略。 */
      keys?: string;
    };
    /** 最近一次建连的 MQTT 通道摘要（`mqttlink` 行）：返回码/条数/通道前缀/SUBACK 摘要。 */
    mqttLink?: { rc: number; topics: number; names: string; sub: string; at: number };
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
    /** 二代只测距采集摘要（纯聚合数值，不落 MAC/VIN/坐标）。 */
    ranging?: RangingSummary;
    /** 三代云端只读凭证探测结果（脱敏状态/码值/形状）。 */
    v3cloud?: V3CloudKeySurvey;
    /** 三代实车蓝牙链路摘要（拓扑/阶段/回退原因）。 */
    v3link?: V3LinkSurvey;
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

/**
 * 链路行读/写两道的统一净化：`downlink` 行的 topic 一律重写成通道类别前缀（无法识别
 * `topic=` 时 fail-closed 丢弃该行，返回 `null`）。
 *
 * 写路径（`compactDiagLineForSnapshot`）已做过一次；这里保证「脏快照 / 旧版本写入 /
 * 手工改盘」读回与渲染时也不会把 uid / deviceId 原文带进报告。
 */
function sanitizeTraceLine(line: string): string | null {
  const trimmed = line.trim();
  // 大小写/连续空白/制表符都可能是手工改盘或其它写入方的形态；真实写入方是小写单空格，
  // 但「脏快照不输出原始敏感值」的宣称要对这些形态同样成立。
  if (/^monadownlink\b/i.test(trimmed)) return sanitizeMonaDownlinkLine(trimmed);
  if (/^downlink\b/i.test(trimmed)) return compactTopicTraceLine(trimmed);
  return line;
}

/** GATT 服务/特征 UUID 短形式：标准 16-bit 取第一段后 4 位，厂商自定义特征取第 4 段标识（如 2801/2802）。 */
function shortGattUuid(raw: string, characteristic: boolean): string {
  const s = raw.toLowerCase();
  const standardSuffix = '-0000-1000-8000-00805f9b34fb';
  if (s.endsWith(standardSuffix) && s.startsWith('0000')) return s.slice(4, 8);
  const groups = s.split('-');
  if (groups.length === 5) {
    if (characteristic && groups[3] && groups[3].length === 4
      && !['0000', '1000', '8000'].includes(groups[3])) return groups[3];
    if (groups[0].startsWith('0000') && groups[0].length === 8) return groups[0].slice(4);
    return groups[0].slice(0, 8);
  }
  return s.replace(/[^0-9a-f]/g, '').slice(0, 8) || s.slice(0, 8);
}

/**
 * 压缩 `ble gatt services=… mtu=… cccd=…` 行：完整保留 2801/2802 的 props、实际 mtu 与 cccd，
 * 只把冗长 UUID 缩成 `ed28/2801` 之类的短形式；若仍超过单行上限，优先保留 2801/2802。
 */
function compactGattTraceLine(line: string): string {
  const match = /^(.*?\bgatt)\s+services=(.*?)\s+mtu=(-?\d+)\s+cccd=(\S+)(.*)$/.exec(line);
  if (!match) return line;
  const rawServices = match[2];
  const itemRe = /([0-9a-fA-F:-]{4,36})\/([0-9a-fA-F:-]{4,36})\s+props=((?:[A-Za-z_]+(?:,[A-Za-z_]+)*)|-)/g;
  const items: Array<{ index: number; text: string; priority: boolean }> = [];
  let m: RegExpExecArray | null;
  while ((m = itemRe.exec(rawServices)) !== null) {
    const chr = shortGattUuid(m[2], true);
    const text = `${shortGattUuid(m[1], false)}/${chr} props=${m[3]}`;
    const rawChr = m[2].toLowerCase();
    const priority = chr === '2801' || chr === '2802' || /(?:^|-)280[12](?:-|$)/.test(rawChr);
    items.push({ index: items.length, text, priority });
  }
  if (items.length === 0) return line;
  const head = `${match[1]} services=`;
  const tail = ` mtu=${match[3]} cccd=${match[4]}${match[5]}`;
  const natural = head + items.map((item) => item.text).join(',') + tail;
  if (natural.length <= HEALTH_TRACE_LINE_MAX_CHARS) return natural;
  const ordered = [...items.filter((item) => item.priority), ...items.filter((item) => !item.priority)];
  // 压缩前先为最坏情况的省略标记 `,(+N)` 预留长度，确保 mtu/cccd 与 props 永不被裁断。
  const markerReserve = `,(+${items.length})`.length;
  const budget = HEALTH_TRACE_LINE_MAX_CHARS - markerReserve;
  const kept: typeof items = [];
  let used = head.length + tail.length;
  for (const item of ordered) {
    const extra = (kept.length > 0 ? 1 : 0) + item.text.length;
    if (used + extra > budget) continue;
    kept.push(item);
    used += extra;
  }
  kept.sort((a, b) => a.index - b.index);
  const omitted = items.length - kept.length;
  const marker = omitted > 0 ? `,(+${omitted})` : '';
  const compacted = `${head}${kept.map((item) => item.text).join(',')}${marker}${tail}`;
  return compacted.length <= HEALTH_TRACE_LINE_MAX_CHARS ? compacted : normalizeLineText(compacted, HEALTH_TRACE_LINE_MAX_CHARS);
}

function normalizeTraceList(
  value: unknown,
  maxLines: number,
  isPriority?: (line: string) => boolean,
): TraceLine[] {
  if (!Array.isArray(value)) return [];
  const out: TraceLine[] = [];
  for (const item of value) {
    if (!isRecord(item)) continue;
    const at = asFiniteNumber(item.at);
    const line = asString(item.line);
    if (at === null || line === null) continue;
    const safe = sanitizeTraceLine(line);
    if (safe === null) continue;
    const compacted = compactGattTraceLine(normalizeLineText(safe, Number.MAX_SAFE_INTEGER));
    out.push({ at, line: normalizeLineText(compacted, HEALTH_TRACE_LINE_MAX_CHARS) });
  }
  return trimTraceLines(out, maxLines, isPriority);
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

/** `statusdrop keys=` 最多保留几个安全键名。 */
export const STATUS_DROP_KEYS_MAX = 8;

/**
 * 净化 `statusdrop keys=`：逐项校验安全键名（字母开头、≤32 字符、仅安全字符、
 * 非敏感/不透明形态），去重后最多保留 [STATUS_DROP_KEYS_MAX] 个；无有效项返回 undefined。
 * 幂等：对已净化结果再跑一次不变。
 */
export function sanitizeStatusDropKeys(raw: string | null | undefined): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const text = raw.trim();
  if (!text || text === '-') return undefined;
  const out: string[] = [];
  for (const part of text.split(',')) {
    const key = part.trim();
    if (!isSafeKeyName(key)) continue;
    if (out.includes(key)) continue;
    out.push(key);
    if (out.length >= STATUS_DROP_KEYS_MAX) break;
  }
  return out.length > 0 ? out.join(',') : undefined;
}

/**
 * 充电口/插枪原始整数枚举的字段映射：诊断行里的叶子路径 → chargePort 里的短键。
 *
 * 只取这 4 个「开/关」枚举，用于让车主一键复制带出对照；`instant.charge.` 前缀
 * 本就在 `statusSchemaLogLine` 的值观测白名单里，因此行内已带原始整数 token。
 */
const CHARGE_PORT_FIELDS: ReadonlyArray<
  readonly [path: string, key: 'fast' | 'slow' | 'gun' | 'conn']
> = [
  ['instant.charge.fast_charge_port_status', 'fast'],
  ['instant.charge.slow_charge_port_status', 'slow'],
  ['instant.charge.charge_gun_status', 'gun'],
  ['instant.charge.charge_connector_status', 'conn'],
];

/**
 * 解析单个充电口原始枚举 token：仅接受纯整数，且必须是非负安全整数，其余一律丢弃。
 *
 * 充电口状态语义上是 0/1/2… 的小枚举，负值与越界值没有意义（也挡住脏数据），
 * 所以除 `/^-?\d+$/` 的纯整数形态外再要求 `>= 0` 与 `Number.isSafeInteger`。
 */
function parseChargePortValue(raw: string): number | undefined {
  if (!/^-?\d+$/.test(raw)) return undefined;
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n < 0) return undefined;
  return n;
}

/** 读取已落盘 `statusSchema.chargePort`：逐个字段校验，全无效时返回 undefined。 */
function normalizeChargePort(
  value: unknown,
): { fast?: number; slow?: number; gun?: number; conn?: number } | undefined {
  if (!isRecord(value)) return undefined;
  const out: { fast?: number; slow?: number; gun?: number; conn?: number } = {};
  for (const key of ['fast', 'slow', 'gun', 'conn'] as const) {
    const raw = value[key];
    if (typeof raw === 'number' && Number.isSafeInteger(raw) && raw >= 0) out[key] = raw;
  }
  return Object.keys(out).length > 0 ? out : undefined;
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
    const entry: NonNullable<HealthSnapshot['cloud']['statusSchema']> = {
      fields: asFiniteNumber(ss.fields) ?? 0,
      domains: (asString(ss.domains) ?? '-').slice(0, 400),
      sig: (asString(ss.sig) ?? '-').slice(0, 32),
      at: asFiniteNumber(ss.at) ?? 0,
    };
    const chargePort = normalizeChargePort(ss.chargePort);
    if (chargePort) entry.chargePort = chargePort;
    out.statusSchema = entry;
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
  if (isRecord(value.status)) {
    const st = value.status;
    const frames = asFiniteNumber(st.frames) ?? 0;
    out.status = {
      at: asFiniteNumber(st.at) ?? 0,
      frames: Math.max(0, Math.min(1_000_000, Math.trunc(frames))),
    };
  }
  if (isRecord(value.statusDrop)) {
    const sd = value.statusDrop;
    const reason = asString(sd.reason);
    const drop: NonNullable<HealthSnapshot['cloud']['statusDrop']> = {
      at: asFiniteNumber(sd.at) ?? 0,
      reason: reason !== null && STATUS_DROP_REASON_RE.test(reason) ? reason : '-',
    };
    const serviceType = asFiniteNumber(sd.serviceType);
    if (serviceType !== null) drop.serviceType = clampStatusNumber(serviceType);
    const msgType = asFiniteNumber(sd.msgType);
    if (msgType !== null) drop.msgType = clampStatusNumber(msgType);
    const keys = sanitizeStatusDropKeys(asString(sd.keys));
    if (keys !== undefined) drop.keys = keys;
    out.statusDrop = drop;
  }
  if (isRecord(value.mqttLink)) {
    const ml = value.mqttLink;
    const names = asString(ml.names) ?? '-';
    const sub = asString(ml.sub) ?? '-';
    out.mqttLink = {
      at: asFiniteNumber(ml.at) ?? 0,
      rc: clampStatusNumber(asFiniteNumber(ml.rc) ?? -1),
      topics: Math.max(0, Math.min(1_000, Math.trunc(asFiniteNumber(ml.topics) ?? 0))),
      names: normalizeMqttLinkNames(names),
      sub: MQTT_LINK_SUB_RE.test(sub) ? sub.slice(0, 80) : '-',
    };
  }
  return out;
}

// ---- 多车型适配实验室三段摘要归一化（白名单字段 + 长度/字符集上限） ----------------------

/** 计数值上限（只防极端脏输入把 8KB 桶撑爆，不影响真实统计）。 */
const SURVEY_COUNTER_MAX = 1_000_000;
const SURVEY_TOKEN_RE = /^[A-Za-z0-9_.:-]{1,40}$/;
const SURVEY_API_RE = /^[A-Za-z0-9_.:/-]{1,32}$/;
const SURVEY_CODE_RE = /^[A-Za-z0-9_.:-]{1,24}$/;
const SURVEY_SHAPE_RE = /^[A-Za-z0-9_.:()\[\]{},-]{1,100}$/;
const SURVEY_HEX8_RE = /^[0-9a-f]{8}$/;
const SURVEY_UUID_RE = /^[0-9a-fA-F-]{1,36}$/;
const SURVEY_PROP_RE = /^[A-Za-z_]{1,24}$/;
const SURVEY_CCCD_RE = /^[A-Za-z_-]{1,24}$/;
/** 标准 16-bit SIG 服务 UUID（`000018xx-0000-1000-8000-00805f9b34fb`）。 */
const SURVEY_STD_SIG_SVC_RE = /^000018[0-9a-f]{2}-0000-1000-8000-00805f9b34fb$/i;
const SURVEY_STEP_STATUSES = new Set(['ok', 'error', 'blocked', 'absent']);
const SURVEY_PHASE_STAGES = new Set(['auth0', 'auth1', 'rke']);
/**
 * 与脱敏器同口径的「疑似敏感形态」黑名单：MAC / 长 hex（密钥材料/裸 UUID）/ 手机号 /
 * 17 位 VIN / 车牌。命中即丢弃该字段，保证三段摘要绝不把材料写进快照或报告。
 */
const SURVEY_SECRET_PATTERNS: readonly RegExp[] = [
  /(?:[0-9A-Fa-f]{2}[:-]){5}[0-9A-Fa-f]{2}/,
  /[0-9A-Fa-f]{16,}/,
  /(?<!\d)1[3-9]\d{9}(?!\d)/,
  /\b[A-HJ-NPR-Z0-9]{17}\b/i,
  /[京津冀晋蒙辽吉黑沪苏浙皖闽赣鲁豫鄂湘粤桂琼渝川贵云藏陕甘青宁新][A-Z][A-Z0-9]{4,6}/i,
];

function isSafeSurveyText(text: string): boolean {
  return SURVEY_SECRET_PATTERNS.every((pattern) => !pattern.test(text));
}

function clampSurveyInt(value: unknown, min: number, max: number): number | null {
  const n = asFiniteNumber(value);
  if (n === null) return null;
  return Math.min(max, Math.max(min, Math.trunc(n)));
}

function sanitizeSurveyCode(value: unknown): string | number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return Math.trunc(value);
  if (typeof value === 'string') {
    const text = value.trim();
    if (SURVEY_CODE_RE.test(text) && isSafeSurveyText(text)) return text;
  }
  return undefined;
}

/** `ble.ranging` 归一化：只保留契约字段的整数聚合值；缺关键数值则整块丢弃。 */
export function normalizeRangingSummary(value: unknown): RangingSummary | undefined {
  if (!isRecord(value)) return undefined;
  const at = clampSurveyInt(value.at, 0, Number.MAX_SAFE_INTEGER);
  const n = clampSurveyInt(value.n, 0, SURVEY_COUNTER_MAX);
  const p50 = clampSurveyInt(value.p50, -9999, 9999);
  const p90 = clampSurveyInt(value.p90, -9999, 9999);
  if (at === null || n === null || p50 === null || p90 === null) return undefined;
  const hist: number[] = [];
  if (Array.isArray(value.hist)) {
    for (const item of value.hist.slice(0, 8)) {
      hist.push(clampSurveyInt(item, 0, SURVEY_COUNTER_MAX) ?? 0);
    }
  }
  while (hist.length < 8) hist.push(0);
  const trend: -1 | 0 | 1 = value.trend === -1 || value.trend === 1 ? value.trend : 0;
  return {
    at,
    win: clampSurveyInt(value.win, 0, SURVEY_COUNTER_MAX) ?? 0,
    n,
    miss: clampSurveyInt(value.miss, 0, SURVEY_COUNTER_MAX) ?? 0,
    hist,
    p50,
    p90,
    trend,
    nearHits: clampSurveyInt(value.nearHits, 0, SURVEY_COUNTER_MAX) ?? 0,
    farHits: clampSurveyInt(value.farHits, 0, SURVEY_COUNTER_MAX) ?? 0,
  };
}

/** `ble.v3cloud` 归一化：只留接口名/状态/码值/长度/8hex 哈希/数量/字段形状。 */
export function normalizeV3CloudKeySurvey(value: unknown): V3CloudKeySurvey | undefined {
  if (!isRecord(value)) return undefined;
  const at = clampSurveyInt(value.at, 0, Number.MAX_SAFE_INTEGER);
  if (at === null) return undefined;
  const steps: V3CloudKeyStep[] = [];
  if (Array.isArray(value.steps)) {
    for (const raw of value.steps.slice(0, 8)) {
      if (!isRecord(raw)) continue;
      const api = asString(raw.api)?.trim() ?? '';
      const status = raw.status;
      if (!SURVEY_API_RE.test(api) || !isSafeSurveyText(api)) continue;
      if (typeof status !== 'string' || !SURVEY_STEP_STATUSES.has(status)) continue;
      const step: V3CloudKeyStep = { api, status: status as V3CloudKeyStep['status'] };
      const code = sanitizeSurveyCode(raw.code);
      if (code !== undefined) step.code = code;
      const keyIdLen = clampSurveyInt(raw.keyIdLen, 0, SURVEY_COUNTER_MAX);
      if (keyIdLen !== null) step.keyIdLen = keyIdLen;
      const keyIdHash = asString(raw.keyIdHash)?.trim() ?? '';
      if (SURVEY_HEX8_RE.test(keyIdHash)) step.keyIdHash = keyIdHash;
      const count = clampSurveyInt(raw.count, 0, SURVEY_COUNTER_MAX);
      if (count !== null) step.count = count;
      const shape = asString(raw.shape)?.trim() ?? '';
      if (SURVEY_SHAPE_RE.test(shape) && isSafeSurveyText(shape)) step.shape = shape;
      steps.push(step);
    }
  }
  const out: V3CloudKeySurvey = { at, steps, keyIdHit: value.keyIdHit === true };
  const authDataCount = clampSurveyInt(value.authDataCount, 0, SURVEY_COUNTER_MAX);
  if (authDataCount !== null) out.authDataCount = authDataCount;
  return out;
}

/** `ble.v3link` 归一化：只留拓扑（UUID + 属性名）/阶段状态/短原因，不含报文与材料。 */
export function normalizeV3LinkSurvey(value: unknown): V3LinkSurvey | undefined {
  if (!isRecord(value)) return undefined;
  const at = clampSurveyInt(value.at, 0, Number.MAX_SAFE_INTEGER);
  if (at === null) return undefined;
  const out: V3LinkSurvey = { at, found: value.found === true };
  const mtu = clampSurveyInt(value.mtu, 0, 65535);
  if (mtu !== null) out.mtu = mtu;
  if (value.mtuTooSmall === true) out.mtuTooSmall = true;
  const cccd = asString(value.cccd)?.trim() ?? '';
  if (SURVEY_CCCD_RE.test(cccd) && isSafeSurveyText(cccd)) out.cccd = cccd;
  if (Array.isArray(value.services)) {
    const services: V3LinkService[] = [];
    for (const rawSvc of value.services) {
      if (!isRecord(rawSvc)) continue;
      const uuid = asString(rawSvc.uuid)?.trim() ?? '';
      if (!SURVEY_UUID_RE.test(uuid) || !isSafeSurveyText(uuid)) continue;
      const chars: V3LinkServiceChar[] = [];
      if (Array.isArray(rawSvc.chars)) {
        for (const rawChar of rawSvc.chars.slice(0, 6)) {
          if (!isRecord(rawChar)) continue;
          const charUuid = asString(rawChar.uuid)?.trim() ?? '';
          if (!SURVEY_UUID_RE.test(charUuid) || !isSafeSurveyText(charUuid)) continue;
          const props = Array.isArray(rawChar.props)
            ? rawChar.props
                .filter((prop): prop is string => typeof prop === 'string' && SURVEY_PROP_RE.test(prop))
                .slice(0, 5)
            : [];
          chars.push({ uuid: charUuid, props });
        }
      }
      services.push({ uuid, chars });
    }
    if (services.length > 0) {
      // 厂商（非标准 SIG）服务前置再截取，确保 `slice` 不会把真正的 V3 服务挤掉。
      services.sort(
        (a, b) => Number(SURVEY_STD_SIG_SVC_RE.test(a.uuid)) - Number(SURVEY_STD_SIG_SVC_RE.test(b.uuid)),
      );
      out.services = services.slice(0, 4);
    }
  }
  if (Array.isArray(value.phases)) {
    const phases: V3LinkPhase[] = [];
    for (const raw of value.phases.slice(0, 6)) {
      if (!isRecord(raw)) continue;
      const stage = raw.stage;
      if (typeof stage !== 'string' || !SURVEY_PHASE_STAGES.has(stage)) continue;
      const status = asString(raw.status)?.trim() ?? '';
      if (!SURVEY_TOKEN_RE.test(status) || !isSafeSurveyText(status)) continue;
      const phase: V3LinkPhase = { stage: stage as V3LinkPhase['stage'], status };
      const code = sanitizeSurveyCode(raw.code);
      if (code !== undefined) phase.code = code;
      phases.push(phase);
    }
    if (phases.length > 0) out.phases = phases;
  }
  const fallbackReason = asString(value.fallbackReason)?.trim() ?? '';
  if (SURVEY_TOKEN_RE.test(fallbackReason) && isSafeSurveyText(fallbackReason)) {
    out.fallbackReason = fallbackReason;
  }
  const elapsedMs = clampSurveyInt(value.elapsedMs, 0, SURVEY_COUNTER_MAX);
  if (elapsedMs !== null) out.elapsedMs = elapsedMs;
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
  const ranging = normalizeRangingSummary(value.ranging);
  if (ranging) out.ranging = ranging;
  const v3cloud = normalizeV3CloudKeySurvey(value.v3cloud);
  if (v3cloud) out.v3cloud = v3cloud;
  const v3link = normalizeV3LinkSurvey(value.v3link);
  if (v3link) out.v3link = v3link;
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
    cloudTrace: normalizeTraceList(
      parsed.cloudTrace,
      HEALTH_CLOUD_TRACE_MAX_LINES,
      isCloudTracePriorityLine,
    ),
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
    cloudTrace: normalizeTraceList(
      snapshot?.cloudTrace,
      HEALTH_CLOUD_TRACE_MAX_LINES,
      isCloudTracePriorityLine,
    ),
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
  snap.cloudTrace = trimTraceLines(
    snap.cloudTrace,
    HEALTH_CLOUD_TRACE_MAX_LINES,
    isCloudTracePriorityLine,
  );

  const tooLong = (): boolean => JSON.stringify(snap).length > HEALTH_SNAPSHOT_MAX_CHARS;

  while (tooLong()) {
    if (snap.ble.trace.length > 0) {
      snap.ble.trace.shift();
      continue;
    }
    if (snap.cloudTrace.length > 0) {
      snap.cloudTrace = trimTraceLines(
        snap.cloudTrace,
        snap.cloudTrace.length - 1,
        isCloudTracePriorityLine,
      );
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
  // 充电口 4 字段的原始 token：只在这一小撮白名单路径上保留原始整数，其余仍旧只存类型，
  // 因此 `sig` / canonical 完全不变（charge 值变化不影响 sig）。
  const chargeKeyByPath = new Map(CHARGE_PORT_FIELDS.map(([path, key]) => [path, key] as const));
  const chargeRaw = new Map<'fast' | 'slow' | 'gun' | 'conn', string>();
  if (tail) {
    for (const token of tail.split(/\s+/)) {
      const eq = token.lastIndexOf('=');
      if (eq <= 0) continue;
      const path = token.slice(0, eq);
      if (!/^[A-Za-z0-9_.-]+$/.test(path)) continue;
      entries.set(path, statusValueType(token.slice(eq + 1)));
      const chargeKey = chargeKeyByPath.get(path);
      if (chargeKey) chargeRaw.set(chargeKey, token.slice(eq + 1));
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
  const chargePort: { fast?: number; slow?: number; gun?: number; conn?: number } = {};
  for (const [key, raw] of chargeRaw) {
    const value = parseChargePortValue(raw);
    if (value !== undefined) chargePort[key] = value;
  }
  return {
    cloud: {
      statusSchema: {
        fields: Number.isFinite(fields) ? fields : entries.size,
        domains: domainsText.slice(0, 400),
        sig,
        at: now,
        // 只要行里出现过任一充电口字段就带 chargePort（个别无效值渲染时记 `-`），
        // 完全没有充电口字段则不带该键，保证旧车/旧快照输出不变。
        ...(chargeRaw.size > 0 ? { chargePort } : {}),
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
 * `downlink` / `monadownlink` 行的快照压缩：`topic=` 只保留通道类别前缀
 * （`Xmart/Msg/User/...`、`Xp/Msg/Push/...`、`Mona/Msg/User/...`），其余段
 * （uid / deviceId）整体丢弃。
 *
 * 先过 `redactor.topic()` 再过 `topicChannelPrefix()`：前者负责把非结构段变哈希，
 * 后者只留结构段并截断——两道都是“只减不增”，不可能把原文写进快照。其余字段
 * （serviceType / msgType / hasVin / vin / current / matchedCurrent / dropped /
 * action / topkeys / contentkeys）都是数字、短标记、存在性或安全键名，可以原样进快照。
 */
function compactTopicTraceLine(text: string): string | null {
  // 先把连续空白/制表符归一为单空格再解析：`downlink\ttopic=…` 也要能识别。
  const collapsed = text.replace(/\s+/g, ' ').trim();
  const match = /(?:^| )topic=(\S*)/i.exec(collapsed);
  // fail-closed：认不出 `topic=` 的行本身就是异常脏行，丢掉比赌它没带裸标识安全。
  if (!match) return null;
  const prefix = topicChannelPrefix(REPORT_REDACTOR.topic(match[1]));
  return collapsed.replace(match[0], ` topic=${prefix}`);
}

/** 行尾连续同文合并计数上限（` ×N`）；超限/非数字后缀一律丢弃不进快照。 */
const MONA_REPEAT_SUFFIX_MAX = 1_000_000;

/**
 * `monadownlink` 行重净化：忽略全部未知字段，只按统一规则重建受控字段
 * （topic 通道前缀、action 0/1、安全短数字 serviceType/msgType、受控键名清单），
 * 脏快照里手工塞入的取值/超长/敏感键不得进入快照与报告。
 *
 * 合法行尾 ` ×N`（正整数且有上限）会被规范化并重新接回，超长预算先把字段
 * 收敛到 ≤180−后缀长度，保证整行仍 ≤180 且不截半个键名。
 */
function sanitizeMonaDownlinkLine(text: string): string | null {
  const collapsed = text.replace(/\s+/g, ' ').trim();
  const repeatMatch = / ×([1-9]\d*)$/.exec(collapsed);
  let body = collapsed;
  let repeatSuffix = '';
  if (repeatMatch) {
    body = collapsed.slice(0, repeatMatch.index);
    const count = Number(repeatMatch[1]);
    if (Number.isSafeInteger(count) && count >= 1 && count <= MONA_REPEAT_SUFFIX_MAX) {
      repeatSuffix = ` ×${count}`;
    }
  }
  const topicMatch = /(?:^| )topic=(\S*)/i.exec(body);
  if (!topicMatch) return null;
  const line = formatMonaDownlinkLine(
    REPORT_REDACTOR,
    {
      topic: topicMatch[1],
      hasAction: fieldToken(body, 'action') === '1',
      serviceType: fieldToken(body, 'serviceType'),
      msgType: fieldToken(body, 'msgType'),
      topKeys: fieldToken(body, 'topkeys') ?? '',
      contentKeys: fieldToken(body, 'contentkeys') ?? '',
    },
    HEALTH_TRACE_LINE_MAX_CHARS - repeatSuffix.length,
  );
  return `${line}${repeatSuffix}`;
}

/**
 * 把一行已脱敏诊断日志压缩为快照补丁；不相关的前缀返回 `null`。
 *
 * - `vehiclefunctions` → 只留 `type/total/on(=1 的键)`；
 * - `statusschema` → 只留 `fields/domains/sig` 摘要（不存全量叶子）；
 * - `statusadopt` → `cloud.status`（到达时刻与帧数），并清掉旧的 `statusDrop`；
 * - `statusdrop` → `cloud.statusDrop`（只留原因 token + 安全数字 st/mt）；
 * - `mqttlink` → `cloud.mqttLink`（返回码/条数/通道前缀/SUBACK 摘要）；
 * - `statusother`（非状态下行）→ 忽略，不进快照也不改 lastdrop；
 * - `remotecap` / `cloudcap` / `cap` → 结构化摘要或原样（长度受控）；
 * - `ctl` / `fallback` → `bleTrace`；`cloudcmd/cloudack/cloudreject/clouddiff/downlink`
 *   → `cloudTrace`（`downlink` 的 topic 只留通道类别前缀）；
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

  if (text.startsWith('statusadopt ')) {
    const frames = parseOptionalNumber(fieldToken(text, 'frames'));
    // 采纳成功即清掉上一次丢弃记录：`lastdrop` 只表示「自上次成功采纳以来最近一次
    // 真实丢弃」，否则健康车会常驻 lastdrop=no-instant。
    return {
      cloud: {
        status: { at: now, frames: Math.max(0, Math.min(1_000_000, Math.trunc(frames ?? 0))) },
        statusDrop: undefined,
      },
    };
  }

  if (text.startsWith('statusdrop ')) {
    const raw = fieldToken(text, 'reason');
    const drop: NonNullable<HealthSnapshot['cloud']['statusDrop']> = {
      at: now,
      reason: raw !== undefined && STATUS_DROP_REASON_RE.test(raw) ? raw : '-',
    };
    const serviceType = parseOptionalNumber(fieldToken(text, 'serviceType'));
    if (serviceType !== null) drop.serviceType = clampStatusNumber(serviceType);
    const msgType = parseOptionalNumber(fieldToken(text, 'msgType'));
    if (msgType !== null) drop.msgType = clampStatusNumber(msgType);
    const keys = sanitizeStatusDropKeys(fieldToken(text, 'keys'));
    if (keys !== undefined) drop.keys = keys;
    return { cloud: { statusDrop: drop } };
  }

  if (text.startsWith('mqttlink ')) {
    const names = fieldToken(text, 'names') ?? '-';
    // `sub=count=3 codes=0,0,0` 自身含空格，取 ` sub=` 之后的整段（到行尾）。
    const subMatch = /\bsub=(.+)$/.exec(text);
    const sub = subMatch ? subMatch[1].trim() : '-';
    const rc = parseOptionalNumber(fieldToken(text, 'rc')) ?? -1;
    const topics = parseOptionalNumber(fieldToken(text, 'topics')) ?? 0;
    return {
      cloud: {
        mqttLink: {
          at: now,
          rc: clampStatusNumber(rc),
          topics: Math.max(0, Math.min(1_000, Math.trunc(topics))),
          names: normalizeMqttLinkNames(names),
          sub: MQTT_LINK_SUB_RE.test(sub) ? sub.slice(0, 80) : '-',
        },
      },
    };
  }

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

  if (/^monadownlink\b/i.test(text)) {
    const sanitized = sanitizeMonaDownlinkLine(text);
    if (sanitized === null) return null;
    return {
      cloudTrace: { at: now, line: normalizeLineText(sanitized, HEALTH_TRACE_LINE_MAX_CHARS) },
    };
  }

  if (/^downlink\b/i.test(text)) {
    const compacted = compactTopicTraceLine(text);
    if (compacted === null) return null;
    return {
      cloudTrace: { at: now, line: normalizeLineText(compacted, HEALTH_TRACE_LINE_MAX_CHARS) },
    };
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
 * `cloudTrace` 环的优先行：云控证据（cloudcmd/cloudack/cloudreject/clouddiff）
 * 与 MONA 只读首帧；普通 `downlink ` 是非优先行。
 */
export function isCloudTracePriorityLine(line: string): boolean {
  if (typeof line !== 'string') return false;
  return /^(?:cloudcmd|cloudack|cloudreject|clouddiff|monadownlink) /i.test(line);
}

/**
 * 链路环上限裁剪：给了 `isPriority` 时先淘汰最旧的非优先行，仍超限（或全是优先行）
 * 再淘汰最旧的优先行；保持时间顺序。未给谓词时与 `slice(-maxLines)` 完全一致。
 */
function trimTraceLines(
  lines: readonly TraceLine[],
  maxLines: number,
  isPriority?: (line: string) => boolean,
): TraceLine[] {
  if (maxLines <= 0) return [];
  if (lines.length <= maxLines) return lines.slice();
  if (!isPriority) return lines.slice(-maxLines);
  const excess = lines.length - maxLines;
  const keep = new Array<boolean>(lines.length).fill(true);
  let removed = 0;
  for (let i = 0; i < lines.length && removed < excess; i += 1) {
    if (!isPriority(lines[i].line)) {
      keep[i] = false;
      removed += 1;
    }
  }
  for (let i = 0; i < lines.length && removed < excess; i += 1) {
    if (keep[i]) {
      keep[i] = false;
      removed += 1;
    }
  }
  const out: TraceLine[] = [];
  for (let i = 0; i < lines.length; i += 1) {
    if (keep[i]) out.push(lines[i]);
  }
  return out;
}

/**
 * 追加一条链路记录：单行截断到 `maxChars`（默认 180）；连续重复行合并为 ` ×N`
 * （更新为最新时间戳）；超过 `maxLines` 时，给了 `isPriority` 则优先淘汰最旧的
 * 非优先行，否则丢最旧。返回新数组，不修改入参。
 */
export function appendTraceLine(
  list: readonly TraceLine[],
  entry: TraceLine,
  maxLines: number = HEALTH_TRACE_MAX_LINES,
  maxChars: number = HEALTH_TRACE_LINE_MAX_CHARS,
  isPriority?: (line: string) => boolean,
): TraceLine[] {
  const cap = Math.max(1, maxChars);
  const out = list.map((item) => ({ at: item.at, line: item.line }));
  if (maxLines <= 0) return out.slice(0, 0);
  const at = typeof entry.at === 'number' && Number.isFinite(entry.at) ? entry.at : Date.now();
  const rawSource = typeof entry.line === 'string' ? normalizeLineText(entry.line, Number.MAX_SAFE_INTEGER) : '';
  const sanitized = rawSource ? (sanitizeTraceLine(rawSource) ?? '') : '';
  // 超长 GATT 行先压 UUID 并保住 2801/2802/mtu/cccd，再受 180 字符硬上限约束。
  const rawLine = sanitized ? compactGattTraceLine(sanitized) : '';
  if (!rawLine) return trimTraceLines(out, maxLines, isPriority);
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
      return trimTraceLines(out, maxLines, isPriority);
    }
  }

  out.push({ at, line: base });
  return trimTraceLines(out, maxLines, isPriority);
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
    `(?!${SHAPE_VALUE_SRC}(?:[,;\\s)]|$))` +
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

/** 状态链路用 hh:mm:ss：状态帧的到达时刻差几秒就是关键证据，不能只到分钟。 */
function formatClockSeconds(ms: number): string {
  const d = new Date(ms);
  if (Number.isNaN(d.getTime())) return '--:--:--';
  return `${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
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
  let line = `statusschema fields=${ss.fields} domains=${ss.domains || '-'} sig=${ss.sig || '-'}`;
  if (ss.chargePort) {
    const fmt = (v: number | undefined): string =>
      typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 ? String(v) : '-';
    const cp = ss.chargePort;
    line += ` chargePort=fast:${fmt(cp.fast)},slow:${fmt(cp.slow)},gun:${fmt(cp.gun)},conn:${fmt(cp.conn)}`;
  }
  return line;
}

/**
 * `[cloud]` 的状态链路摘要：状态到过没有、到了几帧、最后一条为什么被丢。
 *
 * 一帧都没到时 `at=- frames=0`；`lastdrop` 只在真的丢弃过状态帧时才不是 `-`。
 */
function renderStatusLink(
  status: HealthSnapshot['cloud']['status'],
  drop: HealthSnapshot['cloud']['statusDrop'],
): string {
  // `at` 为 0 表示「有记录但时刻无效」（脏快照归一后的形态），一样按「没到过」展示。
  const at = status && status.at > 0 ? formatClockSeconds(status.at) : '-';
  const frames = status ? status.frames : 0;
  let lastdrop = '-';
  if (drop && drop.reason && drop.reason !== '-') {
    // 状态帧丢弃带上 st/mt/keys，读报告的人能直接区分「st=19 确认帧」与其它类别；
    // 无 keys 时保持旧格式 `(st=..,mt=..)` 不变。
    const keys = sanitizeStatusDropKeys(drop.keys);
    const hasMeta = drop.serviceType !== undefined || drop.msgType !== undefined;
    let meta = '';
    if (keys !== undefined) {
      meta = `(st=${drop.serviceType ?? '-'},mt=${drop.msgType ?? '-'},keys=${keys})`;
    } else if (hasMeta) {
      meta = `(st=${drop.serviceType ?? '-'},mt=${drop.msgType ?? '-'})`;
    }
    lastdrop = `${drop.reason}${meta}`;
  }
  return `status at=${at} frames=${frames} lastdrop=${lastdrop}`;
}

/** `[cloud]` 的 MQTT 建连摘要：`mqtt rc=0 topics=3 names=… sub=count=3 codes=0,0,0`。 */
function renderMqttLink(link: NonNullable<HealthSnapshot['cloud']['mqttLink']>): string {
  return `mqtt rc=${link.rc} topics=${link.topics} names=${link.names || '-'} sub=${link.sub || '-'}`;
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

/** `downlink` 行在链路环里只作辅助证据：裁剪时优先淘汰，绝不挤掉云控证据。
 * 注意只匹配 `downlink `：`monadownlink ` 是独立优先行，不能被当成普通下行。 */
function isDownlinkTraceLine(line: string): boolean {
  return typeof line === 'string' && /^downlink /i.test(line);
}

/**
 * 按 `limit` 选行。给了 `isPriority` 时：先从新到旧收优先行，再用其余行（从新到旧）
 * 填满剩余名额，最后按原时间顺序输出。云控证据（cloudcmd/ack/reject/diff）是优先行，
 * `downlink` 行只填剩余名额——24 行里 20 行下行也挤不掉 cloudreject。
 */
function selectTraceLines(
  lines: readonly TraceLine[],
  limit: number,
  isPriority?: (line: string) => boolean,
): TraceLine[] {
  if (limit <= 0) return [];
  if (!isPriority || lines.length <= limit) return lines.slice(Math.max(0, lines.length - limit));
  const keep = new Set<TraceLine>();
  for (let i = lines.length - 1; i >= 0 && keep.size < limit; i -= 1) {
    if (isPriority(lines[i].line)) keep.add(lines[i]);
  }
  for (let i = lines.length - 1; i >= 0 && keep.size < limit; i -= 1) {
    keep.add(lines[i]);
  }
  return lines.filter((item) => keep.has(item));
}

function renderTraceBlock(
  title: string,
  lines: readonly TraceLine[],
  limit: number,
  total: number,
  isPriority?: (line: string) => boolean,
): string[] {
  const out: string[] = [`${title} (${total}):`];
  if (total === 0) return out;
  const shown = selectTraceLines(lines, limit, isPriority);
  for (const item of shown) {
    out.push(`  ${formatClock(item.at)} ${normalizeLineText(item.line, HEALTH_TRACE_LINE_MAX_CHARS)}`);
  }
  const omitted = total - shown.length;
  if (omitted > 0) out.push(`  …(+${omitted} 条已省略)`);
  return out;
}

/**
 * 把一段报告行集硬截断到 `maxChars`（含换行）；新增三段自带上限，绝不参与外部 trace 裁剪。
 * 截断处补 `~` 标记；若整行放不下则不输出该行。
 */
function clipReportSection(lines: readonly string[], maxChars: number): string[] {
  const out: string[] = [];
  let used = 0;
  for (const line of lines) {
    const need = (out.length > 0 ? 1 : 0) + line.length;
    if (used + need <= maxChars) {
      out.push(line);
      used += need;
      continue;
    }
    const remaining = maxChars - used - (out.length > 0 ? 1 : 0);
    if (remaining >= 2) out.push(`${line.slice(0, remaining - 1)}~`);
    break;
  }
  return out;
}

/** `[ranging]`：二代只测距采集摘要（纯数值，无 MAC/VIN/坐标）。 */
function renderRangingSection(summary: RangingSummary): string[] {
  const hist = summary.hist.length > 0 ? summary.hist.join('/') : '-';
  const line =
    `[ranging] at=${formatClock(summary.at)} win=${summary.win} n=${summary.n}` +
    ` miss=${summary.miss} hist=${hist} p50=${summary.p50} p90=${summary.p90}` +
    ` trend=${summary.trend} near=${summary.nearHits} far=${summary.farHits}`;
  return clipReportSection([line], HEALTH_REPORT_RANGING_MAX_CHARS);
}

/** `[cloud key]`：三代云端只读凭证探测结果（只出接口名/状态/码值/长度/哈希/数量/形状）。 */
function renderV3CloudKeySection(survey: V3CloudKeySurvey): string[] {
  const head = [`[cloud key] at=${formatClock(survey.at)} keyIdHit=${survey.keyIdHit ? 1 : 0}`];
  if (survey.authDataCount !== undefined) head.push(`auth=${survey.authDataCount}`);
  const base = head.join(' ');
  const steps = survey.steps.map((step) => {
    const extras: string[] = [];
    if (step.keyIdLen !== undefined) extras.push(`k${step.keyIdLen}`);
    if (step.keyIdHash) extras.push(`h${step.keyIdHash}`);
    if (step.count !== undefined) extras.push(`n${step.count}`);
    if (step.code !== undefined) extras.push(`c=${step.code}`);
    if (step.shape) extras.push(`s=${step.shape}`);
    return { name: `${step.api}:${step.status}`, extras };
  });
  // 端点名:状态优先（全部保留），再在 150 字符预算内按步补齐码值/长度/哈希/数量/形状。
  const tokens = steps.map((step) => step.name);
  const build = (): string => `${base} steps=${tokens.length > 0 ? tokens.join(' ') : '-'}`;
  for (let i = 0; i < steps.length; i += 1) {
    for (const extra of steps[i].extras) {
      const current = tokens[i];
      const next = current.endsWith(')') ? `${current.slice(0, -1)},${extra})` : `${current}(${extra})`;
      tokens[i] = next;
      if (build().length > HEALTH_REPORT_CLOUD_KEY_MAX_CHARS) tokens[i] = current;
    }
  }
  return clipReportSection([build()], HEALTH_REPORT_CLOUD_KEY_MAX_CHARS);
}

/** `[v3]`：三代实车蓝牙链路摘要（拓扑/阶段状态/回退原因，无报文与材料）。 */
const SIG_SHORT_UUID_RE = /^0000([0-9a-f]{4})-0000-1000-8000-00805f9b34fb$/i;
function shortSigUuid(uuid: string): string {
  const match = SIG_SHORT_UUID_RE.exec(uuid);
  return match ? match[1].toLowerCase() : uuid;
}

function renderV3LinkSection(survey: V3LinkSurvey): string[] {
  const head = [`[v3] at=${formatClock(survey.at)} found=${survey.found ? 1 : 0}`];
  if (survey.mtu !== undefined) head.push(`mtu=${survey.mtu}`);
  if (survey.mtuTooSmall) head.push('mtuTooSmall=1');
  if (survey.cccd) head.push(`cccd=${survey.cccd}`);
  if (survey.elapsedMs !== undefined) head.push(`elapsedMs=${survey.elapsedMs}`);
  if (survey.fallbackReason) head.push(`fallback=${survey.fallbackReason}`);
  const lines = [head.join(' ')];
  if (survey.phases && survey.phases.length > 0) {
    const phases = survey.phases
      .map((phase) => `${phase.stage}:${phase.status}${phase.code !== undefined ? `(${phase.code})` : ''}`)
      .join(' ');
    lines.push(`  phases=${phases}`);
  }
  if (survey.services && survey.services.length > 0) {
    // 厂商（非标准 SIG）服务优先；标准 16-bit SIG 服务靠后且压成短 UUID。
    const ordered = [...survey.services].sort(
      (a, b) => Number(SURVEY_STD_SIG_SVC_RE.test(a.uuid)) - Number(SURVEY_STD_SIG_SVC_RE.test(b.uuid)),
    );
    const chars = ordered.reduce((sum, svc) => sum + svc.chars.length, 0);
    const header = `  topo svc=${ordered.length} chars=${chars}`;
    const budget = HEALTH_REPORT_V3_MAX_CHARS - lines.join('\n').length - 1;
    const suffix = (omitted: number): string => (omitted > 0 ? ` (+${omitted})` : '');
    const lineFor = (parts: string[], omitted: number): string =>
      `${header}${parts.length > 0 ? ` ${parts.join(' ')}` : ''}${suffix(omitted)}`;
    const serviceLabel = (svc: V3LinkService): string =>
      SURVEY_STD_SIG_SVC_RE.test(svc.uuid) ? shortSigUuid(svc.uuid) : svc.uuid;
    // 服务内带 INDICATE 的特征优先，确保关键属性（U4）不被后面其他特征吃掉预算。
    const charTokens = (svc: V3LinkService): string[] =>
      [...svc.chars]
        .sort((a, b) => Number(b.props.includes('INDICATE')) - Number(a.props.includes('INDICATE')))
        .map((char) => `${char.uuid}:${char.props.join('+') || '-'}`);

    const parts: string[] = [];
    let consumed = 0;
    for (let i = 0; i < ordered.length; i += 1) {
      const svc = ordered[i];
      const label = serviceLabel(svc);
      const charList = charTokens(svc);
      const trailing = ordered.length - (i + 1);
      const full = `${label}[${charList.join(';')}]`;
      if (lineFor([...parts, full], trailing).length <= budget) {
        parts.push(full);
        consumed = i + 1;
        continue;
      }
      // 整服务放不下：按特征逐个塞，优先保留厂商特征 UUID + props（含 INDICATE）。
      const kept: string[] = [];
      for (const charToken of charList) {
        const partial = `${label}[${[...kept, charToken].join(';')}]`;
        if (lineFor([...parts, partial], trailing).length <= budget) kept.push(charToken);
        else break;
      }
      if (kept.length > 0) {
        const extra = charList.length - kept.length;
        parts.push(`${label}[${kept.join(';')}${extra > 0 ? `;+${extra}` : ''}]`);
        consumed = i + 1;
        continue;
      }
      // 连一个特征都放不下，退回仅服务名（若仍有空间）。
      const compact = `${label}[chars=${svc.chars.length}]`;
      if (lineFor([...parts, compact], trailing).length <= budget) {
        parts.push(compact);
        consumed = i + 1;
        continue;
      }
      break;
    }
    if (parts.length > 0) lines.push(lineFor(parts, ordered.length - consumed));
  }
  return clipReportSection(lines, HEALTH_REPORT_V3_MAX_CHARS);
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
  // 状态链路摘要放在最前：DM 车型「一帧都没到」是报告里最该先被看到的一条。
  lines.push(renderStatusLink(snap.cloud.status, snap.cloud.statusDrop));
  if (snap.cloud.mqttLink) lines.push(renderMqttLink(snap.cloud.mqttLink));
  if (snap.cloud.cloudCap) lines.push(normalizeLineText(snap.cloud.cloudCap, CLOUD_CAP_MAX_CHARS));
  if (snap.cloud.vehicleFunctions) lines.push(renderVehicleFunctions(snap.cloud.vehicleFunctions));
  if (snap.cloud.statusSchema) lines.push(renderStatusSchema(snap.cloud.statusSchema));
  if (snap.cloud.remoteCapabilities) {
    lines.push(renderRemoteCapabilities(snap.cloud.remoteCapabilities, snap.bucket));
  }

  lines.push('[ble]');
  if (snap.ble.cap) lines.push(renderBleCap(snap.ble.cap));
  if (snap.cloud.keyMeta) lines.push(renderKeyMeta(snap.cloud.keyMeta));
  // 多车型适配实验室三段：各自内置硬上限，排在 trace 前，绝不挤压固定云控事实。
  // 未触发（字段缺失）时不输出该段——绝不写死「未接入」。
  if (snap.ble.ranging) lines.push(...renderRangingSection(snap.ble.ranging));
  if (snap.ble.v3cloud) lines.push(...renderV3CloudKeySection(snap.ble.v3cloud));
  if (snap.ble.v3link) lines.push(...renderV3LinkSection(snap.ble.v3link));
  const bleTraceTotal = snap.ble.trace.length;
  if (bleTraceTotal > 0) {
    lines.push(...renderTraceBlock('trace', snap.ble.trace, bleLimit, bleTraceTotal));
  }

  lines.push('[cloud trace]');
  const cloudTraceTotal = snap.cloudTrace.length;
  if (cloudTraceTotal > 0) {
    lines.push(
      ...renderTraceBlock(
        'cloud trace',
        snap.cloudTrace,
        cloudLimit,
        cloudTraceTotal,
        (line) => !isDownlinkTraceLine(line),
      ),
    );
  }

  return lines.join('\n');
}

/**
 * 渲染紧凑体检报告（Spec §3.4）。
 *
 * - 输入先 `trimSnapshot`，输出恒 ≤ `HEALTH_REPORT_MAX_CHARS`（4000 字符）；
 * - 超长时给 BLE trace / cloud trace 各留保底行数后交替削减较旧行（每桶内部仍优先
 *   保留 cloudcmd/ack/reject/diff 云控证据，非优先 downlink 先淘汰），段尾标
 *   `…(+N 条已省略)`；
 * - 返回前整段再过一道材料段预擦 + redactor（含 8 位 hex 幂等放行与能力键白名单保护），
 *   保证即使调用方塞进脏快照也不输出任何原始敏感值。
 */
export function renderHealthReport(input: HealthReportInput): string {
  const snap = trimSnapshot(input.snapshot);
  const bleTotal = snap.ble.trace.length;
  const cloudTotal = snap.cloudTrace.length;
  let bleLimit = Math.min(bleTotal, HEALTH_TRACE_MAX_LINES);
  let cloudLimit = Math.min(cloudTotal, HEALTH_CLOUD_TRACE_MAX_LINES);
  const bleFloor = Math.min(bleTotal, HEALTH_REPORT_TRACE_MIN_LINES);
  const cloudFloor = Math.min(cloudTotal, HEALTH_REPORT_TRACE_MIN_LINES);

  let report = buildReport(input, snap, bleLimit, cloudLimit);
  // 先按“每桶保底 + 交替削减余量”做公平裁剪：谁的行数多先减谁，避免 BLE trace 被
  // 先削到 0 而 cloud trace 仍占满整段预算。第一阶段保住两桶保底行数；必填字段本身
  // 就吃掉 4000 预算时，第二阶段再同步把保底降为 0，最后仍由兜底切片守住 4000。
  let turn = 0;
  const trimFairly = (bleMin: number, cloudMin: number): void => {
    while (report.length > HEALTH_REPORT_MAX_CHARS && (bleLimit > bleMin || cloudLimit > cloudMin)) {
      const bleCan = bleLimit > bleMin;
      const cloudCan = cloudLimit > cloudMin;
      const takeBle = bleCan && (!cloudCan
        || bleLimit > cloudLimit
        || (bleLimit === cloudLimit && turn % 2 === 0));
      if (takeBle) bleLimit -= 1;
      else cloudLimit -= 1;
      turn += 1;
      report = buildReport(input, snap, bleLimit, cloudLimit);
    }
  };
  trimFairly(bleFloor, cloudFloor);
  if (report.length > HEALTH_REPORT_MAX_CHARS) trimFairly(0, 0);
  const redacted = redactReportText(report);
  return redacted.length > HEALTH_REPORT_MAX_CHARS
    ? redacted.slice(0, HEALTH_REPORT_MAX_CHARS)
    : redacted;
}
