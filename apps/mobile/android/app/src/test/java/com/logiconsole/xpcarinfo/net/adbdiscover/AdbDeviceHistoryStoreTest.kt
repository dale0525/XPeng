package com.logiconsole.xpcarinfo.net.adbdiscover

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit

class AdbDeviceHistoryStoreTest {

    private class MemoryStore : KeyValueStore {
        val values = HashMap<String, String>()

        override fun getString(key: String): String? = values[key]

        override fun putString(key: String, value: String) {
            values[key] = value
        }
    }

    @Test
    fun constantsMatchSpec() {
        assertEquals("xpeng", AdbDeviceHistoryStore.PREFS_NAME)
        assertEquals("adb.history.v1", AdbDeviceHistoryStore.PREFS_KEY)
        assertEquals(20, AdbDeviceHistoryStore.MAX_ENTRIES)
    }

    @Test
    fun upsertAndListOrderByLastConnectedDescending() {
        val store = AdbDeviceHistoryStore(MemoryStore())
        store.upsert("10.0.0.1", 5555, alias = "A", connectedAtMs = 100)
        store.upsert("10.0.0.2", 5555, alias = "B", connectedAtMs = 300)
        store.upsert("10.0.0.3", 5050, alias = "C", connectedAtMs = 200)

        val list = store.list()
        assertEquals(listOf("10.0.0.2", "10.0.0.3", "10.0.0.1"), list.map { it.host })
        assertEquals(listOf("B", "C", "A"), list.map { it.alias })
    }

    @Test
    fun upsertDedupesByTrimmedCaseInsensitiveHostAndPortWhilePreservingAlias() {
        val memory = MemoryStore()
        val store = AdbDeviceHistoryStore(memory)

        store.upsert(
            host = "Vehicle.Local",
            port = 5555,
            alias = "  我的车  ",
            lastModel = "X9",
            lastAbis = listOf("arm64-v8a"),
            connectedAtMs = 100,
        )
        val updated = store.upsert(
            host = "  vehicle.local  ",
            port = 5555,
            lastModel = "X9 Pro",
            lastAbis = listOf("arm64-v8a", "arm64-v8a", "armeabi-v7a"),
            connectedAtMs = 200,
        )

        val list = store.list()
        assertEquals(1, list.size)
        assertEquals("vehicle.local:5555", updated.endpointKey)
        assertEquals("我的车", list.single().alias)
        assertEquals("X9 Pro", list.single().lastModel)
        assertEquals(listOf("arm64-v8a", "armeabi-v7a"), list.single().lastAbis)
        assertEquals(200L, list.single().lastConnectedAtMs)

        // 不同端口视为不同设备
        store.upsert("vehicle.local", 5050, connectedAtMs = 300)
        assertEquals(2, store.list().size)
    }

    @Test
    fun upsertBlankAliasClearsAndExplicitNullKeepsExisting() {
        val store = AdbDeviceHistoryStore(MemoryStore())
        store.upsert("10.0.0.1", 5555, alias = "车库", lastModel = "P7", lastAbis = listOf("arm64-v8a"), connectedAtMs = 1)
        store.upsert("10.0.0.1", 5555, connectedAtMs = 2)
        assertEquals("车库", store.list().single().alias)
        assertEquals("P7", store.list().single().lastModel)
        assertEquals(listOf("arm64-v8a"), store.list().single().lastAbis)

        store.upsert("10.0.0.1", 5555, alias = "   ", connectedAtMs = 3)
        assertNull(store.list().single().alias)
        assertEquals("P7", store.list().single().lastModel)
    }

    @Test
    fun updateAliasRenamesClearsAndReturnsFalseForMissing() {
        val store = AdbDeviceHistoryStore(MemoryStore())
        store.upsert("10.0.0.1", 5555, alias = "旧名", connectedAtMs = 10)

        assertTrue(store.updateAlias("10.0.0.1", 5555, "  新名  "))
        assertEquals("新名", store.list().single().alias)

        assertTrue(store.updateAlias(" 10.0.0.1 ", 5555, "   "))
        assertNull(store.list().single().alias)

        assertFalse(store.updateAlias("10.0.0.9", 5555, "不存在"))
    }

    @Test
    fun removeAndClearWork() {
        val store = AdbDeviceHistoryStore(MemoryStore())
        store.upsert("10.0.0.1", 5555, connectedAtMs = 1)
        store.upsert("10.0.0.2", 5555, connectedAtMs = 2)

        assertTrue(store.remove("10.0.0.1", 5555))
        assertFalse(store.remove("10.0.0.1", 5555))
        assertEquals(listOf("10.0.0.2"), store.list().map { it.host })

        store.clear()
        assertTrue(store.list().isEmpty())
    }

    @Test
    fun evictsOldestEntriesBeyondTwenty() {
        val store = AdbDeviceHistoryStore(MemoryStore())
        for (i in 1..25) {
            store.upsert("10.0.0.$i", 5555, connectedAtMs = i.toLong())
        }
        val list = store.list()
        assertEquals(20, list.size)
        assertEquals(25L, list.first().lastConnectedAtMs)
        assertEquals(6L, list.last().lastConnectedAtMs)
        assertFalse(list.any { it.host == "10.0.0.1" || it.host == "10.0.0.5" })
        assertTrue(list.any { it.host == "10.0.0.6" })

        // 重新连接旧设备应顶到最前，数量不变且不再淘汰其他记录
        store.upsert("10.0.0.6", 5555, connectedAtMs = 1000)
        val refreshed = store.list()
        assertEquals(20, refreshed.size)
        assertEquals("10.0.0.6", refreshed.first().host)
        assertTrue(refreshed.any { it.lastConnectedAtMs == 7L })

        // 再新增一台设备才淘汰当前最旧（7）
        store.upsert("10.0.0.26", 5555, connectedAtMs = 26)
        val afterNew = store.list()
        assertEquals(20, afterNew.size)
        assertEquals("10.0.0.6", afterNew.first().host)
        assertTrue(afterNew.any { it.lastConnectedAtMs == 26L })
        assertFalse(afterNew.any { it.lastConnectedAtMs == 7L })
    }

    @Test
    fun roundTripsSpecialCharactersThroughJson() {
        val memory = MemoryStore()
        val store = AdbDeviceHistoryStore(memory)
        val trickyAlias = "车库\"A\"\\\n第二行\t🚗"
        val trickyModel = "小鹏 G9 \"Max\" \\ 2024\n版本"
        store.upsert(
            host = "10.0.0.1",
            port = 5555,
            alias = trickyAlias,
            lastModel = trickyModel,
            lastAbis = listOf("arm64-v8a"),
            connectedAtMs = 123456789L,
        )

        val reloaded = AdbDeviceHistoryStore(memory).list().single()
        assertEquals(trickyAlias, reloaded.alias)
        assertEquals(trickyModel, reloaded.lastModel)
        assertEquals(listOf("arm64-v8a"), reloaded.lastAbis)
        assertEquals(123456789L, reloaded.lastConnectedAtMs)
        assertFalse(memory.values.getValue(AdbDeviceHistoryStore.PREFS_KEY).contains("\n"))
    }

    @Test
    fun parsesUnicodeEscapesFromStoredJson() {
        val memory = MemoryStore()
        memory.values[AdbDeviceHistoryStore.PREFS_KEY] =
            """{"version":1,"entries":[{"host":"10.0.0.1","port":5555,"alias":"\u4e2d\u6587","lastModel":null,"lastAbis":[],"lastConnectedAtMs":1}]}"""
        val store = AdbDeviceHistoryStore(memory)
        assertEquals("中文", store.list().single().alias)
    }

    @Test
    fun corruptedJsonSelfHealsToEmptyAndNextWriteRecovers() {
        val corruptedValues = listOf(
            "",
            "   ",
            "not json",
            "{",
            "[]",
            "null",
            "{}",
            """{"version":1,"entries":"oops"}""",
            """{"version":1,"entries":[{"host":}]}""",
        )
        for (raw in corruptedValues) {
            val memory = MemoryStore()
            memory.values[AdbDeviceHistoryStore.PREFS_KEY] = raw
            val store = AdbDeviceHistoryStore(memory)
            assertTrue("损坏内容应回退空表: $raw", store.list().isEmpty())

            store.upsert("10.0.0.1", 5555, alias = "恢复", connectedAtMs = 1)
            val reloaded = AdbDeviceHistoryStore(memory).list().single()
            assertEquals("恢复", reloaded.alias)
        }
    }

    @Test
    fun skipsDirtyEntriesButKeepsValidOnes() {
        val memory = MemoryStore()
        memory.values[AdbDeviceHistoryStore.PREFS_KEY] = """
            {"version":1,"entries":[
              {"host":"10.0.0.1","port":5555,"alias":"ok","lastModel":"M","lastAbis":["arm64-v8a"],"lastConnectedAtMs":100},
              {"host":"10.0.0.2","port":0,"lastConnectedAtMs":200},
              {"host":"10.0.0.3","port":70000,"lastConnectedAtMs":300},
              {"host":"10.0.0.4","port":5555,"alias":123,"lastConnectedAtMs":400},
              {"host":"10.0.0.5","port":5555,"lastAbis":["arm64-v8a",5],"lastConnectedAtMs":500},
              {"host":"","port":5555,"lastConnectedAtMs":600},
              {"host":"10.0.0.6","port":5555,"lastConnectedAtMs":"oops"},
              {"host":"10.0.0.7","port":5555,"alias":null,"lastModel":null,"lastAbis":[],"lastConnectedAtMs":700},
              {"host":"10.0.0.1","port":5555,"alias":"dup","lastModel":null,"lastAbis":[],"lastConnectedAtMs":800}
            ]}
        """.trimIndent()

        val list = AdbDeviceHistoryStore(memory).list()
        assertEquals(listOf("10.0.0.1", "10.0.0.7"), list.map { it.host })
        assertEquals("dup", list.first().alias)
        assertEquals(800L, list.first().lastConnectedAtMs)
        assertEquals(700L, list.last().lastConnectedAtMs)
    }

    @Test
    fun outOfRangeNumbersInOneEntryDoNotDropWholeTable() {
        val memory = MemoryStore()
        memory.values[AdbDeviceHistoryStore.PREFS_KEY] = """
            {"version":1,"entries":[
              {"host":"10.0.0.1","port":5555,"alias":"valid1","lastConnectedAtMs":100},
              {"host":"10.0.0.2","port":9223372036854775808,"alias":"bad-port","lastConnectedAtMs":200},
              {"host":"10.0.0.3","port":5555,"alias":"bad-ts","lastConnectedAtMs":1e309},
              {"host":"10.0.0.4","port":5555,"alias":"valid2","lastConnectedAtMs":300}
            ]}
        """.trimIndent()

        val list = AdbDeviceHistoryStore(memory).list()
        assertEquals(listOf("10.0.0.4", "10.0.0.1"), list.map { it.host })
        assertEquals(listOf("valid2", "valid1"), list.map { it.alias })
    }

    @Test
    fun preciseDoubleNumbersDoNotBecomeValidIntegers() {
        val memory = MemoryStore()
        memory.values[AdbDeviceHistoryStore.PREFS_KEY] = """
            {"version":1,"entries":[
              {"host":"10.0.0.1","port":5555,"alias":"good","lastConnectedAtMs":100},
              {"host":"10.0.0.2","port":5555,"alias":"bad-ts","lastConnectedAtMs":9223372036854775808.0},
              {"host":"10.0.0.3","port":5555.0000000000001,"alias":"bad-port","lastConnectedAtMs":200},
              {"host":"10.0.0.4","port":5555,"alias":"good2","lastConnectedAtMs":300}
            ]}
        """.trimIndent()

        val list = AdbDeviceHistoryStore(memory).list()
        assertEquals(listOf("10.0.0.4", "10.0.0.1"), list.map { it.host })
        assertEquals(listOf("good2", "good"), list.map { it.alias })
    }

    @Test
    fun writeFailureDoesNotReportUpdateOrRemoveSuccess() {
        val failingStore = object : KeyValueStore {
            val memory = MemoryStore()
            var fail = false

            override fun getString(key: String): String? = memory.getString(key)

            override fun putString(key: String, value: String) {
                if (fail) throw RuntimeException("write boom")
                memory.putString(key, value)
            }
        }
        val store = AdbDeviceHistoryStore(failingStore)
        store.upsert("10.0.0.1", 5555, alias = "旧", connectedAtMs = 1)
        failingStore.fail = true

        assertFalse(store.updateAlias("10.0.0.1", 5555, "新"))
        assertFalse(store.remove("10.0.0.1", 5555))
        assertEquals("旧", store.list().single().alias)
    }

    @Test
    fun multipleStoreInstancesSharingBackingStoreDoNotOverwriteEachOther() {
        val memory = MemoryStore()
        val instanceA = AdbDeviceHistoryStore(memory)
        val instanceB = AdbDeviceHistoryStore(memory)
        instanceA.upsert("10.0.0.1", 5555, alias = "旧名", connectedAtMs = 1)

        // 两个实例先各自读取到同一份旧表。
        assertEquals("旧名", instanceA.list().single().alias)
        assertEquals("旧名", instanceB.list().single().alias)

        instanceA.upsert("10.0.0.2", 5555, alias = "新设备", connectedAtMs = 2)
        assertTrue(instanceB.updateAlias("10.0.0.1", 5555, "新名"))

        val finalList = AdbDeviceHistoryStore(memory).list()
        assertEquals(2, finalList.size)
        assertEquals("新名", finalList.first { it.host == "10.0.0.1" }.alias)
        assertEquals("新设备", finalList.first { it.host == "10.0.0.2" }.alias)
    }

    @Test
    fun statePersistsAcrossStoreInstancesAndConcurrentWritesStayConsistent() {
        val memory = MemoryStore()
        val first = AdbDeviceHistoryStore(memory)
        first.upsert("10.0.0.1", 5555, alias = "持久", connectedAtMs = 5)
        val second = AdbDeviceHistoryStore(memory)
        assertEquals("持久", second.list().single().alias)

        val concurrentStore = AdbDeviceHistoryStore(memory)
        val threads = 8
        val perThread = 10
        val pool = Executors.newFixedThreadPool(threads)
        val ready = CountDownLatch(threads)
        try {
            val futures = (0 until threads).map { t ->
                pool.submit {
                    ready.countDown()
                    ready.await(5, TimeUnit.SECONDS)
                    for (i in 0 until perThread) {
                        val index = t * perThread + i
                        concurrentStore.upsert("10.1.0.$index", 5555, connectedAtMs = index.toLong())
                    }
                }
            }
            futures.forEach { it.get(10, TimeUnit.SECONDS) }
        } finally {
            pool.shutdownNow()
        }
        val list = concurrentStore.list()
        assertEquals(20, list.size)
        assertEquals(list.size, list.map { it.endpointKey }.distinct().size)
    }
}
