import type { PurchaseResult, RestoreResult, StorePackage } from '@/platform/purchases-core';

export interface FlowMessage {
  tone: 'success' | 'info' | 'error';
  text: string;
}

export interface FlowDeps {
  buy(pkg: StorePackage): Promise<PurchaseResult>;
  restore(): Promise<RestoreResult>;
  /** `refreshed` is true when the server read the store and the plan now shows the purchase. */
  refreshPlan(): Promise<{ refreshed: boolean } | undefined>;
  reload(): void;
  /** Reloads once more a little later, for a purchase the server has not seen yet. */
  reloadLater(): void;
  feedback(kind: 'success' | 'error'): void;
}

const ON = {
  plus: 'Plus is on. 120 voice minutes a month.',
  pro: 'Pro is on. 250 voice minutes a month.',
  topup: '100 voice minutes added. They never expire.',
} as const;

const NAME = { plus: 'Plus', pro: 'Pro', topup: 'Your top-up' } as const;

const SOON = {
  plus: 'Payment received. Plus turns on in a moment.',
  pro: 'Payment received. Pro turns on in a moment.',
  topup: 'Payment received. Your 100 minutes arrive in a moment.',
} as const;

/**
 * The store took it: ask the server to read the store now (the webhook may lag), then reload.
 * False when the server has not seen it yet; a later reload picks it up.
 */
async function settle(deps: FlowDeps): Promise<boolean> {
  let seen = false;
  try {
    seen = (await deps.refreshPlan())?.refreshed === true;
  } catch {
    // The webhook still arrives; the reload shows whatever the server knows now.
  }
  deps.reload();
  if (!seen) deps.reloadLater();
  return seen;
}

/** Buy, refresh the plan, reload; cancelled says nothing. */
export async function buyFlow(
  deps: FlowDeps,
  pkg: StorePackage,
  what: keyof typeof ON,
): Promise<FlowMessage | undefined> {
  const result = await deps.buy(pkg);
  if (result.ok) {
    const seen = await settle(deps);
    deps.feedback('success');
    return seen ? { tone: 'success', text: ON[what] } : { tone: 'info', text: SOON[what] };
  }
  if (result.reason === 'cancelled') return undefined;
  if (result.reason === 'pending') {
    return {
      tone: 'info',
      text: `Your purchase is waiting for the store. ${NAME[what]} turns on when it goes through.`,
    };
  }
  deps.feedback('error');
  return {
    tone: 'error',
    text: "The store couldn't finish the purchase. You were not charged. Try again.",
  };
}

export async function restoreFlow(deps: FlowDeps): Promise<FlowMessage | undefined> {
  const result = await deps.restore();
  if (result.ok && !result.found) {
    return { tone: 'info', text: 'There was nothing to restore on this store account.' };
  }
  if (result.ok) {
    const seen = await settle(deps);
    deps.feedback('success');
    return seen
      ? { tone: 'success', text: 'Your purchases are restored.' }
      : { tone: 'info', text: 'Your purchases are found. Your plan updates in a moment.' };
  }
  if (result.reason === 'cancelled') return undefined;
  deps.feedback('error');
  return {
    tone: 'error',
    text:
      result.reason === 'network'
        ? "Couldn't reach the store. Check your connection and try again."
        : "The store couldn't restore your purchases. Try again.",
  };
}
