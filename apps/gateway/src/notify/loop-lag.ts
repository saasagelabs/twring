import { monitorEventLoopDelay } from 'node:perf_hooks';

/**
 * Logs when the gateway's event loop stalls. A blocked loop misses heartbeat pongs and looks like
 * a network drop from the outside, so this line tells the two apart. Warn level (40) only, below
 * the "server errors" alert (50): a stall is a clue, not an emergency.
 */

export const LOOP_LAG_THRESHOLD_MS = 1_000;
export const LOOP_LAG_INTERVAL_MS = 10_000;

/** The slice of node's event loop delay histogram this uses (values in nanoseconds). */
export interface LoopDelayHistogram {
  readonly max: number;
  readonly mean: number;
  percentile(percentile: number): number;
  enable(): boolean;
  disable(): boolean;
  reset(): void;
}

export interface LoopLagOptions {
  logger: { warn(fields: Record<string, unknown>, message?: string): void };
  thresholdMs?: number;
  intervalMs?: number;
  /** Makes the histogram (tests pass a fake). */
  histogram?: () => LoopDelayHistogram;
}

const toMs = (nanoseconds: number) => Math.round(nanoseconds / 1e6);

/** Starts watching; returns stop. The timer never holds the process open. */
export function watchEventLoopLag(options: LoopLagOptions): () => void {
  const thresholdMs = options.thresholdMs ?? LOOP_LAG_THRESHOLD_MS;
  const histogram = (options.histogram ?? (() => monitorEventLoopDelay({ resolution: 20 })))();
  histogram.enable();
  const timer = setInterval(() => {
    try {
      const maxMs = toMs(histogram.max);
      if (maxMs >= thresholdMs) {
        options.logger.warn(
          {
            event: 'event_loop_lag',
            max_ms: maxMs,
            p99_ms: toMs(histogram.percentile(99)),
            mean_ms: toMs(histogram.mean),
          },
          'event loop lag',
        );
      }
      histogram.reset();
    } catch {
      // Watching must never break the gateway.
    }
  }, options.intervalMs ?? LOOP_LAG_INTERVAL_MS);
  timer.unref();
  return () => {
    clearInterval(timer);
    histogram.disable();
  };
}
