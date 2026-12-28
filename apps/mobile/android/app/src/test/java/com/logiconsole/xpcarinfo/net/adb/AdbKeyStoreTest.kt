package com.logiconsole.xpcarinfo.net.adb

import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import java.io.File
import java.math.BigInteger
import java.security.KeyFactory
import java.security.interfaces.RSAPrivateCrtKey
import java.security.spec.PKCS8EncodedKeySpec
import java.security.spec.RSAPublicKeySpec
import java.util.Base64
import java.util.Collections
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import javax.crypto.Cipher

class AdbKeyStoreTest {

    @get:Rule
    val tempFolder = TemporaryFolder()

    @Test
    fun generatesPersistsAndReloadsSameKeyPair() {
        val dir = File(tempFolder.root, "nested/adb-keys")
        val first = AdbKeyStore(dir).loadOrCreate()
        val keyFile = File(dir, AdbKeyStore.PRIVATE_KEY_FILE)
        val pubFile = File(dir, AdbKeyStore.PUBLIC_KEY_FILE)
        assertTrue("应创建密钥目录", dir.isDirectory)
        assertTrue("应写入 adbkey", keyFile.isFile && keyFile.length() > 0L)
        assertTrue("应写入 adbkey.pub", pubFile.isFile && pubFile.length() > 0L)

        val firstPrivBytes = keyFile.readBytes()
        val firstPubBytes = pubFile.readBytes()
        val firstPayload = first.publicKeyPayload()
        val token = ByteArray(20) { (it + 1).toByte() }
        val firstSignature = first.signToken(token)

        val second = AdbKeyStore(dir).loadOrCreate()
        val secondPrivBytes = keyFile.readBytes()
        val secondPubBytes = pubFile.readBytes()
        val secondPayload = second.publicKeyPayload()
        val secondSignature = second.signToken(token)

        assertArrayEquals("重新加载不得覆写 adbkey", firstPrivBytes, secondPrivBytes)
        assertArrayEquals("重新加载不得覆写 adbkey.pub", firstPubBytes, secondPubBytes)
        assertArrayEquals(firstPayload, secondPayload)
        assertArrayEquals("同一密钥对签名应确定性一致", firstSignature, secondSignature)
    }

    @Test
    fun publicKeyPayloadEncodes524ByteMincryptStruct() {
        val dir = File(tempFolder.root, "adb-keys")
        val store = AdbKeyStore(dir).loadOrCreate()
        val payload = store.publicKeyPayload()

        assertEquals("载荷必须以 NUL 结尾", 0, payload.last().toInt())
        val text = String(payload, Charsets.US_ASCII)
        val expectedSuffix = " ${AdbKeyStore.PUBLIC_KEY_COMMENT}\u0000"
        assertTrue("公钥文本后缀不对: $text", text.endsWith(expectedSuffix))
        assertTrue("adbkey.pub 文件应与 publicKeyPayload 一致", payload.contentEquals(File(dir, AdbKeyStore.PUBLIC_KEY_FILE).readBytes()))

        val base64Part = text.substring(0, text.length - expectedSuffix.length)
        val struct = Base64.getDecoder().decode(base64Part)
        assertEquals("mincrypt RSAPublicKey 必须是 524 字节", 524, struct.size)
        assertEquals(64L, readUInt32LE(struct, 0))

        val privateKeyBytes = File(dir, AdbKeyStore.PRIVATE_KEY_FILE).readBytes()
        val privateKey = KeyFactory.getInstance("RSA")
            .generatePrivate(PKCS8EncodedKeySpec(privateKeyBytes)) as RSAPrivateCrtKey
        val n = privateKey.modulus
        val e = privateKey.publicExponent

        val mod32 = BigInteger.ONE.shiftLeft(32)
        val expectedN0inv = mod32.subtract(n.modInverse(mod32)).toLong() and 0xffffffffL
        assertEquals("n0inv 与独立 BigInteger 计算不一致", expectedN0inv, readUInt32LE(struct, 4))

        val modulusLe = readFixedLittleEndian(struct, 8, 256)
        assertEquals("modulus 小端编码不一致", n, modulusLe)

        val r = BigInteger.ONE.shiftLeft(2048)
        val expectedRr = r.multiply(r).mod(n)
        val rrLe = readFixedLittleEndian(struct, 264, 256)
        assertEquals("R^2 mod n 小端编码不一致", expectedRr, rrLe)

        assertEquals("exponent 应为 65537", 65537L, readUInt32LE(struct, 520))
        assertEquals(BigInteger.valueOf(65537L), e)
    }

    @Test
    fun signTokenProducesPkcs1BlockOverDigestInfoAndTokenWithoutDoubleHash() {
        val dir = File(tempFolder.root, "adb-keys")
        val store = AdbKeyStore(dir).loadOrCreate()
        val token = ByteArray(20) { (it * 3 + 1).toByte() }
        val signature = store.signToken(token)
        assertEquals("2048 位 RSA 签名应为 256 字节", 256, signature.size)

        val privateKeyBytes = File(dir, AdbKeyStore.PRIVATE_KEY_FILE).readBytes()
        val privateKey = KeyFactory.getInstance("RSA")
            .generatePrivate(PKCS8EncodedKeySpec(privateKeyBytes)) as RSAPrivateCrtKey
        val publicKey = KeyFactory.getInstance("RSA").generatePublic(
            RSAPublicKeySpec(privateKey.modulus, privateKey.publicExponent),
        )

        val cipher = Cipher.getInstance("RSA/ECB/PKCS1Padding")
        cipher.init(Cipher.DECRYPT_MODE, publicKey)
        val recovered = cipher.doFinal(signature)

        val expected = byteArrayOf(
            0x30, 0x21, 0x30, 0x09, 0x06, 0x05, 0x2b, 0x0e,
            0x03, 0x02, 0x1a, 0x05, 0x00, 0x04, 0x14,
        ) + token
        assertEquals("恢复出的明文应为 15B DigestInfo + 20B token", 35, recovered.size)
        assertArrayEquals(
            "签名必须直接覆盖 DigestInfo(SHA-1)+token，不得做 SHA1withRSA 双重哈希",
            expected,
            recovered,
        )
        assertNotNull(store.publicKey())
    }

    @Test
    fun concurrentLoadsConvergeOnOneKeyPair() {
        val dir = File(tempFolder.root, "concurrent-adb-keys")
        val threads = 8
        val ready = CountDownLatch(threads)
        val start = CountDownLatch(1)
        val done = CountDownLatch(threads)
        val payloads = Collections.synchronizedList(ArrayList<ByteArray>())
        val errors = Collections.synchronizedList(ArrayList<Throwable>())
        repeat(threads) {
            Thread {
                try {
                    ready.countDown()
                    start.await(5, TimeUnit.SECONDS)
                    payloads.add(AdbKeyStore(dir).loadOrCreate().publicKeyPayload())
                } catch (t: Throwable) {
                    errors.add(t)
                } finally {
                    done.countDown()
                }
            }.start()
        }
        assertTrue("并发线程应就绪", ready.await(5, TimeUnit.SECONDS))
        start.countDown()
        assertTrue("并发 loadOrCreate 应在超时前结束", done.await(15, TimeUnit.SECONDS))
        assertTrue("并发加载不应异常: $errors", errors.isEmpty())
        assertEquals(threads, payloads.size)
        val first = payloads.first()
        assertTrue("所有并发实例必须得到同一公钥", payloads.all { it.contentEquals(first) })
        assertTrue(
            "并发写后 adbkey.pub 必须等于最终派生载荷",
            first.contentEquals(File(dir, AdbKeyStore.PUBLIC_KEY_FILE).readBytes()),
        )
    }

    @Test
    fun repairsCorruptMissingNulAndMissingPublicKey() {
        val dir = File(tempFolder.root, "repair-adb-keys")
        val initial = AdbKeyStore(dir).loadOrCreate()
        val valid = initial.publicKeyPayload()
        val pubFile = File(dir, AdbKeyStore.PUBLIC_KEY_FILE)

        pubFile.writeBytes("not-a-valid-adb-pub-key".toByteArray(Charsets.US_ASCII))
        val afterGarbage = AdbKeyStore(dir).loadOrCreate().publicKeyPayload()
        assertArrayEquals("损坏公钥应从私钥重新派生修复", valid, afterGarbage)
        assertArrayEquals("修复后的文件必须原子落盘为合法载荷", valid, pubFile.readBytes())

        pubFile.writeBytes(valid.copyOfRange(0, valid.size - 1))
        val afterMissingNul = AdbKeyStore(dir).loadOrCreate().publicKeyPayload()
        assertArrayEquals("缺少末尾 NUL 公钥必须修复", valid, afterMissingNul)
        assertEquals("修复后末尾必须为 NUL", 0, pubFile.readBytes().last().toInt())

        assertTrue("测试前应能删除 adbkey.pub", pubFile.delete())
        val afterMissingFile = AdbKeyStore(dir).loadOrCreate().publicKeyPayload()
        assertArrayEquals("缺失 adbkey.pub 必须重新生成", valid, afterMissingFile)
        assertTrue("修复后 adbkey.pub 必须存在", pubFile.isFile)
    }

    private fun readUInt32LE(bytes: ByteArray, offset: Int): Long {
        return (bytes[offset].toLong() and 0xffL) or
            ((bytes[offset + 1].toLong() and 0xffL) shl 8) or
            ((bytes[offset + 2].toLong() and 0xffL) shl 16) or
            ((bytes[offset + 3].toLong() and 0xffL) shl 24)
    }

    private fun readFixedLittleEndian(bytes: ByteArray, offset: Int, length: Int): BigInteger {
        val bigEndian = ByteArray(length)
        for (i in 0 until length) {
            bigEndian[length - 1 - i] = bytes[offset + i]
        }
        return BigInteger(1, bigEndian)
    }
}
