import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  AGENT_MISSING_MODEL_BADGE_TEXT,
  LEGACY_ONCE_BADGE_TEXT,
  LOG_FILTER_OPTIONS,
  POLICY_OPTIONS,
  SCHEDULE_MAX_TOTAL_WAIT_SECONDS,
  SCHEDULE_WAIT_OPTIONS,
  TRIGGER_KIND_OPTIONS,
  applyDraftAutoExpand,
  availableWaitOptions,
  buildScheduleAlarmInputs,
  cancelPolicyChange,
  computeManualConfigExpanded,
  confirmPolicyChange,
  createManualConfigExpandState,
  describeGuardReport,
  filterScheduleLogs,
  isAgentMissingModelTask,
  isLegacyOnceTask,
  isPendingConfirmationLogValid,
  listAvailableRuleActions,
  localizeVehicleRejectReason,
  maskExternalToken,
  nextTriggerAt,
  nextWaitSeconds,
  requestPolicyChange,
  setActionWait,
  setManualConfigExpanded,
  toggleManualConfigExpanded,
  triggerSummary,
} from '../apps/mobile/src/ui/schedule/schedule-ui-model.ts';
import {
  ScheduleStoreError,
  __resetScheduleStoreForTest,
  __setScheduleStoreDepsForTest,
  listScheduleTasks,
  saveScheduleTask,
} from '../apps/mobile/src/core/schedule-store.ts';
import { StorageKey } from '../apps/mobile/src/core/storage-keys.ts';
import { SCHEDULE_PENDING_CONFIRM_TTL_MS } from '../packages/protocol/src/schedule-contracts.ts';
import {
  SCHEDULE_AMBER_TOKENS,
  SCHEDULE_DARK_ORANGE_BADGE_TEXT,
  SCHEDULE_DARK_THEME,
  SCHEDULE_LIGHT_THEME,
} from '../apps/mobile/src/ui/schedule/schedule-theme.ts';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel: string): string => readFileSync(join(ROOT, rel), 'utf8');

const ARCHIVED_DESIGNS = [
  '3b32e92b5ffb4204a01ff2ae6dd8e16e.html',
  '05b9c8897b024e38b8bce480c568f69f.html',
  '42697439ba064cf4a421876820762057.html',
  'a08ca2db7bdc49d193808c391b1293ed.html',
  'ae7b9c430c5e4363b325433b014123df.html',
  'cc934b2b530a46f78ad806e32eea30bd.html',
];

test('BottomNav 严格保持 4 页签（车控/状态/助手/设置），未把定时任务塞进底栏', () => {
  const components = read('apps/mobile/src/ui/components.tsx');
  const tabsBlock = /const TABS[\s\S]*?=\s*\[([\s\S]*?)\];/.exec(components)?.[1] ?? '';
  assert.ok(tabsBlock.length > 0, '未找到 BottomNav TABS 定义');
  const labels = [...tabsBlock.matchAll(/label:\s*'([^']+)'/g)].map((m) => m[1]);
  assert.deepEqual(labels, ['车控', '状态', '助手', '设置']);
  assert.equal((tabsBlock.match(/key:\s*'/g) ?? []).length, 4);
  assert.doesNotMatch(tabsBlock, /schedule|定时任务/);
  assert.match(components, /h-\[52px\]/);
});

test('Assistant 顶部双页签（对话 | 定时任务）在 ScrollView 外，≥48dp 且顶部亮橙指示条；定时任务隐藏输入区与键盘 inset', () => {
  const assistant = read('apps/mobile/src/ui/screens/Assistant.tsx');
  assert.match(assistant, /testID="assistant-dual-tab"/);
  assert.match(assistant, /'对话'/);
  assert.match(assistant, /'定时任务'/);
  assert.match(assistant, /const \[assistantTab, setAssistantTab\] = useState<'chat' \| 'schedule'>\('chat'\)/);
  assert.match(assistant, /className="flex-1 min-h-\[48px\] items-center justify-center/);
  assert.match(assistant, /className="absolute top-0 left-0 right-0 h-\[2px\]"/);
  assert.match(assistant, /backgroundColor: scheduleColors\.indicator/);
  assert.match(assistant, /testID="schedule-open-logs"/);
  assert.match(assistant, /testID="schedule-open-security"/);
  const tabAt = assistant.indexOf('testID="assistant-dual-tab"');
  const scrollAt = assistant.indexOf('<ScrollView\n');
  assert.ok(tabAt > 0 && scrollAt > tabAt, '双页签必须在 ScrollView 之外且在它之前');
  assert.match(assistant, /assistantTab === 'chat' && summary\.configured/);
  assert.match(assistant, /paddingBottom: assistantTab === 'chat' \? bottomPadding : 0/);
  assert.match(assistant, /<ScheduleTabView/);
});

test('ScheduleTabView 主列表：健康条去设置、任务卡片、机械开关、空态模板引导与底部新建', () => {
  const tab = read('apps/mobile/src/ui/screens/ScheduleTabView.tsx');
  assert.match(tab, /testID="schedule-health-toggle"/);
  assert.match(tab, /testID="schedule-health-settings"/);
  assert.match(tab, /openExactAlarmSettings/);
  assert.match(tab, /openBatterySettings/);
  assert.match(tab, /openNotificationSettings/);
  assert.match(tab, /testID="schedule-empty-state"/);
  assert.match(tab, /常用模板/);
  assert.match(tab, /testID="schedule-new-task"/);
  assert.match(tab, /testID={`schedule-task-switch-\$\{task\.id\}`}/);
  assert.match(tab, /min-w-\[48px\] min-h-\[48px\] items-center justify-center/);
  assert.match(tab, /tabular-nums/);
  assert.match(tab, /nextRunText\(task\.trigger, now\)/);
  assert.match(tab, /triggerSummary\(task\.trigger\)/);
  assert.match(tab, /固定规则/);
  assert.match(tab, /AI 助手/);
  assert.match(tab, /listScheduleTemplates/);
  assert.match(tab, /pruneScheduleTemplate/);
  // 空态时模板卡被抬升（高亮边框）
  assert.match(tab, /tasks\.length === 0[\s\S]*?borderColor: theme\.accent/);
});

test('ScheduleEditorSheet 双模式、一句话草稿、动作能力裁剪、桩绑定引导与模拟演练', () => {
  const editor = read('apps/mobile/src/ui/screens/ScheduleEditorSheet.tsx');
  assert.match(editor, /固定规则/);
  assert.match(editor, /AI 助手/);
  assert.match(editor, /一句话生成/);
  assert.match(editor, /去配置模型密钥/);
  assert.match(editor, /模拟试跑/);
  assert.match(editor, /模拟演练 · 未下发车辆/);
  assert.match(editor, /当前环境快照/);
  assert.match(editor, /前置条件判定/);
  assert.match(editor, /AI 决策理由/);
  assert.match(editor, /拟执行动作清单/);
  assert.match(editor, /仅演练，未下发/);
  assert.match(editor, /listAvailableRuleActions/);
  assert.match(editor, /availableWaitOptions/);
  assert.match(editor, /SCHEDULE_MAX_TOTAL_WAIT_SECONDS/);
  assert.match(editor, /dryRunRule/);
  assert.match(editor, /dryRunAgentTask/);
  assert.match(editor, /仅近车蓝牙范围有效/);
  assert.match(editor, /尚未绑定常用私桩，请前往「车控 → 连接充电桩」保存常用私桩/);
  assert.match(editor, /去车控 → 连接充电桩/);
  assert.match(editor, /buildExternalTriggerTemplate/);
  // 蓝牙私桩未绑定时引导；已绑定显示近车提示（两者均有分支）
  assert.match(editor, /pile && !boundPileMac/);
  assert.match(editor, /pile && boundPileMac/);
  assert.match(editor, /testID="schedule-dry-run-error"/);
  // D-01：试跑预览正文 ScrollView 不得用 flex-1（Android Yoga 会塌陷为 0 高度），
  // 必须用内容撑开 + maxHeight 约束并可滚动；底部按钮兼顾安全区。
  assert.match(editor, /useWindowDimensions\(\)/);
  const previewStart = editor.indexOf('testID="schedule-dry-run-preview"');
  const previewEnd = editor.indexOf('testID="schedule-delete-confirm"');
  assert.ok(previewStart > 0 && previewEnd > previewStart, '试跑预览层必须存在');
  const preview = editor.slice(previewStart, previewEnd);
  const scrollStart = preview.indexOf('<ScrollView');
  const scrollEnd = preview.indexOf('</ScrollView>', scrollStart);
  assert.ok(scrollStart >= 0 && scrollEnd > scrollStart, '试跑预览必须包含正文 ScrollView');
  const previewScroll = preview.slice(scrollStart, scrollEnd);
  assert.doesNotMatch(previewScroll, /className="flex-1"/, '试跑预览 ScrollView 不得使用 flex-1');
  assert.match(previewScroll, /flexGrow: 0/);
  assert.match(previewScroll, /flexShrink: 1/);
  assert.match(previewScroll, /maxHeight: Math\.max\(200, Math\.round\(winHeight \* 0\.62\)\)/);
  assert.match(previewScroll, /showsVerticalScrollIndicator/);
  assert.match(previewScroll, /nestedScrollEnabled/);
  assert.match(preview, /paddingBottom: Math\.max\(12, insets\.bottom\)/);
  const reasoningAt = preview.indexOf('C AI 决策理由');
  assert.ok(reasoningAt > 0);
  assert.doesNotMatch(preview.slice(reasoningAt, reasoningAt + 400), /numberOfLines/);
  const summaryAt = preview.indexOf('{dryRun.summary}');
  assert.ok(summaryAt > 0);
  assert.doesNotMatch(preview.slice(Math.max(0, summaryAt - 260), summaryAt), /numberOfLines/);
  // P2-1：一句话草稿仅在已配模型且规则模式渲染；旧 agent 无 Key 时展示只读降级视图。
  assert.match(editor, /\{mode === 'rule' && hasModelKey && !isAgentDegraded \? \([\s\S]{0,900}testID="schedule-one-sentence"/);
  assert.match(editor, /isAgentDegraded \? \([\s\S]{0,1000}testID="schedule-agent-degraded"/);
  assert.match(editor, /schedule-agent-prompt-readonly/);
  assert.match(editor, /schedule-agent-config-cta[\s\S]{0,500}去配置模型密钥/);
  assert.doesNotMatch(editor, /规则模式无需模型密钥即可手动完整编排/);
});

test('步间等待仅 5/10/15/30s，累计不超过 30s（纯逻辑 + 编辑器接线）', () => {
  assert.deepEqual([...SCHEDULE_WAIT_OPTIONS], [5, 10, 15, 30]);
  assert.equal(SCHEDULE_MAX_TOTAL_WAIT_SECONDS, 30);
  const actions = [
    { commandId: 'hvac.temp', args: { temperature: 24 }, waitSeconds: 15 },
    { commandId: 'seat.driver.heat', args: { mode: 2 }, waitSeconds: 15 },
  ];
  assert.deepEqual(availableWaitOptions(actions, 0), [5, 10, 15]);
  const overflow = setActionWait(actions, 0, 30);
  assert.equal(overflow.ok, false, '累计 45s 必须被拒绝');
  const ok = setActionWait(
    [
      { commandId: 'hvac.temp' },
      { commandId: 'seat.driver.heat' },
    ],
    0,
    30,
  );
  assert.equal(ok.ok, true);
  assert.equal(ok.actions[0]?.waitSeconds, 30);
  const badValue = setActionWait([{ commandId: 'hvac.temp' }], 0, 20);
  assert.equal(badValue.ok, false, '非 5/10/15/30 的等待必须拒绝');
  const editor = read('apps/mobile/src/ui/screens/ScheduleEditorSheet.tsx');
  assert.match(editor, /nextWaitSeconds/);
  assert.match(editor, /setActionWait/);
});

test('三档安全策略：从 deny 切任一允许档必须确认，取消/保持禁止还原 deny', () => {
  assert.deepEqual(
    POLICY_OPTIONS.map((item) => item.policy),
    ['deny', 'rules_only', 'all'],
  );
  assert.equal(POLICY_OPTIONS[0]?.title, '禁止（默认）');
  assert.ok(POLICY_OPTIONS.some((item) => item.highRisk === true && item.policy === 'all'));
  const toRules = requestPolicyChange('deny', 'rules_only');
  assert.equal(toRules.kind, 'confirm');
  if (toRules.kind === 'confirm') assert.equal(toRules.to, 'rules_only');
  const toAll = requestPolicyChange('deny', 'all');
  assert.equal(toAll.kind, 'confirm');
  assert.equal(confirmPolicyChange('rules_only'), 'rules_only');
  assert.equal(confirmPolicyChange('all'), 'all');
  assert.equal(cancelPolicyChange(), 'deny');
  assert.deepEqual(requestPolicyChange('rules_only', 'all'), { kind: 'apply', policy: 'all' });
  const security = read('apps/mobile/src/ui/screens/ScheduleSecuritySheet.tsx');
  assert.match(security, /requestPolicyChange/);
  assert.match(security, /confirmPolicyChange/);
  assert.match(security, /cancelPolicyChange/);
  assert.match(security, /setSchedulePolicy\(restored\)/);
  assert.match(security, /取消并保持禁止/);
  assert.match(security, /testID="schedule-policy-confirm"/);
  assert.match(security, /schedule-external-toggle/);
  assert.match(security, /maskExternalToken/);
  assert.match(security, /rotateExternalTriggerToken/);
  assert.match(security, /buildShortcutTemplates/);
  assert.match(security, /小米澎湃自动连招|澎湃连招/);
  assert.match(security, /Tasker/);
});

test('S2 前置条件标签 × 具备 48dp 热区（min-w/min-h + hitSlop）；动作重排/删除/开关均 ≥48dp', () => {
  const editor = read('apps/mobile/src/ui/screens/ScheduleEditorSheet.tsx');
  const removeAt = editor.indexOf('testID={`schedule-guard-remove-${tag.key}`}');
  assert.ok(removeAt > 0);
  const removeBlock = editor.slice(removeAt, removeAt + 520);
  assert.match(removeBlock, /min-w-\[48px\] min-h-\[48px\]/);
  assert.match(removeBlock, /hitSlop=\{\{ top: 8, bottom: 8, left: 8, right: 8 \}\}/);
  assert.match(editor, /min-w-\[48px\] min-h-\[48px\][\s\S]{0,220}schedule-action-move-\$\{index\}/);
  assert.match(editor, /min-w-\[48px\] min-h-\[48px\][\s\S]{0,220}schedule-action-remove-\$\{index\}/);
  const tab = read('apps/mobile/src/ui/screens/ScheduleTabView.tsx');
  assert.match(tab, /schedule-task-switch-\$\{task\.id\}[\s\S]{0,300}min-w-\[48px\] min-h-\[48px\]/);
  const security = read('apps/mobile/src/ui/screens/ScheduleSecuritySheet.tsx');
  assert.match(security, /min-w-\[48px\] min-h-\[48px\]/);
  assert.match(security, /min-h-\[64px\]/);
});

test('执行记录 5 个等宽 flex-1 筛选（390px 不截断），含跳过原因/中文拒因/AI 摘要与清空确认', () => {
  const logs = read('apps/mobile/src/ui/screens/ScheduleLogsSheet.tsx');
  assert.deepEqual(
    LOG_FILTER_OPTIONS.map((item) => item.label),
    ['全部', '成功', '已跳过', '待确认', '失败'],
  );
  assert.match(logs, /LOG_FILTER_OPTIONS\.map/);
  assert.match(logs, /className="flex-1 min-h-\[48px\] items-center justify-center rounded-md px-1"/);
  assert.match(logs, /numberOfLines=\{1\}/);
  assert.match(logs, /filterScheduleLogs/);
  assert.match(logs, /suggestFailureAdvice/);
  assert.match(logs, /logSummaryText/);
  assert.match(logs, /清空全部执行记录/);
  assert.match(logs, /clearScheduleLogs/);
  assert.match(logs, /schedule-logs-clear-confirm/);
  assert.match(logs, /theme\.amberBg/);
  assert.match(logs, /theme\.amberBorder/);
  assert.match(logs, /theme\.amberText/);
  assert.match(logs, /tabular-nums/);
});

test('归档 6 份终审设计 HTML，且无 png / DELIVERY.md 混入', () => {
  for (const file of ARCHIVED_DESIGNS) {
    const path = join(ROOT, 'docs/design', file);
    assert.ok(existsSync(path), `缺少设计归档 ${file}`);
    assert.ok(readFileSync(path, 'utf8').length > 1000, `设计归档为空 ${file}`);
  }
  assert.equal(existsSync(join(ROOT, 'docs/design/DELIVERY.md')), false);
  const pngs = readdirSync(join(ROOT, 'docs/design')).filter((name) => name.toLowerCase().endsWith('.png'));
  assert.deepEqual(pngs, [], 'docs/design 不应归档任何 png');
  for (const file of ARCHIVED_DESIGNS) {
    assert.equal(existsSync(join(ROOT, 'docs/design', file.replace(/\.html$/, '.png'))), false);
  }
});

test('ConnectChargerSheet 保存/解除常用私桩绑定（schedule-store 持久化 + 掩码尾部）', () => {
  const charger = read('apps/mobile/src/ui/screens/ConnectChargerSheet.tsx');
  assert.match(charger, /import \{ getBoundPileMac, setBoundPileMac \} from '\.\.\/\.\.\/core\/schedule-store'/);
  assert.match(charger, /function maskPileMac/);
  assert.match(charger, /saveAsCommonPile/);
  assert.match(charger, /setBoundPileMac\(target\)/);
  assert.match(charger, /unbindCommonPile/);
  assert.match(charger, /setBoundPileMac\(null\)/);
  assert.match(charger, /保存为常用私桩/);
  assert.match(charger, /解除绑定/);
  assert.match(charger, /已绑定 \$\{maskPileMac\(normalizedBoundMac\)\}/);
  assert.match(charger, /normalizePileMac\(boundMac\)/);
  assert.match(charger, /normalizedBoundMac === namedMac/);
});

test('AI 控制器与 App 接线：boundPileMac / getBoundPileMac / pileRunner（runPileCommand）', () => {
  const aiIndex = read('apps/mobile/src/core/ai/index.ts');
  assert.match(aiIndex, /boundPileMac\?: string \| null;/);
  assert.match(aiIndex, /getBoundPileMac\?:/);
  assert.match(aiIndex, /pileRunner\?: SchedulePileRunner;/);
  assert.match(aiIndex, /deps\.boundPileMac !== undefined \? \{ boundPileMac: deps\.boundPileMac \}/);
  assert.match(aiIndex, /deps\.getBoundPileMac \? \{ getBoundPileMac: deps\.getBoundPileMac \}/);
  assert.match(aiIndex, /deps\.pileRunner \? \{ pileRunner: deps\.pileRunner \}/);
  const app = read('apps/mobile/App.tsx');
  const controllerAt = app.indexOf('const aiController = createAiController({');
  assert.ok(controllerAt > 0);
  const controllerBlock = app.slice(controllerAt, controllerAt + 6500);
  assert.doesNotMatch(app, /aiBoundPileMac/);
  assert.match(controllerBlock, /getBoundPileMac: \(\) => getBoundPileMac\(\)/);
  assert.match(controllerBlock, /pileRunner:/);
  assert.match(controllerBlock, /runPileCommand\(\{/);
  assert.match(controllerBlock, /auth: request\.auth/);
  // 定时任务运行时装配 + 切车/登出撤销授权 + 回前台全量同步 + 深链待确认层
  assert.match(app, /setScheduleVehicleProvider\(/);
  assert.match(app, /setScheduleStatusProvider\(/);
  assert.match(app, /ensureScheduleRuntime\(\)/);
  assert.match(app, /bumpScheduleEpoch\('vehicle_switch'\)/);
  assert.match(app, /bumpScheduleEpoch\('logout'\)/);
  assert.match(app, /consumePendingDeepLink\(\)/);
  assert.match(app, /pendingScheduleLink\?\.logId/);
  assert.match(app, /testID="schedule-pending-confirm-layer"/);
  assert.match(app, /testID="schedule-pending-confirm-execute"/);
  assert.match(app, /Linking\.addEventListener\('url'/);
  assert.match(app, /stagedScheduleLinksRef/);
  assert.match(app, /triggerExternal\(\{\s*taskId: pending\.taskId/);
  assert.match(app, /confirmPendingAction\(\{/);
  assert.match(app, /isPendingConfirmationLogValid/);
  assert.match(app, /openLogsSignal/);
  assert.match(app, /listScheduleLogs/);
  const activeSyncCount = (app.match(/syncScheduleAlarms\(\)/g) ?? []).length;
  assert.ok(activeSyncCount >= 4, '回前台/切车/登出/启动应触发 syncScheduleAlarms');
});

test('旧「蓝牙私桩 AI 禁用」措辞已清理，仅直线召唤永久禁止', () => {
  const assistant = read('apps/mobile/src/ui/screens/Assistant.tsx');
  const toolEngine = read('apps/mobile/src/core/ai/tool-engine.ts');
  const agentRunner = read('apps/mobile/src/core/ai/schedule-agent-runner.ts');
  assert.doesNotMatch(assistant, /蓝牙私桩/);
  for (const source of [assistant, toolEngine, agentRunner]) {
    assert.doesNotMatch(source, /蓝牙私桩.{0,12}(?:禁止|禁用|不可用|不支持)/);
  }
  assert.match(toolEngine, /除直线召唤（summon\.\*）永久禁止外/);
  assert.match(toolEngine, /可直接用 pile\.start 启动充电、pile\.stop 停止充电/);
  assert.match(agentRunner, /除直线召唤（summon\.\*）永久禁止外/);
  assert.match(agentRunner, /可直接用 pile\.start 启动充电、pile\.stop 停止充电/);
  const registry = read('apps/mobile/src/core/ai/tool-registry.ts');
  assert.match(registry, /直线召唤 \/ 三代高危动作/);
});

test('桌面快捷方式使用中文字符串资源（不再引用 @string/app_name）', () => {
  const shortcuts = read('apps/mobile/android/app/src/main/res/xml/shortcuts.xml');
  const strings = read('apps/mobile/android/app/src/main/res/values/strings.xml');
  assert.doesNotMatch(shortcuts, /@string\/app_name/);
  assert.match(shortcuts, /android:shortcutShortLabel="@string\/schedule_shortcut_short_label"/);
  assert.match(shortcuts, /android:shortcutLongLabel="@string\/schedule_shortcut_long_label"/);
  assert.match(strings, /<string name="schedule_shortcut_short_label">定时任务<\/string>/);
  assert.match(strings, /<string name="schedule_shortcut_long_label">定时任务 · 新建与查看<\/string>/);
});

test('纯函数：describeGuardReport 仅按真实 guards 渲染真实阈值与命中/未命中', () => {
  const guards = { minBatteryPercent: 80, requireOnline: true, maxOutsideTempC: 10 };
  const miss = describeGuardReport(guards, {
    ok: false,
    snapshot: {
      vehicleBatteryPercent: 55,
      vehicleOnline: false,
      pileConnected: null,
      outsideTempC: 12,
      weatherText: null,
      precipitationProbabilityPercent: null,
      phoneBatteryPercent: null,
      phoneCharging: null,
      networkTransport: null,
      wifiConnected: null,
      matchedPlace: null,
    },
    violations: [
      { guard: 'minBatteryPercent', message: '电量低于 80%' },
      { guard: 'requireOnline', message: '车辆当前离线' },
      { guard: 'maxOutsideTempC', message: '室外 12℃ 未低于 10℃' },
    ],
    warnings: [],
    evaluated: ['minBatteryPercent', 'requireOnline', 'maxOutsideTempC'],
  });
  assert.equal(miss.length, 3, '未配置的 pileConnected 等条件不得出现');
  assert.match(miss[0]!.text, /80%/);
  assert.match(miss[0]!.text, /55%/);
  assert.equal(miss[0]!.ok, false);
  assert.match(miss[1]!.text, /车辆在线/);
  assert.match(miss[1]!.text, /离线/);
  assert.equal(miss[1]!.ok, false);
  assert.match(miss[2]!.text, /10℃/);
  assert.match(miss[2]!.text, /12℃/);
  assert.equal(miss[2]!.ok, false);

  const hit = describeGuardReport(guards, {
    ok: true,
    snapshot: {
      vehicleBatteryPercent: 90,
      vehicleOnline: true,
      pileConnected: true,
      outsideTempC: 5,
      weatherText: '晴',
      precipitationProbabilityPercent: 0,
      phoneBatteryPercent: 80,
      phoneCharging: true,
      networkTransport: 'wifi',
      wifiConnected: true,
      matchedPlace: true,
    },
    violations: [],
    warnings: [],
    evaluated: ['minBatteryPercent', 'requireOnline', 'maxOutsideTempC'],
  });
  assert.equal(hit.length, 3);
  assert.ok(hit.every((line) => line.ok));
  assert.match(hit[0]!.text, /命中/);
  assert.match(hit[2]!.text, /5℃/);
});

test('纯函数：未绑定私桩时 listAvailableRuleActions 仍暴露 pile.start/stop 并带 requiresPileBinding', () => {
  const options = listAvailableRuleActions({
    vehicleTypeCode: 'EA',
    function: {},
    boundPileMac: null,
  });
  const pile = options.filter((item) => item.commandId === 'pile.start' || item.commandId === 'pile.stop');
  assert.deepEqual(pile.map((item) => item.commandId), ['pile.start', 'pile.stop']);
  assert.ok(pile.every((item) => item.requiresPileBinding === true));
  assert.deepEqual(listAvailableRuleActions({ vehicleTypeCode: 'DM', function: {}, boundPileMac: null }), []);
});

test('纯函数：buildScheduleAlarmInputs 仅保留启用且可计算下次触发的任务，cron 传 cronExpr，once 直接跳过', () => {
  const now = new Date(2026, 0, 5, 6, 0, 0).getTime();
  const expected = new Date(2026, 0, 5, 7, 30, 0).getTime();
  const base = {
    uid: 'u1',
    vin: 'V1',
    enabled: true,
    mode: 'rule',
    notifyMode: 'failure_only',
    maxDailyRuns: 1,
    cooldownMs: 300000,
    externalTriggerEnabled: false,
    createdAt: now,
    updatedAt: now,
    actions: [],
  };
  const tasks = [
    {
      ...base,
      id: 't_enabled',
      title: '每日',
      trigger: { kind: 'daily', time: '07:30' },
    },
    {
      ...base,
      id: 't_disabled',
      title: '停用',
      enabled: false,
      trigger: { kind: 'daily', time: '07:30' },
    },
    {
      ...base,
      id: 't_once_past',
      title: '旧版一次性',
      trigger: { kind: 'once', time: '05:00' },
    },
    {
      ...base,
      id: 't_once_future',
      title: '旧版一次性未来',
      trigger: { kind: 'once', time: '23:00' },
    },
    {
      ...base,
      id: 't_cron',
      title: '工作日 Cron',
      trigger: { kind: 'cron', expr: '0 7 * * 1-5' },
    },
  ] as unknown as Parameters<typeof buildScheduleAlarmInputs>[0];
  const alarms = buildScheduleAlarmInputs(tasks, now);
  assert.equal(alarms.length, 2);
  assert.equal(alarms.some((item) => item.taskId === 't_disabled'), false);
  assert.equal(alarms.some((item) => item.taskId === 't_once_past'), false);
  assert.equal(alarms.some((item) => item.taskId === 't_once_future'), false, '旧版 once 即使未来也必须直接跳过');
  const daily = alarms.find((item) => item.taskId === 't_enabled')!;
  assert.equal(daily.taskId, 't_enabled');
  assert.equal(daily.triggerAt, expected);
  assert.equal(daily.powerSaving, false);
  assert.equal(daily.time, '07:30');
  const cron = alarms.find((item) => item.taskId === 't_cron')!;
  assert.equal(cron.triggerKind, 'cron');
  assert.equal(cron.cronExpr, '0 7 * * 1-5');
  assert.equal(cron.time, undefined);
  assert.ok(cron.triggerAt > now);
});

test('纯函数：nextWaitSeconds / nextTriggerAt / filterScheduleLogs / maskExternalToken / localizeVehicleRejectReason', () => {
  assert.equal(nextWaitSeconds([{ commandId: 'hvac.on' }], 0), 5);
  assert.equal(nextWaitSeconds([{ commandId: 'hvac.on', waitSeconds: 5 }], 0), 10);
  assert.equal(nextWaitSeconds([{ commandId: 'hvac.on', waitSeconds: 30 }], 0), undefined);
  const overflow = [
    { commandId: 'a', waitSeconds: 30 },
    { commandId: 'b' },
  ];
  assert.equal(nextWaitSeconds(overflow, 1), undefined);

  const now = new Date(2026, 0, 5, 7, 31, 0).getTime();
  assert.equal(
    nextTriggerAt({ kind: 'daily', time: '07:30' }, now, now),
    new Date(2026, 0, 6, 7, 30, 0).getTime(),
  );
  assert.equal(nextTriggerAt({ kind: 'custom', time: '07:30', weekdays: [] }, now, now), null);
  assert.equal(
    nextTriggerAt({ kind: 'once', time: '07:30' }, now - 120_000, now),
    null,
  );

  const logs = [
    { id: '1', status: 'success', createdAt: 1 },
    { id: '2', status: 'needs_confirmation', createdAt: 2 },
    { id: '3', status: 'failed', createdAt: 3 },
    { id: '4', status: 'skipped', createdAt: 4 },
  ] as unknown as Parameters<typeof filterScheduleLogs>[0];
  assert.deepEqual(filterScheduleLogs(logs, 'pending').map((item) => item.id), ['2']);
  assert.deepEqual(filterScheduleLogs(logs, 'failed').map((item) => item.id), ['3']);
  assert.equal(filterScheduleLogs(logs, 'all').length, 4);
  assert.notEqual(filterScheduleLogs(logs, 'all'), logs);

  assert.equal(maskExternalToken(''), '尚未生成');
  assert.equal(maskExternalToken('abcd1234'), 'ab••••');
  assert.equal(maskExternalToken('0123456789abcdef'), '0123••••cdef');

  assert.match(localizeVehicleRejectReason('request timeout'), /超时/);
  assert.match(localizeVehicleRejectReason('12010101'), /重新登录/);
  assert.match(localizeVehicleRejectReason('offline'), /离线/);
  assert.match(localizeVehicleRejectReason('E_UNBOUND_PILE'), /连接充电桩/);
  assert.match(localizeVehicleRejectReason('summon forbidden'), /安全策略/);
  assert.equal(localizeVehicleRejectReason(''), '车辆未返回明确原因');
});

test('深链确认日志校验：有效待确认通过，过期/已消费/非待确认/任务不匹配均拒绝', () => {
  const now = 1_800_000_000_000;
  const baseLog = {
    id: 'log_1',
    taskId: 'task_1',
    taskTitle: 't',
    mode: 'rule',
    triggerSource: 'alarm',
    slot: 's',
    status: 'needs_confirmation',
    steps: [],
    durationMs: 0,
    redactedSummary: '',
    pendingAction: 'door.unlock',
    createdAt: now - 1000,
  } as const;
  assert.equal(isPendingConfirmationLogValid(baseLog as never, 'task_1', now), true);
  assert.equal(isPendingConfirmationLogValid(baseLog as never, 'task_other', now), false);
  assert.equal(
    isPendingConfirmationLogValid(
      { ...baseLog, createdAt: now - SCHEDULE_PENDING_CONFIRM_TTL_MS - 1 } as never,
      'task_1',
      now,
    ),
    false,
  );
  assert.equal(
    isPendingConfirmationLogValid({ ...baseLog, pendingOutcome: 'confirmed' } as never, 'task_1', now),
    false,
  );
  assert.equal(
    isPendingConfirmationLogValid({ ...baseLog, status: 'success' } as never, 'task_1', now),
    false,
  );
});

test('无死代码与账号隔离：无 registerScheduleCsprng/aiBoundPileMac，登出清空闹钟，MAC 归一化比较', () => {
  const store = read('apps/mobile/src/core/schedule-store.ts');
  const task = read('apps/mobile/src/core/schedule-task.ts');
  const app = read('apps/mobile/App.tsx');
  const charger = read('apps/mobile/src/ui/screens/ConnectChargerSheet.tsx');
  assert.doesNotMatch(store, /registerScheduleCsprng/);
  assert.doesNotMatch(store, /productionRandomBytes/);
  assert.doesNotMatch(app, /aiBoundPileMac/);
  assert.match(task, /installNativeScheduleCsprng\(\);/);
  const loadingAt = task.indexOf("if (session.kind === 'loading')");
  const inactiveAt = task.indexOf("if (session.kind !== 'active')");
  const clearAt = task.indexOf('return await syncNativeAlarms([]);');
  assert.ok(loadingAt > 0 && inactiveAt > loadingAt && clearAt > inactiveAt, 'loading 分支必须在清空分支之前');
  assert.match(
    task.slice(loadingAt, inactiveAt),
    /return null;/,
    'loading 态必须直接返回，绝不可误清空原生闹钟',
  );
  assert.match(task, /String\(task\.uid\) === currentUid/);
  assert.match(task, /if \(sessionStore\.current\.kind === 'loading'\) await sessionStore\.init\(\);/);
  assert.match(app, /if \(session\.kind === 'active'\)[\s\S]{0,160}syncScheduleAlarms\(\)/);
  assert.doesNotMatch(app, /ensureScheduleRuntime\(\);\s*void syncScheduleAlarms\(\)/);
  assert.match(
    app,
    /setPendingScheduleLink\(null\);\s*setPendingScheduleError\(null\);\s*setPendingScheduleBusy\(false\);\s*deepLinkSeqRef\.current \+= 1;\s*resetV3Materials\('vehicle_change'\);/,
  );
  assert.match(
    app,
    /setPendingScheduleLink\(null\);\s*setPendingScheduleError\(null\);\s*setPendingScheduleBusy\(false\);\s*deepLinkSeqRef\.current \+= 1;\s*\/\/ 切车撤销/,
  );
  assert.match(app, /bumpScheduleEpoch\('logout'\)[\s\S]{0,120}syncScheduleAlarms\(\)/);
  assert.match(charger, /normalizePileMac\(named\.mac\) === boundMac|normalizedBoundMac === namedMac/);
  assert.match(charger, /!namedMac \|\| normalizedBoundMac !== namedMac/);
});

test('暖琥珀确认弹窗双主题令牌 + 深色橙底徽章文字必须为 #131311（绝不用白字）', () => {
  assert.deepEqual(SCHEDULE_AMBER_TOKENS.light, {
    bg: '#FEF3C7',
    border: '#B45309',
    text: '#78350F',
  });
  assert.deepEqual(SCHEDULE_AMBER_TOKENS.dark, {
    bg: '#3B2809',
    border: '#F59E0B',
    text: '#FDE68A',
  });
  assert.equal(SCHEDULE_DARK_ORANGE_BADGE_TEXT, '#131311');
  assert.equal(SCHEDULE_DARK_THEME.aiBadgeText, '#131311');
  assert.notEqual(SCHEDULE_DARK_THEME.aiBadgeText.toUpperCase(), '#FFFFFF');
  // 设计稿浅/深核心色值
  for (const token of ['#FCF9F2', '#F7F3EC', '#C4C7C7', '#D63D00', '#1C1B1B']) {
    assert.ok(Object.values(SCHEDULE_LIGHT_THEME).includes(token), `浅色主题缺少 ${token}`);
  }
  for (const token of ['#131311', '#20201E', '#34322D', '#FF571F', '#F2F0EA']) {
    assert.ok(Object.values(SCHEDULE_DARK_THEME).includes(token), `深色主题缺少 ${token}`);
  }
  assert.equal(SCHEDULE_LIGHT_THEME.amberBg, '#FEF3C7');
  assert.equal(SCHEDULE_LIGHT_THEME.amberBorder, '#B45309');
  assert.equal(SCHEDULE_LIGHT_THEME.amberText, '#78350F');
  assert.equal(SCHEDULE_DARK_THEME.amberBg, '#3B2809');
  assert.equal(SCHEDULE_DARK_THEME.amberBorder, '#F59E0B');
  assert.equal(SCHEDULE_DARK_THEME.amberText, '#FDE68A');
  // 确认层/清空层实际消费令牌
  const security = read('apps/mobile/src/ui/screens/ScheduleSecuritySheet.tsx');
  assert.match(security, /backgroundColor: theme\.amberBg/);
  assert.match(security, /borderColor: theme\.amberBorder/);
  assert.match(security, /color: theme\.amberText/);
});

test('切 Tab 子页状态根治：受控可见态 + 切离重置 + App 消费信号清零不重开', () => {
  const assistant = read('apps/mobile/src/ui/screens/Assistant.tsx');
  const tab = read('apps/mobile/src/ui/screens/ScheduleTabView.tsx');
  const app = read('apps/mobile/App.tsx');
  assert.doesNotMatch(assistant, /scheduleLogsSignal|scheduleSecuritySignal/);
  assert.match(assistant, /const \[scheduleLogsVisible, setScheduleLogsVisible\] = useState\(false\)/);
  assert.match(assistant, /const \[scheduleSecurityVisible, setScheduleSecurityVisible\] = useState\(false\)/);
  assert.match(assistant, /const \[scheduleEditorVisible, setScheduleEditorVisible\] = useState\(false\)/);
  assert.match(
    assistant,
    /if \(assistantTab !== 'schedule'\) \{[\s\S]{0,240}setScheduleLogsVisible\(false\);[\s\S]{0,120}setScheduleSecurityVisible\(false\);[\s\S]{0,120}setScheduleEditorVisible\(false\);/,
  );
  assert.match(assistant, /onConsumeOpenSignals\?\.\(\)/);
  assert.match(assistant, /logsVisible=\{scheduleLogsVisible\}/);
  assert.match(assistant, /securityVisible=\{scheduleSecurityVisible\}/);
  assert.match(assistant, /editorVisible=\{scheduleEditorVisible\}/);
  assert.doesNotMatch(tab, /openLogsSignal|openSecuritySignal/);
  assert.doesNotMatch(tab, /if \(openLogsSignal|if \(openSecuritySignal/);
  assert.match(tab, /onLogsVisibleChange/);
  assert.match(tab, /onSecurityVisibleChange/);
  assert.match(tab, /onEditorVisibleChange/);
  assert.match(
    app,
    /onConsumeOpenSignals=\{\(\) => \{[\s\S]{0,160}setOpenScheduleSignal\(0\);[\s\S]{0,120}setOpenLogsSignal\(0\);/,
  );
});

test('未配 AI 模型：隐藏一句话入口与 AI 标签，仅展示精简引导条并复用 onOpenConfig', () => {
  const editor = read('apps/mobile/src/ui/screens/ScheduleEditorSheet.tsx');
  assert.match(editor, /配置 AI 模型后可解锁一句话生成与 AI 助手定时任务/);
  assert.match(editor, /testID="schedule-ai-guide"/);
  assert.match(editor, /const openModelConfig = \(\): void => \{\s*onClose\(\);\s*onOpenConfig\(\);\s*\}/);
  assert.match(editor, /testID="schedule-ai-guide"[\s\S]{0,260}onPress=\{openModelConfig\}/);
  assert.match(editor, /!hasModelKey && !isAgentDegraded && !isNewAgentMissingModel \? \(/);
  assert.match(editor, /hasModelKey \|\| isAgentDegraded \? \(/);
  assert.match(editor, /\{mode === 'rule' && hasModelKey && !isAgentDegraded \? \(/);
  assert.doesNotMatch(editor, /规则模式无需模型密钥即可手动完整编排/);
});

test('旧 agent 清空 Key 降级保护：未配置模型徽章 + 只读视图 + 禁止无 Key 保存覆写', () => {
  const tab = read('apps/mobile/src/ui/screens/ScheduleTabView.tsx');
  const editor = read('apps/mobile/src/ui/screens/ScheduleEditorSheet.tsx');
  assert.match(tab, /未配置模型/);
  assert.match(tab, /isAgentMissingModelTask\(task, hasModelKey\)/);
  assert.match(editor, /schedule-agent-degraded/);
  assert.match(editor, /schedule-agent-prompt-readonly/);
  assert.match(editor, /editable=\{false\}/);
  assert.match(editor, /只读降级视图/);
  assert.match(editor, /禁止保存修改/);
  assert.match(editor, /也不会静默覆盖为固定规则/);
  assert.match(
    editor,
    /if \(isAgentDegraded\) \{[\s\S]{0,220}setErrorText\('未配置模型密钥，当前只读降级视图禁止保存修改；请先配置模型或删除任务'\);\s*return;/,
  );
  const agentTask = {
    mode: 'agent',
    trigger: { kind: 'daily', time: '07:30' },
  } as never;
  const ruleTask = {
    mode: 'rule',
    trigger: { kind: 'daily', time: '07:30' },
  } as never;
  assert.equal(isAgentMissingModelTask(agentTask, false), true);
  assert.equal(isAgentMissingModelTask(agentTask, true), false);
  assert.equal(isAgentMissingModelTask(ruleTask, false), false);
  assert.equal(AGENT_MISSING_MODEL_BADGE_TEXT, '未配置模型');
});

test('手动配置折叠 5 场景：默认态 helper + applyDraft 自动展开一次不覆盖用户收起', () => {
  assert.equal(
    computeManualConfigExpanded({ hasModelKey: true, isEditing: false, fromTemplate: false, mode: 'rule' }),
    false,
    '新建固定规则 + 已配模型默认折叠',
  );
  assert.equal(
    computeManualConfigExpanded({ hasModelKey: true, isEditing: false, fromTemplate: true, mode: 'rule' }),
    true,
    '模板默认展开',
  );
  assert.equal(
    computeManualConfigExpanded({ hasModelKey: true, isEditing: true, fromTemplate: false, mode: 'rule' }),
    true,
    '编辑已有规则默认展开',
  );
  assert.equal(
    computeManualConfigExpanded({ hasModelKey: false, isEditing: false, fromTemplate: false, mode: 'rule' }),
    true,
    '未配模型默认展开',
  );
  assert.equal(
    computeManualConfigExpanded({ hasModelKey: true, isEditing: false, fromTemplate: false, mode: 'agent' }),
    true,
    '新建 AI 助手默认展开',
  );
  const initial = createManualConfigExpandState({
    hasModelKey: true,
    isEditing: false,
    fromTemplate: false,
    mode: 'rule',
  });
  assert.equal(initial.expanded, false);
  const applied = applyDraftAutoExpand(initial, 'draft-1');
  assert.equal(applied.expanded, true, 'applyDraft 成功自动展开');
  const collapsed = setManualConfigExpanded(applied, false);
  assert.equal(collapsed.expanded, false, '用户可手动收起');
  const sameDraft = applyDraftAutoExpand(collapsed, 'draft-1');
  assert.equal(sameDraft.expanded, false, '同一草稿不重复强制展开覆盖用户收起');
  const nextDraft = applyDraftAutoExpand(collapsed, 'draft-2');
  assert.equal(nextDraft.expanded, true, '新一次 applyDraft 可再次展开一次');
  assert.equal(toggleManualConfigExpanded(collapsed).expanded, true);

  const editor = read('apps/mobile/src/ui/screens/ScheduleEditorSheet.tsx');
  assert.match(editor, /applyDraftAutoExpand\(prev, `draft-\$\{draftAutoKeyRef\.current\}`\)/);
  assert.match(editor, /createManualConfigExpandState/);
  assert.match(editor, /testID="schedule-manual-toggle"/);
  assert.match(editor, /schedule-manual-toggle[\s\S]{0,400}min-h-\[48px\]/);
  assert.match(editor, /testID="schedule-manual-summary"/);
});

test('Cron 触发选项与 UI：移除一次性，展示等宽输入/快捷胶囊/中文解析/最近 3 次/错误阻断', () => {
  const labels = TRIGGER_KIND_OPTIONS.map((item) => item.label);
  assert.deepEqual(labels, ['每天', '工作日', '周末', '自定义周几', 'Cron 表达式']);
  assert.equal(labels.includes('一次性'), false);
  const editor = read('apps/mobile/src/ui/screens/ScheduleEditorSheet.tsx');
  assert.match(editor, /testID="schedule-cron-input"/);
  assert.match(editor, /fontFamily: 'monospace'/);
  assert.match(editor, /fontVariant: \['tabular-nums'\]/);
  assert.match(editor, /CRON_PRESETS\.map/);
  assert.match(editor, /schedule-cron-preset-/);
  assert.match(editor, /testID="schedule-cron-description"/);
  assert.match(editor, /testID="schedule-cron-preview"/);
  assert.match(editor, /最近 3 次预计运行/);
  assert.match(editor, /testID="schedule-cron-error"/);
  assert.match(editor, /getNextCronOccurrences/);
  assert.match(editor, /if \(triggerKind === 'cron' && cronError\) \{[\s\S]{0,160}return;/);
  assert.match(editor, /saveBlocked[\s\S]{0,200}cronError/);
  assert.match(editor, /triggerKind === 'cron' \? \([\s\S]{0,1200}schedule-cron-input/);
  const next = nextTriggerAt({ kind: 'cron', expr: '0 7 * * 1-5' }, 1772753400000);
  assert.equal(typeof next, 'number');
  assert.ok((next as number) > 1772753400000);
});

test('存量 once 任务：展示标注、禁用开关、编辑需改周期迁移且禁止原样保存', () => {
  assert.equal(LEGACY_ONCE_BADGE_TEXT, '旧版一次性任务（已停用）');
  const onceTask = { trigger: { kind: 'once', time: '07:30' } } as never;
  assert.equal(isLegacyOnceTask(onceTask), true);
  assert.equal(isLegacyOnceTask({ trigger: { kind: 'daily', time: '07:30' } } as never), false);
  assert.match(triggerSummary({ kind: 'once', time: '07:30' }), /旧版一次性任务（已停用）/);
  const tab = read('apps/mobile/src/ui/screens/ScheduleTabView.tsx');
  const editor = read('apps/mobile/src/ui/screens/ScheduleEditorSheet.tsx');
  assert.match(tab, /旧版一次性任务（已停用）/);
  assert.match(tab, /isLegacyOnceTask\(task\)/);
  assert.match(tab, /disabled=\{legacyOnce\}/);
  assert.match(editor, /schedule-legacy-once-notice/);
  assert.match(
    editor,
    /if \(triggerKind === 'once'\) \{[\s\S]{0,160}setErrorText\('旧版一次性任务（已停用）不能保存，请先改选新的触发周期'\);\s*return;/,
  );
});

test('schedule-store validateTask：拒绝非法 Cron 与新建 once，存量 once 加载不崩溃', async () => {
  __resetScheduleStoreForTest();
  const map = new Map<string, string>();
  const now = new Date(2026, 0, 5, 6, 0, 0).getTime();
  __setScheduleStoreDepsForTest({
    storageGet: async (key: string) => map.get(key) ?? null,
    storageSet: async (key: string, value: string) => {
      map.set(key, value);
    },
    storageRemove: async (key: string) => {
      map.delete(key);
    },
    now: () => now,
  });
  const baseTask = {
    id: 'task-cron-ok',
    uid: 'u1',
    vin: 'V1',
    title: 'Cron 任务',
    enabled: true,
    mode: 'rule',
    trigger: { kind: 'cron', expr: '0 7 * * 1-5' },
    notifyMode: 'failure_only',
    maxDailyRuns: 1,
    cooldownMs: 300000,
    externalTriggerEnabled: false,
    createdAt: now,
    updatedAt: now,
    actions: [{ commandId: 'door.lock' }],
  } as never;
  try {
    const saved = await saveScheduleTask(baseTask);
    assert.equal(saved.id, 'task-cron-ok');

    const rejects = async (task: unknown, code: string, pattern?: RegExp) => {
      await assert.rejects(
        () => saveScheduleTask(task as never),
        (error: unknown) =>
          error instanceof ScheduleStoreError &&
          error.code === code &&
          (!pattern || pattern.test(error.message)),
      );
    };
    await rejects(
      { ...(baseTask as object), id: 'bad-cron-range', trigger: { kind: 'cron', expr: '60 0 * * *' } },
      'E_INVALID_CRON',
      /E_CRON_OUT_OF_RANGE|超出/,
    );
    await rejects(
      { ...(baseTask as object), id: 'bad-cron-none', trigger: { kind: 'cron', expr: '0 0 31 2 *' } },
      'E_INVALID_CRON',
      /E_CRON_NO_OCCURRENCE|8 年/,
    );
    await rejects(
      { ...(baseTask as object), id: 'bad-cron-empty', trigger: { kind: 'cron', expr: '   ' } },
      'E_INVALID_CRON',
    );
    await rejects(
      {
        ...(baseTask as object),
        id: 'bad-cron-time',
        trigger: { kind: 'cron', expr: '0 7 * * 1-5', time: '07:00' },
      },
      'E_INVALID_TRIGGER',
      /time/,
    );
    await rejects(
      {
        ...(baseTask as object),
        id: 'bad-cron-weekdays',
        trigger: { kind: 'cron', expr: '0 7 * * 1-5', weekdays: [1] },
      },
      'E_INVALID_TRIGGER',
      /weekdays/,
    );
    await rejects(
      {
        ...(baseTask as object),
        id: 'bad-once',
        trigger: { kind: 'once', time: '07:30' },
      },
      'E_INVALID_TRIGGER',
      /once|一次性/,
    );

    // 存量 once 任务直接落盘，读取时不得崩溃/丢弃。
    const legacyOnce = {
      ...(baseTask as object),
      id: 'legacy-once',
      trigger: { kind: 'once', time: '07:30' },
    };
    map.set(StorageKey.scheduleTasks, JSON.stringify([legacyOnce]));
    const loaded = await listScheduleTasks();
    assert.equal(loaded.length, 1);
    assert.equal(loaded[0]?.id, 'legacy-once');
    assert.equal(loaded[0]?.trigger.kind, 'once');
  } finally {
    __setScheduleStoreDepsForTest(null);
    __resetScheduleStoreForTest();
  }
});

test('P1-1：ScheduleEditorSheet 接收 hasModelKey prop，visible 打开同步初始化并异步仅兜底', () => {
  const tab = read('apps/mobile/src/ui/screens/ScheduleTabView.tsx');
  const editor = read('apps/mobile/src/ui/screens/ScheduleEditorSheet.tsx');
  assert.match(tab, /<ScheduleEditorSheet[\s\S]{0,220}hasModelKey=\{hasModelKey\}/);
  assert.match(editor, /hasModelKey: boolean;/);
  assert.match(editor, /hasModelKey: hasModelKeyProp,/);
  assert.match(editor, /const \[hasModelKey, setHasModelKey\] = useState\(hasModelKeyProp\)/);
  assert.match(editor, /syncedOpenSessionRef[\s\S]{0,400}setHasModelKey\(hasModelKeyProp\)/);
  assert.match(
    editor,
    /const \[manualExpand, setManualExpand\] = useState<ManualConfigExpandState>\(\(\) =>[\s\S]{0,220}hasModelKey: hasModelKeyProp,/,
  );
  assert.match(
    editor,
    /if \(!visible\) return;[\s\S]{0,1200}setHasModelKey\(hasModelKeyProp\);[\s\S]{0,260}createManualConfigExpandState\(\{[\s\S]{0,120}hasModelKey: hasModelKeyProp,/,
  );
  assert.match(editor, /const configured = summary\.configured === true;\s*if \(configured === hasModelKeyProp\) return;/);
  assert.match(editor, /\.catch\(\(\) => \{\s*if \(cancelled\) return;[\s\S]{0,160}setHasModelKey\(hasModelKeyProp\);/);
});

test('P1-2：未配模型时 AI 模板不可用并引导配置，编辑器兜底隐藏死胡同表单与保存态', () => {
  const tab = read('apps/mobile/src/ui/screens/ScheduleTabView.tsx');
  const editor = read('apps/mobile/src/ui/screens/ScheduleEditorSheet.tsx');
  assert.match(tab, /const missingModel = template\.mode === 'agent' && !hasModelKey;/);
  assert.match(tab, /const disabled = !pruned\.available \|\| missingModel;/);
  assert.match(tab, /if \(missingModel\) \{[\s\S]{0,160}需先配置 AI 模型/);
  assert.match(tab, /testID="schedule-template-model-guide"[\s\S]{0,180}onPress=\{onOpenConfig\}/);
  assert.match(tab, /template\.mode === 'agent' && !hasModelKey \? '需先配置 AI 模型'/);
  assert.match(editor, /const isNewAgentMissingModel = !hasModelKey && mode === 'agent' && !initialTask;/);
  assert.match(editor, /isNewAgentMissingModel \? \([\s\S]{0,500}testID="schedule-agent-missing-model-guide"/);
  assert.match(editor, /testID="schedule-agent-missing-model-guide"[\s\S]{0,1600}testID="schedule-agent-missing-model-config"[\s\S]{0,260}onPress=\{openModelConfig\}/);
  assert.match(editor, /const saveBlocked =[\s\S]{0,160}isNewAgentMissingModel/);
  assert.match(editor, /if \(isNewAgentMissingModel\) \{[\s\S]{0,160}setErrorText\('需先配置 AI 模型后才能创建 AI 助手任务'\);\s*return;/);
  assert.match(editor, /footerError =[\s\S]{0,160}isNewAgentMissingModel \? '需先配置 AI 模型后才能创建 AI 助手任务'/);
});

test('P1-3：旧 agent 降级视图提供 ≥48dp 停用按钮，仅改 enabled=false 且保留 agent/其余字段', () => {
  const editor = read('apps/mobile/src/ui/screens/ScheduleEditorSheet.tsx');
  assert.match(editor, /当前未配置模型密钥，任务以只读降级视图展示：可查看原任务描述、停用任务、删除任务或前往配置模型/);
  assert.match(
    editor,
    /\{initialTask\?\.enabled === true \? \([\s\S]{0,500}testID="schedule-agent-degraded-disable"[\s\S]{0,400}className="min-h-\[48px\]/,
  );
  assert.match(editor, /accessibilityLabel="停用任务"[\s\S]{0,500}\{disabling \? '停用中…' : '停用任务'\}/);
  assert.match(
    editor,
    /const disableDegradedTask = async \(\): Promise<void> => \{[\s\S]{0,500}const nextTask: ScheduleTask = \{\s*\.\.\.initialTask,\s*enabled: false,\s*\};/,
  );
  const fnStart = editor.indexOf('const disableDegradedTask');
  const fnEnd = editor.indexOf('const deleteTask', fnStart);
  const fnSource = editor.slice(fnStart, fnEnd);
  assert.doesNotMatch(fnSource, /\bmode\s*:/, '不得覆写 mode，必须原样保留 agent');
  assert.doesNotMatch(fnSource, /\bupdatedAt\s*:/, '除 enabled 外其余字段必须原封不动');
  assert.doesNotMatch(fnSource, /\bbuildTask\(/, '不得用表单重建成新任务');
  assert.match(fnSource, /await saveScheduleTask\(nextTask\);/);
  assert.match(fnSource, /await syncScheduleAlarms\(\);/);
});

test('P1-6：深链日志信号独立递增 refreshSeq 并经 ScheduleTabView 透传刷新已打开抽屉', () => {
  const assistant = read('apps/mobile/src/ui/screens/Assistant.tsx');
  const tab = read('apps/mobile/src/ui/screens/ScheduleTabView.tsx');
  assert.match(assistant, /const \[scheduleLogsRefreshSeq, setScheduleLogsRefreshSeq\] = useState\(0\)/);
  assert.match(
    assistant,
    /if \(openLogsSignal <= 0\) return;[\s\S]{0,220}setScheduleLogsRefreshSeq\(\(prev\) => prev \+ 1\);/,
  );
  const seqIncrements = assistant.match(/setScheduleLogsRefreshSeq\(/g) ?? [];
  assert.equal(seqIncrements.length, 1, '仅 openLogsSignal 分支递增一次');
  assert.match(assistant, /logsRefreshSeq=\{scheduleLogsRefreshSeq\}/);
  assert.match(tab, /logsRefreshSeq\?: number;/);
  assert.match(tab, /logsRefreshSeq = 0,/);
  assert.match(tab, /<ScheduleLogsSheet[\s\S]{0,160}refreshSignal=\{logsRefreshSeq\}/);
});
