import { BillingAccounts, type BillingAccount, type Claim } from '../../src/billing/accounts';
import type { SubscriberTruth } from '../../src/billing/revenuecat';
import { MemoryCollection } from '../../src/store/collection';

/** Test helpers for the RevenueCat tests: a fake REST read and Twring users. */
export const USER = '0b5c8a1e-4a7d-4f3b-9c2e-1d2f3a4b5c6d';
export const OTHER = '7e1f2a3b-4c5d-4e6f-8a9b-0c1d2e3f4a5b';
export const REVIEWER = '9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d';

export function emptyTruth(): SubscriberTruth {
  return { entitlements: {}, subscriptions: {}, non_subscriptions: {} };
}

/** A truth with one active (or ended) store subscription. */
export function subscribed(
  plan: 'plus' | 'pro',
  opts: {
    product?: string;
    purchase?: string;
    expires?: string;
    sandbox?: boolean;
    store?: string;
  } = {},
): SubscriberTruth {
  const product = opts.product ?? (plan === 'pro' ? 'twring_pro_monthly' : 'twring_plus_monthly');
  const purchase = opts.purchase ?? '2027-02-01T00:00:00Z';
  const expires = opts.expires ?? '2027-03-01T00:00:00Z';
  return {
    entitlements: {
      [plan]: { expires_date: expires, product_identifier: product, purchase_date: purchase },
    },
    subscriptions: {
      [product]: {
        store: opts.store ?? 'app_store',
        purchase_date: purchase,
        expires_date: expires,
        is_sandbox: opts.sandbox ?? false,
      },
    },
    non_subscriptions: {},
  };
}

/** A REST read per user that can be told to fail; it records every id it was asked about. */
export function fakeRest() {
  const answers = new Map<string, SubscriberTruth>();
  const calls: string[] = [];
  let failures = 0;
  return {
    calls,
    answers,
    set(userId: string, truth: SubscriberTruth) {
      answers.set(userId, truth);
    },
    failNext(count = 1) {
      failures = count;
    },
    fetch(userId: string): Promise<SubscriberTruth> {
      calls.push(userId);
      if (failures > 0) {
        failures -= 1;
        return Promise.reject(Object.assign(new Error('down'), { code: 'revenuecat_http_error' }));
      }
      return Promise.resolve(answers.get(userId) ?? emptyTruth());
    },
  };
}

export function memoryAccounts(now: () => Date) {
  return new BillingAccounts(
    new MemoryCollection<BillingAccount>(),
    new MemoryCollection<Claim>(),
    now,
  );
}
