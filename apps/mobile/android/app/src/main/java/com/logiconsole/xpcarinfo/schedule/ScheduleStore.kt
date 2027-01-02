package com.logiconsole.xpcarinfo.schedule

import android.content.Context
import android.content.SharedPreferences
import com.logiconsole.xpcarinfo.net.adbdiscover.MiniJson

/**
 * 定时任务原生持久化（独立 `SharedPreferences("xpeng_schedule")`，对齐 `xpeng_ai` 规范）。
 *
 * 保存：
 * - 任务调度快照（`BOOT_COMPLETED` 与 `ScheduleAlarmReceiver` 读取）；
 * - 槽位去重记录（同 taskId + slot + vin 保留期内只触发一次）；
 * - 最近执行/超时状态环（不落明文敏感信息）；
 * - 外部触发令牌校验数据（从 JS 的 `xpeng` 偏好 `schedule.externalTrigger` 镜像，不打印日志）。
 */
class ScheduleStore private constructor(ctx: Context) {
    private val appCtx = ctx.applicationContext ?: ctx
    private val prefs: SharedPreferences = appCtx.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
    private val jsPrefs: SharedPreferences = appCtx.getSharedPreferences(JS_PREFS_NAME, Context.MODE_PRIVATE)
    private val lock = Any()

    fun listAlarms(): List<ScheduleAlarmEntry> = synchronized(lock) { readAlarmsLocked() }

    fun getAlarm(taskId: String): ScheduleAlarmEntry? = synchronized(lock) {
        readAlarmsLocked().firstOrNull { it.taskId == taskId }
    }

    fun upsertAlarm(entry: ScheduleAlarmEntry): ScheduleAlarmEntry = synchronized(lock) {
        val list = readAlarmsLocked().filterNot { it.taskId == entry.taskId }.toMutableList()
        list.add(entry)
        writeAlarmsLocked(list)
        entry
    }

    fun removeAlarm(taskId: String): Boolean = synchronized(lock) {
        val list = readAlarmsLocked()
        val next = list.filterNot { it.taskId == taskId }
        if (next.size == list.size) {
            false
        } else {
            writeAlarmsLocked(next)
            true
        }
    }

    fun clearAlarms(): Int = synchronized(lock) {
        val count = readAlarmsLocked().size
        prefs.edit().remove(KEY_ALARMS).commit()
        count
    }

    fun claimSlot(
        taskId: String,
        slot: String,
        vin: String,
        now: Long = System.currentTimeMillis(),
    ): Boolean = synchronized(lock) {
        val slots = readSlotsLocked().toMutableMap()
        val key = ScheduleDedupe.slotKey(taskId, slot, vin)
        val claimed = ScheduleDedupe.claim(slots, key, now)
        if (claimed) writeSlotsLocked(slots)
        claimed
    }

    fun isSlotClaimed(
        taskId: String,
        slot: String,
        vin: String,
        now: Long = System.currentTimeMillis(),
    ): Boolean = synchronized(lock) {
        val slots = readSlotsLocked()
        ScheduleDedupe.isClaimed(slots, ScheduleDedupe.slotKey(taskId, slot, vin), now)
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
            prefs.edit().putString(KEY_STATUS, MiniJson.stringify(list)).commit()
        }
    }

    fun listStatuses(): List<Map<String, Any?>> = synchronized(lock) { readStatusLocked() }

    /** 读取外部触发配置：以 JS 持久化（`xpeng` 偏好 `schedule.externalTrigger`）为准，镜像到本偏好。 */
    fun readTriggerConfig(): TriggerConfig = synchronized(lock) { readTriggerConfigLocked() }

    private fun readTriggerConfigLocked(): TriggerConfig {
        val rawJs = runCatching { jsPrefs.getString(KEY_JS_EXTERNAL_TRIGGER, null) }.getOrNull()
        val fromJs = parseTriggerConfig(rawJs)
        if (fromJs == null) {
            // JS 侧配置缺失/为空/损坏：fail-closed 清掉旧镜像，绝不回落历史令牌。
            if (prefs.getString(KEY_TRIGGER, null) != null) {
                prefs.edit().remove(KEY_TRIGGER).commit()
            }
            return TriggerConfig()
        }
        if (prefs.getString(KEY_TRIGGER, null) != rawJs) {
            prefs.edit().putString(KEY_TRIGGER, rawJs).commit()
        }
        return fromJs
    }

    /** 通知「待人工确认」深链使用的独立本地确认令牌；与外部触发 token 完全隔离。 */
    fun getOrCreateConfirmToken(): String = synchronized(lock) {
        val cached = prefs.getString(KEY_CONFIRM_TOKEN, null)?.trim().orEmpty()
        if (TOKEN_REGEX.matches(cached)) return cached
        val generated = ScheduleCrypto.generateToken()
        prefs.edit().putString(KEY_CONFIRM_TOKEN, generated).commit()
        generated
    }

    /** 从 JS 持久化任务列表读取任务信息（`schedule.tasks`，仅取白名单字段）。 */
    fun findTask(taskId: String): ScheduleTaskInfo? {
        val raw = runCatching { jsPrefs.getString(KEY_JS_TASKS, null) }.getOrNull() ?: return null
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

    private fun readAlarmsLocked(): List<ScheduleAlarmEntry> {
        val raw = prefs.getString(KEY_ALARMS, null) ?: return emptyList()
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
                ),
            )
        }
        return out
    }

    private fun writeAlarmsLocked(list: List<ScheduleAlarmEntry>) {
        val encoded = ArrayList<Map<String, Any?>>(list.size)
        for (entry in list) {
            val map = LinkedHashMap<String, Any?>()
            map["taskId"] = entry.taskId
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
        prefs.edit().putString(KEY_ALARMS, MiniJson.stringify(encoded)).commit()
    }

    private fun readSlotsLocked(): Map<String, Long> {
        val raw = prefs.getString(KEY_SLOTS, null) ?: return emptyMap()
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
        prefs.edit().putString(KEY_SLOTS, MiniJson.stringify(slots)).commit()
    }

    private fun readStatusLocked(): List<Map<String, Any?>> {
        val raw = prefs.getString(KEY_STATUS, null) ?: return emptyList()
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
        const val KEY_ALARMS = "alarms.v1"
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
    }
}
