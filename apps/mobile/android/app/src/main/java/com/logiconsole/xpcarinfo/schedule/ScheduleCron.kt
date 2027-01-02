package com.logiconsole.xpcarinfo.schedule

import java.math.BigInteger
import java.time.Instant
import java.time.LocalDateTime
import java.time.LocalTime
import java.time.ZoneId

/**
 * 纯函数 5 段 Cron 解析与下一次触发时刻计算（零新依赖，基于 `java.time`）。
 *
 * 语义唯一真源：`packages/protocol/src/schedule-cron-vectors.json` 的 `spec`。
 * - 格式：`minute hour dom month dow`，`\s+` 分隔，允许首尾空白。
 * - 字段：`*`、整数、`,` 列表、`-` 范围、`/` 正整数步长（左值仅 `*` 或 `a-b`）。
 * - DOM/DOW 原始文本均非 `*` 时按标准 Vixie Cron OR 并集；否则由非 `*` 一方决定。
 * - 本地时区转换遵循 `LocalDateTime.atZone(zone)`：春季缺口顺延、秋季重叠取首次出现，
 *   只返回严格大于 `afterMillis` 的瞬时；8 年内无命中返回 `E_CRON_NO_OCCURRENCE`。
 */
object ScheduleCron {
    const val E_CRON_FIELD_COUNT = "E_CRON_FIELD_COUNT"
    const val E_CRON_OUT_OF_RANGE = "E_CRON_OUT_OF_RANGE"
    const val E_CRON_RANGE_ORDER = "E_CRON_RANGE_ORDER"
    const val E_CRON_STEP_INVALID = "E_CRON_STEP_INVALID"
    const val E_CRON_SYNTAX = "E_CRON_SYNTAX"
    const val E_CRON_NO_OCCURRENCE = "E_CRON_NO_OCCURRENCE"

    val ERROR_CODES: List<String> = listOf(
        E_CRON_FIELD_COUNT,
        E_CRON_OUT_OF_RANGE,
        E_CRON_RANGE_ORDER,
        E_CRON_STEP_INVALID,
        E_CRON_SYNTAX,
        E_CRON_NO_OCCURRENCE,
    )

    sealed class Result {
        data class Next(val nextMillis: Long) : Result()
        data class Failure(val errorCode: String, val message: String = errorCode) : Result()
    }

    private data class FieldSpec(val min: Int, val max: Int)

    private sealed class FieldResult {
        data class Ok(val values: Set<Int>) : FieldResult()
        data class Error(val code: String) : FieldResult()
    }

    private data class ParsedCron(
        val minutes: List<Int>,
        val hours: List<Int>,
        val doms: Set<Int>,
        val months: Set<Int>,
        val dows: Set<Int>,
        val domRestricted: Boolean,
        val dowRestricted: Boolean,
    )

    private val MINUTE = FieldSpec(0, 59)
    private val HOUR = FieldSpec(0, 23)
    private val DOM = FieldSpec(1, 31)
    private val MONTH = FieldSpec(1, 12)
    private val DOW = FieldSpec(0, 7)

    private val WHITESPACE = Regex("\\s+")
    private val DIGITS = Regex("^\\d+$")
    private val RANGE = Regex("^\\d+-\\d+$")
    private val MAX_STEP = BigInteger.valueOf(Int.MAX_VALUE.toLong())

    /**
     * 解析并计算严格晚于 [afterMillis] 的下一次触发时刻。
     * 任何校验/无命中错误均通过 [Result.Failure] 携带统一错误码返回，绝不抛异常。
     */
    fun evaluate(
        expr: String?,
        afterMillis: Long,
        zone: ZoneId = ZoneId.systemDefault(),
    ): Result {
        if (expr == null) return Result.Failure(E_CRON_FIELD_COUNT, "cron 表达式缺失")
        val trimmed = expr.trim()
        if (trimmed.isEmpty()) return Result.Failure(E_CRON_FIELD_COUNT, "cron 表达式为空")
        // 校验顺序：@ 宏优先于字段数判断。
        if (trimmed.startsWith("@")) return Result.Failure(E_CRON_SYNTAX, "不支持 @ 宏")
        val rawFields = trimmed.split(WHITESPACE)
        if (rawFields.size != 5) {
            return Result.Failure(E_CRON_FIELD_COUNT, "cron 表达式必须为 5 段")
        }

        val minuteResult = parseField(rawFields[0], MINUTE)
        if (minuteResult is FieldResult.Error) return Result.Failure(minuteResult.code)
        val hourResult = parseField(rawFields[1], HOUR)
        if (hourResult is FieldResult.Error) return Result.Failure(hourResult.code)
        val domResult = parseField(rawFields[2], DOM)
        if (domResult is FieldResult.Error) return Result.Failure(domResult.code)
        val monthResult = parseField(rawFields[3], MONTH)
        if (monthResult is FieldResult.Error) return Result.Failure(monthResult.code)
        val dowResult = parseField(rawFields[4], DOW)
        if (dowResult is FieldResult.Error) return Result.Failure(dowResult.code)

        val parsed = ParsedCron(
            minutes = (minuteResult as FieldResult.Ok).values.sorted(),
            hours = (hourResult as FieldResult.Ok).values.sorted(),
            doms = (domResult as FieldResult.Ok).values,
            months = (monthResult as FieldResult.Ok).values,
            // DOW 0 与 7 均映射周日（规范化到 0..6）。
            dows = (dowResult as FieldResult.Ok).values.map { if (it == 7) 0 else it }.toSet(),
            domRestricted = rawFields[2] != "*",
            dowRestricted = rawFields[4] != "*",
        )
        val next = nextOccurrence(parsed, afterMillis, zone)
            ?: return Result.Failure(E_CRON_NO_OCCURRENCE, "8 年内无匹配触发时刻")
        return Result.Next(next)
    }

    /** 返回严格晚于 [afterMillis] 的下一次触发时刻；非法或无命中返回 null。 */
    fun nextTriggerAt(
        expr: String?,
        afterMillis: Long,
        zone: ZoneId = ZoneId.systemDefault(),
    ): Long? = when (val result = evaluate(expr, afterMillis, zone)) {
        is Result.Next -> result.nextMillis
        is Result.Failure -> null
    }

    /** 返回统一错误码；合法且有命中返回 null。 */
    fun validate(
        expr: String?,
        afterMillis: Long = System.currentTimeMillis(),
        zone: ZoneId = ZoneId.systemDefault(),
    ): String? = when (val result = evaluate(expr, afterMillis, zone)) {
        is Result.Next -> null
        is Result.Failure -> result.errorCode
    }

    fun isValid(
        expr: String?,
        afterMillis: Long = System.currentTimeMillis(),
        zone: ZoneId = ZoneId.systemDefault(),
    ): Boolean = validate(expr, afterMillis, zone) == null

    private fun parseField(raw: String, spec: FieldSpec): FieldResult {
        val items = raw.split(",")
        if (items.any { it.isEmpty() }) return FieldResult.Error(E_CRON_SYNTAX)
        val values = LinkedHashSet<Int>()
        for (item in items) {
            if (item.contains('/')) {
                val slash = item.indexOf('/')
                val left = item.substring(0, slash)
                val stepText = item.substring(slash + 1)
                // 步长校验优先于左侧/结构语法校验。
                if (!DIGITS.matches(stepText)) return FieldResult.Error(E_CRON_STEP_INVALID)
                val stepBig = runCatching { BigInteger(stepText) }.getOrNull()
                    ?: return FieldResult.Error(E_CRON_STEP_INVALID)
                if (stepBig <= BigInteger.ZERO) return FieldResult.Error(E_CRON_STEP_INVALID)
                if (left != "*" && !RANGE.matches(left)) {
                    return FieldResult.Error(E_CRON_STEP_INVALID)
                }
                val step = if (stepBig > MAX_STEP) Int.MAX_VALUE else stepBig.toInt()
                val start: Int
                val end: Int
                if (left == "*") {
                    start = spec.min
                    end = spec.max
                } else {
                    val parts = left.split("-")
                    start = parts[0].toIntOrNull() ?: return FieldResult.Error(E_CRON_OUT_OF_RANGE)
                    end = parts[1].toIntOrNull() ?: return FieldResult.Error(E_CRON_OUT_OF_RANGE)
                }
                if (start !in spec.min..spec.max || end !in spec.min..spec.max) {
                    return FieldResult.Error(E_CRON_OUT_OF_RANGE)
                }
                if (start > end) return FieldResult.Error(E_CRON_RANGE_ORDER)
                var value = start
                while (value <= end) {
                    values.add(value)
                    val next = value.toLong() + step.toLong()
                    if (next > Int.MAX_VALUE) break
                    value = next.toInt()
                }
            } else {
                when {
                    item == "*" -> {
                        for (value in spec.min..spec.max) values.add(value)
                    }
                    DIGITS.matches(item) -> {
                        val value = item.toIntOrNull() ?: return FieldResult.Error(E_CRON_OUT_OF_RANGE)
                        if (value !in spec.min..spec.max) {
                            return FieldResult.Error(E_CRON_OUT_OF_RANGE)
                        }
                        values.add(value)
                    }
                    RANGE.matches(item) -> {
                        val parts = item.split("-")
                        val start = parts[0].toIntOrNull() ?: return FieldResult.Error(E_CRON_OUT_OF_RANGE)
                        val end = parts[1].toIntOrNull() ?: return FieldResult.Error(E_CRON_OUT_OF_RANGE)
                        if (start !in spec.min..spec.max || end !in spec.min..spec.max) {
                            return FieldResult.Error(E_CRON_OUT_OF_RANGE)
                        }
                        if (start > end) return FieldResult.Error(E_CRON_RANGE_ORDER)
                        for (value in start..end) values.add(value)
                    }
                    else -> return FieldResult.Error(E_CRON_SYNTAX)
                }
            }
        }
        return FieldResult.Ok(values)
    }

    private fun nextOccurrence(cron: ParsedCron, afterMillis: Long, zone: ZoneId): Long? {
        val afterDate = Instant.ofEpochMilli(afterMillis).atZone(zone).toLocalDate()
        val limitDate = afterDate.plusYears(8)
        var date = afterDate
        while (!date.isAfter(limitDate)) {
            if (matchesDate(cron, date)) {
                // 本地墙钟顺序（hour 再 minute）枚举，并按瞬时去重（春季缺口）。
                val seenMillis = HashSet<Long>()
                for (hour in cron.hours) {
                    for (minute in cron.minutes) {
                        val local = LocalDateTime.of(date, LocalTime.of(hour, minute))
                        val millis = local.atZone(zone).toInstant().toEpochMilli()
                        if (!seenMillis.add(millis)) continue
                        if (millis > afterMillis) return millis
                    }
                }
            }
            date = date.plusDays(1)
        }
        return null
    }

    private fun matchesDate(cron: ParsedCron, date: java.time.LocalDate): Boolean {
        if (date.monthValue !in cron.months) return false
        val domMatches = date.dayOfMonth in cron.doms
        // java.time: Monday=1..Sunday=7；cron: Sunday=0..Saturday=6。
        val cronDow = date.dayOfWeek.value % 7
        val dowMatches = cronDow in cron.dows
        return when {
            cron.domRestricted && cron.dowRestricted -> domMatches || dowMatches
            cron.domRestricted -> domMatches
            cron.dowRestricted -> dowMatches
            else -> true
        }
    }
}
