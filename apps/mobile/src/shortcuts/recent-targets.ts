import type { Agent } from '@twring/contracts';

import { isAiApp } from '../agents/ai-app';
import type { HistoryEntry } from '../ring/protocol';

export const SHORTCUT_COUNT = 3;
const AGENT_ID = /^agt_[a-z0-9]{20}$/;

export interface ShortcutTarget {
  agentId: string;
  name: string;
}

/** The agents called most recently (calls, not missed rings), that still exist and can be called. */
export function recentCallTargets(
  entries: readonly HistoryEntry[],
  agents: readonly Agent[],
): ShortcutTarget[] {
  const byId = new Map(agents.map((agent) => [agent.id, agent]));
  const picked: ShortcutTarget[] = [];
  const sorted = entries
    .filter((entry) => entry.kind !== 'missed_invite')
    .map((entry) => ({ entry, at: Date.parse(entry.started_at) }))
    .filter(({ at }) => Number.isFinite(at))
    .sort((a, b) => b.at - a.at);
  for (const { entry } of sorted) {
    if (picked.length === SHORTCUT_COUNT) break;
    const agent = byId.get(entry.agent_id);
    if (agent === undefined || isAiApp(agent)) continue;
    if (picked.some((target) => target.agentId === agent.id)) continue;
    picked.push({ agentId: agent.id, name: agent.name });
  }
  return picked;
}

/** An empty agent list (no api yet, or not loaded) must not replace shortcuts already set. */
export function canPublishShortcuts(agents: readonly Agent[] | undefined): boolean {
  return agents !== undefined && agents.length > 0;
}

export function shortcutsKey(targets: readonly ShortcutTarget[]): string {
  return targets.map((target) => `${target.agentId}:${target.name}`).join('|');
}

export type ShortcutAction =
  | { kind: 'call'; agentId: string; name: string }
  | { kind: 'chat'; agentId: string }
  | { kind: 'agents' };

/**
 * What a tapped shortcut does (spec 5.6): call a known online agent; open the chat of one that is
 * offline or an AI app; Agents for a deleted one. With no list (no network), it calls, and the
 * call screen explains a failure as any call does.
 */
export function shortcutAction(
  agentId: string | undefined,
  agents: readonly Agent[] | undefined,
): ShortcutAction {
  if (agentId === undefined || !AGENT_ID.test(agentId)) return { kind: 'agents' };
  if (agents === undefined) return { kind: 'call', agentId, name: 'your agent' };
  const agent = agents.find((item) => item.id === agentId);
  if (agent === undefined) return { kind: 'agents' };
  const offline = agent.connector_online === false || agent.connector_removed === true;
  if (offline || isAiApp(agent)) return { kind: 'chat', agentId };
  return { kind: 'call', agentId, name: agent.name };
}
