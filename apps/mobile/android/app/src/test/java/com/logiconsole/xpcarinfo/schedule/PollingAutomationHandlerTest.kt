package com.logiconsole.xpcarinfo.schedule

import java.io.File
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class PollingAutomationHandlerTest {
    private class FakePollingBackend(
        var nowValue: Long = 1_700_000_000_000L,
    ) : PollingBackend {
        var state: PollState = PollState()
        var enabledIds: Set<String>? = null
        var gateThrows: Boolean = false
        var saveResult: Boolean = true
        var scheduleResult: Boolean = true
        var cancelResult: Boolean = true
        var dispatchResult: Boolean = true
        var onDispatch: ((Map<String, Any?>) -> Unit)? = null

        val events = mutableListOf<String>()
        val savedStates = mutableListOf<PollState>()
        val scheduledCalls = mutableListOf<Triple<Long, String, String?>>()
        val cancelCallsBeforeSchedule = mutableListOf<Int>()
        val dispatchCalls = mutableListOf<Pair<String, Map<String, Any?>>>()
        var cancelCalls: Int = 0

        override fun now(): Long = nowValue

        override fun loadState(): PollState = state

        override fun saveState(next: PollState): Boolean {
            events.add("save")
            savedStates.add(next)
            if (!saveResult) return false
            state = next
            return true
        }

        override fun enabledPollTaskIds(): Set<String>? {
            if (gateThrows) throw IllegalStateException("gate read failed")
            return enabledIds
        }

        override fun taskMeta(taskId: String): PollTaskMeta? =
            PollTaskMeta(taskId = taskId, vin = "L1NNSGHA6PB000001", uid = "10001234")

        override fun scheduleAlarm(
            triggerAt: Long,
            taskId: String,
            triggerId: String?,
        ): Boolean {
            events.add("schedule")
            cancelCallsBeforeSchedule.add(cancelCalls)
            scheduledCalls.add(Triple(triggerAt, taskId, triggerId))
            return scheduleResult
        }

        override fun cancelAlarm(): Boolean {
            events.add("cancel")
            cancelCalls += 1
            return cancelResult
        }

        override fun dispatch(eventType: String, payload: Map<String, Any?>): Boolean {
            events.add("dispatch")
            dispatchCalls.add(eventType to payload)
            onDispatch?.invoke(payload)
            return dispatchResult
        }
    }

    @After
    fun tearDown() {
        PollingAutomationHandler.resetForTest()
    }

    private fun newBackend(enabled: Set<String>? = null): FakePollingBackend {
        val backend = FakePollingBackend()
        backend.enabledIds = enabled
        PollingAutomationHandler.setBackendForTest(backend)
        return backend
    }

    @Test
    fun defaultIntervalIs30AndOnly15_30_60Supported() {
        val backend = newBackend()
        assertTrue(PollingAutomationHandler.schedulePoll("task-1", "trigger-1"))
        assertEquals(30, backend.state.tasks.single().intervalMinutes)
        assertEquals(backend.now() + 30 * 60_000L, backend.state.tasks.single().nextPollAt)

        for (interval in listOf(15, 30, 60)) {
            assertTrue(PollingAutomationHandler.schedulePoll("task-$interval", "tr-$interval", interval))
        }
        for (bad in listOf(5, 10, 14, 0, -15, 45, 61, 120)) {
            val before = backend.state
            assertFalse(PollingAutomationHandler.schedulePoll("task-bad", null, bad))
            assertEquals(before, backend.state)
        }
        assertFalse(PollingAutomationHandler.schedulePoll("", null, 30))
    }

    @Test
    fun rescheduleCancelsOldSingleAlarmBeforeReplacingIt() {
        val backend = newBackend()

        assertTrue(PollingAutomationHandler.schedulePoll("task-1", "trigger-1", 30))
        backend.nowValue += 1_000L
        assertTrue(PollingAutomationHandler.schedulePoll("task-2", "trigger-2", 15))
        assertTrue(PollingAutomationHandler.schedulePoll("task-1", "trigger-1", 60))

        assertEquals(3, backend.scheduledCalls.size)
        // 每次 scheduleAlarm 之前都先执行了一次新的 cancelAlarm（共 3 次，非只在首次取消）。
        assertEquals(listOf(1, 2, 3), backend.cancelCallsBeforeSchedule)
        assertEquals(3, backend.events.count { it == "cancel" })
        assertEquals(3, backend.events.count { it == "schedule" })
        // 第 2 次起最近到期的是 task-2(15m)，第 3 次后 task-2 仍然先到期。
        assertEquals("task-2", backend.scheduledCalls[1].second)
        assertEquals("task-2", backend.scheduledCalls[2].second)
        assertEquals(2, backend.state.tasks.size)
        assertEquals(backend.scheduledCalls.last().first, backend.state.nextPollAt)

        for (i in backend.scheduledCalls.indices) {
            val scheduleIndex = backend.events.indices.first { idx ->
                backend.events[idx] == "schedule" && idx > 0 &&
                    (idx == 0 || backend.events.subList(0, idx).count { it == "schedule" } == i)
            }
            val cancelBefore = backend.events.subList(0, scheduleIndex).lastOrNull { it == "cancel" }
            assertEquals("cancel", cancelBefore)
        }
    }

    @Test
    fun onPollUpdatesStateSchedulesNextAndDispatchesOutsideLockAfterPersist() {
        val backend = newBackend(enabled = setOf("task-1"))
        assertTrue(PollingAutomationHandler.schedulePoll("task-1", "trigger-1", 15, listOf("vehicle.locked")))
        backend.nowValue += 20 * 60_000L

        var observedStateAtDispatch: PollState? = null
        backend.onDispatch = {
            // 锁外回调中直接读取后端已持久化状态，证明 onPoll 先落盘与重排再分发。
            observedStateAtDispatch = backend.state
        }
        assertTrue(PollingAutomationHandler.onPoll("task-1", "trigger-1"))

        assertEquals(1, backend.dispatchCalls.size)
        val (eventType, payload) = backend.dispatchCalls.single()
        assertEquals("poll", eventType)
        assertEquals("poll", payload["triggerSource"])
        assertEquals("task-1", payload["taskId"])
        assertEquals("trigger-1", payload["triggerId"])
        assertEquals(backend.now(), payload["occurredAt"])
        assertEquals(15, payload["intervalMinutes"])
        assertEquals(listOf("vehicle.locked"), payload["fields"])
        assertEquals("L1NNSGHA6PB000001", payload["vin"])
        assertEquals("10001234", payload["uid"])

        assertEquals(backend.now(), backend.state.lastPolledAt)
        assertEquals(backend.now() + 15 * 60_000L, backend.state.tasks.single().nextPollAt)
        assertEquals(backend.state, observedStateAtDispatch)
        assertEquals(backend.events.indexOfLast { it == "save" } < backend.events.indexOf("dispatch"), true)
    }

    @Test
    fun reentrantCancelPollDuringDispatchIsNotOverwrittenByOnPoll() {
        val backend = newBackend(enabled = setOf("task-1", "task-2"))
        assertTrue(PollingAutomationHandler.schedulePoll("task-1", "trigger-1", 15))
        assertTrue(PollingAutomationHandler.schedulePoll("task-2", "trigger-2", 60))

        backend.onDispatch = {
            assertTrue(PollingAutomationHandler.cancelPoll("task-1"))
        }
        assertTrue(PollingAutomationHandler.onPoll("task-1", "trigger-1"))
        assertEquals(listOf("task-2"), backend.state.tasks.map { it.taskId })
        assertTrue(backend.dispatchCalls.isNotEmpty())

        // 仅剩单任务时，dispatch 回调里 cancelAll 同样不能被 onPoll 后续写回覆盖。
        val single = newBackend(enabled = setOf("solo"))
        assertTrue(PollingAutomationHandler.schedulePoll("solo", null, 30))
        single.onDispatch = {
            assertTrue(PollingAutomationHandler.cancelPoll(null))
        }
        assertTrue(PollingAutomationHandler.onPoll("solo", null))
        assertTrue(single.state.tasks.isEmpty())
        assertNull(single.state.nextPollAt)
        assertEquals(1, single.dispatchCalls.size)
    }

    @Test
    fun onPollStrictTriggerIdMatchDoesNotAdvanceMismatchedTrigger() {
        val backend = newBackend(enabled = setOf("task-1"))
        assertTrue(PollingAutomationHandler.schedulePoll("task-1", "trigger-a", 15))
        assertTrue(PollingAutomationHandler.schedulePoll("task-1", "trigger-b", 30))
        val triggerA = backend.state.tasks.single { it.triggerId == "trigger-a" }
        val triggerB = backend.state.tasks.single { it.triggerId == "trigger-b" }

        backend.nowValue += 20 * 60_000L
        assertFalse(PollingAutomationHandler.onPoll("task-1", "trigger-missing"))
        assertTrue(backend.dispatchCalls.isEmpty())
        assertEquals(triggerA, backend.state.tasks.single { it.triggerId == "trigger-a" })
        assertEquals(triggerB, backend.state.tasks.single { it.triggerId == "trigger-b" })

        assertTrue(PollingAutomationHandler.onPoll("task-1", "trigger-b"))
        assertEquals(1, backend.dispatchCalls.size)
        assertEquals(triggerA.nextPollAt, backend.state.tasks.single { it.triggerId == "trigger-a" }.nextPollAt)
        assertEquals(backend.now() + 30 * 60_000L, backend.state.tasks.single { it.triggerId == "trigger-b" }.nextPollAt)

        // triggerId 为空时才回退到 taskId 的第一个匹配。
        assertTrue(PollingAutomationHandler.onPoll("task-1", null))
        assertEquals(backend.now() + 15 * 60_000L, backend.state.tasks.single { it.triggerId == "trigger-a" }.nextPollAt)
    }

    @Test
    fun getPollStatusUsesActiveTasksForNextPollAt() {
        val backend = newBackend()
        assertTrue(PollingAutomationHandler.schedulePoll("task-disabled", "trigger-1", 15))
        assertTrue(PollingAutomationHandler.schedulePoll("task-active", "trigger-2", 60))
        val activeTask = backend.state.tasks.single { it.taskId == "task-active" }
        assertTrue(backend.state.nextPollAt!! < activeTask.nextPollAt)

        backend.enabledIds = setOf("task-active")
        val status = PollingAutomationHandler.getPollStatus()
        assertEquals(true, status["supported"])
        assertEquals(true, status["scheduled"])
        assertEquals(listOf("task-active"), status["taskIds"])
        assertEquals(60, status["intervalMinutes"])
        assertEquals(activeTask.nextPollAt, status["nextPollAt"])

        // 所有状态任务均被门控排除 -> scheduled=false。
        backend.enabledIds = emptySet()
        val none = PollingAutomationHandler.getPollStatus()
        assertEquals(false, none["scheduled"])
        assertNull(none["nextPollAt"])
        assertEquals(emptyList<String>(), none["taskIds"])
    }

    @Test
    fun gateExceptionsFailClosedWhileExplicitNullSkipsGateOnlyForTests() {
        val backend = newBackend(enabled = setOf("task-1"))
        assertTrue(PollingAutomationHandler.schedulePoll("task-1", "trigger-1", 30))
        val before = backend.state

        backend.gateThrows = true
        assertFalse(PollingAutomationHandler.schedulePoll("task-1", "trigger-1", 30))
        assertFalse(PollingAutomationHandler.schedulePoll("task-2", "trigger-2", 15))
        assertFalse(PollingAutomationHandler.onPoll("task-1", "trigger-1"))
        assertFalse(PollingAutomationHandler.onBoot())
        assertFalse(PollingAutomationHandler.onUpgrade())
        val status = PollingAutomationHandler.getPollStatus()
        assertEquals(false, status["scheduled"])
        assertEquals(emptyList<String>(), status["taskIds"])
        assertTrue(backend.dispatchCalls.isEmpty())
        assertTrue(backend.scheduledCalls.size == 1) // 仅有最初那一次成功调度

        // 显式返回 null（测试后端语义）区别于异常：正常放行测试门控。
        backend.gateThrows = false
        backend.enabledIds = null
        assertTrue(PollingAutomationHandler.schedulePoll("task-1", "trigger-1", 30))
        assertEquals(2, backend.scheduledCalls.size)
        assertEquals(before.tasks.first().intervalMinutes, 30)
    }

    @Test
    fun schedulePollForTaskOutsideGateCleansStaleEntryAndReschedulesOrCancels() {
        val backend = newBackend(enabled = null)
        assertTrue(PollingAutomationHandler.schedulePoll("task-stale", "trigger-1", 15))
        assertTrue(PollingAutomationHandler.schedulePoll("task-keep", "trigger-2", 60))

        // task-stale 不再启用，但 task-keep 仍在门控内 -> 剔除 stale 并重排 keep 的单闹钟。
        backend.enabledIds = setOf("task-keep")
        assertFalse(PollingAutomationHandler.schedulePoll("task-stale", "trigger-1", 15))
        assertEquals(listOf("task-keep"), backend.state.tasks.map { it.taskId })
        assertEquals("task-keep", backend.scheduledCalls.last().second)
        assertEquals(backend.state.tasks.single().nextPollAt, backend.state.nextPollAt)

        // 剩余也为空 -> 全部取消。
        backend.enabledIds = setOf("task-other")
        assertFalse(PollingAutomationHandler.schedulePoll("task-keep", "trigger-2", 60))
        assertTrue(backend.state.tasks.isEmpty())
        assertNull(backend.state.nextPollAt)
        assertTrue(backend.events.last() == "save" || backend.events.last() == "cancel")
    }

    @Test
    fun saveStateFailureAfterAlarmScheduledRollsBackOrphanAlarm() {
        val backend = newBackend()
        backend.saveResult = false
        assertFalse(PollingAutomationHandler.schedulePoll("task-1", "trigger-1", 30))
        assertEquals(1, backend.scheduledCalls.size)
        // 一次编排前取消 + 一次回滚孤儿闹钟取消。
        assertEquals(2, backend.cancelCalls)
        assertEquals(listOf("cancel", "schedule", "save", "cancel"), backend.events)
        assertNull(backend.state.nextPollAt)
    }

    @Test
    fun scheduleAlarmFailureReportsFalseWithoutGhostScheduledStatus() {
        val backend = newBackend()
        backend.scheduleResult = false
        assertFalse(PollingAutomationHandler.schedulePoll("task-1", "trigger-1", 30))
        assertEquals(false, PollingAutomationHandler.getPollStatus()["scheduled"])
        assertNull(PollingAutomationHandler.getPollStatus()["nextPollAt"])
    }

    @Test
    fun cancelPollReturnsHonestPersistenceAndCancelResults() {
        val backend = newBackend(enabled = setOf("task-1", "task-2"))
        assertTrue(PollingAutomationHandler.schedulePoll("task-1", "trigger-1", 15))
        assertTrue(PollingAutomationHandler.schedulePoll("task-2", "trigger-2", 60))

        backend.saveResult = false
        assertFalse(PollingAutomationHandler.cancelPoll("task-1"))
        assertFalse(PollingAutomationHandler.cancelPoll("task-missing"))
        assertFalse(PollingAutomationHandler.cancelPoll(null))

        backend.saveResult = true
        assertTrue(PollingAutomationHandler.cancelPoll("task-1"))
        assertEquals(listOf("task-2"), backend.state.tasks.map { it.taskId })
        assertFalse(PollingAutomationHandler.cancelPoll("task-1"))
        assertTrue(PollingAutomationHandler.cancelPoll(null))
        assertTrue(backend.state.tasks.isEmpty())
        assertNull(backend.state.nextPollAt)
    }

    @Test
    fun nonWhitelistPollFieldsRejectedAndDecodeFiltersThem() {
        val expected18 = setOf(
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
        assertEquals(18, PollingAutomationHandler.SUPPORTED_POLL_FIELDS.size)
        assertEquals(expected18, PollingAutomationHandler.SUPPORTED_POLL_FIELDS)

        val backend = newBackend()
        assertFalse(PollingAutomationHandler.schedulePoll("task-1", "trigger-1", 30, listOf("vehicle.online")))
        assertFalse(
            PollingAutomationHandler.schedulePoll(
                "task-1",
                "trigger-1",
                30,
                listOf("vehicle.pileConnected"),
            ),
        )
        assertFalse(
            PollingAutomationHandler.schedulePoll(
                "task-1",
                "trigger-1",
                30,
                listOf("vehicle.locked", "vehicle.online"),
            ),
        )
        assertTrue(backend.state.tasks.isEmpty())
        assertTrue(
            PollingAutomationHandler.schedulePoll("task-1", "trigger-1", 30, expected18.toList()),
        )
        assertTrue(PollingAutomationHandler.schedulePoll("task-2", null, 30, emptyList()))

        val raw = """
            {"tasks":[
              {"taskId":"task-1","triggerId":"t1","intervalMinutes":30,"nextPollAt":123,"fields":["vehicle.locked","vehicle.online","vehicle.batteryPercent","vehicle.locked"]},
              {"taskId":"task-1","triggerId":"t1","intervalMinutes":60,"nextPollAt":456,"fields":["vehicle.locked"]},
              {"taskId":"","triggerId":"bad","intervalMinutes":30,"nextPollAt":1,"fields":[]},
              {"taskId":"task-bad-int","triggerId":"bad","intervalMinutes":10,"nextPollAt":1,"fields":[]}
            ],"lastPolledAt":null,"nextPollAt":456}
        """.trimIndent()
        val decoded = PollStateCodec.decodeState(raw)
        assertNotNull(decoded)
        assertEquals(1, decoded!!.tasks.size)
        val task = decoded.tasks.single()
        assertEquals("task-1", task.taskId)
        assertEquals(60, task.intervalMinutes) // 同复合键去重保留后者
        assertEquals(456L, task.nextPollAt)
        assertEquals(listOf("vehicle.locked"), task.fields)

        val mixed = PollStateCodec.decodeState(
            """{"tasks":[{"taskId":"task-1","intervalMinutes":30,"nextPollAt":10,"fields":["vehicle.online","vehicle.locked"]}]}""",
        )!!
        assertEquals(listOf("vehicle.locked"), mixed.tasks.single().fields)
    }

    @Test
    fun pollStateCodecRoundTripAndCorruptJsonRecovery() {
        val original = PollState(
            tasks = listOf(
                PollTaskState("task-1", "trigger-1", 15, listOf("vehicle.locked", "vehicle.charging"), 100L),
                PollTaskState("task-1", "trigger-2", 30, emptyList(), 200L),
            ),
            lastPolledAt = 99L,
            nextPollAt = 100L,
        )
        val encoded = PollStateCodec.encode(original)
        assertEquals(original, PollStateCodec.decodeState(encoded))

        // 损坏 JSON 整体返回 null（生产 loadState 据此回落 PollState()），null raw 返回空状态。
        assertNull(PollStateCodec.decodeState("{broken json"))
        assertNull(PollStateCodec.decodeState("[]"))
        assertNull(PollStateCodec.decodeState("null"))
        val fallback = PollStateCodec.decodeState("{broken json") ?: PollState()
        assertTrue(fallback.tasks.isEmpty())
        assertNull(fallback.lastPolledAt)
        assertEquals(PollState(), PollStateCodec.decodeState(null))
    }

    @Test
    fun taskTriggerParserAndContainsVehiclePollArePureJvmTestable() {
        val raw = """
            [
              {"id":"task-poll","enabled":true,"vin":"VIN1","uid":"U1","triggerExpr":{"type":"and","children":[{"type":"vehicle.online"},{"type":"not","child":{"type":"vehicle.poll"}}]}},
              {"id":"task-nested-or","enabled":true,"triggerExpr":{"type":"or","children":[{"type":"schedule.at"},{"type":"vehicle.poll"}]}},
              {"id":"task-online-only","enabled":true,"triggerExpr":{"type":"vehicle.online"}},
              {"id":"task-disabled-poll","enabled":false,"triggerExpr":{"type":"vehicle.poll"}}
            ]
        """.trimIndent()
        val ids = PollTaskTriggerParser.enabledPollTaskIds(raw)
        assertEquals(setOf("task-poll", "task-nested-or"), ids)
        assertEquals("VIN1", PollTaskTriggerParser.taskMeta(raw, "task-poll")?.vin)
        assertEquals("U1", PollTaskTriggerParser.taskMeta(raw, "task-poll")?.uid)
        assertNull(PollTaskTriggerParser.taskMeta(raw, "task-missing"))
        assertTrue(PollTaskTriggerParser.enabledPollTaskIds("{corrupt").isEmpty())
        assertTrue(PollTaskTriggerParser.enabledPollTaskIds(null).isEmpty())

        val nodes = listOf<Any?>(
            mapOf("type" to "vehicle.poll"),
            mapOf("type" to "and", "children" to listOf(mapOf("type" to "vehicle.poll"))),
            mapOf("type" to "or", "child" to mapOf("type" to "vehicle.poll")),
        )
        assertTrue(nodes.all { PollTaskTriggerParser.containsVehiclePoll(it) })
        assertFalse(PollTaskTriggerParser.containsVehiclePoll(mapOf("type" to "vehicle.online")))
        assertFalse(PollTaskTriggerParser.containsVehiclePoll(null))
    }

    @Test
    fun pollingAlarmReceiverActionGuardRunsBeforeAnyContextOrHandlerWork() {
        assertTrue(PollingAlarmReceiver.isSupportedAction(PollingAutomationHandler.ACTION_POLL_TRIGGER))
        assertFalse(PollingAlarmReceiver.isSupportedAction(null))
        assertFalse(PollingAlarmReceiver.isSupportedAction(""))
        assertFalse(PollingAlarmReceiver.isSupportedAction(Intent.ACTION_BOOT_COMPLETED))
        assertFalse(
            PollingAlarmReceiver.isSupportedAction(
                "com.logiconsole.xpcarinfo.schedule.ACTION_TRIGGER",
            ),
        )

        val candidates = listOf(
            File("src/main/java/com/logiconsole/xpcarinfo/schedule/PollingAlarmReceiver.kt"),
            File("app/src/main/java/com/logiconsole/xpcarinfo/schedule/PollingAlarmReceiver.kt"),
        )
        val sourceFile = candidates.firstOrNull { it.isFile }
        assertNotNull("PollingAlarmReceiver.kt source not found", sourceFile)
        val source = sourceFile!!.readText()
        val guard = "if (intent.action != PollingAutomationHandler.ACTION_POLL_TRIGGER) return"
        assertTrue(source.contains(guard))
        assertTrue(source.indexOf(guard) < source.indexOf("attachContext"))
    }

    @Test
    fun concurrentScheduleAndStatusReadsKeepLockConsistent() {
        val backend = newBackend(enabled = null)
        val pool = Executors.newFixedThreadPool(4)
        val start = CountDownLatch(1)
        val futures = (1..12).map { idx ->
            pool.submit {
                start.await()
                val interval = listOf(15, 30, 60)[idx % 3]
                assertTrue(PollingAutomationHandler.schedulePoll("task-$idx", "trigger-$idx", interval))
                PollingAutomationHandler.getPollStatus()
            }
        }
        start.countDown()
        futures.forEach { it.get(5, TimeUnit.SECONDS) }
        pool.shutdown()
        assertEquals(12, backend.state.tasks.size)
        assertTrue(backend.state.tasks.map { it.taskId }.toSet().size == 12)
        assertEquals(true, PollingAutomationHandler.getPollStatus()["scheduled"])
        assertNotNull(backend.state.nextPollAt)
    }

    @Test
    fun zeroEnabledTasksCancelsAlarmAndClearsStateOnPollAndBoot() {
        val backend = newBackend(enabled = setOf("task-1"))
        assertTrue(PollingAutomationHandler.schedulePoll("task-1", "trigger-1", 30))
        backend.enabledIds = emptySet()
        assertFalse(PollingAutomationHandler.onPoll("task-1", "trigger-1"))
        assertTrue(backend.state.tasks.isEmpty())
        assertNull(backend.state.nextPollAt)
        assertTrue(backend.dispatchCalls.isEmpty())
        assertTrue(backend.cancelCalls >= 1)

        backend.enabledIds = setOf("task-1")
        assertTrue(PollingAutomationHandler.schedulePoll("task-1", "trigger-1", 30))
        backend.enabledIds = emptySet()
        assertFalse(PollingAutomationHandler.onBoot())
        assertTrue(backend.state.tasks.isEmpty())
    }

    @Test
    fun bootAndUpgradeCapFarFutureNextPollAtToOneInterval() {
        val backend = newBackend(enabled = setOf("task-1"))
        assertTrue(PollingAutomationHandler.schedulePoll("task-1", "trigger-1", 30))
        val far = backend.now() + 10 * 24 * 60 * 60_000L
        backend.state = backend.state.copy(
            tasks = backend.state.tasks.map { it.copy(nextPollAt = far) },
            nextPollAt = far,
        )
        assertTrue(PollingAutomationHandler.onBoot())
        assertEquals(backend.now() + 30 * 60_000L, backend.state.tasks.single().nextPollAt)

        val near = backend.now() + 5 * 60_000L
        backend.state = backend.state.copy(tasks = listOf(backend.state.tasks.single().copy(nextPollAt = near)))
        assertTrue(PollingAutomationHandler.onUpgrade())
        assertEquals(near, backend.state.tasks.single().nextPollAt)
    }

    @Test
    fun unsupportedWithoutContextOrBackendNeverFakesSuccess() {
        PollingAutomationHandler.resetForTest()
        assertFalse(PollingAutomationHandler.schedulePoll("task-1", "trigger-1", 30))
        assertFalse(PollingAutomationHandler.cancelPoll(null))
        assertFalse(PollingAutomationHandler.onPoll("task-1", "trigger-1"))
        val status = PollingAutomationHandler.getPollStatus()
        assertEquals(false, status["supported"])
        assertEquals(false, status["scheduled"])
    }

    private object Intent {
        const val ACTION_BOOT_COMPLETED = "android.intent.action.BOOT_COMPLETED"
    }
}
