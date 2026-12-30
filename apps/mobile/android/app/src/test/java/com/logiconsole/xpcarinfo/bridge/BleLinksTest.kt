package com.logiconsole.xpcarinfo.bridge

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class BleLinksTest {
    @Test
    fun rejectsSecondLinkToTheSameAddress() {
        assertFalse(BleLinks.admit(listOf("AA:BB:CC:DD:EE:01"), "AA:BB:CC:DD:EE:01"))
        assertFalse(BleLinks.admit(listOf("AA:BB:CC:DD:EE:01"), "AA:BB:CC:DD:EE:01"))
    }

    @Test
    fun admitsTheChargingPileWhileTheVehicleLinkIsHeld() {
        assertTrue(BleLinks.admit(listOf("AA:BB:CC:DD:EE:01"), "AA:BB:CC:DD:EE:02"))
    }

    @Test
    fun admitsTheFirstLink() {
        assertTrue(BleLinks.admit(emptyList(), "AA:BB:CC:DD:EE:01"))
    }

    @Test
    fun frameLabelWhitelistsKnownVehicleKeyFramesOnly() {
        assertEquals("auth_appn", BleFrameLabels.label(byteArrayOf(0xef.toByte(), 0x01, 0x04), true))
        assertEquals("auth_verify", BleFrameLabels.label(byteArrayOf(0xef.toByte(), 0x01, 0x10), true))
        assertEquals("auth_tbox", BleFrameLabels.label(byteArrayOf(0xed.toByte(), 0x11, 0x18), true))
        assertEquals("command", BleFrameLabels.label(byteArrayOf(0xed.toByte(), 0x11, 0x09), true))
        // 未知帧与充电桩帧只落 unknown，绝不回显原始前两字节。
        assertEquals("unknown", BleFrameLabels.label(byteArrayOf(0x1b, 0x7e.toByte(), 0x82.toByte()), true))
        assertEquals("unknown", BleFrameLabels.label(byteArrayOf(0xef.toByte(), 0x01, 0x04), false))
        assertEquals("unknown", BleFrameLabels.label(byteArrayOf(0x12), true))
    }
}
