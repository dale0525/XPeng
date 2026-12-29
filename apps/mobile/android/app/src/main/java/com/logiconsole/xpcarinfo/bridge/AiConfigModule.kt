package com.logiconsole.xpcarinfo.bridge

import android.content.Context
import android.net.ConnectivityManager
import android.net.NetworkCapabilities
import android.net.Uri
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
 * BYOK（自带 API Key）安全配置存储（Issue #35）。
 *
 * 安全边界：
 * - 独立 `SharedPreferences("xpeng_ai")`，API Key 仅以 `enc:v1:` 密文落盘（AES-256-GCM，
 *   独立 `AndroidKeyStore` alias `xpeng.ai.v1`）；
 * - `getConfigSummary()` 只回 `{configured,providerId,baseUrl,model,reasoningEffort,hasApiKey,maskedKey}`，
 *   **绝不回传明文 Key**；
 * - 读取/解密失败自动清理密文并降级为「未配置」，不崩溃；
 * - `saveConfig` 校验 HTTPS 与 reasoningEffort（非法回退 `none`），不传新 Key 时保留原密文；
 * - `getApiKey` 仅供 `core/ai` 请求前内部调用；任何路径都不把 Key 打进日志。
 *
 * 无新增 Android 权限：`isNetworkAvailable` 复用 Manifest 已有的 `ACCESS_NETWORK_STATE`。
 */
class AiConfigModule(private val ctx: ReactApplicationContext) : ReactContextBaseJavaModule(ctx) {

    override fun getName() = "XpengAiConfig"

    private val prefs = ctx.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)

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

    private fun normalizeEffort(raw: String?): String {
        val value = raw?.trim()?.lowercase() ?: return EFFORT_NONE
        return if (EFFORTS.contains(value)) value else EFFORT_NONE
    }

    /** 掩码：短 Key 全掩码；长 Key 留前缀 + `****` + 末 4 位，绝不暴露完整明文。 */
    private fun mask(key: String): String {
        val text = key.trim()
        if (text.isEmpty()) return ""
        if (text.length < 16) return "****"
        val prefix = if (text.startsWith("sk-")) text.substring(0, 3) else text.substring(0, 4)
        val suffix = text.substring(text.length - 4)
        return "$prefix****$suffix"
    }

    /** 严格校验 Base URL（https、无空白/控制符、有主机名）；返回中文错误或 null。 */
    private fun validateHttpsUrl(raw: String): String? {
        val text = raw.trim()
        if (text.isEmpty()) return "Base URL 不能为空"
        if (text.any { it.isWhitespace() || it.code < 0x20 || it.code == 0x7f }) {
            return "Base URL 不能包含空格或控制字符"
        }
        if (!text.startsWith("https://", ignoreCase = true)) {
            return "Base URL 必须以 https:// 开头（禁止明文 http）"
        }
        val uri = try {
            Uri.parse(text)
        } catch (error: Exception) {
            return "Base URL 不是合法的 URL"
        }
        if (uri.scheme?.lowercase() != "https") {
            return "Base URL 必须以 https:// 开头（禁止明文 http）"
        }
        if (uri.host.isNullOrEmpty()) return "Base URL 缺少主机名"
        return null
    }

    private fun emptySummary(): WritableMap = Arguments.createMap().apply {
        putBoolean("configured", false)
        putString("providerId", "")
        putString("baseUrl", "")
        putString("model", "")
        putString("reasoningEffort", EFFORT_NONE)
        putBoolean("hasApiKey", false)
        putString("maskedKey", "")
    }

    /** 读取摘要；解密失败自动清理密文并降级「未配置」。 */
    private fun currentSummary(): WritableMap {
        val providerId = prefs.getString(KEY_PROVIDER, "") ?: ""
        val baseUrl = prefs.getString(KEY_BASE_URL, "") ?: ""
        val model = prefs.getString(KEY_MODEL, "") ?: ""
        val effort = normalizeEffort(prefs.getString(KEY_EFFORT, EFFORT_NONE))
        var hasApiKey = false
        var maskedKey = ""
        val envelope = prefs.getString(KEY_API_KEY, null)
        if (envelope != null) {
            val plain = try {
                AiSecretEnvelope.open(envelope, secretKey())
            } catch (error: Exception) {
                null
            }
            if (plain != null && plain.isNotEmpty()) {
                hasApiKey = true
                maskedKey = mask(plain)
            } else {
                // 解密/格式失败：清理坏密文，降级「未配置」。
                prefs.edit().remove(KEY_API_KEY).apply()
            }
        }
        val configured = hasApiKey && baseUrl.isNotEmpty() && model.isNotEmpty()
        return Arguments.createMap().apply {
            putBoolean("configured", configured)
            putString("providerId", providerId)
            putString("baseUrl", baseUrl)
            putString("model", model)
            putString("reasoningEffort", effort)
            putBoolean("hasApiKey", hasApiKey)
            putString("maskedKey", maskedKey)
        }
    }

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
            val providerId = getStringOrNull(config, KEY_PROVIDER) ?: ""
            val baseUrl = (getStringOrNull(config, KEY_BASE_URL) ?: "").trim()
            val model = (getStringOrNull(config, KEY_MODEL) ?: "").trim()
            val effort = normalizeEffort(getStringOrNull(config, KEY_EFFORT))
            val urlError = validateHttpsUrl(baseUrl)
            if (urlError != null) {
                p.reject("E_INVALID_BASE_URL", urlError)
                return
            }
            if (model.isEmpty()) {
                p.reject("E_INVALID_MODEL", "模型名不能为空")
                return
            }
            val editor = prefs.edit()
            editor.putString(KEY_PROVIDER, providerId)
            editor.putString(KEY_BASE_URL, baseUrl)
            editor.putString(KEY_MODEL, model)
            editor.putString(KEY_EFFORT, effort)
            if (config.hasKey(KEY_API_KEY)) {
                val apiKey = getStringOrNull(config, KEY_API_KEY) ?: ""
                if (apiKey.isEmpty()) {
                    editor.remove(KEY_API_KEY)
                } else {
                    editor.putString(KEY_API_KEY, AiSecretEnvelope.seal(apiKey, secretKey()))
                }
            }
            editor.apply()
            p.resolve(currentSummary())
        } catch (error: Exception) {
            p.reject("E_SAVE_FAILED", error.message ?: "保存配置失败")
        }
    }

    @ReactMethod
    fun clearConfig(p: Promise) {
        try {
            prefs.edit().clear().apply()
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
            val envelope = prefs.getString(KEY_API_KEY, null)
            if (envelope == null) {
                p.resolve(null)
                return
            }
            val plain = AiSecretEnvelope.open(envelope, secretKey())
            if (plain == null || plain.isEmpty()) {
                prefs.edit().remove(KEY_API_KEY).apply()
                p.resolve(null)
                return
            }
            p.resolve(plain)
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

        private const val KEY_PROVIDER = "providerId"
        private const val KEY_BASE_URL = "baseUrl"
        private const val KEY_MODEL = "model"
        private const val KEY_EFFORT = "reasoningEffort"
        private const val KEY_API_KEY = "apiKeyEnc"

        private const val EFFORT_NONE = "none"
        private val EFFORTS = setOf("none", "low", "medium", "high", "xhigh", "max")
    }
}
