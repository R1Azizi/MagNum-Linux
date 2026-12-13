'use strict';

const path = require('node:path');
const fs = require('node:fs/promises');
const fsSync = require('node:fs');
const http = require('node:http');
const { setTimeout: delay } = require('node:timers/promises');
const { exec, spawn } = require('node:child_process');
const platform = require('./platform');
const { WebSocketServer } = require('ws');
const { remoteProvider, conversationPath, sameConversation, isNewPage, diagnosisStatus, accountIdentity } = require('./conversation-access');
const { launchStealthContext, releaseProviderContext, selectProviderTab, providerSignInTab } = require('./stealth');
const ProjectTools = require('./tools');
const editor = require('./workspace-editor');
const DeepSeekDriver = require('./browser-driver');
const GeminiDriver = require('./gemini-driver');
const ChatGptDriver = require('./chatgpt-driver');
const ZaiDriver = require('./zai-driver');
const CHATGPT_URL = ChatGptDriver.CHATGPT_URL || 'https://chatgpt.com/';
const CHATGPT_LOGIN_URL = ChatGptDriver.CHATGPT_LOGIN_URL || 'https://chatgpt.com/auth/login';
const AI_STUDIO_NEW_CHAT = GeminiDriver.AI_STUDIO_NEW_CHAT || 'https://aistudio.google.com/prompts/new_chat?model=gemini-3.8-flash';
const CodingAgent = require('./agent');
const sessionStore = require('./session-store');
const editStore = require('./edit-store');
const workspaceChanges = require('./git-changes');

const os = require('node:os');
const crypto = require('node:crypto');
const DATA_DIR = process.env.MAGNUM_DATA_DIR || 
  (process.env.APPDATA ? path.join(process.env.APPDATA, 'MagNum') : path.join(os.homedir(), '.magnum'));
const PROFILE_DIR = path.join(DATA_DIR, 'magnum-profile');
const GEMINI_PROFILE_DIR = path.join(DATA_DIR, 'gemini-profile');
const CHATGPT_PROFILE_DIR = path.join(DATA_DIR, 'chatgpt-profile');
const ZAI_PROFILE_DIR = path.join(DATA_DIR, 'zai-profile');
const ATTACH_DIR = path.join(DATA_DIR, 'attachments');
const PORT = parseInt(process.env.MAGNUM_BACKEND_PORT || '5454', 10);
const PORT_FILE = path.join(DATA_DIR, '.backend-port');

async function writePortFile(actualPort) {
  try {
    await fs.mkdir(DATA_DIR, { recursive: true });
    await fs.writeFile(PORT_FILE, String(actualPort), { mode: 0o600 });
    console.log(`🔌 Backend port ${actualPort} written to ${PORT_FILE}`);
  } catch (err) {
    console.error('[FATAL] Could not write port file:', err.message);
  }
}



const WS_SECRET_TOKEN = crypto.randomBytes(32).toString('hex');
const TOKEN_FILE = path.join(DATA_DIR, '.ws-token');

const DEFAULT_IGNORED = ['node_modules', '.git', 'dist', 'build', '.next', 'magnum-profile', 'target', '.kilo', '.clinerules'];
// Only persist settings consumed by the desktop engine. Undefined keys can
// be seeded once from a pre-sync WebView profile.
const SETTINGS_FILE = path.join(DATA_DIR, 'settings.json');
function validPatterns(value) {
  return Array.isArray(value) && value.every(item => typeof item === 'string' && item.length > 0);
}
function loadSettings() {
  const settings = { readAccess: 'workspace' };
  try {
    const saved = JSON.parse(fsSync.readFileSync(SETTINGS_FILE, 'utf8'));
    if (['clean', 'default'].includes(saved?.startupRestore)) settings.startupRestore = saved.startupRestore;
    if (validPatterns(saved?.ignoredPatterns)) settings.ignoredPatterns = saved.ignoredPatterns;
  } catch (error) {
    if (error.code !== 'ENOENT') console.warn('Invalid or unreadable desktop settings, using defaults');
  }
  return settings;
}
let appSettings = loadSettings();
let activeIgnoredList = appSettings.ignoredPatterns ?? [...DEFAULT_IGNORED];

function persistSettings(patch) {
  const next = { ...appSettings, ...patch };
  const temp = SETTINGS_FILE + '.tmp';
  fsSync.writeFileSync(temp, JSON.stringify(next), { mode: 0o600 });
  fsSync.renameSync(temp, SETTINGS_FILE);
  appSettings = next;
  broadcast({ event: 'settings_updated', settings: next });
}
const MAX_PROMPT_ATTACHMENTS = 10;
const PROMPT_CHAR_LIMITS = { deepseek: 65000, gemini: 250000, chatgpt: 65000, zai: 150000 };


async function writeWsTokenFile() {
  try {
    await fs.mkdir(DATA_DIR, { recursive: true });
    
    await fs.writeFile(TOKEN_FILE, WS_SECRET_TOKEN, { mode: 0o600 });
    console.log(`🔐 WebSocket secret token written to ${TOKEN_FILE}`);
  } catch (err) {
    console.error('[FATAL] Could not write WS token file:', err.message);
  }
}


const ALLOWED_ORIGINS = [
  'tauri://localhost',
  'http://tauri.localhost',
  'http://localhost:1420',
  'http://127.0.0.1:1420',
  'http://localhost:1430',
  'http://127.0.0.1:1430'
];


function verifyWebSocketUpgrade(req) {
  
  const origin = req.headers['origin'] || req.headers['sec-websocket-origin'] || '';
  
  
  if (origin && !ALLOWED_ORIGINS.some(allowed => origin.startsWith(allowed))) {
    console.warn(`🛡️ [CSWSH BLOCKED] Invalid Origin: ${origin}`);
    return { ok: false, code: 403, message: 'Forbidden: Invalid Origin' };
  }
  
  
  const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
  const providedToken = url.searchParams.get('token') || '';
  
  const tokenValid = providedToken.length === WS_SECRET_TOKEN.length &&
                     crypto.timingSafeEqual(
                       Buffer.from(providedToken, 'utf8'),
                       Buffer.from(WS_SECRET_TOKEN, 'utf8')
                     );
  
  if (!tokenValid) {
    console.warn(`🛡️ [CSWSH BLOCKED] Invalid or missing token from ${origin || 'unknown'}`);
    return { ok: false, code: 401, message: 'Unauthorized: Invalid token' };
  }
  
  return { ok: true };
}

async function scanWorkspaceTree(baseDir, currentRel = '', maxDepth = 6, ignoredList = activeIgnoredList) {
  const currentFull = path.join(baseDir, currentRel);
  let entries = [];
  try {
    entries = await fs.readdir(currentFull, { withFileTypes: true });
  } catch {
    return [];
  }

  const result = [];
  for (const entry of entries) {
    
    if (entry.isSymbolicLink() || ignoredList.includes(entry.name)) continue;
    
    const entryRel = currentRel ? `${currentRel}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      let children = [];
      if (maxDepth > 0) {
        children = await scanWorkspaceTree(baseDir, entryRel, maxDepth - 1, ignoredList);
      }
      result.push({ name: entry.name, relPath: entryRel, isDir: true, children });
    } else {
      result.push({ name: entry.name, relPath: entryRel, isDir: false });
    }
  }
  return result;
}

let backendListenAttempts = 0;
const BACKEND_LISTEN_MAX_ATTEMPTS = 40; // ~40 * 250ms = up to 10s of retrying the SAME port
const server = http.createServer();

const wss = new WebSocketServer({ noServer: true, maxPayload: 500 * 1024 * 1024 }); 


server.on('upgrade', (req, socket, head) => {
  const verification = verifyWebSocketUpgrade(req);
  if (!verification.ok) {
    socket.write(`HTTP/1.1 ${verification.code} ${verification.message}\r\n\r\n`);
    socket.destroy();
    return;
  }
  
  wss.handleUpgrade(req, socket, head, (ws) => {
    wss.emit('connection', ws, req);
  });
});


process.on('unhandledRejection', (e) => {
  console.error('[FATAL] unhandledRejection:', e && (e.stack || e.message || e));
});
process.on('uncaughtException', (e) => {
  console.error('[FATAL] uncaughtException:', e && (e.stack || e.message || e));
});
server.on('error', (e) => {
  if (e && e.code === 'EADDRINUSE') {
    // Retry the SAME requested port before falling back to a dynamic port.
    // This avoids the race where main.rs frees the port and a stale/zombie
    // process briefly holds it, causing the app to pick a different port
    // while the UI is still reading a stale .backend-port file.
    if (backendListenAttempts < BACKEND_LISTEN_MAX_ATTEMPTS) {
      backendListenAttempts++;
      const delay = 250;
      console.warn(`[WARN] Port ${PORT} busy (attempt ${backendListenAttempts}/${BACKEND_LISTEN_MAX_ATTEMPTS}) — retrying in ${delay}ms...`);
      setTimeout(() => {
        try { server.listen(PORT, '127.0.0.1'); } catch (err) {
          console.error('[FATAL] listen retry threw:', err && err.message);
        }
      }, delay);
      return;
    }
    console.warn(`[WARN] Port ${PORT} still in use after ${BACKEND_LISTEN_MAX_ATTEMPTS} attempts — falling back to dynamic port 0...`);
    server.listen(0, '127.0.0.1');
    return;
  }
  console.error('[FATAL] server error:', e && e.message);
});

let browserContext = null;
let activePage = null;
let geminiContext = null;
let activeGeminiPage = null;
let currentTools = null;
let pendingPatch = null;
let pendingCommand = null;
// The runtime parks other providers and shares one session/workspace. Keep
// this global lease even when the provider/profile identities differ.
let activeRun = null;
// A queued follow-up can consume only the immediately preceding release.
// Navigation, account and workspace operations invalidate it across windows.
let releasedRun = null;

function describeRun(run) {
  return { runId: run.id, provider: run.provider, accountKey: run.accountKey, sessionId: run.sessionId };
}

let loginCheckTimer = null;
let currentSessionId = null;
let currentLang = 'en';
let geminiLoginCheckTimer = null;
let activeProvider = null;          
let deepseekStatus = 'disconnected'; 
let geminiStatus = 'disconnected';
let geminiThinkingLevel = 'medium'; 
let geminiRateCooldownUntil = 0;  
let geminiRateStrike = 0;         
let zaiContext = null;
let activeZaiPage = null;
let zaiStatus = 'disconnected';
let zaiLoginCheckTimer = null;
let zaiThinkingLevel = 'high';
let zaiRateCooldownUntil = 0;
let zaiRateStrike = 0;
let chatgptContext = null;
let activeChatGptPage = null;
let chatgptStatus = 'disconnected';
let chatgptLoginCheckTimer = null;
let chatgptThinkEnabled = true; // ★ Think همیشه پیش‌فرض روشن
let chatgptRateCooldownUntil = 0;
let chatgptRateStrike = 0;

const TERM_MARK = '\u0001';
let termShell = null;
let termCwd = null;
let termRoot = null;
let termLastCode = 0;
let termBuf = '';

function termFeed(chunk, isErr) {
  termBuf += chunk;
  let idx;
  while ((idx = termBuf.indexOf('\n')) >= 0) {
    const line = termBuf.slice(0, idx).replace(/\r$/, '');
    termBuf = termBuf.slice(idx + 1);
    if (line.indexOf(TERM_MARK + 'PS1' + TERM_MARK) === 0) {
      const p = line.split(TERM_MARK);
      termCwd = p[2] || termCwd;
      termLastCode = Number(p[3] || 0);
      continue;
    }
    broadcast({ event: 'terminal_live_output', commandId: termShell?.id, line, isErr });
  }
}

function runTerminalCommand(cmd) {
  if (termShell) {
    broadcast({ event: 'terminal_live_output', commandId: termShell.id, line: tS('cmdAlreadyRunning'), isErr: true });
    return;
  }
  const commandId = crypto.randomUUID();
  broadcast({ event: 'terminal_echo', commandId, cwd: termCwd, command: cmd });
  if (!cmd.trim()) {
    broadcast({ event: 'terminal_prompt', commandId, cwd: termCwd, code: 0 });
    return;
  }
  if (/^(cls|clear|Clear-Host)$/i.test(cmd.trim())) {
    broadcast({ event: 'terminal_clear' });
    broadcast({ event: 'terminal_prompt', commandId, cwd: termCwd, code: 0 });
    return;
  }
  termBuf = '';
  termLastCode = 0;
  let shell;
  try { shell = platform.spawnTerminal(cmd, termCwd, TERM_MARK); }
  catch (err) {
    broadcast({ event: 'terminal_live_output', commandId, line: err.message, isErr: true });
    broadcast({ event: 'terminal_prompt', commandId, cwd: termCwd, code: 1 });
    return;
  }
  shell.id = commandId;
  termShell = shell;
  shell.child.stdout.on('data', d => termFeed(d.toString('utf8'), false));
  shell.child.stderr.on('data', d => termFeed(d.toString('utf8'), true));
  shell.done.then(({ code, failure }) => {
    if (failure) broadcast({ event: 'terminal_live_output', commandId, line: failure.message, isErr: true });
    if (shell.restart) {
      termCwd = currentTools ? currentTools.workspaceDir : process.cwd();
      termRoot = termCwd;
      broadcast({ event: 'terminal_clear' });
    }
    termShell = null;
    broadcast({ event: 'terminal_prompt', commandId, cwd: termCwd, code: code === 0 ? termLastCode : code ?? 1 });
  });
}

const treeSnapshots = new Map();
const SERVER_STRINGS = {
  en: {
    zaiLogin: 'Sign in to Z.ai in your browser, then return to MagNum.',
    zaiNoInput: 'The Z.ai composer is not available yet.',
    needWorkspace: 'Please open a project folder (Workspace) first.',
    syncing: 'Checking and syncing conversation...',
    chatLoaded: 'Chat loaded successfully.',
    syncDone: 'Local conversations refreshed.',
    cfChallenge: 'Security verification is active. Please open the verification window and complete the check.',
    captchaRequired: 'A security verification (CAPTCHA) appeared for DeepSeek. The verification window is open — please complete it and re-send your message.',
    captchaWait: 'Security verification (CAPTCHA) opened in the DeepSeek window — please complete it there to continue automatically.',
    captchaResolved: 'Security verification complete — continuing...',
    suspended: (notice) => `Your DeepSeek account is temporarily restricted (${notice}). Please disconnect and sign in with another account.`,
    notLoggedIn: 'You are not signed in to DeepSeek or your session has expired.',
    noInput: 'Signed in, but the model session is still initializing. Please wait a moment.',
    loading: 'Session is still loading.',
    closed: 'Model session is not active or was closed.',
    ready: 'Connected — DeepSeek is ready.',
    errCheck: (m) => `Connection check error: ${m}`,
    previousPurged: 'Previous conversation was no longer available — started a fresh conversation.',
    geminiGoogleLogin: 'Google sign-in opened for Gemini. Sign in with your Google account and MagNum will connect automatically.',
    geminiNotLoggedIn: 'Gemini is not signed in. Please complete Google sign-in in the opened window.',
    geminiNoInput: 'Gemini session is still initializing. Please wait a moment.',
    geminiReady: 'Connected — Gemini is ready.',
    geminiNotConnected: 'Gemini is not connected. Use the model menu at the bottom of the chat box to connect.',
    chatgptLogin: 'Sign-in opened for ChatGPT. Sign in with your account and MagNum will connect automatically.',
    chatgptNoInput: 'ChatGPT session is still initializing. Please wait a moment.',
    chatgptReady: 'Connected — ChatGPT is ready.',
    chatgptNotConnected: 'ChatGPT is not connected. Use the model menu at the bottom of the chat box to connect.',
    chatgptSessionExpiredTask: 'Message not sent: ChatGPT requires signing in again. Complete sign-in in the opened window, then re-send your message.',
    sessionExpired: 'DeepSeek session expired. The sign-in window is open — sign in again and MagNum will reconnect automatically.',
    sessionExpiredTask: 'Message not sent: DeepSeek requires signing in again. Complete sign-in in the opened window, then re-send your message.',
    reloginDone: 'DeepSeek login confirmed. You can re-send your message now.',
    readyEngine: (p) => `Ready! ${p} is connected.`,
    disconnectedKept: (p) => `Disconnected from ${p}. Your session was kept for quick reconnection.`,
    workspaceLoaded: (name) => `Workspace loaded: ${name}`,
    workspaceScanErr: (m) => `Error scanning project: ${m}`,
    workspaceOpenErr: (m) => `Failed to open workspace: ${m}`,
    scratchReady: 'Scratch workspace ready — you can start from zero.',
    scratchErr: (m) => `Failed to create scratch workspace: ${m}`,
    preparingTask: 'Preparing task...',
    taskStopped: 'Task stopped by user.',
    zaiStopUnconfirmed: 'MagNum stopped locally but could not confirm that Z.ai stopped generating. Check the Z.ai browser.',
    patchApproved: 'Patch approved by user.',
    patchRejected: 'Patch rejected by user.',
    commandApproved: 'Command approved by user.',
    commandRejected: 'Command rejected by user.',
    openBrowserFailed: (m) => `Failed to open window: ${m}`,
    handlerErr: (m) => `Unexpected error: ${m}`,
  },
  fa: {
    zaiLogin: 'در مرورگر وارد حساب Z.ai شوید، سپس به MagNum برگردید.',
    zaiNoInput: 'کادر پیام Z.ai هنوز آماده نیست.',
    needWorkspace: 'لطفاً ابتدا یک پوشه پروژه (\u200FWorkspace\u200F) انتخاب کنید.',
    syncing: 'در حال بررسی و همگام‌سازی گفتگو...',
    chatLoaded: 'گفتگو با موفقیت بارگذاری شد.',
    syncDone: 'تاریخچه گفتگوهای محلی تازه شد.',
    cfChallenge: 'تأییدیه امنیتی \u200FCloudflare\u200F فعال شده است. لطفاً پنجره تأیید را باز کرده و بررسی امنیتی را کامل کنید.',
    captchaRequired: 'تأییدیه امنیتی (کپچا) برای \u200FDeepSeek\u200F ظاهر شد. پنجره تأیید باز شده است؛ پس از تکمیل آن، پیام خود را دوباره ارسال کنید.',
    captchaWait: 'تأییدیه امنیتی (کپچا) در پنجره \u200FDeepSeek\u200F باز شد — لطفاً آن را حل کنید تا مگنوم به‌صورت خودکار ادامه دهد.',
    captchaResolved: 'تأییدیه امنیتی با موفقیت انجام شد — در حال ادامه عملیات...',
    suspended: (notice) => `حساب کاربری \u200FDeepSeek\u200F موقتاً محدود شده است (\u200F${notice}\u200F). لطفاً قطع اتصال کرده و با حساب دیگری وارد شوید.`,
    notLoggedIn: 'وارد حساب کاربری \u200FDeepSeek\u200F نشده‌اید یا نشست شما منقضی شده است.',
    noInput: 'ورود انجام شده است، اما نشست مدل هنوز در حال آماده‌سازی است. چند لحظه صبر کنید.',
    loading: 'نشست هنوز در حال بارگذاری است.',
    closed: 'اتصال با سرویس مدل فعال نیست یا پنجره آن بسته شده است.',
    ready: 'اتصال برقرار است و \u200FDeepSeek\u200F آماده دریافت دستور می‌باشد.',
    errCheck: (m) => `خطا در بررسی اتصال: \u200F${m}\u200F`,
    previousPurged: 'گفتگوی قبلی دیگر در دسترس نبود؛ یک گفتگوی جدید آغاز شد.',
    geminiGoogleLogin: 'پنجره ورود گوگل برای \u200FGemini\u200F باز شد. با حساب گوگل خود وارد شوید تا اتصال به‌طور خودکار برقرار شود.',
    geminiNotLoggedIn: 'حساب \u200FGemini\u200F هنوز وارد نشده است. لطفاً در پنجره بازشده ورود به حساب گوگل را کامل کنید.',
    geminiNoInput: 'نشست \u200FGemini\u200F هنوز در حال آماده‌سازی است. چند لحظه صبر کنید.',
    geminiReady: 'اتصال برقرار است و \u200FGemini\u200F آماده دریافت دستور می‌باشد.',
    geminiNotConnected: 'سرویس \u200FGemini\u200F متصل نیست. از منوی انتخاب مدل در پایین کادر گفتگو اتصال را برقرار کنید.',
    chatgptLogin: 'پنجره ورود برای \u200FChatGPT\u200F باز شد. وارد حساب کاربری خود شوید تا اتصال به‌طور خودکار برقرار شود.',
    chatgptNoInput: 'نشست \u200FChatGPT\u200F هنوز در حال آماده‌سازی است. چند لحظه صبر کنید.',
    chatgptReady: 'اتصال برقرار است و \u200FChatGPT\u200F آماده دریافت دستور می‌باشد.',
    chatgptNotConnected: 'سرویس \u200FChatGPT\u200F متصل نیست. از منوی انتخاب مدل در پایین کادر گفتگو اتصال را برقرار کنید.',
    chatgptSessionExpiredTask: 'پیام ارسال نشد: \u200FChatGPT\u200F به ورود دوباره نیاز دارد. پس از ورود در پنجره بازشده، پیام خود را دوباره بفرستید.',
    sessionExpired: 'نشست \u200FDeepSeek\u200F منقضی شد. پنجره ورود باز شده است؛ دوباره وارد شوید تا اتصال به‌صورت خودکار برقرار شود.',
    sessionExpiredTask: 'پیام ارسال نشد: \u200FDeepSeek\u200F به ورود دوباره نیاز دارد. پس از ورود در پنجره بازشده، پیام خود را دوباره بفرستید.',
    reloginDone: 'ورود دوباره به \u200FDeepSeek\u200F تأیید شد. اکنون می‌توانید پیام خود را دوباره ارسال کنید.',
    readyEngine: (p) => `آماده! اتصال \u200F${p}\u200F برقرار شد.`,
    disconnectedKept: (p) => `اتصال از \u200F${p}\u200F قطع شد. اطلاعات نشست شما برای اتصال سریع بعدی نگه داشته شد.`,
    workspaceLoaded: (name) => `پروژه بارگذاری شد: \u200F${name}\u200F`,
    workspaceScanErr: (m) => `خطا در اسکن پروژه: \u200F${m}\u200F`,
    workspaceOpenErr: (m) => `خطا در باز کردن پروژه: \u200F${m}\u200F`,
    scratchReady: 'محیط خالی پروژه آماده است — می‌توانید از صفر شروع کنید.',
    scratchErr: (m) => `خطا در ایجاد محیط پروژه: \u200F${m}\u200F`,
    preparingTask: 'در حال آماده‌سازی عملیات...',
    taskStopped: 'عملیات توسط کاربر متوقف شد.',
    zaiStopUnconfirmed: 'عملیات در مگنوم متوقف شد، اما توقف پاسخ در Z.ai تأیید نشد. مرورگر Z.ai را بررسی کنید.',
    patchApproved: 'تغییرات توسط کاربر تأیید شد.',
    patchRejected: 'تغییرات توسط کاربر رد شد.',
    commandApproved: 'دستور توسط کاربر تأیید شد.',
    commandRejected: 'دستور توسط کاربر رد شد.',
    openBrowserFailed: (m) => `خطا در باز کردن پنجره: \u200F${m}\u200F`,
    handlerErr: (m) => `خطای غیرمنتظره: \u200F${m}\u200F`,
  }
};
function tS(key, ...args) {
  const table = SERVER_STRINGS[currentLang] || SERVER_STRINGS.en;
  const v = table[key];
  return typeof v === 'function' ? v(...args) : (v || key);
}


const profileDirs = { deepseek: PROFILE_DIR, gemini: GEMINI_PROFILE_DIR, chatgpt: CHATGPT_PROFILE_DIR, zai: ZAI_PROFILE_DIR };
const providerNames = { deepseek: 'DeepSeek', gemini: 'Gemini', chatgpt: 'ChatGPT', zai: 'Z.ai' };
function normalizeProvider(provider) {
  return Object.hasOwn(profileDirs, provider) ? provider : 'deepseek';
}
function profileKey(provider) {
  return JSON.stringify([provider, path.basename(profileDirs[provider])]);
}

const diagnoses = { deepseek: diagnoseSession, gemini: diagnoseGeminiSession, chatgpt: diagnoseChatGptSession, zai: diagnoseZaiSession };
function invalidateUploadedFiles(provider) {
  for (const entry of staging[provider].entries.values()) entry.uploaded = false;
}

function hasUnlinkedHistory(session) {
  return session?.messageCount > 0 && !conversationPath(session.provider, session.deepseekUrl);
}

const unlinkedHistoryDetail = 'MagNum could not recover the provider link for this chat. Your local history is still available.';

async function savedAccess(session) {
  const { provider, deepseekUrl } = session;
  const page = providerPage(provider);
  if (!page || page.isClosed()) return 'disconnected';
  if (session.accountKey && session.accountKey !== profileKey(provider)) return 'denied';
  if (provider === 'zai' && session.accountIdentity) {
    const identity = await accountIdentity(page);
    if (identity && identity !== session.accountIdentity) return 'denied';
  }
  const driver = makeDriver(provider);
  let status;
  if (conversationPath(provider, deepseekUrl)) {
    invalidateUploadedFiles(provider);
    status = await driver.checkConversation(deepseekUrl, diagnoses[provider]);
  } else {
    status = diagnosisStatus(await diagnoses[provider](page));
  }
  if ((session.accountIdentity || provider === 'zai') && (status === 'ready' || status === 'missing')) {
    const identity = await accountIdentity(page);
    if (identity && session.accountIdentity && session.accountIdentity !== identity) return 'denied';
    if (!identity && (status === 'ready' || provider === 'zai')) return 'temporary';
  }
  return status;
}

const TERMINAL_MAX = 400;
const terminalLogs = [];
function logTerminal(line, kind = 'sys') {
  const entry = { line: String(line), kind, ts: Date.now() };
  terminalLogs.push(entry);
  if (terminalLogs.length > TERMINAL_MAX) terminalLogs.shift();
  broadcast({ event: 'terminal_log', line: entry.line, kind: entry.kind, ts: entry.ts });
}

const LAST_WS_FILE = path.join(DATA_DIR, 'last_workspace.json');
async function saveLastWorkspace(p) {
  try {
    await fs.mkdir(DATA_DIR, { recursive: true });
    await fs.writeFile(LAST_WS_FILE, JSON.stringify({ path: p }), 'utf-8');
  } catch {}
}
async function restoreLastWorkspace() {
  if (appSettings.startupRestore === 'clean') return;
  try {
    const raw = await fs.readFile(LAST_WS_FILE, 'utf-8');
    const { path: p } = JSON.parse(raw);
    if (!p) return;
    await fs.access(p);
    currentTools = new ProjectTools(p, activeIgnoredList);
    currentTools.setLogger((line, kind) => logTerminal(line, kind));
    const tree = await scanWorkspaceTree(p);
    broadcast({ event: 'workspace_loaded', workspaceId: currentTools.workspaceId, path: p, tree });
    pushRecentWorkspace(p);
    logTerminal(`Workspace restored: ${p}`, 'sys');
  } catch {}
}

function broadcast(data, except) {
  wss.clients.forEach(client => {
    if (client !== except && client.readyState === 1) client.send(JSON.stringify(data));
  });
}


const RECENT_WS_FILE = path.join(DATA_DIR, 'recent_workspaces.json');
let recentWorkspaces = [];
async function loadRecentWorkspaces() {
  try { recentWorkspaces = JSON.parse(await fs.readFile(RECENT_WS_FILE, 'utf-8')); } catch { recentWorkspaces = []; }
}
async function pushRecentWorkspace(p) {
  recentWorkspaces = [p, ...recentWorkspaces.filter(x => x !== p)].slice(0, 8);
  try {
    await fs.mkdir(DATA_DIR, { recursive: true });
    await fs.writeFile(RECENT_WS_FILE, JSON.stringify(recentWorkspaces, null, 2), 'utf-8');
  } catch {}
  broadcast({ event: 'recent_workspaces', workspaces: recentWorkspaces });
}
loadRecentWorkspaces();

function toggleBrowserVisibility(state = 0, profileName = path.basename(PROFILE_DIR)) {
  const profileDir = Object.values(profileDirs).find(dir => path.basename(dir) === profileName);
  return platform.setBrowserVisibility(state, profileDir);
}



// ── Robust cross-system folder picker (3 native strategies + in-app fallback) ──
const PS_EXE = (() => {
  const root = process.env.SystemRoot || process.env.windir || 'C:\\Windows';
  const abs = path.join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  try { fsSync.accessSync(abs); return abs; } catch { return 'powershell.exe'; }
})();

function runPickerPowerShell(script, timeoutMs = 120000) {
  return new Promise((resolve) => {
    const encoded = Buffer.from(script, 'utf16le').toString('base64');
    // NOTE: no -WindowStyle Hidden (it suppresses the dialog on some machines).
    // windowsHide only hides the console; the GUI dialog still shows.
    exec(
      `"${PS_EXE}" -NoProfile -NonInteractive -STA -ExecutionPolicy Bypass -EncodedCommand ${encoded}`,
      { windowsHide: true, timeout: timeoutMs, maxBuffer: 1024 * 1024 },
      (err, stdout, stderr) => resolve({
        ok: !err,
        out: String(stdout || '').trim(),
        err: err ? (err.message || String(err)) : String(stderr || '').trim()
      })
    );
  });

}

const PS_OWNER = `
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
[System.Windows.Forms.Application]::EnableVisualStyles()
$owner = New-Object System.Windows.Forms.Form
$owner.TopMost = $true
$owner.ShowInTaskbar = $false
$owner.FormBorderStyle = [System.Windows.Forms.FormBorderStyle]::FixedToolWindow
$owner.Size = New-Object System.Drawing.Size(0, 0)
$owner.StartPosition = [System.Windows.Forms.FormStartPosition]::CenterScreen
$owner.Show()
$owner.Activate()
`;

const PS_DIALOG_VISTA = `$ErrorActionPreference='Stop'
try {
${PS_OWNER}
$d = New-Object System.Windows.Forms.OpenFileDialog
$d.Title = 'Select Project Folder'
$d.Filter = 'Folders|*.none'
$d.FileName = 'Select This Folder'
$d.CheckFileExists = $false
$d.CheckPathExists = $true
$d.ValidateNames = $false
$d.DereferenceLinks = $false
$r = $d.ShowDialog($owner)
$owner.Close()
if ($r -eq [System.Windows.Forms.DialogResult]::OK) {
  $p = [System.IO.Path]::GetDirectoryName($d.FileName)
  if (-not $p) { $p = $d.FileName }
  [Console]::Out.WriteLine($p)
} else { [Console]::Out.WriteLine('__CANCEL__') }
} catch { try { $owner.Close() } catch {}; [Console]::Out.WriteLine('__ERROR__' + $_.Exception.Message) }`;

const PS_DIALOG_CLASSIC = `$ErrorActionPreference='Stop'
try {
${PS_OWNER}
$d = New-Object System.Windows.Forms.FolderBrowserDialog
$d.Description = 'Select Project Folder'
$d.ShowNewFolderButton = $true
$r = $d.ShowDialog($owner)
$owner.Close()
if ($r -eq [System.Windows.Forms.DialogResult]::OK -and $d.SelectedPath) {
  [Console]::Out.WriteLine($d.SelectedPath)
} else { [Console]::Out.WriteLine('__CANCEL__') }
} catch { try { $owner.Close() } catch {}; [Console]::Out.WriteLine('__ERROR__' + $_.Exception.Message) }`;

const PS_DIALOG_SHELL = `$ErrorActionPreference='Stop'
try {
  $shell = New-Object -ComObject Shell.Application
  $f = $shell.BrowseForFolder(0, 'Select Project Folder', 0x0050, 0)
  if ($f -and $f.Self) { [Console]::Out.WriteLine($f.Self.Path) }
  else { [Console]::Out.WriteLine('__CANCEL__') }
} catch { [Console]::Out.WriteLine('__ERROR__' + $_.Exception.Message) }`;

async function openNativeFolderDialog() {
  if (process.platform !== 'win32') {
    try {
      const p = await platform.pickFolder();
      if (!p) return { path: null, cancelled: true, error: null };
      return { path: p, cancelled: false, error: null };
    } catch (err) {
      return { path: null, cancelled: false, error: err.message || String(err) };
    }
  }
  const strategies = [PS_DIALOG_VISTA, PS_DIALOG_CLASSIC, PS_DIALOG_SHELL];
  let lastErr = '';
  for (const script of strategies) {
    const r = await runPickerPowerShell(script);
    const lines = (r.out || '').split(/\r?\n/).map(s => s.trim()).filter(Boolean);
    const line = lines[lines.length - 1] || '';
    if (line === '__CANCEL__') return { path: null, cancelled: true, error: null };
    if (line.startsWith('__ERROR__')) { lastErr = line.slice(9); continue; }
    if (line) {
      try {
        const st = await fs.stat(line);
        if (st.isDirectory()) return { path: line, cancelled: false, error: null };
      } catch {}
      lastErr = 'Invalid path returned: ' + line;
      continue;
    }
    lastErr = r.err || 'No output from PowerShell';
  }
  return { path: null, cancelled: false, error: lastErr || 'All native dialog strategies failed' };
}




let embeddedAckResolver = null;
function embeddedRequest(event, payload = {}, timeoutMs = 20000) {
  return new Promise((resolve, reject) => {
    if (embeddedAckResolver) { try { embeddedAckResolver(null); } catch {} }
    const requestId = crypto.randomUUID();
    const timer = setTimeout(() => {
      embeddedAckResolver = null;
      reject(new Error('Embedded browser did not respond. Open the Browser panel once so the in-app webview initializes.'));
    }, timeoutMs);
    embeddedAckResolver = (data) => { clearTimeout(timer); embeddedAckResolver = null; resolve(data); };
    embeddedAckResolver.requestId = requestId;
    broadcast({ event, requestId, ...payload });
  });
}

let latestBrowserPage = { url: '', title: '', text: '' };

server.on('request', async (req, res) => {
  
  if (req.method === 'GET' && req.url === '/api/ws-token') {
    
    const host = req.headers['host'] || '';
    if (!host.startsWith('localhost:') && !host.startsWith('127.0.0.1:')) {
      res.writeHead(403);
      res.end();
      return;
    }
    const origin = req.headers['origin'] || req.headers['sec-websocket-origin'] || '';
    if (origin && !ALLOWED_ORIGINS.some(allowed => origin.startsWith(allowed))) {
      res.writeHead(403);
      res.end();
      return;
    }
    if (origin) {
      res.setHeader('Access-Control-Allow-Origin', origin);
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ token: WS_SECRET_TOKEN }));
    return;
  }

  
  if (req.method === 'GET' && (req.url || '').startsWith('/api/attachment')) {
    const host = req.headers['host'] || '';
    if (!host.startsWith('localhost:') && !host.startsWith('127.0.0.1:')) { res.writeHead(403); res.end(); return; }
    const u = new URL(req.url, `http://${host || 'localhost'}`);
    const token = u.searchParams.get('token') || '';
    const rel = u.searchParams.get('file') || '';
    const okToken = token.length === WS_SECRET_TOKEN.length &&
      crypto.timingSafeEqual(Buffer.from(token, 'utf8'), Buffer.from(WS_SECRET_TOKEN, 'utf8'));
    if (!okToken) { res.writeHead(401); res.end(); return; }
    const root = path.resolve(ATTACH_DIR);
    const full = path.resolve(root, rel);
    if (!full.startsWith(root + path.sep)) { res.writeHead(403); res.end(); return; }
    try {
      const buf = await fs.readFile(full);
      const ext = path.extname(full).toLowerCase();
      const MIME = {
        '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif',
        '.webp': 'image/webp', '.bmp': 'image/bmp', '.avif': 'image/avif', '.svg': 'image/svg+xml',
        '.ico': 'image/x-icon', '.pdf': 'application/pdf',
        '.txt': 'text/plain; charset=utf-8', '.json': 'application/json', '.md': 'text/plain; charset=utf-8',
        '.js': 'text/plain; charset=utf-8', '.ts': 'text/plain; charset=utf-8', '.tsx': 'text/plain; charset=utf-8',
        '.jsx': 'text/plain; charset=utf-8', '.css': 'text/plain; charset=utf-8', '.html': 'text/plain; charset=utf-8',
        '.rs': 'text/plain; charset=utf-8', '.py': 'text/plain; charset=utf-8'
      };
      const origin2 = req.headers['origin'] || '';
      if (origin2 && ALLOWED_ORIGINS.some(o => origin2.startsWith(o))) res.setHeader('Access-Control-Allow-Origin', origin2);
      res.writeHead(200, {
        'Content-Type': MIME[ext] || 'application/octet-stream',
        'Content-Length': buf.length,
        'Cache-Control': 'private, max-age=31536000, immutable',
        'X-Content-Type-Options': 'nosniff'
      });
      res.end(buf);
    } catch { res.writeHead(404); res.end(); }
    return;
  }

  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');

  if (req.method === 'OPTIONS') {
    res.writeHead(204);
    res.end();
    return;
  }

  const requestController = new AbortController();
  res.once('close', () => requestController.abort());

  // ── MCP over HTTP (Phase 2) ──────────────────────────────────────
  if (req.method === 'POST' && req.url === '/mcp') {
    let body = '';
    req.on('data', c => { body += c; if (body.length > 4 * 1024 * 1024) { try { req.destroy(); } catch {} } });
    req.on('end', async () => {
      let msg;
      try { msg = JSON.parse(body || '{}'); }
      catch (e) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }));
        return;
      }
      const reply = async (payload, status = 200) => {
        res.writeHead(status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(payload));
      };
      try {
        if (!currentTools) return reply({ jsonrpc: '2.0', id: msg.id ?? null, error: { code: -32001, message: 'No workspace loaded. Open a project in MagNum first.' } });
        const mcp = require('./mcp-tools');
        if (msg.method === 'initialize') {
          return reply({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'magnum', version: '1.0.0', workspace: currentTools.workspaceDir } } });
        }
        if (msg.method === 'notifications/initialized') { res.writeHead(204); return res.end(); }
        if (msg.method === 'tools/list') {
          return reply({ jsonrpc: '2.0', id: msg.id, result: { tools: mcp.TOOL_DEFS } });
        }
        if (msg.method === 'tools/call') {
          const { name, arguments: args } = msg.params || {};
          const result = await mcp.callTool(currentTools, name, args || {}, requestController.signal);
          return reply({ jsonrpc: '2.0', id: msg.id, result });
        }
        if (msg.method === 'ping') return reply({ jsonrpc: '2.0', id: msg.id, result: {} });
        return reply({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: `Method not found: ${msg.method}` } });
      } catch (err) {
        return reply({ jsonrpc: '2.0', id: msg.id ?? null, error: { code: -32603, message: err.message || String(err) } });
      }
    });
    return;
  }

  if (req.method === 'GET' && req.url === '/mcp/info') {
    try {
      const mcp = require('./mcp-tools');
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        name: 'magnum',
        version: '1.0.0',
        transport: 'http-jsonrpc',
        endpoint: '/mcp',
        workspace: currentTools ? currentTools.workspaceDir : null,
        toolCount: mcp.TOOL_DEFS.length,
        tools: mcp.TOOL_DEFS.map(t => t.name)
      }));
    } catch (e) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: e.message }));
    }
    return;
  }

  // OpenAI-compatible shim (Phase 3)
  if (req.method === "POST" && req.url === "/v1/chat/completions") {
    let body = "";
    req.on("data", c => { body += c; if (body.length > 4 * 1024 * 1024) { try { req.destroy(); } catch {} } });
    req.on("end", async () => {
      const reply = (p, st = 200) => { res.writeHead(st, { "Content-Type": "application/json" }); res.end(JSON.stringify(p)); };
      let payload;
      try { payload = JSON.parse(body || "{}"); } catch { return reply({ error: { message: "Invalid JSON", type: "invalid_request_error" } }, 400); }
      try {
        const mcp = require("./mcp-tools");
        const openaiTools = mcp.TOOL_DEFS.map(t => ({ type: "function", function: { name: t.name, description: t.description, parameters: t.inputSchema } }));
        const mkUsage = (p, c) => ({ prompt_tokens: p || 0, completion_tokens: c || 0, total_tokens: (p || 0) + (c || 0) });
        const mkId = () => "chatcmpl-magnum-" + Date.now() + "-" + Math.random().toString(36).slice(2, 8);
        const now = () => Math.floor(Date.now() / 1000);
        const messages = Array.isArray(payload.messages) ? payload.messages : [];
        const last = messages.length ? messages[messages.length - 1] : null;

        if (!currentTools) {
          return reply({ error: { message: "No workspace loaded. Open a project in MagNum first.", type: "invalid_request_error" } }, 409);
        }

        // ── Native OpenAI tool-calling flow ──────────────────────────
        // Client returns the assistant turn with tool_calls. We execute
        // each one and reply with role:"tool" results, then a final
        // assistant message. This makes /v1/chat/completions usable by
        // any standard OpenAI SDK / Goddot without TOOL_CALL hacks.
        if (last && last.role === "tool") {
          // Collect the last assistant tool_calls that these tool results answer.
          let assistantIdx = -1;
          for (let i = messages.length - 1; i >= 0; i--) {
            if (messages[i].role === "assistant" && Array.isArray(messages[i].tool_calls) && messages[i].tool_calls.length) { assistantIdx = i; break; }
          }
          const calls = assistantIdx !== -1 ? messages[assistantIdx].tool_calls : [];
          const results = [];
          for (const call of calls) {
            const fn = (call && call.function) || {};
            const name = fn.name;
            let args = {};
            try { args = fn.arguments ? JSON.parse(fn.arguments) : {}; } catch (e) { args = {}; }
            let text;
            try {
              const r = await mcp.callTool(currentTools, name, args, requestController.signal);
              text = (r && r.content && r.content[0] && r.content[0].text) || "";
            } catch (e) {
              text = "[ERROR] " + (e.message || String(e));
            }
            results.push({ role: "tool", tool_call_id: call.id || ("call_" + name), name, content: text });
          }
          const content = results.length
            ? results.map(r => `[${r.name}]\n${r.content}`).join("\n\n")
            : "No tool calls to execute.";
          return reply({ id: mkId(), object: "chat.completion", created: now(), model: payload.model || "magnum-agent", choices: [{ index: 0, message: { role: "assistant", content, tool_calls: [] }, finish_reason: "stop" }], usage: mkUsage(0, 0) });
        }

        // Legacy text shortcut (kept for backward compatibility)
        if (last && last.role === "user" && typeof last.content === "string") {
          const m = last.content.match(/^TOOL_CALL:\s*([a-zA-Z_]+)\s*\n?([\s\S]*)$/);
          if (m) {
            let a = {};
            try { a = JSON.parse(m[2] || "{}"); } catch {}
            const r = await mcp.callTool(currentTools, m[1], a, requestController.signal);
            const txt = (r.content && r.content[0] && r.content[0].text) || "";
            return reply({ id: mkId(), object: "chat.completion", created: now(), model: payload.model || "magnum-agent", choices: [{ index: 0, message: { role: "assistant", content: txt }, finish_reason: "stop" }], usage: mkUsage(0, 0) });
          }
        }

        // Tool advertisement / readiness handshake.
        const toolNames = mcp.TOOL_DEFS.map(t => t.name).join(", ");
        const content = messages.length === 0
          ? `MagNum MCP is ready. Tools: ${toolNames}.`
          : `MagNum is ready. Call any tool via native OpenAI tool_calls, or POST /mcp for JSON-RPC. Available tools: ${toolNames}.`;
        return reply({ id: mkId(), object: "chat.completion", created: now(), model: payload.model || "magnum-agent", choices: [{ index: 0, message: { role: "assistant", content, tool_calls: [] }, finish_reason: "stop" }], tools: openaiTools, usage: mkUsage(0, 0) });
      } catch (e) { return reply({ error: { message: e.message || String(e), type: "server_error" } }, 500); }
    });
    return;
  }

  if (req.method === "GET" && (req.url === "/v1/models" || req.url === "/v1/models/")) {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ object: "list", data: [{ id: "magnum-agent", object: "model", owned_by: "magnum", created: Math.floor(Date.now()/1000) }] }));
    return;
  }

  if (req.method === 'POST' && req.url === '/api/browser-sync') {
    let body = '';
    req.on('data', chunk => { body += chunk; });
    req.on('end', () => {
      try {
        const payload = JSON.parse(body);
        const nextUrl = payload.url || latestBrowserPage.url || '';
        const urlChanged = !!payload.url && payload.url !== latestBrowserPage.url;
        const nextText = (payload.text && String(payload.text).trim())
          ? payload.text
          : (urlChanged ? '' : (latestBrowserPage.text || ''));
        latestBrowserPage = {
          url: nextUrl,
          title: payload.title || (urlChanged ? '' : latestBrowserPage.title) || '',
          text: nextText
        };
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
      } catch (e) {
        res.writeHead(400);
        res.end();
      }
    });
    return;
  }

  // ◄◄◄ اضافه شود: کنترل مستقیم و زندهٔ مرورگر تب داخلی
  if (req.method === 'POST' && req.url === '/api/browser-action') {
    let body = '';
    req.on('data', chunk => { body += chunk; });
    req.on('end', async () => {
      try {
        const payload = JSON.parse(body);
        const page = await getEmbeddedWebviewPage();
        if (page) {
          if (payload.action === 'back') {
            await page.goBack().catch(() => {});
          } else if (payload.action === 'forward') {
            await page.goForward().catch(() => {});
          } else if (payload.action === 'reload') {
            await page.reload().catch(() => {});
          } else if (payload.action === 'navigate' && payload.url) {
            await page.goto(payload.url, { waitUntil: 'domcontentloaded', timeout: 20000 }).catch(() => {});
          }
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: true, url: page.url() }));
          return;
        }
        // ★ Linux (WebKitGTK) has no CDP bridge — the frontend performs the
        // navigation itself and reports the resulting URL back. Just ack so
        // embeddedBrowser.ts does not retry the CDP path.
        if (payload.action === 'navigate' && payload.url) {
          latestBrowserPage = { url: payload.url, title: latestBrowserPage.title || '', text: latestBrowserPage.text || '' };
          broadcast({ event: 'embedded_navigated', url: payload.url });
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: true, url: payload.url, via: 'frontend' }));
          return;
        }
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: 'Webview not found' }));
      } catch (e) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: e.message }));
      }
    });
    return;
  }

  // ◄◄◄ دریافت آدرس و عنوان فعلی برای به‌روزرسانی خودکار نوار آدرس
  if (req.method === 'GET' && req.url === '/api/browser-info') {
    try {
      const page = await getEmbeddedWebviewPage();
      if (page) {
        const title = await page.title().catch(() => '');
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ url: page.url(), title }));
        return;
      }
    } catch {}
    res.writeHead(200, { 'Content-Type': 'application/json' });
    const { url, title } = process.platform === 'linux'
      ? latestBrowserPage
      : { url: '', title: '' };
    res.end(JSON.stringify({ url, title }));
    return;
  }

  // Kill-switch: close all Playwright-launched browsers (used on app unload so
  // Chrome/Edge windows spawned by stealth.js never become orphans).
  if (req.method === 'POST' && req.url === '/api/shutdown') {
    try { await gracefulShutdown('api_shutdown'); } catch {}
    try { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ ok: true })); } catch {}
    return;
  }
});

function extractReadableTextFromHtml(html) {
  if (!html) return '';
  return html
    .replace(/<script\b[^<]*(?:(?!<\/script>)<[^<]*)*<\/script>/gi, '')
    .replace(/<style\b[^<]*(?:(?!<\/style>)<[^<]*)*<\/style>/gi, '')
    .replace(/<svg\b[^<]*(?:(?!<\/svg>)<[^<]*)*<\/svg>/gi, '')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/\s+/g, ' ')
    .trim();
}




const { chromium } = require('playwright');

let cdpBrowser = null;


const CDP_PORT = process.env.MAGNUM_CDP_PORT || 9222;


async function getEmbeddedWebviewPage() {
  try {
    if (!cdpBrowser || !cdpBrowser.isConnected()) {
      cdpBrowser = await chromium.connectOverCDP(`http://127.0.0.1:${CDP_PORT}`, { timeout: 3000 });
      cdpBrowser.on('disconnected', () => {
        cdpBrowser = null;
      });
    }

    const contexts = cdpBrowser.contexts();
    for (const ctx of contexts) {
      const pages = ctx.pages();
      for (const p of pages) {
        const rawUrl = p.url() || '';
        const url = rawUrl.toLowerCase();

        // 1. Skip blank / devtools pages
        if (!url || url === 'about:blank' || url.startsWith('devtools://')) {
          continue;
        }

        // ۲. رد کردن قطعی پنجرهٔ اصلی توری بر اساس آدرس
        if (
          url.includes('tauri.localhost') ||
          url.includes('tauri://') ||
          url.includes('localhost:1420') ||
          url.includes('127.0.0.1:1420') ||
          url.endsWith('/index.html')
        ) {
          continue;
        }

        // ۳. رد کردن پنجره اصلی فقط در صورتی که ساختار نرم‌افزار مگنوم (نوار بالا، سایدبار) را داشته باشد
        const isMainMagNumUi = await p.evaluate(() => {
          return Boolean(
            document.querySelector('.installer-container') ||
            document.querySelector('.brand-indicator') ||
            (document.getElementById('root') && document.querySelector('nav'))
          );
        }).catch(() => false);

        if (isMainMagNumUi) {
          continue;
        }

        // Prevent target="_blank" links from opening new windows or escaping to main window
        await p.evaluate(() => {
          if (window.__magnum_nav_hooked) return;
          window.__magnum_nav_hooked = true;
          document.addEventListener('click', (e) => {
            const a = e.target && e.target.closest ? e.target.closest('a') : null;
            if (a && a.href && (a.target === '_blank' || a.target === '_new')) {
              e.preventDefault();
              e.stopPropagation();
              window.location.href = a.href;
            }
          }, true);
          window.open = function(u) {
            if (u) window.location.href = u;
            return window;
          };
        }).catch(() => {});

        return p;
      }
    }
  } catch (err) {
    return null;
  }
  return null;
}

const browserTool = {
  
  async navigate(input) {
    let target = String(input || '').trim();
    if (!target) return { url: '', title: '', text: '' };

    if (!/^https?:\/\//i.test(target) && !target.startsWith('about:')) {
      if (target.includes('.') && !target.includes(' ')) {
        target = 'https://' + target;
      } else {
        target = `https://www.google.com/search?q=${encodeURIComponent(target)}&hl=fa`;
      }
    }

    const page = await getEmbeddedWebviewPage();
    if (page) {
      try {
        await page.goto(target, { waitUntil: 'domcontentloaded', timeout: 20000 });
        // یک مکث کوتاه برای بارگذاری محتوای داینامیک و فریم‌ورک‌های SPA (مثل Next.js دیجی‌کالا)
        await page.waitForTimeout(2000);

        const title = await page.title().catch(() => 'صفحه وب');
        const text = await page.evaluate(() => {
          if (!document.body) return '';
          const t = document.body.innerText || '';
          if (t.trim()) return t;
          const clone = document.body.cloneNode(true);
          clone.querySelectorAll('script, style, noscript, svg, textarea').forEach(el => el.remove());
          return (clone.textContent || '').replace(/[ \t]+/g,' ').replace(/\n{3,}/g,'\n\n').trim();
        }).catch(() => '');

        broadcast({ event: 'embedded_navigated', url: page.url(), title });
        return { url: page.url(), title, text };
      } catch (e) {
        console.warn('CDP Navigate error:', e.message);
      }
    }

    // در صورتی که وب‌ویو هنوز ساخته نشده بود
    try {
      const res = await embeddedRequest('embedded_navigate', { input: target });
      return res || { url: target, title: 'صفحه وب', text: '' };
    } catch {
      return { url: target, title: 'صفحه وب', text: '' };
    }
  },

  
  async readRange(start = 1, end = 150) {
    const page = await getEmbeddedWebviewPage();

    if (!page) {
      // ★ FALLBACK: on Linux the embedded browser is WebKitGTK (no CDP), so `page`
      //   is almost always null. Use the last snapshot pushed by the frontend
      //   via /api/browser-sync instead of giving up.
      const snap = latestBrowserPage || { url: '', title: '', text: '' };
      const snapOpen = !!snap.url && snap.url !== 'about:blank';
      if (snapOpen) {
        const snapLines = String(snap.text || '').split('\n').map(l => l.trim()).filter(Boolean);
        if (snapLines.length) {
          const s2 = Math.max(1, Number(start) || 1);
          const e2 = Math.min(snapLines.length, Number(end) || (s2 + 149));
          const out2 = [];
          for (let i = s2; i <= e2 && i <= snapLines.length; i++) out2.push({ lineNum: i, text: snapLines[i - 1] });
          return {
            url: snap.url,
            title: snap.title || 'صفحه وب',
            totalLines: snapLines.length,
            lines: out2
          };
        }
        return {
          url: snap.url,
          title: snap.title || 'صفحه وب',
          totalLines: 0,
          lines: [{ lineNum: 1, text: 'صفحه در پنل مرورگر بارگذاری شده اما هنوز متنی به بک‌اند نرسیده است. اگر تب تازه باز شده، چند لحظه صبر کن و دوباره read_page بزن؛ در غیر این صورت reload کن.' }]
        };
      }
      return {
        url: 'Embedded Browser',
        title: 'صفحه مرورگر باز نیست',
        totalLines: 0,
        lines: [{ lineNum: 1, text: 'پنل مرورگر فعال نیست یا آدرسی در آن بارگذاری نشده است. لطفاً یک تب در پنل مرورگر باز کنید.' }]
      };
    }

    let pageTitle = 'صفحه وب';
    let rawText = '';
    const currentUrl = page.url();

    try {
      pageTitle = await page.title().catch(() => 'صفحه وب');
      rawText = await page.evaluate(() => {
        if (!document.body) return '';
        const t = document.body.innerText || '';
        if (t.trim()) return t;
        const clone = document.body.cloneNode(true);
        clone.querySelectorAll('script, style, noscript, svg, textarea').forEach(el => el.remove());
        return (clone.textContent || '').replace(/[ \t]+/g,' ').replace(/\n{3,}/g,'\n\n').trim();
      }).catch(() => '');
    } catch (err) {
      rawText = `خطا در خواندن صفحه: ${err.message}`;
    }

    
    const lines = rawText
      .split('\n')
      .map(l => l.trim())
      .filter(l => l.length > 0);

    const s = Math.max(1, Number(start) || 1);
    const e = Math.min(lines.length, Number(end) || (s + 149));
    const out = [];

    for (let i = s; i <= e && i <= lines.length; i++) {
      out.push({ lineNum: i, text: lines[i - 1] });
    }

    return {
      url: currentUrl,
      title: pageTitle,
      totalLines: lines.length,
      lines: out
    };
  },

  async getState() {
    const page = await getEmbeddedWebviewPage();
    if (page) {
      return {
        url: page.url(),
        title: await page.title().catch(() => 'Browser')
      };
    }
    return { url: '', title: '' };
  }
};





const DEEPSEEK_LOGIN_URL = 'https://chat.deepseek.com/sign_in';

async function detectDeepSeekAuthState(page) {
  if (!page || page.isClosed()) return { ok: false, status: 'closed', url: '' };
  try {
    const url = page.url();
    const flags = await page.evaluate(() => {
      const ph = (el) => (el.getAttribute && (el.getAttribute('placeholder') || '')) || '';
      const inputs = Array.from(document.querySelectorAll('input'));
      const phoneOrEmail = inputs.some(i => /phone|email|mobile/i.test(ph(i)));
      const password = inputs.some(i => i.type === 'password' || /password/i.test(ph(i)));
      const codeInput = inputs.some(i => /code|otp|verification/i.test(ph(i)));
      const loginBtn = Array.from(document.querySelectorAll('div[role="button"], button, a')).some(el => {
        const t = (el.innerText || el.textContent || '').trim();
        return /^(log in|sign in|log in with google|continue with google|send code)$/i.test(t);
      });
      const authForm = !!document.querySelector(
        '.ds-auth-form-wrapper, .ds-sign-in-form-wrapper, .ds-sign-in-form__main'
      );
      const rawToken = localStorage.getItem('userToken');
      let hasToken = false;
      if (rawToken) {
        try { const p = JSON.parse(rawToken); hasToken = !!(p && (p.value || p)); }
        catch { hasToken = rawToken.length > 10; }
      }
      const hasChatInput = !!document.querySelector('#chat-input, textarea#chat-input, textarea, [contenteditable="true"]');
      return { phoneOrEmail, password, codeInput, loginBtn, authForm, hasToken, hasChatInput };
    }).catch(() => null);

    if (!flags) return { ok: false, status: 'loading', url };

    const onLoginPage =
      /\/sign_in|\/login/i.test(url) ||
      (flags.phoneOrEmail && (flags.password || flags.codeInput || flags.loginBtn)) ||
      (flags.authForm && (flags.loginBtn || flags.phoneOrEmail || flags.password)) ||
      (!flags.hasToken && flags.loginBtn && !flags.hasChatInput) ||
      (!flags.hasChatInput && flags.authForm);

    if (onLoginPage) return { ok: false, status: 'login_page', url };
    if (!flags.hasChatInput) return { ok: false, status: 'no_input', url };
    return { ok: true, status: 'ready', url };
  } catch (e) {
    return { ok: false, status: 'error', url: '', message: e && e.message };
  }
}

function setProviderPage(provider, context, page) {
  if (provider === 'deepseek') { browserContext = context; activePage = page; }
  if (provider === 'gemini') { geminiContext = context; activeGeminiPage = page; }
  if (provider === 'chatgpt') { chatgptContext = context; activeChatGptPage = page; }
  if (provider === 'zai') { zaiContext = context; activeZaiPage = page; }
}

function providerContext(provider) {
  return provider === 'deepseek' ? browserContext : provider === 'gemini' ? geminiContext : provider === 'zai' ? zaiContext : chatgptContext;
}

function markDisconnected(provider) {
  if (provider === 'deepseek') deepseekStatus = 'disconnected';
  if (provider === 'gemini') geminiStatus = 'disconnected';
  if (provider === 'chatgpt') chatgptStatus = 'disconnected';
  if (provider === 'zai') zaiStatus = 'disconnected';
  if (activeProvider === provider) activeProvider = null;
  broadcastProviders();
}

async function acquireProviderPage(provider, target) {
  const home = { deepseek: 'https://chat.deepseek.com/', gemini: AI_STUDIO_NEW_CHAT, chatgpt: CHATGPT_URL, zai: ZaiDriver.ZAI_URL }[provider];
  let context = providerContext(provider);
  if (!context) {
    context = await launchStealthContext(profileDirs[provider], { headless: false, ...(provider === 'zai' ? { installOverrides: false } : {}) });
    setProviderPage(provider, context, null);
    context.on('close', () => {
      if (providerContext(provider) !== context) return;
      if (provider === 'deepseek' && verificationPage) setDeepSeekVerification(false, verificationPage);
      setProviderPage(provider, null, null);
      markDisconnected(provider);
    });
  }
  const current = providerPage(provider);
  const page = await selectProviderTab(context, new URL(home).hostname, target, current);
  if (page !== current) {
    if (current && verificationPage === current) setDeepSeekVerification(false, current);
    setProviderPage(provider, context, page);
    page.on('close', () => {
      if (providerPage(provider) !== page) return;
      if (verificationPage === page) setDeepSeekVerification(false, page);
      setProviderPage(provider, context, null);
      markDisconnected(provider);
    });
    if (provider === 'deepseek') {
      page.on('framenavigated', frame => {
        if (frame !== page.mainFrame() || !/\/sign_in|\/login/i.test(frame.url())) return;
        if (page !== activePage || activeRun || runtimeWork.size || deepseekStatus !== 'connected') return;
        handleDeepSeekSessionExpired('provider navigation').catch(error => {
          console.warn('DeepSeek sign-in recovery failed:', error.message);
        });
      });
    }
  }
  if (remoteProvider(page.url()) !== provider && !providerSignInTab(page, new URL(home).hostname)) {
    await page.goto(home, { waitUntil: 'domcontentloaded', timeout: 20000 });
  }
  return page;
}

function isVerificationRequired(diag) {
  return diag.status === 'captcha' || diag.status === 'cloudflare';
}

let verificationPage = null;
function setDeepSeekVerification(active, page, run = null) {
  const wasActive = run ? Boolean(run.captchaActive) : verificationPage === page;
  if (wasActive === active) return;
  if (run) run.captchaActive = active;
  else verificationPage = active ? page : null;

  if (active || page === activePage) toggleBrowserVisibility(active ? 5 : 0);
  if (active && page && !page.isClosed()) page.bringToFront().catch(() => {});
  const message = active ? tS('captchaWait') : undefined;
  broadcast({ event: 'captcha_required', ...(run && describeRun(run)), active, message });
  if (active) broadcast({ event: 'agent_status', ...(run && describeRun(run)), text: message });
}

function stopLoginWatchdog() {
  clearInterval(loginCheckTimer);
  loginCheckTimer = null;
}

function startLoginWatchdog() {
  stopLoginWatchdog();
  const timer = setInterval(async () => {
    const page = activePage;
    if (!page || page.isClosed() || (activeProvider && activeProvider !== 'deepseek')) {
      stopLoginWatchdog();
      return;
    }
    if (activeRun || runtimeWork.size) return;
    const diag = await diagnoseSession(page);
    if (timer !== loginCheckTimer || page !== activePage || activeRun || runtimeWork.size) return;
    if (isVerificationRequired(diag)) {
      setDeepSeekVerification(true, page);
      return;
    }
    if (verificationPage === page) setDeepSeekVerification(false, page);
    if (diag.ok) {
      stopLoginWatchdog();
      await switchToBackground(diag);
      if (page === activePage && !activeRun) broadcast({ event: 'agent_status', text: tS('reloginDone') });
    } else if (diag.status === 'suspended') {
      stopLoginWatchdog();
      broadcast({ event: 'error', message: diag.message });
    }
  }, 2500);
  loginCheckTimer = timer;
}

let deepSeekRecoveryRunning = false;
async function handleDeepSeekSessionExpired(source, run = null) {
  if ((activeRun && activeRun !== run) || (activeProvider && activeProvider !== 'deepseek')) return false;
  if (deepSeekRecoveryRunning) return true;
  deepSeekRecoveryRunning = true;
  try {
    const page = activePage;
    if (!page || page.isClosed()) return false;
    const auth = await detectDeepSeekAuthState(page);
    if (page !== activePage || (activeRun && activeRun !== run) || run?.signal.aborted) return false;
    if (auth.status === 'login_page' && !/\/sign_in|\/login/i.test(page.url())) {
      await page.goto(DEEPSEEK_LOGIN_URL, { waitUntil: 'domcontentloaded', timeout: 15000 }).catch(() => {});
    }
    if (page !== activePage || (activeRun && activeRun !== run) || run?.signal.aborted) return false;
    deepseekStatus = 'connecting'; activeProvider = 'deepseek'; broadcastProviders();
    toggleBrowserVisibility(5);
    page.bringToFront().catch(() => {});
    broadcast({ event: 'login_browser_opened', provider: 'deepseek', message: tS('sessionExpired') });
    broadcast({ event: 'agent_status', ...(run && describeRun(run)), text: tS('sessionExpired') });
    logTerminal('DeepSeek requires sign-in (' + source + ').', 'err');
    startLoginWatchdog();
    return true;
  } finally {
    deepSeekRecoveryRunning = false;
  }
}

async function waitForDeepSeekVerification(page, run) {
  const deadline = Date.now() + 180000;
  setDeepSeekVerification(true, page, run);
  try {
    let diag;
    do {
      await delay(800, undefined, { signal: run.signal });
      diag = await diagnoseSession(page);
    } while (Date.now() < deadline && page === activePage && isVerificationRequired(diag));
    return diag;
  } finally {
    setDeepSeekVerification(false, page, run);
  }
}

async function diagnoseSession(page) {
  if (!page || page.isClosed()) {
    return { ok: false, status: 'closed', message: tS('closed') };
  }

  try {
    const url = page.url();
    const title = await page.title().catch(() => '');

    const earlyAuth = await detectDeepSeekAuthState(page);
    if (earlyAuth.status === 'login_page') {
      return { ok: false, status: 'not_logged_in', message: tS('sessionExpired'), url, title };
    }

    
    const isCloudflare = await page.evaluate(() => {
      const bodyText = document.body ? document.body.innerText.trim() : '';
      const hasCfTitle = document.title.includes('Just a moment') || document.title.includes('Attention Required');
      
      
      const stage = document.querySelector('#challenge-stage, #turnstile-wrapper, iframe[src*="challenges.cloudflare.com"]');
      let hasVisibleStage = false;
      if (stage) {
        const r = stage.getBoundingClientRect();
        hasVisibleStage = r.width > 0 && r.height > 0 && stage.offsetParent !== null;
      }
      const hasCfText = /verify you are human|cloudflare ray id|checking your browser|please complete the security verification/i.test(bodyText);
      const isShort = bodyText.length < 400;
      const hasChatInput = !!document.querySelector('#chat-input, textarea#chat-input, textarea, [contenteditable="true"]');
      
      if (hasChatInput) return false;
      return hasCfTitle || hasVisibleStage || (hasCfText && isShort);
    }).catch(() => false);

    if (isCloudflare) {
      return {
        ok: false,
        status: 'cloudflare',
        message: tS('cfChallenge'),
        url,
        title
      };
    }

    
    
    
    
    const suspension = await page.evaluate(() => {
      const kw = /violation of user policies|account has been suspended|temporarily suspended|suspended until/i;
      const bodyText = document.body ? document.body.innerText : '';
      const clone = document.body ? document.body.cloneNode(true) : null;
      if (clone) {
        clone.querySelectorAll(
          '[class*="user-message"], [class*="UserMessage"], [class*="ds-markdown"], [class*="code-block"], pre, code, textarea, [contenteditable="true"]'
        ).forEach(el => el.remove());
      }
      const chromeText = clone ? (clone.innerText || '') : '';
      const inputEl = document.querySelector('#chat-input, textarea#chat-input, textarea, [contenteditable="true"]');
      const composerUsable = !!inputEl && !inputEl.hasAttribute('disabled') && !inputEl.readOnly;
      const match =
        chromeText.match(/Due to violation of user policies[\s\S]*?(?:suspended until [^\n.]+)/i) ||
        bodyText.match(/Due to violation of user policies[\s\S]*?(?:suspended until [^\n.]+)/i);
      return {
        inBody: kw.test(bodyText),
        inChrome: kw.test(chromeText),
        composerUsable,
        notice: match ? match[0] : 'Due to violation of user policies, your account has been suspended.'
      };
    }).catch(() => null);
    if (suspension && suspension.inBody) {
      
      if (!suspension.composerUsable) {
        return { ok: false, status: 'suspended', message: tS('suspended', suspension.notice), url, title };
      }
      
      console.warn('[diagnose] Suspension keywords seen but composer is usable — ignoring chat-history artifact.');
    }

    
    const hasCaptcha = await page.evaluate(() => {
      const isElemTrulyVisible = (el) => {
        if (!el) return false;
        let cur = el;
        while (cur && cur.nodeType === 1) {
          if (cur.getAttribute('aria-hidden') === 'true') return false;
          const s = window.getComputedStyle(cur);
          if (s.display === 'none' || s.visibility === 'hidden' || parseFloat(s.opacity) === 0) return false;
          if (s.zIndex && parseInt(s.zIndex, 10) < 0) return false;
          cur = cur.parentElement;
        }
        const r = el.getBoundingClientRect();
        if (!r || r.width < 10 || r.height < 10) return false;
        const vw = window.innerWidth || 1280;
        const vh = window.innerHeight || 800;
        return r.bottom > 0 && r.right > 0 && r.top < vh && r.left < vw;
      };

      const cfOverlay = document.querySelector('#cf-overlay');
      const dsPrompt = document.querySelector('.ds-hcaptcha-prompt');
      if (isElemTrulyVisible(cfOverlay) || isElemTrulyVisible(dsPrompt)) return true;

      const iframes = Array.from(document.querySelectorAll('iframe'));
      return iframes.some(f => {
        const src = (f.getAttribute('src') || '').toLowerCase();
        const title = (f.getAttribute('title') || '').toLowerCase();
        const isCaptchaSrc = src.includes('hcaptcha.com') || src.includes('challenges.cloudflare.com') || title.includes('hcaptcha') || title.includes('cloudflare');
        if (!isCaptchaSrc) return false;
        const rect = f.getBoundingClientRect();
        if (rect.width < 120 || rect.height < 120) return false;
        return isElemTrulyVisible(f);
      });
    }).catch(() => false);

    if (hasCaptcha) {
      return {
        ok: false,
        status: 'captcha',
        message: tS('captchaRequired'),
        url,
        title
      };
    }

  
  const auth = await detectDeepSeekAuthState(page);
  if (!auth.ok) {
    if (auth.status === 'login_page') return { ok: false, status: 'not_logged_in', message: tS('sessionExpired'), url, title };
    if (auth.status === 'no_input')  return { ok: false, status: 'no_input', message: tS('noInput'), url, title };
    return { ok: false, status: 'loading', message: tS('loading'), url, title };
  }
  return { ok: true, status: 'ready', message: tS('ready'), url, title };
  } catch (err) {
    return { ok: false, status: 'error', message: tS('errCheck', err.message) };
  }
}

async function checkIsLoggedIn(page) {
  if (!page || page.isClosed()) return false;
  try {
    const diag = await diagnoseSession(page);
    return diag.ok && diag.status === 'ready';
  } catch {
    return false;
  }
}

async function switchToBackground(verified) {
  if (loginCheckTimer) {
    clearInterval(loginCheckTimer);
    loginCheckTimer = null;
  }
  const page = activePage;
  const diag = verified || await diagnoseSession(page);
  if (!diag.ok || page !== activePage) return;
  toggleBrowserVisibility(0);
  logTerminal('Browser hidden; engine running in background.', 'sys');
  broadcast({ event: 'logged_in', email: 'DeepSeek Active (Invisible)' });
  broadcast({ event: 'agent_status', text: tS('readyEngine', 'DeepSeek') });
  markConnected('deepseek');
  const dtState = await new DeepSeekDriver(page).getDeepThinkState();
  if (typeof dtState === 'boolean' && page === activePage) {
    broadcast({ event: 'deep_think_status', enabled: dtState });
  }
}

function broadcastProviders() {
  broadcast({ event: 'providers_status', deepseek: deepseekStatus, gemini: geminiStatus, chatgpt: chatgptStatus, zai: zaiStatus, active: activeProvider });
}
async function parkAndCloseDeepSeek() {
  clearStagingState('deepseek');
  stopLoginWatchdog();
  if (verificationPage) setDeepSeekVerification(false, verificationPage);
  if (browserContext) {
    try { await releaseProviderContext(browserContext); } catch {}
    browserContext = null; activePage = null;
  }
  deepseekStatus = 'disconnected';
  broadcast({ event: 'logged_out' });
  logTerminal('DeepSeek parked & closed to free RAM (Gemini takes over).', 'sys');
}
async function parkAndCloseGemini() {
  clearStagingState('gemini');
  if (geminiLoginCheckTimer) { clearInterval(geminiLoginCheckTimer); geminiLoginCheckTimer = null; }
  if (geminiContext) {
    try { await releaseProviderContext(geminiContext); } catch {}
    geminiContext = null; activeGeminiPage = null;
  }
  geminiStatus = 'disconnected';
  broadcast({ event: 'gemini_logged_out' });
  logTerminal('Gemini closed to free RAM (DeepSeek takes over).', 'sys');
}
async function diagnoseGeminiSession(page) {
  if (!page || page.isClosed()) return { ok: false, status: 'closed', message: tS('closed') };
  try {
    const url = page.url();
    const flags = await page.evaluate(() => {
      const onAccounts = location.href.includes('accounts.google.com');
      const hasGoogleEmailInput = !!document.querySelector('input#identifierId, input[type="email"][name="identifier"], input[aria-label="Email or phone"]');
      const hasSignIn = Array.from(document.querySelectorAll('button, a')).some(el => {
        const t = (el.innerText || '').trim();
        return t === 'Sign in' || t === 'Sign in to save activity';
      });
      const hasInput = !!document.querySelector(
        'textarea[placeholder*="Start typing"], ms-prompt-textarea textarea, textarea[aria-label*="prompt" i], div[contenteditable="true"][role="textbox"], textarea'
      );
      return { onAccounts, hasGoogleEmailInput, hasSignIn, hasInput };
    }).catch(() => null);
    if (!flags) return { ok: false, status: 'loading', message: tS('loading'), url };
    if (flags.onAccounts || flags.hasGoogleEmailInput) return { ok: false, status: 'google_login', message: tS('geminiGoogleLogin'), url };
    if (flags.hasSignIn) return { ok: false, status: 'not_logged_in', message: tS('geminiNotLoggedIn'), url };
    if (!flags.hasInput) return { ok: false, status: 'no_input', message: tS('geminiNoInput'), url };
    return { ok: true, status: 'ready', message: tS('geminiReady'), url };
  } catch (err) {
    return { ok: false, status: 'error', message: tS('errCheck', err.message) };
  }
}
function switchGeminiToBackground() {
  toggleBrowserVisibility(0, path.basename(GEMINI_PROFILE_DIR));
  logTerminal('Gemini hidden; engine running in background.', 'sys');
  broadcast({ event: 'agent_status', text: 'Ready! Gemini invisible engine active.' });
}

function markConnected(provider) {
  if (provider === 'deepseek') deepseekStatus = 'connected';
  if (provider === 'gemini') geminiStatus = 'connected';
  if (provider === 'chatgpt') chatgptStatus = 'connected';
  if (provider === 'zai') zaiStatus = 'connected';
  activeProvider = provider;
  broadcastProviders();
}

async function prepareProviderPage(provider, target) {
  if (provider !== 'deepseek' && browserContext) await parkAndCloseDeepSeek();
  if (provider !== 'gemini' && geminiContext) await parkAndCloseGemini();
  if (provider !== 'chatgpt' && chatgptContext) await parkAndCloseChatGpt();
  if (provider !== 'zai' && zaiContext) await parkAndCloseZai();
  return acquireProviderPage(provider, target);
}

// Wait only for a loading composer. Never promote a replaced page or
// turn a login, verification challenge or access failure into a retry.
async function waitForProviderSettle(provider, page) {
  const deadline = Date.now() + 6000;
  while (page && page === providerPage(provider) && !page.isClosed() && !shuttingDown) {
    const diag = await diagnoses[provider](page);
    if (page !== providerPage(provider) || page.isClosed() || shuttingDown) break;
    if (!['loading', 'no_input'].includes(diag.status) || Date.now() >= deadline) return diag;
    await delay(350);
  }
  return { ok: false, status: 'closed' };
}

async function ensureProviderConnected(provider) {
  const page = await prepareProviderPage(provider);
  if (providerConnected(provider)) return { ok: true };

  if (provider === 'zai') {
    const diag = await waitForProviderSettle(provider, page);
    if (diag.status === 'closed') return diag;
    if (diag.ok && page === activeZaiPage) {
      markConnected('zai');
      await flushStaging('zai').catch(() => {});
      return diag;
    }
    if (page === activeZaiPage && !page?.isClosed()) {
      await showZaiSignIn(page, diag);
    }
    return diag;
  }

  if (provider === 'chatgpt') {
    const diag = await waitForProviderSettle(provider, page);
    if (diag.status === 'closed') return diag;
    if (diag.ok) {
      // Clear any leftover draft on a fresh chat page.
      if (isNewPage('chatgpt', activeChatGptPage.url())) {
        await new ChatGptDriver(activeChatGptPage).clearComposer().catch(() => {});
      }
      chatgptStatus = 'connected'; activeProvider = 'chatgpt'; broadcastProviders();
      await new ChatGptDriver(activeChatGptPage).setThinkEnabled(chatgptThinkEnabled).catch(() => {});
      await flushStaging('chatgpt').catch(() => {});
      return { ok: true };
    }
    chatgptStatus = 'connecting'; activeProvider = 'chatgpt'; broadcastProviders();
    if (diag.status === 'not_logged_in') {
      try { await activeChatGptPage.goto(CHATGPT_LOGIN_URL, { waitUntil: 'domcontentloaded', timeout: 20000 }); } catch {}
    }
    toggleBrowserVisibility(5, path.basename(CHATGPT_PROFILE_DIR));
    broadcast({ event: 'login_browser_opened', provider: 'chatgpt', message: diag.message });
    broadcast({ event: 'agent_status', text: diag.message });
    startChatGptLoginWatchdog();
    return { ok: false, status: diag.status, message: diag.message };
  }

  if (provider === 'gemini') {
    const diag = await waitForProviderSettle(provider, page);
    if (diag.status === 'closed') return diag;
    if (diag.ok) { geminiStatus = 'connected'; activeProvider = 'gemini'; broadcastProviders(); await flushStaging('gemini').catch(() => {}); return { ok: true }; }
    geminiStatus = 'connecting'; activeProvider = 'gemini'; broadcastProviders();
    toggleBrowserVisibility(5, path.basename(GEMINI_PROFILE_DIR));
    broadcast({ event: 'login_browser_opened', provider: 'gemini', message: diag.message });
    broadcast({ event: 'agent_status', text: diag.message });
    if (geminiLoginCheckTimer) clearInterval(geminiLoginCheckTimer);
    geminiLoginCheckTimer = setInterval(async () => {
      if (!activeGeminiPage || activeGeminiPage.isClosed()) { clearInterval(geminiLoginCheckTimer); geminiLoginCheckTimer = null; return; }
      const page = activeGeminiPage;
      const d = await diagnoseGeminiSession(page);
      if (page !== activeGeminiPage) return;
      if (d.ok) {
        clearInterval(geminiLoginCheckTimer); geminiLoginCheckTimer = null;
        geminiStatus = 'connected'; activeProvider = 'gemini'; broadcastProviders();
        await flushStaging('gemini').catch(() => {});
        broadcast({ event: 'gemini_logged_in', message: d.message });
        switchGeminiToBackground();
      }
    }, 3000);
    return { ok: false, status: diag.status, message: diag.message };
  }

  const deadline = Date.now() + 5000;
  let diag = await diagnoseSession(page);
  while (page === activePage && ['loading', 'no_input'].includes(diag.status) && Date.now() < deadline) {
    await delay(350);
    diag = await diagnoseSession(page);
  }
  if (diag.ok) { deepseekStatus = 'connected'; activeProvider = 'deepseek'; broadcastProviders(); await flushStaging('deepseek').catch(() => {}); return { ok: true }; }
  deepseekStatus = 'connecting'; activeProvider = 'deepseek'; broadcastProviders();
  if (diag.status === 'not_logged_in' || diag.status === 'login_page') {
    await handleDeepSeekSessionExpired('ensure_provider');
    return { ok: false, status: diag.status, message: tS('sessionExpired') };
  }
  if (isVerificationRequired(diag)) setDeepSeekVerification(true, page);
  else if (diag.status === 'suspended') broadcast({ event: 'error', message: diag.message });
  else {
    toggleBrowserVisibility(5);
    broadcast({ event: 'login_browser_opened', provider: 'deepseek', message: diag.message });
  }
  if (diag.status !== 'suspended') startLoginWatchdog();
  return { ok: false, status: diag.status, message: diag.message };
}

async function parkAndCloseChatGpt() {
  clearStagingState('chatgpt');
  if (chatgptLoginCheckTimer) { clearInterval(chatgptLoginCheckTimer); chatgptLoginCheckTimer = null; }
  if (chatgptContext) {
    try { await releaseProviderContext(chatgptContext); } catch {}
    chatgptContext = null; activeChatGptPage = null;
  }
  chatgptStatus = 'disconnected';
  if (activeProvider === 'chatgpt') activeProvider = null;
  broadcast({ event: 'chatgpt_logged_out' });
  logTerminal('ChatGPT closed to free RAM.', 'sys');
}

async function diagnoseChatGptSession(page) {
  if (!page || page.isClosed()) return { ok: false, status: 'closed', message: tS('closed') };
  try {
    const st = await new ChatGptDriver(page).getAuthState();
    const url = st.url || page.url();
    if (st.status === 'closed') return { ok: false, status: 'closed', message: tS('closed'), url };
    if (st.status === 'captcha') return { ok: false, status: 'captcha', message: tS('cfChallenge'), url };
    if (st.status === 'login_page') return { ok: false, status: 'not_logged_in', message: tS('chatgptLogin'), url };
    if (st.status === 'no_input') return { ok: false, status: 'no_input', message: tS('chatgptNoInput'), url };
    if (st.status === 'loading') return { ok: false, status: 'loading', message: tS('loading'), url };
    return { ok: true, status: 'ready', message: tS('chatgptReady'), url };
  } catch (err) {
    return { ok: false, status: 'error', message: tS('errCheck', err.message) };
  }
}

function switchChatGptToBackground() {
  toggleBrowserVisibility(0, path.basename(CHATGPT_PROFILE_DIR));
  logTerminal('ChatGPT hidden; engine running in background.', 'sys');
  broadcast({ event: 'agent_status', text: 'Ready! ChatGPT invisible engine active.' });
}

function startChatGptLoginWatchdog() {
  if (chatgptLoginCheckTimer) clearInterval(chatgptLoginCheckTimer);
  chatgptLoginCheckTimer = setInterval(async () => {
    if (!activeChatGptPage || activeChatGptPage.isClosed()) { clearInterval(chatgptLoginCheckTimer); chatgptLoginCheckTimer = null; return; }
    const page = activeChatGptPage;
    const d = await diagnoseChatGptSession(page);
    if (page !== activeChatGptPage) return;
    if (d.ok) {
      clearInterval(chatgptLoginCheckTimer); chatgptLoginCheckTimer = null;
      chatgptStatus = 'connected'; activeProvider = 'chatgpt';
      broadcastProviders();
      await flushStaging('chatgpt').catch(() => {});
      broadcast({ event: 'chatgpt_logged_in', message: d.message });
      switchChatGptToBackground();
      await new ChatGptDriver(activeChatGptPage).setThinkEnabled(chatgptThinkEnabled).catch(() => {});
      // Clear any leftover draft on a fresh chat page after login.
      if (!/chatgpt\.com\/c\//.test(activeChatGptPage.url())) {
        new ChatGptDriver(activeChatGptPage).clearComposer().catch(() => {});
      }
    }
  }, 3000);
}

async function parkAndCloseZai() {
  clearStagingState('zai');
  clearInterval(zaiLoginCheckTimer);
  zaiLoginCheckTimer = null;
  const context = zaiContext;
  setProviderPage('zai', null, null);
  if (context) await releaseProviderContext(context).catch(() => {});
  markDisconnected('zai');
  broadcast({ event: 'zai_logged_out' });
}

async function diagnoseZaiSession(page) {
  const { status, url } = await new ZaiDriver(page).getAuthState();
  const messages = {
    sign_in: tS('zaiLogin'), login_page: tS('zaiLogin'), captcha: tS('cfChallenge'),
    ready: tS('readyEngine', 'Z.ai'), closed: tS('closed'), loading: tS('loading'),
    no_input: tS('zaiNoInput')
  };
  const verified = status === 'ready' && await accountIdentity(page);
  const state = status === 'ready' && !verified ? 'login_page' : status;
  return { ok: Boolean(verified), status: state, url, message: messages[state] || tS('loading') };
}

async function showZaiSignIn(page, diag) {
  if (!page || page.isClosed() || page !== activeZaiPage) return;
  if (diag.status === 'login_page' && remoteProvider(page.url()) === 'zai' &&
      !/^\/auth(?:\/|$)/.test(new URL(page.url()).pathname)) {
    await page.goto(ZaiDriver.ZAI_LOGIN_URL, { waitUntil: 'domcontentloaded', timeout: 20000 }).catch(() => {});
  }
  if (page !== activeZaiPage || page.isClosed()) return;
  zaiStatus = 'connecting';
  activeProvider = 'zai';
  broadcastProviders();
  toggleBrowserVisibility(5, path.basename(ZAI_PROFILE_DIR));
  await page.bringToFront().catch(() => {});
  broadcast({ event: 'login_browser_opened', provider: 'zai', message: diag.message });
  clearInterval(zaiLoginCheckTimer);
  let checking = false;
  const timer = setInterval(async () => {
    if (page !== activeZaiPage || page.isClosed()) { clearInterval(timer); return; }
    if (checking || activeRun || runtimeWork.size) return;
    checking = true;
    try {
      const result = await diagnoseZaiSession(page);
      if (!result.ok || page !== activeZaiPage || zaiLoginCheckTimer !== timer || activeRun || runtimeWork.size) return;
      clearInterval(timer);
      zaiLoginCheckTimer = null;
      markConnected('zai');
      broadcast({ event: 'zai_logged_in', message: result.message });
      broadcast({ event: 'agent_status', text: result.message });
    } finally { checking = false; }
  }, 3000);
  zaiLoginCheckTimer = timer;
}

// ═══════════ ATTACHMENT PRE-STAGING (pre-upload on file drop) ═══════════
const STAGE_DIR = path.join(ATTACH_DIR, '_staged');
const staging = {
  deepseek: { entries: new Map(), queue: Promise.resolve() },
  gemini:   { entries: new Map(), queue: Promise.resolve() },
  chatgpt:  { entries: new Map(), queue: Promise.resolve() },
  zai:      { entries: new Map(), queue: Promise.resolve() }
};
function enqueueStaging(provider, fn) {
  const st = staging[provider];
  if (!st) return Promise.resolve();
  const run = st.queue.then(fn).catch(e => console.warn(`[staging:${provider}]`, e && e.message));
  st.queue = run;
  return run;
}
async function waitStagingIdle(provider, timeoutMs = 180000) {
  const st = staging[provider];
  if (!st) return Promise.resolve();
  let timer;
  try {
    await Promise.race([st.queue, new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('Attachment staging timed out')), timeoutMs);
    })]);
  } finally {
    clearTimeout(timer);
  }
}
function providerPage(provider) {
  return provider === 'gemini' ? activeGeminiPage
    : provider === 'chatgpt' ? activeChatGptPage : provider === 'zai' ? activeZaiPage : activePage;
}
function providerConnected(provider) {
  const page = providerPage(provider);
  const status = provider === 'gemini' ? geminiStatus : provider === 'chatgpt' ? chatgptStatus : provider === 'zai' ? zaiStatus : deepseekStatus;
  return Boolean(page && !page.isClosed() && status === 'connected');
}
function makeDriver(provider) {
  const page = providerPage(provider);
  if (!page || page.isClosed()) return null;
  return provider === 'gemini' ? new GeminiDriver(page)
    : provider === 'chatgpt' ? new ChatGptDriver(page) : provider === 'zai' ? new ZaiDriver(page) : new DeepSeekDriver(page);
}
async function saveStagedFile(provider, att) {
  const base64Data = String(att.base64 || '').replace(/^data:[^;]+;base64,/, '');
  const buf = Buffer.from(base64Data, 'base64');
  const hash = crypto.createHash('sha1').update(buf).digest('hex').slice(0, 16);
  const dir = path.join(STAGE_DIR, provider);
  await fs.mkdir(dir, { recursive: true });
  const safeName = String(att.name || 'file').replace(/[\\/:*?"<>|]/g, '_').slice(-120) || 'file';
  let fileName = `${hash}-${safeName}`;
  let full = path.join(dir, fileName);
  try { await fs.access(full); }
  catch {
    const ext = path.extname(safeName);
    fileName = `${hash}-${Date.now().toString(36)}${ext}`;
    full = path.join(dir, fileName);
    await fs.writeFile(full, buf);
  }
  return { hash, path: full, name: att.name || safeName, size: att.size || buf.length, type: att.type || '' };
}
async function canStageToProvider(provider) {
  if (!providerConnected(provider)) return false;
  if (provider !== 'zai') return true;
  const page = activeZaiPage;
  const session = currentSessionId && sessionStore.loadSession(currentSessionId);
  if (!session) return isNewPage('zai', page.url()) && Boolean(await accountIdentity(page));
  if (session.provider !== 'zai' || !sameConversation('zai', session.deepseekUrl, page.url()) ||
      !session.accountIdentity || (session.accountKey && session.accountKey !== profileKey('zai'))) return false;
  return session.accountIdentity === await accountIdentity(page);
}

async function stageOneAttachment(provider, att) {
  if (!att || !att.id || !att.base64) return;
  const st = staging[provider];
  const existing = st.entries.get(att.id);
  if (existing && (existing.status === 'ready' || existing.status === 'uploaded')) return;
  if (provider === 'zai' && !existing && st.entries.size >= MAX_PROMPT_ATTACHMENTS) return;
  const saved = await saveStagedFile(provider, att);
  const entry = { id: att.id, ...saved, status: 'queued', uploaded: false };
  st.entries.set(att.id, entry);
  if (!await canStageToProvider(provider)) {
    logTerminal(`Attachment queued for ${provider}: ${entry.name}`, 'sys');
    return;
  }
  const driver = makeDriver(provider);
  if (!driver) return;
  broadcast({ event: 'agent_status', text: `Uploading ${entry.name} to ${provider}…` });
  await driver.uploadFiles([entry.path]);
  entry.uploaded = true;
  entry.status = 'uploaded';
  logTerminal(`Pre-uploaded to ${provider}: ${entry.name}`, 'sys');
}
async function flushStaging(provider) {
  return enqueueStaging(provider, async () => {
    if (!await canStageToProvider(provider)) return;
    const pending = Array.from(staging[provider].entries.values()).filter(e => !e.uploaded);
    if (!pending.length) return;
    const driver = makeDriver(provider);
    if (!driver) return;
    try {
      await driver.uploadFiles(pending.map(e => e.path));
      for (const e of pending) { e.uploaded = true; e.status = 'uploaded'; }
      logTerminal(`Flushed ${pending.length} queued attachment(s) to ${provider}.`, 'sys');
      broadcast({ event: 'agent_status', text: `${pending.length} queued attachment(s) uploaded to ${provider}.` });
    } catch (e) { console.warn(`[staging:${provider}] flush failed:`, e && e.message); }
  });
}
function clearStagingState(provider) {
  const st = staging[provider];
  if (!st) return;
  for (const e of st.entries.values()) { try { fsSync.unlinkSync(e.path); } catch {} }
  st.entries.clear();
}
function stagedFileLabel(provider, entry) {
  return provider === 'zai' || provider === 'chatgpt' ? path.basename(entry.path) : entry.name;
}

async function clearProviderStaging(provider, { cleanPage = true } = {}) {
  const st = staging[provider];
  if (!st) return;
  const uploaded = Array.from(st.entries.values()).filter(e => e.uploaded);
  if (cleanPage && uploaded.length) {
    const driver = makeDriver(provider);
    if (driver && typeof driver.clearStagedMedia === 'function') {
      try { await driver.clearStagedMedia(uploaded.map(e => stagedFileLabel(provider, e))); } catch {}
    }
  }
  clearStagingState(provider);
}
async function unstageOne(provider, id) {
  const st = staging[provider];
  const entry = st && st.entries.get(id);
  if (!entry) return;
  st.entries.delete(id);
  if (entry.uploaded) {
    const driver = makeDriver(provider);
    if (driver && typeof driver.clearStagedMedia === 'function') {
      try { await driver.clearStagedMedia([stagedFileLabel(provider, entry)]); } catch {}
    }
  }
  try { await fs.unlink(entry.path); } catch {}
}
(async () => {
  try {
    const root = STAGE_DIR;
    if (!fsSync.existsSync(root)) return;
    for (const prov of fsSync.readdirSync(root)) {
      const dir = path.join(root, prov);
      for (const f of fsSync.readdirSync(dir)) {
        const full = path.join(dir, f);
        try { if (Date.now() - fsSync.statSync(full).mtimeMs > 24 * 3600 * 1000) fsSync.unlinkSync(full); } catch {}
      }
    }
  } catch {}
})();
// ►►► END STAGING

function activityChanged(run) {
  broadcast({ event: 'run_activity_changed', activityRunId: run.id, sessionId: run.sessionId, provider: run.provider });
}

function runStep(run, step) {
  sessionStore.setRunStep(run.id, step.slice(0, 1200));
  activityChanged(run);
}

const toolSteps = {
  execute_command: 'Running command', patch_file: 'Applying patches', create_file: 'Writing file',
  read_file: 'Reading file', read_files: 'Reading files', continue_reading: 'Reading next file segment',
  search_code: 'Searching code', list_dir: 'Listing directory', browse_web: 'Opening page', read_page: 'Reading page'
};

function recordActivity(run, type, fields = {}, step) {
  const { action, target, status, message, exitCode, signal, output, editId } = fields;
  sessionStore.addRunActivity(run.id, {
    type, action, target: typeof target === 'string' ? target.slice(0, 1000) : undefined, status,
    message: typeof message === 'string' ? message.slice(0, 1000) : undefined,
    exitCode, signal, output, editId
  });
  if (step && !run.signal.aborted) runStep(run, step);
  else activityChanged(run);
}

function attachRunToSession(run, sessionId) {
  if (run.sessionId === sessionId) return;
  sessionStore.attachRun(run.id, sessionId);
  run.sessionId = sessionId;
  activityChanged(run);
}

async function workspaceFile(workspace, filename) {
  if (typeof filename !== 'string' || !filename || path.isAbsolute(filename)) return null;
  try {
    const root = await fs.realpath(workspace);
    const resolved = await fs.realpath(path.resolve(root, filename));
    const relative = path.relative(root, resolved);
    if (!relative || relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative)) return null;
    const stat = await fs.stat(resolved);
    return stat.isFile() ? { resolved, size: stat.size } : null;
  } catch {
    return null;
  }
}

async function executePrompt(data, run) {
  const provider = run.provider;
  const limit = PROMPT_CHAR_LIMITS[provider];
  if (typeof data.prompt !== 'string') throw new Error('A text prompt is required.');
  if (data.prompt.length > limit) {
    const name = providerNames[provider];
    const message = currentLang === 'fa'
      ? `طول پیام (${data.prompt.length}) از سقف مجاز ${name} (${limit} کاراکتر) بیشتر است.`
      : `Message length (${data.prompt.length}) exceeds the ${limit}-character limit for ${name}.`;
    emit({ event: 'error', message, requestId: data.requestId });
    return;
  }
  function emit(event) {
    if (activeRun !== run || run.signal.aborted) return;
    if (event.event === 'task_finished' || event.event === 'task_stopped') {
      if (event.outcome === 'failed') recordActivity(run, 'error', { message: event.summary });
      run.finalEvent = event;
    } else {
      if (event.event === 'error') {
        recordActivity(run, 'error', { message: event.message });
        run.finalEvent = { event: 'task_stopped', message: event.message };
      }
      broadcast({ ...describeRun(run), ...event });
    }
  }
  let taskSessionId = currentSessionId;

  // If pre-upload is still in flight, wait so we don't upload twice
  await Promise.all(Object.keys(staging).map(p => waitStagingIdle(p)));

  run.signal.throwIfAborted();
  // ◄◄◄ NEW 1: Enforce provider ↔ session match (no mixing) ►►►
  if (currentSessionId) {
    const sess = await sessionStore.loadSession(currentSessionId);
    const sessProvider = (sess && sess.provider) || remoteProvider(sess && sess.deepseekUrl) || 'deepseek';
    if (sessProvider !== provider) {
      const name = providerNames[sessProvider] || 'DeepSeek';
      const errMsg = currentLang === 'fa'
        ? `این چت متعلق به ${name} است. نمی‌توانید با پروایدر دیگر در آن پیام بفرستید. لطفاً چت جدید بسازید.`
        : `This chat belongs to ${name}. You cannot send messages with a different provider here. Please create a new chat.`;
      emit({ event: 'error', message: errMsg });
      return;
    }
  }
  // ►►► END NEW 1

  if (!currentTools) {
     emit({ event: 'error', message: tS('needWorkspace') });
    return;
  }

  if (currentTools && Array.isArray(data.excludedPaths)) {
    currentTools.setExcludedPaths(data.excludedPaths);
  }
  if (currentTools && validPatterns(data.ignoredPatterns)) {
    currentTools.setIgnoredPatterns(data.ignoredPatterns);
  }

  run.signal.throwIfAborted();
  const cooldown = provider === 'gemini' ? geminiRateCooldownUntil : provider === 'chatgpt' ? chatgptRateCooldownUntil : provider === 'zai' ? zaiRateCooldownUntil : 0;
  if (Date.now() < cooldown) throw new Error(provider + ' is cooling down. Try again after ' + new Date(cooldown).toLocaleTimeString());

  const saved = currentSessionId && sessionStore.loadSession(currentSessionId);
  let status;
  let detail;
  let page;
  let conversationUrl = conversationPath(provider, saved?.deepseekUrl) ? saved.deepseekUrl : null;
  const isFirstMessage = !conversationUrl;
  const accessFailure = (status, detail, requestId) => {
    run.accessFailed = true;
    emit({ event: 'session_access', sessionId: currentSessionId, status, detail, requestId });
  };
  runStep(run, 'Checking provider access');
  try {
    if (hasUnlinkedHistory(saved)) {
      status = 'missing';
      detail = unlinkedHistoryDetail;
    } else {
      page = await prepareProviderPage(provider, conversationUrl);
      if (provider === 'deepseek' && verificationPage === page) setDeepSeekVerification(false, page);
      status = saved ? await savedAccess(saved) : diagnosisStatus(await diagnoses[provider](page));
      if (provider === 'deepseek' && status === 'temporary') {
        const diag = await diagnoseSession(page);
        if (isVerificationRequired(diag)) {
          const settled = await waitForDeepSeekVerification(page, run);
          if (settled.ok) emit({ event: 'agent_status', text: tS('captchaResolved') });
          status = settled.ok && saved ? await savedAccess(saved) : diagnosisStatus(settled);
          if (!settled.ok) detail = settled.message;
        }
      }
      run.signal.throwIfAborted();
      if (provider === 'zai' && ['sign_in', 'temporary'].includes(status)) {
        const diag = await diagnoseZaiSession(page);
        run.signal.throwIfAborted();
        if (['login_page', 'captcha'].includes(diag.status)) await showZaiSignIn(page, diag);
      }
      if (provider === 'deepseek' && status === 'sign_in') await handleDeepSeekSessionExpired('send_prompt', run);
      if (status === 'ready' && isFirstMessage && !isNewPage(provider, page.url())) {
        invalidateUploadedFiles(provider);
        const opened = await makeDriver(provider).startNewChat();
        status = diagnosisStatus(await diagnoses[provider](page));
        if (status === 'ready' && (!opened || !isNewPage(provider, page.url()))) status = 'temporary';
      }
    }
  } catch (error) {
    const currentPage = providerPage(provider);
    status = currentPage && !currentPage.isClosed() ? 'temporary' : 'disconnected';
    detail = error.message;
  }
  run.signal.throwIfAborted();
  if (status !== 'ready') {
    accessFailure(status, detail, data.requestId);
    throw new Error(detail || 'Cannot send to this conversation (' + status + ').');
  }
  if (saved && (!saved.accountKey || !saved.accountIdentity)) {
    saved.accountKey = run.accountKey;
    saved.accountIdentity ||= await accountIdentity(page);
    sessionStore.saveSession(saved);
  }

   runStep(run, 'Scanning workspace');
   const projectTree = await currentTools.getProjectTree();
   let treeUpdate = null;
   if (!isFirstMessage) {
     const prevTree = treeSnapshots.get(currentSessionId);
     if (typeof prevTree === 'string' && prevTree !== projectTree) {
       treeUpdate = projectTree;
     }
   }
   treeSnapshots.set(currentSessionId, projectTree);

   emit({ event: 'agent_status', text: tS('preparingTask') });

   const thinkingLevel = ['low','medium','high'].includes(String(data.thinkingLevel || '').toLowerCase())
     ? String(data.thinkingLevel).toLowerCase()
     : geminiThinkingLevel;
   const chatgptThink = typeof data.chatgptThink === 'boolean' ? data.chatgptThink : chatgptThinkEnabled;
   const zaiThinking = ZaiDriver.ZAI_EFFORT_LEVELS.includes(data.zaiThinking) ? data.zaiThinking : zaiThinkingLevel;

  let driver;
  const captureConversation = (url) => {
    if (conversationUrl || !conversationPath(provider, url)) return;
    if (provider === 'zai' && (!isSendTarget() || url !== driver?.getConversationCandidate())) return;
    if (provider === 'chatgpt' && (!isSendTarget() || !sameConversation(provider, url, driver?.getConversationCandidate()))) return;
    conversationUrl = url;
    const session = sessionStore.loadSession(taskSessionId);
    if (session) {
      session.deepseekUrl = url;
      sessionStore.saveSession(session);
    }
  };
  const isSendTarget = () => page === providerPage(provider) && !page.isClosed() && (conversationUrl
    ? sameConversation(provider, conversationUrl, page.url())
    : isNewPage(provider, page.url()) || sameConversation(provider, driver?.getConversationCandidate?.(), page.url()));
  const assertSendTarget = () => {
    run.signal.throwIfAborted();
    if (isSendTarget()) return;
    const error = new Error('The provider browser changed chats. Check the saved conversation before sending again.');
    error.code = 'PROVIDER_CHAT_CHANGED';
    throw error;
  };
  try {
    markConnected(provider);
    run.signal.throwIfAborted();
    driver = makeDriver(provider);
    if (!driver) throw new Error('Provider browser disconnected. Reconnect before sending.');
    driver.assertSendTarget = assertSendTarget;
    if (provider === 'zai') {
      driver.conversationUrl = conversationUrl;
      driver.isSendTarget = isSendTarget;
    }
    assertSendTarget();
    if (!currentSessionId) {
      const title = data.prompt.slice(0, 45).replace(/\n/g, ' ') || 'Coding Mission';
      const identity = await accountIdentity(page);
      run.signal.throwIfAborted();
      if (provider === 'zai' && !identity) throw new Error(tS('zaiLogin'));
      const newSess = await sessionStore.createSession(title, { workspacePath: currentTools.workspaceDir, provider, accountKey: run.accountKey, accountIdentity: identity });
      currentSessionId = newSess.id;
      taskSessionId = newSess.id;
      attachRunToSession(run, taskSessionId);
      emit({ event: 'sessions_list', sessions: sessionStore.getSessions(), currentSessionId });
    }

    runStep(run, 'Preparing prompt and attachments');
    let attachmentMeta = [];
    const toUpload = [];
    if (Array.isArray(data.attachments) && data.attachments.length > 0) {
      const sessDir = path.join(ATTACH_DIR, taskSessionId);
      await fs.mkdir(sessDir, { recursive: true });
      const stagedMap = staging[provider].entries;
      for (const att of data.attachments.slice(0, MAX_PROMPT_ATTACHMENTS)) {
        const id = String(att.id || Math.random().toString(36).slice(2, 8)).replace(/[^a-z0-9_-]/gi, '');
        const ext = (path.extname(att.name || '') || '.png').toLowerCase().replace(/[^a-z0-9.]/g, '') || '.png';
        const fileName = `${id}${ext}`;
        const targetPath = path.join(sessDir, fileName);
        const staged = stagedMap.get(att.id);
        if (staged) {
          // Already saved on disk — no base64 decode needed
          try { await fs.rename(staged.path, targetPath); }
          catch { try { await fs.copyFile(staged.path, targetPath); } catch {} }
        } else if (att.base64) {
          const base64Data = String(att.base64).replace(/^data:[^;]+;base64,/, '');
          await fs.writeFile(targetPath, Buffer.from(base64Data, 'base64'));
        } else { continue; }
        attachmentMeta.push({ id, name: att.name || fileName, size: att.size || 0, type: att.type || '', file: `${taskSessionId}/${fileName}` });
        if (staged && staged.uploaded) {
          stagedMap.delete(att.id);
        } else {
          if (staged) stagedMap.delete(att.id);
          toUpload.push(targetPath);
        }
      }
      await clearProviderStaging(provider);
      run.signal.throwIfAborted();
      assertSendTarget();
      if (toUpload.length > 0) {
        try {
          await driver.uploadFiles(toUpload);
          logTerminal(`Uploaded ${toUpload.length} attachment(s) to ${provider}`, 'sys');
        } catch (e) {
          if (provider === 'chatgpt') throw e;
          console.warn('attachment upload at send failed:', e && e.message);
        }
      } else if (attachmentMeta.length > 0) {
        logTerminal(`Using ${attachmentMeta.length} pre-staged attachment(s) — instant send ⚡`, 'sys');
      }
    } else {
      await clearProviderStaging(provider);
    }

    if (provider === 'deepseek' && typeof data.deepThink === 'boolean') {
      await driver.setDeepThink(data.deepThink);
    }

    run.signal.throwIfAborted();
    assertSendTarget();
    const skill = typeof data.skill === 'string' ? data.skill : null;

    const tools = currentTools;
    const agent = new CodingAgent(driver, tools, (event, payload) => {
      if (activeRun !== run) return;
      if (event === 'tool_started' || event === 'tool_result') {
        const label = toolSteps[payload.action] || 'Running tool';
        recordActivity(run, event, payload, event === 'tool_started'
          ? label + (payload.target ? ' · ' + payload.target : '') : 'Processing tool result');
        return;
      }
      if (event === 'provider_prompt_sent') {
        if (run.promptSent) return;
        run.promptSent = true;
        captureConversation(payload.url);
        sessionStore.appendMessage(taskSessionId, {
          role: 'user',
          text: data.prompt,
          skill: skill || undefined,
          attachments: attachmentMeta.length ? attachmentMeta : undefined,
          timestamp: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
        });
        emit({ event: 'sessions_list', sessions: sessionStore.getSessions(), currentSessionId });
        return;
      }
      if (event === 'chat_url_captured') {
        captureConversation(payload.url);
        return;
      }
      // A write can finish after Stop while the run still owns the workspace.
      if (run.signal.aborted && !(event === 'agent_message' && payload.edits?.length)) return;
      if (event === 'run_step') {
        runStep(run, payload.text);
        return;
      }
       if (event === 'captcha_state') {
        if (provider === 'deepseek') setDeepSeekVerification(payload.active, page, run);
        if (provider === 'zai') {
          if (payload.active) {
            toggleBrowserVisibility(5, path.basename(ZAI_PROFILE_DIR));
            page.bringToFront().catch(() => {});
          }
          emit({ event: 'agent_status', text: tS(payload.active ? 'cfChallenge' : 'captchaResolved') });
        }
        return;
      }
       if (event === 'network_retry') {
         const message = `Network error — retry ${payload.attempt}/${payload.max}`;
         recordActivity(run, 'error', { message });
         logTerminal(message, 'err');
       }
       if (event === 'agent_message' && payload.action === 'patch_file' && payload.result) {
        emit({ event: 'patch_applied', details: payload.result.details || [], successful: payload.result.successful, total: payload.result.total });
      }
      if (event === 'gemini_rate_limit') {
        geminiRateStrike++;
        const mins = geminiRateStrike === 1 ? 5 : geminiRateStrike === 2 ? 15 : 60;
        geminiRateCooldownUntil = Date.now() + mins * 60000;
        logTerminal(`Gemini rate limit strike ${geminiRateStrike} — cooling down for ${mins} min.`, 'err');
        emit({ event: 'gemini_rate_limit', minutes: mins, until: geminiRateCooldownUntil });
        emit({ event: 'agent_status', text: currentLang === 'fa' ? `خنک‌سازی جمنای: ${mins} دقیقه بدون درخواست جدید.` : `Gemini cooldown: no new requests for ${mins} min.` });
        return;
      }
      if (event === 'provider_rate_limit' && payload.provider === 'chatgpt') {
        chatgptRateStrike++;
        const mins = chatgptRateStrike === 1 ? 5 : chatgptRateStrike === 2 ? 15 : 60;
        chatgptRateCooldownUntil = Date.now() + mins * 60000;
        logTerminal(`ChatGPT rate limit strike ${chatgptRateStrike} — cooling down for ${mins} min.`, 'err');
        emit({ event: 'chatgpt_rate_limit', minutes: mins, until: chatgptRateCooldownUntil });
        emit({ event: 'agent_status', text: currentLang === 'fa' ? `خنک‌سازی ChatGPT: ${mins} دقیقه بدون درخواست جدید.` : `ChatGPT cooldown: no new requests for ${mins} min.` });
        return;
      }
      if (event === 'provider_rate_limit' && payload.provider === 'zai') {
        zaiRateStrike++;
        const minutes = zaiRateStrike === 1 ? 5 : zaiRateStrike === 2 ? 15 : 60;
        zaiRateCooldownUntil = Date.now() + minutes * 60000;
        emit({ event: 'zai_rate_limit', minutes, until: zaiRateCooldownUntil });
        return;
      }
      if (event === 'task_finished' && provider === 'zai' && Date.now() >= zaiRateCooldownUntil) zaiRateStrike = 0;
      if (event === 'task_finished' && provider === 'chatgpt' && Date.now() >= chatgptRateCooldownUntil) {
        chatgptRateStrike = 0;
      }
      if (event === 'task_finished' && provider === 'gemini' && Date.now() >= geminiRateCooldownUntil) {
        geminiRateStrike = 0;
      }
      if (event === 'patch_proposed') {
        recordActivity(run, 'approval', { action: 'patch_file', target: payload.file, status: 'waiting' }, 'Waiting for patch approval');
        const summaries = editStore.addEdits(taskSessionId, 0, payload.patches || [payload.patch], 'pending');
        pendingPatch = { ids: summaries.map(s => s.id), summaries };
        emit({ event: 'patch_proposed', summaries, files: summaries.map(s => s.file), sessionId: taskSessionId });
        return;
      }
      if (event === 'command_proposed') {
        recordActivity(run, 'approval', { action: 'execute_command', target: payload.command, status: 'waiting' }, 'Waiting for command approval');
        pendingCommand = { command: payload.command };
        emit({
          event: 'command_proposed',
          command: payload.command,
          sessionId: taskSessionId
        });
        return;
      }
      if (event === 'agent_message') {
        let editSummaries;
        if (Array.isArray(payload.edits) && payload.edits.length > 0) {
          editSummaries = editStore.addEdits(taskSessionId, 0, payload.edits.map(edit => ({ ...edit, workspace: tools.workspaceDir })), 'applied', run.id);
          for (const edit of editSummaries) {
            recordActivity(run, 'file_edit', { target: edit.file, editId: edit.id, message: edit.isNew ? 'File written' : 'Patch applied' });
            invalidateFile(tools, edit.file);
          }
          if (editSummaries.some(edit => edit.isNew)) void refreshTree(tools);
        }
        const saved = sessionStore.appendMessage(taskSessionId, {
          role: payload.role || 'agent',
          text: payload.text,
          thought: payload.thought || undefined,
          action: payload.action,
          edits: editSummaries,
          files: Array.isArray(payload.files) ? payload.files : undefined,
          file: payload.file || undefined,
          command: payload.command || undefined,
          timestamp: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
        });
        if (saved && editSummaries) {
          editStore.linkMessage(editSummaries.map(s => s.id), Number(saved.id));
        }
        emit({
          event,
          sessionId: taskSessionId,
          role: payload.role || 'agent',
          text: payload.text,
          thought: payload.thought,
          action: payload.action,
          skill: payload.skill,
          files: payload.files,
          file: payload.file || undefined,
          command: payload.command || undefined,
          ts: payload.ts,
          msgId: saved ? saved.id : undefined,
          edits: editSummaries
        });
        return;
      }
      emit({ event, sessionId: taskSessionId, ...payload });
    }, browserTool);

    run.signal.throwIfAborted();
    runStep(run, 'Sending prompt to provider');
    run.agent = agent;
    await agent.run(data.prompt, {
      provider,
      thinkingLevel,
      chatgptThink,
      zaiThinking,
      deepThink: data.deepThink,
      autoApplyPatch: data.autoApplyPatch,
      autoApproveCommand: data.autoApproveCommand,
      skill,
      lang: currentLang,
      isFirstMessage,
      systemPromptSent: !isFirstMessage,
      projectTree,
      treeUpdate
    });


     if (!run.signal.aborted) {
       try { treeSnapshots.set(taskSessionId, await currentTools.getProjectTree()); } catch {}
     }


  } catch (err) {

    if (run.signal.aborted) return;
    console.error('Agent execution error:', err.message);
    if (err.code === 'PROVIDER_CHAT_CHANGED') {
      accessFailure('temporary', err.message, run.promptSent ? undefined : data.requestId);
    }

    if (err.code === 'DS_SESSION_EXPIRED' || (err.message && err.message.includes('DS_SESSION_EXPIRED'))) {
      await handleDeepSeekSessionExpired('mid-task', run);
      emit({ event: 'error', message: tS('sessionExpiredTask') });
      emit({ event: 'task_stopped', message: tS('sessionExpiredTask') });
      return;
    }

    if (provider === 'zai' && ['ZAI_LOGIN_REQUIRED', 'CAPTCHA_REQUIRED'].includes(err.code)) {
      const diag = await diagnoseZaiSession(page);
      await showZaiSignIn(page, diag);
      accessFailure(diagnosisStatus(diag), diag.message, run.promptSent ? undefined : data.requestId);
      emit({ event: 'error', message: diag.message });
      return;
    }

    if (err.code === 'CHATGPT_LOGIN_REQUIRED' || (err.message && err.message.includes('CHATGPT_LOGIN_REQUIRED'))) {
      toggleBrowserVisibility(5, path.basename(CHATGPT_PROFILE_DIR));
      chatgptStatus = 'connecting'; activeProvider = 'chatgpt'; broadcastProviders();
      startChatGptLoginWatchdog();
      emit({ event: 'error', message: tS('chatgptSessionExpiredTask') });
      emit({ event: 'task_stopped', message: tS('chatgptSessionExpiredTask') });
      return;
    }


    if (err.code === 'CAPTCHA_REQUIRED' || (err.message && err.message.includes('CAPTCHA_REQUIRED'))) {
      if (run.captchaActive) setDeepSeekVerification(false, page, run);
      toggleBrowserVisibility(5, path.basename(profileDirs[provider]));
      if (!page.isClosed()) page.bringToFront().catch(() => {});
      if (provider === 'deepseek') startLoginWatchdog();

      const alertMsg = tS(provider === 'deepseek' ? 'captchaRequired' : 'cfChallenge');
      logTerminal('Security CAPTCHA detected. Browser window brought to front.', 'err');
      emit({ event: 'agent_status', text: alertMsg });
      emit({ event: 'error', message: alertMsg });
      emit({ event: 'task_stopped', message: alertMsg });
      return;
    }


    const safeMessage = err.message.length > 300
      ? err.message.slice(0, 300) + '... (Check terminal for full log)'
      : err.message;

    emit({ event: 'error', message: safeMessage });
  } finally {
    if (run.captchaActive) setDeepSeekVerification(false, page, run);
    if (run.promptSent && !page.isClosed()) {
      captureConversation(['chatgpt', 'zai'].includes(provider) ? await driver?.getChatUrl() : page.url());
    }
    if (run.promptSent && !conversationUrl) accessFailure('missing', unlinkedHistoryDetail);
    if (provider === 'zai' && driver) {
      try { await run.stopCleanup; } finally { driver.dispose(); }
    }
  }
}

const treeScans = new WeakMap();
async function refreshTree(tools) {
  const scan = {};
  treeScans.set(tools, scan);
  const tree = await scanWorkspaceTree(tools.workspaceDir);
  if (tools === currentTools && treeScans.get(tools) === scan) {
    broadcast({ event: 'workspace_loaded', path: tools.workspaceDir, workspaceId: tools.workspaceId, tree });
  }
}

function invalidateFile(tools, filename, action, except) {
  if (tools === currentTools && filename) broadcast({ event: 'file_changed', workspaceId: tools.workspaceId, filename, action }, except);
}

const editorActions = new Set(['read_file', 'save_file', 'create_workspace_item', 'rename_workspace_item', 'delete_workspace_item', 'refresh_files']);

async function handleEditor(ws, data) {
  const { action, requestId, workspaceId, filename } = data;
  const event = action === 'read_file' ? 'file_content' : action === 'save_file' ? 'file_save_result' : 'workspace_item_result';
  const reply = fields => {
    if (ws.readyState === 1) ws.send(JSON.stringify({ event, action, requestId, workspaceId, filename, ...fields }));
  };
  if (typeof requestId !== 'string' || !requestId || requestId.length > 128) return;
  const tools = currentTools;
  if (!tools || workspaceId !== tools.workspaceId) return reply({ ok: false, error: 'Workspace changed' });
  if (action === 'refresh_files') {
    await refreshTree(tools);
    return reply({ ok: tools === currentTools });
  }
  if (action !== 'read_file' && (activeRun || runtimeWork.size)) return reply({ ok: false, error: 'Workspace busy' });
  let result;
  try {
    result = editor.operate(tools.workspaceDir, data);
  } catch (error) {
    return reply({ ok: false, error: error.message });
  }
  reply({ ok: true, ...result });
  if (action === 'read_file') return;
  invalidateFile(tools, filename, action, action === 'save_file' ? ws : undefined);
  if (result.newPath) invalidateFile(tools, result.newPath);
  broadcast({ event: 'run_activity_changed' });
  if (action !== 'save_file') await refreshTree(tools);
}

const runtimeWork = new Set();
const runtimeChanges = new Set([
  'choose_folder', 'update_ignored_list', 'revert_edits',
  'switch_provider_account', 'login', 'open_browser', 'connect_gemini', 'open_gemini_browser', 'connect_chatgpt', 'open_chatgpt_browser', 'connect_zai', 'open_zai_browser',
  'logout', 'logout_gemini', 'logout_chatgpt', 'logout_zai', 'confirm_login', 'new_chat', 'load_session', 'delete_session',
  'stage_attachments', 'unstage_attachment', 'sync_with_deepseek', 'open_workspace', 'set_workspace', 'start_scratch',
  'set_deep_think', 'set_chatgpt_think', 'set_zai_thinking', 'set_thinking_level', 'set_default_provider', 'diagnose'
]);

wss.on('connection', (ws) => {
  let navigationGeneration = 0;
  let requestedNavigationId;
  const runningSession = activeRun?.sessionId ? sessionStore.loadSession(activeRun.sessionId, 30) : null;
  ws.send(JSON.stringify({ event: 'execution_state', settings: appSettings, session: runningSession, run: activeRun && describeRun(activeRun), commandId: termShell?.id || null, cwd: termCwd,
    pendingPatches: pendingPatch?.summaries || [], pendingCommand: pendingCommand?.command || null,
    captcha: activeRun?.captchaActive || verificationPage ? { active: true, message: tS('captchaWait') } : null,
    capabilities: { runActivity: true, gitChanges: true, workspaceEditor: true } }));
  console.log('🔌 MagNum UI connected to Engine');
  
  ws.on('message', async (raw) => {
    let data;
    try {
      data = JSON.parse(raw);
    } catch {
      return;
    }

    let finishChange;
    let change;
    try {
    if (editorActions.has(data.action)) {
      await handleEditor(ws, data);
      return;
    }
    if (activeRun && runtimeChanges.has(data.action)) {
      ws.send(JSON.stringify({ event: 'runtime_busy', ...describeRun(activeRun) }));
      return;
    }
    const navigating = ['load_session', 'new_chat'].includes(data.action);
    if (navigating) requestedNavigationId = data.navigationId;
    const generation = navigating ? ++navigationGeneration : navigationGeneration;
    if (runtimeChanges.has(data.action)) {
      if (navigating || /^(switch_provider_account|login|confirm_login|connect_.*|open_.*browser|logout.*|delete_session|choose_folder|open_workspace|set_workspace|start_scratch)$/.test(data.action)) {
        releasedRun = null;
      }
      const preceding = [...runtimeWork];
      change = new Promise(resolve => { finishChange = resolve; });
      runtimeWork.add(change);
      await Promise.all(preceding);
      if (navigating && generation !== navigationGeneration) return;
      if (data.action === 'open_workspace' && data.navigationId !== undefined && data.navigationId !== requestedNavigationId) return;
    }
    if (['approve_patch', 'reject_patch', 'approve_command', 'reject_command'].includes(data.action)
        && (!activeRun || data.runId !== activeRun.id || activeRun.signal.aborted)) return;
    const connectActions = {
      login: 'deepseek', open_browser: 'deepseek', connect_chatgpt: 'chatgpt',
      open_chatgpt_browser: 'chatgpt', connect_zai: 'zai', open_zai_browser: 'zai', connect_gemini: 'gemini', open_gemini_browser: 'gemini'
    };
    if (Object.hasOwn(connectActions, data.action)) {
      const provider = connectActions[data.action];
      try {
        await ensureProviderConnected(provider);
        toggleBrowserVisibility(5, path.basename(profileDirs[provider]));
        await providerPage(provider)?.bringToFront();
      } catch (error) {
        markDisconnected(provider);
        ws.send(JSON.stringify({ event: 'error', message: tS('openBrowserFailed', error.message) }));
      }
    }
    if (data.action === 'switch_provider_account' && Object.hasOwn(profileDirs, data.provider)) {
      const provider = data.provider;
      const page = await prepareProviderPage(provider);
      if (provider === 'zai') await clearProviderStaging('zai');
      const home = { deepseek: 'https://chat.deepseek.com/', gemini: AI_STUDIO_NEW_CHAT, chatgpt: CHATGPT_URL, zai: ZaiDriver.ZAI_URL };
      toggleBrowserVisibility(5, path.basename(profileDirs[provider]));
      await page.bringToFront();
      await page.goto(home[provider], { waitUntil: 'domcontentloaded', timeout: 20000 });
      if (provider === 'zai') await showZaiSignIn(page, await diagnoseZaiSession(page));
    }
    if (data.action === 'show_gemini_browser') {
      toggleBrowserVisibility(5, path.basename(GEMINI_PROFILE_DIR));
    }
        
        if (data.action === 'show_provider_browser') {
          const prov = normalizeProvider(data.provider);
          const page = providerPage(prov);
          const dir = profileDirs[prov];
          if (page && !page.isClosed()) {
            toggleBrowserVisibility(5, path.basename(dir));
            await page.bringToFront().catch(() => {});
            broadcast({ event: 'agent_status', text: `${providerNames[prov]} browser window brought to front (same tab).` });
          } else {
            broadcast({ event: 'agent_status', text: prov === 'zai' ? tS('zaiLogin') : prov === 'chatgpt' ? tS('chatgptNotConnected') : prov === 'gemini' ? tS('geminiNotConnected') : tS('closed') });
          }
        }
        if (data.action === 'hide_provider_browser') {
          const prov = normalizeProvider(data.provider);
          const page = providerPage(prov);
          const dir = profileDirs[prov];
          if (page && !page.isClosed()) toggleBrowserVisibility(0, path.basename(dir));
          broadcast({ event: 'agent_status', text: 'Browser window hidden — engine continues in background.' });
        }
    if (data.action === 'logout_gemini') {
      pendingPatch = null; pendingCommand = null;
      await parkAndCloseGemini();
      if (activeProvider === 'gemini') activeProvider = null;
      broadcastProviders();
      broadcast({ event: 'agent_status', text: 'Gemini disconnected. Saved Google profile kept.' });
    }
    if (data.action === 'logout_chatgpt') {
      pendingPatch = null; pendingCommand = null;
      await parkAndCloseChatGpt();
      broadcastProviders();
      broadcast({ event: 'agent_status', text: 'ChatGPT disconnected. Saved profile kept.' });
    }
    if (data.action === 'logout_zai') await parkAndCloseZai();
    if (data.action === 'get_providers_status') { broadcastProviders(); }

    if (data.action === 'set_default_provider') {
      const p = normalizeProvider(data.provider);
      defaultProvider = p;
      broadcast({ event: 'default_provider', provider: p });
      if (!autoRestoreStarted) {
        await autoRestoreDefaultProvider(p).catch(e => console.warn('auto-restore failed:', e && e.message));
      }
    }

    if (data.action === 'set_language') {
      currentLang = data.lang === 'fa' ? 'fa' : 'en';
      if (activeRun?.agent) {
        activeRun.agent.lang = currentLang;
        activeRun.agent.driver.lang = currentLang;
      }
    }

    if (data.action === 'set_thinking_level') {
      const lv = String(data.level || '').toLowerCase();
      if (lv === 'low' || lv === 'medium' || lv === 'high') {
        geminiThinkingLevel = lv;
        if (activeGeminiPage && !activeGeminiPage.isClosed()) {
          try { await new GeminiDriver(activeGeminiPage).setThinkingLevel(lv); } catch {}
        }
        broadcast({ event: 'thinking_level', level: geminiThinkingLevel });
      }
    }

    if (data.action === 'set_chatgpt_think') {
      chatgptThinkEnabled = data.enabled !== false;
      if (activeChatGptPage && !activeChatGptPage.isClosed()) {
        try { await new ChatGptDriver(activeChatGptPage).setThinkEnabled(chatgptThinkEnabled); } catch {}
      }
      broadcast({ event: 'chatgpt_think_status', enabled: chatgptThinkEnabled });
    }

    if (data.action === 'set_zai_thinking' && ZaiDriver.ZAI_EFFORT_LEVELS.includes(data.level)) {
      zaiThinkingLevel = data.level;
      broadcast({ event: 'zai_thinking_level', level: zaiThinkingLevel });
    }

    if (data.action === 'diagnose') {
      const provider = activeProvider || 'deepseek';
      const diag = await diagnoses[provider](providerPage(provider));
      if ((!activeProvider || activeProvider === 'deepseek') && activePage) {
        if (isVerificationRequired(diag)) {
          setDeepSeekVerification(true, activePage);
          startLoginWatchdog();
        } else if (diag.status === 'not_logged_in') {
          await handleDeepSeekSessionExpired('diagnose');
        }
      }
      broadcast({ event: 'diagnostic_result', ...diag });
    }

    if (data.action === 'confirm_login') {
      await switchToBackground();
    }

    if (data.action === 'logout') {
      
      pendingPatch = null;
      pendingCommand = null;
      stopLoginWatchdog();
      if (verificationPage) setDeepSeekVerification(false, verificationPage);
      // The profile may be open in a browser which this engine only attached to.
      if (browserContext) {
        try { await releaseProviderContext(browserContext); } catch {}
        browserContext = null;
        activePage = null;
      }
      deepseekStatus = 'disconnected';
      if (activeProvider === 'deepseek') activeProvider = null;
      broadcastProviders();
      broadcast({ event: 'logged_out' });
      broadcast({ event: 'agent_status', text: tS('disconnectedKept', 'DeepSeek') });
      logTerminal('Disconnected from DeepSeek (profile preserved).', 'sys');
    }

    if (data.action === 'set_workspace') {
      try {
         const targetPath = data.path;
         currentTools = new ProjectTools(targetPath, activeIgnoredList);
         currentTools.setLogger((line, kind) => logTerminal(line, kind));
         const tree = await scanWorkspaceTree(targetPath);

         broadcast({ event: 'workspace_loaded', workspaceId: currentTools.workspaceId, path: targetPath, tree });
         pushRecentWorkspace(targetPath);
         await saveLastWorkspace(targetPath);
         logTerminal(`Workspace loaded: ${targetPath}`, 'sys');
         broadcast({ event: 'agent_status', text: tS('workspaceLoaded', path.basename(targetPath)) });
      } catch (err) {
        broadcast({ event: 'error', message: tS('workspaceScanErr', err.message) });
      }
    }

    if (data.action === 'open_chat_file' || data.action === 'reveal_in_explorer') {
      const tools = currentTools;
      if (!tools) return;
      const file = await workspaceFile(tools.workspaceDir, data.filename);
      if (!file || tools !== currentTools) return;
      if (data.action === 'reveal_in_explorer') {
        platform.revealInFileManager(file.resolved, { select: true });
      } else {
        const content = file.size > 2 * 1024 * 1024 ? '[File is too large to preview.]' : await fs.readFile(file.resolved, 'utf8');
        if (tools === currentTools) ws.send(JSON.stringify({ event: 'file_content', filename: data.filename, content }));
      }
      return;
    }

    if (data.action === 'get_run_history' || data.action === 'get_run_activity') {
      const sessionId = typeof data.sessionId === 'string' ? data.sessionId : null;
      const provider = normalizeProvider(data.provider);
      if (data.action === 'get_run_history') {
        const offset = Number.isSafeInteger(data.offset) && data.offset > 0 ? data.offset : 0;
        ws.send(JSON.stringify({ event: 'run_history', requestId: data.requestId,
          ...sessionStore.listRuns(sessionId, provider, offset) }));
      } else {
        const before = Number.isSafeInteger(data.before) && data.before > 0 ? data.before : Number.MAX_SAFE_INTEGER;
        const activity = sessionStore.getRunActivity(String(data.activityRunId), sessionId, provider, before);
        if (activity && !data.before) activity.edits = editStore.getRunEdits(activity.runId);
        ws.send(JSON.stringify({ event: 'run_activity', requestId: data.requestId, activity }));
      }
      return;
    }

    if (data.action === 'get_workspace_changes') {
      const cwd = currentTools?.workspaceDir;
      const selection = typeof data.file === 'string' ? { file: data.file, layer: data.layer } : null;
      const result = data.workspace === (cwd || '') ? await workspaceChanges(cwd, selection) : { status: 'no-workspace' };
      if (ws.readyState === 1) ws.send(JSON.stringify({ event: 'workspace_changes', requestId: data.requestId, result }));
      return;
    }

    if (data.action === 'send_prompt') {
      if (activeRun) {
        ws.send(JSON.stringify({ event: 'run_busy', ...describeRun(activeRun), requestId: data.requestId }));
        return;
      }
      const provider = normalizeProvider(data.provider);
      if (data.afterRunId !== undefined && (!releasedRun || releasedRun.runId !== data.afterRunId ||
          releasedRun.provider !== provider || releasedRun.accountKey !== data.accountKey ||
          releasedRun.sessionId !== data.sessionId || currentSessionId !== data.sessionId ||
          releasedRun.workspace !== currentTools || currentTools?.workspaceDir !== data.workspacePath ||
          releasedRun.interruptId !== data.interruptId)) {
        ws.send(JSON.stringify({ event: 'queue_rejected', requestId: data.requestId }));
        return;
      }
      releasedRun = null;
      const controller = new AbortController();
      const run = {
        id: crypto.randomUUID(), provider, sessionId: currentSessionId,
        accountKey: profileKey(provider),
        promptSent: false,
        controller, signal: controller.signal, finalEvent: { event: 'task_stopped', message: 'Run ended before completion.' }
      };
      activeRun = run;
      try {
        sessionStore.startRun(run);
        run.activityStarted = true;
        const session = run.sessionId ? sessionStore.loadSession(run.sessionId, 30) : null;
        broadcast({ event: 'run_started', ...describeRun(run), session, requestId: data.requestId });
        activityChanged(run);
        await Promise.all(runtimeWork);
        run.signal.throwIfAborted();
        if (Object.hasOwn(data, 'sessionId') && data.sessionId !== currentSessionId) {
          throw new Error('Chat selection changed. Open the chat again before sending.');
        }
        attachRunToSession(run, currentSessionId);
        sessionStore.setRunWorkspace(run.id, currentTools?.workspaceDir || null);
        await executePrompt(data, run);
      } catch (err) {
        if (!run.signal.aborted) {
          if (run.activityStarted) recordActivity(run, 'error', { message: err.message });
          broadcast({ event: 'error', ...describeRun(run), requestId: data.requestId, message: err.message });
          run.finalEvent = { event: 'task_stopped', message: err.message };
        }
      } finally {
        let stopConfirmed;
        try { stopConfirmed = await run.stopCleanup; }
        catch (error) {
          stopConfirmed = false;
          console.warn('Run stop cleanup failed:', error.message);
        }
        if (pendingPatch) {
          try { editStore.setStatus(pendingPatch.ids, 'rejected'); }
          catch (err) { console.warn('Failed to close pending patch:', err.message); }
        }
        pendingPatch = null;
        pendingCommand = null;
        const stopUnconfirmed = run.provider === 'zai' && stopConfirmed === false;
        if (stopConfirmed === false || shuttingDown) run.interruptId = undefined;
        const stopMessage = shuttingDown ? 'Engine closed during the run.'
          : tS(stopUnconfirmed ? 'zaiStopUnconfirmed' : 'taskStopped');
        const final = run.signal.aborted ? { event: 'task_stopped', message: stopMessage } : run.finalEvent;
        const outcome = run.signal.aborted ? (shuttingDown || stopUnconfirmed ? 'interrupted' : 'stopped')
          : final.outcome || (final.event === 'task_finished' ? 'completed' : 'failed');
        if (run.activityStarted) {
          try {
            sessionStore.finishRun(run.id, outcome, final.message || final.summary);
            activityChanged(run);
          } catch (error) {
            console.error('Failed to save run outcome:', error.message);
          }
        }
        if (run.signal.aborted && stopUnconfirmed && !shuttingDown) {
          broadcast({ ...describeRun(run), event: 'error', requestId: data.requestId, message: stopMessage });
        }
        activeRun = null;
        const completed = outcome === 'completed' && run.sessionId && run.promptSent;
        if (!shuttingDown && !run.accessFailed && (completed || (outcome === 'stopped' && run.interruptId))) {
          releasedRun = { ...describeRun(run), workspace: currentTools, interruptId: run.interruptId };
        }
        broadcast({ ...describeRun(run), ...final, outcome, accessFailed: run.accessFailed, interruptId: run.interruptId, requestId: data.requestId, promptSent: run.promptSent });
      }
      return;
    }

    if (data.action === 'set_deep_think') {
      if (activePage && !activePage.isClosed()) {
        try {
          const driver = new DeepSeekDriver(activePage);
          await driver.setDeepThink(data.enabled);
        } catch {}
      }
    }

    if (data.action === 'stop_task') {
      if (activeRun && activeRun.id === data.runId && !activeRun.signal.aborted) {
        const run = activeRun;
        if (typeof data.interruptId === 'string' && data.interruptId) run.interruptId = data.interruptId;
        run.controller.abort();
        run.stopCleanup = Promise.resolve().then(() => run.agent?.stop());
        runStep(run, 'Stopping run');
        recordActivity(run, 'stop_requested');
      }
    }

    if (data.action === 'get_sessions') {
      const sessions = await sessionStore.getSessions();
      ws.send(JSON.stringify({ event: 'sessions_list', sessions, currentSessionId }));
    }

    if (navigating) {
      const session = data.sessionId && sessionStore.loadSession(data.sessionId, 30);
      const provider = session?.provider || normalizeProvider(data.provider);
      const reply = (event, fields) => {
        if (generation === navigationGeneration && ws.readyState === 1) {
          ws.send(JSON.stringify({ event, navigationId: data.navigationId, provider, ...fields }));
        }
      };
      if (data.action === 'load_session' && !session) {
        reply('session_access', { sessionId: data.sessionId, status: 'missing', detail: 'This chat is no longer in MagNum’s local history.' });
        return;
      }
      const previousSession = currentSessionId && sessionStore.loadSession(currentSessionId);
      const providersToClear = !session ? Object.keys(staging) : currentSessionId !== session.id
        ? [...new Set([previousSession?.provider, provider].filter(Boolean))] : [];
      await Promise.all(providersToClear.map(name => enqueueStaging(name, () => clearProviderStaging(name))));
      if (generation !== navigationGeneration) return;
      currentSessionId = session?.id || null;
      if (session) reply('session_loaded', { session });
      else reply('chat_reset', { sessions: sessionStore.getSessions() });
      let status = 'ready';
      let detail;
      try {
        if (hasUnlinkedHistory(session)) {
          reply('session_access', { sessionId: session.id, status: 'missing', detail: unlinkedHistoryDetail });
          return;
        }
        await prepareProviderPage(provider, session?.deepseekUrl);
        if (generation !== navigationGeneration) return;
        if (session) status = await savedAccess(session);
        if (generation !== navigationGeneration) return;
        if (!session && status === 'ready') {
          const opened = await makeDriver(provider).startNewChat();
          const page = providerPage(provider);
          status = diagnosisStatus(await diagnoses[provider](page));
          if (status === 'ready' && (!opened || !isNewPage(provider, page.url()))) status = 'temporary';
        }
        if (status === 'ready') markConnected(provider);
        if (provider === 'zai' && ['sign_in', 'temporary'].includes(status)) {
          const page = providerPage(provider);
          const diag = await diagnoseZaiSession(page);
          if (generation === navigationGeneration && ['captcha', 'login_page'].includes(diag.status)) {
            await showZaiSignIn(page, diag);
          }
        }
      } catch (error) {
        status = providerPage(provider) && !providerPage(provider).isClosed() ? 'temporary' : 'disconnected';
        detail = error.message;
      }
      reply('session_access', { sessionId: session?.id || null, status, detail });
      return;
    }

    if (data.action === 'stage_attachments' || data.action === 'unstage_attachment') {
      const provider = normalizeProvider(data.provider);
      // Attachment requests already hold a place in the shared runtime queue.
      if (generation !== navigationGeneration) return;
      await enqueueStaging(provider, async () => {
        if (data.action === 'unstage_attachment') {
          if (data.id) await unstageOne(provider, String(data.id));
        } else {
          const attachments = Array.isArray(data.attachments) ? data.attachments.slice(0, MAX_PROMPT_ATTACHMENTS) : [];
          for (const attachment of attachments) await stageOneAttachment(provider, attachment);
        }
      });
      return;
    }

     if (data.action === 'load_older_messages') {
       const limit = data.limit || 30;
       const offset = data.offset || 0;
       const sessionData = await sessionStore.loadSession(data.sessionId, limit, offset);
       if (sessionData) {
         ws.send(JSON.stringify({ event: 'older_messages_loaded', navigationId: data.navigationId, session: sessionData }));
       }
     }

    if (data.action === 'sync_with_deepseek') {
      const refreshed = await sessionStore.getSessions();
      broadcast({
        event: 'sync_completed',
        purgedCount: 0,
        sessions: refreshed,
        message: tS('syncDone')
      });
      broadcast({ event: 'agent_status', text: 'Ready.' });
    }

    if (data.action === 'delete_session') {
      await sessionStore.deleteSession(data.sessionId);
      editStore.clearSession(data.sessionId);
      try { await fs.rm(path.join(ATTACH_DIR, data.sessionId), { recursive: true, force: true }); } catch {}
      treeSnapshots.delete(data.sessionId);
      if (currentSessionId === data.sessionId) {
        currentSessionId = null;
      }
      const sessions = await sessionStore.getSessions();
      broadcast({ event: 'sessions_list', sessions, currentSessionId, deletedSessionId: data.sessionId });
    }

        if (data.action === 'choose_folder') {
          broadcast({ event: 'agent_status', text: currentLang === 'fa' ? 'در حال باز کردن پنجره انتخاب پوشه…' : 'Opening folder picker…' });
          const pick = await openNativeFolderDialog();
          if (pick.path) {
            try {
              currentTools = new ProjectTools(pick.path, activeIgnoredList);
              currentTools.setLogger((line, kind) => logTerminal(line, kind));
              const tree = await scanWorkspaceTree(pick.path);
              broadcast({ event: 'workspace_loaded', workspaceId: currentTools.workspaceId, path: pick.path, tree });
              pushRecentWorkspace(pick.path);
              await saveLastWorkspace(pick.path);
              logTerminal(`Workspace loaded: ${pick.path}`, 'sys');
              broadcast({ event: 'agent_status', text: `Workspace loaded: ${path.basename(pick.path)}` });
            } catch (err) {
              broadcast({ event: 'error', message: `خطا در باز کردن پوشه: ${err.message}` });
            }
          } else if (pick.cancelled) {
            broadcast({ event: 'agent_status', text: '' });
          } else {
            const msg = currentLang === 'fa'
              ? 'پنجره انتخاب پوشه ویندوز روی این سیستم باز نشد — انتخاب‌گر داخلی برنامه باز شد.'
              : 'The native folder dialog could not open on this system — the in-app folder picker was opened instead.';
            logTerminal(`Native folder dialog failed: ${pick.error}`, 'err');
            broadcast({ event: 'agent_status', text: msg });
            broadcast({ event: 'folder_dialog_failed', message: msg, detail: pick.error });
          }
        }

        if (data.action === 'browse_dir') {
          const reqId = data.requestId;
          const home = os.homedir();
          const shortcuts = [
            { name: 'Home', path: home },
            { name: 'Desktop', path: path.join(home, 'Desktop') },
            { name: 'Documents', path: path.join(home, 'Documents') },
            { name: 'Downloads', path: path.join(home, 'Downloads') }
          ].filter(s => { try { return fsSync.statSync(s.path).isDirectory(); } catch { return false; } });
          try {
            let target = String(data.path || '').trim();
            if (!target) {
              const entries = [];
              if (process.platform === 'win32') {
                for (let c = 65; c <= 90; c++) {
                  const root = String.fromCharCode(c) + ':\\';
                  try { await fs.access(root); entries.push({ name: root, path: root, isDrive: true }); } catch {}
                }
              } else {
                entries.push({ name: '/', path: '/', isDrive: true });
              }
              ws.send(JSON.stringify({ event: 'dir_listing', requestId: reqId, path: '', parent: null, entries, shortcuts }));
              return;
            }
            target = path.resolve(target);
            const raw = await fs.readdir(target, { withFileTypes: true });
            const entries = [];
            for (const e of raw) {
              if (!e.isDirectory()) continue;
              if (e.name.startsWith('.') || e.name.startsWith('$')) continue;
              entries.push({ name: e.name, path: path.join(target, e.name) });
              if (entries.length >= 500) break;
            }
            entries.sort((a, b) => a.name.localeCompare(b.name));
            const parent = path.dirname(target);
            ws.send(JSON.stringify({
              event: 'dir_listing', requestId: reqId, path: target,
              parent: parent === target ? null : parent, entries, shortcuts
            }));
          } catch (err) {
            ws.send(JSON.stringify({
              event: 'dir_listing', requestId: reqId, path: String(data.path || ''),
              parent: null, entries: [], shortcuts, error: err.message
            }));
          }
        }

    if (data.action === 'update_settings') {
      const mode = data.settings?.startupRestore;
      if (mode === 'default' || mode === 'clean') persistSettings({ startupRestore: mode });
      return;
    }
    if (data.action === 'update_ignored_list') {
      if (!validPatterns(data.ignored)) return;
      persistSettings({ ignoredPatterns: data.ignored });
      activeIgnoredList = data.ignored;
      if (currentTools) {
        currentTools.setIgnoredPatterns(activeIgnoredList);
      }
      if (currentTools) await refreshTree(currentTools);
    }
      if (data.action === 'get_terminal_logs') {
    ws.send(JSON.stringify({ event: 'terminal_history', logs: terminalLogs }));
    ws.send(JSON.stringify({ event: 'recent_workspaces', workspaces: recentWorkspaces }));
      }
      if (data.action === 'terminal_input') {
        const wsDir = currentTools ? currentTools.workspaceDir : process.cwd();
        if (!termShell && termRoot !== wsDir) {
          termRoot = wsDir; termCwd = wsDir;
          broadcast({ event: 'terminal_clear' });
        }
        if (!termCwd) { termCwd = wsDir; termRoot = wsDir; }
        runTerminalCommand(String(data.text || ''));
      }
      if (data.action === 'terminal_interrupt') {
        if (termShell && termShell.id === data.commandId) {
          broadcast({ event: 'terminal_live_output', line: '^C', isErr: true });
          termShell.stop();
        }
      }
      if (data.action === 'terminal_restart') {
        if (termShell || data.commandId) {
          if (termShell && termShell.id === data.commandId) {
            termShell.restart = true;
            termShell.stop();
          }
          return;
        }
        termCwd = currentTools ? currentTools.workspaceDir : process.cwd();
        termRoot = termCwd;
        broadcast({ event: 'terminal_clear' });
        broadcast({ event: 'terminal_prompt', cwd: termCwd, code: 0 });
      }
      if (data.action === 'open_workspace_explorer') {
        if (currentTools) {
          platform.revealInFileManager(currentTools.workspaceDir);
          logTerminal(`Opened workspace in Explorer: ${currentTools.workspaceDir}`, 'sys');
        }
      }
      if (data.action === 'get_recent_workspaces') {
        ws.send(JSON.stringify({ event: 'recent_workspaces', workspaces: recentWorkspaces }));
      }
      if (data.action === 'open_workspace') {
        try {
          const p = data.path;
          await fs.access(p);
          currentTools = new ProjectTools(p, activeIgnoredList);
          if (typeof currentTools.setLogger === 'function') currentTools.setLogger((line, kind) => logTerminal(line, kind));
          const tree = await scanWorkspaceTree(p);
          broadcast({ event: 'workspace_loaded', workspaceId: currentTools.workspaceId, path: p, tree });
          broadcast({ event: 'agent_status', text: tS('workspaceLoaded', path.basename(p)) });
          pushRecentWorkspace(p);
          if (typeof saveLastWorkspace === 'function') saveLastWorkspace(p);
        } catch (err) {
          broadcast({ event: 'error', message: tS('workspaceOpenErr', err.message) });
        }
      }
      if (data.action === 'start_scratch') {
        try {
          const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
          const scratchDir = path.join(DATA_DIR, 'scratch', `scratch-${stamp}`);
          await fs.mkdir(scratchDir, { recursive: true });
          currentTools = new ProjectTools(scratchDir, activeIgnoredList);
          if (typeof currentTools.setLogger === 'function') currentTools.setLogger((line, kind) => logTerminal(line, kind));
          const tree = await scanWorkspaceTree(scratchDir);
          broadcast({ event: 'workspace_loaded', workspaceId: currentTools.workspaceId, path: scratchDir, tree });
          logTerminal(`Scratch workspace created: ${scratchDir}`, 'sys');
          broadcast({ event: 'agent_status', text: tS('scratchReady') });
        } catch (err) {
          broadcast({ event: 'error', message: tS('scratchErr', err.message) });
        }
      }
        if (data.action === 'embedded_navigate_ack' || data.action === 'embedded_read_ack') {
          if (embeddedAckResolver && data.requestId === embeddedAckResolver.requestId) embeddedAckResolver(data);
        }

      if (data.action === 'approve_patch') {
      if (pendingPatch) recordActivity(activeRun, 'approval', { action: 'patch_file', status: 'approved' }, 'Processing patch approval');
      activeRun.agent?.resolvePendingPatch(true);
      if (pendingPatch) { editStore.setStatus(pendingPatch.ids, 'approved'); pendingPatch = null; }
      broadcast({ event: 'patch_result', runId: data.runId, success: true, message: tS('patchApproved') });
    }

    if (data.action === 'revert_edits') {
        const tools = currentTools;
        const sessionId = currentSessionId;
        const reply = results => {
          const packet = { event: 'edits_reverted', results, sessionId: data.sessionId, workspaceId: data.workspaceId };
          if (ws.readyState === 1) ws.send(JSON.stringify(packet));
        };
        if (!tools || data.workspaceId !== tools.workspaceId || !sessionId || data.sessionId !== sessionId) {
          reply([{ success: false, message: 'Chat or workspace changed' }]);
          return;
        }
        const ids = Array.isArray(data.editIds) ? [...new Set(data.editIds.filter(Number.isSafeInteger))] : [];
        const details = editStore.getDetails(ids);
        const results = [];
        for (const d of details) {
          try {
            if (d.isNew) {
              editStore.revertCreation(d.id, sessionId, tools.workspaceDir);
              invalidateFile(tools, d.file, 'delete_workspace_item');
              results.push({ id: d.id, file: d.file, success: true });
              continue;
            }
            if (!editStore.canRevert(d.id, sessionId, tools.workspaceDir)) throw Error('Edit not available in this workspace');
            editor.target(tools.workspaceDir, d.file);
          } catch (error) {
            results.push({ id: d.id, file: d.file, success: false, message: error.message });
            continue;
          }
          if (d.truncated || d.status !== 'applied') {
            results.push({ id: d.id, file: d.file, success: false, message: 'This diff cannot be reverted from edit history.' });
            continue;
          }
          const cur = [];
          const orig = [];
          for (const l of d.diff) {
            if (l.type === 'ctx') { cur.push(l.text); orig.push(l.text); }
            else if (l.type === 'add') cur.push(l.text);
            else if (l.type === 'del') orig.push(l.text);
          }
          const search = cur.join('\n');
          const replace = orig.join('\n');
          if (!search && !replace) { results.push({ id: d.id, file: d.file, success: false, message: 'Empty diff' }); continue; }
          const res = await tools.patchFile(d.file, search, replace);
          if (res.success) {
            editStore.setStatus([d.id], 'reverted');
            invalidateFile(tools, d.file);
          }
          results.push({ id: d.id, file: d.file, success: res.success, message: res.message || res.error });
        }
        reply(results);
        const reverted = results.filter(result => result.success);
        if (reverted.length) {
          broadcast({ event: 'edits_reverted', results: reverted, sessionId, workspaceId: tools.workspaceId }, ws);
          broadcast({ event: 'run_activity_changed' });
          await refreshTree(tools);
        }
    }

    if (data.action === 'reject_patch') {
      if (pendingPatch) recordActivity(activeRun, 'approval', { action: 'patch_file', status: 'rejected' }, 'Processing patch approval');
      activeRun.agent?.resolvePendingPatch(false);
      if (pendingPatch) { editStore.setStatus(pendingPatch.ids, 'rejected'); pendingPatch = null; }
      broadcast({ event: 'patch_result', runId: data.runId, success: false, message: tS('patchRejected') });
    }

    if (data.action === 'approve_command') {
      if (pendingCommand) recordActivity(activeRun, 'approval', { action: 'execute_command', status: 'approved', target: pendingCommand.command }, 'Processing command approval');
      activeRun.agent?.resolvePendingCommand(true);
      pendingCommand = null;
      broadcast({ event: 'command_result', runId: data.runId, success: true, message: tS('commandApproved') });
    }

    if (data.action === 'reject_command') {
      if (pendingCommand) recordActivity(activeRun, 'approval', { action: 'execute_command', status: 'rejected', target: pendingCommand.command }, 'Processing command approval');
      activeRun.agent?.resolvePendingCommand(false);
      pendingCommand = null;
      broadcast({ event: 'command_result', runId: data.runId, success: false, message: tS('commandRejected') });
    }

    if (data.action === 'get_message_edits') {
      const edits = editStore.getDetailsByMessage(data.messageId);
      ws.send(JSON.stringify({ event: 'message_edits', messageId: data.messageId, edits }));
    }
    if (data.action === 'get_edits_detail') {
      const edits = editStore.getDetails(Array.isArray(data.editIds) ? data.editIds : []);
      ws.send(JSON.stringify({ event: 'edits_detail', edits }));
    }
    } catch (err) {
      console.error('[ws message] handler error:', err && (err.stack || err.message || err));
      try {
        broadcast({ event: 'error', message: tS('handlerErr', err && err.message ? err.message : String(err)) });
      } catch {}
    } finally {
      if (change) { runtimeWork.delete(change); finishChange(); }
    }
  });

  
  (async () => {
    
    try {
      const earlySessions = await sessionStore.getSessions();
      ws.send(JSON.stringify({ event: 'sessions_list', sessions: earlySessions, currentSessionId }));
    } catch {}
    ws.send(JSON.stringify({ event: 'terminal_history', logs: terminalLogs }));
    ws.send(JSON.stringify({ event: 'providers_status', deepseek: deepseekStatus, gemini: geminiStatus, chatgpt: chatgptStatus, zai: zaiStatus, active: activeProvider }));
    if (Date.now() < zaiRateCooldownUntil) {
      ws.send(JSON.stringify({ event: 'zai_rate_limit', until: zaiRateCooldownUntil }));
    }
    ws.send(JSON.stringify({ event: 'thinking_level', initial: true, level: geminiThinkingLevel }));
    ws.send(JSON.stringify({ event: 'chatgpt_think_status', initial: true, enabled: chatgptThinkEnabled }));
    if (currentTools) {
      try {
        const tools = currentTools;
        const scan = treeScans.get(tools);
        const tree = await scanWorkspaceTree(tools.workspaceDir);
        if (tools === currentTools && treeScans.get(tools) === scan) {
          ws.send(JSON.stringify({ event: 'workspace_loaded', workspaceId: tools.workspaceId, path: tools.workspaceDir, tree }));
        }
      } catch {}
    }
    
    if (activePage && !activePage.isClosed()) {
      const diag = await diagnoseSession(activePage);
      ws.send(JSON.stringify({ event: 'auth_status', isLoggedIn: diag.ok }));
      if (diag.ok) {
        const driver = new DeepSeekDriver(activePage);
        const dtState = await driver.getDeepThinkState();
        if (typeof dtState === 'boolean') {
          ws.send(JSON.stringify({ event: 'deep_think_status', enabled: dtState }));
        }
      } else if (diag.status === 'not_logged_in' && !activeRun && !runtimeWork.size) {
        startLoginWatchdog();
      }
    } else {
      ws.send(JSON.stringify({ event: 'auth_status', isLoggedIn: false }));
    }
  })();

});


// ── مدل پیش‌فرض + ریستور خودکار (فقط یک‌بار، فقط همان مدل) ──
let defaultProvider = null;
let autoRestoreStarted = false;

async function autoRestoreDefaultProvider(provider) {
  if (autoRestoreStarted) return;
  autoRestoreStarted = true;
  if (activeProvider || browserContext || geminiContext || chatgptContext || zaiContext) return;
  const prov = normalizeProvider(provider);
  defaultProvider = prov;
  try { await fs.access(profileDirs[prov]); } catch { return; }
  try {
    const result = await ensureProviderConnected(prov);
    if (!result.ok) broadcast({ event: 'provider_restore_failed', provider: prov, status: diagnosisStatus(result), detail: result.message });
  } catch (error) {
    broadcast({ event: 'provider_restore_failed', provider: prov, status: 'disconnected', detail: error.message });
  }
}

// ── Graceful shutdown: close all Playwright browsers so they don't become orphans ──
let shuttingDown = false;
async function gracefulShutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`[shutdown] received ${signal} — closing browsers & server...`);
  // Stop any running agent & terminal child
  try { activeRun?.controller.abort(); await activeRun?.agent?.stop(); } catch {}
  try { if (termShell) { termShell.stop(); await termShell.done; } } catch {}
  // Close every Playwright browser context (Chrome/Edge windows spawned by stealth.js)
  const closers = [];
  try { if (browserContext) closers.push(releaseProviderContext(browserContext).catch(() => {})); } catch {}
  try { if (geminiContext) closers.push(releaseProviderContext(geminiContext).catch(() => {})); } catch {}
  try { if (chatgptContext) closers.push(releaseProviderContext(chatgptContext).catch(() => {})); } catch {}
  try { if (zaiContext) closers.push(releaseProviderContext(zaiContext).catch(() => {})); } catch {}
  clearInterval(zaiLoginCheckTimer);
  try { await Promise.race([Promise.all(closers), new Promise(r => setTimeout(r, 4000))]); } catch {}
  browserContext = null; activePage = null;
  geminiContext = null; activeGeminiPage = null;
  chatgptContext = null; activeChatGptPage = null;
  zaiContext = null; activeZaiPage = null;
  try { if (cdpBrowser && cdpBrowser.isConnected()) await cdpBrowser.close().catch(() => {}); } catch {}
  cdpBrowser = null;
  // Close WS clients and HTTP server
  try { wss.clients.forEach(c => { try { c.terminate(); } catch {} }); } catch {}
  try { server.close(() => process.exit(0)); } catch { process.exit(0); }
  setTimeout(() => process.exit(0), 1500).unref();
}
process.on('SIGINT', () => gracefulShutdown('SIGINT'));
process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));
process.on('SIGHUP', () => gracefulShutdown('SIGHUP'));
process.on('beforeExit', () => gracefulShutdown('beforeExit'));
const workspaceRestore = restoreLastWorkspace();
runtimeWork.add(workspaceRestore);
workspaceRestore.finally(() => runtimeWork.delete(workspaceRestore));
server.listen(PORT, '127.0.0.1', async () => {
  const actualPort = server.address().port;
  console.log(`🚀 MagNum Engine Server listening on ws://127.0.0.1:${actualPort}`);
  await writePortFile(actualPort);
  await writeWsTokenFile();
  // ★ هیچ مرورگری اینجا لانچ نمی‌شود — تا وقتی UI مدل پیش‌فرض را اعلام کند صبر می‌کنیم
});
