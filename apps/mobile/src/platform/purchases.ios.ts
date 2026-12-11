import Sdk, { PURCHASES_ERROR_CODE } from 'react-native-purchases';

import { profileStore } from '@/servers/profiles';

import { createPurchases, type Purchases, type PurchasesSdk } from './purchases-core';

export type {
  Offer,
  PurchaseFailure,
  PurchaseResult,
  Purchases,
  RestoreResult,
  StorePackage,
} from './purchases-core';

const sdk = { default: Sdk, PURCHASES_ERROR_CODE } as unknown as PurchasesSdk;

/** The iOS wrapper for one public key (`appl_...`). */
export function purchasesIos(apiKey: string): Purchases {
  return createPurchases(sdk, apiKey, async () => {
    await Sdk.showManageSubscriptions();
  });
}

let instance: Purchases | undefined;

export function purchases(): Purchases | undefined {
  if (profileStore.active().kind !== 'hosted') return undefined;
  const key = process.env.EXPO_PUBLIC_REVENUECAT_IOS_KEY ?? '';
  if (!key.startsWith('appl_')) return undefined;
  instance ??= purchasesIos(key);
  return instance;
}
