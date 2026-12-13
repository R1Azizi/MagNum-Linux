const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const { setTimeout: delay } = require('node:timers/promises');
const backend = path.join(__dirname, '../src-tauri/resources/backend');
const WebSocket = require(path.join(backend, 'node_modules/ws'));
const ProjectTools = require(path.join(backend, 'tools'));

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'magnum-settings-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const workspace = path.join(dir, 'workspace');
  fs.mkdirSync(workspace);
  fs.writeFileSync(path.join(workspace, 'visible'), 'inside');
  fs.writeFileSync(path.join(workspace, 'filtered'), 'ignored');
  fs.writeFileSync(path.join(dir, 'private'), 'outside');
  return { dir, workspace };
}

async function until(read) {
  for (let i = 0; i < 500; i++) {
    const value = read();
    if (value) return value;
    await delay(20);
  }
  throw Error('Timed out waiting for backend');
}

async function withEngine(dir, check) {
  const read = file => fs.readFileSync(path.join(dir, file), 'utf8');
  const token = path.join(dir, '.ws-token');
  fs.rmSync(token, { force: true });
  const server = spawn(process.execPath, ['server.js'], {
    cwd: backend,
    env: { ...process.env, MAGNUM_DATA_DIR: dir, MAGNUM_BACKEND_PORT: '0', MAGNUM_CDP_PORT: '0' },
    stdio: ['ignore', 'ignore', 'inherit']
  });
  const exit = once(server, 'exit');
  const clients = [];
  async function connect() {
    await until(() => fs.existsSync(token) && read('.ws-token').length === 64);
    const socket = new WebSocket(`ws://127.0.0.1:${read('.backend-port')}?token=${read('.ws-token')}`);
    clients.push(socket);
    const events = [];
    socket.on('message', raw => events.push(JSON.parse(raw)));
    await once(socket, 'open');
    const first = await until(() => events[0]);
    assert.equal(first.event, 'execution_state');
    return {
      settings: first.settings, events,
      send: data => socket.send(JSON.stringify(data)),
      wait: (name, matches = () => true) => until(() => events.find(e => e.event === name && matches(e)))
    };
  }
  try { await check(await connect(), connect); }
  finally {
    clients.forEach(socket => socket.terminate());
    server.kill();
    await exit;
  }
}

test('Linux browser info uses the latest page snapshot without CDP', { skip: process.platform !== 'linux' }, async t => {
  const { dir } = fixture(t);
  await withEngine(dir, async () => {
    const port = fs.readFileSync(path.join(dir, '.backend-port'), 'utf8');
    const base = `http://127.0.0.1:${port}/api`;
    const info = async () => {
      const response = await fetch(`${base}/browser-info`);
      assert.equal(response.status, 200);
      return response.json();
    };
    assert.deepEqual(await info(), { url: '', title: '' });

    for (const [pathname, title] of [['/', 'Start'], ['/landing', 'Link destination'], ['/redirected', '']]) {
      const url = `http://127.0.0.1:18092${pathname}`;
      const response = await fetch(`${base}/browser-sync`, {
        method: 'POST',
        headers: { 'Content-Type': 'text/plain' },
        body: JSON.stringify({ url, title, text: 'Fixture page text' })
      });
      assert.equal(response.status, 200);
      assert.deepEqual(await info(), { url, title });
    }
  });
});

test('desktop validates settings before restore, persists filters and preserves a clean profile', async t => {
  const { dir, workspace } = fixture(t);
  const settings = path.join(dir, 'settings.json');
  const last = path.join(dir, 'last_workspace.json');
  await withEngine(dir, async client => {
    assert.deepEqual(client.settings, { readAccess: 'workspace' });
    assert.equal(fs.existsSync(last), false);
  });
  fs.writeFileSync(last, JSON.stringify({ path: workspace }));
  fs.writeFileSync(settings, '{bad');
  await withEngine(dir, async (client, connect) => {
    assert.equal(client.settings.readAccess, 'workspace');
    assert.equal((await client.wait('workspace_loaded')).path, workspace);
    client.send({ action: 'update_ignored_list', ignored: ['filtered'] });
    await client.wait('settings_updated');
    client.send({ action: 'update_settings', settings: { startupRestore: 'clean', readAccess: 'system', proxyUrl: 'ignored' } });
    await until(() => client.events.find(e => e.event === 'settings_updated' && e.settings.startupRestore === 'clean'));
    assert.deepEqual((await connect()).settings, {
      readAccess: 'workspace', startupRestore: 'clean', ignoredPatterns: ['filtered']
    });
  });
  await withEngine(dir, async client => {
    assert.equal(client.settings.startupRestore, 'clean');
    // A runtime change waits for startup work, providing a barrier for the assertion.
    client.send({ action: 'set_zai_thinking', level: 'max' });
    await until(() => client.events.find(e => e.event === 'zai_thinking_level' && e.level === 'max'));
    assert.equal(client.events.some(e => e.event === 'workspace_loaded'), false);
    assert.deepEqual(JSON.parse(fs.readFileSync(last)), { path: workspace });
    client.send({ action: 'update_settings', settings: { startupRestore: 'default' } });
    await client.wait('settings_updated');
  });
  await withEngine(dir, async client => {
    assert.deepEqual((await client.wait('workspace_loaded')).tree.map(f => f.name), ['visible']);
  });
  fs.writeFileSync(settings, JSON.stringify({ startupRestore: 'invalid', ignoredPatterns: [null], readAccess: 'system' }));
  await withEngine(dir, async client => {
    assert.deepEqual(client.settings, { readAccess: 'workspace' });
    assert.equal((await client.wait('workspace_loaded')).tree.length, 2);
  });
});

test('workspace reads and searches reject outside paths and symlink targets', async t => {
  const { dir, workspace } = fixture(t);
  const tools = new ProjectTools(workspace, ['filtered']);
  assert.equal((await tools.readMultipleFiles(['visible'])).visible, 'inside');
  assert.equal((await tools.searchCode('ignored')).totalMatches, 0);
  assert.equal((await tools.listDirectory('..')).status, 'failed');
  assert.equal((await tools.searchCode('outside', 25, dir)).success, false);
  const paths = ['../private', path.join(dir, 'private')];
  if (process.platform !== 'win32') {
    fs.symlinkSync('../private', path.join(workspace, 'link'));
    paths.push('link');
    assert.equal((await tools.searchCode('outside')).totalMatches, 0);
  }
  for (const file of paths) {
    assert.match((await tools.readMultipleFiles([file]))[file], /outside workspace/);
    assert.equal((await tools.readFileDetails(file)).exists, false);
  }
});

test('editor scopes replies to requests and rejects stale revisions and workspace IDs', async t => {
  const { dir, workspace } = fixture(t);
  const file = path.join(workspace, 'visible');
  await withEngine(dir, async (client, connect) => {
    assert.equal(client.events[0].capabilities.workspaceEditor, true);
    const observer = await connect();
    client.send({ action: 'open_workspace', path: workspace });
    const { workspaceId } = await client.wait('workspace_loaded');
    let sequence = 0;
    const request = async (action, fields = {}) => {
      const requestId = 'editor-' + ++sequence;
      client.send({ action, requestId, workspaceId, filename: 'visible', ...fields });
      return client.wait(action === 'read_file' ? 'file_content' :
        action === 'save_file' ? 'file_save_result' : 'workspace_item_result', e => e.requestId === requestId);
    };
    const original = await request('read_file');
    assert.equal(original.content, 'inside');
    fs.writeFileSync(file, 'external change');
    const stale = await request('save_file', { revision: original.revision, content: 'draft' });
    assert.equal(stale.ok, false);
    assert.equal(fs.readFileSync(file, 'utf8'), 'external change');
    const fresh = await request('read_file');
    const saved = await request('save_file', { revision: fresh.revision, content: 'draft' });
    assert.equal(saved.ok, true);
    assert.notEqual(saved.revision, fresh.revision);
    assert.equal(fs.readFileSync(file, 'utf8'), 'draft');
    await observer.wait('file_changed', e => e.filename === 'visible');
    assert.equal(observer.events.some(e => e.event === 'file_content' || e.event === 'file_save_result'), false);
    assert.equal(client.events.some(e => e.event === 'file_changed'), false);
    assert.equal((await request('rename_workspace_item', { revision: saved.revision, newPath: 'filtered' })).ok, false);
    assert.equal((await request('create_workspace_item', { content: 'collision' })).ok, false);
    assert.equal((await request('delete_workspace_item', { revision: original.revision })).ok, false);

    client.send({ action: 'open_workspace', path: workspace });
    const reopened = await client.wait('workspace_loaded', e => e.workspaceId !== workspaceId);
    assert.equal(reopened.path, workspace);
    assert.equal((await request('read_file')).ok, false);
    assert.equal((await request('delete_workspace_item', { revision: saved.revision })).ok, false);
    assert.equal(fs.readFileSync(file, 'utf8'), 'draft');
    assert.equal((await request('delete_workspace_item', { workspaceId: reopened.workspaceId, revision: saved.revision })).ok, true);
    assert.equal(fs.existsSync(file), false);
  });
});
