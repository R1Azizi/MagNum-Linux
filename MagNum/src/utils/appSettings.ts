import type { AppSettings } from '../types';

const SETTINGS_KEY = 'magnum_app_settings_v1';
export const DEFAULT_APP_SETTINGS: AppSettings = {
  newMessageBehavior: 'queue', systemNotifications: true, completionSound: true,
  showTips: true, startupRestore: 'default', toolDensity: 'compact',
  chatWidth: 'default', codeWordWrap: false, reduceTransparency: false,
  uiZoom: 100, codeFontSize: 12, submitWithCtrlEnter: false, readAccess: 'workspace'
};

function bounded(value: unknown, min: number, max: number, fallback: number) {
  return typeof value === 'number' && Number.isFinite(value)
    ? Math.max(min, Math.min(max, Math.round(value))) : fallback;
}

export function validateSettings(value: unknown): AppSettings {
  const s = (value && typeof value === 'object' ? value : {}) as Partial<AppSettings>;
  return {
    newMessageBehavior: s.newMessageBehavior === 'interrupt' ? 'interrupt' : 'queue',
    systemNotifications: s.systemNotifications !== false,
    completionSound: s.completionSound !== false,
    showTips: s.showTips !== false,
    startupRestore: s.startupRestore === 'clean' ? 'clean' : 'default',
    toolDensity: s.toolDensity === 'detailed' ? 'detailed' : 'compact',
    chatWidth: s.chatWidth === 'wide' || s.chatWidth === 'narrow' ? s.chatWidth : 'default',
    codeWordWrap: s.codeWordWrap === true,
    reduceTransparency: s.reduceTransparency === true,
    uiZoom: bounded(s.uiZoom, 80, 125, DEFAULT_APP_SETTINGS.uiZoom),
    codeFontSize: bounded(s.codeFontSize, 10, 20, DEFAULT_APP_SETTINGS.codeFontSize),
    submitWithCtrlEnter: s.submitWithCtrlEnter === true,
    readAccess: 'workspace'
  };
}

export function loadAppSettings(): AppSettings {
  try { return validateSettings(JSON.parse(localStorage.getItem(SETTINGS_KEY) || '{}')); }
  catch { return DEFAULT_APP_SETTINGS; }
}

export function saveAppSettings(settings: AppSettings) {
  try { localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings)); } catch {}
}

export function validPatterns(value: unknown): value is string[] {
  return Array.isArray(value) && value.every(item => typeof item === 'string' && item.length > 0);
}

export function savedPatterns(): string[] | undefined {
  try {
    const list = JSON.parse(localStorage.getItem('magnum_ignored_list') || 'null');
    if (validPatterns(list)) return list;
  } catch {}
}

export function applyAppearanceVars(s: AppSettings): void {
  const root = document.documentElement;
  const widthMap = { narrow: '640px', default: '780px', wide: '1040px' };
  root.style.setProperty('--chat-max-width', widthMap[s.chatWidth]);
  root.style.setProperty('--code-font-size', `${s.codeFontSize}px`);
  root.style.setProperty('--code-white-space', s.codeWordWrap ? 'pre-wrap' : 'pre');
  root.style.setProperty('--ui-scale', String(s.uiZoom / 100));
  root.style.zoom = `${s.uiZoom}%`;
  if (s.reduceTransparency) root.setAttribute('data-reduce-transparency', 'true');
  else root.removeAttribute('data-reduce-transparency');
}

export function playCompletionSound(): void {
  try {
    const Ctx = window.AudioContext || (window as any).webkitAudioContext;
    if (!Ctx) return;
    const ctx = new Ctx();
    const notes = [523.25, 659.25];
    notes.forEach((freq, i) => {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = 'sine';
      osc.frequency.value = freq;
      const start = ctx.currentTime + i * 0.11;
      gain.gain.setValueAtTime(0.001, start);
      gain.gain.exponentialRampToValueAtTime(0.07, start + 0.02);
      gain.gain.exponentialRampToValueAtTime(0.001, start + 0.22);
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start(start);
      osc.stop(start + 0.24);
    });
    setTimeout(() => ctx.close().catch(() => {}), 700);
  } catch {}
}
