import type { QueuedPrompt, RunDescriptor } from '../types';

type Owner = RunDescriptor & { requestId?: string };
type Terminal = Owner & {
  event: 'task_finished' | 'task_stopped';
  outcome?: string;
  promptSent: boolean;
  accessFailed?: boolean;
  interruptId?: string;
};

// Socket events can arrive together before React renders. Keep admission,
// session adoption and release synchronous, and expose immutable lists to React.
export class DesktopQueue {
  owner?: Owner;
  items: QueuedPrompt[] = [];
  private dispatched?: QueuedPrompt;
  private released = false;
  private failed = false;
  private stopped = false;
  private completed = new Set<string>();

  constructor(private publish: (items: QueuedPrompt[]) => void) {}

  private replace(items: QueuedPrompt[]) {
    this.items = items;
    this.publish(items);
  }

  clear() {
    this.released = false;
    this.dispatched = undefined;
    if (this.items.length) this.replace([]);
  }

  disconnect() {
    this.clear();
    this.owner = undefined;
  }

  start(run: Owner) {
    const previous = this.dispatched;
    this.dispatched = undefined;
    if (previous && previous.id === run.requestId && previous.accountKey === run.accountKey &&
        previous.provider === run.provider && previous.sessionId === run.sessionId) {
      this.replace(this.items.map(item => ({ ...item, runId: run.runId })));
    } else this.clear();
    this.owner = { runId: run.runId, accountKey: run.accountKey, sessionId: run.sessionId,
      provider: run.provider, requestId: run.requestId };
    this.failed = this.completed.has(run.runId);
    this.stopped = false;
  }

  adopt(run: RunDescriptor, sessionId: string) {
    const owner = this.owner;
    if (!owner || owner.runId !== run.runId || owner.accountKey !== run.accountKey ||
        owner.provider !== run.provider || (owner.sessionId && owner.sessionId !== sessionId) ||
        (run.sessionId && run.sessionId !== sessionId)) {
      this.fail();
      return false;
    }
    if (!owner.sessionId) {
      owner.sessionId = sessionId;
      if (this.items.length) this.replace(this.items.map(item => ({ ...item, sessionId })));
    }
    return true;
  }

  fail() {
    this.failed = true;
    this.clear();
  }

  stop() {
    this.stopped = true;
    this.clear();
  }

  get available() {
    return !!this.owner?.accountKey && !this.failed && !this.stopped && !this.items[0]?.interruptId;
  }

  add(item: QueuedPrompt) {
    if (!this.available || item.runId !== this.owner?.runId) return false;
    this.replace(item.interruptId ? [item, ...this.items] : [...this.items, item]);
    return true;
  }

  remove(id: string) {
    if (this.items[0]?.interruptId === id) this.stop();
    else this.replace(this.items.filter(item => item.id !== id));
  }

  finish(event: Terminal) {
    const owner = this.owner;
    if (!owner || owner.runId !== event.runId) return false;
    this.owner = undefined;
    const valid = !this.failed && !this.stopped && !event.accessFailed &&
      owner.provider === event.provider && !!owner.accountKey && owner.accountKey === event.accountKey &&
      owner.sessionId === event.sessionId &&
      (!owner.requestId || owner.requestId === event.requestId);
    const success = valid && !!owner.sessionId && event.promptSent === true &&
      event.event === 'task_finished' && event.outcome === 'completed';
    const interrupt = this.items[0]?.interruptId;
    this.released = valid && (interrupt
      // A deliberate interrupt can finish before the first provider dispatch.
      ? event.event === 'task_stopped' && event.outcome === 'stopped' && event.interruptId === interrupt
      : success);
    if (!this.released) this.clear();
    if (!success || this.completed.has(event.runId)) return false;
    this.completed.add(event.runId);
    return true;
  }

  take(context: { sessionId: string | null; provider: string; workspacePath: string; navigationId: number }) {
    if (!this.released) return;
    this.released = false;
    const item = this.items[0];
    if (!item || context.sessionId !== item.sessionId || context.provider !== item.provider ||
        context.workspacePath !== item.workspacePath || context.navigationId !== item.navigationId) {
      this.clear();
      return;
    }
    this.dispatched = item;
    this.replace(this.items.slice(1));
    return item;
  }
}
