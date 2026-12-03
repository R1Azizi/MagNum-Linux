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
  await page.route(origin + '/**', request => request.fulfill({ contentType: 'text/html', body: markup }));
  return page;
}

test('ChatGPT recovers a stalled pasted-text card and submits its real attachment once', { skip }, async t => {
  const origin = 'https://chatgpt.com';
  const page = await fixture(t, origin, `
    <div id="turns">
      <div data-message-author-role="user">Earlier prompt</div>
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
