import React, { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Language, translations } from '../../i18n/translations';

type EditableControl = HTMLTextAreaElement | HTMLInputElement;

type MenuState =
 | {
 kind: 'input';
 x: number;
 y: number;
 el: EditableControl;
 start: number;
 end: number;
 readOnly: boolean;
 hasValue: boolean;
 }
 | { kind: 'file'; x: number; y: number; filePath: string }
 | {
 kind: 'table';
 x: number;
 y: number;
 tableEl: HTMLTableElement;
 markdownTable: string;
 messageId: string;
 }
 | { kind: 'link'; x: number; y: number; url: string }
 | { kind: 'message'; x: number; y: number; messageId: string; selectedText: string };

interface ContextMenuHostProps {
 lang?: Language;
 activeWorkspace: string;
 isNewChat: boolean;
 onOpenLink: (url: string, external: boolean) => void;
 onOpenFile: (relPath: string) => void;
 onRevealInExplorer?: (relPath: string) => void;
 getMessageText: (msgId: string) => string;
}

function isEditableTextControl(el: Element | null): el is EditableControl {
 if (!el) return false;
 if (el instanceof HTMLTextAreaElement) return !el.disabled;
 if (el instanceof HTMLInputElement) {
 const tp = (el.type || 'text').toLowerCase();
 return ['text', 'search', 'url', 'email', 'password', 'tel', 'number', ''].includes(tp) && !el.disabled;
 }
 return false;
}

export function selectAllChatMessages() {
 const container = document.querySelector('[data-chat-messages="1"]');
 if (!container) return;
 const blocks = container.querySelectorAll('.selectable-text');
 const sel = window.getSelection();
 if (!sel) return;
 const range = document.createRange();
 if (blocks.length > 0) {
 range.setStartBefore(blocks[0]);
 range.setEndAfter(blocks[blocks.length - 1]);
 } else {
 range.selectNodeContents(container);
 }
 sel.removeAllRanges();
 sel.addRange(range);
}

function setControlValueReact(el: EditableControl, nextValue: string, caretPos: number) {
 const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
 const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
 el.focus();
 if (setter) setter.call(el, nextValue);
 else el.value = nextValue;
 el.dispatchEvent(new Event('input', { bubbles: true }));
 requestAnimationFrame(() => {
 try {
 el.setSelectionRange(caretPos, caretPos);
 } catch {}
 });
}

function insertTextIntoControl(el: EditableControl, start: number, end: number, text: string) {
 const cur = el.value ?? '';
 const s = Math.max(0, Math.min(start, cur.length));
 const e = Math.max(s, Math.min(end, cur.length));
 let insert = text;
 if (el.maxLength > 0) {
 const remaining = el.maxLength - (cur.length - (e - s));
 if (remaining <= 0) return;
 if (insert.length > remaining) insert = insert.slice(0, remaining);
 }
 el.focus();
 try {
 el.setSelectionRange(s, e);
 const before = el.value;
 const ok = document.execCommand('insertText', false, insert);
 if (ok || el.value !== before) return;
 } catch {}
 const next = cur.slice(0, s) + insert + cur.slice(e);
 setControlValueReact(el, next, s + insert.length);
}

function cutFromControl(el: EditableControl, start: number, end: number) {
 const cur = el.value ?? '';
 const s = Math.max(0, Math.min(start, cur.length));
 const e = Math.max(s, Math.min(end, cur.length));
 if (e <= s) return;
 navigator.clipboard.writeText(cur.slice(s, e)).catch(() => {});
 if (el.readOnly) return;
 el.focus();
 try {
 el.setSelectionRange(s, e);
 const before = el.value;
 const ok = document.execCommand('delete', false);
 if (ok || el.value !== before) return;
 } catch {}
 const next = cur.slice(0, s) + cur.slice(e);
 setControlValueReact(el, next, s);
}

function copyFromControl(el: EditableControl, start: number, end: number) {
 const cur = el.value ?? '';
 const s = Math.max(0, Math.min(start, cur.length));
 const e = Math.max(s, Math.min(end, cur.length));
 if (e <= s) return;
 navigator.clipboard.writeText(cur.slice(s, e)).catch(() => {});
 el.focus();
 try { el.setSelectionRange(s, e); } catch {}
}

function dispatchImagePasteToControl(el: EditableControl, blob: Blob, mimeType: string) {
 const ext = (mimeType.split('/')[1] || 'png').replace(/[^a-z0-9]/gi, '') || 'png';
 const file = new File([blob], `pasted-image-${Date.now()}.${ext}`, { type: mimeType || 'image/png' });
 const dt = new DataTransfer();
 dt.items.add(file);
 el.focus();
 el.dispatchEvent(new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData: dt }));
}

async function pasteIntoControl(
 el: EditableControl,
 start: number,
 end: number
) {
 if (el.readOnly) return;

 let permState: PermissionState | 'unknown' = 'unknown';
 try {
 const p = await navigator.permissions.query({ name: 'clipboard-read' as PermissionName });
 permState = p.state;
 } catch {}

 if (permState === 'granted' && typeof navigator.clipboard?.read === 'function') {
 try {
 const items = await navigator.clipboard.read();
 for (const item of items) {
 const imgType = item.types.find((t) => t.startsWith('image/'));
 if (imgType) {
 const blob = await item.getType(imgType);
 dispatchImagePasteToControl(el, blob, imgType);
 return;
 }
 }
 for (const item of items) {
 if (item.types.includes('text/plain')) {
 const txt = await (await item.getType('text/plain')).text();
 if (txt) insertTextIntoControl(el, start, end, txt);
 return;
 }
 }
 } catch {}
 }

 try {
 const txt = await navigator.clipboard.readText();
 if (txt) insertTextIntoControl(el, start, end, txt);
 } catch {}
}

function joinWorkspacePath(workspace: string, relPath: string): string {
 const cleanRel = relPath.replace(/^[/\\]+/, '');
 if (!workspace) return cleanRel;
 if (/^[a-zA-Z]:[/\\]/.test(relPath) || relPath.startsWith('\\\\')) return relPath;
 const sep = workspace.includes('\\') ? '\\' : '/';
 const base = workspace.replace(/[/\\]+$/, '');
 return base + sep + cleanRel.replace(/[/\\]/g, sep);
}

async function copyTableToClipboard(tableEl: HTMLTableElement) {
 const trs = Array.from(tableEl.querySelectorAll('tr'));
 const rows = trs.map((tr) =>
 Array.from(tr.querySelectorAll('th, td')).map((cell) =>
 (cell.textContent || '').replace(/\s+/g, ' ').trim()
 )
 );
 const tsv = rows.map((r) => r.join('\t')).join('\n');

 const esc = (s: string) =>
 s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
 const htmlRows = trs
 .map((tr) => {
 const cells = Array.from(tr.querySelectorAll('th, td'))
 .map((c) => {
 const tag = c.tagName.toLowerCase() === 'th' ? 'th' : 'td';
 const safe = esc((c.textContent || '').replace(/\s+/g, ' ').trim());
 return '<' + tag + '>' + safe + '</' + tag + '>';
 })
 .join('');
 return '<tr>' + cells + '</tr>';
 })
 .join('');
 const html = '<table>' + htmlRows + '</table>';

 try {
 await navigator.clipboard.write([
 new ClipboardItem({
 'text/plain': new Blob([tsv], { type: 'text/plain' }),
 'text/html': new Blob([html], { type: 'text/html' })
 })
 ]);
 } catch {
 await navigator.clipboard.writeText(tsv).catch(() => {});
 }
}

export const ContextMenuHost: React.FC<ContextMenuHostProps> = ({
 lang = 'en',
 activeWorkspace,
 isNewChat,
 onOpenLink,
 onOpenFile,
 onRevealInExplorer,
 getMessageText,
}) => {
 const [menu, setMenu] = useState<MenuState | null>(null);
 const [pos, setPos] = useState<{ left: number; top: number }>({ left: 0, top: 0 });
 const menuRef = useRef<HTMLDivElement>(null);
 const opener = useRef<HTMLElement | null>(null);
 const t = translations[lang];
 const isFa = lang === 'fa';

 useEffect(() => {
 const onContextMenu = (e: MouseEvent) => {
 if (e.defaultPrevented) return;
 const target = e.target as HTMLElement | null;
 if (!target || target.closest('.monaco-editor, [inert], [role=dialog]')) return;

 if (isEditableTextControl(target)) {
 e.preventDefault();
 const start = target.selectionStart ?? 0;
 const end = target.selectionEnd ?? 0;
 setPos({ left: e.clientX, top: e.clientY });
 setMenu({
 kind: 'input',
 x: e.clientX,
 y: e.clientY,
 el: target,
 start,
 end,
 readOnly: target.readOnly,
 hasValue: (target.value ?? '').length > 0
 });
 return;
 }

 if (isNewChat) {
 setMenu(null);
 return;
 }

 const msgEl = target.closest('[data-message-id]') as HTMLElement | null;
 if (!msgEl) {
 setMenu(null);
 return;
 }

 e.preventDefault();
 const messageId = msgEl.getAttribute('data-message-id') || '';

 const url = target.closest('[data-link-url]')?.getAttribute('data-link-url');
 if (url) {
 setPos({ left: e.clientX, top: e.clientY });
 setMenu({ kind: 'link', x: e.clientX, y: e.clientY, url });
 return;
 }
 const fileEl = target.closest('[data-file-path]') as HTMLElement | null;
 if (fileEl) {
 const filePath = fileEl.getAttribute('data-file-path') || '';
 if (filePath) {
 setPos({ left: e.clientX, top: e.clientY });
 setMenu({ kind: 'file', x: e.clientX, y: e.clientY, filePath });
 return;
 }
 }

 const tableEl = target.closest('table[data-markdown-table]') as HTMLTableElement | null;
 if (tableEl) {
 const markdownTable = tableEl.getAttribute('data-markdown-table') || '';
 setPos({ left: e.clientX, top: e.clientY });
 setMenu({ kind: 'table', x: e.clientX, y: e.clientY, tableEl, markdownTable, messageId });
 return;
 }

 const sel = window.getSelection();
 const selectedText = sel && !sel.isCollapsed ? sel.toString() : '';
 setPos({ left: e.clientX, top: e.clientY });
 setMenu({ kind: 'message', x: e.clientX, y: e.clientY, messageId, selectedText });
 };

 window.addEventListener('contextmenu', onContextMenu);
 return () => window.removeEventListener('contextmenu', onContextMenu);
 }, [isNewChat]);

 useLayoutEffect(() => {
 if (!menu || !menuRef.current) return;
 const rect = menuRef.current.getBoundingClientRect();
 const pad = 8;
 opener.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
 menuRef.current.querySelector<HTMLButtonElement>('button:not(:disabled)')?.focus({ preventScroll: true });
 const vw = window.innerWidth;
 const vh = window.innerHeight;
 let left = menu.x;
 let top = menu.y;
 if (left + rect.width > vw - pad) left = Math.max(pad, menu.x - rect.width);
 if (top + rect.height > vh - pad) top = Math.max(pad, menu.y - rect.height);
 setPos({ left, top });
 }, [menu]);

 useEffect(() => {
 if (!menu) return;
 const close = () => setMenu(null);
 const onMouseDown = (e: MouseEvent) => {
 if (menuRef.current && menuRef.current.contains(e.target as Node)) return;
 close();
 };
 const onKeyDown = (e: KeyboardEvent) => {
 if (e.key === 'Escape') {
 e.preventDefault();
 close();
 opener.current?.focus({ preventScroll: true });
 } else if (['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(e.key)) {
 const buttons = Array.from(menuRef.current?.querySelectorAll<HTMLButtonElement>('button:not(:disabled)') || []);
 if (!buttons.length) return;
 e.preventDefault();
 const index = buttons.findIndex(button => button === document.activeElement);
 const next = e.key === 'Home' ? 0 : e.key === 'End' ? buttons.length - 1
 : (index + (e.key === 'ArrowDown' ? 1 : -1) + buttons.length) % buttons.length;
 buttons[next].focus();
 }
 };
 document.addEventListener('mousedown', onMouseDown, true);
 document.addEventListener('scroll', close, true);
 window.addEventListener('keydown', onKeyDown);
 window.addEventListener('blur', close);
 window.addEventListener('resize', close);
 return () => {
 document.removeEventListener('mousedown', onMouseDown, true);
 document.removeEventListener('scroll', close, true);
 window.removeEventListener('keydown', onKeyDown);
 window.removeEventListener('blur', close);
 window.removeEventListener('resize', close);
 };
 }, [menu]);

 if (!menu) return null;

 const closeAndRun = (fn: () => void) => {
 setMenu(null);
 opener.current?.focus({ preventScroll: true });
 fn();
 };

 return createPortal(
 <div
 ref={menuRef}
 role="group"
 aria-label={isFa ? 'عملیات متن' : 'Context actions'}
 dir={isFa ? 'rtl' : 'ltr'}
 className="mg-ctx-menu"
 style={{ left: pos.left, top: pos.top }}
 onMouseDown={(e) => {
 e.preventDefault();
 e.stopPropagation();
 }}
 onContextMenu={(e) => e.preventDefault()}
 >
 {menu.kind === 'input' && (
 <>
 <button
 type="button"
 className="mg-ctx-item"
 disabled={menu.readOnly || menu.end <= menu.start}
 onClick={() => closeAndRun(() => cutFromControl(menu.el, menu.start, menu.end))}
 >
 <span>{t.ctxCut}</span>
 </button>
 <button
 type="button"
 className="mg-ctx-item"
 disabled={menu.end <= menu.start}
 onClick={() => closeAndRun(() => copyFromControl(menu.el, menu.start, menu.end))}
 >
 <span>{t.ctxCopy}</span>
 </button>
 <button
 type="button"
 className="mg-ctx-item"
 disabled={menu.readOnly}
 onClick={() => closeAndRun(() => { pasteIntoControl(menu.el, menu.start, menu.end); })}
 >
 <span>{t.ctxPaste}</span>
 </button>
 <div className="mg-ctx-divider" />
 <button
 type="button"
 className="mg-ctx-item"
 onClick={() => closeAndRun(() => {
 menu.el.focus();
 try { menu.el.setSelectionRange(0, (menu.el.value ?? '').length); } catch {}
 })}
 >
 <span>{t.ctxSelectAll}</span>
 </button>
 </>
 )}

 {menu.kind === 'link' && <>
 {onRevealInExplorer && <button className="mg-ctx-item" onClick={() => closeAndRun(() => onOpenLink(menu.url, false))}>{t.linkInternal}</button>}
 <button className="mg-ctx-item" onClick={() => closeAndRun(() => onOpenLink(menu.url, true))}>{t.linkExternal}</button>
 <button className="mg-ctx-item" onClick={() => closeAndRun(() => navigator.clipboard.writeText(menu.url).catch(() => {}))}>{t.ctxCopyLink}</button>
 </>}
 {menu.kind === 'file' && (
 <>
 <button type="button" className="mg-ctx-item" onClick={() => closeAndRun(() => onOpenFile(menu.filePath))}>
 <span>{t.ctxOpenFile}</span>
 </button>
 {onRevealInExplorer && (
 <button type="button" className="mg-ctx-item" onClick={() => closeAndRun(() => onRevealInExplorer(menu.filePath))}>
 <span>{t.ctxRevealInExplorer}</span>
 </button>
 )}
 <button
 type="button"
 className="mg-ctx-item"
 onClick={() => closeAndRun(() => {
 const full = joinWorkspacePath(activeWorkspace, menu.filePath);
 navigator.clipboard.writeText(full).catch(() => {});
 })}
 >
 <span>{t.ctxCopyPath}</span>
 </button>
 </>
 )}

 {menu.kind === 'table' && (
 <>
 <button type="button" className="mg-ctx-item" onClick={() => closeAndRun(() => { copyTableToClipboard(menu.tableEl); })}>
 <span>{t.ctxCopyTable}</span>
 </button>
 <button
 type="button"
 className="mg-ctx-item"
 onClick={() => closeAndRun(() => { navigator.clipboard.writeText(menu.markdownTable).catch(() => {}); })}
 >
 <span>{t.ctxCopyAsMarkdown}</span>
 </button>
 <button
 type="button"
 className="mg-ctx-item"
 onClick={() => closeAndRun(() => {
 const text = getMessageText(menu.messageId);
 if (text) navigator.clipboard.writeText(text).catch(() => {});
 })}
 >
 <span>{t.ctxCopyMessage}</span>
 </button>
 </>
 )}

 {menu.kind === 'message' && (
 <>
 {menu.selectedText.trim().length > 0 ? (
 <>
 <button
 type="button"
 className="mg-ctx-item"
 onClick={() => closeAndRun(() => { navigator.clipboard.writeText(menu.selectedText).catch(() => {}); })}
 >
 <span>{t.ctxCopy}</span>
 <span className="shortcut-text" dir="ltr">Ctrl+C</span>
 </button>
 <button
 type="button"
 className="mg-ctx-item"
 onClick={() => closeAndRun(() => {
 const text = getMessageText(menu.messageId);
 if (text) navigator.clipboard.writeText(text).catch(() => {});
 })}
 >
 <span>{t.ctxCopyMessage}</span>
 </button>
 </>
 ) : (
 <button
 type="button"
 className="mg-ctx-item"
 onClick={() => closeAndRun(() => {
 const text = getMessageText(menu.messageId);
 if (text) navigator.clipboard.writeText(text).catch(() => {});
 })}
 >
 <span>{t.ctxCopyMessage}</span>
 <span className="shortcut-text" dir="ltr">Ctrl+C</span>
 </button>
 )}
 <button type="button" className="mg-ctx-item" onClick={() => closeAndRun(() => selectAllChatMessages())}>
 <span>{t.ctxSelectAll}</span>
 <span className="shortcut-text" dir="ltr">Ctrl+A</span>
 </button>
 </>
 )}
 </div>,
 document.body
 );
};
