package com.logiconsole.xpcarinfo.schedule

import android.util.Log
import com.facebook.react.bridge.Arguments
import com.facebook.react.bridge.Promise
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.bridge.ReactContextBaseJavaModule
import com.facebook.react.bridge.ReactMethod
import com.facebook.react.bridge.ReadableArray
import com.facebook.react.bridge.ReadableMap
import com.facebook.react.bridge.WritableMap

/**
 * 定时任务原生模块 `XpengSchedule`（Issue #63 / Sub-2）。
 *
 * 只做 JS 拿不到的系统侧能力：AlarmManager 注册/取消、重启恢复、通知、可靠性状态、
 * 设置页跳转、深链待消费队列与 `java.security.SecureRandom` CSPRNG 兑底。
 */
class XpengScheduleModule(private val ctx: ReactApplicationContext) :
    ReactContextBaseJavaModule(ctx) {

    override fun getName() = "XpengSchedule"

    /**
     * 全量同步：列表是权威快照，逐条 upsert/移除，并做差集清理（不在列表中的旧闹钟
     * 全部取消并删除；空列表即清空全部）。单条坏数据只计入 failed，不拖垮整批。
     */
    @ReactMethod
    fun syncAlarms(alarms: ReadableArray, promise: Promise) {
        try {
            val appCtx = ctx.applicationContext ?: ctx
            val store = ScheduleStore.get(appCtx)
            var scheduled = 0
            var exact = 0
            var inexact = 0
            var failed = 0
            var removed = 0
            val desired = HashSet<String>()
            val handledRemovals = HashSet<String>()
            for (i in 0 until alarms.size()) {
                val map = runCatching { alarms.getMap(i) }.getOrNull()
                val entry = map?.let { parseAlarm(it) }
                if (entry == null) {
                    failed += 1
                    continue
                }
                if (!entry.enabled) {
                    if (store.removeAlarm(entry.taskId)) removed += 1
                    ScheduleAlarmScheduler.cancel(appCtx, entry.taskId)
                    handledRemovals.add(entry.taskId)
                    continue
                }
                // 双保险：once 已停用，不写入也不排程，清理并取消旧闹钟。
                if (ScheduleTime.normalizeKind(entry.triggerKind) == ScheduleTime.KIND_ONCE) {
                    if (store.removeAlarm(entry.taskId)) removed += 1
                    ScheduleAlarmScheduler.cancel(appCtx, entry.taskId)
                    handledRemovals.add(entry.taskId)
                    continue
                }
                desired.add(entry.taskId)
                store.upsertAlarm(entry)
                val result = ScheduleAlarmScheduler.schedule(appCtx, entry)
                if (!result.ok) {
                    failed += 1
                    continue
                }
                scheduled += 1
                if (result.mode == ScheduleAlarmScheduler.MODE_EXACT) exact += 1 else inexact += 1
            }
            for (existing in store.listAlarms()) {
                if (desired.contains(existing.taskId) || handledRemovals.contains(existing.taskId)) {
                    continue
                }
                ScheduleAlarmScheduler.cancel(appCtx, existing.taskId)
                if (store.removeAlarm(existing.taskId)) removed += 1
            }
            promise.resolve(syncResultMap(scheduled, exact, inexact, failed, removed))
        } catch (e: Exception) {
            Log.w(TAG, "syncAlarms failed: ${e.javaClass.simpleName} ${e.message}")
            promise.reject("E_SCHEDULE_SYNC", e.message ?: e.javaClass.simpleName, e)
        }
    }

    /** 单条 upsert（供 `nativeScheduleBridge.scheduleAlarm` 使用，不影响其它已注册闹钟）。 */
    @ReactMethod
    fun upsertAlarm(alarm: ReadableMap, promise: Promise) {
        try {
            val appCtx = ctx.applicationContext ?: ctx
            val store = ScheduleStore.get(appCtx)
            val entry = parseAlarm(alarm)
            if (entry == null) {
                promise.resolve(syncResultMap(0, 0, 0, 1, 0))
                return
            }
            if (!entry.enabled) {
                val removed = if (store.removeAlarm(entry.taskId)) 1 else 0
                ScheduleAlarmScheduler.cancel(appCtx, entry.taskId)
                promise.resolve(syncResultMap(0, 0, 0, 0, removed))
                return
            }
            // 双保险：once 已停用，不写入也不排程，清理并取消旧闹钟。
            if (ScheduleTime.normalizeKind(entry.triggerKind) == ScheduleTime.KIND_ONCE) {
                val removed = if (store.removeAlarm(entry.taskId)) 1 else 0
                ScheduleAlarmScheduler.cancel(appCtx, entry.taskId)
                promise.resolve(syncResultMap(0, 0, 0, 0, removed))
                return
            }
            store.upsertAlarm(entry)
            val result = ScheduleAlarmScheduler.schedule(appCtx, entry)
            if (!result.ok) {
                promise.resolve(syncResultMap(0, 0, 0, 1, 0))
            } else if (result.mode == ScheduleAlarmScheduler.MODE_EXACT) {
                promise.resolve(syncResultMap(1, 1, 0, 0, 0))
            } else {
                promise.resolve(syncResultMap(1, 0, 1, 0, 0))
            }
        } catch (e: Exception) {
            Log.w(TAG, "upsertAlarm failed: ${e.javaClass.simpleName} ${e.message}")
            promise.reject("E_SCHEDULE_UPSERT", e.message ?: e.javaClass.simpleName, e)
        }
    }

    @ReactMethod
    fun cancelAlarm(taskId: String, promise: Promise) {
        try {
            val id = taskId.trim()
            if (id.isEmpty()) {
                promise.resolve(false)
                return
            }
            val appCtx = ctx.applicationContext ?: ctx
            val removed = ScheduleStore.get(appCtx).removeAlarm(id)
            ScheduleAlarmScheduler.cancel(appCtx, id)
            promise.resolve(removed)
        } catch (e: Exception) {
            promise.reject("E_SCHEDULE_CANCEL", e.message ?: e.javaClass.simpleName, e)
        }
    }

    @ReactMethod
    fun cancelAllAlarms(promise: Promise) {
        try {
            val appCtx = ctx.applicationContext ?: ctx
            val store = ScheduleStore.get(appCtx)
            val alarms = store.listAlarms()
            for (entry in alarms) ScheduleAlarmScheduler.cancel(appCtx, entry.taskId)
            promise.resolve(store.clearAlarms())
        } catch (e: Exception) {
            promise.reject("E_SCHEDULE_CANCEL_ALL", e.message ?: e.javaClass.simpleName, e)
        }
    }

    @ReactMethod
    fun getReliabilityStatus(promise: Promise) {
        try {
            val appCtx = ctx.applicationContext ?: ctx
            val exact = ScheduleAlarmScheduler.canScheduleExactAlarms(appCtx)
            val permission = ScheduleNotifier.hasNotificationPermission(appCtx)
            val enabled = ScheduleNotifier.areNotificationsEnabled(appCtx)
            val batteryIgnored = ScheduleAlarmScheduler.isIgnoringBatteryOptimizations(appCtx)
            val status = ScheduleReliability.evaluate(exact, permission, enabled, batteryIgnored)
            val out = Arguments.createMap().apply {
                putBoolean("exactAlarmAllowed", exact)
                putBoolean("canScheduleExactAlarms", exact)
                putBoolean("notificationPermissionGranted", permission)
                putBoolean("notificationsEnabled", enabled)
                putBoolean("batteryOptimizationIgnored", batteryIgnored)
                putBoolean("notificationsUsable", status.notificationsUsable)
                putBoolean("onTimeCapable", status.onTimeCapable)
                putString("level", status.level)
            }
            promise.resolve(out)
        } catch (e: Exception) {
            promise.reject("E_SCHEDULE_STATUS", e.message ?: e.javaClass.simpleName, e)
        }
    }

    @ReactMethod
    fun openExactAlarmSettings(promise: Promise) {
        promise.resolve(runCatching { ScheduleAlarmScheduler.openExactAlarmSettings(ctx) }.getOrDefault(false))
    }

    @ReactMethod
    fun openBatterySettings(promise: Promise) {
        promise.resolve(runCatching { ScheduleAlarmScheduler.openBatterySettings(ctx) }.getOrDefault(false))
    }

    @ReactMethod
    fun openNotificationSettings(promise: Promise) {
        promise.resolve(runCatching { ScheduleAlarmScheduler.openNotificationSettings(ctx) }.getOrDefault(false))
    }

    @ReactMethod
    fun notify(
        taskId: String,
        title: String,
        body: String,
        logId: String?,
        confirm: Boolean,
        promise: Promise,
    ) {
        try {
            val id = taskId.trim()
            if (id.isEmpty()) {
                promise.resolve(notifyResult(false, "invalid_task"))
                return
            }
            val result = ScheduleNotifier.notify(ctx, id, title, body, logId, confirm)
            promise.resolve(notifyResult(result.posted, result.status))
        } catch (e: Exception) {
            promise.reject("E_SCHEDULE_NOTIFY", e.message ?: e.javaClass.simpleName, e)
        }
    }

    @ReactMethod
    fun cancelNotification(taskId: String, promise: Promise) {
        try {
            ScheduleNotifier.cancel(ctx, taskId.trim())
            promise.resolve(null)
        } catch (e: Exception) {
            promise.reject("E_SCHEDULE_CANCEL_NOTIFY", e.message ?: e.javaClass.simpleName, e)
        }
    }

    @ReactMethod
    fun consumePendingDeepLink(promise: Promise) {
        try {
            val pending = ScheduleDeepLinkInbox.consumePending()
            if (pending == null) {
                promise.resolve(null)
                return
            }
            val out = Arguments.createMap().apply {
                putString("taskId", pending.taskId)
                putBoolean("confirm", pending.confirm)
                putDouble("enqueuedAt", pending.enqueuedAt.toDouble())
                if (pending.token.isNotEmpty()) putString("token", pending.token)
                val logId = pending.logId
                if (!logId.isNullOrEmpty()) putString("logId", logId)
            }
            promise.resolve(out)
        } catch (e: Exception) {
            promise.reject("E_SCHEDULE_DEEPLINK", e.message ?: e.javaClass.simpleName, e)
        }
    }

    /** 同步 CSPRNG：32 位 hex 安全随机 token（基于 `java.security.SecureRandom`）。 */
    @ReactMethod(isBlockingSynchronousMethod = true)
    fun generateSecureToken(): String = ScheduleCrypto.generateToken()

    /** 同步 CSPRNG：返回 `byteLength` 字节的 hex 字符串（供 JS 封装为 Uint8Array）。 */
    @ReactMethod(isBlockingSynchronousMethod = true)
    fun randomBytesHex(byteLength: Double): String {
        val length = byteLength.toInt()
        require(length > 0 && length <= 1024 && length.toDouble() == byteLength) {
            "byteLength out of range"
        }
        return ScheduleCrypto.randomBytesHex(length)
    }

    private fun parseAlarm(map: ReadableMap): ScheduleAlarmEntry? = runCatching {
        val taskId = optString(map, "taskId")
        if (taskId.isEmpty()) return null
        val enabled = optBoolean(map, "enabled", true)
        if (!enabled) {
            // 禁用项仅需 taskId 即可移除/取消，不强制要求 slot/triggerAt。
            return ScheduleAlarmEntry(taskId = taskId, triggerAt = 0L, slot = "", enabled = false)
        }
        val slot = optString(map, "slot")
        val triggerAt = runCatching {
            if (map.hasKey("triggerAt") && !map.isNull("triggerAt")) {
                map.getDouble("triggerAt").toLong()
            } else {
                0L
            }
        }.getOrDefault(0L)
        if (slot.isEmpty() || triggerAt <= 0L) return null
        val weekdays = ArrayList<Int>()
        runCatching {
            if (map.hasKey("weekdays") && !map.isNull("weekdays")) {
                val arr = map.getArray("weekdays") ?: return@runCatching
                for (i in 0 until arr.size()) {
                    runCatching {
                        if (!arr.isNull(i)) {
                            val value = arr.getDouble(i).toInt()
                            if (value in 0..6) weekdays.add(value)
                        }
                    }
                }
            }
        }
        val triggerKind = ScheduleTime.normalizeKind(optString(map, "triggerKind"))
        val cronExpr = optString(map, "cronExpr").ifEmpty { null }
        if (triggerKind == ScheduleTime.KIND_CRON && cronExpr == null) return null
        if (cronExpr != null && ScheduleCron.validate(cronExpr, afterMillis = triggerAt) != null) {
            return null
        }
        ScheduleAlarmEntry(
            taskId = taskId,
            triggerAt = triggerAt,
            slot = slot,
            title = optString(map, "title"),
            vin = optString(map, "vin"),
            uid = optString(map, "uid"),
            triggerKind = triggerKind,
            time = optString(map, "time"),
            weekdays = weekdays,
            powerSaving = optBoolean(map, "powerSaving", false),
            enabled = true,
            cronExpr = cronExpr,
        )
    }.getOrNull()

    private fun optString(map: ReadableMap, key: String): String =
        runCatching {
            if (map.hasKey(key) && !map.isNull(key)) map.getString(key)?.trim().orEmpty() else ""
        }.getOrDefault("")

    private fun optBoolean(map: ReadableMap, key: String, default: Boolean): Boolean =
        runCatching {
            if (map.hasKey(key) && !map.isNull(key)) map.getBoolean(key) else default
        }.getOrDefault(default)

    private fun syncResultMap(
        scheduled: Int,
        exact: Int,
        inexact: Int,
        failed: Int,
        removed: Int,
    ): WritableMap = Arguments.createMap().apply {
        putInt("scheduled", scheduled)
        putInt("exact", exact)
        putInt("inexact", inexact)
        putInt("failed", failed)
        putInt("removed", removed)
        putBoolean("degraded", inexact > 0)
    }

    private fun notifyResult(posted: Boolean, status: String): WritableMap =
        Arguments.createMap().apply {
            putBoolean("posted", posted)
            putString("status", status)
        }

    companion object {
        private const val TAG = "XPSchedule"
    }
}
