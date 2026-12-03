'use strict';

// Per-OS helpers for the desktop backend.

const fsSync = require('node:fs');
const path = require('node:path');
const { exec, execFile, spawn } = require('node:child_process');

const IS_WIN = process.platform === 'win32';
const IS_MAC = process.platform === 'darwin';

// Shell used by tools.js executeCommand. undefined = Node's default
// (cmd.exe on Windows, /bin/sh elsewhere). On Linux/macOS prefer bash, since
// the agent prompt tells the model it is talking to bash.
const commandShell = !IS_WIN && fsSync.existsSync('/bin/bash') ? '/bin/bash' : undefined;

// ---------------------------------------------------------------- terminal

// Runs `cmd` in a fresh shell and, when it finishes, prints the marker line
//   TERM_MARK 'PS1' TERM_MARK <cwd> TERM_MARK <0|1> TERM_MARK
// that server.js termFeed() parses to track cwd and exit status.
function spawnTerminal(cmd, cwd, TERM_MARK) {
  if (IS_WIN) {
    const wrapped = `${cmd}\r\nWrite-Host ('${TERM_MARK}PS1${TERM_MARK}'+(Get-Location).Path+'${TERM_MARK}'+$(if($?){0}else{1})+'${TERM_MARK}')`;
    return spawnOwnedShell(wrapped, cwd, 'terminal', { NO_COLOR: '1' });
  }
  // An EXIT trap prints the marker even after `exit N` or a syntax error.
  // TERM_MARK is passed via the environment so no escaping is needed.
  const trap = `trap '__mg_rc=$?; printf "%sPS1%s%s%s%s%s\\n" "$__MG_M" "$__MG_M" "$PWD" "$__MG_M" "$([ "$__mg_rc" -eq 0 ] && echo 0 || echo 1)" "$__MG_M"' EXIT`;
  return spawnOwnedShell(`${trap}\n${cmd}`, cwd, 'terminal', { NO_COLOR: '1', __MG_M: TERM_MARK });
}

function spawnOwnedShell(command, cwd, mode = 'command', extraEnv = {}) {
  const shell = IS_WIN ? 'powershell.exe' : commandShell || '/bin/sh';
  const args = IS_WIN
    ? ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', path.join(__dirname, 'owned-shell.ps1')]
    : ['-c', command];
  const env = { ...process.env, ...extraEnv };
  if (IS_WIN) Object.assign(env, { MAGNUM_SHELL_INPUT: command, MAGNUM_SHELL_MODE: mode });
  const linux = process.platform === 'linux';
  // Fall back to /bin/sh if the owned-shell supervisor is missing or not
  // executable (e.g. dev trees where build-fs has not run yet).
  let useOwned = linux;
  if (linux) {
    try { fsSync.accessSync(path.join(__dirname, 'owned-shell'), fsSync.constants.X_OK); }
    catch { useOwned = false; }
  }
  const child = spawn(useOwned ? path.join(__dirname, 'owned-shell') : shell,
    useOwned ? [shell, command] : args, {
      cwd, env, detached: !IS_WIN, windowsHide: true, stdio: [useOwned ? 'pipe' : 'ignore', 'pipe', 'pipe']
    });
  let stopped = false;
  function stop() {
    if (stopped || !child.pid) return;
    stopped = true;
    if (useOwned && child.stdin) child.stdin.end();
    else if (IS_WIN) child.kill('SIGKILL');
    else {
      try { process.kill(-child.pid, 'SIGKILL'); }
      catch (err) { if (err.code !== 'ESRCH') throw err; }
    }
  }
  // A background child can outlive its shell and keep its pipes open.
  if (!useOwned && !IS_WIN) child.once('exit', stop);
  let failure;
  child.once('error', err => { failure = err; });
  const done = new Promise(resolve => child.once('close', (code, signal) => resolve({ code, signal, failure })));
  return { child, stop, done };
}

// ------------------------------------------------------------ folder picker

// Resolves stdout of a dialog program, null if cancelled, undefined if the
// program is not installed.
function runDialog(bin, args) {
  return new Promise((resolve) => {
    execFile(bin, args, (err, stdout) => {
      if (err && err.code === 'ENOENT') return resolve(undefined);
      const out = String(stdout || '').trim();
      resolve(!err && out ? out : null);
    });
  });
}

// Resolves the chosen folder, or null if cancelled / no dialog is available.
async function pickFolder() {
  if (IS_WIN) {
    return new Promise((resolve) => {
    const psScript = `
      Add-Type -AssemblyName System.Windows.Forms
      $dialog = New-Object System.Windows.Forms.OpenFileDialog
      $dialog.Title = 'Select Project Folder'
      $dialog.Filter = 'Folders|*.none'
      $dialog.FileName = 'Select This Folder'
      $dialog.CheckFileExists = $false
      $dialog.CheckPathExists = $true
      $dialog.ValidateNames = $false
      $dialog.DereferenceLinks = $false
      if ($dialog.ShowDialog() -eq [System.Windows.Forms.DialogResult]::OK) {
        $selected = [System.IO.Path]::GetDirectoryName($dialog.FileName)
        if (-not $selected) { $selected = $dialog.FileName }
        [Console]::WriteLine($selected)
      }
    `;
    const base64Code = Buffer.from(psScript, 'utf16le').toString('base64');
    exec(`powershell -NoProfile -WindowStyle Hidden -EncodedCommand ${base64Code}`, (err, stdout) => {
      if (err || !stdout.trim()) {
        resolve(null);
      } else {
        resolve(stdout.trim());
      }
    });
    });
  }
  if (IS_MAC) {
    const r = await runDialog('osascript', ['-e', 'POSIX path of (choose folder with prompt "Select Project Folder")']);
    return r ? r.replace(/\/$/, '') || '/' : null;
  }
  let r = await runDialog('zenity', ['--file-selection', '--directory', '--title=Select Project Folder']);
  if (r !== undefined) return r;
  r = await runDialog('kdialog', ['--getexistingdirectory', process.env.HOME || '/', '--title', 'Select Project Folder']);
  return r || null;
}

// ------------------------------------------------------------ file manager

function revealInFileManager(target, { select = false } = {}) {
  const cmd = IS_WIN ? 'explorer.exe' : IS_MAC ? 'open' : 'xdg-open';
  const args = IS_WIN && select ? ['/select,' + path.normalize(target)]
    : [select ? path.dirname(target) : target];
  try {
    const child = spawn(cmd, args, { stdio: 'ignore', detached: true, windowsHide: true });
    child.on('error', () => {});
    child.unref();
  } catch {}
}

// ------------------------------------------------- automation browser window

function runQuiet(bin, args) {
  return new Promise((resolve) => {
    try {
      execFile(bin, args, (err, stdout) => resolve(err ? null : String(stdout || '')));
    } catch { resolve(null); }
  });
}

// state: 0 = hide, 5 = show (the ShowWindowAsync values the Windows code uses).
// Finds the browser processes using the provider's user-data directory and
// minimizes / raises their windows. Linux: xdotool, else wmctrl (X11 or
// XWayland windows only). Anything missing or failing is a silent no-op.
let visibilityQueue = Promise.resolve();
async function setBrowserVisibility(state, profileDir) {
  if (IS_MAC || !profileDir) return;
  const profilePath = path.resolve(profileDir);
  if (IS_WIN) {
    const safeProfile = profilePath.replace(/'/g, "''");
    const psCode = String.raw`
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public class Win32 {
      [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left, Top, Right, Bottom; }
      public delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);
      [DllImport("user32.dll")] public static extern bool EnumWindows(EnumWindowsProc lpEnumFunc, IntPtr lParam);
      [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint lpdwProcessId);
      [DllImport("user32.dll")] public static extern int GetWindowTextLength(IntPtr hWnd);
      [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr hWnd, out RECT lpRect);
      [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr hWnd);
      [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);
      [DllImport("user32.dll")] public static extern bool ShowWindowAsync(IntPtr hWnd, int nCmdShow);
      [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
      [DllImport("user32.dll")] public static extern bool BringWindowToTop(IntPtr hWnd);
      [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
      [DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr hWnd, IntPtr hWndInsertAfter, int X, int Y, int cx, int cy, uint uFlags);
      [DllImport("user32.dll")] public static extern bool AttachThreadInput(uint idAttach, uint idAttachTo, bool fAttach);
      [DllImport("kernel32.dll")] public static extern uint GetCurrentThreadId();
}
"@
$profile = [Regex]::Escape('${safeProfile}')
$profileArg = '(?:^|\s|")--user-data-dir=(?:"' + $profile + '"|' + $profile + '(?=\s|"|$))'
$targetPids = (Get-CimInstance Win32_Process -Filter "Name='msedge.exe' OR Name='chrome.exe' OR Name='chromium.exe'" | Where-Object { $_.CommandLine -match $profileArg } | Select-Object -ExpandProperty ProcessId)
if (!$targetPids) { return }
$found = $false
for ($i=0; $i -lt 20; $i++) {
      $found = $false
      [Win32]::EnumWindows([Win32+EnumWindowsProc]{
          param($hWnd, $lParam)
          $wpid = 0
          [Win32]::GetWindowThreadProcessId($hWnd, [ref]$wpid) | Out-Null
          if ($targetPids -contains $wpid) {
              $len = [Win32]::GetWindowTextLength($hWnd)
              $r = New-Object Win32+RECT
              [Win32]::GetWindowRect($hWnd, [ref]$r) | Out-Null
              $w = $r.Right - $r.Left
              $h = $r.Bottom - $r.Top
              if ($len -gt 0 -and $w -gt 120 -and $h -gt 120) {
                  if (${state} -eq 5) {
                      if ([Win32]::IsIconic($hWnd)) { [Win32]::ShowWindow($hWnd, 9) | Out-Null }
                      else { [Win32]::ShowWindow($hWnd, 5) | Out-Null }
                      $fg = [Win32]::GetForegroundWindow()
                      $fgTid = 0
                      if ($fg -ne [IntPtr]::Zero) { [Win32]::GetWindowThreadProcessId($fg, [ref]$fgTid) | Out-Null }
                      $curTid = [Win32]::GetCurrentThreadId()
                      if ($fgTid -ne 0 -and $fgTid -ne $curTid) { [Win32]::AttachThreadInput($curTid, $fgTid, $true) | Out-Null }
                      [Win32]::SetWindowPos($hWnd, [IntPtr](-1), 0, 0, 0, 0, 0x0001 -bor 0x0002 -bor 0x0040) | Out-Null
                      [Win32]::SetWindowPos($hWnd, [IntPtr](-2), 0, 0, 0, 0, 0x0001 -bor 0x0002 -bor 0x0040) | Out-Null
                      [Win32]::BringWindowToTop($hWnd) | Out-Null
                      [Win32]::SetForegroundWindow($hWnd) | Out-Null
                      if ($fgTid -ne 0 -and $fgTid -ne $curTid) { [Win32]::AttachThreadInput($curTid, $fgTid, $false) | Out-Null }
                  } else {
                      [Win32]::ShowWindowAsync($hWnd, ${state}) | Out-Null
                  }
                  $script:found = $true
              }
          }
          return $true
      }, [IntPtr]::Zero) | Out-Null
      if ($found) { break }
      Start-Sleep -Milliseconds 300
}
`;
    const base64Code = Buffer.from(psCode, 'utf16le').toString('base64');
    const run = visibilityQueue.then(() => new Promise((resolve) => {
      exec(`powershell -NoProfile -WindowStyle Hidden -EncodedCommand ${base64Code}`, { windowsHide: true, timeout: 10000 }, () => resolve());
    }));
    visibilityQueue = run.catch(() => {});
    return run;
  }
  try {
    const show = state === 5;
    const hasXdotool = (await runQuiet('xdotool', ['version'])) !== null;
    const hasWmctrl = !hasXdotool && (await runQuiet('wmctrl', ['-m'])) !== null;
    if (!hasXdotool && !hasWmctrl) return;
    for (let i = 0; i < 20; i++) {
      const candidates = ((await runQuiet('pgrep', ['-f', '--', '--user-data-dir'])) || '').trim().split('\n');
      const pids = new Set(candidates.filter(pid => {
        if (!/^\d+$/.test(pid) || pid === String(process.pid)) return false;
        try {
          const args = fsSync.readFileSync('/proc/' + pid + '/cmdline', 'utf8').split('\0');
          return args.some((arg, index) => arg === '--user-data-dir=' + profilePath ||
            (arg === '--user-data-dir' && args[index + 1] === profilePath));
        } catch { return false; }
      }));
      const ids = [];
      if (hasXdotool) {
        for (const pid of pids) {
          const out = await runQuiet('xdotool', ['search', '--pid', pid]);
          if (out) ids.push(...out.split('\n').map((s) => s.trim()).filter(Boolean));
        }
        for (const id of ids) {
          if (show) await runQuiet('xdotool', ['windowactivate', id]);
          else await runQuiet('xdotool', ['windowminimize', id]);
        }
      } else {
        for (const line of ((await runQuiet('wmctrl', ['-lp'])) || '').split('\n')) {
          const f = line.trim().split(/\s+/);
          if (f.length > 2 && pids.has(f[2])) ids.push(f[0]);
        }
        for (const id of ids) {
          if (show) {
            await runQuiet('wmctrl', ['-i', '-r', id, '-b', 'remove,hidden']);
            await runQuiet('wmctrl', ['-i', '-a', id]);
          } else await runQuiet('wmctrl', ['-i', '-r', id, '-b', 'add,hidden']);
        }
      }
      if (ids.length) break;
      await new Promise((r) => setTimeout(r, 500));
    }
  } catch {}
}

// ----------------------------------------------------------- prompt hints

// Pieces of the agent system prompt that depend on the OS. The Windows values
// reproduce the original prompt text exactly.
const osPromptHint = IS_WIN ? {
  os: 'Windows',
  shell: 'cmd/PowerShell',
  downloader: 'curl or powershell',
  downloadCmd: 'powershell -Command "Invoke-WebRequest -Uri \'https://site.com/file.zip\' -OutFile \'assets/file.zip\'"',
  pathKind: 'Windows',
  pathExample: 'D:\\OtherProject',
} : {
  os: IS_MAC ? 'macOS' : 'Linux',
  shell: 'bash',
  downloader: 'curl or wget',
  downloadCmd: 'curl -L -o \'assets/file.zip\' \'https://site.com/file.zip\'',
  pathKind: IS_MAC ? 'macOS' : 'Linux',
  pathExample: IS_MAC ? '/Users/me/OtherProject' : '/home/me/OtherProject',
};

module.exports = { spawnOwnedShell, commandShell, spawnTerminal, pickFolder, revealInFileManager, setBrowserVisibility, osPromptHint };
