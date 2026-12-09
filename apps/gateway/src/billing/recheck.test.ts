import { describe, expect, it } from 'vitest';

import { fakeRest, memoryAccounts, subscribed, USER } from '../../test/fixtures/revenuecat';
import { MemoryCollection } from '../store/collection';

import { MinuteMeter, type UsageRow } from './meter';
import { RevenueCatSync } from './revenuecat';
import { BillingService } from './service';

const DAY_MS = 86_400_000;

function setup(now: Date, withRevenueCat = true) {
  const clock = () => now;
  const accounts = memoryAccounts(clock);
  const rest = fakeRest();
  const warnings: object[] = [];
  const sync = new RevenueCatSync({
    accounts,
    fetchSubscriber: (id) => rest.fetch(id),
    acceptSandbox: () => false,
    now: clock,
    logger: { info: () => undefined, warn: () => undefined },
  });
  const billing = new BillingService({
    mode: 'on',
    meter: new MinuteMeter(new MemoryCollection<UsageRow>(), accounts, clock, {
      complimentary: () => false,
    }),
    accounts,
    hashKey: 'k'.repeat(32),
    now: clock,
    logger: { warn: (fields) => warnings.push(fields) },
    ...(withRevenueCat && { revenueCat: sync }),
  });
  return { accounts, rest, billing, warnings };
}

const entitlement = (expiresAt: string, checkedAt: string) => ({
  plan: 'plus' as const,
  product_id: 'twring_plus_monthly',
  store: 'app_store' as const,
  period_started_at: '2027-02-01T00:00:00Z',
  expires_at: expiresAt,
  founding_product: false,
  checked_at: checkedAt,
});

const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

describe('RevenueCat re-check', () => {
  it('re-reads an entitlement that expired an hour ago and keeps it when RevenueCat says it renewed', async () => {
    const now = new Date('2027-03-01T01:00:00Z');
    const { accounts, rest, billing } = setup(now);
    await accounts.ensure(USER);
    await accounts.update(USER, (a) => ({
      ...a,
      entitlement: entitlement('2027-03-01T00:00:00Z', '2027-03-01T00:30:00Z'),
    }));
    rest.set(
      USER,
      subscribed('plus', { purchase: '2027-03-01T00:00:00Z', expires: '2027-04-01T00:00:00Z' }),
    );
    expect(await billing.recheckStale(DAY_MS)).toBe(1);
    expect((await accounts.get(USER))!.entitlement).toMatchObject({
      period_started_at: '2027-03-01T00:00:00.000Z',
      expires_at: '2027-04-01T00:00:00.000Z',
      checked_at: now.toISOString(),
    });
  });

  it('leaves fresh entitlements and long-ended ones alone', async () => {
    const now = new Date('2027-03-10T00:00:00Z');
    const { accounts, rest, billing } = setup(now);
    await accounts.ensure(uuid(1));
    await accounts.update(uuid(1), (a) => ({
      ...a,
      entitlement: entitlement('2027-04-01T00:00:00Z', '2027-03-09T12:00:00Z'),
    }));
    await accounts.ensure(uuid(2));
    expect(await billing.recheckStale(DAY_MS)).toBe(0);
    expect(rest.calls).toHaveLength(0);
  });

  it('reads at most 50 accounts a run, the longest unchecked first', async () => {
    const now = new Date('2027-02-20T00:00:00Z');
    const { accounts, rest, billing } = setup(now);
    for (let i = 1; i <= 60; i += 1) {
      await accounts.ensure(uuid(i));
      const checked = new Date(Date.parse('2027-02-10T00:00:00Z') - i * 60_000).toISOString();
      await accounts.update(uuid(i), (a) => ({
        ...a,
        entitlement: entitlement('2027-03-01T00:00:00Z', checked),
      }));
    }
    rest.failNext(1);
    expect(await billing.recheckStale(DAY_MS)).toBe(50);
    expect(rest.calls).toHaveLength(50);
    expect(rest.calls[0]).toBe(uuid(60));
    expect(rest.calls).not.toContain(uuid(1));
  });

  it('a failed read is logged and the run goes on', async () => {
    const now = new Date('2027-02-20T00:00:00Z');
    const { accounts, rest, billing, warnings } = setup(now);
    for (const n of [1, 2]) {
      await accounts.ensure(uuid(n));
      await accounts.update(uuid(n), (a) => ({
        ...a,
        entitlement: entitlement('2027-03-01T00:00:00Z', '2027-02-01T00:00:00Z'),
      }));
    }
    rest.failNext(1);
    expect(await billing.recheckStale(DAY_MS)).toBe(2);
    expect(rest.calls).toHaveLength(2);
    expect(warnings).toContainEqual(
      expect.objectContaining({ event: 'revenuecat_recheck_failed' }),
    );
  });

  it('re-reads a person whose plan refresh failed, so a missed purchase webhook is caught', async () => {
    const now = new Date('2027-02-20T00:00:00Z');
    const { accounts, rest, billing } = setup(now);
    rest.set(
      USER,
      subscribed('plus', { purchase: '2027-02-19T00:00:00Z', expires: '2027-03-19T00:00:00Z' }),
    );
    rest.failNext(1);
    await expect(billing.refreshPlan(USER)).rejects.toBeDefined();
    expect((await accounts.get(USER))!.entitlement).toBeUndefined();
    expect(await billing.recheckStale(DAY_MS)).toBe(1);
    expect((await accounts.get(USER))!.entitlement).toMatchObject({ plan: 'plus' });
    expect((await accounts.get(USER))!.plan_check_due).toBeUndefined();
    expect(await billing.recheckStale(DAY_MS)).toBe(0);
  });

  it('does nothing without REVENUECAT_SECRET_KEY', async () => {
    const now = new Date('2027-02-20T00:00:00Z');
    const { accounts, billing, rest } = setup(now, false);
    await accounts.ensure(USER);
    await accounts.update(USER, (a) => ({
      ...a,
      entitlement: entitlement('2027-03-01T00:00:00Z', '2027-02-01T00:00:00Z'),
    }));
    expect(await billing.recheckStale(DAY_MS)).toBe(0);
    expect(await billing.refreshPlan(USER)).toBe(false);
    expect(rest.calls).toHaveLength(0);
  });

  it('refreshPlan creates the account first, so a brand-new buyer gets the plan', async () => {
    const now = new Date('2027-02-20T00:00:00Z');
    const { accounts, rest, billing } = setup(now);
    rest.set(USER, subscribed('pro', { expires: '2027-03-20T00:00:00Z' }));
    expect(await billing.refreshPlan(USER)).toBe(true);
    expect((await accounts.get(USER))!.entitlement?.plan).toBe('pro');
  });
});
