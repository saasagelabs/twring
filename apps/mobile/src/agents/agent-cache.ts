import { type Agent, agentListResponseSchema } from '@twring/contracts';

import { withKnownAgentVoices } from '../api/client';
import type { ResourceCache } from '../hooks/useResource';
import { currentScope } from '../threads/chats';
import { fileStore, type JsonStore } from '../threads/outbox-storage';

/** The quiet line shown instead of the error while the list on screen is from before. */
export const OFFLINE_SAVED_AGENTS = "Can't connect right now. Showing your agents from last time.";

/** A saved agent list, read the way the server's reply is; undefined when it does not parse. */
export function parseSavedAgents(saved: unknown): Agent[] | undefined {
  const parsed = agentListResponseSchema.safeParse(withKnownAgentVoices(saved));
  return parsed.success ? parsed.data.agents : undefined;
}

/**
 * The last agent list this account loaded from this server, so an offline start still shows the
 * agents. Nothing is read or saved before the signed-in account is known.
 */
export function agentCache(
  scope: () => string | undefined = currentScope,
  store: (scope: string) => JsonStore = (key) => fileStore('agents', key),
): ResourceCache<Agent[]> {
  let held: { key: string; agents: Agent[] } | undefined;
  return {
    peek: () => (held !== undefined && held.key === scope() ? held.agents : undefined),
    async load() {
      const key = scope();
      if (key === undefined) return undefined;
      try {
        const agents = parseSavedAgents(await store(key).load());
        if (agents !== undefined && held?.key !== key) held = { key, agents };
        return agents;
      } catch {
        return undefined;
      }
    },
    saver() {
      const key = scope();
      return (agents) => {
        // The scope the load started under: a switch meanwhile drops the save.
        if (key === undefined || scope() !== key) return;
        held = { key, agents };
        void store(key)
          .save({ agents })
          .catch(() => undefined);
      };
    },
  };
}

/** The one the tabs share, so Recents has names and photos on its first frame. */
export const savedAgents = agentCache();
