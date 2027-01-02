package com.logiconsole.xpcarinfo.schedule

import android.content.Context

/**
 * BLE 自动化事件原生入口（Issue #76 / T2）。
 *
 * `XpengScheduleModule.reportBleEvent` 已把 8 类 BLE 事件转发到这里：
 * 1. 校验事件类型白名单（非法事件 fail-closed 返回 false）；
 * 2. 通过 T1 唯一同步写者 `AutomationEventHistoryStore.get(ctx)` 写入 `eventHistory.v1`
 *    （`commit()` 同步落盘、eventId 幂等；重复 eventId 不重复分发）；
 * 3. 经 T1 预留的 `AutomationTriggerDispatcher` 接缝触发匹配自动化。
 *
 * 由于 `XpengScheduleModule` 的既有调用不携带 Context，这里优先使用显式绑定的应用
 * Context（测试/宿主可调用 [bindContext]），缺省通过 Android 进程级 Application 反射
 * 兜底；拿不到上下文时 fail-closed 返回 false，绝不伪造成功。
 */
object BleAutomationHandler {
    private val VALID_EVENT_TYPES: Set<String> = setOf(
        "connected",
        "disconnected",
        "near",
        "leave",
        "auto_unlock",
        "auto_lock",
        "unlock",
        "lock",
    )

    @Volatile
    private var boundContext: Context? = null

    @Volatile
    private var storeOverride: AutomationEventHistoryStore? = null

    private val commitLock = Any()

    /** 绑定应用 Context（供宿主/测试显式注入；正常进程也可由反射自动解析）。 */
    fun bindContext(context: Context) {
        val appCtx = context.applicationContext ?: context
        boundContext = appCtx
        AutomationEventHistoryStore.get(appCtx)
    }

    /** 兼容 `XpengScheduleModule.reportBleEvent` 的既有两参调用。 */
    fun handle(eventType: String, payload: Map<String, Any?> = emptyMap()): Boolean {
        val store = resolveStore() ?: return false
        return handleWithStore(store, eventType, payload)
    }

    /** 显式传入 Context 的重载（测试/前台组件可直接使用）。 */
    fun handle(
        context: Context,
        eventType: String,
        payload: Map<String, Any?> = emptyMap(),
    ): Boolean {
        val appCtx = context.applicationContext ?: context
        boundContext = appCtx
        val store = runCatching { AutomationEventHistoryStore.get(appCtx) }.getOrNull() ?: return false
        return handleWithStore(store, eventType, payload)
    }

    private fun handleWithStore(
        store: AutomationEventHistoryStore,
        eventType: String,
        payload: Map<String, Any?>,
    ): Boolean {
        val type = eventType.trim()
        if (type !in VALID_EVENT_TYPES) return false

        val occurredAt = parseOccurredAt(payload["occurredAt"]) ?: System.currentTimeMillis()
        val providedEventId = (payload["eventId"] as? String)?.trim().orEmpty()
        val eventId = providedEventId.ifEmpty { "evt_ble_${ScheduleCrypto.generateToken()}" }

        val entryPayload = LinkedHashMap<String, Any?>()
        for ((key, value) in payload) {
            if (key == "eventId" || key == "occurredAt") continue
            entryPayload[key] = value
        }
        entryPayload["occurredAt"] = occurredAt
        entryPayload["event"] = type

        val entry = AutomationEventHistoryStore.Entry(
            eventId = eventId,
            source = "ble",
            type = type,
            occurredAt = occurredAt,
            payload = entryPayload,
        )
        // 同一 commitLock 内完成 read + commit 检查-提交临界区，消除并发 TOCTOU；
        // 仅首次新写入者在释放锁之后触发 dispatcher，重复 eventId 不重复分发。
        val commitOutcome = synchronized(commitLock) {
            val existed = runCatching { store.read(eventId) != null }.getOrElse { return@synchronized "failed" }
            if (existed) {
                "duplicate"
            } else {
                val committed = runCatching { store.commit(entry) }.getOrDefault(false)
                if (committed) "committed" else "failed"
            }
        }
        if (commitOutcome == "duplicate") return true
        if (commitOutcome != "committed") return false

        val dispatchPayload = LinkedHashMap<String, Any?>()
        dispatchPayload.putAll(payload)
        dispatchPayload["eventId"] = eventId
        dispatchPayload["occurredAt"] = occurredAt
        dispatchPayload["event"] = type
        runCatching { AutomationTriggerDispatcher.dispatch(type, dispatchPayload) }
        return true
    }

    private fun resolveStore(): AutomationEventHistoryStore? {
        storeOverride?.let { return it }
        val ctx = resolveContext()
        if (ctx != null) {
            return runCatching { AutomationEventHistoryStore.get(ctx) }.getOrNull()
        }
        return null
    }

    private fun resolveContext(): Context? {
        boundContext?.let { return it }
        // 生产进程：通过 Android 进程级 Application 反射获取上下文，不依赖改动
        // XpengScheduleModule 的既有两参调用签名。
        val fromActivityThread = runCatching {
            val cls = Class.forName("android.app.ActivityThread")
            val method = cls.getMethod("currentApplication")
            method.invoke(null) as? Context
        }.getOrNull()
        if (fromActivityThread != null) {
            val appCtx = fromActivityThread.applicationContext ?: fromActivityThread
            boundContext = appCtx
            return appCtx
        }
        val fromAppGlobals = runCatching {
            val cls = Class.forName("android.app.AppGlobals")
            val method = cls.getMethod("getInitialApplication")
            method.invoke(null) as? Context
        }.getOrNull()
        if (fromAppGlobals != null) {
            val appCtx = fromAppGlobals.applicationContext ?: fromAppGlobals
            boundContext = appCtx
            return appCtx
        }
        return null
    }

    private fun parseOccurredAt(raw: Any?): Long? = when (raw) {
        is Long -> raw.takeIf { it >= 0L }
        is Int -> raw.toLong().takeIf { it >= 0L }
        is Double -> raw.takeIf { it.isFinite() && it >= 0.0 }?.toLong()
        is Float -> raw.takeIf { it.isFinite() && it >= 0f }?.toLong()
        is Number -> raw.toDouble().takeIf { it.isFinite() && it >= 0.0 }?.toLong()
        is String -> raw.trim().toLongOrNull()?.takeIf { it >= 0L }
        else -> null
    }

    /** 测试专用：注入内存 store（不触碰 SharedPreferences 单例）。 */
    internal fun setStoreForTest(store: AutomationEventHistoryStore?) {
        storeOverride = store
    }
}
