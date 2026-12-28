package com.logiconsole.xpcarinfo.net.adb

import java.io.File
import java.io.IOException
import java.math.BigInteger
import java.nio.file.AtomicMoveNotSupportedException
import java.nio.file.Files
import java.nio.file.StandardCopyOption
import java.nio.file.attribute.PosixFilePermissions
import java.security.KeyFactory
import java.security.KeyPairGenerator
import java.security.PrivateKey
import java.security.PublicKey
import java.security.SecureRandom
import java.security.interfaces.RSAPrivateCrtKey
import java.security.interfaces.RSAPublicKey
import java.security.spec.PKCS8EncodedKeySpec
import java.security.spec.RSAPublicKeySpec
import java.util.Base64
import java.util.concurrent.ConcurrentHashMap
import javax.crypto.Cipher

/**
 * ADB RSA 密钥持久化与 mincrypt 公钥编码。
 *
 * 私钥落盘为 PKCS#8 (`adbkey`)，公钥落盘为 Android `mincrypt` RSAPublicKey
 * 524 字节结构的 Base64 文本（`adbkey.pub`），末尾带 ` xpcarinfo@android\0`。
 * 同一目录多实例通过进程内锁串行化，文件使用同目录临时文件 + 原子移动写入。
 */
class AdbKeyStore(private val directory: File) {

    private var loaded = false
    private var privateKey: PrivateKey? = null
    private var publicKey: PublicKey? = null
    private var payload: ByteArray? = null

    @Synchronized
    fun loadOrCreate(): AdbKeyStore {
        synchronized(lockFor(directory)) {
            if (loaded && privateKey != null && publicKey != null && payload != null) return this

            if (!directory.exists() && !directory.mkdirs() && !directory.exists()) {
                throw IllegalStateException("Unable to create ADB key directory: ${directory.path}")
            }
            val keyFile = File(directory, PRIVATE_KEY_FILE)
            val pubFile = File(directory, PUBLIC_KEY_FILE)

            if (keyFile.isFile && keyFile.length() > 0L) {
                val priv = KeyFactory.getInstance("RSA")
                    .generatePrivate(PKCS8EncodedKeySpec(keyFile.readBytes()))
                val pub = derivePublicKey(priv)
                privateKey = priv
                publicKey = pub

                val expectedStruct = encodeMinCryptPublicKey(pub)
                val expectedPayload = buildPublicPayload(pub)
                val existing = if (pubFile.isFile && pubFile.length() > 0L) pubFile.readBytes() else null
                payload = if (isValidPublicPayload(existing, expectedStruct)) {
                    // 合法公钥文件不覆写，保证重新加载已有密钥对时保持稳定。
                    existing!!
                } else {
                    writeAtomically(pubFile, expectedPayload)
                    expectedPayload
                }
            } else {
                val generator = KeyPairGenerator.getInstance("RSA")
                generator.initialize(KEY_SIZE_BITS, SecureRandom())
                val pair = generator.generateKeyPair()
                val priv = pair.private as? RSAPrivateCrtKey
                    ?: throw IllegalStateException("Generated RSA private key is not a CRT key")
                val pub = pair.public as RSAPublicKey
                val privateBytes = priv.encoded
                writeAtomically(keyFile, privateBytes)

                val generated = buildPublicPayload(pub)
                writeAtomically(pubFile, generated)

                privateKey = priv
                publicKey = pub
                payload = generated
            }
            loaded = true
            return this
        }
    }

    fun publicKeyPayload(): ByteArray {
        loadOrCreate()
        return payload!!.copyOf()
    }

    fun publicKey(): PublicKey {
        loadOrCreate()
        return publicKey!!
    }

    fun privateKey(): PrivateKey {
        loadOrCreate()
        return privateKey!!
    }

    /**
     * 用私钥直接做 PKCS#1 v1.5 类型 1 填充加密（即 ADB 的 RSA 签名）：
     * 输入固定为 `15B SHA-1 DigestInfo || token(20B)`，绝不再做一次 SHA-1。
     */
    fun signToken(token: ByteArray): ByteArray {
        require(token.size == ADB_TOKEN_SIZE) { "ADB token must be $ADB_TOKEN_SIZE bytes, got ${token.size}" }
        loadOrCreate()
        val data = ByteArray(SHA1_DIGEST_INFO.size + token.size)
        System.arraycopy(SHA1_DIGEST_INFO, 0, data, 0, SHA1_DIGEST_INFO.size)
        System.arraycopy(token, 0, data, SHA1_DIGEST_INFO.size, token.size)
        val cipher = Cipher.getInstance("RSA/ECB/PKCS1Padding")
        cipher.init(Cipher.ENCRYPT_MODE, privateKey)
        return cipher.doFinal(data)
    }

    private fun derivePublicKey(priv: PrivateKey): RSAPublicKey {
        val crt = priv as? RSAPrivateCrtKey
            ?: throw IllegalStateException("ADB private key is not an RSAPrivateCrtKey")
        val spec = RSAPublicKeySpec(crt.modulus, crt.publicExponent)
        return KeyFactory.getInstance("RSA").generatePublic(spec) as RSAPublicKey
    }

    private fun buildPublicPayload(pub: RSAPublicKey): ByteArray {
        val struct = encodeMinCryptPublicKey(pub)
        val text = Base64.getEncoder().encodeToString(struct) + " " + PUBLIC_KEY_COMMENT + "\u0000"
        return text.toByteArray(Charsets.US_ASCII)
    }

    private fun isValidPublicPayload(existing: ByteArray?, expectedStruct: ByteArray): Boolean {
        if (existing == null || existing.isEmpty()) return false
        val suffix = " $PUBLIC_KEY_COMMENT\u0000".toByteArray(Charsets.US_ASCII)
        if (existing.size <= suffix.size) return false
        for (i in suffix.indices) {
            if (existing[existing.size - suffix.size + i] != suffix[i]) return false
        }
        val base64Text = String(existing, 0, existing.size - suffix.size, Charsets.US_ASCII)
        val decoded = try {
            Base64.getDecoder().decode(base64Text)
        } catch (_: IllegalArgumentException) {
            return false
        }
        return decoded.size == MINCRYPT_KEY_SIZE && decoded.contentEquals(expectedStruct)
    }

    private fun writeAtomically(file: File, bytes: ByteArray) {
        val parent = file.parentFile ?: directory
        if (!parent.exists() && !parent.mkdirs() && !parent.exists()) {
            throw IOException("Unable to create directory: ${parent.path}")
        }
        val tmp = File.createTempFile("${file.name}.", ".tmp", parent)
        try {
            tmp.writeBytes(bytes)
            restrictPermissions(tmp)
            try {
                Files.move(
                    tmp.toPath(),
                    file.toPath(),
                    StandardCopyOption.REPLACE_EXISTING,
                    StandardCopyOption.ATOMIC_MOVE,
                )
            } catch (_: AtomicMoveNotSupportedException) {
                Files.move(tmp.toPath(), file.toPath(), StandardCopyOption.REPLACE_EXISTING)
            }
        } finally {
            if (tmp.exists()) tmp.delete()
        }
    }

    private fun restrictPermissions(file: File) {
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
        const val PRIVATE_KEY_FILE = "adbkey"
        const val PUBLIC_KEY_FILE = "adbkey.pub"
        const val PUBLIC_KEY_COMMENT = "xpcarinfo@android"
        const val KEY_SIZE_BITS = 2048
        const val ADB_TOKEN_SIZE = 20
        const val MINCRYPT_KEY_SIZE = 524
        const val MINCRYPT_MODULUS_BYTES = 256
        const val MINCRYPT_LEN_WORDS = 64

        private val DIRECTORY_LOCKS = ConcurrentHashMap<String, Any>()

        private fun lockFor(directory: File): Any {
            val key = try {
                directory.canonicalFile.path
            } catch (_: IOException) {
                directory.absoluteFile.path
            }
            val existing = DIRECTORY_LOCKS[key]
            if (existing != null) return existing
            val created = Any()
            return DIRECTORY_LOCKS.putIfAbsent(key, created) ?: created
        }

        /** 15 字节 DER：SHA-1 DigestInfo 前缀（OID 1.3.14.3.2.26）。 */
        val SHA1_DIGEST_INFO: ByteArray = byteArrayOf(
            0x30, 0x21, 0x30, 0x09, 0x06, 0x05, 0x2b, 0x0e,
            0x03, 0x02, 0x1a, 0x05, 0x00, 0x04, 0x14,
        )

        fun encodeMinCryptPublicKey(pub: RSAPublicKey): ByteArray {
            val n = pub.modulus
            val e = pub.publicExponent
            val out = ByteArray(MINCRYPT_KEY_SIZE)
            val mod32 = BigInteger.ONE.shiftLeft(32)

            putUInt32LE(out, 0, MINCRYPT_LEN_WORDS.toLong())
            val nInv = n.modInverse(mod32)
            val n0inv = mod32.subtract(nInv).and(mod32.subtract(BigInteger.ONE)).toLong()
            putUInt32LE(out, 4, n0inv)

            writeFixedLittleEndian(out, 8, n, MINCRYPT_MODULUS_BYTES)

            val r = BigInteger.ONE.shiftLeft(2048)
            val rr = r.multiply(r).mod(n)
            writeFixedLittleEndian(out, 264, rr, MINCRYPT_MODULUS_BYTES)

            putUInt32LE(out, 520, e.toLong())
            return out
        }

        private fun putUInt32LE(dst: ByteArray, offset: Int, value: Long) {
            for (i in 0..3) {
                dst[offset + i] = ((value ushr (8 * i)) and 0xffL).toByte()
            }
        }

        private fun writeFixedLittleEndian(dst: ByteArray, offset: Int, value: BigInteger, size: Int) {
            val bigEndian = value.toByteArray()
            val start = if (bigEndian.size > 1 && bigEndian[0].toInt() == 0) 1 else 0
            val length = bigEndian.size - start
            require(length <= size) { "Integer does not fit in $size bytes" }
            for (i in 0 until length) {
                dst[offset + i] = bigEndian[bigEndian.size - 1 - i]
            }
        }
    }
}
