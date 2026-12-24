import type { MeUsageResponse } from '@twring/contracts';

import type { Purchases } from '@/platform/purchases';

import { ApiError } from '../api/client';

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
  /**
   * After a hosted sign-in, and again at each access change or return to the app. Never throws
   * and never blocks sign-in: a failed step is logged. `member`: the person has a place.
   */
  signedIn(userId: string, member: boolean): Promise<void>;
  /** Before signing out, next to dropping the push registration. Never throws. */
  signedOut(): Promise<void>;
}

/** A refusal the server will give again (billing off, trial taken): never asked twice. */
function final(error: unknown): boolean {
  return (
    error instanceof ApiError &&
    error.kind === 'http' &&
    error.status !== undefined &&
    error.status >= 400 &&
    error.status < 500 &&
    error.status !== 408 &&
    error.status !== 429 &&
    // No place yet: asked again once the person has one.
    error.code !== 'not_invited'
  );
}

/**
 * Plan work at sign-in (ADR-057): the store learns the Twring account, the server learns this
 * phone (one free account per phone, with or without notifications), and a new person starts the
 * one trial. The store step runs once per account per launch; the phone and trial steps wait for
 * a place and run until the server gives an answer, tried again only at the next call here.
 */
export function createBillingSignIn(deps: BillingSignInDeps): BillingSignIn {
  let current: string | undefined;
  let deviceDone = false;
  let trialDone = false;
  let running: Promise<void> | undefined;

  async function planSteps(userId: string): Promise<void> {
    const api = deps.api();
    if (api === undefined) return;
    let deviceId: string;
    try {
      deviceId = await deps.deviceId();
      if (!deviceDone) await api.claimDevice(deviceId);
      if (current !== userId) return;
      deviceDone = true;
    } catch (error) {
      // A 404 (billing off on this server) lands here too, and is fine.
      deps.failed('device');
      if (final(error) && current === userId) deviceDone = trialDone = true;
      return;
    }
    try {
      const plan = (await api.usage()).plan;
      if (plan?.trial_available === true) await api.startTrial(deviceId);
      if (current === userId) trialDone = true;
    } catch (error) {
      deps.failed('trial');
      if (final(error) && current === userId) trialDone = true;
    }
  }

  return {
    async signedIn(userId, member) {
      if (current !== userId) {
        current = userId;
        deviceDone = trialDone = false;
        try {
          await deps.purchases()?.configure(userId);
        } catch {
          deps.failed('store');
        }
      }
      if (!member || (deviceDone && trialDone) || current !== userId) return;
      if (running !== undefined) return running;
      running = planSteps(userId).finally(() => {
        running = undefined;
      });
      return running;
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
