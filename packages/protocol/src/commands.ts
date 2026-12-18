/**
 * Car commands. MQTT entries use documented `service_type` / `msg_content`
 * (docs/research/xpeng-app-teardown.md §5.6). P5 V2 evidenced BLE actions are
 * selected by id in ble-v2-routing.ts.
 *
 * 云端专属指令 id 规范（W4/W5/W6 共用，不得漂移）：
 * - 前/后除霜：`hvac.defrostFront.on|off`、`hvac.defrostRear.on|off`（生成器 `defrostCommand`）；
 * - 后视镜加热：`mirror.heatOn`、`mirror.heatOff`；
 * - 方向盘加热：`steering.heatOn`、`steering.heatOff`；
 * - 座椅：`seat.<driver|passenger|leftRear|rightRear>.<heat|vent>`（生成器 `seatCommand`，档位动态）。
 */

import { buildRemoteStartContent } from './remote-start.ts';

export interface CommandDef {
  /** 稳定 id，同时是持久化与日志里的键。 */
  id: string;
  /** 界面上显示的名字。 */
  label: string;
  /** 分组，决定它在车控页的哪一区。 */
  group: 'door' | 'window' | 'hvac' | 'light' | 'sentinel';
  serviceType: number;
  msgContent: Record<string, unknown>;
  /**
   * 回执里用来判断「这条指令是否真的生效」的字段路径。空表示没有状态字段
   * （例如鸣笛只能靠人耳确认）。
   */
  confirmField?: string;
}

/**
 * 遮阳帘位置字段：`instant.window.sky_sun_shade_position`。
 *
 * 是**百分比**（0=完全关闭，100=完全打开），不是 0/1 布尔值——2026-11-01 用
 * `st=12 ct=4 cv=1` 实测，回执直接给 `sky_sun_shade_position: 100`。
 */
export const SHADE_FIELD = 'instant.window.sky_sun_shade_position';

export const COMMANDS: CommandDef[] = [
  {
    id: 'shade.open',
    label: '打开遮阳帘',
    group: 'window',
    serviceType: 12,
    msgContent: { cmd_type: 4, cmd_value: 1 },
    confirmField: SHADE_FIELD,
  },
  {
    id: 'shade.close',
    label: '关闭遮阳帘',
    group: 'window',
    serviceType: 12,
    msgContent: { cmd_type: 4, cmd_value: 0 },
    confirmField: SHADE_FIELD,
  },
  {
    id: 'window.down',
    label: '全车车窗通风',
    group: 'window',
    serviceType: 12,
    msgContent: { cmd_type: 1, cmd_value: 2 },
    confirmField: 'instant.window.front_left_window_position',
  },
  {
    id: 'window.up',
    label: '全车车窗关闭',
    group: 'window',
    serviceType: 12,
    msgContent: { cmd_type: 1, cmd_value: 1 },
    confirmField: 'instant.window.front_left_window_position',
  },
  {
    id: 'door.unlock',
    label: '解锁车门',
    group: 'door',
    serviceType: 9,
    msgContent: { cmd_type: 0 },
    confirmField: 'instant.door.driver_door_lock_st',
  },
  {
    id: 'door.lock',
    label: '锁车',
    group: 'door',
    serviceType: 9,
    msgContent: { cmd_type: 1 },
    confirmField: 'instant.door.driver_door_lock_st',
  },
  {
    id: 'temp.park',
    label: '开启临停',
    group: 'door',
    serviceType: 9,
    msgContent: { cmd_type: 3 },
  },
  {
    id: 'trunk.open',
    label: '开启尾门',
    group: 'door',
    serviceType: 9,
    msgContent: { cmd_type: 2, cmd_value: 1 },
    confirmField: 'instant.door.trunk_ajar_st',
  },
  {
    id: 'trunk.close',
    label: '关闭尾门',
    group: 'door',
    serviceType: 9,
    msgContent: { cmd_type: 2, cmd_value: 3 },
    confirmField: 'instant.door.trunk_ajar_st',
  },
  {
    id: 'hvac.on',
    label: '打开空调',
    group: 'hvac',
    serviceType: 3,
    msgContent: { cmd_type: 1, cmd_value: 1 },
    confirmField: 'instant.hvac.hvac_on',
  },
  {
    id: 'hvac.off',
    label: '关闭空调',
    group: 'hvac',
    serviceType: 3,
    msgContent: { cmd_type: 1, cmd_value: 0 },
    confirmField: 'instant.hvac.hvac_on',
  },
  {
    id: 'hvac.quickCool',
    label: '极速降温',
    group: 'hvac',
    serviceType: 3,
    msgContent: { cmd_type: 6, cmd_value: 1 },
    confirmField: 'instant.hvac.hvac_quick_cool_mode',
  },
  {
    id: 'hvac.quickWarm',
    label: '极速升温',
    group: 'hvac',
    serviceType: 3,
    msgContent: { cmd_type: 8, cmd_value: 1 },
    confirmField: 'instant.hvac.hvac_quick_warm_mode',
  },
  {
    id: 'hvac.highTemp',
    label: '高温抑菌',
    group: 'hvac',
    serviceType: 3,
    msgContent: { cmd_type: 9, cmd_value: 1 },
    confirmField: 'instant.hvac.hvac_high_temp_mode',
  },
  defrostCommand('front', true),
  defrostCommand('front', false),
  defrostCommand('rear', true),
  defrostCommand('rear', false),
  {
    id: 'mirror.heatOn',
    label: '开启后视镜加热',
    group: 'hvac',
    serviceType: 3,
    msgContent: { cmd_type: 15, cmd_value: 1 },
  },
  {
    id: 'mirror.heatOff',
    label: '关闭后视镜加热',
    group: 'hvac',
    serviceType: 3,
    msgContent: { cmd_type: 15, cmd_value: 0 },
  },
  {
    id: 'steering.heatOn',
    label: '开启方向盘加热',
    group: 'hvac',
    serviceType: 31,
    msgContent: { cmd_type: 1, cmd_value: 1 },
  },
  {
    id: 'steering.heatOff',
    label: '关闭方向盘加热',
    group: 'hvac',
    serviceType: 31,
    msgContent: { cmd_type: 1, cmd_value: 0 },
  },
  {
    id: 'light.flash',
    label: '闪灯',
    group: 'light',
    serviceType: 5,
    msgContent: { cmd_type: 1, cmd_value: 1 },
    confirmField: 'dipped_headlight_status',
  },
  {
    id: 'light.horn',
    label: '鸣笛',
    group: 'light',
    serviceType: 6,
    msgContent: { cmd_type: 1, cmd_value: 1 },
  },
  {
    id: 'sentinel.on',
    label: '开启哨兵模式',
    group: 'sentinel',
    serviceType: 8,
    msgContent: {
      action: 2,
      settings: [{ code: 'SENTINEL_MODE_VIDEO', value: 1 }],
    },
    confirmField: 'instant.ext.soldier_camera_status',
  },
  {
    id: 'sentinel.off',
    label: '关闭哨兵模式',
    group: 'sentinel',
    serviceType: 8,
    msgContent: {
      action: 2,
      settings: [{ code: 'SENTINEL_MODE_VIDEO', value: 0 }],
    },
    confirmField: 'instant.ext.soldier_camera_status',
  },
];

export type DefrostSide = 'front' | 'rear';

/**
 * 前/后挡除霜：`st=3`，前 `ct=4`、后 `ct=14`，`cv=1` 开 / `0` 关，
 * 共用回读字段 `instant.hvac.hvac_defrost`。
 * id 固定为 `hvac.defrostFront.on|off` / `hvac.defrostRear.on|off`。
 */
export function defrostCommand(which: DefrostSide, on: boolean): CommandDef {
  const front = which === 'front';
  return {
    id: `${front ? 'hvac.defrostFront' : 'hvac.defrostRear'}.${on ? 'on' : 'off'}`,
    label: `${on ? '开启' : '关闭'}${front ? '前挡除霜' : '后挡除霜'}`,
    group: 'hvac',
    serviceType: 3,
    msgContent: { cmd_type: front ? 4 : 14, cmd_value: on ? 1 : 0 },
    confirmField: 'instant.hvac.hvac_defrost',
  };
}

export type SeatZone = 'driver' | 'passenger' | 'leftRear' | 'rightRear';
export type SeatKind = 'heat' | 'vent';
export type SeatMode = 0 | 1 | 2 | 3;

const SEAT_ZONE_LABEL: Record<SeatZone, string> = {
  driver: '主驾',
  passenger: '副驾',
  leftRear: '左后',
  rightRear: '右后',
};

const SEAT_ZONE_FIELD: Record<SeatZone, string> = {
  driver: 'driver',
  passenger: 'passenger',
  leftRear: 'left_rear',
  rightRear: 'right_rear',
};

/**
 * 座椅加热/通风：`st=30`，`cmd_type` 由车型座区映射给出（见 `seatZoneCmdType`），
 * `cmd_value=1` 加热 / `2` 通风，`mode=0|1|2|3` 档位。
 * id 固定为 `seat.<zone>.<heat|vent>`；回读字段为
 * `instant.seat.<driver|passenger|left_rear|right_rear>_seat_<heat|ventilation>`。
 */
export function seatCommand(
  zone: SeatZone,
  kind: SeatKind,
  mode: SeatMode,
  zoneCmdType: number,
): CommandDef {
  const field = SEAT_ZONE_FIELD[zone];
  return {
    id: `seat.${zone}.${kind}`,
    label: `${SEAT_ZONE_LABEL[zone]}座椅${kind === 'heat' ? '加热' : '通风'}`,
    group: 'hvac',
    serviceType: 30,
    msgContent: { cmd_type: zoneCmdType, cmd_value: kind === 'heat' ? 1 : 2, mode },
    confirmField: `instant.seat.${field}_seat_${kind === 'heat' ? 'heat' : 'ventilation'}`,
  };
}

/** 临停：`st=9 / ct=3`，车门区「开启临停」与桌面组件共用同一条真实指令。 */
export const TEMP_PARK_COMMAND: CommandDef = COMMANDS.find((command) => command.id === 'temp.park')!;

/** 远程启动定义：`st=9 / ct=6`，msg_content 必须携带服务端动态签发的 token，不进静态 COMMANDS 池。 */
export type RemoteStartCommandDef = Omit<CommandDef, 'msgContent'> & {
  cmdType: 6;
  msgContent: { cmd_type: 6; token?: string };
};

export const REMOTE_START_COMMAND: RemoteStartCommandDef = {
  id: 'remote.start',
  label: '远程启动',
  group: 'door',
  serviceType: 9,
  cmdType: 6,
  msgContent: { cmd_type: 6 },
};

/** 带动态 token 的远程启动指令；token 为空时 `buildRemoteStartContent` 会抛错。 */
export function remoteStartCommand(token: string): RemoteStartCommandDef {
  return { ...REMOTE_START_COMMAND, msgContent: buildRemoteStartContent(token) };
}

/** `remoteStartCommand` 的别名，供调用方按 build* 约定引用。 */
export function buildRemoteStartCommand(token: string): RemoteStartCommandDef {
  return remoteStartCommand(token);
}

/** 设温度：`cmd_value` 是整数摄氏度。会顺带开机，需要时补一条关闭。 */
export function setTemperature(celsius: number): { serviceType: number; msgContent: Record<string, unknown> } {
  return { serviceType: 3, msgContent: { cmd_type: 2, cmd_value: Math.round(celsius) } };
}

/** 哨兵灵敏度：1=低 2=中 3=高。 */
export function setSentinelSensitivity(level: 1 | 2 | 3) {
  return {
    serviceType: 8,
    msgContent: {
      action: 2,
      settings: [{ code: 'SENTINEL_MODE_SENSITIVITY', value: level }],
    },
  };
}

/** 读全车状态：`service_type:19 / cmd_type:2`，只读，不需要车辆上电。 */
export const READ_STATUS = { serviceType: 19, msgContent: { cmd_type: 2 } };

/** 读遮阳帘/车窗状态：`service_type:12 / cmd_type:4 cmd_value:0`。 */
export const READ_SHADE = { serviceType: 12, msgContent: { cmd_type: 4, cmd_value: 0 } };
