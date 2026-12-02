/**
 * The testable parts of the load test (load-test.ts): its command line, the production refusal
 * for a remote gateway, the barrier that holds turns until every call of a step has joined, the
 * hold loop of turns with random gaps, and the count of calls live at the same moment.
 */

export interface LoadTestOptions {
  steps: number[];
  turnsPerCall: number;
  port: number;
  /** Drive this gateway instead of starting a local child (remote mode). */
  gatewayUrl?: string;
  /** Local child: where its log is written. Remote mode: a copy of the remote log, if any. */
  gatewayLog?: string;
  /** Hold mode: after the barrier, repeat turns until this many ms have passed. */
  holdMs?: number;
  /** Hold mode: random silence between turns, inclusive range in ms. */
  gapMs: readonly [number, number];
  /** Pause between steps. */
  restMs: number;
}

export class UsageError extends Error {
  readonly code = 'load_test_usage';
}

export const DEFAULT_REST_MS = 5000;
export const DEFAULT_GAP_MS: readonly [number, number] = [5000, 15_000];

function value(argv: readonly string[], name: string): string | undefined {
  const index = argv.indexOf(`--${name}`);
  if (index === -1) return undefined;
  const next = argv[index + 1];
  if (next === undefined || next.startsWith('--')) {
    throw new UsageError(`--${name} needs a value`);
  }
  return next;
}

function seconds(argv: readonly string[], name: string, min: number): number | undefined {
  const raw = value(argv, name);
  if (raw === undefined) return undefined;
  const n = Number(raw);
  if (!/^\d+(\.\d+)?$/.test(raw) || !Number.isFinite(n) || n < min) {
    throw new UsageError(`--${name} must be a number of seconds, at least ${min}`);
  }
  return Math.round(n * 1000);
}

function integer(argv: readonly string[], name: string, fallback: number, min: number): number {
  const raw = value(argv, name);
  if (raw === undefined) return fallback;
  if (!/^\d+$/.test(raw) || Number(raw) < min) {
    throw new UsageError(`--${name} must be a whole number, at least ${min}`);
  }
  return Number(raw);
}

/** Refuses a gateway URL that is not plain http(s) or looks like production. */
export function checkGatewayUrl(raw: string): string {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new UsageError(`--gateway-url is not a URL: ${raw}`);
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new UsageError('--gateway-url must be http or https');
  }
  if (isProductionHost(url.hostname)) {
    throw new UsageError(
      `Refusing to load-test ${url.hostname}: it looks like production. Use a test gateway.`,
    );
  }
  return url.origin;
}

/** twring.com and its names are production, except staging ones. */
export function isProductionHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/\.$/, '');
  if (host !== 'twring.com' && !host.endsWith('.twring.com')) return false;
  return !/^staging[.-]/.test(host);
}

export function parseLoadTestArgs(argv: readonly string[]): LoadTestOptions {
  const calls = value(argv, 'calls') ?? '1';
  const steps = calls.split(',').map((n) => n.trim());
  if (steps.some((n) => !/^\d+$/.test(n) || Number(n) < 1)) {
    throw new UsageError('--calls must be whole numbers above 0, comma separated');
  }
  const gatewayUrlRaw = value(argv, 'gateway-url');
  const gapRaw = value(argv, 'gap-seconds');
  let gapMs = DEFAULT_GAP_MS;
  if (gapRaw !== undefined) {
    const match = /^(\d+(?:\.\d+)?)-(\d+(?:\.\d+)?)$/.exec(gapRaw);
    const low = Number(match?.[1]);
    const high = Number(match?.[2]);
    if (!match || low > high) {
      throw new UsageError('--gap-seconds must be a range like 5-15 (low first)');
    }
    gapMs = [Math.round(low * 1000), Math.round(high * 1000)];
  }
  const holdMs = seconds(argv, 'hold-seconds', 1);
  if (gapRaw !== undefined && holdMs === undefined) {
    throw new UsageError('--gap-seconds only applies with --hold-seconds');
  }
  const gatewayLog = value(argv, 'gateway-log');
  return {
    steps: steps.map(Number),
    turnsPerCall: integer(argv, 'turns', 3, 1),
    port: integer(argv, 'port', 8099, 1),
    ...(gatewayUrlRaw !== undefined && { gatewayUrl: checkGatewayUrl(gatewayUrlRaw) }),
    ...(gatewayLog !== undefined && { gatewayLog }),
    ...(holdMs !== undefined && { holdMs }),
    gapMs,
    restMs: seconds(argv, 'rest-seconds', 0) ?? DEFAULT_REST_MS,
  };
}

// --- timing --------------------------------------------------------------------------------

export interface Clock {
  now: () => number;
  /** Resolves after `ms`, or early (without throwing) when `signal` aborts. */
  sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
}

export const realClock: Clock = {
  now: () => Date.now(),
  sleep: (ms, signal) =>
    new Promise<void>((resolve) => {
      if (signal?.aborted) return resolve();
      const done = () => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', done);
        resolve();
      };
      const timer = setTimeout(done, ms);
      signal?.addEventListener('abort', done, { once: true });
    }),
};

/** Opens once `expected` parties have arrived (joined, or failed to join). */
export class Barrier {
  private arrived = 0;
  private release!: () => void;
  readonly opened: Promise<void>;

  constructor(private readonly expected: number) {
    this.opened = new Promise<void>((resolve) => (this.release = resolve));
    if (expected <= 0) this.release();
  }

  arrive(): void {
    this.arrived += 1;
    if (this.arrived === this.expected) this.release();
  }

  /**
   * Waits for the barrier, but no longer than `timeoutMs`, so one call whose join hangs cannot
   * hold every other call of the step forever. True when the barrier opened in time. Gives up
   * early (false) when `signal` aborts.
   */
  async wait(timeoutMs: number, clock: Clock = realClock, signal?: AbortSignal): Promise<boolean> {
    const stop = new AbortController();
    const onAbort = () => stop.abort();
    signal?.addEventListener('abort', onAbort, { once: true });
    if (signal?.aborted) stop.abort();
    let opened = false;
    await Promise.race([
      this.opened.then(() => {
        opened = true;
      }),
      clock.sleep(timeoutMs, stop.signal),
    ]);
    signal?.removeEventListener('abort', onAbort);
    stop.abort();
    return opened;
  }
}

/** A join that throws (gateway unreachable, malformed reply) reads as a failed join. */
export async function settleJoin<R extends { ok: boolean }>(
  join: () => Promise<R>,
): Promise<R | { ok: false; reason: string }> {
  try {
    return await join();
  } catch (error) {
    return { ok: false, reason: `join_error: ${error instanceof Error ? error.message : 'error'}` };
  }
}

/** Calls live right now, and the most there were at once. */
export class LiveCalls {
  private live = 0;
  private highest = 0;

  up(): void {
    this.live += 1;
    this.highest = Math.max(this.highest, this.live);
  }

  down(): void {
    this.live = Math.max(0, this.live - 1);
  }

  get current(): number {
    return this.live;
  }

  get peak(): number {
    return this.highest;
  }
}

export function randomGap([low, high]: readonly [number, number], random = Math.random): number {
  return Math.round(low + random() * (high - low));
}

/**
 * Hold mode for one call: from now until `holdMs` has passed, wait a random gap and run a turn,
 * again and again. A turn that fails ends the hold with its reason. Stops early on `signal`.
 */
export async function holdTurns(options: {
  holdMs: number;
  gapMs: readonly [number, number];
  turn: (index: number) => Promise<{ ok: true } | { ok: false; reason: string }>;
  clock?: Clock;
  random?: () => number;
  signal?: AbortSignal;
}): Promise<{ ok: true; turns: number } | { ok: false; reason: string; turns: number }> {
  const clock = options.clock ?? realClock;
  const until = clock.now() + options.holdMs;
  let turns = 0;
  while (!options.signal?.aborted) {
    const gap = randomGap(options.gapMs, options.random);
    if (clock.now() + gap >= until) {
      await clock.sleep(Math.max(0, until - clock.now()), options.signal);
      break;
    }
    await clock.sleep(gap, options.signal);
    if (options.signal?.aborted) break;
    const result = await options.turn(turns);
    if (!result.ok) return { ok: false, reason: result.reason, turns };
    turns += 1;
  }
  return { ok: true, turns };
}

// --- the one-call baseline -----------------------------------------------------------------

/**
 * Whether the one-call baseline lets the run go on. Without gateway timing (remote mode with no
 * copy of its log) the gateway's reply time is not judged, so its absence is not a failure.
 */
export function baselineFailure(
  baseline: { failedCalls: number; turns: number; serverReplyP95?: number },
  gatewayTimingExpected: boolean,
): string | undefined {
  if (baseline.failedCalls > 0) return 'the one-call baseline call failed';
  if (baseline.turns === 0) return 'the one-call baseline had no reply';
  if (!gatewayTimingExpected) return undefined;
  if (baseline.serverReplyP95 === undefined || !Number.isFinite(baseline.serverReplyP95)) {
    return 'the one-call baseline has no gateway reply time in the log';
  }
  return undefined;
}
