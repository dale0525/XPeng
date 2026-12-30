/**
 * Round 2 打回清单回归（静态接线 + 源码提取行为）。
 * 覆盖：云端守卫逐次透传/例外规则代次、停扫后 finally 恢复、预写同步拒绝转 Promise、
 * 全连接唯一正代次与 Map 回收、蓝牙钥匙权限等待期间 toggleSeq 防旧回写、异常/MAC 脱敏。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { stripTypeScriptTypes } from 'node:module';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const APP = join(ROOT, 'apps/mobile');
const read = (relative: string): string => readFileSync(join(APP, relative), 'utf8');
const ble = read('src/core/ble.ts');
const app = read('App.tsx');
const kt = read('android/app/src/main/java/com/logiconsole/xpcarinfo/bridge/XpengBleModule.kt');
const link = readFileSync(join(ROOT, 'packages/protocol/src/ble-link.ts'), 'utf8');
const session = readFileSync(join(ROOT, 'packages/protocol/src/ble-session.ts'), 'utf8');

function extractFunction(src: string, signature: string): string {
  const start = src.indexOf(signature);
  assert.ok(start >= 0, '找不到函数：' + signature);
  const brace = src.indexOf('{', start);
  assert.ok(brace >= 0, '找不到函数体：' + signature);
  let depth = 0;
  for (let i = brace; i < src.length; i += 1) {
    const ch = src[i];
    if (ch === '{') depth += 1;
    else if (ch === '}') {
      depth -= 1;
      if (depth === 0) return src.slice(start, i + 1);
    }
  }
  throw new Error('函数体未闭合：' + signature);
}

test('Round2 P0：云端闭锁守卫逐次透传闭包，无共享可空字段；App 缺闭包 fail-closed', () => {
  assert.ok(!ble.includes('cloudLockSafetyGuard'), '不得再有共享可空守卫字段');
  assert.ok(!ble.includes('assertCloudLockSafe'), '不得再有全局守卫入口');
  assert.ok(!app.includes('assertCloudLockSafe'));
  assert.ok(ble.includes('let cloudLock: ((expectedVin: string, assertSafe: () => void) => Promise<boolean>) | null = null;'));
  assert.match(ble, /const ok = await cloudLock\(vin, \(\) => assertProximitySafeNow\(activeCtx\)\);/);
  assert.match(ble, /cloudOk = await cloudLock\(vin, \(\) => assertProximitySafeNow\(autoCtx\)\);/);

  assert.match(app, /bleLink\.setCloudLockFallback\(async \(expectedVin, assertSafe\) => \{/);
  const cbStart = app.indexOf('bleLink.setCloudLockFallback(');
  const cbEnd = app.indexOf('// 车辆状态续期', cbStart);
  const callback = app.slice(cbStart, cbEnd);
  assert.ok(callback.includes("if (typeof assertSafe !== 'function')"), '缺闭包必须默认拒发');
  const failClosedAt = callback.indexOf("if (typeof assertSafe !== 'function')");
  const guardAt = callback.indexOf('assertSafe();');
  const sendAt = callback.indexOf('const r = await carLink.send(def);');
  assert.ok(guardAt > failClosedAt && sendAt > guardAt, 'carLink.send 前必须同步调用本次闭包');
});

test('Round2 P0：例外规则变更递增代次并失效缓存，最终同步检查核对规则代次', () => {
  assert.match(ble, /let suppressionGeneration = 0;/);
  assert.match(ble, /suppressionGenAtStart: suppressionGeneration/);
  assert.match(ble, /if \(suppressionGeneration !== ctx\.suppressionGenAtStart\) return 'suppression_changed';/);
  const setterAt = ble.indexOf('setSuppression(next: ProximitySuppression) {');
  assert.ok(setterAt > 0);
  const setter = ble.slice(setterAt, setterAt + 260);
  assert.ok(setter.includes('suppression = next;'));
  assert.ok(setter.includes('suppressionGeneration += 1;'));
  assert.ok(setter.includes('preciseLocationKnown = null;'));
  const permAt = ble.indexOf('requestLocationPermission:');
  assert.ok(ble.slice(permAt, permAt + 300).includes('suppressionGeneration += 1;'));
  const switchAt = ble.indexOf('async function switchVehicle');
  assert.ok(ble.slice(switchAt, switchAt + 5000).includes('suppressionGeneration += 1;'));
});

test('Round2 P1：停扫后早退/异常/取消都经 finally 恢复扫描', () => {
  const helper = extractFunction(ble, 'async function recoverActionScan');
  assert.match(helper, /if \(!stale\(\) && !calibrating\)/);
  assert.match(helper, /decideScanDuringAction\(\{/);
  assert.match(helper, /linkHeld: link\.holding/);
  assert.match(helper, /await resumeScanIfNeeded\('action finished'\)/);

  const retry = extractFunction(ble, 'async function runProximityActionWithRetry');
  assert.match(retry, /let scanStopped = false;/);
  assert.match(retry, /if \(scanStopped\) await recoverActionScan\(stale, mac\);/);
  assert.ok(retry.indexOf('if (scanStopped) await recoverActionScan(stale, mac);') > retry.indexOf('let scanStopped = false;'));
  const tryAt = retry.indexOf('try {', retry.indexOf('let scanStopped = false;'));
  const attemptAt = retry.indexOf('const attemptBlocker = await proximitySafetyBlocker(activeCtx);');
  assert.ok(tryAt > 0 && attemptAt > tryAt);

  const action = extractFunction(ble, 'async function runProximityAction');
  assert.match(action, /let scanStopped = false;/);
  assert.match(action, /if \(scanStopped\) await recoverActionScan\(stale, mac\);/);
});

test('Round2 P1：预写守卫同步拒绝转 Promise，BleSession 由 Promise.all 接管', () => {
  const writeAt = ble.indexOf('async write(data: Uint8Array) {');
  assert.ok(writeAt > 0, 'NativeBleTransport.write 必须为 async，同步 throw 转 rejection');
  const writeBlock = ble.slice(writeAt, writeAt + 400);
  assert.ok(writeBlock.includes('this.preWriteGuard?.();'));
  assert.ok(writeBlock.indexOf('this.writesSent += 1;') > writeBlock.indexOf('this.preWriteGuard?.();'));

  assert.match(session, /const sent = Promise\.resolve\(\)\s*\.then\(\(\) => this\.transport\.write\(frame\)\)\s*\.catch/);
  assert.match(session, /await Promise\.resolve\(\)\.then\(\(\) => this\.transport\.write\(options\.frame\)\);/);
});

test('Round2 P1+P2：所有连接共享唯一正代次分配，释放后清理 Map', () => {
  assert.match(link, /private nextConnectionGen = 1;/);
  assert.match(link, /private allocateConnectionGen\(\): number \{/);
  assert.match(link, /const gen = this\.allocateConnectionGen\(\);/);
  assert.match(link, /this\.epoch = this\.allocateConnectionGen\(\);/);
  assert.match(link, /await this\.transport\.connect\(mac, \{ \.\.\.options, generation: gen \}\);/);
  assert.match(link, /await this\.transport\.connect\(mac, \{ \.\.\.options, generation: ephemeralGen, signal \}\);/);
  assert.ok(link.includes('await this.transport.disconnect({ generation: gen });'));
  assert.ok(link.includes('await this.transport.disconnect({ generation: ephemeralGen });'));
  assert.ok(!link.includes('setDiagnosticGeneration(0)'));
  assert.match(link, /const gen = this\.allocateConnectionGen\(\);[\s\S]*?this\.epoch = gen;[\s\S]*?this\.activeSessionGen = gen;/);
  const connectAt = link.indexOf('private async connectThroughSession');
  const connectBlock = link.slice(connectAt, connectAt + 1000);
  assert.ok(connectBlock.includes('this.currentSessionGen()'));
  assert.ok(connectBlock.includes('this.transport.connect(mac, { ...options, generation: ephemeralGen, signal })'));
  assert.ok(connectBlock.includes('this.transport.connect(mac, { ...options, generation: gen })'));
  const disconnectAt = link.indexOf('private async disconnectThroughSession');
  const disconnectBlock = link.slice(disconnectAt, disconnectAt + 700);
  assert.ok(disconnectBlock.includes('this.transport.disconnect({ generation: ephemeralGen })'));
  assert.ok(disconnectBlock.includes('this.transport.disconnect({ generation: gen })'));

  assert.match(ble, /private fallbackGeneration = 0;/);
  assert.match(ble, /const generation = options\?\.generation \?\? this\.allocateGeneration\(\);/);
  assert.match(ble, /this\.macByGeneration\.delete\(generation\)/);
  const disconnectNativeAt = ble.indexOf('async disconnect(options?: BleTransportDisconnectOptions) {');
  assert.ok(disconnectNativeAt > 0);
  const nativeDisconnect = ble.slice(disconnectNativeAt, disconnectNativeAt + 900);
  assert.ok(nativeDisconnect.includes('this.macByGeneration.delete(generation)'));
  const mapSetAt = ble.indexOf('this.macByGeneration.set(generation, mac);');
  const mapDeleteAt = ble.indexOf('this.macByGeneration.delete(generation)', mapSetAt);
  assert.ok(mapSetAt > 0 && mapDeleteAt > mapSetAt);
});

test('Round2 P1：蓝牙钥匙开启等权限期间，用户关闭自动解闭锁后旧 prefs 不得复开', () => {
  const start = app.indexOf('const changeBleKey =');
  const end = app.indexOf('const changeExpRanging', start);
  const block = app.slice(start, end);
  assert.match(block, /const toggleSeq = \+\+proximityToggleSeqRef\.current;/);
  const reqAt = block.indexOf('await bleLink.requestBleScanPermission()');
  assert.ok(reqAt > 0);
  const guardAfterReq = block.indexOf('proximityToggleSeqRef.current !== toggleSeq', reqAt);
  const setEnabledAt = block.indexOf('bleLink.setProximityEnabled(prefs.autoUnlock)', reqAt);
  assert.ok(guardAfterReq > reqAt && setEnabledAt > guardAfterReq, '权限返回后先校序号，再调用 setProximityEnabled');
  const afterSet = block.slice(setEnabledAt);
  assert.ok(afterSet.includes('proximityToggleSeqRef.current !== toggleSeq'), 'setProximityEnabled 返回后再次校序号');
  const guardCount = [...block.matchAll(/proximityToggleSeqRef\.current !== toggleSeq/g)].length;
  assert.ok(guardCount >= 3, 'loadPrefs/权限/setProximityEnabled 后都必须校序号');
});

test('Round2 P1：异常只落固定错误码，原生返回错误去掉 MAC，logProximity 落盘前脱敏', () => {
  const fnSrc = extractFunction(ble, 'function actionErrorCode(error: unknown): string');
  const js = stripTypeScriptTypes(fnSrc) + '; return actionErrorCode;';
  const classify = new Function('isProximitySafetyBlocked', js)(() => false) as (error: unknown) => string;
  assert.equal(classify(new Error('timeout at AA:BB:CC:DD:EE:FF')), 'timeout');
  assert.equal(classify(new Error('GATT disconnected: 133')), 'disconnected');
  assert.equal(classify(new Error('raw secret AA:BB:CC:DD:EE:FF')), 'error');
  assert.equal(classify(new Error('auth hmac verify failed')), 'auth_failed');
  assert.ok(!ble.includes('cloudError instanceof Error ? cloudError.message'));
  assert.ok(!ble.includes('action=${action} failed: ${message}'));
  assert.ok(!ble.includes('cloud fallback error: ${cloudError'));
  assert.ok(!ble.includes('cloud first error: ${cloudError'));

  assert.ok(!kt.includes('"BLE operation pending for $key"'), 'E_BUSY 错误信息不得含 MAC');
  assert.ok(!kt.includes('"No BLE link for $mac"'), 'E_NOT_READY 错误信息不得含 MAC');
  assert.ok(kt.includes('p.reject("E_BUSY", "BLE operation pending")'));
  assert.ok(kt.includes('p.reject("E_NOT_READY", "No BLE link")'));
  const proxAt = kt.indexOf('fun logProximity(message: String, p: Promise)');
  assert.ok(proxAt > 0);
  const proxBlock = kt.slice(proxAt, proxAt + 280);
  assert.ok(proxBlock.includes('XpengLog.log("ble", LogScrubber.scrubLine(message))'), 'logProximity 必须脱敏后再落盘');
  assert.ok(!proxBlock.includes('XpengLog.log("ble", message)'));
});
