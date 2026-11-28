package com.green.magnum.provider

import android.content.Context
import android.content.Intent
import android.net.Uri
import android.provider.DocumentsContract
import android.provider.DocumentsContract.Document
import android.system.Os
import android.webkit.MimeTypeMap
import app.tauri.plugin.JSObject
import org.json.JSONArray
import org.json.JSONObject
import java.io.ByteArrayOutputStream
import java.io.FileDescriptor
import java.nio.ByteBuffer
import java.util.Locale

internal const val workspaceDirectory = "agent-workspaces"
private const val maxTextBytes = 256 * 1024
private const val accessFlags = Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_GRANT_WRITE_URI_PERMISSION

internal class DocumentWorkspace(context: Context) {
    private val resolver = context.contentResolver
    private val legacyAuthority = "${context.packageName}.workspaces"
    private val columns = arrayOf(
        Document.COLUMN_DOCUMENT_ID, Document.COLUMN_DISPLAY_NAME, Document.COLUMN_MIME_TYPE, Document.COLUMN_FLAGS
    )

    fun remember(tree: Uri, flags: Int): JSObject {
        check(flags and accessFlags == accessFlags && isProjectTree(tree)) {
            "Choose a folder that Android lets MagNum read and write."
        }
        val root = root(tree)
        check(root.flags and Document.FLAG_DIR_SUPPORTS_CREATE != 0) {
            "Choose a folder that supports creating files."
        }
        resolver.takePersistableUriPermission(tree, accessFlags)
        return JSObject().put("path", tree.toString())
    }

    fun perform(args: JSONObject): JSObject {
        val tree = Uri.parse(args.getString("uri"))
        check(isProjectTree(tree) && resolver.persistedUriPermissions.any {
            it.uri == tree && it.isReadPermission && it.isWritePermission
        }) { "Folder access was lost. Open the folder again in Android’s picker." }

        val operation = args.getString("operation")
        val root = root(tree)
        if (operation == "check") return JSObject()
        val path = args.getString("path")
        val parts = parts(path)
        return when (operation) {
            "list" -> {
                val limit = args.getInt("limit").coerceIn(1, 1200)
                val depth = args.getInt("depth").coerceIn(1, 16)
                val budget = ListingBudget(limit)
                val entries = list(tree, resolve(tree, root, parts), parts.joinToString("/"), depth, budget)
                JSObject().put("entries", entries).put("truncated", budget.remaining == 0).put("name", root.name)
            }
            "read" -> {
                val file = resolve(tree, root, parts)
                JSObject().put("content", readText(tree, file, path))
            }
            "create" -> {
                create(tree, root, parts, args.getString("content"))
                JSObject()
            }
            "replace" -> {
                val file = resolve(tree, root, parts)
                replace(tree, file, args.getString("expected"), args.getString("content"))
                JSObject()
            }
            else -> error("Unknown Android folder operation.")
        }
    }

    private fun isProjectTree(uri: Uri): Boolean =
        uri.scheme == "content" && uri.authority != legacyAuthority && DocumentsContract.isTreeUri(uri)

    private data class Entry(val id: String, val name: String, val mime: String, val flags: Int) {
        val isDirectory get() = mime == Document.MIME_TYPE_DIR
        val isVirtual get() = flags and Document.FLAG_VIRTUAL_DOCUMENT != 0
        fun uri(tree: Uri): Uri = DocumentsContract.buildDocumentUriUsingTree(tree, id)
    }

    private fun root(tree: Uri): Entry {
        val uri = DocumentsContract.buildDocumentUriUsingTree(tree, DocumentsContract.getTreeDocumentId(tree))
        val folder = entry(uri)
        check(folder.isDirectory) { "The selected document is no longer a folder." }
        return folder
    }

    private fun entry(uri: Uri): Entry =
        resolver.query(uri, columns, null, null, null)?.use {
            if (it.moveToFirst()) Entry(it.getString(0), it.getString(1), it.getString(2), it.getInt(3)) else null
        } ?: error("The folder or file is unavailable. Check it in Android Files.")

    private fun validName(name: String) =
        name.isNotEmpty() && name != "." && name != ".." && name.none { it == '/' || it == '\\' || it == '\u0000' }

    private fun parts(path: String): List<String> {
        check(path.isNotEmpty() && !path.startsWith('/')) { "Use a folder-relative path." }
        val parts = path.split('/').filter { it.isNotEmpty() && it != "." }
        check(parts.size <= 64 && parts.all(::validName)) { "Use a valid folder-relative path." }
        return parts
    }

    private fun children(tree: Uri, parent: Entry, limit: Int, name: String? = null): List<Entry> {
        check(parent.isDirectory) { "${parent.name} is not a folder." }
        val uri = DocumentsContract.buildChildDocumentsUriUsingTree(tree, parent.id)
        val cursor = resolver.query(uri, columns, null, null, null)
            ?: error("Android could not list ${parent.name}.")
        return cursor.use {
            buildList {
                while (size < limit && it.moveToNext()) {
                    val displayName = it.getString(1) ?: continue
                    if (validName(displayName) && (name == null || name == displayName)) {
                        add(Entry(it.getString(0), displayName, it.getString(2), it.getInt(3)))
                    }
                }
            }
        }
    }

    private fun child(tree: Uri, parent: Entry, name: String): Entry? {
        val matches = children(tree, parent, 2, name)
        check(matches.size <= 1) { "The folder contains multiple entries named $name." }
        return matches.firstOrNull()
    }

    private fun resolve(tree: Uri, root: Entry, parts: List<String>): Entry =
        parts.fold(root) { parent, name ->
            child(tree, parent, name) ?: error("File or folder not found: ${parts.joinToString("/")}")
        }

    private class ListingBudget(var remaining: Int)

    private fun list(tree: Uri, folder: Entry, path: String, depth: Int, budget: ListingBudget): JSONArray {
        val entries = JSONArray()
        val children = children(tree, folder, budget.remaining + 1).sortedBy { it.name }
        for (child in children) {
            if (budget.remaining == 0) break
            budget.remaining--
            if (child.isVirtual) continue
            val relative = if (path.isEmpty()) child.name else "$path/${child.name}"
            val entry = JSObject().put("name", child.name).put("relPath", relative).put("isDir", child.isDirectory)
            if (child.isDirectory && child.name != ".git" && depth > 1 && budget.remaining > 0) {
                entry.put("children", list(tree, child, relative, depth - 1, budget))
            }
            entries.put(entry)
        }
        return entries
    }

    private fun readText(tree: Uri, entry: Entry, path: String): String {
        check(!entry.isDirectory && !entry.isVirtual) { "$path is not a regular file." }
        val input = resolver.openInputStream(entry.uri(tree)) ?: error("Android could not read $path.")
        val bytes = input.use {
            val output = ByteArrayOutputStream()
            val buffer = ByteArray(8192)
            while (true) {
                val count = it.read(buffer)
                if (count == -1) break
                check(output.size() + count <= maxTextBytes) { "$path exceeds the 256 KiB text-file limit." }
                output.write(buffer, 0, count)
            }
            output.toByteArray()
        }
        check(0.toByte() !in bytes) { "$path is not a text file." }
        return try {
            Charsets.UTF_8.newDecoder().decode(ByteBuffer.wrap(bytes)).toString()
        } catch (_: java.nio.charset.CharacterCodingException) {
            error("$path is not UTF-8 text.")
        }
    }

    private fun create(tree: Uri, root: Entry, parts: List<String>, content: String) {
        check(parts.isNotEmpty()) { "Specify a file name." }
        var parent = root
        for (name in parts.dropLast(1)) {
            parent = child(tree, parent, name) ?: entry(createDocument(tree, parent, Document.MIME_TYPE_DIR, name))
        }
        val name = parts.last()
        check(child(tree, parent, name) == null) { "The destination already exists. Use patch_file to edit it." }
        val extension = name.substringAfterLast('.', "").lowercase(Locale.ROOT)
        val mime = MimeTypeMap.getSingleton().getMimeTypeFromExtension(extension) ?: "application/octet-stream"
        val uri = createDocument(tree, parent, mime, name)
        try {
            val stream = resolver.openOutputStream(uri, "wt") ?: error("Android could not write $name.")
            stream.use { it.write(content.toByteArray(Charsets.UTF_8)) }
        } catch (failure: Exception) {
            discardNewDocument(uri, failure)
        }
    }

    private fun createDocument(tree: Uri, parent: Entry, mime: String, name: String): Uri {
        check(parent.flags and Document.FLAG_DIR_SUPPORTS_CREATE != 0) { "Android cannot create files in ${parent.name}." }
        val uri = DocumentsContract.createDocument(resolver, parent.uri(tree), mime, name)
            ?: error("Android could not create $name.")
        try {
            check(entry(uri).name == name) { "Android changed the requested name $name. Try a different name." }
        } catch (failure: Exception) {
            discardNewDocument(uri, failure)
        }
        return uri
    }

    private fun discardNewDocument(uri: Uri, failure: Exception): Nothing {
        val discarded = runCatching { DocumentsContract.deleteDocument(resolver, uri) }.getOrDefault(false)
        if (discarded) throw failure
        error("${failure.message ?: "File creation failed."} Check the folder for the partially created item.")
    }

    private fun replace(tree: Uri, entry: Entry, expected: String, content: String) {
        check(!entry.isDirectory && !entry.isVirtual && entry.flags and Document.FLAG_SUPPORTS_WRITE != 0) {
            "${entry.name} is not writable."
        }
        val before = expected.toByteArray(Charsets.UTF_8)
        val after = content.toByteArray(Charsets.UTF_8)
        check(after.size <= maxTextBytes) { "Patched file exceeds the 256 KiB text-file limit." }
        val descriptor = resolver.openFileDescriptor(entry.uri(tree), "rw")
            ?: error("Android could not open ${entry.name} for editing.")
        descriptor.use {
            val fd = it.fileDescriptor
            // Compare through the same descriptor that will be used to update the file.
            val current = ByteArray(before.size + 1)
            var length = 0
            while (length < current.size) {
                val count = Os.pread(fd, current, length, current.size - length, length.toLong())
                if (count == 0) break
                length += count
            }
            check(length == before.size && before.indices.all { current[it] == before[it] }) {
                "${entry.name} changed while it was being edited. Read it again before retrying."
            }
            try {
                write(fd, after)
            } catch (failure: Exception) {
                try {
                    write(fd, before)
                } catch (_: Exception) {
                    error("Android could not finish or restore ${entry.name}. Check the file before retrying.")
                }
                throw failure
            }
        }
    }

    private fun write(fd: FileDescriptor, bytes: ByteArray) {
        var offset = 0
        while (offset < bytes.size) {
            val written = Os.pwrite(fd, bytes, offset, bytes.size - offset, offset.toLong())
            check(written > 0) { "Android stopped writing the file." }
            offset += written
        }
        Os.ftruncate(fd, bytes.size.toLong())
        Os.fsync(fd)
    }

    companion object {
        fun picker() = Intent(Intent.ACTION_OPEN_DOCUMENT_TREE)
            .addFlags(accessFlags or Intent.FLAG_GRANT_PERSISTABLE_URI_PERMISSION)
    }
}
