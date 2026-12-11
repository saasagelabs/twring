import type { MeUsagePlan } from '@twring/contracts';
import { describe, expect, it } from 'vitest';

import { minutesLine, planCopy, planName } from './plan-copy';

const base: MeUsagePlan = {
  billing: 'on',
  id: 'free',
  period_seconds_allowed: 900,
  period_seconds_used: 0,
  period_resets_at: null,
  day_seconds_allowed: null,
  day_seconds_used: 0,
  topup_seconds: 0,
  seconds_left: 900,
  offering: 'default',
  can_buy_topup: false,
  paywall: true,
  storage_bytes_allowed: 100_000_000,
  trial_available: false,
};

describe('plan copy', () => {
  it('names every plan in plain words', () => {
    expect(planName('free')).toBe('Free');
    expect(planName('trial')).toBe('Free trial');
    expect(planName('tester')).toBe('Tester month');
    expect(planName('plus')).toBe('Plus');
    expect(planName('pro')).toBe('Pro');
    expect(planName('complimentary')).toBe('Unlimited');
  });

  it('minutes line', () => {
    expect(
      minutesLine({
        ...base,
        seconds_left: 720,
        period_resets_at: '2027-03-01T00:00:00.000Z',
      }),
    ).toBe('12 of 15 voice minutes left. Back on 1 March.');
    expect(
      minutesLine({
        ...base,
        id: 'trial',
        period_seconds_allowed: null,
        seconds_left: 600,
        day_seconds_allowed: 1800,
      }),
    ).toBe('10 of 30 trial minutes left today.');
    expect(
      minutesLine({
        ...base,
        id: 'plus',
        period_seconds_allowed: 7200,
        seconds_left: 7500,
        topup_seconds: 300,
      }),
    ).toBe('125 voice minutes left, including 5 top-up minutes.');
    expect(minutesLine({ ...base, id: 'complimentary', seconds_left: null })).toBe(
      'Unlimited voice minutes.',
    );
  });

  it('no em dashes and no jargon in plan copy', () => {
    for (const text of Object.values(planCopy)) {
      expect(text).not.toMatch(/\u2014|RevenueCat|entitlement|webhook|SKU/);
    }
  });
});
