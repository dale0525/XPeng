/**
 * 定时任务执行器解耦接缝（Issue #62）。
 *
 * 纯 TS 轻量注册表：Sub-3 `schedule-runtime.ts` 在启动时注册 runner，Sub-2
 * `schedule-task.ts`（Headless 入口）只调用 `runScheduleTask(payload)`。双方零互相 import
 * 依赖，便于并行开发与 Node 纯单测。
 */
import type {
  ScheduleHeadlessPayload,
  ScheduleTaskRunResult,
  ScheduleTaskRunner,
} from '@xpeng/protocol/src/schedule-contracts.ts';

/** 注册表结构化错误（稳定 code 供 Headless 入口映射中文提示/日志）。 */
export class ScheduleTaskRegistryError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = 'ScheduleTaskRegistryError';
    this.code = code;
  }
}

let activeRunner: ScheduleTaskRunner | null = null;

/**
 * 注册定时任务执行器；返回反注册函数（仅当当前仍是本执行器时才清除，避免误删后来者）。
 */
export function registerScheduleTaskRunner(runner: ScheduleTaskRunner): () => void {
  if (typeof runner !== 'function') {
    throw new ScheduleTaskRegistryError('E_INVALID_RUNNER', '定时任务执行器必须是函数');
  }
  activeRunner = runner;
  return () => {
    if (activeRunner === runner) activeRunner = null;
  };
}

/** 读取当前已注册执行器（未注册返回 null）。 */
export function getScheduleTaskRunner(): ScheduleTaskRunner | null {
  return activeRunner;
}

/** 是否已注册执行器。 */
export function hasScheduleTaskRunner(): boolean {
  return activeRunner !== null;
}

/** 主动反注册；不传 runner 时清空当前执行器。返回是否实际清除了注册。 */
export function unregisterScheduleTaskRunner(runner?: ScheduleTaskRunner): boolean {
  if (!activeRunner) return false;
  if (runner && activeRunner !== runner) return false;
  activeRunner = null;
  return true;
}

/**
 * 调用已注册执行器执行一次无界面任务。
 *
 * 未注册时 fail-closed 抛 `ScheduleTaskRegistryError('E_NO_RUNNER')`，绝不静默成功。
 */
export async function runScheduleTask(
  payload: ScheduleHeadlessPayload,
): Promise<ScheduleTaskRunResult> {
  const runner = activeRunner;
  if (!runner) {
    throw new ScheduleTaskRegistryError('E_NO_RUNNER', '定时任务执行器尚未注册，无法执行');
  }
  return await runner(payload);
}

/** 仅测试用：清空注册状态，避免用例间串扰。 */
export function __resetScheduleTaskRegistryForTest(): void {
  activeRunner = null;
}
