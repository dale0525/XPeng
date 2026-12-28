package com.logiconsole.xpcarinfo.bridge

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.content.pm.ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC
import android.os.Build
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import android.os.PowerManager
import com.logiconsole.xpcarinfo.MainActivity
import com.logiconsole.xpcarinfo.R

/**
 * 车机应用推装的前台保活服务（`dataSync` 类型）。
 *
 * 推装期间把进程抬到前台服务级别并持一把 `PARTIAL_WAKE_LOCK`，让熄屏/Doze 下推装 IO 不被
 * 挂起，同时通知栏展示实时进度与「取消」。
 *
 * 所有服务和任务状态只在主线程读写。提前 stop 仅解绑任务，待 onStartCommand
 * 履行提升契约再按 startId 停止。旧实例停止后不再参与后续任务。
 */
class AdbPushForegroundService : Service() {

    private var wakeLock: PowerManager.WakeLock? = null
    private val wakeLockTimeoutMs = 10 * 60 * 1000L
    private val handler = Handler(Looper.getMainLooper())
    private val renewWakeLock = object : Runnable {
        override fun run() {
            acquireWakeLock()
            handler.postDelayed(this, wakeLockTimeoutMs - 60_000L)
        }
    }

    @Volatile
    private var foregroundStarted = false

    @Volatile
    private var isStoppingConfirmed = false
    private var latestStartId = 0

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onCreate() {
        super.onCreate()
        instance = this
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        latestStartId = startId
        val jobId = intent?.getStringExtra(EXTRA_JOB_ID)
        if (isStoppingConfirmed || instance !== this) return START_NOT_STICKY
        if (intent?.action == ACTION_CANCEL) {
            if (activeJobId == null && pendingStart == null) stopSelfSafely()
            else if (!jobId.isNullOrBlank() && jobId == activeJobId) cancelHandler?.invoke(jobId)
            return START_NOT_STICKY
        }
        // B 已发起自己的启动请求，A 的迟到 Intent 不得停止或覆盖 B。
        val expected = pendingStart ?: activeJobId
        if (expected != null && jobId != expected) return START_NOT_STICKY
        pendingStart = null
        val title = intent?.getStringExtra(EXTRA_TITLE).orEmpty().ifEmpty { "车机应用推送" }
        val text = intent?.getStringExtra(EXTRA_TEXT).orEmpty()
        val percent = intent?.getIntExtra(EXTRA_PERCENT, 0) ?: 0
        val indeterminate = intent?.getBooleanExtra(EXTRA_INDETERMINATE, true) ?: true
        foregroundStarted = promote(title, text, percent, indeterminate)
        if (!foregroundStarted || activeJobId == null) {
            stopSelfSafely()
            return START_NOT_STICKY
        }
        acquireWakeLock()
        handler.removeCallbacks(renewWakeLock)
        handler.postDelayed(renewWakeLock, wakeLockTimeoutMs - 60_000L)
        return START_NOT_STICKY
    }

    @Suppress("WakelockTimeout")
    private fun acquireWakeLock() {
        wakeLock?.let { if (it.isHeld) it.release() }
        val pm = getSystemService(PowerManager::class.java)
        wakeLock = pm.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "xpcarinfo:adb-push").apply {
            setReferenceCounted(false)
            acquire(wakeLockTimeoutMs)
        }
    }

    private fun releaseWakeLock() {
        handler.removeCallbacks(renewWakeLock)
        wakeLock?.let { if (it.isHeld) it.release() }
        wakeLock = null
    }

    private fun stopSelfSafely() {
        if (instance !== this || isStoppingConfirmed) return
        activeJobId?.let { unbindJob(it) }
        foregroundStarted = false
        releaseWakeLock()
        runCatching { stopForeground(STOP_FOREGROUND_REMOVE) }
        // false：还有更新的 startId，系统不保证重建实例。迟到的取消在空闲时
        // 重试自停；B 则通过新的启动命令重新提升，不能直接复用旧前台状态。
        if (!stopSelfResult(latestStartId)) return
        // true：在同一主线程事务内摘除，等待销毁期间不再复用。
        isStoppingConfirmed = true
        instance = null
    }

    override fun onDestroy() {
        isStoppingConfirmed = true
        releaseWakeLock()
        if (instance === this) {
            instance = null
            activeJobId?.let { unbindJob(it) }
        }
        super.onDestroy()
    }

    private fun promote(title: String, text: String, percent: Int, indeterminate: Boolean): Boolean = try {
        val notification = buildNotification(title, text, percent, indeterminate)
        if (Build.VERSION.SDK_INT >= 29) {
            startForeground(NOTIFICATION_ID, notification, FOREGROUND_SERVICE_TYPE_DATA_SYNC)
        } else {
            startForeground(NOTIFICATION_ID, notification)
        }
        true
    } catch (_: SecurityException) {
        false
    } catch (_: IllegalStateException) {
        false
    }

    private fun buildNotification(title: String, text: String, percent: Int, indeterminate: Boolean): Notification {
        val manager = getSystemService(NotificationManager::class.java)
        if (manager != null) {
            // 旧的低优先级渠道会被系统归入静音区，升级为 DEFAULT 且无声音/无震动的新渠道。
            manager.deleteNotificationChannel(LEGACY_CHANNEL_ID)
            if (manager.getNotificationChannel(CHANNEL_ID) == null) {
                manager.createNotificationChannel(
                    NotificationChannel(CHANNEL_ID, getString(R.string.adb_push_channel_name), NotificationManager.IMPORTANCE_DEFAULT).apply {
                        description = "车机应用推送进度"
                        setSound(null, null)
                        enableVibration(false)
                        setShowBadge(false)
                        enableLights(false)
                    },
                )
            }
        }
        val open = PendingIntent.getActivity(
            this, 0, Intent(this, MainActivity::class.java),
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
        // 取消意图带 jobId，requestCode 按 jobId 唯一，避免不同任务共用同一 PendingIntent。
        val currentJob = activeJobId
        val cancelRequestCode = (currentJob?.hashCode() ?: 0) and 0x7fffffff
        val cancelIntent = Intent(this, AdbPushForegroundService::class.java)
            .setAction(ACTION_CANCEL)
            .putExtra(EXTRA_JOB_ID, currentJob)
        val cancel = PendingIntent.getService(
            this, cancelRequestCode, cancelIntent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
        val builder = Notification.Builder(this, CHANNEL_ID)
            .setContentTitle(title)
            .setContentText(text)
            .setSmallIcon(R.drawable.ic_ble)
            .setContentIntent(open)
            .setOngoing(true)
            .setOnlyAlertOnce(true)
            .setShowWhen(false)
            .addAction(Notification.Action.Builder(null, "取消", cancel).build())
        if (Build.VERSION.SDK_INT >= 33 &&
            checkSelfPermission(android.Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) {
            XpengLog.log("adb", "push notification suppressed: POST_NOTIFICATIONS not granted")
        }
        if (indeterminate) {
            builder.setProgress(0, 0, true)
        } else {
            builder.setProgress(100, percent.coerceIn(0, 100), false)
        }
        return builder.build()
    }

    companion object {
        private const val CHANNEL_ID = "adb-push-v2"
        private const val LEGACY_CHANNEL_ID = "adb-push"
        private const val NOTIFICATION_ID = 4041
        private const val ACTION_CANCEL = "com.logiconsole.xpcarinfo.ADB_PUSH_CANCEL"
        private const val EXTRA_JOB_ID = "jobId"
        private const val EXTRA_TITLE = "title"
        private const val EXTRA_TEXT = "text"
        private const val EXTRA_PERCENT = "percent"
        private const val EXTRA_INDETERMINATE = "indeterminate"

        private val mainHandler = Handler(Looper.getMainLooper())

        @Volatile
        private var instance: AdbPushForegroundService? = null

        /** 当前取消处理器及绑定的 jobId（同一事务内绑定/解绑）。 */
        @Volatile
        private var cancelHandler: ((String) -> Unit)? = null

        private var activeJobId: String? = null
        private var pendingStart: String? = null

        private fun unbindJob(jobId: String) {
            if (activeJobId != jobId) return
            activeJobId = null
            cancelHandler = null
        }

        fun start(context: Context, jobId: String, title: String, text: String, percent: Int,
                  indeterminate: Boolean, cancel: (String) -> Unit) {
            val appCtx = context.applicationContext ?: context
            val intent = Intent(appCtx, AdbPushForegroundService::class.java)
                .putExtra(EXTRA_JOB_ID, jobId)
                .putExtra(EXTRA_TITLE, title)
                .putExtra(EXTRA_TEXT, text)
                .putExtra(EXTRA_PERCENT, percent)
                .putExtra(EXTRA_INDETERMINATE, indeterminate)
            mainHandler.post {
                activeJobId = jobId
                cancelHandler = cancel
                val running = instance
                if (running != null && running.foregroundStarted && !running.isStoppingConfirmed) {
                    if (!running.promote(title, text, percent, indeterminate)) running.stopSelfSafely()
                    return@post
                }
                try {
                    appCtx.startForegroundService(intent)
                    pendingStart = jobId
                } catch (e: Exception) {
                    unbindJob(jobId)
                    XpengLog.log("adb", "push startForegroundService failed: ${e.message}")
                }
            }
        }

        fun update(jobId: String, title: String, text: String, percent: Int, indeterminate: Boolean) {
            mainHandler.post {
                if (activeJobId != jobId) return@post
                val running = instance ?: return@post
                if (running.foregroundStarted && !running.promote(title, text, percent, indeterminate)) running.stopSelfSafely()
            }
        }

        fun stop(jobId: String) {
            mainHandler.post {
                if (activeJobId != jobId) return@post
                unbindJob(jobId)
                instance?.takeIf { it.foregroundStarted }?.stopSelfSafely()
            }
        }
    }
}
