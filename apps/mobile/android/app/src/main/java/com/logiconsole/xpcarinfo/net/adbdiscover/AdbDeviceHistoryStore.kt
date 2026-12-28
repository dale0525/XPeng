package com.logiconsole.xpcarinfo.net.adbdiscover

import java.math.BigDecimal
import java.util.concurrent.ConcurrentHashMap

/** 轻量键值存储抽象：纯 JVM 单测用内存 Map，Android 层用 SharedPreferences 适配。 */
interface KeyValueStore {
    fun getString(key: String): String?
    fun putString(key: String, value: String)

    /**
     * 共享锁身份：同一底层存储的多个适配器应返回同一对象，确保 read-modify-write
     * 串行执行。默认按实现对象身份协调。
     */
    val lockKey: Any get() = this
}

/** 一条 ADB 设备历史记录。 */
data class AdbDeviceHistoryEntry(
    val host: String,
    val port: Int,
    val alias: String? = null,
    val lastModel: String? = null,
    val lastAbis: List<String> = emptyList(),
    val lastConnectedAtMs: Long = 0L,
) {
    val endpointKey: String
        get() = "${normalizeHost(host)}:$port"

    companion object {
        internal fun normalizeHost(host: String): String = host.trim().lowercase(java.util.Locale.ROOT)
    }
}

/** 按底层存储的 [KeyValueStore.lockKey] 复用同一把锁，避免多实例交叉写互相覆盖。 */
private object StoreLocks {
    private val locks = ConcurrentHashMap<Any, Any>()

    fun forStore(store: KeyValueStore): Any {
        val key = store.lockKey
        val existing = locks[key]
        if (existing != null) return existing
        val created = Any()
        return locks.putIfAbsent(key, created) ?: created
    }
}

/**
 * ADB 设备历史存储（纯 JVM 可测，线程安全）。
 *
 * 每次操作都在共享锁下从底层 [KeyValueStore] 重新读取最新 JSON，写操作按
 * read-modify-write 执行，因此共享同一底层存储的多个实例不会互相覆盖。
 * 序列化使用内置 [MiniJson]，不依赖 Android `org.json`；损坏内容自动容错，
 * 单条脏记录跳过，不抛异常。
 */
class AdbDeviceHistoryStore(private val store: KeyValueStore) {
    companion object {
        const val PREFS_NAME = "xpeng"
        const val PREFS_KEY = "adb.history.v1"
        const val MAX_ENTRIES = 20

        private fun normalizeOptional(value: String?): String? {
            val trimmed = value?.trim()
            return if (trimmed.isNullOrEmpty()) null else trimmed
        }

        private fun normalizeAbis(abis: List<String>): List<String> {
            val result = LinkedHashSet<String>()
            for (raw in abis) {
                val trimmed = raw.trim()
                if (trimmed.isNotEmpty()) result.add(trimmed)
            }
            return result.toList()
        }
    }

    /**
     * 新增或更新一条连接记录。
     *
     * [alias] / [lastModel] / [lastAbis] 为 null 表示本次未提供，保留已有值；
     * 传入非 null 时覆盖（别名/型号 trim 后空白视为清空）。显式重命名或清空
     * 别名请用 [updateAlias]。
     */
    fun upsert(
        host: String,
        port: Int,
        alias: String? = null,
        lastModel: String? = null,
        lastAbis: List<String>? = null,
        connectedAtMs: Long = System.currentTimeMillis(),
    ): AdbDeviceHistoryEntry = synchronized(StoreLocks.forStore(store)) {
        require(port in 1..65535) { "port 必须在 1..65535" }
        val cleanHost = host.trim()
        require(cleanHost.isNotEmpty()) { "host 不能为空" }

        val entries = loadEntries().toMutableList()
        val key = endpointKeyOf(cleanHost, port)
        val existing = entries.firstOrNull { endpointKeyOf(it.host, it.port) == key }
        entries.removeAll { endpointKeyOf(it.host, it.port) == key }

        val entry = AdbDeviceHistoryEntry(
            host = cleanHost,
            port = port,
            alias = if (alias != null) normalizeOptional(alias) else existing?.alias,
            lastModel = if (lastModel != null) normalizeOptional(lastModel) else existing?.lastModel,
            lastAbis = if (lastAbis != null) normalizeAbis(lastAbis) else existing?.lastAbis.orEmpty(),
            lastConnectedAtMs = connectedAtMs,
        )
        entries.add(0, entry)
        val trimmed = entries
            .sortedWith(compareByDescending { it.lastConnectedAtMs })
            .take(MAX_ENTRIES)
        if (!persist(trimmed)) {
            throw IllegalStateException("保存 ADB 设备历史失败")
        }
        entry
    }

    /** 按最近连接时间降序返回全部记录（每次从底层存储读取最新快照）。 */
    fun list(): List<AdbDeviceHistoryEntry> = synchronized(StoreLocks.forStore(store)) {
        loadEntries()
    }

    /**
     * 修改或清空（blank → null）指定设备别名；目标不存在返回 false。
     * 底层同步写入失败时也返回 false，绝不误报成功。
     */
    fun updateAlias(host: String, port: Int, alias: String?): Boolean =
        synchronized(StoreLocks.forStore(store)) {
            val entries = loadEntries().toMutableList()
            val key = endpointKeyOf(host, port)
            val index = entries.indexOfFirst { endpointKeyOf(it.host, it.port) == key }
            if (index < 0) return@synchronized false
            entries[index] = entries[index].copy(alias = normalizeOptional(alias))
            persist(entries)
        }

    /** 删除指定设备，返回是否实际删除且写入成功。 */
    fun remove(host: String, port: Int): Boolean =
        synchronized(StoreLocks.forStore(store)) {
            val entries = loadEntries().toMutableList()
            val key = endpointKeyOf(host, port)
            val removed = entries.removeAll { endpointKeyOf(it.host, it.port) == key }
            if (removed) persist(entries) else false
        }

    /** 清空全部记录；同步写入失败时抛出明确异常，不伪装成功。 */
    fun clear() {
        synchronized(StoreLocks.forStore(store)) {
            if (!persist(emptyList())) {
                throw IllegalStateException("清空 ADB 设备历史失败")
            }
        }
    }

    private fun loadEntries(): List<AdbDeviceHistoryEntry> {
        val raw = try {
            store.getString(PREFS_KEY)
        } catch (_: Exception) {
            null
        }
        if (raw.isNullOrBlank()) return emptyList()
        val decoded = try {
            decode(raw)
        } catch (_: Exception) {
            emptyList()
        }
        val deduped = LinkedHashMap<String, AdbDeviceHistoryEntry>()
        for (entry in decoded) {
            val key = entry.endpointKey
            val existing = deduped[key]
            if (existing == null || entry.lastConnectedAtMs >= existing.lastConnectedAtMs) {
                deduped[key] = entry
            }
        }
        return deduped.values
            .sortedWith(compareByDescending { it.lastConnectedAtMs })
            .take(MAX_ENTRIES)
    }

    /**
     * 同步写入底层存储。返回 false 表示写入失败（例如 SharedPreferences 同步抛错），
     * 调用方必须据此避免报告成功；不改变 `apply()` 的非阻塞语义。
     */
    private fun persist(entries: List<AdbDeviceHistoryEntry>): Boolean {
        val root = linkedMapOf<String, Any?>(
            "version" to 1,
            "entries" to entries.map { entry ->
                linkedMapOf<String, Any?>(
                    "host" to entry.host,
                    "port" to entry.port,
                    "alias" to entry.alias,
                    "lastModel" to entry.lastModel,
                    "lastAbis" to entry.lastAbis,
                    "lastConnectedAtMs" to entry.lastConnectedAtMs,
                )
            },
        )
        return try {
            store.putString(PREFS_KEY, MiniJson.stringify(root))
            true
        } catch (_: RuntimeException) {
            false
        }
    }

    private fun decode(raw: String): List<AdbDeviceHistoryEntry> {
        val root = MiniJson.parse(raw) as? Map<*, *> ?: return emptyList()
        val array = root["entries"] as? List<*> ?: return emptyList()
        val result = ArrayList<AdbDeviceHistoryEntry>()
        for (item in array) {
            val entry = decodeEntry(item) ?: continue
            result.add(entry)
        }
        return result
    }

    private fun decodeEntry(raw: Any?): AdbDeviceHistoryEntry? {
        val obj = raw as? Map<*, *> ?: return null
        val host = (obj["host"] as? String)?.trim() ?: return null
        if (host.isEmpty()) return null

        val port = numberToLong(obj["port"]) ?: return null
        if (port !in 1..65535) return null

        val connectedAt = numberToLong(obj["lastConnectedAtMs"]) ?: return null

        val alias = when {
            !obj.containsKey("alias") -> null
            obj["alias"] == null -> null
            obj["alias"] is String -> normalizeOptional(obj["alias"] as String)
            else -> return null
        }
        val lastModel = when {
            !obj.containsKey("lastModel") -> null
            obj["lastModel"] == null -> null
            obj["lastModel"] is String -> normalizeOptional(obj["lastModel"] as String)
            else -> return null
        }
        val lastAbis = when {
            !obj.containsKey("lastAbis") || obj["lastAbis"] == null -> emptyList()
            obj["lastAbis"] is List<*> -> {
                val items = obj["lastAbis"] as List<*>
                if (items.any { it !is String }) return null
                normalizeAbis(items.map { it as String })
            }
            else -> return null
        }

        return AdbDeviceHistoryEntry(
            host = host,
            port = port.toInt(),
            alias = alias,
            lastModel = lastModel,
            lastAbis = lastAbis,
            lastConnectedAtMs = connectedAt,
        )
    }

    private fun numberToLong(value: Any?): Long? = when (value) {
        is MiniJson.JsonNumber -> {
            // 精确保留原始数字，拒绝溢出或带小数的输入（如 9223372036854775808.0、
            // 5555.0000000000001），避免 Double 舍入成合法整数。
            try {
                BigDecimal(value.raw).longValueExact()
            } catch (_: ArithmeticException) {
                null
            } catch (_: NumberFormatException) {
                null
            }
        }
        is Long -> value
        is Int -> value.toLong()
        is Double -> {
            if (!value.isFinite()) {
                null
            } else {
                val longValue = value.toLong()
                if (longValue.toDouble() == value) longValue else null
            }
        }
        else -> null
    }

    private fun endpointKeyOf(host: String, port: Int): String =
        "${AdbDeviceHistoryEntry.normalizeHost(host)}:$port"
}
