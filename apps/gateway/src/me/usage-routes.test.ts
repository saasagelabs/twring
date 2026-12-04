import { DEMO_CALLS_PER_DAY, meUsageResponseSchema } from '@twring/contracts';
import Fastify from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';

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
