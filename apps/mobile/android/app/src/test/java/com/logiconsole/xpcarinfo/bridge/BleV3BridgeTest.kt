package com.logiconsole.xpcarinfo.bridge

import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * Issue #22 · WP-B 原生桥接纯逻辑（`BleV3Bridge`）+ 三代脱敏负向（`LogScrubber`）。
 *
 * 纯 JVM、无 Android 依赖，`./gradlew testDebugUnitTest` 可跑。
 */
class BleV3BridgeTest {

    /** 真实 V3 token 布局：indicator(8) | keyId(16) | authKey(32) | message(10) = 66B。 */
    private val tokenHex =
        "33".repeat(8) + "22".repeat(16) + "11".repeat(32) + "44".repeat(10)

    @Test
    fun propertiesToNamesFollowsFixedOrder() {
        assertEquals(emptyList<String>(), BleV3Bridge.propertiesToNames(0))
        val all = BleV3Bridge.PROP_READ or BleV3Bridge.PROP_WRITE or
            BleV3Bridge.PROP_WRITE_NO_RESPONSE or BleV3Bridge.PROP_NOTIFY or BleV3Bridge.PROP_INDICATE
        assertEquals(
            listOf("READ", "WRITE", "WRITE_NO_RESPONSE", "NOTIFY", "INDICATE"),
            BleV3Bridge.propertiesToNames(all),
        )
        assertEquals(listOf("INDICATE"), BleV3Bridge.propertiesToNames(BleV3Bridge.PROP_INDICATE))
        assertEquals(
            listOf("WRITE", "WRITE_NO_RESPONSE"),
            BleV3Bridge.propertiesToNames(BleV3Bridge.PROP_WRITE or BleV3Bridge.PROP_WRITE_NO_RESPONSE),
        )
    }

    @Test
    fun buildTopologyKeepsServiceCharUuidHandlePropsAndMtu() {
        val raw = listOf(
            BleV3Bridge.RawService(
                "0000aaaa-1111-2222-3333-444444444444",
                listOf(
                    BleV3Bridge.RawChar(
                        "0000bbbb-1111-2222-3333-444444444444",
                        7,
                        listOf("WRITE", "WRITE_NO_RESPONSE"),
                    ),
                    BleV3Bridge.RawChar(
                        "0000cccc-1111-2222-3333-444444444444",
                        9,
                        listOf("INDICATE"),
                    ),
                ),
            ),
        )
        val topology = BleV3Bridge.buildTopology(raw, 247, "indicate")
        assertEquals(247, topology.negotiatedMtu)
        assertEquals("indicate", topology.cccd)
        assertEquals(1, topology.services.size)
        val svc = topology.services[0]
        assertEquals("0000aaaa-1111-2222-3333-444444444444", svc.service)
        assertEquals(2, svc.characteristics.size)
        assertEquals("0000bbbb-1111-2222-3333-444444444444", svc.characteristics[0].uuid)
        assertEquals(7, svc.characteristics[0].handle)
        assertEquals(listOf("WRITE", "WRITE_NO_RESPONSE"), svc.characteristics[0].properties)
        assertEquals(9, svc.characteristics[1].handle)
        assertEquals(listOf("INDICATE"), svc.characteristics[1].properties)
    }

    @Test
    fun mtuGateNeverTruncatesOversizeFrame() {
        assertEquals(244, BleV3Bridge.maxWritePayload(247))
        assertEquals(20, BleV3Bridge.maxWritePayload(23))
        assertEquals(-1, BleV3Bridge.maxWritePayload(0))
        assertEquals(-1, BleV3Bridge.maxWritePayload(-5))

        assertTrue(BleV3Bridge.frameFitsMtu(244, 247))
        assertTrue(BleV3Bridge.frameFitsMtu(1, 247))
        assertFalse(BleV3Bridge.frameFitsMtu(245, 247))
        assertTrue(BleV3Bridge.frameFitsMtu(20, 23))
        assertFalse(BleV3Bridge.frameFitsMtu(21, 23))
        assertFalse(BleV3Bridge.frameFitsMtu(10, 0))
        assertFalse(BleV3Bridge.frameFitsMtu(10, -1))
        assertFalse(BleV3Bridge.frameFitsMtu(0, 247))
    }

    @Test
    fun hexCodecRoundTripsAndRejectsInvalid() {
        val bytes = BleV3Bridge.hexToBytes("00ff10")
        assertArrayEquals(byteArrayOf(0, -1, 16), bytes)
        assertEquals("00ff10", BleV3Bridge.bytesToHex(bytes!!))
        assertNull(BleV3Bridge.hexToBytes("abc"))
        assertNull(BleV3Bridge.hexToBytes("zz"))
        assertNull(BleV3Bridge.hexToBytes(""))
        val token = BleV3Bridge.hexToBytes(tokenHex)
        assertEquals(66, token!!.size)
        assertEquals(tokenHex, BleV3Bridge.bytesToHex(token))
    }

    @Test
    fun logScrubberErasesV3BareHexTokenAndAllSegments() {
        val scrubbed = LogScrubber.scrubLine("ble v3 frame raw=$tokenHex done")
        assertFalse("裸 V3 token hex 仍在日志里", scrubbed.contains(tokenHex))
        assertFalse("大写 V3 token hex 仍在日志里", scrubbed.contains(tokenHex.uppercase()))
        val segments = listOf(
            "33".repeat(8),
            "22".repeat(16),
            "11".repeat(32),
            "44".repeat(10),
        )
        for (segment in segments) {
            assertFalse("V3 token 子段泄漏（${segment.length} hex）", scrubbed.lowercase().contains(segment))
        }
        assertTrue(scrubbed, scrubbed.contains("v3token:***"))
    }

    @Test
    fun logScrubberErasesV3KeyNamesButKeepsReportShapeFields() {
        val sessionKeyHex = "ab".repeat(256)
        val hmacKeyHex = "cd".repeat(16)
        val authKeyHex = "11".repeat(32)
        val keyIdHex = "22".repeat(16)
        val authDataHex = "ef".repeat(56)
        val line = "v3 authKey=$authKeyHex sessionKey=$sessionKeyHex hmacKey=$hmacKeyHex " +
            "keyId=$keyIdHex authData=$authDataHex"
        val scrubbed = LogScrubber.scrubLine(line)
        for (raw in listOf(authKeyHex, sessionKeyHex, hmacKeyHex, keyIdHex, authDataHex)) {
            assertFalse("V3 密钥键值未被擦除", scrubbed.contains(raw))
        }
        for (key in listOf("authKey", "sessionKey", "hmacKey", "keyId", "authData")) {
            assertTrue("$key 未擦成 ***：$scrubbed", scrubbed.contains("$key=***"))
        }

        // 体检报告 [cloud key] 字段不得被误擦。
        val report = LogScrubber.scrubLine("cloudkey getAuthData status=ok keyIdLen=16 keyIdHash=abcdef12 count=3")
        assertTrue(report, report.contains("keyIdLen=16"))
        assertTrue(report, report.contains("keyIdHash=abcdef12"))
    }
}
