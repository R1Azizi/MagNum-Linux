package com.green.magnum.provider

import android.content.Context
import android.util.AtomicFile
import app.tauri.plugin.JSObject
import org.json.JSONArray
import org.json.JSONObject
import java.io.File

// All calls are serialized on the process-wide journal worker, separately from SAF.
internal class RunJournal(context: Context) {
    private val directory = File(context.noBackupFilesDir, "android-run-journal-v1")

    private fun entries(): List<File> {
        if (!directory.exists()) check(directory.mkdirs()) { "Could not open the Android run journal." }
        return checkNotNull(directory.listFiles()) { "Could not read the Android run journal." }
            .map { it.name.removeSuffix(".bak").removeSuffix(".new") }.distinct()
            .filter { id.matches(it) }.map { File(directory, it) }
    }

    private fun read(file: File): JSONObject? = try {
        JSONObject(AtomicFile(file).readFully().toString(Charsets.UTF_8)).also {
            require(it.getString("runId") == file.name && it.getInt("version") == 1 &&
                it.getInt("revision") > 0) { "Invalid Android run checkpoint." }
        }
    } catch (_: java.io.FileNotFoundException) {
        null
    }

    fun perform(args: JSONObject): JSObject {
        val files = entries()
        val action = args.getString("action")
        if (action == "list") {
            val after = args.optString("after")
            val page = files.filter { it.name > after }.sortedBy { it.name }.take(2)
            val first = page.firstOrNull()
            val record = first?.let { runCatching { read(it) } }
            return JSObject().put("records", JSONArray(listOfNotNull(record?.getOrNull())))
                .put("next", if (page.size > 1) first?.name else null)
                .put("unreadable", if (record?.isFailure == true) first?.name else null)
        }
        val runId = args.getString("runId")
        require(id.matches(runId)) { "Invalid Android journal run." }
        val file = File(directory, runId)
        val old = read(file)
        val revision = old?.getInt("revision") ?: 0
        check(revision == args.getInt("previousRevision")) { "Android journal revision changed." }
        val atomic = AtomicFile(file)
        when (action) {
            "put" -> {
                val record = args.getJSONObject("record")
                require(record.getInt("version") == 1 && record.getString("runId") == runId &&
                    record.getInt("revision") == revision + 1) { "Invalid Android journal transition." }
                check(old != null || files.size < 64) { "Android run journal is full. Free space for chat history and reopen MagNum." }
                val data = record.toString().toByteArray(Charsets.UTF_8)
                require(data.size <= 512 * 1024) { "Android run checkpoint exceeds its storage budget." }
                val stream = atomic.startWrite()
                try {
                    stream.write(data)
                    stream.fd.sync()
                    atomic.finishWrite(stream)
                } catch (failure: Exception) {
                    atomic.failWrite(stream)
                    throw failure
                }
                // AtomicFile may report rename failures through Android logging alone.
                check(read(file)?.getInt("revision") == revision + 1) { "Could not confirm the Android run checkpoint." }
            }
            "remove" -> {
                atomic.delete()
                check(read(file) == null) { "Could not clear the Android run checkpoint." }
            }
            else -> error("Unknown Android journal operation.")
        }
        return JSObject()
    }

    companion object {
        private val id = Regex("[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}")
    }
}
