import type { Task } from '@twring/contracts';

import { ApiError, type TwringApi } from '@/api';

import type { OutboxTimers } from './outbox';

/** The first `tasks.changed` frame asks after this; those that come meanwhile share its request. */
export const CHANGED_WAIT_MS = 500;
/** A list that could not be read is asked for once more after this, then waits for the next reason. */
export const RETRY_MS = 15_000;

export const NO_TASKS: readonly Task[] = [];

interface Entry {
  list: readonly Task[];
  /** Screens showing this agent's list now. */
  watchers: number;
  /** Not asked for yet because the chat is private, or not known to be ordinary. */
  waiting: boolean;
  loading: boolean;
  /** Changed while a request was running: ask again when it ends. */
  again: boolean;
  retried: boolean;
  /** Bumped when the list is emptied, so an answer asked for before that is dropped. */
  generation: number;
  timer?: { id: unknown; due: number };
}

/**
 * Each agent's work list (ADR-064), in memory only. It asks the server when a screen starts
 * watching, and again when told of a change; it never polls. A server without the list (404) or a
 * private chat simply has no tasks.
 */
export class TaskStore {
  private readonly entries = new Map<string, Entry>();

  constructor(
    private readonly api: Pick<TwringApi, 'listTasks' | 'deleteTask'>,
    private readonly timers: OutboxTimers,
    private readonly onChange: () => void,
    /** Whether a chat is private; undefined until the chat list says, and nothing is asked then. */
    private readonly isPrivate: (agentId: string) => boolean | undefined,
  ) {}

  get(agentId: string): readonly Task[] {
    if (this.isPrivate(agentId) === true) return NO_TASKS;
    return this.entries.get(agentId)?.list ?? NO_TASKS;
  }

  /** Loads the list and keeps it fresh until the returned function is called. */
  watch(agentId: string): () => void {
    const entry = this.entry(agentId);
    entry.watchers++;
    this.load(agentId);
    let watching = true;
    return () => {
      if (!watching) return;
      watching = false;
      entry.watchers--;
      if (entry.watchers <= 0) this.cancelTimer(entry);
    };
  }

  /** The server says the list changed. A list nobody is looking at is read when it is opened. */
  changed(agentId: string): void {
    const entry = this.entries.get(agentId);
    if (entry && entry.watchers > 0) this.schedule(agentId, entry, CHANGED_WAIT_MS);
  }

  /** Changes may have been missed (the socket was down): the lists on screen are read again. */
  reloadWatched(): void {
    for (const [agentId, entry] of this.entries) if (entry.watchers > 0) this.refresh(agentId);
  }

  /** The chat list arrived: private chats lose their list, and an ordinary one that waited loads. */
  privacyKnown(): void {
    for (const [agentId, entry] of this.entries) {
      if (this.isPrivate(agentId) === true) {
        this.forget(agentId);
        entry.waiting = true;
      } else if (entry.watchers > 0 && entry.waiting) this.load(agentId);
    }
  }

  /** Takes one task off the list; throws when the server could not be asked. */
  async remove(agentId: string, taskId: string): Promise<void> {
    if (!this.api.deleteTask) throw new Error('Removing tasks is unavailable');
    const entry = this.entry(agentId);
    const { generation } = entry;
    await this.api.deleteTask(agentId, taskId);
    if (generation !== entry.generation) return;
    this.put(
      entry,
      entry.list.filter((task) => task.id !== taskId),
    );
    if (!entry.loading) return;
    // The answer on its way may still hold the removed task.
    entry.generation++;
    entry.loading = false;
    this.load(agentId);
  }

  /** The list is gone (chat cleared, made private, agent deleted). */
  forget(agentId: string): void {
    const entry = this.entries.get(agentId);
    if (!entry) return;
    this.cancelTimer(entry);
    entry.generation++;
    entry.loading = false;
    entry.again = false;
    entry.retried = false;
    this.put(entry, NO_TASKS);
  }

  forgetAll(): void {
    for (const agentId of this.entries.keys()) this.forget(agentId);
  }

  /** Signing out or switching servers: nothing stays, and no later frame or answer brings it back. */
  clear(): void {
    this.forgetAll();
    this.entries.clear();
  }

  private entry(agentId: string): Entry {
    let entry = this.entries.get(agentId);
    if (!entry) {
      entry = {
        list: NO_TASKS,
        watchers: 0,
        waiting: false,
        loading: false,
        again: false,
        retried: false,
        generation: 0,
      };
      this.entries.set(agentId, entry);
    }
    return entry;
  }

  private refresh(agentId: string): void {
    const entry = this.entry(agentId);
    if (entry.loading) entry.again = true;
    else this.load(agentId);
  }

  private load(agentId: string): void {
    const entry = this.entry(agentId);
    const isPrivate = this.isPrivate(agentId);
    entry.waiting = isPrivate !== false;
    if (entry.loading || !this.api.listTasks || isPrivate !== false) return;
    this.cancelTimer(entry);
    entry.loading = true;
    const { generation } = entry;
    this.api.listTasks(agentId).then(
      (tasks) => {
        if (generation !== entry.generation) return;
        entry.loading = false;
        entry.retried = false;
        this.put(entry, tasks);
        this.loadAgain(agentId, entry);
      },
      (error: unknown) => {
        if (generation !== entry.generation) return;
        entry.loading = false;
        entry.again = false;
        if (error instanceof ApiError && error.kind === 'http' && error.status === 404) {
          // An older server, or the agent is gone: no list, and nothing to try again for.
          this.put(entry, NO_TASKS);
          return;
        }
        if (entry.retried || entry.watchers <= 0) return;
        entry.retried = true;
        this.schedule(agentId, entry, RETRY_MS);
      },
    );
  }

  private loadAgain(agentId: string, entry: Entry): void {
    if (!entry.again) return;
    entry.again = false;
    this.load(agentId);
  }

  private put(entry: Entry, list: readonly Task[]): void {
    // The same list read again must not redraw the chat.
    if (JSON.stringify(entry.list) === JSON.stringify(list)) return;
    entry.list = list;
    this.onChange();
  }

  private schedule(agentId: string, entry: Entry, ms: number): void {
    const due = this.timers.now() + ms;
    if (entry.timer && entry.timer.due <= due) return;
    this.cancelTimer(entry);
    entry.timer = {
      due,
      id: this.timers.setTimeout(() => {
        entry.timer = undefined;
        this.refresh(agentId);
      }, ms),
    };
  }

  private cancelTimer(entry: Entry): void {
    if (entry.timer) this.timers.clearTimeout(entry.timer.id);
    entry.timer = undefined;
  }
}
