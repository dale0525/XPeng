/**
 * BYOK 配置契约与校验（Issue #35）。
 *
 * 纯 TS、零 IO：负责思考强度 6 档常量/归一回退、6 组服务商预设、`https://` Base URL
 * 严格校验、以及 API Key 掩码。真正的密文落盘/读取在 Android `AiConfigModule.kt`。
 */
import type {
  AiProviderConfig,
  AiProviderPreset,
  AiProviderPresetId,
  AiReasoningEffort,
} from './ai-contracts.ts';

/** 六档思考强度（运行期真源，顺序即 UI 展示顺序）。 */
export const AI_REASONING_EFFORTS = ['none', 'low', 'medium', 'high', 'xhigh', 'max'] as const;

/** 思考强度默认值：不做额外推理。 */
export const DEFAULT_AI_REASONING_EFFORT: AiReasoningEffort = 'none';

/** 合法思考强度集合（小写精确匹配）。 */
const AI_REASONING_EFFORT_SET: ReadonlySet<string> = new Set(AI_REASONING_EFFORTS);

/**
 * 归一化思考强度：合法 6 档原样返回；非法值、空值、历史缺省值（undefined/null）安全回退 `none`。
 */
export function normalizeAiReasoningEffort(value: unknown): AiReasoningEffort {
  if (typeof value !== 'string') return DEFAULT_AI_REASONING_EFFORT;
  const text = value.trim().toLowerCase();
  return AI_REASONING_EFFORT_SET.has(text) ? (text as AiReasoningEffort) : DEFAULT_AI_REASONING_EFFORT;
}

/** 全部合法思考强度（解构后的普通数组，便于消费方 `map`）。 */
export const ALL_REASONING_EFFORTS: AiReasoningEffort[] = [...AI_REASONING_EFFORTS];

const EVERY_EFFORT = AI_REASONING_EFFORTS;

/** 六组服务商预设：全部默认 `https://` Base URL；自定义为空串（保存时校验）。 */
export const AI_PROVIDER_PRESETS: readonly AiProviderPreset[] = [
  {
    id: 'deepseek',
    label: 'DeepSeek',
    baseUrl: 'https://api.deepseek.com',
    defaultModel: 'deepseek-chat',
    reasoningEfforts: EVERY_EFFORT,
    defaultReasoningEffort: 'none',
  },
  {
    id: 'qwen',
    label: '通义千问',
    baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    defaultModel: 'qwen-plus',
    reasoningEfforts: EVERY_EFFORT,
    defaultReasoningEffort: 'none',
  },
  {
    id: 'doubao',
    label: '豆包',
    baseUrl: 'https://ark.cn-beijing.volces.com/api/v3',
    defaultModel: 'doubao-pro-32k',
    reasoningEfforts: EVERY_EFFORT,
    defaultReasoningEffort: 'none',
  },
  {
    id: 'zhipu',
    label: '智谱',
    baseUrl: 'https://open.bigmodel.cn/api/paas/v4',
    defaultModel: 'glm-4-plus',
    reasoningEfforts: EVERY_EFFORT,
    defaultReasoningEffort: 'none',
  },
  {
    id: 'openai',
    label: 'OpenAI',
    baseUrl: 'https://api.openai.com/v1',
    defaultModel: 'gpt-4o',
    reasoningEfforts: EVERY_EFFORT,
    defaultReasoningEffort: 'none',
  },
  {
    id: 'custom',
    label: '自定义',
    baseUrl: '',
    defaultModel: '',
    reasoningEfforts: EVERY_EFFORT,
    defaultReasoningEffort: 'none',
  },
];

/** 全部预设 id（顺序与展示顺序一致）。 */
export const AI_PROVIDER_PRESET_IDS: readonly AiProviderPresetId[] = AI_PROVIDER_PRESETS.map(
  (preset) => preset.id,
);

/** 按 id 取预设；未知 id 返回 `undefined`。 */
export function getAiProviderPreset(id: string): AiProviderPreset | undefined {
  return AI_PROVIDER_PRESETS.find((preset) => preset.id === id);
}

export interface UrlValidationResult {
  ok: boolean;
  error?: string;
}

/** 控制字符/首尾空白：Base URL 中出现即非法。 */
const CONTROL_CHARS = /[\u0000-\u001f\u007f\s]/;

/**
 * 严格校验 Base URL：必须为合法 `https://` URL（拦截 `http://`、空白、非 URL、含控制符等）。
 * 返回清晰中文错误提示。
 */
export function validateAiBaseUrl(baseUrl: unknown): UrlValidationResult {
  if (typeof baseUrl !== 'string') {
    return { ok: false, error: 'Base URL 必须为字符串' };
  }
  const text = baseUrl.trim();
  if (!text) {
    return { ok: false, error: 'Base URL 不能为空' };
  }
  if (CONTROL_CHARS.test(text)) {
    return { ok: false, error: 'Base URL 不能包含空格或控制字符' };
  }
  if (!/^https:\/\//i.test(text)) {
    return { ok: false, error: 'Base URL 必须以 https:// 开头（禁止明文 http）' };
  }
  let parsed: URL;
  try {
    parsed = new URL(text);
  } catch {
    return { ok: false, error: 'Base URL 不是合法的 URL' };
  }
  if (parsed.protocol.toLowerCase() !== 'https:') {
    return { ok: false, error: 'Base URL 必须以 https:// 开头（禁止明文 http）' };
  }
  if (!parsed.hostname) {
    return { ok: false, error: 'Base URL 缺少主机名' };
  }
  return { ok: true };
}

export interface ConfigValidationResult {
  ok: boolean;
  errors: string[];
  /** 归一化后的配置（reasoningEffort 已回退到合法档位）。 */
  config?: AiProviderConfig;
}

/**
 * 校验服务商配置：Base URL 必须 https、模型名非空、思考强度归一回退。
 * 不把 apiKey 计入「必填」（允许复用已有密文），但若出现会原样保留。
 */
export function validateAiProviderConfig(config: AiProviderConfig): ConfigValidationResult {
  const errors: string[] = [];
  const urlResult = validateAiBaseUrl(config.baseUrl);
  if (!urlResult.ok && urlResult.error) errors.push(urlResult.error);
  const model = typeof config.model === 'string' ? config.model.trim() : '';
  if (!model) errors.push('模型名不能为空');
  const reasoningEffort = normalizeAiReasoningEffort(config.reasoningEffort);
  const normalized: AiProviderConfig = {
    providerId: config.providerId,
    baseUrl: typeof config.baseUrl === 'string' ? config.baseUrl.trim() : '',
    model,
    reasoningEffort,
    ...(config.apiKey !== undefined ? { apiKey: config.apiKey } : {}),
  };
  return errors.length === 0 ? { ok: true, errors, config: normalized } : { ok: false, errors };
}

/**
 * API Key 掩码：绝不暴露完整明文。
 *
 * - 空/非字符串 → 空串；
 * - 短 Key（< 16 字符）→ 全部掩码 `****`；
 * - 长 Key → 前缀（`sk-` 开头留 3 位，否则留 4 位）+ `****` + 末 4 位。
 */
export function maskApiKey(key: unknown): string {
  if (typeof key !== 'string' || key.length === 0) return '';
  const text = key.trim();
  if (!text) return '';
  if (text.length < 16) return '****';
  const prefix = text.startsWith('sk-') ? text.slice(0, 3) : text.slice(0, 4);
  const suffix = text.slice(-4);
  return `${prefix}****${suffix}`;
}
