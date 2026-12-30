/**
 * v0.23.2 四项修复 + Round 1 打回清单的静态接线门禁（协议行为另由 ble-link-replay.test.mts 回放）。
 * 覆盖：认证态/代次诊断、全路径同步安全复核、手控时序、权限边界、标定订阅清理、
 * 体检报告 GATT 压缩/预算保底、原生代次过滤/帧类型白名单、标定页文案与 CHANGELOG 诚实声明。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { bleTier } from '../packages/protocol/src/vehicle-capability.ts';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const APP = join(ROOT, 'apps/mobile');
const read = (relative: string): string => readFileSync(join(APP, relative), 'utf8');

test('协议层：认证前不暴露 ready；释放结果/固定错误码/帧白名单可观测', () => {
  const link = readFileSync(join(ROOT, 'packages/protocol/src/ble-link.ts'), 'utf8');
  assert.match(link, /get connected\(\): boolean \{ return this\.authenticated && this\.transportOpen; \}/);
  assert.match(link, /get holding\(\): boolean \{ return this\.held; \}/);
  assert.match(link, /kind: 'authenticating'; mac: string/);
  assert.match(link, /get phase\(\)/);
  assert.match(link, /release=skipped_stale_gen/);
  assert.match(link, /accepted=false reason=stale_gen/);
  assert.match(link, /onDiagnostic\?\(line: string\): void/);
  // 固定错误码：不透传原始错误消息/任意帧内容。
  assert.match(link, /const DIAGNOSTIC_TOKENS = new Set\(/);
  assert.match(link, /function diagnosticToken\(raw: unknown\): string/);
  assert.match(link, /return 'other';/);
  assert.match(link, /function frameLabel\(data: Uint8Array\): string/);
  assert.match(link, /return 'unknown';/);

  const session = readFileSync(join(ROOT, 'packages/protocol/src/ble-session.ts'), 'utf8');
  assert.match(session, /accepted=false reason=no_waiter/);
  assert.match(session, /accepted=false reason=unexpected_phase/);
  assert.match(session, /accepted=true reason=matched/);
  assert.match(session, /setDiagnosticGeneration\(gen: number\)/);
  assert.match(session, /timeout phase=/);
  assert.match(session, /frame=\$\{this\.frameLabel\(data\)\} len=\$\{data\.length\}/);
  assert.match(session, /default: return 'unknown';/);

  const connect = read('src/core/ble-connect.ts');
  assert.match(connect, /assertActive\(\)/);
  assert.match(connect, /if \(options\?\.signal\?\.aborted\)/);
  assert.match(connect, /await bridge\.connect\(mac\.toUpperCase\(\), options\);/);
  assert.match(connect, /assertActive\(\);/);
});

test('ble.ts：统一自动动作全路径安全复核 + 手控时序 + 最终写前同步拦截', () => {
  const ble = read('src/core/ble.ts');
  assert.match(ble, /onDiagnostic: \(line\) => \{ void bridge\.logProximity\(line\); \}/);
  assert.match(ble, /if \(link\.authenticating\) \{/);
  assert.match(ble, /link trigger ignored: authenticating gen=/);
  assert.match(ble, /case 'authenticating': return \{ phase: 'authenticating'/);

  for (const token of [
    'autoActionStale',
    'proximitySafetySyncBlocker',
    'proximitySafetyBlocker',
    'proximityGateBlock',
    'decideUnlockGate',
    'decideLockGate',
    'already_unlocked',
    'already_locked',
    'manual_',
    'calibrating',
    'isSuppressed',
    'manualSeqAtStart',
    'lastManualControl.seq > ctx.manualSeqAtStart',
    'assertProximitySafeNow',
    'suppressionGeneration',
    'actionErrorCode',
    'shouldAbort',
  ]) {
    assert.ok(ble.includes(token), 'ble.ts 安全复核缺少 ' + token);
  }
  assert.match(ble, /cancelled: \$\{retryBlocker\}/);
  assert.ok(!ble.includes('MANUAL_CONTROL_CONFLICT_WINDOW_MS'), '手控封锁不应再按固定 20s 窗口误杀新动作');
  const retryAt = ble.indexOf('async function runProximityActionWithRetry');
  const helperAt = ble.indexOf('async function proximitySafetyBlocker');
  assert.ok(helperAt > 0 && helperAt < retryAt, '统一安全复核 helper 必须在重试链之前定义');
  const retryBlock = ble.slice(retryAt, ble.indexOf('async function runProximityAction(', retryAt));
  assert.match(retryBlock, /await proximitySafetyBlocker\(activeCtx\)/);
  assert.match(retryBlock, /retry #/);
  assert.match(retryBlock, /executeV2\(\{ \.\.\.context, commandCode: action === 'unlock' \? 1 : 2, shouldAbort \}\)/);
  assert.match(retryBlock, /action=lock cancelled before cloud send/);
  const actionAt = ble.indexOf('async function runProximityAction(');
  const actionBlock = ble.slice(actionAt, ble.indexOf('const SCAN_HIT_SUMMARY_ROUNDS', actionAt));
  assert.match(actionBlock, /const autoCtx = createAutoActionContext\(action, vin, vehicleGen, accountGen, run\)/);
  assert.match(actionBlock, /const initialBlocker = await proximitySafetyBlocker\(autoCtx\)/);
  assert.match(actionBlock, /action=lock cancelled before cloud send/);
  assert.match(ble, /recordManualControl\('unlock'\)/);
  assert.match(ble, /recordManualControl\('lock'\)/);
  assert.match(ble, /return \`manual_\$\{lastManualControl\.action\}\`/);
  // 最终写帧同步拦截：NativeBleTransport.write 在落桥前调用 guard，executeV2 注入/清理。
  const writeAt = ble.indexOf('async write(data: Uint8Array) {');
  const writeBlock = ble.slice(writeAt, writeAt + 260);
  const guardAt = writeBlock.indexOf('this.preWriteGuard?.();');
  const writesAt = writeBlock.indexOf('this.writesSent += 1;');
  assert.ok(guardAt >= 0 && writesAt > guardAt, 'transport.write 必须先同步复核再记写帧');
  assert.match(ble, /transport\.setPreWriteGuard\?\.\(options\.shouldAbort \? checkShouldAbort : undefined\)/);
  assert.match(ble, /transport\.setPreWriteGuard\?\.\(undefined\)/);
  // 云端闭锁注入方在真正 send 前调用本次透传的同步守卫，且不存在共享可空守卫字段。
  const app = read('App.tsx');
  const guardCall = app.indexOf('assertSafe();');
  const sendCall = app.indexOf('const r = await carLink.send(def);');
  assert.ok(guardCall > 0 && sendCall > guardCall, '云端闭锁 send 前必须调用同步安全守卫');
  assert.ok(app.includes("typeof assertSafe !== 'function'"), '缺闭包必须 fail-closed 拒发');
  assert.ok(!ble.includes('cloudLockSafetyGuard'), '取消共享可空守卫字段');
  assert.ok(!app.includes('bleLink.assertCloudLockSafe()'));
  assert.match(ble, /await cloudLock\(vin, \(\) => assertProximitySafeNow\(activeCtx\)\)/);
});

test('自动动作：首试/重试/云锁同步安全拦截顺序 + 手控时序只取消动作启动后的意图', () => {
  const ble = read('src/core/ble.ts');
  const retryAt = ble.indexOf('async function runProximityActionWithRetry');
  const retryBlock = ble.slice(retryAt, ble.indexOf('async function runProximityAction(', retryAt));
  const attemptGuard = retryBlock.indexOf('const attemptBlocker = await proximitySafetyBlocker(activeCtx);');
  const attemptExec = retryBlock.indexOf('await executeV2(');
  assert.ok(attemptGuard > 0 && attemptExec > attemptGuard, '首试/重试 executeV2 前必须有完整安全复核');
  const cloudPre = retryBlock.indexOf('const preCloudBlocker = await proximitySafetyBlocker(activeCtx);');
  const cloudCall = retryBlock.indexOf('const ok = await cloudLock(vin, () => assertProximitySafeNow(activeCtx));');
  assert.ok(cloudPre > 0 && cloudCall > cloudPre, '云端兜底调用前必须有完整安全复核');
  assert.ok(!retryBlock.includes('cloudLockSafetyGuard'));
  const actionAt = ble.indexOf('async function runProximityAction(');
  const actionBlock = ble.slice(actionAt, ble.indexOf('const SCAN_HIT_SUMMARY_ROUNDS', actionAt));
  const firstGuard = actionBlock.indexOf('const initialBlocker = await proximitySafetyBlocker(autoCtx);');
  const firstCloud = actionBlock.indexOf("action === 'lock' && cloudLock && shouldPreferCloudLock");
  assert.ok(firstGuard > 0 && firstCloud > firstGuard, '首试（含云端优先）前必须安全复核');
  const firstCloudGuard = actionBlock.indexOf('cloudLock(vin, () => assertProximitySafeNow(autoCtx));');
  assert.ok(firstCloudGuard > firstCloud);
  // 手控序号：记录时递增，动作启动固化 snapshot，仅比较大于 snapshot 的新意图。
  assert.match(ble, /let manualControlSeq = 0;/);
  assert.match(ble, /manualControlSeq \+= 1;/);
  assert.match(ble, /manualSeqAtStart: manualControlSeq/);
  assert.match(ble, /lastManualControl\.seq > ctx\.manualSeqAtStart/);
  assert.ok(!ble.includes('lastManualControl.at <= MANUAL_CONTROL_CONFLICT_WINDOW_MS'));
});

test('ble.ts：持链认证中手动控车有界等待，不误走两轮短扫', () => {
  const ble = read('src/core/ble.ts');
  const start = ble.indexOf('async function executePreparedV2');
  const block = ble.slice(start, start + 3600);
  assert.match(block, /if \(!link\.connected && !link\.holding\) \{/);
  assert.match(block, /if \(!link\.connected && link\.authenticating\) \{/);
  assert.match(block, /manual command waiting for link authentication/);
  assert.match(block, /const deadline = Date\.now\(\) \+ 6000;/);
  assert.match(block, /while \(link\.authenticating && Date\.now\(\) < deadline\)/);
  assert.match(block, /throw new Error\('BLE link authenticating'\)/);
  const rangeAt = block.indexOf('vehicleInBleRange(context.mac)');
  const authWaitAt = block.indexOf('while (link.authenticating');
  assert.ok(rangeAt > 0 && authWaitAt > rangeAt, '认证等待位于范围短扫分支之后，不会在持链时短扫');
});

test('ble.ts：权限仅显式前台启用可申请；拒权回滚；恢复/前后台/后台只 check', () => {
  const ble = read('src/core/ble.ts');
  const ensureAt = ble.indexOf('function ensureBleScanPermissionInner');
  assert.ok(ensureAt > 0);
  const ensureBlock = ble.slice(ensureAt, ensureAt + 900);
  const statusAt = ensureBlock.indexOf('bridge.permissionStatus()');
  const fgAt = ensureBlock.indexOf('if (!appForeground) return');
  const reqAt = ensureBlock.indexOf('bridge.requestPermissions()');
  assert.ok(statusAt >= 0 && fgAt > statusAt && reqAt > fgAt, '后台必须先返回、绝不弹权限窗');
  assert.match(ensureBlock, /permission granted/);
  assert.match(ensureBlock, /permission denied missing=/);

  const setAt = ble.indexOf('async function setProximityEnabled');
  const setBlock = ble.slice(setAt, ble.indexOf('async function seedProximityState'));
  assert.ok(setBlock.includes('await ensureBleScanPermission()'));
  assert.match(setBlock, /options\?\.requestPermission/);
  assert.match(setBlock, /permissionDenied: true/);
  assert.match(setBlock, /proximityEnabled = false;/);
  assert.match(setBlock, /cancelProximityRetryWait\(\)/);
  assert.match(setBlock, /proximityRun \+= 1/);

  const startAt = ble.indexOf('async function startScanUnlessSuppressed');
  const startBlock = ble.slice(startAt, ble.indexOf('async function setForeground'));
  assert.ok(startBlock.includes('bridge.permissionStatus()'));
  assert.ok(startBlock.includes('scan start skipped: permission not granted'));
  assert.ok(!startBlock.includes('requestPermissions'), '起扫路径不得直接申请权限');
  assert.ok(!startBlock.includes('ensureBleScanPermission'), '起扫路径不得申请权限');
  assert.match(startBlock, /if \(link\.holding\) \{/, '持有链路/退避重连时不得起扫');

  const resumeAt = ble.indexOf('async function resumeScanIfNeeded');
  const resumeBlock = ble.slice(resumeAt, resumeAt + 900);
  assert.ok(resumeBlock.includes('bridge.permissionStatus()'));
  assert.ok(!resumeBlock.includes('requestPermissions'), '恢复扫描不得弹窗');
  assert.ok(!resumeBlock.includes('ensureBleScanPermission'), '恢复扫描不得间接申请权限');
  assert.match(resumeBlock, /link\.connected \|\| link\.holding/);

  const fgAt2 = ble.indexOf('async function setForeground');
  const fgBlock = ble.slice(fgAt2, ble.indexOf('function applyCalibration', fgAt2));
  assert.ok(!fgBlock.includes('requestPermissions'), 'setForeground 不得弹窗');
  assert.ok(!fgBlock.includes('ensureBleScanPermission'), 'setForeground 不得间接弹窗');
  assert.ok(!fgBlock.includes('setProximityEnabled(true)'), '后台恢复不得绕回可能弹窗的启用入口');
  assert.match(fgBlock, /resumeScanIfNeeded\('foreground'\)/);
  assert.match(fgBlock, /resumeScanIfNeeded\('background'\)/);

  // holdLink 走统一前台合并权限逻辑，不再直接 requestPermissions。
  const holdAt = ble.indexOf('async function holdLink');
  const holdBlock = ble.slice(holdAt, holdAt + 1300);
  assert.ok(holdBlock.includes('await ensureBleScanPermission()'));
  assert.ok(holdBlock.includes('options?.requestPermission'));
  assert.ok(holdBlock.includes('bridge.permissionStatus()'));
  assert.ok(!holdBlock.includes('bridge.requestPermissions()'));

  const rangingAt = ble.indexOf('export async function setRangingCollectorEnabled');
  const rangingBlock = ble.slice(rangingAt, ble.indexOf('// <<< ranging-collector:end', rangingAt));
  assert.match(rangingBlock, /Promise<ProximityEnableResult>/);
  assert.ok(rangingBlock.includes('bridge.permissionStatus()'));
  assert.ok(!rangingBlock.includes('ensureBleScanPermission'), '恢复/内部采集入口不得弹权限窗');
  assert.ok(!rangingBlock.includes('requestPermissions'), '恢复/内部采集入口不得弹权限窗');
  assert.ok(rangingBlock.includes('permissionDenied: true'));
  assert.ok(rangingBlock.includes('await stopRangingCollector()'));
  for (const token of ['ranging scan deferred', 'permission not granted']) {
    assert.ok(rangingBlock.includes(token), '测距采集入口缺少 ' + token);
  }
});

test('App.tsx：显式启用才申请权限；拒绝给「附近设备」指引；测距拒权回滚', () => {
  const app = read('App.tsx');
  const toggleAt = app.indexOf('const toggleProximity');
  const toggleBlock = app.slice(toggleAt, toggleAt + 2400);
  assert.ok(toggleBlock.includes('bleLink.requestBleScanPermission()'));
  assert.ok(toggleBlock.includes('bleLink.setProximityEnabled(true)'));
  assert.ok(toggleBlock.includes('result.permissionDenied'));
  assert.ok(toggleBlock.includes('需要「附近设备」权限'));
  assert.ok(toggleBlock.includes("saveProximityPref(vin, 'autoUnlock', false)"));
  assert.ok(toggleBlock.includes('setProximityEnabled(false)'));
  const switchAt = app.indexOf('const allowProximity = proximityAutoUnlockSupported');
  const switchBlock = app.slice(switchAt, switchAt + 1000);
  assert.ok(switchBlock.includes('bleLink.setProximityEnabled(allowProximity && prefs.autoUnlock)'));
  assert.ok(switchBlock.includes('proximityResult.permissionDenied'));
  assert.ok(switchBlock.includes('需要「附近设备」权限'));
  assert.ok(!switchBlock.includes('requestBleScanPermission'), '自动切车恢复不得弹权限窗');
  const rangeAt = app.indexOf('const changeExpRanging');
  const rangeBlock = app.slice(rangeAt, rangeAt + 1900);
  assert.ok(rangeBlock.includes('bleLink.requestBleScanPermission()'));
  assert.ok(rangeBlock.includes('rangingToggleSeqRef.current !== seq'));
  assert.ok(rangeBlock.includes('result?.permissionDenied'));
  assert.ok(rangeBlock.includes("native.storageSet(expRangingKey(vin), '0')"));
  assert.ok(rangeBlock.includes('需要「附近设备」权限才能开启测距采集'));
});

test('标定：立即置位 calibrating；被替换时旧订阅也无条件移除', () => {
  const ble = read('src/core/ble.ts');
  const startAt = ble.indexOf('async function startCalibration');
  const block = ble.slice(startAt, ble.indexOf('function currentThresholds', startAt));
  const flagAt = block.indexOf('calibrating = true;');
  const holdAt = block.indexOf('await holdLink(mac)');
  assert.ok(flagAt > 0 && holdAt > flagAt, '标定标记必须在 holdLink/建链前立即置位');
  assert.match(block, /const current = \(\): boolean => calibrationRun === run;/);
  assert.match(block, /if \(current\(\)\) calibrating = false;/);
  assert.match(block, /\} finally \{/);
  const finallyAt = block.indexOf('} finally {');
  const finallyBlock = block.slice(finallyAt);
  const subRemoveAt = finallyBlock.indexOf('sub.remove();');
  const currentGuardAt = finallyBlock.indexOf('if (current()) {');
  assert.ok(subRemoveAt >= 0 && currentGuardAt > subRemoveAt, '旧轮次订阅必须先于 current() 条件无条件移除');
  assert.match(block, /if \(current\(\)\) \{/);
  assert.match(ble, /action=\S+ abandoned: calibrating/);
  assert.match(ble, /if \(!stale\(\) && !calibrating\) \{/);
});

test('扫描恢复：前台无持有链路时恢复；proximity 决策不再按前台停扫', () => {
  const proximity = readFileSync(join(ROOT, 'packages/protocol/src/proximity.ts'), 'utf8');
  const start = proximity.indexOf('export function decideScanDuringAction');
  const block = proximity.slice(start, start + 1200);
  assert.match(block, /return 'resume';/);
  assert.match(block, /input\.linkHeld/);

  const ble = read('src/core/ble.ts');
  const helperAt = ble.indexOf('async function recoverActionScan');
  assert.ok(helperAt > 0);
  const helperBlock = ble.slice(helperAt, helperAt + 700);
  assert.ok(helperBlock.includes("resumeScanIfNeeded('action finished')"));
  assert.ok(helperBlock.includes('linkHeld: link.holding'));
  const retryAt = ble.indexOf('async function runProximityActionWithRetry');
  const retryBlock = ble.slice(retryAt, ble.indexOf('async function runProximityAction(', retryAt));
  assert.ok(retryBlock.includes('if (scanStopped) await recoverActionScan(stale, mac);'));
  const actionAt = ble.indexOf('async function runProximityAction(');
  const actionBlock = ble.slice(actionAt, ble.indexOf('const SCAN_HIT_SUMMARY_ROUNDS', actionAt));
  assert.ok(actionBlock.includes('if (scanStopped) await recoverActionScan(stale, mac);'));
});

test('体检报告：GATT 压缩预留省略标记并保留优先级字段 + trace 双桶保底', () => {
  const hs = read('src/core/health-snapshot.ts');
  assert.ok(hs.includes('HEALTH_REPORT_TRACE_MIN_LINES = 4'));
  assert.ok(hs.includes('compactGattTraceLine'));
  assert.ok(hs.includes('shortGattUuid'));
  assert.ok(hs.includes('const markerReserve ='));
  assert.ok(hs.includes('const budget = HEALTH_TRACE_LINE_MAX_CHARS - markerReserve;'));
  assert.ok(hs.includes('if (used + extra > budget) continue;'));
  assert.match(hs, /const bleFloor = Math\.min\(bleTotal, HEALTH_REPORT_TRACE_MIN_LINES\);/);
  assert.match(hs, /const cloudFloor = Math\.min\(cloudTotal, HEALTH_REPORT_TRACE_MIN_LINES\);/);
  assert.match(hs, /trimFairly\(bleFloor, cloudFloor\)/);
});

test('原生与桥接：按连接代次过滤事件/定向释放；帧白名单不泄漏原始字节', () => {
  const kt = read('android/app/src/main/java/com/logiconsole/xpcarinfo/bridge/XpengBleModule.kt');
  for (const token of [
    'import android.os.SystemClock',
    'var generation: Long = 0L',
    'var clientGeneration: Long = 0L',
    'var phase: String = "idle"',
    'fun stamp(): String',
    'linkGeneration',
    'BleFrameLabels.label(value, vehicleDigitalKey)',
    'accepted=true reason=delivered',
    'release=executed',
    'gatt scan hits summary session=',
    'hits=$proximitySummaryHits rssi=',
    '@ReactMethod fun connectTracked(mac: String, generation: Double, p: Promise)',
    '@ReactMethod fun disconnectTracked(mac: String, generation: Double, p: Promise)',
    'link.clientGeneration == gen',
    'release=skipped_stale_gen gen=$gen',
    'putDouble("generation", clientGeneration.toDouble())',
  ]) {
    assert.ok(kt.includes(token), 'XpengBleModule.kt 缺少代次/诊断字段 ' + token);
  }
  assert.ok(!kt.includes('private fun frameLabel(bytes: ByteArray): String'));
  assert.ok(!kt.includes('"0x" + v.toString(16)'));
  for (const forbidden of ['frameHex', 'payload=', 'authKey=', 'vin=']) {
    assert.ok(!kt.includes(forbidden), '原生诊断出现禁止字段 ' + forbidden);
  }
  const calls = [...kt.matchAll(/logBleDiag\("([^"]*)/g)].map((m) => m[1]);
  for (const message of calls) {
    assert.ok(
      message.startsWith('gatt ') || message.startsWith('auth ') || message.startsWith('msgid '),
      '新增诊断行前缀不符合既有静态门禁：' + message,
    );
  }
  const labels = read('android/app/src/main/java/com/logiconsole/xpcarinfo/bridge/BleLinks.kt');
  assert.ok(labels.includes('internal object BleFrameLabels'));
  assert.ok(labels.includes('if (!vehicleDigitalKey || bytes.size < 3) return "unknown"'));
  assert.ok(labels.includes('a == 0xef && b == 0x01 && c == 0x04 -> "auth_appn"'));
  assert.ok(labels.includes('else -> "unknown"'));

  const ble = read('src/core/ble.ts');
  assert.ok(ble.includes('connectTracked'));
  assert.ok(ble.includes('disconnectTracked'));
  assert.ok(ble.includes('private acceptsEvent'));
  assert.ok(ble.includes('event.generation !== this.expectedGeneration'));
  assert.ok(ble.includes('const mac = (generation !== undefined ? this.macByGeneration.get(generation) : undefined) ?? this.mac;'));

  const link = readFileSync(join(ROOT, 'packages/protocol/src/ble-link.ts'), 'utf8');
  assert.ok(link.includes('private armDropListener(gen: number)'));
  assert.ok(link.includes('this.armDropListener(gen);'));
  assert.ok(link.includes('private releaseStaleSlot(gen: number, reason: string)'));
  assert.match(link, /releaseStaleSlot\(gen, 'stale_connect'\)/);
});

test('标定页文案与 CHANGELOG：去掉 15 dB 旧说法；DG 仍 theoretical 且不宣称握手已解决', () => {
  const sheet = read('src/ui/screens/ProximityCalibrationSheet.tsx');
  assert.ok(!sheet.includes('15 dB'), '标定页仍残留「闭锁阈值自动减 15 dB」');
  assert.ok(sheet.includes('解锁与闭锁共用同一阈值'));
  assert.ok(sheet.includes('停留时长不同'));

  assert.equal(bleTier('DG'), 'theoretical');
  const cap = readFileSync(join(ROOT, 'packages/protocol/src/vehicle-capability.ts'), 'utf8');
  assert.match(cap, /return code === VERIFIED_TYPE_CODE \? 'verified' : 'theoretical';/);

  const changelog = readFileSync(join(ROOT, 'CHANGELOG.md'), 'utf8');
  assert.match(changelog, /^## v0\.23\.2 — 2026-12-30$/m);
  const top = changelog.slice(0, changelog.indexOf('## v0.23.1'));
  assert.ok(top.includes('理论支持') || top.includes('theoretical'));
  assert.ok(top.includes('未确认') || top.includes('需真车'));
  assert.ok(!/已解决.*(G3i|DG)|(G3i|DG).*已解决/.test(top), 'CHANGELOG 不得宣称 G3i 握手已解决');
});
