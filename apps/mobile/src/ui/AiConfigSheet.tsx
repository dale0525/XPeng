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
 * P0-1 加固（测试连接）：
 * - 预留 `onTestConnection` 接缝，供 `#36` 引擎在 `core/ai` 内用加密密钥做真探测；
 * - 无接缝时仅允许用户**输入新 Key** 后才前端直测，绝不用「仅已存密钥」裸发无认证请求误报 401；
 * - `new URL()` 显式拒绝 `search`/`hash`；拒绝 `apiKey` 含 `\r`/`\n`；`fetch` 设 `redirect: 'error'`；
 * - `AbortController` / timer 存 ref 并维护 `requestSeq`，关闭/卸载/新请求时取消，旧回包按序号丢弃；
 * - 所有异常统一映射为脱敏中文，绝不回显原始异常文本或响应体。
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { Pressable, ScrollView, Text, TextInput, View } from 'react-native';
import type {
  AiConfigSummary,
  AiErrorCode,
  AiProviderConfig,
  AiProviderPresetId,
  AiReasoningEffort,
  AiTestResult,
} from '@xpeng/protocol/src/ai-contracts';
import {
  AI_PROVIDER_PRESETS,
  AI_REASONING_EFFORTS,
  getAiProviderPreset,
  maskApiKey,
  normalizeAiReasoningEffort,
  validateAiBaseUrl,
} from '@xpeng/protocol/src/ai-config';
import { aiConfigStore } from '../core/ai-config-store';
import { usePalette } from '../core/theme';
import { Icon } from './icons';
import { SectionLabel, SheetShell } from './components';
import { SpinnerIcon } from './atoms';

type TestFeedback = { kind: 'idle' | 'testing' | 'success' | 'failed'; text: string };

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

type ParsedBaseUrl = { ok: true; normalized: string } | { ok: false; error: string };

/**
 * 严格解析 https Base URL（在协议 `validateAiBaseUrl` 之上再拒绝 query/fragment）。
 * 归一化为去掉末尾斜杠的 `origin + pathname`，避免 `${baseUrl}/models` 拼出畸形地址。
 */
function parseHttpsBaseUrl(raw: string): ParsedBaseUrl {
  const basic = validateAiBaseUrl(raw);
  if (!basic.ok) return { ok: false, error: basic.error ?? 'Base URL 非法' };
  let parsed: URL;
  try {
    parsed = new URL(raw.trim());
  } catch {
    return { ok: false, error: 'Base URL 格式非法' };
  }
  if (parsed.protocol !== 'https:') return { ok: false, error: 'Base URL 必须以 https:// 开头' };
  if (parsed.search) return { ok: false, error: 'Base URL 不能包含查询参数（?）' };
  if (parsed.hash) return { ok: false, error: 'Base URL 不能包含片段（#）' };
  const normalized = `${parsed.origin}${parsed.pathname}`.replace(/\/+$/, '');
  return { ok: true, normalized };
}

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
  /** 可选接缝：由 `#36` 引擎用加密密钥做真探测（含模型与思考强度验证）。 */
  onTestConnection?: (draft: AiProviderConfig) => Promise<AiTestResult>;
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

  const abortRef = useRef<AbortController | null>(null);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const requestSeqRef = useRef(0);
  /** 用户是否已手动编辑过表单：编辑期间不被外部摘要刷新覆盖。 */
  const dirtyRef = useRef(false);

  /** 取消在途请求（关闭 / 卸载 / 发起新请求时）。 */
  const cancelInflight = useCallback((): void => {
    requestSeqRef.current += 1;
    if (timerRef.current !== null) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    if (abortRef.current) {
      try {
        abortRef.current.abort();
      } catch {
        // 忽略 abort 异常。
      }
      abortRef.current = null;
    }
  }, []);

  // 打开时或外部摘要在未编辑状态下变化时回填（已配置回填除密钥外的字段；未配置回填默认预设）。
  useEffect(() => {
    if (!visible) {
      cancelInflight();
      dirtyRef.current = false;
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
    cancelInflight,
  ]);

  // 卸载时取消在途请求。
  useEffect(() => () => cancelInflight(), [cancelInflight]);

  const parsedBase = parseHttpsBaseUrl(baseUrl);
  const urlInvalid = baseUrl.trim().length > 0 && !parsedBase.ok;
  const preset = getAiProviderPreset(providerId);
  const effortSupported = preset ? preset.reasoningEfforts.includes(reasoningEffort) : true;
  const statusConfigured = summary.configured;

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
    if (!effortSupported) {
      return `当前服务商预设不支持思考强度「${reasoningEffort}」，请改选受支持的档位`;
    }
    if (/[\r\n]/.test(apiKeyInput)) return 'API Key 不能包含换行或控制字符';
    if (!apiKeyInput.trim() && !summary.hasApiKey) return '请先填写 API Key';
    return null;
  };

  const runTestConnection = async (): Promise<void> => {
    if (testing) return;
    const invalid = validateInputs();
    if (invalid) {
      setTest({ kind: 'failed', text: invalid });
      return;
    }
    const parsed = parseHttpsBaseUrl(baseUrl);
    if (!parsed.ok) {
      setTest({ kind: 'failed', text: parsed.error });
      return;
    }
    const key = apiKeyInput.trim();

    // 有引擎接缝：交给 #36 用加密密钥探测（含模型与思考强度验证）。
    if (onTestConnection) {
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
        if (seq !== requestSeqRef.current || !visible) return;
        if (result.ok) {
          setTest({
            kind: 'success',
            text: `连接成功${typeof result.latencyMs === 'number' ? ` · 延迟 ${result.latencyMs} ms` : ''} · 模型响应正常`,
          });
        } else {
          setTest({ kind: 'failed', text: TEST_ERROR_TEXT[result.errorCode ?? 'unknown'] });
        }
      } catch {
        if (seq === requestSeqRef.current && visible) {
          setTest({ kind: 'failed', text: TEST_ERROR_TEXT.unknown });
        }
      } finally {
        if (seq === requestSeqRef.current) setTesting(false);
      }
      return;
    }

    // 无引擎接缝：绝不用「仅已存密钥」裸发无认证请求。
    if (!key) {
      setTest({
        kind: 'failed',
        text: summary.hasApiKey
          ? '已保存密钥需引擎接入后验证，或先输入新 Key 测试'
          : '请先填写 API Key',
      });
      return;
    }

    cancelInflight();
    const seq = requestSeqRef.current + 1;
    requestSeqRef.current = seq;
    setTesting(true);
    setTest({ kind: 'testing', text: '正在测试连接…' });
    const startedAt = Date.now();
    const controller = new AbortController();
    abortRef.current = controller;
    timerRef.current = setTimeout(() => controller.abort(), 8000);
    try {
      const res = await fetch(`${parsed.normalized}/models`, {
        method: 'GET',
        headers: { Authorization: `Bearer ${key}` },
        signal: controller.signal,
        // RN 的 RequestInit 类型未声明 redirect，运行时透传；断言绕过多余属性检查。
        redirect: 'error',
      } as RequestInit);
      if (seq !== requestSeqRef.current || !visible) return;
      const latency = Date.now() - startedAt;
      if (res.ok) {
        setTest({ kind: 'success', text: `连接成功 · 延迟 ${latency} ms · 模型响应正常` });
      } else if (res.status === 401 || res.status === 403) {
        setTest({ kind: 'failed', text: TEST_ERROR_TEXT.auth });
      } else {
        setTest({ kind: 'failed', text: `服务端返回 HTTP ${res.status}，请检查 Base URL 或模型名` });
      }
    } catch (error) {
      if (seq !== requestSeqRef.current || !visible) return;
      const name = (error as { name?: string })?.name;
      setTest({
        kind: 'failed',
        text: name === 'AbortError' ? '请求超时或已取消，请重试' : TEST_ERROR_TEXT.network,
      });
    } finally {
      if (timerRef.current !== null) {
        clearTimeout(timerRef.current);
        timerRef.current = null;
      }
      if (seq === requestSeqRef.current) setTesting(false);
    }
  };

  const saveConfig = async (): Promise<void> => {
    if (saving) return;
    const invalid = validateInputs();
    if (invalid) {
      setTest({ kind: 'failed', text: invalid });
      return;
    }
    const parsed = parseHttpsBaseUrl(baseUrl);
    if (!parsed.ok) {
      setTest({ kind: 'failed', text: parsed.error });
      return;
    }
    const key = apiKeyInput.trim();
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
        onSaved(result);
      } else {
        // 无原生模块时用本地摘要回填，保证 UI 可联动演示（真正加密落盘在原生侧）。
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
      setTest({ kind: 'failed', text: '保存失败，请稍后重试' });
    } finally {
      setSaving(false);
    }
  };

  const clearConfig = async (): Promise<void> => {
    if (clearing) return;
    if (!confirmClear) {
      setConfirmClear(true);
      return;
    }
    setClearing(true);
    try {
      if (aiConfigStore.isAvailable()) await aiConfigStore.clearConfig();
      onCleared();
      setConfirmClear(false);
      setTest({ kind: 'idle', text: '' });
      onClose();
    } catch {
      // 清除失败：保持弹窗开启并给出红色失败提示，绝不吞错关窗造成「已清除」假象。
      setTest({ kind: 'failed', text: '清除失败，请稍后重试' });
    } finally {
      setClearing(false);
    }
  };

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
                  borderColor: urlInvalid ? palette.error : palette['outline-variant'],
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
                disabled={testing || saving || urlInvalid}
                accessibilityRole="button"
                accessibilityLabel="测试连接"
                className="flex-1 h-11 rounded items-center justify-center border active:translate-y-[1px]"
                style={{
                  backgroundColor: palette['surface-container-low'],
                  borderColor: palette['outline-variant'],
                  opacity: testing || saving || urlInvalid ? 0.45 : 1,
                }}>
                <Text className="text-[13px] font-label text-on-surface">测试连接</Text>
              </Pressable>
              <Pressable
                testID="ai-save-config"
                onPress={() => {
                  void saveConfig();
                }}
                disabled={saving || testing || urlInvalid}
                accessibilityRole="button"
                accessibilityLabel="保存配置"
                className="flex-1 h-11 rounded items-center justify-center active:translate-y-[1px]"
                style={{
                  backgroundColor: palette.primary,
                  opacity: saving || testing || urlInvalid ? 0.45 : 1,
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
              disabled={clearing}
              accessibilityRole="button"
              accessibilityLabel={confirmClear ? '再次点击确认清除' : '清除已保存配置'}
              className="w-full h-11 rounded items-center justify-center border border-dashed active:translate-y-[1px]"
              style={{ borderColor: palette.error, opacity: clearing ? 0.45 : 1 }}>
              <Text className="text-[13px] font-label" style={{ color: palette.error }}>
                {clearing ? '清除中…' : confirmClear ? '再次点击确认清除全部配置' : '清除已保存配置'}
              </Text>
            </Pressable>
          </View>
        </View>

        {/* 03 // 安全与隐私说明 */}
        <View>
          <SectionLabel>03 // 安全与隐私说明</SectionLabel>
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
                永不发送给大模型：车架号 (VIN) · 车牌号 · 精确 GPS 坐标 · 登录凭据 · 会话令牌 · API 密钥
              </Text>
            </View>
          </View>
        </View>
      </ScrollView>
    </SheetShell>
  );
}
