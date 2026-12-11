import { describe, expect, it, vi } from 'vitest';

import { createPurchases, failureReason, type PurchasesSdk } from './purchases-core';
import { purchases } from './purchases';

const CODES = {
  PURCHASE_CANCELLED_ERROR: '1',
  PURCHASE_NOT_ALLOWED_ERROR: '3',
  NETWORK_ERROR: '10',
  PAYMENT_PENDING_ERROR: '20',
};

const customer = (
  over: Partial<{
    activeSubscriptions: string[];
    entitlements: { active: Record<string, unknown> };
    nonSubscriptionTransactions: unknown[];
  }> = {},
) => ({
  activeSubscriptions: [],
  entitlements: { active: {} },
  nonSubscriptionTransactions: [],
  ...over,
});

/** A store whose user id follows configure, logIn and logOut, like the real one. */
function fakeSdk() {
  let user = '$RCAnonymousID:1';
  const sdk = {
    default: {
      configure: vi.fn((c: { appUserID?: string | null }) => {
        user = c.appUserID ?? user;
      }),
      logIn: vi.fn((id: string) => {
        user = id;
        return Promise.resolve({});
      }),
      logOut: vi.fn(() => {
        user = '$RCAnonymousID:2';
        return Promise.resolve({});
      }),
      isAnonymous: vi.fn(() => Promise.resolve(false)),
      getAppUserID: vi.fn(() => Promise.resolve(user)),
      getOfferings: vi.fn(),
      getCustomerInfo: vi.fn(() => Promise.resolve(customer())),
      purchasePackage: vi.fn((..._args: unknown[]) => Promise.resolve({})),
      restorePurchases: vi.fn(() => Promise.resolve(customer())),
    },
    PURCHASES_ERROR_CODE: CODES,
  };
  return sdk;
}

const product = (identifier: string, subscriptionPeriod: string | null) => ({
  identifier: `$rc_${identifier}`,
  product: {
    identifier,
    title: identifier,
    priceString: '$9.99',
    currencyCode: 'USD',
    subscriptionPeriod,
  },
});

describe('purchases on other platforms', () => {
  it('nothing can be bought', () => {
    expect(purchases()).toBeUndefined();
  });
});

describe('store errors', () => {
  it('map to a reason by code, never by store text', () => {
    const sdk = fakeSdk() as unknown as PurchasesSdk;
    expect(failureReason(sdk, { code: '1' })).toBe('cancelled');
    expect(failureReason(sdk, { code: '20' })).toBe('pending');
    expect(failureReason(sdk, { code: '3' })).toBe('not_allowed');
    expect(failureReason(sdk, { code: '10' })).toBe('network');
    expect(failureReason(sdk, { code: '99', message: 'raw' })).toBe('store_problem');
    expect(failureReason(sdk, undefined)).toBe('store_problem');
  });
});

describe('createPurchases', () => {
  it('configures once, then logs the next account in', async () => {
    const sdk = fakeSdk();
    const p = createPurchases(sdk, 'key', vi.fn());
    await p.configure('user-1');
    await p.configure('user-2');
    expect(sdk.default.configure).toHaveBeenCalledTimes(1);
    expect(sdk.default.configure).toHaveBeenCalledWith({ apiKey: 'key', appUserID: 'user-1' });
    expect(sdk.default.logIn).toHaveBeenCalledWith('user-2');
  });

  it('sign-out skips an anonymous or never configured store user', async () => {
    const sdk = fakeSdk();
    const p = createPurchases(sdk, 'key', vi.fn());
    await p.signOut();
    expect(sdk.default.logOut).not.toHaveBeenCalled();
    await p.configure('user-1');
    sdk.default.isAnonymous.mockResolvedValueOnce(true);
    await p.signOut();
    expect(sdk.default.logOut).not.toHaveBeenCalled();
    await p.signOut();
    expect(sdk.default.logOut).toHaveBeenCalledTimes(1);
  });

  it('sorts packages by product and reads the period from the store', async () => {
    const sdk = fakeSdk();
    sdk.default.getOfferings.mockResolvedValue({
      current: {
        availablePackages: [
          product('twring_plus:monthly', 'P1M'),
          product('twring_pro:monthly', 'P1M'),
          product('twring_topup_minutes', null),
          product('something_else', 'P1M'),
        ],
      },
      all: { founding: { availablePackages: [product('twring_plus:founding-monthly', 'P1M')] } },
    });
    const p = createPurchases(sdk, 'key', vi.fn());
    const offer = await p.offer('default');
    expect(offer.plus?.productId).toBe('twring_plus:monthly');
    expect(offer.pro?.period).toBe('month');
    expect(offer.topup).toMatchObject({ productId: 'twring_topup_minutes', period: 'once' });
    const founding = await p.offer('founding');
    expect(founding.plus?.productId).toBe('twring_plus:founding-monthly');
    expect(founding.pro).toBeUndefined();
  });

  it('buys only a package the store offered, and maps failures', async () => {
    const sdk = fakeSdk();
    sdk.default.getOfferings.mockResolvedValue({
      current: { availablePackages: [product('twring_plus:monthly', 'P1M')] },
      all: {},
    });
    const p = createPurchases(sdk, 'key', vi.fn());
    await p.configure('user-1');
    const offer = await p.offer('default');
    expect(await p.buy({ ...offer.plus!, id: 'unknown' })).toEqual({
      ok: false,
      reason: 'store_problem',
    });
    expect(await p.buy(offer.plus!)).toEqual({ ok: true });
    sdk.default.purchasePackage.mockRejectedValueOnce({ code: '20' });
    expect(await p.buy(offer.plus!)).toEqual({ ok: false, reason: 'pending' });
    sdk.default.restorePurchases.mockRejectedValueOnce({ code: '10' });
    expect(await p.restore()).toEqual({ ok: false, reason: 'network' });
  });

  it('restore says whether the store found anything', async () => {
    const sdk = fakeSdk();
    const p = createPurchases(sdk, 'key', vi.fn());
    await p.configure('user-1');
    expect(await p.restore()).toEqual({ ok: true, found: false });
    sdk.default.restorePurchases.mockResolvedValueOnce(
      customer({ entitlements: { active: { plus: {} } } }),
    );
    expect(await p.restore()).toEqual({ ok: true, found: true });
    sdk.default.restorePurchases.mockResolvedValueOnce(
      customer({ nonSubscriptionTransactions: [{}] }),
    );
    expect(await p.restore()).toEqual({ ok: true, found: true });
  });

  it('logs the account in again before buying when an earlier store login failed', async () => {
    const sdk = fakeSdk();
    sdk.default.getOfferings.mockResolvedValue({
      current: { availablePackages: [product('twring_plus:monthly', 'P1M')] },
      all: {},
    });
    const p = createPurchases(sdk, 'key', vi.fn());
    await p.configure('user-a');
    await p.signOut();
    sdk.default.logIn.mockRejectedValueOnce(new Error('offline'));
    await expect(p.configure('user-b')).rejects.toThrow('offline');
    const offer = await p.offer('default');
    expect(await p.buy(offer.plus!)).toEqual({ ok: true });
    expect(sdk.default.logIn).toHaveBeenLastCalledWith('user-b');
    expect(await sdk.default.getAppUserID()).toBe('user-b');
  });

  it('refuses to buy or restore while the store user is not the signed-in account', async () => {
    const sdk = fakeSdk();
    sdk.default.getOfferings.mockResolvedValue({
      current: { availablePackages: [product('twring_plus:monthly', 'P1M')] },
      all: {},
    });
    const p = createPurchases(sdk, 'key', vi.fn());
    await p.configure('user-a');
    await p.signOut();
    sdk.default.logIn.mockRejectedValue(new Error('offline'));
    await p.configure('user-b').catch(() => undefined);
    const offer = await p.offer('default');
    expect(await p.buy(offer.plus!)).toEqual({ ok: false, reason: 'store_problem' });
    expect(await p.restore()).toEqual({ ok: false, reason: 'store_problem' });
    expect(sdk.default.purchasePackage).not.toHaveBeenCalled();
    expect(sdk.default.restorePurchases).not.toHaveBeenCalled();
  });

  it('Pro replaces an active Plus through the platform, and only then', async () => {
    const sdk = fakeSdk();
    sdk.default.getOfferings.mockResolvedValue({
      current: {
        availablePackages: [
          product('twring_plus:monthly', 'P1M'),
          product('twring_pro:monthly', 'P1M'),
        ],
      },
      all: {},
    });
    const change = vi.fn((old: string) => ({ old }));
    const p = createPurchases(sdk, 'key', vi.fn(), change);
    await p.configure('user-1');
    const offer = await p.offer('default');
    await p.buy(offer.pro!);
    expect(sdk.default.purchasePackage).toHaveBeenLastCalledWith(
      expect.objectContaining({ identifier: '$rc_twring_pro:monthly' }),
    );
    expect(change).not.toHaveBeenCalled();
    sdk.default.getCustomerInfo.mockResolvedValue(
      customer({ activeSubscriptions: ['twring_plus:monthly'] }),
    );
    await p.buy(offer.pro!);
    expect(change).toHaveBeenCalledWith('twring_plus');
    expect(sdk.default.purchasePackage).toHaveBeenLastCalledWith(
      expect.objectContaining({ identifier: '$rc_twring_pro:monthly' }),
      null,
      { old: 'twring_plus' },
    );
    await p.buy(offer.plus!);
    expect(sdk.default.purchasePackage).toHaveBeenCalledTimes(3);
    expect(sdk.default.purchasePackage.mock.calls[2]).toHaveLength(1);
  });
});
