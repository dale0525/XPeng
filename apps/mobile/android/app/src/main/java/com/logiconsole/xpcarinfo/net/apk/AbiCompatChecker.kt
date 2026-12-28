package com.logiconsole.xpcarinfo.net.apk

enum class AbiCompatStatus {
    COMPATIBLE,
    INCOMPATIBLE,
    UNKNOWN,
}

data class AbiCompatResult(
    val status: AbiCompatStatus,
    val matchedAbis: List<String>,
    val apkAbis: List<String>,
    val deviceAbis: List<String>,
    val reason: String,
)

/**
 * APK 原生库架构与车机支持 ABI 的兼容性判定。
 *
 * 判定顺序：
 * 1. 扫描不完整 → UNKNOWN；
 * 2. 无任何原生库（纯 Java/Kotlin，扫描完整）→ COMPATIBLE（即使车机 ABI 为空也兼容）；
 * 3. 车机未上报 ABI → UNKNOWN；
 * 4. APK ABI 与车机 ABI 有交集 → COMPATIBLE，否则 INCOMPATIBLE。
 */
object AbiCompatChecker {
    fun check(scanResult: AbiScanResult, deviceAbis: List<String>): AbiCompatResult {
        val cleanedDeviceAbis = deviceAbis
            .mapNotNull { it.trim().takeIf(String::isNotEmpty) }
            .distinct()
        val apkAbis = scanResult.abis
            .mapNotNull { it.trim().takeIf(String::isNotEmpty) }
            .distinct()

        if (!scanResult.complete) {
            return AbiCompatResult(
                status = AbiCompatStatus.UNKNOWN,
                matchedAbis = emptyList(),
                apkAbis = apkAbis,
                deviceAbis = cleanedDeviceAbis,
                reason = "APK 或分包扫描不完整，无法准确判断架构兼容性",
            )
        }

        if (scanResult.isPureJava) {
            if (apkAbis.isNotEmpty()) {
                return AbiCompatResult(
                    status = AbiCompatStatus.UNKNOWN,
                    matchedAbis = emptyList(),
                    apkAbis = apkAbis,
                    deviceAbis = cleanedDeviceAbis,
                    reason = "扫描结果矛盾：标记为纯 Java 却包含原生库架构（${apkAbis.joinToString("、")}），无法判断兼容性",
                )
            }
            return AbiCompatResult(
                status = AbiCompatStatus.COMPATIBLE,
                matchedAbis = emptyList(),
                apkAbis = emptyList(),
                deviceAbis = cleanedDeviceAbis,
                reason = "APK 不含原生库（纯 Java/Kotlin），通用兼容所有设备架构",
            )
        }

        if (apkAbis.isEmpty()) {
            return AbiCompatResult(
                status = AbiCompatStatus.UNKNOWN,
                matchedAbis = emptyList(),
                apkAbis = emptyList(),
                deviceAbis = cleanedDeviceAbis,
                reason = "扫描结果异常：未标记纯 Java 且未发现任何有效原生库架构，无法判断兼容性",
            )
        }

        if (cleanedDeviceAbis.isEmpty()) {
            return AbiCompatResult(
                status = AbiCompatStatus.UNKNOWN,
                matchedAbis = emptyList(),
                apkAbis = apkAbis,
                deviceAbis = emptyList(),
                reason = "车机未上报支持的 ABI 架构，无法核对 APK 原生库兼容性",
            )
        }

        val deviceSet = cleanedDeviceAbis.toSet()
        val matched = apkAbis.filter { it in deviceSet }
        if (matched.isNotEmpty()) {
            return AbiCompatResult(
                status = AbiCompatStatus.COMPATIBLE,
                matchedAbis = matched,
                apkAbis = apkAbis,
                deviceAbis = cleanedDeviceAbis,
                reason = "APK 原生库架构（${apkAbis.joinToString("、")}）与车机支持架构匹配：" +
                    matched.joinToString("、"),
            )
        }

        return AbiCompatResult(
            status = AbiCompatStatus.INCOMPATIBLE,
            matchedAbis = emptyList(),
            apkAbis = apkAbis,
            deviceAbis = cleanedDeviceAbis,
            reason = "架构不兼容：APK 仅包含原生库架构 ${apkAbis.joinToString("、")}，" +
                "车机支持 ${cleanedDeviceAbis.joinToString("、")}，无匹配 ABI（例如 64 位包无法安装到 32 位车机）",
        )
    }
}
