package com.logiconsole.xpcarinfo.schedule

import com.facebook.react.bridge.Arguments
import com.facebook.react.bridge.Promise
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.bridge.ReactContextBaseJavaModule
import com.facebook.react.bridge.ReactMethod
import com.facebook.react.bridge.ReadableMap
import com.facebook.react.bridge.WritableArray

/**
 * 手机本地事件原生模块 `XpengPhoneEvent`（Issue #78 / T3b）。
 *
 * 已由 `XpengNetPackage` 预注册，对齐 `native-schedule.ts` 的 6 个 phone 方法：
 * checkPhonePermission / getPhonePermissionStatus / getPairedBluetoothDevices /
 * getPairedBluetoothDevicesWithStatus / startPhoneEventListener / stopPhoneEventListener。
 * 所有入口 fail-safe：权限缺失或异常返回结构化状态/false，绝不抛 SecurityException 崩溃。
 */
class XpengPhoneEventModule(private val ctx: ReactApplicationContext) :
    ReactContextBaseJavaModule(ctx) {
    override fun getName(): String = "XpengPhoneEvent"

    @ReactMethod
    fun checkPhonePermission(permission: String?, promise: Promise) {
        try {
            val appCtx = ctx.applicationContext ?: ctx
            promise.resolve(PhoneAutomationHandler.checkPermission(appCtx, permission))
        } catch (_: Exception) {
            promise.resolve(false)
        }
    }

    @ReactMethod
    fun getPhonePermissionStatus(permission: String?, promise: Promise) {
        try {
            val appCtx = ctx.applicationContext ?: ctx
            val status = PhoneAutomationHandler.getPermissionStatus(appCtx, permission)
            promise.resolve(
                Arguments.createMap().apply {
                    putBoolean("granted", status.granted)
                    putString("status", status.status)
                },
            )
        } catch (_: Exception) {
            promise.resolve(
                Arguments.createMap().apply {
                    putBoolean("granted", false)
                    putString("status", PhoneAutomationHandler.STATUS_UNSUPPORTED)
                },
            )
        }
    }

    @ReactMethod
    fun getPairedBluetoothDevices(promise: Promise) {
        try {
            val appCtx = ctx.applicationContext ?: ctx
            val devices = PhoneAutomationHandler.getPairedBluetoothDevices(appCtx)
            promise.resolve(devicesArray(devices))
        } catch (_: Exception) {
            promise.resolve(Arguments.createArray())
        }
    }

    @ReactMethod
    fun getPairedBluetoothDevicesWithStatus(promise: Promise) {
        try {
            val appCtx = ctx.applicationContext ?: ctx
            val result = PhoneAutomationHandler.getPairedBluetoothDevicesWithStatus(appCtx)
            promise.resolve(
                Arguments.createMap().apply {
                    putString("status", result.status)
                    putArray("devices", devicesArray(result.devices))
                },
            )
        } catch (_: Exception) {
            promise.resolve(
                Arguments.createMap().apply {
                    putString("status", PhoneAutomationHandler.STATUS_UNSUPPORTED)
                    putArray("devices", Arguments.createArray())
                },
            )
        }
    }

    @ReactMethod
    fun startPhoneEventListener(config: ReadableMap?, promise: Promise) {
        try {
            val appCtx = ctx.applicationContext ?: ctx
            if (config == null) {
                promise.resolve(false)
                return
            }
            val raw = runCatching { config.toHashMap() }.getOrNull()
            val parsed = if (raw != null) parseConfig(raw) else null
            if (parsed == null) {
                // 非法配置 fail-closed：绝不调用 stop() 误停现有正常监听。
                promise.resolve(false)
                return
            }
            promise.resolve(PhoneAutomationHandler.start(appCtx, parsed))
        } catch (_: Exception) {
            promise.resolve(false)
        }
    }

    @ReactMethod
    fun stopPhoneEventListener(promise: Promise) {
        try {
            promise.resolve(PhoneAutomationHandler.stop())
        } catch (_: Exception) {
            promise.resolve(false)
        }
    }

    override fun invalidate() {
        try {
            PhoneAutomationHandler.stop()
        } catch (_: Exception) {
            // 模块销毁时反注册失败静默忽略
        }
        super.invalidate()
    }

    private fun devicesArray(
        devices: List<PhoneAutomationHandler.PairedBluetoothDevice>,
    ): WritableArray {
        val array = Arguments.createArray()
        for (device in devices) {
            val map = Arguments.createMap()
            map.putString("name", device.name)
            map.putString("address", device.address)
            map.putBoolean("bonded", device.bonded)
            array.pushMap(map)
        }
        return array
    }

    companion object {
        /** 严格解析 JS 监听配置：任一非法项即返回 null（fail-closed），不丢弃后放宽。 */
        internal fun parseConfig(
            raw: Map<*, *>?,
        ): PhoneAutomationHandler.PhoneEventListenerConfig? {
            if (raw == null) return null
            for (key in listOf("wifi", "bluetooth", "charging", "battery")) {
                if (raw.containsKey(key) && raw[key] !is Boolean) return null
            }
            val wifi = raw["wifi"] == true
            val bluetooth = raw["bluetooth"] == true
            val charging = raw["charging"] == true
            val battery = raw["battery"] == true

            val wifiSsids = ArrayList<String>()
            if (raw.containsKey("wifiSsids")) {
                val list = raw["wifiSsids"] as? List<*> ?: return null
                for (item in list) {
                    val text = (item as? String)?.trim().orEmpty()
                    if (text.isEmpty() || PhoneAutomationHandler.sanitizeSsid(text) == null) {
                        return null
                    }
                    wifiSsids.add(text)
                }
            }

            val bluetoothDevices = ArrayList<PhoneAutomationHandler.BluetoothDeviceTarget>()
            if (raw.containsKey("bluetoothDevices")) {
                val list = raw["bluetoothDevices"] as? List<*> ?: return null
                for (item in list) {
                    val map = item as? Map<*, *> ?: return null
                    if (map.containsKey("address") && map["address"] !is String) return null
                    if (map.containsKey("name") && map["name"] !is String) return null
                    val address = (map["address"] as? String)?.trim().orEmpty()
                    val name = (map["name"] as? String)?.trim().orEmpty()
                    if (address.isEmpty() && name.isEmpty()) return null
                    bluetoothDevices.add(
                        PhoneAutomationHandler.BluetoothDeviceTarget(
                            address = address.takeIf { it.isNotEmpty() },
                            name = name.takeIf { it.isNotEmpty() },
                        ),
                    )
                }
            }

            val batteryThresholds = ArrayList<PhoneAutomationHandler.BatteryThreshold>()
            if (raw.containsKey("batteryThresholds")) {
                val list = raw["batteryThresholds"] as? List<*> ?: return null
                for (item in list) {
                    val map = item as? Map<*, *> ?: return null
                    val direction = map["direction"] as? String
                    val threshold = (map["thresholdPercent"] as? Number)?.toDouble()
                    if (
                        (direction != "below" && direction != "above") ||
                        threshold == null ||
                        !threshold.isFinite() ||
                        threshold < 0.0 ||
                        threshold > 100.0
                    ) {
                        return null
                    }
                    batteryThresholds.add(
                        PhoneAutomationHandler.BatteryThreshold(
                            direction = direction,
                            thresholdPercent = threshold,
                        ),
                    )
                }
            }

            return PhoneAutomationHandler.PhoneEventListenerConfig(
                wifi = wifi || wifiSsids.isNotEmpty(),
                bluetooth = bluetooth || bluetoothDevices.isNotEmpty(),
                charging = charging,
                battery = battery || batteryThresholds.isNotEmpty(),
                wifiSsids = wifiSsids,
                bluetoothDevices = bluetoothDevices,
                batteryThresholds = batteryThresholds,
            )
        }
    }
}
