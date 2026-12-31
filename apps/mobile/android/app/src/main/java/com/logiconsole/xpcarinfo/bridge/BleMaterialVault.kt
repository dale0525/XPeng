package com.logiconsole.xpcarinfo.bridge

import java.io.File
import java.io.IOException
import java.nio.file.AtomicMoveNotSupportedException
import java.nio.file.Files
import java.nio.file.StandardCopyOption
import java.nio.file.attribute.PosixFilePermissions
import java.security.MessageDigest
import javax.crypto.SecretKey

/**
 * BLE 登录材料（bleInfo / authDataList / verifyCode 等）的本地加密存储底座。
 *
 * 设计要点：
 * - 文件名统一是 `"${accountTag(uid)}_${sha256Hex("$uid:$vin")}.bin"`（accountTag = sha256(uid) 前 16 位），
 *   磁盘上不出现明文 uid/vin，且无需解密即可按账号短标签精确定位归属；
 * - 内层帧是 `"${sha256Hex(uid)}:$payloadJson"`，整体经 `AiSecretEnvelope`（AES-256-GCM）
 *   加密后以 `enc:v1:` 信封形态落盘；
 * - 依赖注入 `keyProvider`：生产注入 AndroidKeyStore 键（失败返回 null 不崩溃），
 *   单测注入 `SecretKeySpec`；写操作可选注入独立的 `writeKeyProvider`，用于只在写入时
 *   重建失效的共享 Keystore 别名；
 * - `pendingFile` 仅保存待清理的 16 位 hex `accountTag`（无明文 uid），用于删除失败后的重试
 *   与重登写入前的保护性清理；
 * - 读写/清理由类内锁串行化，原子落盘（同目录临时文件 + 原子 move），权限收紧到 owner-only。
 *
 * 本类不依赖 `android.util.Log`，绝不打印任何 uid/vin/明文/密文/密钥。
 */
class BleMaterialVault(
    private val dir: File,
    private val keyProvider: () -> SecretKey?,
    private val writeKeyProvider: (() -> SecretKey?)? = null,
    private val pendingFile: File = File(dir.parentFile ?: dir, "ble_materials_pending.txt"),
) {
    /**
     * 读取并解密指定车辆的材料。
     * 文件不存在、[IOException] 或 key 不可用都返回 null 且严禁删除文件；
     * 仅密文确认为损坏（[AiSecretEnvelope.OpenResult.Corrupt]）或内层 uid 前缀不匹配时安全擦除文件，
     * 临时解密故障（[AiSecretEnvelope.OpenResult.TransientError]）保留文件并返回 null。
     * 读文件前先检查 [pendingFile]：待清理账号的旧数据绝不装载，并尝试顺带排空。
     */
    @Synchronized
    fun read(uid: String, vin: String): String? {
        cleanupOrphanedTempFiles()
        val tag = accountTag(uid)
        val pending = try {
            readPendingTags()
        } catch (_: IOException) {
            // 无法确认是否待清理，严禁装载旧数据。
            return null
        }
        if (tag in pending) {
            purgeAccountFiles(tag)
            return null
        }
        val file = fileFor(uid, vin)
        if (!file.exists()) return null
        val key = resolveKey()
        if (key == null) return null
        val bytes = try {
            file.readBytes()
        } catch (_: IOException) {
            return null
        } catch (_: Exception) {
            return null
        }
        val envelope = String(bytes, Charsets.UTF_8)
        val prefix = "${sha256Hex(uid)}:"
        return when (val result = AiSecretEnvelope.openResult(envelope, key)) {
            is AiSecretEnvelope.OpenResult.Ok -> {
                val plain = result.plaintext
                if (!plain.startsWith(prefix)) {
                    eraseQuietly(file)
                    null
                } else {
                    plain.substring(prefix.length)
                }
            }
            AiSecretEnvelope.OpenResult.Corrupt -> {
                eraseQuietly(file)
                null
            }
            AiSecretEnvelope.OpenResult.TransientError -> null
        }
    }

    /** 加密并原子写入指定车辆的材料。参数非法抛 [IllegalArgumentException]，加密/落盘失败返回 false。 */
    @Synchronized
    fun write(uid: String, vin: String, payloadJson: String): Boolean {
        if (uid.isBlank() || vin.isBlank() || payloadJson.isEmpty()) {
            throw IllegalArgumentException("ble material argument is empty")
        }
        if (payloadJson.toByteArray(Charsets.UTF_8).size > MAX_PAYLOAD_BYTES) {
            throw IllegalArgumentException("ble material payload exceeds limit")
        }
        cleanupOrphanedTempFiles()
        val tag = accountTag(uid)
        if (!clearPendingTagBeforeWrite(tag)) return false
        val key = resolveKey(writeKeyProvider ?: keyProvider) ?: return false
        val framed = "${sha256Hex(uid)}:$payloadJson"
        val envelope = try {
            AiSecretEnvelope.seal(framed, key)
        } catch (_: Exception) {
            return false
        }
        return try {
            ensureDirectory()
            writeAtomically(fileFor(uid, vin), envelope.toByteArray(Charsets.UTF_8))
        } catch (_: Exception) {
            false
        }
    }

    /** 幂等删除指定车辆的加密文件；删除失败抛 [IOException]。 */
    @Synchronized
    fun delete(uid: String, vin: String): Boolean {
        val file = fileFor(uid, vin)
        if (!file.exists()) return true
        val removed = try {
            file.delete() || !file.exists()
        } catch (e: Exception) {
            throw IOException("vault_delete_failed", e)
        }
        if (!removed) throw IOException("vault_delete_failed")
        return true
    }

    /**
     * 清除某账号名下的全部材料文件。
     *
     * - 按 `accountTag(uid)_` 前缀精确定位，不依赖 key，绝不影响其他账号；
     * - 目录不可枚举时抛 `vault_list_failed`；
     * - 删除失败时把 accountTag 原子写入 [pendingFile] 并抛 [IOException] 通知上层。
     */
    @Synchronized
    fun clearForAccount(uid: String): Int {
        cleanupOrphanedTempFiles()
        val tag = accountTag(uid)
        val tagPrefix = "${tag}_"
        val files = try {
            listVaultFiles()
        } catch (e: IOException) {
            runCatching { addPendingTag(tag) }
            throw e
        }
        var deleted = 0
        var failed = false
        for (file in files) {
            if (!isVaultMaterialFileFor(file, tagPrefix)) continue
            if (!file.exists()) continue
            if (deleteIfExists(file)) deleted += 1 else failed = true
        }
        if (failed) {
            addPendingTag(tag)
            throw IOException("vault_clear_failed")
        }
        removePendingTag(tag)
        return deleted
    }

    /**
     * 重试清理 [pendingFile] 中记录的账号材料。
     *
     * - 读 pendingFile 的全部 accountTag，逐个删除 `${tag}_*.bin`；
     * - 全部删净的 tag 移出 pendingFile，任一失败则保留并最终抛 [IOException]；
     * - 目录存在但不可枚举时抛 `vault_list_failed`，绝不假成功返回 0。
     */
    @Synchronized
    fun retryPendingClears(): Int {
        cleanupOrphanedTempFiles()
        val tags = readPendingTags().toList()
        val files = listVaultFiles()
        if (tags.isEmpty()) return 0
        var deleted = 0
        var failed = false
        val remaining = mutableListOf<String>()
        for (tag in tags) {
            val tagPrefix = "${tag}_"
            var tagFailed = false
            for (file in files) {
                if (!isVaultMaterialFileFor(file, tagPrefix)) continue
                if (!file.exists()) continue
                if (deleteIfExists(file)) deleted += 1 else tagFailed = true
            }
            if (tagFailed) {
                remaining.add(tag)
                failed = true
            }
        }
        writePendingTags(remaining)
        if (failed) throw IOException("vault_clear_failed")
        return deleted
    }

    /** 写入前若 pendingFile 含本账号 tag，先清干净旧文件并移出 pending；失败返回 false 拒绝写入。 */
    private fun clearPendingTagBeforeWrite(tag: String): Boolean {
        val tags = try {
            readPendingTags()
        } catch (_: IOException) {
            return false
        }
        if (tag !in tags) return true
        return purgeAccountFiles(tag)
    }

    /** 删除某 tag 名下全部材料文件；全部删净后从 pendingFile 移出该 tag。 */
    private fun purgeAccountFiles(tag: String): Boolean {
        val files = try {
            listVaultFiles()
        } catch (_: IOException) {
            return false
        }
        val tagPrefix = "${tag}_"
        var failed = false
        for (file in files) {
            if (!isVaultMaterialFileFor(file, tagPrefix)) continue
            if (!file.exists()) continue
            if (!deleteIfExists(file)) failed = true
        }
        if (failed) return false
        return try {
            removePendingTag(tag)
            true
        } catch (_: IOException) {
            false
        }
    }

    private fun listVaultFiles(): Array<File> {
        if (!dir.exists()) return emptyArray()
        val listed = try {
            dir.listFiles()
        } catch (e: IOException) {
            throw IOException("vault_list_failed", e)
        } catch (e: SecurityException) {
            throw IOException("vault_list_failed", e)
        } catch (e: Exception) {
            throw IOException("vault_list_failed", e)
        }
        if (listed == null) throw IOException("vault_list_failed")
        return listed
    }

    private fun isVaultMaterialFileFor(file: File, tagPrefix: String): Boolean =
        file.isFile && file.name.endsWith(".bin") && file.name.startsWith(tagPrefix)

    private fun readPendingTags(): Set<String> {
        if (!pendingFile.exists()) return emptySet()
        val lines = try {
            pendingFile.readLines(Charsets.UTF_8)
        } catch (e: IOException) {
            throw IOException("vault_pending_read_failed", e)
        }
        val tags = linkedSetOf<String>()
        for (line in lines) {
            val tag = line.trim()
            if (PENDING_TAG.matches(tag)) tags.add(tag)
        }
        return tags
    }

    private fun addPendingTag(tag: String) {
        val tags = readPendingTags().toMutableList()
        if (tag in tags) return
        tags.add(tag)
        writePendingTags(tags)
    }

    private fun removePendingTag(tag: String) {
        if (!pendingFile.exists()) return
        val tags = readPendingTags().toMutableList()
        if (tag !in tags) return
        tags.remove(tag)
        writePendingTags(tags)
    }

    private fun writePendingTags(tags: Collection<String>) {
        if (tags.isEmpty()) {
            if (pendingFile.exists() && !pendingFile.delete() && pendingFile.exists()) {
                throw IOException("vault_pending_write_failed")
            }
            return
        }
        val parent = pendingFile.parentFile
        if (parent != null && !parent.exists() && !parent.mkdirs() && !parent.exists()) {
            throw IOException("vault_pending_write_failed")
        }
        val content = tags.joinToString("\n", postfix = "\n").toByteArray(Charsets.UTF_8)
        val tmp = try {
            File.createTempFile("${pendingFile.name}.", ".tmp", parent ?: dir)
        } catch (e: Exception) {
            throw IOException("vault_pending_write_failed", e)
        }
        try {
            tmp.writeBytes(content)
            restrictFilePermissions(tmp)
            try {
                Files.move(
                    tmp.toPath(),
                    pendingFile.toPath(),
                    StandardCopyOption.REPLACE_EXISTING,
                    StandardCopyOption.ATOMIC_MOVE,
                )
            } catch (e: AtomicMoveNotSupportedException) {
                throw IOException("vault_pending_write_failed", e)
            }
        } catch (e: IOException) {
            throw e
        } catch (e: Exception) {
            throw IOException("vault_pending_write_failed", e)
        } finally {
            if (tmp.exists()) tmp.delete()
        }
    }

    private fun deleteIfExists(file: File): Boolean {
        if (!file.exists()) return true
        return try {
            file.delete() || !file.exists()
        } catch (_: Exception) {
            false
        }
    }

    private fun resolveKey(provider: () -> SecretKey? = keyProvider): SecretKey? = try {
        provider()
    } catch (_: Exception) {
        null
    }

    private fun accountTag(uid: String): String = sha256Hex(uid).take(ACCOUNT_TAG_LENGTH)

    private fun fileFor(uid: String, vin: String): File {
        val name = "${accountTag(uid)}_${sha256Hex(uid + ":" + vin)}.bin"
        return File(dir, name)
    }

    /** 进程被杀遗留的临时文件清扫：只清理目录内 `*.tmp` 的普通文件。 */
    private fun cleanupOrphanedTempFiles() {
        try {
            val orphans = dir.listFiles { f -> f.isFile && f.name.endsWith(".tmp") } ?: return
            for (file in orphans) {
                try {
                    file.delete()
                } catch (_: Exception) {
                    // 单个临时文件删不掉不阻塞主流程。
                }
            }
        } catch (_: Exception) {
            // 目录不可读时静默跳过，后续读写逻辑自行处理错误。
        }
    }

    private fun eraseQuietly(file: File) {
        try {
            if (file.exists()) file.delete()
        } catch (_: Exception) {
            // 损坏文件擦除失败不影响读取返回 null。
        }
    }

    private fun ensureDirectory() {
        if (!dir.exists() && !dir.mkdirs() && !dir.exists()) {
            throw IOException("vault directory unavailable")
        }
        try {
            Files.setPosixFilePermissions(dir.toPath(), PosixFilePermissions.fromString("rwx------"))
        } catch (_: Throwable) {
            try {
                dir.setReadable(true, true)
                dir.setWritable(true, true)
                dir.setExecutable(true, true)
            } catch (_: Throwable) {
                // 文件系统不支持 POSIX 权限时保留默认权限。
            }
        }
    }

    private fun writeAtomically(target: File, bytes: ByteArray): Boolean {
        val parent = target.parentFile ?: dir
        val tmp = File.createTempFile("${target.name}.", ".tmp", parent)
        try {
            tmp.writeBytes(bytes)
            restrictFilePermissions(tmp)
            return try {
                Files.move(
                    tmp.toPath(),
                    target.toPath(),
                    StandardCopyOption.REPLACE_EXISTING,
                    StandardCopyOption.ATOMIC_MOVE,
                )
                true
            } catch (_: AtomicMoveNotSupportedException) {
                // 不支持原子 move 时宁可写失败，也不降级成可能覆盖原文件的半成品 move。
                false
            }
        } finally {
            if (tmp.exists()) tmp.delete()
        }
    }

    private fun restrictFilePermissions(file: File) {
        try {
            Files.setPosixFilePermissions(file.toPath(), PosixFilePermissions.fromString("rw-------"))
        } catch (_: Throwable) {
            try {
                file.setReadable(true, true)
                file.setWritable(true, true)
                file.setExecutable(false, false)
            } catch (_: Throwable) {
                // 某些文件系统不支持 POSIX 权限，忽略即可。
            }
        }
    }

    companion object {
        private const val MAX_PAYLOAD_BYTES = 1_048_576
        private const val ACCOUNT_TAG_LENGTH = 16
        private val PENDING_TAG = Regex("^[0-9a-f]{16}$")

        /** 64 位小写 hex 的 SHA-256。 */
        fun sha256Hex(input: String): String {
            val digest = MessageDigest.getInstance("SHA-256").digest(input.toByteArray(Charsets.UTF_8))
            val hex = CharArray(digest.size * 2)
            val digits = "0123456789abcdef"
            for (i in digest.indices) {
                val v = digest[i].toInt() and 0xFF
                hex[i * 2] = digits[v ushr 4]
                hex[i * 2 + 1] = digits[v and 0x0F]
            }
            return String(hex)
        }
    }
}
