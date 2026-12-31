import type { PlannedRing } from '@twring/contracts';

import type { TwringApi } from '../api/client';

import type { QuietHours } from './planned-ring';
import { systemTimers, type Timers } from './timers';

export interface PlannedRingState {
  /** `off`: nothing to show (an older server, no answer in time, or this agent cannot ring). */
  phase: 'loading' | 'ready' | 'off';
  planned: PlannedRing | null;
  quiet: QuietHours;
  /** A booking or a cancel is on its way. */
  busy: boolean;
  /** Why the last booking or cancel did not go through. */
  error?: unknown;
}

export type PlannedRingApi = Pick<
  TwringApi,
  'plannedRing' | 'planRing' | 'cancelPlannedRing' | 'ringSettings'
>;

export type PlannedRingModel = ReturnType<typeof createPlannedRing>;

/**
 * One agent's planned ring. With `settleMs`, the first answer must come within that time or nothing
 * is ever shown, so the page never moves under a finger; without it, every load may show it.
 */
export function createPlannedRing({
  agentId,
  api,
  settleMs,
  timers = systemTimers,
}: {
  agentId: string;
  api: PlannedRingApi;
  settleMs?: number;
  timers?: Timers;
}) {
  let state: PlannedRingState = { phase: 'loading', planned: null, quiet: null, busy: false };
  const listeners = new Set<() => void>();
  let stopReading: () => void = () => undefined;
  let lastWrite: (() => Promise<PlannedRing | null>) | undefined;

  const set = (next: PlannedRingState) => {
    state = next;
    for (const listener of listeners) listener();
  };
  const without = ({ error: _error, ...rest }: PlannedRingState): PlannedRingState => rest;
  const off = () => set({ ...without(state), phase: 'off', planned: null });

  /** Reads what is planned. A failed read keeps what is shown. Returns what stops it. */
  function load(): () => void {
    const once = settleMs !== undefined;
    if (state.busy || (once && state.phase === 'off')) return () => undefined;
    stopReading();
    const reading = new AbortController();
    const { signal } = reading;
    const first = state.phase === 'loading';
    const stopClock =
      first && once
        ? timers.setTimeout(() => {
            reading.abort();
            off();
          }, settleMs)
        : undefined;
    stopReading = () => {
      stopClock?.();
      reading.abort();
    };
    const known = state.quiet;
    void Promise.all([
      api.plannedRing?.(agentId, signal),
      api.ringSettings(signal).then(
        (settings) => settings.quiet_hours,
        () => known,
      ),
    ]).then(
      ([answer, quiet]) => {
        if (signal.aborted) return;
        stopClock?.();
        if (answer === undefined || (first && answer.planned === null && !answer.can_plan)) off();
        else set({ ...state, phase: 'ready', planned: answer.planned, quiet });
      },
      () => {
        if (signal.aborted) return;
        stopClock?.();
        if (first) off();
      },
    );
    return stopReading;
  }

  /** One at a time. Not aborted by leaving the screen: the person asked for it. */
  async function write(action: () => Promise<PlannedRing | null>): Promise<boolean> {
    if (state.busy || state.phase !== 'ready') return false;
    stopReading();
    lastWrite = action;
    set({ ...without(state), busy: true });
    try {
      const planned = await action();
      set({ ...state, planned, busy: false });
      return true;
    } catch (error) {
      set({ ...state, busy: false, error });
      return false;
    }
  }

  return {
    getState: () => state,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    load,
    plan: (due: Date) =>
      write(async () => {
        if (api.planRing === undefined) throw new Error('not configured');
        return api.planRing(agentId, due);
      }),
    cancel: () =>
      write(async () => {
        await api.cancelPlannedRing?.(agentId);
        return null;
      }),
    retry: () => (lastWrite === undefined ? Promise.resolve(false) : write(lastWrite)),
    clearError: () => {
      if (state.error !== undefined) set(without(state));
    },
  };
}
