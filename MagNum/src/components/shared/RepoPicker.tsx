import React, { useEffect, useRef, useState } from 'react';
import { Search, Plus, Folder, FolderOpen, ChevronRight, HardDrive } from 'lucide-react';
import { Language, translations } from '../../i18n/translations';
import { useAnimatedMount } from '../../hooks/useAnimatedMount';
import { MotionCheckMark } from './MotionControls';
import { Tooltip } from './Tooltip';

interface RepoPickerMenuProps {
  open: boolean;
  onClose: () => void;
  recents: string[];
  activePath: string;
  isScratch: boolean;
  onSelect: (path: string) => void;
  onScratch: () => void;
  onOpenFolder: () => void;
  onBrowseInApp?: () => void;
  posStyle?: React.CSSProperties;
  lang?: Language;
}

export const isScratchPath = (p: string) => /[/\\]scratch[/\\]scratch-/i.test(p || '');
export const scratchLabel = 'Start from scratch';

export const RepoPickerMenu: React.FC<RepoPickerMenuProps> = ({
  open, onClose, recents, activePath, isScratch, onSelect, onScratch, onOpenFolder, onBrowseInApp, posStyle, lang = 'en'
}) => {
  const [q, setQ] = useState('');
  const ref = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const lastPosRef = useRef<React.CSSProperties | undefined>(posStyle);
  if (open) lastPosRef.current = posStyle;

  const { mounted, visible } = useAnimatedMount(open, 170);
  const t = translations[lang];
  const isFa = lang === 'fa';

  useEffect(() => {
    if (open) {
      setQ('');
      const timer = setTimeout(() => inputRef.current?.focus(), 20);
      return () => clearTimeout(timer);
    }
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => { if (ref.current && !ref.current.contains(e.target as Node)) onClose(); };
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose(); };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    return () => { document.removeEventListener('mousedown', onDown); document.removeEventListener('keydown', onKey); };
  }, [open, onClose]);

  if (!mounted) return null;

  const effectivePos = open ? posStyle : lastPosRef.current;
  const list = recents.filter(p => p.toLowerCase().includes(q.toLowerCase()));
  const row: React.CSSProperties = { display: 'flex', alignItems: 'center', gap: 8, padding: '7px 9px', borderRadius: 6, cursor: 'pointer', fontSize: 12.5, color: 'var(--text-main)' };
  const label: React.CSSProperties = { fontSize: 10.5, color: 'var(--text-dim)', fontWeight: 700, padding: '6px 10px 3px', letterSpacing: isFa ? 0 : 0.3 };

  return (
    <div
      ref={ref}
      dir={isFa ? 'rtl' : 'ltr'}
      className="mg-popover"
      data-origin="top-start"
      data-state={visible ? 'open' : 'closed'}
      style={{
        position: 'absolute', top: 'calc(100% + 6px)', left: 0, width: 300,
        background: 'var(--bg-popover)', border: '1px solid var(--border-subtle)', borderRadius: 12,
        boxShadow: '0 16px 40px var(--shadow-heavy)', padding: 6, zIndex: 4000,
        display: 'flex', flexDirection: 'column', ...(effectivePos || {})
      }}
    >
      <div className="mg-search-box" style={{ display: 'flex', alignItems: 'center', gap: 7, padding: '7px 9px', borderBottom: '1px solid var(--border-subtle)', marginBottom: 5 }}>
        <Search size={13} color="var(--text-dim)" />
        <input
          ref={inputRef}
          value={q}
          onChange={e => setQ(e.target.value)}
          placeholder={t.searchReposPlaceholder}
          style={{ flex: 1, background: 'transparent', border: 'none', outline: 'none', color: 'var(--text-main)', fontSize: 12 }}
        />
      </div>
      <div style={{ maxHeight: 320, overflowY: 'auto', overflowX: 'hidden' }}>
        <div style={label}>{t.recents}</div>
        <div className="dropdown-item" style={{ ...row, justifyContent: 'flex-start' }} onClick={() => { onScratch(); onClose(); }}>
          <Plus size={14} color="var(--text-muted)" style={{ flexShrink: 0 }} />
          <span style={{ flex: 1 }}>{t.startFromScratch}</span>
          {isScratch && (
            <span style={{ color: 'var(--accent-green)', display: 'inline-flex', flexShrink: 0 }}>
              <MotionCheckMark size={13} />
            </span>
          )}
        </div>
        {list.map(p => (
          <Tooltip key={p} content={p} position="right">
          <div className="dropdown-item" style={{ ...row, justifyContent: 'flex-start' }} onClick={() => { onSelect(p); onClose(); }}>
            <Folder size={14} color={p === activePath ? 'var(--accent-green)' : 'var(--text-muted)'} style={{ flexShrink: 0 }} />
            <span dir="auto" style={{ flex: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', color: p === activePath ? 'var(--accent-green)' : undefined, fontWeight: p === activePath ? 600 : undefined }}>
              {p.split(/[\\/]/).filter(Boolean).pop()}
            </span>
            {p === activePath && (
              <span style={{ color: 'var(--accent-green)', display: 'inline-flex', flexShrink: 0 }}>
                <MotionCheckMark size={13} />
              </span>
            )}
          </div>
          </Tooltip>
        ))}
        <div style={{ height: 1, background: 'var(--border-subtle)', margin: '5px 0' }} />
        <div className="dropdown-item" style={{ ...row, justifyContent: 'flex-start' }} onClick={() => { onOpenFolder(); onClose(); }}>
          <FolderOpen size={14} color="var(--text-muted)" style={{ flexShrink: 0 }} />
          <span style={{ flex: 1 }}>{t.useExisting}</span>
          <ChevronRight size={13} color="var(--text-dim)" style={{ flexShrink: 0, transform: isFa ? 'rotate(180deg)' : 'none' }} />
        </div>
        {onBrowseInApp && (
          <Tooltip content={t.browseInAppTitle} position="right">
          <div className="dropdown-item" style={{ ...row, justifyContent: 'flex-start' }} onClick={() => { onBrowseInApp(); onClose(); }}>
            <HardDrive size={14} color="var(--accent-green)" style={{ flexShrink: 0 }} />
            <span style={{ flex: 1 }}>{t.browseInApp}</span>
            <ChevronRight size={13} color="var(--text-dim)" style={{ flexShrink: 0, transform: isFa ? 'rotate(180deg)' : 'none' }} />
          </div>
          </Tooltip>
        )}
      </div>
    </div>
  );
};
