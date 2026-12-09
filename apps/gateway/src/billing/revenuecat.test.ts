import Fastify from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';

import {
  fakeRest,
  memoryAccounts,
  REVIEWER,
  subscribed,
  USER,
} from '../../test/fixtures/revenuecat';
import { MemoryCollection } from '../store/collection';

import { RevenueCatSync } from './revenuecat';
import { registerRevenueCatWebhook, type RevenueCatEventRow } from './revenuecat-webhook';

const AUTH = 'Bearer ' + 'w'.repeat(40);
const okAuth = { authorization: AUTH };
const NOW = new Date('2027-02-10T00:00:00Z');

const closers: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  await Promise.all(closers.splice(0).map((close) => close()));
});

async function setup(opts: { acceptSandbox?: boolean } = {}) {
  const now = () => NOW;
  const accounts = memoryAccounts(now);
  await accounts.ensure(USER);
  await accounts.ensure(REVIEWER);
  const rest = fakeRest();
  const logs: { level: string; fields: object }[] = [];
  const acceptSandbox = (id: string) => opts.acceptSandbox === true || id === REVIEWER;
  const sync = new RevenueCatSync({
    accounts,
    fetchSubscriber: (id) => rest.fetch(id),
    acceptSandbox,
    now,
    logger: {
      info: (fields) => logs.push({ level: 'info', fields }),
      warn: (fields) => logs.push({ level: 'warn', fields }),
    },
  });
  const events = new MemoryCollection<RevenueCatEventRow>();
  const server = Fastify();
  registerRevenueCatWebhook(server, { authorization: AUTH, sync, events, acceptSandbox, now });
  closers.push(() => server.close());
  const post = (headers: Record<string, string>, body: unknown) =>
    server.inject({
      method: 'POST',
      url: '/v1/billing/revenuecat',
      headers,
      payload: body as object,
    });
  return { accounts, rest, post, events };
}

const event = (fields: Record<string, unknown>) => ({
  api_version: '1.0',
  event: {
    id: 'evt-1',
    type: 'INITIAL_PURCHASE',
    app_user_id: USER,
    original_app_user_id: USER,
    aliases: null,
    product_id: 'twring_plus_monthly',
    transaction_id: 'txn-sub-1',
    environment: 'PRODUCTION',
    store: 'APP_STORE',
    event_timestamp_ms: NOW.getTime(),
    ...fields,
  },
});
const initialPurchase = event({});
const topup = (id: string, txn: string, extra: Record<string, unknown> = {}) =>
  event({
    id,
    type: 'NON_RENEWING_PURCHASE',
    product_id: 'twring_topup_minutes',
    transaction_id: txn,
    ...extra,
  });
const topupTruth = (txn: string, sandbox = false) => ({
  entitlements: {},
  subscriptions: {},
  non_subscriptions: {
    twring_topup_minutes: [
      { id: 'p1', is_sandbox: sandbox, store: 'app_store', store_transaction_id: txn },
    ],
  },
});

describe('RevenueCat webhook', () => {
  it('refuses a wrong or missing Authorization header with 401 and does nothing', async () => {
    const { post, rest } = await setup();
    expect((await post({ authorization: 'Bearer wrong' }, initialPurchase)).statusCode).toBe(401);
    expect((await post({}, initialPurchase)).statusCode).toBe(401);
    expect(rest.calls).toHaveLength(0);
  });

  it('refuses a malformed body with 400', async () => {
    const { post, rest } = await setup();
    expect((await post(okAuth, { event: { id: 5 } })).statusCode).toBe(400);
    expect(rest.calls).toHaveLength(0);
  });

  it('refuses a body over 64 KB', async () => {
    const { post } = await setup();
    const big = event({ padding: 'x'.repeat(70_000) });
    expect((await post(okAuth, big)).statusCode).toBe(413);
  });

  it('ignores SANDBOX events when sandbox is not accepted (production), answering 200', async () => {
    const { post, rest, accounts } = await setup();
    const res = await post(okAuth, event({ environment: 'SANDBOX' }));
    expect(res.statusCode).toBe(200);
    expect(rest.calls).toHaveLength(0);
    expect((await accounts.get(USER))!.entitlement).toBeUndefined();
  });

  it('applies SANDBOX events in production for a store review login (preview user)', async () => {
    const { post, rest, accounts } = await setup();
    rest.set(REVIEWER, subscribed('plus', { sandbox: true }));
    const res = await post(okAuth, event({ environment: 'SANDBOX', app_user_id: REVIEWER }));
    expect(res.statusCode).toBe(200);
    expect((await accounts.get(REVIEWER))!.entitlement?.plan).toBe('plus');
  });

  it('a production event cannot carry a sandbox subscription in for a non-reviewer', async () => {
    const { post, rest, accounts } = await setup();
    rest.set(USER, subscribed('plus', { sandbox: true }));
    expect((await post(okAuth, initialPurchase)).statusCode).toBe(200);
    expect((await accounts.get(USER))!.entitlement).toBeUndefined();
  });

  it('a production top-up event cannot credit a sandbox purchase for a non-reviewer', async () => {
    const { post, rest, accounts } = await setup();
    rest.set(USER, topupTruth('txn-sb', true));
    expect((await post(okAuth, topup('evt-sb', 'txn-sb'))).statusCode).toBe(500);
    expect((await accounts.get(USER))!.topup_seconds).toBe(0);
  });

  it('an old INITIAL_PURCHASE delivered after EXPIRATION does not bring the plan back', async () => {
    const { post, rest, accounts } = await setup();
    rest.set(USER, subscribed('plus'));
    expect((await post(okAuth, initialPurchase)).statusCode).toBe(200);
    rest.set(USER, { entitlements: {}, subscriptions: {}, non_subscriptions: {} });
    expect((await post(okAuth, event({ id: 'evt-exp', type: 'EXPIRATION' }))).statusCode).toBe(200);
    expect((await post(okAuth, event({ id: 'evt-late' }))).statusCode).toBe(200);
    expect((await accounts.get(USER))!.entitlement?.plan ?? 'free').not.toBe('plus');
  });

  it('staging (sandbox accepted) applies sandbox purchases for everyone', async () => {
    const { post, rest, accounts } = await setup({ acceptSandbox: true });
    rest.set(USER, subscribed('pro', { sandbox: true }));
    expect((await post(okAuth, event({ environment: 'SANDBOX' }))).statusCode).toBe(200);
    expect((await accounts.get(USER))!.entitlement?.plan).toBe('pro');
  });

  it('the same event id twice is applied once', async () => {
    const { post, rest, accounts } = await setup();
    rest.set(USER, topupTruth('txn1'));
    expect((await post(okAuth, topup('evt1', 'txn1'))).statusCode).toBe(200);
    expect((await post(okAuth, topup('evt1', 'txn1'))).statusCode).toBe(200);
    expect((await accounts.get(USER))!.topup_seconds).toBe(6000);
    expect(rest.calls).toHaveLength(1);
  });

  it('a top-up with a new event id but the same transaction id is credited once', async () => {
    const { post, rest, accounts } = await setup();
    rest.set(USER, topupTruth('txn1'));
    await post(okAuth, topup('evt1', 'txn1'));
    await post(okAuth, topup('evt2', 'txn1'));
    expect((await accounts.get(USER))!.topup_seconds).toBe(6000);
    expect((await accounts.get(USER))!.credited_transactions).toEqual(['txn1']);
  });

  it('two deliveries of one top-up at the same moment credit once', async () => {
    const { post, rest, accounts } = await setup();
    rest.set(USER, topupTruth('txn1'));
    const results = await Promise.all([
      post(okAuth, topup('evt1', 'txn1')),
      post(okAuth, topup('evt2', 'txn1')),
      post(okAuth, topup('evt1', 'txn1')),
    ]);
    expect(results.map((r) => r.statusCode)).toEqual([200, 200, 200]);
    expect((await accounts.get(USER))!.topup_seconds).toBe(6000);
  });

  it('a top-up RevenueCat does not show yet answers 500 so it is sent again', async () => {
    const { post, rest, accounts } = await setup();
    expect((await post(okAuth, topup('evt1', 'txn1'))).statusCode).toBe(500);
    rest.set(USER, topupTruth('txn1'));
    expect((await post(okAuth, topup('evt1', 'txn1'))).statusCode).toBe(200);
    expect((await accounts.get(USER))!.topup_seconds).toBe(6000);
  });

  it('when the RevenueCat REST read fails, answers 500 and does not mark the event done', async () => {
    const { post, rest, accounts, events } = await setup();
    rest.set(USER, subscribed('plus'));
    rest.failNext();
    expect((await post(okAuth, initialPurchase)).statusCode).toBe(500);
    expect(await events.read()).toHaveLength(0);
    expect((await post(okAuth, initialPurchase)).statusCode).toBe(200);
    expect((await accounts.get(USER))!.entitlement?.plan).toBe('plus');
  });

  it('an event for an app_user_id that is not a Twring user id (anonymous $RCAnonymousID) is logged and answered 200', async () => {
    const { post, rest, accounts } = await setup();
    const anon = '$RCAnonymousID:8b2c1d';
    expect((await post(okAuth, event({ app_user_id: anon }))).statusCode).toBe(200);
    expect(rest.calls).toHaveLength(0);
    expect(await accounts.get(anon)).toBeUndefined();
  });

  it('a UUID with no billing account is answered 200 without a read or a new row', async () => {
    const { post, rest, accounts } = await setup();
    const stranger = '11111111-2222-4333-8444-555555555555';
    expect((await post(okAuth, event({ app_user_id: stranger }))).statusCode).toBe(200);
    expect(rest.calls).toHaveLength(0);
    expect(await accounts.get(stranger)).toBeUndefined();
  });

  it('TEST and experiment events answer 200 without a read', async () => {
    const { post, rest } = await setup();
    for (const type of ['TEST', 'EXPERIMENT_ENROLLMENT', 'SOMETHING_NEW']) {
      expect((await post(okAuth, event({ id: `e-${type}`, type }))).statusCode).toBe(200);
    }
    const test = event({ id: 'e-test2', type: 'TEST', app_user_id: 'not-a-uuid' });
    expect((await post(okAuth, test)).statusCode).toBe(200);
    expect(rest.calls).toHaveLength(0);
  });

  it('accepts a TRANSFER, which has no app_user_id', async () => {
    const { post, rest, accounts } = await setup();
    rest.set(USER, subscribed('plus'));
    const transfer = event({
      type: 'TRANSFER',
      app_user_id: undefined,
      transferred_from: ['$RCAnonymousID:abc'],
      transferred_to: [USER],
      environment: undefined,
    });
    expect((await post(okAuth, transfer)).statusCode).toBe(200);
    expect((await accounts.get(USER))!.entitlement?.plan).toBe('plus');
  });
});
