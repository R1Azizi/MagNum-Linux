export interface Attachment {
  id: string;
  name: string;
  size: number;
  type: string;
  base64?: string;
  url?: string;
  file?: string;
}

export interface EditSummary { isNew?: boolean; id: number; file: string; added: number; deleted: number; status?: string; }
export interface DiffLineData { type: 'add' | 'del' | 'ctx'; text: string; }
export interface EditDetail { isNew?: boolean; id: number; file: string; status?: string; added: number; deleted: number; truncated?: boolean; diff: DiffLineData[]; }

export interface ChatMessage {
  id: string;
  role: 'user' | 'agent';
  text: string;
  skill?: string;
  thought?: string;
  action?: string;
  isError?: boolean;
  timestamp?: string;
  ts?: number;
  attachments?: Attachment[];
  edits?: EditSummary[];
  files?: string[];
  file?: string;
  command?: string;
  androidSubmission?: AndroidEffectOutcome;
  androidContinuation?: unknown;
  androidEffect?: AndroidRunCheckpoint['effect'];
}

export interface FileNode {
  name: string;
  relPath: string;
  isDir: boolean;
  children?: FileNode[];
}

export interface AndroidPreviewRange {
  startLine: number;
  startColumn: number;
  endLine: number;
}

export interface AndroidPreviewWindow {
  text: string;
  stop: 'eof' | 'range' | 'outputLimit' | 'scanLimit';
  nextLine: number | null;
  nextColumn: number | null;
  scannedBytes: number;
}

export type AndroidWorkspaceWait = 'timeout' | 'blocked';

export interface AndroidWorkspaceStatus {
  busy: boolean;
  picking?: boolean;
  message?: string;
  wait?: AndroidWorkspaceWait;
  retry?: boolean;
}

export interface AndroidFilePreview {
  filename: string;
  chunks: string[];
  earlierTextDiscarded: boolean;
  loading: boolean;
  error?: string;
  stop?: AndroidPreviewWindow['stop'];
  wait?: AndroidWorkspaceWait;
}

export type ModelProvider = 'deepseek' | 'gemini' | 'chatgpt' | 'zai';
export type ZaiThinkingLevel = 'low' | 'high' | 'max';

export interface SessionMeta {
  id: string;
  title: string;
  updatedAt: string;
  workspacePath?: string;
  provider?: ModelProvider;
}

export interface SessionSnapshot extends SessionMeta {
  messages: ChatMessage[];
  hasMore?: boolean;
  totalMessageCount?: number;
}

export interface RunDescriptor {
  runId: string;
  provider: ModelProvider;
  accountKey: string;
  sessionId: string | null;
}

export interface InspectionCapabilities {
  workspaceEditor?: boolean;
  runActivity: boolean;
  gitChanges: boolean;
}

export interface ExecutionState {
  event: 'execution_state';
  settings?: { readAccess: 'workspace'; startupRestore?: AppSettings['startupRestore']; ignoredPatterns?: string[] };
  run: RunDescriptor | null;
  session: SessionSnapshot | null;
  pendingPatches: EditSummary[];
  pendingCommand: string | null;
  commandId: string | null;
  cwd: string | null;
  captcha: { active: true; message: string } | null;
  capabilities: InspectionCapabilities;
}

export interface AndroidRunIdentity {
  runId: string;
  sessionId: string | null;
  workspace: { path: string; name: string };
}

export type AndroidReviewTarget =
  | { kind: 'patch'; operation: 'patch_file' | 'create_file'; edits: { file: string; search: string; replace: string }[] }
  | { kind: 'command'; command: string };

export type AndroidReview = AndroidRunIdentity & AndroidReviewTarget & {
  proposalId: string;
  expiresAt: number;
};

export type AndroidReviewDecision = 'approved' | 'rejected' | 'stopped' | 'expired';

export type AndroidEffectOutcome = 'unsubmitted' | 'observed' | 'unknown';

export interface AndroidTurnBinding {
  turnId: string;
  viewId: string;
  documentId: string;
  routeId: string;
  path: string;
}

export interface AndroidRunCheckpoint extends AndroidRunIdentity {
  sessionId: string;
  version: 1;
  revision: number;
  ownerId: string;
  startedAt: number;
  requestId: string;
  prompt: string;
  promptStatus: AndroidEffectOutcome;
  conversationPath?: string;
  turn?: AndroidTurnBinding;
  providerPending: boolean;
  stopRequested?: boolean;
  effect?: {
    kind: 'submit' | 'tool';
    turnId: string;
    outcome: AndroidEffectOutcome;
    action?: string;
    target?: string;
    targets?: string[];
    digest: string;
  };
  continuation?: unknown;
  reviewPending?: boolean;
  completion?: AndroidRunCompletion;
}

export interface AndroidRunCompletion extends AndroidRunIdentity {
  requestId?: string;
  promptStatus: AndroidEffectOutcome;
  outcome: 'completed' | 'failed' | 'stopped' | 'interrupted';
  stop: 'none' | 'requested' | 'confirmed';
  message?: string;
}

export interface AndroidExecutionState {
  event: 'android_execution_state';
  revision: number;
  run: AndroidRunIdentity | null;
  review: AndroidReview | null;
  status: string;
  notice: string;
  storageError?: string;
  completion: AndroidRunCompletion | null;
  cleanupPending: boolean;
  openReview?: boolean;
}

export interface PatchProposal {
  file: string;
  search?: string;
  replace?: string;
}

export type RightPanelTab = 'activity' | 'review' | 'changes' | 'browser' | 'terminal' | 'files' | null;

export interface BrowserViewState {
  url: string;
  title: string;
  isLoading: boolean;
  viewport?: { width: number; height: number };
  screenshot: string | null;
  textPreview?: string;
}

export interface RunSummary {
  runId: string;
  provider: ModelProvider;
  startedAt: number;
  workspace?: string | null;
  endedAt: number | null;
  step: string;
  outcome: 'completed' | 'stopped' | 'failed' | 'interrupted' | null;
}

export interface RunActivityEvent {
  id: number;
  ts: number;
  type: 'tool_started' | 'tool_result' | 'file_edit' | 'approval' | 'error' | 'stop_requested';
  action?: string;
  target?: string;
  message?: string;
  status?: string;
  exitCode?: number | null;
  signal?: string | null;
  output?: string | null;
  hadOutput?: boolean;
  editId?: number;
}

export interface RunActivity extends RunSummary {
  events: RunActivityEvent[];
  hasEarlier: boolean;
  edits?: EditSummary[];
}

export type GitLayer = 'staged' | 'unstaged' | 'untracked';
export interface GitChange { file: string; original?: string; state: string; }
export type GitResult =
  | { status: 'ready'; files?: GitChange[]; root?: string; diff?: DiffLineData[]; truncated?: boolean }
  | { status: 'no-workspace' | 'non-git' | 'unavailable' | 'error'; message?: string };

/** Supported subset of the upstream v1 preferences. */
export interface AppSettings {
  newMessageBehavior: 'queue' | 'interrupt';
  completionSound: boolean;
  systemNotifications: boolean;
  showTips: boolean;
  startupRestore: 'default' | 'clean';
  toolDensity: 'compact' | 'detailed';
  chatWidth: 'narrow' | 'default' | 'wide';
  codeWordWrap: boolean;
  reduceTransparency: boolean;
  uiZoom: number;
  codeFontSize: number;
  submitWithCtrlEnter: boolean;
  readAccess: 'workspace';
}

export interface QueuedPrompt extends RunDescriptor {
  id: string;
  navigationId: number;
  workspacePath: string;
  text: string;
  attachments: Attachment[];
  skillId: string | null;
  autoApplyPatch: boolean;
  autoApproveCommand: boolean;
  ignoredPatterns: string[];
  interruptId?: string;
}

export interface FileContentMeta {
  revision?: string;
  isBinary?: boolean;
  imageDataUrl?: string;
  isDir?: boolean;
  error?: string;
}

export type EditorAction = 'read_file' | 'save_file' | 'create_workspace_item' |
  'rename_workspace_item' | 'delete_workspace_item' | 'refresh_files';
export interface EditorReply extends FileContentMeta {
  event: string;
  action: EditorAction;
  workspaceId: string;
  requestId: string;
  filename: string;
  content?: string;
  newPath?: string;
  ok: boolean;
}
