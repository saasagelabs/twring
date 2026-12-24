import type { MeUsageResponse } from '@twring/contracts';
import { describe, expect, it, vi } from 'vitest';

import type { Purchases } from '@/platform/purchases';

import { ApiError } from '../api/client';

import { createBillingSignIn } from './sign-in';

const DEVICE = `android-${'a'.repeat(32)}`;

function usage(trialAvailable: boolean | undefined): MeUsageResponse {
  return {
    day: '2027-02-02',
    resets_at: '2027-02-03T00:00:00.000Z',
    call_seconds_used: 0,
    call_seconds_allowed: null,
    calls_used: 0,
    calls_allowed: null,
    ...(trialAvailable !== undefined && {
      plan: {
        billing: 'on',
        id: 'free',
        period_seconds_allowed: 900,
        period_seconds_used: 0,
        period_resets_at: null,
        day_seconds_allowed: null,
        day_seconds_used: 0,
        topup_seconds: 0,
        seconds_left: 900,
        offering: 'default',
        can_buy_topup: false,
        paywall: true,
        storage_bytes_allowed: 1,
        trial_available: trialAvailable,
      },
    }),
  };
}

function setup(opts: { trial?: boolean; store?: boolean } = {}) {
  const store = {
    configure: vi.fn<(userId: string) => Promise<void>>(() => Promise.resolve()),
    signOut: vi.fn<() => Promise<void>>(() => Promise.resolve()),
  };
  const api = {
    claimDevice: vi.fn(() => Promise.resolve()),
    startTrial: vi.fn(() => Promise.resolve({ ends_at: '2027-02-09T00:00:00.000Z' })),
    usage: vi.fn(() => Promise.resolve(usage(opts.trial))),
  };
  const failed = vi.fn();
  const billing = createBillingSignIn({
    purchases: () => (opts.store === false ? undefined : (store as unknown as Purchases)),
    api: () => api,
    deviceId: () => Promise.resolve(DEVICE),
    failed,
  });
  return { billing, store, api, failed };
}

describe('billing at sign-in', () => {
  it('configures the store, claims the phone and starts the trial once', async () => {
    const { billing, store, api } = setup({ trial: true });
    await billing.signedIn('user-1', true);
    await billing.signedIn('user-1', true);
    expect(store.configure).toHaveBeenCalledWith('user-1');
    expect(store.configure).toHaveBeenCalledTimes(1);
    expect(api.claimDevice).toHaveBeenCalledWith(DEVICE);
    expect(api.startTrial).toHaveBeenCalledTimes(1);
    expect(api.startTrial).toHaveBeenCalledWith(DEVICE);
  });

  it('claims the phone without a trial, and without a store key', async () => {
    const { billing, api } = setup({ trial: false, store: false });
    await billing.signedIn('user-1', true);
    expect(api.claimDevice).toHaveBeenCalledTimes(1);
    expect(api.startTrial).not.toHaveBeenCalled();
  });

  it('billing off on the server: no plan, no trial', async () => {
    const { billing, api } = setup({});
    await billing.signedIn('user-1', true);
    expect(api.startTrial).not.toHaveBeenCalled();
  });

  it('a failing step never throws and the next steps still run where they can', async () => {
    const { billing, store, api, failed } = setup({ trial: true });
    store.configure.mockRejectedValueOnce(new Error('store down'));
    api.startTrial.mockRejectedValueOnce(new Error('409'));
    await expect(billing.signedIn('user-1', true)).resolves.toBeUndefined();
    expect(api.claimDevice).toHaveBeenCalled();
    expect(failed.mock.calls).toEqual([['store'], ['trial']]);
  });

  it('a refused device claim (billing off: 404) skips the trial', async () => {
    const { billing, api, failed } = setup({ trial: true });
    api.claimDevice.mockRejectedValueOnce(new Error('404'));
    await billing.signedIn('user-1', true);
    expect(api.usage).not.toHaveBeenCalled();
    expect(failed).toHaveBeenCalledWith('device');
  });

  it('sign-out logs the store out; a new account runs again', async () => {
    const { billing, store, api } = setup({ trial: false });
    await billing.signedIn('user-1', true);
    store.signOut.mockRejectedValueOnce(new Error('anonymous'));
    await expect(billing.signedOut()).resolves.toBeUndefined();
    expect(store.signOut).toHaveBeenCalledTimes(1);
    await billing.signedIn('user-1', true);
    expect(api.claimDevice).toHaveBeenCalledTimes(2);
  });
});

describe('billing at sign-in: edge cases', () => {
  it('a second account on the same phone, without a sign-out between, runs again for that account', async () => {
    const { billing, store, api } = setup({ trial: true });
    await billing.signedIn('user-1', true);
    await billing.signedIn('user-2', true);
    expect(store.configure.mock.calls).toEqual([['user-1'], ['user-2']]);
    expect(api.claimDevice).toHaveBeenCalledTimes(2);
    expect(api.startTrial).toHaveBeenCalledTimes(2);
  });

  it('a failing store, device id and usage read never throw', async () => {
    const { billing, store, api, failed } = setup({ trial: true });
    store.configure.mockRejectedValueOnce(new Error('store down'));
    api.usage.mockRejectedValueOnce(new Error('offline'));
    await expect(billing.signedIn('user-1', true)).resolves.toBeUndefined();
    expect(failed.mock.calls).toEqual([['store'], ['trial']]);
    expect(api.startTrial).not.toHaveBeenCalled();
  });

  it('a failing trial start never throws', async () => {
    const { billing, api, failed } = setup({ trial: true });
    api.startTrial.mockRejectedValueOnce(new Error('409'));
    await expect(billing.signedIn('user-1', true)).resolves.toBeUndefined();
    expect(failed).toHaveBeenCalledWith('trial');
  });

  it('a failing store sign-out never throws', async () => {
    const { billing, store, failed } = setup();
    store.signOut.mockRejectedValueOnce(new Error('x'));
    await expect(billing.signedOut()).resolves.toBeUndefined();
    expect(failed).toHaveBeenCalledWith('store_sign_out');
  });

  it('two sign-ins at once for one account run the work once', async () => {
    const { billing, store, api } = setup({ trial: true });
    await Promise.all([billing.signedIn('user-1', true), billing.signedIn('user-1', true)]);
    expect(store.configure).toHaveBeenCalledTimes(1);
    expect(api.startTrial).toHaveBeenCalledTimes(1);
  });
});

describe('billing at sign-in: waiting for a place', () => {
  const http = (status: number) => new ApiError('http', undefined, undefined, undefined, status);

  it('runs the device and trial steps only once the person has a place', async () => {
    const { billing, store, api } = setup({ trial: true });
    await billing.signedIn('user-1', false);
    expect(store.configure).toHaveBeenCalledTimes(1);
    expect(api.claimDevice).not.toHaveBeenCalled();
    await billing.signedIn('user-1', true);
    expect(store.configure).toHaveBeenCalledTimes(1);
    expect(api.claimDevice).toHaveBeenCalledTimes(1);
    expect(api.startTrial).toHaveBeenCalledTimes(1);
    await billing.signedIn('user-1', true);
    expect(api.claimDevice).toHaveBeenCalledTimes(1);
  });

  it('tries again at the next chance after a network error or a refusal', async () => {
    const { billing, api } = setup({ trial: true });
    api.claimDevice.mockRejectedValueOnce(new ApiError('network'));
    await billing.signedIn('user-1', true);
    expect(api.startTrial).not.toHaveBeenCalled();
    api.startTrial.mockRejectedValueOnce(http(503));
    await billing.signedIn('user-1', true);
    expect(api.claimDevice).toHaveBeenCalledTimes(2);
    await billing.signedIn('user-1', true);
    expect(api.claimDevice).toHaveBeenCalledTimes(2);
    expect(api.startTrial).toHaveBeenCalledTimes(2);
    await billing.signedIn('user-1', true);
    expect(api.startTrial).toHaveBeenCalledTimes(2);
  });

  it('a final answer (billing off 404, trial 409) is not asked again', async () => {
    const off = setup({ trial: true });
    off.api.claimDevice.mockRejectedValueOnce(http(404));
    await off.billing.signedIn('user-1', true);
    await off.billing.signedIn('user-1', true);
    expect(off.api.claimDevice).toHaveBeenCalledTimes(1);
    expect(off.api.usage).not.toHaveBeenCalled();

    const taken = setup({ trial: true });
    taken.api.startTrial.mockRejectedValueOnce(http(409));
    await taken.billing.signedIn('user-1', true);
    await taken.billing.signedIn('user-1', true);
    expect(taken.api.startTrial).toHaveBeenCalledTimes(1);
  });

  it('a no-place refusal (403 not_invited) is asked again once the person has a place', async () => {
    const { billing, api } = setup({ trial: true });
    api.claimDevice.mockRejectedValueOnce(
      new ApiError('http', 'not_invited', undefined, undefined, 403),
    );
    await billing.signedIn('user-1', true);
    await billing.signedIn('user-1', true);
    expect(api.claimDevice).toHaveBeenCalledTimes(2);
    expect(api.startTrial).toHaveBeenCalledTimes(1);
  });
});
