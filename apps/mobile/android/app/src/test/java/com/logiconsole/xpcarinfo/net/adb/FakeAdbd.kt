package com.logiconsole.xpcarinfo.net.adb

import java.io.BufferedInputStream
import java.io.BufferedOutputStream
import java.io.ByteArrayOutputStream
import java.io.Closeable
import java.io.EOFException
import java.io.IOException
import java.io.InputStream
import java.io.OutputStream
import java.net.InetSocketAddress
import java.net.ServerSocket
import java.net.Socket
import java.net.SocketException
import java.security.PublicKey
import java.security.SecureRandom
import java.util.ArrayDeque
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.CountDownLatch
import javax.crypto.Cipher

enum class FakeAuthMode {
    NONE,
    TRUSTED,
    UNTRUSTED_DELAY,
    UNTRUSTED_TIMEOUT,
    UNTRUSTED_REJECT_TOKEN,
    UNTRUSTED_REJECT_CLOSE,
    PROBE_TOKEN,
    SILENT,
    GARBAGE,
    CLOSE_AFTER_CNXN,
    CNXN_THEN_EOF,
}

data class ShellReply(
    val chunks: List<String> = listOf(""),
    val rawChunks: List<ByteArray> = emptyList(),
    val closeStream: Boolean = true,
    val delayMs: Long = 0L,
    val exitCode: Int = 0,
    val appendExitCodeSentinel: Boolean = true,
    val truncateExitCodeSentinel: Boolean = false,
)

data class SendSpec(val path: String, val mode: Int)

data class SyncFrameRecord(
    val id: String,
    val rawBytes: ByteArray,
    val payload: ByteArray,
)

data class PushRecord(
    val path: String,
    val mode: Int,
    val dataFrameSizes: List<Int>,
    val bytes: ByteArray,
    val doneTimestamp: Int,
    val ok: Boolean,
)

/**
 * 基于真实 `ServerSocket(0)` 的假 adbd，无任何 mock 框架。
 *
 * 服务端 -> 客户端的数据严格按 ADB flow control：每发一个 A_WRTE 都等待客户端
 * A_OKAY 后才发下一帧；不默认抢先 ACK 掩盖双向死锁。
 */
class FakeAdbd(
    private val authMode: FakeAuthMode = FakeAuthMode.NONE,
    private val serverMaxData: Int = AdbProtocol.CLIENT_MAX_DATA,
    private val publicKey: PublicKey? = null,
    private val authDelayMs: Long = 150L,
    private val responseChunkSize: Int = Int.MAX_VALUE,
    private val shellHandler: (String) -> ShellReply = { ShellReply(listOf("")) },
    private val earlyFailAfterDataFrames: Int? = null,
    private val earlyFailMessage: String = "No space left on device",
    private val earlyFailWithoutAck: Boolean = false,
    private val earlyFailCloseAfter: Boolean = true,
    private val failOnDoneMessage: String? = null,
    private val closeStreamWithoutAckAfterDataFrames: Int? = null,
    private val oversizeFrameAfterCnxnBytes: Int? = null,
    private val maxConnections: Int = 1,
    private val authOnSecondConnection: Boolean = false,
    private val secondAuthCnxnLatch: CountDownLatch? = null,
) : Closeable {

    private val random = SecureRandom()
    private val serverSocket = ServerSocket().apply {
        reuseAddress = true
        bind(InetSocketAddress("127.0.0.1", 0))
    }
    val port: Int = serverSocket.localPort

    @Volatile
    private var clientSocket: Socket? = null

    val receivedCommands = CopyOnWriteArrayList<Int>()
    val receivedMessages = CopyOnWriteArrayList<AdbProtocol.Message>()
    val shellCommands = CopyOnWriteArrayList<String>()
    val rawShellCommands = CopyOnWriteArrayList<String>()
    val events = CopyOnWriteArrayList<String>()
    val sendSpecs = CopyOnWriteArrayList<SendSpec>()
    val pushRecords = CopyOnWriteArrayList<PushRecord>()
    val rawSyncFrames = CopyOnWriteArrayList<SyncFrameRecord>()
    val clientWrtePayloadSizes = CopyOnWriteArrayList<Int>()
    val wrteAfterEarlyFailWithoutAck = CopyOnWriteArrayList<Int>()
    val wrteAfterEarlyFailFrames = CopyOnWriteArrayList<ByteArray>()
    private val earlyFailedStreamIds = java.util.Collections.synchronizedSet(HashSet<Int>())
    private val clientClseLatch = CountDownLatch(1)
    private val serverClosedLatch = CountDownLatch(1)
    private val oversizeSentLatch = CountDownLatch(1)

    @Volatile
    var signatureVerified: Boolean = false

    @Volatile
    var signaturePlain: ByteArray? = null

    @Volatile
    var publicKeyPayload: ByteArray? = null

    @Volatile
    var lastToken: ByteArray? = null

    @Volatile
    var clientOkayCount: Int = 0

    @Volatile
    var doneReceivedCount: Int = 0

    @Volatile
    var quitReceivedCount: Int = 0

    @Volatile
    var responseChunksSent: Int = 0

    @Volatile
    var lastError: Throwable? = null

    private val serverThread = Thread({ runServer() }, "fake-adbd-$port").apply {
        isDaemon = true
        start()
    }

    fun awaitDone(timeoutMs: Long = 2_000L): Boolean {
        serverThread.join(timeoutMs)
        return !serverThread.isAlive
    }

    fun awaitClientClose(timeoutMs: Long = 2_000L): Boolean {
        return awaitLatch(clientClseLatch, timeoutMs)
    }

    fun awaitServerClosed(timeoutMs: Long = 2_000L): Boolean {
        return awaitLatch(serverClosedLatch, timeoutMs)
    }

    fun awaitOversizeSent(timeoutMs: Long = 2_000L): Boolean {
        return awaitLatch(oversizeSentLatch, timeoutMs)
    }

    private fun awaitLatch(latch: CountDownLatch, timeoutMs: Long): Boolean {
        return try {
            latch.await(timeoutMs, java.util.concurrent.TimeUnit.MILLISECONDS)
        } catch (_: InterruptedException) {
            Thread.currentThread().interrupt()
            false
        }
    }

    override fun close() {
        try {
            clientSocket?.close()
        } catch (_: Throwable) {
        }
        try {
            serverSocket.close()
        } catch (_: Throwable) {
        }
        serverThread.interrupt()
        try {
            serverThread.join(500L)
        } catch (_: InterruptedException) {
            Thread.currentThread().interrupt()
        }
    }

    private fun runServer() {
        try {
            repeat(maxConnections.coerceAtLeast(1)) { index ->
                val socket = serverSocket.accept()
                clientSocket = socket
                try {
                    handleConnection(socket, index)
                } finally {
                    try {
                        socket.close()
                    } catch (_: Throwable) {
                    }
                }
            }
        } catch (_: EOFException) {
        } catch (_: SocketException) {
        } catch (_: IOException) {
        } catch (_: InterruptedException) {
            // 关闭测试服务端时正常退出。
        } catch (e: Throwable) {
            lastError = e
        } finally {
            try {
                clientSocket?.close()
            } catch (_: Throwable) {
            }
            try {
                serverSocket.close()
            } catch (_: Throwable) {
            }
            serverClosedLatch.countDown()
        }
    }

    private fun handleConnection(socket: Socket, connectionIndex: Int) {
        socket.tcpNoDelay = true
        val input = BufferedInputStream(socket.getInputStream())
        val output = BufferedOutputStream(socket.getOutputStream())

        if (connectionIndex > 0 && authOnSecondConnection) {
            val first = AdbProtocol.readMessage(input)
            record(first)
            if (authHandshake(input, output, trustImmediately = false)) {
                val release = secondAuthCnxnLatch
                if (release != null) {
                    try {
                        if (!release.await(5, java.util.concurrent.TimeUnit.SECONDS)) return
                    } catch (_: InterruptedException) {
                        return
                    }
                }
                sendMessage(
                    output,
                    AdbProtocol.Message(
                        AdbProtocol.A_CNXN,
                        AdbProtocol.PROTOCOL_VERSION,
                        serverMaxData,
                        "device::\u0000".toByteArray(Charsets.US_ASCII),
                    ),
                )
                packetLoop(input, output)
            }
            return
        }

            when (authMode) {
                FakeAuthMode.SILENT -> {
                    val first = AdbProtocol.readMessage(input)
                    record(first)
                    waitUntilClosed(input)
                }
                FakeAuthMode.GARBAGE -> {
                    val first = AdbProtocol.readMessage(input)
                    record(first)
                    output.write("HTTP/1.1 400 Bad Request\r\nContent-Length: 0\r\n\r\n".toByteArray(Charsets.US_ASCII))
                    output.flush()
                    try {
                        Thread.sleep(150L)
                    } catch (_: InterruptedException) {
                    }
                }
                FakeAuthMode.CLOSE_AFTER_CNXN -> {
                    val first = AdbProtocol.readMessage(input)
                    record(first)
                    socket.close()
                }
                FakeAuthMode.CNXN_THEN_EOF -> {
                    val first = AdbProtocol.readMessage(input)
                    record(first)
                    sendMessage(
                        output,
                        AdbProtocol.Message(
                            AdbProtocol.A_CNXN,
                            AdbProtocol.PROTOCOL_VERSION,
                            serverMaxData,
                            "device::\u0000".toByteArray(Charsets.US_ASCII),
                        ),
                    )
                    socket.close()
                }
                FakeAuthMode.NONE -> {
                    val first = AdbProtocol.readMessage(input)
                    record(first)
                    sendMessage(
                        output,
                        AdbProtocol.Message(
                            AdbProtocol.A_CNXN,
                            AdbProtocol.PROTOCOL_VERSION,
                            serverMaxData,
                            "device::\u0000".toByteArray(Charsets.US_ASCII),
                        ),
                    )
                    val oversize = oversizeFrameAfterCnxnBytes
                    if (oversize != null) {
                        sendMessage(
                            output,
                            AdbProtocol.Message(
                                AdbProtocol.A_WRTE,
                                1,
                                1,
                                ByteArray(oversize),
                            ),
                        )
                        oversizeSentLatch.countDown()
                    }
                    packetLoop(input, output)
                }
                FakeAuthMode.PROBE_TOKEN -> {
                    val first = AdbProtocol.readMessage(input)
                    record(first)
                    sendMessage(
                        output,
                        AdbProtocol.Message(
                            AdbProtocol.A_AUTH,
                            AdbProtocol.AUTH_TYPE_TOKEN,
                            0,
                            randomToken(),
                        ),
                    )
                    packetLoop(input, output)
                }
                FakeAuthMode.TRUSTED -> {
                    val first = AdbProtocol.readMessage(input)
                    record(first)
                    if (authHandshake(input, output, trustImmediately = true)) {
                        packetLoop(input, output)
                    }
                }
                FakeAuthMode.UNTRUSTED_DELAY,
                FakeAuthMode.UNTRUSTED_TIMEOUT,
                FakeAuthMode.UNTRUSTED_REJECT_TOKEN,
                FakeAuthMode.UNTRUSTED_REJECT_CLOSE,
                -> {
                    val first = AdbProtocol.readMessage(input)
                    record(first)
                    if (authHandshake(input, output, trustImmediately = false)) {
                        when (authMode) {
                            FakeAuthMode.UNTRUSTED_DELAY -> {
                                try {
                                    Thread.sleep(authDelayMs)
                                } catch (_: InterruptedException) {
                                    return
                                }
                                sendMessage(
                                    output,
                                    AdbProtocol.Message(
                                        AdbProtocol.A_CNXN,
                                        AdbProtocol.PROTOCOL_VERSION,
                                        serverMaxData,
                                        "device::\u0000".toByteArray(Charsets.US_ASCII),
                                    ),
                                )
                                packetLoop(input, output)
                            }
                            FakeAuthMode.UNTRUSTED_TIMEOUT -> waitUntilClosed(input)
                            FakeAuthMode.UNTRUSTED_REJECT_TOKEN -> {
                                sendMessage(
                                    output,
                                    AdbProtocol.Message(
                                        AdbProtocol.A_AUTH,
                                        AdbProtocol.AUTH_TYPE_TOKEN,
                                        0,
                                        randomToken(),
                                    ),
                                )
                                waitUntilClosed(input)
                            }
                            FakeAuthMode.UNTRUSTED_REJECT_CLOSE -> socket.close()
                            else -> Unit
                        }
                    }
                }
            }
    }

    private fun authHandshake(input: InputStream, output: OutputStream, trustImmediately: Boolean): Boolean {
        val token = randomToken()
        lastToken = token
        sendMessage(
            output,
            AdbProtocol.Message(AdbProtocol.A_AUTH, AdbProtocol.AUTH_TYPE_TOKEN, 0, token),
        )
        val signatureMsg = AdbProtocol.readMessage(input)
        record(signatureMsg)
        if (signatureMsg.command != AdbProtocol.A_AUTH || signatureMsg.arg0 != AdbProtocol.AUTH_TYPE_SIGNATURE) {
            lastError = IllegalStateException("Expected AUTH(SIGNATURE), got ${AdbProtocol.commandName(signatureMsg.command)}")
            return false
        }
        val key = publicKey
        if (key != null) {
            signatureVerified = verifySignature(signatureMsg.payload, token, key)
        }
        if (trustImmediately) {
            if (key != null && !signatureVerified) {
                clientSocket?.close()
                return false
            }
            sendMessage(
                output,
                AdbProtocol.Message(
                    AdbProtocol.A_CNXN,
                    AdbProtocol.PROTOCOL_VERSION,
                    serverMaxData,
                    "device::\u0000".toByteArray(Charsets.US_ASCII),
                ),
            )
            return true
        }

        val secondToken = randomToken()
        lastToken = secondToken
        sendMessage(
            output,
            AdbProtocol.Message(AdbProtocol.A_AUTH, AdbProtocol.AUTH_TYPE_TOKEN, 0, secondToken),
        )
        val pubMsg = AdbProtocol.readMessage(input)
        record(pubMsg)
        if (pubMsg.command != AdbProtocol.A_AUTH || pubMsg.arg0 != AdbProtocol.AUTH_TYPE_RSAPUBLICKEY) {
            lastError = IllegalStateException(
                "Expected AUTH(RSAPUBLICKEY), got ${AdbProtocol.commandName(pubMsg.command)}",
            )
            return false
        }
        publicKeyPayload = pubMsg.payload.copyOf()
        return true
    }

    private fun verifySignature(signature: ByteArray, token: ByteArray, key: PublicKey): Boolean {
        return try {
            val cipher = Cipher.getInstance("RSA/ECB/PKCS1Padding")
            cipher.init(Cipher.DECRYPT_MODE, key)
            val plain = cipher.doFinal(signature)
            signaturePlain = plain
            val expected = AdbKeyStore.SHA1_DIGEST_INFO + token
            plain.contentEquals(expected)
        } catch (_: Throwable) {
            signaturePlain = null
            false
        }
    }

    private fun randomToken(): ByteArray {
        val token = ByteArray(20)
        random.nextBytes(token)
        return token
    }

    private fun waitUntilClosed(input: InputStream) {
        try {
            while (input.read() >= 0) {
                // 丢弃，等待客户端关闭连接。
            }
        } catch (_: IOException) {
        }
    }

    private fun record(msg: AdbProtocol.Message) {
        receivedCommands.add(msg.command)
        receivedMessages.add(
            AdbProtocol.Message(msg.command, msg.arg0, msg.arg1, msg.payload.copyOf()),
        )
    }

    private fun sendMessage(output: OutputStream, msg: AdbProtocol.Message) {
        AdbProtocol.writeMessage(output, msg)
    }

    private class ServerStream(
        val clientLocalId: Int,
        val serverLocalId: Int,
        val destination: String,
    ) {
        val syncBuffer = ByteArrayOutputStream()
        var syncData = ByteArrayOutputStream()
        var currentPath: String? = null
        var currentMode: Int = 0
        val dataFrameSizes = mutableListOf<Int>()
        var doneTimestamp: Int = 0
        var closedByServer: Boolean = false
        val outQueue = ArrayDeque<ByteArray>()
        var waitingForOkay: Boolean = false
        var closeAfterQueue: Boolean = false
        var suppressCurrentAck: Boolean = false
        var closeCurrentWithoutAck: Boolean = false
        var earlyFailTriggered: Boolean = false
    }

    private var nextServerStreamId = 100
    private val streams = HashMap<Int, ServerStream>()

    private fun packetLoop(input: InputStream, output: OutputStream) {
        while (true) {
            val msg = try {
                AdbProtocol.readMessage(input, AdbProtocol.MAX_PAYLOAD_LENGTH)
            } catch (_: EOFException) {
                return
            } catch (_: SocketException) {
                return
            } catch (_: IOException) {
                return
            } catch (e: Throwable) {
                lastError = e
                return
            }
            record(msg)
            when (msg.command) {
                AdbProtocol.A_OPEN -> handleOpen(msg, output)
                AdbProtocol.A_WRTE -> handleClientWrite(msg, output)
                AdbProtocol.A_OKAY -> {
                    clientOkayCount++
                    val stream = streams[msg.arg1]
                    if (stream != null && stream.waitingForOkay) {
                        stream.waitingForOkay = false
                        pump(stream, output)
                    }
                }
                AdbProtocol.A_CLSE -> handleClientClose(msg)
                else -> Unit
            }
        }
    }

    private fun handleOpen(msg: AdbProtocol.Message, output: OutputStream) {
        val destination = String(msg.payload, Charsets.UTF_8).trimEnd('\u0000')
        val clientLocalId = msg.arg0
        val serverLocalId = nextServerStreamId++
        val stream = ServerStream(clientLocalId, serverLocalId, destination)
        streams[serverLocalId] = stream
        sendMessage(
            output,
            AdbProtocol.Message(AdbProtocol.A_OKAY, serverLocalId, clientLocalId),
        )
        when {
            destination == "sync:" -> Unit
            destination.startsWith("shell:") -> {
                val rawCommand = destination.removePrefix("shell:")
                val command = logicalShellCommand(rawCommand)
                rawShellCommands.add(rawCommand)
                shellCommands.add(command)
                events.add("SHELL:$command")
                val reply = shellHandler(rawCommand)
                if (reply.delayMs > 0L) {
                    try {
                        Thread.sleep(reply.delayMs)
                    } catch (_: InterruptedException) {
                        return
                    }
                }
                val byteChunks = if (reply.rawChunks.isNotEmpty()) {
                    reply.rawChunks
                } else {
                    reply.chunks.map { it.toByteArray(Charsets.UTF_8) }
                }
                for (chunk in byteChunks) {
                    if (chunk.isNotEmpty()) stream.outQueue.addLast(chunk.copyOf())
                }
                val sentinel = extractSentinelName(rawCommand)
                if (sentinel != null && reply.appendExitCodeSentinel) {
                    val sentinelChunk = if (reply.truncateExitCodeSentinel) {
                        "\n$sentinel=".toByteArray(Charsets.US_ASCII)
                    } else {
                        "\n$sentinel=${reply.exitCode}\n".toByteArray(Charsets.US_ASCII)
                    }
                    stream.outQueue.addLast(sentinelChunk)
                }
                stream.closeAfterQueue = reply.closeStream
                pump(stream, output)
            }
            else -> {
                sendMessage(
                    output,
                    AdbProtocol.Message(AdbProtocol.A_CLSE, serverLocalId, clientLocalId),
                )
                stream.closedByServer = true
                streams.remove(serverLocalId)
            }
        }
    }

    private fun handleClientWrite(msg: AdbProtocol.Message, output: OutputStream) {
        val serverLocalId = msg.arg1
        val stream = streams[serverLocalId]
        if (stream == null) {
            if (earlyFailedStreamIds.contains(serverLocalId)) {
                wrteAfterEarlyFailFrames.add(msg.payload.copyOf())
                if (earlyFailWithoutAck) wrteAfterEarlyFailWithoutAck.add(msg.payload.size)
            }
            return
        }
        if (stream.closedByServer) return
        if (stream.earlyFailTriggered) {
            // 两种时序（无 ACK / ACK 已消费）都要完整保留真实收到的 WRTE。
            wrteAfterEarlyFailFrames.add(msg.payload.copyOf())
            if (earlyFailWithoutAck) wrteAfterEarlyFailWithoutAck.add(msg.payload.size)
            return
        }
        clientWrtePayloadSizes.add(msg.payload.size)
        if (stream.destination == "sync:") {
            stream.syncBuffer.write(msg.payload)
            processSyncBuffer(stream, output)
        }
        if (stream.closeCurrentWithoutAck) {
            sendMessage(
                output,
                AdbProtocol.Message(
                    AdbProtocol.A_CLSE,
                    stream.serverLocalId,
                    stream.clientLocalId,
                ),
            )
            stream.closedByServer = true
            streams.remove(serverLocalId)
            return
        }
        if (!stream.suppressCurrentAck) {
            sendMessage(
                output,
                AdbProtocol.Message(
                    AdbProtocol.A_OKAY,
                    stream.serverLocalId,
                    stream.clientLocalId,
                ),
            )
        }
        stream.suppressCurrentAck = false
        pump(stream, output)
    }

    private fun pump(stream: ServerStream, output: OutputStream) {
        if (stream.closedByServer || stream.waitingForOkay) return
        val chunk = stream.outQueue.pollFirst()
        if (chunk != null) {
            sendMessage(
                output,
                AdbProtocol.Message(
                    AdbProtocol.A_WRTE,
                    stream.serverLocalId,
                    stream.clientLocalId,
                    chunk,
                ),
            )
            stream.waitingForOkay = true
            responseChunksSent++
            return
        }
        if (stream.closeAfterQueue) {
            sendMessage(
                output,
                AdbProtocol.Message(
                    AdbProtocol.A_CLSE,
                    stream.serverLocalId,
                    stream.clientLocalId,
                ),
            )
            stream.closedByServer = true
            streams.remove(stream.serverLocalId)
        }
    }

    private fun processSyncBuffer(stream: ServerStream, output: OutputStream) {
        while (!stream.closedByServer && !stream.earlyFailTriggered) {
            val bytes = stream.syncBuffer.toByteArray()
            if (bytes.size < 8) return
            val id = String(bytes, 0, 4, Charsets.US_ASCII)
            if (id == "DONE") {
                val raw = bytes.copyOfRange(0, 8)
                val remaining = bytes.copyOfRange(8, bytes.size)
                stream.syncBuffer.reset()
                stream.syncBuffer.write(remaining)
                rawSyncFrames.add(SyncFrameRecord("DONE", raw, ByteArray(0)))
                handleDoneFrame(stream, readUInt32LE(raw, 4).toInt())
                continue
            }
            val lengthLong = readUInt32LE(bytes, 4)
            if (lengthLong > 1024L * 1024L) {
                lastError = IllegalStateException("Invalid sync frame length $lengthLong")
                return
            }
            val length = lengthLong.toInt()
            if (bytes.size < 8 + length) return
            val raw = bytes.copyOfRange(0, 8 + length)
            val payload = bytes.copyOfRange(8, 8 + length)
            val remaining = bytes.copyOfRange(8 + length, bytes.size)
            stream.syncBuffer.reset()
            stream.syncBuffer.write(remaining)
            rawSyncFrames.add(SyncFrameRecord(id, raw, payload))
            handleSyncFrame(stream, id, payload)
        }
    }

    private fun handleSyncFrame(stream: ServerStream, id: String, payload: ByteArray) {
        when (id) {
            "SEND" -> {
                val spec = String(payload, Charsets.UTF_8)
                val comma = spec.lastIndexOf(',')
                val path = if (comma >= 0) spec.substring(0, comma) else spec
                val mode = if (comma >= 0) spec.substring(comma + 1).toIntOrNull() ?: -1 else -1
                sendSpecs.add(SendSpec(path, mode))
                events.add("PUSH:$path")
                stream.currentPath = path
                stream.currentMode = mode
                stream.syncData = ByteArrayOutputStream()
                stream.dataFrameSizes.clear()
            }
            "DATA" -> {
                stream.syncData.write(payload)
                stream.dataFrameSizes.add(payload.size)
                val closeThreshold = closeStreamWithoutAckAfterDataFrames
                if (closeThreshold != null && stream.dataFrameSizes.size >= closeThreshold) {
                    stream.closeCurrentWithoutAck = true
                    return
                }
                val failThreshold = earlyFailAfterDataFrames
                if (failThreshold != null && stream.dataFrameSizes.size >= failThreshold) {
                    stream.earlyFailTriggered = true
                    earlyFailedStreamIds.add(stream.serverLocalId)
                    enqueueFrameChunked(stream, "FAIL", earlyFailMessage.toByteArray(Charsets.UTF_8))
                    stream.closeAfterQueue = earlyFailCloseAfter
                    if (earlyFailWithoutAck) stream.suppressCurrentAck = true
                }
            }
            "DONE" -> {
                handleDoneFrame(stream, if (payload.size >= 4) readUInt32LE(payload, 0).toInt() else 0)
            }
            "QUIT" -> {
                quitReceivedCount++
                stream.closedByServer = true
            }
        }
    }

    private fun handleDoneFrame(stream: ServerStream, mtime: Int) {
        stream.doneTimestamp = mtime
        doneReceivedCount++
        pushRecords.add(
            PushRecord(
                path = stream.currentPath.orEmpty(),
                mode = stream.currentMode,
                dataFrameSizes = stream.dataFrameSizes.toList(),
                bytes = stream.syncData.toByteArray(),
                doneTimestamp = mtime,
                ok = failOnDoneMessage == null,
            ),
        )
        val failMessage = failOnDoneMessage
        if (failMessage != null) {
            enqueueFrameChunked(stream, "FAIL", failMessage.toByteArray(Charsets.UTF_8))
        } else {
            enqueueFrameChunked(stream, "OKAY", ByteArray(0))
        }
    }

    private fun enqueueFrameChunked(stream: ServerStream, id: String, payload: ByteArray) {
        val frame = ByteArray(8 + payload.size)
        for (i in id.indices) {
            frame[i] = id[i].code.toByte()
        }
        putIntLE(frame, 4, payload.size)
        if (payload.isNotEmpty()) {
            System.arraycopy(payload, 0, frame, 8, payload.size)
        }
        val chunkSize = if (responseChunkSize <= 0) frame.size else minOf(responseChunkSize, frame.size)
        var offset = 0
        while (offset < frame.size) {
            val n = minOf(chunkSize, frame.size - offset)
            stream.outQueue.addLast(frame.copyOfRange(offset, offset + n))
            offset += n
        }
    }

    private fun handleClientClose(msg: AdbProtocol.Message) {
        streams.remove(msg.arg1)
        clientClseLatch.countDown()
    }

    private fun logicalShellCommand(raw: String): String {
        val sentinelLine = raw.indexOf("\n__xp_rc=")
        return if (sentinelLine >= 0) raw.substring(0, sentinelLine) else raw
    }

    private fun extractSentinelName(raw: String): String? {
        return Regex("__XP_RC_[0-9a-f]{12}__").find(raw)?.value
    }

    private fun putIntLE(dst: ByteArray, offset: Int, value: Int) {
        dst[offset] = (value and 0xff).toByte()
        dst[offset + 1] = ((value ushr 8) and 0xff).toByte()
        dst[offset + 2] = ((value ushr 16) and 0xff).toByte()
        dst[offset + 3] = ((value ushr 24) and 0xff).toByte()
    }

    private fun readUInt32LE(src: ByteArray, offset: Int): Long {
        return (src[offset].toLong() and 0xffL) or
            ((src[offset + 1].toLong() and 0xffL) shl 8) or
            ((src[offset + 2].toLong() and 0xffL) shl 16) or
            ((src[offset + 3].toLong() and 0xffL) shl 24)
    }
}
