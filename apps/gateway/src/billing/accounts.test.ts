import { describe, expect, it } from 'vitest';

import { MemoryCollection } from '../store/collection';

import {
  BillingAccountMissingError,
  BillingAccounts,
  billingAccountSchema,
  type BillingAccount,
  type Claim,
} from './accounts';

const make = (now = new Date('2027-02-01T10:00:00Z')) => {
  const claims = new MemoryCollection<Claim>();
  const accounts = new BillingAccounts(new MemoryCollection<BillingAccount>(), claims, () => now);
  return { accounts, claims };
};

describe('BillingAccounts', () => {
  it('ensure creates one row per user and keeps the first email hash', async () => {
    const { accounts } = make();
    const a = await accounts.ensure('u1', 'h1');
    const b = await accounts.ensure('u1', 'h2');
    expect(b).toEqual(a);
    expect(a).toMatchObject({
      user_id: 'u1',
      email_hash: 'h1',
      topup_seconds: 0,
      founding: false,
      existing: false,
      credited_transactions: [],
      first_seen_at: '2027-02-01T10:00:00.000Z',
      updated_at: '2027-02-01T10:00:00.000Z',
    });
    expect(billingAccountSchema.safeParse(a).success).toBe(true);
    expect(await accounts.get('u1')).toEqual(a);
    expect(await accounts.get('u2')).toBeUndefined();
  });

  it('ensure without an email hash leaves it absent', async () => {
    const { accounts } = make();
    expect((await accounts.ensure('u1')).email_hash).toBeUndefined();
  });

  it('update changes one row and stamps updated_at', async () => {
    let now = new Date('2027-02-01T10:00:00Z');
    const accounts = new BillingAccounts(
      new MemoryCollection<BillingAccount>(),
      new MemoryCollection<Claim>(),
      () => now,
    );
    await accounts.ensure('u1');
    await accounts.ensure('u2');
    now = new Date('2027-02-02T10:00:00Z');
    const changed = await accounts.update('u1', (a) => ({ ...a, topup_seconds: 3600 }));
    expect(changed.topup_seconds).toBe(3600);
    expect(changed.updated_at).toBe('2027-02-02T10:00:00.000Z');
    expect((await accounts.get('u2'))?.topup_seconds).toBe(0);
  });

  it('update refuses a missing account and an invalid row, leaving the store as it was', async () => {
    const { accounts } = make();
    await expect(accounts.update('nobody', (a) => a)).rejects.toMatchObject({
      code: 'billing_account_missing',
    });
    await expect(accounts.update('nobody', (a) => a)).rejects.toBeInstanceOf(
      BillingAccountMissingError,
    );
    await accounts.ensure('u1');
    await expect(accounts.update('u1', (a) => ({ ...a, topup_seconds: -1 }))).rejects.toThrow();
    await expect(accounts.update('u1', (a) => ({ ...a, user_id: 'u2' }))).rejects.toThrow();
    expect((await accounts.get('u1'))?.topup_seconds).toBe(0);
    expect(await accounts.get('u2')).toBeUndefined();
  });

  it('a claim is held by one user; the same user may claim again', async () => {
    const { accounts } = make();
    expect(await accounts.claim('d', 'trial_device', 'u1')).toBe(true);
    expect(await accounts.claim('d', 'trial_device', 'u1')).toBe(true);
    expect(await accounts.claim('d', 'trial_device', 'u2')).toBe(false);
    expect(await accounts.claim('d', 'free_device', 'u2')).toBe(true);
    expect(await accounts.hasClaim('d', 'trial_device')).toBe(true);
    expect(await accounts.hasClaim('d', 'trial_email')).toBe(false);
  });

  it('a claim without a user blocks every user', async () => {
    const { accounts } = make();
    expect(await accounts.claim('e', 'existing_email')).toBe(true);
    expect(await accounts.claim('e', 'existing_email')).toBe(true);
    expect(await accounts.claim('e', 'existing_email', 'u1')).toBe(false);
  });

  it('erase removes the account but keeps claims (one trial per person survives re-sign-up)', async () => {
    const { accounts, claims } = make();
    await accounts.ensure('u1', 'h1');
    await accounts.ensure('u2', 'h2');
    await accounts.claim('h1', 'trial_email', 'u1');
    await accounts.claim('h2', 'trial_email', 'u2');
    await accounts.erase('u1');
    expect(await accounts.get('u1')).toBeUndefined();
    expect(await accounts.get('u2')).toBeDefined();
    expect(await accounts.hasClaim('h1', 'trial_email')).toBe(true);
    const rows = await claims.read();
    expect(rows.some((row) => row.user_id === 'u1')).toBe(false);
    expect(rows.find((row) => row.hash === 'h2')?.user_id).toBe('u2');
    // The same person signing up again under a new account id gets no second trial.
    expect(await accounts.claim('h1', 'trial_email', 'u3')).toBe(false);
  });
});
