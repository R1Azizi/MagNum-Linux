import { invoke } from '@tauri-apps/api/core';
import type {
  AndroidPreviewRange, AndroidPreviewWindow, AndroidWorkspaceStatus, AndroidWorkspaceWait, AndroidEffectOutcome, AndroidExecutionState, AndroidReview, AndroidReviewDecision, AndroidReviewTarget,
  AndroidRunCheckpoint, AndroidRunCompletion, AndroidRunIdentity, AndroidTurnBinding,
  ChatMessage, EditDetail, FileNode, SessionSnapshot
} from '../types';
import { androidAgent, agentPrompt, editDetail, errorMessage, parseDecision, proposedEdits } from './androidAgent.ts';
import type { AndroidTool, Decision, Edit } from './androidAgent.ts';

export type ChatTransport = Pick<WebSocket, 'readyState' | 'send' | 'close' | 'onopen' | 'onmessage' | 'onclose'>;

type Session = SessionSnapshot & { path?: string; systemPromptSent?: boolean; editDetails?: EditDetail[] };
type ProviderDocument = Omit<AndroidTurnBinding, 'turnId'>;
type BrowserState = Partial<AndroidTurnBinding> & {
  state: string; detail?: string; busy?: boolean; text?: string; code?: string; rawText?: string;
  presented?: boolean; observed?: boolean; adopted?: boolean;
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
  checkpoint: AndroidRunCheckpoint;
  turn?: AndroidTurnBinding;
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

const storageKey = 'magnum_android_deepseek_sessions_v1';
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

function readSessions(): Session[] {
  try {
    const saved = JSON.parse(localStorage.getItem(storageKey) || '[]');
    return Array.isArray(saved) ? saved : [];
  } catch {
    return [];
  }
}

function timestamp(ts: number) {
  return new Date(ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}

export class AndroidProviderTransport implements ChatTransport {
  readyState: ChatTransport['readyState'] = WebSocket.CONNECTING;
  onopen: ((event: Event) => void) | null = null;
  onmessage: ((event: MessageEvent<string>) => void) | null = null;
  onclose: ((event: CloseEvent) => void) | null = null;

  private sessions = readSessions();
  private current = this.sessions.find(session => session.id === localStorage.getItem(lastChatKey));
  private timer?: ReturnType<typeof setTimeout>;
  private viewVersion = 0;
  private navigationId?: number;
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
  private recovered: AndroidRunCompletion[] = [];
  private ownerId = crypto.randomUUID();
  private readyDocument?: ProviderDocument;

  constructor() {
    queueMicrotask(() => {
      if (this.readyState === WebSocket.CLOSED) return;
      this.readyState = WebSocket.OPEN;
      this.onopen?.(new Event('open'));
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
    if (this.readyState !== WebSocket.OPEN) return;
    this.onmessage?.(new MessageEvent('message', { data: JSON.stringify({ event, ...fields }) }));
  }

  private async recover() {
    if (!this.recovering || this.recoveringNow || this.readyState !== WebSocket.OPEN) return;
    this.recoveringNow = true;
    clearTimeout(this.recoveryTimer);
    try {
      let status = await this.native('status');
      const snapshot = await journal<{ records: AndroidRunCheckpoint[] }>('list');
      if (this.readyState !== WebSocket.OPEN) return;
      // Live cleanup may only revisit its own key. Cold recovery may discover abandoned keys.
      const records = this.cleanup ? snapshot.records.filter(record => record.runId === this.cleanup?.runId &&
        record.ownerId === this.cleanup?.ownerId) : snapshot.records;
      const interrupted = records.find(record => record.runId === status.runId && record.ownerId === status.ownerId);
      const legacy = this.cleanup ? null : localStorage.getItem(reviewOwnerKey);
      if (!this.cleanup && interrupted?.providerPending && interrupted.turn && status.phase === 'active') {
        await this.stopProvider(interrupted, interrupted.turn);
      }
      for (const record of records) {
        status = await this.native('end', { ownerId: record.ownerId, runId: record.runId });
      }
      if (this.cleanup && records.length === 0) status = await this.native('end', this.cleanup);
      if (legacy && status.runId === legacy && status.ownerId) {
        status = await this.native('end', { runId: legacy, ownerId: status.ownerId });
      }
      if (legacy && status.phase === 'released') {
        this.notice ||= lostOwnerMessage;
        localStorage.removeItem(reviewOwnerKey);
      }
      let changed = false;
      for (const record of records.sort((a, b) => a.startedAt - b.startedAt)) {
        let completion = record.completion;
        if (!completion) {
          completion = this.recovered.find(item => item.runId === record.runId) ?? {
            runId: record.runId, sessionId: record.sessionId, workspace: record.workspace, requestId: record.requestId,
            promptStatus: record.promptStatus, outcome: 'interrupted', stop: 'none',
            message: this.recoveryMessage(record)
          };
        }
        if (!this.recovered.some(item => item.runId === record.runId)) {
          this.recovered.push(completion);
          this.materialize(record, completion.message);
          if (record.reviewPending) this.notice ||= completion.message || '';
          changed = true;
        }
      }
      if (changed) {
        if (!this.current) this.current = this.sessions.find(session => session.id === localStorage.getItem(lastChatKey));
        this.restoreView();
      }
      if (status.phase !== 'released') throw new Error('Native run retained');
      if (records.length && this.save()) {
        for (const record of records) {
          await journal('remove', { runId: record.runId, previousRevision: record.revision }).catch(() => {});
        }
      }
      if (this.readyState !== WebSocket.OPEN) return;
      this.recovering = false;
      this.cleanupNotice = '';
      this.cleanup = undefined;
      this.publishState();
      void this.open(this.current, this.navigationId);
    } catch {
      if (this.readyState !== WebSocket.OPEN) return;
      this.cleanupNotice = Date.now() - this.recoveryStarted < 12_000
        ? 'Android is waiting for the previous run to settle. Sending is paused.'
        : 'Android still cannot confirm cleanup. Wait, or force-stop MagNum in Android Settings and reopen it. Check DeepSeek and the original folder before retrying.';
      this.report('busy', this.cleanupNotice);
      this.publishState();
      this.recoveryTimer = setTimeout(() => void this.recover(), 2_000);
    } finally {
      this.recoveringNow = false;
    }
  }

  private native(action: string, key?: { ownerId: string; runId: string }) {
    return within(androidAgent<NativeStatus>(action, key), Date.now() + providerTimeout);
  }

  private async write(run: Run, update: Partial<AndroidRunCheckpoint> = {}) {
    const previousRevision = run.checkpoint.revision;
    const record = { ...run.checkpoint, ...update, revision: previousRevision + 1 };
    await journal('put', { runId: run.id, previousRevision, record });
    run.checkpoint = record;
  }

  private materialize(record: AndroidRunCheckpoint, notice?: string) {
    let session = this.sessions.find(item => item.id === record.sessionId);
    if (!session) {
      session = { id: record.sessionId, title: record.prompt.slice(0, 70), updatedAt: new Date(record.startedAt).toISOString(),
        provider: 'deepseek', messages: [] };
      this.sessions.unshift(session);
    }
    session.path ||= record.conversationPath;
    if (record.promptStatus === 'observed') {
      session.systemPromptSent = true;
      session.workspacePath = record.workspace.path || undefined;
    }
    let prompt = session.messages.find(item => item.id === record.requestId);
    if (!prompt) {
      prompt = { id: record.requestId, role: 'user', text: record.prompt, ts: record.startedAt, timestamp: timestamp(record.startedAt) };
      session.messages.push(prompt);
    }
    prompt.androidSubmission = record.promptStatus;
    if (record.continuation) prompt.androidContinuation = record.continuation;
    if (notice) {
      const id = `android-run-${record.runId}`;
      const previous = session.messages.find(message => message.id === id);
      if (previous) previous.text = notice;
      else session.messages.push({ id, role: 'agent', text: notice, isError: true, ts: Date.now() });
    }
    return session;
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
      notice: this.cleanupNotice || this.notice,
      cleanupPending: this.recovering,
      completion: this.completion,
      recovered: this.recovered,
      openReview
    };
    this.emit('android_execution_state', state);
  }

  private publishState(openReview = false) {
    ++this.revision;
    this.sendState(openReview);
  }

  private runStatus(run: Run, text: string) {
    run.status = text;
    this.emit('agent_status', { runId: run.id, text });
  }

  private restoreView() {
    this.emit('session_loaded', { session: this.current });
    this.list();
    this.emit('android_provider_status', { status: this.access || 'checking', detail: this.statusDetail });
    this.publishWorkspace();
    this.refreshWorkspaceWaits();
    this.emit('android_workspace_status', { ...this.workspaceStatus });
    this.emit('android_workspace_capabilities', { tools: this.tools });
    this.sendState();
  }

  private list(deletedSessionId?: string) {
    this.emit('sessions_list', {
      sessions: this.sessions.map(({ id, title, provider, updatedAt }) => ({ id, title, provider, updatedAt })),
      deletedSessionId, currentSessionId: this.current?.id
    });
  }

  private save() {
    let stored = false;
    try {
      localStorage.setItem(storageKey, JSON.stringify(this.sessions));
      stored = true;
      this.remember();
    } catch {
      this.emit('error', { message: 'Android could not save chat history. Free up app storage to keep this chat after reopening.' });
    }
    this.list();
    return stored;
  }

  private remember() {
    if (this.current) localStorage.setItem(lastChatKey, this.current.id);
    else localStorage.removeItem(lastChatKey);
  }

  private async open(session?: Session, navigationId?: number) {
    const version = ++this.viewVersion;
    clearTimeout(this.timer);
    this.current = session;
    this.navigationId = navigationId;
    this.needsRestore = false;
    try { this.remember(); } catch { /* Session history remains readable. */ }
    this.emit('session_loaded', { session, navigationId });
    if (this.recovering) {
      this.report('busy', this.cleanupNotice || 'Checking Android run cleanup…');
      return;
    }
    if (this.run) {
      this.report('busy', 'The current DeepSeek run is still active.');
      return;
    }
    this.report('checking');
    this.readyDocument = undefined;
    try {
      await within(page('navigate', { path: session?.path || '/' }), Date.now() + providerTimeout);
    } catch {
      this.report('temporary', 'The Android provider browser could not open.');
    }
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
    if (run.stopRequested || run.reviewExpired) return;
    run.stopRequested = true;
    run.abort.abort(new Error('Android Stop requested.'));
    this.settleReview(run, 'stopped');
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
    if (!this.sameRoute(result, turn)) {
      if (run.conversation.path !== turn.path || !newPath(turn.path) || session.path ||
          !result.observed || !result.adopted || !result.path || !conversationPath.test(result.path) ||
          Number(result.routeId) !== Number(turn.routeId) + 1) {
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
    run.turn = run.conversation = next;
    this.materialize(run.checkpoint);
    this.save();
    if (this.current === session) this.emit('session_loaded', { session });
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
      this.materialize(run.checkpoint);
      if (this.current === session) this.emit('session_loaded', { session });
      if (run.stopRequested || Date.now() >= deadline) {
        await this.write(run, { providerPending: false, effect: { ...effect, outcome: 'unsubmitted' },
          promptStatus: firstTurn ? 'unsubmitted' : run.checkpoint.promptStatus });
        this.assertLive(run, deadline);
      }
      run.providerPending = true;
      const response = await this.turnCall(run, 'submit', turn, deadline);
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
        if (!run.workspace && this.current === session) this.emit('agent_streaming', { runId: run.id, text });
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
    session.messages.push(reply);
    session.updatedAt = new Date(ts).toISOString();
    this.save();
    this.emit('agent_message', { ...reply, runId: run.id, msgId: reply.id, sessionId: session.id });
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
      session.editDetails = [...(session.editDetails || []), ...details];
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
    this.message(run, session, note, { action, command: command || undefined, file: edits[0]?.file,
      files: Array.isArray(params.files) ? params.files.filter(file => typeof file === 'string') : undefined,
      edits: details.map(({ id, file, added, deleted, status }) => ({ id, file, added, deleted, status })) });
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
    if (this.workspaceStatus.busy || this.recovering) {
      reject(this.recovering ? this.cleanupNotice || 'Wait for Android run cleanup before sending.'
        : 'Wait for the folder to finish opening before sending.');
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
      stopRequested: false, abort: new AbortController(), deadline: Date.now() + 15 * 60_000,
      providerPending: false, status: 'Preparing run…'
    };
    this.run = run;
    this.readyDocument = undefined;
    clearTimeout(this.timer);
    this.notice = '';
    this.completion = null;
    this.publishState();
    let session = this.current;
    const viewVersion = this.viewVersion;
    let failure: string | undefined;
    let began = false;
    try {
      await this.write(run);
      session = this.materialize(run.checkpoint);
      if (this.viewVersion === viewVersion) this.current = session;
      this.save();
      if (this.current === session) this.emit('session_loaded', { session });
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
        const reply = await this.waitForReply(run, session, deadlineForReply);
        if (!run.workspace) {
          this.message(run, session, reply.text);
          return;
        }
        const decision = parseDecision(reply.code, reply.rawText, reply.text);
        if (decision?.action === 'finish' && typeof decision.params.summary === 'string' && decision.params.summary.trim()) {
          this.message(run, session, decision.params.summary, { action: 'finish' });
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
      const unknown = run.checkpoint.effect?.outcome === 'unknown';
      const stop = run.stopRequested ? (nativeReleased && providerSettled && !unknown ? 'confirmed' : 'requested') : 'none';
      let message = unknown ? this.recoveryMessage(run.checkpoint) : run.stopRequested
        ? stop === 'confirmed' ? 'Android confirmed Stop.' : 'Stop was requested. Android could not confirm all effects or cleanup.'
        : failure || this.notice || undefined;
      if (!nativeReleased) {
        message = [message, 'The Android lease is still settling. Sending is paused.'].filter(Boolean).join(' ');
      } else if (!providerSettled && !unknown && !run.stopRequested) {
        message = [message, 'DeepSeek’s Stop could not be confirmed.'].filter(Boolean).join(' ');
      }
      const completion: AndroidRunCompletion = {
        ...this.identity(run), requestId: action.requestId, promptStatus: run.checkpoint.promptStatus,
        outcome: unknown || !nativeReleased || stop === 'requested' ? 'interrupted' :
          stop === 'confirmed' ? 'stopped' : failure ? 'failed' : 'completed',
        stop, message
      };
      if (run.checkpoint.revision) {
        this.materialize(run.checkpoint, message);
        const stored = this.save();
        if (!stored && completion.outcome === 'completed') {
          completion.outcome = 'interrupted';
          completion.message = 'Android could not save the full chat history. The prompt was preserved in recovery.';
          this.materialize(run.checkpoint, completion.message);
        }
        if (this.current === session) this.emit('session_loaded', { session });
        // If a checkpoint write lost its reply the preceding durable revision remains authoritative.
        if (stored && nativeReleased) {
          await journal('remove', { runId: run.id, previousRevision: run.checkpoint.revision }).catch(() => {});
        } else {
          await this.write(run, { completion }).catch(() => {});
        }
      } else {
        this.notice = failure || 'Android could not commit the run checkpoint.';
        session = this.materialize(run.checkpoint, this.notice);
        if (this.viewVersion === viewVersion) this.current = session;
        this.save();
        if (this.current === session) this.emit('session_loaded', { session });
      }
      if (!nativeReleased) {
        this.recovering = true;
        this.cleanup = this.key(run);
        this.recoveryStarted = Date.now();
        this.cleanupNotice = 'Android is waiting for the previous run to settle. Sending is paused.';
        this.report('busy', this.cleanupNotice);
      }
      this.run = undefined;
      this.completion = completion;
      this.emit(stop !== 'none' ? 'task_stopped' : 'task_finished', { ...completion });
      this.publishState();
      if (this.readyState === WebSocket.OPEN) {
        if (this.recovering) void this.recover();
        else if (this.viewVersion !== viewVersion && this.current !== session) void this.open(this.current, this.navigationId);
        else void this.check(this.viewVersion);
      }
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
      case 'get_android_execution_state':
        this.refreshWorkspaceWaits();
        if (this.recovering) void this.recover();
        else this.resumeRun();
        this.sendState();
        break;
      case 'get_sessions':
        this.list();
        break;
      case 'new_chat':
      case 'load_session':
        void this.open(this.sessions.find(s => action.action === 'load_session' && s.id === action.sessionId), action.navigationId);
        break;
      case 'delete_session':
        if (this.run) break;
        if (this.current?.id === action.sessionId) void this.open(undefined, this.navigationId);
        this.sessions = this.sessions.filter(session => session.id !== action.sessionId);
        this.save();
        this.list(action.sessionId);
        break;
      case 'show_provider_browser':
      case 'switch_provider_account':
      case 'open_browser':
      case 'login':
        void page('show', { signIn: String(this.access === 'sign_in') }).catch(() => this.report('temporary', 'The Android provider browser could not open.'));
        break;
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
        const wanted = new Set(action.editIds || []);
        const details = this.current?.editDetails || [];
        this.emit('edits_detail', { edits: details.filter(edit => wanted.has(edit.id)) });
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
