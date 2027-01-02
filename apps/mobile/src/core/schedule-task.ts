/**
 * 定时任务无界面入口（Issue #63 / Sub-2）。
 *
 * 原生 `ScheduleHeadlessService` 拉起 RN 运行时后按任务名 `XpengScheduleTask` 找到这里；
 * 本文件只负责校验入参、调用 `#62` 的 `schedule-task-registry` 执行已注册 runner，并
 * 妥善处理异常、超时边界与未注册 runner（空 runner）情况，绝不抛异常弄崩进程。
 *
 * 注意：任务必须自己 resolve，RN HeadlessJsTask 才会释放 wake lock 与 JS 运行时。
 */
import { AppRegistry } from 'react-native';
import type { ScheduleHeadlessPayload, ScheduleTaskRunResult } from '@xpeng/protocol';
import { xpLog } from './native';
import { ScheduleTaskRegistryError, runScheduleTask } from './schedule-task-registry.ts';
import { installNativeScheduleCsprng } from './native-schedule.ts';

/** 比原生 shortService 90s 硬超时早 5s 收尾，留出清理与日志时间。 */
const HEADLESS_TIMEOUT_GUARD_MS = 85_000;

function normalizePayload(data: unknown): ScheduleHeadlessPayload | null {
  if (!data || typeof data !== 'object') return null;
  const raw = data as Record<string, unknown>;
  const taskId = typeof raw.taskId === 'string' ? raw.taskId.trim() : '';
  const slot = typeof raw.slot === 'string' ? raw.slot.trim() : '';
  if (!taskId || !slot) return null;
  const triggerSource =
    raw.triggerSource === 'external' || raw.triggerSource === 'manual' || raw.triggerSource === 'alarm'
      ? raw.triggerSource
      : 'alarm';
  const payload: ScheduleHeadlessPayload = {
    taskId,
    slot,
    triggerSource,
    vin: typeof raw.vin === 'string' ? raw.vin.trim() : '',
    uid: typeof raw.uid === 'string' ? raw.uid.trim() : '',
  };
  if (typeof raw.token === 'string' && raw.token.trim()) payload.token = raw.token.trim();
  if (typeof raw.enqueuedAt === 'number' && Number.isFinite(raw.enqueuedAt)) {
    payload.enqueuedAt = raw.enqueuedAt;
  }
  return payload;
}

function withTimeoutGuard<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      reject(new Error('E_HEADLESS_TIMEOUT'));
    }, timeoutMs);
    promise.then(
      (value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

export async function runScheduleHeadlessTask(data: unknown): Promise<void> {
  const payload = normalizePayload(data);
  if (!payload) {
    xpLog('schedule', 'headless dropped invalid payload', 'w');
    return;
  }
  xpLog(
    'schedule',
    `headless start task=${payload.taskId} slot=${payload.slot} source=${payload.triggerSource}`,
  );
  const startedAt = Date.now();
  try {
    const result: ScheduleTaskRunResult = await withTimeoutGuard(
      Promise.resolve().then(() => runScheduleTask(payload)),
      HEADLESS_TIMEOUT_GUARD_MS,
    );
    xpLog(
      'schedule',
      `headless done task=${payload.taskId} ok=${result.ok} status=${result.status} ` +
        `ms=${Date.now() - startedAt}${result.errorCode ? ` code=${result.errorCode}` : ''}`,
    );
  } catch (error) {
    if (error instanceof ScheduleTaskRegistryError) {
      // 空 runner（Sub-3 运行器未注册）：记录明确 code 后正常返回，不崩进程。
      xpLog('schedule', `headless skipped task=${payload.taskId} code=${error.code}`, 'w');
      return;
    }
    const message = error instanceof Error ? error.message : String(error);
    xpLog('schedule', `headless failed task=${payload.taskId} ${message}`, 'e');
  }
}

// 在业务使用 schedule-store 生成/校验 token 前注入原生 SecureRandom，避免 Hermes 缺 crypto。
installNativeScheduleCsprng();

/** 任务名与 `ScheduleHeadlessService.TASK_KEY` 必须逐字一致。 */
AppRegistry.registerHeadlessTask('XpengScheduleTask', () => runScheduleHeadlessTask);
