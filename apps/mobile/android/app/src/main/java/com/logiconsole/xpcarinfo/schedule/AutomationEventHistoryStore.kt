package com.logiconsole.xpcarinfo.schedule

import android.content.Context
import android.content.SharedPreferences
import com.logiconsole.xpcarinfo.net.adbdiscover.MiniJson
import java.util.concurrent.locks.ReentrantLock

/**
 * `eventHistory.v1` 原生事件历史单一同步写者（Issue #74 / T1）。
 *
 * - 所有写操作经同一把锁串行化，并通过 [Storage.putString] 同步提交（SharedPreferences
 *   适配层使用 `Editor.commit()`），返回 true 即已落盘；
 * - 环形缓冲上限默认 200 条（超出丢弃最旧），追加按 eventId 幂等；
 * - 读取按 `(occurredAt, eventId)` 稳定排序并支持游标分页，同毫秒事件不重不漏；
 * - 持久化游标只允许单调前进，防止并发回退造成重复读取；
 * - 存储回调重入同一线程时 fail-closed 返回 false/空结果，避免锁重入破坏外层写入。
 */
class AutomationEventHistoryStore(
    private val storage: Storage,
    private val maxEntries: Int = MAX_ENTRIES,
) {
    interface Storage {
        fun getString(key: String): String?
        fun putString(key: String, value: String): Boolean
        fun remove(key: String): Boolean
    }

    /** SharedPreferences 同步适配：写操作全部走 Editor.commit()，成功才返回 true。 */
    class SharedPreferencesStorage(private val prefs: SharedPreferences) : Storage {
        override fun getString(key: String): String? = prefs.getString(key, null)

        override fun putString(key: String, value: String): Boolean =
            prefs.edit().putString(key, value).commit()

        override fun remove(key: String): Boolean = prefs.edit().remove(key).commit()
    }

    data class Entry(
        val eventId: String,
        val source: String,
        val type: String,
        val occurredAt: Long,
        val payload: Map<String, Any?> = emptyMap(),
        val schemaVersion: String = SCHEMA,
    )

    data class Cursor(
        val occurredAt: Long,
        val eventId: String,
    )

    data class Query(
        val cursor: Cursor? = null,
        val limit: Int? = null,
        val source: String? = null,
        val type: String? = null,
        val since: Long? = null,
        val until: Long? = null,
    )

    data class Page(
        val schemaVersion: String = SCHEMA,
        val entries: List<Entry>,
        val nextCursor: Cursor?,
    )

    /** 参数顺序兼容构造：`AutomationEventHistoryStore(maxEntries, storage)`。 */
    constructor(maxEntries: Int, storage: Storage) : this(storage, maxEntries)

    private val lock = ReentrantLock()

    init {
        require(maxEntries > 0) { "maxEntries must be positive" }
    }

    /** 追加一条事件历史；同步提交成功返回 true。 */
    fun append(entry: Entry): Boolean = guarded(false) { appendLocked(entry) }

    /** 语义别名：作为唯一写者同步提交一条事件。 */
    fun commit(entry: Entry): Boolean = append(entry)

    /** 分页读取事件历史。 */
    fun list(query: Query = Query()): Page = guarded(
        Page(schemaVersion = SCHEMA, entries = emptyList(), nextCursor = null),
    ) {
        listLocked(query)
    }

    /** 按 eventId 读取单条事件历史。 */
    fun read(eventId: String): Entry? = guarded(null) {
        val id = eventId.trim()
        if (id.isEmpty()) return@guarded null
        readEntriesLocked().firstOrNull { it.eventId == id }
    }

    /** 读取持久化游标；缺失/损坏返回 null。 */
    fun getCursor(): Cursor? = guarded(null) { getCursorLocked() }

    /** 写入/清空持久化游标；不允许回退到更早游标（回退返回 false）。 */
    fun setCursor(cursor: Cursor?): Boolean = guarded(false) { setCursorLocked(cursor) }

    /** 清空事件历史与游标；任一半失败且仍可读即 fail-closed 返回 false。 */
    fun clear(): Boolean = guarded(false) {
        try {
            val removedEvents = storage.remove(KEY_EVENTS)
            val removedCursor = storage.remove(KEY_CURSOR)
            val eventsCleared = removedEvents || storage.getString(KEY_EVENTS) == null
            val cursorCleared = removedCursor || storage.getString(KEY_CURSOR) == null
            eventsCleared && cursorCleared
        } catch (_: Exception) {
            false
        }
    }

    private fun <T> guarded(fallback: T, block: () -> T): T {
        // 存储回调重入同一线程：拒绝内层写入/读取，避免递归破坏外层一致性。
        if (lock.isHeldByCurrentThread) return fallback
        lock.lock()
        try {
            return block()
        } finally {
            lock.unlock()
        }
    }

    private fun appendLocked(entry: Entry): Boolean {
        val normalized = normalizeEntry(entry) ?: return false
        val existing = readEntriesLocked()
        if (existing.any { it.eventId == normalized.eventId }) return true
        val next = (existing + normalized).takeLast(maxEntries)
        return writeEntriesLocked(next)
    }

    private fun listLocked(query: Query): Page {
        val entries = readEntriesLocked()
        val sourceFilter = query.source?.trim()?.takeIf { it.isNotEmpty() }
        val typeFilter = query.type?.trim()?.takeIf { it.isNotEmpty() }
        val filtered = entries
            .asSequence()
            .filter { sourceFilter == null || it.source == sourceFilter }
            .filter { typeFilter == null || it.type == typeFilter }
            .filter { query.since == null || it.occurredAt >= query.since }
            .filter { query.until == null || it.occurredAt <= query.until }
            .filter { entry ->
                val cursor = query.cursor ?: return@filter true
                compare(entry.occurredAt, entry.eventId, cursor.occurredAt, cursor.eventId) > 0
            }
            .sortedWith(compareBy<Entry> { it.occurredAt }.thenBy { it.eventId })
            .toList()
        val requested = query.limit ?: DEFAULT_LIMIT
        val limit = if (requested <= 0) DEFAULT_LIMIT else requested.coerceAtMost(MAX_LIMIT)
        val hasMore = filtered.size > limit
        val pageEntries = filtered.take(limit)
        val nextCursor = if (hasMore && pageEntries.isNotEmpty()) {
            val last = pageEntries.last()
            Cursor(last.occurredAt, last.eventId)
        } else {
            null
        }
        return Page(schemaVersion = SCHEMA, entries = pageEntries, nextCursor = nextCursor)
    }

    private fun readEntriesLocked(): List<Entry> {
        val raw = runCatching { storage.getString(KEY_EVENTS) }.getOrNull() ?: return emptyList()
        val parsed = runCatching { MiniJson.parse(raw) }.getOrNull() as? List<*> ?: return emptyList()
        val out = ArrayList<Entry>(parsed.size)
        for (item in parsed) {
            runCatching { decodeEntry(item) }.getOrNull()?.let { out.add(it) }
        }
        return out.takeLast(maxEntries)
    }

    private fun writeEntriesLocked(entries: List<Entry>): Boolean {
        val encoded = ArrayList<Map<String, Any?>>(entries.size)
        for (entry in entries) {
            val map = LinkedHashMap<String, Any?>()
            map["schemaVersion"] = SCHEMA
            map["eventId"] = entry.eventId
            map["source"] = entry.source
            map["type"] = entry.type
            map["occurredAt"] = entry.occurredAt
            map["payload"] = entry.payload
            encoded.add(map)
        }
        return runCatching {
            storage.putString(KEY_EVENTS, MiniJson.stringify(encoded))
        }.getOrDefault(false)
    }

    private fun getCursorLocked(): Cursor? {
        val raw = runCatching { storage.getString(KEY_CURSOR) }.getOrNull() ?: return null
        val parsed = runCatching { MiniJson.parse(raw) }.getOrNull() as? Map<*, *> ?: return null
        val occurredAt = asLong(parsed["occurredAt"]) ?: return null
        val eventId = (parsed["eventId"] as? String)?.trim().orEmpty()
        if (eventId.isEmpty()) return null
        return Cursor(occurredAt, eventId)
    }

    private fun setCursorLocked(cursor: Cursor?): Boolean {
        if (cursor == null) {
            return try {
                storage.remove(KEY_CURSOR) || storage.getString(KEY_CURSOR) == null
            } catch (_: Exception) {
                false
            }
        }
        val eventId = cursor.eventId.trim()
        if (eventId.isEmpty() || cursor.occurredAt < 0L) return false
        val existing = getCursorLocked()
        if (existing != null) {
            val order = compare(cursor.occurredAt, eventId, existing.occurredAt, existing.eventId)
            if (order < 0) return false
            if (order == 0) return true
        }
        val map = LinkedHashMap<String, Any?>()
        map["occurredAt"] = cursor.occurredAt
        map["eventId"] = eventId
        return runCatching {
            storage.putString(KEY_CURSOR, MiniJson.stringify(map))
        }.getOrDefault(false)
    }

    private fun normalizeEntry(entry: Entry): Entry? {
        if (entry.schemaVersion != SCHEMA) return null
        val eventId = entry.eventId.trim()
        val source = entry.source.trim()
        val type = entry.type.trim()
        if (eventId.isEmpty() || type.isEmpty() || source !in VALID_SOURCES) return null
        if (entry.occurredAt < 0L) return null
        val payload = LinkedHashMap<String, Any?>()
        for ((key, value) in entry.payload) {
            payload[key] = sanitizeJsonValue(value)
        }
        return Entry(
            eventId = eventId,
            source = source,
            type = type,
            occurredAt = entry.occurredAt,
            payload = payload,
            schemaVersion = SCHEMA,
        )
    }

    private fun decodeEntry(raw: Any?): Entry? {
        val map = raw as? Map<*, *> ?: return null
        val schema = (map["schemaVersion"] as? String) ?: SCHEMA
        if (schema != SCHEMA) return null
        val eventId = (map["eventId"] as? String)?.trim().orEmpty()
        val source = (map["source"] as? String)?.trim().orEmpty()
        val type = (map["type"] as? String)?.trim().orEmpty()
        val occurredAt = asLong(map["occurredAt"]) ?: return null
        if (eventId.isEmpty() || type.isEmpty() || source !in VALID_SOURCES || occurredAt < 0L) {
            return null
        }
        val payload = LinkedHashMap<String, Any?>()
        val rawPayload = map["payload"] as? Map<*, *> ?: emptyMap<Any?, Any?>()
        for ((key, value) in rawPayload) {
            val name = key as? String ?: continue
            payload[name] = decodeJsonValue(value)
        }
        return Entry(
            eventId = eventId,
            source = source,
            type = type,
            occurredAt = occurredAt,
            payload = payload,
            schemaVersion = SCHEMA,
        )
    }

    private fun sanitizeJsonValue(value: Any?): Any? = when (value) {
        null, is Boolean, is String, is Long, is Int -> value
        is Double -> if (value.isFinite()) value else null
        is Float -> if (value.isFinite()) value.toDouble() else null
        is Number -> value.toDouble().takeIf { it.isFinite() }
        is MiniJson.JsonNumber -> value
        is Map<*, *> -> {
            val out = LinkedHashMap<String, Any?>()
            for ((key, item) in value) {
                val name = key as? String ?: continue
                out[name] = sanitizeJsonValue(item)
            }
            out
        }
        is Iterable<*> -> value.map { sanitizeJsonValue(it) }
        is Array<*> -> value.map { sanitizeJsonValue(it) }
        else -> value.toString()
    }

    private fun decodeJsonValue(value: Any?): Any? = when (value) {
        is MiniJson.JsonNumber -> {
            value.raw.toLongOrNull()
                ?: value.raw.toDoubleOrNull()?.takeIf { it.isFinite() }
                ?: value.raw
        }
        is Map<*, *> -> {
            val out = LinkedHashMap<String, Any?>()
            for ((key, item) in value) {
                val name = key as? String ?: continue
                out[name] = decodeJsonValue(item)
            }
            out
        }
        is List<*> -> value.map { decodeJsonValue(it) }
        else -> value
    }

    private fun asLong(value: Any?): Long? = when (value) {
        is Long -> value
        is Int -> value.toLong()
        is Double -> if (value.isFinite()) value.toLong() else null
        is Float -> if (value.isFinite()) value.toLong() else null
        is MiniJson.JsonNumber ->
            value.raw.toLongOrNull()
                ?: value.raw.toDoubleOrNull()?.takeIf { it.isFinite() }?.toLong()
        is String -> value.trim().toLongOrNull()
        else -> null
    }

    companion object {
        const val SCHEMA: String = "eventHistory.v1"
        const val KEY_EVENTS: String = "eventHistory.v1"
        const val KEY_CURSOR: String = "eventHistory.cursor.v1"
        const val MAX_ENTRIES: Int = 200
        const val DEFAULT_LIMIT: Int = 50
        const val MAX_LIMIT: Int = 200
        val VALID_SOURCES: Set<String> = setOf("alarm", "external", "manual", "ble", "poll", "phone")

        @Volatile
        private var instance: AutomationEventHistoryStore? = null

        /**
         * 进程级线程安全单例：锁在 Companion 对象上（不是 XpengScheduleModule 实例），
         * 供桥接模块与 Wave 2 原生 Handler 共享同一写者。
         */
        fun get(ctx: Context): AutomationEventHistoryStore {
            val existing = instance
            if (existing != null) return existing
            return synchronized(this) {
                instance ?: run {
                    val appCtx = ctx.applicationContext ?: ctx
                    val prefs = appCtx.getSharedPreferences(
                        ScheduleStore.PREFS_NAME,
                        Context.MODE_PRIVATE,
                    )
                    AutomationEventHistoryStore(SharedPreferencesStorage(prefs)).also { instance = it }
                }
            }
        }

        /** 测试专用：清空进程级单例引用。 */
        internal fun resetForTest() {
            synchronized(this) { instance = null }
        }

        fun compare(
            leftOccurredAt: Long,
            leftEventId: String,
            rightOccurredAt: Long,
            rightEventId: String,
        ): Int {
            if (leftOccurredAt != rightOccurredAt) {
                return if (leftOccurredAt < rightOccurredAt) -1 else 1
            }
            return leftEventId.compareTo(rightEventId)
        }
    }
}

typealias AutomationEventHistoryEntry = AutomationEventHistoryStore.Entry
typealias AutomationEventHistoryCursor = AutomationEventHistoryStore.Cursor
typealias AutomationEventHistoryQuery = AutomationEventHistoryStore.Query
typealias AutomationEventHistoryPage = AutomationEventHistoryStore.Page
