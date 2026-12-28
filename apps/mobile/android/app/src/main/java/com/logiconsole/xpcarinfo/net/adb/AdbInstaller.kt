package com.logiconsole.xpcarinfo.net.adb

import java.io.File
import java.security.SecureRandom
import java.util.Locale

data class AdbApkPart(val splitName: String, val file: File, val sizeBytes: Long)

data class AdbDeviceInfo(
    val model: String,
    val manufacturer: String,
    val androidRelease: String,
    val sdkInt: Int,
    val abis: List<String>,
)

sealed class AdbInstallResult {
    data class Success(val rawOutput: String) : AdbInstallResult()
    data class FallbackLaunched(val remotePath: String, val rawOutput: String) : AdbInstallResult()
    data class Failure(
        val errorCode: AdbErrorCode,
        val detail: String,
        val rawOutput: String = "",
    ) : AdbInstallResult()
}

object AdbInstaller {

    private const val REMOTE_TMP_ROOT = "/data/local/tmp"
    private const val FALLBACK_DIR = "/sdcard/Download"
    private const val CLEANUP_TIMEOUT_MS = 4_000L

    private const val MARKER_MODEL = "__XP_MODEL__"
    private const val MARKER_MANUFACTURER = "__XP_MANUFACTURER__"
    private const val MARKER_RELEASE = "__XP_RELEASE__"
    private const val MARKER_SDK = "__XP_SDK__"
    private const val MARKER_ABILIST = "__XP_ABILIST__"
    private const val MARKER_ABI = "__XP_ABI__"
    private const val MARKER_ADB_SECURE = "__XP_ADB_SECURE__"

    private val random = SecureRandom()

    private val SUCCESS_ONLY_LINE = Regex("(?m)^Success[ \\t]*$")
    private val SUCCESS_PREFIX_LINE = Regex("(?m)^Success\\b")
    private val CREATE_SESSION_LINE = Regex("(?m)^Success: created install session \\[(\\d+)\\][ \\t]*$")

    private data class CommandResult(val output: String, val exitCode: Int?)

    fun readDeviceInfo(client: AdbClient): AdbDeviceInfo {
        val command = buildString {
            append("echo ").append(MARKER_MODEL).append("; getprop ro.product.model; ")
            append("echo ").append(MARKER_MANUFACTURER).append("; getprop ro.product.manufacturer; ")
            append("echo ").append(MARKER_RELEASE).append("; getprop ro.build.version.release; ")
            append("echo ").append(MARKER_SDK).append("; getprop ro.build.version.sdk; ")
            append("echo ").append(MARKER_ABILIST).append("; getprop ro.product.cpu.abilist; ")
            append("echo ").append(MARKER_ABI).append("; getprop ro.product.cpu.abi; ")
            append("echo ").append(MARKER_ADB_SECURE).append("; getprop ro.adb.secure")
        }
        val output = client.shell(command).output
        val markers = listOf(
            MARKER_MODEL,
            MARKER_MANUFACTURER,
            MARKER_RELEASE,
            MARKER_SDK,
            MARKER_ABILIST,
            MARKER_ABI,
            MARKER_ADB_SECURE,
        )
        val parsed = parseMarkedValues(output, markers.toSet())
        val values = if (parsed.containsKey(MARKER_MODEL)) {
            parsed
        } else {
            // 兼容只回显原始 7 行属性值、不执行 echo 标记的简化 shell 实现。
            parsePlainPropertyLines(output, markers)
        }

        val abilist = values[MARKER_ABILIST].orEmpty()
            .split(',')
            .map { it.trim() }
            .filter { it.isNotEmpty() }
        val abis = if (abilist.isNotEmpty()) {
            abilist
        } else {
            val abi = values[MARKER_ABI].orEmpty().trim()
            if (abi.isNotEmpty()) listOf(abi) else emptyList()
        }

        return AdbDeviceInfo(
            model = values[MARKER_MODEL].orEmpty().trim(),
            manufacturer = values[MARKER_MANUFACTURER].orEmpty().trim(),
            androidRelease = values[MARKER_RELEASE].orEmpty().trim(),
            sdkInt = values[MARKER_SDK].orEmpty().trim().toIntOrNull() ?: 0,
            abis = abis,
        )
    }

    fun installApks(
        client: AdbClient,
        parts: List<AdbApkPart>,
        allowDowngrade: Boolean = false,
        allowFallback: Boolean = true,
        onProgress: ((bytesSent: Long, totalBytes: Long) -> Unit)? = null,
        isCancelled: (() -> Boolean)? = null,
    ): AdbInstallResult {
        if (parts.isEmpty()) {
            return AdbInstallResult.Failure(AdbErrorCode.INVALID_APK, "未提供任何 APK 分片")
        }
        for (part in parts) {
            if (!part.file.exists() || !part.file.isFile || !part.file.canRead()) {
                return AdbInstallResult.Failure(
                    AdbErrorCode.INVALID_APK,
                    "APK 文件不存在或不可读: ${part.file.path}",
                )
            }
            if (part.sizeBytes < 0L) {
                return AdbInstallResult.Failure(
                    AdbErrorCode.INVALID_APK,
                    "APK 文件大小非法: ${part.file.path}",
                )
            }
        }

        val id = randomHexId()
        val remoteDir = "$REMOTE_TMP_ROOT/xp_push_$id"
        val remotePaths = parts.indices.map { "$remoteDir/$it.apk" }
        val totalBytes = parts.sumOf { it.sizeBytes }

        try {
            if (isCancelled?.invoke() == true) {
                return AdbInstallResult.Failure(AdbErrorCode.CANCELLED, "安装已取消")
            }

            client.shell("mkdir -p $remoteDir")

            var sentBase = 0L
            for ((index, part) in parts.withIndex()) {
                if (isCancelled?.invoke() == true) {
                    return AdbInstallResult.Failure(AdbErrorCode.CANCELLED, "安装已取消")
                }
                val base = sentBase
                client.push(
                    file = part.file,
                    remotePath = remotePaths[index],
                    onProgress = { sent, _ ->
                        onProgress?.invoke(base + sent, totalBytes)
                    },
                    isCancelled = isCancelled,
                )
                sentBase += part.sizeBytes
            }

            if (isCancelled?.invoke() == true) {
                return AdbInstallResult.Failure(AdbErrorCode.CANCELLED, "安装已取消")
            }

            return if (parts.size == 1) {
                installSingle(
                    client = client,
                    part = parts[0],
                    remotePath = remotePaths[0],
                    id = id,
                    allowDowngrade = allowDowngrade,
                    allowFallback = allowFallback,
                    isCancelled = isCancelled,
                )
            } else {
                installSplit(
                    client = client,
                    parts = parts,
                    remotePaths = remotePaths,
                    allowDowngrade = allowDowngrade,
                    isCancelled = isCancelled,
                )
            }
        } catch (e: AdbException) {
            val code = if (isCancelled?.invoke() == true) AdbErrorCode.CANCELLED else e.errorCode
            return AdbInstallResult.Failure(code, e.message)
        } catch (e: Throwable) {
            val code = if (isCancelled?.invoke() == true) {
                AdbErrorCode.CANCELLED
            } else {
                AdbErrorClassifier.classifyThrowable(e)
            }
            return AdbInstallResult.Failure(code, e.message ?: e.toString())
        } finally {
            try {
                client.shell("rm -rf $remoteDir", timeoutMs = CLEANUP_TIMEOUT_MS, ignoreCancel = true)
            } catch (_: Throwable) {
                // 清理失败不能覆盖真实安装结果。
            }
        }
    }

    private fun installSingle(
        client: AdbClient,
        part: AdbApkPart,
        remotePath: String,
        id: String,
        allowDowngrade: Boolean,
        allowFallback: Boolean,
        isCancelled: (() -> Boolean)?,
    ): AdbInstallResult {
        val command = buildString {
            append("pm install -r -t")
            if (allowDowngrade) append(" -d")
            append(' ').append(remotePath)
        }
        val pm = runShell(client, command)
        if (isPmInstallSuccess(pm)) {
            return AdbInstallResult.Success(pm.output)
        }

        val errorCode = AdbErrorClassifier.classifyInstallOutput(pm.output)
        if (errorCode != AdbErrorCode.PM_RESTRICTED || !allowFallback) {
            return AdbInstallResult.Failure(errorCode, pm.output.trim().ifEmpty { "pm install 失败" }, pm.output)
        }
        if (isCancelled?.invoke() == true) {
            return AdbInstallResult.Failure(AdbErrorCode.CANCELLED, "安装已取消", pm.output)
        }

        val fallbackPath = "$FALLBACK_DIR/xp_push_$id.apk"
        return try {
            client.push(
                file = part.file,
                remotePath = fallbackPath,
                isCancelled = isCancelled,
            )
            if (isCancelled?.invoke() == true) {
                return AdbInstallResult.Failure(AdbErrorCode.CANCELLED, "安装已取消", pm.output)
            }
            val amCommand = "am start -a android.intent.action.VIEW -d file://$fallbackPath " +
                "-t application/vnd.android.package-archive"
            val am = runShell(client, amCommand)
            if (!isAmStartSuccess(am)) {
                val amCode = AdbErrorClassifier.classifyInstallOutput(am.output).let {
                    if (it == AdbErrorCode.UNKNOWN) AdbErrorCode.PM_RESTRICTED else it
                }
                AdbInstallResult.Failure(amCode, am.output.trim().ifEmpty { "am start 失败" }, am.output)
            } else {
                AdbInstallResult.FallbackLaunched(fallbackPath, am.output)
            }
        } catch (e: AdbException) {
            val code = if (isCancelled?.invoke() == true) AdbErrorCode.CANCELLED else e.errorCode
            AdbInstallResult.Failure(code, e.message, pm.output)
        } catch (e: Throwable) {
            val code = if (isCancelled?.invoke() == true) {
                AdbErrorCode.CANCELLED
            } else {
                AdbErrorClassifier.classifyThrowable(e)
            }
            AdbInstallResult.Failure(code, e.message ?: e.toString(), pm.output)
        }
    }

    private fun installSplit(
        client: AdbClient,
        parts: List<AdbApkPart>,
        remotePaths: List<String>,
        allowDowngrade: Boolean,
        isCancelled: (() -> Boolean)?,
    ): AdbInstallResult {
        val totalBytes = parts.sumOf { it.sizeBytes }
        val createCommand = buildString {
            append("pm install-create -S ").append(totalBytes).append(" -r")
            if (allowDowngrade) append(" -d")
        }
        val create = runShell(client, createCommand)
        val sessionId = parseCreateSessionId(create)
            ?: return AdbInstallResult.Failure(
                AdbErrorClassifier.classifyInstallOutput(create.output),
                create.output.trim().ifEmpty { "pm install-create 未返回合法 sessionId" },
                create.output,
            )

        var committed = false
        var lastOutput = create.output
        try {
            for ((index, part) in parts.withIndex()) {
                if (isCancelled?.invoke() == true) {
                    return AdbInstallResult.Failure(AdbErrorCode.CANCELLED, "安装已取消", lastOutput)
                }
                val writeCommand = "pm install-write -S ${part.sizeBytes} $sessionId " +
                    "$index.apk ${remotePaths[index]}"
                val write = runShell(client, writeCommand)
                lastOutput = write.output
                if (!isPmCommandSuccess(write)) {
                    return AdbInstallResult.Failure(
                        AdbErrorClassifier.classifyInstallOutput(write.output),
                        write.output.trim().ifEmpty { "pm install-write 失败" },
                        write.output,
                    )
                }
            }

            if (isCancelled?.invoke() == true) {
                return AdbInstallResult.Failure(AdbErrorCode.CANCELLED, "安装已取消", lastOutput)
            }
            val commit = runShell(client, "pm install-commit $sessionId")
            lastOutput = commit.output
            if (!isPmCommandSuccess(commit)) {
                return AdbInstallResult.Failure(
                    AdbErrorClassifier.classifyInstallOutput(commit.output),
                    commit.output.trim().ifEmpty { "pm install-commit 失败" },
                    commit.output,
                )
            }
            committed = true
            return AdbInstallResult.Success(commit.output)
        } catch (e: AdbException) {
            val code = if (isCancelled?.invoke() == true) AdbErrorCode.CANCELLED else e.errorCode
            return AdbInstallResult.Failure(code, e.message, lastOutput)
        } catch (e: Throwable) {
            val code = if (isCancelled?.invoke() == true) {
                AdbErrorCode.CANCELLED
            } else {
                AdbErrorClassifier.classifyThrowable(e)
            }
            return AdbInstallResult.Failure(code, e.message ?: e.toString(), lastOutput)
        } finally {
            if (!committed) {
                try {
                    client.shell(
                        "pm install-abandon $sessionId",
                        timeoutMs = CLEANUP_TIMEOUT_MS,
                        ignoreCancel = true,
                    )
                } catch (_: Throwable) {
                    // 尽力放弃 session，不能覆盖真实错误。
                }
            }
        }
    }

    private fun runShell(client: AdbClient, command: String): CommandResult {
        val result = client.shell(command, captureExitCode = true)
        return CommandResult(result.output, result.exitCode)
    }

    private fun parseCreateSessionId(result: CommandResult): String? {
        if (!exitCodeOk(result.exitCode) || hasFailureMarker(result.output)) return null
        return CREATE_SESSION_LINE.find(result.output)?.groupValues?.get(1)
    }

    private fun isPmInstallSuccess(result: CommandResult): Boolean {
        return exitCodeOk(result.exitCode) &&
            SUCCESS_ONLY_LINE.containsMatchIn(result.output) &&
            !hasFailureMarker(result.output)
    }

    private fun isPmCommandSuccess(result: CommandResult): Boolean {
        return exitCodeOk(result.exitCode) &&
            SUCCESS_PREFIX_LINE.containsMatchIn(result.output) &&
            !hasFailureMarker(result.output)
    }

    private fun isAmStartSuccess(result: CommandResult): Boolean {
        if (!exitCodeOk(result.exitCode)) return false
        val lower = result.output.lowercase(Locale.US)
        val hasPositiveEvidence = Regex("(?m)^Starting:\\s*Intent\\b").containsMatchIn(result.output)
        return hasPositiveEvidence &&
            !lower.contains("error:") &&
            !lower.contains("exception") &&
            !lower.contains("not found") &&
            !lower.contains("unable to resolve") &&
            !lower.contains("permission denial") &&
            !lower.contains("warning: activity not started")
    }

    /** 安装各阶段必须拿到真实 0 退出码；哨兵缺失/截断（null）一律失败。 */
    private fun exitCodeOk(exitCode: Int?): Boolean = exitCode == 0

    private fun hasFailureMarker(output: String): Boolean {
        val lower = output.lowercase(Locale.US)
        return lower.contains("failure") || lower.contains("error:")
    }

    private fun parsePlainPropertyLines(output: String, markers: List<String>): Map<String, String> {
        val lines = output.replace("\r\n", "\n").replace('\r', '\n').split('\n')
        val result = HashMap<String, String>()
        for ((index, marker) in markers.withIndex()) {
            result[marker] = lines.getOrNull(index)?.trim().orEmpty()
        }
        return result
    }

    private fun parseMarkedValues(output: String, markers: Set<String>): Map<String, String> {
        val result = HashMap<String, String>()
        val lines = output.replace("\r\n", "\n").replace('\r', '\n').split('\n')
        var i = 0
        while (i < lines.size) {
            val marker = lines[i].trim()
            if (marker in markers) {
                result[marker] = lines.getOrNull(i + 1)?.trim().orEmpty()
                i += 2
            } else {
                i++
            }
        }
        return result
    }

    private fun randomHexId(): String {
        val bytes = ByteArray(6)
        random.nextBytes(bytes)
        val hex = "0123456789abcdef"
        val sb = StringBuilder(12)
        for (b in bytes) {
            val v = b.toInt() and 0xff
            sb.append(hex[v ushr 4])
            sb.append(hex[v and 0x0f])
        }
        return sb.toString()
    }
}

fun readDeviceInfo(client: AdbClient): AdbDeviceInfo = AdbInstaller.readDeviceInfo(client)

fun installApks(
    client: AdbClient,
    parts: List<AdbApkPart>,
    allowDowngrade: Boolean = false,
    allowFallback: Boolean = true,
    onProgress: ((bytesSent: Long, totalBytes: Long) -> Unit)? = null,
    isCancelled: (() -> Boolean)? = null,
): AdbInstallResult = AdbInstaller.installApks(
    client = client,
    parts = parts,
    allowDowngrade = allowDowngrade,
    allowFallback = allowFallback,
    onProgress = onProgress,
    isCancelled = isCancelled,
)
