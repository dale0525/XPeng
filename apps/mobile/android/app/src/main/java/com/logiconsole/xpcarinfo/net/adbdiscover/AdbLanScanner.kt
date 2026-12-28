package com.logiconsole.xpcarinfo.net.adbdiscover

import java.net.InetSocketAddress
import java.net.Socket
import java.util.concurrent.Callable
import java.util.concurrent.CancellationException
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.ExecutionException
import java.util.concurrent.Executors
import java.util.concurrent.Future
import java.util.concurrent.TimeUnit
import java.util.concurrent.TimeoutException
import java.util.concurrent.atomic.AtomicBoolean

/** 扫描命中的 ADB 候选端点。 */
data class AdbDiscoveredEndpoint(
    val host: String,
    val port: Int,
    val latencyMs: Long,
)

/**
 * 局域网 ADB 端点扫描器（纯 JVM，可注入探针）。
 *
 * 注意：默认探针只是裸 TCP connect，仅作兜底；Wave 2 必须注入 Sub-1 的
 * `AdbClient.probeCnxnOnly`，避免对真车机直接建裸连接而弹出授权框。
 * 本类绝不绑定进程网络或调用任何改变默认路由的 API。
 */
object AdbLanScanner {
    val DEFAULT_PORTS: List<Int> = listOf(5050, 5555)
    const val DEFAULT_CONCURRENCY = 32
    const val DEFAULT_TIMEOUT_MS = 300
    private const val CANCEL_POLL_INTERVAL_MS = 20L

    fun scan(
        hosts: List<String>,
        ports: List<Int> = DEFAULT_PORTS,
        customPort: Int? = null,
        probeFn: (host: String, port: Int, timeoutMs: Int) -> Boolean = { host, port, timeoutMs ->
            tcpConnectProbe(host, port, timeoutMs)
        },
        concurrency: Int = DEFAULT_CONCURRENCY,
        timeoutMs: Int = DEFAULT_TIMEOUT_MS,
        cancelled: AtomicBoolean = AtomicBoolean(false),
        onHit: ((AdbDiscoveredEndpoint) -> Unit)? = null,
    ): List<AdbDiscoveredEndpoint> {
        val cleanHosts = hosts.mapNotNull { raw ->
            raw.trim().takeIf { it.isNotEmpty() }
        }.distinct()
        val effectivePorts = effectivePorts(ports, customPort)
        if (cleanHosts.isEmpty() || effectivePorts.isEmpty()) return emptyList()
        if (cancelled.get()) return emptyList()

        val effectiveConcurrency = concurrency.coerceAtLeast(1)
        val effectiveTimeout = if (timeoutMs > 0) timeoutMs else DEFAULT_TIMEOUT_MS
        val pool = Executors.newFixedThreadPool(effectiveConcurrency)
        val futures = ArrayList<Future<AdbDiscoveredEndpoint?>>()
        val seenHits = ConcurrentHashMap.newKeySet<String>()
        // 命中一旦获准派发（进入 callbackLock 并写入 acceptedHits），即视为已接受；
        // 即使随后回调内部触发取消，该命中也不会丢失。按提交序号（index）记录。
        val acceptedHits = ConcurrentHashMap<Int, AdbDiscoveredEndpoint>()
        val callbackLock = Any()

        try {
            submit@ for (host in cleanHosts) {
                for (port in effectivePorts) {
                    if (cancelled.get()) break@submit
                    val index = futures.size
                    val future = pool.submit(
                        Callable {
                            if (cancelled.get() || Thread.currentThread().isInterrupted) {
                                return@Callable null
                            }
                            val startNs = System.nanoTime()
                            val hit = try {
                                probeFn(host, port, effectiveTimeout)
                            } catch (_: InterruptedException) {
                                Thread.currentThread().interrupt()
                                false
                            } catch (_: Exception) {
                                false
                            }
                            if (!hit) return@Callable null
                            // 在途探针完成时若已取消，不再派发回调，也不计入结果。
                            if (cancelled.get()) return@Callable null
                            val latencyMs = ((System.nanoTime() - startNs) / 1_000_000L)
                                .coerceAtLeast(0L)
                            val endpoint = AdbDiscoveredEndpoint(host, port, latencyMs)
                            var accepted = false
                            synchronized(callbackLock) {
                                if (!cancelled.get() && seenHits.add("$host:$port")) {
                                    // 先登记为已接受，再回调；回调内取消不回滚本次命中。
                                    acceptedHits[index] = endpoint
                                    accepted = true
                                    try {
                                        onHit?.invoke(endpoint)
                                    } catch (_: InterruptedException) {
                                        Thread.currentThread().interrupt()
                                    } catch (_: Exception) {
                                        // 回调异常不拖垮扫描线程
                                    }
                                }
                            }
                            if (!accepted) return@Callable null
                            endpoint
                        },
                    )
                    futures.add(future)
                }
            }

            var stopWaiting = false
            for ((index, future) in futures.withIndex()) {
                while (true) {
                    if (cancelled.get()) {
                        stopWaiting = true
                        break
                    }
                    try {
                        future.get(CANCEL_POLL_INTERVAL_MS, TimeUnit.MILLISECONDS)
                        break
                    } catch (_: TimeoutException) {
                        // 有界轮询：回到循环顶部检查取消
                    } catch (_: CancellationException) {
                        break
                    } catch (_: ExecutionException) {
                        // 探针内部异常已在任务内吞掉，这里防御性忽略
                        break
                    } catch (_: InterruptedException) {
                        Thread.currentThread().interrupt()
                        stopWaiting = true
                        break
                    }
                }
                if (stopWaiting) {
                    for (i in index until futures.size) futures[i].cancel(true)
                    break
                }
            }
            // 不等待 callbackLock，直接无锁快照已接受命中并按提交序号升序返回。
            return acceptedHits.entries.sortedBy { it.key }.map { it.value }
        } finally {
            pool.shutdownNow()
        }
    }

    /** 合并端口列表：过滤 1..65535 之外的非法端口、按首次出现顺序去重，并追加合法自定义端口。 */
    fun effectivePorts(ports: List<Int>, customPort: Int? = null): List<Int> {
        val result = LinkedHashSet<Int>()
        for (port in ports) {
            if (port in 1..65535) result.add(port)
        }
        if (customPort != null && customPort in 1..65535) result.add(customPort)
        return result.toList()
    }

    /**
     * 默认兜底探针：只做 TCP connect。Wave 2 应改为注入 `AdbClient.probeCnxnOnly`。
     * 不绑定任何 Network，不改变进程默认路由。
     */
    fun tcpConnectProbe(host: String, port: Int, timeoutMs: Int): Boolean {
        return try {
            Socket().use { socket ->
                socket.tcpNoDelay = true
                socket.connect(InetSocketAddress(host, port), timeoutMs)
            }
            true
        } catch (_: InterruptedException) {
            Thread.currentThread().interrupt()
            false
        } catch (_: Exception) {
            false
        }
    }
}
