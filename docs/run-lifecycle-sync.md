# Task 2B run lifecycle and provider handoff

The integration starts at `418cd6312b02f75b892b998919ee813bfbb0b01f` on top of fork baseline `1ea33d3462ed1947ec725324889353a275a4303f`. It adapts the run and access portions of `cddbb5fe3f9053d3fd3707b09fab539fcade9f7e..d071b6f79a9f495a73296a8d4b19ef88ca32b34b`. Keep the reply and preference ownership fixes in `99b8d71`. See [the ownership contract](run-ownership.md) and [the settings handoff](settings-startup-sync.md).

## Desktop contract

1. A live run or a restored execution snapshot supplies the owner. The UI captures the run ID, navigation, provider, profile key, session, workspace, attachment bytes, skill, ignored patterns and approval values. Only an owned sessions_list can assign a new chat its first session ID. Queue entries stay in memory and disappear on socket loss. The composer does not stage attachments during another run.
2. Queue adds to the tail. Interrupt puts its replacement first and sends stop_task with the run ID and an interrupt ID. An ordinary Stop cancels queued work. Removing the interrupt cancels automatic continuation. The server awaits provider and shell cleanup before broadcasting the terminal event. Only the winning interrupt receives its matching ID back. An acknowledged preflight Stop may precede the first provider dispatch.
3. A normal continuation requires task_finished, outcome completed, promptSent true and matching ownership. A Stop continuation requires task_stopped, outcome stopped and the matching interrupt ID. Failed, interrupted, unlinked or rejected work cannot advance the queue. The next send_prompt includes afterRunId, workspacePath, accountKey and the optional interrupt ID. The server checks its last release, current session and actual workspace object, then consumes the release when reserving the next run. Stale submissions receive queue_rejected with the optimistic request ID. The usual saved-account and remote conversation checks still happen under the new lease.
4. Retry uses load_session for the same selected chat and provider with a new navigation sequence to reject obsolete replies. It skips workspace switching. Missing, denied, signed-out, disconnected and temporary results keep local history. Only correlated unsent prompts are rolled back. The access UI consumes the fork's session_access protocol.
5. The main UI can show a completion banner and play a chime once per successful run. Unfocused Linux windows can request informational attention. Snapshot restoration alone, failures, duplicate events and Stops generate no completion signal. The attention capability targets the main Linux webview only. No notification plugin or browser permission prompt was added.
6. Android keeps its transport, execution revisions, review decisions, history, recovery, native driver and permissions. Desktop queue, interrupt and completion controls are unavailable there. Native desktop attention outside Linux is also out of scope.

## Pinned path ledger

All 59 paths are listed below. Paths are relative to MagNum except for the root installer. A hold carries work forward for review. It does not authorize applying a whole upstream file over the fork.

| Upstream path | Disposition and remaining work |
|---|---|
| `src/App.tsx` | Adapt queue, Stop, rerun, completion, editor admission, link routing and workspace-scoped revert. Hold research. |
| `src/App.css` | Adapt queue, notice, banner and editor layout. |
| `src/hooks/useMagNumSocket.ts` | Adapt terminal admission, new-chat adoption, retry and request correlation. Admit desktop editor packets by workspace and request. |
| `src/types/index.ts` | Add editor request and preview metadata, new-file flags and the desktop capability. Hold future settings. |
| `src/utils/appSettings.ts` | Adapt completion sound, attention preferences and Enter behavior. Hold warning, research and network policy. Never widen stored workspace restrictions. |
| `src/components/settings/SettingsView.tsx` | Adapt desktop-only queue and completion controls. Hold unsupported policies. |
| `src/i18n/translations.ts` | Add English and Persian queue, completion, editor, link and updater strings. |
| `src/components/chat/ChatInputBar.tsx` | Adapt queue, removal, interrupt, Stop and attachment timing. Hold unrelated presentation changes. |
| `src/components/chat/InaccessibleChatNotice.tsx` | Adapt retry, account and explicit new-chat choices. Keep fork status labels and navigation. |
| `src/components/chat/EmptyState.tsx` | Keep 2A preferences. Running tasks use ChatInputBar. Hold tooltip polish. |
| `src/components/chat/MessageList.tsx` | Preserve rerun and skill behavior. Show edit summaries for agent-created files. Hold research summaries. |
| `src/components/chat/ThinkingModeButton.tsx` | Adapt tooltips and preserve provider controls. |
| `src-tauri/capabilities/default.json` | Adapt attention permission in separate desktop-attention.json to exclude the embedded browser and Android. |
| `src-tauri/resources/backend/server.js` | Adapt provider and run ownership, workspace-scoped file operations, refresh events and edit reverts. Hold research and networking. |
| `src-tauri/resources/backend/agent.js` | Integrate reviewed exclusive creation and record successful creates in edit history. Preserve malformed-response checks. Hold research and command policy. |
| `src-tauri/resources/backend/browser-driver.js` | Adapt focused composer and scoped generation detection. Retain existing send fallback and verification. |
| `src-tauri/resources/backend/chatgpt-driver.js` | Adapt focus under route checks. Reject upstream fallback to any conversation URL. Preserve exact message ID and reply binding. |
| `src-tauri/resources/backend/gemini-driver.js` | Adapt focus under route checks. Keep preference dialog and reply ownership. |
| `src-tauri/resources/backend/zai-driver.js` | Adapt focus and guest recognition. Keep first-turn evidence, effort, account and Stop verification. |
| `src-tauri/resources/backend/stealth.js` | Keep Playwright, Linux discovery and existing context release. Focus the selected input in each driver. Hold proxy and HTTP settings. |
| `src-tauri/resources/backend/tools.js` | Preserve workspace read scope and capture an identity-bound receipt for exclusive creation. Align multiline patch indentation. Hold indexing and broader filtering changes. |
| `src-tauri/resources/backend/edit-store.js` | Migrate new-file and receipt columns alongside run_id. Preserve existing message and run links and validate creation ownership before revert. |
| `src-tauri/resources/backend/web-research.js` | Hold research and browser fallback. |
| `src-tauri/resources/backend/package.json` | Hold research dependencies and retain MCP script. |
| `src-tauri/resources/backend/package-lock.json` | Hold lock regeneration pending Node 22.12 compatibility. |
| `src/components/inspector/FilesPanel.tsx` | Integrate desktop tabs, previews, drafts, editor and file mutations. |
| `src/components/inspector/InspectorDrawer.tsx` | Wire desktop editor, new-file review and embedded browser address updates. Preserve Activity and Android previews. |
| `src/components/layout/ConnectionDock.tsx` | Keep existing account controls. Hold layout polish. |
| `src/components/layout/LeftSidebar.tsx` | Hold layout and explorer changes. |
| `src/components/layout/TopMenuBar.tsx` | Adapt tooltips and preserve menu actions. |
| `src/components/modals/ContextMenuHost.tsx` | Integrate link actions. Hold additional filesystem context-menu actions. |
| `src/components/modals/FilterModal.tsx` | Adapt tooltips and preserve 2A filter wiring. |
| `src/components/shared/AttachmentViews.tsx` | Adapt presentation and preserve attachment previews. |
| `src/components/shared/EditDiff.tsx` | Render new-file diffs, including empty creations. |
| `src/components/shared/FolderPickerModal.tsx` | Adapt picker presentation. |
| `src/components/shared/ImageViewer.tsx` | Adapt viewer presentation. |
| `src/components/shared/LinkPreview.tsx` | Integrate desktop link previews. |
| `src/components/shared/NethersLogo.tsx` | Adapt title handling. |
| `src/components/shared/ProviderLogo.tsx` | Adapt title handling. |
| `src/components/shared/RepoPicker.tsx` | Adapt picker presentation. |
| `src/components/shared/Tooltip.tsx` | Integrate tooltip presentation and keyboard focus behavior. |
| `src/components/update/UpdateGate.css` | Integrate updater presentation. |
| `src/components/update/UpdateGate.tsx` | Adapt release-note and progress presentation. Preserve the existing native updater flow and Linux and Android bypass. |
| `src/styles/animations.css` | Integrate presentation animations. |
| `src/utils/agentIcons.tsx` | Hold new tool icons. |
| `src/utils/embeddedBrowser.ts` | Open chat links in the browser drawer and reuse webview creation during navigation. |
| `src/utils/language.ts` | Integrate editor language mapping. |
| `src/utils/markdown.tsx` | Adapt link and workspace file references. Preserve 2A code block styling. |
| `package.json` | Hold release version. |
| `package-lock.json` | Hold release version. |
| `src-tauri/Cargo.toml` | Hold release version. |
| `src-tauri/tauri.conf.json` | Hold release version. |
| `src-tauri/resources/backend/magnum-fs.exe` | Hold upstream deletion pending Windows packaging review. |
| `src-tauri/resources/backend/node.exe` | Hold upstream deletion pending Windows packaging review. |
| `../installer/package.json` | Hold installer version. |
| `../installer/package-lock.json` | Hold installer version. |
| `../installer/src-tauri/Cargo.toml` | Hold installer version. |
| `../installer/src-tauri/tauri.conf.json` | Hold installer version. |
| `../installer/src-tauri/src/main.rs` | Hold Windows uninstall and replacement logic. |

Fork-specific changes include the synchronous ownership state in `src/hooks/desktopQueue.ts`, shared conversation checks in `src-tauri/resources/backend/conversation-access.js`, the scoped attention capability, and the ownership and UI transport fixtures.

## Verification

Run the following from MagNum in the existing Task 2A checkout. Node 26.13.1 and /usr/bin/chromium were used. The existing native test helpers and dependency trees were reused.

```sh
npm run build:frontend
node --test --test-concurrency=1 tests/*.test.cjs
```

Additional development checks were run serially.

```sh
node --test --test-concurrency=1 tests/android-deepseek.test.cjs tests/chatgpt-ownership.test.cjs tests/provider-sync.test.cjs tests/run-ownership.test.cjs
node --test --test-concurrency=1 tests/chat-navigation.test.cjs tests/run-inspection.test.cjs tests/ui-transports.test.cjs
node --test --test-concurrency=1 tests/run-ownership.test.cjs
node --test --test-concurrency=1 --test-name-pattern='desktop queue|desktop access retry|desktop interrupt' tests/ui-transports.test.cjs
npm run build:frontend -- --emptyOutDir=false
git diff --cached --check
```

The first batch passed 20/20. The second passed 31/32 during development. A new rejection assertion counted the chat title and the transcript together. Scoping it to the transcript fixed the assertion. The extended backend ownership suite and focused browser rerun each passed 4/4. The frontend rebuilt successfully, including a rebuild that retained existing assets for open fixture pages. Vite repeated the baseline chunk size and mixed import warnings.

The tests use local provider pages, simulated Android IPC and browser audio instrumentation. They do not verify live provider accounts, native Android behavior, audible playback or Linux desktop attention delivery.

The full serialized run passed 57/57 with no skips, including the final six desktop queue and access cases. The Linux capability scope and the ledger's exact match to the 59 pinned paths were checked separately.

## Task 2C editor and edit history

The candidate continues from `bd768c442514210ce9a60ec3c5c110d82da274f6`. The table records the combined Task 2A through 2C dispositions. Research, network settings, indexing, Windows packaging and release work remain deferred.

- The desktop editor keys requests to a workspace instance and checks file revisions before save, rename or delete. A reload or incoming change preserves unsaved text until explicit discard. A workspace switch or disconnect retains dirty drafts in memory and requires a reload before saving against the new workspace instance.
- Desktop mutations are blocked during a run. Android uses its existing preview, native review and tool dispatch. Android receives no desktop editor or revert controls.
- The edit migration checks existing columns inside a SQLite transaction. Existing rows preserve their IDs, message and run links, diffs and statuses. Reviewed creations use the filesystem helper to publish completed bytes without overwriting an existing path. The helper returns a creation stamp from its open handle on Unix. Older helpers that explicitly reject the operation use the same staged creation in JavaScript. A revert requires the original session, workspace, and matching file identity and bytes.
- Fork paths outside the 59 upstream paths include `workspace-editor.js`, `workspaceEditor.ts`, the filesystem helper, the Linux SQLite startup flag, and the acceptance fixtures.

### Task 2C verification

Run from `MagNum`. Node 22.12.0 and `/usr/bin/chromium` were used. The suite sets `NODE_OPTIONS` so backend subprocesses inherit both experimental flags.

```sh
export PATH=/tmp/2a-node/node_modules/node-linux-x64/bin:$PATH
node --version
FORCE_FS_BUILD=1 npm run build:fs
cargo test --locked --manifest-path src-tauri/magnum-fs/Cargo.toml
npm run build:frontend
NODE_OPTIONS='--experimental-sqlite --experimental-strip-types' node --test --test-concurrency=1 tests/*.test.cjs > /tmp/magnum-2c-node22-suite.log 2>&1
NODE_OPTIONS='--experimental-sqlite --experimental-strip-types --disable-warning=ExperimentalWarning' node --test --test-concurrency=1 tests/*.test.cjs > /tmp/magnum-2c-node22-final.log 2>&1
```

The first serialized run passed 60 of 61. The MCP cancellation case captured the type-stripping warning in the peer command's output. The rerun suppresses Node's experimental warnings while retaining ordinary warnings and both experimental features.

The final serialized run passed all 61 tests with zero skips. The filesystem helper was rebuilt and all 12 Rust tests passed. The frontend build succeeded.

The Linux launch probe compiled the `Command` construction from `src-tauri/src/lib.rs` with `rustc --edition=2021` and ran it with `NODE_OPTIONS` unset. The Node 22.12.0 child opened a loopback port and wrote its readiness token. Its process arguments placed `--experimental-sqlite` before `server.js`.

The rebuilt helper also returned an error with an empty destination directory when a Linux file size limit forced a partial write in the staging file.

The built desktop UI preserved an unsaved draft after a rejected stale save and after leaving and returning to the workspace. The frontend build emitted Vite chunk-size and mixed import warnings.

Remaining platform checks include installed Linux startup and WebKit behavior, native Android storage and review on a device, and native Windows updater and packaging. The Windows UI fixture exercises the existing updater IPC flow with simulated responses.
