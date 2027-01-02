package com.logiconsole.xpcarinfo.schedule

import android.content.Context
import android.content.ContextWrapper
import android.content.SharedPreferences
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertSame
import org.junit.Assert.assertTrue
import org.junit.Test
import java.lang.reflect.Proxy
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicReference

class AutomationEventHistoryStoreTest {
    private class TestStorage : AutomationEventHistoryStore.Storage {
        val values = ConcurrentHashMap<String, String>()
        val failPutKeys = HashSet<String>()
        val failRemoveKeys = HashSet<String>()
        val failGetKeys = HashSet<String>()
        var putCalls = 0
        var removeCalls = 0

        override fun getString(key: String): String? {
            if (key in failGetKeys) throw IllegalStateException("get failed: $key")
            return values[key]
        }

        override fun putString(key: String, value: String): Boolean {
            putCalls += 1
            if (key in failPutKeys) return false
            values[key] = value
            return true
        }

        override fun remove(key: String): Boolean {
            removeCalls += 1
            if (key in failRemoveKeys) return false
            values.remove(key)
            return true
        }
    }

    private fun entry(
        id: String,
        source: String = "ble",
        type: String = "connected",
        occurredAt: Long = 100L,
        payload: Map<String, Any?> = emptyMap(),
    ) = AutomationEventHistoryStore.Entry(id, source, type, occurredAt, payload)

    @Test
    fun commitPersistsSynchronouslyAndEventIdIsIdempotent() {
        val storage = TestStorage()
        val store = AutomationEventHistoryStore(storage)
        val first = entry("e1", payload = mapOf("vin" to "VIN1"))
        assertTrue(store.commit(first))
        assertEquals(1, storage.putCalls)
        assertNotNull(storage.values[AutomationEventHistoryStore.KEY_EVENTS])
        assertTrue(store.commit(first))
        assertEquals("重复 eventId 不应再次写盘", 1, storage.putCalls)
        assertEquals(listOf("e1"), store.list().entries.map { it.eventId })
    }

    @Test
    fun filterQueryAndSameMillisecondPaginationAreStable() {
        val storage = TestStorage()
        val store = AutomationEventHistoryStore(storage)
        assertTrue(store.commit(entry("e1", "ble", "connected", 100L)))
        assertTrue(store.commit(entry("e2", "ble", "connected", 100L)))
        assertTrue(store.commit(entry("e3", "phone", "wifi", 100L)))
        assertTrue(store.commit(entry("e4", "ble", "near", 200L)))
        assertTrue(store.commit(entry("e5", "poll", "vehicle", 300L)))

        val page1 = store.list(AutomationEventHistoryStore.Query(limit = 2))
        assertEquals(listOf("e1", "e2"), page1.entries.map { it.eventId })
        assertEquals(AutomationEventHistoryStore.Cursor(100L, "e2"), page1.nextCursor)
        val page2 = store.list(
            AutomationEventHistoryStore.Query(cursor = page1.nextCursor, limit = 2),
        )
        assertEquals(listOf("e3", "e4"), page2.entries.map { it.eventId })
        val page3 = store.list(
            AutomationEventHistoryStore.Query(cursor = page2.nextCursor, limit = 2),
        )
        assertEquals(listOf("e5"), page3.entries.map { it.eventId })
        assertNull(page3.nextCursor)

        assertEquals(
            listOf("e1", "e2", "e4"),
            store.list(AutomationEventHistoryStore.Query(source = "ble")).entries.map { it.eventId },
        )
        assertEquals(
            listOf("e1", "e2"),
            store.list(AutomationEventHistoryStore.Query(type = "connected")).entries.map { it.eventId },
        )
        assertEquals(
            listOf("e4", "e5"),
            store.list(AutomationEventHistoryStore.Query(since = 200L, until = 300L)).entries
                .map { it.eventId },
        )
    }

    @Test
    fun writeFailureDoesNotCorruptHistoryAndClearHalfFailureFailsClosed() {
        val storage = TestStorage()
        val store = AutomationEventHistoryStore(storage)
        storage.failPutKeys.add(AutomationEventHistoryStore.KEY_EVENTS)
        assertFalse(store.commit(entry("e1")))
        assertTrue(store.list().entries.isEmpty())

        storage.failPutKeys.remove(AutomationEventHistoryStore.KEY_EVENTS)
        assertTrue(store.commit(entry("e1")))
        assertTrue(store.setCursor(AutomationEventHistoryStore.Cursor(100L, "e1")))
        storage.failRemoveKeys.add(AutomationEventHistoryStore.KEY_CURSOR)
        assertFalse("游标删除失败必须 fail-closed", store.clear())
        assertNotNull(store.getCursor())

        storage.failRemoveKeys.clear()
        storage.failGetKeys.add(AutomationEventHistoryStore.KEY_EVENTS)
        assertTrue("读异常隔离后空列表可正常读", store.list().entries.isEmpty())
        assertTrue(store.clear())
        storage.failGetKeys.clear()
        assertTrue(store.list().entries.isEmpty())
        assertNull(store.getCursor())
    }

    @Test
    fun cursorRejectsInvalidAndMonotonicRollbackAndHandlesEvictedOrOutOfRange() {
        val storage = TestStorage()
        val store = AutomationEventHistoryStore(storage, maxEntries = 3)
        assertFalse(store.setCursor(AutomationEventHistoryStore.Cursor(-1L, "e1")))
        assertFalse(store.setCursor(AutomationEventHistoryStore.Cursor(1L, "   ")))
        assertTrue(store.setCursor(AutomationEventHistoryStore.Cursor(100L, "e2")))
        assertTrue(store.setCursor(AutomationEventHistoryStore.Cursor(100L, "e2")))
        assertFalse(store.setCursor(AutomationEventHistoryStore.Cursor(100L, "e1")))
        assertTrue(store.setCursor(AutomationEventHistoryStore.Cursor(200L, "e3")))
        assertEquals("e3", store.getCursor()?.eventId)

        assertTrue(store.commit(entry("e1", occurredAt = 100L)))
        assertTrue(store.commit(entry("e2", occurredAt = 200L)))
        assertTrue(store.commit(entry("e3", occurredAt = 300L)))
        assertTrue(store.commit(entry("e4", occurredAt = 400L)))
        assertTrue(store.commit(entry("e5", occurredAt = 500L)))
        assertEquals(3, store.list().entries.size)
        val afterEvicted = store.list(
            AutomationEventHistoryStore.Query(
                cursor = AutomationEventHistoryStore.Cursor(100L, "e1"),
            ),
        )
        assertEquals(listOf("e3", "e4", "e5"), afterEvicted.entries.map { it.eventId })
        val afterBeyond = store.list(
            AutomationEventHistoryStore.Query(
                cursor = AutomationEventHistoryStore.Cursor(999L, "zzz"),
            ),
        )
        assertTrue(afterBeyond.entries.isEmpty())
        assertEquals(2, store.list(AutomationEventHistoryStore.Query(limit = 2)).entries.size)
        assertEquals(3, store.list(AutomationEventHistoryStore.Query(limit = -1)).entries.size)
    }

    @Test
    fun nonFiniteFloatsAndNestedObjectsAreSanitizedAndRoundTripped() {
        val storage = TestStorage()
        val store = AutomationEventHistoryStore(storage)
        assertTrue(
            store.commit(
                entry(
                    "e1",
                    payload = mapOf(
                        "nan" to Double.NaN,
                        "inf" to Double.POSITIVE_INFINITY,
                        "ninf" to Float.NEGATIVE_INFINITY,
                        "nested" to mapOf(
                            "a" to 1L,
                            "list" to listOf(mapOf("b" to 2L), listOf(3L)),
                        ),
                    ),
                ),
            ),
        )
        val payload = store.read("e1")?.payload
        assertNotNull(payload)
        assertTrue(payload!!.containsKey("nan"))
        assertNull(payload["nan"])
        assertNull(payload["inf"])
        assertNull(payload["ninf"])
        @Suppress("UNCHECKED_CAST")
        val nested = payload["nested"] as Map<String, Any?>
        assertEquals(1L, nested["a"])
        @Suppress("UNCHECKED_CAST")
        val list = nested["list"] as List<Any?>
        @Suppress("UNCHECKED_CAST")
        val first = list[0] as Map<String, Any?>
        assertEquals(2L, first["b"])
        assertEquals(listOf(3L), list[1])
    }

    @Test
    fun concurrentCommitsSerializeAndSameThreadReentrancyFailsClosed() {
        val storage = TestStorage()
        val store = AutomationEventHistoryStore(storage)
        val threads = 8
        val perThread = 10
        val pool = Executors.newFixedThreadPool(threads)
        val start = CountDownLatch(1)
        val done = CountDownLatch(threads)
        repeat(threads) { t ->
            pool.execute {
                start.await()
                try {
                    repeat(perThread) { i ->
                        assertTrue(
                            store.commit(
                                entry(
                                    "t${t}_e$i",
                                    occurredAt = 1000L + i,
                                    payload = mapOf("thread" to t),
                                ),
                            ),
                        )
                    }
                } finally {
                    done.countDown()
                }
            }
        }
        start.countDown()
        assertTrue(done.await(10, TimeUnit.SECONDS))
        pool.shutdownNow()
        val all = store.list(AutomationEventHistoryStore.Query(limit = 200))
        assertEquals(threads * perThread, all.entries.size)
        assertEquals(threads * perThread, all.entries.map { it.eventId }.toSet().size)

        lateinit var reentrantStore: AutomationEventHistoryStore
        var reentrantCommitResult: Boolean? = null
        var reentrantListCount: Int? = null
        val reentrantStorage = object : AutomationEventHistoryStore.Storage {
            private val values = HashMap<String, String>()
            override fun getString(key: String): String? {
                reentrantListCount = reentrantStore.list().entries.size
                return values[key]
            }

            override fun putString(key: String, value: String): Boolean {
                reentrantCommitResult = reentrantStore.commit(entry("inner"))
                values[key] = value
                return true
            }

            override fun remove(key: String): Boolean {
                values.remove(key)
                return true
            }
        }
        reentrantStore = AutomationEventHistoryStore(reentrantStorage)
        assertTrue(reentrantStore.commit(entry("outer")))
        assertEquals(0, reentrantListCount)
        assertEquals(false, reentrantCommitResult)
        assertEquals(listOf("outer"), reentrantStore.list().entries.map { it.eventId })
    }

    private class FakeContext(private val prefs: SharedPreferences) : ContextWrapper(null) {
        override fun getApplicationContext(): Context = this
        override fun getSharedPreferences(name: String?, mode: Int): SharedPreferences = prefs
    }

    @Test
    fun singletonGetReturnsSameProcessWideInstanceUnderCompanionLock() {
        AutomationEventHistoryStore.resetForTest()
        val prefs = Proxy.newProxyInstance(
            SharedPreferences::class.java.classLoader,
            arrayOf(SharedPreferences::class.java),
        ) { _, method, _ ->
            when (method.name) {
                "toString" -> "FakeSharedPreferences"
                "hashCode" -> System.identityHashCode(method)
                "equals" -> false
                else -> null
            }
        } as SharedPreferences
        val ctx = FakeContext(prefs)
        val first = AutomationEventHistoryStore.get(ctx)
        val second = AutomationEventHistoryStore.get(ctx)
        assertSame(first, second)

        val threads = 8
        val pool = Executors.newFixedThreadPool(threads)
        val start = CountDownLatch(1)
        val done = CountDownLatch(threads)
        val result = AtomicReference<AutomationEventHistoryStore?>()
        repeat(threads) {
            pool.execute {
                start.await()
                try {
                    val instance = AutomationEventHistoryStore.get(ctx)
                    result.compareAndSet(null, instance)
                    assertSame(first, instance)
                } finally {
                    done.countDown()
                }
            }
        }
        start.countDown()
        assertTrue(done.await(10, TimeUnit.SECONDS))
        pool.shutdownNow()
        assertSame(first, result.get())
        AutomationEventHistoryStore.resetForTest()
    }
}
