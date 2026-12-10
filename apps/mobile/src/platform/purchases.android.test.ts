import { beforeEach, describe, expect, it, vi } from 'vitest';

const sdkMock = vi.hoisted(() => ({
  default: {
    configure: vi.fn(),
    logIn: vi.fn(),
    logOut: vi.fn(),
    isAnonymous: vi.fn(),
    getAppUserID: vi.fn(() => Promise.resolve('user-1')),
    getOfferings: vi.fn(),
    getCustomerInfo: vi.fn(),
    purchasePackage: vi.fn(),
    restorePurchases: vi.fn(),
    showManageSubscriptions: vi.fn(),
  },
  PURCHASES_ERROR_CODE: {
    PURCHASE_CANCELLED_ERROR: '1',
    PURCHASE_NOT_ALLOWED_ERROR: '3',
    NETWORK_ERROR: '10',
    PAYMENT_PENDING_ERROR: '20',
    LOG_OUT_ANONYMOUS_USER_ERROR: '22',
  },
  STORE_REPLACEMENT_MODE: { CHARGE_PRORATED_PRICE: 'CHARGE_PRORATED_PRICE' },
}));
const linking = vi.hoisted(() => ({ openURL: vi.fn(() => Promise.resolve(true)) }));
const active = vi.hoisted(() => ({ kind: 'hosted' }));

vi.mock('react-native-purchases', () => sdkMock);
vi.mock('react-native', () => ({ Linking: linking, Platform: { OS: 'android' } }));
vi.mock('@/servers/profiles', () => ({ profileStore: { active: () => active } }));

import {
  PLAY_SUBSCRIPTIONS_URL,
  playUpgrade,
  purchases,
  purchasesAndroid,
} from './purchases.android';

beforeEach(() => {
  vi.clearAllMocks();
  active.kind = 'hosted';
});

describe('Android purchases', () => {
  it('configures with the public Android key and the Twring user id', async () => {
    await purchasesAndroid('goog_pub').configure('user-1');
    expect(sdkMock.default.configure).toHaveBeenCalledWith({
      apiKey: 'goog_pub',
      appUserID: 'user-1',
    });
  });

  it('maps a cancelled purchase to reason cancelled', async () => {
    sdkMock.default.getOfferings.mockResolvedValue({
      current: {
        availablePackages: [
          {
            identifier: '$rc_monthly',
            product: {
              identifier: 'twring_plus:monthly',
              title: 'Plus',
              priceString: 'Rs 999',
              currencyCode: 'INR',
              subscriptionPeriod: 'P1M',
            },
          },
        ],
      },
      all: {},
    });
    sdkMock.default.purchasePackage.mockRejectedValue({
      code: sdkMock.PURCHASES_ERROR_CODE.PURCHASE_CANCELLED_ERROR,
    });
    const p = purchasesAndroid('goog_pub');
    await p.configure('user-1');
    const offer = await p.offer('default');
    expect(await p.buy(offer.plus!)).toEqual({ ok: false, reason: 'cancelled' });
  });

  it('Plus to Pro replaces the Plus subscription at a prorated price, not a second one', () => {
    expect(playUpgrade('twring_plus')).toEqual({
      oldProductIdentifier: 'twring_plus',
      replacementMode: 'CHARGE_PRORATED_PRICE',
    });
  });

  it('manage opens the Play subscriptions page', async () => {
    await purchasesAndroid('goog_pub').manage('play_store');
    expect(linking.openURL).toHaveBeenCalledWith(PLAY_SUBSCRIPTIONS_URL);
    expect(PLAY_SUBSCRIPTIONS_URL).toBe('https://play.google.com/store/account/subscriptions');
  });

  it('is off on self-host and without a public key', () => {
    vi.stubEnv('EXPO_PUBLIC_REVENUECAT_ANDROID_KEY', '');
    expect(purchases()).toBeUndefined();
    vi.stubEnv('EXPO_PUBLIC_REVENUECAT_ANDROID_KEY', 'sk_secret');
    expect(purchases()).toBeUndefined();
    vi.stubEnv('EXPO_PUBLIC_REVENUECAT_ANDROID_KEY', 'goog_pub');
    expect(purchases()).toBeDefined();
    active.kind = 'selfhost';
    expect(purchases()).toBeUndefined();
    vi.unstubAllEnvs();
  });
});
