package com.logiconsole.xpcarinfo.schedule

import java.nio.charset.StandardCharsets
import java.security.MessageDigest
import java.security.SecureRandom

/**
 * CSPRNG 兜底（Android Hermes 无 crypto.getRandomValues 时由 JS 侧注入 schedule-store）。
 *
 * 严格基于 java.security.SecureRandom，绝不回退任何弱随机源。
 */
object ScheduleCrypto {
    const val TOKEN_BYTES = 16
    const val TOKEN_HEX_LENGTH = TOKEN_BYTES * 2
    private const val MAX_RANDOM_BYTES = 1024
    private const val HEX = "0123456789abcdef"
    private val secureRandom = SecureRandom()

    fun randomBytes(byteLength: Int): ByteArray {
        require(byteLength in 1..MAX_RANDOM_BYTES) { "byteLength out of range: $byteLength" }
        val out = ByteArray(byteLength)
        secureRandom.nextBytes(out)
        return out
    }

    fun randomBytesHex(byteLength: Int): String = toHex(randomBytes(byteLength))

    /** 生成 16 字节随机 token（32 位小写 hex），与 schedule-store.ts 的 token 格式一致。 */
    fun generateToken(): String = randomBytesHex(TOKEN_BYTES)

    fun toHex(bytes: ByteArray): String {
        val builder = StringBuilder(bytes.size * 2)
        for (byte in bytes) {
            val value = byte.toInt() and 0xff
            builder.append(HEX[value ushr 4]).append(HEX[value and 0x0f])
        }
        return builder.toString()
    }

    /** 常量时间字符串比较（校验外部触发 token 用），避免逐字符提前返回泄漏时序信息。 */
    fun constantTimeEquals(a: String?, b: String?): Boolean {
        if (a == null || b == null) return false
        return MessageDigest.isEqual(
            a.toByteArray(StandardCharsets.UTF_8),
            b.toByteArray(StandardCharsets.UTF_8),
        )
    }
}
