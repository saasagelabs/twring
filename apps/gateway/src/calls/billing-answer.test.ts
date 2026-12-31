import { AdapterError, FakeAgentAdapter, type TwringAgentAdapter } from '@twring/agent-adapter';
import { loadGatewayEnv } from '@twring/config/gateway';
import { gatewayEnvFixture } from '@twring/test-fixtures';
import { describe, expect, it } from 'vitest';

import type { RoomService } from '../livekit/rooms';
import { FakeSttProvider, FakeTtsProvider } from '../voice/testing';

import { demoLineCall } from './demo-line';
import { CallRegistry, type SavedAgentCall } from './registry';
import { FakeTransport, ManualScheduler, flushMicrotasks, recordingLogger } from './testing';

const rooms: RoomService = {
  deleteRoom: () => Promise.resolve(),
  removeParticipant: () => Promise.resolve(),
  ping: () => Promise.resolve(),
};

const START = Date.parse('2027-02-10T12:00:00Z');

/** An agent that answers only once `answer()` runs (a connector agent still being reached). */
function gatedAgent(): { createAgent: () => Promise<TwringAgentAdapter>; answer: () => void } {
  let open: () => void = () => undefined;
  const gate = new Promise<void>((resolve) => (open = resolve));
  const inner = new FakeAgentAdapter({ publicDemo: true, sleep: () => Promise.resolve() });
  const adapter: TwringAgentAdapter = {
    name: inner.name,
    capabilities: inner.capabilities,
    connect: () => inner.connect(),
    async *sendTurn(turn, signal) {
      await gate;
      yield* inner.sendTurn(turn, signal);
    },
    close: () => inner.close(),
  };
  return { createAgent: () => Promise.resolve(adapter), answer: () => open() };
}

async function startCall(agentPatch: Partial<SavedAgentCall>, minutesLeft = 600) {
  const env = loadGatewayEnv(gatewayEnvFixture({ CALL_MAX_DURATION_S: '1800' }));
  const scheduler = new ManualScheduler();
  const transports: FakeTransport[] = [];
  const debits: { seconds: number; startedAt: Date }[] = [];
  const finished: { durationS: number; startedAt: Date }[] = [];
  const registry = new CallRegistry({
    env,
    liveKitUrl: 'wss://cord-test.livekit.invalid',
    rooms,
    tokens: {
      caller: () => Promise.resolve('caller-token'),
      gateway: () => Promise.resolve('gateway-token'),
    },
    transports: () => {
      const transport = new FakeTransport();
      queueMicrotask(() => transport.emit({ type: 'caller_joined' }));
      transports.push(transport);
      return transport;
    },
    voice: { stt: new FakeSttProvider(), tts: new FakeTtsProvider() },
    sttForKeyterms: () => new FakeSttProvider(),
    ttsForVoice: () => new FakeTtsProvider(),
    scheduler,
    logger: recordingLogger(),
    now: () => new Date(START + scheduler.now()),
    onCallFinished: ({ startedAt, durationS }) => {
      finished.push({ startedAt, durationS });
      return Promise.resolve();
    },
  });
  const agent: SavedAgentCall = { ...demoLineCall('user_1'), ...agentPatch };
  delete agent.maxDurationS;
  if (!('openingTurn' in agentPatch)) delete agent.openingTurn;
  const created = await registry.create(agent, 'user_1', {
    minutesLeft,
    billingDebit: (seconds, startedAt) => {
      debits.push({ seconds, startedAt });
      return Promise.resolve();
    },
  });
  await flushMicrotasks();
  const advance = async (ms: number) => {
    scheduler.advance(ms);
    await flushMicrotasks();
  };
  const hangUp = async () => {
    await registry.end(created.call_id);
    await flushMicrotasks();
  };
  return { transports, debits, finished, advance, hangUp, registry };
}

describe('voice minutes count from when the agent answers (ADR-057 amendment)', () => {
  it('a call whose agent never answers debits 0 minutes; the daily allowance is as before', async () => {
    const { debits, finished, advance, hangUp } = await startCall({});
    await advance(45_000);
    await hangUp();
    expect(debits).toEqual([{ seconds: 0, startedAt: new Date(START) }]);
    expect(finished).toEqual([{ startedAt: new Date(START), durationS: 45 }]);
  });

  it('debits only the seconds from the answer, to the period of the call start', async () => {
    const gated = gatedAgent();
    const { debits, advance, hangUp } = await startCall({
      createAgent: gated.createAgent,
      openingTurn: 'hello',
    });
    await advance(10_000);
    gated.answer();
    await flushMicrotasks();
    await advance(30_000);
    await hangUp();
    expect(debits).toEqual([{ seconds: 30, startedAt: new Date(START) }]);
  });

  it('the wait for a caller who never comes back costs them nothing', async () => {
    const gated = gatedAgent();
    const { transports, debits, finished, advance } = await startCall({
      createAgent: gated.createAgent,
      openingTurn: 'hello',
    });
    await advance(10_000);
    gated.answer();
    await flushMicrotasks();
    await advance(30_000);
    // Away once and back: that time counts, they were on the call.
    transports[0]!.emit({ type: 'caller_left' });
    await advance(10_000);
    transports[0]!.emit({ type: 'caller_joined' });
    await advance(10_000);
    transports[0]!.emit({ type: 'caller_left' });
    await advance(50_000);
    expect(transports[0]!.endReasons).toEqual(['caller_left']);
    expect(debits).toEqual([{ seconds: 50, startedAt: new Date(START) }]);
    expect(finished).toEqual([{ startedAt: new Date(START), durationS: 60 }]);
  });

  it('the minutes cutoff counts from the answer, not from create', async () => {
    const gated = gatedAgent();
    const { transports, advance } = await startCall(
      { createAgent: gated.createAgent, openingTurn: 'hello' },
      60,
    );
    await advance(10_000);
    gated.answer();
    await flushMicrotasks();
    await advance(59_000);
    expect(transports[0]?.endReasons).toEqual([]);
    await advance(1_000);
    expect(transports[0]?.endReasons).toEqual(['minutes_used_up']);
  });

  it('a call that never answers is not cut by the minutes', async () => {
    const { transports, advance } = await startCall({}, 60);
    await advance(120_000);
    expect(transports[0]?.endReasons).toEqual([]);
  });
});

describe('voice minutes from the answer: more edges (verifier)', () => {
  it('a restart mid-call still debits the seconds from the answer, and only once', async () => {
    const gated = gatedAgent();
    const { debits, advance, registry, hangUp } = await startCall({
      createAgent: gated.createAgent,
      openingTurn: 'hello',
    });
    await advance(5_000);
    gated.answer();
    await flushMicrotasks();
    await advance(20_000);
    await registry.shutdown();
    await hangUp();
    expect(debits).toEqual([{ seconds: 20, startedAt: new Date(START) }]);
  });

  it('an agent whose computer is offline debits 0 minutes', async () => {
    const offline: TwringAgentAdapter = {
      name: 'offline',
      capabilities: new FakeAgentAdapter({ publicDemo: true }).capabilities,
      connect: () => Promise.reject(new AdapterError('agent_offline', { retryable: false })),
      // eslint-disable-next-line require-yield -- never reached: connect fails first
      async *sendTurn() {
        await Promise.resolve();
        throw new Error('not reached');
      },
      close: () => Promise.resolve(),
    };
    const { debits, transports, advance, hangUp } = await startCall({
      createAgent: () => Promise.resolve(offline),
      openingTurn: 'hello',
    });
    await advance(15_000);
    await hangUp();
    expect(transports[0]?.endReasons.length).toBeLessThanOrEqual(1);
    expect(debits).toEqual([{ seconds: 0, startedAt: new Date(START) }]);
  });
});
