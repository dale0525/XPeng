package com.logiconsole.xpcarinfo.schedule

import java.net.URLDecoder
import java.nio.charset.StandardCharsets

/**
 * 外部连招深链白名单与 token 校验纯逻辑（JVM 可测）。
 *
 * 只放行 `xpeng://schedule/trigger`；taskId/token 做格式校验，token 必须与本地安全
 * 令牌常量时间相等，缺失或错误一律拒绝（fail-closed）。
 */
object ScheduleDeepLinkLogic {
    const val SCHEME = "xpeng"
    const val HOST = "schedule"
    const val PATH_TRIGGER = "/trigger"
    const val EXTRA_CONSUMED = "xpeng.schedule.deepLink.consumed"

    private val TASK_ID_REGEX = Regex("^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$")
    private val TOKEN_REGEX = Regex("^[0-9a-f]{32,128}$")
    private val LOG_ID_REGEX = Regex("^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$")

    data class Candidate(
        val scheme: String?,
        val host: String?,
        val path: String?,
        val query: String?,
        val alreadyConsumed: Boolean,
    )

    sealed class Result {
        data class Accepted(
            val taskId: String,
            val confirm: Boolean,
            val enqueuedAt: Long,
            val token: String,
            val logId: String? = null,
        ) : Result()

        data class Rejected(val reason: String) : Result()
    }

    fun parseQuery(raw: String?): Map<String, String> {
        if (raw.isNullOrBlank()) return emptyMap()
        val out = LinkedHashMap<String, String>()
        for (pair in raw.split('&')) {
            if (pair.isEmpty()) continue
            val index = pair.indexOf('=')
            val rawKey = if (index >= 0) pair.substring(0, index) else pair
            val rawValue = if (index >= 0) pair.substring(index + 1) else ""
            val key = decode(rawKey)
            val value = decode(rawValue)
            if (key.isNotEmpty() && !out.containsKey(key)) out[key] = value
        }
        return out
    }

    private fun decode(raw: String): String =
        try {
            URLDecoder.decode(raw, StandardCharsets.UTF_8.name())
        } catch (_: Exception) {
            raw
        }

    fun isValidTaskId(raw: String?): Boolean = raw != null && TASK_ID_REGEX.matches(raw)

    fun isValidToken(raw: String?): Boolean = raw != null && TOKEN_REGEX.matches(raw)

    fun isValidLogId(raw: String?): Boolean = raw != null && LOG_ID_REGEX.matches(raw)

    /**
     * 校验一次深链请求。
     *
     * - `confirm=true`（通知拉起前台确认）：token 只能与独立本地确认令牌 `confirmToken`
     *   常量时间相等，绝不回退外部触发 token；
     * - 静默触发（`confirm=false`）：必须外部触发已开启且 token 与已配置令牌常量时间相等。
     */
    fun evaluate(
        candidate: Candidate,
        config: TriggerConfig,
        confirmToken: String,
        now: Long,
    ): Result {
        if (candidate.alreadyConsumed) return Result.Rejected("consumed")
        if (candidate.scheme != SCHEME) return Result.Rejected("scheme")
        if (candidate.host != HOST) return Result.Rejected("host")
        if (candidate.path != PATH_TRIGGER) return Result.Rejected("path")
        val params = parseQuery(candidate.query)
        val taskId = params["taskId"]?.trim().orEmpty()
        if (!isValidTaskId(taskId)) return Result.Rejected("taskId")
        val token = params["token"]?.trim().orEmpty()
        if (!isValidToken(token)) return Result.Rejected("token")
        val rawLogId = params["logId"]?.trim().orEmpty()
        val logId = if (rawLogId.isEmpty()) {
            null
        } else {
            if (!isValidLogId(rawLogId)) return Result.Rejected("logId")
            rawLogId
        }
        val confirm = params["confirm"] == "1" || params["confirm"] == "true"
        if (confirm) {
            if (confirmToken.isBlank()) return Result.Rejected("disabled")
            if (!ScheduleCrypto.constantTimeEquals(token, confirmToken)) {
                return Result.Rejected("token_mismatch")
            }
            return Result.Accepted(taskId = taskId, confirm = true, enqueuedAt = now, token = token, logId = logId)
        }
        if (!config.enabled || config.token.isBlank()) return Result.Rejected("disabled")
        if (!ScheduleCrypto.constantTimeEquals(token, config.token)) {
            return Result.Rejected("token_mismatch")
        }
        return Result.Accepted(taskId = taskId, confirm = false, enqueuedAt = now, token = token, logId = logId)
    }
}

/** 线程安全的待消费深链队列（有界；同一 taskId+confirm 在未消费前去重）。 */
class SchedulePendingQueue(private val maxSize: Int = 16) {
    private val lock = Any()
    private val items = ArrayDeque<PendingDeepLink>()

    fun offer(item: PendingDeepLink): Boolean = synchronized(lock) {
        if (items.any { it.taskId == item.taskId && it.confirm == item.confirm }) return false
        if (items.size >= maxSize) items.removeFirst()
        items.addLast(item)
        true
    }

    fun poll(): PendingDeepLink? = synchronized(lock) {
        if (items.isEmpty()) null else items.removeFirst()
    }

    fun size(): Int = synchronized(lock) { items.size }

    fun clear() = synchronized(lock) { items.clear() }
}
