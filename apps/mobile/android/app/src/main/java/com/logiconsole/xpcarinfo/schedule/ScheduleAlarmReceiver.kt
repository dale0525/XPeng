package com.logiconsole.xpcarinfo.schedule

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.util.Log
import com.facebook.react.HeadlessJsTaskService

/**
 * 定时任务闹钟触发入口（`exported="false"`，仅接收本 App 的 AlarmManager PendingIntent）。
 *
 * 校验闹钟存在且启用、槽位匹配、任务存在且启用，再做槽位去重；通过后启动独立
 * `ScheduleHeadlessService`（被后台限制拒绝时由它自行回退前台服务变体）。
 */
class ScheduleAlarmReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        if (intent.action != ScheduleAlarmScheduler.ACTION_TRIGGER) return
        val appCtx = context.applicationContext ?: context
        val taskId = intent.getStringExtra(ScheduleAlarmScheduler.EXTRA_TASK_ID)?.trim().orEmpty()
        val slot = intent.getStringExtra(ScheduleAlarmScheduler.EXTRA_SLOT)?.trim().orEmpty()
        if (taskId.isEmpty() || slot.isEmpty()) return
        val store = ScheduleStore.get(appCtx)
        val entry = store.getAlarm(taskId)
        val task = store.findTask(taskId)
        val decision = ScheduleTriggerGate.validate(entry, slot, task)
        if (decision is ScheduleTriggerDecision.Reject) {
            Log.w(TAG, "alarm dropped task=$taskId reason=${decision.reason}")
            if (decision.reason == "missing_task" || decision.reason == "task_disabled" || decision.reason == "invalid_task") {
                store.removeAlarm(taskId)
                ScheduleAlarmScheduler.cancel(appCtx, taskId)
            }
            return
        }
        val alarm = entry ?: return
        val info = task ?: return
        val now = System.currentTimeMillis()
        val vin = info.vin.ifBlank { alarm.vin }
        val uid = info.uid.ifBlank { alarm.uid }
        if (!store.claimSlot(taskId, slot, vin, now)) {
            Log.i(TAG, "alarm duplicate slot ignored task=$taskId slot=$slot")
            // 重复槽位不重复执行，但周期任务在到达/超过原定触发时刻后仍须推进下一次，
            // 否则提前触发或时钟回拨会永久打断周期链。
            if (now >= alarm.triggerAt && ScheduleTime.isRecurring(alarm.triggerKind)) {
                advanceAfterTrigger(appCtx, store, alarm, now)
            }
            return
        }
        val payload = ScheduleHeadlessPayload(
            taskId = taskId,
            slot = slot,
            triggerSource = "alarm",
            vin = vin,
            uid = uid,
            token = null,
            enqueuedAt = now,
        )
        val started = ScheduleHeadlessService.start(appCtx, payload)
        if (started) {
            // 从广播到服务拉起之间持有 RN Headless 的 WakeLock，防止 Doze 休眠窗口。
            runCatching { HeadlessJsTaskService.acquireWakeLockNow(appCtx) }
                .onFailure { Log.w(TAG, "acquire headless wakelock failed: ${it.javaClass.simpleName}") }
            store.recordStatus(taskId, "dispatched", slot, now, null)
            Log.i(TAG, "alarm dispatched task=$taskId slot=$slot")
        } else {
            store.recordStatus(taskId, "failed", slot, now, "start_refused")
            Log.w(TAG, "alarm start refused task=$taskId slot=$slot")
        }
        advanceAfterTrigger(appCtx, store, alarm, now)
    }

    private fun advanceAfterTrigger(
        ctx: Context,
        store: ScheduleStore,
        entry: ScheduleAlarmEntry,
        now: Long,
    ) {
        if (!ScheduleTime.isRecurring(entry.triggerKind)) {
            store.removeAlarm(entry.taskId)
            ScheduleAlarmScheduler.cancel(ctx, entry.taskId)
            return
        }
        val next = ScheduleAlarmPlanner.nextEntry(entry, maxOf(now, entry.triggerAt))
        if (next == null) {
            store.removeAlarm(entry.taskId)
            ScheduleAlarmScheduler.cancel(ctx, entry.taskId)
            return
        }
        store.upsertAlarm(next)
        val result = ScheduleAlarmScheduler.schedule(ctx, next)
        if (!result.ok) {
            Log.w(TAG, "reschedule failed task=${entry.taskId} mode=${result.mode}")
        }
    }

    companion object {
        private const val TAG = "XPSchedule"
    }
}
