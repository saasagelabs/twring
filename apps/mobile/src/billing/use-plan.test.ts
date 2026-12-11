import { describe, expect, it, vi } from 'vitest';

vi.mock('@/api', () => ({ twringApi: () => undefined }));
vi.mock('@/servers/profiles', () => ({ profileStore: { active: () => ({ kind: 'hosted' }) } }));

import { loadPlan } from './use-plan';

const plan = (billing: 'off' | 'shadow' | 'on') => ({
  day: '2027-02-02',
  resets_at: '2027-02-03T00:00:00.000Z',
  call_seconds_used: 0,
  call_seconds_allowed: null,
  calls_used: 0,
  calls_allowed: null,
  plan: {
    billing,
    id: 'free' as const,
    period_seconds_allowed: 900,
    period_seconds_used: 0,
    period_resets_at: null,
    day_seconds_allowed: null,
    day_seconds_used: 0,
    topup_seconds: 0,
    seconds_left: 900,
    offering: 'default' as const,
    can_buy_topup: false,
    paywall: true,
    storage_bytes_allowed: 1,
    trial_available: false,
  },
});

describe('loadPlan', () => {
  it('gives the plan only while billing is on, on the hosted service', async () => {
    const api = (billing: 'off' | 'shadow' | 'on') => ({
      usage: () => Promise.resolve(plan(billing)),
    });
    expect((await loadPlan(api('on'), true))?.id).toBe('free');
    expect(await loadPlan(api('shadow'), true)).toBeUndefined();
    expect(await loadPlan(api('off'), true)).toBeUndefined();
    expect(await loadPlan(api('on'), false)).toBeUndefined();
    expect(await loadPlan(undefined, true)).toBeUndefined();
  });

  it('a failed read looks like billing off', async () => {
    expect(
      await loadPlan({ usage: () => Promise.reject(new Error('offline')) }, true),
    ).toBeUndefined();
  });
});
