package com.logiconsole.xpcarinfo.bridge

import android.Manifest
import android.annotation.SuppressLint
import android.content.Intent
import android.content.IntentFilter
import android.content.pm.PackageManager
import android.location.Address
import android.location.Geocoder
import android.location.Location
import android.location.LocationListener
import android.location.LocationManager
import android.net.ConnectivityManager
import android.net.NetworkCapabilities
import android.net.wifi.WifiManager
import android.os.BatteryManager
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.os.PowerManager
import java.util.Locale
import java.util.concurrent.RejectedExecutionException
import java.util.concurrent.SynchronousQueue
import java.util.concurrent.ThreadFactory
import java.util.concurrent.ThreadPoolExecutor
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import com.facebook.react.bridge.Arguments
import com.facebook.react.bridge.Promise
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.bridge.ReactContextBaseJavaModule
import com.facebook.react.bridge.ReactMethod
import com.facebook.react.bridge.WritableMap
import com.facebook.react.modules.core.PermissionAwareActivity
import com.facebook.react.modules.core.PermissionListener

/**
 * 「哪些 WiFi 下、哪些地点附近不自动解闭锁」需要的两样系统能力：读 WiFi 名、读一次坐标。
 *
 * 为什么要单独一个模块：这两样都和蓝牙无关，塞进 `XpengBleModule` 只会让那个已经很长的
 * 类更难读；它们要的权限（定位）也与蓝牙那套 BLUETOOTH_* 完全不同。
 *
 * 省电是这里的硬约束，两个探针的代价差着一个量级：
 * - 读当前 SSID 只查一次系统状态，不占射频、不进定位；
 * - 取坐标会唤醒定位链路。所以 `currentLocation` 先看有没有足够新的 last-known
 *   （通常瞬时返回），没有才做一次限时的单次定位请求，且到点立刻收手。
 * 本模块不持有任何周期性任务，调用方不来问，它就完全不耗电。
 */
@SuppressLint("MissingPermission")
class XpengWifiLocationModule(private val ctx: ReactApplicationContext) :
    ReactContextBaseJavaModule(ctx) {

    override fun getName() = "XpengWifiLocation"

    private val handler = Handler(Looper.getMainLooper())
    private var permissionPromise: Promise? = null

    private class GeocodeEntry(val promise: Promise) {
        val settled = AtomicBoolean(false)
        var timeoutRunnable: Runnable? = null
        var ownsBusy: Boolean = false
    }

    private val geocodeLock = Any()
    private val geocodeBusy = AtomicBoolean(false)
    private val geocodeInvalidated = AtomicBoolean(false)
    private val pendingGeocodeFinishes = mutableSetOf<GeocodeEntry>()
    /** 无队列单线程：busy 时新请求直接 settle(null)，绝不排队囤积坐标/闭包/Promise。 */
    private val geocodeExecutor: ThreadPoolExecutor = ThreadPoolExecutor(
        0,
        1,
        60L,
        TimeUnit.SECONDS,
        SynchronousQueue<Runnable>(),
        ThreadFactory { runnable ->
            Thread(runnable, "xpeng-reverse-geocode").apply { isDaemon = true }
        },
    )

    @ReactMethod fun addListener(name: String) = Unit
    @ReactMethod fun removeListeners(count: Double) = Unit

    /**
     * 读 WiFi 名与坐标的前提是定位权限：Android 10 起 SSID 被当作位置信息，没权限只回占位串。
     *
     * 判定标准是**精确或粗略任一已授予**，不是两个都要。Android 12 起系统的位置权限是
     * 二选一：用户可以在对话框里只给「大致位置」，也可以只给精确位置。原实现要求两个都
     * granted，于是只要用户选过其中一种（2026-11-15 实测 K60 上 FINE=granted、
     * COARSE=denied），`missingLocation()` 就永远非空、`currentLocation` 直接返回 null，
     * 坐标例外被当成「拿不到定位」；而 ble.ts 把拿不到定位按抑制处理（`unknown`），
     * 结果是：配了坐标例外的用户**只要在家就永远不会自动解锁**，界面上看不出原因。
     */
    private fun locationPermissions(): Array<String> = if (Build.VERSION.SDK_INT >= 31) arrayOf(
        Manifest.permission.ACCESS_FINE_LOCATION,
        Manifest.permission.ACCESS_COARSE_LOCATION,
    ) else arrayOf(Manifest.permission.ACCESS_FINE_LOCATION)

    /** 还缺哪些权限——只有「一个都没授予」才算缺，二选一授予已经够用。 */
    private fun missingLocation(): List<String> {
        val all = locationPermissions().toList()
        if (all.any { ctx.checkSelfPermission(it) == PackageManager.PERMISSION_GRANTED }) return emptyList()
        return all
    }

    /**
     * 有没有**精确定位**。抑制功能真正依赖的是它，不是「任一权限」。
     *
     * 只有粗略位置时两件事都不可靠：
     * 1. 读不到 WiFi 名——Android 把 SSID 当位置敏感字段，`connectionInfo` 只回
     *    `<unknown ssid>`，WiFi 例外等于失效（见 `currentSsid` 的说明）。
     * 2. 坐标精度是城市街区级（约 1~3 km），而地点规则的半径通常只有几百米，
     *    判定结果没有意义——要么该挡不挡，要么不该挡却挡。
     * 所以缺精确权限时**放弃抑制**（当作没有规则），而不是拿粗略位置硬算。
     */
    private fun hasPreciseLocation(): Boolean =
        ctx.checkSelfPermission(Manifest.permission.ACCESS_FINE_LOCATION) == PackageManager.PERMISSION_GRANTED

    private fun locationEnabled(): Boolean {
        val lm = ctx.getSystemService(LocationManager::class.java) ?: return false
        return try {
            if (Build.VERSION.SDK_INT >= 28) lm.isLocationEnabled
            else lm.isProviderEnabled(LocationManager.GPS_PROVIDER) || lm.isProviderEnabled(LocationManager.NETWORK_PROVIDER)
        } catch (_: Exception) {
            false
        }
    }

    private fun status(): WritableMap = Arguments.createMap().apply {
        putBoolean("granted", missingLocation().isEmpty())
        // 系统定位开关关着时，即便权限齐全也读不到真实 SSID、也取不到坐标。
        // 界面要把这件事说出来，否则用户会以为名单生效了而实际一直不生效。
        putBoolean("locationEnabled", locationEnabled())
        // 只有粗略位置时抑制不可用：界面据此提示用户去给精确定位，
        // 否则用户会以为规则生效了而实际被静默忽略。
        putBoolean("precise", hasPreciseLocation())
        putArray("missing", Arguments.fromList(missingLocation()))
    }

    @ReactMethod fun permissionStatus(p: Promise) { p.resolve(status()) }

    @ReactMethod fun requestPermissions(p: Promise) {
        handler.post {
            if (missingLocation().isEmpty()) { p.resolve(status()); return@post }
            if (permissionPromise != null) { p.reject("E_BUSY", "Permission request pending"); return@post }
            val activity = ctx.currentActivity as? PermissionAwareActivity
            if (activity == null) { p.reject("E_ACTIVITY", "No activity for permission request"); return@post }
            permissionPromise = p
            activity.requestPermissions(missingLocation().toTypedArray(), 9023, PermissionListener { code, _, _ ->
                if (code != 9023) false else {
                    permissionPromise?.resolve(status()); permissionPromise = null; true
                }
            })
        }
    }

    /**
     * 当前连着的 WiFi 名。拿不到时回空串而不是 `<unknown ssid>`：占位串是系统的"读不到"，
     * 若原样上抛，JS 侧还要再识别一次同一个约定的字符串。
     *
     * 用已弃用的 `WifiManager.connectionInfo` 而不是 `ConnectivityManager` 的
     * `NetworkCapabilities.transportInfo`：2026-11-12 在 Pixel 4a / Android 13 / targetSdk 36
     * 上实测，同一个 Wi-Fi 下前者回 `"Logic"`、后者回 `<unknown ssid>`（netId=-1），后者是
     * 系统按位置敏感字段脱敏后的结果，拿它做判定等于名单永远不生效。官方对这条旧 API 的
     * 说明也是「继续可用」。仍需 `ACCESS_FINE_LOCATION` + 系统定位开关打开。
     */
    @ReactMethod fun currentSsid(p: Promise) {
        handler.post {
            val raw = try {
                @Suppress("DEPRECATION")
                ctx.getSystemService(WifiManager::class.java)?.connectionInfo?.ssid
            } catch (_: Exception) { null }
            p.resolve(unquote(raw) ?: "")
        }
    }

    /**
     * 取一次坐标，`null` 表示取不到。
     *
     * @param maxAgeMs 缓存定位的新鲜度门槛：超过它就去要一次新定位，**而不是**判成没有位置。
     * @param timeoutMs 允许这次定位最多占用多久；`<= 0` 表示不等待、只可能用缓存。
     *
     * 2026-11-12 真机故障：原实现把超过 maxAgeMs 的 last-known 直接丢弃并返回 null。
     * 人静止在家时系统不再更新 last-known（实测同一个点停了 4.4 小时、provider 全是 OFF），
     * 于是「静止」被误判成「不知道在哪」，按 100 m 半径记录的规则永不命中，车辆在半径内
     * 仍反复解闭锁。陈旧只说明该去要一次新定位——实测主动请求 4 秒内就能返回。
     */
    @ReactMethod fun currentLocation(maxAgeMs: Double, timeoutMs: Double, p: Promise) {
        handler.post {
            if (missingLocation().isNotEmpty() || !locationEnabled() || !hasPreciseLocation()) { p.resolve(null); return@post }
            val lm = ctx.getSystemService(LocationManager::class.java)
            if (lm == null) { p.resolve(null); return@post }
            val maxAge = maxAgeMs.toLong().coerceIn(0L, 6 * 3600_000L)
            val newest = newestLastKnown(lm)
            val age = newest?.let { System.currentTimeMillis() - it.time }
            if (newest != null && age != null && age <= maxAge) {
                p.resolve(toMap(newest))
                return@post
            }
            if (timeoutMs <= 0) { p.resolve(null); return@post }
            // 缓存过期或没有缓存：要一次新的。拿不到再退回缓存（比"不知道在哪"更有用，
            // 距离判定本身会把远点排除掉，不存在"旧点导致误挡"的风险）。
            requestOnce(lm, timeoutMs.toLong().coerceIn(500L, 30_000L)) { fix ->
                p.resolve((fix ?: newest)?.let(::toMap))
            }
        }
    }

    private fun newestLastKnown(lm: LocationManager): Location? {
        var best: Location? = null
        for (provider in lm.allProviders) {
            val loc = try { lm.getLastKnownLocation(provider) } catch (_: Exception) { null } ?: continue
            if (best == null || loc.time > best.time) best = loc
        }
        return best
    }

    private fun toMap(location: Location) = Arguments.createMap().apply {
        putDouble("lat", location.latitude)
        putDouble("lon", location.longitude)
        putDouble("accuracyM", if (location.hasAccuracy()) location.accuracy.toDouble() else 0.0)
        putDouble("timeMs", location.time.toDouble())
    }

    /**
     * 单次定位：向所有已启用的 provider 各挂一个一次性回调，谁先给出定位就用谁，到点全撤。
     * 用 `requestSingleUpdate` 而不是持续 `requestLocationUpdates`——本功能只在判距动作
     * 发生的那一瞬需要位置，持续监听是纯耗电。
     */
    private fun requestOnce(lm: LocationManager, timeoutMs: Long, done: (Location?) -> Unit) {
        val providers = ArrayList<String>()
        for (provider in listOf(LocationManager.GPS_PROVIDER, LocationManager.NETWORK_PROVIDER)) {
            if (try { lm.isProviderEnabled(provider) } catch (_: Exception) { false }) providers.add(provider)
        }
        if (providers.isEmpty()) { done(null); return }

        var settled = false
        val listeners = ArrayList<LocationListener>()
        lateinit var timeout: Runnable

        fun finish(location: Location?) {
            if (settled) return
            settled = true
            handler.removeCallbacks(timeout)
            listeners.forEach { listener -> try { lm.removeUpdates(listener) } catch (_: Exception) {} }
            listeners.clear()
            done(location)
        }

        timeout = Runnable { finish(null) }
        for (provider in providers) {
            val listener = object : LocationListener {
                override fun onLocationChanged(location: Location) { handler.post { finish(location) } }
                override fun onProviderEnabled(provider: String) = Unit
                override fun onProviderDisabled(provider: String) = Unit
                override fun onStatusChanged(provider: String?, status: Int, extras: Bundle?) = Unit
            }
            listeners.add(listener)
            try {
                @Suppress("DEPRECATION")
                lm.requestSingleUpdate(provider, listener, Looper.getMainLooper())
            } catch (_: Exception) {
                listeners.remove(listener)
            }
        }
        if (listeners.isEmpty()) { done(null); return }
        handler.postDelayed(timeout, timeoutMs)
    }

    /**
     * 手机电量与充电态：只用粘性广播 `ACTION_BATTERY_CHANGED`，无需任何权限，
     * 不弹窗、不持有监听；异常时回 null 由 JS 侧降级为未知。
     */
    @ReactMethod fun deviceBattery(p: Promise) {
        try {
            val intent = ctx.registerReceiver(null, IntentFilter(Intent.ACTION_BATTERY_CHANGED))
            if (intent == null) { p.resolve(null); return }
            val level = intent.getIntExtra(BatteryManager.EXTRA_LEVEL, -1)
            val scale = intent.getIntExtra(BatteryManager.EXTRA_SCALE, -1)
            val status = intent.getIntExtra(BatteryManager.EXTRA_STATUS, -1)
            val out = Arguments.createMap()
            if (level >= 0 && scale > 0) {
                out.putDouble("level", ((level * 100.0) / scale).coerceIn(0.0, 100.0))
            } else {
                out.putNull("level")
            }
            if (status == -1) {
                out.putNull("isCharging")
            } else {
                out.putBoolean(
                    "isCharging",
                    status == BatteryManager.BATTERY_STATUS_CHARGING || status == BatteryManager.BATTERY_STATUS_FULL,
                )
            }
            p.resolve(out)
        } catch (_: Exception) {
            p.resolve(null)
        }
    }

    /** 当前网络传输类型：wifi / cellular / none（只读系统状态，无危险权限，不阻塞主线程）。 */
    @ReactMethod fun networkTransport(p: Promise) {
        try {
            val cm = ctx.getSystemService(ConnectivityManager::class.java)
            val network = cm?.activeNetwork
            val caps = if (network != null) cm?.getNetworkCapabilities(network) else null
            val transport = when {
                caps == null -> "none"
                caps.hasTransport(NetworkCapabilities.TRANSPORT_WIFI) -> "wifi"
                caps.hasTransport(NetworkCapabilities.TRANSPORT_CELLULAR) -> "cellular"
                else -> "none"
            }
            p.resolve(transport)
        } catch (_: Exception) {
            p.resolve("none")
        }
    }

    /** 是否已忽略电池优化（API 23+ 兼容保护；低版本/异常回 false，不弹系统设置页）。 */
    @ReactMethod fun isIgnoringBatteryOptimizations(p: Promise) {
        try {
            if (Build.VERSION.SDK_INT >= 23) {
                val pm = ctx.getSystemService(PowerManager::class.java)
                p.resolve(pm?.isIgnoringBatteryOptimizations(ctx.packageName) == true)
            } else {
                p.resolve(false)
            }
        } catch (_: Exception) {
            p.resolve(false)
        }
    }

    /** 逆地理地址中文格式化；任何失败返回 null（绝不记录坐标或地址原文）。 */
    private fun formatAddress(addresses: List<Address>?): String? {
        val first = addresses?.firstOrNull() ?: return null
        val line = try { first.getAddressLine(0)?.trim() } catch (_: Exception) { null }
        if (!line.isNullOrEmpty()) return line
        val parts = listOfNotNull(first.locality, first.subLocality, first.thoroughfare, first.subThoroughfare)
            .map { it.trim() }
            .filter { it.isNotEmpty() }
            .distinct()
        return if (parts.isEmpty()) null else parts.joinToString("")
    }

    /**
     * 模块销毁：同一把 geocodeLock 串行化置 invalidated，并通过 entry.settled CAS 原子夺取
     * 全部 pending 的结算权；成功夺取的条目在锁外执行 removeCallbacks + promise.resolve(null)，
     * 随后 shutdownNow/super.invalidate，确保销毁后成功回调无法抢先把地址回传给 JS。
     */
    override fun invalidate() {
        val grabbed = mutableListOf<Pair<GeocodeEntry, Runnable?>>()
        synchronized(geocodeLock) {
            geocodeInvalidated.set(true)
            for (entry in pendingGeocodeFinishes) {
                if (entry.settled.compareAndSet(false, true)) {
                    val timeout = entry.timeoutRunnable
                    entry.timeoutRunnable = null
                    entry.ownsBusy = false
                    grabbed.add(entry to timeout)
                }
            }
            pendingGeocodeFinishes.clear()
            geocodeBusy.set(false)
        }
        for ((entry, timeout) in grabbed) {
            timeout?.let { handler.removeCallbacks(it) }
            runCatching { entry.promise.resolve(null) }
        }
        runCatching { geocodeExecutor.shutdownNow() }
        super.invalidate()
    }

    /**
     * 可选逆地理编码：校验坐标合法性后按系统版本走 API 33+ 异步回调或低版本后台线程同步调用。
     * 独立超时（默认 5s、上限 8s）与全异常捕获：无 Geocoder/GMS/国产 ROM 无服务、超时或异常一律
     * 静默 resolve(null)，绝不 reject 阻断其余位置信息；所有路径统一走 finish，锁内 CAS 保证
     * Promise 至多 resolve 一次并移除超时回调；低版本使用无队列单线程 + busy 拒绝并发。
     * 检查 invalidated → 注册 pending → postDelayed → 发起 API 33/提交执行器全部在同一把
     * geocodeLock 内串行化；invalidate 抢先完成后绝不 postDelayed、调用 Geocoder 或回传地址。
     */
    @ReactMethod fun reverseGeocode(lat: Double, lon: Double, timeoutMs: Double, p: Promise) {
        val entry = GeocodeEntry(p)
        fun finish(rawResult: String?) {
            var claimed = false
            synchronized(geocodeLock) {
                pendingGeocodeFinishes.remove(entry)
                if (entry.settled.compareAndSet(false, true)) {
                    claimed = true
                    if (entry.ownsBusy) {
                        entry.ownsBusy = false
                        geocodeBusy.set(false)
                    }
                }
            }
            if (!claimed) return
            if (Thread.holdsLock(geocodeLock)) {
                // 极端同步回调发生在注册锁内时，延后到锁外通过 deliver 清理/结算 Promise。
                handler.post { deliver(entry, rawResult) }
            } else {
                deliver(entry, rawResult)
            }
        }

        var resolveNull = false
        synchronized(geocodeLock) {
            if (geocodeInvalidated.get()) {
                resolveNull = true
            } else if (!lat.isFinite() || !lon.isFinite() || lat < -90.0 || lat > 90.0 || lon < -180.0 || lon > 180.0) {
                resolveNull = true
            } else {
                val geocoderPresent = try {
                    Geocoder.isPresent()
                } catch (_: Exception) {
                    false
                }
                if (!geocoderPresent) {
                    resolveNull = true
                } else if (!geocodeBusy.compareAndSet(false, true)) {
                    resolveNull = true
                } else {
                    entry.ownsBusy = true
                    try {
                        val geocoder = Geocoder(ctx, Locale.SIMPLIFIED_CHINESE)
                        val timeout = if (timeoutMs.isFinite() && timeoutMs > 0) {
                            timeoutMs.toLong().coerceIn(500L, 8_000L)
                        } else {
                            5_000L
                        }
                        val timeoutTask = Runnable { finish(null) }
                        entry.timeoutRunnable = timeoutTask
                        pendingGeocodeFinishes.add(entry)
                        handler.postDelayed(timeoutTask, timeout)
                        if (Build.VERSION.SDK_INT >= 33) {
                            geocoder.getFromLocation(lat, lon, 1, object : Geocoder.GeocodeListener {
                                override fun onGeocode(addresses: MutableList<Address>) {
                                    val formatted = try {
                                        formatAddress(addresses)
                                    } catch (_: Exception) {
                                        null
                                    }
                                    finish(formatted)
                                }

                                override fun onError(errorMessage: String?) {
                                    finish(null)
                                }
                            })
                        } else {
                            try {
                                geocodeExecutor.execute {
                                    synchronized(geocodeLock) {
                                        if (geocodeInvalidated.get() || entry.settled.get()) return@execute
                                    }
                                    val result = try {
                                        @Suppress("DEPRECATION")
                                        formatAddress(geocoder.getFromLocation(lat, lon, 1))
                                    } catch (_: Exception) {
                                        null
                                    }
                                    finish(result)
                                }
                            } catch (_: RejectedExecutionException) {
                                resolveNull = true
                            }
                        }
                    } catch (_: Exception) {
                        resolveNull = true
                    }
                }
            }
        }
        if (resolveNull) {
            finish(null)
        }
    }

    /**
     * 统一结算入口：先摘除超时回调，再在 geocodeLock 内按 invalidated 决定结果并直接 resolve；
     * 检查与 resolve 处于同一临界区，消除投递/清理期间 invalidate 插入导致销毁后回传地址的间隙。
     */
    private fun deliver(entry: GeocodeEntry, rawResult: String?) {
        entry.timeoutRunnable?.let { handler.removeCallbacks(it) }
        synchronized(geocodeLock) {
            entry.timeoutRunnable = null
            val finalResult = if (geocodeInvalidated.get()) null else rawResult
            entry.promise.resolve(finalResult)
        }
    }

    /** 去掉系统给 SSID 加的双引号；`<unknown ssid>`、空串一律当作"读不到"。 */
    private fun unquote(raw: String?): String? {
        if (raw == null) return null
        var value = raw.trim()
        if (value.length >= 2 && value.startsWith("\"") && value.endsWith("\"")) value = value.substring(1, value.length - 1)
        value = value.trim()
        if (value.isEmpty() || value == "<unknown ssid>" || value == "0x") return null
        return value
    }
}