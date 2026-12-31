/**
 * Issue #55：私桩蓝牙直连免登录与离线全入口直达的静态接线断言。
 *
 * `App.tsx` / `Login.tsx` / `Control.tsx` 依赖 react-native，Node 无法直接加载；
 * 这里钉住关键结构：面板挂在 AppContent（登录态之外）、统一 `openCharger()` 上下文
 * 可供登录页/车控页/后续冷启动失败空态复用、入口不依赖 sessionStore 或 vehicle、
 * 私桩链路零云端请求。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const APP = join(ROOT, 'apps/mobile');
const read = (relative: string): string => readFileSync(join(APP, relative), 'utf8');

const APP_TSX = read('App.tsx');
const LOGIN = read('src/ui/screens/Login.tsx');
const CONTROL = read('src/ui/screens/Control.tsx');
const CHARGER = read('src/ui/screens/ConnectChargerSheet.tsx');

function sliceBetween(source: string, start: string, end: string): string {
  const from = source.indexOf(start);
  assert.ok(from >= 0, `找不到起点：${start}`);
  const to = source.indexOf(end, from);
  assert.ok(to > from, `找不到终点：${end}`);
  return source.slice(from, to);
}

test('ConnectChargerSheet 稳定挂载在 AppContent（Shell 之外），登录态切换不卸载', () => {
  const appContent = sliceBetween(APP_TSX, 'function AppContent()', 'export default function App()');
  const shell = APP_TSX.slice(APP_TSX.indexOf('function Shell('));

  // 面板状态与统一拉起入口都在 AppContent。
  assert.match(appContent, /const \[chargerVisible, setChargerVisible\] = useState\(false\)/);
  assert.match(appContent, /const openCharger = useCallback\(\(\) => setChargerVisible\(true\), \[\]\)/);
  assert.match(appContent, /<ChargerProvider openCharger=\{openCharger\}>/);
  assert.match(appContent, /<Shell onOpenAdbPush=/);
  assert.match(appContent, /<ConnectChargerSheet/);
  assert.match(appContent, /visible=\{chargerVisible\}/);
  assert.match(appContent, /onClose=\{closeCharger\}/);
  assert.match(appContent, /onChargingSettled=\{\(\) => \{/);

  // Provider 同时包住 Shell（含未来冷启动失败空态）与面板；面板不再挂在 Shell 内。
  const providerStart = appContent.indexOf('<ChargerProvider');
  const providerEnd = appContent.indexOf('</ChargerProvider>');
  assert.ok(providerStart >= 0, '缺少 ChargerProvider 起始标签');
  assert.ok(providerEnd > providerStart, '缺少 ChargerProvider 结束标签');
  const shellAt = appContent.indexOf('<Shell');
  const sheetAt = appContent.indexOf('<ConnectChargerSheet');
  assert.ok(shellAt > providerStart && shellAt < providerEnd, 'Shell 必须在 ChargerProvider 范围内');
  assert.ok(
    sheetAt > providerStart && sheetAt < providerEnd,
    'ConnectChargerSheet 必须在 ChargerProvider 范围内',
  );
  assert.ok(!shell.includes('<ConnectChargerSheet'), 'ConnectChargerSheet 不应再挂在 Shell 内');
  assert.ok(!shell.includes('chargerVisible'), 'Shell 不应再持有充电桩面板可见态');
  assert.ok(!APP_TSX.includes('onConnectCharger'), 'App.tsx 不应再保留旧的 onConnectCharger 局部接线');
});

test('loading 与 active 无车分支都在转圈下方提供免登录私桩入口', () => {
  const shell = APP_TSX.slice(APP_TSX.indexOf('function Shell('));
  assert.match(shell, /const openCharger = useOpenCharger\(\);/);

  // loading 分支：转圈下方是同一个免登录私桩入口。
  const loadingBranch = sliceBetween(
    shell,
    "if (session.kind === 'loading') {",
    "if (session.kind === 'anonymous' || session.kind === 'relogin') {",
  );
  assert.match(loadingBranch, /<SpinnerIcon \/>/);
  assert.match(loadingBranch, /<OfflineChargerEntry onPress=\{openCharger\} \/>/);

  // active 但车辆尚未就绪的分支：同样提供入口，不提前实现 #56 失败空态。
  const noVehicleBranch = sliceBetween(
    shell,
    '{!vehicle ? (',
    ") : tab === 'control' ? (",
  );
  assert.match(noVehicleBranch, /<SpinnerIcon \/>/);
  assert.match(noVehicleBranch, /<OfflineChargerEntry onPress=\{openCharger\} \/>/);

  // 共用入口组件：文案与语义色与 Login.tsx 一致，明暗主题均可读。
  const entry = sliceBetween(APP_TSX, 'function OfflineChargerEntry(', 'function Shell(');
  assert.match(entry, />\s*直连小鹏蓝牙私桩（免登录）\s*</);
  assert.match(entry, /bg-surface-container-low/);
  assert.match(entry, /text-on-surface/);
  assert.match(entry, /border-outline/);
});

test('openCharger 上下文导出并可被 Login / Control / 未来冷启动失败空态直接调用', () => {
  assert.match(CHARGER, /const OpenChargerContext = createContext<\(\(\) => void\) \| null>\(null\)/);
  assert.match(CHARGER, /export function ChargerProvider\(/);
  assert.match(CHARGER, /export function useOpenCharger\(\): \(\) => void/);
  assert.match(CHARGER, /useContext\(OpenChargerContext\)/);
  assert.match(
    APP_TSX,
    /import \{ ChargerProvider, ConnectChargerSheet, useOpenCharger \} from '\.\/src\/ui\/screens\/ConnectChargerSheet'/,
  );

  // 登录页与车控页都从同一模块取用统一入口。
  assert.match(LOGIN, /import \{ useOpenCharger \} from '\.\/ConnectChargerSheet'/);
  assert.match(LOGIN, /const openCharger = useOpenCharger\(\);/);
  assert.match(CONTROL, /import \{ useOpenCharger \} from '\.\/ConnectChargerSheet'/);
  assert.match(CONTROL, /const openCharger = useOpenCharger\(\);/);

  // 未来 #56 的冷启动失败空态页在 Shell 内即可用 useOpenCharger；Provider 在 Shell 外层。
  assert.match(CHARGER, /useOpenCharger 必须在 ChargerProvider 内使用/);
});

test('Login.tsx 提供「直连小鹏蓝牙私桩（免登录）」次级入口且入口块不依赖账号/车辆', () => {
  const entryAt = LOGIN.indexOf('accessibilityLabel="直连小鹏蓝牙私桩（免登录）"');
  assert.ok(entryAt > 0, '登录页缺少免登录私桩入口');
  assert.match(LOGIN, />\s*直连小鹏蓝牙私桩（免登录）\s*</);
  assert.match(LOGIN, /蓝牙直连 XPAC 充电桩 · 无需登录与联网/);

  // 入口块：onPress 直接走统一 openCharger，不触碰 sessionStore / vehicle。
  const keycapStart = LOGIN.lastIndexOf('<Keycap', entryAt);
  const keycapEnd = LOGIN.indexOf('</Keycap>', entryAt);
  assert.ok(keycapStart > 0 && keycapEnd > entryAt, '找不到私桩入口 Keycap 块');
  const entryBlock = LOGIN.slice(keycapStart, keycapEnd);
  assert.match(entryBlock, /onPress=\{openCharger\}/);
  assert.ok(!entryBlock.includes('sessionStore'), '私桩入口块不得依赖 sessionStore');
  assert.ok(!entryBlock.includes('vehicle'), '私桩入口块不得依赖 vehicle');

  // 明暗双主题语义色（不硬编码浅/深底色）。
  assert.match(entryBlock, /bg-surface-container-low/);
  assert.match(entryBlock, /text-on-surface/);
  assert.match(entryBlock, /text-on-surface-variant/);
});

test('Control.tsx 充电桩入口只调用统一 openCharger()，不依赖 sessionStore 或 vehicle', () => {
  const featureAt = CONTROL.indexOf('label="连接充电桩·蓝牙"');
  assert.ok(featureAt > 0, '车控页缺少充电桩入口');
  const cellStart = CONTROL.lastIndexOf('<FeatureCell', featureAt);
  const cellEnd = CONTROL.indexOf('/>', featureAt);
  assert.ok(cellStart > 0 && cellEnd > featureAt, '找不到充电桩 FeatureCell 块');
  const cellBlock = CONTROL.slice(cellStart, cellEnd);
  assert.match(cellBlock, /onPress=\{openCharger\}/);
  assert.ok(!cellBlock.includes('vehicle'), '充电桩入口不得依赖 vehicle');
  assert.ok(!cellBlock.includes('sessionStore'), '充电桩入口不得依赖 sessionStore');

  assert.ok(!CONTROL.includes('sessionStore'), 'Control.tsx 充电桩入口不应引入 sessionStore');
  assert.ok(!CONTROL.includes('onConnectCharger'), 'Control.tsx 不应再使用旧的局部回调');
});

test('私桩面板与 connectPile 全程零云端请求、零账号依赖', () => {
  // ConnectChargerSheet 只使用 bleLink 权限/扫描与 connectPile 蓝牙链路。
  for (const forbidden of [
    'sessionStore',
    'carLink',
    'src/core/session',
    'xpLog',
    'api.call',
    'fetch(',
    'http://',
    'https://',
  ]) {
    assert.ok(!CHARGER.includes(forbidden), `ConnectChargerSheet 不应出现云端/账号依赖：${forbidden}`);
  }
  assert.match(CHARGER, /bleLink\.requestPermissions\(\)/);
  assert.match(CHARGER, /bleLink\.scan\(6000\)/);
  assert.match(CHARGER, /device\.name\?\.startsWith\(PILE_NAME_PREFIX\)/);
  assert.match(CHARGER, /const PILE_NAME_PREFIX = 'XPAC'/);
  // 未登录态无 auth 参数：connectPile 内部 beginBleOperation 对 human 直通。
  assert.match(CHARGER, /const handshake = await connectPile\(found\.mac\)/);
  assert.ok(!/connectPile\([^)]*auth/.test(CHARGER), '私桩连接不得传账号/agent auth');

  // 关闭/重连/断链释放链路。
  assert.match(CHARGER, /await previous\.transport\.disconnect\(\)/);
  assert.match(CHARGER, /handshake\.transport\.onDrop\(/);
  assert.match(CHARGER, /sessionToken\.current \+= 1/);
  assert.match(CHARGER, /if \(session\) void session\.transport\.disconnect\(\)\.catch\(\(\) => \{\}\)/);

  // 原生 ready() 只校验蓝牙权限与系统开关，不碰账号态或云端。
  const module = readFileSync(
    join(APP, 'android/app/src/main/java/com/logiconsole/xpcarinfo/bridge/XpengBleModule.kt'),
    'utf8',
  );
  assert.match(module, /private fun ready\(p: Promise\): Boolean \{/);
  assert.match(module, /p\.reject\("E_PERMISSION", "Bluetooth permission required"\)/);
  assert.match(module, /p\.reject\("E_BLUETOOTH_OFF", "Bluetooth is off or unsupported"\)/);
  assert.match(module, /@ReactMethod fun scan\(timeoutMs: Double, p: Promise\)/);
  assert.match(module, /@ReactMethod fun connectProfile\(/);
});
