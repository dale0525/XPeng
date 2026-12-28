package com.logiconsole.xpcarinfo.net.adbdiscover

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class SubnetCalculatorTest {

    private fun iface(
        name: String,
        ip: String,
        prefix: Int = 24,
        up: Boolean = true,
        loopback: Boolean = false,
    ) = InterfaceAddressInfo(name, ip, prefix, up, loopback)

    @Test
    fun filtersLoopbackDownCellularTunnelLinkLocalAndInvalidInterfaces() {
        val interfaces = listOf(
            iface("lo", "127.0.0.1", loopback = true),
            iface("wlan0", "192.168.1.10", up = false),
            iface("rmnet0", "10.10.10.10"),
            iface("rmnet_data1", "10.10.11.10"),
            iface("ccmni0", "10.10.12.10"),
            iface("pdp0", "10.10.13.10"),
            iface("tun0", "10.8.0.2"),
            iface("tap0", "10.8.1.2"),
            iface("ppp0", "10.8.2.2"),
            iface("wg0", "10.8.3.2"),
            iface("wlan0", "169.254.1.2"),
            iface("wlan0", "0.0.0.0"),
            iface("wlan0", "255.255.255.255"),
            iface("wlan0", "224.0.0.1"),
            iface("wlan0", "not-an-ip"),
            iface("wlan0", "192.168.1.20", prefix = 32),
            iface("wlan0", "192.168.1.21", prefix = 0),
        )

        val plan = SubnetCalculator.buildPlan(interfaces)
        assertTrue(plan.subnets.isEmpty())
        assertTrue(plan.candidates.isEmpty())
    }

    @Test
    fun hotspotSubnetHasPriorityOverWifiStaAndExcludesLocalIps() {
        val interfaces = listOf(
            iface("wlan0", "192.168.1.50", 24),
            iface("ap0", "192.168.43.5", 24),
        )

        val plan = SubnetCalculator.buildPlan(interfaces)
        assertEquals(listOf(SubnetKind.HOTSPOT, SubnetKind.WIFI_STA), plan.subnets.map { it.kind })
        assertEquals("ap0", plan.subnets[0].interfaceName)
        assertEquals("wlan0", plan.subnets[1].interfaceName)

        // 网关 .1 阶段：热点 .1 先于 STA .1；随后热点其余主机，再 STA 其余主机。
        assertEquals("192.168.43.1", plan.candidates[0])
        assertEquals("192.168.1.1", plan.candidates[1])
        assertEquals("192.168.43.2", plan.candidates[2])
        assertFalse(plan.candidates.contains("192.168.43.5"))
        assertFalse(plan.candidates.contains("192.168.1.50"))
        assertEquals("192.168.43.254", plan.candidates[253])
        assertEquals("192.168.1.2", plan.candidates[254])
        assertEquals("192.168.1.254", plan.candidates.last())
        assertEquals(506, plan.candidates.size)
    }

    @Test
    fun otherLanInterfacesAreKeptButLowerPriority() {
        val interfaces = listOf(
            iface("eth0", "10.0.0.10", 24),
            iface("wlan0", "192.168.1.10", 24),
        )

        val plan = SubnetCalculator.buildPlan(interfaces)
        assertEquals(listOf(SubnetKind.WIFI_STA, SubnetKind.OTHER_LAN), plan.subnets.map { it.kind })
        assertEquals("192.168.1.1", plan.candidates[0])
        assertEquals("10.0.0.1", plan.candidates[1])
        assertTrue(plan.candidates.contains("10.0.0.2"))
        assertTrue(plan.candidates.contains("192.168.1.2"))
    }

    @Test
    fun convergesPrefixShorterThan24ToLocalSlash24() {
        val plan = SubnetCalculator.buildPlan(listOf(iface("wlan0", "172.20.10.5", 16)))
        val subnet = plan.subnets.single()
        assertEquals(16, subnet.prefixLength)
        assertEquals(24, subnet.effectivePrefixLength)
        assertEquals("172.20.10.0", subnet.networkAddress)
        assertEquals("172.20.10.255", subnet.broadcastAddress)
        assertEquals(253, plan.candidates.size)
        assertEquals("172.20.10.1", plan.candidates.first())
        assertEquals("172.20.10.254", plan.candidates.last())
        assertFalse(plan.candidates.contains("172.20.10.5"))
        assertFalse(plan.candidates.any { it.startsWith("172.20.11.") })
    }

    @Test
    fun slash31IsHandledSafelyWithoutCrashOrInfiniteLoop() {
        val plan = SubnetCalculator.buildPlan(listOf(iface("wlan0", "10.0.0.1", 31)))
        val subnet = plan.subnets.single()
        assertEquals(31, subnet.effectivePrefixLength)
        assertTrue(subnet.hosts.isEmpty())
        assertTrue(plan.candidates.isEmpty())
    }

    @Test
    fun slash30EnumeratesOnlyUsableHostAndSkipsLocalGateway() {
        val plan = SubnetCalculator.buildPlan(listOf(iface("wlan0", "10.0.0.1", 30)))
        val subnet = plan.subnets.single()
        assertEquals("10.0.0.0", subnet.networkAddress)
        assertEquals("10.0.0.3", subnet.broadcastAddress)
        assertEquals(listOf("10.0.0.2"), plan.candidates)
    }

    @Test
    fun historyIpsComeFirstButOnlyWhenInsideCurrentCandidateSet() {
        val interfaces = listOf(iface("wlan0", "192.168.1.50", 24))
        val history = listOf(
            "192.168.1.42",
            "10.0.0.7", // 跨网段历史 IP 不应塞进局域网候选
            "192.168.1.50", // 本机 IP 忽略
            "192.168.1.42", // 重复
            "192.168.1.1", // 历史里的网关
            "192.168.1.200",
        )

        val plan = SubnetCalculator.buildPlan(interfaces, history)
        assertEquals(listOf("192.168.1.42", "192.168.1.1", "192.168.1.200"), plan.candidates.take(3))
        assertEquals("192.168.1.2", plan.candidates[3])
        assertEquals("192.168.1.3", plan.candidates[4])
        assertFalse(plan.candidates.contains("10.0.0.7"))
        assertFalse(plan.candidates.contains("192.168.1.50"))
        assertEquals(plan.candidates.size, plan.candidates.distinct().size)
        assertEquals(253, plan.candidates.size)
    }

    @Test
    fun multipleInterfacesDeduplicateCandidatesAndExcludeAllLocalIps() {
        val interfaces = listOf(
            iface("ap0", "192.168.43.5", 24),
            iface("wlan1", "192.168.43.6", 24),
        )

        val plan = SubnetCalculator.buildPlan(interfaces)
        assertEquals(plan.candidates.size, plan.candidates.distinct().size)
        assertFalse(plan.candidates.contains("192.168.43.5"))
        assertFalse(plan.candidates.contains("192.168.43.6"))
        // /24 共 254 个可用地址，减去两个本机 IP。
        assertEquals(252, plan.candidates.size)
        assertEquals("192.168.43.1", plan.candidates.first())
    }

    @Test
    fun excludesLocalIpsOfFilteredActiveInterfaces() {
        val interfaces = listOf(
            iface("wlan0", "192.168.1.50", 24),
            iface("tun0", "192.168.1.77", 24), // 被过滤接口的本机 IP，但与 wlan0 子网重叠
            iface("wlan1", "192.168.1.88", 32), // /32 被过滤，但本机 IP 仍在同网段
        )

        val plan = SubnetCalculator.buildPlan(interfaces)
        assertEquals(1, plan.subnets.size)
        assertEquals("wlan0", plan.subnets.single().interfaceName)
        assertFalse(plan.candidates.contains("192.168.1.77"))
        assertFalse(plan.candidates.contains("192.168.1.88"))
        assertTrue(plan.candidates.contains("192.168.1.2"))
    }

    @Test
    fun enumerateLocalInterfacesDoesNotThrowAndReturnsValidEntries() {
        val interfaces = SubnetCalculator.enumerateLocalInterfaces()
        assertTrue(interfaces.all { it.interfaceName.isNotBlank() && it.ipv4.isNotBlank() })
    }

    @Test
    fun supportsIpv4BytesInput() {
        val info = InterfaceAddressInfo.fromIpv4Bytes(
            interfaceName = "ap0",
            ipv4 = byteArrayOf(192.toByte(), 168.toByte(), 43, 5),
            prefixLength = 24,
            isUp = true,
            isLoopback = false,
        )
        val plan = SubnetCalculator.buildPlan(listOf(info))
        assertEquals("192.168.43.5", plan.subnets.single().localIp)
        assertEquals("192.168.43.1", plan.candidates.first())
        assertFalse(plan.candidates.contains("192.168.43.5"))
    }
}
