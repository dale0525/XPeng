/**
 * 云端专属车控能力表与统一解析器（唯一消费入口 · 纯数据/纯函数，零 RN/存储依赖）。
 *
 * 数据来源：官方随包 `work/apk/full_extract/assets/vehicle/config/<typeCode>VehicleAbilityConfig.json`
 * （APK 解包产物，未入库），收录 25 款车型的本期字段；缺失车型/字段一律按 false 保守隐藏。
 * 本表与 `vehicle-capability.ts` 的 6 款蓝牙能力表互不替代：前者管云端专属车控，后者管
 * 蓝牙数字钥匙与安全门禁。
 *
 * 裁决优先级：`CLOUD_CAPABILITY_OVERRIDES`（外部核对后的纠偏）> 单车 `vehicle.function` > 随包表。
 * 座椅前排按 2A 规则按主/副驾分别判定；后排只认随包表，function 位不能打开后排。
 */

export interface CloudCapability {
  frontSeatHeat: boolean;
  frontSeatWind: boolean;
  backSeatHeat: boolean;
  backSeatWind: boolean;
  frontDeforest: boolean;
  rearDeforest: boolean;
  mqttTrunk: boolean;
  quickCool: boolean;
  quickWarm: boolean;
  highTemp: boolean;
}

export type CloudCapabilityKey = keyof CloudCapability;

/** 逐车型转录自官方 25 款 `*VehicleAbilityConfig.json`；缺失字段按 false。 */
export const CLOUD_CAPABILITIES: Readonly<Record<string, CloudCapability>> = {
  DB: { frontSeatHeat: false, frontSeatWind: false, backSeatHeat: false, backSeatWind: false, frontDeforest: false, rearDeforest: false, mqttTrunk: false, quickCool: true, quickWarm: true, highTemp: true },
  DC: { frontSeatHeat: false, frontSeatWind: false, backSeatHeat: false, backSeatWind: false, frontDeforest: false, rearDeforest: false, mqttTrunk: false, quickCool: true, quickWarm: true, highTemp: true },
  DE: { frontSeatHeat: false, frontSeatWind: false, backSeatHeat: false, backSeatWind: false, frontDeforest: false, rearDeforest: false, mqttTrunk: false, quickCool: true, quickWarm: true, highTemp: true },
  DF: { frontSeatHeat: false, frontSeatWind: false, backSeatHeat: false, backSeatWind: false, frontDeforest: false, rearDeforest: false, mqttTrunk: false, quickCool: true, quickWarm: true, highTemp: true },
  DG: { frontSeatHeat: false, frontSeatWind: false, backSeatHeat: false, backSeatWind: false, frontDeforest: false, rearDeforest: false, mqttTrunk: true, quickCool: true, quickWarm: true, highTemp: true },
  DM: { frontSeatHeat: false, frontSeatWind: false, backSeatHeat: false, backSeatWind: false, frontDeforest: true, rearDeforest: false, mqttTrunk: true, quickCool: false, quickWarm: false, highTemp: false },
  DP: { frontSeatHeat: false, frontSeatWind: false, backSeatHeat: false, backSeatWind: false, frontDeforest: true, rearDeforest: true, mqttTrunk: true, quickCool: true, quickWarm: true, highTemp: true },
  DS: { frontSeatHeat: false, frontSeatWind: false, backSeatHeat: false, backSeatWind: false, frontDeforest: true, rearDeforest: true, mqttTrunk: true, quickCool: true, quickWarm: true, highTemp: true },
  EA: { frontSeatHeat: true, frontSeatWind: true, backSeatHeat: false, backSeatWind: false, frontDeforest: true, rearDeforest: true, mqttTrunk: true, quickCool: true, quickWarm: true, highTemp: true },
  ED: { frontSeatHeat: false, frontSeatWind: false, backSeatHeat: false, backSeatWind: false, frontDeforest: false, rearDeforest: false, mqttTrunk: false, quickCool: true, quickWarm: true, highTemp: true },
  EE: { frontSeatHeat: true, frontSeatWind: true, backSeatHeat: false, backSeatWind: false, frontDeforest: true, rearDeforest: true, mqttTrunk: true, quickCool: true, quickWarm: true, highTemp: true },
  EF: { frontSeatHeat: false, frontSeatWind: false, backSeatHeat: false, backSeatWind: false, frontDeforest: true, rearDeforest: true, mqttTrunk: true, quickCool: true, quickWarm: true, highTemp: true },
  EH: { frontSeatHeat: true, frontSeatWind: true, backSeatHeat: false, backSeatWind: false, frontDeforest: true, rearDeforest: true, mqttTrunk: true, quickCool: true, quickWarm: true, highTemp: true },
  FA: { frontSeatHeat: true, frontSeatWind: false, backSeatHeat: false, backSeatWind: false, frontDeforest: true, rearDeforest: true, mqttTrunk: true, quickCool: true, quickWarm: true, highTemp: true },
  FC: { frontSeatHeat: true, frontSeatWind: true, backSeatHeat: true, backSeatWind: true, frontDeforest: true, rearDeforest: true, mqttTrunk: true, quickCool: true, quickWarm: true, highTemp: true },
  FE: { frontSeatHeat: false, frontSeatWind: false, backSeatHeat: false, backSeatWind: false, frontDeforest: true, rearDeforest: true, mqttTrunk: true, quickCool: true, quickWarm: true, highTemp: true },
  FF: { frontSeatHeat: true, frontSeatWind: true, backSeatHeat: false, backSeatWind: false, frontDeforest: true, rearDeforest: true, mqttTrunk: true, quickCool: true, quickWarm: true, highTemp: true },
  FH: { frontSeatHeat: false, frontSeatWind: false, backSeatHeat: false, backSeatWind: false, frontDeforest: true, rearDeforest: true, mqttTrunk: true, quickCool: true, quickWarm: true, highTemp: true },
  FJ: { frontSeatHeat: false, frontSeatWind: false, backSeatHeat: false, backSeatWind: false, frontDeforest: true, rearDeforest: true, mqttTrunk: true, quickCool: true, quickWarm: true, highTemp: true },
  FK: { frontSeatHeat: true, frontSeatWind: true, backSeatHeat: false, backSeatWind: false, frontDeforest: true, rearDeforest: true, mqttTrunk: true, quickCool: true, quickWarm: true, highTemp: true },
  GA: { frontSeatHeat: false, frontSeatWind: false, backSeatHeat: false, backSeatWind: false, frontDeforest: true, rearDeforest: true, mqttTrunk: true, quickCool: true, quickWarm: true, highTemp: true },
  GB: { frontSeatHeat: false, frontSeatWind: false, backSeatHeat: false, backSeatWind: false, frontDeforest: true, rearDeforest: true, mqttTrunk: true, quickCool: true, quickWarm: true, highTemp: true },
  HA: { frontSeatHeat: true, frontSeatWind: true, backSeatHeat: true, backSeatWind: true, frontDeforest: true, rearDeforest: true, mqttTrunk: true, quickCool: true, quickWarm: true, highTemp: true },
  HE: { frontSeatHeat: true, frontSeatWind: true, backSeatHeat: true, backSeatWind: true, frontDeforest: true, rearDeforest: true, mqttTrunk: true, quickCool: true, quickWarm: true, highTemp: true },
  HR: { frontSeatHeat: true, frontSeatWind: true, backSeatHeat: true, backSeatWind: true, frontDeforest: true, rearDeforest: true, mqttTrunk: true, quickCool: true, quickWarm: true, highTemp: true },
};

/** 可被 override 纠偏的能力键：随包表字段 + 仅由 function 派生的方向盘/后视镜加热。 */
export type CloudCapabilityOverride = Partial<CloudCapability> & {
  steeringHeat?: boolean;
  mirrorHeat?: boolean;
};

/**
 * 外部核对（用户实车 + 官方 App 对照）后的能力纠偏表（按 typeCode 秒级开关）；
 * 优先级最高（DF 的 mqttTrunk 除外）。
 */
export const CLOUD_CAPABILITY_OVERRIDES: Readonly<Record<string, CloudCapabilityOverride>> = {
  // M03 老款（D01）：外部用户实车核对 + 官方 App 对照确认 24 款 620 MONA M03 具备极速
  // 升温/降温，而随包 `DM` 表与其余 24 款不一致（见 Issue #18），故用 override 覆盖这两项；
  // `highTemp` 仍按随包表保持 false。车端是否接受这两条下发待实车回执确认。
  DM: { quickCool: true, quickWarm: true },
};

export type CloudCapabilitySource = 'override' | 'function' | 'table' | 'default';

export type CloudCapabilitySourceKey = CloudCapabilityKey | 'steeringHeat' | 'mirrorHeat';

export interface SeatZoneCmdType {
  driver: number;
  passenger: number;
  leftRear: number;
  rightRear: number;
}

/**
 * 座椅座区 `cmd_type` 映射。`default` 不是车型，仅作缺省模板；
 * FC/FJ（P7+ F57/F57A）副驾座区编号覆盖为 2。
 */
export const SEAT_ZONE_CMD_TYPE: Readonly<Record<string, SeatZoneCmdType>> = {
  default: { driver: 1, passenger: 0, leftRear: 3, rightRear: 4 },
  FC: { driver: 1, passenger: 2, leftRear: 3, rightRear: 4 },
  FJ: { driver: 1, passenger: 2, leftRear: 3, rightRear: 4 },
};

function normalizeCode(typeCode: string | null | undefined): string {
  return typeof typeCode === 'string' ? typeCode.trim() : '';
}

/** 解析车型的座区 `cmd_type` 映射；未知车型回落 default。 */
export function seatZoneCmdType(typeCode: string): SeatZoneCmdType {
  const code = normalizeCode(typeCode);
  const mapped = SEAT_ZONE_CMD_TYPE[code] ?? SEAT_ZONE_CMD_TYPE.default;
  return { ...mapped };
}

export interface CloudCapabilities {
  /** 前排整体是否开放（= 主驾或副驾任一）。 */
  frontSeatHeat: boolean;
  frontSeatWind: boolean;
  /** 后排左右只由随包表决定（FC/HA/HE/HR）。 */
  backSeatHeat: boolean;
  backSeatWind: boolean;
  frontDeforest: boolean;
  rearDeforest: boolean;
  mqttTrunk: boolean;
  quickCool: boolean;
  quickWarm: boolean;
  highTemp: boolean;
  steeringHeat: boolean;
  mirrorHeat: boolean;
  /** 前排分座区布尔，供 UI 按主/副驾分别渲染。 */
  driverSeatHeat: boolean;
  passengerSeatHeat: boolean;
  driverSeatWind: boolean;
  passengerSeatWind: boolean;
  seatZoneCmdType: SeatZoneCmdType;
  source: Record<CloudCapabilitySourceKey, CloudCapabilitySource>;
}

function hasOwn(obj: object, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(obj, key);
}

const SOURCE_RANK: Record<CloudCapabilitySource, number> = {
  override: 4,
  function: 3,
  table: 2,
  default: 1,
};

function strongestSource(a: CloudCapabilitySource, b: CloudCapabilitySource): CloudCapabilitySource {
  return SOURCE_RANK[a] >= SOURCE_RANK[b] ? a : b;
}

/**
 * 统一能力解析：Override > 单车 function > 随包表；缺失车型/字段按 false。
 * 座椅前排按 2A 规则（功能位/硬件位/随包表任一为 true），后排只认随包表。
 */
export function resolveCloudCapabilities(vehicle: {
  vehicleTypeCode: string;
  function?: Record<string, boolean>;
}): CloudCapabilities {
  const code = normalizeCode(vehicle.vehicleTypeCode);
  const fn = vehicle.function ?? {};
  const hasTable = hasOwn(CLOUD_CAPABILITIES, code);
  const table = hasTable ? CLOUD_CAPABILITIES[code] : undefined;
  const ov: CloudCapabilityOverride = CLOUD_CAPABILITY_OVERRIDES[code] ?? {};
  const tableSource: CloudCapabilitySource = hasTable ? 'table' : 'default';

  const tableValue = (key: CloudCapabilityKey): boolean => (table ? table[key] : false);

  // ── 前排座椅（2A）──
  const seatZone = (
    functionKeys: readonly string[],
    tableKey: 'frontSeatHeat' | 'frontSeatWind',
  ): { open: boolean; source: CloudCapabilitySource } => {
    const override = ov[tableKey];
    if (override !== undefined) return { open: override, source: 'override' };
    if (functionKeys.some((key) => fn[key] === true)) return { open: true, source: 'function' };
    if (tableValue(tableKey)) return { open: true, source: 'table' };
    if (functionKeys.some((key) => hasOwn(fn, key))) return { open: false, source: 'function' };
    return { open: false, source: tableSource };
  };

  const driverHeat = seatZone(['DRIVER_SEAT_HEAT', 'DRIVER_SEAT_HEAT_HARDWARE'], 'frontSeatHeat');
  const passengerHeat = seatZone(['PASSENGER_SEAT_HEAT', 'PASSENGER_SEAT_HEAT_HARDWARE'], 'frontSeatHeat');
  const driverWind = seatZone(['DRIVER_SEAT_WIND', 'DRIVER_SEAT_WIND_HARDWARE'], 'frontSeatWind');
  const passengerWind = seatZone(['PASSENGER_SEAT_WIND', 'PASSENGER_SEAT_WIND_HARDWARE'], 'frontSeatWind');

  // ── 后排座椅：只认随包表（Override 仍可纠偏），function 位不能打开后排 ──
  const backSeatHeat = ov.backSeatHeat !== undefined ? ov.backSeatHeat : tableValue('backSeatHeat');
  const backSeatHeatSource: CloudCapabilitySource =
    ov.backSeatHeat !== undefined ? 'override' : tableSource;
  const backSeatWind = ov.backSeatWind !== undefined ? ov.backSeatWind : tableValue('backSeatWind');
  const backSeatWindSource: CloudCapabilitySource =
    ov.backSeatWind !== undefined ? 'override' : tableSource;

  // ── 除霜 / 极速三模式：Override > 随包表，不看 function ──
  const tableOnly = (
    key: 'frontDeforest' | 'rearDeforest' | 'quickCool' | 'quickWarm' | 'highTemp',
  ): { value: boolean; source: CloudCapabilitySource } => {
    const override = ov[key];
    if (override !== undefined) return { value: override, source: 'override' };
    return { value: tableValue(key), source: tableSource };
  };
  const frontDeforest = tableOnly('frontDeforest');
  const rearDeforest = tableOnly('rearDeforest');
  const quickCool = tableOnly('quickCool');
  const quickWarm = tableOnly('quickWarm');
  const highTemp = tableOnly('highTemp');

  // ── 云端尾门：Override > 随包表，P5(DF) 恒 false ──
  let mqttTrunk: boolean;
  let mqttTrunkSource: CloudCapabilitySource;
  if (code === 'DF') {
    mqttTrunk = false;
    mqttTrunkSource = ov.mqttTrunk === false ? 'override' : 'table';
  } else if (ov.mqttTrunk !== undefined) {
    mqttTrunk = ov.mqttTrunk;
    mqttTrunkSource = 'override';
  } else {
    mqttTrunk = tableValue('mqttTrunk');
    mqttTrunkSource = tableSource;
  }

  // ── 方向盘加热：Override > function.WHEEL_HEAT || WHEEL_HEAT_DM ──
  const steeringKeys = ['WHEEL_HEAT', 'WHEEL_HEAT_DM'] as const;
  let steeringHeat: boolean;
  let steeringHeatSource: CloudCapabilitySource;
  if (ov.steeringHeat !== undefined) {
    steeringHeat = ov.steeringHeat;
    steeringHeatSource = 'override';
  } else {
    steeringHeat = steeringKeys.some((key) => fn[key] === true);
    steeringHeatSource = steeringKeys.some((key) => hasOwn(fn, key)) ? 'function' : 'default';
  }

  // ── 后视镜加热：Override > function.REAR_MIRROR_HEAT（服务端真实键）|| FRONT_MIRROR_HEAT（向后兼容）──
  const mirrorKeys = ['REAR_MIRROR_HEAT', 'FRONT_MIRROR_HEAT'] as const;
  let mirrorHeat: boolean;
  let mirrorHeatSource: CloudCapabilitySource;
  if (ov.mirrorHeat !== undefined) {
    mirrorHeat = ov.mirrorHeat;
    mirrorHeatSource = 'override';
  } else {
    mirrorHeat = mirrorKeys.some((key) => fn[key] === true);
    mirrorHeatSource = mirrorKeys.some((key) => hasOwn(fn, key)) ? 'function' : 'default';
  }

  return {
    frontSeatHeat: driverHeat.open || passengerHeat.open,
    frontSeatWind: driverWind.open || passengerWind.open,
    backSeatHeat,
    backSeatWind,
    frontDeforest: frontDeforest.value,
    rearDeforest: rearDeforest.value,
    mqttTrunk,
    quickCool: quickCool.value,
    quickWarm: quickWarm.value,
    highTemp: highTemp.value,
    steeringHeat,
    mirrorHeat,
    driverSeatHeat: driverHeat.open,
    passengerSeatHeat: passengerHeat.open,
    driverSeatWind: driverWind.open,
    passengerSeatWind: passengerWind.open,
    seatZoneCmdType: seatZoneCmdType(code),
    source: {
      frontSeatHeat: strongestSource(driverHeat.source, passengerHeat.source),
      frontSeatWind: strongestSource(driverWind.source, passengerWind.source),
      backSeatHeat: backSeatHeatSource,
      backSeatWind: backSeatWindSource,
      frontDeforest: frontDeforest.source,
      rearDeforest: rearDeforest.source,
      mqttTrunk: mqttTrunkSource,
      quickCool: quickCool.source,
      quickWarm: quickWarm.source,
      highTemp: highTemp.source,
      steeringHeat: steeringHeatSource,
      mirrorHeat: mirrorHeatSource,
    },
  };
}

const bit = (value: boolean): string => (value ? '1' : '0');

/** 一行脱敏日志：只含车型码、来源与布尔/座区编号，不含 VIN/令牌等任何敏感值。 */
export function cloudCapabilityLogLine(typeCode: string, caps: CloudCapabilities): string {
  const code = normalizeCode(typeCode);
  const sourceKeys: CloudCapabilitySourceKey[] = [
    'frontSeatHeat',
    'frontSeatWind',
    'backSeatHeat',
    'backSeatWind',
    'frontDeforest',
    'rearDeforest',
    'mqttTrunk',
    'quickCool',
    'quickWarm',
    'highTemp',
    'steeringHeat',
    'mirrorHeat',
  ];
  const src = sourceKeys.map((key) => `${key}:${caps.source[key]}`).join(',');
  const zone = caps.seatZoneCmdType;
  return (
    `cloudcap type=${code} src=${src}` +
    ` seatHeat=${bit(caps.frontSeatHeat)}` +
    ` seatWind=${bit(caps.frontSeatWind)}` +
    ` backHeat=${bit(caps.backSeatHeat)}` +
    ` backWind=${bit(caps.backSeatWind)}` +
    ` defrostF=${bit(caps.frontDeforest)}` +
    ` defrostR=${bit(caps.rearDeforest)}` +
    ` trunk=${bit(caps.mqttTrunk)}` +
    ` quick=${bit(caps.quickCool)}/${bit(caps.quickWarm)}/${bit(caps.highTemp)}` +
    ` steer=${bit(caps.steeringHeat)}` +
    ` mirror=${bit(caps.mirrorHeat)}` +
    ` zone=${zone.driver}/${zone.passenger}/${zone.leftRear}/${zone.rightRear}`
  );
}
