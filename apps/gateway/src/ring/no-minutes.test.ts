import { DEMO_AGENT_ID, errorResponseSchema } from '@twring/contracts';
import { afterEach, describe, expect, it } from 'vitest';

import { ManualScheduler, recordingLogger } from '../calls/testing';
import { startConnectorGateway, type ConnectorGateway } from '../connectors/harness';
import { BillingAccounts, type BillingAccount, type Claim } from '../billing/accounts';
import { MinuteMeter, type UsageRow } from '../billing/meter';
import { BillingService, type BillingMode } from '../billing/service';
import { MemoryCollection, type Collection } from '../store/collection';

import { REFUSALS, refusedNote } from './routes';
import { RingService, type RingServiceOptions } from './service';
import { DeviceRepository, InviteRepository, RingSettingsRepository } from './store';

/** No minutes, no rings (paid plans 2.2). */

function setup(options: Partial<RingServiceOptions> = {}) {
  const stores = {
    devices: new DeviceRepository(new MemoryCollection()),
    settings: new RingSettingsRepository(new MemoryCollection()),
    invites: new InviteRepository(new MemoryCollection()),
  };
  const service = new RingService({
    stores,
    inCall: () => false,
    scheduler: new ManualScheduler(),
    logger: recordingLogger(),
    ...options,
  });
  return { stores, service };
}

const target = {
  userId: 'alice',
  connectorId: `con_${'a'.repeat(20)}`,
  localAgent: 'claude-code',
  agentId: `agt_${'a'.repeat(20)}`,
  agentName: 'Laptop',
  reason: 'The build finished',
};

describe('no minutes, no rings', () => {
  it('refuses a ring with no_minutes and creates no invite', async () => {
    const { stores, service } = setup({ noMinutes: () => Promise.resolve(true) });
    expect(await service.ring(target)).toEqual({ refused: 'no_minutes' });
    expect(await stores.invites.list('alice', 'pending')).toHaveLength(0);
    expect(await service.preflight('alice')).toBe('no_minutes');
  });

  it('rings when minutes are left, and when no check is wired (billing off)', async () => {
    expect(
      'invite' in (await setup({ noMinutes: () => Promise.resolve(false) }).service.ring(target)),
    ).toBe(true);
    expect('invite' in (await setup().service.ring(target))).toBe(true);
  });

  it('a broken minutes check never blocks a ring (fails open)', async () => {
    const { service } = setup({ noMinutes: () => Promise.reject(new Error('disk')) });
    expect('invite' in (await service.ring(target))).toBe(true);
  });

  it('Do Not Disturb and a call in progress keep their own reasons first', async () => {
    const { stores, service } = setup({ noMinutes: () => Promise.resolve(true) });
    await stores.settings.put('alice', { dnd: true, quiet_hours: null });
    expect(await service.ring(target)).toEqual({ refused: 'owner_unavailable' });
    const busy = setup({ noMinutes: () => Promise.resolve(true), inCall: () => true });
    expect(await busy.service.ring(target)).toEqual({ refused: 'owner_busy' });
  });

  it("the app's own test ring still rings with no minutes", async () => {
    const { service } = setup({ noMinutes: () => Promise.resolve(true) });
    expect(await service.preflight('alice', { testRing: true })).toBeUndefined();
    const placed = await service.ring({
      userId: 'alice',
      agentId: DEMO_AGENT_ID,
      agentName: 'Twring test',
      reason: 'Twring test ring',
      testRing: true,
    });
    expect('invite' in placed).toBe(true);
  });

  it('the refusal has a plain message and a call history note', () => {
    expect(REFUSALS.no_minutes[0]).toBe(409);
    expect(REFUSALS.no_minutes[1]).toContain('no voice minutes left');
    expect(refusedNote('no_minutes')).toBe("Couldn't ring: no voice minutes left");
  });

  it('an answered ring whose call is refused for minutes says so in the history note', () => {
    // The call route refuses with minutes_used_up (new apps) when minutes ran out between the
    // ring and the answer; the agent and the history should not get the generic note.
    expect(refusedNote('minutes_used_up')).toBe("Couldn't connect: no voice minutes left");
  });
});

describe('POST /v1/connectors/ring with no minutes', () => {
  const gateways: ConnectorGateway[] = [];
  afterEach(async () => {
    await Promise.all(gateways.splice(0).map((g) => g.close()));
  });

  it('answers no_minutes to a new connector and the owner_unavailable code to an old one', async () => {
    const g = await startConnectorGateway({
      ring: { push: false, noMinutes: () => Promise.resolve(true) },
    });
    gateways.push(g);
    const paired = await g.pair('alice');
    await g.createAgent('alice', paired.connectorId);
    const body = { local_agent: 'claude-code', reason: 'Done' };
    const send = (headers: Record<string, string>) =>
      g.send('POST', '/v1/connectors/ring', {
        headers: { authorization: `Bearer ${paired.token}`, ...headers },
        body,
      });
    const fresh = await send({ 'x-twring-connector-version': '0.1.0' });
    expect(fresh.statusCode).toBe(409);
    const freshError = errorResponseSchema.parse(fresh.json()).error;
    expect(freshError.code).toBe('no_minutes');
    expect(freshError.message).toBe(REFUSALS.no_minutes[1]);
    const old = await send({});
    expect(old.statusCode).toBe(409);
    const oldError = errorResponseSchema.parse(old.json()).error;
    expect(oldError.code).toBe('owner_unavailable');
    expect(oldError.message).toBe(REFUSALS.no_minutes[1]);
  });
});

describe('no minutes, no rings with the real billing service', () => {
  const HASH_KEY = 'k'.repeat(32);
  const START = new Date('2027-02-01T00:00:00Z');

  async function wired(opts: {
    mode: BillingMode;
    now: Date;
    previewUsers?: string[];
    broken?: boolean;
    warn?: (fields: object, message?: string) => void;
  }) {
    const clock = () => opts.now;
    const broken = <T>(): Collection<T> => ({
      read: () => Promise.reject(new Error('disk')),
      update: () => Promise.reject(new Error('disk')),
    });
    const accounts = new BillingAccounts(
      opts.broken === true ? broken() : new MemoryCollection<BillingAccount>(),
      new MemoryCollection<Claim>(),
      clock,
    );
    const meter = new MinuteMeter(
      opts.broken === true ? broken() : new MemoryCollection<UsageRow>(),
      accounts,
      clock,
      { complimentary: () => false },
    );
    const billing = new BillingService({
      mode: opts.mode,
      startAt: START,
      ...(opts.previewUsers !== undefined && { previewUsers: new Set(opts.previewUsers) }),
      meter,
      accounts,
      hashKey: HASH_KEY,
      now: clock,
      logger: { warn: opts.warn ?? (() => undefined) },
    });
    if (opts.broken !== true) await billing.debit('alice', 10_000_000, 'call', opts.now);
    return setup({ noMinutes: (userId) => billing.noMinutes(userId), now: clock });
  }

  it('off: rings with every minute used', async () => {
    const { service } = await wired({ mode: 'off', now: new Date('2027-03-01T00:00:00Z') });
    expect('invite' in (await service.ring(target))).toBe(true);
  });

  it('shadow: never refuses a ring, even with every minute used', async () => {
    const { service } = await wired({ mode: 'shadow', now: new Date('2027-03-01T00:00:00Z') });
    expect(await service.preflight('alice')).toBeUndefined();
    expect('invite' in (await service.ring(target))).toBe(true);
  });

  it('shadow: a store review login (BILLING_PREVIEW_USERS) is refused', async () => {
    const { service } = await wired({
      mode: 'shadow',
      now: new Date('2027-03-01T00:00:00Z'),
      previewUsers: ['alice'],
    });
    expect(await service.ring(target)).toEqual({ refused: 'no_minutes' });
  });

  it('on: rings until BILLING_START_AT, and refuses from that very millisecond', async () => {
    const before = await wired({ mode: 'on', now: new Date(START.getTime() - 1) });
    expect('invite' in (await before.service.ring(target))).toBe(true);
    const at = await wired({ mode: 'on', now: START });
    expect(await at.service.ring(target)).toEqual({ refused: 'no_minutes' });
  });

  it('on: unreadable billing files let the ring through and log no person', async () => {
    const warnings: object[] = [];
    const { service } = await wired({
      mode: 'on',
      now: new Date('2027-03-01T00:00:00Z'),
      broken: true,
      warn: (fields) => warnings.push(fields),
    });
    expect('invite' in (await service.ring(target))).toBe(true);
    expect(warnings.length).toBeGreaterThan(0);
    expect(JSON.stringify(warnings)).not.toContain('alice');
  });
});
