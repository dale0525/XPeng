/**
 * 车型 → 2D 车图键映射单测（Issue #15）。
 *
 * `vehicle-image.ts` 依赖 react-native 的 `ImageSourcePropType` 与字面量 `require`，Node 加载
 * 不了；因此纯映射 `seriesImageKey` 抽在 `vehicle-image-keys.ts` 里，这里直接断言它。
 * `publicModelName` 从协议包按相对路径 import（带 `.ts` 扩展），验证「码 → 公开名 → 图像键」
 * 的回退链路真的能接上。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { P7N_WEBP_CODE, seriesImageKey } from '../apps/mobile/src/core/vehicle-image-keys.ts';
import { publicModelName } from '../packages/protocol/src/vehicle-model.ts';

/** 每个对外车系代表的一组 vehicleTypeCode → 期望车图键。 */
const CODE_CASES: Record<string, [string[], string]> = {
  p5: [['D55', 'DF'], 'p5'],
  g3i: [['D20', 'D20P', 'D21', 'DB', 'DC', 'DE', 'D22', 'DG'], 'g3i'],
  p7: [['E28', 'E29', 'ED', 'EH'], 'p7'],
  p7i: [['E28A', 'EF'], 'p7i'],
  p7plus: [['F57', 'F57A', 'FC', 'FJ'], 'p7plus'],
  g9: [['E38', 'E38B', 'EA', 'EE'], 'g9'],
  g9l: [['G02', 'GB'], 'g9l'],
  g6: [['F30', 'F30B', 'F30BS', 'FA', 'FF', 'FK'], 'g6'],
  g7: [['F01', 'F01S', 'FE', 'FH'], 'g7'],
  gx: [['G01ES', 'GA'], 'gx'],
  x9: [['H93', 'H93AE', 'H93AS', 'HA', 'HE', 'HR'], 'x9'],
  m03: [['D01', 'D01A', 'DM', 'DP'], 'm03'],
  l05: [['D02', 'DJ'], 'l05'],
  l03: [['D03', 'DS'], 'l03'],
};

test('every vehicleTypeCode of all 15 series hits the right image key', () => {
  for (const [key, [codes]] of Object.entries(CODE_CASES)) {
    for (const code of codes) {
      assert.equal(seriesImageKey(code), key, `${code} 应映射到 ${key}`);
    }
  }
});

test('G3 车系复用 g3i 车图，G3i 也落在 g3i', () => {
  assert.equal(seriesImageKey('D20'), 'g3i');
  assert.equal(seriesImageKey('G3'), 'g3i');
  assert.equal(seriesImageKey('G3i'), 'g3i');
});

test('all 15 image keys are accounted for: 14 bound by code + p7n reserved', () => {
  const reached = new Set(Object.keys(CODE_CASES));
  // 14 个车系可从 vehicleTypeCode 直达；第 15 个 p7n 是全新 P7 预留，真实 code 未确认。
  assert.equal(reached.size, 14);
  assert.equal(new Set([...reached, 'p7n']).size, 15);
  for (const [key, [codes]] of Object.entries(CODE_CASES)) {
    assert.equal(seriesImageKey(codes[0]), key, `${key} 的代表码 ${codes[0]} 未命中`);
  }
});

test('falls back through publicModelName: public name output maps to the same key', () => {
  const nameCases: Record<string, string> = {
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
  for (const [name, key] of Object.entries(nameCases)) {
    assert.equal(seriesImageKey(name), key, `公开名 ${name} 应映射到 ${key}`);
  }
  // 与真实 publicModelName 组合：码 → 公开名 → 图像键。
  for (const [key, [codes]] of Object.entries(CODE_CASES)) {
    for (const code of codes) {
      const name = publicModelName(code);
      assert.ok(name, `${code} 未经 publicModelName 归一`);
      assert.equal(seriesImageKey(name), key, `publicModelName(${code})=${name} 未落到 ${key}`);
    }
  }
});

test('unknown / empty / null inputs return null (caller then falls back to silhouette)', () => {
  assert.equal(seriesImageKey('ZZZ'), null);
  assert.equal(seriesImageKey(''), null);
  assert.equal(seriesImageKey(undefined), null);
  assert.equal(seriesImageKey(null), null);
});

test('new P7 (P7N) is reserved but unbound; existing P7/P7i/P7+ are untouched', () => {
  // 真实 code 未确认：占位常量保持 null，未知 P7N 标识不会误命中。
  assert.equal(P7N_WEBP_CODE, null);
  assert.equal(seriesImageKey('P7N'), null);
  // 现有 P7 三兄弟映射不受影响。
  assert.equal(seriesImageKey('E28'), 'p7');
  assert.equal(seriesImageKey('E28A'), 'p7i');
  assert.equal(seriesImageKey('F57'), 'p7plus');
});
