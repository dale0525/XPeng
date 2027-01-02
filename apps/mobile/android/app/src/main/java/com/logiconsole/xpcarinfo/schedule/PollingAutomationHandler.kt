package com.logiconsole.xpcarinfo.schedule

/**
 * 低频轮询自动化处理器（Wave 2 预创建占位，Issue #74 / T1）。
 * 后续由 Wave 2 接入车况轮询与条件求值。
 */
object PollingAutomationHandler {
    fun onPoll(taskId: String, triggerId: String? = null): Boolean = false
}
