package com.logiconsole.xpcarinfo.bridge

import java.io.IOException
import java.net.SocketTimeoutException
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicReference
import okhttp3.Authenticator
import okhttp3.Call
import okhttp3.CertificatePinner
import okhttp3.CookieJar
import okhttp3.EventListener
import okhttp3.MediaType
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Protocol
import okhttp3.Request
import okhttp3.Response
import okhttp3.ResponseBody
import okio.Buffer
import okio.BufferedSource
import okio.Source
import okio.Timeout
import okio.buffer
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * `AiStreamKernel` 的纯 JVM 动态单测：真实走 OkHttp 异步 enqueue / 拦截器 / 流式 ResponseBody，
 * 不依赖 Android 运行时、不访问网络、不新增测试依赖（复用仓库已有 OkHttp 4.9.2 + JUnit 4）。
 */
class AiStreamModuleTest {

    private sealed class Ev {
        data class Open(val requestId: String, val status: Int, val contentType: String) : Ev()
        data class Chunk(val requestId: String, val chunk: String) : Ev()
        data class Done(val requestId: String, val status: Int, val contentType: String) : Ev()
        data class Error(
            val requestId: String,
            val code: String,
            val message: String,
            val cancelled: Boolean,
            val status: Int?,
        ) : Ev()
    }

    private class RecordingEmitter : AiStreamEmitter {
        val events = java.util.Collections.synchronizedList(mutableListOf<Ev>())
        val chunks = java.util.Collections.synchronizedList(mutableListOf<String>())
        val openLatch = CountDownLatch(1)
        val firstChunkLatch = CountDownLatch(1)
        val terminalLatch = CountDownLatch(1)

        override fun open(requestId: String, status: Int, contentType: String) {
            events.add(Ev.Open(requestId, status, contentType))
            openLatch.countDown()
        }

        override fun chunk(requestId: String, chunk: String) {
            events.add(Ev.Chunk(requestId, chunk))
            chunks.add(chunk)
            firstChunkLatch.countDown()
        }

        override fun done(requestId: String, status: Int, contentType: String) {
            events.add(Ev.Done(requestId, status, contentType))
            terminalLatch.countDown()
        }

        override fun error(
            requestId: String,
            code: String,
            message: String,
            cancelled: Boolean,
            status: Int?,
        ) {
            events.add(Ev.Error(requestId, code, message, cancelled, status))
            terminalLatch.countDown()
        }

        fun snapshot(): List<Ev> = synchronized(events) { events.toList() }

        fun awaitTerminal() {
            assertTrue("等待终态超时，events=${snapshot()}", terminalLatch.await(5, TimeUnit.SECONDS))
        }
    }

    private class CancelListener(private val signal: CountDownLatch) : EventListener() {
        override fun canceled(call: Call) {
            signal.countDown()
        }
    }

    /** 按给定字节片段逐片返回的 Source（可把 UTF-8 多字节字符切到不同 TCP 包）。 */
    private class PieceSource(
        private val pieces: List<ByteArray>,
        private val onRead: ((Int) -> Unit)? = null,
    ) : Source {
        private var index = 0
        private val timeout = Timeout()
        @Volatile private var closed = false

        override fun timeout(): Timeout = timeout

        override fun read(sink: Buffer, byteCount: Long): Long {
            if (closed) throw IOException("closed")
            if (index >= pieces.size) return -1L
            val piece = pieces[index]
            onRead?.invoke(index)
            index += 1
            sink.write(piece)
            return piece.size.toLong()
        }

        override fun close() {
            closed = true
        }
    }

    /** 先推一大块，再阻塞直到取消信号；用于验证 cancel/invalidate 能即时断开正在读取的流。 */
    private class BlockingAfterFirstSource(
        private val first: ByteArray,
        private val blocked: CountDownLatch,
        private val unblock: CountDownLatch,
    ) : Source {
        private var served = false
        private val timeout = Timeout()
        @Volatile private var closed = false

        override fun timeout(): Timeout = timeout

        override fun read(sink: Buffer, byteCount: Long): Long {
            if (closed) throw IOException("closed")
            if (!served) {
                served = true
                sink.write(first)
                return first.size.toLong()
            }
            blocked.countDown()
            unblock.await(5, TimeUnit.SECONDS)
            throw IOException("canceled")
        }

        override fun close() {
            closed = true
        }
    }

    private val sseMedia: MediaType = "text/event-stream".toMediaType()
    private val jsonMedia: MediaType = "application/json".toMediaType()

    private fun textBody(text: String, media: MediaType = sseMedia): ResponseBody =
        ResponseBody.create(media, text.toByteArray(Charsets.UTF_8))

    private fun sourceBody(
        source: Source,
        media: MediaType = sseMedia,
        contentLength: Long = -1L,
    ): ResponseBody = object : ResponseBody() {
        override fun contentType(): MediaType = media
        override fun contentLength(): Long = contentLength
        override fun source(): BufferedSource = source.buffer()
    }

    private fun response(
        request: Request,
        code: Int,
        body: ResponseBody,
        contentType: String? = "text/event-stream",
    ): Response = Response.Builder()
        .request(request)
        .protocol(Protocol.HTTP_1_1)
        .code(code)
        .message(if (code in 200..299) "OK" else "Error")
        .apply { if (contentType != null) header("Content-Type", contentType) }
        .body(body)
        .build()

    private fun clientWith(
        listener: EventListener = object : EventListener() {},
        handler: (Request) -> Response,
    ): OkHttpClient = OkHttpClient.Builder()
        .followRedirects(false)
        .followSslRedirects(false)
        .retryOnConnectionFailure(false)
        .eventListener(listener)
        .addInterceptor { chain -> handler(chain.request()) }
        .build()

    private fun awaitFor(message: String, condition: () -> Boolean) {
        val deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(5)
        while (System.nanoTime() < deadline) {
            if (condition()) return
            Thread.sleep(10)
        }
        assertTrue(message, condition())
    }

    @Test
    fun rejectsNonHttpsAndUnsafeUrlsWithoutAnyNetworkSetup() {
        val emitter = RecordingEmitter()
        val factoryCalls = AtomicInteger(0)
        val kernel = AiStreamKernel(emitter) {
            factoryCalls.incrementAndGet()
            OkHttpClient()
        }

        val illegal = listOf(
            "http://api.example.com/v1",
            "file:///etc/passwd",
            "data:text/plain,hello",
            "ftp://api.example.com/v1",
            "https://user:pass@api.example.com/v1",
            "https://@api.example.com/v1",
            "https://",
            "https:///v1",
            "https://api.example.com/v1\r\nX-Injected: 1",
            "https://exa mple.com/v1",
        )
        for ((index, url) in illegal.withIndex()) {
            val result = kernel.start("bad-$index", url, emptyMap(), "{}", 1_000.0)
            assertTrue("$url 应被拒绝，实际 $result", result is AiStreamStartResult.Rejected)
            val rejected = result as AiStreamStartResult.Rejected
            assertEquals("INVALID_URL", rejected.code)
            assertEquals("仅允许 HTTPS 大模型端点", rejected.message)
        }
        assertEquals("非法 URL 不得创建 OkHttpClient", 0, factoryCalls.get())
        assertTrue("非法 URL 不得发出任何事件", emitter.snapshot().isEmpty())
    }

    @Test
    fun sanitizesCrlfHeadersAndSendsOnlySafeValues() {
        val emitter = RecordingEmitter()
        val captured = AtomicReference<Request?>()
        val client = clientWith { request ->
            captured.set(request)
            response(request, 200, textBody("ok"))
        }
        val kernel = AiStreamKernel(emitter) { client }

        val headers = linkedMapOf<String, String?>(
            "Authorization" to "Bearer secret-token-value",
            "X-Ok" to "yes",
            "X-Bad" to "value\r\nInjected: 1",
            "Bad\r\nKey" to "value",
            "" to "ignored",
            "X-Number" to null,
        )
        val result = kernel.start("headers", "https://api.example.com/v1", headers, "{}", 1_000.0)
        assertTrue(result is AiStreamStartResult.Accepted)
        emitter.awaitTerminal()

        val request = captured.get()!!
        assertEquals("Bearer secret-token-value", request.header("Authorization"))
        assertEquals("yes", request.header("X-Ok"))
        assertNull("含 CRLF 的值必须被丢弃", request.header("X-Bad"))
        assertNull("被注入的新 header 绝不能出现", request.header("Injected"))
        assertTrue("非法 key 不得出现", request.headers.names().none { it.contains('\r') || it.contains('\n') })
        assertTrue("空 key 不得出现", request.headers.names().none { it.isEmpty() })
        assertTrue(emitter.snapshot().last() is Ev.Done)
    }

    @Test
    fun streamsMultipleChunksInOrderAndPreservesNewlines() {
        val emitter = RecordingEmitter()
        val content = buildString {
            append("data: first\n\n")
            append("data: ")
            append("x".repeat(9_000))
            append("\n\n")
            append("data: 你好\r\n\r\n")
        }
        val client = clientWith { request -> response(request, 200, textBody(content)) }
        val kernel = AiStreamKernel(emitter) { client }

        val result = kernel.start("multi", "https://api.example.com/v1", emptyMap(), "{}", 1_000.0)
        assertTrue(result is AiStreamStartResult.Accepted)
        emitter.awaitTerminal()

        val events = emitter.snapshot()
        assertTrue("首个事件应为 Open", events.first() is Ev.Open)
        assertEquals(200, (events.first() as Ev.Open).status)
        assertEquals("text/event-stream", (events.first() as Ev.Open).contentType)
        assertTrue("最后一个事件应为 Done", events.last() is Ev.Done)
        assertEquals(200, (events.last() as Ev.Done).status)
        assertTrue("必须经历多个 chunk", events.count { it is Ev.Chunk } > 1)
        assertTrue("不得出现 Error", events.none { it is Ev.Error })
        assertEquals("拼接后内容必须与原文完全一致", content, emitter.chunks.joinToString(""))
        assertTrue("\\n 必须原样保留", emitter.chunks.joinToString("").contains("\n"))
        assertTrue("\\r\\n 必须原样保留", emitter.chunks.joinToString("").contains("\r\n"))
    }

    @Test
    fun splitsUtf8AcrossByteBoundariesWithoutManglingChinese() {
        val emitter = RecordingEmitter()
        val text = "你好世界"
        val bytes = text.toByteArray(Charsets.UTF_8)
        // 每个字节单独一个“TCP 包”，强制多字节字符被拆到不同 read 边界。
        val pieces = bytes.map { byteArrayOf(it) }
        val client = clientWith { request ->
            response(request, 200, sourceBody(PieceSource(pieces), contentLength = bytes.size.toLong()))
        }
        val kernel = AiStreamKernel(emitter) { client }

        val result = kernel.start("utf8", "https://api.example.com/v1", emptyMap(), "{}", 1_000.0)
        assertTrue(result is AiStreamStartResult.Accepted)
        emitter.awaitTerminal()

        val joined = emitter.chunks.joinToString("")
        assertEquals(text, joined)
        assertFalse("不得出现 UTF-8 替换符", joined.contains('\uFFFD'))
        assertTrue(emitter.snapshot().last() is Ev.Done)
    }

    @Test
    fun preservesNon2xxStatusAndBodyFor400And401() {
        val cases = listOf(
            400 to """{"error":{"message":"tools not supported"}}""",
            401 to """{"error":{"message":"invalid api key"}}""",
        )
        for ((code, body) in cases) {
            val emitter = RecordingEmitter()
            val client = clientWith { request -> response(request, code, textBody(body, jsonMedia), "application/json") }
            val kernel = AiStreamKernel(emitter) { client }

            val result = kernel.start("http-$code", "https://api.example.com/v1", emptyMap(), "{}", 1_000.0)
            assertTrue(result is AiStreamStartResult.Accepted)
            emitter.awaitTerminal()

            val events = emitter.snapshot()
            assertTrue(events.first() is Ev.Open)
            assertEquals(code, (events.first() as Ev.Open).status)
            assertEquals("application/json", (events.first() as Ev.Open).contentType)
            assertEquals(body, emitter.chunks.joinToString(""))
            assertTrue(events.last() is Ev.Done)
            assertEquals(code, (events.last() as Ev.Done).status)
            assertTrue("4xx 不应走 aiStreamError", events.none { it is Ev.Error })
        }
    }

    @Test
    fun truncatesOversizedNon2xxBodyAt64KiB() {
        val emitter = RecordingEmitter()
        val big = "x".repeat(200_000)
        val client = clientWith { request -> response(request, 401, textBody(big, jsonMedia), "application/json") }
        val kernel = AiStreamKernel(emitter) { client }

        val result = kernel.start("big-error", "https://api.example.com/v1", emptyMap(), "{}", 1_000.0)
        assertTrue(result is AiStreamStartResult.Accepted)
        emitter.awaitTerminal()

        val totalBytes = emitter.chunks.sumOf { it.toByteArray(Charsets.UTF_8).size }
        assertEquals(AiStreamDefaults.MAX_ERROR_BODY_BYTES, totalBytes)
        val events = emitter.snapshot()
        assertEquals(401, (events.first() as Ev.Open).status)
        assertTrue(events.last() is Ev.Done)
        assertEquals(401, (events.last() as Ev.Done).status)
    }

    @Test
    fun cancelDisconnectsPromptlyAndEmitsExactlyOneCancelledTerminal() {
        val emitter = RecordingEmitter()
        val blocked = CountDownLatch(1)
        val unblock = CountDownLatch(1)
        val listener = CancelListener(unblock)
        val first = ByteArray(8_192) { 'a'.code.toByte() }
        val client = clientWith(listener) { request ->
            response(request, 200, sourceBody(BlockingAfterFirstSource(first, blocked, unblock)))
        }
        val kernel = AiStreamKernel(emitter) { client }

        val result = kernel.start("cancel-me", "https://api.example.com/v1", emptyMap(), "{}", 1_000.0)
        assertTrue(result is AiStreamStartResult.Accepted)
        assertTrue("流应进入阻塞读取", blocked.await(5, TimeUnit.SECONDS))
        val chunksBefore = emitter.chunks.size

        kernel.cancel("cancel-me")
        emitter.awaitTerminal()

        assertEquals("call.cancel() 必须被调用", 0L, unblock.count)
        val errors = emitter.snapshot().filterIsInstance<Ev.Error>()
        assertEquals(1, errors.size)
        assertEquals("CANCELLED", errors[0].code)
        assertEquals("请求已取消", errors[0].message)
        assertTrue(errors[0].cancelled)
        assertTrue("取消后不得再发 aiStreamDone", emitter.snapshot().none { it is Ev.Done })
        assertEquals("取消后不得再发 aiStreamChunk", chunksBefore, emitter.chunks.size)
        // 终态只发一次：稍等再确认没有第二个终态事件。
        Thread.sleep(100)
        assertEquals(1, emitter.snapshot().count { it is Ev.Error || it is Ev.Done })
    }

    @Test
    fun mapsTimeoutToTimedOutWithoutLeakingHeadersBodyOrUrlQuery() {
        val emitter = RecordingEmitter()
        val authorization = "Bearer sk-test-should-never-appear"
        val prompt = "PROMPT_SHOULD_NEVER_APPEAR"
        val client = clientWith {
            throw SocketTimeoutException("timeout for https://api.example.com/v1?key=QUERY_SHOULD_NEVER_APPEAR")
        }
        val kernel = AiStreamKernel(emitter) { client }

        val result = kernel.start(
            "timeout",
            "https://api.example.com/v1",
            mapOf("Authorization" to authorization),
            """{"messages":[{"content":"$prompt"}]}""",
            1_000.0,
        )
        assertTrue(result is AiStreamStartResult.Accepted)
        emitter.awaitTerminal()

        val errors = emitter.snapshot().filterIsInstance<Ev.Error>()
        assertEquals(1, errors.size)
        assertEquals("TIMEOUT", errors[0].code)
        assertEquals("请求超时", errors[0].message)
        assertFalse(errors[0].cancelled)
        assertNull(errors[0].status)
        assertTrue(emitter.snapshot().none { it is Ev.Open || it is Ev.Chunk || it is Ev.Done })
        val message = errors[0].message
        assertFalse("错误消息不得包含 Authorization", message.contains("Authorization"))
        assertFalse("错误消息不得包含 API Key", message.contains("sk-test-should-never-appear"))
        assertFalse("错误消息不得包含 Bearer", message.contains("Bearer"))
        assertFalse("错误消息不得包含 prompt", message.contains(prompt))
        assertFalse("错误消息不得包含 URL query", message.contains("QUERY_SHOULD_NEVER_APPEAR"))
    }

    @Test
    fun rejectsDuplicateRequestIdAndAllowsReuseAfterCancel() {
        val emitter = RecordingEmitter()
        val blocked = CountDownLatch(1)
        val unblock = CountDownLatch(1)
        val first = ByteArray(8_192) { 'b'.code.toByte() }
        val factoryCalls = AtomicInteger(0)
        val blockingClient = clientWith(CancelListener(unblock)) { request ->
            response(request, 200, sourceBody(BlockingAfterFirstSource(first, blocked, unblock)))
        }
        val quickClient = clientWith { request -> response(request, 200, textBody("ok")) }
        val kernel = AiStreamKernel(emitter) {
            if (factoryCalls.incrementAndGet() == 1) blockingClient else quickClient
        }

        val firstResult = kernel.start("dup", "https://api.example.com/v1", emptyMap(), "{}", 1_000.0)
        assertTrue(firstResult is AiStreamStartResult.Accepted)
        assertTrue("首个流应开始读取", blocked.await(5, TimeUnit.SECONDS))

        val duplicate = kernel.start("dup", "https://api.example.com/v1", emptyMap(), "{}", 1_000.0)
        assertTrue(duplicate is AiStreamStartResult.Rejected)
        assertEquals("REQUEST_IN_PROGRESS", (duplicate as AiStreamStartResult.Rejected).code)
        assertEquals("重复 requestId 不得再创建客户端", 1, factoryCalls.get())

        kernel.cancel("dup")
        emitter.awaitTerminal()
        assertEquals(1, emitter.snapshot().filterIsInstance<Ev.Error>().size)

        // 取消后同 ID 可复用，说明 active 登记已清理。
        val reuse = kernel.start("dup", "https://api.example.com/v1", emptyMap(), "{}", 1_000.0)
        assertTrue(reuse is AiStreamStartResult.Accepted)
        awaitFor("复用请求应完成") {
            emitter.snapshot().any { it is Ev.Done && it.requestId == "dup" }
        }
    }

    @Test
    fun invalidateCancelsAllInFlightRequests() {
        val emitter = RecordingEmitter()
        val cancelSignal = CountDownLatch(2)
        val client = clientWith(CancelListener(cancelSignal)) { request ->
            response(
                request,
                200,
                sourceBody(BlockingAfterFirstSource(ByteArray(8_192) { 'c'.code.toByte() }, CountDownLatch(1), cancelSignal)),
            )
        }
        val kernel = AiStreamKernel(emitter) { client }

        assertTrue(kernel.start("all-a", "https://api.example.com/v1", emptyMap(), "{}", 1_000.0) is AiStreamStartResult.Accepted)
        assertTrue(kernel.start("all-b", "https://api.example.com/v1", emptyMap(), "{}", 1_000.0) is AiStreamStartResult.Accepted)

        kernel.invalidate()

        awaitFor("两个请求都应收到 CANCELLED") {
            emitter.snapshot().filterIsInstance<Ev.Error>().size == 2
        }
        assertEquals("两次 call.cancel() 都应触发", 0L, cancelSignal.count)
        val errors = emitter.snapshot().filterIsInstance<Ev.Error>()
        assertEquals(setOf("all-a", "all-b"), errors.map { it.requestId }.toSet())
        assertTrue(errors.all { it.code == "CANCELLED" && it.cancelled && it.message == "请求已取消" })
        assertTrue("invalidate 后不得有 Done", emitter.snapshot().none { it is Ev.Done })
    }

    @Test
    fun productionDefaultClientIsPhysicallyIsolatedAndLongStreamFriendly() {
        val client = AiStreamDefaults.defaultClient
        assertFalse("禁止跟随 HTTP 重定向（防 Authorization 泄漏）", client.followRedirects)
        assertFalse("禁止跟随 HTTPS 重定向（防降级）", client.followSslRedirects)
        assertFalse("禁止连接失败自动重试", client.retryOnConnectionFailure)
        assertEquals(AiStreamDefaults.DEFAULT_TIMEOUT_MS.toInt(), client.readTimeoutMillis)
        assertEquals(AiStreamDefaults.MAX_CONNECT_TIMEOUT_MS.toInt(), client.connectTimeoutMillis)
        assertEquals(AiStreamDefaults.WRITE_TIMEOUT_MS.toInt(), client.writeTimeoutMillis)
        assertEquals("长回答不能被 callTimeout 误杀", 0, client.callTimeoutMillis)
        assertEquals("证书 pin 集合必须与 OkHttp 默认一致（无小鹏 pin）", CertificatePinner.DEFAULT.pins, client.certificatePinner.pins)
        assertTrue("不得携带小鹏证书 pin", client.certificatePinner.pins.isEmpty())
        assertTrue("不得复用任何 cookie", client.cookieJar === CookieJar.NO_COOKIES)
        assertTrue(client.authenticator === Authenticator.NONE)
        assertTrue(client.proxyAuthenticator === Authenticator.NONE)
        assertTrue("不得带业务拦截器", client.interceptors.isEmpty())
        assertTrue(client.networkInterceptors.isEmpty())
        // 仅用于确认不是 XpengNetwork 的 pinned TrustManager：系统默认实现类名不含 Pinned。
        assertFalse(client.x509TrustManager!!.javaClass.name.contains("Pinned"))
    }

    @Test
    fun clampsTimeoutsAndSizesIndependentClientTimeouts() {
        assertEquals(AiStreamDefaults.DEFAULT_TIMEOUT_MS, AiStreamDefaults.clampTimeout(Double.NaN))
        assertEquals(AiStreamDefaults.DEFAULT_TIMEOUT_MS, AiStreamDefaults.clampTimeout(Double.POSITIVE_INFINITY))
        assertEquals(AiStreamDefaults.DEFAULT_TIMEOUT_MS, AiStreamDefaults.clampTimeout(0.0))
        assertEquals(AiStreamDefaults.DEFAULT_TIMEOUT_MS, AiStreamDefaults.clampTimeout(-1.0))
        assertEquals(AiStreamDefaults.MIN_TIMEOUT_MS, AiStreamDefaults.clampTimeout(1.0))
        assertEquals(5_000L, AiStreamDefaults.clampTimeout(5_000.0))
        assertEquals(AiStreamDefaults.MAX_TIMEOUT_MS, AiStreamDefaults.clampTimeout(999_999.0))

        val base = AiStreamDefaults.defaultClient
        val shortClient = AiStreamDefaults.buildClient(3_000L)
        assertEquals(3_000, shortClient.readTimeoutMillis)
        assertEquals(3_000, shortClient.connectTimeoutMillis)
        assertEquals(AiStreamDefaults.WRITE_TIMEOUT_MS.toInt(), shortClient.writeTimeoutMillis)
        assertEquals(0, shortClient.callTimeoutMillis)
        assertFalse(shortClient.followRedirects)
        assertFalse(shortClient.followSslRedirects)
        assertFalse(shortClient.retryOnConnectionFailure)
        assertTrue("派生客户端必须共享私有连接池", shortClient.connectionPool === base.connectionPool)
        assertTrue("派生客户端必须共享私有调度器", shortClient.dispatcher === base.dispatcher)
        assertEquals(CertificatePinner.DEFAULT.pins, shortClient.certificatePinner.pins)
        assertTrue("派生客户端沿用默认证书 pin 集合（无 Xpeng pin）", shortClient.certificatePinner.pins.isEmpty())
        assertTrue("派生客户端沿用同一默认 TLS 配置（无 mTLS）", shortClient.sslSocketFactory === base.sslSocketFactory)
        assertTrue("派生客户端沿用同一默认 TrustManager（非 pinned）", shortClient.x509TrustManager === base.x509TrustManager)
        assertFalse(shortClient.x509TrustManager!!.javaClass.name.contains("Pinned"))
        assertTrue(shortClient.cookieJar === CookieJar.NO_COOKIES)

        val longClient = AiStreamDefaults.buildClient(120_000L)
        assertEquals(120_000, longClient.readTimeoutMillis)
        assertEquals(AiStreamDefaults.MAX_CONNECT_TIMEOUT_MS.toInt(), longClient.connectTimeoutMillis)
        assertTrue("派生客户端必须共享私有连接池", longClient.connectionPool === base.connectionPool)
        assertTrue("派生客户端必须共享私有调度器", longClient.dispatcher === base.dispatcher)
        assertFalse(longClient.followRedirects)
        assertFalse(longClient.followSslRedirects)
        assertEquals(CertificatePinner.DEFAULT.pins, longClient.certificatePinner.pins)
        assertTrue(longClient.certificatePinner.pins.isEmpty())
        assertTrue(longClient.sslSocketFactory === base.sslSocketFactory)
        assertTrue(longClient.x509TrustManager === base.x509TrustManager)
    }

    @Test
    fun cancelDuringClientFactoryRacesStartRegistration() {
        val emitter = RecordingEmitter()
        val factoryEntered = CountDownLatch(1)
        val factoryRelease = CountDownLatch(1)
        val quickClient = clientWith { request -> response(request, 200, textBody("should-not-run")) }
        val kernel = AiStreamKernel(emitter) {
            factoryEntered.countDown()
            assertTrue("等待取消信号", factoryRelease.await(5, TimeUnit.SECONDS))
            quickClient
        }

        var startResult: AiStreamStartResult? = null
        val starter = Thread {
            startResult = kernel.start("race", "https://api.example.com/v1", emptyMap(), "{}", 1_000.0)
        }
        starter.start()
        assertTrue("应进入 clientFactory", factoryEntered.await(5, TimeUnit.SECONDS))
        kernel.cancel("race")
        factoryRelease.countDown()
        starter.join(5_000)

        assertTrue(startResult is AiStreamStartResult.Accepted)
        emitter.awaitTerminal()
        val errors = emitter.snapshot().filterIsInstance<Ev.Error>()
        assertEquals(1, errors.size)
        assertEquals("CANCELLED", errors[0].code)
        assertTrue(errors[0].cancelled)
        assertTrue("取消早于入队，不应再有任何流事件", emitter.snapshot().none { it is Ev.Open || it is Ev.Chunk || it is Ev.Done })
    }

    @Test
    fun cancelUnknownRequestIsSilent() {
        val emitter = RecordingEmitter()
        val kernel = AiStreamKernel(emitter) { OkHttpClient() }
        kernel.cancel("never-started")
        kernel.invalidate()
        assertTrue(emitter.snapshot().isEmpty())
    }
}
