package com.green.magnum.provider

import android.content.Context
import android.database.sqlite.SQLiteDatabase
import android.database.sqlite.SQLiteDatabaseCorruptException
import android.util.Base64
import app.tauri.plugin.JSObject
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.io.FileOutputStream

// Called on a process-wide worker. The sealed input survives a failed SQLite commit.
internal class ChatHistory(context: Context) {
    private val directory = File(context.noBackupFilesDir, "android-history")
    private val db by lazy {
        check(directory.isDirectory || directory.mkdirs()) { "Could not open Android history." }
        SQLiteDatabase.openDatabase(File(directory, "history.sqlite").path, null,
            SQLiteDatabase.CREATE_IF_NECESSARY) { throw SQLiteDatabaseCorruptException("Android history is unreadable.") }
            .also { database ->
                database.rawQuery("PRAGMA journal_mode=DELETE", null).use { it.moveToFirst() }
                database.execSQL("PRAGMA synchronous=FULL")
                check(database.version in 0..1) { "This app cannot read the Android history version." }
                if (database.version == 0) database.transaction {
                    database.execSQL("""CREATE TABLE IF NOT EXISTS records (
                        kind TEXT NOT NULL, scope TEXT NOT NULL, key TEXT NOT NULL,
                        ordinal INTEGER NOT NULL, payload BLOB NOT NULL,
                        PRIMARY KEY(kind, scope, key))""")
                    database.execSQL("CREATE INDEX IF NOT EXISTS record_order ON records(kind,scope,ordinal,key)")
                    database.version = 1
                }
            }
    }

    private fun <T> SQLiteDatabase.transaction(block: () -> T): T {
        beginTransaction()
        try {
            val result = block()
            setTransactionSuccessful()
            return result
        } finally {
            endTransaction()
        }
    }

    private fun write(row: JSONObject) {
        val kind = row.getString("kind")
        val scope = row.getString("scope")
        val key = row.getString("key")
        require(kind in kinds && key.isNotEmpty())
        val ordinal = if (row.has("order")) row.getLong("order") else db.rawQuery(
            """SELECT COALESCE((SELECT ordinal FROM records WHERE kind=? AND scope=? AND key=?),
                (SELECT MAX(ordinal)+1 FROM records WHERE kind=? AND scope=?), 1)""",
            arrayOf(kind, scope, key, kind, scope)
        ).use { it.moveToFirst(); it.getLong(0) }
        val payload = row.getString("json")
        JSONObject(payload)
        db.execSQL("INSERT OR REPLACE INTO records VALUES(?,?,?,?,?)",
            arrayOf(kind, scope, key, ordinal, payload.toByteArray(Charsets.UTF_8)))
    }

    private fun page(args: JSONObject): JSObject {
        val kind = args.getString("kind")
        val scope = args.getString("scope")
        require(kind in kinds)
        val before = args.optJSONArray("before")
        val bindings = mutableListOf(kind, scope)
        val filter = if (before == null) "" else {
            val ordinal = before.getLong(0).toString()
            bindings.addAll(listOf(ordinal, ordinal, before.getString(1)))
            " AND (ordinal < ? OR (ordinal = ? AND key < ?))"
        }
        val rows = JSONArray()
        var bytes = 2
        var more = false
        db.rawQuery("""SELECT key,ordinal,length(payload),
            CASE WHEN length(payload) <= $inlineBytes THEN CAST(payload AS TEXT) ELSE NULL END
            FROM records WHERE kind=? AND scope=?$filter ORDER BY ordinal DESC,key DESC LIMIT ${recordLimit + 1}""",
            bindings.toTypedArray()).use { cursor ->
            while (cursor.moveToNext()) {
                val row = JSONObject().put("key", cursor.getString(0)).put("order", cursor.getLong(1))
                    .put("size", cursor.getLong(2))
                if (!cursor.isNull(3)) row.put("json", cursor.getString(3))
                val size = row.toString().toByteArray(Charsets.UTF_8).size + 1
                if (rows.length() == recordLimit || bytes + size > pageBytes ||
                    (rows.length() > 0 && !row.has("json"))) {
                    more = true
                    break
                }
                rows.put(row)
                bytes += size
                // The caller fetches an oversized record in physical slices before continuing.
                if (!row.has("json")) {
                    more = cursor.moveToNext()
                    break
                }
            }
        }
        val total = db.rawQuery("SELECT COUNT(*) FROM records WHERE kind=? AND scope=?", arrayOf(kind, scope))
            .use { it.moveToFirst(); it.getLong(0) }
        return JSObject().put("rows", rows).put("more", more).put("total", total)
    }

    private fun record(args: JSONObject): JSObject {
        val kind = args.getString("kind")
        val offset = args.optInt("offset", 0)
        require(kind in kinds && offset >= 0)
        return db.rawQuery("SELECT length(payload),substr(payload,?,?) FROM records WHERE kind=? AND scope=? AND key=?",
            arrayOf((offset.toLong() + 1).toString(), inlineBytes.toString(), kind, args.getString("scope"), args.getString("key"))
        ).use {
            if (!it.moveToFirst()) JSObject()
            else JSObject().put("size", it.getLong(0)).put("chunk", Base64.encodeToString(it.getBlob(1), Base64.NO_WRAP))
        }
    }

    fun perform(args: JSONObject): JSObject {
        val action = args.getString("action")
        when (action) {
            "page" -> return page(args)
            "record" -> return record(args)
            "delete" -> {
                val session = args.getString("sessionId")
                db.transaction {
                    db.execSQL("DELETE FROM records WHERE kind='event' AND scope IN (SELECT key FROM records WHERE kind='run' AND scope=?)",
                        arrayOf(session))
                    db.execSQL("""DELETE FROM records WHERE (kind='session' AND scope='' AND key=?) OR
                        (scope=? AND kind IN ('message','edit','run'))""", arrayOf(session, session))
                }
                return JSObject()
            }
        }
        val batch = args.getString("batch")
        require(batchId.matches(batch)) { "Invalid Android history transaction." }
        // Initialize the database directory before opening its staging files.
        val database = db
        val upload = args.optString("upload")
        val partial = upload.takeIf { uploadId.matches(it) }?.let { File(directory, "$batch.$it.part") }
        val sealed = File(directory, "$batch.ready")
        when (action) {
            "discard" -> {
                deletePartial(batch)
                sealed.delete()
            }
            "start" -> {
                // A new upload uses its own batch ID, or retries the same logical operation.
                check(!sealed.exists()) { "An Android history transaction is already pending." }
                deletePartial(batch)
                FileOutputStream(requireNotNull(partial)).close()
            }
            "append" -> {
                check(partial?.isFile == true)
                val data = args.getString("data").toByteArray(Charsets.UTF_8)
                require(data.size <= inlineBytes) { "Android history upload exceeds its byte budget." }
                FileOutputStream(partial, true).use { it.write(data) }
            }
            "commit" -> {
                if (partial != null && !sealed.exists()) {
                    check(partial.isFile)
                    FileOutputStream(partial, true).use { it.fd.sync() }
                    check(partial.renameTo(sealed)) { "Could not seal Android history." }
                }
                if (!sealed.exists()) return JSObject().put("committed", false)
                database.transaction {
                    val marker = when {
                        batch == "legacy-v1" -> "meta"
                        !batch.startsWith("progress-") -> "receipt"
                        else -> null
                    }
                    if (marker != null && database.rawQuery("SELECT 1 FROM records WHERE kind=? AND scope='' AND key=?",
                            arrayOf(marker, batch)).use { it.moveToFirst() }) return@transaction
                    var last: JSONObject? = null
                    sealed.bufferedReader().useLines { lines ->
                        lines.forEach { line ->
                            val row = JSONObject(line)
                            write(row)
                            last = row
                        }
                    }
                    check(last != null && (marker == null ||
                        (last?.getString("kind") == marker && last?.getString("key") == batch))) {
                        "Android history transaction is incomplete."
                    }
                }
                // Reapplying the same batch after interrupted cleanup is idempotent.
                deletePartial(batch)
                if (!sealed.delete()) return JSObject().put("committed", true).put("cleanupPending", true)
                return JSObject().put("committed", true)
            }
            else -> error("Unknown Android history operation.")
        }
        return JSObject()
    }

    private fun deletePartial(batch: String) {
        directory.listFiles { _, name -> name.startsWith("$batch.") && name.endsWith(".part") }
            ?.forEach { it.delete() }
    }

    companion object {
        private const val recordLimit = 30
        private const val pageBytes = 256 * 1024 - 256
        private const val inlineBytes = 64 * 1024
        private val kinds = setOf("meta", "session", "message", "edit", "run", "event", "receipt")
        private val batchId = Regex("[a-z0-9-]{1,80}")
        private val uploadId = Regex("[a-f0-9-]{36}")
    }
}
