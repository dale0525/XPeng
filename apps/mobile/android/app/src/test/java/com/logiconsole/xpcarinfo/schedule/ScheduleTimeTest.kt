package com.logiconsole.xpcarinfo.schedule

import java.time.ZoneId
import java.time.ZonedDateTime
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class ScheduleTimeTest {
    private val shanghai: ZoneId = ZoneId.of("Asia/Shanghai")

    private fun millis(
        year: Int,
        month: Int,
        day: Int,
        hour: Int,
        minute: Int,
        zone: ZoneId = shanghai,
    ): Long = ZonedDateTime.of(year, month, day, hour, minute, 0, 0, zone).toInstant().toEpochMilli()

    @Test
    fun onceReturnsNextOccurrenceStrictlyAfterNow() {
        val before = millis(2027, 1, 2, 7, 0)
        assertEquals(
            millis(2027, 1, 2, 7, 30),
            ScheduleTime.nextTriggerAt("once", "07:30", afterMillis = before, zone = shanghai),
        )
        val exactly = millis(2027, 1, 2, 7, 30)
        assertEquals(
            millis(2027, 1, 3, 7, 30),
            ScheduleTime.nextTriggerAt("once", "07:30", afterMillis = exactly, zone = shanghai),
        )
    }

    @Test
    fun dailyCrossesMidnight() {
        val lateNight = millis(2027, 1, 2, 23, 50)
        assertEquals(
            millis(2027, 1, 3, 0, 10),
            ScheduleTime.nextTriggerAt("daily", "00:10", afterMillis = lateNight, zone = shanghai),
        )
    }

    @Test
    fun workdaysSkipsWeekend() {
        // 2027-01-01 是周五；契约 kind 为 workdays。
        val fridayMorning = millis(2027, 1, 1, 10, 0)
        assertEquals(
            millis(2027, 1, 4, 9, 0),
            ScheduleTime.nextTriggerAt("workdays", "09:00", afterMillis = fridayMorning, zone = shanghai),
        )
        // 兼容旧别名 weekdays/weekday/workday，不得降级为 once。
        for (alias in listOf("weekdays", "weekday", "workday")) {
            assertEquals(
                millis(2027, 1, 4, 9, 0),
                ScheduleTime.nextTriggerAt(alias, "09:00", afterMillis = fridayMorning, zone = shanghai),
            )
        }
    }

    @Test
    fun normalizeKindMapsWorkdaysAndAliases() {
        assertEquals("workdays", ScheduleTime.normalizeKind("workdays"))
        assertEquals("workdays", ScheduleTime.normalizeKind("weekdays"))
        assertEquals("workdays", ScheduleTime.normalizeKind("weekday"))
        assertEquals("workdays", ScheduleTime.normalizeKind("workday"))
        assertEquals("once", ScheduleTime.normalizeKind("once"))
        assertEquals("once", ScheduleTime.normalizeKind(null))
        assertEquals("once", ScheduleTime.normalizeKind(""))
        assertEquals("once", ScheduleTime.normalizeKind("unknown"))
        assertEquals("daily", ScheduleTime.normalizeKind("daily"))
        assertEquals("weekends", ScheduleTime.normalizeKind("weekends"))
        assertEquals("custom", ScheduleTime.normalizeKind("custom"))
        assertTrue(ScheduleTime.isRecurring("workdays"))
        assertTrue(ScheduleTime.isRecurring("weekdays"))
        assertTrue(ScheduleTime.isRecurring("daily"))
        assertTrue(ScheduleTime.isRecurring("weekends"))
        assertTrue(ScheduleTime.isRecurring("custom"))
        assertFalse(ScheduleTime.isRecurring("once"))
    }

    @Test
    fun weekendsPicksSaturdayFromFriday() {
        val fridayMorning = millis(2027, 1, 1, 10, 0)
        assertEquals(
            millis(2027, 1, 2, 9, 0),
            ScheduleTime.nextTriggerAt("weekends", "09:00", afterMillis = fridayMorning, zone = shanghai),
        )
    }

    @Test
    fun customWeekdaysUsesZeroAsSunday() {
        val fridayMorning = millis(2027, 1, 1, 10, 0)
        assertEquals(
            millis(2027, 1, 3, 9, 0),
            ScheduleTime.nextTriggerAt(
                "custom",
                "09:00",
                weekdays = listOf(0),
                afterMillis = fridayMorning,
                zone = shanghai,
            ),
        )
        val mondayMorning = millis(2027, 1, 4, 10, 0)
        assertEquals(
            millis(2027, 1, 6, 9, 0),
            ScheduleTime.nextTriggerAt(
                "custom",
                "09:00",
                weekdays = listOf(1, 3),
                afterMillis = mondayMorning,
                zone = shanghai,
            ),
        )
    }

    @Test
    fun invalidTimeOrWeekdaysReturnsNull() {
        val now = millis(2027, 1, 2, 10, 0)
        assertNull(ScheduleTime.nextTriggerAt("daily", "24:00", afterMillis = now, zone = shanghai))
        assertNull(ScheduleTime.nextTriggerAt("daily", "9:00", afterMillis = now, zone = shanghai))
        assertNull(ScheduleTime.nextTriggerAt("daily", "07:60", afterMillis = now, zone = shanghai))
        assertNull(ScheduleTime.nextTriggerAt("custom", "09:00", weekdays = emptyList(), afterMillis = now, zone = shanghai))
        assertNull(ScheduleTime.nextTriggerAt("custom", "09:00", weekdays = listOf(7), afterMillis = now, zone = shanghai))
    }

    @Test
    fun dailyHandlesMonthEndAndLeapFebruary29() {
        val feb28Leap = millis(2028, 2, 28, 10, 0)
        assertEquals(
            millis(2028, 2, 29, 9, 0),
            ScheduleTime.nextTriggerAt("daily", "09:00", afterMillis = feb28Leap, zone = shanghai),
        )
        val feb29Leap = millis(2028, 2, 29, 10, 0)
        assertEquals(
            millis(2028, 3, 1, 9, 0),
            ScheduleTime.nextTriggerAt("daily", "09:00", afterMillis = feb29Leap, zone = shanghai),
        )
        val feb28NonLeap = millis(2027, 2, 28, 10, 0)
        assertEquals(
            millis(2027, 3, 1, 9, 0),
            ScheduleTime.nextTriggerAt("daily", "09:00", afterMillis = feb28NonLeap, zone = shanghai),
        )
    }

    @Test
    fun timezoneBoundaryUsesLocalCalendarDate() {
        // 上海本地 2027-01-01 23:50（UTC 15:50）：下一次本地 00:10 应落在本地次日。
        val localLate = millis(2027, 1, 1, 23, 50, shanghai)
        val nextLocal = ScheduleTime.nextTriggerAt("daily", "00:10", afterMillis = localLate, zone = shanghai)
        assertEquals(millis(2027, 1, 2, 0, 10, shanghai), nextLocal)
        assertEquals("2027-01-02T00:10", ScheduleTime.formatSlot(nextLocal!!, shanghai))

        // 同一时刻按 UTC 计算，下一次 UTC 00:10 比上海本地 00:10 晚整 8 小时（时区边界）。
        val utc = ZoneId.of("UTC")
        val nextUtc = ScheduleTime.nextTriggerAt("daily", "00:10", afterMillis = localLate, zone = utc)
        assertEquals(millis(2027, 1, 2, 0, 10, utc), nextUtc)
        assertEquals(8 * 3600_000L, nextUtc!! - nextLocal)
    }

    @Test
    fun dstGapResolvesToValidInstant() {
        val newYork = ZoneId.of("America/New_York")
        // 2027-03-14 02:30 处于春季夏令时跳变缺口，java.time 会前推到合法时刻。
        val after = ZonedDateTime.of(2027, 3, 14, 1, 0, 0, 0, newYork).toInstant().toEpochMilli()
        val next = ScheduleTime.nextTriggerAt("daily", "02:30", afterMillis = after, zone = newYork)
        assertNotNull(next)
        assertTrue(next!! > after)
        val expected = ZonedDateTime.of(2027, 3, 14, 2, 30, 0, 0, newYork).toInstant().toEpochMilli()
        assertEquals(expected, next)
    }

    @Test
    fun alarmPlannerAdvancesRecurringAndStopsOnce() {
        val entry = ScheduleAlarmEntry(
            taskId = "task-1",
            triggerAt = millis(2027, 1, 2, 7, 30),
            slot = "2027-01-02T07:30",
            triggerKind = "daily",
            time = "07:30",
        )
        val now = millis(2027, 1, 2, 8, 0)
        val next = ScheduleAlarmPlanner.nextEntry(entry, now, shanghai)
        assertNotNull(next)
        assertEquals(millis(2027, 1, 3, 7, 30), next!!.triggerAt)
        assertEquals("2027-01-03T07:30", next.slot)

        val once = entry.copy(triggerKind = "once")
        assertNull(ScheduleAlarmPlanner.nextEntry(once, now, shanghai))
    }

    @Test
    fun alarmPlannerHandlesEarlyTriggerAndClockRollback() {
        val entry = ScheduleAlarmEntry(
            taskId = "task-1",
            triggerAt = millis(2027, 1, 2, 7, 30),
            slot = "2027-01-02T07:30",
            triggerKind = "workdays",
            time = "07:30",
        )
        // 提前触发（now 早于原定 triggerAt）：基准取 maxOf(now, triggerAt)，推进到下一个工作日。
        val early = ScheduleAlarmPlanner.nextEntry(entry, millis(2027, 1, 2, 7, 20), shanghai)
        assertNotNull(early)
        assertEquals(millis(2027, 1, 4, 7, 30), early!!.triggerAt)
        assertEquals("2027-01-04T07:30", early.slot)

        // 时钟回拨（now 大幅早于 triggerAt）同样不得原地循环回当前槽位。
        val rolledBack = ScheduleAlarmPlanner.nextEntry(entry, millis(2026, 12, 31, 7, 30), shanghai)
        assertNotNull(rolledBack)
        assertEquals(millis(2027, 1, 4, 7, 30), rolledBack!!.triggerAt)
        assertTrue(rolledBack.triggerAt > entry.triggerAt)
    }

    @Test
    fun cronKindDelegatesToScheduleCronAndAdvancesPlanner() {
        val after = millis(2026, 3, 6, 7, 30)
        val expected = millis(2026, 3, 9, 7, 0)
        assertEquals(
            expected,
            ScheduleTime.nextTriggerAt(
                "cron",
                time = "",
                afterMillis = after,
                zone = shanghai,
                cronExpr = "0 7 * * 1-5",
            ),
        )
        assertNull(ScheduleTime.nextTriggerAt("cron", time = "", afterMillis = after, zone = shanghai))
        assertNull(
            ScheduleTime.nextTriggerAt(
                "cron",
                time = "",
                afterMillis = after,
                zone = shanghai,
                cronExpr = "60 7 * * *",
            ),
        )
        assertEquals("cron", ScheduleTime.normalizeKind("cron"))
        assertTrue(ScheduleTime.isRecurring("cron"))

        val entry = ScheduleAlarmEntry(
            taskId = "task-cron",
            triggerAt = expected,
            slot = "2026-03-09T07:00",
            triggerKind = "cron",
            cronExpr = "0 7 * * 1-5",
        )
        val next = ScheduleAlarmPlanner.nextEntry(entry, expected, shanghai)
        assertNotNull(next)
        assertEquals(millis(2026, 3, 10, 7, 0), next!!.triggerAt)
        assertEquals("2026-03-10T07:00", next.slot)
        assertEquals("0 7 * * 1-5", next.cronExpr)
    }

    @Test
    fun onceIsRecognizedForCompatButNeverScheduled() {
        assertEquals("once", ScheduleTime.normalizeKind("once"))
        assertEquals("once", ScheduleTime.normalizeKind("one_time"))
        assertEquals("once", ScheduleTime.normalizeKind("onetime"))
        assertFalse(ScheduleTime.isRecurring("once"))
        assertFalse(ScheduleTime.isRecurring("one_time"))
        // 即使 triggerAt 在未来，once 也不再由 planner 推进/续排。
        val futureOnce = ScheduleAlarmEntry(
            taskId = "task-once",
            triggerAt = millis(2027, 1, 2, 7, 30),
            slot = "2027-01-02T07:30",
            triggerKind = "once",
            time = "07:30",
        )
        assertNull(ScheduleAlarmPlanner.nextEntry(futureOnce, millis(2027, 1, 1, 0, 0), shanghai))
        // cron 表达式缺失/非法时返回 null，绝不崩溃。
        assertNull(
            ScheduleTime.nextTriggerAt(
                "cron",
                time = "07:30",
                afterMillis = millis(2027, 1, 2, 7, 0),
                zone = shanghai,
                cronExpr = null,
            ),
        )
    }
}
