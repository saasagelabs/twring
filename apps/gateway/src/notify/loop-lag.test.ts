import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { watchEventLoopLag, type LoopDelayHistogram } from './loop-lag';

function fakeHistogram() {
  const state = { max: 0, mean: 0, p99: 0, enabled: false, resets: 0 };
  const histogram: LoopDelayHistogram = {
    get max() {
      return state.max;
    },
    get mean() {
      return state.mean;
    },
    percentile: () => state.p99,
    enable: () => (state.enabled = true),
    disable: () => {
      state.enabled = false;
      return true;
    },
    reset: () => {
      state.resets += 1;
      state.max = 0;
    },
  };
  return { histogram, state };
}

describe('watchEventLoopLag', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('warns when the loop stalled past the threshold, then resets', () => {
    const { histogram, state } = fakeHistogram();
    const warned: Record<string, unknown>[] = [];
    const stop = watchEventLoopLag({
      logger: { warn: (fields) => warned.push(fields) },
      histogram: () => histogram,
    });
    expect(state.enabled).toBe(true);
    state.max = 999e6;
    vi.advanceTimersByTime(10_000);
    expect(warned).toEqual([]);
    expect(state.resets).toBe(1);
    state.max = 2_500e6;
    state.mean = 30e6;
    state.p99 = 1_200e6;
    vi.advanceTimersByTime(10_000);
    expect(warned).toEqual([{ event: 'event_loop_lag', max_ms: 2500, p99_ms: 1200, mean_ms: 30 }]);
    stop();
    expect(state.enabled).toBe(false);
    state.max = 5_000e6;
    vi.advanceTimersByTime(30_000);
    expect(warned).toHaveLength(1);
  });

  it('takes a custom threshold and interval', () => {
    const { histogram, state } = fakeHistogram();
    const warned: Record<string, unknown>[] = [];
    const stop = watchEventLoopLag({
      logger: { warn: (fields) => warned.push(fields) },
      histogram: () => histogram,
      thresholdMs: 100,
      intervalMs: 1_000,
    });
    state.max = 150e6;
    vi.advanceTimersByTime(1_000);
    expect(warned).toHaveLength(1);
    stop();
  });

  it('a logger that throws never escapes the timer', () => {
    const { histogram, state } = fakeHistogram();
    const stop = watchEventLoopLag({
      logger: {
        warn: () => {
          throw new Error('broken');
        },
      },
      histogram: () => histogram,
    });
    state.max = 5_000e6;
    expect(() => vi.advanceTimersByTime(10_000)).not.toThrow();
    stop();
  });
});
