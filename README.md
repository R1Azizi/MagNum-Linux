<div align="center">
  <img src="MagNum/public/logo.png" alt="MagNum logo" width="96" height="96" />
  <h1>MagNum</h1>
  <p>A local-first AI coding workspace for Android, Linux, and Windows.</p>
</div>

MagNum connects to your signed-in AI provider and works with a local project. Use chat for questions or give the agent a workspace so it can read files, propose edits, and run supported commands. The app stores chats and workspace state locally. Prompts, selected file contents, and tool output may be sent to the provider you use.

This fork incorporates upstream MagNum 0.2.7. The [Linux sync prerelease](https://github.com/R1Azizi/MagNum-Linux/releases/tag/upstream-0.2.7-sync-ec60313) includes the ChatGPT send and WebKit inspector fixes. The [Android 0.2.10 release](https://github.com/R1Azizi/MagNum-Linux/releases/tag/v0.2.10-android) lets you open the live DeepSeek view while a run is active.

- [Install MagNum 0.2.4 on Linux](#desktop-releases)
- [Install MagNum 0.2.10 on Android](#android)

## Android

The signed **MagNum 0.2.10** APK (`versionCode` **2010**) is for **ARM64 devices (`arm64-v8a`) running Android 7.0 or later**. On Android, you can tap **Open DeepSeek** during a run to watch the live conversation in read-only mode. Tap **Return to MagNum** or use Android Back to return to the app.

1. Download [MagNum 0.2.10 for Android ARM64](https://github.com/R1Azizi/MagNum-Linux/releases/download/v0.2.10-android/MagNum-0.2.10-android-arm64.apk) ([SHA-256 checksum](https://github.com/R1Azizi/MagNum-Linux/releases/download/v0.2.10-android/MagNum-0.2.10-android-arm64.apk.sha256)).
2. Open the APK on your device and allow installation from that source if Android prompts you.
3. Open MagNum, tap **Sign in to DeepSeek**, and sign in with a DeepSeek email account. Tap **Return to MagNum** when finished.
4. Use **Chat only** for a conversation, or use **Workspace** to create or import a folder for agent work. MagNum edits its private working copy of an imported folder. The source folder is preserved.

Android supports plain-text DeepSeek chat, DeepThink, file search and edits with review, and Lua 5.4 commands with live output. Android attachments are still unavailable. Gemini and ChatGPT open in browser tabs. Android checks that an APK update uses the same signing key. Switching from a debug APK to the release generally requires uninstalling the debug APK, which removes its local chats, sign-in, and imported workspaces. Save anything you need before uninstalling.

See the [Android usage guide](docs/android-plan.md) for provider sign-in details, workspace limits, and supported commands. See the [Android release guide](docs/android-release.md) to build, sign, and verify the APK from source.

## Desktop

The desktop app includes the workspace inspector, editor, diff review, terminal, and provider browser. It connects to DeepSeek, Gemini via Google AI Studio, ChatGPT, and Z.ai through a local Chromium-based browser. Desktop uses a local Node backend; Android runs the provider WebView and workspace tools through Tauri plugins.

Install Node.js 22.12 or later, stable Rust, the [Tauri prerequisites for your OS](https://v2.tauri.app/start/prerequisites/), and a supported browser such as Chrome, Chromium, or Edge. On Linux, install Zenity for the folder picker.

```bash
git clone https://github.com/R1Azizi/MagNum-Linux.git
cd MagNum-Linux/MagNum
npm ci
npm ci --prefix src-tauri/resources/backend
npm run tauri dev
```

### Desktop releases

**MagNum 0.2.4 for Linux x86-64 (`amd64`)** passed Debian package installation and AppImage launch checks.

- Download the [Debian package](https://github.com/R1Azizi/MagNum-Linux/releases/download/upstream-0.2.7-sync-ec60313/magnum_0.2.4_amd64.deb) and install it with `sudo apt install ./magnum_0.2.4_amd64.deb`.
- Download the [AppImage](https://github.com/R1Azizi/MagNum-Linux/releases/download/upstream-0.2.7-sync-ec60313/magnum_0.2.4_amd64.AppImage), make it executable with `chmod +x magnum_0.2.4_amd64.AppImage`, and run `./magnum_0.2.4_amd64.AppImage`.

[SHA-256 checksums](https://github.com/R1Azizi/MagNum-Linux/releases/download/upstream-0.2.7-sync-ec60313/SHA256SUMS)

Use a fresh checkout for each release build.

- **Linux.** From `MagNum/`, run `npm ci`, `npm ci --omit=dev --prefix src-tauri/resources/backend`, then `FORCE_FS_BUILD=1 npm run desktop:build`. Tauri builds Debian and AppImage packages under `src-tauri/target/release/bundle/`. Inspect that both `backend/magnum-fs` and `backend/owned-shell` are executable in the package and that the backend JavaScript and Node dependencies are present. The packaged app uses system Node.js and a supported system browser. Launch the installed package and check folder picking and the embedded WebKitGTK browser.
- **Windows.** On a Windows runner with the Tauri prerequisites and PowerShell, run `npm ci --prefix MagNum`, `npm ci --omit=dev --prefix MagNum/src-tauri/resources/backend`, and `npm ci --prefix installer` from the repository root. Run `node build-setup.js` to build the custom `installer/src-tauri/target/release/MagNum-Setup.exe`. The base Tauri config disables stock bundling. The setup script embeds the desktop executable and backend, including Node, `magnum-fs.exe` and `owned-shell.ps1`. For a release, place the existing updater private key at `%USERPROFILE%\.tauri\magnum.key` and provide its password as `TAURI_SIGNING_PRIVATE_KEY_PASSWORD` if needed. Verify that the script produces `MagNum-Setup.exe.sig` for that exact executable. On a Windows runner, test a fresh install and an update from the prior release against the existing updater endpoint and key.

See the [Android release instructions](docs/android-release.md) for APK generation, signing, and upgrade checks.

### Desktop preview

![MagNum workspace and browser inspector](docs/screenshots/preview-1.png)

![MagNum terminal and diff inspector](docs/screenshots/preview-2.png)

## Development

| Path | Purpose |
| --- | --- |
| [`MagNum/src`](MagNum/src) | Shared React and TypeScript interface |
| [`MagNum/src-tauri`](MagNum/src-tauri) | Tauri application and shared Rust workspace tools |
| [`MagNum/src-tauri/android-provider`](MagNum/src-tauri/android-provider) | Android provider WebView, workspace import, and Lua runtime |
| [`MagNum/src-tauri/resources/backend`](MagNum/src-tauri/resources/backend) | Desktop Node backend and provider drivers |
| [`installer`](installer) | Windows installer |

To run the existing JavaScript suites on Linux, install the desktop dependencies above and run the following from `MagNum/`. Chromium-based fixtures default to `/usr/bin/chromium` unless you set `CHROMIUM_PATH`.

```bash
npm run build
node --test --test-concurrency=1 tests/*.test.cjs
```

The [run ownership notes](docs/run-ownership.md) describe how workspace selection, command execution, and cancellation behave during an active run.

## License

MagNum is available under the [MIT License](LICENSE). This repository is based on the [upstream MagNum project](https://github.com/mbbgreen/MagNum).
