import { loadGatewayEnv } from '@twring/config/gateway';
import { gatewayEnvFixture } from '@twring/test-fixtures';
import { describe, expect, it } from 'vitest';

import { FakeSttProvider, FakeTtsProvider } from '../voice/testing';

import { demoLineCall } from './demo-line';
import { CallRegistry, type CallRegistryOptions } from './registry';
import { FakeTransport, ManualScheduler, flushMicrotasks, recordingLogger } from './testing';

/** `onCallOver` (ADR-063): one report per call, once it no longer holds the line. */

function setup(options: Partial<CallRegistryOptions> = {}, onOver?: () => void) {
  const over: { ownerId: string; agentId?: string; callId?: string; live: boolean }[] = [];
  const logger = recordingLogger();
  const transports: FakeTransport[] = [];
  const registry: CallRegistry = new CallRegistry({
    env: loadGatewayEnv(gatewayEnvFixture({})),
    liveKitUrl: 'wss://cord-test.livekit.invalid',
    rooms: {
      deleteRoom: () => Promise.resolve(),
      removeParticipant: () => Promise.resolve(),
      ping: () => Promise.resolve(),
    },
    tokens: {
      caller: () => Promise.resolve('caller-token'),
      gateway: () => Promise.resolve('gateway-token'),
    },
    transports: () => {
      const transport = new FakeTransport();
      transports.push(transport);
      return transport;
    },
    voice: { stt: new FakeSttProvider(), tts: new FakeTtsProvider() },
    sttForKeyterms: () => new FakeSttProvider(),
    ttsForVoice: () => new FakeTtsProvider(),
    scheduler: new ManualScheduler(),
    logger,
    onCallOver: (call) => {
      over.push({ ...call, live: registry.hasLiveCall(call.ownerId) });
      onOver?.();
    },
    ...options,
  });
  return { registry, over, logger, transports };
}

const agent = demoLineCall('user_1');

describe('onCallOver', () => {
  it('reports an ended call once, with its agent when someone was on it', async () => {
    const t = setup();
    const { call_id: id } = await t.registry.create(agent, 'user_1');
    await flushMicrotasks();
    t.transports[0]!.emit({ type: 'caller_joined' });
    expect(t.over).toEqual([]);
    await t.registry.end(id);
    await t.registry.end(id);
    expect(t.over).toEqual([
      { ownerId: 'user_1', agentId: agent.agentId, callId: id, live: false },
    ]);
  });

  it('leaves the agent and the call out when nobody joined', async () => {
    const t = setup();
    const { call_id: id } = await t.registry.create(agent, 'user_1');
    await flushMicrotasks();
    await t.registry.end(id);
    expect(t.over).toEqual([{ ownerId: 'user_1', live: false }]);
  });

  it('reports a call that failed to start', async () => {
    const t = setup({
      tokens: {
        caller: () => Promise.reject(new Error('no token')),
        gateway: () => Promise.resolve('gateway-token'),
      },
    });
    await expect(t.registry.create(agent, 'user_1')).rejects.toThrow();
    expect(t.over).toEqual([{ ownerId: 'user_1', live: false }]);
  });

  it('reports a call ended while its tokens were minted', async () => {
    let mint: (token: string) => void = () => undefined;
    const t = setup({
      tokens: {
        caller: () => new Promise((resolve) => (mint = resolve)),
        gateway: () => Promise.resolve('gateway-token'),
      },
    });
    const creating = t.registry.create(agent, 'user_1');
    await flushMicrotasks();
    await t.registry.endCallsForUser('user_1');
    expect(t.over).toEqual([]);
    mint('caller-token');
    await expect(creating).rejects.toThrow();
    expect(t.over).toEqual([{ ownerId: 'user_1', live: false }]);
  });

  it('a throwing listener never breaks the hang-up', async () => {
    const t = setup({}, () => {
      throw new Error('listener broke');
    });
    const { call_id: id } = await t.registry.create(agent, 'user_1');
    await flushMicrotasks();
    expect((await t.registry.end(id))?.status).toBe('ended');
    expect(t.logger.names()).toContain('call_over_failed');
  });
});
