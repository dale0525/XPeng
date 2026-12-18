/**
 * 车型代码 / 公开车系名 → 2D 车图资源键（纯映射，无 react-native 依赖）。
 *
 * 单独抽出来是为了能在 Node 内置测试运行器里直接 import 断言（`vehicle-image.ts`
 * 里用了 RN 的 `ImageSourcePropType` 与字面量 `require`，Node 环境加载不了）。
 * `vehicle-image.ts` 内部再用 `seriesImageKey` 去静态 require 表取图。
 */

/** 15 个车图资源键（与 `assets/car/models/<key>.webp` 一一对应）。 */
export type VehicleImageKey =
  | 'p5'
  | 'g6'
  | 'g7'
  | 'g9'
  | 'g9l'
  | 'gx'
  | 'x9'
  | 'm03'
  | 'l03'
  | 'l05'
  | 'p7plus'
  | 'p7n'
  | 'p7'
  | 'p7i'
  | 'g3i';

/**
 * 车端 `vehicleTypeCode` → 车图键。覆盖 `packages/protocol/src/vehicle-model.ts` 里
 * 所有对外车系；G3 系（含 G3i）统一复用 `g3i` 车图。
 */
const CODE_TO_KEY: Record<string, VehicleImageKey> = {
  // G3 系（G3 与 G3i 复用 g3i 车图）
  D20: 'g3i',
  D20P: 'g3i',
  D21: 'g3i',
  DB: 'g3i',
  DC: 'g3i',
  DE: 'g3i',
  D22: 'g3i',
  DG: 'g3i',
  // P5
  D55: 'p5',
  DF: 'p5',
  // P7 车系
  E28: 'p7',
  E29: 'p7',
  ED: 'p7',
  EH: 'p7',
  E28A: 'p7i',
  EF: 'p7i',
  F57: 'p7plus',
  F57A: 'p7plus',
  FC: 'p7plus',
  FJ: 'p7plus',
  // G9 车系
  E38: 'g9',
  E38B: 'g9',
  EA: 'g9',
  EE: 'g9',
  G02: 'g9l',
  GB: 'g9l',
  // G6
  F30: 'g6',
  F30B: 'g6',
  F30BS: 'g6',
  FA: 'g6',
  FF: 'g6',
  FK: 'g6',
  // G7
  F01: 'g7',
  F01S: 'g7',
  FE: 'g7',
  FH: 'g7',
  // GX
  G01ES: 'gx',
  GA: 'gx',
  // X9
  H93: 'x9',
  H93AE: 'x9',
  H93AS: 'x9',
  HA: 'x9',
  HE: 'x9',
  HR: 'x9',
  // MONA M03 / L03 / L05
  D01: 'm03',
  D01A: 'm03',
  DM: 'm03',
  DP: 'm03',
  D02: 'l05',
  DJ: 'l05',
  D03: 'l03',
  DS: 'l03',
};

/** 公开车系名（`publicModelName` 的输出）→ 车图键；G3 复用 g3i。 */
const NAME_TO_KEY: Record<string, VehicleImageKey> = {
  P5: 'p5',
  G3: 'g3i',
  G3i: 'g3i',
  P7: 'p7',
  P7i: 'p7i',
  'P7+': 'p7plus',
  G9: 'g9',
  G9L: 'g9l',
  G6: 'g6',
  G7: 'g7',
  GX: 'gx',
  X9: 'x9',
  M03: 'm03',
  L05: 'l05',
  L03: 'l03',
};

/**
 * 全新 P7（P7N）预留位：`p7n.webp` 已预置映射，但真实 `vehicleTypeCode` 尚未采样确认。
 * 确认后把该 code 填进这个常量即可一行绑定到 `p7n` 车图；此前 P7N 未知 code 走
 * publicModelName / silhouette 兜底，不会破坏现有 P7 / P7i / P7+ 的映射。
 */
export const P7N_WEBP_CODE: string | null = null; // TODO 待真实 vehicleTypeCode 采样确认后一行绑定

/**
 * code 或公开车系名 → 车图键；未命中返回 null，由调用方再回退 `publicModelName` / silhouette。
 * 先按 `vehicleTypeCode` 直查，再按公开车系名查（`vehicleTypeName` 可能本身就是公开名）。
 */
export function seriesImageKey(codeOrName: string | null | undefined): VehicleImageKey | null {
  if (!codeOrName) return null;
  if (P7N_WEBP_CODE !== null && codeOrName === P7N_WEBP_CODE) return 'p7n';
  return CODE_TO_KEY[codeOrName] ?? NAME_TO_KEY[codeOrName] ?? null;
}
