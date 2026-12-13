import { WorkspaceEditor } from './workspaceEditor';
import { DesktopQueue } from './desktopQueue';
import type { AppSettings, QueuedPrompt } from '../types';
import { playCompletionSound, applyAppearanceVars, loadAppSettings, saveAppSettings, savedPatterns, validPatterns, validateSettings } from '../utils/appSettings';
import { useState, useEffect, useRef, useCallback } from 'react';
import { invoke, isTauri } from '@tauri-apps/api/core';
import type {
  AndroidFilePreview, AndroidPreviewRange, AndroidWorkspaceStatus, AndroidPreviewWindow, AndroidExecutionState, AndroidReview, Attachment, ChatMessage, EditDetail, EditSummary, ExecutionState, FileNode, InspectionCapabilities,
  ModelProvider, RightPanelTab, RunDescriptor, SessionMeta, SessionSnapshot
} from '../types';
import type { AndroidTool } from './androidAgent';
import { LocalRunActivity } from './localRunActivity';
import type { Cursor } from './androidChatHistory';
import { translations, type Language } from '../i18n/translations';
import { getCurrentWindow, UserAttentionType } from '@tauri-apps/api/window';
import { embeddedBrowser } from '../utils/embeddedBrowser';
import { isAndroid } from '../utils/platform';
import { getAndroidProviderTransport, type ChatTransport } from './androidProviderTransport';
import {
  bindAttachmentSender, stageAttachments as stageAtts,
  unstageAttachment as unstageAtt
} from '../utils/attachmentStaging';
import type { ProvidersStatus } from '../components/layout/ConnectionDock';
import { getModelCharLimit, getProviderDisplayName } from '../utils/providerLimits';

const PROVIDER_IDS = ['deepseek', 'gemini', 'chatgpt', 'zai'] as const;
type ProviderId = ModelProvider;
type LimitedProvider = Extract<ProviderId, 'gemini' | 'chatgpt' | 'zai'>;
const accessLabels = {
  checking: 'checkingAccess',
  missing: 'missingAccess',
  denied: 'deniedAccess',
  disconnected: 'disconnectedAccess',
  sign_in: 'signInAccess',
  temporary: 'temporaryAccess'
} as const;
function promptId() {
  // Desktop webviews may lack the secure-context-only UUID API.
  return crypto.randomUUID?.() ?? Array.from(crypto.getRandomValues(new Uint32Array(4))).join('-');
}

function readDefaultProvider(): ProviderId {
  if (isAndroid) return 'deepseek';
  const saved = localStorage.getItem('magnum_default_provider') as ProviderId | null;
  return saved && PROVIDER_IDS.includes(saved) ? saved : 'deepseek';
}
function readDeepThinkDefault(): boolean {
  return localStorage.getItem('magnum_deepseek_deepthink') !== '0';
}


export async function getBackendPort(): Promise<number> {
  // Prefer the blocking variant which waits for the freshly-spawned server
  // to write .backend-port (avoids reading a stale value left by a previous
  // run and hanging on a wrong/dead port).
  try {
    const port = await invoke<number>('wait_backend_port');
    if (port && typeof port === 'number' && port > 0) {
      return port;
    }
  } catch (err) {
    console.warn('[backend-port] wait_backend_port failed, falling back:', err);
  }
  try {
    const port = await invoke<number>('get_backend_port');
    if (port && typeof port === 'number' && port > 0) {
      return port;
    }
  } catch (err) {
    console.warn('[backend-port] Rust command failed:', err);
  }
  return 5454;
}

async function getWsToken(port: number): Promise<string> {
  try {
    const token = await invoke<string>('read_ws_token');
    if (token && typeof token === 'string' && token.length === 64) {
      return token;
    }
  } catch (err) {
    console.warn('[ws-token] Rust command failed, trying HTTP fallback:', err);
  }

  try {
    const res = await fetch(`http://127.0.0.1:${port}/api/ws-token`);
    const data = await res.json();
    if (data?.token) return data.token;
  } catch (err) {
    console.warn('[ws-token] HTTP fallback also failed:', err);
  }

  if (import.meta.env.DEV) {
    console.warn('[ws-token] Using empty token in DEV mode — unsafe for production!');
    return '';
  }
  throw new Error('Could not obtain WebSocket token');
}

const firstPreviewRange = { startLine: 1, startColumn: 0, endLine: 500 };
const retainedPreviewWindows = 8;
const maxPreviewLine = 8 * 1024 * 1024 + 1;

type PreviewState = AndroidFilePreview & {
  requestId: string;
  range: AndroidPreviewRange;
  nextRange?: AndroidPreviewRange;
};

export function useMagNumSocket(onOpenRightTab: (tab: RightPanelTab) => void, lang: Language = 'en') {
  const langRef = useRef<Language>(lang);
  useEffect(() => { langRef.current = lang; }, [lang]);
  const [appSettings, setAppSettings] = useState(loadAppSettings);
  const [ignoredPatterns, setIgnoredPatterns] = useState(() => savedPatterns() ??
    ['node_modules', '.git', 'dist', 'build', '.next', 'magnum-profile', 'target', '.kilo', '.clinerules']);
  const pendingRestore = useRef<AppSettings['startupRestore'] | undefined>(undefined);
  const pendingFilters = useRef<string[] | undefined>(undefined);
  useEffect(() => { applyAppearanceVars(appSettings); }, [appSettings]);

  const [ws, setWs] = useState<ChatTransport | null>(null);
  const sendActionRef = useRef<(action: string, payload?: Record<string, any>) => void>(() => {});
  useEffect(() => {
    bindAttachmentSender((action, payload) => sendActionRef.current(action, payload));
    return () => bindAttachmentSender(null);
  }, []);

  const [accountInfo, setAccountInfo] = useState<{ isLoggedIn: boolean; email?: string }>({ isLoggedIn: false });
  const [editor] = useState(() => new WorkspaceEditor());
  const [activeWorkspace, setActiveWorkspace] = useState<string>('');
  const [fileTree, setFileTree] = useState<FileNode[]>([]);
  const [selectedFileName, setSelectedFileName] = useState('');
  const [selectedFileContent, setSelectedFileContent] = useState<string | null>(null);
  const [fileTreeTruncated, setFileTreeTruncated] = useState(false);
  const [androidPreview, setAndroidPreview] = useState<PreviewState | null>(null);
  const previewRef = useRef<PreviewState | null>(null);
  const previewSequence = useRef(0);
  const previewWorkspace = useRef<{ path: string; generation: number } | null>(null);
  const updatePreview = (preview: PreviewState | null) => {
    previewRef.current = preview;
    setAndroidPreview(preview);
  };
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [streamingState, setStreamingState] = useState<{ text?: string; thought?: string; action?: string | null } | null>(null);
  const streamingTextRef = useRef<string>('');
const lastErrorRef = useRef<{ text: string; ts: number }>({ text: '', ts: 0 });
  const [animateId, setAnimateId] = useState<string | null>(null);
  const desktopProtocol = useRef(false);
  const activityProtocol = useRef(false);
  const localActivity = useRef<LocalRunActivity | null>(null);
  localActivity.current ??= new LocalRunActivity(isAndroid);
  const [inspectorCapabilities, setInspectorCapabilities] = useState<InspectionCapabilities>({ runActivity: isAndroid, gitChanges: false });
  const androidOlder = useRef<Cursor | undefined>(undefined);
  const [olderChats, setOlderChats] = useState<Cursor>();
  const [androidStorageError, setAndroidStorageError] = useState('');
  const [engineConnected, setEngineConnected] = useState(false);
  const [inspectionRevision, setInspectionRevision] = useState(0);
  const inspectorSequence = useRef(0);
  const inspectorReplies = useRef(new Map<string, (data?: any) => void>());
  const [queuedPrompts, setQueuedPrompts] = useState<QueuedPrompt[]>([]);
  const [queue] = useState(() => new DesktopQueue(setQueuedPrompts));
  const [queueNotice, setQueueNotice] = useState('');
  const [completedRun, setCompletedRun] = useState('');
  useEffect(() => {
    if (!completedRun) return;
    const timer = setTimeout(() => setCompletedRun(''), 4000);
    return () => clearTimeout(timer);
  }, [completedRun]);
  const activeRun = useRef<string | null>(null);
  const activeCommand = useRef<string | null>(null);
  const pendingRequest = useRef<string | null>(null);
  const [runId, setRunId] = useState<string | null>(null);
  const [commandId, setCommandId] = useState<string | null>(null);
  const [isRunning, setIsRunning] = useState(false);
  const [agentStatus, setAgentStatus] = useState<string>('');
const [networkRetry, setNetworkRetry] = useState<{ attempt: number; max: number } | null>(null);
  const [verificationMessage, setVerificationMessage] = useState<string | null>(null);
  const [cooldownUntil, setCooldownUntil] = useState<Record<LimitedProvider, number>>({ gemini: 0, chatgpt: 0, zai: 0 });
  const [isDeepThink, setIsDeepThink] = useState(readDeepThinkDefault);
  const [selectedProvider, setSelectedProvider] = useState<ProviderId>(readDefaultProvider);
  const navigationId = useRef(0);
  const selectedRef = useRef(selectedProvider);
  selectedRef.current = selectedProvider;
  const [access, setAccess] = useState({ status: isAndroid ? 'checking' : 'ready', detail: '' });
  const [defaultProvider, setDefaultProviderState] = useState<ProviderId>(readDefaultProvider);
  const [geminiThinking, setGeminiThinkingLevel] = useState<'low' | 'medium' | 'high'>(() => {
    const saved = localStorage.getItem('magnum_gemini_thinking');
    return saved === 'low' || saved === 'high' ? saved : 'medium';
  });
  const geminiThinkingRef = useRef(geminiThinking);
  useEffect(() => { geminiThinkingRef.current = geminiThinking; }, [geminiThinking]);
  const [chatgptThink, setChatgptThinkState] = useState<boolean>(() => {
    const saved = localStorage.getItem('magnum_chatgpt_think');
    return saved !== '0';
  });
  const chatgptThinkRef = useRef(chatgptThink);
  useEffect(() => { chatgptThinkRef.current = chatgptThink; }, [chatgptThink]);
  const [zaiThinking, setZaiThinkingLevel] = useState<'low' | 'high' | 'max'>(() => {
    const saved = localStorage.getItem('magnum_zai_thinking');
    return saved === 'low' || saved === 'max' ? saved : 'high';
  });
  const zaiThinkingRef = useRef(zaiThinking);
  useEffect(() => { zaiThinkingRef.current = zaiThinking; }, [zaiThinking]);
  const [sessions, setSessions] = useState<SessionMeta[]>([]);
  const [currentSessionId, setCurrentSessionId] = useState<string | null>(null);
  const [pendingPatches, setPendingPatches] = useState<EditSummary[]>([]);
  const [androidReview, setAndroidReview] = useState<AndroidReview | null>(null);
  const [androidReviewNotice, setAndroidReviewNotice] = useState('');
  const [pendingCommand, setPendingCommand] = useState<string | null>(null);
  const [editDetails, setEditDetails] = useState<Record<number, EditDetail>>({});
  const [hasMoreMessages, setHasMoreMessages] = useState(false);
  const [totalMessageCount, setTotalMessageCount] = useState(0);
  const [isLoadingOlder, setIsLoadingOlder] = useState(false);
  const [connectionStatus, setConnectionStatus] = useState<'disconnected' | 'connecting' | 'connected'>('disconnected');
  const [providersStatus, setProvidersStatus] = useState<ProvidersStatus>({
    deepseek: 'disconnected', gemini: 'disconnected', chatgpt: 'disconnected', zai: 'disconnected'
  });
  const [androidTools, setAndroidTools] = useState<AndroidTool[] | null>(null);
  const [androidWorkspaceStatus, setAndroidWorkspaceStatus] = useState<AndroidWorkspaceStatus>({ busy: false });
  const [androidRunWorkspace, setAndroidRunWorkspace] = useState({ path: '', name: '' });
  const [androidFolderName, setAndroidFolderName] = useState('');
  const [recentWorkspaces, setRecentWorkspaces] = useState<string[]>([]);
  const [terminalLogs, setTerminalLogs] = useState<{ line: string; kind: string; ts: number }[]>([]);
  const [patchHistory, setPatchHistory] = useState<{ file: string; success: boolean; message?: string; ts: number }[]>([]);
  const [termLines, setTermLines] = useState<{ type: 'out' | 'err' | 'echo' | 'sys'; text?: string; cwd?: string; command?: string }[]>([]);
  const [termCwd, setTermCwd] = useState<string>('');
  const pushTerm = (l: any) => setTermLines(prev => { const n = [...prev, l]; return n.length > 2000 ? n.slice(n.length - 2000) : n; });
  const [revertedEditIds, setRevertedEditIds] = useState<number[]>([]);
  const [diagnosticResult, setDiagnosticResult] = useState<any>(null);
  const [folderPickerOpen, setFolderPickerOpen] = useState(false);
  const [folderPickerNotice, setFolderPickerNotice] = useState('');
  const browsePending = useRef(new Map<string, (d: any) => void>());
  const selectedFileNameRef = useRef(selectedFileName);
const currentSessionIdRef = useRef<string | null>(currentSessionId);


  useEffect(() => {
    selectedFileNameRef.current = selectedFileName;
  }, [selectedFileName]);

  useEffect(() => {
    currentSessionIdRef.current = currentSessionId;
  }, [currentSessionId]);

  useEffect(() => {
    let socket: ChatTransport | null = null;
    let retries = 0;
    let disposed = false;
    let reconnectTimer: ReturnType<typeof setTimeout> | undefined;
    let wsToken: string = '';
    let port: number = 5454;

    const resolveAtts = (msgs: ChatMessage[]): ChatMessage[] => msgs.map(m => {
      if (!Array.isArray(m.attachments) || m.attachments.length === 0) return m;
      return {
        ...m,
        attachments: m.attachments.map(a =>
          (a.base64 || a.url || !a.file) ? a : {
            ...a,
            url: `http://127.0.0.1:${port}/api/attachment?file=${encodeURIComponent(a.file!)}&token=${encodeURIComponent(wsToken)}`
          }
        )
      };
    });

    const removeOptimisticPrompt = (requestId?: string | null) => {
      if (requestId) setMessages(prev => prev.filter(message => message.id !== requestId));
    };

    const applyRunSession = (run: RunDescriptor, session: SessionSnapshot | null) => {
      selectedRef.current = run.provider;
      setSelectedProvider(run.provider);
      currentSessionIdRef.current = run.sessionId;
      setCurrentSessionId(run.sessionId);
      setMessages(resolveAtts(session?.messages || []));
      setHasMoreMessages(Boolean(session?.hasMore));
      setTotalMessageCount(session?.totalMessageCount ?? session?.messages.length ?? 0);
      setIsLoadingOlder(false);
      setAccess({ status: 'ready', detail: '' });
    };

    const initializeAndConnect = async () => {
      if (isAndroid) {
        connect();
        return;
      }
      try {
        port = await getBackendPort();
        embeddedBrowser.setPort(port);
        wsToken = await getWsToken(port);

      } catch (err) {
        console.error('[ws] Could not get token/port:', err);
      }
      connect();
    };

    const reconcileAndroid = () => {
      if (socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify({ action: 'get_android_execution_state' }));
    };
    const onVisibilityChange = () => {
      if (document.visibilityState === 'visible') reconcileAndroid();
    };

    const connect = () => {
      let needsRestore = true;
      if (disposed) return;
      const wsUrl = wsToken
        ? `ws://127.0.0.1:${port}?token=${encodeURIComponent(wsToken)}`
        : `ws://127.0.0.1:${port}`;
      socket = isAndroid ? getAndroidProviderTransport() : new WebSocket(wsUrl);
      let androidRevision = -1;
      let shownProposal: string | undefined;
      const onOpen = () => {
        setEngineConnected(true);
        retries = 0;
        if (isAndroid) {
          socket?.send(JSON.stringify({ action: 'restore_android_view' }));
          return;
        }
        const lang = localStorage.getItem('magnum_lang') === 'fa' ? 'fa' : 'en';
        socket?.send(JSON.stringify({ action: 'set_default_provider', provider: readDefaultProvider() }));
        socket?.send(JSON.stringify({ action: 'set_language', lang }));
        socket?.send(JSON.stringify({ action: 'set_chatgpt_think', enabled: localStorage.getItem('magnum_chatgpt_think') !== '0' }));
        socket?.send(JSON.stringify({ action: 'set_deep_think', enabled: localStorage.getItem('magnum_deepseek_deepthink') !== '0' }));
        socket?.send(JSON.stringify({ action: 'set_thinking_level', level: geminiThinkingRef.current }));
        socket?.send(JSON.stringify({ action: 'set_zai_thinking', level: zaiThinkingRef.current }));
        socket?.send(JSON.stringify({ action: 'get_sessions' }));
        socket?.send(JSON.stringify({ action: 'get_terminal_logs' }));
        socket?.send(JSON.stringify({ action: 'get_recent_workspaces' }));
      };
      socket.onopen = onOpen;
      socket.onmessage = (event) => {
        if (!isAndroid && typeof event.data === 'string' && event.data.length > 16_000_000) {
          console.warn('[ws] dropped oversized payload:', event.data.length);
          return;
        }
        const data = JSON.parse(event.data);
        if (data.navigationId !== undefined && data.navigationId !== navigationId.current) return;
        if (['run_history', 'run_activity', 'workspace_changes'].includes(data.event)) {
          inspectorReplies.current.get(data.requestId)?.(data.error && isAndroid ? undefined : data);
          return;
        }
        if (data.event === 'run_activity_changed') {
          setInspectionRevision(value => value + 1);
          return;
        }
        if (data.runId && !['run_started', 'run_busy', 'runtime_busy'].includes(data.event) && data.runId !== activeRun.current) return;
        if (data.commandId && data.event !== 'terminal_echo' && data.event !== 'execution_state' && data.commandId !== activeCommand.current) return;
        if (!isAndroid && !activityProtocol.current && data.event !== 'execution_state' &&
            data.event !== 'android_execution_state' && localActivity.current?.receive(data)) {
          setInspectionRevision(value => value + 1);
        }
        const copy = translations[langRef.current];
        switch (data.event) {
          case 'android_execution_state': {
            const { revision, run, review, status, notice, storageError, openReview } = data as AndroidExecutionState;
            if (!isAndroid || revision < androidRevision) break;
            androidRevision = revision;
            if (!run && activeRun.current) setStreamingState(null);
            activeRun.current = run?.runId ?? null;
            setRunId(activeRun.current);
            setIsRunning(Boolean(run));
            setAgentStatus(status);
            setAndroidRunWorkspace(run?.workspace ?? { path: '', name: '' });
            setAndroidReview(review);
            setAndroidReviewNotice(notice);
            setAndroidStorageError(storageError || '');
            if (review && openReview && shownProposal !== review.proposalId) onOpenRightTab('review');
            shownProposal = review?.proposalId;
            break;
          }
          case 'settings_updated':
          case 'execution_state': {
            if (!isAndroid && data.settings) {
              // Seed only absent fields on upgrade. Reconnect snapshots otherwise win
              // unless this client still has an unacknowledged explicit change.
              const initial = data.event === 'execution_state';
              const { startupRestore, ignoredPatterns: filters } = data.settings;
              if (startupRestore === pendingRestore.current) pendingRestore.current = undefined;
              if (pendingRestore.current || (initial && startupRestore == null && loadAppSettings().startupRestore === 'clean')) {
                if (initial) socket?.send(JSON.stringify({ action: 'update_settings',
                  settings: { startupRestore: pendingRestore.current ?? 'clean' } }));
              } else if (startupRestore === 'clean' || startupRestore === 'default') {
                setAppSettings(prev => ({ ...prev, startupRestore }));
                saveAppSettings({ ...loadAppSettings(), startupRestore });
              }
              if (JSON.stringify(filters) === JSON.stringify(pendingFilters.current)) pendingFilters.current = undefined;
              const seed = pendingFilters.current ?? (filters == null ? savedPatterns() : undefined);
              if (initial && data.run && seed) {
                pendingFilters.current = seed;
              } else if (initial && seed) {
                socket?.send(JSON.stringify({ action: 'update_ignored_list', ignored: seed }));
              } else if (!pendingFilters.current && validPatterns(filters)) {
                setIgnoredPatterns(filters);
                try { localStorage.setItem('magnum_ignored_list', JSON.stringify(filters)); } catch {}
              }
            }
            if (data.event === 'settings_updated') break;
            const { run, session, commandId, cwd, pendingPatches, pendingCommand, captcha, capabilities } = data as ExecutionState;
            desktopProtocol.current = true;
            activityProtocol.current = capabilities.runActivity;
            setInspectorCapabilities(capabilities);
            if (!isAndroid) editor.connect(capabilities.workspaceEditor ? packet => {
              if (socket?.readyState !== WebSocket.OPEN) throw Error('Disconnected');
              socket.send(packet);
            } : undefined);
            setInspectionRevision(value => value + 1);
            activeRun.current = run?.runId ?? null;
            queue.disconnect();
            if (run) queue.start(run);
            activeCommand.current = commandId;
            setRunId(activeRun.current);
            setIsRunning(Boolean(run));
            if (run) {
              applyRunSession(run, session);
              needsRestore = false;
            }
            setAgentStatus(run ? copy.activeRunStatus(getProviderDisplayName(run.provider)) : '');
            setCommandId(commandId);
            setTermCwd(cwd || '');
            setPendingCommand(pendingCommand);
            setPendingPatches(pendingPatches);
            setVerificationMessage(captcha?.active ? captcha.message : null);
            break;
          }
          case 'run_started': {
            const run = data as RunDescriptor & { session: SessionSnapshot | null };
            if (run.sessionId !== currentSessionIdRef.current || selectedRef.current !== run.provider) {
              ++navigationId.current;
              applyRunSession(run, run.session);
            }
            queue.start(run);
            setQueueNotice('');
            activeRun.current = run.runId;
            setRunId(run.runId);
            setIsRunning(true);
            setAccess({ status: 'ready', detail: '' });
            break;
          }
          case 'queue_rejected':
            if (data.requestId && data.requestId === pendingRequest.current) {
              queue.clear();
              pendingRequest.current = null;
              removeOptimisticPrompt(data.requestId);
              setQueueNotice(copy.queueRejected);
            }
            break;
          case 'run_busy':
          case 'runtime_busy':
            if (data.requestId === pendingRequest.current) queue.clear();
            if (data.requestId && data.requestId === pendingRequest.current) {
              pendingRequest.current = null;
              removeOptimisticPrompt(data.requestId);
            }
            setAgentStatus(copy.activeRunStatus(getProviderDisplayName(data.provider)));
            break;
          case 'android_provider_status': {
            const status = ['ready', 'busy', 'missing'].includes(data.status) ? 'connected' : data.status === 'checking' ? 'connecting' : 'disconnected';
            setConnectionStatus(status);
            setProvidersStatus(p => ({ ...p, deepseek: status }));
            setAccountInfo({ isLoggedIn: status === 'connected' });
            setAccess({ status: data.status, detail: data.detail || '' });
            break;
          }
          case 'auth_status':
          case 'logged_in':
            setAccountInfo({ isLoggedIn: data.isLoggedIn ?? true, email: data.email || 'DeepSeek Online' });
            setConnectionStatus(data.isLoggedIn ?? true ? 'connected' : 'disconnected');
            setProvidersStatus(p => (data.isLoggedIn ?? true)
              ? { deepseek: 'connected', gemini: 'disconnected', chatgpt: 'disconnected', zai: 'disconnected' }
              : { ...p, deepseek: 'disconnected' });
            setAgentStatus('');
            break;
          case 'logged_out':
            setAccountInfo({ isLoggedIn: false, email: '' });
            setConnectionStatus('disconnected');
            setProvidersStatus(p => ({ ...p, deepseek: 'disconnected' }));
            break;
          case 'sessions_list':
            if (isAndroid) {
              setOlderChats(data.next);
              setSessions(previous => data.androidAppend
                ? [...new Map([...previous, ...(data.sessions || [])].map(item => [item.id, item])).values()]
                : data.sessions || []);
            } else setSessions(data.sessions || []);
            if (data.runId && data.currentSessionId) {
              if (!isAndroid && !queue.adopt(data, data.currentSessionId)) break;
              setCurrentSessionId(data.currentSessionId);
              currentSessionIdRef.current = data.currentSessionId;
              localStorage.setItem('magnum_last_chat_' + data.provider, data.currentSessionId);
            } else if (data.deletedSessionId && data.deletedSessionId === currentSessionIdRef.current) {
              queue.clear();
              localActivity.current?.remove(data.deletedSessionId);
              currentSessionIdRef.current = null;
              setCurrentSessionId(null);
              setMessages([]);
              setAccess({ status: 'ready', detail: '' });
            } else if (needsRestore && !activeRun.current && desktopProtocol.current) {
              const provider = selectedRef.current;
              const shared = data.sessions?.find((session: SessionMeta) => session.id === data.currentSessionId && session.provider === provider);
              const id = currentSessionIdRef.current || localStorage.getItem('magnum_last_chat_' + provider) || shared?.id;
              if (id && data.sessions?.some((s: SessionMeta) => s.id === id)) {
                setAccess({ status: 'checking', detail: '' });
                socket?.send(JSON.stringify({ action: 'load_session', sessionId: id, navigationId: ++navigationId.current }));
              } else if (data.currentSessionId) {
                setAccess({ status: 'checking', detail: '' });
                socket?.send(JSON.stringify({ action: 'new_chat', provider, navigationId: ++navigationId.current }));
              } else {
                if (currentSessionIdRef.current) {
                  currentSessionIdRef.current = null;
                  setCurrentSessionId(null);
                  setMessages([]);
                  setHasMoreMessages(false);
                }
                setAccess({ status: 'ready', detail: '' });
              }
            } else if (!isAndroid && !desktopProtocol.current && data.currentSessionId) setCurrentSessionId(data.currentSessionId);
            needsRestore = false;
            break;
          case 'chat_reset':
            queue.clear();
            currentSessionIdRef.current = null;
            if (data.provider) localStorage.removeItem('magnum_last_chat_' + data.provider);
            // The desktop engine sends reset before the provider is ready.
            // session_access for this navigation is what enables Send.
            if (desktopProtocol.current) setAccess({ status: 'checking', detail: '' });
            else setAccess({ status: 'ready', detail: '' });
            setMessages([]);
            setStreamingState(null);
            if (!activeRun.current) setIsRunning(false);
            setCurrentSessionId(null);
            setSessions(data.sessions || []);
            setAgentStatus('');
            setNetworkRetry(null);
            setPatchHistory([]);
            setPendingPatches([]);
            setPendingCommand(null);
            setRevertedEditIds([]);
            setHasMoreMessages(false);
            setTotalMessageCount(0);
            setIsLoadingOlder(false);
            break;
          case 'provider_restore_failed':
            if (data.provider === selectedRef.current && navigationId.current === 0)
              setAccess({ status: data.status, detail: data.detail || '' });
            break;
          case 'session_access':
            if (!isAndroid && data.provider && data.provider !== selectedRef.current) break;
            if (!isAndroid && data.requestId && queue.owner?.requestId && queue.owner.requestId !== data.requestId) break;
            if (data.runId && data.sessionId !== currentSessionIdRef.current) break;
            if (!isAndroid && data.sessionId && currentSessionIdRef.current && data.sessionId !== currentSessionIdRef.current) break;
            setAccess({ status: data.status, detail: data.detail || '' });
            if (data.status === 'ready' && data.sessionId) localStorage.setItem('magnum_last_chat_' + data.provider, data.sessionId);
            if (data.status !== 'ready') {
              queue.fail();
              if (isAndroid || (data.promptSent !== true && data.requestId && data.requestId === pendingRequest.current)) removeOptimisticPrompt(data.requestId);
            }
            break;
          case 'session_loaded':
            queue.clear();
            if (isAndroid) {
              setStreamingState(null);
              androidOlder.current = data.next;
            }
            currentSessionIdRef.current = data.session?.id || null;
            if (!isAndroid) setAccess({ status: desktopProtocol.current ? 'checking' : 'ready', detail: '' });
            if (!isAndroid && data.session?.id && data.session.provider) {
              localStorage.setItem('magnum_last_chat_' + data.session.provider, data.session.id);
            }
            setCurrentSessionId(data.session?.id || null);
            setMessages(resolveAtts(data.session?.messages || []));
            if (data.session?.provider) {
              selectedRef.current = isAndroid ? 'deepseek' : data.session.provider;
              setSelectedProvider(selectedRef.current);
            }
            if (!isAndroid) {
              setPendingPatches([]);
              setPendingCommand(null);
            }
            setRevertedEditIds([]);
            setTerminalLogs([]);
            setHasMoreMessages(Boolean(data.session?.hasMore));
            setTotalMessageCount(data.session?.totalMessageCount || (data.session?.messages || []).length);
            setIsLoadingOlder(false);
            setNetworkRetry(null);
            break;
          case 'android_workspace_capabilities':
            setAndroidTools(data.tools);
            break;
          case 'android_workspace_status':
            setAndroidWorkspaceStatus({ busy: Boolean(data.busy), picking: data.picking, message: data.message, wait: data.wait, retry: data.retry });
            break;
          case 'workspace_loaded':
            if (!isAndroid) editor.workspace(data.path, data.workspaceId || '');
            if (isAndroid) {
              if (previewWorkspace.current?.generation !== data.workspaceGeneration) updatePreview(null);
              previewWorkspace.current = { path: data.path, generation: data.workspaceGeneration };
              setFileTreeTruncated(Boolean(data.truncated));
              setAndroidFolderName(data.name || '');
              if (!activeCommand.current) setTermCwd(data.name || '');
            }
            if (queue.items.some(item => item.workspacePath !== data.path)) queue.clear();
            setActiveWorkspace(data.path);
            setFileTree(data.tree || []);
            break;
          case 'android_file_preview': {
            const pending = previewRef.current;
            if (!isAndroid || !pending?.loading || pending.requestId !== data.requestId ||
                pending.filename !== data.filename || previewWorkspace.current?.generation !== data.workspaceGeneration) break;
            if (data.error || data.wait) {
              updatePreview({ ...pending, loading: false, error: data.error, wait: data.wait });
              break;
            }
            const page: AndroidPreviewWindow = data.window;
            const chunks = page.text ? [...pending.chunks, page.text] : pending.chunks;
            let nextRange: AndroidPreviewRange | undefined;
            if (page.nextLine !== null && page.nextColumn !== null) {
              nextRange = {
                startLine: page.nextLine,
                startColumn: page.nextColumn,
                endLine: page.stop === 'range' ? Math.min(page.nextLine + 499, maxPreviewLine) : pending.range.endLine
              };
            }
            updatePreview({
              ...pending, loading: false, stop: page.stop, nextRange,
              chunks: chunks.slice(-retainedPreviewWindows),
              earlierTextDiscarded: pending.earlierTextDiscarded || chunks.length > retainedPreviewWindows
            });
            break;
          }
          case 'file_changed':
          case 'file_save_result':
          case 'workspace_item_result':
            if (!isAndroid) editor.receive(data);
            break;
          case 'file_content':
            if (data.requestId || editor.workspaceId) {
              if (!isAndroid) editor.receive(data);
              break;
            }
            if (isAndroid) break;
            setSelectedFileName(data.filename);
            setSelectedFileContent(data.content);
            onOpenRightTab('files');
            break;
          case 'agent_status':
            setAgentStatus(data.text);
            break;
          case 'network_retry': {
            const isFa = langRef.current === 'fa';
            setNetworkRetry({ attempt: data.attempt, max: data.max });
            setAgentStatus(
              typeof data.text === 'string'
                ? data.text
                : (isFa
                    ? `اختلال شبکه — تلاش مجدد (‏${data.attempt}/${data.max}‏)...`
                    : `Network error — retrying (${data.attempt}/${data.max})...`)
            );
            break;
          }
          case 'gemini_rate_limit':
          case 'chatgpt_rate_limit':
          case 'zai_rate_limit': {
            const provider = data.event === 'gemini_rate_limit' ? 'gemini' : data.event === 'zai_rate_limit' ? 'zai' : 'chatgpt';
            if (typeof data.until === 'number' && Number.isFinite(data.until)) {
              setCooldownClock(Date.now());
              setCooldownUntil(prev => ({ ...prev, [provider]: data.until }));
            }
            break;
          }
          case 'captcha_required': {
            if (data.active) {
              setVerificationMessage(typeof data.message === 'string' ? data.message : '');
            } else {
              setVerificationMessage(null);
              if (!isAndroid && isTauri()) void getCurrentWindow().setFocus().catch(() => {});
            }
            break;
          }
          case 'agent_streaming':
            if (isAndroid && data.sessionId !== currentSessionIdRef.current) break;
            streamingTextRef.current = typeof data.text === 'string' ? data.text : '';
            setStreamingState({
              text: typeof data.text === 'string' ? data.text : '',
              thought: typeof data.thought === 'string' ? data.thought : '',
              action: data.action || null
            });
            setNetworkRetry(null);
            break;
          case 'agent_streaming_end':
            setStreamingState(null);
            break;
          case 'android_message_upsert': {
            if (!isAndroid || data.sessionId !== currentSessionIdRef.current) break;
            const [message] = resolveAtts([data.message]);
            setMessages(previous => {
              const index = previous.findIndex(item => item.id === message.id);
              if (index < 0) return [...previous, message];
              return previous.map((item, i) => i === index ? message : item);
            });
            break;
          }
          case 'android_history_page_error':
            setIsLoadingOlder(false);
            break;
          case 'agent_message':
            
            if (data.sessionId && (isAndroid || currentSessionIdRef.current) && data.sessionId !== currentSessionIdRef.current) {
              console.log('Skipping background message for inactive view:', data.sessionId);
              break;
            }

            const finalText = typeof data.text === 'string' ? data.text : '';
            const commitId = data.msgId ? String(data.msgId) : Math.random().toString(36).substring(2, 9);

            
            if (finalText.length > 5 && (!data.action || data.action === 'finish')) {
              setAnimateId(commitId);
            } else {
              setAnimateId(null);
            }

            streamingTextRef.current = '';
            setNetworkRetry(null);
            setMessages(prev => {
              const stableId = data.msgId ? String(data.msgId) : commitId;
              if (prev.some(m => m.id === stableId)) return prev;
              return [...prev, {
                id: stableId,
                role: data.role || 'agent',
                text: data.text,
                thought: data.thought || '',
                action: data.action,
                skill: data.skill || undefined,
                edits: Array.isArray(data.edits) ? data.edits : undefined,
                files: Array.isArray(data.files) ? data.files : undefined,
                file: typeof data.file === 'string' ? data.file : undefined,
                command: typeof data.command === 'string' ? data.command : undefined,
                isError: false,
                ts: data.ts || Date.now(),
                timestamp: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
              }];
            });
            setStreamingState(null);
            break;
          case 'deep_think_status':
            // Browser state can arrive while a saved preference is being restored.
            if (isAndroid || localStorage.getItem('magnum_deepseek_deepthink') === null) {
              setIsDeepThink(Boolean(data.enabled));
            }
            break;
          case 'thinking_level':
            if (data.initial) break;
            if (data.level === 'low' || data.level === 'medium' || data.level === 'high') {
              setGeminiThinkingLevel(data.level);
              localStorage.setItem('magnum_gemini_thinking', data.level);
            }
            break;
          case 'zai_thinking_level':
            if (isAndroid) break;
            if (data.level === 'low' || data.level === 'high' || data.level === 'max') {
              setZaiThinkingLevel(data.level);
              localStorage.setItem('magnum_zai_thinking', data.level);
            }
            break;
          case 'task_finished':
          case 'task_stopped':
            if (isAndroid) break; // Reconcile completion and release together from Android state.
            if (desktopProtocol.current && !data.runId) break;
            if (queue.owner?.requestId && queue.owner.requestId !== data.requestId) break;
            if (queue.finish(data)) {
              const preferences = loadAppSettings();
              if (preferences.completionSound) playCompletionSound();
              if (preferences.systemNotifications) {
                setCompletedRun(data.runId);
                if (isTauri() && /Linux/i.test(navigator.userAgent) && (document.hidden || !document.hasFocus())) {
                  // Native notifications must never hold up lease release.
                  void Promise.resolve().then(() => getCurrentWindow().requestUserAttention(UserAttentionType.Informational)).catch(() => {});
                }
              }
            }
            activeRun.current = null;
            if (pendingRequest.current === data.requestId) {
              if (data.promptSent === false) removeOptimisticPrompt(data.requestId);
              pendingRequest.current = null;
            }
            if (pendingFilters.current) {
              socket?.send(JSON.stringify({ action: 'update_ignored_list', ignored: pendingFilters.current }));
            }
            setRunId(null);
            setPendingCommand(null);
            setPendingPatches([]);
            setIsRunning(false);
            setAgentStatus('');
            setStreamingState(null);
            setNetworkRetry(null);
            if (data.runId) setVerificationMessage(null);
            break;
          case 'error': {
            if (!isAndroid && data.runId) queue.fail();
            if (isAndroid && data.runId && data.sessionId !== currentSessionIdRef.current) break;
            const errText = String(data.message || '');
            const now = Date.now();
            if (errText === lastErrorRef.current.text && now - lastErrorRef.current.ts < 2000) break;
            lastErrorRef.current = { text: errText, ts: now };
            if (!desktopProtocol.current && !activeRun.current) setIsRunning(false);
            setAgentStatus('');
            setStreamingState(null);
            setNetworkRetry(null);
            const isFa = langRef.current === 'fa';
            setMessages(prev => [...prev, {
              id: Math.random().toString(36).substring(2, 9),
              role: 'agent',
              text: `${isFa ? 'خطا: ‏' : 'Error: '}${data.message}`,
              isError: true,
              ts: Date.now(),
              timestamp: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
            }]);
            break;
          }
          case 'terminal_log':
            setTerminalLogs(prev => {
              const next = [...prev, { line: data.line, kind: data.kind, ts: data.ts }];
              return next.length > 400 ? next.slice(next.length - 400) : next;
            });
            break;
          case 'terminal_history':
            setTerminalLogs(data.logs || []);
            break;
          case 'recent_workspaces':
            setRecentWorkspaces(data.workspaces || []);
            break;
          case 'embedded_navigate': {
            (async () => {
              try {
                onOpenRightTab('browser');
                await embeddedBrowser.navigate(data.input || '');
                
                setTimeout(() => embeddedBrowser.syncPageContent(), 1200);
                socket?.send(JSON.stringify({
                  action: 'embedded_navigate_ack', requestId: data.requestId,
                  url: embeddedBrowser.getActiveUrl()
                }));
              } catch (e: any) {
                socket?.send(JSON.stringify({ action: 'embedded_navigate_ack', requestId: data.requestId, error: String(e?.message || e) }));
              }
            })();
            break;
          }
          case 'embedded_read_page': {
            (async () => {
              await embeddedBrowser.syncPageContent();
              socket?.send(JSON.stringify({
                action: 'embedded_read_ack', requestId: data.requestId,
                url: embeddedBrowser.getActiveUrl()
              }));
            })();
            break;
          }
          case 'terminal_live_output':
            pushTerm({ type: data.isErr ? 'err' : 'out', text: String(data.line ?? '') });
            break;
          case 'terminal_echo':
            activeCommand.current = data.commandId || null;
            setCommandId(activeCommand.current);
            pushTerm({ type: 'echo', cwd: data.cwd || '', command: String(data.command ?? '') });
            if (isAndroid) {
              setTermCwd(data.cwd || '');
              onOpenRightTab('terminal');
            }
            break;
          case 'terminal_prompt':
            activeCommand.current = null;
            setCommandId(null);
            setTermCwd(typeof data.cwd === 'string' ? data.cwd : '');
            break;
          case 'terminal_clear':
            setTermLines([]);
            break;
          case 'terminal_exit':
            pushTerm({ type: 'sys', text: isAndroid
              ? `Command ${String(data.status || 'failed').replace(/_/g, ' ')}${data.code == null ? '' : ` · Exit code ${data.code}`}`
              : `[powershell exited — code ${data.code ?? 0}]` });
            break;
          case 'patch_applied':
            setPatchHistory(prev => [...prev, ...(data.details || []).map((d: any) => ({ ...d, ts: Date.now() }))].slice(-60));
            break;
          case 'diagnostic_result':
            setDiagnosticResult(data);
            if (data.ok) setConnectionStatus('connected');
            else if (data.status === 'closed') setConnectionStatus('disconnected');
            break;
          case 'session_purged_remote':
            setSessions(data.sessions || []);
            setCurrentSessionId(null);
            setMessages([]);
            if (!activeRun.current) setIsRunning(false);
            setAgentStatus('');
            setStreamingState(null);
            setNetworkRetry(null);
            break;
          case 'sync_completed':
            setSessions(data.sessions || []);
            setAgentStatus(data.message || 'Sync completed.');
            break;
          case 'login_browser_opened':
            setAgentStatus(data.message || 'Browser window is open.');
            if (data.provider === 'gemini') setProvidersStatus({ deepseek: 'disconnected', gemini: 'connecting', chatgpt: 'disconnected', zai: 'disconnected' });
            else if (data.provider === 'chatgpt') setProvidersStatus({ deepseek: 'disconnected', gemini: 'disconnected', chatgpt: 'connecting', zai: 'disconnected' });
            else if (data.provider === 'zai') setProvidersStatus({ deepseek: 'disconnected', gemini: 'disconnected', chatgpt: 'disconnected', zai: 'connecting' });
            else { setProvidersStatus({ deepseek: 'connecting', gemini: 'disconnected', chatgpt: 'disconnected', zai: 'disconnected' }); setConnectionStatus('connecting'); }
            break;
          case 'providers_status':
            if (queue.items.some(item => data[item.provider] === 'disconnected')) queue.clear();
             setProvidersStatus({
               deepseek: data.deepseek || 'disconnected',
               gemini: data.gemini || 'disconnected',
               chatgpt: data.chatgpt || 'disconnected',
               zai: data.zai || 'disconnected'
             });
            break;
          case 'gemini_logged_in':
            setProvidersStatus({ deepseek: 'disconnected', gemini: 'connected', chatgpt: 'disconnected', zai: 'disconnected' });
            break;
          case 'gemini_logged_out':
            setProvidersStatus(p => ({ ...p, gemini: 'disconnected' }));
            break;
          case 'chatgpt_logged_in':
            setProvidersStatus({ deepseek: 'disconnected', gemini: 'disconnected', chatgpt: 'connected', zai: 'disconnected' });
            break;
          case 'chatgpt_logged_out':
            setProvidersStatus(p => ({ ...p, chatgpt: 'disconnected' }));
            break;
          case 'zai_logged_in':
            setProvidersStatus({ deepseek: 'disconnected', gemini: 'disconnected', chatgpt: 'disconnected', zai: 'connected' });
            break;
          case 'zai_logged_out':
            setProvidersStatus(p => ({ ...p, zai: 'disconnected' }));
            break;
          case 'chatgpt_think_status':
            if (data.initial) break;
            setChatgptThinkState(Boolean(data.enabled));
            localStorage.setItem('magnum_chatgpt_think', data.enabled ? '1' : '0');
            break;
          case 'older_messages_loaded':
            if (data.session?.id !== currentSessionIdRef.current) break;
            setIsLoadingOlder(false);
            if (isAndroid) androidOlder.current = data.next;
            setMessages(prev => {
              const older = resolveAtts(Array.isArray(data.session?.messages) ? data.session.messages : []);
              const existing = new Set(prev.map(m => m.id));
              const toPrepend = older.filter((m: any) => !existing.has(m.id));
              return [...toPrepend, ...prev];
            });
            setHasMoreMessages(Boolean(data.session?.hasMore));
            if (data.session?.totalMessageCount) setTotalMessageCount(data.session.totalMessageCount);
            break;
          case 'message_edits':
          case 'edits_detail':
            setEditDetails(prev => {
              const next = { ...prev };
              for (const e of (data.edits || [])) next[e.id] = e;
              return next;
            });
            break;
          case 'patch_proposed':
            setPendingPatches(Array.isArray(data.summaries) ? data.summaries : []);
            onOpenRightTab('review');
            break;
          case 'command_proposed':
            setPendingCommand(typeof data.command === 'string' ? data.command : null);
            onOpenRightTab('review');
            break;
          case 'command_result':
            setPendingCommand(null);
            break;
          case 'patch_result':
          case 'file_patched':
            setPendingPatches([]);
            if (!isAndroid && data.file && data.file === selectedFileNameRef.current) {
              socket?.send(JSON.stringify({ action: 'read_file', filename: data.file }));
            }
            break;
          case 'edits_reverted': {
            if (isAndroid || data.workspaceId !== editor.workspaceId || data.sessionId !== currentSessionIdRef.current) break;
            const failed = data.results?.find((r: any) => !r.success);
            if (failed) setQueueNotice(failed.message);
            const okIds = (data.results || []).filter((r: any) => r.success).map((r: any) => Number(r.id));
            if (okIds.length) setRevertedEditIds(prev => Array.from(new Set([...prev, ...okIds])));
            break;
          }
          case 'folder_dialog_failed':
            setFolderPickerNotice(typeof data.message === 'string' ? data.message : '');
            setFolderPickerOpen(true);
            break;
          case 'dir_listing': {
            const pending = browsePending.current.get(data.requestId);
            if (pending) {
              browsePending.current.delete(data.requestId);
              pending(data);
            }
            break;
          }
        }
      };
      socket.onclose = () => {
        if (disposed) return;
        editor.connect();
        setEngineConnected(false);
        for (const settle of inspectorReplies.current.values()) settle();
        setAccess({ status: 'disconnected', detail: '' });
        queue.disconnect();
        activeCommand.current = activeRun.current = pendingRequest.current = null;
        if (!activityProtocol.current && localActivity.current?.end('interrupted', 'Engine disconnected')) {
          setInspectionRevision(value => value + 1);
        }
        setCommandId(null);
        setRunId(null);
        setNetworkRetry(null);
        setVerificationMessage(null);
        setStreamingState(null);
        setPendingCommand(null);
        setPendingPatches([]);
        setConnectionStatus('disconnected');
        setIsRunning(false);
        setAgentStatus(translations[langRef.current].engineReconnecting);
        retries++;
        const delay = Math.min(500 * retries, 5000);
        reconnectTimer = setTimeout(initializeAndConnect, delay);
      };
      setWs(socket);
      if (isAndroid && socket.readyState === WebSocket.OPEN) onOpen();
    };
    if (isAndroid) {
      document.addEventListener('visibilitychange', onVisibilityChange);
      window.addEventListener('pageshow', reconcileAndroid);
      window.addEventListener('focus', reconcileAndroid);
    }
    initializeAndConnect();
    return () => {
      disposed = true;
      editor.connect();
      clearTimeout(reconnectTimer);
      if (isAndroid) {
        document.removeEventListener('visibilitychange', onVisibilityChange);
        window.removeEventListener('pageshow', reconcileAndroid);
        window.removeEventListener('focus', reconcileAndroid);
      }
      if (socket) {
        socket.onmessage = null;
        socket.onopen = null;
        socket.onclose = null;
        if (!isAndroid) socket.close();
      }
    };
  }, []);

  const sendAction = useCallback((action: string, payload: Record<string, any> = {}) => {
    if (isAndroid && ['save_file', 'create_workspace_item', 'rename_workspace_item', 'delete_workspace_item', 'revert_edits'].includes(action)) return;
    if (ws && ws.readyState === WebSocket.OPEN) {
      const target = ['approve_command', 'reject_command', 'approve_patch', 'reject_patch'].includes(action) ? { runId } : {};
      ws.send(JSON.stringify({ action, ...target, ...payload }));
    } else {
      console.warn('[ws] sendAction dropped — socket not open:', action);
    }
  }, [ws, runId]);

  useEffect(() => { sendActionRef.current = sendAction; }, [sendAction]);

  const requestPreview = (filename: string, range: AndroidPreviewRange, previous?: PreviewState) => {
    const workspace = previewWorkspace.current;
    if (!workspace?.path || ws?.readyState !== WebSocket.OPEN) return;
    const requestId = String(++previewSequence.current);
    updatePreview({
      chunks: [], earlierTextDiscarded: false, ...previous,
      filename, range, requestId, loading: true, error: undefined, wait: undefined
    });
    sendAction('preview_file', { filename, range, requestId, workspaceGeneration: workspace.generation });
  };

  const openAndroidPreview = (filename: string) => {
    if (previewRef.current?.filename === filename && previewRef.current.loading) return;
    requestPreview(filename, firstPreviewRange);
  };

  const controlAndroidPreview = (action: 'continue' | 'retry' | 'refresh') => {
    const preview = previewRef.current;
    if (!preview || preview.loading) return;
    if (action === 'refresh') requestPreview(preview.filename, firstPreviewRange);
    if (action === 'retry' && (preview.error || preview.wait)) requestPreview(preview.filename, preview.range, preview);
    if (action === 'continue' && preview.nextRange && !preview.error && !preview.wait) {
      requestPreview(preview.filename, preview.nextRange, preview);
    }
  };

  const requestInspector = useCallback(<T,>(action: string, fields: Record<string, unknown>): Promise<T | undefined> => {
    if (ws?.readyState !== WebSocket.OPEN) return Promise.resolve(undefined);
    return new Promise(resolve => {
      const requestId = String(++inspectorSequence.current);
      const settle = (reply?: T) => {
        clearTimeout(timer);
        inspectorReplies.current.delete(requestId);
        resolve(reply);
      };
      const timer = setTimeout(settle, 12000);
      inspectorReplies.current.set(requestId, settle);
      ws.send(JSON.stringify({ action, requestId, ...fields }));
    });
  }, [ws]);

  const stageAttachments = useCallback((attachments: Attachment[]) => {
    stageAtts(selectedProvider, attachments);
  }, [selectedProvider]);

  const unstageAttachment = useCallback((id: string) => {
    unstageAtt(selectedProvider, id);
  }, [selectedProvider]);

  const openWorkspace = useCallback((path: string) => {
    sendAction('open_workspace', { path });
  }, [sendAction]);

  const navigate = useCallback((provider: ProviderId, id: string | null, retry = false) => {
    if ((isAndroid ? provider !== 'deepseek' : activeRun.current || pendingRequest.current) || ws?.readyState !== WebSocket.OPEN) return;
    queue.clear();
    setQueueNotice('');
    const session = sessions.find(item => item.id === id);
    setSelectedProvider(provider);
    selectedRef.current = provider;
    setAccess({ status: 'checking', detail: '' });
    if (id !== currentSessionIdRef.current) setMessages([]);
    setCurrentSessionId(id);
    currentSessionIdRef.current = id;
    setIsLoadingOlder(false);
    setHasMoreMessages(false);
    setStreamingState(null);
    const sequence = ++navigationId.current;
    sendAction(id ? 'load_session' : 'new_chat', { provider, sessionId: id, navigationId: sequence });
    if (!retry && !isAndroid && session?.workspacePath && session.workspacePath !== activeWorkspace) sendAction('open_workspace', { path: session.workspacePath, navigationId: sequence });
  }, [ws, sessions, sendAction, activeWorkspace]);

  const loadSession = (id: string) => navigate(sessions.find(s => s.id === id)?.provider || 'deepseek', id);
  const selectProvider = (provider: ProviderId) => {
    const remembered = localStorage.getItem('magnum_last_chat_' + provider);
    navigate(provider, sessions.some(s => s.id === remembered) ? remembered : null);
  };
  const newChat = () => {
    if (!isAndroid && (activeRun.current || pendingRequest.current)) return;
    localStorage.removeItem('magnum_last_chat_' + selectedProvider);
    navigate(selectedProvider, null);
  };
  const reconnect = () => {
    if (isAndroid && activeRun.current) sendAction('get_android_execution_state');
    else navigate(selectedProvider, currentSessionId, true);
  };
  const accessStatus = access.status === 'ready' && currentSessionId && desktopProtocol.current
    && providersStatus[selectedProvider] === 'disconnected' ? 'disconnected' : access.status;
  const captchaRequired = selectedProvider === 'deepseek' ? verificationMessage : null;
  const expiry = selectedProvider === 'deepseek' ? 0 : cooldownUntil[selectedProvider];
  const [cooldownClock, setCooldownClock] = useState(Date.now);
  useEffect(() => {
    if (!expiry) return;
    setCooldownClock(Date.now());
    const timer = setInterval(() => {
      setCooldownClock(Date.now());
      if (Date.now() >= expiry) clearInterval(timer);
    }, 1000);
    return () => clearInterval(timer);
  }, [expiry]);
  const cooldownMinutes = Math.max(0, Math.ceil((expiry - cooldownClock) / 60_000));
  const sendBlocked = Boolean(androidStorageError) || !engineConnected || accessStatus !== 'ready' || Boolean(cooldownMinutes) || captchaRequired !== null
    || (isAndroid && androidWorkspaceStatus.busy);
  const accessLabel = accessLabels[accessStatus as keyof typeof accessLabels];
  const copy = translations[lang];

  const setGeminiThinking = useCallback((level: 'low' | 'medium' | 'high') => {
    setGeminiThinkingLevel(level);
    localStorage.setItem('magnum_gemini_thinking', level);
    sendAction('set_thinking_level', { level });
  }, [sendAction]);

  const setChatgptThink = useCallback((enabled: boolean) => {
    setChatgptThinkState(enabled);
    localStorage.setItem('magnum_chatgpt_think', enabled ? '1' : '0');
    sendAction('set_chatgpt_think', { enabled });
  }, [sendAction]);

  const setZaiThinking = useCallback((level: 'low' | 'high' | 'max') => {
    if (isAndroid) return;
    zaiThinkingRef.current = level;
    setZaiThinkingLevel(level);
    localStorage.setItem('magnum_zai_thinking', level);
    sendAction('set_zai_thinking', { level });
  }, [sendAction]);

  const setDefaultProvider = useCallback((p: ProviderId) => {
    if (isAndroid && p !== 'deepseek') return;
    setDefaultProviderState(p);
    localStorage.setItem('magnum_default_provider', p);
    sendAction('set_default_provider', { provider: p });
  }, [sendAction]);

  const setDeepThink = useCallback((enabled: boolean) => {
    setIsDeepThink(enabled);
    localStorage.setItem('magnum_deepseek_deepthink', enabled ? '1' : '0');
    sendAction('set_deep_think', { enabled });
  }, [sendAction]);

  const updateAppSettings = (patch: Partial<AppSettings>) => {
    const next = validateSettings({ ...appSettings, ...patch });
    setAppSettings(next);
    saveAppSettings(next);
    if (!isAndroid && next.startupRestore !== appSettings.startupRestore) {
      pendingRestore.current = next.startupRestore;
      sendAction('update_settings', { settings: { startupRestore: next.startupRestore } });
    }
  };

  const updateIgnoredPatterns = (ignored: string[]) => {
    if (!validPatterns(ignored)) return;
    setIgnoredPatterns(ignored);
    try { localStorage.setItem('magnum_ignored_list', JSON.stringify(ignored)); } catch {}
    if (!isAndroid) {
      pendingFilters.current = ignored;
      if (!activeRun.current) sendAction('update_ignored_list', { ignored });
    }
  };

  const sendPrompt = useCallback((
    promptText: string,
    autoApplyPatch: boolean,
    excludedPaths: string[],
    ignoredPatterns: string[],
    attachments: Attachment[] = [],
    skillId: string | null = null,
    autoApproveCommand: boolean = false,
    followUp?: QueuedPrompt
  ) => {
    if ((!promptText.trim() && attachments.length === 0) || sendBlocked || isRunning || activeRun.current || pendingRequest.current) return;
    const isFa = langRef.current === 'fa';
    const maxChars = getModelCharLimit(selectedProvider);
    if (promptText.length > maxChars) {
      const provName = getProviderDisplayName(selectedProvider);
      setMessages(prev => [...prev, {
        id: Math.random().toString(36).substring(2, 9),
        role: 'agent',
        text: isFa
          ? `خطا: طول پیام (‏${promptText.length}‏) از سقف مجاز ‏${provName}‏ (‏${maxChars}‏ کاراکتر) بیشتر است.`
          : `Error: Message length (${promptText.length}) exceeds the ${maxChars}-character limit for ${provName}.`,
        isError: true,
        ts: Date.now(),
        timestamp: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
      }]);
      return;
    }
    if (!ws || ws.readyState !== WebSocket.OPEN) {
      setMessages(prev => [...prev, {
        id: Math.random().toString(36).substring(2, 9),
        role: 'agent',
        text: isFa
          ? 'خطا: ارتباط با هسته برنامه برقرار نیست. در حال اتصال مجدد... لطفاً چند لحظه دیگر دوباره تلاش کنید.'
          : 'Error: Engine disconnected. Reconnecting... please try again in a moment.',
        isError: true,
        ts: Date.now(),
        timestamp: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
      }]);
      setAgentStatus(isFa ? 'ارتباط قطع شد — در حال اتصال مجدد...' : 'Engine disconnected — reconnecting...');
      return;
    }
    const userMsgId = followUp?.id ?? promptId();
    setMessages(prev => [...prev, {
      id: userMsgId,
      role: 'user',
      text: promptText,
      skill: skillId || undefined,
      attachments,
      ts: Date.now(),
      timestamp: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
    }]);
    if (desktopProtocol.current) pendingRequest.current = userMsgId;
    else setIsRunning(true);
    if (!isAndroid && !activityProtocol.current) {
      localActivity.current?.start(userMsgId, currentSessionIdRef.current, selectedProvider, activeWorkspace);
      setInspectionRevision(value => value + 1);
    }
    setAgentStatus(isAndroid ? copy.sendingToDeepSeek : copy.preparingRequest);
    sendAction('send_prompt', {
      ...(followUp && { afterRunId: followUp.runId, accountKey: followUp.accountKey,
        workspacePath: followUp.workspacePath, interruptId: followUp.interruptId }),
      sessionId: currentSessionIdRef.current,
      requestId: userMsgId,
      prompt: promptText,
      provider: selectedProvider,
      thinkingLevel: geminiThinkingRef.current,
      chatgptThink: chatgptThinkRef.current,
      ...(!isAndroid && selectedProvider === 'zai' ? { zaiThinking: zaiThinkingRef.current } : {}),
      deepThink: isDeepThink,
      autoApplyPatch,
      autoApproveCommand,
      excludedPaths,
      ignoredPatterns,
      attachments,
      skill: skillId || undefined
    });
  }, [sendBlocked, isRunning, isDeepThink, selectedProvider, activeWorkspace, sendAction, ws, copy]);

  const canQueue = !isAndroid && desktopProtocol.current && isRunning && queue.available && !sendBlocked;
  const enqueuePrompt = (text: string, attachments: Attachment[], skillId: string | null,
    autoApplyPatch: boolean, autoApproveCommand: boolean, interrupt: boolean) => {
    const owner = queue.owner;
    if (!canQueue || !owner || owner.runId !== activeRun.current || owner.provider !== selectedRef.current ||
        owner.sessionId !== currentSessionIdRef.current || text.length > getModelCharLimit(owner.provider)) return false;
    const id = promptId();
    const accepted = queue.add({ ...owner, id, navigationId: navigationId.current, workspacePath: activeWorkspace,
      text, attachments: attachments.map(file => ({ ...file })), skillId, autoApplyPatch, autoApproveCommand,
      ignoredPatterns: [...ignoredPatterns], interruptId: interrupt ? id : undefined });
    if (accepted && interrupt) sendAction('stop_task', { runId: owner.runId, interruptId: id });
    return accepted;
  };

  const stopRun = () => {
    if (!runId || activeRun.current !== runId) return;
    queue.stop();
    sendAction('stop_task', { runId });
  };

  useEffect(() => {
    if (isAndroid || isRunning || activeRun.current || pendingRequest.current) return;
    const next = queue.take({ sessionId: currentSessionIdRef.current, provider: selectedRef.current,
      workspacePath: activeWorkspace, navigationId: navigationId.current });
    if (!next) return;
    if (sendBlocked || ws?.readyState !== WebSocket.OPEN) {
      queue.clear();
      return;
    }
    sendPrompt(next.text, next.autoApplyPatch, [], next.ignoredPatterns, next.attachments,
      next.skillId, next.autoApproveCommand, next);
  }, [isRunning, queue, queuedPrompts, activeWorkspace, sendBlocked, ws, sendPrompt]);

  const loadOlderMessages = useCallback(() => {
    if (!currentSessionId || isLoadingOlder || !hasMoreMessages) return;
    setIsLoadingOlder(true);
    sendAction('load_older_messages', { navigationId: navigationId.current, sessionId: currentSessionId,
      ...(isAndroid ? { before: androidOlder.current } : { limit: 30, offset: messages.length }) });
  }, [currentSessionId, isLoadingOlder, hasMoreMessages, messages.length, sendAction]);

  const requestMessageEdits = useCallback((messageId: number) => sendAction('get_message_edits', { messageId }), [sendAction]);
  const requestEditsIds = useCallback((ids: number[]) => {
    for (let i = 0; i < ids.length; i += 8) sendAction('get_edits_detail', { editIds: ids.slice(i, i + 8) });
  }, [sendAction]);
  const sendTerminalInput = useCallback((text: string) => sendAction('terminal_input', { text }), [sendAction]);
  const sendTerminalInterrupt = useCallback(() => sendAction('terminal_interrupt', { commandId }), [sendAction, commandId]);
  const sendTerminalRestart = useCallback(() => sendAction('terminal_restart', { commandId }), [sendAction, commandId]);

  const browseDir = useCallback((dirPath?: string): Promise<any> => {
    return new Promise((resolve) => {
      if (!ws || ws.readyState !== WebSocket.OPEN) {
        resolve({ path: dirPath || '', parent: null, entries: [], error: 'Engine disconnected' });
        return;
      }
      const requestId = Math.random().toString(36).slice(2, 10);
      const timer = setTimeout(() => {
        browsePending.current.delete(requestId);
        resolve({ path: dirPath || '', parent: null, entries: [], error: 'Timeout' });
      }, 15000);
      browsePending.current.set(requestId, (d: any) => { clearTimeout(timer); resolve(d); });
      ws.send(JSON.stringify({ action: 'browse_dir', path: dirPath || '', requestId }));
    });
  }, [ws]);

  return {
    appSettings, updateAppSettings, ignoredPatterns, updateIgnoredPatterns,
    completedRun, queueNotice, canQueue, queuedPrompts, enqueuePrompt, stopRun, removeQueued: (id: string) => queue.remove(id),
    accountInfo,
    editor: !isAndroid && engineConnected && inspectorCapabilities.workspaceEditor && editor.workspaceId ? editor : undefined,
    inspectorCapabilities, engineConnected, inspectionRevision, requestInspector, localActivity: localActivity.current,
    activeWorkspace,
    fileTree, fileTreeTruncated, androidPreview, openAndroidPreview, controlAndroidPreview,
    selectedFileName: isAndroid ? androidPreview?.filename || '' : selectedFileName,
    selectedFileContent,
    messages,
    streamingState,
    isRunning,
    runId,
    commandId,
    networkRetry,
    captchaRequired,
    agentStatus,
    isDeepThink,
    setIsDeepThink,
    selectedProvider,
    setSelectedProvider: selectProvider,
    accessStatus, accessDetail: access.detail, sendBlocked, cooldownMinutes,
    accessMessage: accessStatus === 'missing' && access.detail
      ? access.detail
      : [accessLabel && copy[accessLabel], access.detail].filter(Boolean).join(' '),
    newChat, reconnect, composerSequence: navigationId.current,
    defaultProvider,
    setDefaultProvider,
    setDeepThink,
    sessions,
    currentSessionId,
    pendingPatches,
    pendingCommand,
    androidReview, androidReviewNotice, androidStorageError,
    loadOlderChats: olderChats ? () => sendAction('load_older_sessions', { before: olderChats }) : undefined,
    setPendingCommand,
    editDetails,
    terminalLogs,
    patchHistory,
    diagnosticResult,
    connectionStatus,
    providersStatus,
    geminiThinking,
    setGeminiThinking,
    chatgptThink,
    setChatgptThink,
    zaiThinking,
    setZaiThinking,
    recentWorkspaces,
    androidTools, androidWorkspaceStatus, androidRunWorkspace, androidFolderName,
    sendAction,
    sendPrompt,
    stageAttachments,
    unstageAttachment,
    loadSession,
    openWorkspace,
    hasMoreMessages,
    totalMessageCount,
    isLoadingOlder,
    loadOlderMessages,
    requestMessageEdits,
    requestEditsIds,
    revertedEditIds,
    animateId,
    termLines,
    termCwd,
    sendTerminalInput,
    sendTerminalInterrupt,
    sendTerminalRestart,
    folderPickerOpen,
    setFolderPickerOpen,
    folderPickerNotice,
    setFolderPickerNotice,
    browseDir,
  };
}
