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
        var failCommit = false
        override fun getString(key: String): String? = map[key]
        override fun putString(key: String, value: String?) {
            if (value == null) map.remove(key) else map[key] = value
        }
        override fun applyBatch(updates: Map<String, String?>): Boolean {
            batchCalls += 1
            // 模拟真实 AOSP SharedPreferencesImpl：commit() 落盘失败返回 false 前，内存 mMap 已被改写。
            for ((key, value) in updates) {
                if (value == null) map.remove(key) else map[key] = value
            }
            return !failCommit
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

    // ---- Issue #48：独立隐私开关（非密文偏好键，默认关闭，不触碰 apiKey 密文） ----

    @Test
    fun privacySettingsDefaultOffForLegacyConfig() {
        val store = FakeStore()
        // 旧配置：只有 BYOK 字段与密文，没有任何 privacyAllow* 键。
        store.map[AiConfigPrefKeys.PROVIDER] = "deepseek"
        store.map[AiConfigPrefKeys.BASE_URL] = "https://api.deepseek.com"
        store.map[AiConfigPrefKeys.MODEL] = "deepseek-chat"
        store.map[AiConfigPrefKeys.API_KEY_ENC] = "enc:old"
        val privacy = AiConfigLogic.readPrivacySettings(store)
        assertFalse(privacy.allowLocation)
        assertFalse(privacy.allowWifi)
        // 规范化：null 一律 false。
        assertEquals(AiPrivacySettings(false, false), AiConfigLogic.normalizePrivacySettings(null, null))
        assertEquals(AiPrivacySettings(true, false), AiConfigLogic.normalizePrivacySettings(true, null))
    }

    @Test
    fun privacySettingsPersistIndependentlyWithoutTouchingApiKeyCiphertext() {
        val store = FakeStore()
        val cipher = FakeCipher()
        AiConfigLogic.save(
            store,
            cipher,
            input(apiKeyPresent = true, apiKeyValue = "sk-first-1234567890"),
        )
        val oldEnvelope = store.map[AiConfigPrefKeys.API_KEY_ENC]
        // 只写隐私开关（未配置/不改连接参数，也不调用 saveConfig 校验）。
        val saved = AiConfigLogic.savePrivacySettings(store, AiPrivacySettings(allowLocation = true, allowWifi = false))
        assertEquals(AiPrivacySettings(true, false), saved)
        assertEquals("1", store.map[AiConfigPrefKeys.PRIVACY_ALLOW_LOCATION])
        assertEquals("0", store.map[AiConfigPrefKeys.PRIVACY_ALLOW_WIFI])
        assertEquals("隐私开关不得破坏既有密文", oldEnvelope, store.map[AiConfigPrefKeys.API_KEY_ENC])
        assertEquals("deepseek", store.map[AiConfigPrefKeys.PROVIDER])

        // 读取一致；随后正常 saveConfig 也不重置隐私开关。
        assertEquals(AiPrivacySettings(true, false), AiConfigLogic.readPrivacySettings(store))
        AiConfigLogic.save(store, cipher, input(model = "deepseek-reasoner"))
        assertEquals(AiPrivacySettings(true, false), AiConfigLogic.readPrivacySettings(store))

        // 只切另一个开关不影响已有开关。
        val toggled = AiConfigLogic.savePrivacySettings(store, AiPrivacySettings(allowLocation = true, allowWifi = true))
        assertEquals(AiPrivacySettings(true, true), toggled)
        assertEquals(oldEnvelope, store.map[AiConfigPrefKeys.API_KEY_ENC])
    }

    @Test
    fun privacySettingsDefaultOffEvenWithoutAnyConfigAndInvalidFlagsAreFalse() {
        val store = FakeStore()
        val cipher = FakeCipher()
        // 未配置任何 API Key / Base URL 也可独立持久化。
        val saved = AiConfigLogic.savePrivacySettings(store, AiPrivacySettings(allowLocation = false, allowWifi = true))
        assertEquals(AiPrivacySettings(false, true), saved)
        assertNull(store.map[AiConfigPrefKeys.PROVIDER])
        assertNull(store.map[AiConfigPrefKeys.API_KEY_ENC])
        assertEquals(AiPrivacySettings(false, true), AiConfigLogic.readPrivacySettings(store))

        // 坏值/大小写兼容：仅 "1"/"true" 为开，其余为关。
        store.map[AiConfigPrefKeys.PRIVACY_ALLOW_LOCATION] = "TRUE"
        store.map[AiConfigPrefKeys.PRIVACY_ALLOW_WIFI] = "bogus"
        assertEquals(AiPrivacySettings(true, false), AiConfigLogic.readPrivacySettings(store))
        // saveConfig 校验失败不应影响隐私开关。
        val rejected = AiConfigLogic.save(store, cipher, input(baseUrl = "http://bad.example.com"))
        assertTrue(rejected is AiSaveResult.Error)
        assertEquals(AiPrivacySettings(true, false), AiConfigLogic.readPrivacySettings(store))
    }

    @Test
    fun clearConfigPreservesIndependentPrivacySwitches() {
        val store = FakeStore()
        val cipher = FakeCipher()
        AiConfigLogic.save(store, cipher, input(apiKeyPresent = true, apiKeyValue = "sk-first-1234567890"))
        AiConfigLogic.savePrivacySettings(store, AiPrivacySettings(allowLocation = true, allowWifi = true))
        AiConfigLogic.clearConfig(store)
        // BYOK 配置与密文被清除，但隐私开关保留（清除模型配置不重置隐私授权）。
        assertNull(store.map[AiConfigPrefKeys.PROVIDER])
        assertNull(store.map[AiConfigPrefKeys.BASE_URL])
        assertNull(store.map[AiConfigPrefKeys.MODEL])
        assertNull(store.map[AiConfigPrefKeys.EFFORT])
        assertNull(store.map[AiConfigPrefKeys.API_KEY_ENC])
        assertEquals(AiPrivacySettings(true, true), AiConfigLogic.readPrivacySettings(store))
    }

    @Test
    fun privacyPartialUpdateOnlyTouchesSpecifiedKey() {
        val store = FakeStore()
        store.map[AiConfigPrefKeys.PRIVACY_ALLOW_LOCATION] = "1"
        store.map[AiConfigPrefKeys.PRIVACY_ALLOW_WIFI] = "1"
        // 只传 allowLocation；allowWifi 未指定必须保持原值 true，不被默认 false 覆盖。
        val saved = AiConfigLogic.updatePrivacySettings(store, allowLocation = false, allowWifi = null)
        assertEquals(AiPrivacySettings(false, true), saved)
        assertEquals("0", store.map[AiConfigPrefKeys.PRIVACY_ALLOW_LOCATION])
        assertEquals("1", store.map[AiConfigPrefKeys.PRIVACY_ALLOW_WIFI])
        assertEquals(AiPrivacySettings(false, true), AiConfigLogic.readPrivacySettings(store))

        // 只传 allowWifi。
        val onlyWifi = AiConfigLogic.updatePrivacySettings(store, allowLocation = null, allowWifi = false)
        assertEquals(AiPrivacySettings(false, false), onlyWifi)
        assertEquals("0", store.map[AiConfigPrefKeys.PRIVACY_ALLOW_WIFI])
        assertEquals("0", store.map[AiConfigPrefKeys.PRIVACY_ALLOW_LOCATION])

        // 两个参数都为 null：不写入，直接返回当前完整设置。
        val callsBefore = store.batchCalls
        assertEquals(AiPrivacySettings(false, false), AiConfigLogic.updatePrivacySettings(store, null, null))
        assertEquals(callsBefore, store.batchCalls)
    }

    @Test
    fun privacyCommitFailureDoesNotFakeSuccessAndLeavesStorageUnchanged() {
        val store = FakeStore()
        val cipher = FakeCipher()
        store.map[AiConfigPrefKeys.PRIVACY_ALLOW_LOCATION] = "1"
        store.map[AiConfigPrefKeys.PRIVACY_ALLOW_WIFI] = "0"
        store.failCommit = true
        var failed = false
        try {
            AiConfigLogic.updatePrivacySettings(store, allowLocation = null, allowWifi = true)
        } catch (error: IllegalStateException) {
            failed = true
        }
        assertTrue("commit=false 必须抛错而不能假成功", failed)
        assertEquals("1", store.map[AiConfigPrefKeys.PRIVACY_ALLOW_LOCATION])
        assertEquals("0", store.map[AiConfigPrefKeys.PRIVACY_ALLOW_WIFI])
        // AOSP 语义下 commit=false 前 mMap 已被改写：回滚后紧接着读取必须是旧值而非未保存的新值。
        assertEquals(AiPrivacySettings(true, false), AiConfigLogic.readPrivacySettings(store))

        // savePrivacySettings 同样不能假成功。
        var saveFailed = false
        try {
            AiConfigLogic.savePrivacySettings(store, AiPrivacySettings(allowLocation = false, allowWifi = true))
        } catch (error: IllegalStateException) {
            saveFailed = true
        }
        assertTrue("commit=false 时 savePrivacySettings 也必须失败", saveFailed)
        assertEquals("1", store.map[AiConfigPrefKeys.PRIVACY_ALLOW_LOCATION])
        assertEquals(AiPrivacySettings(true, false), AiConfigLogic.readPrivacySettings(store))

        // BYOK save 在 commit=false 时返回 StorageError（不与非法配置 Error 混淆），并回滚脏内存。
        val result = AiConfigLogic.save(store, cipher, input(model = "deepseek-chat"))
        assertTrue(result is AiSaveResult.StorageError)
        assertEquals("保存配置失败", (result as AiSaveResult.StorageError).message)
        assertNull(store.map[AiConfigPrefKeys.PROVIDER])
        assertNull(store.map[AiConfigPrefKeys.BASE_URL])
        assertNull(store.map[AiConfigPrefKeys.MODEL])
    }
}
