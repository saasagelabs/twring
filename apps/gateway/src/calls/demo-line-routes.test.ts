import { TEST_RING_TURN } from '@twring/agent-adapter';
import { loadGatewayEnv } from '@twring/config/gateway';
import {
  createCallResponseSchema,
  DEMO_AGENT_ID,
  DEMO_CALL_MAX_S,
  DEMO_CALLS_PER_DAY,
  errorResponseSchema,
  TEST_RING_CALL_MAX_S,
} from '@twring/contracts';
import { gatewayEnvFixture } from '@twring/test-fixtures';
import Fastify from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { buildApp } from '../app';
import type { RoomService } from '../livekit/rooms';
import { MemoryCollection } from '../store/collection';
import { FakeSttProvider, FakeTtsProvider } from '../voice/testing';

import { DailyLimits, type DailyUsageRow } from './daily-limits';
import { CallRegistry } from './registry';
import { registerCallRoutes } from './routes';
import { FakeTransport, ManualScheduler, flushMicrotasks, recordingLogger } from './testing';

const rooms: RoomService = {
  deleteRoom: () => Promise.resolve(),
  removeParticipant: () => Promise.resolve(),
  ping: () => Promise.resolve(),
};

const NOW = new Date('2026-12-01T12:00:00Z');
const closers: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  await Promise.all(closers.splice(0).map((close) => close()));
});

function demoCounter() {
  return new DailyLimits(
    new MemoryCollection<DailyUsageRow>(),
    { callSeconds: 0, calls: DEMO_CALLS_PER_DAY },
    () => NOW,
  );
}

function makeRegistry(env: ReturnType<typeof loadGatewayEnv>) {
  const scheduler = new ManualScheduler();
  const transports: FakeTransport[] = [];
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
    now: () => NOW,
  });
  return { registry, scheduler, transports };
}

interface SetupOptions {
  noDemoLine?: boolean;
  dailyLimits?: DailyLimits;
  demoLimits?: Pick<DailyLimits, 'admit' | 'refund'>;
  demoEnabled?: boolean;
  email?: string;
  uncounted?: readonly string[];
}

function setup(options: SetupOptions = {}) {
  const env = loadGatewayEnv(gatewayEnvFixture({ CALL_MAX_DURATION_S: '1800' }));
  const { registry, scheduler, transports } = makeRegistry(env);
  const counter = demoCounter();
  const app = buildApp({
    env,
    onError: () => undefined,
    userFor: () => 'user-1',
    calls: {
      registry,
      createRatePerMinute: 100,
      allowTestLine: false,
      resolveAgent: () => Promise.resolve(undefined),
      ...(options.email !== undefined && { profileFor: () => ({ email: options.email }) }),
      ...(options.dailyLimits && { dailyLimits: options.dailyLimits }),
      ...(!options.noDemoLine && {
        demoLine: {
          enabled: options.demoEnabled ?? true,
          limits: options.demoLimits ?? counter,
          ...(options.uncounted && { uncounted: options.uncounted }),
        },
      }),
    },
  });
  closers.push(() => app.close());
  const call = () =>
    app.inject({ method: 'POST', url: '/v1/calls', payload: { agent_id: DEMO_AGENT_ID } });
  const end = async (response: Awaited<ReturnType<typeof call>>) => {
    const callId = createCallResponseSchema.parse(response.json()).call_id;
    await app.inject({ method: 'POST', url: `/v1/calls/${callId}/end` });
  };
  return { app, registry, scheduler, transports, call, end, counter };
}

describe('the demo line over the API', () => {
  it('starts for any account with the test line off, and ends at the demo cap', async () => {
    const { call, scheduler, transports } = setup();
    const created = await call();
    expect(created.statusCode).toBe(201);
    createCallResponseSchema.parse(created.json());
    await flushMicrotasks();
    scheduler.advance((DEMO_CALL_MAX_S - 1) * 1000);
    await flushMicrotasks();
    expect(transports[0]?.endReasons).toEqual([]);
    scheduler.advance(1_000);
    await flushMicrotasks();
    expect(transports[0]?.endReasons).toEqual(['max_duration']);
  });

  it('refuses the fourth demo call of the day with the brief message and reset time', async () => {
    const { call, end } = setup();
    for (let i = 0; i < DEMO_CALLS_PER_DAY; i += 1) {
      const created = await call();
      expect(created.statusCode).toBe(201);
      await end(created);
    }
    const fourth = await call();
    expect(fourth.statusCode).toBe(429);
    expect(errorResponseSchema.parse(fourth.json()).error).toMatchObject({
      code: 'demo_limit_reached',
      message: "You've had today's 3 demo calls. Connect your own agent to keep talking.",
      resets_at: '2026-12-02T00:00:00.000Z',
    });
  });

  it('lets a store reviewer start a fourth demo (or guide) call; others are still refused', async () => {
    const reviewer = setup({ email: 'Review@Example.com', uncounted: ['review@example.com'] });
    for (let i = 0; i <= DEMO_CALLS_PER_DAY; i += 1) {
      const created = await reviewer.call();
      expect(created.statusCode).toBe(201);
      await reviewer.end(created);
    }
    const other = setup({ email: 'someone@example.com', uncounted: ['review@example.com'] });
    for (let i = 0; i < DEMO_CALLS_PER_DAY; i += 1) await other.end(await other.call());
    const fourth = await other.call();
    expect(fourth.statusCode).toBe(429);
    expect(errorResponseSchema.parse(fourth.json()).error.code).toBe('demo_limit_reached');
  });

  it('matches a reviewer email with spaces and capitals, and counts nothing for them', async () => {
    const reviewer = setup({ email: '  REVIEW@example.com ', uncounted: [' Review@Example.com'] });
    for (let i = 0; i <= DEMO_CALLS_PER_DAY; i += 1) {
      const created = await reviewer.call();
      expect(created.statusCode).toBe(201);
      await reviewer.end(created);
    }
    // The shared counter was never touched, so nothing leaks to other accounts.
    for (let i = 0; i < DEMO_CALLS_PER_DAY; i += 1) {
      expect((await reviewer.counter.admit('user-1')).admitted).toBe(true);
    }
  });

  it('counts a reviewer email like any other when no reviewer list is set', async () => {
    const { call, end } = setup({ email: 'review@example.com' });
    for (let i = 0; i < DEMO_CALLS_PER_DAY; i += 1) await end(await call());
    const fourth = await call();
    expect(fourth.statusCode).toBe(429);
    expect(errorResponseSchema.parse(fourth.json()).error.code).toBe('demo_limit_reached');
  });

  it('does not treat an account without an email as a reviewer', async () => {
    const { call, end } = setup({ uncounted: ['review@example.com'] });
    for (let i = 0; i < DEMO_CALLS_PER_DAY; i += 1) await end(await call());
    expect((await call()).statusCode).toBe(429);
  });

  it('refuses a demo call with 404 demo_unavailable when the line is off, counting nothing', async () => {
    const { call, counter } = setup({ demoEnabled: false });
    const refused = await call();
    expect(refused.statusCode).toBe(404);
    expect(errorResponseSchema.parse(refused.json()).error).toMatchObject({
      code: 'demo_unavailable',
      message: 'The demo line is not available right now. Connect your own agent to call it.',
    });
    expect((await counter.usage('user-1')).calls_used).toBe(0);
  });

  it('does not count a call refused because one is in progress', async () => {
    const { call, registry, counter } = setup();
    vi.spyOn(registry, 'hasCallInUse').mockReturnValue(true);
    expect((await call()).statusCode).toBe(409);
    expect((await counter.usage('user-1')).calls_used).toBe(0);
  });

  it('gives the count back, once, when create refuses after the count', async () => {
    const { call, registry, counter } = setup();
    Object.defineProperty(registry, 'activeCount', { get: () => 999 });
    expect((await call()).statusCode).toBe(503);
    expect((await counter.usage('user-1')).calls_used).toBe(0);
  });

  it('gives the count back when the daily allowance refuses the call', async () => {
    const dailyLimits = new DailyLimits(
      new MemoryCollection<DailyUsageRow>(),
      { callSeconds: 600, calls: 1 },
      () => NOW,
    );
    await dailyLimits.admit('user-1');
    const { call, counter } = setup({ dailyLimits });
    const refused = await call();
    expect(refused.statusCode).toBe(429);
    expect(errorResponseSchema.parse(refused.json()).error.code).toBe('daily_limit_reached');
    expect((await counter.usage('user-1')).calls_used).toBe(0);
  });

  it('starts anyway, uncounted and unrefunded, when the demo counter throws', async () => {
    const demoLimits = {
      admit: () => Promise.reject(new Error('disk')),
      refund: vi.fn(() => Promise.resolve()),
    };
    const { call } = setup({ demoLimits });
    expect((await call()).statusCode).toBe(201);
    expect(demoLimits.refund).not.toHaveBeenCalled();
  });

  it('is a 404 like any unknown agent when the server has no demo line', async () => {
    const { call } = setup({ noDemoLine: true });
    expect((await call()).statusCode).toBe(404);
  });
});

describe('an answered test ring', () => {
  async function answer(enabled = true) {
    const env = loadGatewayEnv(gatewayEnvFixture({ CALL_MAX_DURATION_S: '1800' }));
    const { registry, scheduler, transports } = makeRegistry(env);
    const counter = demoCounter();
    const app = Fastify();
    const start = registerCallRoutes(app, {
      registry,
      createRatePerMinute: 100,
      allowTestLine: false,
      userFor: () => 'user-1',
      demoLine: { enabled, limits: counter },
    });
    app.post('/ring-answer', async (request, reply) => {
      const created = await start(request, reply, DEMO_AGENT_ID, { openingTurn: TEST_RING_TURN });
      return created ?? reply;
    });
    closers.push(() => app.close());
    const response = await app.inject({ method: 'POST', url: '/ring-answer' });
    return { response, scheduler, transports, counter };
  }

  it('is not counted, and ends after the 15 s test cap', async () => {
    const { response, scheduler, transports, counter } = await answer();
    expect(response.statusCode).toBe(201);
    expect((await counter.usage('user-1')).calls_used).toBe(0);
    await flushMicrotasks();
    scheduler.advance((TEST_RING_CALL_MAX_S - 1) * 1000);
    await flushMicrotasks();
    expect(transports[0]?.endReasons).toEqual([]);
    scheduler.advance(1_000);
    await flushMicrotasks();
    expect(transports[0]?.endReasons).toEqual(['max_duration']);
  });

  it('still starts when the demo line is off, and leaves the demo counter alone', async () => {
    const { response, counter } = await answer(false);
    expect(response.statusCode).toBe(201);
    expect((await counter.usage('user-1')).calls_used).toBe(0);
  });
});
