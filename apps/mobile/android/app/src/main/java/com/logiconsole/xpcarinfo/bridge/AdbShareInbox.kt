package com.logiconsole.xpcarinfo.bridge

import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Build
import com.logiconsole.xpcarinfo.net.apk.ApkArchiveInfo
import com.logiconsole.xpcarinfo.net.apk.ApkFileInspector
import java.io.File
import java.io.InputStream
import java.util.UUID
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicBoolean

/**
 * 外部 `ACTION_SEND` 分享 APK 的收件箱（冷/热启动单例）。
 *
 * MainActivity 在 `onCreate`/`onNewIntent` 把 Intent 交 [handleIntent]；本对象**立即**在
 * 独立后台线程打开 `content://` 流并流式拷贝到 `cacheDir/adb_push/`。
 *
 * 关键不变量（R2 加固）：
 * - 只接受 `content://`；`file://`/空 URI/无法解析的 Parcelable 安全进入 error 态并给轻提示，
 *   绝不在主线程抛 `ClassCastException`；
 * - `shareId` 的校验、状态提交与旧临时文件归属判断在**同一把锁**内原子完成；被更新分享取代的
 *   迟到的 ready 立即删除其临时文件，绝不覆盖新分享；
 * - 已被消费的分享只保留**当前一个** `consumedShareId`（有界），不再无界累积；
 * - 分享文件「交接」给模块 `selections` 后经 [ackShare] 标记：此后收件箱不再删除该文件，
 *   删除责任转移到 selection；未交接的旧 ready 文件在收到新分享时立即删除；
 * - 24h 缓存清理移到后台线程，避免 `ensureInit` 在主线程做磁盘 IO。
 */
object AdbShareInbox {

    const val EXTRA_CONSUMED = "xpeng.adb.share.consumed"

    private const val STATUS_IDLE = "idle"
    private const val STATUS_COPYING = "copying"
    private const val STATUS_READY = "ready"
    private const val STATUS_ERROR = "error"

    private val copyExecutor = Executors.newCachedThreadPool { r ->
        Thread(r, "adb-share-copy").apply { isDaemon = true }
    }

    data class Snapshot(
        val shareId: String?,
        val status: String,
        val shareSeq: Long,
        val file: File? = null,
        val info: ApkArchiveInfo? = null,
        val errorCode: String? = null,
        val errorDetail: String? = null,
    )

    @Volatile
    private var context: Context? = null

    /** 状态与 generation 的原子守卫：所有读改写都在此锁内。 */
    private val lock = Any()

    private var state: Snapshot = Snapshot(null, STATUS_IDLE, 0L)

    @Volatile
    private var listener: ((Snapshot) -> Unit)? = null

    /** 正在拷贝的分享取消位（仅存当前在途，完成即移除）。 */
    private val copyCancels = ConcurrentHashMap<String, AtomicBoolean>()

    /** 仅保留当前已被消费的分享 id（有界）。 */
    private var consumedShareId: String? = null

    /** 最近一次已交接给模块 selections 的分享 id：交接后收件箱不再删除其文件。 */
    private var handedOffShareId: String? = null

    fun ensureInit(ctx: Context) {
        val needInit = synchronized(lock) { context == null }
        if (!needInit) return
        val appCtx = ctx.applicationContext ?: ctx
        synchronized(lock) { if (context == null) context = appCtx }
        // 24h 清理放后台，避免主线程磁盘 IO。
        try {
            copyExecutor.execute {
                try {
                    ApkFileInspector.cleanupCache(appCtx.cacheDir)
                } catch (_: Exception) {
                    // 清理失败不扩散
                }
            }
        } catch (_: Exception) {
            // 线程池已关闭（进程销毁）时忽略
        }
    }

    fun setListener(l: ((Snapshot) -> Unit)?) {
        listener = l
    }

    /** 返回尚未被消费的非 idle 快照（peek，不清除）。 */
    fun consumePendingShare(): Snapshot? {
        synchronized(lock) {
            val current = state
            if (current.status == STATUS_IDLE || current.shareId == null) return null
            if (current.shareId == consumedShareId) return null
            return current
        }
    }

    /** 只在 JS 接纳当前终态后移交文件，未接纳的旧快照仍由收件箱清理。 */
    fun ackShare(shareId: String, shareSeq: Long, register: (File) -> Boolean) {
        synchronized(lock) {
            val current = state
            if (current.shareId != shareId || current.shareSeq != shareSeq || consumedShareId == shareId) return
            if (current.status == STATUS_READY) {
                if (!register(current.file ?: return)) return
                handedOffShareId = shareId
            } else if (current.status != STATUS_ERROR) return
            consumedShareId = shareId
        }
    }

    private fun safeNotify(next: Snapshot) {
        try {
            listener?.invoke(next)
        } catch (_: Exception) {
            // 监听方异常不影响收件箱
        }
    }

    /** 原子地把状态置为 error（仅当仍是同一分享代际），锁外再通知监听方。 */
    private fun emitError(shareId: String, code: String, detail: String?) {
        var next: Snapshot? = null
        synchronized(lock) {
            if (state.shareId != shareId) return
            val s = Snapshot(shareId, STATUS_ERROR, state.shareSeq, errorCode = code, errorDetail = detail)
            state = s
            next = s
        }
        next?.let { safeNotify(it) }
    }

    /** API≤32 的 Parcelable 拆包可能抛 ClassCastException/RuntimeException，统一安全降级为 null。 */
    private fun extractStreamUri(intent: Intent): Uri? {
        return try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                intent.getParcelableExtra(Intent.EXTRA_STREAM, Uri::class.java)
            } else {
                @Suppress("DEPRECATION")
                intent.getParcelableExtra(Intent.EXTRA_STREAM) as? Uri
            }
        } catch (_: Throwable) {
            null
        }
    }

    /**
     * 处理一个可能携带分享 APK 的 Intent。返回 true 表示已认领。
     */
    fun handleIntent(ctx: Context, intent: Intent?): Boolean {
        if (intent == null) return false
        if (intent.action != Intent.ACTION_SEND) return false
        ensureInit(ctx)
        val uri = try {
            if (intent.getBooleanExtra(EXTRA_CONSUMED, false)) return false
            val stream = extractStreamUri(intent)
            intent.putExtra(EXTRA_CONSUMED, true)
            stream
        } catch (_: Throwable) {
            null
        }
        val appCtx = context ?: (ctx.applicationContext ?: ctx)
        val shareId = UUID.randomUUID().toString()

        // 原子：提交 copying 态、作废旧的在途拷贝、立即删除未交接的旧 ready 文件。
        var oldReadyToDelete: File? = null
        val copyingSnapshot = synchronized(lock) {
            val prev = state
            if (prev.status == STATUS_READY && prev.shareId != null && prev.shareId != handedOffShareId) {
                oldReadyToDelete = prev.file
            }
            for ((id, flag) in copyCancels) {
                if (id != shareId) flag.set(true)
            }
            Snapshot(shareId, STATUS_COPYING, prev.shareSeq + 1).also { state = it }
        }
        oldReadyToDelete?.let { file -> copyExecutor.execute { deleteCacheFile(file) } }
        safeNotify(copyingSnapshot)

        if (uri == null) {
            emitError(shareId, "SHARE_NOT_APK", "未能获取分享的文件，请重新分享一次")
            return true
        }
        if (uri.scheme != "content") {
            emitError(shareId, "SHARE_NOT_APK", "仅支持通过系统分享的 content:// APK 文件")
            return true
        }

        val cancel = AtomicBoolean(false)
        copyCancels[shareId] = cancel

        copyExecutor.execute {
            var input: InputStream? = null
            try {
                if (cancel.get()) return@execute
                input = appCtx.contentResolver.openInputStream(uri)
                if (input == null) {
                    emitError(shareId, "SHARE_COPY_FAILED", "无法打开所选文件")
                    return@execute
                }
                val usable = try {
                    appCtx.cacheDir.usableSpace
                } catch (_: Exception) {
                    0L
                }
                val result = ApkFileInspector.copyStreamToCache(
                    input = input,
                    cacheDir = appCtx.cacheDir,
                    declaredSizeBytes = null,
                    usableSpaceBytes = usable,
                    isCancelled = { cancel.get() },
                )
                input = null // copyStreamToCache 负责关闭
                if (!result.isSuccess || result.file == null) {
                    deleteCacheFile(result.file)
                    emitError(
                        shareId,
                        if (result.cancelled) "CANCELLED" else "SHARE_COPY_FAILED",
                        result.error,
                    )
                    return@execute
                }
                val info = try {
                    ApkFileInspector.inspectApk(appCtx, result.file)
                } catch (_: Exception) {
                    null
                }
                if (info == null || !info.abiScan.complete) {
                    deleteCacheFile(result.file)
                    emitError(shareId, "SHARE_NOT_APK", "所选文件不是完整有效的 APK 安装包")
                    return@execute
                }
                // 原子提交：仅当仍是本分享代际且未取消才置 ready，否则立即删除自己的临时文件。
                var commit: Snapshot? = null
                var discard: File? = null
                synchronized(lock) {
                    if (cancel.get() || state.shareId != shareId) {
                        discard = result.file
                    } else {
                        val ready = Snapshot(shareId = shareId, status = STATUS_READY, shareSeq = copyingSnapshot.shareSeq, file = result.file, info = info)
                        state = ready
                        commit = ready
                    }
                }
                if (commit != null) safeNotify(commit!!) else deleteCacheFile(discard)
            } catch (e: Exception) {
                try {
                    input?.close()
                } catch (_: Exception) {
                }
                emitError(shareId, "SHARE_COPY_FAILED", e.message)
            } finally {
                copyCancels.remove(shareId, cancel)
            }
        }
        return true
    }

    private fun deleteCacheFile(file: File?) {
        if (file == null) return
        try {
            val expected = context?.cacheDir?.let { File(it, ApkFileInspector.CACHE_SUBDIR).canonicalFile }
            val parent = file.canonicalFile.parentFile
            if (expected != null && parent == expected) {
                file.delete()
            }
        } catch (_: Exception) {
            // 清理失败不扩散
        }
    }
}
