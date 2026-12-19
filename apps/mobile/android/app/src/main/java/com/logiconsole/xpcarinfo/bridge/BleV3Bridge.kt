package com.logiconsole.xpcarinfo.bridge

/**
 * 三代蓝牙数字钥匙（V3）原生桥接的纯 JVM 逻辑（Issue #22 · WP-B）。
 *
 * 只放可被 JVM 单测直接覆盖的纯函数：
 * - GATT 服务发现结果 → `V3LinkSurvey` 拓扑结构（service/char UUID + handle + properties）；
 * - 特征 properties 位域 → 可读属性名（与 `XpengBleModule.describeGatt` 同一口径）；
 * - R7 MTU 门禁：单帧长度必须 `<= negotiatedMtu - 3`，绝不盲截断；
 * - hex ↔ bytes 编解码（与 JS 侧 `toHex`/`fromHex` 对齐）。
 *
 * 本文件不依赖任何 Android / React Native 类型，保证 `testDebugUnitTest` 可跑。
 */
object BleV3Bridge {
    /** Android `BluetoothGattCharacteristic.PROPERTY_*` 位值（不 import Android 以保持纯 JVM）。 */
    const val PROP_READ = 0x02
    const val PROP_WRITE_NO_RESPONSE = 0x04
    const val PROP_WRITE = 0x08
    const val PROP_NOTIFY = 0x10
    const val PROP_INDICATE = 0x20

    /** 一次服务发现得到的原始特征（properties 已转成可读名列表）。 */
    data class RawChar(val uuid: String, val handle: Int, val properties: List<String>)

    /** 一次服务发现得到的原始服务。 */
    data class RawService(val uuid: String, val characteristics: List<RawChar>)

    data class TopologyChar(val uuid: String, val handle: Int, val properties: List<String>)

    data class TopologyService(val service: String, val characteristics: List<TopologyChar>)

    /** 回传 JS 的拓扑结构（字段名与 `GattTopology` 契约对齐）。 */
    data class Topology(
        val services: List<TopologyService>,
        val negotiatedMtu: Int,
        val cccd: String,
    )

    /** properties 位域 → 属性名（顺序固定，便于跨次 diff；与既有 `characteristicProps` 一致）。 */
    fun propertiesToNames(props: Int): List<String> {
        val names = ArrayList<String>()
        if (props and PROP_READ != 0) names.add("READ")
        if (props and PROP_WRITE != 0) names.add("WRITE")
        if (props and PROP_WRITE_NO_RESPONSE != 0) names.add("WRITE_NO_RESPONSE")
        if (props and PROP_NOTIFY != 0) names.add("NOTIFY")
        if (props and PROP_INDICATE != 0) names.add("INDICATE")
        return names
    }

    /** 组装拓扑结构；`negotiatedMtu <= 0`（尚未协商）原样保留，由 JS 侧判缺失。 */
    fun buildTopology(raw: List<RawService>, negotiatedMtu: Int, cccd: String): Topology {
        val services = raw.map { svc ->
            TopologyService(
                service = svc.uuid,
                characteristics = svc.characteristics.map { c ->
                    TopologyChar(uuid = c.uuid, handle = c.handle, properties = c.properties)
                },
            )
        }
        return Topology(services = services, negotiatedMtu = negotiatedMtu, cccd = cccd)
    }

    /** 单次 ATT 写能承载的最大字节数（`negotiatedMtu - 3`）；MTU 未知返回 -1。 */
    fun maxWritePayload(negotiatedMtu: Int): Int = if (negotiatedMtu > 0) negotiatedMtu - 3 else -1

    /**
     * R7：单帧 V3 必须放得进协商 MTU（`<= negotiatedMtu - 3`）。
     * MTU 未知或超限一律返回 false——绝不盲截断坏帧。
     */
    fun frameFitsMtu(frameLength: Int, negotiatedMtu: Int): Boolean {
        if (frameLength <= 0) return false
        val max = maxWritePayload(negotiatedMtu)
        return max > 0 && frameLength <= max
    }

    /** 偶数长度纯 hex → 字节；非法输入返回 null。 */
    fun hexToBytes(hex: String): ByteArray? {
        if (hex.isEmpty() || hex.length % 2 != 0) return null
        val out = ByteArray(hex.length / 2)
        for (i in out.indices) {
            val hi = Character.digit(hex[i * 2], 16)
            val lo = Character.digit(hex[i * 2 + 1], 16)
            if (hi < 0 || lo < 0) return null
            out[i] = ((hi shl 4) or lo).toByte()
        }
        return out
    }

    /** 字节 → 小写 hex（与 JS 侧 `toHex` 同形）。 */
    fun bytesToHex(bytes: ByteArray): String {
        val table = "0123456789abcdef"
        val sb = StringBuilder(bytes.size * 2)
        for (b in bytes) {
            val v = b.toInt() and 0xff
            sb.append(table[v ushr 4]).append(table[v and 0x0f])
        }
        return sb.toString()
    }
}
