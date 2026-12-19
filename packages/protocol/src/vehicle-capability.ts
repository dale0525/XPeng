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

export function capabilityOf(typeCode: string): BleCapability | undefined {
  return BLE_CAPABILITIES[normalizeCode(typeCode)];
}

/** UX 验收接缝用的 5 态车型代号（顺序即 UI 演示顺序）。 */
export const DEBUG_TYPE_CODES = ['DF', 'DG', 'FA', 'FE', 'DB'] as const;
