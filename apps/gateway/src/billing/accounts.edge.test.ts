import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { JsonFileCollection, MemoryCollection } from '../store/collection';

import {
  BillingAccounts,
  billingAccountSchema,
  claimSchema,
  type BillingAccount,
  type Claim,
} from './accounts';

const now = () => new Date('2027-02-01T10:00:00Z');
let dir: string | undefined;
afterEach(async () => {
  if (dir) await rm(dir, { recursive: true, force: true });
  dir = undefined;
});

describe('BillingAccounts edge cases', () => {
  it('a change that mutates in place then fails leaves the stored row as it was', async () => {
    const accounts = new BillingAccounts(
      new MemoryCollection<BillingAccount>(),
      new MemoryCollection<Claim>(),
      now,
    );
    await accounts.ensure('u1');
    await expect(
      accounts.update('u1', (a) => {
        a.credited_transactions.push('tx1');
        return { ...a, topup_seconds: -1 };
      }),
    ).rejects.toThrow();
    expect((await accounts.get('u1'))?.credited_transactions).toEqual([]);
  });

  it('concurrent ensure and claim keep one row and one winner', async () => {
    const accounts = new BillingAccounts(
      new MemoryCollection<BillingAccount>(),
      new MemoryCollection<Claim>(),
      now,
    );
    const [a, b] = await Promise.all([accounts.ensure('u1', 'h1'), accounts.ensure('u1', 'h2')]);
    expect(a).toEqual(b);
    const results = await Promise.all([
      accounts.claim('d', 'trial_device', 'u1'),
      accounts.claim('d', 'trial_device', 'u2'),
    ]);
    expect(results.filter(Boolean)).toHaveLength(1);
  });

  it('survives a restart on JSON files, erase leaves no user id on disk', async () => {
    dir = await mkdtemp(join(tmpdir(), 'billing-'));
    const files = () =>
      new BillingAccounts(
        new JsonFileCollection(join(dir!, 'billing-accounts.json'), billingAccountSchema),
        new JsonFileCollection(join(dir!, 'billing-claims.json'), claimSchema),
        now,
      );
    const first = files();
    await first.ensure('u1', 'h1');
    await first.update('u1', (a) => ({ ...a, topup_seconds: 60 }));
    await first.claim('h1', 'trial_email', 'u1');
    const second = files();
    expect((await second.get('u1'))?.topup_seconds).toBe(60);
    expect(await second.claim('h1', 'trial_email', 'u2')).toBe(false);
    await second.erase('u1');
    await second.erase('u1');
    const third = files();
    expect(await third.get('u1')).toBeUndefined();
    expect(await third.hasClaim('h1', 'trial_email')).toBe(true);
    expect(await readFile(join(dir, 'billing-claims.json'), 'utf8')).not.toContain('u1');
    expect(await readFile(join(dir, 'billing-accounts.json'), 'utf8')).not.toContain('u1');
  });

  it('rejects more than MAX credited transactions', async () => {
    const accounts = new BillingAccounts(
      new MemoryCollection<BillingAccount>(),
      new MemoryCollection<Claim>(),
      now,
    );
    await accounts.ensure('u1');
    const ids = Array.from({ length: 201 }, (_, i) => `t${i}`);
    await expect(
      accounts.update('u1', (a) => ({ ...a, credited_transactions: ids })),
    ).rejects.toThrow();
  });
});
