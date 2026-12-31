import type { CallState, PlannedRing } from '@twring/contracts';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import {
  bookLabel,
  choiceOf,
  dayLabel,
  dueAt,
  formatRingTime,
  goodCall,
  plannedLabel,
  timeState,
  usableTime,
  type QuietHours,
} from './planned-ring';

const zone = process.env.TZ;
beforeAll(() => {
  process.env.TZ = 'America/New_York';
});
afterAll(() => {
  if (zone === undefined) delete process.env.TZ;
  else process.env.TZ = zone;
});

const quiet = (start: string, end: string, enabled = true): QuietHours => ({
  enabled,
  start,
  end,
  tz: 'America/New_York',
});
const evening = () => new Date(2027, 0, 1, 18, 42);

describe('the instant a time is', () => {
  it('is the clock time of that day, across a month end', () => {
    expect(dueAt('tomorrow', '09:00', new Date(2027, 0, 31, 23, 59))).toEqual(
      new Date(2027, 1, 1, 9, 0),
    );
    expect(dueAt('today', '20:00', evening())).toEqual(new Date(2027, 0, 1, 20, 0));
  });

  it('stays 9:00 on the day the clocks change', () => {
    // 14 March 2027: clocks go forward in New York, so 9:00 is 23 hours after 9:00.
    const now = new Date(2027, 2, 13, 9, 0);
    const due = dueAt('tomorrow', '09:00', now);
    expect(due.getHours()).toBe(9);
    expect(due.getTime() - now.getTime()).toBe(23 * 60 * 60_000);
  });
});

describe('whether a time can be booked', () => {
  it('refuses the past and the next few minutes', () => {
    const now = evening();
    expect(timeState(new Date(2027, 0, 1, 18, 0), now, null)).toBe('past');
    expect(timeState(now, now, null)).toBe('past');
    expect(timeState(new Date(2027, 0, 1, 18, 45), now, null)).toBe('soon');
    expect(timeState(new Date(2027, 0, 1, 18, 47), now, null)).toBe('ok');
  });

  it('refuses quiet hours over midnight, and only while they are on', () => {
    const now = evening();
    const at = (time: string) => dueAt('tomorrow', time, now);
    const night = quiet('22:00', '09:00');
    expect(timeState(at('08:55'), now, night)).toBe('quiet');
    expect(timeState(at('09:00'), now, night)).toBe('ok');
    expect(timeState(at('23:00'), now, night)).toBe('quiet');
    expect(timeState(at('23:00'), now, quiet('22:00', '09:00', false))).toBe('ok');
  });

  it('starts on 9:00, then on the first preset that works, then on none', () => {
    const now = evening();
    expect(usableTime('tomorrow', now, null)).toBe('09:00');
    expect(usableTime('tomorrow', now, quiet('22:00', '10:00'))).toBe('12:00');
    expect(usableTime('tomorrow', now, quiet('08:30', '10:00'))).toBe('08:00');
    expect(usableTime('tomorrow', now, quiet('00:00', '00:00'))).toBeUndefined();
    expect(usableTime('today', now, null)).toBe('20:00');
    expect(usableTime('today', now, null, '19:15')).toBe('19:15');
    expect(usableTime('today', new Date(2027, 0, 1, 22, 0), null)).toBeUndefined();
  });
});

describe('how a booking reads', () => {
  const planned = (due: Date) => ({ due_at: due.toISOString() }) as PlannedRing;

  it('says the day and the time as the phone writes it', () => {
    const now = evening();
    const due = dueAt('tomorrow', '18:00', now);
    expect(plannedLabel(planned(due), now, 'en-US')).toBe('Tomorrow, 6:00\u00a0PM');
    expect(bookLabel('tomorrow', due, 'en-US')).toBe('Ring me tomorrow, 6:00\u00a0PM');
    expect(formatRingTime(due, 'de-DE')).toBe('18:00');
  });

  it('becomes Today after midnight, and a weekday after a long flight', () => {
    const due = new Date(2027, 0, 2, 9, 0);
    expect(dayLabel(due, new Date(2027, 0, 1, 23, 59))).toBe('Tomorrow');
    expect(dayLabel(due, new Date(2027, 0, 2, 0, 1))).toBe('Today');
    expect(dayLabel(due, new Date(2026, 11, 31, 23, 0), 'en-US')).toBe('Saturday');
  });

  it('opens the picker on what is booked', () => {
    const now = evening();
    expect(choiceOf(new Date(2027, 0, 1, 19, 5), now)).toEqual({ day: 'today', time: '19:05' });
    expect(choiceOf(new Date(2027, 0, 3, 9, 0), now)).toBeUndefined();
  });
});

describe('a good call', () => {
  const ended: CallState = { status: 'ENDED', callId: 'call_1' };
  const good = {
    call: ended,
    connectedAt: 0,
    finishedAt: 30_000,
    demo: false,
    buying: false,
  };
  const failed: CallState = {
    status: 'FAILED',
    callId: 'call_1',
    error: { code: 'NETWORK_LOST', message: 'x', retryable: true },
  };

  it.each([
    ['ended after half a minute', {}, true],
    ['short', { finishedAt: 29_999 }, false],
    ['failed or lost', { call: failed }, false],
    ['never connected', { connectedAt: undefined }, false],
    ['the guide', { demo: true }, false],
    ['out of minutes', { buying: true }, false],
  ])('%s', (_name, change, expected) => {
    expect(goodCall({ ...good, ...change })).toBe(expected);
  });
});
