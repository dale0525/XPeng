package com.logiconsole.xpcarinfo.schedule

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File

class PollingAutomationHandlerTest {
    private class FakeBackend(
        var currentTime: Long = 1_000_000L,
    ) : PollingBackend {
        var state: PollState = PollState()
        var gate: Set<String>? = null
        val metas = mutableMapOf<String, PollTaskMeta>()
        val ops = mutableListOf<String>()
        val dispatches = mutableListOf<Pair<String, Map<String, Any?>>>()
        var scheduleResult: Boolean = true
        var dispatchResult: Boolean = true
        var saveResult: Boolean = true

        override fun now(): Long = currentTime

        override fun loadState(): PollState = state

        override fun saveState(state: PollState): Boolean {
            if (!saveResult) return false
            this.state = state
            ops.add("save")
            return true
        }

        override fun enabledPollTaskIds(): Set<String>? = gate

        override fun taskMeta(taskId: String): PollTaskMeta? = metas[taskId]

        override fun scheduleAlarm(triggerAt: Long, taskId: String, triggerId: String?): Boolean {
            ops.add("schedule:$triggerAt:$taskId:${triggerId.orEmpty()}")
            return scheduleResult
        }

        override fun cancelAlarm(): Boolean {
            ops.add("cancel")
            return true
        }

        override fun dispatch(eventType: String, payload: Map<String, Any?>): Boolean {
            dispatches.add(eventType to payload)
            return dispatchResult
        }
    }

    private fun withBackend(backend: FakeBackend, block: () -> Unit) {
        PollingAutomationHandler.setBackendForTest(backend)
        try {
            block()
        } finally {
            PollingAutomationHandler.setBackendForTest(null)
        }
    }

    private fun readMainSource(fileName: String): String {
        var dir: File? = File(System.getProperty("user.dir")).absoluteFile
        val relative = "src/main/java/com/logiconsole/xpcarinfo/schedule/$fileName"
        repeat(8) {
            val current = dir ?: return@repeat
            val direct = File(current, relative)
            if (direct.exists()) return direct.readText()
            val nested = File(current, "apps/mobile/android/app/$relative")
            if (nested.exists()) return nested.readText()
            dir = current.parentFile
        }
        error("无法定位 $fileName")
    }

    @Test
    fun defaultIntervalIs30AndSupportedIntervalsScheduleSingleAlarm() {
        for (interval in listOf(15, 30, 60)) {
            val backend = FakeBackend(currentTime = 1_000_000L)
            withBackend(backend) {
                assertTrue(
                    PollingAutomationHandler.schedulePoll("task-$interval", "trigger-1", interval),
                )
                val task = backend.state.tasks.single()
                assertEquals(interval, task.intervalMinutes)
                assertEquals(1_000_000L + interval * 60_000L, task.nextPollAt)
                assertEquals(task.nextPollAt, backend.state.nextPollAt)
                assertTrue(backend.ops.contains("schedule:${task.nextPollAt}:task-$interval:trigger-1"))
                val status = PollingAutomationHandler.getPollStatus()
                assertEquals(true, status["supported"])
                assertEquals(true, status["scheduled"])
                assertEquals(listOf("task-$interval"), status["taskIds"])
                assertEquals(interval, status["intervalMinutes"])
            }
        }

        val defaultBackend = FakeBackend(currentTime = 2_000_000L)
        withBackend(defaultBackend) {
            assertTrue(PollingAutomationHandler.schedulePoll("task-default", null))
            assertEquals(30, defaultBackend.state.tasks.single().intervalMinutes)
            assertEquals(
                2_000_000L + 30 * 60_000L,
                defaultBackend.state.nextPollAt,
            )
        }
    }

    @Test
    fun rejectsIntervalsBelow15AndUnsupportedIntervals() {
        for (bad in listOf(-15, 0, 5, 14, 45, 90)) {
            val backend = FakeBackend()
            withBackend(backend) {
                assertFalse(
                    "interval=$bad 必须被拒绝",
                    PollingAutomationHandler.schedulePoll("task-1", null, bad),
                )
                assertTrue(backend.state.tasks.isEmpty())
                assertNull(backend.state.nextPollAt)
                assertTrue(backend.ops.isEmpty())
                val status = PollingAutomationHandler.getPollStatus()
                assertEquals(false, status["scheduled"])
                assertEquals(emptyList<String>(), status["taskIds"])
            }
        }
    }

    @Test
    fun rescheduleCancelsOldSingleAlarmBeforeReplacingIt() {
        val backend = FakeBackend(currentTime = 1_000_000L)
        withBackend(backend) {
            assertTrue(PollingAutomationHandler.schedulePoll("task-1", null, 30))
            backend.currentTime = 1_500_000L
            assertTrue(PollingAutomationHandler.schedulePoll("task-1", null, 15))

            // 每次重排必须先取消旧单闹钟，再只注册一个新闹钟。
            val schedules = backend.ops.filter { it.startsWith("schedule:") }
            assertEquals(2, schedules.size)
            assertEquals("cancel", backend.ops[0])
            assertEquals("schedule", backend.ops[1].substringBefore(':'))
            assertEquals(1, backend.state.tasks.size)
            val task = backend.state.tasks.single()
            assertEquals(15, task.intervalMinutes)
            assertEquals(1_500_000L + 15 * 60_000L, task.nextPollAt)

            // 多任务共享唯一单闹钟，取最早到期任务。
            backend.currentTime = 1_600_000L
            assertTrue(PollingAutomationHandler.schedulePoll("task-2", "t2", 60))
            val status = PollingAutomationHandler.getPollStatus()
            assertEquals(listOf("task-1", "task-2"), status["taskIds"])
            assertEquals(15, status["intervalMinutes"])
            assertEquals(task.nextPollAt, status["nextPollAt"])
            assertEquals(2, backend.state.tasks.size)
            val lastSchedule = backend.ops.last { it.startsWith("schedule:") }
            assertTrue(lastSchedule.startsWith("schedule:${task.nextPollAt}:task-1:"))
        }
    }

    @Test
    fun productionAlarmUsesSetAndAllowWhileIdleNotExactAlarm() {
        val source = readMainSource("PollingAutomationHandler.kt")
        assertTrue(source.contains("am.setAndAllowWhileIdle(AlarmManager.RTC_WAKEUP"))
        assertTrue(source.contains("am.cancel(pi)"))
        assertFalse(source.contains("setExact"))
        assertFalse(source.contains("setExactAndAllowWhileIdle"))
    }

    @Test
    fun zeroEnabledTasksImmediatelyCancelsAlarmAndClearsState() {
        val backend = FakeBackend(currentTime = 1_000_000L)
        withBackend(backend) {
            assertTrue(PollingAutomationHandler.schedulePoll("task-1", null, 30))
            backend.ops.clear()
            backend.gate = emptySet()

            // 无启用任务：拒绝新排程并立即取消单闹钟。
            assertFalse(PollingAutomationHandler.schedulePoll("task-2", null, 30))
            assertTrue(backend.ops.contains("cancel"))
            assertTrue(backend.state.tasks.isEmpty())
            assertNull(backend.state.nextPollAt)
            val status = PollingAutomationHandler.getPollStatus()
            assertEquals(false, status["scheduled"])
            assertEquals(emptyList<String>(), status["taskIds"])
            assertNull(status["intervalMinutes"])
            assertNull(status["nextPollAt"])
        }

        val disabledBackend = FakeBackend(currentTime = 1_000_000L)
        withBackend(disabledBackend) {
            assertTrue(PollingAutomationHandler.schedulePoll("task-1", null, 30))
            disabledBackend.gate = emptySet()
            disabledBackend.ops.clear()
            assertFalse(PollingAutomationHandler.onPoll("task-1", null))
            assertTrue(disabledBackend.ops.contains("cancel"))
            assertTrue(disabledBackend.state.tasks.isEmpty())
            assertTrue(disabledBackend.dispatches.isEmpty())
        }
    }

    @Test
    fun cancelPollAndGetPollStatusReflectStateAccurately() {
        val backend = FakeBackend(currentTime = 1_000_000L)
        withBackend(backend) {
            assertTrue(PollingAutomationHandler.schedulePoll("task-1", "a", 30))
            assertTrue(PollingAutomationHandler.schedulePoll("task-2", "b", 15))
            var status = PollingAutomationHandler.getPollStatus()
            assertEquals(true, status["supported"])
            assertEquals(true, status["scheduled"])
            assertEquals(listOf("task-1", "task-2"), status["taskIds"])
            assertEquals(15, status["intervalMinutes"])
            assertEquals(1_000_000L + 15 * 60_000L, status["nextPollAt"])
            assertNull(status["lastPolledAt"])

            // 取消单个任务：保留另一任务并重排单闹钟。
            backend.ops.clear()
            assertTrue(PollingAutomationHandler.cancelPoll("task-1"))
            assertEquals(listOf("task-2"), backend.state.tasks.map { it.taskId })
            assertTrue(backend.ops.contains("cancel"))
            status = PollingAutomationHandler.getPollStatus()
            assertEquals(listOf("task-2"), status["taskIds"])
            assertEquals(15, status["intervalMinutes"])
            assertFalse(PollingAutomationHandler.cancelPoll("task-1"))

            // 取消全部（null/空白等价）：取消单闹钟并清空状态。
            backend.ops.clear()
            assertTrue(PollingAutomationHandler.cancelPoll("   "))
            assertTrue(backend.ops.contains("cancel"))
            assertTrue(backend.state.tasks.isEmpty())
            status = PollingAutomationHandler.getPollStatus()
            assertEquals(false, status["scheduled"])
            assertEquals(emptyList<String>(), status["taskIds"])
            assertNull(status["intervalMinutes"])
            assertNull(status["lastPolledAt"])
            assertNull(status["nextPollAt"])
            assertFalse(PollingAutomationHandler.cancelPoll(null))
        }
    }

    @Test
    fun onBootAndOnUpgradeOnlyRescheduleWhenEnabledPollTasksExist() {
        val emptyBackend = FakeBackend(currentTime = 1_000_000L)
        withBackend(emptyBackend) {
            assertFalse(PollingAutomationHandler.onBoot())
            assertTrue(emptyBackend.ops.contains("cancel"))
            assertTrue(emptyBackend.ops.none { it.startsWith("schedule:") })
            emptyBackend.ops.clear()
            assertFalse(PollingAutomationHandler.onUpgrade())
            assertTrue(emptyBackend.ops.contains("cancel"))
            assertTrue(emptyBackend.ops.none { it.startsWith("schedule:") })
        }

        val backend = FakeBackend(currentTime = 1_000_000L)
        withBackend(backend) {
            assertTrue(PollingAutomationHandler.schedulePoll("task-1", "t1", 30))
            backend.currentTime = 1_000_000L + 10 * 60_000L
            backend.ops.clear()
            assertTrue(PollingAutomationHandler.onBoot())
            assertEquals(1, backend.ops.count { it.startsWith("schedule:") })
            assertTrue(backend.ops.contains("cancel"))
            // 未到期的持久化 nextPollAt 原样保留，不因重启漂移。
            val expected = 1_000_000L + 30 * 60_000L
            assertEquals(expected, backend.state.nextPollAt)

            backend.ops.clear()
            backend.gate = emptySet()
            assertFalse(PollingAutomationHandler.onUpgrade())
            assertTrue(backend.ops.contains("cancel"))
            assertTrue(backend.ops.none { it.startsWith("schedule:") })
            assertTrue(backend.state.tasks.isEmpty())
        }
    }

    @Test
    fun onPollDispatchesViaTriggerDispatcherAndSchedulesNextSingleAlarm() {
        val backend = FakeBackend(currentTime = 1_000_000L)
        withBackend(backend) {
            backend.metas["task-1"] = PollTaskMeta(
                taskId = "task-1",
                vin = "VIN1",
                uid = "uid-1",
                title = "轮询任务",
                enabled = true,
                hasPollTrigger = true,
            )
            assertTrue(
                PollingAutomationHandler.schedulePoll(
                    "task-1",
                    "trigger-a",
                    30,
                    listOf("vehicle.locked", "vehicle.batteryPercent"),
                ),
            )
            val firstNext = backend.state.nextPollAt!!
            backend.currentTime = firstNext
            backend.ops.clear()

            assertTrue(PollingAutomationHandler.onPoll("task-1", "trigger-a"))

            assertEquals(1, backend.dispatches.size)
            val (eventType, payload) = backend.dispatches.single()
            assertEquals("poll", eventType)
            assertEquals("poll", payload["triggerSource"])
            assertEquals("task-1", payload["taskId"])
            assertEquals("trigger-a", payload["triggerId"])
            assertEquals("VIN1", payload["vin"])
            assertEquals("uid-1", payload["uid"])
            assertEquals(firstNext, payload["occurredAt"])
            assertEquals(30, payload["intervalMinutes"])
            assertEquals(listOf("vehicle.locked", "vehicle.batteryPercent"), payload["fields"])

            val status = PollingAutomationHandler.getPollStatus()
            assertEquals(true, status["scheduled"])
            assertEquals(firstNext, status["lastPolledAt"])
            assertEquals(firstNext + 30 * 60_000L, status["nextPollAt"])
            assertEquals(1, backend.state.tasks.size)
            assertTrue(backend.ops.contains("cancel"))
            assertTrue(
                backend.ops.contains("schedule:${firstNext + 30 * 60_000L}:task-1:trigger-a"),
            )
        }
    }

    @Test
    fun onPollWithoutRemainingTasksDoesNotReschedule() {
        val backend = FakeBackend(currentTime = 1_000_000L)
        withBackend(backend) {
            assertTrue(PollingAutomationHandler.schedulePoll("task-1", null, 15))
            backend.gate = emptySet()
            backend.ops.clear()
            assertFalse(PollingAutomationHandler.onPoll("task-1", null))
            assertTrue(backend.ops.contains("cancel"))
            assertTrue(backend.ops.none { it.startsWith("schedule:") })
            assertTrue(backend.dispatches.isEmpty())
        }
    }

    @Test
    fun missingBackendOrContextFailsClosedWithoutFakeSuccess() {
        PollingAutomationHandler.resetForTest()
        assertFalse(PollingAutomationHandler.schedulePoll("task-1", null, 30))
        assertFalse(PollingAutomationHandler.cancelPoll(null))
        assertFalse(PollingAutomationHandler.onPoll("task-1", null))
        assertFalse(PollingAutomationHandler.onBoot())
        assertFalse(PollingAutomationHandler.onUpgrade())
        val status = PollingAutomationHandler.getPollStatus()
        assertEquals(false, status["supported"])
        assertEquals(false, status["scheduled"])
        assertEquals(emptyList<String>(), status["taskIds"])
        assertNull(status["intervalMinutes"])
        assertNull(status["lastPolledAt"])
        assertNull(status["nextPollAt"])
    }

    @Test
    fun alarmScheduleFailureReportsFailureAndNotScheduled() {
        val backend = FakeBackend(currentTime = 1_000_000L)
        backend.scheduleResult = false
        withBackend(backend) {
            assertFalse(PollingAutomationHandler.schedulePoll("task-1", null, 30))
            val status = PollingAutomationHandler.getPollStatus()
            assertEquals(true, status["supported"])
            assertEquals(false, status["scheduled"])
            assertNull(status["nextPollAt"])
            assertNotNull(backend.state.tasks.firstOrNull())
        }
    }
}
