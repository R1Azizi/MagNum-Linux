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
| `src/App.tsx` | Adapt queue, Stop, rerun, completion and access UI. Hold editor, research and link handling. |
| `src/App.css` | Adapt queue, notice and banner layout. Hold editor and explorer styles. |
| `src/hooks/useMagNumSocket.ts` | Adapt terminal admission, new-chat adoption, retry and request correlation. Hold file mutation and refresh events. |
| `src/types/index.ts` | Adapt QueuedPrompt and supported preferences. Hold file metadata, edit flags and future settings. |
| `src/utils/appSettings.ts` | Adapt completion sound, attention preferences and Enter behavior. Hold warning, research and network policy. Never widen stored workspace restrictions. |
| `src/components/settings/SettingsView.tsx` | Adapt desktop-only queue and completion controls. Hold unsupported policies. |
| `src/i18n/translations.ts` | Adapt English and Persian queue and completion strings. Hold other feature strings with their consumers. |
| `src/components/chat/ChatInputBar.tsx` | Adapt queue, removal, interrupt, Stop and attachment timing. Hold unrelated presentation changes. |
| `src/components/chat/InaccessibleChatNotice.tsx` | Adapt retry, account and explicit new-chat choices. Keep fork status labels and navigation. |
| `src/components/chat/EmptyState.tsx` | Keep 2A preferences. Running tasks use ChatInputBar. Hold tooltip polish. |
| `src/components/chat/MessageList.tsx` | Keep existing rerun callback and skill extraction. App handles queueing. Hold edit and research summaries. |
| `src/components/chat/ThinkingModeButton.tsx` | Hold tooltip changes. Preserve existing provider controls. |
| `src-tauri/capabilities/default.json` | Adapt attention permission in separate desktop-attention.json to exclude the embedded browser and Android. |
| `src-tauri/resources/backend/server.js` | Adapt provider settling, access outcomes, cleanup and single-use continuation checks. Hold research, networking and file mutation hunks. |
| `src-tauri/resources/backend/agent.js` | Adapt malformed-response failure classification. Hold research, command policy and file creation review. |
| `src-tauri/resources/backend/browser-driver.js` | Adapt focused composer and scoped generation detection. Retain existing send fallback and verification. |
| `src-tauri/resources/backend/chatgpt-driver.js` | Adapt focus under route checks. Reject upstream fallback to any conversation URL. Preserve exact message ID and reply binding. |
| `src-tauri/resources/backend/gemini-driver.js` | Adapt focus under route checks. Keep preference dialog and reply ownership. |
| `src-tauri/resources/backend/zai-driver.js` | Adapt focus and guest recognition. Keep first-turn evidence, effort, account and Stop verification. |
| `src-tauri/resources/backend/stealth.js` | Keep Playwright, Linux discovery and existing context release. Focus the selected input in each driver. Hold proxy and HTTP settings. |
| `src-tauri/resources/backend/tools.js` | Keep 2A workspace scope. Hold indexing, write and filtering changes. |
| `src-tauri/resources/backend/edit-store.js` | Hold is_new migration alongside fork run_id. |
| `src-tauri/resources/backend/web-research.js` | Hold research and browser fallback. |
| `src-tauri/resources/backend/package.json` | Hold research dependencies and retain MCP script. |
| `src-tauri/resources/backend/package-lock.json` | Hold lock regeneration pending Node 22.12 compatibility. |
| `src/components/inspector/FilesPanel.tsx` | Hold desktop editor and mutations. |
| `src/components/inspector/InspectorDrawer.tsx` | Hold editor and embedded-browser integration. Preserve activity and Android previews. |
| `src/components/layout/ConnectionDock.tsx` | Keep existing account controls. Hold layout polish. |
| `src/components/layout/LeftSidebar.tsx` | Hold layout and explorer changes. |
| `src/components/layout/TopMenuBar.tsx` | Hold tooltip changes. |
| `src/components/modals/ContextMenuHost.tsx` | Hold filesystem actions. |
| `src/components/modals/FilterModal.tsx` | Keep 2A filter wiring. Hold tooltip changes. |
| `src/components/shared/AttachmentViews.tsx` | Keep existing attachment previews. Hold presentation changes. |
| `src/components/shared/EditDiff.tsx` | Hold new-file rendering. |
| `src/components/shared/FolderPickerModal.tsx` | Hold picker polish. |
| `src/components/shared/ImageViewer.tsx` | Hold viewer polish. |
| `src/components/shared/LinkPreview.tsx` | Hold link previews. |
| `src/components/shared/NethersLogo.tsx` | Hold title changes. |
| `src/components/shared/ProviderLogo.tsx` | Hold title changes. |
| `src/components/shared/RepoPicker.tsx` | Hold picker polish. |
| `src/components/shared/Tooltip.tsx` | Hold shared tooltip changes. |
| `src/components/update/UpdateGate.css` | Hold update styling. |
| `src/components/update/UpdateGate.tsx` | Hold release notes and progress changes. Preserve Linux and Android bypass. |
| `src/styles/animations.css` | Hold visual refinements. |
| `src/utils/agentIcons.tsx` | Hold new tool icons. |
| `src/utils/embeddedBrowser.ts` | Hold webview animation and navigation changes. |
| `src/utils/language.ts` | Hold editor language mapping. |
| `src/utils/markdown.tsx` | Keep 2A code block styling. Hold link and file resolution changes. |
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
