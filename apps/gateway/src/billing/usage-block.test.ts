import { meUsagePlanSchema } from '@twring/contracts';
import { describe, expect, it } from 'vitest';

import type { Standing } from './meter';
import { planBlock } from './usage-block';

const extra = { founding: false, trialAvailable: false };

describe('planBlock', () => {
  it('Free: the month bucket, its reset and the default offering', () => {
    const s: Standing = {
      plan: {
        id: 'free',
        period: {
          key: 'm:2027-02',
          startsAt: new Date('2027-02-01T00:00:00Z'),
          endsAt: new Date('2027-03-01T00:00:00Z'),
        },
      },
      periodUsed: 120.7,
      dayUsed: 60.2,
      topup: 0,
      secondsLeft: 779,
    };
    const block = meUsagePlanSchema.parse(planBlock('on', s, extra));
    expect(block).toEqual({
      billing: 'on',
      id: 'free',
      period_seconds_allowed: 900,
      period_seconds_used: 120,
      period_resets_at: '2027-03-01T00:00:00.000Z',
      day_seconds_allowed: null,
      day_seconds_used: 60,
      topup_seconds: 0,
      seconds_left: 779,
      offering: 'default',
      can_buy_topup: false,
      paywall: true,
      storage_bytes_allowed: block.storage_bytes_allowed,
      trial_available: false,
    });
  });

  it('Plus from a store: founding offering, top-ups and where to manage it', () => {
    const s: Standing = {
      plan: {
        id: 'plus',
        period: {
          key: 'p:2027-02-05T00:00:00.000Z',
          startsAt: new Date('2027-02-05T00:00:00Z'),
          endsAt: new Date('2027-03-05T00:00:00Z'),
        },
      },
      periodUsed: 0,
      dayUsed: 0,
      topup: 6000,
      secondsLeft: 13200,
    };
    const block = planBlock('on', s, {
      founding: true,
      trialAvailable: false,
      store: 'play_store',
    });
    expect(block).toMatchObject({
      offering: 'founding',
      can_buy_topup: true,
      store: 'play_store',
      topup_seconds: 6000,
      storage_bytes_allowed: 1024 * 1024 * 1024,
    });
  });

  it('trial and tester carry their end, the testers hide the paywall', () => {
    const trial = planBlock(
      'shadow',
      {
        plan: { id: 'trial', period: null, trialEndsAt: new Date('2027-02-15T00:00:00Z') },
        periodUsed: 0,
        dayUsed: 0,
        topup: 0,
        secondsLeft: 1800,
      },
      extra,
    );
    expect(trial).toMatchObject({
      trial_ends_at: '2027-02-15T00:00:00.000Z',
      day_seconds_allowed: 1800,
      period_resets_at: null,
    });
    const tester = planBlock(
      'shadow',
      {
        plan: { id: 'tester', period: null, testerEndsAt: new Date('2027-03-01T00:00:00Z') },
        periodUsed: 0,
        dayUsed: 0,
        topup: 0,
        secondsLeft: 3600,
      },
      { founding: true, trialAvailable: false },
    );
    expect(tester).toMatchObject({
      tester_ends_at: '2027-03-01T00:00:00.000Z',
      offering: 'none',
      paywall: false,
    });
    expect(meUsagePlanSchema.safeParse(tester).success).toBe(true);
  });

  it('complimentary: unlimited reads as null', () => {
    const block = planBlock(
      'on',
      {
        plan: { id: 'complimentary', period: null },
        periodUsed: 0,
        dayUsed: 0,
        topup: 0,
        secondsLeft: null,
      },
      extra,
    );
    expect(block).toMatchObject({
      seconds_left: null,
      period_seconds_allowed: null,
      day_seconds_allowed: null,
    });
    expect(meUsagePlanSchema.safeParse(block).success).toBe(true);
  });
});
