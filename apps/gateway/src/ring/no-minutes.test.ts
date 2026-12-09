import { DEMO_AGENT_ID, errorResponseSchema } from '@twring/contracts';
import { afterEach, describe, expect, it } from 'vitest';

import { ManualScheduler, recordingLogger } from '../calls/testing';
import { startConnectorGateway, type ConnectorGateway } from '../connectors/harness';
import { MemoryCollection } from '../store/collection';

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
