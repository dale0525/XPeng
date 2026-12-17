package com.logiconsole.xpcarinfo.bridge

import android.content.Context

/**
 * 手机 ↔ 小米手表的传输抽象。
 *
 * 首版只有 XMS Wearable SDK 的实现（`XmsWatchTransport`，放在 `src/xms/java`，只有在
 * 本地 `app/libs/xms-wearable-lib_1.4_release.aar` 存在时才会参与编译）。把厂商 SDK
 * 隔离在一层接口后面有两个好处：
 *
 * - 普通构建不需要厂商二进制，`XpengWatchModule` 仍然可用，只是报告不可用；
 * - 之后接非小米手表（BLE GATT / Wear OS Data Layer）只需要新增实现，不必改手机
 *   App 的会话、车控与状态逻辑。
 */
interface WatchTransport {
    val connected: Boolean

    fun start(onMessage: (String) -> Unit, onStatus: (Boolean, String?) -> Unit)
    fun stop()

    /** 返回 false 表示当前没有可用的手表节点；异步发送失败会在 onStatus/日志里体现。 */
    fun send(message: String): Boolean
}

object WatchTransportFactory {
    private const val XMS_TRANSPORT_CLASS = "com.logiconsole.xpcarinfo.bridge.XmsWatchTransport"

    /** 当前 APK 是否把 XMS 适配层编译进来了（即构建时有没有放 SDK AAR）。 */
    fun isAvailable(): Boolean = try {
        Class.forName(XMS_TRANSPORT_CLASS)
        true
    } catch (_: Throwable) {
        false
    }

    fun create(context: Context): WatchTransport? = try {
        val clazz = Class.forName(XMS_TRANSPORT_CLASS)
        clazz.getConstructor(Context::class.java).newInstance(context) as WatchTransport
    } catch (_: Throwable) {
        null
    }
}
