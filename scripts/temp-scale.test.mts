/**
 * 空调温控刻度条坐标→温度映射的纯函数契约（P1-1 附带的最小单测）。
 * 守：16–30°C、步进 1°C、边界 clamp、无效宽度返回 null。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { tempFromBarX } from '../apps/mobile/src/ui/temp-scale.ts';

test('tempFromBarX 覆盖 16–30°C 边界与钳制', () => {
  assert.equal(tempFromBarX(0, 200), 16);
  assert.equal(tempFromBarX(200, 200), 30);
  assert.equal(tempFromBarX(100, 200), 23);
  // 越界钳制。
  assert.equal(tempFromBarX(-50, 200), 16);
  assert.equal(tempFromBarX(9999, 200), 30);
  // 无效宽度 / 非有限输入。
  assert.equal(tempFromBarX(10, 0), null);
  assert.equal(tempFromBarX(10, -5), null);
  assert.equal(tempFromBarX(10, Number.NaN), null);
  assert.equal(tempFromBarX(Number.POSITIVE_INFINITY, 200), null);
});

test('tempFromBarX 步进恒为 1°C 且在 [16,30] 闭区间内', () => {
  const width = 140;
  for (let x = 0; x <= width; x++) {
    const v = tempFromBarX(x, width);
    assert.ok(v !== null && v >= 16 && v <= 30 && Number.isInteger(v));
  }
});
