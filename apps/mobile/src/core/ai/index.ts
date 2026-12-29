/**
 * AI 车控助手控制面占位桩（Issue #35）。
 *
 * 只提供**最小可编译**的 `createAiController`，完整符合 `AiController` 契约，供 Wave 2
 * 的 Sub-3（界面）在引擎（Sub-2）落地前能独立 `typecheck` 通过。真实推理/工具调用/车控
 * 编排由 Sub-2 实现后替换本文件。
 */
import type {
  AiConfigSummary,
  AiController,
  AiControllerState,
  AiMessage,
} from '@xpeng/protocol/src/ai-contracts';

/** `createAiController` 依赖（占位桩只用得到读取配置摘要）。 */
export interface CreateAiControllerDeps {
  /** 读取当前 BYOK 配置摘要（不含明文 Key）。 */
  getConfigSummary(): Promise<AiConfigSummary>;
}

function emptySummary(): AiConfigSummary {
  return {
    configured: false,
    providerId: 'custom',
    baseUrl: '',
    model: '',
    reasoningEffort: 'none',
    hasApiKey: false,
    maskedKey: '',
  };
}

let messageSeq = 0;

function newId(prefix: string): string {
  messageSeq += 1;
  return `${prefix}_${messageSeq.toString(36)}`;
}

/**
 * 创建一个占位 AI 控制器：状态机骨架完整，但不发起任何网络/车控。
 *
 * Sub-2 会在保持本签名不变的前提下替换实现逻辑。
 */
export function createAiController(deps: CreateAiControllerDeps): AiController {
  const state: AiControllerState = {
    status: 'idle',
    messages: [],
    steps: [],
    pendingConfirmation: null,
    configSummary: emptySummary(),
    error: null,
  };
  const listeners = new Set<(next: AiControllerState) => void>();

  const emit = (): void => {
    for (const listener of [...listeners]) listener(state);
  };

  const resetConversation = (): void => {
    state.messages = [];
    state.steps = [];
    state.pendingConfirmation = null;
    state.error = null;
    state.status = 'idle';
  };

  return {
    getState(): AiControllerState {
      return state;
    },

    subscribe(listener: (next: AiControllerState) => void): () => void {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },

    async sendMessage(text: string): Promise<void> {
      const content = typeof text === 'string' ? text.trim() : '';
      if (!content) return;
      try {
        state.configSummary = await deps.getConfigSummary();
      } catch {
        // 配置读取失败不阻断占位流程。
      }
      const userMessage: AiMessage = { id: newId('m'), role: 'user', content, createdAt: Date.now() };
      state.messages.push(userMessage);
      state.status = 'thinking';
      state.error = null;
      emit();
      // 占位桩：不接引擎，直接回一条系统提示并结束本轮。
      state.messages.push({
        id: newId('m'),
        role: 'assistant',
        content: 'AI 引擎尚未接入（占位桩）。',
        createdAt: Date.now(),
      });
      state.status = 'done';
      emit();
    },

    stop(): void {
      state.status = 'stopped';
      emit();
    },

    clearConversation(): void {
      resetConversation();
      emit();
    },

    async confirmPending(approve: boolean): Promise<void> {
      if (!state.pendingConfirmation) return;
      // 占位桩不执行真实动作：无论批准与否都清理挂起卡。
      void approve;
      state.pendingConfirmation = null;
      state.status = 'idle';
      emit();
    },

    onVehicleChanged(vin: string | null): void {
      void vin;
      // 切车必须隔离：清空对话/步骤/挂起确认，绝不把上一辆车的上下文带过来。
      resetConversation();
      emit();
    },

    reset(): void {
      resetConversation();
      state.configSummary = emptySummary();
      emit();
    },

    dispose(): void {
      listeners.clear();
    },
  };
}
