package com.logiconsole.xpcarinfo.bridge

import java.security.GeneralSecurityException
import java.security.ProviderException
import java.security.SecureRandom
import java.util.Base64
import javax.crypto.AEADBadTagException
import javax.crypto.Cipher
import javax.crypto.IllegalBlockSizeException
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

/**
 * BYOK API Key 的密文信封编解码（`enc:v1:` 格式）。
 *
 * 设计目标：**纯 JVM 可测**——不依赖 `AndroidKeyStore`，用任意 `SecretKey`（测试里是
 * `SecretKeySpec`，生产里是 `AndroidKeyStore` 里的 AES-256 键）即可完整覆盖加解密往返、
 * 随机 12B IV、AES-256-GCM 128-bit tag、篡改密文/tag、损坏格式、空密文降级。
 *
 * 格式：`enc:v1:` + base64( iv(12B) ‖ ciphertext ‖ tag(16B) )。
 *
 * 读取失败（格式损坏 / base64 非法 / tag 不匹配 / 空密文）一律返回 `null`，由调用方
 * 降级为「未配置」并清理密文，绝不崩溃。
 */
object AiSecretEnvelope {
    /** 密文信封统一前缀（与 TS/产品语义一致）。 */
    const val PREFIX = "enc:v1:"

    private const val IV_BYTES = 12
    private const val TAG_BITS = 128
    private const val TRANSFORMATION = "AES/GCM/NoPadding"
    private val secureRandom = SecureRandom()

    /** 是否为本模块产出的密文信封。 */
    fun isEnvelope(value: String?): Boolean = value != null && value.startsWith(PREFIX)

    /**
     * 加密：随机 12B IV + AES-256-GCM（128-bit tag）。
     *
     * 生产用的 `AndroidKeyStore` 键不允许调用方指定加密 IV，因此优先 `init(ENCRYPT_MODE, key)`
     * 由 provider 生成 IV，再读回 `cipher.iv`；仅在 provider 要求显式 IV 时（例如部分纯 JVM
     * 实现）回退到自持随机 IV。
     */
    fun seal(plaintext: String, key: SecretKey): String {
        val cipher = Cipher.getInstance(TRANSFORMATION)
        val iv: ByteArray
        try {
            cipher.init(Cipher.ENCRYPT_MODE, key)
            iv = cipher.iv ?: throw IllegalStateException("cipher.iv is null")
        } catch (first: Exception) {
            val generated = ByteArray(IV_BYTES).also { secureRandom.nextBytes(it) }
            cipher.init(Cipher.ENCRYPT_MODE, key, GCMParameterSpec(TAG_BITS, generated))
            return encode(plaintext, key, cipher, generated)
        }
        return encode(plaintext, key, cipher, iv)
    }

    private fun encode(plaintext: String, key: SecretKey, cipher: Cipher, iv: ByteArray): String {
        val ciphertext = cipher.doFinal(plaintext.toByteArray(Charsets.UTF_8))
        val combined = ByteArray(iv.size + ciphertext.size)
        System.arraycopy(iv, 0, combined, 0, iv.size)
        System.arraycopy(ciphertext, 0, combined, iv.size, ciphertext.size)
        return PREFIX + Base64.getEncoder().encodeToString(combined)
    }

    /** 解密结果分类：区分「密文确实损坏」与「Provider/密钥临时故障」，后者调用方不得删除文件。 */
    sealed interface OpenResult {
        data class Ok(val plaintext: String) : OpenResult
        data object Corrupt : OpenResult
        data object TransientError : OpenResult
    }

    /** 解密；任何异常/格式问题返回 `null`（降级「未配置」语义，绝不抛给上层）。 */
    fun open(envelope: String?, key: SecretKey): String? {
        if (envelope == null) return null
        return (openResult(envelope, key) as? OpenResult.Ok)?.plaintext
    }

    /**
     * 解密并给出分类结果：
     * - 缺前缀 / Base64 非法 / 长度不足 / tag 校验失败 / 块长非法 → [OpenResult.Corrupt]；
     * - 密钥非法、算法不可用、Provider 临时异常等 → [OpenResult.TransientError]。
     */
    fun openResult(envelope: String, key: SecretKey): OpenResult {
        if (!envelope.startsWith(PREFIX)) return OpenResult.Corrupt
        val body = envelope.substring(PREFIX.length)
        if (body.isEmpty()) return OpenResult.Corrupt
        val combined = try {
            Base64.getDecoder().decode(body)
        } catch (_: IllegalArgumentException) {
            return OpenResult.Corrupt
        }
        if (combined.size <= IV_BYTES) return OpenResult.Corrupt
        val iv = combined.copyOfRange(0, IV_BYTES)
        val ciphertext = combined.copyOfRange(IV_BYTES, combined.size)
        val cipher = try {
            Cipher.getInstance(TRANSFORMATION)
        } catch (_: GeneralSecurityException) {
            return OpenResult.TransientError
        } catch (_: ProviderException) {
            return OpenResult.TransientError
        }
        try {
            cipher.init(Cipher.DECRYPT_MODE, key, GCMParameterSpec(TAG_BITS, iv))
        } catch (_: GeneralSecurityException) {
            return OpenResult.TransientError
        } catch (_: ProviderException) {
            return OpenResult.TransientError
        }
        val plain = try {
            cipher.doFinal(ciphertext)
        } catch (_: AEADBadTagException) {
            return OpenResult.Corrupt
        } catch (_: IllegalBlockSizeException) {
            return OpenResult.Corrupt
        } catch (_: GeneralSecurityException) {
            return OpenResult.TransientError
        } catch (_: ProviderException) {
            return OpenResult.TransientError
        }
        return OpenResult.Ok(String(plain, Charsets.UTF_8))
    }
}
