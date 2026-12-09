import { describe, expect, it } from 'vitest';

import { MemoryCollection } from '../store/collection';

import { BillingAccounts, type BillingAccount, type Claim } from './accounts';
import { MinuteMeter, type UsageRow } from './meter';
import { BillingService, type BillingMode } from './service';

const DEV1 = 'android-device-0001';
const DEV2 = 'android-device-0002';
const DEV4 = 'android-device-0004';
const DEV9 = 'android-device-0009';

function setup(
  opts: { mode?: BillingMode; now?: string; startAt?: string; complimentary?: string[] } = {},
) {
  const now = new Date(opts.now ?? '2027-02-02T10:00:00Z');
  const clock = () => now;
  const rows = new MemoryCollection<UsageRow>();
  const accounts = new BillingAccounts(
    new MemoryCollection<BillingAccount>(),
    new MemoryCollection<Claim>(),
    clock,
  );
  const complimentary = new Set(opts.complimentary ?? []);
  const meter = new MinuteMeter(rows, accounts, clock, {
    complimentary: (userId) => complimentary.has(userId),
  });
  const b = new BillingService({
    mode: opts.mode ?? 'on',
    startAt: new Date(opts.startAt ?? '2027-02-01T00:00:00Z'),
    previewUsers: new Set(['reviewer']),
    meter,
    accounts,
    hashKey: 'k'.repeat(32),
    now: clock,
    logger: { warn: () => undefined },
  });
  return { b, accounts, rows };
}

describe('trial start', () => {
  it('a new account gets one 7-day trial', async () => {
    const { b } = setup();
    expect(await b.trialAvailable('u1', 'alice@gmail.com')).toBe(true);
    expect(await b.startTrial('u1', 'alice@gmail.com', DEV1)).toEqual({
      started: true,
      endsAt: new Date('2027-02-09T10:00:00Z'),
    });
    expect((await b.standing('u1')).plan.id).toBe('trial');
    expect(await b.trialAvailable('u1', 'alice@gmail.com')).toBe(false);
    expect(await b.startTrial('u1', 'alice@gmail.com', DEV1)).toEqual({
      started: false,
      reason: 'not_new',
      plan: 'trial',
    });
  });

  it('the same Gmail with dots or + alias cannot start a second trial', async () => {
    const { b } = setup();
    await b.startTrial('u1', 'alice@gmail.com', DEV1);
    expect(await b.trialAvailable('u2', 'a.lice+x@gmail.com')).toBe(false);
    expect(await b.startTrial('u2', 'a.lice+x@gmail.com', DEV2)).toEqual({
      started: false,
      reason: 'used_email',
    });
  });

  it('the same phone cannot start a second trial, and a refused try claims no email', async () => {
    const { b } = setup();
    await b.startTrial('u1', 'alice@gmail.com', DEV1);
    expect(await b.startTrial('u3', 'bob@example.com', DEV1)).toEqual({
      started: false,
      reason: 'used_phone',
    });
    // u3 is a second account on u1's phone, so it has no free minutes and no trial anywhere.
    expect((await b.startTrial('u3', 'bob@example.com', DEV2)).started).toBe(false);
    // bob's email was not claimed by the refused try: a new account with it can trial elsewhere.
    expect((await b.startTrial('u4', 'bob@example.com', DEV2)).started).toBe(true);
  });

  it('a deleted and re-created account cannot trial again', async () => {
    const { b } = setup();
    await b.startTrial('u1', 'alice@gmail.com', DEV1);
    await b.deleteAllForUser('u1');
    expect(await b.startTrial('u9', 'alice@gmail.com', DEV9)).toEqual({
      started: false,
      reason: 'used_email',
    });
  });

  it('existing accounts (backfilled) never get a trial', async () => {
    const { b, accounts } = setup();
    await accounts.ensure('old');
    await accounts.update('old', (a) => ({ ...a, existing: true }));
    expect(await b.startTrial('old', 'old@x.com', DEV4)).toEqual({
      started: false,
      reason: 'not_new',
      plan: 'free',
    });
  });

  it('an account first seen before BILLING_START_AT (in shadow) is never new', async () => {
    const early = setup({ now: '2027-01-15T00:00:00Z' });
    await early.accounts.ensure('u1');
    const { b } = setup({ now: '2027-02-02T10:00:00Z' });
    // Same account rows, later clock.
    const later = new BillingService({
      mode: 'on',
      startAt: new Date('2027-02-01T00:00:00Z'),
      meter: new MinuteMeter(early.rows, early.accounts, () => new Date('2027-02-02T10:00:00Z'), {
        complimentary: () => false,
      }),
      accounts: early.accounts,
      hashKey: 'k'.repeat(32),
      now: () => new Date('2027-02-02T10:00:00Z'),
      logger: { warn: () => undefined },
    });
    expect(await later.startTrial('u1', 'a@x.com', DEV1)).toEqual({
      started: false,
      reason: 'not_new',
      plan: 'free',
    });
    expect((await b.startTrial('u2', 'b@x.com', DEV2)).started).toBe(true);
  });

  it('shadow never starts a trial (not_on), except for a store review login', async () => {
    const { b } = setup({ mode: 'shadow', startAt: '2027-03-01T00:00:00Z' });
    expect(await b.trialAvailable('u1')).toBe(false);
    expect(await b.startTrial('u1', 'a@x.com', DEV1)).toEqual({
      started: false,
      reason: 'not_on',
    });
  });
});

describe('one free account per phone', () => {
  it('a second account on the same phone gets a 0-minute Free bucket; the first keeps 15', async () => {
    const { b } = setup();
    expect(await b.registerDevice('u1', DEV1)).toEqual({ freeBlocked: false });
    expect(await b.registerDevice('u1', DEV1)).toEqual({ freeBlocked: false });
    expect(await b.registerDevice('u2', DEV1)).toEqual({ freeBlocked: true });
    expect((await b.standing('u2')).secondsLeft).toBe(0);
    expect((await b.standing('u1')).secondsLeft).toBe(900);
    expect((await b.admitCall('u2')).admitted).toBe(false);
  });

  it('a blocked account keeps top-up minutes it bought', async () => {
    const { b, accounts } = setup();
    await b.registerDevice('u1', DEV1);
    await b.registerDevice('u2', DEV1);
    await accounts.update('u2', (a) => ({ ...a, topup_seconds: 600 }));
    expect((await b.standing('u2')).secondsLeft).toBe(600);
  });

  it('a store review login (preview) is never blocked, even on a phone that already has a free account', async () => {
    const { b } = setup();
    await b.registerDevice('u1', DEV1);
    expect(await b.registerDevice('reviewer', DEV1)).toEqual({ freeBlocked: false });
  });

  it('complimentary and tester accounts are never blocked', async () => {
    const { b, accounts } = setup({ complimentary: ['owner'] });
    await b.registerDevice('u1', DEV1);
    expect(await b.registerDevice('owner', DEV1)).toEqual({ freeBlocked: false });
    await accounts.ensure('t');
    await accounts.update('t', (a) => ({ ...a, tester_until: '2027-03-01T00:00:00.000Z' }));
    expect(await b.registerDevice('t', DEV1)).toEqual({ freeBlocked: false });
  });

  it('an expired tester is blocked like anyone else (owner, 2026-12-09)', async () => {
    const { b, accounts } = setup();
    await b.registerDevice('u1', DEV1);
    await accounts.ensure('t');
    await accounts.update('t', (a) => ({ ...a, tester_until: '2027-02-01T00:00:00.000Z' }));
    expect(await b.registerDevice('t', DEV1)).toEqual({ freeBlocked: true });
  });

  it('an existing account is never blocked, and an old block no longer counts (owner D1)', async () => {
    const { b, accounts } = setup();
    await b.registerDevice('u1', DEV1);
    await accounts.ensure('old');
    await accounts.update('old', (a) => ({ ...a, existing: true }));
    expect(await b.registerDevice('old', DEV1)).toEqual({ freeBlocked: false });
    expect((await b.standing('old')).secondsLeft).toBe(900);
    // An existing account still takes a phone nobody holds.
    expect(await b.registerDevice('old', DEV2)).toEqual({ freeBlocked: false });
    expect(await b.registerDevice('u9', DEV2)).toEqual({ freeBlocked: true });
    // A block recorded before the account was marked existing is ignored.
    await accounts.ensure('late');
    await accounts.update('late', (a) => ({ ...a, free_blocked: true, existing: true }));
    expect(await b.registerDevice('late', DEV1)).toEqual({ freeBlocked: false });
    expect((await b.standing('late')).secondsLeft).toBe(900);
  });

  it("an account with its own phone is not blocked on another account's phone, and does not take it (owner D2)", async () => {
    const { b } = setup();
    await b.registerDevice('u1', DEV1);
    await b.registerDevice('u2', DEV2);
    expect(await b.registerDevice('u2', DEV1)).toEqual({ freeBlocked: false });
    expect((await b.standing('u2')).secondsLeft).toBe(900);
    // DEV1 is still u1's: a third account there is blocked, u1 is not.
    expect(await b.registerDevice('u3', DEV1)).toEqual({ freeBlocked: true });
    expect(await b.registerDevice('u1', DEV1)).toEqual({ freeBlocked: false });
  });

  it('shadow records the claim (so reports show it) but never refuses', async () => {
    const { b } = setup({ mode: 'shadow', startAt: '2027-03-01T00:00:00Z' });
    await b.registerDevice('u1', DEV1);
    expect(await b.registerDevice('u2', DEV1)).toEqual({ freeBlocked: true });
    expect(await b.admitCall('u2')).toEqual({ admitted: true });
  });
});

describe('trial day across UTC midnight', () => {
  it('a trial call that started before midnight counts on the day it started', async () => {
    const { b, accounts, rows } = setup({ now: '2027-02-03T00:10:00Z' });
    await accounts.ensure('u');
    await accounts.update('u', (a) => ({ ...a, trial_started_at: '2027-02-02T09:00:00.000Z' }));
    await b.debit('u', 1200, 'call', new Date('2027-02-02T23:50:00Z'));
    expect((await b.standing('u')).secondsLeft).toBe(1800);
    const [row] = await rows.read();
    expect(row).toMatchObject({ day: '2027-02-02', day_seconds: 1200 });
  });

  it('a late debit for an earlier day never resets a newer day', async () => {
    const { b, accounts } = setup({ now: '2027-02-03T00:30:00Z' });
    await accounts.ensure('u');
    await accounts.update('u', (a) => ({ ...a, trial_started_at: '2027-02-02T09:00:00.000Z' }));
    await b.debit('u', 300, 'call', new Date('2027-02-03T00:20:00Z'));
    await b.debit('u', 600, 'call', new Date('2027-02-02T23:55:00Z'));
    expect((await b.standing('u')).dayUsed).toBe(300);
  });
});
