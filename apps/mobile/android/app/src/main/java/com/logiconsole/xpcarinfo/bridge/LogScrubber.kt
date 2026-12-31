package com.logiconsole.xpcarinfo.bridge

import java.io.InputStream
import java.io.OutputStream
import java.security.MessageDigest
import java.security.SecureRandom

/**
 * 诊断日志的**最后一道脱敏**：导出/分享时把整份 `xpcarinfo.log` 逐行擦一遍。
 *
 * 为什么必须有这一层，而不是只靠「写日志时别写敏感值」：
 * 日志是一行行被不同代码路径拼出来的（原生 BLE 回调、JS 诊断行、历史版本写过的旧文件），
 * 任何一次「顺手把 mac / 整车帧打进去」都会永久留在文件里。用户点「分享」是把这个文件
 * 直接发到微信 / 公开 Issue，一旦泄漏就没有补救。所以出口必须能独立兜住，哪怕上游全错。
 *
 * 规则（与 `@xpeng/protocol/src/diagnostic-log` 的 JS 侧兜底保持一致）：
 * - 一次性钥匙材料：`XPBKTH` 前缀的 base64 整段 → `XPBKTH:***`；`ki=`/`ed=`/`sn=` 引出的 hex 值抹掉；
 * - MAC（`:` 或 `-` 分隔）→ `mac:<8 位 hex>`；17 位 VIN（大小写不敏感）→ `vin:<8 位 hex>`；
 * - BLE 原始帧 `tx 12B a1b2…` → `tx 12B [redacted]`（方向与字节数留着，帧内容一个不留）；
 * - `Bearer …`、裸 JWT、多段 `Cookie:` / `Set-Cookie:`（整段擦到行尾，不在第一个 `;` 截断）；
 * - 敏感键值（令牌 / sData / authData / 卡片号 / uid / 手机号 / 车牌 / 车钥匙 MAC / 签名 …）；
 * - 11 位大陆手机号、中国车牌、经纬度坐标。
 *
 * 哈希的盐是**进程级**的 `SecureRandom`：同一次运行里同一辆车映射到同一个短哈希（日志能
 * 对齐），重启后换盐（日志之间不可反查）。盐本身从不写进日志。
 *
 * 纯 JVM 实现、不依赖 Android 类型，因此可以直接跑 JVM 单测（见 `LogScrubberTest`）。
 */
object LogScrubber {
    private const val REDACTED = "[redacted]"

    /** 进程级盐：只在内存里参与哈希，绝不输出。 */
    private val salt: ByteArray = ByteArray(16).also { SecureRandom().nextBytes(it) }

    /** 不可逆短哈希：`SHA-256(salt ‖ 0 ‖ 小写化 + 去首尾空白的 value)` 的前 4 字节（8 位 hex）。 */
    fun hash(raw: String?): String {
        val text = raw?.trim()?.lowercase() ?: return "-"
        if (text.isEmpty()) return "-"
        val digest = MessageDigest.getInstance("SHA-256")
        digest.update(salt)
        digest.update(0)
        digest.update(text.toByteArray(Charsets.UTF_8))
        return hex8(digest.digest())
    }

    /** MAC 的哈希：分隔符先去掉，`AA-BB-…` 与 `aa:bb:…` 必须落到同一个值。 */
    fun macHash(raw: String?): String = hash(raw?.replace(":", "")?.replace("-", ""))

    /** VIN 的哈希（大小写不敏感由 [hash] 的小写化保证）。 */
    fun vinHash(raw: String?): String = hash(raw)

    private fun hex8(bytes: ByteArray): String {
        val sb = StringBuilder(8)
        for (i in 0 until 4) {
            val b = bytes[i].toInt() and 0xFF
            sb.append(HEX[b ushr 4]).append(HEX[b and 0x0F])
        }
        return sb.toString()
    }

    private val HEX = "0123456789abcdef".toCharArray()

    private val IGNORE_CASE = RegexOption.IGNORE_CASE

    // ③ 一次性钥匙材料：服务端 `authDataList` 里实际是 **Base64 编码**，其前缀是
    //    `base64("XPBKTH")`（8 个字符），而非字面 `XPBKTH`。三种落盘形态都要整段
    //    抹成 `XPBKTH:***`：字面 `XPBKTH`、Base64 前缀 `base64("XPBKTH")`、
    //    hex 前缀 `5850424b5448`（= hex("XPBKTH")）。
    //    必须在 VIN/MAC 等形状擦除**之前**先擦：材料串本身可能就是一大段 hex/base64，
    //    交给通用规则逐段处理只会把它拆散，而不是整段消失。
    private val XPBKTH = Regex("""XPBKTH[A-Za-z0-9+/=_-]*""")
    private val XPBKTH_B64 = Regex("""(?:WFBCS1RI|WFBLS1RI)[A-Za-z0-9+/=_-]*""")
    private val XPBKTH_HEX = Regex("""5850424[bB]5448[0-9A-Fa-f]*""")
    // ④ 预签帧三字节段：`ki=`/`ed=`/`sn=` 引出的 hex 值（KI/ED/SN 各 16B）抹掉，只留键名。
    //    同样排在 VIN/MAC 之前。支持 JSON 引号形态 `{"ki":"0011…"}` / `ed='aabb…'`。
    //    `\b` 前缀保证 `0000ed28…` 这类 UUID 里的 `ed` 不会被误撞。
    private val PRESIGN = Regex("""\b(ki|ed|sn)["']?\s*[:=]\s*["']?[0-9A-Fa-f]+["']?""", IGNORE_CASE)
    // ③b 三代（V3）裸 hex token 红线：V3 authData/token 是 hex 字符串（不是二代的 base64
    //    XPBKTH 前缀），无键名时现有形状规则接不住。真实 V3 token 布局
    //    `indicator(8)|keyId(16)|authKey(32)|message(>=0)` 最小 56B = 112 hex 字符，
    //    因此任何 ≥112 连续 hex 一律当高危材料整段抹掉（在 VIN/MAC 之前）。
    private val V3_TOKEN_HEX = Regex("""(?<![0-9A-Fa-f])[0-9A-Fa-f]{112,}(?![0-9A-Fa-f])""")

    // ① 多段 Cookie / Set-Cookie：值里天然带 `;`，必须擦到行尾，不能在第一个分号截断。
    private val COOKIE = Regex("""\b(set-cookie|setCookie|cookie)\b\s*[:=][^\r\n]*""", IGNORE_CASE)
    private val BEARER = Regex("""\bBearer\s+[A-Za-z0-9._~+/=-]+""", IGNORE_CASE)
    private val JWT = Regex("""\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+""")
    // BYOK 密钥形状：`sk-` 开头、后跟 ≥16 位 [A-Za-z0-9_-]。裸 Key（无键名）也必须擦。
    private val SK_KEY = Regex("""\bsk-[A-Za-z0-9_-]{16,}\b""")

    /**
     * 敏感键名（小写比较）。`password` 一条覆盖 MQTT 密码与所有 `*Password`。
     * 键名要当字面量拼进正则，所以这里逐个 [Regex.escape]。
     */
    private val SENSITIVE_KEYS = listOf(
        "accessToken", "access_token", "refreshToken", "refresh_token", "token",
        "cookie", "setCookie", "set-cookie", "sData", "cardNo", "card_no",
        "password", "passwd", "authorization",
        "authData", "auth_data", "verifyCode", "verify_code",
        "privateKey", "clientKey", "clientCert",
        "uid", "xp-uid", "userId", "user_id", "mobile", "phone",
        "plateNo", "plate_no", "keyMac", "bleMac", "xpSign", "xp-sign",
        "signature", "ticket", "camera_live_url",
        "nickName", "nickname", "userName", "username",
        "clientId", "deviceId", "mac", "authDataList",
        // BLE 登录材料保险库（Issue #57）：摘要集合、材料 JSON 与保险库字段。
        "consumedDigests", "payloadJson", "bleVault",
        // 位置 / Wi-Fi 隐私：Wi-Fi SSID 与常用地点名称（Issue #48）。
        "ssid", "wifiSsid", "wifi_ssid", "wifiName", "wifi_name",
        "placeName", "place_name", "locationName", "location_name",
        "matchedPlace.name",
        // 三代（V3）密钥材料键名：authKey(32B)/sessionKey(256B)/hmacKey(16B)/keyId(16B)。
        "authKey", "auth_key", "sessionKey", "session_key", "hmacKey", "hmac_key", "keyId", "key_id",
        // BYOK / 大模型接入：API Key、OpenAI Key、自定义接入点与 Base URL。
        "apiKey", "api_key", "openaiKey", "endpoint", "baseUrl", "base_url",
    )

    /**
     * 字段形状声明（`string(17)` / `object(2)` / `number` …）不是机密。
     *
     * `vehicleListLogLine` 的 `fields=` 就是「字段名:形状」列表，用来回答「服务端下发了
     * 哪些顶层字段」；当「键=值」一并擦掉的话，隐私保护就变成了观测能力丢失。形状声明
     * 不可能是一串令牌/手机号/车牌，放行不会降低脱敏强度。
     */
    private val SHAPE_VALUE =
        """(?:string\(\d+\)|array\(\d+\)|object\(\d+\)|number|boolean|null|undefined|function)"""

    /** 已经脱敏过的稳定形态：8 位 hex 哈希、`-` 占位或 `***` 掩码，导出时不得二次哈希。 */
    private val ALREADY_SCRUBBED = Regex("""(?:[0-9a-f]{8}|-|\*\*\*)""", IGNORE_CASE)

    private val SENSITIVE_KEYS_SORTED = SENSITIVE_KEYS
        .map { it.lowercase() }
        .sortedByDescending { it.length }
    private val SENSITIVE_KEYS_WITH_NAME = (SENSITIVE_KEYS_SORTED + "name")
        .sortedByDescending { it.length }
    private val SHAPE_VALUE_FULL = Regex("^(?:$SHAPE_VALUE)\\)?${'$'}")

    /** 形状声明必须整值精确匹配（兼容报告外层 `s=keyId:string(32))` 的单个尾 `)`）。 */
    private fun isShapeDeclaration(value: String): Boolean = SHAPE_VALUE_FULL.matches(value)

    private fun isJsonWhitespace(ch: Char?): Boolean =
        ch == ' ' || ch == '\t' || ch == '\r' || ch == '\n'

    private fun skipJsonWhitespace(raw: String, start: Int): Int {
        var i = start
        while (i < raw.length && isJsonWhitespace(raw[i])) i += 1
        return i
    }
    private val SENSITIVE_QUOTED_STRIP = Regex("""^["']|["']$""")
    private val MAC_ALREADY = Regex("""^mac:[0-9a-f]{8}$""", IGNORE_CASE)
    private val MAC_VALUE = Regex("""^(?:[0-9A-Fa-f]{2}[:-]){5}[0-9A-Fa-f]{2}$""")

    private data class ParsedSensitiveValue(
        val end: Int,
        val content: String,
        val quoted: Boolean,
    )

    private data class SensitiveReplacement(
        val end: Int,
        val replacement: String,
    )

    private fun isKeyWordChar(ch: Char): Boolean =
        ch in 'A'..'Z' || ch in 'a'..'z' || ch in '0'..'9' || ch == '_' || ch == '-'

    private fun findSensitiveKeyAt(raw: String, index: Int, keys: List<String>): String? {
        if (index > 0 && isKeyWordChar(raw[index - 1])) return null
        for (key in keys) {
            if (index + key.length > raw.length) continue
            if (!raw.regionMatches(index, key, 0, key.length, ignoreCase = true)) continue
            val after = raw.getOrNull(index + key.length)
            if (after != null && isKeyWordChar(after)) continue
            return key
        }
        return null
    }

    /** 判断空白后是否紧跟下一个 `key=value` / `key: value` 字段（避免多词值吃掉 tail=ok）。 */
    private fun looksLikeNextKeyAssignment(raw: String, start: Int): Boolean {
        var i = start
        if (i < raw.length && raw[i] == '\\' && i + 1 < raw.length && (raw[i + 1] == '"' || raw[i + 1] == '\'')) {
            i += 2
        } else if (i < raw.length && (raw[i] == '"' || raw[i] == '\'')) {
            i += 1
        }
        val keyStart = i
        while (i < raw.length) {
            val ch = raw[i]
            if (isKeyWordChar(ch) || ch == '.') i += 1 else break
        }
        if (i == keyStart) return false
        if (i < raw.length && (raw[i] == '"' || raw[i] == '\'')) {
            i += 1
        } else if (i < raw.length && raw[i] == '\\' && i + 1 < raw.length &&
            (raw[i + 1] == '"' || raw[i + 1] == '\'')
        ) {
            i += 2
        }
        i = skipJsonWhitespace(raw, i)
        return i < raw.length && (raw[i] == ':' || raw[i] == '=')
    }

    /** 解析敏感键值：支持双/单引号、转义 `\"` `\'` `\\`、二次编码 `\"...\"` 与非引号多词值。 */
    private fun parseSensitiveValueAt(raw: String, start: Int): ParsedSensitiveValue {
        if (start >= raw.length) return ParsedSensitiveValue(start, "", false)
        val first = raw[start]
        if (first == '\\' && start + 1 < raw.length &&
            (raw[start + 1] == '"' || raw[start + 1] == '\'')
        ) {
            val quote = raw[start + 1]
            var k = start + 2
            var end = raw.length
            var closed = false
            while (k < raw.length) {
                val ch = raw[k]
                if (ch == '\r' || ch == '\n') {
                    end = k
                    break
                }
                if (ch == '\\' && k + 1 < raw.length && raw[k + 1] == quote && raw[k - 1] != '\\') {
                    end = k + 2
                    closed = true
                    break
                }
                if (ch == '\\') {
                    k += 2
                    continue
                }
                k += 1
            }
            val contentEnd = if (closed && end >= start + 4 && raw[end - 1] == quote && raw[end - 2] == '\\') {
                end - 2
            } else {
                end
            }
            return ParsedSensitiveValue(end, raw.substring(start + 2, contentEnd), true)
        }
        if (first == '"' || first == '\'') {
            val quote = first
            var k = start + 1
            var closed = false
            while (k < raw.length) {
                val ch = raw[k]
                if (ch == '\r' || ch == '\n') break
                if (ch == '\\' && k + 1 < raw.length) {
                    k += 2
                    continue
                }
                if (ch == quote) {
                    closed = true
                    k += 1
                    break
                }
                k += 1
            }
            val contentEnd = if (closed) k - 1 else k
            return ParsedSensitiveValue(k, raw.substring(start + 1, contentEnd), true)
        }
        var k = start
        while (k < raw.length) {
            val ch = raw[k]
            // 非引号值：词内 ASCII 撇号（Bob's Home）不当作引号闭合；仅值首字符是引号才走引号解析。
            // `&` 仅在后随可选空白并紧跟下一个 key=/key: 赋值时才作为 query 分隔符，否则是值内容。
            if (ch == ',' || ch == ';' || ch == '}' || ch == ']' ||
                ch == '\r' || ch == '\n'
            ) {
                break
            }
            if (ch == '&') {
                val p = skipJsonWhitespace(raw, k + 1)
                if (p < raw.length && looksLikeNextKeyAssignment(raw, p)) break
            }
            if (ch == ' ' || ch == '\t') {
                var p = k
                while (p < raw.length && (raw[p] == ' ' || raw[p] == '\t')) p += 1
                if (p < raw.length && looksLikeNextKeyAssignment(raw, p)) break
                k = p
                continue
            }
            k += 1
        }
        return ParsedSensitiveValue(k, raw.substring(start, k), false)
    }

    private fun matchSensitiveKeyValueAt(
        raw: String,
        index: Int,
        key: String,
    ): SensitiveReplacement? {
        var j = index + key.length
        if (j < raw.length && raw[j] == '\\' && j + 1 < raw.length &&
            (raw[j + 1] == '"' || raw[j + 1] == '\'')
        ) {
            j += 2
        } else if (j < raw.length && (raw[j] == '"' || raw[j] == '\'')) {
            j += 1
        }
        j = skipJsonWhitespace(raw, j)
        if (j >= raw.length || (raw[j] != ':' && raw[j] != '=')) return null
        j += 1
        j = skipJsonWhitespace(raw, j)

        val parsed = parseSensitiveValueAt(raw, j)
        val end = parsed.end
        val trimmed = parsed.content.trim()
        if (!parsed.quoted && isShapeDeclaration(trimmed)) {
            return SensitiveReplacement(end, raw.substring(index, end))
        }
        val originalKey = raw.substring(index, index + key.length)
        if (key.equals("mac", ignoreCase = true)) {
            val value = SENSITIVE_QUOTED_STRIP.replace(trimmed, "")
            if (value == "-" || value == "***" || ALREADY_SCRUBBED.matches(value) || MAC_ALREADY.matches(value)) {
                return SensitiveReplacement(end, raw.substring(index, end))
            }
            if (MAC_VALUE.matches(value)) {
                return SensitiveReplacement(end, "mac:${macHash(value)}")
            }
            return SensitiveReplacement(end, "$originalKey=***")
        }
        return SensitiveReplacement(end, "$originalKey=***")
    }

    private fun redactSensitiveKeyValues(raw: String, includeName: Boolean): String {
        val keys = if (includeName) SENSITIVE_KEYS_WITH_NAME else SENSITIVE_KEYS_SORTED
        val out = StringBuilder(raw.length)
        var cursor = 0
        var i = 0
        while (i < raw.length) {
            val key = findSensitiveKeyAt(raw, i, keys)
            if (key == null) {
                i += 1
                continue
            }
            val match = matchSensitiveKeyValueAt(raw, i, key)
            if (match == null) {
                i += 1
                continue
            }
            out.append(raw, cursor, i).append(match.replacement)
            cursor = match.end
            i = if (match.end > i) match.end else i + 1
        }
        out.append(raw, cursor, raw.length)
        return out.toString()
    }

    private fun matchedPlaceObjectOpenAt(raw: String, index: Int): Int? {
        if (index > 0 && isKeyWordChar(raw[index - 1])) return null
        val token = "matchedplace"
        if (index + token.length > raw.length) return null
        if (!raw.regionMatches(index, token, 0, token.length, ignoreCase = true)) return null
        val after = raw.getOrNull(index + token.length)
        if (after != null && isKeyWordChar(after)) return null
        var j = index + token.length
        if (j < raw.length && raw[j] == '\\' && j + 1 < raw.length &&
            (raw[j + 1] == '"' || raw[j + 1] == '\'')
        ) {
            j += 2
        } else if (j < raw.length && (raw[j] == '"' || raw[j] == '\'')) {
            j += 1
        }
        j = skipJsonWhitespace(raw, j)
        if (j >= raw.length || (raw[j] != ':' && raw[j] != '=')) return null
        j += 1
        j = skipJsonWhitespace(raw, j)
        return if (j < raw.length && raw[j] == '{') j else null
    }

    private fun isWordInternalAsciiApostrophe(raw: String, index: Int): Boolean {
        if (raw.getOrNull(index) != '\'') return false
        val prev = raw.getOrNull(index - 1) ?: return false
        val next = raw.getOrNull(index + 1) ?: return false
        fun isAsciiAlphaNum(ch: Char): Boolean =
            ch in 'A'..'Z' || ch in 'a'..'z' || ch in '0'..'9'
        return isAsciiAlphaNum(prev) && isAsciiAlphaNum(next)
    }

    private fun findMatchingBrace(raw: String, open: Int): Int {
        var depth = 1
        var k = open + 1
        while (k < raw.length) {
            val ch = raw[k]
            if (ch == '"' || ch == '\'') {
                if (isWordInternalAsciiApostrophe(raw, k)) {
                    k += 1
                    continue
                }
                val quote = ch
                k += 1
                while (k < raw.length) {
                    if (raw[k] == '\\' && k + 1 < raw.length) {
                        k += 2
                        continue
                    }
                    if (raw[k] == quote) {
                        k += 1
                        break
                    }
                    k += 1
                }
                continue
            }
            if (ch == '\\' && k + 1 < raw.length && (raw[k + 1] == '"' || raw[k + 1] == '\'')) {
                val quote = raw[k + 1]
                k += 2
                while (k < raw.length) {
                    if (raw[k] == '\\' && k + 1 < raw.length && raw[k + 1] == quote && raw[k - 1] != '\\') {
                        k += 2
                        break
                    }
                    if (raw[k] == '\\') {
                        k += 2
                        continue
                    }
                    k += 1
                }
                continue
            }
            if (ch == '{') {
                depth += 1
            } else if (ch == '}') {
                depth -= 1
                if (depth == 0) return k
            }
            k += 1
        }
        return -1
    }

    /** 只对 `matchedPlace` 对象内部的 `name` 字段脱敏，避免误伤无关普通 `"name"` 字段。 */
    private fun redactMatchedPlaceObjectNames(raw: String): String {
        val out = StringBuilder(raw.length)
        var cursor = 0
        var i = 0
        while (i < raw.length) {
            val open = matchedPlaceObjectOpenAt(raw, i)
            if (open == null) {
                i += 1
                continue
            }
            val close = findMatchingBrace(raw, open)
            val end = if (close < 0) raw.length else close
            val inner = raw.substring(open + 1, end)
            val redactedInner = redactSensitiveKeyValues(inner, includeName = true)
            out.append(raw, cursor, open + 1).append(redactedInner)
            if (close < 0) {
                // 未闭合/截断对象：保守擦除内部 name 到文本末尾，且不再反复前扫。
                cursor = raw.length
                break
            }
            out.append('}')
            cursor = close + 1
            i = close + 1
        }
        out.append(raw, cursor, raw.length)
        return out.toString()
    }


    // ② BLE 原始帧：长度留着（排查需要），帧内容整段擦掉。
    private val FRAME = Regex("""\b([rt]x)\s+(\d+)B\s+[0-9A-Fa-f]+\b""")
    private val VIN = Regex("""\b[A-HJ-NPR-Z0-9]{17}\b""", IGNORE_CASE)
    private val MAC = Regex("""\b(?:[0-9A-Fa-f]{2}[:-]){5}[0-9A-Fa-f]{2}\b""")
    private val MOBILE = Regex("""(?<!\d)1[3-9]\d{9}(?!\d)""")
    private val PLATE = Regex(
        """([京津冀晋蒙辽吉黑沪苏浙皖闽赣鲁豫鄂湘粤桂琼渝川贵云藏陕甘青宁新])\s?([A-Z][·\- ]?[A-Z0-9]{4,6}[A-Z0-9挂学警港澳]?)""",
        IGNORE_CASE,
    )
    private val COORD = Regex(
        """\b(lat|latitude|lon|lng|longitude)["']?\s*[:=]\s*["']?-?\d+(?:\.\d+)?["']?""",
        IGNORE_CASE,
    )
    // 裸坐标数组 `[lng, lat]`：支持混合精度与科学计数法并校验经纬度范围；仅在至少一个元素
    // 含 ≥3 位小数、指数记号或紧跟明确位置键名时擦除，避免误伤 `temps=[21.25, 22.75]`。
    private val COORD_NUM = """[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?"""
    private val COORD_FRACTION = Regex("""\.(\d+)""")
    private val COORD_ARRAY = Regex(
        """((?:^|[^\w-])(?:coords?|coordinates?|geolocation|location|position|geo|latlng|lnglat|geopoint)\b["']?\s*[:=]\s*)?""" +
            """\[\s*["']?($COORD_NUM)["']?\s*,\s*["']?($COORD_NUM)["']?\s*\]""",
        IGNORE_CASE,
    )

    // `vin` 键值显式哈希：原文/截断值必须 hash；已是 8 位 hex、`-` 或 `***` 的
    // 值来自 JS 侧已脱敏日志，原样放行以避免导出时二次哈希、保持哈希一致。
    // 形状声明（`vin:string(17)`）放行，与 SENSITIVE 口径一致。
    private val VIN_KEY = Regex(
        """(?<![\w-])vin["']?\s*[:=]\s*(?!$SHAPE_VALUE(?:[,;\s)]|$))["']?([^"'\s,;&}]+)["']?""",
        IGNORE_CASE,
    )
    // BLE 材料保险库文件名（新格式 `<16hex>_<64hex>.bin` / 旧格式 `<64hex>.bin`）：
    // 路径本身也脱敏，不留哈希文件名。
    private val BLE_VAULT_PATH = Regex("""(/?)\bble_materials/[0-9a-fA-F_-]+\.bin""")

    /** 单行脱敏。顺序有意义：先擦材料段（XPBKTH / KI-ED-SN），再擦整段（Cookie / Bearer /
     *  JWT / 键值），最后擦标识形状（帧 / VIN / MAC / 手机号 / 车牌 / 坐标）。 */
    fun scrubLine(line: String): String {
        if (line.isEmpty()) return line
        var out = line
        // 材料段必须最先擦，且必须在 VIN/MAC 之前：整段 hex/base64 材料不能被形状规则拆散。
        out = XPBKTH.replace(out, "XPBKTH:***")
        out = XPBKTH_B64.replace(out, "XPBKTH:***")
        out = XPBKTH_HEX.replace(out, "XPBKTH:***")
        out = PRESIGN.replace(out) { "${it.groupValues[1]}=***" }
        out = V3_TOKEN_HEX.replace(out, "v3token:***")
        out = COOKIE.replace(out) { "${it.groupValues[1]}=***" }
        out = BEARER.replace(out, "Bearer ***")
        out = JWT.replace(out, "jwt:***")
        out = SK_KEY.replace(out, "sk:***")
        out = BLE_VAULT_PATH.replace(out) { "${it.groupValues[1]}ble_materials/<redacted>.bin" }
        out = redactMatchedPlaceObjectNames(out)
        out = redactSensitiveKeyValues(out, includeName = false)
        out = VIN_KEY.replace(out) { match ->
            val value = match.groupValues[1]
            if (ALREADY_SCRUBBED.matches(value)) match.value else "vin:${vinHash(value)}"
        }
        out = FRAME.replace(out) { "${it.groupValues[1]} ${it.groupValues[2]}B $REDACTED" }
        out = VIN.replace(out) { "vin:${hash(it.value)}" }
        out = MAC.replace(out) { "mac:${macHash(it.value)}" }
        out = MOBILE.replace(out, "phone:***")
        out = PLATE.replace(out) { "${it.groupValues[1]}**" }
        out = COORD.replace(out) { "${it.groupValues[1]}=***" }
        out = COORD_ARRAY.replace(out) { match ->
            val prefix = match.groupValues[1]
            val first = match.groupValues[2]
            val second = match.groupValues[3]
            val a = first.toDoubleOrNull()
            val b = second.toDoubleOrNull()
            val valid = a != null && b != null && (
                (a >= -180.0 && a <= 180.0 && b >= -90.0 && b <= 90.0) ||
                    (a >= -90.0 && a <= 90.0 && b >= -180.0 && b <= 180.0)
                )
            val highPrecision = { token: String ->
                val digits = COORD_FRACTION.find(token)?.groupValues?.get(1)?.length ?: 0
                digits >= 3
            }
            val isScientific = first.contains('e', ignoreCase = true) ||
                second.contains('e', ignoreCase = true)
            val hasLocationKey = prefix.isNotEmpty()
            if (valid && (highPrecision(first) || highPrecision(second) || isScientific || hasLocationKey)) {
                "${prefix}[***,***]"
            } else {
                match.value
            }
        }
        return out
    }

    /**
     * 把 `input` 的每一行脱敏后写进 `out`。
     *
     * 不关闭 `out`（调用方可能还要继续写；MediaStore 的输出流关早了会留下半截文件），
     * `input` 由调用方的 `use { }` 负责关闭。
     */
    fun scrubStream(input: InputStream, out: OutputStream) {
        val reader = input.bufferedReader(Charsets.UTF_8)
        val writer = out.bufferedWriter(Charsets.UTF_8)
        reader.forEachLine { writer.write(scrubLine(it)); writer.write("\n") }
        writer.flush()
    }
}