/**
 * 橙色小字对比度契约（WCAG 2.x 相对亮度 + 对比度）。
 *
 * 温控面板的「待确认」与「导出诊断日志」等橙色小字，在浅色/暗色主题各自的底上都必须
 * 达到正文级可读性（对比度 ≥ 4.5:1）。token 定义在 `apps/mobile/src/core/colors.ts` 的
 * `LIGHT_COLORS` / `DARK_COLORS` 的 `accent-ink`，这里直接读源码色板核算，避免测试自带
 * 一份可能与实现漂移的副本。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { LIGHT_COLORS, DARK_COLORS } from '../apps/mobile/src/core/colors.ts';

function hexToRgb(hex: string): [number, number, number] {
  let h = hex.trim().replace('#', '');
  if (h.length === 3) h = h.split('').map((c) => c + c).join('');
  return [parseInt(h.slice(0, 2), 16), parseInt(h.slice(2, 4), 16), parseInt(h.slice(4, 6), 16)];
}

/** sRGB 单通道 → 线性光（WCAG 相对亮度公式）。 */
function linearize(channel: number): number {
  const c = channel / 255;
  return c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
}

/** 相对亮度 L = 0.2126 R + 0.7152 G + 0.0722 B。 */
export function relativeLuminance(hex: string): number {
  const [r, g, b] = hexToRgb(hex).map(linearize);
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

/** WCAG 对比度 (L1 + 0.05) / (L2 + 0.05)，L1 为较亮者。 */
export function contrastRatio(fg: string, bg: string): number {
  const lf = relativeLuminance(fg);
  const lb = relativeLuminance(bg);
  const hi = Math.max(lf, lb);
  const lo = Math.min(lf, lb);
  return (hi + 0.05) / (lo + 0.05);
}

/** 橙色小字实际可能落到的底：Sheet 主底、低/高容器底、变体底。取全部达标。 */
const LIGHT_BACKGROUNDS = [
  'surface',
  'surface-container',
  'surface-container-low',
  'surface-container-highest',
  'surface-variant',
];
const DARK_BACKGROUNDS = LIGHT_BACKGROUNDS;

test('WCAG 公式自检：纯黑/纯白对比度为 21', () => {
  assert.ok(Math.abs(contrastRatio('#000000', '#FFFFFF') - 21) < 0.01);
  assert.ok(Math.abs(contrastRatio('#FFFFFF', '#FFFFFF') - 1) < 0.01);
});

test('浅色主题橙色小字 accent-ink 在对应底上 ≥ 4.5:1', () => {
  const fg = LIGHT_COLORS['accent-ink'];
  assert.ok(fg, 'LIGHT_COLORS 缺少 accent-ink token');
  for (const key of LIGHT_BACKGROUNDS) {
    const ratio = contrastRatio(fg, LIGHT_COLORS[key]);
    assert.ok(ratio >= 4.5, `浅色 accent-ink(${fg}) on ${key}(${LIGHT_COLORS[key]}) = ${ratio.toFixed(2)} < 4.5`);
  }
});

test('暗色主题橙色小字 accent-ink 在对应底上 ≥ 4.5:1', () => {
  const fg = DARK_COLORS['accent-ink'];
  assert.ok(fg, 'DARK_COLORS 缺少 accent-ink token');
  for (const key of DARK_BACKGROUNDS) {
    const ratio = contrastRatio(fg, DARK_COLORS[key]);
    assert.ok(ratio >= 4.5, `暗色 accent-ink(${fg}) on ${key}(${DARK_COLORS[key]}) = ${ratio.toFixed(2)} < 4.5`);
  }
});
