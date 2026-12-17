/**
 * 可注入的超时调度器。
 *
 * 为什么需要它：RN 的 `setTimeout` 走宿主(View)时钟，Activity 退到后台/息屏 Doze 后
 * `JavaTimerManager` 会暂停它（见 `ble-link.ts` / `XpengNetModule.scheduleMqttReconnect`
 * 的实测说明）。BLE 握手/指令回执、靠近动作的重试等待、MQTT 回执这些关键超时若继续用
 * JS 定时器，会表现为 Promise 永久挂起、忙锁不释放、界面一直停在「下发中」。
 *
 * 这里只做「什么时候超时」与「用什么计时」的解耦：生产侧用原生 Handler 计时
 * （`NativeTimerScheduler` + `XpengNet.scheduleTimer`），前台/测试侧回落到 JS
 * `setTimeout`。纯 TS、不依赖 react-native，便于 Node 单测。
 */

export interface TimeoutScheduler {
  /** 延迟 `delayMs` 后执行 `run`；返回幂等的取消函数。 */
  schedule(delayMs: number, run: () => void): () => void;
}

/** 前台/测试默认实现：JS 定时器（后台会被暂停，故关键路径必须换成原生实现）。 */
export function createJsTimeoutScheduler(): TimeoutScheduler {
  return {
    schedule(delayMs, run) {
      const timer = setTimeout(run, delayMs);
      return () => clearTimeout(timer);
    },
  };
}

/** 原生一次性计时器的桥接面（App 侧由 XpengNet 的 scheduleTimer/cancelTimer 实现）。 */
export interface NativeTimerBridge {
  schedule(key: string, delayMs: number): void | Promise<unknown>;
  cancel(key: string): void | Promise<unknown>;
}

/**
 * 把原生计时事件路由回对应的回调。
 *
 * 每个 `schedule` 生成一个进程内唯一 key；原生到点发回 `handleDue(key)`。
 * 已取消或已触发的 key 再收到事件时直接丢弃——否则一次迟到的 due 会误触后来的计时，
 * 典型表现是新的 BLE 操作被旧超时提前打断。
 */
export class NativeTimerScheduler implements TimeoutScheduler {
  private seq = 0;
  private readonly pending = new Map<string, { run: () => void; fallback?: ReturnType<typeof setTimeout> }>();
  private readonly bridge: NativeTimerBridge;
  private readonly prefix: string;

  constructor(bridge: NativeTimerBridge, prefix = 'timer') {
    this.bridge = bridge;
    this.prefix = prefix;
  }

  schedule(delayMs: number, run: () => void): () => void {
    // 与原生 scheduleTimer 的 isFinite 校验对齐：非法延迟不能进入 pending 队列。
    // 否则 native 会 reject，而 JS fallback 的 setTimeout(NaN) 又会立即触发回调。
    if (!Number.isFinite(delayMs)) return () => {};
    const key = `${this.prefix}:${++this.seq}`;
    const entry: { run: () => void; fallback?: ReturnType<typeof setTimeout> } = { run };
    this.pending.set(key, entry);
    // 原生 schedule 失败（模块缺失等）时退回 JS 计时：前台行为不回退；后台仍以原生
    // 为主。取消/到点后 pending 已删除，迟到的回调会被 handleDue 丢掉。
    const fallback = () => {
      if (entry.fallback !== undefined || !this.pending.has(key)) return;
      entry.fallback = setTimeout(() => this.handleDue(key), delayMs);
    };
    try {
      const ret = this.bridge.schedule(key, delayMs);
      if (ret && typeof (ret as Promise<unknown>).catch === 'function') {
        void (ret as Promise<unknown>).catch(fallback);
      }
    } catch {
      fallback();
    }
    return () => this.cancel(key);
  }

  /** 原生计时到点；未知 key（已取消或重复事件）直接忽略。 */
  handleDue(key: string): void {
    const entry = this.pending.get(key);
    if (!entry) return;
    this.pending.delete(key);
    if (entry.fallback !== undefined) clearTimeout(entry.fallback);
    entry.run();
  }

  cancel(key: string): void {
    const entry = this.pending.get(key);
    if (!entry) return;
    this.pending.delete(key);
    if (entry.fallback !== undefined) clearTimeout(entry.fallback);
    try {
      const ret = this.bridge.cancel(key);
      if (ret && typeof (ret as Promise<unknown>).catch === 'function') {
        void (ret as Promise<unknown>).catch(() => {});
      }
    } catch {
      // 取消失败不影响本地清理：原生事件迟到时 pending 已删，handleDue 会忽略。
    }
  }
}
