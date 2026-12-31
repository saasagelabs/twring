import type { MeUsageResponse } from '@twring/contracts';
import { describe, expect, it, vi } from 'vitest';

import { createDemoLine, demoExhausted, demoOff, type DemoLineDeps } from './demo-line';

const usage = (demo?: MeUsageResponse['demo']): MeUsageResponse => ({
  day: '2026-11-30',
  resets_at: '2026-12-01T00:00:00.000Z',
  call_seconds_used: 0,
  call_seconds_allowed: null,
  calls_used: 0,
  calls_allowed: null,
  ...(demo === undefined ? {} : { demo }),
});
const RESET = '2026-12-01T00:00:00.000Z';
// A fixed "now" before RESET, so the checks below do not depend on today's date.
const NOW = Date.parse('2026-11-30T10:00:00Z');

describe('demo line store', () => {
  it('apply takes a fetched usage once, and drops it when a change happened since', () => {
    const store = createDemoLine();
    const started = store.generation;
    store.markUnavailable();
    store.apply(
      usage({ enabled: true, calls_used: 0, calls_allowed: 2, resets_at: RESET }),
      started,
    );
    expect(demoOff(store.state)).toBe(true);
    store.apply(usage({ enabled: true, calls_used: 1, calls_allowed: 2, resets_at: RESET }));
    expect(store.state).toMatchObject({ enabled: true, callsUsed: 1 });
  });

  it('starts unknown, which counts as available', () => {
    const store = createDemoLine();
    expect(store.state).toBe('unknown');
    expect(demoOff(store.state)).toBe(false);
    expect(demoExhausted(store.state, NOW)).toBe(false);
  });

  it('reads the usage demo block', async () => {
    const store = createDemoLine();
    const listener = vi.fn();
    store.subscribe(listener);
    await store.load({
      usage: () =>
        Promise.resolve(
          usage({ enabled: true, calls_used: 1, calls_allowed: 3, resets_at: RESET }),
        ),
    });
    expect(store.state).toEqual({
      enabled: true,
      callsUsed: 1,
      callsAllowed: 3,
      resetsAt: new Date(RESET),
    });
    expect(demoExhausted(store.state, NOW)).toBe(false);
    expect(listener).toHaveBeenCalledOnce();
  });

  it('an absent block means enabled with an unknown count', async () => {
    const store = createDemoLine();
    await store.load({ usage: () => Promise.resolve(usage()) });
    expect(store.state).toEqual({ enabled: true });
    expect(demoOff(store.state)).toBe(false);
    expect(demoExhausted(store.state, NOW)).toBe(false);
  });

  it('reads off and used up', async () => {
    const store = createDemoLine();
    await store.load({
      usage: () =>
        Promise.resolve(
          usage({ enabled: false, calls_used: 0, calls_allowed: 3, resets_at: RESET }),
        ),
    });
    expect(demoOff(store.state)).toBe(true);
    await store.load({
      usage: () =>
        Promise.resolve(
          usage({ enabled: true, calls_used: 3, calls_allowed: 3, resets_at: RESET }),
        ),
    });
    expect(demoExhausted(store.state, NOW)).toBe(true);
  });

  it('keeps what it knew when the read fails or is aborted', async () => {
    const store = createDemoLine();
    store.markUnavailable();
    await store.load({ usage: () => Promise.reject(new Error('offline')) });
    expect(demoOff(store.state)).toBe(true);
    const controller = new AbortController();
    controller.abort();
    await store.load({ usage: () => Promise.resolve(usage()) }, controller.signal);
    expect(demoOff(store.state)).toBe(true);
  });

  it('a refused call flips the row', () => {
    const store = createDemoLine();
    const resetsAt = new Date(RESET);
    store.markExhausted(resetsAt);
    expect(demoExhausted(store.state, NOW)).toBe(true);
    expect(store.state).toMatchObject({ resetsAt });
    store.markUnavailable();
    expect(demoOff(store.state)).toBe(true);
  });
});

describe('demo line store over time', () => {
  function clock() {
    let now = Date.parse('2026-11-30T10:00:00Z');
    const timers: { fn: () => void; at: number; id: number }[] = [];
    let ids = 0;
    const remembered: boolean[] = [];
    const deps: DemoLineDeps = {
      now: () => now,
      setTimer: (fn, ms) => {
        const id = ++ids;
        timers.push({ fn, at: now + ms, id });
        return id;
      },
      clearTimer: (id) => {
        const i = timers.findIndex((t) => t.id === id);
        if (i >= 0) timers.splice(i, 1);
      },
      remember: (enabled) => remembered.push(enabled),
    };
    return {
      deps,
      timers,
      remembered,
      advance(ms: number) {
        now += ms;
        for (const t of timers.filter((x) => x.at <= now)) {
          timers.splice(timers.indexOf(t), 1);
          t.fn();
        }
      },
      now: () => now,
    };
  }

  it('is not exhausted once the reset time has passed, and flips by itself', () => {
    const c = clock();
    const store = createDemoLine(c.deps);
    const listener = vi.fn();
    store.subscribe(listener);
    store.markExhausted(new Date(c.now() + 60_000));
    expect(demoExhausted(store.state, c.now())).toBe(true);
    expect(c.timers).toHaveLength(1);
    c.advance(61_000);
    expect(demoExhausted(store.state, c.now())).toBe(false);
    expect(store.state).toMatchObject({ enabled: true, callsUsed: 0 });
    expect(listener).toHaveBeenCalledTimes(2);
    expect(
      demoExhausted(
        { enabled: true, callsUsed: 3, callsAllowed: 3, resetsAt: new Date(c.now() - 1) },
        c.now(),
      ),
    ).toBe(false);
  });

  it("keeps a used-up month used up, whatever today's count says, until it resets", () => {
    const c = clock();
    const store = createDemoLine(c.deps);
    const back = new Date(c.now() + 5 * 86_400_000);
    const today = usage({ enabled: true, calls_used: 0, calls_allowed: 3, resets_at: RESET });
    store.markExhausted(back, true);
    store.apply(today);
    expect(demoExhausted(store.state, c.now())).toBe(true);
    expect(store.state).toMatchObject({ callsAllowed: 3, resetsAt: back });
    c.advance(5 * 86_400_000 + 1);
    store.apply(today);
    expect(demoExhausted(store.state, c.now())).toBe(false);
  });

  it("another account does not inherit the used-up month, and today's limit never sets it", () => {
    const c = clock();
    const store = createDemoLine(c.deps);
    const today = usage({ enabled: true, calls_used: 0, calls_allowed: 3, resets_at: RESET });
    store.markExhausted(new Date(c.now() + 60_000), true);
    store.reset();
    store.apply(today);
    expect(demoExhausted(store.state, c.now())).toBe(false);
    store.markExhausted(new Date(c.now() + 60_000));
    store.apply(today);
    expect(demoExhausted(store.state, c.now())).toBe(false);
  });

  it('clears the timer on reset', () => {
    const c = clock();
    const store = createDemoLine(c.deps);
    store.markExhausted(new Date(c.now() + 60_000));
    store.reset();
    expect(c.timers).toHaveLength(0);
    expect(store.state).toBe('unknown');
  });

  it('ignores a load that started before a refusal or reset', async () => {
    const c = clock();
    const store = createDemoLine(c.deps);
    let finish: (u: MeUsageResponse) => void = () => undefined;
    const pending = store.load({ usage: () => new Promise((resolve) => (finish = resolve)) });
    store.markUnavailable();
    finish(usage({ enabled: true, calls_used: 0, calls_allowed: 3, resets_at: RESET }));
    await pending;
    expect(demoOff(store.state)).toBe(true);
    const second = store.load({ usage: () => new Promise((resolve) => (finish = resolve)) });
    store.reset();
    finish(usage({ enabled: true, calls_used: 0, calls_allowed: 3, resets_at: RESET }));
    await second;
    expect(store.state).toBe('unknown');
  });

  it('uses the server number, else the built-in 3', () => {
    const store = createDemoLine(clock().deps);
    store.markExhausted(undefined);
    expect(store.callsAllowed).toBe(3);
    const other = createDemoLine(clock().deps);
    other.reset();
    expect(other.callsAllowed).toBe(3);
  });

  it('remembers the flag and offers the demo from it before usage loads', async () => {
    const c = clock();
    const store = createDemoLine(c.deps);
    expect(store.welcomeOn).toBe(true);
    store.hydrate(false);
    expect(store.welcomeOn).toBe(false);
    await store.load({
      usage: () =>
        Promise.resolve(
          usage({ enabled: true, calls_used: 0, calls_allowed: 3, resets_at: RESET }),
        ),
    });
    expect(store.welcomeOn).toBe(true);
    expect(c.remembered).toEqual([true]);
    store.reset();
    expect(store.welcomeOn).toBe(true);
    store.markUnavailable();
    expect(c.remembered).toEqual([true, false]);
  });
});
