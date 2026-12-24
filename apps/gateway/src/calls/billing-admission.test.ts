import { loadGatewayEnv } from '@twring/config/gateway';
import {
  createCallResponseSchema,
  DEMO_AGENT_ID,
  DEMO_CALLS_PER_DAY,
  errorResponseSchema,
} from '@twring/contracts';
import { FakeAgentAdapter } from '@twring/agent-adapter';
import { gatewayEnvFixture } from '@twring/test-fixtures';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { buildApp } from '../app';
import { BillingAccounts, type BillingAccount, type Claim } from '../billing/accounts';
import { MinuteMeter, type UsageRow } from '../billing/meter';
import { BillingService, type BillingMode } from '../billing/service';
import type { RoomService } from '../livekit/rooms';
import { MemoryCollection } from '../store/collection';
import { FakeSttProvider, FakeTtsProvider } from '../voice/testing';

import { DailyLimits, utcDay, type DailyUsageRow } from './daily-limits';
import { demoLineCall } from './demo-line';
import { CallRegistry } from './registry';
import { OPENING_AUDIO_WAIT_MS } from './runtime';
import { FakeTransport, ManualScheduler, flushMicrotasks, recordingLogger } from './testing';

const rooms: RoomService = {
  deleteRoom: () => Promise.resolve(),
  removeParticipant: () => Promise.resolve(),
  ping: () => Promise.resolve(),
};

const START = Date.parse('2027-02-10T12:00:00Z');
const NEW_APP = { 'x-app-version': '0.1.0 (999) android' };

const apps: ReturnType<typeof buildApp>[] = [];
afterEach(async () => {
  await Promise.all(apps.splice(0).map((app) => app.close()));
});

function setup(options: { mode?: BillingMode | 'absent' } = {}) {
  const env = loadGatewayEnv(gatewayEnvFixture({ CALL_MAX_DURATION_S: '1800' }));
  const scheduler = new ManualScheduler();
  const now = () => new Date(START + scheduler.now());
  const daily = new DailyLimits(
    new MemoryCollection<DailyUsageRow>(),
    { callSeconds: 3600, calls: 50 },
    now,
  );
  const usageRows = new MemoryCollection<UsageRow>();
  const accounts = new BillingAccounts(
    new MemoryCollection<BillingAccount>(),
    new MemoryCollection<Claim>(),
    now,
  );
  const meter = new MinuteMeter(usageRows, accounts, now, { complimentary: () => false });
  const mode = options.mode ?? 'on';
  const billing =
    mode === 'absent'
      ? undefined
      : new BillingService({
          mode,
          startAt: new Date('2027-02-01T00:00:00Z'),
          meter,
          accounts,
          hashKey: 'k'.repeat(32),
          now,
          logger: { warn: () => undefined },
        });
  const admitSpy = billing && vi.spyOn(billing, 'admitCall');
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
    now,
    onCallFinished: ({ ownerId, startedAt, durationS }) =>
      daily.addCallSeconds(ownerId, utcDay(startedAt), durationS),
  });
  // A plain call gets an agent that answers its opening turn, so voice minutes start (ADR-057).
  const create = registry.create.bind(registry);
  vi.spyOn(registry, 'create').mockImplementation((agent, ...rest) => {
    if (agent !== undefined) return create(agent, ...rest);
    const answering = {
      ...demoLineCall('dev-user'),
      createAgent: () =>
        Promise.resolve(new FakeAgentAdapter({ publicDemo: true, sleep: () => Promise.resolve() })),
    };
    delete answering.maxDurationS;
    return create(answering, ...rest);
  });
  const app = buildApp({
    env,
    onError: () => undefined,
    userFor: () => 'dev-user',
    calls: {
      registry,
      createRatePerMinute: 100,
      dailyLimits: daily,
      demoLine: {
        enabled: true,
        limits: new DailyLimits(
          new MemoryCollection<DailyUsageRow>(),
          { callSeconds: 0, calls: DEMO_CALLS_PER_DAY },
          now,
        ),
      },
      ...(billing !== undefined && { billing }),
      planErrorMins: { android: 900 },
    },
  });
  apps.push(app);
  const createCall = (headers: Record<string, string> = {}, payload: object = {}) =>
    app.inject({ method: 'POST', url: '/v1/calls', payload, headers });
  const useUp = async (seconds: number) => {
    await meter.debit('dev-user', seconds, 'call');
  };
  /** Lets the opening turn go out and the agent answer. */
  const answer = async () => {
    await flushMicrotasks();
    scheduler.advance(OPENING_AUDIO_WAIT_MS);
    await flushMicrotasks();
  };
  const secondsLeft = async () => (await meter.standing('dev-user')).secondsLeft;
  return {
    app,
    daily,
    scheduler,
    transports,
    registry,
    createCall,
    useUp,
    secondsLeft,
    admitSpy,
    usageRows,
    answer,
  };
}

describe('voice minutes at call admission', () => {
  it('refuses a new call when the minutes are used up, with the period end, as minutes_used_up for new apps', async () => {
    const { createCall, useUp, daily } = setup();
    await useUp(900);
    const res = await createCall(NEW_APP);
    expect(res.statusCode).toBe(429);
    const { error } = errorResponseSchema.parse(res.json());
    expect(error).toMatchObject({ code: 'minutes_used_up', resets_at: '2027-03-01T00:00:00.000Z' });
    expect(error.message).toBe(
      "You've used this month's voice minutes. They come back on 1 March, or choose a plan in Settings.",
    );
    // The daily count admitted for this call is given back.
    expect((await daily.usage('dev-user')).calls_used).toBe(0);
  });

  it('old apps get daily_limit_reached with the same message', async () => {
    const { createCall, useUp } = setup();
    await useUp(900);
    const res = await createCall();
    expect(res.statusCode).toBe(429);
    const { error } = errorResponseSchema.parse(res.json());
    expect(error.code).toBe('daily_limit_reached');
    expect(error.message).toMatch(/voice minutes/);
  });

  it('caps the call at the minutes left, ends it as minutes_used_up, and debits it at its end', async () => {
    const { createCall, useUp, scheduler, transports, registry, secondsLeft, answer } = setup();
    await useUp(840);
    const res = await createCall(NEW_APP);
    expect(res.statusCode).toBe(201);
    await answer();
    scheduler.advance(59_000);
    await flushMicrotasks();
    expect(transports[0]?.endReasons).toEqual([]);
    scheduler.advance(1_000);
    await flushMicrotasks();
    expect(transports[0]?.endReasons).toEqual(['minutes_used_up']);
    await registry.shutdown();
    await new Promise((resolve) => setImmediate(resolve));
    expect(await secondsLeft()).toBe(0);
  });

  it('an old app hears the daily_limit ending when its minutes run out mid-call', async () => {
    const { createCall, useUp, scheduler, transports, answer } = setup();
    await useUp(840);
    expect((await createCall()).statusCode).toBe(201);
    await answer();
    scheduler.advance(60_000);
    await flushMicrotasks();
    expect(transports[0]?.endReasons).toEqual(['daily_limit']);
  });

  it('the demo line is never refused or debited for minutes', async () => {
    const { createCall, useUp, admitSpy, app, usageRows } = setup();
    await useUp(900);
    const before = await usageRows.read();
    const res = await createCall(NEW_APP, { agent_id: DEMO_AGENT_ID });
    expect(res.statusCode).toBe(201);
    expect(admitSpy).not.toHaveBeenCalled();
    const callId = createCallResponseSchema.parse(res.json()).call_id;
    await app.inject({ method: 'POST', url: `/v1/calls/${callId}/end` });
    await new Promise((resolve) => setImmediate(resolve));
    expect(await usageRows.read()).toEqual(before);
  });

  it('shadow: admits, never cuts, but debits the call', async () => {
    const { createCall, useUp, scheduler, transports, registry, admitSpy, secondsLeft, answer } =
      setup({ mode: 'shadow' });
    await useUp(840);
    expect((await createCall(NEW_APP)).statusCode).toBe(201);
    expect(admitSpy).not.toHaveBeenCalled();
    await answer();
    scheduler.advance(120_000);
    await flushMicrotasks();
    expect(transports[0]?.endReasons).toEqual([]);
    await registry.shutdown();
    await new Promise((resolve) => setImmediate(resolve));
    expect(await secondsLeft()).toBe(0);
  });

  it('with billing absent (BILLING_MODE off) the route behaves exactly as before', async () => {
    const { createCall, daily, scheduler, transports } = setup({ mode: 'absent' });
    for (let i = 0; i < 50; i += 1) await daily.admit('dev-user');
    const refused = await createCall(NEW_APP);
    expect(refused.statusCode).toBe(429);
    const { error } = errorResponseSchema.parse(refused.json());
    expect(error).toMatchObject({
      code: 'daily_limit_reached',
      message: "You've used today's calling time. It resets at midnight UTC.",
      resets_at: '2027-02-11T00:00:00.000Z',
    });
    expect(transports).toEqual([]);
    expect(scheduler.now()).toBe(0);
  });
});

describe('voice minutes when calling again after a dropped call', () => {
  it('the dropped call is ended and debited before the new call reads the minutes', async () => {
    const { createCall, useUp, scheduler, transports, usageRows, answer } = setup();
    await useUp(860);
    expect((await createCall(NEW_APP)).statusCode).toBe(201);
    await answer();
    scheduler.advance(39_500);
    await flushMicrotasks();
    // The phone dropped: the call waits in its rejoin grace with nobody in it.
    transports[0]!.emit({ type: 'caller_left' });
    await flushMicrotasks();
    const update = usageRows.update.bind(usageRows);
    vi.spyOn(usageRows, 'update').mockImplementation(async (fn) => {
      await new Promise((resolve) => setTimeout(resolve, 50));
      return update(fn);
    });
    const res = await createCall(NEW_APP);
    expect(res.statusCode).toBe(429);
    expect(errorResponseSchema.parse(res.json()).error.code).toBe('minutes_used_up');
  });

  it('a call someone is on is never ended by calling again', async () => {
    const { createCall, registry, answer } = setup();
    expect((await createCall(NEW_APP)).statusCode).toBe(201);
    await answer();
    expect((await createCall(NEW_APP)).statusCode).toBe(409);
    expect(registry.hasCallInUse('dev-user')).toBe(true);
  });
});

describe('voice minutes on a graceful shutdown (verifier)', () => {
  it('a call ended by a restart has its minutes debited before shutdown resolves', async () => {
    const { createCall, useUp, scheduler, registry, secondsLeft, usageRows, answer } = setup();
    await useUp(840);
    expect((await createCall(NEW_APP)).statusCode).toBe(201);
    await answer();
    scheduler.advance(30_000);
    await flushMicrotasks();
    // A real file write takes a moment; the process exits right after shutdown resolves.
    const update = usageRows.update.bind(usageRows);
    vi.spyOn(usageRows, 'update').mockImplementation(async (fn) => {
      await new Promise((resolve) => setTimeout(resolve, 50));
      return update(fn);
    });
    await registry.shutdown();
    expect(await secondsLeft()).toBe(30);
  });
});
