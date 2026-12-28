package com.logiconsole.xpcarinfo.net.apk

import org.junit.Assert.assertEquals
import org.junit.Test

class InstalledAppsScannerTest {

    @Test
    fun iconMaxSizeIsClampedToNinetySixPixels() {
        assertEquals(96, InstalledAppsScanner.effectiveIconMaxSize(256))
        assertEquals(96, InstalledAppsScanner.effectiveIconMaxSize(96))
        assertEquals(64, InstalledAppsScanner.effectiveIconMaxSize(64))
        assertEquals(96, InstalledAppsScanner.effectiveIconMaxSize(0))
        assertEquals(96, InstalledAppsScanner.effectiveIconMaxSize(-10))
    }
}
