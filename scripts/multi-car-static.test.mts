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
  // 冷启动总开关用「未知」占位（null），避免 false 短闪；切车按能力+总开关喂近场。
  assert.match(app, /useState<boolean \| null>\(null\)/);
  assert.match(app, /proximityAutoUnlockSupported\(next\.vehicleTypeCode\) && effectiveBleEnabled\(next\)/);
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
  assert.match(settings, />车辆档案</);
  assert.match(settings, /vehicles\.length > 1/);
  assert.match(settings, /去切换/);
  // 切车行只在左侧写「当前共 N 辆车」，右侧不再重复车数。
  assert.ok(!settings.includes('切换车辆（共'), '右侧仍然重复了车数');
  assert.match(settings, /诊断与车型体检/);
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

test('downlink reject reason：msg/desc/error_message 透传，无原因时文案不变', () => {
  const car = read('src/core/car.ts');
  // 原因字段由协议纯函数统一取（msg → desc → error_message）并脱敏+截断。
  assert.ok(car.includes('downlinkReasonText(redactor, content)'), '下行回执未透传失败原因');
  // 整包 msg_content 仍原样带出（字段一个不丢），只有无原因时文案停在原样。
  assert.ok(car.includes('echo: content'));
  assert.ok(
    car.includes("`车辆返回 ${code}${reason ? `：${reason}` : ''}`"),
    '有原因时的错误文案与「无原因保持原样」拼接不符',
  );
  // `code === undefined` 判成功的分支不得被本改动碰到。
  assert.ok(car.includes('ok: code === 200 || code === undefined'));
  assert.ok(!car.includes('ok: code === 200 || code === undefined || reason'), '成功分支被改写');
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
  assert.match(ble, /await cloudLock\(vin, \(\) => assertProximitySafeNow\(/);
  assert.ok(!ble.includes('const ok = await cloudLock();'), '云端兜底缺 expectedVin 与本次守卫');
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

test('近场开关按 proximityAutoUnlockSupported 判置灰，总开关同源 effectiveBleEnabled', () => {
  const settings = read('src/ui/screens/Settings.tsx');
  // Issue #12 起：近场置灰按“车型是否开放近场（proximityAutoUnlockSupported）且总开关开启”
  // 判定，G3i/DG 应可开，不再是旧的“非 P5 一律置灰”。
  assert.match(settings, /proximityAutoUnlockSupported/);
  assert.match(settings, /const proximityOpen = proximityAutoUnlockSupported\(typeCode\);/);
  assert.match(settings, /const nearFieldDisabled = !proximityOpen \|\| !bleKeyEnabled;/);
  const disabledCount = (settings.match(/disabled=\{nearFieldDisabled\}/g) ?? []).length;
  assert.ok(disabledCount >= 3, '近场开关/重新标定/设置例外都应随 nearFieldDisabled 置灰');
  assert.ok(!settings.includes('disabled={!bleSupported}'), 'Settings 不应再用 bleSupported 决定近场置灰');

  // App 传入的总开关值与 onBleKeyChange 必须与 effectiveBleEnabled/setBleKeyEnabled 同源。
  const app = read('App.tsx');
  assert.match(app, /import \{ bleLink, effectiveBleEnabled, setBleKeyEnabled/);
  assert.match(app, /bleKeyEnabled=\{bleKeyEnabled\}/);
  assert.match(app, /onBleKeyChange=\{changeBleKey\}/);
  assert.match(app, /setBleKeyEnabledState\(effectiveBleEnabled\(next\)\)/);
  assert.match(app, /setBleKeyEnabled\(vin, on\)/);
});

test('全仓仅以 effectiveBleEnabled/bleV2Supported 表示“是否支持蓝牙”', () => {
  // 本期已把 isP5BleV2Vehicle 收窄为“仅 P5”；功能门禁不得再拿它当蓝牙支持判据。
  for (const f of ['src/core/ble.ts', 'src/core/widget-bridge.ts', 'src/ui/screens/Control.tsx', 'App.tsx']) {
    const src = read(f);
    assert.ok(!src.includes('isP5BleV2Vehicle'), `${f} 仍把 isP5BleV2Vehicle 当蓝牙支持门用`);
  }
  const routing = readFileSync(join(ROOT, 'packages/protocol/src/ble-v2-routing.ts'), 'utf8');
  assert.ok(!routing.includes('isP5BleV2Vehicle'), '路由仍用 isP5BleV2Vehicle 判蓝牙');
  assert.match(routing, /effectiveBleEnabled/);
  assert.match(routing, /bleFindCarViaBle/);
  // 桌面组件不再自行判尾门路由：tailgateOpen 在 executeWidgetCommand 开头直接拒绝
  // （needs-confirm），由原生拉起 App 走确认抽屉；尾门门禁统一在 Control / BodySecuritySheet。
  const widget = read('src/core/widget-bridge.ts');
  const execStart = widget.indexOf('async function executeWidgetCommand(');
  const execBlock = widget.slice(execStart, widget.indexOf('async function resolveCommand('));
  assert.match(execBlock, /if \(id === 'tailgateOpen'\)/);
  assert.match(execBlock, /detail: 'needs-confirm'/);
  assert.ok(!widget.includes('bleTrunkSupported'), '组件侧仍在自行判尾门能力');
  // ble.ts 的 autoPrepareV2 / switchVehicle 也读同一门，不再按 isP5 判。
  const ble = read('src/core/ble.ts');
  assert.match(ble, /import \{ BleV2ContextService, effectiveBleEnabled/);
  assert.match(ble, /if \(!effectiveBleEnabled\(vehicle\)\) return;/);
});

test('summon.ts 有车型硬门禁（仅 P5）且落脱敏诊断', () => {
  const summon = read('src/core/summon.ts');
  assert.match(summon, /straightSummonSupported/);
  assert.match(summon, /summon\.blocked typeCode=/);
  assert.match(summon, /assertSummonSupported\(\);/);
  // Control 召唤入口按 straightSummonSupported 隐藏（不是 disabled）。
  const control = read('src/ui/screens/Control.tsx');
  assert.match(control, /straightSummonSupported/);
  assert.match(control, /\{summonSupported \? \(/);
  // App 的 onSummon 接线处同步加判据（避免 sheet 被其它路径打开）。
  const app = read('App.tsx');
  assert.match(app, /straightSummonSupported\(vehicle\.vehicleTypeCode\)/);
});

test('尾门入口（车身页 + 桌面组件）走 bleTrunkSupported + effectiveBleEnabled，不再按 DF 挡', () => {
  // Issue #12：电动尾门对 6 款二代车型全员默认可用；只有“车型不支持 / 总开关关闭 /
  // 未连蓝牙”三种原因才置灰。车身页不得再以 isP5BleV2Vehicle（仅 P5）判尾门。
  const body = read('src/ui/screens/BodySecuritySheet.tsx');
  assert.ok(!body.includes('isP5BleV2Vehicle'), '车身页仍用 isP5BleV2Vehicle 判尾门');
  assert.match(body, /import \{[^}]*\bbleTrunkSupported\b[^}]*\} from '@xpeng\/protocol\/src\/vehicle-capability'/);
  assert.match(body, /import \{ resolveCloudCapabilities, type CloudCapabilities \} from '@xpeng\/protocol\/src\/cloud-capability'/);
  // 尾门门禁 = 蓝牙能力(二代) 或 云端 mqttTrunk 任一；DF(P5) 的 mqttTrunk 能力表恒 false，仍仅 BLE。
  assert.match(body, /const trunkBleCapable = bleTrunkSupported\(judgeCode\);/);
  assert.match(body, /const trunkSupported = trunkBleCapable \|\| caps\.mqttTrunk;/);
  // P1-2：尾门总开关值改由 App 传入，不再在读 render 时直读模块全局。
  assert.ok(!body.includes('effectiveBleEnabled'), '车身页仍在直读 effectiveBleEnabled 模块全局');
  assert.match(body, /const trunkBleEnabled = bleKeyEnabled !== false;/);
  // P1-1：理论车型不常驻，尾门用「连接或材料就绪」触发单次按需建连。
  assert.match(body, /const bleLinkReady = bleConnected \|\| bleContextReady;/);
  assert.match(body, /const trunkLinkReady = bleLinkReady;/);
  // 仅无云端通道（!caps.mqttTrunk）时才附加蓝牙门禁；云端兜底车型蓝牙关/未就绪不置灰。
  assert.match(
    body,
    /const trunkBlocked =\s*!trunkSupported \|\| \(!caps\.mqttTrunk && trunkBleCapable && \(!trunkBleEnabled \|\| !trunkLinkReady\)\);/,
  );
  // 三种原因文案：车型不支持 > 开关关闭 > 未连接。
  assert.match(body, /当前车型不支持电动尾门/);
  assert.match(body, /蓝牙钥匙已关闭/);
  assert.match(body, /需蓝牙连接/);
  assert.ok(!body.includes('仅 DF 车型'), '车身页仍有「仅 DF 车型」旧文案');

  // 桌面组件尾门：在解析前直接拒绝（needs-confirm），由原生拉起 App 走确认抽屉；
  // resolveCommand 不再保留被拦截遮蔽的 tailgateOpen 死分支（W6 删除）。
  const widget = read('src/core/widget-bridge.ts');
  const execStart = widget.indexOf('async function executeWidgetCommand(');
  const resolveStart = widget.indexOf('async function resolveCommand(');
  const resolveEnd = widget.indexOf('async function statusForDirection(');
  assert.ok(execStart > 0 && resolveStart > execStart, 'widget-bridge 结构变了');
  assert.ok(resolveEnd > resolveStart, 'resolveCommand 边界变了');
  const execBlock = widget.slice(execStart, resolveStart);
  const rejectAt = execBlock.indexOf("if (id === 'tailgateOpen')");
  const resolveCallAt = execBlock.indexOf('const resolved = await resolveCommand(');
  assert.ok(rejectAt > 0, 'executeWidgetCommand 缺 tailgateOpen 前置拒绝');
  assert.ok(resolveCallAt > rejectAt, 'tailgateOpen 拒绝必须在 resolveCommand 之前');
  assert.match(execBlock, /detail: 'needs-confirm'/, 'tailgateOpen 拒绝未标明 needs-confirm');
  assert.ok(
    !widget.slice(resolveStart, resolveEnd).includes("case 'tailgateOpen'"),
    'resolveCommand 仍含被拦截遮蔽的 tailgateOpen 死分支',
  );
});

test('车控页能力判定用 judgeCode（可覆盖），真实下发仍用 vehicle', () => {
  const control = read('src/ui/screens/Control.tsx');
  const body = read('src/ui/screens/BodySecuritySheet.tsx');
  // 两个组件都接只读判定覆盖入参，且判定用 judgeCode。
  assert.match(control, /capabilityTypeCodeOverride\?: string \| null;/);
  assert.match(body, /capabilityTypeCodeOverride\?: string \| null;/);
  assert.match(control, /const judgeCode = capabilityTypeCodeOverride \?\? vehicle\.vehicleTypeCode;/);
  assert.match(body, /const judgeCode = capabilityTypeCodeOverride \?\? vehicle\.vehicleTypeCode;/);
  // 召唤入口可见性与尾门判定都走 judgeCode，能力判据仍来自纯函数。
  assert.match(control, /straightSummonSupported\(judgeCode\)/);
  assert.match(control, /bleTrunkSupported\(judgeCode\)/);
  assert.match(body, /bleTrunkSupported\(judgeCode\)/);
  // P1-2：总开关值来自 prop（bleKeyEnabled），不再在判定表达式里读模块全局。
  assert.match(body, /const trunkBleEnabled = bleKeyEnabled !== false;/);
  // 接线护栏：命令下发路径必须是真实 vehicle，绝不能换成 judgeCode。
  assert.match(control, /useCommandRunner\(vehicle\)/);
  assert.match(body, /useCommandRunner\(vehicle\)/);
  assert.ok(!control.includes('useCommandRunner(judgeCode)'), 'Control 的 runner 被换成 judgeCode，会按模拟车型下发');
  assert.ok(!body.includes('useCommandRunner(judgeCode)'), 'BodySecuritySheet 的 runner 被换成 judgeCode，会按模拟车型下发');
  // 真正的下发在 command-runner：sendVehicleCommand/executePreparedV2 实参仍含 vehicle。
  const runner = read('src/ui/command-runner.ts');
  assert.match(runner, /sendVehicleCommand\(vehicle, def/);
  assert.match(runner, /executePreparedV2: \(vin, code\) => bleLink\.executePreparedV2\(vin, code\)/);
  assert.ok(!runner.includes('judgeCode'), 'command-runner 不应出现 judgeCode');
  // App 只用已算好的 typeOverride 传这个覆盖，不引入第二套判定。
  const app = read('App.tsx');
  assert.match(app, /<ControlScreen[\s\S]{0,220}?capabilityTypeCodeOverride=\{typeOverride\}/);
  assert.match(app, /<BodySecuritySheet[\s\S]{0,220}?capabilityTypeCodeOverride=\{typeOverride\}/);
});

// ── F1：独立审查 P0/P1/P2 的静态接线门禁 ──
//
// P0 都是「绕过总开关 / 复活连接」类缺陷，纯逻辑单测覆盖不到，只能把这些关键接线
// 钉死在源码上。删掉对应修复后，下面每条断言都会红。

test('P0-1 关闭总开关后 disableBleRuntime 作废代次并清常驻目标，setForeground(true) 有总开关门', () => {
  const ble = read('src/core/ble.ts');
  const start = ble.indexOf('async function disableBleRuntime');
  assert.ok(start > 0, 'disableBleRuntime 不见了');
  const body = ble.slice(start, ble.indexOf('export async function setBleKeyEnabled'));
  assert.match(body, /vehicleGeneration \+= 1;/);
  assert.match(body, /holdTarget = undefined;/);
  assert.match(body, /setContextState\(\{ kind: 'idle' \}\);/);
  // setForeground(true) 在 holdLink 前必须有总开关硬门；删掉后切后台再回前台会复活保活服务与 GATT。
  const sf = ble.indexOf('async function setForeground');
  const sfBody = ble.slice(sf, sf + 6000);
  assert.match(
    sfBody,
    /if \(currentVehicleTypeCode && !effectiveBleEnabled\(\{ vehicleTypeCode: currentVehicleTypeCode \}\)\) return;/,
  );
});

test('P0-2 组件/手表冷启动先同步本车总开关再 resolveCommand', () => {
  const ble = read('src/core/ble.ts');
  assert.match(ble, /async function syncVehicleBleFlag\(vehicle: Vehicle\): Promise<void> \{/);
  assert.match(ble, /setBleKeyEnabledFlag\(await readBleKeyFlag\(vehicle\.vin\)\);/);
  // 手表网关复用 runWidgetCommand，同一处接线即自动覆盖。
  const widget = read('src/core/widget-bridge.ts');
  const syncAt = widget.indexOf('await bleLink.syncVehicleBleFlag(vehicle)');
  const resolveAt = widget.indexOf('const resolved = await resolveCommand(');
  assert.ok(syncAt > 0, 'widget-bridge 未调用 syncVehicleBleFlag');
  assert.ok(resolveAt > syncAt, 'syncVehicleBleFlag 必须在 resolveCommand 之前');
});

test('P0-3 切车与 setProximityEnabled 都按能力+总开关硬校验', () => {
  const app = read('App.tsx');
  assert.match(
    app,
    /const allowProximity = proximityAutoUnlockSupported\(next\.vehicleTypeCode\) && effectiveBleEnabled\(next\);/,
  );
  assert.match(app, /await bleLink\.setProximityEnabled\(allowProximity && prefs\.autoUnlock\)/);
  const ble = read('src/core/ble.ts');
  const start = ble.indexOf('async function setProximityEnabled');
  const block = ble.slice(start, start + 800);
  assert.match(
    block,
    /if \(!proximityAutoUnlockSupported\(typeCode\) \|\| !effectiveBleEnabled\(\{ vehicleTypeCode: typeCode \}\)\) return;/,
  );
});

test('P1-1 仅 verified 在准备阶段常驻；理论车型单次按需连接', () => {
  const ble = read('src/core/ble.ts');
  assert.match(ble, /const holdEligible = bleTier\(currentVehicleTypeCode \?\? ''\) === 'verified';/);
  assert.match(ble, /if \(holdEligible && shouldHoldLinkAfterPrepare/);
  // 事件执行侧：材料就绪即允许触发（理论车型不常驻也能单次建连）。
  const runner = read('src/ui/command-runner.ts');
  assert.match(runner, /bleLink\.contextState\.kind !== 'ready'/);
});

test('P1-2 setBleKeyEnabled 先同步单一门再写存储', () => {
  const ble = read('src/core/ble.ts');
  const start = ble.indexOf('export async function setBleKeyEnabled');
  const block = ble.slice(start, start + 500);
  const flagAt = block.indexOf('setBleKeyEnabledFlag(value);');
  const storeAt = block.indexOf('native.storageSet(');
  assert.ok(flagAt > 0 && storeAt > flagAt, '必须先同步 setBleKeyEnabledFlag 再写存储');
});

test('P1-4 详细日志按 tier 派生且 verified 联动原生诊断（不再硬编码 DF）', () => {
  const ble = read('src/core/ble.ts');
  const verboseLine = ble.match(/const verbose = tier[\s\S]{0,120}?;/);
  assert.ok(verboseLine, '缺少 verbose 派生');
  assert.ok(!/(['"])DF\1/.test(verboseLine![0]), 'verbose 仍硬编码 DF');
  assert.match(ble, /setVerboseLog\(enabled: boolean\) \{[\s\S]{0,200}?setDiagDetail\(enabled\)/);
});

test('P2-2 exitSummon 有车型防御', () => {
  const summon = read('src/core/summon.ts');
  const start = summon.indexOf('export async function exitSummon');
  const block = summon.slice(start, start + 400);
  assert.match(block, /if \(!straightSummonSupported\(bleLink\.currentTypeCode\(\) \?\? ''\)\) return;/);
});

test('P2-3 路由先判车型不支持再判总开关', () => {
  const routing = readFileSync(join(ROOT, 'packages/protocol/src/ble-v2-routing.ts'), 'utf8');
  // 尾门四分支：既不支持蓝牙也不支持云端时必须在任何总开关判断之前明确拒绝。
  const unsupportedAt = routing.indexOf('if (!bleSupported && !mqttTrunk)');
  const disabledAt = routing.indexOf('if (!effectiveBleEnabled(vehicle))');
  assert.ok(unsupportedAt > 0, '路由缺少「车型不支持云端尾门」前置判断');
  assert.ok(disabledAt > unsupportedAt, '车型不支持必须早于总开关判断');
});

// ── F1 第三轮：二轮复核新 P1 的静态门禁 ──

test('新 P1-1 前台复活常驻连接必须过 verified 门禁（理论车型切前后台不占槽）', () => {
  const ble = read('src/core/ble.ts');
  const start = ble.indexOf('async function setForeground');
  assert.ok(start > 0, 'setForeground 不见了');
  const block = ble.slice(start, start + 6000);
  // 非近场分支：verified 门禁必须紧挨在 syncKeepAlive() 之前；删掉后 DG/EF/EA/FA/HA
  // 切一次前后台就会 syncKeepAlive()+holdLink 复活常驻连接与无限退避。
  assert.match(
    block,
    /if \(bleTier\(currentVehicleTypeCode \?\? ''\) !== 'verified'\) return;\s*syncKeepAlive\(\);/,
  );
  const tierAt = block.search(/if \(bleTier\(currentVehicleTypeCode \?\? ''\) !== 'verified'\) return;/);
  const holdAt = block.indexOf('await holdLink(holdTarget.mac)');
  assert.ok(tierAt > 0 && holdAt > tierAt, 'verified 门禁必须在 holdLink(holdTarget) 之前');
});

test('新 P1-2 前台车控缺权限时先申请，再判蓝牙范围（后台不弹窗）', () => {
  const ble = read('src/core/ble.ts');
  const start = ble.indexOf('async function executePreparedV2');
  assert.ok(start > 0, 'executePreparedV2 不见了');
  const block = ble.slice(start, start + 2200);
  const gateAt = block.indexOf('!effectiveBleEnabled({ vehicleTypeCode: currentVehicleTypeCode })');
  const statusAt = block.indexOf('bridge.permissionStatus()');
  const reqAt = block.indexOf('bridge.requestPermissions()');
  const rangeAt = block.indexOf('vehicleInBleRange(context.mac)');
  assert.ok(gateAt >= 0, '缺少总开关门');
  assert.ok(statusAt > gateAt, '权限检查必须在总开关门之后');
  assert.ok(reqAt > statusAt, 'requestPermissions 必须在 permissionStatus 之后');
  assert.ok(rangeAt > reqAt, 'requestPermissions 必须在 vehicleInBleRange 之前');
  // 前台才申请；后台/无界面（appForeground=false）不弹窗。
  assert.match(block, /if \(appForeground\) \{/);
});
