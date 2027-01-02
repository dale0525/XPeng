package com.logiconsole.xpcarinfo.schedule

import java.time.DayOfWeek
import java.time.Instant
import java.time.LocalTime
import java.time.ZoneId
import java.time.ZonedDateTime
import java.time.format.DateTimeFormatter

/**
 * 纯 JVM 可测的触发时间计算：once / daily / workdays / weekends / custom。
 *
 * 全部基于 java.time（minSdk 26 原生可用），按传入 ZoneId 计算本地时间，
 * 覆盖跨午夜、月末/闰年 2 月 29 日、时区与夏令时边界。
 */
object ScheduleTime {
    const val KIND_ONCE = "once"
    const val KIND_DAILY = "daily"
    const val KIND_WORKDAYS = "workdays"
    const val KIND_WEEKENDS = "weekends"
    const val KIND_CUSTOM = "custom"
    const val KIND_CRON = "cron"

    private val TIME_REGEX = Regex("^([01]\\d|2[0-3]):([0-5]\\d)$")
    private val SLOT_FORMATTER = DateTimeFormatter.ofPattern("yyyy-MM-dd'T'HH:mm")

    fun parseTime(raw: String): LocalTime? {
        val match = TIME_REGEX.matchEntire(raw.trim()) ?: return null
        val hour = match.groupValues[1].toInt()
        val minute = match.groupValues[2].toInt()
        return LocalTime.of(hour, minute)
    }

    fun normalizeKind(raw: String?): String {
        val value = raw?.trim()?.lowercase() ?: return KIND_ONCE
        return when (value) {
            KIND_ONCE, "one_time", "onetime" -> KIND_ONCE
            KIND_DAILY, "everyday" -> KIND_DAILY
            KIND_WORKDAYS, "weekdays", "workday", "weekday" -> KIND_WORKDAYS
            KIND_WEEKENDS, "weekend" -> KIND_WEEKENDS
            KIND_CUSTOM -> KIND_CUSTOM
            KIND_CRON -> KIND_CRON
            else -> KIND_ONCE
        }
    }

    fun isRecurring(kind: String): Boolean = normalizeKind(kind) != KIND_ONCE

    /** 解析允许的星期集合（契约 0=周日 … 6=周六）；非法返回 null。 */
    fun resolveDays(kind: String, weekdays: List<Int>): Set<DayOfWeek>? {
        return when (normalizeKind(kind)) {
            KIND_ONCE, KIND_DAILY -> DayOfWeek.values().toSet()
            KIND_WORKDAYS -> setOf(
                DayOfWeek.MONDAY,
                DayOfWeek.TUESDAY,
                DayOfWeek.WEDNESDAY,
                DayOfWeek.THURSDAY,
                DayOfWeek.FRIDAY,
            )
            KIND_WEEKENDS -> setOf(DayOfWeek.SATURDAY, DayOfWeek.SUNDAY)
            KIND_CUSTOM -> {
                if (weekdays.isEmpty()) return null
                val out = LinkedHashSet<DayOfWeek>()
                for (raw in weekdays) {
                    if (raw !in 0..6) return null
                    // 契约 0=周日：java.time 里周日是 7。
                    out.add(DayOfWeek.of(if (raw == 0) 7 else raw))
                }
                if (out.isEmpty()) null else out
            }
            else -> null
        }
    }

    /**
     * 计算严格晚于 [afterMillis] 的下一次触发时刻（epoch ms）。
     *
     * - once：取下一次到达 time 的时刻，由调用方只调度一次；
     * - 时/星期非法返回 null。
     */
    fun nextTriggerAt(
        kind: String,
        time: String,
        weekdays: List<Int> = emptyList(),
        afterMillis: Long,
        zone: ZoneId = ZoneId.systemDefault(),
        cronExpr: String? = null,
    ): Long? {
        val normalized = normalizeKind(kind)
        if (normalized == KIND_CRON) {
            return ScheduleCron.nextTriggerAt(cronExpr, afterMillis, zone)
        }
        val localTime = parseTime(time) ?: return null
        val days = resolveDays(normalized, weekdays) ?: return null
        val baseDate = Instant.ofEpochMilli(afterMillis).atZone(zone).toLocalDate()
        for (offset in 0..7) {
            val date = baseDate.plusDays(offset.toLong())
            if (!days.contains(date.dayOfWeek)) continue
            val candidate = ZonedDateTime.of(date, localTime, zone)
            val millis = candidate.toInstant().toEpochMilli()
            if (millis > afterMillis) return millis
        }
        return null
    }

    /** 槽位字符串：本地时间 yyyy-MM-dd'T'HH:mm。 */
    fun formatSlot(triggerAt: Long, zone: ZoneId = ZoneId.systemDefault()): String =
        Instant.ofEpochMilli(triggerAt).atZone(zone).format(SLOT_FORMATTER)
}
