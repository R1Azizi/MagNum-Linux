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

function InlineCode({ value }: { value: string }) {
  const path = React.useContext(FileResolverContext)(value);
  return <code dir="ltr" data-file-path={path} style={{
    unicodeBidi: 'isolate', background: 'var(--bg-card)', padding: '2px 6px', borderRadius: 4,
    fontSize: 12, color: 'var(--code-text)', fontFamily: 'var(--font-mono, "JetBrains Mono", monospace)'
  }}>{value}</code>;
}

export function formatInline(text: string): React.ReactNode {
  if (!text) return null;
  const tokens = text.split(/(`[^`]+`|\*\*[^*]+\*\*|\uE000)/g);
  return tokens.map((token, i) => {
    if (token === CARET_SENTINEL) return <span key={i} className="streaming-caret" />;
    if (token.startsWith('`') && token.endsWith('`')) return <InlineCode key={i} value={token.slice(1, -1)} />;
    if (token.startsWith('**') && token.endsWith('**')) {
      return <strong key={i} style={{ color: 'var(--text-main)', fontWeight: 700, unicodeBidi: 'isolate' }}>{token.slice(2, -2)}</strong>;
    }
    const parts = token.split(EMOJI_SPLIT_RE);
    if (parts.length === 1) return token;
    return parts.map((p, j) => {
      const kind = EMOJI_TO_ICON[p] as AgentIconKind | undefined;
      return kind
        ? <AgentIcon key={`${i}-${j}`} kind={kind} size={13} color="var(--accent-green)" style={{ margin: '0 3px' }} />
        : p;
    });
  });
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
