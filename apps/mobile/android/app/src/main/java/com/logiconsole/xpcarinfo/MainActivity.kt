package com.logiconsole.xpcarinfo

import android.content.Intent
import android.os.Bundle
import com.facebook.react.ReactActivity
import com.facebook.react.ReactActivityDelegate
import com.facebook.react.defaults.DefaultNewArchitectureEntryPoint.fabricEnabled
import com.facebook.react.defaults.DefaultReactActivityDelegate
import com.logiconsole.xpcarinfo.bridge.AdbShareInbox
import com.logiconsole.xpcarinfo.schedule.ScheduleDeepLinkInbox

class MainActivity : ReactActivity() {

  /**
   * Returns the name of the main component registered from JavaScript. This is used to schedule
   * rendering of the component.
   */
  override fun getMainComponentName(): String = "Xpcarinfo"

  /**
   * Returns the instance of the [ReactActivityDelegate]. We use [DefaultReactActivityDelegate]
   * which allows you to enable New Architecture with a single boolean flags [fabricEnabled]
   */
  override fun createReactActivityDelegate(): ReactActivityDelegate =
      DefaultReactActivityDelegate(this, mainComponentName, fabricEnabled)

  /**
   * 冷启动：用户从文件管理器/其它 App「分享」APK 打开本 App 时，先于 RN 运行时把 Intent
   * 交给 `AdbShareInbox` 立即在后台拷贝（未登录态也要能直接推装）。已登录态由 App.tsx 的
   * 全局 `<AdbPushSheet />` 消费同一份状态。
   */
  override fun onCreate(savedInstanceState: Bundle?) {
    super.onCreate(savedInstanceState)
    AdbShareInbox.handleIntent(this, intent)
    ScheduleDeepLinkInbox.handleIntent(this, intent)
  }

  /**
   * 热启动（`singleTask`）：App 已在运行时再分享一个 APK，系统走 `onNewIntent`。先
   * `setIntent` 让 `getIntent()` 反映最新 Intent，再交收件箱处理。
   */
  override fun onNewIntent(intent: Intent) {
    // 先于 super.onNewIntent 入队：避免 RN Linking 先触发而 consumePendingDeepLink 读到 null。
    ScheduleDeepLinkInbox.handleIntent(this, intent)
    super.onNewIntent(intent)
    setIntent(intent)
    AdbShareInbox.handleIntent(this, intent)
  }
}
