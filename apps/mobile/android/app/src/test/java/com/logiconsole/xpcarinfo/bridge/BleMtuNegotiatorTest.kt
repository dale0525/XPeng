package com.logiconsole.xpcarinfo.bridge

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * 早到 onMtuChanged 修复的纯 JVM 状态机覆盖（无 Android 依赖）。
 *
 * 覆盖：早到有效 MTU（>= / < 目标值）、早到失败/无效 MTU、正常二次回调、
 * 重复回调、requestMtu 返 false/抛异常/无第二次回调的兜底推进、
 * 无缓存真实失败/超时、断连/重连/新代次清理、V2 最低 MTU 门槛（153 = 150B + 3）、
 * V3 逐帧校验口径（最低 23）、无缓存首轮不启用 1s 短兜底、SecurityException 安全中止。
 */
class BleMtuNegotiatorTest {

    @Test
    fun earlyValidMtuAtOrAboveTargetSkipsSecondRequest() {
        for (mtu in listOf(BleMtuNegotiator.TARGET_MTU, 247, 517)) {
            val n = BleMtuNegotiator()
            n.beginAttempt()
            val early = n.onMtuChanged(0, mtu)
            assertEquals(BleMtuNegotiator.Kind.CACHED_EARLY, early.kind)
            assertEquals(mtu, early.mtu)
            assertEquals(mtu, n.cachedEarlyMtu)
            assertEquals(BleMtuNegotiator.Phase.WAIT_SERVICES, n.phase)

            val ready = n.onServicesReady()
            assertEquals(BleMtuNegotiator.Kind.SKIP_REQUEST, ready.kind)
            assertEquals(mtu, ready.mtu)
            assertEquals(BleMtuNegotiator.Phase.ADVANCING, n.phase)
            assertEquals(mtu, n.usedMtu)
        }
    }

    @Test
    fun earlyMtuBetweenV2FloorAndTargetFallsBackOnTimeout() {
        for (mtu in listOf(BleMtuNegotiator.V2_MIN_USABLE_MTU, 155, 159)) {
            val n = BleMtuNegotiator()
            n.beginAttempt()
            assertEquals(BleMtuNegotiator.Kind.CACHED_EARLY, n.onMtuChanged(0, mtu).kind)

            val ready = n.onServicesReady()
            assertEquals(BleMtuNegotiator.Kind.REQUEST, ready.kind)
            assertEquals(BleMtuNegotiator.TARGET_MTU, ready.mtu)

            val started = n.onRequestMtuResult(true)
            assertEquals(BleMtuNegotiator.Kind.REQUEST_STARTED, started.kind)
            assertTrue(started.shortFallback)
            assertTrue(n.hasUsableCachedMtu())

            val timeout = n.onTimeout(n.epoch)
            assertEquals(BleMtuNegotiator.Kind.FALLBACK, timeout.kind)
            assertEquals(mtu, timeout.mtu)
            assertTrue(timeout.shortFallback)
            assertEquals(BleMtuNegotiator.Phase.ADVANCING, n.phase)
            assertEquals(mtu, n.usedMtu)
        }
    }

    @Test
    fun earlyValidMtuBelowTargetUsesNormalSecondCallback() {
        for (earlyMtu in listOf(23, 100, 152)) {
            val n = BleMtuNegotiator()
            n.beginAttempt()
            assertEquals(BleMtuNegotiator.Kind.CACHED_EARLY, n.onMtuChanged(0, earlyMtu).kind)
            assertEquals(BleMtuNegotiator.Kind.REQUEST, n.onServicesReady().kind)
            val started = n.onRequestMtuResult(true)
            assertEquals(BleMtuNegotiator.Kind.REQUEST_STARTED, started.kind)
            assertFalse("V2 低 MTU 缓存不得启用 1s 短兜底", started.shortFallback)
            assertEquals(BleMtuNegotiator.Phase.REQUEST_PENDING, n.phase)

            val callback = n.onMtuChanged(0, 247)
            assertEquals(BleMtuNegotiator.Kind.CALLBACK, callback.kind)
            assertEquals(247, callback.mtu)
            assertEquals(BleMtuNegotiator.Phase.ADVANCING, n.phase)
            assertEquals(247, n.usedMtu)
        }
    }

    @Test
    fun earlyFailedOrInvalidMtuCallbackIsIgnoredWithoutClosingOrCaching() {
        val cases = listOf(
            1 to 247,   // GATT status failure
            133 to 247, // GATT 133
            0 to 0,
            0 to -1,
            0 to 22,    // 小于 BLE 最小 MTU 23
            0 to 518,   // 超过常用上限 517
        )
        for ((status, mtu) in cases) {
            val n = BleMtuNegotiator()
            n.beginAttempt()
            val d = n.onMtuChanged(status, mtu)
            assertEquals(BleMtuNegotiator.Kind.IGNORED_EARLY, d.kind)
            assertEquals(-1, n.cachedEarlyMtu)
            assertEquals(BleMtuNegotiator.Phase.WAIT_SERVICES, n.phase)

            // 早到失败/无效不缓存；服务发现后仍正常走 requestMtu。
            val ready = n.onServicesReady()
            assertEquals(BleMtuNegotiator.Kind.REQUEST, ready.kind)
            assertEquals(BleMtuNegotiator.TARGET_MTU, ready.mtu)
        }
    }

    @Test
    fun earlyFailedCallbackDoesNotDiscardEarlierValidCache() {
        val n = BleMtuNegotiator()
        n.beginAttempt()
        assertEquals(BleMtuNegotiator.Kind.CACHED_EARLY, n.onMtuChanged(0, 247).kind)
        assertEquals(BleMtuNegotiator.Kind.IGNORED_EARLY, n.onMtuChanged(1, 0).kind)
        assertEquals(247, n.cachedEarlyMtu)
        assertEquals(BleMtuNegotiator.Kind.SKIP_REQUEST, n.onServicesReady().kind)
    }

    @Test
    fun normalRequestCallbackIsConsumedOnceAndDuplicatesNeverAdvanceAgain() {
        val n = BleMtuNegotiator()
        n.beginAttempt()
        assertEquals(BleMtuNegotiator.Kind.REQUEST, n.onServicesReady().kind)
        assertEquals(BleMtuNegotiator.Kind.REQUEST_STARTED, n.onRequestMtuResult(true).kind)

        val first = n.onMtuChanged(0, 247)
        assertEquals(BleMtuNegotiator.Kind.CALLBACK, first.kind)
        assertEquals(BleMtuNegotiator.Phase.ADVANCING, n.phase)
        val duplicate = n.onMtuChanged(0, 247)
        assertEquals(BleMtuNegotiator.Kind.IGNORE_DUPLICATE, duplicate.kind)
        assertEquals(BleMtuNegotiator.Phase.ADVANCING, n.phase)
        assertEquals(247, n.usedMtu)
    }

    @Test
    fun duplicateEarlyCallbacksNeverDowngradeCachedMtu() {
        val n = BleMtuNegotiator()
        n.beginAttempt()
        assertEquals(BleMtuNegotiator.Kind.CACHED_EARLY, n.onMtuChanged(0, 100).kind)
        assertEquals(BleMtuNegotiator.Kind.IGNORE_DUPLICATE, n.onMtuChanged(0, 100).kind)
        assertEquals(BleMtuNegotiator.Kind.CACHED_EARLY, n.onMtuChanged(0, 180).kind)
        assertEquals(BleMtuNegotiator.Kind.IGNORE_DUPLICATE, n.onMtuChanged(0, 23).kind)
        assertEquals(180, n.cachedEarlyMtu)
        val ready = n.onServicesReady()
        assertEquals(BleMtuNegotiator.Kind.SKIP_REQUEST, ready.kind)
        assertEquals(180, ready.mtu)
        assertEquals(BleMtuNegotiator.Kind.IGNORE_DUPLICATE, n.onMtuChanged(0, 247).kind)
    }

    @Test
    fun requestMtuFalseOrThrowWithUsableCacheFallsBackAndWithoutCacheFails() {
        val withCache = BleMtuNegotiator()
        withCache.beginAttempt()
        withCache.onMtuChanged(0, 155)
        withCache.onServicesReady()
        val fallback = withCache.onRequestMtuResult(false, "request_false")
        assertEquals(BleMtuNegotiator.Kind.FALLBACK, fallback.kind)
        assertEquals(155, fallback.mtu)
        assertEquals(BleMtuNegotiator.Phase.ADVANCING, withCache.phase)

        val withThrow = BleMtuNegotiator()
        withThrow.beginAttempt()
        withThrow.onMtuChanged(0, 155)
        withThrow.onServicesReady()
        val outcome = BleMtuRequestFlow.run(withThrow) { throw IllegalStateException("boom") }
        assertEquals(BleMtuNegotiator.Kind.FALLBACK, outcome.kind)
        assertEquals(155, outcome.mtu)
        assertEquals("request_threw_IllegalStateException", outcome.failureLabel)
        assertTrue(outcome.writeCccd)

        val noCache = BleMtuNegotiator()
        noCache.beginAttempt()
        noCache.onServicesReady()
        val failed = noCache.onRequestMtuResult(false, "request_false")
        assertEquals(BleMtuNegotiator.Kind.FAILED, failed.kind)
        assertEquals("MTU request failed to start", failed.reason)
        assertEquals(BleMtuNegotiator.Phase.FAILED, noCache.phase)
    }

    @Test
    fun requestFailureCallbackWithUsableCacheFallsBackAndWithoutCacheKeepsOriginalReason() {
        val withCache = BleMtuNegotiator()
        withCache.beginAttempt()
        withCache.onMtuChanged(0, 155)
        withCache.onServicesReady()
        val cbFail = withCache.onMtuChanged(1, 0)
        assertEquals(BleMtuNegotiator.Kind.FALLBACK, cbFail.kind)
        assertEquals(155, cbFail.mtu)

        val noCache = BleMtuNegotiator()
        noCache.beginAttempt()
        noCache.onServicesReady()
        val cbFail2 = noCache.onMtuChanged(2, 0)
        assertEquals(BleMtuNegotiator.Kind.FAILED, cbFail2.kind)
        assertEquals("MTU negotiation failed: 2", cbFail2.reason)
    }

    @Test
    fun noCacheTrueTimeoutStillFailsThroughFailurePath() {
        val n = BleMtuNegotiator()
        n.beginAttempt()
        n.onServicesReady()
        val started = n.onRequestMtuResult(true)
        assertEquals(BleMtuNegotiator.Kind.REQUEST_STARTED, started.kind)
        assertFalse("无缓存首轮不得启用 1s 短兜底", started.shortFallback)
        val timeout = n.onTimeout(n.epoch)
        assertEquals(BleMtuNegotiator.Kind.FAILED, timeout.kind)
        assertEquals("MTU negotiation timeout", timeout.reason)
        assertEquals(BleMtuNegotiator.Phase.FAILED, n.phase)
    }

    @Test
    fun noCacheDelayedCallbackAfterOneSecondStillSucceeds() {
        // 无缓存首轮不挂 1s 短兜底；模拟 1.5s 后才到达的正常回调不会被提前判失败。
        val n = BleMtuNegotiator()
        n.beginAttempt()
        assertEquals(BleMtuNegotiator.Kind.REQUEST, n.onServicesReady().kind)
        val outcome = BleMtuRequestFlow.run(n) { true }
        assertEquals(BleMtuNegotiator.Kind.REQUEST_STARTED, outcome.kind)
        assertFalse(outcome.shortFallback)
        assertEquals(BleMtuNegotiator.Phase.REQUEST_PENDING, n.phase)

        val callback = n.onMtuChanged(0, 247)
        assertEquals(BleMtuNegotiator.Kind.CALLBACK, callback.kind)
        assertEquals(247, callback.mtu)
        assertEquals(BleMtuNegotiator.Phase.ADVANCING, n.phase)
    }

    @Test
    fun invalidPendingCallbackWithoutCacheFails() {
        val n = BleMtuNegotiator()
        n.beginAttempt()
        n.onServicesReady()
        val d = n.onMtuChanged(0, 0)
        assertEquals(BleMtuNegotiator.Kind.FAILED, d.kind)
        assertEquals("MTU negotiation invalid: 0", d.reason)
    }

    @Test
    fun v2LowMtu23AndFloorMinusOneCannotFallbackAndReportTooSmall() {
        val min = BleMtuNegotiator.V2_MIN_USABLE_MTU
        assertEquals(153, min) // 车端 150B 状态表指示帧 + ATT 3B 头
        for (mtu in listOf(BleMtuNegotiator.MIN_VALID_MTU, min - 1)) {
            val onFailure = BleMtuNegotiator()
            onFailure.beginAttempt()
            onFailure.onMtuChanged(0, mtu)
            assertEquals(BleMtuNegotiator.Kind.REQUEST, onFailure.onServicesReady().kind)
            val started = onFailure.onRequestMtuResult(true)
            assertFalse(started.shortFallback)
            val failed = onFailure.onMtuChanged(1, 0)
            assertEquals(BleMtuNegotiator.Kind.FAILED, failed.kind)
            assertEquals("MTU too small: $mtu < $min", failed.reason)
            assertEquals(-1, onFailure.usedMtu)
            assertEquals(BleMtuNegotiator.Phase.FAILED, onFailure.phase)

            val requestFalse = BleMtuNegotiator()
            requestFalse.beginAttempt()
            requestFalse.onMtuChanged(0, mtu)
            requestFalse.onServicesReady()
            val outcome = BleMtuRequestFlow.run(requestFalse) { false }
            assertEquals(BleMtuNegotiator.Kind.FAILED, outcome.kind)
            assertFalse(outcome.writeCccd)
            assertEquals("MTU too small: $mtu < $min", outcome.closeReason)
            assertEquals(BleMtuNegotiator.Phase.FAILED, requestFalse.phase)
        }
    }

    @Test
    fun v2MtuAtFloor153IsUsableAndFloorMinusOneIsNot() {
        val n = BleMtuNegotiator()
        assertFalse(n.isUsableMtu(BleMtuNegotiator.MIN_VALID_MTU))
        assertFalse(n.isUsableMtu(BleMtuNegotiator.V2_MIN_USABLE_MTU - 1))
        assertTrue(n.isUsableMtu(BleMtuNegotiator.V2_MIN_USABLE_MTU))
        assertTrue(n.isUsableMtu(BleMtuNegotiator.TARGET_MTU))

        val atFloor = BleMtuNegotiator()
        atFloor.beginAttempt()
        atFloor.onMtuChanged(0, BleMtuNegotiator.V2_MIN_USABLE_MTU)
        assertTrue(atFloor.hasUsableCachedMtu())
        atFloor.onServicesReady()
        assertTrue(atFloor.onRequestMtuResult(true).shortFallback)
        assertEquals(BleMtuNegotiator.Kind.FALLBACK, atFloor.onTimeout(atFloor.epoch).kind)
    }

    @Test
    fun v2SecondCallbackBelowFloorFailsWithoutCccdFallback() {
        for (mtu in listOf(BleMtuNegotiator.MIN_VALID_MTU, BleMtuNegotiator.V2_MIN_USABLE_MTU - 1)) {
            val n = BleMtuNegotiator()
            n.beginAttempt()
            assertEquals(BleMtuNegotiator.Kind.CACHED_EARLY, n.onMtuChanged(0, mtu).kind)
            assertEquals(BleMtuNegotiator.Kind.REQUEST, n.onServicesReady().kind)
            assertEquals(BleMtuNegotiator.Kind.REQUEST_STARTED, n.onRequestMtuResult(true).kind)

            val second = n.onMtuChanged(0, mtu)
            assertEquals(BleMtuNegotiator.Kind.FAILED, second.kind)
            assertEquals("MTU too small: $mtu < ${BleMtuNegotiator.V2_MIN_USABLE_MTU}", second.reason)
            assertEquals(BleMtuNegotiator.Phase.FAILED, n.phase)
            assertEquals(-1, n.usedMtu)
            assertEquals(-1, n.cachedEarlyMtu)
        }
    }

    @Test
    fun v2HighCachedMtuThenSecondCallbackLowFailsAndNeverReusesOldMtu() {
        val pending = BleMtuNegotiator()
        pending.beginAttempt()
        pending.onMtuChanged(0, 155)
        pending.onServicesReady()
        pending.onRequestMtuResult(true)
        val lowPending = pending.onMtuChanged(0, 152)
        assertEquals(BleMtuNegotiator.Kind.FAILED, lowPending.kind)
        assertEquals("MTU too small: 152 < ${BleMtuNegotiator.V2_MIN_USABLE_MTU}", lowPending.reason)
        assertEquals(-1, pending.usedMtu)
        assertEquals(-1, pending.cachedEarlyMtu)

        val skipped = BleMtuNegotiator()
        skipped.beginAttempt()
        skipped.onMtuChanged(0, 160)
        assertEquals(BleMtuNegotiator.Kind.SKIP_REQUEST, skipped.onServicesReady().kind)
        val lowAfterSkip = skipped.onMtuChanged(0, 152)
        assertEquals(BleMtuNegotiator.Kind.FAILED, lowAfterSkip.kind)
        assertEquals("MTU too small: 152 < ${BleMtuNegotiator.V2_MIN_USABLE_MTU}", lowAfterSkip.reason)
        assertEquals(BleMtuNegotiator.Phase.FAILED, skipped.phase)
        assertEquals(-1, skipped.usedMtu)
    }

    @Test
    fun nonVehicleProfileMin23AllowsSecondCallback23() {
        val profile = BleMtuNegotiator()
        profile.configureMinUsableMtu(BleMtuNegotiator.MIN_VALID_MTU)
        profile.beginAttempt()
        assertEquals(BleMtuNegotiator.Kind.REQUEST, profile.onServicesReady().kind)
        assertEquals(BleMtuNegotiator.Kind.REQUEST_STARTED, profile.onRequestMtuResult(true).kind)
        val callback = profile.onMtuChanged(0, BleMtuNegotiator.MIN_VALID_MTU)
        assertEquals(BleMtuNegotiator.Kind.CALLBACK, callback.kind)
        assertEquals(BleMtuNegotiator.MIN_VALID_MTU, callback.mtu)
        assertEquals(BleMtuNegotiator.MIN_VALID_MTU, profile.usedMtu)
        assertEquals(BleMtuNegotiator.Phase.ADVANCING, profile.phase)
    }

    @Test
    fun v3KeepsPerFrameValidationAndAllows23Fallback() {
        // V3 不在原生层套 V2 的 153 门槛，沿用 JS 逐帧 frameFitsNegotiatedMtu 校验。
        val v3 = BleMtuNegotiator()
        v3.configureMinUsableMtu(BleMtuNegotiator.MIN_VALID_MTU)
        v3.beginAttempt()
        assertEquals(BleMtuNegotiator.Kind.CACHED_EARLY, v3.onMtuChanged(0, 23).kind)
        assertTrue(v3.hasUsableCachedMtu())
        v3.onServicesReady()
        val started = v3.onRequestMtuResult(true)
        assertTrue(started.shortFallback)
        val fallback = v3.onTimeout(v3.epoch)
        assertEquals(BleMtuNegotiator.Kind.FALLBACK, fallback.kind)
        assertEquals(23, fallback.mtu)
        assertEquals(23, v3.usedMtu)

        // 同一份 23 缓存在默认 V2 口径下拒绝兜底成功。
        val v2 = BleMtuNegotiator()
        v2.beginAttempt()
        v2.onMtuChanged(0, 23)
        assertFalse(v2.hasUsableCachedMtu())
    }

    @Test
    fun securityExceptionAbortsRequestWithoutCccdWriteAndClearsCache() {
        val n = BleMtuNegotiator()
        val epochBefore = n.beginAttempt()
        n.onMtuChanged(0, 155) // 即使有可用缓存也绝不兜底成功
        n.onServicesReady()
        val outcome = BleMtuRequestFlow.run(n) { throw SecurityException("permission revoked") }
        assertEquals(BleMtuNegotiator.Kind.SECURITY_ABORT, outcome.kind)
        assertFalse("权限异常后绝不能再写 CCCD", outcome.writeCccd)
        assertEquals("BLE permission denied", outcome.closeReason)
        assertEquals("security_exception", outcome.failureLabel)
        assertEquals(BleMtuNegotiator.Phase.FAILED, n.phase)
        assertEquals(-1, n.cachedEarlyMtu)
        assertEquals(-1, n.usedMtu)
        assertTrue(n.epoch > epochBefore)
        // 旧 epoch 的短兜底定时器即使迟到也不会再推进。
        assertEquals(BleMtuNegotiator.Kind.IGNORE_STALE, n.onTimeout(epochBefore).kind)
    }

    @Test
    fun safeReleaseCallsBothEvenWhenBothThrowSecurityException() {
        var disconnected = 0
        var closed = 0
        val errors = mutableListOf<String>()
        BleSafeRelease.release(
            disconnect = {
                disconnected += 1
                throw SecurityException("disconnect denied")
            },
            close = {
                closed += 1
                throw SecurityException("close denied")
            },
            onError = { stage, error -> errors.add("$stage:${error.javaClass.simpleName}") },
        )
        assertEquals(1, disconnected)
        assertEquals(1, closed)
        assertEquals(listOf("disconnect:SecurityException", "close:SecurityException"), errors)
    }

    @Test
    fun disconnectReconnectAndNewGenerationClearStateAndIsolateStaleTimeouts() {
        val n = BleMtuNegotiator()
        val firstEpoch = n.beginAttempt()
        n.onMtuChanged(0, 247)
        assertEquals(247, n.cachedEarlyMtu)

        // 关闭/断连：缓存与状态全清，旧 epoch 超时作废。
        n.invalidate()
        assertEquals(BleMtuNegotiator.Phase.IDLE, n.phase)
        assertEquals(-1, n.cachedEarlyMtu)
        assertEquals(-1, n.usedMtu)

        // 重连新代次：不带上一代缓存，旧缓存不会再触发 skip。
        val secondEpoch = n.beginAttempt()
        assertTrue(secondEpoch > firstEpoch)
        assertEquals(-1, n.cachedEarlyMtu)
        assertEquals(BleMtuNegotiator.Phase.WAIT_SERVICES, n.phase)
        assertEquals(BleMtuNegotiator.Kind.REQUEST, n.onServicesReady().kind)

        // 已进入 REQUEST_PENDING 后旧 epoch 的超时不得推进/失败当前连接。
        val stale = n.onTimeout(firstEpoch)
        assertEquals(BleMtuNegotiator.Kind.IGNORE_STALE, stale.kind)
        assertEquals(BleMtuNegotiator.Phase.REQUEST_PENDING, n.phase)

        // 当前代次超时（无缓存）才真正失败。
        assertEquals(BleMtuNegotiator.Kind.FAILED, n.onTimeout(secondEpoch).kind)
    }

    @Test
    fun newAttemptIsolatesPreviousRequestAndDuplicates() {
        val n = BleMtuNegotiator()
        val epoch1 = n.beginAttempt()
        n.onMtuChanged(0, 100)
        n.onServicesReady()
        n.onRequestMtuResult(true)

        val epoch2 = n.beginAttempt()
        assertTrue(epoch2 > epoch1)
        assertEquals(BleMtuNegotiator.Phase.WAIT_SERVICES, n.phase)
        assertEquals(BleMtuNegotiator.Kind.IGNORE_STALE, n.onTimeout(epoch1).kind)
        assertEquals(BleMtuNegotiator.Phase.WAIT_SERVICES, n.phase)

        n.invalidate()
        assertEquals(BleMtuNegotiator.Phase.IDLE, n.phase)
        assertEquals(BleMtuNegotiator.Kind.IGNORE_DUPLICATE, n.onMtuChanged(0, 247).kind)
        assertEquals(-1, n.cachedEarlyMtu)
    }

    @Test
    fun validMtuBounds() {
        val n = BleMtuNegotiator()
        assertFalse(n.isValidMtu(22))
        assertTrue(n.isValidMtu(23))
        assertTrue(n.isValidMtu(160))
        assertTrue(n.isValidMtu(247))
        assertTrue(n.isValidMtu(517))
        assertFalse(n.isValidMtu(518))
        assertFalse(n.isValidMtu(0))
        assertFalse(n.isValidMtu(-1))
        n.configureMinUsableMtu(1)
        assertEquals(BleMtuNegotiator.MIN_VALID_MTU, n.minUsableMtu)
    }
}
