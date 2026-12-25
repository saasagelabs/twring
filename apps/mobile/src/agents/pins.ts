import { z } from 'zod';

import { addBeforeSignOut } from '@/auth';

import { currentScope } from '../threads/chats';
import { fileStore, type JsonStore } from '../threads/outbox-storage';

export interface PinsSnapshot {
  /** False while the saved pins are read: the list waits, so it never jumps. */
  ready: boolean;
  /** Pinned agents, the latest pinned first. */
  ids: readonly string[];
}

const WAITING: PinsSnapshot = { ready: false, ids: [] };
const NONE: PinsSnapshot = { ready: true, ids: [] };

const savedPins = z.object({ pinned: z.array(z.string()) });

/** Pinned agents first, the latest pinned on top; everyone else keeps the order given. */
export function pinnedFirst<T extends { id: string }>(
  agents: readonly T[],
  pinned: readonly string[],
): T[] {
  const top = pinned.flatMap((id) => agents.find((agent) => agent.id === id) ?? []);
  return [...top, ...agents.filter((agent) => !pinned.includes(agent.id))];
}

/**
 * The agents pinned on this phone by the signed-in account on this server: in memory, and in a
 * file for the next start. The file goes at sign-out, like the other saved copies.
 */
export function createPinnedAgents(
  scope: () => string | undefined = currentScope,
  store: (scope: string) => JsonStore = (key) => fileStore('pins', key),
) {
  let held: { scope: string; snapshot: PinsSnapshot; read: Promise<void> } | undefined;
  // Removed at sign-out: a save still waiting must not bring these back.
  const forgotten = new WeakSet<object>();
  let writes: Promise<void> = Promise.resolve();
  const listeners = new Set<() => void>();
  const publish = () => listeners.forEach((listener) => listener());

  function current() {
    const key = scope();
    if (key === undefined) {
      held = undefined;
      return undefined;
    }
    if (held?.scope !== key) {
      const mine = { scope: key, snapshot: WAITING, read: Promise.resolve() };
      mine.read = store(key)
        .load()
        .then((saved) => {
          const parsed = savedPins.safeParse(saved);
          mine.snapshot = parsed.success
            ? { ready: true, ids: [...new Set(parsed.data.pinned)] }
            : NONE;
        })
        .catch(() => {
          mine.snapshot = NONE;
        })
        .then(publish);
      held = mine;
    }
    return held;
  }

  function change(mine: NonNullable<typeof held>, ids: string[]): void {
    mine.snapshot = { ready: true, ids };
    publish();
    writes = writes
      .then(() => (forgotten.has(mine) ? undefined : store(mine.scope).save({ pinned: ids })))
      .catch(() => undefined);
  }

  return {
    subscribe: (listener: () => void): (() => void) => {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    snapshot: (): PinsSnapshot => current()?.snapshot ?? NONE,
    /** Pins an agent above every other, or takes its pin away. Nothing before the pins are read. */
    toggle(id: string): void {
      const mine = current();
      if (!mine?.snapshot.ready) return;
      const { ids } = mine.snapshot;
      change(mine, ids.includes(id) ? ids.filter((one) => one !== id) : [id, ...ids]);
    },
    /**
     * Called when the agent list starts loading; the function it returns drops the pins of agents
     * the server no longer lists, unless the account or server changed meanwhile.
     */
    keeper(): (listed: readonly string[]) => void {
      const mine = current();
      return (listed) => {
        if (mine === undefined) return;
        void mine.read.then(() => {
          if (current() !== mine) return;
          const kept = mine.snapshot.ids.filter((id) => listed.includes(id));
          if (kept.length < mine.snapshot.ids.length) change(mine, kept);
        });
      };
    },
    /** Sign-out and Delete my data: nothing is left in memory or in the file. */
    forget(): Promise<void> {
      const key = scope();
      if (held) forgotten.add(held);
      held =
        key === undefined ? undefined : { scope: key, snapshot: NONE, read: Promise.resolve() };
      publish();
      if (key !== undefined) writes = writes.then(() => store(key).remove()).catch(() => undefined);
      return writes;
    },
  };
}

export const pinnedAgents = createPinnedAgents();
addBeforeSignOut(() => pinnedAgents.forget());
