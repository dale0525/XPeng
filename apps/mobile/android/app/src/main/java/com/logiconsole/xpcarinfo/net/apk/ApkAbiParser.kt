package com.logiconsole.xpcarinfo.net.apk

import java.io.File
import java.util.zip.ZipFile

/** APK 原生库扫描结果。 */
data class AbiScanResult(
    val abis: List<String>,
    val isPureJava: Boolean,
    val complete: Boolean,
    val scannedFiles: Int = 0,
    val failedFiles: List<String> = emptyList(),
)

/**
 * 从 APK（含 split 分包）的 `lib/<abi>/<name>.so` 条目提取 ABI 列表。
 *
 * 必须使用 [ZipFile] 读取中央目录（禁止 `ZipInputStream` 顺序扫本地文件）。
 * 完整性优先：文件缺失/损坏/为空或打开失败时 `complete=false` 且 `isPureJava=false`，
 * 绝不把扫描不完整误判成纯 Java。
 */
object ApkAbiParser {
    private val SO_ENTRY_REGEX = Regex("^lib/([^/]+)/.+\\.so$")

    // 常见 ABI 优先序；未知 ABI 排后面并按字典序稳定输出。
    private val ABI_PRIORITY = listOf("arm64-v8a", "armeabi-v7a", "armeabi", "x86_64", "x86")
    private val ABI_ORDER = ABI_PRIORITY.withIndex().associate { (index, abi) -> abi to index }

    fun scanFile(file: File): AbiScanResult = scanFiles(listOf(file))

    /**
     * 按「base.apk + 已声明 split 路径」扫描 ABI，并保留路径缺失事实。
     *
     * - `sourceDir` 为 null/空白视为 base 缺失；
     * - `splitSourceDirs` 为 null 才是「无分包」；数组内 null/空白项保留为缺失声明；
     * - base 缺失或任一已声明 split 缺失/空白时强制 `complete=false, isPureJava=false`，
     *   但保留其他合法文件已发现的 [AbiScanResult.abis] 供参考。
     */
    fun scanDeclaredApks(sourceDir: String?, splitSourceDirs: List<String?>?): AbiScanResult {
        val missingPaths = ArrayList<String>()
        val validFiles = ArrayList<File>()

        val basePath = sourceDir?.trim()
        if (basePath.isNullOrEmpty()) {
            missingPaths.add("<missing-base.apk>")
        } else {
            validFiles.add(File(basePath))
        }

        if (splitSourceDirs != null) {
            for ((index, raw) in splitSourceDirs.withIndex()) {
                val path = raw?.trim()
                if (path.isNullOrEmpty()) {
                    missingPaths.add("<missing-split-$index.apk>")
                } else {
                    validFiles.add(File(path))
                }
            }
        }

        val partial = if (validFiles.isEmpty()) {
            AbiScanResult(
                abis = emptyList(),
                isPureJava = false,
                complete = false,
                scannedFiles = 0,
                failedFiles = emptyList(),
            )
        } else {
            scanFiles(validFiles)
        }

        val failed = ArrayList<String>(missingPaths)
        failed.addAll(partial.failedFiles)
        val complete = failed.isEmpty() && validFiles.isNotEmpty()
        return partial.copy(
            isPureJava = complete && partial.abis.isEmpty(),
            complete = complete,
            failedFiles = failed,
        )
    }

    fun scanFiles(files: Collection<File>): AbiScanResult {
        if (files.isEmpty()) {
            return AbiScanResult(
                abis = emptyList(),
                isPureJava = false,
                complete = false,
                scannedFiles = 0,
                failedFiles = emptyList(),
            )
        }

        val abis = LinkedHashSet<String>()
        val failedFiles = ArrayList<String>()
        var scannedFiles = 0

        for (file in files) {
            val readable = try {
                file.exists() && file.isFile && file.canRead() && file.length() > 0L
            } catch (_: SecurityException) {
                false
            }
            if (!readable) {
                failedFiles.add(file.path)
                continue
            }
            try {
                ZipFile(file).use { zip ->
                    val entries = zip.entries()
                    while (entries.hasMoreElements()) {
                        val entry = entries.nextElement()
                        if (entry.isDirectory) continue
                        val name = entry.name
                        if (name.isEmpty() || name.endsWith("/")) continue
                        val match = SO_ENTRY_REGEX.matchEntire(name) ?: continue
                        val abi = match.groupValues[1].trim()
                        if (abi.isEmpty()) continue
                        val baseName = name.substringAfterLast('/')
                        if (baseName == ".so" || !baseName.endsWith(".so")) continue
                        abis.add(abi)
                    }
                }
                scannedFiles++
            } catch (_: Exception) {
                // IOException / ZipException / SecurityException 等一律按该文件损坏处理
                failedFiles.add(file.path)
            }
        }

        val sortedAbis = abis.sortedWith(
            compareBy<String> { ABI_ORDER[it] ?: Int.MAX_VALUE }.thenBy { it },
        )
        val complete = failedFiles.isEmpty()
        return AbiScanResult(
            abis = sortedAbis,
            isPureJava = complete && sortedAbis.isEmpty(),
            complete = complete,
            scannedFiles = scannedFiles,
            failedFiles = failedFiles,
        )
    }
}
