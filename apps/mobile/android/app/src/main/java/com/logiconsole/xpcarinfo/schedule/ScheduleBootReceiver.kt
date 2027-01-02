package com.logiconsole.xpcarinfo.schedule

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.util.Log

/** 监听系统开机广播：从 `ScheduleStore` 重载所有启用任务并重新注册闹钟。 */
class ScheduleBootReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        if (intent.action != Intent.ACTION_BOOT_COMPLETED) return
        try {
            val summary = ScheduleAlarmScheduler.rescheduleAll(context.applicationContext ?: context)
            Log.i(
                TAG,
                "boot reschedule total=${summary.total} exact=${summary.exact} " +
                    "inexact=${summary.inexact} failed=${summary.failed} skipped=${summary.skipped}",
            )
        } catch (e: Exception) {
            Log.w(TAG, "boot reschedule failed: ${e.javaClass.simpleName} ${e.message}")
        }
    }

    companion object {
        private const val TAG = "XPSchedule"
    }
}
