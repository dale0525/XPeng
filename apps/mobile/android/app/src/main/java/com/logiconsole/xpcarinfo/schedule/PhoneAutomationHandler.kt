package com.logiconsole.xpcarinfo.schedule

import android.Manifest
import android.bluetooth.BluetoothAdapter
import android.bluetooth.BluetoothDevice
import android.bluetooth.BluetoothManager
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.content.pm.PackageManager
import android.location.LocationManager
import android.net.ConnectivityManager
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
        val hasAnyListener: Boolean get() = wifiActive || bluetoothActive || charging || batteryActive

        fun normalized(): PhoneEventListenerConfig = PhoneEventListenerConfig(
            wifi = wifiActive,
            bluetooth = bluetoothActive,
            charging = charging,
            battery = batteryActive,
            wifiSsids = wifiSsids.mapNotNull { sanitizeSsid(it) }.distinct(),
            bluetoothDevices = bluetoothDevices.mapNotNull { target ->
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
            }.distinct(),
            batteryThresholds = batteryThresholds.filter {
                (it.direction == "below" || it.direction == "above") &&
                    it.thresholdPercent.isFinite() &&
                    it.thresholdPercent >= 0.0 &&
                    it.thresholdPercent <= 100.0
            }.distinct(),
        )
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

    fun permissionStatus(
        permission: String?,
        fineLocationGranted: Boolean,
        locationEnabled: Boolean,
        bluetoothConnectGranted: Boolean,
        notificationsGranted: Boolean,
    ): PermissionStatus = when (permission?.trim()) {
        "location" -> locationPermissionStatus(fineLocationGranted, locationEnabled)
        "bluetooth" -> bluetoothPermissionStatus(bluetoothConnectGranted)
        "notifications" -> notificationsPermissionStatus(notificationsGranted)
        else -> PermissionStatus(false, STATUS_UNSUPPORTED)
    }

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
        private data class State(
            val threshold: BatteryThreshold,
            var latched: Boolean = false,
        )

        private val states = thresholds.map { State(it) }
        private var initialized = false
        private var lastPercent: Double? = null

        fun prime(percent: Double?) {
            initialized = true
            val normalized = normalizePercent(percent)
            lastPercent = normalized
            for (state in states) {
                state.latched = when (state.threshold.direction) {
                    "below" -> normalized != null && normalized < state.threshold.thresholdPercent
                    "above" -> normalized != null && normalized > state.threshold.thresholdPercent
                    else -> false
                }
            }
        }

        fun observe(percent: Double): List<BatteryThresholdCrossing> {
            val current = normalizePercent(percent) ?: return emptyList()
            if (!initialized) {
                prime(current)
                return emptyList()
            }
            val previous = lastPercent
            lastPercent = current
            if (previous == null) return emptyList()
            val crossings = ArrayList<BatteryThresholdCrossing>()
            for (state in states) {
                val threshold = state.threshold
                when (threshold.direction) {
                    "below" -> {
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
                        } else if (state.latched &&
                            current >= threshold.thresholdPercent + BATTERY_HYSTERESIS_PERCENT
                        ) {
                            state.latched = false
                        }
                    }
                    "above" -> {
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
                        } else if (state.latched &&
                            current <= threshold.thresholdPercent - BATTERY_HYSTERESIS_PERCENT
                        ) {
                            state.latched = false
                        }
                    }
                }
            }
            return crossings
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
            get() = wifiStarted || bluetoothStarted || batteryStarted

        fun reconcile(input: PhoneEventListenerConfig) {
            val normalized = input.normalized()
            val previousConfig = config
            config = normalized

            if (normalized.wifiActive) {
                if (!wifiStarted) startWifi()
            } else {
                stopWifi()
            }

            if (normalized.bluetoothActive) {
                if (!bluetoothStarted && host.hasBluetoothPermission()) {
                    bluetoothStarted = host.startBluetooth { event -> handleBluetoothEvent(event) }
                }
            } else {
                stopBluetooth()
            }

            val needBattery = normalized.charging || normalized.batteryActive
            if (needBattery) {
                if (!batteryStarted) {
                    startBattery()
                } else if (previousConfig.batteryThresholds != normalized.batteryThresholds) {
                    batteryTracker = BatteryEdgeTracker(
                        if (normalized.batteryActive) normalized.batteryThresholds else emptyList(),
                    )
                    batteryTracker.prime(lastBatteryPercent)
                }
            } else {
                stopBattery()
            }
        }

        fun stop() {
            config = PhoneEventListenerConfig()
            stopWifi()
            stopBluetooth()
            stopBattery()
        }

        private fun startWifi() {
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

        private fun stopWifi() {
            if (!wifiStarted) return
            host.stopWifi()
            wifiStarted = false
            wifiBaselineReady = false
            lastWifiSsid = null
            lastWifiTransport = null
        }

        private fun stopBluetooth() {
            if (!bluetoothStarted) return
            host.stopBluetooth()
            bluetoothStarted = false
        }

        private fun startBattery() {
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

        private fun stopBattery() {
            if (!batteryStarted) return
            host.stopBattery()
            batteryStarted = false
            batteryTracker = BatteryEdgeTracker(emptyList())
            chargingTracker = ChargingEdgeTracker()
            lastBatteryPercent = null
        }

        private fun handleWifiChanged() {
            val snapshot = host.readWifiSnapshot()
            if (!wifiBaselineReady) {
                lastWifiSsid = snapshot.ssid
                lastWifiTransport = snapshot.transport
                wifiBaselineReady = true
                return
            }
            val previousSsid = lastWifiSsid
            val previousTransport = lastWifiTransport
            lastWifiSsid = snapshot.ssid
            lastWifiTransport = snapshot.transport
            val targets = config.wifiSsids

            if (snapshot.ssid != null) {
                val changed = snapshot.ssid != previousSsid
                val becameVisibleOnSameWifi = previousSsid == null &&
                    previousTransport == "wifi" &&
                    snapshot.transport == "wifi"
                if (changed && !becameVisibleOnSameWifi && matchesWifiSsid(targets, snapshot.ssid)) {
                    emitEvent(
                        EVENT_WIFI_CONNECTED,
                        linkedMapOf(
                            "ssid" to snapshot.ssid,
                            "networkTransport" to snapshot.transport,
                            "status" to snapshot.status,
                            "degraded" to snapshot.degraded,
                        ),
                    )
                }
            }

            if (previousSsid != null && previousSsid != snapshot.ssid) {
                val stillUnknownOnWifi = snapshot.ssid == null && snapshot.transport == "wifi"
                val leftPreviousNetwork = snapshot.ssid != null || snapshot.transport != "wifi"
                if (!stillUnknownOnWifi && leftPreviousNetwork && matchesWifiSsid(targets, previousSsid)) {
                    emitEvent(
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
            } else if (
                previousSsid == null &&
                snapshot.ssid == null &&
                previousTransport == "wifi" &&
                snapshot.transport != "wifi"
            ) {
                // 无精确定位权限/未知 SSID 时仅按 networkTransport 降级；仅任意 Wi-Fi 任务可触发，
                // 指定 SSID 任务绝不因未知 SSID 误判为离开指定网络。
                if (targets.isEmpty()) {
                    emitEvent(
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

        private fun handleBluetoothEvent(event: BluetoothDeviceEvent) {
            val address = normalizeAddress(event.address)
            val name = event.name.trim()
            if (address.isEmpty() && name.isEmpty()) return
            if (!matchesBluetoothTargets(config.bluetoothDevices, address, name)) return
            val eventType = if (event.connected) {
                EVENT_BLUETOOTH_CONNECTED
            } else {
                EVENT_BLUETOOTH_DISCONNECTED
            }
            emitEvent(
                eventType,
                linkedMapOf(
                    "deviceAddress" to address,
                    "deviceName" to name,
                ),
            )
        }

        private fun handleBatteryReading(reading: BatteryReading) {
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
                        emitEvent(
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
                    emitEvent(
                        eventType,
                        linkedMapOf(
                            "charging" to charging,
                            "batteryPercent" to lastBatteryPercent,
                        ),
                    )
                }
            }
        }

        private fun handlePowerChanged(plugged: Boolean) {
            val eventType = chargingTracker.observe(plugged)
            if (eventType != null && config.charging) {
                emitEvent(
                    eventType,
                    linkedMapOf(
                        "charging" to plugged,
                        "batteryPercent" to lastBatteryPercent,
                    ),
                )
            }
        }

        private fun emitEvent(eventType: String, payload: Map<String, Any?>) {
            if (!shouldEmitPhoneEvent(eventType, payload, config)) return
            val enriched = LinkedHashMap<String, Any?>()
            enriched.putAll(payload)
            enriched["occurredAt"] = now()
            emit(eventType, enriched)
        }
    }

    /** Android 侧动态广播实现：所有 receiver 均为运行时注册，零静态 receiver。 */
    internal class AndroidPhoneListenerHost(private val context: Context) : PhoneListenerHost {
        private val appCtx: Context = context.applicationContext ?: context
        private var wifiReceiver: BroadcastReceiver? = null
        private var bluetoothReceiver: BroadcastReceiver? = null
        private var batteryReceiver: BroadcastReceiver? = null

        @Suppress("DEPRECATION")
        override fun startWifi(onChanged: () -> Unit): Boolean {
            if (wifiReceiver != null) return true
            val receiver = object : BroadcastReceiver() {
                override fun onReceive(context: Context?, intent: Intent?) {
                    val action = intent?.action ?: return
                    if (action == ConnectivityManager.CONNECTIVITY_ACTION ||
                        action == WifiManager.NETWORK_STATE_CHANGED_ACTION ||
                        action == WifiManager.WIFI_STATE_CHANGED_ACTION
                    ) {
                        onChanged()
                    }
                }
            }
            val filter = IntentFilter().apply {
                addAction(ConnectivityManager.CONNECTIVITY_ACTION)
                addAction(WifiManager.NETWORK_STATE_CHANGED_ACTION)
                addAction(WifiManager.WIFI_STATE_CHANGED_ACTION)
            }
            return try {
                registerReceiver(receiver, filter)
                wifiReceiver = receiver
                true
            } catch (_: Exception) {
                false
            }
        }

        override fun stopWifi() {
            unregisterReceiver(wifiReceiver)
            wifiReceiver = null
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
                registerReceiver(receiver, filter)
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
            if (!fine || !locationEnabled) {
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
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                    appCtx.registerReceiver(null, filter, Context.RECEIVER_NOT_EXPORTED)
                } else {
                    appCtx.registerReceiver(null, filter)
                }
            } catch (_: Exception) {
                null
            }
            return intent?.let { parseBatteryIntent(it) }
        }

        override fun hasBluetoothPermission(): Boolean = hasBluetoothConnectPermission(appCtx)

        private fun registerReceiver(receiver: BroadcastReceiver, filter: IntentFilter) {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                appCtx.registerReceiver(receiver, filter, Context.RECEIVER_NOT_EXPORTED)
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

    /** 记录并分发单条手机本地事件；事件历史走 T1 唯一同步写者单例。 */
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
            if (key == "eventId") continue
            cleanPayload[key] = value
        }
        val appCtx = context.applicationContext ?: context
        val entry = AutomationEventHistoryStore.Entry(
            eventId = eventId,
            source = SOURCE_PHONE,
            type = type,
            occurredAt = occurredAt,
            payload = cleanPayload,
        )
        val committed = try {
            AutomationEventHistoryStore.get(appCtx).commit(entry)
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
