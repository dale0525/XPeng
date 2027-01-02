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
        handleBootEvent(
            action = action,
            onCoordinator = { AutomationBootCoordinator.onBootEvent(appCtx, action) },
            onReschedule = { ScheduleAlarmScheduler.rescheduleAll(appCtx) },
            onCoordinatorFailure = { error ->
                Log.w(TAG, "boot coordinator failed action=$action: ${error.javaClass.simpleName} ${error.message}")
            },
            onRescheduleSuccess = { summary ->
                Log.i(
                    TAG,
                    "boot reschedule action=$action total=${summary.total} exact=${summary.exact} " +
                        "inexact=${summary.inexact} failed=${summary.failed} skipped=${summary.skipped}",
                )
            },
            onRescheduleFailure = { error ->
                Log.w(TAG, "boot reschedule failed action=$action: ${error.javaClass.simpleName} ${error.message}")
            },
        )
    }

    companion object {
        private const val TAG = "XPSchedule"

        /** 协调器与重载互相隔离：任一抛异常都不得阻断另一条恢复路径。 */
        internal fun handleBootEvent(
            action: String?,
            onCoordinator: () -> Unit,
            onReschedule: () -> ScheduleAlarmScheduler.RescheduleSummary,
            onCoordinatorFailure: (Exception) -> Unit = {},
            onRescheduleSuccess: (ScheduleAlarmScheduler.RescheduleSummary) -> Unit = {},
            onRescheduleFailure: (Exception) -> Unit = {},
        ): ScheduleAlarmScheduler.RescheduleSummary? {
            try {
                onCoordinator()
            } catch (e: Exception) {
                onCoordinatorFailure(e)
            }
            return try {
                onReschedule().also(onRescheduleSuccess)
            } catch (e: Exception) {
                onRescheduleFailure(e)
                null
            }
        }
    }
}
