import React, { useState, useRef, useEffect, useLayoutEffect } from 'react';
import { createPortal } from 'react-dom';
import { useAnimatedMount } from '../../hooks/useAnimatedMount';

export type TooltipPosition = 'top' | 'bottom' | 'left' | 'right';

interface TooltipProps {
  content: string;
  shortcut?: string;
  position?: TooltipPosition;
  delay?: number;
  children: React.ReactElement;
  disabled?: boolean;
}

interface TriggerRect {
  left: number;
  top: number;
  right: number;
  bottom: number;
  width: number;
  height: number;
}

let activeTooltipId: symbol | null = null;
let pendingTooltipId: symbol | null = null;
const tooltipListeners = new Set<(active: symbol | null) => void>();

function notifyTooltipListeners(active: symbol | null) {
  tooltipListeners.forEach(fn => fn(active));
}

function showGlobalTooltip(id: symbol) {
  activeTooltipId = id;
  notifyTooltipListeners(id);
}

function hideGlobalTooltip(id: symbol) {
  if (pendingTooltipId === id) pendingTooltipId = null;
  if (activeTooltipId === id) {
    activeTooltipId = null;
    notifyTooltipListeners(null);
  }
}

const isReact19Plus = parseInt((React.version || '18').split('.')[0], 10) >= 19;

export const Tooltip: React.FC<TooltipProps> = ({
  content,
  shortcut,
  position = 'bottom',
  delay = 200,
  children,
  disabled = false
}) => {
  const idRef = useRef<symbol>(Symbol('tooltip'));
  const [isVisible, setIsVisible] = useState(false);
  const [triggerRect, setTriggerRect] = useState<TriggerRect | null>(null);
  const lastRectRef = useRef<TriggerRect | null>(null);
  if (triggerRect) lastRectRef.current = triggerRect;

  const lastContentRef = useRef(content);
  const lastShortcutRef = useRef(shortcut);
  if (content) {
    lastContentRef.current = content;
    lastShortcutRef.current = shortcut;
  }
  const activeContent = content || lastContentRef.current;
  const activeShortcut = content ? shortcut : lastShortcutRef.current;

  const { mounted, visible } = useAnimatedMount(
    isVisible && Boolean(triggerRect) && !disabled && Boolean(content),
    130
  );

  const triggerRef = useRef<HTMLElement | null>(null);
  const tooltipRef = useRef<HTMLDivElement | null>(null);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const [pos, setPos] = useState<{ left: number; top: number; place: TooltipPosition }>({
    left: -9999,
    top: -9999,
    place: position
  });

  const readRect = (): TriggerRect | null => {
    const el = triggerRef.current;
    if (!el || !el.isConnected) return null;
    const r = el.getBoundingClientRect();
    return {
      left: r.left,
      top: r.top,
      right: r.right,
      bottom: r.bottom,
      width: r.width,
      height: r.height
    };
  };

  useEffect(() => {
    const id = idRef.current;
    const onGlobalChange = (active: symbol | null) => {
      if (active !== id) {
        if (timerRef.current && pendingTooltipId !== id) {
          clearTimeout(timerRef.current);
          timerRef.current = null;
        }
        setIsVisible(false);
      }
    };
    tooltipListeners.add(onGlobalChange);
    return () => {
      tooltipListeners.delete(onGlobalChange);
      if (timerRef.current) clearTimeout(timerRef.current);
      hideGlobalTooltip(id);
    };
  }, []);

  useEffect(() => {
    if (disabled || !content) {
      if (timerRef.current) {
        clearTimeout(timerRef.current);
        timerRef.current = null;
      }
      setIsVisible(false);
      hideGlobalTooltip(idRef.current);
    }
  }, [disabled, content]);

  useEffect(() => {
    if (!isVisible) return;
    const dismiss = () => {
      if (timerRef.current) {
        clearTimeout(timerRef.current);
        timerRef.current = null;
      }
      setIsVisible(false);
      hideGlobalTooltip(idRef.current);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') dismiss();
    };
    document.addEventListener('scroll', dismiss, true);
    window.addEventListener('blur', dismiss);
    window.addEventListener('resize', dismiss);
    window.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('scroll', dismiss, true);
      window.removeEventListener('blur', dismiss);
      window.removeEventListener('resize', dismiss);
      window.removeEventListener('keydown', onKey);
    };
  }, [isVisible]);

  const handleMouseEnter = () => {
    if (disabled || !content) return;
    if (timerRef.current) clearTimeout(timerRef.current);
    pendingTooltipId = idRef.current;
    if (activeTooltipId && activeTooltipId !== idRef.current) {
      activeTooltipId = null;
      notifyTooltipListeners(null);
    }
    timerRef.current = setTimeout(() => {
      timerRef.current = null;
      if (pendingTooltipId !== idRef.current) return;
      const r = readRect();
      if (!r) return;
      setTriggerRect(r);
      setIsVisible(true);
      showGlobalTooltip(idRef.current);
    }, delay);
  };

  const handleMouseLeave = () => {
    if (timerRef.current) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    setIsVisible(false);
    hideGlobalTooltip(idRef.current);
  };

  const activeRect = triggerRect || lastRectRef.current;

  useLayoutEffect(() => {
    if (!mounted || !activeRect || !tooltipRef.current) return;
    const tipW = tooltipRef.current.offsetWidth;
    const tipH = tooltipRef.current.offsetHeight;
    if (!tipW || !tipH) return;

    const pad = 4;
    const gap = 6;
    const vw = document.documentElement.clientWidth || window.innerWidth;
    const vh = document.documentElement.clientHeight || window.innerHeight;

    let actualPlace: TooltipPosition = position;
    if (position === 'bottom' && activeRect.bottom + gap + tipH > vh - pad && activeRect.top - gap - tipH >= pad) {
      actualPlace = 'top';
    } else if (position === 'top' && activeRect.top - gap - tipH < pad && activeRect.bottom + gap + tipH <= vh - pad) {
      actualPlace = 'bottom';
    } else if (position === 'left' && activeRect.left - gap - tipW < pad && activeRect.right + gap + tipW <= vw - pad) {
      actualPlace = 'right';
    } else if (position === 'right' && activeRect.right + gap + tipW > vw - pad && activeRect.left - gap - tipW >= pad) {
      actualPlace = 'left';
    }

    let left = 0;
    let top = 0;
    if (actualPlace === 'bottom' || actualPlace === 'top') {
      left = activeRect.left + activeRect.width / 2 - tipW / 2;
      left = Math.max(pad, Math.min(left, vw - tipW - pad));
      top = actualPlace === 'top' ? activeRect.top - tipH - gap : activeRect.bottom + gap;
      top = Math.max(pad, Math.min(top, vh - tipH - pad));
    } else {
      left = actualPlace === 'left' ? activeRect.left - tipW - gap : activeRect.right + gap;
      left = Math.max(pad, Math.min(left, vw - tipW - pad));
      top = activeRect.top + activeRect.height / 2 - tipH / 2;
      top = Math.max(pad, Math.min(top, vh - tipH - pad));
    }

    setPos(prev =>
      Math.abs(prev.left - left) < 0.5 && Math.abs(prev.top - top) < 0.5 && prev.place === actualPlace
        ? prev
        : { left, top, place: actualPlace }
    );
  }, [
    mounted,
    position,
    activeContent,
    activeShortcut,
    activeRect?.left,
    activeRect?.top,
    activeRect?.right,
    activeRect?.bottom,
    activeRect?.width,
    activeRect?.height
  ]);

  const getTransform = (shown: boolean, place: TooltipPosition) => {
    if (shown) return 'translate(0px, 0px) scale(1)';
    switch (place) {
      case 'bottom': return 'translate(0px, -4px) scale(0.94)';
      case 'top':    return 'translate(0px, 4px) scale(0.94)';
      case 'left':   return 'translate(4px, 0px) scale(0.94)';
      case 'right':  return 'translate(-4px, 0px) scale(0.94)';
    }
  };

  const getTransformOrigin = (place: TooltipPosition) => {
    switch (place) {
      case 'bottom': return 'top center';
      case 'top':    return 'bottom center';
      case 'left':   return 'right center';
      case 'right':  return 'left center';
    }
  };

  const existingRef = isReact19Plus
    ? (children as any).props?.ref
    : (children as any).ref;

  const child = React.cloneElement(children as React.ReactElement<any>, {
    ref: (node: HTMLElement | null) => {
      triggerRef.current = node;
      if (typeof existingRef === 'function') existingRef(node);
      else if (existingRef && typeof existingRef === 'object') existingRef.current = node;
    },
    'aria-label': (children as any).props['aria-label'] ?? (children.type === 'button' && typeof (children as any).props.children !== 'string' ? content : undefined),
    onFocus: (e: React.FocusEvent) => {
      if ((e.target as HTMLElement).matches(':focus-visible')) handleMouseEnter();
      (children as any).props.onFocus?.(e);
    },
    onBlur: (e: React.FocusEvent) => {
      handleMouseLeave();
      (children as any).props.onBlur?.(e);
    },
    onMouseEnter: (e: React.MouseEvent) => {
      if (window.matchMedia('(hover: hover)').matches) handleMouseEnter();
      if ((children as any).props?.onMouseEnter) (children as any).props.onMouseEnter(e);
    },
    onMouseLeave: (e: React.MouseEvent) => {
      handleMouseLeave();
      if ((children as any).props?.onMouseLeave) (children as any).props.onMouseLeave(e);
    },
    onMouseDown: (e: React.MouseEvent) => {
      handleMouseLeave();
      if ((children as any).props?.onMouseDown) (children as any).props.onMouseDown(e);
    },
    onContextMenu: (e: React.MouseEvent) => {
      handleMouseLeave();
      if ((children as any).props?.onContextMenu) (children as any).props.onContextMenu(e);
    }
  });

  return (
    <>
      {child}
      {mounted && activeRect && activeContent && createPortal(
        <div
          ref={tooltipRef}
          role="tooltip"
          style={{
            position: 'fixed',
            top: pos.top,
            left: pos.left,
            transform: getTransform(visible, pos.place),
            transformOrigin: getTransformOrigin(pos.place),
            opacity: visible && pos.left > -9000 ? 1 : 0,
            zIndex: 100060,
            pointerEvents: 'none',
            background: 'var(--bg-popover)',
            backdropFilter: 'blur(12px)',
            WebkitBackdropFilter: 'blur(12px)',
            border: '1px solid var(--border-subtle)',
            boxShadow: '0 10px 26px var(--shadow-heavy), 0 0 0 1px var(--accent-green-dim)',
            borderRadius: 8,
            padding: '5px 9px',
            display: 'flex',
            alignItems: 'center',
            gap: 7,
            width: 'max-content',
            maxWidth: 'min(340px, calc(100vw - 16px))',
            transition: 'opacity 0.14s var(--ease-out), transform 0.18s var(--ease-spring)'
          }}
        >
          <span
            dir="auto"
            style={{
              fontSize: 11.5,
              fontWeight: 500,
              lineHeight: 1.45,
              color: 'var(--text-main)',
              overflowWrap: 'anywhere',
              wordBreak: 'break-word'
            }}
          >
            {activeContent}
          </span>
          {activeShortcut && (
            <span
              dir="ltr"
              style={{
                fontSize: 10,
                fontWeight: 600,
                color: 'var(--text-muted)',
                background: 'var(--bg-card)',
                border: '1px solid var(--border-subtle)',
                borderRadius: 5,
                padding: '1px 5px',
                fontFamily: "'JetBrains Mono', Consolas, monospace",
                flexShrink: 0
              }}
            >
              {activeShortcut}
            </span>
          )}
        </div>,
        document.body
      )}
    </>
  );
};
