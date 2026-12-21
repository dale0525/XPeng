import type { CommandDef } from './commands.ts';
import { effectiveBleEnabled } from './ble-v2-context.ts';
import { bleFindCarViaBle, bleTrunkSupported } from './vehicle-capability.ts';
import { resolveCloudCapabilities } from './cloud-capability.ts';

/**
 * 没有云端表达的纯蓝牙指令 id 列表。
 *
 * 本期尾门已改为真实云端载荷（`st=9 ct=2`），不再属于纯蓝牙：路由在
 * `sendVehicleCommand` 内按「蓝牙优先 + 云端兜底」单独裁决，因此这里为空。
 */
export const BLE_ONLY_V2_COMMAND_IDS: readonly string[] = [];

/** 只有这几条真的没有云端通道，界面上才需要「蓝牙未连接就置灰」。 */
export function isBleOnlyCommand(id: string): boolean {
  return BLE_ONLY_V2_COMMAND_IDS.includes(id);
}

/**
 * P5 上真正走蓝牙的指令 → 车控命令码。
 *
 * 界面据此判断「哪几个按钮在蓝牙未连接时必须置灰」：同一份映射既是路由判据也是
 * 置灰判据，避免界面手抄一份列表后与路由漂移（多灰一个、少灰一个都是错的）。
 */
const BLE_V2_COMMAND_CODES: Record<string, number> = {
  'door.unlock': 1,
  'door.lock': 2,
  'trunk.open': 0x04,
  'trunk.close': 0x04,
  'light.flash': 0x26,
  'window.down': 0x0c,
  'window.up': 0x0d,
};

export function bleV2CommandCode(id: string): number | undefined {
  return BLE_V2_COMMAND_CODES[id];
}

/** `ble.ts` 仅测距采集守卫抛出的哨兵串；须与 `ble.ts` 守卫字面保持一致。 */
const RANGING_COLLECTOR_SKIP_ERROR = 'ranging-collector: no command';

function mergeBothFailedError(ble: SendResult, cloud: SendResult): string {
  if (ble.error === RANGING_COLLECTOR_SKIP_ERROR) {
    return cloud.error
      ? `已开启仅测距采集，本次已改走云端；云端发送失败：${cloud.error}`
      : '已开启仅测距采集，本次已改走云端；云端发送失败';
  }
  return `${ble.error}；云端重试失败：${cloud.error ?? '未知原因'}`;
}

interface SendResult {
  ok: boolean;
  msgId: string;
  error?: string;
  /** Vehicle acted physically in one capture, but the official result-code meaning is unknown. */
  unconfirmed?: boolean;
  /** 车根本没在广播：蓝牙这条路当前走不通，不是「连了一下没成」。 */
  outOfRange?: boolean;
}

/**
 * 先走蓝牙，失败就退到云端。
 *
 * 蓝牙是本地链路，成功时最快、也不受网络影响；但它有个致命前提——人得在车旁边。
 * 实测：人走进公司大楼后点「上锁」，蓝牙写帧被原生以 `E_NOT_READY` 立刻拒掉，
 * 指令根本没发出去，车还开着，用户以为锁上了。而云端（`service_type` 9 / 12 / 5）
 * 有实测回执，能远程送达。所以除 P5 尾门外都必须有这条退路。
 *
 * 尾门按 Spec §1.2 四分支单独裁决：
 * 1. `bleTrunkSupported` 且蓝牙路径可用 → 先 BLE（ok/unconfirmed 即返回）；
 * 2. BLE 失败/未连且 `mqttTrunk=true` → 云端兜底（错误合并两边原因）；
 * 3. `!bleTrunkSupported` 且 `mqttTrunk=true` → 直走云端；
 * 4. `mqttTrunk=false`（含 P5）→ 保持旧行为：二代车型仅 BLE、失败不回退云端并保留
 *    「车辆不在蓝牙范围内…」文案；非二代车型明确拒绝。
 */
export async function sendVehicleCommand(
  vehicle: { vin: string; vehicleTypeCode: string; function?: Record<string, boolean> },
  def: CommandDef,
  links: {
    send(def: CommandDef): Promise<SendResult>;
    executePreparedV2(vin: string, commandCode: number): Promise<{ code: number }>;
  },
): Promise<SendResult> {
  if (def.id === 'trunk.open' || def.id === 'trunk.close') {
    const bleSupported = bleTrunkSupported(vehicle.vehicleTypeCode);
    const mqttTrunk = resolveCloudCapabilities(vehicle).mqttTrunk === true;
    // 既不支持蓝牙尾门也没有云端通道：先于任何总开关判断明确拒绝。
    if (!bleSupported && !mqttTrunk) {
      return { ok: false, msgId: '', error: '当前车型不支持云端尾门: ' + def.id };
    }
    // 分支③：非二代蓝牙车型且支持云端 → 直走云端。
    if (!bleSupported) {
      return links.send(def);
    }
    // 分支④：mqttTrunk=false（含 P5）→ 仅 BLE，失败绝不回退云端。
    if (!mqttTrunk) {
      if (!effectiveBleEnabled(vehicle)) {
        return { ok: false, msgId: '', error: '蓝牙钥匙已关闭，该指令需开启蓝牙钥匙后靠近车辆操作: ' + def.id };
      }
      const ble = await sendOverBle(vehicle, 0x04, links);
      if (ble.ok || ble.unconfirmed) return ble;
      // 车不在范围内时要把原因说清：那不是「连了一下没成」，而是这台车此刻根本没在广播。
      return ble.outOfRange ? { ...ble, error: '车辆不在蓝牙范围内，该指令只能靠近车辆操作' } : ble;
    }
    // 分支①/②：二代蓝牙车型且支持云端 → 蓝牙优先，蓝牙不可用或失败回退云端。
    if (effectiveBleEnabled(vehicle)) {
      const ble = await sendOverBle(vehicle, 0x04, links);
      if (ble.ok || ble.unconfirmed) return ble;
      const cloud = await links.send(def);
      if (cloud.ok) return cloud;
      return { ...cloud, error: mergeBothFailedError(ble, cloud) };
    }
    return links.send(def);
  }
  // 本车蓝牙数字钥匙总开关关闭：可云端执行的指令直走云端。
  if (!effectiveBleEnabled(vehicle)) {
    return links.send(def);
  }
  // 闪灯缺陷修复：DF/DG 的 `isSupportBleFindCar` 为 false，蓝牙寻车走不通。
  // 现实现会先发一条注定不支持的 BLE 帧、烧掉一条一次性材料再回退云端；这里直走云端。
  if (def.id === 'light.flash' && !bleFindCarViaBle(vehicle.vehicleTypeCode)) {
    return links.send(def);
  }
  const commandCode = bleV2CommandCode(def.id);
  if (commandCode === undefined) {
    return links.send(def);
  }
  const ble = await sendOverBle(vehicle, commandCode, links);
  // 蓝牙已把指令送达车端（含 163：车已动作但语义未定），不再重复下发。
  if (ble.ok || ble.unconfirmed) return ble;
  const cloud = await links.send(def);
  if (cloud.ok) return cloud;
  // 两条路都失败时，报告蓝牙失败原因——它更能说明「为什么本地点不了」，云端码只是叠加信息。
  return { ...cloud, error: mergeBothFailedError(ble, cloud) };
}

async function sendOverBle(
  vehicle: { vin: string },
  commandCode: number,
  links: { executePreparedV2(vin: string, commandCode: number): Promise<{ code: number }> },
): Promise<SendResult> {
  try {
    const ack = await links.executePreparedV2(vehicle.vin, commandCode);
    if (ack.code === 200) return { ok: true, msgId: '' };
    const message = `BLE acknowledgement code: ${ack.code}`;
    return ack.code === 163
      ? { ok: false, msgId: '', error: message, unconfirmed: true }
      : { ok: false, msgId: '', error: message };
  } catch (error) {
    // 车不在蓝牙范围内：这是「车没在广播」，与「建连失败」要分开报，界面据此
    // 给出「靠近车辆」的提示，而不是一条莫名其妙的连接错误。
    const outOfRange = error instanceof Error && error.name === 'BleOutOfRangeError';
    return {
      ok: false,
      msgId: '',
      error: error instanceof Error ? error.message : String(error),
      outOfRange,
    };
  }
}
