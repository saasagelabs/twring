import type { PurchaseResult, StorePackage } from '@/platform/purchases-core';

export interface FlowMessage {
  tone: 'success' | 'info' | 'error';
  text: string;
}

export interface FlowDeps {
  buy(pkg: StorePackage): Promise<PurchaseResult>;
  restore(): Promise<PurchaseResult>;
  refreshPlan(): Promise<unknown>;
  reload(): void;
  feedback(kind: 'success' | 'error'): void;
}

const ON = {
  plus: 'Plus is on. 120 voice minutes a month.',
  pro: 'Pro is on. 250 voice minutes a month.',
  topup: '100 voice minutes added. They never expire.',
} as const;

const NAME = { plus: 'Plus', pro: 'Pro', topup: 'Your top-up' } as const;

/** The store took it: ask the server to read the store now (the webhook may lag), then reload. */
async function settle(deps: FlowDeps): Promise<void> {
  try {
    await deps.refreshPlan();
  } catch {
    // The webhook still arrives; the reload shows whatever the server knows now.
  }
  deps.reload();
}

/** Buy, refresh the plan, reload; cancelled says nothing. */
export async function buyFlow(
  deps: FlowDeps,
  pkg: StorePackage,
  what: keyof typeof ON,
): Promise<FlowMessage | undefined> {
  const result = await deps.buy(pkg);
  if (result.ok) {
    await settle(deps);
    deps.feedback('success');
    return { tone: 'success', text: ON[what] };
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
  if (result.ok) {
    await settle(deps);
    deps.feedback('success');
    return { tone: 'success', text: 'Your purchases are restored.' };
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
