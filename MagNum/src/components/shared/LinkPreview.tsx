import React, { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Globe, ExternalLink } from 'lucide-react';
import { Language, translations } from '../../i18n/translations';
import { useAnimatedMount } from '../../hooks/useAnimatedMount';

interface PreviewState {
  url: string;
  rect: { left: number; top: number; right: number; bottom: number; width: number; height: number };
}

let current: PreviewState | null = null;
let showTimer: ReturnType<typeof setTimeout> | null = null;
let hideTimer: ReturnType<typeof setTimeout> | null = null;
const listeners = new Set<(s: PreviewState | null) => void>();

function emit(s: PreviewState | null) {
  current = s;
  listeners.forEach(fn => fn(s));
}

export function showLinkPreview(url: string, el: HTMLElement) {
  if (!url) return;
  if (hideTimer) { clearTimeout(hideTimer); hideTimer = null; }
  if (showTimer) { clearTimeout(showTimer); showTimer = null; }

  const r = el.getBoundingClientRect();
  const rect = { left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height };

  if (current) {
    emit({ url, rect });
  } else {
    showTimer = setTimeout(() => {
      showTimer = null;
      emit({ url, rect });
    }, 150);
  }
}

export function hideLinkPreview(immediate = false) {
  if (showTimer) { clearTimeout(showTimer); showTimer = null; }
  if (hideTimer) { clearTimeout(hideTimer); hideTimer = null; }
  if (immediate) {
    if (current) emit(null);
    return;
  }
  hideTimer = setTimeout(() => {
    hideTimer = null;
    if (current) emit(null);
  }, 70);
}

export const LinkPreviewHost: React.FC<{ lang?: Language }> = ({ lang = 'en' }) => {
  const [preview, setPreview] = useState<PreviewState | null>(current);
  const [snapshot, setSnapshot] = useState<PreviewState | null>(current);
  const { mounted, visible } = useAnimatedMount(Boolean(preview), 140);
  const cardRef = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState<{ left: number; top: number; place: 'top' | 'bottom' }>({
    left: 0,
    top: 0,
    place: 'top'
  });

  useEffect(() => {
    const onChange = (s: PreviewState | null) => {
      setPreview(s);
      if (s) setSnapshot(s);
    };
    listeners.add(onChange);
    return () => { listeners.delete(onChange); };
  }, []);

  useEffect(() => {
    const onDismiss = () => hideLinkPreview(true);
    document.addEventListener('scroll', onDismiss, true);
    window.addEventListener('blur', onDismiss);
    window.addEventListener('resize', onDismiss);
    window.addEventListener('keydown', onDismiss);
    return () => {
      document.removeEventListener('scroll', onDismiss, true);
      window.removeEventListener('blur', onDismiss);
      window.removeEventListener('resize', onDismiss);
      window.removeEventListener('keydown', onDismiss);
    };
  }, []);

  const active = preview || snapshot;

  useLayoutEffect(() => {
    if (!mounted || !active || !cardRef.current) return;
    const cardRect = cardRef.current.getBoundingClientRect();
    const pad = 12;
    const gap = 8;
    const topBarOffset = 38;
    const vw = window.innerWidth;
    const vh = window.innerHeight;

    const anchorCenterX = active.rect.left + active.rect.width / 2;
    let left = anchorCenterX - cardRect.width / 2;
    left = Math.max(pad, Math.min(left, vw - cardRect.width - pad));

    const canPlaceAbove = active.rect.top - cardRect.height - gap >= topBarOffset;
    const canPlaceBelow = active.rect.bottom + gap + cardRect.height <= vh - pad;
    const place: 'top' | 'bottom' = canPlaceAbove || !canPlaceBelow ? 'top' : 'bottom';
    const top = place === 'top'
      ? Math.max(topBarOffset, active.rect.top - cardRect.height - gap)
      : Math.min(vh - cardRect.height - pad, active.rect.bottom + gap);

    setPos({ left, top, place });
  }, [mounted, active?.url, active?.rect.left, active?.rect.top, active?.rect.width, active?.rect.bottom]);

  if (!mounted || !active) return null;

  const t = translations[lang];
  const isFa = lang === 'fa';

  let host = active.url;
  let pathPreview = '';
  try {
    const u = new URL(active.url);
    host = u.host.replace(/^www\./i, '') || u.hostname;
    pathPreview = (u.pathname === '/' ? '' : u.pathname) + u.search + u.hash;
  } catch {}

  const translateOffset = visible
    ? 'translateY(0) scale(1)'
    : `translateY(${pos.place === 'top' ? '5px' : '-5px'}) scale(0.96)`;

  return createPortal(
    <div
      ref={cardRef}
      style={{
        position: 'fixed',
        top: pos.top,
        left: pos.left,
        zIndex: 100040,
        pointerEvents: 'none',
        width: 'max-content',
        minWidth: 230,
        maxWidth: 340,
        background: 'var(--bg-popover)',
        backdropFilter: 'blur(14px)',
        WebkitBackdropFilter: 'blur(14px)',
        border: '1px solid var(--border-subtle)',
        borderRadius: 11,
        padding: '9px 11px',
        boxShadow: '0 14px 36px var(--shadow-heavy), 0 0 0 1px var(--accent-green-dim)',
        display: 'flex',
        flexDirection: 'column',
        gap: 6,
        opacity: visible ? 1 : 0,
        transform: translateOffset,
        transformOrigin: pos.place === 'top' ? 'bottom center' : 'top center',
        transition: 'opacity 0.14s var(--ease-out), transform 0.18s var(--ease-spring)'
      }}
    >
      <div dir="ltr" style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0 }}>
        <div
          style={{
            width: 22,
            height: 22,
            borderRadius: 7,
            flexShrink: 0,
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            background: 'var(--accent-green-dim)',
            border: '1px solid var(--border-active)',
            color: 'var(--accent-green)'
          }}
        >
          <Globe size={12} />
        </div>

        <span
          style={{
            fontSize: 12,
            fontWeight: 700,
            color: 'var(--text-main)',
            overflow: 'hidden',
            textOverflow: 'ellipsis',
            whiteSpace: 'nowrap',
            flex: 1,
            minWidth: 0
          }}
        >
          {host}
        </span>

        <span
          dir={isFa ? 'rtl' : 'ltr'}
          style={{
            display: 'inline-flex',
            alignItems: 'center',
            gap: 4,
            fontSize: 10,
            fontWeight: 600,
            color: 'var(--accent-green)',
            background: 'var(--accent-green-dim)',
            border: '1px solid var(--border-active)',
            padding: '2px 7px',
            borderRadius: 999,
            flexShrink: 0
          }}
        >
          <span>{t.linkPreviewOpenBadge}</span>
          <ExternalLink size={10} />
        </span>
      </div>

      {pathPreview && (
        <div
          dir="ltr"
          className="code-font"
          style={{
            fontSize: 10.5,
            color: 'var(--text-muted)',
            overflow: 'hidden',
            textOverflow: 'ellipsis',
            whiteSpace: 'nowrap',
            background: 'var(--bg-card)',
            border: '1px solid var(--border-subtle)',
            borderRadius: 6,
            padding: '3px 7px'
          }}
        >
          {pathPreview}
        </div>
      )}

      <div
        dir={isFa ? 'rtl' : 'ltr'}
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: 12,
          fontSize: 10,
          color: 'var(--text-dim)',
          borderTop: '1px solid var(--border-subtle)',
          paddingTop: 5
        }}
      >
        <span>{t.linkPreviewClickHint}</span>
        <span>{t.linkPreviewCtrlHint}</span>
      </div>
    </div>,
    document.body
  );
};
