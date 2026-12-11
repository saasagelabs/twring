/**
 * Store purchases (RevenueCat). Android (purchases.android.ts) and iOS (purchases.ios.ts) override
 * this file; here, on other platforms and in tests, nothing can be bought.
 */
import type { Purchases } from './purchases-core';

export type {
  Offer,
  PurchaseFailure,
  PurchaseResult,
  Purchases,
  RestoreResult,
  StorePackage,
} from './purchases-core';

/** Undefined on self-host, without the platform's public key, and off Android and iOS. */
export function purchases(): Purchases | undefined {
  return undefined;
}
