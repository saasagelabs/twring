/**
 * App-feel timings (redesign spec section 6). No personal data: names and milliseconds only.
 * Open time is from this module's first load (JS start), so native start-up before JS is not in it.
 */
export type PerfName = 'perf.open_ms' | 'perf.call_connect_ms';

export interface PerfSample {
  name: PerfName;
  ms: number;
  parts?: Record<string, number>;
}

export const PERF_BOOT_MS = Date.now();

const last = new Map<PerfName, PerfSample>();
let sink: (sample: PerfSample) => void = () => undefined;
const parts: Record<string, number> = {};
let opened = false;

export function setPerfSink(next: (sample: PerfSample) => void): void {
  sink = next;
}

export function recordPerf(sample: PerfSample): void {
  if (!Number.isFinite(sample.ms) || sample.ms < 0) return;
  last.set(sample.name, sample);
  try {
    sink(sample);
  } catch {
    // Measuring must never break the app.
  }
}

export function lastPerf(name: PerfName): PerfSample | undefined {
  return last.get(name);
}

export function startupMark(part: 'auth' | 'access' | 'fonts'): void {
  if (opened || parts[part] !== undefined) return;
  parts[part] = Date.now() - PERF_BOOT_MS;
}

export function startupDone(): void {
  if (opened) return;
  opened = true;
  recordPerf({ name: 'perf.open_ms', ms: Date.now() - PERF_BOOT_MS, parts: { ...parts } });
}
