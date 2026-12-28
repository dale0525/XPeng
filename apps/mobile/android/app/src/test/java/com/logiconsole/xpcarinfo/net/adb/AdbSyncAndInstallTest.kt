package com.logiconsole.xpcarinfo.net.adb

import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import java.io.EOFException
import java.io.File
import java.io.IOException
import java.net.ConnectException
import java.net.SocketTimeoutException
import java.security.MessageDigest
import java.util.concurrent.atomic.AtomicBoolean

class AdbSyncAndInstallTest {

    @get:Rule
    val tempFolder = TemporaryFolder()

    // FakeAdbd 将 shellCommands/events 记录为剥离动态哨兵后的逻辑命令。
    private fun withRc(command: String): String = command

    private fun shellEvent(command: String): String = "SHELL:" + command

    private fun frameId(frame: ByteArray): String {
        return if (frame.size >= 4) String(frame, 0, 4, Charsets.US_ASCII) else ""
    }

    @Test
    fun pushStreamsLargeFileIn64KChunksWithProgressAndChecksum() {
        val file = tempFile("large.bin", 200 * 1024, seed = 7)
        val server = FakeAdbd(responseChunkSize = 2)
        val client = AdbClient("127.0.0.1", server.port, connectTimeoutMs = 1_000)
        try {
            client.connect()
            val progress = ArrayList<Pair<Long, Long>>()
            client.push(
                file = file,
                remotePath = "/data/local/tmp/test.bin",
                onProgress = { sent, total -> progress.add(sent to total) },
            )
            client.close()
            assertTrue(server.awaitDone(1_000))

            assertEquals(1, server.pushRecords.size)
            val record = server.pushRecords[0]
            assertEquals("/data/local/tmp/test.bin", record.path)
            assertEquals(0x81a4, record.mode)
            assertEquals(33188, record.mode)
            assertTrue("200KiB 文件必须分多个 DATA 帧", record.dataFrameSizes.size > 1)
            assertTrue(
                "每个 DATA 分片不得超过 64 KiB: ${record.dataFrameSizes}",
                record.dataFrameSizes.all { it <= 65536 },
            )
            assertEquals(file.length().toInt(), record.dataFrameSizes.sum())
            assertEquals(file.length().toInt(), record.bytes.size)
            assertArrayEquals(sha256(file.readBytes()), sha256(record.bytes))
            assertTrue("OKAY 响应应跨多个 A_WRTE 返回", server.responseChunksSent >= 4)

            val doneIndex = server.rawSyncFrames.indexOfFirst { it.id == "DONE" }
            assertEquals("必须只发送一个 DONE 帧", 1, server.rawSyncFrames.count { it.id == "DONE" })
            assertTrue("必须记录到 DONE 帧", doneIndex >= 0)
            val doneRaw = server.rawSyncFrames[doneIndex].rawBytes
            assertEquals("DONE 必须是标准 8B 帧", 8, doneRaw.size)
            assertEquals("DONE", String(doneRaw, 0, 4, Charsets.US_ASCII))
            assertEquals(
                "DONE 第二个 uint32 必须是 mtimeSeconds",
                (file.lastModified() / 1000L).toInt(),
                readLeInt(doneRaw, 4),
            )
            val quitFrame = server.rawSyncFrames.getOrNull(doneIndex + 1)
                ?: throw AssertionError("DONE 后必须紧跟 QUIT")
            assertEquals("QUIT", quitFrame.id)
            assertEquals("QUIT 必须是标准 8B 帧", 8, quitFrame.rawBytes.size)
            assertArrayEquals(
                byteArrayOf(0x51, 0x55, 0x49, 0x54, 0, 0, 0, 0),
                quitFrame.rawBytes,
            )

            assertTrue("进度回调不能为空", progress.isNotEmpty())
            assertEquals("每片 DATA 完成回调一次进度", record.dataFrameSizes.size, progress.size)
            assertEquals(65536L, progress.first().first)
            assertTrue(
                "进度必须单调递增: $progress",
                progress.zipWithNext().all { (a, b) -> a.first < b.first },
            )
            assertEquals(file.length(), progress.last().first)
            assertEquals(file.length(), progress.last().second)
            assertTrue(progress.all { it.second == file.length() })
            assertEquals(1, server.quitReceivedCount)
            assertTrue(server.clientOkayCount >= server.responseChunksSent)
        } finally {
            client.close()
            server.close()
        }
    }

    @Test
    fun pushSurfacesSyncFailAcrossWrtePackets() {
        val file = tempFile("fail.bin", 32 * 1024, seed = 3)
        val server = FakeAdbd(
            responseChunkSize = 2,
            failOnDoneMessage = "No space left on device",
        )
        val client = AdbClient("127.0.0.1", server.port, connectTimeoutMs = 1_000)
        try {
            client.connect()
            val error = expectAdbError(AdbErrorCode.INSUFFICIENT_STORAGE) {
                client.push(file, "/data/local/tmp/fail.bin")
            }
            assertTrue(error.message.contains("No space left on device"))
        } finally {
            client.close()
            server.close()
        }
    }

    @Test
    fun pushEarlyFailDuringDataDoesNotDeadlock() {
        val file = tempFile("early-fail.bin", 200 * 1024, seed = 5)
        val server = FakeAdbd(
            responseChunkSize = 3,
            earlyFailAfterDataFrames = 1,
            earlyFailMessage = "No space left on device",
            earlyFailCloseAfter = false,
        )
        val client = AdbClient("127.0.0.1", server.port, connectTimeoutMs = 1_000, readTimeoutMs = 3_000)
        try {
            client.connect()
            val start = System.nanoTime()
            expectAdbError(AdbErrorCode.INSUFFICIENT_STORAGE) {
                client.push(file, "/data/local/tmp/early.bin")
            }
            val elapsedMs = (System.nanoTime() - start) / 1_000_000L
            assertTrue("提前 FAIL 应及时中止而非卡死，耗时 ${elapsedMs}ms", elapsedMs < 2_000L)
            assertTrue("必须收到收尾 A_CLSE", server.awaitClientClose(2_000))
            assertTrue(
                "ACK 已消费后收到完整 FAIL 也不得发送 WRTE(QUIT): ${server.wrteAfterEarlyFailFrames.map { frameId(it) }}",
                server.wrteAfterEarlyFailFrames.none { frameId(it) == "QUIT" },
            )
            assertTrue(
                "FAIL 后不得再出现 sync QUIT: ${server.rawSyncFrames.map { it.id }}",
                server.rawSyncFrames.none { it.id == "QUIT" },
            )
        } finally {
            client.close()
            server.close()
        }
    }

    @Test
    fun pushCancellationThrowsCancelledAndStopsPromptly() {
        val file = tempFile("cancel.bin", 200 * 1024, seed = 9)
        val server = FakeAdbd()
        val client = AdbClient("127.0.0.1", server.port, connectTimeoutMs = 1_000)
        try {
            client.connect()
            val cancelled = AtomicBoolean(false)
            val start = System.nanoTime()
            expectAdbError(AdbErrorCode.CANCELLED) {
                client.push(
                    file = file,
                    remotePath = "/data/local/tmp/cancel.bin",
                    onProgress = { sent, _ ->
                        if (sent >= 65536L) cancelled.set(true)
                    },
                    isCancelled = { cancelled.get() },
                )
            }
            val elapsedMs = (System.nanoTime() - start) / 1_000_000L
            assertTrue("取消应及时中断，耗时 ${elapsedMs}ms", elapsedMs < 1_500L)
            client.close()
            server.awaitDone(1_000)
            assertEquals("取消后不应收到 DONE", 0, server.doneReceivedCount)
            assertEquals(0, server.quitReceivedCount)
        } finally {
            client.close()
            server.close()
        }
    }

    @Test
    fun readDeviceInfoPrefersAbilistAndFallsBackToAbi() {
        val props = mapOf(
            "ro.product.model" to "XPENG P5",
            "ro.product.manufacturer" to "XPeng",
            "ro.build.version.release" to "12",
            "ro.build.version.sdk" to "31",
            "ro.product.cpu.abilist" to "arm64-v8a,armeabi-v7a,armeabi-v7a",
            "ro.product.cpu.abi" to "arm64-v8a",
            "ro.adb.secure" to "1",
        )
        val server1 = FakeAdbd(shellHandler = deviceInfoHandler(props))
        val client1 = AdbClient("127.0.0.1", server1.port, connectTimeoutMs = 1_000)
        try {
            client1.connect()
            val info = AdbInstaller.readDeviceInfo(client1)
            assertEquals("XPENG P5", info.model)
            assertEquals("XPeng", info.manufacturer)
            assertEquals("12", info.androidRelease)
            assertEquals(31, info.sdkInt)
            assertEquals(listOf("arm64-v8a", "armeabi-v7a", "armeabi-v7a"), info.abis)
            val cmd = server1.shellCommands.single()
            assertTrue(cmd.contains("ro.product.model"))
            assertTrue(cmd.contains("ro.product.manufacturer"))
            assertTrue(cmd.contains("ro.build.version.release"))
            assertTrue(cmd.contains("ro.build.version.sdk"))
            assertTrue(cmd.contains("ro.product.cpu.abilist"))
            assertTrue(cmd.contains("ro.product.cpu.abi"))
            assertTrue(cmd.contains("ro.adb.secure"))
        } finally {
            client1.close()
            server1.close()
        }

        val fallbackProps = mapOf(
            "ro.product.model" to "P5",
            "ro.product.manufacturer" to "XPeng",
            "ro.build.version.release" to "10",
            "ro.build.version.sdk" to "not-a-number",
            "ro.product.cpu.abilist" to "",
            "ro.product.cpu.abi" to "armeabi-v7a",
            "ro.adb.secure" to "0",
        )
        val server2 = FakeAdbd(shellHandler = deviceInfoHandler(fallbackProps))
        val client2 = AdbClient("127.0.0.1", server2.port, connectTimeoutMs = 1_000)
        try {
            client2.connect()
            val info = AdbInstaller.readDeviceInfo(client2)
            assertEquals(listOf("armeabi-v7a"), info.abis)
            assertEquals(0, info.sdkInt)
            assertEquals("P5", info.model)
        } finally {
            client2.close()
            server2.close()
        }
    }

    @Test
    fun singleApkInstallRespectsDowngradeFlagAndCleansUp() {
        val file = tempFile("single.apk", 12 * 1024 + 123, seed = 11)

        val (resultNoDowngrade, server1) = runSingleInstall(file, allowDowngrade = false)
        val remoteDir1 = extractRemoteDir(server1)
        assertTrue(remoteDir1.matches(Regex("/data/local/tmp/xp_push_[0-9a-f]{12}")))
        assertTrue(resultNoDowngrade is AdbInstallResult.Success)
        assertEquals(
            listOf(
                "SHELL:mkdir -p $remoteDir1",
                "PUSH:$remoteDir1/0.apk",
                shellEvent("pm install -r -t $remoteDir1/0.apk"),
                "SHELL:rm -rf $remoteDir1",
            ),
            server1.events.toList(),
        )
        assertEquals(1, server1.pushRecords.size)
        assertArrayEquals(file.readBytes(), server1.pushRecords[0].bytes)
        assertEquals(33188, server1.pushRecords[0].mode)

        val (resultDowngrade, server2) = runSingleInstall(file, allowDowngrade = true)
        val remoteDir2 = extractRemoteDir(server2)
        assertTrue(resultDowngrade is AdbInstallResult.Success)
        assertTrue(
            "allowDowngrade=true 必须带 -d",
            server2.shellCommands.contains(withRc("pm install -r -t -d $remoteDir2/0.apk")),
        )
        assertEquals("SHELL:rm -rf $remoteDir2", server2.events.last())
    }

    @Test
    fun singleApkInstallNeverLeaksSplitNameIntoShellCommands() {
        val file = tempFile("special.apk", 4096, seed = 13)
        val evil = "evil name'; rm -rf /; echo \$(id)\"\$x"
        val (result, server) = runSingleInstall(file, allowDowngrade = false, splitName = evil)
        val remoteDir = extractRemoteDir(server)
        assertTrue(result is AdbInstallResult.Success)
        assertTrue(
            "splitName 不得泄漏进 shell 命令: ${server.shellCommands}",
            server.shellCommands.none {
                it.contains("evil") || it.contains("\$(id)") || it.contains("echo") || it.contains("';")
            },
        )
        assertTrue(server.events.contains("PUSH:$remoteDir/0.apk"))
        assertTrue(server.events.contains(shellEvent("pm install -r -t $remoteDir/0.apk")))
    }

    @Test
    fun splitApkInstallRunsCreateWriteCommitThenCleanup() {
        val base = tempFile("base.apk", 4096 + 11, seed = 17)
        val split = tempFile("split.apk", 2048 + 7, seed = 19)
        val parts = listOf(
            AdbApkPart("base.apk", base, base.length()),
            AdbApkPart("split_config.arm64_v8a.apk", split, split.length()),
        )
        val total = base.length() + split.length()
        val server = FakeAdbd(
            shellHandler = { cmd ->
                when {
                    cmd.startsWith("mkdir ") -> ShellReply(listOf(""))
                    cmd.startsWith("pm install-create ") ->
                        ShellReply(listOf("Success: created install session [4242]\n"))
                    cmd.startsWith("pm install-write ") -> ShellReply(listOf("Success: streamed bytes\n"))
                    cmd.startsWith("pm install-commit ") -> ShellReply(listOf("Success\n"))
                    cmd.startsWith("pm install-abandon ") -> ShellReply(listOf("Success\n"))
                    cmd.startsWith("rm -rf ") -> ShellReply(listOf(""))
                    else -> ShellReply(listOf(""))
                }
            },
        )
        val client = AdbClient("127.0.0.1", server.port, connectTimeoutMs = 1_000)
        try {
            client.connect()
            val result = AdbInstaller.installApks(
                client = client,
                parts = parts,
                allowDowngrade = false,
            )
            client.close()
            assertTrue(server.awaitDone(1_000))
            assertTrue(result is AdbInstallResult.Success)
            val remoteDir = extractRemoteDir(server)
            assertEquals(
                listOf(
                    "SHELL:mkdir -p $remoteDir",
                    "PUSH:$remoteDir/0.apk",
                    "PUSH:$remoteDir/1.apk",
                    shellEvent("pm install-create -S $total -r"),
                    shellEvent("pm install-write -S ${base.length()} 4242 0.apk $remoteDir/0.apk"),
                    shellEvent("pm install-write -S ${split.length()} 4242 1.apk $remoteDir/1.apk"),
                    shellEvent("pm install-commit 4242"),
                    "SHELL:rm -rf $remoteDir",
                ),
                server.events.toList(),
            )
            assertEquals(2, server.pushRecords.size)
            assertArrayEquals(base.readBytes(), server.pushRecords[0].bytes)
            assertArrayEquals(split.readBytes(), server.pushRecords[1].bytes)
            assertFalse(server.shellCommands.any { it.startsWith("pm install-abandon ") })
        } finally {
            client.close()
            server.close()
        }
    }

    @Test
    fun splitApkInstallAddsDowngradeFlagWhenRequested() {
        val base = tempFile("base.apk", 1024, seed = 23)
        val split = tempFile("split.apk", 1024, seed = 29)
        val parts = listOf(
            AdbApkPart("base.apk", base, base.length()),
            AdbApkPart("split.apk", split, split.length()),
        )
        val server = FakeAdbd(
            shellHandler = { cmd ->
                when {
                    cmd.startsWith("pm install-create ") ->
                        ShellReply(listOf("Success: created install session [9]\n"))
                    cmd.startsWith("pm install-write ") -> ShellReply(listOf("Success\n"))
                    cmd.startsWith("pm install-commit ") -> ShellReply(listOf("Success\n"))
                    else -> ShellReply(listOf(""))
                }
            },
        )
        val client = AdbClient("127.0.0.1", server.port, connectTimeoutMs = 1_000)
        try {
            client.connect()
            val result = AdbInstaller.installApks(
                client = client,
                parts = parts,
                allowDowngrade = true,
            )
            assertTrue(result is AdbInstallResult.Success)
            assertTrue(
                server.shellCommands.contains(
                    withRc("pm install-create -S ${base.length() + split.length()} -r -d"),
                ),
            )
        } finally {
            client.close()
            server.close()
        }
    }

    @Test
    fun splitApkInstallAbandonsSessionWhenWriteFails() {
        val base = tempFile("base.apk", 1024, seed = 31)
        val split = tempFile("split.apk", 1024, seed = 37)
        val parts = listOf(
            AdbApkPart("base.apk", base, base.length()),
            AdbApkPart("split.apk", split, split.length()),
        )
        val server = FakeAdbd(
            shellHandler = { cmd ->
                when {
                    cmd.startsWith("pm install-create ") ->
                        ShellReply(listOf("Success: created install session [77]\n"))
                    cmd.contains(" 1.apk ") ->
                        ShellReply(listOf("Failure [INSTALL_FAILED_INVALID_APK: broken split]\n"))
                    cmd.startsWith("pm install-write ") -> ShellReply(listOf("Success\n"))
                    cmd.startsWith("pm install-commit ") -> ShellReply(listOf("Success\n"))
                    cmd.startsWith("pm install-abandon ") -> ShellReply(listOf("Success\n"))
                    else -> ShellReply(listOf(""))
                }
            },
        )
        val client = AdbClient("127.0.0.1", server.port, connectTimeoutMs = 1_000)
        try {
            client.connect()
            val result = AdbInstaller.installApks(client, parts)
            client.close()
            assertTrue(server.awaitDone(1_000))
            assertTrue(result is AdbInstallResult.Failure)
            assertEquals(AdbErrorCode.INVALID_APK, (result as AdbInstallResult.Failure).errorCode)
            val commands = server.shellCommands.toList()
            assertTrue(commands.contains("pm install-abandon 77"))
            assertFalse(commands.any { it.startsWith("pm install-commit ") })
            val abandonIndex = commands.indexOf("pm install-abandon 77")
            val rmIndex = commands.indexOfFirst { it.startsWith("rm -rf ") }
            assertTrue("应先 abandon 再 rm -rf", abandonIndex >= 0 && rmIndex > abandonIndex)
        } finally {
            client.close()
            server.close()
        }
    }

    @Test
    fun splitApkInstallAbandonsSessionWhenCommitFails() {
        val base = tempFile("base.apk", 1024, seed = 41)
        val split = tempFile("split.apk", 1024, seed = 43)
        val parts = listOf(
            AdbApkPart("base.apk", base, base.length()),
            AdbApkPart("split.apk", split, split.length()),
        )
        val server = FakeAdbd(
            shellHandler = { cmd ->
                when {
                    cmd.startsWith("pm install-create ") ->
                        ShellReply(listOf("Success: created install session [88]\n"))
                    cmd.startsWith("pm install-write ") -> ShellReply(listOf("Success\n"))
                    cmd.startsWith("pm install-commit ") ->
                        ShellReply(listOf("Failure [INSTALL_FAILED_INSUFFICIENT_STORAGE]\n"))
                    cmd.startsWith("pm install-abandon ") -> ShellReply(listOf("Success\n"))
                    else -> ShellReply(listOf(""))
                }
            },
        )
        val client = AdbClient("127.0.0.1", server.port, connectTimeoutMs = 1_000)
        try {
            client.connect()
            val result = AdbInstaller.installApks(client, parts)
            client.close()
            assertTrue(server.awaitDone(1_000))
            assertTrue(result is AdbInstallResult.Failure)
            assertEquals(
                AdbErrorCode.INSUFFICIENT_STORAGE,
                (result as AdbInstallResult.Failure).errorCode,
            )
            val commands = server.shellCommands.toList()
            val abandonIndex = commands.indexOf("pm install-abandon 88")
            val rmIndex = commands.indexOfFirst { it.startsWith("rm -rf ") }
            assertTrue("commit 失败必须 abandon session", abandonIndex >= 0)
            assertTrue("finally 必须 rm -rf", rmIndex > abandonIndex)
        } finally {
            client.close()
            server.close()
        }
    }

    @Test
    fun splitApkInstallCancellationAbandonsSessionAndCleansUp() {
        val base = tempFile("base.apk", 1024, seed = 47)
        val split = tempFile("split.apk", 1024, seed = 53)
        val parts = listOf(
            AdbApkPart("base.apk", base, base.length()),
            AdbApkPart("split.apk", split, split.length()),
        )
        val server = FakeAdbd(
            shellHandler = { cmd ->
                when {
                    cmd.startsWith("pm install-create ") ->
                        ShellReply(listOf("Success: created install session [55]\n"))
                    cmd.startsWith("pm install-write ") -> ShellReply(listOf("Success\n"))
                    cmd.startsWith("pm install-abandon ") -> ShellReply(listOf("Success\n"))
                    else -> ShellReply(listOf(""))
                }
            },
        )
        val client = AdbClient("127.0.0.1", server.port, connectTimeoutMs = 1_000)
        try {
            client.connect()
            val result = AdbInstaller.installApks(
                client = client,
                parts = parts,
                isCancelled = {
                    server.shellCommands.any { it.startsWith("pm install-create ") }
                },
            )
            client.close()
            assertTrue(server.awaitDone(1_000))
            assertTrue(result is AdbInstallResult.Failure)
            assertEquals(AdbErrorCode.CANCELLED, (result as AdbInstallResult.Failure).errorCode)
            val commands = server.shellCommands.toList()
            assertTrue(commands.contains("pm install-abandon 55"))
            assertFalse(commands.any { it.startsWith("pm install-write ") })
            assertFalse(commands.any { it.startsWith("pm install-commit ") })
            assertTrue(commands.any { it.startsWith("rm -rf ") })
        } finally {
            client.close()
            server.close()
        }
    }

    @Test
    fun singleApkRestrictedFallsBackToDownloadAndAmStart() {
        val file = tempFile("restricted.apk", 8192 + 5, seed = 59)
        val (result, server) = runSingleInstall(
            file = file,
            allowDowngrade = false,
            allowFallback = true,
            pmInstallOutput = "Failure [INSTALL_FAILED_USER_RESTRICTED: User restricted]\n",
            amStartOutput = "Starting: Intent { act=android.intent.action.VIEW }\n",
        )
        val remoteDir = extractRemoteDir(server)
        val id = remoteDir.substringAfterLast("xp_push_")
        val fallbackPath = "/sdcard/Download/xp_push_$id.apk"
        assertTrue(result is AdbInstallResult.FallbackLaunched)
        val fallback = result as AdbInstallResult.FallbackLaunched
        assertEquals(fallbackPath, fallback.remotePath)
        assertTrue(fallback.rawOutput.contains("Starting: Intent"))
        assertEquals(
            listOf(
                "SHELL:mkdir -p $remoteDir",
                "PUSH:$remoteDir/0.apk",
                shellEvent("pm install -r -t $remoteDir/0.apk"),
                "PUSH:$fallbackPath",
                shellEvent(
                    "am start -a android.intent.action.VIEW -d file://$fallbackPath " +
                        "-t application/vnd.android.package-archive",
                ),
                "SHELL:rm -rf $remoteDir",
            ),
            server.events.toList(),
        )
        assertEquals(2, server.pushRecords.size)
        assertArrayEquals(file.readBytes(), server.pushRecords[1].bytes)
        assertTrue(
            "不得删除 /sdcard/Download 下的兜底 APK",
            server.shellCommands.none { it.contains("/sdcard/Download") && it.startsWith("rm ") },
        )
        assertEquals(
            listOf("rm -rf $remoteDir"),
            server.shellCommands.filter { it.startsWith("rm ") },
        )
    }

    @Test
    fun singleApkRestrictedWithoutFallbackReturnsFailureAndCleansUp() {
        val file = tempFile("restricted-no-fallback.apk", 4096, seed = 61)
        val (result, server) = runSingleInstall(
            file = file,
            allowDowngrade = false,
            allowFallback = false,
            pmInstallOutput = "Failure [INSTALL_FAILED_USER_RESTRICTED: User restricted]\n",
        )
        val remoteDir = extractRemoteDir(server)
        assertTrue(result is AdbInstallResult.Failure)
        val failure = result as AdbInstallResult.Failure
        assertEquals(AdbErrorCode.PM_RESTRICTED, failure.errorCode)
        assertTrue(failure.rawOutput.contains("INSTALL_FAILED_USER_RESTRICTED"))
        assertTrue(server.events.none { it.contains("/sdcard/Download") })
        assertTrue(server.shellCommands.none { it.startsWith("am start ") })
        assertEquals("SHELL:rm -rf $remoteDir", server.events.last())
    }

    @Test
    fun singleApkFallbackAmStartFailureReturnsStructuredFailure() {
        val file = tempFile("fallback-fail.apk", 4096, seed = 67)
        val (result, server) = runSingleInstall(
            file = file,
            allowDowngrade = false,
            allowFallback = true,
            pmInstallOutput = "Failure [INSTALL_FAILED_USER_RESTRICTED: User restricted]\n",
            amStartOutput = "Error: Activity not started, unable to resolve Intent\n",
        )
        val remoteDir = extractRemoteDir(server)
        assertTrue(result is AdbInstallResult.Failure)
        val failure = result as AdbInstallResult.Failure
        assertEquals(AdbErrorCode.PM_RESTRICTED, failure.errorCode)
        assertTrue(failure.rawOutput.contains("Error"))
        assertTrue(server.events.any { it.startsWith("SHELL:am start ") })
        assertEquals("SHELL:rm -rf $remoteDir", server.events.last())
    }

    @Test
    fun splitApkRestrictedNeverFallsBackToSdcardOrAmStart() {
        val base = tempFile("base.apk", 2048, seed = 71)
        val split = tempFile("split.apk", 2048, seed = 73)
        val parts = listOf(
            AdbApkPart("base.apk", base, base.length()),
            AdbApkPart("split.apk", split, split.length()),
        )
        val server = FakeAdbd(
            shellHandler = { cmd ->
                when {
                    cmd.startsWith("pm install-create ") ->
                        ShellReply(listOf("Failure [INSTALL_FAILED_USER_RESTRICTED: User restricted]\n"))
                    cmd.startsWith("am start ") -> ShellReply(listOf("Starting: Intent { }\n"))
                    else -> ShellReply(listOf(""))
                }
            },
        )
        val client = AdbClient("127.0.0.1", server.port, connectTimeoutMs = 1_000)
        try {
            client.connect()
            val result = AdbInstaller.installApks(
                client = client,
                parts = parts,
                allowFallback = true,
            )
            client.close()
            assertTrue(server.awaitDone(1_000))
            assertTrue(result is AdbInstallResult.Failure)
            assertEquals(AdbErrorCode.PM_RESTRICTED, (result as AdbInstallResult.Failure).errorCode)
            val remoteDir = extractRemoteDir(server)
            assertTrue(
                "Split APK 绝不推送到 /sdcard/Download",
                server.events.none { it.contains("/sdcard/Download") },
            )
            assertTrue(
                "Split APK 绝不调用 am start",
                server.shellCommands.none { it.startsWith("am start ") },
            )
            assertEquals("SHELL:rm -rf $remoteDir", server.events.last())
        } finally {
            client.close()
            server.close()
        }
    }

    @Test
    fun pushSegmentsFramesAtServerNegotiatedMaxData() {
        val file = tempFile("maxdata.bin", 200 * 1024, seed = 79)
        val server = FakeAdbd(serverMaxData = 4096)
        val client = AdbClient("127.0.0.1", server.port, connectTimeoutMs = 1_000)
        try {
            client.connect()
            assertEquals(4096, client.negotiatedMaxData)
            client.push(file, "/data/local/tmp/maxdata.bin")
            client.close()
            assertTrue(server.awaitDone(1_000))
            assertEquals(1, server.pushRecords.size)
            assertArrayEquals(file.readBytes(), server.pushRecords[0].bytes)
            assertTrue(
                "所有 WRTE 负载不得超过协商的 4096B: ${server.clientWrtePayloadSizes}",
                server.clientWrtePayloadSizes.all { it <= 4096 },
            )
            assertTrue(
                "大 DATA 帧必须按协商 maxData 拆分: wrte=${server.clientWrtePayloadSizes.size}, data=${server.pushRecords[0].dataFrameSizes.size}",
                server.clientWrtePayloadSizes.size > server.pushRecords[0].dataFrameSizes.size,
            )
        } finally {
            client.close()
            server.close()
        }
    }

    @Test
    fun pushEarlyFailWithoutAckOrCloseStopsPromptly() {
        val file = tempFile("early-fail-no-ack.bin", 200 * 1024, seed = 83)
        val server = FakeAdbd(
            responseChunkSize = 2,
            earlyFailAfterDataFrames = 1,
            earlyFailMessage = "No space left on device",
            earlyFailWithoutAck = true,
            earlyFailCloseAfter = false,
        )
        val client = AdbClient("127.0.0.1", server.port, connectTimeoutMs = 1_000, readTimeoutMs = 3_000)
        try {
            client.connect()
            val start = System.nanoTime()
            expectAdbError(AdbErrorCode.INSUFFICIENT_STORAGE) {
                client.push(file, "/data/local/tmp/early-no-ack.bin")
            }
            val elapsedMs = (System.nanoTime() - start) / 1_000_000L
            assertTrue("FAIL 明确后必须立刻中断，耗时 ${elapsedMs}ms", elapsedMs < 2_000L)
            assertTrue("必须收到收尾 A_CLSE", server.awaitClientClose(2_000))
            assertTrue(
                "提前 FAIL 且无 ACK 后客户端不得新增 WRTE: ${server.wrteAfterEarlyFailWithoutAck}",
                server.wrteAfterEarlyFailWithoutAck.isEmpty(),
            )
            assertTrue(
                "无写入额度时不得发送 WRTE(QUIT): ${server.wrteAfterEarlyFailFrames.map { frameId(it) }}",
                server.wrteAfterEarlyFailFrames.none { frameId(it) == "QUIT" },
            )
            assertTrue(
                "无写入额度时不得出现 sync QUIT: ${server.rawSyncFrames.map { it.id }}",
                server.rawSyncFrames.none { it.id == "QUIT" },
            )
        } finally {
            client.close()
            server.close()
        }
    }

    @Test
    fun pushStreamClosedWithoutAckYieldsNetworkLost() {
        val file = tempFile("close-no-ack.bin", 64 * 1024, seed = 89)
        val server = FakeAdbd(closeStreamWithoutAckAfterDataFrames = 1)
        val client = AdbClient("127.0.0.1", server.port, connectTimeoutMs = 1_000, readTimeoutMs = 3_000)
        try {
            client.connect()
            expectAdbError(AdbErrorCode.NETWORK_LOST) {
                client.push(file, "/data/local/tmp/close-no-ack.bin")
            }
        } finally {
            client.close()
            server.close()
        }
    }

    @Test
    fun singleApkInstallRejectsNotSuccessfulText() {
        val file = tempFile("not-successful.apk", 4096, seed = 97)
        val (result, server) = runSingleInstall(
            file = file,
            allowDowngrade = false,
            allowFallback = false,
            pmInstallOutput = "Not Successful\n",
        )
        assertTrue("Not Successful 不是成功行", result is AdbInstallResult.Failure)
        assertTrue((result as AdbInstallResult.Failure).rawOutput.contains("Not Successful"))
        assertFalse(server.shellCommands.any { it.startsWith("am start ") })
    }

    @Test
    fun singleApkInstallRejectsNonZeroExitCodeEvenWithSuccessLine() {
        val file = tempFile("nonzero.apk", 4096, seed = 101)
        val (result, _) = runSingleInstall(
            file = file,
            allowDowngrade = false,
            allowFallback = false,
            pmInstallOutput = "Success\n",
            pmInstallExitCode = 1,
        )
        assertTrue("非零退出码即使文案含 Success 也必须失败", result is AdbInstallResult.Failure)
    }

    @Test
    fun installCreateRejectsSessionIdThatOnlyAppearsInFailureText() {
        val base = tempFile("base.apk", 1024, seed = 103)
        val split = tempFile("split.apk", 1024, seed = 107)
        val parts = listOf(
            AdbApkPart("base.apk", base, base.length()),
            AdbApkPart("split.apk", split, split.length()),
        )
        val server = FakeAdbd(
            shellHandler = { cmd ->
                when {
                    cmd.startsWith("mkdir ") -> ShellReply(listOf(""))
                    cmd.startsWith("pm install-create ") -> ShellReply(
                        listOf("Failure [INSTALL_FAILED_INVALID_APK: session [123] broken]\n"),
                    )
                    else -> ShellReply(listOf(""))
                }
            },
        )
        val client = AdbClient("127.0.0.1", server.port, connectTimeoutMs = 1_000)
        try {
            client.connect()
            val result = AdbInstaller.installApks(client, parts)
            client.close()
            assertTrue(server.awaitDone(1_000))
            assertTrue(result is AdbInstallResult.Failure)
            assertEquals(AdbErrorCode.INVALID_APK, (result as AdbInstallResult.Failure).errorCode)
            val commands = server.shellCommands.toList()
            assertFalse(commands.any { it.startsWith("pm install-write ") })
            assertFalse(commands.any { it.startsWith("pm install-commit ") })
            assertFalse(commands.any { it.startsWith("pm install-abandon ") })
        } finally {
            client.close()
            server.close()
        }
    }

    @Test
    fun singleApkAbortedDoesNotTriggerRestrictedFallback() {
        val file = tempFile("aborted.apk", 4096, seed = 113)
        val (result, server) = runSingleInstall(
            file = file,
            allowDowngrade = false,
            allowFallback = true,
            pmInstallOutput = "Failure [INSTALL_FAILED_ABORTED: User rejected permissions]\n",
        )
        assertTrue(result is AdbInstallResult.Failure)
        assertEquals(AdbErrorCode.UNKNOWN, (result as AdbInstallResult.Failure).errorCode)
        assertTrue("普通 ABORTED 不得进入 /sdcard/Download 兜底", server.events.none { it.contains("/sdcard/Download") })
        assertTrue(server.shellCommands.none { it.startsWith("am start ") })
    }

    @Test
    fun fallbackAmStartNotFoundIsStructuredFailure() {
        val file = tempFile("am-not-found.apk", 4096, seed = 109)
        val (result, server) = runSingleInstall(
            file = file,
            allowDowngrade = false,
            allowFallback = true,
            pmInstallOutput = "Failure [INSTALL_FAILED_USER_RESTRICTED: User restricted]\n",
            amStartOutput = "am: not found\n",
            amStartExitCode = 127,
        )
        assertTrue("am: not found 不得当成启动成功", result is AdbInstallResult.Failure)
        val failure = result as AdbInstallResult.Failure
        assertTrue(failure.rawOutput.contains("not found"))
        assertTrue(server.events.any { it.startsWith("SHELL:am start ") })
    }

    @Test
    fun missingOrTruncatedSentinelNeverReportsInstallSuccess() {
        val file = tempFile("missing-sentinel.apk", 4096, seed = 131)
        val (missing, _) = runSingleInstall(
            file = file,
            allowDowngrade = false,
            allowFallback = false,
            pmInstallOutput = "Success\n",
            pmInstallAppendSentinel = false,
        )
        assertTrue("缺失哨兵必须失败", missing is AdbInstallResult.Failure)

        val (truncated, _) = runSingleInstall(
            file = file,
            allowDowngrade = false,
            allowFallback = false,
            pmInstallOutput = "Success\n",
            pmInstallTruncateSentinel = true,
        )
        assertTrue("截断哨兵必须失败", truncated is AdbInstallResult.Failure)
    }

    @Test
    fun fallbackAmStartRequiresPositiveLaunchEvidence() {
        val file = tempFile("am-empty.apk", 4096, seed = 137)
        val (empty, _) = runSingleInstall(
            file = file,
            allowDowngrade = false,
            allowFallback = true,
            pmInstallOutput = "Failure [INSTALL_FAILED_USER_RESTRICTED: User restricted]\n",
            amStartOutput = "",
        )
        assertTrue("空输出 am start 不得成功", empty is AdbInstallResult.Failure)

        val (nonzero, _) = runSingleInstall(
            file = file,
            allowDowngrade = false,
            allowFallback = true,
            pmInstallOutput = "Failure [INSTALL_FAILED_USER_RESTRICTED: User restricted]\n",
            amStartOutput = "Starting\n",
            amStartExitCode = 1,
        )
        assertTrue("仅 Starting 且非零退出码不得成功", nonzero is AdbInstallResult.Failure)
    }

    @Test
    fun globalCancellationStillRunsAbandonAndRmCleanup() {
        val base = tempFile("cancel-clean-base.apk", 1024, seed = 139)
        val split = tempFile("cancel-clean-split.apk", 1024, seed = 149)
        val parts = listOf(
            AdbApkPart("base.apk", base, base.length()),
            AdbApkPart("split.apk", split, split.length()),
        )
        val cancel = AtomicBoolean(false)
        val server = FakeAdbd(
            shellHandler = { cmd ->
                when {
                    cmd.startsWith("mkdir ") -> ShellReply(listOf(""))
                    cmd.startsWith("pm install-create ") ->
                        ShellReply(listOf("Success: created install session [99]\n"))
                    cmd.startsWith("pm install-write ") -> {
                        cancel.set(true)
                        ShellReply(listOf("Success\n"))
                    }
                    cmd.startsWith("pm install-abandon ") -> ShellReply(listOf("Success\n"))
                    cmd.startsWith("rm -rf ") -> ShellReply(listOf(""))
                    else -> ShellReply(listOf(""))
                }
            },
        )
        val client = AdbClient(
            host = "127.0.0.1",
            port = server.port,
            connectTimeoutMs = 1_000,
            isCancelled = { cancel.get() },
        )
        try {
            client.connect()
            val result = AdbInstaller.installApks(
                client = client,
                parts = parts,
                isCancelled = { cancel.get() },
            )
            client.close()
            assertTrue(server.awaitDone(1_000))
            assertTrue(result is AdbInstallResult.Failure)
            assertEquals(AdbErrorCode.CANCELLED, (result as AdbInstallResult.Failure).errorCode)
            val commands = server.shellCommands.toList()
            assertTrue("业务取消后仍必须送达 pm install-abandon: $commands", commands.contains("pm install-abandon 99"))
            assertTrue("业务取消后仍必须送达 rm -rf: $commands", commands.any { it.startsWith("rm -rf ") })
        } finally {
            client.close()
            server.close()
        }
    }

    @Test
    fun allFourteenErrorCodesAreMapped() {
        assertEquals(14, AdbErrorCode.values().size)
        for (code in AdbErrorCode.values()) {
            assertEquals(
                "AdbException($code) 应保留错误码",
                code,
                AdbErrorClassifier.classifyThrowable(AdbException(code, "test")),
            )
        }
        assertEquals(
            AdbErrorCode.CANCELLED,
            AdbErrorClassifier.classifyThrowable(IOException("boom"), cancelled = true),
        )
        assertEquals(
            AdbErrorCode.CONNECT_REFUSED,
            AdbErrorClassifier.classifyThrowable(ConnectException("Connection refused")),
        )
        assertEquals(
            AdbErrorCode.NETWORK_LOST,
            AdbErrorClassifier.classifyThrowable(SocketTimeoutException("connect timed out")),
        )
        assertEquals(
            AdbErrorCode.NETWORK_LOST,
            AdbErrorClassifier.classifyThrowable(EOFException("unexpected EOF")),
        )
        assertEquals(
            AdbErrorCode.PM_RESTRICTED,
            AdbErrorClassifier.classifyThrowable(SecurityException("Permission denied")),
        )
        assertEquals(
            AdbErrorCode.CANCELLED,
            AdbErrorClassifier.classifyThrowable(ConnectException("Connection refused"), cancelled = true),
        )
        assertEquals(
            AdbErrorCode.UNKNOWN,
            AdbErrorClassifier.classifyThrowable(IllegalStateException("totally unknown")),
        )

        val cases = listOf(
            "Failure [INSTALL_FAILED_NO_MATCHING_ABIS: Failed to extract native libraries]" to
                AdbErrorCode.INCOMPATIBLE_ABIS,
            "Failure [INSTALL_FAILED_CPU_ABI_INCOMPATIBLE: incompatible device]" to
                AdbErrorCode.INCOMPATIBLE_ABIS,
            "Failure [INSTALL_FAILED_VERSION_DOWNGRADE]" to AdbErrorCode.VERSION_DOWNGRADE,
            "Failure [INSTALL_FAILED_UPDATE_INCOMPATIBLE: Package signatures do not match]" to
                AdbErrorCode.UPDATE_INCOMPATIBLE,
            "Failure [INSTALL_FAILED_INSUFFICIENT_STORAGE]" to AdbErrorCode.INSUFFICIENT_STORAGE,
            "sync: No space left on device" to AdbErrorCode.INSUFFICIENT_STORAGE,
            "Failure [INSTALL_FAILED_INVALID_APK: bad manifest]" to AdbErrorCode.INVALID_APK,
            "Failure [INSTALL_PARSE_FAILED_NO_CERTIFICATES]" to AdbErrorCode.INVALID_APK,
            "Failure [INSTALL_FAILED_OLDER_SDK: Requires newer sdk version #33]" to
                AdbErrorCode.OLDER_SDK,
            "Failure [INSTALL_FAILED_USER_RESTRICTED: Install canceled by user]" to
                AdbErrorCode.PM_RESTRICTED,
            "Failure [INSTALL_FAILED_ABORTED: User rejected permissions]" to
                AdbErrorCode.UNKNOWN,
            "java.lang.SecurityException: Permission denied" to AdbErrorCode.PM_RESTRICTED,
            "Permission denied" to AdbErrorCode.PM_RESTRICTED,
            "not allowed" to AdbErrorCode.PM_RESTRICTED,
            "some totally unknown failure" to AdbErrorCode.UNKNOWN,
        )
        for ((text, expected) in cases) {
            assertEquals("错误文案映射不匹配: $text", expected, AdbErrorClassifier.classifyInstallOutput(text))
        }
    }

    private fun runSingleInstall(
        file: File,
        allowDowngrade: Boolean,
        allowFallback: Boolean = true,
        splitName: String = "base.apk",
        pmInstallOutput: String = "Success\n",
        amStartOutput: String = "Starting: Intent { }\n",
        pmInstallExitCode: Int = 0,
        amStartExitCode: Int = 0,
        pmInstallAppendSentinel: Boolean = true,
        pmInstallTruncateSentinel: Boolean = false,
        amStartAppendSentinel: Boolean = true,
    ): Pair<AdbInstallResult, FakeAdbd> {
        val server = FakeAdbd(
            shellHandler = { cmd ->
                when {
                    cmd.startsWith("mkdir ") -> ShellReply(listOf(""))
                    cmd.startsWith("pm install ") -> ShellReply(
                        listOf(pmInstallOutput),
                        exitCode = pmInstallExitCode,
                        appendExitCodeSentinel = pmInstallAppendSentinel,
                        truncateExitCodeSentinel = pmInstallTruncateSentinel,
                    )
                    cmd.startsWith("am start ") -> ShellReply(
                        listOf(amStartOutput),
                        exitCode = amStartExitCode,
                        appendExitCodeSentinel = amStartAppendSentinel,
                    )
                    cmd.startsWith("rm -rf ") -> ShellReply(listOf(""))
                    else -> ShellReply(listOf(""))
                }
            },
        )
        val client = AdbClient("127.0.0.1", server.port, connectTimeoutMs = 1_000)
        try {
            client.connect()
            val result = AdbInstaller.installApks(
                client = client,
                parts = listOf(AdbApkPart(splitName, file, file.length())),
                allowDowngrade = allowDowngrade,
                allowFallback = allowFallback,
            )
            client.close()
            server.awaitDone(1_000)
            server.close()
            return result to server
        } catch (t: Throwable) {
            client.close()
            server.close()
            throw t
        }
    }

    private fun extractRemoteDir(server: FakeAdbd): String {
        val mkdir = server.shellCommands.firstOrNull { it.startsWith("mkdir -p ") }
            ?: throw AssertionError("未找到 mkdir 命令: ${server.shellCommands}")
        return mkdir.removePrefix("mkdir -p ")
    }

    private fun deviceInfoHandler(props: Map<String, String>): (String) -> ShellReply {
        return { command ->
            val regex = Regex("echo (\\S+); getprop ([^;\\s]+)")
            val out = StringBuilder()
            for (match in regex.findAll(command)) {
                val marker = match.groupValues[1]
                val prop = match.groupValues[2].trim()
                out.append(marker).append('\n')
                out.append(props[prop].orEmpty()).append('\n')
            }
            ShellReply(listOf(out.toString()))
        }
    }

    private fun tempFile(name: String, size: Int, seed: Int): File {
        val file = File(tempFolder.root, name)
        val bytes = ByteArray(size) { index ->
            ((index * 31 + seed * 17) and 0xff).toByte()
        }
        file.writeBytes(bytes)
        return file
    }

    private fun sha256(bytes: ByteArray): ByteArray {
        return MessageDigest.getInstance("SHA-256").digest(bytes)
    }

    private fun expectAdbError(expected: AdbErrorCode, block: () -> Unit): AdbException {
        try {
            block()
        } catch (e: AdbException) {
            assertEquals("错误码不匹配: ${e.message}", expected, e.errorCode)
            return e
        }
        throw AssertionError("预期抛出 AdbException($expected) 但成功返回")
    }

    private fun readLeInt(bytes: ByteArray, offset: Int): Int {
        return (bytes[offset].toInt() and 0xff) or
            ((bytes[offset + 1].toInt() and 0xff) shl 8) or
            ((bytes[offset + 2].toInt() and 0xff) shl 16) or
            ((bytes[offset + 3].toInt() and 0xff) shl 24)
    }
}
