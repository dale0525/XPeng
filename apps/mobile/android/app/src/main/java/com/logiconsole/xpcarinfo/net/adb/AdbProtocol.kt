package com.logiconsole.xpcarinfo.net.adb

import java.io.EOFException
import java.io.IOException
import java.io.InputStream
import java.io.OutputStream

class AdbProtocolException(message: String) : IOException(message)

object AdbProtocol {
    const val A_SYNC = 0x434e5953
    const val A_CNXN = 0x4e584e43
    const val A_OPEN = 0x4e45504f
    const val A_OKAY = 0x59414b4f
    const val A_CLSE = 0x45534c43
    const val A_WRTE = 0x45545257
    const val A_AUTH = 0x48545541

    const val AUTH_TYPE_TOKEN = 1
    const val AUTH_TYPE_SIGNATURE = 2
    const val AUTH_TYPE_RSAPUBLICKEY = 3

    const val PROTOCOL_VERSION = 0x01000000
    const val CLIENT_MAX_DATA = 256 * 1024
    const val MIN_MAX_DATA = 4096
    const val HEADER_SIZE = 24
    const val MAX_PAYLOAD_LENGTH = 16 * 1024 * 1024

    data class Header(
        val command: Int,
        val arg0: Int,
        val arg1: Int,
        val dataLength: Int,
        val dataCrc32: Int,
        val magic: Int,
    )

    data class Message(
        val command: Int,
        val arg0: Int,
        val arg1: Int,
        val payload: ByteArray = ByteArray(0),
    ) {
        val magic: Int get() = command xor -1
        val dataCrc32: Int get() = checksum(payload)
    }

    /** ADB 的 data_crc32 是 payload 各无符号字节之和（uint32），兼容老 adbd。 */
    fun checksum(data: ByteArray): Int {
        var sum = 0
        for (b in data) {
            sum += b.toInt() and 0xff
        }
        return sum
    }

    fun encodeHeader(
        command: Int,
        arg0: Int,
        arg1: Int,
        dataLength: Int,
        dataCrc32: Int,
        magic: Int = command xor -1,
    ): ByteArray {
        val out = ByteArray(HEADER_SIZE)
        putIntLE(out, 0, command)
        putIntLE(out, 4, arg0)
        putIntLE(out, 8, arg1)
        putIntLE(out, 12, dataLength)
        putIntLE(out, 16, dataCrc32)
        putIntLE(out, 20, magic)
        return out
    }

    fun decodeHeader(bytes: ByteArray): Header {
        if (bytes.size < HEADER_SIZE) {
            throw AdbProtocolException("Truncated ADB header: ${bytes.size} bytes")
        }
        val command = readIntLE(bytes, 0)
        val arg0 = readIntLE(bytes, 4)
        val arg1 = readIntLE(bytes, 8)
        val dataLength = readIntLE(bytes, 12)
        val dataCrc32 = readIntLE(bytes, 16)
        val magic = readIntLE(bytes, 20)
        val expectedMagic = command xor -1
        if (magic != expectedMagic) {
            throw AdbProtocolException(
                "Bad ADB header magic: command=0x${command.toUInt().toString(16)} " +
                    "magic=0x${magic.toUInt().toString(16)} expected=0x${expectedMagic.toUInt().toString(16)}",
            )
        }
        if (dataLength < 0) {
            throw AdbProtocolException("Negative ADB payload length: $dataLength")
        }
        if (dataLength > MAX_PAYLOAD_LENGTH) {
            throw AdbProtocolException("ADB payload length too large: $dataLength")
        }
        return Header(command, arg0, arg1, dataLength, dataCrc32, magic)
    }

    fun encodeMessage(message: Message): ByteArray {
        val payload = message.payload
        val header = encodeHeader(
            command = message.command,
            arg0 = message.arg0,
            arg1 = message.arg1,
            dataLength = payload.size,
            dataCrc32 = checksum(payload),
        )
        val out = ByteArray(HEADER_SIZE + payload.size)
        System.arraycopy(header, 0, out, 0, HEADER_SIZE)
        if (payload.isNotEmpty()) {
            System.arraycopy(payload, 0, out, HEADER_SIZE, payload.size)
        }
        return out
    }

    fun decodeMessage(header: Header, payload: ByteArray): Message {
        if (payload.size != header.dataLength) {
            throw AdbProtocolException(
                "ADB payload length mismatch: header=${header.dataLength}, actual=${payload.size}",
            )
        }
        val actualCrc = checksum(payload)
        if (actualCrc != header.dataCrc32) {
            throw AdbProtocolException(
                "ADB payload checksum mismatch: header=${header.dataCrc32.toUInt()}, actual=${actualCrc.toUInt()}",
            )
        }
        return Message(header.command, header.arg0, header.arg1, payload)
    }

    fun readMessage(
        input: InputStream,
        maxPayloadLength: Int = MAX_PAYLOAD_LENGTH,
    ): Message {
        val headerBytes = ByteArray(HEADER_SIZE)
        readFully(input, headerBytes, 0, HEADER_SIZE)
        val header = decodeHeader(headerBytes)
        if (header.dataLength > maxPayloadLength) {
            throw AdbProtocolException(
                "ADB payload length ${header.dataLength} exceeds limit $maxPayloadLength",
            )
        }
        val payload = ByteArray(header.dataLength)
        if (payload.isNotEmpty()) {
            readFully(input, payload, 0, payload.size)
        }
        return decodeMessage(header, payload)
    }

    fun writeMessage(output: OutputStream, message: Message) {
        output.write(encodeMessage(message))
        output.flush()
    }

    fun commandName(command: Int): String = when (command) {
        A_SYNC -> "SYNC"
        A_CNXN -> "CNXN"
        A_OPEN -> "OPEN"
        A_OKAY -> "OKAY"
        A_CLSE -> "CLSE"
        A_WRTE -> "WRTE"
        A_AUTH -> "AUTH"
        else -> "0x${command.toUInt().toString(16)}"
    }

    private fun readFully(input: InputStream, buffer: ByteArray, offset: Int, length: Int) {
        var readTotal = 0
        while (readTotal < length) {
            val n = input.read(buffer, offset + readTotal, length - readTotal)
            if (n < 0) {
                throw EOFException("Unexpected EOF while reading ADB packet ($readTotal/$length bytes)")
            }
            if (n == 0) continue
            readTotal += n
        }
    }

    private fun putIntLE(dst: ByteArray, offset: Int, value: Int) {
        dst[offset] = (value and 0xff).toByte()
        dst[offset + 1] = ((value ushr 8) and 0xff).toByte()
        dst[offset + 2] = ((value ushr 16) and 0xff).toByte()
        dst[offset + 3] = ((value ushr 24) and 0xff).toByte()
    }

    private fun readIntLE(src: ByteArray, offset: Int): Int {
        return (src[offset].toInt() and 0xff) or
            ((src[offset + 1].toInt() and 0xff) shl 8) or
            ((src[offset + 2].toInt() and 0xff) shl 16) or
            ((src[offset + 3].toInt() and 0xff) shl 24)
    }
}
