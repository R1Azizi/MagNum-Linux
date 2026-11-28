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

test('built compact Android UI recovers review across drawer, Settings, navigation, and WebView reload', async t => {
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
            case 'pick_folder': return { path: window.pickOther ? other : folder };
            case 'inspect': return { name: request.path === folder ? 'fixture-project' : 'fixture-other', tree: [] };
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
  await ui.evaluate(() => { window.pickOther = true; });
  await ui.getByRole('button', { name: 'فایل', exact: true }).click();
  await ui.locator('.dropdown-item').getByText('باز کردن پوشه', { exact: true }).click();
  await workspace.getByText('fixture-other', { exact: true }).waitFor();
  await reviewEntry.click();
  await target.waitFor();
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
});
