package com.logiconsole.xpcarinfo.net.apk

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import java.io.File
import java.io.FileOutputStream
import java.util.zip.ZipEntry
import java.util.zip.ZipOutputStream

class ApkAbiParserTest {

    @get:Rule
    val tempFolder = TemporaryFolder()

    private fun createZip(name: String, entries: List<String>): File {
        val file = tempFolder.newFile(name)
        ZipOutputStream(FileOutputStream(file)).use { zos ->
            for (entryName in entries) {
                zos.putNextEntry(ZipEntry(entryName))
                if (!entryName.endsWith("/")) {
                    zos.write(byteArrayOf(0x7F, 0x45, 0x4C, 0x46))
                }
                zos.closeEntry()
            }
        }
        return file
    }

    @Test
    fun pureJavaApkWithNoNativeLibs() {
        val apk = createZip(
            "pure.apk",
            listOf("AndroidManifest.xml", "classes.dex", "res/layout/main.xml", "assets/data.bin"),
        )
        val result = ApkAbiParser.scanFile(apk)
        assertTrue(result.abis.isEmpty())
        assertTrue(result.isPureJava)
        assertTrue(result.complete)
        assertEquals(1, result.scannedFiles)
        assertTrue(result.failedFiles.isEmpty())
    }

    @Test
    fun validEmptyZipIsCompleteAndPureJava() {
        val apk = createZip("empty.apk", emptyList())
        val result = ApkAbiParser.scanFile(apk)
        assertTrue(result.complete)
        assertTrue(result.isPureJava)
        assertTrue(result.abis.isEmpty())
    }

    @Test
    fun singleArchitectureApk() {
        val apk = createZip(
            "arm64.apk",
            listOf("classes.dex", "lib/arm64-v8a/libxpeng.so"),
        )
        val result = ApkAbiParser.scanFile(apk)
        assertEquals(listOf("arm64-v8a"), result.abis)
        assertFalse(result.isPureJava)
        assertTrue(result.complete)
    }

    @Test
    fun fatApkReturnsAllArchitecturesInStableOrder() {
        val apk = createZip(
            "fat.apk",
            listOf(
                "lib/armeabi-v7a/libb.so",
                "lib/x86_64/libx.so",
                "lib/arm64-v8a/liba.so",
                "lib/armeabi-v7a/libc.so",
            ),
        )
        val result = ApkAbiParser.scanFile(apk)
        assertEquals(listOf("arm64-v8a", "armeabi-v7a", "x86_64"), result.abis)
        assertFalse(result.isPureJava)
        assertTrue(result.complete)
    }

    @Test
    fun ignoresDirectoryEntriesEmptyLibAndNonSoFiles() {
        val apk = createZip(
            "dirs.apk",
            listOf(
                "lib/",
                "lib/arm64-v8a/",
                "lib/arm64-v8a/readme.txt",
                "lib/arm64-v8a/libfoo.so.bak",
                "assets/lib/arm64-v8a/fake.so",
                "lib//broken.so",
            ),
        )
        val result = ApkAbiParser.scanFile(apk)
        assertTrue(result.abis.isEmpty())
        assertTrue(result.isPureJava)
        assertTrue(result.complete)
    }

    @Test
    fun basePlusSplitsUnionAbis() {
        val base = createZip("base.apk", listOf("classes.dex", "lib/arm64-v8a/libbase.so"))
        val split = createZip("split_arm.apk", listOf("lib/armeabi-v7a/libsplit.so"))
        val result = ApkAbiParser.scanFiles(listOf(base, split))
        assertEquals(listOf("arm64-v8a", "armeabi-v7a"), result.abis)
        assertFalse(result.isPureJava)
        assertTrue(result.complete)
        assertEquals(2, result.scannedFiles)
    }

    @Test
    fun onlySplitContainsNativeLibStillDetected() {
        val base = createZip("base_pure.apk", listOf("classes.dex"))
        val split = createZip("split_native.apk", listOf("lib/arm64-v8a/libsplit.so"))
        val result = ApkAbiParser.scanFiles(listOf(base, split))
        assertEquals(listOf("arm64-v8a"), result.abis)
        assertFalse(result.isPureJava)
        assertTrue(result.complete)
    }

    @Test
    fun missingFileIsIncompleteAndNeverPureJava() {
        val missing = File(tempFolder.root, "missing.apk")
        val result = ApkAbiParser.scanFile(missing)
        assertTrue(result.abis.isEmpty())
        assertFalse(result.complete)
        assertFalse(result.isPureJava)
        assertEquals(listOf(missing.path), result.failedFiles)
    }

    @Test
    fun corruptNonZipFileIsIncompleteAndNeverPureJava() {
        val corrupt = tempFolder.newFile("corrupt.apk")
        corrupt.writeText("this is definitely not a zip archive")
        val result = ApkAbiParser.scanFile(corrupt)
        assertTrue(result.abis.isEmpty())
        assertFalse(result.complete)
        assertFalse(result.isPureJava)
        assertEquals(listOf(corrupt.path), result.failedFiles)
    }

    @Test
    fun emptyFileIsIncomplete() {
        val empty = tempFolder.newFile("zero.apk")
        val result = ApkAbiParser.scanFile(empty)
        assertFalse(result.complete)
        assertFalse(result.isPureJava)
        assertEquals(0, result.scannedFiles)
    }

    @Test
    fun emptyInputListIsIncompleteNotPureJava() {
        val result = ApkAbiParser.scanFiles(emptyList())
        assertTrue(result.abis.isEmpty())
        assertFalse(result.isPureJava)
        assertFalse(result.complete)
    }

    @Test
    fun mixedValidAndCorruptKeepsFoundAbisButMarksIncomplete() {
        val valid = createZip("valid.apk", listOf("lib/arm64-v8a/libok.so"))
        val corrupt = tempFolder.newFile("bad.apk")
        corrupt.writeText("bad")
        val result = ApkAbiParser.scanFiles(listOf(valid, corrupt))
        assertEquals(listOf("arm64-v8a"), result.abis)
        assertFalse(result.isPureJava)
        assertFalse(result.complete)
        assertEquals(1, result.scannedFiles)
        assertEquals(listOf(corrupt.path), result.failedFiles)
    }

    @Test
    fun declaredApksMissingBaseOrBlankSplitAreIncompleteNotPureJava() {
        val pureSplit = createZip("pure_split.apk", listOf("classes.dex"))
        val missingBase = ApkAbiParser.scanDeclaredApks(
            sourceDir = "   ",
            splitSourceDirs = listOf(pureSplit.absolutePath),
        )
        assertFalse(missingBase.complete)
        assertFalse(missingBase.isPureJava)
        assertTrue(missingBase.abis.isEmpty())

        val validBase = createZip("base_pure_declared.apk", listOf("classes.dex"))
        val blankSplit = ApkAbiParser.scanDeclaredApks(
            sourceDir = validBase.absolutePath,
            splitSourceDirs = listOf("   ", null, ""),
        )
        assertFalse(blankSplit.complete)
        assertFalse(blankSplit.isPureJava)

        val noSplits = ApkAbiParser.scanDeclaredApks(
            sourceDir = validBase.absolutePath,
            splitSourceDirs = null,
        )
        assertTrue(noSplits.complete)
        assertTrue(noSplits.isPureJava)
        assertTrue(noSplits.abis.isEmpty())

        val nativeSplit = createZip("native_split_declared.apk", listOf("lib/arm64-v8a/libx.so"))
        val missingBaseWithNativeSplit = ApkAbiParser.scanDeclaredApks(
            sourceDir = "",
            splitSourceDirs = listOf(nativeSplit.absolutePath),
        )
        assertFalse(missingBaseWithNativeSplit.complete)
        assertFalse(missingBaseWithNativeSplit.isPureJava)
        assertEquals(listOf("arm64-v8a"), missingBaseWithNativeSplit.abis)
    }
}
