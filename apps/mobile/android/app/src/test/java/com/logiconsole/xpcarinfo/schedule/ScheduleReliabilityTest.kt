package com.logiconsole.xpcarinfo.schedule

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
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
        assertEquals(
            "trigger_mismatch",
            (
                ScheduleTriggerGate.validate(
                    alarm.copy(triggerId = "trigger-a"),
                    "slot-1",
                    task,
                    intentTriggerId = "trigger-b",
                ) as ScheduleTriggerDecision.Reject
            ).reason,
        )
    }

    private class MemoryPrefs : AutomationEventHistoryStore.Storage, ScheduleStore.KeyValueStorage {
        val values = mutableMapOf<String, String>()
        var failWrites: Boolean = false

        override fun getString(key: String): String? = values[key]

        override fun putString(key: String, value: String): Boolean {
            if (failWrites) return false
            values[key] = value
            return true
        }

        override fun remove(key: String): Boolean {
            values.remove(key)
            return true
        }
    }

    @Test
    fun alarmV2CompositeKeyEncodingAndReservedPrefix() {
        val key = ScheduleAlarmKeys.encodeKeyV2("task-1", "trigger-2")
        assertEquals("alarms.v2:[\"task-1\",\"trigger-2\"]", key)
        assertEquals("task-1" to "trigger-2", ScheduleAlarmKeys.parseKeyV2(key))
        assertNull(ScheduleAlarmKeys.encodeKeyV2("alarms.v2:bad", "trigger-2"))
        assertNull(ScheduleAlarmKeys.parseKeyV2("alarms.v1:not-json"))
        assertNull(ScheduleAlarmKeys.parseKeyV2("task-1"))
        assertTrue(isValidLegacyScheduleAlarmTaskId("task-1"))
        assertFalse(isValidLegacyScheduleAlarmTaskId("alarms.v2:[\"task-1\",\"default\"]"))
        assertEquals("default", ScheduleAlarmKeys.normalizeTriggerId("  "))
    }

    @Test
    fun alarmV1MigrationDropsOnceAndPrefersV2CompositeKey() {
        val legacy = ScheduleAlarmEntry(
            taskId = "legacy-once",
            triggerAt = 1000L,
            slot = "2027-01-02T07:30",
            triggerKind = "once",
            time = "07:30",
        )
        val v1 = listOf(
            legacy,
            ScheduleAlarmEntry(
                taskId = "task-2",
                triggerAt = 1000L,
                slot = "2027-01-02T07:30",
                triggerKind = "daily",
                time = "07:30",
                title = "v1",
            ),
        )
        val v2 = listOf(
            ScheduleAlarmEntry(
                taskId = "task-2",
                triggerId = "default",
                triggerAt = 1000L,
                slot = "2027-01-02T07:30",
                triggerKind = "daily",
                time = "07:30",
                title = "v2",
            ),
        )
        val result = ScheduleAlarmMigration.migrate(v1, v2)
        assertEquals(listOf("legacy-once"), result.droppedOnceTaskIds)
        assertEquals(1, result.alarms.size)
        assertEquals("task-2", result.alarms[0].taskId)
        assertEquals("v2", result.alarms[0].title)
        assertEquals("default", result.alarms[0].triggerId)
    }

    @Test
    fun alarmSlotKeyIncludesTriggerIdWhenPresent() {
        assertEquals(
            "[\"task-1\",\"2027-01-02T07:30\",\"VIN123\",\"trigger-a\"]",
            ScheduleDedupe.slotKey("task-1", "2027-01-02T07:30", "VIN123", "trigger-a"),
        )
        assertEquals(
            "[\"task-1\",\"2027-01-02T07:30\",\"VIN123\"]",
            ScheduleDedupe.slotKey("task-1", "2027-01-02T07:30", "VIN123", null),
        )
    }

    @Test
    fun scheduleStoreDualReadsV1MigratesToV2AndDropsOnce() {
        val prefs = MemoryPrefs()
        prefs.values["alarms.v1"] =
            "[{\"taskId\":\"legacy-once\",\"triggerAt\":1000,\"slot\":\"s1\",\"triggerKind\":\"once\",\"time\":\"07:30\"}," +
                "{\"taskId\":\"legacy-daily\",\"triggerAt\":1000,\"slot\":\"s2\",\"triggerKind\":\"daily\",\"time\":\"07:30\"}]"
        val store = ScheduleStore.createForTest(prefs)
        val alarms = store.listAlarms()
        assertEquals(1, alarms.size)
        assertEquals("legacy-daily", alarms[0].taskId)
        assertEquals("default", alarms[0].triggerId)
        assertNotNull(prefs.values["alarms.v2"])
        assertNull(prefs.values["alarms.v1"])
        val multi = store.upsertAlarm(
            alarms[0].copy(taskId = "legacy-daily", triggerId = "trigger-2", slot = "s3"),
        )
        assertEquals("trigger-2", multi.triggerId)
        assertEquals(2, store.listAlarms().size)
        assertTrue(store.removeAlarm("legacy-daily", "trigger-2"))
        assertEquals(1, store.listAlarms().size)
        assertTrue(store.claimSlot("t", "slot", "vin", "a", now = 1000L))
        assertTrue(store.claimSlot("t", "slot", "vin", "b", now = 1000L))
        assertFalse(store.claimSlot("t", "slot", "vin", "a", now = 1000L))
    }

    @Test
    fun eventHistoryRingBufferCursorAndMonotonicCursor() {
        val storage = MemoryPrefs()
        val store = AutomationEventHistoryStore(storage, maxEntries = 3)
        assertTrue(store.commit(AutomationEventHistoryStore.Entry("e1", "ble", "connected", 100L)))
        assertTrue(store.commit(AutomationEventHistoryStore.Entry("e2", "ble", "connected", 200L)))
        assertTrue(store.commit(AutomationEventHistoryStore.Entry("e3", "poll", "vehicle", 200L)))
        assertTrue(store.append(AutomationEventHistoryStore.Entry("e4", "phone", "wifi", 300L)))
        assertTrue(store.append(AutomationEventHistoryStore.Entry("e5", "alarm", "time", 400L)))
        assertEquals(3, store.list().entries.size)
        val first = store.list(AutomationEventHistoryStore.Query(limit = 2))
        assertEquals(listOf("e3", "e4"), first.entries.map { it.eventId })
        assertNotNull(first.nextCursor)
        val second = store.list(
            AutomationEventHistoryStore.Query(cursor = first.nextCursor, limit = 2),
        )
        assertEquals(listOf("e5"), second.entries.map { it.eventId })
        assertNull(second.nextCursor)
        assertEquals("e4", store.read("e4")?.eventId)
        assertTrue(store.setCursor(AutomationEventHistoryStore.Cursor(300L, "e4")))
        assertFalse(store.setCursor(AutomationEventHistoryStore.Cursor(200L, "e3")))
        assertEquals("e4", store.getCursor()?.eventId)
        assertTrue(store.clear())
        assertNull(store.getCursor())
        assertTrue(store.list().entries.isEmpty())
    }
}
