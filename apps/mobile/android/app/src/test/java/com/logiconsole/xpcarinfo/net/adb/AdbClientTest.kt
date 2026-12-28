package com.logiconsole.xpcarinfo.net.adb

import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import java.io.ByteArrayInputStream
import java.io.File
import java.net.ServerSocket
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicReference

class AdbClientTest {

    @get:Rule
    val tempFolder = TemporaryFolder()

    @Test
    fun protocolHeaderRoundTripChecksumAndValidation() {
        val payload = byteArrayOf(1, 2, 0xff.toByte(), 0x80.toByte())
        assertEquals(386, AdbProtocol.checksum(payload))

        val message = AdbProtocol.Message(AdbProtocol.A_WRTE, 7, 9, payload)
        val encoded = AdbProtocol.encodeMessage(message)
        assertEquals(AdbProtocol.HEADER_SIZE + payload.size, encoded.size)

        val header = AdbProtocol.decodeHeader(encoded.copyOfRange(0, AdbProtocol.HEADER_SIZE))
        assertEquals(AdbProtocol.A_WRTE, header.command)
        assertEquals(7, header.arg0)
        assertEquals(9, header.arg1)
        assertEquals(4, header.dataLength)
        assertEquals(386, header.dataCrc32)
        assertEquals(AdbProtocol.A_WRTE xor -1, header.magic)

        val decoded = AdbProtocol.decodeMessage(
            header,
            encoded.copyOfRange(AdbProtocol.HEADER_SIZE, encoded.size),
        )
        assertEquals(AdbProtocol.A_WRTE, decoded.command)
        assertEquals(7, decoded.arg0)
        assertEquals(9, decoded.arg1)
        assertArrayEquals(payload, decoded.payload)

        expectException {
            AdbProtocol.decodeHeader(
                AdbProtocol.encodeHeader(AdbProtocol.A_WRTE, 0, 0, 0, 0, magic = 0x12345678),
            )
        }
        expectException { AdbProtocol.decodeHeader(ByteArray(23)) }
        expectException {
            AdbProtocol.decodeHeader(AdbProtocol.encodeHeader(AdbProtocol.A_WRTE, 0, 0, -1, 0))
        }
        expectException {
            val badCrcHeader = AdbProtocol.decodeHeader(
                AdbProtocol.encodeHeader(AdbProtocol.A_WRTE, 0, 0, payload.size, 9999),
            )
            AdbProtocol.decodeMessage(badCrcHeader, payload)
        }
        expectException {
            val headerWithPayload = AdbProtocol.encodeHeader(
                AdbProtocol.A_WRTE,
                0,
                0,
                4,
                AdbProtocol.checksum(payload),
            )
            AdbProtocol.readMessage(ByteArrayInputStream(headerWithPayload + byteArrayOf(1, 2)))
        }
    }

    @Test
    fun connectsWithoutAuthAndNegotiatesMaxData() {
        val server = FakeAdbd(serverMaxData = 128 * 1024)
        val states = ArrayList<AdbConnectionState>()
        val client = AdbClient(
            host = "127.0.0.1",
            port = server.port,
            connectTimeoutMs = 2_000,
            onState = { states.add(it) },
        )
        try {
            client.connect()
            assertTrue(client.isConnected)
            assertEquals(128 * 1024, client.negotiatedMaxData)
            assertEquals(AdbConnectionState.Connecting, states.first())
            assertTrue(states.contains(AdbConnectionState.Connected))
            val first = server.receivedMessages.first()
            assertEquals(AdbProtocol.A_CNXN, first.command)
            assertEquals(AdbProtocol.PROTOCOL_VERSION, first.arg0)
            assertEquals(AdbProtocol.CLIENT_MAX_DATA, first.arg1)
            assertArrayEquals("host::\u0000".toByteArray(Charsets.US_ASCII), first.payload)
        } finally {
            client.close()
            server.close()
        }

        val largeServer = FakeAdbd(serverMaxData = 512 * 1024)
        val client2 = AdbClient("127.0.0.1", largeServer.port, connectTimeoutMs = 2_000)
        try {
            client2.connect()
            assertEquals(
                "客户端应取 min(CLIENT_MAX_DATA, serverMaxData)",
                AdbProtocol.CLIENT_MAX_DATA,
                client2.negotiatedMaxData,
            )
        } finally {
            client2.close()
            largeServer.close()
        }
    }

    @Test
    fun trustedKeyAuthSignsTokenAndConnects() {
        val keyStore = AdbKeyStore(File(tempFolder.root, "trusted")).loadOrCreate()
        val server = FakeAdbd(
            authMode = FakeAuthMode.TRUSTED,
            publicKey = keyStore.publicKey(),
        )
        val states = ArrayList<AdbConnectionState>()
        val client = AdbClient(
            host = "127.0.0.1",
            port = server.port,
            keyStore = keyStore,
            connectTimeoutMs = 2_000,
            authTimeoutMs = 3_000,
            onState = { states.add(it) },
        )
        try {
            client.connect()
            assertTrue("服务端应成功验证客户端签名", server.signatureVerified)
            val token = server.lastToken
            assertNotNull(token)
            val plain = server.signaturePlain
            assertNotNull(plain)
            assertArrayEquals(AdbKeyStore.SHA1_DIGEST_INFO + token!!, plain!!)
            assertEquals(
                listOf(AdbProtocol.A_CNXN, AdbProtocol.A_AUTH),
                server.receivedCommands.toList(),
            )
            assertTrue(states.contains(AdbConnectionState.Authenticating))
            assertTrue(states.contains(AdbConnectionState.Connected))
            assertFalse(
                "已信任密钥不应发送 RSAPUBLICKEY",
                server.receivedMessages.any {
                    it.command == AdbProtocol.A_AUTH && it.arg0 == AdbProtocol.AUTH_TYPE_RSAPUBLICKEY
                },
            )
        } finally {
            client.close()
            server.close()
        }
    }

    @Test
    fun untrustedDeviceRequiresPublicKeyAndWaitsForAuthorization() {
        val keyStore = AdbKeyStore(File(tempFolder.root, "untrusted")).loadOrCreate()
        val server = FakeAdbd(
            authMode = FakeAuthMode.UNTRUSTED_DELAY,
            publicKey = keyStore.publicKey(),
            authDelayMs = 120L,
        )
        val states = ArrayList<AdbConnectionState>()
        val client = AdbClient(
            host = "127.0.0.1",
            port = server.port,
            keyStore = keyStore,
            connectTimeoutMs = 2_000,
            authTimeoutMs = 5_000,
            onState = { states.add(it) },
        )
        try {
            client.connect()
            assertTrue("客户端签名本身应正确", server.signatureVerified)
            val sentPayload = server.publicKeyPayload
            assertNotNull(sentPayload)
            assertArrayEquals(keyStore.publicKeyPayload(), sentPayload)
            assertEquals(0, sentPayload!!.last().toInt())
            assertTrue(sentPayload.size > 500)
            assertTrue(states.contains(AdbConnectionState.Authenticating))
            assertTrue(states.contains(AdbConnectionState.WaitingForDeviceAuth))
            val authIndex = states.indexOf(AdbConnectionState.Authenticating)
            val waitingIndex = states.indexOf(AdbConnectionState.WaitingForDeviceAuth)
            val connectedIndex = states.indexOf(AdbConnectionState.Connected)
            assertTrue(authIndex >= 0 && waitingIndex > authIndex && connectedIndex > waitingIndex)
        } finally {
            client.close()
            server.close()
        }
    }

    @Test
    fun authorizationTimeoutFailsWithAuthTimeout() {
        val keyStore = AdbKeyStore(File(tempFolder.root, "timeout")).loadOrCreate()
        val server = FakeAdbd(
            authMode = FakeAuthMode.UNTRUSTED_TIMEOUT,
            publicKey = keyStore.publicKey(),
        )
        val client = AdbClient(
            host = "127.0.0.1",
            port = server.port,
            keyStore = keyStore,
            connectTimeoutMs = 1_000,
            authTimeoutMs = 250,
        )
        try {
            val error = expectAdbError(AdbErrorCode.AUTH_TIMEOUT) { client.connect() }
            assertTrue(error.message.contains("超时"))
        } finally {
            client.close()
            server.close()
        }
    }

    @Test
    fun closeDuringAuthorizationYieldsCancelled() {
        val keyStore = AdbKeyStore(File(tempFolder.root, "close-auth")).loadOrCreate()
        val server = FakeAdbd(
            authMode = FakeAuthMode.UNTRUSTED_TIMEOUT,
            publicKey = keyStore.publicKey(),
        )
        val waiting = CountDownLatch(1)
        val client = AdbClient(
            host = "127.0.0.1",
            port = server.port,
            keyStore = keyStore,
            connectTimeoutMs = 1_000,
            authTimeoutMs = 10_000,
            onState = {
                if (it == AdbConnectionState.WaitingForDeviceAuth) waiting.countDown()
            },
        )
        val errorRef = AtomicReference<Throwable?>()
        val thread = Thread {
            try {
                client.connect()
            } catch (t: Throwable) {
                errorRef.set(t)
            }
        }
        try {
            thread.start()
            assertTrue("应进入等待授权状态", waiting.await(2, TimeUnit.SECONDS))
            client.close()
            thread.join(2_000)
            assertFalse(thread.isAlive)
            val error = errorRef.get()
            assertTrue("应抛出 AdbException，实际: $error", error is AdbException)
            assertEquals(AdbErrorCode.CANCELLED, (error as AdbException).errorCode)
        } finally {
            client.close()
            server.close()
        }
    }

    @Test
    fun isCancelledDuringAuthorizationYieldsCancelled() {
        val keyStore = AdbKeyStore(File(tempFolder.root, "cancel-auth")).loadOrCreate()
        val server = FakeAdbd(
            authMode = FakeAuthMode.UNTRUSTED_TIMEOUT,
            publicKey = keyStore.publicKey(),
        )
        val cancel = AtomicBoolean(false)
        val waiting = CountDownLatch(1)
        val client = AdbClient(
            host = "127.0.0.1",
            port = server.port,
            keyStore = keyStore,
            connectTimeoutMs = 1_000,
            authTimeoutMs = 10_000,
            onState = {
                if (it == AdbConnectionState.WaitingForDeviceAuth) waiting.countDown()
            },
            isCancelled = { cancel.get() },
        )
        val errorRef = AtomicReference<Throwable?>()
        val thread = Thread {
            try {
                client.connect()
            } catch (t: Throwable) {
                errorRef.set(t)
            }
        }
        try {
            thread.start()
            assertTrue(waiting.await(2, TimeUnit.SECONDS))
            cancel.set(true)
            thread.join(2_000)
            assertFalse(thread.isAlive)
            val error = errorRef.get()
            assertTrue("应抛出 AdbException，实际: $error", error is AdbException)
            assertEquals(AdbErrorCode.CANCELLED, (error as AdbException).errorCode)
        } finally {
            client.close()
            server.close()
        }
    }

    @Test
    fun authorizationRejectionYieldsAuthRejected() {
        val keyStore = AdbKeyStore(File(tempFolder.root, "reject")).loadOrCreate()
        val tokenRejectServer = FakeAdbd(
            authMode = FakeAuthMode.UNTRUSTED_REJECT_TOKEN,
            publicKey = keyStore.publicKey(),
        )
        val client1 = AdbClient(
            host = "127.0.0.1",
            port = tokenRejectServer.port,
            keyStore = keyStore,
            connectTimeoutMs = 1_000,
            authTimeoutMs = 3_000,
        )
        try {
            expectAdbError(AdbErrorCode.AUTH_REJECTED) { client1.connect() }
        } finally {
            client1.close()
            tokenRejectServer.close()
        }

        val closeRejectServer = FakeAdbd(
            authMode = FakeAuthMode.UNTRUSTED_REJECT_CLOSE,
            publicKey = keyStore.publicKey(),
        )
        val client2 = AdbClient(
            host = "127.0.0.1",
            port = closeRejectServer.port,
            keyStore = keyStore,
            connectTimeoutMs = 1_000,
            authTimeoutMs = 3_000,
        )
        try {
            expectAdbError(AdbErrorCode.AUTH_REJECTED) { client2.connect() }
        } finally {
            client2.close()
            closeRejectServer.close()
        }
    }

    @Test
    fun probeCnxnOnlyNeverSendsAuthPackets() {
        val openServer = FakeAdbd(authMode = FakeAuthMode.NONE)
        try {
            assertTrue(AdbClient.probeCnxnOnly("127.0.0.1", openServer.port, 1_000))
            assertTrue(openServer.awaitDone(1_000))
            assertEquals(listOf(AdbProtocol.A_CNXN), openServer.receivedCommands.toList())
            assertFalse(openServer.receivedCommands.contains(AdbProtocol.A_AUTH))
        } finally {
            openServer.close()
        }

        val secureServer = FakeAdbd(authMode = FakeAuthMode.PROBE_TOKEN)
        try {
            assertTrue(AdbClient.probeCnxnOnly("127.0.0.1", secureServer.port, 1_000))
            assertTrue(secureServer.awaitDone(1_000))
            assertEquals(listOf(AdbProtocol.A_CNXN), secureServer.receivedCommands.toList())
            assertFalse(
                "probe 绝不能发送任何 A_AUTH（包括 SIGNATURE/RSAPUBLICKEY）",
                secureServer.receivedCommands.contains(AdbProtocol.A_AUTH),
            )
        } finally {
            secureServer.close()
        }
    }

    @Test
    fun probeCnxnOnlyReturnsFalseOnClosedPortGarbageAndTimeout() {
        val temp = ServerSocket(0)
        val closedPort = temp.localPort
        temp.close()
        assertFalse(AdbClient.probeCnxnOnly("127.0.0.1", closedPort, 300))

        val garbageServer = FakeAdbd(authMode = FakeAuthMode.GARBAGE)
        try {
            assertFalse(AdbClient.probeCnxnOnly("127.0.0.1", garbageServer.port, 500))
        } finally {
            garbageServer.close()
        }

        val silentServer = FakeAdbd(authMode = FakeAuthMode.SILENT)
        try {
            val start = System.nanoTime()
            assertFalse(AdbClient.probeCnxnOnly("127.0.0.1", silentServer.port, 250))
            val elapsedMs = (System.nanoTime() - start) / 1_000_000L
            assertTrue("probe 应按 timeoutMs 结束，实际 ${elapsedMs}ms", elapsedMs < 2_000L)
        } finally {
            silentServer.close()
        }
    }

    @Test
    fun shellReadsOutputAcrossMultipleWrtePackets() {
        val server = FakeAdbd(
            shellHandler = {
                ShellReply(
                    chunks = listOf("line1\n", "line2\n", "中文输出"),
                    closeStream = true,
                )
            },
        )
        val client = AdbClient("127.0.0.1", server.port, connectTimeoutMs = 1_000)
        try {
            client.connect()
            val result = client.shell("echo hello", timeoutMs = 3_000)
            assertEquals("line1\nline2\n中文输出", result.output)
            assertEquals(null, result.exitCode)
            assertEquals(listOf("echo hello"), server.shellCommands.toList())
            client.close()
            server.awaitDone(1_000)
            assertTrue("应对每个收到的 WRTE 回 OKAY，实际 ${server.clientOkayCount}", server.clientOkayCount >= 3)
        } finally {
            client.close()
            server.close()
        }
    }

    @Test
    fun shellTimeoutThrows() {
        val server = FakeAdbd(
            shellHandler = { ShellReply(chunks = listOf("partial"), closeStream = false) },
        )
        val client = AdbClient("127.0.0.1", server.port, connectTimeoutMs = 1_000)
        try {
            client.connect()
            val error = expectException {
                client.shell("sleep 100", timeoutMs = 250)
            }
            assertTrue("shell 超时应抛 AdbException，实际: $error", error is AdbException)
            assertTrue((error as AdbException).errorCode != AdbErrorCode.CANCELLED)
        } finally {
            client.close()
            server.close()
        }
    }

    @Test
    fun shellCancellationYieldsCancelled() {
        val shellStarted = CountDownLatch(1)
        val server = FakeAdbd(
            shellHandler = {
                shellStarted.countDown()
                ShellReply(chunks = listOf("partial"), closeStream = false)
            },
        )
        val cancel = AtomicBoolean(false)
        val client = AdbClient(
            host = "127.0.0.1",
            port = server.port,
            connectTimeoutMs = 1_000,
            isCancelled = { cancel.get() },
        )
        val errorRef = AtomicReference<Throwable?>()
        val thread = Thread {
            try {
                client.connect()
                client.shell("sleep 100", timeoutMs = 10_000)
            } catch (t: Throwable) {
                errorRef.set(t)
            }
        }
        try {
            thread.start()
            assertTrue("shell 应已开始", shellStarted.await(2, TimeUnit.SECONDS))
            cancel.set(true)
            thread.join(2_000)
            assertFalse(thread.isAlive)
            val error = errorRef.get()
            assertTrue("应抛出 AdbException，实际: $error", error is AdbException)
            assertEquals(AdbErrorCode.CANCELLED, (error as AdbException).errorCode)
        } finally {
            client.close()
            server.close()
        }
    }

    @Test
    fun shellReassemblesUtf8CharacterSplitAcrossWrteBoundary() {
        val bytes = "中文输出".toByteArray(Charsets.UTF_8)
        val server = FakeAdbd(
            shellHandler = {
                ShellReply(
                    rawChunks = listOf(bytes.copyOfRange(0, 2), bytes.copyOfRange(2, bytes.size)),
                    closeStream = true,
                )
            },
        )
        val client = AdbClient("127.0.0.1", server.port, connectTimeoutMs = 1_000)
        try {
            client.connect()
            val result = client.shell("echo utf8", timeoutMs = 3_000)
            assertEquals("中文输出", result.output)
        } finally {
            client.close()
            server.close()
        }
    }

    @Test
    fun closeDuringConnectingCallbackYieldsCancelledAndNeverConnected() {
        val server = FakeAdbd(authMode = FakeAuthMode.SILENT)
        val clientRef = AtomicReference<AdbClient?>()
        val callbackRan = AtomicBoolean(false)
        val client = AdbClient(
            host = "127.0.0.1",
            port = server.port,
            connectTimeoutMs = 1_000,
            onState = {
                if (it == AdbConnectionState.Connecting) {
                    callbackRan.set(true)
                    clientRef.get()?.close()
                }
            },
        )
        clientRef.set(client)
        try {
            expectAdbError(AdbErrorCode.CANCELLED) { client.connect() }
            assertTrue("Connecting 回调应已执行", callbackRan.get())
            assertFalse("取消后绝不能再进入 Connected", client.isConnected)
        } finally {
            client.close()
            server.close()
        }
    }

    @Test
    fun readerEofMarksDisconnectedAndSubsequentOperationsFail() {
        val server = FakeAdbd(authMode = FakeAuthMode.NONE)
        val closed = CountDownLatch(1)
        val client = AdbClient(
            host = "127.0.0.1",
            port = server.port,
            connectTimeoutMs = 1_000,
            readTimeoutMs = 500,
            onState = { if (it == AdbConnectionState.Closed) closed.countDown() },
        )
        try {
            client.connect()
            assertTrue(client.isConnected)
            server.close()
            assertTrue("EOF 后必须发布 Closed", closed.await(2, TimeUnit.SECONDS))
            assertFalse("EOF 后 isConnected 必须为 false", client.isConnected)
            expectAdbError(AdbErrorCode.NETWORK_LOST) { client.shell("echo after-eof") }
        } finally {
            client.close()
        }
    }

    @Test
    fun shellOutputIsBoundedAndPreservesTailSentinel() {
        val total = 3 * 1024 * 1024
        val data = ByteArray(total) { 'A'.code.toByte() }
        val tail = "\nTHE-END\n".toByteArray(Charsets.US_ASCII)
        System.arraycopy(tail, 0, data, total - tail.size, tail.size)
        val chunks = ArrayList<ByteArray>()
        var offset = 0
        while (offset < data.size) {
            val n = minOf(64 * 1024, data.size - offset)
            chunks.add(data.copyOfRange(offset, offset + n))
            offset += n
        }
        val server = FakeAdbd(
            serverMaxData = 64 * 1024,
            shellHandler = { ShellReply(rawChunks = chunks, closeStream = true) },
        )
        val client = AdbClient("127.0.0.1", server.port, connectTimeoutMs = 1_000, readTimeoutMs = 10_000)
        try {
            client.connect()
            val result = client.shell("cat huge", timeoutMs = 10_000, captureExitCode = true)
            assertEquals("末尾退出码哨兵即使截断也必须保留", 0, result.exitCode)
            assertTrue("超 2MiB 输出必须标记截断", result.output.contains("<truncated>"))
            assertTrue("截断必须保留末尾诊断信息", result.output.trimEnd().endsWith("THE-END"))
            assertTrue(
                "输出应被限制在约 2MiB: ${result.output.length}",
                result.output.length <= 2 * 1024 * 1024 + 128,
            )
        } finally {
            client.close()
            server.close()
        }
    }

    @Test
    fun cnxnFollowedByEofDoesNotPublishConnected() {
        val server = FakeAdbd(authMode = FakeAuthMode.CNXN_THEN_EOF)
        val states = ArrayList<AdbConnectionState>()
        val client = AdbClient(
            host = "127.0.0.1",
            port = server.port,
            connectTimeoutMs = 1_000,
            onState = { states.add(it) },
        )
        val errorRef = AtomicReference<Throwable?>()
        val thread = Thread {
            try {
                client.connect()
            } catch (t: Throwable) {
                errorRef.set(t)
            }
        }
        try {
            thread.start()
            assertTrue("服务端必须先发送 CNXN 并关闭", server.awaitServerClosed(2_000))
            thread.join(2_000)
            assertFalse("CNXN+EOF 连接线程必须结束", thread.isAlive)
            val error = errorRef.get()
            assertTrue("应抛出 AdbException，实际: $error", error is AdbException)
            assertEquals(AdbErrorCode.NETWORK_LOST, (error as AdbException).errorCode)
            assertFalse("CNXN 后立即 EOF 不得最终 Connected: $states", client.isConnected)
            assertFalse("状态机不得发布假 Connected: $states", states.contains(AdbConnectionState.Connected))
        } finally {
            client.close()
            server.close()
        }
    }

    @Test
    fun oversizedFirstPacketAfterSmallCnxnMaxDataIsRejected() {
        val server = FakeAdbd(
            serverMaxData = 4096,
            oversizeFrameAfterCnxnBytes = 4097,
        )
        val client = AdbClient("127.0.0.1", server.port, connectTimeoutMs = 1_000, readTimeoutMs = 500)
        val errorRef = AtomicReference<Throwable?>()
        val thread = Thread {
            try {
                client.connect()
            } catch (t: Throwable) {
                errorRef.set(t)
            }
        }
        try {
            thread.start()
            assertTrue("服务端必须先发送超限帧", server.awaitOversizeSent(2_000))
            thread.join(2_000)
            assertFalse("超限首包连接线程必须结束", thread.isAlive)
            val error = errorRef.get()
            assertTrue("超限应抛出 AdbException，实际: $error", error is AdbException)
            assertEquals(AdbErrorCode.UNKNOWN, (error as AdbException).errorCode)
            assertFalse("协商 4096 后首包 4097 必须被拒收断开", client.isConnected)
            expectAdbError(AdbErrorCode.UNKNOWN) { client.shell("echo oversized") }
        } finally {
            client.close()
            server.close()
        }
    }

    @Test
    fun connectionRefusedTimeoutAndNetworkLostMapToExpectedCodes() {
        val temp = ServerSocket(0)
        val closedPort = temp.localPort
        temp.close()
        val refusedClient = AdbClient("127.0.0.1", closedPort, connectTimeoutMs = 500)
        try {
            expectAdbError(AdbErrorCode.CONNECT_REFUSED) { refusedClient.connect() }
        } finally {
            refusedClient.close()
        }

        val silentServer = FakeAdbd(authMode = FakeAuthMode.SILENT)
        val timeoutClient = AdbClient("127.0.0.1", silentServer.port, connectTimeoutMs = 250)
        try {
            expectAdbError(AdbErrorCode.CONNECT_TIMEOUT) { timeoutClient.connect() }
        } finally {
            timeoutClient.close()
            silentServer.close()
        }

        val dropServer = FakeAdbd(authMode = FakeAuthMode.CLOSE_AFTER_CNXN)
        val dropClient = AdbClient("127.0.0.1", dropServer.port, connectTimeoutMs = 1_000)
        try {
            expectAdbError(AdbErrorCode.NETWORK_LOST) { dropClient.connect() }
        } finally {
            dropClient.close()
            dropServer.close()
        }
    }

    @Test
    fun crlfSentinelWithEmptyOutputLeavesNoCarriageReturn() {
        val server = FakeAdbd(
            shellHandler = { raw ->
                val sentinel = Regex("__XP_RC_[0-9a-f]{12}__").find(raw)!!.value
                ShellReply(
                    rawChunks = listOf("\r\n$sentinel=0\r\n".toByteArray(Charsets.US_ASCII)),
                    closeStream = true,
                    appendExitCodeSentinel = false,
                )
            },
        )
        val client = AdbClient("127.0.0.1", server.port, connectTimeoutMs = 1_000)
        try {
            client.connect()
            val result = client.shell("true", captureExitCode = true)
            assertEquals(0, result.exitCode)
            assertEquals("空输出不得残留 CR/LF", "", result.output)
        } finally {
            client.close()
            server.close()
        }
    }

    @Test
    fun onStateClosedCallbackCanSynchronouslyReconnectWithReauthWithoutDeadlock() {
        val keyStore = AdbKeyStore(File(tempFolder.root, "reconnect-reauth")).loadOrCreate()
        val waitingForAuth = CountDownLatch(1)
        val server = FakeAdbd(
            maxConnections = 2,
            authOnSecondConnection = true,
            secondAuthCnxnLatch = waitingForAuth,
            publicKey = keyStore.publicKey(),
        )
        val states = CopyOnWriteArrayList<AdbConnectionState>()
        val reentered = AtomicBoolean(false)
        val callbackDone = CountDownLatch(1)
        val closeDone = CountDownLatch(1)
        lateinit var client: AdbClient
        client = AdbClient(
            host = "127.0.0.1",
            port = server.port,
            keyStore = keyStore,
            connectTimeoutMs = 1_000,
            authTimeoutMs = 5_000,
            onState = { state ->
                states.add(state)
                if (state == AdbConnectionState.WaitingForDeviceAuth) {
                    waitingForAuth.countDown()
                }
                if (state == AdbConnectionState.Closed && reentered.compareAndSet(false, true)) {
                    try {
                        client.connect()
                    } finally {
                        callbackDone.countDown()
                    }
                }
            },
        )
        val closer = Thread {
            try {
                client.close()
            } finally {
                closeDone.countDown()
            }
        }
        try {
            client.connect()
            assertTrue("首次连接必须成功", client.isConnected)
            closer.start()
            assertTrue("onState(Closed) 内同步重连必须完成且不能死锁", callbackDone.await(3, TimeUnit.SECONDS))
            assertTrue("触发关闭的独立线程必须退出", closeDone.await(2, TimeUnit.SECONDS))
            closer.join(2_000)
            assertFalse(closer.isAlive)
            assertTrue("第二次连接必须重新授权并最终 Connected", client.isConnected)
            assertTrue("第二次重连必须发出 WaitingForDeviceAuth: $states", states.count { it == AdbConnectionState.WaitingForDeviceAuth } >= 1)
            val closedAt = states.indexOf(AdbConnectionState.Closed)
            val reconnectAt = states.indexOf(AdbConnectionState.Connecting, closedAt + 1)
            assertTrue("Closed 后必须按序出现新 Connecting: $states", closedAt >= 0 && reconnectAt > closedAt)
        } finally {
            client.close()
            server.close()
            closer.join(1_000)
        }
    }

    @Test
    fun concurrentClosePublishesClosedOnce() {
        val server = FakeAdbd()
        val closedStates = CopyOnWriteArrayList<AdbConnectionState>()
        val client = AdbClient(
            host = "127.0.0.1",
            port = server.port,
            connectTimeoutMs = 1_000,
            onState = { if (it == AdbConnectionState.Closed) closedStates.add(it) },
        )
        val start = CountDownLatch(1)
        val done = CountDownLatch(2)
        val first = Thread {
            try {
                start.await()
                client.close()
            } finally {
                done.countDown()
            }
        }
        val second = Thread {
            try {
                start.await()
                client.close()
            } finally {
                done.countDown()
            }
        }
        try {
            client.connect()
            first.start()
            second.start()
            start.countDown()
            assertTrue("并发 close 必须都退出", done.await(2, TimeUnit.SECONDS))
            first.join(1_000)
            second.join(1_000)
            assertEquals("并发 close 只能产生一次 Closed 通知", 1, closedStates.size)
        } finally {
            client.close()
            server.close()
        }
    }

    @Test
    fun exitSentinelSpanningTruncationBoundaryIsParsed() {
        val maxBytes = 2 * 1024 * 1024
        val server = FakeAdbd(
            shellHandler = { raw ->
                val sentinel = Regex("__XP_RC_[0-9a-f]{12}__").find(raw)!!.value
                val marker = "\n$sentinel=0\n".toByteArray(Charsets.US_ASCII)
                // 总输出恰好 2MiB+1，哨兵横跨 2MiB 边界；按 64KiB 包发送，
                // 边界前的最后整包已经在正常模式写入 head。
                val all = ByteArray(maxBytes + 1) { 'A'.code.toByte() }
                System.arraycopy(marker, 0, all, maxBytes - marker.size + 1, marker.size)
                val chunks = ArrayList<ByteArray>()
                var offset = 0
                while (offset < all.size) {
                    val n = minOf(64 * 1024, all.size - offset)
                    chunks.add(all.copyOfRange(offset, offset + n))
                    offset += n
                }
                ShellReply(
                    rawChunks = chunks,
                    closeStream = true,
                    appendExitCodeSentinel = false,
                )
            },
        )
        val client = AdbClient("127.0.0.1", server.port, connectTimeoutMs = 1_000, readTimeoutMs = 10_000)
        try {
            client.connect()
            val result = client.shell("cat boundary", timeoutMs = 10_000, captureExitCode = true)
            assertEquals("跨 2MiB 边界的哨兵必须完整解析", 0, result.exitCode)
            assertTrue("必须实际进入截断模式", result.output.contains("<truncated>"))
        } finally {
            client.close()
            server.close()
        }
    }

    private fun expectAdbError(expected: AdbErrorCode, block: () -> Unit): AdbException {
        val thrown = expectException(block)
        assertTrue("应抛出 AdbException，实际: $thrown", thrown is AdbException)
        val adb = thrown as AdbException
        assertEquals("错误码不匹配: ${adb.message}", expected, adb.errorCode)
        return adb
    }

    private fun expectException(block: () -> Unit): Throwable {
        try {
            block()
        } catch (t: Throwable) {
            return t
        }
        throw AssertionError("预期抛出异常但成功返回")
    }
}
