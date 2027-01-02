import { describe, expect, it } from 'vitest';

import type { PurchaseFailure, StorePackage } from '@/platform/purchases-core';

import { PAYMENT_ON_ITS_WAY_MS, buyAndRemember, createPendingPayments } from './pending-payment';

const pkg: StorePackage = {
  id: 'topup',
  productId: 'topup',
  title: 'topup',
  priceString: '$1',
  currencyCode: 'USD',
  period: 'once',
};
function setup() {
  let now = 1_000;
  const payments = createPendingPayments({ now: () => now });
  return { payments, pass: (ms: number) => void (now += ms) };
}

describe('a payment on its way', () => {
  it('is remembered for that account only, until it is credited or too old', () => {
    const { payments, pass } = setup();
    payments.add('a');
    expect([payments.has('a'), payments.has('b')]).toEqual([true, false]);
    pass(PAYMENT_ON_ITS_WAY_MS - 1);
    expect(payments.has('a')).toBe(true);
    pass(1);
    expect(payments.has('a')).toBe(false);
    payments.add('a');
    payments.clear('a');
    expect(payments.has('a')).toBe(false);
  });

  it('starts when the store took the payment or holds it', async () => {
    const { payments } = setup();
    await buyAndRemember(() => Promise.resolve({ ok: true }), pkg, 'a', payments);
    await buyAndRemember(
      () => Promise.resolve({ ok: false, reason: 'pending' }),
      pkg,
      'b',
      payments,
    );
    expect([payments.has('a'), payments.has('b')]).toEqual([true, true]);
  });

  it.each<PurchaseFailure>(['cancelled', 'not_allowed', 'store_problem', 'network'])(
    'does not start on a purchase that did not happen (%s)',
    async (reason) => {
      const { payments } = setup();
      await buyAndRemember(() => Promise.resolve({ ok: false, reason }), pkg, 'a', payments);
      expect(payments.has('a')).toBe(false);
    },
  );
});
