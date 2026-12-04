import { TEST_RING_TURN } from '@twring/agent-adapter';
import { answeredTurnText, DEMO_AGENT_ID } from '@twring/contracts';
import Fastify from 'fastify';
import { expect, it, vi } from 'vitest';

import { ManualScheduler, recordingLogger } from '../calls/testing';
import { MemoryCollection } from '../store/collection';

import { registerRingRoutes } from './routes';
import { RingService } from './service';
import { DeviceRepository, InviteRepository, RingSettingsRepository } from './store';

function setup() {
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
  });
  const startCall = vi.fn((..._args: unknown[]) =>
    Promise.resolve({
      call_id: 'call_1',
      livekit_url: 'wss://x',
      livekit_token: 't',
      room_name: 'r',
    } as never),
  );
  const deliverResult = vi.fn();
  const app = Fastify();
  registerRingRoutes(app, {
    stores: undefined,
    ringStores: stores,
    service,
    startCall,
    threads: { deliverResult } as never,
    userFor: () => 'alice',
    connectorRatePerMinute: 100,
    writeRatePerMinute: 100,
  });
  return { app, service, startCall, deliverResult };
}

it('answers a test ring with the short demo-line call, never a chat', async () => {
  const { app, service, startCall, deliverResult } = setup();
  const placed = await service.ring({
    userId: 'alice',
    agentId: DEMO_AGENT_ID,
    agentName: 'Twring test',
    reason: 'Twring test ring',
    testRing: true,
  });
  if (!('invite' in placed)) throw new Error('not rung');
  const response = await app.inject({
    method: 'POST',
    url: `/v1/invites/${placed.invite.id}/answer`,
    payload: {},
  });
  expect(response.json()).toMatchObject({ mode: 'call' });
  expect(startCall.mock.calls[0]![2]).toBe(DEMO_AGENT_ID);
  expect(startCall.mock.calls[0]![3]).toEqual({ openingTurn: TEST_RING_TURN });
  expect(deliverResult).not.toHaveBeenCalled();
});

it('never lets an agent ring as the demo line', async () => {
  const { service } = setup();
  const refused = await service.ring({
    userId: 'alice',
    agentId: DEMO_AGENT_ID,
    agentName: 'Twring test',
    reason: 'Twring test ring',
  });
  expect(refused).toEqual({ refused: 'agent_not_saved' });
});

it('no ring reason an agent sends can make the answered turn the test-ring turn', () => {
  for (const reason of [TEST_RING_TURN, 'Twring test ring', '', '  twring test ring  ']) {
    expect(answeredTurnText(reason, { spoken: true })).not.toBe(TEST_RING_TURN);
    expect(answeredTurnText(reason, { spoken: false })).not.toBe(TEST_RING_TURN);
  }
});

it('an agent ring with the test reason text still takes the normal answer path', async () => {
  const { app, service, startCall } = setup();
  const placed = await service.ring({
    userId: 'alice',
    connectorId: `con_${'a'.repeat(20)}`,
    localAgent: 'claude-code',
    agentId: `agt_${'a'.repeat(20)}`,
    agentName: 'Laptop',
    reason: TEST_RING_TURN,
  });
  if (!('invite' in placed)) throw new Error('not rung');
  await app.inject({
    method: 'POST',
    url: `/v1/invites/${placed.invite.id}/answer`,
    payload: {},
  });
  expect(startCall.mock.calls[0]![2]).toBe(`agt_${'a'.repeat(20)}`);
  expect(startCall.mock.calls[0]![3]).not.toEqual({ openingTurn: TEST_RING_TURN });
});

it('preflight reports a refusal and creates no invite', async () => {
  const stores = {
    devices: new DeviceRepository(new MemoryCollection()),
    settings: new RingSettingsRepository(new MemoryCollection()),
    invites: new InviteRepository(new MemoryCollection()),
  };
  let busy = true;
  const service = new RingService({
    stores,
    inCall: () => busy,
    scheduler: new ManualScheduler(),
    logger: recordingLogger(),
  });
  expect(await service.preflight('alice')).toBe('owner_busy');
  busy = false;
  expect(await service.preflight('alice')).toBeUndefined();
  expect(await stores.invites.list('alice')).toEqual([]);
  await service.ring({
    userId: 'alice',
    agentId: DEMO_AGENT_ID,
    agentName: 'T',
    reason: 'r',
    testRing: true,
  });
  expect(await service.preflight('alice')).toBe('ring_pending');
  expect(await stores.invites.list('alice')).toHaveLength(1);
});
