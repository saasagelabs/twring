/** Timer seam so call timeouts are testable (CLAUDE.md: timers behind testable abstractions). */
export interface Timers {
  now(): number;
  setTimeout(callback: () => void, ms: number): () => void;
}

export const systemTimers: Timers = {
  now: () => Date.now(),
  setTimeout(callback, ms) {
    const handle = setTimeout(callback, ms);
    return () => clearTimeout(handle);
  },
};

/** Named call timeouts (CALL_STATE_MACHINE §10). */
export const CALL_TIMEOUTS = {
  /** POST /v1/calls round trip. */
  prepareMs: 10_000,
  /** Joining LiveKit and publishing the microphone. */
  mediaConnectMs: 15_000,
  /** From session created until both media and gateway are ready. */
  gatewayReadyMs: 20_000,
  /** How long a lost connection may last before the call shows it; a shorter drop is not mentioned. */
  reconnectShownAfterMs: 2_000,
  /**
   * How long a lost connection may last, counted from the drop, before the call fails. The server
   * holds a dropped caller about 40 to 50 s (LiveKit notices in 20 to 30 s, then the gateway's 20 s
   * rejoin grace), so giving up sooner loses calls that could still come back.
   */
  reconnectBudgetMs: 45_000,
  /** Best-effort server hang-up during cleanup. */
  endRequestMs: 3_000,
  /** One microphone mute/unmute on the transport; past it the view rolls back to the real state. */
  muteMs: 3_000,
  /** Waiting for the background service start and then its stop, so hang-up always finishes. */
  backgroundStopMs: 5_000,
} as const;

/** `promise`, or a rejection as soon as `signal` aborts, for work that may ignore its signal. */
export function orAborted<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const abort = () => reject(new Error('aborted'));
    if (signal.aborted) abort();
    else signal.addEventListener('abort', abort);
    promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
  });
}

/**
 * A signal that aborts when `parent` aborts or after `ms`. Hand-rolled because React Native's
 * AbortSignal lacks the static `any()` and `timeout()` helpers. Call `dispose()` when done so
 * the timer and listener don't outlive the request.
 */
export function deadline(
  parent: AbortSignal,
  ms: number,
  timers: Timers,
): { signal: AbortSignal; dispose: () => void } {
  const controller = new AbortController();
  const abort = () => controller.abort();
  if (parent.aborted) abort();
  else parent.addEventListener('abort', abort);
  const cancelTimer = timers.setTimeout(abort, ms);
  return {
    signal: controller.signal,
    dispose: () => {
      cancelTimer();
      parent.removeEventListener('abort', abort);
    },
  };
}
