package com.logiconsole.xpcarinfo.schedule

/**
 * 自动化触发分发器（Wave 2 预创建占位，Issue #74 / T1）。
 *
 * Wave 1 只保留稳定入口与包路径，不实现任何 Wave 2 业务；后续由 Wave 2 在此
 * 统一分发 BLE/轮询/手机事件到对应 Handler。
 */
object AutomationTriggerDispatcher {
    /** Wave 2 接入点：当前安全 no-op。 */
    fun dispatch(eventType: String, payload: Map<String, Any?> = emptyMap()): Boolean {
        return false
    }
}
