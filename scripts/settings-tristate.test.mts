/**
 * 设置页「蓝牙数字钥匙」三态 UI 的静态源码断言（W3 席）。
 *
 * Settings.tsx 依赖 react-native，在 Node 里加载不了，只能像 `multi-car-static.test.mts`
 * 那样对源码做静态断言。这里守三件事：
 *   1) 三态分支只经 `bleTier`/`unsupportedReason`/`proximityAutoUnlockSupported`，
 *      UI 层不得出现任何车型码字面量（`'DF'`/`'DG'`/`'DB'`…）；
 *   2) legacy-hardware / other-generation 两套 unsupported 文案都在；
 *   3) 沿用既有 `no-dynamic-classname` 口径（无 hex 颜色、无动态 className），
 *      且 `bleKeyEnabled === false` 时有「蓝牙钥匙已关闭」文案。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const SETTINGS = join(ROOT, 'apps/mobile/src/ui/screens/Settings.tsx');

function readSettings(): string {
  return readFileSync(SETTINGS, 'utf8');
}

/** 与 `no-dynamic-classname.test.mts` 同口径：抓 `className={...}` 里含 `?` 或 `${` 的表达式。 */
function dynamicClassNameExpressions(source: string): string[] {
  const found: string[] = [];
  const marker = 'className={';
  let index = source.indexOf(marker);
  while (index >= 0) {
    let depth = 1;
    let cursor = index + marker.length;
    while (cursor < source.length && depth > 0) {
      if (source[cursor] === '{') depth += 1;
      else if (source[cursor] === '}') depth -= 1;
      cursor += 1;
    }
    const expr = source.slice(index + marker.length, cursor - 1);
    const trimmed = expr.trim();
    const allowed =
      /^(['"])[^'"]*\1$/.test(trimmed) ||
      (/^`[^`]*`$/.test(trimmed) && !trimmed.includes('${')) ||
      trimmed === 'className';
    if (!allowed) found.push(expr.replace(/\s+/g, ' ').trim().slice(0, 140));
    index = source.indexOf(marker, cursor);
  }
  return found;
}

test('三态分支只经 vehicle-capability 纯函数，UI 层无车型码字面量', () => {
  const src = readSettings();
  // 从唯一真源 import（不自己实现判定）。
  assert.match(src, /from '@xpeng\/protocol\/src\/vehicle-capability'/);
  assert.match(src, /\bbleTier\(/);
  assert.match(src, /\bunsupportedReason\(/);
  assert.match(src, /\bproximityAutoUnlockSupported\(/);
  // 严禁任何车型码字面量（单/双引号）。
  const codeLiteral = /(['"])(?:DF|DG|DB|DC|DE|DM|EF|EA|FA|HA|FE)(['"])/;
  assert.ok(!codeLiteral.test(src), 'Settings.tsx 出现车型码字面量，三态判定应只经纯函数');
  // 也不允许以字符串比较车型码（`=== 'DF'` 之类）。
  assert.ok(!/===\s*['"](?:DF|DG|DB|DC|DE|DM|EF|EA|FA|HA|FE)['"]/.test(src));
});

test('unsupported 有 legacy-hardware 与 other-generation 两套文案分支', () => {
  const src = readSettings();
  // 硬件方案不支持（legacy-hardware 专属追加说明）。
  assert.match(src, /legacy-hardware/);
  assert.match(src, /硬件方案不支持/);
  // other-generation / unlisted 走通用文案（不含「硬件方案不支持」）。
  assert.match(src, /当前车型蓝牙数字钥匙暂不受支持（车控将通过云端网络执行）/);
  // 两个分支在同一张 unsupported 卡片里由 unsupportedReason 结果选择，而不是各写一份车型判断。
  const unsupportedIdx = src.indexOf("bleKeyTier === 'unsupported'");
  assert.ok(unsupportedIdx > 0, '缺少 unsupported 三态分支');
  assert.match(src, /bleKeyUnsupportedReason === 'legacy-hardware'/);
});

test('沿用 no-dynamic-classname 口径：无 hex 颜色、无动态 className', () => {
  const src = readSettings();
  assert.ok(!/#[0-9A-Fa-f]{3,8}\b/.test(src), 'Settings.tsx 出现硬编码 hex 颜色');
  const offenders = dynamicClassNameExpressions(src);
  assert.deepEqual(offenders, [], `动态 className 会把 NativeWind 拖进重解析：\n${offenders.join('\n')}`);
});

test('总开关关闭时存在「蓝牙钥匙已关闭」文案', () => {
  const src = readSettings();
  // 存在 bleKeyEnabled 关闭的条件分支，并且在分支内给出明确中文文案（不是静默隐藏）。
  assert.match(src, /!bleKeyEnabled/);
  assert.match(src, /蓝牙钥匙已关闭/);
  // 近场区块按 proximityAutoUnlockSupported 判定，不再用旧 !bleSupported 分支。
  assert.ok(!/!\s*bleSupported\b/.test(src), '近场区块仍在用旧 !bleSupported 分支');
  assert.match(src, /!proximityOpen/);
});
