/**
 * 「当前活跃车辆」怎么选：纯函数，界面上所有车相关能力都从它的结果推。
 *
 * 多车账号的第一条红线是**绝不串车**。选择的唯一事实来源是「按账号保存的 vin」，
 * 车辆列表只是候选集合。三条规则，顺序不可调换：
 *
 * 1. `preferredVin` 命中列表 → 用它。这是用户上次主动选的，或者刚刚切过去的那辆；
 * 2. 命中不到（车辆被解绑、转让、换了账号）→ 回退列表第一辆，界面不能空着；
 * 3. 列表为空 → `null`，由调用方显示「正在读取车辆信息…」而不是随便挑一辆。
 *
 * 回退只在「列表非空」时发生：把「列表还没拉回来」当成「没有车」会让冷启动闪出
 * 一个空界面；当成「回退第一辆」又等于在不知道有哪些车时先斩后奏。
 */
import type { Vehicle } from './vehicles.ts';

export interface SelectableVehicle {
  vin: string;
}

/** 归一化 vin：去掉首尾空白，非字符串一律当空。 */
export function normalizeVin(vin: unknown): string {
  return typeof vin === 'string' ? vin.trim() : '';
}

/**
 * 选当前活跃车辆。
 *
 * @param vehicles     账号下全部车辆（顺序即服务端下发顺序）
 * @param preferredVin 按账号持久化的选中 vin；未选过为 null / 空串
 */
export function selectVehicle<T extends SelectableVehicle>(
  vehicles: readonly T[] | null | undefined,
  preferredVin: string | null | undefined,
): T | null {
  const list = vehicles ?? [];
  if (list.length === 0) return null;
  const want = normalizeVin(preferredVin);
  if (want) {
    const hit = list.find((v) => normalizeVin(v.vin) === want);
    if (hit) return hit;
  }
  return list[0] ?? null;
}

/**
 * 车辆选择弹层与设置页共用的「车牌行」。
 *
 * 有车牌就是车牌；没有车牌（未上牌、临时牌、数据未下发）时展示 **VIN 尾 6 位**，
 * 并且只展示这 6 位——完整 17 位 VIN 既没人想读，也不该出现在截图里。
 */
export function vehiclePlateLabel(vehicle: {
  vin?: string;
  plateNo?: string;
}): string {
  const plate = typeof vehicle.plateNo === 'string' ? vehicle.plateNo.trim() : '';
  if (plate) return plate;
  const vin = normalizeVin(vehicle.vin);
  if (!vin) return '—';
  const tail = vin.slice(-6);
  return `VIN 尾号 ${tail}`;
}

/** 弹层里每辆车副行的车型代码：没下发时退回车型名，都没有就省略。 */
export function vehicleCodeLabel(vehicle: {
  vehicleTypeCode?: string;
  vehicleTypeName?: string;
}): string {
  const code = typeof vehicle.vehicleTypeCode === 'string' ? vehicle.vehicleTypeCode.trim() : '';
  if (code) return code;
  const name = typeof vehicle.vehicleTypeName === 'string' ? vehicle.vehicleTypeName.trim() : '';
  return name;
}

/** 仅用于类型标注：调用方通常直接传 `Vehicle[]`。 */
export type VehicleLike = Pick<Vehicle, 'vin'>;