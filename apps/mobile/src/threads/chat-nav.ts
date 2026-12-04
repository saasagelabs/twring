import type { Agent } from '@twring/contracts';
import { router } from 'expo-router';

import { offlineLine } from '../agents/home-rows';

/** How long a search hit stays highlighted. */
export const HIGHLIGHT_MS = 2000;
export const TOO_FAR_BACK = 'That message is too far back to show.';

/** Back from a chat with nothing behind it lands on Agents, the home tab. */
export function leaveChat(): void {
  if (router.canGoBack()) router.back();
  else router.replace('/');
}

/** Android hardware Back: true when handled here (nothing to go back to), false to let it pop. */
export function hardwareBack(): boolean {
  if (router.canGoBack()) return false;
  router.replace('/');
  return true;
}

/** The same offline test the Agents list uses (home-rows). */
export function agentOffline(agent: Pick<Agent, 'connector_online' | 'connector_removed'>) {
  return agent.connector_online === false || agent.connector_removed === true;
}

/** The header line for an offline agent: the Agents row's words, not a chat-only copy. */
export function offlineHeader(agent: Agent): string {
  return offlineLine(agent);
}

/** Search hit params arrive as strings; anything else is not a jump. */
export function jumpTarget(
  messageId: unknown,
  seq: unknown,
): { id: string; seq: number } | undefined {
  if (typeof messageId !== 'string' || messageId === '' || typeof seq !== 'string')
    return undefined;
  const number = Number(seq);
  return Number.isInteger(number) && number >= 0 ? { id: messageId, seq: number } : undefined;
}

/**
 * What a finished search jump means for the screen. A chat whose first page failed to load has
 * nothing to search in: that is a load error with Retry, never "too far back".
 */
export function jumpOutcome(
  result: 'found' | 'too_far' | 'error',
  chat: { messages: number; loadFailed: boolean },
): 'found' | 'too_far' | 'failed' {
  if (result === 'found') return 'found';
  if (result === 'too_far' && !(chat.messages === 0 && chat.loadFailed)) return 'too_far';
  return 'failed';
}

/**
 * What Try again does after a failed search jump. When the chat's first page never loaded, the
 * jump has nothing to search in, so the page is loaded again first; otherwise the jump reruns.
 */
export function jumpRetry(chat: { messages: number; loadFailed: boolean }): 'reload' | 'jump' {
  return chat.messages === 0 && chat.loadFailed ? 'reload' : 'jump';
}
