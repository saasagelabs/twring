import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  CallInterruption,
  OTHER_AUDIO_CHECKS,
  REACTIVATE_ATTEMPTS,
  REACTIVATE_RETRY_MS,
  REACTIVATE_TIMEOUT_MS,
  STUCK_BEGAN_MS,
  type InterruptionRecovery,
  type ReactivateResult,
} from './call-interruption';

function fakeTarget() {
  const target = {
    muted: false,
    calls: [] as string[],
    isMuted: () => target.muted,
    setMuted: (next: boolean) => {
      target.muted = next;
      target.calls.push(next ? 'mute' : 'unmute');
      return Promise.resolve();
    },
    restoreRoute: () => {
      target.calls.push('route');
      return Promise.resolve();
    },
  };
  return target;
}

function setup(
  options: {
    failures?: number;
    foreground?: boolean;
    otherCall?: boolean;
    otherAudio?: number;
  } = {},
) {
  const target = fakeTarget();
  const recovered: InterruptionRecovery[] = [];
  const failed: Array<[number, string]> = [];
  const state = {
    foreground: options.foreground ?? true,
    failures: options.failures ?? 0,
    otherAudio: options.otherAudio ?? 0,
  };
  const reactivate = vi.fn((): Promise<ReactivateResult> => {
    if (state.otherAudio > 0) {
      state.otherAudio -= 1;
      return Promise.resolve('other_audio');
    }
    if (state.failures > 0) {
      state.failures -= 1;
      return Promise.reject(new Error('session busy'));
    }
    return Promise.resolve('reactivated');
  });
  const interruption = new CallInterruption(target, () => undefined, {
    onRecovered: (via) => recovered.push(via),
    onReactivateFailed: (attempts, detail) => failed.push([attempts, detail]),
    stuck: {
      reactivate,
      isForeground: () => state.foreground,
      otherCallActive: () => Promise.resolve(options.otherCall ?? false),
    },
  });
  return { target, recovered, failed, reactivate, interruption, state };
}

describe('CallInterruption stuck "began" recovery', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('does nothing when "ended" arrives in time', async () => {
    const { interruption, reactivate, recovered } = setup();
    await interruption.handle('began');
    await vi.advanceTimersByTimeAsync(500);
    await interruption.handle('ended');
    await vi.advanceTimersByTimeAsync(STUCK_BEGAN_MS * 4);
    expect(reactivate).not.toHaveBeenCalled();
    expect(recovered).toEqual(['ended']);
  });

  it('reactivates once in the foreground when "ended" never comes, then resumes', async () => {
    const { interruption, reactivate, recovered, target } = setup();
    await interruption.handle('began');
    await vi.advanceTimersByTimeAsync(STUCK_BEGAN_MS - 1);
    expect(reactivate).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(reactivate).toHaveBeenCalledTimes(1);
    expect(interruption.getState().paused).toBe(false);
    expect(recovered).toEqual(['reactivated']);
    expect(target.calls).toEqual(['mute', 'route', 'unmute']);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(reactivate).toHaveBeenCalledTimes(1);
  });

  it('retries a failing reactivation a bounded number of times, then reports', async () => {
    const { interruption, reactivate, failed, recovered } = setup({ failures: 99 });
    await interruption.handle('began');
    await vi.advanceTimersByTimeAsync(STUCK_BEGAN_MS + REACTIVATE_RETRY_MS * REACTIVATE_ATTEMPTS);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(reactivate).toHaveBeenCalledTimes(REACTIVATE_ATTEMPTS);
    expect(failed).toEqual([[REACTIVATE_ATTEMPTS, 'session busy']]);
    expect(recovered).toEqual([]);
    expect(interruption.getState().paused).toBe(true);
  });

  it('recovers when a retry succeeds', async () => {
    const { interruption, reactivate, recovered, failed } = setup({ failures: 1 });
    await interruption.handle('began');
    await vi.advanceTimersByTimeAsync(STUCK_BEGAN_MS + REACTIVATE_RETRY_MS);
    expect(reactivate).toHaveBeenCalledTimes(2);
    expect(recovered).toEqual(['reactivated']);
    expect(failed).toEqual([]);
  });

  it('does nothing when the call ends during the wait', async () => {
    const { interruption, reactivate, failed } = setup();
    await interruption.handle('began');
    await vi.advanceTimersByTimeAsync(STUCK_BEGAN_MS / 2);
    interruption.reset();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(reactivate).not.toHaveBeenCalled();
    expect(failed).toEqual([]);
  });

  it('does nothing while the app is in the background', async () => {
    const { interruption, reactivate } = setup({ foreground: false });
    await interruption.handle('began');
    await vi.advanceTimersByTimeAsync(60_000);
    expect(reactivate).not.toHaveBeenCalled();
    expect(interruption.getState().paused).toBe(true);
  });

  it('never reactivates during a real phone call', async () => {
    const { interruption, reactivate } = setup({ otherCall: true });
    await interruption.handle('began');
    await vi.advanceTimersByTimeAsync(60_000);
    expect(reactivate).not.toHaveBeenCalled();
    expect(interruption.getState().paused).toBe(true);
  });

  it('stops retrying when the app goes to the background', async () => {
    const { interruption, reactivate, failed, state } = setup({ failures: 99 });
    await interruption.handle('began');
    await vi.advanceTimersByTimeAsync(STUCK_BEGAN_MS);
    expect(reactivate).toHaveBeenCalledTimes(1);
    state.foreground = false;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(reactivate).toHaveBeenCalledTimes(1);
    expect(failed).toEqual([]);
  });
});

describe('CallInterruption stuck recovery races', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('recovers once when the native "ended" lands while reactivate is in flight', async () => {
    const { interruption, reactivate, recovered, target } = setup();
    let finish: () => void = () => undefined;
    reactivate.mockImplementationOnce(
      () =>
        new Promise<ReactivateResult>((resolve) => {
          finish = () => resolve('reactivated');
        }),
    );
    await interruption.handle('began');
    await vi.advanceTimersByTimeAsync(STUCK_BEGAN_MS);
    expect(reactivate).toHaveBeenCalledTimes(1);
    await interruption.handle('ended');
    finish();
    await vi.advanceTimersByTimeAsync(5000);
    expect(recovered).toEqual(['ended']);
    expect(target.calls.filter((c) => c === 'unmute')).toHaveLength(1);
    expect(interruption.getState().paused).toBe(false);
  });

  it('does not resume or unmute when the call ends while reactivate is in flight', async () => {
    const { interruption, reactivate, recovered, target } = setup();
    let finish: () => void = () => undefined;
    reactivate.mockImplementationOnce(
      () =>
        new Promise<ReactivateResult>((resolve) => {
          finish = () => resolve('reactivated');
        }),
    );
    await interruption.handle('began');
    await vi.advanceTimersByTimeAsync(STUCK_BEGAN_MS);
    interruption.reset();
    finish();
    await vi.advanceTimersByTimeAsync(5000);
    expect(recovered).toEqual([]);
    expect(target.calls).not.toContain('unmute');
    expect(reactivate).toHaveBeenCalledTimes(1);
  });

  it('a new interruption during the retry wait starts its own single watch', async () => {
    const { interruption, reactivate, failed } = setup({ failures: 1 });
    await interruption.handle('began');
    await vi.advanceTimersByTimeAsync(STUCK_BEGAN_MS);
    expect(reactivate).toHaveBeenCalledTimes(1);
    await interruption.handle('ended');
    await interruption.handle('began');
    await vi.advanceTimersByTimeAsync(REACTIVATE_RETRY_MS);
    expect(reactivate).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(STUCK_BEGAN_MS);
    expect(reactivate).toHaveBeenCalledTimes(2);
    expect(failed).toEqual([]);
    expect(interruption.getState().paused).toBe(false);
  });

  it('keeps the caller mute when reactivation resumes the call', async () => {
    const { interruption, target, recovered } = setup();
    target.muted = true;
    await interruption.handle('began');
    await vi.advanceTimersByTimeAsync(STUCK_BEGAN_MS);
    expect(recovered).toEqual(['reactivated']);
    expect(target.muted).toBe(true);
    expect(target.calls).not.toContain('unmute');
  });

  it('a phone-call check that throws counts as busy: no reactivation', async () => {
    const { interruption, reactivate } = setup();
    // Swap in a throwing check through a fresh instance with the same reactivate.
    const target = fakeTarget();
    const other = new CallInterruption(target, () => undefined, {
      stuck: {
        reactivate,
        isForeground: () => true,
        otherCallActive: () => Promise.reject(new Error('no observer')),
      },
    });
    void interruption;
    await other.handle('began');
    await vi.advanceTimersByTimeAsync(STUCK_BEGAN_MS * 4);
    expect(reactivate).not.toHaveBeenCalled();
    expect(other.getState().paused).toBe(true);
  });
});

describe('CallInterruption stuck recovery with other audio and hung calls', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('never resumes while other audio holds the session, retries, then reports it', async () => {
    const { interruption, reactivate, failed, recovered } = setup({ otherAudio: 999 });
    await interruption.handle('began');
    await vi.advanceTimersByTimeAsync(STUCK_BEGAN_MS);
    expect(reactivate).toHaveBeenCalledTimes(1);
    expect(interruption.getState().paused).toBe(true);
    await vi.advanceTimersByTimeAsync(REACTIVATE_RETRY_MS * OTHER_AUDIO_CHECKS);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(reactivate).toHaveBeenCalledTimes(OTHER_AUDIO_CHECKS);
    expect(failed).toEqual([[OTHER_AUDIO_CHECKS, 'other_audio']]);
    expect(recovered).toEqual([]);
    expect(interruption.getState().paused).toBe(true);
  });

  it('reactivates once when the other audio stops before the next check', async () => {
    const { interruption, reactivate, failed, recovered } = setup({ otherAudio: 1 });
    await interruption.handle('began');
    await vi.advanceTimersByTimeAsync(STUCK_BEGAN_MS);
    expect(reactivate).toHaveBeenCalledTimes(1);
    expect(interruption.getState().paused).toBe(true);
    await vi.advanceTimersByTimeAsync(REACTIVATE_RETRY_MS);
    expect(reactivate).toHaveBeenCalledTimes(2);
    expect(recovered).toEqual(['reactivated']);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(reactivate).toHaveBeenCalledTimes(2);
    expect(failed).toEqual([]);
  });

  it('a reactivate that never answers times out once, is never overlapped, and is reported', async () => {
    const { interruption, reactivate, failed, recovered } = setup();
    reactivate.mockImplementation(() => new Promise<ReactivateResult>(() => undefined));
    await interruption.handle('began');
    await vi.advanceTimersByTimeAsync(STUCK_BEGAN_MS + REACTIVATE_TIMEOUT_MS - 1);
    expect(reactivate).toHaveBeenCalledTimes(1);
    expect(failed).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(failed).toEqual([[1, 'reactivate timed out']]);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(reactivate).toHaveBeenCalledTimes(1);
    expect(recovered).toEqual([]);
    expect(interruption.getState().paused).toBe(true);
  });

  it('after a timed-out attempt, a native "ended" still resumes the call', async () => {
    const { interruption, reactivate, recovered } = setup();
    reactivate.mockImplementationOnce(() => new Promise<ReactivateResult>(() => undefined));
    await interruption.handle('began');
    await vi.advanceTimersByTimeAsync(STUCK_BEGAN_MS + REACTIVATE_TIMEOUT_MS + REACTIVATE_RETRY_MS);
    expect(reactivate).toHaveBeenCalledTimes(1);
    await interruption.handle('ended');
    expect(recovered).toEqual(['ended']);
    expect(interruption.getState().paused).toBe(false);
  });
});
