import { describe, expect, it, vi } from 'vitest';

import { createPurchases, failureReason, type PurchasesSdk } from './purchases-core';
import { purchases } from './purchases';

const CODES = {
  PURCHASE_CANCELLED_ERROR: '1',
  PURCHASE_NOT_ALLOWED_ERROR: '3',
  NETWORK_ERROR: '10',
  PAYMENT_PENDING_ERROR: '20',
};

function fakeSdk() {
  const sdk = {
    default: {
      configure: vi.fn(),
      logIn: vi.fn(() => Promise.resolve({})),
      logOut: vi.fn(() => Promise.resolve({})),
      isAnonymous: vi.fn(() => Promise.resolve(false)),
      getOfferings: vi.fn(),
      purchasePackage: vi.fn(() => Promise.resolve({})),
      restorePurchases: vi.fn(() => Promise.resolve({})),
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
});
