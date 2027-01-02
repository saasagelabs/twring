import type { CallState } from '@twring/contracts';

import { endedByLimit } from './labels';

/** Only the development test line (no agent) has this title. */
export const DEV_LINE_TITLE = 'Twring test line';

export const RECONNECTING_DETAIL = 'Your call is still active';

/** The call title (spec 5.7): the agent's name, from the link or the agent list. */
export function callTitle(input: {
  agentId: string | undefined;
  paramName: string | undefined;
  agentName: string | undefined;
}): string {
  if (input.agentId === undefined) return DEV_LINE_TITLE;
  const name = input.paramName?.trim() || input.agentName?.trim();
  return name || 'Your agent';
}

/** A call that was connected and then failed: "Call lost" with Call again. Used-up time is no loss. */
export function lostCall(state: CallState, connectedAt: number | undefined): boolean {
  return state.status === 'FAILED' && connectedAt !== undefined && !endedByLimit(state);
}
