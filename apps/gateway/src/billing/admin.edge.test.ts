import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { runAdminCli } from '../admin-cli';
import { JsonFileCollection, MemoryCollection } from '../store/collection';

import {
  BillingAccounts,
  billingAccountSchema,
  claimSchema,
  type BillingAccount,
  type Claim,
} from './accounts';
import { BillingAdminUsageError, runAdmin } from './admin';
import { MinuteMeter, usageRowSchema, type UsageRow } from './meter';
import { BillingService, type BillingMode } from './service';

const KEY = 'k'.repeat(32);
const START = '2027-02-01T00:00:00.000Z';

/** Admin commands and the service on the same stores, as on the server. */
function setup(opts: { mode?: BillingMode; now?: string } = {}) {
  let now = new Date(opts.now ?? '2027-01-11T10:00:00.000Z');
  const clock = () => now;
  const claims = new MemoryCollection<Claim>();
  const accounts = new BillingAccounts(new MemoryCollection<BillingAccount>(), claims, clock);
  const meter = new MinuteMeter(new MemoryCollection<UsageRow>(), accounts, clock, {
    complimentary: () => false,
  });
  const b = new BillingService({
    mode: opts.mode ?? 'on',
    startAt: new Date(START),
    meter,
    accounts,
    hashKey: KEY,
    now: clock,
    logger: { warn: () => undefined },
  });
  const files = new Map<string, string>();
  let n = 0;
  const file = (text: string): string => {
    const path = `f${n++}`;
    files.set(path, text);
    return path;
  };
  const readText = (path: string): Promise<string> => {
    const text = files.get(path);
    return text === undefined ? Promise.reject(new Error('missing')) : Promise.resolve(text);
  };
  const stores = { accounts, meter, now: clock, hashKey: KEY, readText };
  return { b, stores, accounts, claims, file, setNow: (iso: string) => (now = new Date(iso)) };
}

describe('billing lists: the service sees what the commands wrote', () => {
  it('a backfilled email gets no trial on a brand-new account after the start; others do', async () => {
    const { b, stores, file, setNow } = setup();
    await runAdmin(stores, [
      'billing:backfill',
      '--emails',
      file('c.a.rol@gmail.com\n'),
      '--users',
      file('old-user\n'),
    ]);
    setNow('2027-02-03T09:00:00.000Z');
    // Gmail dots, + alias, googlemail.com and case are the same person.
    expect(await b.trialAvailable('fresh', 'Carol+again@GoogleMail.com')).toBe(false);
    expect(await b.startTrial('fresh', 'Carol+again@GoogleMail.com', 'android-0001')).toEqual({
      started: false,
      reason: 'not_new',
      plan: 'free',
    });
    expect(await b.trialAvailable('old-user', 'someone@example.com')).toBe(false);
    expect(await b.trialAvailable('stranger', 'dan@example.com')).toBe(true);
  });

  it('shadow never offers a trial and never refuses, backfilled or not', async () => {
    const { b, stores, file, setNow } = setup({ mode: 'shadow' });
    await runAdmin(stores, ['billing:backfill', '--emails', file('x@y.com'), '--users', file('')]);
    setNow('2027-02-03T09:00:00.000Z');
    expect(await b.trialAvailable('fresh', 'x@y.com')).toBe(false);
    expect((await b.admitCall('fresh')).admitted).toBe(true);
    expect(await b.noMinutes('fresh')).toBe(false);
  });

  it('a founder seen first by a call debit (no email) becomes founding when the email arrives', async () => {
    const { b, stores, accounts, file } = setup();
    await runAdmin(stores, ['billing:founding', '--file', file('A.Lice+promo@gmail.com')]);
    await b.debit('f', 30, 'call');
    expect((await accounts.get('f'))!.founding).toBe(false);
    await b.standing('f', 'alice@googlemail.com');
    expect((await accounts.get('f'))!.founding).toBe(true);
  });

  it('founding and existing survive deleting the account and signing up again', async () => {
    const { b, stores, accounts, file, setNow } = setup();
    await runAdmin(stores, ['billing:founding', '--file', file('pat@example.com')]);
    await runAdmin(stores, [
      'billing:backfill',
      '--emails',
      file('pat@example.com'),
      '--users',
      file('pat-old'),
    ]);
    await b.standing('pat-old', 'pat@example.com');
    await b.deleteAllForUser('pat-old');
    setNow('2027-02-05T00:00:00.000Z');
    await b.standing('pat-new', 'PAT@example.com');
    const again = (await accounts.get('pat-new'))!;
    expect(again.founding).toBe(true);
    expect(again.existing).toBe(true);
    expect(await b.trialAvailable('pat-new', 'pat@example.com')).toBe(false);
  });

  it('list files with a BOM, CRLF line ends and blank lines are read cleanly', async () => {
    const { stores, accounts, file } = setup();
    const out = await runAdmin(stores, [
      'billing:backfill',
      '--emails',
      file('﻿a@x.com\r\n\r\nb@x.com\r\n'),
      '--users',
      file('﻿u1\r\nu2\r\n'),
    ]);
    expect(out).toBe('backfill: 2 accounts marked existing, 2 new email claims');
    expect((await accounts.get('u1'))!.existing).toBe(true);
    const testers = await runAdmin(stores, [
      'billing:testers',
      '--file',
      file('﻿user_id\r\nt1\r\n'),
      '--until',
      '2027-03-02T23:59:59Z',
    ]);
    expect(testers).toBe('testers: 1 accounts until 2027-03-02T23:59:59.000Z');
  });
});

describe('billing:testers --until', () => {
  it('refuses a time with no Z or offset, which would be read in the machine time zone', async () => {
    const { stores, accounts, file } = setup();
    await expect(
      runAdmin(stores, [
        'billing:testers',
        '--file',
        file('user_id\nt1'),
        '--until',
        '2027-03-02T23:59:59',
      ]),
    ).rejects.toBeInstanceOf(BillingAdminUsageError);
    expect(await accounts.get('t1')).toBeUndefined();
  });

  it('refuses a day that does not exist instead of rolling it into March', async () => {
    const { stores, accounts, file } = setup();
    await expect(
      runAdmin(stores, [
        'billing:testers',
        '--file',
        file('user_id\nt1'),
        '--until',
        '2027-02-30T00:00:00Z',
      ]),
    ).rejects.toBeInstanceOf(BillingAdminUsageError);
    expect(await accounts.get('t1')).toBeUndefined();
  });

  it('accepts an explicit offset and stores it in UTC', async () => {
    const { stores, file } = setup();
    expect(
      await runAdmin(stores, [
        'billing:testers',
        '--file',
        file('user_id\nt1'),
        '--until',
        '2027-03-03T05:29:59+05:30',
      ]),
    ).toBe('testers: 1 accounts until 2027-03-02T23:59:59.000Z');
  });

  it('is the tester plan up to the last millisecond before the end, Free at the end', async () => {
    const { b, stores, file, setNow } = setup({ now: '2027-02-02T00:00:00.000Z' });
    await runAdmin(stores, [
      'billing:testers',
      '--file',
      file('user_id\nt1'),
      '--until',
      '2027-03-02T23:59:59Z',
    ]);
    setNow('2027-03-02T23:59:58.999Z');
    expect((await b.standing('t1')).plan.id).toBe('tester');
    setNow('2027-03-02T23:59:59.000Z');
    expect((await b.standing('t1')).plan.id).toBe('free');
  });
});

describe('billing lists through the CLI, on disk', () => {
  const run = async (argv: string[], env: Record<string, string>) => {
    const lines: string[] = [];
    const code = await runAdminCli(argv, { token: undefined, env, out: (t) => lines.push(t) });
    return { code, text: lines.join('\n') };
  };

  it('keeps hashes only, survives a restart, never prints an email, and a rerun changes no byte', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'billing-lists-'));
    const emails = join(dir, 'emails.txt');
    const users = join(dir, 'users.txt');
    writeFileSync(emails, 'Quinn.Doe@gmail.com\nzed@example.org\n');
    writeFileSync(users, 'u-1\n');
    const env = { CORD_DATA_DIR: dir, BILLING_HASH_KEY: KEY };
    const first = await run(['billing:backfill', '--emails', emails, '--users', users], env);
    expect(first.code).toBe(0);
    const founding = await run(['billing:founding', '--file', emails], env);
    expect(founding.code).toBe(0);
    for (const text of [first.text, founding.text]) {
      expect(text).not.toMatch(/quinn|zed|@/i);
    }
    const claimsFile = join(dir, 'billing-claims.json');
    const accountsFile = join(dir, 'billing-accounts.json');
    const claimsBefore = readFileSync(claimsFile, 'utf8');
    const accountsBefore = readFileSync(accountsFile, 'utf8');
    expect(claimsBefore + accountsBefore).not.toMatch(/quinn|zed|example|gmail/i);

    // A restart: fresh stores read the files the CLI wrote.
    const accounts = new BillingAccounts(
      new JsonFileCollection(accountsFile, billingAccountSchema),
      new JsonFileCollection(claimsFile, claimSchema),
      () => new Date('2027-02-03T00:00:00.000Z'),
    );
    const meter = new MinuteMeter(
      new JsonFileCollection(join(dir, 'minute-usage.json'), usageRowSchema),
      accounts,
      () => new Date('2027-02-03T00:00:00.000Z'),
      { complimentary: () => false },
    );
    const b = new BillingService({
      mode: 'on',
      startAt: new Date(START),
      meter,
      accounts,
      hashKey: KEY,
      now: () => new Date('2027-02-03T00:00:00.000Z'),
      logger: { warn: () => undefined },
    });
    expect(await b.trialAvailable('new-q', 'quinndoe+x@googlemail.com')).toBe(false);
    expect((await accounts.get('new-q'))!.founding).toBe(true);

    // The rerun reads what the restart wrote (new-q exists now) and changes nothing.
    const claimsMid = readFileSync(claimsFile, 'utf8');
    const accountsMid = readFileSync(accountsFile, 'utf8');
    expect((await run(['billing:backfill', '--emails', emails, '--users', users], env)).text).toBe(
      'backfill: 0 accounts marked existing, 0 new email claims',
    );
    expect(readFileSync(claimsFile, 'utf8')).toBe(claimsMid);
    expect(readFileSync(accountsFile, 'utf8')).toBe(accountsMid);
  });

  it('billing:testers without --until ends the month at TESTER_MONTH_ENDS_AT', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'billing-lists-'));
    const csv = join(dir, 'testers.csv');
    writeFileSync(csv, 'user_id\nt1\n');
    const env = { CORD_DATA_DIR: dir, TESTER_MONTH_ENDS_AT: '2027-03-05T23:59:59Z' };
    const result = await run(['billing:testers', '--file', csv], env);
    expect(result).toEqual({ code: 0, text: 'testers: 1 accounts until 2027-03-05T23:59:59.000Z' });
    // Without either, nothing is guessed and nothing is written.
    const none = await run(['billing:testers', '--file', csv], { CORD_DATA_DIR: dir });
    expect(none.code).toBe(2);
    // A bad value in the env is refused like a bad --until.
    const bad = await run(['billing:testers', '--file', csv], {
      CORD_DATA_DIR: dir,
      TESTER_MONTH_ENDS_AT: '2027-03-05T23:59:59',
    });
    expect(bad.code).toBe(2);
    expect(readFileSync(join(dir, 'billing-accounts.json'), 'utf8')).toContain(
      '2027-03-05T23:59:59.000Z',
    );
  });

  it('a damaged claims file exits 1 and is left as it was', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'billing-lists-'));
    const emails = join(dir, 'emails.txt');
    writeFileSync(emails, 'a@b.com\n');
    writeFileSync(join(dir, 'billing-claims.json'), '{not json');
    const result = await run(['billing:founding', '--file', emails], {
      CORD_DATA_DIR: dir,
      BILLING_HASH_KEY: KEY,
    });
    expect(result.code).toBe(1);
    expect(result.text).toContain('billing-claims.json');
    expect(result.text).not.toContain('a@b.com');
    expect(readFileSync(join(dir, 'billing-claims.json'), 'utf8')).toBe('{not json');
  });
});
