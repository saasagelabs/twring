import { DEMO_CALLS_PER_DAY, meUsageResponseSchema } from '@twring/contracts';
import Fastify from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';

import { BillingAccounts, type BillingAccount, type Claim } from '../billing/accounts';
import { MinuteMeter, type UsageRow } from '../billing/meter';
import { BillingService, type BillingMode } from '../billing/service';
import { DailyLimits, type DailyUsageRow } from '../calls/daily-limits';
import { MemoryCollection } from '../store/collection';

import { registerUsageRoutes, type UsageRoutesOptions } from './usage-routes';

const NOW = new Date('2026-12-01T12:00:00Z');
const closers: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  await Promise.all(closers.splice(0).map((close) => close()));
});

function limits(calls: number) {
  return new DailyLimits(
    new MemoryCollection<DailyUsageRow>(),
    { callSeconds: 0, calls },
    () => NOW,
  );
}

async function usage(options: Partial<UsageRoutesOptions> = {}) {
  const app = Fastify();
  registerUsageRoutes(app, { dailyLimits: limits(0), userFor: () => 'user-1', ...options });
  closers.push(() => app.close());
  const response = await app.inject({ method: 'GET', url: '/v1/me/usage' });
  return meUsageResponseSchema.parse(response.json());
}

describe('GET /v1/me/usage demo block', () => {
  it('leaves the demo block out when the server has no demo line', async () => {
    expect((await usage()).demo).toBeUndefined();
  });

  it('reports the demo calls used and allowed, with the next UTC midnight', async () => {
    const demo = limits(DEMO_CALLS_PER_DAY);
    await demo.admit('user-1');
    await demo.admit('user-1');
    const body = await usage({ demoLine: { enabled: true, limits: demo } });
    expect(body.demo).toEqual({
      enabled: true,
      calls_used: 2,
      calls_allowed: DEMO_CALLS_PER_DAY,
      resets_at: '2026-12-02T00:00:00.000Z',
    });
  });

  it('mirrors the switch when the demo line is off', async () => {
    const body = await usage({ demoLine: { enabled: false, limits: limits(DEMO_CALLS_PER_DAY) } });
    expect(body.demo).toMatchObject({ enabled: false, calls_used: 0 });
  });

  it('returns the normal usage without a demo block when the demo counter throws', async () => {
    const broken = { usage: () => Promise.reject(new Error('disk')) };
    const body = await usage({ demoLine: { enabled: true, limits: broken } });
    expect(body.demo).toBeUndefined();
    expect(body.calls_used).toBe(0);
  });
});

function billingService(mode: BillingMode) {
  const clock = () => NOW;
  const accounts = new BillingAccounts(
    new MemoryCollection<BillingAccount>(),
    new MemoryCollection<Claim>(),
    clock,
  );
  const meter = new MinuteMeter(new MemoryCollection<UsageRow>(), accounts, clock, {
    complimentary: () => false,
  });
  return new BillingService({
    mode,
    startAt: new Date('2027-01-11T00:00:00Z'),
    previewUsers: new Set(['reviewer']),
    meter,
    accounts,
    hashKey: 'k'.repeat(32),
    now: clock,
    logger: { warn: () => undefined },
  });
}

describe('GET /v1/me/usage plan block', () => {
  it('adds the plan block when billing is not off, and leaves the daily fields as they were', async () => {
    const dailyLimits = new DailyLimits(
      new MemoryCollection<DailyUsageRow>(),
      { callSeconds: 3600, calls: 0 },
      () => NOW,
    );
    const body = await usage({ dailyLimits, billing: billingService('shadow') });
    expect(body.plan).toMatchObject({
      billing: 'shadow',
      id: 'free',
      period_seconds_allowed: 900,
      period_seconds_used: 0,
      period_resets_at: '2027-01-01T00:00:00.000Z',
      day_seconds_allowed: null,
      seconds_left: 900,
      paywall: true,
      offering: 'default',
      can_buy_topup: false,
      trial_available: false,
    });
    expect(body.call_seconds_allowed).toBe(3600);
  });

  it('reads billing on for a store review login while everyone else reads shadow', async () => {
    const service = billingService('shadow');
    const app = Fastify();
    registerUsageRoutes(app, {
      dailyLimits: limits(0),
      userFor: (request) => String(request.headers['x-user']),
      billing: service,
    });
    closers.push(() => app.close());
    const read = async (user: string) =>
      meUsageResponseSchema.parse(
        (
          await app.inject({ method: 'GET', url: '/v1/me/usage', headers: { 'x-user': user } })
        ).json(),
      );
    expect((await read('reviewer')).plan?.billing).toBe('on');
    expect((await read('someone')).plan?.billing).toBe('shadow');
  });

  it('reports used seconds after a debit', async () => {
    const service = billingService('shadow');
    await service.debit('user-1', 125.6, 'call');
    const body = await usage({ billing: service });
    expect(body.plan).toMatchObject({ period_seconds_used: 125, seconds_left: 774 });
  });

  it('offers the trial to a new account while enforcing, and no longer once it started', async () => {
    const clock = () => NOW;
    const accounts = new BillingAccounts(
      new MemoryCollection<BillingAccount>(),
      new MemoryCollection<Claim>(),
      clock,
    );
    const service = new BillingService({
      mode: 'on',
      startAt: new Date('2026-11-01T00:00:00Z'),
      meter: new MinuteMeter(new MemoryCollection<UsageRow>(), accounts, clock, {
        complimentary: () => false,
      }),
      accounts,
      hashKey: 'k'.repeat(32),
      now: clock,
      logger: { warn: () => undefined },
    });
    const profileFor = () => ({ email: 'new@example.com' });
    expect((await usage({ billing: service, profileFor })).plan?.trial_available).toBe(true);
    await service.startTrial('user-1', 'new@example.com', 'android-device-0001');
    const after = await usage({ billing: service, profileFor });
    expect(after.plan).toMatchObject({ id: 'trial', trial_available: false });
    // Shadow never offers one (the shadow test above reads false).
  });

  it('no plan block when billing is off (production today)', async () => {
    expect((await usage()).plan).toBeUndefined();
  });

  it('leaves the plan block out when billing cannot be read', async () => {
    const broken = {
      enforcing: () => false,
      standing: () => Promise.reject(new Error('disk')),
      account: () => Promise.reject(new Error('disk')),
      trialAvailable: () => Promise.reject(new Error('disk')),
    };
    const body = await usage({ billing: broken });
    expect(body.plan).toBeUndefined();
    expect(body.calls_used).toBe(0);
  });
});
