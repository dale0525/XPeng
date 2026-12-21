/**
 * 无真车 Debug Seam 预设（Spec §3 · 纯数据/纯函数，零 RN 依赖）。
 *
 * 仅当 App 处于 `__DEV__ && debugSeams` 时才被消费，Release 下 `__DEV__` 折叠为 false
 * 整段失效。这里只给「模拟车型代号」与「单车 function 位」的确定性预设，**不伪造车控
 * 链路**：真正的下发仍走真实命令通道，回执/回读模拟由 `command-runner` 在 Debug Seam
 * 命中时按 `debugSimFor` 生成，仅供 UX 审计遍历全态。
 */

/**
 * UX 审计可切换的预设车型代号：对应 Spec §3 的 7 款预设车型，其中 P7+ 有两个
 * 能力表代号（FC / FJ），所以是 8 个代号而非 7 个：
 * P5=DF、G6=FA、G9=EA、P7+=FC·FJ、X9=HE、M03 老款=DM、G9L=GB。
 *
 * Issue #22 多车型适配实验室补齐 3 个代号，让 03.6 显隐矩阵可无真车遍历：
 * 二代测距 P7i=EF、老款 X9=HA；负向隐藏 老款 P7=ED（bleKeyVersion=1）。
 */
export const DEBUG_VEHICLE_PRESETS = [
  'DF', 'FA', 'EA', 'FC', 'FJ', 'HE', 'DM', 'GB', 'EF', 'HA', 'ED',
] as const;

/** `debug.active-vin` 持久化键（仅 `__DEV__ && debugSeams` 生效，不写入 StorageKey 真源以免越界）。 */
export const DEBUG_ACTIVE_VIN_KEY = 'debug.active-vin';

/**
 * UX 审计可切换的活跃 VIN 预设（R4）：同一台机器上验证实验开关的多车独立记忆。
 * 值均为明显虚构的 17 位 VIN，只用于实验开关的存储分桶读写与回显，不代表真实车辆。
 */
export const DEBUG_ACTIVE_VIN_PRESETS = [
  { id: 'vinA', label: 'vinA · 演示车 A', vin: 'L1NSPGHA0P2000001' },
  { id: 'vinB', label: 'vinB · 演示车 B', vin: 'L1NSPGHA0P2000002' },
] as const;

/**
 * 脏样本注入（仅 `__DEV__ && debugSeams`）：每行都以 `ctl `/`fallback ` 开头，
 * 会被体检快照观察者收进 ble trace。内容刻意包含假 17 位 VIN / MAC / 手机号 /
 * 车牌 / `eyJ` JWT / ≥56B V3 裸 hex token，用来证明擦除器对脏输入 0 命中。
 */
export const DEBUG_DIRTY_SAMPLE_LINES = [
  'ctl cmd=1 ack=200 msgId=0x70 vin=LSVAM4187N2000001 mac=AA:BB:CC:DD:EE:FF',
  'fallback reason=handshake phone=13800138000 plate=粤A12345',
  'ctl cmd=2 ack=200 msgId=0x71 jwt=' + 'e' + 'y' + 'J' + 'hbGciOiJIUzI1NiJ9' + '.' + 'e' + 'y' + 'J' + 'zdWIiOiJkZW1vIn0' + '.' + 'A'.repeat(32),
  'ctl cmd=3 ack=200 msgId=0x72 v3token=' + '0123456789abcdef'.repeat(7),
] as const;

/** 本期能力判定会读到的 `vehicle.function` 布尔键全集（座椅 / 方向盘 / 后视镜 / 极速三模式）。 */
const FUNCTION_KEYS = [
  'DRIVER_SEAT_HEAT',
  'DRIVER_SEAT_HEAT_HARDWARE',
  'DRIVER_SEAT_WIND',
  'DRIVER_SEAT_WIND_HARDWARE',
  'PASSENGER_SEAT_HEAT',
  'PASSENGER_SEAT_HEAT_HARDWARE',
  'PASSENGER_SEAT_WIND',
  'PASSENGER_SEAT_WIND_HARDWARE',
  'WHEEL_HEAT',
  'WHEEL_HEAT_DM',
  'FRONT_MIRROR_HEAT',
  'OPEN_QUICK_COLD',
  'OPEN_QUICK_WARM',
  'OPEN_HIGH_TEMP',
] as const;

function preset(overrides: Partial<Record<(typeof FUNCTION_KEYS)[number], boolean>>): Record<string, boolean> {
  const out: Record<string, boolean> = {};
  for (const key of FUNCTION_KEYS) out[key] = overrides[key] === true;
  return out;
}

/**
 * 给定预设车型代号，返回能演示能力差异的 `vehicle.function` 位。
 *
 * 关键差异（与 `resolveCloudCapabilities` 的 2A / 方向盘 / 后视镜规则对齐）：
 * - P5(DF)：主驾加热/通风 + 副驾加热的硬件位为真，方向盘/后视镜全关；
 * - FC / FJ(P7+)：全座椅 + 方向盘 + 后视镜全开；
 * - HE：全部功能位为真（能力最全）；
 * - DM(M03 老款)：极速三模式位为假（配合随包表演示快捷项隐藏）；
 * - 其它给合理默认，保证切换后界面有明显差异。
 */
export function debugFunctionPreset(code: string): Record<string, boolean> {
  switch (code) {
    case 'DF':
      return preset({
        DRIVER_SEAT_HEAT_HARDWARE: true,
        DRIVER_SEAT_WIND_HARDWARE: true,
        PASSENGER_SEAT_HEAT_HARDWARE: true,
      });
    case 'FA':
      return preset({
        DRIVER_SEAT_HEAT_HARDWARE: true,
        PASSENGER_SEAT_HEAT_HARDWARE: true,
        WHEEL_HEAT: true,
        FRONT_MIRROR_HEAT: true,
      });
    case 'EA':
      return preset({
        DRIVER_SEAT_HEAT_HARDWARE: true,
        DRIVER_SEAT_WIND_HARDWARE: true,
        PASSENGER_SEAT_HEAT_HARDWARE: true,
        PASSENGER_SEAT_WIND_HARDWARE: true,
        WHEEL_HEAT: true,
        FRONT_MIRROR_HEAT: true,
        OPEN_QUICK_COLD: true,
        OPEN_QUICK_WARM: true,
        OPEN_HIGH_TEMP: true,
      });
    case 'FC':
    case 'FJ':
      return preset({
        DRIVER_SEAT_HEAT_HARDWARE: true,
        DRIVER_SEAT_WIND_HARDWARE: true,
        PASSENGER_SEAT_HEAT_HARDWARE: true,
        PASSENGER_SEAT_WIND_HARDWARE: true,
        WHEEL_HEAT: true,
        FRONT_MIRROR_HEAT: true,
        OPEN_QUICK_COLD: true,
        OPEN_QUICK_WARM: true,
        OPEN_HIGH_TEMP: true,
      });
    case 'HE': {
      const all: Record<string, boolean> = {};
      for (const key of FUNCTION_KEYS) all[key] = true;
      return all;
    }
    case 'DM':
      // 极速三模式位刻意保持 false，演示「DM 隐藏极速三模式」。
      return preset({});
    case 'GB':
      return preset({
        DRIVER_SEAT_HEAT_HARDWARE: true,
        PASSENGER_SEAT_HEAT_HARDWARE: true,
        WHEEL_HEAT: true,
      });
    default:
      return preset({});
  }
}

/** Debug Seam 下单条指令的模拟回执/回读形态（仅用于 UX 审计）。 */
export interface DebugCommandSim {
  receipt: 'ok' | 'reject';
  /** 拒收时车端返回的错误码（仅日志/提示展示）。 */
  code?: number;
  /** 拒收时车端返回的中文原因（仅提示展示；缺省用通用调试文案）。 */
  msg?: string;
  /** 模拟延迟回读值（0/1/2/3）；缺省表示不回读，交由超时结算。 */
  readbackValue?: number;
  /** true = 永不匹配（演示 55 秒窗口结束仍「未检测到状态变化」）。 */
  noChange?: boolean;
  /** 模拟回读延迟（毫秒），缺省 1000ms。 */
  readbackDelayMs?: number;
}

const DEBUG_SIMS: Record<string, DebugCommandSim> = {
  'trunk.open': { receipt: 'ok', readbackValue: 1, readbackDelayMs: 1200 },
  'trunk.close': { receipt: 'ok', readbackValue: 0, readbackDelayMs: 1200 },
  'hvac.defrostFront.on': { receipt: 'ok', readbackValue: 1, readbackDelayMs: 1200 },
  'hvac.defrostFront.off': { receipt: 'ok', readbackValue: 0, readbackDelayMs: 1200 },
  'seat.driver.heat': { receipt: 'ok', readbackValue: 3, readbackDelayMs: 1200 },
  'seat.passenger.heat': { receipt: 'ok', noChange: true },
  'mirror.heatOn': { receipt: 'ok' },
  'steering.heatOn': { receipt: 'ok' },
  'hvac.highTemp': { receipt: 'reject', code: 40001 },
  // UX 取证（sfix-r3 反馈条）：长中文拒因验证「失败提示完整 3 行 + 8 秒停留 + 点击关闭」，
  // 以及点击关闭后键帽失败态同步清除。仅 `__DEV__ && debugSeams` 生效，不触发真实云控。
  'light.flash': {
    receipt: 'reject',
    code: 1,
    msg: '车身控制器拒绝执行：车辆当前处于充电状态，闪灯与喇叭功能已被远程禁用，请先结束充电、将挡位挂入 P 挡并把车钥匙带离车辆后重试',
  },
};

/** 取某条指令的模拟形态；默认 `null` 表示不做任何模拟（真实下发）。 */
export function debugSimFor(commandId: string): DebugCommandSim | null {
  return DEBUG_SIMS[commandId] ?? null;
}
