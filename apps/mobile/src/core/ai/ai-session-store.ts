/**
 * AI 会话隔离内存态（Issue #36）。
 *
 * 以 `(uid, vin)` 标识当前会话，并维护**全局单调递增 epoch**：切车、切号、演示态、
 * 登出、清空、dispose 都会立即 abort 当前在途请求并 `epoch++`，使所有旧异步回调
 * （SSE open/chunk/done/error、工具结果、慢回报、确认超时定时器）在落状态前经
 * `isCurrent(binding)` 校验失配丢弃——A → B → A 返回 A 时 epoch 已变，旧 A 的包仍作废。
 *
 * 本模块严格不写任何日志/持久化，不触碰对话文本。
 */

export type SessionInvalidateReason =
  | 'init'
  | 'vehicle-switch'
  | 'vehicle-clear'
  | 'demo'
  | 'account-switch'
  | 'logout'
  | 'clear'
  | 'reset'
  | 'dispose'
  | (string & {});

export interface AiSessionBinding {
  uid: string;
  vin: string | null;
  epoch: number;
}

export interface SessionInvalidation {
  reason: SessionInvalidateReason;
  previous: AiSessionBinding;
  current: AiSessionBinding;
}

export interface AiSessionStoreOptions {
  uid?: string | number | null;
  vin?: string | null;
}

export class AiSessionStore {
  private uid: string;
  private vin: string | null;
  private epoch = 0;
  private controller: AbortController;
  private readonly listeners = new Set<(event: SessionInvalidation) => void>();

  constructor(options?: AiSessionStoreOptions);
  constructor(uid?: string | number | null, vin?: string | null);
  constructor(
    optionsOrUid: AiSessionStoreOptions | string | number | null = {},
    vinMaybe?: string | null,
  ) {
    if (
      optionsOrUid !== null &&
      typeof optionsOrUid === 'object' &&
      !Array.isArray(optionsOrUid)
    ) {
      this.uid = normalizeUid(optionsOrUid.uid);
      this.vin = normalizeVin(optionsOrUid.vin);
    } else {
      this.uid = normalizeUid(optionsOrUid as string | number | null | undefined);
      this.vin = normalizeVin(vinMaybe);
    }
    this.controller = createController();
  }

  getBinding(): AiSessionBinding {
    return { uid: this.uid, vin: this.vin, epoch: this.epoch };
  }

  get currentUid(): string {
    return this.uid;
  }

  get currentVin(): string | null {
    return this.vin;
  }

  get currentEpoch(): number {
    return this.epoch;
  }

  /** 当前 epoch 的 AbortSignal；每次 invalidate 都会换新。 */
  get signal(): AbortSignal {
    return this.controller.signal;
  }

  /** 校验异步回调携带的绑定是否仍属当前会话（uid/vin/epoch 全等）。 */
  isCurrent(binding: AiSessionBinding | null | undefined): boolean {
    if (!binding) return false;
    return (
      binding.epoch === this.epoch &&
      binding.uid === this.uid &&
      binding.vin === this.vin
    );
  }

  /** 切换当前 `(uid, vin)`：立即 abort 在途请求、epoch++，并通知清理监听者。 */
  setActiveVehicle(
    uid: string | number | null | undefined,
    vin: string | null | undefined,
    reason: SessionInvalidateReason = 'vehicle-switch',
  ): AiSessionBinding {
    const nextUid = normalizeUid(uid);
    const nextVin = normalizeVin(vin);
    return this.invalidate(reason, nextUid, nextVin);
  }

  /**
   * 清空/隔离当前会话（保留或按参数覆盖身份）：
   * 立即 abort 在途请求、epoch++、通知清理（消息/挂起卡/定时器由上层同步清空）。
   */
  clear(
    reason: SessionInvalidateReason = 'clear',
    identity?: { uid?: string | number | null; vin?: string | null },
  ): AiSessionBinding {
    if (identity) {
      return this.invalidate(
        reason,
        identity.uid !== undefined ? normalizeUid(identity.uid) : this.uid,
        identity.vin !== undefined ? normalizeVin(identity.vin) : this.vin,
      );
    }
    return this.invalidate(reason, this.uid, this.vin);
  }

  /** 订阅清理事件；返回取消订阅函数。 */
  onInvalidate(listener: (event: SessionInvalidation) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private invalidate(
    reason: SessionInvalidateReason,
    nextUid: string,
    nextVin: string | null,
  ): AiSessionBinding {
    const previous = this.getBinding();
    this.uid = nextUid;
    this.vin = nextVin;
    this.epoch += 1;
    const previousController = this.controller;
    this.controller = createController();
    const current = this.getBinding();
    const event: SessionInvalidation = { reason, previous, current };
    // 先递增 epoch 再 abort：abort 同步触发的旧回调校验 isCurrent 必然失配丢弃。
    try {
      previousController.abort();
    } catch {
      // abort 监听者异常不影响会话切换。
    }
    for (const listener of [...this.listeners]) {
      try {
        listener(event);
      } catch {
        // 单个监听者失败不阻断其它清理。
      }
    }
    return current;
  }
}

function normalizeUid(uid: string | number | null | undefined): string {
  if (uid === null || uid === undefined) return '';
  return String(uid).trim();
}

function normalizeVin(vin: string | null | undefined): string | null {
  if (typeof vin !== 'string') return null;
  const trimmed = vin.trim();
  return trimmed ? trimmed : null;
}

function createController(): AbortController {
  if (typeof AbortController !== 'undefined') return new AbortController();
  // 极简降级（极端运行环境无 AbortController）：仅满足 aborted/signal 形状。
  let aborted = false;
  const listeners = new Set<() => void>();
  const signal = {
    get aborted() {
      return aborted;
    },
    addEventListener(_type: string, listener: () => void) {
      listeners.add(listener);
    },
    removeEventListener(_type: string, listener: () => void) {
      listeners.delete(listener);
    },
  };
  return {
    get signal() {
      return signal as unknown as AbortSignal;
    },
    abort() {
      if (aborted) return;
      aborted = true;
      for (const listener of [...listeners]) listener();
    },
  } as AbortController;
}
