package com.logiconsole.xpcarinfo.bridge

import android.os.Handler
import android.os.Looper
import android.util.Log
import com.facebook.react.bridge.Arguments
import com.facebook.react.bridge.Promise
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.bridge.ReactContextBaseJavaModule
import com.facebook.react.bridge.ReactMethod
import com.facebook.react.bridge.WritableMap

/**
 * 小米手表 Watch Gateway 的原生入口。
 *
 * 与 `XpengBleModule` / `XpengNetModule` 一样，本模块只做 JS 拿不到的系统侧能力：
 * 绑定 XMS Wearable SDK 的消息通道、管理手表节点、拉起保活前台服务。车况组装、
 * 指令过滤、登录态、车控下发都在 JS（`apps/mobile/src/core/watch-gateway.ts`）。
 *
 * 消息通道是厂商 SDK 的异步回调：手表发来的 JSON 字符串通过
 * `xpeng-watch-message` 事件给 JS；JS 用 `send()` 把回复/状态写回手表。
 */
class XpengWatchModule(private val ctx: ReactApplicationContext) :
    ReactContextBaseJavaModule(ctx) {

    private val mainHandler = Handler(Looper.getMainLooper())
    private var transport: WatchTransport? = null
    private var started = false

    override fun getName() = "XpengWatch"

    // NativeEventEmitter 要求的成对方法（与其它模块保持同样的空实现）。
    @ReactMethod fun addListener(eventName: String) = Unit
    @ReactMethod fun removeListeners(count: Double) = Unit

    @ReactMethod
    fun isAvailable(promise: Promise) {
        promise.resolve(WatchTransportFactory.isAvailable())
    }

    @ReactMethod
    fun start(promise: Promise) {
        mainHandler.post {
            if (started) {
                promise.resolve(statusMap())
                return@post
            }
            val next = WatchTransportFactory.create(ctx.applicationContext)
            if (next == null) {
                promise.resolve(statusMap(available = false, error = "XMS SDK 未编译"))
                return@post
            }
            val foreground = XpengWatchService.start(ctx.applicationContext)
            if (!foreground) {
                Log.w(TAG, "foreground service not started (missing BLUETOOTH_CONNECT or background restriction)")
            }
            transport = next
            started = true
            next.start(
                onMessage = { data -> mainHandler.post { emitMessage(data) } },
                onStatus = { connected, error -> mainHandler.post { emitStatus(connected, error) } },
            )
            promise.resolve(statusMap())
        }
    }

    @ReactMethod
    fun stop(promise: Promise) {
        mainHandler.post {
            stopInternal()
            promise.resolve(null)
        }
    }

    @ReactMethod
    fun getStatus(promise: Promise) {
        mainHandler.post { promise.resolve(statusMap()) }
    }

    /**
     * 发一条 UTF-8 消息给当前节点。返回能否交给 SDK 的 sendMessage；异步失败由
     * SDK 回调/日志体现，JS 侧以超时兜底。
     */
    @ReactMethod
    fun send(message: String, promise: Promise) {
        mainHandler.post {
            val ok = try {
                started && transport?.send(message) == true
            } catch (e: Exception) {
                Log.w(TAG, "send failed: ${e.message}")
                false
            }
            promise.resolve(ok)
        }
    }

    private fun stopInternal() {
        started = false
        val current = transport
        transport = null
        try {
            current?.stop()
        } catch (e: Exception) {
            Log.w(TAG, "transport stop failed: ${e.message}")
        }
        XpengWatchService.stop(ctx.applicationContext)
    }

    private fun emitMessage(data: String) {
        if (!ctx.hasActiveReactInstance()) return
        val map = Arguments.createMap()
        map.putString("data", data)
        ctx.emitDeviceEvent("xpeng-watch-message", map)
    }

    private fun emitStatus(connected: Boolean, error: String?) {
        if (!ctx.hasActiveReactInstance()) return
        val map = Arguments.createMap()
        map.putBoolean("available", true)
        map.putBoolean("running", started)
        map.putBoolean("connected", connected)
        if (error != null) map.putString("error", error)
        ctx.emitDeviceEvent("xpeng-watch-status", map)
    }

    private fun statusMap(available: Boolean = true, error: String? = null): WritableMap {
        val map = Arguments.createMap()
        map.putBoolean("available", available)
        map.putBoolean("running", started && transport != null)
        map.putBoolean("connected", transport?.connected == true)
        if (error != null) map.putString("error", error)
        return map
    }

    override fun invalidate() {
        try {
            stopInternal()
        } catch (e: Exception) {
            Log.w(TAG, "invalidate stop failed: ${e.message}")
        }
        super.invalidate()
    }

    companion object {
        private const val TAG = "XpengWatch"
    }
}
