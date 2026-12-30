import type { PurchaseResult, StorePackage } from '@/platform/purchases-core';

import { systemTimers, type Timers } from '../call/timers';

/** How long a payment counts as on its way when its minutes do not show up. */
export const PAYMENT_ON_ITS_WAY_MS = 5 * 60_000;

/** Waits between reads of the plan after a payment: about a minute in all. */
export const PLAN_RELOAD_WAITS_MS: readonly number[] = [2_000, 4_000, 8_000, 16_000, 30_000];

/** The payment Twring's server has not credited yet, kept when the screen it was made on is left. */
export interface PendingPayments {
  /** The store took a payment of this account, or holds it for now. */
  add(account: string): void;
  has(account: string): boolean;
  /** The minutes are there. */
  clear(account: string): void;
}

export function createPendingPayments(timers: Pick<Timers, 'now'> = systemTimers): PendingPayments {
  const since = new Map<string, number>();
  return {
    add: (account) => void since.set(account, timers.now()),
    has(account) {
      const at = since.get(account);
      if (at === undefined) return false;
      if (timers.now() - at < PAYMENT_ON_ITS_WAY_MS) return true;
      since.delete(account);
      return false;
    },
    clear: (account) => void since.delete(account),
  };
}

export const pendingPayments = createPendingPayments();

/** `buy`, remembering a payment that was made or waits for the store; never a cancelled one. */
export async function buyAndRemember(
  buy: (pkg: StorePackage) => Promise<PurchaseResult>,
  pkg: StorePackage,
  account: string | undefined,
  payments: PendingPayments = pendingPayments,
): Promise<PurchaseResult> {
  const result = await buy(pkg);
  if (account !== undefined && (result.ok || result.reason === 'pending')) payments.add(account);
  return result;
}

/** Reads the plan again and again with growing waits, then gives up. Returns how to stop it. */
export function keepReloading(reload: () => void, timers: Timers = systemTimers): () => void {
  let cancel: (() => void) | undefined;
  const next = (step: number) => {
    const wait = PLAN_RELOAD_WAITS_MS[step];
    cancel =
      wait === undefined
        ? undefined
        : timers.setTimeout(() => {
            reload();
            next(step + 1);
          }, wait);
  };
  next(0);
  return () => cancel?.();
}
