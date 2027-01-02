package com.logiconsole.xpcarinfo.schedule

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class ScheduleDeepLinkLogicTest {
    private val token = "a".repeat(32)
    private val confirmToken = "b".repeat(32)
    private val now = 1_800_000_000_000L

    private fun candidate(
        scheme: String? = "xpeng",
        host: String? = "schedule",
        path: String? = "/trigger",
        query: String? = "taskId=task-1&token=$token",
        consumed: Boolean = false,
    ): ScheduleDeepLinkLogic.Candidate = ScheduleDeepLinkLogic.Candidate(
        scheme = scheme,
        host = host,
        path = path,
        query = query,
        alreadyConsumed = consumed,
    )

    private fun accepted(result: ScheduleDeepLinkLogic.Result): ScheduleDeepLinkLogic.Result.Accepted {
        assertTrue("expected accepted but was $result", result is ScheduleDeepLinkLogic.Result.Accepted)
        return result as ScheduleDeepLinkLogic.Result.Accepted
    }

    private fun rejectedReason(result: ScheduleDeepLinkLogic.Result): String {
        assertTrue("expected rejected but was $result", result is ScheduleDeepLinkLogic.Result.Rejected)
        return (result as ScheduleDeepLinkLogic.Result.Rejected).reason
    }

    @Test
    fun acceptsWhitelistedSilentTriggerWithValidToken() {
        val result = accepted(
            ScheduleDeepLinkLogic.evaluate(
                candidate(),
                TriggerConfig(enabled = true, token = token),
                confirmToken = confirmToken,
                now = now,
            ),
        )
        assertEquals("task-1", result.taskId)
        assertFalse(result.confirm)
        assertEquals(now, result.enqueuedAt)
        assertEquals(token, result.token)
    }

    @Test
    fun acceptsConfirmDeepLinkWithLocalConfirmTokenEvenIfExternalDisabled() {
        for (flag in listOf("1", "true")) {
            val result = accepted(
                ScheduleDeepLinkLogic.evaluate(
                    candidate(query = "taskId=task-2&confirm=$flag&token=$confirmToken"),
                    TriggerConfig(enabled = false, token = ""),
                    confirmToken = confirmToken,
                    now = now,
                ),
            )
            assertEquals("task-2", result.taskId)
            assertTrue(result.confirm)
            assertEquals(confirmToken, result.token)
        }
    }

    @Test
    fun rejectsExternalTokenImpersonatingConfirmToken() {
        // 外部触发开启且持有合法外部 token，但 confirm=1 只能与独立 confirmToken 比对。
        assertEquals(
            "token_mismatch",
            rejectedReason(
                ScheduleDeepLinkLogic.evaluate(
                    candidate(query = "taskId=task-1&confirm=1&token=$token"),
                    TriggerConfig(enabled = true, token = token),
                    confirmToken = confirmToken,
                    now = now,
                ),
            ),
        )
        // 外部触发关闭后旧外部 token 仍残留于配置，冒充 confirm 同样必须拒绝。
        assertEquals(
            "token_mismatch",
            rejectedReason(
                ScheduleDeepLinkLogic.evaluate(
                    candidate(query = "taskId=task-1&confirm=true&token=$token"),
                    TriggerConfig(enabled = false, token = token),
                    confirmToken = confirmToken,
                    now = now,
                ),
            ),
        )
        // confirmToken 缺失时 fail-closed。
        assertEquals(
            "disabled",
            rejectedReason(
                ScheduleDeepLinkLogic.evaluate(
                    candidate(query = "taskId=task-1&confirm=1&token=$token"),
                    TriggerConfig(enabled = true, token = token),
                    confirmToken = "",
                    now = now,
                ),
            ),
        )
    }

    @Test
    fun passesThroughValidLogIdAndRejectsInvalidLogId() {
        val config = TriggerConfig(enabled = true, token = token)
        val withLogId = accepted(
            ScheduleDeepLinkLogic.evaluate(
                candidate(query = "taskId=task-1&confirm=1&token=$confirmToken&logId=log_abc_1"),
                config,
                confirmToken,
                now,
            ),
        )
        assertEquals("log_abc_1", withLogId.logId)

        val withoutLogId = accepted(
            ScheduleDeepLinkLogic.evaluate(
                candidate(query = "taskId=task-1&token=$token"),
                config,
                confirmToken,
                now,
            ),
        )
        assertEquals(null, withoutLogId.logId)

        for (badLogId in listOf("bad%20id", "..%2Fescape", "-leading", "a".repeat(65))) {
            assertEquals(
                "logId",
                rejectedReason(
                    ScheduleDeepLinkLogic.evaluate(
                        candidate(query = "taskId=task-1&token=$token&logId=$badLogId"),
                        config,
                        confirmToken,
                        now,
                    ),
                ),
            )
        }
    }

    @Test
    fun rejectsNonWhitelistedSchemeHostPath() {
        val config = TriggerConfig(enabled = true, token = token)
        assertEquals("scheme", rejectedReason(ScheduleDeepLinkLogic.evaluate(candidate(scheme = "https"), config, confirmToken, now)))
        assertEquals("scheme", rejectedReason(ScheduleDeepLinkLogic.evaluate(candidate(scheme = null), config, confirmToken, now)))
        assertEquals("host", rejectedReason(ScheduleDeepLinkLogic.evaluate(candidate(host = "other"), config, confirmToken, now)))
        assertEquals("path", rejectedReason(ScheduleDeepLinkLogic.evaluate(candidate(path = "/other"), config, confirmToken, now)))
        assertEquals("path", rejectedReason(ScheduleDeepLinkLogic.evaluate(candidate(path = "/trigger/extra"), config, confirmToken, now)))
        assertEquals("path", rejectedReason(ScheduleDeepLinkLogic.evaluate(candidate(path = null), config, confirmToken, now)))
    }

    @Test
    fun rejectsInvalidTaskId() {
        val config = TriggerConfig(enabled = true, token = token)
        val tooLong = "a".repeat(65)
        for (query in listOf(
            "token=$token",
            "taskId=&token=$token",
            "taskId=bad%20id&token=$token",
            "taskId=../escape&token=$token",
            "taskId=$tooLong&token=$token",
            "taskId=-leading&token=$token",
        )) {
            assertEquals("taskId", rejectedReason(ScheduleDeepLinkLogic.evaluate(candidate(query = query), config, confirmToken, now)))
        }
    }

    @Test
    fun rejectsMissingOrMalformedToken() {
        val config = TriggerConfig(enabled = true, token = token)
        assertEquals("token", rejectedReason(ScheduleDeepLinkLogic.evaluate(candidate(query = "taskId=task-1"), config, confirmToken, now)))
        assertEquals("token", rejectedReason(ScheduleDeepLinkLogic.evaluate(candidate(query = "taskId=task-1&token="), config, confirmToken, now)))
        assertEquals("token", rejectedReason(ScheduleDeepLinkLogic.evaluate(candidate(query = "taskId=task-1&token=short"), config, confirmToken, now)))
        assertEquals("token", rejectedReason(ScheduleDeepLinkLogic.evaluate(candidate(query = "taskId=task-1&token=" + "A".repeat(32)), config, confirmToken, now)))
    }

    @Test
    fun rejectsWrongTokenAndDisabledConfig() {
        val wrong = "c".repeat(32)
        assertEquals(
            "token_mismatch",
            rejectedReason(ScheduleDeepLinkLogic.evaluate(candidate(query = "taskId=task-1&token=$wrong"), TriggerConfig(enabled = true, token = token), confirmToken, now)),
        )
        assertEquals(
            "disabled",
            rejectedReason(ScheduleDeepLinkLogic.evaluate(candidate(), TriggerConfig(enabled = false, token = token), confirmToken, now)),
        )
        assertEquals(
            "disabled",
            rejectedReason(ScheduleDeepLinkLogic.evaluate(candidate(query = "taskId=task-1&token=$wrong"), TriggerConfig(enabled = false, token = token), confirmToken, now)),
        )
    }

    @Test
    fun rejectsAlreadyConsumedIntent() {
        val result = ScheduleDeepLinkLogic.evaluate(
            candidate(consumed = true),
            TriggerConfig(enabled = true, token = token),
            confirmToken = confirmToken,
            now = now,
        )
        assertEquals("consumed", rejectedReason(result))
    }

    @Test
    fun parsesQueryWithDecodingAndFirstValueWins() {
        val parsed = ScheduleDeepLinkLogic.parseQuery("taskId=task-1&confirm=1&taskId=other&x=a%20b")
        assertEquals("task-1", parsed["taskId"])
        assertEquals("1", parsed["confirm"])
        assertEquals("a b", parsed["x"])
    }

    @Test
    fun pendingQueueDeduplicatesAndPollsFifo() {
        val queue = SchedulePendingQueue(maxSize = 2)
        val first = PendingDeepLink("task-1", false, 1L, token)
        val second = PendingDeepLink("task-2", false, 2L, token)
        val third = PendingDeepLink("task-3", true, 3L, confirmToken)
        assertTrue(queue.offer(first))
        assertFalse(queue.offer(first.copy(enqueuedAt = 99L)))
        assertTrue(queue.offer(second))
        assertTrue(queue.offer(third))
        assertEquals(2, queue.size())
        // 超过容量时淘汰最旧的 first。
        assertEquals("task-2", queue.poll()?.taskId)
        assertEquals("task-3", queue.poll()?.taskId)
        assertEquals(null, queue.poll())
    }

    @Test
    fun pendingQueueClears() {
        val queue = SchedulePendingQueue()
        assertTrue(queue.offer(PendingDeepLink("task-1", false, 1L)))
        queue.clear()
        assertEquals(0, queue.size())
    }
}
