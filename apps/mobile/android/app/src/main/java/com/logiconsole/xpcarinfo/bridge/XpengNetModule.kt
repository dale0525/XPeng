package com.logiconsole.xpcarinfo.bridge

import android.content.Context
import android.net.ConnectivityManager
import android.net.Network
import android.util.Log
import com.facebook.react.bridge.Arguments
import com.facebook.react.bridge.Promise
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.bridge.ReactContextBaseJavaModule
import com.facebook.react.bridge.ReactMethod
import com.facebook.react.bridge.ReadableMap
import com.facebook.react.bridge.WritableMap
import com.logiconsole.xpcarinfo.net.MqttClient
import com.logiconsole.xpcarinfo.net.XpengHttp
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.Executors

/**
 * 把「需要 TLS/mTLS 的 HTTP」与「MQTT 长连接」交给原生实现，JS 侧只做协议与 UI。
 *
 * 为什么不让 JS 发请求：服务端强制 mTLS，客户端证书要装进 KeyStore；RN 自带的
 * fetch 不支持按请求切换客户端证书，而引入 OkHttp 会多出约 1.2 MB 的依赖。
 */
class XpengNetModule(private val ctx: ReactApplicationContext) :
    ReactContextBaseJavaModule(ctx) {

    private val io = Executors.newCachedThreadPool()
    private val clients = ConcurrentHashMap<String, MqttClient>()
    /** 最近一次 mqttConnect 的 SUBACK 返回码（按连接 id）；独立方法回传，不进 mqttConnect 返回值。 */
    private val lastSubacks = ConcurrentHashMap<String, List<Int>>()
    private val networkLock = Any()

    /**
     * MQTT 断线退避重连的原生计时器。
     *
     * 为什么不用 JS 的 `setTimeout`：RN 的定时器走宿主(View)时钟，Activity 退到后台后
     * `JavaTimerManager` 会暂停它——2026-11-29 实测 12:06 断线后整整 10.5 小时零重连，
     * 期间 appstate 一次都没回 active，`scheduleReconnect` 排的 `setTimeout` 一次都没触发，
     * 直到 22:38 亮屏回前台 `resume()` 才补连。这与蓝牙退避重连是同一个坑（见
     * XpengBleModule.scheduleKeepAliveTimer 的注释），故同样把计时放原生主线程 Handler：
     * 前台服务持 `PARTIAL_WAKE_LOCK` 时主线程消息照常执行，到点发事件回 JS 触发重连。
     */
    private val mainHandler = android.os.Handler(android.os.Looper.getMainLooper())
    private val mqttReconnectTimers = ConcurrentHashMap<String, Runnable>()

    @ReactMethod
    fun scheduleMqttReconnect(id: String, delayMs: Double, promise: Promise) {
        mainHandler.post {
            mqttReconnectTimers.remove(id)?.let { mainHandler.removeCallbacks(it) }
            val runnable = Runnable {
                mqttReconnectTimers.remove(id)
                XpengLog.log("mqtt", "reconnect due id=$id")
                ctx.emitDeviceEvent("xpeng-mqtt-reconnect-due", Arguments.createMap().apply { putString("id", id) })
            }
            mainHandler.postDelayed(runnable, delayMs.toLong().coerceAtLeast(0L))
            mqttReconnectTimers[id] = runnable
            promise.resolve(null)
        }
    }

    @ReactMethod
    fun cancelMqttReconnect(id: String, promise: Promise) {
        mainHandler.post {
            mqttReconnectTimers.remove(id)?.let { mainHandler.removeCallbacks(it) }
            promise.resolve(null)
        }
    }

    /**
     * 通用的一次性原生计时器。
     *
     * BLE 三段握手/指令回执超时、靠近动作失败后的重试等待、MQTT 命令回执超时都需要
     * 「到点做事」。它们与 MQTT 重连是同一个坑：RN 的 setTimeout 在 Activity 后台 /
     * 息屏后被暂停，会让 Promise 永久挂起。这里统一放在原生主线程 Handler 上计时，
     * 到点发 `xpeng-timer-due`，JS 侧按 key 路由到对应回调。
     *
     * 同一个 key 重复 schedule 会替换旧计时；cancel 会移除。key 由 JS 侧生成且进程内
     * 唯一，原生不做语义解释。
     */
    private val namedTimers = ConcurrentHashMap<String, Runnable>()
    /** invalidate 后 scheduleTimer 的在途 post 与到期事件都不得再碰 React 上下文。 */
    @Volatile private var invalidated = false

    @ReactMethod
    fun scheduleTimer(key: String, delayMs: Double, promise: Promise) {
        mainHandler.post {
            if (invalidated) { promise.resolve(null); return@post }
            if (!delayMs.isFinite()) {
                promise.reject("E_TIMER", "Invalid timer delay")
                return@post
            }
            namedTimers.remove(key)?.let { mainHandler.removeCallbacks(it) }
            // 自引用用局部 val 捕获：到期时按 (key, runnable) 精确移除，
            // 不会误删同 key 之后重新排上的新计时。
            var self: Runnable? = null
            self = Runnable {
                val run = self
                if (run != null) namedTimers.remove(key, run)
                if (!invalidated && ctx.hasActiveReactInstance()) {
                    ctx.emitDeviceEvent("xpeng-timer-due", Arguments.createMap().apply { putString("key", key) })
                }
            }
            val runnable = self!!
            namedTimers[key] = runnable
            mainHandler.postDelayed(runnable, delayMs.toLong().coerceAtLeast(0L))
            promise.resolve(null)
        }
    }

    @ReactMethod
    fun cancelTimer(key: String, promise: Promise) {
        mainHandler.post {
            namedTimers.remove(key)?.let { mainHandler.removeCallbacks(it) }
            promise.resolve(null)
        }
    }

    private var connectivityManager: ConnectivityManager? = null
    private var networkCallback: ConnectivityManager.NetworkCallback? = null
    private var currentNetworkHandle: Long? = null

    override fun getName() = "XpengNet"

    override fun initialize() {
        super.initialize()
        XpengLog.init(ctx)
        registerNetworkCallback()
    }

    override fun invalidate() {
        invalidated = true
        unregisterNetworkCallback()
        // 计时器清理必须串行在 mainHandler 上，避免与 scheduleTimer 的 post 交叉。
        mainHandler.post {
            namedTimers.values.toList().forEach { mainHandler.removeCallbacks(it) }
            namedTimers.clear()
        }
        clients.values.toList().forEach { runCatching { it.disconnect() } }
        clients.clear()
        super.invalidate()
    }

    /**
     * 监听系统默认网络变化（WiFi ↔ 移动数据切换、断网与恢复）。
     *
     * 仅靠 `AppState` 切前台重连不够：人在前台切网时 `AppState` 不会变，旧 socket
     * 报 IOException 后会一直卡在离线横幅；后台切网同样不会自愈。用
     * `registerDefaultNetworkCallback` 把系统切网直接透传给 JS，触发立刻重连。
     */
    private fun registerNetworkCallback() {
        val cm = ctx.getSystemService(Context.CONNECTIVITY_SERVICE) as? ConnectivityManager ?: return
        val callback = object : ConnectivityManager.NetworkCallback() {
            override fun onAvailable(network: Network) {
                val handle = network.networkHandle
                val switched: Boolean
                synchronized(networkLock) {
                    val prev = currentNetworkHandle
                    if (prev == handle) return
                    currentNetworkHandle = handle
                    switched = prev != null
                }
                XpengLog.log("net", "network available handle=$handle switched=$switched")
                emitNetworkChange(available = true, switched = switched)
            }

            override fun onLost(network: Network) {
                val handle = network.networkHandle
                synchronized(networkLock) {
                    if (currentNetworkHandle != handle) return
                    currentNetworkHandle = null
                }
                XpengLog.log("net", "network lost handle=$handle")
                emitNetworkChange(available = false, switched = false)
            }
        }
        try {
            synchronized(networkLock) {
                currentNetworkHandle = cm.activeNetwork?.networkHandle
            }
            cm.registerDefaultNetworkCallback(callback)
            connectivityManager = cm
            networkCallback = callback
        } catch (e: Throwable) {
            Log.w("XpengNet", "registerDefaultNetworkCallback 失败: ${e.message}")
        }
    }

    private fun unregisterNetworkCallback() {
        val cm = connectivityManager
        val cb = networkCallback
        connectivityManager = null
        networkCallback = null
        if (cm != null && cb != null) {
            runCatching { cm.unregisterNetworkCallback(cb) }
        }
    }

    /** `NativeEventEmitter` 要求模块提供这两个方法，否则构造 emitter 时报警告（开发版会弹出黄色 LogBox 条）。 */
    @ReactMethod
    fun addListener(eventName: String) = Unit

    @ReactMethod
    fun removeListeners(count: Double) = Unit

    /**
     * POST 到 `host`。`clientCertPem`/`clientKeyPem` 同时给出时启用 mTLS。
     * 返回 `{status, body, setCookie}`。
     */
    @ReactMethod
    fun post(
        host: String,
        path: String,
        headersJson: ReadableMap,
        body: String,
        clientCertPem: String?,
        clientKeyPem: String?,
        promise: Promise,
    ) {
        io.execute {
            try {
                val headers = mutableMapOf<String, String>()
                // ReadableMap 的 keySetIterator 返回 Dynamic（ReadableMapKeySetIterator），
                // Kotlin 的 for-in 不认它的 hasNext/next，只能显式循环
                val it = headersJson.keySetIterator()
                while (it.hasNextKey()) {
                    val k = it.nextKey()
                    headers[k] = headersJson.getString(k) ?: ""
                }
                val res = XpengHttp.post(host, path, headers, body, clientCertPem, clientKeyPem)
                val out = Arguments.createMap()
                out.putInt("status", res.status)
                out.putString("body", res.body)
                val cookies = Arguments.createArray()
                res.setCookie.forEach { cookies.pushString(it) }
                out.putArray("setCookie", cookies)
                promise.resolve(out)
            } catch (e: Throwable) {
                promise.reject("E_HTTP", e.message ?: e.javaClass.simpleName, e)
            }
        }
    }

    /**
     * 连上 broker 并订阅；同一 id 重复连接会先断开旧的。
     *
     * 返回契约恒为 CONNACK 返回码数字（promise.resolve(rc)）：不得改成对象/Map，否则旧 JS 的
     * `rc !== 0` 会把每次连接都误判成「broker 拒绝连接」。SUBACK 摘要由 [mqttLastSuback] 另取。
     */
    @ReactMethod
    fun mqttConnect(
        id: String,
        host: String,
        port: Int,
        clientId: String,
        username: String,
        password: String,
        topicsJson: ReadableMap,
        promise: Promise,
    ) {
        io.execute {
            try {
                clients.remove(id)?.disconnect()
                lastSubacks.remove(id)
                val topics = mutableListOf<String>()
                val it = topicsJson.keySetIterator()
                while (it.hasNextKey()) topics += topicsJson.getString(it.nextKey()) ?: ""
                val client = MqttClient(
                    host = host,
                    port = port,
                    clientId = clientId,
                    username = username,
                    password = password,
                    onMessage = { topic, payload -> emitMessage(id, topic, payload) },
                    onDisconnect = { reason -> emitDisconnect(id, reason) },
                )
                clients[id] = client
                val rc = client.connect()
                // 订阅被 broker 拒（SUBACK=128）以前是完全静默的：把返回码记下来供 JS 另取。
                // 只在 rc==0 时订阅（与以前一致），不改 QoS、不改主题、不改发布任何行为。
                val codes = if (rc == 0) client.subscribe(topics) else emptyList()
                lastSubacks[id] = codes
                XpengLog.log("mqtt", "connect id=$id host=$host rc=$rc sub=${codes.joinToString(",")}")
                promise.resolve(rc)
            } catch (e: Throwable) {
                android.util.Log.e("XpengNet", "mqttConnect 失败", e)
                XpengLog.log("mqtt", "connect failed id=$id err=${e.message ?: e.javaClass.simpleName}")
                promise.reject("E_MQTT", e.message ?: e.javaClass.simpleName, e)
            }
        }
    }

    /**
     * 最近一次 [mqttConnect] 的 SUBACK 返回码（每个订阅一个数字；空数组 = 没收到 SUBACK）。
     *
     * 为什么单独开方法：`mqttConnect` 的返回契约必须恒为 CONNACK 返回码数字（旧 JS 直接
     * `rc !== 0` 判定），不能塞对象；新 JS 连接成功后可选调用本方法拿诊断摘要，旧 JS 不调也无影响。
     */
    @ReactMethod
    fun mqttLastSuback(id: String, promise: Promise) {
        io.execute {
            try {
                val codes = lastSubacks[id] ?: emptyList()
                val array = Arguments.createArray()
                for (code in codes) array.pushInt(code)
                promise.resolve(array)
            } catch (e: Throwable) {
                promise.reject("E_MQTT_SUBACK", e.message ?: e.javaClass.simpleName, e)
            }
        }
    }

    @ReactMethod
    fun mqttPublish(id: String, topic: String, payload: String, promise: Promise) {
        io.execute {
            try {
                val client = clients[id] ?: throw IllegalStateException("未连接")
                client.publish(topic, payload)
                promise.resolve(null)
            } catch (e: Throwable) {
                promise.reject("E_MQTT_PUB", e.message ?: e.javaClass.simpleName, e)
            }
        }
    }

    @ReactMethod
    fun mqttDisconnect(id: String, promise: Promise) {
        io.execute {
            clients.remove(id)?.disconnect()
            lastSubacks.remove(id)
            promise.resolve(null)
        }
    }

    /**
     * 读写本地存储：只存会话与少量偏好。`session.v1` 落盘前用 Keystore 包成密文，
     * 取的时候解回原文明文 JSON（JS 侧 `JSON.parse` 不能见到信封）。
     * 解不开只清该 key 并返回 null——`App.tsx` 会吞掉 init 的异常，
     * 一旦 reject 或把密文交出去，界面会永久停在 loading。
     */
    @ReactMethod
    fun storageGet(key: String, promise: Promise) {
        io.execute {
            val prefs = ctx.getSharedPreferences("xpeng", 0)
            val stored = prefs.getString(key, null)
            if (key != "session.v1" || stored == null || !SessionEnvelope.isEnvelope(stored)) {
                if (key == "session.v1" && stored != null) {
                    // 存量明文：原样交给 JS，顺手升级为密文，下次启动即密文。
                    val migrated = runCatching { SessionEnvelope.encrypt(stored) }
                        .onSuccess { prefs.edit().putString(key, it).apply() }
                    Log.i("XPSession", "storageGet legacy plaintext migrated=${migrated.isSuccess} bytes=${stored.length}")
                } else if (key == "session.v1") {
                    Log.i("XPSession", "storageGet no session")
                }
                promise.resolve(stored)
                return@execute
            }
            try {
                val plain = SessionEnvelope.decrypt(stored)
                Log.i("XPSession", "storageGet envelope decrypted bytes=${plain.length}")
                promise.resolve(plain)
            } catch (e: Throwable) {
                // 密钥失效 / 信封损坏：清会话回登录页，保留 device.id，绝不 reject。
                prefs.edit().remove(key).apply()
                Log.w("XPSession", "storageGet decrypt failed, session cleared: ${e.javaClass.simpleName}")
                promise.resolve(null)
            }
        }
    }

    @ReactMethod
    fun storageSet(key: String, value: String, promise: Promise) {
        io.execute {
            try {
                val stored = if (key == "session.v1") SessionEnvelope.encrypt(value) else value
                ctx.getSharedPreferences("xpeng", 0).edit().putString(key, stored).apply()
                if (key == "session.v1") Log.i("XPSession", "storageSet encrypted bytes=${value.length}")
                promise.resolve(null)
            } catch (e: Throwable) {
                Log.e("XPSession", "storageSet failed: ${e.javaClass.simpleName}")
                promise.reject("E_STORAGE", e.message ?: e.javaClass.simpleName, e)
            }
        }
    }

    @ReactMethod
    fun storageRemove(key: String, promise: Promise) {
        ctx.getSharedPreferences("xpeng", 0).edit().remove(key).apply()
        if (key == "session.v1") Log.i("XPSession", "storageRemove session cleared")
        promise.resolve(null)
    }

    /**
     * 让桌面组件重画：JS 拿到新状态或写完快照后调用。
     *
     * 不把「写快照」也做成原生方法——快照走 storageSet 已经落到同一个
     * SharedPreferences（"xpeng"/"widget.snapshot"），原生读得到；这里只补一个
     * 「该重画了」的触发点，避免 JS 侧每次状态更新都去猜桌面有没有组件。
     */
    @ReactMethod
    fun refreshWidgets(promise: Promise) {
        try {
            val count = com.logiconsole.xpcarinfo.widgets.BaseWidgetProvider.refreshAll(ctx)
            Log.i("XPWidget", "refreshWidgets count=$count")
            promise.resolve(count)
        } catch (e: Throwable) {
            promise.reject("E_WIDGET", e.message ?: e.javaClass.simpleName, e)
        }
    }

    /** console.* 的 TAG 由 RN 固定为 ReactNativeJS、混着框架日志；这里改用业务 TAG 便于一条 filterspec 收全。 */
    @ReactMethod
    fun log(level: String, tag: String, message: String) {
        when (level) {
            "e" -> Log.e(tag, message)
            "w" -> Log.w(tag, message)
            else -> Log.i(tag, message)
        }
        // 同步落一份文件：logcat 只覆盖十几分钟，MQTT 断线后长时间不重连这类问题要隔天取日志，
        // 只有文件能留住。只补文件、不再写 logcat，避免与上面按级别的 Log.* 重复。
        XpengLog.persist(tag, message)
    }

    private fun emitMessage(id: String, topic: String, payload: String) {
        val map: WritableMap = Arguments.createMap()
        map.putString("id", id)
        map.putString("topic", topic)
        map.putString("payload", payload)
        ctx.emitDeviceEvent("xpeng-mqtt-message", map)
    }

    private fun emitDisconnect(id: String, reason: String) {
        XpengLog.log("mqtt", "disconnect id=$id reason=$reason")
        val map: WritableMap = Arguments.createMap()
        map.putString("id", id)
        map.putString("reason", reason)
        ctx.emitDeviceEvent("xpeng-mqtt-disconnect", map)
    }

    private fun emitNetworkChange(available: Boolean, switched: Boolean) {
        if (!ctx.hasActiveReactInstance()) return
        val map: WritableMap = Arguments.createMap()
        map.putBoolean("available", available)
        map.putBoolean("switched", switched)
        ctx.emitDeviceEvent("xpeng-network-change", map)
    }
}
