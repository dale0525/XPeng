package com.logiconsole.xpcarinfo.schedule

import com.logiconsole.xpcarinfo.net.adbdiscover.MiniJson
import java.time.ZoneId

/** 定时任务闹钟快照：持久化在 SharedPreferences("xpeng_schedule")，供重启与闹钟触发读取。 */
data class ScheduleAlarmEntry(
    val taskId: String,
    val triggerAt: Long,
    val slot: String,
    val title: String = "",
    val vin: String = "",
    val uid: String = "",
    val triggerKind: String = "once",
    val time: String = "",
    val weekdays: List<Int> = emptyList(),
    val powerSaving: Boolean = false,
    val enabled: Boolean = true,
    val cronExpr: String? = null,
)

/** 外部触发本地令牌配置（对应 schedule-store.ts 的 schedule.externalTrigger）。 */
data class TriggerConfig(
    val enabled: Boolean = false,
    val token: String = "",
)

/** 已通过校验、等待 JS 消费的深链触发请求（token 只回传 JS，绝不写日志）。 */
data class PendingDeepLink(
    val taskId: String,
    val confirm: Boolean,
    val enqueuedAt: Long,
    val token: String = "",
    val logId: String? = null,
)

/** 通知发送结果：缺权限/通知关闭时静默降级并带明确状态。 */
data class NotifyResult(
    val posted: Boolean,
    val status: String,
)

/** 从 JS 持久化任务列表解析出的最小任务信息。 */
data class ScheduleTaskInfo(
    val taskId: String,
    val vin: String,
    val uid: String,
    val title: String,
    val enabled: Boolean,
)

/** 无界面执行入参（与 #62 ScheduleHeadlessPayload 字段对齐）。 */
data class ScheduleHeadlessPayload(
    val taskId: String,
    val slot: String,
    val triggerSource: String,
    val vin: String,
    val uid: String,
    val token: String? = null,
    val enqueuedAt: Long = System.currentTimeMillis(),
)

/** 单次闹钟注册结果。 */
data class ScheduleScheduleResult(
    val ok: Boolean,
    val mode: String,
    val error: String? = null,
)

/**
 * 可靠性状态纯逻辑判定（系统权限由 Android 侧采集后传入，便于 JVM 单测组合覆盖）：
 * - 全部可用 -> ok
 * - 精确闹钟与通知同时不可用 -> blocked
 * - 其余任一能力缺失 -> degraded
 */
data class ReliabilityStatus(
    val exactAlarmAllowed: Boolean,
    val notificationPermissionGranted: Boolean,
    val notificationsEnabled: Boolean,
    val batteryOptimizationIgnored: Boolean,
) {
    val notificationsUsable: Boolean
        get() = notificationPermissionGranted && notificationsEnabled

    val onTimeCapable: Boolean
        get() = exactAlarmAllowed && batteryOptimizationIgnored

    val level: String
        get() = when {
            !exactAlarmAllowed && !notificationsUsable -> "blocked"
            !exactAlarmAllowed || !notificationsUsable || !batteryOptimizationIgnored -> "degraded"
            else -> "ok"
        }
}

object ScheduleReliability {
    fun evaluate(
        exactAlarmAllowed: Boolean,
        notificationPermissionGranted: Boolean,
        notificationsEnabled: Boolean,
        batteryOptimizationIgnored: Boolean,
    ): ReliabilityStatus = ReliabilityStatus(
        exactAlarmAllowed = exactAlarmAllowed,
        notificationPermissionGranted = notificationPermissionGranted,
        notificationsEnabled = notificationsEnabled,
        batteryOptimizationIgnored = batteryOptimizationIgnored,
    )
}

/** 槽位去重纯逻辑：同一 taskId + slot + vin 在保留期内只允许认领一次。 */
object ScheduleDedupe {
    const val SLOT_RETENTION_MS: Long = 7L * 24 * 3600_000L

    fun slotKey(taskId: String, slot: String, vin: String): String =
        MiniJson.stringify(listOf(taskId, slot, vin))

    /**
     * 认领槽位：先清理过期项，再判断是否已在保留期内认领。
     * @return true 首次认领；false 重复触发。
     */
    fun claim(
        existing: MutableMap<String, Long>,
        key: String,
        now: Long,
        retentionMs: Long = SLOT_RETENTION_MS,
    ): Boolean {
        val cutoff = now - retentionMs
        val iterator = existing.entries.iterator()
        while (iterator.hasNext()) {
            if (iterator.next().value < cutoff) iterator.remove()
        }
        if (existing.containsKey(key)) return false
        existing[key] = now
        return true
    }

    fun isClaimed(
        existing: Map<String, Long>,
        key: String,
        now: Long,
        retentionMs: Long = SLOT_RETENTION_MS,
    ): Boolean {
        val claimedAt = existing[key] ?: return false
        return claimedAt >= now - retentionMs
    }
}

/** 触发后推进下一次快照的纯逻辑：一次性返回 null；周期任务按当前时间算下一次并换新槽位。 */
object ScheduleAlarmPlanner {
    fun nextEntry(
        entry: ScheduleAlarmEntry,
        now: Long,
        zone: ZoneId = ZoneId.systemDefault(),
    ): ScheduleAlarmEntry? {
        if (!ScheduleTime.isRecurring(entry.triggerKind)) return null
        // 提前触发或时钟回拨时以原定触发时刻为基准，保证下一次严格晚于当前槽位。
        val afterMillis = maxOf(now, entry.triggerAt)
        val next = ScheduleTime.nextTriggerAt(
            kind = entry.triggerKind,
            time = entry.time,
            weekdays = entry.weekdays,
            afterMillis = afterMillis,
            zone = zone,
            cronExpr = entry.cronExpr,
        ) ?: return null
        return entry.copy(
            triggerAt = next,
            slot = ScheduleTime.formatSlot(next, zone),
        )
    }
}

/** 闹钟触发闸门判定结果。 */
sealed class ScheduleTriggerDecision {
    data object Proceed : ScheduleTriggerDecision()
    data class Reject(val reason: String) : ScheduleTriggerDecision()
}

/** 闹钟触发前校验：闹钟存在且启用、槽位匹配、对应任务存在且启用。 */
object ScheduleTriggerGate {
    fun validate(
        entry: ScheduleAlarmEntry?,
        intentSlot: String,
        task: ScheduleTaskInfo?,
    ): ScheduleTriggerDecision {
        if (entry == null) return ScheduleTriggerDecision.Reject("missing_alarm")
        if (!entry.enabled) return ScheduleTriggerDecision.Reject("alarm_disabled")
        if (entry.slot != intentSlot) return ScheduleTriggerDecision.Reject("slot_mismatch")
        if (task == null) return ScheduleTriggerDecision.Reject("missing_task")
        if (!task.enabled) return ScheduleTriggerDecision.Reject("task_disabled")
        if (task.vin.isBlank() || task.uid.isBlank()) {
            return ScheduleTriggerDecision.Reject("invalid_task")
        }
        return ScheduleTriggerDecision.Proceed
    }
}
