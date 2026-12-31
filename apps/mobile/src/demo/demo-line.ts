import { DEMO_CALLS_PER_DAY, type MeUsageResponse } from '@twring/contracts';
import { useSyncExternalStore } from 'react';

/**
 * What the phone knows about the built-in demo line. `unknown` (usage not loaded) is treated as
 * available: the server is the gate, and a refused call updates this so the Agents row is right.
 * Counts are absent when the server sent no demo block.
 */
export type DemoLineState =
  | 'unknown'
  | {
      enabled: boolean;
      callsUsed?: number;
      callsAllowed?: number;
      resetsAt?: Date;
    };

/** The demo line is switched off: its row and first-run choice are hidden. */
export function demoOff(state: DemoLineState): boolean {
  return state !== 'unknown' && !state.enabled;
}

/** Today's demo calls are used up, and the reset time (if known) has not passed. */
export function demoExhausted(state: DemoLineState, now: number = Date.now()): boolean {
  return (
    state !== 'unknown' &&
    state.enabled &&
    state.callsUsed !== undefined &&
    state.callsAllowed !== undefined &&
    state.callsUsed >= state.callsAllowed &&
    (state.resetsAt === undefined || state.resetsAt.getTime() > now)
  );
}

type UsageSource = { usage(signal?: AbortSignal): Promise<MeUsageResponse> };

export interface DemoLineDeps {
  now: () => number;
  setTimer: (fn: () => void, ms: number) => unknown;
  clearTimer: (handle: unknown) => void;
  /** Remembers the last-known `enabled` flag across launches. */
  remember?: (enabled: boolean) => void;
}

/** Longest timer a phone can hold (a 32-bit millisecond count). */
const MAX_TIMER_MS = 2_147_483_647;

const systemDeps: DemoLineDeps = {
  now: () => Date.now(),
  setTimer: (fn, ms) => setTimeout(fn, ms),
  clearTimer: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

export function createDemoLine(deps: DemoLineDeps = systemDeps) {
  let state: DemoLineState = 'unknown';
  /** The last `enabled` value seen (this launch or an earlier one); undefined on a first install. */
  let lastEnabled: boolean | undefined;
  /** Bumped by every change that makes an in-flight load stale. */
  let generation = 0;
  /** When the month's demo calls come back, once the server said they are used up. */
  let monthBack: Date | undefined;
  let timer: unknown;
  let remember = deps.remember;
  const listeners = new Set<() => void>();

  const clearExpiry = () => {
    if (timer !== undefined) deps.clearTimer(timer);
    timer = undefined;
  };
  const set = (next: DemoLineState) => {
    state = next;
    clearExpiry();
    if (next !== 'unknown') {
      lastEnabled = next.enabled;
      if (demoExhausted(next, deps.now()) && next.resetsAt !== undefined) {
        const wait = next.resetsAt.getTime() - deps.now();
        if (wait <= MAX_TIMER_MS) {
          // The new day starts the counts again: the row flips by itself.
          timer = deps.setTimer(() => {
            timer = undefined;
            generation += 1;
            set({ enabled: true, callsUsed: 0, callsAllowed: next.callsAllowed });
          }, wait);
        }
      }
    }
    listeners.forEach((listener) => listener());
  };
  return {
    get state(): DemoLineState {
      return state;
    },
    /** Calls allowed a day, as the server last said, else the built-in number. */
    get callsAllowed(): number {
      return (typeof state === 'string' ? undefined : state.callsAllowed) ?? DEMO_CALLS_PER_DAY;
    },
    /** Whether Welcome offers the demo: known state first, then the last launch's, else yes. */
    get welcomeOn(): boolean {
      if (state !== 'unknown') return state.enabled;
      return lastEnabled ?? true;
    },
    subscribe(listener: () => void): () => void {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    /** Reads the usage `demo` block; a failed read keeps what is known. */
    async load(api: UsageSource, signal?: AbortSignal): Promise<void> {
      const started = generation;
      try {
        const usage = await api.usage(signal);
        if (signal?.aborted) return;
        this.apply(usage, started);
      } catch {
        // Offline or refused: the row stays as it was.
      }
    },
    /** The change counter: read it before fetching usage, pass it to `apply` with the result. */
    get generation(): number {
      return generation;
    },
    /** Takes an already fetched usage; dropped when a newer change happened since `started`. */
    apply(usage: MeUsageResponse, started: number = generation): void {
      if (started !== generation) return;
      const next: Exclude<DemoLineState, 'unknown'> =
        usage.demo === undefined
          ? { enabled: true }
          : {
              enabled: usage.demo.enabled,
              callsUsed: usage.demo.calls_used,
              callsAllowed: usage.demo.calls_allowed,
              resetsAt: new Date(usage.demo.resets_at),
            };
      // Usage counts today's calls only: a used-up month stays used up until it resets.
      set(
        next.enabled && monthBack !== undefined && monthBack.getTime() > deps.now()
          ? { ...next, callsUsed: next.callsAllowed ?? DEMO_CALLS_PER_DAY, resetsAt: monthBack }
          : next,
      );
      remember?.(next.enabled);
    },
    /** A call was refused with `demo_unavailable`. */
    markUnavailable(): void {
      generation += 1;
      set({ enabled: false });
      remember?.(false);
    },
    /** A call was refused with `demo_limit_reached`; `month`: the month's calls, not today's. */
    markExhausted(resetsAt: Date | undefined, month = false): void {
      generation += 1;
      monthBack = month ? resetsAt : undefined;
      const allowed = typeof state === 'string' ? undefined : (state.callsAllowed ?? undefined);
      const calls = allowed ?? DEMO_CALLS_PER_DAY;
      set({ enabled: true, callsUsed: calls, callsAllowed: calls, resetsAt });
    },
    /** Another account or server: forget this one's counts (the remembered flag stays). */
    reset(): void {
      generation += 1;
      monthBack = undefined;
      set('unknown');
    },
    /** Where the last-known `enabled` flag is kept across launches. */
    setRemember(fn: (enabled: boolean) => void): void {
      remember = fn;
    },
    /** Startup: the flag remembered by an earlier launch, unless this launch already learned it. */
    hydrate(enabled: boolean): void {
      lastEnabled ??= enabled;
      listeners.forEach((listener) => listener());
    },
  };
}

export const demoLine = createDemoLine();

export function useDemoLine(): DemoLineState {
  return useSyncExternalStore(
    (listener) => demoLine.subscribe(listener),
    () => demoLine.state,
  );
}

/** Whether Welcome shows "Hear a demo first": from the remembered flag, so it never blinks. */
export function useDemoWelcomeOn(): boolean {
  return useSyncExternalStore(
    (listener) => demoLine.subscribe(listener),
    () => demoLine.welcomeOn,
  );
}
