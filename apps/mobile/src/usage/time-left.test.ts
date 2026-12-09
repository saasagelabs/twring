import type { MeUsagePlan, MeUsageResponse } from '@twring/contracts';
import { describe, expect, it } from 'vitest';

import {
  remainingAtConnect,
  timeLeftCopy,
  timeLeftKind,
  timeLeftNotice,
  TIME_LEFT_COPY,
} from './time-left';

const usage = (used: number, allowed: number | null): MeUsageResponse => ({
  day: '2026-11-23',
  resets_at: '2026-11-24T00:00:00.000Z',
  call_seconds_used: used,
  call_seconds_allowed: allowed,
  calls_used: 1,
  calls_allowed: 50,
});

describe('remainingAtConnect', () => {
  it('is allowed minus used', () => {
    expect(remainingAtConnect(usage(600, 3600))).toBe(3000);
  });
  it('clamps at zero', () => {
    expect(remainingAtConnect(usage(4000, 3600))).toBe(0);
  });
  it('is undefined when calling is unlimited', () => {
    expect(remainingAtConnect(usage(600, null))).toBeUndefined();
  });
  it('is undefined when the fetch failed', () => {
    expect(remainingAtConnect(undefined)).toBeUndefined();
  });
});

const plan: MeUsagePlan = {
  billing: 'on',
  id: 'free',
  period_seconds_allowed: 900,
  period_seconds_used: 0,
  period_resets_at: '2027-03-01T00:00:00.000Z',
  day_seconds_allowed: null,
  day_seconds_used: 0,
  topup_seconds: 0,
  seconds_left: 900,
  offering: 'default',
  can_buy_topup: false,
  paywall: true,
  storage_bytes_allowed: 104857600,
  trial_available: false,
};

describe('remainingAtConnect with a plan (ADR-057)', () => {
  it('uses plan minutes when billing is on', () => {
    expect(remainingAtConnect({ ...usage(0, 3600), plan: { ...plan, seconds_left: 240 } })).toBe(
      240,
    );
  });
  it('unlimited plan shows nothing', () => {
    expect(
      remainingAtConnect({ ...usage(0, null), plan: { ...plan, seconds_left: null } }),
    ).toBeUndefined();
  });
  // A preview user (BILLING_PREVIEW_USERS) or anyone before BILLING_START_AT keeps the daily
  // seconds while their plan is enforced: the gateway ends the call at whichever runs out first.
  it('an unlimited plan still warns before a finite daily allowance ends the call', () => {
    const u = { ...usage(3400, 3600), plan: { ...plan, seconds_left: null } };
    expect(remainingAtConnect(u)).toBe(200);
    expect(timeLeftKind(u)).toBe('daily');
  });
  it('the daily allowance wins when it runs out before the plan minutes', () => {
    const u = { ...usage(3500, 3600), plan: { ...plan, seconds_left: 18_000 } };
    expect(remainingAtConnect(u)).toBe(100);
    expect(timeLeftKind(u)).toBe('daily');
  });
  it('the plan minutes win when they run out first', () => {
    const u = { ...usage(3000, 3600), plan: { ...plan, seconds_left: 240 } };
    expect(remainingAtConnect(u)).toBe(240);
    expect(timeLeftKind(u)).toBe('plan');
  });
  it('keeps the daily allowance while billing is shadow or off', () => {
    for (const billing of ['shadow', 'off'] as const)
      expect(
        remainingAtConnect({ ...usage(600, 3600), plan: { ...plan, billing, seconds_left: 10 } }),
      ).toBe(3000);
  });
});

describe('timeLeftCopy', () => {
  it('plan copy talks about voice minutes, not today', () => {
    expect(timeLeftCopy('five', 'plan')).toBe('About 5 voice minutes left.');
    expect(timeLeftCopy('one', 'plan')).toBe(
      'About 1 voice minute left. Choose a plan in Settings.',
    );
    expect(timeLeftCopy('one', 'paid')).toBe(
      'About 1 voice minute left. Top up or choose a plan in Settings.',
    );
    expect(timeLeftCopy('five', 'paid')).toBe('About 5 voice minutes left.');
    expect(timeLeftCopy('five', 'daily')).toBe('About 5 minutes of calling left today.');
    expect(timeLeftCopy('one', 'daily')).toBe('About 1 minute of calling left today.');
  });
  it('offers a top-up only to Plus and Pro; Free and trial can only choose a plan', () => {
    expect(timeLeftKind({ ...usage(0, 3600), plan: { ...plan, id: 'trial' } })).toBe('plan');
    expect(timeLeftKind({ ...usage(0, 3600), plan: { ...plan, id: 'plus' } })).toBe('paid');
    expect(timeLeftKind({ ...usage(0, 3600), plan: { ...plan, id: 'pro' } })).toBe('paid');
  });

  it('never sends a tester (paywall hidden) to choose a plan or top up', () => {
    const tester = {
      ...usage(0, null),
      plan: { ...plan, id: 'tester' as const, paywall: false, offering: 'none' as const },
    };
    const kind = timeLeftKind(tester);
    expect(timeLeftCopy('one', kind)).toBe('About 1 voice minute left.');
    expect(timeLeftCopy('five', kind)).toBe('About 5 voice minutes left.');
  });

  it('picks plan wording only when billing is on', () => {
    expect(timeLeftKind({ ...usage(0, 3600), plan })).toBe('plan');
    expect(timeLeftKind({ ...usage(0, 3600), plan: { ...plan, billing: 'shadow' } })).toBe('daily');
    expect(timeLeftKind(usage(0, 3600))).toBe('daily');
    expect(timeLeftKind(undefined)).toBe('daily');
  });
});

describe('timeLeftNotice', () => {
  it('shows nothing with plenty of time', () => {
    expect(timeLeftNotice(3000, 0)).toBeUndefined();
    expect(timeLeftNotice(301, 0)).toBeUndefined();
  });
  it('shows the 5 minute line at exactly 5:00', () => {
    expect(timeLeftNotice(300, 0)).toBe('five');
    expect(timeLeftNotice(600, 300_000)).toBe('five');
  });
  it('shows the 5 minute line under 5:00', () => {
    expect(timeLeftNotice(600, 400_000)).toBe('five');
    expect(timeLeftNotice(200, 0)).toBe('five');
  });
  it('shows the 1 minute line at exactly 1:00 and under', () => {
    expect(timeLeftNotice(60, 0)).toBe('one');
    expect(timeLeftNotice(600, 540_000)).toBe('one');
    expect(timeLeftNotice(600, 580_000)).toBe('one');
  });
  it('shows the 1 minute line at zero and past it', () => {
    expect(timeLeftNotice(0, 0)).toBe('one');
    expect(timeLeftNotice(60, 120_000)).toBe('one');
  });
  it('shows nothing when unlimited or usage is unknown', () => {
    expect(timeLeftNotice(undefined, 999_999_000)).toBeUndefined();
  });
  it('copy has no em dash', () => {
    for (const kind of Object.values(TIME_LEFT_COPY))
      for (const line of Object.values(kind)) expect(line).not.toContain('\u2014');
  });
});
