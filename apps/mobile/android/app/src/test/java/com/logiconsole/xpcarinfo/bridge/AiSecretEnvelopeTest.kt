package com.logiconsole.xpcarinfo.bridge

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.util.Base64
import javax.crypto.spec.SecretKeySpec

/**
 * BYOK 密文信封（`enc:v1:`）纯 JVM 单测：不需要真实 AndroidKeyStore。
 *
 * 覆盖：加解密往返、随机 12B IV 不重复、篡改密文/tag、损坏格式、空密文降级。
 */
class AiSecretEnvelopeTest {

    private fun secretKey(seed: Int = 0): SecretKeySpec =
        SecretKeySpec(ByteArray(32) { (it + seed).toByte() }, "AES")

    @Test
    fun roundTripPreservesPlaintextAndNeverEmbedsIt() {
        val key = secretKey()
        val plaintext = "sk-test-abcdefghijklmnop1234567890"
        val envelope = AiSecretEnvelope.seal(plaintext, key)
        assertTrue(envelope.startsWith(AiSecretEnvelope.PREFIX))
        assertFalse("密文不得包含明文：$envelope", envelope.contains(plaintext))
        assertEquals(plaintext, AiSecretEnvelope.open(envelope, key))
    }

    @Test
    fun randomIvMakesEachEnvelopeUnique() {
        val key = secretKey()
        val first = AiSecretEnvelope.seal("same-plaintext", key)
        val second = AiSecretEnvelope.seal("same-plaintext", key)
        assertNotEquals("两次加密必须因随机 IV 不同而不同", first, second)
        assertEquals("same-plaintext", AiSecretEnvelope.open(first, key))
        assertEquals("same-plaintext", AiSecretEnvelope.open(second, key))
    }

    @Test
    fun emptyPlaintextRoundTrips() {
        val key = secretKey()
        val envelope = AiSecretEnvelope.seal("", key)
        assertEquals("", AiSecretEnvelope.open(envelope, key))
    }

    @Test
    fun tamperedCiphertextIsRejected() {
        val key = secretKey()
        val envelope = AiSecretEnvelope.seal("secret-value", key)
        val bytes = Base64.getDecoder().decode(envelope.removePrefix(AiSecretEnvelope.PREFIX))
        // 篡改最后一个字节（GCM tag 的一部分）→ 认证失败 → null。
        bytes[bytes.size - 1] = (bytes[bytes.size - 1].toInt() xor 0x01).toByte()
        val tampered = AiSecretEnvelope.PREFIX + Base64.getEncoder().encodeToString(bytes)
        assertNull(AiSecretEnvelope.open(tampered, key))
    }

    @Test
    fun wrongKeyIsRejected() {
        val envelope = AiSecretEnvelope.seal("secret-value", secretKey(0))
        assertNull(AiSecretEnvelope.open(envelope, secretKey(1)))
    }

    @Test
    fun corruptedOrEmptyFormatDegradesToNull() {
        val key = secretKey()
        assertNull(AiSecretEnvelope.open(null, key))
        assertNull(AiSecretEnvelope.open("", key))
        assertNull(AiSecretEnvelope.open("plaintext-not-envelope", key))
        assertNull(AiSecretEnvelope.open(AiSecretEnvelope.PREFIX, key))
        assertNull(AiSecretEnvelope.open(AiSecretEnvelope.PREFIX + "!!!not-base64!!!", key))
        // 只有 IV、没有密文（长度 <= IV_BYTES）→ null。
        assertNull(AiSecretEnvelope.open(AiSecretEnvelope.PREFIX + Base64.getEncoder().encodeToString(ByteArray(12)), key))
    }

    @Test
    fun isEnvelopeDetectsFormat() {
        val key = secretKey()
        assertTrue(AiSecretEnvelope.isEnvelope(AiSecretEnvelope.seal("x", key)))
        assertFalse(AiSecretEnvelope.isEnvelope("plain"))
        assertFalse(AiSecretEnvelope.isEnvelope(null))
    }

    @Test
    fun openResultDistinguishesCorruptFromTransientError() {
        val key = secretKey()
        val envelope = AiSecretEnvelope.seal("secret-value", key)
        assertEquals(AiSecretEnvelope.OpenResult.Ok("secret-value"), AiSecretEnvelope.openResult(envelope, key))

        // 格式问题与错密钥（tag 校验失败）均归类为 Corrupt。
        assertEquals(
            AiSecretEnvelope.OpenResult.Corrupt,
            AiSecretEnvelope.openResult("not-an-envelope", key),
        )
        assertEquals(
            AiSecretEnvelope.OpenResult.Corrupt,
            AiSecretEnvelope.openResult(AiSecretEnvelope.PREFIX + "!!!not-base64!!!", key),
        )
        assertEquals(
            AiSecretEnvelope.OpenResult.Corrupt,
            AiSecretEnvelope.openResult(envelope, secretKey(1)),
        )

        // 密钥算法错配（Cipher.init 抛 InvalidKeyException）→ TransientError，不得当损坏处理。
        val mismatchedKey = SecretKeySpec(ByteArray(32) { 7 }, "HmacSHA256")
        assertEquals(
            AiSecretEnvelope.OpenResult.TransientError,
            AiSecretEnvelope.openResult(envelope, mismatchedKey),
        )
        assertNull(AiSecretEnvelope.open(envelope, mismatchedKey))
    }
}
