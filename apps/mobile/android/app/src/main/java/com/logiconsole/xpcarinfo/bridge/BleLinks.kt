package com.logiconsole.xpcarinfo.bridge

/**
 * 链路占位判定。
 *
 * 2026-11-13 之前原生模块只维护一个 `gatt`/`scanning` 字段，于是车辆数字钥匙的常驻
 * 连接（登录后的默认状态）会把充电桩弹窗的 `connectProfile` 一律挡成 `E_BUSY`。车与桩
 * 是两台独立外设，限制只应针对「同一地址重复连接」这一件事。
 */
internal object BleFrameLabels {
    /** 只对已知车辆数字钥匙帧输出固定类别；未知帧/充电桩帧绝不暴露原始前两字节。 */
    fun label(bytes: ByteArray, vehicleDigitalKey: Boolean): String {
        if (!vehicleDigitalKey || bytes.size < 3) return "unknown"
        val a = bytes[0].toInt() and 0xff
        val b = bytes[1].toInt() and 0xff
        val c = bytes[2].toInt() and 0xff
        return when {
            a == 0xef && b == 0x01 && c == 0x04 -> "auth_appn"
            a == 0xef && b == 0x01 && c == 0x10 -> "auth_verify"
            a == 0xed && b == 0x11 && c == 0x18 -> "auth_tbox"
            a == 0xed && b == 0x11 -> "command"
            else -> "unknown"
        }
    }
}

internal object BleLinks {
    /**
     * 这次连接该不该放行。
     *
     * @param active 当前已占位的地址（大写）
     * @param mac 本次请求的地址
     */
    fun admit(active: Collection<String>, mac: String): Boolean = mac.uppercase() !in active
}
