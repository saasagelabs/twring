import type { MeUsagePlan } from '@twring/contracts';
import { describe, expect, it } from 'vitest';

import type { Offer, StorePackage } from '@/platform/purchases-core';

import { paywallModel } from './paywall-model';
import { outOfMinutes, usedUpChoices, usedUpLine } from './used-up';

const plan: MeUsagePlan = {
  billing: 'on',
  id: 'free',
  period_seconds_allowed: 900,
  period_seconds_used: 900,
  period_resets_at: '2027-01-01T00:00:00.000Z',
  day_seconds_allowed: null,
  day_seconds_used: 0,
  topup_seconds: 0,
  seconds_left: 0,
  offering: 'default',
  can_buy_topup: true,
  paywall: true,
  storage_bytes_allowed: 100_000_000,
  trial_available: false,
};
const pkg = (productId: string, priceString: string, period: 'month' | 'once'): StorePackage => ({
  id: productId,
  productId,
  title: productId,
  priceString,
  currencyCode: 'INR',
  period,
});
const offer: Offer = {
  plus: pkg('plus', '₹999', 'month'),
  pro: pkg('pro', '₹1,999', 'month'),
  topup: pkg('topup', '₹899', 'once'),
};
const choices = (over: Partial<MeUsagePlan> = {}, from: Offer | undefined = offer) =>
  usedUpChoices(paywallModel({ ...plan, ...over }, from, 'ios'));

describe('what a person out of minutes can buy', () => {
  it('offers the one-time minutes first, then the plans, at the store prices', () => {
    expect(choices().map((c) => [c.id, c.price, c.button])).toEqual([
      ['topup', '₹899', 'Buy 100 minutes, ₹899'],
      ['plus', '₹999 a month', 'Get Plus, ₹999 a month'],
      ['pro', '₹1,999 a month', 'Get Pro, ₹1,999 a month'],
    ]);
  });

  it('never offers the plan the person already has', () => {
    expect(choices({ id: 'plus' }).map((c) => c.id)).toEqual(['topup', 'pro']);
    expect(choices({ id: 'pro' }).map((c) => c.id)).toEqual(['topup']);
  });

  it('offers nothing without store prices, to testers, or while billing is off', () => {
    expect(usedUpChoices(paywallModel(plan, undefined, 'ios'))).toEqual([]);
    expect(choices({ id: 'tester' })).toEqual([]);
    expect(choices({ billing: 'shadow' })).toEqual([]);
    expect(choices({ paywall: false })).toEqual([]);
  });

  it('says when the minutes come back', () => {
    expect(usedUpLine(plan)).toBe(
      "You've used this month's voice minutes. They come back on 1 January.",
    );
    expect(usedUpLine({ ...plan, period_resets_at: null })).toBe(
      "You've used this month's voice minutes.",
    );
    expect(usedUpLine({ ...plan, id: 'trial' })).toBe(
      "You've used today's trial minutes. More come tomorrow.",
    );
  });

  it('knows a person with minutes, or without a limit, is not out of them', () => {
    expect(outOfMinutes(plan)).toBe(true);
    expect(outOfMinutes({ ...plan, seconds_left: 6000 })).toBe(false);
    expect(outOfMinutes({ ...plan, seconds_left: null })).toBe(false);
  });
});
