package com.logiconsole.xpcarinfo.bridge

/**
 * 原生 BLE 明细行的小型环形缓冲（Issue #20 · Spec §4.8）。
 *
 * 只保存 gatt / auth / msgid 三类已脱敏明细行（由 `XpengBleModule.logBleDiag` 写入），
 * `rx/tx` 帧行绝不入环。JS 侧在每次 BLE 动作收尾时经 `recentBleDiagSince(cursor)` 拉取
 * 上次游标之后的新增行合并进体检快照；无定时轮询、无额外 BLE 操作。
 *
 * 每条 push 分配单调递增序号（seq），`clear()` 只清空条目、不重置序号：旧游标不会因为
 * 清空而「卡在」新行之前，也不会把清空前的旧行重新交给新一次拉取。
 *
 * 纯 Kotlin 类（不依赖 Android 类型与 LogScrubber），可直接跑 JVM 单测。
 */
class BleDiagRing(private val capacity: Int = DEFAULT_CAPACITY) {
    private val lock = Any()
    private data class Entry(val seq: Long, val line: String)
    private val items = ArrayDeque<Entry>()
    private var nextSeq = 0L

    /** 增量读取结果：`seq` 是本次已交付的最后一条序号（下次拉取传它做游标）。 */
    data class Batch(val seq: Long, val lines: List<String>)

    init {
        require(capacity > 0) { "capacity must be positive" }
    }

    /** 追加一条明细行；超过容量时淘汰最旧。 */
    fun push(line: String) {
        if (line.isEmpty()) return
        synchronized(lock) {
            val seq = ++nextSeq
            while (items.size >= capacity) items.removeFirst()
            items.addLast(Entry(seq, line))
        }
    }

    /**
     * 返回最近 `limit` 条的有序拷贝（最旧在前、最新在后）；`limit` 默认等于容量。
     * 返回的是独立列表，调用方修改不会影响环内状态。
     */
    fun snapshot(limit: Int = capacity): List<String> {
        synchronized(lock) {
            val n = minOf(limit.coerceAtLeast(0), items.size)
            if (n == 0) return emptyList()
            return items.subList(items.size - n, items.size).map { it.line }
        }
    }

    /**
     * 增量读取：只返回序号大于 `sinceSeq` 的新增行（最多最近 `limit` 条，最旧在前）。
     *
     * 返回的 `seq` 是本次交付的最后一条序号；没有新增时原样返回 `sinceSeq`，
     * 因此同一批明细只会被交付一次。
     */
    fun snapshotSince(sinceSeq: Long, limit: Int = RECENT_LIMIT): Batch {
        synchronized(lock) {
            val fresh = items.filter { it.seq > sinceSeq }
            val n = minOf(limit.coerceAtLeast(0), fresh.size)
            if (n == 0) return Batch(sinceSeq, emptyList())
            val tail = fresh.subList(fresh.size - n, fresh.size)
            return Batch(tail.last().seq, tail.map { it.line })
        }
    }

    /** 当前已分配的最大序号（无条目时仍是历史最大值，单调递增）。 */
    fun currentSeq(): Long = synchronized(lock) { nextSeq }

    /** 当前条数。 */
    fun size(): Int = synchronized(lock) { items.size }

    /** 清空条目（序号保持单调，旧游标不会卡死新行）。 */
    fun clear() {
        synchronized(lock) { items.clear() }
    }

    companion object {
        /** 环容量（Spec §4.8）。 */
        const val DEFAULT_CAPACITY = 32

        /** 单次拉取上限（`recentBleDiag` 返回最近 ≤24 条）。 */
        const val RECENT_LIMIT = 24
    }
}
