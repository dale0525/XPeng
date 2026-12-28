package com.logiconsole.xpcarinfo.bridge

import android.app.Activity
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import com.facebook.react.bridge.ActivityEventListener
import com.facebook.react.bridge.Arguments
import com.facebook.react.bridge.Promise
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.bridge.ReactContextBaseJavaModule
import com.facebook.react.bridge.ReactMethod
import com.facebook.react.bridge.ReadableArray
import com.facebook.react.bridge.ReadableMap
import com.facebook.react.bridge.WritableArray
import com.facebook.react.bridge.WritableMap
import com.logiconsole.xpcarinfo.net.adb.AdbApkPart
import com.logiconsole.xpcarinfo.net.adb.AdbClient
import com.logiconsole.xpcarinfo.net.adb.AdbConnectionState
import com.logiconsole.xpcarinfo.net.adb.AdbDeviceInfo
import com.logiconsole.xpcarinfo.net.adb.AdbErrorCode
import com.logiconsole.xpcarinfo.net.adb.AdbErrorClassifier
import com.logiconsole.xpcarinfo.net.adb.AdbException
import com.logiconsole.xpcarinfo.net.adb.AdbInstallResult
import com.logiconsole.xpcarinfo.net.adb.AdbInstaller
import com.logiconsole.xpcarinfo.net.adb.AdbKeyStore
import com.logiconsole.xpcarinfo.net.adbdiscover.AdbDeviceHistoryEntry
import com.logiconsole.xpcarinfo.net.adbdiscover.AdbDeviceHistoryStore
import com.logiconsole.xpcarinfo.net.adbdiscover.AdbDiscoveredEndpoint
import com.logiconsole.xpcarinfo.net.adbdiscover.AdbLanScanner
import com.logiconsole.xpcarinfo.net.adbdiscover.SharedPreferencesKeyValueStore
import com.logiconsole.xpcarinfo.net.adbdiscover.SubnetCalculator
import com.logiconsole.xpcarinfo.net.apk.AbiCompatChecker
import com.logiconsole.xpcarinfo.net.apk.AbiCompatResult
import com.logiconsole.xpcarinfo.net.apk.AbiScanResult
import com.logiconsole.xpcarinfo.net.apk.ApkAbiParser
import com.logiconsole.xpcarinfo.net.apk.ApkArchiveInfo
import com.logiconsole.xpcarinfo.net.apk.ApkFileInspector
import com.logiconsole.xpcarinfo.net.apk.InstalledAppInfo
import com.logiconsole.xpcarinfo.net.apk.InstalledAppsResult
import com.logiconsole.xpcarinfo.net.apk.InstalledAppsScanner
import com.logiconsole.xpcarinfo.net.apk.InstalledAppsStatus
import java.io.File
import java.util.UUID
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.Executors
import java.util.concurrent.RejectedExecutionException
import java.util.concurrent.atomic.AtomicBoolean

/**
 * RN 桥接：把 Sub-1（`net.adb` 纯协议/推装内核）与 Sub-2（`net.adbdiscover` 发现 +
 * `net.apk` 包采集/ABI 预检）组装成 JS 可用的 API。
 *
 * 线程模型（相互隔离，互不阻塞）：
 * - `connectExecutor`（可增长）：连接尝试与断开；
 * - `actionExecutor`（单线程）：推装、选包拷贝、APK 检视、应用枚举、历史读写；
 * - `scanExecutor`（单线程）：局域网扫描；
 * - `iconExecutor`（单线程、低优先级）：应用图标读图，绝不挤占安装/连接队列。
 *
 * 五条接线红线：
 * 1. `AdbLanScanner` 注入 `AdbClient.probeCnxnOnly`（零骚扰探测）；
 * 2. 历史存储用 `SharedPreferencesKeyValueStore(getSharedPreferences("xpeng"))` 进程内单例；
 * 3. 已装应用只在 `listInstalledApps` 时按需枚举，图标/ABI 按需加载；
 * 4. 扫描只走 `SubnetCalculator` 局域网候选，绝不 `bindProcessToNetwork`；跨网段历史走手动连接；
 * 5. 分享路径由 `AdbShareInbox` 处理，本模块只消费其状态。
 *
 * R2 加固：连接 `ConnectionAttempt`、推装 `InstallJob`、选包 `PendingPick` 各自持有独立取消位；
 * 连接与安装的所有 Promise/事件按 `connectId`/`jobId` 严格归属；选择文件用 `selectionLock`
 * 原子登记所有权。
 */
class XpengAdbPushModule(private val ctx: ReactApplicationContext) :
    ReactContextBaseJavaModule(ctx), ActivityEventListener {

    private val connectExecutor = Executors.newCachedThreadPool { r -> Thread(r, "xpeng-adb-connect").apply { isDaemon = true } }
    private val actionExecutor = Executors.newSingleThreadExecutor { r -> Thread(r, "xpeng-adb-action").apply { isDaemon = true } }
    private val scanExecutor = Executors.newSingleThreadExecutor { r -> Thread(r, "xpeng-adb-scan").apply { isDaemon = true } }
    private val iconExecutor = Executors.newSingleThreadExecutor { r -> Thread(r, "xpeng-adb-icon").apply { isDaemon = true; priority = Thread.MIN_PRIORITY } }
    private val mainHandler = android.os.Handler(android.os.Looper.getMainLooper())

    @Volatile
    private var invalidated = false

    // 扫描
    private val scanning = AtomicBoolean(false)
    private val scanCancelled = AtomicBoolean(false)

    // ── 连接：单源 ConnectionAttempt + 代际（connectId） ──
    private val connectionLock = Any()

    private class ConnectionAttempt(val connectId: Long) {
        val cancelled = AtomicBoolean(false)

        @Volatile
        var candidate: AdbClient? = null
        var handshakeComplete = false
    }

    @Volatile
    private var currentAttempt: ConnectionAttempt? = null

    @Volatile
    private var client: AdbClient? = null

    @Volatile
    private var keyStore: AdbKeyStore? = null

    @Volatile
    private var lastDeviceInfo: AdbDeviceInfo? = null

    // ── 推装：单源 InstallJob（每任务独立取消位） ──
    private val installInProgress = AtomicBoolean(false)
    private val installJobs = ConcurrentHashMap<String, InstallJob>()

    @Volatile
    private var activeInstallJobId: String? = null

    private class InstallJob(val jobId: String, val selectionId: String) {
        val cancelled = AtomicBoolean(false)
    }

    /** 一个待安装选择的所有权：缓存文件由本选择独占，推装/清理都只作用于它。 */
    private data class Selection(
        val id: String,
        val source: String,
        val files: MutableList<File>,
        val packageName: String?,
    )

    private val selectionLock = Any()
    private val selections = ConcurrentHashMap<String, Selection>()

    // 缓存文件 canonicalPath -> 所属 selectionId（只有原生校验通过的才登记）
    private val approvedCachePaths = ConcurrentHashMap<String, String>()

    // ── 本地选包：PendingPick 覆盖 copy 阶段 ──
    private class PendingPick(val promise: Promise, val requestCode: Int) {
        var copying = false
        val cancelled = AtomicBoolean(false)
    }

    private val pickLock = Any()

    @Volatile
    private var pendingPick: PendingPick? = null

    // 已装应用扫描器（懒创建；构造不读应用列表）
    @Volatile
    private var appsScanner: InstalledAppsScanner? = null

    // 分享收件箱监听
    private val shareListener: (AdbShareInbox.Snapshot) -> Unit = { snapshot -> emitShareState(snapshot) }

    override fun getName() = "XpengAdbPush"

    override fun initialize() {
        super.initialize()
        AdbShareInbox.ensureInit(ctx)
        AdbShareInbox.setListener(shareListener)
        ctx.addActivityEventListener(this)
    }

    @ReactMethod
    fun addListener(eventName: String) {
        // no-op：事件通过 emitDeviceEvent 广播到全部 JS 监听者
    }

    @ReactMethod
    fun removeListeners(count: Int) {
        // no-op
    }

    override fun invalidate() {
        val discarded = synchronized(selectionLock) {
            invalidated = true
            selections.keys.toList().flatMap { detachSelectionLocked(it) }
        }
        scanCancelled.set(true)
        var attempt: ConnectionAttempt? = null
        var closing: AdbClient? = null
        synchronized(connectionLock) {
            attempt = currentAttempt
            attempt?.cancelled?.set(true)
            currentAttempt = null
            closing = client
            client = null
            lastDeviceInfo = null
        }
        runCatching { attempt?.candidate?.close() }
        runCatching { closing?.close() }
        for (job in installJobs.values) job.cancelled.set(true)
        installJobs.clear()
        activeInstallJobId?.let { AdbPushForegroundService.stop(it) }
        activeInstallJobId = null
        AdbShareInbox.setListener(null)
        runCatching { ctx.removeActivityEventListener(this) }
        val pick = synchronized(pickLock) {
            val p = pendingPick
            pendingPick = null
            p?.cancelled?.set(true)
            p
        }
        pick?.let { runCatching { it.promise.reject("E_INVALIDATED", "模块已销毁") } }
        discarded.forEach { deleteCacheFile(it) }
        runCatching { actionExecutor.shutdownNow() }
        runCatching { scanExecutor.shutdownNow() }
        runCatching { iconExecutor.shutdownNow() }
        runCatching { connectExecutor.shutdownNow() }
        super.invalidate()
    }

    private fun historyStore(): AdbDeviceHistoryStore {
        var store = sharedHistoryStore
        if (store == null) {
            synchronized(Companion::class.java) {
                store = sharedHistoryStore
                if (store == null) {
                    val prefs = ctx.getSharedPreferences(AdbDeviceHistoryStore.PREFS_NAME, Context.MODE_PRIVATE)
                    store = AdbDeviceHistoryStore(SharedPreferencesKeyValueStore(prefs))
                    sharedHistoryStore = store
                }
            }
        }
        return store!!
    }

    private fun appsScanner(): InstalledAppsScanner {
        var scanner = appsScanner
        if (scanner == null) {
            scanner = InstalledAppsScanner(ctx)
            appsScanner = scanner
        }
        return scanner!!
    }

    // ───────────────────────────── 事件发射 ─────────────────────────────

    private fun emit(name: String, payload: WritableMap) {
        if (invalidated) return
        try {
            if (ctx.hasActiveReactInstance()) {
                ctx.emitDeviceEvent(name, payload)
            }
        } catch (_: Exception) {
            // 事件发射失败不影响业务
        }
    }

    private fun emitScanHit(endpoint: AdbDiscoveredEndpoint) {
        val device = Arguments.createMap().apply {
            putString("host", endpoint.host)
            putInt("port", endpoint.port)
            putDouble("latencyMs", endpoint.latencyMs.toDouble())
        }
        emit("xpeng-adb-scan-result", Arguments.createMap().apply {
            putArray("devices", Arguments.createArray().apply { pushMap(device) })
        })
    }

    private fun emitState(status: String, device: AdbDeviceInfo?, errorCode: String?, errorDetail: String?, connectId: Long) {
        val map = Arguments.createMap().apply {
            putString("status", status)
            if (device != null) putMap("device", deviceInfoToMap(device)) else putNull("device")
            if (errorCode != null) putString("errorCode", errorCode) else putNull("errorCode")
            if (errorDetail != null) putString("errorDetail", errorDetail) else putNull("errorDetail")
            putDouble("connectId", connectId.toDouble())
        }
        emit("xpeng-adb-state", map)
    }

    private var lastProgressAt = 0L
    private var lastPercent = -1
    private var lastPercentJobId: String? = null

    @Synchronized
    private fun emitProgress(jobId: String, stage: String, done: Long, total: Long, message: String?, force: Boolean) {
        if (invalidated) return
        // 任务切换时重置节流窗口，避免新任务首帧被误节流。
        if (jobId != lastPercentJobId) {
            lastPercentJobId = jobId
            lastProgressAt = 0L
            lastPercent = -1
        }
        val percent = if (total > 0) ((done * 100L) / total).toInt().coerceIn(0, 100) else 0
        val now = System.currentTimeMillis()
        val due = now - lastProgressAt >= 250L || percent != lastPercent
        if (!force && !due) return
        lastProgressAt = now
        lastPercent = percent
        val map = Arguments.createMap().apply {
            putString("stage", stage)
            putString("jobId", jobId)
            putDouble("done", done.toDouble())
            putDouble("total", total.toDouble())
            putInt("percent", percent)
            if (message != null) putString("message", message) else putNull("message")
        }
        emit("xpeng-adb-progress", map)
        updateServiceProgress(jobId, stage, percent)
    }

    private fun updateServiceProgress(jobId: String, stage: String, percent: Int) {
        val (text, indeterminate) = when (stage) {
            "pushing" -> "正在推送安装包…" to false
            "installing" -> "正在车机上安装…" to true
            "fallback_launched" -> "已唤起车机系统安装器" to true
            "cleaning" -> "正在清理临时文件…" to true
            "cancelling" -> "正在取消…" to true
            else -> "正在处理…" to true
        }
        AdbPushForegroundService.update(jobId, "车机应用推送", text, percent, indeterminate)
    }

    private fun emitShareState(snapshot: AdbShareInbox.Snapshot) {
        emit("xpeng-adb-share-received", shareSnapshotToMap(snapshot))
    }

    // ───────────────────────────── startScan / stopScan ─────────────────────────────

    @ReactMethod
    fun startScan(customPort: Double?, promise: Promise) {
        if (!scanning.compareAndSet(false, true)) {
            promise.reject("E_SCAN_BUSY", "扫描已在进行中")
            return
        }
        scanCancelled.set(false)
        scanExecutor.execute {
            try {
                val historyIps = try {
                    historyStore().list().map { it.host }
                } catch (_: Exception) {
                    emptyList()
                }
                val plan = SubnetCalculator.buildPlan(SubnetCalculator.enumerateLocalInterfaces(), historyIps)
                val hosts = plan.candidates
                if (hosts.isEmpty()) {
                    emit("xpeng-adb-scan-result", Arguments.createMap().apply { putArray("devices", Arguments.createArray()) })
                    promise.resolve(null)
                    return@execute
                }
                val port = customPort?.toInt()
                val results = AdbLanScanner.scan(
                    hosts = hosts,
                    customPort = port,
                    probeFn = { h, p, t -> AdbClient.probeCnxnOnly(h, p, t) },
                    cancelled = scanCancelled,
                    onHit = { endpoint -> emitScanHit(endpoint) },
                )
                val devices = Arguments.createArray()
                for (endpoint in results) {
                    devices.pushMap(Arguments.createMap().apply {
                        putString("host", endpoint.host)
                        putInt("port", endpoint.port)
                        putDouble("latencyMs", endpoint.latencyMs.toDouble())
                    })
                }
                emit("xpeng-adb-scan-result", Arguments.createMap().apply { putArray("devices", devices) })
                promise.resolve(null)
            } catch (e: Throwable) {
                promise.reject("SCAN_FAILED", e.message ?: "扫描失败", e)
            } finally {
                scanning.set(false)
            }
        }
    }

    @ReactMethod
    fun stopScan(promise: Promise) {
        scanCancelled.set(true)
        promise.resolve(null)
    }

    // ───────────────────────────── 历史 ─────────────────────────────

    @ReactMethod
    fun listHistory(promise: Promise) {
        actionExecutor.execute {
            try {
                val arr = Arguments.createArray()
                for (entry in historyStore().list()) arr.pushMap(historyEntryToMap(entry))
                promise.resolve(arr)
            } catch (e: Throwable) {
                promise.reject("HISTORY_READ_FAILED", e.message ?: "读取历史失败", e)
            }
        }
    }

    @ReactMethod
    fun saveHistoryAlias(host: String, port: Int, alias: String?, promise: Promise) {
        actionExecutor.execute {
            try {
                val ok = historyStore().updateAlias(host, port, alias)
                if (ok) promise.resolve(null) else promise.reject("HISTORY_SAVE_FAILED", "未找到该车机或保存失败")
            } catch (e: Throwable) {
                promise.reject("HISTORY_SAVE_FAILED", e.message ?: "保存别名失败", e)
            }
        }
    }

    @ReactMethod
    fun removeHistory(host: String, port: Int, promise: Promise) {
        actionExecutor.execute {
            try {
                historyStore().remove(host, port)
                promise.resolve(null)
            } catch (e: Throwable) {
                promise.reject("HISTORY_SAVE_FAILED", e.message ?: "删除历史失败", e)
            }
        }
    }

    // ───────────────────────────── 连接 ─────────────────────────────

    private fun isCurrentAttempt(attempt: ConnectionAttempt): Boolean {
        synchronized(connectionLock) {
            return !invalidated && !attempt.cancelled.get() && currentAttempt === attempt
        }
    }

    private fun handleConnState(state: AdbConnectionState, attempt: ConnectionAttempt) {
        if (invalidated || attempt.cancelled.get() || !isCurrentAttempt(attempt)) return
        when (state) {
            is AdbConnectionState.WaitingForDeviceAuth ->
                emitState("waiting_auth", null, null, null, attempt.connectId)
            is AdbConnectionState.Connected -> {
                synchronized(connectionLock) { attempt.handshakeComplete = true }
            }
            is AdbConnectionState.Closed -> {
                var fire = false
                synchronized(connectionLock) {
                    // 握手失败也会触发 Closed，此时由 connect 抛出的具体错误结算。
                    if (!attempt.handshakeComplete) return
                    if (!attempt.cancelled.get() && currentAttempt === attempt) {
                        client = null
                        lastDeviceInfo = null
                        attempt.cancelled.set(true)
                        currentAttempt = null
                        fire = true
                    }
                }
                if (fire) emitState("closed", null, "NETWORK_LOST", "与车机的连接已断开", attempt.connectId)
            }
            else -> Unit
        }
    }

    @ReactMethod
    fun connectAndInspect(host: String, port: Int, requestId: Double, promise: Promise) {
        fun rejectConnect(code: String, message: String?, cause: Throwable? = null) {
            val details = Arguments.createMap().apply { putDouble("connectId", requestId) }
            runCatching { promise.reject(code, message, cause, details) }
        }
        val cleanHost = host.trim()
        val hostError = validateHost(cleanHost)
        if (hostError != null || port !in 1..65535) {
            rejectConnect("PATH_INVALID", hostError ?: "端口不合法")
            return
        }
        if (installInProgress.get()) {
            rejectConnect("INSTALL_IN_PROGRESS", "推装进行中，暂时无法切换连接")
            return
        }
        // 原子换入新尝试，并立即关闭旧尝试（含仍在握手中的 candidate）。
        val attempt = ConnectionAttempt(requestId.toLong())
        var oldAttempt: ConnectionAttempt? = null
        var oldClient: AdbClient? = null
        synchronized(connectionLock) {
            oldAttempt = currentAttempt
            oldAttempt?.cancelled?.set(true)
            currentAttempt = attempt
            oldClient = client
            client = null
            lastDeviceInfo = null
        }
        runCatching { oldAttempt?.candidate?.close() }
        runCatching { oldClient?.close() }

        connectExecutor.execute {
            var newClient: AdbClient? = null
            try {
                if (invalidated) {
                    rejectConnect("E_INVALIDATED", "模块已销毁", null)
                    return@execute
                }
                val ks = keyStore ?: AdbKeyStore(File(ctx.filesDir, "adb")).loadOrCreate().also { keyStore = it }
                newClient = AdbClient(
                    host = cleanHost,
                    port = port,
                    keyStore = ks,
                    connectTimeoutMs = 5_000,
                    authTimeoutMs = 60_000L,
                    onState = { state -> handleConnState(state, attempt) },
                    isCancelled = { attempt.cancelled.get() || invalidated },
                )
                attempt.candidate = newClient
                newClient.connect()

                if (!isCurrentAttempt(attempt)) {
                    runCatching { newClient.close() }
                    rejectConnect("CANCELLED", "连接已取消", null)
                    return@execute
                }

                val info = AdbInstaller.readDeviceInfo(newClient)

                var published = false
                synchronized(connectionLock) {
                    if (!invalidated && !attempt.cancelled.get() && currentAttempt === attempt && newClient.isConnected) {
                        client = newClient
                        lastDeviceInfo = info
                        attempt.candidate = null
                        published = true
                    }
                }
                if (!published) {
                    runCatching { newClient.close() }
                    rejectConnect("CANCELLED", "连接已取消", null)
                    return@execute
                }
                try {
                    historyStore().upsert(host = cleanHost, port = port, lastModel = info.model, lastAbis = info.abis)
                } catch (_: Exception) {
                }
                synchronized(connectionLock) {
                    if (invalidated || attempt.cancelled.get() || currentAttempt !== attempt || !newClient.isConnected) {
                        rejectConnect("CANCELLED", "连接已断开")
                    } else {
                        emitState("connected", info, null, null, attempt.connectId)
                        resolveSafe(promise, deviceInfoToMap(info).apply { putDouble("connectId", requestId) })
                    }
                }
            } catch (e: AdbException) {
                runCatching { newClient?.close() }
                if (!isCurrentAttempt(attempt) || attempt.cancelled.get() || e.errorCode == AdbErrorCode.CANCELLED) {
                    rejectConnect("CANCELLED", "连接已取消", null)
                } else {
                    emitState("error", null, e.errorCode.name, e.message, attempt.connectId)
                    rejectConnect(e.errorCode.name, e.message, e)
                }
            } catch (e: Throwable) {
                runCatching { newClient?.close() }
                if (!isCurrentAttempt(attempt) || attempt.cancelled.get()) {
                    rejectConnect("CANCELLED", "连接已取消", null)
                } else {
                    val code = AdbErrorClassifier.classifyThrowable(e)
                    emitState("error", null, code.name, e.message, attempt.connectId)
                    rejectConnect(code.name, e.message ?: "连接失败", e)
                }
            }
        }
    }

    @ReactMethod
    fun disconnect(promise: Promise) {
        // #28 远端清理依赖连接，推装进行中不主动断开。
        if (installInProgress.get()) {
            promise.resolve(null)
            return
        }
        var attempt: ConnectionAttempt? = null
        var closing: AdbClient? = null
        synchronized(connectionLock) {
            attempt = currentAttempt
            attempt?.cancelled?.set(true)
            currentAttempt = null
            closing = client
            client = null
            lastDeviceInfo = null
        }
        runCatching { attempt?.candidate?.close() }
        connectExecutor.execute { runCatching { closing?.close() } }
        promise.resolve(null)
    }

    // ───────────────────────────── 已装应用 ─────────────────────────────

    @ReactMethod
    fun listInstalledApps(includeSystem: Boolean, promise: Promise) {
        actionExecutor.execute {
            try {
                val result: InstalledAppsResult = appsScanner().scanInstalledApps(includeSystem)
                val arr = Arguments.createArray()
                if (result.status == InstalledAppsStatus.OK) {
                    for (app in result.apps) arr.pushMap(installedAppToMap(app))
                }
                promise.resolve(Arguments.createMap().apply {
                    putString("status", if (result.status == InstalledAppsStatus.OK) "ok" else "permission_denied")
                    putArray("items", arr)
                    if (result.message != null) putString("message", result.message) else putNull("message")
                })
            } catch (e: Throwable) {
                promise.reject("APPS_PERMISSION_DENIED", e.message ?: "读取应用列表失败", e)
            }
        }
    }

    @ReactMethod
    fun getAppIcon(packageName: String, promise: Promise) {
        try {
            iconExecutor.execute {
                try {
                    promise.resolve(appsScanner().loadAppIconBase64(packageName))
                } catch (_: Throwable) {
                    promise.resolve(null)
                }
            }
        } catch (_: RejectedExecutionException) {
            resolveSafe(promise, null)
        }
    }

    // ───────────────────────────── 本地选包（SAF） ─────────────────────────────

    @ReactMethod
    fun pickLocalApk(promise: Promise) {
        val activity = ctx.currentActivity
        if (activity == null) {
            promise.reject("E_NO_ACTIVITY", "当前没有可用的界面")
            return
        }
        val requestCode = 0xADB000 + (System.currentTimeMillis() % 1000).toInt()
        val pick: PendingPick
        synchronized(pickLock) {
            if (invalidated) {
                promise.reject("E_INVALIDATED", "页面已关闭")
                return
            }
            if (pendingPick != null) {
                promise.reject("E_PICK_BUSY", "上一次选择尚未结束")
                return
            }
            pick = PendingPick(promise, requestCode)
            pendingPick = pick
        }
        try {
            val intent = Intent(Intent.ACTION_OPEN_DOCUMENT).apply {
                addCategory(Intent.CATEGORY_OPENABLE)
                type = "application/vnd.android.package-archive"
                putExtra(
                    Intent.EXTRA_MIME_TYPES,
                    arrayOf("application/vnd.android.package-archive", "application/octet-stream"),
                )
                addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
            }
            activity.startActivityForResult(intent, requestCode)
        } catch (e: Throwable) {
            finishPick(pick) { promise.reject("E_PICK_FAILED", e.message ?: "无法打开文件选择器", e) }
        }
    }

    private fun finishPick(pick: PendingPick, settle: () -> Unit) {
        synchronized(pickLock) {
            if (pendingPick !== pick) return
            pendingPick = null
        }
        settle()
    }

    override fun onActivityResult(activity: Activity, requestCode: Int, resultCode: Int, data: Intent?) {
        val pick = synchronized(pickLock) {
            val current = pendingPick ?: return
            if (current.requestCode != requestCode || current.copying) return
            current.copying = true
            current
        }
        if (pick.cancelled.get() || invalidated) {
            finishPick(pick) { pick.promise.reject("E_INVALIDATED", "页面已关闭") }
            return
        }
        if (resultCode != Activity.RESULT_OK) {
            finishPick(pick) { pick.promise.resolve(null) }
            return
        }
        val uri: Uri? = data?.data
        if (uri == null) {
            finishPick(pick) { pick.promise.resolve(null) }
            return
        }
        if (uri.scheme != "content") {
            finishPick(pick) { pick.promise.reject("SHARE_NOT_APK", "仅支持系统文件选择器返回的 content:// 文件") }
            return
        }
        try {
            actionExecutor.execute {
                try {
                    if (pick.cancelled.get() || invalidated) {
                        finishPick(pick) { pick.promise.reject("E_INVALIDATED", "页面已关闭") }
                        return@execute
                    }
                    val result = ApkFileInspector.copyUriToCache(
                        ctx.contentResolver,
                        uri,
                        ctx.cacheDir,
                        ApkFileInspector.DEFAULT_MAX_BYTES,
                        pick.cancelled,
                    )
                    if (pick.cancelled.get() || invalidated) {
                        deleteCacheFile(result.file)
                        finishPick(pick) { rejectSafe(pick.promise, "E_INVALIDATED", "页面已关闭", null) }
                        return@execute
                    }
                    if (!result.isSuccess || result.file == null) {
                        finishPick(pick) { rejectSafe(pick.promise, "SHARE_COPY_FAILED", result.error ?: "读取所选文件失败", null) }
                        return@execute
                    }
                    val file = result.file
                    val info = ApkFileInspector.inspectApk(ctx, file)
                    if (info == null || !info.abiScan.complete) {
                        deleteCacheFile(file)
                        finishPick(pick) { rejectSafe(pick.promise, "SHARE_NOT_APK", "所选文件不是完整有效的 APK 安装包", null) }
                        return@execute
                    }
                    // 与销毁互斥地登记 selection 与缓存所有权。
                    var selectionId: String? = null
                    synchronized(selectionLock) {
                        if (!invalidated && !pick.cancelled.get()) {
                            val id = UUID.randomUUID().toString()
                            if (registerCacheFileLocked(canonicalPath(file), id)) {
                                selections[id] = Selection(id, "local", mutableListOf(file), null)
                                selectionId = id
                            }
                        }
                    }
                    if (selectionId == null) {
                        deleteCacheFile(file)
                        finishPick(pick) { rejectSafe(pick.promise, "E_INVALIDATED", "页面已关闭或文件已被占用", null) }
                        return@execute
                    }
                    val apk = buildFileApkMap(selectionId!!, file, info, "local")
                    finishPick(pick) { resolveSafe(pick.promise, apk) }
                } catch (e: Throwable) {
                    finishPick(pick) { rejectSafe(pick.promise, "SHARE_COPY_FAILED", e.message ?: "读取所选文件失败", e) }
                }
            }
        } catch (_: RejectedExecutionException) {
            finishPick(pick) { pick.promise.reject("E_INVALIDATED", "页面已关闭") }
        }
    }

    override fun onNewIntent(intent: Intent) {
        // 分享 Intent 的统一处理在 MainActivity，本回调用不到。
    }

    // ───────────────────────────── 分享消费 ─────────────────────────────

    @ReactMethod
    fun consumePendingShare(promise: Promise) {
        try {
            AdbShareInbox.ensureInit(ctx)
            val snapshot = AdbShareInbox.consumePendingShare()
            if (snapshot == null) promise.resolve(null) else promise.resolve(shareSnapshotToMap(snapshot))
        } catch (e: Throwable) {
            promise.reject("SHARE_COPY_FAILED", e.message ?: "读取分享状态失败", e)
        }
    }

    @ReactMethod
    fun ackShare(shareId: String, shareSeq: Double, promise: Promise) {
        AdbShareInbox.ackShare(shareId, shareSeq.toLong()) { file ->
            val id = "share:$shareId"
            synchronized(selectionLock) {
                if (invalidated || !registerCacheFileLocked(canonicalPath(file), id)) false
                else {
                    selections[id] = Selection(id, "share", mutableListOf(file), null)
                    true
                }
            }
        }
        promise.resolve(null)
    }

    // ───────────────────────────── APK 检视 / ABI 预检 / 选择释放 ─────────────────────────────

    /** 按包名从 PackageManager 重新解析真实 base + split 路径；解析失败返回 null。 */
    private fun resolveInstalledFiles(packageName: String): List<File>? {
        return try {
            val pm = ctx.packageManager
            val pi = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                pm.getPackageInfo(packageName, PackageManager.PackageInfoFlags.of(0))
            } else {
                @Suppress("DEPRECATION")
                pm.getPackageInfo(packageName, 0)
            }
            val ai = pi.applicationInfo ?: return null
            val base = ai.sourceDir?.takeIf { it.isNotBlank() } ?: return null
            val out = ArrayList<File>()
            out.add(File(base))
            ai.splitSourceDirs?.forEach { s -> if (!s.isNullOrBlank()) out.add(File(s)) }
            out
        } catch (_: Exception) {
            null
        }
    }

    @ReactMethod
    fun inspectApkParts(source: ReadableMap, promise: Promise) {
        actionExecutor.execute {
            try {
                val kind = optString(source, "kind") ?: "file"
                if (kind == "installed") {
                    val packageName = optString(source, "packageName")
                    if (packageName.isNullOrBlank()) {
                        promise.reject("PATH_INVALID", "缺少应用包名")
                        return@execute
                    }
                    // 绝不采信 JS 传入的 installed 路径：按包名重新解析真实 base+split。
                    val files = resolveInstalledFiles(packageName)
                    if (files == null || files.isEmpty()) {
                        promise.reject("PATH_INVALID", "无法解析该应用的安装路径")
                        return@execute
                    }
                    val base = files.first()
                    val splitPaths = files.drop(1).map { it.absolutePath }
                    val abiScan = ApkAbiParser.scanDeclaredApks(base.absolutePath, splitPaths)
                    val parts = ArrayList<AdbApkPart>()
                    parts.add(AdbApkPart("base", base, safeLength(base)))
                    splitPaths.forEachIndexed { index, path ->
                        val f = File(path)
                        parts.add(AdbApkPart(splitNameOf(f, index), f, safeLength(f)))
                    }
                    val selectionId = UUID.randomUUID().toString()
                    synchronized(selectionLock) {
                        if (!invalidated) selections[selectionId] = Selection(selectionId, "apps", mutableListOf(), packageName)
                    }
                    promise.resolve(
                        buildInstalledApkMap(
                            selectionId = selectionId,
                            packageName = packageName,
                            label = optString(source, "label"),
                            versionName = optString(source, "versionName"),
                            base = base,
                            parts = parts,
                            abiScan = abiScan,
                        ),
                    )
                } else {
                    val filePath = optString(source, "filePath")
                    if (filePath.isNullOrBlank()) {
                        promise.reject("PATH_INVALID", "缺少安装包路径")
                        return@execute
                    }
                    val file = File(filePath)
                    if (!isUnderAdbCache(file)) {
                        promise.reject("PATH_INVALID", "仅允许缓存目录内的安装包")
                        return@execute
                    }
                    if (!file.exists() || !file.isFile || !file.canRead()) {
                        promise.reject("INVALID_APK", "安装包文件不存在或不可读")
                        return@execute
                    }
                    val info = ApkFileInspector.inspectApk(ctx, file)
                    if (info == null) {
                        promise.reject("SHARE_NOT_APK", "所选文件不是有效的 APK 安装包")
                        return@execute
                    }
                    if (!info.abiScan.complete) {
                        promise.reject("INVALID_APK", "安装包完整性校验失败（ABI 解析不完整）")
                        return@execute
                    }
                    val src = optString(source, "source") ?: "local"
                    val selectionId = UUID.randomUUID().toString()
                    var registered = false
                    synchronized(selectionLock) {
                        if (!invalidated && registerCacheFileLocked(canonicalPath(file), selectionId)) {
                            selections[selectionId] = Selection(selectionId, src, mutableListOf(file), null)
                            registered = true
                        }
                    }
                    if (!registered) {
                        promise.reject("PATH_INVALID", "安装包未被授权或已被其他选择占用")
                        return@execute
                    }
                    promise.resolve(buildFileApkMap(selectionId, file, info, src))
                }
            } catch (e: Throwable) {
                promise.reject("SHARE_COPY_FAILED", e.message ?: "检视 APK 失败", e)
            }
        }
    }

    @ReactMethod
    fun releaseSelection(selectionId: String, promise: Promise) {
        actionExecutor.execute {
            cleanupSelection(selectionId)
            promise.resolve(null)
        }
    }

    @ReactMethod
    fun checkAbiCompat(apkAbiScan: ReadableMap, deviceAbis: ReadableArray, promise: Promise) {
        try {
            val scan = parseAbiScan(apkAbiScan)
            val abis = ArrayList<String>()
            for (i in 0 until deviceAbis.size()) {
                val s = deviceAbis.getString(i)
                if (s != null) abis.add(s)
            }
            val result = AbiCompatChecker.check(scan, abis)
            promise.resolve(abiCompatToMap(result))
        } catch (e: Throwable) {
            promise.reject("UNKNOWN", e.message ?: "ABI 预检失败", e)
        }
    }

    // ───────────────────────────── 推装 ─────────────────────────────

    @ReactMethod
    fun startInstall(jobPayload: ReadableMap, promise: Promise) {
        if (!installInProgress.compareAndSet(false, true)) {
            promise.resolve(errorResultMap("INSTALL_IN_PROGRESS", "已有推送任务正在进行"))
            return
        }

        val selectionId = optString(jobPayload, "selectionId")
        if (selectionId.isNullOrBlank()) {
            installInProgress.set(false)
            promise.resolve(errorResultMap("PATH_INVALID", "缺少安装选择标识，请重新选择安装包"))
            return
        }
        val selection = selections[selectionId]
        if (selection == null) {
            installInProgress.set(false)
            promise.resolve(errorResultMap("PATH_INVALID", "安装选择已失效，请重新选择安装包"))
            return
        }

        val partsArray = if (jobPayload.hasKey("parts")) jobPayload.getArray("parts") else null
        if (partsArray == null || partsArray.size() == 0) {
            installInProgress.set(false)
            promise.resolve(errorResultMap("INVALID_APK", "没有可推送的安装包"))
            return
        }

        // 逐项校验路径所有权：installed 按包名重新解析比对；缓存文件必须属于本 selection 且经校验。
        val resolvedAllowed: Set<String>? = if (selection.source == "apps") {
            val resolved = resolveInstalledFiles(selection.packageName ?: "")
            if (resolved == null || resolved.isEmpty()) {
                installInProgress.set(false)
                promise.resolve(errorResultMap("PATH_INVALID", "无法解析应用的安装路径"))
                return
            }
            resolved.map { canonicalPath(it) }.toSet()
        } else {
            null
        }

        val files = ArrayList<File>()
        for (i in 0 until partsArray.size()) {
            val item = partsArray.getMap(i) ?: continue
            val path = if (item.hasKey("path")) item.getString("path") else null
            if (path.isNullOrBlank()) {
                installInProgress.set(false)
                promise.resolve(errorResultMap("PATH_INVALID", "安装包路径为空"))
                return
            }
            val file = File(path)
            val canon = canonicalPath(file)
            if (selection.source == "apps") {
                if (resolvedAllowed == null || canon !in resolvedAllowed) {
                    installInProgress.set(false)
                    promise.resolve(errorResultMap("PATH_INVALID", "安装包路径不在该应用的可安装路径内"))
                    return
                }
            } else {
                if (approvedCachePaths[canon] != selectionId) {
                    installInProgress.set(false)
                    promise.resolve(errorResultMap("PATH_INVALID", "安装包路径未被授权"))
                    return
                }
                if (selection.files.none { canonicalPath(it) == canon }) {
                    installInProgress.set(false)
                    promise.resolve(errorResultMap("PATH_INVALID", "安装包不属于本次选择"))
                    return
                }
            }
            if (!file.exists() || !file.isFile || !file.canRead()) {
                installInProgress.set(false)
                promise.resolve(errorResultMap("INVALID_APK", "安装包文件不存在或不可读"))
                return
            }
            files.add(file)
        }

        // 先校验连接状态，再启动前台服务，避免断连时白白拉起并被立刻停止。
        val conn = client
        if (conn == null || !conn.isConnected) {
            installInProgress.set(false)
            promise.resolve(errorResultMap("NOT_CONNECTED", "车机未连接"))
            return
        }

        val allowDowngrade = jobPayload.hasKey("allowDowngrade") && !jobPayload.isNull("allowDowngrade") && jobPayload.getBoolean("allowDowngrade")
        val allowFallback = !(jobPayload.hasKey("allowFallback") && !jobPayload.isNull("allowFallback")) || jobPayload.getBoolean("allowFallback")

        val jobId = optString(jobPayload, "jobId")?.takeIf { it.isNotBlank() } ?: UUID.randomUUID().toString()
        val job = InstallJob(jobId, selectionId)
        installJobs[jobId] = job
        activeInstallJobId = jobId
        AdbPushForegroundService.start(ctx, jobId, "车机应用推送", "正在准备推送…", 0, true) { id ->
            cancelInstallJob(id)
        }

        actionExecutor.execute {
            var resultMap: WritableMap
            try {
                val adbParts = files.mapIndexed { index, f ->
                    AdbApkPart(if (index == 0) "base" else "split$index", f, safeLength(f))
                }
                var installingEmitted = false
                val result = AdbInstaller.installApks(
                    client = conn,
                    parts = adbParts,
                    allowDowngrade = allowDowngrade,
                    allowFallback = allowFallback,
                    onProgress = { sent, total ->
                        if (!installingEmitted && total > 0 && sent >= total) {
                            installingEmitted = true
                            emitProgress(jobId, "installing", sent, total, null, force = true)
                        } else {
                            emitProgress(jobId, "pushing", sent, total, null, force = false)
                        }
                    },
                    isCancelled = { job.cancelled.get() || invalidated },
                )
                resultMap = when (result) {
                    is AdbInstallResult.Success -> {
                        emitProgress(jobId, "cleaning", 0, 0, "正在清理临时文件…", force = true)
                        cleanupSelection(selectionId)
                        Arguments.createMap().apply {
                            putString("kind", "success")
                            putString("rawOutput", result.rawOutput)
                        }
                    }
                    is AdbInstallResult.FallbackLaunched -> {
                        emitProgress(jobId, "fallback_launched", 0, 0, null, force = true)
                        emitProgress(jobId, "cleaning", 0, 0, "正在清理临时文件…", force = true)
                        cleanupSelection(selectionId)
                        Arguments.createMap().apply {
                            putString("kind", "fallback")
                            putString("remotePath", result.remotePath)
                        }
                    }
                    is AdbInstallResult.Failure -> {
                        // 先广播 cleaning 阶段（取消中仍保持 busy），再由唯一的终态结果发布。
                        emitProgress(jobId, "cleaning", 0, 0, "正在清理临时文件…", force = true)
                        if (result.errorCode == AdbErrorCode.CANCELLED) {
                            Arguments.createMap().apply { putString("kind", "cancelled") }
                        } else {
                            errorResultMap(result.errorCode.name, result.detail)
                        }
                    }
                }
            } catch (e: Throwable) {
                val code = if (job.cancelled.get()) AdbErrorCode.CANCELLED else AdbErrorClassifier.classifyThrowable(e)
                emitProgress(jobId, "cleaning", 0, 0, "正在清理临时文件…", force = true)
                resultMap = if (code == AdbErrorCode.CANCELLED) {
                    Arguments.createMap().apply { putString("kind", "cancelled") }
                } else {
                    errorResultMap(code.name, e.message)
                }
            } finally {
                // 失败/取消保留缓存与批准（支持按原有效来源重试）；成功已在上面清理。
                installJobs.remove(jobId)
                if (activeInstallJobId == jobId) activeInstallJobId = null
                installInProgress.set(false)
                AdbPushForegroundService.stop(jobId)
            }
            resolveSafe(promise, resultMap)
        }
    }

    @ReactMethod
    fun cancelInstall(jobId: String?, promise: Promise) {
        val target = jobId?.takeIf { it.isNotBlank() }
        if (target != null) cancelInstallJob(target)
        promise.resolve(null)
    }

    /** 取消某任务：置独立取消位并立即广播 cancelling 阶段（终态仍由 startInstall Promise 发布）。 */
    private fun cancelInstallJob(jobId: String) {
        val job = installJobs[jobId] ?: return
        job.cancelled.set(true)
        emitProgress(jobId, "cancelling", 0, 0, "正在取消…", force = true)
    }

    // ───────────────────────────── 选择所有权与清理 ─────────────────────────────

    /** 调用方须持有 selectionLock。同一 canonical 路径若已被不同 owner 占用则拒绝。 */
    private fun registerCacheFileLocked(canonPath: String, selectionId: String): Boolean {
        val owner = approvedCachePaths[canonPath]
        if (owner != null && owner != selectionId) return false
        approvedCachePaths[canonPath] = selectionId
        return true
    }

    private fun detachSelectionLocked(selectionId: String): List<File> {
        val selection = selections.remove(selectionId) ?: return emptyList()
        return selection.files.filter { approvedCachePaths.remove(canonicalPath(it), selectionId) }
    }

    private fun cleanupSelection(selectionId: String) {
        synchronized(selectionLock) {
            detachSelectionLocked(selectionId).forEach { deleteCacheFile(it) }
        }
    }

    private fun deleteCacheFile(file: File?) {
        if (file == null) return
        try {
            val cacheDir = adbCacheDir()
            if (cacheDir != null && file.canonicalFile.parentFile == cacheDir) file.delete()
        } catch (_: Exception) {
        }
    }

    private fun adbCacheDir(): File? = try {
        File(ctx.cacheDir, ApkFileInspector.CACHE_SUBDIR).canonicalFile
    } catch (_: Exception) {
        null
    }

    private fun isUnderAdbCache(file: File): Boolean {
        return try {
            file.canonicalFile.parentFile == adbCacheDir()
        } catch (_: Exception) {
            false
        }
    }

    private fun canonicalPath(file: File): String = try {
        file.canonicalPath
    } catch (_: Exception) {
        file.absolutePath
    }

    private fun safeLength(file: File): Long = try {
        if (file.isFile) file.length() else 0L
    } catch (_: Exception) {
        0L
    }

    private fun optString(map: ReadableMap, key: String): String? {
        if (!map.hasKey(key) || map.isNull(key)) return null
        return map.getString(key)
    }

    private fun resolveSafe(promise: Promise, value: WritableMap?) {
        runCatching { promise.resolve(value) }
    }

    private fun rejectSafe(promise: Promise, code: String, message: String?, cause: Throwable?) {
        runCatching { if (cause != null) promise.reject(code, message, cause) else promise.reject(code, message) }
    }

    // ───────────────────────────── 主机校验（IPv4/IPv6 严格） ─────────────────────────────

    private fun isValidIpv4(text: String): Boolean {
        val parts = text.split(".")
        if (parts.size != 4) return false
        for (p in parts) {
            if (!p.matches(Regex("^[0-9]{1,3}$"))) return false
            val v = p.toIntOrNull() ?: return false
            if (v < 0 || v > 255) return false
        }
        return true
    }

    /** 严格 IPv6；支持末尾 IPv4 嵌入（如 `::ffff:192.0.2.1`）。 */
    private fun isValidIpv6(text: String): Boolean {
        if (!text.contains(':')) return false
        if (text.any { it.isWhitespace() } || text.contains('[') || text.contains(']')) return false
        fun groupOk(g: String) = g.matches(Regex("^[0-9a-fA-F]{1,4}$"))

        // 归一化末尾 IPv4 嵌入为两组十六进制。
        var normalized = text
        val lastColon = text.lastIndexOf(':')
        val after = text.substring(lastColon + 1)
        if (after.contains('.')) {
            if (!isValidIpv4(after)) return false
            val o = after.split(".").map { it.toInt() }
            val g1 = ((o[0] shl 8) + o[1]).toString(16)
            val g2 = ((o[2] shl 8) + o[3]).toString(16)
            normalized = text.substring(0, lastColon + 1) + g1 + ":" + g2
        }

        val doubleIdx = normalized.indexOf("::")
        if (doubleIdx >= 0 && normalized.indexOf("::", doubleIdx + 2) >= 0) return false
        return if (doubleIdx >= 0) {
            val left = normalized.substring(0, doubleIdx)
            val right = normalized.substring(doubleIdx + 2)
            val leftGroups = if (left.isEmpty()) emptyList() else left.split(":")
            val rightGroups = if (right.isEmpty()) emptyList() else right.split(":")
            if (leftGroups.any { it.isEmpty() || !groupOk(it) }) return false
            if (rightGroups.any { it.isEmpty() || !groupOk(it) }) return false
            leftGroups.size + rightGroups.size <= 7
        } else {
            val groups = normalized.split(":")
            groups.size == 8 && groups.all { groupOk(it) }
        }
    }

    /** 主机名：总长 1..253，标签 1..63，仅字母数字连字符下划线，禁止空标签与首尾点。 */
    private fun isValidHostname(text: String): Boolean {
        if (text.isEmpty() || text.length > 253) return false
        if (text.startsWith(".") || text.endsWith(".")) return false
        if (text.contains("..")) return false
        return text.split(".").all { it.length in 1..63 && it.matches(Regex("^[A-Za-z0-9_-]+$")) }
    }

    private fun validateHost(host: String): String? {
        val text = host.trim()
        if (text.isEmpty()) return "IP 地址不能为空"
        if (text.any { it.isWhitespace() }) return "IP 地址不能包含空格"
        if (text.contains('[') || text.contains(']')) return "IP 地址格式不正确"
        if (text.matches(Regex("^[0-9.]+$"))) {
            return if (isValidIpv4(text)) null else "IPv4 地址不合法：每段应为 0~255"
        }
        if (text.contains(':')) return if (isValidIpv6(text)) null else "IPv6 地址不合法"
        return if (isValidHostname(text)) null else "主机地址不合法"
    }

    // ───────────────────────────── 序列化 ─────────────────────────────

    private fun deviceInfoToMap(info: AdbDeviceInfo): WritableMap = Arguments.createMap().apply {
        putString("model", info.model)
        putString("manufacturer", info.manufacturer)
        putString("androidRelease", info.androidRelease)
        putInt("sdkInt", info.sdkInt)
        putArray("abis", Arguments.createArray().apply { for (a in info.abis) pushString(a) })
    }

    private fun historyEntryToMap(entry: AdbDeviceHistoryEntry): WritableMap = Arguments.createMap().apply {
        putString("host", entry.host)
        putInt("port", entry.port)
        if (entry.alias != null) putString("alias", entry.alias) else putNull("alias")
        if (entry.lastModel != null) putString("lastModel", entry.lastModel) else putNull("lastModel")
        putArray("lastAbis", Arguments.createArray().apply { for (a in entry.lastAbis) pushString(a) })
        putDouble("lastConnectedAtMs", entry.lastConnectedAtMs.toDouble())
    }

    private fun installedAppToMap(app: InstalledAppInfo): WritableMap = Arguments.createMap().apply {
        putString("packageName", app.packageName)
        putString("label", app.label)
        if (app.versionName != null) putString("versionName", app.versionName) else putNull("versionName")
        putDouble("longVersionCode", app.longVersionCode.toDouble())
        putString("sourceDir", app.sourceDir)
        putArray("splitSourceDirs", Arguments.createArray().apply { for (s in app.splitSourceDirs) pushString(s) })
        putDouble("totalBytes", app.totalBytes.toDouble())
        putBoolean("isSplit", app.isSplit)
        if (app.abiScan != null) putMap("abiScan", abiScanToMap(app.abiScan)) else putNull("abiScan")
    }

    private fun abiScanToMap(scan: AbiScanResult): WritableMap = Arguments.createMap().apply {
        putArray("abis", Arguments.createArray().apply { for (a in scan.abis) pushString(a) })
        putBoolean("isPureJava", scan.isPureJava)
        putBoolean("complete", scan.complete)
        putInt("scannedFiles", scan.scannedFiles)
        putArray("failedFiles", Arguments.createArray().apply { for (f in scan.failedFiles) pushString(f) })
    }

    private fun parseAbiScan(map: ReadableMap): AbiScanResult {
        val abis = ArrayList<String>()
        if (map.hasKey("abis") && !map.isNull("abis")) {
            val arr = map.getArray("abis")
            if (arr != null) for (i in 0 until arr.size()) {
                val s = arr.getString(i)
                if (s != null) abis.add(s)
            }
        }
        val failed = ArrayList<String>()
        if (map.hasKey("failedFiles") && !map.isNull("failedFiles")) {
            val arr = map.getArray("failedFiles")
            if (arr != null) for (i in 0 until arr.size()) {
                val s = arr.getString(i)
                if (s != null) failed.add(s)
            }
        }
        val pure = map.hasKey("isPureJava") && !map.isNull("isPureJava") && map.getBoolean("isPureJava")
        val complete = map.hasKey("complete") && !map.isNull("complete") && map.getBoolean("complete")
        val scanned = if (map.hasKey("scannedFiles") && !map.isNull("scannedFiles")) map.getInt("scannedFiles") else 0
        return AbiScanResult(abis, pure, complete, scanned, failed)
    }

    private fun abiCompatToMap(result: AbiCompatResult): WritableMap = Arguments.createMap().apply {
        putString(
            "status",
            when (result.status) {
                com.logiconsole.xpcarinfo.net.apk.AbiCompatStatus.COMPATIBLE -> "compatible"
                com.logiconsole.xpcarinfo.net.apk.AbiCompatStatus.INCOMPATIBLE -> "incompatible"
                else -> "unknown"
            },
        )
        putArray("matchedAbis", Arguments.createArray().apply { for (a in result.matchedAbis) pushString(a) })
        putArray("apkAbis", Arguments.createArray().apply { for (a in result.apkAbis) pushString(a) })
        putArray("deviceAbis", Arguments.createArray().apply { for (a in result.deviceAbis) pushString(a) })
        putString("reason", result.reason)
    }

    private fun partsToArray(parts: List<AdbApkPart>): WritableArray {
        val arr = Arguments.createArray()
        for (p in parts) {
            arr.pushMap(Arguments.createMap().apply {
                putString("path", canonicalPath(p.file))
                putString("splitName", p.splitName)
                putDouble("sizeBytes", p.sizeBytes.toDouble())
            })
        }
        return arr
    }

    private fun buildFileApkMap(selectionId: String, file: File, info: ApkArchiveInfo, source: String): WritableMap {
        val part = Arguments.createMap().apply {
            putString("path", canonicalPath(file))
            putString("splitName", "base")
            putDouble("sizeBytes", safeLength(file).toDouble())
        }
        return Arguments.createMap().apply {
            putString("selectionId", selectionId)
            putString("source", source)
            putString("packageName", info.packageName)
            putString("label", info.label)
            putString("versionName", info.versionName)
            putDouble("sizeBytes", info.sizeBytes.toDouble())
            putString("filePath", canonicalPath(file))
            putArray("parts", Arguments.createArray().apply { pushMap(part) })
            putMap("abiScan", abiScanToMap(info.abiScan))
        }
    }

    private fun buildInstalledApkMap(
        selectionId: String,
        packageName: String,
        label: String?,
        versionName: String?,
        base: File,
        parts: List<AdbApkPart>,
        abiScan: AbiScanResult,
    ): WritableMap = Arguments.createMap().apply {
        putString("selectionId", selectionId)
        putString("source", "apps")
        putString("packageName", packageName)
        putString("label", label ?: packageName)
        putString("versionName", versionName)
        putDouble("sizeBytes", parts.sumOf { it.sizeBytes }.toDouble())
        putString("filePath", canonicalPath(base))
        putArray("parts", partsToArray(parts))
        putMap("abiScan", abiScanToMap(abiScan))
    }

    private fun shareSnapshotToMap(snapshot: AdbShareInbox.Snapshot): WritableMap = Arguments.createMap().apply {
        putString("shareId", snapshot.shareId)
        putDouble("shareSeq", snapshot.shareSeq.toDouble())
        putString("status", snapshot.status)
        var apkMap: WritableMap? = null
        if (snapshot.status == "ready" && snapshot.file != null && snapshot.info != null) {
            apkMap = buildFileApkMap("share:${snapshot.shareId}", snapshot.file, snapshot.info, "share")
        }
        if (apkMap != null) putMap("apk", apkMap) else putNull("apk")
        if (snapshot.errorCode != null) putString("errorCode", snapshot.errorCode) else putNull("errorCode")
        if (snapshot.errorDetail != null) putString("errorDetail", snapshot.errorDetail) else putNull("errorDetail")
    }

    private fun errorResultMap(code: String, detail: String?): WritableMap = Arguments.createMap().apply {
        putString("kind", "error")
        putString("errorCode", code)
        if (detail != null) putString("errorDetail", detail) else putNull("errorDetail")
    }

    private fun splitNameOf(file: File, index: Int): String {
        val name = file.nameWithoutExtension
        return if (name.isBlank()) "split$index" else name
    }

    companion object {
        @Volatile
        private var sharedHistoryStore: AdbDeviceHistoryStore? = null
    }
}
