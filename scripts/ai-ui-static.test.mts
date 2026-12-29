/**
 * Issue #37 · AI 车控助手 UI 静态契约测试。
 *
 * `App.tsx` / 各 UI 屏幕依赖 react-native，Node 加载不了，只能像
 * `exp-switch-ui-static.test.mts` / `no-dynamic-classname.test.mts` 那样对源码做静态断言。
 *
 * 守这些事实：
 *  1) `App.tsx` 显式 4 Tab 分支（车控 / 状态 / 助手 / 设置），不再有兜底 else；
 *  2) 切车（含演示态提前 return 分支）与登出路径对 AI 控制器做会话隔离；
 *  3) 设置页 `03.7 // AI 车控助手` 落在 `03.6` 之后、`04` 之前；
 *  4) AI 模型配置页含 6 档思考强度、HTTPS 校验、统一 h-11 输入容器；
 *  5) 新增 UI 文件零硬编码 hex、零动态拼接 className、零引号型车型码字面量、零「三代」字样、
 *     零渐变阴影；所用图标均存在于 `Icon` 映射；
 *  6) 6 份定稿设计 HTML 已归档到 `docs/design/`。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Icon } from '../apps/mobile/src/ui/icons.ts';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const APP = join(ROOT, 'apps/mobile/App.tsx');
const SETTINGS = join(ROOT, 'apps/mobile/src/ui/screens/Settings.tsx');
const ASSISTANT = join(ROOT, 'apps/mobile/src/ui/screens/Assistant.tsx');
const AI_CONFIG = join(ROOT, 'apps/mobile/src/ui/AiConfigSheet.tsx');
const AI_CONFIRM = join(ROOT, 'apps/mobile/src/ui/AiConfirmCard.tsx');
const read = (path: string): string => readFileSync(path, 'utf8');

/**
 * 判定 `font-icon` 节点子内容是直是裸字符字面量（会渲染为豆腐块）。
 * 合法：空串，或只含 `Icon.*`、标识符与运算符的表达式（如三元 `a ? Icon.x : Icon.y`）。
 * 非法：任何非 ASCII 字符（如 `▍` U+258D、`↵`），或长度为 1 的字符串字面量（如 `'|'`）。
 */
function isFontIconViolation(inner: string): boolean {
  if (inner === '') return false;
  if (/[^\x00-\x7F]/.test(inner)) return true;
  const literals = inner.match(/(['"`])(?:\\.|(?!\1).)*\1/g) ?? [];
  return literals.some((lit) => lit.slice(1, -1).length <= 1);
}

/**
 * 扫描 `font-icon` 的 Text 节点，要求其子节点只能是 `{Icon.xxx}` 或空串。
 *
 * 背景（P1-1）：`MaterialSymbols.ttf` 的 cmap 里没有 `▍`(U+258D) 等裸 Unicode 字形，
 * 一旦把普通字符放进 `font-icon` 节点就会渲染成豆腐块。这里以「只允许 Icon.* 字形」的
 * 严格白名单代替解析 TTF cmap，同样能挡住任何裸字面量回归。
 */
function fontIconLiteralChildren(source: string): string[] {
  const out: string[] = [];
  let index = source.indexOf('font-icon');
  while (index >= 0) {
    const tagEnd = source.indexOf('>', index);
    if (tagEnd < 0) break;
    const close = source.indexOf('</Text>', tagEnd);
    const inner = source.slice(tagEnd + 1, close < 0 ? tagEnd + 200 : close).trim();
    if (isFontIconViolation(inner)) out.push(inner.replace(/\s+/g, ' ').slice(0, 60));
    index = source.indexOf('font-icon', tagEnd);
  }
  return out;
}

const UI_FILES: ReadonlyArray<[string, string]> = [
  ['Assistant.tsx', ASSISTANT],
  ['AiConfigSheet.tsx', AI_CONFIG],
  ['AiConfirmCard.tsx', AI_CONFIRM],
];

test('App.tsx 显式 4 Tab 分支（含 assistant 与 settings），不再用兜底 else', () => {
  const app = read(APP);
  assert.match(app, /tab === 'control' \?/, '缺少 control 分支');
  assert.match(app, /tab === 'status' \?/, '缺少 status 分支');
  assert.match(app, /tab === 'assistant' \?/, '缺少 assistant 分支');
  assert.match(app, /tab === 'settings' \?/, '缺少 settings 分支');
  assert.match(app, /<AssistantScreen/, '未渲染 AssistantScreen');
  assert.match(app, /<AiConfigSheet/, '未挂载 AiConfigSheet');
  // settings 分支必须在 assistant 之后，且 SettingsScreen 归其名下。
  const assistantAt = app.indexOf("tab === 'assistant' ?");
  const settingsAt = app.indexOf("tab === 'settings' ?");
  const settingsScreenAt = app.indexOf('<SettingsScreen');
  assert.ok(settingsAt > assistantAt, 'assistant 分支必须先于 settings 分支');
  assert.ok(settingsScreenAt > settingsAt, 'SettingsScreen 必须挂在 tab === settings 分支下');
});

test('切车（含演示态提前 return）与登出路径隔离 AI 会话', () => {
  const app = read(APP);
  // 真实契约：#35 冻结的 AiController 以 onVehicleChanged(vin) 承担 setActiveVehicle 语义，
  // 以 reset() 承担 clear('logout') 语义（无 setActiveVehicle/clear 方法）。
  assert.match(app, /import \{ createAiController \} from '\.\/src\/core\/ai'/, '未引入 createAiController');
  assert.match(app, /createAiController\(\{\s*getConfigSummary:/, '未按真实签名实例化控制器');
  // 演示态提前 return 分支与真实分支都要隔离（共两处 onVehicleChanged 调用）。
  const calls = app.match(/aiController\.onVehicleChanged\(/g) ?? [];
  assert.ok(calls.length >= 2, `切车隔离调用不足（需演示 + 真实两处），实际 ${calls.length}`);
  // 演示态分支必须在 return 前调用：定位 demo 分支中的 return，确认其前面出现 onVehicleChanged。
  const demoIdx = app.indexOf('if (demo?.isDemoActive()) {');
  const demoReturnIdx = app.indexOf('return;', demoIdx);
  const demoCallIdx = app.indexOf('aiController.onVehicleChanged(', demoIdx);
  assert.ok(demoIdx > 0 && demoCallIdx > demoIdx && demoCallIdx < demoReturnIdx, '演示态提前 return 分支未隔离 AI 会话');
  // 登出/登录失效路径 reset。
  assert.match(app, /aiController\.reset\(\)/, '登出/失效路径缺少 reset() 隔离');
  // 同进程直接切号分支（vehicleOwnerUid 变化）也必须 reset。
  const directSwitchIdx = app.indexOf(
    'vehicleOwnerUid.current !== null && vehicleOwnerUid.current !== uid',
  );
  assert.ok(directSwitchIdx > 0, '未找到直接切号分支');
  assert.match(
    app.slice(directSwitchIdx, directSwitchIdx + 600),
    /aiController\.reset\(\)/,
    '直接切号分支未隔离 AI 会话',
  );
  // 登出/失效同样关闭 AI 配置弹窗。
  assert.match(app, /setAiConfigSheetVisible\(false\)/, '登出/失效未关闭 AI 配置弹窗');
});

test('设置页 03.7 // AI 车控助手位于 03.6 之后、04 之前', () => {
  const src = read(SETTINGS);
  const s035 = src.indexOf('03.5 // 蓝牙数字钥匙');
  const s036 = src.indexOf('03.6 // 多车型适配实验室');
  const s037 = src.indexOf('03.7 // AI 车控助手');
  const s04 = src.indexOf('04 // 靠近自动解闭锁');
  assert.ok(s035 > 0, '缺少 03.5');
  assert.ok(s036 > s035, '缺少 03.6');
  assert.ok(s037 > s036, '03.7 必须在 03.6 之后');
  assert.ok(s04 > s037, '03.7 必须在 04 之前');
  assert.match(src, /testID="settings-open-ai-assistant"/, '缺少设置入口 testID');
  assert.match(src, /onOpenAiConfig/, '设置入口未接打开配置回调');
});

test('AI 模型配置页含 6 档思考强度、HTTPS 校验、统一 h-11', () => {
  const src = read(AI_CONFIG);
  // 6 档思考强度直接复用协议冻结的 AI_REASONING_EFFORTS，不再自建字面量列表。
  assert.match(src, /AI_REASONING_EFFORTS/, '未复用协议思考强度列表');
  assert.match(src, /AI_REASONING_EFFORTS\.map\(/, '思考强度列表未由协议常量渲染');
  // 复用协议冻结的校验/预设/掩码，而非自造列表。
  assert.match(src, /from '@xpeng\/protocol\/src\/ai-config'/, '未复用协议 ai-config');
  assert.match(src, /validateAiBaseUrl\(/, '未做 HTTPS Base URL 实时校验');
  assert.match(src, /AI_PROVIDER_PRESETS/, '未复用 6 组服务商预设');
  assert.match(src, /maskApiKey/, '未复用掩码函数');
  // 输入容器统一 h-11（44px）。
  const h11 = src.match(/h-11/g) ?? [];
  assert.ok(h11.length >= 4, `输入/按钮 h-11 数量不足（实际 ${h11.length}）`);
  assert.match(src, /ai-base-url-error/, '缺少 Base URL 非法红字提示');
  assert.match(src, /ai-test-result/, '缺少测试连接结果反馈条');
  assert.match(src, /ai-clear-config/, '缺少清除已保存配置');
});

test('新增 UI 文件零 hex、零动态 className、零车型码字面量、零「三代」、零渐变阴影', () => {
  const codeLiteral = /(['"])(?:DF|DG|DB|DC|DE|DM|DP|DS|EE|ED|EF|EH|EA|FA|FC|FE|FF|FH|FJ|FK|GA|GB|HA|HE|HR)(['"])/;
  for (const [name, path] of UI_FILES) {
    const src = read(path);
    assert.ok(!/#[0-9A-Fa-f]{3,8}\b/.test(src), `${name} 出现硬编码 hex 颜色`);
    // 动态 className 由 `no-dynamic-classname.test.mts` 统一扫描整个 src/ui，此处不再重复实现。
    assert.ok(!codeLiteral.test(src), `${name} 出现引号型车型码字面量`);
    assert.ok(!/三代/.test(src), `${name} 出现「三代」敏感字样`);
    assert.ok(!/linear-gradient|shadow-|elevation:/.test(src), `${name} 出现渐变/阴影`);
  }
});

test('新增 UI 文件所用图标均存在于 Icon 映射', () => {
  const missing: string[] = [];
  for (const [name, path] of UI_FILES) {
    const src = read(path);
    for (const m of src.matchAll(/Icon\.([a-z0-9_]+)/g)) {
      if (!(m[1] in Icon)) missing.push(`${m[1]} (${name})`);
    }
    for (const m of src.matchAll(/icon:\s*'([a-z0-9_]+)'/g)) {
      if (!(m[1] in Icon)) missing.push(`${m[1]} (${name})`);
    }
  }
  assert.deepEqual(missing, [], `缺失字形：${missing.join(', ')}`);
});

test('底部导航第 4 Tab「助手」已接入（components.tsx）', () => {
  const components = read(join(ROOT, 'apps/mobile/src/ui/components.tsx'));
  assert.match(components, /export type TabKey = 'control' \| 'status' \| 'assistant' \| 'settings'/);
  const tabAt = components.indexOf("key: 'assistant', label: '助手'");
  const settingsTabAt = components.indexOf("key: 'settings', label: '设置'");
  assert.ok(tabAt > 0, '缺少 assistant Tab 定义');
  assert.ok(settingsTabAt > tabAt, 'assistant Tab 必须排在设置之前');
});

test('font-icon 节点只渲染 Icon.* 字形（无裸 Unicode 豆腐块）', () => {
  const offenders: string[] = [];
  for (const [name, path] of UI_FILES) {
    for (const inner of fontIconLiteralChildren(read(path))) {
      offenders.push(`${name}: >${inner}<`);
    }
  }
  assert.deepEqual(offenders, [], `font-icon 节点出现非 Icon 字形：${offenders.join(' | ')}`);
});

test('助手页关键状态与交互已覆盖（流式光标 / 停止 / 老款不支持 / 离线 / 确认历史）', () => {
  const src = read(ASSISTANT);
  assert.match(src, /testID="ai-streaming-cursor"/, '缺少无字体流式光标');
  assert.match(src, /已停止生成/, '缺少 interrupted 「已停止生成」提示');
  assert.match(src, /legacyUnsupported/, '缺少老款不支持分支');
  assert.match(src, /testID="ai-offline-banner"/, '缺少离线提示条');
  assert.match(src, /testID="ai-confirm-history"/, '缺少已结算确认历史回落条');
  assert.match(src, /ai-step-progress/, '缺少多步执行进行卡');
  // 确认卡挂载必须带 ticketId key，避免复用旧卡倒计时。
  assert.match(src, /key=\{state\.pendingConfirmation\.ticket\.ticketId\}/, '确认卡未以 ticketId 作 key');
});

test('AI 模型配置页三个输入容器统一 h-11，含 L0–L3 安全分级文案', () => {
  const src = read(AI_CONFIG);
  const inputs = src.match(/<TextInput/g) ?? [];
  assert.ok(inputs.length >= 3, `TextInput 数量不足（实际 ${inputs.length}）`);
  const containers = src.match(/h-11 flex-row items-center rounded border/g) ?? [];
  assert.ok(containers.length >= 3, `h-11 输入容器不足（实际 ${containers.length}）`);
  for (const badge of ['L0 只读', 'L1 舒适', 'L2 敏感', 'L3 禁触']) {
    assert.ok(src.includes(badge), `缺少安全分级：${badge}`);
  }
  assert.match(src, /人工二次确认/, '缺少 L2 二次确认说明');
  assert.match(src, /禁触/, '缺少 L3 禁触说明');
});

test('AI 模型配置页测试连接接缝与脱敏红线', () => {
  const src = read(AI_CONFIG);
  assert.match(src, /onTestConnection/, '缺少 onTestConnection 接缝');
  assert.match(src, /redirect: 'error'/, 'fetch 未禁止重定向跟随');
  assert.match(src, /requestSeqRef/, '缺少请求序号防串包');
  assert.match(src, /AbortController/, '缺少超时中断');
  // 绝不回显原始异常信息（error.message）或响应体。
  assert.ok(!/error\.message/.test(src), '不得回显 error.message');
  assert.ok(!/\.text\(\)/.test(src), '不得读取/回显响应体');
  assert.match(src, /已保存密钥需引擎接入后验证/, '缺少已存密钥需引擎验证的中文提示');
});

test('6 份定稿设计 HTML 已归档 docs/design/', () => {
  const ids = [
    '12403c81053445aebc6d50f2b013a2f4',
    '457d7fad699a4f26af1f674675a49694',
    '21bcd85557a74a53bd08ded852662135',
    'c7356adaa1014e01a857e55dcd74344d',
    'c9d2ee30eccc425d876fbe06b13ea5c8',
    'c318163c258b49199be90ff8365a0969',
  ];
  for (const id of ids) {
    assert.ok(existsSync(join(ROOT, 'docs/design', `${id}.html`)), `缺少设计稿 ${id}.html`);
  }
});
