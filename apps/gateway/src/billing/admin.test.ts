import { describe, expect, it } from 'vitest';

import { MemoryCollection } from '../store/collection';

import { BillingAccounts, type BillingAccount, type Claim } from './accounts';
import { BillingAdminUsageError, runAdmin } from './admin';
import { identityHash, normalizeEmail } from './identity';
import { MinuteMeter, type UsageRow } from './meter';

const NOW = '2027-02-10T12:00:00.000Z';

function setup(complimentary: string[] = []) {
  const now = () => new Date(NOW);
  const rows = new MemoryCollection<UsageRow>();
  const accounts = new BillingAccounts(
    new MemoryCollection<BillingAccount>(),
    new MemoryCollection<Claim>(),
    now,
  );
  const meter = new MinuteMeter(rows, accounts, now, {
    complimentary: (id) => complimentary.includes(id),
  });
  return { stores: { accounts, meter, now }, rows };
}

describe('billing admin commands', () => {
  it('billing:grant --topup-minutes 100 adds 6000 seconds, and refuses negative or > 10000', async () => {
    const { stores } = setup();
    expect(await runAdmin(stores, ['billing:grant', 'u', '--topup-minutes', '100'])).toMatch(
      /top-up 100 min/,
    );
    expect((await stores.accounts.get('u'))!.topup_seconds).toBe(6000);
    await expect(runAdmin(stores, ['billing:grant', 'u', '--topup-minutes', '-5'])).rejects.toThrow(
      /between 1 and 10000/,
    );
    await expect(
      runAdmin(stores, ['billing:grant', 'u', '--topup-minutes', '10001']),
    ).rejects.toThrow(/between 1 and 10000/);
    await expect(
      runAdmin(stores, ['billing:grant', 'u', '--topup-minutes', '1.5']),
    ).rejects.toThrow(/between 1 and 10000/);
    expect((await stores.accounts.get('u'))!.topup_seconds).toBe(6000);
  });

  it('billing:grant adds to an existing top-up balance', async () => {
    const { stores } = setup();
    await runAdmin(stores, ['billing:grant', 'u', '--topup-minutes', '100']);
    await runAdmin(stores, ['billing:grant', 'u', '--topup-minutes', '300']);
    expect((await stores.accounts.get('u'))!.topup_seconds).toBe(24_000);
  });

  it('billing:grant --plan plus --days 30 writes a manual entitlement that expires', async () => {
    const { stores } = setup();
    const text = await runAdmin(stores, ['billing:grant', 'u', '--plan', 'plus', '--days', '30']);
    expect(text).toMatch(/plus until 2027-03-12T12:00:00.000Z/);
    expect((await stores.accounts.get('u'))!.entitlement).toEqual({
      plan: 'plus',
      product_id: 'manual',
      store: 'play_store',
      period_started_at: NOW,
      expires_at: '2027-03-12T12:00:00.000Z',
      founding_product: false,
      checked_at: NOW,
    });
    expect((await stores.meter.standing('u')).plan.id).toBe('plus');
  });

  it('billing:grant --plan free clears a granted entitlement', async () => {
    const { stores } = setup();
    await runAdmin(stores, ['billing:grant', 'u', '--plan', 'pro', '--days', '7']);
    expect(await runAdmin(stores, ['billing:grant', 'u', '--plan', 'free'])).toMatch(/plan free/);
    expect((await stores.accounts.get('u'))!.entitlement).toBeUndefined();
  });

  it('billing:grant refuses a paid plan without days, days on free, and bad plans', async () => {
    const { stores } = setup();
    await expect(runAdmin(stores, ['billing:grant', 'u', '--plan', 'plus'])).rejects.toThrow(
      /--days/,
    );
    await expect(
      runAdmin(stores, ['billing:grant', 'u', '--plan', 'plus', '--days', '0']),
    ).rejects.toThrow(/between 1 and 366/);
    await expect(
      runAdmin(stores, ['billing:grant', 'u', '--plan', 'free', '--days', '3']),
    ).rejects.toThrow(/--days/);
    await expect(
      runAdmin(stores, ['billing:grant', 'u', '--plan', 'tester', '--days', '3']),
    ).rejects.toThrow(/free, plus or pro/);
    await expect(runAdmin(stores, ['billing:grant', 'u'])).rejects.toBeInstanceOf(
      BillingAdminUsageError,
    );
    await expect(runAdmin(stores, ['billing:grant', 'u', '--topup', '5'])).rejects.toBeInstanceOf(
      BillingAdminUsageError,
    );
    expect(await stores.accounts.get('u')).toBeUndefined();
  });

  it('billing:grant --used-seconds sets this period and day usage', async () => {
    const { stores } = setup();
    expect(await runAdmin(stores, ['billing:grant', 'u', '--used-seconds', '840'])).toMatch(
      /used 840 s/,
    );
    const standing = await stores.meter.standing('u');
    expect(standing.periodUsed).toBe(840);
    expect(standing.secondsLeft).toBe(60);
    await runAdmin(stores, ['billing:grant', 'u', '--used-seconds', '0']);
    expect((await stores.meter.standing('u')).secondsLeft).toBe(900);
    await expect(runAdmin(stores, ['billing:grant', 'u', '--used-seconds', '-1'])).rejects.toThrow(
      /between 0 and/,
    );
  });

  it('billing:show prints plan, seconds left, top-up and dates, never the email hash', async () => {
    const { stores } = setup();
    await stores.accounts.ensure('u', 'secret-email-hash');
    await stores.accounts.update('u', (a) => ({
      ...a,
      topup_seconds: 600,
      trial_started_at: '2027-01-01T00:00:00.000Z',
      tester_until: '2027-01-20T00:00:00.000Z',
    }));
    const text = await runAdmin(stores, ['billing:show', 'u']);
    expect(text).toContain('plan: free');
    expect(text).toContain('seconds left: 1500');
    expect(text).toContain('top-up: 600 s');
    expect(text).toContain('trial started: 2027-01-01T00:00:00.000Z');
    expect(text).toContain('tester until: 2027-01-20T00:00:00.000Z');
    expect(text).not.toContain('secret-email-hash');
    expect(text).not.toContain('email');
  });

  it('billing:show says unlimited for a complimentary account and does not create a row', async () => {
    const { stores } = setup(['owner']);
    expect(await runAdmin(stores, ['billing:show', 'nobody'])).toMatch(/no billing account/);
    expect(await stores.accounts.get('nobody')).toBeUndefined();
    await stores.accounts.ensure('owner');
    expect(await runAdmin(stores, ['billing:show', 'owner'])).toContain('seconds left: unlimited');
  });

  it('refuses unknown commands and a missing user id', async () => {
    const { stores } = setup();
    await expect(runAdmin(stores, ['billing:wipe', 'u'])).rejects.toBeInstanceOf(
      BillingAdminUsageError,
    );
    await expect(runAdmin(stores, ['billing:show'])).rejects.toThrow(/Usage/);
  });
});

describe('billing admin commands: edge cases', () => {
  it('--used-seconds on a complimentary account says nothing was set', async () => {
    const { stores, rows } = setup(['owner']);
    const text = await runAdmin(stores, ['billing:grant', 'owner', '--used-seconds', '840']);
    expect(await rows.read()).toEqual([]);
    expect(text).not.toMatch(/used 840 s/);
    expect(text).toMatch(/complimentary/);
  });

  it('--used-seconds after a paid grant lands in the granted period', async () => {
    const { stores } = setup();
    await runAdmin(stores, [
      'billing:grant',
      'u',
      '--plan',
      'plus',
      '--days',
      '30',
      '--used-seconds',
      '7140',
    ]);
    const standing = await stores.meter.standing('u');
    expect(standing.plan.id).toBe('plus');
    expect(standing.secondsLeft).toBe(60);
  });

  it('a debit after --used-seconds adds to the set usage (no reset, no double count)', async () => {
    const { stores } = setup();
    await runAdmin(stores, ['billing:grant', 'u', '--used-seconds', '800']);
    await stores.meter.debit('u', 50, 'call');
    expect((await stores.meter.standing('u')).periodUsed).toBe(850);
    await runAdmin(stores, ['billing:grant', 'u', '--used-seconds', '800']);
    expect((await stores.meter.standing('u')).periodUsed).toBe(800);
  });

  it('refuses odd number forms and repeated or dangling flags without writing', async () => {
    const { stores } = setup();
    for (const bad of [
      ['--topup-minutes', '+5'],
      ['--topup-minutes', ' 5'],
      ['--topup-minutes', '1e3'],
      ['--topup-minutes', '99999999999999999999'],
      ['--topup-minutes', '5', '--topup-minutes', '5'],
      ['--topup-minutes'],
      ['--plan', '--days', '30'],
      ['--plan', 'PLUS', '--days', '30'],
      ['--plan', 'plus', '--days', '367'],
      ['topup-minutes', '5'],
    ]) {
      await expect(runAdmin(stores, ['billing:grant', 'u', ...bad])).rejects.toBeInstanceOf(
        BillingAdminUsageError,
      );
    }
    await expect(runAdmin(stores, ['billing:grant', '--plan', 'plus'])).rejects.toBeInstanceOf(
      BillingAdminUsageError,
    );
    await expect(runAdmin(stores, ['billing:show', 'u', 'extra'])).rejects.toBeInstanceOf(
      BillingAdminUsageError,
    );
    expect(await stores.accounts.get('u')).toBeUndefined();
  });

  it('errors carry the stable machine code', async () => {
    const { stores } = setup();
    await expect(runAdmin(stores, [])).rejects.toMatchObject({ code: 'billing_admin_usage' });
  });

  it('two grants at once both land (no lost top-up)', async () => {
    const { stores } = setup();
    await Promise.all([
      runAdmin(stores, ['billing:grant', 'u', '--topup-minutes', '10']),
      runAdmin(stores, ['billing:grant', 'u', '--topup-minutes', '20']),
    ]);
    expect((await stores.accounts.get('u'))!.topup_seconds).toBe(1800);
  });

  it('billing:show for an expired grant shows Free and the old entitlement date', async () => {
    let now = new Date(NOW);
    const clock = () => now;
    const rows = new MemoryCollection<UsageRow>();
    const accounts = new BillingAccounts(
      new MemoryCollection<BillingAccount>(),
      new MemoryCollection<Claim>(),
      clock,
    );
    const meter = new MinuteMeter(rows, accounts, clock, { complimentary: () => false });
    const stores = { accounts, meter, now: clock };
    await runAdmin(stores, ['billing:grant', 'u', '--plan', 'pro', '--days', '1']);
    now = new Date(Date.parse(NOW) + 86_400_000);
    const text = await runAdmin(stores, ['billing:show', 'u']);
    expect(text).toContain('plan: free');
    expect(text).toContain('until 2027-02-11T12:00:00.000Z');
  });
});

describe('billing lists: testers, founding, existing-user backfill', () => {
  const KEY = 'k'.repeat(32);

  function listSetup(start = NOW) {
    let now = new Date(start);
    const clock = () => now;
    const claims = new MemoryCollection<Claim>();
    const accounts = new BillingAccounts(new MemoryCollection<BillingAccount>(), claims, clock);
    const meter = new MinuteMeter(new MemoryCollection<UsageRow>(), accounts, clock, {
      complimentary: () => false,
    });
    const files = new Map<string, string>();
    let n = 0;
    const file = (lines: string[]): string => {
      const path = `f${n++}`;
      files.set(path, lines.join('\n'));
      return path;
    };
    const readText = (path: string): Promise<string> => {
      const text = files.get(path);
      return text === undefined ? Promise.reject(new Error('no such file')) : Promise.resolve(text);
    };
    const stores = { accounts, meter, now: clock, hashKey: KEY, readText };
    return { stores, claims, file, setNow: (iso: string) => (now = new Date(iso)) };
  }
  const hash = (email: string) => identityHash(KEY, 'email', normalizeEmail(email));

  it('founding matches later sign-ups by normalized email, and never stores the email', async () => {
    const { stores, claims, file } = listSetup();
    expect(await runAdmin(stores, ['billing:founding', '--file', file(['A.lice@gmail.com'])])).toBe(
      'founding: 1 emails, 0 accounts marked',
    );
    const acc = await stores.accounts.ensure('new', hash('alice+x@gmail.com'));
    expect(acc.founding).toBe(true);
    expect(JSON.stringify(await claims.read())).not.toContain('alice');
    expect((await stores.accounts.ensure('other', hash('bob@example.com'))).founding).toBe(false);
  });

  it('founding marks an existing account whose email matches, by the plain lower-cased form too', async () => {
    const { stores, file } = listSetup();
    const plain = identityHash(KEY, 'email', 'a.lice@gmail.com');
    await stores.accounts.ensure('old', plain);
    await stores.accounts.ensure('norm', hash('alice@gmail.com'));
    expect(
      await runAdmin(stores, ['billing:founding', '--file', file(['', ' A.lice@gmail.com '])]),
    ).toBe('founding: 1 emails, 2 accounts marked');
    expect((await stores.accounts.get('old'))!.founding).toBe(true);
    expect((await stores.accounts.get('norm'))!.founding).toBe(true);
  });

  it('billing:founding --user marks one account founding', async () => {
    const { stores } = listSetup();
    expect(await runAdmin(stores, ['billing:founding', '--user', 'u'])).toBe(
      'founding: 1 accounts marked',
    );
    expect((await stores.accounts.get('u'))!.founding).toBe(true);
  });

  it('testers get the tester plan until the given time and Free after', async () => {
    const { stores, file, setNow } = listSetup('2027-02-02T10:00:00.000Z');
    const csv = file(['user_id', 't1', 't2', '']);
    expect(
      await runAdmin(stores, ['billing:testers', '--file', csv, '--until', '2027-03-02T23:59:59Z']),
    ).toBe('testers: 2 accounts until 2027-03-02T23:59:59.000Z');
    expect((await stores.meter.standing('t1')).plan.id).toBe('tester');
    setNow('2027-03-03T00:00:00.000Z');
    expect((await stores.meter.standing('t2')).plan.id).toBe('free');
  });

  it('billing:testers refuses a CSV without a user_id column or a bad --until, writing nothing', async () => {
    const { stores, file } = listSetup();
    await expect(
      runAdmin(stores, ['billing:testers', '--file', file(['email', 'x']), '--until', NOW]),
    ).rejects.toBeInstanceOf(BillingAdminUsageError);
    await expect(
      runAdmin(stores, ['billing:testers', '--file', file(['user_id', 'x']), '--until', 'soon']),
    ).rejects.toBeInstanceOf(BillingAdminUsageError);
    expect(await stores.accounts.get('x')).toBeUndefined();
  });

  it('backfilled people never get a trial even with a new account id', async () => {
    const { stores, file } = listSetup();
    await runAdmin(stores, [
      'billing:backfill',
      '--emails',
      file(['Carol@Example.com']),
      '--users',
      file(['old-user']),
    ]);
    expect((await stores.accounts.get('old-user'))!.existing).toBe(true);
    const fresh = await stores.accounts.ensure('brand-new', hash('carol@example.com'));
    expect(fresh.existing).toBe(true);
    expect((await stores.accounts.ensure('stranger', hash('dan@example.com'))).existing).toBe(
      false,
    );
  });

  it('running the backfill twice changes nothing the second time', async () => {
    const { stores, claims, file, setNow } = listSetup();
    await stores.accounts.ensure('known', hash('erin@example.com'));
    const argv = [
      'billing:backfill',
      '--emails',
      file(['erin@example.com', 'fay@example.com']),
      '--users',
      file(['u1', 'u2']),
    ];
    expect(await runAdmin(stores, argv)).toBe(
      'backfill: 3 accounts marked existing, 2 new email claims',
    );
    const accountsBefore = JSON.stringify(await stores.accounts.list());
    const claimsBefore = JSON.stringify(await claims.read());
    setNow('2027-02-11T12:00:00.000Z');
    expect(await runAdmin(stores, argv)).toBe(
      'backfill: 0 accounts marked existing, 0 new email claims',
    );
    expect(JSON.stringify(await stores.accounts.list())).toBe(accountsBefore);
    expect(JSON.stringify(await claims.read())).toBe(claimsBefore);
  });

  it('list commands need the hash key and a readable file', async () => {
    const { stores, file } = listSetup();
    const noKey = { ...stores, hashKey: undefined };
    await expect(
      runAdmin(noKey, ['billing:founding', '--file', file(['a@b.com'])]),
    ).rejects.toThrow(/BILLING_HASH_KEY/);
    await expect(runAdmin(stores, ['billing:founding', '--file', 'missing'])).rejects.toThrow(
      /Could not read/,
    );
  });
});
