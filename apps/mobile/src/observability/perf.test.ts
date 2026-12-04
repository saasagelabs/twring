import { beforeEach, expect, it, vi } from 'vitest';

beforeEach(() => {
  vi.resetModules();
  vi.useFakeTimers();
  vi.setSystemTime(1_000);
});

it('records open time once, with when each part became ready', async () => {
  const perf = await import('./perf');
  const sink = vi.fn();
  perf.setPerfSink(sink);
  vi.setSystemTime(1_300);
  perf.startupMark('fonts');
  vi.setSystemTime(1_500);
  perf.startupMark('auth');
  perf.startupMark('auth'); // the first time counts
  vi.setSystemTime(1_700);
  perf.startupMark('access');
  vi.setSystemTime(1_900);
  perf.startupDone();
  perf.startupDone();
  expect(sink).toHaveBeenCalledOnce();
  expect(sink).toHaveBeenCalledWith({
    name: 'perf.open_ms',
    ms: 900,
    parts: { fonts: 300, auth: 500, access: 700 },
  });
  expect(perf.lastPerf('perf.open_ms')?.ms).toBe(900);
});

it('keeps the last call connect time and never throws from a broken sink', async () => {
  const perf = await import('./perf');
  perf.setPerfSink(() => {
    throw new Error('sink down');
  });
  expect(() => perf.recordPerf({ name: 'perf.call_connect_ms', ms: 812 })).not.toThrow();
  expect(perf.lastPerf('perf.call_connect_ms')).toEqual({ name: 'perf.call_connect_ms', ms: 812 });
});

it('ignores negative or non-finite times', async () => {
  const perf = await import('./perf');
  perf.recordPerf({ name: 'perf.call_connect_ms', ms: Number.NaN });
  perf.recordPerf({ name: 'perf.call_connect_ms', ms: -5 });
  expect(perf.lastPerf('perf.call_connect_ms')).toBeUndefined();
});
