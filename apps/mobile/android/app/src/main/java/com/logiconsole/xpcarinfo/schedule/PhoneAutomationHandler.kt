package com.logiconsole.xpcarinfo.schedule

import android.Manifest
import android.bluetooth.BluetoothDevice
import android.bluetooth.BluetoothManager
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.content.pm.PackageManager
import android.location.LocationManager
import android.net.ConnectivityManager
import android.net.Network
import android.net.NetworkCapabilities
import android.net.wifi.WifiManager
import android.os.BatteryManager
import android.os.Build

/**
 * 手机本地事件自动化处理器（Issue #78 / T3b）。
 *
 * 负责：
 * - Wi-Fi / 蓝牙 / 充电 / 电量动态监听（全部动态注册，零静态 receiver）；
 * - Wi-Fi 读取前校验精确定位权限与系统定位开关，缺失时返回
 *   `unavailable_no_permission` 并降级到 networkTransport（wifi / cellular / none），
 *   绝不把空 SSID / `<unknown ssid>` 误判为离开指定 Wi-Fi；
 * - 蓝牙读取与 ACL 监听前校验 Android 12+ BLUETOOTH_CONNECT 权限，缺失安全返回结构化状态；
 * - 电量阈值边沿 + 滞回去抖，首次粘性广播只建立基线不误触发；
 * - 命中事件同步写入 [AutomationEventHistoryStore] 唯一写者单例，并经
 *   [AutomationTriggerDispatcher] 分发。
 */
object PhoneAutomationHandler {
    const val EVENT_WIFI_CONNECTED = "wifi.connected"
    const val EVENT_WIFI_DISCONNECTED = "wifi.disconnected"
    const val EVENT_BLUETOOTH_CONNECTED = "bluetooth.connected"
    const val EVENT_BLUETOOTH_DISCONNECTED = "bluetooth.disconnected"
    const val EVENT_CHARGING_STARTED = "charging.started"
    const val EVENT_CHARGING_STOPPED = "charging.stopped"
    const val EVENT_BATTERY_BELOW = "battery.below"
    const val EVENT_BATTERY_ABOVE = "battery.above"

    const val STATUS_GRANTED = "granted"
    const val STATUS_UNAVAILABLE_NO_PERMISSION = "unavailable_no_permission"
    const val STATUS_LOCATION_DISABLED = "location_disabled"
    const val STATUS_UNSUPPORTED = "unsupported"

    const val SOURCE_PHONE = "phone"
    const val BATTERY_HYSTERESIS_PERCENT = 2.0

    val VALID_EVENT_TYPES: Set<String> = setOf(
        EVENT_WIFI_CONNECTED,
        EVENT_WIFI_DISCONNECTED,
        EVENT_BLUETOOTH_CONNECTED,
        EVENT_BLUETOOTH_DISCONNECTED,
        EVENT_CHARGING_STARTED,
        EVENT_CHARGING_STOPPED,
        EVENT_BATTERY_BELOW,
        EVENT_BATTERY_ABOVE,
    )

    data class PermissionStatus(
        val granted: Boolean,
        val status: String,
    )

    data class PairedBluetoothDevice(
        val name: String,
        val address: String,
        val bonded: Boolean = true,
    )

    data class PairedBluetoothDevicesResult(
        val status: String,
        val devices: List<PairedBluetoothDevice>,
    )

    data class BluetoothDeviceTarget(
        val address: String? = null,
        val name: String? = null,
    )

    data class BatteryThreshold(
        val direction: String,
        val thresholdPercent: Double,
    )

    data class PhoneEventListenerConfig(
        val wifi: Boolean = false,
        val bluetooth: Boolean = false,
        val charging: Boolean = false,
        val battery: Boolean = false,
        val wifiSsids: List<String> = emptyList(),
        val bluetoothDevices: List<BluetoothDeviceTarget> = emptyList(),
        val batteryThresholds: List<BatteryThreshold> = emptyList(),
    ) {
        val wifiActive: Boolean get() = wifi || wifiSsids.isNotEmpty()
        val bluetoothActive: Boolean get() = bluetooth || bluetoothDevices.isNotEmpty()
        val batteryActive: Boolean get() = battery || batteryThresholds.isNotEmpty()

        fun normalized(): PhoneEventListenerConfig {
            val cleanedSsids = wifiSsids.mapNotNull { sanitizeSsid(it) }.distinct()
            val cleanedDevices = bluetoothDevices.mapNotNull { target ->
                val address = normalizeAddress(target.address)
                val name = target.name?.trim().orEmpty()
                if (address.isEmpty() && name.isEmpty()) {
                    null
                } else {
                    BluetoothDeviceTarget(
                        address = address.takeIf { it.isNotEmpty() },
                        name = name.takeIf { it.isNotEmpty() },
                    )
                }
            }.distinct()
            val cleanedThresholds = batteryThresholds.filter {
                (it.direction == "below" || it.direction == "above") &&
                    it.thresholdPercent.isFinite() &&
                    it.thresholdPercent >= 0.0 &&
                    it.thresholdPercent <= 100.0
            }.distinct()
            return PhoneEventListenerConfig(
                wifi = wifi || cleanedSsids.isNotEmpty(),
                bluetooth = bluetooth || cleanedDevices.isNotEmpty(),
                charging = charging,
                battery = battery || cleanedThresholds.isNotEmpty(),
                wifiSsids = cleanedSsids,
                bluetoothDevices = cleanedDevices,
                batteryThresholds = cleanedThresholds,
            )
        }
    }

    data class WifiSnapshot(
        val ssid: String?,
        val transport: String,
        val status: String,
        val degraded: Boolean,
    )

    data class BatteryReading(
        val percent: Double?,
        val charging: Boolean?,
    )

    data class BluetoothDeviceEvent(
        val connected: Boolean,
        val address: String,
        val name: String,
    )

    data class BatteryThresholdCrossing(
        val direction: String,
        val thresholdPercent: Double,
        val batteryPercent: Double,
    )

    /** 纯逻辑：定位权限 + 系统定位开关映射。 */
    fun locationPermissionStatus(fineGranted: Boolean, locationEnabled: Boolean): PermissionStatus = when {
        !fineGranted -> PermissionStatus(false, STATUS_UNAVAILABLE_NO_PERMISSION)
        !locationEnabled -> PermissionStatus(false, STATUS_LOCATION_DISABLED)
        else -> PermissionStatus(true, STATUS_GRANTED)
    }

    fun bluetoothPermissionStatus(hasConnectPermission: Boolean): PermissionStatus =
        if (hasConnectPermission) {
            PermissionStatus(true, STATUS_GRANTED)
        } else {
            PermissionStatus(false, STATUS_UNAVAILABLE_NO_PERMISSION)
        }

    fun notificationsPermissionStatus(granted: Boolean): PermissionStatus =
        if (granted) PermissionStatus(true, STATUS_GRANTED)
        else PermissionStatus(false, STATUS_UNAVAILABLE_NO_PERMISSION)

    fun sanitizeSsid(raw: String?): String? {
        val trimmed = raw?.trim().orEmpty()
        if (trimmed.isEmpty()) return null
        val lower = trimmed.lowercase()
        if (lower == "<unknown ssid>" || lower == "unknown" || lower == "0x" || trimmed == "0") {
            return null
        }
        val unquoted = if (trimmed.length >= 2 && trimmed.startsWith("\"") && trimmed.endsWith("\"")) {
            trimmed.substring(1, trimmed.length - 1).trim()
        } else {
            trimmed
        }
        if (unquoted.isEmpty() || unquoted.equals("<unknown ssid>", ignoreCase = true)) return null
        return unquoted
    }

    fun normalizeTransport(raw: String?): String = when (raw?.trim()?.lowercase()) {
        "wifi" -> "wifi"
        "cellular" -> "cellular"
        else -> "none"
    }

    fun normalizeAddress(raw: String?): String = raw?.trim()?.uppercase().orEmpty()

    /**
     * Wi-Fi 读取结果归一化：缺精确定位权限或定位开关关闭时返回
     * `unavailable_no_permission` 且 SSID 置空，仅保留 networkTransport 降级判断。
     */
    fun resolveWifiSnapshot(
        fineGranted: Boolean,
        locationEnabled: Boolean,
        rawSsid: String?,
        rawTransport: String?,
    ): WifiSnapshot {
        val transport = normalizeTransport(rawTransport)
        if (!fineGranted || !locationEnabled) {
            return WifiSnapshot(
                ssid = null,
                transport = transport,
                status = STATUS_UNAVAILABLE_NO_PERMISSION,
                degraded = true,
            )
        }
        if (transport != "wifi") {
            return WifiSnapshot(
                ssid = null,
                transport = transport,
                status = STATUS_GRANTED,
                degraded = false,
            )
        }
        val ssid = sanitizeSsid(rawSsid)
        return if (ssid == null) {
            WifiSnapshot(
                ssid = null,
                transport = transport,
                status = "unavailable",
                degraded = true,
            )
        } else {
            WifiSnapshot(
                ssid = ssid,
                transport = transport,
                status = STATUS_GRANTED,
                degraded = false,
            )
        }
    }

    fun queryPairedBluetoothDevices(
        hasConnectPermission: Boolean,
        bondedProvider: () -> Set<PairedBluetoothDevice>?,
    ): PairedBluetoothDevicesResult {
        if (!hasConnectPermission) {
            return PairedBluetoothDevicesResult(STATUS_UNAVAILABLE_NO_PERMISSION, emptyList())
        }
        return try {
            val raw = bondedProvider()
                ?: return PairedBluetoothDevicesResult(STATUS_UNSUPPORTED, emptyList())
            val devices = raw.mapNotNull { device ->
                val address = normalizeAddress(device.address)
                val name = device.name.trim().ifEmpty { address }
                if (address.isEmpty() && name.isEmpty()) {
                    null
                } else {
                    PairedBluetoothDevice(name = name, address = address, bonded = device.bonded)
                }
            }.sortedWith(compareBy({ it.name.lowercase() }, { it.address }))
            PairedBluetoothDevicesResult(STATUS_GRANTED, devices)
        } catch (_: SecurityException) {
            PairedBluetoothDevicesResult(STATUS_UNAVAILABLE_NO_PERMISSION, emptyList())
        } catch (_: Exception) {
            PairedBluetoothDevicesResult(STATUS_UNSUPPORTED, emptyList())
        }
    }

    fun matchesBluetoothTargets(
        targets: List<BluetoothDeviceTarget>,
        address: String?,
        name: String?,
    ): Boolean {
        if (targets.isEmpty()) return true
        val currentAddress = normalizeAddress(address)
        val currentName = name?.trim().orEmpty()
        if (currentAddress.isEmpty() && currentName.isEmpty()) return false
        return targets.any { target ->
            val targetAddress = normalizeAddress(target.address)
            val targetName = target.name?.trim().orEmpty()
            (targetAddress.isNotEmpty() &&
                currentAddress.isNotEmpty() &&
                targetAddress == currentAddress) ||
                (targetName.isNotEmpty() &&
                    currentName.isNotEmpty() &&
                    targetName.equals(currentName, ignoreCase = true))
        }
    }

    fun matchesWifiSsid(targets: List<String>, ssid: String?): Boolean {
        val normalizedTargets = targets.mapNotNull { sanitizeSsid(it) }
        if (normalizedTargets.isEmpty()) return true
        val current = sanitizeSsid(ssid) ?: return false
        return normalizedTargets.any { it == current }
    }

    fun matchesBatteryThreshold(
        thresholds: List<BatteryThreshold>,
        direction: String?,
        thresholdPercent: Double?,
    ): Boolean {
        if (thresholds.isEmpty()) return true
        if (direction == null || thresholdPercent == null || !thresholdPercent.isFinite()) {
            return false
        }
        return thresholds.any {
            it.direction == direction &&
                kotlin.math.abs(it.thresholdPercent - thresholdPercent) < 1e-6
        }
    }

    /** 统一事件过滤：Wi-Fi 空/未知 SSID 绝不命中离开指定 Wi-Fi；蓝牙按目标设备过滤。 */
    fun shouldEmitPhoneEvent(
        eventType: String,
        payload: Map<String, Any?>,
        config: PhoneEventListenerConfig,
    ): Boolean {
        val normalized = config.normalized()
        return when (eventType) {
            EVENT_WIFI_CONNECTED -> {
                if (!normalized.wifiActive) return false
                val ssid = sanitizeSsid(payload["ssid"] as? String)
                if (normalized.wifiSsids.isEmpty()) return true
                ssid != null && matchesWifiSsid(normalized.wifiSsids, ssid)
            }
            EVENT_WIFI_DISCONNECTED -> {
                if (!normalized.wifiActive) return false
                if (normalized.wifiSsids.isEmpty()) return true
                val ssid = sanitizeSsid(
                    (payload["ssid"] as? String) ?: (payload["previousSsid"] as? String),
                )
                ssid != null && matchesWifiSsid(normalized.wifiSsids, ssid)
            }
            EVENT_BLUETOOTH_CONNECTED, EVENT_BLUETOOTH_DISCONNECTED -> {
                if (!normalized.bluetoothActive) return false
                matchesBluetoothTargets(
                    normalized.bluetoothDevices,
                    payload["deviceAddress"] as? String,
                    payload["deviceName"] as? String,
                )
            }
            EVENT_CHARGING_STARTED, EVENT_CHARGING_STOPPED -> normalized.charging
            EVENT_BATTERY_BELOW, EVENT_BATTERY_ABOVE -> {
                if (!normalized.batteryActive) return false
                val direction = when (eventType) {
                    EVENT_BATTERY_BELOW -> "below"
                    else -> "above"
                }
                val payloadDirection = (payload["direction"] as? String) ?: direction
                if (payloadDirection != direction) return false
                val threshold = (payload["thresholdPercent"] as? Number)?.toDouble()
                matchesBatteryThreshold(normalized.batteryThresholds, direction, threshold)
            }
            else -> false
        }
    }

    /** 电量阈值边沿去抖：首次读数只建基线；滞回区间防止阈值附近抖动重复连发。 */
    class BatteryEdgeTracker(thresholds: List<BatteryThreshold>) {
        private data class Key(
            val direction: String,
            val thresholdPercent: Double,
        )

        private data class State(
            val threshold: BatteryThreshold,
            var latched: Boolean = false,
        )

        private val states = LinkedHashMap<Key, State>()
        private var initialized = false
        private var lastPercent: Double? = null

        init {
            for (threshold in thresholds) {
                states[Key(threshold.direction, threshold.thresholdPercent)] = State(threshold)
            }
        }

        /** 热更新阈值：保留未变更阈值的既有 State（含滞回锁存状态）。 */
        fun updateThresholds(thresholds: List<BatteryThreshold>) {
            val next = LinkedHashMap<Key, State>()
            for (threshold in thresholds) {
                val key = Key(threshold.direction, threshold.thresholdPercent)
                val existing = states[key]
                if (existing != null) {
                    next[key] = existing
                } else {
                    next[key] = State(
                        threshold = threshold,
                        latched = if (initialized) initialLatched(threshold, lastPercent) else false,
                    )
                }
            }
            states.clear()
            states.putAll(next)
        }

        fun prime(percent: Double?) {
            val normalized = normalizePercent(percent)
            if (normalized == null) {
                initialized = false
                lastPercent = null
                for (state in states.values) state.latched = false
                return
            }
            initialized = true
            lastPercent = normalized
            for (state in states.values) {
                state.latched = initialLatched(state.threshold, normalized)
            }
        }

        fun observe(percent: Double): List<BatteryThresholdCrossing> {
            val current = normalizePercent(percent) ?: return emptyList()
            if (!initialized || lastPercent == null) {
                prime(current)
                return emptyList()
            }
            val previous = lastPercent ?: return emptyList()
            lastPercent = current
            val crossings = ArrayList<BatteryThresholdCrossing>()
            for (state in states.values) {
                val threshold = state.threshold
                when (threshold.direction) {
                    "below" -> {
                        val resetAt = minOf(
                            100.0,
                            threshold.thresholdPercent + BATTERY_HYSTERESIS_PERCENT,
                        )
                        if (!state.latched &&
                            previous >= threshold.thresholdPercent &&
                            current < threshold.thresholdPercent
                        ) {
                            state.latched = true
                            crossings.add(
                                BatteryThresholdCrossing(
                                    direction = "below",
                                    thresholdPercent = threshold.thresholdPercent,
                                    batteryPercent = current,
                                ),
                            )
                        } else if (state.latched && current >= resetAt) {
                            state.latched = false
                        }
                    }
                    "above" -> {
                        val resetAt = maxOf(
                            0.0,
                            threshold.thresholdPercent - BATTERY_HYSTERESIS_PERCENT,
                        )
                        if (!state.latched &&
                            previous <= threshold.thresholdPercent &&
                            current > threshold.thresholdPercent
                        ) {
                            state.latched = true
                            crossings.add(
                                BatteryThresholdCrossing(
                                    direction = "above",
                                    thresholdPercent = threshold.thresholdPercent,
                                    batteryPercent = current,
                                ),
                            )
                        } else if (state.latched && current <= resetAt) {
                            state.latched = false
                        }
                    }
                }
            }
            return crossings
        }

        private fun initialLatched(threshold: BatteryThreshold, percent: Double?): Boolean =
            when {
                percent == null -> false
                threshold.direction == "below" -> percent < threshold.thresholdPercent
                threshold.direction == "above" -> percent > threshold.thresholdPercent
                else -> false
            }

        private fun normalizePercent(percent: Double?): Double? =
            percent?.takeIf { it.isFinite() }?.coerceIn(0.0, 100.0)
    }

    /** 充断电边沿：首次粘性初值只建基线，状态不变不重复发事件。 */
    class ChargingEdgeTracker {
        private var initialized = false
        private var lastCharging: Boolean? = null

        fun prime(charging: Boolean?) {
            initialized = true
            lastCharging = charging
        }

        fun observe(charging: Boolean): String? {
            if (!initialized) {
                prime(charging)
                return null
            }
            val previous = lastCharging
            lastCharging = charging
            if (previous == null) return null
            return when {
                !previous && charging -> EVENT_CHARGING_STARTED
                previous && !charging -> EVENT_CHARGING_STOPPED
                else -> null
            }
        }
    }

    internal interface PhoneListenerHost {
        fun startWifi(onChanged: () -> Unit): Boolean
        fun stopWifi()
        fun startBluetooth(onEvent: (BluetoothDeviceEvent) -> Unit): Boolean
        fun stopBluetooth()
        fun startBattery(
            onBattery: (BatteryReading) -> Unit,
            onPower: (Boolean) -> Unit,
        ): Boolean
        fun stopBattery()
        fun readWifiSnapshot(): WifiSnapshot
        fun readBattery(): BatteryReading?
        fun hasBluetoothPermission(): Boolean
    }

    /** 监听协调器：按配置动态注册/反注册，无启用项时保持零监听。 */
    internal class PhoneEventListenerCoordinator(
        private val host: PhoneListenerHost,
        private val emit: (String, Map<String, Any?>) -> Unit,
        private val now: () -> Long = { System.currentTimeMillis() },
    ) {
        private val stateLock = Any()
        private var config = PhoneEventListenerConfig()
        private var wifiStarted = false
        private var bluetoothStarted = false
        private var batteryStarted = false
        private var wifiBaselineReady = false
        private var lastWifiSsid: String? = null
        private var lastWifiTransport: String? = null
        private var batteryTracker = BatteryEdgeTracker(emptyList())
        private var chargingTracker = ChargingEdgeTracker()
        private var lastBatteryPercent: Double? = null

        val hasActiveListeners: Boolean
            get() = synchronized(stateLock) {
                wifiStarted || bluetoothStarted || batteryStarted
            }

        fun reconcile(input: PhoneEventListenerConfig) = synchronized(stateLock) {
            val normalized = input.normalized()
            val previousConfig = config
            config = normalized

            if (normalized.wifiActive) {
                if (!wifiStarted) startWifiLocked()
            } else {
                stopWifiLocked()
            }

            if (normalized.bluetoothActive) {
                if (!bluetoothStarted && host.hasBluetoothPermission()) {
                    bluetoothStarted = host.startBluetooth { event -> handleBluetoothEvent(event) }
                }
            } else {
                stopBluetoothLocked()
            }

            val needBattery = normalized.charging || normalized.batteryActive
            if (needBattery) {
                if (!batteryStarted) {
                    startBatteryLocked()
                } else if (
                    previousConfig.batteryThresholds != normalized.batteryThresholds ||
                    previousConfig.batteryActive != normalized.batteryActive
                ) {
                    batteryTracker.updateThresholds(
                        if (normalized.batteryActive) normalized.batteryThresholds else emptyList(),
                    )
                }
            } else {
                stopBatteryLocked()
            }
        }

        fun stop() = synchronized(stateLock) {
            config = PhoneEventListenerConfig()
            stopWifiLocked()
            stopBluetoothLocked()
            stopBatteryLocked()
        }

        private fun startWifiLocked() {
            val snapshot = host.readWifiSnapshot()
            lastWifiSsid = snapshot.ssid
            lastWifiTransport = snapshot.transport
            wifiBaselineReady = true
            val started = host.startWifi { handleWifiChanged() }
            wifiStarted = started
            if (!started) {
                wifiBaselineReady = false
                lastWifiSsid = null
                lastWifiTransport = null
            }
        }

        private fun stopWifiLocked() {
            if (!wifiStarted) return
            wifiStarted = false
            wifiBaselineReady = false
            lastWifiSsid = null
            lastWifiTransport = null
            host.stopWifi()
        }

        private fun stopBluetoothLocked() {
            if (!bluetoothStarted) return
            bluetoothStarted = false
            host.stopBluetooth()
        }

        private fun startBatteryLocked() {
            batteryTracker = BatteryEdgeTracker(
                if (config.batteryActive) config.batteryThresholds else emptyList(),
            )
            chargingTracker = ChargingEdgeTracker()
            val initial = host.readBattery()
            lastBatteryPercent = initial?.percent
            if (initial != null) {
                batteryTracker.prime(initial.percent)
                chargingTracker.prime(initial.charging)
            }
            batteryStarted = host.startBattery(
                onBattery = { reading -> handleBatteryReading(reading) },
                onPower = { plugged -> handlePowerChanged(plugged) },
            )
        }

        private fun stopBatteryLocked() {
            if (!batteryStarted) return
            batteryStarted = false
            host.stopBattery()
            batteryTracker = BatteryEdgeTracker(emptyList())
            chargingTracker = ChargingEdgeTracker()
            lastBatteryPercent = null
        }

        private fun handleWifiChanged() {
            val pending = synchronized(stateLock) {
                if (!wifiStarted) return@synchronized emptyList()
                val snapshot = host.readWifiSnapshot()
                if (!wifiBaselineReady) {
                    lastWifiSsid = snapshot.ssid
                    lastWifiTransport = snapshot.transport
                    wifiBaselineReady = true
                    return@synchronized emptyList()
                }
                val previousSsid = lastWifiSsid
                val previousTransport = lastWifiTransport
                lastWifiSsid = snapshot.ssid
                lastWifiTransport = snapshot.transport
                val targets = config.wifiSsids
                val out = ArrayList<Pair<String, Map<String, Any?>>>()

                // 先离旧 SSID 再连新 SSID，保证 A → B 直切顺序稳定。
                if (previousSsid != null && previousSsid != snapshot.ssid) {
                    val leftPreviousNetwork = snapshot.ssid != null || snapshot.transport != "wifi"
                    if (leftPreviousNetwork && matchesWifiSsid(targets, previousSsid)) {
                        collectEventLocked(
                            out,
                            EVENT_WIFI_DISCONNECTED,
                            linkedMapOf(
                                "ssid" to previousSsid,
                                "previousSsid" to previousSsid,
                                "networkTransport" to snapshot.transport,
                                "status" to snapshot.status,
                                "degraded" to snapshot.degraded,
                            ),
                        )
                    }
                }

                if (snapshot.ssid != null) {
                    val changed = snapshot.ssid != previousSsid
                    val becameVisibleOnSameWifi = previousSsid == null &&
                        previousTransport == "wifi" &&
                        snapshot.transport == "wifi"
                    if (changed && !becameVisibleOnSameWifi && matchesWifiSsid(targets, snapshot.ssid)) {
                        collectEventLocked(
                            out,
                            EVENT_WIFI_CONNECTED,
                            linkedMapOf(
                                "ssid" to snapshot.ssid,
                                "networkTransport" to snapshot.transport,
                                "status" to snapshot.status,
                                "degraded" to snapshot.degraded,
                            ),
                        )
                    }
                } else if (previousSsid == null) {
                    when {
                        previousTransport != "wifi" &&
                            snapshot.transport == "wifi" &&
                            targets.isEmpty() -> {
                            // 降级态（无精确定位/定位关闭）：none/cellular → wifi 触发任意 Wi-Fi 连接。
                            collectEventLocked(
                                out,
                                EVENT_WIFI_CONNECTED,
                                linkedMapOf(
                                    "ssid" to null,
                                    "networkTransport" to "wifi",
                                    "status" to snapshot.status,
                                    "degraded" to true,
                                ),
                            )
                        }
                        previousTransport == "wifi" &&
                            snapshot.transport != "wifi" &&
                            targets.isEmpty() -> {
                            // 指定 SSID 任务绝不因未知 SSID 误判离开；仅任意 Wi-Fi 任务按 transport 降级。
                            collectEventLocked(
                                out,
                                EVENT_WIFI_DISCONNECTED,
                                linkedMapOf(
                                    "ssid" to null,
                                    "networkTransport" to snapshot.transport,
                                    "status" to snapshot.status,
                                    "degraded" to true,
                                ),
                            )
                        }
                    }
                }
                out
            }
            emitAll(pending)
        }

        private fun handleBluetoothEvent(event: BluetoothDeviceEvent) {
            val pending = synchronized(stateLock) {
                if (!bluetoothStarted) return@synchronized emptyList()
                val address = normalizeAddress(event.address)
                val name = event.name.trim()
                if (address.isEmpty() && name.isEmpty()) {
                    return@synchronized emptyList()
                }
                if (!matchesBluetoothTargets(config.bluetoothDevices, address, name)) {
                    return@synchronized emptyList()
                }
                val eventType = if (event.connected) {
                    EVENT_BLUETOOTH_CONNECTED
                } else {
                    EVENT_BLUETOOTH_DISCONNECTED
                }
                val out = ArrayList<Pair<String, Map<String, Any?>>>()
                collectEventLocked(
                    out,
                    eventType,
                    linkedMapOf(
                        "deviceAddress" to address,
                        "deviceName" to name,
                    ),
                )
                out
            }
            emitAll(pending)
        }

        private fun handleBatteryReading(reading: BatteryReading) {
            val pending = synchronized(stateLock) {
                if (!batteryStarted) return@synchronized emptyList()
                val out = ArrayList<Pair<String, Map<String, Any?>>>()
                val percent = reading.percent
                if (percent != null && percent.isFinite()) {
                    lastBatteryPercent = percent.coerceIn(0.0, 100.0)
                    if (config.batteryActive) {
                        for (crossing in batteryTracker.observe(percent)) {
                            val eventType = if (crossing.direction == "below") {
                                EVENT_BATTERY_BELOW
                            } else {
                                EVENT_BATTERY_ABOVE
                            }
                            collectEventLocked(
                                out,
                                eventType,
                                linkedMapOf(
                                    "direction" to crossing.direction,
                                    "thresholdPercent" to crossing.thresholdPercent,
                                    "batteryPercent" to crossing.batteryPercent,
                                ),
                            )
                        }
                    }
                }
                val charging = reading.charging
                if (charging != null) {
                    val eventType = chargingTracker.observe(charging)
                    if (eventType != null && config.charging) {
                        collectEventLocked(
                            out,
                            eventType,
                            linkedMapOf(
                                "charging" to charging,
                                "batteryPercent" to lastBatteryPercent,
                            ),
                        )
                    }
                }
                out
            }
            emitAll(pending)
        }

        private fun handlePowerChanged(plugged: Boolean) {
            val pending = synchronized(stateLock) {
                if (!batteryStarted) return@synchronized emptyList()
                val out = ArrayList<Pair<String, Map<String, Any?>>>()
                val eventType = chargingTracker.observe(plugged)
                if (eventType != null && config.charging) {
                    collectEventLocked(
                        out,
                        eventType,
                        linkedMapOf(
                            "charging" to plugged,
                            "batteryPercent" to lastBatteryPercent,
                        ),
                    )
                }
                out
            }
            emitAll(pending)
        }

        private fun collectEventLocked(
            out: MutableList<Pair<String, Map<String, Any?>>>,
            eventType: String,
            payload: Map<String, Any?>,
        ) {
            if (!shouldEmitPhoneEvent(eventType, payload, config)) return
            val enriched = LinkedHashMap<String, Any?>()
            enriched.putAll(payload)
            enriched["occurredAt"] = now()
            out.add(eventType to enriched)
        }

        private fun emitAll(events: List<Pair<String, Map<String, Any?>>>) {
            // 锁外分发：避免持 stateLock 做 SharedPreferences.commit() 同步磁盘写。
            for ((eventType, payload) in events) emit(eventType, payload)
        }
    }

    /** Android 侧动态广播实现：所有 receiver 均为运行时注册，零静态 receiver。 */
    internal class AndroidPhoneListenerHost(private val context: Context) : PhoneListenerHost {
        private val appCtx: Context = context.applicationContext ?: context
        private var connectivityManager: ConnectivityManager? = null
        private var networkCallback: ConnectivityManager.NetworkCallback? = null
        private var bluetoothReceiver: BroadcastReceiver? = null
        private var batteryReceiver: BroadcastReceiver? = null

        override fun startWifi(onChanged: () -> Unit): Boolean {
            if (networkCallback != null) return true
            val cm = try {
                appCtx.getSystemService(ConnectivityManager::class.java)
            } catch (_: Exception) {
                null
            } ?: return false
            val callback = object : ConnectivityManager.NetworkCallback() {
                override fun onAvailable(network: Network) {
                    onChanged()
                }

                override fun onLost(network: Network) {
                    onChanged()
                }

                override fun onCapabilitiesChanged(
                    network: Network,
                    networkCapabilities: NetworkCapabilities,
                ) {
                    onChanged()
                }
            }
            return try {
                cm.registerDefaultNetworkCallback(callback)
                connectivityManager = cm
                networkCallback = callback
                true
            } catch (_: Exception) {
                false
            }
        }

        override fun stopWifi() {
            val cm = connectivityManager
            val callback = networkCallback
            connectivityManager = null
            networkCallback = null
            if (cm != null && callback != null) {
                try {
                    cm.unregisterNetworkCallback(callback)
                } catch (_: Exception) {
                    // 已反注册静默忽略
                }
            }
        }

        override fun startBluetooth(onEvent: (BluetoothDeviceEvent) -> Unit): Boolean {
            if (bluetoothReceiver != null) return true
            if (!hasBluetoothPermission()) return false
            val receiver = object : BroadcastReceiver() {
                override fun onReceive(context: Context?, intent: Intent?) {
                    val connected = when (intent?.action) {
                        BluetoothDevice.ACTION_ACL_CONNECTED -> true
                        BluetoothDevice.ACTION_ACL_DISCONNECTED -> false
                        else -> return
                    }
                    val device = extractBluetoothDevice(intent) ?: return
                    val address = runCatching { device.address }.getOrNull()?.trim().orEmpty()
                    val name = runCatching { device.name }.getOrNull()?.trim().orEmpty()
                    if (address.isEmpty() && name.isEmpty()) return
                    onEvent(BluetoothDeviceEvent(connected, address, name))
                }
            }
            val filter = IntentFilter().apply {
                addAction(BluetoothDevice.ACTION_ACL_CONNECTED)
                addAction(BluetoothDevice.ACTION_ACL_DISCONNECTED)
            }
            return try {
                // ACL 来自 com.android.bluetooth（UID 1002）且为系统 protected-broadcast；
                // Android 13+ 用 RECEIVER_EXPORTED 避免 NOT_EXPORTED 过滤系统特权进程广播。
                registerReceiver(receiver, filter, exported = true)
                bluetoothReceiver = receiver
                true
            } catch (_: SecurityException) {
                false
            } catch (_: Exception) {
                false
            }
        }

        override fun stopBluetooth() {
            unregisterReceiver(bluetoothReceiver)
            bluetoothReceiver = null
        }

        override fun startBattery(
            onBattery: (BatteryReading) -> Unit,
            onPower: (Boolean) -> Unit,
        ): Boolean {
            if (batteryReceiver != null) return true
            val receiver = object : BroadcastReceiver() {
                override fun onReceive(context: Context?, intent: Intent?) {
                    when (intent?.action) {
                        Intent.ACTION_BATTERY_CHANGED -> onBattery(parseBatteryIntent(intent))
                        Intent.ACTION_POWER_CONNECTED -> onPower(true)
                        Intent.ACTION_POWER_DISCONNECTED -> onPower(false)
                    }
                }
            }
            val filter = IntentFilter().apply {
                addAction(Intent.ACTION_BATTERY_CHANGED)
                addAction(Intent.ACTION_POWER_CONNECTED)
                addAction(Intent.ACTION_POWER_DISCONNECTED)
            }
            return try {
                registerReceiver(receiver, filter)
                batteryReceiver = receiver
                true
            } catch (_: Exception) {
                false
            }
        }

        override fun stopBattery() {
            unregisterReceiver(batteryReceiver)
            batteryReceiver = null
        }

        override fun readWifiSnapshot(): WifiSnapshot {
            val fine = hasPreciseLocation(appCtx)
            val locationEnabled = isLocationEnabled(appCtx)
            val transport = readNetworkTransport(appCtx)
            if (!fine || !locationEnabled || transport != "wifi") {
                return resolveWifiSnapshot(fine, locationEnabled, null, transport)
            }
            val rawSsid = try {
                @Suppress("DEPRECATION")
                appCtx.getSystemService(WifiManager::class.java)?.connectionInfo?.ssid
            } catch (_: Exception) {
                null
            }
            return resolveWifiSnapshot(fine, locationEnabled, rawSsid, transport)
        }

        override fun readBattery(): BatteryReading? {
            val filter = IntentFilter(Intent.ACTION_BATTERY_CHANGED)
            val intent = try {
                // receiver == null 仅为读取粘性广播，不注册接收器，无需 flags。
                appCtx.registerReceiver(null, filter)
            } catch (_: Exception) {
                null
            }
            return intent?.let { parseBatteryIntent(it) }
        }

        override fun hasBluetoothPermission(): Boolean = hasBluetoothConnectPermission(appCtx)

        private fun registerReceiver(
            receiver: BroadcastReceiver,
            filter: IntentFilter,
            exported: Boolean = false,
        ) {
            val flags = dynamicReceiverFlagsFor(Build.VERSION.SDK_INT, exported)
            if (flags != null) {
                appCtx.registerReceiver(receiver, filter, flags)
            } else {
                appCtx.registerReceiver(receiver, filter)
            }
        }

        private fun unregisterReceiver(receiver: BroadcastReceiver?) {
            if (receiver == null) return
            try {
                appCtx.unregisterReceiver(receiver)
            } catch (_: Exception) {
                // 已反注册或进程退出路径静默忽略
            }
        }

        private fun extractBluetoothDevice(intent: Intent): BluetoothDevice? = try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                intent.getParcelableExtra(BluetoothDevice.EXTRA_DEVICE, BluetoothDevice::class.java)
            } else {
                @Suppress("DEPRECATION")
                intent.getParcelableExtra(BluetoothDevice.EXTRA_DEVICE)
            }
        } catch (_: Exception) {
            null
        }

        private fun parseBatteryIntent(intent: Intent): BatteryReading {
            val level = intent.getIntExtra(BatteryManager.EXTRA_LEVEL, -1)
            val scale = intent.getIntExtra(BatteryManager.EXTRA_SCALE, -1)
            val percent = if (level >= 0 && scale > 0) {
                (level.toDouble() * 100.0 / scale).coerceIn(0.0, 100.0)
            } else {
                null
            }
            val hasChargingInfo = intent.hasExtra(BatteryManager.EXTRA_PLUGGED) ||
                intent.hasExtra(BatteryManager.EXTRA_STATUS)
            val charging = if (!hasChargingInfo) {
                null
            } else {
                val plugged = intent.getIntExtra(BatteryManager.EXTRA_PLUGGED, 0)
                val status = intent.getIntExtra(
                    BatteryManager.EXTRA_STATUS,
                    BatteryManager.BATTERY_STATUS_UNKNOWN,
                )
                plugged != 0 ||
                    status == BatteryManager.BATTERY_STATUS_CHARGING ||
                    status == BatteryManager.BATTERY_STATUS_FULL
            }
            return BatteryReading(percent = percent, charging = charging)
        }

        private fun readNetworkTransport(context: Context): String {
            return try {
                val cm = context.getSystemService(ConnectivityManager::class.java)
                val network = cm?.activeNetwork
                val caps = if (network != null) cm?.getNetworkCapabilities(network) else null
                when {
                    caps == null -> "none"
                    caps.hasTransport(NetworkCapabilities.TRANSPORT_WIFI) -> "wifi"
                    caps.hasTransport(NetworkCapabilities.TRANSPORT_CELLULAR) -> "cellular"
                    else -> "none"
                }
            } catch (_: Exception) {
                "none"
            }
        }
    }

    @Volatile
    private var appContext: Context? = null

    @Volatile
    private var coordinator: PhoneEventListenerCoordinator? = null

    @Volatile
    private var coordinatorContext: Context? = null

    internal var listenerHostFactoryForTest: ((Context) -> PhoneListenerHost)? = null
    internal var dispatchOverrideForTest: ((String, Map<String, Any?>) -> Boolean)? = null

    /** 与 T1 占位签名对齐：使用当前启动上下文记录事件。 */
    fun onPhoneEvent(eventType: String, payload: Map<String, Any?> = emptyMap()): Boolean {
        val ctx = appContext ?: return false
        return onPhoneEvent(ctx, eventType, payload)
    }

    /** 记录并分发单条手机本地事件；相同 eventId 已落盘时跳过重复分发。 */
    @Synchronized
    fun onPhoneEvent(
        context: Context,
        eventType: String,
        payload: Map<String, Any?> = emptyMap(),
    ): Boolean {
        val type = eventType.trim()
        if (type !in VALID_EVENT_TYPES) return false
        val occurredAt = (payload["occurredAt"] as? Number)
            ?.toLong()
            ?.takeIf { it >= 0L }
            ?: System.currentTimeMillis()
        val eventId = (payload["eventId"] as? String)
            ?.trim()
            ?.takeIf { it.isNotEmpty() }
            ?: ("evt_" + ScheduleCrypto.generateToken())
        val cleanPayload = LinkedHashMap<String, Any?>()
        for ((key, value) in payload) {
            if (key == "eventId" || key == "occurredAt") continue
            cleanPayload[key] = value
        }
        val appCtx = context.applicationContext ?: context
        val store = try {
            AutomationEventHistoryStore.get(appCtx)
        } catch (_: Exception) {
            return false
        }
        val alreadyRecorded = try {
            store.read(eventId) != null
        } catch (_: Exception) {
            false
        }
        if (alreadyRecorded) return true

        val entry = AutomationEventHistoryStore.Entry(
            eventId = eventId,
            source = SOURCE_PHONE,
            type = type,
            occurredAt = occurredAt,
            payload = cleanPayload,
        )
        val committed = try {
            store.commit(entry)
        } catch (_: Exception) {
            false
        }
        val dispatchPayload = LinkedHashMap<String, Any?>()
        dispatchPayload.putAll(cleanPayload)
        dispatchPayload["eventId"] = eventId
        dispatchPayload["occurredAt"] = occurredAt
        val dispatched = try {
            val override = dispatchOverrideForTest
            if (override != null) {
                override(type, dispatchPayload)
            } else {
                AutomationTriggerDispatcher.dispatch(type, dispatchPayload)
            }
        } catch (_: Exception) {
            false
        }
        return committed || dispatched
    }

    /**
     * 按配置动态协调监听：无启用项时零注册；移除任务/配置收窄时反注册多余监听。
     * 返回当前是否至少有一个监听实际注册成功。
     */
    @Synchronized
    fun start(context: Context, config: PhoneEventListenerConfig): Boolean {
        val appCtx = context.applicationContext ?: context
        appContext = appCtx
        val current = ensureCoordinator(appCtx)
        current.reconcile(config)
        return current.hasActiveListeners
    }

    /** 停止全部手机本地事件监听并反注册动态 receiver。 */
    @Synchronized
    fun stop(): Boolean {
        val current = coordinator
        try {
            current?.stop()
        } catch (_: Exception) {
            // 反注册失败不影响停止返回
        }
        return true
    }

    fun checkPermission(context: Context, permission: String?): Boolean =
        getPermissionStatus(context, permission).granted

    fun getPermissionStatus(context: Context, permission: String?): PermissionStatus {
        val appCtx = context.applicationContext ?: context
        val key = permission?.trim()
        return when (key) {
            "location" -> locationPermissionStatus(
                fineGranted = hasPreciseLocation(appCtx),
                locationEnabled = isLocationEnabled(appCtx),
            )
            "bluetooth" -> bluetoothPermissionStatus(hasBluetoothConnectPermission(appCtx))
            "notifications" -> notificationsPermissionStatus(
                ScheduleNotifier.hasNotificationPermission(appCtx),
            )
            else -> PermissionStatus(false, STATUS_UNSUPPORTED)
        }
    }

    fun getPairedBluetoothDevicesWithStatus(context: Context): PairedBluetoothDevicesResult {
        val appCtx = context.applicationContext ?: context
        if (!hasBluetoothConnectPermission(appCtx)) {
            return PairedBluetoothDevicesResult(STATUS_UNAVAILABLE_NO_PERMISSION, emptyList())
        }
        val adapter = try {
            appCtx.getSystemService(BluetoothManager::class.java)?.adapter
        } catch (_: Exception) {
            null
        }
        if (adapter == null) {
            return PairedBluetoothDevicesResult(STATUS_UNSUPPORTED, emptyList())
        }
        return queryPairedBluetoothDevices(true) {
            val bonded = adapter.bondedDevices ?: emptySet()
            bonded.mapTo(HashSet()) { device ->
                val address = normalizeAddress(runCatching { device.address }.getOrNull())
                val name = runCatching { device.name }.getOrNull()?.trim().orEmpty()
                val bondedState = runCatching {
                    device.bondState == BluetoothDevice.BOND_BONDED
                }.getOrDefault(true)
                PairedBluetoothDevice(
                    name = name.ifEmpty { address },
                    address = address,
                    bonded = bondedState,
                )
            }
        }
    }

    fun getPairedBluetoothDevices(context: Context): List<PairedBluetoothDevice> =
        getPairedBluetoothDevicesWithStatus(context).devices

    private fun ensureCoordinator(appCtx: Context): PhoneEventListenerCoordinator {
        val existing = coordinator
        if (existing != null && coordinatorContext === appCtx) return existing
        try {
            existing?.stop()
        } catch (_: Exception) {
            // 旧上下文停止失败不阻断新协调器
        }
        val host = listenerHostFactoryForTest?.invoke(appCtx)
            ?: AndroidPhoneListenerHost(appCtx)
        coordinatorContext = appCtx
        return PhoneEventListenerCoordinator(
            host = host,
            emit = { type, payload -> onPhoneEvent(appCtx, type, payload) },
        ).also { coordinator = it }
    }

    @Synchronized
    internal fun resetForTest() {
        stop()
        coordinator = null
        coordinatorContext = null
        appContext = null
        listenerHostFactoryForTest = null
        dispatchOverrideForTest = null
    }

    private fun hasPreciseLocation(context: Context): Boolean = try {
        context.checkSelfPermission(Manifest.permission.ACCESS_FINE_LOCATION) ==
            PackageManager.PERMISSION_GRANTED
    } catch (_: Exception) {
        false
    }

    private fun isLocationEnabled(context: Context): Boolean {
        val lm = try {
            context.getSystemService(LocationManager::class.java)
        } catch (_: Exception) {
            null
        } ?: return false
        return try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
                lm.isLocationEnabled
            } else {
                lm.isProviderEnabled(LocationManager.GPS_PROVIDER) ||
                    lm.isProviderEnabled(LocationManager.NETWORK_PROVIDER)
            }
        } catch (_: Exception) {
            false
        }
    }

    private fun hasBluetoothConnectPermission(context: Context): Boolean {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.S) return true
        return try {
            context.checkSelfPermission(Manifest.permission.BLUETOOTH_CONNECT) ==
                PackageManager.PERMISSION_GRANTED
        } catch (_: Exception) {
            false
        }
    }
}

internal fun dynamicReceiverFlagsFor(sdkInt: Int, exported: Boolean): Int? {
    if (sdkInt < Build.VERSION_CODES.TIRAMISU) return null
    return if (exported) Context.RECEIVER_EXPORTED else Context.RECEIVER_NOT_EXPORTED
}
