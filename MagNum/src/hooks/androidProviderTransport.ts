import { invoke } from '@tauri-apps/api/core';
import type {
  AndroidExecutionState, AndroidReview, AndroidReviewDecision, AndroidReviewTarget, AndroidRunCompletion, AndroidRunIdentity,
  ChatMessage, EditDetail, FileNode, SessionSnapshot
} from '../types';
import { androidAgent, agentPrompt, editDetail, errorMessage, parseDecision, proposedEdits } from './androidAgent.ts';
import type { AndroidTool, Decision, Edit } from './androidAgent.ts';

export type ChatTransport = Pick<WebSocket, 'readyState' | 'send' | 'close' | 'onopen' | 'onmessage' | 'onclose'>;

type Session = SessionSnapshot & { path?: string; systemPromptSent?: boolean; editDetails?: EditDetail[] };
type BrowserState = { state: string; path?: string; detail?: string; busy?: boolean; text?: string; code?: string; rawText?: string; presented?: boolean };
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
  commandId?: string;
  runId?: string;
  proposalId?: string;
  editIds?: number[];
  autoApplyPatch?: boolean;
  autoApproveCommand?: boolean;
};
type Run = {
  id: string;
  workspace: string;
  folder: string;
  sessionId?: string;
  cancelled: boolean;
  submitted: boolean;
  providerPending: boolean;
  status: string;
  reviewExpired?: boolean;
  approval?: {
    proposal: AndroidReview;
    timer: ReturnType<typeof setTimeout>;
    resolve: (outcome: AndroidReviewDecision) => void;
  };
};

type ToolResult = {
  success?: boolean;
  details?: { file: string; success: boolean; message: string; edit?: Omit<Edit, 'file'> }[];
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
const reviewTimeout = 5 * 60_000;
const expiryMessage = 'Android approval expired after five minutes. The operation was blocked. Start a new run to try again.';
const lostOwnerMessage = 'Android closed while waiting for review. The operation was blocked. Start a new run to try again.';
const pause = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));
const page = (operation: string, fields: Record<string, string | boolean> = {}) =>
  invoke<BrowserState>('plugin:android-provider|provider', { request: { operation, ...fields } });

function readSessions(): Session[] {
  try {
    return JSON.parse(localStorage.getItem(storageKey) || '[]');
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
  private tools: AndroidTool[] = [];
  private workspaceBusy = false;
  private nextEditId = Date.now() * 1000;
  private tree: FileNode[] = [];
  private revision = 0;
  private notice = '';
  private completion: AndroidRunCompletion | null = null;
  private recoveringReview = true;

  constructor() {
    queueMicrotask(async () => {
      if (this.readyState === WebSocket.CLOSED) return;
      this.readyState = WebSocket.OPEN;
      this.onopen?.(new Event('open'));
      await this.recoverLostReview();
      if (this.readyState !== WebSocket.OPEN) return;
      if (this.recoveringReview) this.report('temporary', this.notice);
      else void this.open(this.current);
      void this.restoreWorkspace();
    });
  }

  close() {
    this.readyState = WebSocket.CLOSED;
    clearTimeout(this.timer);
    if (this.run) this.stopRun(this.run);
  }

  private emit(event: string, fields: Record<string, unknown> = {}) {
    if (this.readyState !== WebSocket.OPEN) return;
    this.onmessage?.(new MessageEvent('message', { data: JSON.stringify({ event, ...fields }) }));
  }

  private async recoverLostReview() {
    try {
      const runId = localStorage.getItem(reviewOwnerKey);
      if (runId) {
        this.notice = lostOwnerMessage;
        // This ID was persisted before exposing a waiting review. Native end only releases a matching slot.
        await androidAgent('end', { runId });
        localStorage.removeItem(reviewOwnerKey);
      }
    } catch {
      this.notice = 'Android could not confirm cleanup of the interrupted review. Restart the app before retrying.';
      this.publishState();
      return;
    }
    this.recoveringReview = false;
    if (this.notice) this.publishState();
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
      notice: this.notice,
      completion: this.completion,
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
    this.emit('workspace_loaded', { path: this.workspace, name: this.folder, tree: this.tree });
    this.emit('android_workspace_status', { busy: this.workspaceBusy });
    this.emit('android_workspace_capabilities', { tools: this.tools });
    this.sendState();
  }

  private list(deletedSessionId?: string) {
    this.emit('sessions_list', {
      sessions: this.sessions.map(({ id, title, provider, updatedAt }) => ({ id, title, provider, updatedAt })),
      deletedSessionId, currentSessionId: this.run?.sessionId ?? this.current?.id
    });
  }

  private save() {
    try {
      localStorage.setItem(storageKey, JSON.stringify(this.sessions));
      this.remember();
    } catch {
      this.emit('error', { message: 'Android could not save chat history. Free up app storage to keep this chat after reopening.' });
    }
    this.list();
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
    if (this.run) {
      this.report('busy', 'The current DeepSeek run is still active.');
      return;
    }
    this.report('checking');
    try {
      await page('navigate', { path: session?.path || '/' });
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
    if (result.state === 'ready') {
      const expected = this.current?.path;
      if (this.current && !expected) {
        this.report('missing', 'This chat has no saved DeepSeek conversation. Start a new chat to continue.');
      } else if (expected && result.path !== expected) {
        this.report('missing');
      } else if (!this.current && result.path) {
        this.report('temporary', 'Open a new DeepSeek conversation to send from MagNum.');
      } else {
        this.report(result.busy ? 'busy' : 'ready', result.busy ? 'DeepSeek is finishing a reply.' : '');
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
    if (this.readyState !== WebSocket.OPEN || version !== this.viewVersion || this.run) return;
    try {
      const result = await page('status');
      if (version !== this.viewVersion || this.run) return;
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
    if (this.readyState === WebSocket.OPEN && version === this.viewVersion && !this.run) {
      this.timer = setTimeout(() => void this.check(version), 1200);
    }
  }

  private async restoreWorkspace() {
    const saved = localStorage.getItem(workspaceKey) || '';
    const restoreFolder = saved.startsWith('content://');
    if (restoreFolder) {
      this.workspaceBusy = true;
      this.emit('android_workspace_status', { busy: true });
    }
    try {
      this.tools = (await androidAgent<{ tools: AndroidTool[] }>('capabilities')).tools;
      if (restoreFolder) {
        await this.selectWorkspace(saved);
        this.emit('android_workspace_status');
      }
    } catch (error) {
      if (restoreFolder || !this.workspaceBusy) {
        this.emit('android_workspace_status', { message: errorMessage(error) });
      }
    } finally {
      if (restoreFolder) this.workspaceBusy = false;
      this.emit('android_workspace_capabilities', { tools: this.tools });
    }
  }

  private async selectWorkspace(path: string) {
    const version = ++this.workspaceVersion;
    const { tree, name } = path
      ? await androidAgent<{ tree: FileNode[]; name: string }>('inspect', { path })
      : { tree: [], name: '' };
    if (version !== this.workspaceVersion) return;
    localStorage.setItem(workspaceKey, path);
    this.workspace = path;
    this.folder = name;
    this.tree = tree;
    this.emit('workspace_loaded', { path, tree, name });
  }

  private async changeWorkspace(action: Action) {
    if (this.workspaceBusy) return;
    this.workspaceBusy = true;
    this.emit('android_workspace_status', { busy: true });
    try {
      if (action.action === 'close_folder') {
        await this.selectWorkspace('');
      } else {
        const { path } = await androidAgent<{ path?: string }>('pick_folder');
        if (path) await this.selectWorkspace(path);
      }
      this.emit('android_workspace_status');
    } catch (error) {
      this.emit('android_workspace_status', { message: errorMessage(error) });
    } finally {
      this.workspaceBusy = false;
    }
  }

  private async inspectFile(filename: string) {
    const path = this.workspace;
    if (!path) return;
    try {
      const { content } = await androidAgent<{ content: string }>('inspect', { path, file: filename });
      if (this.workspace === path) this.emit('file_content', { filename, content });
    } catch (error) {
      this.emit('android_workspace_status', { message: errorMessage(error) });
    }
  }

  private stopRun(run: Run) {
    if (run.cancelled || run.reviewExpired) return;
    run.cancelled = true;
    this.settleReview(run, 'stopped');
    if (run.workspace) void androidAgent('stop', { runId: run.id }).catch(() => {});
    this.runStatus(run, 'Stopping…');
  }

  private async submit(run: Run, prompt: string, path: string, deepThink?: boolean) {
    this.runStatus(run, 'Sending to DeepSeek…');
    const fields = { prompt, path, ...(typeof deepThink === 'boolean' ? { deepThink } : {}) };
    let filled = await page('fill', fields);
    for (let retry = 0; retry < 4 && filled.state === 'checking_thinking' && !run.cancelled; retry++) {
      await pause(150);
      if (!run.cancelled) filled = await page('fill', { ...fields, confirmThinking: true });
    }
    if (run.cancelled) return;
    if (filled.state !== 'filled') {
      if (filled.state !== 'checking_thinking' && filled.state !== 'thinking_unavailable') this.applyStatus(filled);
      throw new Error(filled.detail || (filled.state === 'busy' ? 'DeepSeek is still generating a reply.' : 'DeepSeek could not prepare this prompt.'));
    }
    let submitted = await page('submit');
    for (let retry = 0; retry < 4 && submitted.state === 'awaiting_send' && !run.cancelled; retry++) {
      await pause(150);
      if (!run.cancelled) submitted = await page('submit');
    }
    if (submitted.state === 'submitted') {
      run.submitted = run.providerPending = true;
      return submitted;
    }
    if (!run.cancelled) {
      this.applyStatus(submitted);
      throw new Error(submitted.detail || 'DeepSeek did not accept the prompt.');
    }
  }

  private async waitForReply(run: Run, session: Session) {
    this.runStatus(run, 'Waiting for DeepSeek…');
    let text = '';
    let stableSince = Date.now();
    const deadline = Date.now() + 180000;
    while (!run.cancelled && Date.now() < deadline) {
      await pause(750);
      if (run.cancelled) return;
      const result = await page('poll');
      if (result.path && result.path !== session.path) {
        session.path = result.path;
        this.save();
      }
      if (result.state === 'sign_in' || result.state === 'challenge' || result.state === 'unavailable') {
        this.applyStatus(result);
        throw new Error(result.detail || 'DeepSeek needs attention on its website before it can reply.');
      }
      if (result.state !== 'reply' || !result.text) continue;
      if (result.text !== text) {
        text = result.text;
        stableSince = Date.now();
        if (!run.workspace && this.current === session) this.emit('agent_streaming', { runId: run.id, text });
      }
      if (result.busy) stableSince = Date.now();
      if (Date.now() - stableSince < 3000) continue;
      run.providerPending = false;
      return { text, code: result.code, rawText: result.rawText };
    }
    if (!run.cancelled) throw new Error('DeepSeek did not finish a reply within three minutes. Check the conversation on its website.');
  }

  private message(run: Run, session: Session, text: string, fields: Partial<ChatMessage> = {}) {
    const ts = Date.now();
    const reply: ChatMessage = { id: crypto.randomUUID(), role: 'agent', text, ts, timestamp: timestamp(ts), ...fields };
    session.messages.push(reply);
    session.updatedAt = new Date(ts).toISOString();
    this.save();
    this.emit('agent_message', { ...reply, runId: run.id, msgId: reply.id, sessionId: session.id });
  }

  private review(run: Run, target: AndroidReviewTarget) {
    const proposal: AndroidReview = {
      ...this.identity(run), ...target, proposalId: crypto.randomUUID(), expiresAt: Date.now() + reviewTimeout
    };
    if (JSON.stringify(proposal).length > 4_000_000) throw new Error('The Android operation was too large to display for review and was blocked.');
    // Persist only the waiting owner's ID. A new WebView can release it, but cannot recover approval authority.
    try {
      localStorage.setItem(reviewOwnerKey, run.id);
    } catch {
      throw new Error('Android could not record the review owner. The operation was blocked.');
    }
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
    if (decision === 'approved') {
      try {
        // After this point native execution may start. Cold recovery must never replay it.
        if (localStorage.getItem(reviewOwnerKey) !== run.id) throw new Error('Review owner changed');
        localStorage.removeItem(reviewOwnerKey);
      } catch {
        decision = 'stopped';
        this.notice = 'Android could not confirm approval ownership. The operation was blocked.';
        run.cancelled = true;
      }
    }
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
    if (reviewed === 'rejected') return { success: false, error: this.notice };
    if (run.cancelled) return { success: false, error: 'The Android run was stopped.' };
    this.emit('tool_started', { runId: run.id, action, target, sessionId: session.id });
    const label = `${action.replace(/_/g, ' ')}${target ? ` · ${target}` : ''}`;
    this.runStatus(run, label);
    if (run.cancelled) return { success: false, error: 'The Android run was stopped.' };
    if (command) this.emit('terminal_echo', { commandId: run.id, command, cwd: run.folder });
    let result: ToolResult;
    try {
      result = run.cancelled ? { success: false, error: 'The Android run was stopped.' }
        : await androidAgent<ToolResult>('tool', { runId: run.id, tool },
          output => this.emit('terminal_live_output', { ...output, commandId: run.id }));
    } catch (error) {
      result = { success: false, error: errorMessage(error) };
      if (command) this.emit('terminal_live_output', { line: result.error, isErr: true, commandId: run.id });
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
        const tree = await androidAgent<{ tree: FileNode[] }>('inspect', { path: run.workspace }).catch(() => undefined);
        if (tree && version === this.workspaceVersion) {
          this.tree = tree.tree;
          this.emit('workspace_loaded', { path: run.workspace, name: this.folder, tree: this.tree });
        }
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
    if (!prompt || prompt.length > 65000 || action.attachments?.length || action.skill) {
      this.emit('session_access', { status: this.access, detail: this.statusDetail, requestId: action.requestId });
      this.emit('error', { message: 'Android provider chat accepts up to 65,000 characters of plain text.' });
      return;
    }
    if (this.workspaceBusy || this.recoveringReview) {
      this.emit('session_access', { status: this.access, detail: this.statusDetail, requestId: action.requestId });
      this.emit('error', { message: this.recoveringReview ? this.notice || 'Wait for Android review cleanup before sending.'
        : 'Wait for the folder to finish opening before sending.' });
      return;
    }
    if (this.run || this.access !== 'ready' || (action.sessionId || undefined) !== this.current?.id) {
      this.emit('session_access', { status: this.access, detail: this.statusDetail, requestId: action.requestId });
      this.emit('error', { message: 'DeepSeek is still connecting or changing chats. Try again when it is connected.' });
      return;
    }

    const run: Run = {
      id: crypto.randomUUID(), workspace: this.workspace, folder: this.folder, sessionId: this.current?.id,
      cancelled: false, submitted: false, providerPending: false, status: 'Preparing run…'
    };
    this.run = run;
    clearTimeout(this.timer);
    this.notice = '';
    this.completion = null;
    this.publishState();
    let session = this.current;
    const viewVersion = this.viewVersion;
    let failure: string | undefined;
    try {
      if (run.workspace) {
        await androidAgent('begin', { runId: run.id, path: run.workspace });
        if (run.cancelled) return;
        this.tools = (await androidAgent<{ tools: AndroidTool[] }>('capabilities')).tools;
      }
      const providerPrompt = run.workspace ? agentPrompt(run.folder, this.tools, prompt)
        : session?.systemPromptSent && !session.workspacePath ? prompt : `${systemPrompt}

USER TASK:
${prompt}`;
      if (run.cancelled) return;
      const submitted = await this.submit(run, providerPrompt, session?.path || '/', action.deepThink);
      if (!submitted) return;
      const ts = Date.now();
      if (!session) {
        session = { id: crypto.randomUUID(), title: prompt.slice(0, 70), updatedAt: '', provider: 'deepseek', messages: [] };
        this.sessions.unshift(session);
      }
      session.path = submitted.path || session.path;
      session.workspacePath = run.workspace || undefined;
      session.systemPromptSent = true;
      session.updatedAt = new Date(ts).toISOString();
      session.messages.push({ id: action.requestId || crypto.randomUUID(), role: 'user', text: prompt, ts, timestamp: timestamp(ts) });
      run.sessionId = session.id;
      const viewingThisRun = this.viewVersion === viewVersion;
      if (viewingThisRun) this.current = session;
      this.publishState();
      this.save();
      if (viewingThisRun || this.current === session) this.emit('session_loaded', { session });
      let retries = 0;
      for (let turn = 0; turn < 30 && !run.cancelled; turn++) {
        const reply = await this.waitForReply(run, session);
        if (!reply || run.cancelled) return;
        if (!run.workspace) {
          this.message(run, session, reply.text);
          return;
        }
        const decision = parseDecision(reply.code, reply.rawText, reply.text);
        if (decision?.action === 'finish' && typeof decision.params.summary === 'string' && decision.params.summary.trim()) {
          this.message(run, session, decision.params.summary, { action: 'finish' });
          return;
        }
        let followup: string;
        if (!decision || decision.action === 'finish') {
          if (++retries > 2) throw new Error('DeepSeek did not return a usable Android agent action after three attempts.');
          followup = 'Reply with exactly one fenced JSON code block in the requested action format. Use finish with a plain-text params.summary when done.';
        } else {
          retries = 0;
          const result = await this.useTool(run, session, decision, action);
          followup = `TOOL RESULT (${decision.action}):
${JSON.stringify(result)}
Continue the requested task with exactly one fenced JSON action.`;
        }
        if (run.cancelled) return;
        await this.submit(run, followup, session.path || '/', action.deepThink);
      }
      if (!run.cancelled) throw new Error('The Android agent reached the 30-turn limit.');
    } catch (error) {
      failure = errorMessage(error);
      if (!run.cancelled && failure !== expiryMessage) this.emit('error', { runId: run.id, sessionId: run.sessionId ?? null, message: failure });
    } finally {
      if (!run.submitted) this.emit('session_access', { status: this.access, detail: this.statusDetail, requestId: action.requestId });
      if (run.providerPending) await page('stop').catch(() => {});
      if (run.workspace) {
        try {
          await androidAgent('end', { runId: run.id });
          if (localStorage.getItem(reviewOwnerKey) === run.id) localStorage.removeItem(reviewOwnerKey);
        } catch {
          failure ||= 'Android could not confirm run cleanup. Restart the app before retrying.';
          this.notice = failure;
        }
      }
      const completion: AndroidRunCompletion = {
        runId: run.id, requestId: action.requestId, promptSent: run.submitted,
        outcome: run.cancelled ? 'stopped' : failure ? 'failed' : 'completed', message: failure || this.notice || undefined
      };
      this.run = undefined;
      this.completion = completion;
      this.emit(run.cancelled ? 'task_stopped' : 'task_finished', { ...completion });
      this.publishState();
      if (!this.run && this.readyState === WebSocket.OPEN) {
        if (this.viewVersion !== viewVersion && this.current !== session) void this.open(this.current, this.navigationId);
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
      case 'close_folder':
        void this.changeWorkspace(action);
        break;
      case 'read_file':
        if (action.filename) void this.inspectFile(action.filename);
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
        if (run && !run.cancelled && proposal && action.runId === proposal.runId &&
            action.proposalId === proposal.proposalId && action.action.endsWith(proposal.kind)) {
          this.settleReview(run, action.action.startsWith('approve') ? 'approved' : 'rejected');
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
