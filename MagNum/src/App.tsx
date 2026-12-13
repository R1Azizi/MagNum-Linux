import { openUrl } from '@tauri-apps/plugin-opener';
import { embeddedBrowser } from './utils/embeddedBrowser';
import { LinkPreviewHost } from './components/shared/LinkPreview';
import { useState, useEffect, useCallback, useRef, useMemo } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { ModelProvider, RightPanelTab } from './types';
import { ChatGptMemoryModalHost, maybeShowChatGptMemoryNotice } from './components/modals/ChatGptMemoryModal';
import { Language, translations } from './i18n/translations';
import { useMagNumSocket } from './hooks/useMagNumSocket';
import { AndroidWorkspace } from './components/layout/AndroidWorkspace';
import { TopMenuBar } from './components/layout/TopMenuBar';
import { confirmDialog, alertDialog, AppDialogHost } from './components/modals/AppDialog';
import { ConnectionDock } from './components/layout/ConnectionDock';
import { LeftSidebar } from './components/layout/LeftSidebar';
import { EmptyState } from './components/chat/EmptyState';
import { MessageList } from './components/chat/MessageList';
import { InaccessibleChatNotice } from './components/chat/InaccessibleChatNotice';
import { ChatInputBar } from './components/chat/ChatInputBar';
import { InspectorDrawer } from './components/inspector/InspectorDrawer';
import { stripSkillPrefix } from './utils/skills';
import { FilterModal } from './components/modals/FilterModal';
import { SettingsView } from './components/settings/SettingsView';
import { UpdateGate } from './components/update/UpdateGate';
import { ImageViewerHost } from './components/shared/ImageViewer';
import { FolderPickerModal } from './components/shared/FolderPickerModal';
import { isAndroid } from './utils/platform';
import { ContextMenuHost } from './components/modals/ContextMenuHost';
import { buildFileResolver, FileResolverContext, LinkOpenerContext } from './utils/markdown';
import { getProviderDisplayName } from './utils/providerLimits';

import './App.css';

export default function App() {
  type PanelKey = Exclude<RightPanelTab, null>;



  const [narrowLayout, setNarrowLayout] = useState(() => window.matchMedia('(max-width: 760px)').matches);
  const compactLayout = isAndroid || narrowLayout;
  const [desktopSidebarOpen, setDesktopSidebarOpen] = useState(true);
  const [mobileSidebarOpen, setMobileSidebarOpen] = useState(false);
  const isSidebarOpen = compactLayout ? mobileSidebarOpen : desktopSidebarOpen;

  useEffect(() => {
    const query = window.matchMedia('(max-width: 760px)');
    const onChange = () => setNarrowLayout(query.matches);
    query.addEventListener('change', onChange);
    return () => query.removeEventListener('change', onChange);
  }, []);

  const [rightPanelTab, setRightPanelTab] = useState<RightPanelTab>(null);
  const [openTabs, setOpenTabs] = useState<PanelKey[]>([]);
  const openTabsRef = useRef<PanelKey[]>([]);
  useEffect(() => { openTabsRef.current = openTabs; }, [openTabs]);

  const closeDrawer = useCallback(() => {
    setMobileSidebarOpen(false);
    setRightPanelTab(null);
  }, []);

  const toggleSidebar = useCallback(() => {
    if (compactLayout) {
      setRightPanelTab(null);
      setMobileSidebarOpen(open => !open);
    } else {
      setDesktopSidebarOpen(open => !open);
    }
  }, [compactLayout]);

  const openRightTab = useCallback((tb: PanelKey) => {
    setMobileSidebarOpen(false);
    setOpenTabs(prev => (prev.includes(tb) ? prev : [...prev, tb]));
    setRightPanelTab(tb);
  }, []);

  
  const closeRightTab = useCallback((tb: PanelKey) => {
    const next = openTabsRef.current.filter(x => x !== tb);
    openTabsRef.current = next;
    setOpenTabs(next);
    setRightPanelTab(cur => (cur === tb ? (next[next.length - 1] ?? null) : cur));
  }, []);

  
  const toggleRightPanel = useCallback(() => {
    if (rightPanelTab !== null) {
      setRightPanelTab(null);
    } else {
      const target = openTabsRef.current[openTabsRef.current.length - 1] || 'activity';
      openRightTab(target);
    }
  }, [rightPanelTab, openRightTab]);

  const [isFilterModalOpen, setIsFilterModalOpen] = useState(false);
  const [isSettingsOpen, setIsSettingsOpen] = useState(false);
  const settingsOverlay = useRef<HTMLDivElement>(null);
  const settingsOpener = useRef<HTMLElement | null>(null);
  const openSettings = useCallback(() => {
    settingsOpener.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    setIsSettingsOpen(true);
  }, []);
  const closeSettings = useCallback(() => setIsSettingsOpen(false), []);
  useEffect(() => {
    if (isSettingsOpen) settingsOverlay.current?.querySelector('button')?.focus();
    else {
      settingsOpener.current?.focus();
      settingsOpener.current = null;
    }
  }, [isSettingsOpen]);
  const [autoApplyPatch, setAutoApplyPatch] = useState<boolean>(() => {
    const saved = localStorage.getItem('magnum_autopatch');
    return saved === null ? true : saved === '1';
  });
  useEffect(() => {
    localStorage.setItem('magnum_autopatch', autoApplyPatch ? '1' : '0');
  }, [autoApplyPatch]);
  const [requireCommandApproval, setRequireCommandApproval] = useState<boolean>(() => {
    const saved = localStorage.getItem('magnum_cmdapproval');
    return saved !== '0';
  });
  useEffect(() => {
    localStorage.setItem('magnum_cmdapproval', requireCommandApproval ? '1' : '0');
  }, [requireCommandApproval]);

  const [language, setLanguage] = useState<Language>(() => {
    return localStorage.getItem('magnum_lang') === 'fa' ? 'fa' : 'en';
  });
  const t = translations[language];

const [theme, setTheme] = useState<'dark' | 'light'>(() => {
  return localStorage.getItem('magnum_theme') === 'light' ? 'light' : 'dark';
});

  const {
    appSettings, updateAppSettings, ignoredPatterns, updateIgnoredPatterns,
    completedRun, queueNotice, canQueue, queuedPrompts, enqueuePrompt, stopRun, removeQueued,
    activeWorkspace,
    editor, inspectorCapabilities, engineConnected, inspectionRevision, requestInspector, localActivity,
    fileTree, fileTreeTruncated, androidPreview, openAndroidPreview, controlAndroidPreview,
    selectedFileName,
    selectedFileContent,
    messages,
    streamingState,
    isRunning,
    runId,
    commandId,
    agentStatus,
    isDeepThink,
    selectedProvider,
    setSelectedProvider, newChat, reconnect, composerSequence, accessStatus, accessDetail, accessMessage, sendBlocked,
    defaultProvider,
    setDefaultProvider,
    setDeepThink,
    sessions,
    currentSessionId,
    pendingPatches,
    pendingCommand,
    androidReview, androidReviewNotice, androidStorageError, loadOlderChats,
    editDetails,
    terminalLogs,
    patchHistory,
    diagnosticResult,
    providersStatus,
    recentWorkspaces,
    androidTools, androidWorkspaceStatus, androidRunWorkspace, androidFolderName,
    sendAction,
    sendPrompt,
    loadSession,
    openWorkspace,
    hasMoreMessages,
    isLoadingOlder,
    loadOlderMessages,
    requestEditsIds,
    revertedEditIds,
    animateId,
    networkRetry,
    captchaRequired,
    cooldownMinutes,
    geminiThinking,
    setGeminiThinking,
    chatgptThink,
    setChatgptThink,
    zaiThinking,
    setZaiThinking,
    termLines,
    termCwd,
    sendTerminalInput,
    sendTerminalInterrupt,
    sendTerminalRestart,
    folderPickerOpen,
    setFolderPickerOpen,
    folderPickerNotice,
    setFolderPickerNotice,
    browseDir
  } = useMagNumSocket((tab) => { if (tab) openRightTab(tab); }, language);

  useEffect(() => {
    if (!isAndroid && selectedProvider === 'chatgpt') maybeShowChatGptMemoryNotice();
  }, [selectedProvider]);

  const handleDefaultProviderChange = useCallback((p: ModelProvider) => {
    setDefaultProvider(p);
    if (p === 'chatgpt') maybeShowChatGptMemoryNotice();
  }, [setDefaultProvider]);

  const cycleGeminiThinking = useCallback(() => {
    const order: ('low' | 'medium' | 'high')[] = ['low', 'medium', 'high'];
    setGeminiThinking(order[(order.indexOf(geminiThinking) + 1) % 3]);
  }, [geminiThinking, setGeminiThinking]);

  const cycleZaiThinking = useCallback(() => {
    const order: ('low' | 'high' | 'max')[] = ['low', 'high', 'max'];
    setZaiThinking(order[(order.indexOf(zaiThinking) + 1) % 3]);
  }, [zaiThinking, setZaiThinking]);

  const handleOpenFolder = useCallback(async () => {
    if (isAndroid) {
      setIsSettingsOpen(false);
      sendAction('pick_folder');
      return;
    }
    try {
      const picked = await invoke<string | null>('pick_folder');
      if (picked) { openWorkspace(picked); return; }
    } catch {}
    // Native picker unavailable (Linux/macOS) or cancelled → backend picker
    // (zenity/kdialog on Linux, osascript on macOS, PowerShell on Windows).
    sendAction('choose_folder');
  }, [openWorkspace, sendAction]);

  const handleBrowseInApp = useCallback(() => {
    setFolderPickerNotice('');
    setFolderPickerOpen(true);
  }, [setFolderPickerNotice, setFolderPickerOpen]);



  const repoName = isAndroid ? androidFolderName || t.noRepo : activeWorkspace ? activeWorkspace.split(/[\\/]/).filter(Boolean).pop() || activeWorkspace : t.noRepo;

  useEffect(() => {
    document.documentElement.setAttribute('data-theme', theme);
    document.documentElement.style.colorScheme = theme;
    localStorage.setItem('magnum_theme', theme);
    
    try {
      invoke('set_app_theme', { theme }).catch(() => {});
    } catch {}
  }, [theme]);

  useEffect(() => {
    document.documentElement.lang = language;
    if (!isAndroid && engineConnected) sendAction('set_language', { lang: language });
  }, [language, engineConnected, sendAction]);

  const handleLanguageChange = (newLang: Language) => {
    setLanguage(newLang);
    localStorage.setItem('magnum_lang', newLang);
  };

  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented || isFilterModalOpen) return;
      if (isSettingsOpen) {
        if (e.key === 'Escape' || ((e.ctrlKey || e.metaKey) && e.key === ',')) {
          e.preventDefault();
          closeSettings();
        }
        return;
      }
      if (compactLayout && e.key === 'Escape') closeDrawer();
      if ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && (e.key === 'b' || e.key === 'B')) {
        e.preventDefault();
        toggleSidebar();
      }
      
      if ((e.ctrlKey || e.metaKey) && !e.shiftKey && (e.key === 'g' || e.key === 'G')) { e.preventDefault(); openRightTab('files'); }
      if ((e.ctrlKey || e.metaKey) && !e.shiftKey && (e.key === 'j' || e.key === 'J')) { e.preventDefault(); openRightTab('terminal'); }
      if ((e.ctrlKey || e.metaKey) && !e.shiftKey && (e.key === 'e' || e.key === 'E')) { e.preventDefault(); openRightTab('changes'); }
      if ((e.ctrlKey || e.metaKey) && e.shiftKey && (e.key === 'b' || e.key === 'B')) { e.preventDefault(); openRightTab('browser'); }
      
      if ((e.ctrlKey || e.metaKey) && e.altKey && (e.key === 'b' || e.key === 'B')) {
        e.preventDefault();
        toggleRightPanel();
      }
      if ((e.ctrlKey || e.metaKey) && e.key === ',') {
        e.preventDefault();
        openSettings();
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [compactLayout, closeDrawer, toggleSidebar, toggleRightPanel, openRightTab, isFilterModalOpen, isSettingsOpen, openSettings, closeSettings]);



  const resolveFile = useMemo(() => buildFileResolver(fileTree), [fileTree]);
  const editorWorkspaceId = editor?.workspaceId;
  const revertEdits = (ids: number[]) => {
    if (!editor || editor.workspaceId !== editorWorkspaceId) return;
    const selected = new Set(ids);
    if (messages.some(message => message.edits?.some(edit =>
      edit.id != null && selected.has(edit.id) && editor.hasUnsaved(edit.file)))) {
      void alertDialog({ title: translations[language].revertFileTip, message: translations[language].editorRevertDirty });
      return;
    }
    sendAction('revert_edits', { editIds: ids, workspaceId: editorWorkspaceId, sessionId: currentSessionId });
  };
  const openChatFile = (name: string) => {
    if (isAndroid) openAndroidPreview(name);
    else if (editor) editor.open(name);
    else sendAction('open_chat_file', { filename: name });
    openRightTab('files');
  };

  const openLink = (href: string, external: boolean) => {
    let url: URL;
    try { url = new URL(href); } catch { return; }
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) return;
    if (!isAndroid && !external) openRightTab('browser');
    const opening = isAndroid ? openUrl(url.href, 'inAppBrowser')
      : external ? openUrl(url.href) : embeddedBrowser.openLink(url.href);
    void opening.catch(error => alertDialog({ title: url.host, message: String(error) }));
  };

  const drawerOpen = compactLayout && (isSidebarOpen || rightPanelTab !== null);

  return (
    <UpdateGate lang={language}>
    <LinkOpenerContext.Provider value={{ link: openLink, file: openChatFile }}>
    <FileResolverContext.Provider value={resolveFile}>
    <div className={`app-shell${compactLayout ? ' app-shell--compact' : ''}`}>
      
<TopMenuBar
  activeWorkspace={isAndroid ? androidFolderName : activeWorkspace}
  isSidebarOpen={isSidebarOpen}
  onToggleSidebar={toggleSidebar}
  onNewChat={newChat}
  onOpenFolder={handleOpenFolder}
  onToggleTab={(t) => { if (rightPanelTab === t) setRightPanelTab(null); else openRightTab(t); }}
  onOpenFilters={openSettings}
  onDiagnose={() => sendAction('diagnose')}
  lang={language}
/>

      {isAndroid && (androidReview || androidReviewNotice) && (
        <div className="mobile-provider-status" dir={language === 'fa' ? 'rtl' : 'ltr'}>
          {androidReview && (
            <button className="prompt-chip" aria-expanded={!isSettingsOpen && rightPanelTab === 'review'}
              onClick={() => {
                setIsSettingsOpen(false);
                openRightTab('review');
              }}>
              {t.reviewPending}
            </button>
          )}
          {androidReviewNotice && <p role="status" dir="auto">{androidReviewNotice}</p>}
          {androidStorageError && <button className="prompt-chip" onClick={() => sendAction('retry_android_storage')}>
            {t.retryAndroidStorage}
          </button>}
        </div>
      )}

      <div style={{ display: 'flex', flex: 1, overflow: 'hidden', minHeight: 0, position: 'relative' }}>
        <div inert={isSettingsOpen || undefined} style={{ display: 'flex', flex: 1, minWidth: 0, overflow: 'hidden', position: 'relative' }}>
          {drawerOpen && <button className="drawer-backdrop" aria-label={t.closeDrawer} onClick={closeDrawer} />}
          {isSidebarOpen && (
            <LeftSidebar
              activeWorkspace={activeWorkspace}
              selectedProvider={selectedProvider}
              sessions={sessions}
              currentSessionId={currentSessionId}
              recentWorkspaces={recentWorkspaces}
              onNewChat={() => {
                newChat();
                if (compactLayout) closeDrawer();
              }}
              onOpenFolder={handleOpenFolder}
              onBrowseInApp={isAndroid ? undefined : handleBrowseInApp}
              onOpenWorkspace={(p) => openWorkspace(p)}
              onStartScratch={() => sendAction('start_scratch')}
              onOpenFilters={openSettings}
              onLoadSession={(id) => {
                loadSession(id);
                if (compactLayout) closeDrawer();
              }}
              onLoadOlderChats={loadOlderChats}
              onDeleteSession={(id) => sendAction('delete_session', { sessionId: id })}
              onDiagnose={openSettings}
              onToggleSidebar={toggleSidebar}
              lang={language}
            />
          )}

          <main inert={drawerOpen || undefined} style={{ flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column', background: 'var(--bg-secondary)', overflow: 'hidden', position: 'relative' }}>
            {!compactLayout && !isSidebarOpen && <button onClick={newChat} disabled={isRunning}>{t.newChat}</button>}
            {isAndroid && (
              <section className="mobile-provider-status" dir={language === 'fa' ? 'rtl' : 'ltr'} aria-label={t.providerConnection}>
                <p role="status" dir="auto">{accessDetail || ({
                  ready: t.deepSeekConnected,
                  checking: t.deepSeekConnecting,
                  sign_in: t.deepSeekSignIn,
                  missing: t.deepSeekMissing
                } as Record<string, string>)[accessStatus]}</p>
                {accessStatus === 'missing' && <button className="prompt-chip" onClick={newChat}>{t.newChat}</button>}
                {accessStatus === 'temporary' && <button className="prompt-chip" onClick={reconnect}>{t.retryConnection}</button>}
                <button className="prompt-chip" disabled={isRunning} onClick={() => sendAction('show_provider_browser')}>
                  {accessStatus === 'sign_in' ? t.signInToDeepSeek : t.openDeepSeek}
                </button>
              </section>
            )}
            {isAndroid && <AndroidWorkspace
              lang={language}
              folder={androidFolderName}
              runFolder={androidRunWorkspace.name}
              differentRunFolder={Boolean(androidRunWorkspace.path && androidRunWorkspace.path !== activeWorkspace)}
              status={androidWorkspaceStatus}
              onOpen={handleOpenFolder}
              onRetry={() => sendAction('retry_folder')}
              onClose={() => sendAction('close_folder')}
              onViewFiles={() => openRightTab('files')}
              onTerminal={() => openRightTab('terminal')}
            />}
            {queueNotice && <p className="provider-warning" role="status">{queueNotice}</p>}
            {!isAndroid && completedRun && <div key={completedRun} className="mg-completion" role="status">{t.notifDoneTitle}</div>}
            {!isAndroid && accessStatus !== 'ready' && <InaccessibleChatNotice
              lang={language} status={accessStatus} message={accessMessage} busy={isRunning || !engineConnected}
              onRetry={reconnect} onNewChat={newChat}
              onAccount={() => sendAction('switch_provider_account', { provider: selectedProvider })}
            />}
            {captchaRequired !== null && <p role="status" dir="auto" className="provider-warning">{captchaRequired || t.captchaRequiredWarn}</p>}
            {cooldownMinutes > 0 && <p role="status" dir="auto" className="provider-warning">{t.providerCooldown(getProviderDisplayName(selectedProvider), cooldownMinutes)}</p>}
            {!currentSessionId && messages.length === 0 && !isRunning && !streamingState ? (
              <EmptyState
                showTips={appSettings.showTips}
                submitWithCtrlEnter={appSettings.submitWithCtrlEnter}
                key={selectedProvider + composerSequence}
                sendBlocked={sendBlocked}
                repoName={repoName}
                activeWorkspace={activeWorkspace}
                recentWorkspaces={recentWorkspaces}
                onOpenWorkspace={(p) => openWorkspace(p)}
                onStartScratch={() => sendAction('start_scratch')}
                isDeepThink={isDeepThink}
                autoApplyPatch={autoApplyPatch}
                onToggleDeepThink={() => setDeepThink(!isDeepThink)}
                onToggleAutoPatch={() => setAutoApplyPatch(!autoApplyPatch)}
                onOpenFolder={handleOpenFolder}
                onBrowseInApp={isAndroid ? undefined : handleBrowseInApp}
                onSubmit={(text, attachments, skillId) => sendPrompt(text, autoApplyPatch, [], ignoredPatterns, attachments, skillId, !requireCommandApproval)}
                onOpenIDE={() => sendAction('open_workspace_explorer')}
                activeRightTab={rightPanelTab}
                onTogglePanel={toggleRightPanel}
                isSidebarOpen={isSidebarOpen}
                onToggleSidebar={toggleSidebar}
                selectedProvider={selectedProvider}
                onSelectProvider={setSelectedProvider}
                geminiThinking={geminiThinking}
                onCycleThinking={cycleGeminiThinking}
                onSelectGeminiThinking={setGeminiThinking}
                chatgptThink={chatgptThink}
                onToggleChatgptThink={() => setChatgptThink(!chatgptThink)}
                zaiThinking={zaiThinking}
                onCycleZaiThinking={cycleZaiThinking}
                onSelectZaiThinking={setZaiThinking}
                providers={providersStatus}
                onShowProvider={(p) => sendAction('show_provider_browser', { provider: p })}
                onHideProvider={(p) => sendAction('hide_provider_browser', { provider: p })}
                onDisconnectProvider={async (p) => {
                  const modelName = p === 'gemini' ? 'Gemini' : p === 'chatgpt' ? 'ChatGPT' : p === 'zai' ? 'Z.ai' : 'DeepSeek';
                  const ok = await confirmDialog({
                    title: t.disconnectModelTitle(modelName),
                    message: t.disconnectModelMsg(modelName),
                    confirmLabel: t.confirmDisconnect,
                    cancelLabel: t.cancel,
                    danger: true
                  });
                  if (ok) sendAction(p === 'gemini' ? 'logout_gemini' : p === 'chatgpt' ? 'logout_chatgpt' : p === 'zai' ? 'logout_zai' : 'logout');
                }}
                providerLocked={isRunning}
                lang={language}
              />
            ) : (
              <MessageList
                  detailed={appSettings.toolDensity === 'detailed'}
                  sessionTitle={stripSkillPrefix(messages[0]?.text || '').slice(0, 30) || t.defaultSessionTitle}
                  repoName={repoName}
                  messages={messages}
                  streamingState={streamingState}
                  agentStatus={agentStatus}
                  isSidebarOpen={isSidebarOpen}
                  onToggleSidebar={toggleSidebar}
                  onOpenRightTab={(tab) => { if (tab) openRightTab(tab); else setRightPanelTab(null); }}
                  activeRightTab={rightPanelTab}
                  openTabs={openTabs}
                  onCloseTab={closeRightTab}
                  onReRunPrompt={isRunning ? (canQueue ? (text, skillId) =>
                    enqueuePrompt(text, [], skillId || null, autoApplyPatch, !requireCommandApproval, false) : undefined)
                    : (text, skillId) => sendPrompt(text, autoApplyPatch, [], ignoredPatterns, [], skillId || null, !requireCommandApproval)}
                   onOpenIDE={() => sendAction('open_workspace_explorer')}
                   lang={language}
                   hasMoreMessages={hasMoreMessages}
                   isLoadingOlder={isLoadingOlder}
                   onLoadOlder={loadOlderMessages}
                   editDetails={editDetails}
                   onRequestEditsIds={requestEditsIds}
isRunning={isRunning}
                    animateId={animateId}
                    networkRetry={networkRetry}
                    sessionId={currentSessionId}
                    inputBar={
                      <ChatInputBar
                        submitWithCtrlEnter={appSettings.submitWithCtrlEnter}
                        key={currentSessionId || selectedProvider}
                        sendBlocked={sendBlocked}
                        onSelectProvider={setSelectedProvider}
                        isRunning={isRunning}
                        isDeepThink={isDeepThink}
                        provider={selectedProvider}
                        providerControl={isAndroid ? <ConnectionDock
                          providers={providersStatus}
                          selectedProvider={selectedProvider}
                          onSelectProvider={setSelectedProvider}
                          onShowBrowser={p => sendAction('show_provider_browser', { provider: p })}
                          locked={isRunning}
                          lang={language}
                        /> : undefined}
                        geminiThinking={geminiThinking}
                        onCycleThinking={cycleGeminiThinking}
                onSelectGeminiThinking={setGeminiThinking}
                        chatgptThink={chatgptThink}
                        onToggleChatgptThink={() => setChatgptThink(!chatgptThink)}
                        zaiThinking={zaiThinking}
                        onCycleZaiThinking={cycleZaiThinking}
                onSelectZaiThinking={setZaiThinking}
                        onToggleDeepThink={() => setDeepThink(!isDeepThink)}
                        onSend={(text, attachments) => sendPrompt(text, autoApplyPatch, [], ignoredPatterns, attachments, null, !requireCommandApproval)}
                        onStop={stopRun}
                        queued={queuedPrompts}
                        onRemoveQueued={removeQueued}
                        behavior={appSettings.newMessageBehavior}
                        onQueue={canQueue ? (text, attachments, interrupt) =>
                          enqueuePrompt(text, attachments, null, autoApplyPatch, !requireCommandApproval, interrupt) : undefined}
                        onOpenFolder={handleOpenFolder}
                        onShowBrowser={() => sendAction('show_provider_browser', { provider: selectedProvider })}
                        onHideBrowser={() => sendAction('hide_provider_browser', { provider: selectedProvider })}
                        lang={language}
                      />
                    }
                 />
            )}
          </main>

          <InspectorDrawer
            tab={rightPanelTab}
            editor={editor} editorSettings={appSettings} editorTheme={theme}
            inspection={{
              sessionId: currentSessionId, provider: selectedProvider, activeRunId: runId, workspace: activeWorkspace,
              revision: inspectionRevision, connected: engineConnected, capabilities: inspectorCapabilities,
              request: requestInspector, localActivity
            }}
            openTabs={openTabs}
            onSelectTab={(k) => setRightPanelTab(k)}
            onCloseTab={closeRightTab}
            onAddTab={openRightTab}
            pendingPatches={pendingPatches}
            pendingCommand={pendingCommand}
            editDetails={editDetails}
            onRequestEditsIds={requestEditsIds}
            messages={messages}
            revertedIds={revertedEditIds}
            onRevertEdits={editor && currentSessionId && !isRunning ? revertEdits : undefined}
            androidReview={androidReview}
            onAndroidReviewDecision={(review, approved) => sendAction(
              `${approved ? 'approve' : 'reject'}_${review.kind}`,
              { runId: review.runId, proposalId: review.proposalId }
            )}
            androidCommandHelp={androidTools?.find(tool => tool.action === 'execute_command')?.description}
            onStopRun={stopRun}
            terminalLogs={terminalLogs}
            patchHistory={patchHistory}
            fileTree={fileTree}
            fileTreeTruncated={fileTreeTruncated}
            androidPreview={androidPreview}
            onPreviewAction={controlAndroidPreview}
            selectedFileName={selectedFileName}
            selectedFileContent={selectedFileContent}
            agentStatus={agentStatus}
            isRunning={isRunning}
            onClose={() => setRightPanelTab(null)}
            onApprovePatch={() => sendAction('approve_patch')}
            onRejectPatch={() => sendAction('reject_patch')}
            onApproveCommand={() => sendAction('approve_command')}
            onRejectCommand={() => sendAction('reject_command')}
            onOpenFile={name => {
              if (isAndroid) {
                openAndroidPreview(name);
                openRightTab('files');
              } else if (editor) {
                editor.open(name);
                openRightTab('files');
              } else {
                sendAction('read_file', { filename: name });
              }
            }}
            onOpenBrowser={() => sendAction('open_browser')}
            lang={language}
            termLines={termLines}
            termCwd={termCwd}
            onTerminalInput={sendTerminalInput}
            terminalRunning={Boolean(commandId)}
            onTerminalInterrupt={sendTerminalInterrupt}
            onTerminalRestart={sendTerminalRestart}
          />
        </div>

        {isSettingsOpen && (
          <div className="settings-overlay mg-fade-in" role="dialog" aria-label={t.filterSettings} ref={settingsOverlay}>
            <SettingsView
              settings={appSettings}
              onUpdateSettings={updateAppSettings}
              onManageFilters={() => setIsFilterModalOpen(true)}
              compact={compactLayout}
              defaultProvider={defaultProvider}
              onDefaultProviderChange={handleDefaultProviderChange}
              geminiThinking={geminiThinking}
              onGeminiThinkingChange={setGeminiThinking}
              chatgptThink={chatgptThink}
              onChatgptThinkChange={setChatgptThink}
              zaiThinking={zaiThinking}
              onZaiThinkingChange={setZaiThinking}
              currentLang={language}
              onLanguageChange={handleLanguageChange}
              currentTheme={theme}
              onThemeChange={setTheme}
              isDeepThink={isDeepThink}
              onDeepThinkChange={setDeepThink}
              autoApplyPatch={autoApplyPatch}
              onToggleAutoPatch={() => setAutoApplyPatch(!autoApplyPatch)}
              requireCommandApproval={requireCommandApproval}
              onToggleCommandApproval={() => setRequireCommandApproval(!requireCommandApproval)}
              onClose={closeSettings}
              onRunDiagnostic={() => sendAction('diagnose')}
              diagnosticResult={diagnosticResult}
            />
          </div>
        )}
      </div>

      <FilterModal
        isOpen={isFilterModalOpen}
        ignoredPatterns={ignoredPatterns}
        onClose={() => setIsFilterModalOpen(false)}
        onUpdateFilters={updateIgnoredPatterns}
        lang={language}
      />
      <AppDialogHost lang={language} />
      {!isAndroid && <ChatGptMemoryModalHost lang={language} />}
      <ImageViewerHost lang={language} />
      {!isAndroid && <LinkPreviewHost lang={language} />}
      <ContextMenuHost
        onOpenLink={openLink}
        lang={language}
        activeWorkspace={isAndroid ? '' : activeWorkspace}
        isNewChat={isSettingsOpen || !currentSessionId}
        onOpenFile={openChatFile}
        onRevealInExplorer={isAndroid ? undefined : name => sendAction('reveal_in_explorer', { filename: name })}
        getMessageText={id => messages.find(message => String(message.id) === id)?.text || ''}
      />
      {!isAndroid && <FolderPickerModal
        open={folderPickerOpen}
        notice={folderPickerNotice}
        onClose={() => setFolderPickerOpen(false)}
        onPick={(p) => { setFolderPickerOpen(false); openWorkspace(p); }}
        browseDir={browseDir}
        lang={language}
      />}
    </div>
    </FileResolverContext.Provider>
    </LinkOpenerContext.Provider>
    </UpdateGate>
  );
}
