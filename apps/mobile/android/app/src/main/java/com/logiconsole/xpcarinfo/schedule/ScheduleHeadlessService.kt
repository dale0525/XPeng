package com.logiconsole.xpcarinfo.schedule

import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.os.Build
import android.util.Log
import com.facebook.react.HeadlessJsTaskService
import com.facebook.react.bridge.Arguments
import com.facebook.react.jstasks.HeadlessJsTaskConfig

/**
 * 定时任务无界面 JS 入口（独立于桌面组件 `WidgetHeadlessService`）。
 *
 * - Manifest 声明 `foregroundServiceType="shortService"`、`exported="false"`；
 * - TaskKey `XpengScheduleTask`，硬超时 90s；
 * - `onTimeout` 主动 `stopSelf(startId)` 并把超时状态写回 `ScheduleStore`；
 * - 以 `startForegroundService` 启动时在 `onStartCommand` 第一时间 `startForeground`；
 * - WakeLock 统一由 `HeadlessJsTaskService` 管理（`startTask` 获取、`onDestroy` 释放），
 *   服务内不再重复申请，避免正常/异常/超时路径泄漏。
 */
class ScheduleHeadlessService : HeadlessJsTaskService() {
    @Volatile
    private var currentTaskId: String = ""

    @Volatile
    private var currentSlot: String = ""

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        val taskId = intent?.getStringExtra(EXTRA_TASK_ID)?.trim().orEmpty()
        val foreground = intent?.getBooleanExtra(EXTRA_FOREGROUND, false) == true
        if (intent == null || taskId.isEmpty()) {
            // 无效入参：前台变体也先最小化挂通知满足 5 秒规则，随即收摊且不启动任务。
            if (foreground) promoteToForeground()
            stopSelf(startId)
            return START_NOT_STICKY
        }
        currentTaskId = taskId
        currentSlot = intent.getStringExtra(EXTRA_SLOT)?.trim().orEmpty()
        if (foreground && !promoteToForeground()) {
            // 通知挂不上就立刻收摊：继续跑会在 5 秒后被系统按 ANR 杀掉整个进程。
            stopSelf(startId)
            return START_NOT_STICKY
        }
        return super.onStartCommand(intent, flags, startId)
    }

    private fun promoteToForeground(): Boolean = runCatching {
        val notification = ScheduleNotifier.buildProgressNotification(this)
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
            startForeground(
                PROGRESS_NOTIFICATION_ID,
                notification,
                ServiceInfo.FOREGROUND_SERVICE_TYPE_SHORT_SERVICE,
            )
        } else {
            startForeground(PROGRESS_NOTIFICATION_ID, notification)
        }
    }.onFailure {
        Log.w(TAG, "startForeground failed: ${it.javaClass.simpleName} ${it.message}")
    }.isSuccess

    override fun getTaskConfig(intent: Intent?): HeadlessJsTaskConfig? {
        val source = intent ?: return null
        val taskId = source.getStringExtra(EXTRA_TASK_ID)?.trim().orEmpty()
        if (taskId.isEmpty()) return null
        val data = Arguments.createMap().apply {
            putString("taskId", taskId)
            putString("slot", source.getStringExtra(EXTRA_SLOT)?.trim().orEmpty())
            putString(
                "triggerSource",
                source.getStringExtra(EXTRA_TRIGGER_SOURCE)?.trim().orEmpty().ifEmpty { "alarm" },
            )
            putString("vin", source.getStringExtra(EXTRA_VIN)?.trim().orEmpty())
            putString("uid", source.getStringExtra(EXTRA_UID)?.trim().orEmpty())
            val triggerId = source.getStringExtra(EXTRA_TRIGGER_ID)?.trim().orEmpty()
            if (triggerId.isNotEmpty()) putString("triggerId", triggerId)
            val eventId = source.getStringExtra(EXTRA_EVENT_ID)?.trim().orEmpty()
            if (eventId.isNotEmpty()) putString("eventId", eventId)
            val token = source.getStringExtra(EXTRA_TOKEN)
            if (!token.isNullOrEmpty()) putString("token", token)
            val enqueuedAt = source.getLongExtra(EXTRA_ENQUEUED_AT, 0L)
            if (enqueuedAt > 0L) putDouble("enqueuedAt", enqueuedAt.toDouble())
        }
        return HeadlessJsTaskConfig(TASK_KEY, data, TIMEOUT_MS, true)
    }

    /** Android 14+ shortService 超时回调：记录超时状态并只停止本次 startId（onDestroy 释放 WakeLock）。 */
    override fun onTimeout(startId: Int) {
        Log.w(TAG, "schedule headless short service timed out startId=$startId task=$currentTaskId")
        recordTimeout()
        stopSelf(startId)
    }

    private fun recordTimeout() {
        val taskId = currentTaskId
        if (taskId.isEmpty()) return
        try {
            ScheduleStore.get(applicationContext).recordStatus(
                taskId,
                "timeout",
                currentSlot,
                System.currentTimeMillis(),
                "headless_timeout",
            )
        } catch (e: Exception) {
            Log.w(TAG, "record timeout failed: ${e.javaClass.simpleName}")
        }
    }

    companion object {
        const val TAG = "XPSchedule"
        const val TASK_KEY = "XpengScheduleTask"
        const val TIMEOUT_MS = 90_000L
        private const val PROGRESS_NOTIFICATION_ID = ScheduleNotifier.PROGRESS_NOTIFICATION_ID
        private const val EXTRA_FOREGROUND = "xpeng.schedule.foreground"
        const val EXTRA_TASK_ID = "xpeng.schedule.taskId"
        const val EXTRA_SLOT = "xpeng.schedule.slot"
        const val EXTRA_TRIGGER_SOURCE = "xpeng.schedule.triggerSource"
        const val EXTRA_TRIGGER_ID = "xpeng.schedule.triggerId"
        const val EXTRA_EVENT_ID = "xpeng.schedule.eventId"
        const val EXTRA_VIN = "xpeng.schedule.vin"
        const val EXTRA_UID = "xpeng.schedule.uid"
        const val EXTRA_TOKEN = "xpeng.schedule.token"
        const val EXTRA_ENQUEUED_AT = "xpeng.schedule.enqueuedAt"

        /**
         * 起一次定时任务；首选普通 `startService`，被后台限制拒绝时回退
         * `startForegroundService`（服务在 onStartCommand 内 5 秒内 startForeground）。
         */
        fun start(context: Context, payload: ScheduleHeadlessPayload): Boolean {
            val appCtx = context.applicationContext ?: context
            val base = Intent(appCtx, ScheduleHeadlessService::class.java).apply {
                putExtra(EXTRA_TASK_ID, payload.taskId)
                putExtra(EXTRA_SLOT, payload.slot)
                putExtra(EXTRA_TRIGGER_SOURCE, payload.triggerSource)
                if (!payload.triggerId.isNullOrBlank()) putExtra(EXTRA_TRIGGER_ID, payload.triggerId)
                if (!payload.eventId.isNullOrBlank()) putExtra(EXTRA_EVENT_ID, payload.eventId)
                putExtra(EXTRA_VIN, payload.vin)
                putExtra(EXTRA_UID, payload.uid)
                if (!payload.token.isNullOrEmpty()) putExtra(EXTRA_TOKEN, payload.token)
                putExtra(EXTRA_ENQUEUED_AT, payload.enqueuedAt)
            }
            val direct = runCatching { appCtx.startService(base) }.isSuccess
            if (direct) return true
            val foreground = Intent(base).putExtra(EXTRA_FOREGROUND, true)
            return runCatching {
                appCtx.startForegroundService(foreground)
                true
            }.getOrElse { e ->
                Log.w(TAG, "startForegroundService refused: ${e.javaClass.simpleName} ${e.message}")
                false
            }
        }
    }
}
