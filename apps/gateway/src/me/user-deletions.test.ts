import { loadGatewayEnv } from '@twring/config/gateway';
import { gatewayEnvFixture } from '@twring/test-fixtures';
import { afterEach, describe, expect, it } from 'vitest';

import { buildApp } from '../app';
import { BillingAccounts, type BillingAccount, type Claim } from '../billing/accounts';
import { MinuteMeter, type UsageRow } from '../billing/meter';
import { BillingService } from '../billing/service';
import { TEST_KEYS } from '../connectors/harness';
import { MemoryCollection } from '../store/collection';
import { createMemoryStores } from '../store/repositories';

import { DELETED_TOMBSTONE_MS, UserDeletions } from './user-deletions';

const apps: ReturnType<typeof buildApp>[] = [];
afterEach(async () => {
  await Promise.all(apps.splice(0).map((app) => app.close()));
});

describe('UserDeletions', () => {
  it('reports a running deletion and one that started since a read', () => {
    const deletions = new UserDeletions();
    const before = deletions.epoch('alice');
    expect(deletions.interrupted('alice', before)).toBe(false);
    deletions.begin('alice');
    expect(deletions.interrupted('alice', deletions.epoch('alice'))).toBe(true);
    deletions.end('alice');
    expect(deletions.interrupted('alice', before)).toBe(true);
    expect(deletions.interrupted('alice', deletions.epoch('alice'))).toBe(false);
    expect(deletions.interrupted('bob', deletions.epoch('bob'))).toBe(false);
  });

  it('stays running until every overlapping deletion ends', () => {
    const deletions = new UserDeletions();
    deletions.begin('alice');
    deletions.begin('alice');
    deletions.end('alice');
    const now = deletions.epoch('alice');
    expect(deletions.interrupted('alice', now)).toBe(true);
    deletions.end('alice');
    expect(deletions.interrupted('alice', now)).toBe(false);
  });

  it('remembers an operator deletion for two hours, by user id only', () => {
    let now = 1_000_000;
    const deletions = new UserDeletions(() => now);
    expect(deletions.recentlyDeleted('alice')).toBe(false);
    deletions.markDeleted('alice');
    expect(deletions.recentlyDeleted('alice')).toBe(true);
    expect(deletions.recentlyDeleted('bob')).toBe(false);
    now += DELETED_TOMBSTONE_MS - 1;
    expect(deletions.recentlyDeleted('alice')).toBe(true);
    now += 1;
    expect(deletions.recentlyDeleted('alice')).toBe(false);
  });

  it('prunes expired tombstones so the record cannot grow for ever', () => {
    let now = 0;
    const deletions = new UserDeletions(() => now);
    for (let i = 0; i < 100; i++) deletions.markDeleted(`u${i}`);
    expect(deletions.tombstoneCount()).toBe(100);
    now += DELETED_TOMBSTONE_MS;
    deletions.markDeleted('late');
    expect(deletions.tombstoneCount()).toBe(1);
  });
});

describe('Delete my data and billing', () => {
  it('deleting my data removes my billing account and minute rows but keeps hashed claims', async () => {
    const clock = () => new Date('2027-02-10T12:00:00Z');
    const accountRows = new MemoryCollection<BillingAccount>();
    const claims = new MemoryCollection<Claim>();
    const usageRows = new MemoryCollection<UsageRow>();
    const accounts = new BillingAccounts(accountRows, claims, clock);
    const meter = new MinuteMeter(usageRows, accounts, clock, { complimentary: () => false });
    const billing = new BillingService({
      mode: 'shadow',
      meter,
      accounts,
      hashKey: 'k'.repeat(32),
      now: clock,
      logger: { warn: () => undefined },
    });
    await billing.standing('alice', 'alice@example.com');
    await billing.debit('alice', 120, 'call');
    await billing.debit('bob', 60, 'call');
    await accounts.claim('hash-1', 'trial_email', 'alice');
    const app = buildApp({
      env: loadGatewayEnv(gatewayEnvFixture()),
      onError: () => undefined,
      userFor: () => 'alice',
      agents: {
        stores: createMemoryStores(TEST_KEYS),
        policy: { env: 'development' },
        writeRatePerMinute: 100,
      },
      me: { deleteRatePerMinute: 100 },
      billing: { service: billing },
    });
    apps.push(app);
    expect((await app.inject({ method: 'DELETE', url: '/v1/me/data' })).statusCode).toBe(200);
    expect((await accountRows.read()).map((a) => a.user_id)).toEqual(['bob']);
    expect((await usageRows.read()).map((r) => r.user_id)).toEqual(['bob']);
    expect(await claims.read()).toEqual([
      { hash: 'hash-1', kind: 'trial_email', at: '2027-02-10T12:00:00.000Z' },
    ]);
  });
});
