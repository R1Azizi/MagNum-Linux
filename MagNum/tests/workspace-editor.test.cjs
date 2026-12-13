const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { DatabaseSync } = require('node:sqlite');
const { WorkspaceEditor } = require('../src/hooks/workspaceEditor.ts');
const backend = path.join(__dirname, '../src-tauri/resources/backend');

test('editor ignores stale replies and preserves dirty buffers across saves, invalidation and workspace changes', async () => {
  const editor = new WorkspaceEditor();
  const sent = [];
  editor.connect(raw => sent.push(JSON.parse(raw)));
  editor.workspace('/first', 'first');
  editor.open('note.txt');
  const read = sent.at(-1);
  editor.receive({ ...read, requestId: 'stale', ok: true, revision: 'wrong', content: 'wrong' });
  editor.receive({ ...read, workspaceId: 'stale', ok: true, revision: 'wrong', content: 'wrong' });
  assert.equal(editor.active.loading, true);
  editor.receive({ ...read, ok: true, revision: 'r1', content: 'original' });
  await Promise.resolve();
  const buffer = editor.active;
  assert.equal(buffer.text, 'original');

  editor.edit(buffer, 'first draft');
  const saving = editor.save(buffer);
  const save = sent.at(-1);
  assert.equal(save.revision, 'r1');
  assert.equal(save.content, 'first draft');
  editor.edit(buffer, 'second draft');
  editor.receive({ ...save, ok: true, revision: 'r2' });
  await saving;
  assert.equal(buffer.text, 'second draft');
  assert.equal(buffer.revision, 'r2');
  assert.equal(buffer.dirty, true);

  const pending = editor.save(buffer);
  const oldSave = sent.at(-1);
  editor.workspace('/other', 'other');
  editor.receive({ ...oldSave, ok: true, revision: 'r3' });
  await pending;
  assert.equal(editor.active, undefined);
  editor.workspace('/first', 'first-reopened');
  assert.equal(editor.active.text, 'second draft');
  assert.equal(editor.active.conflict, true);
  await editor.mutate('delete_workspace_item', 'note.txt', { revision: 'r2' });
  await editor.save(editor.active);
  assert.equal(sent.at(-1), oldSave);

  const reload = editor.read('note.txt', true);
  editor.receive({ ...sent.at(-1), ok: true, revision: 'r4', content: 'disk' });
  await reload;
  editor.edit(editor.active, 'new draft');
  editor.receive({ event: 'file_changed', workspaceId: 'first-reopened', filename: 'note.txt', action: 'delete_workspace_item' });
  assert.equal(editor.active.text, 'new draft');
  assert.equal(editor.active.conflict, true);
});

test('edit history migrates run-linked records repeatedly and only reverts the unchanged creation in its owner workspace', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'magnum-edit-store-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const workspace = path.join(dir, 'workspace');
  fs.mkdirSync(workspace);
  const db = new DatabaseSync(path.join(dir, 'edits.db'));
  db.exec(`
    CREATE TABLE edits (
      id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL, message_id INTEGER NOT NULL,
      file TEXT NOT NULL, status TEXT NOT NULL, added INTEGER NOT NULL, deleted INTEGER NOT NULL,
      diff TEXT, truncated INTEGER NOT NULL, ts INTEGER NOT NULL, run_id TEXT
    );
    CREATE INDEX idx_edits_run ON edits(run_id, id);
    INSERT INTO edits VALUES (7, 'session', 41, 'legacy.txt', 'applied', 1, 0,
      '[{"type":"add","text":"old edit"}]', 0, 123, 'legacy-run');
  `);
  db.close();
  const run = script => JSON.parse(execFileSync(process.execPath, ['-e', `
    const assert = require('node:assert/strict');
    const fs = require('node:fs');
    const path = require('node:path');
    const store = require(process.argv[1] + '/edit-store');
    const Tools = require(process.argv[1] + '/tools');
    const workspace = process.argv[2];
    (async () => { ${script} })().catch(error => { console.error(error); process.exitCode = 1; });
  `, backend, workspace], { env: { ...process.env, MAGNUM_DATA_DIR: dir }, encoding: 'utf8' }));
  const legacyQuery = `console.log(JSON.stringify([store.getRunEdits('legacy-run'), store.getDetailsByMessage(41)]));`;
  const legacy = run(legacyQuery);
  assert.deepEqual(legacy, [
    [{ id: 7, file: 'legacy.txt', status: 'applied', added: 1, deleted: 0, isNew: false }],
    [{ id: 7, file: 'legacy.txt', status: 'applied', added: 1, deleted: 0, isNew: false,
      truncated: false, diff: [{ type: 'add', text: 'old edit' }] }]
  ]);
  const { id } = run(`
    const tools = new Tools(workspace);
    const created = await tools.createNewFile('nested/created.txt', 'original');
    assert.equal(created.success, true);
    assert.ok(created.edit.revision);
    assert.equal((await tools.createNewFile('nested/created.txt', 'collision')).success, false);
    const [summary] = store.addEdits('session', 42, [created.edit], 'applied', 'new-run');
    console.log(JSON.stringify(summary));
  `);
  assert.deepEqual(run(legacyQuery), legacy);
  const result = run(`
    const id = ${id};
    const filename = path.join(workspace, 'nested/created.txt');
    assert.throws(() => store.revertCreation(id, 'other-session', workspace), /does not belong/);
    assert.throws(() => store.revertCreation(id, 'session', path.dirname(workspace)), /does not belong/);
    assert.equal(fs.readFileSync(filename, 'utf8'), 'original');
    store.revertCreation(id, 'session', workspace);
    assert.equal(fs.existsSync(filename), false);
    assert.throws(() => store.revertCreation(id, 'session', workspace), /does not belong/);
    const tools = new Tools(workspace);
    for (const kind of ['modified', 'replaced', 'symlink']) {
      const file = kind + '.txt';
      const full = path.join(workspace, file);
      const created = await tools.createNewFile(file, 'same text');
      assert.equal(created.success, true);
      const [edit] = store.addEdits('session', 42, [created.edit], 'applied', 'guard-run');
      if (kind === 'modified') fs.writeFileSync(full, 'new text');
      else {
        fs.renameSync(full, full + '.original');
        if (kind === 'replaced') fs.writeFileSync(full, 'same text');
        else fs.symlinkSync(full + '.original', full);
      }
      assert.throws(() => store.revertCreation(edit.id, 'session', workspace), /changed on disk|Symbolic links/);
      assert.equal(fs.readFileSync(full, 'utf8'), kind === 'modified' ? 'new text' : 'same text');
    }
    console.log(JSON.stringify({ reverted: store.getRunEdits('new-run'), guards: store.getRunEdits('guard-run') }));
  `);
  assert.deepEqual(result.reverted, [{ id, file: 'nested/created.txt', status: 'reverted', added: 1, deleted: 0, isNew: true }]);
  assert.deepEqual(result.guards.map(edit => edit.status), ['applied', 'applied', 'applied']);
});

test('older helpers keep exclusive creation and collision protection', { skip: process.platform === 'win32' }, t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'magnum-old-helper-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const helper = path.join(dir, 'old-helper');
  fs.writeFileSync(helper, '#!/bin/sh\ncat >/dev/null\nprintf \'%s\\n\' \'{"success":false,"error":"Unknown op: create_exclusive"}\'\n',
    { mode: 0o700 });
  execFileSync(process.execPath, ['-e', `
    const assert = require('node:assert/strict');
    const fs = require('node:fs');
    const Tools = require(process.argv[1]);
    (async () => {
      const tools = new Tools(process.cwd());
      const result = await tools.createNewFile('new.txt', 'original');
      assert.equal(result.success, true);
      assert.ok(result.edit.revision);
      assert.equal((await tools.createNewFile('new.txt', 'replacement')).success, false);
      assert.equal(fs.readFileSync('new.txt', 'utf8'), 'original');
    })().catch(error => { console.error(error); process.exitCode = 1; });
  `, path.join(backend, 'tools')], { cwd: dir, env: { ...process.env, MAGNUM_FS_BIN: helper } });
});
