import { invoke } from '@tauri-apps/api/core';
import type { AndroidRunCheckpoint, AndroidRunCompletion, ChatMessage, EditDetail, RunActivity, RunActivityEvent, SessionMeta } from '../types';

const chatKey = 'magnum_android_deepseek_sessions_v1';
const activityKey = 'magnum_local_run_activity';
const encoder = new TextEncoder();
const pageBytes = 256 * 1024;
const inlineBytes = 64 * 1024;
const recordLimit = 30;
const migration = 'legacy-v1';
const legacyKeys = [chatKey, activityKey];
type MigrationMarker = { version: 1; sources: Record<string, string> };

export type AndroidSession = SessionMeta & { path?: string; systemPromptSent?: boolean };
export type HistoryRun = Omit<RunActivity, 'events' | 'hasEarlier'> & {
  sessionId: string | null; androidCompletion?: AndroidRunCompletion; androidEffect?: AndroidRunCheckpoint['effect'];
};
type LegacySession = AndroidSession & { messages: ChatMessage[]; editDetails?: EditDetail[] };
type LegacyRun = HistoryRun & Pick<RunActivity, 'events'>;
type Kind = 'session' | 'message' | 'edit' | 'run' | 'event' | 'meta' | 'receipt';
export type Cursor = [number, string];
export type HistoryRow = { kind: Kind; scope: string; key: string; order?: number; json: string };
type WireRow = { key: string; order: number; size: number; json?: string };
type WirePage = { rows: WireRow[]; total: number; more: boolean };
type Page<T> = { items: T[]; total: number; next?: Cursor };
export const runScope = (sessionId: string | null) => sessionId ?? '';
export const historyRow = (kind: Kind, scope: string, key: string | number, value: object, order?: number): HistoryRow =>
  ({ kind, scope, key: String(key), json: JSON.stringify(value), order });

export function activityRows(run: HistoryRun, events: RunActivityEvent[]) {
  return [
    historyRow('run', runScope(run.sessionId), run.runId, run, run.startedAt),
    ...events.map(event => historyRow('event', run.runId, event.id, event, event.id))
  ];
}

export function storageNotice(error: unknown) {
  const detail = (error instanceof Error ? error.message : String(error)).slice(0, 500);
  return `Android chat and Activity storage needs attention. Free device storage if it is low, then reopen MagNum or retry. Retained history and run checkpoints are kept. ${detail}`;
}

function request<T>(action: string, fields: object = {}) {
  return invoke<T>('plugin:android-provider|provider', { request: { operation: 'history', action, ...fields } });
}

function object(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function id(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

function time(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && Math.abs(value) <= 8.64e15;
}

function unique<T>(items: unknown, valid: (value: unknown) => value is T, key: (item: T) => string | number, fault: () => void): T[] {
  if (!Array.isArray(items)) { fault(); return []; }
  const seen = new Set<string | number>();
  return items.flatMap(item => {
    if (!valid(item) || seen.has(key(item))) { fault(); return []; }
    seen.add(key(item));
    return [item];
  });
}

function isMessage(value: unknown): value is ChatMessage {
  return object(value) && id(value.id) && (value.role === 'user' || value.role === 'agent') &&
    typeof value.text === 'string' && (value.ts === undefined || time(value.ts));
}

function isEdit(value: unknown): value is EditDetail {
  return object(value) && Number.isSafeInteger(value.id) && typeof value.file === 'string' && Array.isArray(value.diff) &&
    value.diff.every(line => object(line) && ['add', 'del', 'ctx'].includes(String(line.type)) && typeof line.text === 'string');
}

function isEvent(value: unknown): value is RunActivityEvent {
  return object(value) && Number.isSafeInteger(value.id) && time(value.ts) &&
    ['tool_started', 'tool_result', 'file_edit', 'approval', 'error', 'stop_requested'].includes(String(value.type));
}

function sessionMeta({ messages: _messages, editDetails: _edits, hasMore: _more, totalMessageCount: _total, ...meta }:
  LegacySession & { hasMore?: boolean; totalMessageCount?: number }): AndroidSession {
  return meta;
}

function legacyHistory() {
  let invalid = false;
  const fault = () => { invalid = true; };
  const sources: Record<string, string> = {};
  const parse = (key: string): unknown => {
    try {
      const raw = localStorage.getItem(key);
      if (raw === null) return [];
      sources[key] = raw;
      return JSON.parse(raw);
    }
    catch { fault(); return []; }
  };
  const sessions = unique(parse(chatKey), (value): value is LegacySession => object(value) &&
    id(value.id) && typeof value.title === 'string' && typeof value.updatedAt === 'string' &&
    (value.path === undefined || typeof value.path === 'string'), value => value.id, fault)
    .map(session => ({ ...session, provider: session.provider ?? 'deepseek' as const,
      messages: unique(session.messages, isMessage, message => message.id, fault),
      editDetails: unique(session.editDetails ?? [], isEdit, edit => edit.id, fault)
    }));
  const runs = unique(parse(activityKey), (value): value is LegacyRun => object(value) && id(value.runId) &&
    (value.sessionId === null || id(value.sessionId)) && time(value.startedAt) &&
    (value.endedAt == null || time(value.endedAt)) && typeof value.step === 'string' &&
    ['deepseek', 'gemini', 'chatgpt'].includes(String(value.provider)), value => value.runId, fault)
    .map(run => {
      const events = unique(run.events, isEvent, event => event.id, fault).sort((a, b) => a.id - b.id);
      return run.endedAt != null ? { ...run, events } : { ...run, events,
        endedAt: events[events.length - 1]?.ts ?? run.startedAt, outcome: 'interrupted' as const,
        step: 'Activity recording ended when the app closed' };
    });
  return { sessions, runs, invalid, sources };
}

function* migrationRows(legacy: ReturnType<typeof legacyHistory>, marker: MigrationMarker) {
  for (const session of legacy.sessions) {
    yield historyRow('session', '', session.id, sessionMeta(session), Date.parse(session.updatedAt) || 0);
    for (const [index, message] of session.messages.entries()) {
      yield historyRow('message', session.id, message.id, message, index + 1);
    }
    for (const edit of session.editDetails ?? []) yield historyRow('edit', session.id, edit.id, edit, edit.id);
  }
  for (const { events, ...run } of legacy.runs) yield* activityRows(run, events);
  yield historyRow('meta', '', migration, marker);
}

async function sourceDigest(value: string) {
  const hash = await crypto.subtle.digest('SHA-256', encoder.encode(value));
  return Array.from(new Uint8Array(hash), byte => byte.toString(16).padStart(2, '0')).join('');
}

function legacyPage<T>(items: T[], position: (item: T, index: number) => Cursor, before?: Cursor): Page<T> {
  const ordered = items.map((item, index) => ({ item, cursor: position(item, index) }))
    .sort((a, b) => b.cursor[0] - a.cursor[0] || (b.cursor[1] < a.cursor[1] ? -1 : b.cursor[1] > a.cursor[1] ? 1 : 0));
  const eligible = before ? ordered.filter(({ cursor }) => cursor[0] < before[0] || cursor[0] === before[0] && cursor[1] < before[1]) : ordered;
  const page: T[] = [];
  let bytes = 2;
  for (const { item } of eligible) {
    const size = encoder.encode(JSON.stringify(item)).length + 1;
    if (page.length && (page.length === recordLimit || bytes + size > pageBytes)) break;
    page.push(item);
    bytes += size;
  }
  return { items: page, total: items.length, next: page.length < eligible.length ? eligible[page.length - 1].cursor : undefined };
}

export function mergeHistoryPage<T>(page: Page<T>, overlays: T[], identity: (item: T) => Cursor, before?: Cursor): Page<T> {
  if (!overlays.length) return page;
  const items = new Map(page.items.map(item => [identity(item)[1], item]));
  for (const item of overlays) {
    const [order, key] = identity(item);
    if (page.next && (order < page.next[0] || order === page.next[0] && key < page.next[1])) continue;
    items.set(key, item);
  }
  const merged = legacyPage([...items.values()], identity, before);
  return { ...merged, next: merged.next ?? page.next };
}

export function activityEventPage(events: RunActivityEvent[], before?: number) {
  const page = legacyPage(events, item => [item.id, String(item.id)], before === undefined ? undefined : [before, '']);
  return { events: page.items.reverse(), hasEarlier: Boolean(page.next) };
}

export class AndroidChatHistory {
  private fallback?: ReturnType<typeof legacyHistory>;
  private opening?: Promise<void>;

  open() {
    return this.opening ??= this.migrate().catch(error => {
      this.opening = undefined;
      this.fallback ??= legacyHistory();
      throw error;
    });
  }

  private async migrate() {
    let marker = await this.record<MigrationMarker>('meta', '', migration);
    if (!marker) {
      if (!await this.commit(migration)) {
        const legacy = this.fallback = legacyHistory();
        if (legacy.invalid) {
          throw new Error('Legacy history contains invalid records. The original data is still stored. Valid legacy records are shown.');
        }
        const sources = Object.fromEntries(await Promise.all(Object.entries(legacy.sources)
          .map(async ([key, raw]) => [key, await sourceDigest(raw)])));
        await this.write(migration, migrationRows(legacy, { version: 1, sources }));
      }
      marker = await this.record<MigrationMarker>('meta', '', migration);
    }
    if (marker?.version !== 1 || !object(marker.sources)) throw new Error('Android could not validate the history migration marker.');
    this.fallback = undefined;
    // Only delete the exact source of the committed migration. This frees WebView space for settings.
    for (const key of legacyKeys) {
      try {
        const value = localStorage.getItem(key);
        if (value !== null && marker.sources[key] === await sourceDigest(value) && localStorage.getItem(key) === value) {
          localStorage.removeItem(key);
        }
      } catch {
        // A WebView cleanup failure leaves an extra source copy without interrupting SQLite reads.
      }
    }
  }

  async write(batch: string, rows: Iterable<HistoryRow>) {
    const upload = crypto.randomUUID();
    await request('start', { batch, upload });
    let buffer = '';
    let bytes = 0;
    const flush = async () => {
      await request('append', { batch, upload, data: buffer });
      buffer = '';
      bytes = 0;
    };
    for (const row of rows) {
      const line = JSON.stringify(row) + '\n';
      // Worst case four UTF-8 bytes per code point. Never split a surrogate pair.
      for (let start = 0; start < line.length;) {
        let end = Math.min(start + inlineBytes / 4, line.length);
        const last = line.charCodeAt(end - 1);
        if (end < line.length && last >= 0xd800 && last <= 0xdbff) --end;
        const chunk = line.slice(start, end);
        const size = encoder.encode(chunk).length;
        if (bytes + size > inlineBytes) await flush();
        buffer += chunk;
        bytes += size;
        start = end;
      }
    }
    if (buffer) await flush();
    if (!await this.commit(batch, upload)) throw new Error('Android history did not acknowledge the transaction.');
  }

  discard(batch: string) { return request('discard', { batch }); }

  async commit(batch: string, upload?: string) {
    const result = await request<{ committed: boolean }>('commit', { batch, upload });
    return result.committed;
  }

  async record<T>(kind: Kind, scope: string, key: string | number, expectedSize?: number): Promise<T | undefined> {
    const decoder = new TextDecoder('utf-8', { fatal: true });
    let json = '';
    for (let offset = 0;;) {
      const result = await request<{ size?: number; chunk?: string }>('record', { kind, scope, key: String(key), offset });
      if (result.size === undefined && offset === 0 && expectedSize === undefined) return;
      if (result.size === undefined || (expectedSize ??= result.size) !== result.size || !result.chunk) {
        throw new Error('An Android history record changed or could not be read.');
      }
      const bytes = Uint8Array.from(atob(result.chunk), value => value.charCodeAt(0));
      offset += bytes.length;
      if (offset > expectedSize) throw new Error('Android history record size did not match.');
      json += decoder.decode(bytes, { stream: offset < expectedSize });
      if (offset === expectedSize) return JSON.parse(json) as T;
    }
  }

  private async page<T>(kind: Kind, scope: string, before?: Cursor): Promise<Page<T>> {
    const { rows, more, total } = await request<WirePage>('page', { kind, scope, before });
    const items: T[] = [];
    for (const row of rows) {
      const item = row.json === undefined ? await this.record<T>(kind, scope, row.key, row.size) : JSON.parse(row.json) as T;
      if (item === undefined) throw new Error('An Android history record is missing.');
      items.push(item);
    }
    const last = rows[rows.length - 1];
    return { items, total, next: more && last ? [last.order, last.key] : undefined };
  }

  session(id: string) {
    const legacy = this.fallback?.sessions.find(session => session.id === id);
    return this.fallback ? Promise.resolve(legacy && sessionMeta(legacy))
      : this.record<AndroidSession>('session', '', id);
  }

  sessions(before?: Cursor) {
    return this.fallback ? Promise.resolve(legacyPage(this.fallback.sessions.map(sessionMeta),
      session => [Date.parse(session.updatedAt) || 0, session.id], before)) : this.page<AndroidSession>('session', '', before);
  }

  messages(id: string, before?: Cursor) {
    return this.fallback ? Promise.resolve(legacyPage(this.fallback.sessions.find(session => session.id === id)?.messages ?? [],
      (message, index) => [index + 1, message.id], before)) : this.page<ChatMessage>('message', id, before);
  }

  edits(session: string, ids: number[]) {
    return this.fallback ? Promise.resolve(this.fallback.sessions.find(item => item.id === session)?.editDetails?.filter(edit => ids.includes(edit.id)) ?? [])
      : Promise.all(ids.map(id => this.record<EditDetail>('edit', session, id))).then(items => items.filter(item => item !== undefined));
  }

  runs(session: string | null, before?: Cursor) {
    return this.fallback ? Promise.resolve(legacyPage(this.fallback.runs.filter(run => run.sessionId === session).map(({ events: _events, ...run }) => run),
      run => [run.startedAt, run.runId], before)) : this.page<HistoryRun>('run', runScope(session), before);
  }

  async activity(session: string | null, runId: string, before?: number) {
    const cursor: Cursor | undefined = before === undefined ? undefined : [before, ''];
    if (this.fallback) {
      const run = this.fallback.runs.find(item => item.runId === runId && item.sessionId === session);
      if (!run) return null;
      const { events, ...summary } = run;
      return { ...summary, ...activityEventPage(events, before) };
    }
    const run = await this.record<HistoryRun>('run', runScope(session), runId);
    if (!run) return null;
    const page = await this.page<RunActivityEvent>('event', runId, cursor);
    return { ...run, events: page.items.reverse(), hasEarlier: Boolean(page.next) };
  }

  delete(sessionId: string) {
    return request('delete', { sessionId });
  }
}
