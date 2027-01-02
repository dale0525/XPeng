package com.logiconsole.xpcarinfo.schedule

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class ScheduleReliabilityTest {
    @Test
    fun allCapabilitiesAvailableIsOk() {
        val status = ScheduleReliability.evaluate(
            exactAlarmAllowed = true,
            notificationPermissionGranted = true,
            notificationsEnabled = true,
            batteryOptimizationIgnored = true,
        )
        assertEquals("ok", status.level)
        assertTrue(status.notificationsUsable)
        assertTrue(status.onTimeCapable)
    }

    @Test
    fun missingExactAlarmDegradesToInexact() {
        val status = ScheduleReliability.evaluate(true, true, true, true).copy(exactAlarmAllowed = false)
        assertEquals("degraded", status.level)
        assertFalse(status.onTimeCapable)
        assertTrue(status.notificationsUsable)
    }

    @Test
    fun missingNotificationPermissionDegrades() {
        val status = ScheduleReliability.evaluate(true, false, true, true)
        assertEquals("degraded", status.level)
        assertFalse(status.notificationsUsable)
    }

    @Test
    fun notificationsDisabledDegrades() {
        val status = ScheduleReliability.evaluate(true, true, false, true)
        assertEquals("degraded", status.level)
        assertFalse(status.notificationsUsable)
    }

    @Test
    fun batteryOptimizationNotIgnoredDegrades() {
        val status = ScheduleReliability.evaluate(true, true, true, false)
        assertEquals("degraded", status.level)
        assertFalse(status.onTimeCapable)
    }

    @Test
    fun exactAlarmAndNotificationsBothUnavailableIsBlocked() {
        assertEquals("blocked", ScheduleReliability.evaluate(false, false, true, true).level)
        assertEquals("blocked", ScheduleReliability.evaluate(false, true, false, true).level)
        assertEquals("blocked", ScheduleReliability.evaluate(false, false, false, false).level)
    }

    @Test
    fun slotDedupeClaimsOnceAndExpiresAfterRetention() {
        val slots = mutableMapOf<String, Long>()
        val key = ScheduleDedupe.slotKey("task-1", "2027-01-02T07:30", "VIN123")
        assertTrue(ScheduleDedupe.claim(slots, key, now = 1000L))
        assertFalse(ScheduleDedupe.claim(slots, key, now = 2000L))
        assertTrue(ScheduleDedupe.isClaimed(slots, key, now = 2000L))
        val later = 1000L + ScheduleDedupe.SLOT_RETENTION_MS + 1L
        assertFalse(ScheduleDedupe.isClaimed(slots, key, now = later))
        assertTrue(ScheduleDedupe.claim(slots, key, now = later))
    }

    @Test
    fun slotKeyAvoidsDelimiterCollision() {
        assertFalse(
            ScheduleDedupe.slotKey("a|b", "c", "v") == ScheduleDedupe.slotKey("a", "b|c", "v"),
        )
        // 与 JS JSON.stringify([taskId, slot, vin]) 逐字对齐。
        assertEquals(
            "[\"task-1\",\"2027-01-02T07:30\",\"VIN123\"]",
            ScheduleDedupe.slotKey("task-1", "2027-01-02T07:30", "VIN123"),
        )
    }

    @Test
    fun triggerGateValidatesAlarmAndTask() {
        val alarm = ScheduleAlarmEntry("task-1", 1000L, "slot-1")
        val task = ScheduleTaskInfo("task-1", "VIN", "uid-1", "title", enabled = true)
        assertTrue(ScheduleTriggerGate.validate(alarm, "slot-1", task) is ScheduleTriggerDecision.Proceed)
        assertEquals("missing_alarm", (ScheduleTriggerGate.validate(null, "slot-1", task) as ScheduleTriggerDecision.Reject).reason)
        assertEquals("alarm_disabled", (ScheduleTriggerGate.validate(alarm.copy(enabled = false), "slot-1", task) as ScheduleTriggerDecision.Reject).reason)
        assertEquals("slot_mismatch", (ScheduleTriggerGate.validate(alarm, "slot-2", task) as ScheduleTriggerDecision.Reject).reason)
        assertEquals("missing_task", (ScheduleTriggerGate.validate(alarm, "slot-1", null) as ScheduleTriggerDecision.Reject).reason)
        assertEquals("task_disabled", (ScheduleTriggerGate.validate(alarm, "slot-1", task.copy(enabled = false)) as ScheduleTriggerDecision.Reject).reason)
        assertEquals("invalid_task", (ScheduleTriggerGate.validate(alarm, "slot-1", task.copy(vin = "")) as ScheduleTriggerDecision.Reject).reason)
    }
}
