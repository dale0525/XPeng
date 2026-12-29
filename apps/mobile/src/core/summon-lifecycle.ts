/**
 * 直线召唤会话的**所有权与串行化接缝**（Issue #35 · R3 P1-2）。
 *
 * 为什么单独抽出来：`summon.ts` 直接 `import 'react-native'`，Node 单测无法加载；
 * 而“进入/退出并发时 grant 与中断回调的归属”是纯状态机逻辑，可脱离蓝牙测试。
 *
 * 该协调器保证：
 * - **校验/申请局部 grant 发生在触碰任何共享状态之前**：`beginGrant`（`agent` 会抛
 *   `forbidden`）失败时只回滚自己刚申请的局部 grant，绝不碰当前活跃会话的 grant/回调；
 * - **进入与退出串行化**（promise 队列）：二者不交错，避免“退出收尾清掉新会话”；
 * - **仅清理自己持有的句柄/回调**：以自增 `owner` 令牌校验，若会话已被新进入替换，
 *   旧退出/旧失败绝不误杀他人句柄。
 */
import type { BleOperationGrant } from '@xpeng/protocol/src/ai-control-gate';
import type { ControlAuthContext } from '@xpeng/protocol/src/ai-contracts';

export interface SummonAttemptResult {
  ok: boolean;
  activated: boolean;
  error?: string;
}

/** 协调器依赖（生产接到真实 RpaSession 与原生桥，测试注入 fake）。 */
export interface SummonCoordinatorDeps {
  /** 申请操作级授权；`agent` 必须在此抛错（forbidden）。 */
  beginGrant(auth?: ControlAuthContext): BleOperationGrant;
  /** 会话是否已激活（心跳在跑）。 */
  isSessionActive(): boolean;
  /** 进入会话（激活 + 起心跳）；失败抛错。 */
  enterSession(): Promise<void>;
  /** 退出会话（停心跳 + 连发退出帧）；失败/断链内部吞掉。 */
  exitSession(): Promise<void>;
  /** 绑定/清除当前中断回调。 */
  setInterruptCallback(cb: ((message: string) => void) | null): void;
}

export class SummonCoordinator {
  private activeGrant?: BleOperationGrant;
  private owner = 0;
  private tail: Promise<unknown> = Promise.resolve();
  private readonly deps: SummonCoordinatorDeps;

  constructor(deps: SummonCoordinatorDeps) {
    this.deps = deps;
  }

  /** 当前会话专属的 grant（`io.write` 取用）；无活跃会话时为 `undefined`。 */
  currentGrant(): BleOperationGrant | undefined {
    return this.activeGrant;
  }

  /** 把进入/退出排进同一串行队列：前一次收尾完成前，后一次不开始。 */
  private enqueue<T>(task: () => Promise<T>): Promise<T> {
    const run = this.tail.then(task, task);
    // 链保持 resolved：单次失败不影响后续任务。
    this.tail = run.then(() => undefined, () => undefined);
    return run;
  }

  enter(onInterrupted: (message: string) => void, auth?: ControlAuthContext): Promise<SummonAttemptResult> {
    return this.enqueue(() => this.doEnter(onInterrupted, auth));
  }

  private async doEnter(
    onInterrupted: (message: string) => void,
    auth?: ControlAuthContext,
  ): Promise<SummonAttemptResult> {
    // 1) 校验与局部 grant —— 在任何共享状态变更之前。agent 会在此抛 forbidden。
    let localGrant: BleOperationGrant;
    try {
      localGrant = this.deps.beginGrant(auth);
    } catch (error) {
      return { ok: false, activated: false, error: `进入召唤态失败：${message(error)}` };
    }

    // 2) 以真实会话状态为依据：只有真正活跃才拒绝接管；
    //    若会话已停用但 activeGrant 仍有残留（如退出异常），先清理残留再继续，
    //    绝不把残留句柄误判为活跃会话而直接报成功。
    if (this.deps.isSessionActive()) {
      localGrant.revoke();
      return { ok: true, activated: true };
    }
    if (this.activeGrant) {
      this.activeGrant.revoke();
      this.activeGrant = undefined;
      this.deps.setInterruptCallback(null);
      this.owner = 0;
    }

    // 3) 真正接管：记录 owner 令牌，绑定 grant 与回调，再启动会话。
    const token = ++this.owner;
    this.activeGrant = localGrant;
    this.deps.setInterruptCallback(onInterrupted);
    try {
      await this.deps.enterSession();
      return { ok: true, activated: true };
    } catch (error) {
      // 仅回滚仍属于本次的句柄；若期间已被新会话替换则只撤销本地 grant。
      if (this.owner === token) {
        this.activeGrant?.revoke();
        this.activeGrant = undefined;
        this.deps.setInterruptCallback(null);
        this.owner = 0;
      } else {
        localGrant.revoke();
      }
      return { ok: false, activated: false, error: `进入召唤态失败：${message(error)}` };
    }
  }

  exit(): Promise<void> {
    return this.enqueue(() => this.doExit());
  }

  private async doExit(): Promise<void> {
    const owner = this.owner;
    // 退出帧仍要用当前 grant 发出，故退出期间保留句柄。
    try {
      await this.deps.exitSession();
    } finally {
      // 无论 exitSession 正常返回还是抛错，只要会话确实已停用且句柄仍属本次，
      // 立即撤销清空，避免残留 grant/回调被后续进入误判为活跃会话。
      if (this.owner === owner && !this.deps.isSessionActive()) {
        this.activeGrant?.revoke();
        this.activeGrant = undefined;
        this.deps.setInterruptCallback(null);
        this.owner = 0;
      }
    }
  }
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
