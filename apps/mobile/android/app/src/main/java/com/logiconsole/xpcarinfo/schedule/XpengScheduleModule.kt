package com.logiconsole.xpcarinfo.schedule

import android.content.Context
import android.util.Log
import com.facebook.react.bridge.Arguments
import com.facebook.react.bridge.Promise
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.bridge.ReactContextBaseJavaModule
import com.facebook.react.bridge.ReactMethod
import com.facebook.react.bridge.ReadableArray
import com.facebook.react.bridge.ReadableMap
import com.facebook.react.bridge.WritableArray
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
                val composite = ScheduleAlarmKeys.compositeKey(entry.taskId, entry.triggerId)
                val explicitTriggerId = map != null &&
                    runCatching {
                        map.hasKey("triggerId") &&
                            !map.isNull("triggerId") &&
                            optString(map, "triggerId").isNotEmpty()
                    }.getOrDefault(false)
                if (!entry.enabled) {
                    val didRemove = cancelBeforeRemove(
                        taskId = entry.taskId,
                        triggerId = entry.triggerId,
                        explicitTriggerId = explicitTriggerId,
                        cancelOne = { id -> ScheduleAlarmScheduler.cancel(appCtx, entry.taskId, id) },
                        cancelAll = { ScheduleAlarmScheduler.cancel(appCtx, entry.taskId) },
                        removeOne = { id -> store.removeAlarm(entry.taskId, id) },
                        removeAll = { store.removeAlarm(entry.taskId) },
                    )
                    if (didRemove) removed += 1
                    handledRemovals.add(composite)
                    continue
                }
                // 双保险：once 已停用，不写入也不排程，先取消系统闹钟再删存储。
                if (ScheduleTime.normalizeKind(entry.triggerKind) == ScheduleTime.KIND_ONCE) {
                    val didRemove = cancelBeforeRemove(
                        taskId = entry.taskId,
                        triggerId = entry.triggerId,
                        explicitTriggerId = explicitTriggerId,
                        cancelOne = { id -> ScheduleAlarmScheduler.cancel(appCtx, entry.taskId, id) },
                        cancelAll = { ScheduleAlarmScheduler.cancel(appCtx, entry.taskId) },
                        removeOne = { id -> store.removeAlarm(entry.taskId, id) },
                        removeAll = { store.removeAlarm(entry.taskId) },
                    )
                    if (didRemove) removed += 1
                    handledRemovals.add(composite)
                    continue
                }
                desired.add(composite)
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
                val composite = ScheduleAlarmKeys.compositeKey(existing.taskId, existing.triggerId)
                if (desired.contains(composite) || handledRemovals.contains(composite)) {
                    continue
                }
                ScheduleAlarmScheduler.cancel(appCtx, existing.taskId, existing.triggerId)
                if (store.removeAlarm(existing.taskId, existing.triggerId)) removed += 1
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
            val explicitTriggerId = runCatching {
                alarm.hasKey("triggerId") &&
                    !alarm.isNull("triggerId") &&
                    optString(alarm, "triggerId").isNotEmpty()
            }.getOrDefault(false)
            if (!entry.enabled) {
                val didRemove = cancelBeforeRemove(
                    taskId = entry.taskId,
                    triggerId = entry.triggerId,
                    explicitTriggerId = explicitTriggerId,
                    cancelOne = { id -> ScheduleAlarmScheduler.cancel(appCtx, entry.taskId, id) },
                    cancelAll = { ScheduleAlarmScheduler.cancel(appCtx, entry.taskId) },
                    removeOne = { id -> store.removeAlarm(entry.taskId, id) },
                    removeAll = { store.removeAlarm(entry.taskId) },
                )
                val removed = if (didRemove) 1 else 0
                promise.resolve(syncResultMap(0, 0, 0, 0, removed))
                return
            }
            // 双保险：once 已停用，不写入也不排程，先取消系统闹钟再删存储。
            if (ScheduleTime.normalizeKind(entry.triggerKind) == ScheduleTime.KIND_ONCE) {
                val didRemove = cancelBeforeRemove(
                    taskId = entry.taskId,
                    triggerId = entry.triggerId,
                    explicitTriggerId = explicitTriggerId,
                    cancelOne = { id -> ScheduleAlarmScheduler.cancel(appCtx, entry.taskId, id) },
                    cancelAll = { ScheduleAlarmScheduler.cancel(appCtx, entry.taskId) },
                    removeOne = { id -> store.removeAlarm(entry.taskId, id) },
                    removeAll = { store.removeAlarm(entry.taskId) },
                )
                val removed = if (didRemove) 1 else 0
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
            val store = ScheduleStore.get(appCtx)
            // 先取消全部 triggerId 的系统 PendingIntent，再从存储删除，避免非 default 触发器泄漏。
            val removed = cancelBeforeRemove(
                taskId = id,
                triggerId = ScheduleAlarmKeys.DEFAULT_TRIGGER_ID,
                explicitTriggerId = false,
                cancelOne = { trigger -> ScheduleAlarmScheduler.cancel(appCtx, id, trigger) },
                cancelAll = { ScheduleAlarmScheduler.cancel(appCtx, id) },
                removeOne = { trigger -> store.removeAlarm(id, trigger) },
                removeAll = { store.removeAlarm(id) },
            )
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
            val droppedOnce = runCatching { store.consumeDroppedOnceTaskIds() }.getOrDefault(emptyList())
            for (taskId in droppedOnce) {
                ScheduleAlarmScheduler.cancel(appCtx, taskId)
            }
            val alarms = store.listAlarms()
            for (entry in alarms) {
                ScheduleAlarmScheduler.cancel(appCtx, entry.taskId, entry.triggerId)
            }
            promise.resolve(store.clearAlarms())
        } catch (e: Exception) {
            promise.reject("E_SCHEDULE_CANCEL_ALL", e.message ?: e.javaClass.simpleName, e)
        }
    }

    /** Wave 2 预埋：BLE 自动化事件转发至 [BleAutomationHandler]（参数与 native-schedule.ts 对齐）。 */
    @ReactMethod
    fun reportBleEvent(event: ReadableMap?, promise: Promise) {
        try {
            if (event == null) {
                promise.resolve(false)
                return
            }
            val type = optString(event, "event")
            if (type !in BLE_AUTOMATION_EVENT_TYPES) {
                promise.resolve(false)
                return
            }
            val payload = LinkedHashMap<String, Any?>()
            val hash = runCatching { event.toHashMap() }.getOrNull() ?: emptyMap()
            for ((key, value) in hash) {
                val name = key as? String ?: continue
                payload[name] = normalizeJsValue(value)
            }
            promise.resolve(BleAutomationHandler.handle(type, payload))
        } catch (e: Exception) {
            promise.reject("E_SCHEDULE_BLE_EVENT", e.message ?: e.javaClass.simpleName, e)
        }
    }

    /** Wave 2 预埋：低频轮询调度转发至 [PollingAutomationHandler]。 */
    @ReactMethod
    fun schedulePoll(input: ReadableMap?, promise: Promise) {
        try {
            if (input == null) {
                promise.resolve(false)
                return
            }
            val taskId = optString(input, "taskId")
            val interval = optFiniteInt(input, "intervalMinutes")
            if (taskId.isEmpty() || interval == null || interval !in POLL_INTERVAL_MINUTES) {
                promise.resolve(false)
                return
            }
            val triggerId = optString(input, "triggerId").takeIf { it.isNotEmpty() }
            val fields = optStringList(input, "fields")
            promise.resolve(
                PollingAutomationHandler.schedulePoll(taskId, triggerId, interval, fields),
            )
        } catch (e: Exception) {
            promise.reject("E_SCHEDULE_POLL", e.message ?: e.javaClass.simpleName, e)
        }
    }

    @ReactMethod
    fun cancelPoll(taskId: String?, promise: Promise) {
        try {
            val id = taskId?.trim()?.takeIf { it.isNotEmpty() }
            promise.resolve(PollingAutomationHandler.cancelPoll(id))
        } catch (e: Exception) {
            promise.reject("E_SCHEDULE_POLL", e.message ?: e.javaClass.simpleName, e)
        }
    }

    @ReactMethod
    fun getPollStatus(promise: Promise) {
        try {
            promise.resolve(writableMapOf(PollingAutomationHandler.getPollStatus()))
        } catch (e: Exception) {
            promise.reject("E_SCHEDULE_POLL", e.message ?: e.javaClass.simpleName, e)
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

    // ── eventHistory.v1：原生 AutomationEventHistoryStore 是唯一同步写者 ──

    @ReactMethod
    fun appendEventHistory(entry: ReadableMap?, promise: Promise) {
        try {
            if (entry == null) {
                promise.resolve(false)
                return
            }
            val parsed = parseEventHistoryEntry(entry)
            if (parsed == null) {
                promise.resolve(false)
                return
            }
            promise.resolve(eventHistoryStore(appCtx()).append(parsed))
        } catch (e: Exception) {
            promise.reject("E_SCHEDULE_EVENT_HISTORY_APPEND", e.message ?: e.javaClass.simpleName, e)
        }
    }

    @ReactMethod
    fun listEventHistory(query: ReadableMap?, promise: Promise) {
        try {
            val parsed = if (query == null) AutomationEventHistoryStore.Query() else parseEventHistoryQuery(query)
            val page = eventHistoryStore(appCtx()).list(parsed)
            val out = Arguments.createMap().apply {
                putString("schemaVersion", page.schemaVersion)
                putArray("entries", eventHistoryEntriesArray(page.entries))
                val next = page.nextCursor
                if (next != null) putMap("nextCursor", eventHistoryCursorMap(next))
                else putNull("nextCursor")
            }
            promise.resolve(out)
        } catch (e: Exception) {
            promise.reject("E_SCHEDULE_EVENT_HISTORY_LIST", e.message ?: e.javaClass.simpleName, e)
        }
    }

    @ReactMethod
    fun readEventHistory(eventId: String?, promise: Promise) {
        try {
            val id = eventId?.trim().orEmpty()
            if (id.isEmpty()) {
                promise.resolve(null)
                return
            }
            val entry = eventHistoryStore(appCtx()).read(id)
            promise.resolve(entry?.let { eventHistoryEntryMap(it) })
        } catch (e: Exception) {
            promise.reject("E_SCHEDULE_EVENT_HISTORY_READ", e.message ?: e.javaClass.simpleName, e)
        }
    }

    @ReactMethod
    fun getEventHistoryCursor(promise: Promise) {
        try {
            val cursor = eventHistoryStore(appCtx()).getCursor()
            promise.resolve(cursor?.let { eventHistoryCursorMap(it) })
        } catch (e: Exception) {
            promise.reject("E_SCHEDULE_EVENT_HISTORY_CURSOR", e.message ?: e.javaClass.simpleName, e)
        }
    }

    @ReactMethod
    fun setEventHistoryCursor(cursor: ReadableMap?, promise: Promise) {
        try {
            if (cursor == null) {
                promise.resolve(eventHistoryStore(appCtx()).setCursor(null))
                return
            }
            val parsed = parseEventHistoryCursor(cursor)
            if (parsed == null) {
                promise.resolve(false)
                return
            }
            promise.resolve(eventHistoryStore(appCtx()).setCursor(parsed))
        } catch (e: Exception) {
            promise.reject("E_SCHEDULE_EVENT_HISTORY_CURSOR", e.message ?: e.javaClass.simpleName, e)
        }
    }

    @ReactMethod
    fun clearEventHistory(promise: Promise) {
        try {
            promise.resolve(eventHistoryStore(appCtx()).clear())
        } catch (e: Exception) {
            promise.reject("E_SCHEDULE_EVENT_HISTORY_CLEAR", e.message ?: e.javaClass.simpleName, e)
        }
    }

    /** 同步 CSPRNG：32 位 hex 安全随机 token（基于 `java.security.SecureRandom`）。 */
    @ReactMethod(isBlockingSynchronousMethod = true)
    fun generateSecureToken(): String = ScheduleCrypto.generateToken()

    /** 同步 CSPRNG：返回 `byteLength` 字节的 hex 字符串（供 JS 封装为 Uint8Array）。 */
    @ReactMethod(isBlockingSynchronousMethod = true)
    fun randomBytesHex(byteLength: Double): String {
        require(byteLength.isFinite() && byteLength > 0.0 && byteLength <= 1024.0) {
            "byteLength out of range"
        }
        val length = byteLength.toInt()
        require(length.toDouble() == byteLength) { "byteLength out of range" }
        return ScheduleCrypto.randomBytesHex(length)
    }

    private fun parseAlarm(map: ReadableMap): ScheduleAlarmEntry? = runCatching {
        val taskId = optString(map, "taskId")
        if (!ScheduleAlarmKeys.isValidLegacyTaskId(taskId)) return null
        val triggerId = ScheduleAlarmKeys.normalizeTriggerId(optString(map, "triggerId"))
        val enabled = optBoolean(map, "enabled", true)
        if (!enabled) {
            // 禁用项仅需 taskId 即可移除/取消，不强制要求 slot/triggerAt。
            return ScheduleAlarmEntry(
                taskId = taskId,
                triggerId = triggerId,
                triggerAt = 0L,
                slot = "",
                enabled = false,
            )
        }
        val slot = optString(map, "slot")
        val triggerAt = optFiniteLong(map, "triggerAt") ?: 0L
        if (slot.isEmpty() || triggerAt <= 0L) return null
        val weekdays = ArrayList<Int>()
        runCatching {
            if (map.hasKey("weekdays") && !map.isNull("weekdays")) {
                val arr = map.getArray("weekdays") ?: return@runCatching
                for (i in 0 until arr.size()) {
                    runCatching {
                        if (!arr.isNull(i)) {
                            val raw = arr.getDouble(i)
                            if (raw.isFinite() && raw == raw.toInt().toDouble()) {
                                val value = raw.toInt()
                                if (value in 0..6) weekdays.add(value)
                            }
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
            triggerId = triggerId,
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

    private fun optStringList(map: ReadableMap, key: String): List<String> {
        val arr = runCatching {
            if (map.hasKey(key) && !map.isNull(key)) map.getArray(key) else null
        }.getOrNull() ?: return emptyList()
        val out = ArrayList<String>()
        for (i in 0 until arr.size()) {
            runCatching {
                if (!arr.isNull(i)) {
                    val item = arr.getString(i)?.trim().orEmpty()
                    if (item.isNotEmpty()) out.add(item)
                }
            }
        }
        return out
    }

    private fun appCtx(): Context = ctx.applicationContext ?: ctx

    private fun eventHistoryStore(ctx: Context): AutomationEventHistoryStore =
        AutomationEventHistoryStore.get(ctx)

    private fun parseEventHistoryEntry(map: ReadableMap): AutomationEventHistoryStore.Entry? {
        if (map.hasKey("schemaVersion") && !map.isNull("schemaVersion")) {
            if (optString(map, "schemaVersion") != AutomationEventHistoryStore.SCHEMA) return null
        }
        val eventId = optString(map, "eventId")
        val source = optString(map, "source")
        val type = optString(map, "type")
        val occurredAt = optFiniteLong(map, "occurredAt") ?: return null
        if (eventId.isEmpty() || source.isEmpty() || type.isEmpty() || occurredAt < 0L) return null
        val payload = LinkedHashMap<String, Any?>()
        val rawPayload = runCatching { map.getMap("payload") }.getOrNull()
        if (rawPayload != null) {
            val hash = runCatching { rawPayload.toHashMap() }.getOrNull() ?: emptyMap()
            for ((key, value) in hash) {
                val name = key as? String ?: continue
                payload[name] = normalizeJsValue(value)
            }
        }
        return AutomationEventHistoryStore.Entry(
            eventId = eventId,
            source = source,
            type = type,
            occurredAt = occurredAt,
            payload = payload,
        )
    }

    private fun parseEventHistoryCursor(map: ReadableMap): AutomationEventHistoryStore.Cursor? {
        val occurredAt = optFiniteLong(map, "occurredAt") ?: return null
        val eventId = optString(map, "eventId")
        if (occurredAt < 0L || eventId.isEmpty()) return null
        return AutomationEventHistoryStore.Cursor(occurredAt = occurredAt, eventId = eventId)
    }

    private fun parseEventHistoryQuery(map: ReadableMap): AutomationEventHistoryStore.Query {
        val cursor = runCatching {
            if (map.hasKey("cursor") && !map.isNull("cursor")) {
                map.getMap("cursor")?.let { parseEventHistoryCursor(it) }
            } else {
                null
            }
        }.getOrNull()
        val rawLimit = optFiniteInt(map, "limit")
        val limit = rawLimit?.takeIf { it > 0 }
        val source = optString(map, "source").takeIf { it.isNotEmpty() }
        val type = optString(map, "type").takeIf { it.isNotEmpty() }
        val since = optFiniteLong(map, "since")
        val until = optFiniteLong(map, "until")
        return AutomationEventHistoryStore.Query(
            cursor = cursor,
            limit = limit,
            source = source,
            type = type,
            since = since,
            until = until,
        )
    }

    private fun optFiniteLong(map: ReadableMap, key: String): Long? = runCatching {
        if (!map.hasKey(key) || map.isNull(key)) return@runCatching null
        val value = map.getDouble(key)
        if (!value.isFinite()) return@runCatching null
        if (value < Long.MIN_VALUE.toDouble() || value > Long.MAX_VALUE.toDouble()) {
            return@runCatching null
        }
        value.toLong()
    }.getOrNull()

    private fun optFiniteInt(map: ReadableMap, key: String): Int? = runCatching {
        if (!map.hasKey(key) || map.isNull(key)) return@runCatching null
        val value = map.getDouble(key)
        if (!value.isFinite()) return@runCatching null
        if (value < Int.MIN_VALUE.toDouble() || value > Int.MAX_VALUE.toDouble()) {
            return@runCatching null
        }
        value.toInt()
    }.getOrNull()

    private fun normalizeJsValue(value: Any?): Any? = when (value) {
        null, is Boolean, is String -> value
        is Int -> value.toLong()
        is Long -> value
        is Double -> if (value.isFinite()) value else null
        is Float -> if (value.isFinite()) value.toDouble() else null
        is Number -> value.toDouble().takeIf { it.isFinite() }
        is Map<*, *> -> {
            val out = LinkedHashMap<String, Any?>()
            for ((key, item) in value) {
                val name = key as? String ?: continue
                out[name] = normalizeJsValue(item)
            }
            out
        }
        is List<*> -> value.map { normalizeJsValue(it) }
        else -> value.toString()
    }

    private fun eventHistoryEntryMap(entry: AutomationEventHistoryStore.Entry): WritableMap =
        Arguments.createMap().apply {
            putString("schemaVersion", entry.schemaVersion)
            putString("eventId", entry.eventId)
            putString("source", entry.source)
            putString("type", entry.type)
            putDouble("occurredAt", entry.occurredAt.toDouble())
            putMap("payload", writableMapOf(entry.payload))
        }

    private fun eventHistoryCursorMap(cursor: AutomationEventHistoryStore.Cursor): WritableMap =
        Arguments.createMap().apply {
            putDouble("occurredAt", cursor.occurredAt.toDouble())
            putString("eventId", cursor.eventId)
        }

    private fun eventHistoryEntriesArray(entries: List<AutomationEventHistoryStore.Entry>): WritableArray =
        Arguments.createArray().apply {
            for (entry in entries) pushMap(eventHistoryEntryMap(entry))
        }

    private fun writableMapOf(map: Map<String, Any?>): WritableMap =
        Arguments.createMap().apply {
            for ((key, value) in map) putWritableValue(this, key, value)
        }

    private fun putWritableValue(target: WritableMap, key: String, value: Any?) {
        when (value) {
            null -> target.putNull(key)
            is Boolean -> target.putBoolean(key, value)
            is Int -> target.putInt(key, value)
            is Long -> target.putDouble(key, value.toDouble())
            is Double -> if (value.isFinite()) target.putDouble(key, value) else target.putNull(key)
            is Float ->
                if (value.isFinite()) target.putDouble(key, value.toDouble()) else target.putNull(key)
            is Number -> {
                val number = value.toDouble()
                if (number.isFinite()) target.putDouble(key, number) else target.putNull(key)
            }
            is String -> target.putString(key, value)
            is Map<*, *> -> {
                val nested = LinkedHashMap<String, Any?>()
                for ((k, v) in value) {
                    val name = k as? String ?: continue
                    nested[name] = v
                }
                target.putMap(key, writableMapOf(nested))
            }
            is List<*> -> target.putArray(key, writableArrayOf(value))
            else -> target.putString(key, value.toString())
        }
    }

    private fun writableArrayOf(values: List<*>): WritableArray =
        Arguments.createArray().apply {
            for (item in values) pushWritableValue(this, item)
        }

    private fun pushWritableValue(target: WritableArray, value: Any?) {
        when (value) {
            null -> target.pushNull()
            is Boolean -> target.pushBoolean(value)
            is Int -> target.pushInt(value)
            is Long -> target.pushDouble(value.toDouble())
            is Double -> if (value.isFinite()) target.pushDouble(value) else target.pushNull()
            is Float -> if (value.isFinite()) target.pushDouble(value.toDouble()) else target.pushNull()
            is Number -> {
                val number = value.toDouble()
                if (number.isFinite()) target.pushDouble(number) else target.pushNull()
            }
            is String -> target.pushString(value)
            is Map<*, *> -> {
                val nested = LinkedHashMap<String, Any?>()
                for ((k, v) in value) {
                    val name = k as? String ?: continue
                    nested[name] = v
                }
                target.pushMap(writableMapOf(nested))
            }
            is List<*> -> target.pushArray(writableArrayOf(value))
            else -> target.pushString(value.toString())
        }
    }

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
        private val BLE_AUTOMATION_EVENT_TYPES = setOf(
            "connected",
            "disconnected",
            "near",
            "leave",
            "auto_unlock",
            "auto_lock",
            "unlock",
            "lock",
        )
        private val POLL_INTERVAL_MINUTES = setOf(15, 30, 60)

        /** 先取消系统 PendingIntent 再删存储；供多触发器取消路径与单测复用。 */
        internal fun cancelBeforeRemove(
            taskId: String,
            triggerId: String,
            explicitTriggerId: Boolean,
            cancelOne: (String) -> Unit,
            cancelAll: () -> Unit,
            removeOne: (String) -> Boolean,
            removeAll: () -> Boolean,
        ): Boolean {
            if (explicitTriggerId) {
                cancelOne(triggerId)
                return removeOne(triggerId)
            }
            cancelAll()
            return removeAll()
        }
    }
}
