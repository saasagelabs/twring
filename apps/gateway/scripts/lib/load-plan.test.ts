import { afterEach, describe, expect, it, vi } from 'vitest';

import { summarize } from '../load-test-report';

import {
  Barrier,
  DEFAULT_REST_MS,
  LiveCalls,
  UsageError,
  baselineFailure,
  checkGatewayUrl,
  holdTurns,
  parseLoadTestArgs,
  realClock,
} from './load-plan';

describe('load test flags', () => {
  it('keeps the old defaults when no new flag is given', () => {
    expect(parseLoadTestArgs([])).toEqual({
      steps: [1],
      turnsPerCall: 3,
      port: 8099,
      gapMs: [5000, 15_000],
      restMs: DEFAULT_REST_MS,
    });
    expect(parseLoadTestArgs(['--calls', '4,8', '--turns', '2'])).toMatchObject({
      steps: [4, 8],
      turnsPerCall: 2,
    });
  });

  it('reads the remote and hold flags', () => {
    const options = parseLoadTestArgs([
      '--gateway-url',
      'https://gw.example.test/',
      '--calls',
      '10,25',
      '--hold-seconds',
      '180',
      '--gap-seconds',
      '5-15',
      '--rest-seconds',
      '120',
      '--gateway-log',
      'copy.log',
    ]);
    expect(options).toMatchObject({
      gatewayUrl: 'https://gw.example.test',
      gatewayLog: 'copy.log',
      steps: [10, 25],
      holdMs: 180_000,
      gapMs: [5000, 15_000],
      restMs: 120_000,
    });
  });

  it.each([
    [['--calls', '0']],
    [['--calls', '4,x']],
    [['--turns', '0']],
    [['--hold-seconds', 'abc']],
    [['--hold-seconds', '0']],
    [['--hold-seconds']],
    [['--hold-seconds', '--calls', '2']],
    [['--hold-seconds', '60', '--gap-seconds', '15-5']],
    [['--hold-seconds', '60', '--gap-seconds', '5']],
    [['--gap-seconds', '5-15']],
    [['--rest-seconds', '-1']],
    [['--gateway-url', 'not a url']],
    [['--gateway-url', 'ftp://gw.example.test']],
  ])('refuses %j', (argv) => {
    expect(() => parseLoadTestArgs(argv)).toThrow(UsageError);
  });
});

describe('the production refusal for --gateway-url', () => {
  it.each([
    'https://api.twring.com',
    'https://API.twring.com.',
    'https://twring.com',
    'https://www.twring.com',
  ])('refuses %s', (url) => {
    expect(() => checkGatewayUrl(url)).toThrow(/production/);
  });

  it.each(['https://staging.twring.com', 'http://10.0.0.5:8080', 'https://gw.example.test'])(
    'allows %s',
    (url) => {
      expect(checkGatewayUrl(url)).toBe(new URL(url).origin);
    },
  );
});

describe('the barrier and the hold loop', () => {
  afterEach(() => vi.useRealTimers());

  it('opens only when every call has arrived', async () => {
    const barrier = new Barrier(3);
    let open = false;
    void barrier.opened.then(() => (open = true));
    barrier.arrive();
    barrier.arrive();
    await Promise.resolve();
    expect(open).toBe(false);
    barrier.arrive();
    await barrier.opened;
    expect(open).toBe(true);
  });

  it('repeats turns with gaps until the hold ends', async () => {
    vi.useFakeTimers();
    const clock = { now: () => Date.now(), sleep: realClock.sleep };
    const turnTimes: number[] = [];
    const start = Date.now();
    const held = holdTurns({
      holdMs: 60_000,
      gapMs: [10_000, 10_000],
      clock,
      turn: async () => {
        turnTimes.push(Date.now() - start);
        await clock.sleep(2000); // the reply
        return { ok: true };
      },
    });
    await vi.advanceTimersByTimeAsync(70_000);
    await expect(held).resolves.toEqual({ ok: true, turns: 5 });
    expect(turnTimes).toEqual([10_000, 22_000, 34_000, 46_000, 58_000]);
  });

  it('ends the hold with the reason of a failed turn', async () => {
    vi.useFakeTimers();
    const held = holdTurns({
      holdMs: 60_000,
      gapMs: [1000, 1000],
      clock: { now: () => Date.now(), sleep: realClock.sleep },
      turn: (index) =>
        Promise.resolve(index === 1 ? { ok: false, reason: 'no_reply' } : { ok: true }),
    });
    await vi.advanceTimersByTimeAsync(5000);
    await expect(held).resolves.toEqual({ ok: false, reason: 'no_reply', turns: 1 });
  });

  it('stops early when aborted', async () => {
    vi.useFakeTimers();
    const abort = new AbortController();
    const turn = vi.fn(() => Promise.resolve({ ok: true } as const));
    const held = holdTurns({
      holdMs: 600_000,
      gapMs: [5000, 15_000],
      random: () => 0.5,
      clock: { now: () => Date.now(), sleep: realClock.sleep },
      turn,
      signal: abort.signal,
    });
    await vi.advanceTimersByTimeAsync(25_000);
    abort.abort();
    await expect(held).resolves.toEqual({ ok: true, turns: 2 });
    expect(turn).toHaveBeenCalledTimes(2);
  });
});

describe('peak live calls', () => {
  it('records the most calls live at the same moment', () => {
    const live = new LiveCalls();
    live.up();
    live.up();
    live.down();
    live.up();
    live.up();
    live.down();
    live.down();
    expect(live.peak).toBe(3);
    expect(live.current).toBe(1);
  });
});

describe('the one-call baseline in remote mode', () => {
  const report = summarize(
    [{ callIndex: 0, replyMs: 900, maxGapMs: 20 }],
    [],
    [{ callIndex: 0, ok: true }],
    { judgeCpu: false },
  );

  it('does not abort without a gateway log', () => {
    expect(report.serverReplyP95).toBeUndefined();
    expect(baselineFailure(report, false)).toBeUndefined();
    expect(report.notes).toContain(
      'gateway CPU not judged: it runs on another machine, read pidstat there',
    );
  });

  it('still aborts when gateway timing was expected and is missing, or the call failed', () => {
    expect(baselineFailure(report, true)).toMatch(/no gateway reply time/);
    expect(baselineFailure({ ...report, failedCalls: 1 }, false)).toMatch(/call failed/);
    expect(baselineFailure({ ...report, turns: 0 }, false)).toMatch(/no reply/);
  });
});
