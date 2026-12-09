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
    void s.debit('u', 60, 'call');
    await flush();
    expect(await s.stores.rows.read()).toEqual([]);
  });

  it('shadow: debits but never refuses', async () => {
    const s = service({ mode: 'shadow' });
    expect(s.enforcing('u')).toBe(false);
    void s.debit('u', 5000, 'call');
    await flush();
    expect(await s.admitCall('u')).toEqual({ admitted: true });
    expect(await s.noMinutes('u')).toBe(false);
    expect((await s.standing('u')).secondsLeft).toBe(0);
  });

  it('on before BILLING_START_AT behaves like shadow; after it, refuses with the period end', async () => {
    const startAt = new Date('2027-02-01T00:00:00Z');
    const s = service({ mode: 'on', startAt, now: '2027-01-31T23:00:00Z' });
    expect(s.enforcing('u')).toBe(false);
    void s.debit('u', 5000, 'call');
    await flush();
    expect((await s.admitCall('u')).admitted).toBe(true);
    const later = service({ mode: 'on', startAt, now: '2027-02-10T00:00:00Z', sharedStores: s });
    expect(later.enforcing()).toBe(true);
    void later.debit('u', 900, 'call');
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
    void s.debit('u', 840, 'call');
    await flush();
    expect(await s.admitCall('u')).toEqual({ admitted: true, secondsLeft: 60 });
  });

  it('a trial refusal comes back at the next UTC midnight, or at the trial end if sooner', async () => {
    const s = service({ mode: 'on', startAt: new Date(0), now: '2027-02-10T15:00:00Z' });
    await s.standing('u');
    const accounts = new BillingAccounts(s.stores.accounts, s.stores.claims, () => new Date());
    await accounts.update('u', (a) => ({ ...a, trial_started_at: '2027-02-08T09:00:00.000Z' }));
    void s.debit('u', 1800, 'call');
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
    void s.debit('reviewer', 900, 'call');
    void s.debit('u', 900, 'call');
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
  it('boundaries (verifier): one second left admits, exactly used up and over-used refuse', async () => {
    const s = service({ mode: 'on', startAt: new Date(0), now: '2027-02-10T00:00:00Z' });
    await s.debit('u', 899, 'call');
    expect(await s.admitCall('u')).toEqual({ admitted: true, secondsLeft: 1 });
    await s.debit('u', 1, 'call');
    expect((await s.admitCall('u')).admitted).toBe(false);
    await s.debit('u', 500, 'call');
    expect((await s.standing('u')).secondsLeft).toBe(0);
    expect((await s.admitCall('u')).admitted).toBe(false);
  });

  it('a zero, negative or non-finite debit (verifier) writes nothing', async () => {
    const s = service({ mode: 'on', startAt: new Date(0) });
    await s.debit('u', 0, 'call');
    await s.debit('u', -30, 'call');
    await s.debit('u', Number.NaN, 'call');
    expect(await s.stores.rows.read()).toEqual([]);
  });

  it('a debit (verifier) resolves when the write lands and never rejects, so a shutdown can wait', async () => {
    const warn = vi.fn();
    const broken = service({ mode: 'on', startAt: new Date(0), brokenStore: true, warn });
    await expect(broken.debit('u', 60, 'call')).resolves.toBeUndefined();
    expect(warn).toHaveBeenCalledWith(
      expect.objectContaining({ event: 'billing_debit_failed' }),
      expect.any(String),
    );
    const s = service({ mode: 'shadow' });
    await s.debit('u', 60, 'call');
    expect((await s.standing('u')).periodUsed).toBe(60);
  });

  it('the billing_unavailable log (verifier) carries no user id, email or key', async () => {
    const warn = vi.fn();
    const s = service({ mode: 'on', startAt: new Date(0), brokenStore: true, warn });
    await s.admitCall('person@example.com');
    const logged = JSON.stringify(warn.mock.calls);
    expect(logged).not.toContain('person@example.com');
    expect(logged).not.toContain(HASH_KEY);
  });
});

describe('BillingService speech, storage and deletion', () => {
  const enforced = { mode: 'on' as const, startAt: new Date('2027-01-01T00:00:00Z') };

  it('admitSpeech refuses an empty plan that counts speech', async () => {
    const s = service(enforced);
    await s.debit('u', 900, 'call');
    expect(await s.admitSpeech('u')).toMatchObject({ admitted: false, plan: 'free' });
  });

  it("admitSpeech admits the testers' month even with no call seconds left", async () => {
    const s = service(enforced);
    const accounts = new BillingAccounts(s.stores.accounts, s.stores.claims, () => new Date());
    await accounts.ensure('u');
    await accounts.update('u', (a) => ({ ...a, tester_until: '2027-03-01T00:00:00.000Z' }));
    await s.debit('u', 3600, 'call');
    expect(await s.admitCall('u')).toMatchObject({ admitted: false });
    expect(await s.admitSpeech('u')).toEqual({ admitted: true });
  });

  it('admitSpeech always admits when not enforcing', async () => {
    const s = service({ mode: 'shadow' });
    await s.debit('u', 900, 'call');
    expect(await s.admitSpeech('u')).toEqual({ admitted: true });
  });

  it("storageBytes is the plan's only while enforcing, and undefined when billing is broken", async () => {
    expect(await service(enforced).storageBytes('u')).toBeGreaterThan(0);
    expect(await service({ mode: 'shadow' }).storageBytes('u')).toBeUndefined();
    const warn = vi.fn();
    expect(
      await service({ ...enforced, brokenStore: true, warn }).storageBytes('u'),
    ).toBeUndefined();
    expect(warn).toHaveBeenCalledWith(
      expect.objectContaining({ event: 'billing_unavailable' }),
      expect.any(String),
    );
  });

  it('deleteAllForUser removes only that person', async () => {
    const s = service(enforced);
    await s.debit('u', 60, 'call');
    await s.debit('v', 60, 'call');
    await s.deleteAllForUser('u');
    expect((await s.stores.rows.read()).map((r) => r.user_id)).toEqual(['v']);
    expect((await s.stores.accounts.read()).map((a) => a.user_id)).toEqual(['v']);
  });
});

describe('BillingService email hash (whole-slice review)', () => {
  it('an account first made by a call debit (no email) gets its hash when the email is first seen', async () => {
    const s = service({ mode: 'shadow' });
    // Shadow: a call ends before the app ever asked for usage, so the account has no email yet.
    await s.debit('u', 60, 'call');
    expect((await s.stores.accounts.read())[0]?.email_hash).toBeUndefined();
    await s.standing('u', 'a.person@gmail.com');
    const [account] = await s.stores.accounts.read();
    expect(account?.email_hash).toMatch(/^[0-9a-f]{64}$/);
  });

  it('a later, different email never replaces the first hash', async () => {
    const s = service({ mode: 'shadow' });
    await s.standing('u', 'first@example.com');
    const first = (await s.stores.accounts.read())[0]?.email_hash;
    await s.standing('u', 'second@example.com');
    expect((await s.stores.accounts.read())[0]?.email_hash).toBe(first);
  });
});
