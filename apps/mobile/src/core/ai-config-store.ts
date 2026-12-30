/**
 * BYOK 配置与隐私开关的安全 TS 门面（Issue #35 / #48）。
 *
 * 把原生 `XpengAiConfig`（`AiConfigModule.kt`）包成类型安全的调用方法；原生模块缺失时
 * 一律安全降级（「未配置」/视为有网/隐私开关默认全关），绝不崩溃。
 *
 * 安全边界：
 * - `getConfigSummary` 只返回掩码摘要，**绝不含明文 Key**；
 * - `getApiKey` 仅供 `core/ai` 在请求前内部调用，返回值绝不缓存在 React state、绝不落日志；
 * - `getPrivacySettings` / `setPrivacySettings` / `subscribePrivacySettings` 独立于 BYOK
 *   密钥与连接参数校验，旧配置升级默认 `{ allowLocation: false, allowWifi: false }`，
 *   切换即时落盘并通知订阅者，不触碰既有 `apiKeyEnc` 密文。
 */
import {
  DEFAULT_AI_PRIVACY_SETTINGS,
  normalizeAiPrivacySettings,
  type AiConfigSummary,
  type AiPrivacySettings,
  type AiReasoningEffort,
} from '../../../../packages/protocol/src/ai-contracts.ts';
import { normalizeAiReasoningEffort } from '../../../../packages/protocol/src/ai-config.ts';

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

export interface AiConfigNativeModule {
  getConfigSummary(): Promise<AiConfigSummary>;
  saveConfig(config: Record<string, unknown>): Promise<AiConfigSummary>;
  clearConfig(): Promise<void>;
  getApiKey(): Promise<string | null>;
  isNetworkAvailable(): Promise<boolean>;
  getPrivacySettings?(): Promise<Partial<AiPrivacySettings> | null> | Partial<AiPrivacySettings> | null;
  /** 只接收调用方显式指定的键；原生侧按 Partial 更新并返回最新完整双键对象。 */
  setPrivacySettings?(
    settings: Partial<AiPrivacySettings>,
  ): Promise<Partial<AiPrivacySettings> | null> | Partial<AiPrivacySettings> | null;
}

declare function require(id: string): unknown;

/** 惰性解析原生模块：无法加载 react-native（如 Node 单测）时返回 null，不崩溃。 */
function resolveNative(): AiConfigNativeModule | null {
  try {
    if (typeof require !== 'function') return null;
    const rn = require('react-native') as {
      NativeModules?: { XpengAiConfig?: AiConfigNativeModule };
    };
    return rn.NativeModules?.XpengAiConfig ?? null;
  } catch {
    return null;
  }
}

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
  /**
   * 读取隐私开关（旧配置缺省/坏值规范化为全 false），成功时同步内存快照；
   * 读取失败按 fail-closed 返回全 false，不写快照/不通知、绝不覆盖持久化记录。
   */
  getPrivacySettings(): Promise<AiPrivacySettings>;
  /**
   * 局部切换隐私开关：仅把显式指定的键交给原生落盘，读写经队列串行化；
   * 写入失败向上 reject 且不更新内存快照/不通知订阅者，不触碰 API Key 密文。
   */
  setPrivacySettings(
    settings: Partial<AiPrivacySettings>,
  ): Promise<AiPrivacySettings>;
  /** 订阅隐私开关变化（不立即回调）；返回取消订阅函数。 */
  subscribePrivacySettings(listener: (settings: AiPrivacySettings) => void): () => void;
}

/**
 * 工厂：便于 Node 单测注入 fake 原生模块；生产导出使用 `resolveNative()` 的默认实例。
 */
export function createAiConfigStore(
  nativeModule: AiConfigNativeModule | null = resolveNative(),
): AiConfigStore {
  const native = nativeModule;
  let privacySnapshot: AiPrivacySettings = { ...DEFAULT_AI_PRIVACY_SETTINGS };
  const privacyListeners = new Set<(settings: AiPrivacySettings) => void>();
  // 隐私读写共用串行队列：避免并发 Partial 更新互相覆盖/丢失更新，也避免初态未 read 就写时用旧快照补齐。
  let privacyQueue: Promise<void> = Promise.resolve();

  const enqueuePrivacy = <T>(task: () => Promise<T>): Promise<T> => {
    const run = privacyQueue.then(task, task);
    privacyQueue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  };

  const publishPrivacy = (next: AiPrivacySettings, notify: boolean): AiPrivacySettings => {
    const normalized = normalizeAiPrivacySettings(next);
    const changed =
      normalized.allowLocation !== privacySnapshot.allowLocation ||
      normalized.allowWifi !== privacySnapshot.allowWifi;
    privacySnapshot = normalized;
    const copy = { ...normalized };
    if (notify && changed) {
      for (const listener of Array.from(privacyListeners)) {
        try {
          listener({ ...copy });
        } catch {
          // 单个订阅者异常不能影响其余订阅者与落盘结果。
        }
      }
    }
    return copy;
  };

  return {
    isAvailable(): boolean {
      return native !== null;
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

    getPrivacySettings(): Promise<AiPrivacySettings> {
      return enqueuePrivacy(async () => {
        if (native?.getPrivacySettings) {
          try {
            const raw = await native.getPrivacySettings();
            if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
              // 非法/缺失响应按 fail-closed 返回全 false，不写快照也不覆盖持久化记录。
              return { ...DEFAULT_AI_PRIVACY_SETTINGS };
            }
            return publishPrivacy(normalizeAiPrivacySettings(raw), true);
          } catch {
            // 读取失败：fail-closed 返回全 false，不通知、不修改任何持久化记录。
            return { ...DEFAULT_AI_PRIVACY_SETTINGS };
          }
        }
        return { ...privacySnapshot };
      });
    },

    setPrivacySettings(
      settings: Partial<AiPrivacySettings>,
    ): Promise<AiPrivacySettings> {
      // 仅收集调用方显式指定的布尔键，未传字段绝不在此处用旧快照补齐。
      const patch: Partial<AiPrivacySettings> = {};
      if (settings && typeof settings === 'object') {
        if (typeof settings.allowLocation === 'boolean') patch.allowLocation = settings.allowLocation;
        if (typeof settings.allowWifi === 'boolean') patch.allowWifi = settings.allowWifi;
      }
      return enqueuePrivacy(async () => {
        if (native?.setPrivacySettings) {
          let raw: unknown;
          try {
            raw = await native.setPrivacySettings(patch);
          } catch (error) {
            // 写入失败必须向上抛错，绝不更新内存快照或通知订阅者（避免假成功/撤权失效）。
            throw error instanceof Error ? error : new Error(String(error ?? '保存隐私设置失败'));
          }
          if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
            throw new Error('保存隐私设置失败：原生返回非法');
          }
          // 原生返回最新完整双键对象；只有成功落盘后才发布并通知。
          return publishPrivacy(normalizeAiPrivacySettings(raw), true);
        }
        // 原生不可用（降级内存态）：局部更新当前内存快照并通知。
        const merged: Partial<AiPrivacySettings> = {
          ...privacySnapshot,
          ...patch,
        };
        return publishPrivacy(normalizeAiPrivacySettings(merged), true);
      });
    },

    subscribePrivacySettings(listener: (settings: AiPrivacySettings) => void): () => void {
      if (typeof listener !== 'function') return () => {};
      privacyListeners.add(listener);
      return () => {
        privacyListeners.delete(listener);
      };
    },
  };
}

export const aiConfigStore: AiConfigStore = createAiConfigStore();
