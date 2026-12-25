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
 * any call still on this phone (often one reconnecting after a gateway restart). From the moment it
 * is answered, ending that old call must not end the new system call, and only the end of the last
 * answered system call is the new one's: then the person ended it before the app's call began.
 */
export function createSystemCallSync(deps: SystemCallSyncDeps) {
  let wasActive = false;
  let wasMuted = false;
  /** Rings answered on the system call screen, still being answered over the network. */
  let pending = 0;
  /** The latest of them became the app's call. */
  let joined = false;
  // 'old': the replaced call is still winding down; 'new': the answered call has not started yet.
  let replacing: 'old' | 'new' | undefined;
  /** The answered system call ended before the app's call began. */
  let endedEarly = false;
  /** The answered system call is not for the app's call (refused, or read out): its end is its own. */
  let ownEnd = false;
  return {
    /** A ring was answered on the system call screen; every one is followed by `answerSettled`. */
    answerStarted(): void {
      pending += 1;
      joined = false;
      endedEarly = false;
      ownEnd = false;
    },
    /** That ring can be joined as the app's call; false when the person has ended it already. */
    answering(): boolean {
      if (endedEarly) return false;
      replacing = isActive(deps.view().call) ? 'old' : 'new';
      joined = true;
      return true;
    },
    answerSettled(): void {
      pending -= 1;
      if (joined || pending > 0) return;
      ownEnd = !endedEarly;
      endedEarly = false;
    },
    changed(): void {
      const view = deps.view();
      const active = isActive(view.call);
      if (replacing === 'old' && !active) replacing = 'new';
      else if (replacing === 'new' && active) replacing = undefined;
      // Native ends every answered system call at once, so not while a new one is being answered.
      else if (wasActive && !active && (pending === 0 || joined)) deps.endSystemCall();
      if (active && view.muted !== wasMuted) deps.setSystemCallMuted(view.muted);
      wasActive = active;
      wasMuted = view.muted;
      if (endedEarly && joined && replacing === undefined) {
        endedEarly = false;
        if (active) deps.hangUp();
      }
    },
    /** `last`: no other answered system call is left. */
    systemCallEnded(last = false): void {
      if (last && (pending > 0 || replacing !== undefined)) {
        endedEarly = true;
        return;
      }
      if (replacing !== undefined) return;
      if (ownEnd) {
        ownEnd = false;
        return;
      }
      if (isActive(deps.view().call)) deps.hangUp();
    },
    systemCallMuted(muted: boolean): void {
      deps.setMuted(muted);
    },
  };
}
