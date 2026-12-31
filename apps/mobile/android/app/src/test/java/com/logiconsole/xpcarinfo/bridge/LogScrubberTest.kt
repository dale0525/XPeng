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
            "authDataList" to "AUTH-LIST-01020304",
            "consumedDigests" to "digest-0102030405",
            "payloadJson" to "payload-json-0102030405",
            "bleVault" to "ble-vault-secret-010203",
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
    fun bleVaultMaterialPathsAreRedacted() {
        val hash = "0123456789abcdef".repeat(4)
        val absolute = LogScrubber.scrubLine(
            "vault file=/data/user/0/com.logiconsole.xpcarinfo/files/ble_materials/$hash.bin ok=1",
        )
        assertFalse("保险库文件名哈希仍原文：$absolute", absolute.contains(hash))
        assertTrue(absolute, absolute.contains("/ble_materials/<redacted>.bin"))
        assertTrue("尾部字段不该被连带擦掉：$absolute", absolute.contains("ok=1"))

        val relative = LogScrubber.scrubLine("open ble_materials/$hash.bin done")
        assertFalse("保险库文件名哈希仍原文：$relative", relative.contains(hash))
        assertTrue(relative, relative.contains("ble_materials/<redacted>.bin"))
        assertTrue(relative, relative.contains("done"))

        // 新格式 `<16hex>_<64hex>.bin`（账号短标签 + 车哈希）同样整段脱敏。
        val tag = "0123456789abcdef"
        val newName = "${tag}_$hash.bin"
        val newAbsolute = LogScrubber.scrubLine(
            "vault file=/data/user/0/com.logiconsole.xpcarinfo/files/ble_materials/$newName ok=1",
        )
        assertFalse("新格式文件名标签或哈希仍原文：$newAbsolute", newAbsolute.contains(tag))
        assertFalse("新格式文件名哈希仍原文：$newAbsolute", newAbsolute.contains(hash))
        assertTrue(newAbsolute, newAbsolute.contains("/ble_materials/<redacted>.bin"))
        assertTrue("尾部字段不该被连带擦掉：$newAbsolute", newAbsolute.contains("ok=1"))

        val newRelative = LogScrubber.scrubLine("open ble_materials/$newName done")
        assertEquals("open ble_materials/<redacted>.bin done", newRelative)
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

    // ---- W4 材料红线 + 明细行放行 ------------------------------------------------------

    @Test
    fun xpbkthMaterialIsErasedToPlaceholder() {
        // XPBKTH 前缀的 base64 材料无论作为字段值还是裸串，整段抹成 XPBKTH:***。
        val b64 = "XPBKTH" + "QUJDREVGR0hJSktMTU5PUFFSU1RVVldYWVo="
        val asValue = LogScrubber.scrubLine("diag material=$b64 tail=ok")
        assertFalse("XPBKTH 材料仍原文：$asValue", asValue.contains(b64))
        assertTrue(asValue, asValue.contains("XPBKTH:***"))
        assertTrue("尾部字段被误擦：$asValue", asValue.contains("tail=ok"))

        val bare = LogScrubber.scrubLine("copy $b64 end")
        assertFalse("裸 XPBKTH 材料仍原文：$bare", bare.contains(b64))
        assertTrue(bare, bare.contains("XPBKTH:***"))
    }

    @Test
    fun presignKiEdSnMaterialValuesAreErased() {
        // 预签帧三字节段 KI/ED/SN 以 hex 出现、且被键名引出时只抹值、留键名。
        val hex = "00112233445566778899aabbccddeeff"
        for (key in listOf("ki", "ed", "sn")) {
            val line = LogScrubber.scrubLine("frame $key=$hex tail=ok")
            assertFalse("$key 材料仍原文：$line", line.contains(hex))
            assertTrue("$key 未擦成 ***：$line", line.contains("$key=***"))
            assertTrue("尾部字段被误擦：$line", line.contains("tail=ok"))
        }
    }

    @Test
    fun gattDiscoveryLineSurvivesUntouched() {
        // 反向证据：gatt 行里的 UUID / props / mtu / cccd 是排障所需元数据，绝不能被误伤。
        val line = "ble: gatt services=0000ed28-abab-406d-832d-7ad799b479f7/" +
            "0000ed28-abab-9c8c-2801-b1a015e46d6c props=WRITE,WRITE_NO_RESPONSE mtu=247 cccd=indicate"
        assertEquals(line, LogScrubber.scrubLine(line))
    }

    @Test
    fun authStageLineSurvivesUntouched() {
        val line = "ble: auth stage=verify ok=true authState=0 failedReason=0"
        assertEquals(line, LogScrubber.scrubLine(line))
    }

    @Test
    fun realBase64MaterialAndQuotedPresignAreErased() {
        // 真实落盘形态：服务端 authDataList 里是 Base64("XPBKTH" + 20B)，前缀为真实 base64 前缀（测试内动态计算）。
        val payload = ByteArray(20) { (it + 1).toByte() }
        val base64Marker = java.util.Base64.getEncoder()
            .encodeToString("XPBKTH".toByteArray(Charsets.UTF_8))
        val b64 = java.util.Base64.getEncoder()
            .encodeToString("XPBKTH".toByteArray(Charsets.UTF_8) + payload)
        assertTrue("样本应以真实 Base64 前缀开始：$b64", b64.startsWith(base64Marker))
        val out = LogScrubber.scrubLine("diag material=$b64 tail=ok")
        assertFalse("Base64 材料仍原文：$out", out.contains(b64))
        assertTrue(out, out.contains("XPBKTH:***"))
        assertTrue("尾部字段被误擦：$out", out.contains("tail=ok"))

        // JSON 引号形态：{"ki":"…"} 与 ed='…'（单引号）。
        val ki = "00112233445566778899aabbccddeeff"
        val ed = "aabbccddeeff00112233445566778899"
        val sn = "0123456789abcdef0123456789abcdef"
        val json = LogScrubber.scrubLine("payload={\"ki\":\"$ki\",\"ed\":\"$ed\",\"sn\":\"$sn\"}")
        for (raw in listOf(ki, ed, sn)) {
            assertFalse("JSON 引号材料仍原文「$raw」：$json", json.contains(raw))
        }
        assertTrue(json, json.contains("ki=***"))
        assertTrue(json, json.contains("ed=***"))
        assertTrue(json, json.contains("sn=***"))

        // hex 落盘前缀 5850424b5448 起头的长 hex 串整段抹掉。
        val hexMaterial = "5850424b5448" + "00112233445566778899aabb"
        val hexOut = LogScrubber.scrubLine("raw=$hexMaterial tail=ok")
        assertFalse("hex 材料仍原文：$hexOut", hexOut.contains(hexMaterial))
        assertTrue(hexOut, hexOut.contains("XPBKTH:***"))
    }

    @Test
    fun materialPresignPositiveLinesSurviveUntouched() {
        // 反向证据：gatt 元数据（UUID/props/mtu/cccd）与 auth 阶段行不得被误擦。
        val gatt = "gatt services=0000ed28-abab-406d-832d-7ad799b479f7/2801 props=WRITE mtu=247 cccd=indicate"
        assertEquals(gatt, LogScrubber.scrubLine(gatt))
        val auth = "auth stage=hmac ok=true raw=0x1 authState=1 failedReason=0"
        assertEquals(auth, LogScrubber.scrubLine(auth))
    }

    // ---- W7a：JSON 引号坐标 / 新增敏感键 / vin 键值显式哈希 ---------------------------

    @Test
    fun jsonQuotedCoordinatesAreRedacted() {
        val json = LogScrubber.scrubLine("""{"latitude":31.23,"longitude":113.12}""")
        assertFalse("JSON 纬度仍原文：$json", json.contains("31.23"))
        assertFalse("JSON 经度仍原文：$json", json.contains("113.12"))
        assertTrue(json, json.contains("latitude=***"))
        assertTrue(json, json.contains("longitude=***"))

        val lat = LogScrubber.scrubLine("\"lat\": 22.5")
        assertFalse("引号 lat 仍原文：$lat", lat.contains("22.5"))
        assertTrue(lat, lat.contains("lat=***"))

        val lon = LogScrubber.scrubLine("\"lon\":-113.1")
        assertFalse("引号 lon 仍原文：$lon", lon.contains("-113.1"))
        assertFalse(lon, lon.contains("113.1"))
        assertTrue(lon, lon.contains("lon=***"))

        // 既有非 JSON 形态零回归。
        val plain = LogScrubber.scrubLine("lat=22.543096 lon=114.057865")
        assertFalse(plain, plain.contains("22.543096"))
        assertFalse(plain, plain.contains("114.057865"))
        assertTrue(plain, plain.contains("lat=***"))
        assertTrue(plain, plain.contains("lon=***"))
    }

    @Test
    fun newlyAddedSensitiveKeysAreRedactedInKeyValueAndJsonQuotedForms() {
        val cases = mapOf(
            "nickName" to "nickname-fixture",
            "nickname" to "nickname-lower-fixture",
            "userName" to "username-fixture",
            "username" to "username-lower-fixture",
            "clientId" to "clientid-fixture",
            "deviceId" to "deviceid-fixture",
            "mac" to "mac-fixture-value",
            "authDataList" to "authdatalist-fixture",
        )
        for ((key, value) in cases) {
            val plain = LogScrubber.scrubLine("diag: $key=$value tail=ok")
            assertFalse("$key 的值仍原文：$plain", plain.contains(value))
            assertTrue("$key 没被擦成 ***：$plain", plain.contains("$key=***"))
            assertTrue("尾部字段不该被连带擦掉：$plain", plain.contains("tail=ok"))

            val json = LogScrubber.scrubLine("diag: {\"$key\":\"$value\"} tail=ok")
            assertFalse("$key JSON 值仍原文：$json", json.contains(value))
            assertTrue("$key JSON 形态没被擦成 ***：$json", json.contains("$key=***"))
            assertTrue("尾部字段不该被连带擦掉：$json", json.contains("tail=ok"))
        }
        // 大小写不敏感。
        val upper = LogScrubber.scrubLine("""{"CLIENTID":"clientid-upper"}""")
        assertFalse(upper, upper.contains("clientid-upper"))
        assertTrue(upper, upper.contains("CLIENTID=***"))
    }

    @Test
    fun vinKeyValuesAreHashedUnlessAlreadyScrubbed() {
        val truncated = "LSJA1234"
        val plain = LogScrubber.scrubLine("diag: vin=$truncated tail=ok")
        assertFalse("截断 VIN 仍原文：$plain", plain.contains(truncated))
        assertTrue(plain, plain.contains("vin:${LogScrubber.vinHash(truncated)}"))
        assertTrue("尾部字段被误擦：$plain", plain.contains("tail=ok"))

        val json = LogScrubber.scrubLine("diag: {\"vin\":\"$truncated\"} tail=ok")
        assertFalse("JSON VIN 仍原文：$json", json.contains(truncated))
        assertTrue(json, json.contains("vin:${LogScrubber.vinHash(truncated)}"))
        assertTrue("尾部字段被误擦：$json", json.contains("tail=ok"))

        val full = LogScrubber.scrubLine("diag: vin=$vinUpper tail=ok")
        assertFalse(full, full.contains(vinUpper))
        assertTrue(full, full.contains("vin:${LogScrubber.vinHash(vinUpper)}"))

        // 已被掩码成 *** 的值视为已脱敏，导出时原样放行，不二次哈希。
        val masked = LogScrubber.scrubLine("diag: vin=*** tail=ok")
        assertEquals("diag: vin=*** tail=ok", masked)
    }

    @Test
    fun alreadyScrubbedVinAndMacValuesAreLeftUnchanged() {
        // JS 侧已输出 vin:<8hex> / mac:<8hex>，导出时不得二次哈希。
        for (line in listOf(
            "vin:abcd1234",
            "mac:abcd1234",
            "vin=-",
            "vin=abcd1234",
            "vin=ABCD1234",
            "mac=abcd1234",
            "mac=-",
            "vin=***",
            "mac=***",
        )) {
            assertEquals(line, LogScrubber.scrubLine(line))
        }

        // 原文/截断的非 hex 值仍按既有规则哈希。
        val truncated = LogScrubber.scrubLine("vin=京A12345")
        assertFalse(truncated, truncated.contains("京A12345"))
        assertTrue(truncated, truncated.startsWith("vin:"))
    }

    // ---- Issue #20：车型体检报告双层脱敏（幂等 + 脏报告擦除） ---------------------------

    @Test
    fun healthReportFormLinesSurviveScrubLineIdempotently() {
        // 报告样例逐行必须幂等：已脱敏的 8 位 hex（vin=/mac:/ref=）、字段形状、keys 列表
        // 与云控行不得被原生 LogScrubber 二次改写或擦掉，否则贴到 Issue 的报告会失真。
        val lines = listOf(
            "=== 小鹏友 · 车型体检报告 v1 ===",
            "app: v0.19.0 (10639) | 采集: 2026-12-07 10:22",
            "car: P5 (DF) | 车系: P5",
            "[cloud]",
            "cloudcap type=DF src=frontSeatHeat:function,frontSeatWind:function seatHeat=1 seatWind=1 backHeat=0",
            "vehiclefunctions type=DF total=96 on=18 ::AUTO_HOLD,BLE_FLASH_LIGHT_HORN,DRIVER_SEAT_HEAT_HARDWARE",
            "statusschema fields=312 domains=digital_vehicle(4/23),instant(8/188),interval(2/41) sig=9c1e77a0",
            "remotecap vin=3f9a1c02 result=ok count=19 keys=AUTO_PARK,BLE_FLASH_LIGHT_HORN," +
                "BLE_MUTUAL_AUTHENTICATION_REOPEN_SOFTWARE,DRIVER_SEAT_HEAT_HARDWARE,REMOTE_START_4G," +
                "SENTINEL_MODE,SUN_SHADE_SOFTWARE,WIFI_FACTOR_CDUID,FRONT_MIRROR_HEAT,WHEEL_HEAT," +
                "REMOTE_AC,FIND_CAR,LOCK,UNLOCK,TRUNK_OPEN,WINDOW_OPEN,HVAC_ON,SEAT_HEAT,AUTO_HOLD",
            "remotecap vin=3f9a1c02 result=error code=- shape=capabilities:array(1),uid:number,vin:string(5)",
            "[ble]",
            "cap typeCode=DF bleKeyVersion=2 mtu=160 findCar=0 mqttTrunk=0 tier=verified",
            "cloudkey: create/check hasBleKey=0 hasNfcPhoneKey=0 " +
                "fields=hasBleKey:boolean,hasNfcPhoneKey:boolean | cards=0 fields=- | " +
                "bleinfo slaves=3 fields=hv:string(3),macAddress:string(17),partNo:string(15)," +
                "slaveMacList:array(3),uid:number,vin:string(17) mac=7f3a1b02",
            "cloudkey: create/check hasBleKey=0 | cards=2 fields=cardNo:string(19),status:number " +
                "hashes=4a1c9f02,9b2e7c11 | bleinfo - mac=7f3a1b02",
            "fields=vin:string(17),uid:number,macAddress:string(17)",
            "trace (5):",
            "  10:18 ctl cmd=1 ack=200 msgId=0x70 controlId=- controlState=-",
            "  10:18 ble auth stage=car_n ok=true authState=- failedReason=-",
            "  10:18 ble gatt services=3 mtu=160 cccd=indicate",
            "  10:18 ble msgid new=0x1a2b seen=0",
            "  10:17 fallback reason=outOfRange elapsedMs=1512",
            "[cloud trace]",
            "  10:18 cloudcmd cap=hvacDefrost cmd=hvac.defrostFront.on st=3 ct=16 cv=1 mode=- zone=- src=cloud ref=5d0c1a2b",
            "  10:18 cloudack cap=hvacDefrost cmd=hvac.defrostFront.on ref=5d0c1a2b ok=1 elapsedMs=842",
        )
        for (line in lines) {
            assertEquals("报告行被二次改写：$line", line, LogScrubber.scrubLine(line))
        }
    }

    @Test
    fun dirtyReportLinesLoseEverySensitiveValue() {
        val b64 = "XPBKTH" + "QUJDREVGR0hJSktMTU5PUFFSU1RVVldYWVo="
        val dirtyLines = listOf(
            "remotecap vin=$vinUpper result=ok count=19 keys=AUTO_PARK",
            "cloudkey: create/check hasBleKey=0 | bleinfo slaves=1 mac=$macColon",
            "cloudkey: cards=1 cardNo=6222020200112345678 nickName=昵称样本",
            "trace: 10:18 ctl cmd=1 ack=200 accessToken=$accessToken",
            "trace: 10:18 ctl material=$b64 tail=ok",
            "car: P5 (DF) mobile=$mobile plate=$plate lat=22.543096 lon=114.057865",
        )
        val rawSensitive = listOf(
            vinUpper, macColon, "6222020200112345678", "昵称样本", accessToken, b64,
            mobile, plate, "B12345", "22.543096", "114.057865",
        )
        for (line in dirtyLines) {
            val clean = LogScrubber.scrubLine(line)
            for (raw in rawSensitive) {
                assertFalse("脏报告行仍泄漏原文「$raw」：\n$clean", clean.contains(raw))
            }
        }
        val vinLine = LogScrubber.scrubLine(dirtyLines[0])
        assertTrue(vinLine, vinLine.contains("vin:${LogScrubber.vinHash(vinUpper)}"))
        val macLine = LogScrubber.scrubLine(dirtyLines[1])
        assertTrue(macLine, Regex("""mac:[0-9a-f]{8}""").containsMatchIn(macLine))
        val keyLine = LogScrubber.scrubLine(dirtyLines[2])
        assertTrue(keyLine, keyLine.contains("cardNo=***"))
        assertTrue(keyLine, keyLine.contains("nickName=***"))
        val tokenLine = LogScrubber.scrubLine(dirtyLines[3])
        assertTrue(tokenLine, tokenLine.contains("accessToken=***"))
        val materialLine = LogScrubber.scrubLine(dirtyLines[4])
        assertTrue(materialLine, materialLine.contains("XPBKTH:***"))
        assertTrue(materialLine, materialLine.contains("tail=ok"))
        val geoLine = LogScrubber.scrubLine(dirtyLines[5])
        assertTrue(geoLine, geoLine.contains("lat=***"))
        assertTrue(geoLine, geoLine.contains("lon=***"))
        assertTrue(geoLine, geoLine.contains("粤**"))
    }

    @Test
    fun byokKeysAndSkShapeAreErased() {
        // BYOK：API Key / OpenAI Key / Base URL / endpoint 与裸 sk-* 密钥形状都必须擦除。
        val sk = "sk-" + "A1b2C3d4E5f6G7h8I9j0K1l2"
        val cases = mapOf(
            "apiKey" to sk,
            "api_key" to sk,
            "openaiKey" to ("sk-or-v1-" + "0123456789abcdef0123456789abcdef"),
            "baseUrl" to "https://api.deepseek.com/v1",
            "base_url" to "https://api.openai.com/v1",
            "endpoint" to "https://ark.cn-beijing.volces.com/api/v3",
        )
        for ((key, value) in cases) {
            val line = LogScrubber.scrubLine("llm: $key=$value tail=ok")
            assertFalse("$key 的值仍原文：$line", line.contains(value))
            assertTrue("$key 没被擦成 ***：$line", line.contains("$key=***"))
            assertTrue("尾部字段不该被连带擦掉：$line", line.contains("tail=ok"))
        }
        // 裸 sk-*（无键名）也要擦。
        val bare = LogScrubber.scrubLine("upstream failed using $sk now")
        assertFalse(bare, bare.contains(sk))
        assertTrue(bare, bare.contains("sk:***"))
        // 普通带连字符文本不能被误伤。
        assertEquals("task-list openness", LogScrubber.scrubLine("task-list openness"))
    }

    // ---- Issue #48：Wi-Fi SSID / 地点名键值与裸坐标数组脱敏 ----------------------------

    @Test
    fun ssidAndPlaceNameKeysAreErasedInPlainAndJsonQuotedForms() {
        val cases = mapOf(
            "ssid" to "HomeNet-Secret-5G",
            "wifiSsid" to "Office-WiFi-2.4G",
            "wifi_ssid" to "Cafe-Guest",
            "wifiName" to "MyPhoneHotspot",
            "wifi_name" to "Studio-5G",
            "placeName" to "车主家-详细地址",
            "place_name" to "公司地址",
            "locationName" to "学校门口",
            "location_name" to "父母家",
        )
        for ((key, value) in cases) {
            val plain = LogScrubber.scrubLine("diag: $key=$value tail=ok")
            assertFalse("$key 的值仍原文：$plain", plain.contains(value))
            assertTrue("$key 没被擦成 ***：$plain", plain.contains("$key=***"))
            assertTrue("尾部字段被误伤：$plain", plain.contains("tail=ok"))

            val json = LogScrubber.scrubLine("diag: {\"$key\":\"$value\"} tail=ok")
            assertFalse("$key JSON 值仍原文：$json", json.contains(value))
            assertTrue("$key JSON 形态没被擦成 ***：$json", json.contains("$key=***"))
            assertTrue("尾部字段被误伤：$json", json.contains("tail=ok"))
        }
        val upper = LogScrubber.scrubLine("diag: WIFISSID=Upper-Case tail=ok")
        assertFalse(upper, upper.contains("Upper-Case"))
        assertTrue(upper, upper.contains("***"))
        assertTrue(upper, upper.contains("tail=ok"))
    }

    @Test
    fun bareCoordinateArraysAreErasedWhileNormalNumericArraysSurvive() {
        for (raw in listOf(
            "[114.057865, 22.543096]",
            "[114.057865,22.543096]",
            "[\"114.057865\",\"22.543096\"]",
            "[22.543096, 114.057865]",
            "coords=[-113.12, 31.23]",
        )) {
            val out = LogScrubber.scrubLine("diag: $raw tail=ok")
            assertFalse("坐标数组仍含经度：$out", out.contains("114.057865") || out.contains("113.12"))
            assertFalse("坐标数组仍含纬度：$out", out.contains("22.543096") || out.contains("31.23"))
            assertTrue("坐标数组未擦除：$out", out.contains("[***,***]"))
            assertTrue("尾部字段被误伤：$out", out.contains("tail=ok"))
        }
        // 正常非敏感数字数组与既有诊断字段不误伤。
        for (normal in listOf(
            "values=[1, 2, 3]",
            "values=[1,2]",
            "values=[1.5, 2.5]",
            "body=[36.5, 98.6] tail=ok",
            "fields=capabilities:array(1),vin:string(5)",
            "cloudcap type=DF src=frontSeatHeat:function,steeringHeat:function seatHeat=1",
            "statusschema vin=3f9a1c02 fields=2 ::instant.seat.driver_seat_heat=2 interval.charge.voltage=number",
        )) {
            assertEquals("正常文本被误伤：$normal", normal, LogScrubber.scrubLine(normal))
        }
    }

    // ---- Issue #48 复审：结构/转义感知扫描与坐标数组边界 ------------------------------

    @Test
    fun multiWordSsidAndPlaceNamesAreErasedCompletely() {
        for (input in listOf(
            "diag: ssid=My Secret Home",
            "diag: ssid=My Secret Home tail=ok",
            "diag: placeName=我家 详细地址 tail=ok",
        )) {
            val out = LogScrubber.scrubLine(input)
            assertFalse("多词值留下后缀：$out", out.contains("Secret Home"))
            assertFalse("多词值留下后缀：$out", out.contains("我家 详细地址"))
            assertTrue("多词值未擦成 ***：$out", out.contains("***"))
            if (input.contains("tail=ok")) assertTrue("尾部字段被误伤：$out", out.contains("tail=ok"))
        }
    }

    @Test
    fun escapedQuotesSingleQuotedKeysAndDoubleEncodedJsonAreScrubbed() {
        // JSON 字符串值含转义双引号：不得在 \" 处提前截断泄露后缀，并保留后续字段。
        val escaped = LogScrubber.scrubLine(
            """diag: {"ssid":"My \"Secret\" Home","state":"ok"} tail=ok""",
        )
        assertFalse("转义引号泄露后缀：$escaped", escaped.contains("Secret"))
        assertFalse("转义引号泄露后缀：$escaped", escaped.contains("Home"))
        assertTrue("后续 JSON 字段被误删：$escaped", escaped.contains("\"state\":\"ok\""))
        assertTrue("尾部字段被误删：$escaped", escaped.contains("tail=ok"))

        // 单引号键值。
        val single = LogScrubber.scrubLine("diag: {'ssid': 'My Secret Home'} tail=ok")
        assertFalse("单引号键值仍含原文：$single", single.contains("My Secret Home"))
        assertTrue("单引号键值未擦成 ***：$single", single.contains("ssid=***"))
        assertTrue("尾部字段被误伤：$single", single.contains("tail=ok"))

        // 二次编码 JSON：\"ssid\":\"My Secret Home\"。
        val encoded = LogScrubber.scrubLine(
            """diag: {\"ssid\":\"My Secret Home\",\"state\":\"ok\"} tail=ok""",
        )
        assertFalse("二次编码仍含 Secret：$encoded", encoded.contains("Secret"))
        assertFalse("二次编码仍含 Home：$encoded", encoded.contains("Home"))
        assertTrue("二次编码后续字段被误删：$encoded", encoded.contains("state"))
        assertTrue("尾部字段被误伤：$encoded", encoded.contains("tail=ok"))
    }

    @Test
    fun matchedPlaceNameIsErasedWithoutTouchingOrdinaryNameFields() {
        val placeJson = LogScrubber.scrubLine(
            """diag: {"matchedPlace":{"name":"车主家-详细地址","distanceM":12},"state":"ok"} tail=ok""",
        )
        assertFalse("matchedPlace.name 仍原文：$placeJson", placeJson.contains("车主家-详细地址"))
        assertTrue("distanceM 被误伤：$placeJson", placeJson.contains("\"distanceM\":12"))
        assertTrue("后续 JSON 被误删：$placeJson", placeJson.contains("\"state\":\"ok\""))
        assertTrue("尾部字段被误伤：$placeJson", placeJson.contains("tail=ok"))

        val placePlain = LogScrubber.scrubLine("diag: matchedPlace={name: 车主家-详细地址, distanceM: 12} tail=ok")
        assertFalse("非引号 matchedPlace.name 仍原文：$placePlain", placePlain.contains("车主家-详细地址"))
        assertTrue("distanceM 被误伤：$placePlain", placePlain.contains("distanceM"))

        val placeDotted = LogScrubber.scrubLine("diag: matchedPlace.name=车主家-详细地址 tail=ok")
        assertFalse("dotted matchedPlace.name 仍原文：$placeDotted", placeDotted.contains("车主家-详细地址"))
        assertTrue("尾部字段被误伤：$placeDotted", placeDotted.contains("tail=ok"))

        // 普通无关 "name" 字段不得被误伤。
        val ordinary = """diag: {"name":"普通名字"} tail=ok"""
        assertEquals(ordinary, LogScrubber.scrubLine(ordinary))
    }

    @Test
    fun mixedPrecisionAndScientificCoordinateArraysAreScrubbedWithoutTouchingTemps() {
        for (raw in listOf(
            "[114, 22.543096]",
            "[-1.14057865e2, 22.543096]",
            "[114.057865, 22]",
            "[\"114\", \"22.543096\"]",
        )) {
            val out = LogScrubber.scrubLine("diag: $raw tail=ok")
            assertFalse("坐标数组仍含 114：$out", out.contains("114"))
            assertFalse("坐标数组仍含 22.543096：$out", out.contains("22.543096"))
            assertFalse("坐标数组仍含科学计数：$out", out.contains("-1.14057865e2"))
            assertTrue("坐标数组未擦除：$out", out.contains("[***,***]"))
            assertTrue("尾部字段被误伤：$out", out.contains("tail=ok"))
        }
        for (normal in listOf(
            "diag: temps=[21.25, 22.75] tail=ok",
            "diag: body=[36.5, 98.6] tail=ok",
        )) {
            assertEquals("正常低精度数组被误伤：$normal", normal, LogScrubber.scrubLine(normal))
        }
        assertEquals(
            "diag: coords=[***,***] tail=ok",
            LogScrubber.scrubLine("diag: coords=[-113.12, 31.23] tail=ok"),
        )
    }

    // ---- Issue #48 终审残余：JSON 换行空白、撇号、形状精确匹配、未闭合对象、3 位坐标 ----

    @Test
    fun reviewRoundTwoWhitespaceApostropheShapeAndUnclosedMatchedPlace() {
        val ssidNewline = LogScrubber.scrubLine("diag: {\"ssid\":\n  \"MyWifi\",\"state\":\"ok\"} tail=ok")
        assertFalse("换行后 SSID 仍泄露：$ssidNewline", ssidNewline.contains("MyWifi"))
        assertTrue("后续字段被误删：$ssidNewline", ssidNewline.contains("\"state\":\"ok\""))
        assertTrue("尾部字段被误伤：$ssidNewline", ssidNewline.contains("tail=ok"))

        val tokenNewline = LogScrubber.scrubLine("diag: {\"token\":\r\n\t\"abc\"} tail=ok")
        assertFalse("换行/制表符后 token 仍泄露：$tokenNewline", tokenNewline.contains("abc"))
        assertTrue("尾部字段被误伤：$tokenNewline", tokenNewline.contains("tail=ok"))

        val eqNewline = LogScrubber.scrubLine("diag: ssid=\n  \"MyWifi\" tail=ok")
        assertFalse("等号换行后 SSID 仍泄露：$eqNewline", eqNewline.contains("MyWifi"))
        assertTrue("尾部字段被误伤：$eqNewline", eqNewline.contains("tail=ok"))

        val apostrophe = LogScrubber.scrubLine("diag: ssid=Bob's Home tail=ok")
        assertFalse("词内撇号截断泄露 Bob：$apostrophe", apostrophe.contains("Bob"))
        assertFalse("词内撇号截断泄露 Home：$apostrophe", apostrophe.contains("Home"))
        assertTrue("词内撇号值未擦成 ***：$apostrophe", apostrophe.contains("ssid=***"))
        assertTrue("尾部字段被误伤：$apostrophe", apostrophe.contains("tail=ok"))

        val shapeLookalike = LogScrubber.scrubLine("diag: ssid=number Secret Home")
        assertFalse("前缀形状误放行泄露 Secret：$shapeLookalike", shapeLookalike.contains("Secret"))
        assertFalse("前缀形状误放行泄露 Home：$shapeLookalike", shapeLookalike.contains("Home"))
        assertTrue("伪形状值未整体擦除：$shapeLookalike", shapeLookalike.contains("ssid=***"))
        assertEquals("diag: uid:number", LogScrubber.scrubLine("diag: uid:number"))
        assertEquals("diag: keyId:string(32))", LogScrubber.scrubLine("diag: keyId:string(32))"))

        val unclosed = LogScrubber.scrubLine("diag: {\"matchedPlace\":{\"name\":\"Home\"")
        assertFalse("未闭合 matchedPlace.name 仍泄露：$unclosed", unclosed.contains("Home"))
        assertTrue("未闭合 matchedPlace.name 未擦除：$unclosed", unclosed.contains("name=***"))
    }

    @Test
    fun reviewRoundTwoThreeDecimalCoordinatesAndPluralKeyAreScrubbedWithoutTouchingTemps() {
        for (raw in listOf(
            "[114.058, 22.543]",
            "[114.058, 22]",
            "coordinates: [114.058, 22.543]",
            "coordinates=[114.05, 22.54]",
        )) {
            val out = LogScrubber.scrubLine("diag: $raw tail=ok")
            assertFalse("3 位/coordinates 坐标仍泄露 114：$out", out.contains("114"))
            assertFalse("3 位/coordinates 坐标仍泄露 22.543：$out", out.contains("22.543"))
            assertTrue("3 位/coordinates 坐标未擦除：$out", out.contains("[***,***]"))
            assertTrue("尾部字段被误伤：$out", out.contains("tail=ok"))
        }
        for (normal in listOf(
            "diag: temps=[21.25, 22.75] tail=ok",
            "diag: body=[36.5, 98.6] tail=ok",
        )) {
            assertEquals("正常低精度数组被误伤：$normal", normal, LogScrubber.scrubLine(normal))
        }
    }

    // ---- Issue #48 第 3 轮微修：& 值边界与词内撇号花括号范围 ---------------------------

    @Test
    fun reviewRoundThreeAmpersandBoundaryAndWordInternalApostropheInMatchedPlace() {
        val ampersandValue = LogScrubber.scrubLine("diag: ssid=Bob & Carol tail=ok")
        assertFalse("& 值截断泄露 Bob：$ampersandValue", ampersandValue.contains("Bob"))
        assertFalse("& 值截断泄露 Carol：$ampersandValue", ampersandValue.contains("Carol"))
        assertTrue("尾部字段被误伤：$ampersandValue", ampersandValue.contains("tail=ok"))

        val queryBare = LogScrubber.scrubLine("diag: ssid=A&B_5G&token=xyz")
        assertFalse("URL query 无空格 & 泄露 A：$queryBare", queryBare.contains("A"))
        assertFalse("URL query 无空格 & 泄露 B_5G：$queryBare", queryBare.contains("B_5G"))
        assertFalse("URL query token 未脱敏泄露 xyz：$queryBare", queryBare.contains("xyz"))
        assertTrue("URL query &token 分隔结构被破坏：$queryBare", queryBare.contains("&token=***"))

        val queryNormal = LogScrubber.scrubLine("diag: ssid=MyWifi&status=ok")
        assertFalse("常规 query 泄露 SSID：$queryNormal", queryNormal.contains("MyWifi"))
        assertTrue("常规 query status 被误伤：$queryNormal", queryNormal.contains("status=ok"))
        assertTrue("常规 query 未擦成 ***：$queryNormal", queryNormal.contains("ssid=***"))

        val placeApostrophe = LogScrubber.scrubLine(
            "diag: matchedPlace={name: Bob's Home, distanceM: 25} name=normal",
        )
        assertFalse("matchedPlace 内 name 仍原文：$placeApostrophe", placeApostrophe.contains("Bob's Home"))
        assertFalse("matchedPlace 内 name 仍泄露 Bob：$placeApostrophe", placeApostrophe.contains("Bob"))
        assertTrue("distanceM 被误伤：$placeApostrophe", placeApostrophe.contains("distanceM: 25"))
        assertTrue("对象外 name=normal 被误擦：$placeApostrophe", placeApostrophe.contains("name=normal"))
    }
}