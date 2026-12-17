const assert = require('node:assert/strict');
const { stat } = require('node:fs/promises');
const path = require('node:path');
const test = require('node:test');
const installAndroidHistory = require('./android-history-fixture.cjs');
const { chromium } = require('../src-tauri/resources/backend/node_modules/playwright');

const dist = path.join(__dirname, '../dist');
const origin = 'http://localhost:1430';

async function openUI(t, options, setup, url = origin) {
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
  if (options.userAgent?.includes('Android')) await ui.addInitScript(installAndroidHistory);
  await ui.addInitScript(setup);
  await ui.route(origin + '/**', route => {
    const file = new URL(route.request().url()).pathname.slice(1) || 'index.html';
    return route.fulfill({ path: path.join(dist, file) });
  });
  await ui.goto(url);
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

test('built compact Android UI preserves review, provider viewing and bounded file previews', async t => {
  const ui = await openUI(t, {
    viewport: { width: 390, height: 800 }, isMobile: true, hasTouch: true,
    userAgent: 'Mozilla/5.0 (Linux; Android 15) AppleWebKit/537.36 Chrome/131.0 Mobile Safari/537.36'
  }, () => {
    window.isTauri = true;
    localStorage.setItem('magnum_lang', 'fa');
    localStorage.setItem('magnum_autopatch', '0');
    localStorage.setItem('magnum_default_provider', 'zai');
    const folder = 'content://fixture/project';
    const other = 'content://fixture/other';
    const chat = '/a/chat/s/ui-test';
    const key = 'magnum_android_deepseek_sessions_v1';
    if (!sessionStorage.getItem('fixtureOtherSeeded')) {
      sessionStorage.setItem('fixtureOtherSeeded', '1');
      localStorage.setItem(key, JSON.stringify([{
        id: 'other-session', title: 'Other saved chat', updatedAt: new Date().toISOString(),
        provider: 'deepseek', path: '/a/chat/s/other', messages: [{ id: 'other', role: 'user', text: 'Other chat message' }]
      }]));
    }
    window.previewCalls = [];
    window.inspectionCalls = [];
    window.providerShows = [];
    window.providerNavigations = [];
    window.providerSubmits = [];
    const previewText = 'é😀'.repeat(1666) + 'éé'; // 10,000 UTF-8 bytes
    const windowResult = (text, stop = 'eof', nextLine = null, nextColumn = null, scannedBytes = 8192) =>
      ({ text, stop, nextLine, nextColumn, scannedBytes });
    window.dropAndroidReview = true;
    const NativeMessageEvent = window.MessageEvent;
    window.MessageEvent = class extends NativeMessageEvent {
      constructor(type, init) {
        const packet = typeof init?.data === 'string' ? JSON.parse(init.data) : null;
        if (packet?.event === 'task_finished') window.fixtureCompletion = packet;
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
    let filledPrompt;
    let callbackId = 0;
    window.__TAURI_INTERNALS__ = {
      transformCallback: () => ++callbackId,
      invoke: async (command, { request, output } = {}) => {
        if (command === 'plugin:android-provider|provider') {
          switch (request.operation) {
            case 'history': return window.androidHistory(request);
            case 'journal': {
              const records = JSON.parse(sessionStorage.getItem('runJournal') || '{}');
              if (request.action === 'list') {
                const keys = Object.keys(records).sort().filter(key => key > (request.after || ''));
                return { records: keys.length ? [records[keys[0]]] : [], next: keys.length > 1 ? keys[0] : undefined };
              }
              if ((records[request.runId]?.revision || 0) !== request.previousRevision) throw new Error('Wrong revision');
              if (request.action === 'put') records[request.runId] = request.record;
              else delete records[request.runId];
              sessionStorage.setItem('runJournal', JSON.stringify(records));
              return {};
            }
            case 'navigate':
              if (window.providerViewing) return { state: 'viewing' };
              window.providerNavigations.push(request.path);
              currentPath = request.path;
              return;
            case 'show':
              window.providerViewing = request.viewing;
              window.providerShows.push({ ...request, path: currentPath });
              return;
            case 'status': return { ...bound('ready', request), presented: window.providerViewing };
            case 'fill':
              filledPrompt = request.prompt;
              if (!filledPrompt.startsWith('TOOL RESULT')) turn = 0;
              return bound('filled', request);
            case 'submit':
              window.providerSubmits.push({ ...request, prompt: filledPrompt });
              if (currentPath === '/') currentPath = chat;
              turn++;
              return bound('clicked', request);
            case 'verify': return bound('verified', request);
            case 'poll':
              if (turn === 2 && window.holdProviderReply) {
                window.heldProviderTurn = request;
                return bound('waiting', request);
              }
              return { ...bound('reply', request), text: JSON.stringify(turn === 1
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
  assert.equal(await ui.getByText('Z.ai', { exact: true }).count(), 0);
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
  assert.equal(await ui.locator('.workspace-editor').count(), 0);
  assert.equal(await ui.getByRole('button', { name: 'ذخیره', exact: true }).count(), 0);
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

  await composer.evaluate(el => { window.liveComposer = el; el.focus(); });
  await ui.keyboard.press('Control+,');
  const dialog = ui.getByRole('dialog', { name: 'تنظیمات و فیلترها' });
  await dialog.waitFor();
  assert.ok(await dialog.evaluate(el => el.contains(document.activeElement)));
  assert.equal(await dialog.locator(':scope > div').evaluate(el => getComputedStyle(el).flexDirection), 'column');
  assert.equal(await composer.evaluate(el => el === window.liveComposer && !!el.closest('[inert]')), true);
  await ui.keyboard.press('Escape');
  await dialog.waitFor({ state: 'hidden' });
  assert.equal(await composer.evaluate(el => el === window.liveComposer), true);
  assert.equal(await ui.evaluate(() => document.activeElement === window.liveComposer), true);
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
  await ui.evaluate(() => { window.holdProviderReply = true; });
  await ui.getByRole('button', { name: 'اجرا', exact: true }).click();
  await ui.getByText('Android terminal output', { exact: true }).waitFor();
  await reviewEntry.waitFor({ state: 'hidden' });
  assert.equal(await ui.evaluate(() => sessionStorage.getItem('toolWorkspace')), 'content://fixture/project');
  assert.equal(await ui.evaluate(() => sessionStorage.getItem('toolCount')), '1');
  await ui.keyboard.press('Escape');
  await ui.locator('main').getByText('Other chat message', { exact: true }).first().waitFor();
  await ui.waitForFunction(() => window.heldProviderTurn);
  const heldTurn = await ui.evaluate(() => window.heldProviderTurn);
  const navigations = await ui.evaluate(() => window.providerNavigations);
  assert.equal(heldTurn.runId, runBeforeWait);
  assert.equal(heldTurn.path, '/a/chat/s/ui-test');
  assert.match(await ui.evaluate(() => window.providerSubmits[1].prompt), /^TOOL RESULT/);

  const openDeepSeek = ui.locator('.mobile-provider-status').getByRole('button', { name: 'باز کردن DeepSeek' });
  await openDeepSeek.tap();
  await ui.waitForFunction(() => window.providerShows.length === 1);
  await ui.evaluate(() => { window.providerViewing = false; });
  await ui.locator('.mg-model-pill').click();
  const providerMenu = ui.locator('.provider-menu');
  const geminiRow = providerMenu.locator('.mg-provider-row').filter({ hasText: 'Gemini' });
  assert.equal(await geminiRow.getAttribute('aria-disabled'), 'true');
  assert.equal(await geminiRow.getByRole('button').count(), 0);
  await providerMenu.getByRole('button', { name: 'نمایش پنجره' }).tap();
  await ui.waitForFunction(() => window.providerShows.length === 2);
  assert.deepEqual(await ui.evaluate(() => window.providerShows), Array(2).fill({
    operation: 'show', viewing: true, signIn: 'false', path: heldTurn.path
  }));
  assert.deepEqual(await ui.evaluate(() => window.providerNavigations), navigations);
  assert.equal(await ui.getByText('Android run finished', { exact: true }).count(), 0);

  await ui.evaluate(() => { window.holdProviderReply = false; });
  await ui.waitForFunction(() => window.fixtureCompletion);
  assert.deepEqual(await ui.evaluate(() => ({
    runId: window.fixtureCompletion.runId,
    outcome: window.fixtureCompletion.outcome,
    submits: window.providerSubmits.map(({ turnId }) => turnId)
  })), {
    runId: runBeforeWait,
    outcome: 'completed',
    submits: [await ui.evaluate(() => window.providerSubmits[0].turnId), heldTurn.turnId]
  });
  assert.deepEqual(await ui.evaluate(() => window.providerNavigations), navigations);
  assert.equal(await ui.getByText('Android run finished', { exact: true }).count(), 0);

  await ui.evaluate(() => { window.providerViewing = false; });
  await selectChat('آزمایش پروژه');
  await ui.getByText('Android run finished', { exact: true }).waitFor();
  await openDeepSeek.tap();
  await ui.waitForFunction(() => window.providerShows.length === 3);
  assert.deepEqual(await ui.evaluate(() => window.providerShows.at(-1)), {
    operation: 'show', viewing: false, signIn: 'false', path: heldTurn.path
  });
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

const androidUA = 'Mozilla/5.0 (Linux; Android 15) AppleWebKit/537.36 Chrome/131.0 Mobile Safari/537.36';

function androidHistoryUI() {
  window.isTauri = true;
  const chats = 'magnum_android_deepseek_sessions_v1';
  const runs = 'magnum_local_run_activity';
  const selected = 'magnum_last_chat_deepseek';
  const now = 1_700_000_000_000;
  const mode = new URL(location.href).searchParams.get('fixture');
  if (!sessionStorage.getItem('fixtureHistorySeeded')) {
    sessionStorage.setItem('fixtureHistorySeeded', '1');
    const initial = {
      id: 'original', provider: 'deepseek', title: 'Original chat', updatedAt: new Date(now).toISOString(),
      path: '/a/chat/s/original', systemPromptSent: true, workspacePath: 'content://legacy/workspace',
      messages: [{ id: 'first', role: 'user', text: 'Oldest original message', ts: now, timestamp: '10:07' }],
      editDetails: [{ id: 42, file: 'old.lua', status: 'applied', added: 1, deleted: 0, diff: [{ type: 'add', text: 'return true' }] }]
    };
    if (mode === 'large') {
      initial.messages.push(...Array.from({ length: 499 }, (_, index) => ({
        id: 'm' + index, role: 'agent', text: 'Legacy ' + index + '\n' + 'é😀'.repeat(index === 498 ? 12_000 : 1500), ts: now
      })));
    }
    if (mode === 'invalid') initial.messages.push({ id: 'broken', role: 'agent', text: {} });
    const other = { id: 'other', provider: 'deepseek', title: 'Other chat', updatedAt: new Date(now - 1000).toISOString(),
      path: '/a/chat/s/other', messages: [{ id: 'other-message', role: 'user', text: 'Other saved message', ts: now }] };
    localStorage.setItem(chats, JSON.stringify([initial, other]));
    localStorage.setItem(selected, mode === 'recovery' ? 'other' : 'original');
    localStorage.setItem(runs, JSON.stringify([{ runId: 'legacy-run', sessionId: 'original', provider: 'deepseek',
      workspace: 'content://legacy/workspace', startedAt: now, endedAt: now + 1, step: 'Legacy activity', outcome: 'completed',
      events: Array.from({ length: 38 }, (_, index) => ({
        id: index + 1, ts: now, type: 'tool_result', action: 'read_file',
        message: 'Stored activity ' + (index + 1), output: 'é😀'.repeat(600)
      })) }]));
    if (mode === 'recovery') {
      const runId = '3abcd000-0000-0000-0000-000000000000';
      const checkpoint = { runId, ownerId: '3abcd001-0000-0000-0000-000000000000', requestId: 'recover-request', sessionId: 'original',
        version: 1, revision: 8, startedAt: now + 2000, prompt: 'Recovered original prompt', promptStatus: 'observed',
        workspace: { path: 'content://legacy/workspace', name: 'Original folder' }, conversationPath: initial.path,
        providerPending: false, stopRequested: true, effect: { kind: 'tool', action: 'patch_file', turnId: 'old-turn',
          outcome: 'unknown', digest: 'retained-digest', targets: ['old.lua'] }, continuation: { action: 'read_file', nextColumn: 18 } };
      sessionStorage.setItem('journal', JSON.stringify({ [runId]: checkpoint }));
      sessionStorage.setItem('lease', JSON.stringify({ ownerId: checkpoint.ownerId, runId, phase: 'settling' }));
      sessionStorage.setItem('holdLease', '1');
    }
  }
  window.streamBusy = true;
  window.historyPackets = [];
  const BaseEvent = window.MessageEvent;
  window.MessageEvent = class extends BaseEvent {
    constructor(type, init) {
      if (init?.data && typeof init.data === 'string') {
        const packet = JSON.parse(init.data);
        if (['session_loaded', 'older_messages_loaded', 'agent_streaming'].includes(packet.event)) {
          window.historyPackets.push({ event: packet.event, sessionId: packet.session?.id ?? packet.sessionId,
            messages: packet.session?.messages?.map(item => item.id), bytes: new TextEncoder().encode(init.data).length });
        }
      }
      super(type, init);
    }
  };
  let current = '/';
  const status = () => JSON.parse(sessionStorage.getItem('lease') || '{"phase":"released"}');
  const turn = (request, state) => ({ state, path: current, viewId: 'fixture-view', documentId: 'fixture-doc',
    routeId: '0', turnId: request.turnId, observed: state !== 'filled' });
  window.__TAURI_INTERNALS__ = { transformCallback: () => 1, invoke: async (command, { request } = {}) => {
    if (command === 'plugin:android-provider|android_agent') {
      if (request.action === 'begin') {
        sessionStorage.setItem('lease', JSON.stringify({ ownerId: request.ownerId, runId: request.runId, phase: 'active' }));
      }
      if (request.action === 'end' && request.runId === status().runId && !sessionStorage.getItem('holdLease')) {
        sessionStorage.removeItem('lease');
      }
      return status();
    }
    if (command !== 'plugin:android-provider|provider') return null;
    switch (request.operation) {
      case 'history': return window.androidHistory(request);
      case 'journal': {
        const records = JSON.parse(sessionStorage.getItem('journal') || '{}');
        const keys = Object.keys(records).sort().filter(key => key > (request.after || ''));
        if (request.action === 'list') return { records: keys.length ? [records[keys[0]]] : [],
          next: keys.length > 1 ? keys[0] : undefined };
        if ((records[request.runId]?.revision || 0) !== request.previousRevision) throw Error('Wrong journal revision');
        if (request.action === 'put') records[request.runId] = request.record;
        if (request.action === 'remove') {
          if (sessionStorage.getItem('holdPrune')) throw Error('Injected crash before prune');
          delete records[request.runId];
        }
        sessionStorage.setItem('journal', JSON.stringify(records));
        return {};
      }
      case 'navigate': current = request.path; return {};
      case 'status': return sessionStorage.getItem('offline') ? { state: 'unavailable' } : turn(request, 'ready');
      case 'fill': return turn(request, 'filled');
      case 'submit':
        sessionStorage.setItem('submissions', String(+(sessionStorage.getItem('submissions') || 0) + 1));
        return turn(request, 'clicked');
      case 'poll': return { ...turn(request, 'reply'), text: 'Unchanged partial and final reply', busy: window.streamBusy };
      case 'stop': return turn(request, 'idle');
      default: throw Error('Unexpected Android operation ' + request.operation);
    }
  } };
}

async function selectAndroidChat(ui, title) {
  await ui.keyboard.press('Control+b');
  await ui.locator('.session-row').getByText(title, { exact: true }).click();
}

test('Android migrates 500 messages and pages history by bytes, then restores the unchanged partial only for its owner chat', async t => {
  const ui = await openUI(t, { userAgent: androidUA }, androidHistoryUI, origin + '/?fixture=large');
  const send = ui.getByRole('button', { name: 'Send', exact: true });
  const composer = ui.locator('textarea').first();
  const older = ui.getByRole('button', { name: 'Load older messages', exact: true });
  await older.waitFor();
  await ui.getByText('Legacy 498', { exact: false }).first().waitFor();
  await ui.evaluate(() => { window.pauseOlderPage = true; });
  await older.click();
  await ui.waitForFunction(() => Boolean(window.releaseOlderPage));
  await selectAndroidChat(ui, 'Other chat');
  await ui.getByText('Other saved message', { exact: true }).first().waitFor();
  await ui.evaluate(() => window.releaseOlderPage());
  assert.equal(await ui.getByText('Legacy 497', { exact: false }).count(), 0);
  await selectAndroidChat(ui, 'Original chat');
  await older.click();
  await ui.getByText('Legacy 497', { exact: false }).first().waitFor();
  await older.click();
  await ui.waitForFunction(() => window.historyPackets.filter(item => item.event === 'older_messages_loaded').length === 2);
  const evidence = await ui.evaluate(async () => ({
    records: Object.values((await window.historyState()).records),
    packets: window.historyPackets,
    calls: window.historyCalls
  }));
  const messages = evidence.records.filter(row => row.kind === 'message' && row.scope === 'original').sort((a, b) => a.order - b.order);
  assert.equal(messages.length, 500);
  assert.equal(JSON.parse(messages[0].json).timestamp, '10:07');
  assert.equal(messages[499].key, 'm498');
  assert.equal(JSON.parse(messages[499].json).text, 'Legacy 498\n' + 'é😀'.repeat(12_000));
  assert.ok(evidence.calls.filter(call => call.action === 'page').every(call => call.bytes <= 262144 && call.count <= 30));
  assert.ok(evidence.calls.some(call => call.action === 'record' && call.id === 'm498' && call.offset === 65536));
  const olderIds = evidence.packets.filter(packet => packet.event === 'older_messages_loaded').flatMap(packet => packet.messages);
  assert.equal(new Set(olderIds).size, olderIds.length);
  assert.ok(evidence.packets.filter(packet => packet.event === 'older_messages_loaded').every(packet =>
    packet.messages.join(',') === [...packet.messages].sort((a, b) => Number(a.slice(1)) - Number(b.slice(1))).join(',')));
  assert.equal(JSON.parse(evidence.records.find(row => row.kind === 'edit').json).diff[0].text, 'return true');
  const meta = JSON.parse(evidence.records.find(row => row.kind === 'session' && row.key === 'original').json);
  assert.equal(meta.systemPromptSent, true);
  assert.equal(meta.workspacePath, 'content://legacy/workspace');
  assert.equal(meta.path, '/a/chat/s/original');
  assert.equal(evidence.records.filter(row => row.kind === 'event').length, 38);
  assert.equal(await ui.evaluate(() => localStorage.getItem('magnum_android_deepseek_sessions_v1')), null);
  await ui.getByRole('button', { name: 'View', exact: true }).click();
  await ui.locator('.dropdown-item').getByText('Activity', { exact: true }).click();
  const activity = ui.getByRole('region', { name: 'Run Activity' });
  await activity.getByText('Stored activity 38', { exact: true }).waitFor();
  assert.equal(await activity.getByText('Stored activity 1', { exact: true }).count(), 0);
  await activity.getByRole('button', { name: 'Load earlier activity' }).click();
  await activity.getByText('Stored activity 1', { exact: true }).waitFor();
  await ui.keyboard.press('Escape');

  await composer.fill('Keep my partial reply');
  await send.click();
  const partial = ui.getByText('Unchanged partial and final reply', { exact: true });
  await partial.waitFor();
  await selectAndroidChat(ui, 'Other chat');
  await partial.waitFor({ state: 'hidden' });
  await selectAndroidChat(ui, 'Original chat');
  await partial.waitFor();
  assert.equal(await ui.evaluate(() => sessionStorage.getItem('submissions')), '1');
  await ui.evaluate(() => {
    const key = 'magnum_android_deepseek_sessions_v1';
    const original = localStorage.getItem(key) ?? '';
    // Fill the remaining Web Storage quota, then check that a legacy write would fail.
    let size = 5 * 1024 * 1024 - original.length - 1024;
    while (size > 0) {
      try { localStorage.setItem('quota-filler', 'q'.repeat(size)); break; }
      catch { size -= 1024; }
    }
    try { localStorage.setItem(key, original + ' '.repeat(32_768)); }
    catch (error) { if (error.name === 'QuotaExceededError') window.legacyQuota = true; }
    window.streamBusy = false;
  });
  assert.equal(await ui.evaluate(() => window.legacyQuota), true);
  await ui.waitForFunction(() => Object.keys(JSON.parse(sessionStorage.getItem('journal'))).length === 0);
  await ui.reload();
  await partial.waitFor();
  assert.equal(await partial.count(), 1);
  assert.equal(await ui.evaluate(async () => Object.values((await window.historyState()).records)
    .filter(row => row.kind === 'message' && row.scope === 'original').length), 502);
  assert.equal(await ui.evaluate(() => localStorage.getItem('magnum_last_chat_deepseek')), 'original');
});

test('Android retains readable legacy history after invalid input and rolls migration forward atomically on retry', async t => {
  const ui = await openUI(t, { userAgent: androidUA }, androidHistoryUI, origin + '/?fixture=invalid');
  const retry = ui.getByRole('button', { name: 'Retry storage', exact: true });
  await retry.waitFor();
  await ui.getByText('Oldest original message', { exact: true }).first().waitFor();
  assert.equal(await ui.evaluate(async () => Object.keys((await window.historyState()).records).length), 0);
  assert.equal(await ui.evaluate(() => JSON.parse(localStorage.getItem('magnum_android_deepseek_sessions_v1'))[0].messages[1].id), 'broken');
  await ui.evaluate(() => {
    const key = 'magnum_android_deepseek_sessions_v1';
    const sessions = JSON.parse(localStorage.getItem(key));
    sessions[0].messages.pop();
    localStorage.setItem(key, JSON.stringify(sessions));
    sessionStorage.setItem('failMigration', '1');
  });
  await retry.click();
  await ui.getByRole('status').filter({ hasText: 'Injected SQLite full' }).first().waitFor();
  await ui.getByText('Oldest original message', { exact: true }).first().waitFor();
  assert.equal(await ui.evaluate(async () => Object.keys((await window.historyState()).records).length), 0);
  await ui.reload();
  await retry.waitFor();
  await ui.getByText('Oldest original message', { exact: true }).first().waitFor();
  await ui.evaluate(() => sessionStorage.removeItem('failMigration'));
  await retry.click();
  await retry.waitFor({ state: 'hidden' });
  await ui.evaluate(() => sessionStorage.setItem('offline', '1'));
  await ui.reload();
  await ui.getByText('Oldest original message', { exact: true }).first().waitFor();
  assert.deepEqual(await ui.evaluate(async () => {
    const rows = Object.values((await window.historyState()).records);
    return ['meta', 'session', 'message', 'edit', 'run', 'event'].map(kind => rows.filter(row => row.kind === kind).length);
  }), [1, 2, 2, 1, 1, 38]);
});

test('Android retains terminal reply and Activity across quota failure, interrupted commit and pre-prune crash', async t => {
  const ui = await openUI(t, { userAgent: androidUA }, androidHistoryUI);
  await ui.getByText('Oldest original message', { exact: true }).first().waitFor();
  const reply = ui.getByText('Unchanged partial and final reply', { exact: true });
  const retry = ui.getByRole('button', { name: 'Retry storage', exact: true });
  await ui.evaluate(() => {
    sessionStorage.setItem('failTerminal', '1');
    window.streamBusy = false;
  });
  await ui.locator('textarea').first().fill('Persist both or neither');
  await ui.getByRole('button', { name: 'Send', exact: true }).click();
  await retry.waitFor();
  await ui.getByText(/could not save the reply and Activity together/).waitFor();
  const snapshot = () => ui.evaluate(async () => {
    const { records, sealed } = await window.historyState();
    const journal = Object.values(JSON.parse(sessionStorage.getItem('journal') || '{}'));
    return { durableReply: Object.values(records).some(row => row.kind === 'message' && row.json.includes('Unchanged partial')),
      terminal: Object.values(records).filter(row => row.kind === 'run' && row.key !== 'legacy-run' && JSON.parse(row.json).outcome !== null).length,
      sealed: Object.keys(sealed).length, journal: journal.length,
      submissions: sessionStorage.getItem('submissions') };
  });
  assert.deepEqual(await snapshot(), { durableReply: false, terminal: 0, sealed: 1, journal: 1, submissions: '1' });
  await ui.evaluate(() => {
    sessionStorage.removeItem('failTerminal');
    window.beforeTerminalCommit = () => new Promise(() => { window.commitSuspended = true; });
  });
  await retry.click();
  await ui.waitForFunction(() => window.commitSuspended);
  await ui.evaluate(() => sessionStorage.setItem('holdPrune', '1'));
  await ui.reload();
  await reply.waitFor();
  assert.deepEqual(await snapshot(), { durableReply: true, terminal: 1, sealed: 0, journal: 1, submissions: '1' });
  await ui.evaluate(() => sessionStorage.removeItem('holdPrune'));
  await ui.reload();
  await reply.waitFor();
  await ui.waitForFunction(() => Object.keys(JSON.parse(sessionStorage.getItem('journal'))).length === 0);
  assert.equal(await reply.count(), 1);
  assert.deepEqual(await snapshot(), { durableReply: true, terminal: 1, sealed: 0, journal: 0, submissions: '1' });
});

test('Android recovery keeps the selected chat independent and holds an unknown outcome and Stop until lease settlement', async t => {
  const ui = await openUI(t, { userAgent: androidUA }, androidHistoryUI, origin + '/?fixture=recovery');
  await ui.getByText('Other saved message', { exact: true }).first().waitFor();
  assert.equal(await ui.locator('.mg-queue-actions, .mg-queued, .mg-completion').count(), 0);
  await ui.locator('main textarea').fill('Never submit after Android recovery');
  await ui.locator('main textarea').press('Enter');
  await ui.waitForFunction(() => window.committedHistoryBatches.includes('3abcd000-0000-0000-0000-000000000000'));
  assert.equal(await ui.getByText('Recovered original prompt', { exact: true }).count(), 0);
  assert.equal(await ui.evaluate(() => localStorage.getItem('magnum_last_chat_deepseek')), 'other');
  assert.equal(await ui.evaluate(() => Object.keys(JSON.parse(sessionStorage.getItem('journal'))).length), 1);
  await selectAndroidChat(ui, 'Original chat');
  await ui.getByText('Recovered original prompt', { exact: true }).first().waitFor();
  await ui.getByText(/could not confirm patch_file/).waitFor();
  await ui.evaluate(() => {
    sessionStorage.removeItem('holdLease');
    window.dispatchEvent(new Event('pageshow'));
  });
  await ui.waitForFunction(() => Object.keys(JSON.parse(sessionStorage.getItem('journal'))).length === 0);
  assert.deepEqual(await ui.evaluate(async () => {
    const rows = Object.values((await window.historyState()).records);
    const prompt = JSON.parse(rows.find(row => row.key === 'recover-request').json);
    const activity = JSON.parse(rows.find(row => row.kind === 'run' && row.key.startsWith('3abcd')).json);
    return { prompt: prompt.androidSubmission, boundary: prompt.androidEffect.outcome, target: prompt.androidEffect.targets,
      nextColumn: prompt.androidContinuation.nextColumn, stop: activity.androidCompletion.stop, outcome: activity.outcome,
      noticeCount: rows.filter(row => row.kind === 'message' && row.key.startsWith('android-run-')).length,
      submissions: sessionStorage.getItem('submissions') };
  }), { prompt: 'observed', boundary: 'unknown', target: ['old.lua'], nextColumn: 18,
    stop: 'requested', outcome: 'interrupted', noticeCount: 1, submissions: null });
});

test('Android settings preserve missing and saved command approval preferences', async t => {
  const ui = await openUI(t, { userAgent: androidUA }, androidHistoryUI);
  if (!ui) return;
  await ui.addInitScript(() => {
    const saved = new URLSearchParams(location.search).get('approval');
    if (saved === null) localStorage.removeItem('magnum_cmdapproval');
    else localStorage.setItem('magnum_cmdapproval', saved);
    localStorage.setItem('magnum_default_provider', 'zai');
  });
  for (const [saved, expected] of [[null, '1'], ['1', '1'], ['0', '0']]) {
    await ui.goto(origin + (saved === null ? '/' : '/?approval=' + saved));
    const view = ui.getByRole('button', { name: 'View', exact: true });
    await view.click();
    await ui.locator('.dropdown-item').getByText('Settings & Filters', { exact: true }).click();
    const settings = ui.getByRole('dialog', { name: 'Settings & Filters' });
    await settings.locator('aside').getByText('Agents', { exact: true }).click();
    const autoRun = settings.getByRole('switch', { name: 'Auto-Run Commands' });
    assert.equal(await autoRun.getAttribute('aria-checked'), String(expected === '0'));
    assert.equal(await ui.evaluate(() => localStorage.getItem('magnum_cmdapproval')), expected);
    await settings.locator('aside').getByText('Models', { exact: true }).click();
    await settings.getByText('DeepSeek', { exact: true }).first().waitFor();
    assert.equal(await settings.getByText(/Z\.ai|Reasoning Effort/).count(), 0);
    await ui.keyboard.press('Escape');
    await settings.waitFor({ state: 'hidden' });
    assert.equal(await view.evaluate(el => document.activeElement === el), true);
  }
});

test('desktop updater calls the native Windows flow and bypasses Linux and Android', async t => {
  for (const [platform, userAgent] of [
    ['Windows', 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131.0'],
    ['Linux', 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/131.0'],
    ['Android', androidUA]
  ]) {
    await t.test(platform, async child => {
      const ui = await openUI(child, { userAgent, reducedMotion: 'reduce' }, () => {
        window.isTauri = true;
        localStorage.setItem('magnum_lang', 'fa');
        window.updaterCalls = [];
        window.__TAURI_INTERNALS__ = {
          transformCallback: () => 1,
          invoke: async (command, args) => {
            if (command.includes('updater') || command === 'plugin:app|version' || command === 'plugin:process|restart') {
              window.updaterCalls.push([command, args?.rid ?? null]);
            }
            if (command === 'plugin:app|version') return '0.2.3';
            if (command === 'plugin:updater|check') {
              return { rid: 42, currentVersion: '0.2.3', version: '0.2.4', body: 'Fixture release notes' };
            }
            return null;
          }
        };
      });
      if (!ui) return;
      if (platform !== 'Windows') {
        await ui.locator('main').waitFor();
        assert.deepEqual(await ui.evaluate(() => window.updaterCalls), []);
        return;
      }
      const gate = ui.getByRole('region', { name: 'MagNum Update' });
      await gate.getByText('Fixture release notes').waitFor();
      await gate.getByRole('button', { name: 'بروزرسانی' }).click();
      await ui.waitForFunction(() => window.updaterCalls.some(([command]) => command === 'plugin:process|restart'));
      assert.deepEqual(await ui.evaluate(() => window.updaterCalls), [
        ['plugin:app|version', null],
        ['plugin:updater|check', null],
        ['plugin:updater|download_and_install', 42],
        ['plugin:process|restart', null]
      ]);
    });
  }
});

test('desktop restores validated preferences and accepts newer settings on reconnect', async t => {
  const ui = await openUI(t, {}, () => {
    window.__TAURI_INTERNALS__ = { invoke: async command =>
      command.includes('backend_port') ? 5454 : command === 'read_ws_token' ? 'a'.repeat(64) : null };
    if (!sessionStorage.seeded) {
      sessionStorage.seeded = 'yes';
      Object.assign(localStorage, {
        magnum_autopatch: '0', magnum_cmdapproval: '1', magnum_lang: 'en', magnum_theme: 'light',
        magnum_default_provider: 'zai', magnum_zai_thinking: 'max', magnum_chatgpt_think: '0',
        magnum_deepseek_deepthink: '0', magnum_gemini_thinking: 'invalid', magnum_ignored_list: '["cache"]',
        magnum_app_settings_v1: JSON.stringify({ chatWidth: 'unknown', readAccess: 'system',
          codeFontSize: 'huge', uiZoom: 999, startupRestore: 'invalid', codeWordWrap: 'false' })
      });
    }
    window.actions = [];
    window.settings = {};
    window.WebSocket = class {
      static OPEN = 1;
      readyState = 1;
      constructor() {
        window.socket = this;
        setTimeout(() => {
          this.onopen?.();
          this.emit({ event: 'execution_state', settings: window.settings, run: null,
            pendingPatches: [], capabilities: { runActivity: true, gitChanges: true } });
          this.emit({ event: 'deep_think_status', enabled: true });
          this.emit({ event: 'chatgpt_think_status', initial: true, enabled: true });
          this.emit({ event: 'thinking_level', initial: true, level: 'low' });
        }, 0);
      }
      emit(packet) { this.onmessage?.({ data: JSON.stringify(packet) }); }
      send(raw) {
        const data = JSON.parse(raw);
        window.actions.push(data);
        if (data.action === 'update_settings' || data.action === 'update_ignored_list') {
          Object.assign(window.settings, data.settings ?? { ignoredPatterns: data.ignored });
          this.emit({ event: 'settings_updated', settings: window.settings });
        }
      }
      close() { this.readyState = 3; this.onclose?.(); }
    };
  });
  if (!ui) return;
  await ui.waitForFunction(() => window.actions.some(a => a.action === 'update_ignored_list'));
  const actions = await ui.evaluate(() => Object.fromEntries(window.actions.map(a => [a.action, a])));
  assert.deepEqual(actions.update_ignored_list.ignored, ['cache']);
  assert.equal(actions.set_default_provider.provider, 'zai');
  assert.equal(actions.set_language.lang, 'en');
  assert.equal(actions.set_zai_thinking.level, 'max');
  assert.equal(actions.set_thinking_level.level, 'medium');
  assert.equal(actions.set_chatgpt_think.enabled, false);
  assert.equal(actions.set_deep_think.enabled, false);
  assert.equal(actions.update_settings, undefined);
  const vars = () => ui.evaluate(() => ['--chat-max-width', '--code-font-size', '--code-white-space']
    .map(key => document.documentElement.style.getPropertyValue(key)));
  assert.deepEqual(await vars(), ['780px', '12px', 'pre']);
  await ui.getByRole('button', { name: 'View', exact: true }).click();
  await ui.locator('.dropdown-item').getByText('Settings & Filters', { exact: true }).click();
  const restore = ui.getByRole('switch', { name: 'Restore the last workspace at startup' });
  await restore.click();
  await ui.waitForFunction(() => window.settings.startupRestore === 'clean');
  await ui.getByRole('button', { name: 'Customize Ignored Items' }).click();
  const pattern = ui.getByPlaceholder('Folder or file name (e.g. .git)');
  await pattern.fill('vendor');
  await pattern.press('Enter');
  await ui.waitForFunction(() => window.settings.ignoredPatterns.includes('vendor'));
  await pattern.press('Escape');
  await pattern.waitFor({ state: 'hidden' });
  await ui.getByText('Appearance', { exact: true }).click();
  await ui.getByRole('switch', { name: 'Wrap code blocks' }).click();
  await ui.waitForFunction(() => document.documentElement.style.getPropertyValue('--code-white-space') === 'pre-wrap');
  const saved = await ui.evaluate(() => JSON.parse(localStorage.magnum_app_settings_v1));
  assert.equal(saved.readAccess, 'workspace');
  assert.equal(saved.uiZoom, 125);
  assert.ok(await ui.evaluate(() => document.querySelector('.app-shell').getBoundingClientRect().bottom <= innerHeight + 1));
  assert.equal(saved.startupRestore, 'clean');
  await ui.locator('aside').getByText('Models', { exact: true }).click();
  assert.equal(await ui.getByRole('switch', { name: 'DeepThink', exact: true }).getAttribute('aria-checked'), 'false');
  await ui.evaluate(() => {
    window.actions = [];
    window.settings = { startupRestore: 'default', ignoredPatterns: ['newer'] };
    window.socket.close();
  });
  await ui.waitForFunction(() => localStorage.magnum_ignored_list === '["newer"]');
  assert.equal(await ui.evaluate(() => window.actions.some(a => a.action.startsWith('update_'))), false);
  assert.equal(await ui.evaluate(() => window.actions.find(a => a.action === 'set_chatgpt_think').enabled), false);
  assert.equal(await ui.evaluate(() => window.actions.find(a => a.action === 'set_thinking_level').level), 'medium');
  assert.equal(await ui.evaluate(() => JSON.parse(localStorage.magnum_app_settings_v1).startupRestore), 'default');
  await ui.reload();
  await ui.waitForFunction(() => document.documentElement.style.getPropertyValue('--code-white-space') === 'pre-wrap');
  assert.deepEqual(await ui.evaluate(() => [localStorage.magnum_autopatch, localStorage.magnum_cmdapproval,
    localStorage.magnum_theme]), ['0', '1', 'light']);
});

test('Android restores chat and local appearance without desktop controls', async t => {
  const ui = await openUI(t, { userAgent: androidUA }, androidHistoryUI);
  if (!ui) return;
  await ui.waitForFunction(() => window.historyPackets.some(e => e.sessionId === 'original'));
  await ui.evaluate(() => {
    localStorage.magnum_app_settings_v1 = '{broken';
    localStorage.magnum_ignored_list = '[false]';
  });
  await ui.reload();
  await ui.getByRole('button', { name: 'View', exact: true }).click();
  await ui.locator('.dropdown-item').getByText('Settings & Filters', { exact: true }).click();
  const settings = ui.getByRole('dialog', { name: 'Settings & Filters' });
  assert.equal(await settings.getByText(/Restore the last workspace|Integrations \(MCP\)|Browser & Network/).count(), 0);
  await settings.getByText('Appearance', { exact: true }).first().click();
  await settings.getByRole('switch', { name: 'Reduce transparency' }).click();
  await ui.reload();
  await ui.waitForFunction(() => document.documentElement.dataset.reduceTransparency === 'true'
    && window.historyPackets.some(e => e.sessionId === 'original'));
});

function queueFixture() {
  localStorage.magnum_autopatch = '0';
  localStorage.magnum_cmdapproval = '0';
  localStorage.magnum_ignored_list = '["skip"]';
  window.actions = [];
  window.chimes = 0;
  window.AudioContext = class { constructor() { window.chimes++; } };
  window.__TAURI_INTERNALS__ = { invoke: async command =>
    command.includes('backend_port') ? 5454 : command === 'read_ws_token' ? 'a'.repeat(64) : null };
  window.WebSocket = class {
    static OPEN = 1;
    readyState = 1;
    constructor() {
      window.socket = this;
      setTimeout(() => {
        this.onopen?.();
        this.emit({ event: 'execution_state', run: null, pendingPatches: [],
          capabilities: { runActivity: true, gitChanges: true } });
        this.emit({ event: 'providers_status', deepseek: 'connected' });
        this.emit({ event: 'workspace_loaded', path: '/project', tree: [] });
      }, 0);
    }
    emit(packet) { this.onmessage?.({ data: JSON.stringify(packet) }); }
    send(raw) { window.actions.push(JSON.parse(raw)); }
    close() { this.readyState = 3; this.onclose?.(); }
  };
}

async function queueUI(t) {
  const ui = await openUI(t, {}, queueFixture);
  await ui.waitForFunction(() => window.actions.some(a => a.action === 'get_sessions'));
  const emit = (...events) => ui.evaluate(events => events.forEach(e => window.socket.emit(e)), events);
  const sends = () => ui.evaluate(() => window.actions.filter(a => a.action === 'send_prompt'));
  const composer = ui.locator('main textarea');
  const enqueue = async (text, label = 'Queue') => {
    await composer.fill(text);
    await ui.getByRole('button', { name: label, exact: true }).click();
    await ui.locator('.mg-queued').getByText(text, { exact: true }).waitFor();
  };
  return { ui, emit, sends, composer, enqueue };
}

const queueOwner = { provider: 'deepseek', accountKey: 'profile', sessionId: 'thread', runId: 'first' };
const success = { ...queueOwner, event: 'task_finished', promptSent: true, outcome: 'completed' };

test('desktop queue adopts only its new chat, drains once per matching release and never replays notifications', async t => {
  const { ui, emit, sends, enqueue } = await queueUI(t);
  await emit({ ...queueOwner, event: 'run_started', sessionId: null });
  await ui.locator('main input[type=file]').last().setInputFiles({
    name: 'note.txt', mimeType: 'text/plain', buffer: Buffer.from('retained')
  });
  await ui.getByText('note.txt', { exact: true }).first().waitFor();
  await enqueue('next');
  await enqueue('third');
  await emit({ ...success, runId: 'stale' });
  assert.equal((await sends()).length, 0);
  assert.equal(await ui.evaluate(() => window.chimes), 0);
  await emit({ ...queueOwner, event: 'sessions_list', currentSessionId: 'thread', sessions: [] }, success, success);
  await ui.waitForFunction(() => window.actions.some(a => a.action === 'send_prompt'));
  const [next] = await sends();
  assert.equal(next.prompt, 'next');
  assert.equal(next.sessionId, 'thread');
  assert.equal(next.afterRunId, 'first');
  assert.equal(next.accountKey, 'profile');
  assert.equal(next.workspacePath, '/project');
  assert.equal(next.autoApplyPatch, false);
  assert.equal(next.autoApproveCommand, true);
  assert.deepEqual(next.ignoredPatterns, ['skip']);
  assert.match(next.attachments[0].base64, /cmV0YWluZWQ=/);
  assert.equal(await ui.evaluate(() => window.actions.some(a => a.action === 'stage_attachments')), false);
  const second = { ...queueOwner, runId: 'second', requestId: next.requestId };
  await emit({ ...second, event: 'run_started' }, success, { ...success, ...second, requestId: 'stale-request' });
  assert.equal((await sends()).length, 1);
  await emit({ ...success, ...second });
  await ui.waitForFunction(() => window.actions.filter(a => a.action === 'send_prompt').length === 2);
  assert.equal((await sends())[1].prompt, 'third');
  assert.equal(await ui.evaluate(() => window.chimes), 2);
  await ui.evaluate(() => window.socket.close());
  await ui.waitForFunction(() => window.actions.filter(a => a.action === 'get_sessions').length === 2);
  await emit(success, { ...success, ...second });
  assert.equal(await ui.evaluate(() => window.chimes), 2);
  assert.equal((await sends()).length, 2);
});

test('desktop interrupt waits for the matching Stop acknowledgement and ordinary Stop discards the queue', async t => {
  const { ui, emit, sends, enqueue } = await queueUI(t);
  await emit({ ...queueOwner, event: 'run_started' });
  await enqueue('discard');
  await ui.getByTitle('Stop', { exact: true }).click();
  await emit({ ...success, event: 'task_stopped', outcome: 'stopped' });
  await ui.locator('.mg-queued').waitFor({ state: 'hidden' });
  assert.equal((await sends()).length, 0);
  const owner = { ...queueOwner, runId: 'interrupt' };
  await emit({ ...owner, event: 'run_started' });
  await enqueue('replacement', 'Interrupt and send');
  const stop = await ui.evaluate(() => window.actions.filter(a => a.action === 'stop_task').at(-1));
  assert.equal(stop.runId, owner.runId);
  assert.ok(stop.interruptId);
  await emit({ ...success, event: 'task_stopped', outcome: 'stopped', interruptId: stop.interruptId });
  assert.equal((await sends()).length, 0);
  await emit({ ...owner, event: 'task_stopped', outcome: 'stopped', promptSent: true, interruptId: stop.interruptId });
  await ui.waitForFunction(() => window.actions.some(a => a.action === 'send_prompt'));
  const [sent] = await sends();
  assert.equal(sent.prompt, 'replacement');
  assert.equal(sent.interruptId, stop.interruptId);
  assert.equal(await ui.evaluate(() => window.chimes), 0);
});

test('desktop queue refuses context drift, rejected requests and failed outcomes', async t => {
  const { ui, emit, sends, enqueue } = await queueUI(t);
  for (const [index, change] of [
    { sessionId: 'other' }, { accountKey: 'other' }, { provider: 'gemini' },
    { outcome: 'failed' }, { promptSent: false }, { workspace: true }, { access: true }
  ].entries()) {
    const run = { ...queueOwner, runId: 'changed-' + index };
    await emit({ ...run, event: 'run_started' });
    await enqueue('must stay local');
    if (change.workspace) await emit({ event: 'workspace_loaded', path: '/other', tree: [] });
    if (change.access) await emit({ ...run, event: 'session_access', status: 'denied' });
    await emit({ ...success, ...run, ...change });
    await ui.getByTitle('Stop', { exact: true }).waitFor({ state: 'hidden' });
    assert.equal((await sends()).length, 0);
  }
  await emit({ ...queueOwner, event: 'run_started' });
  await enqueue('rejected');
  await enqueue('never');
  await emit(success);
  await ui.waitForFunction(() => window.actions.some(a => a.action === 'send_prompt'));
  const [request] = await sends();
  await emit({ event: 'queue_rejected', requestId: 'unrelated' });
  assert.equal(await ui.locator('[data-chat-messages]').getByText('rejected', { exact: true }).count(), 1);
  await emit({ event: 'queue_rejected', requestId: request.requestId });
  await ui.locator('[data-chat-messages]').getByText('rejected', { exact: true }).waitFor({ state: 'hidden' });
  assert.equal(await ui.locator('.mg-queued').count(), 0);
  assert.equal((await sends()).length, 1);
});

test('desktop access retry stays with the same chat and rolls back only its unsent request', async t => {
  const { ui, emit, sends, composer } = await queueUI(t);
  const session = { id: 'thread', provider: 'deepseek', workspacePath: '/saved',
    messages: [{ id: 'old', role: 'user', text: 'Keep this history', skill: 'plan' }] };
  await emit({ event: 'session_loaded', session }, { event: 'session_access', sessionId: 'thread', status: 'ready' });
  await composer.fill('unsent message');
  await composer.press('Enter');
  const [request] = await sends();
  const owner = { ...queueOwner, requestId: request.requestId };
  await emit({ ...owner, event: 'run_started' }, { ...owner, event: 'session_access', requestId: 'old', status: 'temporary' });
  assert.equal(await ui.locator('[data-chat-messages]').getByText('Keep this history', { exact: true }).count(), 1);
  assert.equal(await ui.locator('[data-chat-messages]').getByText('unsent message', { exact: true }).count(), 1);
  await emit({ ...owner, event: 'session_access', status: 'sign_in' },
    { ...owner, event: 'task_stopped', outcome: 'failed', promptSent: false });
  await ui.locator('[data-access=sign_in]').waitFor();
  await ui.locator('[data-chat-messages]').getByText('unsent message', { exact: true }).waitFor({ state: 'hidden' });
  await composer.fill('preserved draft');
  await ui.getByRole('button', { name: 'Check Again' }).click();
  const retry = await ui.evaluate(() => window.actions.find(a => a.action === 'load_session'));
  assert.equal(retry.sessionId, 'thread');
  assert.equal(retry.provider, 'deepseek');
  assert.equal(await ui.evaluate(() => window.actions.some(a => ['open_workspace', 'new_chat'].includes(a.action))), false);
  await emit({ event: 'session_access', status: 'ready', sessionId: 'thread', navigationId: retry.navigationId - 1 });
  await ui.locator('[data-access=checking]').waitFor();
  for (const status of ['missing', 'disconnected', 'temporary', 'denied']) {
    await emit({ event: 'session_access', status, sessionId: 'thread', navigationId: retry.navigationId });
    await ui.locator('[data-access=' + status + ']').waitFor();
    assert.equal(await composer.inputValue(), 'preserved draft');
  }
  assert.equal((await sends()).length, 1);
});

test('desktop queue retains rerun skills and approvals and discards queued work on disconnect', async t => {
  const { ui, emit, sends, enqueue } = await queueUI(t);
  const session = { id: 'thread', provider: 'deepseek', messages: [
    { id: 'plan-message', role: 'user', text: 'plan this', skill: 'plan' }
  ] };
  await emit({ ...queueOwner, event: 'run_started', session });
  await ui.locator('[data-message-id="plan-message"] .msg-rerun').click({ force: true });
  await ui.locator('.mg-queued').getByText('plan this').waitFor();
  await ui.keyboard.press('Control+,');
  const dialog = ui.getByRole('dialog', { name: 'Settings & Filters' });
  await dialog.locator('aside').getByText('Agents', { exact: true }).click();
  await dialog.getByRole('switch', { name: 'Auto-Run Commands' }).click();
  await ui.keyboard.press('Escape');
  await emit(success);
  await ui.waitForFunction(() => window.actions.some(a => a.action === 'send_prompt'));
  const [next] = await sends();
  assert.equal(next.skill, 'plan');
  assert.equal(next.autoApproveCommand, true);
  assert.equal(await ui.evaluate(() => localStorage.magnum_cmdapproval), '1');
  const owner = { ...queueOwner, runId: 'resumed', requestId: next.requestId };
  await emit({ ...owner, event: 'run_started' });
  await enqueue('do not replay');
  await ui.evaluate(() => window.socket.close());
  await ui.waitForFunction(() => window.actions.filter(a => a.action === 'get_sessions').length === 2);
  await emit({ event: 'execution_state', run: owner, session, pendingPatches: [],
    capabilities: { runActivity: true, gitChanges: true } }, { ...success, ...owner });
  await ui.getByTitle('Stop', { exact: true }).waitFor({ state: 'hidden' });
  assert.equal((await sends()).length, 1);
  assert.equal(await ui.locator('.mg-queued').count(), 0);
});

test('desktop preflight interrupt requires its own acknowledged release even for a new chat', async t => {
  const { ui, emit, sends, enqueue } = await queueUI(t);
  for (const match of [false, true]) {
    const owner = { ...queueOwner, sessionId: null, runId: 'preflight-' + match };
    await emit({ ...owner, event: 'run_started' });
    await enqueue('early replacement', 'Interrupt and send');
    const stop = await ui.evaluate(() => window.actions.filter(a => a.action === 'stop_task').at(-1));
    await emit({ ...owner, event: 'task_stopped', outcome: 'stopped', promptSent: false,
      interruptId: match ? stop.interruptId : 'other-window' });
    await ui.locator('.mg-queued').waitFor({ state: 'hidden' });
    if (!match) assert.equal((await sends()).length, 0);
  }
  await ui.waitForFunction(() => window.actions.some(a => a.action === 'send_prompt'));
  const [next] = await sends();
  assert.equal(next.afterRunId, 'preflight-true');
  assert.equal(next.sessionId, null);
  assert.equal(await ui.evaluate(() => window.chimes), 0);
});
