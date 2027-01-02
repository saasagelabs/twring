import type { MeUsageResponse } from '@twring/contracts';
import { describe, expect, it } from 'vitest';

import { ApiError } from '../api/client';
import { apiErrorCopy } from '../api/errors';
import { callError } from '../call/controller';

import {
  usageRowCopy,
  dailyLimitMessage,
  DEMO_UNAVAILABLE_MESSAGE,
  demoExhaustedA11yLabel,
  demoBackPhrase,
  demoLimitMessage,
  demoMonthLimitMessage,
  isDemoMonthLimit,
  nextUtcMidnight,
  resetPhrase,
  usageResetLine,
  usageSummary,
} from './copy';

/** Fixed formatter: the test must not depend on the machine's locale or time zone. */
const hhmm = (date: Date) => date.toISOString().slice(11, 16);

const USAGE: MeUsageResponse = {
  day: '2026-09-30',
  resets_at: '2026-10-01T00:00:00.000Z',
  call_seconds_used: 750,
  call_seconds_allowed: 3600,
  calls_used: 3,
  calls_allowed: 50,
};

describe('daily limit copy', () => {
  it('says the time is used up and when it resets', () => {
    const now = new Date(2026, 8, 30, 10, 0);
    const resetsAt = new Date(2026, 8, 30, 17, 30);
    expect(dailyLimitMessage(resetsAt, now, hhmm)).toBe(
      `You've used today's calling time. It resets at ${hhmm(resetsAt)}.`,
    );
    const tomorrow = new Date(2026, 9, 1, 5, 30);
    expect(resetPhrase(tomorrow, now, hhmm)).toBe(`It resets tomorrow at ${hhmm(tomorrow)}.`);
  });

  it('names the day when the calling time comes back later than tomorrow', () => {
    const resetsAt = new Date('2027-01-01T00:00:00Z');
    const day = resetsAt.toLocaleDateString(undefined, { day: 'numeric', month: 'long' });
    expect(dailyLimitMessage(resetsAt, new Date('2026-12-30T00:01:00Z'), hhmm)).toBe(
      `You've used this month's calling time. It comes back on ${day}.`,
    );
  });

  it('falls back to the next UTC midnight when the server did not say', () => {
    const now = new Date('2026-09-30T12:00:00Z');
    expect(nextUtcMidnight(now).toISOString()).toBe('2026-10-01T00:00:00.000Z');
    expect(dailyLimitMessage(undefined, now, hhmm)).toContain('00:00');
    expect(dailyLimitMessage(new Date('nonsense'), now, hhmm)).toContain('00:00');
  });

  it('maps the API code to plain copy with the reset time', () => {
    const copy = apiErrorCopy(
      new ApiError('http', 'daily_limit_reached', 'req-1', new Date('2026-10-01T00:00:00Z')),
    );
    expect(copy.message).toMatch(/^You've used today's calling time\. It resets (tomorrow )?at /);
    expect(copy.retryable).toBe(false);
  });

  it('has call failure copy for DAILY_LIMIT_REACHED', () => {
    expect(callError('DAILY_LIMIT_REACHED')).toMatchObject({
      code: 'DAILY_LIMIT_REACHED',
      retryable: false,
    });
    expect(callError('DAILY_LIMIT_REACHED', 'call_1', 'custom').message).toBe('custom');
  });
});

describe('usage summary', () => {
  it('shows used against allowed', () => {
    expect(usageSummary(USAGE)).toBe('12 of 60 minutes used today · 3 of 50 calls');
  });

  it('shows plain counts when unlimited, with no reset line', () => {
    const unlimited = { ...USAGE, call_seconds_allowed: null, calls_allowed: null, calls_used: 1 };
    expect(usageSummary(unlimited)).toBe('12 minutes used today · 1 call');
    expect(usageResetLine(unlimited)).toBeUndefined();
  });

  it('says when it resets, and that it is used up once it is', () => {
    const now = new Date('2026-09-30T12:00:00Z');
    expect(usageResetLine(USAGE, now, hhmm)).toMatch(/^It resets /);
    expect(usageResetLine({ ...USAGE, calls_used: 50 }, now, hhmm)).toMatch(
      /^You've used today's calling time\./,
    );
  });
});

describe('demo line copy', () => {
  const now = new Date(2026, 8, 30, 10, 0);
  const lower = (date: Date) =>
    `${date.getHours()}:${String(date.getMinutes()).padStart(2, '0')} AM`;

  it('says when the demo is back, today or tomorrow, in lower case', () => {
    expect(demoBackPhrase(new Date(2026, 8, 30, 17, 30), now, lower)).toBe('at 17:30 am');
    expect(demoBackPhrase(new Date(2026, 9, 1, 5, 30), now, lower)).toBe('tomorrow at 5:30 am');
    expect(demoBackPhrase(undefined, now, lower)).toBe('tomorrow');
    expect(demoBackPhrase(new Date('nope'), now, lower)).toBe('tomorrow');
  });

  it('matches the demo limit copy exactly', () => {
    expect(demoLimitMessage(new Date(2026, 8, 30, 17, 30), now, lower)).toBe(
      "You've used today's 3 Twring guide calls. They're back at 17:30 am.",
    );
    expect(demoLimitMessage(new Date(2026, 9, 1, 5, 30), now, lower)).toBe(
      "You've used today's 3 Twring guide calls. They're back tomorrow at 5:30 am.",
    );
    expect(demoLimitMessage(undefined, now, lower)).toBe(
      "You've used today's 3 Twring guide calls. They're back tomorrow.",
    );
    expect(DEMO_UNAVAILABLE_MESSAGE).toBe(
      "The Twring guide isn't available right now. Connect your own agent to keep talking.",
    );
  });

  it('names the month when the month is used up', () => {
    expect(isDemoMonthLimit("You've had this month's 10 demo calls. Connect your own agent.")).toBe(
      true,
    );
    expect(isDemoMonthLimit("You've had today's 3 demo calls. Connect your own agent.")).toBe(
      false,
    );
    expect(isDemoMonthLimit(undefined)).toBe(false);
    expect(demoMonthLimitMessage(new Date(2026, 9, 31, 17, 0), now, lower)).toBe(
      "You've used this month's 10 Twring guide calls. They're back on 31 October.",
    );
    expect(demoMonthLimitMessage(new Date(2026, 10, 1, 5, 30), now, lower)).toBe(
      "You've used this month's 10 Twring guide calls. They're back on 1 November.",
    );
    expect(demoMonthLimitMessage(new Date(2026, 9, 1, 5, 30), now, lower)).toBe(
      "You've used this month's 10 Twring guide calls. They're back tomorrow at 5:30 am.",
    );
    expect(demoMonthLimitMessage(undefined, now, lower)).toBe(
      "You've used this month's 10 Twring guide calls. They're back next month.",
    );
  });

  it('labels the exhausted row for a screen reader', () => {
    expect(demoExhaustedA11yLabel('tomorrow at 5:30 am')).toBe(
      'Twring guide. Guide calls are back tomorrow at 5:30 am. Connect your own agent.',
    );
    expect(demoLimitMessage(undefined, now, lower, 5)).toBe(
      "You've used today's 5 Twring guide calls. They're back tomorrow.",
    );
  });
});

describe('usage row copy', () => {
  const plan = {
    billing: 'on',
    id: 'free',
    period_seconds_allowed: 900,
    period_seconds_used: 180,
    period_resets_at: '2027-03-01T00:00:00.000Z',
    day_seconds_allowed: null,
    day_seconds_used: 0,
    topup_seconds: 0,
    seconds_left: 720,
    offering: 'default',
    can_buy_topup: false,
    paywall: true,
    storage_bytes_allowed: 100_000_000,
    trial_available: false,
  } as const;

  it("billing off: today's calling, as before", () => {
    const now = new Date(2026, 8, 30, 10, 0);
    expect(usageRowCopy(USAGE, now, hhmm)).toEqual({
      label: "Today's calling",
      value: `12 of 60 minutes used today · 3 of 50 calls\n${usageResetLine(USAGE, now, hhmm)}`,
    });
  });

  it('billing on: the voice minutes left, not a daily count', () => {
    expect(usageRowCopy({ ...USAGE, plan })).toEqual({
      label: 'Voice minutes',
      value: '12 of 15 voice minutes left. Back on 1 March.',
    });
  });

  it('billing in shadow looks exactly as today', () => {
    expect(usageRowCopy({ ...USAGE, plan: { ...plan, billing: 'shadow' } }).label).toBe(
      "Today's calling",
    );
  });
});
