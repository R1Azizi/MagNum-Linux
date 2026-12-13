import { showLinkPreview, hideLinkPreview } from '../components/shared/LinkPreview';
import { isAndroid } from './platform';
import React from 'react';
import type { FileNode } from '../types';
import { AgentIcon, EMOJI_TO_ICON, AgentIconKind } from './agentIcons';

const CARET_SENTINEL = '\uE000';

// Strong RTL letters (Arabic/Persian/Hebrew blocks, presentation forms) and Latin letters.
const RTL_LETTER_RE = /[\u0590-\u08FF\uFB1D-\uFDFF\uFE70-\uFEFF]/;
const LTR_LETTER_RE = /[A-Za-z\u00C0-\u024F]/;

// A block that contains any Persian/Arabic text is laid out RTL, even if Latin terms
// outnumber the Persian words ("پشته فناوری: Tauri v2 + Vite."). Latin runs inside are
// still displayed LTR by the bidi algorithm. Blocks without RTL letters are LTR.
// Returns undefined when the text has no letters.
export function textDir(text: string): 'rtl' | 'ltr' | undefined {
  const plain = text.replace(/`[^`]*`/g, ' ');
  if (RTL_LETTER_RE.test(plain)) return 'rtl';
  return LTR_LETTER_RE.test(plain) ? 'ltr' : undefined;
}

// Built from the icon map so no empty alternative can slip in: an empty alternative makes
// split() cut between every character, which breaks Arabic/Persian letter joining in WebKit.
const EMOJI_SPLIT_RE = new RegExp(
  '(' + Object.keys(EMOJI_TO_ICON).sort((a, b) => b.length - a.length).join('|') + ')',
  'g'
);

export const FileResolverContext = React.createContext<(token: string) => string | undefined>(() => undefined);

export function buildFileResolver(tree: FileNode[]) {
  const paths = new Set<string>();
  const byName = new Map<string, string | undefined>();
  const visit = (nodes: FileNode[]) => {
    for (const node of nodes) {
      if (node.isDir) {
        visit(node.children || []);
      } else {
        const path = node.relPath.replace(/\\/g, '/');
        paths.add(path);
        byName.set(node.name, byName.has(node.name) ? undefined : path);
      }
    }
  };
  visit(tree);
  return (token: string) => {
    const path = token.trim().replace(/\\/g, '/').replace(/^\.\//, '')
      .replace(/(?::\d+(?::\d+)?|#L\d+(?:-L?\d+)?)$/, '');
    return paths.has(path) ? path : byName.get(path);
  };
}

function formatDisplayUrl(rawUrl: string, maxLen = 56): string {
  if (rawUrl.length <= maxLen) return rawUrl;
  try {
    const u = new URL(rawUrl);
    const full = u.origin + u.pathname + u.search + u.hash;
    if (full.length <= maxLen) return full;
    const minKeep = Math.min(full.length, Math.max(maxLen - 1, u.origin.length + 12));
    return full.slice(0, minKeep) + '…';
  } catch {
    return rawUrl.slice(0, maxLen - 1) + '…';
  }
}

function isSafeHttpUrl(raw: string): boolean {
  try {
    const u = new URL(raw);
    return (u.protocol === 'http:' || u.protocol === 'https:') && Boolean(u.host) && !u.username && !u.password;
  } catch {
    return false;
  }
}

function splitTrailingPunct(raw: string): string {
  let url = raw;
  while (url.length > 0) {
    const last = url[url.length - 1];
    if ('.,;:!?\'"'.includes(last)) {
      url = url.slice(0, -1);
      continue;
    }
    if (last === ')') {
      const opens = (url.match(/\(/g) || []).length;
      const closes = (url.match(/\)/g) || []).length;
      if (closes > opens) {
        url = url.slice(0, -1);
        continue;
      }
    }
    if (last === ']') {
      const opens = (url.match(/\[/g) || []).length;
      const closes = (url.match(/\]/g) || []).length;
      if (closes > opens) {
        url = url.slice(0, -1);
        continue;
      }
    }
    break;
  }
  return url;
}

function matchMarkdownLink(text: string, startIdx: number): { label: string; url: string; endIdx: number } | null {
  if (text[startIdx] !== '[') return null;
  let bracketDepth = 1;
  let i = startIdx + 1;
  while (i < text.length) {
    const ch = text[i];
    if (ch === '\n' || ch === '\r') return null;
    if (ch === '\\' && i + 1 < text.length) { i += 2; continue; }
    if (ch === '[') bracketDepth++;
    else if (ch === ']') {
      bracketDepth--;
      if (bracketDepth === 0) break;
    }
    i++;
  }
  if (bracketDepth !== 0 || text[i + 1] !== '(') return null;
  const label = text.slice(startIdx + 1, i);
  if (!label) return null;

  let j = i + 2;
  while (j < text.length && (text[j] === ' ' || text[j] === '\t')) j++;
  if (j >= text.length) return null;

  let url = '';
  let endIdx = -1;

  if (text[j] === '<') {
    const closeAngle = text.indexOf('>', j + 1);
    if (closeAngle === -1 || text.slice(j + 1, closeAngle).includes('\n')) return null;
    url = text.slice(j + 1, closeAngle).trim();
    let k = closeAngle + 1;
    while (k < text.length && (text[k] === ' ' || text[k] === '\t')) k++;
    if (text[k] !== ')') return null;
    endIdx = k + 1;
  } else {
    let parenDepth = 1;
    const urlStart = j;
    while (j < text.length) {
      const ch = text[j];
      if (ch === '\n' || ch === '\r' || ch === ' ' || ch === '\t') break;
      if (ch === '(') parenDepth++;
      else if (ch === ')') {
        parenDepth--;
        if (parenDepth === 0) {
          url = text.slice(urlStart, j);
          endIdx = j + 1;
          break;
        }
      }
      j++;
    }
    if (endIdx === -1) {
      url = text.slice(urlStart, j);
      let k = j;
      while (k < text.length && text[k] !== ')' && text[k] !== '\n' && text[k] !== '\r') k++;
      if (text[k] !== ')') return null;
      endIdx = k + 1;
    }
  }

  if (!isSafeHttpUrl(url)) return null;
  return { label, url, endIdx };
}

function matchBareUrl(text: string, startIdx: number): { url: string; endIdx: number } | null {
  const m = text.slice(startIdx).match(/^https?:\/\/[A-Za-z0-9\-._~:/?#[\]@!$&'()*+,;=%]+/i);
  if (!m) return null;
  const url = splitTrailingPunct(m[0]);
  if (!isSafeHttpUrl(url)) return null;
  return { url, endIdx: startIdx + url.length };
}

export const LinkOpenerContext = React.createContext<{
  link: (url: string, external: boolean) => void; file: (name: string) => void;
} | null>(null);

function LinkToken({ href, label }: { href: string; label?: string }) {
  const ops = React.useContext(LinkOpenerContext);
  return <a className="mg-md-link" href={href} data-link-url={href} dir={label ? 'auto' : 'ltr'}
    onMouseEnter={e => { if (!isAndroid) showLinkPreview(href, e.currentTarget); }}
    onMouseLeave={() => hideLinkPreview()}
    onClick={e => {
      e.preventDefault();
      hideLinkPreview(true);
      ops?.link(href, e.ctrlKey || e.metaKey);
    }}
    onAuxClick={e => {
      if (e.button === 1) { e.preventDefault(); ops?.link(href, true); }
    }}>{label || formatDisplayUrl(href)}</a>;
}

function InlineCode({ value, label }: { value: string; label?: string }) {
  const path = React.useContext(FileResolverContext)(value);
  const ops = React.useContext(LinkOpenerContext);
  if (path) return <button type="button" className="mg-md-link code-font" dir="ltr"
    data-file-path={path} onClick={() => ops?.file(path)}>{label || value}</button>;
  if (label) return <>{label}</>;
  return <code dir="ltr" className="code-font" style={{ unicodeBidi: 'isolate', background: 'var(--bg-card)',
    padding: '2px 6px', borderRadius: 4, fontSize: 'var(--code-font-size)', color: 'var(--code-text)' }}>{value}</code>;
}

function plain(text: string) {
  return text.split(EMOJI_SPLIT_RE).map((part, i) => {
    const kind = EMOJI_TO_ICON[part] as AgentIconKind | undefined;
    return kind ? <AgentIcon key={i} kind={kind} size={13} color="var(--accent-green)" /> : part;
  });
}

export function formatInline(text: string): React.ReactNode {
  const tokens: React.ReactNode[] = [];
  const start = /(`+)|\*\*([^*]+)\*\*|\[|https?:\/\/|<https?:\/\/|\uE000/gi;
  let offset = 0;
  let m: RegExpExecArray | null;
  while ((m = start.exec(text))) {
    const i = m.index;
    let end = start.lastIndex;
    let node: React.ReactNode;
    if (m[1]) {
      const close = text.indexOf(m[1], end);
      if (close < 0) continue;
      const code = text.slice(end, close);
      node = <InlineCode value={code} />;
      end = close + m[1].length;
    } else if (m[2]) node = <strong>{m[2]}</strong>;
    else if (m[0] === CARET_SENTINEL) node = <span className="streaming-caret" />;
    else if (m[0] === '[') {
      const link = matchMarkdownLink(text, i);
      if (link) {
        node = <LinkToken href={link.url} label={link.label} />;
        end = link.endIdx;
      } else {
        const file = text.slice(i).match(/^\[([^\]]+)\]\(([^():]+(?::\d+(?::\d+)?)?)\)/);
        if (!file) continue;
        node = <InlineCode value={file[2]} label={file[1]} />;
        end = i + file[0].length;
      }
    } else {
      const angle = text[i] === '<';
      const link = matchBareUrl(text, i + Number(angle));
      if (!link || (angle && text[link.endIdx] !== '>')) continue;
      node = <LinkToken href={link.url} />;
      end = link.endIdx + Number(angle);
    }
    tokens.push(<React.Fragment key={i}>{plain(text.slice(offset, i))}{node}</React.Fragment>);
    offset = start.lastIndex = end;
  }
  return <>{tokens}{plain(text.slice(offset))}</>;
}

function renderMarkdownTable(tableLines: string[], key: number | string) {
  const cleanRows = tableLines
    .map(line => line.trim())
    .filter(line => line.startsWith('|') && line.endsWith('|'))
    .map(line => line.slice(1, -1).split('|').map(cell => cell.trim()));

  if (cleanRows.length < 2) return null;

  const headers = cleanRows[0];
  const dataRows = cleanRows.slice(2);

  return (
    <div key={key} dir={textDir(tableLines.join(' '))} style={{ margin: '14px 0', overflowX: 'auto' }}>
      <table data-markdown-table={tableLines.join('\n')} style={{
        width: '100%',
        borderCollapse: 'collapse',
        background: 'var(--bg-table)',
        border: '1px solid var(--border-subtle)',
        borderRadius: '8px',
        fontSize: '12.5px',
        overflow: 'hidden'
      }}>
        <thead>
          <tr style={{ background: 'var(--bg-table-head)', borderBottom: '1px solid var(--border-subtle)' }}>
            {headers.map((h, hIdx) => (
              <th key={hIdx} style={{ padding: '8px 12px', textAlign: 'inherit', fontWeight: 700, color: 'var(--text-main)' }}>
                {formatInline(h)}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {dataRows.map((row, rIdx) => (
            <tr key={rIdx} style={{ borderBottom: rIdx < dataRows.length - 1 ? '1px solid var(--border-subtle)' : 'none' }}>
              {row.map((cell, cIdx) => (
                <td key={cIdx} style={{ padding: '8px 12px', color: 'var(--text-muted)', lineHeight: '1.6' }}>
                  {formatInline(cell)}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export function MarkdownRenderer({ content }: { content: string }) {
  if (!content) return null;
  const parts: { prose?: string; lang?: string; code?: string }[] = [];
  const fences = /(?:^|\n)[ \t]*(`{3,})([\w+-]*)[ \t]*\r?\n([\s\S]*?)\r?\n[ \t]*\1(?=[ \t]*(?:\r?\n|$))/g;
  let offset = 0;
  for (const match of content.matchAll(fences)) {
    const index = match.index ?? 0;
    if (index > offset) parts.push({ prose: content.slice(offset, index) });
    parts.push({ lang: match[2], code: match[3] });
    offset = index + match[0].length;
  }
  if (offset < content.length) parts.push({ prose: content.slice(offset) });
  const rootDir = textDir(content);
  const isRtl = rootDir === 'rtl';

  return (
    <div
      dir={rootDir ?? 'auto'}
      style={{
        // Persian needs more leading and a face with proper Persian metrics.
        lineHeight: isRtl ? '1.95' : '1.75',
        fontSize: '13px',
        color: 'var(--text-main)',
        fontFamily: isRtl ? "'Vazirmatn', 'Plus Jakarta Sans', sans-serif" : undefined,
        textAlign: 'start',
        // Only break inside a word when it would otherwise overflow. word-break/anywhere make
        // WebKitGTK split Arabic-script words and drop their joining.
        overflowWrap: 'break-word',
        minWidth: 0,
      }}
    >
      {parts.map((part, idx) => {
        if (part.code !== undefined) {
           const { lang, code: codeBody } = part;
           const codeLines = codeBody.split('\n');
           const MAX_DISPLAY_LINES = 200;
           const displayCode = codeLines.length > MAX_DISPLAY_LINES
             ? codeLines.slice(0, MAX_DISPLAY_LINES).join('\n') + `\n\n... (${codeLines.length - MAX_DISPLAY_LINES} more lines hidden)`
             : codeBody;
          return (
            <div 
              key={idx} 
              dir="ltr"
              style={{ 
                margin: '12px 0', 
                borderRadius: '8px', 
                overflow: 'hidden', 
                border: '1px solid var(--border-subtle)', 
                background: 'var(--bg-code)' 
              }}
            >
              {lang && (
                <div style={{ padding: '4px 10px', background: 'rgba(255, 255, 255, 0.04)', fontSize: '11px', color: 'var(--text-dim)', borderBottom: '1px solid var(--border-subtle)' }}>
                  <span>{lang}</span>
                </div>
              )}
               <pre style={{ margin: 0, padding: '10px 12px', fontSize: 'var(--code-font-size, 12px)', whiteSpace: 'var(--code-white-space, pre)', overflowWrap: 'anywhere', overflowX: 'auto', color: 'var(--code-text)', fontFamily: 'var(--font-mono, "JetBrains Mono", monospace)' }}>
                 {displayCode}
               </pre>
            </div>
          );
        }

        const paragraphs = (part.prose || '').split('\n\n');
        return paragraphs.map((para, pIdx) => {
          const lines = para.split('\n');

          const isTable = lines.length >= 2 && lines[0].trim().startsWith('|') && lines[1].trim().includes('---');
          if (isTable) {
            return renderMarkdownTable(lines, `${idx}-${pIdx}`);
          }

          return (
            <div key={`${idx}-${pIdx}`} style={{ marginBottom: pIdx < paragraphs.length - 1 ? '12px' : '0' }}>
              {lines.map((line, lIdx) => {
                const trimmed = line.trim();
                if (trimmed.startsWith('### ')) {
                  return <h4 key={lIdx} dir={textDir(trimmed)} style={{ fontSize: '14px', fontWeight: 700, margin: '14px 0 6px', color: 'var(--text-main)' }}>{formatInline(trimmed.slice(4))}</h4>;
                }
                if (trimmed.startsWith('## ')) {
                  return <h3 key={lIdx} dir={textDir(trimmed)} style={{ fontSize: '15px', fontWeight: 700, margin: '16px 0 8px', color: 'var(--text-main)' }}>{formatInline(trimmed.slice(3))}</h3>;
                }
                if (trimmed.startsWith('# ')) {
                  return <h2 key={lIdx} dir={textDir(trimmed)} style={{ fontSize: '17px', fontWeight: 800, margin: '18px 0 8px', color: 'var(--text-main)' }}>{formatInline(trimmed.slice(2))}</h2>;
                }
                if (trimmed.startsWith('- ') || trimmed.startsWith('* ')) {
                  const itemText = trimmed.slice(2);
                  const itemDir = textDir(itemText);
                  // Bullet sits on the start side of its own item, so it follows the item's direction.
                  return (
                    <div key={lIdx} dir={itemDir} style={{ display: 'flex', gap: '8px', margin: '4px 0', alignItems: 'flex-start' }}>
                      <span aria-hidden="true" style={{ color: 'var(--accent-green)', lineHeight: 'inherit', flex: 'none' }}>•</span>
                      <span style={{ flex: 1, minWidth: 0 }}>{formatInline(itemText)}</span>
                    </div>
                  );
                }
                return <div key={lIdx} dir={textDir(line)}>{formatInline(line)}</div>;
              })}
            </div>
          );
        });
      })}
    </div>
  );
}
