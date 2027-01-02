import { useSyncExternalStore } from 'react';
import { z } from 'zod';

import { addBeforeSignOut } from '@/auth';

import { currentScope } from '../threads/chats';
import { fileStore, type JsonStore } from '../threads/outbox-storage';
import { readAgentKey, type AgentKey } from './agent-choice';

export interface PickSnapshot {
  /** False while the saved pick is read: Home waits, so its card never pops in. */
  ready: boolean;
  agent?: AgentKey;
  /** It was given the one line to type, so Home can say that one line is left. */
  line?: true;
}

const WAITING: PickSnapshot = { ready: false };
const NONE: PickSnapshot = { ready: true };

const savedPick = z.object({
  agent: z.string(),
  line: z.literal(true).optional().catch(undefined),
});

/**
 * The agent a person said they use but has not connected yet, for the signed-in account on this
 * server: in memory, and in a file so Home can offer to finish it at the next start. It goes when
 * something connects, on "Use another agent", at sign-out and with Delete my data.
 */
export function createConnectPick(
  scope: () => string | undefined = currentScope,
  store: (scope: string) => JsonStore = (key) => fileStore('pick', key),
) {
  let held: { scope: string; snapshot: PickSnapshot } | undefined;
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
      const mine = { scope: key, snapshot: WAITING };
      held = mine;
      // After any write under way for this account, so a pick just taken away never comes back.
      void writes
        .then(() => store(key).load())
        .then(
          (saved) => {
            const parsed = savedPick.safeParse(saved);
            const agent = parsed.success ? readAgentKey(parsed.data.agent) : undefined;
            if (agent === undefined) return NONE;
            return { ready: true, agent, ...(parsed.data?.line && { line: true as const }) };
          },
          () => NONE,
        )
        .then((snapshot) => {
          // A pick made or cleared while the file was read wins.
          if (mine.snapshot !== WAITING) return;
          mine.snapshot = snapshot;
          publish();
        });
    }
    return held;
  }

  function change(snapshot: PickSnapshot): Promise<void> {
    const mine = current();
    if (mine === undefined) return writes;
    mine.snapshot = snapshot;
    publish();
    const { agent, line } = snapshot;
    writes = writes
      .then(() =>
        agent === undefined
          ? store(mine.scope).remove()
          : store(mine.scope).save({ agent, ...(line && { line }) }),
      )
      .catch(() => undefined);
    return writes;
  }

  return {
    subscribe: (listener: () => void): (() => void) => {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    snapshot: (): PickSnapshot => current()?.snapshot ?? NONE,
    save: (agent: AgentKey): Promise<void> => change({ ready: true, agent }),
    /** The one line was on screen for the picked agent. */
    lineShown: (agent: AgentKey): void => {
      const now = current()?.snapshot;
      if (now?.agent === agent && now.line !== true) void change({ ...now, line: true });
    },
    forget: (): Promise<void> => change(NONE),
  };
}

export const connectPick = createConnectPick();
addBeforeSignOut(() => connectPick.forget());

export function useConnectPick(): PickSnapshot {
  return useSyncExternalStore(connectPick.subscribe, connectPick.snapshot);
}
