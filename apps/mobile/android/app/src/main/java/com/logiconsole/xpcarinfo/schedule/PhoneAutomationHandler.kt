package com.logiconsole.xpcarinfo.schedule

/**
 * 手机本地事件自动化处理器（Wave 2 预创建占位，Issue #74 / T1）。
 * 后续由 Wave 2 接入 Wi-Fi/蓝牙/充电/电量事件。
 */
object PhoneAutomationHandler {
    fun onPhoneEvent(eventType: String, payload: Map<String, Any?> = emptyMap()): Boolean = false
}
