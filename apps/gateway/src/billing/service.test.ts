import { describe, expect, it, vi } from 'vitest';

import { MemoryCollection, type Collection } from '../store/collection';

import { BillingAccounts, type BillingAccount, type Claim } from './accounts';
import { MinuteMeter, type UsageRow } from './meter';
import { BillingService, type BillingMode } from './service';

interface Stores {
  rows: Collection<UsageRow>;
  accounts: Collection<BillingAccount>;
  claims: Collection<Claim>;
}

const HASH_KEY = 'k'.repeat(32);

/** A collection whose every read and write fails, as a damaged file does. */
function brokenCollection<T>(): Collection<T> {
  return {
    read: () => Promise.reject(new Error('disk')),
    update: () => Promise.reject(new Error('disk')),
  };
}

function service(
  opts: {
    mode: BillingMode;
    startAt?: Date;
    now?: string;
    previewUsers?: string[];
    sharedStores?: { stores: Stores };
    brokenStore?: boolean;
    warn?: (fields: object, message?: string) => void;
  } = { mode: 'on' },
) {
  const now = new Date(opts.now ?? '2027-02-10T00:00:00Z');
  const clock = () => now;
  const stores: Stores = opts.sharedStores?.stores ?? {
    rows: opts.brokenStore ? brokenCollection() : new MemoryCollection<UsageRow>(),
    accounts: opts.brokenStore ? brokenCollection() : new MemoryCollection<BillingAccount>(),
    claims: new MemoryCollection<Claim>(),
  };
  const accounts = new BillingAccounts(stores.accounts, stores.claims, clock);
  const meter = new MinuteMeter(stores.rows, accounts, clock, { complimentary: () => false });
  const billing = new BillingService({
    mode: opts.mode,
    ...(opts.startAt !== undefined && { startAt: opts.startAt }),
    ...(opts.previewUsers !== undefined && { previewUsers: new Set(opts.previewUsers) }),
    meter,
    accounts,
    hashKey: HASH_KEY,
    now: clock,
    logger: { warn: opts.warn ?? (() => undefined) },
  });
  return Object.assign(billing, { stores });
}

const flush = () => new Promise((resolve) => setImmediate(resolve));

describe('BillingService', () => {
  it('off: never consulted by routes (enforcing false, admits)', async () => {
    const s = service({ mode: 'off' });
    expect(s.enforcing()).toBe(false);
    expect(s.enforcing('u')).toBe(false);
    expect(await s.admitCall('u')).toEqual({ admitted: true });
  });

  it('off: a debit writes nothing', async () => {
    const s = service({ mode: 'off' });
    s.debit('u', 60, 'call');
    await flush();
    expect(await s.stores.rows.read()).toEqual([]);
  });

  it('shadow: debits but never refuses', async () => {
    const s = service({ mode: 'shadow' });
    expect(s.enforcing('u')).toBe(false);
    s.debit('u', 5000, 'call');
    await flush();
    expect(await s.admitCall('u')).toEqual({ admitted: true });
    expect(await s.noMinutes('u')).toBe(false);
    expect((await s.standing('u')).secondsLeft).toBe(0);
  });

  it('on before BILLING_START_AT behaves like shadow; after it, refuses with the period end', async () => {
    const startAt = new Date('2027-02-01T00:00:00Z');
    const s = service({ mode: 'on', startAt, now: '2027-01-31T23:00:00Z' });
    expect(s.enforcing('u')).toBe(false);
    s.debit('u', 5000, 'call');
    await flush();
    expect((await s.admitCall('u')).admitted).toBe(true);
    const later = service({ mode: 'on', startAt, now: '2027-02-10T00:00:00Z', sharedStores: s });
    expect(later.enforcing()).toBe(true);
    later.debit('u', 900, 'call');
    await flush();
    expect(await later.admitCall('u')).toEqual({
      admitted: false,
      plan: 'free',
      resetsAt: new Date('2027-03-01T00:00:00Z'),
    });
    expect(await later.canSpend('u')).toBe(false);
    expect(await later.noMinutes('u')).toBe(true);
  });

  it('admits with secondsLeft so the call is cut at the right second', async () => {
    const s = service({ mode: 'on', startAt: new Date(0), now: '2027-02-10T00:00:00Z' });
    s.debit('u', 840, 'call');
    await flush();
    expect(await s.admitCall('u')).toEqual({ admitted: true, secondsLeft: 60 });
  });

  it('a trial refusal comes back at the next UTC midnight, or at the trial end if sooner', async () => {
    const s = service({ mode: 'on', startAt: new Date(0), now: '2027-02-10T15:00:00Z' });
    await s.standing('u');
    const accounts = new BillingAccounts(s.stores.accounts, s.stores.claims, () => new Date());
    await accounts.update('u', (a) => ({ ...a, trial_started_at: '2027-02-08T09:00:00.000Z' }));
    s.debit('u', 1800, 'call');
    await flush();
    expect(await s.admitCall('u')).toEqual({
      admitted: false,
      plan: 'trial',
      resetsAt: new Date('2027-02-11T00:00:00Z'),
    });
    await accounts.update('u', (a) => ({ ...a, trial_started_at: '2027-02-03T18:00:00.000Z' }));
    expect(await s.admitCall('u')).toEqual({
      admitted: false,
      plan: 'trial',
      resetsAt: new Date('2027-02-10T18:00:00Z'),
    });
  });

  it('shadow: a store review login (preview) is enforced early; everyone else is not', async () => {
    const s = service({ mode: 'shadow', previewUsers: ['reviewer'], now: '2027-01-12T00:00:00Z' });
    expect(s.enforcing('reviewer')).toBe(true);
    expect(s.enforcing()).toBe(false);
    s.debit('reviewer', 900, 'call');
    s.debit('u', 900, 'call');
    await flush();
    expect((await s.admitCall('reviewer')).admitted).toBe(false);
    expect(await s.admitCall('u')).toEqual({ admitted: true });
  });

  it('off: a preview user is not enforced either', () => {
    const s = service({ mode: 'off', previewUsers: ['reviewer'] });
    expect(s.enforcing('reviewer')).toBe(false);
  });

  it('standing with an email stores its keyed hash on first sight', async () => {
    const s = service({ mode: 'shadow' });
    await s.standing('u', 'A.Person+x@Gmail.com');
    const [account] = await s.stores.accounts.read();
    expect(account?.email_hash).toMatch(/^[0-9a-f]{64}$/);
    expect(account?.email_hash).not.toContain('person');
  });

  it('fails open and logs when the store breaks', async () => {
    const warn = vi.fn();
    const s = service({ mode: 'on', startAt: new Date(0), brokenStore: true, warn });
    expect(await s.admitCall('u')).toEqual({ admitted: true });
    expect(warn).toHaveBeenCalledWith(
      expect.objectContaining({ event: 'billing_unavailable' }),
      expect.any(String),
    );
  });

  it('a failed debit is logged, never thrown', async () => {
    const warn = vi.fn();
    const s = service({ mode: 'on', startAt: new Date(0), brokenStore: true, warn });
    expect(() => s.debit('u', 30, 'call')).not.toThrow();
    await flush();
    expect(warn).toHaveBeenCalledWith(
      expect.objectContaining({ event: 'billing_debit_failed', kind: 'call' }),
      expect.any(String),
    );
  });
});
