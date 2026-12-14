/**
 * 脱敏诊断日志：多车用户实测出问题时，唯一能安全上传的证据链。
 *
 * 这是**隐私红线的唯一实现处**，不是「顺手打点」的地方。原则：
 *
 * 1. 日志里只允许出现**不可逆短哈希**（8 位 hex）与结构化摘要，不出现任何原始标识：
 *    VIN、uid、手机号、车牌、蓝牙 MAC、卡片号；
 * 2. 令牌类（accessToken / refreshToken / Cookie / sData / MQTT 密码）、蓝牙明文
 *    （authData / verifyCode / 私钥证书）、精确坐标**一个字都不许写**——不是截断，
 *    而是根本不进入日志函数；
 * 3. 车牌最多留省份简称，`cardNo` 最多留尾 4 位；
 * 4. 同一进程共用一个随机盐，所以同一次会话里「车 A」与「车 B」的哈希稳定、可区分、
 *    可关联，而换了盐（重启 App）就对不上，无法反查。
 *
 * 哈希用纯 TS 的两轮 FNV-1a 混合（32 位、8 位 hex），不引第三方依赖：诊断日志不该
 * 为它增加包体积。这不是密码学哈希，但 17 位 VIN 的空间在**只有 8 位输出且混入
 * 进程级随机盐**的前提下不具备可枚举性，且盐本身从不写进日志。
 *
 * 所有事件构造函数只返回一行纯文本，由调用方交给 `xpLog` 落盘；这样脱敏逻辑
 * 与 React Native / 原生模块完全解耦，可以在 Node 下直接单测。
 */

/** 中国大陆车牌省份简称；车牌只允许保留这一位。 */
const PROVINCE_ABBREVIATIONS = '京津冀晋蒙辽吉黑沪苏浙皖闽赣鲁豫鄂湘粤桂琼渝川贵云藏陕甘青宁新';

/**
 * 会话盐：进程启动时生成一次。
 *
 * 用 `Math.random` 而不是加密随机：盐只需要「同一次会话内稳定、下次启动就变」，
 * 它不承担密钥职责（真正的秘密是车架号本身，而车架号根本不出日志）。
 */
export function createSessionSalt(
  now: number = Date.now(),
  random: () => number = Math.random,
): string {
  const parts: string[] = [];
  for (let i = 0; i < 2; i += 1) {
    // 每一段 8 位 hex，两段拼起来避免单次 random 精度不足。
    const value = Math.floor(random() * 0x100000000) >>> 0;
    parts.push(value.toString(16).padStart(8, '0'));
  }
  parts.push((now >>> 0).toString(16).padStart(8, '0'));
  return parts.join('');
}

function fnv1a(text: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i);
    // FNV 质数 16777619 的 32 位等价写法（乘以后溢出取模 2^32）。
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash >>> 0;
}

/** 不可逆短哈希：`salt + value` 与 `value + salt` 两轮混合，输出 8 位小写 hex。 */
export function shortHash(salt: string, value: string): string {
  const a = fnv1a(`${salt}\u0000${value}`);
  const b = fnv1a(`${value}\u0000${salt}\u0001`);
  const mixed = (a ^ ((b >>> 3) | (b << 29))) >>> 0;
  return mixed.toString(16).padStart(8, '0');
}

/** 字段类型摘要：只记「是什么类型、有几个」，绝不记值。 */
export function fieldShape(value: unknown): string {
  if (value === null) return 'null';
  if (value === undefined) return 'undefined';
  if (Array.isArray(value)) return `array(${value.length})`;
  switch (typeof value) {
    case 'string':
      return `string(${value.length})`;
    case 'number':
      return 'number';
    case 'boolean':
      return 'boolean';
    case 'object':
      return `object(${Object.keys(value as object).length})`;
    case 'function':
      return 'function';
    default:
      return typeof value;
  }
}

/** `key:type` 列表，按字段名排序，便于跨两次日志做 diff。 */
export function fieldShapes(record: Record<string, unknown> | null | undefined): string {
  if (!record || typeof record !== 'object') return '-';
  return Object.keys(record)
    .sort()
    .map((key) => `${key}:${fieldShape(record[key])}`)
    .join(',');
}

export interface DiagnosticRedactor {
  /** 本次进程的盐；只用于内存中的哈希，**绝不能被写进日志**。 */
  readonly salt: string;
  /** 任意标识 → 8 位 hex（稳定、不可逆、会话内可区分）。 */
  hash(value: string | number | null | undefined): string;
  /** MQTT 主题脱敏：只保留结构性段名，uid / deviceId / vin 段全部换成哈希。 */
  topic(topic: string): string;
  /** 车牌：最多留省份简称。 */
  plateNo(plateNo: string | null | undefined): string;
  /** 卡号：只留尾 4 位。 */
  cardNoTail(cardNo: string | null | undefined): string;
  /** 手机号：全部隐去（不保留任何位）。 */
  mobile(mobile: string | null | undefined): string;
  /**
   * 最后一道兜底：把调用方不小心拼进文本的敏感原文擦掉。
   *
   * 正常路径不该用到它（事件构造函数一开始就不接受这些值），但日志是要被用户上传到
   * 公开 Issue 的，任何一次「顺手多加了个字段」都不该变成事故。
   */
  text(text: string): string;
}

/** 主题里允许原样保留的结构性段名（不含 uid / deviceId / vin）。 */
const TOPIC_STRUCTURE = new Set([
  'Xmart',
  'Xp',
  'Msg',
  'Send',
  'Push',
  'User',
  'Dev',
  'App',
  '#',
  '+',
  '$',
]);

/**
 * 兜底擦除的敏感键名（`password` 一条覆盖 MQTT 密码与所有 `*Password` 字段）。
 *
 * 键名里既有 `{{...}}` 这种正则元字符，也有 `xp-uid` 这种带连字符的，所以拼进正则前
 * 必须逐个转义；少转义一个 `{` 就会让整个兜底正则编译失败，而兜底一旦失效，任何一次
 * 「顺手多打了个字段」都是明文上传。
 */
const SENSITIVE_KEYS = [
  'accessToken',
  'access_token',
  'refreshToken',
  'refresh_token',
  'token',
  'cookie',
  'setCookie',
  'set-cookie',
  'sData',
  'cardNo',
  'card_no',
  'password',
  'passwd',
  'authorization',
  'authData',
  'auth_data',
  'verifyCode',
  'verify_code',
  'privateKey',
  'clientKey',
  'clientCert',
  // 多车诊断最常被顺手拼进来的标识：uid / 收件人 / 车牌 / 车钥匙 MAC / 签名 / 票 / 直播地址。
  'uid',
  'xp-uid',
  'userId',
  'user_id',
  'mobile',
  'phone',
  'plateNo',
  'plate_no',
  'keyMac',
  'bleMac',
  'xpSign',
  'xp-sign',
  'signature',
  'ticket',
  'camera_live_url',
];

/** 正则转义：键名要当字面量匹配，不能当模式用。 */
function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

const SENSITIVE_KEY_PATTERN = new RegExp(SENSITIVE_KEYS.map(escapeRegExp).join('|'), 'gi');

/**
 * 字段形状声明（`string(17)` / `object(2)` / `number` …）不是机密。
 *
 * `vehicleListLogLine` 的 `fields=` 正是「字段名:形状」列表，目的就是回答「服务端到底
 * 下发了哪些顶层字段」。把它当「键=值」一并擦掉，隐私保护就变成了观测能力丢失。
 * 形状声明永远不可能是一串令牌/手机号/车牌，放行不会降低脱敏强度。
 */
const SHAPE_VALUE = String.raw`(?:string\(\d+\)|array\(\d+\)|object\(\d+\)|number|boolean|null|undefined|function)`;

/**
 * 中国大陆车牌：省份简称 + 发牌机关字母 + 序号。
 *
 * 省份限定在这 31 个简称里，而不是「任意汉字 + 字母数字」：后者会把「粤B12345」之外的
 * 中文句子（例如「京 12345 公里」）也吃掉半句。同时兼容新能源 6 位序号、`·`/`-`/空格
 * 分隔与小写（`i` 标志）。
 */
const CHINA_PLATE_PATTERN =
  /([京津冀晋蒙辽吉黑沪苏浙皖闽赣鲁豫鄂湘粤桂琼渝川贵云藏陕甘青宁新])\s?([A-Z][·\- ]?[A-Z0-9]{4,6}[A-Z0-9挂学警港澳]?)/gi;

export function createRedactor(salt: string = createSessionSalt()): DiagnosticRedactor {
  const hash = (value: string | number | null | undefined): string => {
    if (value === null || value === undefined) return '-';
    const text = String(value).trim().toLowerCase();
    if (!text) return '-';
    return shortHash(salt, text);
  };

  const topic = (raw: string): string => {
    if (typeof raw !== 'string' || !raw.trim()) return '-';
    return raw
      .split('/')
      .map((segment) => {
        if (!segment) return '';
        if (TOPIC_STRUCTURE.has(segment)) return segment;
        return hash(segment);
      })
      .join('/');
  };

  const plateNo = (raw: string | null | undefined): string => {
    if (typeof raw !== 'string') return '-';
    const text = raw.trim();
    if (!text) return '-';
    const first = text[0] ?? '';
    return PROVINCE_ABBREVIATIONS.includes(first) ? `${first}**` : '**';
  };

  const cardNoTail = (raw: string | null | undefined): string => {
    if (typeof raw !== 'string') return '-';
    const text = raw.trim();
    if (!text) return '-';
    // 只留尾 4 位：不足 4 位就是整串都是「尾」，一律隐去。
    return text.length > 4 ? `****${text.slice(-4)}` : '****';
  };

  const mobile = (raw: string | null | undefined): string => {
    if (typeof raw !== 'string' || !raw.trim()) return '-';
    return '1**********';
  };

  const text = (raw: string): string => {
    if (typeof raw !== 'string' || !raw) return '';
    let out = raw;
    // ① 多段 Cookie / Set-Cookie：值里天然带 `;`，任何「遇到 `;` 就收手」的写法都会把
    // 后面几段（`acw_tc=…; _uab_collina=…`）留在日志里。整段擦到行尾才是安全边界。
    out = out.replace(/\b(set-cookie|setCookie|cookie)\b\s*[:=][^\r\n]*/gi, (_m, key: string) => `${key}=***`);
    // ② `Authorization: Bearer <token>` 的值不是一个词，先单独擦掉。
    out = out.replace(/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer ***');
    // ③ 裸 JWT（header.payload.signature，header 恒以 eyJ 开头）：不带 Bearer 前缀时也要擦。
    out = out.replace(/\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g, 'jwt:***');
    // ④ 键值对形式的令牌/密钥/标识：整段值擦成 ***。键名前必须不是字母数字与连字符
    //   （`(?<![\w-])`），否则 `xp-uid` 会被 `uid` 的子匹配先吃掉一半。
    out = out.replace(
      new RegExp(
        `(?<![\\w-])(?:${SENSITIVE_KEY_PATTERN.source})"?\\s*[:=]\\s*(?!${SHAPE_VALUE}(?:[,;\\s]|$))` +
        `("[^"]*"|'[^']*'|[^\\s,;}"'&]+)`,
        'gi',
      ),
      (match) => {
        const sep = match.search(/[:=]/);
        const name = (sep >= 0 ? match.slice(0, sep) : match).replace(/["\s]+$/, '');
        return `${name}=***`;
      },
    );
    // ⑤ BLE 原始帧：`tx 12B a1b2…` / `rx 24B …`。长度是排查所需，帧内容不是。
    //   必须在 VIN 之前做：一帧 17 字节的十六进制正好是 34 个 hex 字符，边界判断容易误撞。
    out = out.replace(/\b([rt]x)\s+(\d+)B\s+[0-9A-Fa-f]+\b/g, (_m, dir: string, size: string) => `${dir} ${size}B [redacted]`);
    // ⑥ 17 位车架号（VIN 字符集排除 I/O/Q）。小写 VIN 同样要擦：日志里的 vin 大小写不定。
    out = out.replace(/\b[A-HJ-NPR-Z0-9]{17}\b/gi, (vin) => `vin:${shortHash(salt, vin.toLowerCase())}`);
    // ⑦ 蓝牙 MAC：`:` 与 `-` 两种分隔都算（`AA-BB-CC-DD-EE-FF` 是 Windows 侧的常见写法）。
    //   哈希前把分隔符一张去掉：否则同一根 MAC 会因写法不同得到两个哈希，在会话里
    //   看起来像两辆车。
    out = out.replace(/\b(?:[0-9A-Fa-f]{2}[:-]){5}[0-9A-Fa-f]{2}\b/g, (mac) =>
      `mac:${hash(mac.replace(/[:-]/g, ''))}`,
    );
    // ⑧ 中国大陆手机号。
    out = out.replace(/(?<!\d)1[3-9]\d{9}(?!\d)/g, 'phone:***');
    // ⑨ 车牌：仅保留省份简称，其余整体隐去。
    out = out.replace(CHINA_PLATE_PATTERN, (_m, province: string) => `${province}**`);
    // ⑩ 精确坐标。
    out = out.replace(
      /\b(lat|latitude|lon|lng|longitude)\s*[:=]\s*-?\d+(?:\.\d+)?/gi,
      (_m, key: string) => `${key}=***`,
    );
    return out;
  };

  return { salt, hash, topic, plateNo, cardNoTail, mobile, text };
}

/** 车辆列表里与多车相关的原始字段取值。 */
export interface VehicleDiagnosticInput {
  vin?: string;
  plateNo?: string;
  vehicleTypeCode?: string;
  vehicleTypeName?: string;
  relationType?: number;
  ownerInfo?: unknown;
  permissions?: { remoteControl?: { isPermanent?: boolean; expireTime?: number | null } };
  function?: Record<string, boolean>;
  [key: string]: unknown;
}

/**
 * `myVehicles` 返回时的观测行。
 *
 * 记：数量、每辆车的顶层字段名与类型摘要、vinHash、车型代码、关系类型、是否带车主
 * 信息、远程控制权限、function 里开启的键列表。**不记**任何字段原值（连字段名之外的
 * 内容都不记），也不记车牌与车主手机号。
 */
export function vehicleListLogLine(
  redactor: DiagnosticRedactor,
  vehicles: readonly VehicleDiagnosticInput[] | null | undefined,
): string {
  const list = vehicles ?? [];
  const items = list.map((vehicle) => {
    const functions = Object.keys(vehicle.function ?? {})
      .filter((key) => (vehicle.function ?? {})[key] === true)
      .sort();
    const remoteControl = vehicle.permissions?.remoteControl;
    return [
      `vin=${redactor.hash(vehicle.vin)}`,
      `type=${vehicle.vehicleTypeCode || vehicle.vehicleTypeName || '-'}`,
      `relation=${vehicle.relationType ?? '-'}`,
      `hasOwnerInfo=${vehicle.ownerInfo ? 'true' : 'false'}`,
      `remoteControl=${remoteControl?.isPermanent === true ? 'true' : 'false'}`,
      `fields=${fieldShapes(vehicle)}`,
      `functions=${functions.join('|') || '-'}`,
    ].join(' ');
  });
  return `myVehicles count=${list.length}${items.length ? ` :: ${items.join(' || ')}` : ''}`;
}

/** 切车来源：初始化、顶栏、设置页、桌面组件。 */
export type SwitchSource = 'init' | 'topbar' | 'settings' | 'widget';

export function switchVehicleLogLine(
  redactor: DiagnosticRedactor,
  fromVin: string | null | undefined,
  toVin: string | null | undefined,
  source: SwitchSource,
): string {
  return `switchVehicle from=${redactor.hash(fromVin)} -> to=${redactor.hash(toVin)} source=${source}`;
}

export interface DownlinkDiagnosticInput {
  topic?: string;
  serviceType?: unknown;
  msgType?: unknown;
  msgVin?: unknown;
  currentVin?: string;
  /** 判定结果：被过滤的异车消息必须留痕，否则「为什么没更新」查不下去。 */
  accepted: boolean;
  matchedCurrent: boolean;
  hasVin: boolean;
}

/** MQTT 下行观测行：主题脱敏 + 报文类别 + vin 判定结论。 */
export function downlinkLogLine(
  redactor: DiagnosticRedactor,
  input: DownlinkDiagnosticInput,
): string {
  const fields = [
    `topic=${redactor.topic(input.topic ?? '')}`,
    `serviceType=${shapeOf(input.serviceType)}`,
    `msgType=${shapeOf(input.msgType)}`,
    `hasVin=${input.hasVin ? 'true' : 'false'}`,
    `vin=${input.hasVin ? redactor.hash(typeof input.msgVin === 'string' ? input.msgVin : '') : '-'}`,
    `current=${redactor.hash(input.currentVin)}`,
    `matchedCurrent=${input.matchedCurrent ? 'true' : 'false'}`,
  ];
  if (!input.accepted) fields.push('dropped=foreign-vin');
  return `downlink ${fields.join(' ')}`;
}

function shapeOf(value: unknown): string {
  return value === undefined || value === null ? '-' : String(value).slice(0, 12);
}

export interface BlePrepareDiagnosticInput {
  /** 阶段：prepare / hold / switch / release。 */
  phase: string;
  vin?: string | null;
  mac?: string | null;
  cardNo?: string | null;
  authDataCount?: number | null;
  /** 认证材料的形状描述（字段名与类型），不传原文。 */
  verifyShape?: Record<string, unknown> | string | null;
  result: string;
}

/** BLE 准备/目标切换观测行：只留哈希、尾号与计数。 */
export function blePrepareLogLine(
  redactor: DiagnosticRedactor,
  input: BlePrepareDiagnosticInput,
): string {
  // verifyShape 允许两种形态：已拼好的字符串，或「键 → 形状描述」的对象（例如
  // `{ code: 'string(4)', index: 'number' }`）。对象里的值本身就是形状描述，不能再按
  // 值的类型摘要一遍（那会变成 `code:string(10)`），否则诊断日志读不出任何信息。
  const verifyShape =
    typeof input.verifyShape === 'string'
      ? input.verifyShape
      : input.verifyShape
        ? Object.keys(input.verifyShape)
          .sort()
          .map((key) => {
            const value = (input.verifyShape as Record<string, unknown>)[key];
            return `${key}:${typeof value === 'string' ? value : fieldShape(value)}`;
          })
          .join(',')
        : '-';
  return [
    'ble',
    `phase=${input.phase}`,
    `vin=${redactor.hash(input.vin)}`,
    `mac=${redactor.hash(input.mac)}`,
    `cardNoTail=${redactor.cardNoTail(input.cardNo)}`,
    `authDataCount=${typeof input.authDataCount === 'number' ? input.authDataCount : '-'}`,
    `verifyShape=${verifyShape}`,
    `result=${input.result}`,
  ].join(' ');
}

/** 日志文件头里的隐私声明（导出/分享共用，措辞与设置页保持一致）。 */
export const DIAGNOSTIC_PRIVACY_NOTE =
  '日志已自动脱敏：不含登录令牌、Cookie、完整车架号、车牌、蓝牙密钥与精确坐标';

export interface DiagnosticHeaderInput {
  vehicleCount?: number;
  /** 车型代码摘要（如 `D55` / `DF`）；车型代码本身不是隐私字段。 */
  typeCodes?: readonly string[];
}

/**
 * 导出/分享文件头的 **JS 段**：车辆数、车型代码摘要、脱敏声明。
 *
 * 只输出 JS 侧独有的字段：导出时刻、App 版本、Android 版本、机型都在原生侧
 * （`XpengBleModule.diagnosticHeader`）输出——两边各写一遍会让文件头出现两组
 * `# exported:` / `# app:`，用户上传后反而不知道该看哪一行。
 *
 * 每行都以 `#` 开头，便于人工一眼区分「文件头」与「日志正文」。
 */
export function diagnosticFileHeader(input: DiagnosticHeaderInput = {}): string {
  const typeCodes = Array.from(new Set((input.typeCodes ?? []).filter(Boolean))).sort();
  return [
    '# xpcarinfo diagnostic log',
    `# vehicles: ${typeof input.vehicleCount === 'number' ? input.vehicleCount : 'unknown'}`,
    `# typeCodes: ${typeCodes.join(',') || 'unknown'}`,
    `# privacy: ${DIAGNOSTIC_PRIVACY_NOTE}`,
  ].join('\n');
}