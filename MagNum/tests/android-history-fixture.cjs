// Stub only the Kotlin IPC boundary. A single IndexedDB record supports simulated atomic
// database commits across a page reload. Tests can lose an acknowledgement at either boundary.
module.exports = function installAndroidHistory() {
  const encoder = new TextEncoder();
  const uploads = new Map();
  const target = window;
  const flags = globalThis.sessionStorage;
  let memory = { records: {}, sealed: {} };
  const opening = typeof indexedDB === 'undefined' ? undefined : new Promise((resolve, reject) => {
    const input = indexedDB.open('fixture-android-history', 1);
    input.onupgradeneeded = () => input.result.createObjectStore('state');
    input.onsuccess = () => resolve(input.result);
    input.onerror = () => reject(input.error);
  });
  async function state(update) {
    if (!opening) {
      const result = structuredClone(memory);
      if (update) {
        update(result);
        memory = result;
      }
      return result;
    }
    const db = await opening;
    return new Promise((resolve, reject) => {
      const transaction = db.transaction('state', update ? 'readwrite' : 'readonly');
      const store = transaction.objectStore('state');
      const request = store.get(1);
      let result;
      request.onsuccess = () => {
        result = request.result || { records: {}, sealed: {} };
        if (update) {
          update(result);
          store.put(result, 1);
        }
      };
      transaction.oncomplete = () => resolve(result);
      transaction.onabort = () => reject(transaction.error);
    });
  }
  const key = (kind, scope, id) => JSON.stringify([kind, scope, id]);
  target.historyCalls = [];
  target.committedHistoryBatches = [];
  target.historyState = () => state();
  target.androidHistory = async ({ action, batch, data, upload, kind, scope, key: id, offset = 0, before, sessionId }) => {
    if (action === 'start') {
      assert(!Object.hasOwn((await state()).sealed, batch), 'Batch already sealed');
      uploads.set(batch, { upload, data: '' });
      return {};
    }
    if (action === 'append') {
      assert(encoder.encode(data).length <= 65536, 'Oversized upload');
      const partial = uploads.get(batch);
      assert(partial?.upload === upload, 'Upload not started');
      partial.data += data;
      return {};
    }
    if (action === 'commit') {
      if (upload && uploads.get(batch)?.upload === upload) {
        const lines = uploads.get(batch).data.trimEnd().split('\n').map(JSON.parse);
        await state(value => { value.sealed[batch] = lines; });
        uploads.delete(batch);
      }
      const pending = (await state()).sealed[batch];
      if (!pending) return { committed: false };
      if ((batch === 'legacy-v1' && flags?.getItem('failMigration')) ||
          (/^[a-f0-9]{8}-/.test(batch) && flags?.getItem('failTerminal'))) {
        throw new DOMException('Injected SQLite full', 'QuotaExceededError');
      }
      if (/^[a-f0-9]{8}-/.test(batch) && target.beforeTerminalCommit) await target.beforeTerminalCommit();
      await state(value => {
        for (const row of pending) {
          const rowKey = key(row.kind, row.scope, row.key);
          row.order ??= value.records[rowKey]?.order ?? (1 + Math.max(0, ...Object.values(value.records)
            .filter(item => item.kind === row.kind && item.scope === row.scope).map(item => item.order)));
          value.records[rowKey] = row;
        }
        delete value.sealed[batch];
      });
      target.committedHistoryBatches.push(batch);
      return { committed: true };
    }
    if (action === 'discard') {
      await state(value => { delete value.sealed[batch]; });
      uploads.delete(batch);
      return {};
    }
    if (action === 'delete') {
      await state(value => {
        const runs = new Set(Object.values(value.records).filter(item => item.kind === 'run' && item.scope === sessionId).map(item => item.key));
        for (const [id, row] of Object.entries(value.records)) {
          if ((row.kind === 'session' && row.key === sessionId) || row.scope === sessionId ||
              (row.kind === 'event' && runs.has(row.scope))) delete value.records[id];
        }
      });
      return {};
    }
    if (action === 'record') {
      const row = (await state()).records[key(kind, scope, id)];
      if (!row) return {};
      const bytes = encoder.encode(row.json);
      const slice = bytes.subarray(offset, offset + 65536);
      const chunk = btoa(Array.from(slice, byte => String.fromCharCode(byte)).join(''));
      target.historyCalls.push({ action, kind, scope, id, bytes: chunk.length, offset });
      return { size: bytes.length, chunk };
    }
    if (action === 'page') {
      if (kind === 'message' && target.pauseOlderPage && before) {
        target.pauseOlderPage = false;
        await new Promise(resolve => { target.releaseOlderPage = resolve; });
      }
      const all = Object.values((await state()).records).filter(row => row.kind === kind && row.scope === scope)
        .sort((a, b) => b.order - a.order || (a.key < b.key ? 1 : a.key > b.key ? -1 : 0));
      const eligible = before ? all.filter(row => row.order < before[0] || row.order === before[0] && row.key < before[1]) : all;
      let bytes = 2;
      const rows = [];
      for (const { key, order, json } of eligible) {
        const size = encoder.encode(json).length;
        if (rows.length && size > 65536) break;
        const row = { key, order, size, ...(size <= 65536 ? { json } : {}) };
        const encoded = encoder.encode(JSON.stringify(row)).length + 1;
        if (rows.length === 30 || bytes + encoded > 262144) break;
        rows.push(row);
        bytes += encoded;
        if (size > 65536) break;
      }
      target.historyCalls.push({ action, kind, scope, bytes, count: rows.length });
      return { rows, more: rows.length < eligible.length, total: all.length };
    }
    throw new Error('Unknown history action ' + action);
  };
  function assert(condition, message) {
    if (!condition) throw new Error(message);
  }
};
