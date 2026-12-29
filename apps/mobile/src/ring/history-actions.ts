import type { Agent } from '@twring/contracts';

import { isAiApp } from '../agents/ai-app';
import { CONNECT_FIRST, isOffline } from '../agents/home-rows';

import type { CallBackLink } from './missed';

/** Said with no call in the list: before the first one, and after Clear all. */
export const RECENTS_EMPTY = {
  title: 'No recent calls',
  line: 'Your calls and missed calls show up here.',
  noAgents: 'Connect an agent to make your first call.',
  connect: CONNECT_FIRST,
  call: 'Call an agent',
  offline: 'Your agents are offline',
  offlineHelp: 'Tap one to see how to get it back.',
} as const;

/** The faces an empty Recents offers to call. */
export const QUICK_CALLS = 3;

/**
 * What an empty Recents offers: the first agents, as `order` puts them, that a call would reach
 * now; when there is none, the first of those that are offline; or a first agent to connect.
 * Nothing is guessed: the agents wait until the order is known (`ready`), Connect waits for the
 * server's own empty list, and Offline is never said from a saved copy.
 */
export function recentsOffer(
  agents: { data: Agent[] | undefined; stale: boolean },
  ready: boolean,
  order: (agents: Agent[]) => Agent[],
): { call: Agent[]; offline: Agent[]; connect: boolean } {
  const list = ready ? order(agents.data ?? []).filter((agent) => !isAiApp(agent)) : [];
  const call = list.filter((agent) => !isOffline(agent)).slice(0, QUICK_CALLS);
  return {
    call,
    offline: call.length === 0 && !agents.stale ? list.slice(0, QUICK_CALLS) : [],
    connect: agents.data?.length === 0 && !agents.stale,
  };
}

export type RecentsTap =
  | { kind: 'call'; agentId: string; name: string }
  | { kind: 'chat'; agentId: string }
  | { kind: 'none' };

/** Tapping a Recents row calls back, or opens the chat for an AI app (spec 5.10). */
export function recentsTap(
  entry: { agent_id: string; agent_name: string },
  agents: readonly Agent[] | undefined,
): RecentsTap {
  if (agents === undefined)
    return { kind: 'call', agentId: entry.agent_id, name: entry.agent_name.trim() || 'Your agent' };
  const agent = agents.find((item) => item.id === entry.agent_id);
  if (agent === undefined) return { kind: 'none' };
  if (isAiApp(agent)) return { kind: 'chat', agentId: agent.id };
  return { kind: 'call', agentId: agent.id, name: agent.name };
}

/** The notification's Call back opens the agent's chat with Call ready; it never calls by itself. */
export function callBackRoute(
  link: CallBackLink,
  chatsAvailable: boolean,
  agents?: readonly Agent[],
) {
  // A deleted agent has no chat or page: land on the Agents tab.
  if (agents !== undefined && !agents.some((agent) => agent.id === link.agentId))
    return { pathname: '/' as const };
  return chatsAvailable
    ? { pathname: '/chats/[agentId]' as const, params: { agentId: link.agentId } }
    : { pathname: '/agents/[id]' as const, params: { id: link.agentId } };
}
