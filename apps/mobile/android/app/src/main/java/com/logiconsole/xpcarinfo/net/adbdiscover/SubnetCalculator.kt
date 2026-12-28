package com.logiconsole.xpcarinfo.net.adbdiscover

import java.net.Inet4Address
import java.net.NetworkInterface
import java.net.SocketException
import java.util.Locale

/** 局域网接口类别，数值顺序即扫描优先级（热点 > Wi-Fi STA > 其他 LAN）。 */
enum class SubnetKind {
    HOTSPOT,
    WIFI_STA,
    OTHER_LAN,
}

/**
 * 单个接口地址的纯数据描述。
 *
 * 纯 JVM 可测：不依赖 Android SDK。Android 层可用 [enumerateLocalInterfaces] 从
 * `NetworkInterface` 枚举后传入，或直接用 [fromIpv4Bytes] 构造。
 */
data class InterfaceAddressInfo(
    val interfaceName: String,
    val ipv4: String,
    val prefixLength: Int,
    val isUp: Boolean = true,
    val isLoopback: Boolean = false,
) {
    companion object {
        fun fromIpv4Bytes(
            interfaceName: String,
            ipv4: ByteArray,
            prefixLength: Int,
            isUp: Boolean = true,
            isLoopback: Boolean = false,
        ): InterfaceAddressInfo {
            require(ipv4.size == 4) { "IPv4 必须为 4 字节" }
            val text = ipv4.joinToString(".") { (it.toInt() and 0xFF).toString() }
            return InterfaceAddressInfo(interfaceName, text, prefixLength, isUp, isLoopback)
        }
    }
}

/** 计算后的单个可扫子网。`hosts` 已排除网络地址、广播地址、本机全部活跃 IP。 */
data class ScanSubnet(
    val interfaceName: String,
    val kind: SubnetKind,
    val localIp: String,
    val prefixLength: Int,
    val effectivePrefixLength: Int,
    val networkAddress: String,
    val broadcastAddress: String,
    val hosts: List<String>,
)

/** 扫描计划：按接口优先级排好的子网与去重排序后的候选主机 IP。 */
data class SubnetPlan(
    val subnets: List<ScanSubnet>,
    val candidates: List<String>,
)

/**
 * 局域网候选网段计算。
 *
 * 过滤规则：
 * - 只保留 UP、非 loopback、合法单播 IPv4、prefixLength 在 1..31 的接口；
 * - 排除蜂窝（rmnet/ccmni/pdp）与隧道/虚拟（tun/tap/ppp/wg）接口（大小写不敏感前缀）；
 * - 热点接口（ap、swlan、wlan1、wlan2、softap、rndis 前缀）优先，wlan0 次之，其余合法 LAN 保留；
 * - prefixLength < 24 时强制收敛为 /24，避免扫爆；
 * - 排除全部活跃接口的本机 IP；
 * - 排序：历史 IP（仅当前候选集内的，保持传入顺序）→ 各子网 .1 网关 → 其余主机
 *   （热点子网优先，子网内按数值递增）。跨网段历史 IP 不进入局域网候选。
 */
object SubnetCalculator {
    private val CELLULAR_PREFIXES = listOf("rmnet", "ccmni", "pdp")
    private val TUNNEL_PREFIXES = listOf("tun", "tap", "ppp", "wg")
    private val HOTSPOT_PREFIXES = listOf("ap", "swlan", "softap", "rndis")
    private val HOTSPOT_EXACT = setOf("wlan1", "wlan2")

    private data class ValidInterface(
        val info: InterfaceAddressInfo,
        val ip: Long,
        val ipText: String,
        val kind: SubnetKind,
    )

    fun buildPlan(
        interfaces: Collection<InterfaceAddressInfo>,
        historyIps: List<String> = emptyList(),
    ): SubnetPlan {
        val valid = interfaces.mapNotNull { toValidInterface(it) }
            .sortedBy { kindPriority(it.kind) } // sortedBy 稳定，保持同优先级接口的传入顺序
        if (valid.isEmpty()) return SubnetPlan(emptyList(), emptyList())

        // 本机 IP 排除集必须来自全部活跃 UP 接口，而非仅来自允许生成子网的接口：
        // 活跃 tun0 或 /32 接口可能与合法 LAN 地址重叠，也要排除。
        val localIps = LinkedHashSet<String>()
        for (info in interfaces) {
            if (!info.isUp || info.isLoopback) continue
            val ip = parseIpv4(info.ipv4) ?: continue
            if (!isValidScannableIp(ip)) continue
            localIps.add(formatIpv4(ip))
        }
        val subnets = valid.map { vi -> computeSubnet(vi, localIps) }

        val candidateSet = LinkedHashSet<String>()
        for (subnet in subnets) {
            candidateSet.addAll(subnet.hosts)
        }
        if (candidateSet.isEmpty()) return SubnetPlan(subnets, emptyList())

        val ordered = ArrayList<String>(candidateSet.size)
        val seen = HashSet<String>()

        // 1. 历史 IP：只置顶当前候选集内的，跨网段 / tun 历史不塞进局域网扫描。
        for (raw in historyIps) {
            val ip = raw.trim()
            if (ip in candidateSet && seen.add(ip)) ordered.add(ip)
        }

        // 2. 每个子网的 .1 网关（本机即 .1 时已被 hosts 排除）。
        for (subnet in subnets) {
            val network = parseIpv4(subnet.networkAddress) ?: continue
            val gateway = formatIpv4(network + 1)
            if (gateway in candidateSet && seen.add(gateway)) ordered.add(gateway)
        }

        // 3. 其余主机：热点子网优先，子网内 hosts 已按数值递增。
        for (subnet in subnets) {
            for (host in subnet.hosts) {
                if (seen.add(host)) ordered.add(host)
            }
        }

        return SubnetPlan(subnets, ordered)
    }

    /**
     * 薄入口：从本机 `NetworkInterface` 枚举 IPv4 地址。核心计算在 [buildPlan] 中，
     * 纯 JVM 单测不调用本方法。
     */
    fun enumerateLocalInterfaces(): List<InterfaceAddressInfo> {
        val result = ArrayList<InterfaceAddressInfo>()
        val interfaces = try {
            NetworkInterface.getNetworkInterfaces()
        } catch (_: SocketException) {
            null
        } catch (_: SecurityException) {
            null
        } catch (_: RuntimeException) {
            null
        } ?: return result

        while (true) {
            val ni = try {
                if (!interfaces.hasMoreElements()) break
                interfaces.nextElement()
            } catch (_: SocketException) {
                break
            } catch (_: SecurityException) {
                break
            } catch (_: RuntimeException) {
                break
            }
            if (ni == null) continue

            val name = try {
                ni.name
            } catch (_: SecurityException) {
                null
            } catch (_: RuntimeException) {
                null
            }
            if (name.isNullOrBlank()) continue

            val isUp = try {
                ni.isUp
            } catch (_: SocketException) {
                false
            } catch (_: SecurityException) {
                false
            } catch (_: RuntimeException) {
                false
            }
            val isLoopback = try {
                ni.isLoopback
            } catch (_: SocketException) {
                false
            } catch (_: SecurityException) {
                false
            } catch (_: RuntimeException) {
                false
            }
            val addresses = try {
                ni.interfaceAddresses
            } catch (_: SocketException) {
                null
            } catch (_: SecurityException) {
                null
            } catch (_: RuntimeException) {
                null
            } ?: continue

            for (address in addresses) {
                if (address == null) continue
                try {
                    val inet = address.address
                    if (inet is Inet4Address) {
                        val text = inet.hostAddress ?: continue
                        result.add(
                            InterfaceAddressInfo(
                                interfaceName = name,
                                ipv4 = text,
                                prefixLength = address.networkPrefixLength.toInt(),
                                isUp = isUp,
                                isLoopback = isLoopback,
                            ),
                        )
                    }
                } catch (_: SecurityException) {
                    continue
                } catch (_: RuntimeException) {
                    continue
                }
            }
        }
        return result
    }

    private fun toValidInterface(info: InterfaceAddressInfo): ValidInterface? {
        if (!info.isUp || info.isLoopback) return null
        if (info.prefixLength <= 0 || info.prefixLength >= 32) return null
        if (isExcludedName(info.interfaceName)) return null
        val ip = parseIpv4(info.ipv4) ?: return null
        if (!isValidScannableIp(ip)) return null
        return ValidInterface(
            info = info,
            ip = ip,
            ipText = formatIpv4(ip),
            kind = classify(info.interfaceName),
        )
    }

    private fun isExcludedName(name: String): Boolean {
        val normalized = name.trim().lowercase(Locale.ROOT)
        if (normalized.isEmpty()) return true
        if (CELLULAR_PREFIXES.any { normalized.startsWith(it) }) return true
        if (TUNNEL_PREFIXES.any { normalized.startsWith(it) }) return true
        return false
    }

    private fun classify(name: String): SubnetKind {
        val normalized = name.trim().lowercase(Locale.ROOT)
        if (normalized in HOTSPOT_EXACT || HOTSPOT_PREFIXES.any { normalized.startsWith(it) }) {
            return SubnetKind.HOTSPOT
        }
        if (normalized == "wlan0") return SubnetKind.WIFI_STA
        return SubnetKind.OTHER_LAN
    }

    private fun kindPriority(kind: SubnetKind): Int = when (kind) {
        SubnetKind.HOTSPOT -> 0
        SubnetKind.WIFI_STA -> 1
        SubnetKind.OTHER_LAN -> 2
    }

    private fun isValidScannableIp(ip: Long): Boolean {
        if (ip == 0L) return false // 0.0.0.0
        val first = ((ip ushr 24) and 0xFF).toInt()
        if (first == 127) return false // loopback 127.0.0.0/8
        if (first == 169 && ((ip ushr 16) and 0xFF).toInt() == 254) return false // 169.254.0.0/16
        if (first >= 224) return false // 组播 224/4、保留 240/4、广播 255.255.255.255
        return true
    }

    private fun computeSubnet(vi: ValidInterface, localIps: Set<String>): ScanSubnet {
        val effectivePrefix = if (vi.info.prefixLength < 24) 24 else vi.info.prefixLength
        val mask = ((0xFFFFFFFFL shl (32 - effectivePrefix)) and 0xFFFFFFFFL)
        val network = vi.ip and mask
        val broadcast = network or (mask.inv() and 0xFFFFFFFFL)

        val hosts = ArrayList<String>()
        // /31 无网络/广播之外的可用地址，安全返回空；/30 起按网络地址与广播地址之间枚举。
        if (effectivePrefix <= 30) {
            var addr = network + 1
            while (addr < broadcast) {
                val text = formatIpv4(addr)
                if (text !in localIps) hosts.add(text)
                addr++
            }
        }

        return ScanSubnet(
            interfaceName = vi.info.interfaceName,
            kind = vi.kind,
            localIp = vi.ipText,
            prefixLength = vi.info.prefixLength,
            effectivePrefixLength = effectivePrefix,
            networkAddress = formatIpv4(network),
            broadcastAddress = formatIpv4(broadcast),
            hosts = hosts,
        )
    }

    private fun parseIpv4(text: String): Long? {
        val parts = text.trim().split('.')
        if (parts.size != 4) return null
        var result = 0L
        for (part in parts) {
            if (part.isEmpty() || part.length > 3) return null
            if (!part.all { it in '0'..'9' }) return null
            val value = part.toIntOrNull() ?: return null
            if (value !in 0..255) return null
            result = (result shl 8) or value.toLong()
        }
        return result
    }

    private fun formatIpv4(ip: Long): String {
        val a = (ip ushr 24) and 0xFF
        val b = (ip ushr 16) and 0xFF
        val c = (ip ushr 8) and 0xFF
        val d = ip and 0xFF
        return "$a.$b.$c.$d"
    }
}
