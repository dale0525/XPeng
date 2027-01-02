package com.logiconsole.xpcarinfo.schedule

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.util.Log

/**
 * 低频轮询闹钟接收器（Wave 2 预创建占位，Issue #74 / T1）。
 * Manifest 已预声明 `exported="false"`；当前仅记录并安全丢弃，不触发任何业务。
 */
class PollingAlarmReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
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
    }
}
