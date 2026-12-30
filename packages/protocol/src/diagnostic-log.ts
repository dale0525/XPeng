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
  'Mona',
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
 * 主题的**通道类别前缀**：只保留开头连续的结构性段名（如 `Xmart/Msg/User/...`、
 * `Xp/Msg/Push/...`、`Mona/Msg/...`），其余段（uid / deviceId / vin）整体丢弃。
 *
 * 体检报告与 `mqttlink` 行都用它：报告要回答「状态从哪个通道进来」，但绝不能因此
 * 把 uid / deviceId 写进快照。传入已过 `redactor.topic()` 的主题同样成立（hash 段
 * 不在结构表里，直接截断）。
 */
export function topicChannelPrefix(topic: string): string {
  if (typeof topic !== 'string') return '-';
  const segments = topic.split('/').filter((segment) => segment !== '');
  const kept: string[] = [];
  for (const segment of segments) {
    if (!TOPIC_STRUCTURE.has(segment)) break;
    kept.push(segment);
  }
  if (kept.length === 0) return '-';
  return kept.length === segments.length ? kept.join('/') : `${kept.join('/')}/...`;
}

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
  'authDataList',
  'authData',
  'auth_data',
  'verifyCode',
  'verify_code',
  'privateKey',
  'clientKey',
  'clientCert',
  'nickName',
  'nickname',
  'userName',
  'username',
  'clientId',
  'deviceId',
  // BYOK / 大模型接入：API Key、OpenAI Key、自定义接入点与 Base URL。
  'apiKey',
  'api_key',
  'openaiKey',
  'endpoint',
  'baseUrl',
  'base_url',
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
  'mac',
  'xpSign',
  'xp-sign',
  'signature',
  'ticket',
  'camera_live_url',
  // 三代（V3）密钥材料键名：authKey(32B)/sessionKey(256B)/hmacKey(16B)/keyId(16B)。
  'authKey',
  'auth_key',
  'sessionKey',
  'session_key',
  'hmacKey',
  'hmac_key',
  'keyId',
  'key_id',
];

/** 正则转义：键名要当字面量匹配，不能当模式用。 */
function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

const SENSITIVE_KEY_PATTERN = new RegExp(SENSITIVE_KEYS.map(escapeRegExp).join('|'), 'gi');

/** 小写敏感键名集合：供日志构造函数（vehiclefunctions / statusschema）判定键名是否敏感。 */
const SENSITIVE_KEY_SET = new Set(SENSITIVE_KEYS.map((key) => key.toLowerCase()));

/** 坐标类键名：路径里出现时绝不写值（即使不在 SENSITIVE_KEYS 里）。 */
const COORDINATE_KEY_SET = new Set(['lat', 'latitude', 'lon', 'lng', 'longitude']);

/** 键名是否像敏感标识（`vin` 也显式算在内）。 */
export function isSensitiveKeyName(name: string): boolean {
  const lower = name.toLowerCase();
  return SENSITIVE_KEY_SET.has(lower) || lower === 'vin' || COORDINATE_KEY_SET.has(lower);
}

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
    // ③b BYOK 密钥形状：`sk-` 开头、后跟 ≥16 位 [A-Za-z0-9_-]。裸 Key（无键名）也必须擦。
    out = out.replace(/\bsk-[A-Za-z0-9_-]{16,}\b/g, 'sk:***');
    // ④ 键值对形式的令牌/密钥/标识：整段值擦成 ***。键名前必须不是字母数字与连字符
    //   （`(?<![\w-])`），否则 `xp-uid` 会被 `uid` 的子匹配先吃掉一半。
    out = out.replace(
      new RegExp(
        `(?<![\\w-])(?:${SENSITIVE_KEY_PATTERN.source})"?\\s*[:=]\\s*(?!${SHAPE_VALUE}(?:[,;\\s)]|$))` +
        `("[^"]*"|'[^']*'|[^\\s,;}"'&]+)`,
        'gi',
      ),
      (match) => {
        const sep = match.search(/[:=]/);
        const name = (sep >= 0 ? match.slice(0, sep) : match).replace(/["\s]+$/, '');
        // `mac` 键的值若是 MAC 形状走不可逆短哈希（与形状规则 `mac:…` 及原生
        // `LogScrubber.kt` 同一口径）：既满足「新增敏感键必须脱敏」，又保持既有
        // `mac=<hash>` 断言与跨行可关联性；非 MAC 形状的值一律 `***`。
        // 已经是 `mac:<8hex>` / `mac=<8hex>` 的值原样放行，避免导出时的二次处理
        // 把 JS 侧已哈希的 MAC 再擦掉/再哈希，导致跨层哈希不一致。
        if (name.replace(/^["']+/, '').toLowerCase() === 'mac') {
          const rawValue = (sep >= 0 ? match.slice(sep + 1) : '').trim().replace(/^["']+|["']+$/g, '');
          // 与 `vin=-` 同口径：无值占位 `-` 与已擦除 `***` 原样放行，不改写成 `mac=***`。
          if (
            rawValue === '-' ||
            rawValue === '***' ||
            /^[0-9a-f]{8}$/i.test(rawValue) ||
            /^mac:[0-9a-f]{8}$/i.test(rawValue)
          ) {
            return match;
          }
          if (/^(?:[0-9A-Fa-f]{2}[:-]){5}[0-9A-Fa-f]{2}$/.test(rawValue)) {
            return `mac:${hash(rawValue.replace(/[:-]/g, ''))}`;
          }
          return `${name}=***`;
        }
        return `${name}=***`;
      },
    );
    // ④b `vin` 键值显式 hash（非 17 位形态的 VIN 也要进哈希）；已是 8 位哈希/形状声明/
    //    类型关键字时保持原样，避免把 `vehicleListLogLine` 里的 `vin=<hash>` 二次哈希。
    out = out.replace(
      new RegExp(
        `(?<![\\w-])vin\\b["']?\\s*[:=]\\s*(?!${SHAPE_VALUE}(?:[,;\\s)]|$))` +
        `(?:"([^"]*)"|'([^']*)'|([^\\s,;}"'&]+))`,
        'gi',
      ),
      (match, dq: string | undefined, sq: string | undefined, bare: string | undefined) => {
        const value = (dq ?? sq ?? bare ?? '').trim();
        if (
          !value ||
          value === '-' ||
          value === '***' ||
          /^[0-9a-f]{8}$/i.test(value) ||
          /^vin:[0-9a-f]{8}$/i.test(value) ||
          value === 'string' ||
          value === 'number' ||
          value === 'boolean' ||
          value === 'object' ||
          value === 'null'
        ) {
          return match;
        }
        return `vin:${hash(value)}`;
      },
    );
    // ⑤ BLE 原始帧：`tx 12B a1b2…` / `rx 24B …`。长度是排查所需，帧内容不是。
    //   必须在 VIN 之前做：一帧 17 字节的十六进制正好是 34 个 hex 字符，边界判断容易误撞。
    out = out.replace(/\b([rt]x)\s+(\d+)B\s+[0-9A-Fa-f]+\b/g, (_m, dir: string, size: string) => `${dir} ${size}B [redacted]`);
    // ⑤b 三代（V3）裸 hex token 红线：V3 authData/token 是 hex（不是二代 base64 XPBKTH），
    //    真实 token 布局最小 56B = 112 hex，任何 ≥112 连续 hex 一律当高危材料整段抹掉。
    //    必须在 VIN/MAC 之前：整段 hex 不能被形状规则拆散。
    out = out.replace(/(?<![0-9A-Fa-f])[0-9A-Fa-f]{112,}(?![0-9A-Fa-f])/g, 'v3token:***');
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
    // ⑩ 精确坐标：兼容 JSON 引号形态（`"latitude":31.23`、`"lat": "22.5"`）以及
    //    浮点/整数/负值。键与值两侧的引号都可选；只保留键名，值一律 `***`。
    out = out.replace(
      /(?<![\w-])(lat|latitude|lon|lng|longitude)\b["']?\s*[:=]\s*["']?\s*-?\d+(?:\.\d+)?["']?/gi,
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

export interface MonaDownlinkDiagnosticInput {
  topic?: string;
  /** 已 JSON.parse 的 MONA 下行报文；只读取存在性与顶层键名，绝不复述任何取值。 */
  msg?: unknown;
}

/**
 * MONA/Msg 只读诊断行：主题只留通道前缀，字段只出存在标记/安全数字/脱敏键名。
 *
 * 绝不输出 action 值、service_type/msg_type 原文（非安全数字一律 `-`）、
 * msg_content 取值、VIN/token/手机号/经纬度或 payload 里任何值字符串。
 */
export function monaDownlinkLogLine(
  redactor: DiagnosticRedactor,
  input: MonaDownlinkDiagnosticInput,
): string {
  const topic = typeof input?.topic === 'string' ? input.topic : '';
  const msg = input?.msg;
  const record =
    msg !== null && typeof msg === 'object' && !Array.isArray(msg)
      ? (msg as Record<string, unknown>)
      : null;
  const hasAction =
    record !== null && Object.prototype.hasOwnProperty.call(record, 'action');
  const content = record?.msg_content;
  const contentIsObject =
    content !== null && typeof content === 'object' && !Array.isArray(content);
  return formatMonaDownlinkLine(redactor, {
    topic,
    hasAction,
    serviceType: record?.service_type,
    msgType: record?.msg_type,
    topKeys: record ? Object.keys(record) : [],
    contentKeys: contentIsObject ? Object.keys(content as Record<string, unknown>) : [],
  });
}

function shapeOf(value: unknown): string {
  if (typeof value === 'number' && Number.isFinite(value)) return String(Math.trunc(value)).slice(0, 12);
  if (typeof value === 'string' && /^\d{1,12}$/.test(value.trim())) return value.trim();
  return '-';
}

/** MONA 只读诊断行总长上限（与体检快照单行上限一致）。 */
export const MONA_DOWNLINK_LINE_MAX_CHARS = 180;
/** 主题通道前缀最大长度（正常 Mona/Msg/User/... 只需 17）。 */
const MONA_TOPIC_MAX_CHARS = 48;
/** 每个键名清单（topkeys / contentkeys）的输出总长预算，含 `+N` 省略标记。 */
export const MONA_KEY_FIELD_MAX_CHARS = 44;

/** 诊断行 `keys=` 最多列几个顶层键名。 */
export const SAFE_KEY_NAMES_MAX = 5;
/**
 * 协议顶层字段名长上限：实测最长 25（`front_left_window_position`），取 32 留余量。
 *
 * 不能按 `digital_vehicle`（15）收紧：`driver_door_lock_st`（19）、
 * `sky_sun_shade_position`（21）、`dipped_headlight_status`（22）等都是车控回执顶层键，
 * 被长度上限误伤等于把「下行到了但带了什么」的诊断信息丢掉（用 32 不影响隐私）。
 */
const SAFE_KEY_NAME_MAX_CHARS = 32;
const SAFE_KEY_NAME_RE = /^[A-Za-z][A-Za-z0-9_.-]*$/;
/** 纯 12+ 位 hex、20+ 位 base64 形态键名明显是动态标识而非协议字段名。 */
const OPAQUE_HEX_KEY_RE = /^[0-9A-Fa-f]{12,}$/;
const OPAQUE_BASE64_KEY_RE = /^[A-Za-z0-9+/]{20,}={0,2}$/;

function isOpaqueKeyName(key: string): boolean {
  if (OPAQUE_HEX_KEY_RE.test(key)) return true;
  if (!OPAQUE_BASE64_KEY_RE.test(key)) return false;
  const hasLower = /[a-z]/.test(key);
  const hasUpper = /[A-Z]/.test(key);
  const hasDigit = /\d/.test(key);
  const classes = Number(hasLower) + Number(hasUpper) + Number(hasDigit);
  return classes >= 2;
}

/** 单个键名是否可安全列入诊断日志（长度/字符/敏感/不透明形态）。 */
export function isSafeKeyName(key: string): boolean {
  if (typeof key !== 'string' || !key || key.length > SAFE_KEY_NAME_MAX_CHARS) return false;
  if (!SAFE_KEY_NAME_RE.test(key)) return false;
  if (isSensitiveKeyName(key)) return false;
  if (isOpaqueKeyName(key)) return false;
  return true;
}

/**
 * 安全键名清单 → 受控单行 token：最多 [maxKeys] 个、总长 ≤ [maxChars]
 * （含 `+N` 省略标记）；按整项取舍，绝不截半个键名。
 *
 * 入参可以是键名数组，也可以是已拼好的逗号 token（脏快照重净化用）；后者的
 * `+N` 标记会被保留并计入省略数。无有效项返回 `-`。
 */
export function formatSafeKeyList(
  source: readonly string[] | string | undefined,
  maxChars: number = MONA_KEY_FIELD_MAX_CHARS,
  maxKeys: number = SAFE_KEY_NAMES_MAX,
): string {
  const rawItems = Array.isArray(source)
    ? source
    : typeof source === 'string'
      ? source.split(',')
      : [];
  const valid: string[] = [];
  let omittedBase = 0;
  for (const raw of rawItems) {
    const item = typeof raw === 'string' ? raw.trim() : '';
    if (!item) continue;
    if (/^\+\d{1,6}$/.test(item)) {
      omittedBase = Math.max(omittedBase, Number(item.slice(1)));
      continue;
    }
    if (!isSafeKeyName(item) || valid.includes(item)) continue;
    valid.push(item);
  }
  const limit = Math.max(1, Math.trunc(maxChars));
  const countLimit = Math.max(1, Math.trunc(maxKeys));
  if (valid.length === 0) {
    const marker = omittedBase > 0 ? `+${omittedBase}` : '-';
    return marker.length <= limit ? marker : '-';
  }
  const kept: string[] = [];
  let used = 0;
  for (let i = 0; i < valid.length; i += 1) {
    if (kept.length >= countLimit) break;
    const key = valid[i];
    const sep = kept.length > 0 ? 1 : 0;
    const omittedAfter = omittedBase + (valid.length - (kept.length + 1));
    const suffixLen = omittedAfter > 0 ? 1 + `+${omittedAfter}`.length : 0;
    if (used + sep + key.length + suffixLen > limit) break;
    kept.push(key);
    used += sep + key.length;
  }
  if (kept.length === 0) {
    const marker = `+${omittedBase + valid.length}`;
    return marker.length <= limit ? marker : '-';
  }
  const omitted = omittedBase + (valid.length - kept.length);
  return omitted > 0 ? `${kept.join(',')},+${omitted}` : kept.join(',');
}

/**
 * `msg_content` 顶层键名摘要（**只出键名、不出取值**）。
 *
 * 白名单收紧（隐私纵深）：跳过命中 `isSafeKeyName` 的敏感/不透明键名、
 * 拒绝纯数字键名与非法字符、键名长度收到协议实际字段长（≤32）；最多 [max] 个。
 * 逗号分隔的键名清单不会被 `redactor.text` 的 `key=value` 规则擦掉，所以这里必须自己挡住。
 */
export function safeKeyNames(content: unknown, max: number = SAFE_KEY_NAMES_MAX): string {
  if (!content || typeof content !== 'object' || Array.isArray(content)) return '-';
  const limit = Math.max(1, Math.trunc(max));
  const keys: string[] = [];
  for (const key of Object.keys(content as Record<string, unknown>)) {
    if (!isSafeKeyName(key)) continue;
    keys.push(key);
    if (keys.length >= limit) break;
  }
  return keys.length > 0 ? keys.join(',') : '-';
}

export interface MonaDownlinkLineFields {
  topic?: string;
  hasAction?: boolean;
  serviceType?: unknown;
  msgType?: unknown;
  topKeys?: readonly string[] | string;
  contentKeys?: readonly string[] | string;
}

/**
 * 按统一规则拼装受控长度的 `monadownlink` 行（构造与脏快照重净化共用）。
 *
 * 只输出主题通道前缀、action 存在标记、安全短数字 serviceType/msgType 与两个
 * 受控键名清单；整行硬上限 [maxChars]（默认 180），超长词条按整项丢弃 + `+N`。
 */
export function formatMonaDownlinkLine(
  redactor: DiagnosticRedactor,
  input: MonaDownlinkLineFields,
  maxChars: number = MONA_DOWNLINK_LINE_MAX_CHARS,
): string {
  const lineLimit = Math.max(1, Math.trunc(maxChars));
  const topicToken = topicChannelPrefix(
    redactor.topic(typeof input?.topic === 'string' ? input.topic : ''),
  ).slice(0, MONA_TOPIC_MAX_CHARS);
  const head = [
    'monadownlink',
    `topic=${topicToken}`,
    `action=${input?.hasAction ? '1' : '0'}`,
    `serviceType=${shapeOf(input?.serviceType)}`,
    `msgType=${shapeOf(input?.msgType)}`,
  ].join(' ');
  const suffixOverhead = ' topkeys='.length + ' contentkeys='.length;
  const valueBudget = Math.max(2, lineLimit - head.length - suffixOverhead);
  const desiredTop = formatSafeKeyList(input?.topKeys, valueBudget, SAFE_KEY_NAMES_MAX);
  const desiredContent = formatSafeKeyList(
    input?.contentKeys,
    valueBudget,
    SAFE_KEY_NAMES_MAX,
  );
  let topKeys = desiredTop;
  let contentKeys = desiredContent;
  if (desiredTop.length + desiredContent.length > valueBudget) {
    const totalDesired = desiredTop.length + desiredContent.length;
    const topBudget = Math.max(
      1,
      Math.min(valueBudget - 1, Math.floor((valueBudget * desiredTop.length) / totalDesired)),
    );
    const contentBudget = Math.max(1, valueBudget - topBudget);
    topKeys = formatSafeKeyList(input?.topKeys, topBudget, SAFE_KEY_NAMES_MAX);
    contentKeys = formatSafeKeyList(input?.contentKeys, contentBudget, SAFE_KEY_NAMES_MAX);
  }
  return redactor.text(
    `${head} topkeys=${topKeys} contentkeys=${contentKeys}`,
  );
}

/** `mqttlink` 行里最多列几个通道前缀。 */
export const MQTT_LINK_MAX_NAMES = 6;

export interface MqttLinkLogInput {
  /** CONNACK 返回码（非有限数归一 -1）。 */
  rc: number;
  /** 订阅主题条数。 */
  topics: number;
  /** 订阅主题清单（只用于提取通道类别前缀，绝不输出原文）。 */
  topicList: readonly string[];
  /** SUBACK 每个订阅的返回码（空表 = 没收到 SUBACK）。 */
  subCodes: readonly number[];
}

/**
 * `mqttlink` 诊断行：连接返回码 + 订阅条数 + 通道类别前缀清单 + SUBACK 摘要。
 *
 * 只出通道前缀（先 `redactor.topic()` 再 `topicChannelPrefix()`，两道只减不增）与
 * 数字，绝不含主题原文里的 uid / deviceId；订阅被 broker 拒（codes 含 128）时一眼可见。
 */
export function mqttLinkLogLine(redactor: DiagnosticRedactor, input: MqttLinkLogInput): string {
  const rc = Number.isFinite(input?.rc) ? Math.trunc(input.rc) : -1;
  const topics =
    Number.isFinite(input?.topics) && input.topics >= 0 ? Math.trunc(input.topics) : 0;
  const list = Array.isArray(input?.topicList) ? input.topicList : [];
  const names =
    list
      .map((topic) => topicChannelPrefix(redactor.topic(typeof topic === 'string' ? topic : '')))
      .slice(0, MQTT_LINK_MAX_NAMES)
      .join(',') || '-';
  // 与 `normalizeSubackCodes` 同口径：只收 0..255 的整数（128 = broker 拒绝订阅）；
  // 小数/越界/非数字一律丢弃（1.5 不能被截成 1 冒充合法返回码）。
  const codes = (Array.isArray(input?.subCodes) ? input.subCodes : []).filter(
    (code): code is number =>
      typeof code === 'number' && Number.isInteger(code) && code >= 0 && code <= 255,
  );
  const sub = codes.length === 0 ? 'none' : `count=${codes.length} codes=${codes.join(',')}`;
  // 与同文件其它 `*LogLine` 契约一致：返回前过 `redactor.text()`（纵深防御，正常调用方已脱敏）。
  return redactor.text(`mqttlink rc=${rc} topics=${topics} names=${names} sub=${sub}`);
}

/**
 * 下行回执里的失败原因：`msg` → `desc` → `error_message` 依次取第一个非空字符串。
 *
 * 只读 `msg_content`（即调用方传入的 content）**顶层**这三个字段；`remote-start.ts` 的
 * 路径另有 `JSON.parse` 字符串内容与 `root.*` 兜底，本路径未涉及（也不为对齐而扩大解析
 * 范围）。这里返回**原文**，脱敏与截断交给 `downlinkReasonText`。
 */
export function downlinkReasonOf(content: unknown): string | undefined {
  if (content === null || typeof content !== 'object') return undefined;
  const record = content as Record<string, unknown>;
  for (const key of ['msg', 'desc', 'error_message'] as const) {
    const value = record[key];
    if (typeof value === 'string' && value.trim() !== '') return value;
  }
  return undefined;
}

/** 回执原因落日志/上屏的最大长度（含省略号）：够读出「为什么被拒」，又不把整段报文带出去。 */
export const DOWNLINK_REASON_MAX_CHARS = 40;

/**
 * 回执原因 → 可直接落日志与上屏的单行短文本：脱敏 → 折叠换行/连续空白 → 截断到 40 个码点。
 *
 * 截断按**码点**而不是 UTF-16 单元：emoji/其它代理对不能被切成孤立代理（那既是乱码，
 * 也会让日志文件/剪贴板出现非法编码）。`maxChars` 语义是「结果长度（含末尾省略号）」。
 *
 * 原因缺失（无字段或全空白）返回 `undefined`，调用方据此保持原有文案不变。
 */
export function downlinkReasonText(
  redactor: DiagnosticRedactor,
  content: unknown,
  maxChars: number = DOWNLINK_REASON_MAX_CHARS,
): string | undefined {
  const raw = downlinkReasonOf(content);
  if (raw === undefined) return undefined;
  const cleaned = redactor.text(raw).replace(/\s+/g, ' ').trim();
  if (!cleaned) return undefined;
  const limit = Math.max(1, maxChars);
  // Array.from 按码点切分：`length` 也是码点数，保证「截断位置」与「长度断言」同一口径。
  const codepoints = Array.from(cleaned);
  if (codepoints.length <= limit) return cleaned;
  return `${codepoints.slice(0, limit - 1).join('')}…`;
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

// ---- 云控日志行（Issue #11 §1.6） -------------------------------------------------------

export interface CloudCommandLogInput {
  capability: string;
  commandId: string;
  serviceType: number;
  cmdType?: number;
  cmdValue?: number | string;
  mode?: number;
  zone?: number;
  source: 'ble' | 'cloud';
  msgId?: string;
}

function formatOptionalNumber(value: number | undefined | null): string {
  return typeof value === 'number' && Number.isFinite(value) ? String(value) : '-';
}

function formatCmdValue(value: number | string | undefined): string {
  if (typeof value === 'number') return Number.isFinite(value) ? String(value) : '-';
  if (typeof value === 'string') return value || '-';
  return '-';
}

/** 云控下发观测行：只记能力/指令/参数类别与 msgId 短哈希，绝不记原始报文。 */
export function cloudCommandLogLine(
  redactor: DiagnosticRedactor,
  input: CloudCommandLogInput,
): string {
  const line = [
    'cloudcmd',
    `cap=${input.capability || '-'}`,
    `cmd=${input.commandId || '-'}`,
    `st=${formatOptionalNumber(input.serviceType)}`,
    `ct=${formatOptionalNumber(input.cmdType)}`,
    `cv=${formatCmdValue(input.cmdValue)}`,
    `mode=${formatOptionalNumber(input.mode)}`,
    `zone=${formatOptionalNumber(input.zone)}`,
    `src=${input.source}`,
    `ref=${input.msgId ? redactor.hash(input.msgId) : '-'}`,
  ].join(' ');
  return redactor.text(line);
}

export interface CloudAckLogInput {
  capability: string;
  commandId: string;
  msgId?: string;
  code?: number;
  ok: boolean;
  elapsedMs: number;
}

/** 云控回执观测行。 */
export function cloudAckLogLine(
  redactor: DiagnosticRedactor,
  input: CloudAckLogInput,
): string {
  const line = [
    'cloudack',
    `cap=${input.capability || '-'}`,
    `cmd=${input.commandId || '-'}`,
    `ref=${input.msgId ? redactor.hash(input.msgId) : '-'}`,
    `code=${formatOptionalNumber(input.code)}`,
    `ok=${input.ok ? '1' : '0'}`,
    `elapsedMs=${formatOptionalNumber(input.elapsedMs)}`,
  ].join(' ');
  return redactor.text(line);
}

export interface CloudLockFailureInput {
  error?: string;
  echo?: unknown;
}

const CLOUD_LOCK_RETURNED_RE = /^车辆返回\s*(\d+)(?:\s*[：:]\s*([\s\S]*))?$/;
const CLOUD_LOCK_HTTP_RE = /\b(?:http|status)\s*(?:code)?\s*[=:]?\s*([1-5]\d{2})\b/i;
const CLOUD_LOCK_CONTROL_RE = /[\u0000-\u001F\u007F-\u009F]/;
const CLOUD_LOCK_ESCAPE_RE = /\\/;
const CLOUD_LOCK_AUTH_RE = /\b(?:basic|bearer)\b/i;
const CLOUD_LOCK_SENSITIVE_RE = /(?:\b(?:authorization|auth|authenticate|token|access_?token|refresh_?token|id_?token|password|passwd|pwd|secret|apikey|api_?key|auth_?data|verify_?code|ticket|cookie|signature|sign|session_?key|private_?key)\b|[\"']?(?:token|access_?token|refresh_?token|password|secret|authorization|cookie|ticket|signature|apikey|api_?key)[\"']?\s*[:=])/i;
const CLOUD_LOCK_COORD_RE = /-?\d{1,3}\.\d{2,}(?:\s*[,，/]\s*|\s+)-?\d{1,3}\.\d{2,}|\b(?:lat(?:itude)?|lon(?:gitude)?|lng)\b\s*[:=]\s*-?\d+(?:\.\d+)?/i;
const CLOUD_LOCK_SAFE_PHRASES = new Set([
  '超时', '请求超时', '操作超时', '限流', '请求限流', '操作限流', '请求过于频繁',
  '操作频繁', '频繁操作', '车门未关', '车门未锁', '车窗未关', '尾门未关',
  '后备箱未关', '车辆已启动', '车辆行驶中', '车辆未驻车', '请先锁车',
  '前置条件不满足', '无权限', '权限不足', '未授权', '操作失败', '请求失败',
  '参数错误', '参数无效', '功能不可用', '不支持的操作', '车辆离线', '设备离线',
  '网络异常', '连接失败', '蓝牙未连接', '信号弱', '距离过远', '系统繁忙',
  '请稍后重试', '操作已取消', '状态未就绪', '未就绪', '服务异常', '服务不可用',
  '车辆不在线', '车辆无响应', '车辆未响应', '车辆已锁定', '车辆未锁定',
  '车辆已上锁', '车辆已解锁', '验证失败', '认证失败', '钥匙未就绪', '资源不足',
  '请求被拒绝', '拒绝访问', '已过期', '当前状态不支持', '当前状态不允许',
  '不允许的操作', '车辆不支持', '暂不支持', '操作受限', '此操作受限',
  '验证码错误', '验证码已过期', '登录已过期', '任务超时', '操作超时请重试',
  '请求已取消',
]);
const CLOUD_LOCK_SAFE_REASONS = new Set([
  'timeout', 'rate_limited', 'rate limited', 'door_open', 'vehicle_moving',
  'not_allowed', 'not_ready', 'offline', 'busy', 'forbidden', 'unauthorized',
  'permission_denied', 'precondition_failed', 'invalid_param',
  'invalid_parameter', 'operation_failed', 'request_failed',
  'service_unavailable', 'too_many_requests', 'already_locked', 'not_supported',
]);

/**
 * 自动闭锁云端兜底失败行的脱敏摘要。
 *
 * 只从 `CommandResult` 里取安全的数字返回码、白名单可信短语/短码或错误分类；
 * 拒因先拒绝控制字符、转义串、认证方案、凭据键值与裸坐标，未命中白名单统一写
 * `redacted`。不输出未知原始 `error`、完整 `echo`、令牌、VIN 或任意个人信息。
 */
function sanitizeCloudLockReason(
  redactor: DiagnosticRedactor,
  raw: unknown,
): string | undefined {
  if (typeof raw !== 'string') return undefined;
  if (CLOUD_LOCK_CONTROL_RE.test(raw)) return 'redacted';
  if (CLOUD_LOCK_ESCAPE_RE.test(raw)) return 'redacted';
  if (CLOUD_LOCK_AUTH_RE.test(raw)) return 'redacted';
  if (CLOUD_LOCK_SENSITIVE_RE.test(raw)) return 'redacted';
  if (CLOUD_LOCK_COORD_RE.test(raw)) return 'redacted';
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  const cleaned = redactor.text(trimmed).replace(/\s+/g, ' ').trim();
  if (!cleaned || CLOUD_LOCK_CONTROL_RE.test(cleaned)) return 'redacted';
  if (CLOUD_LOCK_SENSITIVE_RE.test(cleaned) || CLOUD_LOCK_COORD_RE.test(cleaned)) return 'redacted';
  if (Array.from(cleaned).length > 40) return 'redacted';
  if (
    CLOUD_LOCK_SAFE_PHRASES.has(cleaned) ||
    CLOUD_LOCK_SAFE_REASONS.has(cleaned.toLowerCase())
  ) {
    return cleaned;
  }
  return 'redacted';
}

export function cloudLockFailureLogLine(
  redactor: DiagnosticRedactor,
  input: CloudLockFailureInput,
): string {
  const error = typeof input.error === 'string' ? input.error.trim() : '';
  const echo =
    input.echo && typeof input.echo === 'object' && !Array.isArray(input.echo)
      ? (input.echo as Record<string, unknown>)
      : null;

  let kind = 'error';
  let code: number | undefined;
  let reason: string | undefined;
  let http: number | undefined;

  if (echo) {
    const rawCode = echo.code;
    if (
      typeof rawCode === 'number' &&
      Number.isInteger(rawCode) &&
      rawCode >= 0 &&
      rawCode <= 999999
    ) {
      code = rawCode;
    }
  }
  const echoReason = echo ? downlinkReasonOf(echo) : undefined;
  const m = CLOUD_LOCK_RETURNED_RE.exec(error);
  if (m) {
    kind = 'rejected';
    if (code === undefined) {
      const parsed = Number(m[1]);
      if (Number.isInteger(parsed) && parsed >= 0 && parsed <= 999999) code = parsed;
    }
    if (echoReason !== undefined) reason = sanitizeCloudLockReason(redactor, echoReason);
    if (reason === undefined && m[2]) {
      reason = sanitizeCloudLockReason(redactor, m[2]);
    }
  } else if (code !== undefined) {
    kind = 'rejected';
    if (echoReason !== undefined) reason = sanitizeCloudLockReason(redactor, echoReason);
  } else if (/未回执|超时|timeout/i.test(error)) {
    kind = 'timeout';
  } else if (/连接未就绪|未连接|offline/i.test(error)) {
    kind = 'offline';
  } else if (/车辆已切换|switched/i.test(error)) {
    kind = 'switched';
  } else if (/mqtt|publish|网络|socket|http/i.test(error)) {
    kind = 'transport';
  }

  const httpMatch = CLOUD_LOCK_HTTP_RE.exec(error);
  if (httpMatch) {
    const parsed = Number(httpMatch[1]);
    if (Number.isInteger(parsed) && parsed >= 100 && parsed <= 599) http = parsed;
  }

  const parts = ['cloudlockfail', `kind=${kind}`];
  if (code !== undefined) parts.push(`code=${code}`);
  if (http !== undefined) parts.push(`http=${http}`);
  if (reason !== undefined) parts.push(`reason=${reason}`);
  return redactor.text(parts.join(' '));
}

export interface CloudRejectLogInput {
  capability: string;
  commandId: string;
  code?: number;
  message?: string;
}

/** 云控拒收观测行：中文原因先脱敏、折叠换行，再截断到 80 字。 */
export function cloudRejectLogLine(
  redactor: DiagnosticRedactor,
  input: CloudRejectLogInput,
): string {
  const raw = typeof input.message === 'string' ? input.message : '';
  const cleaned = redactor.text(raw).replace(/\s+/g, ' ').trim().slice(0, 80);
  const line = [
    'cloudreject',
    `cap=${input.capability || '-'}`,
    `cmd=${input.commandId || '-'}`,
    `code=${formatOptionalNumber(input.code)}`,
    `reason=${cleaned || '-'}`,
  ].join(' ');
  return redactor.text(line);
}

/** 白名单能力观测路径：这些路径的值可以写，其余只写类型。 */
const VALUE_OBSERVABLE_PREFIXES = [
  'instant.seat.',
  'instant.door.',
  'instant.charge.',
  'interval.charge.',
] as const;
const HVAC_INNER_TEMP_KEY = 'hvac_inner_temp';

function isValueObservablePath(path: string): boolean {
  if (path.startsWith('interval.drive.')) return false;
  if (VALUE_OBSERVABLE_PREFIXES.some((prefix) => path.startsWith(prefix))) return true;
  if (path.startsWith('instant.hvac.')) {
    return !path.split('.').includes(HVAC_INNER_TEMP_KEY);
  }
  return false;
}

function hasSensitivePathSegment(path: string): boolean {
  return path.split('.').some((segment) => isSensitiveKeyName(segment));
}

function isCloudDiffFieldAllowed(field: string): boolean {
  if (!field || !/^[A-Za-z0-9_.]+$/.test(field)) return false;
  if (hasSensitivePathSegment(field)) return false;
  return isValueObservablePath(field);
}

export interface CloudDiffLogInput {
  capability: string;
  commandId: string;
  field: string;
  expect: number;
  read: number;
  elapsedSec: number;
}

/** 回读差异观测行：字段不在白名单或像敏感字段时只写 `field=redacted`，不写数值。 */
export function cloudDiffLogLine(
  redactor: DiagnosticRedactor,
  input: CloudDiffLogInput,
): string {
  if (!isCloudDiffFieldAllowed(input.field)) {
    return redactor.text(
      `clouddiff cap=${input.capability || '-'} cmd=${input.commandId || '-'} field=redacted`,
    );
  }
  const line = [
    'clouddiff',
    `cap=${input.capability || '-'}`,
    `cmd=${input.commandId || '-'}`,
    `field=${input.field}`,
    `expect=${formatOptionalNumber(input.expect)}`,
    `read=${formatOptionalNumber(input.read)}`,
    `elapsedSec=${formatOptionalNumber(input.elapsedSec)}`,
  ].join(' ');
  return redactor.text(line);
}

// ---- 纯只读车型体检快照行（Issue #11 §1.6） -------------------------------------------

export interface VehicleFunctionsLogInput {
  vin: string;
  typeCode: string;
  functions?: Record<string, boolean>;
}

/** `vehicle.function` 全量布尔键值摘要：键名排序，VIN 只出哈希，敏感键名不写值。 */
export function vehicleFunctionsLogLine(
  redactor: DiagnosticRedactor,
  input: VehicleFunctionsLogInput,
): string {
  const functions = input.functions ?? {};
  const keys = Object.keys(functions).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const entries = keys.map((key) => {
    const safeKey = key.replace(/[^A-Za-z0-9_.-]/g, '_');
    if (isSensitiveKeyName(key)) return `${safeKey}=***`;
    return `${safeKey}=${functions[key] === true ? '1' : '0'}`;
  });
  const tail = entries.length ? ` ${entries.join(' ')}` : '';
  const line = `vehiclefunctions vin=${redactor.hash(input.vin)} type=${input.typeCode || '-'} total=${entries.length} ::${tail}`;
  return redactor.text(line);
}

type StatusLeafType = 'number' | 'string' | 'boolean' | 'object' | 'null';

interface StatusLeaf {
  path: string;
  type: StatusLeafType;
  raw: unknown;
}

function statusLeafType(value: unknown): StatusLeafType {
  if (value === null || value === undefined) return 'null';
  if (Array.isArray(value)) return 'object';
  switch (typeof value) {
    case 'number':
      return 'number';
    case 'string':
      return 'string';
    case 'boolean':
      return 'boolean';
    case 'object':
      return 'object';
    default:
      return 'null';
  }
}

function collectStatusLeaves(status: unknown): StatusLeaf[] {
  const leaves: StatusLeaf[] = [];
  const walk = (value: unknown, path: string): void => {
    if (value !== null && typeof value === 'object') {
      if (Array.isArray(value)) {
        if (value.length === 0) {
          leaves.push({ path, type: 'object', raw: value });
          return;
        }
        value.forEach((item, index) => walk(item, `${path}.${index}`));
        return;
      }
      const keys = Object.keys(value as Record<string, unknown>);
      if (keys.length === 0) {
        leaves.push({ path, type: 'object', raw: value });
        return;
      }
      for (const key of keys.sort()) {
        walk((value as Record<string, unknown>)[key], path ? `${path}.${key}` : key);
      }
      return;
    }
    leaves.push({ path, type: statusLeafType(value), raw: value });
  };
  if (status !== null && typeof status === 'object' && !Array.isArray(status)) {
    for (const key of Object.keys(status as Record<string, unknown>).sort()) {
      walk((status as Record<string, unknown>)[key], key);
    }
  }
  return leaves;
}

function renderStatusLeaf(leaf: StatusLeaf): string {
  const typed = `${leaf.path}=${leaf.type}`;
  if (hasSensitivePathSegment(leaf.path)) return typed;
  if (!isValueObservablePath(leaf.path)) return typed;
  if (typeof leaf.raw === 'number') {
    return Number.isFinite(leaf.raw) ? `${leaf.path}=${leaf.raw}` : typed;
  }
  if (typeof leaf.raw === 'boolean') {
    return `${leaf.path}=${leaf.raw ? 'true' : 'false'}`;
  }
  // 字符串一律只写类型，避免自由文本（姓名/地址/原始报文）泄漏。
  return typed;
}

export interface StatusSchemaLogInput {
  vin: string;
  status: unknown;
}

/** 状态字段目录：默认只写 `path=type`，仅白名单能力观测路径写值；整行再过 redactor。 */
export function statusSchemaLogLine(
  redactor: DiagnosticRedactor,
  input: StatusSchemaLogInput,
): string {
  const leaves = collectStatusLeaves(input.status);
  const rendered = leaves.map(renderStatusLeaf);
  const tail = rendered.length ? ` ${rendered.join(' ')}` : '';
  const line = `statusschema vin=${redactor.hash(input.vin)} fields=${leaves.length} ::${tail}`;
  return redactor.text(line);
}

export interface RemoteCapabilitiesLogInput {
  vin: string;
  result: 'ok' | 'error';
  keys?: string[];
  code?: number;
  /** 解析失败时的响应字段形状（只键名+类型/长度，绝不含值；仅 error 行使用）。 */
  shape?: string;
}

const CAPABILITY_KEY_PATTERN = /^[A-Z0-9_]+$/;

/** 官方远程能力键：只保留 `[A-Z0-9_]+` 键名，排序去重后逗号分隔。 */
export function remoteCapabilitiesLogLine(
  redactor: DiagnosticRedactor,
  input: RemoteCapabilitiesLogInput,
): string {
  if (input.result === 'error') {
    const shape = typeof input.shape === 'string' && input.shape ? ` shape=${input.shape}` : '';
    return redactor.text(
      `remotecap vin=${redactor.hash(input.vin)} result=error code=${formatOptionalNumber(input.code)}${shape}`,
    );
  }
  const kept = Array.from(
    new Set(
      (input.keys ?? []).filter(
        (key): key is string => typeof key === 'string' && CAPABILITY_KEY_PATTERN.test(key),
      ),
    ),
  ).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const line = `remotecap vin=${redactor.hash(input.vin)} result=ok count=${kept.length} keys=${kept.join(',') || '-'}`;
  return redactor.text(line);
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