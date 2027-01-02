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

/** 从 JS `schedule.tasks` 读取的任务门控元信息。 */
internal data class PollTaskMeta(
    val taskId: String,
    val vin: String = "",
    val uid: String = "",
    val title: String = "",
    val enabled: Boolean = true,
    val hasPollTrigger: Boolean = false,
)

/**
 * 可注入后端：生产走 AlarmManager + SharedPreferences + AutomationTriggerDispatcher，
 * 纯 JVM 单测注入内存实现，不依赖 Robolectric。
 */
internal interface PollingBackend {
    fun now(): Long
    fun loadState(): PollState
    fun saveState(state: PollState): Boolean

    /** 当前已启用且含 `vehicle.poll` 触发器的任务 id 集合；null 表示无法判断（测试/旧数据）。 */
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
 * - 无启用轮询任务时立即取消唯一闹钟并清空状态（零唤醒/零流量）；
 * - 单闹钟走 `AlarmManager.setAndAllowWhileIdle`（省电优先、不占精确闹钟配额），
 *   重复调度前先取消旧单闹钟避免多重闹钟；
 * - `onPoll` 通过 `AutomationTriggerDispatcher.dispatch("poll", ...)` 分发并安排下一次
 *   单闹钟（无剩余任务时不再重排）；
 * - `onBoot` / `onUpgrade` 仅在有启用轮询任务时重排单闹钟；
 * - 未绑定 Context/backend 时如实返回失败或 `supported=false`，绝不假装已成功排闹钟。
 */
object PollingAutomationHandler {
    const val DEFAULT_INTERVAL_MINUTES = 30
    val SUPPORTED_INTERVAL_MINUTES = setOf(15, 30, 60)
    const val ACTION_POLL_TRIGGER = "com.logiconsole.xpcarinfo.schedule.ACTION_POLL_TRIGGER"
    const val KEY_POLL_STATE = "poll.v1"

    private const val TAG = "XPSchedule"
    private const val POLL_URI = "xpeng-internal://polling"
    private const val REQUEST_CODE = 0x504f4c4c // "POLL"
    private const val INTERVAL_MS_PER_MINUTE = 60_000L
    private const val TASK_KEY_SEPARATOR = "\u0000"

    @Volatile
    private var testBackend: PollingBackend? = null

    @Volatile
    private var cachedContext: Context? = null

    /** 仅测试用：注入内存后端；传 null 还原生产解析。 */
    internal fun setBackendForTest(backend: PollingBackend?) {
        testBackend = backend
    }

    internal fun resetForTest() {
        testBackend = null
        cachedContext = null
    }

    /** 绑定应用 Context（PollingAlarmReceiver / 测试可调用）。 */
    internal fun attachContext(context: Context) {
        val appCtx = context.applicationContext ?: context
        cachedContext = appCtx
    }

    fun schedulePoll(
        taskId: String,
        triggerId: String?,
        intervalMinutes: Int = DEFAULT_INTERVAL_MINUTES,
        fields: List<String> = emptyList(),
    ): Boolean {
        val backend = resolveBackend() ?: return false
        val id = normalizeTaskId(taskId) ?: return false
        if (intervalMinutes !in SUPPORTED_INTERVAL_MINUTES) return false
        val normalizedTriggerId = normalizeTriggerId(triggerId)
        val normalizedFields = fields
            .mapNotNull { it.trim().takeIf { value -> value.isNotEmpty() } }
            .distinct()

        val gate = runCatching { backend.enabledPollTaskIds() }.getOrNull()
        if (gate != null && id !in gate) {
            // 任务未启用或已不含轮询触发器：绝不为它排闹钟；若整体已无任务立即收摊。
            if (gate.isEmpty()) cancelAllInternal(backend)
            return false
        }

        val now = backend.now()
        val current = runCatching { backend.loadState() }.getOrDefault(PollState())
        val retained = filterByGate(current.tasks, gate)
        val key = taskKey(id, normalizedTriggerId)
        val nextTask = PollTaskState(
            taskId = id,
            triggerId = normalizedTriggerId,
            intervalMinutes = intervalMinutes,
            fields = normalizedFields,
            nextPollAt = now + intervalMinutes * INTERVAL_MS_PER_MINUTE,
        )
        val updatedTasks = retained.filterNot { taskKey(it.taskId, it.triggerId) == key } + nextTask
        val candidate = current.copy(tasks = updatedTasks)
        return applySchedule(backend, candidate)
    }

    fun cancelPoll(taskId: String? = null): Boolean {
        val backend = resolveBackend() ?: return false
        val current = runCatching { backend.loadState() }.getOrDefault(PollState())
        val id = taskId?.trim()?.takeIf { it.isNotEmpty() }
        if (id == null) {
            val hadState = current.tasks.isNotEmpty() || current.nextPollAt != null
            cancelAllInternal(backend)
            return hadState
        }
        val remainingRaw = current.tasks.filterNot { it.taskId == id }
        if (remainingRaw.size == current.tasks.size) return false
        val gate = runCatching { backend.enabledPollTaskIds() }.getOrNull()
        val remaining = filterByGate(remainingRaw, gate)
        if (remaining.isEmpty()) {
            cancelAllInternal(backend)
            return true
        }
        val updated = current.copy(tasks = remaining)
        applySchedule(backend, updated)
        return true
    }

    fun getPollStatus(): Map<String, Any?> {
        val backend = resolveBackend() ?: return unsupportedStatus()
        val current = runCatching { backend.loadState() }.getOrDefault(PollState())
        val gate = runCatching { backend.enabledPollTaskIds() }.getOrNull()
        val active = filterByGate(current.tasks, gate)
        val scheduled = active.isNotEmpty() && current.nextPollAt != null
        val interval = active.minOfOrNull { it.intervalMinutes }
        return linkedMapOf(
            "supported" to true,
            "scheduled" to scheduled,
            "taskIds" to active.map { it.taskId }.distinct(),
            "intervalMinutes" to interval,
            "lastPolledAt" to current.lastPolledAt,
            "nextPollAt" to if (scheduled) current.nextPollAt else null,
        )
    }

    fun onPoll(taskId: String, triggerId: String? = null): Boolean {
        val backend = resolveBackend() ?: return false
        val id = normalizeTaskId(taskId) ?: return false
        val normalizedTriggerId = normalizeTriggerId(triggerId)
        val now = backend.now()
        val current = runCatching { backend.loadState() }.getOrDefault(PollState())
        val gate = runCatching { backend.enabledPollTaskIds() }.getOrNull()
        val active = filterByGate(current.tasks, gate)
        if (active.isEmpty()) {
            cancelAllInternal(backend)
            return false
        }
        if (gate != null && id !in gate) {
            val remaining = active.filterNot { it.taskId == id }
            if (remaining.isEmpty()) cancelAllInternal(backend) else applySchedule(backend, current.copy(tasks = remaining))
            return false
        }
        val matched = active.firstOrNull {
            it.taskId == id && (normalizedTriggerId == null || it.triggerId == normalizedTriggerId)
        } ?: active.firstOrNull { it.taskId == id }
        if (matched == null) {
            // 闹钟携带的任务已被取消/禁用：清理旧状态并重排剩余任务（或收摊）。
            if (active.isEmpty()) cancelAllInternal(backend) else applySchedule(backend, current.copy(tasks = active))
            return false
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
        if (!meta?.vin.isNullOrEmpty()) payload["vin"] = meta?.vin
        if (!meta?.uid.isNullOrEmpty()) payload["uid"] = meta?.uid
        val dispatched = runCatching {
            backend.dispatch("poll", payload)
        }.getOrDefault(false)
        val updatedState = current.copy(
            tasks = updatedTasks,
            lastPolledAt = now,
        )
        val rescheduled = applySchedule(backend, updatedState)
        return dispatched || rescheduled
    }

    /** 开机恢复：仅存在启用轮询任务时重排唯一闹钟；无任务立即取消。 */
    fun onBoot(context: Context? = null): Boolean {
        context?.let { attachContext(it) }
        return rescheduleFromPersisted()
    }

    /** 覆盖安装恢复：与开机恢复同语义。 */
    fun onUpgrade(context: Context? = null): Boolean {
        context?.let { attachContext(it) }
        return rescheduleFromPersisted()
    }

    fun onBootCompleted(context: Context): Boolean = onBoot(context)

    fun onPackageReplaced(context: Context): Boolean = onUpgrade(context)

    private fun rescheduleFromPersisted(): Boolean {
        val backend = resolveBackend() ?: return false
        val current = runCatching { backend.loadState() }.getOrDefault(PollState())
        val gate = runCatching { backend.enabledPollTaskIds() }.getOrNull()
        val active = filterByGate(current.tasks, gate)
            .filter { it.intervalMinutes in SUPPORTED_INTERVAL_MINUTES }
        if (active.isEmpty()) {
            cancelAllInternal(backend)
            return false
        }
        val now = backend.now()
        val normalized = active.map { task ->
            val next = if (task.nextPollAt > now) {
                task.nextPollAt
            } else {
                now + task.intervalMinutes * INTERVAL_MS_PER_MINUTE
            }
            task.copy(nextPollAt = next)
        }
        return applySchedule(backend, current.copy(tasks = normalized))
    }

    /** 计算全局最近到期任务 → 先取消旧单闹钟 → 再以 setAndAllowWhileIdle 注册唯一新闹钟。 */
    private fun applySchedule(backend: PollingBackend, state: PollState): Boolean {
        if (state.tasks.isEmpty()) {
            cancelAllInternal(backend)
            return false
        }
        val nextTask = state.tasks.minWithOrNull(
            compareBy<PollTaskState> { it.nextPollAt }
                .thenBy { it.taskId }
                .thenBy { it.triggerId.orEmpty() },
        ) ?: run {
            cancelAllInternal(backend)
            return false
        }
        val now = backend.now()
        val triggerAt = if (nextTask.nextPollAt > now) nextTask.nextPollAt else now
        backend.cancelAlarm()
        val scheduled = runCatching {
            backend.scheduleAlarm(triggerAt, nextTask.taskId, nextTask.triggerId)
        }.getOrDefault(false)
        if (!scheduled) {
            runCatching {
                backend.saveState(state.copy(nextPollAt = null))
            }
            return false
        }
        val saved = runCatching {
            backend.saveState(state.copy(nextPollAt = triggerAt))
        }.getOrDefault(false)
        return saved
    }

    private fun cancelAllInternal(backend: PollingBackend) {
        runCatching { backend.cancelAlarm() }
        runCatching { backend.saveState(PollState()) }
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
        taskId + TASK_KEY_SEPARATOR + (triggerId.orEmpty())

    private fun unsupportedStatus(): Map<String, Any?> = linkedMapOf(
        "supported" to false,
        "scheduled" to false,
        "taskIds" to emptyList<String>(),
        "intervalMinutes" to null,
        "lastPolledAt" to null,
        "nextPollAt" to null,
    )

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
            val raw = runCatching { prefs.getString(KEY_POLL_STATE, null) }.getOrNull() ?: return PollState()
            return decodeState(raw)
        }

        override fun saveState(state: PollState): Boolean = runCatching {
            prefs.edit().putString(KEY_POLL_STATE, encodeState(state)).commit()
        }.getOrDefault(false)

        override fun enabledPollTaskIds(): Set<String>? {
            val raw = runCatching { jsPrefs.getString(ScheduleStore.KEY_JS_TASKS, null) }.getOrNull()
                ?: return emptySet()
            val parsed = runCatching { MiniJson.parse(raw) }.getOrNull() as? List<*> ?: return emptySet()
            val out = LinkedHashSet<String>()
            for (item in parsed) {
                val map = item as? Map<*, *> ?: continue
                val id = (map["id"] as? String)?.trim().orEmpty()
                if (id.isEmpty()) continue
                if (map["enabled"] != true) continue
                if (!containsVehiclePoll(map["triggerExpr"])) continue
                out.add(id)
            }
            return out
        }

        override fun taskMeta(taskId: String): PollTaskMeta? {
            val raw = runCatching { jsPrefs.getString(ScheduleStore.KEY_JS_TASKS, null) }.getOrNull()
                ?: return null
            val parsed = runCatching { MiniJson.parse(raw) }.getOrNull() as? List<*> ?: return null
            for (item in parsed) {
                val map = item as? Map<*, *> ?: continue
                val id = (map["id"] as? String)?.trim().orEmpty()
                if (id != taskId) continue
                return PollTaskMeta(
                    taskId = id,
                    vin = (map["vin"] as? String)?.trim().orEmpty(),
                    uid = (map["uid"] as? String)?.trim().orEmpty(),
                    title = (map["title"] as? String)?.trim().orEmpty(),
                    enabled = map["enabled"] == true,
                    hasPollTrigger = containsVehiclePoll(map["triggerExpr"]),
                )
            }
            return null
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
            Log.w(TAG, "poll alarm schedule failed: ${e.javaClass.simpleName} ${e.message}")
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
                true
            } else {
                false
            }
        } catch (e: Exception) {
            Log.w(TAG, "poll alarm cancel failed: ${e.javaClass.simpleName} ${e.message}")
            false
        }

        override fun dispatch(eventType: String, payload: Map<String, Any?>): Boolean =
            AutomationTriggerDispatcher.dispatch(eventType, payload)

        private fun containsVehiclePoll(node: Any?): Boolean {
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

        private fun encodeState(state: PollState): String {
            val tasks = state.tasks.map { task ->
                linkedMapOf<String, Any?>(
                    "taskId" to task.taskId,
                    "triggerId" to task.triggerId,
                    "intervalMinutes" to task.intervalMinutes,
                    "fields" to task.fields,
                    "nextPollAt" to task.nextPollAt,
                )
            }
            val root = linkedMapOf<String, Any?>(
                "tasks" to tasks,
                "lastPolledAt" to state.lastPolledAt,
                "nextPollAt" to state.nextPollAt,
            )
            return MiniJson.stringify(root)
        }

        private fun decodeState(raw: String): PollState {
            val root = runCatching { MiniJson.parse(raw) }.getOrNull() as? Map<*, *> ?: return PollState()
            val tasks = ArrayList<PollTaskState>()
            val rawTasks = root["tasks"] as? List<*> ?: emptyList<Any?>()
            for (item in rawTasks) {
                val map = item as? Map<*, *> ?: continue
                val taskId = (map["taskId"] as? String)?.trim().orEmpty()
                val interval = asLong(map["intervalMinutes"])?.toInt() ?: continue
                if (taskId.isEmpty() || interval !in SUPPORTED_INTERVAL_MINUTES) continue
                val fields = (map["fields"] as? List<*>)
                    ?.mapNotNull { (it as? String)?.trim()?.takeIf { value -> value.isNotEmpty() } }
                    ?: emptyList()
                tasks.add(
                    PollTaskState(
                        taskId = taskId,
                        triggerId = (map["triggerId"] as? String)?.trim()?.takeIf { it.isNotEmpty() },
                        intervalMinutes = interval,
                        fields = fields,
                        nextPollAt = asLong(map["nextPollAt"]) ?: 0L,
                    ),
                )
            }
            return PollState(
                tasks = tasks,
                lastPolledAt = asLong(root["lastPolledAt"]),
                nextPollAt = asLong(root["nextPollAt"]),
            )
        }

        private fun asLong(value: Any?): Long? = when (value) {
            is Long -> value
            is Int -> value.toLong()
            is Double -> if (value.isFinite()) value.toLong() else null
            is MiniJson.JsonNumber -> value.raw.toLongOrNull() ?: value.raw.toDoubleOrNull()?.toLong()
            is String -> value.trim().toLongOrNull()
            else -> null
        }
    }
}
