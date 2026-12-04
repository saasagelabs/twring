import { describe, expect, it, vi } from 'vitest';

import { MemoryCollection, type Collection } from '../store/collection';

import { LivekitMonth, type LivekitMonthRow } from './livekit-month';

function setup(limitMinutes: number, start = '2026-11-10T12:00:00Z') {
  let now = new Date(start);
  const rows = new MemoryCollection<LivekitMonthRow>();
  const alerts: { share: number; used: number; limit: number }[] = [];
  const month = new LivekitMonth({
    rows,
    limitMinutes,
    onThreshold: (share, used, limit) => {
      alerts.push({ share, used, limit });
      return Promise.resolve(true);
    },
    now: () => now,
  });
  return { rows, alerts, month, setNow: (iso: string) => (now = new Date(iso)) };
}

describe('LivekitMonth', () => {
  it('counts two participant seconds per connected gateway second', async () => {
    const { rows, month } = setup(5000);
    await month.addCall(60);
    await month.addCall(30.5);
    expect(await rows.read()).toEqual([{ month: '2026-11', participant_s: 181, alerted: [] }]);
  });

  it('starts a new month at 0 and keeps only this month and the last', async () => {
    const { rows, month, setNow } = setup(5000, '2026-10-31T23:00:00Z');
    await month.addCall(60);
    setNow('2026-11-01T00:10:00Z');
    await month.addCall(10);
    setNow('2026-12-02T00:00:00Z');
    await month.addCall(5);
    expect(await rows.read()).toEqual([
      { month: '2026-11', participant_s: 20, alerted: [] },
      { month: '2026-12', participant_s: 10, alerted: [] },
    ]);
  });

  it('alerts once at 70%, once at 90% and once at 100% each month', async () => {
    const { alerts, month } = setup(100);
    await month.addCall(30 * 60); // 60 participant minutes
    expect(alerts).toEqual([]);
    await month.addCall(6 * 60); // 72
    await month.addCall(60); // 74
    expect(alerts).toEqual([{ share: 70, used: 72, limit: 100 }]);
    await month.addCall(9 * 60); // 92
    await month.addCall(5 * 60); // 102
    await month.addCall(60);
    expect(alerts.map((a) => a.share)).toEqual([70, 90, 100]);
  });

  it('sends only the highest threshold crossed by one call', async () => {
    const { alerts, month } = setup(100);
    await month.addCall(46 * 60);
    expect(alerts.map((a) => a.share)).toEqual([90]);
  });

  it('does not repeat an alert after a restart', async () => {
    const first = setup(100);
    await first.month.addCall(36 * 60);
    expect(first.alerts).toHaveLength(1);
    const alerts: number[] = [];
    const again = new LivekitMonth({
      rows: first.rows,
      limitMinutes: 100,
      onThreshold: (share) => {
        alerts.push(share);
        return Promise.resolve(true);
      },
      now: () => new Date('2026-11-11T00:00:00Z'),
    });
    await again.addCall(60);
    expect(alerts).toEqual([]);
  });

  it('with the setting at 0 sends nothing and writes nothing', async () => {
    const update = vi.fn();
    const rows = { read: vi.fn(), update } as unknown as Collection<LivekitMonthRow>;
    const onThreshold = vi.fn();
    const month = new LivekitMonth({ rows, limitMinutes: 0, onThreshold });
    await month.addCall(600);
    expect(update).not.toHaveBeenCalled();
    expect(onThreshold).not.toHaveBeenCalled();
  });

  it('ignores calls where the gateway never connected', async () => {
    const { rows, month } = setup(100);
    await month.addCall(0);
    expect(await rows.read()).toEqual([]);
  });

  it('a throwing alert does not fail the count and is tried again', async () => {
    const rows = new MemoryCollection<LivekitMonthRow>();
    const month = new LivekitMonth({
      rows,
      limitMinutes: 1,
      onThreshold: () => {
        throw new Error('mail down');
      },
      now: () => new Date('2026-11-10T12:00:00Z'),
    });
    await expect(month.addCall(60)).resolves.toBeUndefined();
    expect(await rows.read()).toEqual([{ month: '2026-11', participant_s: 120, alerted: [] }]);
  });

  it('a failed send is retried on the next call end, then not again', async () => {
    const rows = new MemoryCollection<LivekitMonthRow>();
    const sends: { share: number; ok: boolean }[] = [];
    let ok = false;
    const retrying = new LivekitMonth({
      rows,
      limitMinutes: 100,
      onThreshold: (share) => {
        sends.push({ share, ok });
        return Promise.resolve(ok);
      },
      now: () => new Date('2026-11-10T12:00:00Z'),
    });
    await retrying.addCall(36 * 60); // 72%: send fails
    expect(await rows.read()).toEqual([{ month: '2026-11', participant_s: 4320, alerted: [] }]);
    ok = true;
    await retrying.addCall(60); // 74%: retried and sent
    await retrying.addCall(60); // 76%: already told
    expect(sends).toEqual([
      { share: 70, ok: false },
      { share: 70, ok: true },
    ]);
    expect((await rows.read())[0]?.alerted).toEqual([70]);
  });

  it('without an alert sender keeps counting and marks nothing', async () => {
    const rows = new MemoryCollection<LivekitMonthRow>();
    const quiet = new LivekitMonth({
      rows,
      limitMinutes: 1,
      now: () => new Date('2026-11-10T12:00:00Z'),
    });
    await quiet.addCall(60);
    expect(await rows.read()).toEqual([{ month: '2026-11', participant_s: 120, alerted: [] }]);
    const alerts: number[] = [];
    const told = new LivekitMonth({
      rows,
      limitMinutes: 1,
      onThreshold: (share) => {
        alerts.push(share);
        return Promise.resolve(true);
      },
      now: () => new Date('2026-11-10T12:00:00Z'),
    });
    await told.addCall(1);
    expect(alerts).toEqual([100]);
    expect((await rows.read())[0]?.alerted).toEqual([70, 90, 100]);
  });
});
