import { describe, expect, it } from 'vitest';

import { MemoryCollection } from '../store/collection';

import { BillingAccounts, type BillingAccount, type Claim } from './accounts';
import { MinuteMeter, resolvePlan, type UsageRow } from './meter';

function setup(nowIso: string, account?: Partial<BillingAccount>) {
  let now = new Date(nowIso);
  const rows = new MemoryCollection<UsageRow>();
  const accounts = new BillingAccounts(
    new MemoryCollection<BillingAccount>(),
    new MemoryCollection<Claim>(),
    () => now,
  );
  const meter = new MinuteMeter(rows, accounts, () => now, {
    complimentary: (id) => id === 'owner',
  });
  return {
    meter,
    accounts,
    rows,
    at: (iso: string) => {
      now = new Date(iso);
    },
    seed: async () => {
      await accounts.ensure('u');
      if (account) await accounts.update('u', (a) => ({ ...a, ...account }));
    },
  };
}

const plusEntitlement = {
  plan: 'plus' as const,
  product_id: 'twring_plus_monthly',
  store: 'app_store' as const,
  period_started_at: '2027-02-05T08:00:00.000Z',
  expires_at: '2027-03-05T08:00:00.000Z',
  founding_product: false,
  checked_at: '2027-02-05T08:00:00.000Z',
};

describe('MinuteMeter', () => {
  it('Free: 15 minutes a UTC month, Listen at 900 characters a minute', async () => {
    const t = setup('2027-02-10T10:00:00Z');
    await t.seed();
    await t.meter.debit('u', 600, 'call');
    await t.meter.debit('u', 60, 'listen');
    expect((await t.meter.standing('u')).secondsLeft).toBe(240);
    t.at('2027-03-01T00:00:01Z');
    expect((await t.meter.standing('u')).secondsLeft).toBe(900);
  });

  it('spends plan minutes first, then top-up, and never goes below zero', async () => {
    const t = setup('2027-02-10T10:00:00Z', { topup_seconds: 120 });
    await t.seed();
    await t.meter.debit('u', 960, 'call');
    const s = await t.meter.standing('u');
    expect(s.topup).toBe(60);
    expect(s.secondsLeft).toBe(60);
    await t.meter.debit('u', 500, 'call');
    expect((await t.meter.standing('u')).secondsLeft).toBe(0);
    expect((await t.meter.standing('u')).topup).toBe(0);
  });

  it('Plus: 120 minutes per store period; a renewal starts a fresh bucket; a call started before renewal counts in the old period', async () => {
    const t = setup('2027-02-20T10:00:00Z', { entitlement: plusEntitlement });
    await t.seed();
    await t.meter.debit('u', 7000, 'call');
    expect((await t.meter.standing('u')).secondsLeft).toBe(200);
    await t.accounts.update('u', (a) => ({
      ...a,
      entitlement: {
        ...plusEntitlement,
        period_started_at: '2027-03-05T08:00:00.000Z',
        expires_at: '2027-04-05T08:00:00.000Z',
      },
    }));
    t.at('2027-03-05T08:10:00Z');
    await t.meter.debit('u', 300, 'call', new Date('2027-03-05T07:59:00Z'));
    expect((await t.meter.standing('u')).secondsLeft).toBe(7200);
    const old = (await t.rows.read()).find((r) => r.period === 'p:2027-02-05T08:00:00.000Z');
    expect(old?.period_seconds).toBe(7300);
  });

  it('a call started before a renewal with no earlier usage row counts in the new period', async () => {
    const t = setup('2027-03-05T08:10:00Z', {
      entitlement: {
        ...plusEntitlement,
        period_started_at: '2027-03-05T08:00:00.000Z',
        expires_at: '2027-04-05T08:00:00.000Z',
      },
    });
    await t.seed();
    await t.meter.debit('u', 300, 'call', new Date('2027-03-05T07:59:00Z'));
    expect((await t.meter.standing('u')).secondsLeft).toBe(6900);
  });

  it('a trial call that ends after a first purchase counts in the trial, not the new paid bucket', async () => {
    const t = setup('2027-03-05T08:10:00Z', {
      trial_started_at: '2027-03-03T09:00:00.000Z',
      entitlement: {
        ...plusEntitlement,
        period_started_at: '2027-03-05T08:00:00.000Z',
        expires_at: '2027-04-05T08:00:00.000Z',
      },
    });
    await t.seed();
    await t.meter.debit('u', 300, 'call', new Date('2027-03-05T07:50:00Z'));
    expect((await t.meter.standing('u')).secondsLeft).toBe(7200);
    expect((await t.rows.read()).map((r) => [r.period, r.period_seconds])).toEqual([
      ['d:trial', 300],
    ]);
  });

  it('a Free call that ends after a first purchase counts in that Free month', async () => {
    const t = setup('2027-03-05T08:10:00Z');
    await t.seed();
    t.at('2027-03-05T07:00:00Z');
    await t.meter.debit('u', 60, 'call');
    t.at('2027-03-05T08:10:00Z');
    await t.accounts.update('u', (a) => ({
      ...a,
      entitlement: {
        ...plusEntitlement,
        period_started_at: '2027-03-05T08:00:00.000Z',
        expires_at: '2027-04-05T08:00:00.000Z',
      },
    }));
    await t.meter.debit('u', 300, 'call', new Date('2027-03-05T07:50:00Z'));
    expect((await t.meter.standing('u')).secondsLeft).toBe(7200);
    const free = (await t.rows.read()).find((r) => r.period.startsWith('m:'));
    expect(free?.period_seconds).toBe(360);
  });

  it('trial: 30 minutes a UTC day for 7 days, then Free', async () => {
    const t = setup('2027-02-02T10:00:00Z', { trial_started_at: '2027-02-02T09:00:00.000Z' });
    await t.seed();
    await t.meter.debit('u', 1800, 'call');
    expect((await t.meter.standing('u')).secondsLeft).toBe(0);
    t.at('2027-02-03T00:00:01Z');
    expect((await t.meter.standing('u')).secondsLeft).toBe(1800);
    t.at('2027-02-09T09:00:01Z');
    expect((await t.meter.standing('u')).plan.id).toBe('free');
  });

  it("testers' month: 60 call minutes a day, Listen and voice notes not counted", async () => {
    const t = setup('2027-02-02T10:00:00Z', { tester_until: '2027-03-02T23:59:59.000Z' });
    await t.seed();
    await t.meter.debit('u', 600, 'listen');
    await t.meter.debit('u', 600, 'voice_note');
    expect((await t.meter.standing('u')).secondsLeft).toBe(3600);
    await t.meter.debit('u', 600, 'call');
    expect((await t.meter.standing('u')).secondsLeft).toBe(3000);
  });

  it('complimentary accounts are unlimited', async () => {
    const t = setup('2027-02-02T10:00:00Z');
    await t.accounts.ensure('owner');
    await t.meter.debit('owner', 99_999, 'call');
    expect((await t.meter.standing('owner')).secondsLeft).toBeNull();
    expect(await t.rows.read()).toEqual([]);
  });

  it('ignores zero, negative and non-finite debits', async () => {
    const t = setup('2027-02-10T10:00:00Z');
    await t.seed();
    await t.meter.debit('u', 0, 'call');
    await t.meter.debit('u', -5, 'call');
    await t.meter.debit('u', Number.NaN, 'call');
    await t.meter.debit('u', Number.POSITIVE_INFINITY, 'call');
    expect(await t.rows.read()).toEqual([]);
  });

  it('drops usage rows not touched for 70 days', async () => {
    const t = setup('2027-01-10T10:00:00Z');
    await t.seed();
    await t.meter.debit('u', 60, 'call');
    t.at('2027-04-01T10:00:00Z');
    await t.meter.debit('u', 60, 'call');
    expect((await t.rows.read()).map((r) => r.period)).toEqual(['m:2027-04']);
  });
});

describe('resolvePlan', () => {
  const base: BillingAccount = {
    user_id: 'u',
    first_seen_at: '2027-01-01T00:00:00.000Z',
    existing: false,
    founding: false,
    topup_seconds: 0,
    credited_transactions: [],
    updated_at: '2027-01-01T00:00:00.000Z',
  };
  const now = new Date('2027-02-10T10:00:00Z');

  it('orders complimentary, tester, store, trial, free', () => {
    const all: BillingAccount = {
      ...base,
      tester_until: '2027-03-01T00:00:00.000Z',
      entitlement: plusEntitlement,
      trial_started_at: '2027-02-09T00:00:00.000Z',
    };
    expect(resolvePlan(all, now, true).id).toBe('complimentary');
    expect(resolvePlan(all, now, false).id).toBe('tester');
    expect(resolvePlan({ ...all, tester_until: '2027-02-01T00:00:00.000Z' }, now, false)).toEqual({
      id: 'plus',
      period: {
        key: 'p:2027-02-05T08:00:00.000Z',
        startsAt: new Date('2027-02-05T08:00:00.000Z'),
        endsAt: new Date('2027-03-05T08:00:00.000Z'),
      },
    });
    const trial: BillingAccount = { ...base, trial_started_at: '2027-02-09T00:00:00.000Z' };
    expect(resolvePlan(trial, now, false)).toEqual({
      id: 'trial',
      period: null,
      trialEndsAt: new Date('2027-02-16T00:00:00.000Z'),
    });
    expect(resolvePlan(base, now, false)).toMatchObject({
      id: 'free',
      period: { key: 'm:2027-02' },
    });
  });

  it('an expired store entitlement falls back to Free', () => {
    const expired = {
      ...base,
      entitlement: { ...plusEntitlement, expires_at: '2027-02-10T10:00:00.000Z' },
    };
    expect(resolvePlan(expired, now, false).id).toBe('free');
  });
});
