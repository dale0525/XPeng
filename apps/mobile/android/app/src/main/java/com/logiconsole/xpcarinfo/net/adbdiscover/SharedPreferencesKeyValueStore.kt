package com.logiconsole.xpcarinfo.net.adbdiscover

import android.content.SharedPreferences

/**
 * Android SharedPreferences 适配器。单独成文件，确保纯 JVM 单测加载
 * [AdbDeviceHistoryStore] 时不触碰 `android.content.SharedPreferences`。
 */
class SharedPreferencesKeyValueStore(
    private val prefs: SharedPreferences,
) : KeyValueStore {
    /** 同一 SharedPreferences 实例的多个适配器共用同一把锁。 */
    override val lockKey: Any get() = prefs

    override fun getString(key: String): String? = prefs.getString(key, null)

    override fun putString(key: String, value: String) {
        prefs.edit().putString(key, value).apply()
    }
}

/** 默认读取 `xpeng` 偏好文件中的 ADB 设备历史。 */
fun sharedPreferencesHistoryStore(prefs: SharedPreferences): AdbDeviceHistoryStore =
    AdbDeviceHistoryStore(SharedPreferencesKeyValueStore(prefs))
