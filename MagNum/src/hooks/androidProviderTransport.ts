import { invoke } from '@tauri-apps/api/core';
import type {
  AndroidPreviewRange, AndroidPreviewWindow, AndroidWorkspaceStatus, AndroidWorkspaceWait, AndroidEffectOutcome, AndroidExecutionState, AndroidReview, AndroidReviewDecision, AndroidReviewTarget,
  AndroidRunCheckpoint, AndroidRunCompletion, AndroidRunIdentity, AndroidTurnBinding,
  ChatMessage, EditDetail, FileNode, RunActivity, SessionSnapshot
} from '../types';
import { androidAgent, agentPrompt, editDetail, errorMessage, parseDecision, proposedEdits } from './androidAgent.ts';
import type { AndroidTool, Decision, Edit } from './androidAgent.ts';

import { AndroidChatHistory, activityEventPage, activityRows, historyRow, mergeHistoryPage, storageNotice } from './androidChatHistory.ts';
import type { AndroidSession, Cursor, HistoryRow, HistoryRun } from './androidChatHistory.ts';
import { LocalRunActivity } from './localRunActivity.ts';

export type ChatTransport = Pick<WebSocket, 'readyState' | 'send' | 'close' | 'onopen' | 'onmessage' | 'onclose'>;

type Session = AndroidSession;
type ProviderDocument = Omit<AndroidTurnBinding, 'turnId'>;
type BrowserState = Partial<AndroidTurnBinding> & {
  state: string; detail?: string; busy?: boolean; text?: string; code?: string; rawText?: string;
  presented?: boolean; observed?: boolean; adopted?: boolean; pendingBinding?: boolean;
};
type NativeStatus = { phase: 'released' | 'active' | 'preparing' | 'busy' | 'stop_requested' | 'settling'; runId?: string; ownerId?: string };
type Action = {
  action: string;
  navigationId?: number;
  sessionId?: string;
  requestId?: string;
  prompt?: string;
  deepThink?: boolean;
  attachments?: unknown[];
  skill?: string;
  path?: string;
  filename?: string;
  workspaceGeneration?: number;
  range?: AndroidPreviewRange;
  commandId?: string;
  runId?: string;
  proposalId?: string;
  editIds?: number[];
  before?: Cursor | number;
  activityRunId?: string;
  autoApplyPatch?: boolean;
  autoApproveCommand?: boolean;
};
type WorkspaceTree = { tree: FileNode[]; name: string; truncated?: boolean };
type PreviewRequest = {
  filename: string;
  requestId: string;
  workspaceGeneration: number;
  range: AndroidPreviewRange;
  deadline: number;
};
type FolderSelection = { path: string; flags?: number };
type FolderRequest = FolderSelection & { deadline: number };
type Run = {
  id: string;
  workspace: string;
  folder: string;
  sessionId: string;
  deadline: number;
  turnDeadline?: number;
  ioDeadline?: number;
  abort: AbortController;
  stopRequested: boolean;
  finalizing?: boolean;
  checkpoint: AndroidRunCheckpoint;
  journalWrite: Promise<void>;
  messages: ChatMessage[];
  edits: EditDetail[];
  partial?: string;
  saved: { messages: number; edits: number; events: number };
  turn?: AndroidTurnBinding;
  pendingPath?: string;
  conversation: ProviderDocument;
  providerPending: boolean;
  status: string;
  reviewExpired?: boolean;
  approval?: {
    proposal: AndroidReview;
    checking?: boolean;
    verification?: Promise<void>;
    timer: ReturnType<typeof setTimeout>;
    resolve: (outcome: AndroidReviewDecision) => void;
  };
};

type PendingHistory = {
  session: Session;
  prompt: ChatMessage;
  notice: ChatMessage;
  completion: AndroidRunCompletion;
  messages?: ChatMessage[];
  edits?: EditDetail[];
  activity?: RunActivity;
};

type ToolResult = {
  success?: boolean;
  details?: { file: string; success: boolean; message: string; edit?: Omit<Edit, 'file'> }[];
  effect?: AndroidEffectOutcome;
  error?: string;
  message?: string;
  exitCode?: number;
  status?: string;
  output?: string;
};

const systemPrompt = `# MAGNUM — SOFTWARE ENGINEERING ASSISTANT

You are MagNum, a practical software engineering assistant. Follow the user's requested scope. Answer direct questions directly. For coding tasks, give concrete implementation steps, usable code or a focused patch, and a way to verify it. Preserve unrelated behavior, make assumptions explicit, and use the user's language. Keep explanations concise.

This conversation runs in MagNum for Android. Work from the code and context the user shares. Ask for the specific missing snippet or error when it is needed. Explain how to run checks without claiming to have opened local files, changed a workspace, or executed commands. Return the answer in ordinary Markdown.`;

const workspaceKey = 'magnum_android_workspace';
const lastChatKey = 'magnum_last_chat_deepseek';
const reviewOwnerKey = 'magnum_android_pending_review_owner';
const promptLimit = 65_000;
const providerTimeout = 6_000;
const workspaceWait = 15_000;
const workspaceBusyError = 'MAGNUM_WORKSPACE_UI_BUSY';
const toolTimeout = 30_000;
const turnTimeout = 180_000;
const conversationPath = /^\/(?:a\/)?chat\/(?:s\/)?[\w-]+$/;
const newPath = (path: string) => path === '/' || /^\/a\/chat\/?$/.test(path);
const reviewTimeout = 5 * 60_000;
const expiryMessage = 'Android approval expired after five minutes. The operation was blocked. Start a new run to try again.';
const lostOwnerMessage = 'Android closed while waiting for review. The operation was blocked. Start a new run to try again.';
const pause = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));
const page = <T = BrowserState>(operation: string, fields: Record<string, unknown> = {}) =>
  invoke<T>('plugin:android-provider|provider', { request: { operation, ...fields } });

async function within<T>(pending: Promise<T>, deadline: number, signal?: AbortSignal): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let interrupt: (() => void) | undefined;
  try {
    const result = await Promise.race([pending, new Promise<never>((_, reject) => {
      interrupt = () => reject(signal?.reason || new Error('Android Stop requested.'));
      if (signal?.aborted) interrupt();
      else signal?.addEventListener('abort', interrupt, { once: true });
      timer = setTimeout(() => reject(new Error('Android did not return a result before the deadline.')),
        Math.max(0, deadline - Date.now()));
    })]);
    if (signal?.aborted) throw signal.reason || new Error('The Android operation was interrupted.');
    if (Date.now() >= deadline) throw new Error('Android returned a result after the deadline.');
    return result;
  } finally {
    clearTimeout(timer);
    if (interrupt) signal?.removeEventListener('abort', interrupt);
  }
}

function digest(value: string) {
  return crypto.subtle.digest('SHA-256', new TextEncoder().encode(value))
    .then(bytes => Array.from(new Uint8Array(bytes), byte => byte.toString(16).padStart(2, '0')).join(''));
}

function continuationMetadata(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(continuationMetadata);
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value)
    .filter(([key]) => !['content', 'text', 'output', 'edit'].includes(key))
    .map(([key, child]) => [key, continuationMetadata(child)]));
}

const journal = <T>(action: string, fields: Record<string, unknown> = {}) =>
  within(page<T>('journal', { action, ...fields }), Date.now() + providerTimeout);

function timestamp(ts: number) {
  return new Date(ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}

export class AndroidProviderTransport implements ChatTransport {
  readyState: ChatTransport['readyState'] = WebSocket.CONNECTING;
  onopen: ((event: Event) => void) | null = null;
  onmessage: ((event: MessageEvent<string>) => void) | null = null;
  onclose: ((event: CloseEvent) => void) | null = null;

  private history = new AndroidChatHistory();
  private historyLoad?: Promise<boolean>;
  private storageError = '';
  private selectedId = localStorage.getItem(lastChatKey) || undefined;
  private current?: Session;
  private catalogVersion = 0;
  private catalogNext?: Cursor;
  private contentVersion = 0;
  private activity = new LocalRunActivity(true);
  private unsettled = new Map<string, PendingHistory>();
  private timer?: ReturnType<typeof setTimeout>;
  private viewVersion = 0;
  private navigationId = 0;
  private access = '';
  private statusDetail = '';
  private statusKey = '';
  private checkDeadline = 0;
  private needsRestore = false;
  private run?: Run;
  private workspace = '';
  private folder = '';
  private workspaceVersion = 0;
  private treeTruncated = false;
  // UI waiters can expire while Android still owns the serialized SAF worker.
  private workspaceCall?: { deadline: number };
  private workspaceTimer?: ReturnType<typeof setTimeout>;
  private picker?: object;
  private pendingFolder?: FolderRequest;
  private retryFolder?: FolderSelection;
  private workspaceStatus: AndroidWorkspaceStatus = { busy: false };
  private pendingPreview?: PreviewRequest;
  private tools: AndroidTool[] = [];
  private nextEditId = Date.now() * 1000;
  private tree: FileNode[] = [];
  private revision = 0;
  private notice = '';
  private completion: AndroidRunCompletion | null = null;
  private recovering = true;
  private recoveringNow = false;
  private recoveryTimer?: ReturnType<typeof setTimeout>;
  private recoveryStarted = Date.now();
  private cleanupNotice = '';
  private cleanup?: { ownerId: string; runId: string };
  private ownerId = crypto.randomUUID();
  private readyDocument?: ProviderDocument;

  constructor() {
    queueMicrotask(() => {
      if (this.readyState === WebSocket.CLOSED) return;
      this.readyState = WebSocket.OPEN;
      this.onopen?.(new Event('open'));
      void this.loadHistory();
      void this.recover();
      void this.restoreWorkspace();
    });
  }

  close() {
    this.readyState = WebSocket.CLOSED;
    clearTimeout(this.timer);
    clearTimeout(this.workspaceTimer);
    clearTimeout(this.recoveryTimer);
    if (this.run) this.stopRun(this.run);
  }

  private emit(event: string, fields: Record<string, unknown> = {}) {
    if (this.activity.receive({ event, ...fields, android: true })) this.emit('run_activity_changed');
    if (this.readyState !== WebSocket.OPEN) return;
    this.onmessage?.(new MessageEvent('message', { data: JSON.stringify({ event, ...fields }) }));
  }

  private loadHistory() {
    return this.historyLoad ??= this.history.open().then(() => true, error => {
      this.failStorage(error);
      return false;
    });
  }

  private failStorage(error: unknown) {
    this.storageError = storageNotice(error);
    this.publishState();
  }

  private async recover() {
    if (!this.recovering || this.recoveringNow || this.readyState !== WebSocket.OPEN) return;
    this.recoveringNow = true;
    clearTimeout(this.recoveryTimer);
    let retry = false;
    try {
      const available = await this.loadHistory();
      let status = await this.native('status');
      let after: string | undefined;
      let journalFault = false;
      let historyChanged = false;
      do {
        const snapshot: { records: AndroidRunCheckpoint[]; next?: string; unreadable?: string } = await journal('list', { after });
        if (this.readyState !== WebSocket.OPEN) return;
        after = snapshot.next || undefined;
        if (snapshot.unreadable) {
          journalFault = true;
          this.failStorage(new Error('An Android run checkpoint could not be read. It remains on the device.'));
        }
        for (const record of snapshot.records) {
          if (!this.validCheckpoint(record)) {
            journalFault = true;
            this.failStorage(new Error('An Android run checkpoint could not be validated. It remains on the device.'));
            continue;
          }
          if (this.cleanup && (record.runId !== this.cleanup.runId || record.ownerId !== this.cleanup.ownerId)) continue;
          // End only the retired key. Recovery never clicks the provider or applies a tool.
          status = await this.native('end', { ownerId: record.ownerId, runId: record.runId });
          const changed = await this.recoverRecord(record, available, status.phase === 'released' ||
            status.runId !== record.runId || status.ownerId !== record.ownerId);
          historyChanged ||= Boolean(changed);
        }
      } while (after);
      if (this.cleanup && status.runId === this.cleanup.runId && status.ownerId === this.cleanup.ownerId) {
        status = await this.native('end', this.cleanup);
      }
      const legacy = this.cleanup ? null : localStorage.getItem(reviewOwnerKey);
      if (legacy && status.runId === legacy && status.ownerId) {
        status = await this.native('end', { runId: legacy, ownerId: status.ownerId });
      }
      if (legacy && status.phase === 'released') {
        this.notice ||= lostOwnerMessage;
        localStorage.removeItem(reviewOwnerKey);
      }
      if (historyChanged) {
        ++this.contentVersion;
        this.emit('run_activity_changed');
        if (status.phase !== 'released') void this.showSession(this.viewVersion);
      }
      if (status.phase !== 'released') throw new Error('Native run retained');
      this.cleanup = undefined;
      this.cleanupNotice = '';
      this.recovering = journalFault || !available || this.unsettled.size > 0;
      if (!this.recovering) {
        this.storageError = '';
        void this.open(this.selectedId, this.navigationId, false);
      } else {
        this.report('busy');
      }
      this.publishState();
      void this.list();
    } catch {
      if (this.readyState !== WebSocket.OPEN) return;
      retry = true;
      this.cleanupNotice = Date.now() - this.recoveryStarted < 12_000
        ? 'Android is waiting for the previous run to settle. Sending is paused.'
        : 'Android still cannot confirm cleanup. Wait, or force-stop MagNum in Android Settings and reopen it. Check DeepSeek and the original folder before retrying.';
      this.report('busy', this.cleanupNotice);
      this.publishState();
    } finally {
      this.recoveringNow = false;
      if (retry && this.readyState === WebSocket.OPEN) this.recoveryTimer = setTimeout(() => void this.recover(), 2_000);
    }
  }

  private validCheckpoint(record: AndroidRunCheckpoint) {
    return record?.version === 1 && Number.isSafeInteger(record.revision) && record.revision > 0 &&
      [record.runId, record.ownerId, record.sessionId, record.requestId].every(id => typeof id === 'string' && id.length > 0) &&
      typeof record.prompt === 'string' && Number.isSafeInteger(record.startedAt) &&
      Math.abs(record.startedAt) <= 8.64e15 && typeof record.workspace?.path === 'string' &&
      typeof record.workspace.name === 'string' && ['unsubmitted', 'unknown', 'observed'].includes(record.promptStatus) &&
      (!record.completion || (record.completion.runId === record.runId && record.completion.sessionId === record.sessionId));
  }

  private async hasReceipt(record: AndroidRunCheckpoint) {
    const receipt = await this.history.record<{ sessionId: string; requestId: string; revision: number }>('receipt', '', record.runId);
    if (receipt && (receipt.sessionId !== record.sessionId || receipt.requestId !== record.requestId ||
        receipt.revision !== record.revision)) throw new Error('The Android history receipt does not match its run checkpoint.');
    return Boolean(receipt);
  }

  private async recoverRecord(record: AndroidRunCheckpoint, available: boolean, released: boolean) {
    const previous = this.unsettled.get(record.runId);
    const completion: AndroidRunCompletion = { ...(previous?.completion ?? record.completion ?? {
      runId: record.runId, sessionId: record.sessionId, workspace: record.workspace, requestId: record.requestId,
      promptStatus: record.promptStatus, outcome: 'interrupted', stop: record.stopRequested ? 'requested' : 'none',
      message: this.recoveryMessage(record)
    }), requestId: record.requestId, promptStatus: record.promptStatus };
    if (record.reviewPending && record.sessionId === this.selectedId) this.notice ||= completion.message || '';
    try {
      if (!available) throw new Error('The run could not be written to Android history.');
      const alreadyCommitted = await this.hasReceipt(record);
      if (!alreadyCommitted) {
        await this.history.commit(`progress-${record.runId}`);
        if (!await this.history.commit(record.runId)) {
          if (completion.outcome === 'completed' && !previous?.messages?.length) {
            completion.outcome = 'interrupted';
            completion.message = 'Android interrupted this run before its reply and Activity were saved. Check the original DeepSeek conversation.';
          }
          const session = await this.resolveSession(record);
          await this.commitTerminal(record, session, completion, previous?.messages ?? [], previous?.edits, previous?.activity);
        }
      }
      if (!await this.hasReceipt(record)) throw new Error('Android history could not confirm the run receipt.');
      this.unsettled.delete(record.runId);
      this.discardStaging(record.runId);
      if (released) {
        await journal('remove', { runId: record.runId, previousRevision: record.revision }).catch(() => {});
      }
      return !alreadyCommitted || Boolean(previous);
    } catch (error) {
      const session = previous?.session ?? this.sessionFor(record);
      const message = [completion.message, 'The run reply and Activity could not be confirmed in storage. Retry storage or check the original DeepSeek conversation.'].filter(Boolean).join(' ');
      this.unsettled.set(record.runId, { session, prompt: this.promptFor(record), notice: this.interruption(record, message),
        completion, messages: previous?.messages, edits: previous?.edits, activity: previous?.activity });
      this.emit('run_activity_changed');
      if (this.selectedId === record.sessionId) this.emitUnsettled(record.sessionId);
      if (available) this.failStorage(error);
    }
  }

  private discardStaging(runId: string) {
    for (const batch of [runId, `progress-${runId}`]) void this.history.discard(batch).catch(() => {});
  }

  private native(action: string, key?: { ownerId: string; runId: string }) {
    return within(androidAgent<NativeStatus>(action, key), Date.now() + providerTimeout);
  }

  private write(run: Run, update: Partial<AndroidRunCheckpoint> = {}) {
    const next = run.journalWrite.then(async () => {
      const previousRevision = run.checkpoint.revision;
      const record = { ...run.checkpoint, ...update, revision: previousRevision + 1 };
      await journal('put', { runId: run.id, previousRevision, record });
      run.checkpoint = record;
    });
    run.journalWrite = next;
    return next;
  }

  private sessionFor(record: AndroidRunCheckpoint, existing?: Session): Session {
    const session = existing ?? { id: record.sessionId, title: record.prompt.slice(0, 70),
      updatedAt: new Date(record.startedAt).toISOString(), provider: 'deepseek' };
    return { ...session, path: session.path || record.conversationPath,
      ...(record.promptStatus === 'observed' ? { systemPromptSent: true, workspacePath: record.workspace.path || undefined } : {}) };
  }

  private async resolveSession(record: AndroidRunCheckpoint) {
    return this.sessionFor(record, await this.history.session(record.sessionId));
  }

  private promptFor(record: AndroidRunCheckpoint, saved?: ChatMessage): ChatMessage {
    return { ...(saved ?? { id: record.requestId, role: 'user', text: record.prompt, ts: record.startedAt,
      timestamp: timestamp(record.startedAt) }), androidSubmission: record.promptStatus,
      androidContinuation: record.continuation ?? saved?.androidContinuation, androidEffect: record.effect };
  }

  private interruption(record: AndroidRunCheckpoint, text: string): ChatMessage {
    return { id: `android-run-${record.runId}`, role: 'agent', text, isError: true,
      ts: record.startedAt, androidEffect: record.effect };
  }

  private async commitTerminal(record: AndroidRunCheckpoint, session: Session, completion: AndroidRunCompletion,
                               messages: ChatMessage[], edits: EditDetail[] = [], active?: RunActivity) {
    const savedPrompt = await this.history.record<ChatMessage>('message', session.id, record.requestId);
    const savedActivity = await this.history.record<HistoryRun>('run', session.id, record.runId);
    const summary: HistoryRun = { ...savedActivity, runId: record.runId, sessionId: session.id,
      provider: 'deepseek', workspace: record.workspace.path, startedAt: savedActivity?.startedAt ?? record.startedAt,
      endedAt: savedActivity?.endedAt ?? Date.now(), step: completion.message ?? '',
      outcome: completion.outcome, androidCompletion: completion, androidEffect: record.effect };
    const notice = completion.message ? this.interruption(record, completion.message) : undefined;
    if (notice) {
      const saved = await this.history.record<ChatMessage>('message', session.id, notice.id);
      if (saved?.ts !== undefined) notice.ts = saved.ts;
    }
    const rows = this.chatRows(session, this.promptFor(record, savedPrompt), notice ? [...messages, notice] : messages, edits);
    rows.push(...activityRows(summary, active?.events ?? []),
      historyRow('receipt', '', record.runId, { sessionId: session.id, requestId: record.requestId, revision: record.revision }));
    await this.history.write(record.runId, rows);
  }

  private chatRows(session: Session, prompt: ChatMessage, messages: ChatMessage[], edits: EditDetail[]): HistoryRow[] {
    return [historyRow('session', '', session.id, session, Date.parse(session.updatedAt) || 0),
      ...[prompt, ...messages].map(message => historyRow('message', session.id, message.id, message)),
      ...edits.map(edit => historyRow('edit', session.id, edit.id, edit, edit.id))];
  }

  private recoveryMessage(record: AndroidRunCheckpoint) {
    if (record.effect?.outcome === 'unknown') {
      return record.effect.kind === 'submit'
        ? 'DeepSeek submission is unconfirmed. Inspect the original conversation before deciding whether to send again.'
        : `Android could not confirm ${record.effect.action || 'the workspace operation'}. Inspect the original folder before retrying.`;
    }
    if (record.reviewPending) return lostOwnerMessage;
    return record.promptStatus === 'unsubmitted'
      ? 'Android closed before sending this prompt.'
      : 'Android interrupted this run. Check the original conversation and folder before continuing.';
  }

  private identity(run: Run): AndroidRunIdentity {
    return { runId: run.id, sessionId: run.sessionId ?? null, workspace: { path: run.workspace, name: run.folder } };
  }

  private sendState(openReview = false) {
    const state: Omit<AndroidExecutionState, 'event'> = {
      revision: this.revision,
      run: this.run ? this.identity(this.run) : null,
      review: this.run?.approval?.proposal ?? null,
      status: this.run?.status ?? '',
      notice: this.storageError || this.cleanupNotice || this.notice,
      storageError: this.storageError || undefined,
      cleanupPending: this.recovering,
      completion: this.completion,
      openReview
    };
    this.emit('android_execution_state', state);
  }

  private publishState(openReview = false) {
    if (this.run && this.activity.reconcileAndroid(this.identity(this.run), this.run.approval?.proposal ?? null, this.run.status)) {
      this.emit('run_activity_changed');
    }
    ++this.revision;
    this.sendState(openReview);
  }

  private runStatus(run: Run, text: string) {
    run.status = text;
    this.emit('agent_status', { runId: run.id, text });
  }

  private restoreView() {
    void this.showSession(this.viewVersion);
    void this.list();
    this.emit('android_provider_status', { status: this.access || 'checking', detail: this.statusDetail });
    this.publishWorkspace();
    this.refreshWorkspaceWaits();
    this.emit('android_workspace_status', { ...this.workspaceStatus });
    this.emit('android_workspace_capabilities', { tools: this.tools });
    this.sendState();
  }

  private async list(before?: Cursor, deletedSessionId?: string) {
    if (before && (!this.catalogNext || before[0] !== this.catalogNext[0] || before[1] !== this.catalogNext[1])) return;
    const version = before ? this.catalogVersion : ++this.catalogVersion;
    if (!before) this.catalogNext = undefined;
    try {
      await this.loadHistory();
      const page = await this.history.sessions(before);
      if (version !== this.catalogVersion) return;
      const pending = [...this.unsettled.values()].map(item => item.session);
      if (this.run && this.current?.id === this.run.sessionId) pending.unshift(this.current);
      const result = mergeHistoryPage(page, pending, session => [Date.parse(session.updatedAt) || 0, session.id], before);
      this.catalogNext = result.next;
      this.emit('sessions_list', {
        sessions: result.items.map(({ id, title, provider, updatedAt }) => ({ id, title, provider, updatedAt })),
        deletedSessionId, currentSessionId: this.selectedId, androidAppend: Boolean(before), next: result.next
      });
    } catch (error) {
      if (version === this.catalogVersion) this.failStorage(error);
    }
  }

  private remember() {
    try {
      if (this.selectedId) localStorage.setItem(lastChatKey, this.selectedId);
      else localStorage.removeItem(lastChatKey);
    } catch (error) {
      this.failStorage(error);
    }
  }

  private emitMessage(sessionId: string, message: ChatMessage) {
    if (this.selectedId === sessionId) this.emit('android_message_upsert', { sessionId, message, navigationId: this.navigationId });
  }

  private emitUnsettled(sessionId: string) {
    for (const item of this.unsettled.values()) {
      if (item.session.id !== sessionId) continue;
      this.emitMessage(sessionId, item.prompt);
      for (const message of item.messages ?? []) this.emitMessage(sessionId, message);
      this.emitMessage(sessionId, item.notice);
    }
  }

  private emitPartial() {
    const run = this.run;
    if (run?.partial && this.selectedId === run.sessionId) {
      this.emit('agent_streaming', { runId: run.id, sessionId: run.sessionId, navigationId: this.navigationId, text: run.partial });
    }
  }

  private async showSession(version: number, before?: Cursor): Promise<void> {
    const id = this.selectedId;
    const revision = this.contentVersion;
    const navigationId = this.navigationId;
    try {
      await this.loadHistory();
      const session = id ? await this.history.session(id) ?? this.current ??
        [...this.unsettled.values()].find(item => item.session.id === id)?.session : undefined;
      const page = id && session ? await this.history.messages(id, before) : undefined;
      if (version !== this.viewVersion || id !== this.selectedId) return;
      if (!before && revision !== this.contentVersion) return this.showSession(version);
      if (!before) this.current = session;
      const snapshot: (SessionSnapshot & Pick<Session, 'path' | 'systemPromptSent'>) | undefined = session && { id: session.id, title: session.title,
        updatedAt: session.updatedAt, workspacePath: session.workspacePath, provider: session.provider,
        path: session.path, systemPromptSent: session.systemPromptSent,
        messages: page?.items.reverse() ?? [], hasMore: Boolean(page?.next), totalMessageCount: page?.total };
      // Yield the new page as a snapshot. The live stream is emitted separately and scoped to its run.
      this.emit(before ? 'older_messages_loaded' : 'session_loaded', { session: snapshot, navigationId, next: page?.next });
      if (!before && id) {
        if (this.run?.sessionId === id) {
          this.emitMessage(id, this.promptFor(this.run.checkpoint));
          for (const message of this.run.messages.slice(this.run.saved.messages)) this.emitMessage(id, message);
          this.emitPartial();
        }
        this.emitUnsettled(id);
      }
    } catch (error) {
      if (version !== this.viewVersion) return;
      this.failStorage(error);
      this.emit('android_history_page_error', { navigationId });
    }
  }

  private async open(id?: string, navigationId = this.navigationId, remember = true) {
    const version = ++this.viewVersion;
    clearTimeout(this.timer);
    if (id !== this.selectedId) this.current = undefined;
    this.selectedId = id;
    this.navigationId = navigationId;
    this.needsRestore = false;
    if (remember) this.remember();
    await this.showSession(version);
    if (version !== this.viewVersion || this.readyState !== WebSocket.OPEN) return;
    if (this.recovering) {
      this.report('busy', this.storageError ? '' : this.cleanupNotice || 'Checking Android run cleanup…');
      return;
    }
    if (this.run) {
      this.report('busy', 'The current DeepSeek run is still active.');
      return;
    }
    this.report('checking');
    this.readyDocument = undefined;
    try {
      // A completed run can still be open in the native viewing dialog.
      for (;;) {
        const result = await within(page('navigate', { path: this.current?.path || '/' }), Date.now() + providerTimeout);
        if (result?.state !== 'viewing') break;
        await pause(1200);
        if (version !== this.viewVersion || this.readyState !== WebSocket.OPEN || this.run || this.recovering) return;
      }
    } catch {
      if (version === this.viewVersion) this.report('temporary', 'The Android provider browser could not open.');
    }
    if (version !== this.viewVersion) return;
    this.checkDeadline = Date.now() + 20000;
    void this.check(version);
  }

  private report(status: string, detail = '') {
    this.access = status;
    this.statusDetail = detail;
    const key = JSON.stringify([status, detail, this.navigationId]);
    if (key === this.statusKey) return;
    this.statusKey = key;
    this.emit('android_provider_status', { status, detail, navigationId: this.navigationId });
  }

  private applyStatus(result: BrowserState) {
    this.readyDocument = undefined;
    if (result.state === 'ready') {
      const expected = this.current?.path;
      if (this.current && !expected) {
        this.report('missing', 'This chat has no saved DeepSeek conversation. Start a new chat to continue.');
      } else if (expected && result.path !== expected) {
        this.report('missing');
      } else if (!this.current && (!result.path || !newPath(result.path))) {
        this.report('temporary', 'Open a new DeepSeek conversation to send from MagNum.');
      } else if (result.path && result.viewId && result.documentId && result.routeId) {
        this.readyDocument = { path: result.path, viewId: result.viewId, documentId: result.documentId, routeId: result.routeId };
        this.report(result.busy ? 'busy' : 'ready', result.busy ? 'DeepSeek is finishing a reply.' : '');
      } else {
        this.report('temporary', 'Android could not identify the DeepSeek page.');
      }
    } else if (result.state === 'sign_in') {
      this.needsRestore = true;
      this.report('sign_in');
    } else if (result.state === 'challenge') {
      this.report('challenge', 'Complete DeepSeek’s verification on its website.');
    } else if (result.state === 'loading' && Date.now() < this.checkDeadline) {
      this.report('checking');
    } else {
      this.report('temporary', result.detail || 'DeepSeek’s chat page did not become ready.');
    }
  }

  private async check(version: number) {
    if (this.readyState !== WebSocket.OPEN || version !== this.viewVersion || this.run || this.recovering) return;
    try {
      const result = await within(page('status'), Date.now() + providerTimeout);
      if (version !== this.viewVersion || this.run || this.recovering) return;
      if (result.state === 'ready' && !result.presented && this.needsRestore && result.path !== this.current?.path) {
        this.needsRestore = false;
        this.checkDeadline = Date.now() + 20000;
        this.report('checking');
        await page('navigate', { path: this.current?.path || '/' });
      } else {
        if (result.state === 'ready' && !result.presented) this.needsRestore = false;
        this.applyStatus(result);
      }
    } catch {
      if (version === this.viewVersion) this.report('temporary', 'The Android provider browser is unavailable.');
    }
    if (this.readyState === WebSocket.OPEN && version === this.viewVersion && !this.run && !this.recovering) {
      this.timer = setTimeout(() => void this.check(version), 1200);
    }
  }

  private async restoreWorkspace() {
    const saved = localStorage.getItem(workspaceKey) || '';
    if (saved.startsWith('content://')) this.inspectWorkspace({ path: saved });
    try {
      this.tools = (await androidAgent<{ tools: AndroidTool[] }>('capabilities')).tools;
    } catch {
      this.tools = [];
    } finally {
      this.emit('android_workspace_capabilities', { tools: this.tools });
    }
  }

  private publishWorkspace() {
    this.emit('workspace_loaded', {
      path: this.workspace, name: this.folder, tree: this.tree,
      truncated: this.treeTruncated, workspaceGeneration: this.workspaceVersion
    });
  }

  private selectWorkspace(path: string, { tree, name, truncated }: WorkspaceTree) {
    localStorage.setItem(workspaceKey, path);
    ++this.workspaceVersion;
    this.pendingPreview = undefined;
    this.workspace = path;
    this.folder = name;
    this.tree = tree;
    this.treeTruncated = Boolean(truncated);
    this.publishWorkspace();
  }

  private reportWorkspace(status: AndroidWorkspaceStatus) {
    this.workspaceStatus = status;
    this.emit('android_workspace_status', { ...status });
  }

  private async changeWorkspace(action: Action) {
    if (action.action === 'close_folder') {
      this.pendingFolder = this.retryFolder = undefined;
      if (this.workspace) this.selectWorkspace('', { tree: [], name: '' });
      else localStorage.removeItem(workspaceKey);
      this.reportWorkspace({ busy: false });
      this.refreshWorkspaceWaits();
      return;
    }
    // Keep the picker invocation reserved even when Close superseded its result.
    if (this.picker || this.pendingFolder) return;
    if (action.action === 'retry_folder') {
      if (this.retryFolder) this.inspectWorkspace(this.retryFolder);
      return;
    }
    if (this.workerExpired()) {
      this.reportWorkspace({ busy: false, wait: 'blocked', retry: Boolean(this.retryFolder) });
      return;
    }
    const picker = this.picker = {};
    this.reportWorkspace({ busy: true, picking: true });
    try {
      const selection = await androidAgent<Partial<FolderSelection>>('pick_folder');
      if (this.picker !== picker || !this.workspaceStatus.picking || this.readyState !== WebSocket.OPEN) return;
      if (selection.path) this.inspectWorkspace({ path: selection.path, flags: selection.flags });
      else this.reportWorkspace({ busy: false, retry: Boolean(this.retryFolder) });
    } catch (error) {
      if (this.picker === picker && this.workspaceStatus.picking) {
        this.reportWorkspace({ busy: false, message: errorMessage(error), retry: Boolean(this.retryFolder) });
      }
    } finally {
      this.picker = undefined;
    }
  }

  private workerExpired() {
    return this.workspaceCall !== undefined && Date.now() >= this.workspaceCall.deadline;
  }

  private workspaceDeadline() {
    // A new selection cannot extend the time spent waiting for the occupied worker.
    return Math.min(Date.now() + workspaceWait, this.workspaceCall?.deadline ?? Infinity);
  }

  private inspectWorkspace(selection: FolderSelection) {
    this.retryFolder = selection;
    if (this.workerExpired()) {
      this.reportWorkspace({ busy: false, wait: 'blocked', retry: true });
      return;
    }
    this.pendingFolder = { ...selection, deadline: this.workspaceDeadline() };
    this.reportWorkspace({ busy: true });
    this.refreshWorkspaceWaits();
  }

  private inspectFile(action: Action) {
    const { filename, requestId, workspaceGeneration, range } = action;
    if (!this.workspace || !filename || !requestId || !range || workspaceGeneration !== this.workspaceVersion) return;
    const request = { filename, requestId, workspaceGeneration, range, deadline: this.workspaceDeadline() };
    if (this.workerExpired()) {
      this.pendingPreview = undefined;
      this.refreshWorkspaceWaits();
      this.finishPreview(request, { wait: 'blocked' });
      return;
    }
    this.pendingPreview = request;
    this.refreshWorkspaceWaits();
  }

  private finishPreview(request: PreviewRequest, result: { window: AndroidPreviewWindow } | { error: string } | { wait: AndroidWorkspaceWait }) {
    const { filename, requestId, workspaceGeneration } = request;
    this.emit('android_file_preview', { filename, requestId, workspaceGeneration, ...result });
  }

  private refreshWorkspaceWaits() {
    clearTimeout(this.workspaceTimer);
    if (this.readyState !== WebSocket.OPEN) return;
    const now = Date.now();
    if (this.pendingFolder && now >= this.pendingFolder.deadline) {
      this.pendingFolder = undefined;
      this.reportWorkspace({ busy: false, wait: 'timeout', retry: true });
    }
    if (this.pendingPreview && now >= this.pendingPreview.deadline) {
      const request = this.pendingPreview;
      this.pendingPreview = undefined;
      this.finishPreview(request, { wait: 'timeout' });
    }
    const deadline = Math.min(this.pendingFolder?.deadline ?? Infinity, this.pendingPreview?.deadline ?? Infinity);
    if (Number.isFinite(deadline)) {
      this.workspaceTimer = setTimeout(() => this.refreshWorkspaceWaits(), deadline - now);
    }
    if (this.workspaceCall) return;
    if (this.pendingFolder) void this.readWorkspace(this.pendingFolder);
    else if (this.pendingPreview) void this.readPreviews(this.pendingPreview);
  }

  private async readWorkspace(request: FolderRequest) {
    const { path, flags, deadline } = request;
    this.workspaceCall = request;
    try {
      const result = await androidAgent<WorkspaceTree>('inspect', { path, flags, deadline });
      if (this.pendingFolder !== request || Date.now() >= deadline || this.readyState !== WebSocket.OPEN) return;
      this.selectWorkspace(path, result);
      this.pendingFolder = undefined;
      this.retryFolder = undefined;
      this.reportWorkspace({ busy: false });
    } catch (error) {
      if (this.pendingFolder !== request || Date.now() >= deadline || this.readyState !== WebSocket.OPEN) return;
      this.pendingFolder = undefined;
      const message = errorMessage(error);
      this.reportWorkspace(message.includes(workspaceBusyError)
        ? { busy: false, wait: 'blocked', retry: true }
        : { busy: false, message, retry: true });
    } finally {
      this.workspaceCall = undefined;
      this.refreshWorkspaceWaits();
    }
  }

  private async readPreviews(request: PreviewRequest) {
    const { filename, range, deadline } = request;
    this.workspaceCall = request;
    try {
      const window = await androidAgent<AndroidPreviewWindow>('preview', {
        path: this.workspace, file: filename, ...range, deadline
      });
      if (this.pendingPreview === request && Date.now() < deadline) {
        this.pendingPreview = undefined;
        this.finishPreview(request, { window });
      }
    } catch (error) {
      if (this.pendingPreview === request && Date.now() < deadline) {
        this.pendingPreview = undefined;
        const message = errorMessage(error);
        this.finishPreview(request, message.includes(workspaceBusyError) ? { wait: 'blocked' }
          : { error: message || 'Android could not read the file.' });
      }
    } finally {
      this.workspaceCall = undefined;
      this.refreshWorkspaceWaits();
    }
  }

  private key(run: Run) {
    return { runId: run.id, ownerId: run.checkpoint.ownerId };
  }

  private assertLive(run: Run, deadline = run.deadline) {
    if (this.readyState !== WebSocket.OPEN || this.run !== run || run.stopRequested) throw new Error('Android Stop requested.');
    if (run.abort.signal.aborted) throw run.abort.signal.reason || new Error('The Android run was interrupted.');
    if (Date.now() >= deadline) throw new Error('The Android run or DeepSeek turn expired.');
  }

  private stopRun(run: Run) {
    if (run.stopRequested || run.reviewExpired || run.finalizing) return;
    run.stopRequested = true;
    run.abort.abort(new Error('Android Stop requested.'));
    this.settleReview(run, 'stopped');
    this.emit('stop_requested', { runId: run.id });
    void this.write(run, { stopRequested: true }).catch(error => this.failStorage(error));
    void this.native('stop', this.key(run)).catch(() => {});
    this.runStatus(run, 'Stop requested · confirming settlement…');
    this.publishState();
  }

  private async liveIO<T>(run: Run, pending: Promise<T>, deadline: number) {
    run.ioDeadline = deadline;
    try {
      return await within(pending, deadline, run.abort.signal);
    } finally {
      run.ioDeadline = undefined;
    }
  }

  private resumeRun() {
    const run = this.run;
    if (!run || run.stopRequested || run.reviewExpired) return;
    if (Date.now() >= Math.min(run.deadline, run.turnDeadline ?? Infinity, run.ioDeadline ?? Infinity)) {
      run.abort.abort(new Error('The Android run or DeepSeek turn expired while away.'));
      return;
    }
    const approval = run.approval;
    if (approval && !approval.checking) {
      void this.verifyReview(run, approval).catch(error => this.blockReview(run, approval.proposal, error));
    }
  }

  private async turnCall(run: Run, operation: string, turn: AndroidTurnBinding,
                         deadline: number, fields: Record<string, unknown> = {}) {
    this.assertLive(run, deadline);
    const expiresAt = Math.min(deadline, Date.now() + providerTimeout);
    const result = await this.liveIO(run, page(operation, { ...this.key(run), ...turn, ...fields, deadline: expiresAt }),
      expiresAt);
    this.assertLive(run, deadline);
    return result;
  }

  private bindingMatches(result: BrowserState, turn: AndroidTurnBinding) {
    return result.viewId === turn.viewId && result.documentId === turn.documentId && result.turnId === turn.turnId;
  }

  private sameRoute(result: BrowserState, turn: AndroidTurnBinding) {
    return this.bindingMatches(result, turn) && result.path === turn.path && result.routeId === turn.routeId;
  }

  private async observeSubmission(run: Run, session: Session, result: BrowserState) {
    const turn = run.turn!;
    if (!this.bindingMatches(result, turn)) throw new Error('The original DeepSeek page or turn changed.');
    let adopted: string | undefined;
    if (result.pendingBinding || run.pendingPath || !this.sameRoute(result, turn)) {
      if (run.conversation.path !== turn.path || !newPath(turn.path) || session.path ||
          !result.path || !conversationPath.test(result.path) ||
          result.routeId !== String(Number(turn.routeId) + 1) ||
          (run.pendingPath && run.pendingPath !== result.path)) {
        throw new Error('The original DeepSeek conversation changed. The run was interrupted.');
      }
      if (result.pendingBinding && !result.observed && !result.adopted &&
          (result.state === 'clicked' || result.state === 'waiting')) {
        run.pendingPath = result.path;
        return;
      }
      if (result.pendingBinding || !result.observed || !result.adopted) {
        throw new Error('The original DeepSeek conversation changed. The run was interrupted.');
      }
      adopted = result.path;
    }
    const effect = run.checkpoint.effect!;
    const firstTurn = run.checkpoint.promptStatus !== 'observed';
    if (!adopted && (!result.observed || effect.outcome === 'observed')) return;
    const next = adopted ? { ...turn, path: adopted, routeId: result.routeId! } : turn;
    await this.write(run, {
      turn: next, conversationPath: adopted || run.checkpoint.conversationPath,
      effect: { ...effect, outcome: 'observed' },
      promptStatus: firstTurn ? 'observed' : run.checkpoint.promptStatus
    });
    run.pendingPath = undefined;
    run.turn = run.conversation = next;
    Object.assign(session, this.sessionFor(run.checkpoint, session));
    if (this.selectedId === session.id) this.current = session;
    this.emitMessage(session.id, this.promptFor(run.checkpoint));
  }

  private async submit(run: Run, session: Session, prompt: string, deepThink?: boolean, origin?: string) {
    this.assertLive(run);
    if (prompt.length > promptLimit) {
      const effect = { kind: 'submit' as const, turnId: crypto.randomUUID(), outcome: 'unsubmitted' as const,
        action: origin, digest: await digest(prompt) };
      this.assertLive(run);
      await this.write(run, { effect });
      throw new Error(`The ${origin ? 'follow-up' : 'prompt with its instructions'} exceeded DeepSeek’s 65,000-character send limit (${prompt.length.toLocaleString()} characters) and was not sent.`);
    }
    const deadline = Math.min(run.deadline, Date.now() + turnTimeout);
    run.turnDeadline = deadline;
    const previousTurnId = run.turn?.turnId;
    const turn = { ...run.conversation, turnId: crypto.randomUUID() };
    const fields = { prompt, previousTurnId, ...(typeof deepThink === 'boolean' ? { deepThink } : {}) };
    this.runStatus(run, 'Sending to DeepSeek…');
    let filled = await this.turnCall(run, 'fill', turn, deadline, fields);
    for (let retry = 0; retry < 4 && filled.state === 'checking_thinking'; retry++) {
      await pause(150);
      filled = await this.turnCall(run, 'fill', turn, deadline, { ...fields, confirmThinking: true });
    }
    if (filled.state !== 'filled' || !this.sameRoute(filled, turn)) {
      throw new Error(filled.detail || 'DeepSeek could not prepare this prompt in its original conversation.');
    }

    const effect = { kind: 'submit' as const, turnId: turn.turnId, digest: await digest(prompt), action: origin };
    this.assertLive(run, deadline);
    run.turn = turn;
    for (let attempt = 0; attempt < 5; attempt++) {
      const firstTurn = run.checkpoint.promptStatus !== 'observed';
      await this.write(run, { turn, providerPending: true, effect: { ...effect, outcome: 'unknown' },
        promptStatus: firstTurn ? 'unknown' : run.checkpoint.promptStatus });
      this.emitMessage(session.id, this.promptFor(run.checkpoint));
      if (run.stopRequested || Date.now() >= deadline) {
        await this.write(run, { providerPending: false, effect: { ...effect, outcome: 'unsubmitted' },
          promptStatus: firstTurn ? 'unsubmitted' : run.checkpoint.promptStatus });
        this.assertLive(run, deadline);
      }
      run.providerPending = true;
      const response = await this.turnCall(run, 'submit', turn, deadline, { turnDeadline: deadline });
      if (response.state === 'clicked') {
        await this.observeSubmission(run, session, response);
        this.assertLive(run, deadline);
        return deadline;
      }
      if (!this.sameRoute(response, turn) || !['not_submitted', 'awaiting_send'].includes(response.state)) {
        throw new Error('DeepSeek did not confirm the original submission.');
      }
      run.providerPending = false;
      await this.write(run, { providerPending: false, effect: { ...effect, outcome: 'unsubmitted' },
        promptStatus: firstTurn ? 'unsubmitted' : run.checkpoint.promptStatus });
      if (response.state !== 'awaiting_send' || attempt === 4) break;
      await pause(150);
      this.assertLive(run, deadline);
    }
    throw new Error('DeepSeek did not accept the prompt.');
  }

  private async waitForReply(run: Run, session: Session, deadline: number) {
    this.runStatus(run, 'Waiting for DeepSeek…');
    let text = '';
    let stableSince = Date.now();
    for (;;) {
      await pause(750);
      const result = await this.turnCall(run, 'poll', run.turn!, deadline);
      if (['sign_in', 'challenge', 'loading', 'unavailable', 'superseded', 'uncertain'].includes(result.state)) {
        throw new Error(result.detail || 'DeepSeek lost the original turn. Check the conversation on its website.');
      }
      await this.observeSubmission(run, session, result);
      this.assertLive(run, deadline);
      if (result.state !== 'reply' || !result.observed || !result.text) continue;
      if (result.text !== text) {
        text = result.text;
        stableSince = Date.now();
        if (!run.workspace) {
          // Restrict the owner-local snapshot to 64 KiB of UTF-8, without splitting a code point.
          const bytes = new TextEncoder().encode(text.slice(0, 65_536));
          run.partial = new TextDecoder().decode(bytes.subarray(0, 65_536), { stream: true });
          this.emitPartial();
        }
      }
      if (result.busy) stableSince = Date.now();
      if (Date.now() - stableSince < 3000) continue;
      await this.write(run, { providerPending: false });
      run.providerPending = false;
      run.turnDeadline = undefined;
      this.assertLive(run, deadline);
      return { text, code: result.code, rawText: result.rawText };
    }
  }

  private async verifyTurn(run: Run, deadline: number) {
    const result = await this.turnCall(run, 'verify', run.turn!, deadline);
    if (result.state !== 'verified' || !result.observed || !this.sameRoute(result, run.turn!)) {
      throw new Error('The original DeepSeek turn changed. The Android operation was blocked.');
    }
  }

  private async stopProvider(key: { runId: string; ownerId: string }, turn: AndroidTurnBinding) {
    const deadline = Date.now() + providerTimeout;
    try {
      let result = await within(page('stop', { ...key, ...turn, deadline }), deadline);
      if (result.state === 'stop_requested' && this.bindingMatches(result, turn)) {
        for (let check = 0; check < 3 && Date.now() < deadline; check++) {
          if (check) await pause(250);
          if (Date.now() >= deadline) break;
          result = await within(page('stop_status', { ...key, ...turn, deadline }), deadline);
          if (result.state !== 'unconfirmed') break;
        }
      }
      return result.state === 'idle' && result.observed && (this.sameRoute(result, turn) ||
        (newPath(turn.path) && this.bindingMatches(result, turn) && result.adopted && result.path &&
          conversationPath.test(result.path) && Number(result.routeId) === Number(turn.routeId) + 1));
    } catch {
      return false;
    }
  }

  private message(run: Run, session: Session, text: string, fields: Partial<ChatMessage> = {}) {
    const ts = Date.now();
    const reply: ChatMessage = { id: crypto.randomUUID(), role: 'agent', text, ts, timestamp: timestamp(ts), ...fields };
    run.messages.push(reply);
    session.updatedAt = new Date(ts).toISOString();
    return reply;
  }

  private async saveProgress(run: Run, session: Session) {
    const active = this.activity.androidSnapshot();
    const saved = await this.history.record<ChatMessage>('message', session.id, run.checkpoint.requestId);
    const rows = this.chatRows(session, this.promptFor(run.checkpoint, saved), run.messages.slice(run.saved.messages), run.edits.slice(run.saved.edits));
    const messages = run.messages.length;
    const edits = run.edits.length;
    const events = active?.events.length ?? 0;
    if (active) {
      const { events, hasEarlier: _more, ...summary } = active;
      rows.push(...activityRows(summary, events.slice(run.saved.events)));
    }
    await this.history.write(`progress-${run.id}`, rows);
    run.saved = { messages, edits, events };
  }

  private async review(run: Run, target: AndroidReviewTarget) {
    const proposal: AndroidReview = {
      ...this.identity(run), ...target, proposalId: crypto.randomUUID(), expiresAt: Math.min(run.deadline, Date.now() + reviewTimeout)
    };
    if (JSON.stringify(proposal).length > 4_000_000) throw new Error('The Android operation was too large to display for review and was blocked.');
    await this.write(run, { reviewPending: true });
    this.assertLive(run, proposal.expiresAt);
    return new Promise<AndroidReviewDecision>(resolve => {
      const timer = setTimeout(() => {
        if (this.run === run && run.approval?.proposal === proposal) this.settleReview(run, 'expired');
      }, Math.max(0, proposal.expiresAt - Date.now()));
      run.approval = { proposal, timer, resolve };
      run.status = target.kind === 'patch' ? 'Waiting for edit review…' : 'Waiting for command approval…';
      this.notice = '';
      this.publishState(true);
    });
  }

  private expireReview() {
    const run = this.run;
    const proposal = run?.approval?.proposal;
    if (run && proposal && Date.now() >= proposal.expiresAt) this.settleReview(run, 'expired');
  }

  private settleReview(run: Run, decision: AndroidReviewDecision) {
    const approval = run.approval;
    if (!approval) return;
    // Consume the proposal before notifying listeners or resuming the agent.
    run.approval = undefined;
    clearTimeout(approval.timer);
    if (decision === 'expired') {
      run.reviewExpired = true;
      this.notice = expiryMessage;
    }
    if (decision === 'rejected') this.notice = approval.proposal.kind === 'patch' ? 'The edit was declined.' : 'The command was declined.';
    run.status = decision === 'stopped' ? 'Stopping…' : decision === 'expired' ? 'Approval expired' : 'Processing review decision…';
    const { proposalId, kind } = approval.proposal;
    this.emit('android_review_settled', { runId: run.id, proposalId, kind, decision, message: this.notice });
    this.publishState();
    approval.resolve(decision);
  }

  private verifyReview(run: Run, approval: NonNullable<Run['approval']>) {
    if (!approval.verification) {
      approval.verification = this.verifyTurn(run, approval.proposal.expiresAt).finally(() => {
        approval.verification = undefined;
      });
    }
    return approval.verification;
  }

  private blockReview(run: Run, proposal: AndroidReview, error: unknown) {
    this.expireReview();
    if (run.approval?.proposal !== proposal) return;
    this.notice = errorMessage(error);
    this.settleReview(run, 'stopped');
  }

  private async decideReview(run: Run, proposal: AndroidReview, approve: boolean) {
    const approval = run.approval;
    if (!approval || approval.checking) return;
    approval.checking = true;
    try {
      await this.verifyReview(run, approval);
      this.expireReview();
      if (run.approval === approval) this.settleReview(run, approve ? 'approved' : 'rejected');
    } catch (error) {
      this.blockReview(run, proposal, error);
    }
  }

  private async useTool(run: Run, session: Session, decision: Decision, settings: Action): Promise<ToolResult> {
    const { action, params } = decision;
    if (!this.tools.some(tool => tool.action === action)) return { success: false, error: `Unsupported workspace tool: ${action}` };
    const edits = proposedEdits(decision);
    const command = action === 'execute_command' && typeof params.command === 'string' ? params.command : '';
    const target = command || edits[0]?.file || params.file || params.path || params.query || (Array.isArray(params.files) ? params.files.join(', ') : '');
    // Keep the serialized native payload private to this turn, independent of navigation and UI state.
    const tool = { ...params, action };
    let reviewed: AndroidReviewDecision | undefined;
    if ((action === 'patch_file' || action === 'create_file') && !settings.autoApplyPatch) {
      if (!edits.length) return { success: false, error: 'The edit could not be displayed for review and was blocked.' };
      reviewed = await this.review(run, {
        kind: 'patch', operation: action, edits: edits.map(({ file, search, replace }) => ({ file, search, replace }))
      });
    } else if (action === 'execute_command' && !settings.autoApproveCommand) {
      if (!command.trim()) return { success: false, error: 'The command was empty and was blocked.' };
      reviewed = await this.review(run, { kind: 'command', command });
    }
    if (reviewed === 'expired') throw new Error(expiryMessage);
    if (reviewed === 'stopped') throw new Error(this.notice || 'Android Stop requested.');
    if (reviewed === 'rejected') {
      await this.write(run, { reviewPending: false });
      this.assertLive(run);
      return { success: false, error: this.notice };
    }
    this.assertLive(run);
    this.emit('tool_started', { runId: run.id, action, target, sessionId: session.id });
    const label = `${action.replace(/_/g, ' ')}${target ? ` · ${target}` : ''}`;
    this.runStatus(run, label);
    const mutating = ['patch_file', 'create_file', 'execute_command'].includes(action);
    const deadline = Math.min(run.deadline, Date.now() + toolTimeout);
    const effect = mutating ? {
      kind: 'tool' as const, turnId: run.turn!.turnId, action,
      target: String(target).slice(0, 4100),
      targets: edits.length ? [...new Set(edits.map(edit => edit.file.slice(0, 4096)))] : undefined,
      digest: await digest(JSON.stringify(tool))
    } : undefined;
    this.assertLive(run, deadline);
    if (effect) {
      await this.write(run, { reviewPending: false, effect: { ...effect, outcome: 'unknown' } });
      if (run.stopRequested || Date.now() >= deadline) {
        await this.write(run, { effect: { ...effect, outcome: 'unsubmitted' } });
      }
    }
    this.assertLive(run, deadline);
    if (command) this.emit('terminal_echo', { commandId: run.id, command, cwd: run.folder });
    let result: ToolResult;
    try {
      this.assertLive(run, deadline);
      result = await this.liveIO(run, androidAgent<ToolResult>('tool', { ...this.key(run), tool, deadline,
        binding: { ...this.key(run), ...run.turn } }, output => {
        if (this.run === run && Date.now() < deadline) this.emit('terminal_live_output', { ...output, commandId: run.id });
      }), deadline);
      if (effect && (result.effect === 'observed' || result.effect === 'unsubmitted')) {
        await this.write(run, { effect: { ...effect, outcome: result.effect } });
      }
      if (!result.effect || result.effect !== 'observed') {
        throw new Error(result.error || 'Android did not confirm the workspace operation.');
      }
      this.assertLive(run, deadline);
    } catch (error) {
      if (command) {
        this.emit('terminal_exit', { commandId: run.id, status: 'unconfirmed' });
        this.emit('terminal_prompt', { commandId: run.id, cwd: run.folder });
      }
      throw error;
    }
    if (command) {
      this.emit('terminal_exit', { commandId: run.id, code: result.exitCode, status: result.status || 'failed' });
      this.emit('terminal_prompt', { commandId: run.id, cwd: this.folder });
    }
    this.emit('tool_result', { ...result, runId: run.id, action, target, sessionId: session.id,
      status: result.status || (result.success === false ? 'failed' : 'completed'), message: result.error || result.message });
    const applied: Edit[] = result.details?.flatMap(detail => detail.edit ? [{ file: detail.file, ...detail.edit }] : [])
      || (action === 'create_file' && result.success ? edits : []);
    const details = applied.map(edit => editDetail(++this.nextEditId, edit, 'applied'));
    if (details.length) {
      run.edits.push(...details);
      if (result.details) this.emit('patch_applied', { runId: run.id, details: result.details });
      else this.emit('file_written', { runId: run.id, file: applied[0].file });
      if (this.workspace === run.workspace) {
        const version = this.workspaceVersion;
        void androidAgent<WorkspaceTree>('inspect', { path: run.workspace }).then(tree => {
          if (version === this.workspaceVersion) {
            this.tree = tree.tree;
            this.treeTruncated = Boolean(tree.truncated);
            this.publishWorkspace();
          }
        }).catch(() => {});
      }
    }
    const note = command
      ? `Executing command: ${command} · ${result.status || 'failed'}${result.exitCode == null ? '' : ` (exit ${result.exitCode})`}`
      : result.error || result.message || label;
    const message = this.message(run, session, note, { action, command: command || undefined, file: edits[0]?.file,
      files: Array.isArray(params.files) ? params.files.filter(file => typeof file === 'string') : undefined,
      edits: details.map(({ id, file, added, deleted, status }) => ({ id, file, added, deleted, status })) });
    this.emitMessage(session.id, message);
    try {
      await this.saveProgress(run, session);
    } catch (error) {
      this.failStorage(error);
      throw error;
    }
    return result;
  }

  private async sendPrompt(action: Action) {
    const prompt = action.prompt?.trim();
    const reject = (message: string) => {
      this.emit('session_access', { status: this.access, detail: this.statusDetail, requestId: action.requestId });
      this.emit('error', { message });
    };
    if (!prompt || prompt.length > promptLimit || action.attachments?.length || action.skill) {
      reject('Android provider chat accepts up to 65,000 characters of plain text.');
      return;
    }
    if (this.workspaceStatus.busy || this.recovering || this.storageError) {
      reject(this.storageError || (this.recovering ? this.cleanupNotice || 'Wait for Android run cleanup before sending.'
        : 'Wait for the folder to finish opening before sending.'));
      return;
    }
    const conversation = this.readyDocument;
    if (this.run || this.access !== 'ready' || !conversation || (action.sessionId || undefined) !== this.current?.id) {
      reject('DeepSeek is still connecting or changing chats. Try again when it is connected.');
      return;
    }

    const id = crypto.randomUUID();
    const sessionId = this.current?.id || crypto.randomUUID();
    const checkpoint: AndroidRunCheckpoint = {
      version: 1, revision: 0, ownerId: this.ownerId, runId: id, sessionId, startedAt: Date.now(),
      requestId: action.requestId || crypto.randomUUID(), prompt, promptStatus: 'unsubmitted',
      conversationPath: this.current?.path, workspace: { path: this.workspace, name: this.folder }, providerPending: false
    };
    const run: Run = {
      id, workspace: this.workspace, folder: this.folder, sessionId, checkpoint, conversation,
      journalWrite: Promise.resolve(), messages: [], edits: [], saved: { messages: 0, edits: 0, events: 0 },
      stopRequested: false, abort: new AbortController(), deadline: Date.now() + 15 * 60_000,
      providerPending: false, status: 'Preparing run…'
    };
    this.run = run;
    this.readyDocument = undefined;
    clearTimeout(this.timer);
    this.notice = '';
    this.completion = null;
    this.publishState();
    const session = this.sessionFor(checkpoint, this.current);
    const viewVersion = this.viewVersion;
    let failure: string | undefined;
    let began = false;
    let reply: ChatMessage | undefined;
    try {
      await this.write(run);
      if (this.viewVersion === viewVersion && !this.selectedId) {
        this.current = session;
        this.selectedId = session.id;
        this.remember();
        this.emit('session_loaded', { session: { ...session, messages: [] }, navigationId: this.navigationId });
      }
      this.emitMessage(session.id, this.promptFor(run.checkpoint));
      try {
        await this.saveProgress(run, session);
      } catch (error) {
        this.failStorage(error);
        throw error;
      }
      void this.list();
      this.assertLive(run);
      const deadline = Date.now() + 12_000;
      began = true;
      await this.liveIO(run, androidAgent('begin', { ...this.key(run), path: run.workspace, deadline }), deadline);
      this.assertLive(run);
      if (run.workspace) {
        this.tools = (await this.liveIO(run, androidAgent<{ tools: AndroidTool[] }>('capabilities'),
          Math.min(run.deadline, Date.now() + providerTimeout))).tools;
      }
      const providerPrompt = run.workspace ? agentPrompt(run.folder, this.tools, prompt)
        : session.systemPromptSent && !session.workspacePath ? prompt : `${systemPrompt}

USER TASK:
${prompt}`;
      let deadlineForReply = await this.submit(run, session, providerPrompt, action.deepThink);
      let retries = 0;
      for (let turn = 1; turn <= 30; turn++) {
        const result = await this.waitForReply(run, session, deadlineForReply);
        if (!run.workspace) {
          reply = this.message(run, session, result.text);
          return;
        }
        const decision = parseDecision(result.code, result.rawText, result.text);
        if (decision?.action === 'finish' && typeof decision.params.summary === 'string' && decision.params.summary.trim()) {
          reply = this.message(run, session, decision.params.summary, { action: 'finish' });
          return;
        }
        if (turn === 30) throw new Error('The Android agent reached the 30-turn limit. No further tool or prompt was sent.');
        let followup: string;
        if (!decision || decision.action === 'finish') {
          if (++retries > 2) throw new Error('DeepSeek did not return a usable Android agent action after three attempts.');
          followup = 'Reply with exactly one fenced JSON code block in the requested action format. Use finish with a plain-text params.summary when done.';
        } else {
          retries = 0;
          await this.verifyTurn(run, run.deadline);
          const result = await this.useTool(run, session, decision, action);
          followup = `TOOL RESULT (${decision.action}):
${JSON.stringify(result)}
Continue the requested task with exactly one fenced JSON action.`;
          if (followup.length > promptLimit) {
            await this.write(run, { continuation: { action: decision.action, result: continuationMetadata(result) } });
          }
        }
        deadlineForReply = await this.submit(run, session, followup, action.deepThink, decision?.action || 'format_retry');
      }
    } catch (error) {
      failure = errorMessage(error);
    } finally {
      let nativeReleased = !began;
      let providerSettled = !run.providerPending;
      if (began) {
        this.runStatus(run, run.stopRequested ? 'Stop requested · confirming settlement…' : 'Settling Android run…');
        if (run.providerPending && run.turn) providerSettled = Boolean(await this.stopProvider(this.key(run), run.turn));
        try {
          const status = await this.native('end', this.key(run));
          nativeReleased = status.phase === 'released';
        } catch {
          nativeReleased = false;
        }
      }
      run.finalizing = true;
      const unknown = run.checkpoint.effect?.outcome === 'unknown';
      const stop = run.stopRequested ? (nativeReleased && providerSettled && !unknown ? 'confirmed' : 'requested') : 'none';
      let message = unknown ? this.recoveryMessage(run.checkpoint) : run.stopRequested
        ? stop === 'confirmed' ? 'Android confirmed Stop.' : 'Stop was requested. Android could not confirm all effects or cleanup.'
        : failure || this.notice || undefined;
      if (!nativeReleased) {
        message = [message, 'The Android lease was still settling when this run ended.'].filter(Boolean).join(' ');
      } else if (!providerSettled && !unknown && !run.stopRequested) {
        message = [message, 'DeepSeek’s Stop could not be confirmed.'].filter(Boolean).join(' ');
      }
      const completion: AndroidRunCompletion = {
        ...this.identity(run), requestId: action.requestId, promptStatus: run.checkpoint.promptStatus,
        outcome: unknown || !nativeReleased || stop === 'requested' ? 'interrupted' :
          stop === 'confirmed' ? 'stopped' : failure ? 'failed' : 'completed',
        stop, message
      };
      let durable = false;
      let published = completion;
      if (run.checkpoint.revision) {
        try {
          await run.journalWrite;
          await this.history.commit(`progress-${run.id}`);
          const active = this.activity.androidSnapshot();
          await this.commitTerminal(run.checkpoint, session, completion, run.messages.slice(run.saved.messages),
            run.edits.slice(run.saved.edits), active && { ...active, events: active.events.slice(run.saved.events) });
          if (!await this.hasReceipt(run.checkpoint)) throw new Error('Android history could not confirm the run receipt.');
          durable = true;
          this.discardStaging(run.id);
          this.storageError = '';
          if (nativeReleased) {
            await journal('remove', { runId: run.id, previousRevision: run.checkpoint.revision }).catch(() => {});
          }
        } catch (error) {
          this.failStorage(error);
          const detail = 'Android could not save the reply and Activity together. Retry storage before closing MagNum, or inspect the original DeepSeek conversation.';
          published = { ...completion, outcome: 'interrupted', message: [completion.message, detail].filter(Boolean).join(' ') };
          this.unsettled.set(run.id, { session, prompt: this.promptFor(run.checkpoint),
            notice: this.interruption(run.checkpoint, published.message!), completion,
            messages: run.messages.slice(run.saved.messages), edits: run.edits.slice(run.saved.edits),
            activity: this.activity.androidSnapshot() });
        }
      } else {
        this.failStorage(failure || 'Android could not write the run checkpoint. The prompt was not sent.');
        this.emitMessage(session.id, this.interruption(run.checkpoint, this.storageError));
      }
      this.activity.end(published.outcome, published.message || '');
      if (durable) {
        ++this.contentVersion;
        if (this.selectedId === session.id) this.current = session;
        this.emitMessage(session.id, this.promptFor(run.checkpoint));
        if (reply) this.emit('agent_message', { ...reply, runId: run.id, msgId: reply.id, sessionId: session.id });
        if (completion.message) this.emitMessage(session.id, this.interruption(run.checkpoint, completion.message));
        this.emit('run_activity_changed');
        void this.list();
      } else {
        this.emitUnsettled(session.id);
      }
      if (!nativeReleased || !durable) {
        this.recovering = true;
        this.cleanup = this.key(run);
        this.recoveryStarted = Date.now();
        if (!nativeReleased) this.cleanupNotice = 'Android is waiting for the previous run to settle. Sending is paused.';
        this.report('busy', this.cleanupNotice);
      }
      this.run = undefined;
      this.completion = published;
      this.emit(stop !== 'none' ? 'task_stopped' : 'task_finished', { ...published });
      this.publishState();
      if (this.readyState === WebSocket.OPEN) {
        if (this.recovering) {
          if (!nativeReleased) void this.recover();
        } else if (this.viewVersion !== viewVersion && this.selectedId !== session.id) void this.open(this.selectedId, this.navigationId, false);
        else void this.check(this.viewVersion);
      }
    }
  }

  private async deleteSession(sessionId: string) {
    try {
      await this.history.delete(sessionId);
      if (this.selectedId === sessionId) void this.open(undefined, this.navigationId);
      this.emit('run_activity_changed');
      void this.list(undefined, sessionId);
    } catch (error) {
      this.failStorage(error);
    }
  }

  private async inspectActivity(action: Action) {
    const sessionId = action.sessionId ?? null;
    const { requestId } = action;
    const event = action.action === 'get_run_history' ? 'run_history' : 'run_activity';
    try {
      await this.loadHistory();
      if (event === 'run_history') {
        const before = Array.isArray(action.before) ? action.before : undefined;
        const page = await this.history.runs(sessionId, before);
        const live = this.activity.androidSnapshot();
        const overlays: HistoryRun[] = [];
        if (live?.sessionId === sessionId) {
          const { events: _events, hasEarlier: _more, ...summary } = live;
          overlays.push(summary);
        }
        for (const pending of this.unsettled.values()) {
          const item = pending.completion;
          if (item.sessionId === sessionId) {
            overlays.push({ runId: item.runId, provider: 'deepseek', sessionId,
              startedAt: pending.prompt.ts!, endedAt: pending.prompt.ts!, outcome: 'interrupted', step: pending.notice.text });
          }
        }
        const { items, next } = mergeHistoryPage(page, overlays, run => [run.startedAt, run.runId], before);
        const runs = items.map(({ androidCompletion: _completion, androidEffect: _effect, ...summary }) => summary);
        this.emit(event, { requestId, runs, next, hasMore: Boolean(next) });
      } else {
        const runId = action.activityRunId ?? '';
        const before = typeof action.before === 'number' ? action.before : undefined;
        let activity = await this.history.activity(sessionId, runId, before);
        const live = this.activity.androidSnapshot();
        if (live?.runId === runId && live.sessionId === sessionId) {
          activity = { ...live, ...activityEventPage(live.events, before) };
        }
        const pending = this.unsettled.get(runId);
        if (pending?.session.id === sessionId) {
          activity = { ...activity, runId, sessionId, provider: 'deepseek', startedAt: pending.prompt.ts!,
            endedAt: activity?.endedAt ?? pending.prompt.ts!, outcome: 'interrupted', step: pending.notice.text,
            workspace: pending.completion.workspace.path,
            ...(pending.activity ? activityEventPage(pending.activity.events, before)
              : { events: activity?.events || [], hasEarlier: activity?.hasEarlier || false }) };
        }
        this.emit(event, { requestId, activity });
      }
    } catch (error) {
      this.failStorage(error);
      this.emit(event, { requestId, error: true });
    }
  }

  send(raw: string) {
    if (this.readyState !== WebSocket.OPEN) return;
    const action: Action = JSON.parse(raw);
    this.expireReview();
    switch (action.action) {
      case 'restore_android_view':
        this.restoreView();
        break;
      case 'retry_android_storage':
        if (!this.run) {
          this.historyLoad = undefined;
          this.recovering = true;
          this.recoveryStarted = Date.now();
          void this.recover();
        }
        break;
      case 'get_android_execution_state':
        this.refreshWorkspaceWaits();
        if (this.recovering) void this.recover();
        else this.resumeRun();
        this.sendState();
        break;
      case 'get_sessions':
        void this.list();
        break;
      case 'new_chat':
      case 'load_session':
        void this.open(action.action === 'load_session' ? action.sessionId : undefined, action.navigationId);
        break;
      case 'load_older_sessions':
        if (Array.isArray(action.before)) void this.list(action.before);
        break;
      case 'load_older_messages':
        if (action.sessionId === this.selectedId && action.navigationId === this.navigationId && Array.isArray(action.before)) {
          void this.showSession(this.viewVersion, action.before);
        }
        break;
      case 'get_run_history':
      case 'get_run_activity':
        void this.inspectActivity(action);
        break;
      case 'delete_session':
        if (!this.run && !this.recovering && action.sessionId) void this.deleteSession(action.sessionId);
        break;
      case 'show_provider_browser':
      case 'switch_provider_account':
      case 'open_browser':
      case 'login': {
        const viewing = Boolean(this.run);
        void page('show', { viewing, signIn: String(!viewing && this.access === 'sign_in') })
          .catch(() => this.report('temporary', 'The Android provider browser could not open.'));
        break;
      }
      case 'hide_provider_browser':
        void page('hide').catch(() => {});
        break;
      case 'send_prompt':
        void this.sendPrompt(action);
        break;
      case 'pick_folder':
      case 'retry_folder':
      case 'close_folder':
        void this.changeWorkspace(action);
        break;
      case 'preview_file':
        this.inspectFile(action);
        break;
      case 'get_edits_detail': {
        const sessionId = this.selectedId;
        const version = this.viewVersion;
        if (sessionId) void this.history.edits(sessionId, (action.editIds ?? []).slice(0, 8)).then(edits => {
          if (version !== this.viewVersion) return;
          for (const edit of edits) this.emit('edits_detail', { edits: [edit], navigationId: this.navigationId });
        }).catch(error => this.failStorage(error));
        break;
      }
      case 'approve_patch':
      case 'reject_patch':
      case 'approve_command':
      case 'reject_command': {
        const run = this.run;
        const proposal = run?.approval?.proposal;
        if (run && !run.stopRequested && proposal && action.runId === proposal.runId &&
            action.proposalId === proposal.proposalId && action.action.endsWith(proposal.kind)) {
          void this.decideReview(run, proposal, action.action.startsWith('approve'));
        } else {
          this.sendState();
        }
        break;
      }
      case 'terminal_interrupt':
        if (this.run && action.commandId === this.run.id) this.stopRun(this.run);
        break;
      case 'stop_task':
        if (this.run && action.runId === this.run.id) this.stopRun(this.run);
        break;
    }
  }
}

// The owner outlives React subscriptions in the same WebView. A new WebView starts with no live authority.
let androidTransport: AndroidProviderTransport | undefined;
export function getAndroidProviderTransport() {
  if (!androidTransport || androidTransport.readyState === WebSocket.CLOSED) androidTransport = new AndroidProviderTransport();
  return androidTransport;
}
