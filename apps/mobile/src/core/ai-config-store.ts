/**
 * BYOK 配置的安全 TS 门面（Issue #35）。
 *
 * 把原生 `XpengAiConfig`（`AiConfigModule.kt`）包成类型安全的调用方法；原生模块缺失时
 * 一律安全降级（「未配置」/视为有网），绝不崩溃。
 *
 * 安全边界：
 * - `getConfigSummary` 只返回掩码摘要，**绝不含明文 Key**；
 * - `getApiKey` 仅供 `core/ai` 在请求前内部调用，返回值绝不缓存在 React state、绝不落日志。
 */
import { NativeModules } from 'react-native';
import type { AiConfigSummary, AiReasoningEffort } from '@xpeng/protocol/src/ai-contracts';
import { normalizeAiReasoningEffort } from '@xpeng/protocol/src/ai-config';

/** 保存配置入参。 */
export interface AiSaveConfigInput {
  providerId: string;
  baseUrl: string;
  model: string;
  reasoningEffort: AiReasoningEffort;
  /**
   * `undefined`/`null` = 保留已有密文；空串或纯空白 = 显式清除；非空 = 加密覆盖。
   * （`null` 原样传给原生，原生按「字段出现且为 null」处理为保留，见 `AiConfigLogic.save`。）
   */
  apiKey?: string | null;
}

interface AiConfigNativeModule {
  getConfigSummary(): Promise<AiConfigSummary>;
  saveConfig(config: Record<string, unknown>): Promise<AiConfigSummary>;
  clearConfig(): Promise<void>;
  getApiKey(): Promise<string | null>;
  isNetworkAvailable(): Promise<boolean>;
}

const native = NativeModules.XpengAiConfig as AiConfigNativeModule | undefined;

/** 未配置时的安全默认摘要。 */
const UNSET_SUMMARY: AiConfigSummary = {
  configured: false,
  providerId: 'custom',
  baseUrl: '',
  model: '',
  reasoningEffort: 'none',
  hasApiKey: false,
  maskedKey: '',
};

/** 把原生返回值收敛成严格摘要，并对任何意外字段做白名单过滤（防明文 Key 误带出）。 */
function sanitizeSummary(raw: unknown): AiConfigSummary {
  if (!raw || typeof raw !== 'object') return { ...UNSET_SUMMARY };
  const record = raw as Record<string, unknown>;
  const effort = normalizeAiReasoningEffort(record.reasoningEffort);
  const maskedKey = typeof record.maskedKey === 'string' ? record.maskedKey : '';
  return {
    configured: record.configured === true,
    providerId: typeof record.providerId === 'string' ? record.providerId : 'custom',
    baseUrl: typeof record.baseUrl === 'string' ? record.baseUrl : '',
    model: typeof record.model === 'string' ? record.model : '',
    reasoningEffort: effort,
    hasApiKey: record.hasApiKey === true,
    // 硬约束：即便原生误带 apiKey 字段也不透出，只取掩码。
    maskedKey,
  };
}

export interface AiConfigStore {
  /** 原生模块是否可用（未注册时上层走降级分支）。 */
  isAvailable(): boolean;
  getConfigSummary(): Promise<AiConfigSummary>;
  saveConfig(input: AiSaveConfigInput): Promise<AiConfigSummary>;
  clearConfig(): Promise<void>;
  /** 内部取密钥：仅 `core/ai` 请求前调用，绝不缓存/落日志。 */
  getApiKey(): Promise<string | null>;
  isNetworkAvailable(): Promise<boolean>;
}

export const aiConfigStore: AiConfigStore = {
  isAvailable(): boolean {
    return native !== undefined;
  },

  async getConfigSummary(): Promise<AiConfigSummary> {
    if (!native) return { ...UNSET_SUMMARY };
    try {
      return sanitizeSummary(await native.getConfigSummary());
    } catch {
      return { ...UNSET_SUMMARY };
    }
  },

  async saveConfig(input: AiSaveConfigInput): Promise<AiConfigSummary> {
    if (!native) return { ...UNSET_SUMMARY };
    const payload: Record<string, unknown> = {
      providerId: input.providerId,
      baseUrl: input.baseUrl,
      model: input.model,
      reasoningEffort: normalizeAiReasoningEffort(input.reasoningEffort),
    };
    // 字段缺失(`undefined`)=保留原密文；显式 `null` 原样传（原生也按保留处理）；空串/空白=清除。
    if (input.apiKey !== undefined) payload.apiKey = input.apiKey;
    return sanitizeSummary(await native.saveConfig(payload));
  },

  async clearConfig(): Promise<void> {
    if (!native) return;
    await native.clearConfig();
  },

  async getApiKey(): Promise<string | null> {
    if (!native) return null;
    try {
      const key = await native.getApiKey();
      return typeof key === 'string' && key.length > 0 ? key : null;
    } catch {
      return null;
    }
  },

  async isNetworkAvailable(): Promise<boolean> {
    if (!native) return true;
    try {
      return await native.isNetworkAvailable();
    } catch {
      return true;
    }
  },
};
