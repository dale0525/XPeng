package com.logiconsole.xpcarinfo.net.adb

import java.io.ByteArrayOutputStream
import java.io.Closeable
import java.io.EOFException
import java.io.File
import java.io.FileInputStream
import java.io.IOException
import java.io.InputStream
import java.io.OutputStream
import java.security.SecureRandom
import java.net.ConnectException
import java.net.InetSocketAddress
import java.net.Socket
import java.net.SocketException
import java.net.SocketTimeoutException
import java.util.ArrayDeque
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.CountDownLatch
import java.util.concurrent.LinkedBlockingQueue
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicLong
import java.util.concurrent.atomic.AtomicReference
import java.util.concurrent.locks.Condition
import java.util.concurrent.locks.ReentrantLock

private const val CANCEL_POLL_NANOS = 50_000_000L
private const val SYNC_DATA_CHUNK = 64 * 1024
private const val MAX_SYNC_FRAME = 1024 * 1024
private const val MAX_STREAM_BUFFER = 4 * 1024 * 1024
private const val MAX_SHELL_OUTPUT = 2 * 1024 * 1024
private const val CONTROL_QUEUE_CAPACITY = 64

private fun deadlineNanos(timeoutMs: Long): Long {
    val now = System.nanoTime()
    val maxAdd = Long.MAX_VALUE - now
    val add = if (timeoutMs <= 0) 0L else {
        val nanos = timeoutMs * 1_000_000L
        if (nanos < 0 || nanos > maxAdd) maxAdd else nanos
    }
    return now + add
}

private fun putIntLE(dst: ByteArray, offset: Int, value: Int) {
    dst[offset] = (value and 0xff).toByte()
    dst[offset + 1] = ((value ushr 8) and 0xff).toByte()
    dst[offset + 2] = ((value ushr 16) and 0xff).toByte()
    dst[offset + 3] = ((value ushr 24) and 0xff).toByte()
}

private fun writeAscii(dst: ByteArray, offset: Int, text: String) {
    for (i in text.indices) {
        dst[offset + i] = text[i].code.toByte()
    }
}

private fun readUInt32LE(src: ByteArray, offset: Int): Long {
    return (src[offset].toLong() and 0xffL) or
        ((src[offset + 1].toLong() and 0xffL) shl 8) or
        ((src[offset + 2].toLong() and 0xffL) shl 16) or
        ((src[offset + 3].toLong() and 0xffL) shl 24)
}

sealed class AdbConnectionState {
    object Connecting : AdbConnectionState()
    object Authenticating : AdbConnectionState()
    object WaitingForDeviceAuth : AdbConnectionState()
    object Connected : AdbConnectionState()
    object Closed : AdbConnectionState()
}

data class AdbShellResult(val exitCode: Int?, val output: String)

class AdbException(
    val errorCode: AdbErrorCode,
    override val message: String,
    override val cause: Throwable? = null,
) : IOException(message, cause)

/**
 * 纯 Kotlin ADB-over-TCP 客户端：CNXN/AUTH 握手、流复用、shell 与 sync push。
 *
 * 每次 connect 创建独立的 Connection（代际）对象，读线程只清理自己代际的
 * socket/streams/controlQueue，避免旧连接迟到的 EOF 污染重连后的状态。
 */
class AdbClient(
    val host: String,
    val port: Int,
    private val keyStore: AdbKeyStore? = null,
    private val connectTimeoutMs: Int = 5_000,
    private val authTimeoutMs: Long = 60_000L,
    private val readTimeoutMs: Int = 30_000,
    private val onState: (AdbConnectionState) -> Unit = {},
    private val isCancelled: () -> Boolean = { false },
) : Closeable {

    private val connectMutex = Any()
    private val generation = AtomicLong(0L)
    private val connectionRef = AtomicReference<Connection?>(null)

    @Volatile
    private var state: AdbConnectionState = AdbConnectionState.Closed

    @Volatile
    private var closedByUser: Boolean = false

    private val stateLock = Any()
    private var stateDispatchThread: Thread? = null
    private val pendingStates = ArrayDeque<AdbConnectionState>()
    private val random = SecureRandom()

    val connectionState: AdbConnectionState get() = state
    val negotiatedMaxData: Int
        get() = connectionRef.get()?.maxData ?: AdbProtocol.CLIENT_MAX_DATA
    val isConnected: Boolean
        get() = synchronized(stateLock) {
            connectionRef.get()?.let { it.connected && !it.closed && !it.userCloseRequested && !closedByUser } ?: false
        }

    fun connect() {
        try {
            synchronized(connectMutex) {
                if (isConnected) return
                closedByUser = false
                val conn = Connection(generation.incrementAndGet())
                val previous = connectionRef.getAndSet(conn)
                previous?.abort(IOException("ADB 连接被新连接替换"))
                publishState(conn, AdbConnectionState.Connecting)

            try {
                if (isCancelledFor(conn)) {
                    throw AdbException(AdbErrorCode.CANCELLED, "ADB 连接已取消")
                }
                val s = Socket()
                conn.socket = s
                if (isCancelledFor(conn)) {
                    throw AdbException(AdbErrorCode.CANCELLED, "ADB 连接已取消")
                }
                try {
                    s.tcpNoDelay = true
                    s.connect(InetSocketAddress(host, port), connectTimeoutMs)
                } catch (e: SocketTimeoutException) {
                    if (isCancelledFor(conn)) {
                        throw AdbException(AdbErrorCode.CANCELLED, "ADB 连接已取消", e)
                    }
                    throw AdbException(AdbErrorCode.CONNECT_TIMEOUT, "连接 $host:$port 超时", e)
                } catch (e: ConnectException) {
                    if (isCancelledFor(conn)) {
                        throw AdbException(AdbErrorCode.CANCELLED, "ADB 连接已取消", e)
                    }
                    throw AdbException(AdbErrorCode.CONNECT_REFUSED, "连接 $host:$port 被拒绝", e)
                } catch (e: IOException) {
                    throw mapThrowable(conn, e)
                }
                if (isCancelledFor(conn)) {
                    throw AdbException(AdbErrorCode.CANCELLED, "ADB 连接已取消")
                }

                conn.input = s.getInputStream()
                conn.output = s.getOutputStream()
                startReader(conn)
                writeMessage(
                    conn,
                    AdbProtocol.Message(
                        command = AdbProtocol.A_CNXN,
                        arg0 = AdbProtocol.PROTOCOL_VERSION,
                        arg1 = AdbProtocol.CLIENT_MAX_DATA,
                        payload = "host::\u0000".toByteArray(Charsets.US_ASCII),
                    ),
                )
                handshake(conn)
            } catch (e: AdbException) {
                conn.abort(e)
                enqueueState(conn, AdbConnectionState.Closed)
                throw e
            } catch (e: Throwable) {
                val mapped = mapThrowable(conn, e)
                conn.abort(mapped)
                enqueueState(conn, AdbConnectionState.Closed)
                throw mapped
                }
            }
        } finally {
            drainStateQueue()
        }
    }

    private fun handshake(conn: Connection) {
        val firstDeadline = deadlineNanos(connectTimeoutMs.toLong().coerceAtLeast(1L))
        val first = awaitControl(
            conn = conn,
            deadline = firstDeadline,
            timeoutCode = AdbErrorCode.CONNECT_TIMEOUT,
            timeoutMessage = "等待 ADB 握手响应超时",
            readerEndedCode = AdbErrorCode.NETWORK_LOST,
        )
        when (first.command) {
            AdbProtocol.A_CNXN -> completeConnect(conn, first)
            AdbProtocol.A_AUTH -> {
                if (first.arg0 != AdbProtocol.AUTH_TYPE_TOKEN) {
                    throw AdbException(
                        AdbErrorCode.AUTH_REJECTED,
                        "服务端发送了非预期的 AUTH 类型: ${first.arg0}",
                    )
                }
                publishState(conn, AdbConnectionState.Authenticating)
                authenticate(conn, first)
            }
            else -> throw AdbException(
                AdbErrorCode.NETWORK_LOST,
                "非预期的握手响应: ${AdbProtocol.commandName(first.command)}",
            )
        }
    }

    private fun authenticate(conn: Connection, tokenMessage: AdbProtocol.Message) {
        val ks = keyStore
            ?: throw AdbException(AdbErrorCode.AUTH_REJECTED, "ADB 需要认证但未配置 AdbKeyStore")
        val authDeadline = deadlineNanos(authTimeoutMs)
        val signature = try {
            ks.signToken(tokenMessage.payload)
        } catch (e: Throwable) {
            throw AdbException(AdbErrorCode.AUTH_REJECTED, "ADB 令牌签名失败: ${e.message}", e)
        }
        writeMessage(
            conn,
            AdbProtocol.Message(
                command = AdbProtocol.A_AUTH,
                arg0 = AdbProtocol.AUTH_TYPE_SIGNATURE,
                arg1 = 0,
                payload = signature,
            ),
        )

        val response = awaitControl(
            conn = conn,
            deadline = authDeadline,
            timeoutCode = AdbErrorCode.AUTH_TIMEOUT,
            timeoutMessage = "等待 ADB 认证响应超时",
            readerEndedCode = AdbErrorCode.AUTH_REJECTED,
        )
        when (response.command) {
            AdbProtocol.A_CNXN -> {
                completeConnect(conn, response)
                return
            }
            AdbProtocol.A_AUTH -> {
                if (response.arg0 != AdbProtocol.AUTH_TYPE_TOKEN) {
                    throw AdbException(AdbErrorCode.AUTH_REJECTED, "ADB 认证被拒绝 (AUTH 类型 ${response.arg0})")
                }
                writeMessage(
                    conn,
                    AdbProtocol.Message(
                        command = AdbProtocol.A_AUTH,
                        arg0 = AdbProtocol.AUTH_TYPE_RSAPUBLICKEY,
                        arg1 = 0,
                        payload = ks.publicKeyPayload(),
                    ),
                )
                publishState(conn, AdbConnectionState.WaitingForDeviceAuth)
                val waitDeadline = deadlineNanos(authTimeoutMs)
                while (true) {
                    val msg = awaitControl(
                        conn = conn,
                        deadline = waitDeadline,
                        timeoutCode = AdbErrorCode.AUTH_TIMEOUT,
                        timeoutMessage = "等待车机授权确认超时",
                        readerEndedCode = AdbErrorCode.AUTH_REJECTED,
                    )
                    when (msg.command) {
                        AdbProtocol.A_CNXN -> {
                            completeConnect(conn, msg)
                            return
                        }
                        AdbProtocol.A_AUTH -> {
                            throw AdbException(AdbErrorCode.AUTH_REJECTED, "车机拒绝了 ADB 授权")
                        }
                        else -> {
                            throw AdbException(
                                AdbErrorCode.AUTH_REJECTED,
                                "授权等待期间收到非预期命令: ${AdbProtocol.commandName(msg.command)}",
                            )
                        }
                    }
                }
            }
            else -> throw AdbException(
                AdbErrorCode.AUTH_REJECTED,
                "认证阶段收到非预期命令: ${AdbProtocol.commandName(response.command)}",
            )
        }
    }

    private fun completeConnect(conn: Connection, msg: AdbProtocol.Message) {
        val serverMaxData = msg.arg1
        if (serverMaxData <= 0) {
            throw AdbException(AdbErrorCode.UNKNOWN, "服务端 CNXN maxData 非法: $serverMaxData")
        }
        // CNXN 可能紧跟 EOF；等读线程的终止门闩（最多 10ms），避免把
        // 已经断开的连接短暂发布为 Connected。正常连接不会捕获到终止事件。
        try {
            conn.readerTerminated.await(10L, TimeUnit.MILLISECONDS)
        } catch (_: InterruptedException) {
            Thread.currentThread().interrupt()
        }
        synchronized(stateLock) {
            if (isCancelledFor(conn)) {
                throw AdbException(AdbErrorCode.CANCELLED, "ADB 连接已取消")
            }
            if (conn.internalError) {
                throw AdbException(
                    AdbErrorCode.UNKNOWN,
                    "ADB 连接在 CNXN 后发生内部错误: ${conn.readerError?.message}",
                    conn.readerError,
                )
            }
            if (conn.closed || conn.readerError != null || conn.stateClosed) {
                throw AdbException(
                    AdbErrorCode.NETWORK_LOST,
                    "ADB 连接在 CNXN 后立即断开",
                    conn.readerError,
                )
            }
            if (connectionRef.get() !== conn) {
                throw AdbException(AdbErrorCode.CANCELLED, "ADB 连接代际已过期")
            }
            conn.maxData = minOf(AdbProtocol.CLIENT_MAX_DATA, serverMaxData)
            conn.receiveLimit = conn.maxData
            if (!publishStateLocked(conn, AdbConnectionState.Connected)) {
                if (isCancelledFor(conn)) {
                    throw AdbException(AdbErrorCode.CANCELLED, "ADB 连接已取消")
                }
                throw AdbException(AdbErrorCode.NETWORK_LOST, "ADB 连接在发布 Connected 前断开")
            }
        }
        val postFailure = synchronized(stateLock) {
            when {
                isCancelledFor(conn) || connectionRef.get() !== conn ->
                    AdbException(AdbErrorCode.CANCELLED, "ADB 连接在发布 Connected 前被取消")
                conn.internalError ->
                    AdbException(AdbErrorCode.UNKNOWN, "ADB 连接在发布 Connected 后发生内部错误: ${conn.readerError?.message}", conn.readerError)
                !conn.connected || conn.closed || conn.readerError != null ->
                    AdbException(AdbErrorCode.NETWORK_LOST, "ADB 连接在发布 Connected 后立即断开", conn.readerError)
                else -> null
            }
        }
        postFailure?.let { throw it }
    }

    private fun startReader(conn: Connection) {
        val inp = conn.input ?: throw AdbException(AdbErrorCode.NETWORK_LOST, "Socket 未初始化")
        val thread = Thread({ readerLoop(conn, inp) }, "adb-reader-${conn.generation}-$host:$port")
        thread.isDaemon = true
        conn.readerThread = thread
        thread.start()
    }

    private fun readerLoop(conn: Connection, inp: InputStream) {
        try {
            while (true) {
                val msg = AdbProtocol.readMessage(inp, receiveLimit(conn))
                if (msg.command == AdbProtocol.A_CNXN) {
                    val serverMaxData = msg.arg1
                    if (serverMaxData <= 0) {
                        throw AdbProtocolException("服务端 CNXN maxData 非法: $serverMaxData")
                    }
                    // 必须在读下一包头之前收紧上限；不得把合法小值抬高到 MIN_MAX_DATA。
                    conn.receiveLimit = minOf(AdbProtocol.CLIENT_MAX_DATA, serverMaxData)
                }
                handleIncoming(conn, msg)
            }
        } catch (t: Throwable) {
            val terminal = synchronized(stateLock) {
                if (conn.stateClosed) return
                val internal = conn.internalError || t is AdbProtocolException
                if (internal) conn.internalError = true
                val error = conn.readerError ?: t
                conn.readerError = error
                conn.connected = false
                conn.remoteEof = !internal
                Pair(internal, error)
            }
            val wasInternal = terminal.first
            val error = terminal.second
            conn.readerTerminated.countDown()
            try {
                conn.socket?.close()
            } catch (_: Throwable) {
            }
            failAllStreams(conn, error)
            enqueueControl(conn, ControlEvent.ReaderEnded(error, wasInternal), force = true)
            publishState(conn, AdbConnectionState.Closed)
        }
    }

    private fun handleIncoming(conn: Connection, msg: AdbProtocol.Message) {
        when (msg.command) {
            AdbProtocol.A_CNXN, AdbProtocol.A_AUTH -> {
                enqueueControl(conn, ControlEvent.Message(msg))
            }
            AdbProtocol.A_OKAY -> {
                val stream = conn.streams[msg.arg1] ?: return
                stream.onOkay(msg.arg0)
            }
            AdbProtocol.A_WRTE -> {
                val localId = msg.arg1
                val remoteId = msg.arg0
                val stream = conn.streams[localId] ?: return
                if (!stream.append(msg.payload)) {
                    conn.streams.remove(localId)
                    stream.fail(AdbException(AdbErrorCode.UNKNOWN, "ADB 流接收缓冲超过上限"))
                    return
                }
                writeMessage(
                    conn,
                    AdbProtocol.Message(
                        command = AdbProtocol.A_OKAY,
                        arg0 = localId,
                        arg1 = remoteId,
                    ),
                    ignoreBusinessCancel = true,
                )
            }
            AdbProtocol.A_CLSE -> {
                val stream = conn.streams[msg.arg1] ?: return
                stream.markRemoteClosed()
            }
            else -> Unit
        }
    }

    private fun enqueueControl(conn: Connection, event: ControlEvent, force: Boolean = false) {
        if (conn.controlQueue.offer(event)) return
        if (force) {
            conn.controlQueue.clear()
            conn.controlQueue.offer(event)
        } else {
            conn.abort(AdbException(AdbErrorCode.UNKNOWN, "ADB 控制消息队列溢出"), internal = true)
        }
    }

    private fun failAllStreams(conn: Connection, error: Throwable) {
        for (stream in conn.streams.values) {
            stream.fail(error)
        }
    }

    private fun awaitControl(
        conn: Connection,
        deadline: Long,
        timeoutCode: AdbErrorCode,
        timeoutMessage: String,
        readerEndedCode: AdbErrorCode,
    ): AdbProtocol.Message {
        while (true) {
            val terminal = synchronized(stateLock) { Pair(conn.internalError, conn.readerError) }
            if (terminal.first) {
                throw (terminal.second as? AdbException)
                    ?: AdbException(AdbErrorCode.UNKNOWN, "ADB 内部终止: ${terminal.second?.message}", terminal.second)
            }
            if (isCancelledFor(conn)) {
                throw AdbException(AdbErrorCode.CANCELLED, "ADB 操作已取消")
            }
            val remaining = deadline - System.nanoTime()
            if (remaining <= 0L) {
                throw AdbException(timeoutCode, timeoutMessage)
            }
            val slice = minOf(remaining, CANCEL_POLL_NANOS)
            val event = conn.controlQueue.poll(slice, TimeUnit.NANOSECONDS) ?: continue
            when (event) {
                is ControlEvent.Message -> {
                    val terminal = synchronized(stateLock) {
                        MessageTerminal(
                            internal = conn.internalError,
                            userClosed = conn.userCloseRequested || closedByUser,
                            remoteEof = conn.remoteEof,
                            error = conn.readerError,
                        )
                    }
                    if (terminal.userClosed) {
                        throw AdbException(AdbErrorCode.CANCELLED, "ADB 操作已取消", terminal.error)
                    }
                    if (terminal.internal) {
                        throw (terminal.error as? AdbException)
                            ?: AdbException(AdbErrorCode.UNKNOWN, "ADB 内部终止: ${terminal.error?.message}", terminal.error)
                    }
                    if (terminal.remoteEof || terminal.error != null) {
                        throw AdbException(
                            AdbErrorCode.NETWORK_LOST,
                            "ADB 连接在握手响应后立即断开: ${terminal.error?.message}",
                            terminal.error,
                        )
                    }
                    return event.message
                }
                is ControlEvent.ReaderEnded -> {
                    if (event.internal) {
                        throw event.error as? AdbException
                            ?: AdbException(AdbErrorCode.UNKNOWN, "ADB 内部终止: ${event.error?.message}", event.error)
                    }
                    if (isCancelledFor(conn)) {
                        throw AdbException(AdbErrorCode.CANCELLED, "ADB 操作已取消", event.error)
                    }
                    throw AdbException(readerEndedCode, "ADB 连接已断开: ${event.error?.message}", event.error)
                }
            }
        }
    }

    private fun openStreamUntil(
        conn: Connection,
        destination: String,
        deadline: Long,
        extraCancel: (() -> Boolean)? = null,
        ignoreBusinessCancel: Boolean = false,
    ): StreamState {
        val localId = nextLocalId(conn)
        val stream = StreamState(localId)
        stream.syncMode = destination == "sync:"
        conn.streams[localId] = stream
        try {
            writeMessage(
                conn,
                AdbProtocol.Message(
                    command = AdbProtocol.A_OPEN,
                    arg0 = localId,
                    arg1 = 0,
                    payload = (destination + "\u0000").toByteArray(Charsets.UTF_8),
                ),
                ignoreBusinessCancel = ignoreBusinessCancel,
            )
            waitForOpen(conn, stream, deadline, destination, extraCancel, ignoreBusinessCancel)
            return stream
        } catch (t: Throwable) {
            closeStream(conn, stream)
            throw t
        }
    }

    private fun waitForOpen(
        conn: Connection,
        stream: StreamState,
        deadline: Long,
        destination: String,
        extraCancel: (() -> Boolean)?,
        ignoreBusinessCancel: Boolean = false,
    ) {
        stream.lock.lock()
        try {
            while (true) {
                if (isCancelledFor(conn, extraCancel, ignoreBusinessCancel)) {
                    throw AdbException(AdbErrorCode.CANCELLED, "打开 ADB 流已取消")
                }
                val remaining = deadline - System.nanoTime()
                if (remaining <= 0L) {
                    throw AdbException(AdbErrorCode.NETWORK_LOST, "打开 ADB 流超时: $destination")
                }
                if (stream.opened) return
                if (stream.remoteClosed || stream.localClosed) {
                    val failure = stream.failure
                    if (failure != null) throw mapStreamFailure(conn, failure)
                    throw AdbException(AdbErrorCode.UNKNOWN, "打开 ADB 流失败: $destination")
                }
                stream.failure?.let { throw mapStreamFailure(conn, it) }
                stream.changed.awaitNanos(minOf(remaining, CANCEL_POLL_NANOS))
            }
        } finally {
            stream.lock.unlock()
        }
    }

    private fun closeStream(conn: Connection, stream: StreamState) {
        conn.streams.remove(stream.localId)
        stream.markLocalClosed()
        val remoteId = stream.remoteId
        val connClosed = synchronized(stateLock) { conn.closed }
        if (remoteId != 0 && !connClosed && !stream.isRemoteClosed() && stream.markClseSent()) {
            try {
                writeMessage(
                    conn,
                    AdbProtocol.Message(
                        command = AdbProtocol.A_CLSE,
                        arg0 = stream.localId,
                        arg1 = remoteId,
                    ),
                    ignoreBusinessCancel = true,
                )
            } catch (_: Throwable) {
                // 关闭阶段连接可能已经断开，忽略。
            }
        }
    }

    private fun nextLocalId(conn: Connection): Int {
        while (true) {
            val id = conn.localIdCounter.getAndIncrement()
            if (id > 0) return id
            conn.localIdCounter.compareAndSet(id + 1, 1)
        }
    }

    private fun sendStreamBytes(
        conn: Connection,
        stream: StreamState,
        data: ByteArray,
        deadline: Long,
        extraCancel: (() -> Boolean)?,
    ) {
        var offset = 0
        while (offset < data.size) {
            throwIfSyncFailure(conn, stream, extraCancel)
            checkCancelled(conn, extraCancel)
            if (deadline - System.nanoTime() <= 0L) {
                throw AdbException(AdbErrorCode.NETWORK_LOST, "发送 ADB 流数据超时")
            }
            val chunkSize = minOf(conn.maxData.coerceAtLeast(1), data.size - offset)
            val chunk = data.copyOfRange(offset, offset + chunkSize)
            val targetOkay = stream.lock.let { lock ->
                lock.lock()
                try {
                    if (stream.remoteClosed || stream.localClosed) {
                        throw StreamClosedException(stream.failure)
                    }
                    if (stream.awaitingWriteAck) {
                        throw AdbException(AdbErrorCode.UNKNOWN, "ADB 流已有未确认的 WRTE，禁止继续写入")
                    }
                    stream.awaitingWriteAck = true
                    stream.okayCount + 1
                } finally {
                    lock.unlock()
                }
            }
            writeMessage(
                conn,
                AdbProtocol.Message(
                    command = AdbProtocol.A_WRTE,
                    arg0 = stream.localId,
                    arg1 = stream.remoteId,
                    payload = chunk,
                ),
                stream = stream,
            )
            waitForOkay(conn, stream, targetOkay, deadline, extraCancel)
            offset += chunkSize
        }
    }

    private fun waitForOkay(
        conn: Connection,
        stream: StreamState,
        targetOkay: Int,
        deadline: Long,
        extraCancel: (() -> Boolean)?,
    ) {
        stream.lock.lock()
        try {
            while (true) {
                if (isCancelledFor(conn, extraCancel)) {
                    throw AdbException(AdbErrorCode.CANCELLED, "等待流 ACK 时已取消")
                }
                val remaining = deadline - System.nanoTime()
                if (remaining <= 0L) {
                    throw AdbException(AdbErrorCode.NETWORK_LOST, "等待流 ACK 超时")
                }
                stream.syncFailure?.let { throw it }
                if (stream.okayCount >= targetOkay) {
                    stream.awaitingWriteAck = false
                    return
                }
                if (stream.remoteClosed || stream.localClosed) {
                    throw StreamClosedException(stream.failure)
                }
                stream.failure?.let { throw StreamClosedException(it) }
                stream.changed.awaitNanos(minOf(remaining, CANCEL_POLL_NANOS))
            }
        } finally {
            stream.lock.unlock()
        }
    }

    /**
     * 执行 shell。captureExitCode=true 时会在命令末尾追加退出码哨兵，
     * 仅解析输出末尾精确锚定的 `__XP_RC__=<n>` 行并剥离，不污染 rawOutput。
     */
    fun shell(
        command: String,
        timeoutMs: Long = 30_000L,
        captureExitCode: Boolean = false,
        ignoreCancel: Boolean = false,
    ): AdbShellResult {
        val conn = ensureConnected()
        val deadline = deadlineNanos(timeoutMs)
        val sentinel = if (captureExitCode) uniqueSentinelName() else null
        val actualCommand = if (sentinel != null) {
            // 用换行分隔（而非分号拼接），兼容原命令已有尾分号，避免出现 `;;`。
            "$command\n__xp_rc=\$?\nprintf '\\n$sentinel=%d\\n' \"\$__xp_rc\""
        } else {
            command
        }
        val stream = openStreamUntil(
            conn = conn,
            destination = "shell:$actualCommand",
            deadline = deadline,
            ignoreBusinessCancel = ignoreCancel,
        )
        try {
            val collector = ShellOutputCollector(MAX_SHELL_OUTPUT)
            while (true) {
                val chunk = readStreamChunk(
                    conn = conn,
                    stream = stream,
                    deadline = deadline,
                    extraCancel = null,
                    ignoreBusinessCancel = ignoreCancel,
                )
                if (chunk != null) {
                    collector.append(chunk)
                    continue
                }
                val failure = stream.failure
                if (failure != null) throw mapStreamFailure(conn, failure)
                break
            }
            var output = String(collector.toByteArray(), Charsets.UTF_8)
            var exitCode: Int? = null
            if (sentinel != null) {
                val parsed = parseExitCodeSentinel(output, sentinel)
                output = parsed.first
                exitCode = parsed.second
            }
            return AdbShellResult(exitCode, output)
        } finally {
            closeStream(conn, stream)
        }
    }

    fun push(
        file: File,
        remotePath: String,
        mode: Int = 0x81a4,
        onProgress: ((bytesSent: Long, totalBytes: Long) -> Unit)? = null,
        isCancelled: (() -> Boolean)? = null,
    ) {
        val conn = ensureConnected()
        if (!file.exists() || !file.isFile || !file.canRead()) {
            throw AdbException(AdbErrorCode.INVALID_APK, "文件不存在或不可读: ${file.path}")
        }
        val extraCancel: () -> Boolean = { isCancelled?.invoke() == true }
        val totalBytes = file.length()
        checkCancelled(conn, extraCancel)
        val stream = openStreamUntil(conn, "sync:", defaultOperationDeadline(), extraCancel)
        try {
            checkCancelled(conn, extraCancel)
            throwIfSyncFailure(conn, stream, extraCancel)

            val spec = "$remotePath,$mode"
            val sendFrame = buildSyncFrame("SEND", spec.toByteArray(Charsets.UTF_8))
            sendStreamBytes(conn, stream, sendFrame, defaultOperationDeadline(), extraCancel)

            FileInputStream(file).use { fis ->
                val buffer = ByteArray(SYNC_DATA_CHUNK)
                var sent = 0L
                while (true) {
                    checkCancelled(conn, extraCancel)
                    throwIfSyncFailure(conn, stream, extraCancel)
                    val read = fis.read(buffer)
                    if (read < 0) break
                    if (read == 0) continue
                    checkEarlySyncFailure(conn, stream, extraCancel)
                    val frame = ByteArray(8 + read)
                    writeAscii(frame, 0, "DATA")
                    putIntLE(frame, 4, read)
                    System.arraycopy(buffer, 0, frame, 8, read)
                    sendStreamBytes(conn, stream, frame, defaultOperationDeadline(), extraCancel)
                    sent += read
                    onProgress?.invoke(sent, totalBytes)
                }
            }

            checkCancelled(conn, extraCancel)
            throwIfSyncFailure(conn, stream, extraCancel)
            val doneFrame = buildDoneFrame((file.lastModified() / 1000L).toInt())
            sendStreamBytes(conn, stream, doneFrame, defaultOperationDeadline(), extraCancel)

            readSyncResponse(conn, stream, defaultOperationDeadline(), extraCancel)
            // 只有完整收到 OKAY 的成功路径才允许发送 sync QUIT；成功后再取消也不得补发。
            checkCancelled(conn, extraCancel)
            sendQuitBestEffort(conn, stream)
        } catch (e: StreamClosedException) {
            if (isCancelledFor(conn, extraCancel)) {
                throw AdbException(AdbErrorCode.CANCELLED, "推送已取消", e)
            }
            stream.syncFailure?.let { throw it }
            val bufferedFailure = tryReadBufferedSyncFailure(stream)
            if (bufferedFailure != null) throw bufferedFailure
            throw AdbException(AdbErrorCode.NETWORK_LOST, "推送期间 ADB 流被关闭", e.cause)
        } catch (e: AdbException) {
            if (e.errorCode == AdbErrorCode.CANCELLED ||
                (e.errorCode == AdbErrorCode.NETWORK_LOST && isCancelledFor(conn, extraCancel))
            ) {
                throw AdbException(AdbErrorCode.CANCELLED, "推送已取消", e)
            }
            if (e.errorCode == AdbErrorCode.NETWORK_LOST) {
                val bufferedFailure = tryReadBufferedSyncFailure(stream)
                if (bufferedFailure != null) throw bufferedFailure
            }
            throw e
        } finally {
            closeStream(conn, stream)
        }
    }

    private fun sendQuitBestEffort(conn: Connection, stream: StreamState): Boolean {
        val hasWriteCredit = stream.lock.let { lock ->
            lock.lock()
            try {
                if (stream.remoteClosed || stream.localClosed || stream.awaitingWriteAck) {
                    false
                } else {
                    stream.awaitingWriteAck = true
                    true
                }
            } finally {
                lock.unlock()
            }
        }
        if (!hasWriteCredit) return false
        return try {
            writeMessage(
                conn,
                AdbProtocol.Message(
                    command = AdbProtocol.A_WRTE,
                    arg0 = stream.localId,
                    arg1 = stream.remoteId,
                    payload = buildSyncFrame("QUIT", ByteArray(0)),
                ),
                stream = stream,
            )
            true
        } catch (_: Throwable) {
            false
        }
    }

    private fun readStreamChunk(
        conn: Connection,
        stream: StreamState,
        deadline: Long,
        extraCancel: (() -> Boolean)?,
        ignoreBusinessCancel: Boolean = false,
    ): ByteArray? {
        stream.lock.lock()
        try {
            while (true) {
                if (isCancelledFor(conn, extraCancel, ignoreBusinessCancel)) {
                    throw AdbException(AdbErrorCode.CANCELLED, "读取 ADB 流已取消")
                }
                val remaining = deadline - System.nanoTime()
                if (remaining <= 0L) {
                    throw AdbException(AdbErrorCode.NETWORK_LOST, "读取 ADB 流超时")
                }
                if (stream.bufferedBytes > 0) {
                    return stream.takeLocked(stream.bufferedBytes)
                }
                stream.failure?.let { throw mapStreamFailure(conn, it) }
                if (stream.localClosed || stream.remoteClosed) {
                    return null
                }
                stream.changed.awaitNanos(minOf(remaining, CANCEL_POLL_NANOS))
            }
        } finally {
            stream.lock.unlock()
        }
    }

    private fun readStreamExact(
        conn: Connection,
        stream: StreamState,
        count: Int,
        deadline: Long,
        extraCancel: (() -> Boolean)?,
        ignoreBusinessCancel: Boolean = false,
    ): ByteArray {
        stream.lock.lock()
        try {
            while (true) {
                if (isCancelledFor(conn, extraCancel, ignoreBusinessCancel)) {
                    throw AdbException(AdbErrorCode.CANCELLED, "读取 ADB 流已取消")
                }
                val remaining = deadline - System.nanoTime()
                if (remaining <= 0L) {
                    throw AdbException(AdbErrorCode.NETWORK_LOST, "读取 ADB 流响应超时")
                }
                stream.syncFailure?.let { throw it }
                if (stream.bufferedBytes >= count) {
                    return stream.takeLocked(count)
                }
                stream.failure?.let { throw mapStreamFailure(conn, it) }
                if (stream.localClosed || stream.remoteClosed) {
                    throw AdbException(AdbErrorCode.NETWORK_LOST, "ADB 流在读取响应前已关闭")
                }
                stream.changed.awaitNanos(minOf(remaining, CANCEL_POLL_NANOS))
            }
        } finally {
            stream.lock.unlock()
        }
    }

    private fun checkEarlySyncFailure(conn: Connection, stream: StreamState, extraCancel: () -> Boolean) {
        throwIfSyncFailure(conn, stream, extraCancel)
    }

    private fun throwIfSyncFailure(conn: Connection, stream: StreamState, extraCancel: (() -> Boolean)?) {
        checkCancelled(conn, extraCancel)
        stream.syncFailure?.let { throw it }
        stream.failure?.let { throw mapStreamFailure(conn, it) }
    }

    private fun tryReadBufferedSyncFailure(stream: StreamState): AdbException? {
        stream.syncFailure?.let { return it }
        stream.lock.lock()
        try {
            if (stream.bufferedBytes < 8) return null
            val header = stream.peekLocked(8)
            val id = String(header, 0, 4, Charsets.US_ASCII)
            if (id != "FAIL") return null
            val lengthLong = readUInt32LE(header, 4)
            if (lengthLong > MAX_SYNC_FRAME) return null
            val length = lengthLong.toInt()
            if (stream.bufferedBytes < 8 + length) return null
            val frame = stream.takeLocked(8 + length)
            val message = String(frame, 8, length, Charsets.UTF_8)
            return AdbException(AdbErrorClassifier.classifyInstallOutput(message), message)
        } finally {
            stream.lock.unlock()
        }
    }

    private fun readSyncResponse(
        conn: Connection,
        stream: StreamState,
        deadline: Long,
        extraCancel: () -> Boolean,
    ) {
        while (true) {
            stream.syncFailure?.let { throw it }
            val header = readStreamExact(conn, stream, 8, deadline, extraCancel)
            val id = String(header, 0, 4, Charsets.US_ASCII)
            val lengthLong = readUInt32LE(header, 4)
            if (lengthLong > MAX_SYNC_FRAME) {
                throw AdbException(AdbErrorCode.UNKNOWN, "sync 响应长度非法: $lengthLong")
            }
            val length = lengthLong.toInt()
            val payload = if (length > 0) {
                readStreamExact(conn, stream, length, deadline, extraCancel)
            } else {
                ByteArray(0)
            }
            when (id) {
                "OKAY" -> return
                "FAIL" -> {
                    val message = String(payload, Charsets.UTF_8)
                    throw AdbException(AdbErrorClassifier.classifyInstallOutput(message), message)
                }
                "DATA" -> Unit
                else -> throw AdbException(AdbErrorCode.UNKNOWN, "非预期的 sync 响应: $id")
            }
        }
    }

    private fun writeMessage(
        conn: Connection,
        message: AdbProtocol.Message,
        ignoreBusinessCancel: Boolean = false,
        stream: StreamState? = null,
    ) {
        terminationError(conn)?.let { throw it }
        if (!ignoreBusinessCancel && isCancelled()) {
            throw AdbException(AdbErrorCode.CANCELLED, "ADB 写入已取消")
        }
        val out = conn.output
            ?: throw AdbException(AdbErrorCode.NETWORK_LOST, "ADB socket 未连接")
        synchronized(conn.writeLock) {
            // 排队等待发送锁后，远端 CLSE/连接关闭可能已经到达；真正写出前必须复查。
            terminationError(conn)?.let { throw it }
            if (stream != null) {
                stream.lock.lock()
                try {
                    if (stream.remoteClosed || stream.localClosed) {
                        throw AdbException(AdbErrorCode.NETWORK_LOST, "ADB 流已关闭，拒绝写入")
                    }
                } finally {
                    stream.lock.unlock()
                }
            }
            try {
                AdbProtocol.writeMessage(out, message)
            } catch (e: IOException) {
                if (!ignoreBusinessCancel && isCancelledFor(conn)) {
                    throw AdbException(AdbErrorCode.CANCELLED, "ADB 写入被取消", e)
                }
                throw AdbException(AdbErrorCode.NETWORK_LOST, "写入 ADB 包失败: ${e.message}", e)
            }
        }
    }

    private fun terminationError(conn: Connection): AdbException? = synchronized(stateLock) {
        when {
            closedByUser || conn.userCloseRequested ->
                AdbException(AdbErrorCode.CANCELLED, "ADB 写入已终止")
            conn.internalError ->
                AdbException(AdbErrorCode.UNKNOWN, "ADB 内部错误: ${conn.readerError?.message}", conn.readerError)
            conn.closed ->
                AdbException(AdbErrorCode.NETWORK_LOST, "ADB 连接已断开: ${conn.readerError?.message}", conn.readerError)
            else -> null
        }
    }

    private fun ensureConnected(): Connection {
        val conn = connectionRef.get()
        val snapshot = synchronized(stateLock) {
            if (conn == null) {
                Triple(false, false, null as Throwable?)
            } else {
                Triple(
                    conn.connected && !conn.closed && !conn.userCloseRequested,
                    conn.internalError,
                    conn.readerError,
                )
            }
        }
        if (!snapshot.first) {
            if (closedByUser || isCancelled()) {
                throw AdbException(AdbErrorCode.CANCELLED, "ADB 客户端已关闭", snapshot.third)
            }
            if (snapshot.second) {
                throw AdbException(AdbErrorCode.UNKNOWN, "ADB 内部终止: ${snapshot.third?.message}", snapshot.third)
            }
            if (snapshot.third != null) {
                throw AdbException(AdbErrorCode.NETWORK_LOST, "ADB 连接已断开: ${snapshot.third?.message}", snapshot.third)
            }
            throw AdbException(AdbErrorCode.NETWORK_LOST, "ADB 未连接")
        }
        val error = synchronized(stateLock) { conn!!.readerError }
        error?.let {
            if (isCancelledFor(conn)) throw AdbException(AdbErrorCode.CANCELLED, "ADB 已取消", it)
            throw AdbException(AdbErrorCode.NETWORK_LOST, "ADB 连接已断开: ${it.message}", it)
        }
        return conn!!
    }

    private fun checkCancelled(conn: Connection, extraCancel: (() -> Boolean)? = null) {
        if (isCancelledFor(conn, extraCancel)) {
            throw AdbException(AdbErrorCode.CANCELLED, "ADB 操作已取消")
        }
    }

    private fun isCancelledFor(
        conn: Connection?,
        extraCancel: (() -> Boolean)? = null,
        ignoreBusinessCancel: Boolean = false,
    ): Boolean {
        val userClosed = synchronized(stateLock) { conn?.userCloseRequested == true }
        return closedByUser ||
            (!ignoreBusinessCancel && isCancelled()) ||
            userClosed ||
            extraCancel?.invoke() == true
    }

    private fun mapStreamFailure(conn: Connection, error: Throwable): AdbException {
        if (isCancelledFor(conn)) {
            return AdbException(AdbErrorCode.CANCELLED, "ADB 操作已取消", error)
        }
        if (error is AdbException) return error
        if (synchronized(stateLock) { conn.internalError }) {
            return AdbException(AdbErrorCode.UNKNOWN, "ADB 流内部错误: ${error.message}", error)
        }
        return AdbException(AdbErrorCode.NETWORK_LOST, "ADB 流失败: ${error.message}", error)
    }

    private fun mapThrowable(conn: Connection?, t: Throwable): AdbException {
        if (isCancelledFor(conn)) {
            return AdbException(AdbErrorCode.CANCELLED, "ADB 操作已取消", t)
        }
        if (t is AdbException) return t
        return when (t) {
            is SocketTimeoutException -> AdbException(AdbErrorCode.NETWORK_LOST, "ADB 运行期读超时", t)
            is ConnectException -> AdbException(AdbErrorCode.CONNECT_REFUSED, "ADB 连接被拒绝", t)
            is AdbProtocolException -> AdbException(AdbErrorCode.UNKNOWN, "ADB 协议错误: ${t.message}", t)
            is EOFException, is SocketException -> AdbException(
                AdbErrorCode.NETWORK_LOST,
                "ADB 网络断开: ${t.message}",
                t,
            )
            is IOException -> AdbException(AdbErrorCode.NETWORK_LOST, "ADB 网络错误: ${t.message}", t)
            else -> AdbException(AdbErrorClassifier.classifyThrowable(t), t.message ?: t.toString(), t)
        }
    }

    private fun enqueueState(conn: Connection, newState: AdbConnectionState): Boolean {
        return synchronized(stateLock) { publishStateLocked(conn, newState) }
    }

    private fun publishState(conn: Connection, newState: AdbConnectionState): Boolean {
        val queued = synchronized(stateLock) { publishStateLocked(conn, newState) }
        if (queued) drainStateQueue()
        return queued
    }

    private fun publishStateLocked(conn: Connection, newState: AdbConnectionState): Boolean {
        if (conn.lastPublishedState == AdbConnectionState.Closed) return false
        if (newState != AdbConnectionState.Closed && connectionRef.get() !== conn) return false

        if (newState == AdbConnectionState.Connected) {
            if (conn.closed || conn.readerError != null || conn.internalError || isCancelledFor(conn)) {
                return false
            }
            conn.connected = true
        }

        if (newState == AdbConnectionState.Closed) {
            conn.stateClosed = true
            conn.closed = true
            conn.connected = false
            val current = connectionRef.get()
            if (current != null && current !== conn) {
                // 旧代际迟到 EOF 只能终结自己，不能把新代际的全局状态改成 Closed。
                conn.lastPublishedState = AdbConnectionState.Closed
                return true
            }
        }

        if (conn.lastPublishedState == newState) return false
        conn.lastPublishedState = newState
        if (state != newState) state = newState
        pendingStates.addLast(newState)
        return true
    }

    private fun drainStateQueue() {
        val current = Thread.currentThread()
        val isOwner = synchronized(stateLock) {
            if (stateDispatchThread == null) {
                stateDispatchThread = current
                true
            } else {
                false
            }
        }
        if (!isOwner) {
            // 同一分发线程重入：继续 FIFO 排空，但不复位外层持有的 stateDispatchThread。
            if (synchronized(stateLock) { stateDispatchThread === current }) {
                drainPendingStates()
            }
            return
        }
        try {
            drainPendingStates()
        } finally {
            val hasMore = synchronized(stateLock) {
                stateDispatchThread = null
                pendingStates.isNotEmpty()
            }
            if (hasMore) drainStateQueue()
        }
    }

    private fun drainPendingStates() {
        while (true) {
            val next = synchronized(stateLock) { pendingStates.pollFirst() } ?: break
            try {
                onState(next)
            } catch (_: Throwable) {
                // 用户状态回调异常不得破坏连接状态机。
            }
        }
    }

    override fun close() {
        val conn = synchronized(stateLock) {
            closedByUser = true
            val current = connectionRef.getAndSet(null)
            if (current != null) {
                current.userCloseRequested = true
                // 在摘除引用同一把锁内提交终态，避免并发 close() 重复 Closed 通知。
                publishStateLocked(current, AdbConnectionState.Closed)
            } else {
                publishGlobalClosedLocked()
            }
            current
        }
        // abort 会失败所有流；不要在 stateLock 内做，避免与流锁形成锁反转。
        conn?.abort(IOException("ADB client closed"))
        drainStateQueue()
    }

    private fun publishGlobalClosedLocked() {
        if (state == AdbConnectionState.Closed) return
        state = AdbConnectionState.Closed
        pendingStates.addLast(AdbConnectionState.Closed)
    }

    private fun defaultOperationDeadline(): Long {
        val timeout = if (readTimeoutMs > 0) readTimeoutMs.toLong() else 30_000L
        return deadlineNanos(timeout)
    }

    private fun receiveLimit(conn: Connection): Int {
        return conn.receiveLimit
    }

    private fun uniqueSentinelName(): String {
        val bytes = ByteArray(6)
        random.nextBytes(bytes)
        val hex = "0123456789abcdef"
        val sb = StringBuilder("__XP_RC_")
        for (b in bytes) {
            val v = b.toInt() and 0xff
            sb.append(hex[v ushr 4]).append(hex[v and 0x0f])
        }
        return sb.append("__").toString()
    }

    /**
     * 严格按“最后一个非空行”提取随机哨兵，并剥离该尾行及 printf 的引导换行。
     * 缺失、截断或非末行哨兵一律返回 null，交由调用方判失败。
     */
    private fun parseExitCodeSentinel(output: String, sentinel: String): Pair<String, Int?> {
        // 哨兵必须是一条完整行：以 LF 或 CRLF 结束；截断的 `sentinel=0` 不得接受。
        if (!output.endsWith("\n")) return output to null
        val contentEnd = if (output.endsWith("\r\n")) output.length - 2 else output.length - 1
        val lineStart = output.lastIndexOf('\n', contentEnd - 1) + 1
        val line = output.substring(lineStart, contentEnd)
        val prefix = "$sentinel="
        if (!line.startsWith(prefix)) return output to null
        val value = line.substring(prefix.length).toIntOrNull() ?: return output to null
        // printf 的引导分隔符可能是 LF 或 CRLF，必须成对剥离，空输出才不残留 CR。
        val stripStart = when {
            lineStart >= 2 && output[lineStart - 1] == '\n' && output[lineStart - 2] == '\r' -> lineStart - 2
            lineStart >= 1 && output[lineStart - 1] == '\n' -> lineStart - 1
            else -> lineStart
        }
        return output.substring(0, stripStart) to value
    }

    private inner class Connection(val generation: Long) {
        val localIdCounter = AtomicInteger(1)
        val streams = ConcurrentHashMap<Int, StreamState>()
        val controlQueue = LinkedBlockingQueue<ControlEvent>(CONTROL_QUEUE_CAPACITY)
        val writeLock = Any()
        val readerTerminated = CountDownLatch(1)

        @Volatile
        var socket: Socket? = null

        @Volatile
        var input: InputStream? = null

        @Volatile
        var output: OutputStream? = null

        @Volatile
        var connected: Boolean = false

        @Volatile
        var closed: Boolean = false

        @Volatile
        var stateClosed: Boolean = false

        @Volatile
        var userCloseRequested: Boolean = false

        @Volatile
        var readerError: Throwable? = null

        @Volatile
        var internalError: Boolean = false

        @Volatile
        var remoteEof: Boolean = false

        @Volatile
        var lastPublishedState: AdbConnectionState? = null

        @Volatile
        var maxData: Int = AdbProtocol.CLIENT_MAX_DATA

        @Volatile
        var receiveLimit: Int = AdbProtocol.CLIENT_MAX_DATA

        @Volatile
        var readerThread: Thread? = null

        fun abort(cause: Throwable?, internal: Boolean = false) {
            synchronized(stateLock) {
                connected = false
                closed = true
                if (internal) {
                    internalError = true
                    readerError = cause
                } else if (cause != null && readerError == null) {
                    readerError = cause
                }
            }
            try {
                socket?.close()
            } catch (_: Throwable) {
            }
            readerTerminated.countDown()
            val error = cause ?: IOException("ADB connection aborted")
            for (stream in streams.values) {
                stream.fail(error)
            }
            controlQueue.clear()
            controlQueue.offer(ControlEvent.ReaderEnded(error, internal))
        }
    }

    private data class MessageTerminal(
        val internal: Boolean,
        val userClosed: Boolean,
        val remoteEof: Boolean,
        val error: Throwable?,
    )

    private sealed class ControlEvent {
        data class Message(val message: AdbProtocol.Message) : ControlEvent()
        data class ReaderEnded(val error: Throwable?, val internal: Boolean = false) : ControlEvent()
    }

    private class StreamClosedException(cause: Throwable? = null) : IOException("ADB stream closed", cause)

    private class ShellOutputCollector(private val maxBytes: Int) {
        private val head = ByteArrayOutputStream()
        private val tail = ArrayDeque<ByteArray>()
        private var tailBytes = 0
        private var totalBytes = 0L
        private var truncated = false

        fun append(bytes: ByteArray) {
            if (bytes.isEmpty()) return
            totalBytes += bytes.size
            if (!truncated && totalBytes <= maxBytes) {
                head.write(bytes)
                return
            }
            if (!truncated) {
                // 首次越界时先把旧 head 的尾部搬入 tail，避免跨 2MiB 边界的哨兵
                // 一半留在 head、一半留在新 bytes 中而丢失前缀。
                truncated = true
                val old = head.toByteArray()
                if (old.isNotEmpty()) {
                    val tailLimit = maxBytes / 2
                    val moveFrom = maxOf(0, old.size - tailLimit)
                    val safeFrom = safeUtf8TailStart(old, moveFrom)
                    val moved = old.copyOfRange(safeFrom, old.size)
                    tail.addLast(moved)
                    tailBytes += moved.size
                }
            }
            tail.addLast(bytes.copyOf())
            tailBytes += bytes.size
            trimTail()
        }

        private fun trimTail() {
            val tailLimit = maxBytes / 2
            while (tailBytes > tailLimit && tail.isNotEmpty()) {
                val first = tail.peekFirst() ?: break
                val excess = tailBytes - tailLimit
                if (first.size <= excess) {
                    tail.removeFirst()
                    tailBytes -= first.size
                } else {
                    tail.removeFirst()
                    tail.addFirst(first.copyOfRange(excess, first.size))
                    tailBytes -= excess
                }
            }
        }

        fun toByteArray(): ByteArray {
            if (!truncated) return head.toByteArray()
            val headBytes = head.toByteArray()
            val headPart = if (headBytes.size <= maxBytes / 2) {
                headBytes
            } else {
                headBytes.copyOf(maxBytes / 2)
            }
            val safeHead = safeUtf8Prefix(headPart)
            val tailArray = ByteArrayOutputStream().also { out ->
                for (chunk in tail) out.write(chunk)
            }.toByteArray()
            val tailStart = safeUtf8TailStart(tailArray)
            val out = ByteArrayOutputStream()
            out.write(safeHead)
            out.write("\n...<truncated>...\n".toByteArray(Charsets.US_ASCII))
            if (tailStart < tailArray.size) {
                out.write(tailArray, tailStart, tailArray.size - tailStart)
            }
            return out.toByteArray()
        }

        private fun safeUtf8Prefix(bytes: ByteArray): ByteArray {
            if (bytes.isEmpty()) return bytes
            var i = bytes.size - 1
            var continuation = 0
            while (i >= 0 && (bytes[i].toInt() and 0xC0) == 0x80 && continuation < 3) {
                i--
                continuation++
            }
            if (i < 0) return ByteArray(0)
            val lead = bytes[i].toInt() and 0xFF
            val needed = when {
                lead < 0x80 -> 1
                lead in 0xC2..0xDF -> 2
                lead in 0xE0..0xEF -> 3
                lead in 0xF0..0xF4 -> 4
                else -> 1
            }
            val available = bytes.size - i
            return if (available >= needed) bytes else bytes.copyOf(i)
        }

        private fun safeUtf8TailStart(bytes: ByteArray): Int {
            var start = 0
            while (start < bytes.size && (bytes[start].toInt() and 0xC0) == 0x80) {
                start++
            }
            return start
        }

        private fun safeUtf8TailStart(bytes: ByteArray, from: Int): Int {
            var start = from.coerceIn(0, bytes.size)
            if (start >= bytes.size) return bytes.size
            while (start > 0 && (bytes[start].toInt() and 0xC0) == 0x80) {
                start--
            }
            return start
        }
    }

    private class StreamState(val localId: Int) {
        val lock = ReentrantLock()
        val changed: Condition = lock.newCondition()
        private val chunks = ArrayDeque<ByteArray>()
        private var headOffset = 0
        var bufferedBytes: Int = 0

        @Volatile
        var remoteId: Int = 0

        var opened: Boolean = false

        @Volatile
        var remoteClosed: Boolean = false

        @Volatile
        var localClosed: Boolean = false

        @Volatile
        var awaitingWriteAck: Boolean = false

        var okayCount: Int = 0
        var syncMode: Boolean = false

        @Volatile
        var failure: Throwable? = null

        @Volatile
        var syncFailure: AdbException? = null
        private var clseSent: Boolean = false

        fun onOkay(remote: Int) {
            lock.lock()
            try {
                if (!opened) {
                    remoteId = remote
                    opened = true
                } else {
                    if (remoteId == 0) remoteId = remote
                    okayCount++
                }
                changed.signalAll()
            } finally {
                lock.unlock()
            }
        }

        fun isRemoteClosed(): Boolean {
            lock.lock()
            try {
                return remoteClosed
            } finally {
                lock.unlock()
            }
        }

        fun markRemoteClosed() {
            lock.lock()
            try {
                remoteClosed = true
                changed.signalAll()
            } finally {
                lock.unlock()
            }
        }

        fun markLocalClosed() {
            lock.lock()
            try {
                localClosed = true
                changed.signalAll()
            } finally {
                lock.unlock()
            }
        }

        fun markClseSent(): Boolean {
            lock.lock()
            try {
                if (clseSent) return false
                clseSent = true
                return true
            } finally {
                lock.unlock()
            }
        }

        fun fail(error: Throwable) {
            lock.lock()
            try {
                if (failure == null) failure = error
                changed.signalAll()
            } finally {
                lock.unlock()
            }
        }

        fun append(bytes: ByteArray): Boolean {
            lock.lock()
            try {
                if (bytes.isNotEmpty()) {
                    if (bufferedBytes + bytes.size > MAX_STREAM_BUFFER) {
                        return false
                    }
                    chunks.addLast(bytes.copyOf())
                    bufferedBytes += bytes.size
                }
                if (syncMode && syncFailure == null) {
                    scanSyncFailureLocked()
                }
                changed.signalAll()
                return true
            } finally {
                lock.unlock()
            }
        }

        private fun scanSyncFailureLocked() {
            if (bufferedBytes < 8) return
            val header = peekLocked(8)
            val id = String(header, 0, 4, Charsets.US_ASCII)
            if (id != "FAIL") return
            val lengthLong = readUInt32LE(header, 4)
            if (lengthLong > MAX_SYNC_FRAME) {
                syncFailure = AdbException(AdbErrorCode.UNKNOWN, "sync FAIL 帧长度非法: $lengthLong")
                return
            }
            val length = lengthLong.toInt()
            if (bufferedBytes < 8 + length) return
            val frame = takeLocked(8 + length)
            val message = String(frame, 8, length, Charsets.UTF_8)
            syncFailure = AdbException(AdbErrorClassifier.classifyInstallOutput(message), message)
        }

        fun takeLocked(count: Int): ByteArray {
            val out = ByteArray(count)
            var copied = 0
            while (copied < count) {
                val head = chunks.peekFirst()
                    ?: throw IllegalStateException("Stream buffer underflow")
                val available = head.size - headOffset
                val n = minOf(available, count - copied)
                System.arraycopy(head, headOffset, out, copied, n)
                copied += n
                headOffset += n
                bufferedBytes -= n
                if (headOffset >= head.size) {
                    chunks.removeFirst()
                    headOffset = 0
                }
            }
            return out
        }

        fun peekLocked(count: Int): ByteArray {
            val out = ByteArray(count)
            var copied = 0
            var offset = headOffset
            val iterator = chunks.iterator()
            while (copied < count && iterator.hasNext()) {
                val chunk = iterator.next()
                val available = chunk.size - offset
                val n = minOf(available, count - copied)
                System.arraycopy(chunk, offset, out, copied, n)
                copied += n
                offset = 0
            }
            return out
        }
    }

    companion object {
        private fun buildSyncFrame(id: String, payload: ByteArray): ByteArray {
            val out = ByteArray(8 + payload.size)
            writeAscii(out, 0, id)
            putIntLE(out, 4, payload.size)
            if (payload.isNotEmpty()) System.arraycopy(payload, 0, out, 8, payload.size)
            return out
        }

        /** AOSP sync DONE 帧是 8B：`"DONE" + LE32(mtimeSeconds)`，第二个 uint32 即 mtime，不是长度。 */
        private fun buildDoneFrame(mtimeSeconds: Int): ByteArray {
            val out = ByteArray(8)
            writeAscii(out, 0, "DONE")
            putIntLE(out, 4, mtimeSeconds)
            return out
        }

        /**
         * 零骚扰探测：只发 A_CNXN，收到 CNXN 或 AUTH(TOKEN=1) 即返回 true。
         * 绝不发送 AUTH(SIGNATURE) 或 AUTH(RSAPUBLICKEY)，不会触发车机授权弹窗。
         */
        @JvmStatic
        fun probeCnxnOnly(host: String, port: Int, timeoutMs: Int = 1_500): Boolean {
            var sock: Socket? = null
            try {
                val deadline = System.nanoTime() + timeoutMs.toLong().coerceAtLeast(1L) * 1_000_000L
                val s = Socket()
                sock = s
                s.tcpNoDelay = true
                s.connect(InetSocketAddress(host, port), timeoutMs.coerceAtLeast(1))
                val remainingMs = ((deadline - System.nanoTime()) / 1_000_000L).coerceAtLeast(1L).toInt()
                s.soTimeout = remainingMs
                val out = s.getOutputStream()
                val inp = s.getInputStream()
                AdbProtocol.writeMessage(
                    out,
                    AdbProtocol.Message(
                        command = AdbProtocol.A_CNXN,
                        arg0 = AdbProtocol.PROTOCOL_VERSION,
                        arg1 = AdbProtocol.CLIENT_MAX_DATA,
                        payload = "host::\u0000".toByteArray(Charsets.US_ASCII),
                    ),
                )
                val msg = AdbProtocol.readMessage(inp, AdbProtocol.CLIENT_MAX_DATA)
                return msg.command == AdbProtocol.A_CNXN ||
                    (msg.command == AdbProtocol.A_AUTH && msg.arg0 == AdbProtocol.AUTH_TYPE_TOKEN)
            } catch (_: Throwable) {
                return false
            } finally {
                try {
                    sock?.close()
                } catch (_: Throwable) {
                }
            }
        }
    }
}
