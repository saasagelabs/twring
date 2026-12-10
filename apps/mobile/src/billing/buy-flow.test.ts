import { describe, expect, it, vi } from 'vitest';

import type { PurchaseResult, StorePackage } from '@/platform/purchases-core';

import { buyFlow, restoreFlow } from './buy-flow';

const pkg: StorePackage = {
  id: '$rc_monthly',
  productId: 'twring_plus_monthly',
  title: 'Plus',
  priceString: '$9.99',
  currencyCode: 'USD',
  period: 'month',
};

function deps(
  result: PurchaseResult,
  refresh = vi.fn(() => Promise.resolve<unknown>({ refreshed: true })),
) {
  return {
    buy: vi.fn(() => Promise.resolve(result)),
    restore: vi.fn(() => Promise.resolve(result)),
    refreshPlan: refresh,
    reload: vi.fn(),
    feedback: vi.fn(),
  };
}

describe('buyFlow', () => {
  it('buys, asks the server to read the store, reloads, then says the plan is on', async () => {
    const d = deps({ ok: true });
    const order: string[] = [];
    d.buy.mockImplementation(() => (order.push('buy'), Promise.resolve({ ok: true })));
    d.refreshPlan.mockImplementation(
      () => (order.push('refresh'), Promise.resolve({ refreshed: true })),
    );
    d.reload.mockImplementation(() => order.push('reload'));
    expect(await buyFlow(d, pkg, 'plus')).toEqual({
      tone: 'success',
      text: 'Plus is on. 120 voice minutes a month.',
    });
    expect(order).toEqual(['buy', 'refresh', 'reload']);
    expect(d.feedback).toHaveBeenCalledWith('success');
  });

  it('Pro and the top-up have their own line', async () => {
    expect((await buyFlow(deps({ ok: true }), pkg, 'pro'))?.text).toBe(
      'Pro is on. 250 voice minutes a month.',
    );
    expect((await buyFlow(deps({ ok: true }), pkg, 'topup'))?.text).toBe(
      '100 voice minutes added. They never expire.',
    );
  });

  it('a failed refresh still reloads and still succeeds: the store took the payment', async () => {
    const d = deps(
      { ok: true },
      vi.fn(() => Promise.reject<unknown>(new Error('503'))),
    );
    expect((await buyFlow(d, pkg, 'plus'))?.tone).toBe('success');
    expect(d.reload).toHaveBeenCalled();
  });

  it('cancelled shows nothing and plays nothing', async () => {
    const d = deps({ ok: false, reason: 'cancelled' });
    expect(await buyFlow(d, pkg, 'plus')).toBeUndefined();
    expect(d.feedback).not.toHaveBeenCalled();
    expect(d.refreshPlan).not.toHaveBeenCalled();
  });

  it('pending says the store is still working', async () => {
    expect(await buyFlow(deps({ ok: false, reason: 'pending' }), pkg, 'plus')).toEqual({
      tone: 'info',
      text: 'Your purchase is waiting for the store. Plus turns on when it goes through.',
    });
  });

  it('any other failure says nobody was charged', async () => {
    const d = deps({ ok: false, reason: 'store_problem' });
    expect(await buyFlow(d, pkg, 'pro')).toEqual({
      tone: 'error',
      text: "The store couldn't finish the purchase. You were not charged. Try again.",
    });
    expect(d.feedback).toHaveBeenCalledWith('error');
  });
});

describe('restoreFlow', () => {
  it('restores, refreshes and reloads', async () => {
    const d = deps({ ok: true });
    expect((await restoreFlow(d))?.text).toBe('Your purchases are restored.');
    expect(d.refreshPlan).toHaveBeenCalled();
    expect(d.reload).toHaveBeenCalled();
  });

  it('a failure says what to do next', async () => {
    expect((await restoreFlow(deps({ ok: false, reason: 'network' })))?.text).toBe(
      "Couldn't reach the store. Check your connection and try again.",
    );
  });
});
