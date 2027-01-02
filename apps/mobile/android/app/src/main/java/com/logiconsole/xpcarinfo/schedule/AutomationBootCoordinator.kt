package com.logiconsole.xpcarinfo.schedule

import android.content.Context
import android.content.Intent

/**
 * 自动化启动协调器（Wave 2 预创建占位，Issue #74 / T1）。
 *
 * 当前只记录开机/覆盖安装恢复事件，不触发任何 Wave 2 业务；后续由 Wave 2
 * 在此接入 BLE/轮询/手机自动化的恢复逻辑，避免修改 [ScheduleBootReceiver]。
 */
object AutomationBootCoordinator {
    @Volatile
    private var lastHandledAction: String? = null

    fun onBootCompleted(context: Context) {
        lastHandledAction = Intent.ACTION_BOOT_COMPLETED
    }

    fun onPackageReplaced(context: Context) {
        lastHandledAction = Intent.ACTION_MY_PACKAGE_REPLACED
    }

    fun onBootEvent(context: Context, action: String?) {
        when (action) {
            Intent.ACTION_BOOT_COMPLETED -> onBootCompleted(context)
            Intent.ACTION_MY_PACKAGE_REPLACED -> onPackageReplaced(context)
        }
    }

    fun lastHandledActionForTest(): String? = lastHandledAction

    fun resetForTest() {
        lastHandledAction = null
    }
}
