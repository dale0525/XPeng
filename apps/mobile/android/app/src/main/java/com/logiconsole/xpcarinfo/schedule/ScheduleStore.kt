package com.logiconsole.xpcarinfo.schedule

import android.content.Context
import android.content.SharedPreferences
import com.logiconsole.xpcarinfo.net.adbdiscover.MiniJson

/**
 * 定时任务原生持久化（独立 `SharedPreferences("xpeng_schedule")`，对齐 `xpeng_ai` 规范）。
 *
 * 保存：
 * - 多触发器闹钟（`alarms.v2`，`(taskId, triggerId)` 复合键；双读迁移旧 `alarms.v1`，清理旧 once）；
 * - 槽位去重记录（同 taskId + slot + vin (+ triggerId) 保留期内只触发一次）；
 * - 最近执行/超时状态环（不落明文敏感信息）；
 * - 外部触发令牌校验数据（从 JS 的 `xpeng` 偏好 `schedule.externalTrigger` 镜像，不打印日志）。
 */
class ScheduleStore internal constructor(
    private val prefs: KeyValueStorage,
    private val jsPrefs: KeyValueStorage,
) {
    /** 可注入的键值存储抽象：生产走 SharedPreferences.commit()，测试可注入内存实现。 */
    interface KeyValueStorage {
        fun getString(key: String): String?
        fun putString(key: String, value: String): Boolean
        fun remove(key: String): Boolean
    }

    private class SharedPrefsStorage(private val prefs: SharedPreferences) : KeyValueStorage {
        override fun getString(key: String): String? = prefs.getString(key, null)
        override fun putString(key: String, value: String): Boolean =
            prefs.edit().putString(key, value).commit()
        override fun remove(key: String): Boolean = prefs.edit().remove(key).commit()
    }

    private constructor(ctx: Context) : this(
        SharedPrefsStorage((ctx.applicationContext ?: ctx).getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)),
        SharedPrefsStorage((ctx.applicationContext ?: ctx).getSharedPreferences(JS_PREFS_NAME, Context.MODE_PRIVATE)),
    )

    /** 测试/集成可注入 SharedPreferences 兼容实现。 */
    internal constructor(prefs: SharedPreferences) : this(
        SharedPrefsStorage(prefs),
        SharedPrefsStorage(prefs),
    )

    internal constructor(prefs: SharedPreferences, jsPrefs: SharedPreferences) : this(
        SharedPrefsStorage(prefs),
        SharedPrefsStorage(jsPrefs),
    )

    private val lock = Any()

    fun listAlarms(): List<ScheduleAlarmEntry> = synchronized(lock) { readAlarmsLocked() }

    fun getAlarm(taskId: String, triggerId: String? = null): ScheduleAlarmEntry? = synchronized(lock) {
        val alarms = readAlarmsLocked()
        if (triggerId == null) {
            alarms.firstOrNull {
                it.taskId == taskId && it.triggerId == ScheduleAlarmKeys.DEFAULT_TRIGGER_ID
            } ?: alarms.firstOrNull { it.taskId == taskId }
        } else {
            val normalized = ScheduleAlarmKeys.normalizeTriggerId(triggerId)
            alarms.firstOrNull { it.taskId == taskId && it.triggerId == normalized }
        }
    }

    fun upsertAlarm(entry: ScheduleAlarmEntry): ScheduleAlarmEntry = synchronized(lock) {
        require(ScheduleAlarmKeys.isValidLegacyTaskId(entry.taskId)) {
            "taskId must not be empty or use reserved alarms.v2: prefix"
        }
        val normalized = entry.copy(
            triggerId = ScheduleAlarmKeys.normalizeTriggerId(entry.triggerId),
        )
        val list = readAlarmsLocked()
            .filterNot { it.taskId == normalized.taskId && it.triggerId == normalized.triggerId }
            .toMutableList()
        list.add(normalized)
        writeAlarmsLocked(list)
        normalized
    }

    fun removeAlarm(taskId: String, triggerId: String? = null): Boolean = synchronized(lock) {
        val list = readAlarmsLocked()
        val next = if (triggerId == null) {
            list.filterNot { it.taskId == taskId }
        } else {
            val normalized = ScheduleAlarmKeys.normalizeTriggerId(triggerId)
            list.filterNot { it.taskId == taskId && it.triggerId == normalized }
        }
        if (next.size == list.size) {
            false
        } else {
            writeAlarmsLocked(next)
            true
        }
    }

    fun clearAlarms(): Int = synchronized(lock) {
        val count = readAlarmsLocked().size
        prefs.remove(KEY_ALARMS_V2)
        prefs.remove(KEY_ALARMS_V1)
        count
    }

    /** 读取尚未取消系统闹钟的旧 once 任务 id（不消费，供启动恢复/测试观测）。 */
    fun pendingDroppedOnceTaskIds(): List<String> = synchronized(lock) {
        parseStringList(prefs.getString(KEY_PENDING_ONCE_CLEANUP))
    }

    /** 取出并清空待清理的旧 once 任务 id；调用方负责 cancel 其 PendingIntent。 */
    fun consumeDroppedOnceTaskIds(): List<String> = synchronized(lock) {
        val ids = parseStringList(prefs.getString(KEY_PENDING_ONCE_CLEANUP))
        if (ids.isNotEmpty()) prefs.remove(KEY_PENDING_ONCE_CLEANUP)
        ids
    }

    /** 兼容旧调用：第 4 个位置参数为 now。 */
    fun claimSlot(
        taskId: String,
        slot: String,
        vin: String,
        now: Long,
    ): Boolean = claimSlot(taskId, slot, vin, null, now)

    fun claimSlot(
        taskId: String,
        slot: String,
        vin: String,
        triggerId: String? = null,
        now: Long = System.currentTimeMillis(),
    ): Boolean = synchronized(lock) {
        val slots = readSlotsLocked().toMutableMap()
        val keys = compatSlotKeys(taskId, slot, vin, triggerId)
        if (keys.any { ScheduleDedupe.isClaimed(slots, it, now) }) return@synchronized false
        val claimed = ScheduleDedupe.claim(slots, keys.first(), now)
        if (claimed) writeSlotsLocked(slots)
        claimed
    }

    /** 兼容旧调用：第 4 个位置参数为 now。 */
    fun isSlotClaimed(
        taskId: String,
        slot: String,
        vin: String,
        now: Long,
    ): Boolean = isSlotClaimed(taskId, slot, vin, null, now)

    fun isSlotClaimed(
        taskId: String,
        slot: String,
        vin: String,
        triggerId: String? = null,
        now: Long = System.currentTimeMillis(),
    ): Boolean = synchronized(lock) {
        val slots = readSlotsLocked()
        compatSlotKeys(taskId, slot, vin, triggerId).any {
            ScheduleDedupe.isClaimed(slots, it, now)
        }
    }

    /** 旧 3 元组与 default 4 元组双向兼容，避免存量缺省触发器双键分裂。 */
    private fun compatSlotKeys(
        taskId: String,
        slot: String,
        vin: String,
        triggerId: String?,
    ): List<String> {
        val primary = ScheduleDedupe.slotKey(taskId, slot, vin, triggerId)
        val trimmed = triggerId?.trim()?.takeIf { it.isNotEmpty() }
        if (trimmed != null && trimmed != ScheduleAlarmKeys.DEFAULT_TRIGGER_ID) {
            return listOf(primary)
        }
        val legacy = ScheduleDedupe.slotKey(taskId, slot, vin)
        val defaultV2 = ScheduleDedupe.slotKey(taskId, slot, vin, ScheduleAlarmKeys.DEFAULT_TRIGGER_ID)
        return listOf(primary, legacy, defaultV2).distinct()
    }

    fun recordStatus(
        taskId: String,
        status: String,
        slot: String,
        at: Long = System.currentTimeMillis(),
        reason: String? = null,
    ) {
        synchronized(lock) {
            val list = readStatusLocked().toMutableList()
            val entry = LinkedHashMap<String, Any?>()
            entry["taskId"] = taskId
            entry["status"] = status
            entry["slot"] = slot
            entry["at"] = at
            if (!reason.isNullOrBlank()) entry["reason"] = reason
            list.add(entry)
            while (list.size > MAX_STATUS_ENTRIES) list.removeAt(0)
            prefs.putString(KEY_STATUS, MiniJson.stringify(list))
        }
    }

    fun listStatuses(): List<Map<String, Any?>> = synchronized(lock) { readStatusLocked() }

    /** 读取外部触发配置：以 JS 持久化（`xpeng` 偏好 `schedule.externalTrigger`）为准，镜像到本偏好。 */
    fun readTriggerConfig(): TriggerConfig = synchronized(lock) { readTriggerConfigLocked() }

    private fun readTriggerConfigLocked(): TriggerConfig {
        val rawJs = runCatching { jsPrefs.getString(KEY_JS_EXTERNAL_TRIGGER) }.getOrNull()
        val fromJs = parseTriggerConfig(rawJs)
        if (fromJs == null) {
            // JS 侧配置缺失/为空/损坏：fail-closed 清掉旧镜像，绝不回落历史令牌。
            if (prefs.getString(KEY_TRIGGER) != null) {
                prefs.remove(KEY_TRIGGER)
            }
            return TriggerConfig()
        }
        if (prefs.getString(KEY_TRIGGER) != rawJs) {
            prefs.putString(KEY_TRIGGER, rawJs ?: "")
        }
        return fromJs
    }

    /** 通知「待人工确认」深链使用的独立本地确认令牌；与外部触发 token 完全隔离。 */
    fun getOrCreateConfirmToken(): String = synchronized(lock) {
        val cached = prefs.getString(KEY_CONFIRM_TOKEN)?.trim().orEmpty()
        if (TOKEN_REGEX.matches(cached)) return cached
        val generated = ScheduleCrypto.generateToken()
        prefs.putString(KEY_CONFIRM_TOKEN, generated)
        generated
    }

    /** 从 JS 持久化任务列表读取任务信息（`schedule.tasks`，仅取白名单字段）。 */
    fun findTask(taskId: String): ScheduleTaskInfo? {
        val raw = runCatching { jsPrefs.getString(KEY_JS_TASKS) }.getOrNull() ?: return null
        val parsed = runCatching { MiniJson.parse(raw) }.getOrNull() as? List<*> ?: return null
        for (item in parsed) {
            val map = item as? Map<*, *> ?: continue
            val id = map["id"] as? String ?: continue
            if (id != taskId) continue
            return ScheduleTaskInfo(
                taskId = id,
                vin = (map["vin"] as? String)?.trim().orEmpty(),
                uid = (map["uid"] as? String)?.trim().orEmpty(),
                title = (map["title"] as? String)?.trim().orEmpty(),
                enabled = map["enabled"] == true,
            )
        }
        return null
    }

    private fun parseTriggerConfig(raw: String?): TriggerConfig? {
        if (raw.isNullOrBlank()) return null
        val parsed = runCatching { MiniJson.parse(raw) }.getOrNull() as? Map<*, *> ?: return null
        val rawEnabled = parsed["enabled"] == true
        val token = (parsed["token"] as? String)?.trim().orEmpty()
        return TriggerConfig(enabled = rawEnabled && token.isNotEmpty(), token = token)
    }

    /**
     * 双读 `alarms.v2` + 旧 `alarms.v1`：v2 优先、迁移周期任务到 v2、清理旧 once 闹钟。
     * 迁移完成后移除 `alarms.v1`，后续启动只读 v2。
     */
    private fun readAlarmsLocked(): List<ScheduleAlarmEntry> {
        val v2Raw = prefs.getString(KEY_ALARMS_V2)
        val v1Raw = prefs.getString(KEY_ALARMS_V1)
        if (v2Raw == null && v1Raw == null) return emptyList()
        val v2 = parseAlarms(v2Raw)
        val v1 = parseAlarms(v1Raw)
        val migration = ScheduleAlarmMigration.migrate(v1, v2)
        val canonical = encodeAlarms(migration.alarms)
        if (v1Raw != null || v2Raw != canonical) {
            val v2Ready = v2Raw == canonical || prefs.putString(KEY_ALARMS_V2, canonical)
            val droppedReady = if (migration.droppedOnceTaskIds.isNotEmpty()) {
                persistDroppedOnceLocked(migration.droppedOnceTaskIds)
            } else {
                true
            }
            // 原子性门禁：v2 与待清理列表都成功落盘后才删除 v1；写失败保留 v1 绝不丢数据。
            if (v2Ready && droppedReady && v1Raw != null) {
                prefs.remove(KEY_ALARMS_V1)
            }
        }
        return migration.alarms
    }

    private fun persistDroppedOnceLocked(taskIds: List<String>): Boolean {
        val existing = parseStringList(prefs.getString(KEY_PENDING_ONCE_CLEANUP))
        val merged = (existing + taskIds).filter { it.isNotEmpty() }.distinct()
        if (merged.isEmpty()) return true
        return prefs.putString(KEY_PENDING_ONCE_CLEANUP, MiniJson.stringify(merged))
    }

    private fun parseStringList(raw: String?): List<String> {
        if (raw == null) return emptyList()
        val parsed = runCatching { MiniJson.parse(raw) }.getOrNull() as? List<*> ?: return emptyList()
        return parsed.mapNotNull { (it as? String)?.trim()?.takeIf { value -> value.isNotEmpty() } }
    }

    private fun parseAlarms(raw: String?): List<ScheduleAlarmEntry> {
        if (raw == null) return emptyList()
        val parsed = runCatching { MiniJson.parse(raw) }.getOrNull() as? List<*> ?: return emptyList()
        val out = ArrayList<ScheduleAlarmEntry>()
        for (item in parsed) {
            val map = item as? Map<*, *> ?: continue
            val taskId = (map["taskId"] as? String)?.trim().orEmpty()
            val slot = (map["slot"] as? String)?.trim().orEmpty()
            val triggerAt = asLong(map["triggerAt"]) ?: continue
            if (taskId.isEmpty() || slot.isEmpty() || triggerAt <= 0L) continue
            val weekdays = (map["weekdays"] as? List<*>)
                ?.mapNotNull { asInt(it) }
                ?.filter { it in 0..6 }
                ?: emptyList()
            out.add(
                ScheduleAlarmEntry(
                    taskId = taskId,
                    triggerAt = triggerAt,
                    slot = slot,
                    title = (map["title"] as? String).orEmpty(),
                    vin = (map["vin"] as? String).orEmpty(),
                    uid = (map["uid"] as? String).orEmpty(),
                    triggerKind = ScheduleTime.normalizeKind(map["triggerKind"] as? String),
                    time = (map["time"] as? String).orEmpty(),
                    weekdays = weekdays,
                    powerSaving = map["powerSaving"] == true,
                    enabled = map["enabled"] != false,
                    cronExpr = (map["cronExpr"] as? String)?.trim()?.takeIf { it.isNotEmpty() },
                    triggerId = ScheduleAlarmKeys.normalizeTriggerId(map["triggerId"] as? String),
                ),
            )
        }
        return out
    }

    private fun encodeAlarms(list: List<ScheduleAlarmEntry>): String {
        val encoded = ArrayList<Map<String, Any?>>(list.size)
        for (entry in list) {
            val map = LinkedHashMap<String, Any?>()
            map["taskId"] = entry.taskId
            map["triggerId"] = ScheduleAlarmKeys.normalizeTriggerId(entry.triggerId)
            map["triggerAt"] = entry.triggerAt
            map["slot"] = entry.slot
            map["title"] = entry.title
            map["vin"] = entry.vin
            map["uid"] = entry.uid
            map["triggerKind"] = entry.triggerKind
            map["time"] = entry.time
            map["weekdays"] = entry.weekdays
            map["powerSaving"] = entry.powerSaving
            map["enabled"] = entry.enabled
            entry.cronExpr?.let { map["cronExpr"] = it }
            encoded.add(map)
        }
        return MiniJson.stringify(encoded)
    }

    private fun writeAlarmsLocked(list: List<ScheduleAlarmEntry>) {
        prefs.putString(KEY_ALARMS_V2, encodeAlarms(list))
    }

    private fun readSlotsLocked(): Map<String, Long> {
        val raw = prefs.getString(KEY_SLOTS) ?: return emptyMap()
        val parsed = runCatching { MiniJson.parse(raw) }.getOrNull() as? Map<*, *> ?: return emptyMap()
        val out = LinkedHashMap<String, Long>()
        for ((key, value) in parsed) {
            val name = key as? String ?: continue
            val claimedAt = asLong(value) ?: continue
            out[name] = claimedAt
        }
        return out
    }

    private fun writeSlotsLocked(slots: Map<String, Long>) {
        prefs.putString(KEY_SLOTS, MiniJson.stringify(slots))
    }

    private fun readStatusLocked(): List<Map<String, Any?>> {
        val raw = prefs.getString(KEY_STATUS) ?: return emptyList()
        val parsed = runCatching { MiniJson.parse(raw) }.getOrNull() as? List<*> ?: return emptyList()
        val out = ArrayList<Map<String, Any?>>()
        for (item in parsed) {
            val map = item as? Map<*, *> ?: continue
            val normalized = LinkedHashMap<String, Any?>()
            for ((key, value) in map) {
                val name = key as? String ?: continue
                normalized[name] = when (value) {
                    is MiniJson.JsonNumber -> asLong(value) ?: value.raw
                    else -> value
                }
            }
            out.add(normalized)
        }
        return out
    }

    private fun asLong(value: Any?): Long? = when (value) {
        is Long -> value
        is Int -> value.toLong()
        is Double -> if (value.isFinite()) value.toLong() else null
        is MiniJson.JsonNumber -> value.raw.toLongOrNull() ?: value.raw.toDoubleOrNull()?.toLong()
        is String -> value.trim().toLongOrNull()
        else -> null
    }

    private fun asInt(value: Any?): Int? = asLong(value)?.toInt()

    companion object {
        const val PREFS_NAME = "xpeng_schedule"
        const val JS_PREFS_NAME = "xpeng"
        const val KEY_ALARMS_V2 = "alarms.v2"
        const val KEY_ALARMS_V1 = "alarms.v1"
        const val KEY_PENDING_ONCE_CLEANUP = "alarms.once.cleanup"
        /** 兼容别名：新写入一律落 `alarms.v2`。 */
        const val KEY_ALARMS = KEY_ALARMS_V2
        const val KEY_SLOTS = "slots.v1"
        const val KEY_STATUS = "status.v1"
        const val KEY_TRIGGER = "trigger.v1"
        const val KEY_CONFIRM_TOKEN = "confirmToken.v1"
        const val KEY_JS_TASKS = "schedule.tasks"
        const val KEY_JS_EXTERNAL_TRIGGER = "schedule.externalTrigger"
        private const val MAX_STATUS_ENTRIES = 32
        private val TOKEN_REGEX = Regex("^[0-9a-f]{32}$")

        @Volatile
        private var instance: ScheduleStore? = null

        fun get(ctx: Context): ScheduleStore {
            val existing = instance
            if (existing != null) return existing
            return synchronized(this) {
                instance ?: ScheduleStore(ctx).also { instance = it }
            }
        }

        /** 测试专用：注入内存键值存储，返回新实例（不修改全局单例）。 */
        internal fun createForTest(
            prefs: KeyValueStorage,
            jsPrefs: KeyValueStorage = prefs,
        ): ScheduleStore = ScheduleStore(prefs, jsPrefs)
    }
}
