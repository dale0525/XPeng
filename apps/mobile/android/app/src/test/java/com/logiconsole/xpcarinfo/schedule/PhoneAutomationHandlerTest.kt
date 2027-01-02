package com.logiconsole.xpcarinfo.schedule

import android.content.Context
import android.content.ContextWrapper
import android.content.SharedPreferences
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.lang.reflect.Proxy

class PhoneAutomationHandlerTest {
    private class FakeHost : PhoneAutomationHandler.PhoneListenerHost {
        var wifiStartCalls = 0
        var wifiStopCalls = 0
        var bluetoothStartCalls = 0
        var bluetoothStopCalls = 0
        var batteryStartCalls = 0
        var batteryStopCalls = 0
        var bluetoothPermission = true
        var wifiSnapshot = PhoneAutomationHandler.WifiSnapshot(
            ssid = "Home",
            transport = "wifi",
            status = PhoneAutomationHandler.STATUS_GRANTED,
            degraded = false,
        )
        var batteryReading: PhoneAutomationHandler.BatteryReading? = null
        var wifiCallback: (() -> Unit)? = null
        var bluetoothCallback: ((PhoneAutomationHandler.BluetoothDeviceEvent) -> Unit)? = null
        var batteryCallback: ((PhoneAutomationHandler.BatteryReading) -> Unit)? = null
        var powerCallback: ((Boolean) -> Unit)? = null

        override fun startWifi(onChanged: () -> Unit): Boolean {
            wifiStartCalls += 1
            wifiCallback = onChanged
            return true
        }

        override fun stopWifi() {
            wifiStopCalls += 1
            wifiCallback = null
        }

        override fun startBluetooth(
            onEvent: (PhoneAutomationHandler.BluetoothDeviceEvent) -> Unit,
        ): Boolean {
            bluetoothStartCalls += 1
            bluetoothCallback = onEvent
            return true
        }

        override fun stopBluetooth() {
            bluetoothStopCalls += 1
            bluetoothCallback = null
        }

        override fun startBattery(
            onBattery: (PhoneAutomationHandler.BatteryReading) -> Unit,
            onPower: (Boolean) -> Unit,
        ): Boolean {
            batteryStartCalls += 1
            batteryCallback = onBattery
            powerCallback = onPower
            return true
        }

        override fun stopBattery() {
            batteryStopCalls += 1
            batteryCallback = null
            powerCallback = null
        }

        override fun readWifiSnapshot(): PhoneAutomationHandler.WifiSnapshot = wifiSnapshot

        override fun readBattery(): PhoneAutomationHandler.BatteryReading? = batteryReading

        override fun hasBluetoothPermission(): Boolean = bluetoothPermission
    }

    private class FakeContext(private val prefs: SharedPreferences) : ContextWrapper(null) {
        override fun getApplicationContext(): Context = this
        override fun getSharedPreferences(name: String?, mode: Int): SharedPreferences = prefs
    }

    private fun memoryPrefs(): SharedPreferences {
        val values = HashMap<String, String>()
        val editor = Proxy.newProxyInstance(
            SharedPreferences.Editor::class.java.classLoader,
            arrayOf(SharedPreferences.Editor::class.java),
        ) { proxy, method, args ->
            when (method.name) {
                "putString" -> {
                    values[args!![0] as String] = args[1] as String
                    proxy
                }
                "remove" -> {
                    values.remove(args!![0] as String)
                    proxy
                }
                "clear" -> {
                    values.clear()
                    proxy
                }
                "commit" -> true
                "apply" -> Unit
                "toString" -> "FakeEditor"
                "hashCode" -> System.identityHashCode(proxy)
                "equals" -> proxy === args?.get(0)
                else -> null
            }
        } as SharedPreferences.Editor
        return Proxy.newProxyInstance(
            SharedPreferences::class.java.classLoader,
            arrayOf(SharedPreferences::class.java),
        ) { proxy, method, args ->
            when (method.name) {
                "getString" -> values[args!![0] as String] ?: args[1]
                "contains" -> values.containsKey(args!![0] as String)
                "edit" -> editor
                "getAll" -> HashMap<String, Any?>(values)
                "toString" -> "FakeSharedPreferences"
                "hashCode" -> System.identityHashCode(proxy)
                "equals" -> proxy === args?.get(0)
                else -> null
            }
        } as SharedPreferences
    }

    private fun config(
        wifi: Boolean = false,
        bluetooth: Boolean = false,
        charging: Boolean = false,
        battery: Boolean = false,
        wifiSsids: List<String> = emptyList(),
        bluetoothDevices: List<PhoneAutomationHandler.BluetoothDeviceTarget> = emptyList(),
        batteryThresholds: List<PhoneAutomationHandler.BatteryThreshold> = emptyList(),
    ) = PhoneAutomationHandler.PhoneEventListenerConfig(
        wifi = wifi,
        bluetooth = bluetooth,
        charging = charging,
        battery = battery,
        wifiSsids = wifiSsids,
        bluetoothDevices = bluetoothDevices,
        batteryThresholds = batteryThresholds,
    )

    @After
    fun tearDown() {
        PhoneAutomationHandler.resetForTest()
        AutomationEventHistoryStore.resetForTest()
    }

    @Test
    fun wifiPermissionOrLocationDisabledDegradesToTransportWithoutFalseLeave() {
        assertFalse(
            PhoneAutomationHandler.locationPermissionStatus(false, true).granted,
        )
        assertEquals(
            PhoneAutomationHandler.STATUS_UNAVAILABLE_NO_PERMISSION,
            PhoneAutomationHandler.locationPermissionStatus(false, true).status,
        )
        assertEquals(
            PhoneAutomationHandler.STATUS_LOCATION_DISABLED,
            PhoneAutomationHandler.locationPermissionStatus(true, false).status,
        )
        assertEquals(
            PhoneAutomationHandler.STATUS_GRANTED,
            PhoneAutomationHandler.locationPermissionStatus(true, true).status,
        )

        val noPermission = PhoneAutomationHandler.resolveWifiSnapshot(
            fineGranted = false,
            locationEnabled = true,
            rawSsid = "Home",
            rawTransport = "wifi",
        )
        assertNull(noPermission.ssid)
        assertEquals("wifi", noPermission.transport)
        assertEquals(PhoneAutomationHandler.STATUS_UNAVAILABLE_NO_PERMISSION, noPermission.status)
        assertTrue(noPermission.degraded)

        val locationOff = PhoneAutomationHandler.resolveWifiSnapshot(
            fineGranted = true,
            locationEnabled = false,
            rawSsid = "Home",
            rawTransport = "cellular",
        )
        assertNull(locationOff.ssid)
        assertEquals("cellular", locationOff.transport)
        assertEquals(PhoneAutomationHandler.STATUS_UNAVAILABLE_NO_PERMISSION, locationOff.status)

        assertEquals("Home", PhoneAutomationHandler.sanitizeSsid("  \"Home\"  "))
        assertNull(PhoneAutomationHandler.sanitizeSsid("<unknown ssid>"))
        assertNull(PhoneAutomationHandler.sanitizeSsid(""))
        assertNull(PhoneAutomationHandler.sanitizeSsid("0x"))

        val targetConfig = config(wifi = true, wifiSsids = listOf("Home"))
        assertFalse(
            "未知/空 SSID 绝不能误判为离开指定 Wi-Fi",
            PhoneAutomationHandler.shouldEmitPhoneEvent(
                PhoneAutomationHandler.EVENT_WIFI_DISCONNECTED,
                mapOf("ssid" to null, "networkTransport" to "wifi", "status" to "unavailable_no_permission"),
                targetConfig,
            ),
        )
        assertFalse(
            PhoneAutomationHandler.shouldEmitPhoneEvent(
                PhoneAutomationHandler.EVENT_WIFI_DISCONNECTED,
                mapOf("ssid" to "<unknown ssid>", "networkTransport" to "cellular"),
                targetConfig,
            ),
        )
        assertTrue(
            PhoneAutomationHandler.shouldEmitPhoneEvent(
                PhoneAutomationHandler.EVENT_WIFI_DISCONNECTED,
                mapOf("ssid" to "Home", "networkTransport" to "cellular"),
                targetConfig,
            ),
        )
        assertTrue(
            PhoneAutomationHandler.shouldEmitPhoneEvent(
                PhoneAutomationHandler.EVENT_WIFI_CONNECTED,
                mapOf("ssid" to "Home", "networkTransport" to "wifi"),
                targetConfig,
            ),
        )
        assertFalse(
            PhoneAutomationHandler.shouldEmitPhoneEvent(
                PhoneAutomationHandler.EVENT_WIFI_CONNECTED,
                mapOf("ssid" to "Other", "networkTransport" to "wifi"),
                targetConfig,
            ),
        )

        val host = FakeHost()
        host.wifiSnapshot = PhoneAutomationHandler.WifiSnapshot(
            ssid = null,
            transport = "wifi",
            status = PhoneAutomationHandler.STATUS_UNAVAILABLE_NO_PERMISSION,
            degraded = true,
        )
        val emitted = ArrayList<Pair<String, Map<String, Any?>>>()
        val coordinator = PhoneAutomationHandler.PhoneEventListenerCoordinator(
            host = host,
            emit = { type, payload -> emitted.add(type to payload) },
            now = { 1000L },
        )
        coordinator.reconcile(targetConfig)
        host.wifiSnapshot = PhoneAutomationHandler.WifiSnapshot(
            ssid = null,
            transport = "cellular",
            status = PhoneAutomationHandler.STATUS_UNAVAILABLE_NO_PERMISSION,
            degraded = true,
        )
        host.wifiCallback?.invoke()
        assertTrue("指定 SSID 任务在未知 SSID 时不得因 networkTransport 降级误报离开", emitted.isEmpty())
    }

    @Test
    fun bluetoothPermissionMissingIsSafeAndAclEventsFilterByTarget() {
        val denied = PhoneAutomationHandler.queryPairedBluetoothDevices(false) {
            throw SecurityException("BLUETOOTH_CONNECT denied")
        }
        assertEquals(PhoneAutomationHandler.STATUS_UNAVAILABLE_NO_PERMISSION, denied.status)
        assertTrue(denied.devices.isEmpty())

        val securityFailure = PhoneAutomationHandler.queryPairedBluetoothDevices(true) {
            throw SecurityException("revoked")
        }
        assertEquals(PhoneAutomationHandler.STATUS_UNAVAILABLE_NO_PERMISSION, securityFailure.status)
        assertTrue(securityFailure.devices.isEmpty())

        val granted = PhoneAutomationHandler.queryPairedBluetoothDevices(true) {
            setOf(
                PhoneAutomationHandler.PairedBluetoothDevice("Car B", "bb:bb:bb:bb:bb:bb"),
                PhoneAutomationHandler.PairedBluetoothDevice("", "aa:aa:aa:aa:aa:aa"),
                PhoneAutomationHandler.PairedBluetoothDevice("Phone", "cc:cc:cc:cc:cc:cc", bonded = false),
            )
        }
        assertEquals(PhoneAutomationHandler.STATUS_GRANTED, granted.status)
        assertEquals(3, granted.devices.size)
        assertEquals("AA:AA:AA:AA:AA:AA", granted.devices[0].address)
        assertEquals("AA:AA:AA:AA:AA:AA", granted.devices[0].name)
        assertEquals("Car B", granted.devices[1].name)
        assertEquals(true, granted.devices[1].bonded)
        assertEquals("Phone", granted.devices[2].name)
        assertEquals(false, granted.devices[2].bonded)

        assertEquals(
            PhoneAutomationHandler.STATUS_UNAVAILABLE_NO_PERMISSION,
            PhoneAutomationHandler.bluetoothPermissionStatus(false).status,
        )
        val targets = listOf(
            PhoneAutomationHandler.BluetoothDeviceTarget(address = "aa:bb:cc", name = "My Car"),
        )
        assertTrue(PhoneAutomationHandler.matchesBluetoothTargets(targets, "AA:BB:CC", "Other"))
        assertTrue(PhoneAutomationHandler.matchesBluetoothTargets(targets, "11:22:33", "my car"))
        assertFalse(PhoneAutomationHandler.matchesBluetoothTargets(targets, "11:22:33", "Other"))
        assertFalse(PhoneAutomationHandler.matchesBluetoothTargets(targets, "", ""))
        assertTrue(PhoneAutomationHandler.matchesBluetoothTargets(emptyList(), "", ""))

        val host = FakeHost().apply { bluetoothPermission = false }
        val emitted = ArrayList<Pair<String, Map<String, Any?>>>()
        val coordinator = PhoneAutomationHandler.PhoneEventListenerCoordinator(
            host = host,
            emit = { type, payload -> emitted.add(type to payload) },
            now = { 2000L },
        )
        val targetConfig = config(
            bluetooth = true,
            bluetoothDevices = listOf(
                PhoneAutomationHandler.BluetoothDeviceTarget(address = "aa:bb:cc"),
            ),
        )
        coordinator.reconcile(targetConfig)
        assertEquals("缺权限不得注册 ACL 监听且不得崩溃", 0, host.bluetoothStartCalls)
        host.bluetoothPermission = true
        coordinator.reconcile(targetConfig)
        assertEquals(1, host.bluetoothStartCalls)

        host.bluetoothCallback?.invoke(
            PhoneAutomationHandler.BluetoothDeviceEvent(true, "aa:bb:cc", "My Car"),
        )
        host.bluetoothCallback?.invoke(
            PhoneAutomationHandler.BluetoothDeviceEvent(true, "11:22:33", "Other"),
        )
        host.bluetoothCallback?.invoke(
            PhoneAutomationHandler.BluetoothDeviceEvent(false, "AA:BB:CC", "My Car"),
        )
        assertEquals(
            listOf(
                PhoneAutomationHandler.EVENT_BLUETOOTH_CONNECTED,
                PhoneAutomationHandler.EVENT_BLUETOOTH_DISCONNECTED,
            ),
            emitted.map { it.first },
        )
        assertEquals("AA:BB:CC", emitted[0].second["deviceAddress"])
    }

    @Test
    fun chargingAndBatteryEdgesDebounceStickyInitialAndThresholdJitter() {
        val below = PhoneAutomationHandler.BatteryEdgeTracker(
            listOf(PhoneAutomationHandler.BatteryThreshold("below", 20.0)),
        )
        below.prime(19.0)
        assertTrue("粘性初值低于阈值不得立即触发", below.observe(18.0).isEmpty())
        assertTrue("未恢复滞回带宽前不重新布防", below.observe(20.0).isEmpty())
        assertTrue("恢复到滞回带宽以上重新布防", below.observe(22.0).isEmpty())
        val first = below.observe(19.0)
        assertEquals(1, first.size)
        assertEquals("below", first[0].direction)
        assertEquals(20.0, first[0].thresholdPercent, 0.0)
        assertEquals(19.0, first[0].batteryPercent, 0.0)
        assertTrue("阈值附近上下抖动不重复连发", below.observe(20.0).isEmpty())
        assertTrue("阈值附近上下抖动不重复连发", below.observe(19.0).isEmpty())
        assertTrue(below.observe(20.5).isEmpty())
        assertTrue(below.observe(19.5).isEmpty())
        assertTrue("超过滞回带恢复后才重新布防", below.observe(22.0).isEmpty())
        assertEquals(1, below.observe(18.0).size)

        val above = PhoneAutomationHandler.BatteryEdgeTracker(
            listOf(PhoneAutomationHandler.BatteryThreshold("above", 80.0)),
        )
        above.prime(85.0)
        assertTrue(above.observe(82.0).isEmpty())
        assertTrue(above.observe(78.0).isEmpty())
        val aboveCross = above.observe(81.0)
        assertEquals(1, aboveCross.size)
        assertEquals("above", aboveCross[0].direction)
        assertTrue(above.observe(80.0).isEmpty())
        assertTrue(above.observe(81.0).isEmpty())
        assertTrue(above.observe(80.0).isEmpty())

        val charging = PhoneAutomationHandler.ChargingEdgeTracker()
        charging.prime(true)
        assertNull("粘性初值已充电不得误报 started", charging.observe(true))
        assertEquals(PhoneAutomationHandler.EVENT_CHARGING_STOPPED, charging.observe(false))
        assertNull(charging.observe(false))
        assertEquals(PhoneAutomationHandler.EVENT_CHARGING_STARTED, charging.observe(true))
        assertNull(charging.observe(true))

        val host = FakeHost().apply {
            batteryReading = PhoneAutomationHandler.BatteryReading(percent = 19.0, charging = true)
        }
        val emitted = ArrayList<Pair<String, Map<String, Any?>>>()
        val coordinator = PhoneAutomationHandler.PhoneEventListenerCoordinator(
            host = host,
            emit = { type, payload -> emitted.add(type to payload) },
            now = { 3000L },
        )
        val batteryConfig = config(
            charging = true,
            battery = true,
            batteryThresholds = listOf(PhoneAutomationHandler.BatteryThreshold("below", 20.0)),
        )
        coordinator.reconcile(batteryConfig)
        assertEquals(1, host.batteryStartCalls)
        assertTrue("启动粘性初值不得误报", emitted.isEmpty())
        host.batteryCallback?.invoke(PhoneAutomationHandler.BatteryReading(19.0, true))
        assertTrue(emitted.isEmpty())
        host.batteryCallback?.invoke(PhoneAutomationHandler.BatteryReading(22.0, true))
        assertTrue(emitted.isEmpty())
        host.batteryCallback?.invoke(PhoneAutomationHandler.BatteryReading(19.0, true))
        assertEquals(1, emitted.size)
        assertEquals(PhoneAutomationHandler.EVENT_BATTERY_BELOW, emitted[0].first)
        assertEquals(20.0, (emitted[0].second["thresholdPercent"] as Number).toDouble(), 0.0)
        host.batteryCallback?.invoke(PhoneAutomationHandler.BatteryReading(20.0, true))
        host.batteryCallback?.invoke(PhoneAutomationHandler.BatteryReading(19.0, true))
        assertEquals("电量抖动不重复连发", 1, emitted.size)

        host.powerCallback?.invoke(false)
        host.batteryCallback?.invoke(PhoneAutomationHandler.BatteryReading(19.0, false))
        assertEquals(2, emitted.size)
        assertEquals(PhoneAutomationHandler.EVENT_CHARGING_STOPPED, emitted[1].first)
        host.powerCallback?.invoke(false)
        host.batteryCallback?.invoke(PhoneAutomationHandler.BatteryReading(19.0, false))
        assertEquals("断电广播与电池广播重复不连发", 2, emitted.size)
        host.powerCallback?.invoke(true)
        assertEquals(3, emitted.size)
        assertEquals(PhoneAutomationHandler.EVENT_CHARGING_STARTED, emitted[2].first)
    }

    @Test
    fun listenerLifecycleRegistersOnlyWhenNeededAndUnregistersOnRemovalOrStop() {
        val host = FakeHost()
        PhoneAutomationHandler.listenerHostFactoryForTest = { host }
        val ctx = FakeContext(memoryPrefs())

        assertFalse(PhoneAutomationHandler.start(ctx, config()))
        assertEquals(0, host.wifiStartCalls)
        assertEquals(0, host.bluetoothStartCalls)
        assertEquals(0, host.batteryStartCalls)

        assertTrue(PhoneAutomationHandler.start(ctx, config(wifi = true)))
        assertEquals(1, host.wifiStartCalls)
        assertEquals(0, host.bluetoothStartCalls)
        assertEquals(0, host.batteryStartCalls)

        assertTrue(
            PhoneAutomationHandler.start(
                ctx,
                config(wifi = true, bluetooth = true, charging = true),
            ),
        )
        assertEquals("重复协调不重复注册 Wi-Fi", 1, host.wifiStartCalls)
        assertEquals(1, host.bluetoothStartCalls)
        assertEquals(1, host.batteryStartCalls)

        assertTrue(
            PhoneAutomationHandler.start(
                ctx,
                config(bluetooth = true),
            ),
        )
        assertEquals("移除 Wi-Fi 任务时反注册 Wi-Fi 监听", 1, host.wifiStopCalls)
        assertEquals("移除充电/电量任务时反注册电池监听", 1, host.batteryStopCalls)
        assertEquals(1, host.bluetoothStartCalls)
        assertEquals(0, host.bluetoothStopCalls)

        assertFalse(PhoneAutomationHandler.start(ctx, config()))
        assertEquals(1, host.bluetoothStopCalls)

        assertTrue(PhoneAutomationHandler.start(ctx, config(charging = true)))
        assertEquals(2, host.batteryStartCalls)
        assertTrue(PhoneAutomationHandler.stop())
        assertEquals(2, host.batteryStopCalls)
        assertTrue(PhoneAutomationHandler.stop())
        assertEquals("重复 stop 不重复反注册", 2, host.batteryStopCalls)
    }

    @Test
    fun hitEventWritesHistoryStoreAndDispatchesThroughSeams() {
        val ctx = FakeContext(memoryPrefs())
        val dispatched = ArrayList<Pair<String, Map<String, Any?>>>()
        PhoneAutomationHandler.dispatchOverrideForTest = { type, payload ->
            dispatched.add(type to payload)
            true
        }

        assertTrue(
            PhoneAutomationHandler.onPhoneEvent(
                ctx,
                PhoneAutomationHandler.EVENT_WIFI_CONNECTED,
                mapOf(
                    "ssid" to "Home",
                    "networkTransport" to "wifi",
                    "occurredAt" to 1234L,
                ),
            ),
        )
        val store = AutomationEventHistoryStore.get(ctx)
        val page = store.list()
        assertEquals(1, page.entries.size)
        val entry = page.entries[0]
        assertEquals("phone", entry.source)
        assertEquals(PhoneAutomationHandler.EVENT_WIFI_CONNECTED, entry.type)
        assertEquals(1234L, entry.occurredAt)
        assertEquals("Home", entry.payload["ssid"])
        assertTrue(entry.eventId.startsWith("evt_"))
        assertEquals(1, dispatched.size)
        assertEquals(PhoneAutomationHandler.EVENT_WIFI_CONNECTED, dispatched[0].first)
        assertEquals(entry.eventId, dispatched[0].second["eventId"])
        assertEquals(1234L, dispatched[0].second["occurredAt"])

        assertTrue(
            PhoneAutomationHandler.onPhoneEvent(
                ctx,
                PhoneAutomationHandler.EVENT_CHARGING_STARTED,
                mapOf("eventId" to "evt-fixed", "occurredAt" to 2000L),
            ),
        )
        assertTrue(
            PhoneAutomationHandler.onPhoneEvent(
                ctx,
                PhoneAutomationHandler.EVENT_CHARGING_STARTED,
                mapOf("eventId" to "evt-fixed", "occurredAt" to 2000L),
            ),
        )
        assertEquals("相同 eventId 幂等不重复落盘", 2, store.list().entries.size)

        assertFalse(
            PhoneAutomationHandler.onPhoneEvent(ctx, "unknown.event", emptyMap()),
        )

        // 真实接缝：协调器命中 Wi-Fi 降级离开事件 → Handler → 事件历史单例 + 分发
        store.clear()
        dispatched.clear()
        val host = FakeHost()
        PhoneAutomationHandler.listenerHostFactoryForTest = { host }
        PhoneAutomationHandler.start(
            ctx,
            config(wifi = true, wifiSsids = listOf("Home")),
        )
        host.wifiSnapshot = PhoneAutomationHandler.WifiSnapshot(
            ssid = null,
            transport = "cellular",
            status = PhoneAutomationHandler.STATUS_UNAVAILABLE_NO_PERMISSION,
            degraded = true,
        )
        host.wifiCallback?.invoke()
        val degradedEntries = store.list().entries
        assertEquals(1, degradedEntries.size)
        assertEquals(PhoneAutomationHandler.EVENT_WIFI_DISCONNECTED, degradedEntries[0].type)
        assertEquals("Home", degradedEntries[0].payload["ssid"])
        assertEquals("cellular", degradedEntries[0].payload["networkTransport"])
        assertEquals(
            PhoneAutomationHandler.STATUS_UNAVAILABLE_NO_PERMISSION,
            degradedEntries[0].payload["status"],
        )
        assertEquals(1, dispatched.size)
        assertNotNull(degradedEntries[0].eventId)
    }
}
