import { planCopy } from '../billing/plan-copy';

export interface FinishedAction {
  kind: 'primary' | 'ghost';
  label: string;
  does: 'settings' | 'retry' | 'close' | 'connect' | 'plans';
}

const done: FinishedAction = { kind: 'ghost', label: 'Done', does: 'close' };

/**
 * The buttons under a finished call. A demo call (spec 5.3 path A) leads on to connecting the
 * person's own agent, even after a refusal such as today's demo calls being used up.
 */
export function finishedActions(input: {
  needsSettings: boolean;
  failed: boolean;
  retryable: boolean;
  demo: boolean;
  /** The demo line refused the call (used up or switched off): only your own agent is left. */
  demoRefused?: boolean;
  /** A call that connected and then dropped: "Call lost". */
  lost: boolean;
  /** The plan's voice minutes are used up (ADR-057): the way on is a plan. */
  minutesUsedUp?: boolean;
}): FinishedAction[] {
  if (input.minutesUsedUp === true) {
    return [{ kind: 'primary', label: planCopy.seePlans, does: 'plans' }, done];
  }
  if (input.needsSettings) {
    return [{ kind: 'primary', label: 'Open Settings', does: 'settings' }, done];
  }
  if (input.demo || input.demoRefused === true) {
    return [{ kind: 'primary', label: 'Connect your own agent', does: 'connect' }, done];
  }
  if (input.lost && input.retryable) {
    return [{ kind: 'primary', label: 'Call again', does: 'retry' }, done];
  }
  if (input.failed && input.retryable) {
    return [{ kind: 'primary', label: 'Try again', does: 'retry' }, done];
  }
  if (input.failed) return [done];
  return [{ kind: 'primary', label: 'Call again', does: 'retry' }, done];
}

/**
 * Where leaving a finished call goes. The demo call was opened from first run; once it connected,
 * first run is done, so Back and Done end on Agents instead of popping back to Step 1.
 */
export function finishedCallExit(input: { demo: boolean; connected: boolean }): 'back' | 'agents' {
  return input.demo && input.connected ? 'agents' : 'back';
}
