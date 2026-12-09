import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { JsonFileCollection, MemoryCollection, type Collection } from '../store/collection';

import { BillingAccounts, type BillingAccount, type Claim } from './accounts';
import { MinuteMeter, usageRowSchema, type UsageRow } from './meter';

function setup(
  nowIso: string,
  account?: Partial<BillingAccount>,
  rows: Collection<UsageRow> = new MemoryCollection<UsageRow>(),
) {
  let now = new Date(nowIso);
  const accounts = new BillingAccounts(
    new MemoryCollection<BillingAccount>(),
    new MemoryCollection<Claim>(),
    () => now,
  );
  const meter = new MinuteMeter(rows, accounts, () => now, { complimentary: () => false });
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

const plus = (start: string, end: string) => ({
  plan: 'plus' as const,
  product_id: 'twring_plus_monthly',
  store: 'play_store' as const,
  period_started_at: start,
  expires_at: end,
  founding_product: false,
  checked_at: start,
});

describe('MinuteMeter edges', () => {
  it('exactly at the limit: 900 s on Free leaves 0 and does not touch top-up', async () => {
    const t = setup('2027-02-10T10:00:00Z', { topup_seconds: 100 });
    await t.seed();
    await t.meter.debit('u', 900, 'call');
    const s = await t.meter.standing('u');
    expect(s.secondsLeft).toBe(100);
    expect(s.topup).toBe(100);
  });

  it('a call that starts on the last second of a UTC month counts in that month', async () => {
    const t = setup('2027-02-01T00:10:00Z');
    await t.seed();
    await t.meter.debit('u', 600, 'call', new Date('2027-01-31T23:59:59Z'));
    expect((await t.meter.standing('u')).secondsLeft).toBe(900);
    const jan = (await t.rows.read()).find((r) => r.period === 'm:2027-01');
    expect(jan?.period_seconds).toBe(600);
  });

  it('two debits at once both land, and top-up is taken once for the overflow', async () => {
    const t = setup('2027-02-10T10:00:00Z', { topup_seconds: 600 });
    await t.seed();
    await Promise.all([t.meter.debit('u', 600, 'call'), t.meter.debit('u', 600, 'call')]);
    const s = await t.meter.standing('u');
    expect(s.periodUsed).toBe(1200);
    expect(s.topup).toBe(300);
    expect(s.secondsLeft).toBe(300);
  });

  it('many concurrent overflowing debits never take top-up below zero', async () => {
    const t = setup('2027-02-10T10:00:00Z', { topup_seconds: 100 });
    await t.seed();
    await Promise.all(Array.from({ length: 5 }, () => t.meter.debit('u', 400, 'call')));
    const s = await t.meter.standing('u');
    expect(s.topup).toBe(0);
    expect(s.secondsLeft).toBe(0);
    expect(s.periodUsed).toBe(2000);
  });

  it('a lapsed subscriber who resubscribes mid-call is not charged to the old, expired period', async () => {
    // Plus Jan 5 to Feb 5, fully used. Lapsed to Free. A call starts Feb 20 on Free; during it the
    // person subscribes again (new period starts Feb 20 10:05). The call must not land on the
    // January row (which is over and has no minutes) and so must not drain the top-up.
    const t = setup('2027-01-20T10:00:00Z', {
      entitlement: plus('2027-01-05T08:00:00.000Z', '2027-02-05T08:00:00.000Z'),
      topup_seconds: 600,
    });
    await t.seed();
    await t.meter.debit('u', 7200, 'call');
    await t.accounts.update('u', (a) => ({
      ...a,
      entitlement: plus('2027-02-20T10:05:00.000Z', '2027-03-20T10:05:00.000Z'),
    }));
    t.at('2027-02-20T10:10:00Z');
    await t.meter.debit('u', 300, 'call', new Date('2027-02-20T10:00:00Z'));
    const s = await t.meter.standing('u');
    expect(s.topup).toBe(600);
    const jan = (await t.rows.read()).find((r) => r.period === 'p:2027-01-05T08:00:00.000Z');
    expect(jan?.period_seconds).toBe(7200);
  });

  it('survives a restart: usage is read back from the JSON file', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'meter-'));
    dirs.push(dir);
    const file = join(dir, 'minute-usage.json');
    const t = setup(
      '2027-02-10T10:00:00Z',
      undefined,
      new JsonFileCollection(file, usageRowSchema),
    );
    await t.seed();
    await t.meter.debit('u', 300, 'call');
    const again = new MinuteMeter(
      new JsonFileCollection(file, usageRowSchema),
      t.accounts,
      () => new Date('2027-02-10T11:00:00Z'),
      { complimentary: () => false },
    );
    expect((await again.standing('u')).secondsLeft).toBe(600);
  });

  it('a malformed usage row is set aside and the rest still meter', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'meter-'));
    dirs.push(dir);
    const file = join(dir, 'minute-usage.json');
    await writeFile(
      file,
      JSON.stringify([
        {
          user_id: 'u',
          period: 'm:2027-02',
          period_seconds: 120,
          day: '2027-02-10',
          day_seconds: 120,
        },
        { user_id: 'v', period: 'm:2027-02', period_seconds: -5, day: 'bad', day_seconds: 1 },
      ]),
    );
    const t = setup(
      '2027-02-10T10:00:00Z',
      undefined,
      new JsonFileCollection(file, usageRowSchema, { onRowsSkipped: () => undefined }),
    );
    await t.seed();
    expect((await t.meter.standing('u')).secondsLeft).toBe(780);
    expect(await readFile(`${file}.rejected`, 'utf8')).toContain('"v"');
  });
});

const dirs: string[] = [];
afterEach(async () => {
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});
