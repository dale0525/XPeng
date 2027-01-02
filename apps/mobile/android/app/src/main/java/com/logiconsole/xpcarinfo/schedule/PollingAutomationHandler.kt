package com.logiconsole.xpcarinfo.schedule

import android.app.AlarmManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.util.Log
import com.logiconsole.xpcarinfo.net.adbdiscover.MiniJson

/** 单个任务/触发器的低频轮询状态（按 taskId + triggerId 唯一）。 */
internal data class PollTaskState(
    val taskId: String,
    val triggerId: String? = null,
    val intervalMinutes: Int = PollingAutomationHandler.DEFAULT_INTERVAL_MINUTES,
    val fields: List<String> = emptyList(),
    val nextPollAt: Long = 0L,
)

/** 低频轮询持久化状态：任务表、最近一次轮询时间与下一次单闹钟时间。 */
internal data class PollState(
    val tasks: List<PollTaskState> = emptyList(),
    val lastPolledAt: Long? = null,
    val nextPollAt: Long? = null,
)

/** 从 JS `schedule.tasks` 读取的任务元信息（用于分发 payload 归因）。 */
internal data class PollTaskMeta(
    val taskId: String,
    val vin: String = "",
    val uid: String = "",
)

/** 纯 JVM 可测：轮询状态 JSON 编解码与字段/键白名单收敛。 */
internal object PollStateCodec {
    fun encode(state: PollState): String {
        val tasks = state.tasks.map { task ->
            linkedMapOf<String, Any?>(
                "taskId" to task.taskId,
                "triggerId" to task.triggerId,
                "intervalMinutes" to task.intervalMinutes,
                "fields" to task.fields,
                "nextPollAt" to task.nextPollAt,
            )
        }
        return MiniJson.stringify(
            linkedMapOf<String, Any?>(
                "tasks" to tasks,
                "lastPolledAt" to state.lastPolledAt,
                "nextPollAt" to state.nextPollAt,
            ),
        )
    }

    /** 返回 null 表示整体 JSON 损坏；非法任务项/字段按白名单过滤并对复合键去重。 */
    fun decodeState(raw: String?): PollState? {
        if (raw == null) return PollState()
        val root = runCatching { MiniJson.parse(raw) }.getOrNull() as? Map<*, *> ?: return null
        val out = LinkedHashMap<String, PollTaskState>()
        val rawTasks = root["tasks"] as? List<*> ?: emptyList<Any?>()
        for (item in rawTasks) {
            val map = item as? Map<*, *> ?: continue
            val taskId = (map["taskId"] as? String)?.trim().orEmpty()
            val interval = asLong(map["intervalMinutes"])?.toInt() ?: continue
            if (!ScheduleAlarmKeys.isValidLegacyTaskId(taskId)) continue
            if (interval !in PollingAutomationHandler.SUPPORTED_INTERVAL_MINUTES) continue
            val fields = (map["fields"] as? List<*>)
                ?.mapNotNull { (it as? String)?.trim()?.takeIf { value -> value.isNotEmpty() } }
                ?.filter { it in PollingAutomationHandler.SUPPORTED_POLL_FIELDS }
                ?.distinct()
                ?: emptyList()
            val triggerId = (map["triggerId"] as? String)?.trim()?.takeIf { it.isNotEmpty() }
            val key = compositeKey(taskId, triggerId)
            out[key] = PollTaskState(
                taskId = taskId,
                triggerId = triggerId,
                intervalMinutes = interval,
                fields = fields,
                nextPollAt = asLong(map["nextPollAt"]) ?: 0L,
            )
        }
        return PollState(
            tasks = out.values.toList(),
            lastPolledAt = asLong(root["lastPolledAt"]),
            nextPollAt = asLong(root["nextPollAt"]),
        )
    }

    private fun compositeKey(taskId: String, triggerId: String?): String =
        taskId + "\u0000" + triggerId.orEmpty()

    private fun asLong(value: Any?): Long? = when (value) {
        is Long -> value
        is Int -> value.toLong()
        is Double -> if (value.isFinite()) value.toLong() else null
        is MiniJson.JsonNumber -> value.raw.toLongOrNull() ?: value.raw.toDoubleOrNull()?.toLong()
        is String -> value.trim().toLongOrNull()
        else -> null
    }
}

/** 纯 JVM 可测：`schedule.tasks` 的 `vehicle.poll` 触发树解析与任务门控提取。 */
internal object PollTaskTriggerParser {
    fun containsVehiclePoll(node: Any?): Boolean {
        return when (node) {
            is Map<*, *> -> {
                if (node["type"] == "vehicle.poll") {
                    true
                } else {
                    val children = node["children"]
                    val child = node["child"]
                    (children is List<*> && children.any { containsVehiclePoll(it) }) ||
                        (child != null && containsVehiclePoll(child))
                }
            }
            is List<*> -> node.any { containsVehiclePoll(it) }
            else -> false
        }
    }

    fun enabledPollTaskIds(raw: String?): Set<String> {
        val list = parseTaskList(raw) ?: return emptySet()
        val out = LinkedHashSet<String>()
        for (map in list) {
            val id = (map["id"] as? String)?.trim().orEmpty()
            if (id.isEmpty() || map["enabled"] != true) continue
            if (!containsVehiclePoll(map["triggerExpr"])) continue
            out.add(id)
        }
        return out
    }

    fun taskMeta(raw: String?, taskId: String): PollTaskMeta? {
        val list = parseTaskList(raw) ?: return null
        for (map in list) {
            val id = (map["id"] as? String)?.trim().orEmpty()
            if (id == taskId) {
                return PollTaskMeta(
                    taskId = id,
                    vin = (map["vin"] as? String)?.trim().orEmpty(),
                    uid = (map["uid"] as? String)?.trim().orEmpty(),
                )
            }
        }
        return null
    }

    private fun parseTaskList(raw: String?): List<Map<String, Any?>>? {
        if (raw.isNullOrBlank()) return null
        val parsed = runCatching { MiniJson.parse(raw) }.getOrNull() as? List<*> ?: return null
        val out = ArrayList<Map<String, Any?>>()
        for (item in parsed) {
            val map = item as? Map<*, *> ?: continue
            val typed = LinkedHashMap<String, Any?>()
            for ((key, value) in map) {
                if (key is String) typed[key] = value
            }
            out.add(typed)
        }
        return out
    }
}

/**
 * 可注入后端：生产走 AlarmManager + SharedPreferences + AutomationTriggerDispatcher，
 * 纯 JVM 单测注入内存实现，不依赖 Robolectric。
 */
internal interface PollingBackend {
    fun now(): Long
    fun loadState(): PollState
    fun saveState(state: PollState): Boolean

    /** 当前已启用且含 `vehicle.poll` 触发器的任务 id 集合；null 表示测试显式跳过门控。 */
    fun enabledPollTaskIds(): Set<String>?

    fun taskMeta(taskId: String): PollTaskMeta?

    /** 替换式注册唯一轮询闹钟（内部必须使用 setAndAllowWhileIdle）。 */
    fun scheduleAlarm(triggerAt: Long, taskId: String, triggerId: String?): Boolean

    fun cancelAlarm(): Boolean

    fun dispatch(eventType: String, payload: Map<String, Any?>): Boolean
}

/**
 * 低频车况轮询自动化处理器（Issue #77 / T3a）。
 *
 * - 仅支持 15 / 30（默认）/ 60 分钟档位，严格拒绝 `< 15` 与其它非法档位；
 * - 无启用轮询任务时立即取消唯一闹钟并清空状态（零唤醒/零流量）；门控异常 fail-closed；
 * - 单闹钟走 `AlarmManager.setAndAllowWhileIdle`，重排前先取消旧闹钟；
 * - 所有状态读写与闹钟编排经同一把锁串行；`onPoll` 先在锁内落盘与重排，
 *   再在锁外调用 `AutomationTriggerDispatcher.dispatch("poll", ...)` 防重入覆写。
 */
object PollingAutomationHandler {
    const val DEFAULT_INTERVAL_MINUTES = 30
    val SUPPORTED_INTERVAL_MINUTES = setOf(15, 30, 60)
    val SUPPORTED_POLL_FIELDS = setOf(
        "vehicle.locked",
        "vehicle.doorFrontLeftOpen",
        "vehicle.doorFrontRightOpen",
        "vehicle.doorRearLeftOpen",
        "vehicle.doorRearRightOpen",
        "vehicle.trunkOpen",
        "vehicle.sentryEnabled",
        "vehicle.abnormalVibration",
        "vehicle.remoteStartActive",
        "vehicle.batteryPercent",
        "vehicle.charging",
        "vehicle.scheduledCharging",
        "vehicle.tirePressureWarning",
        "vehicle.climateOn",
        "vehicle.climateAuto",
        "vehicle.defrostOn",
        "vehicle.rapidTempControlOn",
        "vehicle.highTempSterilizationOn",
    )
    const val ACTION_POLL_TRIGGER = "com.logiconsole.xpcarinfo.schedule.ACTION_POLL_TRIGGER"
    const val KEY_POLL_STATE = "poll.v1"

    private const val TAG = "XPSchedule"
    private const val POLL_URI = "xpeng-internal://polling"
    private const val REQUEST_CODE = 0x504f4c4c
    private const val INTERVAL_MS_PER_MINUTE = 60_000L
    private const val TASK_KEY_SEPARATOR = "\u0000"

    private val lock = Any()

    @Volatile
    private var testBackend: PollingBackend? = null

    @Volatile
    private var cachedContext: Context? = null

    private class PreparedPoll(
        val backend: PollingBackend?,
        val dispatchPayload: Map<String, Any?>?,
        val result: Boolean,
    )

    /** 仅测试用：注入内存后端；传 null 还原生产解析。 */
    internal fun setBackendForTest(backend: PollingBackend?) {
        synchronized(lock) { testBackend = backend }
    }

    internal fun resetForTest() {
        synchronized(lock) {
            testBackend = null
            cachedContext = null
        }
    }

    /** 绑定应用 Context（PollingAlarmReceiver / 后续显式接线可调用）。 */
    internal fun attachContext(context: Context) {
        val appCtx = context.applicationContext ?: context
        synchronized(lock) { cachedContext = appCtx }
    }

    fun schedulePoll(
        taskId: String,
        triggerId: String?,
        intervalMinutes: Int = DEFAULT_INTERVAL_MINUTES,
        fields: List<String> = emptyList(),
    ): Boolean = synchronized(lock) {
        val backend = resolveBackend() ?: return@synchronized false
        val id = normalizeTaskId(taskId) ?: return@synchronized false
        if (intervalMinutes !in SUPPORTED_INTERVAL_MINUTES) return@synchronized false
        val normalizedFields = fields.map { it.trim() }
        if (normalizedFields.any { it !in SUPPORTED_POLL_FIELDS }) {
            return@synchronized false
        }
        val distinctFields = normalizedFields.distinct()
        val normalizedTriggerId = normalizeTriggerId(triggerId)

        val gateResult = runCatching { backend.enabledPollTaskIds() }
        if (gateResult.isFailure) return@synchronized false
        val gate = gateResult.getOrNull()

        val now = backend.now()
        val current = runCatching { backend.loadState() }.getOrDefault(PollState())
        if (gate != null && id !in gate) {
            // 目标未启用：剔除其旧条目，剩余任务重排单闹钟或全部收摊。
            val remaining = filterByGate(current.tasks.filterNot { it.taskId == id }, gate)
            if (remaining.isEmpty()) {
                cancelAllInternal(backend)
            } else {
                applySchedule(backend, current.copy(tasks = remaining))
            }
            return@synchronized false
        }

        val retained = filterByGate(current.tasks, gate)
        val key = taskKey(id, normalizedTriggerId)
        val nextTask = PollTaskState(
            taskId = id,
            triggerId = normalizedTriggerId,
            intervalMinutes = intervalMinutes,
            fields = distinctFields,
            nextPollAt = now + intervalMinutes * INTERVAL_MS_PER_MINUTE,
        )
        val updatedTasks = retained.filterNot { taskKey(it.taskId, it.triggerId) == key } + nextTask
        applySchedule(backend, current.copy(tasks = updatedTasks))
    }

    fun cancelPoll(taskId: String? = null): Boolean = synchronized(lock) {
        val backend = resolveBackend() ?: return@synchronized false
        val current = runCatching { backend.loadState() }.getOrDefault(PollState())
        val id = taskId?.trim()?.takeIf { it.isNotEmpty() }
        if (id == null) return@synchronized cancelAllInternal(backend)

        val remainingRaw = current.tasks.filterNot { it.taskId == id }
        if (remainingRaw.size == current.tasks.size) return@synchronized false
        val gateResult = runCatching { backend.enabledPollTaskIds() }
        val remaining = if (gateResult.isFailure) {
            emptyList()
        } else {
            filterByGate(remainingRaw, gateResult.getOrNull())
        }
        if (remaining.isEmpty()) {
            return@synchronized cancelAllInternal(backend)
        }
        applySchedule(backend, current.copy(tasks = remaining))
    }

    fun getPollStatus(): Map<String, Any?> = synchronized(lock) {
        val backend = resolveBackend() ?: return@synchronized unsupportedStatus()
        val current = runCatching { backend.loadState() }.getOrDefault(PollState())
        val gateResult = runCatching { backend.enabledPollTaskIds() }
        if (gateResult.isFailure) {
            return@synchronized linkedMapOf<String, Any?>(
                "supported" to true,
                "scheduled" to false,
                "taskIds" to emptyList<String>(),
                "intervalMinutes" to null,
                "lastPolledAt" to current.lastPolledAt,
                "nextPollAt" to null,
            )
        }
        val active = filterByGate(current.tasks, gateResult.getOrNull())
        val activeNext = active.map { it.nextPollAt }.filter { it > 0L }.minOrNull()
        val scheduled = active.isNotEmpty() && activeNext != null && current.nextPollAt != null
        linkedMapOf(
            "supported" to true,
            "scheduled" to scheduled,
            "taskIds" to active.map { it.taskId }.distinct(),
            "intervalMinutes" to active.minOfOrNull { it.intervalMinutes },
            "lastPolledAt" to current.lastPolledAt,
            "nextPollAt" to if (scheduled) activeNext else null,
        )
    }

    fun onPoll(taskId: String, triggerId: String? = null): Boolean {
        val prepared = synchronized(lock) { preparePollLocked(taskId, triggerId) }
        val payload = prepared.dispatchPayload
        if (payload != null && prepared.backend != null) {
            runCatching { prepared.backend.dispatch("poll", payload) }
        }
        return prepared.result
    }

    fun onBoot(context: Context? = null): Boolean = synchronized(lock) {
        context?.let { cachedContext = it.applicationContext ?: it }
        rescheduleFromPersistedLocked()
    }

    fun onUpgrade(context: Context? = null): Boolean = synchronized(lock) {
        context?.let { cachedContext = it.applicationContext ?: it }
        rescheduleFromPersistedLocked()
    }

    fun onBootCompleted(context: Context): Boolean = onBoot(context)

    fun onPackageReplaced(context: Context): Boolean = onUpgrade(context)

    private fun preparePollLocked(taskId: String, triggerId: String?): PreparedPoll {
        val backend = resolveBackend() ?: return PreparedPoll(null, null, false)
        val id = normalizeTaskId(taskId) ?: return PreparedPoll(backend, null, false)
        val normalizedTriggerId = normalizeTriggerId(triggerId)
        val now = backend.now()
        val current = runCatching { backend.loadState() }.getOrDefault(PollState())
        val gateResult = runCatching { backend.enabledPollTaskIds() }
        if (gateResult.isFailure) {
            runCatching { backend.cancelAlarm() }
            return PreparedPoll(backend, null, false)
        }
        val active = filterByGate(current.tasks, gateResult.getOrNull())
        if (active.isEmpty()) {
            cancelAllInternal(backend)
            return PreparedPoll(backend, null, false)
        }

        val matched = if (normalizedTriggerId == null) {
            active.firstOrNull { it.taskId == id }
        } else {
            active.firstOrNull { it.taskId == id && it.triggerId == normalizedTriggerId }
        }
        if (matched == null) {
            // 陈旧/失配触发器闹钟：不推进其它触发器，只按当前有效任务收敛单闹钟。
            applySchedule(backend, current.copy(tasks = active))
            return PreparedPoll(backend, null, false)
        }

        val updatedTask = matched.copy(
            nextPollAt = now + matched.intervalMinutes * INTERVAL_MS_PER_MINUTE,
        )
        val updatedTasks = active.map {
            if (taskKey(it.taskId, it.triggerId) == taskKey(updatedTask.taskId, updatedTask.triggerId)) {
                updatedTask
            } else {
                it
            }
        }
        val meta = runCatching { backend.taskMeta(matched.taskId) }.getOrNull()
        val payload = linkedMapOf<String, Any?>(
            "triggerSource" to "poll",
            "taskId" to matched.taskId,
            "occurredAt" to now,
            "intervalMinutes" to matched.intervalMinutes,
            "fields" to matched.fields,
        )
        if (matched.triggerId != null) payload["triggerId"] = matched.triggerId
        meta?.vin?.takeIf { it.isNotEmpty() }?.let { payload["vin"] = it }
        meta?.uid?.takeIf { it.isNotEmpty() }?.let { payload["uid"] = it }

        val rescheduled = applySchedule(
            backend,
            current.copy(tasks = updatedTasks, lastPolledAt = now),
        )
        return PreparedPoll(backend, payload, rescheduled)
    }

    private fun rescheduleFromPersistedLocked(): Boolean {
        val backend = resolveBackend() ?: return false
        val current = runCatching { backend.loadState() }.getOrDefault(PollState())
        val gateResult = runCatching { backend.enabledPollTaskIds() }
        if (gateResult.isFailure) {
            runCatching { backend.cancelAlarm() }
            return false
        }
        val active = filterByGate(current.tasks, gateResult.getOrNull())
        if (active.isEmpty()) {
            cancelAllInternal(backend)
            return false
        }
        val now = backend.now()
        val normalized = active.map { task ->
            val maxNext = now + task.intervalMinutes * INTERVAL_MS_PER_MINUTE
            val next = if (task.nextPollAt > now && task.nextPollAt <= maxNext) {
                task.nextPollAt
            } else {
                maxNext
            }
            task.copy(nextPollAt = next)
        }
        return applySchedule(backend, current.copy(tasks = normalized))
    }

    /** 计算全局最近到期任务 → 取消旧单闹钟 → 注册唯一新闹钟 → 落盘（失败回滚孤儿闹钟）。 */
    private fun applySchedule(backend: PollingBackend, state: PollState): Boolean {
        if (state.tasks.isEmpty()) return cancelAllInternal(backend)
        val nextTask = state.tasks.minWithOrNull(
            compareBy<PollTaskState> { it.nextPollAt }
                .thenBy { it.taskId }
                .thenBy { it.triggerId.orEmpty() },
        ) ?: return cancelAllInternal(backend)
        val now = backend.now()
        val triggerAt = if (nextTask.nextPollAt > now) nextTask.nextPollAt else now

        runCatching { backend.cancelAlarm() }
        val scheduled = runCatching {
            backend.scheduleAlarm(triggerAt, nextTask.taskId, nextTask.triggerId)
        }.getOrDefault(false)
        if (!scheduled) {
            runCatching { backend.saveState(state.copy(nextPollAt = null)) }
            return false
        }
        val saved = runCatching {
            backend.saveState(state.copy(nextPollAt = triggerAt))
        }.getOrDefault(false)
        if (!saved) {
            runCatching { backend.cancelAlarm() }
            return false
        }
        return true
    }

    private fun cancelAllInternal(backend: PollingBackend): Boolean {
        val cancelOk = runCatching { backend.cancelAlarm() }.getOrDefault(false)
        val saveOk = runCatching { backend.saveState(PollState()) }.getOrDefault(false)
        return cancelOk && saveOk
    }

    private fun filterByGate(tasks: List<PollTaskState>, gate: Set<String>?): List<PollTaskState> {
        val supported = tasks.filter { it.intervalMinutes in SUPPORTED_INTERVAL_MINUTES }
        if (gate == null) return supported
        return supported.filter { it.taskId in gate }
    }

    private fun normalizeTaskId(raw: String?): String? {
        val id = raw?.trim().orEmpty()
        if (id.isEmpty() || !ScheduleAlarmKeys.isValidLegacyTaskId(id)) return null
        return id
    }

    private fun normalizeTriggerId(raw: String?): String? =
        raw?.trim()?.takeIf { it.isNotEmpty() }

    private fun taskKey(taskId: String, triggerId: String?): String =
        taskId + TASK_KEY_SEPARATOR + triggerId.orEmpty()

    private fun unsupportedStatus(): Map<String, Any?> = linkedMapOf(
        "supported" to false,
        "scheduled" to false,
        "taskIds" to emptyList<String>(),
        "intervalMinutes" to null,
        "lastPolledAt" to null,
        "nextPollAt" to null,
    )

    private fun safeLogW(message: String) {
        runCatching { Log.w(TAG, message) }
    }

    private fun resolveBackend(): PollingBackend? {
        testBackend?.let { return it }
        val ctx = resolveApplicationContext() ?: return null
        return AndroidPollingBackend(ctx)
    }

    private fun resolveApplicationContext(): Context? {
        cachedContext?.let { return it }
        val resolved = runCatching {
            val cls = Class.forName("android.app.ActivityThread")
            val method = cls.getMethod("currentApplication")
            method.invoke(null) as? Context
        }.getOrNull()
        val appCtx = resolved?.let { it.applicationContext ?: it }
        if (appCtx != null) cachedContext = appCtx
        return appCtx
    }

    /** 生产后端：AlarmManager 单闹钟 + `xpeng_schedule` 偏好持久化 + JS 任务门控。 */
    private class AndroidPollingBackend(private val ctx: Context) : PollingBackend {
        private val prefs = ctx.getSharedPreferences(ScheduleStore.PREFS_NAME, Context.MODE_PRIVATE)
        private val jsPrefs = ctx.getSharedPreferences(ScheduleStore.JS_PREFS_NAME, Context.MODE_PRIVATE)

        override fun now(): Long = System.currentTimeMillis()

        override fun loadState(): PollState {
            val raw = runCatching { prefs.getString(KEY_POLL_STATE, null) }.getOrNull()
                ?: return PollState()
            val decoded = PollStateCodec.decodeState(raw)
            if (decoded == null) {
                safeLogW("corrupt poll.v1 state discarded")
                return PollState()
            }
            return decoded
        }

        override fun saveState(state: PollState): Boolean = runCatching {
            prefs.edit().putString(KEY_POLL_STATE, PollStateCodec.encode(state)).commit()
        }.getOrDefault(false)

        override fun enabledPollTaskIds(): Set<String> {
            val raw = jsPrefs.getString(ScheduleStore.KEY_JS_TASKS, null)
            return PollTaskTriggerParser.enabledPollTaskIds(raw)
        }

        override fun taskMeta(taskId: String): PollTaskMeta? {
            val raw = jsPrefs.getString(ScheduleStore.KEY_JS_TASKS, null)
            return PollTaskTriggerParser.taskMeta(raw, taskId)
        }

        override fun scheduleAlarm(triggerAt: Long, taskId: String, triggerId: String?): Boolean = try {
            val am = ctx.getSystemService(Context.ALARM_SERVICE) as? AlarmManager ?: return false
            val intent = Intent(ctx, PollingAlarmReceiver::class.java).apply {
                action = ACTION_POLL_TRIGGER
                data = Uri.parse(POLL_URI)
                putExtra(ScheduleAlarmScheduler.EXTRA_TASK_ID, taskId)
                if (!triggerId.isNullOrEmpty()) {
                    putExtra(ScheduleAlarmScheduler.EXTRA_TRIGGER_ID, triggerId)
                }
            }
            val pi = PendingIntent.getBroadcast(
                ctx,
                REQUEST_CODE,
                intent,
                PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
            )
            am.cancel(pi)
            am.setAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, triggerAt, pi)
            true
        } catch (e: Exception) {
            runCatching { Log.w(TAG, "poll alarm schedule failed: ${e.javaClass.simpleName}") }
            false
        }

        override fun cancelAlarm(): Boolean = try {
            val am = ctx.getSystemService(Context.ALARM_SERVICE) as? AlarmManager ?: return false
            val intent = Intent(ctx, PollingAlarmReceiver::class.java).apply {
                action = ACTION_POLL_TRIGGER
                data = Uri.parse(POLL_URI)
            }
            val pi = PendingIntent.getBroadcast(
                ctx,
                REQUEST_CODE,
                intent,
                PendingIntent.FLAG_NO_CREATE or PendingIntent.FLAG_IMMUTABLE,
            )
            if (pi != null) {
                am.cancel(pi)
                pi.cancel()
            }
            true
        } catch (e: Exception) {
            runCatching { Log.w(TAG, "poll alarm cancel failed: ${e.javaClass.simpleName}") }
            false
        }

        override fun dispatch(eventType: String, payload: Map<String, Any?>): Boolean =
            AutomationTriggerDispatcher.dispatch(eventType, payload)
    }
}
