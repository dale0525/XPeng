package com.logiconsole.xpcarinfo.schedule

import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.bridge.ReactContextBaseJavaModule

/**
 * 手机本地事件原生模块占位（Wave 2 预创建，Issue #74 / T1）。
 * 已在 `XpengNetPackage` 预注册模块名 `XpengPhoneEvent`，当前不暴露任何方法。
 */
class XpengPhoneEventModule(private val ctx: ReactApplicationContext) :
    ReactContextBaseJavaModule(ctx) {
    override fun getName(): String = "XpengPhoneEvent"
}
