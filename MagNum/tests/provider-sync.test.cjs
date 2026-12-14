const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const backend = '../src-tauri/resources/backend/';
const { chromium } = require(backend + 'node_modules/playwright');
const ChatGptDriver = require(backend + 'chatgpt-driver');
const GeminiDriver = require(backend + 'gemini-driver');
const CodingAgent = require(backend + 'agent');
const skip = process.platform !== 'linux' || !process.env.DISPLAY;

async function fixture(t, origin, markup) {
  const browser = await chromium.launch({ executablePath: '/usr/bin/chromium', headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.route(origin + '/**', route => route.request().method() === 'POST'
    ? route.fulfill({ json: {} })
    : route.fulfill({ contentType: 'text/html', body: markup }));
  return page;
}

test('ChatGPT sends an ordered multiline first turn once through the active rich-text editor when the caret moves', { skip }, async t => {
  const origin = 'https://chatgpt.com';
  const page = await fixture(t, origin, `
    <div id="turns"></div>
    <form>
      <div data-composer-body>
        <div id="prompt-textarea" class="ProseMirror" data-composer-markdown contenteditable="true"
          style="white-space: pre-wrap; min-height: 2em">Draft to clear</div>
      </div>
      <footer><button type="submit" aria-label="Send" disabled>Send</button></footer>
    </form>
    <form><textarea data-mobile-composer-prompt>Secondary draft</textarea></form>
    <script>
      const editor = document.querySelector('#prompt-textarea');
      const button = document.querySelector('button');
      const turns = document.querySelector('#turns');
      const result = window.result = { caretMoves: 0, rewrites: 0, clicks: 0, submissions: 0 };
      const lines = node => Array.from(node.childNodes).flatMap(child =>
        child.querySelector?.('p, div') ? lines(child) : [child.textContent]);
      const draftText = () => lines(editor).join('\\n');
      let restoreSelection;
      editor.addEventListener('input', event => {
        button.disabled = !editor.innerText.trim();
        const keyboardInsert = event.inputType === 'insertText';
        clearTimeout(restoreSelection);
        restoreSelection = setTimeout(() => {
          const firstText = document.createTreeWalker(editor, NodeFilter.SHOW_TEXT).nextNode();
          if (!firstText || firstText.length < 5) return;
          if (keyboardInsert) {
            // A rich-text update can restore a selection inside the existing text.
            window.getSelection().collapse(firstText, 5);
            result.caretMoves++;
            if (window.composerMode === 'rewrite' && editor.lastElementChild) {
              editor.prepend(editor.lastElementChild);
              result.rewrites++;
            }
          }
          if (window.composerMode?.startsWith('model')) {
            const text = window.composerMode === 'model-mismatch' ? draftText() + ' extra text' : draftText();
            editor.pmViewDesc = {
              dom: editor,
              node: { type: { name: 'doc' }, content: { size: text.length }, textBetween: () => text }
            };
          }
          if (window.composerMode === 'model') {
            // Render two line boundaries inside a word without changing the model.
            const middle = firstText.splitText(2);
            middle.splitText(2);
            const decoration = document.createElement('span');
            decoration.style.display = 'block';
            middle.replaceWith(decoration);
            decoration.append(middle);
          }
        }, 0);
      });
      button.onclick = () => { result.clicks++; };
      document.querySelector('form').onsubmit = async event => {
        event.preventDefault();
        result.submissions++;
        const doc = editor.pmViewDesc?.node;
        result.text = doc ? doc.textBetween(0, doc.content.size, '\\n') : draftText();
        result.rendered = editor.innerText;
        const id = 'fixture-user';
        const response = await fetch('/backend-api/conversation', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ action: 'next', messages: [{
            id, author: { role: 'user' }, content: { parts: [result.text] }
          }] })
        });
        if (!response.ok) return;
        editor.replaceChildren();
        history.pushState(null, '', '/c/fixture-rich-text');
        const user = document.createElement('div');
        user.dataset.messageAuthorRole = 'user';
        user.dataset.messageId = id;
        user.textContent = result.text;
        turns.append(user);
      };
    </script>`);
  const prompt = Array.from({ length: 100 }, (_, i) =>
    'Synthetic line ' + i + ': alphabetic sample for rich-text editing.'
  ).join('\n') + '\n\nFinal synthetic line with <literal> & characters and a café.';
  assert.ok(prompt.length > 3000);
  for (const [mode, name] of [
    ['caret', 'the caret moves'],
    ['rewrite', 'a rich-text rewrite leaves a full-length draft out of order'],
    ['model', 'rendered line boundaries split a word in the document']
  ]) {
    await t.test(name, async () => {
      await page.goto(origin + '/');
      await page.evaluate(mode => { window.composerMode = mode; }, mode);
      const driver = new ChatGptDriver(page);
      try {
        await driver.sendMessage(prompt);
      } catch (error) {
        const state = await driver._getComposerState();
        const counts = await page.evaluate(() => {
          const { caretMoves, rewrites, clicks, submissions } = window.result;
          return { caretMoves, rewrites, clicks, submissions };
        });
        const textMatches = state?.val.replace(/\s+/g, ' ').trim() === prompt.replace(/\s+/g, ' ').trim();
        assert.fail(error.message + ' ' + JSON.stringify({ ...counts, sendReady: state?.sendReady, textMatches }));
      }
      const result = await page.evaluate(() => window.result);
      assert.ok(result.caretMoves > 0);
      assert.equal(result.rewrites > 0, mode === 'rewrite');
      if (mode === 'model') assert.match(result.rendered, /Sy\s+nt\s+hetic/);
      assert.equal(result.clicks, 1);
      assert.equal(result.submissions, 1);
      assert.equal(await page.locator('[data-mobile-composer-prompt]').inputValue(), 'Secondary draft');
      assert.ok(result.text === prompt, 'The submitted prompt must exactly match the multiline payload');
      assert.equal(await driver.getChatUrl(), origin + '/c/fixture-rich-text');
    });
  }

  await t.test('matching rendered text cannot override a different document', async () => {
    await page.goto(origin + '/');
    await page.evaluate(() => { window.composerMode = 'model-mismatch'; });
    const driver = new ChatGptDriver(page);
    await assert.rejects(driver.sendMessage(prompt), { code: 'CHATGPT_COMPOSER_MISMATCH' });
    assert.equal(await page.evaluate(() => window.result.clicks), 0);
  });
});

test('ChatGPT reports why Send was blocked without clicking', { skip }, async t => {
  const origin = 'https://chatgpt.com';
  const page = await fixture(t, origin, `
    <form data-chatgpt-composer>
      <textarea id="prompt-textarea"></textarea>
      <button type="submit" aria-label="Send" disabled>Send</button>
    </form>
    <script>
      const editor = document.querySelector('textarea');
      const button = document.querySelector('button');
      window.clicks = 0;
      button.onclick = event => {
        event.preventDefault();
        window.clicks++;
      };
      editor.oninput = () => {
        if (window.failure === 'COMPOSER_MISMATCH') editor.value += ' extra text';
        button.disabled = window.failure === 'SEND_NOT_READY';
      };
    </script>`);

  for (const stage of ['COMPOSER_MISMATCH', 'SEND_NOT_READY', 'CLICK_BLOCKED']) {
    await t.test(stage, async () => {
      await page.goto(origin + '/');
      await page.evaluate(stage => { window.failure = stage; }, stage);
      const driver = new ChatGptDriver(page);
      if (stage === 'CLICK_BLOCKED') {
        const getState = driver._getComposerState.bind(driver);
        driver._getComposerState = async options => {
          if (options?.submit) await page.evaluate(() => { document.querySelector('button').disabled = true; });
          return getState(options);
        };
      }
      await assert.rejects(driver.sendMessage('Synthetic prompt for the Send check'), {
        code: 'CHATGPT_' + stage
      });
      assert.equal(await page.evaluate(() => window.clicks), 0);
    });
  }
});

test('ChatGPT recovers a stalled pasted-text card and submits its real attachment once', { skip }, async t => {
  const origin = 'https://chatgpt.com';
  const page = await fixture(t, origin, `
    <div id="turns">
      <div data-message-author-role="user" data-message-id="old-user">Earlier prompt</div>
      <div data-message-author-role="assistant" data-message-id="old">Earlier reply</div>
    </div>
    <a data-testid="create-new-chat-button" href="/">New chat</a>
    <form data-chatgpt-composer>
      <textarea id="prompt-textarea"></textarea>
      <div data-composer-attachments></div>
      <input type="file" aria-label="Attach files" multiple>
      <button type="submit" aria-label="Send">Send</button>
    </form>
    <script>
      const editor = document.querySelector('textarea');
      const cards = document.querySelector('[data-composer-attachments]');
      const turns = document.querySelector('#turns');
      const body = document.body;
      const addCard = (label, busy) => {
        const card = document.createElement('div');
        card.textContent = label;
        if (busy) card.insertAdjacentHTML('beforeend', '<span role="progressbar">Waiting</span>');
        const remove = document.createElement('button');
        remove.type = 'button';
        remove.setAttribute('aria-label', 'Remove ' + label);
        remove.onclick = () => {
          card.remove();
          if (busy) body.dataset.removedPaste = 'yes';
          else body.dataset.removedFile = 'yes';
        };
        remove.textContent = 'Remove';
        card.append(remove);
        cards.append(card);
      };
      document.querySelector('[type=file]').onchange = e => addCard(e.target.files[0].name, false);
      editor.onpaste = event => {
        event.preventDefault();
        if (window.drift) history.pushState(null, '', '/c/other');
        else addCard('Adding pasted text', true);
      };
      document.querySelector('form').onsubmit = event => {
        event.preventDefault();
        body.dataset.sends = String(Number(body.dataset.sends || 0) + 1);
        body.dataset.attachments = [...cards.children].map(c => c.firstChild.textContent).join(',');
        const prompt = editor.value;
        const id = 'user-' + body.dataset.sends;
        const conversationId = location.pathname.split('/')[2];
        fetch('/backend-api/conversation', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ action: 'next', conversation_id: conversationId,
            messages: [{ id, author: { role: 'user' }, content: { parts: [prompt] } }] })
        });
        body.dataset.prompt = prompt;
        if (window.openNew) editor.value = '';
        setTimeout(() => {
          if (window.openNew) history.replaceState(null, '', '/c/created');
          editor.value = '';
          cards.replaceChildren();
          turns.insertAdjacentHTML('beforeend',
            '<div data-message-author-role="user">New prompt</div><div data-turn-key="new">' +
            '<div data-message-author-role="assistant" data-message-id="new"><pre></pre></div>' +
            '<button aria-label="Good response">Good</button></div>');
          const users = turns.querySelectorAll('[data-message-author-role="user"]');
          users[users.length - 1].textContent = prompt;
          users[users.length - 1].dataset.messageId = id;
          turns.querySelector('pre').textContent = 'Fresh ChatGPT reply';
        }, 2200);
      };
      document.querySelector('a').onclick = event => {
        event.preventDefault();
        setTimeout(() => {
          history.pushState(null, '', '/');
          turns.replaceChildren();
          editor.value = '';
          cards.replaceChildren();
        }, 300);
      };
    </script>`);
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'magnum-chatgpt-fixture-'));
  t.after(() => fs.rm(dir, { force: true, recursive: true }));
  const file = path.join(dir, 'real.txt');
  await fs.writeFile(file, 'fixture attachment');
  await page.goto(origin + '/c/owned');
  const driver = new ChatGptDriver(page);
  await driver.uploadFiles([file]);
  const prompt = 'Keep the actual attachment and submit the recovered inline prompt exactly once.';
  await driver.sendMessage(prompt);
  assert.equal(await page.locator('body').getAttribute('data-sends'), '1');
  assert.equal(await page.locator('body').getAttribute('data-removed-paste'), 'yes');
  assert.equal(await page.locator('body').getAttribute('data-removed-file'), null);
  assert.equal(await page.locator('body').getAttribute('data-attachments'), 'real.txt');
  assert.equal(await page.locator('body').getAttribute('data-prompt'), prompt);
  assert.equal(await driver.waitForCompletion(), 'Fresh ChatGPT reply');
  assert.equal(await driver.startNewChat(), true);
  assert.equal(page.url(), origin + '/');
  assert.equal(await page.locator('[data-message-author-role]').count(), 0);
  await page.evaluate(() => { window.openNew = true; });
  await driver.sendMessage('First turn after reset');
  assert.equal(await driver.waitForCompletion(), 'Fresh ChatGPT reply');
  assert.equal(page.url(), origin + '/c/created');
  assert.equal(await page.locator('body').getAttribute('data-sends'), '2');

  await page.goto(origin + '/c/owned');
  await page.evaluate(() => { window.drift = true; });
  await assert.rejects(new ChatGptDriver(page).sendMessage(prompt), { code: 'PROVIDER_CHAT_CHANGED' });
  assert.equal(page.url(), origin + '/c/other');
  assert.equal(await page.locator('body').getAttribute('data-sends'), null);
});

test('Gemini dismisses only the delayed preference Skip and respects cancellation', { skip }, async t => {
  const origin = 'https://aistudio.google.com';
  const page = await fixture(t, origin, `
    <button id="unrelated">Skip</button>
    <div id="preference" role="dialog">
      <h2>Which response do you prefer?</h2>
      <button id="skip" disabled>Skip</button>
      <button>Submit</button>
    </div>
    <ms-prompt-box><textarea placeholder="Start typing"></textarea></ms-prompt-box>
    <ms-chat-turn id="old"><div class="chat-turn-container model"><p>Old model reply</p></div></ms-chat-turn>
    <script>
      const skip = document.querySelector('#skip');
      const dialog = document.querySelector('#preference');
      const editor = document.querySelector('textarea');
      document.querySelector('#unrelated').onclick = () => { document.body.dataset.unrelated = 'clicked'; };
      skip.onclick = () => {
        document.body.dataset.skipped = 'yes';
        setTimeout(() => dialog.remove(), 350);
      };
      editor.onkeydown = event => {
        if (event.ctrlKey && event.key === 'Enter') {
          document.body.dataset.sent = editor.value;
          editor.value = '';
          document.body.insertAdjacentHTML('beforeend',
            '<ms-chat-turn id="fresh"><div class="chat-turn-container model"><pre></pre></div>' +
            '<div class="turn-footer"><button aria-label="Good response">Good</button></div></ms-chat-turn>');
          document.querySelector('#fresh pre').textContent = JSON.stringify({ action: 'finish', params: { summary: 'Fresh Gemini reply' } });
        }
      };
    </script>`);
  await page.goto(origin + '/u/0/prompts/owned');
  const cancelled = new GeminiDriver(page);
  const pending = cancelled.sendMessage('Must not send');
  const rejection = assert.rejects(pending, /cancelled/i);
  await page.waitForTimeout(300);
  await cancelled.abort();
  await page.evaluate(() => { document.querySelector('#skip').disabled = false; });
  await rejection;
  assert.equal(await page.locator('body').getAttribute('data-skipped'), null);
  assert.equal(await page.locator('body').getAttribute('data-sent'), null);

  await page.reload();
  const driver = new GeminiDriver(page);
  driver.ensureModel = async () => true;
  await page.evaluate(() => setTimeout(() => { document.querySelector('#skip').disabled = false; }, 500));
  await driver.sendMessage('Send after dismissal');
  assert.equal(await page.locator('body').getAttribute('data-skipped'), 'yes');
  assert.equal(await page.locator('body').getAttribute('data-unrelated'), null);
  assert.equal(await page.locator('body').getAttribute('data-sent'), 'Send after dismissal');
  const reply = await driver.waitForCompletion();
  assert.match(reply, /Fresh Gemini reply/);
  assert.doesNotMatch(reply, /Old model reply/);
});

test('Gemini scopes a delayed preference during generation to its own dialog', { skip }, async t => {
  const origin = 'https://aistudio.google.com';
  const page = await fixture(t, origin, `
    <section>
      <button id="outside">Skip</button>
      <div id="mount"></div>
      <footer><button>Submit</button></footer>
    </section>
    <ms-prompt-box><textarea placeholder="Start typing"></textarea></ms-prompt-box>
    <button id="stop" aria-label="Stop generating" hidden>Stop</button>
    <ms-chat-turn id="older"><div class="chat-turn-container model">Previous reply</div></ms-chat-turn>
    <script>
      const mount = document.querySelector('#mount');
      const stop = document.querySelector('#stop');
      const counts = window.counts = { send: 0, skip: 0, outside: 0, stop: 0 };
      document.querySelector('#outside').onclick = () => counts.outside++;
      stop.onclick = () => { counts.stop++; stop.hidden = true; };
      document.querySelector('textarea').onkeydown = event => {
        if (!event.ctrlKey || event.key !== 'Enter') return;
        counts.send++;
        event.target.value = '';
        stop.hidden = false;
        setTimeout(() => {
          mount.innerHTML = '<div role="dialog"><h2>Which response do you prefer?</h2><div class="controls"></div></div>';
          if (!window.holdControls) {
            stop.hidden = true;
            setTimeout(() => {
              window.loadControls();
              setTimeout(() => { document.querySelector('#correct').disabled = false; }, 500);
            }, 2400);
          }
        }, 950);
      };
      window.loadControls = () => {
        const controls = mount.querySelector('.controls');
        controls.innerHTML = '<button id="correct" disabled>Skip</button><button>Submit</button>';
        controls.querySelector('#correct').onclick = () => {
          counts.skip++;
          mount.replaceChildren();
          document.body.insertAdjacentHTML('beforeend', '<ms-chat-turn id="current"><div class="chat-turn-container model">Fresh reply after dismissal</div>' +
            '<div class="turn-footer"><button aria-label="Good response">Good</button></div></ms-chat-turn>');
        };
      };
    </script>`);

  async function send(holdControls) {
    await page.goto(origin + '/u/0/prompts/owned');
    await page.evaluate(hold => { window.holdControls = hold; }, holdControls);
    const driver = new GeminiDriver(page);
    driver.ensureModel = async () => true;
    await driver.sendMessage('Current generation');
    return driver;
  }

  await t.test('waits for the correct enabled Skip and consumes only the fresh reply', async () => {
    const driver = await send(false);
    const progress = [];
    const reply = await driver.waitForCompletion(event => progress.push(event.text))
      .catch(error => ({ error: error.message }));
    assert.deepEqual(await page.evaluate(() => window.counts), { send: 1, skip: 1, outside: 0, stop: 0 });
    assert.equal(reply, 'Fresh reply after dismissal');
    assert.ok(progress.every(text => text === reply));
  });

  await t.test('cancellation while the dialog has no controls prevents a later Skip', async () => {
    const driver = await send(true);
    let dismissing;
    const promptSeen = new Promise(resolve => { dismissing = resolve; });
    const pending = assert.rejects(driver.waitForCompletion(null, dismissing), /cancelled/i);
    await promptSeen;
    assert.equal(await page.locator('#correct').count(), 0);
    await driver.abort();
    await page.evaluate(() => {
      window.loadControls();
      document.querySelector('#correct').disabled = false;
    });
    await pending;
    assert.deepEqual(await page.evaluate(() => window.counts), { send: 1, skip: 0, outside: 0, stop: 1 });
  });
});

test('long fences preserve literal backticks and approval cannot be supplied by a model reply', async () => {
  const offered = [];
  let executeCalls = 0;
  let submissions = 0;
  const command = { action: 'execute_command', params: { command: 'echo fixture', approved: true } };
  const mutation = { action: 'create_file', params: { file: 'a.md', content: '```js\nexample\n```' } };
  const agent = new CodingAgent({
    async sendMessage() { submissions++; },
    async waitForCompletion() {
      return submissions === 1 ? '````json\n' + JSON.stringify(command) + '\n````'
        : JSON.stringify({ action: 'finish', params: { summary: 'Fixture finished' } });
    },
    async getChatUrl() { return null; },
    abort() {}
  }, {
    async executeCommand() { executeCalls++; }
  }, (event, payload) => {
    if (event === 'command_proposed') {
      offered.push(payload.command);
      queueMicrotask(() => agent.resolvePendingCommand(false));
    }
  });
  assert.deepEqual(agent.parseResponse('````json\n' + JSON.stringify(mutation) + '\n````').params, mutation.params);
  assert.equal(agent.parseResponse('Example: ' + JSON.stringify(command)), null);
  agent.randomDelay = async () => {};
  await agent.run('Run a fixture command', { projectTree: '', autoApproveCommand: false });
  assert.deepEqual(offered, ['echo fixture']);
  assert.equal(executeCalls, 0);
});

test('unfenced edits exhaust two format retries without changing files', async () => {
  let submissions = 0;
  let writes = 0;
  const terminals = [];
  const agent = new CodingAgent({
    async sendMessage() { submissions++; },
    async getChatUrl() { return null; },
    async waitForCompletion() {
      return JSON.stringify({ action: 'create_file', params: { file: 'new.txt', content: 'fixture' } });
    }
  }, {
    async createFile() { writes++; }
  }, (event, data) => {
    if (event === 'task_finished' || event === 'task_stopped') terminals.push({ event, ...data });
  });
  agent.randomDelay = async () => {};
  await agent.run('Write the fixture', { projectTree: '' });
  assert.equal(submissions, 3);
  assert.equal(writes, 0);
  assert.equal(terminals.length, 1);
  assert.equal(terminals[0].outcome, 'failed');
});
