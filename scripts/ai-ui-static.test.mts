/**
 * Issue #37 · AI 车控助手 UI 静态契约测试。
 *
 * `App.tsx` / 各 UI 屏幕依赖 react-native，Node 加载不了，只能像
 * `exp-switch-ui-static.test.mts` / `no-dynamic-classname.test.mts` 那样对源码做静态断言。
 *
 * 守这些事实：
 *  1) `App.tsx` 显式 4 Tab 分支（车控 / 状态 / 助手 / 设置），不再有兜底 else；
 *  2) 切车（含演示态提前 return 分支）与登出路径对 AI 控制器做会话隔离；
 *  3) 设置页与 PR #39 四组重排融洽：AI 入口落在「偏好与扩展」组，且不带回旧 `NN //` 编号；
 *  4) AI 模型配置页含 6 档思考强度、HTTPS origin 显式解析、统一 h-11 输入容器、
 *     真实 `testAiConnection` 接线、跨源 Base URL 护栏与三按钮共享 `busy` 互斥；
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
  assert.match(
    app,
    /import \{[^}]*\bcreateAiController\b[^}]*\} from '\.\/src\/core\/ai'/,
    '未引入 createAiController',
  );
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
    app.slice(directSwitchIdx, directSwitchIdx + 1200),
    /aiController\.reset\(\)/,
    '直接切号分支未隔离 AI 会话',
  );
  // 登出/失效同样关闭 AI 配置弹窗。
  assert.match(app, /setAiConfigSheetVisible\(false\)/, '登出/失效未关闭 AI 配置弹窗');
});

test('设置页 AI 入口融入 PR #39 四组重排（偏好与扩展）且不带回旧编号', () => {
  const src = read(SETTINGS);
  const gVehicles = src.indexOf('<Group label="车辆与钥匙">');
  const gPrefs = src.indexOf('<Group label="偏好与扩展">');
  const gArchive = src.indexOf('<Group label="车辆档案与账户">');
  const gDiag = src.indexOf('<Group label="诊断与关于">');
  assert.ok(gVehicles > 0, '缺少「车辆与钥匙」分组');
  assert.ok(gPrefs > gVehicles, '「偏好与扩展」必须在「车辆与钥匙」之后');
  assert.ok(gArchive > gPrefs, '「车辆档案与账户」必须在「偏好与扩展」之后');
  assert.ok(gDiag > gArchive, '「诊断与关于」必须在「车辆档案与账户」之后');
  // AI 入口必须位于「偏好与扩展」组内（在下一组开始之前）。
  const entry = src.indexOf('testID="settings-open-ai-assistant"');
  assert.ok(entry > gPrefs, 'AI 车控助手入口必须在「偏好与扩展」组内');
  assert.ok(entry < gArchive, 'AI 车控助手入口不得出现在后续分组中');
  assert.match(src, /onOpenAiConfig/, '设置入口未接打开配置回调');
  // 不把 PR #39 已去掉的旧 `NN //` 分组风格带回。
  assert.ok(!/03\.7 \/\//.test(src), '不得恢复旧 03.7 // 编号风格');
  assert.ok(!/Section title="03\.7/.test(src), '不得使用旧编号 Section 包裹 AI 入口');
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

test('底部导航第 4 Tab「助手」已接入且保留 PR #39 顶部橙条风格（components.tsx）', () => {
  const components = read(join(ROOT, 'apps/mobile/src/ui/components.tsx'));
  assert.match(components, /export type TabKey = 'control' \| 'status' \| 'assistant' \| 'settings'/);
  const tabAt = components.indexOf("key: 'assistant', label: '助手'");
  const settingsTabAt = components.indexOf("key: 'settings', label: '设置'");
  assert.ok(tabAt > 0, '缺少 assistant Tab 定义');
  assert.ok(settingsTabAt > tabAt, 'assistant Tab 必须排在设置之前');
  // PR #39：去反色，改顶部 2px 橙条 + 高亮；四等分 flex-1 保留。
  assert.match(components, /className="absolute top-0 left-0 right-0 h-\[2px\]"/, '缺少顶部 2px 橙条');
  assert.match(components, /backgroundColor: palette\.accent/, '橙条未使用 accent Token');
  assert.match(components, /className="flex-1 items-center justify-center active:translate-y-\[1px\]"/, 'Tab 未四等分');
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
  // R2 P2-3：未配置时同步清掉本地已结算确认历史，防同车重配后残留。
  assert.match(
    src,
    /if \(!summary\.configured\) setSettledConfirm\(null\)/,
    '未配置时未清空 settledConfirm 历史',
  );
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

test('AI 模型配置页已接通 #36 真实 testAiConnection，无裸 fetch 回退', () => {
  const app = read(APP);
  const src = read(AI_CONFIG);
  // App 接线：导入并注入 testAiConnection(draft)。
  assert.match(
    app,
    /import \{ createAiController, testAiConnection \} from '\.\/src\/core\/ai'/,
    'App 未引入 testAiConnection',
  );
  assert.match(app, /onTestConnection=\{\(draft\) => testAiConnection\(draft\)\}/, 'App 未接通 onTestConnection');
  // 配置页：onTestConnection 为必填接缝，调用 #36 引擎。
  assert.match(src, /onTestConnection: \(draft: AiProviderConfig\) => Promise<AiTestResult>/, 'onTestConnection 应为必填实接缝');
  assert.ok(!/onTestConnection\?:/.test(src), 'onTestConnection 不应再是可选的旧接缝');
  assert.match(src, /await onTestConnection\(\{/, '测试连接未调用注入的 #36 引擎');
  // 裸 fetch 回退路径已按最小充分原则清理。
  assert.ok(!/\bfetch\(/.test(src), '不得保留裸 fetch 回退路径');
  assert.ok(!/AbortController/.test(src), '不得自建 AbortController（应由 #36 管理）');
  assert.ok(!/redirect: 'error'/.test(src), '不得保留已废弃的 fetch redirect 选项');
  assert.ok(!/error\.message/.test(src), '不得回显 error.message');
  assert.ok(!/\.text\(\)/.test(src), '不得读取/回显响应体');
});

test('AI 模型配置页三项边界收口（跨源护栏 / 全控制字符 / busy 互斥）', () => {
  const src = read(AI_CONFIG);
  // 复用 #36 显式 origin 归一（不用 RN 脆弱的 URL）。
  assert.match(src, /import \{ normalizedHttpsOrigin \} from '\.\.\/core\/ai\/tool-engine'/, '未复用显式 origin 归一');
  assert.ok(!/new URL\(/.test(src), '不得依赖 RN 的 new URL()');
  assert.match(src, /ORIGIN_CHANGED_MESSAGE/, '缺少跨源变更拦截文案');
  assert.match(src, /Base URL 来源已变更/, '缺少跨源变更中文提示');
  assert.match(src, /testID="ai-origin-change-hint"/, '缺少跨源变更行内提示');
  assert.match(src, /originChangedBlocked/, '缺少跨源拦截派生量');
  // API Key 全 ASCII 控制字符拦截。
  assert.ok(src.includes('[\\u0000-\\u001f\\u007f]'), '缺少全 ASCII 控制字符校验');
  assert.ok(!/\[\\r\\n\]/.test(src), '仍残留旧 CRLF 校验');
  // 三按钮共享 busy 互斥禁用；测试/保存还须同时按跨源护栏禁用。
  assert.match(src, /const busy = testing \|\| saving \|\| clearing/, '未定义三态共享 busy');
  const crossDisabled = src.match(/disabled=\{busy \|\| urlInvalid \|\| originChangedBlocked\}/g) ?? [];
  assert.equal(crossDisabled.length, 2, '测试/保存按钮须同时按 originChangedBlocked 禁用');
  const crossOpacity = src.match(/opacity: busy \|\| urlInvalid \|\| originChangedBlocked \? 0\.45 : 1/g) ?? [];
  assert.equal(crossOpacity.length, 2, '测试/保存按钮置灰透明度须含 originChangedBlocked');
  assert.match(src, /disabled=\{busy\}/, '清除未按 busy 禁用');
});

test('AI 模型配置页同步锁与关窗清理（R3-Int P1-4 / P2-3）', () => {
  const src = read(AI_CONFIG);
  assert.match(src, /const busyRef = useRef\(false\)/, '缺少同步互斥锁 busyRef');
  const lockChecks = src.match(/if \(busyRef\.current\) return;/g) ?? [];
  assert.ok(lockChecks.length >= 3, `三个入口未均先判 busyRef（实际 ${lockChecks.length}）`);
  const lockSets = src.match(/busyRef\.current = true;/g) ?? [];
  assert.ok(lockSets.length >= 3, `三个入口未均立即置锁（实际 ${lockSets.length}）`);
  assert.match(src, /busyRef\.current = false;/, '关窗/卸载未释锁');
  // 关窗清理未保存明文 Key 与显隐状态。
  const hiddenIdx = src.indexOf('if (!visible) {');
  assert.ok(hiddenIdx > 0, '缺少 !visible 分支');
  const hiddenBlock = src.slice(hiddenIdx, hiddenIdx + 320);
  assert.match(hiddenBlock, /setApiKeyInput\(''\)/, '关窗未清空未保存 apiKeyInput');
  assert.match(hiddenBlock, /setShowKey\(false\)/, '关窗未重置 Key 显隐状态');
  // 删去闭包内恒真的 visible 判断。
  assert.ok(!/\|\| !visible/.test(src), 'runTestConnection 残留 !visible 闭包判断');
  assert.ok(!/&& visible/.test(src), 'runTestConnection 残留 && visible 闭包判断');
  // 控制字符校验同时覆盖 apiKeyInput 与 model。
  const controlCharChecks = src.match(/\[\\u0000-\\u001f\\u007f\]/g) ?? [];
  assert.ok(controlCharChecks.length >= 2, `控制字符校验应同时覆盖 apiKey 与 model（实际 ${controlCharChecks.length}）`);
  assert.match(src, /模型名称 \(Model ID\) 不能包含控制字符/, '缺少 model 控制字符提示');
});

test('App 已为 #36 控制器接线车辆上下文与最新读数', () => {
  const app = read(APP);
  assert.match(app, /const aiRuntimeContext/, '缺少模块级 AI 运行时上下文 holder');
  assert.match(app, /vehicleProvider: \(\) => \{/, '未注入 vehicleProvider');
  assert.match(app, /getVehicleStatus: \(\) => aiRuntimeContext\.status/, '未注入 getVehicleStatus');
  // P1-1：订阅 MQTT 遥测，慢回报才能提前转 confirmed。
  assert.match(
    app,
    /subscribeVehicleStatus: \(listener\) => carLink\.subscribeStatus\(listener\)/,
    '未注入 subscribeVehicleStatus',
  );
  // P1-2：仅在 active 且车辆归属 uid 与登录 uid 一致时写入 holder。
  assert.match(
    app,
    /if \(session\.kind !== 'active' \|\| vehicleOwnerUid\.current !== session\.session\.uid\) return;/,
    '同步 effect 缺少会话/归属 uid 守卫',
  );
  assert.match(app, /aiRuntimeContext\.isOwner = profile !== null && profile\.type === 1/, '未同步车主身份');
  // P1-2：登出/失效、直接切号、切车都应同步复位/更新 holder。
  const logoutIdx = app.indexOf('// 登出/登录失效（含退出演示触发的 logout）');
  assert.ok(logoutIdx > 0, '未找到登出隔离分支');
  const logoutBlock = app.slice(logoutIdx, logoutIdx + 1200);
  assert.match(logoutBlock, /setProfile\(null\)/, '登出/失效未清 profile');
  assert.match(logoutBlock, /setStatus\(null\)/, '登出/失效未清 status');
  assert.match(logoutBlock, /aiRuntimeContext\.vehicle = null/, '登出/失效未同步复位 aiRuntimeContext.vehicle');
  assert.match(logoutBlock, /aiController\.reset\(\)/, '登出/失效未隔离 AI 会话');
  const switchAccIdx = app.indexOf('// 同进程直接切号');
  assert.ok(switchAccIdx > 0, '未找到直接切号分支');
  const switchAccBlock = app.slice(switchAccIdx, switchAccIdx + 800);
  assert.match(switchAccBlock, /setProfile\(null\)/, '直接切号未清 profile');
  assert.match(switchAccBlock, /setStatus\(null\)/, '直接切号未清 status');
  assert.match(switchAccBlock, /aiRuntimeContext\.isOwner = false/, '直接切号未同步复位 aiRuntimeContext.isOwner');
  const nextCtxSets = app.match(/aiRuntimeContext\.vehicle = next;/g) ?? [];
  assert.ok(nextCtxSets.length >= 2, '切车（Demo/真实）未在 onVehicleChanged 前同步 vehicle');
  assert.match(
    app,
    /aiRuntimeContext\.vehicle = selected \?\? null;[\s\S]{0,400}aiController\.onVehicleChanged\(selected\?\.vin \?\? null\)/,
    'Demo 初载未在 onVehicleChanged 前同步上下文',
  );
  // P2-2：清除配置时显式复位空摘要（兼容无原生模块降级路径）。
  assert.match(app, /const EMPTY_AI_CONFIG_SUMMARY: AiConfigSummary/, '缺少未配置空摘要常量');
  assert.match(app, /setAiConfigSummary\(EMPTY_AI_CONFIG_SUMMARY\)/, 'onCleared 未复位空摘要');
  // P2-4：依赖数组不再残留模块级单例。
  assert.ok(!/,\s*aiController\]\);/.test(app), 'switchToVehicle 依赖数组残留 aiController');
  // 模块级单例：不得再出现 useMemo 创建或 dispose 清理。
  assert.ok(!/aiController\.dispose\(\)/.test(app), '单例不得 dispose');
  assert.ok(!/useMemo\(\s*\(\) => createAiController/.test(app), '不得用 useMemo 重建控制器');
});

test('步骤结果轻量格式化，避免直接展示 JSON.stringify 原串（R3-Int P2-5）', () => {
  const src = read(ASSISTANT);
  assert.match(src, /function formatStepResult\(/, '缺少步骤结果格式化 helper');
  assert.match(src, /text\.startsWith\('\{'\)/, '应仅对 { 开头字符串尝试 JSON.parse');
  const usages = src.match(/formatStepResult\(step\.result, /g) ?? [];
  assert.ok(usages.length >= 2, `done/error 副标题未均使用 formatStepResult（实际 ${usages.length}）`);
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

test('AiConfigSheet 信息共享与隐私权限分组：双 HardwareSwitch 独立绑定、串行落盘与确认值回滚', () => {
  const src = read(AI_CONFIG);
  assert.match(src, /03 \/\/ 信息共享与隐私权限/, '缺少「信息共享与隐私权限」独立分组');
  assert.match(src, /import \{[^}]*\bHardwareSwitch\b[^}]*\} from '\.\/components'/, '未复用 components 的 HardwareSwitch');
  assert.match(src, /共享位置与室外天气/, '缺少位置与天气共享开关标题');
  assert.match(src, /开启后助手可查看车辆与手机位置、人车距离、常用地点，并按需以公里级粗略区域查询室外温度与天气；关闭时底层直接阻断/);
  assert.match(src, /共享当前 Wi-Fi 名称/, '缺少 Wi-Fi 名称共享开关标题');
  assert.match(src, /开启后助手可查看当前连接的 Wi-Fi 名称及是否命中自动解闭锁例外规则；受系统限制需已开启精确定位与定位开关/);

  // 两个 HardwareSwitch 必须分别绑定不同隐私键（allowLocation / allowWifi）及各自回调。
  const switchBlocks = src.match(/<HardwareSwitch[\s\S]*?\/>/g) ?? [];
  assert.equal(switchBlocks.length, 2, `两个隐私开关必须复用 HardwareSwitch（实际 ${switchBlocks.length}）`);
  const locationSwitch = switchBlocks.find((block) => /value=\{privacy\.allowLocation\}/.test(block));
  const wifiSwitch = switchBlocks.find((block) => /value=\{privacy\.allowWifi\}/.test(block));
  assert.ok(locationSwitch, '缺少绑定 allowLocation 的 HardwareSwitch');
  assert.ok(wifiSwitch, '缺少绑定 allowWifi 的 HardwareSwitch');
  assert.match(locationSwitch, /togglePrivacy\('allowLocation', next\)/, '位置开关未绑定 allowLocation 回调');
  assert.match(wifiSwitch, /togglePrivacy\('allowWifi', next\)/, 'Wi-Fi 开关未绑定 allowWifi 回调');
  assert.ok(!/allowWifi/.test(locationSwitch), '位置开关不得绑定 Wi-Fi 隐私键');
  assert.ok(!/allowLocation/.test(wifiSwitch), 'Wi-Fi 开关不得绑定位置隐私键');
  for (const [name, block] of [['位置开关', locationSwitch], ['Wi-Fi 开关', wifiSwitch]] as const) {
    assert.match(block, /disabled=\{!privacyReady \|\| privacyBusy\}/, `${name} 未在初读/写入期间禁用`);
  }

  // 两枚开关的实际可点击节点是外层单层 Pressable（48dp 热区），内层 HardwareSwitch 仅视觉并从无障碍树隐藏。
  const groupStart = src.indexOf('03 // 信息共享与隐私权限');
  const groupEnd = src.indexOf('04 // 安全与隐私说明', groupStart);
  assert.ok(groupStart > 0 && groupEnd > groupStart, '缺少「信息共享与隐私权限」分组源码区间');
  const groupSrc = src.slice(groupStart, groupEnd);
  const switchPressables = groupSrc.match(/<Pressable[\s\S]*?accessibilityRole="switch"[\s\S]*?<\/Pressable>/g) ?? [];
  assert.equal(switchPressables.length, 2, `隐私分组必须有且仅有 2 个外层 switch 可点击节点（实际 ${switchPressables.length}）`);
  const locationTarget = switchPressables.find(
    (block) => /allowLocation/.test(block) && /共享位置与室外天气/.test(block),
  );
  const wifiTarget = switchPressables.find(
    (block) => /allowWifi/.test(block) && /共享当前 Wi-Fi 名称/.test(block),
  );
  assert.ok(locationTarget, '缺少绑定 allowLocation 的外层 switch Pressable');
  assert.ok(wifiTarget, '缺少绑定 allowWifi 的外层 switch Pressable');
  for (const [name, block, key, label] of [
    ['位置开关', locationTarget, 'allowLocation', '共享位置与室外天气'],
    ['Wi-Fi 开关', wifiTarget, 'allowWifi', '共享当前 Wi-Fi 名称'],
  ] as const) {
    assert.equal(
      (block.match(/accessibilityRole="switch"/g) ?? []).length,
      1,
      `${name} 外层节点必须只有一个 switch 无障碍角色`,
    );
    assert.match(block, /accessibilityState=\{\{ checked: privacy\.(allowLocation|allowWifi), disabled: !privacyReady \|\| privacyBusy \}\}/, `${name} 缺少完整 switch 状态`);
    assert.match(block, /disabled=\{!privacyReady \|\| privacyBusy\}/, `${name} 外层节点未同步禁用态`);
    assert.match(block, /style=\{\{ minHeight: 48, minWidth: 56, justifyContent: 'center' \}\}/, `${name} 可点击节点热区未达到 48dp`);
    assert.ok(
      block.includes(`void togglePrivacy('${key}', !privacy.${key})`),
      `${name} onPress 未触发同一切换回调`,
    );
    assert.match(block, new RegExp(`accessibilityLabel="${label}"`), `${name} 缺少无障碍标签`);
    assert.match(block, /<View pointerEvents="none" importantForAccessibility="no-hide-descendants">/, `${name} 内层视觉开关未从无障碍树隐藏`);
    assert.match(block, /<HardwareSwitch/, `${name} 未复用 HardwareSwitch 作为视觉呈现`);
  }

  const toggleStart = src.indexOf('const togglePrivacy');
  const toggleEnd = src.indexOf('const anyPrivacyEnabled', toggleStart);
  assert.ok(toggleStart > 0 && toggleEnd > toggleStart, '缺少 togglePrivacy 处理');
  const toggleBlock = src.slice(toggleStart, toggleEnd);
  assert.match(toggleBlock, /aiConfigStore\.setPrivacySettings\(/, '隐私开关未即时调用 setPrivacySettings');
  assert.match(toggleBlock, /if \(privacyWriteInFlightRef\.current \|\| !privacyReadyRef\.current\) return;/, '缺少同步写入锁与初读完成守卫');
  assert.match(toggleBlock, /privacyWriteInFlightRef\.current = true;/, '写入前未立即置同步锁');
  assert.match(toggleBlock, /const saved = await aiConfigStore\.setPrivacySettings\(patch\);/, '未等待 setPrivacySettings 结果');
  assert.ok(!/\bsaveConfig\s*\(/.test(toggleBlock), '隐私开关不得走 saveConfig 表单流');
  assert.ok(!/\bvalidateInputs\s*\(/.test(toggleBlock), '隐私开关不得触发连接参数/API Key 校验');
  assert.ok(!/\bgetApiKey\b/.test(toggleBlock), '隐私开关不得依赖 API Key');
  assert.ok(!/previous\s*=\s*privacy\[key\]/.test(toggleBlock), '不得用乐观旧值作为失败回滚目标');
  assert.match(toggleBlock, /catch\s*\{[\s\S]*?setPrivacy\(\{ \.\.\.confirmedPrivacyRef\.current \}\)/, 'reject 时未回滚到最近已确认持久化状态');
  assert.match(toggleBlock, /setPrivacyError\('隐私开关保存失败，已恢复原状态，请稍后重试'\)/, '失败时缺少温和内嵌错误提示');
  assert.match(
    toggleBlock,
    /finally\s*\{[\s\S]*?privacyWriteInFlightRef\.current = false;[\s\S]*?setPrivacyBusy\(false\);[\s\S]*?setPrivacy\(\{ \.\.\.confirmedPrivacyRef\.current \}\);/,
    'finally 未释放写入锁并同步确认值与 UI 状态',
  );
  assert.match(src, /testID="ai-privacy-error"/, '缺少内嵌隐私保存失败提示条');

  // 已确认状态基准：初始读、成功写入与锁外订阅均更新 confirmedPrivacyRef。
  assert.match(src, /const confirmedPrivacyRef = useRef<AiPrivacySettings>/, '缺少 confirmedPrivacyRef');
  assert.match(src, /const privacyWriteInFlightRef = useRef\(false\);/, '缺少 privacyWriteInFlightRef 同步锁');
  assert.match(src, /const \[privacyBusy, setPrivacyBusy\] = useState\(false\);/, '缺少 privacyBusy 禁用态');
  assert.match(
    src,
    /const next = await aiConfigStore\.getPrivacySettings\(\);[\s\S]{0,240}?confirmedPrivacyRef\.current = \{ \.\.\.next \};/,
    '初始/前台同步未更新 confirmedPrivacyRef',
  );
  assert.match(
    src,
    /subscribePrivacySettings\(\(next\) => \{[\s\S]*?if \(cancelled \|\| privacyWriteInFlightRef\.current\) return;[\s\S]*?confirmedPrivacyRef\.current = confirmed;[\s\S]*?setPrivacy\(confirmed\);/,
    '订阅回包未在写入锁外更新已确认值与 UI',
  );

  // 正常测试连接/保存/清除配置均不得调用 setPrivacySettings 或重置隐私开关。
  const testStart = src.indexOf('const runTestConnection = async');
  const saveStart = src.indexOf('const saveConfig = async');
  const clearStart = src.indexOf('const clearConfig = async');
  const toggleStartAgain = src.indexOf('const togglePrivacy = async');
  assert.ok(testStart > 0 && saveStart > testStart, '缺少测试连接函数');
  assert.ok(clearStart > saveStart, '缺少保存配置函数');
  assert.ok(toggleStartAgain > clearStart, '缺少清除配置函数');
  const configBlocks: ReadonlyArray<[string, string]> = [
    ['测试连接', src.slice(testStart, saveStart)],
    ['保存配置', src.slice(saveStart, clearStart)],
    ['清除配置', src.slice(clearStart, toggleStartAgain)],
  ];
  for (const [name, block] of configBlocks) {
    assert.ok(block.length > 0, `缺少${name}函数体`);
    assert.ok(!/setPrivacySettings\s*\(/.test(block), `${name}不得调用 setPrivacySettings`);
    assert.ok(!/\bsetPrivacy\s*\(/.test(block), `${name}不得重置隐私开关 UI 状态`);
  }
});

test('AiConfigSheet 非阻断权限检测：只读 permissionStatus + 去系统设置 + 回前台复查', () => {
  const src = read(AI_CONFIG);
  assert.match(src, /NativeModules[\s\S]{0,160}XpengWifiLocation/, '未复用 NativeModules.XpengWifiLocation');
  const refreshStart = src.indexOf('const refreshPermissionStatus');
  const refreshEnd = src.indexOf('// 打开弹窗 / 回到前台', refreshStart);
  assert.ok(refreshStart > 0 && refreshEnd > refreshStart, '缺少 refreshPermissionStatus 实际实现');
  const refreshBlock = src.slice(refreshStart, refreshEnd);
  assert.match(refreshBlock, /NativeModules as \{ XpengWifiLocation\?: WifiLocationPermissionNative \}/, '实际调用点未解析 XpengWifiLocation');
  assert.match(refreshBlock, /await wifiLocation\.permissionStatus\(\)/, '实际调用点未只读调用既有 permissionStatus()');
  assert.ok(!/requestPermissions\s*\(/.test(refreshBlock), '权限检测不得调用 requestPermissions');
  assert.ok(!/requestPermissions\s*\(/.test(src), '不得调用 requestPermissions 反复强弹系统权限框');
  assert.ok(!/Alert\.alert/.test(src), '权限引导必须内嵌非阻断，不得 Alert 强弹');
  assert.match(src, /Linking\.openSettings\(\)/, '缺少前往系统设置按钮接线');
  assert.match(src, /AppState\.addEventListener\('change'/, '缺少 AppState 前台监听');
  assert.match(src, /state === 'active'\) void syncFromStoreAndSystem\(\)/, '回前台未复查隐私与系统权限');
  assert.match(src, /aiConfigStore\.getPrivacySettings\(\)/, '打开弹窗/回前台未同步 getPrivacySettings');
  assert.match(src, /aiConfigStore\.subscribePrivacySettings\(/, '未订阅隐私设置变化');
  assert.match(src, /const anyPrivacyEnabled = privacy\.allowLocation \|\| privacy\.allowWifi/, '权限提示未受任一隐私开关门控');
  assert.match(src, /const missingPrecise = permissionStatus !== null && !permissionStatus\.precise/, '未检测精确定位缺失');
  assert.match(src, /const locationDisabled = permissionStatus !== null && !permissionStatus\.locationEnabled/, '未检测系统定位总开关关闭');
  assert.match(src, /未授予精确定位权限，且系统定位总开关已关闭/, '缺少两者都缺的明确文案');
  assert.match(src, /未授予精确定位权限/, '缺少精确定位缺失文案');
  assert.match(src, /系统定位总开关已关闭/, '缺少系统定位总开关关闭文案');
  assert.match(src, /testID="ai-permission-hint"/, '缺少内嵌权限提示条');
  assert.match(src, /testID="ai-open-system-settings"/, '缺少前往系统设置按钮');
  assert.match(src, /前往系统设置/, '缺少前往系统设置按钮文案');
  // 底部隐私边界说明同步为事实准确口径：API Key 仅向所选服务商鉴权，不列入「永不外发」。
  assert.match(src, /完整车架号、车牌、令牌与蓝牙密钥永不外发；位置与 Wi-Fi 名称默认关闭，仅在设置中主动开启后按需提供/);
  assert.match(src, /API 密钥仅用于所选模型服务商接口鉴权，不写入对话内容或发往其他第三方/);
  assert.ok(!/永不外发：[^\n]*API 密钥/.test(src), '不得再把 API 密钥列进「永不外发」清单');
});

test('Assistant 隐私边界文案、订阅联动与快捷示例按 allowLocation 门控', () => {
  const src = read(ASSISTANT);
  assert.match(
    src,
    /完整车架号、车牌、令牌与蓝牙密钥永不外发；位置与 Wi-Fi 名称默认关闭，仅在设置中主动开启后按需提供/,
    '冷启动「本地隐私边界」文案未更新为新口径',
  );
  assert.match(src, /aiConfigStore\.getPrivacySettings\(\)/, '未读取初始隐私设置');
  assert.match(src, /aiConfigStore\.subscribePrivacySettings\(/, '未订阅隐私设置变化');
  assert.match(src, /const unsubscribe = aiConfigStore\.subscribePrivacySettings/, '未保存取消订阅句柄');
  assert.match(src, /unsubscribe\(\)/, '组件卸载未取消隐私订阅');
  assert.match(src, /buildQuickPrompts\(caps, trunkSupported, privacy\.allowLocation === true\)/, '未将 allowLocation 实时传入 buildQuickPrompts');

  const fnStart = src.indexOf('function buildQuickPrompts');
  const fnEnd = src.indexOf('function stepStatusIcon', fnStart);
  assert.ok(fnStart > 0 && fnEnd > fnStart, '缺少 buildQuickPrompts');
  const fnBody = src.slice(fnStart, fnEnd);
  assert.match(fnBody, /allowLocation: boolean/, 'buildQuickPrompts 未接收 allowLocation');
  const gateAt = fnBody.indexOf('if (allowLocation)');
  assert.ok(gateAt > 0, '缺少 allowLocation 门控分支');
  const defaultBlock = fnBody.slice(fnBody.indexOf('const prompts'), gateAt);
  assert.ok(!/室外|天气|Wi-Fi|WiFi|wifi|精确 GPS|附近/.test(defaultBlock), '默认快捷示例不得包含位置/天气/Wi-Fi 阻断问题');
  assert.match(defaultBlock, /现在车内温度、电量和挡位怎么样？/, '缺少开箱必通的车况快捷示例');
  assert.match(defaultBlock, /检查一下手机网络和蓝牙近车状态/, '缺少零权限依赖的设备/近车快捷示例');
  // 完整提取 allowLocation 真值门控分支，确认室外温差/天气示例仅存在于门控内。
  const gateMatch = fnBody.match(/if \(allowLocation\)\s*(?:\{[\s\S]*?\}|[^\n]+)/);
  assert.ok(gateMatch, '缺少 allowLocation 真值门控分支代码');
  const gateBlock = gateMatch[0];
  assert.match(
    gateBlock,
    /prompts\.push\('车内和室外现在差多少度？附近天气怎么样？'\)/,
    'allowLocation 为 true 分支内缺少室外温差/天气示例',
  );
  const outsideGateBlock = fnBody.replace(gateBlock, '');
  assert.ok(
    !/室外|天气|附近/.test(outsideGateBlock),
    '室外温差/天气示例不得出现在 allowLocation 门控分支之外',
  );
});

test('AiConfigSheet 触控热区 ≥48dp 与权限提示三态精准文案', () => {
  const src = read(AI_CONFIG);
  // 弹窗关闭按钮复用 SheetShell.largeCloseTarget，实际可点击节点 48×48dp。
  assert.match(src, /<SheetShell[\s\S]*?avoidKeyboard[\s\S]*?largeCloseTarget[\s\S]*?right=/, 'AiConfigSheet 未开启 SheetShell 的 48dp 关闭按钮');
  const components = read(join(ROOT, 'apps/mobile/src/ui/components.tsx'));
  assert.match(
    components,
    /width:\s*largeCloseTarget\s*\?\s*48\s*:\s*44,\s*height:\s*largeCloseTarget\s*\?\s*48\s*:\s*44/,
    'SheetShell.largeCloseTarget 未把关闭按钮热区设为 48×48',
  );

  // 「前往系统设置」按钮可点击节点本身 minHeight 48。
  const openStart = src.indexOf('testID="ai-open-system-settings"');
  const openEnd = src.indexOf('前往系统设置</Text>', openStart);
  assert.ok(openStart > 0 && openEnd > openStart, '缺少「前往系统设置」按钮');
  const openBlock = src.slice(openStart, openEnd);
  assert.match(openBlock, /minHeight:\s*48/, '「前往系统设置」可点击节点未设置 minHeight: 48');
  assert.ok(!/min-h-\[44px\]/.test(openBlock), '「前往系统设置」按钮仍残留 44dp 高度设置');

  // 三态精准影响文案：仅位置 / 仅 Wi-Fi / 两者同时开启。
  const impactStart = src.indexOf('const permissionImpactText');
  const impactEnd = src.indexOf('const statusColor', impactStart);
  assert.ok(impactStart > 0 && impactEnd > impactStart, '缺少 permissionImpactText 三态判定');
  const impactBlock = src.slice(impactStart, impactEnd);
  assert.match(impactBlock, /privacy\.allowLocation && privacy\.allowWifi/, '缺少两项同时开启分支');
  assert.match(impactBlock, /可能无法读取位置或 Wi-Fi 名称/, '缺少两项同时开启文案');
  assert.match(impactBlock, /privacy\.allowLocation/, '缺少仅开启位置的判定分支');
  assert.match(impactBlock, /可能无法读取手机位置/, '缺少仅开启位置的精准文案');
  assert.match(impactBlock, /可能无法读取当前 Wi-Fi 名称/, '缺少仅开启 Wi-Fi 的精准文案');
  assert.match(src, /\$\{missingPermissionLabel\}；开启的共享项\$\{permissionImpactText\}。/, '权限提示条未渲染三态影响文案');
});

test('新增隐私 UI 代码零硬编码 hex 且复用 usePalette token', () => {
  for (const [name, path] of [['AiConfigSheet.tsx', AI_CONFIG], ['Assistant.tsx', ASSISTANT]] as const) {
    const src = read(path);
    assert.ok(!/#[0-9A-Fa-f]{3,8}\b/.test(src), `${name} 出现硬编码 hex 颜色`);
    assert.match(src, /usePalette\(\)/, `${name} 未复用 usePalette token`);
  }
});
