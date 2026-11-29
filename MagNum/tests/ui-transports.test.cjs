const assert = require('node:assert/strict');
const { stat } = require('node:fs/promises');
const path = require('node:path');
const test = require('node:test');
const { chromium } = require('../src-tauri/resources/backend/node_modules/playwright');

const dist = path.join(__dirname, '../dist');
const origin = 'http://localhost:1430';

async function openUI(t, options, setup) {
  if (!await stat(path.join(dist, 'index.html')).catch(() => null)) {
    t.skip('Run npm run build first');
    return;
  }
  const browser = await chromium.launch({
    executablePath: process.env.CHROMIUM_PATH || '/usr/bin/chromium', headless: true
  });
  t.after(() => browser.close());
  const ui = await browser.newPage(options);
  ui.setDefaultTimeout(12000);
  await ui.addInitScript(setup);
  await ui.route(origin + '/**', route => {
    const file = new URL(route.request().url()).pathname.slice(1) || 'index.html';
    return route.fulfill({ path: path.join(dist, file) });
  });
  await ui.goto(origin);
  return ui;
}

test('desktop UI restores a run and scopes approvals, verification and rejected prompts', async t => {
  const ui = await openUI(t, {}, () => {
    window.__TAURI_INTERNALS__ = { invoke: async command =>
      command.includes('backend_port') ? 5454 : command === 'read_ws_token' ? 'a'.repeat(64) : null };
    // Supply Monaco's host API locally so the preview assertion can run offline.
    const models = new Map();
    window.monaco = {
      Uri: { parse: uri => uri },
      editor: {
        EditorOption: { readOnly: 'readOnly' },
        getModel: uri => models.get(uri),
        createModel(value, language, uri) {
          const model = { value, language, uri, dispose: () => models.delete(uri) };
          models.set(uri, model);
          return model;
        },
        create(host, options) {
          let model = options.model;
          const render = () => {
            host.textContent = model.value;
            host.dataset.previewLanguage = model.language;
            host.dataset.previewReadOnly = String(options.readOnly);
          };
          render();
          return {
            getModel: () => model,
            setModel: next => { model = next; render(); },
            getOption: key => options[key],
            setValue: value => { model.value = value; render(); },
            saveViewState() {}, restoreViewState() {}, updateOptions() {}, dispose() {}
          };
        },
        setModelLanguage(model, language) { model.language = language; },
        setTheme() {},
        onDidChangeMarkers: () => ({ dispose() {} })
      }
    };
    const run = { runId: 'active', sessionId: 'session', provider: 'deepseek', accountKey: 'account' };
    const session = {
      id: 'session', title: 'Saved prompt', provider: 'deepseek',
      messages: [{ id: 'saved', text: 'Saved prompt', role: 'user' }]
    };
    const capabilities = { runActivity: false, gitChanges: false };
    window.actions = [];
    window.disconnect = () => {
      window.socket.readyState = 3;
      window.socket.onclose();
    };
    window.WebSocket = class {
      static OPEN = 1;
      readyState = 1;
      constructor() {
        window.socket = this;
        setTimeout(() => {
          this.onopen?.();
          this.emit({
            event: 'execution_state', run, session, capabilities, commandId: 'active-command', cwd: '/fixture',
            pendingCommand: 'echo restored', pendingPatches: [{ id: 1, file: 'restored.txt', added: 1, deleted: 0 }], captcha: { active: true, message: 'Verify to continue' }
          });
          this.emit({ event: 'providers_status', deepseek: 'connected' });
        }, 0);
      }
      emit(event) { this.onmessage?.({ data: JSON.stringify(event) }); }
      send(raw) {
        const action = JSON.parse(raw);
        window.actions.push(action);
        if (action.action === 'send_prompt') {
          const next = { ...run, runId: 'next', requestId: action.requestId };
          setTimeout(() => {
            this.emit({ ...next, event: 'run_started', session });
            this.emit({ ...next, event: 'error', message: 'Provider rejected the prompt before sending' });
            this.emit({ ...next, event: 'task_stopped', promptSent: false });
          }, 0);
        }
        if (action.action === 'read_file') {
          this.emit({ event: 'file_content', filename: action.filename, content: 'const fixture = true;' });
        }
        if (action.action === 'new_chat') {
          const { provider, navigationId } = action;
          setTimeout(() => {
            this.emit({ event: 'chat_reset', provider, navigationId, sessions: [] });
            this.emit({ event: 'session_access', provider, navigationId, status: 'ready' });
          }, 0);
        }
      }
      close() {}
    };
  });
  if (!ui) return;
  const panel = async name => {
    await ui.getByRole('button', { name: 'View', exact: true }).click();
    await ui.locator('.dropdown-item').getByText(name, { exact: true }).click();
  };
  const emit = events => ui.evaluate(events => events.forEach(event => window.socket.emit(event)), events);
  const captcha = ui.getByText('Verify to continue', { exact: true });
  await captcha.waitFor();
  await ui.evaluate(() => window.disconnect());
  await captcha.waitFor({ state: 'hidden' });
  await captcha.waitFor();
  await emit([{ event: 'workspace_loaded', path: '/fixture', tree: [
    { name: 'preview.ts', relPath: 'preview.ts', isDir: false }
  ] }]);
  await ui.keyboard.press('Control+g');
  await ui.getByRole('button', { name: 'preview.ts' }).click();
  await ui.locator('[data-preview-language="typescript"][data-preview-read-only="true"]')
    .getByText('const fixture = true;', { exact: true }).waitFor();
  assert.deepEqual(await ui.evaluate(() => window.actions.find(action => action.action === 'read_file')),
    { action: 'read_file', filename: 'preview.ts' });
  await panel('PowerShell');
  await emit([{ event: 'file_content', filename: 'preview.ts', content: 'const updated = true;' }]);
  await ui.getByText('const updated = true;', { exact: true }).waitFor();
  await panel('Edit Review');
  await ui.getByText('$ echo restored', { exact: true }).waitFor();
  await emit([
    { event: 'command_result', runId: 'stale' },
    { event: 'patch_result', runId: 'stale' },
    { event: 'task_stopped', runId: 'stale' },
    { event: 'captcha_required', runId: 'stale', active: false }
  ]);
  assert.ok(await captcha.isVisible());
  await ui.getByRole('button', { name: 'Execute', exact: true }).click();
  await ui.getByRole('button', { name: 'Reject All', exact: false }).click();
  await panel('PowerShell');
  await emit([
    { event: 'terminal_live_output', commandId: 'stale', line: 'Stale terminal output' },
    { event: 'terminal_live_output', commandId: 'active-command', line: 'Restored terminal output' }
  ]);
  await ui.getByText('Restored terminal output', { exact: true }).waitFor();
  assert.equal(await ui.getByText('Stale terminal output').count(), 0);
  await ui.getByTitle('Stop command', { exact: true }).click();
  await ui.getByTitle('Stop', { exact: true }).click();
  const actions = await ui.evaluate(() => window.actions);
  assert.deepEqual(actions.find(action => action.action === 'approve_command'), { action: 'approve_command', runId: 'active' });
  assert.deepEqual(actions.find(action => action.action === 'reject_patch'), { action: 'reject_patch', runId: 'active' });
  assert.ok(actions.some(action => action.action === 'terminal_interrupt' && action.commandId === 'active-command'));
  assert.ok(actions.some(action => action.action === 'stop_task' && action.runId === 'active'));
  await emit([
    { event: 'captcha_required', runId: 'active', active: false },
    { event: 'task_stopped', runId: 'active', promptSent: true },
    { event: 'terminal_prompt', commandId: 'active-command', cwd: '/fixture' }
  ]);
  await captcha.waitFor({ state: 'hidden' });
  await ui.locator('main textarea').fill('Rejected draft');
  await ui.getByRole('button', { name: 'Send', exact: true }).click();
  await ui.getByText('Error: Provider rejected the prompt before sending', { exact: true }).waitFor();
  assert.equal(await ui.getByText('Rejected draft', { exact: true }).count(), 0);

  await ui.getByTitle('Select provider or show browser').hover();
  await ui.getByRole('button', { name: 'Gemini', exact: true }).click();
  await ui.waitForFunction(() => document.querySelector('main textarea')?.maxLength === 250000);
  await ui.getByTitle('AI model & connection').click();
  await ui.locator('.provider-menu').getByText('ChatGPT', { exact: true }).click();
  const memoryNotice = ui.getByText('Turn Off ChatGPT Memory', { exact: true });
  await memoryNotice.waitFor();
  await ui.getByRole('button', { name: "Don't show again", exact: true }).click();
  await memoryNotice.waitFor({ state: 'hidden' });
  assert.equal(await ui.locator('main textarea').getAttribute('maxlength'), '65000');
  assert.equal(await ui.evaluate(() => localStorage.getItem('magnum_hide_chatgpt_memory_notice')), '1');

  const run = { runId: 'limited', provider: 'chatgpt', accountKey: 'account', sessionId: null };
  await emit([
    { ...run, event: 'run_started', session: null },
    { ...run, event: 'chatgpt_rate_limit', minutes: 1, until: Date.now() + 2500 },
    { ...run, event: 'task_stopped', promptSent: false }
  ]);
  const cooldown = ui.getByText('ChatGPT is rate limited. Try again in 1 min.', { exact: true });
  await cooldown.waitFor();
  await ui.locator('main textarea').fill('Try after the cooldown');
  const send = ui.getByRole('button', { name: 'Send', exact: true });
  assert.ok(await send.isDisabled());
  await ui.waitForFunction(() => !document.querySelector('[aria-label="Send"]').disabled);
  await cooldown.waitFor({ state: 'hidden' });
});

test('built compact Android UI preserves review and supports bounded file previews', async t => {
  const ui = await openUI(t, {
    viewport: { width: 390, height: 800 }, isMobile: true, hasTouch: true,
    userAgent: 'Mozilla/5.0 (Linux; Android 15) AppleWebKit/537.36 Chrome/131.0 Mobile Safari/537.36'
  }, () => {
    window.isTauri = true;
    localStorage.setItem('magnum_lang', 'fa');
    localStorage.setItem('magnum_autopatch', '0');
    const folder = 'content://fixture/project';
    const other = 'content://fixture/other';
    const chat = '/a/chat/s/ui-test';
    const key = 'magnum_android_deepseek_sessions_v1';
    if (!localStorage.getItem(key)) {
      localStorage.setItem(key, JSON.stringify([{
        id: 'other-session', title: 'Other saved chat', updatedAt: new Date().toISOString(),
        provider: 'deepseek', path: '/a/chat/s/other', messages: [{ id: 'other', role: 'user', text: 'Other chat message' }]
      }]));
    }
    window.previewCalls = [];
    window.inspectionCalls = [];
    const previewText = 'é😀'.repeat(1666) + 'éé'; // 10,000 UTF-8 bytes
    const windowResult = (text, stop = 'eof', nextLine = null, nextColumn = null, scannedBytes = 8192) =>
      ({ text, stop, nextLine, nextColumn, scannedBytes });
    window.dropAndroidReview = true;
    const NativeMessageEvent = window.MessageEvent;
    window.MessageEvent = class extends NativeMessageEvent {
      constructor(type, init) {
        const packet = typeof init?.data === 'string' ? JSON.parse(init.data) : null;
        if (packet?.event === 'android_execution_state' && packet.run && !packet.review && !window.oldAndroidState) {
          window.oldAndroidState = init.data;
        }
        if (packet?.event === 'android_execution_state' && window.replayAndroidState) {
          init = { ...init, data: window.oldAndroidState };
          window.replayAndroidState = false;
        }
        if (packet?.openReview && window.dropAndroidReview) {
          window.dropAndroidReview = false;
          init = { ...init, data: JSON.stringify({ event: 'fixture_dropped_review' }) };
        }
        super(type, init);
      }
    };
    let currentPath = '/';
    const status = () => {
      const runId = sessionStorage.getItem('nativeRun');
      return runId ? { phase: 'active', runId, ownerId: sessionStorage.getItem('nativeOwner') } : { phase: 'released' };
    };
    const bound = (state, request) => ({
      state, path: currentPath, viewId: 'view', documentId: 'document', turnId: request.turnId,
      routeId: request.path === '/' && currentPath !== '/' ? '1' : request.routeId || '0',
      adopted: request.path === '/' && currentPath !== '/', observed: state !== 'filled'
    });
    let turn = 0;
    let callbackId = 0;
    window.__TAURI_INTERNALS__ = {
      transformCallback: () => ++callbackId,
      invoke: async (command, { request, output } = {}) => {
        if (command === 'plugin:android-provider|provider') {
          switch (request.operation) {
            case 'journal': {
              const records = JSON.parse(sessionStorage.getItem('runJournal') || '{}');
              if (request.action === 'list') return { records: Object.values(records) };
              if ((records[request.runId]?.revision || 0) !== request.previousRevision) throw new Error('Wrong revision');
              if (request.action === 'put') records[request.runId] = request.record;
              else delete records[request.runId];
              sessionStorage.setItem('runJournal', JSON.stringify(records));
              return {};
            }
            case 'navigate': currentPath = request.path; return;
            case 'status': return bound('ready', request);
            case 'fill':
              if (!request.prompt.startsWith('TOOL RESULT')) turn = 0;
              return bound('filled', request);
            case 'submit': if (currentPath === '/') currentPath = chat; turn++; return bound('clicked', request);
            case 'verify': return bound('verified', request);
            case 'poll': return { ...bound('reply', request), text: JSON.stringify(turn === 1
              ? window.proposePatch
                ? { action: 'patch_file', params: { patches: [{ file: 'test.lua', search: 'return false', replace: 'return true' }] } }
                : { action: 'execute_command', params: { command: 'lua test.lua' } }
              : { action: 'finish', params: { summary: 'Android run finished' } }) };
          }
        }
        if (command === 'plugin:android-provider|android_agent') {
          switch (request.action) {
            case 'capabilities': return { tools: [{ action: 'execute_command', description: 'Run Lua', args: '{}' }, { action: 'patch_file', args: '{}' }] };
            case 'pick_folder': return { path: window.pickOther ? other : folder, flags: 3 };
            case 'inspect':
              window.inspectionCalls.push(request);
              if (window.holdInspection) return new Promise((_, reject) => { window.failInspection = reject; });
              return {
                name: request.path === folder ? 'fixture-project' : 'fixture-other', truncated: true,
                tree: ['large.txt', 'empty.txt', 'ceiling.txt', 'slow.txt', 'test.lua']
                  .map(name => ({ name, relPath: name, isDir: false }))
              };
            case 'preview': {
              window.previewCalls.push(request);
              if (request.file === 'slow.txt') {
                return new Promise((resolve, reject) => {
                  window.finishSlow = success => success
                    ? resolve(windowResult('Late preview content'))
                    : reject('Late preview failure');
                });
              }
              if (request.file === 'empty.txt') return windowResult('', 'eof', null, null, 0);
              if (request.file === 'ceiling.txt') return windowResult('Readable prefix', 'scanLimit', null, null, 8 * 1024 * 1024);
              if (request.file === 'test.lua') return windowResult('return false');
              if (window.updated && request.startColumn === 0) return windowResult('Updated file');
              if (window.deferNext) {
                window.deferNext = false;
                return new Promise(resolve => {
                  window.completePage = () => resolve(windowResult(previewText, 'outputLimit', 1, request.startColumn + 10000));
                });
              }
              if (window.revoked) throw new Error('Folder access was lost. Open the folder again in Android’s picker.');
              if (window.transient) {
                window.transient = false;
                throw new Error('Temporary provider failure');
              }
              if (request.endLine === 500 && request.startLine === 1) {
                if (request.startColumn === 270000) return windowResult('😀\n', 'range', 501, 0, 278192);
                return windowResult(previewText, 'outputLimit', 1, request.startColumn + 10000, request.startColumn + 16384);
              }
              if (request.startLine === 501 && request.endLine === 1000 && request.startColumn === 0) {
                return windowResult('Beyond 256 KiB', 'eof', null, null, 280000);
              }
              throw new Error('Unexpected preview window');
            }
            case 'status': return status();
            case 'begin':
              if (sessionStorage.getItem('nativeRun')) throw new Error('Run slot still occupied');
              sessionStorage.setItem('nativeRun', request.runId);
              sessionStorage.setItem('nativeOwner', request.ownerId);
              sessionStorage.setItem('nativeWorkspace', request.path);
              return {};
            case 'stop':
              return {};
            case 'end':
              if (sessionStorage.getItem('nativeRun') === request.runId) sessionStorage.removeItem('nativeRun');
              return status();
            case 'tool':
              if (request.runId !== sessionStorage.getItem('nativeRun')) throw new Error('Wrong run');
              sessionStorage.setItem('toolWorkspace', sessionStorage.getItem('nativeWorkspace'));
              sessionStorage.setItem('toolCount', String(Number(sessionStorage.getItem('toolCount')) + 1));
              if (request.tool.action === 'patch_file') {
                return { effect: 'observed', success: true,
                  details: [{ success: true, file: 'test.lua', edit: { search: 'return false', replace: 'return true' } }] };
              }
              output.onmessage({ line: 'Android terminal output', isErr: false });
              return { effect: 'observed', success: true, exitCode: 0, status: 'exited', output: 'Android terminal output' };
          }
        }
        if (command === 'set_app_theme') return;
        throw new Error('Unexpected native command ' + command);
      }
    };
  });
  if (!ui) return;
  const composer = ui.locator('main textarea');
  const workspace = ui.locator('.android-workspace');
  const send = ui.getByRole('button', { name: 'ارسال', exact: true });
  await workspace.getByRole('button', { name: 'باز کردن پوشه', exact: true }).click();
  await workspace.getByText('fixture-project', { exact: true }).waitFor();
  assert.equal(await workspace.getAttribute('dir'), 'rtl');
  assert.equal(await composer.getAttribute('dir'), 'rtl');
  assert.equal(await composer.getAttribute('maxlength'), '65000');

  const reviewEntry = ui.getByRole('button', { name: 'بازبینی عملیات در انتظار', exact: true });
  const target = ui.getByText('$ lua test.lua', { exact: true });
  const selectChat = async title => {
    await ui.keyboard.press('Control+b');
    await ui.locator('.session-row').getByText(title, { exact: true }).click();
  };
  const resume = () => ui.evaluate(() => window.dispatchEvent(new Event('pageshow')));
  const expireWorkspaceWait = () => ui.evaluate(() => {
    const now = Date.now;
    Date.now = () => now() + 16_000;
    window.dispatchEvent(new Event('pageshow'));
    window.restoreClock = () => { Date.now = now; };
  });
  await composer.fill('آزمایش پروژه');
  await send.click();
  await ui.waitForFunction(() => !window.dropAndroidReview);
  assert.equal(await reviewEntry.count(), 0);
  assert.equal(await target.count(), 0);
  await resume();
  await reviewEntry.waitFor();
  assert.equal(await reviewEntry.getAttribute('aria-expanded'), 'false');
  await reviewEntry.click();
  await target.waitFor();
  await ui.keyboard.press('Control+g');
  await ui.getByRole('button', { name: 'slow.txt' }).click();
  await ui.getByText('در حال بارگیری پیش‌نمایش…').waitFor();
  await ui.keyboard.press('Escape');
  await reviewEntry.click();
  await target.waitFor();
  await ui.evaluate(() => window.finishSlow(true));
  await ui.evaluate(() => new Promise(resolve => requestAnimationFrame(resolve)));
  assert.ok(await target.isVisible());
  assert.equal(await ui.getByText('Late preview content').count(), 0);
  await ui.keyboard.press('Escape');
  await target.waitFor({ state: 'hidden' });
  await ui.evaluate(() => { window.replayAndroidState = true; });
  await resume();
  assert.equal(await reviewEntry.getAttribute('aria-expanded'), 'false');

  await ui.getByRole('button', { name: 'نمایش', exact: true }).click();
  await ui.locator('.dropdown-item').getByText('تنظیمات و فیلترها', { exact: true }).click();
  const settings = ui.getByPlaceholder('جستجو در تنظیمات...');
  await settings.waitFor();
  await reviewEntry.click();
  await settings.waitFor({ state: 'hidden' });
  await target.waitFor();

  await selectChat('Other saved chat');
  await ui.locator('main').getByText('Other chat message', { exact: true }).first().waitFor();
  await reviewEntry.click();
  await target.waitFor();
  const runBeforeWait = await ui.evaluate(() => sessionStorage.getItem('nativeRun'));
  await ui.evaluate(() => { window.pickOther = true; window.holdInspection = true; });
  await ui.getByRole('button', { name: 'فایل', exact: true }).click();
  await ui.locator('.dropdown-item').getByText('باز کردن پوشه', { exact: true }).click();
  await ui.waitForFunction(() => Boolean(window.failInspection));
  await expireWorkspaceWait();
  await workspace.getByRole('alert').filter({ hasText: 'مهلت انتظار' }).waitFor({ state: 'attached' });
  assert.ok(await target.isVisible());
  assert.equal(await workspace.getByText('fixture-project', { exact: true }).count(), 1);
  const retryFolder = workspace.getByRole('button', { name: 'تلاش دوباره برای دسترسی به پوشه' });
  // The drawer covers the workspace controls in compact mode.
  await retryFolder.evaluate(button => button.click());
  await workspace.getByRole('alert').filter({ hasText: 'درخواست قبلی' }).waitFor({ state: 'attached' });
  assert.equal(await ui.evaluate(() => window.inspectionCalls.length), 2);
  await ui.evaluate(() => { window.holdInspection = false; window.failInspection('Late inspection failure'); window.restoreClock(); });
  await retryFolder.evaluate(button => button.click());
  await workspace.getByText('fixture-other', { exact: true }).waitFor({ state: 'attached' });
  assert.ok(await target.isVisible());
  assert.equal(await ui.evaluate(() => sessionStorage.getItem('nativeRun')), runBeforeWait);
  await ui.getByText('content://fixture/project', { exact: true }).waitFor();
  await ui.getByRole('button', { name: 'اجرا', exact: true }).click();
  await ui.getByText('Android terminal output', { exact: true }).waitFor();
  await reviewEntry.waitFor({ state: 'hidden' });
  assert.equal(await ui.evaluate(() => sessionStorage.getItem('toolWorkspace')), 'content://fixture/project');
  assert.equal(await ui.evaluate(() => sessionStorage.getItem('toolCount')), '1');
  await ui.keyboard.press('Escape');
  await ui.locator('main').getByText('Other chat message', { exact: true }).first().waitFor();
  assert.equal(await ui.getByText('Android run finished', { exact: true }).count(), 0);
  await selectChat('آزمایش پروژه');
  await ui.getByText('Android run finished', { exact: true }).waitFor();
  await ui.getByRole('button', { name: 'نمایش', exact: true }).click();
  await ui.locator('.dropdown-item').getByText('فعالیت', { exact: true }).click();
  const activity = ui.getByRole('region', { name: 'فعالیت اجرا' });
  await activity.getByText('Exit code 0', { exact: true }).waitFor();
  await ui.keyboard.press('Escape');

  await composer.fill('Interrupted review');
  await send.click();
  await target.waitFor();
  await ui.reload();
  await workspace.getByText('fixture-other', { exact: true }).waitFor();
  await ui.getByRole('status').filter({ hasText: 'Android closed while waiting for review' }).waitFor();
  assert.equal(await reviewEntry.count(), 0);
  assert.equal(await ui.evaluate(() => sessionStorage.getItem('nativeRun')), null);
  assert.equal(await ui.evaluate(() => sessionStorage.getItem('toolCount')), '1');
  await ui.evaluate(() => { window.dropAndroidReview = false; window.proposePatch = true; });
  await composer.fill('Retry then stop');
  await send.click();
  await ui.getByText('"return true"', { exact: true }).waitFor();
  await ui.getByRole('button', { name: 'توقف اجرا', exact: true }).click();
  await reviewEntry.waitFor({ state: 'hidden' });
  await ui.waitForFunction(() => !sessionStorage.getItem('nativeRun'));
  assert.equal(await ui.evaluate(() => sessionStorage.getItem('toolCount')), '1');
  assert.equal(await ui.getByText('Turn Off ChatGPT Memory', { exact: true }).count(), 0);

  const openFiles = () => ui.keyboard.press('Control+g');
  const file = name => ui.getByRole('button', { name, exact: true });
  const preview = ui.getByRole('region', { name: 'پیش‌نمایش فایل' });
  const text = preview.locator('pre');
  const more = preview.getByRole('button', { name: 'ادامه خواندن' });
  const refresh = preview.getByRole('button', { name: 'تازه‌سازی' });
  await openFiles();
  await ui.getByText('فهرست پوشه ناقص است.').waitFor();
  await file('large.txt').click();
  await ui.evaluate(() => { window.transient = true; });
  await more.click();
  await preview.getByRole('alert').getByText('Temporary provider failure').waitFor();
  await preview.getByRole('button', { name: 'تلاش دوباره' }).click();
  await ui.waitForFunction(() => window.previewCalls.length === 3);
  const chunk = 'é😀'.repeat(1666) + 'éé';
  assert.equal(await text.textContent(), chunk + chunk);
  await ui.evaluate(() => { window.deferNext = true; });
  await more.evaluate(button => { button.click(); button.click(); });
  await ui.waitForFunction(() => Boolean(window.completePage));
  assert.equal(await ui.evaluate(() => window.previewCalls.length), 4);
  assert.ok(await more.isDisabled());
  await ui.evaluate(() => window.completePage());
  for (let page = 3; page <= 27; page++) {
    await more.click();
    await ui.waitForFunction(count => window.previewCalls.length === count, page + 2);
  }
  assert.equal(await text.textContent(), chunk.repeat(7) + '😀\n');
  await ui.getByText('متن قبلی پاک شد.', { exact: false }).waitFor();
  await more.click();
  await text.getByText('Beyond 256 KiB', { exact: false }).waitFor();
  await preview.getByText('پایان فایل', { exact: true }).waitFor();
  assert.equal(await more.count(), 0);
  const calls = await ui.evaluate(() => window.previewCalls);
  assert.deepEqual(calls.slice(0, 3).map(call => call.startColumn), [0, 10000, 10000]);
  assert.deepEqual(calls.slice(-2).map(call => [call.startLine, call.startColumn, call.endLine]),
    [[1, 270000, 500], [501, 0, 1000]]);
  await ui.evaluate(() => { window.updated = true; });
  await refresh.click();
  await preview.getByText('Updated file').waitFor();
  assert.deepEqual(await ui.evaluate(() => {
    const { startLine, startColumn } = window.previewCalls.at(-1);
    return [startLine, startColumn];
  }), [1, 0]);
  await ui.evaluate(() => { window.updated = false; });

  await file('slow.txt').click();
  await ui.waitForFunction(() => window.previewCalls.at(-1)?.file === 'slow.txt');
  const callsWhileBlocked = await ui.evaluate(() => window.previewCalls.length);
  await file('empty.txt').click();
  await expireWorkspaceWait();
  await preview.getByRole('alert').filter({ hasText: 'مهلت انتظار' }).waitFor();
  const retryPreview = preview.getByRole('button', { name: 'تلاش دوباره', exact: true });
  await retryPreview.click();
  await preview.getByRole('alert').filter({ hasText: 'درخواست قبلی' }).waitFor();
  assert.equal(await ui.evaluate(() => window.previewCalls.length), callsWhileBlocked);
  await ui.evaluate(() => { window.finishSlow(false); window.restoreClock(); });
  await retryPreview.click();
  await preview.getByText('فایل خالی است').waitFor();
  assert.equal(await preview.getByRole('alert').count(), 0);
  assert.equal(await text.textContent(), '');
  await file('ceiling.txt').click();
  await preview.getByText('پایان فایل مشخص نیست.', { exact: false }).waitFor();
  assert.equal(await more.count(), 0);

  await ui.evaluate(() => { window.revoked = true; });
  await file('large.txt').click();
  await preview.getByRole('alert').getByText('Folder access was lost.', { exact: false }).waitFor();
  await ui.keyboard.press('Escape');
  await ui.evaluate(() => { window.revoked = false; });
  await workspace.getByRole('button', { name: 'باز کردن پوشه', exact: true }).click();
  await workspace.getByText('در حال باز کردن پوشه…').waitFor({ state: 'hidden' });
  await openFiles();
  assert.equal(await preview.count(), 0);
  await file('large.txt').click();
  await more.waitFor();

  // The tool refreshes the tree in the same generation after an unrelated patch.
  await ui.keyboard.press('Escape');
  await composer.fill('Apply an unrelated patch');
  await send.click();
  await ui.getByText('"return true"', { exact: true }).waitFor();
  await ui.getByRole('button', { name: 'تأیید همه', exact: true }).click();
  await ui.waitForFunction(() => sessionStorage.getItem('toolCount') === '2');
  await openFiles();
  await more.waitFor();
  assert.equal(await file('large.txt').getAttribute('aria-current'), 'true');
  assert.equal(await text.textContent(), chunk);

});
