const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { createHash } = require('node:crypto');
const { once } = require('node:events');
const { setTimeout: delay } = require('node:timers/promises');
const backend = path.resolve(__dirname, '../src-tauri/resources/backend');
const { chromium } = require(path.join(backend, 'node_modules/playwright'));
const WebSocket = require(path.join(backend, 'node_modules/ws'));
const { launchStealthContext, releaseProviderContext } = require(path.join(backend, 'stealth'));
const { conversationPath } = require(path.join(backend, 'conversation-access'));
const GeminiDriver = require(path.join(backend, 'gemini-driver'));
const DeepSeekDriver = require(path.join(backend, 'browser-driver'));
const ZaiDriver = require(path.join(backend, 'zai-driver'));
const linux = process.platform === 'linux' && !!process.env.DISPLAY;
const options = { executablePath: '/usr/bin/chromium', headless: true };
const launchOptions = { ...options, args: ['--remote-debugging-port=0'] };

test('Linux engine attaches to open provider profiles and preserves inaccessible history', { skip: !linux }, async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'magnum-navigation-'));
  process.env.MAGNUM_DATA_DIR = dir;
  const store = require(path.join(backend, 'session-store'));
  const contexts = [];
  let server, socket;
  t.after(async () => {
    socket?.terminate();
    if (server && server.exitCode === null && server.signalCode === null) {
      const exit = once(server, 'exit');
      server.kill();
      await exit;
    }
    await Promise.all(contexts.map(context => context.close()));
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
  });
  const fixtures = [];
  for (const [provider, profile, url] of [
    ['deepseek', 'magnum-profile', 'https://chat.deepseek.com/a/chat/s/test'],
    ['gemini', 'gemini-profile', 'https://aistudio.google.com/u/0/prompts/test'],
    ['chatgpt', 'chatgpt-profile', 'https://chatgpt.com/c/test'],
    ['zai', 'zai-profile', 'https://chat.z.ai/c/test']
  ]) {
    const context = await chromium.launchPersistentContext(path.join(dir, profile), launchOptions);
    contexts.push(context);
    const [unrelated] = context.pages();
    await unrelated.goto('data:text/html,unrelated');
    const page = await context.newPage();
    const fixture = { provider, url, page, unrelated, response: 200, account: 'zai-original' };
    fixtures.push(fixture);
    await context.route('https://**/*', route => {
      const target = route.request().url();
      if (provider === 'zai' && target === 'https://chat.z.ai/api/v1/auths/') {
        return route.fulfill({ json: { id: fixture.account } });
      }
      if (provider === 'zai' && fixture.firstTurn) {
        const { id, immediateRoute, decoy, wrongUser, transientStop, ignoreFollowUp } = fixture.firstTurn;
        if (target === 'https://chat.z.ai/api/v1/chats/new') {
          const chat = route.request().postDataJSON().chat;
          const [user] = Object.values(chat.history.messages);
          assert.equal(user.role, 'user');
          return route.fulfill({ json: { id: user.content === 'An unrelated question' ? 'unrelated' : id } });
        }
        const restoredRoute = target === 'https://chat.z.ai/c/' + id;
        if (target === 'https://chat.z.ai/' || target === 'https://chat.z.ai/c/unrelated' || restoredRoute) {
          const unrelated = target.endsWith('/unrelated');
          return route.fulfill({ contentType: 'text/html', body: `
            <div id="messages-container">${unrelated ? `
              <div class="user-message">An unrelated question</div>
              <div id="message-old"><div class="chat-assistant"><pre class="chat-markdown">{"action":"finish","params":{"summary":"Old unrelated reply"}}</pre></div>
              <button class="copy-response-button">Copy</button></div>` : ''}</div>
            <button class="modelSelectorButton">GLM-5.3-Flash High</button>
            <div class="messageInputContainer"><form>
              <textarea id="chat-input"></textarea>
              <button type="button" id="send-message-button">Send</button>
              <button type="button" id="stop-button" aria-label="Stop" hidden>Stop</button>
            </form></div>
            <script>
              const input = document.querySelector('#chat-input');
              const send = document.querySelector('#send-message-button');
              const stop = document.querySelector('#stop-button');
              const messages = document.querySelector('#messages-container');
              window.showStop = () => { stop.hidden = false; };
              let replies = 0;
              let sends = 0;
              let pendingReply;
              const renderPendingReply = () => {
                if (pendingReply) return pendingReply;
                pendingReply = document.createElement('div');
                pendingReply.id = 'message-reply-' + ++replies;
                pendingReply.innerHTML = '<div class="chat-assistant"><pre class="chat-markdown"></pre></div>';
                messages.append(pendingReply);
                return pendingReply;
              };
              window.completeTurn = (summary = 'Owned first reply') => {
                stop.hidden = true;
                const reply = renderPendingReply();
                reply.querySelector('pre').textContent = JSON.stringify({ action: 'finish', params: { summary } });
                reply.insertAdjacentHTML('beforeend', '<button class="copy-response-button">Copy</button>');
                pendingReply = null;
              };
              window.confirmStop = () => window.completeTurn('Cancelled partial reply');
              input.oninput = () => { send.disabled = !input.value; };
              stop.onclick = () => {
                document.body.dataset.stopClicks = String(Number(document.body.dataset.stopClicks || 0) + 1);
                if (${Boolean(transientStop)}) {
                  stop.hidden = true;
                  setTimeout(() => {
                    renderPendingReply().querySelector('pre').textContent = 'Still streaming after Stop';
                  }, 900);
                  setTimeout(() => { stop.hidden = false; }, 1900);
                }
              };
              send.onclick = async () => {
                if (!input.value) return;
                document.body.dataset.sendClicks = String(Number(document.body.dataset.sendClicks || 0) + 1);
                if (window.ignoreSend) return;
                if (++sends > 1) {
                  input.value = '';
                  send.disabled = true;
                  window.completeTurn('Owned follow-up reply');
                  return;
                }
                const message = { id: 'submitted-user', role: 'user', parentId: null, content: input.value };
                input.value = '';
                send.disabled = true;
                const user = document.createElement('div');
                user.className = 'user-message';
                user.id = 'message-' + (${Boolean(wrongUser)} ? 'wrong-user' : message.id);
                user.textContent = message.content;
                messages.append(user);
                const create = turn => fetch('/api/v1/chats/new', {
                  method: 'POST', headers: { 'Content-Type': 'application/json' },
                  body: JSON.stringify({ chat: { history: { messages: { [turn.id]: turn } } } })
                }).then(response => response.json());
                if (${Boolean(decoy)}) await create({ ...message, id: 'decoy-user', content: 'An unrelated question' });
                const created = await create(message);
                if (${Boolean(immediateRoute)}) {
                  history.replaceState(null, '', '/c/' + created.id);
                  window.showStop();
                  renderPendingReply().querySelector('pre').textContent = 'Streaming reply';
                }
                document.body.dataset.created = created.id;
              };
              if (${restoredRoute}) {
                sends = 1;
                window.ignoreSend = ${Boolean(ignoreFollowUp)};
                messages.insertAdjacentHTML('beforeend', '<div class="user-message" id="message-submitted-user">Say hello</div>');
                window.completeTurn();
                if (window.ignoreSend) {
                  messages.querySelector('.chat-assistant').insertAdjacentHTML('afterbegin', '<div class="not-prose">Thinking</div>');
                }
              }
            </script>` });
        }
      }
      return route.fulfill({
        status: target === url ? fixture.response : 200,
        contentType: 'text/html',
        body: fixture.response === 403 && target === url ? 'You do not have permission to access this chat' : `
          ${provider !== 'chatgpt' || conversationPath(provider, target)
            ? '<div class="ds-message" data-message-author-role="user"><ms-chat-turn>Original history</ms-chat-turn></div>' : ''}
          ${provider === 'zai' ? `
            <div id="messages-container"><div class="user-message">Existing Z.ai turn</div></div>
            <button class="modelSelectorButton">GLM-5.3-Flash High</button>
            <div role="menu" data-state="open" style="width: 240px; height: 75px" hidden>
              Effort <span id="effort">High</span><input type="range" min="0" max="2" value="1" style="width: 200px">
            </div>
            <div class="messageInputContainer">
              <textarea id="chat-input"></textarea><button id="send-message-button">Send</button>
              <input type="file" multiple hidden><span id="attached"></span>
            </div>
          ` : '<textarea id="prompt-textarea"></textarea>'}
          <script>
            let turns = 0;
            const model = document.querySelector('.modelSelectorButton');
            if (model) {
              const menu = document.querySelector('[role=menu]');
              model.onclick = () => menu.hidden = !menu.hidden;
              document.querySelector('input[type="file"]').onchange = event => {
                document.querySelector('#attached').textContent = Array.from(event.target.files, file => file.name).join(' ');
              };
              menu.querySelector('input').oninput = event => {
                const effort = ['Low', 'High', 'Max'][Number(event.target.value)];
                document.querySelector('#effort').textContent = effort;
                model.textContent = 'GLM-5.3-Flash ' + effort;
              };
              document.addEventListener('keydown', event => { if (event.key === 'Escape') menu.hidden = true; });
            }
            document.querySelector('#send-message-button')?.addEventListener('click', event => {
              const input = document.querySelector('textarea');
              if (!input.value) return;
              input.value = '';
              event.target.disabled = true;
              const turn = document.createElement('div');
              turn.id = 'message-' + ++turns;
              turn.innerHTML = '<div class="chat-assistant"><pre class="chat-markdown"></pre></div><button class="copy-response-button">Copy</button>';
              turn.querySelector('pre').textContent = JSON.stringify({ action: 'execute_command', params: { command: 'node -v' } });
              document.querySelector('#messages-container').append(turn);
            });
            if (${target === fixture.redirectFrom}) history.replaceState(null, '', ${JSON.stringify(url)});
            const input = document.querySelector('textarea');
            if (${Boolean(fixture.changeOnInput)}) input.addEventListener('input', () => history.pushState(null, '', '/u/0/prompts/new_chat'));
            input.addEventListener('keydown', event => {
              if (event.ctrlKey && event.key === 'Enter') {
                document.body.dataset.sent = location.pathname;
                event.target.value = '';
              }
            });
          </script>`
      });
    });
    await page.goto(url);
    const session = store.createSession(provider, {
      provider, accountKey: JSON.stringify([provider, profile]),
      accountIdentity: provider === 'zai' ? createHash('sha256').update(fixture.account).digest('hex') : undefined
    });
    session.deepseekUrl = url;
    store.saveSession(session);
    store.appendMessage(session.id, { role: 'user', text: provider + ' history' });
    fixture.id = session.id;
  }
  server = spawn(process.execPath, ['server.js'], { cwd: backend, env: { ...process.env, MAGNUM_BACKEND_PORT: '0' }, stdio: 'ignore' });
  const read = file => fs.readFile(path.join(dir, file), 'utf8');
  let port, token;
  for (let i = 0; i < 300; i++) {
    [port, token] = await Promise.all(['.backend-port', '.ws-token'].map(file => read(file).catch(() => null)));
    if (port && token) break;
    if (server.exitCode !== null) assert.fail(`Backend exited during startup with code ${server.exitCode}`);
    await delay(50);
  }
  assert.ok(port && token, 'Backend must publish both the bound port and authentication token');
  socket = new WebSocket(`ws://127.0.0.1:${port}?token=${token}`);
  const events = [];
  socket.on('message', raw => events.push(JSON.parse(raw)));
  await once(socket, 'open');
  const send = (action, fields) => socket.send(JSON.stringify({ action, ...fields }));
  let sequence = 0;
  async function navigate(fixture, action = 'load_session', fields = {}) {
    const navigationId = ++sequence;
    send(action, { provider: fixture.provider, sessionId: action === 'load_session' ? fixture.id : null, navigationId, ...fields });
    for (let i = 0; i < 600; i++) {
      const result = events.find(e => e.event === 'session_access' && e.navigationId === navigationId);
      if (result) return result;
      await delay(50);
    }
    assert.fail('Navigation timed out for ' + fixture.provider);
  }
  send('set_default_provider', { provider: 'deepseek' });
  for (const fixture of fixtures) {
    for (const [response, expected] of [[200, 'ready'], [403, 'denied'], [404, 'missing'], [401, 'sign_in'], [503, 'temporary']]) {
      fixture.response = response;
      const result = await navigate(fixture);
      assert.equal(result.status, expected, JSON.stringify(result));
      assert.equal(fixture.page.url(), fixture.url);
      const local = store.loadSession(fixture.id);
      assert.equal(local.deepseekUrl, fixture.url);
      assert.equal(local.messages[0].text, fixture.provider + ' history');
    }
    fixture.response = 404;
    const restored = await navigate(fixture, 'load_session', { restore: true });
    assert.equal(restored.sessionId, fixture.id);
    assert.equal(restored.status, 'missing');
    assert.equal(fixture.page.url(), fixture.url);
    assert.match(fixture.unrelated.url(), /unrelated/);
    fixture.response = 200;
  }
  const gemini = fixtures[1];
  gemini.redirectFrom = 'https://aistudio.google.com/prompts/test';
  const redirected = store.createSession('Redirected Gemini URL', { provider: 'gemini' });
  redirected.deepseekUrl = gemini.redirectFrom;
  store.saveSession(redirected);
  assert.equal((await navigate({ id: redirected.id, provider: 'gemini' })).status, 'ready');
  await new GeminiDriver(gemini.page).sendMessage('Continue this conversation');
  assert.equal(gemini.page.url(), gemini.url);
  assert.equal(await gemini.page.locator('body').getAttribute('data-sent'), '/u/0/prompts/test');
  send('set_workspace', { path: dir });
  gemini.changeOnInput = true;
  send('send_prompt', { provider: 'gemini', sessionId: redirected.id, prompt: 'Stay in this chat', requestId: 'changed' });
  for (let i = 0; i < 200 && !events.some(e => e.event === 'task_stopped' && e.sessionId === redirected.id); i++) await delay(50);
  assert.ok(events.some(e => e.event === 'session_access' && e.requestId === 'changed' && e.status === 'temporary'));
  assert.equal(await gemini.page.locator('body').getAttribute('data-sent'), null);
  assert.equal(store.loadSession(redirected.id).messageCount, 0);
  gemini.changeOnInput = false;
  send('load_session', { sessionId: fixtures[0].id, navigationId: ++sequence });
  send('load_session', { sessionId: fixtures[1].id, navigationId: ++sequence });
  assert.equal((await navigate(fixtures[2])).sessionId, fixtures[2].id);
  assert.equal((await navigate(fixtures[2], 'new_chat')).status, 'ready');
  assert.equal(conversationPath('chatgpt', fixtures[2].page.url()), null);
  const legacy = store.createSession('Legacy');
  store.appendMessage(legacy.id, { text: 'Local legacy message' });
  assert.equal((await navigate({ id: legacy.id, provider: 'deepseek' })).status, 'missing');
  assert.equal(store.loadSession(legacy.id).messages.length, 1);
  assert.equal(fixtures[0].page.url(), fixtures[0].url);
  send('set_workspace', { path: dir });
  send('send_prompt', { provider: 'deepseek', sessionId: legacy.id, prompt: 'must stay local', requestId: 'unlinked' });
  for (let i = 0; i < 100 && !events.some(e => e.event === 'task_stopped' && e.sessionId === legacy.id); i++) await delay(50);
  assert.ok(events.some(e => e.event === 'session_access' && e.requestId === 'unlinked' && e.status === 'missing'));
  assert.equal(store.loadSession(legacy.id).messages.length, 1);
  const identity = require('node:crypto').createHash('sha256').update('original@example.test').digest('hex');
  const sameProfile = store.createSession('Account changed inside its profile', { provider: 'gemini', accountIdentity: identity });
  sameProfile.deepseekUrl = fixtures[1].url;
  store.saveSession(sameProfile);
  await fixtures[1].page.addInitScript(() => document.addEventListener('DOMContentLoaded', () => {
    const control = document.createElement('button');
    control.setAttribute('aria-label', 'Google Account: second@example.test');
    document.body.appendChild(control);
  }));
  assert.equal((await navigate({ id: sameProfile.id, provider: 'gemini' })).status, 'denied');
  const differentOwner = store.createSession('Original account', {
    provider: 'gemini', accountKey: JSON.stringify(['gemini', 'other-profile'])
  });
  differentOwner.deepseekUrl = fixtures[1].url;
  store.saveSession(differentOwner);
  assert.equal((await navigate({ id: differentOwner.id, provider: 'gemini' })).status, 'denied');
  send('set_workspace', { path: dir });
  send('send_prompt', { provider: 'gemini', sessionId: differentOwner.id, prompt: 'must stay local' });
  for (let i = 0; i < 100 && !events.some(e => e.event === 'task_stopped' && e.sessionId === differentOwner.id); i++) await delay(50);
  assert.ok(events.some(e => e.event === 'session_access' && e.runId && e.status === 'denied'));
  assert.equal(store.loadSession(differentOwner.id).messageCount, 0);
  assert.equal(store.getSessions().length, 8);

  await t.test('Z.ai keeps saved chats account-scoped and uses the reserved run through reconnect and Stop', async () => {
    const zai = fixtures[3];
    assert.equal(conversationPath('zai', zai.url), '/c/test');
    assert.equal(conversationPath('zai', 'https://other.example/c/test'), null);
    assert.equal(conversationPath('zai', 'https://chat.z.ai/c/test/elsewhere'), null);
    const waitForEvent = async predicate => {
      const deadline = Date.now() + 45000;
      while (Date.now() < deadline) {
        const event = events.find(predicate);
        if (event) return event;
        await delay(50);
      }
      assert.fail(`Timed out waiting for Z.ai engine event. Recent events: ${events.slice(-8).map(e => e.event).join(', ')}`);
    };
    zai.account = 'zai-second';
    assert.equal((await navigate(zai)).status, 'denied');
    send('send_prompt', { provider: 'zai', sessionId: zai.id, prompt: 'Stay local', requestId: 'zai-wrong-account' });
    const wrongAccount = await waitForEvent(e => e.event === 'task_stopped' && e.requestId === 'zai-wrong-account');
    assert.equal(wrongAccount.promptSent, false);
    assert.ok(events.some(e => e.event === 'session_access' && e.requestId === 'zai-wrong-account' && e.status === 'denied'));
    assert.equal(store.loadSession(zai.id).messageCount, 1);

    zai.account = 'zai-original';
    assert.equal((await navigate(zai)).status, 'ready');
    send('set_zai_thinking', { level: 'max' });
    await waitForEvent(e => e.event === 'zai_thinking_level' && e.level === 'max');
    send('send_prompt', { provider: 'zai', sessionId: zai.id, prompt: 'x'.repeat(150001), requestId: 'zai-limit' });
    const tooLong = await waitForEvent(e => e.event === 'task_stopped' && e.requestId === 'zai-limit');
    assert.match(tooLong.message, /150000-character limit/);
    send('send_prompt', {
      provider: 'zai', sessionId: zai.id, prompt: 'Check the runtime version', requestId: 'zai-run',
      attachments: Array.from({ length: 11 }, (_, i) => ({
        id: 'zai-file-' + i, name: 'fixture-' + i + '.txt', type: 'text/plain', size: 5, base64: 'aGVsbG8='
      }))
    });
    const proposal = await waitForEvent(e => e.event === 'command_proposed' && e.provider === 'zai');
    assert.equal(proposal.sessionId, zai.id);
    assert.equal(proposal.command, 'node -v');
    assert.equal(await zai.page.locator('.modelSelectorButton').textContent(), 'GLM-5.3-Flash Max');
    assert.equal((await zai.page.locator('#attached').textContent()).split(' ').length, 10);
    assert.equal(store.loadSession(zai.id).messages.at(-1).attachments.length, 10);
    send('approve_command', { runId: 'different-run' });
    send('send_prompt', { provider: 'zai', sessionId: zai.id, prompt: 'Second request', requestId: 'zai-busy' });
    const busy = await waitForEvent(e => e.event === 'run_busy' && e.requestId === 'zai-busy');
    assert.equal(busy.runId, proposal.runId);
    const reconnected = new WebSocket('ws://127.0.0.1:' + await read('.backend-port') + '?token=' + await read('.ws-token'));
    try {
      const [raw] = await once(reconnected, 'message');
      const restored = JSON.parse(raw);
      assert.equal(restored.run.runId, proposal.runId);
      assert.equal(restored.pendingCommand, 'node -v');
      reconnected.send(JSON.stringify({ action: 'stop_task', runId: proposal.runId }));
      const final = await waitForEvent(e => e.event === 'task_stopped' && e.requestId === 'zai-run');
      assert.equal(final.runId, proposal.runId);
      assert.equal(final.promptSent, true);
      assert.equal(events.filter(e => /^task_(finished|stopped)$/.test(e.event) && e.runId === proposal.runId).length, 1);
      assert.equal(events.some(e => e.event === 'command_result' && e.runId === proposal.runId), false);
    } finally { reconnected.terminate(); }
    assert.equal(store.loadSession(zai.id).deepseekUrl, zai.url);

    send('stage_attachments', { provider: 'zai', attachments: [{
      id: 'before-reset', name: 'before-reset.txt', type: 'text/plain', base64: 'Zml4dHVyZQ=='
    }] });
    await waitForEvent(e => e.event === 'terminal_log' && e.line.includes('Pre-uploaded to zai: before-reset.txt'));
    const staging = path.join(dir, 'attachments', '_staged', 'zai');
    const staged = await fs.readdir(staging);
    assert.equal(staged.length, 1);
    assert.equal(await zai.page.locator('#attached').textContent(), staged[0]);
    const reset = await navigate(zai, 'new_chat');
    const resetIndex = events.findIndex(e => e.event === 'chat_reset' && e.navigationId === reset.navigationId);
    assert.ok(resetIndex >= 0 && resetIndex < events.indexOf(reset));
    assert.equal(reset.status, 'ready');
    assert.equal((await fs.readdir(staging)).length, 0);
    assert.equal((await navigate(zai)).status, 'ready');
  });
  await t.test('built chat UI gates Send and restores the selected provider', async uiTest => {
    const dist = path.resolve(__dirname, '../dist');
    if (!await fs.stat(path.join(dist, 'index.html')).catch(() => null)) return uiTest.skip('Run npm run build first');
    const browser = await chromium.launch(options);
    uiTest.after(() => browser.close());
    const ui = await browser.newPage({ permissions: ['local-network-access'] });
    await ui.addInitScript(({ port, token, lastChat }) => {
      window.__TAURI_INTERNALS__ = { invoke: async command =>
        command.includes('backend_port') ? port : command === 'read_ws_token' ? token : null };
      localStorage.setItem('magnum_last_chat_deepseek', lastChat);
    }, { port: Number(await read('.backend-port')), token: await read('.ws-token'), lastChat: fixtures[0].id });
    await ui.route('http://localhost:1430/**', route => {
      const file = new URL(route.request().url()).pathname.slice(1) || 'index.html';
      return route.fulfill({ path: path.join(dist, file) });
    });
    fixtures[0].response = 404;
    await ui.goto('http://localhost:1430/');
    const saved = provider => ui.locator('aside .session-row').filter({ hasText: provider + ' history' });
    await ui.getByText('The provider reports that this conversation is missing.', { exact: false }).waitFor();
    await ui.locator('main').getByText('deepseek history', { exact: true }).first().waitFor();
    await ui.locator('main textarea').fill('keep this draft');
    assert.ok(await ui.getByRole('button', { name: 'Send', exact: true }).isDisabled());
    await ui.locator('main textarea').press('Enter');
    assert.equal(await ui.locator('main textarea').inputValue(), 'keep this draft');
    await ui.getByRole('button', { name: 'Switch Account', exact: true }).click();
    fixtures[0].response = 200;
    await ui.getByRole('button', { name: 'Check Again' }).click();
    await ui.waitForFunction(() => !document.querySelector('[aria-label="Send"]').disabled);
    await saved('gemini').click();
    await ui.locator('main [title="Select provider or show browser"]').hover();
    await ui.getByRole('button', { name: 'DeepSeek', exact: true }).click();
    await ui.locator('main textarea').fill('restored');
    await ui.waitForFunction(() => !document.querySelector('[aria-label="Send"]').disabled);
    assert.ok(await ui.locator('main').getByText('deepseek history', { exact: true }).count());
    await ui.locator('aside').getByRole('button', { name: 'New Chat' }).click();
    await ui.getByTitle('AI model & connection').waitFor();
    assert.match(await ui.getByTitle('AI model & connection').textContent(), /DeepSeek/);
    await ui.getByTitle('AI model & connection').click();
    await ui.locator('.provider-menu').getByText('Z.ai', { exact: true }).click();
    await ui.waitForFunction(() => document.querySelector('main textarea')?.maxLength === 150000);
    await ui.evaluate(id => {
      localStorage.setItem('magnum_default_provider', 'zai');
      localStorage.setItem('magnum_last_chat_zai', id);
      localStorage.setItem('magnum_zai_thinking', 'max');
    }, fixtures[3].id);
    await ui.reload();
    await ui.locator('main').getByText('zai history', { exact: true }).first().waitFor();
    assert.equal(await ui.locator('main textarea').getAttribute('maxlength'), '150000');
    await ui.getByTitle(/^Z\.ai Effort Level: max/).waitFor();
  });

  const zai = fixtures[3];
  async function waitForZaiEvent(predicate) {
    const deadline = Date.now() + 45000;
    while (Date.now() < deadline) {
      const event = events.find(predicate);
      if (event) return event;
      await delay(50);
    }
    assert.fail('Timed out waiting for first-turn Z.ai engine event');
  }

  async function openZaiFirstTurnFixture(options) {
    zai.firstTurn = options;
    assert.equal((await navigate(zai, 'new_chat')).status, 'ready');
    await zai.page.reload();
  }

  async function startZaiFirstTurn(requestId, fixtureOptions = {}) {
    await openZaiFirstTurnFixture({ id: requestId, ...fixtureOptions });
    send('set_zai_thinking', { level: 'high' });
    send('send_prompt', { provider: 'zai', sessionId: null, prompt: 'Say hello', requestId });
    const run = await waitForZaiEvent(e => e.event === 'run_started' && e.requestId === requestId);
    await zai.page.waitForFunction(id => document.body.dataset.created === id, requestId);
    return run;
  }

  const isTerminal = e => e.event === 'task_finished' || e.event === 'task_stopped';
  const terminalFor = run => waitForZaiEvent(e => e.runId === run.runId && isTerminal(e));
  const assertSingleTerminal = run => {
    assert.equal(events.filter(e => e.runId === run.runId && isTerminal(e)).length, 1);
  };

  await t.test('Z.ai first-turn ownership rejects an unrelated route after send acknowledgement', async () => {
    const unrelated = await startZaiFirstTurn('zai-unrelated', { decoy: true });
    const acknowledged = await waitForZaiEvent(e => e.runId === unrelated.runId && e.event === 'sessions_list'
      && e.sessions.some(session => session.id === e.sessionId && session.messageCount === 1));
    const localId = acknowledged.sessionId;
    assert.equal(zai.page.url(), 'https://chat.z.ai/');
    assert.equal(store.loadSession(localId).messages[0].text, 'Say hello');
    await zai.page.goto('https://chat.z.ai/c/unrelated');
    const stopped = await terminalFor(unrelated);
    assert.equal(stopped.event, 'task_stopped');
    assert.equal(stopped.promptSent, true);
    assert.equal(store.loadSession(localId).deepseekUrl, undefined);
    assert.deepEqual(store.loadSession(localId).messages.map(message => message.text), ['Say hello']);
    assert.equal(events.some(e => e.runId === unrelated.runId && e.event === 'agent_streaming'), false);
    assertSingleTerminal(unrelated);

    const owned = await startZaiFirstTurn('zai-owned', { immediateRoute: true });
    await zai.page.evaluate(() => window.completeTurn());
    const finished = await terminalFor(owned);
    assert.equal(finished.event, 'task_finished');
    assert.equal(finished.promptSent, true);
    const saved = store.loadSession(finished.sessionId);
    assert.equal(saved.deepseekUrl, 'https://chat.z.ai/c/zai-owned');
    assert.equal(saved.messages.at(-1).text, 'Owned first reply');
    assertSingleTerminal(owned);
    zai.firstTurn = null;
  });

  await t.test('Z.ai first-turn Stop confirms only cancellation of the owned provider generation', async () => {
    const owned = await startZaiFirstTurn('zai-owned-stop', { immediateRoute: true });
    assert.equal(zai.page.url(), 'https://chat.z.ai/c/zai-owned-stop');
    assert.equal(events.some(e => e.runId === owned.runId && e.event === 'sessions_list'
      && e.sessions.some(session => session.id === e.sessionId && session.messageCount > 0)), false);
    send('stop_task', { runId: owned.runId });
    send('stop_task', { runId: owned.runId });
    await zai.page.waitForFunction(() => document.body.dataset.stopClicks === '1', null, { timeout: 5000 });
    await delay(1400); // Keep the provider running beyond the send acknowledgement window.
    assert.equal(events.some(e => e.runId === owned.runId && isTerminal(e)), false);
    await zai.page.evaluate(() => window.confirmStop());
    const stopped = await terminalFor(owned);
    assert.equal(stopped.event, 'task_stopped');
    assert.equal(await zai.page.getByRole('button', { name: 'Stop' }).isVisible(), false);
    assert.match(stopped.message, /Task stopped by user/);
    assert.equal(await zai.page.locator('body').getAttribute('data-stop-clicks'), '1');
    assertSingleTerminal(owned);

    const unrelated = await startZaiFirstTurn('zai-unrelated-stop');
    await zai.page.goto('https://chat.z.ai/c/unrelated');
    await zai.page.evaluate(() => window.showStop());
    send('stop_task', { runId: unrelated.runId });
    const unconfirmed = await terminalFor(unrelated);
    assert.equal(unconfirmed.event, 'task_stopped');
    assert.match(unconfirmed.message, /could not confirm.*Z\.ai/i);
    assert.equal(await zai.page.locator('body').getAttribute('data-stop-clicks'), null);
    assert.equal(await zai.page.getByRole('button', { name: 'Stop' }).isVisible(), true);
    assert.equal(store.loadSession(unconfirmed.sessionId).deepseekUrl, undefined);
    assertSingleTerminal(unrelated);

    const leftAfterClick = await startZaiFirstTurn('zai-left-after-stop', { immediateRoute: true });
    send('stop_task', { runId: leftAfterClick.runId });
    await zai.page.waitForFunction(() => document.body.dataset.stopClicks === '1');
    await zai.page.goto('https://chat.z.ai/c/unrelated');
    await zai.page.evaluate(() => window.showStop());
    const left = await terminalFor(leftAfterClick);
    assert.match(left.message, /could not confirm.*Z\.ai/i);
    assert.equal(await zai.page.locator('body').getAttribute('data-stop-clicks'), null);
    assert.equal(await zai.page.getByRole('button', { name: 'Stop' }).isVisible(), true);
    assertSingleTerminal(leftAfterClick);

    zai.firstTurn = null;
  });

  await t.test('Z.ai Stop stays unconfirmed across a transient disappearance', async () => {
    const stuck = await startZaiFirstTurn('zai-stuck-stop', { immediateRoute: true, transientStop: true });
    await waitForZaiEvent(e => e.runId === stuck.runId && e.event === 'agent_streaming');
    send('stop_task', { runId: stuck.runId });
    const stop = zai.page.getByRole('button', { name: 'Stop' });
    await zai.page.waitForFunction(() => document.body.dataset.stopClicks === '1');
    assert.equal(await stop.isVisible(), false);
    assert.equal(await zai.page.locator('#chat-input').isEnabled(), true);
    send('stop_task', { runId: stuck.runId });
    await stop.waitFor({ state: 'visible' });
    assert.equal(await zai.page.locator('.chat-assistant').textContent(), 'Still streaming after Stop');
    assert.equal(events.some(e => e.runId === stuck.runId && isTerminal(e)), false);
    const stillRunning = await terminalFor(stuck);
    assert.equal(stillRunning.event, 'task_stopped');
    assert.match(stillRunning.message, /could not confirm.*Z\.ai/i);
    const errors = events.filter(e => e.runId === stuck.runId && e.event === 'error');
    assert.equal(errors.length, 1);
    assert.equal(errors[0].sessionId, stillRunning.sessionId);
    assert.equal(errors[0].requestId, stuck.requestId);
    assert.equal(errors[0].message, stillRunning.message);
    assert.equal(store.listRuns(stillRunning.sessionId, 'zai', 0).runs[0].outcome, 'interrupted');
    assert.equal(await zai.page.locator('body').getAttribute('data-stop-clicks'), '1');
    assert.equal(await zai.page.getByRole('button', { name: 'Stop' }).isVisible(), true);
    await zai.page.evaluate(() => window.completeTurn());
    assert.equal((await navigate(zai, 'new_chat')).status, 'ready');
    assert.equal(store.loadSession(stillRunning.sessionId).messages.some(message => message.text === 'Owned first reply'), false);
    zai.firstTurn = null;
    assertSingleTerminal(stuck);
  });

  await t.test('Z.ai requires the matching first-user ID even on the create response route', async () => {
    try {
      const wrong = await startZaiFirstTurn('zai-wrong-user', { immediateRoute: true, wrongUser: true });
      assert.equal(zai.page.url(), 'https://chat.z.ai/c/zai-wrong-user');
      assert.equal(await zai.page.locator('.user-message').getAttribute('id'), 'message-wrong-user');
      await zai.page.evaluate(() => window.completeTurn('Reply belonging to the wrong user ID'));
      const stopped = await terminalFor(wrong);
      assert.equal(stopped.event, 'task_stopped');
      assert.equal(store.loadSession(stopped.sessionId).deepseekUrl, undefined);
      assert.equal(stopped.promptSent, false);
      assert.deepEqual(store.loadSession(stopped.sessionId).messages, []);
      assert.equal(events.some(e => e.runId === wrong.runId && e.event === 'agent_streaming'), false);
      assertSingleTerminal(wrong);

      const wrongStop = await startZaiFirstTurn('zai-wrong-user-stop', { wrongUser: true });
      await waitForZaiEvent(e => e.runId === wrongStop.runId && e.event === 'sessions_list'
        && e.sessions.some(session => session.id === e.sessionId && session.messageCount === 1));
      await zai.page.evaluate(() => {
        history.replaceState(null, '', '/c/zai-wrong-user-stop');
        window.showStop();
      });
      send('stop_task', { runId: wrongStop.runId });
      const unconfirmed = await terminalFor(wrongStop);
      assert.match(unconfirmed.message, /could not confirm.*Z\.ai/i);
      assert.equal(await zai.page.locator('body').getAttribute('data-stop-clicks'), null);
      assert.equal(await zai.page.getByRole('button', { name: 'Stop' }).isVisible(), true);
      assert.equal(store.loadSession(unconfirmed.sessionId).deepseekUrl, undefined);
      assert.deepEqual(store.loadSession(unconfirmed.sessionId).messages.map(message => message.text), ['Say hello']);
      assertSingleTerminal(wrongStop);
    } finally { zai.firstTurn = null; }
  });

  await t.test('Z.ai scopes follow-up acknowledgement to each submission on a reused driver', async () => {
    const driver = new ZaiDriver(zai.page);
    const prompt = 'Repeat this prompt';
    try {
      await openZaiFirstTurnFixture({ id: 'direct-follow-up', immediateRoute: true });
      await driver.sendMessage(prompt);
      assert.equal(await zai.page.locator('body').getAttribute('data-created'), 'direct-follow-up');
      await zai.page.evaluate(() => window.completeTurn());
      assert.match(await driver.waitForCompletion(), /Owned first reply/);
      await zai.page.evaluate(() => { window.ignoreSend = true; });
      await assert.rejects(driver.sendMessage(prompt), /Could not send message/);
      assert.equal(await zai.page.locator('#chat-input').inputValue(), prompt);
      const streamed = [];
      await assert.rejects(driver.waitForCompletion(progress => streamed.push(progress)), /Could not send message/);
      assert.deepEqual(streamed, []);
      assert.equal(await zai.page.locator('.chat-assistant').count(), 1);
      const previousClicks = Number(await zai.page.locator('body').getAttribute('data-send-clicks'));
      await zai.page.evaluate(() => { window.ignoreSend = false; });
      await driver.sendMessage(prompt);
      assert.match(await driver.waitForCompletion(), /Owned follow-up reply/);
      assert.equal(await zai.page.locator('.chat-assistant').count(), 2);
      assert.equal(Number(await zai.page.locator('body').getAttribute('data-send-clicks')), previousClicks + 1);
    } finally {
      driver.dispose();
      zai.firstTurn = null;
    }
  });

  await t.test('Z.ai server rejects an ignored follow-up without writing old or duplicate history', async () => {
    const first = await startZaiFirstTurn('zai-server-follow-up', { immediateRoute: true });
    try {
      await zai.page.evaluate(() => window.completeTurn());
      const finished = await terminalFor(first);
      assert.equal(finished.event, 'task_finished');
      const sessionId = finished.sessionId;
      const previous = store.loadSession(sessionId).messages;
      zai.firstTurn.ignoreFollowUp = true;
      const followUp = requestId => send('send_prompt', { provider: 'zai', sessionId, prompt: 'Say hello', requestId });
      followUp('zai-ignored-follow-up');
      const ignoredRun = await waitForZaiEvent(e => e.event === 'run_started' && e.requestId === 'zai-ignored-follow-up');
      const ignored = await waitForZaiEvent(e => e.runId === ignoredRun.runId && (isTerminal(e) ||
        (e.event === 'sessions_list' && e.sessions.some(session => session.id === sessionId && session.messageCount > previous.length))));
      assert.deepEqual(store.loadSession(sessionId).messages, previous);
      assert.equal(ignored.event, 'task_stopped');
      assert.equal(ignored.promptSent, false);
      assert.match(ignored.message, /Could not send message/);
      assert.match(await zai.page.locator('#chat-input').inputValue(), /Say hello/);
      assert.equal(events.some(e => e.runId === ignored.runId && e.event === 'agent_streaming'), false);
      assertSingleTerminal(ignored);

      assert.ok(Number(await zai.page.locator('body').getAttribute('data-send-clicks')) > 0);
      zai.firstTurn.ignoreFollowUp = false;
      followUp('zai-accepted-follow-up');
      const accepted = await waitForZaiEvent(e => isTerminal(e) && e.requestId === 'zai-accepted-follow-up');
      assert.equal(accepted.event, 'task_finished');
      assert.equal(accepted.promptSent, true);
      assert.equal(await zai.page.locator('body').getAttribute('data-send-clicks'), '1');
      const messages = store.loadSession(sessionId).messages;
      assert.deepEqual(messages.slice(0, previous.length), previous);
      assert.deepEqual(messages.slice(previous.length).map(message => message.text), ['Say hello', 'Owned follow-up reply']);
      assertSingleTerminal(accepted);
    } finally { zai.firstTurn = null; }
  });
});

test('DeepSeek waits for verification on the first submit before confirming the send', { skip: !linux }, async t => {
  const browser = await chromium.launch(options);
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.route('https://chat.deepseek.com/', route => route.fulfill({
    contentType: 'text/html',
    body: `
      <textarea id="chat-input"></textarea>
      <button class="ds-button--primary ds-button--circle">Send</button>
      <div id="cf-overlay" hidden><button>Verify fixture</button></div>
      <script>
        const input = document.querySelector('textarea');
        const overlay = document.querySelector('#cf-overlay');
        let verified = false;
        overlay.querySelector('button').onclick = () => {
          verified = true;
          overlay.hidden = true;
        };
        document.querySelector('button').onclick = () => {
          if (!verified) { overlay.hidden = false; return; }
          document.body.dataset.sent = input.value;
          input.value = '';
        };
      </script>`
  }));
  await page.goto('https://chat.deepseek.com/');
  const driver = new DeepSeekDriver(page);
  const verificationEvents = [];
  const sending = driver.sendMessage('first line\nsecond line', {
    onCaptcha: ({ active }) => verificationEvents.push(active)
  });
  // Always observe the send promise, including when an assertion fails first.
  sending.catch(() => {});
  await page.getByRole('button', { name: 'Verify fixture' }).waitFor({ timeout: 10000 });
  for (let i = 0; i < 100 && verificationEvents.length === 0; i++) await delay(20);
  assert.deepEqual(verificationEvents, [true]);
  assert.equal(await page.locator('body').getAttribute('data-sent'), null);
  await page.getByRole('button', { name: 'Verify fixture' }).click();
  await sending;
  assert.deepEqual(verificationEvents, [true, false]);
  assert.equal(await page.locator('body').getAttribute('data-sent'), 'first line\nsecond line');
});

test('ordinary Chrome or Chromium stays open during stale-endpoint fallback and locked-profile recovery', { skip: !linux }, async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'magnum-profile-'));
  const ordinary = path.join(dir, 'ordinary'), managed = path.join(dir, 'managed');
  const executable = await fs.access('/opt/google/chrome/chrome').then(() => '/opt/google/chrome/chrome', () => options.executablePath);
  const child = spawn(executable, ['--headless', '--no-sandbox', '--user-data-dir=' + ordinary, 'data:text/html,ordinary'], { stdio: 'ignore' });
  const exit = once(child, 'exit');
  let context;
  t.after(async () => {
    if (context) await releaseProviderContext(context);
    child.kill(); await exit;
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
  });
  for (let i = 0; i < 100 && !await fs.lstat(path.join(ordinary, 'SingletonLock')).catch(() => null); i++) await delay(50);
  await assert.rejects(launchStealthContext(ordinary), /profile is in use.*Reconnect/);
  await fs.mkdir(managed);
  await fs.writeFile(path.join(managed, 'DevToolsActivePort'), '1\n/devtools/browser/deadbeef');
  context = await launchStealthContext(managed);
  const page = context.pages()[0];
  await page.goto('data:text/html,recovered');
  assert.equal(await page.locator('body').textContent(), 'recovered');
  assert.equal(child.exitCode, null);
});
