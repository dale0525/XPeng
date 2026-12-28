package com.logiconsole.xpcarinfo.net.adbdiscover

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import java.util.Collections
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger

class AdbLanScannerTest {

    @Test
    fun scansDefaultDualPortsInCandidateOrderAndInvokesCallback() {
        val calls = Collections.synchronizedList(ArrayList<Pair<String, Int>>())
        val hits = Collections.synchronizedList(ArrayList<AdbDiscoveredEndpoint>())
        val hosts = listOf("192.168.1.2", "192.168.1.3")

        val results = AdbLanScanner.scan(
            hosts = hosts,
            probeFn = { host, port, _ ->
                calls.add(host to port)
                true
            },
            concurrency = 4,
            onHit = { hits.add(it) },
        )

        assertEquals(4, results.size)
        assertEquals(
            listOf(
                "192.168.1.2" to 5050,
                "192.168.1.2" to 5555,
                "192.168.1.3" to 5050,
                "192.168.1.3" to 5555,
            ),
            results.map { it.host to it.port },
        )
        assertEquals(results.map { it.host to it.port }.toSet(), calls.toSet())
        assertEquals(results.map { it.host to it.port }.toSet(), hits.map { it.host to it.port }.toSet())
        assertTrue(results.all { it.latencyMs >= 0L })
    }

    @Test
    fun customPortIsValidatedDedupedAndAppended() {
        val calls = Collections.synchronizedList(ArrayList<Pair<String, Int>>())

        val results = AdbLanScanner.scan(
            hosts = listOf("10.0.0.2"),
            ports = listOf(5050, 5050, 0, -1, 70000, 5555),
            customPort = 9999,
            probeFn = { host, port, _ ->
                calls.add(host to port)
                true
            },
        )

        assertEquals(listOf(5050, 5555, 9999), results.map { it.port })
        assertEquals(listOf(5050, 5555, 9999), calls.map { it.second }.sorted())

        val duplicateCustom = ArrayList<Int>()
        AdbLanScanner.scan(
            hosts = listOf("10.0.0.2"),
            ports = listOf(5050),
            customPort = 5050,
            probeFn = { _, port, _ ->
                duplicateCustom.add(port)
                true
            },
        )
        assertEquals(listOf(5050), duplicateCustom)

        val invalidCustom = ArrayList<Int>()
        AdbLanScanner.scan(
            hosts = listOf("10.0.0.2"),
            ports = listOf(5555),
            customPort = 70000,
            probeFn = { _, port, _ ->
                invalidCustom.add(port)
                true
            },
        )
        assertEquals(listOf(5555), invalidCustom)
    }

    @Test
    fun emptyHostsOrEmptyPortsReturnImmediatelyWithoutProbing() {
        val probeCalls = AtomicInteger(0)
        val probe: (String, Int, Int) -> Boolean = { _, _, _ ->
            probeCalls.incrementAndGet()
            true
        }

        assertTrue(AdbLanScanner.scan(hosts = emptyList(), probeFn = probe).isEmpty())
        assertTrue(AdbLanScanner.scan(hosts = listOf("  ", ""), probeFn = probe).isEmpty())
        assertTrue(
            AdbLanScanner.scan(
                hosts = listOf("10.0.0.2"),
                ports = listOf(0, -1, 70000),
                probeFn = probe,
            ).isEmpty(),
        )
        assertEquals(0, probeCalls.get())
    }

    @Test
    fun probeExceptionsAreSwallowedAndOtherHostsStillScanned() {
        val results = AdbLanScanner.scan(
            hosts = listOf("10.0.0.2", "10.0.0.3", "10.0.0.4"),
            ports = listOf(5555),
            probeFn = { host, _, _ ->
                when (host) {
                    "10.0.0.2" -> throw IllegalStateException("boom")
                    "10.0.0.3" -> true
                    else -> false
                }
            },
        )
        assertEquals(listOf("10.0.0.3" to 5555), results.map { it.host to it.port })
    }

    @Test
    fun callbackExceptionDoesNotBreakScan() {
        val results = AdbLanScanner.scan(
            hosts = listOf("10.0.0.2", "10.0.0.3"),
            ports = listOf(5050),
            probeFn = { _, _, _ -> true },
            onHit = { throw RuntimeException("callback boom") },
        )
        assertEquals(2, results.size)
    }

    @Test
    fun cancellationStopsFurtherProbesAndPreCancelledDoesNothing() {
        val cancelled = AtomicBoolean(false)
        val probeCalls = AtomicInteger(0)
        val hitCalls = AtomicInteger(0)
        val results = AdbLanScanner.scan(
            hosts = listOf("10.0.0.2", "10.0.0.3", "10.0.0.4"),
            ports = listOf(5555),
            concurrency = 1,
            cancelled = cancelled,
            probeFn = { host, _, _ ->
                probeCalls.incrementAndGet()
                if (host == "10.0.0.2") {
                    cancelled.set(true)
                    true
                } else {
                    true
                }
            },
            onHit = { hitCalls.incrementAndGet() },
        )

        assertEquals(1, probeCalls.get())
        // 探针在取消后返回成功：不再派发回调，也不计入结果。
        assertTrue(results.isEmpty())
        assertEquals(0, hitCalls.get())

        val preCancelled = AtomicBoolean(true)
        val preCancelledCalls = AtomicInteger(0)
        val preResults = AdbLanScanner.scan(
            hosts = listOf("10.0.0.2"),
            ports = listOf(5555),
            cancelled = preCancelled,
            probeFn = { _, _, _ ->
                preCancelledCalls.incrementAndGet()
                true
            },
        )
        assertTrue(preResults.isEmpty())
        assertEquals(0, preCancelledCalls.get())
    }

    @Test
    fun cancellationInsideHitCallbackStopsRemainingHosts() {
        val cancelled = AtomicBoolean(false)
        val probeCalls = AtomicInteger(0)
        val results = AdbLanScanner.scan(
            hosts = listOf("10.0.0.2", "10.0.0.3", "10.0.0.4"),
            ports = listOf(5555),
            concurrency = 1,
            cancelled = cancelled,
            probeFn = { _, _, _ ->
                probeCalls.incrementAndGet()
                true
            },
            onHit = { cancelled.set(true) },
        )
        assertEquals(1, probeCalls.get())
        assertEquals(listOf("10.0.0.2" to 5555), results.map { it.host to it.port })
    }

    @Test
    fun callbackCancellationKeepsAcceptedHitWhileFirstProbeBlocks() {
        val cancelled = AtomicBoolean(false)
        val firstStarted = CountDownLatch(1)
        val releaseFirst = CountDownLatch(1)
        val secondHit = CountDownLatch(1)
        val caller = Executors.newSingleThreadExecutor()
        try {
            val scanFuture = caller.submit<List<AdbDiscoveredEndpoint>> {
                AdbLanScanner.scan(
                    hosts = listOf("10.0.0.1", "10.0.0.2"),
                    ports = listOf(5555),
                    concurrency = 2,
                    cancelled = cancelled,
                    probeFn = { host, _, _ ->
                        if (host == "10.0.0.1") {
                            firstStarted.countDown()
                            releaseFirst.await(5, TimeUnit.SECONDS)
                        } else {
                            // 保证第 1 个探针已经开始阻塞后，第 2 个探针才命中并取消。
                            firstStarted.await(5, TimeUnit.SECONDS)
                        }
                        true
                    },
                    onHit = { endpoint ->
                        if (endpoint.host == "10.0.0.2") {
                            secondHit.countDown()
                            cancelled.set(true)
                        }
                    },
                )
            }
            assertTrue("第一个探针应已启动", firstStarted.await(2, TimeUnit.SECONDS))
            assertTrue("第二个命中应已触发回调", secondHit.await(2, TimeUnit.SECONDS))
            val results = scanFuture.get(2, TimeUnit.SECONDS)
            assertEquals(listOf("10.0.0.2" to 5555), results.map { it.host to it.port })
            releaseFirst.countDown()
        } finally {
            releaseFirst.countDown()
            caller.shutdownNow()
            caller.awaitTermination(2, TimeUnit.SECONDS)
        }
    }

    @Test
    fun cancellationDuringBlockingProbeReturnsQuicklyAndSuppressesCallbacks() {
        val cancelled = AtomicBoolean(false)
        val probeStarted = CountDownLatch(2)
        val releaseProbe = CountDownLatch(1)
        val probeFinished = CountDownLatch(2)
        val probeCalls = AtomicInteger(0)
        val hitCalls = AtomicInteger(0)
        val caller = Executors.newSingleThreadExecutor()
        try {
            val scanFuture = caller.submit<List<AdbDiscoveredEndpoint>> {
                AdbLanScanner.scan(
                    hosts = listOf("10.0.0.2", "10.0.0.3"),
                    ports = listOf(5555),
                    concurrency = 2,
                    cancelled = cancelled,
                    probeFn = { _, _, _ ->
                        probeCalls.incrementAndGet()
                        probeStarted.countDown()
                        try {
                            releaseProbe.await(5, TimeUnit.SECONDS)
                        } finally {
                            probeFinished.countDown()
                        }
                        true
                    },
                    onHit = { hitCalls.incrementAndGet() },
                )
            }
            assertTrue("两个探针都应已启动", probeStarted.await(2, TimeUnit.SECONDS))
            val cancelAtNs = System.nanoTime()
            cancelled.set(true)
            val results = scanFuture.get(2, TimeUnit.SECONDS)
            val elapsedMs = (System.nanoTime() - cancelAtNs) / 1_000_000L
            assertTrue("取消后应快速返回，实际 ${elapsedMs}ms", elapsedMs < 1500L)
            assertTrue(results.isEmpty())
            assertEquals(0, hitCalls.get())

            // 放行阻塞探针，它们在取消后返回成功也不得派发回调。
            releaseProbe.countDown()
            assertTrue("探针应结束", probeFinished.await(2, TimeUnit.SECONDS))
            assertEquals(0, hitCalls.get())
            assertTrue(probeCalls.get() >= 2)
        } finally {
            releaseProbe.countDown()
            caller.shutdownNow()
            caller.awaitTermination(2, TimeUnit.SECONDS)
        }
    }

    @Test
    fun hostsAreTrimmedDedupedAndBlankSkipped() {
        val probeCalls = AtomicInteger(0)
        val results = AdbLanScanner.scan(
            hosts = listOf(" 10.0.0.2 ", "", "10.0.0.2", "10.0.0.3"),
            ports = listOf(5555),
            probeFn = { _, _, _ ->
                probeCalls.incrementAndGet()
                true
            },
        )
        assertEquals(2, probeCalls.get())
        assertEquals(listOf("10.0.0.2", "10.0.0.3"), results.map { it.host })
    }

    @Test
    fun defensiveConcurrencyAndTimeoutValuesAreCoerced() {
        val observedTimeouts = Collections.synchronizedList(ArrayList<Int>())
        val results = AdbLanScanner.scan(
            hosts = listOf("10.0.0.2", "10.0.0.3"),
            ports = listOf(5555),
            concurrency = 0,
            timeoutMs = 0,
            probeFn = { _, _, timeoutMs ->
                observedTimeouts.add(timeoutMs)
                true
            },
        )
        assertEquals(2, results.size)
        assertTrue(observedTimeouts.all { it == AdbLanScanner.DEFAULT_TIMEOUT_MS })

        val customTimeouts = Collections.synchronizedList(ArrayList<Int>())
        AdbLanScanner.scan(
            hosts = listOf("10.0.0.2"),
            ports = listOf(5555),
            concurrency = -5,
            timeoutMs = 1234,
            probeFn = { _, _, timeoutMs ->
                customTimeouts.add(timeoutMs)
                true
            },
        )
        assertEquals(listOf(1234), customTimeouts)
        assertFalse(results.isEmpty())
    }

    @Test
    fun defaultPortsAndConstantsMatchSpec() {
        assertEquals(listOf(5050, 5555), AdbLanScanner.DEFAULT_PORTS)
        assertEquals(32, AdbLanScanner.DEFAULT_CONCURRENCY)
        assertEquals(300, AdbLanScanner.DEFAULT_TIMEOUT_MS)
    }
}
