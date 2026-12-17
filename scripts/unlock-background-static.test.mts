/**
 * 「息屏后自动解闭锁需要亮屏才触发」修复的接线契约（静态断言）。
 *
 * 纯逻辑已由 timers / proximity / proximity-retry / ble-session 的单测覆盖；这里只钉
 * 「关键路径真的改用了原生计时」「原生失败真的通知了 JS」「设置页/manifest 真的接上」
 * ——这几处如果只改 helper 不接线，测试全绿但真机仍然坏。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const APP = join(ROOT, 'apps/mobile');
const read = (relative: string): string => readFileSync(join(APP, relative), 'utf8');

test('retry wait, BLE session timeouts and MQTT reply timeouts use the native scheduler', () => {
  const ble = read('src/core/ble.ts');
  // 重试等待走原生 scheduler；忙锁按轮次判定而不是 proximityBusyActive。
  assert.match(ble, /waitForProximityRetry\(decision\.delayMs\)/);
  assert.match(ble, /shouldRetryRun\(\{ run, activeRun: proximityRun, stale: stale\(\), enabled: proximityEnabled \}\)/);
  assert.match(ble, /timeouts: nativeTimeoutScheduler/);
  assert.ok(!ble.includes('setTimeout(resolve, decision.delayMs)'), '重试等待仍在用 JS 定时器');
  // 禁用/切车必须取消等待并作废旧 run；rollback 也必须核对轮次。
  assert.match(ble, /cancelProximityRetryWait\(\)/);
  assert.match(ble, /if \(stale\(\) \|\| proximityRun !== run\) return;/);
  assert.match(ble, /!stale\(\) && proximityRun === run && !isPermanentProximityFailure\(lastError\)/);
  const setFn = ble.slice(ble.indexOf('async function setProximityEnabled'), ble.indexOf('async function seedProximityState'));
  assert.ok(setFn.includes('proximityRun += 1'), 'setProximityEnabled(false) 必须作废旧 run');
  assert.ok(setFn.includes('cancelProximityRetryWait()'), 'setProximityEnabled(false) 必须取消重试等待');
  const switchFn = ble.slice(ble.indexOf('async function switchVehicle'), ble.indexOf('async function autoPrepareV2'));
  assert.ok(switchFn.includes('proximityRun += 1'), 'switchVehicle 必须作废旧 run');
  assert.ok(switchFn.includes('cancelProximityRetryWait()'), 'switchVehicle 必须取消重试等待');

  const car = read('src/core/car.ts');
  const sendAt = car.indexOf('async send(');
  const readAt = car.indexOf('async readStatus(');
  const sendBlock = car.slice(sendAt, readAt);
  const readBlock = car.slice(readAt, car.indexOf('private handleDownlink', readAt));
  assert.match(sendBlock, /nativeTimeoutScheduler\.schedule\(timeoutMs/, 'send 超时未改原生计时');
  assert.match(readBlock, /nativeTimeoutScheduler\.schedule\(timeoutMs/, 'readStatus 超时未改原生计时');
  assert.ok(sendBlock.includes('this.clearPendingTimer(msgId)'), 'send 失败/回执未清理计时器');
  assert.ok(readBlock.includes('this.clearPendingTimer(msgId)'), 'readStatus 失败未清理计时器');
});

test('scan refresh failure reports to JS instead of silently waiting another 30 s', () => {
  const module = readFileSync(
    join(APP, 'android/app/src/main/java/com/logiconsole/xpcarinfo/bridge/XpengBleModule.kt'),
    'utf8',
  );
  // 重启扫描的 catch 必须走统一失败上报；上报要拆掉 tick/refresh 防事件风暴。
  assert.match(module, /reportProximityFailure\(-1, "refresh", e\.message\)/);
  assert.match(module, /private fun reportProximityFailure\(code: Int, stage: String, message: String\? = null\)/);
  assert.match(module, /stopProximityLoop\("scan failed \(\$stage\)"\)/);
  assert.match(module, /emit\("xpeng-ble-proximity-failed"/);
  // 150 ms 重启间隙必须用 session seq + 可取消的 gap runnable 守护。
  assert.match(module, /proximityScanSession/);
  assert.match(module, /refreshGapRunnable/);
  // JS 侧仍走 15 s 短恢复。
  const ble = read('src/core/ble.ts');
  assert.match(ble, /xpeng-ble-proximity-failed/);
  assert.match(ble, /scheduleSuppressionTimer\(15_000\)/);
});

test('battery optimization guidance is wired from settings to the native module', () => {
  assert.match(
    readFileSync(join(APP, 'android/app/src/main/AndroidManifest.xml'), 'utf8'),
    /android\.permission\.REQUEST_IGNORE_BATTERY_OPTIMIZATIONS/,
  );
  const settings = read('src/ui/screens/Settings.tsx');
  assert.match(settings, /后台保活设置/);
  assert.match(settings, /onOpenBatterySettings/);
  assert.match(settings, /onOpenAppDetails/);
  const native = read('src/core/native.ts');
  assert.match(native, /export async function openBatteryOptimizationSettings/);
  assert.match(native, /export async function openAppDetailsSettings/);
  const app = read('App.tsx');
  assert.match(app, /onOpenBatterySettings=\{openBatterySettings\}/);
  const module = readFileSync(
    join(APP, 'android/app/src/main/java/com/logiconsole/xpcarinfo/bridge/XpengBleModule.kt'),
    'utf8',
  );
  assert.match(module, /fun openBatteryOptimizationSettings\(p: Promise\)/);
  assert.match(module, /fun openAppDetailsSettings\(p: Promise\)/);
});

test('final action failure rolls the proximity tracker back and keepalive failures are logged', () => {
  const ble = read('src/core/ble.ts');
  assert.match(ble, /proximityTracker\.markActionFailed\(action\)/);
  assert.match(ble, /function logKeepAliveFailure\(/);
  assert.match(ble, /keepalive start failed/);
});

test('scan refresh gap is guarded by session seq, !failed, and cancellable runnable', () => {
  const module = readFileSync(
    join(APP, 'android/app/src/main/java/com/logiconsole/xpcarinfo/bridge/XpengBleModule.kt'),
    'utf8',
  );
  const start = module.indexOf('private fun restartProximityScanForFreshWindow');
  const end = module.indexOf('private fun scheduleProximityTick', start);
  assert.ok(start > 0 && end > start, '找不到 restartProximityScanForFreshWindow');
  const restart = module.slice(start, end);

  // 这是本仓库可对原生私有状态做到的最强验证：Android JVM 单测没有可注入的
  // BluetoothLeScanner/Handler 夹具，直接调用 private 方法不可行，因此用源码顺序断言。
  const sessionCheck = restart.indexOf('if (session != proximityScanSession)');
  const firstStartScan = restart.indexOf('sc.startScan(');
  assert.ok(sessionCheck > 0, '缺少 session != proximityScanSession 判定');
  assert.ok(firstStartScan > sessionCheck, 'startScan 必须晚于 session 判定');
  assert.match(restart, /if \(!failed && session == proximityScanSession\) scheduleProximityRefresh\(\)/,
    '只有未失败且序号仍匹配时才可续排 refresh');
  assert.match(restart, /refreshGapRunnable = gap/, '150ms runnable 必须保存句柄');
  assert.match(restart, /handler\.postDelayed\(gap, PROXIMITY_REFRESH_GAP_MS\)/);

  const stopStart = module.indexOf('private fun stopProximityLoop');
  const stopEnd = module.indexOf('override fun invalidate', stopStart);
  const stop = module.slice(stopStart, stopEnd);
  assert.match(stop, /refreshGapRunnable\?\.let \{ handler\.removeCallbacks\(it\) \}; refreshGapRunnable = null/,
    'stopProximityLoop 必须取消 150ms refreshGapRunnable');
  // 回退形态：删掉 session 判定 / !failed 条件 / stop 里的 removeCallbacks，本用例分别变红。
});
