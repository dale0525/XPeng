package com.logiconsole.xpcarinfo.bridge

import com.facebook.react.bridge.Arguments
import com.facebook.react.bridge.Promise
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.bridge.ReactContextBaseJavaModule
import com.facebook.react.bridge.ReactMethod
import com.facebook.react.bridge.ReadableMap
import com.facebook.react.bridge.ReadableType
import com.facebook.react.bridge.WritableMap
import com.facebook.react.modules.core.DeviceEventManagerModule
import java.io.IOException
import java.io.InputStreamReader
import java.io.InterruptedIOException
import java.net.SocketTimeoutException
import java.security.cert.CertificateException
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import javax.net.ssl.SSLException
import okhttp3.Call
import okhttp3.CertificatePinner
import okhttp3.Callback
import okhttp3.HttpUrl
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import okhttp3.Response
import okhttp3.ResponseBody

/** 流式桥接内核向 RN 发送事件所需的轻量出口（不含任何 Android/RN 依赖，便于 JVM 单测）。 */
internal interface AiStreamEmitter {
    fun open(requestId: String, status: Int, contentType: String)
    fun chunk(requestId: String, chunk: String)
    fun done(requestId: String, status: Int, contentType: String)
    fun error(
        requestId: String,
        code: String,
        message: String,
        cancelled: Boolean,
        status: Int?,
    )
}

internal sealed class AiStreamStartResult {
    object Accepted : AiStreamStartResult()
    data class Rejected(val code: String, val message: String) : AiStreamStartResult()
}

/**
 * AiStream 的安全默认值与独立 OkHttp 客户端工厂。
 *
 * 必须与 `XpengNetwork` 物理隔离：不携带小鹏证书 pin、不加载 mTLS 客户端证书、不共享 cookie。
 * 禁止添加任何日志输出；URL query、header 值、请求体与响应体都可能是敏感数据。
 */
internal object AiStreamDefaults {
    const val DEFAULT_TIMEOUT_MS = 60_000L
    const val MIN_TIMEOUT_MS = 1_000L
    const val MAX_TIMEOUT_MS = 300_000L
    const val MAX_CONNECT_TIMEOUT_MS = 30_000L
    const val WRITE_TIMEOUT_MS = 30_000L
    const val MAX_ERROR_BODY_BYTES = 64 * 1024
    const val CHUNK_CHARS = 4096

    const val INVALID_URL_MESSAGE = "仅允许 HTTPS 大模型端点"
    const val CANCELLED_MESSAGE = "请求已取消"

    private val JSON_MEDIA_TYPE = "application/json; charset=utf-8".toMediaType()

    fun jsonMediaType() = JSON_MEDIA_TYPE

    fun clampTimeout(timeoutMs: Double): Long {
        if (!timeoutMs.isFinite() || timeoutMs <= 0.0) return DEFAULT_TIMEOUT_MS
        return timeoutMs.coerceIn(MIN_TIMEOUT_MS.toDouble(), MAX_TIMEOUT_MS.toDouble()).toLong()
    }

    /**
     * `AiStream` 私有隔离根客户端：关闭重定向（防降级 HTTP / 泄漏 Authorization）、关闭失败重试、
     * 不加载 `XpengNetwork` 的证书 pin / mTLS / cookie，callTimeout=0 避免长回答被误杀。
     * 所有 per-request 客户端都从它 `newBuilder()` 派生，复用同一套私有连接池与调度器。
     */
    val defaultClient: OkHttpClient by lazy {
        OkHttpClient.Builder()
            .followRedirects(false)
            .followSslRedirects(false)
            .retryOnConnectionFailure(false)
            .certificatePinner(CertificatePinner.DEFAULT)
            .connectTimeout(MAX_CONNECT_TIMEOUT_MS, TimeUnit.MILLISECONDS)
            .readTimeout(DEFAULT_TIMEOUT_MS, TimeUnit.MILLISECONDS)
            .writeTimeout(WRITE_TIMEOUT_MS, TimeUnit.MILLISECONDS)
            .callTimeout(0, TimeUnit.MILLISECONDS)
            .build()
    }

    /** 派生 per-request 客户端：仅覆盖超时，继承隔离策略并共享私有连接池/调度器。 */
    fun buildClient(timeoutMs: Long): OkHttpClient {
        val timeout = clampTimeout(timeoutMs.toDouble())
        return defaultClient.newBuilder()
            .connectTimeout(minOf(timeout, MAX_CONNECT_TIMEOUT_MS), TimeUnit.MILLISECONDS)
            .readTimeout(timeout, TimeUnit.MILLISECONDS)
            .writeTimeout(WRITE_TIMEOUT_MS, TimeUnit.MILLISECONDS)
            .callTimeout(0, TimeUnit.MILLISECONDS)
            .build()
    }
}

/**
 * 严格校验大模型端点 URL：仅 HTTPS、必须有非空 host、禁止 userinfo、禁止空白/控制字符。
 * 使用 OkHttp `HttpUrl` 解析，同时在解析前显式核对 authority，避免 `https:///path` 被解析成 host=path。
 */
internal fun parseHttpsUrl(raw: String): HttpUrl? {
    if (raw.isEmpty()) return null
    if (raw.any { it.code <= 0x20 || it.code == 0x7f || it.isWhitespace() }) return null
    if (raw.contains('\\')) return null
    if (!raw.startsWith("https://", ignoreCase = true)) return null
    val schemeEnd = raw.indexOf("://")
    if (schemeEnd < 0) return null
    val afterScheme = raw.substring(schemeEnd + 3)
    val authorityEnd = afterScheme.indexOfFirst { it == '/' || it == '?' || it == '#' }
    val authority = if (authorityEnd < 0) afterScheme else afterScheme.substring(0, authorityEnd)
    if (authority.isEmpty()) return null
    if (authority.contains('@')) return null
    val parsed = raw.toHttpUrlOrNull() ?: return null
    if (!parsed.isHttps || parsed.scheme != "https") return null
    if (parsed.host.isEmpty()) return null
    if (parsed.username.isNotEmpty() || parsed.password.isNotEmpty()) return null
    return parsed
}

/** 过滤空键、含 CR/LF 的键值；非字符串/空值由调用方映射为 null 后丢弃。 */
internal fun sanitizeHeaders(raw: Map<String, String?>): List<Pair<String, String>> {
    val result = ArrayList<Pair<String, String>>(raw.size)
    for ((name, value) in raw) {
        if (name.isEmpty()) continue
        if (name.any { it == '\r' || it == '\n' }) continue
        if (value == null) continue
        if (value.any { it == '\r' || it == '\n' }) continue
        result.add(name to value)
    }
    return result
}

private fun errorCodeFor(error: Throwable): String {
    if (error is SocketTimeoutException) return "TIMEOUT"
    if (error is InterruptedIOException && error.message?.contains("timeout", ignoreCase = true) == true) {
        return "TIMEOUT"
    }
    if (error is SSLException || error is SecurityException || error is CertificateException) {
        return "SECURITY_ERROR"
    }
    if (error is IOException) return "NETWORK_ERROR"
    return "STREAM_ERROR"
}

/** 固定脱敏文案：绝不拼接异常 message（可能含 URL query）、请求头、请求体或响应原文。 */
private fun errorMessageFor(code: String): String = when (code) {
    "CANCELLED" -> AiStreamDefaults.CANCELLED_MESSAGE
    "TIMEOUT" -> "请求超时"
    "INVALID_URL" -> AiStreamDefaults.INVALID_URL_MESSAGE
    "SECURITY_ERROR" -> "TLS 安全校验失败"
    "NETWORK_ERROR" -> "网络连接失败"
    else -> "流式读取失败"
}

private fun utf8ByteLength(text: String): Long {
    var size = 0L
    var index = 0
    while (index < text.length) {
        val codePoint = text.codePointAt(index)
        size += when {
            codePoint <= 0x7f -> 1
            codePoint <= 0x7ff -> 2
            codePoint <= 0xffff -> 3
            else -> 4
        }
        index += Character.charCount(codePoint)
    }
    return size
}

/** 按完整码点截断到不超过 maxBytes 个 UTF-8 字节，避免切坏多字节字符/代理对。 */
private fun truncateToUtf8Bytes(text: String, maxBytes: Int): String {
    if (maxBytes <= 0) return ""
    var size = 0
    var index = 0
    while (index < text.length) {
        val codePoint = text.codePointAt(index)
        val charCount = Character.charCount(codePoint)
        val bytes = when {
            codePoint <= 0x7f -> 1
            codePoint <= 0x7ff -> 2
            codePoint <= 0xffff -> 3
            else -> 4
        }
        if (size + bytes > maxBytes) break
        size += bytes
        index += charCount
    }
    return text.substring(0, index)
}

/**
 * 可独立在 JVM 单测的 SSE 流式内核：URL/请求头校验、OkHttp 异步调用、逐字符流式分片、
 * 取消状态机与错误脱敏映射。不持有任何 Android/RN 运行时对象。
 */
internal class AiStreamKernel(
    private val emitter: AiStreamEmitter,
    private val clientFactory: (Long) -> OkHttpClient = { timeout -> AiStreamDefaults.buildClient(timeout) },
) {
    private class RequestState(val requestId: String) {
        val lock = Any()
        val terminal = AtomicBoolean(false)
        @Volatile var cancelled = false
        @Volatile var status: Int? = null
    }

    private class ActiveStream(val state: RequestState) {
        /** 先登记占位、后创建 Call：取消可覆盖 `start` 尚未完成 clientFactory 的登记竞态。 */
        @Volatile var call: Call? = null
    }

    private val registryLock = Any()
    private val activeStreams = ConcurrentHashMap<String, ActiveStream>()

    fun start(
        requestId: String,
        url: String,
        headers: Map<String, String?>,
        body: String,
        timeoutMs: Double,
    ): AiStreamStartResult {
        if (requestId.isBlank()) {
            return AiStreamStartResult.Rejected("INVALID_REQUEST", "requestId 不能为空")
        }
        val parsedUrl = parseHttpsUrl(url)
            ?: return AiStreamStartResult.Rejected("INVALID_URL", AiStreamDefaults.INVALID_URL_MESSAGE)

        val state = RequestState(requestId)
        val active = ActiveStream(state)
        synchronized(registryLock) {
            if (activeStreams.containsKey(requestId)) {
                return AiStreamStartResult.Rejected("REQUEST_IN_PROGRESS", "requestId 已在途")
            }
            // 先登记占位再建客户端/入队：即使 cancel 与 start 并发，也能命中最新的 id。
            activeStreams[requestId] = active
        }

        val timeout = AiStreamDefaults.clampTimeout(timeoutMs)
        val safeHeaders = sanitizeHeaders(headers)
        val request = try {
            val builder = Request.Builder()
                .url(parsedUrl)
                .post(body.toRequestBody(AiStreamDefaults.jsonMediaType()))
            for ((name, value) in safeHeaders) {
                try {
                    builder.addHeader(name, value)
                } catch (_: IllegalArgumentException) {
                    // 单条 header 被 OkHttp 判非法则跳过，不影响其余请求头。
                }
            }
            builder.build()
        } catch (_: Exception) {
            removeActive(requestId, active)
            markTerminalSilently(state)
            return AiStreamStartResult.Rejected("STREAM_ERROR", "流式请求初始化失败")
        }
        val call = try {
            clientFactory(timeout).newCall(request)
        } catch (_: Exception) {
            removeActive(requestId, active)
            markTerminalSilently(state)
            return AiStreamStartResult.Rejected("STREAM_ERROR", "流式请求初始化失败")
        }
        active.call = call

        // 若 cancel 在 clientFactory 期间已发生，不再入队；取消终态已由 cancel 发出。
        val cancelledBeforeEnqueue = synchronized(state.lock) {
            state.cancelled || state.terminal.get()
        }
        if (cancelledBeforeEnqueue) {
            try {
                call.cancel()
            } catch (_: Exception) {
                // 尚未入队，取消失败无副作用。
            }
            removeActive(requestId, active)
            return AiStreamStartResult.Accepted
        }

        val callback = object : Callback {
            override fun onFailure(call: Call, e: IOException) {
                removeActive(requestId, active)
                failState(state, e, null)
            }

            override fun onResponse(call: Call, response: Response) {
                try {
                    response.use { resp ->
                        if (!canEmit(state)) return
                        val status = resp.code
                        val contentType = resp.header("Content-Type") ?: ""
                        state.status = status
                        if (!emitOpen(state, status, contentType)) return
                        val maxBytes = if (status in 200..299) null else AiStreamDefaults.MAX_ERROR_BODY_BYTES
                        pumpBody(resp.body, state, maxBytes)
                        if (!canEmit(state)) return
                        removeActive(requestId, active)
                        emitDone(state, status, contentType)
                    }
                } catch (e: Exception) {
                    removeActive(requestId, active)
                    failState(state, e, state.status)
                } finally {
                    removeActive(requestId, active)
                }
            }
        }

        try {
            call.enqueue(callback)
        } catch (_: Exception) {
            removeActive(requestId, active)
            markTerminalSilently(state)
            return AiStreamStartResult.Rejected("STREAM_ERROR", "流式请求启动失败")
        }
        return AiStreamStartResult.Accepted
    }

    private fun markTerminalSilently(state: RequestState) {
        synchronized(state.lock) {
            state.cancelled = true
            state.terminal.set(true)
        }
    }

    fun cancel(requestId: String) {
        val active = synchronized(registryLock) { activeStreams.remove(requestId) }
        if (active != null) cancelActive(active)
    }

    fun invalidate() {
        val all = synchronized(registryLock) {
            val snapshot = activeStreams.values.toList()
            activeStreams.clear()
            snapshot
        }
        for (active in all) cancelActive(active)
    }

    private fun cancelActive(active: ActiveStream) {
        val state = active.state
        val claimed = synchronized(state.lock) {
            state.cancelled = true
            state.terminal.compareAndSet(false, true)
        }
        try {
            active.call?.cancel()
        } catch (_: Exception) {
            // 取消失败不覆盖终态事件。
        }
        if (claimed) {
            safeEmit {
                emitter.error(
                    state.requestId,
                    "CANCELLED",
                    AiStreamDefaults.CANCELLED_MESSAGE,
                    true,
                    null,
                )
            }
        }
    }

    private fun removeActive(requestId: String, active: ActiveStream) {
        synchronized(registryLock) {
            if (activeStreams[requestId] === active) activeStreams.remove(requestId)
        }
    }

    private fun canEmit(state: RequestState): Boolean = synchronized(state.lock) {
        !state.cancelled && !state.terminal.get()
    }

    private fun emitOpen(state: RequestState, status: Int, contentType: String): Boolean =
        synchronized(state.lock) {
            if (state.cancelled || state.terminal.get()) return false
            safeEmit { emitter.open(state.requestId, status, contentType) }
            !state.cancelled && !state.terminal.get()
        }

    private fun emitChunk(state: RequestState, chunk: String): Boolean = synchronized(state.lock) {
        if (state.cancelled || state.terminal.get()) return false
        safeEmit { emitter.chunk(state.requestId, chunk) }
        true
    }

    private fun emitDone(state: RequestState, status: Int, contentType: String): Boolean =
        synchronized(state.lock) {
            if (state.cancelled || state.terminal.get()) return false
            if (!state.terminal.compareAndSet(false, true)) return false
            safeEmit { emitter.done(state.requestId, status, contentType) }
            true
        }

    private fun failState(state: RequestState, error: Throwable, status: Int?) {
        val claimed = synchronized(state.lock) {
            if (state.cancelled || state.terminal.get()) return
            state.terminal.compareAndSet(false, true)
        }
        if (!claimed) return
        val code = errorCodeFor(error)
        safeEmit {
            emitter.error(
                state.requestId,
                code,
                errorMessageFor(code),
                false,
                status,
            )
        }
    }

    private fun pumpBody(body: ResponseBody?, state: RequestState, maxBytes: Int?) {
        if (body == null) return
        InputStreamReader(body.byteStream(), Charsets.UTF_8).use { reader ->
            val buffer = CharArray(AiStreamDefaults.CHUNK_CHARS)
            var emittedBytes = 0
            while (true) {
                if (!canEmit(state)) return
                val count = reader.read(buffer)
                if (count < 0) break
                if (count == 0) continue
                var chunk = String(buffer, 0, count)
                if (maxBytes != null) {
                    val remaining = maxBytes - emittedBytes
                    if (remaining <= 0) break
                    val chunkBytes = utf8ByteLength(chunk)
                    if (chunkBytes > remaining) {
                        chunk = truncateToUtf8Bytes(chunk, remaining)
                    }
                    if (chunk.isEmpty()) break
                    emittedBytes += utf8ByteLength(chunk).toInt()
                }
                if (!emitChunk(state, chunk)) return
                if (maxBytes != null && emittedBytes >= maxBytes) break
            }
        }
    }

    private fun safeEmit(block: () -> Unit) {
        try {
            block()
        } catch (_: Exception) {
            // 事件出口异常不得反向打断流式读取/终态清理。
        }
    }
}

/**
 * 原生独立 OkHttp SSE 流式通道（Issue #36）。
 *
 * 与使用手写 `XpengNetwork`/mTLS 的小鹏业务接口物理隔离：
 * - 仅允许 HTTPS 大模型端点，禁止重定向、userinfo、CRLF 注入；
 * - 独立 OkHttpClient，不共享 XpengNetwork 的证书 pin / 客户端证书 / Cookie；
 * - 异步 enqueue，不在主线程做网络 I/O；
 * - 任何日志、错误消息都不输出 header 密钥、请求体或响应原文。
 */
class AiStreamModule(private val ctx: ReactApplicationContext) : ReactContextBaseJavaModule(ctx) {
    override fun getName(): String = "AiStream"

    private val emitter = object : AiStreamEmitter {
        override fun open(requestId: String, status: Int, contentType: String) {
            emit(
                EVENT_OPEN,
                Arguments.createMap().apply {
                    putString("requestId", requestId)
                    putInt("status", status)
                    putString("contentType", contentType)
                },
            )
        }

        override fun chunk(requestId: String, chunk: String) {
            emit(
                EVENT_CHUNK,
                Arguments.createMap().apply {
                    putString("requestId", requestId)
                    putString("chunk", chunk)
                },
            )
        }

        override fun done(requestId: String, status: Int, contentType: String) {
            emit(
                EVENT_DONE,
                Arguments.createMap().apply {
                    putString("requestId", requestId)
                    putInt("status", status)
                    putString("contentType", contentType)
                },
            )
        }

        override fun error(
            requestId: String,
            code: String,
            message: String,
            cancelled: Boolean,
            status: Int?,
        ) {
            emit(
                EVENT_ERROR,
                Arguments.createMap().apply {
                    putString("requestId", requestId)
                    putString("code", code)
                    putString("message", message)
                    putBoolean("cancelled", cancelled)
                    if (status != null) putInt("status", status)
                },
            )
        }
    }

    private val kernel = AiStreamKernel(emitter)

    private fun emit(eventName: String, data: WritableMap) {
        try {
            if (ctx.hasActiveReactInstance()) {
                ctx.getJSModule(DeviceEventManagerModule.RCTDeviceEventEmitter::class.java)
                    .emit(eventName, data)
            }
        } catch (_: Exception) {
            // React 实例已销毁时静默丢弃事件，不影响后台清理。
        }
    }

    private fun readHeaders(headers: ReadableMap): Map<String, String?> {
        val result = LinkedHashMap<String, String?>()
        try {
            val iterator = headers.keySetIterator()
            while (iterator.hasNextKey()) {
                val key = iterator.nextKey()
                val value = try {
                    when {
                        headers.isNull(key) -> null
                        headers.getType(key) == ReadableType.String -> headers.getString(key)
                        else -> null
                    }
                } catch (_: Exception) {
                    null
                }
                result[key] = value
            }
        } catch (_: Exception) {
            // 非法 ReadableMap 视为空 header 集合。
        }
        return result
    }

    @ReactMethod
    fun start(
        requestId: String,
        url: String,
        headers: ReadableMap,
        body: String,
        timeoutMs: Double,
        promise: Promise,
    ) {
        when (val result = kernel.start(requestId, url, readHeaders(headers), body, timeoutMs)) {
            is AiStreamStartResult.Accepted -> promise.resolve(null)
            is AiStreamStartResult.Rejected -> promise.reject(result.code, result.message)
        }
    }

    @ReactMethod
    fun cancel(requestId: String) {
        kernel.cancel(requestId)
    }

    @ReactMethod
    fun addListener(eventName: String) {
        // NativeEventEmitter 需要该空方法，避免 RN 告警。
    }

    @ReactMethod
    fun removeListeners(count: Int) {
        // NativeEventEmitter 需要该空方法，避免 RN 告警。
    }

    override fun invalidate() {
        kernel.invalidate()
        super.invalidate()
    }

    private companion object {
        const val EVENT_OPEN = "aiStreamOpen"
        const val EVENT_CHUNK = "aiStreamChunk"
        const val EVENT_DONE = "aiStreamDone"
        const val EVENT_ERROR = "aiStreamError"
    }
}
