import { TEST_RINGS_PER_DAY, type ErrorCode } from '@twring/contracts';

import { ApiError, apiErrorCopy, type ErrorCopy } from '@/api';

export type TestRingState =
  | { kind: 'idle' }
  | { kind: 'sending' }
  | { kind: 'sent'; hint: boolean }
  | { kind: 'failed'; copy: ErrorCopy };

/** After this long, a short line says where to look if the phone did not ring. */
export const TEST_RING_HINT_AFTER_MS = 20_000;

export const TEST_RING_COPY = {
  button: 'Send me a test ring',
  sending: 'Sending…',
  sent: 'Ringing in 5 seconds. You can lock your phone.',
  hint: 'No ring? Check Settings > Calls.',
} as const;

const refusal = (message: string): ErrorCopy => ({ message, retryable: false });

const TEST_RING_REFUSALS: Partial<Record<ErrorCode, ErrorCopy>> = {
  rate_limited: refusal(`You've sent ${TEST_RINGS_PER_DAY} test rings today. Try again tomorrow.`),
  owner_unavailable: refusal("Do Not Disturb or quiet hours is on, so your phone won't ring."),
  owner_busy: refusal("You're on another call right now, so your phone won't ring."),
  no_ring_phone: refusal("This phone can't ring yet. Check Settings > Calls."),
  ring_pending: refusal('Your phone is already ringing for another call.'),
  service_unavailable: {
    message: 'Test rings are unavailable right now. Try again in a minute.',
    retryable: true,
  },
};

/** The test ring's own words for each refusal; anything else reads like any other request. */
export function testRingErrorCopy(error: unknown): ErrorCopy {
  if (error instanceof ApiError && error.kind === 'http') {
    const copy = error.code === undefined ? undefined : TEST_RING_REFUSALS[error.code];
    if (copy) return copy;
  }
  return apiErrorCopy(error);
}

/**
 * Send me a test ring (spec 5.5): one request at a time, then "ringing in 5 seconds", then a hint
 * after 20 s. Plain state with no React and an injected timer, so tests drive it directly.
 */
export function createTestRing(deps: {
  send(signal: AbortSignal): Promise<unknown>;
  setTimer(fn: () => void, ms: number): () => void;
}) {
  let state: TestRingState = { kind: 'idle' };
  let released = false;
  // Bumped on release and attach: a send from an earlier life of the screen cannot answer for this one.
  let generation = 0;
  let clearHint: (() => void) | undefined;
  let controller = new AbortController();
  const listeners = new Set<() => void>();
  const set = (next: TestRingState) => {
    state = next;
    listeners.forEach((listener) => listener());
  };
  return {
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    state: () => state,
    start: async () => {
      if (released || state.kind === 'sending') return;
      clearHint?.();
      clearHint = undefined;
      set({ kind: 'sending' });
      const mine = generation;
      try {
        await deps.send(controller.signal);
        if (released || mine !== generation) return;
        set({ kind: 'sent', hint: false });
        clearHint = deps.setTimer(() => {
          if (!released && mine === generation) set({ kind: 'sent', hint: true });
        }, TEST_RING_HINT_AFTER_MS);
      } catch (error) {
        if (!released && mine === generation)
          set({ kind: 'failed', copy: testRingErrorCopy(error) });
      }
    },
    /** The screen is back (a remount): live again, with a fresh signal. */
    attach: () => {
      if (!released) return;
      released = false;
      generation += 1;
      controller = new AbortController();
    },
    /** The screen went: no timer or late answer outlives it. Listeners unsubscribe themselves. */
    release: () => {
      released = true;
      generation += 1;
      clearHint?.();
      clearHint = undefined;
      controller.abort();
      if (state.kind === 'sending') set({ kind: 'idle' });
    },
    dispose: () => {
      released = true;
      clearHint?.();
      clearHint = undefined;
      controller.abort();
    },
  };
}

/** The one line under a test ring's button: neutral when it went out, a warning when it did not. */
export function testRingNotice(
  state: TestRingState,
): { text: string; tone: 'info' | 'warning' } | undefined {
  switch (state.kind) {
    case 'idle':
    case 'sending':
      return undefined;
    case 'sent':
      return { text: state.hint ? TEST_RING_COPY.hint : TEST_RING_COPY.sent, tone: 'info' };
    case 'failed':
      return { text: state.copy.message, tone: 'warning' };
  }
}
