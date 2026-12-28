package com.logiconsole.xpcarinfo.net.apk

import android.content.Context
import android.content.pm.ApplicationInfo
import android.content.pm.PackageManager
import android.graphics.Bitmap
import android.graphics.Canvas
import android.graphics.drawable.Drawable
import android.os.Build
import android.util.Base64
import android.util.LruCache
import java.io.ByteArrayOutputStream
import java.io.File
import kotlin.math.roundToInt

enum class InstalledAppsStatus {
    OK,
    PERMISSION_DENIED_OR_EMPTY,
}

data class InstalledAppInfo(
    val packageName: String,
    val label: String,
    val versionName: String?,
    val longVersionCode: Long,
    val sourceDir: String,
    val splitSourceDirs: List<String>,
    val totalBytes: Long,
    val isSplit: Boolean,
    val abiScan: AbiScanResult? = null,
)

data class InstalledAppsResult(
    val status: InstalledAppsStatus,
    val apps: List<InstalledAppInfo>,
    val message: String? = null,
)

/**
 * 已安装应用枚举与按需图标/ABI 解析（Android SDK）。
 *
 * 构造阶段只保存 Context 与初始化空缓存，**绝不**静默读取已安装应用列表；
 * 所有枚举、ABI 扫描、图标加载都必须显式调用对应方法。
 */
class InstalledAppsScanner(
    context: Context,
    private val selfPackageName: String = context.packageName,
) {
    private val appContext: Context = context.applicationContext ?: context

    private val iconCache: LruCache<String, String> = object : LruCache<String, String>(ICON_CACHE_MAX_BYTES) {
        override fun sizeOf(key: String, value: String): Int = value.length * 2
    }

    /**
     * 枚举可选应用。默认只返回用户可安装应用（非系统应用，或已更新的系统应用），
     * 并排除自身包名。无权限/空列表/仅自身时返回 [InstalledAppsStatus.PERMISSION_DENIED_OR_EMPTY]
     * 并附引导改用本地 APK 的中文提示。
     */
    fun scanInstalledApps(includeSystemApps: Boolean = false): InstalledAppsResult {
        return try {
            val pm = appContext.packageManager
            val raw = installedApplications(pm)
            if (raw.isEmpty()) return deniedResult()

            val apps = ArrayList<InstalledAppInfo>()
            for (appInfo in raw) {
                val packageName = appInfo.packageName ?: continue
                if (packageName == selfPackageName) continue
                val isSystem = (appInfo.flags and ApplicationInfo.FLAG_SYSTEM) != 0
                val isUpdatedSystem = (appInfo.flags and ApplicationInfo.FLAG_UPDATED_SYSTEM_APP) != 0
                if (!includeSystemApps && isSystem && !isUpdatedSystem) continue
                apps.add(toInstalledAppInfo(pm, appInfo))
            }
            if (apps.isEmpty()) return deniedResult()
            InstalledAppsResult(InstalledAppsStatus.OK, apps, null)
        } catch (_: SecurityException) {
            deniedResult()
        } catch (_: Exception) {
            deniedResult()
        }
    }

    /**
     * 按需扫描某个应用的 base.apk + 全部分包的原生库 ABI。
     *
     * base 缺失/空白或任一已声明 split 缺失/空白时，[ApkAbiParser.scanDeclaredApks]
     * 会返回 `complete=false, isPureJava=false`，不会把缺失路径误判成纯 Java。
     */
    fun scanAbis(app: InstalledAppInfo): AbiScanResult =
        ApkAbiParser.scanDeclaredApks(app.sourceDir, app.splitSourceDirs)

    /**
     * 按需加载应用图标并转为 PNG Base64（`NO_WRAP`）。最长边缩放到 ≤ [maxSizePx]，
     * 保持宽高比；带内存 LRU 缓存；任何异常安全返回 null。
     */
    fun loadAppIconBase64(packageName: String, maxSizePx: Int = DEFAULT_ICON_MAX_PX): String? {
        val target = effectiveIconMaxSize(maxSizePx)
        val cacheKey = "$packageName@$target"
        iconCache.get(cacheKey)?.let { return it }
        return try {
            val pm = appContext.packageManager
            val drawable = pm.getApplicationIcon(packageName)
            val bitmap = drawableToScaledBitmap(drawable, target)
            val bytes = ByteArrayOutputStream()
            val compressed = try {
                bitmap.compress(Bitmap.CompressFormat.PNG, 100, bytes)
            } finally {
                bitmap.recycle()
            }
            if (!compressed) return null
            val encoded = Base64.encodeToString(bytes.toByteArray(), Base64.NO_WRAP)
            iconCache.put(cacheKey, encoded)
            encoded
        } catch (_: Exception) {
            null
        }
    }

    @Suppress("DEPRECATION")
    private fun installedApplications(pm: PackageManager): List<ApplicationInfo> {
        return if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            pm.getInstalledApplications(PackageManager.ApplicationInfoFlags.of(0))
        } else {
            pm.getInstalledApplications(0)
        }
    }

    @Suppress("DEPRECATION")
    private fun toInstalledAppInfo(pm: PackageManager, appInfo: ApplicationInfo): InstalledAppInfo {
        val packageName = appInfo.packageName ?: ""
        val packageInfo = try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                pm.getPackageInfo(packageName, PackageManager.PackageInfoFlags.of(0))
            } else {
                pm.getPackageInfo(packageName, 0)
            }
        } catch (_: Exception) {
            null
        }
        val versionName = packageInfo?.versionName
        val longVersionCode = when {
            packageInfo == null -> 0L
            Build.VERSION.SDK_INT >= Build.VERSION_CODES.P -> packageInfo.longVersionCode
            else -> packageInfo.versionCode.toLong()
        }
        val sourceDir = appInfo.sourceDir ?: ""
        val rawSplitSourceDirs = appInfo.splitSourceDirs
        // 保留 null 数组「无分包」语义；数组内的 null/空白项映射为空白字符串保留缺失事实，
        // 不静默丢弃，供 scanDeclaredApks 判为扫描不完整。
        val splitSourceDirs: List<String> = if (rawSplitSourceDirs == null) {
            emptyList()
        } else {
            rawSplitSourceDirs.map { it ?: "" }
        }
        val label = try {
            appInfo.loadLabel(pm).toString()
        } catch (_: Exception) {
            packageName
        }.takeIf { it.isNotBlank() } ?: packageName
        return InstalledAppInfo(
            packageName = packageName,
            label = label,
            versionName = versionName,
            longVersionCode = longVersionCode,
            sourceDir = sourceDir,
            splitSourceDirs = splitSourceDirs,
            totalBytes = totalBytesOf(sourceDir, splitSourceDirs),
            isSplit = splitSourceDirs.isNotEmpty(),
            abiScan = null,
        )
    }

    private fun totalBytesOf(sourceDir: String, splitSourceDirs: List<String>): Long {
        var total = 0L
        val paths = ArrayList<String>(1 + splitSourceDirs.size)
        if (sourceDir.isNotBlank()) paths.add(sourceDir)
        paths.addAll(splitSourceDirs)
        for (path in paths) {
            try {
                val file = File(path)
                if (file.isFile) total += file.length()
            } catch (_: Exception) {
                // 单个路径不可读时忽略
            }
        }
        return total
    }

    private fun drawableToScaledBitmap(drawable: Drawable, maxSizePx: Int): Bitmap {
        val intrinsicWidth = drawable.intrinsicWidth.takeIf { it > 0 } ?: maxSizePx
        val intrinsicHeight = drawable.intrinsicHeight.takeIf { it > 0 } ?: maxSizePx
        val scale = minOf(
            maxSizePx.toFloat() / intrinsicWidth,
            maxSizePx.toFloat() / intrinsicHeight,
            1f,
        )
        val outWidth = maxOf(1, (intrinsicWidth * scale).roundToInt())
        val outHeight = maxOf(1, (intrinsicHeight * scale).roundToInt())
        val bitmap = Bitmap.createBitmap(outWidth, outHeight, Bitmap.Config.ARGB_8888)
        val canvas = Canvas(bitmap)
        drawable.setBounds(0, 0, outWidth, outHeight)
        drawable.draw(canvas)
        return bitmap
    }

    private fun deniedResult(): InstalledAppsResult = InstalledAppsResult(
        status = InstalledAppsStatus.PERMISSION_DENIED_OR_EMPTY,
        apps = emptyList(),
        message = "未能获取可选的应用列表（可能被系统限制了「获取应用列表」权限，常见于 HyperOS 等定制系统）。" +
            "请改用本地 APK 文件选择安装。",
    )

    companion object {
        const val DEFAULT_ICON_MAX_PX = 96
        private const val ICON_CACHE_MAX_BYTES = 2 * 1024 * 1024

        /** 图标最大边长限制：非正值回退到 96，正数也不得超过 96。 */
        fun effectiveIconMaxSize(maxSizePx: Int): Int =
            if (maxSizePx <= 0) DEFAULT_ICON_MAX_PX else maxSizePx.coerceAtMost(DEFAULT_ICON_MAX_PX)
    }
}
