import { isTauri } from '@tauri-apps/api/core';
import { isAndroid } from '../../utils/platform';
import React, { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import { check, Update } from '@tauri-apps/plugin-updater';
import { relaunch } from '@tauri-apps/plugin-process';
import { getVersion } from '@tauri-apps/api/app';
import { NethersLogo } from '../shared/NethersLogo';
import { RefreshCw, Download, AlertCircle, ArrowRight, ArrowLeft, FileText } from 'lucide-react';
import { Language, translations } from '../../i18n/translations';
import './UpdateGate.css';

type GateState = 'checking' | 'error' | 'available' | 'downloading' | 'installing' | 'uptodate';

function formatBytes(bytes: number, lang: Language): string {
  if (bytes === 0) return lang === 'fa' ? '۰ بایت' : '0 B';
  const k = 1024;
  const sizes = lang === 'fa'
    ? ['بایت', 'کیلوبایت', 'مگابایت', 'گیگابایت']
    : ['B', 'KB', 'MB', 'GB'];
  const i = Math.floor(Math.log(bytes) / Math.log(k));
  return parseFloat((bytes / Math.pow(k, i)).toFixed(1)) + ' ' + sizes[i];
}

interface ReleaseNoteEntry {
  kind: 'heading' | 'item' | 'note';
  title?: string;
  body: string;
}

const TITLE_ACTION_RE =
  /^([A-Z0-9][A-Za-z0-9&+\-/.' ]{2,52}?)\s+((?:Resolved|Fixed|Updated|Added|Improved|Redesigned|Removed|Replaced|Enhanced|Refactored|Optimized|Introduced|Upgraded|Enabled|Disabled|Restored|Changed|Built|Implemented|Cleaned|Prevented|Solved|Supported|Streamlined)\b[\s\S]+)$/;

function readStoredLang(): Language {
  try {
    const saved = localStorage.getItem('magnum_lang');
    if (saved === 'fa' || saved === 'en') return saved;
    const langs = Array.isArray(navigator.languages) && navigator.languages.length
      ? navigator.languages
      : [navigator.language || ''];
    if (String(langs[0] || '').toLowerCase().startsWith('fa')) return 'fa';
  } catch {}
  return 'en';
}

function formatSpeed(bps: number, lang: Language): string {
  if (!bps || bps <= 0) return '—';
  return `${formatBytes(bps, lang)}${lang === 'fa' ? '/ث' : '/s'}`;
}

function parseReleaseNotes(raw?: string | null): { entries: ReleaseNoteEntry[]; footer?: string } {
  const input = String(raw || '').replace(/\r\n/g, '\n').trim();
  if (!input) return { entries: [] };
  let text = input;
  let footer: string | undefined;
  const fm = text.match(/(?:^|\n|\.\s+)(Engineered by Nethers Games[^\n•]*)$/i);
  if (fm?.[1]) {
    footer = fm[1].trim();
    text = text.slice(0, text.lastIndexOf(fm[1])).trim();
  }
  text = text.replace(/\s+•\s+/g, '\n• ');
  const entries: ReleaseNoteEntry[] = [];
  for (const rawLine of text.split('\n')) {
    const line = rawLine.trim();
    if (!line) continue;
    const hm = line.match(/^#{1,4}\s+(.+)$/);
    if (hm) { entries.push({ kind: 'heading', body: hm[1].trim() }); continue; }
    const bm = line.match(/^(?:[•\-*]|\d+[.)])\s+(.+)$/);
    if (bm) {
      const content = bm[1].trim();
      let title: string | undefined;
      let body = content;
      const bold = content.match(/^\*\*(.+?)\*\*\s*(?:[:—–-]\s*)?([\s\S]+)$/);
      const sep = !bold ? content.match(/^([^:\n]{2,56}?)\s*(?::|—|–)\s+([\s\S]+)$/) : null;
      const verb = !bold && !sep ? content.match(TITLE_ACTION_RE) : null;
      if (bold) { title = bold[1].trim(); body = bold[2].trim(); }
      else if (sep && !/^https?$/i.test(sep[1].trim())) { title = sep[1].trim(); body = sep[2].trim(); }
      else if (verb) { title = verb[1].trim(); body = verb[2].trim(); }
      entries.push({ kind: 'item', title, body });
      continue;
    }
    const prev = entries[entries.length - 1];
    if (prev?.kind === 'item') prev.body += ' ' + line;
    else entries.push({ kind: 'note', body: line });
  }
  return { entries, footer };
}

function renderInlineFormatted(text: string): React.ReactNode {
  return String(text || '').split(/(`[^`]+`|\*\*[^*]+\*\*)/g).map((part, idx) => {
    if (!part) return null;
    if (part.length >= 2 && part.startsWith('`') && part.endsWith('`')) {
      return <code key={idx} dir="ltr" className="ug-inline-code code-font">{part.slice(1, -1)}</code>;
    }
    if (part.length >= 4 && part.startsWith('**') && part.endsWith('**')) {
      return <strong key={idx}>{part.slice(2, -2)}</strong>;
    }
    return <React.Fragment key={idx}>{part}</React.Fragment>;
  });
}

const UG_LABELS = {
  en: {
    updaterTag: 'Updater',
    availableTitle: 'Update Available',
    notesTitle: 'Release Notes',
    emptyNotes: 'Performance improvements and stability fixes.',
    changesCount: (n: number) => `${n} ${n === 1 ? 'change' : 'changes'}`,
    publishedPrefix: 'Released',
    lblDownloaded: 'Downloaded',
    lblSpeed: 'Speed',
    lblProgress: 'Progress'
  },
  fa: {
    updaterTag: 'بروزرسانی',
    availableTitle: 'نسخه جدید آماده است',
    notesTitle: 'تغییرات این نسخه',
    emptyNotes: 'بهبود عملکرد و رفع اشکالات نسخه قبلی.',
    changesCount: (n: number) => `${n} مورد`,
    publishedPrefix: 'انتشار',
    lblDownloaded: 'دریافت‌شده',
    lblSpeed: 'سرعت',
    lblProgress: 'پیشرفت'
  }
} as const;

export const UpdateGate: React.FC<{ children: React.ReactNode; lang?: Language }> = ({ children, lang }) => {
  const resolvedLang: Language = lang === 'fa' || lang === 'en' ? lang : readStoredLang();
  const isFa = resolvedLang === 'fa';
  const t = translations[resolvedLang];

  const [state, setState] = useState<GateState>('checking');
  const [update, setUpdate] = useState<Update | null>(null);
  const [currentVersion, setCurrentVersion] = useState('');
  const [error, setError] = useState('');
  const [errorKind, setErrorKind] = useState<'connect' | 'install'>('connect');
  const u = UG_LABELS[resolvedLang];
  const [progress, setProgress] = useState({ downloaded: 0, total: 0, speed: 0 });
  const speedRef = useRef({ lastTime: 0, bytesSince: 0, bps: 0 });

  const doCheck = useCallback(async () => {
    setState('checking');
    setError('');
    setErrorKind('connect');
    try {
      const ver = await getVersion();
      setCurrentVersion(ver);
      const found = await check();
      if (found) {
        setUpdate(found);
        setState('available');
      } else {
        setState('uptodate');
      }
    } catch (err: any) {
      setErrorKind('connect');
      setError(typeof err === 'string' ? err : (err?.message || ''));
      setState('error');
    }
  }, []);

  useEffect(() => {
    if (isAndroid || /Linux/i.test(navigator.userAgent) || !/Windows/i.test(navigator.userAgent) || !isTauri()) {
      setState('uptodate');
      return;
    }
    void doCheck();
  }, [doCheck]);

  const handleUpdate = async () => {
    if (!update) return;
    setState('downloading');
    speedRef.current = { lastTime: Date.now(), bytesSince: 0, bps: 0 };
    setProgress({ downloaded: 0, total: 0, speed: 0 });
    try {
      await update.downloadAndInstall((event) => {
        switch (event.event) {
          case 'Started':
            speedRef.current = { lastTime: Date.now(), bytesSince: 0, bps: 0 };
            setProgress({ downloaded: 0, total: event.data.contentLength ?? 0, speed: 0 });
            break;
          case 'Progress': {
            const now = Date.now();
            speedRef.current.bytesSince += event.data.chunkLength;
            const elapsed = now - speedRef.current.lastTime;
            if (elapsed >= 450) {
              speedRef.current.bps = Math.round((speedRef.current.bytesSince * 1000) / elapsed);
              speedRef.current.bytesSince = 0;
              speedRef.current.lastTime = now;
            }
            const curSpeed = speedRef.current.bps;
            setProgress(prev => ({ ...prev, downloaded: prev.downloaded + event.data.chunkLength, speed: curSpeed }));
            break;
          }
          case 'Finished':
            setState('installing');
            break;
        }
      });
      await relaunch();
    } catch (err: any) {
      setErrorKind('install');
      setError(typeof err === 'string' ? err : (err?.message || ''));
      setState('error');
    }
  };

  const parsedNotes = useMemo(() => parseReleaseNotes(update?.body), [update?.body]);
  const itemCount = useMemo(() => parsedNotes.entries.filter(e => e.kind === 'item').length, [parsedNotes.entries]);
  const formattedDate = useMemo(() => {
    if (!update?.date) return '';
    try {
      const d = new Date(update.date);
      return isNaN(d.getTime()) ? '' : d.toLocaleDateString(isFa ? 'fa-IR' : 'en-US', { year: 'numeric', month: 'short', day: 'numeric' });
    } catch { return ''; }
  }, [update?.date, isFa]);

  if (state === 'uptodate') return <>{children}</>;

  const pct = progress.total > 0
    ? Math.min(100, Math.round((progress.downloaded / progress.total) * 100))
    : 0;

  return (
    <div role="region" aria-label="MagNum Update" className="ug-shell" dir={isFa ? 'rtl' : 'ltr'} onContextMenu={(e) => e.preventDefault()}>
      <div className="ug-glow" aria-hidden="true" />
      <header className="ug-topbar">
        <div className="ug-topbar-left">
          <img src="/logo.png" alt="MagNum" className="ug-topbar-logo" onError={(e) => { (e.currentTarget as HTMLImageElement).style.display = 'none'; }} />
          <span className="ug-topbar-brand">Mag<em>Num</em></span>
          <span className="ug-topbar-tag">{u.updaterTag}</span>
        </div>
        <div className="ug-topbar-maker">
          <NethersLogo size={13} title="NethersGames" />
          <span>NethersGames</span>
        </div>
      </header>

      <main className="ug-stage">
        {state === 'checking' && (
          <section className="ug-status-card" key="checking">
            <div className="ug-logo-wrap"><span className="ug-logo-ring" /><div className="ug-logo-inner"><NethersLogo size={26} title="MagNum" /></div></div>
            <h2 className="ug-title">{t.updateCheckingTitle}</h2>
            <p className="ug-subtitle">{t.updateCheckingSubtitle}</p>
            <div className="ug-progress-track"><div className="ug-progress-indeterminate" /></div>
            {currentVersion && <span dir="ltr" className="code-font" style={{ fontSize: 11, color: 'var(--text-dim)' }}>v{currentVersion}</span>}
          </section>
        )}

        {state === 'error' && (
          <section className="ug-status-card" key="error">
            <div className="ug-logo-wrap"><div className="ug-logo-inner is-error"><AlertCircle size={24} /></div></div>
            <h2 className="ug-title is-error">{t.updateErrorTitle}</h2>
            <div dir="auto" className="ug-error-box code-font selectable-text">
              {error || (errorKind === 'install' ? t.updateInstallError : t.updateConnectError)}
            </div>
            <button onClick={doCheck} className="ug-action-btn mg-btn-primary">
              <span className="mg-shine-clip"><span className="mg-shine" /></span>
              <RefreshCw size={14} /><span>{t.updateRetryBtn}</span>
            </button>
          </section>
        )}

        {state === 'available' && update && (
          <section className="ug-workspace" key="available">
            <div className="ug-left-pane">
              <div className="ug-left-top">
                <div className="ug-logo-wrap"><span className="ug-logo-ring" /><div className="ug-logo-inner"><NethersLogo size={26} title="MagNum" /></div></div>
                <h2 className="ug-title">{u.availableTitle}</h2>
                <div className="ug-ver-compare" dir="ltr">
                  <span className="ug-ver-old code-font">v{currentVersion}</span>
                  <span className="ug-ver-arrow">{isFa ? <ArrowLeft size={14} /> : <ArrowRight size={14} />}</span>
                  <span className="ug-ver-new code-font">v{update.version}</span>
                </div>
                {formattedDate && <span className="ug-date-chip code-font">{u.publishedPrefix}: {formattedDate}</span>}
              </div>
              <div className="ug-left-bottom">
                <button onClick={handleUpdate} className="ug-action-btn mg-btn-primary">
                  <span className="mg-shine-clip"><span className="mg-shine" /></span>
                  <Download size={15} /><span>{t.updateBtn}</span>
                </button>
                <span className="ug-note-caption">{t.updateMandatoryNote}</span>
              </div>
            </div>

            <div className="ug-notes-pane">
              <div className="ug-notes-header">
                <div className="mg-tab-pill" data-active="true">
                  <FileText size={13} color="var(--accent-green)" /><span>{u.notesTitle}</span>
                </div>
                {itemCount > 0 && <span className="ug-notes-count code-font">{u.changesCount(itemCount)}</span>}
              </div>
              <div className="ug-notes-scroll selectable-text">
                {parsedNotes.entries.length === 0 ? (
                  <div className="ug-rn-note">{u.emptyNotes}</div>
                ) : parsedNotes.entries.map((entry, idx) => {
                  if (entry.kind === 'heading') return <div key={idx} dir="auto" className="ug-rn-heading">{entry.body}</div>;
                  if (entry.kind === 'item') return (
                    <div key={idx} dir="auto" className="ug-rn-card">
                      {entry.title && <div className="ug-rn-title">{renderInlineFormatted(entry.title)}</div>}
                      <div className="ug-rn-body">{renderInlineFormatted(entry.body)}</div>
                    </div>
                  );
                  return <div key={idx} dir="auto" className="ug-rn-note">{renderInlineFormatted(entry.body)}</div>;
                })}
                {parsedNotes.footer && <div dir="auto" className="ug-rn-footer">{parsedNotes.footer}</div>}
              </div>
            </div>
          </section>
        )}

        {state === 'downloading' && (
          <section className="ug-status-card" key="downloading">
            <div className="ug-logo-wrap"><span className="ug-logo-ring" /><div className="ug-logo-inner"><Download size={22} /></div></div>
            <h2 className="ug-title">{t.updateDownloadingTitle}</h2>
            <div className="ug-dl-metrics">
              <div className="ug-metric">
                <span className="ug-metric-label">{u.lblDownloaded}</span>
                <span className="ug-metric-val code-font" dir="ltr">
                  {progress.total > 0 ? `${formatBytes(progress.downloaded, resolvedLang)} / ${formatBytes(progress.total, resolvedLang)}` : formatBytes(progress.downloaded, resolvedLang)}
                </span>
              </div>
              <div className="ug-metric">
                <span className="ug-metric-label">{u.lblSpeed}</span>
                <span className="ug-metric-val code-font" dir="ltr">{formatSpeed(progress.speed, resolvedLang)}</span>
              </div>
              <div className="ug-metric">
                <span className="ug-metric-label">{u.lblProgress}</span>
                <span className="ug-metric-val is-accent code-font" dir="ltr">{pct}%</span>
              </div>
            </div>
            <div className="ug-progress-track"><div className="ug-progress-fill" style={{ width: `${pct}%` }} /></div>
            <p className="ug-subtitle">{t.updateDoNotClose}</p>
          </section>
        )}

        {state === 'installing' && (
          <section className="ug-status-card" key="installing">
            <div className="ug-logo-wrap"><span className="ug-logo-ring" /><div className="ug-logo-inner"><NethersLogo size={26} title="MagNum" /></div></div>
            <h2 className="ug-title">{t.updateInstallingTitle}</h2>
            <p className="ug-subtitle">{t.updateInstallingSubtitle}</p>
            <div className="ug-progress-track"><div className="ug-progress-indeterminate" /></div>
          </section>
        )}
      </main>
    </div>
  );
};
