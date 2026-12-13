# Settings and startup handoff for 0.2.7

Task 2A starts at fork `1ea33d3462ed1947ec725324889353a275a4303f`. The previous sync was `990513e`. Review the remaining upstream work against `cddbb5fe3f9053d3fd3707b09fab539fcade9f7e..d071b6f79a9f495a73296a8d4b19ef88ca32b34b`.

## Integrated hunks

Paths in this section are relative to MagNum.

- `src/types/index.ts` and `src/utils/appSettings.ts` carry the supported v1 preferences and bounded appearance values. Keep workspace reads restricted. The upstream migration to system reads was omitted.
- `src/App.tsx`, `src/components/settings/SettingsView.tsx` and `src/i18n/translations.ts` wire English and Persian controls, searchable categories, desktop filters, launch behavior and local preferences. The fork's theme, language, approval, provider and thinking keys remain separate.
- `src/App.css`, `src/components/chat/{EmptyState,ChatInputBar,MessageList}.tsx` and `src/utils/markdown.tsx` apply tips, submission shortcut, chat width, default detail expansion, transparency, zoom, code size and wrapping. The fork already hides desktop tips on Android.
- `src/hooks/useMagNumSocket.ts` and `src-tauri/resources/backend/server.js` synchronize the desktop subset. The engine validates settings.json before restoring a workspace. Clean launch skips that restore without deleting the pointer. The first authenticated execution_state includes settings. The UI seeds missing values from legacy local storage and sends explicit startup changes through update_settings and filters through update_ignored_list. The engine acknowledges persisted state through settings_updated. Appearance stays local. Android keeps restore_android_view and its existing execution and history protocol.
- `src-tauri/resources/backend/tools.js` restricts file reads, directory lists and search roots to the workspace, including resolved targets. These checks do not sandbox terminal commands.

## Remaining upstream work

Hold notification sounds and window attention, queue and interrupt behavior, access notices, provider drivers, editor and file mutations, edit history, command policy changes, research, network settings and indexing. Only code block styling was taken from markdown. Keep the remaining markdown and link behavior for the browser integration. No updater, capability, Android native, installer, binary, overlay, dependency or version changes are included. Future settings must be validated explicitly and supported by the active executor before exposing a control.

## Verification

Run from MagNum. The default environment used Linux, Node 26.13.1, npm 11.20.0 and /usr/bin/chromium. The baseline and candidate used separate worktrees and separate dependency installs. The candidate reused the unchanged native test helpers built from the baseline.

### Baseline

```sh
npm ci --prefer-offline --no-audit --no-fund
npm ci --prefix src-tauri/resources/backend --prefer-offline --no-audit --no-fund
npm run build:fs
npm run build:frontend
node --test --test-concurrency=1 tests/*.test.cjs
node --test --test-name-pattern='Android approval identities' tests/android-deepseek.test.cjs
```

The frontend built. The first serialized run passed 46 of 47 tests. The Android approval identity test timed out waiting for the second review at android-deepseek.test.cjs line 476. It passed unchanged in isolation. Helper compilation overlapped the beginning of the baseline run. No environment blocker prevented testing.

### Candidate

```sh
npm ci --offline --no-audit --no-fund
npm ci --prefix src-tauri/resources/backend --offline --no-audit --no-fund
npm run build:frontend
node --test --test-concurrency=1 tests/*.test.cjs
npm install --prefix /tmp/2a-node --ignore-scripts --no-audit --no-fund --fetch-retries=1 node-linux-x64@22.12.0
/tmp/2a-node/node_modules/node-linux-x64/bin/node --test --test-concurrency=1 tests/settings-startup.test.cjs
PATH=/tmp/2a-node/node_modules/node-linux-x64/bin:$PATH npm run build:frontend
node --test --test-concurrency=1 tests/settings-startup.test.cjs tests/ui-transports.test.cjs
node --test --test-concurrency=1 tests/run-inspection.test.cjs tests/run-ownership.test.cjs
```

The serialized candidate run passed 49/49. It started before the new backend test file was added and included the two new UI cases. The final frontend built with Node 22.12.0. Both backend tests passed with that runtime. The final settings and UI rerun passed 15/15. The final inspection and ownership rerun passed 9/9. Baseline and candidate builds emitted Vite chunk-size and mixed dynamic/static import warnings. Browser tests use Chromium fixtures, including an Android user agent and simulated native IPC. No on-device or installed-package smoke was performed.
