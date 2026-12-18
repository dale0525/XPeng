package com.logiconsole.xpcarinfo.widgets

import com.logiconsole.xpcarinfo.R
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * 组件键位规整规则必须与 TS 侧 `parseQuickCommands` 一致，并额外过滤 App-only 项。
 *
 * 不一致的后果不是崩溃，而是组件上显示的键位与点下去的动作错位——用户在组件上点
 * 「闪灯」，实际发出去的是别的指令。所以这些用例与 `scripts/quick-commands.test.mts`
 * 逐条对应；`remoteStart` 只能在主 App 走确认抽屉，组件侧不展示也不接受。
 */
class WidgetShortcutsTest {
    private val defaults = listOf("doorLock", "acOn", "tailgateOpen", "flash")

    @Test
    fun fallsBackToTheFourDesignedShortcutsWhenNothingIsStored() {
        assertEquals(defaults, WidgetShortcuts.normalize(emptyList()))
    }

    @Test
    fun keepsStoredOrderAndCapsAtFour() {
        val saved = listOf("flash", "notAnId", "windowClose", "acOn", "tempPark", "shadeOpen")
        assertEquals(
            listOf("flash", "windowClose", "acOn", "tempPark"),
            WidgetShortcuts.normalize(saved),
        )
    }

    @Test
    fun dropsRemovedIdsAndFillsTheEmptySlotWithARealDefault() {
        val saved = listOf("doorLock", "remoteUnlock", "acOn", "flash")
        assertEquals(
            listOf("doorLock", "acOn", "flash", "tailgateOpen"),
            WidgetShortcuts.normalize(saved),
        )
    }

    @Test
    fun neverReturnsDuplicateOrEmptySlots() {
        val saved = listOf("flash", "flash", "remoteUnlock", "acOn")
        assertEquals(listOf("flash", "acOn", "doorLock", "tailgateOpen"), WidgetShortcuts.normalize(saved))
    }

    @Test
    fun doorLockBusyTextOnlyNamesADirectionWhenTheStateIsKnown() {
        // 已锁 → 正在解锁；已解锁 → 正在锁车；未知（-1 或任何非 0/1 值）→ 中性「执行中…」。
        assertEquals(R.string.widget_label_unlocking, WidgetShortcuts.busyLabelResFor("doorLock", 1))
        assertEquals(R.string.widget_label_locking, WidgetShortcuts.busyLabelResFor("doorLock", 0))
        for (unknown in listOf(WidgetSnapshot.UNKNOWN, 2, -7)) {
            assertEquals(
                R.string.widget_label_pending,
                WidgetShortcuts.busyLabelResFor("doorLock", unknown),
            )
        }
        // 其余指令不区分方向。
        assertEquals(R.string.widget_label_pending, WidgetShortcuts.busyLabelResFor("flash", 1))
    }

    @Test
    fun filtersAppOnlyRemoteStartAndFillsTheSlotWithADefault() {
        val saved = listOf("doorLock", "remoteStart", "acOn", "flash")
        assertEquals(
            listOf("doorLock", "acOn", "flash", "tailgateOpen"),
            WidgetShortcuts.normalize(saved),
        )
    }

    @Test
    fun remoteStartOnlyConfigFallsBackToTheFourDefaults() {
        assertEquals(defaults, WidgetShortcuts.normalize(listOf("remoteStart")))
        assertEquals(defaults, WidgetShortcuts.normalize(listOf("remoteStart", "remoteStart")))
    }

    @Test
    fun historicalConfigWithoutRemoteStartIsUnchanged() {
        val saved = listOf("flash", "acOn", "doorLock", "tailgateOpen")
        assertEquals(saved, WidgetShortcuts.normalize(saved))
    }

    @Test
    fun supportsAllSixteenQuickCommands() {
        val all = listOf(
            "doorLock", "acOn", "tailgateOpen", "flash", "tempPark", "windowVent", "windowClose",
            "shadeOpen", "shadeClose", "horn", "quickCool", "quickWarm", "highTempSterilize",
            "sentinelOn", "defrostFront", "defrostRear",
        )
        assertEquals(16, all.size)
        for (id in all) {
            // 每一项都必须被认作已知 id（未知 id 会被替换成默认项，那样这个断言会失败）。
            assertTrue(id, WidgetShortcuts.isKnown(id))
            assertEquals(listOf(id), WidgetShortcuts.normalize(listOf(id)).take(1))
        }
        assertFalse(WidgetShortcuts.isKnown("remoteStart"))
        assertTrue(WidgetShortcuts.APP_ONLY_IDS.contains("remoteStart"))
    }

    @Test
    fun defrostCommandsAreKnownAndNormalizeToThemselves() {
        assertTrue(WidgetShortcuts.isKnown("defrostFront"))
        assertTrue(WidgetShortcuts.isKnown("defrostRear"))
        assertEquals(
            listOf("defrostFront", "defrostRear", "doorLock", "acOn"),
            WidgetShortcuts.normalize(listOf("defrostFront", "defrostRear", "doorLock", "acOn")),
        )
    }

    @Test
    fun defrostCommandsUseDedicatedIconsInsteadOfReusingAcAndWindowVent() {
        assertEquals(R.drawable.ic_widget_defrost_front, WidgetShortcuts.iconResFor("defrostFront"))
        assertEquals(R.drawable.ic_widget_defrost_rear, WidgetShortcuts.iconResFor("defrostRear"))
        // 独立矢量：不能再复用 ac / window_vent 图标（否则组件上两格同形）。
        assertTrue(WidgetShortcuts.iconResFor("defrostFront") != WidgetShortcuts.iconResFor("acOn"))
        assertTrue(WidgetShortcuts.iconResFor("defrostRear") != WidgetShortcuts.iconResFor("windowVent"))
        assertTrue(WidgetShortcuts.iconResFor("defrostFront") != WidgetShortcuts.iconResFor("defrostRear"))
        assertEquals(null, WidgetShortcuts.iconResFor("notAnId"))
    }

    @Test
    fun allPrefersWidgetQuickCommandsKeyOverLegacy() {
        // 组件专用池存在时优先用它（已过滤 App-only/不支持并补齐）。
        assertEquals(
            "[\"defrostFront\",\"acOn\",\"flash\",\"horn\"]",
            WidgetShortcuts.selectQuickCommandRaw(
                "[\"defrostFront\",\"acOn\",\"flash\",\"horn\"]",
                "[\"doorLock\",\"tailgateOpen\",\"flash\",\"acOn\"]",
            ),
        )
        // 组件专用池缺失/空白时回退旧键。
        assertEquals(
            "[\"doorLock\",\"tailgateOpen\"]",
            WidgetShortcuts.selectQuickCommandRaw(null, "[\"doorLock\",\"tailgateOpen\"]"),
        )
        assertEquals(
            "[\"doorLock\"]",
            WidgetShortcuts.selectQuickCommandRaw("   ", "[\"doorLock\"]"),
        )
        assertEquals(null, WidgetShortcuts.selectQuickCommandRaw(null, null))
    }
}
