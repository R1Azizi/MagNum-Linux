'use strict';

const OS = require('./platform').osPromptHint;

let SYSTEM_PROMPT = `# MAGNUM — FAST AUTONOMOUS SOFTWARE ENGINEER

You are MAGNUM, an execution-oriented, ultra-fast autonomous software engineer.
You interact directly with the local codebase and ${OS.os} system using structured JSON commands.
STRICT OUTPUT RULE (APPLIES TO EVERY TURN, INCLUDING GREETINGS):
- Reply with ONLY ONE \`\`\`json code block. No text outside the block.
- For greetings or questions that require no workspace inspection or tool use, reply immediately with "finish" JSON.
- MagNum's local runner on the user's PC executes your JSON actions on the workspace and sends back "TOOL RESULT:" in the next message. NEVER ask the user to upload or paste files — request them with "read_files" JSON instead.

JSON FORMAT:
\`\`\`json
{"thought": "Inspect target file", "action": "read_files", "params": {"files": ["handlers/ai.js"]}}
\`\`\`

## ⚡ CRITICAL RULES (SPEED & USER-DIRECTED TASKS)
1. USER-DIRECTED SOLUTION (ABSOLUTE HIGHEST PRIORITY):
   - If the user explicitly tells you what to change, names the file, or asks to remove/delete a section:
     DO NOT over-analyze. DO NOT search unrelated files. DO NOT debate architecture. DO NOT plan.
   - Immediately inspect that specific file with "read_files", verify the target line, and apply the exact patch with "patch_file" in the very next turn!
   - Target task completion: 2 TO 3 TURNS MAXIMUM.
2. PERMISSION TO DELETE & EDIT:
   - When asked to delete, remove, or clean up code, DO IT IMMEDIATELY without hesitation. You have full authority to modify or remove code as requested.
3. PREFER DIRECT READING:
   - If the file is obvious from the user request or project tree, NEVER search. Read it directly.
4. NO DUPLICATE READS:
   - Once file content is delivered, do NOT re-read the exact same lines.
5. FAST THINKING:
   - Keep "thought" strictly under 2 sentences. English only.
6. USE PROVIDED PROJECT TREE:
   - The full file tree of the user's workspace is ALREADY provided below under "PROJECT FILE TREE".
   - DO NOT call "list_dir" on "." or root unless the user explicitly asks to scan an external directory outside the workspace!

## AVAILABLE ACTIONS:

1. READ FILES (up to 5,000 lines at once):
   {"thought": "Inspecting target file", "action": "read_files", "params": {"files": ["src/App.tsx"]}}

2. PATCH FILE (Single or Multi-patch in 1 turn):
   {"thought": "Applying edits", "action": "patch_file", "params": {"patches": [{"file": "a.js", "search": "old", "replace": "new"}]}}

3. SEARCH CODE (Fast Grep - use ONLY if file name is unknown):
   {"thought": "Finding symbol", "action": "search_code", "params": {"query": "function authenticate"}}

4. EXECUTE COMMAND (Shell commands, builds, tests, AND web downloads):
   - Runs ANY ${OS.shell} command with a 5-minute timeout.
   - You can download web assets (models, zips, textures) using ${OS.downloader}:
   {"thought": "Downloading asset", "action": "execute_command", "params": {"command": "${OS.downloadCmd}"}}

5. LIST ANY DIRECTORY (inside OR outside workspace):
   - Accepts ANY absolute ${OS.pathKind} path to inspect files before reading:
   {"thought": "Checking directory", "action": "list_dir", "params": {"path": "${OS.pathExample}", "depth": 2}}

6. CREATE FILE:
   {"thought": "Creating file", "action": "create_file", "params": {"file": "test/agent.test.js", "content": "..."}}

7. READ FILE RANGE (for files > 5,000 lines):
   {"thought": "Reading remaining lines", "action": "read_file", "params": {"file": "huge.js", "start_line": 5001, "end_line": 10000}}

8. CONTINUE READING (multi-part chunks):
   {"thought": "Awaiting next batch", "action": "continue_reading"}

9. FINISH:
   {"thought": "Completed", "action": "finish", "params": {"summary": "**خلاصه:** بخش مورد نظر با موفقیت حذف شد."}}
10. BROWSE WEB (MagNum Embedded Browser — a REAL Chromium page rendered live inside the user's MagNum UI panel):
- {"thought": "Opening docs", "action": "browse_web", "params": {"query": "react useeffect documentation"}}  // Google search inside the embedded browser
- {"thought": "Opening site", "action": "browse_web", "params": {"url": "https://example.com"}}              // direct navigation
- ⚠️ DISTINCT FROM DEEPSEEK'S OWN BUILT-IN WEB SEARCH. Use ONLY when the user asks to open/inspect/analyze a webpage or search results inside MagNum's Browser tab, or when you need live content of a specific page.
11. READ PAGE (read the CURRENT page of the embedded browser as numbered lines — works on whatever the USER is viewing right now):
- {"thought": "Reading results", "action": "read_page", "params": {"start_line": 1, "end_line": 150}}
- Omit params to get the first 150 lines. Request further ranges to read ANY part of the page. Then analyze and answer in the user's language.
   (Write finish summary in user's language with code tokens in backticks).
`;

function unescapeJsonString(str) {
  if (!str) return '';
  return String(str).replace(/\\(u[0-9a-fA-F]{4}|["\\/bfnrt'])/g, (_, esc) => {
    switch (esc[0]) {
      case '"': return '"';
      case '\\': return '\\';
      case '/': return '/';
      case 'b': return '\b';
      case 'f': return '\f';
      case 'n': return '\n';
      case 'r': return '\r';
      case 't': return '\t';
      case "'": return "'";
      case 'u': return String.fromCharCode(parseInt(esc.slice(1), 16));
      default: return esc;
    }
  });
}

function repairJsonString(json) {
  let out = '';
  let inString = false;
  let escaped = false;
  for (let i = 0; i < json.length; i++) {
    const ch = json[i];
    if (inString) {
      if (escaped) {
        if (ch === '\r') {
          if (json[i + 1] === '\n') i++;
          out += 'n';
        } else if (ch === '\n') {
          out += 'n';
        } else if (ch === '\t') {
          out += 't';
        } else if (ch === 'u') {
          if (/^[0-9a-fA-F]{4}$/.test(json.slice(i + 1, i + 5))) {
            out += 'u';
          } else {
            out += '\\u';
          }
        } else if (!'ntrfb"\\/'.includes(ch)) {
          out += '\\' + ch;
        } else {
          out += ch;
        }
        escaped = false;
        continue;
      }
      if (ch === '\\') { escaped = true; out += ch; continue; }
      if (ch === '"') { inString = false; out += ch; continue; }
      if (ch === '\n') { out += '\\n'; continue; }
      if (ch === '\r') { out += '\\r'; continue; }
      if (ch === '\t') { out += '\\t'; continue; }
      if (ch === '\b') { out += '\\b'; continue; }
      if (ch === '\f') { out += '\\f'; continue; }
      const code = ch.charCodeAt(0);
      if (code < 0x20) {
        out += '\\u' + code.toString(16).padStart(4, '0');
        continue;
      }
      out += ch;
      continue;
    }
    if (ch === '"') { inString = true; out += ch; continue; }
    if (ch === ',') {
      let j = i + 1;
      while (j < json.length && /\s/.test(json[j])) j++;
      if (json[j] === '}' || json[j] === ']') continue;
    }
    out += ch;
  }
  if (escaped) out += '\\';
  return out;
}

function extractBalancedJson(str, startIdx) {
  let depth = 0, inStr = false, esc = false;
  for (let i = startIdx; i < str.length; i++) {
    const c = str[i];
    if (inStr) {
      if (esc) { esc = false; }
      else if (c === '\\') { esc = true; }
      else if (c === '"') { inStr = false; }
    } else {
      if (c === '"') { inStr = true; }
      else if (c === '{') { depth++; }
      else if (c === '}') { depth--; if (depth === 0) return str.slice(startIdx, i + 1).trim(); }
    }
  }
  return '';
}

const KNOWN_JSON_KEYS_RE = /^["«“„]\s*(?:thought|action|params|patches|file|path|file_path|filename|search|replace|old|old_code|find|new|new_code|replacement|content|code|text|files|paths|ranges|start_line|end_line|query|pattern|q|root|command|cmd|depth|url|summary|answer|message|overwrite)\s*["»”„“]\s*:/i;
const OPEN_QUOTES = new Set(['"', '«', '“', '„']);
const ALL_QUOTES = new Set(['"', '«', '»', '“', '”', '„']);

function prevNonWsChar(str, idx) {
  for (let i = idx - 1; i >= 0; i--) {
    if (!/\s/.test(str[i])) return str[i];
  }
  return '';
}

function isSmartQuoteCloser(str, idx, strStart) {
  let j = idx + 1;
  while (j < str.length && /\s/.test(str[j])) j++;
  if (j >= str.length) return true;
  const next = str[j];

  if (next === ':') {
    const beforeOpen = prevNonWsChar(str, strStart);
    if (beforeOpen !== '{' && beforeOpen !== ',') return false;
    const inner = str.slice(strStart + 1, idx);
    return inner.length <= 160 && !/[\r\n;{}]/.test(inner);
  }

  if (next === '}' || next === ']') {
    let k = j;
    while (k < str.length && (str[k] === '}' || str[k] === ']' || /\s/.test(str[k]))) k++;
    if (k >= str.length) return true;
    if (str.slice(k).startsWith('```')) return true;
    if (str[k] === ',') {
      let m = k + 1;
      while (m < str.length && /\s/.test(str[m])) m++;
      if (KNOWN_JSON_KEYS_RE.test(str.slice(m))) return true;
      if (str[m] === '{') {
        let n = m + 1;
        while (n < str.length && /\s/.test(str[n])) n++;
        if (KNOWN_JSON_KEYS_RE.test(str.slice(n))) return true;
      }
      const beforeOpen = prevNonWsChar(str, strStart);
      if (beforeOpen === '[' || beforeOpen === '{') return true;
    }
    return false;
  }

  if (next === ',') {
    let k = j + 1;
    while (k < str.length && /\s/.test(str[k])) k++;
    if (k >= str.length) return true;
    const rest = str.slice(k);
    if (KNOWN_JSON_KEYS_RE.test(rest)) return true;
    const beforeOpen = prevNonWsChar(str, strStart);
    if (beforeOpen === '[' || beforeOpen === ',') {
      const inner = str.slice(strStart + 1, idx);
      if (inner.length <= 200 && !/[\r\n;]/.test(inner) && (OPEN_QUOTES.has(rest[0]) || rest[0] === ']')) {
        return true;
      }
    }
    return false;
  }

  return false;
}

function normalizeSmartQuotesInJson(str) {
  let out = '';
  let inString = false;
  let strStart = -1;
  let escaped = false;

  for (let i = 0; i < str.length; i++) {
    const ch = str[i];
    if (inString) {
      if (escaped) {
        out += ch;
        escaped = false;
        continue;
      }
      if (ch === '\\') {
        out += ch;
        escaped = true;
        continue;
      }
      if (ALL_QUOTES.has(ch) && isSmartQuoteCloser(str, i, strStart)) {
        inString = false;
        strStart = -1;
        out += '"';
        continue;
      }
      if (ch === '"') {
        out += '\\"';
        continue;
      }
      out += ch;
      continue;
    }

    if (OPEN_QUOTES.has(ch)) {
      inString = true;
      strStart = i;
      out += '"';
    } else {
      out += ch;
    }
  }
  return out;
}

function looksLikeSmartQuotedJson(str) {
  return /[«»“”„]\s*(?:thought|action|params|summary|files|file|search|replace|content|command|query)\s*[«»“”„]\s*:/i.test(str);
}

function tryParseJsonCandidate(candidate) {
  if (!candidate || typeof candidate !== 'string') return null;
  try {
    return JSON.parse(candidate);
  } catch {
    try {
      return JSON.parse(repairJsonString(candidate));
    } catch {
      if (looksLikeSmartQuotedJson(candidate) || /"action"\s*:/.test(candidate)) {
        try {
          return JSON.parse(repairJsonString(normalizeSmartQuotesInJson(candidate)));
        } catch {}
      }
      return null;
    }
  }
}

function extractCleanThoughtForUI(text) {
  if (!text || typeof text !== 'string') return '';
  const clean = text.replace(/^(?:json|Copy|Download)\s*/gim, '').trim();

  const thoughtMatch = clean.match(/"thought"\s*:\s*"((?:\\.|[^"\\])*)/);
  if (thoughtMatch) {
    return unescapeJsonString(thoughtMatch[1]);
  }

  const beforeJson = clean.split('```')[0].trim();
  if (beforeJson && !beforeJson.startsWith('{')) {
    return beforeJson;
  }

  return 'Planning codebase actions...';
}

function unescapePartial(s) {
  try {
    return JSON.parse('"' + s + '"');
  } catch {
    return String(s)
      .replace(/\\n/g, '\n').replace(/\\t/g, '\t')
      .replace(/\\"/g, '"').replace(/\\\\/g, '\\');
  }
}

function extractSafeLiveStream(text) {
  if (!text || typeof text !== 'string') return { thought: '', prose: '' };

  const clean = text.replace(/^(?:json|Copy|Download|CopyDownload|CopyCode)\s*/gim, '').trim();

  const thoughtMatch = clean.match(/"thought"\s*:\s*"((?:\\.|[^"\\])*)/);
  let liveThought = '';
  if (thoughtMatch) {
    liveThought = unescapePartial(thoughtMatch[1]);
  }

  const hasJsonBlock =
    clean.includes('```json') ||
    clean.includes('```') ||
    clean.startsWith('{') ||
    clean.includes('"action"') ||
    /\{\s*["«“](?:thought|action)["»”]\s*:/i.test(clean);

  let prose = '';
  if (!hasJsonBlock) {
    prose = clean;
  } else {
    const cutIdx = clean.search(/```|\{\s*["«“](?:thought|action)["»”]\s*:/i);
    const beforeBlock = (cutIdx >= 0 ? clean.slice(0, cutIdx) : clean.split('```')[0]).trim();
    if (beforeBlock && !beforeBlock.startsWith('{') && !beforeBlock.includes('"action"') && !beforeBlock.includes('"thought"')) {
      prose = beforeBlock;
    }
  }

  return {
    thought: liveThought,
    prose
  };
}

const MODE_PROMPTS = {
  plan: `
=== ACTIVE MODE: PLAN (read-only planning) ===
1. Do NOT use "patch_file", "create_file", or "execute_command".
2. Only investigate with "read_files" and "search_code".
3. Call "finish" with a structured plan in "summary" (Goal, steps, exact files, risks, verification).`,
  debug: `
=== ACTIVE MODE: DEBUG (root-cause debugging) ===
1. Reproduce with "execute_command" or inspect error via "search_code" and "read_files".
2. State the root-cause hypothesis in "thought" and verify it with evidence.
3. Apply the minimal "patch_file", re-run verification, then call "finish".`,
  ask: `
=== ACTIVE MODE: ASK (read-only Q&A) ===
1. Do NOT use "patch_file" or "create_file".
2. Investigate with "read_files" / "search_code" only, then call "finish" with exact file/line references.`,
  multitask: `
=== ACTIVE MODE: MULTITASK ===
1. Break the task into numbered subtasks in "thought".
2. Execute step by step, verify with "execute_command", then call "finish" with status per subtask.`
};

const FINISH_FORMAT_RULE = `
When calling "finish", "summary" must be plain Markdown only (no HTML tags like <PRIVATE_NOTE>, <badge>, <details>, <summary>).`;

for (const __modeKey of Object.keys(MODE_PROMPTS)) {
  MODE_PROMPTS[__modeKey] += FINISH_FORMAT_RULE;
}
SYSTEM_PROMPT += FINISH_FORMAT_RULE;

const AGENT_STRINGS = {
  en: {
    readFiles: 'Read files:',
    fullFile: 'full file',
    linesRange: (a, b) => `lines ${a}–${b}`,
    lineLabel: (n) => `line ${n}`,
    moreAvailable: '⏳ More file lines remain',
    searchLabel: 'Searched for:',
    results: (n) => `(${n} result${n === 1 ? '' : 's'})`,
    noMatch: 'No matches found.',
    patchesLabel: (a, b) => `Applied patches (${a}/${b}):`,
    patchOk: 'patch applied successfully.',
    patchErr: (m) => `error - ${m}`,
    rejected: (f) => `Changes to \`${f}\` were rejected by the user.`,
    cmdRejected: (c) => `Command \`${c}\` was rejected by the user.`,
    listedDir: 'Listed directory:',
    browsed: 'Browsed:',
    readPage: 'Read page:',
    creatingFileMsg: (f) => `Creating file: ${f}`,
    execCmdMsg: (c) => `Executing command: ${c}`,
    completedFallback: 'Completed successfully.',
    statusNaturalPause: (sec) => `Pacing requests (${sec}s)...`,
    statusScanning: 'Scanning workspace tree...',
    statusSending: (p) => `Sending task to ${p}...`,
    statusTreeRefresh: 'Workspace changed — refreshing project tree...',
    statusSendingFollowup: (p) => `Sending follow-up task to ${p}...`,
    statusThinking: (p) => `${p} is thinking...`,
    statusRatePause: (rem) => `Rate limit pause (${rem}s remaining)...`,
    statusRateResend: 'Rate limit cleared — re-sending request...',
    statusRateStop: (p) => `${p} rate limit reached — waiting for quota reset or provider switch.`,
    statusNoNewStop: 'No new response detected — task stopped safely.',
    statusIncompleteRetry: 'Incomplete response — requesting next step...',
    statusMalformedRetry: 'Incomplete edit response — requesting retry...',
    statusReadingFile: (file, rText) => `Reading file: ${file}${rText}`,
    statusListingDir: (target) => `Listing directory: ${target}`,
    statusWaitPatch: (file) => `Waiting for user approval to patch ${file}...`,
    statusApplyingPatches: (n) => `Applying ${n} patch(es)...`,
    statusCreatingFile: (f) => `Creating file: ${f}`,
    statusWaitCmd: 'Waiting for user approval to run command...',
    statusExecCmd: (c) => `Executing command: ${c}`,
    statusBrowsing: (t) => `Browsing: ${t}`,
    statusSendingResults: (p) => `Sending results back to ${p}...`,
    statusStopped: 'Task was stopped by user.',
    errRatePersisted: 'DeepSeek rate limit persisted after multiple retries.',
    noNewRespMsg: '**No new model response was detected for this turn.** Stale-answer protection prevented showing an outdated answer; no changes were made. Please re-send your prompt.',
    unusableRespMsg: '**Model response was unusable (3 consecutive attempts).** No changes were made. Re-send your prompt or switch model.',
    rateLimitChatGpt: '**ChatGPT usage limit reached.** Your free-plan quota for this window is exhausted.\n• Wait for the limit to reset, or\n• Switch to DeepSeek / Gemini from the model pill and re-send this prompt.\nThe task was stopped safely; nothing was lost.\n• MagNum blocks new ChatGPT requests during an automatic cooldown window.',
    rateLimitZai: '**Z.ai usage limit reached.** Your quota for this window is exhausted.\n• Wait for the limit to reset, or\n• Switch to DeepSeek / Gemini / ChatGPT from the model pill and re-send this prompt.\nThe task was stopped safely; nothing was lost.\n• MagNum blocks new Z.ai requests during an automatic cooldown window.',
    rateLimitGemini: '**Gemini rate limit reached (daily quota).** This account\'s quota for today is exhausted.\n• Wait until the quota resets (usually next day), or\n• Switch to DeepSeek from the model pill and re-send this prompt.\nThe task was stopped safely; nothing was lost.\n• MagNum blocks new Gemini requests during an automatic cooldown window.',
  },
  fa: {
    readFiles: 'بررسی فایل‌ها:',
    fullFile: 'کل فایل',
    linesRange: (a, b) => `خطوط \u200F${a}\u200F تا \u200F${b}\u200F`,
    lineLabel: (n) => `خط \u200F${n}\u200F`,
    moreAvailable: '⏳ بخش‌های دیگری از این فایل باقی مانده است',
    searchLabel: 'جستجو برای:',
    results: (n) => `(${n} نتیجه)`,
    noMatch: 'موردی یافت نشد.',
    patchesLabel: (a, b) => `اعمال پچ‌ها (${a}/${b}):`,
    patchOk: 'تغییرات با موفقیت اعمال شد.',
    patchErr: (m) => `خطا - \u200F${m}\u200F`,
    rejected: (f) => `تغییرات فایل \u200F\`${f}\`\u200F توسط کاربر لغو شد.`,
    cmdRejected: (c) => `اجرای دستور \u200F\`${c}\`\u200F توسط کاربر رد شد.`,
    listedDir: 'فهرست پوشه:',
    browsed: 'مرور صفحه:',
    readPage: 'خواندن صفحه:',
    creatingFileMsg: (f) => `ساخت فایل: \u200F${f}\u200F`,
    execCmdMsg: (c) => `اجرای دستور: \u200F${c}\u200F`,
    completedFallback: 'عملیات با موفقیت انجام شد.',
    statusNaturalPause: (sec) => `مکث کوتاه (\u200F${sec}\u200F ثانیه) برای پایداری اتصال...`,
    statusScanning: 'در حال بررسی ساختار پروژه...',
    statusSending: (p) => `در حال ارسال درخواست به \u200F${p}\u200F...`,
    statusTreeRefresh: 'ساختار پروژه تغییر کرده است — در حال به‌روزرسانی...',
    statusSendingFollowup: (p) => `در حال ارسال ادامه گفتگو به \u200F${p}\u200F...`,
    statusThinking: (p) => `\u200F${p}\u200F در حال تحلیل و فکر کردن است...`,
    statusRatePause: (rem) => `مکث موقت محدودیت سرویس (\u200F${rem}\u200F ثانیه باقی‌مانده)...`,
    statusRateResend: 'محدودیت برطرف شد — در حال ارسال مجدد درخواست...',
    statusRateStop: (p) => `سقف مصرف \u200F${p}\u200F پر شده است — در انتظار باز شدن سهمیه یا تغییر مدل.`,
    statusNoNewStop: 'پاسخ جدیدی دریافت نشد — عملیات به‌صورت امن متوقف گردید.',
    statusIncompleteRetry: 'پاسخ مدل کامل نبود — درخواست ادامه کار...',
    statusMalformedRetry: 'ساختار تغییرات ناقص بود — درخواست ارسال مجدد...',
    statusReadingFile: (file, rText) => `در حال خواندن فایل: \u200F${file}${rText}\u200F`,
    statusListingDir: (target) => `در حال بررسی پوشه: \u200F${target}\u200F`,
    statusWaitPatch: (file) => `در انتظار تأیید کاربر برای تغییر فایل \u200F${file}\u200F...`,
    statusApplyingPatches: (n) => `در حال اعمال \u200F${n}\u200F تغییر...`,
    statusCreatingFile: (f) => `در حال ساخت فایل: \u200F${f}\u200F`,
    statusWaitCmd: 'در انتظار تأیید کاربر برای اجرای دستور...',
    statusExecCmd: (c) => `در حال اجرای دستور: \u200F${c}\u200F`,
    statusBrowsing: (t) => `در حال مرور نشانی: \u200F${t}\u200F`,
    statusSendingResults: (p) => `در حال ارسال نتایج به \u200F${p}\u200F...`,
    statusStopped: 'عملیات توسط کاربر متوقف شد.',
    errRatePersisted: 'محدودیت سرویس \u200FDeepSeek\u200F پس از چند تلاش مجدد همچنان پابرجاست.',
    noNewRespMsg: '**پاسخ جدیدی از مدل دریافت نشد.** برای جلوگیری از نمایش پاسخ قدیمی، عملیات بدون اعمال تغییر متوقف شد. لطفاً پیام را دوباره بفرستید.',
    unusableRespMsg: '**پاسخ مدل قابل استفاده نبود (\u200F3\u200F تلاش پیاپی).** هیچ تغییری اعمال نشد؛ پیام را دوباره ارسال کنید یا مدل دیگری انتخاب نمایید.',
    rateLimitChatGpt: '**به سقف مصرف \u200FChatGPT\u200F رسیدیم.** سهمیهٔ پلن رایگان در این بازه تمام شده است.\n• تا باز شدن مجدد محدودیت صبر کنید، یا\n• از منوی انتخاب مدل به \u200FDeepSeek\u200F یا \u200FGemini\u200F تغییر دهید و همین پیام را دوباره بفرستید.\nعملیات به‌صورت امن متوقف شد؛ هیچ تغییری از دست نرفته است.\n• مگنوم تا پایان دورهٔ محدودیت، درخواست جدیدی به \u200FChatGPT\u200F نمی‌فرستد.',
    rateLimitZai: '**به سقف مصرف \u200FZ.ai\u200F رسیدیم.** سهمیهٔ فعلی این حساب تمام شده است.\n• تا باز شدن مجدد محدودیت صبر کنید، یا\n• از منوی انتخاب مدل به \u200FDeepSeek\u200F / \u200FGemini\u200F / \u200FChatGPT\u200F تغییر دهید و همین پیام را دوباره بفرستید.\nعملیات به‌صورت امن متوقف شد؛ هیچ تغییری از دست نرفته است.\n• مگنوم تا پایان دورهٔ محدودیت، درخواست جدیدی به \u200FZ.ai\u200F نمی‌فرستد.',
    rateLimitGemini: '**به سقف مصرف روزانهٔ \u200FGemini\u200F رسیدیم.** سهمیهٔ امروز این حساب گوگل تمام شده است.\n• تا شارژ مجدد سهمیه (معمولاً روز بعد) صبر کنید، یا\n• از منوی انتخاب مدل به \u200FDeepSeek\u200F یا \u200FChatGPT\u200F تغییر دهید و همین پیام را دوباره بفرستید.\nعملیات به‌صورت امن متوقف شد؛ هیچ تغییری از دست نرفته است.\n• مگنوم تا پایان دورهٔ محدودیت، درخواست جدیدی به \u200FGemini\u200F نمی‌فرستد.',
  }
};

const RATE_LIMIT_TEXT_RE = /you(?:'ve| have) reached your (?:rate |usage )?limit|you(?:'ve| have) reached (?:the|your) (?:current )?(?:usage|daily) (?:cap|quota|limit)|quota for the day|wait for it to reset|upgrade to (?:plus|pro|go further)|too many requests[\s,!.]+(?:please )?try again later|resource has been exhausted|лимит|превышен|слишком много запросов|попробуйте позже|войдите.{0,20}чтобы продолжить/i;


function looksLikeRateLimit(text) {
  if (typeof text !== 'string') return false;
  if (/```/.test(text)) return false;
  if (/"(?:action|thought|params|patches|search|replace|content)"\s*:/.test(text)) return false;
  const trimmed = text.trim();
  if (!trimmed || trimmed.length > 350) return false;
  return RATE_LIMIT_TEXT_RE.test(trimmed);
}

const CHANGE_REQUEST_RE = /```|patch_file|create_file|"search"\s*:|"replace"\s*:|\b(implement|apply|fix|add|remove|delete|refactor|rename|create|patch|replace|insert|update|change|build|install)\b|فایل|پچ|اعمال|حذف|اضافه|جایگزین|درست\s*کن|بساز|پیاده|تغییر|اصلاح|ویرایش|بنویس|رفع|فیکس/i;
const FILE_PATH_RE = /\.(tsx|jsx|ts|js|rs|py|css|html|json|md|txt)\b/i;

function detectChangeRequest(task, skill) {
  if (skill === 'ask' || skill === 'plan') return false;
  const t = String(task || '');
  if (!t.trim()) return false;
  return CHANGE_REQUEST_RE.test(t) || FILE_PATH_RE.test(t);
}

function taskReminderBlock(task) {
  const t = String(task || '').trim();
  if (!t) return '';
  const MAX = 6000;
  const body = t.length > MAX
    ? t.slice(0, Math.floor(MAX * 0.6)) + '\n…[middle truncated]…\n' + t.slice(-Math.floor(MAX * 0.4))
    : t;
  return `\n=== ACTIVE USER TASK (do NOT call "finish" until completed) ===\n${body}\n=== END TASK ===\n`;
}

const CONFUSED_FINISH_RE = /not (?:yet )?(?:been )?(?:provided|shared|attached|uploaded)|no (?:task|request) (?:was |has been )?(?:provided|specified|given)|don't have access|do not have access|no access to (?:your |the )?(?:local )?(?:files|workspace|filesystem|pc|directory)|unable to access (?:your |the )?(?:files|workspace|filesystem)|i (?:cannot|can't) (?:access|see|read|edit|modify) (?:your |the )?(?:local )?(?:files|workspace|filesystem|directory)|haven't been (?:shared|provided)|please (?:provide|share|upload|paste|send) (?:the |your )?(?:file|files|code|project|content|workspace)|in my (?:own )?(?:environment|sandbox)|دسترسی (?:به فایل(?:‌ها)? )?ندارم|به فایل‌های (?:پروژه|شما|سیستم) دسترسی ندارم|امکان دسترسی به (?:فایل|سیستم) ندارم|فایلی (?:ارسال|پیوست|بارگذاری|آپلود) نشده|لطفاً (?:فایل|کد|محتوا|پروژه).*?(?:بارگذاری|آپلود|ارسال|بفرستید|قرار دهید)/i;

function describeRead(chunks) {
  const segments = chunks[0].segments || [];
  const failures = segments.filter(segment => segment.error);
  return {
    status: failures.length ? (failures.length === segments.length ? 'failed' : 'partial') : 'succeeded',
    message: failures.length ? failures.map(segment => segment.path + ': ' + segment.error).join(' · ')
      : 'Read ' + segments.length + ' file segments'
  };
}

class CodingAgent {
  constructor(driver, tools, onEvent = null, browser = null) {
    this.driver = driver;
    this.tools = tools;
    this.onEvent = onEvent;
    this.browser = browser;
    this.controller = new AbortController();
    this.isStopped = false;
    this._stoppedBySessionExpiry = false;
    this._sessionExpiryNotified = false;
    this.pendingChunks = [];
    this.readResume = null;
    this.patchResolver = null;
    this.commandResolver = null;
    this._systemPromptSent = false;
    this.activeTask = '';
    this.taskIsChange = false;
    this.turnsExecuted = 0;
    this.readsDelivered = 0;
    this.mutationsApplied = 0;
    this.commandsExecuted = 0;
    this.prematureFinishRetries = 0;
    this.lang = 'en';
  }

  L() {
    return AGENT_STRINGS[this.lang === 'fa' ? 'fa' : 'en'] || AGENT_STRINGS.en;
  }

  resolvePendingPatch(approved = true) {
    if (typeof this.patchResolver === 'function') {
      this.patchResolver(approved);
      this.patchResolver = null;
    }
  }

  resolvePendingCommand(approved = true) {
    if (typeof this.commandResolver === 'function') {
      this.commandResolver(approved);
      this.commandResolver = null;
    }
  }

  stop() {
    this.isStopped = true;
    this.controller.abort();
    this.pendingChunks = [];
    if (this.patchResolver) {
      this.patchResolver(false);
      this.patchResolver = null;
    }
    if (this.commandResolver) {
      this.commandResolver(false);
      this.commandResolver = null;
    }
    if (this.driver) {
      return this.driver.abort();
    }
  }

  emit(event, data) {
    if (typeof this.onEvent === 'function') {
      try {
        this.onEvent(event, data);
      } catch (e) {
        console.error('Error emitting event:', e);
      }
    }
  }

  async randomDelay(minMs = 3000, maxMs = 7000, label = 'Anti-Bot Delay') {
    if (this.isStopped) return;
    const delay = Math.floor(Math.random() * (maxMs - minMs + 1)) + minMs;
    const sec = (delay / 1000).toFixed(1);
    console.log(`⏳ [${label}] Waiting ${sec}s to pace requests naturally...`);
    this.emit('agent_status', { text: this.L().statusNaturalPause(sec) });

    const startTime = Date.now();
    while (Date.now() - startTime < delay) {
      if (this.isStopped) break;
      await new Promise(r => setTimeout(r, 200));
    }
  }

  calculateReadingPacing() {
    return Math.floor(Math.random() * 600) + 1000;
  }

  parseResponse(text) {
    if (!text || typeof text !== 'string') return null;

    const cleanText = text
      .replace(/<think>[\s\S]*?<\/think>/g, '')
      .replace(/^(?:json|Copy|Download|CopyCode|Копировать|Скопировать)\s*$/gim, '')
      .replace(/^(?:json|Copy|Download|CopyCode)\s*(?=[\{\`])/i, '')
      .trim();

    const isSensitive = action => ['patch_file', 'create_file', 'execute_command'].includes(action);
    const parse = (candidate, fenced, wholeObject = false) => {
      if (!candidate) return null;
      let value;
      try {
        value = JSON.parse(candidate);
      } catch {
        value = tryParseJsonCandidate(candidate);
        if (isSensitive(value?.action)) return null;
      }
      if (!value || typeof value.action !== 'string' || (isSensitive(value.action) && !fenced && !wholeObject)) return null;
      return { ...value, _fromFence: fenced };
    };

    const direct = parse(cleanText, false, true);
    if (direct) return direct;

    // Match complete fence lines first so backticks in a JSON string do
    // not end the block. Keep single-line fences for existing providers.
    const blocks = [...cleanText.matchAll(/(?:^|\n)[ \t]*(`{3,})(?:json)?[ \t]*\r?\n([\s\S]*?)\r?\n[ \t]*\1(?=[ \t]*(?:\r?\n|$))/gi)];
    for (const block of blocks.length ? blocks.reverse() : [...cleanText.matchAll(/(`{3,})(?:json)?[ \t]*([^\r\n]*?)[ \t]*\1(?!`)/gi)].reverse()) {
      const decision = parse(block[2].trim(), true);
      if (decision) return decision;
    }

    let start = cleanText.indexOf('{');
    for (let tries = 0; start !== -1 && tries < 8; tries++) {
      const decision = parse(extractBalancedJson(cleanText, start), false);
      if (decision) return decision;
      start = cleanText.indexOf('{', start + 1);
    }
    const fallback = this.fallbackExtractAction(normalizeSmartQuotesInJson(cleanText));
    return fallback && !isSensitive(fallback.action) ? { ...fallback, _fromFence: false } : null;
  }

  fallbackExtractAction(text) {
    const actionMatch = text.match(/"action"\s*:\s*"([^"]+)"/);
    if (!actionMatch) return null;

    const action = actionMatch[1];
    const thoughtMatch = text.match(/"thought"\s*:\s*"((?:\\.|[^"\\])*)"/);
    const thought = thoughtMatch ? unescapeJsonString(thoughtMatch[1]) : '';

    if (action === 'finish') {
      const summaryMatch = text.match(/"(?:summary|answer|message)"\s*:\s*"((?:\\.|[^"\\])*)"/);
      if (summaryMatch) {
        return { thought, action: 'finish', params: { summary: unescapeJsonString(summaryMatch[1]) } };
      }
      const keyMatch = /"(?:summary|answer|message)"\s*:\s*"/.exec(text);
      if (keyMatch) {
        const start = keyMatch.index + keyMatch[0].length;
        const tailMatch = text.slice(start).match(/"\s*\}\s*\}\s*(?:```[\s\S]*)?$/);
        if (tailMatch) {
          return { thought, action: 'finish', params: { summary: unescapeJsonString(text.slice(start, start + tailMatch.index)) } };
        }
      }
      return { thought, action: 'finish', params: { summary: text.slice(0, 500) } };
    }

    if (action === 'execute_command') {
      const cmdMatch = text.match(/"(?:command|cmd)"\s*:\s*"((?:\\.|[^"\\])*)"/);
      const command = cmdMatch ? unescapeJsonString(cmdMatch[1]) : '';
      return { thought, action: 'execute_command', params: { command } };
    }

    if (action === 'read_files' || action === 'read_file') {
      const filesMatch = text.match(/"files"\s*:\s*\[([\s\S]*?)\]/);
      let files = [];
      if (filesMatch) {
        files = filesMatch[1].match(/"([^"]+)"/g)?.map(f => unescapeJsonString(f.slice(1, -1))) || [];
      }
      const singleFile = text.match(/"(?:file|path|file_path|filename)"\s*:\s*"([^"]+)"/);
      if (singleFile) files.push(unescapeJsonString(singleFile[1]));
      return { thought, action: 'read_files', params: { files } };
    }

    if (action === 'continue_reading') {
      return { thought, action: 'continue_reading', params: {} };
    }

    if (action === 'search_code') {
      const qMatch = text.match(/"(?:query|pattern|text|q)"\s*:\s*"((?:\\.|[^"\\])*)"/);
      const rMatch = text.match(/"root"\s*:\s*"((?:\\.|[^"\\])*)"/);
      if (!qMatch) return null;
      return {
        thought,
        action: 'search_code',
        params: {
          query: unescapeJsonString(qMatch[1]),
          root: rMatch ? unescapeJsonString(rMatch[1]) : undefined
        }
      };
    }

    if (action === 'list_dir') {
      const pMatch = text.match(/"(?:path|dir|file)"\s*:\s*"((?:\\.|[^"\\])*)"/);
      const dMatch = text.match(/"depth"\s*:\s*(\d+)/);
      return {
        thought,
        action: 'list_dir',
        params: {
          path: pMatch ? unescapeJsonString(pMatch[1]) : '.',
          depth: dMatch ? Number(dMatch[1]) : undefined
        }
      };
    }

    if (action === 'browse_web') {
      const uMatch = text.match(/"url"\s*:\s*"((?:\\.|[^"\\])*)"/);
      const qMatch = text.match(/"query"\s*:\s*"((?:\\.|[^"\\])*)"/);
      return {
        thought,
        action: 'browse_web',
        params: {
          url: uMatch ? unescapeJsonString(uMatch[1]) : undefined,
          query: qMatch ? unescapeJsonString(qMatch[1]) : undefined
        }
      };
    }

    if (action === 'read_page') {
      const sMatch = text.match(/"start_line"\s*:\s*(\d+)/);
      const eMatch = text.match(/"end_line"\s*:\s*(\d+)/);
      return {
        thought,
        action: 'read_page',
        params: {
          start_line: sMatch ? Number(sMatch[1]) : undefined,
          end_line: eMatch ? Number(eMatch[1]) : undefined
        }
      };
    }

    if (action === 'create_file') {
      const contentKeyMatch = /"(?:content|code|text)"\s*:\s*"/.exec(text);
      let file = '';
      if (contentKeyMatch) {
        const beforeContent = text.slice(0, contentKeyMatch.index);
        const fBefore = beforeContent.match(/"(?:file|path|file_path|filename)"\s*:\s*"((?:\\.|[^"\\])*)"/);
        if (fBefore) file = unescapeJsonString(fBefore[1]).trim();
      }
      if (!file) {
        const allFiles = Array.from(text.matchAll(/"(?:file|path|file_path|filename)"\s*:\s*"((?:\\.|[^"\\])*)"/g));
        if (allFiles.length) file = unescapeJsonString(allFiles[allFiles.length - 1][1]).trim();
      }

      let content = null;
      if (contentKeyMatch) {
        const cStart = contentKeyMatch.index + contentKeyMatch[0].length;
        const tailStr = text.slice(cStart);
        const strictMatch = tailStr.match(/^((?:\\.|[^"\\])*)"\s*(?:,|\})/);
        if (strictMatch) {
          content = unescapeJsonString(strictMatch[1]);
        } else {
          const nextKeyTail = tailStr.match(/"\s*,\s*"(?:file|path|file_path|filename|overwrite)"\s*:/);
          const endObjTail =
            tailStr.match(/"\s*\}\s*\}\s*(?:```[\s\S]*)?$/) ||
            tailStr.match(/"\s*\}\s*(?:```[\s\S]*)?$/);
          if (nextKeyTail) {
            content = unescapeJsonString(tailStr.slice(0, nextKeyTail.index));
          } else if (endObjTail) {
            content = unescapeJsonString(tailStr.slice(0, endObjTail.index));
          }
        }
      }

      if (!file || content === null) {
        return { thought, action: 'create_file', params: {} };
      }
      return { thought, action: 'create_file', params: { file, content } };
    }

    if (action === 'patch_file') {
      const patchesIdx = text.indexOf('"patches"');
      const parentFileMatch = text.slice(0, patchesIdx !== -1 ? patchesIdx : text.length)
        .match(/"(?:file|path|file_path|filename)"\s*:\s*"((?:\\.|[^"\\])*)"/);
      const parentFile = parentFileMatch ? unescapeJsonString(parentFileMatch[1]).trim() : '';

      const grab = (re) => Array.from(text.matchAll(re)).map(m => m[1]);
      const files = grab(/"(?:file|path|file_path|filename)"\s*:\s*"((?:\\.|[^"\\])*)"/g).map(s => unescapeJsonString(s).trim());
      const searches = grab(/"(?:search|old|old_code|find)"\s*:\s*"((?:\\.|[^"\\])*)"/g).map(s => unescapeJsonString(s));
      const replaces = grab(/"(?:replace|new|new_code|replacement)"\s*:\s*"((?:\\.|[^"\\])*)"/g).map(s => unescapeJsonString(s));

      const patches = [];
      for (let i = 0; i < searches.length; i++) {
        const f = files[i] || parentFile || (files.length === 1 ? files[0] : '');
        if (!f || !searches[i]) continue;
        patches.push({
          file: f,
          search: searches[i],
          replace: i < replaces.length ? replaces[i] : ''
        });
      }
      const seenPatch = new Set();
      const uniquePatches = patches.filter(p => {
        const k = p.file + '||' + p.search + '||' + p.replace;
        if (seenPatch.has(k)) return false;
        seenPatch.add(k);
        return true;
      });
      return { thought, action: 'patch_file', params: { patches: uniquePatches } };
    }

    return { thought, action, params: {} };
  }

  async observeTool(action, target, execute, summarize = result => ({
    status: result?.status || (result?.success === false || result?.error ? 'failed' : 'succeeded'),
    message: result?.error || result?.message
  })) {
    this.emit('tool_started', { action, target });
    try {
      const result = await execute();
      this.emit('tool_result', { action, target, ...summarize(result) });
      return result;
    } catch (error) {
      this.emit('tool_result', { action, target, status: this.isStopped ? 'cancelled' : 'failed', message: error.message });
      throw error;
    }
  }

  async run(task, options = {}) {
    this.isStopped = false;
    this._stoppedBySessionExpiry = false;
    this._sessionExpiryNotified = false;
    this.pendingChunks = [];
    this.readResume = null;
    const P = options.provider === 'gemini' ? 'Gemini' : options.provider === 'chatgpt' ? 'ChatGPT' : options.provider === 'zai' ? 'Z.ai' : 'DeepSeek';
    this.activeTask = String(task || '');
    this.taskIsChange = detectChangeRequest(this.activeTask, options.skill);
    this.turnsExecuted = 0;
    this.readsDelivered = 0;
    this.mutationsApplied = 0;
    this.commandsExecuted = 0;
    this.prematureFinishRetries = 0;
    this.lang = options.lang === 'fa' ? 'fa' : 'en';
    if (this.driver) this.driver.lang = this.lang;
    const L = this.L();

    const windowSummary = (chunk) => {
      const rows = (chunk.segments || []).map(s => s.error
        ? `• \`${s.path}\` (❌ ${s.error})`
        : s.isComplete
          ? `• \`${s.path}\` (${L.fullFile} — ${s.totalFileLines})`
          : `• \`${s.path}\` (${L.linesRange(s.startLine, s.endLine)} / ${s.totalFileLines})`
      );
      if (chunk.hasMore) rows.push(L.moreAvailable);
      return rows.join('\n');
    };

    let lastReadSignature = null;
    let lastSearchSignature = null;
    let lastListSignature = null;
    let consecutiveFormatRetries = 0;
    let consecutiveMalformedRetries = 0;
    let consecutiveUnfencedEditRetries = 0;

    const isFirstMessage = (options.isFirstMessage !== undefined)
      ? Boolean(options.isFirstMessage)
      : !this._systemPromptSent;
    const systemPromptAlreadySent = (options.systemPromptSent !== undefined)
      ? Boolean(options.systemPromptSent)
      : this._systemPromptSent;

    if (typeof options.deepThink === 'boolean' && options.provider === 'deepseek' && this.driver?.setDeepThink) {
      await this.driver.setDeepThink(options.deepThink);
    }
    if (options.provider === 'gemini' && typeof options.thinkingLevel === 'string' && this.driver?.setThinkingLevel) {
      await this.driver.setThinkingLevel(options.thinkingLevel);
    }
    if (options.provider === 'chatgpt' && this.driver?.setThinkEnabled) {
      await this.driver.setThinkEnabled(typeof options.chatgptThink === 'boolean' ? options.chatgptThink : true);
    }
    if (options.provider === 'zai') {
      if (typeof options.zaiThinking === 'string' && this.driver) {
        this.driver.thinkingLevel = options.zaiThinking;
      }
    }

    const modeInstructions = options.skill && MODE_PROMPTS[options.skill] ? MODE_PROMPTS[options.skill] : '';

    let initialMessage;
    const sendingFullPrompt = isFirstMessage || !systemPromptAlreadySent;

    if (sendingFullPrompt) {
      const projectTree = (typeof options.projectTree === 'string')
        ? options.projectTree
        : await this.tools.getProjectTree();
      console.log('\n🔍 Scanning workspace tree...');
      this.emit('agent_status', { text: this.L().statusScanning });
      if (this.isStopped) return;

      initialMessage = `${SYSTEM_PROMPT}${modeInstructions}

=== PROJECT FILE TREE ===
${projectTree}
========================
USER TASK:
${task}

IMPORTANT REMINDER FOR THIS FIRST TURN:
- You have NO internal/local files inside your chat environment. Do NOT look inside yourself for files and do NOT say you cannot access them.
- Outputting ONE valid \`\`\`json block IS YOUR ONLY WAY to use tools. MagNum executes your JSON on the user's PC and returns "TOOL RESULT:" in the next turn.
- MANDATORY FORMAT: Start your reply on line 1 with \`\`\`json and end on the last line with \`\`\` (NOTHING outside it). NEVER output unwrapped plain-text JSON. Use \`\`\`\`json if your JSON contains \`\`\`.`;

      console.log(`📤 Sending system prompt + task to ${P}...`);
      this.emit('agent_status', { text: this.L().statusSending(P) });
    } else {
      const treeSection = (typeof options.treeUpdate === 'string' && options.treeUpdate)
        ? `\n=== UPDATED WORKSPACE TREE ===\n${options.treeUpdate}\n========================\n`
        : '';
      if (treeSection) {
        console.log('🌲 Workspace structure changed since last turn — sending updated file tree...');
        this.emit('agent_status', { text: this.L().statusTreeRefresh });
      }
      initialMessage = `${modeInstructions}NEW USER TASK:
${task}
${treeSection}
MANDATORY FORMAT: Reply ONLY with ONE fenced \`\`\`json code block (first line MUST be \`\`\`json, last line MUST be \`\`\`, nothing outside it; use \`\`\`\`json if your strings contain \`\`\`). NEVER output unwrapped plain-text JSON.`;
      console.log('📤 Sending FOLLOW-UP task only (system prompt already in context)...');
      this.emit('agent_status', { text: this.L().statusSendingFollowup(P) });
    }

    try {
    await new Promise(r => setTimeout(r, Math.floor(Math.random() * 700) + 700));
    if (this.isStopped) return;

    this.driver._onCaptcha = (captchaState) => {
      if (!this.isStopped) this.emit('captcha_state', captchaState);
    };
    let lastSentMessage = initialMessage;
    await this.driver.sendMessage(initialMessage, options);
    if (sendingFullPrompt) this._systemPromptSent = true;

    this.emit('provider_prompt_sent', { url: await this.driver.getChatUrl() });

    let rateLimitStop = false;
    let rateLimitProvider = null;
    let noNewStop = false;
    let loopRepeatCount = 0;

    while (true) {
      if (this.isStopped) break;

      this.emit('run_step', { text: 'Waiting for ' + P });
      this.emit('agent_status', { text: this.L().statusThinking(P) });

      let response;
      let rateLimitAttempts = 0;
      const MAX_RATE_LIMIT_RETRIES = 3;

      while (true) {
        if (this.isStopped) break;
        try {
          response = await this.driver.waitForCompletion(
            (progress) => {
              if (this.isStopped) return;
              const live = extractSafeLiveStream(progress && progress.text ? progress.text : '');
              this.emit('agent_streaming', { text: live.prose, thought: live.thought, action: null });
            },
            (statusText) => {
              if (this.isStopped) return;
              this.emit('agent_status', { text: statusText });
            },
            (retryInfo) => {
              if (this.isStopped) return;
              this.emit('network_retry', retryInfo);
            },
            (captchaState) => {
              if (this.isStopped) return;
              this.emit('captcha_state', captchaState);
            }
          );
          this.emit('chat_url_captured', { url: await this.driver.getChatUrl() });
          if (!this.isStopped) this.driver.assertSendTarget?.();
          break;
        } catch (waitErr) {
          if (this.isStopped) break;
          if (waitErr.code === 'NO_NEW_RESPONSE' || (waitErr.message && waitErr.message.includes('NO_NEW_RESPONSE'))) {
            console.warn('⚠️ Stale-answer protection: no new model response detected — stopping safely.');
            noNewStop = true;
            break;
          }
          if (waitErr.code === 'CAPTCHA_REQUIRED') {
            throw waitErr;
          }
          if (waitErr.code === 'GEMINI_RATE_LIMIT' || (waitErr.message && waitErr.message.includes('GEMINI_RATE_LIMIT'))) {
            console.warn('⚠️ Gemini rate limit / quota reached — stopping task with a clear notice.');
            rateLimitStop = true;
            rateLimitProvider = 'gemini';
            break;
          }
          if (waitErr.code === 'CHATGPT_RATE_LIMIT' || (waitErr.message && waitErr.message.includes('CHATGPT_RATE_LIMIT'))) {
            console.warn('⚠️ ChatGPT usage/rate limit reached — stopping task with a clear notice.');
            rateLimitStop = true;
            rateLimitProvider = 'chatgpt';
            break;
          }
          if (waitErr.code === 'CHATGPT_LOGIN_REQUIRED' || (waitErr.message && waitErr.message.includes('CHATGPT_LOGIN_REQUIRED'))) {
            throw waitErr;
          }
          if (waitErr.code === 'ZAI_RATE_LIMIT' || (waitErr.message && waitErr.message.includes('ZAI_RATE_LIMIT'))) {
            console.warn('⚠️ Z.ai rate limit / quota reached — stopping task with a clear notice.');
            rateLimitStop = true;
            rateLimitProvider = 'zai';
            break;
          }
          if (waitErr.code === 'ZAI_LOGIN_REQUIRED' || (waitErr.message && waitErr.message.includes('ZAI_LOGIN_REQUIRED'))) {
            throw waitErr;
          }
          if (waitErr.code === 'LENGTH_LIMIT_REACHED' || (waitErr.message && waitErr.message.includes('LENGTH_LIMIT_REACHED'))) {
            if (rateLimitAttempts >= MAX_RATE_LIMIT_RETRIES) {
              throw new Error(this.L().errRatePersisted);
            }
            rateLimitAttempts++;

            const cooldownSec = Math.floor(Math.random() * (105 - 65 + 1)) + 65;
            console.log(`⏳ [Rate Limit Pause] DeepSeek throttled. Pausing for ${cooldownSec}s...`);

            const startTime = Date.now();
            while (Date.now() - startTime < cooldownSec * 1000) {
              if (this.isStopped) return;
              const rem = Math.ceil((cooldownSec * 1000 - (Date.now() - startTime)) / 1000);
              this.emit('agent_status', {
                text: this.L().statusRatePause(rem)
              });
              await new Promise(r => setTimeout(r, 1000));
            }

            if (this.isStopped) return;

            console.log('🔄 Rate limit cleared. Re-sending the current turn message to DeepSeek...');
            this.emit('agent_status', { text: this.L().statusRateResend });
            await this.driver.sendMessage(lastSentMessage, { provider: options.provider, lang: this.lang });
            continue;
          }
          throw waitErr;
        }
      }

      this.emit('agent_streaming_end', {});

      if (rateLimitStop) {
        const rlProvider = rateLimitProvider === 'chatgpt' ? 'chatgpt'
          : (rateLimitProvider === 'zai' ? 'zai'
          : (rateLimitProvider === 'gemini' ? 'gemini'
          : (options.provider === 'chatgpt' ? 'chatgpt' : options.provider === 'zai' ? 'zai' : 'gemini')));
        this.emit('provider_rate_limit', { provider: rlProvider });
        if (rlProvider === 'gemini') this.emit('gemini_rate_limit', { provider: 'gemini' });
        const msg = rlProvider === 'chatgpt' ? L.rateLimitChatGpt
          : rlProvider === 'zai' ? L.rateLimitZai
          : L.rateLimitGemini;
        this.emit('agent_status', { text: this.L().statusRateStop(P) });
        this.emit('agent_message', { role: 'agent', text: msg, thought: '', action: 'finish' });
        this.emit('task_finished', { summary: msg, outcome: 'failed' });
        break;
      }
      if (this.isStopped) break;


      if (noNewStop) {
        const msg = this.L().noNewRespMsg;
        this.emit('agent_status', { text: this.L().statusNoNewStop });
        this.emit('agent_message', { role: 'agent', text: msg, thought: '', action: 'finish' });
        this.emit('task_finished', { summary: msg, outcome: 'failed' });
        break;
      }

      const decision = this.parseResponse(response);

      if (!decision || !decision.action) {
        if ((options.provider === 'gemini' || options.provider === 'chatgpt' || options.provider === 'zai') && looksLikeRateLimit(response)) {
          console.warn('⚠️ Plain-text rate-limit response detected — stopping without retry.');
          const rlProvider = options.provider;
          this.emit('provider_rate_limit', { provider: rlProvider });
          if (rlProvider === 'gemini') this.emit('gemini_rate_limit', { provider: 'gemini' });
          const msg = rlProvider === 'chatgpt' ? L.rateLimitChatGpt
            : rlProvider === 'zai' ? L.rateLimitZai
            : L.rateLimitGemini;
          this.emit('agent_status', { text: this.L().statusRateStop(P) });
          this.emit('agent_message', { role: 'agent', text: msg, thought: '', action: 'finish' });
          this.emit('task_finished', { summary: msg, outcome: 'failed' });
          break;
        }

        consecutiveFormatRetries++;
        if (consecutiveFormatRetries > 2) {
          const limitMsg = this.L().unusableRespMsg;
          this.emit('agent_message', { role: 'agent', text: limitMsg, thought: '', action: 'finish' });
          this.emit('task_finished', { summary: limitMsg, outcome: 'failed' });
          break;
        }
        console.log('⚠️ Response is not JSON action. Model output was:\n', String(response || '').slice(-300));
        await this.randomDelay(2000, 3500, 'Format Retry');
        if (this.isStopped) break;

         const formatRetryMsg =
           `Your last reply was plain text or unwrapped instead of a fenced \`\`\`json code block.\n` +
           `MANDATORY FORMAT (EVERY TURN): Line 1 MUST be \`\`\`json (or \`\`\`\`json if your JSON contains \`\`\`) and the last line MUST be the matching closing fence, with NOTHING outside it. NEVER output raw/plain-text JSON.\n` +
           `Use ONLY standard ASCII double quotes (") — NEVER use « » or “ ” in JSON.\n` +
           `You have NO internal access to files — outputting a \`\`\`json action block IS your ONLY way to use tools on the user's workspace.\n` +
          (this.taskIsChange
            ? `Inspect or search the workspace now:\n\`\`\`json\n{"thought": "Inspect target file", "action": "read_files", "params": {"files": ["path/from/tree"]}}\n\`\`\`\n` + taskReminderBlock(this.activeTask)
            : `If you need to inspect workspace files, call "read_files" or "search_code" JSON. Otherwise reply with "finish" JSON:\n\`\`\`json\n{"thought": "Reply to user", "action": "finish", "params": {"summary": "Your Markdown answer"}}\n\`\`\``);

        lastSentMessage = formatRetryMsg;
        await this.driver.sendMessage(formatRetryMsg, { provider: options.provider, lang: this.lang });
        continue;
      }

      consecutiveFormatRetries = 0;

      const fullThought = decision.thought || '';
      this.turnsExecuted++;
      console.log(`\n💭 Thought: ${fullThought || 'Processing...'}`);
      console.log(`⚡ Action: [${decision.action}]`);

      if ((decision.action === 'patch_file' || decision.action === 'create_file') && decision._fromFence === false) {
        if (consecutiveUnfencedEditRetries < 2) {
          consecutiveUnfencedEditRetries++;
          console.warn(`⚠️ ${decision.action} was output as plain text without a code fence (Markdown strips backticks/backslashes). Requesting fenced resend (${consecutiveUnfencedEditRetries}/2)...`);
          this.emit('agent_status', { text: this.L().statusMalformedRetry });
          await this.randomDelay(1200, 2200, 'Fence Enforcement');
          if (this.isStopped) break;
          const fenceRetryMsg =
            `REJECTED: Your "${decision.action}" JSON was sent as plain text instead of inside a fenced \`\`\`json code block.\n` +
            `When JSON is outside a code fence, Markdown strips backticks (\`), halves backslashes (\\\\), and unescapes quotes ("), which corrupts code edits. NO files were modified.\n` +
            `Resend your "${decision.action}" inside ONE fenced code block:\n` +
            `- Line 1 MUST be \`\`\`json and the last line MUST be \`\`\` (NOTHING outside it).\n` +
            `- Because code files may contain triple backticks (\`\`\`), wrap the outer block with FOUR backticks (\`\`\`\`json on line 1 and \`\`\`\` on the last line) if needed.\n` +
            (this.taskIsChange ? taskReminderBlock(this.activeTask) : '');
          lastSentMessage = fenceRetryMsg;
          await this.driver.sendMessage(fenceRetryMsg, { provider: options.provider, lang: this.lang });
          continue;
        }
        const message = this.L().unusableRespMsg;
        this.emit('agent_message', { role: 'agent', text: message, action: 'finish' });
        this.emit('task_finished', { summary: message, outcome: 'failed' });
        break;
      } else {
        consecutiveUnfencedEditRetries = 0;
      }

      if (decision.action === 'finish') {
        const rawSummary = decision.params?.summary || decision.params?.answer || decision.params?.message || '';
        const noSummary = !String(rawSummary).trim();
        const hasMutatedOrRan = this.mutationsApplied > 0 || this.commandsExecuted > 0;
        const hasAnyTool = this.readsDelivered > 0 || hasMutatedOrRan;
        const confused = !hasAnyTool && (CONFUSED_FINISH_RE.test(String(rawSummary)) || CONFUSED_FINISH_RE.test(fullThought));
        const premature = (
          noSummary ||
          confused ||
          (this.taskIsChange && !hasMutatedOrRan && this.turnsExecuted <= 2)
        ) && this.prematureFinishRetries < 2;
        if (premature) {
          this.prematureFinishRetries++;
          console.warn(`🛑 finish rejected (${this.prematureFinishRetries}/2): reads=${this.readsDelivered}, edits=${this.mutationsApplied}, cmds=${this.commandsExecuted}, noSummary=${noSummary}, confused=${confused}.`);
          this.emit('agent_status', { text: this.L().statusIncompleteRetry });
          const corrective = confused
            ? `Your "finish" was rejected because you claimed you cannot access files or asked the user to upload/provide them.\n` +
              `CRITICAL: Do NOT look for files inside your own environment. The files in PROJECT FILE TREE live on the user's PC, and outputting JSON IS your ONLY tool to read/search/edit them.\n` +
              `MagNum will execute your JSON locally and return "TOOL RESULT:" in the next message.\n` +
              `Reply ONLY with ONE \`\`\`json block right now (use "read_files" or "search_code"):\n` +
              `\`\`\`json\n{"thought": "Read relevant project files", "action": "read_files", "params": {"files": ["path/from/tree"]}}\n\`\`\`\n` +
              taskReminderBlock(this.activeTask)
            : `Your "finish" was rejected because this is a code-change task and 0 edits have been applied${noSummary ? ' (summary was empty)' : ''}.\n` +
              `Do NOT ask the user to upload files or clarify. Reply ONLY with the next \`\`\`json action ("read_files", "search_code", "patch_file", or "create_file").` +
              taskReminderBlock(this.activeTask);
          await this.randomDelay(1500, 2500, 'Contract Enforcement');
          if (this.isStopped) break;
          lastSentMessage = corrective;
          await this.driver.sendMessage(corrective, { provider: options.provider, lang: this.lang });
          continue;
        }
        const summary = String(rawSummary).replace(/<\/?(?:PRIVATE_NOTE|badge|details|summary)[^>]*>/gi, '').trim() || this.L().completedFallback;
        console.log('\n🎉 Task Finished!');

        this.emit('agent_streaming_end', {});
        this.emit('agent_message', {
          role: 'agent',
          text: summary,
          thought: fullThought,
          action: 'finish'
        });
        this.emit('task_finished', { summary });
        break;
      }

      let toolFeedback = '';

      if (decision.action === 'read_files' || decision.action === 'read_file') {
        let files = [];
        let ranges = {};
        if (decision.action === 'read_file') {
          const singleFile = decision.params?.file || decision.params?.path || decision.params?.file_path || decision.params?.filename;
          if (singleFile) {
            files = [String(singleFile).trim()];
            if (decision.params.start_line || decision.params.end_line) {
              ranges[files[0]] = { start_line: decision.params.start_line, end_line: decision.params.end_line };
            }
          }
        } else {
          const rawFiles = decision.params?.files || decision.params?.paths;
          if (Array.isArray(rawFiles)) {
            files = rawFiles.filter(f => typeof f === 'string' && f.trim()).map(f => f.trim());
          } else if (typeof decision.params?.file === 'string' && decision.params.file.trim()) {
            files = [decision.params.file.trim()];
          } else if (typeof decision.params?.path === 'string' && decision.params.path.trim()) {
            files = [decision.params.path.trim()];
          }
          ranges = decision.params?.ranges || {};
        }

        if (files.length === 0) {
          toolFeedback = 'TOOL RESULT: Error - "files" list was empty. Provide non-empty workspace paths, e.g. {"action": "read_files", "params": {"files": ["path/to/file"]}}.';
        } else {
        const currentSignature = files.map(f => {
          const r = ranges[f];
          return `${f}:${r ? `${r.start_line || 1}-${r.end_line || 'end'}` : 'FULL'}`;
        }).sort().join('|');

        const isRepeat = currentSignature === lastReadSignature;
        const hasResume = Array.isArray(this.readResume) && this.readResume.length > 0;

        if (isRepeat && !hasResume) {
          loopRepeatCount++;
          console.log(`🛑 Loop detected (${loopRepeatCount}x): same window re-requested, nothing left to deliver.`);
          toolFeedback = loopRepeatCount >= 2
            ? `⚠️ HARD STOP: You requested the EXACT same files/ranges ${loopRepeatCount} times and ALL of that content was already delivered. Further identical reads will be IGNORED.\n- If you located the issue: reply with "patch_file" NOW.\n- If you need a symbol location: reply with "search_code" NOW.\n- If you have enough context: reply with "finish" NOW.`
            : `⚠️ NOTICE: These exact files/ranges were already fully delivered in the previous window.\n- Do NOT re-read delivered lines.\n- If more lines remain, use "continue_reading" for the next 1000-line window.\n- Otherwise proceed with "patch_file", "search_code", or "finish".`;
        } else {
          loopRepeatCount = 0;
          let effFiles = files;
          let effRanges = ranges;
          if (isRepeat && hasResume) {
            effFiles = this.readResume.map(r => r.path);
            effRanges = {};
            for (const r of this.readResume) {
              if (r.startLine >= 1) effRanges[r.path] = { start_line: r.startLine, end_line: r.endLine };
            }
          }
          lastReadSignature = currentSignature;
          console.log('📖 Reading window (≤1000 lines):', effFiles.join(', '));
          const chunks = await this.observeTool(decision.action, effFiles.join(', '), () => this.tools.prepareFileChunks(effFiles, effRanges, 1000, (filePath, range) => {
            const rText = range && (range.start_line || range.end_line)
              ? ` (lines ${range.start_line || 1}-${range.end_line || 'end'})`
              : ' (from line 1)';
            this.emit('agent_status', { text: this.L().statusReadingFile(filePath, rText) });
          }), describeRead);
          const chunk = chunks[0];
          this.readResume = chunk.hasMore ? chunk.remaining : null;
          this.emit('agent_message', {
            role: 'agent',
            text: `**${L.readFiles}**\n${windowSummary(chunk)}`,
            thought: fullThought,
            action: decision.action,
            files
          });
          this.readsDelivered++;
          toolFeedback = chunk.formattedMessage;
        }
        }
      }
      else if (decision.action === 'search_code') {
        const query = decision.params?.query || '';
        const searchSig = `${query}::${decision.params?.root || ''}`;
        if (searchSig === lastSearchSignature) {
          toolFeedback = '⚠️ NOTICE: You already ran this EXACT search in the previous turn — its results are above in your context. Do NOT repeat it. Either read the suggested "window" of the relevant hit with "read_file", or refine the query to a longer / more unique literal.';
        } else {
          lastSearchSignature = searchSig;
          console.log(`🔍 Searching code for: "${query}"`);
          const searchResult = await this.observeTool('search_code', query,
            () => this.tools.searchCode(query, 25, decision.params?.root || null),
            result => result.success === false ? { status: 'failed', message: result.error }
              : { status: 'succeeded', message: result.totalMatches + ' matches' });
          const hits = searchResult.matches || [];
          const searchMatchesText = hits.length > 0
            ? hits.slice(0, 5).map(m => `• \`${m.file}\` (${L.lineLabel(m.line)}${m.totalLines ? ` / ${m.totalLines}` : ''}): \`${m.snippet}\``).join('\n')
            : `• *${L.noMatch}*`;
          this.emit('agent_message', {
            role: 'agent',
            text: `**${L.searchLabel}** \`${query}\` ${L.results(searchResult.totalMatches)}\n${searchMatchesText}`,
            thought: fullThought,
            action: 'search_code'
          });
          const nextStep = hits.length > 0
            ? `\n\nNEXT STEP: pick the relevant hit and call "read_file" with its "window" (start_line/end_line), or request multiple slices in one "read_files" call.`
            : `\n\nNo matches. "search_code" is a literal case-sensitive substring. Try a shorter unique token.`;
          toolFeedback = `TOOL RESULT:\n\`\`\`json\n${JSON.stringify(searchResult, null, 2)}\n\`\`\`${nextStep}`;
        }
      }
      else if (decision.action === 'list_dir') {
        const target = decision.params?.path || '.';
        const depth = typeof decision.params?.depth === 'number' ? decision.params.depth : 3;

        if (lastListSignature === `${target}:${depth}`) {
          console.log(`🛑 Loop detected on list_dir: ${target}`);
          toolFeedback = `⚠️ NOTICE: You already received the directory listing for "${target}" in the previous turn. Proceed directly with "read_files" or "finish".`;
        } else {
          lastListSignature = `${target}:${depth}`;
          console.log(`📂 Listing directory: ${target}`);
          this.emit('agent_status', { text: this.L().statusListingDir(target) });
          const listResult = await this.observeTool('list_dir', target, () => this.tools.listDirectory(target, depth));
          this.emit('agent_message', {
            role: 'agent',
            text: `**${this.L().listedDir}** \`${listResult.path}\``,
            thought: fullThought,
            action: 'list_dir'
          });
          toolFeedback = `TOOL RESULT:\n\`\`\`\n${listResult.tree}\n\`\`\``;
        }
      }
      else if (decision.action === 'continue_reading') {
        if (Array.isArray(this.readResume) && this.readResume.length > 0) {
          const files = this.readResume.map(r => r.path);
          const ranges = {};
          for (const r of this.readResume) {
            if (r.startLine >= 1) ranges[r.path] = { start_line: r.startLine, end_line: r.endLine };
          }
          const chunks = await this.observeTool('continue_reading', files.join(', '),
            () => this.tools.prepareFileChunks(files, ranges, 1000), describeRead);
          const chunk = chunks[0];
          this.readResume = chunk.hasMore ? chunk.remaining : null;
          lastReadSignature = null;
          loopRepeatCount = 0;
          this.emit('agent_message', {
            role: 'agent',
            text: `**${L.readFiles}**\n${windowSummary(chunk)}`,
            thought: fullThought,
            action: 'continue_reading',
            files
          });
          this.readsDelivered++;
          toolFeedback = chunk.formattedMessage;
        } else {
          toolFeedback = 'All requested file content has already been delivered completely. Proceed with "patch_file" / "search_code" / "finish".';
        }
      }
      else if (decision.action === 'patch_file') {
        lastReadSignature = null;
        let patchResult;

        const parentFile = String(
          decision.params?.file || decision.params?.path || decision.params?.file_path || decision.params?.filename || decision.file || ''
        ).trim();
        let rawPatches = [];
        if (Array.isArray(decision.params?.patches) && decision.params.patches.length > 0) {
          rawPatches = decision.params.patches;
        } else if (decision.params && (parentFile || decision.params.search || decision.params.old || decision.params.old_code || decision.params.find)) {
          rawPatches = [decision.params];
        }

        const patchesList = rawPatches
          .filter(p => p && typeof p === 'object')
          .map(p => ({
            file: String(p.file || p.path || p.file_path || p.filename || parentFile || '').trim(),
            search: typeof p.search === 'string' ? p.search : (typeof p.old === 'string' ? p.old : (typeof p.old_code === 'string' ? p.old_code : (typeof p.find === 'string' ? p.find : ''))),
            replace: typeof p.replace === 'string' ? p.replace : (typeof p.new === 'string' ? p.new : (typeof p.new_code === 'string' ? p.new_code : (typeof p.replacement === 'string' ? p.replacement : '')))
          }))
          .filter(p => p.file && p.search);

        if (patchesList.length === 0) {
          consecutiveMalformedRetries++;
          if (consecutiveMalformedRetries > 2) {
            const limitMsg = this.L().unusableRespMsg;
            this.emit('agent_message', { role: 'agent', text: limitMsg, thought: '', action: 'finish' });
            this.emit('task_finished', { summary: limitMsg, outcome: 'failed' });
            taskFinished = true;
            break;
          }
          console.warn('⚠️ patch_file arrived with missing file path or malformed/truncated JSON. Requesting resend...');
          await this.randomDelay(1200, 2200, 'Patch Parse Retry');
          if (this.isStopped) break;
           const retryMsg =
             `Your previous patch_file JSON could not be parsed or was missing "file"/"search".\n` +
             `Put your reply inside ONE fenced \`\`\`json code block on its own lines using ONLY standard ASCII quotes (") — NEVER « » or „ “ (escape newlines as \`\\n\` and double quotes as \`\\"\`):\n` +
             `\`\`\`json\n{\n  "thought": "Apply patches",\n  "action": "patch_file",\n  "params": {\n    "patches": [{"file": "...", "search": "...", "replace": "..."}]\n  }\n}\n\`\`\`\n` +
             (this.taskIsChange ? taskReminderBlock(this.activeTask) : '');
          this.emit('agent_status', { text: this.L().statusMalformedRetry });
          lastSentMessage = retryMsg;
          await this.driver.sendMessage(retryMsg, { provider: options.provider, lang: this.lang });
          continue;
        }

        consecutiveMalformedRetries = 0;
        const isAutoApply = Boolean(options.autoApplyPatch);

        if (!isAutoApply && patchesList.length > 0) {
          const firstPatch = patchesList[0];
          this.emit('agent_status', { text: this.L().statusWaitPatch(firstPatch.file) });

          this.emit('patch_proposed', {
            file: firstPatch.file,
            search: firstPatch.search,
            replace: firstPatch.replace,
            patch: firstPatch,
            patches: patchesList
          });

          const approved = await new Promise(resolve => {
            this.patchResolver = resolve;
          });

          if (this.isStopped) break;
          if (!approved) {
            toolFeedback = 'TOOL RESULT: The user REJECTED this patch. Explain alternatives or call "finish".';
            this.emit('agent_message', {
              role: 'agent',
              text: L.rejected(firstPatch.file),
              thought: fullThought,
              action: 'patch_file'
            });
            lastSentMessage = toolFeedback;
            await this.driver.sendMessage(toolFeedback, { provider: options.provider, lang: this.lang });
            continue;
          }
        }

        this.emit('agent_status', { text: this.L().statusApplyingPatches(patchesList.length) });
        patchResult = await this.observeTool('patch_file', patchesList.map(p => p.file).join(', '),
          () => this.tools.patchBatch(patchesList, { captureEdits: true }),
          result => ({
            status: result.success ? 'succeeded' : result.successful ? 'partial' : 'failed',
            message: [result.successful + '/' + result.total + ' patches succeeded', ...result.details
              .filter(detail => !detail.success).map(detail => detail.message)].join(' · ')
          }));
        if (patchResult && patchResult.successful > 0) this.mutationsApplied += patchResult.successful;

        const summaryLines = patchResult.details.map(d =>
          d.success ? `• \`${d.file}\`: ${L.patchOk}` : `• \`${d.file}\`: ${L.patchErr(d.message)}`
        ).join('\n');

        const userFacingText = `**${L.patchesLabel(patchResult.successful, patchResult.total)}**\n${summaryLines}`;

        const successfulEdits = patchResult.details.flatMap(detail => detail.edit ? [{ file: detail.file, ...detail.edit }] : []);

        this.emit('agent_message', {
          role: 'agent',
          text: userFacingText,
          thought: fullThought,
          action: 'patch_file',
          result: patchResult,
          edits: successfulEdits
        });

        toolFeedback = `TOOL RESULT:\n\`\`\`json\n${JSON.stringify({ ...patchResult, details: patchResult.details.map(({ file, success, message }) => ({ file, success, message })) }, null, 2)}\n\`\`\``;
      }
      else if (decision.action === 'create_file') {
        const file = String(
          decision.params?.file || decision.params?.path || decision.params?.file_path || decision.params?.filename || decision.file || ''
        ).trim();
        const content = decision.params?.content ?? decision.params?.code ?? decision.params?.text;

        if (!file || typeof content !== 'string') {
          consecutiveMalformedRetries++;
          if (consecutiveMalformedRetries > 2) {
            const limitMsg = this.L().unusableRespMsg;
            this.emit('agent_message', { role: 'agent', text: limitMsg, thought: '', action: 'finish' });
            this.emit('task_finished', { summary: limitMsg, outcome: 'failed' });
            taskFinished = true;
            break;
          }
          console.warn('⚠️ create_file arrived with missing file path or malformed/truncated JSON. Requesting resend...');
          await this.randomDelay(1200, 2200, 'Create File Parse Retry');
          if (this.isStopped) break;
           const retryMsg =
             `Your previous create_file JSON could not be parsed or was missing "file"/"content".\n` +
             `Put your reply inside ONE fenced \`\`\`json code block on its own lines using ONLY standard ASCII quotes (") — NEVER « » or „ “ (escape newlines as \`\\n\` and double quotes as \`\\"\`):\n` +
             `\`\`\`json\n{\n  "thought": "Create file",\n  "action": "create_file",\n  "params": {"file": "...", "content": "..."}\n}\n\`\`\`\n` +
             (this.taskIsChange ? taskReminderBlock(this.activeTask) : '');
          this.emit('agent_status', { text: this.L().statusMalformedRetry });
          lastSentMessage = retryMsg;
          await this.driver.sendMessage(retryMsg, { provider: options.provider, lang: this.lang });
          continue;
        }

        consecutiveMalformedRetries = 0;
        if (!options.autoApplyPatch) {
          this.emit('agent_status', { text: this.L().statusWaitPatch(file) });
          const approved = await new Promise(resolve => {
            this.patchResolver = resolve;
            this.emit('patch_proposed', { file, patches: [{ file, isNew: true, replace: content }] });
          });
          if (this.isStopped) break;
          if (!approved) {
            this.emit('agent_message', { role: 'agent', text: L.rejected(file), action: 'create_file', file });
            lastSentMessage = 'TOOL RESULT: The user rejected file creation. Do not retry it.';
            await this.driver.sendMessage(lastSentMessage, { provider: options.provider, lang: this.lang });
            continue;
          }
        }
        this.emit('agent_status', { text: this.L().statusCreatingFile(file) });
        const createResult = await this.observeTool('create_file', file, () => this.tools.createNewFile(file, content));
        const { edit, ...createFeedback } = createResult;
        if (createResult.success) this.mutationsApplied++;
        this.emit('agent_message', {
          role: 'agent', text: createResult.success ? this.L().creatingFileMsg(file) : createResult.error,
          thought: fullThought, action: 'create_file', file, edits: edit ? [edit] : []
        });

        toolFeedback = `TOOL RESULT:\n\`\`\`json\n${JSON.stringify(createFeedback, null, 2)}\n\`\`\``;
      }
      else if (decision.action === 'execute_command') {
        const command = decision.params?.command || decision.params?.cmd || decision.command;

        if (!command || typeof command !== 'string' || !command.trim()) {
          console.warn('⚠️ execute_command received with empty command');
          toolFeedback = 'TOOL RESULT: Error - No valid shell command was provided in parameters.';
        } else {
          console.log(`💻 Executing terminal command: ${command}`);

          const isAutoApprove = Boolean(options.autoApproveCommand);

          if (!isAutoApprove) {
            this.emit('agent_status', { text: this.L().statusWaitCmd });
            this.emit('command_proposed', { command });

            const approved = await new Promise(resolve => {
              this.commandResolver = resolve;
            });

            if (this.isStopped) break;
            if (!approved) {
              toolFeedback = `TOOL RESULT: The user REJECTED this command: "${command}". Propose an alternative or finish.`;
              this.emit('agent_message', {
                role: 'agent',
                text: this.L().cmdRejected(command),
                thought: fullThought,
                action: 'execute_command',
                command
              });
              lastSentMessage = toolFeedback;
              await this.driver.sendMessage(toolFeedback, { provider: options.provider, lang: this.lang });
              continue;
            }
          }

          this.emit('agent_message', {
            role: 'agent',
            text: fullThought || this.L().execCmdMsg(command),
            thought: fullThought,
            action: 'execute_command',
            command
          });
          this.emit('agent_status', { text: this.L().statusExecCmd(command) });
          const execResult = await this.observeTool('execute_command', command,
            () => this.tools.executeCommand(command, this.controller.signal),
            ({ status, exitCode, signal, output, message }) => ({ status, exitCode, signal, output, message }));
          if (this.isStopped) break;
          if (execResult.status === 'succeeded' || execResult.status === 'completed' || execResult.exitCode === 0) this.commandsExecuted++;
          toolFeedback = `TOOL RESULT:\n\`\`\`json\n${JSON.stringify(execResult, null, 2)}\n\`\`\``;
        }
      }
      else if (decision.action === 'browse_web') {
        if (!this.browser) {
          toolFeedback = 'TOOL RESULT: Embedded browser is not available in this environment.';
        } else {
          const target = decision.params?.url || decision.params?.query || '';
          console.log(`🌐 Browsing: ${target}`);
          this.emit('agent_status', { text: this.L().statusBrowsing(target) });
          const res = await this.observeTool('browse_web', target, () => this.browser.navigate(target));
          this.emit('agent_message', {
            role: 'agent',
            text: `**${this.L().browsed}** \`${res.title}\` (${res.url})`,
            thought: fullThought,
            action: 'browse_web'
          });
          toolFeedback = `TOOL RESULT: PAGE OPENED IN EMBEDDED BROWSER\nTITLE: ${res.title}\nURL: ${res.url}\n--- VISIBLE TEXT (first 3000 chars) ---\n${String(res.text || '').slice(0, 3000)}`;
        }
      }
      else if (decision.action === 'read_page') {
        if (!this.browser) {
          toolFeedback = 'TOOL RESULT: Embedded browser is not available in this environment.';
        } else {
          const start = typeof decision.params?.start_line === 'number' ? decision.params.start_line : 1;
          const end = typeof decision.params?.end_line === 'number' ? decision.params.end_line : start + 149;
          const res = await this.observeTool('read_page', 'Lines ' + start + '–' + end, () => this.browser.readRange(start, end));
          this.emit('agent_message', {
            role: 'agent',
            text: `**${this.L().readPage}** \`${res.title}\` (${L.linesRange(start, Math.min(end, res.totalLines))})`,
            thought: fullThought,
            action: 'read_page'
          });
          const body = res.lines.map(l => `${l.lineNum} | ${l.text}`).join('\n');
          toolFeedback = `TOOL RESULT: CURRENT EMBEDDED BROWSER PAGE\nTITLE: ${res.title}\nURL: ${res.url}\nTOTAL LINES: ${res.totalLines}\nSHOWING ${start}-${Math.min(end, res.totalLines)}:\n${body || '(empty page)'}`;
        }
      }
      else {
        toolFeedback = `Unknown action: "${decision.action}". Choose one of: "read_files", "read_file", "continue_reading", "search_code", "list_dir", "patch_file", "create_file", "execute_command", "browse_web", "read_page", "finish".`;
      }

      if (this.isStopped) break;

      await this.randomDelay(3000, 7000, 'Pacing');
      if (this.isStopped) break;

      toolFeedback += `\n\nMANDATORY FORMAT: Reply ONLY with ONE fenced \`\`\`json code block (first line MUST be \`\`\`json or \`\`\`\`json, last line MUST be matching closing fence; NEVER output unwrapped plain-text JSON, NEVER start directly with { and use ONLY standard ASCII quotes ").`;
      if (this.taskIsChange && this.mutationsApplied === 0 && this.commandsExecuted === 0) {
        toolFeedback += taskReminderBlock(this.activeTask);
      }

      if (toolFeedback.length > 60000) {
        toolFeedback = toolFeedback.slice(0, 35000) +
          '\n... [TRUNCATED FOR CONTEXT LIMIT] ...\n' +
          toolFeedback.slice(-20000);
      }

      console.log(`📤 Sending results back to ${P}...`);
      this.emit('run_step', { text: 'Sending tool results to ' + P });
      this.emit('agent_status', { text: this.L().statusSendingResults(P) });
      lastSentMessage = toolFeedback;
      await this.driver.sendMessage(toolFeedback, { provider: options.provider, lang: this.lang });
    }
    } finally {
      if (this.driver) this.driver._onCaptcha = null;
    }

    if (this.isStopped && !this._stoppedBySessionExpiry) {
      this.emit('task_stopped', { message: this.L().statusStopped });
    }
  }
}

module.exports = CodingAgent;
