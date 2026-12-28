package com.logiconsole.xpcarinfo.net.apk

import android.content.ContentResolver
import android.content.Context
import android.content.pm.ApplicationInfo
import android.content.pm.PackageInfo
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.provider.OpenableColumns
import java.io.File
import java.io.FileOutputStream
import java.io.IOException
import java.io.InputStream
import java.nio.file.Files
import java.util.UUID
import java.util.concurrent.atomic.AtomicBoolean

data class ApkArchiveInfo(
    val packageName: String?,
    val label: String?,
    val versionName: String?,
    val longVersionCode: Long?,
    val minSdkVersion: Int?,
    val sizeBytes: Long,
    val filePath: String,
    val abiScan: AbiScanResult,
)

data class CopyApkResult(
    val file: File?,
    val bytesCopied: Long,
    val error: String? = null,
    val cancelled: Boolean = false,
) {
    val isSuccess: Boolean get() = file != null && error == null && !cancelled
}

/**
 * 本地 APK 元数据读取与外部 URI/SAF 安全落盘。
 *
 * 纯 JVM 可测的校验逻辑（ZIP 魔数、缓存过期、缓存清理、流式拷贝核心）放在本对象里，
 * 不触发任何 Android API 调用。
 */
object ApkFileInspector {
    const val CACHE_SUBDIR = "adb_push"
    const val DEFAULT_MAX_BYTES = 1024L * 1024L * 1024L
    const val DEFAULT_CACHE_MAX_AGE_MS = 24L * 60L * 60L * 1000L
    private const val DISK_SPACE_RESERVE_BYTES = 16L * 1024L * 1024L

    fun inspectApk(context: Context, file: File): ApkArchiveInfo? =
        inspectApk(context.packageManager, file)

    fun inspectApk(packageManager: PackageManager, file: File): ApkArchiveInfo? {
        val exists = try {
            file.exists() && file.isFile && file.canRead()
        } catch (_: SecurityException) {
            false
        }
        if (!exists) return null
        return try {
            val absolutePath = file.absolutePath
            val info = packageArchiveInfo(packageManager, absolutePath) ?: return null
            val appInfo: ApplicationInfo? = info.applicationInfo
            if (appInfo != null) {
                appInfo.sourceDir = absolutePath
                appInfo.publicSourceDir = absolutePath
            }
            val packageName = info.packageName
            val label = appInfo?.let { ai ->
                try {
                    packageManager.getApplicationLabel(ai).toString()
                } catch (_: Exception) {
                    try {
                        ai.loadLabel(packageManager).toString()
                    } catch (_: Exception) {
                        null
                    }
                }
            }?.takeIf { it.isNotBlank() } ?: packageName
            val versionName = info.versionName
            val longVersionCode = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
                info.longVersionCode
            } else {
                @Suppress("DEPRECATION")
                info.versionCode.toLong()
            }
            ApkArchiveInfo(
                packageName = packageName,
                label = label,
                versionName = versionName,
                longVersionCode = longVersionCode,
                minSdkVersion = appInfo?.minSdkVersion,
                sizeBytes = file.length(),
                filePath = absolutePath,
                abiScan = ApkAbiParser.scanFile(file),
            )
        } catch (_: Exception) {
            null
        }
    }

    @Suppress("DEPRECATION")
    private fun packageArchiveInfo(packageManager: PackageManager, path: String): PackageInfo? {
        return if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            packageManager.getPackageArchiveInfo(path, PackageManager.PackageInfoFlags.of(0))
        } else {
            packageManager.getPackageArchiveInfo(path, 0)
        }
    }

    /**
     * 流式把外部 URI 拷贝到 `cacheDir/adb_push/<uuid>.apk`。
     *
     * 目录校验与写入限额由纯 JVM 核心 [copyStreamToCache] 统一执行：
     * ZIP 魔数、大小上限、磁盘余额（先扣预留 16MB）、取消标记。
     */
    fun copyUriToCache(
        contentResolver: ContentResolver,
        uri: Uri,
        cacheDir: File,
        maxBytes: Long = DEFAULT_MAX_BYTES,
        isCancelled: () -> Boolean = { false },
    ): CopyApkResult {
        if (maxBytes <= 0L) {
            return CopyApkResult(null, 0L, error = "maxBytes 必须大于 0")
        }
        if (isCancelled()) {
            return CopyApkResult(null, 0L, error = "已取消", cancelled = true)
        }
        val dir = resolveCacheDir(cacheDir, createIfMissing = true)
            ?: return CopyApkResult(null, 0L, error = "缓存目录不可用或为符号链接")
        val usableSpace = try {
            dir.usableSpace
        } catch (_: Exception) {
            0L
        }
        val knownSize = queryKnownSize(contentResolver, uri)
        val input = try {
            contentResolver.openInputStream(uri)
        } catch (e: SecurityException) {
            return CopyApkResult(null, 0L, error = "无权限读取所选文件: ${e.message ?: ""}")
        } catch (e: Exception) {
            return CopyApkResult(null, 0L, error = "无法打开所选文件的输入流: ${e.message ?: ""}")
        } ?: return CopyApkResult(null, 0L, error = "无法打开所选文件的输入流")

        return copyStreamToCache(
            input = input,
            cacheDir = cacheDir,
            declaredSizeBytes = knownSize,
            usableSpaceBytes = usableSpace,
            maxBytes = maxBytes,
            reserveBytes = DISK_SPACE_RESERVE_BYTES,
            isCancelled = isCancelled,
        )
    }

    fun copyUriToCache(
        contentResolver: ContentResolver,
        uri: Uri,
        cacheDir: File,
        maxBytes: Long,
        cancelled: AtomicBoolean,
    ): CopyApkResult = copyUriToCache(contentResolver, uri, cacheDir, maxBytes) { cancelled.get() }

    /**
     * 纯 JVM 流式拷贝核心。
     *
     * 可用写入预算按减法计算：`availableBudget = usableSpaceBytes - reserveBytes`，
     * `effectiveLimit = minOf(maxBytes, availableBudget)`，避免加法溢出；文件头与
     * 每个数据块写入前都校验不超过 `effectiveLimit`。输入流关闭纳入受保护阶段，
     * 关闭成功后才做最终取消检查与 rename；失败/取消/异常一律清理未提交文件。
     */
    fun copyStreamToCache(
        input: InputStream,
        cacheDir: File,
        declaredSizeBytes: Long?,
        usableSpaceBytes: Long,
        maxBytes: Long = DEFAULT_MAX_BYTES,
        reserveBytes: Long = DISK_SPACE_RESERVE_BYTES,
        isCancelled: () -> Boolean = { false },
    ): CopyApkResult = copyStreamInternal(
        stream = input,
        cacheDir = cacheDir,
        declaredSizeBytes = declaredSizeBytes,
        usableSpaceBytes = usableSpaceBytes,
        maxBytes = maxBytes,
        reserveBytes = reserveBytes,
        isCancelled = isCancelled,
    )

    private fun copyStreamInternal(
        stream: InputStream,
        cacheDir: File,
        declaredSizeBytes: Long?,
        usableSpaceBytes: Long,
        maxBytes: Long,
        reserveBytes: Long,
        isCancelled: () -> Boolean,
    ): CopyApkResult {
        if (maxBytes <= 0L) {
            return closeAndFail(stream, "maxBytes 必须大于 0")
        }
        if (reserveBytes < 0L) {
            return closeAndFail(stream, "reserveBytes 不能为负")
        }
        val outputDir = resolveCacheDir(cacheDir, createIfMissing = true)
            ?: return closeAndFail(stream, "缓存目录不可用或为符号链接")
        if (isCancelled()) {
            return closeAndFail(stream, "已取消", cancelled = true)
        }
        if (usableSpaceBytes <= reserveBytes) {
            return closeAndFail(stream, "缓存目录可用空间不足")
        }
        val availableBudget = usableSpaceBytes - reserveBytes
        val effectiveLimit = minOf(maxBytes, availableBudget)
        if (effectiveLimit <= 0L) {
            return closeAndFail(stream, "缓存目录可用空间不足")
        }
        val declared = declaredSizeBytes?.takeIf { it >= 0L }
        val sizeError = "文件大小超出可用空间或大小上限（上限 $effectiveLimit 字节）"
        if (declared != null && declared > effectiveLimit) {
            return closeAndFail(stream, sizeError)
        }

        val id = UUID.randomUUID().toString()
        val target = File(outputDir, "$id.apk")
        val part = File(outputDir, "$id.apk.part")
        var total = 0L
        var committed = false
        var inputClosed = false
        var outcome: CopyApkResult? = null

        fun cleanup() {
            deleteCacheFile(part, outputDir)
            deleteCacheFile(target, outputDir)
        }

        try {
            val header = ByteArray(4)
            val headerLen = readUpTo(stream, header, 4)
            if (headerLen < 4 || !isZipMagic(header, headerLen)) {
                outcome = CopyApkResult(null, 0L, error = "所选文件不是有效的 APK/ZIP 文件")
            } else if (headerLen.toLong() > effectiveLimit) {
                outcome = CopyApkResult(null, 0L, error = sizeError)
            } else if (isCancelled()) {
                outcome = CopyApkResult(null, 0L, error = "已取消", cancelled = true)
            } else {
                // P2-2：读完文件头后复核目录仍是校验时得到的 expected。
                val dirAfterHeader = resolveCacheDir(cacheDir, createIfMissing = false)
                if (dirAfterHeader == null || dirAfterHeader != outputDir) {
                    outcome = CopyApkResult(null, 0L, error = "缓存目录在校验后被替换，已中止")
                } else {
                    FileOutputStream(part).use { output ->
                        output.write(header, 0, headerLen)
                        total = headerLen.toLong()
                        val buffer = ByteArray(64 * 1024)
                        while (outcome == null) {
                            if (isCancelled()) {
                                outcome = CopyApkResult(null, total, error = "已取消", cancelled = true)
                                break
                            }
                            val read = stream.read(buffer)
                            if (read < 0) break
                            if (read == 0) continue
                            if (isCancelled()) {
                                outcome = CopyApkResult(null, total, error = "已取消", cancelled = true)
                                break
                            }
                            val remaining = effectiveLimit - total
                            if (read.toLong() > remaining) {
                                outcome = CopyApkResult(null, total, error = sizeError)
                                break
                            }
                            output.write(buffer, 0, read)
                            total += read
                        }
                    }
                }
            }

            // 输入流关闭属于受保护复制阶段：close 失败也转为失败结果并清理 .part。
            if (outcome == null) {
                try {
                    stream.close()
                    inputClosed = true
                } catch (e: IOException) {
                    outcome = CopyApkResult(null, total, error = "关闭输入流失败: ${e.message ?: ""}")
                } catch (e: RuntimeException) {
                    outcome = CopyApkResult(null, total, error = "关闭输入流失败: ${e.message ?: ""}")
                }
            }
            if (outcome == null && isCancelled()) {
                outcome = CopyApkResult(null, total, error = "已取消", cancelled = true)
            }
            if (outcome == null) {
                // P2-2：提交 rename 前再次复核目录。
                val dirBeforeCommit = resolveCacheDir(cacheDir, createIfMissing = false)
                if (dirBeforeCommit == null || dirBeforeCommit != outputDir) {
                    outcome = CopyApkResult(null, total, error = "缓存目录在校验后被替换，已中止")
                }
            }
            if (outcome == null) {
                try {
                    if (part.renameTo(target)) {
                        committed = true
                    } else {
                        outcome = CopyApkResult(null, total, error = "保存缓存 APK 失败")
                    }
                } catch (e: Exception) {
                    outcome = CopyApkResult(null, total, error = "保存缓存 APK 失败: ${e.message ?: ""}")
                }
            }
        } catch (e: SecurityException) {
            outcome = CopyApkResult(null, total, error = "无权限读取所选文件: ${e.message ?: ""}")
        } catch (e: IOException) {
            outcome = CopyApkResult(null, total, error = "读取/写入 APK 失败: ${e.message ?: ""}")
        } catch (e: Exception) {
            outcome = CopyApkResult(null, total, error = "拷贝 APK 失败: ${e.message ?: ""}")
        } finally {
            if (!inputClosed) {
                try {
                    stream.close()
                } catch (_: Exception) {
                    // 失败路径关闭异常不覆盖已经确定的失败结果
                }
            }
            if (!committed) cleanup()
        }

        return if (committed) {
            CopyApkResult(target, total)
        } else {
            outcome ?: CopyApkResult(null, total, error = "拷贝 APK 失败")
        }
    }

    private fun closeAndFail(
        input: InputStream,
        error: String,
        cancelled: Boolean = false,
    ): CopyApkResult {
        try {
            input.close()
        } catch (_: Exception) {
            // 已是失败路径，忽略 close 异常
        }
        return CopyApkResult(null, 0L, error = error, cancelled = cancelled)
    }

    /** 仅在文件规范父目录仍等于已验证的 expected 时删除，避免目录被替换后误删外部文件。 */
    private fun deleteCacheFile(file: File, expectedDir: File) {
        try {
            if (!file.exists()) return
            val parentCanonical = file.canonicalFile.parentFile ?: return
            val expectedCanonical = expectedDir.canonicalFile
            if (parentCanonical == expectedCanonical) file.delete()
        } catch (_: Exception) {
            // 清理失败不扩散
        }
    }

    /**
     * 清理 `cacheDir/adb_push/` 下超过 [maxAgeMs] 的残留 `.apk` / `.part` 文件，
     * 返回清理数量。目录不存在返回 0，绝不删目录外文件，绝不抛异常。
     */
    fun cleanupCache(
        cacheDir: File,
        maxAgeMs: Long = DEFAULT_CACHE_MAX_AGE_MS,
        nowMs: Long = System.currentTimeMillis(),
    ): Int {
        return try {
            // resolveCacheDir 返回的就是校验时刻的 expected 规范路径；后续不再重算基准。
            val expectedDir = resolveCacheDir(cacheDir, createIfMissing = false) ?: return 0
            val files = expectedDir.listFiles() ?: return 0
            var removed = 0
            for (file in files) {
                try {
                    if (file.isDirectory) continue
                    val name = file.name
                    if (!name.endsWith(".apk") && !name.endsWith(".part")) continue
                    val parentCanonical = try {
                        file.canonicalFile.parentFile
                    } catch (_: Exception) {
                        null
                    }
                    if (parentCanonical != expectedDir) continue
                    if (!isExpired(file.lastModified(), nowMs, maxAgeMs)) continue
                    if (file.delete()) removed++
                } catch (_: Exception) {
                    // 单个文件失败不影响其他文件
                }
            }
            removed
        } catch (_: Exception) {
            0
        }
    }

    /** 校验 4 字节 ZIP 魔数：本地文件头 `50 4B 03 04` 或空归档 `50 4B 05 06`。 */
    fun isZipMagic(header: ByteArray, length: Int = header.size): Boolean {
        if (length < 4 || header.size < 4) return false
        val b0 = header[0].toInt() and 0xFF
        val b1 = header[1].toInt() and 0xFF
        val b2 = header[2].toInt() and 0xFF
        val b3 = header[3].toInt() and 0xFF
        if (b0 != 0x50 || b1 != 0x4B) return false
        return (b2 == 0x03 && b3 == 0x04) || (b2 == 0x05 && b3 == 0x06)
    }

    fun hasZipMagic(header: ByteArray?): Boolean =
        header != null && isZipMagic(header, header.size)

    /** 判断文件最后修改时间距 [nowMs] 是否超过 [maxAgeMs]；未来时间不算过期。 */
    fun isExpired(lastModifiedMs: Long, nowMs: Long, maxAgeMs: Long): Boolean {
        if (maxAgeMs < 0L) return false
        if (lastModifiedMs > nowMs) return false
        return nowMs - lastModifiedMs > maxAgeMs
    }

    /**
     * 严格解析 `cacheDir/adb_push`：要求 `cacheDir` 规范化为已存在目录，目录规范路径
     * 必须等于 `File(cacheDir.canonicalFile, "adb_push")`，且 `adb_push` 本身不能是
     * 符号链接；任何路径规范化异常或越界都返回 null。
     */
    private fun resolveCacheDir(cacheDir: File, createIfMissing: Boolean): File? {
        return try {
            val cacheCanonical = cacheDir.canonicalFile
            if (!cacheCanonical.exists() || !cacheCanonical.isDirectory) return null
            val expected = File(cacheCanonical, CACHE_SUBDIR)
            val rawDir = File(cacheDir, CACHE_SUBDIR)
            if (Files.isSymbolicLink(rawDir.toPath())) return null
            if (Files.isSymbolicLink(expected.toPath())) return null
            if (!expected.exists()) {
                if (!createIfMissing) return null
                if (!expected.mkdirs()) return null
                if (Files.isSymbolicLink(expected.toPath())) return null
            }
            if (!expected.isDirectory) return null
            if (expected.canonicalFile != expected) return null
            if (rawDir.exists() && rawDir.canonicalFile != expected) return null
            expected
        } catch (_: Exception) {
            null
        }
    }

    private fun queryKnownSize(contentResolver: ContentResolver, uri: Uri): Long? {
        return try {
            contentResolver.query(uri, arrayOf(OpenableColumns.SIZE), null, null, null)?.use { cursor ->
                if (!cursor.moveToFirst()) return@use null
                val index = cursor.getColumnIndex(OpenableColumns.SIZE)
                if (index < 0 || cursor.isNull(index)) {
                    null
                } else {
                    cursor.getLong(index).takeIf { it >= 0L }
                }
            }
        } catch (_: Exception) {
            null
        }
    }

    private fun readUpTo(input: InputStream, buffer: ByteArray, max: Int): Int {
        var total = 0
        while (total < max) {
            val read = input.read(buffer, total, max - total)
            if (read <= 0) break
            total += read
        }
        return total
    }
}
