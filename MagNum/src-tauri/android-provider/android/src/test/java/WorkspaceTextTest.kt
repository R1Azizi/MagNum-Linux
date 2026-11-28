package com.green.magnum.provider

import org.junit.Assert.*
import org.junit.Test
import java.io.IOException
import java.io.InputStream

class WorkspaceTextTest {
    private class ForwardOnly(private val data: ByteArray, private val maxChunk: Int = 8192) : InputStream() {
        var position = 0
            private set
        override fun skip(n: Long): Long = error("seeking is unavailable")
        override fun available(): Int = error("file size is unavailable")
        override fun read(): Int = error("use bulk reads")
        override fun read(target: ByteArray, offset: Int, length: Int): Int {
            if (position == data.size) return -1
            val size = minOf(data.size - position, maxChunk, length)
            data.copyInto(target, offset, position, position + size)
            position += size
            return size
        }
    }

    @Test
    fun readsFirstAndLateRangesOnForwardOnlySource() {
        for (size in listOf(256 * 1024 - 1, 256 * 1024, 256 * 1024 + 1)) {
            val fixture = ("first\n" + "x".repeat(size - 6)).toByteArray()
            val first = readWindow(WorkspaceText(ForwardOnly(fixture), windowScanBytes), 1, 1, 0, windowMaxBytes)
            assertEquals("first\n", first.text)
            assertEquals("range", first.stop)
            assertEquals(2, first.nextLine)
            assertEquals(8192, first.scannedBytes)
        }
        val middle = ("x".repeat(1022) + "\r\n").repeat(3500)
        val fixture = ("first\r\n" + middle + "late𐐷\r\nlast").toByteArray()
        val source = ForwardOnly(fixture)
        val late = readWindow(WorkspaceText(source, windowScanBytes), 3502, 3503, 0, windowMaxBytes)
        assertEquals("late𐐷\nlast", late.text)
        assertEquals("eof", late.stop)
        assertNull(late.nextLine)
        assertEquals(fixture.size, late.scannedBytes)
        assertEquals(late.scannedBytes, source.position)
    }

    @Test
    fun decodesAcrossBufferBoundariesAndNormalizesOnlyCrLf() {
        val crLf = "x".repeat(8191) + "\r\n"
        val unicode = "y".repeat(8190) + "𐐷"
        for (source in listOf(ForwardOnly((crLf + unicode + "\rZ").toByteArray(), 8192),
            ForwardOnly((crLf + unicode + "\rZ").toByteArray(), 1))) {
            // CR and the supplementary character are split across physical buffers.
            val result = readWindow(WorkspaceText(source, windowScanBytes), 2, 2, 0, windowMaxBytes)
            assertEquals(unicode + "\rZ", result.text)
            assertEquals("eof", result.stop)
        }
    }

    @Test
    fun paginatesHugeLineWithoutGapsAndBudgetsEscapedUnicode() {
        val fixture = "𐐷\u0001/\"\\é".repeat(30_000) + "\r\nlast"
        val data = fixture.toByteArray()
        val restored = StringBuilder()
        var line = 1
        var column = 0
        do {
            val page = readWindow(WorkspaceText(ForwardOnly(data), windowScanBytes), line, 2, column, windowMaxBytes)
            assertTrue(page.text.toByteArray().size <= windowMaxBytes)
            assertTrue(jsonContentBytes(page.text) <= windowMaxBytes)
            restored.append(page.text)
            if (page.stop == "eof") break
            assertEquals("outputLimit", page.stop)
            assertTrue(page.nextLine!! > line || page.nextColumn!! > column)
            line = page.nextLine
            column = page.nextColumn!!
        } while (true)
        assertEquals(fixture.replace("\r\n", "\n"), restored.toString())
    }

    @Test
    fun distinguishesEofFromScanLimitAndRejectsInvalidCoordinates() {
        val far = ForwardOnly(ByteArray(windowScanBytes + 1) { 'x'.code.toByte() })
        val page = readWindow(WorkspaceText(far, windowScanBytes), 2, 2, 0, windowMaxBytes)
        assertEquals("scanLimit", page.stop)
        assertEquals("", page.text)
        assertNull(page.nextLine)
        assertEquals(windowScanBytes, far.position)

        for (text in listOf("x𐐷", "x\r\n")) {
            val bytes = text.toByteArray()
            val part = readWindow(WorkspaceText(ForwardOnly(bytes), 2), 1, 1, 0, 10)
            assertEquals("x", part.text)
            assertEquals("scanLimit", part.stop)
        }

        val data = "𐐷\n".toByteArray()
        val eof = readWindow(WorkspaceText(ForwardOnly(data), windowScanBytes), 2, 2, 0, 10)
        assertEquals("", eof.text)
        assertEquals("eof", eof.stop)
        for (column in listOf(1, 5)) {
            assertThrows(IllegalStateException::class.java) {
                readWindow(WorkspaceText(ForwardOnly(data), windowScanBytes), 1, 1, column, 10)
            }
        }
        assertThrows(IllegalArgumentException::class.java) {
            readWindow(WorkspaceText(ForwardOnly(data), windowScanBytes), 0, 1, 0, 10)
        }
    }

    @Test
    fun rejectsMalformedUtf8AndNulInSkippedPrefix() {
        for (invalid in listOf(
            byteArrayOf(0, 10),
            byteArrayOf(0xc0.toByte(), 0xaf.toByte()),
            byteArrayOf(0xed.toByte(), 0xa0.toByte(), 0x80.toByte()),
            byteArrayOf(0xf4.toByte(), 0x90.toByte(), 0x80.toByte(), 0x80.toByte()),
            byteArrayOf(0xf0.toByte(), 0x9f.toByte())
        )) {
            assertThrows(InvalidWorkspaceText::class.java) {
                readWindow(WorkspaceText(ForwardOnly(invalid, 1), windowScanBytes), 2, 2, 0, 10)
            }
        }
    }

    @Test
    fun searchFindsLateAndSplitMatchesAndReportsSkippedFiles() {
        val query = WorkspaceQuery("needle𐐷")
        val report = WorkspaceSearchReport()
        report.scan("binary", query) { ForwardOnly("needle𐐷\n".toByteArray() + byteArrayOf(0)) }
        report.scan("error", query) { throw IOException("Provider read failed") }
        val huge = ("x".repeat(3 * 1024 * 1024 + 8190) + "needle𐐷\r\n").toByteArray()
        report.scan("huge", query) { ForwardOnly(huge) }
        assertEquals(listOf(SearchMatch("huge", 1, "needle𐐷", true)), report.matches)
        assertEquals(3, report.attemptedFiles)
        assertEquals(1, report.completeFiles)
        assertEquals(2, report.skippedFiles)
        assertEquals(listOf("invalidText", "readError"), report.issues.map { it.reason })
        assertTrue(report.truncated)
    }

    @Test
    fun searchKeepsValidatedPartialHitsAndDiscardsHitsOnReadFailure() {
        val report = WorkspaceSearchReport()
        val query = WorkspaceQuery("needle")
        report.scan("broken", query) {
            object : InputStream() {
                private var delivered = false
                override fun read(): Int = error("use bulk reads")
                override fun read(target: ByteArray, offset: Int, length: Int): Int {
                    if (delivered) throw IOException("Provider closed the pipe")
                    delivered = true
                    val first = "needle\r\n".toByteArray()
                    first.copyInto(target, offset)
                    return first.size
                }
            }
        }
        val oversized = ("needle" + "x".repeat(4 * 1024 * 1024)).toByteArray()
        report.scan("partial", query) { ForwardOnly(oversized) }
        assertEquals(listOf(SearchMatch("partial", 1, "needle" + "x".repeat(294), true)), report.matches)
        assertEquals(4 * 1024 * 1024 + 8, report.scannedBytes)
        assertEquals(1, report.partialFiles)
        assertEquals(1, report.skippedFiles)
        assertEquals(listOf("readError", "scanLimit"), report.issues.map { it.reason })
    }

    @Test
    fun searchAccountsForByteFileAndResultLimits() {
        val report = WorkspaceSearchReport()
        val query = WorkspaceQuery("needle")
        val huge = ByteArray(4 * 1024 * 1024 + 1) { 'x'.code.toByte() }
        repeat(4) { report.scan(it.toString(), query) { ForwardOnly(huge) } }
        report.scan("over budget", query) { throw AssertionError("Unexpected provider open") }
        assertEquals(16 * 1024 * 1024, report.scannedBytes)
        assertEquals(4, report.partialFiles)
        assertEquals(4, report.attemptedFiles)
        assertEquals(setOf("bytes", "fileBytes"), report.limits)
        assertTrue(report.truncated)

        val errors = WorkspaceSearchReport()
        repeat(128) { errors.scan(it.toString(), query) { throw IOException() } }
        errors.scan("over budget", query) { throw AssertionError("Unexpected provider open") }
        assertEquals(128, errors.skippedFiles)
        assertEquals(8, errors.issues.size)
        assertEquals(setOf("files"), errors.limits)

        val many = WorkspaceSearchReport()
        many.scan("many", query) { ForwardOnly("needle\n".repeat(100).toByteArray()) }
        assertEquals(40, many.matches.size)
        assertEquals(setOf("results"), many.limits)

        val oversized = WorkspaceSearchReport()
        oversized.scan("\u0001".repeat(workspacePathBytes), query) { ForwardOnly("needle\n".repeat(3).toByteArray()) }
        assertEquals(1, oversized.matches.size)
        assertEquals(setOf("results"), oversized.limits)
    }

    @Test
    fun pathRulesRejectOutsideAndInvalidComponents() {
        assertEquals(listOf("src", "file"), workspaceParts("./src//file"))
        for (path in listOf("", "/abs", "a/../b", "a\\b", "a\u0000b", "a/".repeat(65))) {
            assertThrows(IllegalStateException::class.java) { workspaceParts(path) }
        }
    }
}
