import type { CallState, CreateCallRequest } from '@twring/contracts';
import { router } from 'expo-router';

import type { CallTarget } from './controller';

/**
 * The one call screen. It shows whatever call the controller holds and takes no route params, so
 * every way in (a call, an answered ring, the "On a call" chip) goes through `openCallScreen`: a
 * second screen would outlive the call, and params could name the wrong agent.
 */

/** Opened on top of this screen, or in its place (the ring screen, once answered). */
export type CallScreenMode = 'open' | 'replace';

export type CallScreenMove = 'push' | 'replace' | 'return' | 'none';

/** `return` closes everything above the call screen, an answered ring's screen included. */
export function callScreenMove(input: {
  mounted: number;
  focused: number;
  mode: CallScreenMode;
}): CallScreenMove {
  if (input.mounted === 0) return input.mode === 'open' ? 'push' : 'replace';
  return input.focused > 0 ? 'none' : 'return';
}

let mounted = 0;
let focused = 0;

/** Longest an open that has not landed yet holds back the next one. */
export const OPENING_MS = 1_000;
/** When the last open was asked for, until the screen has mounted or come to the front. */
let openingSince: number | undefined;

function opening(): boolean {
  if (openingSince === undefined) return false;
  const waited = Date.now() - openingSince;
  // A clock set back counts as over.
  return waited >= 0 && waited < OPENING_MS;
}

/** The call screen exists; the returned function says it is gone. */
export function callScreenMounted(): () => void {
  openingSince = undefined;
  mounted += 1;
  let counted = true;
  return () => {
    if (counted) mounted -= 1;
    counted = false;
  };
}

/** The call screen is in front; the returned function says it no longer is. */
export function callScreenFocused(): () => void {
  openingSince = undefined;
  focused += 1;
  let counted = true;
  return () => {
    if (counted) focused -= 1;
    counted = false;
  };
}

/** Brings the call screen to the front: a new one, or the one already open under other screens. */
export function openCallScreen(mode: CallScreenMode = 'open'): void {
  // Navigation lands a moment later: a second ask meanwhile must not open a second screen. An
  // answered ring always goes through: swallowed, its ring screen would stay up over the call.
  if (mode === 'open' && opening()) return;
  const move = callScreenMove({ mounted, focused, mode });
  if (move === 'none') return;
  openingSince = Date.now();
  switch (move) {
    case 'push':
      router.push('/call');
      return;
    case 'replace':
      router.replace('/call');
      return;
    case 'return':
      // Only with one open: without it, dismissTo takes the place of the screen in front.
      router.dismissTo('/call');
      return;
  }
}

/** With no call, not even a finished one, the screen has nothing to show. */
export function leavesIdleCallScreen(status: CallState['status']): boolean {
  return status === 'IDLE';
}

/** Call again: the same agent (or test line), named as in the call or from the agent list. */
export function againTarget(
  target: CallTarget | undefined,
  listedName: string | undefined,
): { request: CreateCallRequest; name?: string } {
  if (target?.agentId === undefined) return { request: {} };
  const name = target.name?.trim() || listedName?.trim();
  return { request: { agent_id: target.agentId }, ...(name && { name }) };
}
