package com.logiconsole.xpcarinfo.bridge

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import java.io.File
import java.io.IOException
import javax.crypto.SecretKey
import javax.crypto.spec.SecretKeySpec

class BleMaterialVaultTest {
    @get:Rule
    val tempFolder = TemporaryFolder()

    private val key: SecretKey = SecretKeySpec(ByteArray(32) { (it + 1).toByte() }, "AES")
    private val otherKey: SecretKey = SecretKeySpec(ByteArray(32) { (it + 33).toByte() }, "AES")
    private val uidA = "uid-account-A-123456"
    private val uidB = "uid-account-B-654321"
    private val vinA = "LDC61A2A1NG123456"
    private val vinB = "LDC61A2A1NG654321"

    private fun vaultDir(): File = File(tempFolder.root, "ble_materials")

    private fun vault(keyProvider: () -> SecretKey? = { key }): BleMaterialVault =
        BleMaterialVault(vaultDir(), keyProvider)

    private fun vaultFileName(uid: String, vin: String): String =
        "${accountTag(uid)}_${BleMaterialVault.sha256Hex("$uid:$vin")}.bin"

    private fun vaultFile(uid: String, vin: String): File = File(vaultDir(), vaultFileName(uid, vin))

    private fun pendingFile(): File = File(tempFolder.root, "ble_materials_pending.txt")

    private fun accountTag(uid: String): String = BleMaterialVault.sha256Hex(uid).take(16)

    /** 把 vault 目录临时替换成普通文件，使 dir.exists()==true 但 listFiles()==null。 */
    private fun blockVaultDir(): File {
        val dir = vaultDir()
        if (!dir.exists()) assertTrue(dir.mkdirs())
        val backup = File(tempFolder.root, "ble_materials_backup")
        assertTrue("vault 目录应可重命名", dir.renameTo(backup))
        dir.writeText("blocker")
        return backup
    }

    private fun restoreVaultDir(backup: File) {
        val dir = vaultDir()
        assertTrue(dir.isFile && dir.delete())
        assertTrue("vault 目录应可恢复", backup.renameTo(dir))
    }

    @Test
    fun writeReadRoundTripEncryptsAtRestAndHidesPlaintext() {
        val vault = vault()
        val payload =
            "{\"bleInfo\":\"啊哈哈\\n第二行\",\"verifyCode\":\"a1b2c3d4\",\"authDataList\":[\"QUJDREVGR0g=\"]}"
        assertTrue(vault.write(uidA, vinA, payload))
        assertEquals(payload, vault.read(uidA, vinA))

        val files = vaultDir().listFiles { f -> f.isFile }?.toList().orEmpty()
        assertEquals(1, files.size)
        val file = files.single()
        assertEquals(vaultFileName(uidA, vinA), file.name)

        val onDisk = file.readBytes()
        val text = String(onDisk, Charsets.UTF_8)
        assertTrue(text, text.startsWith(AiSecretEnvelope.PREFIX))
        for (secret in listOf(uidA, vinA, "bleInfo", "verifyCode", "a1b2c3d4", "authDataList", "QUJDREVGR0g=", "啊哈哈")) {
            assertFalse("磁盘上出现明文 $secret", text.contains(secret))
            assertFalse("磁盘上出现明文 $secret", String(onDisk, Charsets.ISO_8859_1).contains(secret))
        }
    }

    @Test
    fun repeatedWritesReplaceAtomicallyWithoutTmpResidue() {
        val vault = vault()
        assertTrue(vault.write(uidA, vinA, "{\"v\":1}"))
        assertTrue(vault.write(uidA, vinA, "{\"v\":2}"))
        assertEquals("{\"v\":2}", vault.read(uidA, vinA))
        val names = vaultDir().listFiles()?.map { it.name }?.sorted().orEmpty()
        assertEquals(listOf(vaultFileName(uidA, vinA)), names)
        assertTrue(names.none { it.endsWith(".tmp") })
    }

    @Test
    fun corruptedOrTamperedFileReadsNullAndIsErased() {
        val vault = vault()
        assertTrue(vault.write(uidA, vinA, "{\"ok\":true}"))
        val file = vaultFile(uidA, vinA)

        // 1) 截断密文
        file.writeBytes("${AiSecretEnvelope.PREFIX}AAAA".toByteArray(Charsets.UTF_8))
        assertNull(vault.read(uidA, vinA))
        assertFalse(file.exists())

        // 2) 篡改密文字节
        assertTrue(vault.write(uidA, vinA, "{\"ok\":true}"))
        val original = file.readBytes()
        val tampered = original.copyOf()
        val idx = tampered.size - 2
        tampered[idx] = if (tampered[idx] == 'A'.code.toByte()) 'B'.code.toByte() else 'A'.code.toByte()
        file.writeBytes(tampered)
        assertNull(vault.read(uidA, vinA))
        assertFalse(file.exists())

        // 3) 非信封垃圾内容
        file.writeBytes("not-an-envelope".toByteArray(Charsets.UTF_8))
        assertNull(vault.read(uidA, vinA))
        assertFalse(file.exists())
    }

    @Test
    fun wrongKeyErasesFileButUnavailableKeyKeepsFile() {
        val dir = vaultDir()
        val writer = vault { key }
        assertTrue(writer.write(uidA, vinA, "{\"ok\":true}"))
        val file = vaultFile(uidA, vinA)

        // 错误密钥（模拟 AndroidKeyStore 别名失效/重建）→ 解密失败，安全擦除旧密文
        val wrongKeyVault = vault { otherKey }
        assertNull(wrongKeyVault.read(uidA, vinA))
        assertFalse(file.exists())

        // 无可用密钥：写入返回 false、不落明文；读取返回 null 且严禁删除旧文件
        val noKeyVault = vault { null }
        assertFalse(noKeyVault.write(uidA, vinA, "{\"secret\":true}"))
        assertTrue(dir.listFiles().orEmpty().isEmpty())

        assertTrue(writer.write(uidA, vinA, "{\"ok\":true}"))
        assertTrue(file.exists())
        assertNull(noKeyVault.read(uidA, vinA))
        assertTrue("keyProvider 返回 null 时不得删除文件", file.exists())
        assertEquals("{\"ok\":true}", writer.read(uidA, vinA))
    }

    @Test
    fun readDoesNotDeleteOnKeyUnavailableOrReadIOException() {
        val writer = vault { key }
        assertTrue(writer.write(uidA, vinA, "{\"ok\":true}"))
        val file = vaultFile(uidA, vinA)

        // keyProvider 返回 null：严禁删除文件
        val noKeyVault = vault { null }
        assertNull(noKeyVault.read(uidA, vinA))
        assertTrue("key 不可用时读取不得删除文件", file.exists())
        assertEquals("{\"ok\":true}", writer.read(uidA, vinA))

        // 读取抛 IOException（目标路径换成目录触发 Is a directory）：严禁删除文件
        assertTrue(file.delete())
        assertTrue(file.mkdirs())
        assertNull(writer.read(uidA, vinA))
        assertTrue("读取抛 IOException 时不得删除文件", file.exists())
    }

    @Test
    fun readRefusesPendingAccountDataAndPurgesIt() {
        val vault = vault()
        assertTrue(vault.write(uidA, vinA, "{\"v\":\"old-a1\"}"))
        assertTrue(vault.write(uidA, vinB, "{\"v\":\"old-a2\"}"))
        assertTrue(vault.write(uidB, vinA, "{\"v\":\"b1\"}"))

        // clearForAccount(A) 失败留下 tagA 与旧文件
        val backup = blockVaultDir()
        try {
            assertThrows(IOException::class.java) { vault.clearForAccount(uidA) }
        } finally {
            restoreVaultDir(backup)
        }
        assertTrue(pendingFile().readText(Charsets.UTF_8).contains(accountTag(uidA)))
        assertTrue(vaultFile(uidA, vinA).exists())

        // 不调用 retryPendingClears，直接 read：严禁装载旧数据，且顺带排空 tagA 与旧文件
        assertNull(vault.read(uidA, vinA))
        assertFalse(vaultFile(uidA, vinA).exists())
        assertFalse(vaultFile(uidA, vinB).exists())
        assertTrue(
            "tagA 应已移出 pendingFile",
            !pendingFile().exists() || pendingFile().readText(Charsets.UTF_8).isBlank(),
        )
        assertTrue(vaultFile(uidB, vinA).exists())
        assertEquals("{\"v\":\"b1\"}", vault.read(uidB, vinA))
    }

    @Test
    fun readKeepsFileOnTransientDecryptError() {
        val writer = vault { key }
        assertTrue(writer.write(uidA, vinA, "{\"ok\":true}"))
        val file = vaultFile(uidA, vinA)

        // 密钥算法错配使 Cipher.init 抛 InvalidKeyException → TransientError：严禁删文件
        val mismatchedKey = SecretKeySpec(ByteArray(32) { 7 }, "HmacSHA256")
        val transientVault = vault { mismatchedKey }
        assertNull(transientVault.read(uidA, vinA))
        assertTrue("临时解密故障不得删除文件", file.exists())
        assertEquals("{\"ok\":true}", writer.read(uidA, vinA))
    }

    @Test
    fun crossUidAndCrossVinAreIsolated() {
        val vault = vault()
        assertTrue(vault.write(uidA, vinA, "{\"owner\":\"A-A\"}"))
        assertTrue(vault.write(uidA, vinB, "{\"owner\":\"A-B\"}"))
        assertTrue(vault.write(uidB, vinA, "{\"owner\":\"B-A\"}"))

        val names = vaultDir().listFiles()?.filter { it.isFile }?.map { it.name }?.toSet().orEmpty()
        assertEquals(3, names.size)
        assertEquals("{\"owner\":\"A-A\"}", vault.read(uidA, vinA))
        assertEquals("{\"owner\":\"A-B\"}", vault.read(uidA, vinB))
        assertEquals("{\"owner\":\"B-A\"}", vault.read(uidB, vinA))
        assertNull(vault.read(uidB, vinB))
        assertTrue(vault.delete(uidA, vinA))
        assertNull(vault.read(uidA, vinA))
        assertEquals("{\"owner\":\"A-B\"}", vault.read(uidA, vinB))
        assertEquals("{\"owner\":\"B-A\"}", vault.read(uidB, vinA))
    }

    @Test
    fun clearForAccountWithUnavailableKeyDeletesOnlyTargetAccount() {
        val writer = vault { key }
        assertTrue(writer.write(uidA, vinA, "{\"v\":\"a1\"}"))
        assertTrue(writer.write(uidA, vinB, "{\"v\":\"a2\"}"))
        assertTrue(writer.write(uidB, vinA, "{\"v\":\"b1\"}"))
        assertTrue(writer.write(uidB, vinB, "{\"v\":\"b2\"}"))

        // keyProvider 临时返回 null：只靠文件名短标签精确删除 A，B 一个都不能少。
        val noKeyVault = vault { null }
        assertEquals(2, noKeyVault.clearForAccount(uidA))
        assertFalse(vaultFile(uidA, vinA).exists())
        assertFalse(vaultFile(uidA, vinB).exists())
        assertTrue(vaultFile(uidB, vinA).exists())
        assertTrue(vaultFile(uidB, vinB).exists())
        assertEquals("{\"v\":\"b1\"}", writer.read(uidB, vinA))
        assertEquals("{\"v\":\"b2\"}", writer.read(uidB, vinB))
    }

    @Test
    fun clearForAccountThrowsWhenDirectoryUnlistableAndRecordsPendingTag() {
        val vault = vault()
        val backup = blockVaultDir()
        try {
            val error = assertThrows(IOException::class.java) { vault.clearForAccount(uidA) }
            assertEquals("vault_list_failed", error.message)
            val pending = pendingFile()
            assertTrue("失败后必须记录待清理 tag", pending.exists())
            val content = pending.readText(Charsets.UTF_8)
            assertTrue(content, content.contains(accountTag(uidA)))
            assertFalse("pendingFile 不得包含明文 uid", content.contains(uidA))
        } finally {
            restoreVaultDir(backup)
        }
    }

    @Test
    fun retryPendingClearsDeletesTargetsAndEmptiesPending() {
        val vault = vault()
        assertTrue(vault.write(uidA, vinA, "{\"v\":\"a1\"}"))
        assertTrue(vault.write(uidA, vinB, "{\"v\":\"a2\"}"))
        assertTrue(vault.write(uidB, vinA, "{\"v\":\"b1\"}"))
        assertTrue(vault.write(uidB, vinB, "{\"v\":\"b2\"}"))

        val backup = blockVaultDir()
        try {
            assertThrows(IOException::class.java) { vault.clearForAccount(uidA) }
        } finally {
            restoreVaultDir(backup)
        }
        assertTrue(pendingFile().readText(Charsets.UTF_8).contains(accountTag(uidA)))
        assertTrue(vaultFile(uidA, vinA).exists())
        assertTrue(vaultFile(uidA, vinB).exists())

        assertEquals(2, vault.retryPendingClears())
        assertFalse(vaultFile(uidA, vinA).exists())
        assertFalse(vaultFile(uidA, vinB).exists())
        assertTrue(vaultFile(uidB, vinA).exists())
        assertTrue(vaultFile(uidB, vinB).exists())
        assertEquals("{\"v\":\"b1\"}", vault.read(uidB, vinA))
        assertEquals("{\"v\":\"b2\"}", vault.read(uidB, vinB))
        val pending = pendingFile()
        assertTrue(
            "pendingFile 应已删净/清空",
            !pending.exists() || pending.readText(Charsets.UTF_8).isBlank(),
        )
        assertEquals(0, vault.retryPendingClears())
    }

    @Test
    fun writeClearsPendingTagBeforeNewSessionAndRetryKeepsNewData() {
        val vault = vault()
        assertTrue(vault.write(uidA, vinA, "{\"v\":\"old-a1\"}"))
        assertTrue(vault.write(uidA, vinB, "{\"v\":\"old-a2\"}"))
        assertTrue(vault.write(uidB, vinA, "{\"v\":\"b1\"}"))

        // clearForAccount(A) 失败留下 tagA 与旧文件
        val backup = blockVaultDir()
        try {
            assertThrows(IOException::class.java) { vault.clearForAccount(uidA) }
        } finally {
            restoreVaultDir(backup)
        }
        assertTrue(pendingFile().readText(Charsets.UTF_8).contains(accountTag(uidA)))
        assertTrue(vaultFile(uidA, vinA).exists())
        assertTrue(vaultFile(uidA, vinB).exists())

        // 恢复后同一账号重登写入：必须先清掉旧 A 文件并移出 tagA，再写新数据
        assertTrue(vault.write(uidA, vinA, "{\"v\":\"new-session\"}"))
        assertEquals("{\"v\":\"new-session\"}", vault.read(uidA, vinA))
        assertFalse("旧 A 的其他车辆文件应已被清理", vaultFile(uidA, vinB).exists())
        assertFalse("写前已移出 pending tag", pendingFile().exists())
        assertEquals("{\"v\":\"b1\"}", vault.read(uidB, vinA))

        // 随后 retry 不得删掉新会话数据
        assertEquals(0, vault.retryPendingClears())
        assertTrue(vaultFile(uidA, vinA).exists())
        assertEquals("{\"v\":\"new-session\"}", vault.read(uidA, vinA))
        assertTrue(vaultFile(uidB, vinA).exists())
    }

    @Test
    fun orphanedTmpFilesAreCleanedOnWriteAndClear() {
        val dir = vaultDir()
        val vault = vault()
        assertTrue(vault.write(uidA, vinA, "{\"v\":1}"))

        // 模拟进程被杀遗留的临时文件。
        val orphan1 = File(dir, "${vaultFileName(uidA, vinA)}.12345.tmp")
        orphan1.writeBytes("half-written".toByteArray(Charsets.UTF_8))
        assertTrue(vault.write(uidA, vinB, "{\"v\":2}"))
        assertFalse("write 应清扫遗留 .tmp", orphan1.exists())

        val orphan2 = File(dir, "orphan.tmp")
        orphan2.writeBytes("half-written".toByteArray(Charsets.UTF_8))
        val keep = File(dir, "notes.txt")
        keep.writeText("keep")
        vault.clearForAccount(uidA)
        assertFalse("clearForAccount 应清扫遗留 .tmp", orphan2.exists())
        assertTrue("非 .tmp 文件不得被清扫", keep.exists())
        assertTrue("uidB 无关文件不存在，不应失败", vault.delete(uidB, vinB))
    }

    @Test
    fun deleteIsIdempotent() {
        val vault = vault()
        assertTrue(vault.delete(uidA, vinA))
        assertTrue(vault.write(uidA, vinA, "{\"v\":1}"))
        assertTrue(vault.delete(uidA, vinA))
        assertTrue(vault.delete(uidA, vinA))
        assertNull(vault.read(uidA, vinA))
    }

    @Test
    fun invalidArgumentsThrowIllegalArgumentException() {
        val vault = vault()
        assertThrows(IllegalArgumentException::class.java) { vault.write("", vinA, "{}") }
        assertThrows(IllegalArgumentException::class.java) { vault.write(uidA, "", "{}") }
        assertThrows(IllegalArgumentException::class.java) { vault.write(uidA, vinA, "") }
        val tooLarge = "a".repeat(1_048_577)
        assertThrows(IllegalArgumentException::class.java) { vault.write(uidA, vinA, tooLarge) }
        // 边界值 1 MiB 允许。
        val exact = "a".repeat(1_048_576)
        assertTrue(vault.write(uidA, vinA, exact))
        assertEquals(exact, vault.read(uidA, vinA))
    }

    @Test
    fun sha256HexIsLowercase64HexAndMatchesKnownVector() {
        val hash = BleMaterialVault.sha256Hex("abc")
        assertEquals("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad", hash)
        assertTrue(Regex("^[0-9a-f]{64}$").matches(BleMaterialVault.sha256Hex("$uidA:$vinA")))
        assertTrue(Regex("^[0-9a-f]{16}$").matches(accountTag(uidA)))
    }
}
