import { describe, expect, it } from 'vitest';

import type { ConnectorChange } from '../connectors/hub';

import { DROP_ALERT_SUBJECT, DROP_CHECK_MS, DROP_STAY_OFFLINE_MS, DropWatch } from './drop-watch';
import { ALERT_WINDOW_MS } from './event-alerts';

function setup(live: () => number = () => 100) {
  const clock = { ms: 0 };
  const ticks: (() => void)[] = [];
  let cancelled = false;
  const scheduler = {
    now: () => clock.ms,
    setInterval(callback: () => void, ms: number) {
      expect(ms).toBe(DROP_CHECK_MS);
      ticks.push(callback);
      return () => {
        cancelled = true;
      };
    },
  };
  const sent: { subject: string; text: string }[] = [];
  const logged: Record<string, unknown>[] = [];
  const watch = new DropWatch({
    alert: (subject, text) => sent.push({ subject, text }),
    liveCount: live,
    logger: { info: (fields) => logged.push(fields) },
    scheduler,
  });
  /** Moves the clock on, running the check every DROP_CHECK_MS like the real timer. */
  const advance = (ms: number) => {
    const end = clock.ms + ms;
    while (clock.ms + DROP_CHECK_MS <= end) {
      clock.ms += DROP_CHECK_MS;
      for (const tick of ticks) tick();
    }
    clock.ms = end;
  };
  return { watch, sent, logged, clock, advance, isCancelled: () => cancelled };
}

const drop = (
  connectorId: string,
  userId = `user_${connectorId}`,
  reason = 'no_pong',
  onlineMs: number | undefined = 600_000,
): ConnectorChange => ({
  type: 'disconnected',
  connectorId,
  userId,
  reason,
  ...(onlineMs !== undefined && { onlineMs }),
});
const back = (connectorId: string, userId = `user_${connectorId}`): ConnectorChange => ({
  type: 'connected',
  connectorId,
  userId,
});

describe('DropWatch', () => {
  it('a burst of 23 drops that all come back within 40 s does not alert', () => {
    const t = setup();
    for (let n = 0; n < 23; n += 1) t.watch.record(drop(`con_${n}`));
    t.advance(40_000);
    for (let n = 0; n < 23; n += 1) t.watch.record(back(`con_${n}`));
    t.advance(10 * 60_000);
    expect(t.sent).toEqual([]);
  });

  it('6 people whose computers stay offline alert once', () => {
    const t = setup();
    for (let n = 0; n < 6; n += 1) t.watch.record(drop(`con_${n}`));
    for (let n = 6; n < 9; n += 1) t.watch.record(drop(`con_${n}`));
    t.advance(20_000);
    for (let n = 6; n < 9; n += 1) t.watch.record(back(`con_${n}`));
    t.advance(DROP_STAY_OFFLINE_MS - 30_000);
    expect(t.sent).toEqual([]);
    t.advance(ALERT_WINDOW_MS);
    expect(t.sent).toHaveLength(1);
    expect(t.sent[0]!.subject).toBe(DROP_ALERT_SUBJECT);
    expect(t.sent[0]!.text).toContain(
      "6 people's computers dropped and were still offline 2 minutes later",
    );
    expect(t.sent[0]!.text).toContain('Why: 6 stopped answering (a network stall).');
    expect(t.sent[0]!.text).toContain('3 other computers dropped at the same time');
    expect(t.sent[0]!.text).toContain('100 computers are connected now.');
    expect(t.sent[0]!.text).not.toContain(String.fromCharCode(0x2014));
  });

  it('6 computers of one person staying offline do not alert', () => {
    const t = setup();
    for (let n = 0; n < 6; n += 1) t.watch.record(drop(`con_${n}`, 'user_one'));
    t.advance(ALERT_WINDOW_MS);
    expect(t.sent).toEqual([]);
  });

  it('replaced, shutting_down and short-online drops are ignored', () => {
    const t = setup();
    for (let n = 0; n < 10; n += 1) {
      t.watch.record(drop(`con_r${n}`, undefined, 'replaced'));
      t.watch.record(drop(`con_s${n}`, undefined, 'shutting_down'));
      t.watch.record(drop(`con_w${n}`, undefined, 'no_pong', 30_000));
    }
    t.advance(ALERT_WINDOW_MS);
    expect(t.sent).toEqual([]);
    expect(t.logged).toEqual([]);
  });

  it('drops without onlineMs count', () => {
    const t = setup();
    for (let n = 0; n < 6; n += 1) t.watch.record(drop(`con_${n}`, undefined, 'closed', undefined));
    t.advance(DROP_STAY_OFFLINE_MS + DROP_CHECK_MS);
    expect(t.sent).toHaveLength(1);
  });

  it('a computer that reconnects and drops again is judged on its latest drop', () => {
    const t = setup();
    for (let n = 0; n < 6; n += 1) t.watch.record(drop(`con_${n}`));
    t.advance(10_000);
    for (let n = 0; n < 6; n += 1) t.watch.record(back(`con_${n}`));
    t.advance(60_000);
    // Five drop again and stay away; that is 5 people, under the threshold.
    for (let n = 0; n < 5; n += 1) t.watch.record(drop(`con_${n}`));
    t.advance(ALERT_WINDOW_MS);
    expect(t.sent).toEqual([]);
  });

  it('coming back more than 2 minutes after the drop counts as stayed offline', () => {
    const t = setup();
    for (let n = 0; n < 6; n += 1) t.watch.record(drop(`con_${n}`));
    t.advance(DROP_STAY_OFFLINE_MS - 5_000);
    t.clock.ms += 10_000; // no check ran in between
    for (let n = 0; n < 6; n += 1) t.watch.record(back(`con_${n}`));
    t.watch.check();
    expect(t.sent).toHaveLength(1);
  });

  it('after stop nothing alerts or logs, and the timer is cancelled', () => {
    const t = setup();
    for (let n = 0; n < 8; n += 1) t.watch.record(drop(`con_${n}`));
    t.watch.stop();
    expect(t.isCancelled()).toBe(true);
    for (let n = 8; n < 16; n += 1) t.watch.record(drop(`con_${n}`));
    t.clock.ms += ALERT_WINDOW_MS;
    t.watch.check();
    expect(t.sent).toEqual([]);
    expect(t.logged).toEqual([]);
  });

  it('odd input never throws', () => {
    const t = setup();
    expect(() => {
      t.watch.record(null as unknown as ConnectorChange);
      t.watch.record({ type: 'other' } as unknown as ConnectorChange);
      t.watch.record({
        type: 'disconnected',
        connectorId: 'c',
        reason: 5,
      } as unknown as ConnectorChange);
      t.watch.record({ type: 'disconnected', connectorId: 'd' } as unknown as ConnectorChange);
      t.watch.record({ type: 'connected' } as unknown as ConnectorChange);
      t.watch.check();
    }).not.toThrow();
  });

  it('a busy window gets one summary line, without user or computer ids', () => {
    const t = setup();
    for (let n = 0; n < 7; n += 1) t.watch.record(drop(`con_${n}`));
    t.advance(30_000);
    for (let n = 0; n < 5; n += 1) t.watch.record(back(`con_${n}`));
    t.advance(DROP_STAY_OFFLINE_MS);
    t.advance(ALERT_WINDOW_MS);
    expect(t.logged).toEqual([
      {
        event: 'connector_drop_summary',
        window_start: expect.any(String) as unknown,
        drops: 7,
        came_back: 5,
        still_offline: 2,
        live: 100,
      },
    ]);
    expect(JSON.stringify(t.logged)).not.toMatch(/con_|user_/);
  });

  it('a quiet window (under 6 drops) writes no summary', () => {
    const t = setup();
    for (let n = 0; n < 5; n += 1) t.watch.record(drop(`con_${n}`));
    t.advance(ALERT_WINDOW_MS);
    expect(t.logged).toEqual([]);
  });
});

describe('DropWatch share alert (short outage on the server side)', () => {
  /** A server with `total` computers where `down` of them drop for `awayMs`, then all come back. */
  function outage(total: number, down: number, awayMs: number) {
    let live = total;
    const t = setup(() => live);
    for (let n = 0; n < down; n += 1) t.watch.record(drop(`con_${n}`));
    live -= down;
    t.advance(awayMs);
    for (let n = 0; n < down; n += 1) t.watch.record(back(`con_${n}`));
    live += down;
    t.advance(10 * 60_000);
    return t;
  }

  it('most computers dropping alerts once even when all come back within 90 s', () => {
    const t = outage(100, 70, 90_000);
    expect(t.sent).toHaveLength(1);
    expect(t.sent[0]!.subject).toBe(DROP_ALERT_SUBJECT);
    expect(t.sent[0]!.text).toContain('70 of about 100 connected computers (70%)');
    expect(t.sent[0]!.text).toContain('Calls running on them were cut');
  });

  it('a route blip like the measured ones (41% of computers, back in 40 s) does not alert', () => {
    expect(outage(114, 47, 40_000).sent).toEqual([]);
  });

  it('a tiny server (under 10 computers) is not paged by the share rule', () => {
    expect(outage(9, 9, 40_000).sent).toEqual([]);
  });

  it('alerts while computers are still away, counting them in the total', () => {
    let live = 100;
    const t = setup(() => live);
    for (let n = 0; n < 80; n += 1) t.watch.record(drop(`con_${n}`));
    live = 20;
    t.advance(DROP_CHECK_MS);
    expect(t.sent).toHaveLength(1);
    expect(t.sent[0]!.text).toContain('80 of about 100 connected computers (80%)');
    expect(t.sent[0]!.text).toContain('0 of them came back');
    // Still muted when they stay offline past 2 minutes: one email for one outage.
    t.advance(DROP_STAY_OFFLINE_MS);
    expect(t.sent).toHaveLength(1);
  });
});

describe('DropWatch summary window completeness (verifier)', () => {
  it('logs one summary for a busy window even when its first drops resolve before the window ends', async () => {
    const { vi } = await import('vitest');
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-08T00:00:00.000Z'));
    try {
      const { watch, logged, advance } = setup();
      // 6 drops at the window start, all back within 10 s.
      for (let i = 0; i < 6; i += 1) watch.record(drop(`a${i}`));
      advance(10_000);
      for (let i = 0; i < 6; i += 1) watch.record(back(`a${i}`));
      advance(50_000); // t = 60 s, still inside the same 5-minute window
      for (let i = 0; i < 6; i += 1) watch.record(drop(`b${i}`));
      advance(10_000);
      for (let i = 0; i < 6; i += 1) watch.record(back(`b${i}`));
      advance(ALERT_WINDOW_MS);
      const summaries = logged.filter((f) => f.event === 'connector_drop_summary');
      expect(summaries).toHaveLength(1);
      expect(summaries[0]?.drops).toBe(12);
    } finally {
      vi.useRealTimers();
    }
  });
  it('logs a window whose 6 drops came in two small bursts', async () => {
    const { vi } = await import('vitest');
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-08T00:00:00.000Z'));
    try {
      const { watch, logged, advance } = setup();
      for (let i = 0; i < 3; i += 1) watch.record(drop(`a${i}`));
      advance(10_000);
      for (let i = 0; i < 3; i += 1) watch.record(back(`a${i}`));
      advance(50_000);
      for (let i = 0; i < 3; i += 1) watch.record(drop(`b${i}`));
      advance(10_000);
      for (let i = 0; i < 3; i += 1) watch.record(back(`b${i}`));
      advance(ALERT_WINDOW_MS);
      const summaries = logged.filter((f) => f.event === 'connector_drop_summary');
      expect(summaries).toHaveLength(1);
      expect(summaries[0]?.drops).toBe(6);
    } finally {
      vi.useRealTimers();
    }
  });
});
