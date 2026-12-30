/**
 * 「云端兜底成功后蓝牙状态恒显『异常』」修复的接线契约（静态断言）。
 *
 * 现象：离车自动锁车 BLE 下发失败时 `executeV2` catch 置 `operationError`，
 * `uiState()` 因此恒返回 `phase:'error'`（蓝牙状态胶囊显示「异常」）；随后云端锁兜底
 * 即使成功也没有清掉它，走远后状态一直停在错误态。
 *
 * `ble.ts` 依赖 react-native 与原生模块，Node 里加载不了（同 `multi-car-static.test.mts`
 * 的说明），所以按仓库既有约定用源码断言钉住「云端兜底成功分支必须清错误并重新发布」，
 * 且失败分支不得清。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const ble = readFileSync(join(ROOT, 'apps/mobile/src/core/ble.ts'), 'utf8');

test('cloud lock fallback success clears operationError and republishes state', () => {
  const fallbackAt = ble.indexOf('const ok = await cloudLock(vin, () => assertProximitySafeNow(activeCtx));');
  assert.ok(fallbackAt > 0, '找不到云端闭锁兜底调用');
  const okAt = ble.indexOf('if (ok) {', fallbackAt);
  assert.ok(okAt > fallbackAt, '找不到云端兜底成功分支');
  const okReturnAt = ble.indexOf('return;', okAt);
  assert.ok(okReturnAt > okAt, '云端兜底成功分支缺少 return');
  const okBlock = ble.slice(okAt, okReturnAt);

  const clearAt = okBlock.indexOf('operationError = undefined;');
  assert.ok(clearAt >= 0, '云端兜底成功分支未清除 operationError，蓝牙状态会恒显「异常」');
  const publishAt = okBlock.indexOf('publishState();');
  assert.ok(publishAt > clearAt, '清除 operationError 后必须调用 publishState() 才能刷新状态');
});

test('cloud lock fallback failure keeps the error state', () => {
  const failedAt = ble.indexOf("action=lock cloud fallback failed");
  assert.ok(failedAt > 0, '找不到云端兜底失败日志');
  const okAt = ble.lastIndexOf('if (ok) {', failedAt);
  const okEnd = ble.indexOf('\n      }', okAt);
  assert.ok(okAt > 0 && okEnd > okAt, '找不到云端兜底成功分支的结束位置');
  const between = ble.slice(okEnd, failedAt);
  assert.ok(!between.includes('operationError = undefined'), '云端兜底失败时不得清除错误态');
});
