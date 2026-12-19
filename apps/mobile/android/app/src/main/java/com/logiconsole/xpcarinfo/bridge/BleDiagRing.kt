package com.logiconsole.xpcarinfo.bridge

/**
 * 原生 BLE 明细行的小型环形缓冲（Issue #20 · Spec §4.8）。
 *
 * 只保存 gatt / auth / msgid 三类已脱敏明细行（由 `XpengBleModule.logBleDiag` 写入），
 * `rx/tx` 帧行绝不入环。JS 侧在每次 BLE 动作收尾时经 `recentBleDiag()` 拉取最近 ≤24 条
 * 合并进体检快照；无定时轮询、无额外 BLE 操作。
 *
 * 纯 Kotlin 类（不依赖 Android 类型与 LogScrubber），可直接跑 JVM 单测。
 */
class BleDiagRing(private val capacity: Int = DEFAULT_CAPACITY) {
    private val lock = Any()
    private val items = ArrayDeque<String>()

    init {
        require(capacity > 0) { "capacity must be positive" }
    }

    /** 追加一条明细行；超过容量时淘汰最旧。 */
    fun push(line: String) {
        if (line.isEmpty()) return
        synchronized(lock) {
            while (items.size >= capacity) items.removeFirst()
            items.addLast(line)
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
            return items.subList(items.size - n, items.size).toList()
        }
    }

    /** 当前条数。 */
    fun size(): Int = synchronized(lock) { items.size }

    /** 清空。 */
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
