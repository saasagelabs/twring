import { DEMO_AGENT_ID } from '@twring/contracts';

export const FIRST_RUN_TOTAL = 3;
export type FirstRunPath = 'connect' | 'demo';

/** The built-in guide line (ADR-052): answers questions about Twring, no tools, up to 10 minutes. */
export const DEMO_TARGET = { agentId: DEMO_AGENT_ID, name: 'Twring guide' } as const;

export const WELCOME_COPY = {
  title: 'Call the agent you already use.',
  body: 'Talk to it the way you would on a phone call.',
  connect: 'Connect my agent',
  demo: 'Talk to the Twring guide',
  caption: 'Ask it anything about Twring.',
  later: 'Not now',
} as const;

export const RING_STEP_COPY = {
  title: 'Make sure it rings',
  body: 'Allow these so your agent can reach you, even when the phone is locked. You can change them later in Settings.',
  continue: 'Continue',
} as const;

let demoFromWelcome = false;

/** The demo call started in first run: its ended screen leads on to Connect (Step 2 of 3). */
export function markDemoFromFirstRun(): void {
  demoFromWelcome = true;
}

export function demoFromFirstRun(): boolean {
  return demoFromWelcome;
}

export function clearDemoFromFirstRun(): void {
  demoFromWelcome = false;
}

/** `/connect` params after the demo's ended screen: step numbering only inside first run. */
export function connectParamsAfterDemo(fromFirstRun: boolean): { firstRun?: '1' } {
  return fromFirstRun ? { firstRun: '1' } : {};
}

/** `/connect?firstRun=1`: the connect screens show "Step 2 of 3". */
export function isFirstRunParam(value: unknown): boolean {
  return value === '1';
}
