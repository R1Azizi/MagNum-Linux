import type { EditorAction, EditorReply, FileContentMeta } from '../types';

export type BufferState = FileContentMeta & {
  filename: string;
  text: string;
  dirty: boolean;
  loading?: boolean;
  saving?: boolean;
  conflict?: boolean;
};

type Pending = { action: EditorAction; filename: string; settle: (reply?: EditorReply) => void };
type Sender = (packet: string) => void;

// One controller per hook, independent of drawer mounting and React render timing.
export class WorkspaceEditor {
  private send?: Sender;
  private pending = new Map<string, Pending>();
  private drafts = new Map<string, Map<string, BufferState>>();
  private listeners = new Set<() => void>();
  private version = 0;
  private sequence = 0;
  private path = '';
  workspaceId = '';
  buffers = new Map<string, BufferState>();
  selected = '';
  error = '';
  get active() { return this.buffers.get(this.selected); }
  hasUnsaved(name: string) {
    return [...this.buffers.values()].some(buffer =>
      (buffer.filename === name || buffer.filename.startsWith(name + '/')) && (buffer.dirty || buffer.saving));
  }
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };
  snapshot = () => this.version;
  private publish() {
    this.version++;
    this.listeners.forEach(fn => fn());
  }

  connect(send?: Sender) {
    this.workspace('', '');
    this.send = send;
  }

  workspace(path: string, id: string) {
    if (path === this.path && id === this.workspaceId) return;
    for (const request of this.pending.values()) request.settle();
    if (this.path && this.workspaceId) {
      const dirty = new Map<string, BufferState>();
      for (const [name, buffer] of this.buffers) {
        if (buffer.dirty) dirty.set(name, { ...buffer, saving: false, loading: false, conflict: true });
      }
      if (dirty.size) this.drafts.set(this.path, dirty);
      else this.drafts.delete(this.path);
    }
    this.path = path;
    this.workspaceId = id;
    this.buffers = id ? this.drafts.get(path) ?? new Map() : new Map();
    if (id) this.drafts.delete(path);
    this.selected = this.buffers.keys().next().value ?? '';
    this.error = '';
    this.publish();
  }

  private request(action: EditorAction, filename: string, fields = {}): Promise<EditorReply | undefined> {
    const send = this.send;
    if (!send || !this.workspaceId) return Promise.resolve(undefined);
    const requestId = 'editor-' + (++this.sequence);
    return new Promise(resolve => {
      const settle = (reply?: EditorReply) => {
        clearTimeout(timer);
        this.pending.delete(requestId);
        resolve(reply);
      };
      const timer = setTimeout(() => settle(), 15000);
      this.pending.set(requestId, { action, filename, settle });
      try { send(JSON.stringify({ action, filename, requestId, workspaceId: this.workspaceId, ...fields })); }
      catch { settle(); }
    });
  }

  receive(reply: EditorReply) {
    if (!this.workspaceId || reply.workspaceId !== this.workspaceId) return;
    if (reply.event === 'file_changed') {
      for (const [name, buffer] of this.buffers) {
        if (name !== reply.filename && !name.startsWith(reply.filename + '/')) continue;
        if (buffer.dirty || buffer.saving) {
          buffer.conflict = true;
        } else if (reply.action === 'delete_workspace_item' || reply.action === 'rename_workspace_item') {
          this.close(name);
        } else void this.read(name);
      }
      this.publish();
      return;
    }
    const pending = this.pending.get(reply.requestId);
    if (pending && pending.filename === reply.filename && pending.action === reply.action) pending.settle(reply);
  }

  open(name: string) {
    this.selected = name;
    this.error = '';
    if (!this.buffers.has(name)) void this.read(name);
    this.publish();
  }

  close(name: string) {
    this.buffers.delete(name);
    if (name === this.selected) this.selected = this.buffers.keys().next().value ?? '';
    this.publish();
  }

  async read(name: string, discard = false) {
    const previous = this.buffers.get(name);
    if (previous?.saving || (previous?.dirty && !discard)) return;
    const buffer: BufferState = previous ? { ...previous } : { filename: name, text: '', dirty: false };
    buffer.loading = true;
    this.buffers.set(name, buffer);
    this.publish();
    const reply = await this.request('read_file', name);
    if (this.buffers.get(name) !== buffer) return;
    if (!reply?.ok || !reply.revision) {
      buffer.loading = false;
      buffer.error = reply?.error || 'Request interrupted';
    } else {
      this.buffers.set(name, { filename: name, text: reply.content ?? '', revision: reply.revision,
        isDir: reply.isDir, imageDataUrl: reply.imageDataUrl, isBinary: reply.isBinary, dirty: false });
    }
    this.publish();
  }

  edit(buffer: BufferState, text: string) {
    if (buffer.loading || buffer !== this.active || buffer.text === text) return;
    buffer.text = text;
    buffer.dirty = true;
    buffer.error = '';
    this.publish();
  }

  async save(buffer: BufferState) {
    if (this.buffers.get(buffer.filename) !== buffer || !buffer.dirty || buffer.conflict || buffer.saving || buffer.loading) return;
    const content = buffer.text;
    buffer.saving = true;
    this.publish();
    const reply = await this.request('save_file', buffer.filename, { content, revision: buffer.revision });
    if (this.buffers.get(buffer.filename) !== buffer) return;
    buffer.saving = false;
    if (reply?.ok && reply.revision) {
      buffer.revision = reply.revision;
      buffer.dirty = buffer.text !== content;
      buffer.error = '';
    } else {
      buffer.error = reply?.error || 'Request interrupted';
      buffer.conflict = true;
    }
    this.publish();
  }

  async mutate(action: Exclude<EditorAction, 'read_file' | 'save_file'>, name: string, fields = {}) {
    if ((action === 'rename_workspace_item' || action === 'delete_workspace_item') && this.hasUnsaved(name)) return;
    const owner = this.workspaceId;
    this.error = '';
    const reply = await this.request(action, name, fields);
    if (this.workspaceId !== owner) return;
    if (!reply?.ok) this.error = reply?.error || 'Request interrupted';
    else if (action === 'create_workspace_item') this.open(name);
    else if (reply.newPath) this.open(reply.newPath);
    this.publish();
  }
}
