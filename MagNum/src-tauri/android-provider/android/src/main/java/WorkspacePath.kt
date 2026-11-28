package com.green.magnum.provider

internal const val workspacePathParts = 64
internal const val workspacePathBytes = 4096
internal const val workspaceLookupRows = 16_384

internal fun validWorkspaceName(name: String): Boolean =
    name.isNotEmpty() && name != "." && name != ".." && name.none { it == '/' || it == '\\' || it == '\u0000' }

internal fun workspaceParts(path: String): List<String> {
    check(path.isNotEmpty() && !path.startsWith('/')) { "Use a folder-relative path." }
    val parts = path.split('/').filter { it.isNotEmpty() && it != "." }
    check(parts.size <= workspacePathParts && parts.all(::validWorkspaceName)) { "Use a valid folder-relative path." }
    return parts
}
