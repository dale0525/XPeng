/**
 * 附加 B / 判距层「忙锁·轮次·启用态」守卫的静态契约测试。
 *
 * ble.ts 顶层 import 了 react-native，node 无法加载其运行时；这里以源码静态断言
 * 锁定评审 P0-1 / P1-2 要求的关键守卫，防止后续改动无声退化：
 *  - 极弱信号云端优先分支：`await cloudLock` 前续期忙锁、返回后校验 `proximityRun/!proximityEnabled`、
 *    失败转 BLE 前重新续期忙锁；
 *  - `runProximityActionWithRetry` 入口对 `stale/轮次/启用态` 早退；
 *  - 扫描态在 `proximityBusyActive()` 时不喂样本。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const bleSrc = readFileSync(fileURLToPath(new URL('../apps/mobile/src/core/ble.ts', import.meta.url)), 'utf8');

test('附加B：进入 await cloudLock 之前续期忙锁，避免 >30s TTL 放行并发', () => {
  const start = bleSrc.indexOf("action === 'lock' && cloudLock && shouldPreferCloudLock");
  assert.ok(start >= 0, '找不到极弱信号云端优先分支');
  const end = bleSrc.indexOf('// 建连前必须停扫描', start);
  assert.ok(end > start, '找不到云端优先分支的边界');
  const block = bleSrc.slice(start, end);
  const beforeAwait = block.slice(0, block.indexOf('await cloudLock(vin)'));
  assert.match(
    beforeAwait,
    /proximityBusy = true;\s*\n\s*proximityBusyAt = Date\.now\(\);/,
    'await cloudLock 之前必须 proximityBusy=true 且续期 proximityBusyAt',
  );
});

test('附加B：cloudLock 返回后校验轮次/启用态，失败转 BLE 前重新续期忙锁', () => {
  const start = bleSrc.indexOf("action === 'lock' && cloudLock && shouldPreferCloudLock");
  const end = bleSrc.indexOf('// 建连前必须停扫描', start);
  const block = bleSrc.slice(start, end);
  const afterAwait = block.slice(block.indexOf('await cloudLock(vin)'));
  assert.match(
    afterAwait,
    /if \(stale\(\) \|\| proximityRun !== run \|\| !proximityEnabled\) \{/,
    'cloudLock 返回后必须检查 stale/轮次/启用态',
  );
  // 失败转 BLE 前要重新续期忙锁（cloud 耗时可能已拖过 TTL）。
  const failToBle = afterAwait.slice(afterAwait.indexOf("action=lock cloud first failed -> ble fallback") - 120);
  assert.match(
    failToBle,
    /proximityBusy = true;\s*\n\s*proximityBusyAt = Date\.now\(\);/,
    '失败转 BLE 兜底前必须重新续期忙锁',
  );
});

test('runProximityActionWithRetry 入口对 stale/轮次/启用态早退', () => {
  const start = bleSrc.indexOf('async function runProximityActionWithRetry');
  assert.ok(start >= 0);
  const body = bleSrc.slice(start, start + 1200);
  assert.match(
    body,
    /const stale = \(\): boolean =>[\s\S]*?if \(stale\(\) \|\| proximityRun !== run \|\| !proximityEnabled\) \{/,
    '入口必须补 stale() || proximityRun !== run || !proximityEnabled 早退',
  );
});

test('扫描态在 proximityBusyActive() 为真时不 feedProximity（防污染 trustedSafetyState）', () => {
  const start = bleSrc.indexOf("proximityEmitter.addListener('xpeng-ble-proximity-rssi'");
  assert.ok(start >= 0);
  const end = bleSrc.indexOf('feedProximity(event.rssi, event.hits)', start);
  assert.ok(end > start);
  const region = bleSrc.slice(start, end);
  assert.match(region, /if \(proximityBusyActive\(\)\) return;/, '扫描回调 busy 时须直接 return');
});
