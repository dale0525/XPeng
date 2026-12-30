package com.logiconsole.xpcarinfo.bridge

/**
 * Android BLE MTU 协商状态机（纯 JVM，无 Android / React Native 依赖）。
 *
 * 背景：部分 Android 14+ / 17 机型会在 `onServicesDiscovered` 之前就送回一次
 * `onMtuChanged`。旧实现把它当成「可以写 CCCD」的信号，此时 `ccDescriptor` 尚未
 * 就绪，于是立即 `close("CCCD state missing")`。这里把 MTU 回调与 CCCD 推进拆开：
 *
 * - 服务发现前到达的有效 MTU 只缓存，不推进、不关闭；
 * - 服务发现后若缓存 MTU 已达目标值（160），直接复用并跳过第二次 `requestMtu`；
 * - 缓存 MTU 在协议最低门槛与目标值之间时仍发起 `requestMtu(target)`，若启动
 *   失败/抛异常/无第二次回调，由调用方的有界短兜底定时器复用缓存 MTU 推进；
 * - 缓存 MTU 低于协议最低门槛时绝不当成功兜底；请求失败/超时明确报 MTU 不足；
 * - 无缓存或缓存不可用时保持原有请求超时语义（不提前启用 1s 短兜底）；
 * - 每次建连/重连/关闭都推进 epoch 并清空缓存，旧回调与旧定时器按 epoch 丢弃。
 */
class BleMtuNegotiator(
    val targetMtu: Int = TARGET_MTU,
    minUsableMtu: Int = V2_MIN_USABLE_MTU,
) {
    enum class Phase { IDLE, WAIT_SERVICES, REQUEST_PENDING, ADVANCING, FAILED }

    enum class Kind {
        IGNORED_EARLY,
        CACHED_EARLY,
        REQUEST,
        REQUEST_STARTED,
        CALLBACK,
        FALLBACK,
        FAILED,
        SKIP_REQUEST,
        IGNORE_DUPLICATE,
        IGNORE_STALE,
        SECURITY_ABORT,
    }

    data class Decision(
        val kind: Kind,
        val mtu: Int = -1,
        val reason: String = "",
        val epoch: Int = 0,
        val shortFallback: Boolean = false,
    )

    var phase: Phase = Phase.IDLE
        private set
    var epoch: Int = 0
        private set
    var cachedEarlyMtu: Int = -1
        private set
    var usedMtu: Int = -1
        private set
    var minUsableMtu: Int = minUsableMtu.coerceAtLeast(MIN_VALID_MTU)
        private set

    /** V3 只做逐帧校验，不套用 V2 的 153 门槛；按调用路径设置最低可用 MTU。 */
    fun configureMinUsableMtu(value: Int) {
        minUsableMtu = value.coerceAtLeast(MIN_VALID_MTU)
    }

    /** 新连接代次开始：清空上一代缓存/进度，只接受新时代服务发现前的早到回调。 */
    fun beginAttempt(): Int {
        epoch += 1
        phase = Phase.WAIT_SERVICES
        cachedEarlyMtu = -1
        usedMtu = -1
        return epoch
    }

    /** 关闭/断连/重试：作废所有状态与旧定时器/回调可用的 epoch。 */
    fun invalidate(): Int {
        epoch += 1
        phase = Phase.IDLE
        cachedEarlyMtu = -1
        usedMtu = -1
        return epoch
    }

    fun isValidMtu(mtu: Int): Boolean = mtu in MIN_VALID_MTU..MAX_VALID_MTU

    fun isUsableMtu(mtu: Int): Boolean = isValidMtu(mtu) && mtu >= minUsableMtu

    fun hasUsableCachedMtu(): Boolean = isUsableMtu(cachedEarlyMtu)

    fun onMtuChanged(status: Int, mtu: Int): Decision {
        when (phase) {
            Phase.WAIT_SERVICES -> {
                if (status != GATT_SUCCESS || !isValidMtu(mtu)) {
                    return Decision(Kind.IGNORED_EARLY, mtu, "status=$status", epoch)
                }
                if (cachedEarlyMtu >= 0 && mtu <= cachedEarlyMtu) {
                    return Decision(Kind.IGNORE_DUPLICATE, mtu, "early_duplicate", epoch)
                }
                cachedEarlyMtu = mtu
                return Decision(
                    Kind.CACHED_EARLY,
                    mtu,
                    "target=$targetMtu min=$minUsableMtu usable=${hasUsableCachedMtu()}",
                    epoch,
                )
            }
            Phase.REQUEST_PENDING -> {
                if (status != GATT_SUCCESS) {
                    return failOrFallback("MTU negotiation failed: $status", "status=$status")
                }
                if (!isValidMtu(mtu)) {
                    return failOrFallback("MTU negotiation invalid: $mtu", "invalid_mtu=$mtu")
                }
                if (!isUsableMtu(mtu)) return failMtuTooSmall(mtu)
                phase = Phase.ADVANCING
                usedMtu = mtu
                return Decision(Kind.CALLBACK, mtu, "status=0", epoch)
            }
            Phase.ADVANCING -> {
                if (status == GATT_SUCCESS && isValidMtu(mtu) && !isUsableMtu(mtu)) {
                    return failMtuTooSmall(mtu)
                }
                return Decision(Kind.IGNORE_DUPLICATE, mtu, "phase=$phase", epoch)
            }
            Phase.IDLE, Phase.FAILED ->
                return Decision(Kind.IGNORE_DUPLICATE, mtu, "phase=$phase", epoch)
        }
    }

    /** 服务发现与 CCCD 状态就绪后推进：缓存够用则跳过 requestMtu，否则请求目标值。 */
    fun onServicesReady(): Decision {
        if (phase != Phase.WAIT_SERVICES) {
            return Decision(Kind.IGNORE_DUPLICATE, -1, "services phase=$phase", epoch)
        }
        if (cachedEarlyMtu >= targetMtu && hasUsableCachedMtu()) {
            phase = Phase.ADVANCING
            usedMtu = cachedEarlyMtu
            return Decision(Kind.SKIP_REQUEST, cachedEarlyMtu, "cached>=target", epoch)
        }
        phase = Phase.REQUEST_PENDING
        return Decision(Kind.REQUEST, targetMtu, "cached=$cachedEarlyMtu", epoch)
    }

    /**
     * requestMtu 调用结果：false/异常时仅缓存满足协议最低门槛才走兜底；
     * 缓存有效但低于门槛时明确报 MTU 不足；无缓存保持原失败文案。
     */
    fun onRequestMtuResult(started: Boolean, failure: String = ""): Decision {
        if (phase != Phase.REQUEST_PENDING) {
            return Decision(Kind.IGNORE_DUPLICATE, -1, "request phase=$phase", epoch)
        }
        if (started) {
            val short = hasUsableCachedMtu()
            return Decision(
                Kind.REQUEST_STARTED,
                targetMtu,
                if (short) "short_fallback" else "legacy_timeout",
                epoch,
                shortFallback = short,
            )
        }
        return failOrFallback("MTU request failed to start", failure.ifEmpty { "request_false" })
    }

    /** 有界短兜底定时器到点：代次不匹配直接丢弃，避免旧连接超时串代。 */
    fun onTimeout(epochAtSchedule: Int): Decision {
        if (epochAtSchedule != epoch || phase != Phase.REQUEST_PENDING) {
            return Decision(Kind.IGNORE_STALE, -1, "stale_timeout", epochAtSchedule)
        }
        return failOrFallback("MTU negotiation timeout", "timeout")
    }

    /** 权限缺失/被撤：直接失败清理，绝不复用缓存 MTU 推进，也绝不写 CCCD。 */
    fun abortOnSecurityException(): Decision {
        epoch += 1
        phase = Phase.FAILED
        cachedEarlyMtu = -1
        usedMtu = -1
        return Decision(Kind.SECURITY_ABORT, -1, "BLE permission denied", epoch)
    }

    private fun failOrFallback(failureReason: String, logReason: String): Decision {
        val cached = cachedEarlyMtu
        if (isUsableMtu(cached)) {
            phase = Phase.ADVANCING
            usedMtu = cached
            return Decision(Kind.FALLBACK, cached, logReason, epoch, shortFallback = true)
        }
        if (isValidMtu(cached)) return failMtuTooSmall(cached)
        phase = Phase.FAILED
        return Decision(Kind.FAILED, -1, failureReason, epoch)
    }

    private fun failMtuTooSmall(mtu: Int): Decision {
        phase = Phase.FAILED
        cachedEarlyMtu = -1
        usedMtu = -1
        return Decision(Kind.FAILED, -1, "MTU too small: $mtu < $minUsableMtu", epoch)
    }

    companion object {
        /** 与原生 `requestMtu(160)` 一致：二代车控帧最大 142B，需 `mtu - 3 >= 157`。 */
        const val TARGET_MTU = 160
        /**
         * 二代协议最低可用 MTU：车端最大的状态表指示帧为 150B
         * （docs/research/xpeng-app-teardown.md §P5 / §5.11），加 ATT 3B 头需 153。
         */
        const val V2_MIN_USABLE_MTU = 153
        /** BLE ATT 默认最小 MTU 23；上限取 Android 常用协商上限 517。 */
        const val MIN_VALID_MTU = 23
        const val MAX_VALID_MTU = 517
        private const val GATT_SUCCESS = 0
    }
}

/** requestMtu 调用的可测边界：区分 SecurityException 与普通启动失败/异常。 */
object BleMtuRequestGuard {
    sealed class Result {
        data class Started(val accepted: Boolean) : Result()
        data class Threw(val simpleName: String) : Result()
        object SecurityAborted : Result()
    }

    fun invoke(requestMtu: () -> Boolean): Result =
        try {
            Result.Started(requestMtu())
        } catch (e: SecurityException) {
            Result.SecurityAborted
        } catch (e: Exception) {
            Result.Threw(e.javaClass.simpleName)
        }
}

/** 将 requestMtu 结果接到状态机，供桥接层与纯 JVM 单测共用，保证权限失败零 CCCD 写入。 */
object BleMtuRequestFlow {
    data class Outcome(
        val kind: BleMtuNegotiator.Kind,
        val mtu: Int,
        val closeReason: String? = null,
        val failureLabel: String? = null,
        val shortFallback: Boolean = false,
        val writeCccd: Boolean = false,
    )

    fun run(negotiator: BleMtuNegotiator, requestMtu: () -> Boolean): Outcome {
        return when (val result = BleMtuRequestGuard.invoke(requestMtu)) {
            BleMtuRequestGuard.Result.SecurityAborted -> {
                val decision = negotiator.abortOnSecurityException()
                Outcome(
                    kind = decision.kind,
                    mtu = decision.mtu,
                    closeReason = decision.reason,
                    failureLabel = "security_exception",
                    shortFallback = false,
                    writeCccd = false,
                )
            }
            is BleMtuRequestGuard.Result.Threw -> {
                val failure = "request_threw_${result.simpleName}"
                val decision = negotiator.onRequestMtuResult(false, failure)
                Outcome(
                    kind = decision.kind,
                    mtu = decision.mtu,
                    closeReason = if (decision.kind == BleMtuNegotiator.Kind.FAILED) decision.reason else null,
                    failureLabel = failure,
                    shortFallback = false,
                    writeCccd = decision.kind == BleMtuNegotiator.Kind.FALLBACK,
                )
            }
            is BleMtuRequestGuard.Result.Started -> {
                if (result.accepted) {
                    val decision = negotiator.onRequestMtuResult(true)
                    Outcome(
                        kind = decision.kind,
                        mtu = decision.mtu,
                        closeReason = null,
                        failureLabel = null,
                        shortFallback = decision.shortFallback,
                        writeCccd = false,
                    )
                } else {
                    val failure = "request_false"
                    val decision = negotiator.onRequestMtuResult(false, failure)
                    Outcome(
                        kind = decision.kind,
                        mtu = decision.mtu,
                        closeReason = if (decision.kind == BleMtuNegotiator.Kind.FAILED) decision.reason else null,
                        failureLabel = failure,
                        shortFallback = false,
                        writeCccd = decision.kind == BleMtuNegotiator.Kind.FALLBACK,
                    )
                }
            }
        }
    }
}

/** BluetoothGatt 释放调用的独立保护：任一阶段抛异常都不阻断另一阶段与上层清理。 */
object BleSafeRelease {
    fun release(
        disconnect: () -> Unit,
        close: () -> Unit,
        onError: (String, Exception) -> Unit,
    ) {
        try {
            disconnect()
        } catch (e: Exception) {
            onError("disconnect", e)
        }
        try {
            close()
        } catch (e: Exception) {
            onError("close", e)
        }
    }
}
