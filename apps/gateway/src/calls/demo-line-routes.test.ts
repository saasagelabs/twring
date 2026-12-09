import { TEST_RING_TURN } from '@twring/agent-adapter';
import { loadGatewayEnv } from '@twring/config/gateway';
import {
  createCallResponseSchema,
  DEMO_AGENT_ID,
  DEMO_CALL_MAX_S,
  DEMO_CALLS_PER_DAY,
  DEMO_CALLS_PER_MONTH,
  errorResponseSchema,
  TEST_RING_CALL_MAX_S,
} from '@twring/contracts';
import { gatewayEnvFixture } from '@twring/test-fixtures';
import Fastify from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { buildApp } from '../app';
import { DemoMonth, type DemoMonthRow } from '../billing/demo-month';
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
  /** A billing service in this mode; absent = BILLING_MODE off (production today). */
  billing?: 'shadow' | 'on';
  month?: Pick<DemoMonth, 'admit' | 'refund'>;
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
      ...(options.billing !== undefined && {
        billing: {
          enforcing: () => options.billing === 'on',
          admitCall: () => Promise.resolve({ admitted: true as const }),
          debit: () => Promise.resolve(),
        },
      }),
      ...(!options.noDemoLine && {
        demoLine: {
          enabled: options.demoEnabled ?? true,
          limits: options.demoLimits ?? counter,
          ...(options.uncounted && { uncounted: options.uncounted }),
          ...(options.month && { month: options.month }),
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

describe('the demo line month (paid plans)', () => {
  // Daily count high enough that only the monthly one can refuse.
  const roomyDaily = () =>
    new DailyLimits(
      new MemoryCollection<DailyUsageRow>(),
      { callSeconds: 0, calls: 50 },
      () => NOW,
    );
  const monthCounter = () => new DemoMonth(new MemoryCollection<DemoMonthRow>(), () => NOW);

  it('with billing enforcing, the monthly demo count refuses with demo_limit_reached and a month message; store review logins stay uncounted', async () => {
    const daily = roomyDaily();
    const month = monthCounter();
    const { call, end } = setup({ billing: 'on', demoLimits: daily, month });
    for (let i = 0; i < DEMO_CALLS_PER_MONTH; i += 1) {
      const created = await call();
      expect(created.statusCode).toBe(201);
      await end(created);
    }
    const eleventh = await call();
    expect(eleventh.statusCode).toBe(429);
    expect(errorResponseSchema.parse(eleventh.json()).error).toMatchObject({
      code: 'demo_limit_reached',
      message: "You've had this month's 10 demo calls. Connect your own agent to keep talking.",
      resets_at: '2027-01-01T00:00:00.000Z',
    });
    // The refused call gave its daily count back.
    expect((await daily.usage('user-1')).calls_used).toBe(DEMO_CALLS_PER_MONTH);

    const reviewerMonth = monthCounter();
    const reviewer = setup({
      billing: 'on',
      demoLimits: roomyDaily(),
      month: reviewerMonth,
      email: 'review@example.com',
      uncounted: ['review@example.com'],
    });
    for (let i = 0; i <= DEMO_CALLS_PER_MONTH; i += 1) {
      const created = await reviewer.call();
      expect(created.statusCode).toBe(201);
      await reviewer.end(created);
    }
    for (let i = 0; i < DEMO_CALLS_PER_MONTH; i += 1) {
      expect((await reviewerMonth.admit('user-1')).admitted).toBe(true);
    }
  });

  it('with billing off or shadow, only the daily count applies (production today)', async () => {
    // Off: the month counter is never touched, and the 4th call of the day is the daily refusal.
    const offMonth = { admit: vi.fn(), refund: vi.fn() };
    const off = setup({ month: offMonth });
    for (let i = 0; i < DEMO_CALLS_PER_DAY; i += 1) await off.end(await off.call());
    const fourth = await off.call();
    expect(fourth.statusCode).toBe(429);
    expect(errorResponseSchema.parse(fourth.json()).error.message).toContain("today's 3");
    expect(offMonth.admit).not.toHaveBeenCalled();

    // Shadow: counted (so the shadow report sees it) but never refused.
    const month = monthCounter();
    const shadow = setup({ billing: 'shadow', demoLimits: roomyDaily(), month });
    for (let i = 0; i <= DEMO_CALLS_PER_MONTH + 1; i += 1) {
      const created = await shadow.call();
      expect(created.statusCode).toBe(201);
      await shadow.end(created);
    }
    expect((await month.admit('user-1')).admitted).toBe(false);
  });

  it('gives the month count back when the call is refused after counting', async () => {
    const month = monthCounter();
    const { call, registry } = setup({ billing: 'on', demoLimits: roomyDaily(), month });
    Object.defineProperty(registry, 'activeCount', { get: () => 999 });
    expect((await call()).statusCode).toBe(503);
    for (let i = 0; i < DEMO_CALLS_PER_MONTH; i += 1) {
      expect((await month.admit('user-1')).admitted).toBe(true);
    }
  });

  it('starts anyway when the month counter throws, keeping the daily count', async () => {
    const daily = roomyDaily();
    const month = { admit: () => Promise.reject(new Error('disk')), refund: vi.fn() };
    const { call } = setup({ billing: 'on', demoLimits: daily, month });
    expect((await call()).statusCode).toBe(201);
    expect(month.refund).not.toHaveBeenCalled();
    expect((await daily.usage('user-1')).calls_used).toBe(1);
  });

  it('a broken daily counter still leaves the month count in force (on refuses, shadow admits)', async () => {
    const brokenDaily = {
      admit: () => Promise.reject(new Error('disk')),
      refund: vi.fn(() => Promise.resolve()),
    };
    const fullMonth = async () => {
      const m = monthCounter();
      for (let i = 0; i < DEMO_CALLS_PER_MONTH; i += 1) await m.admit('user-1');
      return m;
    };
    const on = setup({ billing: 'on', demoLimits: brokenDaily, month: await fullMonth() });
    const refused = await on.call();
    expect(refused.statusCode).toBe(429);
    expect(errorResponseSchema.parse(refused.json()).error.message).toContain("this month's 10");
    expect(brokenDaily.refund).not.toHaveBeenCalled();

    const shadow = setup({ billing: 'shadow', demoLimits: brokenDaily, month: await fullMonth() });
    expect((await shadow.call()).statusCode).toBe(201);
  });

  it('a call that fails after both counts gives each back exactly once', async () => {
    const daily = roomyDaily();
    const month = monthCounter();
    const refund = vi.spyOn(month, 'refund');
    const { call, registry } = setup({ billing: 'on', demoLimits: daily, month });
    Object.defineProperty(registry, 'activeCount', { get: () => 999 });
    expect((await call()).statusCode).toBe(503);
    expect(refund).toHaveBeenCalledTimes(1);
    expect((await daily.usage('user-1')).calls_used).toBe(0);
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
