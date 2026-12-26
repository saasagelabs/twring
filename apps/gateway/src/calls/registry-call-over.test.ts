import { FakeAgentAdapter, type TwringAgentAdapter } from '@twring/agent-adapter';
import { loadGatewayEnv } from '@twring/config/gateway';
import type { AgentEvent } from '@twring/contracts';
import { gatewayEnvFixture } from '@twring/test-fixtures';
import { describe, expect, it } from 'vitest';

import { FakeSttProvider, FakeTtsProvider } from '../voice/testing';

import { demoLineCall } from './demo-line';
import { CallRegistry, type CallRegistryOptions } from './registry';
import { FakeTransport, ManualScheduler, flushMicrotasks, recordingLogger } from './testing';

/** `onCallOver` (ADR-063): one report per call, once it no longer holds the line. */

function setup(options: Partial<CallRegistryOptions> = {}, onOver?: () => void) {
  const over: { ownerId: string; agentId?: string; live: boolean }[] = [];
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
    expect(t.over).toEqual([{ ownerId: 'user_1', agentId: agent.agentId, live: false }]);
  });

  it('leaves the agent out when nobody joined', async () => {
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

describe('sinceCutTalk', () => {
  /** A call whose agent said `events` in answer to its first turn and has not finished. */
  async function cut(events: AgentEvent[], end: (r: CallRegistry, id: string) => Promise<unknown>) {
    let now = 1_000;
    const scheduler = new ManualScheduler();
    const t = setup({ now: () => new Date(now), scheduler });
    let answering = false;
    const adapter: TwringAgentAdapter = {
      name: 'cut',
      capabilities: new FakeAgentAdapter().capabilities,
      connect: () => Promise.resolve(),
      close: () => Promise.resolve(),
      async *sendTurn(turn, signal) {
        answering = true;
        for (const event of events) yield { ...event, turn_id: turn.turnId };
        await new Promise((resolve) => signal.addEventListener('abort', resolve));
      },
    };
    const { call_id: id } = await t.registry.create(
      { ...agent, createAgent: () => Promise.resolve(adapter), openingTurn: 'maybe' },
      'user_1',
    );
    await flushMicrotasks();
    t.transports[0]!.emit({ type: 'caller_joined' });
    await flushMicrotasks();
    scheduler.advance(5_000);
    await flushMicrotasks();
    expect(answering).toBe(true);
    expect(t.registry.sinceCutTalk('user_1', agent.agentId)).toBeUndefined();
    await end(t.registry, id);
    now += 1_400;
    return t.registry;
  }
  const hangUp = (registry: CallRegistry, id: string) => registry.end(id);
  const talk: AgentEvent = {
    type: 'text.delta',
    event_id: 'e1',
    turn_id: 't',
    message_id: 'm',
    delta: 'Fair',
  };
  const tool: AgentEvent = {
    type: 'tool.start',
    event_id: 'e1',
    turn_id: 't',
    tool_call_id: 'c',
    tool_name: 'Bash',
  };

  it('counts from the hang-up, for that person and agent only', async () => {
    const registry = await cut([talk], hangUp);
    expect(registry.sinceCutTalk('user_1', agent.agentId)).toBe(1_400);
    expect(registry.sinceCutTalk('user_2', agent.agentId)).toBeUndefined();
    expect(registry.sinceCutTalk('user_1', `agt_${'b'.repeat(20)}`)).toBeUndefined();
  });

  it('is nothing once the agent used a tool', async () => {
    const registry = await cut([tool], hangUp);
    expect(registry.sinceCutTalk('user_1', agent.agentId)).toBeUndefined();
  });

  it('is nothing when the owner did not hang up', async () => {
    const registry = await cut([talk], (r, id) => r.end(id, 'max_duration'));
    expect(registry.sinceCutTalk('user_1', agent.agentId)).toBeUndefined();
  });
});
