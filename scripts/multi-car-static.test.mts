/**
 * 多车切换的跨文件接线契约（静态断言）。
 *
 * 纯逻辑（选车/过滤/清理/脱敏）已经被各自的单测覆盖；这里守的是「这些逻辑真的被接上
 * 了」——多车最容易出现的不是某个函数算错，而是某个入口还在读 `vehicles[0]`、某个
 * 切车路径没清状态。`App.tsx` / `ble.ts` 依赖 react-native，在 Node 里加载不了，只能
 * 用源码断言把接线钉住（仓库已有 `no-dynamic-classname.test.mts` 这种先例）。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const APP = join(ROOT, 'apps/mobile');
const read = (relative: string): string => readFileSync(join(APP, relative), 'utf8');

test('App keeps the full vehicle list and selects by persisted vin', () => {
  const app = read('App.tsx');
  assert.match(app, /const \[vehicles, setVehicles\] = useState<Vehicle\[\]>\(\[\]\)/);
  assert.match(app, /selectVehicle\(list, preferred\)/);
  assert.match(app, /readSelectedVin\(uid\)/);
  assert.match(app, /writeSelectedVin\(uid, vin\)/);
  assert.match(app, /persistSelectedVin/);
  // 切车时必须走统一的清状态入口，而不是只 setVehicle。
  assert.match(app, /carLink\.switchVehicle\(next\.vin, uid\)/);
  assert.match(app, /await bleLink\.switchVehicle\(next\)/);
  assert.match(app, /publishVehicleSwitch\(next\)/);
  assert.match(app, /setStatus\(null\)/);
  assert.match(app, /invalidateVehicleCache\(\)/);
  // per-vin 配置在准备蓝牙之前装载（否则会按旧车的开关/禁区决定行为）。
  const prefsAt = app.indexOf('loadProximityPrefs(next.vin)');
  const prepareAt = app.indexOf('bleLink.autoPrepareV2(next)');
  assert.ok(prefsAt > 0 && prepareAt > prefsAt, 'per-vin 配置必须先于 BLE 准备');
  // 组件快照必须抢在云端切车之前作废旧车：反过来会把新车刚拉回的读数抹成「—」。
  const persistAt = app.indexOf('await persistSelectedVin(uid, next.vin)');
  const snapshotAt = app.indexOf('await publishVehicleSwitch(next)');
  const cloudSwitchAt = app.indexOf('await carLink.switchVehicle(next.vin, uid)');
  assert.ok(persistAt > 0 && snapshotAt > persistAt, '先持久化，再清旧车组件快照');
  assert.ok(cloudSwitchAt > snapshotAt, '旧车快照必须早于云端切车作废');
  // 旧全局键迁移必须抢在网络 IO 之前（否则用户先切到 B 车，旧键就被 B 车继承）。
  const migrateAt = app.indexOf('await migrateLegacyProximityPrefs(selected.vin)');
  const switchCallAt = app.indexOf("await switchToVehicle(selected, uid, 'init', list)");
  assert.ok(migrateAt > 0 && switchCallAt > migrateAt, '迁移必须先于切车（含云端建连）');
  // 非 DF 车型在设置页必须只读。
  assert.match(app, /bleSupported=\{isP5BleV2Vehicle\(vehicle\)\}/);
});

test('App no longer hardcodes the first vehicle anywhere', () => {
  const app = read('App.tsx');
  assert.ok(!/vehicles\?\.\s*\[0\]/.test(app), 'App.tsx 仍硬编码 vehicles[0]');
  assert.ok(!/data\?\.vehicles\?\.\[0\]/.test(app));
});

test('widget bridge selects the same vehicle as the App', () => {
  const bridge = read('src/core/widget-bridge.ts');
  assert.match(bridge, /selectVehicle\(data\?\.vehicles, preferred\)/);
  assert.match(bridge, /readSelectedVin\(uid\)/);
  assert.ok(!/vehicles\?\.\s*\[0\]/.test(bridge), '组件侧仍硬编码 vehicles[0]');
  assert.match(bridge, /export async function publishVehicleSwitch/);
  assert.match(bridge, /export function invalidateVehicleCache/);
});

test('top bar entry only appears for multi-vehicle accounts', () => {
  const app = read('App.tsx');
  const components = read('src/ui/components.tsx');
  assert.match(app, /const switchable = vehicles\.length > 1/);
  assert.match(app, /onPressVehicle=\{switchable \? \(\) => openVehiclePicker\('topbar'\) : null\}/);
  assert.match(components, /onPressVehicle\?: \(\(\) => void\) \| null/);
  // 单车路径渲染的是纯文本（不是不可点的 Pressable）。
  assert.match(components, /\{onPressVehicle \? \(\s*<Pressable/);
});

test('settings page has a switch entry and the diagnostic log block', () => {
  const settings = read('src/ui/screens/Settings.tsx');
  assert.match(settings, /02 \/\/ 车辆档案/);
  assert.match(settings, /vehicles\.length > 1/);
  assert.match(settings, /去切换/);
  // 切车行只在左侧写「当前共 N 辆车」，右侧不再重复车数。
  assert.ok(!settings.includes('切换车辆（共'), '右侧仍然重复了车数');
  assert.match(settings, /03 \/\/ 诊断与日志/);
  assert.match(settings, /分享诊断日志/);
  assert.match(settings, /保存到下载目录/);
  assert.match(settings, /清空日志/);
  assert.match(settings, /DIAGNOSTIC_PRIVACY_NOTE/);
  assert.match(settings, /详细判距日志/);
});

test('mqtt downlink filters by vin before it can touch any state', () => {
  const car = read('src/core/car.ts');
  const decideAt = car.indexOf('decideDownlinkVin(msg?.vin, this.runtime.vin)');
  const mergeAt = car.indexOf('mergeStatus(this.runtime.lastStatus, content as VehicleStatus)');
  const notifyAt = car.indexOf('for (const fn of this.statusListeners) fn(status)');
  assert.ok(decideAt > 0, '下行必须做 vin 判定');
  assert.ok(mergeAt > decideAt && notifyAt > decideAt, 'vin 判定必须早于合并与通知');
  // 异车消息要在合并之前被 return 掉。
  const earlyReturn = car.indexOf('if (!vinDecision.accept)');
  assert.ok(earlyReturn > decideAt && earlyReturn < mergeAt, '异车消息未被及早丢弃');
  assert.match(car, /downlinkLogLine\(redactor/);
});

test('switch clears the probed runtime through the shared pure helpers', () => {
  const car = read('src/core/car.ts');
  assert.match(car, /resetForSwitch\(this\.runtime, target, String\(uid\)\)/);
  assert.match(car, /resetForDisconnect\(this\.runtime\)/);
  assert.match(car, /this\.failAllPending\('已切换车辆'\)/);
  // 代次令牌化：在途回调落地前必须自检。
  assert.match(car, /isStale\(this\.runtime, gen\)/);
  assert.match(car, /gen === this\.runtime\.generation/);
});

test('ble switch clears every per-vehicle runtime value before preparing the next car', () => {
  const ble = read('src/core/ble.ts');
  const switchFn = ble.slice(ble.indexOf('async function switchVehicle(vehicle: Vehicle | null)'));
  for (const marker of [
    'operationAbort?.abort(',
    'holdTarget = undefined',
    'proximityTracker = new ProximityTracker()',
    'calibration = null',
    'suppression = DEFAULT_SUPPRESSION',
    'vehicleMoving = null',
    'vehicleNotInPark = null',
    'vehicleSeated = null',
    'vehicleLocked = null',
    'inCarLockState = INITIAL_IN_CAR_LOCK_STATE',
    'await link.release()',
    'stopProximityScan',
  ]) {
    assert.ok(switchFn.includes(marker), `switchVehicle 漏清：${marker}`);
  }
  assert.match(ble, /switchVehicle,\n  executePreparedV2/);
  // 旧车准备流程落地后必须自废。
  assert.match(ble, /vehicleGen !== vehicleGeneration/);
  // 扫描链路除了代次，还要校验目标仍是当前车、开关还开着。
  assert.match(ble, /function scanChainStale/);
  assert.match(ble, /proximityMac !== mac\.toUpperCase\(\)/);
  // 云端兜底要带发起时那辆车。
  assert.match(ble, /await cloudLock\(vin\)/);
  assert.ok(!ble.includes('const ok = await cloudLock();'), '云端兜底缺 expectedVin');
});

test('Android exports logs to Downloads via MediaStore and shares through FileProvider', () => {
  const module = readFileSync(
    join(APP, 'android/app/src/main/java/com/logiconsole/xpcarinfo/bridge/XpengBleModule.kt'),
    'utf8',
  );
  assert.match(module, /MediaStore\.Downloads\.EXTERNAL_CONTENT_URI/);
  assert.match(module, /RELATIVE_PATH, Environment\.DIRECTORY_DOWNLOADS/);
  assert.match(module, /Build\.VERSION\.SDK_INT >= Build\.VERSION_CODES\.Q/);
  assert.match(module, /Intent\.ACTION_SEND/);
  assert.match(module, /Intent\.createChooser\(send, "分享诊断日志"\)/);
  // Android 10+ 的分享必须同时给 URI 权限与 clipData，且只在主线程 startActivity。
  assert.match(module, /ClipData\.newRawUri/);
  assert.match(module, /FLAG_GRANT_READ_URI_PERMISSION/);
  assert.match(module, /handler\.post \{/);
  assert.match(module, /FileProvider\.getUriForFile\(ctx, "\$\{ctx\.packageName\}\.diag", file\)/);
  assert.match(module, /xpcarinfo-diag-\$stamp\.log/);
  assert.match(module, /@ReactMethod fun shareLog\(headerText: String, p: Promise\)/);
  // 日志最大 16 MB，导出不能在主线程做。
  assert.match(module, /private val ioExecutor = Executors\.newSingleThreadExecutor\(\)/);

  const manifest = readFileSync(join(APP, 'android/app/src/main/AndroidManifest.xml'), 'utf8');
  assert.match(manifest, /android:authorities="\$\{applicationId\}\.diag"/);
  // 两个 FileProvider 必须是两个不同类：同名声明会让授权查找落到另一条 authorities 上。
  assert.match(manifest, /android:name="\.bridge\.DiagFileProvider"/);
  assert.match(manifest, /android:name="androidx\.core\.content\.FileProvider"/);
  assert.match(manifest, /android:exported="false"[\s\S]{0,200}android:resource="@xml\/file_paths"/);

  const paths = join(APP, 'android/app/src/main/res/xml/file_paths.xml');
  assert.ok(existsSync(paths), 'file_paths.xml 缺失，分享会拿到不可读的 uri');
  assert.match(readFileSync(paths, 'utf8'), /<cache-path name="diag" path="logs\/" \/>/);
});

test('exported logs are scrubbed line by line, and raw frames / MACs never reach the file', () => {
  const log = readFileSync(
    join(APP, 'android/app/src/main/java/com/logiconsole/xpcarinfo/bridge/XpengLog.kt'),
    'utf8',
  );
  // 导出与分享都必须逐行过原生脱敏器：历史文件里可能还留着旧版本写的明文。
  assert.match(log, /LogScrubber\.scrubStream/);
  assert.ok(!log.includes('copyTo(out)'), '仍在原样 copyTo 导出日志');
  // 写 / 滚 / 删 / 读快照共用一把锁；清空要删完再回调。
  assert.match(log, /synchronized\(fileLock\)/);
  assert.match(log, /fun clear\(onDone: \(\) -> Unit\)/);
  assert.match(log, /ThreadLocal<SimpleDateFormat>/);

  const module = readFileSync(
    join(APP, 'android/app/src/main/java/com/logiconsole/xpcarinfo/bridge/XpengBleModule.kt'),
    'utf8',
  );
  const scrubber = readFileSync(
    join(APP, 'android/app/src/main/java/com/logiconsole/xpcarinfo/bridge/LogScrubber.kt'),
    'utf8',
  );
  // 源头减敏：BLE 原始帧与明文 MAC 一个字都不许写进 XpengLog。
  assert.ok(!module.includes('"rx ${value.size}B ${value.joinToString'), 'rx 原始帧仍在写日志');
  assert.ok(!module.includes('"tx ${bytes.size}B $hex"'), 'tx 原始帧仍在写日志');
  assert.ok(!/mac=\$(mac|was|m|proximityMac)\b/.test(module), '日志里仍有明文 MAC');
  assert.match(module, /mac=\$\{LogScrubber\.macHash\(/);
  // 脱敏器自身必须覆盖任务要求的那几类形状（细节由 Kotlin JVM 单测逐条断言）。
  for (const shape of [
    /set-cookie/i,
    /eyJ/,
    /Bearer/,
    /\[A-HJ-NPR-Z0-9\]\{17\}/i,
    /\(\?:\[0-9A-Fa-f\]\{2\}\[:-\]\)\{5\}/,
    /camera_live_url/,
    /xp-uid/,
    /SecureRandom/,
    /SHA-256/,
  ]) {
    assert.ok(shape.test(scrubber), `LogScrubber 缺少规则：${shape}`);
  }
  // 清空必须等原生删完再 resolve；分享前清掉旧临时文件。
  assert.match(module, /XpengLog\.clear \{ p\.resolve\(null\) \}/);
  assert.match(module, /pruneSharedLogs/);
});

test('native log facade is wired to the three BLE module methods', () => {
  const native = read('src/core/native.ts');
  assert.match(native, /logInfo\(\): Promise<\{ path\?: string \| null; bytes\?: number \}>/);
  assert.match(native, /exportLog\(headerText: string\): Promise<string>/);
  assert.match(native, /shareLog\(headerText: string\): Promise<string>/);
  assert.match(native, /clearLog\(\)/);
  assert.match(native, /function requireLogBridge/);
  // 选中 vin 的读写能力也在这个门面里（键名 vehicle.selectedVin.<uid>）。
  assert.match(native, /export async function readSelectedVin/);
  assert.match(native, /export async function writeSelectedVin/);
  assert.match(native, /export \{ StorageKey, selectedVinKey \}/);
});
test('cloud lock re-checks expected vin after the resume await', () => {
  const app = read('App.tsx');
  const resumeAt = app.indexOf('await carLink.resume().catch(() => {})');
  const recheckAt = app.indexOf('cloud lock abandoned after resume');
  const sendAt = app.indexOf('const r = await carLink.send(def)');
  assert.ok(resumeAt > 0, '云端闭锁补连入口不见了');
  // 补连成功前用户可能已切车：下发前必须再比一次当前车。
  assert.ok(recheckAt > resumeAt && sendAt > recheckAt, '补连后到下发前必须二次复检 expectedVin');
});

test('rollbackStaleScan checks the superseder before clearing scanRunning', () => {
  const ble = read('src/core/ble.ts');
  const start = ble.indexOf('async function rollbackStaleScan');
  assert.ok(start > 0, 'rollbackStaleScan 不见了');
  const block = ble.slice(start, start + 500);
  const supersededAt = block.indexOf('if (superseded) return;');
  const scanFalseAt = block.indexOf('scanRunning = false;');
  assert.ok(supersededAt > 0 && scanFalseAt > supersededAt, '接管时绝不能抹掉新车刚置上的 scanRunning');
});

test('scan startup reclaims scanStarting by a monotonic run counter', () => {
  const ble = read('src/core/ble.ts');
  assert.match(ble, /let scanStartRun = 0;/);
  assert.match(ble, /const run = \+\+scanStartRun;/);
  assert.match(ble, /if \(scanStartRun === run\) scanStarting = false;/);
});

test('releaseLinkIfSuppressed and setForeground abort on a stale vehicle chain after each await', () => {
  const ble = read('src/core/ble.ts');
  const relStart = ble.indexOf('async function releaseLinkIfSuppressed');
  const relBlock = ble.slice(relStart, ble.indexOf('async function setForeground'));
  assert.match(relBlock, /const vehicleGen = vehicleGeneration;/);
  assert.match(relBlock, /const accountGen = accountGeneration;/);
  // isSuppressed 之后必须立即自检代次，过期就不 release / 改通知 / 排定时器。
  assert.match(relBlock, /const suppressed = await isSuppressed\(\);\s*if \(vehicleChainStale\(vehicleGen, accountGen\)\) return;/);

  const sfStart = ble.indexOf('async function setForeground');
  const sfBlock = ble.slice(sfStart, sfStart + 4000);
  assert.match(sfBlock, /const vehicleGen = vehicleGeneration;/);
  assert.match(sfBlock, /const accountGen = accountGeneration;/);
  assert.match(sfBlock, /const suppressedNow = await isSuppressed\(\);\s*if \(vehicleChainStale\(vehicleGen, accountGen\)\) return;/);
});

test('onLinkEstablished ignores late events from a non-current target', () => {
  const ble = read('src/core/ble.ts');
  const start = ble.indexOf('async function onLinkEstablished');
  const block = ble.slice(start, start + 900);
  assert.match(block, /activeTargets/);
  assert.match(block, /activeTargets\.has\(target\)/);
});

test('proximity busy lock is reclaimed by a monotonic run counter', () => {
  const ble = read('src/core/ble.ts');
  assert.match(ble, /let proximityRun = 0;/);
  assert.match(ble, /const run = \+\+proximityRun;/);
  assert.match(ble, /if \(proximityRun === run\) proximityBusy = false;/);
});

test('non-DF vehicles grey out recalibrate and suppression actions too', () => {
  const settings = read('src/ui/screens/Settings.tsx');
  // 主开关 + 重新标定 + 设置例外 三处都要按 !bleSupported 置灰。
  const disabledCount = (settings.match(/disabled=\{!bleSupported\}/g) ?? []).length;
  assert.ok(disabledCount >= 3, '非 DF 车型时重新标定/设置例外应与主开关一并置灰');
});
