const assert = require('node:assert/strict');
const { readFile } = require('node:fs/promises');
const { join } = require('node:path');
const test = require('node:test');
const { chromium } = require('../src-tauri/resources/backend/node_modules/playwright');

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

  assert.equal((await call('status')).state, 'sign_in');
  assert.equal((await call('fill', { prompt: 'hello', path: '/a/chat/s/example' })).state, 'sign_in');
  assert.equal(await provider.locator('textarea').inputValue(), '');

  await provider.evaluate(() => localStorage.setItem('userToken', 'fixture'));
  assert.equal((await call('status')).state, 'ready');
  assert.equal((await call('fill', { prompt: 'hello', path: '/' })).state, 'unavailable');
  const fill = { prompt: 'hello', path: '/a/chat/s/example', deepThink: true };
  assert.equal((await call('fill', fill)).state, 'checking_thinking');
  assert.equal(await provider.locator('textarea').inputValue(), '');
  assert.equal((await call('fill', { ...fill, confirmThinking: true })).state, 'filled');
  assert.equal(await provider.locator('.ds-toggle-button--selected').count(), 1);
  assert.equal((await call('submit')).state, 'submitted');
  assert.equal((await call('submit')).state, 'unavailable');
  assert.equal(await provider.evaluate(() => window.clicks), 1);
  assert.equal((await call('poll')).state, 'waiting');

  await provider.locator('main').evaluate(el => {
    const reply = document.createElement('div');
    reply.className = 'ds-markdown';
    reply.textContent = 'Hello from the new turn';
    el.append(reply);
    const stop = document.querySelector('button');
    stop.disabled = false;
    stop.setAttribute('aria-label', 'Stop generating');
  });
  assert.deepEqual(await call('poll'), {
    state: 'reply', path: '/a/chat/s/example', text: 'Hello from the new turn', busy: true
  });
  await provider.locator('button').evaluate(el => { el.disabled = true; });
  assert.equal((await call('poll')).busy, false);
  assert.equal((await call('fill', { ...fill, deepThink: false })).state, 'checking_thinking');
  assert.equal((await call('fill', { ...fill, deepThink: false, confirmThinking: true })).state, 'filled');
  assert.equal(await provider.locator('.ds-toggle-button--selected').count(), 0);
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
  let nativeRun;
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
          if (request.action === 'begin') {
            assert.equal(request.path, project);
            nativeRun = request.runId;
            return {};
          }
          assert.equal(request.runId, nativeRun);
          if (['stop', 'end'].includes(request.action)) return {};
          assert.equal(request.action, 'tool');
          const { action, ...params } = request.tool;
          seenTools.push(action);
          if (action === 'read_files') return { files: [{ file: 'src/math.lua', content: '1: return a - b' }] };
          if (action === 'patch_file') {
            assert.deepEqual(params.patches[0], { file: 'src/math.lua', search: 'a - b', replace: 'a + b' });
            return { success: true, details: [{ file: 'src/math.lua', success: true, edit: { search: 'a - b', replace: 'a + b' } }] };
          }
          if (action === 'execute_command') {
            output.onmessage({ line: 'PASS: addition', isErr: false });
            return { success: true, status: 'exited', exitCode: 0, output: 'PASS: addition' };
          }
          assert.fail('Unexpected Android agent tool');
        }
        assert.equal(command, 'plugin:android-provider|provider');
        operations.push(request.operation);
        switch (request.operation) {
          case 'navigate':
            location = request.path;
            return null;
          case 'show':
            assert.equal(request.signIn, 'true');
            signedIn = true;
            return null;
          case 'status':
            return signedIn
              ? { state: 'ready', path: location === '/' ? undefined : location }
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
            return { state: 'filled' };
          case 'submit':
            location = path;
            return { state: 'submitted' };
          case 'poll': {
            const decision = [
              { action: 'read_files', params: { files: ['src/math.lua'] } },
              { action: 'patch_file', params: { patches: [{ file: 'src/math.lua', search: 'a - b', replace: 'a + b' }] } },
              { action: 'execute_command', params: { command: 'lua tests/test.lua' } },
              { action: 'finish', params: { summary: 'Fixed and verified addition.' } },
            ][agentTurn];
            const text = decision ? JSON.stringify(decision) : 'Hello from DeepSeek';
            const code = agentTurn === 3 ? text : undefined;
            return { state: 'reply', path, text: code ? `json\nCopy\n${code}` : text, code };
          }
          default:
            throw new Error('Unexpected browser operation');
        }
      }
    }
  };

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
  let turns = [], submitted = 0, currentPath = '/', nativeRun = 'lost-owner';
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
          case 'navigate': currentPath = request.path; return;
          case 'status': return { state: 'ready', path: currentPath === '/' ? undefined : currentPath };
          case 'fill': return { state: 'filled' };
          case 'submit': currentPath = chat; submitted++; return { state: 'submitted', path: chat };
          case 'poll': return { state: 'reply', path: chat, text: JSON.stringify(turns[submitted - 1]) };
          default: assert.fail(request.operation);
        }
      }
      switch (request.action) {
        case 'capabilities': return { tools: [patch, command] };
        case 'inspect': return { name: 'review', tree: [] };
        case 'begin':
          assert.equal(request.path, folder);
          assert.equal(nativeRun, undefined);
          nativeRun = request.runId;
          return {};
        case 'stop': assert.equal(request.runId, nativeRun); return {};
        case 'end':
          assert.equal(request.runId, nativeRun);
          if (holdEnd) await new Promise(resolve => { releaseEnd = resolve; });
          ended.push(request.runId);
          nativeRun = undefined;
          return {};
        case 'tool':
          assert.equal(request.runId, nativeRun);
          nativeTools.push(request.tool);
          return { success: false, status: 'failed', error: 'Native tool failed after valid approval' };
        default: assert.fail(request.action);
      }
    }
  } };
  const { AndroidProviderTransport } = await import('../src/hooks/androidProviderTransport.ts');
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

  for (const mode of ['stop-first', 'approve-then-stop', 'expired-resume', 'expired-click', 'expiry-timer', 'invalid-owner']) {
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
    } else if (mode === 'invalid-owner') {
      saved.delete(ownerKey);
      sendDecision(review);
      assert.match(state().notice, /could not confirm approval ownership/);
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
    const expected = mode === 'approve-then-stop' ? 'approved' : mode.includes('expir') ? 'expired' : 'stopped';
    assert.deepEqual(settled(review.proposalId), [expected]);
    holdEnd = false;
    releaseEnd();
    releaseEnd = undefined;
    await until(() => final(runId).length);
    assert.equal(final(runId).length, 1);
    assert.equal(final(runId)[0].outcome, expected === 'expired' ? 'failed' : 'stopped');
    assert.equal(state().run, null);
    assert.equal(saved.has(ownerKey), false);
  }
});
