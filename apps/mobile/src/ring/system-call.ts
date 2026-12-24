import { isActive, type CallState } from '@twring/contracts';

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

export interface SystemCallSyncDeps {
  view(): { call: CallState; muted: boolean };
  endSystemCall(): void;
  setSystemCallMuted(muted: boolean): void;
  hangUp(): void;
  setMuted(muted: boolean): void;
}

/**
 * iOS: keeps the system call screen and the app's call in step. A ring answered there replaces
 * any call still on this phone (often one reconnecting after a gateway restart): ending that old
 * call must not end the system call just answered, and a system end that arrives meanwhile
 * belongs to the old call, so it must not hang up the new one.
 */
export function createSystemCallSync(deps: SystemCallSyncDeps) {
  let wasActive = false;
  let wasMuted = false;
  // 'old': the replaced call is still winding down; 'new': the answered call has not started yet.
  let replacing: 'old' | 'new' | undefined;
  return {
    /** A ring answered on the system call screen is about to be joined. */
    answering(): void {
      replacing = isActive(deps.view().call) ? 'old' : 'new';
    },
    changed(): void {
      const view = deps.view();
      const active = isActive(view.call);
      if (replacing === 'old' && !active) replacing = 'new';
      else if (replacing === 'new' && active) replacing = undefined;
      else if (wasActive && !active) deps.endSystemCall();
      if (active && view.muted !== wasMuted) deps.setSystemCallMuted(view.muted);
      wasActive = active;
      wasMuted = view.muted;
    },
    systemCallEnded(): void {
      if (replacing !== undefined) return;
      if (isActive(deps.view().call)) deps.hangUp();
    },
    systemCallMuted(muted: boolean): void {
      deps.setMuted(muted);
    },
  };
}
