import type { PurchasesError, PurchasesOfferings, PurchasesPackage } from 'react-native-purchases';

/** One store product as the plan screen shows it. Prices are the store's own text. */
export interface StorePackage {
  id: string;
  productId: string;
  title: string;
  priceString: string;
  currencyCode: string;
  period: 'month' | 'once';
}

/** What the store sells this person: Plus (or the founding Plus), Pro and the top-up. */
export interface Offer {
  plus?: StorePackage;
  pro?: StorePackage;
  topup?: StorePackage;
}

export type PurchaseFailure = 'cancelled' | 'pending' | 'not_allowed' | 'store_problem' | 'network';

export type PurchaseResult = { ok: true } | { ok: false; reason: PurchaseFailure };

/** `found` is false when the store had nothing on this account to restore. */
export type RestoreResult = { ok: true; found: boolean } | { ok: false; reason: PurchaseFailure };

export interface Purchases {
  /** Ties the store's purchases to the Twring account (the Supabase user id). */
  configure(userId: string): Promise<void>;
  /** Forgets the account on this phone; an already anonymous store user is fine. */
  signOut(): Promise<void>;
  offer(which: 'default' | 'founding'): Promise<Offer>;
  buy(pkg: StorePackage): Promise<PurchaseResult>;
  restore(): Promise<RestoreResult>;
  /** Opens the store's own subscription page. */
  manage(store: 'app_store' | 'play_store' | undefined): Promise<void>;
}

/** The parts of the RevenueCat SDK Twring uses, so tests can stand in for it. */
export interface PurchasesSdk {
  default: {
    configure(configuration: { apiKey: string; appUserID?: string | null }): void;
    logIn(appUserID: string): Promise<unknown>;
    logOut(): Promise<unknown>;
    isAnonymous(): Promise<boolean>;
    getAppUserID(): Promise<string>;
    getOfferings(): Promise<PurchasesOfferings>;
    getCustomerInfo(): Promise<StoreCustomer>;
    purchasePackage(
      pkg: PurchasesPackage,
      upgradeInfo?: null,
      productChangeInfo?: unknown,
    ): Promise<unknown>;
    restorePurchases(): Promise<StoreCustomer>;
  };
  PURCHASES_ERROR_CODE: {
    PURCHASE_CANCELLED_ERROR: string;
    PURCHASE_NOT_ALLOWED_ERROR: string;
    NETWORK_ERROR: string;
    PAYMENT_PENDING_ERROR: string;
  };
}

/** The parts of the store's customer record Twring reads. */
export interface StoreCustomer {
  activeSubscriptions: readonly string[];
  entitlements: { active: Readonly<Record<string, unknown>> };
  nonSubscriptionTransactions: readonly unknown[];
}

/**
 * How a platform swaps one subscription for another. Google Play needs the old product named or it
 * starts a second subscription; the App Store swaps within the subscription group on its own.
 */
export type ProductChange = (oldProductId: string) => unknown;

/** Store errors become a reason; no raw store text ever reaches the screen. */
export function failureReason(sdk: PurchasesSdk, error: unknown): PurchaseFailure {
  const code = (error as Partial<PurchasesError> | null)?.code as string | undefined;
  const codes = sdk.PURCHASES_ERROR_CODE;
  if (code === codes.PURCHASE_CANCELLED_ERROR) return 'cancelled';
  if (code === codes.PAYMENT_PENDING_ERROR) return 'pending';
  if (code === codes.PURCHASE_NOT_ALLOWED_ERROR) return 'not_allowed';
  if (code === codes.NETWORK_ERROR) return 'network';
  return 'store_problem';
}

function storePackage(pkg: PurchasesPackage): StorePackage {
  return {
    id: pkg.identifier,
    productId: pkg.product.identifier,
    title: pkg.product.title,
    priceString: pkg.product.priceString,
    currencyCode: pkg.product.currencyCode,
    period: pkg.product.subscriptionPeriod == null ? 'once' : 'month',
  };
}

/** Sorts an offering's packages by the product ids in the product sheet (gateway products.ts). */
function offerFrom(packages: readonly PurchasesPackage[]): Offer {
  const offer: Offer = {};
  for (const pkg of packages) {
    const id = pkg.product.identifier;
    if (id.startsWith('twring_plus')) offer.plus ??= storePackage(pkg);
    else if (id.startsWith('twring_pro')) offer.pro ??= storePackage(pkg);
    else if (id.startsWith('twring_topup')) offer.topup ??= storePackage(pkg);
  }
  return offer;
}

/**
 * The shared RevenueCat wrapper. `configure` on the SDK is synchronous and allowed once per launch,
 * so the first account configures it and later accounts log in.
 */
export function createPurchases(
  sdk: PurchasesSdk,
  apiKey: string,
  manage: Purchases['manage'],
  productChange?: ProductChange,
): Purchases {
  const packages = new Map<string, PurchasesPackage>();
  let configured = false;
  /** The signed-in Twring account; a purchase must land on it, never on an anonymous store user. */
  let account: string | undefined;

  async function logIn(userId: string): Promise<void> {
    if (!configured) {
      sdk.default.configure({ apiKey, appUserID: userId });
      configured = true;
      return;
    }
    await sdk.default.logIn(userId);
  }

  /** True when the store user is the signed-in account, logging in again if an earlier try failed. */
  async function storeIsAccount(): Promise<boolean> {
    if (account === undefined) return false;
    try {
      if (!configured || (await sdk.default.getAppUserID()) !== account) await logIn(account);
      return (await sdk.default.getAppUserID()) === account;
    } catch {
      return false;
    }
  }

  /** The Plus product a Pro purchase replaces, when the store has one active. */
  async function replacing(pkg: PurchasesPackage): Promise<unknown> {
    if (productChange === undefined || !pkg.product.identifier.startsWith('twring_pro')) {
      return undefined;
    }
    const customer = await sdk.default.getCustomerInfo();
    const plus = customer.activeSubscriptions.find((id) => id.startsWith('twring_plus'));
    return plus === undefined ? undefined : productChange(plus.split(':')[0] ?? plus);
  }

  return {
    async configure(userId) {
      account = userId;
      await logIn(userId);
    },
    async signOut() {
      account = undefined;
      if (!configured) return;
      if (await sdk.default.isAnonymous()) return;
      await sdk.default.logOut();
    },
    async offer(which) {
      const offerings = await sdk.default.getOfferings();
      const offering = which === 'founding' ? offerings.all['founding'] : offerings.current;
      const available = offering?.availablePackages ?? [];
      for (const pkg of available) packages.set(pkg.identifier, pkg);
      return offerFrom(available);
    },
    async buy(pkg) {
      const native = packages.get(pkg.id);
      if (native === undefined) return { ok: false, reason: 'store_problem' };
      if (!(await storeIsAccount())) return { ok: false, reason: 'store_problem' };
      try {
        const change = await replacing(native);
        if (change === undefined) await sdk.default.purchasePackage(native);
        else await sdk.default.purchasePackage(native, null, change);
        return { ok: true };
      } catch (error) {
        return { ok: false, reason: failureReason(sdk, error) };
      }
    },
    async restore() {
      if (!(await storeIsAccount())) return { ok: false, reason: 'store_problem' };
      try {
        const customer = await sdk.default.restorePurchases();
        const found =
          Object.keys(customer.entitlements.active).length > 0 ||
          customer.nonSubscriptionTransactions.length > 0;
        return { ok: true, found };
      } catch (error) {
        return { ok: false, reason: failureReason(sdk, error) };
      }
    },
    manage,
  };
}
