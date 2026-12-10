import { afterEach, describe, expect, it } from 'vitest';

import { startConnectorGateway, type ConnectorGateway } from '../connectors/harness';
import { MemoryCollection } from '../store/collection';

import { BillingAccounts, type BillingAccount, type Claim } from './accounts';
import { MinuteMeter, type UsageRow } from './meter';
import type { RevenueCatWebhookOptions } from './revenuecat-webhook';
import { BillingService, type BillingMode } from './service';

/** Paid plans wired into the gateway (Task 2.1): the phone claim rides on the ring registration. */

const gateways: ConnectorGateway[] = [];
afterEach(async () => {
  await Promise.all(gateways.splice(0).map((g) => g.close()));
});

function billing(mode: BillingMode) {
  const now = () => new Date('2027-02-02T10:00:00Z');
  const accounts = new BillingAccounts(
    new MemoryCollection<BillingAccount>(),
    new MemoryCollection<Claim>(),
    now,
  );
  return new BillingService({
    mode,
    startAt: new Date('2027-02-01T00:00:00Z'),
    meter: new MinuteMeter(new MemoryCollection<UsageRow>(), accounts, now, {
      complimentary: () => false,
    }),
    accounts,
    hashKey: 'k'.repeat(32),
    now,
    logger: { warn: () => undefined },
  });
}

async function gateway(service?: BillingService, webhook?: RevenueCatWebhookOptions) {
  const g = await startConnectorGateway({
    ring: { push: false },
    ...(service !== undefined && { billing: service }),
    ...(webhook !== undefined && { revenueCatWebhook: webhook }),
  });
  gateways.push(g);
  return g;
}

const register = (g: ConnectorGateway, user: string, id: string) =>
  g.send('PUT', `/v1/me/devices/${id}`, {
    user,
    body: { fcm_token: `fcm-token-${user}aaaaaaaaaaaa`, platform: 'android', app_variant: 'beta' },
  });

async function settle(check: () => Promise<boolean>): Promise<void> {
  const until = Date.now() + 2_000;
  while (!(await check())) {
    if (Date.now() > until) throw new Error('condition not met in time');
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

describe('billing wiring', () => {
  it('a phone registration claims its free minutes; a second account there is blocked', async () => {
    const service = billing('on');
    const g = await gateway(service);
    expect((await register(g, 'alice', 'android-device-0001')).statusCode).toBe(204);
    await settle(async () => (await service.account('alice')) !== undefined);
    expect((await register(g, 'bob', 'android-device-0001')).statusCode).toBe(204);
    await settle(async () => (await service.account('bob'))?.free_blocked === true);
    expect((await service.standing('alice')).secondsLeft).toBe(900);
    expect((await service.standing('bob')).secondsLeft).toBe(0);
  });

  it('billing off (production today): no trial route', async () => {
    const g = await gateway();
    expect((await register(g, 'alice', 'android-device-0001')).statusCode).toBe(204);
    const trial = await g.send('POST', '/v1/me/trial', {
      user: 'alice',
      body: { device_id: 'android-device-0001' },
    });
    expect(trial.statusCode).toBe(404);
  });

  it('mounts POST /v1/me/trial while billing is not off', async () => {
    const g = await gateway(billing('on'));
    const res = await g.send('POST', '/v1/me/trial', {
      user: 'alice',
      body: { device_id: 'android-device-0001' },
    });
    expect(res.statusCode).toBe(200);
    const shadow = await gateway(billing('shadow'));
    const refused = await shadow.send('POST', '/v1/me/trial', {
      user: 'alice',
      body: { device_id: 'android-device-0001' },
    });
    expect(refused.statusCode).toBe(409);
  });

  it('RevenueCat webhook: absent without its value, public to sign-in but checked by its own', async () => {
    const without = await gateway(billing('on'));
    const body = { api_version: '1.0', event: { id: 'e1', type: 'TEST', app_user_id: 'x' } };
    expect((await without.send('POST', '/v1/billing/revenuecat', { body })).statusCode).toBe(404);
    const auth = 'Bearer ' + 'w'.repeat(40);
    const apply = () => Promise.resolve('ignored' as const);
    const g = await gateway(billing('on'), {
      authorization: auth,
      sync: { apply },
      events: new MemoryCollection(),
      acceptSandbox: () => false,
    });
    const wrong = { authorization: 'Bearer nope' };
    expect(
      (await g.send('POST', '/v1/billing/revenuecat', { body, headers: wrong })).statusCode,
    ).toBe(401);
    const ok = { authorization: auth };
    expect((await g.send('POST', '/v1/billing/revenuecat', { body, headers: ok })).statusCode).toBe(
      200,
    );
  });

  it('POST /v1/me/plan/refresh answers refreshed: false without RevenueCat, then rate limits', async () => {
    const g = await gateway(billing('on'));
    const refresh = () => g.send('POST', '/v1/me/plan/refresh', { user: 'alice' });
    const first = await refresh();
    expect(first.statusCode).toBe(200);
    expect(first.json()).toEqual({ refreshed: false });
    for (let i = 0; i < 5; i += 1) await refresh();
    expect((await refresh()).statusCode).toBe(429);
  });
});
