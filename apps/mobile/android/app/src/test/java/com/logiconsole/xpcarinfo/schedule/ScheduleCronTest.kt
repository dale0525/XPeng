package com.logiconsole.xpcarinfo.schedule

import com.logiconsole.xpcarinfo.net.adbdiscover.MiniJson
import java.io.File
import java.time.ZoneId
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * 直接读取跨语言共享真源 `packages/protocol/src/schedule-cron-vectors.json`，
 * 逐条验证全部 20 条 validVectors 与 35 条 invalidVectors（6 个统一错误码）。
 */
class ScheduleCronTest {
    private fun loadVectors(): Map<*, *> {
        val prop = System.getProperty("xpeng.schedule.cronVectors")
        val candidates = buildList {
            if (!prop.isNullOrBlank()) add(File(prop))
            add(File("../../../../packages/protocol/src/schedule-cron-vectors.json"))
            add(File("packages/protocol/src/schedule-cron-vectors.json"))
        }
        val file = candidates.firstOrNull { it.isFile }
            ?: throw AssertionError(
                "找不到共享 Cron 向量文件，已尝试：" +
                    candidates.joinToString { it.absolutePath },
            )
        val parsed = MiniJson.parse(file.readText()) as? Map<*, *>
            ?: throw AssertionError("共享 Cron 向量文件顶层不是 JSON 对象：${file.absolutePath}")
        return parsed
    }

    private fun toLong(value: Any?, field: String): Long = when (value) {
        is MiniJson.JsonNumber -> value.raw.toLongOrNull()
            ?: throw AssertionError("$field 不是整数：${value.raw}")
        is Long -> value
        is Int -> value.toLong()
        else -> throw AssertionError("$field 类型非法：$value")
    }

    @Test
    fun sharedValidVectorsAllMatch() {
        val root = loadVectors()
        val spec = root["spec"] as? Map<*, *> ?: throw AssertionError("缺少 spec")
        assertEquals("xpeng-schedule-cron-vectors", spec["name"])
        assertEquals(1L, toLong(root["version"], "version"))
        val validVectors = root["validVectors"] as? List<*>
            ?: throw AssertionError("缺少 validVectors")
        assertEquals(20, validVectors.size)

        for (raw in validVectors) {
            val vector = raw as? Map<*, *> ?: throw AssertionError("validVector 非对象")
            val id = vector["id"] as String
            val expr = vector["expr"] as String
            val zone = ZoneId.of(vector["timeZone"] as String)
            val afterMillis = toLong(vector["afterMillis"], "$id.afterMillis")
            val expectedNext = toLong(vector["expectedNextMillis"], "$id.expectedNextMillis")

            val result = ScheduleCron.evaluate(expr, afterMillis, zone)
            assertTrue("$id 应命中，实际：$result", result is ScheduleCron.Result.Next)
            assertEquals(
                "$id expectedNextMillis",
                expectedNext,
                (result as ScheduleCron.Result.Next).nextMillis,
            )
            assertEquals(
                "$id nextTriggerAt",
                expectedNext,
                ScheduleCron.nextTriggerAt(expr, afterMillis, zone),
            )
            assertNull("$id validate 应通过", ScheduleCron.validate(expr, afterMillis, zone))

            val next3 = vector["expectedNext3Millis"] as? List<*>
            if (next3 != null) {
                var cursor = afterMillis
                for ((index, item) in next3.withIndex()) {
                    val expected = toLong(item, "$id.expectedNext3Millis[$index]")
                    val actual = ScheduleCron.nextTriggerAt(expr, cursor, zone)
                    assertEquals("$id expectedNext3Millis[$index]", expected, actual)
                    cursor = actual!!
                }
            }
        }
    }

    @Test
    fun sharedInvalidVectorsAllMatchExpectedErrors() {
        val root = loadVectors()
        val invalidVectors = root["invalidVectors"] as? List<*>
            ?: throw AssertionError("缺少 invalidVectors")
        assertEquals(35, invalidVectors.size)

        val jsonErrorCodes = (root["errorCodes"] as? List<*>)
            ?.map { it as String }
            ?: throw AssertionError("缺少 errorCodes")
        assertEquals(6, jsonErrorCodes.size)
        assertEquals(jsonErrorCodes.toSet(), ScheduleCron.ERROR_CODES.toSet())

        val seenErrors = LinkedHashSet<String>()
        for (raw in invalidVectors) {
            val vector = raw as? Map<*, *> ?: throw AssertionError("invalidVector 非对象")
            val id = vector["id"] as String
            val expr = vector["expr"] as String
            val expectedError = vector["expectedError"] as String
            val zone = ZoneId.of((vector["timeZone"] as? String) ?: "Asia/Shanghai")
            val afterMillis = vector["afterMillis"]?.let { toLong(it, "$id.afterMillis") } ?: 0L

            val result = ScheduleCron.evaluate(expr, afterMillis, zone)
            assertTrue("$id 应失败，实际：$result", result is ScheduleCron.Result.Failure)
            assertEquals(
                "$id expectedError",
                expectedError,
                (result as ScheduleCron.Result.Failure).errorCode,
            )
            assertEquals(
                "$id validate",
                expectedError,
                ScheduleCron.validate(expr, afterMillis, zone),
            )
            assertNull(
                "$id nextTriggerAt 应返回 null",
                ScheduleCron.nextTriggerAt(expr, afterMillis, zone),
            )
            seenErrors.add(expectedError)
        }
        // 35 条非法向量合计覆盖全部 6 个统一错误码。
        assertEquals(jsonErrorCodes.toSet(), seenErrors)
    }

    @Test
    fun nullExpressionIsFieldCount() {
        assertEquals(
            ScheduleCron.E_CRON_FIELD_COUNT,
            ScheduleCron.validate(null, 0L, ZoneId.of("Asia/Shanghai")),
        )
    }
}
