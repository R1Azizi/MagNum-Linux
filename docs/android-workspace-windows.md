# Android workspace read windows

The Android agent uses the same persisted read/write folder grant and folder-relative path checks for windows and search. Reads accept regular, non-virtual documents. The desktop Node reader still uses its 1,000-line delivery window. Android patch preflight, SAF replacement, and Lua scripts and modules use the separate 256 KiB whole-file read path.

## Android Files preview

From the Android Rust bridge, call `DocumentWorkspace::read_window` via the `WorkspaceAccess` trait with the selected tree URI, a workspace-relative file path, and `WindowRequest::new(start_line, end_line, start_column, output_bytes)` from `magnum_core::workspace_agent`. The request requires inclusive, 1-based line coordinates in 1–8,388,609, a zero-based `start_column` in 0–8,388,608, and a text budget in 6–10,000 bytes. The path limit is 4,096 UTF-8 bytes and the SAF resolver allows up to 64 components. Keep the existing main-window and selected-workspace checks when routing the call.

The returned `TextWindow` serializes as `{ text, stop, nextLine, nextColumn, scannedBytes }`. `text` is unnumbered UTF-8 and includes LF separators when delivered. CRLF becomes LF and a standalone CR is preserved. A trailing LF belongs to its preceding line. An empty file or a start line beyond known EOF yields empty text. `scannedBytes` counts source bytes read in that request, including read-ahead, and can exceed the bytes examined by the text decoder.

| `stop` | Meaning | Preview continuation |
| --- | --- | --- |
| `eof` | EOF was observed. The requested range may end beyond the file. | Both coordinates are null. |
| `range` | The requested inclusive range ended and another line was observed. | `nextLine` is the next line, with `nextColumn` 0. Supply a new end line to keep reading. |
| `outputLimit` | The escaped-text budget or 500-line limit was reached. | Reuse `nextLine` and `nextColumn` as the next start, with the same end line. Append the returned `text` directly. |
| `scanLimit` | The scan ceiling was reached before the operation could finish. The response may contain only part of the requested range or be empty. | Both coordinates are null. This is the end of the readable prefix for this API, with EOF unconfirmed. |

Columns are UTF-8 byte offsets within the line's text. A cursor can stay on the same line, including when the next byte to deliver represents its LF. Use the returned coordinate pair together. Invalid range values, columns within a scalar or past a known line end, invalid UTF-8 or NUL in the examined prefix, path and grant failures, and provider I/O errors fail the request. Bytes buffered beyond the examined prefix do not participate in text validation. Validation can include the first scalar after the returned text to distinguish EOF, a range boundary, and an output limit.

Each successful request opens one forward-only stream and closes it on return. Continuation reopens the source and scans again from the beginning, with a hard 8 MiB cap on bytes read per call. There is no retained stream or file snapshot. If a file changes between requests, restart the preview from its first page. Streams at exactly the scan cap may report `scanLimit` because an EOF probe would exceed that cap. An incomplete UTF-8 scalar or potentially split CRLF at the cap stays out of the response. SAF calls use the existing serialized workspace worker. The byte and request budgets do not bound provider latency.

The Files inspector sends the selected tree URI, file and coordinates to the main-window `preview` action. The bridge fixes the budget at 10,000 escaped text bytes. The UI starts with lines 1–500, advances the range in 500-line blocks, and retains the eight latest nonempty windows (up to 80,000 UTF-8 text bytes). It joins those windows directly and indicates when earlier text has been cleared. Refresh starts the preview again at line 1. Retry repeats the failed window.

The UI transport allows one native preview read in flight and keeps only the latest pending preview. It matches results and failures by request ID, file and workspace generation. Selecting a folder again starts a new generation even when Android returns the same URI. Tree refreshes within a generation preserve the preview. The tree uses the existing list limits of 800 entries and 10 levels and surfaces the existing row-limit truncation flag.

## Agent reads and search

`read_file` accepts `file`, optional `start_line` (default 1), `end_line` (default 500, or the start line when higher), and `start_column` (default 0). Its numbered `content` is for the agent. `stop`, `nextLine`, `nextColumn`, and `scannedBytes` have the same meaning as in the native preview contract. `truncatedLine` identifies a line for which the next column is nonzero. `read_files` accepts up to five path strings or objects with the same fields. It returns one result or error per entry. Each file has a 2,000-byte escaped-text budget, compared with 10,000 for `read_file`. Both have the 500-line cap per file.

`search_code` uses a literal, case-sensitive match within a line, up to one hit per line. A hit carries `file`, `line`, `text`, and `textClipped`. Its excerpt contains the match and uses the first 300 bytes of the line when they contain it. Otherwise it uses the matching query, which can be up to 1,024 bytes. Invalid text or I/O failure during a file scan discards that file's hits. A hit in the validated prefix of a file stopped by the scan budget remains available.

`truncated` signals incomplete search coverage or delivery. `coverage` includes `attemptedFiles`, `completeFiles`, `skippedFiles`, `partialFiles`, `skippedEntries`, `directoryErrors`, `directories`, `visitedRows`, `scannedBytes`, active `limits`, and up to eight sampled `issues` with paths and reasons. Counts describe work performed. They cannot include every unseen file under an unvisited directory. Search skips `.git` subtrees by design. It scans files from complete directory listings so it can resolve names unambiguously. If the row budget runs out while listing a directory, that directory is reported through the traversal limit and its incomplete listing is discarded.

| Operation | Work and response limits |
| --- | --- |
| Read window | 8 MiB from the beginning, one file stream, one root query and up to 64 path queries totaling at most 16,384 path rows. Compact Kotlin reply under 10,240 UTF-8 bytes. |
| Agent reads | Up to 500 lines per file. Compact JSON under 40 KiB for `read_file` and 160 KiB for `read_files`, including worst-case escaped paths and line labels. A batch can read up to 40 MiB across five streams opened in sequence. |
| Search | One native command, 4 MiB per file and 16 MiB total, up to 128 file stream attempts, 128 directory listing queries, 16 levels and 1,200 traversal rows after the same bounded root/path lookup. Up to 40 hits and 48 KiB reserved for hit and issue entries combined, plus under 512 bytes of envelope and counters. |

These are bounds from the fixed buffer, scanner counters, and JSON field accounting. Each active file scanner uses an 8,192-byte input buffer. A window also holds bounded output text. Search holds a bounded line excerpt, the query matcher, and bounded hits. The text budget charges UTF-8 widths and JSON escapes before adding characters. The search budget also charges each record's keys, numbers, and delimiters. These bounds cover app-level work and compact payloads. Android cursor storage, serialized IPC copies, and provider-side memory can vary.
