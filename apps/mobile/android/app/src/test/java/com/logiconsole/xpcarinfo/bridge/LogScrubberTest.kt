package com.logiconsole.xpcarinfo.bridge

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.ByteArrayInputStream
import java.io.ByteArrayOutputStream

/**
 * 导出/分享日志的脱敏红线：**用户点分享，等于把这份文件发到公开 Issue**。
 *
 * 这些断言的立场是「即使上游全错，出口也不能泄漏」——每条用例都是一行真实形状的脏日志：
 * 明文 MAC、完整 BLE 帧、多段 Cookie、裸 JWT、手机号、车牌、坐标、车型直播地址。
 */
class LogScrubberTest {

    private val macColon = "AA:BB:CC:DD:EE:FF"
    private val macDash = "AA-BB-CC-DD-EE-FF"
    private val vinUpper = "LDC61A2A1NG123456"
    private val vinLower = vinUpper.lowercase()
    private val mobile = "13812345678"
    private val plate = "粤B12345"
    private val jwt = "eyJhbGciOiJIUzI1NiJ9.eyJ1aWQiOjEyMzQ1Njc4OTB9.c2lnbmF0dXJlLXZhbHVl"
    private val accessToken = "at_9f86d081884c7d65"
    private val cookieHead = "acw_tc=1a2b3c4d5e6f7a8b"
    private val cookieTail = "uab_collina=987654321012345678"
    private val bleFrame = "a1b2c3d4e5f60718293a4b5c6d7e8f90"

    @Test
    fun macsAreReplacedByAStableShortHashForBothSeparators() {
        val line = LogScrubber.scrubLine("ble: conn mac=$macColon state=connected")
        assertFalse("明文 MAC 仍在日志里：$line", line.contains(macColon))
        assertTrue(line, Regex("""mac:[0-9a-f]{8}""").containsMatchIn(line))
        // 分隔符与大小写都不能改变映射，否则同一根 MAC 会看起来像两辆车。
        val dash = LogScrubber.scrubLine("ble: conn mac=$macDash")
        val colonLower = LogScrubber.scrubLine("ble: conn mac=${macColon.lowercase()}")
        assertEquals(
            Regex("""mac:[0-9a-f]{8}""").find(line)!!.value,
            Regex("""mac:[0-9a-f]{8}""").find(dash)!!.value,
        )
        assertEquals(
            Regex("""mac:[0-9a-f]{8}""").find(line)!!.value,
            Regex("""mac:[0-9a-f]{8}""").find(colonLower)!!.value,
        )
        // 稳定但不可逆：同一进程内同车一致，换一根 MAC 必须不同。
        assertEquals(LogScrubber.macHash(macColon), LogScrubber.macHash(macDash.lowercase()))
        assertNotEquals(LogScrubber.macHash(macColon), LogScrubber.macHash("AA:BB:CC:DD:EE:00"))
    }

    @Test
    fun vinsAreHashedCaseInsensitivelyAndKeepNoRawCharacters() {
        val upper = LogScrubber.scrubLine("diag switchVehicle vin=$vinUpper -> vin=$vinLower")
        assertFalse(upper, upper.contains(vinUpper))
        assertFalse(upper, upper.contains(vinLower))
        val hashes = Regex("""vin:[0-9a-f]{8}""").findAll(upper).map { it.value }.toList()
        assertEquals(2, hashes.size)
        assertEquals(hashes[0], hashes[1])
        assertEquals(LogScrubber.vinHash(vinUpper), LogScrubber.vinHash(vinLower))
    }

    @Test
    fun bleFramesKeepOnlyDirectionAndByteCount() {
        val line = LogScrubber.scrubLine("ble: tx 16B $bleFrame")
        assertFalse("BLE 原始帧仍在日志里：$line", line.contains(bleFrame))
        assertTrue(line, line.contains("tx 16B [redacted]"))

        val rx = LogScrubber.scrubLine("ble: rx 17B ${bleFrame}00")
        assertFalse(rx, rx.contains(bleFrame))
        assertTrue(rx, rx.contains("rx 17B [redacted]"))
        // 非帧文本不能被误伤（`rx 3B` 后面跟的不是十六进制串）。
        assertEquals(
            "ble: rx 3B dropped",
            LogScrubber.scrubLine("ble: rx 3B dropped"),
        )
    }

    @Test
    fun multiSegmentCookieAndSetCookieAreErasedToEndOfLine() {
        for (header in listOf("Cookie:", "cookie:", "Set-Cookie:", "set-cookie=")) {
            val line = LogScrubber.scrubLine("http: request id=42 $header $cookieHead; $cookieTail")
            assertTrue("请求上下文不该被一起擦掉：$line", line.contains("request id=42"))
            assertFalse("多段 Cookie 只擦到第一个分号：$line", line.contains(cookieHead))
            assertFalse("多段 Cookie 只擦到第一个分号：$line", line.contains(cookieTail))
            assertFalse(line, line.contains("1a2b3c4d5e6f7a8b"))
        }
    }

    @Test
    fun bareJwtsAndBearerTokensNeverSurvive() {
        val line = LogScrubber.scrubLine("auth: bearer $accessToken jwt $jwt")
        assertFalse(line, line.contains(accessToken))
        assertFalse(line, line.contains(jwt))
        assertTrue(line, line.contains("jwt:***"))
    }

    @Test
    fun phonesPlatesAndCoordinatesAreRedacted() {
        val line = LogScrubber.scrubLine("owner mobile=$mobile plate=$plate lat=22.543096 lon=114.057865")
        assertFalse(line, line.contains(mobile))
        assertFalse(line, line.contains(plate))
        assertFalse(line, line.contains("B12345"))
        assertFalse(line, line.contains("22.543096"))
        assertFalse(line, line.contains("114.057865"))
        assertTrue(line, line.contains("粤**"))
        assertTrue(line, line.contains("lat=***"))
        // 不是车牌的纯数字不该被吃掉。
        assertEquals("o: 已行驶 12345 公里", LogScrubber.scrubLine("o: 已行驶 12345 公里"))
    }

    @Test
    fun everySensitiveKeyValueIsErased() {
        val cases = mapOf(
            "accessToken" to accessToken,
            "refreshToken" to "rt_9f86d081884c7d65",
            "sData" to "c2VjcmV0LXNkYXRh",
            "authData" to "AUTH-0001020304",
            "verifyCode" to "a1b2c3d4",
            "cardNo" to "6222020200112345678",
            "privateKey" to "MIIEvQIBADANBg",
            "clientCert" to "MIIC-abcdef",
            "xp-uid" to "1234567890",
            "userId" to "1234567890",
            "plateNo" to plate,
            "keyMac" to macColon,
            "bleMac" to macDash,
            "xpSign" to "xp-sign-0102030405",
            "signature" to "sig-abcdef0123456789",
            "ticket" to "ticket-abcdef012345",
            "camera_live_url" to "rtmp://live.xiaopeng.com/live/abcdef?token=deadbeef",
        )
        for ((key, value) in cases) {
            val line = LogScrubber.scrubLine("diag: $key=$value tail=ok")
            assertFalse("$key 的值仍原文：$line", line.contains(value))
            assertTrue("$key 没被擦成 ***：$line", line.contains("$key=***"))
            assertTrue("尾部字段不该被连带擦掉：$line", line.contains("tail=ok"))
        }
    }

    @Test
    fun fieldShapeSummariesSurviveWhileRealValuesDoNot() {
        // `fields=` 是「字段名:形状」列表，回答的是「服务端下发了哪些顶层字段」。
        // 形状声明本身不含原文，把它擦掉只会让导出的日志失去诊断价值。
        val shapes =
            "fields=function:object(0),ownerInfo:object(2),permissions:object(1)," +
                "plateNo:string(7),relationType:number,uid:number,vin:string(17)"
        assertEquals(shapes, LogScrubber.scrubLine(shapes))
        // 同一个键带上真实值时仍必须擦。
        assertFalse(LogScrubber.scrubLine("plateNo=$plate").contains("B12345"))
        assertFalse(LogScrubber.scrubLine("uid=1234567890").contains("1234567890"))
        assertTrue(LogScrubber.scrubLine("uid=1234567890").contains("uid=***"))
    }

    @Test
    fun theHashIsEightLowercaseHexCharacters() {
        for (value in listOf(macColon, vinUpper, "1234567890", "…不带引号的中文…")) {
            val hash = LogScrubber.hash(value)
            assertTrue(hash, Regex("^[0-9a-f]{8}$").matches(hash))
        }
        assertEquals("-", LogScrubber.hash(""))
        assertEquals("-", LogScrubber.hash(null))
    }

    @Test
    fun scrubStreamRewritesEveryLineAndKeepsTheLineCount() {
        val input = buildString {
            appendLine("=== app start pid=123 ===")
            appendLine("ble: conn state=connected mac=$macColon")
            appendLine("ble: tx 16B $bleFrame")
            appendLine("diag: vin=$vinUpper cookie=$cookieTail")
            appendLine("diag: owner mobile=$mobile")
        }
        val out = ByteArrayOutputStream()
        LogScrubber.scrubStream(ByteArrayInputStream(input.toByteArray()), out)
        val scrubbed = out.toString(Charsets.UTF_8.name())
        val lines = scrubbed.trimEnd('\n').split('\n')
        assertEquals(5, lines.size)
        assertEquals("=== app start pid=123 ===", lines[0])
        for (raw in listOf(macColon, bleFrame, vinUpper, cookieTail, mobile)) {
            assertFalse("落盘内容仍含原文 $raw：\n$scrubbed", scrubbed.contains(raw))
        }
        assertTrue(scrubbed, scrubbed.contains("mac:"))
        assertTrue(scrubbed, scrubbed.contains("vin:"))
    }

    @Test
    fun aComplexDirtyLineLosesNothingSensitiveAtAll() {
        // 真实形状：一条诊断行里同时混着车、钥匙、令牌与坐标。
        val dirty =
            "diag switchVehicle from=$vinUpper -> to=${vinLower} " +
                "mac=$macColon keyMac=$macDash " +
                "accessToken=$accessToken Bearer $jwt " +
                "Cookie: $cookieHead; $cookieTail " +
                "mobile=$mobile plate=$plate " +
                "camera_live_url=rtmp://live.xiaopeng.com/live/abcdef?token=deadbeef " +
                "lat=22.543096 lng=114.057865"
        val clean = LogScrubber.scrubLine(dirty)
        for (raw in listOf(
            vinUpper, vinLower, macColon, macDash, accessToken, jwt,
            cookieHead, cookieTail, mobile, plate, "B12345",
            "22.543096", "114.057865", "deadbeef",
        )) {
            assertFalse("这条脏行仍泄漏原文「$raw」：\n$clean", clean.contains(raw))
        }
        assertTrue(clean, clean.contains("diag switchVehicle from=vin:"))
    }
}