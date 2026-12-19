package com.logiconsole.xpcarinfo.bridge

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotSame
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * 原生 BLE 明细环（Issue #20 · Spec §7.2）：容量 32 淘汰最旧、顺序保留、
 * snapshot 为独立拷贝、clear 清空、recent 上限 24。
 */
class BleDiagRingTest {

    @Test
    fun keepsAtMostCapacityAndEvictsOldest() {
        val ring = BleDiagRing()
        for (i in 0 until 40) ring.push("line-$i")
        assertEquals(BleDiagRing.DEFAULT_CAPACITY, ring.size())
        val snap = ring.snapshot()
        assertEquals(32, snap.size)
        assertEquals("line-8", snap.first())
        assertEquals("line-39", snap.last())
        assertEquals((8 until 40).map { "line-$it" }, snap)
    }

    @Test
    fun snapshotReturnsRecentLimitedCopy() {
        val ring = BleDiagRing()
        for (i in 0 until 30) ring.push("line-$i")
        val recent = ring.snapshot(BleDiagRing.RECENT_LIMIT)
        assertEquals(24, recent.size)
        assertEquals("line-6", recent.first())
        assertEquals("line-29", recent.last())
        // 环内仍是 30 条（snapshot 只取窗口，不移除）。
        assertEquals(30, ring.size())
        // limit 大于现有条数时返回全部；limit <= 0 返回空。
        assertEquals(30, ring.snapshot(100).size)
        assertEquals(0, ring.snapshot(0).size)
    }

    @Test
    fun snapshotIsIndependentCopy() {
        val ring = BleDiagRing()
        ring.push("a")
        ring.push("b")
        val first = ring.snapshot()
        ring.push("c")
        assertEquals(listOf("a", "b"), first)
        assertEquals(listOf("a", "b", "c"), ring.snapshot())
        assertNotSame(first, ring.snapshot())
    }

    @Test
    fun clearRemovesAll() {
        val ring = BleDiagRing()
        ring.push("a")
        ring.push("b")
        ring.clear()
        assertEquals(0, ring.size())
        assertTrue(ring.snapshot().isEmpty())
    }

    @Test
    fun ignoresEmptyLinesAndRespectsCustomCapacity() {
        val ring = BleDiagRing(capacity = 3)
        ring.push("")
        ring.push("a")
        ring.push("b")
        ring.push("c")
        ring.push("d")
        assertEquals(listOf("b", "c", "d"), ring.snapshot())
    }

    @Test
    fun snapshotSinceReturnsOnlyNewLinesWithCursor() {
        val ring = BleDiagRing()
        ring.push("a")
        ring.push("b")
        val first = ring.snapshotSince(0)
        assertEquals(2L, first.seq)
        assertEquals(listOf("a", "b"), first.lines)
        // 同一游标再拉：不重复交付。
        val repeat = ring.snapshotSince(first.seq)
        assertEquals(first.seq, repeat.seq)
        assertTrue(repeat.lines.isEmpty())
        ring.push("c")
        val second = ring.snapshotSince(first.seq)
        assertEquals(3L, second.seq)
        assertEquals(listOf("c"), second.lines)
        // 增量接口也受单次 limit 限制，且游标推进到已交付的最后一条。
        val ring2 = BleDiagRing()
        for (i in 0 until 30) ring2.push("line-$i")
        val limited = ring2.snapshotSince(0, BleDiagRing.RECENT_LIMIT)
        assertEquals(24, limited.lines.size)
        assertEquals("line-6", limited.lines.first())
        assertEquals("line-29", limited.lines.last())
        assertEquals(30L, limited.seq)
    }

    @Test
    fun clearKeepsSequenceMonotonicSoOldCursorStillSeesNewLines() {
        val ring = BleDiagRing()
        ring.push("a")
        ring.push("b")
        val before = ring.snapshotSince(0)
        ring.clear()
        assertTrue(ring.snapshotSince(before.seq).lines.isEmpty())
        ring.push("c")
        val after = ring.snapshotSince(before.seq)
        assertEquals(listOf("c"), after.lines)
        assertTrue(after.seq > before.seq)
        // 即使游标重置为 0，清空前的旧行也不会重新交付。
        assertEquals(listOf("c"), ring.snapshotSince(0).lines)
    }
}
