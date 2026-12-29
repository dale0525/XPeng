package com.logiconsole.xpcarinfo.bridge

import android.content.Context
import android.net.ConnectivityManager
import android.net.NetworkCapabilities
import com.facebook.react.bridge.Arguments
import com.facebook.react.bridge.Promise
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.bridge.ReactContextBaseJavaModule
import com.facebook.react.bridge.ReactMethod
import com.facebook.react.bridge.ReadableMap
import com.facebook.react.bridge.WritableMap
import java.security.KeyStore
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties

/**
 * 键值存储抽象：生产用 `SharedPreferences`，JVM 单测用内存 `Map`（无需 AndroidKeyStore/Context）。
 * 仅暴露本模块真正用到的三个能力，避免测试侧重建整个 `SharedPreferences`。
 */
internal interface AiKeyValueStore {
    fun getString(key: String): String?
    /** `value == null` 表示删除该键。 */
    fun putString(key: String, value: String?)
    /**
     * 单次**原子**批量提交：一次事务内写入/删除全部字段（`null` = 删除），末尾仅一次 `apply()`。
     * 保证保存要么整体生效、要么整体不生效，杜绝加密失败时的部分写入。
     */
    fun applyBatch(updates: Map<String, String?>)
    fun clear()
}

/** 加解密抽象：生产用 `AiSecretEnvelope` + `AndroidKeyStore`，测试用可控 fake。 */
internal interface AiCipher {
    fun seal(plaintext: String): String
    fun open(envelope: String): String?
}

/** 原生 SharedPreferences 键名（**落盘**键，与 JS 输入字段名分离，二者不可混用）。 */
internal object AiConfigPrefKeys {
    const val PROVIDER = "providerId"
    const val BASE_URL = "baseUrl"
    const val MODEL = "model"
    const val EFFORT = "reasoningEffort"
    const val API_KEY_ENC = "apiKeyEnc"
}

/**
 * JS `saveConfig(config)` 输入字段名（**入参**字段，来自 TypeScript `ai-config-store.ts`）。
 * 与 [AiConfigPrefKeys] 分离：`apiKey` 是明文入参，`apiKeyEnc` 才是落盘密文键。
 * 两个键名混用曾导致首次保存时明文 Key 被静默忽略（R1 F1）。
 */
internal object AiConfigFieldKeys {
    const val PROVIDER = "providerId"
    const val BASE_URL = "baseUrl"
    const val MODEL = "model"
    const val EFFORT = "reasoningEffort"
    const val API_KEY = "apiKey"
}

internal data class AiConfigInput(
    val providerId: String?,
    val baseUrl: String?,
    val model: String?,
    val effort: String?,
    /** JS 入参是否**出现**了 `apiKey` 字段（`undefined` 时字段缺失 → 保留原密文）。 */
    val apiKeyFieldPresent: Boolean,
    /** JS 入参 `apiKey` 的值；`null` 表示显式 JSON null（→ 保留原密文）。 */
    val apiKeyFieldValue: String?,
)

internal data class AiConfigSnapshot(
    val configured: Boolean,
    val providerId: String,
    val baseUrl: String,
    val model: String,
    val effort: String,
    val hasApiKey: Boolean,
    val maskedKey: String,
)

internal sealed class AiSaveResult {
    data class Ok(val snapshot: AiConfigSnapshot) : AiSaveResult()
    data class Error(val message: String) : AiSaveResult()
}

/**
 * BYOK 配置的**纯逻辑层**（无 Android 依赖，JVM 可单测）：URL 校验、密钥字段四态语义、
 * 读取摘要与坏密文降级。生产 `AiConfigModule` 仅负责把 `SharedPreferences`/`AndroidKeyStore`
 * 适配为 [AiKeyValueStore] / [AiCipher] 并转发。
 */
internal object AiConfigLogic {
    const val EFFORT_NONE = "none"
    val EFFORTS: Set<String> = setOf("none", "low", "medium", "high", "xhigh", "max")

    /** 单个 DNS 标签：ASCII 字母/数字开头结尾，中间仅允许 ASCII 字母/数字/连字符；单字符亦合法。 */
    private val LABEL_REGEX = Regex("^[A-Za-z0-9]([A-Za-z0-9-]*[A-Za-z0-9])?$")

    /** 逐点分标签校验主机名；空标签（`a..b`/`.a`/`a.`）与标签首尾连字符一律拒绝。 */
    internal fun isValidHost(host: String): Boolean {
        if (host.isEmpty()) return false
        return host.split('.').all { it.isNotEmpty() && LABEL_REGEX.matches(it) }
    }

    fun normalizeEffort(raw: String?): String {
        val value = raw?.trim()?.lowercase() ?: return EFFORT_NONE
        return if (EFFORTS.contains(value)) value else EFFORT_NONE
    }

    /** 掩码：短 Key 全掩码；长 Key 留前缀 + `****` + 末 4 位，绝不暴露完整明文。 */
    fun mask(key: String): String {
        val text = key.trim()
        if (text.isEmpty()) return ""
        if (text.length < 16) return "****"
        val prefix = if (text.startsWith("sk-")) text.substring(0, 3) else text.substring(0, 4)
        val suffix = text.substring(text.length - 4)
        return "$prefix****$suffix"
    }

    /**
     * Base URL 校验：**逐条对齐** TypeScript `validateBaseUrlCore`（共用同一有效/无效样例矩阵）。
     * 规则顺序固定：非空 → 无内部空白/控制字符 → `https://` 前缀 → 主机名 → userinfo →
     * 端口（1..65535 纯数字）→ host 标签合法。返回中文错误或 `null`。
     *
     * `custom` 预设的 `baseUrl: ''` 只是合规空占位（需用户填写），本函数对空串仍判非法。
     */
    fun validateBaseUrl(raw: String?): String? {
        if (raw == null) return "Base URL 必须为字符串"
        val text = raw.trim()
        if (text.isEmpty()) return "Base URL 不能为空"
        if (text.any { it.isWhitespace() || it.code < 0x20 || it.code == 0x7f }) {
            return "Base URL 不能包含空格或控制字符"
        }
        if (!text.startsWith("https://", ignoreCase = true)) {
            return "Base URL 必须以 https:// 开头（禁止明文 http）"
        }
        val rest = text.substring("https://".length)
        val end = rest.indexOfFirst { it == '/' || it == '?' || it == '#' }
        val authority = if (end < 0) rest else rest.substring(0, end)
        if (authority.isEmpty()) return "Base URL 缺少主机名"
        if (authority.contains('@')) return "Base URL 不能包含用户信息（userinfo）"
        var host = authority
        val colon = authority.lastIndexOf(':')
        if (colon >= 0) {
            host = authority.substring(0, colon)
            val portStr = authority.substring(colon + 1)
            if (portStr.isEmpty() || !portStr.all { it in '0'..'9' }) return "Base URL 的端口非法"
            val port = portStr.toIntOrNull() ?: return "Base URL 的端口非法"
            if (port < 1 || port > 65535) return "Base URL 的端口非法"
        }
        if (host.isEmpty()) return "Base URL 缺少主机名"
        if (!isValidHost(host)) return "Base URL 主机名非法"
        return null
    }

    /**
     * 统一解密并清理坏密文：`cipher.open` 返回 `null`、返回空串、或**抛异常**（如 Keystore 取键失败）
     * 时，一律立即清除 `KEY_API_KEY_ENC` 并返回 `null`。`readSnapshot` 与 `getApiKey` 必须共用此函数，
     * 保证两入口对损坏密文/异常的行为 100% 一致。
     */
    fun decryptStoredKeyOrClear(store: AiKeyValueStore, cipher: AiCipher): String? {
        val envelope = store.getString(AiConfigPrefKeys.API_KEY_ENC) ?: return null
        val plain = try {
            cipher.open(envelope)
        } catch (error: Exception) {
            null
        }
        if (plain == null || plain.isEmpty()) {
            store.putString(AiConfigPrefKeys.API_KEY_ENC, null)
            return null
        }
        return plain
    }

    /** 读取摘要；密文解密/格式失败时**清理坏密文**并降级「未配置」，绝不崩溃。 */
    fun readSnapshot(store: AiKeyValueStore, cipher: AiCipher): AiConfigSnapshot {
        val providerId = store.getString(AiConfigPrefKeys.PROVIDER) ?: ""
        val baseUrl = store.getString(AiConfigPrefKeys.BASE_URL) ?: ""
        val model = store.getString(AiConfigPrefKeys.MODEL) ?: ""
        val effort = normalizeEffort(store.getString(AiConfigPrefKeys.EFFORT))
        val plain = decryptStoredKeyOrClear(store, cipher)
        val hasApiKey = plain != null
        val maskedKey = if (plain != null) mask(plain) else ""
        val configured = hasApiKey && baseUrl.isNotEmpty() && model.isNotEmpty()
        return AiConfigSnapshot(configured, providerId, baseUrl, model, effort, hasApiKey, maskedKey)
    }

    /**
     * 保存配置。`apiKey` 四态语义（与 TS `ai-config-store.saveConfig` 对齐）：
     * 1) 字段缺失（JS `undefined`）→ 保留原密文；
     * 2) 显式 JSON `null` → 保留原密文；
     * 3) 空串/纯空白 → **显式清空**密文；
     * 4) 非空字符串 → 覆盖为新密文（保存前 `trim`）。
     */
    fun save(store: AiKeyValueStore, cipher: AiCipher, input: AiConfigInput): AiSaveResult {
        val baseUrl = input.baseUrl?.trim() ?: ""
        val model = input.model?.trim() ?: ""
        val urlError = validateBaseUrl(baseUrl)
        if (urlError != null) return AiSaveResult.Error(urlError)
        if (model.isEmpty()) return AiSaveResult.Error("模型名不能为空")
        val effort = normalizeEffort(input.effort)
        // 先在内存中算好全部目标值并完成 apiKey 加密（可能抛错）；任何一步失败都**尚未写入**。
        val updates = LinkedHashMap<String, String?>()
        updates[AiConfigPrefKeys.PROVIDER] = input.providerId ?: ""
        updates[AiConfigPrefKeys.BASE_URL] = baseUrl
        updates[AiConfigPrefKeys.MODEL] = model
        updates[AiConfigPrefKeys.EFFORT] = effort
        if (input.apiKeyFieldPresent) {
            val value = input.apiKeyFieldValue
            when {
                value == null -> Unit // 显式 null → 保留原密文（不加入 updates）
                value.trim().isEmpty() -> updates[AiConfigPrefKeys.API_KEY_ENC] = null // 空/空白 → 清空
                else -> updates[AiConfigPrefKeys.API_KEY_ENC] = cipher.seal(value.trim()) // 加密失败即抛出
            }
        }
        // 单次原子提交：仅一次 edit()/apply()，保证旧配置全字段要么全保留、要么全更新。
        store.applyBatch(updates)
        return AiSaveResult.Ok(readSnapshot(store, cipher))
    }
}

/**
 * BYOK（自带 API Key）安全配置存储（Issue #35）。
 *
 * 安全边界：
 * - 独立 `SharedPreferences("xpeng_ai")`，API Key 仅以 `enc:v1:` 密文落盘（AES-256-GCM，
 *   独立 `AndroidKeyStore` alias `xpeng.ai.v1`）；
 * - `getConfigSummary()` 只回 `{configured,providerId,baseUrl,model,reasoningEffort,hasApiKey,maskedKey}`，
 *   **绝不回传明文 Key**；
 * - 读取/解密失败自动清理密文并降级为「未配置」，不崩溃；
 * - `saveConfig` 校验 HTTPS 与 reasoningEffort（非法回退 `none`），`apiKey` 四态语义见 [AiConfigLogic.save]；
 * - `getApiKey` 仅供 `core/ai` 请求前内部调用；任何路径都不把 Key 打进日志。
 *
 * 无新增 Android 权限：`isNetworkAvailable` 复用 Manifest 已有的 `ACCESS_NETWORK_STATE`。
 */
class AiConfigModule(private val ctx: ReactApplicationContext) : ReactContextBaseJavaModule(ctx) {

    override fun getName() = "XpengAiConfig"

    private val prefs = ctx.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)

    /** 把 `SharedPreferences` 适配为纯逻辑层可用的键值存储。 */
    private val store = object : AiKeyValueStore {
        override fun getString(key: String): String? = prefs.getString(key, null)
        override fun putString(key: String, value: String?) {
            val editor = prefs.edit()
            if (value == null) editor.remove(key) else editor.putString(key, value)
            editor.apply()
        }
        override fun applyBatch(updates: Map<String, String?>) {
            // 单事务：一个 editor 写/删全部字段，末尾仅一次 apply。
            val editor = prefs.edit()
            for ((key, value) in updates) {
                if (value == null) editor.remove(key) else editor.putString(key, value)
            }
            editor.apply()
        }
        override fun clear() { prefs.edit().clear().apply() }
    }

    /** 把 `AndroidKeyStore` 支撑的 `AiSecretEnvelope` 适配为纯逻辑层可用的加解密器。 */
    private val cipher = object : AiCipher {
        override fun seal(plaintext: String): String = AiSecretEnvelope.seal(plaintext, secretKey())
        override fun open(envelope: String): String? = AiSecretEnvelope.open(envelope, secretKey())
    }

    private fun keystore(): KeyStore = KeyStore.getInstance(ANDROID_KEYSTORE).apply { load(null) }

    /** 取（或首次生成）独立别名下的 AES-256-GCM 键。 */
    private fun secretKey(): SecretKey {
        val store = keystore()
        val existing = store.getEntry(KEY_ALIAS, null)
        if (existing is KeyStore.SecretKeyEntry) return existing.secretKey
        val generator = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, ANDROID_KEYSTORE)
        generator.init(
            KeyGenParameterSpec.Builder(
                KEY_ALIAS,
                KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT,
            )
                .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                .setKeySize(256)
                .build(),
        )
        return generator.generateKey()
    }

    private fun getStringOrNull(map: ReadableMap, key: String): String? {
        if (!map.hasKey(key) || map.isNull(key)) return null
        return try {
            map.getString(key)
        } catch (error: Exception) {
            null
        }
    }

    private fun AiConfigSnapshot.toWritableMap(): WritableMap = Arguments.createMap().apply {
        putBoolean("configured", configured)
        putString("providerId", providerId)
        putString("baseUrl", baseUrl)
        putString("model", model)
        putString("reasoningEffort", effort)
        putBoolean("hasApiKey", hasApiKey)
        putString("maskedKey", maskedKey)
    }

    private fun emptySummary(): WritableMap =
        AiConfigSnapshot(false, "", "", "", AiConfigLogic.EFFORT_NONE, false, "").toWritableMap()

    private fun currentSummary(): WritableMap =
        AiConfigLogic.readSnapshot(store, cipher).toWritableMap()

    @ReactMethod
    fun getConfigSummary(p: Promise) {
        try {
            p.resolve(currentSummary())
        } catch (error: Exception) {
            p.resolve(emptySummary())
        }
    }

    @ReactMethod
    fun saveConfig(config: ReadableMap, p: Promise) {
        try {
            // 关键：读 JS 输入用 FIELD_*（含明文 `apiKey`），与落盘键 PREF_API_KEY_ENC="apiKeyEnc" 严格分离。
            val input = AiConfigInput(
                providerId = getStringOrNull(config, AiConfigFieldKeys.PROVIDER),
                baseUrl = getStringOrNull(config, AiConfigFieldKeys.BASE_URL),
                model = getStringOrNull(config, AiConfigFieldKeys.MODEL),
                effort = getStringOrNull(config, AiConfigFieldKeys.EFFORT),
                apiKeyFieldPresent = config.hasKey(AiConfigFieldKeys.API_KEY),
                apiKeyFieldValue = getStringOrNull(config, AiConfigFieldKeys.API_KEY),
            )
            when (val result = AiConfigLogic.save(store, cipher, input)) {
                is AiSaveResult.Ok -> p.resolve(result.snapshot.toWritableMap())
                is AiSaveResult.Error -> p.reject("E_INVALID_CONFIG", result.message)
            }
        } catch (error: Exception) {
            p.reject("E_SAVE_FAILED", error.message ?: "保存配置失败")
        }
    }

    @ReactMethod
    fun clearConfig(p: Promise) {
        try {
            store.clear()
            try {
                keystore().deleteEntry(KEY_ALIAS)
            } catch (error: Exception) {
                // keystore 删除失败可忽略：密文已经随 prefs 清除。
            }
            p.resolve(null)
        } catch (error: Exception) {
            p.resolve(null)
        }
    }

    /** 内部取密钥：仅限 `core/ai` 请求前调用；绝不落日志、绝不回传 UI 缓存。 */
    @ReactMethod
    fun getApiKey(p: Promise) {
        try {
            // 与 readSnapshot 复用同一解密+坏密文清理逻辑（返回 null/空/抛异常均清理并返回 null）。
            p.resolve(AiConfigLogic.decryptStoredKeyOrClear(store, cipher))
        } catch (error: Exception) {
            p.resolve(null)
        }
    }

    @ReactMethod
    fun isNetworkAvailable(p: Promise) {
        try {
            val manager = ctx.getSystemService(Context.CONNECTIVITY_SERVICE) as? ConnectivityManager
            if (manager == null) {
                p.resolve(true)
                return
            }
            val network = manager.activeNetwork
            val capabilities = if (network != null) manager.getNetworkCapabilities(network) else null
            val available = capabilities?.hasCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET) == true
            p.resolve(available)
        } catch (error: Exception) {
            p.resolve(true)
        }
    }

    companion object {
        private const val PREFS_NAME = "xpeng_ai"
        private const val ANDROID_KEYSTORE = "AndroidKeyStore"
        private const val KEY_ALIAS = "xpeng.ai.v1"
    }
}
