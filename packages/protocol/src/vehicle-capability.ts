/**
 * 车型蓝牙数字钥匙能力表（唯一真源 · 零依赖可被 Node 单测直接 import）。
 *
 * 取值来源：官方随包能力表
 * `work/apk/full_extract/assets/vehicle/config/<typeCode>VehicleAbilityConfig.json`
 * （APK 解包产物，未入库）。本期只对 6 款「二代蓝牙数字钥匙」车型（DF/DG/EF/EA/FA/HA）
 * 收录完整字段并逐字段比对官方 JSON；其余车型不收录完整字段，仅凭官方表里的
 * `bleKeyVersion` 与 `LEGACY_HARDWARE_CODES`（bleKeyVersion = 0 的老硬件方案）做分类，
 * 由 `bleTier` / `unsupportedReason` 统一裁决，供多个并发席共用。
 *
 * 设计约束：纯数据 + 纯函数，不读存储、不引 React/RN。`bleTier` 的「是否支持」只源自
 * `BLE_CAPABILITIES`（在册即支持）与 `LEGACY_HARDWARE_CODES`（老硬件判据），不在别处
 * 散写 `=== 'DF'` 之类的判断，避免多点各写一份而漂移。
 */

export interface BleCapability {
  typeCode: string; // 'DF'
  name: string; // 'P5'
  carTypeCode: string; // 'D55'
  bleKeyVersion: 0 | 1 | 2 | 3;
  isSupportBleKey: boolean;
  isSupportCarControl: boolean;
  isSupportBleFindCar: boolean; // 表里没有该字段的车用 false
  isSupportMqttTrunk: boolean; // 同上
  isSupportPollingV1: boolean;
  isSupportPollingV2: boolean;
  isSupportPollingV3: boolean;
  bleMtu: number; // 无值用 0
}

/** 6 款二期二代车型的完整能力；只有这 6 个键。 */
export const BLE_CAPABILITIES: Readonly<Record<string, BleCapability>> = {
  DF: {
    typeCode: 'DF',
    name: 'P5',
    carTypeCode: 'D55',
    bleKeyVersion: 2,
    isSupportBleKey: true,
    isSupportCarControl: true,
    isSupportBleFindCar: false,
    isSupportMqttTrunk: false,
    isSupportPollingV1: true,
    isSupportPollingV2: false,
    isSupportPollingV3: false,
    bleMtu: 160,
  },
  DG: {
    typeCode: 'DG',
    name: 'G3i',
    carTypeCode: 'D22',
    bleKeyVersion: 2,
    isSupportBleKey: true,
    isSupportCarControl: true,
    isSupportBleFindCar: false,
    isSupportMqttTrunk: true,
    isSupportPollingV1: true,
    isSupportPollingV2: false,
    isSupportPollingV3: false,
    bleMtu: 160,
  },
  EF: {
    typeCode: 'EF',
    name: 'P7i',
    carTypeCode: 'E28A',
    bleKeyVersion: 2,
    isSupportBleKey: true,
    isSupportCarControl: true,
    isSupportBleFindCar: true,
    isSupportMqttTrunk: true,
    isSupportPollingV1: false,
    isSupportPollingV2: true,
    isSupportPollingV3: false,
    bleMtu: 160,
  },
  EA: {
    typeCode: 'EA',
    name: 'G9',
    carTypeCode: 'E38',
    bleKeyVersion: 2,
    isSupportBleKey: true,
    isSupportCarControl: true,
    isSupportBleFindCar: true,
    isSupportMqttTrunk: true,
    isSupportPollingV1: false,
    isSupportPollingV2: true,
    isSupportPollingV3: false,
    bleMtu: 160,
  },
  FA: {
    typeCode: 'FA',
    name: 'G6',
    carTypeCode: 'F30',
    bleKeyVersion: 2,
    isSupportBleKey: true,
    isSupportCarControl: true,
    isSupportBleFindCar: true,
    isSupportMqttTrunk: true,
    isSupportPollingV1: false,
    isSupportPollingV2: true,
    isSupportPollingV3: false,
    bleMtu: 160,
  },
  HA: {
    typeCode: 'HA',
    name: '老款 X9',
    carTypeCode: 'H93',
    bleKeyVersion: 2,
    isSupportBleKey: true,
    isSupportCarControl: true,
    isSupportBleFindCar: true,
    isSupportMqttTrunk: true,
    isSupportPollingV1: false,
    isSupportPollingV2: true,
    isSupportPollingV3: false,
    bleMtu: 160,
  },
};

/** 官方能力表里 bleKeyVersion = 0 的车型（老 G3 DB/DC/DE、老款 M03 DM）：硬件/配件方案不支持。 */
export const LEGACY_HARDWARE_CODES: readonly string[] = ['DB', 'DC', 'DE', 'DM'];

/**
 * 官方随包能力表在册的全部车型代号（含不在本期 6 款之内的三代与老款）。
 * 仅用于区分「是已知但不支持的另一代车型」（other-generation）与「表外未收录」（unlisted），
 * 不参与 `bleTier` 的支持判定。
 */
const KNOWN_TYPE_CODES: ReadonlySet<string> = new Set([
  'DB', 'DC', 'DE', 'DF', 'DG', 'DM', 'DP', 'DJ', 'DS',
  'EA', 'ED', 'EE', 'EF', 'EH',
  'FA', 'FC', 'FE', 'FF', 'FH', 'FJ', 'FK',
  'GA', 'GB',
  'HA', 'HE', 'HR',
]);

export interface BleKeyConfig {
  bleKeyVersion: 0 | 1 | 2 | 3;
  bleMtu: number;
  isSupportBleKey: boolean;
  isSupportBleFindCar: boolean;
  isSupportMqttTrunk: boolean;
}

/**
 * 官方 25 款随包车型能力配置转录（只读配置，非门禁；门禁仍走 `bleTier` / `bleV2Supported`）。
 *
 * 数据来源：`work/apk/full_extract/assets/vehicle/config/*VehicleAbilityConfig.json`（未入库），
 * 完整 25 项见 Spec 附录 A。`DJ`（L05）在 `KNOWN_TYPE_CODES` 但无官方配置文件 → 不入表。
 */
export const BLE_KEY_CONFIGS: Readonly<Record<string, BleKeyConfig>> = {
  DB: { bleKeyVersion: 0, bleMtu: -1, isSupportBleKey: false, isSupportBleFindCar: false, isSupportMqttTrunk: false },
  DC: { bleKeyVersion: 0, bleMtu: -1, isSupportBleKey: false, isSupportBleFindCar: false, isSupportMqttTrunk: false },
  DE: { bleKeyVersion: 0, bleMtu: -1, isSupportBleKey: false, isSupportBleFindCar: false, isSupportMqttTrunk: false },
  DF: { bleKeyVersion: 2, bleMtu: 160, isSupportBleKey: true, isSupportBleFindCar: false, isSupportMqttTrunk: false },
  DG: { bleKeyVersion: 2, bleMtu: 160, isSupportBleKey: true, isSupportBleFindCar: false, isSupportMqttTrunk: true },
  DM: { bleKeyVersion: 0, bleMtu: -1, isSupportBleKey: true, isSupportBleFindCar: false, isSupportMqttTrunk: true },
  DP: { bleKeyVersion: 3, bleMtu: 200, isSupportBleKey: true, isSupportBleFindCar: true, isSupportMqttTrunk: true },
  DS: { bleKeyVersion: 3, bleMtu: 200, isSupportBleKey: true, isSupportBleFindCar: true, isSupportMqttTrunk: true },
  EA: { bleKeyVersion: 2, bleMtu: 160, isSupportBleKey: true, isSupportBleFindCar: true, isSupportMqttTrunk: true },
  ED: { bleKeyVersion: 1, bleMtu: 160, isSupportBleKey: true, isSupportBleFindCar: false, isSupportMqttTrunk: false },
  EE: { bleKeyVersion: 3, bleMtu: 200, isSupportBleKey: true, isSupportBleFindCar: true, isSupportMqttTrunk: true },
  EF: { bleKeyVersion: 2, bleMtu: 160, isSupportBleKey: true, isSupportBleFindCar: true, isSupportMqttTrunk: true },
  EH: { bleKeyVersion: 3, bleMtu: 200, isSupportBleKey: true, isSupportBleFindCar: true, isSupportMqttTrunk: true },
  FA: { bleKeyVersion: 2, bleMtu: 160, isSupportBleKey: true, isSupportBleFindCar: true, isSupportMqttTrunk: true },
  FC: { bleKeyVersion: 3, bleMtu: 200, isSupportBleKey: true, isSupportBleFindCar: true, isSupportMqttTrunk: true },
  FE: { bleKeyVersion: 3, bleMtu: 200, isSupportBleKey: true, isSupportBleFindCar: true, isSupportMqttTrunk: true },
  FF: { bleKeyVersion: 3, bleMtu: 200, isSupportBleKey: true, isSupportBleFindCar: true, isSupportMqttTrunk: true },
  FH: { bleKeyVersion: 3, bleMtu: 200, isSupportBleKey: true, isSupportBleFindCar: true, isSupportMqttTrunk: true },
  FJ: { bleKeyVersion: 3, bleMtu: 200, isSupportBleKey: true, isSupportBleFindCar: true, isSupportMqttTrunk: true },
  FK: { bleKeyVersion: 3, bleMtu: 200, isSupportBleKey: true, isSupportBleFindCar: true, isSupportMqttTrunk: true },
  GA: { bleKeyVersion: 3, bleMtu: 200, isSupportBleKey: true, isSupportBleFindCar: true, isSupportMqttTrunk: true },
  GB: { bleKeyVersion: 3, bleMtu: 200, isSupportBleKey: true, isSupportBleFindCar: true, isSupportMqttTrunk: true },
  HA: { bleKeyVersion: 2, bleMtu: 160, isSupportBleKey: true, isSupportBleFindCar: true, isSupportMqttTrunk: true },
  HE: { bleKeyVersion: 3, bleMtu: 200, isSupportBleKey: true, isSupportBleFindCar: true, isSupportMqttTrunk: true },
  HR: { bleKeyVersion: 3, bleMtu: 200, isSupportBleKey: true, isSupportBleFindCar: true, isSupportMqttTrunk: true },
};

/** 查官方随包蓝牙配置；未收录（含 DJ / 表外 / 空串）返回 `undefined`（先 trim，大小写敏感）。 */
export function bleKeyConfigOf(typeCode: string): BleKeyConfig | undefined {
  const code = normalizeCode(typeCode);
  if (!Object.prototype.hasOwnProperty.call(BLE_KEY_CONFIGS, code)) return undefined;
  return BLE_KEY_CONFIGS[code];
}

/** 已真机验证的车型（当前只有 P5/DF）；其余在册车为理论支持。 */
const VERIFIED_TYPE_CODE = 'DF';

export type BleTier = 'verified' | 'theoretical' | 'unsupported';

/** 入参一律先 trim() 再比较；空串/null/undefined 按 '' 处理，绝不抛异常。 */
function normalizeCode(typeCode: string | null | undefined): string {
  return typeof typeCode === 'string' ? typeCode.trim() : '';
}

/** DF→verified；DG/EF/EA/FA/HA→theoretical；其余（含未收录/空串）→unsupported。 */
export function bleTier(typeCode: string): BleTier {
  const code = normalizeCode(typeCode);
  if (!Object.prototype.hasOwnProperty.call(BLE_CAPABILITIES, code)) return 'unsupported';
  return code === VERIFIED_TYPE_CODE ? 'verified' : 'theoretical';
}

export type UnsupportedReason = 'legacy-hardware' | 'other-generation' | 'unlisted' | null;

/**
 * tier!=='unsupported' 时返回 null；LEGACY_HARDWARE_CODES→'legacy-hardware'；
 * 官方表在册但非本期 6 款→'other-generation'；表外未收录→'unlisted'。
 */
export function unsupportedReason(typeCode: string): UnsupportedReason {
  const code = normalizeCode(typeCode);
  if (bleTier(code) !== 'unsupported') return null;
  if (LEGACY_HARDWARE_CODES.includes(code)) return 'legacy-hardware';
  if (KNOWN_TYPE_CODES.has(code)) return 'other-generation';
  return 'unlisted';
}

/** tier !== 'unsupported'（即在册 6 款二代车型）。 */
export function bleV2Supported(typeCode: string): boolean {
  return bleTier(typeCode) !== 'unsupported';
}

/**
 * 2024 款老款 MONA M03（配置键 `DM`）是否「暂不支持云端状态与车控」的展示层判据。
 *
 * 仅当 `typeCode === 'DM'`（trim 后）返回 true；`DP`（新款 M03 / carTypeCode `D01A`）、
 * 主线车型、`undefined`/`''`/`null` 一律 false。真实能力裁决仍由 `bleTier`/`unsupportedReason`
 * 统一给出（DM → `unsupported` / `legacy-hardware`），本函数只作为纯前端止损提示的接缝，
 * 不改动任何协议/能力判定。
 *
 * 注意：真实 `vehicle.vehicleTypeCode` 可能是车端 `carTypeCode`（老款 M03 为 `D01`），
 * 调用方应先经 `toKeyTypeCode` 归一后再传入（`D01 → DM`、`D01A → DP`）。
 */
export function isLegacyMonaUnsupported(typeCode: string | undefined | null): boolean {
  return normalizeCode(typeCode) === 'DM';
}

/** 近场自动解闭锁开放车型（DF/DG）：与 isSupportPollingV1 同族群。安全门禁，白名单明文列出。 */
export const PROXIMITY_TYPE_CODES: readonly string[] = ['DF', 'DG'];

/** 直线召唤开放车型（仅 DF）：唯一会引发车辆位移的指令，白名单只此一款。 */
export const SUMMON_TYPE_CODES: readonly string[] = ['DF'];

/** 是否支持通过蓝牙寻车（DF/DG=false；读 isSupportBleFindCar，这是它的本义）。 */
export function bleFindCarViaBle(typeCode: string): boolean {
  return capabilityOf(typeCode)?.isSupportBleFindCar ?? false;
}

/**
 * 靠近自动解闭锁是否支持：精确集合比较，只读 `PROXIMITY_TYPE_CODES`。
 *
 * 这是安全门禁（会真的解/闭锁），必须与任何 BLE 能力位解耦：不得用
 * `isSupportBleFindCar` 等语义无关的位去巧合推导，否则改能力位会静默放开/关闭锁车。
 */
export function proximityAutoUnlockSupported(typeCode: string): boolean {
  return PROXIMITY_TYPE_CODES.includes(normalizeCode(typeCode));
}

/**
 * 直线召唤是否支持：精确集合比较，只读 `SUMMON_TYPE_CODES`。
 *
 * 这是会引发车辆位移的指令，同样必须与能力位解耦，白名单只列真正开放的车型。
 */
export function straightSummonSupported(typeCode: string): boolean {
  return SUMMON_TYPE_CODES.includes(normalizeCode(typeCode));
}

/** 蓝牙开启尾门：在册 6 款二代车型全员支持（=bleV2Supported，与 mqttTrunk 无关）。 */
export function bleTrunkSupported(typeCode: string): boolean {
  return bleV2Supported(typeCode);
}

/**
 * `carTypeCode → 配置键` 全量反向归一表（R6）。
 *
 * 转录自官方随包 25 份能力表 `work/apk/full_extract/assets/vehicle/config/<配置键>VehicleAbilityConfig.json`
 * （未入库，文件名即配置键，内含 `carTypeCode`）。25 份共 23 个不同 `carTypeCode`：
 * `DB/DC/DE` 三份老 G3 配置共用 `D21`（均为 bleKeyVersion 0、legacy-hardware，能力判定等价），
 * 表内归一为 `DB`，其余 22 个 `carTypeCode` 一一对应配置键。
 *
 * `BLE_KEY_CONFIGS` 只转录了 bleKeyVersion/bleMtu 等字段，不含 `carTypeCode`，故本表单独承载。
 */
export const CAR_TYPE_TO_KEY: Readonly<Record<string, string>> = {
  D01: 'DM',
  D01A: 'DP',
  D03: 'DS',
  D21: 'DB', // DB/DC/DE（老 G3，bleKeyVersion 0）共用
  D22: 'DG',
  D55: 'DF',
  E28: 'ED',
  E28A: 'EF',
  E29: 'EH',
  E38: 'EA',
  E38B: 'EE',
  F01: 'FE',
  F01S: 'FH',
  F30: 'FA',
  F30B: 'FF',
  F30BS: 'FK',
  F57: 'FC',
  F57A: 'FJ',
  G01ES: 'GA',
  G02: 'GB',
  H93: 'HA',
  H93AE: 'HE',
  H93AS: 'HR',
};

/**
 * 把车型代号归一成 `BLE_KEY_CONFIGS` 的配置键（R6）。
 *
 * - 命中配置键（如 `DF`/`EF`/`FC`）→ 原样返回（trim 后）；
 * - 命中车端 `carTypeCode`（如 `D55`/`E28A`/`F57`）→ 返回对应配置键（`DF`/`EF`/`FC`）；
 * - 都未命中 → 返回 trim 后的原值（不抛异常；空串/非字符串 → `''`）。
 *
 * 目的：`capabilityVehicle.vehicleTypeCode` 进入能力判定前统一归一一次，
 * 让设置页三态与实验门禁同源。
 */
export function toKeyTypeCode(code: string): string {
  const raw = normalizeCode(code);
  if (!raw) return '';
  if (Object.prototype.hasOwnProperty.call(BLE_KEY_CONFIGS, raw)) return raw;
  return Object.prototype.hasOwnProperty.call(CAR_TYPE_TO_KEY, raw) ? CAR_TYPE_TO_KEY[raw] : raw;
}

/**
 * 二代「参与靠近解闭锁测距采集（只测距、不动车）」实验开关可见性（R1）。
 *
 * 精确命中 `{EF, EA, FA, HA}`（P7i/G9/G6/老款 X9）：`bleKeyVersion===2` 且不在
 * 自动解闭锁白名单（DF/DG 排除）。与 `proximityAutoUnlockSupported` 解耦，
 * 先经 `toKeyTypeCode` 归一，carTypeCode 输入同样命中。
 */
export function experimentalRangingVisible(typeCode: string): boolean {
  const key = toKeyTypeCode(typeCode);
  const cfg = bleKeyConfigOf(key);
  return cfg?.bleKeyVersion === 2 && !proximityAutoUnlockSupported(key);
}

/**
 * 三代「开启三代蓝牙实验模式」实验开关可见性。
 *
 * `bleKeyVersion===3` 的全部 14 款（含 DS/GB——它们仍显示开关，只是仅做只读凭证与
 * 蓝牙拓扑取证、不发车控指令，见 `v3ControlSupported`）。先经 `toKeyTypeCode` 归一。
 */
export function experimentalV3Visible(typeCode: string): boolean {
  return bleKeyConfigOf(toKeyTypeCode(typeCode))?.bleKeyVersion === 3;
}

/**
 * 三代（`bleKeyVersion===3`）里官方能力表标注 `isSupportCarControl:false` 的代号（R2）。
 *
 * 仅做只读凭证/蓝牙拓扑取证，绝不发 RKE 车控指令（UI 文案据此注明）。
 * 依据：官方随包 25 份 `VehicleAbilityConfig.json`（未入库）逐款核对 14 个三代代号，
 * 仅 `DS`（L03 / D03）与 `GB`（G9L / G02）为 `isSupportCarControl:false`，其余 12 款为 true。
 * `BLE_KEY_CONFIGS` 只转录了 bleKeyVersion/bleMtu/…，未收录 `isSupportCarControl` 字段，
 * 故以最小显式集合承载这一门禁。
 */
export const NO_V3_CONTROL_CODES: readonly string[] = ['DS', 'GB'];

/**
 * 三代 V3 车控（RKE）是否支持：非三代恒 false；三代里排除 `NO_V3_CONTROL_CODES`。
 * 供 UI 文案与 RKE 门禁复用（先经 `toKeyTypeCode` 归一）。
 */
export function v3ControlSupported(typeCode: string): boolean {
  const key = toKeyTypeCode(typeCode);
  if (bleKeyConfigOf(key)?.bleKeyVersion !== 3) return false;
  return !NO_V3_CONTROL_CODES.includes(key);
}

export function capabilityOf(typeCode: string): BleCapability | undefined {
  return BLE_CAPABILITIES[normalizeCode(typeCode)];
}

/** UX 验收接缝用的 5 态车型代号（顺序即 UI 演示顺序）。 */
export const DEBUG_TYPE_CODES = ['DF', 'DG', 'FA', 'FE', 'DB'] as const;
