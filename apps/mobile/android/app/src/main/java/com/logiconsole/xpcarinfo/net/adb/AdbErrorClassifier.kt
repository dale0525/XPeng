package com.logiconsole.xpcarinfo.net.adb

import java.io.EOFException
import java.net.ConnectException
import java.net.NoRouteToHostException
import java.net.SocketException
import java.net.SocketTimeoutException
import java.net.UnknownHostException
import java.util.Locale

enum class AdbErrorCode {
    CONNECT_REFUSED,
    CONNECT_TIMEOUT,
    AUTH_REJECTED,
    AUTH_TIMEOUT,
    CANCELLED,
    NETWORK_LOST,
    INCOMPATIBLE_ABIS,
    VERSION_DOWNGRADE,
    UPDATE_INCOMPATIBLE,
    INSUFFICIENT_STORAGE,
    INVALID_APK,
    OLDER_SDK,
    PM_RESTRICTED,
    UNKNOWN,
}

object AdbErrorClassifier {
    fun classifyThrowable(t: Throwable, cancelled: Boolean = false): AdbErrorCode {
        if (cancelled) return AdbErrorCode.CANCELLED

        var current: Throwable? = t
        var depth = 0
        while (current != null && depth < 16) {
            if (current is AdbException) return current.errorCode
            current = current.cause
            depth++
        }

        val root = t
        val message = buildString {
            var cur: Throwable? = root
            var d = 0
            while (cur != null && d < 8) {
                if (isNotEmpty()) append(" | ")
                append(cur.javaClass.simpleName)
                cur.message?.let { append(": ").append(it) }
                cur = cur.cause
                d++
            }
        }
        val lower = message.lowercase(Locale.US)

        return when {
            // 通用分类器不知道调用阶段：只有明确的 TCP connect 异常才归 CONNECT_TIMEOUT；
            // 运行期读超时按 NETWORK_LOST 处理，auth/connect 阶段由 AdbClient 显式给码。
            root is SocketTimeoutException -> AdbErrorCode.NETWORK_LOST
            root is ConnectException -> AdbErrorCode.CONNECT_REFUSED
            root is UnknownHostException || root is NoRouteToHostException || root is SocketException ||
                root is EOFException -> AdbErrorCode.NETWORK_LOST
            root is SecurityException -> AdbErrorCode.PM_RESTRICTED
            lower.contains("connection refused") -> AdbErrorCode.CONNECT_REFUSED
            lower.contains("timed out") || lower.contains("timeout") -> AdbErrorCode.NETWORK_LOST
            lower.contains("connection reset") || lower.contains("broken pipe") ||
                lower.contains("network is unreachable") || lower.contains("software caused connection abort") ||
                lower.contains("connection closed") || lower.contains("eof") -> AdbErrorCode.NETWORK_LOST
            lower.contains("permission denied") || lower.contains("not allowed") ||
                lower.contains("securityexception") -> AdbErrorCode.PM_RESTRICTED
            else -> AdbErrorCode.UNKNOWN
        }
    }

    fun classifyInstallOutput(output: String): AdbErrorCode {
        val text = output.lowercase(Locale.US)
        return when {
            text.contains("install_failed_no_matching_abis") ||
                text.contains("no_matching_abis") ||
                text.contains("install_failed_cpu_abi_incompatible") ||
                text.contains("incompatible with this device") -> AdbErrorCode.INCOMPATIBLE_ABIS
            text.contains("install_failed_version_downgrade") ||
                text.contains("version downgrade") -> AdbErrorCode.VERSION_DOWNGRADE
            text.contains("install_failed_update_incompatible") ||
                text.contains("update incompatible") -> AdbErrorCode.UPDATE_INCOMPATIBLE
            text.contains("install_failed_insufficient_storage") ||
                text.contains("no space left on device") ||
                text.contains("insufficient storage") -> AdbErrorCode.INSUFFICIENT_STORAGE
            text.contains("install_failed_older_sdk") ||
                text.contains("requires newer sdk") ||
                text.contains("requires api level") -> AdbErrorCode.OLDER_SDK
            text.contains("install_failed_invalid_apk") ||
                text.contains("install_parse_failed") ||
                text.contains("invalid apk") ||
                text.contains("failed to parse") -> AdbErrorCode.INVALID_APK
            text.contains("install_failed_user_restricted") ||
                text.contains("securityexception") ||
                text.contains("permission denied") ||
                text.contains("permission denial") ||
                text.contains("not allowed") -> AdbErrorCode.PM_RESTRICTED
            else -> AdbErrorCode.UNKNOWN
        }
    }
}
