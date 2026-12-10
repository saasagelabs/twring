import type { MeUsageResponse } from '@twring/contracts';

import type { Purchases } from '@/platform/purchases';

export interface BillingSignInDeps {
  purchases(): Purchases | undefined;
  /** Twring's own service (never a self-hosted one); undefined when it cannot be reached. */
  api():
    | {
        claimDevice(deviceId: string): Promise<void>;
        startTrial(deviceId: string): Promise<{ ends_at: string }>;
        usage(): Promise<MeUsageResponse>;
      }
    | undefined;
  deviceId(): Promise<string>;
  /** A failed step, by name only. */
  failed(step: 'store' | 'device' | 'trial' | 'store_sign_out'): void;
}

export interface BillingSignIn {
  /** After a hosted sign-in. Never throws and never blocks sign-in: a failed step is logged. */
  signedIn(userId: string): Promise<void>;
  /** Before signing out, next to dropping the push registration. Never throws. */
  signedOut(): Promise<void>;
}

/**
 * Plan work at sign-in (ADR-057): the store learns the Twring account, the server learns this
 * phone (one free account per phone, with or without notifications), and a new person starts the
 * one trial. Each step runs once per account per launch.
 */
export function createBillingSignIn(deps: BillingSignInDeps): BillingSignIn {
  let current: string | undefined;

  return {
    async signedIn(userId) {
      if (current === userId) return;
      current = userId;
      try {
        await deps.purchases()?.configure(userId);
      } catch {
        deps.failed('store');
      }
      const api = deps.api();
      if (api === undefined) return;
      let deviceId: string;
      try {
        deviceId = await deps.deviceId();
        await api.claimDevice(deviceId);
      } catch {
        // A 404 (billing off on this server) lands here too, and is fine.
        deps.failed('device');
        return;
      }
      try {
        const plan = (await api.usage()).plan;
        if (plan?.trial_available === true) await api.startTrial(deviceId);
      } catch {
        deps.failed('trial');
      }
    },
    async signedOut() {
      current = undefined;
      try {
        await deps.purchases()?.signOut();
      } catch {
        deps.failed('store_sign_out');
      }
    },
  };
}
