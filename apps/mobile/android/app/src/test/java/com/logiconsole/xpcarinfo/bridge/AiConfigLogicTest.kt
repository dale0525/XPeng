package com.logiconsole.xpcarinfo.bridge

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * BYOK 纯逻辑层（`AiConfigLogic`）JVM 单测：无需 AndroidKeyStore / Context。
 *
 * 覆盖 R1 F1（`apiKey` 四态语义与 `apiKeyEnc` 落盘键分离）、坏密文降级、R1 F5（Base URL
 * 校验矩阵与 TS 端逐条一致）。
 */
class AiConfigLogicTest {

    private class FakeStore : AiKeyValueStore {
        val map = mutableMapOf<String, String>()
        var batchCalls = 0
        override fun getString(key: String): String? = map[key]
        override fun putString(key: String, value: String?) {
            if (value == null) map.remove(key) else map[key] = value
        }
        override fun applyBatch(updates: Map<String, String?>) {
            batchCalls += 1
            for ((key, value) in updates) {
                if (value == null) map.remove(key) else map[key] = value
            }
        }
        override fun clear() = map.clear()
    }

    /** 可控 fake：`enc:` 前缀视为合法密文，其余视为坏密文（open 返回 null）。 */
    private class FakeCipher : AiCipher {
        // 反向 + 前缀模拟密文：不含明文，便于断言「落盘不泄露原文」。
        override fun seal(plaintext: String): String = "enc:" + plaintext.reversed()
        override fun open(envelope: String): String? =
            if (envelope.startsWith("enc:")) envelope.substring(4).reversed() else null
    }

    private fun input(
        providerId: String = "deepseek",
        baseUrl: String = "https://api.deepseek.com",
        model: String = "deepseek-chat",
        effort: String = "high",
        apiKeyPresent: Boolean = false,
        apiKeyValue: String? = null,
    ) = AiConfigInput(providerId, baseUrl, model, effort, apiKeyPresent, apiKeyValue)

    @Test
    fun firstSaveSealsApiKeyAndReportsConfigured() {
        val store = FakeStore()
        val cipher = FakeCipher()
        val key = "faketestkey0000007890"
        val result = AiConfigLogic.save(store, cipher, input(apiKeyPresent = true, apiKeyValue = key))
        assertTrue(result is AiSaveResult.Ok)
        val snapshot = (result as AiSaveResult.Ok).snapshot
        assertTrue(snapshot.configured)
        assertTrue(snapshot.hasApiKey)
        assertTrue(snapshot.maskedKey.contains("****"))
        assertFalse(snapshot.maskedKey.contains(key))
        assertTrue(snapshot.maskedKey.length < key.length)
        // 落盘键是 apiKeyEnc，且为密文，不含明文。
        val stored = store.map[AiConfigPrefKeys.API_KEY_ENC]
        assertTrue(stored != null && stored.startsWith("enc:"))
        assertFalse(stored!!.contains(key))
    }

    @Test
    fun omittedApiKeyFieldPreservesExistingCiphertext() {
        val store = FakeStore()
        val cipher = FakeCipher()
        AiConfigLogic.save(store, cipher, input(apiKeyPresent = true, apiKeyValue = "sk-first-1234567890"))
        val firstEnvelope = store.map[AiConfigPrefKeys.API_KEY_ENC]
        // 字段缺失（JS undefined）→ 保留。
        val result = AiConfigLogic.save(store, cipher, input(apiKeyPresent = false, apiKeyValue = null))
        assertTrue(result is AiSaveResult.Ok)
        assertEquals(firstEnvelope, store.map[AiConfigPrefKeys.API_KEY_ENC])
        assertTrue((result as AiSaveResult.Ok).snapshot.hasApiKey)
    }

    @Test
    fun explicitNullApiKeyPreservesExistingCiphertext() {
        val store = FakeStore()
        val cipher = FakeCipher()
        AiConfigLogic.save(store, cipher, input(apiKeyPresent = true, apiKeyValue = "sk-first-1234567890"))
        val firstEnvelope = store.map[AiConfigPrefKeys.API_KEY_ENC]
        // 字段出现且为显式 null → 保留。
        val result = AiConfigLogic.save(store, cipher, input(apiKeyPresent = true, apiKeyValue = null))
        assertTrue(result is AiSaveResult.Ok)
        assertEquals(firstEnvelope, store.map[AiConfigPrefKeys.API_KEY_ENC])
    }

    @Test
    fun nonEmptyApiKeyReplacesExistingCiphertext() {
        val store = FakeStore()
        val cipher = FakeCipher()
        AiConfigLogic.save(store, cipher, input(apiKeyPresent = true, apiKeyValue = "sk-first-1234567890"))
        val firstEnvelope = store.map[AiConfigPrefKeys.API_KEY_ENC]
        val result = AiConfigLogic.save(store, cipher, input(apiKeyPresent = true, apiKeyValue = "  faketestkeySECOND9876  "))
        assertTrue(result is AiSaveResult.Ok)
        val envelope = store.map[AiConfigPrefKeys.API_KEY_ENC]
        assertNotEquals(firstEnvelope, envelope)
        // 保存前 trim 后再加密。
        assertEquals("faketestkeySECOND9876", cipher.open(envelope!!))
        val masked = (result as AiSaveResult.Ok).snapshot.maskedKey
        assertTrue(masked.contains("****"))
        assertTrue(masked.endsWith("9876"))
    }

    @Test
    fun emptyApiKeyClearsCiphertext() {
        val store = FakeStore()
        val cipher = FakeCipher()
        AiConfigLogic.save(store, cipher, input(apiKeyPresent = true, apiKeyValue = "sk-first-1234567890"))
        val result = AiConfigLogic.save(store, cipher, input(apiKeyPresent = true, apiKeyValue = ""))
        assertTrue(result is AiSaveResult.Ok)
        assertNull(store.map[AiConfigPrefKeys.API_KEY_ENC])
        assertFalse((result as AiSaveResult.Ok).snapshot.hasApiKey)
    }

    @Test
    fun whitespaceApiKeyClearsCiphertext() {
        val store = FakeStore()
        val cipher = FakeCipher()
        AiConfigLogic.save(store, cipher, input(apiKeyPresent = true, apiKeyValue = "sk-first-1234567890"))
        val result = AiConfigLogic.save(store, cipher, input(apiKeyPresent = true, apiKeyValue = "    "))
        assertTrue(result is AiSaveResult.Ok)
        assertNull(store.map[AiConfigPrefKeys.API_KEY_ENC])
    }

    @Test
    fun corruptCiphertextIsCleanedAndDegradesToUnconfiguredKey() {
        val store = FakeStore()
        val cipher = FakeCipher()
        store.map[AiConfigPrefKeys.PROVIDER] = "deepseek"
        store.map[AiConfigPrefKeys.BASE_URL] = "https://api.deepseek.com"
        store.map[AiConfigPrefKeys.MODEL] = "deepseek-chat"
        store.map[AiConfigPrefKeys.API_KEY_ENC] = "corrupt-not-an-envelope"
        val snapshot = AiConfigLogic.readSnapshot(store, cipher)
        assertFalse(snapshot.hasApiKey)
        assertFalse(snapshot.configured)
        assertEquals("", snapshot.maskedKey)
        // 坏密文被清理。
        assertNull(store.map[AiConfigPrefKeys.API_KEY_ENC])
    }

    @Test
    fun saveRejectsCustomEmptyBaseUrlAndEmptyModel() {
        val store = FakeStore()
        val cipher = FakeCipher()
        val emptyUrl = AiConfigLogic.save(store, cipher, input(baseUrl = "", model = "m"))
        assertTrue(emptyUrl is AiSaveResult.Error)
        assertEquals("Base URL 不能为空", (emptyUrl as AiSaveResult.Error).message)
        val emptyModel = AiConfigLogic.save(store, cipher, input(baseUrl = "https://a.example.com", model = "  "))
        assertTrue(emptyModel is AiSaveResult.Error)
        assertEquals("模型名不能为空", (emptyModel as AiSaveResult.Error).message)
    }

    @Test
    fun baseUrlValidationMatrixMatchesTsContract() {
        val valid = listOf(
            "https://api.deepseek.com",
            "https://api.openai.com/v1",
            "https://a.b.c:8443/api/v3",
            "https://sub-domain.example.co/v1",
        )
        val invalid = listOf(
            "http://api.deepseek.com",
            "",
            "   ",
            "not a url",
            "https://ex\tample.com",
            "www.example.com",
            "ftp://x.example.com",
            "https://",
            "https:// ex.com",
            "https://user@example.com",
            "https://user:pass@example.com",
            "https://api.deepseek.com:abc",
            "https://api.deepseek.com:0",
            "https://api.deepseek.com:70000",
            "https://a..b.com",
            "https://-x.com",
            "https://bad_host.com",
            "https://a.-b.com",
            "https://a.b-.com",
            "https://.a.com",
            "https://example.com:٤٤٣",
        )
        for (url in valid) assertNull("$url 应合法", AiConfigLogic.validateBaseUrl(url))
        for (url in invalid) assertTrue("$url 应非法", AiConfigLogic.validateBaseUrl(url) != null)
        // 错误分类抽查。
        assertEquals("Base URL 不能包含用户信息（userinfo）", AiConfigLogic.validateBaseUrl("https://user@example.com"))
        assertEquals("Base URL 的端口非法", AiConfigLogic.validateBaseUrl("https://api.deepseek.com:70000"))
        assertEquals("Base URL 主机名非法", AiConfigLogic.validateBaseUrl("https://a..b.com"))
        assertEquals("Base URL 必须为字符串", AiConfigLogic.validateBaseUrl(null))
    }

    @Test
    fun saveEncryptionFailureKeepsAllOldFieldsUnchanged() {
        val store = FakeStore()
        val cipher = FakeCipher()
        // 先写入一份完整旧配置。
        AiConfigLogic.save(store, cipher, input(
            providerId = "deepseek",
            baseUrl = "https://api.deepseek.com",
            model = "deepseek-chat",
            effort = "high",
            apiKeyPresent = true,
            apiKeyValue = "oldkey0123456789",
        ))
        val oldSnapshot = store.map.toMap()
        val oldBatchCalls = store.batchCalls

        // 换服务商 + 换地址 + 换密钥，但加密必然抛错。
        val throwing = object : AiCipher {
            override fun seal(plaintext: String): String = throw IllegalStateException("keystore seal failed")
            override fun open(envelope: String): String? = cipher.open(envelope)
        }
        var threw = false
        try {
            AiConfigLogic.save(store, throwing, input(
                providerId = "openai",
                baseUrl = "https://api.openai.com/v1",
                model = "gpt-4o",
                effort = "low",
                apiKeyPresent = true,
                apiKeyValue = "newkey9876543210",
            ))
        } catch (error: IllegalStateException) {
            threw = true
        }
        assertTrue("加密失败应抛出", threw)
        // 零部分写入：所有旧字段（含旧密文）原样保留，且没有发生批量提交。
        assertEquals(oldSnapshot, store.map)
        assertEquals(oldBatchCalls, store.batchCalls)
    }

    @Test
    fun corruptCiphertextExceptionClearsBothReadSnapshotAndGetApiKey() {
        val store = FakeStore()
        store.map[AiConfigPrefKeys.PROVIDER] = "deepseek"
        store.map[AiConfigPrefKeys.BASE_URL] = "https://api.deepseek.com"
        store.map[AiConfigPrefKeys.MODEL] = "deepseek-chat"
        store.map[AiConfigPrefKeys.API_KEY_ENC] = "enc:whatever"
        val throwing = object : AiCipher {
            override fun seal(plaintext: String): String = throw IllegalStateException("no")
            override fun open(envelope: String): String? = throw IllegalStateException("keystore open failed")
        }
        // getApiKey 入口（复用 decryptStoredKeyOrClear）与 readSnapshot 结果一致：清理并返回 null。
        assertNull("getApiKey 异常应返回 null", AiConfigLogic.decryptStoredKeyOrClear(store, throwing))
        assertNull("坏密文应被清理", store.map[AiConfigPrefKeys.API_KEY_ENC])
        // 再放一个坏密文验证 readSnapshot 同样清理。
        store.map[AiConfigPrefKeys.API_KEY_ENC] = "enc:again"
        val snapshot = AiConfigLogic.readSnapshot(store, throwing)
        assertFalse(snapshot.hasApiKey)
        assertEquals("", snapshot.maskedKey)
        assertNull(store.map[AiConfigPrefKeys.API_KEY_ENC])
    }
}
