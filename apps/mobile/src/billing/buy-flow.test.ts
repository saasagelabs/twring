import { describe, expect, it, vi } from 'vitest';

import type { PurchaseResult, RestoreResult, StorePackage } from '@/platform/purchases-core';

import { buyFlow, restoreFlow } from './buy-flow';

const pkg: StorePackage = {
  id: '$rc_monthly',
  productId: 'twring_plus_monthly',
  title: 'Plus',
  priceString: '$9.99',
  currencyCode: 'USD',
  period: 'month',
};

type Refreshed = { refreshed: boolean } | undefined;

function deps(
  result: PurchaseResult,
  refresh = vi.fn(() => Promise.resolve<Refreshed>({ refreshed: true })),
  restored: RestoreResult = result.ok ? { ok: true, found: true } : result,
) {
  return {
    buy: vi.fn(() => Promise.resolve(result)),
    restore: vi.fn(() => Promise.resolve(restored)),
    refreshPlan: refresh,
    reload: vi.fn(),
    reloadLater: vi.fn(),
    feedback: vi.fn(),
  };
}

describe('buyFlow', () => {
  it('buys, asks the server to read the store, reloads, then says the plan is on', async () => {
    const d = deps({ ok: true });
    const order: string[] = [];
    d.buy.mockImplementation(() => (order.push('buy'), Promise.resolve({ ok: true })));
    d.refreshPlan.mockImplementation(
      () => (order.push('refresh'), Promise.resolve<Refreshed>({ refreshed: true })),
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

  it('a failed refresh says the payment arrived and the plan turns on soon, then reloads later', async () => {
    const d = deps(
      { ok: true },
      vi.fn(() => Promise.reject<Refreshed>(new Error('503'))),
    );
    expect(await buyFlow(d, pkg, 'plus')).toEqual({
      tone: 'info',
      text: 'Payment received. Plus turns on in a moment.',
    });
    expect(d.reload).toHaveBeenCalled();
    expect(d.reloadLater).toHaveBeenCalled();
  });

  it('a refresh that has not seen the purchase yet never claims the plan is on', async () => {
    const d = deps(
      { ok: true },
      vi.fn(() => Promise.resolve<Refreshed>({ refreshed: false })),
    );
    expect((await buyFlow(d, pkg, 'topup'))?.text).toBe(
      'Payment received. Your 100 minutes arrive in a moment.',
    );
    expect(d.reloadLater).toHaveBeenCalled();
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
    expect(d.reloadLater).not.toHaveBeenCalled();
  });

  it('nothing to restore says so, with no success buzz', async () => {
    const d = deps({ ok: true }, undefined, { ok: true, found: false });
    expect(await restoreFlow(d)).toEqual({
      tone: 'info',
      text: 'There was nothing to restore on this store account.',
    });
    expect(d.feedback).not.toHaveBeenCalled();
  });

  it('a failure says what to do next', async () => {
    expect((await restoreFlow(deps({ ok: false, reason: 'network' })))?.text).toBe(
      "Couldn't reach the store. Check your connection and try again.",
    );
  });
});

describe('buyFlow: edge cases', () => {
  it('a refresh that throws still reloads now and later and never claims the plan is on', async () => {
    const d = deps(
      { ok: true },
      vi.fn(() => Promise.reject<Refreshed>(new Error('down'))),
    );
    const msg = await buyFlow(d, pkg, 'plus');
    expect(msg?.tone).toBe('info');
    expect(d.reload).toHaveBeenCalledTimes(1);
    expect(d.reloadLater).toHaveBeenCalledTimes(1);
  });

  it('pending and cancelled never refresh or buzz', async () => {
    for (const reason of ['pending', 'cancelled'] as const) {
      const d = deps({ ok: false, reason });
      await buyFlow(d, pkg, 'plus');
      expect(d.refreshPlan).not.toHaveBeenCalled();
      expect(d.feedback).not.toHaveBeenCalled();
    }
  });
});
