package com.logiconsole.xpcarinfo.schedule

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.util.Log

/** 监听系统开机/覆盖安装广播：重载闹钟并通知自动化启动协调器。 */
class ScheduleBootReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        val action = intent.action
        if (
            action != Intent.ACTION_BOOT_COMPLETED &&
            action != Intent.ACTION_MY_PACKAGE_REPLACED
        ) {
            return
        }
        val appCtx = context.applicationContext ?: context
        try {
            AutomationBootCoordinator.onBootEvent(appCtx, action)
            val summary = ScheduleAlarmScheduler.rescheduleAll(appCtx)
            Log.i(
                TAG,
                "boot reschedule action=$action total=${summary.total} exact=${summary.exact} " +
                    "inexact=${summary.inexact} failed=${summary.failed} skipped=${summary.skipped}",
            )
        } catch (e: Exception) {
            Log.w(TAG, "boot reschedule failed action=$action: ${e.javaClass.simpleName} ${e.message}")
        }
    }

    companion object {
        private const val TAG = "XPSchedule"
    }
}
