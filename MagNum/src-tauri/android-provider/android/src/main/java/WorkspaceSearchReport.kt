package com.green.magnum.provider

import java.io.InputStream

internal const val searchDirectories = 128
internal const val searchRows = 1200
internal const val searchDepth = 16
private const val searchBytes = 16 * 1024 * 1024
private const val searchFileBytes = 4 * 1024 * 1024
private const val searchFiles = 128
private const val searchMatches = 40
private const val searchResultBytes = 48 * 1024

internal data class SearchMatch(val file: String, val line: Int, val text: String, val textClipped: Boolean)
internal data class SearchIssue(val file: String, val reason: String)

internal class WorkspaceSearchReport {
    private var resultBytes = 0
    private val found = mutableListOf<SearchMatch>()
    private val samples = mutableListOf<SearchIssue>()
    val matches: List<SearchMatch> get() = found
    val issues: List<SearchIssue> get() = samples
    var scannedBytes = 0
        private set
    var attemptedFiles = 0
        private set
    var completeFiles = 0
        private set
    var skippedFiles = 0
        private set
    var partialFiles = 0
        private set
    var directoryErrors = 0
        private set
    var skippedEntries = 0
        private set
    var directories = 0
    val limits = linkedSetOf<String>()
    var stopped = false
        private set
    val truncated: Boolean
        get() = limits.isNotEmpty() || skippedFiles + partialFiles + skippedEntries + directoryErrors > 0

    fun directoryError(path: String) {
        directoryErrors++
        sample(path, "listError")
    }

    fun skipEntry(path: String, reason: String, count: Int = 1) {
        skippedEntries += count
        sample(path, reason)
    }

    fun skipFile(path: String, reason: String) {
        skippedFiles++
        sample(path, reason)
    }

    private fun sample(path: String, reason: String) {
        if (samples.size < 8 && reserve(path, reason)) samples.add(SearchIssue(path, reason))
    }

    // Includes quotes, keys, commas and the largest supported line number.
    private fun reserve(path: String, text: String): Boolean {
        val size = 96 + jsonContentBytes(path) + jsonContentBytes(text)
        if (resultBytes + size > searchResultBytes) return false
        resultBytes += size
        return true
    }

    fun scan(path: String, query: WorkspaceQuery, open: () -> InputStream) {
        if (attemptedFiles == searchFiles || scannedBytes == searchBytes) {
            limits.add(if (attemptedFiles == searchFiles) "files" else "bytes")
            stopped = true
            return
        }
        attemptedFiles++
        val hits = ArrayList<SearchMatch>()
        val (eof, scannedAll) = try {
            open().use {
                val source = WorkspaceText(it, minOf(searchFileBytes, searchBytes - scannedBytes))
                try {
                    val scannedAll = query.scan(source) { line, text, clipped ->
                        hits.add(SearchMatch(path, line, text, clipped))
                        hits.size + found.size < searchMatches
                    }
                    source.eof to scannedAll
                } finally {
                    scannedBytes += source.bytesRead
                }
            }
        } catch (_: InvalidWorkspaceText) {
            skipFile(path, "invalidText")
            return
        } catch (_: Exception) {
            skipFile(path, "readError")
            return
        }
        if (eof) {
            completeFiles++
        } else {
            partialFiles++
            sample(path, if (!scannedAll) "resultLimit" else "scanLimit")
            if (scannedAll) limits.add(if (scannedBytes == searchBytes) "bytes" else "fileBytes")
        }
        for (hit in hits) {
            if (!reserve(hit.file, hit.text)) {
                limits.add("results")
                stopped = true
                return
            }
            found.add(hit)
        }
        if (!scannedAll) {
            limits.add("results")
            stopped = true
        }
    }
}
