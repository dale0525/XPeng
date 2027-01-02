package com.logiconsole.xpcarinfo.schedule

import android.app.AlarmManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.os.PowerManager
import android.provider.Settings
import android.util.Log
import java.time.ZoneId

/**
 * 闹钟注册/取消/重启恢复与系统权限探测（精确闹钟、电池优化、通知设置）。
 *
 * 准点模式优先 `setExactAndAllowWhileIdle`；未授精确闹钟权限（Android 12+/14+
 * `canScheduleExactAlarms()` 为 false）、选择省电窗口或系统拒绝时平滑降级
 * `setAndAllowWhileIdle`，绝不抛 `SecurityException` 崩溃。
 */
object ScheduleAlarmScheduler {
    const val ACTION_TRIGGER = "com.logiconsole.xpcarinfo.schedule.ACTION_TRIGGER"
    const val MODE_EXACT = "exact"
    const val MODE_INEXACT = "inexact"
    const val MODE_FAILED = "failed"
    const val MODE_SKIPPED = "skipped"
    const val EXTRA_TASK_ID = "xpeng.schedule.taskId"
    const val EXTRA_TRIGGER_ID = "xpeng.schedule.triggerId"
    const val EXTRA_SLOT = "xpeng.schedule.slot"
    const val EXTRA_TRIGGER_AT = "xpeng.schedule.triggerAt"
    private const val TAG = "XPSchedule"

    data class RescheduleSummary(
        val total: Int,
        val exact: Int,
        val inexact: Int,
        val failed: Int,
        val skipped: Int,
    )

    fun canScheduleExactAlarms(ctx: Context): Boolean {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.S) return true
        val am = ctx.getSystemService(Context.ALARM_SERVICE) as? AlarmManager ?: return false
        return try {
            am.canScheduleExactAlarms()
        } catch (_: Exception) {
            false
        }
    }

    fun schedule(ctx: Context, entry: ScheduleAlarmEntry): ScheduleScheduleResult {
        val appCtx = ctx.applicationContext ?: ctx
        val kind = ScheduleTime.normalizeKind(entry.triggerKind)
        // 双保险：once 已停用，绝不排程，直接取消旧闹钟。
        if (kind == ScheduleTime.KIND_ONCE) {
            cancel(appCtx, entry.taskId, entry.triggerId)
            return ScheduleScheduleResult(false, MODE_SKIPPED, "once_disabled")
        }
        var target = entry
        if (kind == ScheduleTime.KIND_CRON) {
            val zone = ZoneId.systemDefault()
            val now = System.currentTimeMillis()
            // 优先沿用当前 triggerAt（若它是合法 cron 命中点）；否则从当前时刻找下一次。
            val afterMillis = if (entry.triggerAt > 0L) maxOf(now, entry.triggerAt - 1L) else now
            val next = ScheduleCron.nextTriggerAt(entry.cronExpr, afterMillis, zone)
            if (next == null) {
                cancel(appCtx, entry.taskId, entry.triggerId)
                return ScheduleScheduleResult(false, MODE_SKIPPED, ScheduleCron.E_CRON_NO_OCCURRENCE)
            }
            target = entry.copy(
                triggerAt = next,
                slot = ScheduleTime.formatSlot(next, zone),
            )
            if (target != entry) {
                runCatching { ScheduleStore.get(appCtx).upsertAlarm(target) }
            }
        }
        val am = appCtx.getSystemService(Context.ALARM_SERVICE) as? AlarmManager
            ?: return ScheduleScheduleResult(false, MODE_FAILED, "no_alarm_manager")
        val pi = triggerPendingIntent(appCtx, target)
        val exactAllowed = canScheduleExactAlarms(appCtx)
        if (!target.powerSaving && exactAllowed) {
            try {
                am.setExactAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, target.triggerAt, pi)
                return ScheduleScheduleResult(true, MODE_EXACT)
            } catch (e: SecurityException) {
                Log.w(TAG, "exact alarm denied, fallback inexact: ${e.javaClass.simpleName}")
            } catch (e: Exception) {
                Log.w(TAG, "exact alarm failed, fallback inexact: ${e.javaClass.simpleName}")
            }
        }
        return try {
            am.setAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, target.triggerAt, pi)
            ScheduleScheduleResult(true, MODE_INEXACT)
        } catch (e: Exception) {
            Log.w(TAG, "inexact alarm failed: ${e.javaClass.simpleName} ${e.message}")
            ScheduleScheduleResult(false, MODE_FAILED, e.javaClass.simpleName)
        }
    }

    /** 取消某任务的全部触发器闹钟；传 triggerId 只取消对应复合键闹钟。 */
    fun cancel(ctx: Context, taskId: String, triggerId: String? = null) {
        val appCtx = ctx.applicationContext ?: ctx
        val ids = resolveCancelTriggerIds(appCtx, taskId, triggerId)
        val am = appCtx.getSystemService(Context.ALARM_SERVICE) as? AlarmManager ?: return
        for (id in ids) {
            val intent = Intent(appCtx, ScheduleAlarmReceiver::class.java).apply {
                action = ACTION_TRIGGER
                data = alarmUri(taskId)
                if (id != ScheduleAlarmKeys.DEFAULT_TRIGGER_ID) data = alarmUri(taskId, id)
            }
            val pi = PendingIntent.getBroadcast(
                appCtx,
                requestCode(taskId, id),
                intent,
                PendingIntent.FLAG_NO_CREATE or PendingIntent.FLAG_IMMUTABLE,
            )
            if (pi != null) {
                am.cancel(pi)
                pi.cancel()
            }
        }
    }

    private fun resolveCancelTriggerIds(
        appCtx: Context,
        taskId: String,
        triggerId: String?,
    ): List<String> = resolveCancelTriggerIds(taskId, triggerId) {
        ScheduleStore.get(appCtx).listAlarms()
    }

    /** 纯逻辑：给定当前闹钟表，计算需要取消的全部 triggerId（测试可注入）。 */
    internal fun resolveCancelTriggerIds(
        taskId: String,
        triggerId: String?,
        alarms: () -> List<ScheduleAlarmEntry>,
    ): List<String> {
        if (triggerId != null) return listOf(ScheduleAlarmKeys.normalizeTriggerId(triggerId))
        val ids = runCatching {
            alarms()
                .filter { it.taskId == taskId }
                .map { it.triggerId }
                .distinct()
        }.getOrDefault(emptyList())
        return ids.ifEmpty { listOf(ScheduleAlarmKeys.DEFAULT_TRIGGER_ID) }
    }

    /** 消费升级迁移丢弃的旧 once 任务 id，逐个取消其系统 PendingIntent。 */
    internal fun cancelDroppedOnceAlarms(
        store: ScheduleStore,
        cancelTask: (String) -> Unit,
    ): List<String> {
        val ids = runCatching { store.consumeDroppedOnceTaskIds() }.getOrDefault(emptyList())
        for (taskId in ids) {
            runCatching { cancelTask(taskId) }
        }
        return ids
    }

    /** 重启后重载所有启用任务；已过期的一次性任务跳过，周期任务推进到下一次。 */
    fun rescheduleAll(ctx: Context): RescheduleSummary {
        val appCtx = ctx.applicationContext ?: ctx
        val store = ScheduleStore.get(appCtx)
        val now = System.currentTimeMillis()
        // 先读一次触发 v1→v2 迁移，确保丢弃的旧 once id 已持久化后再消费并取消。
        val alarms = store.listAlarms()
        cancelDroppedOnceAlarms(store) { taskId -> cancel(appCtx, taskId) }
        var exact = 0
        var inexact = 0
        var failed = 0
        var skipped = 0
        for (entry in alarms) {
            if (!entry.enabled) {
                skipped += 1
                continue
            }
            val kind = ScheduleTime.normalizeKind(entry.triggerKind)
            // 双保险：存量 once 任务绝不排程，先取消旧闹钟再清理。
            if (kind == ScheduleTime.KIND_ONCE) {
                cancel(appCtx, entry.taskId, entry.triggerId)
                store.removeAlarm(entry.taskId, entry.triggerId)
                skipped += 1
                continue
            }
            val target: ScheduleAlarmEntry = if (kind == ScheduleTime.KIND_CRON) {
                val zone = ZoneId.systemDefault()
                val next = ScheduleCron.nextTriggerAt(entry.cronExpr, now, zone)
                if (next == null) {
                    cancel(appCtx, entry.taskId, entry.triggerId)
                    store.removeAlarm(entry.taskId, entry.triggerId)
                    skipped += 1
                    continue
                }
                val resolved = entry.copy(
                    triggerAt = next,
                    slot = ScheduleTime.formatSlot(next, zone),
                )
                store.upsertAlarm(resolved)
                resolved
            } else if (entry.triggerAt <= now) {
                if (ScheduleTime.isRecurring(entry.triggerKind)) {
                    val next = ScheduleAlarmPlanner.nextEntry(entry, now)
                    if (next == null) {
                        cancel(appCtx, entry.taskId, entry.triggerId)
                        store.removeAlarm(entry.taskId, entry.triggerId)
                        skipped += 1
                        continue
                    }
                    store.upsertAlarm(next)
                    next
                } else {
                    cancel(appCtx, entry.taskId, entry.triggerId)
                    store.removeAlarm(entry.taskId, entry.triggerId)
                    skipped += 1
                    continue
                }
            } else {
                entry
            }
            val result = schedule(appCtx, target)
            when (result.mode) {
                MODE_EXACT -> exact += 1
                MODE_INEXACT -> inexact += 1
                else -> failed += 1
            }
        }
        return RescheduleSummary(
            total = exact + inexact + failed,
            exact = exact,
            inexact = inexact,
            failed = failed,
            skipped = skipped,
        )
    }

    fun isIgnoringBatteryOptimizations(ctx: Context): Boolean {
        val pm = ctx.getSystemService(Context.POWER_SERVICE) as? PowerManager ?: return false
        return try {
            pm.isIgnoringBatteryOptimizations(ctx.packageName)
        } catch (_: Exception) {
            false
        }
    }

    fun openExactAlarmSettings(ctx: Context): Boolean {
        val appCtx = ctx.applicationContext ?: ctx
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            val intent = Intent(Settings.ACTION_REQUEST_SCHEDULE_EXACT_ALARM).apply {
                data = Uri.parse("package:${appCtx.packageName}")
                addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            }
            if (startSafely(appCtx, intent)) return true
        }
        return openAppDetailsSettings(appCtx)
    }

    fun openBatterySettings(ctx: Context): Boolean {
        val appCtx = ctx.applicationContext ?: ctx
        val request = Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS).apply {
            data = Uri.parse("package:${appCtx.packageName}")
            addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        }
        if (startSafely(appCtx, request)) return true
        val list = Intent(Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS).apply {
            addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        }
        if (startSafely(appCtx, list)) return true
        return openAppDetailsSettings(appCtx)
    }

    fun openNotificationSettings(ctx: Context): Boolean {
        val appCtx = ctx.applicationContext ?: ctx
        val intent = Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS).apply {
            putExtra(Settings.EXTRA_APP_PACKAGE, appCtx.packageName)
            addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        }
        if (startSafely(appCtx, intent)) return true
        return openAppDetailsSettings(appCtx)
    }

    private fun openAppDetailsSettings(ctx: Context): Boolean {
        val intent = Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS).apply {
            data = Uri.parse("package:${ctx.packageName}")
            addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        }
        return startSafely(ctx, intent)
    }

    private fun startSafely(ctx: Context, intent: Intent): Boolean = try {
        ctx.startActivity(intent)
        true
    } catch (e: Exception) {
        Log.w(TAG, "open settings failed action=${intent.action} ${e.javaClass.simpleName}")
        false
    }

    private fun triggerPendingIntent(ctx: Context, entry: ScheduleAlarmEntry): PendingIntent {
        val triggerId = ScheduleAlarmKeys.normalizeTriggerId(entry.triggerId)
        val intent = Intent(ctx, ScheduleAlarmReceiver::class.java).apply {
            action = ACTION_TRIGGER
            data = alarmUri(entry.taskId)
            if (triggerId != ScheduleAlarmKeys.DEFAULT_TRIGGER_ID) {
                data = alarmUri(entry.taskId, triggerId)
            }
            putExtra(EXTRA_TASK_ID, entry.taskId)
            putExtra(EXTRA_TRIGGER_ID, triggerId)
            putExtra(EXTRA_SLOT, entry.slot)
            putExtra(EXTRA_TRIGGER_AT, entry.triggerAt)
        }
        return PendingIntent.getBroadcast(
            ctx,
            requestCode(entry.taskId, triggerId),
            intent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
    }

    private fun alarmUri(taskId: String): Uri = Uri.parse("xpeng-internal://alarm/${Uri.encode(taskId)}")

    /** 复合键 data URI：同任务不同触发器互不覆盖；缺省 triggerId 保持旧 URI 兼容。 */
    internal fun alarmUri(taskId: String, triggerId: String?): Uri {
        val normalized = ScheduleAlarmKeys.normalizeTriggerId(triggerId)
        val base = alarmUri(taskId)
        return if (normalized == ScheduleAlarmKeys.DEFAULT_TRIGGER_ID) {
            base
        } else {
            base.buildUpon().appendQueryParameter("triggerId", normalized).build()
        }
    }

    /** 复合键 requestCode：缺省 triggerId 保持旧 taskId 派生值以兼容存量 PendingIntent。 */
    internal fun requestCode(taskId: String, triggerId: String?): Int {
        val normalized = ScheduleAlarmKeys.normalizeTriggerId(triggerId)
        val material = if (normalized == ScheduleAlarmKeys.DEFAULT_TRIGGER_ID) {
            taskId
        } else {
            ScheduleAlarmKeys.compositeKey(taskId, normalized)
        }
        return (material.hashCode() xor 0x5300) and 0x7fffffff
    }
}
