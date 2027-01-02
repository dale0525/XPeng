package com.logiconsole.xpcarinfo.schedule

import android.Manifest
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.util.Log
import com.logiconsole.xpcarinfo.MainActivity
import com.logiconsole.xpcarinfo.R

/**
 * 定时任务通知：独立频道 `xpeng_scheduled_task`，支持普通通知与「待人工确认」通知。
 *
 * Android 13+ 缺 `POST_NOTIFICATIONS` 或系统关闭通知时静默降级，返回明确状态不崩溃。
 * 「待人工确认」通知的点击 Intent 携带合法白名单深链 `xpeng://schedule/trigger`
 * （含 taskId / confirm / token），由 `MainActivity` 交给 `ScheduleDeepLinkInbox` 校验。
 */
object ScheduleNotifier {
    const val CHANNEL_ID = "xpeng_scheduled_task"
    const val CHANNEL_NAME = "定时任务"
    const val CHANNEL_DESC = "定时任务执行结果与待确认提醒"
    const val PROGRESS_NOTIFICATION_ID = 0x5A22
    const val STATUS_POSTED = "posted"
    const val STATUS_PERMISSION_DENIED = "permission_denied"
    const val STATUS_DISABLED = "notifications_disabled"
    const val STATUS_FAILED = "failed"
    private const val TAG = "XPSchedule"

    fun ensureChannel(ctx: Context) {
        val manager = ctx.getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager ?: return
        if (manager.getNotificationChannel(CHANNEL_ID) != null) return
        val channel = NotificationChannel(
            CHANNEL_ID,
            CHANNEL_NAME,
            NotificationManager.IMPORTANCE_LOW,
        ).apply {
            description = CHANNEL_DESC
            setShowBadge(false)
        }
        manager.createNotificationChannel(channel)
    }

    fun hasNotificationPermission(ctx: Context): Boolean {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU) return true
        return ctx.checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) ==
            PackageManager.PERMISSION_GRANTED
    }

    fun areNotificationsEnabled(ctx: Context): Boolean {
        val manager = ctx.getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager ?: return false
        return try {
            manager.areNotificationsEnabled()
        } catch (_: Exception) {
            false
        }
    }

    /** 前台服务保底通知：最小低打扰、常驻且不响铃。 */
    fun buildProgressNotification(ctx: Context): Notification {
        ensureChannel(ctx)
        return Notification.Builder(ctx, CHANNEL_ID)
            .setSmallIcon(R.drawable.ic_widget_notify)
            .setContentTitle("正在执行定时任务")
            .setContentText("完成后自动消失")
            .setOngoing(true)
            .setOnlyAlertOnce(true)
            .setShowWhen(false)
            .build()
    }

    fun notify(
        ctx: Context,
        taskId: String,
        title: String,
        body: String,
        logId: String?,
        confirm: Boolean,
    ): NotifyResult {
        val appCtx = ctx.applicationContext ?: ctx
        if (!hasNotificationPermission(appCtx)) {
            return NotifyResult(false, STATUS_PERMISSION_DENIED)
        }
        if (!areNotificationsEnabled(appCtx)) {
            return NotifyResult(false, STATUS_DISABLED)
        }
        return try {
            ensureChannel(appCtx)
            val manager = appCtx.getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager
                ?: return NotifyResult(false, STATUS_FAILED)
            val contentIntent = if (confirm) {
                buildConfirmPendingIntent(appCtx, taskId, logId)
            } else {
                buildOpenAppPendingIntent(appCtx)
            }
            val notification = Notification.Builder(appCtx, CHANNEL_ID)
                .setSmallIcon(R.drawable.ic_widget_notify)
                .setContentTitle(title.ifBlank { "定时任务" })
                .setContentText(body)
                .setAutoCancel(true)
                .setContentIntent(contentIntent)
                .build()
            manager.notify(notificationId(taskId), notification)
            NotifyResult(true, STATUS_POSTED)
        } catch (e: SecurityException) {
            Log.w(TAG, "notify denied: ${e.javaClass.simpleName}")
            NotifyResult(false, STATUS_PERMISSION_DENIED)
        } catch (e: Exception) {
            Log.w(TAG, "notify failed: ${e.javaClass.simpleName} ${e.message}")
            NotifyResult(false, STATUS_FAILED)
        }
    }

    fun cancel(ctx: Context, taskId: String) {
        val appCtx = ctx.applicationContext ?: ctx
        val manager = appCtx.getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager ?: return
        runCatching { manager.cancel(notificationId(taskId)) }
    }

    private fun buildConfirmPendingIntent(ctx: Context, taskId: String, logId: String?): PendingIntent {
        val token = ScheduleStore.get(ctx).getOrCreateConfirmToken()
        val builder = Uri.Builder()
            .scheme(ScheduleDeepLinkLogic.SCHEME)
            .authority(ScheduleDeepLinkLogic.HOST)
            .path(ScheduleDeepLinkLogic.PATH_TRIGGER.trimStart('/'))
            .appendQueryParameter("taskId", taskId)
            .appendQueryParameter("confirm", "1")
            .appendQueryParameter("token", token)
        val cleanLogId = logId?.trim().orEmpty()
        if (cleanLogId.isNotEmpty() && ScheduleDeepLinkLogic.isValidLogId(cleanLogId)) {
            builder.appendQueryParameter("logId", cleanLogId)
        }
        val uri = builder.build()
        val intent = Intent(Intent.ACTION_VIEW, uri, ctx, MainActivity::class.java).apply {
            addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP)
        }
        val requestCode = notificationId(taskId) xor (logId?.hashCode() ?: 0) xor 0x0F0F
        return PendingIntent.getActivity(
            ctx,
            requestCode,
            intent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
    }

    private fun buildOpenAppPendingIntent(ctx: Context): PendingIntent {
        val intent = Intent(ctx, MainActivity::class.java).apply {
            addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP)
        }
        return PendingIntent.getActivity(
            ctx,
            0x5A23,
            intent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
    }

    private fun notificationId(taskId: String): Int = (taskId.hashCode() xor 0x5A5A) and 0x7fffffff
}
