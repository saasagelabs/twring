import { TEST_RINGS_PER_DAY } from '@twring/contracts';
import { describe, expect, it, vi } from 'vitest';

vi.mock('@/api', async () => {
  const client = await import('../api/client');
  const errors = await import('../api/errors');
  return { ApiError: client.ApiError, apiErrorCopy: errors.apiErrorCopy };
});

import { ApiError } from '../api/client';

import {
  createTestRing,
  TEST_RING_COPY,
  TEST_RING_HINT_AFTER_MS,
  testRingErrorCopy,
} from './test-ring';

function timers() {
  const pending: { fn: () => void; ms: number; cleared: boolean }[] = [];
  return {
    pending,
    setTimer: (fn: () => void, ms: number) => {
      const entry = { fn, ms, cleared: false };
      pending.push(entry);
      return () => {
        entry.cleared = true;
      };
    },
    fireAll() {
      pending.filter((p) => !p.cleared).forEach((p) => p.fn());
    },
  };
}

describe('test ring', () => {
  it('works again after release and attach (a remount)', async () => {
    const t = timers();
    const send = vi.fn(() => Promise.resolve({ ring_at: '2026-11-30T10:00:05.000Z' }));
    const ring = createTestRing({ send, setTimer: t.setTimer });
    ring.attach();
    ring.release();
    ring.attach();
    await ring.start();
    expect(send).toHaveBeenCalledTimes(1);
    expect(ring.state()).toEqual({ kind: 'sent', hint: false });
    const signal = (send.mock.calls[0] as unknown as [AbortSignal])[0];
    expect(signal.aborted).toBe(false);
  });

  it('ignores a send that answers after release and attach', async () => {
    const t = timers();
    let resolve!: (value: unknown) => void;
    const send = vi.fn(() => new Promise((r) => (resolve = r)));
    const ring = createTestRing({ send, setTimer: t.setTimer });
    const first = ring.start();
    ring.release();
    ring.attach();
    resolve({});
    await first;
    expect(ring.state()).toEqual({ kind: 'idle' });
    expect(t.pending).toHaveLength(0);
  });

  it('does nothing while released', async () => {
    const t = timers();
    const send = vi.fn(() => Promise.resolve({}));
    const ring = createTestRing({ send, setTimer: t.setTimer });
    ring.release();
    await ring.start();
    expect(send).not.toHaveBeenCalled();
  });

  it('sends, says it is ringing, then shows the hint after 20 s', async () => {
    const t = timers();
    const send = vi.fn(() => Promise.resolve({ ring_at: '2026-11-30T10:00:05.000Z' }));
    const ring = createTestRing({ send, setTimer: t.setTimer });
    await ring.start();
    expect(ring.state()).toEqual({ kind: 'sent', hint: false });
    expect(t.pending[0]?.ms).toBe(TEST_RING_HINT_AFTER_MS);
    t.fireAll();
    expect(ring.state()).toEqual({ kind: 'sent', hint: true });
  });

  it('sends once while one is in flight', async () => {
    let resolve: (v: unknown) => void = () => undefined;
    const send = vi.fn(() => new Promise((r) => (resolve = r)));
    const ring = createTestRing({ send, setTimer: timers().setTimer });
    const first = ring.start();
    void ring.start();
    expect(send).toHaveBeenCalledTimes(1);
    expect(ring.state()).toEqual({ kind: 'sending' });
    resolve({ ring_at: '2026-11-30T10:00:05.000Z' });
    await first;
  });

  it('stops the hint timer on dispose and ignores a late answer', async () => {
    const t = timers();
    let resolve: (v: unknown) => void = () => undefined;
    const ring = createTestRing({
      send: () => new Promise((r) => (resolve = r)),
      setTimer: t.setTimer,
    });
    const started = ring.start();
    ring.dispose();
    resolve({ ring_at: '2026-11-30T10:00:05.000Z' });
    await started;
    expect(t.pending).toHaveLength(0);
    expect(ring.state()).toEqual({ kind: 'sending' });
  });

  it('shows the refusal and lets the person try again', async () => {
    const send = vi
      .fn()
      .mockRejectedValueOnce(new ApiError('http', 'owner_unavailable'))
      .mockResolvedValueOnce({ ring_at: '2026-11-30T10:00:05.000Z' });
    const ring = createTestRing({ send, setTimer: timers().setTimer });
    await ring.start();
    expect(ring.state()).toMatchObject({
      kind: 'failed',
      copy: { message: "Do Not Disturb or quiet hours is on, so your phone won't ring." },
    });
    await ring.start();
    expect(ring.state()).toEqual({ kind: 'sent', hint: false });
  });

  it('words every refusal for this phone', () => {
    expect(testRingErrorCopy(new ApiError('http', 'rate_limited')).message).toBe(
      `You've sent ${TEST_RINGS_PER_DAY} test rings today. Try again tomorrow.`,
    );
    expect(testRingErrorCopy(new ApiError('http', 'owner_busy')).message).toBe(
      "You're on another call right now, so your phone won't ring.",
    );
    expect(testRingErrorCopy(new ApiError('http', 'no_ring_phone')).message).toBe(
      "This phone can't ring yet. Check Settings > Calls.",
    );
    expect(testRingErrorCopy(new ApiError('http', 'ring_pending')).message).toBe(
      'Your phone is already ringing for another call.',
    );
    expect(testRingErrorCopy(new ApiError('http', 'service_unavailable'))).toEqual({
      message: 'Test rings are unavailable right now. Try again in a minute.',
      retryable: true,
    });
    expect(testRingErrorCopy(new ApiError('network')).network).toBe(true);
    expect(TEST_RING_COPY.hint).toBe('No ring? Check Settings > Calls.');
  });
});
