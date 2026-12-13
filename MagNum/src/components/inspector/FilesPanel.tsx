import { useEffect, useState, useSyncExternalStore } from 'react';
import Editor from '@monaco-editor/react';
import { FilePlus, FolderPlus, Pencil, RotateCw, Save, Trash2, X } from 'lucide-react';
import type { AppSettings, FileNode } from '../../types';
import type { WorkspaceEditor } from '../../hooks/workspaceEditor';
import { translations, type Language } from '../../i18n/translations';
import { getFileLanguage } from '../../utils/language';
import { confirmDialog } from '../modals/AppDialog';

interface Props {
  editor: WorkspaceEditor;
  settings: AppSettings;
  tree: FileNode[];
  theme: 'dark' | 'light';
  lang: Language;
  busy: boolean;
}

function entries(tree: FileNode[]): FileNode[] {
  return tree.flatMap(node => [node, ...entries(node.children || [])]);
}

export function FilesPanel({ editor, settings, tree, theme, lang, busy }: Props) {
  const version = useSyncExternalStore(editor.subscribe, editor.snapshot);
  const t = translations[lang];
  const [query, setQuery] = useState('');
  const [plain, setPlain] = useState(true);
  const [auto, setAuto] = useState(() => localStorage.getItem('magnum_files_autosave') === '1');
  const [form, setForm] = useState<{ kind: 'file' | 'folder' | 'rename'; value: string; workspaceId: string }>();
  const file = editor.active;
  const owner = editor.workspaceId;
  const name = editor.selected;
  const locked = !file?.revision || file.loading || file.saving || busy;
  const dirty = editor.hasUnsaved(name);
  const canSave = !!file?.dirty && !locked && !file.conflict;
  const confirm = (message: string, title: string) => confirmDialog({ title, message, danger: true });
  const select = (filename: string) => { setForm(undefined); editor.open(filename); };
  useEffect(() => { setForm(undefined); }, [owner]);
  useEffect(() => {
    if (!auto || !canSave || !file) return;
    const timer = setTimeout(() => void editor.save(file), 900);
    return () => clearTimeout(timer);
  }, [auto, canSave, file, editor, version]);

  return <section className="workspace-editor" aria-label={t.editorPath} dir={lang === 'fa' ? 'rtl' : 'ltr'}
    onKeyDown={e => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
        e.preventDefault();
        if (canSave) void editor.save(file);
      }
    }}>
    <div className="file-tools">
      <button title={t.newFileBadge} disabled={busy} onClick={() => setForm({ kind: 'file', value: '', workspaceId: owner })}><FilePlus /></button>
      <button title={t.editorFolder} disabled={busy} onClick={() => setForm({ kind: 'folder', value: '', workspaceId: owner })}><FolderPlus /></button>
      <button title={t.editorRename} disabled={locked || dirty} onClick={() => setForm({ kind: 'rename', value: name, workspaceId: owner })}><Pencil /></button>
      <button title={t.editorDelete} disabled={locked || dirty} onClick={async () => {
        if (file && await confirm(t.editorConfirm, name) && editor.workspaceId === owner && editor.active === file && !file.dirty) {
          await editor.mutate('delete_workspace_item', name, { revision: file.revision });
        }
      }}><Trash2 /></button>
      <button title={t.editorReload} disabled={file?.saving} onClick={async () => {
        if (dirty && !await confirm(t.editorDiscard, name)) return;
        if (editor.workspaceId !== owner || file !== editor.active) return;
        if (file) void editor.read(name, true);
        void editor.mutate('refresh_files', '');
      }}><RotateCw /></button>
      <button disabled={!canSave} onClick={() => file && editor.save(file)}><Save />{t.editorSave}</button>
      <label><input type="checkbox" checked={auto} onChange={e => {
        setAuto(e.target.checked);
        localStorage.setItem('magnum_files_autosave', e.target.checked ? '1' : '0');
      }} /> {t.editorAuto}</label>
      <label><input type="checkbox" checked={plain} onChange={e => setPlain(e.target.checked)} /> {t.editorPlain}</label>
    </div>
    {form && <form className="file-tools" onSubmit={async e => {
      e.preventDefault();
      if (busy || !form.value.trim() || form.workspaceId !== editor.workspaceId) return;
      if (form.kind === 'rename') {
        if (dirty || locked) return;
        await editor.mutate('rename_workspace_item', name, { revision: file?.revision, newPath: form.value });
      } else await editor.mutate('create_workspace_item', form.value, { isDir: form.kind === 'folder' });
      if (!editor.error) setForm(current => current === form ? undefined : current);
    }}>
      <input autoFocus required aria-label={t.editorPath} placeholder={t.editorPath} dir="ltr"
        value={form.value} onChange={e => setForm({ ...form, value: e.target.value })} />
      <button type="submit" disabled={busy}>{t.editorApply}</button>
      <button type="button" onClick={() => setForm(undefined)}>{t.editorCancel}</button>
    </form>}
    {editor.error && <div role="alert">{editor.error}</div>}
    <div className="file-layout">
      <div className="file-list">
        <input type="search" placeholder={t.editorSearch} value={query} onChange={e => setQuery(e.target.value)} />
        {entries(tree).filter(n => n.relPath.toLowerCase().includes(query.toLowerCase())).map(n =>
          <button key={n.relPath} title={n.relPath} dir="ltr" aria-current={name === n.relPath} onClick={() => select(n.relPath)}>
            {n.relPath}{n.isDir && '/'}
          </button>)}
      </div>
      <div className="file-body">
        <div className="file-tabs" dir="ltr">
          {[...editor.buffers.values()].map(b => <div key={b.filename}>
            <button aria-current={b === file} onClick={() => select(b.filename)}>{b.dirty && '● '}{b.filename}</button>
            <button title={t.editorClose} disabled={b.saving} onClick={async () => {
              if (b.dirty && !await confirm(t.editorDiscard, b.filename)) return;
              if (editor.workspaceId === owner && editor.buffers.get(b.filename) === b) {
                setForm(undefined);
                editor.close(b.filename);
              }
            }}><X /></button>
          </div>)}
        </div>
        {file?.conflict && <div role="alert">{t.editorConflict}</div>}
        {file?.error && <div role="alert">{file.error}</div>}
        {!file ? <p>{t.clickFileToInspect}</p> : file.loading ? <p>…</p> :
          file.imageDataUrl ? <img src={file.imageDataUrl} alt={name} /> :
          file.isBinary ? <p>{t.editorBinary}</p> : file.isDir || !file.revision ? <p dir="ltr">{name}</p> :
          plain ? <textarea key={name} className="code-font" aria-label={name} dir="ltr" spellCheck={false}
            wrap={settings.codeWordWrap ? 'soft' : 'off'} style={{ fontSize: settings.codeFontSize }}
            value={file.text} onChange={e => editor.edit(file, e.target.value)} /> :
          <div dir="ltr" style={{ flex: 1, minHeight: 0 }}>
            <Editor key={name} path={owner + '/' + name} value={file.text} theme={theme === 'light' ? 'light' : 'vs-dark'}
              language={getFileLanguage(name)} onChange={value => editor.edit(file, value ?? '')}
              options={{ automaticLayout: true, minimap: { enabled: false }, fontSize: settings.codeFontSize,
                wordWrap: settings.codeWordWrap ? 'on' : 'off' }} />
          </div>}
      </div>
    </div>
  </section>;
}
