package com.logiconsole.xpcarinfo.bridge

import android.app.Notification
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.content.pm.ServiceInfo
import android.os.Build
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import android.os.PowerManager
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.Service
import android.util.Log
import com.logiconsole.xpcarinfo.MainActivity
import com.logiconsole.xpcarinfo.R

/**
 * 手表遥控的前台服务。
 *
 * 和 `BleKeepAliveService` 一样，这个服务不碰业务连接，只负责把进程抬到前台，让
 * 宿主 RN 运行时、XMS Wearable SDK 的消息回调和 JS 侧的车控逻辑在后台活着。
 * 真正的连接/重连在 `XmsWatchTransport`，车控仍在 JS。
 *
 * 为什么需要它：XMS SDK 的消息监听不是系统绑定的常驻服务，App 进程被回收后
 * `MessageApi.addListener` 的回调也没了。前台服务降低被回收的概率，但不能百分之百
 * 免疫厂商省电策略；进程真被杀时需要用户重新打开一次 App。
 *
 * 前台服务只把进程抬到前台，不阻止 CPU 休眠。和 `BleKeepAliveService` 一样持一把
 * partial wake lock，让息屏进入 Doze 后 XMS 回调和 JS 车控仍能执行；每 10 分钟到期前
 * 重取一次，避免 Doze 把长持有判为失效。
 */
class XpengWatchService : Service() {
    private var wakeLock: PowerManager.WakeLock? = null
    private val wakeLockTimeoutMs = 10 * 60 * 1000L
    private val handler = Handler(Looper.getMainLooper())
    private val renewWakeLock = object : Runnable {
        override fun run() {
            acquireWakeLock()
            handler.postDelayed(this, wakeLockTimeoutMs - 60_000L)
        }
    }

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        if (!promote()) {
            stopSelf()
            return START_NOT_STICKY
        }
        acquireWakeLock()
        handler.removeCallbacks(renewWakeLock)
        handler.postDelayed(renewWakeLock, wakeLockTimeoutMs - 60_000L)
        return START_NOT_STICKY
    }

    /** 重取：Doze 会把超过 10 分钟的 wakelock 判为失效，故到期前释放并重新获取。 */
    @Suppress("WakelockTimeout")
    private fun acquireWakeLock() {
        wakeLock?.let { if (it.isHeld) it.release() }
        val pm = getSystemService(PowerManager::class.java)
        wakeLock = pm.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "xpcarinfo:watch-gateway").apply {
            setReferenceCounted(false)
            acquire(wakeLockTimeoutMs)
        }
    }

    private fun releaseWakeLock() {
        handler.removeCallbacks(renewWakeLock)
        wakeLock?.let { if (it.isHeld) it.release() }
        wakeLock = null
    }

    private fun promote(): Boolean = try {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            startForeground(
                NOTIFICATION_ID,
                buildNotification(),
                ServiceInfo.FOREGROUND_SERVICE_TYPE_CONNECTED_DEVICE,
            )
        } else {
            startForeground(NOTIFICATION_ID, buildNotification())
        }
        true
    } catch (e: SecurityException) {
        Log.w(TAG, "startForeground refused: ${e.javaClass.simpleName} ${e.message}")
        false
    } catch (_: Exception) {
        false
    }

    private fun buildNotification(): Notification {
        val manager = getSystemService(NotificationManager::class.java)
        if (manager.getNotificationChannel(CHANNEL_ID) == null) {
            manager.createNotificationChannel(
                NotificationChannel(
                    CHANNEL_ID,
                    getString(R.string.watch_gateway_channel_name),
                    NotificationManager.IMPORTANCE_LOW,
                ).apply {
                    description = getString(R.string.watch_gateway_channel_desc)
                    setShowBadge(false)
                },
            )
        }
        val open = PendingIntent.getActivity(
            this,
            0,
            Intent(this, MainActivity::class.java),
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
        return Notification.Builder(this, CHANNEL_ID)
            .setContentTitle(getString(R.string.watch_gateway_notification_title))
            .setContentText(getString(R.string.watch_gateway_notification_text))
            .setSmallIcon(R.drawable.ic_ble)
            .setContentIntent(open)
            .setOngoing(true)
            .setShowWhen(false)
            .setOnlyAlertOnce(true)
            .build()
    }

    override fun onDestroy() {
        releaseWakeLock()
        stopForeground(STOP_FOREGROUND_REMOVE)
        super.onDestroy()
    }

    companion object {
        private const val TAG = "XpengWatch"
        private const val CHANNEL_ID = "xpeng-watch-gateway"
        private const val NOTIFICATION_ID = 4031

        /**
         * 从 App 前台/后台拉起服务。Android 12 起后台启动前台服务可能被拒，调用方
         * 是从 JS 的会话状态回调里触发的（通常是 App 刚启动/刚登录），失败只意味着
         * 进程不被保活，不能影响手表消息监听本身。
         */
        @JvmStatic
        fun start(context: Context): Boolean {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S &&
                context.checkSelfPermission(android.Manifest.permission.BLUETOOTH_CONNECT) !=
                PackageManager.PERMISSION_GRANTED
            ) {
                return false
            }
            return try {
                context.startForegroundService(Intent(context, XpengWatchService::class.java))
                true
            } catch (e: Exception) {
                Log.w(TAG, "startForegroundService refused: ${e.javaClass.simpleName} ${e.message}")
                false
            }
        }

        @JvmStatic
        fun stop(context: Context) {
            context.stopService(Intent(context, XpengWatchService::class.java))
        }
    }
}
