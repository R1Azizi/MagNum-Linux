import React, { useState, useEffect, useRef } from 'react';
import { GitBranch, Heart } from 'lucide-react';
import { alertDialog } from '../modals/AppDialog';
import { Language, translations } from '../../i18n/translations';
import { useAnimatedMount } from '../../hooks/useAnimatedMount';
import { Tooltip } from '../shared/Tooltip';

interface TopMenuBarProps {
  activeWorkspace: string;
  isSidebarOpen: boolean;
  onToggleSidebar: () => void;
  onNewChat: () => void;
  onOpenFolder: () => void;
  onToggleTab: (tab: 'activity' | 'changes' | 'review' | 'browser' | 'terminal' | 'files') => void;
  onOpenFilters: () => void;
  onDiagnose: () => void;
  lang?: Language;
}

const AnimatedDropdown: React.FC<{
  open: boolean;
  dir: 'rtl' | 'ltr';
  children: React.ReactNode;
}> = ({ open, dir, children }) => {
  const { mounted, visible } = useAnimatedMount(open, 170);
  if (!mounted) return null;
  return (
    <div
      className="dropdown-menu mg-popover"
      data-origin="top-start"
      data-state={visible ? 'open' : 'closed'}
      inert={!open || undefined}
      dir={dir}
    >
      {children}
    </div>
  );
};

export const TopMenuBar: React.FC<TopMenuBarProps> = ({
  activeWorkspace,
  onToggleSidebar,
  onNewChat,
  onOpenFolder,
  onToggleTab,
  onOpenFilters,
  onDiagnose,
  lang = 'en'
}) => {
  const [openMenu, setOpenMenu] = useState<'file' | 'edit' | 'view' | 'help' | null>(null);
  const viewButton = useRef<HTMLButtonElement>(null);
  const t = translations[lang];
  const isFa = lang === 'fa';
  const menuDir = isFa ? 'rtl' : 'ltr';

  useEffect(() => {
    const handleOutsideClick = () => setOpenMenu(null);
    window.addEventListener('click', handleOutsideClick);
    return () => window.removeEventListener('click', handleOutsideClick);
  }, []);

  const repoName = activeWorkspace ? activeWorkspace.split(/[\\/]/).filter(Boolean).pop() || activeWorkspace : '';

  return (
    <nav style={{
      height: '34px',
      background: 'var(--bg-topbar)',
      borderBottom: '1px solid var(--border-subtle)',
      display: 'flex',
      alignItems: 'center',
      justifyContent: 'space-between',
      padding: '0 10px',
      zIndex: 500,
      position: 'relative'
    }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: '4px' }}>
        <img
          src="/logo.png"
          alt="MagNum"
          width={22}
          height={22}
          draggable={false}
          className="hover-bright"
          style={{ marginRight: 6, borderRadius: 5, objectFit: 'contain' }}
          onError={(e) => { (e.currentTarget as HTMLImageElement).style.display = 'none'; }}
        />

        <div style={{ position: 'relative' }}>
          <button
            className="mg-topbar-btn"
            data-active={openMenu === 'file' ? 'true' : 'false'}
            onClick={(e) => { e.stopPropagation(); setOpenMenu(openMenu === 'file' ? null : 'file'); }}
          >
            {t.menuFile}
          </button>
          <AnimatedDropdown open={openMenu === 'file'} dir={menuDir}>
            <button type="button" className="dropdown-item" onClick={onNewChat}>
              <span>{t.newAgent}</span> <span className="shortcut-text" dir="ltr">Ctrl+N</span>
            </button>
            <button type="button" className="dropdown-item" onClick={onOpenFolder}>
              <span>{t.openFolder}</span> <span className="shortcut-text" dir="ltr">Ctrl+O</span>
            </button>
            <div className="dropdown-divider" />
            <button type="button" className="dropdown-item" onClick={() => onToggleTab('terminal')}>
              <span>{t.newTerminal}</span> <span className="shortcut-text" dir="ltr">Ctrl+Shift+'</span>
            </button>
            <button type="button" className="dropdown-item" onClick={() => onToggleTab('browser')}>
              <span>{t.newBrowser}</span>
            </button>
            <div className="dropdown-divider" />
            <button type="button" className="dropdown-item" onClick={() => window.close()}>
              <span>{t.exitApp}</span>
            </button>
          </AnimatedDropdown>
        </div>

        <div style={{ position: 'relative' }}>
          <button
            className="mg-topbar-btn"
            data-active={openMenu === 'edit' ? 'true' : 'false'}
            onClick={(e) => { e.stopPropagation(); setOpenMenu(openMenu === 'edit' ? null : 'edit'); }}
          >
            {t.menuEdit}
          </button>
          <AnimatedDropdown open={openMenu === 'edit'} dir={menuDir}>
            <button type="button" className="dropdown-item" onClick={() => document.execCommand('undo')}>
              <span>{t.undo}</span> <span className="shortcut-text" dir="ltr">Ctrl+Z</span>
            </button>
            <button type="button" className="dropdown-item" onClick={() => document.execCommand('redo')}>
              <span>{t.redo}</span> <span className="shortcut-text" dir="ltr">Ctrl+Y</span>
            </button>
            <div className="dropdown-divider" />
            <button type="button" className="dropdown-item" onClick={() => document.execCommand('cut')}>
              <span>{t.cut}</span> <span className="shortcut-text" dir="ltr">Ctrl+X</span>
            </button>
            <button type="button" className="dropdown-item" onClick={() => document.execCommand('copy')}>
              <span>{t.copy}</span> <span className="shortcut-text" dir="ltr">Ctrl+C</span>
            </button>
            <button type="button" className="dropdown-item" onClick={() => document.execCommand('paste')}>
              <span>{t.paste}</span> <span className="shortcut-text" dir="ltr">Ctrl+V</span>
            </button>
          </AnimatedDropdown>
        </div>

        <div style={{ position: 'relative' }}>
          <button
            ref={viewButton}
            className="mg-topbar-btn"
            data-active={openMenu === 'view' ? 'true' : 'false'}
            onClick={(e) => { e.stopPropagation(); setOpenMenu(openMenu === 'view' ? null : 'view'); }}
          >
            {t.menuView}
          </button>
          <AnimatedDropdown open={openMenu === 'view'} dir={menuDir}>
              <button type="button" className="dropdown-item" onClick={onToggleSidebar}>
                <span>{t.toggleSidebarMenu}</span> <span className="shortcut-text" dir="ltr">Ctrl+B</span>
              </button>
              <div className="dropdown-divider" />
              <button type="button" className="dropdown-item" onClick={() => onToggleTab('activity')}><span>{t.tabActivity}</span></button>
              <button type="button" className="dropdown-item" onClick={() => onToggleTab('review')}><span>{t.tabReview}</span></button>
              <button type="button" className="dropdown-item" onClick={() => onToggleTab('changes')}>
                <span>{t.tabChanges}</span> <span className="shortcut-text" dir="ltr">Ctrl+E</span>
              </button>
              <button type="button" className="dropdown-item" onClick={() => onToggleTab('browser')}>
                <span>{t.tabBrowser}</span> <span className="shortcut-text" dir="ltr">Ctrl+Shift+B</span>
              </button>
              <button type="button" className="dropdown-item" onClick={() => onToggleTab('files')}>
                <span>{t.tabFiles}</span> <span className="shortcut-text" dir="ltr">Ctrl+G</span>
              </button>
              <button type="button" className="dropdown-item" onClick={() => onToggleTab('terminal')}>
                <span>{t.tabTerminal}</span> <span className="shortcut-text" dir="ltr">Ctrl+J</span>
              </button>
              <div className="dropdown-divider" />
              <button type="button" className="dropdown-item" onClick={() => {
                viewButton.current?.focus();
                onOpenFilters();
              }}>
                <span>{t.filterSettings}</span> <span className="shortcut-text" dir="ltr">Ctrl+,</span>
              </button>
          </AnimatedDropdown>
        </div>

        <div style={{ position: 'relative' }}>
          <button
            className="mg-topbar-btn"
            data-active={openMenu === 'help' ? 'true' : 'false'}
            onClick={(e) => { e.stopPropagation(); setOpenMenu(openMenu === 'help' ? null : 'help'); }}
          >
            {t.menuHelp}
          </button>
          <AnimatedDropdown open={openMenu === 'help'} dir={menuDir}>
            <button type="button" className="dropdown-item" onClick={onDiagnose}>
              <span>{t.checkConnection}</span> <span className="shortcut-text" dir="ltr">Ctrl+K</span>
            </button>
            <button type="button" className="dropdown-item" onClick={() => alertDialog({ title: t.viewLicense, message: t.licenseMessage })}>
              <span>{t.viewLicense}</span>
            </button>
          </AnimatedDropdown>
        </div>
      </div>

      <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
        <Tooltip content={t.donateTitle} position="bottom">
        <button
          type="button"
          className="mg-donate-btn"
          onClick={(e) => {
            e.stopPropagation();
            const url = 'https://nethersgames.com/donate';
            try {
              const w = window.open(url, '_blank', 'noopener,noreferrer');
              if (!w) {
                const a = document.createElement('a');
                a.href = url;
                a.target = '_blank';
                a.rel = 'noopener noreferrer';
                document.body.appendChild(a);
                a.click();
                a.remove();
              }
            } catch {
              window.location.href = url;
            }
          }}
        >
          <Heart size={11} fill="#4ade80" color="#4ade80" />
          <span>{t.donate}</span>
        </button>
        </Tooltip>

        {repoName && (
          <div key={repoName} className="mg-chip-in" style={{ display: 'flex', alignItems: 'center', gap: 5, fontSize: 11, color: 'var(--text-muted)' }}>
            <GitBranch size={12} color="var(--accent-green)" />
            <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', maxWidth: 120 }}>
              {repoName}
            </span>
          </div>
        )}
      </div>
    </nav>
  );
};
