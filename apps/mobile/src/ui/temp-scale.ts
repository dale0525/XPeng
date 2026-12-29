/**
 * 空调温控刻度条的纯几何换算（与 React Native 解耦，便于单测）。
 *
 * 15 根刻度对应 16–30°C、步进 1°C。调用方传入「相对刻度条左缘的像素偏移」与
 * 「刻度条宽度」，超出边界一律 clamp，宽度非正或非有限时返回 null（视为无效）。
 */
export const TEMP_SCALE_MIN = 16;
export const TEMP_SCALE_MAX = 30;

export function tempFromBarX(offsetX: number, barWidth: number): number | null {
  if (!Number.isFinite(barWidth) || barWidth <= 0) return null;
  if (!Number.isFinite(offsetX)) return null;
  const ratio = Math.max(0, Math.min(1, offsetX / barWidth));
  const value = Math.round(TEMP_SCALE_MIN + ratio * (TEMP_SCALE_MAX - TEMP_SCALE_MIN));
  return Math.min(TEMP_SCALE_MAX, Math.max(TEMP_SCALE_MIN, value));
}
