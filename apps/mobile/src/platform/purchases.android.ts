import { Linking } from 'react-native';
import Sdk, { PURCHASES_ERROR_CODE } from 'react-native-purchases';

import { profileStore } from '@/servers/profiles';

import { createPurchases, type Purchases, type PurchasesSdk } from './purchases-core';

export type {
  Offer,
  PurchaseFailure,
  PurchaseResult,
  Purchases,
  StorePackage,
} from './purchases-core';

const sdk = { default: Sdk, PURCHASES_ERROR_CODE } as unknown as PurchasesSdk;

/**
 * Play's subscriptions page. Google's link opens one subscription only with both its product id and
 * the app's package; the general list needs neither and always works.
 */
export const PLAY_SUBSCRIPTIONS_URL = 'https://play.google.com/store/account/subscriptions';

/** The Android wrapper for one public key (`goog_...`). */
export function purchasesAndroid(apiKey: string): Purchases {
  return createPurchases(sdk, apiKey, async () => {
    await Linking.openURL(PLAY_SUBSCRIPTIONS_URL);
  });
}

let instance: Purchases | undefined;

export function purchases(): Purchases | undefined {
  if (profileStore.active().kind !== 'hosted') return undefined;
  const key = process.env.EXPO_PUBLIC_REVENUECAT_ANDROID_KEY ?? '';
  if (!key.startsWith('goog_')) return undefined;
  instance ??= purchasesAndroid(key);
  return instance;
}
