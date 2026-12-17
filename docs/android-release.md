# MagNum Android release

The release build uses application ID `com.green.magnum`, supports Android 7.0 or later (API 24), and targets Android 16 (API 36). The sideloading artifact contains the ARM64 (`arm64-v8a`) native library. Version 0.2.10 uses Android version code 2010. Set the version and `bundle.android.versionCode` in `MagNum/src-tauri/tauri.android.conf.json` for each release. Keep the application ID and signing key, and use a code higher than every APK you have distributed under that ID.

## Build the APK

Install Node.js 22.12 or later, stable Rust, JDK 17, and Android SDK command-line tools. Set `JAVA_HOME` and `ANDROID_HOME` to your installations. With those set, run the following in Bash from the repository root.

```bash
export NDK_HOME="$ANDROID_HOME/ndk/26.1.10909125"
export PATH="$JAVA_HOME/bin:$ANDROID_HOME/cmdline-tools/latest/bin:$ANDROID_HOME/platform-tools:$PATH"
sdkmanager --licenses
sdkmanager 'platform-tools' 'platforms;android-36' 'build-tools;36.0.0' 'ndk;26.1.10909125'
rustup target add aarch64-linux-android

cd MagNum
npm ci
npm run android:init -- --ci --skip-targets-install
npm run android:build -- --target aarch64 --split-per-abi --ci
```

Use a fresh checkout for releases. The init command creates the ignored Gradle project, applies SDK 36 and copies the tracked launcher icons. The build scripts disable release code shrinking because Tauri and Wry call JVM methods by name from native code. The Android overlay uses the frontend build hook and excludes the desktop backend. If you reuse a generated project, check for stale content under `app/src/main/assets` before building.

## Sign and verify

For an update, use the keystore and alias that signed the previous APK. Keep the private key and password backed up outside the repository. For a separate distribution signing its first APK, create a key once with `keytool -genkeypair -storetype PKCS12 -keyalg RSA -keysize 3072 -validity 10000 -alias magnum-android -keystore /private/path/magnum-android.p12`.

From `MagNum/`, set `MAGNUM_ANDROID_KEYSTORE` to the private keystore path. `apksigner` will prompt for its password. Use the version in `src-tauri/tauri.android.conf.json` for the release you are building.

```bash
build_tools="$ANDROID_HOME/build-tools/36.0.0"
unsigned=src-tauri/gen/android/app/build/outputs/apk/arm64/release/app-arm64-release-unsigned.apk
version=$(node -p "require('./src-tauri/tauri.android.conf.json').version")
mkdir -p ../release
out=$(mktemp -d "../release/android-$version.XXXXXXXX")
name="MagNum-$version-android-arm64.apk"
work_dir=$(mktemp -d)

"$build_tools/zipalign" -P 16 -f 4 "$unsigned" "$work_dir/aligned.apk"
"$build_tools/apksigner" sign --ks "$MAGNUM_ANDROID_KEYSTORE" \
  --ks-key-alias magnum-android --out "$out/$name" "$work_dir/aligned.apk"
"$build_tools/apksigner" verify --verbose --print-certs "$out/$name"
"$build_tools/zipalign" -c -P 16 4 "$out/$name"
"$build_tools/aapt" dump badging "$out/$name"
(cd "$out" && sha256sum "$name" > "$name.sha256")
rm "$work_dir/aligned.apk"
rmdir "$work_dir"
```

Use `apksigner verify --print-certs` on the last distributed APK and compare the signer certificate SHA-256 digest with the new APK. Confirm the package ID, version name and code, ABI, minimum SDK and target SDK in the metadata before publishing. Extract `lib/arm64-v8a/libmagnum_lib.so` from the APK and run `llvm-readelf -lW` on it. The `LOAD` segments should report `0x4000` alignment. This checks the native library itself in addition to the APK alignment check above.

Test the exact signed release APK on a device before publishing. For an install check, run `adb install -r "$out/$name"` on an ARM64 device with a clean install or a prior release signed with the same key. Launch MagNum and follow the [Android usage guide](android-plan.md).

See the [Android APK signing reference](https://developer.android.com/tools/apksigner) and [APK alignment reference](https://developer.android.com/tools/zipalign) for the signing tools.

## Publish on GitHub

Push the release commit, then create a GitHub Release from that commit with a version tag such as `v0.2.10-android`. Attach the signed APK and its `.sha256` file from the new release subdirectory. List the supported Android version and ABI in the release notes.
