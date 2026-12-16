import { cpSync, readFileSync, writeFileSync } from 'node:fs';

const tauri = new URL('../src-tauri/', import.meta.url);
const app = new URL('gen/android/app/', tauri);
const gradle = new URL('build.gradle.kts', app);
const androidSdk = 36;

let config = readFileSync(gradle, 'utf8');
for (const property of ['compileSdk', 'targetSdk']) {
  const assignment = new RegExp(`^([ \\t]*${property}[ \\t]*=[ \\t]*)\\d+\\b`, 'm');
  if (!assignment.test(config)) {
    throw new Error(`The generated Android Gradle file is missing a numeric ${property}.`);
  }
  config = config.replace(assignment, (_, prefix) => `${prefix}${androidSdk}`);
}
// Tauri and Wry resolve Kotlin classes and methods from native code by name.
const releaseOptimization = /(getByName\("release"\)\s*\{\s*optimization\s*\{\s*enable\s*=\s*)(?:true|false)\b/;
if (!releaseOptimization.test(config)) {
  throw new Error('The generated Android Gradle file is missing the release optimization setting.');
}
config = config.replace(releaseOptimization, (_, prefix) => `${prefix}false`);
writeFileSync(gradle, config);

const manifest = new URL('src/main/AndroidManifest.xml', app);
const icon = 'android:icon="@mipmap/ic_launcher"';
const roundIcon = 'android:roundIcon="@mipmap/ic_launcher_round"';
const manifestXml = readFileSync(manifest, 'utf8');
if (!manifestXml.includes(icon)) {
  throw new Error('The generated Android manifest is missing the launcher icon.');
}
if (!manifestXml.includes(roundIcon)) {
  writeFileSync(manifest, manifestXml.replace(icon, `${icon}\n        ${roundIcon}`));
}
cpSync(new URL('icons/android/', tauri), new URL('src/main/res/', app), { recursive: true });
