package com.logiconsole.xpcarinfo.net.apk

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import java.io.ByteArrayInputStream
import java.io.File
import java.io.IOException
import java.nio.file.Files
import java.util.concurrent.atomic.AtomicBoolean

class ApkFileInspectorTest {

    @get:Rule
    val tempFolder = TemporaryFolder()

    private fun zipLikeBytes(totalSize: Int): ByteArray {
        require(totalSize >= 4) { "需要至少包含 ZIP 魔数" }
        val bytes = ByteArray(totalSize)
        bytes[0] = 0x50
        bytes[1] = 0x4B
        bytes[2] = 0x03
        bytes[3] = 0x04
        return bytes
    }

    @Test
    fun zipMagicAcceptsLocalFileHeaderAndEmptyArchiveOnly() {
        assertTrue(ApkFileInspector.isZipMagic(byteArrayOf(0x50, 0x4B, 0x03, 0x04)))
        assertTrue(ApkFileInspector.isZipMagic(byteArrayOf(0x50, 0x4B, 0x05, 0x06)))
        assertTrue(ApkFileInspector.hasZipMagic(byteArrayOf(0x50, 0x4B, 0x03, 0x04, 0x00)))
        assertFalse(ApkFileInspector.isZipMagic(byteArrayOf(0x50, 0x4B, 0x03, 0x04), 3))
        assertFalse(ApkFileInspector.isZipMagic(byteArrayOf(0x50, 0x4B, 0x07, 0x08)))
        assertFalse(ApkFileInspector.isZipMagic(byteArrayOf(0x7F, 0x45, 0x4C, 0x46)))
        assertFalse(ApkFileInspector.isZipMagic(byteArrayOf(0x50, 0x4B)))
        assertFalse(ApkFileInspector.hasZipMagic(null))
    }

    @Test
    fun expiryBoundaryAndNegativeAge() {
        assertTrue(ApkFileInspector.isExpired(lastModifiedMs = 1_000L, nowMs = 2_000L, maxAgeMs = 500L))
        assertFalse(ApkFileInspector.isExpired(lastModifiedMs = 1_000L, nowMs = 1_500L, maxAgeMs = 500L))
        assertFalse(ApkFileInspector.isExpired(lastModifiedMs = 1_000L, nowMs = 1_400L, maxAgeMs = 500L))
        assertFalse(ApkFileInspector.isExpired(lastModifiedMs = 2_000L, nowMs = 1_000L, maxAgeMs = 500L))
        assertFalse(ApkFileInspector.isExpired(lastModifiedMs = 1_000L, nowMs = 10_000L, maxAgeMs = -1L))
    }

    @Test
    fun cleanupCacheRemovesOnlyExpiredApkAndPartFiles() {
        val cacheDir = tempFolder.root
        val pushDir = File(cacheDir, ApkFileInspector.CACHE_SUBDIR)
        assertTrue(pushDir.mkdirs())

        val now = 10_000_000L
        val oldApk = File(pushDir, "old.apk").apply {
            writeText("x")
            setLastModified(now - 10_000L)
        }
        val oldPart = File(pushDir, "old.apk.part").apply {
            writeText("x")
            setLastModified(now - 10_000L)
        }
        val freshApk = File(pushDir, "fresh.apk").apply {
            writeText("x")
            setLastModified(now - 1_000L)
        }
        val oldTxt = File(pushDir, "notes.txt").apply {
            writeText("x")
            setLastModified(now - 10_000L)
        }
        val oldDirNamedApk = File(pushDir, "dir.apk").apply {
            mkdirs()
            setLastModified(now - 10_000L)
        }
        val outside = File(cacheDir, "outside.apk").apply {
            writeText("x")
            setLastModified(now - 10_000L)
        }

        val removed = ApkFileInspector.cleanupCache(cacheDir, maxAgeMs = 5_000L, nowMs = now)
        assertEquals(2, removed)
        assertFalse(oldApk.exists())
        assertFalse(oldPart.exists())
        assertTrue(freshApk.exists())
        assertTrue(oldTxt.exists())
        assertTrue(oldDirNamedApk.exists())
        assertTrue(outside.exists())
    }

    @Test
    fun cleanupCacheReturnsZeroWhenDirectoryMissing() {
        val missingCache = File(tempFolder.root, "no-such-cache")
        assertEquals(0, ApkFileInspector.cleanupCache(missingCache))
    }

    @Test
    fun streamingCopyRejectsPayloadExceedingDiskBudgetAndCleansPart() {
        val cacheDir = tempFolder.newFolder("budget_cache")
        val usableSpace = 20L * 1024L * 1024L // 20MiB
        for (declared in listOf(null, 0L, 1024L)) {
            val result = ApkFileInspector.copyStreamToCache(
                input = ByteArrayInputStream(zipLikeBytes(5 * 1024 * 1024)),
                cacheDir = cacheDir,
                declaredSizeBytes = declared,
                usableSpaceBytes = usableSpace,
                maxBytes = Long.MAX_VALUE,
            )
            assertFalse("declared=$declared 应被磁盘预留预算拦截", result.isSuccess)
            assertNull(result.file)
            assertNotNull(result.error)
        }
        val pushDir = File(cacheDir, ApkFileInspector.CACHE_SUBDIR)
        val leftovers = pushDir.listFiles()?.map { it.name }.orEmpty()
        assertTrue("失败后不得留下 .part/.apk，实际=$leftovers", leftovers.isEmpty())
    }

    @Test
    fun streamingCopyAcceptsPayloadWithinBudgetAndLongMaxDoesNotOverflow() {
        val cacheDir = tempFolder.newFolder("ok_cache")
        val payload = zipLikeBytes(4 * 1024 * 1024) // 恰好 4MiB
        val result = ApkFileInspector.copyStreamToCache(
            input = ByteArrayInputStream(payload),
            cacheDir = cacheDir,
            declaredSizeBytes = null,
            usableSpaceBytes = 20L * 1024L * 1024L,
            maxBytes = Long.MAX_VALUE,
        )
        assertTrue(result.isSuccess)
        assertNotNull(result.file)
        assertEquals(payload.size.toLong(), result.bytesCopied)
        assertTrue(result.file!!.name.endsWith(".apk"))

        val hugeCache = tempFolder.newFolder("ok_cache_huge")
        val small = zipLikeBytes(1024)
        val hugeResult = ApkFileInspector.copyStreamToCache(
            input = ByteArrayInputStream(small),
            cacheDir = hugeCache,
            declaredSizeBytes = small.size.toLong(),
            usableSpaceBytes = Long.MAX_VALUE,
            maxBytes = Long.MAX_VALUE,
        )
        assertTrue(hugeResult.isSuccess)
        assertEquals(1024L, hugeResult.bytesCopied)
    }

    @Test
    fun streamingCopyCancellationCleansPart() {
        val cacheDir = tempFolder.newFolder("cancel_cache")
        val cancelled = AtomicBoolean(false)
        var readCount = 0
        val stream = object : ByteArrayInputStream(zipLikeBytes(1024)) {
            override fun read(b: ByteArray, off: Int, len: Int): Int {
                val read = super.read(b, off, len)
                readCount++
                if (readCount >= 2) cancelled.set(true)
                return read
            }
        }
        val result = ApkFileInspector.copyStreamToCache(
            input = stream,
            cacheDir = cacheDir,
            declaredSizeBytes = 1024L,
            usableSpaceBytes = 64L * 1024L * 1024L,
            isCancelled = { cancelled.get() },
        )
        assertTrue(result.cancelled)
        assertNull(result.file)
        val pushDir = File(cacheDir, ApkFileInspector.CACHE_SUBDIR)
        assertTrue(pushDir.listFiles()?.isEmpty() != false)
    }

    @Test
    fun streamingCopyCloseFailureReturnsFailureAndCleansCache() {
        val cacheDir = tempFolder.newFolder("close_fail_cache")
        val stream = object : ByteArrayInputStream(zipLikeBytes(1024)) {
            override fun close() {
                throw IOException("close boom")
            }
        }
        val result = ApkFileInspector.copyStreamToCache(
            input = stream,
            cacheDir = cacheDir,
            declaredSizeBytes = 1024L,
            usableSpaceBytes = 64L * 1024L * 1024L,
        )
        assertFalse(result.isSuccess)
        assertNull(result.file)
        val pushDir = File(cacheDir, ApkFileInspector.CACHE_SUBDIR)
        assertTrue(pushDir.listFiles()?.isEmpty() != false)
    }

    @Test
    fun directoryReplacementDuringHeaderReadAbortsAndDoesNotWriteOutside() {
        val cacheDir = tempFolder.newFolder("swap_cache")
        val outsideDir = tempFolder.newFolder("swap_outside")
        val pushDir = File(cacheDir, ApkFileInspector.CACHE_SUBDIR)
        val stream = object : ByteArrayInputStream(zipLikeBytes(1024)) {
            private var swapped = false

            override fun read(b: ByteArray, off: Int, len: Int): Int {
                if (!swapped) {
                    swapped = true
                    // 在读取文件头阶段，把刚由 copyStreamToCache 创建的 adb_push 空目录
                    // 替换为指向外部目录的符号链接。
                    pushDir.delete()
                    Files.createSymbolicLink(pushDir.toPath(), outsideDir.toPath())
                }
                return super.read(b, off, len)
            }
        }
        try {
            val result = ApkFileInspector.copyStreamToCache(
                input = stream,
                cacheDir = cacheDir,
                declaredSizeBytes = 1024L,
                usableSpaceBytes = 64L * 1024L * 1024L,
            )
            assertFalse(result.isSuccess)
            assertNull(result.file)
            assertTrue(outsideDir.listFiles()?.isEmpty() != false)
        } finally {
            try {
                Files.deleteIfExists(pushDir.toPath())
            } catch (_: Exception) {
                // 忽略清理
            }
        }
    }

    @Test
    fun symlinkedCacheSubdirIsRejectedForCleanupAndCopy() {
        val cacheDir = tempFolder.newFolder("link_cache")
        val outsideDir = tempFolder.newFolder("outside_cache")
        val now = 10_000_000L
        val oldApk = File(outsideDir, "old.apk").apply {
            writeText("x")
            setLastModified(now - 10_000L)
        }
        val oldPart = File(outsideDir, "old.apk.part").apply {
            writeText("x")
            setLastModified(now - 10_000L)
        }
        val link = File(cacheDir, ApkFileInspector.CACHE_SUBDIR)
        Files.createSymbolicLink(link.toPath(), outsideDir.toPath())
        try {
            val beforeNames = outsideDir.listFiles()!!.map { it.name }.sorted()
            assertEquals(0, ApkFileInspector.cleanupCache(cacheDir, maxAgeMs = 5_000L, nowMs = now))
            assertTrue(oldApk.exists())
            assertTrue(oldPart.exists())

            val copy = ApkFileInspector.copyStreamToCache(
                input = ByteArrayInputStream(zipLikeBytes(1024)),
                cacheDir = cacheDir,
                declaredSizeBytes = 1024L,
                usableSpaceBytes = 64L * 1024L * 1024L,
            )
            assertFalse(copy.isSuccess)
            assertNull(copy.file)
            assertEquals(beforeNames, outsideDir.listFiles()!!.map { it.name }.sorted())
        } finally {
            Files.deleteIfExists(link.toPath())
        }
    }
}
