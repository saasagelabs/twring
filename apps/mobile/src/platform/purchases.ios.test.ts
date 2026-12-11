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
    showManageSubscriptions: vi.fn(() => Promise.resolve()),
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
const active = vi.hoisted(() => ({ kind: 'hosted' }));

vi.mock('react-native-purchases', () => sdkMock);
vi.mock('@/servers/profiles', () => ({ profileStore: { active: () => active } }));

import { purchases, purchasesIos } from './purchases.ios';

const pkg = (identifier: string) => ({
  identifier: `$rc_${identifier}`,
  product: {
    identifier,
    title: identifier,
    priceString: '$9.99',
    currencyCode: 'USD',
    subscriptionPeriod: 'P1M',
  },
});

beforeEach(() => {
  vi.clearAllMocks();
  active.kind = 'hosted';
});

describe('iOS purchases', () => {
  it('manage shows the App Store subscriptions sheet', async () => {
    await purchasesIos('appl_pub').manage('app_store');
    expect(sdkMock.default.showManageSubscriptions).toHaveBeenCalledTimes(1);
  });

  it('offer reads current for default and the founding offering for founders', async () => {
    sdkMock.default.getOfferings.mockResolvedValue({
      current: { availablePackages: [pkg('twring_plus_monthly')] },
      all: { founding: { availablePackages: [pkg('twring_plus_founding_monthly')] } },
    });
    const p = purchasesIos('appl_pub');
    expect((await p.offer('default')).plus?.productId).toBe('twring_plus_monthly');
    expect((await p.offer('founding')).plus?.productId).toBe('twring_plus_founding_monthly');
  });

  it('is off on self-host and without a public key', () => {
    vi.stubEnv('EXPO_PUBLIC_REVENUECAT_IOS_KEY', '');
    expect(purchases()).toBeUndefined();
    vi.stubEnv('EXPO_PUBLIC_REVENUECAT_IOS_KEY', 'appl_pub');
    expect(purchases()).toBeDefined();
    active.kind = 'selfhost';
    expect(purchases()).toBeUndefined();
    vi.unstubAllEnvs();
  });
});
