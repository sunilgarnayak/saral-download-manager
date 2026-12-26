package com.saral.downloadmanager

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class FormatTest {
    @Test
    fun bytesUsesBinaryUnits() {
        assertEquals("0 B", Format.bytes(0))
        assertEquals("1023 B", Format.bytes(1023))
        assertEquals("1.0 KB", Format.bytes(1024))
        assertEquals("1.5 KB", Format.bytes(1536))
        assertEquals("1.0 MB", Format.bytes(1024L * 1024))
        assertEquals("—", Format.bytes(-1))
    }

    @Test
    fun speedIsEmptyWhenIdle() {
        assertEquals("", Format.speed(0))
        assertEquals("2.0 KB/s", Format.speed(2048))
    }

    @Test
    fun etaFormatsMinutesAndHours() {
        assertEquals("0:00", Format.eta(0, 100))
        assertEquals("0:59", Format.eta(59, 1))
        assertEquals("1:00", Format.eta(60, 1))
        assertEquals("1 h 01 min", Format.eta(3661, 1))
        assertEquals("", Format.eta(100, 0))
        assertEquals("", Format.eta(-5, 10))
    }

    @Test
    fun percentClampsAndHandlesUnknownTotal() {
        assertEquals(50, Format.percent(50, 100))
        assertEquals(0, Format.percent(10, 0))
        assertEquals(100, Format.percent(150, 100))
        assertEquals(0, Format.percent(-4, 100))
    }

    @Test
    fun normalizeUrlAcceptsHttpAndHttpsOnly() {
        assertEquals("https://example.com/file.zip", Format.normalizeUrl("example.com/file.zip"))
        assertEquals("http://example.com/a", Format.normalizeUrl("  http://example.com/a  "))
        assertNull(Format.normalizeUrl(""))
        assertNull(Format.normalizeUrl("ftp://example.com/a"))
        assertNull(Format.normalizeUrl("magnet:?xt=urn:btih:abc"))
        assertNull(Format.normalizeUrl("mailto:someone@example.com"))
        assertNull(Format.normalizeUrl("file:///etc/passwd"))
        assertEquals("https://example.com:8080/a.bin", Format.normalizeUrl("example.com:8080/a.bin"))
        assertEquals("https://192.168.1.5:8080/a.bin", Format.normalizeUrl("192.168.1.5:8080/a.bin"))
        assertNull(Format.normalizeUrl("https://"))
        assertNull(Format.normalizeUrl("https://exa mple.com/a"))
    }

    @Test
    fun extractUrlFindsLinkInSharedText() {
        assertEquals("https://example.com/a.zip", Format.extractUrl("Look at this: https://example.com/a.zip. Nice"))
        assertEquals("https://example.com/a?b=1", Format.extractUrl("(https://example.com/a?b=1)"))
        assertNull(Format.extractUrl("no links here"))
        assertNull(Format.extractUrl(null))
    }

    @Test
    fun sanitizeFileNameStripsPathsAndIllegalChars() {
        assertEquals("evil.exe", Format.sanitizeFileName("../evil.exe"))
        assertEquals("a_b_c_.txt", Format.sanitizeFileName("a:b*c?.txt"))
        assertEquals("download", Format.sanitizeFileName(""))
        assertEquals("download", Format.sanitizeFileName(".."))
        assertEquals("download", Format.sanitizeFileName("."))
        assertEquals("report.pdf", Format.sanitizeFileName("report.pdf..."))
    }

    @Test
    fun sanitizeFileNameKeepsExtensionWhenTruncating() {
        val long = "a".repeat(300) + ".zip"
        val out = Format.sanitizeFileName(long)
        assertTrue(out.length <= 120)
        assertTrue(out.endsWith(".zip"))
        assertEquals(120, out.length)
    }

    @Test
    fun fileNameFromUrlAndDisposition() {
        assertEquals("report final.pdf", Format.fileNameFrom("https://example.com/files/report%20final.pdf?token=1"))
        assertEquals("download", Format.fileNameFrom("https://example.com/"))
        assertEquals("name.bin", Format.fileNameFrom("https://example.com/x", "attachment; filename=\"name.bin\""))
        assertEquals("plain.txt", Format.fileNameFrom("https://example.com/x", "attachment; filename=plain.txt"))
        assertEquals("näme.txt", Format.fileNameFrom("https://example.com/x", "attachment; filename*=UTF-8''n%C3%A4me.txt"))
        assertEquals("fallback.zip", Format.fileNameFrom("https://example.com/fallback.zip", "inline"))
    }
}
