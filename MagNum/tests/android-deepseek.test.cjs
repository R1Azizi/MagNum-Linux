const assert = require('node:assert/strict');
const { readFile } = require('node:fs/promises');
const { join } = require('node:path');
const test = require('node:test');
const installAndroidHistory = require('./android-history-fixture.cjs');
const { chromium } = require('../src-tauri/resources/backend/node_modules/playwright');

const providerIdentity = { viewId: 'view', documentId: 'document' };
const providerState = (state, path, request = {}, fields = {}) => ({
  state, path, ...providerIdentity, turnId: request.turnId,
  routeId: request.path === '/' && path !== '/' ? '1' : request.routeId || '0',
  observed: ['clicked', 'reply', 'verified', 'idle'].includes(state),
  adopted: request.path === '/' && path !== '/', ...fields
});

function journalFixture() {
  const records = new Map();
  return request => {
    const record = records.get(request.runId);
    if (request.action === 'list') {
      const keys = [...records.keys()].sort().filter(key => key > (request.after || ''));
      return { records: keys.length ? [records.get(keys[0])] : [], next: keys.length > 1 ? keys[0] : undefined };
    }
    assert.equal(record?.revision || 0, request.previousRevision);
    if (request.action === 'put') records.set(request.runId, structuredClone(request.record));
    else if (request.action === 'remove') records.delete(request.runId);
    else assert.fail(request.action);
    return {};
  };
}

test('Android DeepSeek driver requires sign-in and sets DeepThink and reads only the new reply', async t => {
  const browser = await chromium.launch({
    executablePath: process.env.CHROMIUM_PATH || '/usr/bin/chromium',
    headless: true
  });
  t.after(() => browser.close());

  const provider = await browser.newPage();
  await provider.route('https://chat.deepseek.com/**', route => route.fulfill({
    contentType: 'text/html',
    body: `<!doctype html>
      <main>
        <div class="ds-user-message">Previous question</div>
        <div class="ds-markdown">Previous answer</div>
      </main>
      <div>
        <textarea id="chat-input"></textarea>
        <div role="button" class="ds-toggle-button">DeepThink (R1)</div>
        <button disabled class="ds-button--primary ds-button--circle">Send</button>
      </div>
      <script>
        const input = document.querySelector('textarea');
        const send = document.querySelector('button');
        window.clicks = 0;
        document.querySelector('.ds-toggle-button').onclick = event => {
          event.currentTarget.classList.toggle('ds-toggle-button--selected');
        };
        input.oninput = () => { send.disabled = !input.value.trim(); };
        send.onclick = () => {
          window.clicks++;
          const message = document.createElement('div');
          message.className = 'ds-user-message';
          message.textContent = input.value;
          document.querySelector('main').append(message);
          input.value = '';
          send.disabled = true;
        };
      </script>`
  }));
  await provider.goto('https://chat.deepseek.com/a/chat/s/example');
  const source = await readFile(join(__dirname, '../src-tauri/android-provider/android/src/main/assets/magnum-deepseek.js'), 'utf8');
  const call = (operation, args = {}) => provider.evaluate(`(${source})(${JSON.stringify(operation)}, ${JSON.stringify(args)})`);

  const signedOut = await call('status');
  assert.equal(signedOut.state, 'sign_in');
  assert.equal((await call('fill', { ...signedOut, prompt: 'hello', deadline: Date.now() + 10_000 })).state, 'sign_in');
  assert.equal(await provider.locator('textarea').inputValue(), '');

  await provider.evaluate(() => localStorage.setItem('userToken', 'fixture'));
  const status = await call('status');
  assert.equal(status.state, 'ready');
  const binding = { documentId: status.documentId, routeId: status.routeId, path: status.path,
    ownerId: 'owner', runId: 'run', turnId: 'first', deadline: Date.now() + 30_000 };
  assert.equal((await call('fill', { ...binding, prompt: 'hello', path: '/' })).state, 'superseded');
  const fill = { ...binding, prompt: 'hello', deepThink: true };
  assert.equal((await call('fill', fill)).state, 'checking_thinking');
  assert.equal(await provider.locator('textarea').inputValue(), '');
  assert.equal((await call('fill', { ...fill, confirmThinking: true })).state, 'filled');
  assert.equal(await provider.locator('.ds-toggle-button--selected').count(), 1);
  assert.equal((await call('submit', binding)).state, 'clicked');
  assert.equal((await call('submit', binding)).state, 'superseded');
  assert.equal(await provider.evaluate(() => window.clicks), 1);
  assert.equal((await call('poll', binding)).state, 'waiting');

  await provider.locator('main').evaluate(el => {
    const reply = document.createElement('div');
    reply.className = 'ds-markdown';
    reply.textContent = 'Hello from the new turn';
    el.append(reply);
    const stop = document.querySelector('button');
    stop.disabled = false;
    stop.setAttribute('aria-label', 'Stop generating');
  });
  const reply = await call('poll', binding);
  assert.equal(reply.state, 'reply');
  assert.equal(reply.text, 'Hello from the new turn');
  assert.equal(reply.busy, true);
  assert.equal(reply.observed, true);
  await provider.locator('button').evaluate(el => { el.disabled = true; });
  assert.equal((await call('poll', binding)).busy, false);
  const second = { ...fill, turnId: 'second', previousTurnId: 'first', deepThink: false };
  assert.equal((await call('fill', second)).state, 'checking_thinking');
  assert.equal((await call('fill', { ...second, confirmThinking: true })).state, 'filled');
  assert.equal(await provider.locator('.ds-toggle-button--selected').count(), 0);
  assert.equal((await call('submit', binding)).state, 'superseded');

});

test('Android chat restores sign-in flow and keeps a reviewed agent run in its original workspace', async () => {
  const saved = new Map();
  const path = '/a/chat/s/fixture-session';
  const operations = [];
  let location = '/';
  let signedIn = false;
  const project = 'content://com.android.externalstorage.documents/tree/primary%3AProjects%2Fproject';
  const other = 'content://com.android.externalstorage.documents/tree/primary%3AProjects%2Fother';
  const tools = [
    { action: 'read_files', description: 'Read files.', args: '{"files":["src/math.lua"]}' },
    { action: 'patch_file', description: 'Patch files.', args: '{"patches":[]}' },
    { action: 'execute_command', description: 'Run Lua.', args: '{"command":"lua tests/test.lua"}' },
  ];
  let agentTurn = -1;
  let nativeRun, nativeOwner;
  const journal = journalFixture();
  let picked = project;
  const folders = new Map([[project, 'project'], [other, 'other']]);
  const granted = new Set();
  const seenTools = [];

  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: {
      getItem: key => saved.get(key) ?? null,
      setItem: (key, value) => saved.set(key, value),
      removeItem: key => saved.delete(key)
    }
  });
  globalThis.window = {
    __TAURI_INTERNALS__: {
      transformCallback: () => 1,
      invoke: async (command, { request, output }) => {
        if (command === 'plugin:android-provider|android_agent') {
          if (request.action === 'capabilities') return { tools };
          if (request.action === 'pick_folder') {
            if (!picked) return {};
            granted.add(picked);
            return { path: picked };
          }
          if (request.action === 'inspect') {
            assert.ok(granted.has(request.path));
            return { tree: [], name: folders.get(request.path) };
          }
          if (request.action === 'status') return nativeRun ? { phase: 'active', runId: nativeRun, ownerId: nativeOwner } : { phase: 'released' };
          if (request.action === 'begin') {
            assert.ok([project, ''].includes(request.path));
            nativeOwner = request.ownerId;
            nativeRun = request.runId;
            return {};
          }
          assert.equal(request.runId, nativeRun);
          if (request.action === 'end') { nativeRun = undefined; return { phase: 'released' }; }
          if (request.action === 'stop') return { phase: 'stop_requested' };
          assert.equal(request.action, 'tool');
          const { action, ...params } = request.tool;
          seenTools.push(action);
          if (action === 'read_files') return { effect: 'observed', files: [{ file: 'src/math.lua', content: '1: return a - b' }] };
          if (action === 'patch_file') {
            assert.deepEqual(params.patches[0], { file: 'src/math.lua', search: 'a - b', replace: 'a + b' });
            return { effect: 'observed', success: true, details: [{ file: 'src/math.lua', success: true, edit: { search: 'a - b', replace: 'a + b' } }] };
          }
          if (action === 'execute_command') {
            output.onmessage({ line: 'PASS: addition', isErr: false });
            return { effect: 'observed', success: true, status: 'exited', exitCode: 0, output: 'PASS: addition' };
          }
          assert.fail('Unexpected Android agent tool');
        }
        assert.equal(command, 'plugin:android-provider|provider');
        operations.push(request.operation);
        switch (request.operation) {
          case 'history': return window.androidHistory(request);
          case 'journal': return journal(request);
          case 'navigate':
            location = request.path;
            return null;
          case 'show':
            assert.equal(request.signIn, 'true');
            signedIn = true;
            return null;
          case 'status':
            return signedIn
              ? providerState('ready', location)
              : { state: 'sign_in' };
          case 'fill':
            if (location === '/') {
              assert.match(request.prompt, /^# MAGNUM — SOFTWARE ENGINEERING ASSISTANT/);
              assert.match(request.prompt, /USER TASK:\nPlease say hello$/);
              assert.equal(request.path, '/');
              assert.equal(request.deepThink, true);
            } else if (request.prompt.endsWith('Fix the addition test')) {
              assert.match(request.prompt, /execute_command/);
              assert.match(request.prompt, /workspace for this run is "project"/);
              assert.ok(!request.prompt.includes('content://'));
              agentTurn = 0;
            } else if (agentTurn !== -1) {
              assert.match(request.prompt, /^TOOL RESULT/);
              assert.match(request.prompt, [/return a - b/, /a \+ b/, /"exitCode":0/][agentTurn]);
              agentTurn++;
            } else {
              assert.equal(request.prompt, 'Keep going');
              assert.equal(request.path, path);
              assert.equal(request.deepThink, false);
            }
            return providerState('filled', location, request);
          case 'submit':
            location = path;
            return providerState('clicked', path, request);
          case 'verify': return providerState('verified', location, request);
          case 'poll': {
            const decision = [
              { action: 'read_files', params: { files: ['src/math.lua'] } },
              { action: 'patch_file', params: { patches: [{ file: 'src/math.lua', search: 'a - b', replace: 'a + b' }] } },
              { action: 'execute_command', params: { command: 'lua tests/test.lua' } },
              { action: 'finish', params: { summary: 'Fixed and verified addition.' } },
            ][agentTurn];
            const text = decision ? JSON.stringify(decision) : 'Hello from DeepSeek';
            const code = agentTurn === 3 ? text : undefined;
            return providerState('reply', path, request, { text: code ? `json\nCopy\n${code}` : text, code });
          }
          default:
            throw new Error('Unexpected browser operation');
        }
      }
    }
  };

  installAndroidHistory();
  const { AndroidProviderTransport } = await import('../src/hooks/androidProviderTransport.ts');
  const { setTimeout: wait } = require('node:timers/promises');
  const open = () => {
    const socket = new AndroidProviderTransport();
    const events = [];
    socket.onmessage = event => events.push(JSON.parse(event.data));
    return {
      socket,
      events,
      send: action => socket.send(JSON.stringify(action)),
      async until(predicate) {
        const deadline = Date.now() + 8500;
        while (Date.now() < deadline) {
          const event = events.find(predicate);
          if (event) return event;
          await wait(10);
        }
        assert.fail('Expected chat protocol event was never received');
      }
    };
  };

  let client = open();
  try {
    await client.until(event => event.event === 'android_provider_status' && event.status === 'sign_in');
    client.send({ action: 'show_provider_browser' });
    await client.until(event => event.event === 'android_provider_status' && event.status === 'ready');
    client.send({ action: 'send_prompt', prompt: 'Please say hello', requestId: 'test-prompt', deepThink: true });
    const reply = await client.until(event => event.event === 'agent_message');
    assert.equal(reply.text, 'Hello from DeepSeek');
    assert.equal(operations.filter(operation => operation === 'submit').length, 1);
    await client.until(event => event.event === 'task_finished');

    client.socket.close();
    client = open();
    const restored = await client.until(event => event.event === 'session_loaded' && event.session);
    await client.until(event => event.event === 'android_provider_status' && event.status === 'ready');
    assert.equal(location, path);
    assert.equal(restored.session.id, reply.sessionId);
    assert.deepEqual(restored.session.messages.map(message => message.text), ['Please say hello', 'Hello from DeepSeek']);
    client.send({ action: 'send_prompt', prompt: 'Keep going', sessionId: reply.sessionId, deepThink: false });
    await client.until(event => event.event === 'agent_message');
    assert.equal(operations.filter(operation => operation === 'submit').length, 2);
    await client.until(event => event.event === 'task_finished');

    client.send({ action: 'pick_folder' });
    await client.until(event => event.event === 'workspace_loaded' && event.path === project && event.name === 'project');
    assert.equal(saved.get('magnum_android_workspace'), project);

    client.socket.close();
    client = open();
    await client.until(event => event.event === 'workspace_loaded' && event.path === project);
    await client.until(event => event.event === 'android_provider_status' && event.status === 'ready');

    picked = undefined;
    const statusCount = client.events.filter(event => event.event === 'android_workspace_status').length;
    client.send({ action: 'pick_folder' });
    await client.until(() => client.events.filter(event => event.event === 'android_workspace_status').length === statusCount + 2);
    assert.equal(saved.get('magnum_android_workspace'), project);
    client.send({ action: 'send_prompt', prompt: 'Fix the addition test', sessionId: reply.sessionId, autoApproveCommand: true });
    const { review } = await client.until(event => event.event === 'android_execution_state' && event.review?.kind === 'patch');
    assert.deepEqual(review.workspace, { name: 'project', path: project });
    assert.deepEqual(seenTools, ['read_files']);
    picked = other;
    client.send({ action: 'pick_folder' });
    await client.until(event => event.event === 'workspace_loaded' && event.path === other);
    client.send({ action: 'new_chat' });
    await client.until(event => event.event === 'android_provider_status' && event.status === 'busy');
    client.send({ action: 'approve_patch', runId: review.runId, proposalId: review.proposalId });
    await client.until(event => event.event === 'terminal_live_output' && event.line === 'PASS: addition');
    const exit = await client.until(event => event.event === 'terminal_exit');
    assert.equal(exit.code, 0);
    const finish = await client.until(event => event.event === 'agent_message' && event.action === 'finish');
    assert.equal(finish.sessionId, reply.sessionId);
    assert.equal(finish.text, 'Fixed and verified addition.');
    assert.deepEqual(seenTools, ['read_files', 'patch_file', 'execute_command']);
    await client.until(event => event.event === 'task_finished' && event.runId === review.runId);
  } finally {
    client.socket.close();
    delete globalThis.window;
    delete globalThis.localStorage;
  }
});

test('Android approval identities, resync, expiry, cancellation and cleanup are scoped to the live owner', async t => {
  const { setImmediate: flush } = require('node:timers/promises');
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1_000_000 });
  const folder = 'content://fixture/review';
  const ownerKey = 'magnum_android_pending_review_owner';
  const saved = new Map([['magnum_android_workspace', folder], [ownerKey, 'lost-owner']]);
  const chat = '/a/chat/s/review';
  const edits = [{ file: 'one.lua', search: 'return false', replace: 'return true' }];
  const command = { action: 'execute_command', params: { command: 'lua test.lua' } };
  const patch = { action: 'patch_file', params: { patches: edits } };
  const finish = { action: 'finish', params: { summary: 'Finished' } };
  const nativeTools = [], ended = [];
  const journal = journalFixture();
  let turns = [], submitted = 0, currentPath = '/', nativeRun = 'lost-owner', nativeOwner = 'old-owner';
  let verifyBlocked = false;
  let releaseEnd;
  let holdEnd = false;
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: {
      getItem: key => saved.get(key) ?? null,
      setItem: (key, value) => saved.set(key, value),
      removeItem: key => saved.delete(key)
    }
  });
  globalThis.window = { __TAURI_INTERNALS__: {
    transformCallback: () => 1,
    invoke: async (channel, { request }) => {
      if (channel === 'plugin:android-provider|provider') {
        switch (request.operation) {
          case 'history': return window.androidHistory(request);
          case 'journal': return journal(request);
          case 'navigate': currentPath = request.path; return;
          case 'status': return providerState('ready', currentPath);
          case 'fill': return providerState('filled', currentPath, request);
          case 'submit': currentPath = chat; submitted++; return providerState('clicked', chat, request);
          case 'verify': return providerState(verifyBlocked ? 'superseded' : 'verified', currentPath, request);
          case 'poll': return providerState('reply', chat, request, { text: JSON.stringify(turns[submitted - 1]) });
          default: assert.fail(request.operation);
        }
      }
      switch (request.action) {
        case 'capabilities': return { tools: [patch, command] };
        case 'status': return nativeRun ? { phase: 'active', runId: nativeRun, ownerId: nativeOwner } : { phase: 'released' };
        case 'inspect': return { name: 'review', tree: [] };
        case 'begin':
          assert.equal(request.path, folder);
          assert.equal(nativeRun, undefined);
          nativeRun = request.runId;
          nativeOwner = request.ownerId;
          return {};
        case 'stop': assert.equal(request.runId, nativeRun); return {};
        case 'end':
          assert.equal(request.runId, nativeRun);
          if (holdEnd) await new Promise(resolve => { releaseEnd = resolve; });
          ended.push(request.runId);
          nativeRun = undefined;
          return { phase: 'released' };
        case 'tool':
          assert.equal(request.runId, nativeRun);
          nativeTools.push(request.tool);
          return { effect: 'observed', success: false, status: 'failed', error: 'Native tool failed after valid approval' };
        default: assert.fail(request.action);
      }
    }
  } };
  const { AndroidProviderTransport } = await import('../src/hooks/androidProviderTransport.ts');
  installAndroidHistory();
  const owner = new AndroidProviderTransport();
  t.after(() => {
    owner.close();
    delete globalThis.localStorage;
    delete globalThis.window;
  });
  const events = [];
  let dropped = 0;
  let dropReview = false;
  const receive = raw => {
    const event = JSON.parse(raw.data);
    if (dropReview && event.openReview) dropped++;
    else events.push(event);
  };
  owner.onmessage = receive;
  const send = action => owner.send(JSON.stringify(action));
  const sync = () => send({ action: 'get_android_execution_state' });
  const state = () => events.findLast(e => e.event === 'android_execution_state');
  const settled = id => events.filter(e => e.event === 'android_review_settled' && e.proposalId === id).map(e => e.decision);
  const final = id => events.filter(e => ['task_finished', 'task_stopped'].includes(e.event) && e.runId === id);
  const sendDecision = (review, verb = 'approve') => send({
    action: `${verb}_${review.kind}`, runId: review.runId, proposalId: review.proposalId
  });
  const until = async check => {
    for (let tick = 0; tick < 24; tick++) {
      await flush();
      if (check()) return;
      t.mock.timers.tick(750);
    }
    assert.fail('Timed out waiting for Android approval protocol');
  };
  const start = async (...replyTurns) => {
    await until(() => events.findLast(e => e.event === 'android_provider_status')?.status === 'ready');
    submitted = 0;
    turns = replyTurns;
    send({ action: 'send_prompt', prompt: 'Exercise review', sessionId: state().run?.sessionId || currentSessionId() });
    const { runId } = state().run;
    await until(() => state().review?.runId === runId || dropped > 0 && dropReview);
    return runId;
  };
  const currentSessionId = () => events.findLast(e => e.event === 'session_loaded')?.session?.id;

  await until(() => events.some(e => e.event === 'workspace_loaded' && e.path === folder));
  assert.deepEqual(ended, ['lost-owner']);
  assert.match(state().notice, /closed while waiting for review/);
  assert.equal(state().review, null);
  assert.equal(saved.has(ownerKey), false);
  send({ action: 'approve_command', runId: 'lost-owner', proposalId: 'lost-proposal' });
  assert.deepEqual(nativeTools, []);

  for (const tool of [patch, command]) {
    dropReview = true;
    dropped = 0;
    const runId = await start(tool, tool, finish);
    assert.equal(dropped, 1);
    assert.equal(state().review, null);
    // The same owner can answer a new subscriber after losing the original proposal event.
    owner.onmessage = null;
    owner.onmessage = receive;
    send({ action: 'restore_android_view' });
    dropReview = false;
    const first = state().review;
    assert.equal(state().openReview, false);
    assert.equal(first.runId, runId);
    assert.deepEqual(first.workspace, { path: folder, name: 'review' });
    assert.equal(first.sessionId, currentSessionId());
    if (tool === command) assert.equal(first.command, tool.params.command);
    else assert.deepEqual(first.edits, edits);
    const before = nativeTools.length;
    send({ action: `approve_${first.kind}`, runId });
    sendDecision({ ...first, runId: 'other-owner' });
    sendDecision({ ...first, kind: first.kind === 'command' ? 'patch' : 'command' });
    assert.equal(state().review.proposalId, first.proposalId);
    assert.deepEqual(settled(first.proposalId), []);
    sendDecision(first, 'reject');
    sendDecision(first);
    await until(() => state().review?.runId === runId && state().review.proposalId !== first.proposalId);
    assert.equal(nativeTools.length, before);
    assert.deepEqual(settled(first.proposalId), ['rejected']);
    const second = state().review;
    sendDecision(first);
    sendDecision(first, 'reject');
    assert.equal(state().review.proposalId, second.proposalId);
    sendDecision(second);
    sendDecision(second);
    sendDecision(second, 'reject');
    await until(() => final(runId).length);
    assert.deepEqual(settled(second.proposalId), ['approved']);
    assert.deepEqual(nativeTools.slice(before), [{ ...tool.params, action: tool.action }]);
    assert.ok(events.some(e => e.event === 'tool_result' && e.runId === runId && e.success === false));
    assert.equal(final(runId).length, 1);
    assert.equal(ended.filter(id => id === runId).length, 1);
  }

  for (const mode of ['stop-first', 'approve-then-stop', 'expired-resume', 'expired-click', 'expiry-timer', 'wrong-path-review']) {
    holdEnd = true;
    const before = nativeTools.length;
    const runId = await start(command, finish);
    const review = state().review;
    send({ action: 'stop_task', runId: 'stale-run' });
    assert.equal(state().review.proposalId, review.proposalId);
    if (mode.startsWith('expired')) {
      // Move wall time independently of timer callbacks to simulate Android suspension.
      t.mock.timers.setTime(review.expiresAt);
      if (mode === 'expired-resume') sync();
      else sendDecision(review);
      assert.match(state().notice, /approval expired/);
    } else if (mode === 'expiry-timer') {
      t.mock.timers.tick(300_000);
    } else if (mode === 'wrong-path-review') {
      verifyBlocked = true;
      sendDecision(review);
    } else {
      if (mode === 'approve-then-stop') sendDecision(review);
      send({ action: 'stop_task', runId });
      send({ action: 'stop_task', runId });
    }
    sendDecision(review);
    if (mode.includes('expir')) send({ action: 'stop_task', runId });
    await until(() => releaseEnd);
    sync();
    assert.equal(state().review, null);
    assert.equal(state().run.runId, runId);
    assert.equal(final(runId).length, 0);
    assert.equal(nativeTools.length, before);
    const expected = mode.includes('expir') ? 'expired' : 'stopped';
    assert.deepEqual(settled(review.proposalId), [expected]);
    holdEnd = false;
    verifyBlocked = false;
    releaseEnd();
    releaseEnd = undefined;
    await until(() => final(runId).length);
    assert.equal(final(runId).length, 1);
    assert.equal(final(runId)[0].outcome, expected === 'expired' || mode === 'wrong-path-review' ? 'failed' : 'stopped');
    assert.equal(state().run, null);
    assert.equal(saved.has(ownerKey), false);
  }
});
test('actual Android driver rejects same-document path drift and binds a single new-chat transition', async t => {
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || '/usr/bin/chromium', headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.clock.install();
  await page.route('https://chat.deepseek.com/**', route => route.fulfill({
    contentType: 'text/html',
    body: `<!doctype html><main></main>
      <div><textarea id="chat-input"></textarea>
      <button aria-label="Send" disabled>Send</button><button aria-label="Stop generating" hidden>Stop</button></div>
      <script>
        localStorage.setItem('userToken', 'fixture');
        window.sent = window.stops = 0;
        const main = document.querySelector('main');
        const composer = document.querySelector('textarea');
        const send = document.querySelector('[aria-label=Send]');
        const stop = document.querySelector('[aria-label="Stop generating"]');
        window.appendMessage = (role, text) => {
          const node = document.createElement('div');
          node.setAttribute('data-message-author-role', role);
          node.textContent = text;
          main.append(node);
        };
        window.appendVirtualUser = text => {
          const item = document.createElement('div');
          item.setAttribute('data-virtual-list-item-key', '-1');
          const message = document.createElement('div');
          message.className = 'ds-message d29f3d7d';
          const content = document.createElement('div');
          content.className = 'ds-collapsible-text fbb737a4';
          content.style.whiteSpace = 'pre-wrap';
          content.textContent = text;
          message.append(content);
          item.append(message);
          main.append(item);
        };
        window.completeTurn = (id, prompt, parent = null) => {
          const request = new XMLHttpRequest();
          request.open('POST', '/api/v0/chat/completion');
          request.send(JSON.stringify({ chat_session_id: id, parent_message_id: parent, prompt }));
        };
        composer.oninput = () => { send.disabled = !composer.value; };
        send.onclick = () => {
          window.sent++;
          if (window.virtualMarkup) {
            const prompt = composer.value;
            window.insertUser = () => window.appendVirtualUser(prompt);
          } else {
            window.appendMessage('user', composer.value);
          }
          composer.value = '';
          send.disabled = true;
          stop.hidden = false;
        };
        stop.onclick = () => { window.stops++; stop.hidden = true; };
      </script>`
  }));
  await page.route('https://chat.deepseek.com/api/v0/chat/completion', route => route.fulfill({ json: {} }));
  const source = await readFile(join(__dirname, '../src-tauri/android-provider/android/src/main/assets/magnum-deepseek.js'), 'utf8');
  const call = (operation, args = {}) => page.evaluate(`(${source})(${JSON.stringify(operation)}, ${JSON.stringify(args)})`);
  const binding = async turnId => {
    const { documentId, routeId, path } = await call('status');
    const deadline = Date.now() + 30_000;
    return { documentId, routeId, path, turnId, ownerId: 'owner', runId: 'run', deadline, turnDeadline: deadline };
  };
  const a = '/a/chat/s/a', b = '/a/chat/s/b';
  await page.goto('https://chat.deepseek.com' + a);
  const original = await binding('original');
  assert.equal((await call('fill', { ...original, prompt: 'Question A' })).state, 'filled');
  assert.equal((await call('submit', original)).observed, true);
  await page.evaluate(path => {
    history.pushState({}, '', path);
    document.querySelector('main').replaceChildren();
    window.appendMessage('user', 'Question B');
    window.appendMessage('assistant', '{"action":"create_file","params":{"file":"wrong.txt","content":"B"}}');
  }, b);
  assert.equal((await call('poll', original)).state, 'superseded');
  assert.equal((await call('verify', original)).state, 'superseded');
  assert.equal((await call('stop', original)).state, 'superseded');
  assert.equal((await call('fill', { ...original, prompt: 'wrong' })).state, 'superseded');
  assert.equal(await page.evaluate(() => window.stops), 0);

  await page.evaluate(path => history.replaceState({}, '', path), a);
  assert.equal((await call('submit', original)).state, 'superseded');
  assert.equal((await call('poll', original)).state, 'superseded');
  assert.equal((await call('stop', original)).state, 'superseded');

  await page.goto('https://chat.deepseek.com/');
  const fresh = await binding('new-turn');
  assert.equal((await call('fill', { ...fresh, prompt: 'New chat' })).state, 'filled');
  const click = await call('submit', fresh);
  assert.equal(click.observed, true);
  assert.equal(click.adopted, false);
  await page.evaluate(path => {
    history.pushState({}, '', path);
    window.appendMessage('assistant', 'The new reply');
  }, a);
  const reply = await call('poll', fresh);
  assert.equal(reply.path, a);
  assert.equal(reply.adopted, true);
  assert.equal(reply.text, 'The new reply');
  const adopted = { ...fresh, path: a, routeId: reply.routeId };
  assert.equal((await call('stop', adopted)).state, 'stop_requested');
  assert.equal((await call('stop_status', adopted)).state, 'idle');
  assert.equal(await page.evaluate(() => window.stops), 1);
  await page.evaluate(path => history.pushState({}, '', path), b);
  assert.equal((await call('poll', adopted)).state, 'superseded');
  assert.equal((await call('stop', adopted)).state, 'superseded');
  await page.reload();
  assert.equal((await call('poll', adopted)).state, 'superseded');
  assert.equal(await page.evaluate(() => window.sent + window.stops), 0);

  await page.goto('https://chat.deepseek.com/');
  await page.evaluate(() => { window.virtualMarkup = true; });
  const virtual = await binding('virtual-turn');
  const prompt = 'Disposable header\n\nDisposable task';
  assert.equal((await call('fill', { ...virtual, prompt })).state, 'filled');
  const virtualClick = await call('submit', virtual);
  assert.equal(virtualClick.state, 'clicked');
  assert.equal(Boolean(virtualClick.observed), false);
  assert.equal((await call('poll', virtual)).state, 'waiting');
  assert.equal((await call('verify', virtual)).state, 'waiting');
  assert.equal((await call('stop', virtual)).state, 'unconfirmed');
  await page.evaluate(() => window.insertUser());
  assert.equal((await call('poll', virtual)).observed, true);
  await page.evaluate(path => {
    history.pushState({}, '', path);
    window.appendMessage('assistant', 'Virtual list reply');
  }, a);
  const virtualReply = await call('poll', virtual);
  assert.equal(virtualReply.adopted, true);
  assert.equal(virtualReply.text, 'Virtual list reply');
  assert.equal(await page.evaluate(() => window.sent), 1);

  const destinationId = '406a20ea-f4ab-4c5f-ab42-584f707cdcae';
  const destination = '/a/chat/s/' + destinationId;
  await page.goto('https://chat.deepseek.com/');
  await page.evaluate(() => { window.virtualMarkup = true; });
  const routeFirst = await binding('route-first');
  assert.equal((await call('fill', { ...routeFirst, prompt })).state, 'filled');
  assert.equal((await call('submit', routeFirst)).state, 'clicked');
  await page.evaluate(path => history.pushState({}, '', path), destination);
  const waiting = await call('poll', routeFirst);
  assert.equal(waiting.state, 'waiting');
  assert.equal(waiting.pendingBinding, true);
  assert.equal(waiting.path, destination);
  await page.evaluate(({ id, text }) => window.completeTurn(id, text), { id: destinationId, text: prompt });
  assert.equal((await call('poll', routeFirst)).pendingBinding, true);
  assert.equal((await call('verify', routeFirst)).state, 'superseded');
  assert.equal((await call('stop', routeFirst)).state, 'superseded');
  await page.evaluate(() => {
    window.insertUser();
    window.appendMessage('assistant', 'Route-first reply');
  });
  const routeReply = await call('poll', routeFirst);
  assert.equal(routeReply.observed, true);
  assert.equal(routeReply.adopted, true);
  assert.equal(routeReply.text, 'Route-first reply');
  assert.equal((await call('stop', routeFirst)).state, 'superseded');
  assert.equal(await page.evaluate(() => window.sent), 1);

  for (const drift of ['same text on another route', 'wrong session', 'non-root completion', 'trusted navigation',
    'second route', 'reload', 'deadline']) {
    await page.goto('https://chat.deepseek.com/');
    await page.evaluate(() => { window.virtualMarkup = true; });
    const pending = await binding(drift);
    if (drift === 'deadline') pending.turnDeadline = Date.now() + 3000;
    assert.equal((await call('fill', { ...pending, prompt })).state, 'filled');
    assert.equal((await call('submit', pending)).state, 'clicked');
    assert.equal((await call('submit', pending)).state, 'superseded');
    assert.equal(await page.evaluate(() => window.sent), 1);
    if (drift === 'trusted navigation') {
      await page.evaluate(() => window.insertUser());
      assert.equal((await call('poll', pending)).observed, true);
      await page.locator('main').click();
    }
    await page.evaluate(path => history.pushState({}, '', path), destination);
    if (drift === 'second route') await page.evaluate(path => history.pushState({}, '', path), b);
    if (drift === 'reload') await page.reload();
    if (drift === 'deadline') await page.clock.fastForward(5000);
    await page.evaluate(text => {
      if (!document.querySelector('main').firstChild) window.appendVirtualUser(text);
      window.appendMessage('assistant', '{"action":"create_file","params":{"file":"wrong.txt","content":"B"}}');
      document.querySelector('[aria-label="Stop generating"]').hidden = false;
    }, prompt);
    if (!['same text on another route', 'reload'].includes(drift)) {
      await page.evaluate(({ id, text, parent }) => window.completeTurn(id, text, parent), {
        id: drift === 'wrong session' ? 'other-session' : destinationId,
        text: prompt,
        parent: drift === 'non-root completion' ? 2 : null
      });
    }
    for (const operation of ['poll', 'verify', 'stop']) {
      const result = await call(operation, pending);
      const pendingOnly = drift === 'same text on another route' && operation === 'poll';
      assert.equal(result.state, pendingOnly ? 'waiting' : 'superseded', `${drift} ${operation}`);
      assert.equal(Boolean(result.observed), false, drift);
      assert.equal(result.text, undefined, drift);
    }
    assert.equal(await page.evaluate(() => window.stops), 0, drift);
  }
});

test('Android IPC preserves effect checkpoints across lost and late replies, Stop races and owner reload', async t => {
  const { setImmediate: flush } = require('node:timers/promises');
  const { AndroidProviderTransport } = await import('../src/hooks/androidProviderTransport.ts');
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 2_000_000 });
  const path = '/a/chat/s/original';
  const otherPath = '/a/chat/s/unrelated';
  const folder = 'content://fixture/saf';
  const sessionId = 'saved-session';
  const storeKey = 'magnum_android_deepseek_sessions_v1';
  const fixture = (mode, quota = false) => {
    const fresh = mode.startsWith('fresh-');
    const origin = fresh ? '/' : path;
    const saved = fresh ? new Map([['magnum_android_workspace', folder]]) : new Map([
      ['magnum_last_chat_deepseek', sessionId], ['magnum_android_workspace', folder],
      [storeKey, JSON.stringify([{ id: sessionId, title: 'Original', updatedAt: new Date().toISOString(), path, provider: 'deepseek', messages: [] }])]
    ]);
    Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: {
      getItem: key => saved.get(key) ?? null,
      setItem: (key, value) => {
        if (key === storeKey && quota) throw new Error('QuotaExceededError');
        saved.set(key, value);
      },
      removeItem: key => saved.delete(key)
    } });
    const gate = () => Promise.withResolvers();
    const begin = gate(), submit = gate(), poll = gate(), tool = gate();
    const journal = journalFixture();
    const calls = [];
    let lease, busy = false, submits = 0, polls = 0;
    const status = () => lease ? { ...lease } : { phase: 'released' };
    const release = () => {
      busy = false;
      if (lease?.phase === 'settling') lease = undefined;
    };
    const match = request => lease?.runId === request.runId && lease.ownerId === request.ownerId;
    const agent = async request => {
      switch (request.action) {
        case 'status': return status();
        case 'capabilities': return { tools: [{ action: 'create_file' }, { action: 'read_files' }] };
        case 'inspect': return { tree: [], name: 'SAF' };
        case 'begin':
          if (lease) throw new Error('Native lease is occupied');
          lease = { phase: 'active', runId: request.runId, ownerId: request.ownerId };
          if (mode === 'late-begin') {
            busy = true;
            await begin.promise;
            release();
          }
          return status();
        case 'stop':
        case 'end':
          if (match(request)) {
            if (request.action === 'stop') {
              if (lease.phase !== 'settling') lease.phase = 'stop_requested';
            } else if (busy) lease.phase = 'settling';
            else lease = undefined;
          }
          return status();
        case 'tool':
          assert.ok(match(request));
          if (mode === 'lost-tool') throw new Error('Native mutation reply lost after write');
          if (mode === 'stuck-tool') {
            busy = true;
            await tool.promise;
            release();
            return { effect: 'observed', success: true };
          }
          if (mode === 'oversize') return {
            effect: 'observed', files: [{ file: 'wide.txt', content: 'x'.repeat(66_000), stop: 'outputLimit', nextLine: 8, nextColumn: 24 }]
          };
          return { effect: 'observed', success: true };
        default: assert.fail(request.action);
      }
    };
    globalThis.window = { __TAURI_INTERNALS__: {
      transformCallback: () => 1,
      invoke: async (channel, { request }) => {
        calls.push(request);
        if (channel.endsWith('|android_agent')) return agent(request);
        switch (request.operation) {
          case 'history': return window.androidHistory(request);
          case 'journal':
            if (mode === 'journal-failed' && request.action === 'put' && request.record.effect?.outcome === 'unknown') {
              throw new Error('Failed to commit before dispatch');
            }
            return journal(request);
          case 'navigate': return;
          case 'status': return providerState('ready', origin);
          case 'fill': return providerState('filled', origin, request);
          case 'submit':
            submits++;
            if (mode === 'lost-submit' || mode === 'fresh-lost' || (mode === 'lost-followup' && submits === 2)) {
              throw new Error('Provider reply lost after click');
            }
            if (mode === 'late-submit') return submit.promise;
            return providerState('clicked', origin, request, { observed: !fresh });
          case 'poll':
            if (fresh) {
              if (++polls === 1) return providerState('waiting', path, request, { pendingBinding: true, adopted: false });
              const allowed = await poll.promise;
              return providerState('reply', request.path === '/' && mode === 'fresh-drift' ? otherPath : path, request, {
                text: allowed ? '{"action":"finish","params":{"summary":"Correlated result"}}'
                  : '{"action":"create_file","params":{"file":"cross-chat.txt","content":"wrong"}}'
              });
            }
            if (mode === 'late-poll') return poll.promise;
            return providerState('reply', mode === 'drift' ? otherPath : path, request, {
              text: JSON.stringify(mode === 'oversize' ? { action: 'read_files', params: { files: ['wide.txt'] } } :
                { action: 'create_file', params: { file: 'test.txt', content: 'fixture' } })
            });
          case 'verify': return providerState('verified', path, request);
          case 'stop':
            // An unconfirmed or wrong-page Stop must never become a confirmed cancellation.
            return providerState('superseded', mode === 'drift' ? otherPath : path, request);
          default: assert.fail(request.operation);
        }
      }
    } };
    installAndroidHistory();
    const sockets = [];
    const open = () => {
      const socket = new AndroidProviderTransport(), events = [];
      socket.onmessage = event => events.push(JSON.parse(event.data));
      const client = {
        socket, events,
        send: action => socket.send(JSON.stringify(action)),
        find: event => events.findLast(value => value.event === event),
        run: () => client.send({ action: 'send_prompt', requestId: 'request', sessionId: fresh ? undefined : sessionId,
          prompt: 'Keep this prompt', autoApplyPatch: true })
      };
      sockets.push(client);
      return client;
    };
    return { begin, submit, poll, tool, open, calls, saved, status, sockets, journal, agent };
  };
  const until = async condition => {
    for (let remaining = 80; remaining > 0; remaining--) {
      await flush();
      if (condition()) return;
      t.mock.timers.tick(250);
    }
    assert.fail('IPC state did not settle');
  };
  const operation = (env, name) => env.calls.findLast(request => request.operation === name || request.action === name);
  const count = (env, name) => env.calls.filter(request => request.operation === name || request.action === name).length;
  const ready = client => until(() => client.find('android_provider_status')?.status === 'ready' &&
    client.find('workspace_loaded')?.path === folder);
  const close = env => env.sockets.forEach(client => client.socket.close());
  t.after(() => {
    delete globalThis.localStorage;
    delete globalThis.window;
  });
  for (const mode of ['journal-failed', 'lost-submit', 'late-submit', 'lost-followup', 'lost-tool', 'late-poll', 'drift', 'oversize']) {
    const env = fixture(mode, mode === 'lost-submit');
    const client = env.open();
    await ready(client);
    client.run();
    if (mode === 'late-submit' || mode === 'late-poll') {
      const name = mode === 'late-submit' ? 'submit' : 'poll';
      await until(() => operation(env, name));
      const request = operation(env, name);
      t.mock.timers.setTime(request.deadline + 1);
      client.send({ action: 'get_android_execution_state' });
      env[name].resolve(providerState(mode === 'late-submit' ? 'clicked' : 'reply', path, request, {
        text: '{"action":"create_file","params":{"file":"late.txt","content":"late"}}'
      }));
    }
    await until(() => client.find('task_finished'));
    const finish = client.find('task_finished');
    const expectedPrompt = mode === 'journal-failed' ? 'unsubmitted'
      : ['lost-submit', 'late-submit'].includes(mode) ? 'unknown' : 'observed';
    assert.equal(finish.promptStatus, expectedPrompt, mode);
    assert.equal(count(env, 'submit'), mode === 'journal-failed' ? 0 : mode === 'lost-followup' ? 2 : 1, mode);
    assert.equal(count(env, 'tool'), ['lost-followup', 'lost-tool', 'oversize'].includes(mode) ? 1 : 0, mode);
    assert.equal(client.events.some(event => /late\.txt|unrelated/.test(event.text || '')), false, mode);
    assert.equal(client.find('session_loaded').session.path, path, mode);
    if (mode.startsWith('lost') || mode === 'late-submit') {
      assert.equal(finish.outcome, 'interrupted', mode);
      assert.match(finish.message, /unconfirmed|could not confirm/);
    }
    if (mode === 'lost-submit') {
      client.socket.close();
      const reloaded = env.open();
      await ready(reloaded);
      const recovered = reloaded.find('session_loaded').session.messages.find(message => message.id === 'request');
      assert.equal(recovered.text, 'Keep this prompt');
      assert.equal(recovered.androidSubmission, 'unknown');
      assert.equal(count(env, 'submit'), 1);
    }
    if (mode === 'oversize') {
      assert.match(finish.message, /65,000-character send limit/);
      const message = client.events.findLast(event => event.event === 'android_message_upsert' && event.message.id === 'request').message;
      const cursor = message.androidContinuation.result.files[0];
      assert.deepEqual(cursor, { file: 'wide.txt', stop: 'outputLimit', nextLine: 8, nextColumn: 24 });
    }
    close(env);
  }

  for (const mode of ['late-begin', 'stuck-tool', 'cold-owner']) {
    const env = fixture(mode === 'cold-owner' ? 'stuck-tool' : mode);
    const client = env.open();
    await ready(client);
    client.run();
    await until(() => operation(env, mode === 'late-begin' ? 'begin' : 'tool'));
    const original = env.status();
    if (mode === 'cold-owner') {
      // A dead renderer cannot call close(), deliver Stop or run its finally block.
      client.socket.readyState = WebSocket.CLOSED;
    } else {
      client.send({ action: 'stop_task', runId: original.runId });
      await until(() => client.find('task_stopped'));
      const stopped = client.find('task_stopped');
      assert.equal(stopped.outcome, 'interrupted');
      assert.equal(stopped.stop, 'requested');
      assert.equal(env.status().phase, 'settling');
      assert.equal(stopped.promptStatus, mode === 'late-begin' ? 'unsubmitted' : 'observed');
      client.socket.close();
    }
    assert.equal(count(env, 'submit'), mode === 'late-begin' ? 0 : 1);
    const reloaded = env.open();
    reloaded.socket.onopen = () => reloaded.send({ action: 'restore_android_view' });
    await until(() => reloaded.find('android_execution_state')?.cleanupPending && reloaded.find('session_loaded')?.session?.messages
      .some(message => message.id === `android-run-${original.runId}`));
    assert.match(reloaded.find('android_provider_status').detail, /waiting.*settle/i);
    assert.equal(env.status().phase, 'settling');
    if (mode === 'cold-owner') {
      assert.match(reloaded.find('session_loaded').session.messages.find(message => message.id === `android-run-${original.runId}`).text, /could not confirm create_file/);
    }
    const admits = count(env, 'begin');
    reloaded.run();
    assert.equal(count(env, 'begin'), admits);
    assert.equal(env.status().runId, original.runId);
    if (mode === 'late-begin') env.begin.resolve();
    else env.tool.resolve();
    await ready(reloaded);
    assert.equal(env.status().phase, 'released');
    assert.equal(count(env, 'submit'), mode === 'late-begin' ? 0 : 1);
    await env.agent({ action: 'begin', ownerId: 'new-owner', runId: 'new-lease' });
    await env.agent({ action: 'end', ownerId: original.ownerId, runId: original.runId });
    assert.equal(env.status().runId, 'new-lease');
    close(env);
  }

  for (const mode of ['fresh-good', 'fresh-drift', 'fresh-expired', 'fresh-lost']) {
    const env = fixture(mode);
    const client = env.open();
    await ready(client);
    client.run();
    const dispatched = request => request.operation === 'submit';
    await until(() => env.calls.some(dispatched));
    const submit = env.calls.find(dispatched);
    const checkpoint = env.calls.findLast(request => request.operation === 'journal' &&
      request.action === 'put' && request.record.effect?.outcome === 'unknown')?.record;
    assert.equal(checkpoint.turn.path, '/');
    assert.equal(checkpoint.promptStatus, 'unknown');
    assert.ok(submit.turnDeadline > submit.deadline);
    if (mode !== 'fresh-lost') {
      await until(() => count(env, 'poll') === 2 || client.find('task_finished'));
      assert.equal(client.find('task_finished'), undefined, mode);
      assert.equal(operation(env, 'poll').path, '/');
      assert.equal(count(env, 'tool'), 0);
      assert.equal(client.find('android_execution_state')?.review, null);
      if (mode === 'fresh-expired') {
        t.mock.timers.setTime(submit.turnDeadline + 1);
        client.send({ action: 'get_android_execution_state' });
      }
      env.poll.resolve(mode === 'fresh-good');
    }
    await until(() => client.find('task_finished'));
    assert.equal(client.find('task_finished').promptStatus, mode === 'fresh-good' ? 'observed' : 'unknown', mode);
    assert.equal(env.calls.filter(dispatched).length, 1, mode);
    assert.equal(count(env, 'tool'), 0, mode);
    const journalWrites = env.calls.filter(request => request.operation === 'journal' && request.action === 'put');
    assert.equal(journalWrites.some(request => request.record.conversationPath === path && request.record.effect.outcome === 'observed'),
      mode === 'fresh-good', mode);
    assert.equal(journalWrites.some(request => request.record.conversationPath === otherPath), false, mode);
    assert.equal(client.events.some(event => /cross-chat\.txt/.test(event.text || '')), false, mode);
    if (mode !== 'fresh-good') {
      client.socket.close();
      const recovered = env.open();
      recovered.socket.onopen = () => recovered.send({ action: 'restore_android_view' });
      await until(() => recovered.find('session_loaded')?.session?.messages.some(message => message.id === 'request'));
      assert.equal(recovered.find('session_loaded').session.messages.find(message => message.id === 'request').androidSubmission, 'unknown');
      assert.equal(env.calls.filter(dispatched).length, 1, mode);
    }
    close(env);
  }
});

test('Android preview IPC coalesces slow reads and scopes replies to the selected folder generation', async t => {
  const { setImmediate: flush } = require('node:timers/promises');
  const { AndroidProviderTransport } = await import('../src/hooks/androidProviderTransport.ts');
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 3_000_000 });
  const a = 'content://fixture/a', b = 'content://fixture/b';
  let picked = a, heldFolder, heldPicker;
  const inspections = [], picks = [];
  const reads = [], events = [];
  const saved = new Map([['magnum_android_workspace', a]]);
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: {
    getItem: key => saved.get(key) ?? null,
    setItem: (key, value) => saved.set(key, value),
    removeItem: key => saved.delete(key)
  } });
  globalThis.window = { __TAURI_INTERNALS__: {
    transformCallback: () => 1,
    invoke: async (channel, { request }) => {
      if (!channel.endsWith('|android_agent')) {
        if (request.operation === 'history') return window.androidHistory(request);
        return request.operation === 'journal' ? { records: [] } : { state: 'missing' };
      }
      switch (request.action) {
        case 'status': return { phase: 'released' };
        case 'capabilities': return { tools: [] };
        case 'inspect':
          inspections.push(request);
          return heldFolder?.promise ?? { name: request.path.at(-1), tree: [], truncated: request.path === a };
        case 'pick_folder':
          picks.push(picked);
          return heldPicker?.promise ?? { path: picked, flags: 3 };
        case 'preview': {
          const deferred = Promise.withResolvers();
          reads.push({ request, ...deferred });
          return deferred.promise;
        }
        default: assert.fail(request.action);
      }
    }
  } };
  installAndroidHistory();
  const socket = new AndroidProviderTransport();
  socket.onmessage = event => events.push(JSON.parse(event.data));
  t.after(() => {
    socket.close();
    delete globalThis.window;
    delete globalThis.localStorage;
  });
  const send = (action, fields = {}) => socket.send(JSON.stringify({ action, ...fields }));
  const workspace = () => events.findLast(event => event.event === 'workspace_loaded');
  const replies = () => events.filter(event => event.event === 'android_file_preview');
  const first = { startLine: 1, endLine: 500, startColumn: 0 };
  const next = { ...first, startColumn: 9998 };
  const select = (filename, requestId, range = first, workspaceGeneration = workspace().workspaceGeneration) =>
    send('preview_file', { filename, requestId, range, workspaceGeneration });
  const pick = async path => { picked = path; send('pick_folder'); await flush(); };
  const eof = { text: '😀\n', stop: 'eof', nextLine: null, nextColumn: null, scannedBytes: 10003 };

  const status = () => events.findLast(event => event.event === 'android_workspace_status');
  const advance = async ms => { t.mock.timers.tick(ms); await flush(); };

  heldFolder = Promise.withResolvers();
  await flush();
  assert.equal(status().busy, true);
  await advance(120_000);
  assert.equal(status().wait, 'timeout');
  assert.equal(status().busy, false);
  assert.equal(workspace(), undefined);
  assert.equal(saved.get('magnum_android_workspace'), a);
  for (let i = 0; i < 5; i++) {
    send('retry_folder');
    send('pick_folder');
    send('get_android_execution_state');
  }
  assert.equal(inspections.length, 1);
  assert.deepEqual(picks, []);
  assert.equal(status().wait, 'blocked');
  heldFolder.resolve({ name: 'Late restore', tree: [] });
  heldFolder = undefined;
  await flush();
  assert.equal(workspace(), undefined);
  send('retry_folder');
  await flush();
  assert.equal(inspections.length, 2);
  const original = workspace().workspaceGeneration;
  assert.equal(original, 1);
  assert.equal(workspace().truncated, true);

  select('same.txt', 'old');
  select('other.txt', 'superseded');
  select('latest.txt', 'latest-wait');
  await advance(120_000);
  assert.deepEqual(replies().map(event => [event.requestId, event.wait]), [['latest-wait', 'timeout']]);
  for (let i = 0; i < 5; i++) {
    select('latest.txt', `retry-${i}`);
    send('pick_folder');
    send('get_android_execution_state');
  }
  assert.equal(replies().at(-1).wait, 'blocked');
  assert.equal(reads.length, 1);
  assert.equal(inspections.length, 2);
  assert.deepEqual(picks, []);
  assert.equal(workspace().workspaceGeneration, original);
  const replyCount = replies().length;
  reads[0].reject(new Error('stale provider error'));
  await flush();
  assert.equal(replies().length, replyCount);
  assert.equal(reads.length, 1);

  select('same.txt', 'first-after-retry');
  select('other.txt', 'coalesced');
  select('same.txt', 'latest', next);
  reads[1].resolve(eof);
  await flush();
  assert.equal(replies().length, replyCount);
  assert.equal(reads.length, 3);
  const { deadline, ...request } = reads[2].request;
  assert.equal(deadline, Date.now() + 15_000);
  assert.deepEqual(request, { action: 'preview', path: a, file: 'same.txt', ...next });
  reads[2].resolve(eof);
  await flush();
  assert.deepEqual(replies().at(-1), {
    event: 'android_file_preview', filename: 'same.txt', requestId: 'latest',
    workspaceGeneration: original, window: eof
  });

  heldPicker = Promise.withResolvers();
  heldFolder = Promise.withResolvers();
  send('pick_folder');
  await advance(120_000);
  assert.equal(status().picking, true);
  assert.equal(inspections.length, 2);
  send('pick_folder');
  assert.equal(picks.length, 1);
  heldPicker.resolve({ path: b, flags: 3 });
  heldPicker = undefined;
  await flush();
  assert.equal(inspections.at(-1).flags, 3);
  await advance(15_000);
  assert.equal(status().wait, 'timeout');
  assert.equal(workspace().path, a);
  assert.equal(workspace().workspaceGeneration, original);
  send('retry_folder');
  select('same.txt', 'blocked-by-folder');
  assert.equal(replies().at(-1).wait, 'blocked');
  assert.equal(inspections.length, 3);
  assert.equal(reads.length, 3);
  heldFolder.reject('Late folder error');
  heldFolder = undefined;
  await flush();
  assert.equal(status().wait, 'blocked');
  assert.equal(events.some(event => event.message === 'Late folder error'), false);
  send('retry_folder');
  await flush();
  assert.equal(workspace().path, b);
  assert.equal(workspace().workspaceGeneration, original + 1);
  select('same.txt', 'stale generation', first, original);
  assert.equal(reads.length, 3);
  select('same.txt', 'revoked');
  reads[3].reject('Folder access was lost. Open the folder again in Android’s picker.');
  await flush();
  assert.match(replies().at(-1).error, /Folder access was lost/);
  await pick(a);
  assert.equal(workspace().workspaceGeneration, original + 2);
  select('same.txt', 'reselected');
  reads[4].resolve(eof);
  await flush();
  assert.equal(replies().at(-1).requestId, 'reselected');

  heldFolder = Promise.withResolvers();
  await pick(b);
  send('close_folder');
  assert.equal(workspace().path, '');
  const closed = workspace();
  heldFolder.resolve({ name: 'Superseded by Close', tree: [] });
  await flush();
  assert.equal(workspace(), closed);
  assert.equal(saved.get('magnum_android_workspace'), '');
});
