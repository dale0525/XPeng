package com.logiconsole.xpcarinfo.schedule

import android.content.Context
import android.content.Intent
import android.util.Log

/**
 * 外部连招深链收件箱（冷/热启动单例）。
 *
 * 参照 `AdbShareInbox` 的 `EXTRA_CONSUMED` 标记 + 线程安全 pending 队列：
 * - 同一个 Intent 在 Activity 重建 / 重复 `onNewIntent` 时不会重复消费；
 * - 冷启动先入队，等 JS 调 `consumePendingDeepLink` 再取走；
 * - 严格白名单 `xpeng://schedule/trigger`，token 常量时间比较；
 * - 日志只记 taskId / 拒绝原因，绝不打印明文 token。
 */
object ScheduleDeepLinkInbox {
    private const val TAG = "XPSchedule"
    private val queue = SchedulePendingQueue()

    fun handleIntent(ctx: Context, intent: Intent?): Boolean {
        if (intent == null) return false
        if (intent.action != Intent.ACTION_VIEW) return false
        val data = intent.data ?: return false
        val scheme = data.scheme
        val host = data.host
        val path = data.path
        if (scheme != ScheduleDeepLinkLogic.SCHEME ||
            host != ScheduleDeepLinkLogic.HOST ||
            path != ScheduleDeepLinkLogic.PATH_TRIGGER
        ) {
            return false
        }
        val alreadyConsumed = try {
            intent.getBooleanExtra(ScheduleDeepLinkLogic.EXTRA_CONSUMED, false)
        } catch (_: Throwable) {
            false
        }
        if (alreadyConsumed) return false
        try {
            intent.putExtra(ScheduleDeepLinkLogic.EXTRA_CONSUMED, true)
        } catch (_: Throwable) {
            // 标记失败时仍交给队列去重兑底
        }
        val candidate = ScheduleDeepLinkLogic.Candidate(
            scheme = scheme,
            host = host,
            path = path,
            query = data.encodedQuery,
            alreadyConsumed = false,
        )
        // 白名单命中后才访问 SharedPreferences，避免无关 Intent 在主线程做同步磁盘 IO。
        val appCtx = ctx.applicationContext ?: ctx
        val store = ScheduleStore.get(appCtx)
        val config = store.readTriggerConfig()
        val confirmToken = store.getOrCreateConfirmToken()
        return when (val result = ScheduleDeepLinkLogic.evaluate(candidate, config, confirmToken, System.currentTimeMillis())) {
            is ScheduleDeepLinkLogic.Result.Accepted -> {
                val queued = queue.offer(
                    PendingDeepLink(
                        taskId = result.taskId,
                        confirm = result.confirm,
                        enqueuedAt = result.enqueuedAt,
                        token = result.token,
                        logId = result.logId,
                    ),
                )
                Log.i(TAG, "deep link accepted task=${result.taskId} confirm=${result.confirm} queued=$queued")
                true
            }
            is ScheduleDeepLinkLogic.Result.Rejected -> {
                Log.w(TAG, "deep link rejected reason=${result.reason}")
                true
            }
        }
    }

    fun consumePending(): PendingDeepLink? = queue.poll()

    fun pendingSize(): Int = queue.size()
}
