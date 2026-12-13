import React, { useEffect, useRef, useState } from 'react';
import { X } from 'lucide-react';
import { Language, translations } from '../../i18n/translations';
import { useAnimatedMount } from '../../hooks/useAnimatedMount';
import { Tooltip } from '../shared/Tooltip';

interface FilterModalProps {
  isOpen: boolean;
  ignoredPatterns: string[];
  onClose: () => void;
  onUpdateFilters: (newList: string[]) => void;
  lang?: Language;
}

export const FilterModal: React.FC<FilterModalProps> = ({
  isOpen,
  ignoredPatterns,
  onClose,
  onUpdateFilters,
  lang = 'en'
}) => {
  const [newInput, setNewInput] = useState('');
  const { mounted, visible } = useAnimatedMount(isOpen, 190);
  const inputRef = useRef<HTMLInputElement>(null);
  const t = translations[lang];
  const isFa = lang === 'fa';

  useEffect(() => {
    if (!isOpen) return;
    const timer = setTimeout(() => inputRef.current?.focus(), 40);
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => {
      clearTimeout(timer);
      window.removeEventListener('keydown', onKey);
    };
  }, [isOpen, onClose]);

  if (!mounted) return null;

  const handleAdd = () => {
    if (newInput.trim() && !ignoredPatterns.includes(newInput.trim())) {
      onUpdateFilters([...ignoredPatterns, newInput.trim()]);
      setNewInput('');
    }
  };

  const handleRemove = (item: string) => {
    onUpdateFilters(ignoredPatterns.filter(i => i !== item));
  };

  return (
    <div
      onMouseDown={() => { if (isOpen) onClose(); }}
      className="mg-modal-backdrop"
      data-state={visible ? 'open' : 'closed'}
      style={{
        position: 'fixed',
        top: 0,
        left: 0,
        width: '100vw',
        height: '100vh',
        background: 'rgba(0, 0, 0, 0.72)',
        backdropFilter: 'blur(8px)',
        zIndex: 99999,
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center'
      }}
    >
      <div
        dir={isFa ? 'rtl' : 'ltr'}
        onMouseDown={(e) => e.stopPropagation()}
        className="mg-modal-card"
        style={{
          width: '420px',
          maxWidth: '92vw',
          background: 'var(--bg-popover)',
          border: '1px solid var(--border-subtle)',
          borderRadius: '14px',
          boxShadow: '0 24px 60px var(--shadow-heavy)',
          padding: '16px',
          display: 'flex',
          flexDirection: 'column',
          gap: '12px'
        }}
      >
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
          <span style={{ fontSize: '13px', fontWeight: 700, color: 'var(--text-main)' }}>{t.filterTitle}</span>
          <Tooltip content={t.closeEscTip} position="bottom">
          <button
            type="button"
            onClick={onClose}
            className="mg-icon-btn"
            style={{ color: 'var(--text-dim)', padding: 4 }}
          >
            <X size={14} />
          </button>
          </Tooltip>
        </div>

        <div style={{ display: 'flex', gap: '6px' }}>
          <input
            ref={inputRef}
            type="text"
            dir="auto"
            value={newInput}
            onChange={(e) => setNewInput(e.target.value)}
            onKeyDown={(e) => { if (e.key === 'Enter') handleAdd(); }}
            placeholder={t.filterPlaceholder}
            className="mg-search-box"
            style={{ flex: 1, background: 'var(--bg-surface)', border: '1px solid var(--border-subtle)', padding: '6px 10px', borderRadius: '7px', color: 'var(--text-main)', fontSize: '12px', outline: 'none' }}
          />
          <button
            type="button"
            onClick={handleAdd}
            className="mg-btn-primary"
            style={{ background: 'var(--accent-green)', border: 'none', color: 'var(--on-accent)', padding: '0 14px', borderRadius: '7px', fontWeight: 700, fontSize: '12px', cursor: 'pointer' }}
          >
            {t.addBtn}
          </button>
        </div>

        <div style={{ maxHeight: '140px', overflowY: 'auto', display: 'flex', flexWrap: 'wrap', gap: '6px' }}>
          {ignoredPatterns.map(p => (
            <div
              key={p}
              className="mg-chip-in"
              style={{
                background: 'var(--bg-card)',
                border: '1px solid var(--border-subtle)',
                padding: '4px 8px',
                borderRadius: '7px',
                fontSize: '11px',
                display: 'flex',
                alignItems: 'center',
                gap: '6px'
              }}
            >
              <span>{p}</span>
              <Tooltip content={t.removeBtn} position="top">
              <button
                type="button"
                onClick={() => handleRemove(p)}
                className="mg-icon-btn"
                style={{ color: 'var(--diff-del-text)', padding: 1 }}
              >
                <X size={11} />
              </button>
              </Tooltip>
            </div>
          ))}
        </div>
      </div>
    </div>
  );
};
