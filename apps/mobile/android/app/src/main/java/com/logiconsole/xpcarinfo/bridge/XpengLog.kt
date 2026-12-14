package com.logiconsole.xpcarinfo.bridge

import android.content.Context
import android.os.Handler
import android.os.HandlerThread
import android.util.Log
import java.io.File
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale

/**
 * 持久化日志：追加写文件，不依赖 logcat。
 *
 * logcat 的 main 缓冲在本机实测只覆盖十几分钟，用户「走近那 15 秒发生了什么」这类
 * 问题，等连上 adb 时证据早已被滚掉——2026-11-13 就是这么查不下去的。所以关键链路
 * 一律同时落到 App 私有目录里的文件：进程被杀、设备重启、隔天再取，内容都还在。
 *
 * 写文件走独立的后台线程：日志不能阻塞蓝牙回调与主线程，否则观测本身会改变被测行为。
 * 单次失败只吞掉，记日志失败绝不能影响业务。
 */
object XpengLog {
    /**
     * 单个文件上限；超过就滚到 `.1`，只保留一代，避免长期运行吃满存储。
     *
     * 2026-11-20 由 8 MB 提到 16 MB：详细日志打开后每轮一行（约 46 B），
     * 一天 57600 轮约 2.5 MB，加上触发、建连、抑制等事件，一天约 3.5 MB。
     * 8 MB 只够两天且滚动时会把前一天整段覆盖掉；16 MB 能完整留存约 4 天，
     * 出问题后隔几天再取也还在。
     */
    private const val MAX_BYTES = 16L * 1024 * 1024
    private const val FILE_NAME = "xpcarinfo.log"
    private const val TAG = "XpengLog"

    private var appCtx: Context? = null
    private var thread: HandlerThread? = null
    private var handler: Handler? = null
    /**
     * 文件锁：写、滚、删、读快照全走它。
     *
     * 四个操作在两个线程上：写/滚/删在 `xpeng-log` 线程，导出时读快照在 `ioExecutor` 线程。
     * 导出读到一半被滚动（rename + 重建文件）会得到一个半截日志，或者写进一个已经被
     * 重命名的文件句柄——两者都让用户发上来的证据直接不可用。
     */
    private val fileLock = Any()
    /**
     * 时间戳格式化器。
     *
     * `SimpleDateFormat` 不是线程安全的，共用一份时高频日志（详细判距每轮一行）会在
     * 内部 Calendar 上打出错乱时间甚至抛异常。写入现在集中在 `xpeng-log` 单线程，但
     * 时间戳是在**调用线程**上取的，所以按线程各持一份最稳妥。
     */
    private val stamp: ThreadLocal<SimpleDateFormat> = object : ThreadLocal<SimpleDateFormat>() {
        override fun initialValue(): SimpleDateFormat = SimpleDateFormat("MM-dd HH:mm:ss.SSS", Locale.US)
    }

    fun init(ctx: Context) {
        if (appCtx != null) return
        appCtx = ctx.applicationContext
        val t = HandlerThread("xpeng-log").also { it.start() }
        thread = t
        handler = Handler(t.looper)
        write("=== app start pid=${android.os.Process.myPid()} ===")
    }

    /**
     * 日志目录。
     *
     * 用外部私有目录（`Android/data/<pkg>/files`）而不是内部私有目录：release 包
     * 不可 debuggable，`run-as` 用不了，内部目录的日志只能靠 App 自己导出；外部私有
     * 目录不需要任何存储权限，`adb pull` 直接就能取走——出问题时少一步"先让 App 导出"。
     * 拿不到外部目录（存储未挂载）时退回内部目录，宁可难取也不能不记。
     */
    private fun dir(ctx: Context): File {
        val ext = ctx.getExternalFilesDir(null)
        return ext ?: ctx.filesDir
    }

    /** 记一条。`tag` 用来区分链路，检索时按 tag 过滤。 */
    fun log(tag: String, message: String) {
        Log.i("Xpeng$tag", message)
        write("$tag: $message")
    }

    /**
     * 只落文件、不写 logcat。
     *
     * 给 `XpengNetModule.log()` 用：那条路径已经把 console 按级别（i/w/e）打到 logcat 了，
     * 这里只补一份到文件即可，避免 logcat 出现「按级别一条 + Xpeng 前缀一条」的重复。
     */
    fun persist(tag: String, message: String) {
        write("$tag: $message")
    }

    /** 取日志文件（给 adb 或导出用）。文件不存在时返回 null。 */
    fun file(): File? {
        val ctx = appCtx ?: return null
        val f = File(dir(ctx), FILE_NAME)
        return if (f.exists()) f else null
    }

    /**
     * 把「诊断头 + 已脱敏的日志正文」写进给定输出流。
     *
     * 导出与分享共用：两处都必须带同一份头部（App 版本、Android 版本、车辆数、脱敏
     * 声明），否则用户把文件发上来时无法判断它对应哪个版本、哪辆车。文件不存在时只写
     * 头部——第一次启动就点分享也不该报错。
     *
     * 正文**逐行强制过 [LogScrubber]**：历史文件里可能有旧版本写下的明文 MAC 与完整
     * BLE 帧，源头减敏救不了它们，只有出口擦一遍才安全。
     *
     * 调用方必须在工作线程上执行：日志最大 16 MB，主线程复制会卡界面。
     */
    fun writeHeaderAndLog(out: java.io.OutputStream, header: String) {
        out.write(header.toByteArray(Charsets.UTF_8))
        out.write('\n'.code)
        // 与写/滚/删互斥：读取期间文件不能被 rename 掉。
        synchronized(fileLock) {
            val source = file() ?: return
            source.inputStream().use { LogScrubber.scrubStream(it, out) }
        }
    }

    /**
     * 清空：只由用户显式触发，平常永不自动删除。
     *
     * 删除排在同一个 `xpeng-log` 队列里，且**删完才回调**：设置页拿到回调后立刻重读
     * 体积，这时文件一定已经不在（否则会显示旧的非零大小，用户以为没清掉）。
     */
    fun clear(onDone: () -> Unit) {
        val h = handler
        if (h == null) {
            onDone()
            return
        }
        h.post {
            runCatching {
                val ctx = appCtx
                if (ctx != null) {
                    val d = dir(ctx)
                    synchronized(fileLock) {
                        File(d, FILE_NAME).delete()
                        File(d, "$FILE_NAME.1").delete()
                    }
                }
            }
            onDone()
        }
    }

    private fun write(line: String) {
        val h = handler ?: return
        val ts = stamp.get().format(Date())
        h.post {
            val ctx = appCtx ?: return@post
            try {
                val dir = dir(ctx)
                dir.mkdirs()
                synchronized(fileLock) {
                    val f = File(dir, FILE_NAME)
                    if (f.length() > MAX_BYTES) {
                        // 只滚一代：旧代直接覆盖，不累积多份，免得占满存储。
                        val prev = File(dir, "$FILE_NAME.1")
                        if (prev.exists()) prev.delete()
                        f.renameTo(prev)
                    }
                    f.appendText("$ts $line\n")
                }
            } catch (t: Throwable) {
                Log.w(TAG, "write failed: ${t.javaClass.simpleName}")
            }
        }
    }
}
