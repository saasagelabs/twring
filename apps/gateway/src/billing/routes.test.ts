import { errorResponseSchema } from '@twring/contracts';
import Fastify from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';

import { MemoryCollection } from '../store/collection';

import { BillingAccounts, type BillingAccount, type Claim } from './accounts';
import { MinuteMeter, type UsageRow } from './meter';
import { registerBillingRoutes } from './routes';
import { BillingService } from './service';

const closers: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  await Promise.all(closers.splice(0).map((close) => close()));
});

function app() {
  const now = () => new Date('2027-02-02T10:00:00Z');
  const accounts = new BillingAccounts(
    new MemoryCollection<BillingAccount>(),
    new MemoryCollection<Claim>(),
    now,
  );
  const billing = new BillingService({
    mode: 'on',
    startAt: new Date('2027-02-01T00:00:00Z'),
    meter: new MinuteMeter(new MemoryCollection<UsageRow>(), accounts, now, {
      complimentary: () => false,
    }),
    accounts,
    hashKey: 'k'.repeat(32),
    now,
    logger: { warn: () => undefined },
  });
  const server = Fastify();
  registerBillingRoutes(server, {
    billing,
    userFor: (request) => String(request.headers['x-user']),
    profileFor: (request) => ({ email: String(request.headers['x-email']) }),
    writeRatePerMinute: 100,
  });
  closers.push(() => server.close());
  return server;
}

const post = (server: ReturnType<typeof app>, user: string, email: string, body: unknown) =>
  server.inject({
    method: 'POST',
    url: '/v1/me/trial',
    headers: { 'x-user': user, 'x-email': email },
    payload: body as object,
  });

describe('POST /v1/me/trial', () => {
  it('starts a trial, then refuses a second one with trial_unavailable', async () => {
    const server = app();
    const first = await post(server, 'u1', 'alice@gmail.com', { device_id: 'android-0001' });
    expect(first.statusCode).toBe(200);
    expect(first.json()).toEqual({ ends_at: '2027-02-09T10:00:00.000Z' });
    const again = await post(server, 'u2', 'alice+2@gmail.com', { device_id: 'android-0002' });
    expect(again.statusCode).toBe(409);
    const { error } = errorResponseSchema.parse(again.json());
    expect(error.code).toBe('trial_unavailable');
    expect(error.message).toContain('already had a Twring trial');
  });

  it('a second account on a phone reads the phone message, never a false 15 free minutes', async () => {
    const server = app();
    await post(server, 'u1', 'alice@gmail.com', { device_id: 'android-0001' });
    const res = await post(server, 'u2', 'bob@example.com', { device_id: 'android-0001' });
    expect(res.statusCode).toBe(409);
    const { error } = errorResponseSchema.parse(res.json());
    expect(error.code).toBe('trial_unavailable');
    expect(error.message).toContain('This phone already has a free Twring account');
    expect(error.message).not.toContain('15 voice minutes');
  });

  it('someone already on a trial is told so over HTTP, never the Free line (S3)', async () => {
    const server = app();
    await post(server, 'u1', 'alice@gmail.com', { device_id: 'android-0001' });
    const res = await post(server, 'u1', 'alice@gmail.com', { device_id: 'android-0001' });
    expect(res.statusCode).toBe(409);
    const { error } = errorResponseSchema.parse(res.json());
    expect(error.code).toBe('trial_unavailable');
    expect(error.message).toBe("You're already on your Twring trial.");
  });

  it('rejects a bad device id with 400', async () => {
    const res = await post(app(), 'u1', 'a@x.com', { device_id: 'x' });
    expect(res.statusCode).toBe(400);
  });
});

describe('POST /v1/me/device', () => {
  const claim = (server: ReturnType<typeof app>, user: string, body: unknown) =>
    server.inject({
      method: 'POST',
      url: '/v1/me/device',
      headers: { 'x-user': user, 'x-email': `${user}@x.com` },
      payload: body as object,
    });
  const DEVICE = `android-${'a'.repeat(32)}`;

  it('claims the phone without push: a second account there gets no trial', async () => {
    const server = app();
    expect((await claim(server, 'u1', { device_id: DEVICE })).statusCode).toBe(204);
    expect((await claim(server, 'u2', { device_id: DEVICE })).statusCode).toBe(204);
    const res = await post(server, 'u2', 'u2@x.com', { device_id: DEVICE });
    expect(res.statusCode).toBe(409);
    expect(errorResponseSchema.parse(res.json()).error.code).toBe('trial_unavailable');
  });

  it('rejects a bad device id with 400', async () => {
    expect((await claim(app(), 'u1', { device_id: 'x' })).statusCode).toBe(400);
    expect((await claim(app(), 'u1', { device_id: DEVICE, extra: 1 })).statusCode).toBe(400);
  });
});

describe('POST /v1/me/plan/refresh', () => {
  function stubApp(refreshPlan: () => Promise<boolean>) {
    const server = Fastify();
    registerBillingRoutes(server, {
      billing: {
        startTrial: () => Promise.reject(new Error('unused')),
        registerDevice: () => Promise.reject(new Error('unused')),
        refreshPlan,
      },
      userFor: (request) => String(request.headers['x-user']),
      writeRatePerMinute: 100,
    });
    closers.push(() => server.close());
    return server;
  }
  const refresh = (server: ReturnType<typeof stubApp>, user: string) =>
    server.inject({ method: 'POST', url: '/v1/me/plan/refresh', headers: { 'x-user': user } });

  it('a failed RevenueCat read answers 503 service_unavailable with a readable message', async () => {
    const server = stubApp(() => Promise.reject(new Error('revenuecat_unavailable')));
    const res = await refresh(server, 'alice');
    expect(res.statusCode).toBe(503);
    const body = errorResponseSchema.parse(res.json());
    expect(body.error.code).toBe('service_unavailable');
  });

  it('the rate limit is per person: one person hitting it does not block another', async () => {
    const server = stubApp(() => Promise.resolve(true));
    for (let i = 0; i < 6; i += 1) expect((await refresh(server, 'alice')).statusCode).toBe(200);
    expect((await refresh(server, 'alice')).statusCode).toBe(429);
    const bob = await refresh(server, 'bob');
    expect(bob.statusCode).toBe(200);
    expect(bob.json()).toEqual({ refreshed: true });
  });
});
