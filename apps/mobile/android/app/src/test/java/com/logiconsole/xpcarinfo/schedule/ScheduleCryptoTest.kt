package com.logiconsole.xpcarinfo.schedule

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertTrue
import org.junit.Assert.assertThrows
import org.junit.Test

class ScheduleCryptoTest {
    @Test
    fun generates32HexToken() {
        val token = ScheduleCrypto.generateToken()
        assertEquals(32, token.length)
        assertTrue(Regex("^[0-9a-f]{32}$").matches(token))
    }

    @Test
    fun tokensAreUnique() {
        val seen = HashSet<String>()
        repeat(200) {
            assertTrue(seen.add(ScheduleCrypto.generateToken()))
        }
    }

    @Test
    fun randomBytesReturnsRequestedLengthAndVaries() {
        for (length in listOf(1, 16, 32, 64)) {
            val bytes = ScheduleCrypto.randomBytes(length)
            assertEquals(length, bytes.size)
            val hex = ScheduleCrypto.randomBytesHex(length)
            assertEquals(length * 2, hex.length)
            assertTrue(Regex("^[0-9a-f]+$").matches(hex))
        }
        val a = ScheduleCrypto.randomBytesHex(16)
        val b = ScheduleCrypto.randomBytesHex(16)
        assertNotEquals(a, b)
    }

    @Test
    fun rejectsOutOfRangeLengths() {
        assertThrows(IllegalArgumentException::class.java) { ScheduleCrypto.randomBytes(0) }
        assertThrows(IllegalArgumentException::class.java) { ScheduleCrypto.randomBytes(-1) }
        assertThrows(IllegalArgumentException::class.java) { ScheduleCrypto.randomBytes(1025) }
    }

    @Test
    fun constantTimeEqualsMatchesOnlyIdenticalStrings() {
        val token = ScheduleCrypto.generateToken()
        assertTrue(ScheduleCrypto.constantTimeEquals(token, token))
        assertFalse(ScheduleCrypto.constantTimeEquals(token, "a".repeat(32)))
        // 不等长
        assertFalse(ScheduleCrypto.constantTimeEquals(token, token.dropLast(1)))
        assertFalse(ScheduleCrypto.constantTimeEquals(token, ""))
        // 空串/空值
        assertTrue(ScheduleCrypto.constantTimeEquals("", ""))
        assertFalse(ScheduleCrypto.constantTimeEquals(null, token))
        assertFalse(ScheduleCrypto.constantTimeEquals(token, null))
        assertFalse(ScheduleCrypto.constantTimeEquals(null, null))
    }
}
