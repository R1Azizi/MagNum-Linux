package com.green.magnum.provider

import java.io.InputStream

// Keep the public window limits in sync with magnum-fs/src/text_window.rs.
internal const val windowScanBytes = 8 * 1024 * 1024
internal const val windowMaxBytes = 10_000
internal const val windowMaxLines = 500

internal fun utf8Width(value: Int): Int = when {
    value <= 0x7f -> 1
    value <= 0x7ff -> 2
    value <= 0xffff -> 3
    else -> 4
}

private fun jsonWidth(value: Int): Int = when (value) {
    8, 9, 10, 12, 13, 34, 47, 92 -> 2
    in 0..31, 0x2028, 0x2029 -> 6
    else -> utf8Width(value)
}

internal fun jsonContentBytes(text: String): Int {
    var bytes = 0
    var offset = 0
    while (offset < text.length) {
        val value = text.codePointAt(offset)
        bytes += jsonWidth(value)
        offset += Character.charCount(value)
    }
    return bytes
}

internal class InvalidWorkspaceText(message: String) : IllegalArgumentException(message)

// Read ahead by at most one fixed buffer. Decode only the prefix the operation
// examines, including skipped lines. A scalar cut by the scan limit stays pending.
internal class WorkspaceText(private val input: InputStream, private val limit: Int) {
    private val buffer = ByteArray(8192)
    private var index = 0
    private var size = 0
    var bytesRead = 0
        private set
    var eof = false
        private set

    private fun peek(): Int {
        if (index == size) {
            if (eof || bytesRead == limit) return -1
            val count = input.read(buffer, 0, minOf(buffer.size, limit - bytesRead))
            if (count == -1) {
                eof = true
                return -1
            }
            check(count > 0) { "Android's document stream made no progress." }
            bytesRead += count
            size = count
            index = 0
        }
        return buffer[index].toInt() and 0xff
    }

    private fun take(): Int = peek().also { if (it >= 0) index++ }

    fun next(): Int {
        val first = take()
        if (first < 0) return -1
        if (first == 0) throw InvalidWorkspaceText("The file contains a NUL byte.")
        if (first == 13) {
            val following = peek()
            if (following == 10) {
                index++
                return 10
            }
            return if (following < 0 && !eof) -1 else first
        }
        if (first < 0x80) return first
        val width = when (first) {
            in 0xc2..0xdf -> 2
            in 0xe0..0xef -> 3
            in 0xf0..0xf4 -> 4
            else -> invalidUtf8()
        }
        var value = first and (0x7f shr width)
        for (i in 1 until width) {
            val byte = take()
            if (byte < 0 && !eof) return -1
            if (byte !in 0x80..0xbf) invalidUtf8()
            if (i == 1 && ((first == 0xe0 && byte < 0xa0) || (first == 0xed && byte > 0x9f) ||
                    (first == 0xf0 && byte < 0x90) || (first == 0xf4 && byte > 0x8f))) invalidUtf8()
            value = (value shl 6) or (byte and 0x3f)
        }
        return value
    }

    private fun invalidUtf8(): Nothing = throw InvalidWorkspaceText("The file is not valid UTF-8.")
}

internal data class TextWindow(
    val text: String,
    val stop: String,
    val nextLine: Int? = null,
    val nextColumn: Int? = null,
    val scannedBytes: Int,
)

internal fun readWindow(
    source: WorkspaceText, startLine: Int, endLine: Int, startColumn: Int, outputBytes: Int
): TextWindow {
    require(startLine in 1..windowScanBytes + 1 && endLine in startLine..windowScanBytes + 1)
    require(startColumn in 0..windowScanBytes && outputBytes in 6..windowMaxBytes)
    var line = 1
    var column = 0
    var remaining = outputBytes
    val text = StringBuilder()
    fun finish(stop: String, resume: Boolean = false) = TextWindow(
        text.toString(), stop, line.takeIf { resume }, column.takeIf { resume }, source.bytesRead
    )
    while (true) {
        val value = source.next()
        if (value < 0) {
            if (source.eof && startColumn != 0 && (line < startLine || (line == startLine && column < startColumn))) {
                error("start_column is past the end of its line.")
            }
            return finish(if (source.eof) "eof" else "scanLimit")
        }
        val width = utf8Width(value)
        if (line == startLine && column < startColumn) {
            check(value != 10 && column + width <= startColumn) {
                "start_column must be a UTF-8 byte boundary within its line."
            }
        } else if (line >= startLine) {
            if (line > endLine) return finish("range", true)
            val cost = jsonWidth(value)
            if (line - startLine == windowMaxLines || cost > remaining) return finish("outputLimit", true)
            text.appendCodePoint(value)
            remaining -= cost
        }
        if (value == 10) {
            line++
            column = 0
        } else {
            column += width
        }
    }
}

// A streaming literal matcher. Prefix fallback keeps work linear even on a
// huge single line and matches can span any number of stream buffers.
internal class WorkspaceQuery(query: String) {
    private val pattern = query.codePoints().toArray()
    private val fallback = IntArray(pattern.size)
    private val literal = query

    init {
        require(pattern.isNotEmpty())
        var matched = 0
        for (i in 1 until pattern.size) {
            matched = advance(matched, pattern[i])
            fallback[i] = matched
        }
    }

    private fun advance(previous: Int, value: Int): Int {
        var matched = previous
        while (matched > 0 && pattern[matched] != value) matched = fallback[matched - 1]
        return if (pattern[matched] == value) matched + 1 else matched
    }

    // Return false when the caller stops accepting matches.
    fun scan(source: WorkspaceText, result: (line: Int, text: String, textClipped: Boolean) -> Boolean): Boolean {
        var line = 1
        var matched = 0
        var prefixBytes = 0
        var clipped = false
        val prefix = StringBuilder()
        while (true) {
            val value = source.next()
            if (value < 0 || value == 10) {
                if (matched == pattern.size) {
                    val snippet = prefix.toString()
                    val excerpt = if (snippet.contains(literal)) snippet else literal
                    if (!result(line, excerpt, clipped || !source.eof && value < 0)) return false
                }
                if (value < 0) return true
                line++
                matched = 0
                prefixBytes = 0
                clipped = false
                prefix.setLength(0)
            } else {
                if (matched < pattern.size) matched = advance(matched, value)
                val width = utf8Width(value)
                if (!clipped && prefixBytes + width <= 300) {
                    prefix.appendCodePoint(value)
                    prefixBytes += width
                } else {
                    clipped = true
                }
            }
        }
    }
}
