/**
 * 车型体检报告 W2 静态接线断言（Issue #20 · Spec §7.1）。
 *
 * UI 与原生代码在 Node 里加载不了，只能对源码做静态断言。Settings.tsx 侧由 W3 的
 * `health-report-ui-static.test.mts` 负责；本文件守 App/ble/core/原生桥四块：
 *   1) App 接线：采集初始化、切车设活跃车、空态保护早退、复制/分享/外链、调试接缝、props 透传；
 *   2) 禁止路径静态扫描：core 下（除既有合法文件）不得出现写/物料接口字面量；
 *      key-meta-probe.ts 只含 3 个只读白名单路径；
 *   3) ble.ts 全车型 cap（纯查表、unsupported 分支无扫描/连接）+ executeV2 捕获原生环；
 *   4) 原生桥：BleDiagRing 容量 32 / recentBleDiag ≤24 / copyReportToClipboard 逐行 scrub。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const APP = join(ROOT, 'apps/mobile');
const read = (relative: string): string => readFileSync(join(APP, relative), 'utf8');

const FORBIDDEN_PATH_TOKENS = [
  'ble/create',
  'ble/activate',
  'getXpKeyAuthData',
  'getVerifyCode',
  'createKey',
  'deleteKey',
  'shareKey',
  'getAuthData',
  'getEmergencyAuthData',
];

/**
 * 按 `(file, token)` 精确豁免既有合法引用：
 * - `ble.ts`：既有失败原因分类正则里的 `getXpKeyAuthData|getVerifyCode`（错误分类，非请求）；
 * - `remote-start-service.ts`：远程启动既有授权帧通道（不在本次改动范围）；
 * - `ble-v3-transport-types.ts`：Issue #22 R2 唯一允许的只读材料端点 `getAuthData` 的接口声明
 *   （仅类型签名，不是调用；createKey/deleteKey/shareKey/activate/create/getEmergencyAuthData 仍禁）；
 * - `ble-v3-material-service.ts`：WP-B 只读材料服务唯一允许的 `getAuthData` 路径字面量与调用
 *   （只读白名单见 `V3_READONLY_PATHS`；其余写/删/分享/激活/应急接口仍禁）。
 */
const PRE_EXISTING_ALLOWLIST = new Set([
  'ble.ts:getXpKeyAuthData',
  'ble.ts:getVerifyCode',
  'remote-start-service.ts:getXpKeyAuthData',
  'ble-v3-transport-types.ts:getAuthData',
  'ble-v3-material-service.ts:getAuthData',
]);

test('App 接线：采集初始化/切车/后台刷新/清空/登出/复制/分享/外链/调试接缝', () => {
  const app = read('App.tsx');
  assert.match(app, /initHealthSnapshotCapture\(\)/, 'App 缺少 initHealthSnapshotCapture 启动接线');
  assert.match(app, /setActiveVehicle\(next\.vin\)/, '切车未调用 setActiveVehicle');
  assert.match(app, /bleTier\(next\.vehicleTypeCode\) === 'unsupported'/, 'unsupported 车型未判定');
  assert.match(
    app,
    /probeUnsupportedKeyMeta\(next\.vin, next\.vehicleTypeCode, \(p, b\) => sessionStore\.call\(p, b\)\)/,
    'unsupported 车型未接入只读 keyMeta 探测',
  );
  assert.match(app, /flushHealthSnapshot\(\)/, '缺少 flushHealthSnapshot 调用');
  // AppState 切后台强刷。
  const appStateAt = app.indexOf("AppState.addEventListener('change'");
  const appStateBlock = app.slice(appStateAt, appStateAt + 900);
  assert.match(appStateBlock, /flushHealthSnapshot\(\)/, 'AppState 切后台未 flush 体检快照');
  // clearDiagnostics 与登出都清空快照（C2）。
  const clearCount = (app.match(/clearHealthSnapshots\(\)/g) ?? []).length;
  assert.ok(clearCount >= 2, `clearHealthSnapshots 应至少在清空日志与登出两处调用，实际 ${clearCount}`);
  const clearDiagStart = app.indexOf('const clearDiagnostics = useCallback');
  assert.ok(clearDiagStart > 0, 'clearDiagnostics 不见了');
  assert.match(app.slice(clearDiagStart, clearDiagStart + 600), /clearHealthSnapshots\(\)/);

  // 复制/分享/外链/调试接缝。
  assert.match(app, /const copyHealthReport = useCallback/);
  assert.match(app, /const shareHealthReport = useCallback/);
  assert.match(app, /const openCommunityPost = useCallback/);
  assert.match(app, /buildHealthReport\(\{/, 'App 未调用 buildHealthReport');
  assert.match(app, /copyReportToClipboard\(report\)/, 'App 未调用 copyReportToClipboard');
  assert.match(app, /Share\.share\(\{ title: '小鹏友车型体检报告', message: report \}\)/, '分享未走 RN core Share.share');
  assert.match(app, /Linking\.openURL\(`https:\/\/github\.com\/\$\{REPO\}\/issues\/18`\)/, '外链 URL 未由 REPO 派生');
  assert.match(app, /import \{ useUpdater, REPO, type UpdateState \} from '\.\/src\/core\/update';/, 'REPO 未从 update.ts 导入');
  assert.match(read('src/core/update.ts'), /export const REPO = /, 'update.ts 未导出 REPO');
  assert.match(app, /debugAppendTrace\(v\.vin\)/, 'App 调试接缝未调用 debugAppendTrace');
  assert.match(app, /debugApplyTypeCodeOverride\(targetCode\)/, 'App 调试车型切换未调用 debugApplyTypeCodeOverride');
  assert.match(app, /onDebugHealthTrace=\{debugSeamsOn \? debugHealthTrace : undefined\}/, 'onDebugHealthTrace 未按 debugSeams 门控');
  // Demo 初始加载也要设活跃车（否则单车 Demo 采不到快照）。
  const demoSelectedAt = app.indexOf('const selected = selectVehicle(list, null)');
  assert.ok(demoSelectedAt > 0, '找不到 Demo 初始化分支');
  const demoBlock = app.slice(demoSelectedAt, demoSelectedAt + 500);
  assert.match(demoBlock, /setActiveVehicle\(selected\?\.vin \?\? null\)/, 'Demo 初始加载未调用 setActiveVehicle');
  // 清空日志/登出清理报告预览。
  assert.ok((app.match(/setLastReportPreview\(null\)/g) ?? []).length >= 2, 'clearDiagnostics/登出未清 lastReportPreview');

  // 四态文案与空态保护。
  for (const text of [
    '已自动采集云端与蓝牙数据',
    '已自动采集云端数据，下次车旁正常开关一次车门将自动补齐蓝牙记录',
    '已自动采集云端与蓝牙概况',
    '尚未采集到数据，进入车控页等待状态刷新后会自动采集',
    '尚未采集到数据，请先回主车控页等待车辆状态刷新后再试',
  ]) {
    assert.ok(app.includes(text), `App 缺少文案「${text}」`);
  }
  const copyStart = app.indexOf('const copyHealthReport = useCallback');
  const shareStart = app.indexOf('const shareHealthReport = useCallback');
  const openStart = app.indexOf('const openCommunityPost = useCallback');
  assert.ok(copyStart > 0 && shareStart > copyStart && openStart > shareStart, '报告回调顺序异常');
  const copyBody = app.slice(copyStart, shareStart);
  const shareBody = app.slice(shareStart, openStart);
  for (const [name, body, sink] of [
    ['copyHealthReport', copyBody, 'copyReportToClipboard(report)'],
    ['shareHealthReport', shareBody, 'Share.share('],
  ] as const) {
    // !v 早退：未选车时给空态 notice，不写剪贴板/不分享。
    const noVehicleAt = body.indexOf('if (!v) {');
    const noVehicleReturn = body.indexOf('return;', noVehicleAt);
    assert.ok(noVehicleAt > 0, `${name} 缺少 !v 分支`);
    assert.ok(noVehicleReturn > noVehicleAt, `${name} !v 未早退`);
    assert.ok(
      body.slice(noVehicleAt, noVehicleReturn).includes('EMPTY_HEALTH_REPORT_NOTICE'),
      `${name} !v 分支未给空态 notice`,
    );
    // 调用顺序：ensureRemoteCapabilities → flushHealthSnapshot → getHealthHintState。
    const ensureAt = body.indexOf('await ensureRemoteCapabilities();');
    const flushAt = body.indexOf('await flushHealthSnapshot();');
    const hintAt = body.indexOf('getHealthHintState(');
    assert.ok(ensureAt > 0, `${name} 未调用 ensureRemoteCapabilities`);
    assert.ok(flushAt > ensureAt, `${name} 未在 ensureRemoteCapabilities 之后 flushHealthSnapshot`);
    assert.ok(hintAt > flushAt, `${name} 未在 flush 之后调用 getHealthHintState`);
    // none 分支早退。
    const noneAt = body.indexOf("if (hintState === 'none')");
    const noneReturn = body.indexOf('return;', noneAt);
    const sinkAt = body.indexOf(sink);
    assert.ok(noneAt > hintAt, `${name} 缺少 none 分支`);
    assert.ok(noneReturn > noneAt && noneReturn < sinkAt, `${name} 在 none 分支未早退`);
    assert.ok(
      body.slice(noneAt, noneReturn).includes('EMPTY_HEALTH_REPORT_NOTICE'),
      `${name} none 分支未给空态 notice`,
    );
    // 空报告早退：buildHealthReport 结果 !report.trim() 时同样不写剪贴板/不分享。
    const buildAt = body.indexOf('await buildHealthReport({');
    const emptyAt = body.indexOf('if (!report.trim())');
    const emptyReturn = body.indexOf('return;', emptyAt);
    assert.ok(buildAt > 0, `${name} 未调用 buildHealthReport`);
    assert.ok(emptyAt > buildAt, `${name} 缺少空报告早退`);
    assert.ok(emptyReturn > emptyAt && emptyReturn < sinkAt, `${name} 空报告分支未早退`);
    assert.ok(
      body.slice(emptyAt, emptyReturn).includes('EMPTY_HEALTH_REPORT_NOTICE'),
      `${name} 空报告分支未给空态 notice`,
    );
  }

  // props 透传给 SettingsScreen（W3 契约）。
  for (const prop of [
    'reportBusy={reportBusy}',
    'reportHint={reportHint}',
    'onCopyReport={copyHealthReport}',
    'onShareReport={shareHealthReport}',
    'onOpenCommunity={openCommunityPost}',
    'lastReportPreview={debugSeamsOn ? lastReportPreview : null}',
  ]) {
    assert.ok(app.includes(prop), `SettingsScreen 缺少 prop ${prop}`);
  }
});

test('key-meta-probe.ts 只含 3 个只读白名单路径且无禁止字面量', () => {
  const probe = read('src/core/key-meta-probe.ts');
  const paths = new Set(probe.match(/\/digital-key\/[A-Za-z0-9/_-]+/g) ?? []);
  assert.deepEqual(
    [...paths].sort(),
    [
      '/digital-key/v1/key/ble/card-info/own',
      '/digital-key/v1/key/create/check',
      '/digital-key/v2/key/ble/getBleInfo',
    ].sort(),
    'key-meta-probe.ts 只能出现 3 个白名单路径',
  );
  for (const token of FORBIDDEN_PATH_TOKENS) {
    assert.ok(!probe.includes(token), `key-meta-probe.ts 出现禁止字面量「${token}」`);
  }
  assert.ok(!probe.includes('xp-smart-digital-key-boot'), 'key-meta-probe.ts 出现数字钥匙 boot 路径');
  assert.match(probe, /export async function probeKeyMeta\(/, '缺少 probeKeyMeta 导出');
  assert.match(probe, /KEY_META_PATHS/, '缺少 KEY_META_PATHS 白名单常量');
  // P1-2：不得使用固定盐 `keymeta` + 非密码学短哈希；哈希由外部注入。
  assert.ok(!probe.includes('HASH_SALT'), 'key-meta-probe.ts 仍有固定盐');
  assert.ok(!/['"]keymeta['"]/.test(probe), 'key-meta-probe.ts 仍出现固定盐字面量 keymeta');
  assert.ok(!probe.includes('shortHash'), 'key-meta-probe.ts 不应自行 shortHash（须外部注入 hash）');
  assert.match(probe, /hash: KeyMetaHash/, 'probeKeyMeta 未接受注入 hash');
});

test('禁止路径静态扫描：core 下除精确豁免外无写/物料接口字面量，且纳入 App.tsx', () => {
  const coreDir = join(APP, 'src/core');
  const files: string[] = [];
  const walk = (dir: string): void => {
    for (const name of readdirSync(dir)) {
      const full = join(dir, name);
      if (statSync(full).isDirectory()) walk(full);
      else if (name.endsWith('.ts') || name.endsWith('.tsx')) files.push(full);
    }
  };
  walk(coreDir);
  assert.ok(files.length > 10, 'core 目录扫描结果异常');
  const hits: string[] = [];
  const scan = (file: string, relative: string): void => {
    const source = readFileSync(file, 'utf8');
    for (const token of FORBIDDEN_PATH_TOKENS) {
      if (!source.includes(token)) continue;
      if (PRE_EXISTING_ALLOWLIST.has(`${relative}:${token}`)) continue;
      hits.push(`${relative}: ${token}`);
    }
  };
  for (const file of files) {
    const relative = file.slice(coreDir.length + 1);
    scan(file, relative);
  }
  // apps/mobile/App.tsx 纳入同一套禁止路径扫描。
  scan(join(APP, 'App.tsx'), 'App.tsx');
  assert.deepEqual(hits, [], `出现禁止路径字面量：\n${hits.join('\n')}`);
  // 新增的体检相关文件必须在扫描范围内且 0 命中。
  for (const rel of ['health-snapshot.ts', 'health-snapshot-store.ts', 'key-meta-probe.ts']) {
    assert.ok(files.some((f) => f.endsWith(rel)), `${rel} 未被扫描`);
  }
  // 豁免必须精确到 token：ble.ts 只允许既有正则里的两个词，不得被整文件豁免。
  assert.ok(!PRE_EXISTING_ALLOWLIST.has('ble.ts:ble/create'));
  assert.ok(!PRE_EXISTING_ALLOWLIST.has('ble.ts:createKey'));
  assert.ok(!PRE_EXISTING_ALLOWLIST.has('ble-v2-material.ts:getXpKeyAuthData'));
});

test('health-snapshot-store.ts：依赖面与导出契约（不依赖 ble / session / transport）', () => {
  const store = read('src/core/health-snapshot-store.ts');
  for (const dep of ["from './diag.ts'", "from './health-snapshot.ts'", "from './key-meta-probe.ts'", "from './storage-keys.ts'"]) {
    assert.ok(store.includes(dep), `store 缺少依赖 ${dep}`);
  }
  assert.match(store, /require\('\.\/native'\)/, 'store 未惰性依赖 ./native');
  assert.ok(!/from '\.\/ble'/.test(store), 'store 不得 import ble.ts（避免循环依赖）');
  assert.ok(!/from '\.\/session'/.test(store), 'store 不得 import session');
  assert.ok(!store.includes('transport'), 'store 不得引入网络 transport');
  for (const fn of [
    'initHealthSnapshotCapture',
    'setActiveVehicle',
    'captureNativeBleTrace',
    'probeUnsupportedKeyMeta',
    'flushHealthSnapshot',
    'clearHealthSnapshots',
    'getHealthHintState',
    'buildHealthReport',
    'debugAppendTrace',
    'debugApplyTypeCodeOverride',
  ]) {
    assert.match(store, new RegExp(`export (async )?function ${fn}\\(`), `store 缺少导出 ${fn}`);
  }
  assert.match(store, /setDiagLineObserver\(handleDiagLine\)/, 'store 未注册诊断行观察者');
  assert.match(store, /renderHealthReport\(/, 'store 未调用 renderHealthReport');
  assert.match(store, /redactor\.text\(report\)/, 'buildHealthReport 出口未经 diag redactor');
  assert.match(store, /FLUSH_DEBOUNCE_MS = 500/, '去抖窗口应为 500ms');
  assert.match(store, /shortHash\(saltValue, vin\.toLowerCase\(\)\)/, '分桶应使用小写 VIN 哈希');
  assert.match(store, /HEALTH_BUCKET_MAX/, 'LRU 桶上限未接入');
});

test('diag.ts / native.ts / storage-keys.ts 新增接口', () => {
  const diag = read('src/core/diag.ts');
  assert.match(diag, /export function setDiagLineObserver\(/, 'diag 缺少 setDiagLineObserver');
  assert.match(diag, /lineObserver\(text\)/, 'diagLog 未调用行观察者');
  const diagLogStart = diag.indexOf('export function diagLog(line: string)');
  const diagLogBody = diag.slice(diagLogStart, diagLogStart + 420);
  assert.match(diagLogBody, /try \{\s*lineObserver\(text\);\s*\} catch/, '观察者调用未 try/catch 吞异常');

  const native = read('src/core/native.ts');
  assert.match(native, /recentBleDiag\(\): Promise<string\[\]>;/, 'LogNative 缺少 recentBleDiag');
  assert.match(native, /recentBleDiagSince\(seq: number\)/, 'LogNative 缺少 recentBleDiagSince');
  assert.match(native, /clearBleDiag\(\): Promise<null>;/, 'LogNative 缺少 clearBleDiag');
  assert.match(native, /copyReportToClipboard\(text: string\): Promise<number>;/, 'LogNative 缺少 copyReportToClipboard');
  assert.match(native, /export async function recentBleDiag\(\): Promise<string\[\]>/, 'native 缺少 recentBleDiag 导出');
  assert.match(native, /export async function recentBleDiagSince\(/, 'native 缺少 recentBleDiagSince 导出');
  assert.match(native, /export async function clearBleDiag\(\): Promise<void>/, 'native 缺少 clearBleDiag 导出');
  assert.match(native, /export async function copyReportToClipboard\(text: string\): Promise<number>/, 'native 缺少 copyReportToClipboard 导出');

  const keys = read('src/core/storage-keys.ts');
  assert.match(keys, /healthSnapshot: 'diag\.health'/, '缺少 healthSnapshot 键');
  assert.match(keys, /healthSnapshotIndex: 'diag\.health\.index'/, '缺少 healthSnapshotIndex 键');
  assert.match(keys, /healthSnapshotSalt: 'diag\.health\.salt'/, '缺少 healthSnapshotSalt 键');
  assert.match(keys, /export function healthSnapshotKey\(/, '缺少 healthSnapshotKey');
});

test('ble.ts：全车型 cap 纯查表、unsupported 分支无扫描/连接、executeV2 捕获原生环', () => {
  const ble = read('src/core/ble.ts');
  assert.match(ble, /import \{[^}]*bleKeyConfigOf[^}]*\} from '@xpeng\/protocol\/src\/vehicle-capability';/);
  assert.ok(!ble.includes('capabilityOf'), 'ble.ts 仍引用 capabilityOf（cap 应改全车型查表）');
  assert.match(ble, /const cfg = bleKeyConfigOf\(code\);/, 'switchVehicle 未用 bleKeyConfigOf 查表');
  assert.match(ble, /bleKeyVersion: cfg \? cfg\.bleKeyVersion : -1/, '未收录车型应写 -1');
  assert.match(ble, /bleMtu: cfg \? cfg\.bleMtu : -1/, '未收录车型 mtu 应写 -1');
  assert.ok(!/if \(capability\) \{\s*diagBleCapability\(/.test(ble), 'cap 行仍被 capabilityOf 包裹');

  // cap 块只做纯查表与日志，不得出现任何 BLE 动作（扫描/连接/写入）。
  const capStart = ble.indexOf('const cfg = bleKeyConfigOf(code);');
  assert.ok(capStart > 0);
  const capBlock = ble.slice(capStart, ble.indexOf('diagLog(\n    blePrepareLogLine', capStart));
  assert.ok(capBlock.length > 0 && capBlock.length < 900, 'cap 块范围异常');
  assert.ok(
    !/bridge\.|link\.|scan\(|connect\(|write\(|readLinkRssi|startProximityScan/.test(capBlock),
    `cap 块出现 BLE 动作调用：\n${capBlock}`,
  );
  // 既有门禁：unsupported / 明确禁用 → 仍走 effectiveBleEnabled 早退并落“bluetooth disabled”。
  // 1b 后该判定改由纯函数 decideBleSwitchForVehicle 表达（同一 effectiveBleEnabled 输入）。
  assert.match(ble, /if \(decideBleSwitchForVehicle\(\{ hasVehicle: vehicle !== null, typeCode: code, bleEnabled: vehicle \? effectiveBleEnabled\(vehicle\) : false \}\) === 'disable'\) \{\s*diagLog\('ble switched to non-ble-v2 or ble-disabled vehicle, bluetooth disabled'\);\s*\}/);
  assert.match(ble, /async function autoPrepareV2\(vehicle: Vehicle\): Promise<void> \{\s*if \(!effectiveBleEnabled\(vehicle\)\) return;/);

  // executeV2 收尾捕获原生 BLE 环（try/catch 静默）。
  const execStart = ble.indexOf('async function executeV2(options: BleV2CommandOptions)');
  const execEnd = ble.indexOf('/**\n * 钥匙物料就绪后开始持有连接', execStart);
  const execBody = ble.slice(execStart, execEnd);
  assert.match(execBody, /void captureNativeBleTrace\(options\.vin\)/, 'executeV2 收尾未捕获原生 BLE 环');
  assert.match(execBody, /try \{\s*void captureNativeBleTrace\(options\.vin\)\.catch\(\(\) => \{\}\);\s*\} catch/);
});

test('原生桥：logBleDiag 只用于 gatt/auth/msgid，环容量 32，recent ≤24，剪贴板逐行 scrub', () => {
  const moduleSrc = read(
    'android/app/src/main/java/com/logiconsole/xpcarinfo/bridge/XpengBleModule.kt',
  );
  const ringSrc = read(
    'android/app/src/main/java/com/logiconsole/xpcarinfo/bridge/BleDiagRing.kt',
  );
  assert.match(moduleSrc, /private val bleDiagRing = BleDiagRing\(\)/, '缺少原生诊断环实例');
  assert.match(moduleSrc, /private fun logBleDiag\(message: String\) \{\s*XpengLog\.log\("ble", message\)\s*bleDiagRing\.push\(message\)\s*\}/);
  // 环写入只在 logBleDiag 内一处。
  assert.equal((moduleSrc.match(/bleDiagRing\.push\(/g) ?? []).length, 1, '只允许 logBleDiag 写环');
  // 所有 logBleDiag 调用点必须是 gatt / auth / msgid 三类行；rx/tx 帧行绝不入环。
  const calls = [...moduleSrc.matchAll(/logBleDiag\("([^"]*)/g)].map((m) => m[1]);
  assert.ok(calls.length >= 6, `logBleDiag 调用点过少：${calls.length}`);
  for (const message of calls) {
    assert.ok(
      message.startsWith('gatt ') || message.startsWith('auth ') || message.startsWith('msgid '),
      `logBleDiag 被用于非 gatt/auth/msgid 行：${message}`,
    );
    assert.ok(!/^(rx|tx) /.test(message), `rx/tx 帧行入环：${message}`);
  }
  // 帧行仍只走 XpengLog.log，不经过环。
  assert.match(moduleSrc, /XpengLog\.log\("ble", "rx \$\{value\.size\}B \[redacted\]"\)/);
  assert.match(moduleSrc, /XpengLog\.log\("ble", "tx \$\{bytes\.size\}B \[redacted\]"\)/);

  // recentBleDiag：≤24 条 + 逐行 scrubLine；增量接口带游标。
  assert.match(moduleSrc, /@ReactMethod fun recentBleDiag\(p: Promise\)/);
  assert.match(moduleSrc, /bleDiagRing\.snapshot\(BleDiagRing\.RECENT_LIMIT\)\.map \{ LogScrubber\.scrubLine\(it\) \}/);
  assert.match(moduleSrc, /@ReactMethod fun recentBleDiagSince\(seq: Double, p: Promise\)/);
  assert.match(moduleSrc, /bleDiagRing\.snapshotSince\(since, BleDiagRing\.RECENT_LIMIT\)/);
  // clearLog 清空原生环 + 登出/清空接口。
  const clearLogStart = moduleSrc.indexOf('@ReactMethod fun clearLog(p: Promise)');
  assert.match(moduleSrc.slice(clearLogStart, clearLogStart + 300), /bleDiagRing\.clear\(\)/, 'clearLog 未清空原生 BLE 环');
  assert.match(moduleSrc, /@ReactMethod fun clearBleDiag\(p: Promise\)/);
  // copyReportToClipboard：空报告 reject；逐行 scrubLine 后写剪贴板，返回 scrubbed 长度。
  assert.match(moduleSrc, /@ReactMethod fun copyReportToClipboard\(text: String, p: Promise\)/);
  assert.match(moduleSrc, /text\.split\("\\n"\)\.joinToString\("\\n"\) \{ LogScrubber\.scrubLine\(it\) \}/);
  assert.match(moduleSrc, /if \(scrubbed\.isBlank\(\)\) \{\s*p\.reject\("E_CLIPBOARD", "报告内容为空"\)\s*return@post\s*\}/);
  assert.match(moduleSrc, /ClipData\.newPlainText\("小鹏友车型体检报告", scrubbed\)/);
  assert.match(moduleSrc, /p\.resolve\(scrubbed\.length\)/);
  // 既有 exportLog / shareLog / logInfo / clearLog 仍在。
  for (const method of ['exportLog', 'shareLog', 'logInfo', 'clearLog', 'diagnosticHeader']) {
    assert.ok(moduleSrc.includes(method), `原生既有方法 ${method} 不见了`);
  }

  assert.match(ringSrc, /const val DEFAULT_CAPACITY = 32/, '环容量应为 32');
  assert.match(ringSrc, /const val RECENT_LIMIT = 24/, 'recent 上限应为 24');
  assert.match(ringSrc, /fun push\(line: String\)/, 'BleDiagRing 缺 push');
  assert.match(ringSrc, /fun snapshot\(limit: Int = capacity\): List<String>/, 'BleDiagRing 缺 snapshot');
  assert.match(ringSrc, /fun snapshotSince\(sinceSeq: Long, limit: Int = RECENT_LIMIT\): Batch/, 'BleDiagRing 缺 snapshotSince');
  assert.match(ringSrc, /fun clear\(\)/, 'BleDiagRing 缺 clear');
  assert.ok(existsSync(join(APP, 'android/app/src/test/java/com/logiconsole/xpcarinfo/bridge/BleDiagRingTest.kt')));
});

test('demo/无真实会话：ensureRemoteCapabilities 不发起真实网络探测（复制/分享不触发 refreshSession/relogin）', () => {
  const app = read('App.tsx');
  const start = app.indexOf('const ensureRemoteCapabilities = useCallback');
  assert.ok(start > 0, '找不到 ensureRemoteCapabilities');
  const depAt = app.indexOf('}, [probeAndLogRemoteCapabilities', start);
  const body = app.slice(start, depAt > 0 ? depAt : start + 900);
  // 真实网络探测前必须先过 demo 守卫与「无真实会话」守卫。
  const demoGuardAt = body.indexOf('demo?.isDemoActive()');
  const sessionGuardAt = body.indexOf("session.kind !== 'active'");
  const probeAt = body.indexOf('probeAndLogRemoteCapabilities(vin)');
  assert.ok(demoGuardAt > 0, 'ensureRemoteCapabilities 缺少 demo 守卫');
  assert.ok(sessionGuardAt > 0, 'ensureRemoteCapabilities 缺少无真实会话守卫');
  assert.ok(
    probeAt > demoGuardAt && probeAt > sessionGuardAt,
    '真实 probeAndLogRemoteCapabilities 必须排在 demo/无会话守卫之后',
  );
  // 复制/分享都只经 ensureRemoteCapabilities（复用同一守卫），不直接调用真实 sessionStore.call / refreshSession。
  const copyStart = app.indexOf('const copyHealthReport = useCallback');
  const shareStart = app.indexOf('const shareHealthReport = useCallback');
  const openStart = app.indexOf('const openCommunityPost = useCallback');
  assert.ok(copyStart > 0 && shareStart > copyStart && openStart > shareStart, '报告回调顺序异常');
  for (const [name, cb] of [
    ['copyHealthReport', app.slice(copyStart, shareStart)],
    ['shareHealthReport', app.slice(shareStart, openStart)],
  ] as const) {
    assert.ok(cb.includes('await ensureRemoteCapabilities();'), `${name} 应经 ensureRemoteCapabilities`);
    assert.ok(!cb.includes('sessionStore.call'), `${name} 不得直接调用真实 sessionStore.call`);
    assert.ok(!cb.includes('refreshSession'), `${name} 不得直接调用 refreshSession`);
  }
});
