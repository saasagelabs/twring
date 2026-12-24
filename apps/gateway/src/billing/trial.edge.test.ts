import { describe, expect, it } from 'vitest';

import { MemoryCollection } from '../store/collection';

import { BillingAccounts, type BillingAccount, type Claim } from './accounts';
import { MinuteMeter, type UsageRow } from './meter';
import { BillingService, type BillingMode } from './service';
import { planBlock } from './usage-block';

const DEV1 = 'android-device-0001';
const DEV2 = 'android-device-0002';
const DEV3 = 'android-device-0003';
const START = '2027-02-01T00:00:00.000Z';

function setup(
  opts: {
    mode?: BillingMode;
    now?: string;
    startAt?: string;
    complimentary?: string[];
    claims?: MemoryCollection<Claim>;
    accountRows?: MemoryCollection<BillingAccount>;
  } = {},
) {
  let now = new Date(opts.now ?? '2027-02-02T10:00:00Z');
  const clock = () => now;
  const rows = new MemoryCollection<UsageRow>();
  const claims = opts.claims ?? new MemoryCollection<Claim>();
  const accountRows = opts.accountRows ?? new MemoryCollection<BillingAccount>();
  const accounts = new BillingAccounts(accountRows, claims, clock);
  const complimentary = new Set(opts.complimentary ?? []);
  const meter = new MinuteMeter(rows, accounts, clock, {
    complimentary: (userId) => complimentary.has(userId),
  });
  const warnings: object[] = [];
  const b = new BillingService({
    mode: opts.mode ?? 'on',
    startAt: new Date(opts.startAt ?? START),
    previewUsers: new Set(['reviewer']),
    meter,
    accounts,
    hashKey: 'k'.repeat(32),
    now: clock,
    logger: { warn: (fields) => void warnings.push(fields) },
  });
  return {
    b,
    accounts,
    rows,
    claims,
    accountRows,
    warnings,
    setNow: (iso: string) => {
      now = new Date(iso);
    },
  };
}

describe('trial: one person, many identities', () => {
  it('Gmail case, spaces, dots, + alias and googlemail.com are one person', async () => {
    const { b } = setup();
    expect((await b.startTrial('u1', 'alice@gmail.com', DEV1)).started).toBe(true);
    for (const [i, email] of [
      'ALICE@GMAIL.COM',
      ' a.l.i.c.e@gmail.com ',
      'alice+promo@gmail.com',
      'A.Lice+x@GoogleMail.com',
    ].entries()) {
      expect(await b.startTrial(`other${i}`, email, `android-device-10${i}0`)).toEqual({
        started: false,
        reason: 'used_email',
      });
    }
  });

  it('a non-Gmail address keeps its dots and + part (different people)', async () => {
    const { b } = setup();
    await b.startTrial('u1', 'bob@example.com', DEV1);
    expect((await b.startTrial('u2', 'b.ob@example.com', DEV2)).started).toBe(true);
  });

  it('a deleted account signing in again with the same user id cannot trial again', async () => {
    const { b } = setup();
    await b.startTrial('u1', 'alice@gmail.com', DEV1);
    await b.deleteAllForUser('u1');
    expect(await b.startTrial('u1', 'alice@gmail.com', DEV2)).toEqual({
      started: false,
      reason: 'used_email',
    });
    expect(await b.startTrial('u1', 'alice2@gmail.com', DEV1)).toEqual({
      started: false,
      reason: 'used_phone',
    });
  });

  it('a second account on a phone that already has a free account cannot trial there', async () => {
    const { b } = setup();
    // A is on Free (never trialled) and holds the phone's free minutes.
    await b.registerDevice('a', DEV1);
    expect(await b.registerDevice('b', DEV1)).toEqual({ freeBlocked: true });
    expect(await b.trialAvailable('b', 'b@example.com')).toBe(false);
    expect(await b.startTrial('b', 'b@example.com', DEV1)).toEqual({
      started: false,
      reason: 'used_phone',
    });
    // A refused try claims nothing: b@example.com can still trial on its own phone.
    expect((await b.startTrial('c', 'b@example.com', DEV2)).started).toBe(true);
  });

  it('a refused trial on a phone another account holds records the phone: no free minutes there', async () => {
    // B denied notifications, so the phone never registered for rings under B: the trial request
    // is the one place the server sees B on A's phone.
    const { b } = setup();
    await b.registerDevice('a', DEV1);
    expect(await b.startTrial('b', 'b@example.com', DEV1)).toEqual({
      started: false,
      reason: 'used_phone',
    });
    expect((await b.standing('b')).secondsLeft).toBe(0);
    expect((await b.standing('a')).secondsLeft).toBe(900);
  });

  it('a blocked Free account is offered a plan, never a date its minutes come back', async () => {
    const { b } = setup();
    await b.registerDevice('a', DEV1);
    await b.registerDevice('b', DEV1);
    const refusal = await b.admitCall('b');
    expect(refusal).toEqual({ admitted: false, plan: 'free' });
    const block = planBlock('on', await b.standing('b'), {
      founding: false,
      trialAvailable: false,
    });
    expect(block.period_resets_at).toBeNull();
    expect(block.paywall).toBe(true);
  });

  it('a refused trial on a phone that had a trial also gives no free minutes there', async () => {
    const { b } = setup();
    expect((await b.startTrial('a', 'a@example.com', DEV1)).started).toBe(true);
    expect((await b.startTrial('b', 'b@example.com', DEV1)).started).toBe(false);
    expect((await b.standing('b')).secondsLeft).toBe(0);
  });

  it('the account that holds the phone may still trial there', async () => {
    const { b } = setup();
    await b.registerDevice('a', DEV1);
    expect((await b.startTrial('a', 'a@example.com', DEV1)).started).toBe(true);
  });

  it('a trial start holds the phone, so a later account there gets no free minutes', async () => {
    const { b } = setup();
    // A started the trial before the phone ever registered for rings (notifications off).
    expect((await b.startTrial('a', 'a@example.com', DEV1)).started).toBe(true);
    expect(await b.registerDevice('b', DEV1)).toEqual({ freeBlocked: true });
    expect(await b.registerDevice('a', DEV1)).toEqual({ freeBlocked: false });
  });

  it('a tester first on a phone holds it (never blocked itself); a later account is blocked', async () => {
    const { b, accounts } = setup();
    await accounts.ensure('t');
    await accounts.update('t', (a) => ({ ...a, tester_until: '2027-03-02T00:00:00.000Z' }));
    expect(await b.registerDevice('t', DEV1)).toEqual({ freeBlocked: false });
    expect(await b.registerDevice('n', DEV1)).toEqual({ freeBlocked: true });
  });

  it('a different account on another phone is not blocked by the first phone', async () => {
    const { b } = setup();
    await b.registerDevice('a', DEV1);
    expect(await b.registerDevice('b', DEV2)).toEqual({ freeBlocked: false });
    // One account on two phones holds both.
    expect(await b.registerDevice('a', DEV3)).toEqual({ freeBlocked: false });
    expect(await b.registerDevice('c', DEV3)).toEqual({ freeBlocked: true });
  });

  it('a trial is not blocked by the free flag while it runs, and Free is 0 after it ends', async () => {
    const { b, setNow } = setup();
    expect((await b.startTrial('a', 'a@example.com', DEV1)).started).toBe(true);
    await b.registerDevice('a', DEV2);
    // DEV2 is now a's, so only a later account there is blocked.
    expect((await b.standing('a')).secondsLeft).toBe(1800);
    setNow('2027-02-09T10:00:00.000Z'); // exactly 7 days later: the trial is over.
    const after = await b.standing('a');
    expect(after.plan.id).toBe('free');
    expect(after.secondsLeft).toBe(900);
  });
});

describe('trial: BILLING_START_AT and mode', () => {
  it('first seen exactly at BILLING_START_AT is new; one millisecond earlier is not', async () => {
    const accountRows = new MemoryCollection<BillingAccount>();
    const claims = new MemoryCollection<Claim>();
    const early = setup({ now: '2027-01-31T23:59:59.999Z', accountRows, claims });
    await early.accounts.ensure('before');
    const atStart = setup({ now: START, accountRows, claims });
    await atStart.accounts.ensure('at');
    const later = setup({ now: '2027-02-02T00:00:00Z', accountRows, claims });
    expect(await later.b.startTrial('before', 'x@example.com', DEV1)).toEqual({
      started: false,
      reason: 'not_new',
      plan: 'free',
    });
    expect((await later.b.startTrial('at', 'y@example.com', DEV2)).started).toBe(true);
  });

  it('on, before the start, behaves like shadow: no trial', async () => {
    const { b } = setup({ now: '2027-01-31T23:59:59.999Z' });
    expect(await b.startTrial('u', 'u@example.com', DEV1)).toEqual({
      started: false,
      reason: 'not_on',
    });
  });

  it('off writes nothing: no trial, no account, no phone claim', async () => {
    const { b, accountRows, claims } = setup({ mode: 'off' });
    expect(await b.startTrial('u', 'u@example.com', DEV1)).toEqual({
      started: false,
      reason: 'not_on',
    });
    expect(await b.registerDevice('u', DEV1)).toEqual({ freeBlocked: false });
    expect(await b.registerDevice('v', DEV1)).toEqual({ freeBlocked: false });
    expect(await claims.read()).toEqual([]);
    expect(await accountRows.read()).toEqual([]);
  });

  it('shadow marks a blocked account but never refuses it anything', async () => {
    const { b } = setup({ mode: 'shadow', startAt: '2027-03-01T00:00:00Z' });
    await b.registerDevice('a', DEV1);
    expect(await b.registerDevice('b', DEV1)).toEqual({ freeBlocked: true });
    expect(await b.admitCall('b')).toEqual({ admitted: true });
    expect(await b.admitSpeech('b')).toEqual({ admitted: true });
    expect(await b.noMinutes('b')).toBe(false);
    expect(await b.storageBytes('b')).toBeUndefined();
  });

  it('a store review login is never blocked, and once on may trial on a phone another account holds', async () => {
    const { b } = setup();
    await b.registerDevice('a', DEV1);
    expect(await b.registerDevice('reviewer', DEV1)).toEqual({ freeBlocked: false });
    expect((await b.startTrial('reviewer', 'review@example.com', DEV1)).started).toBe(true);
  });
});

describe('trial: failures and logging', () => {
  it('a registerDevice failure is logged without the device id, email or hash, and never throws', async () => {
    const { b, accounts, warnings } = setup();
    accounts.ensure = () => Promise.reject(new Error('disk full'));
    expect(await b.registerDevice('u', DEV1)).toEqual({ freeBlocked: false });
    expect(warnings).toHaveLength(1);
    const logged = JSON.stringify(warnings);
    expect(logged).toContain('billing_device_failed');
    expect(logged).not.toContain(DEV1);
    expect(logged).not.toMatch(/[0-9a-f]{64}/);
  });

  it('the claims file holds keyed hashes only, never the email or the phone id', async () => {
    const { b, claims, accountRows } = setup();
    await b.startTrial('u', 'alice@gmail.com', DEV1);
    await b.registerDevice('u', DEV1);
    const stored = JSON.stringify([await claims.read(), await accountRows.read()]);
    expect(stored).not.toContain('alice');
    expect(stored).not.toContain(DEV1);
  });

  it('an old account row without free_blocked still parses; a malformed flag does not', async () => {
    const { billingAccountSchema } = await import('./accounts');
    const row = {
      user_id: 'u',
      first_seen_at: START,
      existing: false,
      founding: false,
      topup_seconds: 0,
      credited_transactions: [],
      updated_at: START,
    };
    expect(billingAccountSchema.safeParse(row).success).toBe(true);
    expect(billingAccountSchema.safeParse({ ...row, free_blocked: 'yes' }).success).toBe(false);
  });

  it('two trial starts for one person at once start one trial', async () => {
    const { b, claims } = setup();
    const results = await Promise.all([
      b.startTrial('u', 'u@example.com', DEV1),
      b.startTrial('u', 'u@example.com', DEV1),
    ]);
    expect(results.some((r) => r.started)).toBe(true);
    const kinds = (await claims.read()).map((c) => c.kind).sort();
    expect(kinds.filter((k) => k === 'trial_email')).toHaveLength(1);
    expect(kinds.filter((k) => k === 'trial_device')).toHaveLength(1);
  });
});

describe('plan block for a blocked Free account', () => {
  it('shows a 0-second Free allowance, matching the seconds left', async () => {
    const { b } = setup();
    await b.registerDevice('a', DEV1);
    await b.registerDevice('b', DEV1);
    const block = planBlock('on', await b.standing('b'), {
      founding: false,
      trialAvailable: false,
    });
    expect(block.seconds_left).toBe(0);
    expect(block.period_seconds_allowed).toBe(0);
  });

  it('a call on a blocked Free account takes only bought top-up seconds', async () => {
    const { b, accounts } = setup();
    await b.registerDevice('a', DEV1);
    await b.registerDevice('b', DEV1);
    await accounts.update('b', (a) => ({ ...a, topup_seconds: 600 }));
    await b.debit('b', 120, 'call');
    expect((await accounts.get('b'))?.topup_seconds).toBe(480);
    expect((await b.standing('b')).secondsLeft).toBe(480);
  });
});
