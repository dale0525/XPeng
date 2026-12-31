/**
 * Issue #56：壳层冷启动离线直进主页、失败空态、离线降级提示、会话代次/超时合并与
 * 二级离线门禁的静态接线断言。
 *
 * `App.tsx` / `screens` 依赖 react-native，Node 无法直接加载；这里按仓库既有静态测试
 * 风格对源码做契约断言。widget-bridge.ts 的缓存回退、快照代次与 clearWidgetSnapshot
 * 行为由 `scripts/widget-bridge-offline.test.mts` 行为测试覆盖，本文件只钉 UI 接线。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { UserProfile, Vehicle } from '../packages/protocol/src/vehicles.ts';
import {
  clearVehicleCache,
  readVehicleCache,
  writeVehicleCache,
  type VehicleCacheStorage,
} from '../apps/mobile/src/core/vehicle-cache.ts';
import { SerialCallQueue } from '../apps/mobile/src/core/serial-call-queue.ts';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const APP = join(ROOT, 'apps/mobile');
const read = (relative: string): string => readFileSync(join(APP, relative), 'utf8');

const APP_TSX = read('App.tsx');
const COMPONENTS = read('src/ui/components.tsx');
const CONTROL = read('src/ui/screens/Control.tsx');
const BODY = read('src/ui/screens/BodySecuritySheet.tsx');
const STATUS = read('src/ui/screens/Status.tsx');
const FAILURE_VIEW = read('src/ui/screens/VehicleLoadFailureView.tsx');
const TRANSPORT = read('src/core/transport.ts');

function sliceBetween(source: string, start: string, end: string): string {
  const from = source.indexOf(start);
  assert.ok(from >= 0, `找不到起点：${start}`);
  const to = source.indexOf(end, from);
  assert.ok(to > from, `找不到终点：${end}`);
  return source.slice(from, to);
}

function loadBody(): string {
  return sliceBetween(APP_TSX, 'const loadVehicleAndConnect = useCallback', 'const refreshVehicleFromCloud = useCallback');
}

function refreshBody(): string {
  return sliceBetween(APP_TSX, 'const refreshVehicleFromCloud = useCallback', 'const retryCloudConnection = useCallback');
}

function fetchHelper(): string {
  return sliceBetween(APP_TSX, 'async function fetchVehicleCloud', 'function AppContent');
}

function switchBody(): string {
  return sliceBetween(APP_TSX, 'const switchToVehicle = useCallback', 'const loadVehicleAndConnect = useCallback');
}

test('冷启动离线感知与局部短超时（4–6s），并行拉取共享单一 deadline，且未缩短全局 25s 请求超时', () => {
  assert.match(TRANSPORT, /const REQUEST_TIMEOUT_MS = 25_000;/, '全局 25s 请求超时被改动');
  const timeoutMatch = /const VEHICLE_LOAD_TIMEOUT_MS = (\d+);/.exec(APP_TSX);
  assert.ok(timeoutMatch, '缺少车辆冷启动短超时常量 VEHICLE_LOAD_TIMEOUT_MS');
  const timeoutMs = Number(timeoutMatch[1]);
  assert.ok(timeoutMs >= 4000 && timeoutMs <= 6000, `冷启动短超时应为 4–6s，实际 ${timeoutMs}ms`);

  // 局部 Promise.race：只在 withTimeout 内包住本次请求，不改全局超时。
  const helper = sliceBetween(APP_TSX, 'function withTimeout<T>', 'function errorLogTag');
  assert.match(helper, /Promise\.race\(\[promise, timeout\]\)/);
  assert.match(helper, /clearTimeout\(timer\)/);

  // 共享拉取函数：并行请求 myVehicles + userinfoMask，共享同一个 5s 截止时间。
  const fetch = fetchHelper();
  assert.match(fetch, /const deadline = Date\.now\(\) \+ VEHICLE_LOAD_TIMEOUT_MS;/);
  assert.ok((fetch.match(/Math\.max\(0, deadline - Date\.now\(\)\)/g) ?? []).length >= 1, '缺少剩余超时预算计算');
  assert.ok((fetch.match(/remainingBudget\(\)/g) ?? []).length >= 2, '两个请求都应使用剩余超时预算');
  assert.match(fetch, /Promise\.all\(\[/);
  assert.match(fetch, /'\/biz\/v5\/vehicle\/v2\/myVehicles'/);
  assert.match(fetch, /'\/resource\/app\/v3\/userinfoMask'/);
  assert.ok((fetch.match(/withTimeout\(/g) ?? []).length >= 2, '两个请求都应有局部超时');

  const body = loadBody();
  assert.match(body, /aiConfigStore\.isNetworkAvailable\(\)/, '冷启动未复用原生网络可用性探测');
  assert.match(body, /if \(!online\)/, '离线分支缺失');
  assert.match(body, /await fetchVehicleCloud\(uid/);
  assert.ok(!APP_TSX.includes('REQUEST_TIMEOUT_MS'), 'App.tsx 不应改动/覆盖全局请求超时常量');
});

test('在线成功非空写入缓存；断网/超时/失败/空列表回退 readVehicleCache；冷启动 profile 失败保留既有资料', () => {
  const body = loadBody();
  // 离线 / 失败 / 空列表统一回退缓存。
  assert.match(body, /const cached = await readVehicleCache\(VEHICLE_CACHE_STORAGE, uid\)/);
  assert.match(body, /if \(!cached \|\| cached\.vehicles\.length === 0\) return false;/);
  assert.match(body, /if \(!fetched\.vehiclesOk \|\| list\.length === 0\)/);
  assert.match(body, /if \(!online\) \{[\s\S]{0,200}?fallbackToCache\(\)/);
  assert.match(body, /!fetched\.vehiclesOk \|\| list\.length === 0[\s\S]{0,200}?fallbackToCache\(\)/);
  // 命中缓存：恢复 profile（保住离线 isOwner 权限展示），以 offline 模式直进主页。
  assert.match(body, /if \(cached\.profile\) \{[\s\S]{0,120}?setProfile\(cached\.profile\)/);
  assert.match(body, /switchToVehicle\(selected, uid, 'init', cached\.vehicles, \{ offline: true \}\)/);
  assert.match(body, /setCloudOfflineFlag\(true\)/);
  // 无缓存失败态区分断网/云端不可达，异常兜底也不卡 loading。
  assert.match(body, /failWithoutCache\('offline'\)/);
  assert.match(body, /failWithoutCache\('cloud'\)/);
  assert.match(body, /\} catch \(error\) \{[\s\S]{0,400}?errorLogTag\(error\)[\s\S]{0,300}?failWithoutCache\(failureReason\)/);
  // 在线成功（非空列表）才拉 profile 并 writeVehicleCache 原子落盘。
  const writeAt = body.indexOf('writeVehicleCache(VEHICLE_CACHE_STORAGE, uid, list, nextProfile)');
  const emptyAt = body.indexOf('if (!fetched.vehiclesOk || list.length === 0)');
  assert.ok(emptyAt > 0 && writeAt > emptyAt, 'writeVehicleCache 必须在非空校验之后');
  assert.match(fetchHelper(), /userinfoMask/);
  assert.match(body, /setCloudOfflineFlag\(false\)/);
  // 冷启动 userinfoMask 失败/超时时不得用 null 覆盖既有同账号 profile；
  // 仅接受与当前 uid 匹配的严格普通对象 profile。
  assert.match(
    body,
    /let nextProfile: UserProfile \| null =\s*fetched\.profileOk && isProfileForUid\(fetched\.profile, uid\)\s*\? fetched\.profile\s*:\s*isProfileForUid\(profileRef\.current, uid\)\s*\? profileRef\.current\s*:\s*null;/,
  );
  assert.match(body, /if \(!fetched\.profileOk && !nextProfile\) \{[\s\S]{0,200}?readVehicleCache\(VEHICLE_CACHE_STORAGE, uid\)/);
  assert.match(body, /nextProfile = existing\?\.profile \?\? null;/);
  // 在线选车后的偏好迁移 await 之后必须再校验会话代次/切车代次/uid，再统一提交状态。
  assert.match(
    body,
    /await migrateLegacyProximityPrefs\(selected\.vin\);\s*if \(!stillActive\(\)\) return;[\s\S]{0,260}?setCloudOfflineFlag\(false\);[\s\S]{0,120}?await switchToVehicle\(selected, uid, 'init', list\);/,
  );
  // 离线切车跳过云端建连与物料准备，避免被全局 25s 超时拖住。
  assert.match(APP_TSX, /if \(!offlineSwitch\) \{\s*try \{\s*await carLink\.switchVehicle\(next\.vin, uid\);/);
  assert.match(APP_TSX, /if \(!offlineSwitch\) \{[\s\S]{0,180}?await bleLink\.autoPrepareV2\(next\)/);
});

test('无缓存失败渲染 VehicleLoadFailureView，接入重试与 useOpenCharger 免登录私桩', () => {
  assert.match(APP_TSX, /import \{ VehicleLoadFailureView \} from '\.\/src\/ui\/screens\/VehicleLoadFailureView';/);
  assert.match(APP_TSX, /<VehicleLoadFailureView reason=\{vehicleLoadFailure\} onRetry=\{\(\) => retryVehicleLoad\(true\)\} \/>/);
  assert.match(APP_TSX, /useState<'offline' \| 'cloud' \| null>\(null\)/);

  // 独立失败空态页：标题 + 区分断网/云端原因 + 两个明确出口。
  assert.match(FAILURE_VIEW, /export function VehicleLoadFailureView\(/);
  assert.match(FAILURE_VIEW, /无法读取车辆信息/);
  assert.match(FAILURE_VIEW, /reason === 'offline'/);
  assert.match(FAILURE_VIEW, /当前设备未连接网络/);
  assert.match(FAILURE_VIEW, /当前无法连接小鹏云/);
  assert.match(FAILURE_VIEW, /重试/);
  assert.match(FAILURE_VIEW, />\s*直连小鹏蓝牙私桩（免登录）\s*</);
  assert.match(FAILURE_VIEW, /import \{ useOpenCharger \} from '\.\/ConnectChargerSheet';/);
  assert.match(FAILURE_VIEW, /const openCharger = useOpenCharger\(\);/);
  assert.match(FAILURE_VIEW, /onPress=\{openCharger\}/);
  // 明暗双主题语义 token（不硬编码浅/深底色）。
  for (const cls of ['bg-background', 'bg-surface-container-low', 'text-on-surface', 'text-on-surface-variant', 'border-outline', 'bg-primary', 'text-on-primary']) {
    assert.ok(FAILURE_VIEW.includes(cls), `失败空态页缺少语义色类：${cls}`);
  }
});

test('顶部非阻断离线提示条文案含「当前无法连接小鹏云」与「重试联网」，支持 retrying 防连点', () => {
  assert.match(APP_TSX, /message="当前无法连接小鹏云 · 仅近车蓝牙与私桩可用"/);
  assert.match(APP_TSX, /retryLabel="重试联网"/);
  assert.match(APP_TSX, /retrying=\{retryingCloud\}/);
  assert.match(APP_TSX, /onRetry=\{retryCloudConnection\}/);
  assert.match(APP_TSX, /\{cloudOffline && vehicle \? \(/);

  const banner = sliceBetween(COMPONENTS, 'export function OfflineBanner(', 'const TABS');
  assert.match(banner, /message\?: string;/);
  assert.match(banner, /retryLabel\?: string;/);
  assert.match(banner, /retrying\?: boolean;/);
  assert.match(banner, /disabled=\{retrying\}/);
  assert.match(banner, /accessibilityState=\{\{ disabled: retrying \}\}/);
  assert.match(banner, /云端连接已断开/);
  assert.match(banner, /bg-error-container/);
  assert.match(banner, /text-on-error-container/);
});

test('onNetworkChange 恢复联网自动静默重拉，按会话代次合并请求且失败不覆盖有效缓存', () => {
  // 既有网络恢复监听继续触发 retryVehicleLoad；已加载缓存车辆时转后台刷新。
  assert.match(APP_TSX, /useEffect\(\(\) => onNetworkChange\(\(e\) => \{\s*if \(e\.available\) retryVehicleLoad\(true\);/);
  assert.match(APP_TSX, /if \(vehicleRef\.current && vehicleOwnerUid\.current === current\.session\.uid\) \{[\s\S]{0,160}?if \(recovery && cloudOfflineRef\.current\) void refreshVehicleFromCloud\(\);/);
  // 手动「重试联网」防重复点击 + 在途态。
  assert.match(APP_TSX, /const retryCloudConnection = useCallback\(\(\) => \{\s*if \(retryingCloudRef\.current\) return;\s*void refreshVehicleFromCloud\(true\);/);
  assert.match(APP_TSX, /retryingCloudRef\.current = true;\s*setRetryingCloud\(true\);/);

  const body = refreshBody();
  // 同代次并发去重锁 + 会话/uid/epoch 校验（登出、换号或切车后迟到结果丢弃）。
  assert.match(body, /const sessionGen = sessionGenRef\.current;\s*const epoch = epochRef\.current;/);
  assert.match(
    body,
    /const lock = refreshInFlightRef\.current;\s*if \(lock && lock\.gen === sessionGen && lock\.uid === uid\) \{[\s\S]{0,320}?return false;/,
  );
  assert.match(body, /const stillActive = \(\): boolean => \{\s*const next = sessionStore\.current;\s*return \(\s*sessionGen === sessionGenRef\.current &&\s*epoch === epochRef\.current &&\s*next\.kind === 'active' &&\s*next\.session\.uid === uid\s*\);\s*\};/);
  assert.ok((body.match(/if \(!stillActive\(\)\)/g) ?? []).length >= 4, '刷新流程每个 await 后都应校验会话/uid/epoch');
  // 两项都成功且非空列表才写缓存/更新内存；任一失败直接返回保留离线态与有效缓存。
  const profileGateAt = body.indexOf('if (!fetched.profileOk || !fetched.profile)');
  const writeAt = body.indexOf('writeVehicleCache(VEHICLE_CACHE_STORAGE, uid, list, nextProfile)');
  const emptyAt = body.indexOf('if (list.length === 0)');
  assert.ok(emptyAt > 0 && profileGateAt > emptyAt && writeAt > profileGateAt, 'profile 失败/空列表必须早于 writeVehicleCache 返回');
  assert.match(body, /if \(!fetched\.vehiclesOk\) \{\s*if \(manual\) setNotice\('重试联网失败，请稍后再试'\);/);
  assert.match(body, /if \(manual\) setNotice\('未能获取车辆信息，请稍后再试'\)/);
  assert.match(body, /if \(manual\) setNotice\('重试联网失败，请稍后再试'\)/);
  // 尽量保持当前选中车辆：同 vin 原地刷新并重连 MQTT，不重置页面。
  assert.match(body, /list\.find\(\(item\) => item\.vin === previous\.vin\)/);
  assert.match(body, /setCloudOfflineFlag\(false\)/);
  assert.match(body, /void carLink\.switchVehicle\(selected\.vin, uid\)/);
  assert.match(body, /void bleLink\.autoPrepareV2\(selected\)/);
});

test('probeAndLogRemoteCapabilities / probeUnsupportedKeyMeta 等云端探测在离线态早退', () => {
  const probe = sliceBetween(APP_TSX, 'const probeAndLogRemoteCapabilities = useCallback', 'const refreshHealthHint = useCallback');
  const guardAt = probe.indexOf('if (cloudOfflineRef.current) return { vin, result: \'error\' as const };');
  const callAt = probe.indexOf('probeRemoteCapabilities(');
  assert.ok(guardAt > 0 && callAt > guardAt, 'probeAndLogRemoteCapabilities 缺少离线早退');

  const body = switchBody();
  assert.match(body, /const offlineSwitch = opts\?\.offline === true \|\| cloudOfflineRef\.current;/);
  assert.match(body, /if \(stillCurrent\(\) && !offlineSwitch && bleTier\(next\.vehicleTypeCode\) === 'unsupported'\)/);
  assert.match(body, /if \(stillCurrent\(\) && !offlineSwitch && !cloudOfflineRef\.current\)/);

  const ensure = sliceBetween(APP_TSX, 'const ensureRemoteCapabilities = useCallback', 'const copyHealthReport = useCallback');
  const errGuardAt = ensure.indexOf('if (cloudOfflineRef.current) return;');
  const probeCallAt = ensure.indexOf('await probeAndLogRemoteCapabilities(vin)');
  assert.ok(errGuardAt > 0 && probeCallAt > errGuardAt, 'ensureRemoteCapabilities 缺少离线早退');
});

test('Control.tsx 纯云端能力与 AI 助手离线提示，本地蓝牙仅在上下文就绪时放行，私桩不受影响', () => {
  assert.match(CONTROL, /cloudOffline\?: boolean;/);
  assert.match(CONTROL, /onOfflineBlocked\?: \(feature: string\) => void;/);
  assert.match(CONTROL, /const offline = cloudOffline === true;/);
  assert.match(CONTROL, /const offlineBlocked = \(feature: string\): void => \{/);

  // 纯云端入口：离线点击明确提示，不静默卡死。
  assert.match(CONTROL, /if \(offline && !isLocalBleQuick\(id\)\) \{\s*offlineBlocked\(QUICK_META\[id\]\.label\);/);
  assert.match(CONTROL, /offlineBlocked\('远程查看'\)/);
  assert.match(CONTROL, /offlineBlocked\('远程启动'\)/);
  assert.match(CONTROL, /offlineBlocked\('空调与温控'\)/);
  assert.match(CONTROL, /offlineBlocked\('空调温度调节'\)/);
  // 本地蓝牙动作放行：私立桩入口保持原样可用，蓝牙快捷指令不在离线阻断列表。
  assert.match(CONTROL, /label="连接充电桩·蓝牙"[\s\S]{0,80}?onPress=\{openCharger\}/);
  assert.match(CONTROL, /const bleLinkReady = bleConnected \|\| bleContextReady;/);
  const localBle = sliceBetween(CONTROL, 'const isLocalBleQuick =', 'const remoteTemp =');
  assert.match(localBle, /if \(bleKeyEnabled === false \|\| !bleLinkReady\) return false;/);
  for (const id of ['doorLock', 'windowClose', 'windowVent', 'flash', 'tailgateOpen']) {
    assert.ok(localBle.includes(`'${id}'`), `本地蓝牙放行列表缺少 ${id}`);
  }
  // 纯云端快捷指令（空调/座椅/除霜等）不在放行列表，离线时被 runQuick 拦截。
  for (const id of ['acOn', 'defrostFront', 'defrostRear', 'sentinelOn', 'tempPark']) {
    assert.ok(!localBle.includes(`'${id}'`), `纯云端指令 ${id} 不应被离线放行`);
  }
  // App 接线：Control 收到 cloudOffline 且离线提示走 App 现有 notice 反馈条。
  assert.match(APP_TSX, /<ControlScreen(?:(?!<StatusScreen)[\s\S])*?cloudOffline=\{cloudOffline\}[\s\S]{0,240}?onOfflineBlocked=/);
  assert.match(APP_TSX, /setNotice\(`\$\{feature\}：当前无法连接小鹏云，仅近车蓝牙与私桩可用`\)/);

  // AI 车控助手：离线时降级为无网提示并拦截发送给出明确提示。
  assert.match(APP_TSX, /networkAvailable=\{networkAvailable && !cloudOffline\}/);
  assert.match(APP_TSX, /if \(cloudOfflineRef\.current \|\| !networkAvailable\) \{\s*setNotice\('当前无法连接小鹏云，AI 车控助手需联网使用'\);\s*return;\s*\}/);
});

test('BodySecuritySheet.tsx 补齐二级离线门禁：临停/遮阳帘/哨兵等纯云端拦截，已就绪本地蓝牙放行', () => {
  assert.match(BODY, /cloudOffline\?: boolean;/);
  assert.match(BODY, /onOfflineBlocked\?: \(feature: string\) => void;/);
  assert.match(BODY, /const offline = cloudOffline === true;/);
  assert.match(BODY, /const offlineBlocked = \(feature: string\): void => \{/);
  // Modal 内同步展示页内反馈条，不让用户点了无反馈。
  assert.match(BODY, /setOfflineFeedback\(`\$\{feature\}：当前无法连接小鹏云，仅近车蓝牙与私桩可用`\);/);
  assert.match(BODY, /const feedback = offlineFeedback\s*\? \{ kind: 'failed' as const, text: offlineFeedback \}/);
  assert.match(BODY, /const bleLinkReady = bleConnected \|\| bleContextReady;/);
  assert.match(BODY, /const localBleAvailable = bleKeyEnabled !== false && bleLinkReady;/);

  // 纯云端动作：离线必须拦截并给出功能名提示。
  const tempPark = sliceBetween(BODY, 'const runTempPark =', 'const runWindowCommand =');
  assert.match(tempPark, /if \(offline\) \{\s*offlineBlocked\('开启临停'\);/);
  const shade = sliceBetween(BODY, 'const runShadeCommand =', 'const runSecurityCommand =');
  assert.match(shade, /if \(offline\) \{\s*offlineBlocked\(feature\);/);
  assert.match(BODY, /runShadeCommand\('shade\.open', '打开遮阳帘'\)/);
  assert.match(BODY, /runShadeCommand\('shade\.close', '关闭遮阳帘'\)/);
  const security = sliceBetween(BODY, 'const runSecurityCommand =', 'const handleRemoteStartPress =');
  assert.match(security, /const localFlash =[\s\S]{0,120}?bleFindCarViaBle\(judgeCode\) && localBleAvailable;/);
  assert.match(security, /if \(offline && !localFlash\) \{\s*offlineBlocked\(feature\);/);
  assert.match(BODY, /runSecurityCommand\('light\.horn', '鸣笛'\)/);
  assert.match(BODY, /sentinelOn \? '关闭哨兵模式' : '开启哨兵模式'/);
  const remoteStart = sliceBetween(BODY, 'const handleRemoteStartPress =', 'return (');
  assert.match(remoteStart, /if \(offline\) \{\s*offlineBlocked\('远程启动'\);/);

  // 本地蓝牙动作：上下文未就绪/总开关关闭时离线不放行。
  const door = sliceBetween(BODY, 'const runDoorLock =', 'const runTrunkConfirm =');
  assert.match(door, /if \(offline && !localBleAvailable\)/);
  const trunk = sliceBetween(BODY, 'const runTrunkConfirm =', 'const runTempPark =');
  assert.match(trunk, /if \(offline && !\(trunkBleEnabled && trunkBleCapable && trunkLinkReady\)\)/);
  const windowFn = sliceBetween(BODY, 'const runWindowCommand =', 'const runShadeCommand =');
  assert.match(windowFn, /if \(offline && !localBleAvailable\)/);
  assert.match(BODY, /runWindowCommand\('window\.down', '车窗通风'\)/);
  assert.match(BODY, /runWindowCommand\('window\.up', '关闭车窗'\)/);

  // App 给 BodySecuritySheet 注入离线态与统一提示出口。
  const sheetProps = sliceBetween(APP_TSX, '<BodySecuritySheet', '/>');
  assert.match(sheetProps, /cloudOffline=\{cloudOffline\}/);
  assert.match(sheetProps, /onOfflineBlocked=\{\(feature\) =>/);
  assert.match(sheetProps, /当前无法连接小鹏云/);
});

test('Status.tsx 离线态展示明确的非实时状态提示', () => {
  assert.match(STATUS, /cloudOffline\?: boolean;/);
  assert.match(STATUS, /testID="status-offline-banner"/);
  assert.match(STATUS, /当前离线：无法连接小鹏云/);
  assert.match(STATUS, /车辆状态可能不是实时数据/);
  assert.match(STATUS, /bg-surface-container-highest/);
  assert.match(STATUS, /text-on-surface/);
  assert.match(STATUS, /text-on-surface-variant/);
  assert.match(APP_TSX, /<StatusScreen[\s\S]{0,300}?cloudOffline=\{cloudOffline\}/);
});

test('登出 / relogin 统一清理账号缓存：clearWidgetSnapshot、onSessionInvalidated 与 lastInvalidatedUid 兜底', () => {
  // 共用清理函数：车辆档案缓存、组件内存缓存、clearWidgetSnapshot（内含池复位）、远程能力缓存。
  const purge = sliceBetween(APP_TSX, 'const purgeAccountCaches = useCallback', '// 会话源头失效');
  assert.match(purge, /clearVehicleCache\(VEHICLE_CACHE_STORAGE, targetUid\)/);
  assert.match(purge, /invalidateVehicleCache\(\)/);
  assert.match(purge, /clearRemoteCapabilitiesCache\(\)/);
  assert.match(purge, /void clearWidgetSnapshot\(\(\) => \{\s*lastWidgetPoolRef\.current = null;\s*\}\)/);
  assert.ok(!purge.includes('native.storageRemove(StorageKey.widgetSnapshot)'), '不得再直接 storageRemove widget.snapshot');

  // App 订阅会话失效事件：优先用事件参数 invalidatedUid，A 的迟到失效事件不得误删 B 的档案；
  // 状态 effect 兜底时沿用事件捕获的 uid，不再误用已切换的新账号。
  assert.match(
    APP_TSX,
    /sessionStore\.onSessionInvalidated\(\(invalidatedUid\) => \{[\s\S]{0,320}?staleForActiveAccount[\s\S]{0,220}?purgeAccountCaches\(invalidatedUid\);[\s\S]{0,220}?const targetUid =\s*invalidatedUid \?\? currentActiveUid/,
  );
  assert.match(APP_TSX, /const targetUid = handledInvalidation\s*\? handledInvalidation\.uid\s*:\s*\(activeUidRef\.current \?\? vehicleOwnerUid\.current \?\? sessionStore\.lastInvalidatedUid\);/);
  assert.match(APP_TSX, /purgeAccountCaches\(targetUid\);/);

  // 设置页登出：清 session 之前记录目标 uid、立即作废在途代次并复用同一套清理。
  const logoutBlock = sliceBetween(APP_TSX, 'onLogout={() => {', 'versionName={updater.version?.versionName');
  const recordAt = logoutBlock.indexOf('const targetUid = current.kind === \'active\' ? current.session.uid : activeUidRef.current;');
  const bumpAt = logoutBlock.indexOf('bumpSessionGeneration();');
  const purgeAt = logoutBlock.indexOf('purgeAccountCaches(targetUid);');
  const logoutAt = logoutBlock.indexOf('void sessionStore.logout();');
  assert.ok(recordAt >= 0 && bumpAt > recordAt && purgeAt > bumpAt && logoutAt > purgeAt, '登出必须先记录 uid/作废代次/清理，再清 session');

  // 直接切号（同进程 active→active 换号）：用前一 activeUid 判定并复用同一清理。
  const directSwitch = sliceBetween(
    APP_TSX,
    'const switchedFromUid =',
    '// 车辆与登录人资料',
  );
  assert.match(directSwitch, /previousActiveUid !== null && previousActiveUid !== uid/);
  assert.match(directSwitch, /bumpSessionGeneration\(\);/);
  assert.match(directSwitch, /purgeAccountCaches\(previousUid\);/);
  // active uid 在进入 active 分支时先记录前一 activeUid（登出清理时据此找到目标账号）。
  assert.match(APP_TSX, /const uid = session\.session\.uid;\s*const previousActiveUid = activeUidRef\.current;\s*activeUidRef\.current = uid;/);
});

test('会话代次/切车代次在失效时立即递增，并在每个 await 后校验 sessionGen/epoch/uid', () => {
  const bump = sliceBetween(APP_TSX, 'const bumpSessionGeneration = useCallback', 'const summonOpenRef =');
  assert.match(bump, /sessionGenRef\.current \+= 1;/);
  assert.match(bump, /epochRef\.current \+= 1;/);
  assert.match(bump, /vehicleLoadInFlightRef\.current = null;/);
  assert.match(bump, /refreshInFlightRef\.current = null;/);

  // 非 active 分支（登出/relogin）在未收到失效事件时兜底递增代次；
  // 已由 onSessionInvalidated 处理过本次失效时不得重复递增。
  const nonActive = sliceBetween(APP_TSX, "if (session.kind !== 'active') {", 'const uid = session.session.uid;');
  assert.match(nonActive, /if \(session\.kind === 'loading'\) return;/);
  assert.match(
    nonActive,
    /const handledInvalidation = invalidationHandledRef\.current;[\s\S]{0,260}?if \(!handledInvalidation\) \{[\s\S]{0,160}?bumpSessionGeneration\(\);/,
  );

  // switchToVehicle 每段 await 后校验 sessionGen/epoch/当前 uid。
  const sw = switchBody();
  assert.match(sw, /const sessionGen = sessionGenRef\.current;\s*const epoch = epochRef\.current \+ 1;\s*epochRef\.current = epoch;/);
  assert.match(sw, /const stillCurrent = \(\): boolean => \{\s*const current = sessionStore\.current;\s*return \(\s*sessionGen === sessionGenRef\.current &&\s*epoch === epochRef\.current &&\s*current\.kind === 'active' &&\s*current\.session\.uid === uid\s*\);\s*\};/);
  assert.ok((sw.match(/if \(!stillCurrent\(\)\) return;/g) ?? []).length >= 5, 'switchToVehicle 每个 await 后都应校验代次/uid');

  // load / refresh 的 stillActive 同时校验 sessionGen、epoch 与 uid。
  for (const body of [loadBody(), refreshBody()]) {
    assert.match(body, /sessionGen === sessionGenRef\.current &&\s*epoch === epochRef\.current &&\s*(current|next)\.kind === 'active' &&\s*(current|next)\.session\.uid === uid/);
  }
  const load = loadBody();
  assert.match(load, /const sessionGen = sessionGenRef\.current;\s*const epoch = epochRef\.current;/);
  assert.ok((load.match(/if \(!stillActive\(\)\) return;/g) ?? []).length >= 5, 'loadVehicleAndConnect 每个 await 后都应校验会话代次/epoch/uid');
});

test('日志脱敏：不再原样打印 err.message，仅记录安全错误码/类别', () => {
  // App 内所有 console.warn 不得拼接原始 err.message（ApiError.message 可能含服务端 desc）。
  assert.ok(!/console\.(?:log|warn|error)\([^;\n]*\.message/.test(APP_TSX), '存在原样打印 err.message 的日志');
  assert.ok(!/console\.(?:log|warn|error)\([^;\n]*err\.message/.test(APP_TSX), '存在原样打印 err.message 的日志');
  const tag = sliceBetween(APP_TSX, 'function errorLogTag', 'function isPlainObject');
  assert.match(tag, /code/);
  assert.match(tag, /timeout/);
  assert.match(tag, /network/);
  assert.match(tag, /'error'/);

  // 离线路径日志只带安全类别字段，不再出现 e instanceof Error ? e.message。
  const combined = loadBody() + refreshBody() + switchBody();
  assert.ok(!/e instanceof Error \? e\.message/.test(combined), '离线加载/刷新/切车路径不得原样打印错误消息');
  for (const label of ['读取车辆失败', '读取账号资料失败', '刷新车辆失败', '刷新账号资料失败']) {
    assert.ok(APP_TSX.includes(label), `缺少日志标签：${label}`);
  }
  assert.match(APP_TSX, /console\.warn\('\[shell\] 读取车辆失败:', fetched\.vehiclesError\)/);
  assert.match(APP_TSX, /console\.warn\('\[shell\] 刷新账号资料失败:', fetched\.userError\)/);
});

test('新增离线路径不打印 VIN / 整包车辆或隐私资料', () => {
  const combined = loadBody() + refreshBody();
  assert.ok(!/console\.(log|warn|error)\([^)]*vin\b/i.test(combined), '离线加载路径不得把 VIN 原样写日志');
  assert.ok(!/console\.(log|warn|error)\([^)]*JSON\.stringify\((list|cached)/.test(combined), '离线加载路径不得打印整包缓存/车辆列表');
  assert.ok(!/console\.(log|warn|error)\([^)]*(accessToken|refreshToken|mobile|profile)/i.test(combined), '离线加载路径不得打印 token/手机号/资料');
});

test('R2 收口：失效事件参数优先、切车不删桶、写盘失败不提交、缓存串行、恢复补偿、A→B 断旧链路与日志白名单', () => {
  // P1 #1：事件参数 invalidatedUid 优先；A 的迟到失效事件不得影响已登录 B。
  const onInvalidated = sliceBetween(
    APP_TSX,
    'sessionStore.onSessionInvalidated((invalidatedUid) => {',
    'const summonOpenRef =',
  );
  assert.match(
    onInvalidated,
    /staleForActiveAccount[\s\S]{0,220}?String\(currentActiveUid\) !== String\(invalidatedUid\)/,
  );
  assert.match(onInvalidated, /const targetUid =\s*invalidatedUid \?\? currentActiveUid/);
  assert.match(onInvalidated, /purgeAccountCaches\(invalidatedUid\);/);

  // P1 #2：直接换号 A→B 先断开并重置旧 carLink（同步清空 runtime.lastStatus），再让 B 订阅；
  // 订阅回放/迟到推送按当前账号与车辆归属过滤。
  const directSwitch = sliceBetween(APP_TSX, 'const switchedFromUid =', '// 车辆与登录人资料');
  assert.match(directSwitch, /bumpSessionGeneration\(\);[\s\S]{0,220}?void carLink\.disconnect\(\);/);
  assert.match(APP_TSX, /await carLink\.disconnect\(\)\.catch\(\(\) => \{\}\);/);
  const statusSub = sliceBetween(APP_TSX, 'carLink.subscribeStatus((s) => {', 'setStatus(s);');
  assert.match(statusSub, /carLink\.vin !== currentVehicle\.vin/);
  assert.match(statusSub, /currentSessionState\.session\.uid !== ownerUid/);
  assert.match(statusSub, /!currentVehicle \|\|/);

  // P1 #3：仅会话失效（sessionGen 变）才撤销刚写入的桶；正常切车（仅 epoch 变）不得删整个账号桶；
  // 写盘失败不得提交状态或清掉离线提示条；同 uid 缓存写/清必须走串行队列。
  assert.match(APP_TSX, /const vehicleCacheQueue = new Map<string, Promise<void>>\(\);/);
  assert.match(
    APP_TSX,
    /function enqueueVehicleCacheOp<T>\(uid: number \| string, task: \(\) => Promise<T>\): Promise<T>/,
  );
  assert.match(APP_TSX, /enqueueVehicleCacheOp\(targetUid, \(\) => clearVehicleCache\(VEHICLE_CACHE_STORAGE, targetUid\)\)/);
  for (const body of [loadBody(), refreshBody()]) {
    assert.ok(!body.includes('clearVehicleCache'), '写入完成后不得再追加任何整桶清除（含 sessionGen 回滚）');
    assert.ok(!/sessionGen !== sessionGenRef\.current/.test(body), '不得因 sessionGen 变更追加回滚删除');
    assert.match(body, /if \(!cacheWritten\) \{/, '必须判断 writeVehicleCache 返回值');
    assert.match(
      body,
      /enqueueVehicleCacheOp\(uid, \(\) =>\s*sessionGen === sessionGenRef\.current\s*\? writeVehicleCache\(VEHICLE_CACHE_STORAGE, uid, list, nextProfile\)\s*:\s*Promise\.resolve\(false\)/,
    );
  }
  // 严格 profile 校验（非 null 普通对象且 uid 匹配）。
  assert.match(APP_TSX, /function isPlainObject\(value: unknown\): value is Record<string, unknown>/);
  assert.match(APP_TSX, /function isProfileForUid\(value: unknown, uid: number \| string\): value is UserProfile/);
  assert.match(fetchHelper(), /isProfileForUid\(rawProfile, uid\)/);

  // P1 #5：pendingRecovery 补偿与 manual 归属令牌。
  assert.match(
    APP_TSX,
    /const refreshInFlightRef = useRef<\{ gen: number; uid: number; manual: boolean; token: number \} \| null>\(null\);/,
  );
  assert.match(
    APP_TSX,
    /const pendingRecoveryRef = useRef<\{ gen: number; uid: number; manual: boolean \} \| null>\(null\);/,
  );
  assert.match(
    APP_TSX,
    /pendingRecoveryRef\.current = \{ gen, uid, manual: existingManual \|\| manual \};/,
  );
  const load = loadBody();
  const refresh = refreshBody();
  assert.match(
    load,
    /lock && lock\.gen === sessionGen && lock\.uid === uid\) \{[\s\S]{0,180}?if \(trigger === 'recovery'\) markPendingRecovery\(sessionGen, uid, false\);/,
  );
  assert.match(
    refresh,
    /const loadLock = vehicleLoadInFlightRef\.current;[\s\S]{0,220}?markPendingRecovery\(sessionGen, uid, manual\)/,
  );
  assert.match(
    refresh,
    /const lock = refreshInFlightRef\.current;[\s\S]{0,280}?markPendingRecovery\(sessionGen, uid, manual\)/,
  );
  assert.match(refresh, /refreshInFlightRef\.current = \{ gen: sessionGen, uid, manual, token \};/);
  assert.match(
    refresh,
    /if \(currentLock && currentLock\.token === token\) \{[\s\S]{0,200}?refreshInFlightRef\.current = null;[\s\S]{0,140}?retryingCloudRef\.current = false;/,
  );
  assert.match(refresh, /consumePendingRecoveryRef\.current\(sessionGen, uid\)/);
  assert.match(load, /consumePendingRecoveryRef\.current\(sessionGen, uid\)/);
  assert.match(
    APP_TSX,
    /consumePendingRecoveryRef\.current = \(gen: number, uid: number\): void => \{[\s\S]{0,1800}?void refreshVehicleFromCloud\(pending\.manual\);/,
  );
  assert.match(
    APP_TSX,
    /if \(!cloudOfflineRef\.current\) \{[\s\S]{0,180}?retryingCloudRef\.current = false;/,
  );
  // 手动重试撞上在途静默锁时升级为 manual 并立即置 retrying，不让点击毫无反馈。
  assert.match(refresh, /if \(manual\) lock\.manual = true;[\s\S]{0,180}?setRetryingCloud\(true\);/);

  // P2 #1：errorLogTag 白名单收紧，不再把任意未知 err.code / err.name 原样写进日志。
  assert.match(APP_TSX, /const SAFE_ERROR_TAG_PATTERN = \/\^\[A-Za-z0-9_\.-\]\{1,32\}\$\/;/);
  assert.match(APP_TSX, /const SENSITIVE_ERROR_TAG_PATTERN =[\s\S]{0,180}?\/token\|secret\|password/);
  assert.match(APP_TSX, /const safeCode = safeErrorToken\(code\);/);
  assert.match(APP_TSX, /const safeName = safeErrorToken\(name\);/);
  assert.ok(
    !/if \(typeof name === 'string' && name && name !== 'Error'\) return name;/.test(APP_TSX),
    'errorLogTag 仍原样返回未知 err.name',
  );
});

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function testVehicle(vin: string): Vehicle {
  return {
    vin,
    plateNo: 'TEST0000',
    vehicleTypeCode: 'TEST',
    vehicleTypeName: 'Test Model',
    totalMileage: 1234,
    relationType: 1,
    vehicleAppearance: {
      vehicleColorCode: 'C1',
      vehicleColorName: 'Test Color',
      pictureLeft: null,
      topViewUrl: null,
      diagramVersion: 1,
    },
    ownerInfo: null,
    permissions: { remoteControl: { isPermanent: true, expireTime: null } },
    equipment: { camera360: false },
    function: {},
  };
}

function testProfile(uid: number, nickName: string): UserProfile {
  return { uid, nickName, mobile: '000****0000', headImg: null, type: 1 };
}

test('R3-2 P1 #3 静态：写入前队在 gen 核验，写入完成后无整桶清除回滚', () => {
  assert.ok(!APP_TSX.includes('sessionGen !== sessionGenRef.current'), 'sessionGen 变更后仍存在回滚分支');
  for (const body of [loadBody(), refreshBody()]) {
    assert.ok(!body.includes('clearVehicleCache'), 'load/refresh 不得追加 clearVehicleCache 回滚');
    assert.match(body, /sessionGen === sessionGenRef\.current\s*\?\s*writeVehicleCache\(/);
  }
});

test('R3-2 P1 #3 行为：A1 阻塞中登出清理 + A2 新写入队，最终桶保留 A2 且无回滚补删', async () => {
  const map = new Map<string, string>();
  const a1SetStarted = deferred<void>();
  const a1WriteGate = deferred<void>();
  let setCalls = 0;
  const storage: VehicleCacheStorage = {
    get: async (key) => map.get(key) ?? null,
    set: async (key, value) => {
      setCalls += 1;
      if (setCalls === 1) {
        a1SetStarted.resolve();
        await a1WriteGate.promise;
      }
      map.set(key, value);
    },
    remove: async (key) => {
      map.delete(key);
    },
  };
  // 镜像 App.tsx enqueueVehicleCacheOp：同 uid 串行 FIFO。
  const queue = new Map<string, Promise<void>>();
  const enqueue = <T,>(uid: string | number, task: () => Promise<T>): Promise<T> => {
    const key = String(uid).trim();
    const previous = queue.get(key) ?? Promise.resolve();
    const result = previous.catch(() => {}).then(task);
    const tail = result.then(
      () => undefined,
      () => undefined,
    );
    queue.set(key, tail);
    void tail.then(() => {
      if (queue.get(key) === tail) queue.delete(key);
    });
    return result;
  };
  let sessionGen = 1;
  const enqueueWrite = (gen: number, vehicles: Vehicle[], profile: UserProfile | null) =>
    enqueue('1001', () =>
      gen === sessionGen
        ? writeVehicleCache(storage, '1001', vehicles, profile)
        : Promise.resolve(false),
    );

  const A1 = testVehicle('TESTVIN0000000001');
  const A2 = testVehicle('TESTVIN0000000002');
  const P1 = testProfile(1001, 'user-a1');
  const P2 = testProfile(1001, 'user-a2');

  // 场景 1：A1 已在底层 storage.set 阻塞 -> 登出清理入队 -> A2 新写入队 -> A1 释放。
  const a1 = enqueueWrite(1, [A1], P1);
  await a1SetStarted.promise;
  sessionGen = 2;
  const clearOp = enqueue('1001', () => clearVehicleCache(storage, '1001'));
  const a2 = enqueueWrite(2, [A2], P2);
  a1WriteGate.resolve();
  const [w1, , w2] = await Promise.all([a1, clearOp, a2]);
  assert.equal(w1, true);
  assert.equal(w2, true);
  const finalCache = await readVehicleCache(storage, '1001');
  assert.ok(finalCache, 'A2 有效缓存被回滚抹掉了');
  assert.deepEqual(
    finalCache.vehicles.map((item) => item.vin),
    [A2.vin],
    '最终桶必须是 A2 的有效缓存',
  );
  assert.equal(finalCache.profile?.nickName, P2.nickName);
  assert.equal(queue.size, 0);

  // 场景 2：A1 尚未执行（仍排队）时登出 -> A2 写入；A1 队内 gen 核验跳过写入，最终仍是 A2。
  const map2 = new Map<string, string>();
  const storage2: VehicleCacheStorage = {
    get: async (key) => map2.get(key) ?? null,
    set: async (key, value) => {
      map2.set(key, value);
    },
    remove: async (key) => {
      map2.delete(key);
    },
  };
  const queue2 = new Map<string, Promise<void>>();
  const enqueue2 = <T,>(uid: string, task: () => Promise<T>): Promise<T> => {
    const previous = queue2.get(uid) ?? Promise.resolve();
    const result = previous.catch(() => {}).then(task);
    const tail = result.then(
      () => undefined,
      () => undefined,
    );
    queue2.set(uid, tail);
    void tail.then(() => {
      if (queue2.get(uid) === tail) queue2.delete(uid);
    });
    return result;
  };
  let sessionGen2 = 1;
  const blocker = deferred<void>();
  const blockerOp = enqueue2('1001', () => blocker.promise);
  const staleWrite = enqueue2('1001', () =>
    sessionGen2 === 1
      ? writeVehicleCache(storage2, '1001', [A1], P1)
      : Promise.resolve(false),
  );
  sessionGen2 = 2;
  const clearOp2 = enqueue2('1001', () => clearVehicleCache(storage2, '1001'));
  const freshWrite = enqueue2('1001', () =>
    sessionGen2 === 2
      ? writeVehicleCache(storage2, '1001', [A2], P2)
      : Promise.resolve(false),
  );
  blocker.resolve();
  const [wStale, , wFresh] = await Promise.all([staleWrite, clearOp2, freshWrite]);
  await blockerOp;
  assert.equal(wStale, false, '旧代次写入在队内核验时已失效，必须跳过');
  assert.equal(wFresh, true);
  const final2 = await readVehicleCache(storage2, '1001');
  assert.ok(final2);
  assert.deepEqual(final2.vehicles.map((item) => item.vin), [A2.vin]);
});

test('R3-2 P1 #5 静态：区分重复 initial 触发与真实恢复，跟踪底层 Promise 并在结算后消费 pendingRecovery', () => {
  assert.match(
    APP_TSX,
    /const lastUnderlyingCloudPromiseRef = useRef<\{ gen: number; uid: number; promise: Promise<unknown> \} \| null>\(null\);/,
  );
  assert.match(
    APP_TSX,
    /const trackUnderlyingCloud = useCallback\(\(gen: number, uid: number, promise: Promise<unknown>\): void => \{/,
  );
  const fetch = fetchHelper();
  assert.match(fetch, /Promise\.allSettled\(\[vehiclesCall, profileCall\]\)/);
  assert.match(fetch, /onUnderlying\?\.\(underlying\)/);
  const onUnderIdx = fetch.indexOf('onUnderlying?.(underlying)');
  const raceIdx = fetch.indexOf('Promise.all([');
  assert.ok(onUnderIdx > 0 && raceIdx > onUnderIdx, '必须先交出底层 Promise 再开始前台超时等待');
  for (const body of [loadBody(), refreshBody()]) {
    assert.match(
      body,
      /fetchVehicleCloud\(uid, \(underlying\) =>\s*trackUnderlyingCloud\(sessionGen, uid, underlying\)/,
    );
  }
  // 重复 initial 触发（初载锁分支）不再无条件标成恢复；仅 recovery 触发才暂存。
  assert.match(
    loadBody(),
    /if \(lock && lock\.gen === sessionGen && lock\.uid === uid\) \{[\s\S]{0,220}?if \(trigger === 'recovery'\) markPendingRecovery\(sessionGen, uid, false\);/,
  );
  assert.match(
    loadBody(),
    /trackedUnderlying[\s\S]{0,220}?if \(trigger === 'recovery'\) markPendingRecovery\(sessionGen, uid, false\);/,
  );
  // 恢复撞上未结算底层请求时只暂存恢复意图，不立刻发起注定 5s 超时的空转请求。
  assert.match(
    refreshBody(),
    /trackedUnderlying && trackedUnderlying\.gen === sessionGen && trackedUnderlying\.uid === uid\) \{[\s\S]{0,240}?markPendingRecovery\(sessionGen, uid, manual\);[\s\S]{0,200}?return false;/,
  );
  // consume 在底层尚未结算时保留 pending。
  assert.match(
    APP_TSX,
    /const trackedUnderlying = lastUnderlyingCloudPromiseRef\.current;\s*if \(trackedUnderlying && trackedUnderlying\.gen === gen && trackedUnderlying\.uid === pending\.uid\) return;/,
  );
  // 底层 Promise finally 结算后清引用并消费 pending。
  assert.match(
    APP_TSX,
    /const trackUnderlyingCloud = useCallback[\s\S]{0,600}?promise\.finally\(\(\) => \{[\s\S]{0,260}?if \(gen === sessionGenRef\.current\) consumePendingRecoveryRef\.current\(gen, uid\);/,
  );
  // 首次进入 active 的 token effect 走 initial；仅真实恢复/手动重试传 recovery。
  assert.match(APP_TSX, /const retryVehicleLoad = useCallback\(\(recovery = false\) => \{/);
  assert.match(APP_TSX, /if \(recovery && cloudOfflineRef\.current\) void refreshVehicleFromCloud\(\);/);
  assert.match(
    APP_TSX,
    /useEffect\(\(\) => \{\s*if \(session\.kind !== 'active'\) return;\s*retryVehicleLoad\(\);\s*\}, \[session\.kind === 'active' \? session\.session\.accessToken : null, retryVehicleLoad\]\);/,
  );
});

test('R3-2 P1 #5 行为：20s 慢请求占串行队列 + 5s 超时 + 6s 联网恢复，意图保留到底层结算后补偿成功，无网冷启不静默请求', async () => {
  const queue = new SerialCallQueue();
  const slowRelease = deferred<void>();
  // 模拟 20s 慢请求占住 serial-call-queue。
  const slowRequest = queue.run(() => slowRelease.promise);

  const UID = 1001;
  const vehicle = testVehicle('TESTVIN0000000009');
  const profile = testProfile(UID, 'user-p5');
  let sessionGen = 1;
  let offline = false;
  let pending: { gen: number; uid: number; manual: boolean } | null = null;
  let loadLock: { gen: number; uid: number } | null = null;
  let refreshLock: { gen: number; uid: number } | null = null;
  let retrying = false;
  let underlying: { gen: number; uid: number; promise: Promise<unknown> } | null = null;
  let fetchAttempts = 0;
  let successfulRefreshes = 0;

  const markPendingRecovery = (gen: number, uid: number, manual: boolean): void => {
    const existing = pending;
    const existingManual =
      existing && existing.gen === gen && existing.uid === uid ? existing.manual : false;
    pending = { gen, uid, manual: existingManual || manual };
  };

  // 镜像 fetchVehicleCloud：底层 queue.run 真实 Promise 交给跟踪方，前台用 gate 模拟 5s 超时。
  const simulateFetch = (onUnderlying: (p: Promise<unknown>) => void) => {
    fetchAttempts += 1;
    const timeoutGate = deferred<never>();
    const vehiclesCall = queue.run(async () => ({ vehicles: [vehicle] }));
    const profileCall = queue.run(async () => profile);
    const underlyingPromise = Promise.allSettled([vehiclesCall, profileCall]);
    onUnderlying(underlyingPromise);
    const withGate = (p: Promise<unknown>) => Promise.race([p, timeoutGate.promise]);
    return {
      result: Promise.all([withGate(vehiclesCall), withGate(profileCall)]),
      triggerTimeout: () => timeoutGate.reject(new Error('timeout')),
    };
  };

  const trackUnderlyingCloud = (gen: number, uid: number, promise: Promise<unknown>): void => {
    underlying = { gen, uid, promise };
    void promise.finally(() => {
      if (underlying && underlying.promise === promise) underlying = null;
      if (gen === sessionGen) consumePendingRecovery(gen, uid);
    });
  };

  const consumePendingRecovery = (gen: number, uid: number): void => {
    if (!pending || pending.gen !== gen || pending.uid !== uid) return;
    if (gen !== sessionGen) {
      pending = null;
      return;
    }
    if (loadLock && loadLock.gen === gen && loadLock.uid === uid) return;
    if (refreshLock && refreshLock.gen === gen && refreshLock.uid === uid) return;
    if (underlying && underlying.gen === gen && underlying.uid === uid) return;
    const manual = pending.manual;
    pending = null;
    if (!offline) {
      if (!refreshLock) retrying = false;
      return;
    }
    void startRefresh(manual);
  };

  const startRefresh = async (manual = false): Promise<boolean> => {
    if (loadLock && loadLock.gen === sessionGen && loadLock.uid === UID) {
      markPendingRecovery(sessionGen, UID, manual);
      if (manual) retrying = true;
      return false;
    }
    if (refreshLock && refreshLock.gen === sessionGen && refreshLock.uid === UID) {
      markPendingRecovery(sessionGen, UID, manual);
      if (manual) retrying = true;
      return false;
    }
    const tracked = underlying;
    if (tracked && tracked.gen === sessionGen && tracked.uid === UID) {
      markPendingRecovery(sessionGen, UID, manual);
      if (manual) retrying = true;
      return false;
    }
    refreshLock = { gen: sessionGen, uid: UID };
    if (manual) retrying = true;
    try {
      const fetch = simulateFetch((p) => trackUnderlyingCloud(sessionGen, UID, p));
      try {
        await fetch.result;
      } catch {
        return false;
      }
      offline = false;
      successfulRefreshes += 1;
      return true;
    } finally {
      if (refreshLock && refreshLock.gen === sessionGen && refreshLock.uid === UID) {
        refreshLock = null;
        retrying = false;
      }
      consumePendingRecovery(sessionGen, UID);
    }
  };

  // 首屏初载：拿锁、发起 fetch、5s 前台超时后回退离线缓存进入主页。
  loadLock = { gen: sessionGen, uid: UID };
  const initialFetch = simulateFetch((p) => trackUnderlyingCloud(sessionGen, UID, p));
  let initialTimedOut = false;
  const initialLoad = (async () => {
    try {
      await initialFetch.result;
    } catch {
      initialTimedOut = true;
      offline = true;
    } finally {
      if (loadLock && loadLock.gen === sessionGen && loadLock.uid === UID) loadLock = null;
      consumePendingRecovery(sessionGen, UID);
    }
  })();
  assert.ok(underlying, '底层 Promise 必须被跟踪');
  initialFetch.triggerTimeout();
  await initialLoad;
  assert.equal(initialTimedOut, true);
  assert.equal(offline, true, '5s 超时后应进入离线缓存兜底');
  assert.ok(underlying, '5s 超时只释放前台等待，底层慢请求仍在途');
  assert.equal(fetchAttempts, 1);
  assert.equal(pending, null);

  // 6s 单次联网恢复事件：底层仍在跑 -> 仅暂存恢复意图，不发起注定超时的空转重试。
  assert.equal(await startRefresh(false), false);
  assert.ok(pending, '恢复意图必须保留');
  assert.equal(fetchAttempts, 1, '底层未结算前不得空转重试');
  assert.equal(await startRefresh(false), false);
  assert.ok(pending);
  assert.equal(fetchAttempts, 1);

  // 20s 慢请求真正释放：底层 fetch 结算 -> finally 消费 pending -> 补偿请求成功消隐离线态。
  slowRelease.resolve();
  await slowRequest;
  for (let i = 0; i < 50 && successfulRefreshes === 0; i += 1) {
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
  }
  assert.equal(successfulRefreshes, 1, '底层真正结算后应发起一次补偿并成功');
  assert.equal(fetchAttempts, 2);
  assert.equal(offline, false, '补偿成功后应消隐离线态');
  assert.equal(pending, null);
  assert.equal(underlying, null);
  assert.equal(refreshLock, null);
  assert.equal(retrying, false);

  // 无网冷启命中缓存：重复 initial 触发（recovery=false）不得触发任何静默请求。
  let coldOffline = true;
  let coldLoadedFromCache = true;
  let coldSilentFetches = 0;
  const coldRetryVehicleLoad = (recovery = false): void => {
    if (coldLoadedFromCache) {
      if (recovery && coldOffline) coldSilentFetches += 1;
      return;
    }
  };
  coldRetryVehicleLoad(); // 首次 active token effect
  coldRetryVehicleLoad(); // 重复 initial effect
  assert.equal(coldSilentFetches, 0, '无网冷启命中缓存时重复 initial 不得紧接静默请求');
  coldRetryVehicleLoad(true); // 真实联网恢复才允许进入静默重拉
  assert.equal(coldSilentFetches, 1);
});
