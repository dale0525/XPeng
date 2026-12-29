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

/**
 * Base URL 校验的**唯一算法**（TS 与 Kotlin `AiConfigLogic.validateBaseUrl` 逐条对齐，
 * 共用同一有效/无效样例矩阵）。返回中文错误文案，`null` 表示合法。
 *
 * 规则顺序固定（两端必须一致，否则错误文案漂移）：
 * 1) 非字符串 → 必须为字符串；2) trim 后为空 → 不能为空；
 * 3) 内部含空白/控制字符 → 不能包含空格或控制字符；
 * 4) 非 `https://` 前缀 → 必须以 https:// 开头（禁止明文 http）；
 * 5) authority 为空 → 缺少主机名；6) authority 含 `@` → 不能包含用户信息（userinfo）；
 * 7) 存在端口时须为 1..65535 的纯数字 → 端口非法；
 * 8) host 为空 → 缺少主机名；含 `..` 或非 `[A-Za-z0-9.-]` 合法标签 → 主机名非法。
 *
 * 说明：`custom` 预设的 `baseUrl: ''` 只是**合规的空占位**（表示需用户自行填写），
 * 本函数对空串仍判非法；保存时必须填合法 `https://` 地址。TS 侧与原生侧均先 `trim()`
 * 再严检，不做「静默放过内含空白/控制字符/userinfo」的宽松处理。
 */
/** 单个 DNS 标签：ASCII 字母/数字开头结尾，中间仅允许 ASCII 字母/数字/连字符；单字符亦合法。 */
const LABEL_REGEX = /^[A-Za-z0-9]([A-Za-z0-9-]*[A-Za-z0-9])?$/;

/** 逐点分标签校验主机名；空标签（`a..b` / `.a` / `a.`）与标签首尾连字符一律拒绝。 */
export function isValidHost(host: string): boolean {
  if (!host) return false;
  return host.split('.').every((label) => label.length > 0 && LABEL_REGEX.test(label));
}

export function validateBaseUrlCore(raw: unknown): string | null {
  if (typeof raw !== 'string') return 'Base URL 必须为字符串';
  const text = raw.trim();
  if (!text) return 'Base URL 不能为空';
  if (/[\u0000-\u001f\u007f\s]/.test(text)) return 'Base URL 不能包含空格或控制字符';
  if (!/^https:\/\//i.test(text)) return 'Base URL 必须以 https:// 开头（禁止明文 http）';
  const rest = text.slice('https://'.length);
  const end = rest.search(/[/?#]/);
  const authority = end < 0 ? rest : rest.slice(0, end);
  if (!authority) return 'Base URL 缺少主机名';
  if (authority.includes('@')) return 'Base URL 不能包含用户信息（userinfo）';
  let host = authority;
  const colon = authority.lastIndexOf(':');
  if (colon >= 0) {
    host = authority.slice(0, colon);
    const portStr = authority.slice(colon + 1);
    // 端口仅允许 ASCII 数字 '0'..'9'（与 Kotlin `c in '0'..'9'` 一致）。
    if (!portStr || !/^[0-9]+$/.test(portStr)) return 'Base URL 的端口非法';
    const port = Number(portStr);
    if (!Number.isInteger(port) || port < 1 || port > 65535) return 'Base URL 的端口非法';
  }
  if (!host) return 'Base URL 缺少主机名';
  if (!isValidHost(host)) return 'Base URL 主机名非法';
  return null;
}

/**
 * 严格校验 Base URL：必须为合法 `https://` URL（拦截 `http://`、空白、非 URL、含控制符、
 * 含 userinfo、非法端口/主机等）。返回清晰中文错误提示。
 */
export function validateAiBaseUrl(baseUrl: unknown): UrlValidationResult {
  const message = validateBaseUrlCore(baseUrl);
  return message === null ? { ok: true } : { ok: false, error: message };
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
