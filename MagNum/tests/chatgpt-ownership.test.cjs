const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const { setTimeout: delay } = require('node:timers/promises');
const test = require('node:test');
const backend = path.resolve(__dirname, '../src-tauri/resources/backend');
const { chromium } = require(path.join(backend, 'node_modules/playwright'));
const WebSocket = require(path.join(backend, 'node_modules/ws'));
const origin = 'https://chatgpt.com';
const skip = process.platform !== 'linux' || !process.env.DISPLAY;

function serializeFixturePrompt(text, differentDestination) {
  const url = 'https://fixture.test/doc';
  const destination = differentDestination ? 'https://fixture.test/other' : url;
  return text.replace(/[\\`*#_<>()[\]]/g, ch => '\\' + ch)
    .replace(/ {2,}/g, spaces => '&#x20;'.repeat(spaces.length))
    .replaceAll(url, '[' + url + '](' + destination + ')');
}

test('ChatGPT binds each Send to its own rendered message and saved backend session', { skip }, async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'magnum-chatgpt-ownership-'));
  const workspace = path.join(dir, 'workspace');
  await fs.mkdir(workspace);
  process.env.MAGNUM_DATA_DIR = dir;
  const store = require(path.join(backend, 'session-store'));
  const context = await chromium.launchPersistentContext(path.join(dir, 'chatgpt-profile'), {
    executablePath: '/usr/bin/chromium', headless: true, args: ['--remote-debugging-port=0']
  });
  const [page] = context.pages();
  let server, socket;
  t.after(async () => {
    socket?.terminate();
    if (server && server.exitCode === null && server.signalCode === null) {
      const exited = once(server, 'exit');
      server.kill();
      await exited;
    }
    await context.close();
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
  });

  const chats = new Map();
  const requests = [];
  let account = 'original-account';
  let mode = 'create';
  let nextChat = 0;
  await context.route('https://**/*', route => {
    const pathname = new URL(route.request().url()).pathname;
    if (pathname === '/api/auth/session') return route.fulfill({ json: { user: { id: account } } });
    if (pathname === '/backend-api/conversation' || pathname === '/backend-api/f/conversation') {
      const { messages: [message], conversation_id: id } = route.request().postDataJSON();
      const text = message.content.parts[0];
      requests.push({ id, text, messageId: message.id });
      const first = chats.get('chat-1');
      if (mode === 'replay') return route.fulfill({ json: { id: 'chat-1', turns: first } });
      if (mode === 'partial') {
        return route.fulfill({ json: { id: 'unrelated', turns: [{
          id: 'old-unrelated', text: 'Previous transcript containing: ' + text, reply: 'Unrelated saved reply'
        }] } });
      }
      if (mode === 'wire-mismatch' || mode === 'markdown-mismatched-link') {
        return route.fulfill({ json: { id: 'wire-mismatch', turns: [{
          id: message.id, text, reply: 'Reply to a different request body'
        }] } });
      }
      if (mode === 'ambiguous') {
        return route.fulfill({ json: { id: 'ambiguous', turns: [{
          id: message.id + ' other-message', text, reply: 'Ambiguous reply'
        }] } });
      }
      const conversation = id || 'chat-' + ++nextChat;
      const turns = chats.get(conversation) || [];
      const reply = id ? 'Verified follow-up' : 'Reply from ' + conversation;
      turns.push({ id: message.id, text, reply });
      chats.set(conversation, turns);
      return route.fulfill({ json: { id: conversation, turns } });
    }
    const turns = chats.get(pathname.split('/')[2]) || [];
    return route.fulfill({ contentType: 'text/html', body: `
      <div id="turns"></div>
      <form data-chatgpt-composer><textarea id="prompt-textarea"></textarea>
        <button type="submit" aria-label="Send">Send</button>
      </form>
      <script>
        const textarea = document.querySelector('textarea');
        const container = document.querySelector('#turns');
        function render(turns) {
          container.replaceChildren();
          for (const turn of turns) {
            const user = document.createElement('div');
            user.dataset.chatgptSearchUnitKey = 'fixture:0:user';
            user.dataset.chatgptSearchMessageIds = turn.id;
            const bubble = document.createElement('div');
            bubble.dataset.userMessageBubble = 'true';
            bubble.textContent = turn.text;
            user.append(bubble);
            container.append(user);
            const assistant = document.createElement('div');
            assistant.dataset.turnKey = turn.id;
            assistant.innerHTML = '<div data-response-body></div><button aria-label="Good response">Good</button>';
            const body = assistant.firstChild;
            body.dataset.responseBody = 'answer-' + turn.id;
            body.textContent = JSON.stringify({ action: 'finish', params: { summary: turn.reply } });
            container.append(assistant);
          }
        }
        render(${JSON.stringify(turns).replaceAll('<', '\\u003c')});
        document.querySelector('form').onsubmit = async event => {
          event.preventDefault();
          const text = textarea.value;
          const conversationId = location.pathname.split('/')[2];
          textarea.value = '';
          const mode = ${JSON.stringify(mode)};
          const markdown = mode === 'markdown' || mode === 'markdown-mismatched-link';
          const serialize = ${serializeFixturePrompt.toString()};
          const outbound = markdown ? serialize(text, mode === 'markdown-mismatched-link')
            : mode === 'wire-mismatch' ? text + ' added by the fixture' : text;
          const metadata = markdown ? { serialization_metadata: { render_format: 'markdown' } } : undefined;
          const response = await fetch(conversationId ? '/backend-api/f/conversation' : '/backend-api/conversation', {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ action: 'next', conversation_id: conversationId, messages: [{
              id: crypto.randomUUID(), author: { role: 'user' }, content: { parts: [outbound] }, metadata
            }] })
          });
          const result = await response.json();
          history.pushState(null, '', '/c/' + result.id);
          render(result.turns);
        };
      </script>
    ` });
  });
  await page.goto(origin + '/');
  server = spawn(process.execPath, ['server.js'], {
    cwd: backend, env: { ...process.env, MAGNUM_BACKEND_PORT: '0' }, stdio: 'ignore'
  });
  let port, token;
  for (let i = 0; i < 300; i++) {
    [port, token] = await Promise.all(['.backend-port', '.ws-token'].map(file => fs.readFile(path.join(dir, file), 'utf8').catch(() => null)));
    if (port && token) break;
    await delay(50);
  }
  assert.ok(port && token);
  socket = new WebSocket(`ws://127.0.0.1:${port}/?token=${token}`);
  const events = [];
  socket.on('message', raw => events.push(JSON.parse(raw)));
  await once(socket, 'open');

  const send = (action, data) => socket.send(JSON.stringify({ action, provider: 'chatgpt', ...data }));
  const until = async predicate => {
    const deadline = Date.now() + 45000;
    while (Date.now() < deadline) {
      const found = events.find(predicate);
      if (found) return found;
      await delay(50);
    }
    assert.fail('Timed out waiting for ChatGPT fixture: ' + events.slice(-8).map(event => event.event).join(', '));
  };
  let navigationId = 0;
  async function navigate(sessionId) {
    const id = ++navigationId;
    send(sessionId ? 'load_session' : 'new_chat', { sessionId, navigationId: id });
    return until(event => event.event === 'session_access' && event.navigationId === id);
  }
  async function run(requestId, sessionId = null, prompt = 'Say hello') {
    const before = requests.length;
    send('send_prompt', { requestId, sessionId, prompt });
    const terminal = await until(event => event.requestId === requestId && ['task_finished', 'task_stopped'].includes(event.event));
    assert.equal(requests.length, before + 1);
    return terminal;
  }
  function assertSingleTerminal(run) {
    assert.equal(events.filter(event => event.runId === run.runId && ['task_finished', 'task_stopped'].includes(event.event)).length, 1);
  }
  function assertSuccess(run, id, reply) {
    assert.equal(run.event, 'task_finished');
    assert.equal(run.promptSent, true);
    const saved = store.loadSession(run.sessionId);
    assert.equal(saved.deepseekUrl, origin + '/c/' + id);
    assert.equal(saved.messages.at(-1).text, reply);
    assertSingleTerminal(run);
  }

  send('set_workspace', { path: workspace });
  await until(event => event.event === 'workspace_loaded' && event.path === workspace);
  assert.equal((await navigate(null)).status, 'ready');
  const first = await run('first');
  assertSuccess(first, 'chat-1', 'Reply from chat-1');

  for (const [variant, route, name] of [
    ['replay', 'chat-1', 'identical prompt on an earlier route'],
    ['partial', 'unrelated', 'prompt substring on an unrelated route'],
    ['ambiguous', 'ambiguous', 'multiple IDs on the rendered user turn']
  ]) {
    await t.test(name, async () => {
      mode = variant;
      assert.equal((await navigate(null)).status, 'ready');
      const terminal = await run(variant);
      assert.equal(page.url(), origin + '/c/' + route);
      const saved = store.loadSession(terminal.sessionId);
      assert.equal(saved.deepseekUrl, undefined);
      assert.deepEqual(saved.messages, []);
      assert.notEqual(terminal.sessionId, first.sessionId);
      assert.equal(terminal.event, 'task_stopped');
      assert.equal(terminal.promptSent, false);
      assert.equal(events.filter(event => event.runId === terminal.runId && event.event === 'error').length, 1);
      assertSingleTerminal(terminal);
    });
  }

  mode = 'create';
  assert.equal((await navigate(null)).status, 'ready');
  const second = await run('second');
  assertSuccess(second, 'chat-2', 'Reply from chat-2');
  assert.notEqual(first.sessionId, second.sessionId);
  assert.ok(requests.slice(0, 5).every(request => request.text === requests[0].text));
  assert.equal(new Set(requests.slice(0, 5).map(request => request.messageId)).size, 5);

  account = 'different-account';
  assert.equal((await navigate(second.sessionId)).status, 'denied');
  account = 'original-account';
  assert.equal((await navigate(second.sessionId)).status, 'ready');
  const followUp = await run('restored-follow-up', second.sessionId, 'Continue this conversation');
  assertSuccess(followUp, 'chat-2', 'Verified follow-up');
  assert.equal(requests.at(-1).id, 'chat-2');
  assert.deepEqual(store.loadSession(second.sessionId).messages.map(message => message.text), [
    'Say hello', 'Reply from chat-2', 'Continue this conversation', 'Verified follow-up'
  ]);
  assert.deepEqual(store.loadSession(first.sessionId).messages.map(message => message.text), ['Say hello', 'Reply from chat-1']);

  const markdownPrompt = 'Use *literal text*, keep    these spaces and visit https://fixture.test/doc.';
  await t.test('the marked Markdown serialization matches its full plain-text prompt', async () => {
    mode = 'markdown';
    assert.equal((await navigate(null)).status, 'ready');
    const terminal = await run('markdown', null, markdownPrompt);
    assertSuccess(terminal, 'chat-3', 'Reply from chat-3');
    const request = requests.at(-1).text;
    assert.ok(request.includes('&#x20;') && request.includes('[https://fixture.test/doc](https://fixture.test/doc)'));
  });

  await t.test('a different Markdown link destination is rejected even when its label matches', async () => {
    mode = 'markdown-mismatched-link';
    assert.equal((await navigate(null)).status, 'ready');
    const terminal = await run('markdown-mismatched-link', null, markdownPrompt);
    assert.equal(terminal.event, 'task_stopped');
    assert.equal(terminal.promptSent, false);
    assert.deepEqual(store.loadSession(terminal.sessionId).messages, []);
    assertSingleTerminal(terminal);
  });

  await t.test('a matching rendered ID cannot override different text in the POST', async () => {
    mode = 'wire-mismatch';
    assert.equal((await navigate(null)).status, 'ready');
    const terminal = await run('wire-mismatch');
    assert.equal(page.url(), origin + '/c/wire-mismatch');
    assert.equal(terminal.event, 'task_stopped');
    assert.equal(terminal.promptSent, false);
    assert.deepEqual(store.loadSession(terminal.sessionId).messages, []);
    const error = events.find(event => event.runId === terminal.runId && event.event === 'error');
    assert.match(error.message, /\[CHATGPT_REQUEST_NOT_MATCHED\] \(prompt mismatch, expected \d+, request \d+\)/);
    assert.doesNotMatch(error.message, /added by the fixture|Say hello/);
    assertSingleTerminal(terminal);
  });
});
