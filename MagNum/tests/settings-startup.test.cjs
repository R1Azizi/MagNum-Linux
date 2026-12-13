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
    cwd: backend, env: { ...process.env, MAGNUM_DATA_DIR: dir, MAGNUM_BACKEND_PORT: '0' },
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
      wait: name => until(() => events.find(e => e.event === name))
    };
  }
  try { await check(await connect(), connect); }
  finally {
    clients.forEach(socket => socket.terminate());
    server.kill();
    await exit;
  }
}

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
