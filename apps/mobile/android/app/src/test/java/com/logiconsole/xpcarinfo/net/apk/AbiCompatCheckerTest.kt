package com.logiconsole.xpcarinfo.net.apk

import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class AbiCompatCheckerTest {

    private fun scan(abis: List<String>, pureJava: Boolean, complete: Boolean) =
        AbiScanResult(abis = abis, isPureJava = pureJava, complete = complete)

    @Test
    fun pureJavaIsCompatibleWithDeviceAbis() {
        val result = AbiCompatChecker.check(
            scanResult = scan(emptyList(), pureJava = true, complete = true),
            deviceAbis = listOf("arm64-v8a"),
        )
        assertEquals(AbiCompatStatus.COMPATIBLE, result.status)
        assertTrue(result.matchedAbis.isEmpty())
        assertTrue(result.apkAbis.isEmpty())
        assertTrue(result.reason.contains("纯 Java") || result.reason.contains("无原生库"))
    }

    @Test
    fun pureJavaIsCompatibleEvenWhenDeviceAbisMissing() {
        val result = AbiCompatChecker.check(
            scanResult = scan(emptyList(), pureJava = true, complete = true),
            deviceAbis = emptyList(),
        )
        assertEquals(AbiCompatStatus.COMPATIBLE, result.status)
        assertTrue(result.reason.contains("纯 Java") || result.reason.contains("无原生库"))
    }

    @Test
    fun fatApkWithMatchingAbiIsCompatible() {
        val result = AbiCompatChecker.check(
            scanResult = scan(listOf("arm64-v8a", "armeabi-v7a"), pureJava = false, complete = true),
            deviceAbis = listOf("armeabi-v7a"),
        )
        assertEquals(AbiCompatStatus.COMPATIBLE, result.status)
        assertEquals(listOf("armeabi-v7a"), result.matchedAbis)
        assertEquals(listOf("arm64-v8a", "armeabi-v7a"), result.apkAbis)
        assertEquals(listOf("armeabi-v7a"), result.deviceAbis)
    }

    @Test
    fun arm64OnlyApkPushedTo32BitHeadUnitIsIncompatibleWithReason() {
        val result = AbiCompatChecker.check(
            scanResult = scan(listOf("arm64-v8a"), pureJava = false, complete = true),
            deviceAbis = listOf("armeabi-v7a"),
        )
        assertEquals(AbiCompatStatus.INCOMPATIBLE, result.status)
        assertTrue(result.matchedAbis.isEmpty())
        assertEquals(listOf("arm64-v8a"), result.apkAbis)
        assertEquals(listOf("armeabi-v7a"), result.deviceAbis)
        assertTrue(result.reason.contains("不兼容"))
        assertTrue(result.reason.contains("arm64-v8a"))
        assertTrue(result.reason.contains("armeabi-v7a"))
    }

    @Test
    fun incompleteScanIsUnknown() {
        val result = AbiCompatChecker.check(
            scanResult = scan(listOf("arm64-v8a"), pureJava = false, complete = false),
            deviceAbis = listOf("arm64-v8a"),
        )
        assertEquals(AbiCompatStatus.UNKNOWN, result.status)
        assertTrue(result.reason.contains("不完整"))
    }

    @Test
    fun incompletePureJavaFlagIsStillUnknown() {
        val result = AbiCompatChecker.check(
            scanResult = scan(emptyList(), pureJava = true, complete = false),
            deviceAbis = listOf("arm64-v8a"),
        )
        assertEquals(AbiCompatStatus.UNKNOWN, result.status)
    }

    @Test
    fun nativeApkWithEmptyDeviceAbisIsUnknown() {
        val result = AbiCompatChecker.check(
            scanResult = scan(listOf("arm64-v8a"), pureJava = false, complete = true),
            deviceAbis = emptyList(),
        )
        assertEquals(AbiCompatStatus.UNKNOWN, result.status)
        assertTrue(result.matchedAbis.isEmpty())
        assertTrue(result.reason.contains("车机"))
        assertTrue(result.reason.contains("ABI"))
    }

    @Test
    fun contradictoryPureJavaFlagWithAbisIsUnknown() {
        val result = AbiCompatChecker.check(
            scanResult = scan(listOf("arm64-v8a"), pureJava = true, complete = true),
            deviceAbis = listOf("arm64-v8a"),
        )
        assertEquals(AbiCompatStatus.UNKNOWN, result.status)
        assertTrue(result.reason.contains("矛盾"))
    }

    @Test
    fun notPureJavaWithNoAbisIsUnknown() {
        val result = AbiCompatChecker.check(
            scanResult = scan(emptyList(), pureJava = false, complete = true),
            deviceAbis = listOf("arm64-v8a"),
        )
        assertEquals(AbiCompatStatus.UNKNOWN, result.status)
        assertTrue(result.reason.contains("异常") || result.reason.contains("无法判断"))
    }

    @Test
    fun onlyBlankAbisWithoutPureJavaFlagIsUnknown() {
        val result = AbiCompatChecker.check(
            scanResult = scan(listOf("  ", ""), pureJava = false, complete = true),
            deviceAbis = listOf("arm64-v8a"),
        )
        assertEquals(AbiCompatStatus.UNKNOWN, result.status)
        assertTrue(result.apkAbis.isEmpty())
    }

    @Test
    fun deviceAbisAreTrimmedBlankFilteredAndDeduped() {
        val result = AbiCompatChecker.check(
            scanResult = scan(listOf("arm64-v8a"), pureJava = false, complete = true),
            deviceAbis = listOf(" armeabi-v7a ", "", "   ", "armeabi-v7a"),
        )
        assertEquals(AbiCompatStatus.INCOMPATIBLE, result.status)
        assertEquals(listOf("armeabi-v7a"), result.deviceAbis)
    }
}
