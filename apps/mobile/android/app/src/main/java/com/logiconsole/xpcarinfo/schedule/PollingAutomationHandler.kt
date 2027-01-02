package com.logiconsole.xpcarinfo.schedule

/**
 * 低频轮询自动化处理器（Wave 2 预创建占位，Issue #74 / T1）。
 * 后续由 Wave 2 接入车况轮询与条件求值；当前全部安全 no-op。
 */
object PollingAutomationHandler {
    fun onPoll(taskId: String, triggerId: String? = null): Boolean = false

    fun schedulePoll(
        taskId: String,
        triggerId: String?,
        intervalMinutes: Int,
        fields: List<String> = emptyList(),
    ): Boolean = false

    fun cancelPoll(taskId: String? = null): Boolean = false

    fun getPollStatus(): Map<String, Any?> = linkedMapOf(
        "supported" to false,
        "scheduled" to false,
        "taskIds" to emptyList<String>(),
        "intervalMinutes" to null,
        "lastPolledAt" to null,
        "nextPollAt" to null,
    )
}
