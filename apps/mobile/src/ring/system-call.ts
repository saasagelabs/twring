import { ringPushSchema, type RingPush } from './protocol';

/**
 * iOS: what the app does with a ring answered on the system call screen,
 * and with a tapped notification. Pure, so it is tested without the native side.
 */

/** The answered ring, ready for the existing answer flow; undefined when it is not one of ours. */
export function answeredRing(payload: unknown): RingPush | undefined {
  const parsed = ringPushSchema.safeParse(payload);
  return parsed.success ? parsed.data : undefined;
}

export type OpenedRoute =
  { pathname: '/chats/[agentId]'; params: { agentId: string } } | { pathname: '/history' };

/**
 * Where a tapped notification leads: a message opens its chat, and so does a missed ring that
 * names its agent (the Call button is there, ready; nothing calls on its own). A missed ring
 * that does not name one opens Recents.
 * With `account` (the signed-in account's ref, null when nobody is), an alert for another
 * account is ignored, as Android drops it before showing it.
 */
export function openedNotificationRoute(
  data: unknown,
  account?: string | null,
): OpenedRoute | undefined {
  if (typeof data !== 'object' || data === null) return undefined;
  const { type, status, agent_id: agentId, user_ref: ref } = data as Record<string, unknown>;
  if (account !== undefined && typeof ref === 'string' && ref !== account) return undefined;
  if (type === 'cord.message' && typeof agentId === 'string' && agentId !== '')
    return { pathname: '/chats/[agentId]', params: { agentId } };
  if (type === 'cord.ring_cancel') {
    if (status === 'missed' && typeof agentId === 'string' && agentId !== '')
      return { pathname: '/chats/[agentId]', params: { agentId } };
    return { pathname: '/history' };
  }
  return undefined;
}
