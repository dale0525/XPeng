/**
 * 快捷键位 → 真实指令 id 的纯函数。
 *
 * 锁/尾门/哨兵/空调都是「按当前状态切换方向」的开关，方向判定放在这里，
 * 便于单测覆盖，也避免车控页与其它入口各写一份。
 */
import type { CustomCommandId } from '../core/quick-commands';

export interface QuickState {
  locked: boolean;
  tailgateOpen: boolean;
  sentinelOn: boolean;
  hvacOn: boolean;
  /** 除霜是否已开启（前/后共用一个开关态：`hvac_defrost` 无法区分前后）。 */
  defrostOn: boolean;
}

/** 远程启动哨兵 id：不是 `COMMANDS` 里的真实指令，UI 必须走确认抽屉后再下发。 */
export const REMOTE_START_COMMAND_ID = 'remote.start';

const STATIC_COMMAND: Record<
  Exclude<
    CustomCommandId,
    | 'doorLock'
    | 'tailgateOpen'
    | 'acOn'
    | 'sentinelOn'
    | 'tempPark'
    | 'remoteStart'
    | 'defrostFront'
    | 'defrostRear'
  >,
  string
> = {
  flash: 'light.flash',
  windowClose: 'window.up',
  windowVent: 'window.down',
  shadeOpen: 'shade.open',
  shadeClose: 'shade.close',
  quickCool: 'hvac.quickCool',
  quickWarm: 'hvac.quickWarm',
  highTempSterilize: 'hvac.highTemp',
  horn: 'light.horn',
};

export function quickCommandId(id: CustomCommandId, state: QuickState): string | null {
  switch (id) {
    case 'doorLock':
      return state.locked ? 'door.unlock' : 'door.lock';
    case 'tailgateOpen':
      return state.tailgateOpen ? 'trunk.close' : 'trunk.open';
    case 'acOn':
      return state.hvacOn ? 'hvac.off' : 'hvac.on';
    case 'sentinelOn':
      return state.sentinelOn ? 'sentinel.off' : 'sentinel.on';
    case 'tempPark':
      return 'temp.park';
    case 'defrostFront':
      return state.defrostOn ? 'hvac.defrostFront.off' : 'hvac.defrostFront.on';
    case 'defrostRear':
      return state.defrostOn ? 'hvac.defrostRear.off' : 'hvac.defrostRear.on';
    case 'remoteStart':
      return REMOTE_START_COMMAND_ID;
    default:
      return STATIC_COMMAND[id] ?? null;
  }
}
