package com.logiconsole.xpcarinfo.schedule

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.util.Log

/**
 * 低频轮询闹钟接收器（Issue #77 / T3a）。
 *
 * 仅接收本 App 通过 `PollingAutomationHandler` 注册的唯一省电闹钟 PendingIntent；
 * 绑定应用 Context 后转发 `onPoll` 至 [PollingAutomationHandler]，异常安全丢弃不崩溃。
 */
class PollingAlarmReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        if (intent.action != PollingAutomationHandler.ACTION_POLL_TRIGGER) return
        val appCtx = context.applicationContext ?: context
        PollingAutomationHandler.attachContext(appCtx)
        val taskId = intent.getStringExtra(ScheduleAlarmScheduler.EXTRA_TASK_ID)?.trim().orEmpty()
        val triggerId = intent.getStringExtra(ScheduleAlarmScheduler.EXTRA_TRIGGER_ID)
            ?.trim()
            ?.takeIf { it.isNotEmpty() }
        try {
            if (taskId.isNotEmpty()) {
                PollingAutomationHandler.onPoll(taskId, triggerId)
            } else {
                Log.d(TAG, "polling alarm received without taskId action=${intent.action}")
            }
        } catch (e: Exception) {
            Log.w(TAG, "polling alarm forward failed: ${e.javaClass.simpleName} ${e.message}")
        }
    }

    companion object {
        private const val TAG = "XPSchedule"

        /** 纯 JVM 可测的 action 门控判定（与 onReceive 首行精确一致）。 */
        internal fun isSupportedAction(action: String?): Boolean =
            action == PollingAutomationHandler.ACTION_POLL_TRIGGER
    }
}
