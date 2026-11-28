# Desktop run ownership and Session 3 handoff

The merge of upstream `d7746af` into the Android 0.2.2 fork at `36c16d1` uses `bbb78ef` as its merge base. The desktop backend resolutions are staged in `integration/android-0.2.2`. Session 3 owns the unresolved React files and the final merge commit.

## Desktop WebSocket contract

A run descriptor contains `runId` (a UUID), `provider`, `accountKey`, and `sessionId` (nullable). The backend derives `accountKey` from the JSON pair `[provider, profileId]`, for example `["deepseek","magnum-profile"]`. Future account selection should resolve a stable profile ID on the server. Desktop holds one global run slot because provider switching parks other browser contexts and the workspace and selected session are shared.

| Message | Payload and ordering |
| --- | --- |
| `execution_state` | First message on each desktop WebSocket. Includes `run` (descriptor or null), `session` (current run's saved history or null), `pendingPatches` (summaries), `pendingCommand` (string or null), `commandId`, `cwd`, `captcha` (null or `{ active: true, message }`), and `capabilities: { runActivity: true, gitChanges: true }`. Set all reconnect state from this snapshot before applying live events. A socket disconnect leaves the run and terminal command active. |
| `send_prompt` → `run_started` | Send `provider`, the selected `sessionId` (null for a new chat), `prompt`, and a unique `requestId` for the optimistic message. The backend reserves the slot synchronously. `run_started` broadcasts the descriptor, `requestId` when supplied, and a session snapshot or null. It precedes the run's activity and preparation events. A new chat can acquire its session ID during preparation. A run-tagged `sessions_list` supplies the updated `currentSessionId`. The text limits are 65,000 for DeepSeek and ChatGPT and 250,000 for Gemini. |
| `run_busy` / `runtime_busy` | Both are requester-only and carry the active run descriptor. `run_busy` also echoes the rejected `requestId` for optimistic message removal. `runtime_busy` covers workspace and provider changes such as `new_chat`, `load_session`, and `diagnose` during a run. |
| `stop_task` and approvals | Supply `runId` on `stop_task`, `approve_patch`, `reject_patch`, `approve_command`, and `reject_command`. Missing and stale IDs have no effect. `patch_proposed` sends `summaries` and `files`, and `command_proposed` sends `command`, both with the descriptor. `patch_result` and `command_result` send `runId`, `success`, and `message`. Stop holds the slot until execution and provider cleanup settle. |
| `captcha_required` | DeepSeek verification sends `active` and a localized `message` when active. Run verification includes the descriptor. Verification during connection or diagnosis can arrive without a run ID. During a run, clear verification on `active: false` before the matching task completion event. Restore the banner from `execution_state.captcha` after reconnect. |
| `network_retry` | Run-scoped DeepSeek events carry `attempt`, `max`, and localized `text`. `gemini_rate_limit` and `chatgpt_rate_limit` carry `minutes` and the epoch-millisecond `until` with the descriptor. |
| `task_finished` / `task_stopped` | Exactly one final event broadcasts the released run descriptor, the original `requestId` when supplied, and `promptSent`. Retrying is valid on receipt. Remove the originating optimistic message when `promptSent` is false. Run-scoped `error` and `session_access` can arrive earlier. An oversized prompt follows `run_started`, correlated `error`, then `task_stopped` with `promptSent: false`. |
| Terminal | `terminal_echo` sends `commandId`, `cwd`, and `command`. Send the matching `commandId` on `terminal_interrupt` or active `terminal_restart`. `terminal_live_output` sends `line` and `isErr` and can carry `commandId`. The matching `terminal_prompt` ends the command with `cwd` and `code`. Terminal and agent cancellation are independent. |
| Inspection | `run_activity_changed` invalidates history and activity and normally carries `activityRunId`, `provider`, and `sessionId`. `get_run_history` replies to the requester with `run_history { requestId, runs, hasMore }`. `get_run_activity` replies with `run_activity { requestId, activity }`. `get_workspace_changes` replies with `workspace_changes { requestId, result }`. |

The shared UI also accepts legacy untagged Android events. Android uses its restricted executor. Desktop tools, MCP, and the live terminal share the shell supervisor, including descendants. Linux uses a child subreaper and Windows uses a kill-on-close Job Object. MCP stdio cancellation selects the JSON-RPC request ID, and HTTP tool requests use the lifetime of their own response connection.

## Navigation, browser ownership, and persistence

- Send `load_session` or `new_chat` with `provider` and a per-window `navigationId`. A saved session supplies its own provider. The requester receives `session_loaded { navigationId, provider, session }` before the remote check. A new chat receives `chat_reset { navigationId, provider, sessions }` before the access result. The requester receives `session_access { navigationId, provider, sessionId, status, detail? }` with `ready`, `missing`, `denied`, `sign_in`, `disconnected`, or `temporary`. `older_messages_loaded` echoes `navigationId` and contains the paged `session`. Apply these replies only to the current navigation.
- Send the selected `sessionId` with each prompt. The backend rechecks the provider conversation under the run lease and can send a descriptor-scoped `session_access` with the originating `requestId` on a pre-send failure. A provider page changing chats during send stops the run.
- A failed access check preserves the remote reference and local messages. Session access checks the persistent profile and the digest of the provider account identity when available. Legacy rows can infer the provider from their remote URL. Populated rows without a recoverable conversation link return `missing` and retain their history. `sync_with_deepseek` refreshes local history with `purgedCount: 0`.
- The desktop Node engine attaches to its dedicated Chrome, Edge, or Chromium profile over loopback using that profile's `DevToolsActivePort` and browser ID. It selects the saved conversation tab when available and falls back to a managed launch. Parking or disconnecting drops an attached CDP connection and closes contexts launched by the engine. Closing a window that holds a locked profile allows Reconnect to try again. DeepSeek sign-in recovery keeps the existing profile, including when the provider reports suspension.
- Tauri's embedded browser uses `MAGNUM_CDP_PORT` for WebView2 on Windows and the WebKitGTK bridge on Linux. The provider browsers use their own profile endpoints. Windows has queued window show and hide operations scoped to the provider profile. Linux discovery and the X11 or XWayland window controls remain in place.

## Session 3 verification

Git automatically merged the message store cap (260,000 characters for persisted text) and the managed-browser initialization changes. The desktop package, Cargo and Tauri versions agree at 0.2.1. The Android override remains at 0.2.2 and excludes the desktop backend. The installer Cargo lock entry now matches the 0.2.1 installer manifest. The set-focus capability supports the upstream verification banner.

Merge the upstream provider limit counter, ChatGPT memory notice, and language props into the fork's Android and compact UI. Handle the desktop run and navigation IDs before applying streaming, error, verification, or terminal events. Keep the Android legacy event handling. The ChatGPT memory notice is local UI and has no new socket action.

From `MagNum/`, build the filesystem helper with `npm run build:fs`, then run `npm run build` and `node --test --test-concurrency=1 tests/*.test.cjs`. On Linux, the navigation suite needs Chromium and a display. Three checks depend on a newly built React `dist`:

- The built chat UI case in `tests/chat-navigation.test.cjs`, which checks Send gating and restoration of the selected provider.
- The reconnect/reopen sidebar case in `tests/run-inspection.test.cjs`, which checks persisted run history and workspace changes.
- The mobile viewport case in `tests/run-inspection.test.cjs`, which checks the legacy event fallback in the inspector.

Session 2 used the baseline `dist` for these three UI checks. The desktop run and navigation tests use the merged backend and cover verification, cancellation, reconnect, browser profile recovery, and retained sessions. Windows runtime verification is pending.

The merged MagNum build, installer frontend build, and all 17 Node fixtures passed in Session 3. The three React checks listed above ran against the rebuilt `dist` on Linux.

## Session 4 platform verification

Session 3 integrated the desktop WebSocket snapshot, run and command IDs, and navigation replies into the shared React hook. Android continues to emit legacy chat and tool events through its native transport. The new UI fixtures exercise reconnect, command approval, stale event rejection, optimistic prompt removal, ChatGPT memory notice, character limits and cooldown, and Android workspace restoration with Persian RTL. The Android UI fixture stubs the Tauri IPC boundary.

- **Android ARM64.** Rebuild from the merge commit using the clean generation steps in [Android release](android-release.md). Confirm APK metadata and ZIP and ELF alignment. On a device or emulator, check a clean launch and a same-key upgrade from the prior release. Exercise DeepSeek login and verification, background and foreground transitions, and restoration of the selected conversation and workspace after relaunch.
- **Android workspace and layout.** Use Android's system folder picker to grant and restore a document tree. Test file inspection, edit approval and rejection, Lua command output and Stop, and switching folders while a run retains its original tree. Check compact drawers, the soft keyboard, and Persian labels and RTL text direction on the native WebView. ADB listed zero devices during Session 3. See the [Android usage guide](android-plan.md).
- **Windows desktop.** Build and launch the packaged Tauri app and installer. Exercise the WebView2 bridge, provider profile attach and reconnect, browser show and hide, and focus return after DeepSeek verification. Run the ownership fixtures and verify that Stop and terminal interrupt clean up their own Windows Job Object process trees.
- **Linux desktop packaging and live providers.** Smoke-test native and fallback folder picking, the embedded WebKitGTK view, and provider windows under the supported display sessions. With live provider accounts, check saved-session access, the ChatGPT memory notice, and the provider limit UI. The Linux fixtures use local provider pages.

## Release configuration handoff

Session 4 starts from merge commit `2f80f22` on `integration/android-0.2.2`, with fork baseline `36c16d1` and upstream `d7746af`.

| Platform | Effective configuration |
| --- | --- |
| Linux | Desktop 0.2.1. Debian and AppImage bundles use the Linux backend resource map. It includes the executable `magnum-fs` and `owned-shell` helpers, backend JavaScript and package manifests, and production Node dependencies. The Debian browser and Zenity dependencies remain in the overlay. |
| Windows | Desktop 0.2.1 uses the base config. The existing updater endpoint and public key remain in effect. The custom 0.2.1 installer uses `com.green.magnum.installer`, with stock bundling disabled for both executables. The payload includes the rebuilt Windows filesystem helper. |
| Android | 0.2.3 / 2003 uses `com.green.magnum`, min SDK 24 and target SDK 36. The Android overlay excludes desktop resources and updater config. The main WebView uses the Android browser and provider capabilities. Fresh Gradle generation sets the SDK and installs the launcher icons. |

Use the [desktop release steps](../README.md#desktop-releases) and [Android release steps](android-release.md). Verify the installed app flows listed under Session 4 platform verification on a Windows runner, an Android ARM64 device, and the Linux display sessions and live provider accounts used for release testing.

- Android generation and build passed in a fresh worktree with `npm ci`, `npm run android:init -- --ci --skip-targets-install`, and `npm run android:build -- --target aarch64 --split-per-abi --ci`. The signed verification APK reports ARM64, package `com.green.magnum`, version 0.2.3 / 2003, and SDK 24–36. Its signer SHA-256 matches 0.2.2. APK ZIP alignment and all ELF load segments passed the 16 KiB checks. ADB found no device.
- Windows app and installer `cargo check --locked --target x86_64-pc-windows-gnu` passed. The installer check used a fixture ZIP payload. The `magnum-fs` release cross-build and installer frontend `npm run build` passed. The custom installer, WebView2, updater installation, and Windows process lifecycle require a Windows runner.
- Linux `FORCE_FS_BUILD=1 npm run build:fs` and `npm run desktop:build -- --bundles deb,appimage` passed. The amd64 Debian and AppImage packages both contain executable helpers, backend JavaScript, and production Node dependencies at the expected paths. The Debian metadata includes Zenity and the supported browser alternatives. The extracted Debian app and the AppImage launcher both started and connected their UI to the packaged Node backend on the Linux host.
