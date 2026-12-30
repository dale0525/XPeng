/**
 * AI 模型配置页（Issue #37）。
 *
 * 复用 `SheetShell` + `avoidKeyboard`，明暗双主题全程走 `--c-*` 语义 Token 与
 * `usePalette()`：零硬编码 hex、零动态 className、零渐变阴影。
 *
 * 契约来源：
 * - 6 组服务商预设、HTTPS 校验、6 档思考强度、掩码全部来自 `@xpeng/protocol/src/ai-config`
 *   的冻结实现（不重复造假列表）；
 * - API Key 仅写：已配置时只展示掩码，绝不回填明文；编辑新 Key 时支持显隐切换；
 * - 真正加密落盘经 `aiConfigStore`（原生 `XpengAiConfig`），本组件不缓存明文。
 *
 * 测试连接（Issue #36 已接通）：`onTestConnection` 走 `#36` 的 `testAiConnection(draft)`，
 * 与聊天请求共用同一 OpenAI 客户端/原生 `AiStream` 通道/错误分类；空 Key 时由 `#36` 内部
 * 安全惰性读取已保存密钥，UI 绝不接触明文 Key。前端不再保留裸 `fetch` 回退路径。
 *
 * 边界加固：
 * - Base URL 解析不复用 RN `URL`，改用显式解析器 `normalizedHttpsOrigin` + `validateAiBaseUrl`，
 *   拒绝 `?`/`#`、http 与非 https；
 * - 跨源护栏：已保存密钥但改了不同 https origin 且未输入新 Key 时，拦截「测试连接」与「保存配置」；
 * - API Key 拒绝全部 ASCII 控制字符（`\u0000-\u001f` / `\u007f`）；
 * - 测试/保存/清除三按钮共享 `busy` 互斥禁用；
 * - 所有异常统一映射为脱敏中文，绝不回显原始异常文本或响应体。
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { AppState, Linking, NativeModules, Pressable, ScrollView, Text, TextInput, View } from 'react-native';
import {
  DEFAULT_AI_PRIVACY_SETTINGS,
  type AiConfigSummary,
  type AiErrorCode,
  type AiPrivacySettings,
  type AiProviderConfig,
  type AiProviderPresetId,
  type AiReasoningEffort,
  type AiTestResult,
} from '@xpeng/protocol/src/ai-contracts';
import {
  AI_PROVIDER_PRESETS,
  AI_REASONING_EFFORTS,
  getAiProviderPreset,
  maskApiKey,
  normalizeAiReasoningEffort,
  validateAiBaseUrl,
} from '@xpeng/protocol/src/ai-config';
import { normalizedHttpsOrigin } from '../core/ai/tool-engine';
import { aiConfigStore } from '../core/ai-config-store';
import { usePalette } from '../core/theme';
import { Icon } from './icons';
import { HardwareSwitch, SectionLabel, SheetShell } from './components';
import { SpinnerIcon } from './atoms';

type TestFeedback = { kind: 'idle' | 'testing' | 'success' | 'failed'; text: string };

/** 既有原生模块的只读权限查询（仅 permissionStatus，不触发任何系统弹窗）。 */
interface WifiLocationPermissionNative {
  permissionStatus(): Promise<{
    granted?: boolean;
    locationEnabled?: boolean;
    precise?: boolean;
  }>;
}

interface SystemPermissionStatus {
  precise: boolean;
  locationEnabled: boolean;
}

/** 仅更新单个隐私键，避免用旧快照补齐另一键。 */
function withPrivacyValue(
  current: AiPrivacySettings,
  key: keyof AiPrivacySettings,
  value: boolean,
): AiPrivacySettings {
  return key === 'allowLocation'
    ? { ...current, allowLocation: value }
    : { ...current, allowWifi: value };
}

/** AI 控制面错误码 → 脱敏中文文案（永不回显原始异常/响应体）。 */
const TEST_ERROR_TEXT: Record<AiErrorCode, string> = {
  not_configured: '尚未配置模型或密钥',
  network: '网络异常，请检查网络连接后重试',
  auth: '鉴权失败，请检查 API Key 是否正确',
  rate_limited: '请求过于频繁，请稍后重试',
  server: '模型服务异常，请稍后重试',
  invalid_response: '模型返回异常响应，请检查模型名或思考强度档位',
  forbidden: '该操作被安全策略禁止',
  confirmation_required: '该操作需要人工确认',
  confirmation_expired: '确认已过期，请重新发起',
  cancelled: '已取消',
  blocked: '操作被安全策略拦截',
  unknown: '连接失败，请检查网络、Base URL 或 API Key',
};

/** L0–L3 四级控车安全边界（最终锁定分级文案）。 */
const SECURITY_LEVELS: ReadonlyArray<{
  badge: string;
  danger: 'none' | 'low' | 'warning' | 'high';
  text: string;
}> = [
  { badge: 'L0 只读', danger: 'none', text: '查电量、续航、门窗锁态等脱敏车况，直接返回' },
  { badge: 'L1 舒适', danger: 'low', text: '空调、方向盘/座椅加热、闪灯、锁车等低风险舒适指令，可直接执行' },
  {
    badge: 'L2 敏感',
    danger: 'warning',
    text: '解锁车门、电动尾门、降窗通风、鸣笛、临停、远程启动、远程查看，必须人工二次确认',
  },
  { badge: 'L3 禁触', danger: 'high', text: '直线召唤等实体挪车与高危底盘动作，严禁 AI 触碰' },
];

type ParsedBaseUrl =
  | { ok: true; normalized: string; origin: string }
  | { ok: false; error: string };

/**
 * 严格解析 https Base URL（在协议 `validateAiBaseUrl` 之上再拒绝 query/fragment）。
 *
 * 不使用 React Native 的 `URL`（不同引擎实现差异大）：显式拒绝 `?`/`#`，origin 归一
 * 直接复用 `#36` 导出的显式解析器 `normalizedHttpsOrigin`，并拼接去尾斜杠的路径。
 */
function parseHttpsBaseUrl(raw: string): ParsedBaseUrl {
  const basic = validateAiBaseUrl(raw);
  if (!basic.ok) return { ok: false, error: basic.error ?? 'Base URL 非法' };
  const text = raw.trim();
  if (text.includes('?')) return { ok: false, error: 'Base URL 不能包含查询参数（?）' };
  if (text.includes('#')) return { ok: false, error: 'Base URL 不能包含片段（#）' };
  const origin = normalizedHttpsOrigin(text);
  if (!origin) return { ok: false, error: 'Base URL 必须为合法的 https:// 地址' };
  const afterScheme = text.slice(text.indexOf('://') + 3);
  const slash = afterScheme.indexOf('/');
  const path = slash >= 0 ? afterScheme.slice(slash).replace(/\/+$/, '') : '';
  return { ok: true, normalized: `${origin}${path}`, origin };
}

/** 跨来源复用已保存密钥的统一拦截文案。 */
const ORIGIN_CHANGED_MESSAGE = 'Base URL 来源已变更，请先输入新服务商的 API Key 或清除旧配置';

export function AiConfigSheet({
  visible,
  onClose,
  summary,
  onSaved,
  onCleared,
  onTestConnection,
}: {
  visible: boolean;
  onClose: () => void;
  summary: AiConfigSummary;
  onSaved: (next: AiConfigSummary) => void;
  onCleared: () => void;
  onTestConnection: (draft: AiProviderConfig) => Promise<AiTestResult>;
}): React.JSX.Element {
  const palette = usePalette();

  const [providerId, setProviderId] = useState<AiProviderPresetId>('deepseek');
  const [baseUrl, setBaseUrl] = useState('');
  const [model, setModel] = useState('');
  const [reasoningEffort, setReasoningEffort] = useState<AiReasoningEffort>('none');
  const [apiKeyInput, setApiKeyInput] = useState('');
  const [showKey, setShowKey] = useState(false);
  const [test, setTest] = useState<TestFeedback>({ kind: 'idle', text: '' });
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const [clearing, setClearing] = useState(false);
  const [confirmClear, setConfirmClear] = useState(false);
  const [privacy, setPrivacy] = useState<AiPrivacySettings>({ ...DEFAULT_AI_PRIVACY_SETTINGS });
  const [privacyError, setPrivacyError] = useState('');
  const [privacyReady, setPrivacyReady] = useState(false);
  const [privacyBusy, setPrivacyBusy] = useState(false);
  const [permissionStatus, setPermissionStatus] = useState<SystemPermissionStatus | null>(null);

  const requestSeqRef = useRef(0);
  const permissionSeqRef = useRef(0);
  /** 最近一次已确认的持久化隐私状态：任何写入失败只能回滚到这里，不能用乐观旧值。 */
  const confirmedPrivacyRef = useRef<AiPrivacySettings>({ ...DEFAULT_AI_PRIVACY_SETTINGS });
  /** 同步写入锁：串行化隐私切换，防止同帧连点与订阅回包覆盖待写值。 */
  const privacyWriteInFlightRef = useRef(false);
  const privacyReadyRef = useRef(false);
  /** 同步互斥锁：防止同帧双击 / 跨按钮连点重入（state 异步更新前会穿透退栏）。 */
  const busyRef = useRef(false);
  /** 用户是否已手动编辑过表单：编辑期间不被外部摘要刷新覆盖。 */
  const dirtyRef = useRef(false);

  /** 作废在途操作的回包并释放同步锁（关闭 / 卸载 / 发起新请求时）——#36 负责真实超时与取消。 */
  const invalidateInflight = useCallback((): void => {
    requestSeqRef.current += 1;
    busyRef.current = false;
  }, []);

  // 打开时或外部摘要在未编辑状态下变化时回填（已配置回填除密钥外的字段；未配置回填默认预设）。
  useEffect(() => {
    if (!visible) {
      invalidateInflight();
      dirtyRef.current = false;
      // 关窗即清掉尚未保存的明文 Key 与显隐状态，不留在组件内存里等下次重开。
      setApiKeyInput('');
      setShowKey(false);
      return;
    }
    if (dirtyRef.current) return;
    const preset = getAiProviderPreset(summary.configured ? summary.providerId : 'deepseek');
    setProviderId(summary.configured ? (summary.providerId as AiProviderPresetId) : 'deepseek');
    setBaseUrl(summary.configured ? summary.baseUrl : preset?.baseUrl ?? '');
    setModel(summary.configured ? summary.model : preset?.defaultModel ?? '');
    setReasoningEffort(normalizeAiReasoningEffort(summary.reasoningEffort));
    setApiKeyInput('');
    setShowKey(false);
    setTest({ kind: 'idle', text: '' });
    setSaving(false);
    setTesting(false);
    setClearing(false);
    setConfirmClear(false);
  }, [
    visible,
    summary.configured,
    summary.providerId,
    summary.baseUrl,
    summary.model,
    summary.reasoningEffort,
    invalidateInflight,
  ]);

  // 只读权限检测：失败/模块缺失时不误报，且绝不调用 requestPermissions 弹系统框。
  const refreshPermissionStatus = useCallback(async (): Promise<void> => {
    const seq = permissionSeqRef.current + 1;
    permissionSeqRef.current = seq;
    const wifiLocation = (NativeModules as { XpengWifiLocation?: WifiLocationPermissionNative })
      .XpengWifiLocation;
    if (!wifiLocation || typeof wifiLocation.permissionStatus !== 'function') {
      if (seq === permissionSeqRef.current) setPermissionStatus(null);
      return;
    }
    try {
      const raw = await wifiLocation.permissionStatus();
      if (seq !== permissionSeqRef.current) return;
      if (!raw || typeof raw !== 'object') {
        setPermissionStatus(null);
        return;
      }
      const precise = raw.precise ?? raw.granted === true;
      setPermissionStatus({
        precise: precise === true,
        locationEnabled: raw.locationEnabled === true,
      });
    } catch {
      if (seq === permissionSeqRef.current) setPermissionStatus(null);
    }
  }, []);

  // 打开弹窗 / 回到前台时同步隐私开关与系统权限；订阅变化并在卸载/关窗时清理。
  useEffect(() => {
    if (!visible) {
      privacyReadyRef.current = false;
      setPrivacyReady(false);
      return undefined;
    }
    let cancelled = false;
    privacyReadyRef.current = false;
    setPrivacyReady(false);
    const syncFromStoreAndSystem = async (): Promise<void> => {
      try {
        const next = await aiConfigStore.getPrivacySettings();
        if (!cancelled && !privacyWriteInFlightRef.current) {
          confirmedPrivacyRef.current = { ...next };
          setPrivacy({ ...next });
        }
      } catch {
        // store 内部已 fail-closed 返回默认值，这里再兜一层避免未处理 rejection。
      } finally {
        if (!cancelled) {
          privacyReadyRef.current = true;
          setPrivacyReady(true);
        }
      }
      if (!cancelled) await refreshPermissionStatus();
    };
    setPrivacyError('');
    void syncFromStoreAndSystem();
    const unsubscribe = aiConfigStore.subscribePrivacySettings((next) => {
      // 写入锁内忽略订阅回包，避免旧快照覆盖正在提交的切换；写完成由写流程统一确认。
      if (cancelled || privacyWriteInFlightRef.current) return;
      const confirmed = { ...next };
      confirmedPrivacyRef.current = confirmed;
      setPrivacy(confirmed);
    });
    const appStateSub = AppState.addEventListener('change', (state) => {
      if (state === 'active') void syncFromStoreAndSystem();
    });
    return () => {
      cancelled = true;
      unsubscribe();
      appStateSub.remove();
    };
  }, [visible, refreshPermissionStatus]);

  // 卸载时作废在途回包。
  useEffect(() => () => invalidateInflight(), [invalidateInflight]);

  const parsedBase = parseHttpsBaseUrl(baseUrl);
  const urlInvalid = baseUrl.trim().length > 0 && !parsedBase.ok;
  const preset = getAiProviderPreset(providerId);
  const effortSupported = preset ? preset.reasoningEfforts.includes(reasoningEffort) : true;
  const statusConfigured = summary.configured;
  /** 跨源守卫：已保存密钥 + 改了不同 https origin + 未输入新 Key → 拦住测试/保存。 */
  const originChangedBlocked =
    summary.hasApiKey &&
    !apiKeyInput.trim() &&
    parsedBase.ok &&
    (normalizedHttpsOrigin(summary.baseUrl) ?? null) !== parsedBase.origin;
  /** 三个操作按钮共享互斥态：任一在途时全部禁用，防重入。 */
  const busy = testing || saving || clearing;

  const applyPreset = (id: AiProviderPresetId): void => {
    const next = getAiProviderPreset(id);
    if (!next) return;
    dirtyRef.current = true;
    setProviderId(id);
    // 直接写入预设值：切「自定义」时 baseUrl/defaultModel 为空串，一并清空旧值。
    setBaseUrl(next.baseUrl);
    setModel(next.defaultModel);
    setReasoningEffort(next.defaultReasoningEffort);
  };

  /** 校验配置（测试与保存共用）。返回中文错误提示，null 表示可继续。 */
  const validateInputs = (): string | null => {
    const parsed = parseHttpsBaseUrl(baseUrl);
    if (!parsed.ok) return parsed.error;
    if (!model.trim()) return '模型名称 (Model ID) 不能为空';
    if (/[\u0000-\u001f\u007f]/.test(model)) return '模型名称 (Model ID) 不能包含控制字符';
    if (!effortSupported) {
      return `当前服务商预设不支持思考强度「${reasoningEffort}」，请改选受支持的档位`;
    }
    if (/[\u0000-\u001f\u007f]/.test(apiKeyInput)) {
      return 'API Key 不能包含控制字符';
    }
    if (summary.hasApiKey && !apiKeyInput.trim()) {
      if ((normalizedHttpsOrigin(summary.baseUrl) ?? null) !== parsed.origin) {
        return ORIGIN_CHANGED_MESSAGE;
      }
    } else if (!apiKeyInput.trim()) {
      return '请先填写 API Key';
    }
    return null;
  };

  const runTestConnection = async (): Promise<void> => {
    if (busyRef.current) return;
    busyRef.current = true;
    const invalid = validateInputs();
    if (invalid) {
      busyRef.current = false;
      setTest({ kind: 'failed', text: invalid });
      return;
    }
    const parsed = parseHttpsBaseUrl(baseUrl);
    if (!parsed.ok) {
      busyRef.current = false;
      setTest({ kind: 'failed', text: parsed.error });
      return;
    }
    const key = apiKeyInput.trim();

    // 已接通 #36 真引擎：同一 OpenAI 客户端/原生 AiStream 通道/错误分类；
    // 空 Key 时由 #36 内部安全惰性读取已保存密钥（同源校验在引擎内再次强制），UI 不接触明文。
    const seq = requestSeqRef.current + 1;
    requestSeqRef.current = seq;
    setTesting(true);
    setTest({ kind: 'testing', text: '正在测试连接…' });
    try {
      const result = await onTestConnection({
        providerId,
        baseUrl: parsed.normalized,
        model: model.trim(),
        reasoningEffort,
        ...(key ? { apiKey: key } : {}),
      });
      if (seq !== requestSeqRef.current) return;
      if (result.ok) {
        setTest({
          kind: 'success',
          text: `连接成功${typeof result.latencyMs === 'number' ? ` · 延迟 ${result.latencyMs} ms` : ''} · 模型响应正常`,
        });
      } else {
        setTest({ kind: 'failed', text: TEST_ERROR_TEXT[result.errorCode ?? 'unknown'] });
      }
    } catch {
      if (seq === requestSeqRef.current) {
        setTest({ kind: 'failed', text: TEST_ERROR_TEXT.unknown });
      }
    } finally {
      if (seq === requestSeqRef.current) {
        setTesting(false);
        busyRef.current = false;
      }
    }
  };

  const saveConfig = async (): Promise<void> => {
    if (busyRef.current) return;
    busyRef.current = true;
    const invalid = validateInputs();
    if (invalid) {
      busyRef.current = false;
      setTest({ kind: 'failed', text: invalid });
      return;
    }
    const parsed = parseHttpsBaseUrl(baseUrl);
    if (!parsed.ok) {
      busyRef.current = false;
      setTest({ kind: 'failed', text: parsed.error });
      return;
    }
    const key = apiKeyInput.trim();
    const seq = requestSeqRef.current + 1;
    requestSeqRef.current = seq;
    setSaving(true);
    try {
      if (aiConfigStore.isAvailable()) {
        const result = await aiConfigStore.saveConfig({
          providerId,
          baseUrl: parsed.normalized,
          model: model.trim(),
          reasoningEffort,
          apiKey: key ? key : undefined,
        });
        if (seq !== requestSeqRef.current) return;
        onSaved(result);
      } else {
        // 无原生模块时用本地摘要回填，保证 UI 可联动演示（真正加密落盘在原生侧）。
        if (seq !== requestSeqRef.current) return;
        onSaved({
          configured: true,
          providerId,
          baseUrl: parsed.normalized,
          model: model.trim(),
          reasoningEffort,
          hasApiKey: Boolean(key) || summary.hasApiKey,
          maskedKey: key ? maskApiKey(key) : summary.maskedKey,
        });
      }
      onClose();
    } catch {
      if (seq === requestSeqRef.current) setTest({ kind: 'failed', text: '保存失败，请稍后重试' });
    } finally {
      if (seq === requestSeqRef.current) {
        setSaving(false);
        busyRef.current = false;
      }
    }
  };

  const clearConfig = async (): Promise<void> => {
    if (busyRef.current) return;
    busyRef.current = true;
    if (!confirmClear) {
      setConfirmClear(true);
      busyRef.current = false;
      return;
    }
    const seq = requestSeqRef.current + 1;
    requestSeqRef.current = seq;
    setClearing(true);
    try {
      if (aiConfigStore.isAvailable()) await aiConfigStore.clearConfig();
      if (seq !== requestSeqRef.current) return;
      onCleared();
      setConfirmClear(false);
      setTest({ kind: 'idle', text: '' });
      onClose();
    } catch {
      // 清除失败：保持弹窗开启并给出红色失败提示，绝不吞错关窗造成「已清除」假象。
      if (seq === requestSeqRef.current) setTest({ kind: 'failed', text: '清除失败，请稍后重试' });
    } finally {
      if (seq === requestSeqRef.current) {
        setClearing(false);
        busyRef.current = false;
      }
    }
  };

  /** 隐私开关即时落盘：串行乐观更新，失败回滚到已确认值并给出温和内嵌提示；完全独立于表单校验与 API Key。 */
  const togglePrivacy = async (key: keyof AiPrivacySettings, next: boolean): Promise<void> => {
    if (privacyWriteInFlightRef.current || !privacyReadyRef.current) return;
    privacyWriteInFlightRef.current = true;
    setPrivacyBusy(true);
    setPrivacy((current) => withPrivacyValue(current, key, next));
    setPrivacyError('');
    try {
      const patch: Partial<AiPrivacySettings> =
        key === 'allowLocation' ? { allowLocation: next } : { allowWifi: next };
      const saved = await aiConfigStore.setPrivacySettings(patch);
      const confirmed = { ...saved };
      confirmedPrivacyRef.current = confirmed;
      setPrivacy(confirmed);
      if (confirmed.allowLocation || confirmed.allowWifi) void refreshPermissionStatus();
    } catch {
      // 绝不使用乐观旧值回滚：始终恢复最近一次持久化确认状态。
      setPrivacy({ ...confirmedPrivacyRef.current });
      setPrivacyError('隐私开关保存失败，已恢复原状态，请稍后重试');
    } finally {
      privacyWriteInFlightRef.current = false;
      setPrivacyBusy(false);
      setPrivacy({ ...confirmedPrivacyRef.current });
    }
  };

  const anyPrivacyEnabled = privacy.allowLocation || privacy.allowWifi;
  const missingPrecise = permissionStatus !== null && !permissionStatus.precise;
  const locationDisabled = permissionStatus !== null && !permissionStatus.locationEnabled;
  const showPermissionHint = anyPrivacyEnabled && (missingPrecise || locationDisabled);
  const missingPermissionLabel =
    missingPrecise && locationDisabled
      ? '未授予精确定位权限，且系统定位总开关已关闭'
      : missingPrecise
        ? '未授予精确定位权限'
        : '系统定位总开关已关闭';
  const permissionImpactText =
    privacy.allowLocation && privacy.allowWifi
      ? '可能无法读取位置或 Wi-Fi 名称'
      : privacy.allowLocation
        ? '可能无法读取手机位置'
        : '可能无法读取当前 Wi-Fi 名称';

  const statusColor =
    test.kind === 'success' ? palette['on-secondary-container'] : palette['on-error-container'];
  const statusBg = test.kind === 'success' ? palette['secondary-container'] : palette['error-container'];
  const statusBorder = test.kind === 'success' ? palette.secondary : palette.error;

  return (
    <SheetShell
      visible={visible}
      onClose={onClose}
      title="AI 模型配置"
      titleAccent
      height="92%"
      avoidKeyboard
      largeCloseTarget
      right={
        <View
          testID="ai-config-status"
          className="flex-row items-center gap-1.5 rounded border border-outline-variant px-2 py-1">
          <View
            className="w-1.5 h-1.5 rounded-full"
            style={{ backgroundColor: statusConfigured ? palette.secondary : palette.outline }}
          />
          <Text className="text-[10px] font-label text-on-surface-variant">
            {statusConfigured ? '已配置' : '未配置'}
          </Text>
        </View>
      }>
      <ScrollView
        className="flex-1"
        contentContainerClassName="px-4 pt-3 pb-6"
        showsVerticalScrollIndicator={false}
        keyboardShouldPersistTaps="handled">
        {/* 01 // 服务商预设 */}
        <View className="mb-5">
          <SectionLabel>01 // 服务商预设</SectionLabel>
          <View className="flex-row flex-wrap justify-between gap-y-2">
            {AI_PROVIDER_PRESETS.map((item) => {
              const selected = item.id === providerId;
              return (
                <Pressable
                  key={item.id}
                  testID={`ai-preset-${item.id}`}
                  onPress={() => applyPreset(item.id)}
                  accessibilityRole="button"
                  accessibilityLabel={item.label}
                  accessibilityState={{ selected }}
                  className="w-[31%] h-11 rounded items-center justify-center border active:translate-y-[1px]"
                  style={{
                    backgroundColor: selected ? palette.primary : palette['surface-container-low'],
                    borderColor: selected ? palette.primary : palette['outline-variant'],
                  }}>
                  <Text
                    className="text-[12px] font-label"
                    style={{ color: selected ? palette['on-primary'] : palette['on-surface'] }}
                    numberOfLines={1}>
                    {item.label}
                  </Text>
                </Pressable>
              );
            })}
          </View>
          <Text className="text-[11px] font-body text-on-surface-variant mt-2">
            选择预设将自动填充接口地址与推荐模型名，随时可手动覆盖
          </Text>
        </View>

        {/* 02 // 连接参数 */}
        <View className="mb-5">
          <SectionLabel>02 // 连接参数</SectionLabel>
          <View
            className="rounded border border-outline-variant bg-surface-container-low p-3.5"
            style={{ gap: 10 }}>
            {/* Base URL */}
            <View>
              <Text className="text-[11px] font-label text-on-surface-variant mb-1">接口地址 (Base URL)</Text>
              <View
                className="h-11 flex-row items-center rounded border px-3"
                style={{
                  backgroundColor: palette['surface-dim'],
                  borderColor: urlInvalid || originChangedBlocked ? palette.error : palette['outline-variant'],
                }}>
                <TextInput
                  testID="ai-base-url"
                  value={baseUrl}
                  onChangeText={(text) => {
                    dirtyRef.current = true;
                    setBaseUrl(text);
                  }}
                  autoCapitalize="none"
                  autoCorrect={false}
                  keyboardType="url"
                  placeholder="https://api.deepseek.com"
                  placeholderTextColor={palette['on-surface-variant']}
                  className="flex-1 h-11 text-[13px] font-label text-on-surface"
                />
              </View>
              {urlInvalid ? (
                <Text
                  testID="ai-base-url-error"
                  className="text-[11px] font-label mt-1"
                  style={{ color: palette.error }}>
                  {parsedBase.ok ? '' : parsedBase.error}
                </Text>
              ) : originChangedBlocked ? (
                <Text
                  testID="ai-origin-change-hint"
                  className="text-[11px] font-label mt-1"
                  style={{ color: palette.error }}>
                  {ORIGIN_CHANGED_MESSAGE}
                </Text>
              ) : null}
            </View>

            {/* Model ID */}
            <View>
              <Text className="text-[11px] font-label text-on-surface-variant mb-1">
                模型名称 (Model ID)
              </Text>
              <View
                className="h-11 flex-row items-center rounded border px-3"
                style={{ backgroundColor: palette['surface-dim'], borderColor: palette['outline-variant'] }}>
                <TextInput
                  testID="ai-model-id"
                  value={model}
                  onChangeText={(text) => {
                    dirtyRef.current = true;
                    setModel(text);
                  }}
                  autoCapitalize="none"
                  autoCorrect={false}
                  placeholder="deepseek-chat"
                  placeholderTextColor={palette['on-surface-variant']}
                  className="flex-1 h-11 text-[13px] font-label text-on-surface"
                />
              </View>
            </View>

            {/* 思考强度 3×2 等宽胶囊组（复用协议 AI_REASONING_EFFORTS） */}
            <View>
              <Text className="text-[11px] font-label text-on-surface-variant mb-1">思考强度</Text>
              <View className="flex-row flex-wrap justify-between gap-y-2">
                {AI_REASONING_EFFORTS.map((effort) => {
                  const selected = effort === reasoningEffort;
                  return (
                    <Pressable
                      key={effort}
                      testID={`ai-effort-${effort}`}
                      onPress={() => {
                        dirtyRef.current = true;
                        setReasoningEffort(effort);
                      }}
                      accessibilityRole="button"
                      accessibilityLabel={`思考强度 ${effort}`}
                      accessibilityState={{ selected }}
                      className="w-[31%] h-11 rounded items-center justify-center border active:translate-y-[1px]"
                      style={{
                        backgroundColor: selected ? palette.primary : palette['surface-container-low'],
                        borderColor: selected ? palette.primary : palette['outline-variant'],
                      }}>
                      <Text
                        className="text-[12px] font-label tabular-nums"
                        style={{ color: selected ? palette['on-primary'] : palette['on-surface'] }}>
                        {effort}
                      </Text>
                    </Pressable>
                  );
                })}
              </View>
              <Text className="text-[11px] font-body text-on-surface-variant mt-1">
                档位越高推理越充分、耗时与费用越高；默认 none 最快最省。
              </Text>
            </View>

            {/* API Key */}
            <View>
              <Text className="text-[11px] font-label text-on-surface-variant mb-1">API Key</Text>
              <View
                className="h-11 flex-row items-center rounded border px-3"
                style={{ backgroundColor: palette['surface-dim'], borderColor: palette['outline-variant'] }}>
                <TextInput
                  testID="ai-api-key"
                  value={apiKeyInput}
                  onChangeText={(text) => {
                    dirtyRef.current = true;
                    setApiKeyInput(text);
                  }}
                  secureTextEntry={!showKey}
                  autoCapitalize="none"
                  autoCorrect={false}
                  placeholder={summary.hasApiKey ? summary.maskedKey : 'sk-...'}
                  placeholderTextColor={palette['on-surface-variant']}
                  className="flex-1 h-11 text-[13px] font-label text-on-surface"
                />
                <Pressable
                  testID="ai-toggle-key"
                  onPress={() => setShowKey((v) => !v)}
                  accessibilityRole="button"
                  accessibilityLabel={showKey ? '隐藏密钥' : '显示密钥'}
                  className="min-h-[44px] h-11 px-2 items-center justify-center active:translate-y-[1px]">
                  <Text className="text-[11px] font-label text-on-surface">
                    {showKey ? '隐藏' : '显示'}
                  </Text>
                </Pressable>
              </View>
              <View className="flex-row items-center gap-1.5 mt-1">
                <Text className="text-[14px] font-icon" style={{ color: palette['on-surface-variant'] }}>
                  {Icon.lock}
                </Text>
                <Text className="text-[11px] font-body text-on-surface-variant">
                  仅通过 Android Keystore 加密保存于本机；已配置时只展示掩码，绝不回填明文
                </Text>
              </View>
            </View>

            {/* 测试连接结果反馈条 */}
            {test.kind !== 'idle' ? (
              <View
                testID="ai-test-result"
                className="flex-row items-center gap-2 rounded border px-3 py-2.5"
                style={{
                  backgroundColor: test.kind === 'testing' ? palette['surface-container-low'] : statusBg,
                  borderColor: test.kind === 'testing' ? palette['outline-variant'] : statusBorder,
                }}>
                {test.kind === 'testing' ? (
                  <SpinnerIcon size={16} color={palette['on-surface-variant']} />
                ) : (
                  <Text
                    className="text-[16px] font-icon"
                    style={{ color: statusColor }}>
                    {test.kind === 'success' ? Icon.check_circle : Icon.priority_high}
                  </Text>
                )}
                <Text
                  className="flex-1 text-[11px] font-label"
                  style={{ color: test.kind === 'testing' ? palette['on-surface-variant'] : statusColor }}>
                  {test.text}
                </Text>
              </View>
            ) : null}

            {/* 测试连接 / 保存配置 */}
            <View className="flex-row gap-2.5">
              <Pressable
                testID="ai-test-connection"
                onPress={() => {
                  void runTestConnection();
                }}
                disabled={busy || urlInvalid || originChangedBlocked}
                accessibilityRole="button"
                accessibilityLabel="测试连接"
                className="flex-1 h-11 rounded items-center justify-center border active:translate-y-[1px]"
                style={{
                  backgroundColor: palette['surface-container-low'],
                  borderColor: palette['outline-variant'],
                  opacity: busy || urlInvalid || originChangedBlocked ? 0.45 : 1,
                }}>
                <Text className="text-[13px] font-label text-on-surface">测试连接</Text>
              </Pressable>
              <Pressable
                testID="ai-save-config"
                onPress={() => {
                  void saveConfig();
                }}
                disabled={busy || urlInvalid || originChangedBlocked}
                accessibilityRole="button"
                accessibilityLabel="保存配置"
                className="flex-1 h-11 rounded items-center justify-center active:translate-y-[1px]"
                style={{
                  backgroundColor: palette.primary,
                  opacity: busy || urlInvalid || originChangedBlocked ? 0.45 : 1,
                }}>
                <Text className="text-[13px] font-label font-bold text-on-primary">
                  {saving ? '保存中…' : '保存配置'}
                </Text>
              </Pressable>
            </View>

            {/* 清除已保存配置（虚线红框，二次确认） */}
            <Pressable
              testID="ai-clear-config"
              onPress={() => {
                void clearConfig();
              }}
              disabled={busy}
              accessibilityRole="button"
              accessibilityLabel={confirmClear ? '再次点击确认清除' : '清除已保存配置'}
              className="w-full h-11 rounded items-center justify-center border border-dashed active:translate-y-[1px]"
              style={{ borderColor: palette.error, opacity: busy ? 0.45 : 1 }}>
              <Text className="text-[13px] font-label" style={{ color: palette.error }}>
                {clearing ? '清除中…' : confirmClear ? '再次点击确认清除全部配置' : '清除已保存配置'}
              </Text>
            </Pressable>
          </View>
        </View>

        {/* 03 // 信息共享与隐私权限 */}
        <View className="mb-5">
          <SectionLabel>03 // 信息共享与隐私权限</SectionLabel>
          <View className="rounded border border-outline-variant bg-surface-container-low overflow-hidden">
            <View className="px-3.5 py-2.5 border-b border-outline-variant">
              <View className="flex-row items-center justify-between gap-3">
                <Text className="flex-1 text-[13px] font-body font-semibold text-on-surface">
                  共享位置与室外天气
                </Text>
                <Pressable
                  testID="ai-privacy-location-switch"
                  onPress={() => {
                    void togglePrivacy('allowLocation', !privacy.allowLocation);
                  }}
                  disabled={!privacyReady || privacyBusy}
                  accessibilityRole="switch"
                  accessibilityState={{ checked: privacy.allowLocation, disabled: !privacyReady || privacyBusy }}
                  accessibilityLabel="共享位置与室外天气"
                  style={{ minHeight: 48, minWidth: 56, justifyContent: 'center' }}>
                  <View pointerEvents="none" importantForAccessibility="no-hide-descendants">
                    <HardwareSwitch
                      value={privacy.allowLocation}
                      onChange={(next) => {
                        void togglePrivacy('allowLocation', next);
                      }}
                      disabled={!privacyReady || privacyBusy}
                      accessibilityLabel="共享位置与室外天气"
                    />
                  </View>
                </Pressable>
              </View>
              <Text className="text-[11px] font-body text-on-surface-variant leading-relaxed mt-0.5">
                开启后助手可查看车辆与手机位置、人车距离、常用地点，并按需以公里级粗略区域查询室外温度与天气；关闭时底层直接阻断
              </Text>
            </View>
            <View className="px-3.5 py-2.5">
              <View className="flex-row items-center justify-between gap-3">
                <Text className="flex-1 text-[13px] font-body font-semibold text-on-surface">
                  共享当前 Wi-Fi 名称
                </Text>
                <Pressable
                  testID="ai-privacy-wifi-switch"
                  onPress={() => {
                    void togglePrivacy('allowWifi', !privacy.allowWifi);
                  }}
                  disabled={!privacyReady || privacyBusy}
                  accessibilityRole="switch"
                  accessibilityState={{ checked: privacy.allowWifi, disabled: !privacyReady || privacyBusy }}
                  accessibilityLabel="共享当前 Wi-Fi 名称"
                  style={{ minHeight: 48, minWidth: 56, justifyContent: 'center' }}>
                  <View pointerEvents="none" importantForAccessibility="no-hide-descendants">
                    <HardwareSwitch
                      value={privacy.allowWifi}
                      onChange={(next) => {
                        void togglePrivacy('allowWifi', next);
                      }}
                      disabled={!privacyReady || privacyBusy}
                      accessibilityLabel="共享当前 Wi-Fi 名称"
                    />
                  </View>
                </Pressable>
              </View>
              <Text className="text-[11px] font-body text-on-surface-variant leading-relaxed mt-0.5">
                开启后助手可查看当前连接的 Wi-Fi 名称及是否命中自动解闭锁例外规则；受系统限制需已开启精确定位与定位开关
              </Text>
            </View>
          </View>
          {privacyError ? (
            <View
              testID="ai-privacy-error"
              className="flex-row items-start gap-2 rounded border border-outline-variant px-3 py-2 mt-2"
              style={{ backgroundColor: palette['warning-container'] }}>
              <Text
                className="text-[14px] font-icon mt-0.5"
                style={{ color: palette['on-warning-container'] }}>
                {Icon.info}
              </Text>
              <Text
                className="flex-1 text-[11px] font-body leading-relaxed"
                style={{ color: palette['on-warning-container'] }}>
                {privacyError}
              </Text>
            </View>
          ) : null}
          {showPermissionHint ? (
            <View
              testID="ai-permission-hint"
              className="flex-row items-start gap-2.5 rounded border border-outline-variant px-3 py-2.5 mt-2"
              style={{ backgroundColor: palette['warning-container'] }}>
              <Text
                className="text-[16px] font-icon mt-0.5"
                style={{ color: palette['on-warning-container'] }}>
                {Icon.info}
              </Text>
              <View className="flex-1 min-w-0" style={{ gap: 6 }}>
                <Text
                  className="text-[11px] font-body leading-relaxed"
                  style={{ color: palette['on-warning-container'] }}>
                  {`${missingPermissionLabel}；开启的共享项${permissionImpactText}。`}
                </Text>
                <Pressable
                  testID="ai-open-system-settings"
                  onPress={() => {
                    void Linking.openSettings().catch(() => {});
                  }}
                  accessibilityRole="button"
                  accessibilityLabel="前往系统设置"
                  className="self-start px-3 rounded border border-outline-variant items-center justify-center active:translate-y-[1px]"
                  style={{ backgroundColor: palette['surface-container-low'], minHeight: 48 }}>
                  <Text className="text-[11px] font-label text-on-surface">前往系统设置</Text>
                </Pressable>
              </View>
            </View>
          ) : null}
        </View>

        {/* 04 // 安全与隐私说明 */}
        <View>
          <SectionLabel>04 // 安全与隐私说明</SectionLabel>
          <View className="rounded border border-outline-variant bg-surface-container-low overflow-hidden">
            <View className="flex-row items-center justify-between px-3.5 py-2.5 border-b border-outline-variant">
              <Text className="text-[13px] font-body font-semibold text-on-surface">4 级控车安全边界</Text>
              <Text className="text-[16px] font-icon" style={{ color: palette['on-surface-variant'] }}>
                {Icon.shield}
              </Text>
            </View>
            {SECURITY_LEVELS.map((level) => {
              const badgeBg =
                level.danger === 'none'
                  ? palette['secondary-container']
                  : level.danger === 'low'
                    ? palette['surface-variant']
                    : level.danger === 'warning'
                      ? palette['warning-container']
                      : palette['error-container'];
              const badgeFg =
                level.danger === 'none'
                  ? palette['on-secondary-container']
                  : level.danger === 'low'
                    ? palette['on-surface']
                    : level.danger === 'warning'
                      ? palette['on-warning-container']
                      : palette['on-error-container'];
              return (
                <View
                  key={level.badge}
                  className="flex-row items-start gap-2.5 px-3.5 py-2.5 border-b border-outline-variant">
                  <View className="rounded px-2 py-0.5" style={{ backgroundColor: badgeBg }}>
                    <Text className="text-[10px] font-mono font-medium" style={{ color: badgeFg }}>
                      {level.badge}
                    </Text>
                  </View>
                  <Text className="flex-1 text-[12px] font-body text-on-surface">{level.text}</Text>
                </View>
              );
            })}
            <View className="bg-surface-dim px-3.5 py-2.5">
              <Text className="text-[10px] font-label text-on-surface-variant leading-relaxed">
                完整车架号、车牌、令牌与蓝牙密钥永不外发；位置与 Wi-Fi 名称默认关闭，仅在设置中主动开启后按需提供。API 密钥仅用于所选模型服务商接口鉴权，不写入对话内容或发往其他第三方
              </Text>
            </View>
          </View>
        </View>
      </ScrollView>
    </SheetShell>
  );
}
