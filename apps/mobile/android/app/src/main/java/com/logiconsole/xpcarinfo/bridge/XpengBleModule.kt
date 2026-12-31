package com.logiconsole.xpcarinfo.bridge

import android.Manifest
import android.annotation.SuppressLint
import android.bluetooth.*
import android.bluetooth.le.*
import android.content.ActivityNotFoundException
import android.content.BroadcastReceiver
import android.content.ClipData
import android.content.ClipboardManager
import android.content.ContentValues
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.net.Uri
import android.provider.Settings
import android.content.pm.PackageManager
import android.os.Build
import android.os.Environment
import android.os.Handler
import android.os.Looper
import android.os.PowerManager
import android.os.SystemClock
import android.provider.MediaStore
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyPermanentlyInvalidatedException
import android.security.keystore.KeyProperties
import androidx.core.content.FileProvider
import com.facebook.react.bridge.*
import com.facebook.react.modules.core.DeviceEventManagerModule
import com.facebook.react.modules.core.PermissionAwareActivity
import com.facebook.react.modules.core.PermissionListener
import com.logiconsole.xpcarinfo.BuildConfig
import java.io.File
import java.io.IOException
import java.security.KeyStore
import java.security.UnrecoverableKeyException
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale
import java.util.UUID
import java.util.concurrent.Executors
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey

@SuppressLint("MissingPermission")
class XpengBleModule(private val ctx: ReactApplicationContext) : ReactContextBaseJavaModule(ctx) {
    override fun getName() = "XpengBle"
    private val handler = Handler(Looper.getMainLooper())
    /**
     * AI agent 写帧的一次性允许标记去重集（防重复消费）。
     * human 写帧不参与；只有显式 `writeWithOrigin(..., "agent", allowance, ...)` 才校验。
     */
    private val consumedWriteAllowances: MutableSet<String> = java.util.Collections.synchronizedSet(HashSet())
    /**
     * 诊断日志导出/分享的 IO 线程。
     *
     * 日志文件最大 16 MB，在主线程复制会卡界面甚至 ANR。Promise 可以从工作线程
     * resolve/reject，所以只把「读写文件 + 起分享 Intent」放进来。
     */
    private val ioExecutor = Executors.newSingleThreadExecutor()
    /**
     * BLE 材料保险库的独立单线程执行器：不阻塞 JS/UI 主线程，也不与长耗时日志导出
     * 共用 `ioExecutor`，避免导出 16 MB 日志时把材料读写堵在队列后面。
     */
    private val vaultExecutor = Executors.newSingleThreadExecutor()
    private val bleVault by lazy {
        BleMaterialVault(
            File(ctx.filesDir, "ble_materials"),
            { bleVaultKey(forWrite = false) },
            { bleVaultKey(forWrite = true) },
            File(ctx.noBackupFilesDir, "ble_materials_pending.txt"),
        )
    }
    private val adapter get() = ctx.getSystemService(BluetoothManager::class.java)?.adapter
    // Defaults are the vehicle digital-key profile. A Bluetooth charging pile uses
    // a different service and characteristic set, so `connectProfile` overrides
    // these per connection instead of hard-coding one device class.
    private val vehicleServiceId = UUID.fromString("0000ed28-abab-406d-832d-7ad799b479f7")
    private val vehicleWriteId = UUID.fromString("0000ed28-abab-9c8c-2801-b1a015e46d6c")
    private val vehicleReadId = UUID.fromString("0000ed28-abab-9c8c-2802-d3df573ff530")
    private val cccdId = UUID.fromString("00002902-0000-1000-8000-00805f9b34fb")
    private data class Write(val bytes: ByteArray, val promise: Promise)
    private var permissionPromise: Promise? = null
    private var scanning: Promise? = null
    private var scanner: BluetoothLeScanner? = null
    private var scanDeadline: Runnable? = null
    private var scanTargetMac: String? = null
    private val devices = linkedMapOf<String, WritableMap>()
    /** 原生侧常驻计时器（重连/重鉴权），见 scheduleKeepAliveTimer。 */
    private data class KaTimer(val mac: String, val reauth: Boolean, val runnable: Runnable)
    private val kaTimers = mutableListOf<KaTimer>()

    /**
     * 明细日志总闸（默认 false）：gatt / auth / msgid 三类明细行只有它为 true 时才落。
     * 由 JS 按车辆开关通过 [setDiagnosticsVerbose] 设置；`@Volatile` 保证导出线程能读到最新值。
     */
    @Volatile private var diagnosticsVerbose = false

    /** msgId 观察表（去重 + 频次）：`msgId → count` 与已知集合，导出时汇总，绝不逐包写。 */
    private val msgIdLock = Any()
    private val msgIdCounts = HashMap<Int, Int>()
    private val msgIdSeen = HashSet<Int>()

    /**
     * 原生 BLE 明细环（容量 32）：只收 gatt / auth / msgid 三类已脱敏行，
     * 供 JS 在 BLE 动作收尾时经 `recentBleDiag` 拉取。`rx/tx` 帧行绝不入环。
     */
    private val bleDiagRing = BleDiagRing()

    /**
     * 抑制条件（WiFi / 坐标）的复查计时器。
     *
     * 抑制必须在扫描之前判定，否则人待在抑制区里也要白跑判距；但抑制条件会自己变化
     * （走出 WiFi 覆盖、离开那个地点），而后台 JS 定时器不可靠，所以由原生按固定间隔
     * 通知 JS 重新判定一次，命中就继续不扫，不命中才把扫描拉起来。
     */
    private var suppressionTimer: Runnable? = null

    /**
     * 连接态 RSSI 探针的常驻计时（见 startLinkRssiProbe）。
     *
     * 与判距扫描一样必须在原生侧计时：Doze 下 RN 的 `setTimeout` 一次都不触发，
     * 采样节奏乱掉就无法与广播采样逐点对齐。
     */
    private var linkRssiProbeMac: String? = null
    private var linkRssiProbeTick: Runnable? = null

    /**
     * 一条 GATT 链路的全部状态。
     *
     * 这些字段 2026-11-13 之前是模块级单例，于是同一时刻只允许一条链路：车辆数字钥匙的
     * 常驻连接是登录后的默认状态，充电桩弹窗的 `connectProfile` 必然拿到 `E_BUSY`。
     * 车与桩是两台独立外设，手机侧也没有「只能连一台」的限制，限制纯粹来自那份单例状态。
     */
    private inner class Link(val mac: String) {        var gatt: BluetoothGatt? = null
        var writer: BluetoothGattCharacteristic? = null
        var ccDescriptor: BluetoothGattDescriptor? = null
        var cccdValue: ByteArray? = null
        var pendingWriteHandle: Int? = null
        var pendingReadHandle: Int? = null
        var connecting: Promise? = null
        var deadline: Runnable? = null
        /** gatt 明细行所需快照：服务/特征 UUID 列表、实际协商 MTU、CCCD 期望类型。 */
        var servicesSummary: String = "-"
        var negotiatedMtu: Int = -1
        /** 链路代次/阶段/建立时刻：日志里只写代号，绝不写 MAC/VIN。 */
        var generation: Long = 0L
        /** JS 连接代次：事件/定向释放按此过滤，旧代次绝不误关新连接。 */
        var clientGeneration: Long = 0L
        var phase: String = "idle"
        var openedAtMs: Long = 0L
        fun stamp(): String = "gen=$generation phase=$phase t=+" + (SystemClock.elapsedRealtime() - openedAtMs) + "ms"
        val mtuNegotiator = BleMtuNegotiator()
        var mtuTimeout: Runnable? = null
        var cccdKind: String = "-"
        /**
         * 133 之后的延迟重连。必须可取消：close() 之后它若照旧执行，会建出一条
         * `connecting == null` 的链路，CCCD 永远不写、deadline 也没人重新 arm，
         * 于是这条 gatt 再也不会被关闭——槽位永久泄漏。
         */
        var retry: Runnable? = null
        var serviceId = vehicleServiceId
        var writeId = vehicleWriteId
        var readId = vehicleReadId
        /**
         * 三代 V3 实验链路（Issue #22）：允许无预设 profile 自发现，匹配失败时把真实
         * GATT 拓扑回传 JS 后立即 close() 回退云端（绝不盲假定 ED28）。
         */
        var v3Discover = false
        /**
         * 这条链路是否是车辆数字钥匙 GATT 链路。充电桩用 `connectProfile` 显式 profile
         * 建链，收到的字节不是车辆 10B 定长记录，不能在 `incoming` 里交给 observeIncoming
         * 按 auth/msgid 解析（否则会把充电桩字节误当 car_n/0x0800 污染观测）。
         */
        var vehicleDigitalKey = true
        var attemptsLeft = 0
        val writes = ArrayDeque<Write>()
        var writing = false

        fun clearDeadline() { deadline?.let { handler.removeCallbacks(it) }; deadline = null }
        fun armDeadline(timeoutMs: Long = 10000) {
            clearDeadline()
            deadline = Runnable { close("BLE operation timeout") }.also { handler.postDelayed(it, timeoutMs) }
        }

        fun clearMtuTimeout() {
            mtuTimeout?.let { handler.removeCallbacks(it) }
            mtuTimeout = null
        }

        /** 关闭/断连/重试：清掉 MTU 缓存、代次与该代次的有界兜底定时器。 */
        fun resetMtuState() {
            clearMtuTimeout()
            mtuNegotiator.invalidate()
            negotiatedMtu = -1
        }

        /** 每次新建 connectGatt 前调用，开启新的 MTU 协商代次。 */
        fun beginMtuAttempt() {
            clearMtuTimeout()
            negotiatedMtu = -1
            mtuNegotiator.beginAttempt()
        }

        /** CCCD 写入只由已就绪的服务发现/MTU 推进路径进入，早到 MTU 回调绝不走到这里。 */
        fun submitCccd(g: BluetoothGatt) {
            val desc = ccDescriptor; val value = cccdValue
            if (desc == null || value == null) { close("CCCD state missing"); return }
            val started = try {
                if (Build.VERSION.SDK_INT >= 33) g.writeDescriptor(desc, value) == BluetoothStatusCodes.SUCCESS else {
                    desc.setValue(value)
                    @Suppress("DEPRECATION") g.writeDescriptor(desc)
                }
            } catch (e: SecurityException) {
                XpengLog.log("ble", "cccd write blocked reason=security_exception")
                close("BLE permission denied")
                return
            } catch (e: Exception) {
                XpengLog.log("ble", "cccd write failed reason=${e.javaClass.simpleName}")
                close("CCCD write failed")
                return
            }
            if (!started) close("CCCD write failed to start")
        }

        /** 权限缺失/被撤时安全收尾，绝不让 SecurityException 冒到主线程。 */
        fun setNotificationSafe(g: BluetoothGatt, rd: BluetoothGattCharacteristic): Boolean {
            return try {
                g.setCharacteristicNotification(rd, true)
            } catch (e: SecurityException) {
                XpengLog.log("ble", "notification registration blocked reason=security_exception")
                close("BLE permission denied")
                false
            } catch (e: Exception) {
                XpengLog.log("ble", "notification registration failed reason=${e.javaClass.simpleName}")
                close("Notification registration failed")
                false
            }
        }

        /**
         * 服务发现且 CCCD 状态就绪后的唯一 MTU 推进入口（V2/V3 共用）。
         *
         * 早到且已达标的 MTU 直接复用跳过 requestMtu；否则正常请求目标 MTU，并挂
         * 有界短兜底定时器。requestMtu 直接返回 false / 抛异常时：有缓存有效 MTU
         * 就复用缓存继续写 CCCD，无缓存才按原失败链路关闭。
         */
        fun beginMtuNegotiation(g: BluetoothGatt) {
            val decision = mtuNegotiator.onServicesReady()
            when (decision.kind) {
                BleMtuNegotiator.Kind.SKIP_REQUEST -> {
                    negotiatedMtu = decision.mtu
                    XpengLog.log("ble", "mtu reuse cached mtu=${decision.mtu} target=${mtuNegotiator.targetMtu} action=skip-request")
                    submitCccd(g)
                }
                BleMtuNegotiator.Kind.REQUEST -> {
                    val target = decision.mtu
                    val outcome = BleMtuRequestFlow.run(mtuNegotiator) { g.requestMtu(target) }
                    when (outcome.kind) {
                        BleMtuNegotiator.Kind.REQUEST_STARTED -> {
                            // 只有缓存达到协议最低门槛才启用 1s 短兜底；无缓存保持原超时语义。
                            if (outcome.shortFallback) armMtuTimeout(g)
                        }
                        BleMtuNegotiator.Kind.FALLBACK -> {
                            clearMtuTimeout()
                            negotiatedMtu = outcome.mtu
                            XpengLog.log("ble", "mtu request failed reason=${outcome.failureLabel} fallback=cached mtu=${outcome.mtu} target=${mtuNegotiator.targetMtu} action=advance-cccd")
                            submitCccd(g)
                        }
                        BleMtuNegotiator.Kind.SECURITY_ABORT -> {
                            clearMtuTimeout()
                            XpengLog.log("ble", "mtu request failed reason=security_exception fallback=none action=close")
                            close(outcome.closeReason ?: "BLE permission denied")
                        }
                        BleMtuNegotiator.Kind.FAILED -> {
                            clearMtuTimeout()
                            XpengLog.log("ble", "mtu request failed reason=${outcome.failureLabel} fallback=none detail=${outcome.closeReason}")
                            close(outcome.closeReason ?: "MTU request failed")
                        }
                        else -> XpengLog.log("ble", "mtu request ignored kind=${outcome.kind}")
                    }
                }
                else -> XpengLog.log("ble", "mtu ignore services-ready kind=${decision.kind}")
            }
        }

        /** 有界短兜底：只等这一代 requestMtu 的第二次回调，到点无回调时复用缓存 MTU 或失败。 */
        fun armMtuTimeout(g: BluetoothGatt) {
            clearMtuTimeout()
            val epoch = mtuNegotiator.epoch
            val task = Runnable {
                mtuTimeout = null
                if (g !== gatt || connecting == null) return@Runnable
                if (epoch != mtuNegotiator.epoch) {
                    XpengLog.log("ble", "mtu timeout stale ignored")
                    return@Runnable
                }
                val decision = mtuNegotiator.onTimeout(epoch)
                when (decision.kind) {
                    BleMtuNegotiator.Kind.FALLBACK -> {
                        negotiatedMtu = decision.mtu
                        XpengLog.log("ble", "mtu request timeout fallback=cached mtu=${decision.mtu} target=${mtuNegotiator.targetMtu} action=advance-cccd")
                        submitCccd(g)
                    }
                    BleMtuNegotiator.Kind.FAILED -> {
                        XpengLog.log("ble", "mtu request timeout fallback=none")
                        close(decision.reason)
                    }
                    else -> XpengLog.log("ble", "mtu timeout ignored kind=${decision.kind}")
                }
            }
            mtuTimeout = task
            handler.postDelayed(task, MTU_REQUEST_TIMEOUT_MS)
        }

        /**
         * 读一次连接态 RSSI（探针，用于判定「保持连接时能否据此判距」）。
         *
         * 为什么要单独探：车端在已有 GATT 连接时不广播（2026-11-12 实测），所以
         * 「常驻连接」与「广播扫描判距」互斥。若连接态 RSSI 可用，就能在保持连接
         * 的同时判距，从而绕开扫描与建连争用控制器（吃 133）那条路。
         * 回调是异步的，结果经 `xpeng-ble-link-rssi` 上报。
         */
        fun readRssi() {
            val g = gatt ?: run {
                emit("xpeng-ble-link-rssi", Arguments.createMap().apply {
                    putString("mac", mac); putNull("rssi"); putString("error", "no-gatt")
                    putDouble("generation", clientGeneration.toDouble())
                })
                return
            }
            val started = try { g.readRemoteRssi() } catch (e: Exception) {
                XpengLog.log("ble", "readRemoteRssi threw: ${e.message}")
                false
            }
            if (!started) emit("xpeng-ble-link-rssi", Arguments.createMap().apply {
                putString("mac", mac); putNull("rssi"); putString("error", "not-started")
                putDouble("generation", clientGeneration.toDouble())
            })
        }

        fun close(reason: String) {
            phase = "closed"
            if (diagnosticsVerbose) logBleDiag("gatt link ${stamp()} event=close")
            XpengLog.log("ble", "close mac=${LogScrubber.macHash(mac)} reason=$reason")
            clearDeadline()
            resetMtuState()
            retry?.let { handler.removeCallbacks(it) }; retry = null
            val old = gatt
            gatt = null; writer = null; ccDescriptor = null; cccdValue = null
            pendingWriteHandle = null; pendingReadHandle = null
            serviceId = vehicleServiceId; writeId = vehicleWriteId; readId = vehicleReadId
            attemptsLeft = 0
            connecting?.reject("E_CONNECTION", reason); connecting = null
            while (writes.isNotEmpty()) writes.removeFirst().promise.reject("E_WRITE", reason)
            writing = false
            if (old != null) {
                BleSafeRelease.release(
                    disconnect = { old.disconnect() },
                    close = { old.close() },
                    onError = { stage, error ->
                        XpengLog.log("ble", "close release $stage failed reason=${error.javaClass.simpleName}")
                    },
                )
            }
            // 只移除仍属于本实例的映射：旧实例迟到 close 绝不能从 map 抹掉新代次链路。
            if (links[mac] === this) links.remove(mac)
            // 只有真的持有过链路才上报：建连第一步就失败时没有对端可断。
            if (old != null) emit("xpeng-ble-disconnect", Arguments.createMap().apply {
                putString("mac", mac); putString("reason", reason)
                putDouble("generation", clientGeneration.toDouble())
            })
        }

        /**
         * On a 133 during establishment, retry with a direct connect.
         *
         * Status 133 happens intermittently on the first attempt (the official app hits
         * it too). We retry with auto:false rather than auto:true because a background
         * (auto:true) connect does not reliably deliver onClientConnectionState on this
         * stack — every successful self-client connect here used auto:false. A short
         * delay lets the controller settle before the next attempt.
         */
        fun retryOnEstablishFailure(reason: String): Boolean {
            if (attemptsLeft <= 0) return false
            attemptsLeft -= 1
            resetMtuState()
            val old = gatt
            gatt = null; writer = null; ccDescriptor = null; cccdValue = null
            if (old != null) {
                BleSafeRelease.release(
                    disconnect = { old.disconnect() },
                    close = { old.close() },
                    onError = { stage, error ->
                        XpengLog.log("ble", "retry release $stage failed reason=${error.javaClass.simpleName}")
                    },
                )
            }
            val runnable = Runnable {
                retry = null
                try {
                    beginMtuAttempt()
                    gatt = adapter!!.getRemoteDevice(mac).connectGatt(ctx, false, callback, BluetoothDevice.TRANSPORT_LE)
                } catch (e: Exception) {
                    close(e.message ?: "Connect retry failed")
                }
            }
            retry = runnable
            handler.postDelayed(runnable, 200)
            return true
        }

        fun drain() {
            if (writing || writes.isEmpty()) return
            val g = gatt ?: return; val wr = writer ?: return
            writing = true; armDeadline()
            val bytes = writes.first().bytes
            val started = if (Build.VERSION.SDK_INT >= 33)
                g.writeCharacteristic(wr, bytes, BluetoothGattCharacteristic.WRITE_TYPE_DEFAULT) == BluetoothStatusCodes.SUCCESS
            else {
                wr.setValue(bytes)
                wr.writeType = BluetoothGattCharacteristic.WRITE_TYPE_DEFAULT
                @Suppress("DEPRECATION") g.writeCharacteristic(wr)
            }
            if (!started) close("Characteristic write failed to start")
            else if (diagnosticsVerbose && vehicleDigitalKey) observeAuthWrite(bytes)
        }

        /**
         * Locate characteristics by attribute handle when a UUID is not known.
         *
         * On Android `instanceId` is the attribute handle. The pile's write handle is
         * `0x0006` and its notify handle `0x0003`, both confirmed by captured HCI, so a
         * profile can be addressed without ever learning the 128-bit UUIDs.
         */
        fun resolveByHandle(g: BluetoothGatt): HandleMatch {
            val wh = pendingWriteHandle
            val rh = pendingReadHandle
            if (wh == null && rh == null) return HandleMatch(null, null, null)
            var svc: BluetoothGattService? = null
            var write: BluetoothGattCharacteristic? = null
            var read: BluetoothGattCharacteristic? = null
            for (s in g.services) for (c in s.characteristics) {
                if (wh != null && c.instanceId == wh) { write = c; svc = s }
                if (rh != null && c.instanceId == rh) { read = c; if (svc == null) svc = s }
            }
            return HandleMatch(svc, write, read)
        }

        val callback = object : BluetoothGattCallback() {
            override fun onConnectionStateChange(g: BluetoothGatt, status: Int, state: Int) { handler.post {
                if (g !== gatt) return@post
                // 建连结果必须落盘：排查「为什么没连上」时，status 与 state 是唯一的一手事实。
                if (state == BluetoothProfile.STATE_CONNECTED) phase = "services"
                else if (state == BluetoothProfile.STATE_DISCONNECTED) phase = "disconnected"
                if (diagnosticsVerbose) logBleDiag("gatt link ${stamp()} event=conn state=$state status=$status")
                XpengLog.log("ble", "conn state=$state status=$status mac=${LogScrubber.macHash(g.device.address)}")
                if (status != BluetoothGatt.GATT_SUCCESS || state == BluetoothProfile.STATE_DISCONNECTED) {
                    if (status == 133 && retryOnEstablishFailure("GATT disconnected: $status")) return@post
                    close("GATT disconnected: $status")
                }
                else if (state == BluetoothProfile.STATE_CONNECTED) {
                    try {
                        if (!g.discoverServices()) close("Service discovery failed to start")
                    } catch (e: SecurityException) {
                        XpengLog.log("ble", "service discovery blocked reason=security_exception")
                        close("BLE permission denied")
                    } catch (e: Exception) {
                        XpengLog.log("ble", "service discovery failed reason=${e.javaClass.simpleName}")
                        close("Service discovery failed to start")
                    }
                }
            } }
            override fun onServicesDiscovered(g: BluetoothGatt, status: Int) { handler.post {
                if (g !== gatt) return@post
                phase = if (status == BluetoothGatt.GATT_SUCCESS) "mtu" else "failed"
                if (diagnosticsVerbose) logBleDiag("gatt link ${stamp()} event=services status=$status")
                XpengLog.log("ble", "services discovered status=$status")
                if (status != BluetoothGatt.GATT_SUCCESS) { close("Service discovery failed: $status"); return@post }
                if (v3Discover) { onV3ServicesDiscovered(g); return@post }
                val byHandle = resolveByHandle(g)
                val service = byHandle.service ?: g.getService(serviceId)
                val rd = byHandle.read ?: service?.getCharacteristic(readId)
                val wr = byHandle.write ?: service?.getCharacteristic(writeId)
                // When resolved by handle the profile UUIDs are unknown; adopt the real
                // characteristic UUIDs so the notification filter in `incoming` matches.
                if (rd != null) readId = rd.uuid
                if (wr != null) writeId = wr.uuid
                writer = wr
                val desc = rd?.getDescriptor(cccdId)
                if (rd == null || wr == null || desc == null) {
                    close("GATT profile not found (service=$serviceId write=$writeId read=$readId handles=${pendingWriteHandle}/${pendingReadHandle})")
                    return@post
                }
                if (!setNotificationSafe(g, rd)) {
                    if (gatt === g) close("Notification registration failed")
                    return@post
                }
                // gatt 明细行快照：服务/特征 UUID 列表 + CCCD 期望类型（成功与否在 onDescriptorWrite 定）。
                servicesSummary = describeGatt(g)
                cccdKind = if (rd.properties and BluetoothGattCharacteristic.PROPERTY_INDICATE != 0) "indicate" else "notify"
                // Official HCI: requestMtu(160) -> 247, then CCCD 0x0200 (indicate).
                // The car packs the three 0x0082 verify fragments into one 30-byte
                // indication, which the default 23-byte MTU cannot carry.
                ccDescriptor = desc
                cccdValue = if (rd.properties and BluetoothGattCharacteristic.PROPERTY_INDICATE != 0)
                    BluetoothGattDescriptor.ENABLE_INDICATION_VALUE else BluetoothGattDescriptor.ENABLE_NOTIFICATION_VALUE
                beginMtuNegotiation(g)
            } }
            override fun onMtuChanged(g: BluetoothGatt, mtu: Int, status: Int) { handler.post {
                if (g !== gatt) return@post
                if (connecting == null) {
                    XpengLog.log("ble", "mtu duplicate ignored mtu=$mtu status=$status phase=settled")
                    return@post
                }
                val decision = mtuNegotiator.onMtuChanged(status, mtu)
                when (decision.kind) {
                    BleMtuNegotiator.Kind.CACHED_EARLY -> {
                        // 服务发现前的早到有效 MTU：只缓存，绝不因 CCCD 未就绪关闭。
                        negotiatedMtu = decision.mtu
                        XpengLog.log("ble", "mtu early cached mtu=${decision.mtu} target=${mtuNegotiator.targetMtu} min=${mtuNegotiator.minUsableMtu}")
                    }
                    BleMtuNegotiator.Kind.IGNORED_EARLY -> {
                        XpengLog.log("ble", "mtu early ignored status=$status mtu=$mtu reason=invalid-or-failed")
                    }
                    BleMtuNegotiator.Kind.CALLBACK -> {
                        clearMtuTimeout()
                        // 取实际协商后的 MTU（不是请求值 160）：真正能承载多少字节以回调为准。
                        negotiatedMtu = decision.mtu
                        XpengLog.log("ble", "mtu request callback mtu=${decision.mtu}")
                        submitCccd(g)
                    }
                    BleMtuNegotiator.Kind.FALLBACK -> {
                        clearMtuTimeout()
                        negotiatedMtu = decision.mtu
                        XpengLog.log("ble", "mtu request failed reason=${decision.reason} fallback=cached mtu=${decision.mtu} action=advance-cccd")
                        submitCccd(g)
                    }
                    BleMtuNegotiator.Kind.FAILED -> {
                        clearMtuTimeout()
                        XpengLog.log("ble", "mtu request failed reason=${decision.reason} fallback=none")
                        close(decision.reason)
                    }
                    BleMtuNegotiator.Kind.IGNORE_DUPLICATE, BleMtuNegotiator.Kind.IGNORE_STALE -> {
                        XpengLog.log("ble", "mtu duplicate ignored mtu=$mtu status=$status phase=${mtuNegotiator.phase.name.lowercase()}")
                    }
                    else -> {
                        XpengLog.log("ble", "mtu ignored mtu=$mtu status=$status kind=${decision.kind}")
                    }
                }
            } }
            override fun onDescriptorWrite(g: BluetoothGatt, descriptor: BluetoothGattDescriptor, status: Int) { handler.post {
                if (g !== gatt || connecting == null) return@post
                if (descriptor != ccDescriptor && descriptor.uuid != cccdId) return@post
                if (diagnosticsVerbose || v3Discover) {
                    val ok = status == BluetoothGatt.GATT_SUCCESS
                    logBleDiag("gatt services=$servicesSummary mtu=$negotiatedMtu cccd=${if (ok) cccdKind else "fail"}")
                    if (diagnosticsVerbose) {
                        phase = if (ok) "ready" else "failed"
                        logBleDiag("gatt link ${stamp()} event=cccd ok=$ok")
                    }
                }
                if (status != BluetoothGatt.GATT_SUCCESS) close("CCCD write failed: $status") else {
                    clearDeadline(); val p = connecting; connecting = null
                    if (v3Discover) p?.resolve(buildV3Result(g, matched = true)) else p?.resolve(null)
                }
            } }
            override fun onCharacteristicWrite(g: BluetoothGatt, characteristic: BluetoothGattCharacteristic, status: Int) { handler.post {
                if (g !== gatt || characteristic.uuid != writeId || !writing) return@post
                clearDeadline()
                if (status != BluetoothGatt.GATT_SUCCESS) { close("GATT write failed: $status"); return@post }
                writes.removeFirst().promise.resolve(null); writing = false; drain()
            } }
            @Deprecated("Legacy Android callback")
            override fun onCharacteristicChanged(g: BluetoothGatt, characteristic: BluetoothGattCharacteristic) {
                if (Build.VERSION.SDK_INT < 33) incoming(g, characteristic.uuid, characteristic.value.copyOf())
            }
            override fun onCharacteristicChanged(g: BluetoothGatt, characteristic: BluetoothGattCharacteristic, value: ByteArray) {
                incoming(g, characteristic.uuid, value.copyOf())
            }

            /**
             * 连接态 RSSI 的回调（探针）。`status != GATT_SUCCESS` 时 rssi 无意义，
             * 必须报 null 而不是 0——0 会被判距逻辑当成"贴脸"，比不报还危险。
             */
            override fun onReadRemoteRssi(g: BluetoothGatt, rssi: Int, status: Int) { handler.post {
                val ok = status == BluetoothGatt.GATT_SUCCESS
                // 同时落文件：真机对照采样要不接电脑也能事后取（`adb pull` 或界面导出）。
                // 记「读到的值」本身，不在这里做任何滤波或判定。
                XpengLog.log("probe", "link-rssi mac=${LogScrubber.macHash(g.device.address)} " +
                    (if (ok) "rssi=$rssi" else "status=$status"))
                emit("xpeng-ble-link-rssi", Arguments.createMap().apply {
                    putString("mac", g.device.address)
                    if (ok) putInt("rssi", rssi) else putNull("rssi")
                    if (!ok) putInt("status", status)
                    putDouble("generation", clientGeneration.toDouble())
                })
            } }
        }

        /**
         * 三代 V3 服务发现：复用既有 UUID 无关 GATT 栈。
         *
         * - 预设特征（显式 profile 或 ED28 默认）匹配成功 → 继续通知/MTU/CCCD 订阅；
         * - 匹配失败 → 把真实 Service/Char UUID + properties + negotiatedMtu + cccd 落
         *   原生明细环（`gatt …` 行）并回传 JS，随后立即 close() 断开回退云端。
         */
        private fun onV3ServicesDiscovered(g: BluetoothGatt) {
            val byHandle = resolveByHandle(g)
            val service = byHandle.service ?: g.getService(serviceId)
            val rd = byHandle.read ?: service?.getCharacteristic(readId)
            val wr = byHandle.write ?: service?.getCharacteristic(writeId)
            val desc = rd?.getDescriptor(cccdId)
            servicesSummary = describeGatt(g)
            if (rd == null || wr == null || desc == null) {
                cccdKind = "-"
                logBleDiag("gatt services=$servicesSummary mtu=$negotiatedMtu cccd=$cccdKind")
                if (diagnosticsVerbose) logBleDiag("gatt link ${stamp()} event=gatt matched=false")
                val result = buildV3Result(g, matched = false)
                clearDeadline()
                val pending = connecting
                connecting = null
                pending?.resolve(result)
                close("V3 topology recorded (preset not found)")
                return
            }
            readId = rd.uuid
            writeId = wr.uuid
            writer = wr
            if (!setNotificationSafe(g, rd)) {
                if (gatt === g) close("Notification registration failed")
                return
            }
            cccdKind = if (rd.properties and BluetoothGattCharacteristic.PROPERTY_INDICATE != 0) "indicate" else "notify"
            ccDescriptor = desc
            cccdValue = if (rd.properties and BluetoothGattCharacteristic.PROPERTY_INDICATE != 0)
                BluetoothGattDescriptor.ENABLE_INDICATION_VALUE else BluetoothGattDescriptor.ENABLE_NOTIFICATION_VALUE
            beginMtuNegotiation(g)
        }

        /** 把当前 GATT 拓扑与协商参数打包回 JS（`matched` 标明是否命中预设 profile）。 */
        private fun buildV3Result(g: BluetoothGatt, matched: Boolean): WritableMap {
            val raw = readRawTopology(g)
            val topology = BleV3Bridge.buildTopology(raw, negotiatedMtu, cccdKind)
            return Arguments.createMap().apply {
                putBoolean("matched", matched)
                putMap("topology", v3TopologyToMap(topology))
            }
        }

        fun incoming(g: BluetoothGatt, uuid: UUID, value: ByteArray) { handler.post {
            if (g !== gatt || uuid != readId) return@post
            // 原始帧不进日志：一帧 20~30 B 的十六进制既没人看得懂，又是蓝牙明文。只留方向与长度。
                XpengLog.log("ble", "rx ${value.size}B [redacted]")
            // 明细行：握手 auth 阶段观察 + msgId 去重频次（绝不逐包写，见 observeIncoming）。
            // 仅限车辆数字钥匙链路：充电桩 connectProfile 的字节不是车辆 10B 定长记录，
            // 交给 observeIncoming 会被误解析成 car_n / 0x0800，污染 auth/msgid 观测。
            if (diagnosticsVerbose) {
                XpengLog.log(
                    "ble",
                    "link ${stamp()} event=rx frame=${BleFrameLabels.label(value, vehicleDigitalKey)} len=${value.size} accepted=true reason=delivered",
                )
            }
            if (diagnosticsVerbose && vehicleDigitalKey) observeIncoming(value)
            emit("xpeng-ble-data", Arguments.createMap().apply {
                putString("mac", g.device.address); putString("hex", value.joinToString("") { "%02x".format(it.toInt() and 255) })
                putDouble("generation", clientGeneration.toDouble())
            })
        } }
    }

    private class HandleMatch(
        val service: BluetoothGattService?,
        val write: BluetoothGattCharacteristic?,
        val read: BluetoothGattCharacteristic?,
    )

    /** 按 MAC 索引的活跃链路；同一 MAC 不允许并发两条，不同 MAC 互不阻塞。 */
    private val links = linkedMapOf<String, Link>()
    /** 原生链路代次：仅用于脱敏诊断，不参与业务判断。 */
    private var linkGeneration = 0L

    /**
     * 后台判距用的常驻扫描。它的计时也必须在原生侧：息屏进 Doze 后 RN 的
     * setTimeout 一次都不触发（实测被踢后数分钟零重连），扫描节奏若交给 JS 就会停摆。
     */
    private var proximityMac: String? = null
    private var proximityRssi = 0
    private var proximityRounds = 0
    private var proximityAllResults = 0
    /** 上一轮窗口内收到的原始广播数（区分"扫到但轮内结果数为 0"与"整轮没递送"）。 */
    private var proximityWindowResults = 0
    /** 低频扫描命中摘要（20 轮汇总）：只留计数/RSSI 区间，绝不留设备地址。 */
    private var proximitySummaryRounds = 0
    private var proximitySummaryHits = 0
    private var proximitySummaryRssiMin: Int? = null
    private var proximitySummaryRssiMax: Int? = null
    private val proximityCallback = object : ScanCallback() {
        override fun onScanResult(type: Int, result: ScanResult) { handler.post {
            if (proximityMac == null) return@post
            proximityAllResults += 1
            proximityWindowResults += 1
            if (!result.device.address.equals(proximityMac, ignoreCase = true)) return@post
            // 同一轮里保留最强的一次：车在移动/遮挡变化时 RSSI 抖动大，取最强比取最后一条稳。
            if (result.rssi > proximityRssi) proximityRssi = result.rssi
        } }
        // 扫描失败要主动上报：否则服务静默空转，用户会以为功能开着却从不触发。
        // 但"重启换窗口"那一瞬的失败是预期内的（停旧启新之间的竞态），此时只能记一行，
        // 否则一次刷新抖动就会把整个判距扫描拆掉，反而更糟。
        override fun onScanFailed(code: Int) { handler.post {
            // 已停止的扫描迟到的失败回调直接丢掉：否则一次失败会重复上报（事件风暴）。
            if (proximityMac == null) return@post
            if (refreshingProximity) {
                // 停旧启新之间的瞬时失败属预期（部分栈对即时重启会报注册失败）。
                // 此时新扫描还没开始，不能据此拆掉整个判距。
                XpengLog.log("ble", "scan refresh transient failure: code=$code (kept)")
                return@post
            }
            reportProximityFailure(code, "scan")
        } }
    }
    private var scanner2: BluetoothLeScanner? = null
    private var proximityTick: Runnable? = null
    /** 定期重启扫描的计时器（对付系统把长跑扫描挂起，见 scheduleProximityRefresh）。 */
    private var proximityRefresh: Runnable? = null
    /** 正在做"重启扫描换活跃窗口"的瞬间：此时 onScanFailed 属预期抖动，不能拆扫描。 */
    private var refreshingProximity = false
    /**
     * 扫描会话序号：每次 stop/start 自增。150 ms 重启间隙里的 Runnable 必须记住自己
     * 属于哪一轮；期间扫描被停/换 MAC/重新启动时，旧 Runnable 绝不能再次 startScan。
     */
    private var proximityScanSession = 0
    /** 150 ms 重启间隙的待执行 Runnable，供 stopProximityLoop/invalidate 取消。 */
    private var refreshGapRunnable: Runnable? = null

    private fun permissions() = if (Build.VERSION.SDK_INT >= 31)
        arrayOf(Manifest.permission.BLUETOOTH_SCAN, Manifest.permission.BLUETOOTH_CONNECT)
    else arrayOf(Manifest.permission.ACCESS_FINE_LOCATION)
    private fun missing() = permissions().filter { ctx.checkSelfPermission(it) != PackageManager.PERMISSION_GRANTED }
    private fun status(): WritableMap = Arguments.createMap().apply {
        putBoolean("supported", adapter != null)
        putBoolean("granted", missing().isEmpty())
        putBoolean("bluetoothEnabled", missing().isEmpty() && adapter?.isEnabled == true)
        putArray("missing", Arguments.fromList(missing()))
    }
    @ReactMethod fun permissionStatus(p: Promise) { p.resolve(status()) }
    @ReactMethod fun requestPermissions(p: Promise) = handler.post {
        if (missing().isEmpty()) { p.resolve(status()); return@post }
        if (permissionPromise != null) { p.reject("E_BUSY", "Permission request pending"); return@post }
        val activity = ctx.currentActivity as? PermissionAwareActivity
        if (activity == null) { p.reject("E_ACTIVITY", "No activity for permission request"); return@post }
        permissionPromise = p
        activity.requestPermissions(missing().toTypedArray(), 9021, PermissionListener { code, _, _ ->
            if (code != 9021) false else {
                permissionPromise?.resolve(status()); permissionPromise = null; true
            }
        })
    }.let { Unit }
    private fun ready(p: Promise): Boolean {
        if (missing().isNotEmpty()) { p.reject("E_PERMISSION", "Bluetooth permission required"); return false }
        if (adapter?.isEnabled != true) { p.reject("E_BLUETOOTH_OFF", "Bluetooth is off or unsupported"); return false }
        return true
    }
    private fun emit(name: String, data: WritableMap) {
        if (ctx.hasActiveReactInstance()) ctx.getJSModule(DeviceEventManagerModule.RCTDeviceEventEmitter::class.java).emit(name, data)
    }
    @ReactMethod fun addListener(name: String) {}
    @ReactMethod fun removeListeners(count: Double) {}

    /**
     * 设置明细日志级别（gatt / auth / msgid 三类行判闸）。
     *
     * 只改一个模块字段，主线程写、导出线程读，`@Volatile` 足够；不引入额外同步。
     */
    @ReactMethod fun setDiagnosticsVerbose(enabled: Boolean) { diagnosticsVerbose = enabled }

    /**
     * BLE 明细行出口：同时写 XpengLog 与原生诊断环（BleDiagRing）。
     *
     * 只给 gatt / auth / msgid 三类行用；`rx/tx` 帧行绝不走这里（绝不入环）。
     */
    private fun logBleDiag(message: String) {
        XpengLog.log("ble", message)
        bleDiagRing.push(message)
    }

    // ---- W4 明细诊断行（gatt / auth / msgid） -------------------------------------------

    /** 把当前 GATT 发现结果铺成一行可 grep 的 `uuid/uuid props=…` 列表（UUID 原文保留，不是隐私）。 */
    private fun describeGatt(g: BluetoothGatt): String {
        val items = ArrayList<String>()
        for (s in g.services) {
            for (c in s.characteristics) {
                items.add("${s.uuid}/${c.uuid} props=${characteristicProps(c.properties)}")
            }
        }
        return if (items.isEmpty()) "-" else items.joinToString(",")
    }

    /** BluetoothGattCharacteristic 的 properties 位 → 可读名（顺序固定，便于跨次 diff）。 */
    private fun characteristicProps(props: Int): String {
        val names = BleV3Bridge.propertiesToNames(props)
        return if (names.isEmpty()) "-" else names.joinToString(",")
    }

    /** 纯拓扑 → React Native 可传对象（`GattTopology` 契约字段名）。 */
    private fun v3TopologyToMap(topology: BleV3Bridge.Topology): WritableMap = Arguments.createMap().apply {
        val services = Arguments.createArray()
        for (svc in topology.services) {
            val chars = Arguments.createArray()
            for (c in svc.characteristics) {
                chars.pushMap(Arguments.createMap().apply {
                    putString("uuid", c.uuid)
                    putInt("handle", c.handle)
                    val props = Arguments.createArray()
                    for (p in c.properties) props.pushString(p)
                    putArray("properties", props)
                })
            }
            services.pushMap(Arguments.createMap().apply {
                putString("service", svc.service)
                putArray("characteristics", chars)
            })
        }
        putArray("services", services)
        putInt("negotiatedMtu", topology.negotiatedMtu)
        putString("cccd", topology.cccd)
    }

    private fun msgIdHex(id: Int): String = "0x" + id.toString(16).padStart(2, '0')

    /**
     * 接收帧处的明细观察：auth 阶段（握手回执）+ msgId 去重/频次。
     *
     * 上行（车→机）走 10 字节定长记录：msgId 为前 2 字节大端、payload 8 字节。一条 BLE
     * 通知里可串多条，逐条拆。msgId 只在**首次出现**时落一行 `msgid new=…`，之后仅累加
     * 计数（导出时汇总）——绝不逐包写，否则一次车控刷几十行、把日志滚掉。
     */
    private fun observeIncoming(bytes: ByteArray) {
        // 握手开头的 4 字节短包即 car_n（auth0 回应），落一条 car_n 阶段行。
        if (bytes.size == 4) {
            logBleDiag("auth stage=car_n ok=true authState=- failedReason=-")
        }
        var i = 0
        while (i + 10 <= bytes.size) {
            val id = ((bytes[i].toInt() and 0xff) shl 8) or (bytes[i + 1].toInt() and 0xff)
            // 0x0800 是 auth1(ef0110) 的回执，第 3 字节是**位域**（非枚举）：
            //   bit0-1 = authState（==0b01 即正常），bit2-7 = failedReason（高 6 位）。
            //   实证：0x01 -> authState=1 reason=0（成功）；0x0e -> authState=2 reason=3；
            //   0x06 -> authState=2 reason=1。
            if (id == 0x0800) {
                val raw = bytes[i + 2].toInt() and 0xff
                val authState = raw and 0x03
                val failedReason = (raw shr 2) and 0x3f
                val ok = authState == 0x01
                logBleDiag("auth stage=hmac ok=$ok raw=0x${raw.toString(16)} authState=$authState failedReason=$failedReason")
            }
            recordMsgId(id)
            i += 10
        }
    }

    /** msgId 去重 + 频次：新 id 落一行 `msgid new=… seen=0`，计数进 map 供导出汇总。 */
    private fun recordMsgId(id: Int) {
        val isNew = synchronized(msgIdLock) {
            val added = msgIdSeen.add(id)
            msgIdCounts[id] = (msgIdCounts[id] ?: 0) + 1
            added
        }
        if (isNew) logBleDiag("msgid new=${msgIdHex(id)} seen=0")
    }

    /**
     * 出站帧的 auth 阶段观察（appN → hmac → verify）。
     *
     * 只认三种确定的帧头：`ef 01 04`（appN）、`ef 01 10`（auth1/hmac）、`ed 11 … type=00`
     * （verify）。TBox 帧 `[channel, flag, bodyLen, lenHi, lenLo, crc0..3, type, …]` 的 type
     * 在第 10 字节（偏移 9）；命令帧同样是 ed11 但 type 是命令码≠0，故不会误报成 verify。
     * 出站只能证明「发出去了」，真正成败由 0x0800 回执行给出。
     */
    private fun observeAuthWrite(bytes: ByteArray) {
        if (bytes.size < 3) return
        val b0 = bytes[0].toInt() and 0xff
        val b1 = bytes[1].toInt() and 0xff
        val b2 = bytes[2].toInt() and 0xff
        val stage = when {
            b0 == 0xef && b1 == 0x01 && b2 == 0x04 -> "appn"
            b0 == 0xef && b1 == 0x01 && b2 == 0x10 -> "hmac"
            b0 == 0xed && b1 == 0x11 && bytes.size > 9 && (bytes[9].toInt() and 0xff) == 0x00 -> "verify"
            else -> return
        }
        // 出站只能证明「发出去了」：true 的成败只由 0x0800 回执行给出。hmac 阶段不要记
        // ok=true（那会把「已发出」误当成「已成功」），改记发送态 sent=true。
        if (stage == "hmac") {
            logBleDiag("auth stage=hmac sent=true authState=- failedReason=-")
        } else {
            logBleDiag("auth stage=$stage ok=true authState=- failedReason=-")
        }
    }

    /** 导出时的 msgId 汇总行（超过 40 项截断并标 `+N more`）。无观察数据时返回 null。 */
    private fun msgIdSummaryLine(): String? {
        val snapshot = synchronized(msgIdLock) {
            msgIdCounts.entries.sortedBy { it.key }.map { it.key to it.value }
        }
        if (snapshot.isEmpty()) return null
        val capped = snapshot.take(40)
        val body = capped.joinToString(",") { "${msgIdHex(it.first)}:${it.second}" }
        val more = snapshot.size - capped.size
        return "msgid table=$body" + (if (more > 0) " +$more more" else "")
    }

    private val scanCallback = object : ScanCallback() {
        override fun onScanResult(type: Int, result: ScanResult) { handler.post {
            // Without a target MAC all named devices are reported, not only car
            // digital keys: a Bluetooth charging pile advertises an `XPAC…` name and
            // was previously invisible because the filter hard-coded "XPED".
            val name = result.scanRecord?.deviceName
            if (scanning != null && (scanTargetMac != null || (name != null && name.isNotEmpty()))) devices[result.device.address] = Arguments.createMap().apply {
                putString("mac", result.device.address); putString("name", result.scanRecord?.deviceName)
                putInt("rssi", result.rssi)
            }
        } }
        override fun onScanFailed(code: Int) { handler.post { endScan("Scan failed: $code") } }
    }
    private fun endScan(error: String? = null) {
        scanDeadline?.let { handler.removeCallbacks(it) }; scanDeadline = null
        scanner?.stopScan(scanCallback); scanner = null
        val p = scanning; scanning = null
        if (error != null) p?.reject("E_SCAN", error)
        else if (scanTargetMac != null) p?.resolve(Arguments.createMap().apply {
            val target = devices.entries.firstOrNull { it.key.equals(scanTargetMac, ignoreCase = true) }?.value
            putBoolean("targetSeen", target != null)
            if (target != null) putInt("rssi", target.getInt("rssi")) else putNull("rssi")
            putInt("total", devices.size)
        })
        else p?.resolve(Arguments.createArray().apply { devices.values.forEach { pushMap(it) } })
        scanTargetMac = null
        devices.clear()
    }
    @ReactMethod fun scan(timeoutMs: Double, p: Promise) = startScan(null, timeoutMs, p)
    @ReactMethod fun scanTarget(mac: String, timeoutMs: Double, p: Promise) = startScan(mac, timeoutMs, p)
    private fun startScan(targetMac: String?, timeoutMs: Double, p: Promise) { handler.post {
        if (!ready(p)) return@post
        // 扫描是控制器级资源，与「有没有链路」无关：车辆常驻连接不该挡住找桩。
        if (scanning != null) { p.reject("E_BUSY", "BLE scan already running"); return@post }
        if (!timeoutMs.isFinite() || timeoutMs < 1 || timeoutMs > 60000) { p.reject("E_TIMEOUT", "Invalid scan timeout"); return@post }
        scanning = p; scanTargetMac = targetMac; devices.clear(); scanner = adapter?.bluetoothLeScanner
        try {
            // GATT service UUID is not necessarily present in the advertising packet.
            scanner!!.startScan(null,
                ScanSettings.Builder().setScanMode(ScanSettings.SCAN_MODE_LOW_LATENCY).build(), scanCallback)
            scanDeadline = Runnable { endScan() }.also { handler.postDelayed(it, timeoutMs.toLong()) }
        } catch (e: Exception) { endScan(e.message ?: "Scan failed") }
    } }
    @ReactMethod fun stopScan(p: Promise) { handler.post { endScan(); p.resolve(null) } }

    /**
     * 车控用的短超时连接：人离车几十米时蓝牙必然连不上，等满 10 秒只是在白等，
     * 超时才退云端会把一次锁车拖到十几秒。3 秒够车旁的正常建连，不够就立刻走云端。
     */
    /**
     * 周期读连接态 RSSI 的探针（站位对照采样用）。
     *
     * 与广播采样**不能同时跑**：车端在已有 GATT 连接时不广播（2026-11-12 实测），
     * 所以两遍分开做——先连上跑本探针采「连接态 RSSI」，再断开跑判距扫描采「广播 RSSI」，
     * 同一站位各采一遍，之后比对哪条曲线更有分辨力。
     *
     * 另一个必须由本探针回答的问题：`HCI_Read_RSSI` 读的是该连接上**最后一次收到报文**
     * 的 RSSI，而常驻连接约 127 s 才有一次重鉴权流量。若期间无报文，读数可能在两个
     * 流量点之间冻住不变——那样它就不能用来判距。日志里逐点记值即可看出是否冻住。
     */
    @ReactMethod fun startLinkRssiProbe(mac: String, intervalMs: Double, p: Promise) { handler.post {
        val m = mac.uppercase()
        stopLinkRssiProbeInternal("restart")
        linkRssiProbeMac = m
        val interval = if (intervalMs.isFinite() && intervalMs >= 500) intervalMs.toLong() else PROBE_INTERVAL_MS
        val tick = object : Runnable {
            override fun run() {
                val cur = linkRssiProbeMac ?: return
                links[cur]?.readRssi()
                handler.postDelayed(this, interval)
            }
        }
        linkRssiProbeTick = tick
        XpengLog.log("probe", "link-rssi probe start mac=${LogScrubber.macHash(m)} interval=${interval}ms")
        handler.postDelayed(tick, 0L)
        p.resolve(null)
    } }

    @ReactMethod fun stopLinkRssiProbe(p: Promise) { handler.post {
        stopLinkRssiProbeInternal("stopped by JS"); p.resolve(null)
    } }

    private fun stopLinkRssiProbeInternal(reason: String) {
        val was = linkRssiProbeMac
        linkRssiProbeMac = null
        linkRssiProbeTick?.let { handler.removeCallbacks(it) }; linkRssiProbeTick = null
        if (was != null) XpengLog.log("probe", "link-rssi probe stop mac=${LogScrubber.macHash(was)} reason=$reason")
    }

    @ReactMethod fun connect(mac: String, p: Promise) = startConnect(mac, false, 3000, p)
    @ReactMethod fun connectDiagnostic(mac: String, p: Promise) = startConnect(mac, true, 45000, p)
    /** 带 JS 连接代次的建连：事件与定向释放都按此代次归属，旧代次绝不串扰新连接。 */
    @ReactMethod fun connectTracked(mac: String, generation: Double, p: Promise) =
        startConnect(mac, false, 3000, p, if (generation.isFinite()) generation.toLong() else 0L)

    /**
     * 探针入口：读一次指定链路的连接态 RSSI，结果走 `xpeng-ble-link-rssi` 事件。
     *
     * 只做读，不改任何连接状态；链路不存在时立刻回一个带 `error` 的事件，让调用方
     * 能区分「没链路」与「读了但车端没回」。
     */
    @ReactMethod fun readLinkRssi(mac: String, p: Promise) { handler.post {
        val link = links[mac.uppercase()]
        if (link == null) {
            emit("xpeng-ble-link-rssi", Arguments.createMap().apply {
                putString("mac", mac.uppercase()); putNull("rssi"); putString("error", "no-link")
                putDouble("generation", 0.0)
            })
        } else {
            link.readRssi()
        }
        p.resolve(null)
    } }
    private fun startConnect(mac: String, autoConnect: Boolean, timeoutMs: Long, p: Promise, clientGeneration: Long? = null) { handler.post {
        if (!ready(p)) return@post
        if (!BluetoothAdapter.checkBluetoothAddress(mac)) { p.reject("E_ADDRESS", "Invalid BLE address"); return@post }
        val link = openLink(mac, p, clientGeneration) ?: return@post
        link.connecting = p; link.armDeadline(timeoutMs); link.attemptsLeft = 3
        link.beginMtuAttempt()
        try { link.gatt = adapter!!.getRemoteDevice(link.mac).connectGatt(ctx, autoConnect, link.callback, BluetoothDevice.TRANSPORT_LE) }
        catch (e: Exception) { link.close(e.message ?: "Connect failed") }
        if (link.gatt == null) link.close("Connection could not start")
    } }

    /**
     * Connect using an explicit GATT profile instead of the vehicle digital-key one.
     *
     * The pile's service `1b7e8251-...` is known, but the 128-bit UUIDs of its write
     * and notify characteristics were never recovered (the official HCI slice has no
     * complete characteristic declaration). Pass `writeHandle`/`readHandle` instead:
     * they are addressable by attribute handle (`0x0006` write, `0x0003` notify), so
     * a client does not need those UUIDs.
     */
    @ReactMethod fun connectProfile(
        mac: String,
        serviceUuid: String?,
        writeUuid: String?,
        readUuid: String?,
        writeHandle: Double?,
        readHandle: Double?,
        autoConnect: Boolean,
        timeoutMs: Double,
        p: Promise,
    ) { handler.post {
        if (!ready(p)) return@post
        if (!BluetoothAdapter.checkBluetoothAddress(mac)) { p.reject("E_ADDRESS", "Invalid BLE address"); return@post }
        if (!timeoutMs.isFinite() || timeoutMs < 1 || timeoutMs > 60000) { p.reject("E_TIMEOUT", "Invalid connect timeout"); return@post }
        val service = serviceUuid?.let { runCatching { UUID.fromString(it) }.getOrNull() }
        val write = writeUuid?.let { runCatching { UUID.fromString(it) }.getOrNull() }
        val read = readUuid?.let { runCatching { UUID.fromString(it) }.getOrNull() }
        if (service == null && (write == null || read == null) && (writeHandle == null || readHandle == null)) {
            p.reject("E_PROFILE", "Profile needs a service UUID or both characteristic handles"); return@post
        }
        val link = openLink(mac, p) ?: return@post
        // 充电桩显式 profile：标记为非车辆数字钥匙链路，`incoming` 不再按车辆记录解析。
        link.vehicleDigitalKey = false
        // 非车辆 profile 不套用 V2 车辆的 153 门槛，保留原 23 下限。
        link.mtuNegotiator.configureMinUsableMtu(BleMtuNegotiator.MIN_VALID_MTU)
        link.serviceId = service ?: vehicleServiceId
        link.writeId = write ?: vehicleWriteId
        link.readId = read ?: vehicleReadId
        link.pendingWriteHandle = writeHandle?.toInt()
        link.pendingReadHandle = readHandle?.toInt()
        link.connecting = p; link.armDeadline(timeoutMs.toLong()); link.attemptsLeft = 3
        link.beginMtuAttempt()
        try { link.gatt = adapter!!.getRemoteDevice(link.mac).connectGatt(ctx, autoConnect, link.callback, BluetoothDevice.TRANSPORT_LE) }
        catch (e: Exception) { link.close(e.message ?: "Connect failed") }
        if (link.gatt == null) link.close("Connection could not start")
    } }

    /**
     * 三代 V3 实验链路建连（Issue #22 · WP-B）：复用既有 UUID 无关 GATT 栈。
     *
     * 与 `connectProfile` 的差别：profile 可缺省（走自发现），且服务发现未命中预设特征时
     * 不直接 reject，而是 resolve `{ matched: false, topology: … }` 并在原生侧立即 close()，
     * 由 JS 把真实拓扑写入 `[v3]` 快照后回退云端。
     */
    @ReactMethod fun connectV3(
        mac: String,
        serviceUuid: String?,
        writeUuid: String?,
        readUuid: String?,
        writeHandle: Double?,
        readHandle: Double?,
        timeoutMs: Double,
        p: Promise,
    ) { handler.post {
        if (!ready(p)) return@post
        if (!BluetoothAdapter.checkBluetoothAddress(mac)) { p.reject("E_ADDRESS", "Invalid BLE address"); return@post }
        val ms = if (timeoutMs.isFinite() && timeoutMs >= 1) timeoutMs.toLong() else 3000L
        val service = serviceUuid?.let { runCatching { UUID.fromString(it) }.getOrNull() }
        val write = writeUuid?.let { runCatching { UUID.fromString(it) }.getOrNull() }
        val read = readUuid?.let { runCatching { UUID.fromString(it) }.getOrNull() }
        val link = openLink(mac, p) ?: return@post
        link.vehicleDigitalKey = false
        link.v3Discover = true
        // V3 保留逐帧 MTU 校验，不套用 V2 的 153 静态门槛。
        link.mtuNegotiator.configureMinUsableMtu(BleMtuNegotiator.MIN_VALID_MTU)
        link.serviceId = service ?: vehicleServiceId
        link.writeId = write ?: vehicleWriteId
        link.readId = read ?: vehicleReadId
        link.pendingWriteHandle = writeHandle?.toInt()
        link.pendingReadHandle = readHandle?.toInt()
        link.connecting = p; link.armDeadline(ms); link.attemptsLeft = 3
        link.beginMtuAttempt()
        try { link.gatt = adapter!!.getRemoteDevice(link.mac).connectGatt(ctx, false, link.callback, BluetoothDevice.TRANSPORT_LE) }
        catch (e: Exception) { link.close(e.message ?: "Connect failed") }
        if (link.gatt == null) link.close("Connection could not start")
    } }

    /** 枚举当前 GATT 拓扑为原始 Service/Char 列表（`buildV3Result` / `dumpV3Topology` 共用）。 */
    private fun readRawTopology(g: BluetoothGatt): ArrayList<BleV3Bridge.RawService> {
        val raw = ArrayList<BleV3Bridge.RawService>()
        for (svc in g.services) {
            val chars = ArrayList<BleV3Bridge.RawChar>()
            for (c in svc.characteristics) {
                chars.add(
                    BleV3Bridge.RawChar(
                        uuid = c.uuid.toString(),
                        handle = c.instanceId,
                        properties = BleV3Bridge.propertiesToNames(c.properties),
                    ),
                )
            }
            raw.add(BleV3Bridge.RawService(uuid = svc.uuid.toString(), characteristics = chars))
        }
        return raw
    }

    /** 三代 V3 链路当前拓扑（服务发现后的真实 Service/Char + 协商 MTU + CCCD 类型）。 */
    @ReactMethod fun dumpV3Topology(mac: String, p: Promise) { handler.post {
        val link = linkOrReject(mac, p) ?: return@post
        val g = link.gatt
        if (g == null) { p.reject("E_NOT_READY", "No GATT link"); return@post }
        val raw = readRawTopology(g)
        val topology = BleV3Bridge.buildTopology(raw, link.negotiatedMtu, link.cccdKind)
        p.resolve(v3TopologyToMap(topology))
    } }

    /** 为一条新链路占位；同一 MAC 已有链路时按 E_BUSY 拒绝，不同 MAC 互不阻塞。 */
    private fun openLink(mac: String, p: Promise, clientGeneration: Long? = null): Link? {
        val key = mac.uppercase()
        if (!BleLinks.admit(links.keys, key)) { p.reject("E_BUSY", "BLE operation pending"); return null }
        return Link(key).also {
            it.generation = ++linkGeneration
            it.clientGeneration = clientGeneration ?: 0L
            it.openedAtMs = SystemClock.elapsedRealtime()
            it.phase = "connecting"
            links[key] = it
            if (diagnosticsVerbose) logBleDiag("gatt link ${it.stamp()} event=open")
        }
    }

    private fun linkOrReject(mac: String, p: Promise): Link? {
        val link = links[mac.uppercase()]
        if (link == null) { p.reject("E_NOT_READY", "No BLE link"); return null }
        return link
    }

    /** Enumerate the connected device's services and characteristics for profiling. */
    @ReactMethod fun dumpServices(mac: String, p: Promise) { handler.post {
        val g = linkOrReject(mac, p)?.gatt ?: return@post
        val result = Arguments.createArray()
        for (svc in g.services) {
            val item = Arguments.createMap()
            item.putString("service", svc.uuid.toString())
            val chars = Arguments.createArray()
            for (c in svc.characteristics) {
                val ch = Arguments.createMap()
                ch.putString("uuid", c.uuid.toString())
                ch.putInt("handle", c.instanceId)
                ch.putInt("properties", c.properties)
                chars.pushMap(ch)
            }
            item.putArray("characteristics", chars)
            result.pushMap(item)
        }
        p.resolve(result)
    } }
    @ReactMethod fun write(mac: String, hex: String, p: Promise) = writeFrame(mac, hex, "human", null, p)

    /**
     * 带 origin 通道兜底的写帧（AI agent 走这条；兼容既有 `write(mac, hex, p)` 签名）。
     *
     * - origin 缺省/`human`：直通，零行为回归；
     * - origin `agent`：必须携带非空一次性允许标记 `allowance`，且不得重复消费。
     * 无论哪条路径都绝不打印帧明文（只记字节数）。
     */
    @ReactMethod fun writeWithOrigin(mac: String, hex: String, origin: String?, allowance: String?, p: Promise) {
        writeFrame(mac, hex, origin ?: "human", allowance, p)
    }

    private fun writeFrame(mac: String, hex: String, origin: String, allowance: String?, p: Promise) { handler.post {
        if (!ready(p)) return@post
        if (origin.equals("agent", ignoreCase = true)) {
            if (allowance.isNullOrBlank()) { p.reject("E_ORIGIN", "agent 写帧缺少一次性允许标记"); return@post }
            if (!consumedWriteAllowances.add(allowance)) { p.reject("E_REPLAY", "一次性允许标记已消费"); return@post }
        }
        val link = linkOrReject(mac, p) ?: return@post
        if (link.gatt == null || link.writer == null || link.connecting != null) { p.reject("E_NOT_READY", "BLE not subscribed"); return@post }
        if (hex.isEmpty() || hex.length % 2 != 0 || !hex.all { it.digitToIntOrNull(16) != null }) {
            p.reject("E_HEX", "Invalid hexadecimal frame"); return@post
        }
        val bytes = ByteArray(hex.length / 2) { hex.substring(it * 2, it * 2 + 2).toInt(16).toByte() }
        // R7：V3 单帧必须放得进协商 MTU（<= negotiatedMtu - 3），超限直接拒绝，绝不盲截断坏帧。
        if (link.v3Discover && !BleV3Bridge.frameFitsMtu(bytes.size, link.negotiatedMtu)) {
            p.reject("E_MTU", "Frame exceeds negotiatedMtu - 3"); return@post
        }
        XpengLog.log("ble", "tx ${bytes.size}B [redacted]")
        link.writes.addLast(Write(bytes, p)); link.drain()
    } }
    @ReactMethod fun disconnect(mac: String, p: Promise) { handler.post {
        val link = links[mac.uppercase()]
        if (link != null && diagnosticsVerbose) {
            logBleDiag("gatt link ${link.stamp()} event=disconnect release=executed")
        }
        link?.close("Disconnected by client")
        p.resolve(null)
    } }
    /** 定向释放：只关闭同一连接代次持有的链路，迟到释放绝不误关新连接。 */
    @ReactMethod fun disconnectTracked(mac: String, generation: Double, p: Promise) { handler.post {
        val gen = if (generation.isFinite()) generation.toLong() else 0L
        val link = links[mac.uppercase()]
        if (link != null && link.clientGeneration == gen) {
            if (diagnosticsVerbose) logBleDiag("gatt link ${link.stamp()} event=disconnect release=executed")
            link.close("Disconnected by client")
        } else if (diagnosticsVerbose) {
            logBleDiag("gatt event=disconnect release=skipped_stale_gen gen=$gen")
        }
        p.resolve(null)
    } }
    /**
     * 把进程抬到前台服务级别，让 App 退到后台后 GATT 连接与 JS 线程继续存活。
     *
     * 只改进程优先级，不碰连接本身：断线与重连由 JS 侧 `BleLink` 负责，
     * 因为重连要参考账号切换与 UI 状态，那些信息只在 JS 侧。
     */
    @ReactMethod fun startKeepAlive(text: String, p: Promise) { handler.post {
        requestNotificationPermission()
        try {
            BleKeepAliveService.start(ctx, text); p.resolve(null)
        } catch (e: Exception) {
            p.reject("E_KEEPALIVE", e.message ?: "Cannot start keep-alive service")
        }
    } }
    /**
     * 只刷新通知文案，不负责拉起服务。
     *
     * 拉起前台服务只能在 App 处于前台时做（Android 12 起后台启动会被拒），而连接状态
     * 变化大多发生在后台。所以启动时机固定在 `startKeepAlive`，这里服务没在跑就什么都不做。
     */
    @ReactMethod fun updateKeepAlive(text: String, p: Promise) { handler.post {
        BleKeepAliveService.update(text); p.resolve(null)
    } }
    @ReactMethod fun stopKeepAlive(p: Promise) { handler.post {
        BleKeepAliveService.stop(ctx); p.resolve(null)
    } }

    /** 打开系统设置 Intent：优先当前 Activity，其次 ApplicationContext + NEW_TASK。 */
    private fun openSettingsIntent(intent: Intent): Boolean = try {
        val activity = ctx.currentActivity
        if (activity != null) {
            activity.startActivity(intent)
        } else {
            intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            ctx.startActivity(intent)
        }
        true
    } catch (_: Exception) {
        false
    }

    /**
     * 打开系统「忽略电池优化」设置（息屏自动解闭锁的后台前提）。
     *
     * 判距扫描与原生计时器都靠前台服务持唤醒锁活着；厂商省电/Doze 会把它们挂起，
     * 表现就是「息屏后不解锁、亮屏才触发」。已经豁免时不再弹「请求忽略」对话框——
     * 那会静默关闭 Activity 像按钮失灵；改为打开电池优化列表让用户自行确认。
     */
    @ReactMethod fun openBatteryOptimizationSettings(p: Promise) { handler.post {
        val packageUri = Uri.parse("package:${ctx.packageName}")
        val pm = ctx.getSystemService(Context.POWER_SERVICE) as? PowerManager
        val alreadyIgnoring = try {
            pm?.isIgnoringBatteryOptimizations(ctx.packageName) == true
        } catch (_: Exception) {
            false
        }
        val candidates = if (alreadyIgnoring) {
            listOf(
                Intent(Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS),
                Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, packageUri),
            )
        } else {
            listOf(
                Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS, packageUri),
                Intent(Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS),
                Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, packageUri),
            )
        }
        for (intent in candidates) {
            if (openSettingsIntent(intent)) {
                p.resolve(null)
                return@post
            }
        }
        p.reject("E_SETTINGS", "无法打开电池优化设置")
    } }

    /**
     * 打开本应用的应用详情页。厂商的自启动/后台运行白名单没有标准 Intent，
     * 应用详情页是各 ROM 都能到达的入口，用户可在其中放行。
     */
    @ReactMethod fun openAppDetailsSettings(p: Promise) { handler.post {
        if (openSettingsIntent(
                Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.parse("package:${ctx.packageName}")),
            )) {
            p.resolve(null)
        } else {
            p.reject("E_SETTINGS", "无法打开应用详情设置")
        }
    } }

    /**
     * 发一条一次性动作通知（如「已自动锁车」）。
     *
     * 走原生而不是 JS 的推送库：动作发生在后台，此刻 JS 可能已被系统冻结，
     * 而这条通知的意义正是「事情做完了，即使你没在看手机」。
     */
    @ReactMethod fun notifyEvent(title: String, text: String, p: Promise) { handler.post {
        try {
            BleKeepAliveService.notifyEvent(ctx, title, text)
            p.resolve(null)
        } catch (e: Throwable) {
            p.reject("E_NOTIFY", e.message ?: e.javaClass.simpleName, e)
        }
    } }

    /**
     * 由原生计时驱动常驻连接的重连/重鉴权。
     *
     * 为什么不用 JS 的 `setTimeout`：RN 的定时器走宿主(View)时钟，Activity 退到后台后
     * `JavaTimerManager` 会暂停它——实测息屏后台时断开事件能到 JS、状态也更新成「重连中」，
     * 但退避/重鉴权的 `setTimeout` 一次都不触发（被踢后数分钟零重连）。原生 `Handler`
     * 在前台服务持有 `PARTIAL_WAKE_LOCK` 时主线程消息照常执行，故计时放原生、JS 只响应。
     *
     * 这里还顺带用原生刷新通知文案，避免后台只靠 JS 改文案时被同样冻结。
     */
    @ReactMethod fun scheduleKeepAliveTimer(mac: String, reauth: Boolean, delayMs: Double, p: Promise) { handler.post {
        val m = mac.uppercase()
        clearTimers(m, reauth)
        val runnable = Runnable {
            emit(
                if (reauth) "xpeng-ble-reauth-due" else "xpeng-ble-retry-due",
                Arguments.createMap().apply { putString("mac", m) },
            )
        }
        handler.postDelayed(runnable, delayMs.toLong().coerceAtLeast(0L))
        kaTimers.add(KaTimer(m, reauth, runnable))
        p.resolve(null)
    } }
    @ReactMethod fun cancelKeepAliveTimers(p: Promise) { handler.post {
        kaTimers.forEach { handler.removeCallbacks(it.runnable) }
        kaTimers.clear()
        p.resolve(null)
    } }

    private fun clearTimers(mac: String, reauth: Boolean) {
        val stale = kaTimers.filter { it.mac == mac && it.reauth == reauth }
        if (stale.isEmpty()) return
        stale.forEach { handler.removeCallbacks(it.runnable) }
        kaTimers.removeAll(stale)
    }

    /**
     * 抑制复查：按固定间隔通知 JS 重新判定 WiFi / 坐标，命中就继续不扫。
     *
     * 间隔取 20 s：抑制条件的真实变化（走出 WiFi 覆盖、离开那个地点）都是分钟级的，
     * 20 s 足够及时，又不必像判距那样 1.5 s 一轮——抑制期间本来就不该耗电。
     */
    @ReactMethod fun scheduleSuppressionTimer(intervalMs: Double, p: Promise) { handler.post {
        suppressionTimer?.let { handler.removeCallbacks(it) }
        val runnable = object : Runnable {
            override fun run() {
                emit("xpeng-ble-suppression-due", Arguments.createMap())
                handler.postDelayed(this, intervalMs.toLong().coerceAtLeast(1000L))
            }
        }
        suppressionTimer = runnable
        handler.postDelayed(runnable, intervalMs.toLong().coerceAtLeast(1000L))
        p.resolve(null)
    } }
    @ReactMethod fun cancelSuppressionTimer(p: Promise) { handler.post {
        suppressionTimer?.let { handler.removeCallbacks(it) }
        suppressionTimer = null
        p.resolve(null)
    } }


    /**
     * Android 13 起前台服务的常驻通知要单独授权；没授权服务照样跑，但用户看不到
     * 通知条，也就不知道连接还在。这里只在启动保活时顺带申请，不参与 `ready()` 门禁。
     */
    private fun requestNotificationPermission() {
        if (Build.VERSION.SDK_INT < 33) return
        if (ctx.checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) == PackageManager.PERMISSION_GRANTED) return
        val activity = ctx.currentActivity as? PermissionAwareActivity ?: return
        activity.requestPermissions(arrayOf(Manifest.permission.POST_NOTIFICATIONS), 9022, PermissionListener { code, _, _ -> code == 9022 })
    }

    /**
     * 启动/停止后台判距扫描。
     *
     * 用地址过滤 + `SCAN_MODE_LOW_POWER`：低功耗模式下控制器自己按占空比扫，比 JS 反复
     * start/stop 省电得多。每 `PROXIMITY_WINDOW_MS` 收一次本轮最强 RSSI 并上报，本轮一
     * 次广播都没收到就报 null（等价"很远"）——车端休眠停播时必须能表达"扫不到"，
     * 否则人走了它还以为在附近。
     */
    @ReactMethod fun startProximityScan(mac: String, p: Promise) {
      // 必须用块体：`= handler.post{}` 会让 Kotlin 推断返回 Boolean，TurboModule
      // 解析注解时要求「返回 void 的才可为同步方法」，实测直接崩在模块加载。
      handler.post {
        if (!ready(p)) return@post
        if (adapter?.bluetoothLeScanner == null) { p.reject("E_UNSUPPORTED", "BLE scanning unavailable"); return@post }
        stopProximityLoop("restart")
        proximityScanSession += 1
        registerScreenReceiver()
        proximityMac = mac.uppercase()
        proximityRssi = Int.MIN_VALUE
        proximityRounds = 0
        proximityAllResults = 0
        proximityWindowResults = 0
        proximitySummaryRounds = 0
        proximitySummaryHits = 0
        proximitySummaryRssiMin = null
        proximitySummaryRssiMax = null
        scanner2 = adapter?.bluetoothLeScanner
        try {
            scanner2!!.startScan(
                listOf(android.bluetooth.le.ScanFilter.Builder().setDeviceAddress(proximityMac).build()),
                ScanSettings.Builder()
                    // 不用 LOW_POWER：实测该模式下本机控制器几乎不给回调（连无关设备都是
                    // results=0），判距永远拿不到 RSSI。BALANCED 的占空比足以判距，
                    // 又不像 LOW_LATENCY 那样一直满速扫。
                    .setScanMode(ScanSettings.SCAN_MODE_BALANCED)
                    .build(),
                proximityCallback,
            )
        } catch (e: Exception) {
            stopProximityLoop("start failed")
            p.reject("E_SCAN", e.message ?: "startProximityScan failed")
            return@post
        }
        XpengLog.log("ble", "scan start: mac=${LogScrubber.macHash(proximityMac)} mode=BALANCED")
        p.resolve(null)
        scheduleProximityTick()
        scheduleProximityRefresh()
      }
    }

    /**
     * 停扫描。`reason` 由 JS 侧给：事后要能分辨是"进前台"、"要建连"还是"被抑制"
     * 停的，否则只看到扫描断了却不知道是谁断的，排障只能靠猜。
     */
    @ReactMethod fun stopProximityScan(reason: String, p: Promise) { handler.post { stopProximityLoop(reason); p.resolve(null) } }

    /** 判距链路的可观测性：release 包下 JS 的 console.warn 不进 logcat。 */
    @ReactMethod fun logProximity(message: String, p: Promise) {
        // JS 侧诊断行可能夹带原生异常原文/MAC：落盘前统一走 scrubLine 脱敏。
        XpengLog.log("ble", LogScrubber.scrubLine(message))
        p.resolve(null)
    }

    /**
     * 导出日志到 Download/，并把「诊断头 + 日志正文」写成带时间戳的文件。
     *
     * 为什么要重写而不是直接 copy：用户把文件发到 Issue 时，没有头部就无法判断它对应
     * 哪个 App 版本、哪台设备、几辆车。头部由 JS 侧（车辆数/车型代码/脱敏声明）与原生
     * （版本/Android/机型）各出一段拼成。
     *
     * Android 10+ 走 MediaStore（Scoped Storage）：写公共 Downloads 不再需要任何存储
     * 权限，`File` 直写会被 SELinux 拒绝。API 26–28 先试公共目录（需要运行时权限，本 App
     * 不申请），失败就退回应用专属下载目录——两者都在文件管理器里能找到，但后者永不
     * 因权限失败。
     *
     * 返回值：API 29+ 是 `Download/<name>`；兼容路径是文件绝对路径。
     */
    @ReactMethod fun exportLog(headerText: String, p: Promise) { handler.post { ioExecutor.execute {
        try {
            val name = diagnosticFileName()
            val written = writeToDownloads(name, diagnosticHeader(headerText))
            XpengLog.log("ble", "log exported to $written")
            p.resolve(written)
        } catch (e: Throwable) {
            p.reject("E_EXPORT", e.message ?: e.javaClass.simpleName)
        }
    } } }

    /**
     * 分享日志：写 cacheDir/logs 后经 FileProvider 拉起系统分享面板。
     *
     * 这是多车用户实测出问题后的主路径：点一下就能发到微信 / 浏览器 / GitHub / 网盘，
     * 不必先去文件管理器翻文件。`text/plain` 让浏览器与 GitHub 客户端能直接收附件。
     *
     * 三个容易踩的点都在这里处理：
     * 1. Android 10+ 只带 `FLAG_GRANT_READ_URI_PERMISSION` 不够——部分接收方（旧版微信、
     *    文件管理器）只读 clipData 里的 uri，必须 `ClipData.newRawUri` 再配合 chooser 的
     *    grant 标志，否则对方拿到 uri 却是空的；
     * 2. `startActivity` 必须在主线程：本方法跑在 `ioExecutor` 上，直接起 Activity 会
     *    抛 "Calling startActivity() from outside of an Activity context"；
     * 3. cacheDir 里的旧分享文件要在生成本次文件之前清掉，否则日志越攒越多。
     */
    @ReactMethod fun shareLog(headerText: String, p: Promise) { handler.post { ioExecutor.execute {
        // 生成文件 + 组 Intent 都在 IO 线程做（读 16 MB 日志），但 startActivity 必须回主线程。
        val prepared = try {
            val dir = File(ctx.cacheDir, "logs").apply { mkdirs() }
            pruneSharedLogs(dir)
            val file = File(dir, diagnosticFileName())
            file.outputStream().use { XpengLog.writeHeaderAndLog(it, diagnosticHeader(headerText)) }
            val uri = FileProvider.getUriForFile(ctx, "${ctx.packageName}.diag", file)
            val send = Intent(Intent.ACTION_SEND).apply {
                type = "text/plain"
                putExtra(Intent.EXTRA_STREAM, uri)
                // clipData 是 Android 10+ 分享 URI 的正式授权通道之一：缺了它，部分接收方
                // 只能看到一个读不了的 content:// 地址。
                clipData = ClipData.newRawUri(null, uri)
                putExtra(Intent.EXTRA_SUBJECT, "小鹏友诊断日志")
                putExtra(Intent.EXTRA_TEXT, "小鹏友脱敏诊断日志：不含登录令牌、Cookie、完整车架号、车牌、蓝牙密钥与精确坐标。")
                addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
            }
            // chooser 也要带读权限：多数系统版本只把 chooser 上的 grant 转给最终目标，
            // send 上的那份在转包时可能丢失。
            val chooser = Intent.createChooser(send, "分享诊断日志").apply {
                addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
            }
            file.absolutePath to chooser
        } catch (e: Throwable) {
            p.reject("E_SHARE", e.message ?: e.javaClass.simpleName)
            return@execute
        }
        handler.post {
            try {
                val activity = ctx.currentActivity
                if (activity != null) {
                    activity.startActivity(prepared.second)
                } else {
                    // 没有 Activity 时只能借 Application context 起，此路径必须带 NEW_TASK。
                    ctx.startActivity(prepared.second.apply { addFlags(Intent.FLAG_ACTIVITY_NEW_TASK) })
                }
                XpengLog.log("ble", "log shared from ${prepared.first}")
                p.resolve(prepared.first)
            } catch (e: ActivityNotFoundException) {
                // 而不是把系统异常的英文原文丢给用户（release 包里根本看不到那个类名）。
                p.reject("E_SHARE", "没有可用的分享应用，请先安装微信、浏览器或文件管理器")
            } catch (e: Throwable) {
                p.reject("E_SHARE", e.message ?: e.javaClass.simpleName)
            }
        }
    } } }

    /**
     * 清掉上一次分享留在 cacheDir/logs 里的临时文件。
     *
     * 每分享一次就多一份完整日志（最大 16 MB），用户排查几天就会把缓存撑满；而系统
     * 「清理缓存」并不会因为分享面板还开着就保住哪一个。分享是「现在这一份」，
     * 旧的没有任何保留理由。
     */
    private fun pruneSharedLogs(dir: File) {
        dir.listFiles()?.forEach { f ->
            if (f.isFile && f.name.startsWith("xpcarinfo-diag-") && f.name.endsWith(".log")) {
                runCatching { f.delete() }
            }
        }
    }

    /** 日志文件当前路径与大小，给界面显示"日志在哪、有多少"。 */
    @ReactMethod fun logInfo(p: Promise) { handler.post {
        val f = XpengLog.file()
        p.resolve(Arguments.createMap().apply {
            putString("path", f?.absolutePath)
            putDouble("bytes", (f?.length() ?: 0L).toDouble())
        })
    } }

    /**
     * 清空日志（用户主动要求时用；平时永不自动清理）。
     *
     * 必须等原生真删完再 resolve：设置页拿到结果立刻重读体积，删与读之间抢跑的话
     * 界面会显示旧的非零大小，用户以为没清掉、再点一次。
     */
    @ReactMethod fun clearLog(p: Promise) { handler.post {
        // C2：清空日志同时清空原生 BLE 诊断环，登出/清空后不留残余明细。
        bleDiagRing.clear()
        XpengLog.clear { p.resolve(null) }
    } }

    /** 清空原生 BLE 诊断环（登出/清空体检快照时调用，避免旧账号明细残留）。 */
    @ReactMethod fun clearBleDiag(p: Promise) {
        try {
            bleDiagRing.clear()
            p.resolve(null)
        } catch (e: Throwable) {
            p.resolve(null)
        }
    }

    /**
     * 返回原生 BLE 诊断环最近 ≤24 条（gatt / auth / msgid），每条再经 LogScrubber.scrubLine。
     * 只读内存环，不触发任何 BLE 操作；异常时返回空数组（静默降级）。
     */
    @ReactMethod fun recentBleDiag(p: Promise) {
        try {
            val lines = bleDiagRing.snapshot(BleDiagRing.RECENT_LIMIT).map { LogScrubber.scrubLine(it) }
            val arr = Arguments.createArray()
            for (line in lines) arr.pushString(line)
            p.resolve(arr)
        } catch (e: Throwable) {
            p.resolve(Arguments.createArray())
        }
    }

    /**
     * 增量返回原生 BLE 诊断环中游标 `seq` 之后的新增行（≤24 条），每条再经
     * LogScrubber.scrubLine；返回 `{ seq, lines }` 供 JS 保存游标，避免同一明细重复入快照。
     */
    @ReactMethod fun recentBleDiagSince(seq: Double, p: Promise) {
        val since = if (seq.isFinite() && seq >= 0) seq.toLong() else 0L
        try {
            val batch = bleDiagRing.snapshotSince(since, BleDiagRing.RECENT_LIMIT)
            val arr = Arguments.createArray()
            for (line in batch.lines) arr.pushString(LogScrubber.scrubLine(line))
            p.resolve(Arguments.createMap().apply {
                putDouble("seq", batch.seq.toDouble())
                putArray("lines", arr)
            })
        } catch (e: Throwable) {
            p.resolve(Arguments.createMap().apply {
                putDouble("seq", since.toDouble())
                putArray("lines", Arguments.createArray())
            })
        }
    }

    /**
     * 把体检报告逐行经 LogScrubber 二次脱敏后写入剪贴板，resolve 实际写入字符数。
     * 主线程执行；无 Activity 也可（用 ctx 的 ClipboardManager）。
     */
    @ReactMethod fun copyReportToClipboard(text: String, p: Promise) { handler.post {
        try {
            val scrubbed = text.split("\n").joinToString("\n") { LogScrubber.scrubLine(it) }
            if (scrubbed.isBlank()) {
                p.reject("E_CLIPBOARD", "报告内容为空")
                return@post
            }
            val clipboard = ctx.getSystemService(Context.CLIPBOARD_SERVICE) as? ClipboardManager
            if (clipboard == null) {
                p.reject("E_CLIPBOARD", "剪贴板不可用")
                return@post
            }
            clipboard.setPrimaryClip(ClipData.newPlainText("小鹏友车型体检报告", scrubbed))
            p.resolve(scrubbed.length)
        } catch (e: Throwable) {
            p.reject("E_CLIPBOARD", e.message ?: e.javaClass.simpleName)
        }
    } }

    /** 带时间戳的诊断文件名：多次导出不会互相覆盖，也不用用户自己改名。 */
    private fun diagnosticFileName(): String {
        val stamp = SimpleDateFormat("yyyyMMdd-HHmmss", Locale.US).format(Date())
        return "xpcarinfo-diag-$stamp.log"
    }

    /**
     * 诊断头：原生侧只能给出自己知道的部分（版本、Android、机型、导出时刻）。
     * 车辆数与车型代码由 JS 传入的 `headerText` 带进来，脱敏声明也随它一起落地。
     */
    private fun diagnosticHeader(headerText: String): String {
        val stamp = SimpleDateFormat("yyyy-MM-dd HH:mm:ss", Locale.US).format(Date())
        val sb = StringBuilder()
        sb.appendLine("=== xpcarinfo diagnostic log ===")
        sb.appendLine("# exported: $stamp")
        sb.appendLine("# app: ${BuildConfig.VERSION_NAME} (${BuildConfig.VERSION_CODE})")
        sb.appendLine("# android: ${Build.VERSION.RELEASE} (API ${Build.VERSION.SDK_INT})")
        sb.appendLine("# device: ${Build.MANUFACTURER} ${Build.MODEL}")
        headerText.trim().lines().filter { it.isNotBlank() }.forEach { sb.appendLine(it) }
        // msgId 汇总：导出时落一行（去重频次表，超过 40 项截断打 +N more）。
        // 放在头部而非正文：正文是异步滚写的日志文件快照，保证导出这一份一定带上当前汇总。
        msgIdSummaryLine()?.let { sb.appendLine(it) }
        sb.appendLine("=== end of header ===")
        return sb.toString()
    }

    /** 写公共 Download；API 29+ 用 MediaStore（无需权限），否则尽力直写或退回专属目录。 */
    private fun writeToDownloads(name: String, header: String): String {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            val values = ContentValues().apply {
                put(MediaStore.MediaColumns.DISPLAY_NAME, name)
                put(MediaStore.MediaColumns.MIME_TYPE, "text/plain")
                put(MediaStore.MediaColumns.RELATIVE_PATH, Environment.DIRECTORY_DOWNLOADS)
                // IS_PENDING：写完整之前对其他 App 不可见，避免分享到一半的半截文件。
                put(MediaStore.MediaColumns.IS_PENDING, 1)
            }
            val resolver = ctx.contentResolver
            val uri = resolver.insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, values)
                ?: throw IOException("MediaStore refused to create $name")
            try {
                val stream = resolver.openOutputStream(uri)
                    ?: throw IOException("MediaStore openOutputStream returned null")
                stream.use { XpengLog.writeHeaderAndLog(it, header) }
                resolver.update(
                    uri,
                    ContentValues().apply { put(MediaStore.MediaColumns.IS_PENDING, 0) },
                    null,
                    null,
                )
            } catch (t: Throwable) {
                runCatching { resolver.delete(uri, null, null) }
                throw t
            }
            return "${Environment.DIRECTORY_DOWNLOADS}/$name"
        }

        val public = Environment.getExternalStoragePublicDirectory(Environment.DIRECTORY_DOWNLOADS)
        if (public.exists() || public.mkdirs()) {
            val direct = runCatching {
                val dst = File(public, name)
                dst.outputStream().use { XpengLog.writeHeaderAndLog(it, header) }
                dst.absolutePath
            }
            if (direct.isSuccess) return direct.getOrThrow()
            XpengLog.log("ble", "public Downloads unavailable (${direct.exceptionOrNull()?.javaClass?.simpleName}), using app dir")
        }
        val fallback = ctx.getExternalFilesDir(Environment.DIRECTORY_DOWNLOADS) ?: ctx.filesDir
        fallback.mkdirs()
        val dst = File(fallback, name)
        dst.outputStream().use { XpengLog.writeHeaderAndLog(it, header) }
        return dst.absolutePath
    }

    /**
     * 屏幕开关对判距的影响，直接写进日志。
     *
     * 2026-11-26 的教训：手机息屏后系统会把长跑扫描挂起（见 scheduleProximityRefresh），
     * 而日志里只能看到 `s=?`，分不清是"车不在、真没信号"还是"系统没把广播递给我们"。
     * 靠事后 `dumpsys bluetooth_manager` + `usagestats` 反推太绕，且用户未必随时能连
     * 电脑。这里直接按系统屏幕广播记一行，把"挂起发生在什么时候""恢复在什么时候"钉在
     * 同一份日志里。
     */
    private var screenReceiver: BroadcastReceiver? = null
    private fun registerScreenReceiver() {
        if (screenReceiver != null) return
        val r = object : BroadcastReceiver() {
            override fun onReceive(context: Context?, intent: Intent?) {
                val on = when (intent?.action) {
                    Intent.ACTION_SCREEN_ON -> true
                    Intent.ACTION_SCREEN_OFF -> false
                    else -> return
                }
                XpengLog.log("ble", "screen ${if (on) "ON" else "OFF"} (proximity: ${if (proximityMac != null) "scanning" else "idle"})")
            }
        }
        val filter = IntentFilter().apply {
            addAction(Intent.ACTION_SCREEN_ON)
            addAction(Intent.ACTION_SCREEN_OFF)
        }
        try {
            ctx.registerReceiver(r, filter)
            screenReceiver = r
            XpengLog.log("ble", "screen receiver registered (screen ON/OFF will be logged)")
        } catch (e: Exception) {
            // 注册失败不能影响判距本身：它只是给日志加料，挂了也只是少两行 screen。
            XpengLog.log("ble", "screen receiver register failed: ${e.message}")
        }
    }

    /**
     * 定期把判距扫描**整个重启一遍**（stopScan -> startScan）。
     *
     * 为什么必须这么做：2026-11-26 实测，本机（HyperOS）蓝牙栈会用云控的
     * `screenState` / `balancedTimeout` / `backgroundTimeout` 把**长时间运行**的
     * BALANCED 扫描挂起。12:30 起那条扫描跑了一整晚，`dumpsys bluetooth_manager`
     * 里被标成 `Forced` 超时，29925 s 中有 23502 s 处于 `Suspended`——手机息屏的
     * 每一秒几乎一一对应。期间 JS 每 1.5 s 都在采样，但系统一条广播都不递送（全是
     * `s=?`），人走到车旁也不会解锁，直到点亮屏幕把扫描从挂起里放出来。
     *
     * 而**新启动**的扫描能拿到一段活跃窗口：同日 11:45 手机已息屏锁屏，11:47:06
     * 离开地理围栏新起的扫描仍在息屏下 2 秒内扫到车、11:47:18 完成解锁。所以对付
     * 挂起的办法就是别让它一直跑——每隔 [PROXIMITY_REFRESH_MS] 重启一次，每秒都
     * 重新拿到活跃期。重启不碰 GATT 链路（判距只在扫描态做），也不会误触发动作：
     * 判距状态保存在 JS 侧 proximityTracker，重启扫描只清"本轮最强 RSSI"。
     *
     * 30 s 的取值：既要明显短于系统挂起前给的活跃窗口（分钟级），又不能太频繁——
     * 每次 stop/start 本身有开销，且会丢掉亚秒级的在途广播。
     */
    /**
     * 判距扫描失败统一上报：先拆掉 tick/refresh，再通知 JS 走 15 s 短恢复。
     *
     * 拆掉是防事件风暴的关键——扫描还在跑时，tick 每 1.5 s 发空轮次、refresh 每 30 s
     * 再触发一次同样的失败；JS 会被淹没，也看不出到底哪一次是真正的启动失败。
     */
    private fun reportProximityFailure(code: Int, stage: String, message: String? = null) {
        XpengLog.log(
            "ble",
            "scan failed: code=$code stage=$stage" + (message?.let { " message=$it" } ?: ""),
        )
        stopProximityLoop("scan failed ($stage)")
        emit("xpeng-ble-proximity-failed", Arguments.createMap().apply {
            putInt("code", code)
            putString("stage", stage)
            if (message != null) putString("message", message)
        })
    }

    private fun scheduleProximityRefresh() {
        proximityRefresh?.let { handler.removeCallbacks(it) }
        val tick = Runnable { restartProximityScanForFreshWindow() }
        proximityRefresh = tick
        handler.postDelayed(tick, PROXIMITY_REFRESH_MS)
    }

    /**
     * 原地重启扫描：不改变 `proximityMac`、不重置轮次计数，只是向控制器重新下一次
     * `startScan`。停旧启新之间留一小段间隔——部分蓝牙栈对"同一回调立刻 stop+start"
     * 会回 `onScanFailed(SCAN_FAILED_APPLICATION_REGISTRATION_FAILED)`，隔 150 ms 更稳。
     * 若期间判距被关掉或换了目标，就什么都不做（不能给已停用的功能偷偷起扫描）。
     */
    private fun restartProximityScanForFreshWindow() {
        val mac = proximityMac ?: return
        val sc = scanner2
        if (sc == null) { scheduleProximityRefresh(); return }
        val session = proximityScanSession
        refreshingProximity = true
        try {
            sc.stopScan(proximityCallback)
        } catch (_: Exception) {}
        val gap = Runnable {
            refreshGapRunnable = null
            // 停扫描 / 切 MAC / 重新启动都会让序号变化：此时这半截重启必须作废，
            // 否则会对同一个 scanner 重复 startScan，触发 ALREADY_STARTED 把新扫描杀掉。
            if (session != proximityScanSession) {
                refreshingProximity = false
                return@Runnable
            }
            var failed = false
            try {
                if (proximityMac == mac && scanner2 === sc) {
                    sc.startScan(
                        listOf(android.bluetooth.le.ScanFilter.Builder().setDeviceAddress(mac).build()),
                        ScanSettings.Builder().setScanMode(ScanSettings.SCAN_MODE_BALANCED).build(),
                        proximityCallback,
                    )
                    XpengLog.log("ble", "scan refreshed (fresh active window) mac=${LogScrubber.macHash(mac)}")
                }
            } catch (e: Exception) {
                failed = true
                // 重启失败不再只写日志让 JS 盲等 30 s：立即走与普通扫描失败同一条短恢复。
                reportProximityFailure(-1, "refresh", e.message)
            } finally {
                refreshingProximity = false
                if (!failed && session == proximityScanSession) scheduleProximityRefresh()
            }
        }
        refreshGapRunnable = gap
        handler.postDelayed(gap, PROXIMITY_REFRESH_GAP_MS)
    }

    private fun scheduleProximityTick() {
        proximityTick?.let { handler.removeCallbacks(it) }
        val tick = Runnable {
            val mac = proximityMac ?: return@Runnable
            // MIN_VALUE 表示本轮一条广播都没有。
            val seen = proximityRssi != Int.MIN_VALUE
            val rssi = if (seen) proximityRssi else null
            val windowHits = proximityWindowResults
            proximityRssi = Int.MIN_VALUE
            proximityWindowResults = 0
            proximityRounds += 1
            proximitySummaryRounds += 1
            proximitySummaryHits += windowHits
            if (rssi != null) {
                proximitySummaryRssiMin = proximitySummaryRssiMin?.let { minOf(it, rssi) } ?: rssi
                proximitySummaryRssiMax = proximitySummaryRssiMax?.let { maxOf(it, rssi) } ?: rssi
            }
            if (proximitySummaryRounds >= 20) {
                if (diagnosticsVerbose) {
                    logBleDiag(
                        "gatt scan hits summary session=$proximityScanSession win=$proximitySummaryRounds " +
                            "hits=$proximitySummaryHits rssi=" +
                            (proximitySummaryRssiMin?.toString() ?: "?") + ".." +
                            (proximitySummaryRssiMax?.toString() ?: "?"),
                    )
                }
                proximitySummaryRounds = 0
                proximitySummaryHits = 0
                proximitySummaryRssiMin = null
                proximitySummaryRssiMax = null
            }
            // 每轮读数不再单独落盘：JS 侧在详细日志打开时会把它与判距器内部状态
            // 合成一行写盘（见 feedProximity），合并后一天只需 5 MB 左右；
            // 这里再写一份既重复又会让日志一天内就滚掉。
            proximityAllResults = 0
            emit("xpeng-ble-proximity-rssi", Arguments.createMap().apply {
                putString("mac", mac)
                if (rssi == null) putNull("rssi") else putInt("rssi", rssi)
                putInt("round", proximityRounds)
                // 本轮窗口内收到的原始广播条数：>=1 却 rssi=null 说明回调到了但地址不匹配；
                // 0 说明系统整轮没给我们递送（息屏挂起扫描时正是这种形态）。
                putInt("hits", windowHits)
            })
            scheduleProximityTick()
        }
        proximityTick = tick
        handler.postDelayed(tick, PROXIMITY_WINDOW_MS)
    }

    /** 扫描启停的全部变更都走这里，`reason` 由调用方给，日志里能看出是谁停的。 */
    private fun stopProximityLoop(reason: String) {
        val wasRunning = proximityMac != null
        proximityMac = null
        // 自增序号并取消 150 ms 重启间隙：否则 stop 之后旧 Runnable 还会 startScan
        // （timer 泄漏 + SCAN_FAILED_ALREADY_STARTED）。
        proximityScanSession += 1
        refreshGapRunnable?.let { handler.removeCallbacks(it) }; refreshGapRunnable = null
        refreshingProximity = false
        proximityTick?.let { handler.removeCallbacks(it) }; proximityTick = null
        proximityRefresh?.let { handler.removeCallbacks(it) }; proximityRefresh = null
        try { scanner2?.stopScan(proximityCallback) } catch (_: Exception) {}
        scanner2 = null
        if (wasRunning) XpengLog.log("ble", "scan stop: $reason")
    }

    private fun keystore(): KeyStore = KeyStore.getInstance(ANDROID_KEYSTORE).apply { load(null) }

    /**
     * 取（或首次生成）BLE 材料专用别名下的 AES-256-GCM 键。
     *
     * 别名 `xpeng.ble.v2.v1` 独立于 BYOK 的 `xpeng.ai.v1`，互不影响。
     * 严格区分「别名不存在 / 确认永久失效」与「临时 Keystore 异常」：
     * - 仅在 `!containsAlias` 时生成新 key（且仅写操作重建）；
     * - 仅 `KeyPermanentlyInvalidatedException` / `UnrecoverableKeyException` 等确认
     *   不可恢复的条目才允许删除 alias，且只在写操作时重建；
     * - 临时性 `KeyStoreException` / `ProviderException` / 通用异常严禁删除共享 alias，
     *   直接返回 null，由 [BleMaterialVault] 走安全回退（不崩溃、不落明文）。
     */
    private fun bleVaultKey(forWrite: Boolean): SecretKey? {
        val store = try {
            keystore()
        } catch (_: Exception) {
            return null
        }
        val exists = try {
            store.containsAlias(VAULT_KEY_ALIAS)
        } catch (_: Exception) {
            return null
        }
        if (!exists) {
            if (!forWrite) return null
            return try {
                generateBleVaultKey()
            } catch (_: Exception) {
                null
            }
        }
        val existing = try {
            store.getEntry(VAULT_KEY_ALIAS, null)
        } catch (_: KeyPermanentlyInvalidatedException) {
            return rebuildBleVaultKey(store, forWrite)
        } catch (_: UnrecoverableKeyException) {
            return rebuildBleVaultKey(store, forWrite)
        } catch (_: Exception) {
            // 临时性 KeyStoreException / ProviderException 等：严禁删除共享 alias。
            return null
        }
        if (existing is KeyStore.SecretKeyEntry) {
            return existing.secretKey
        }
        // 条目存在却不是 SecretKeyEntry（损坏条目）：按不可恢复处理，仅写操作重建。
        return rebuildBleVaultKey(store, forWrite)
    }

    private fun rebuildBleVaultKey(store: KeyStore, forWrite: Boolean): SecretKey? {
        runCatching { store.deleteEntry(VAULT_KEY_ALIAS) }
        if (!forWrite) return null
        return try {
            generateBleVaultKey()
        } catch (_: Exception) {
            null
        }
    }

    private fun generateBleVaultKey(): SecretKey {
        val generator = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, ANDROID_KEYSTORE)
        generator.init(
            KeyGenParameterSpec.Builder(
                VAULT_KEY_ALIAS,
                KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT,
            )
                .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                .setKeySize(256)
                .build(),
        )
        return generator.generateKey()
    }

    @ReactMethod fun readBleMaterial(uid: String?, vin: String?, p: Promise) {
        val account = uid
        val vehicle = vin
        if (account.isNullOrBlank() || vehicle.isNullOrBlank()) {
            p.reject("E_BLE_VAULT_INVALID_ARG", "uid and vin are required")
            return
        }
        vaultExecutor.execute {
            try {
                p.resolve(bleVault.read(account, vehicle))
            } catch (_: Throwable) {
                p.reject("E_BLE_VAULT_READ_FAILED", "ble material read failed")
            }
        }
    }

    @ReactMethod fun writeBleMaterial(uid: String?, vin: String?, payloadJson: String?, p: Promise) {
        val account = uid
        val vehicle = vin
        val payload = payloadJson
        if (account.isNullOrBlank() || vehicle.isNullOrBlank() || payload.isNullOrEmpty()) {
            p.reject("E_BLE_VAULT_INVALID_ARG", "uid, vin and payloadJson are required")
            return
        }
        vaultExecutor.execute {
            val ok = try {
                bleVault.write(account, vehicle, payload)
            } catch (_: IllegalArgumentException) {
                p.reject("E_BLE_VAULT_INVALID_ARG", "invalid ble material argument")
                return@execute
            } catch (_: Throwable) {
                p.reject("E_BLE_VAULT_WRITE_FAILED", "ble material write failed")
                return@execute
            }
            if (ok) {
                p.resolve(true)
            } else {
                p.reject("E_BLE_VAULT_WRITE_FAILED", "ble material write failed")
            }
        }
    }

    @ReactMethod fun deleteBleMaterial(uid: String?, vin: String?, p: Promise) {
        val account = uid
        val vehicle = vin
        if (account.isNullOrBlank() || vehicle.isNullOrBlank()) {
            p.reject("E_BLE_VAULT_INVALID_ARG", "uid and vin are required")
            return
        }
        vaultExecutor.execute {
            try {
                if (bleVault.delete(account, vehicle)) {
                    p.resolve(true)
                } else {
                    p.reject("E_BLE_VAULT_DELETE_FAILED", "ble material delete failed")
                }
            } catch (_: Throwable) {
                p.reject("E_BLE_VAULT_DELETE_FAILED", "ble material delete failed")
            }
        }
    }

    @ReactMethod fun clearBleMaterialsForAccount(uid: String?, p: Promise) {
        val account = uid
        if (account.isNullOrBlank()) {
            p.reject("E_BLE_VAULT_INVALID_ARG", "uid is required")
            return
        }
        vaultExecutor.execute {
            try {
                p.resolve(bleVault.clearForAccount(account))
            } catch (_: Throwable) {
                p.reject("E_BLE_VAULT_CLEAR_FAILED", "ble material clear failed")
            }
        }
    }

    @ReactMethod fun retryPendingBleMaterialClears(p: Promise) {
        vaultExecutor.execute {
            try {
                p.resolve(bleVault.retryPendingClears())
            } catch (_: Throwable) {
                p.reject("E_BLE_VAULT_CLEAR_FAILED", "ble material clear failed")
            }
        }
    }

    override fun invalidate() {
        handler.post {
            try { screenReceiver?.let { ctx.unregisterReceiver(it) } } catch (_: Exception) {}
            screenReceiver = null
        }
        handler.post { endScan("Module invalidated")
            links.values.toList().forEach { it.close("Module invalidated") }
            kaTimers.forEach { handler.removeCallbacks(it.runnable) }; kaTimers.clear()
            permissionPromise?.reject("E_INVALIDATED", "Module invalidated"); permissionPromise = null }
        stopProximityLoop("module invalidated")
        stopLinkRssiProbeInternal("module invalidated")
        ioExecutor.shutdown()
        vaultExecutor.shutdown()
        super.invalidate()
    }

    private companion object {
        /**
         * 判距采样窗口：每 1.5 s 汇总一次本轮最强 RSSI。
         *
         * 决策延迟 = (样本数-1) × 窗口 + 停留时间，窗口是唯一能压的项：5 s × 2 + 3 s ≈ 15 s
         * 实测，用户 2026-11-12 明确嫌慢。降到 1.5 s 后是 1.5 s × 2 + 1.5 s = 4.5 s，
         * 而"连续 3 轮够强"的安全判据一字未动（真机静态序列最长只能连跑 2 轮，降到 2 轮
         * 就会误解锁，已用测试固定）。
         *
         * 省电影响很小：扫描模式仍是 BALANCED（控制器自行占空比，与窗口无关），
         * 变的只是 JS 侧汇总频率——3.5 s 多一次唤醒，相对于每轮扫描本身可忽略。
         */
        const val PROXIMITY_WINDOW_MS = 1500L

        /**
         * 连接态 RSSI 探针的默认周期。
         *
         * 取 1.5 s 与判距窗口一致：两遍采样（连接态 / 广播）要对齐比较，
         * 节奏不同就没法逐点对照。探针只在用户手动开启时运行，不影响日常耗电。
         */
        const val PROBE_INTERVAL_MS = 1500L

        /** 等待第二次 onMtuChanged 的有界短兜底；到点有缓存则复用推进，无缓存则失败。 */
        const val MTU_REQUEST_TIMEOUT_MS = 1000L

        /**
         * 判距扫描的重启周期。见 scheduleProximityRefresh 的说明：本机蓝牙栈会把长跑
         * 扫描挂起，只有新启动的扫描才有活跃窗口（2026-11-26 实测）。
         */
        const val PROXIMITY_REFRESH_MS = 30_000L
        /** 重启扫描时 stop 与 start 之间的间隔，避开部分栈对即时重启的注册失败。 */
        const val PROXIMITY_REFRESH_GAP_MS = 150L
        /** BLE 材料保险库专用 AndroidKeyStore 别名（独立于 BYOK 的 `xpeng.ai.v1`）。 */
        const val VAULT_KEY_ALIAS = "xpeng.ble.v2.v1"
        const val ANDROID_KEYSTORE = "AndroidKeyStore"
    }
}
