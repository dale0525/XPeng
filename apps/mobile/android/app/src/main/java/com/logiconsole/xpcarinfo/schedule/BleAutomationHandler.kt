package com.logiconsole.xpcarinfo.schedule

/**
 * BLE 自动化事件处理器（Wave 2 预创建占位，Issue #74 / T1）。
 * 后续由 Wave 2 接入 `reportBleEvent` 与 BLE 状态机。
 */
object BleAutomationHandler {
    fun handle(eventType: String, payload: Map<String, Any?> = emptyMap()): Boolean = false
}
