import type { MeUsagePlan } from '@twring/contracts';
import { describe, expect, it } from 'vitest';

import type { Offer, StorePackage } from '@/platform/purchases-core';

import { paywallModel } from './paywall-model';

const freePlan: MeUsagePlan = {
  billing: 'on',
  id: 'free',
  period_seconds_allowed: 900,
  period_seconds_used: 0,
  period_resets_at: '2027-03-01T00:00:00.000Z',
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

const plusPlan: MeUsagePlan = {
  ...freePlan,
  id: 'plus',
  period_seconds_allowed: 7200,
  seconds_left: 7200,
  can_buy_topup: true,
  store: 'play_store',
};

const testerPlan: MeUsagePlan = {
  ...freePlan,
  id: 'tester',
  paywall: false,
  offering: 'none',
  tester_ends_at: '2027-03-02T00:00:00.000Z',
};

const pkg = (productId: string, priceString: string, currencyCode = 'USD'): StorePackage => ({
  id: `$rc_${productId}`,
  productId,
  title: productId,
  priceString,
  currencyCode,
  period: productId.startsWith('twring_topup') ? 'once' : 'month',
});

const offer: Offer = {
  plus: pkg('twring_plus_monthly', '$9.99'),
  pro: pkg('twring_pro_monthly', '$19.99'),
  topup: pkg('twring_topup_100', '$8.99'),
};

const ANDROID_RENEW =
  'Plus and Pro renew automatically every month until you cancel. Payment is charged to your Google account when you confirm. Your account is charged for the next month within 24 hours before the current one ends. Cancel at least 24 hours before the end of the period in Google Play subscriptions; you keep the plan until then.';

describe('paywallModel', () => {
  it('Free user on Android: Plus is primary, no top-up, all disclosures and links present', () => {
    const m = paywallModel(freePlan, offer, 'android');
    expect(m.kind).toBe('offer');
    expect(m.primary).toBe('plus');
    expect(m.showTopUp).toBe(false);
    expect(m.lines).toContain(ANDROID_RENEW);
    expect(m.lines).toContain(
      'Calls count by the clock. Listen counts 900 characters as a minute. Voice notes count their length.',
    );
    expect(m.links).toEqual(['terms', 'privacy']);
    expect(m.buttons).toEqual(expect.arrayContaining(['buy', 'restore', 'close']));
    expect(m.buttons).not.toContain('manage');
    expect(m.cards.map((c) => [c.id, c.current])).toEqual([
      ['free', true],
      ['plus', false],
      ['pro', false],
    ]);
    const plus = m.cards.find((c) => c.id === 'plus');
    expect(plus?.price).toBe('$9.99 a month');
    expect(plus?.body).toBe('120 voice minutes a month. All voices. 1 GB for files.');
    expect(m.cards[0]?.body).toBe('15 voice minutes a month.');
  });

  it('a trial marks no card as your plan, and Plus stays primary', () => {
    const model = paywallModel({ ...freePlan, id: 'trial' }, offer, 'ios');
    expect(model.cards.filter((c) => c.current)).toEqual([]);
    expect(model.primary).toBe('plus');
    expect(model.showTopUp).toBe(false);
  });

  it('a trial counts as Free: Plus is primary', () => {
    expect(paywallModel({ ...freePlan, id: 'trial' }, offer, 'ios').primary).toBe('plus');
  });

  it('Plus user: top-up offered, Pro is primary, manage shown', () => {
    const m = paywallModel(plusPlan, offer, 'android');
    expect(m.primary).toBe('pro');
    expect(m.showTopUp).toBe(true);
    expect(m.topUp?.line).toBe('100 voice minutes, $8.99, one time. They never expire.');
    expect(m.buttons).toContain('manage');
    expect(m.cards.find((c) => c.current)?.id).toBe('plus');
  });

  it('Pro user: nothing bigger to sell, top-up and manage stay', () => {
    const m = paywallModel({ ...plusPlan, id: 'pro' }, offer, 'ios');
    expect(m.primary).toBeUndefined();
    expect(m.showTopUp).toBe(true);
    expect(m.buttons).toContain('manage');
  });

  it('Free user never sees the top-up even if the store sells one', () => {
    expect(paywallModel({ ...freePlan, can_buy_topup: true }, offer, 'android').showTopUp).toBe(
      false,
    );
  });

  it('tester: no buy buttons at all', () => {
    const m = paywallModel(testerPlan, offer, 'ios');
    expect(m.kind).toBe('tester');
    expect(m.buttons).toEqual(['close']);
    expect(m.cards).toEqual([]);
    expect(m.lines).toEqual([
      "You're on your free tester month until 2 March. Plans open after that.",
    ]);
  });

  it('an unlimited account sees no prices', () => {
    const m = paywallModel(
      { ...freePlan, id: 'complimentary', paywall: false, offering: 'none', seconds_left: null },
      offer,
      'android',
    );
    expect(m.kind).toBe('none');
    expect(m.buttons).toEqual(['close']);
    expect(m.cards).toEqual([]);
  });

  it('billing that is not on shows nothing to buy (self-host and older servers)', () => {
    const m = paywallModel({ ...freePlan, billing: 'shadow' }, offer, 'android');
    expect(m.kind).toBe('none');
    expect(m.buttons).toEqual(['close']);
  });

  it('founder: the founding package replaces Plus', () => {
    const founding: Offer = { ...offer, plus: pkg('twring_plus_founding', '$7.99') };
    const m = paywallModel({ ...freePlan, offering: 'founding' }, founding, 'ios');
    const plus = m.cards.find((c) => c.id === 'plus');
    expect(plus?.price).toBe('$7.99 a month');
    expect(plus?.note).toBe('Founding price, for life. 20% below Plus.');
    expect(plus?.pkg?.productId).toBe('twring_plus_founding');
    expect(paywallModel(freePlan, offer, 'ios').cards.find((c) => c.id === 'plus')?.note).toBe(
      undefined,
    );
  });

  it('INR shows incl. GST, USD shows plus local tax', () => {
    const inr: Offer = {
      plus: pkg('twring_plus_monthly', '₹999', 'INR'),
      pro: pkg('twring_pro_monthly', '₹1,999', 'INR'),
    };
    expect(paywallModel(freePlan, inr, 'android').lines).toContain('Prices include GST.');
    expect(paywallModel(freePlan, offer, 'android').lines).toContain(
      'Prices plus local tax where applicable.',
    );
  });

  it('iOS wording names the Apple ID, the App Store and where to cancel', () => {
    const m = paywallModel(freePlan, offer, 'ios');
    expect(m.lines).toContain(
      'Plus and Pro renew automatically every month until you cancel. Payment is charged to your Apple ID when you confirm. Your account is charged for the next month within 24 hours before the current one ends. Cancel at least 24 hours before the end of the period in App Store subscriptions; you keep the plan until then.',
    );
    expect(m.lines).toContain('Manage or cancel in Settings, Apple ID, Subscriptions.');
    expect(paywallModel(freePlan, offer, 'android').lines).not.toContain(
      'Manage or cancel in Settings, Apple ID, Subscriptions.',
    );
  });

  it('an offer that failed to load shows a retry, never a price we made up', () => {
    const m = paywallModel(freePlan, undefined, 'android');
    expect(m.kind).toBe('offer_failed');
    expect(m.buttons).toEqual(expect.arrayContaining(['retry', 'restore', 'close']));
    expect(m.buttons).not.toContain('buy');
    expect(m.cards.every((c) => c.price === undefined)).toBe(true);
    expect(m.primary).toBeUndefined();
    expect(m.lines.join(' ')).not.toMatch(/\$|₹/);
  });

  it('a store that sells nothing for this person counts as failed', () => {
    expect(paywallModel(freePlan, {}, 'android').kind).toBe('offer_failed');
  });

  it('never uses an em dash', () => {
    const all = JSON.stringify([
      paywallModel(freePlan, offer, 'ios'),
      paywallModel(plusPlan, offer, 'android'),
      paywallModel(testerPlan, offer, 'ios'),
      paywallModel(freePlan, undefined, 'ios'),
    ]);
    expect(all).not.toContain('\u2014');
  });
});
