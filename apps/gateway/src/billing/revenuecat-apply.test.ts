import { describe, expect, it } from 'vitest';

import {
  emptyTruth,
  fakeRest,
  memoryAccounts,
  OTHER,
  subscribed,
  USER,
} from '../../test/fixtures/revenuecat';
import { MemoryCollection } from '../store/collection';

import { MinuteMeter, type UsageRow } from './meter';
import {
  entitlementFrom,
  fetchSubscriber,
  RevenueCatSync,
  type RevenueCatEvent,
  type SubscriberTruth,
} from './revenuecat';

const NOW = new Date('2027-02-10T00:00:00Z');

async function setup(now: () => Date = () => NOW) {
  const accounts = memoryAccounts(now);
  await accounts.ensure(USER);
  await accounts.ensure(OTHER);
  const rest = fakeRest();
  const warnings: object[] = [];
  const sync = new RevenueCatSync({
    accounts,
    fetchSubscriber: (id) => rest.fetch(id),
    acceptSandbox: () => false,
    now,
    logger: { info: () => undefined, warn: (fields) => warnings.push(fields) },
  });
  const meter = new MinuteMeter(new MemoryCollection<UsageRow>(), accounts, now, {
    complimentary: () => false,
  });
  return { accounts, rest, sync, meter, warnings };
}

const ev = (type: string, fields: Partial<RevenueCatEvent> = {}): RevenueCatEvent => ({
  id: `evt-${type}`,
  type,
  app_user_id: USER,
  product_id: 'twring_pro_monthly',
  transaction_id: 't1',
  environment: 'PRODUCTION',
  ...fields,
});

describe('applying RevenueCat events', () => {
  it('INITIAL_PURCHASE sets Plus from the REST answer, not the event', async () => {
    const { rest, sync, accounts, meter } = await setup();
    rest.set(USER, subscribed('plus'));
    await sync.apply(ev('INITIAL_PURCHASE'));
    const ent = (await accounts.get(USER))!.entitlement!;
    expect(ent).toMatchObject({
      plan: 'plus',
      product_id: 'twring_plus_monthly',
      store: 'app_store',
      period_started_at: '2027-02-01T00:00:00.000Z',
      expires_at: '2027-03-01T00:00:00.000Z',
      founding_product: false,
      checked_at: NOW.toISOString(),
    });
    expect((await meter.standing(USER)).plan.id).toBe('plus');
    expect((await meter.standing(USER)).secondsLeft).toBe(7200);
  });

  it('RENEWAL moves the period start so the bucket refills', async () => {
    let now = new Date('2027-02-20T00:00:00Z');
    const { rest, sync, meter } = await setup(() => now);
    rest.set(USER, subscribed('plus'));
    await sync.apply(ev('INITIAL_PURCHASE'));
    await meter.debit(USER, 7000, 'call');
    expect((await meter.standing(USER)).secondsLeft).toBe(200);
    now = new Date('2027-03-01T00:00:05Z');
    rest.set(
      USER,
      subscribed('plus', { purchase: '2027-03-01T00:00:00Z', expires: '2027-04-01T00:00:00Z' }),
    );
    await sync.apply(ev('RENEWAL'));
    expect((await meter.standing(USER)).secondsLeft).toBe(7200);
  });

  it('EXPIRATION with no active entitlement goes back to Free', async () => {
    let now = NOW;
    const { rest, sync, accounts, meter } = await setup(() => now);
    rest.set(USER, subscribed('plus'));
    await sync.apply(ev('INITIAL_PURCHASE'));
    now = new Date('2027-03-01T01:00:00Z');
    await sync.apply(ev('EXPIRATION'));
    expect((await accounts.get(USER))!.entitlement).toBeUndefined();
    expect((await meter.standing(USER)).plan.id).toBe('free');
  });

  it('keeps the plan through the store grace period', async () => {
    const { rest, sync, accounts } = await setup();
    const truth = subscribed('plus', { expires: '2027-02-09T00:00:00Z' });
    truth.entitlements.plus!.grace_period_expires_date = '2027-02-15T00:00:00Z';
    rest.set(USER, truth);
    await sync.apply(ev('BILLING_ISSUE'));
    expect((await accounts.get(USER))!.entitlement?.expires_at).toBe('2027-02-15T00:00:00.000Z');
  });

  it('Pro wins when both entitlements are active during an upgrade', async () => {
    const { rest, sync, accounts } = await setup();
    const plus = subscribed('plus');
    const pro = subscribed('pro', { purchase: '2027-02-09T00:00:00Z' });
    rest.set(USER, {
      entitlements: { ...pro.entitlements, ...plus.entitlements },
      subscriptions: { ...plus.subscriptions, ...pro.subscriptions },
      non_subscriptions: {},
    });
    await sync.apply(ev('PRODUCT_CHANGE'));
    expect((await accounts.get(USER))!.entitlement?.plan).toBe('pro');
  });

  it('out-of-order: an old CANCELLATION after a RENEWAL leaves the account on its current plan', async () => {
    const { rest, sync, accounts } = await setup();
    rest.set(USER, subscribed('plus'));
    await sync.apply(ev('RENEWAL'));
    await sync.apply(ev('CANCELLATION', { id: 'old' }));
    expect((await accounts.get(USER))!.entitlement?.plan).toBe('plus');
  });

  it('TRANSFER removes the plan from the old account and gives it to the new one', async () => {
    const { rest, sync, accounts } = await setup();
    rest.set(OTHER, subscribed('plus'));
    await sync.apply(ev('INITIAL_PURCHASE', { app_user_id: OTHER }));
    expect((await accounts.get(OTHER))!.entitlement?.plan).toBe('plus');
    rest.set(OTHER, emptyTruth());
    rest.set(USER, subscribed('plus'));
    const outcome = await sync.apply(
      ev('TRANSFER', { app_user_id: undefined, transferred_from: [OTHER], transferred_to: [USER] }),
    );
    expect(outcome).toBe('applied');
    expect((await accounts.get(OTHER))!.entitlement).toBeUndefined();
    expect((await accounts.get(USER))!.entitlement?.plan).toBe('plus');
  });

  it('a founding product on a non-founding account is accepted and logged as founding_mismatch', async () => {
    const { rest, sync, accounts, warnings } = await setup();
    rest.set(
      USER,
      subscribed('plus', { product: 'twring_plus:founding-monthly', store: 'play_store' }),
    );
    await sync.apply(ev('INITIAL_PURCHASE'));
    expect((await accounts.get(USER))!.entitlement).toMatchObject({
      plan: 'plus',
      founding_product: true,
      store: 'play_store',
    });
    expect(warnings).toContainEqual({ event: 'founding_mismatch' });
  });

  async function boughtTopup(sync: RevenueCatSync, rest: ReturnType<typeof fakeRest>) {
    rest.set(USER, {
      ...emptyTruth(),
      non_subscriptions: {
        twring_topup_minutes: [
          { id: 'a', is_sandbox: false, store: 'play_store', store_transaction_id: 'GPA.1' },
        ],
      },
    });
    await sync.apply(
      ev('NON_RENEWING_PURCHASE', {
        id: 'buy',
        product_id: 'twring_topup_minutes',
        transaction_id: 'GPA.1',
      }),
    );
  }
  const refund = (fields: Partial<RevenueCatEvent> = {}) =>
    ev('CANCELLATION', {
      id: 'refund',
      product_id: 'twring_topup_minutes',
      transaction_id: 'GPA.1',
      ...fields,
    });

  it('a refunded top-up takes its minutes back, once', async () => {
    const { rest, sync, accounts, warnings } = await setup();
    await accounts.update(USER, (a) => ({ ...a, topup_seconds: 1200 }));
    await boughtTopup(sync, rest);
    expect((await accounts.get(USER))!.topup_seconds).toBe(7200);
    await sync.apply(refund());
    await sync.apply(refund({ id: 'refund-again' }));
    expect((await accounts.get(USER))!.topup_seconds).toBe(1200);
    expect(warnings).toContainEqual({ event: 'revenuecat_topup_refunded', taken_back_s: 6000 });
  });

  it('a refund takes back only what is left when some was already used, never below zero', async () => {
    const { rest, sync, accounts } = await setup();
    await boughtTopup(sync, rest);
    await accounts.update(USER, (a) => ({ ...a, topup_seconds: 2500 }));
    await sync.apply(refund());
    expect((await accounts.get(USER))!.topup_seconds).toBe(0);
  });

  it('a refund that arrives before its purchase stops the purchase from being credited', async () => {
    const { rest, sync, accounts } = await setup();
    await sync.apply(refund());
    await boughtTopup(sync, rest);
    expect((await accounts.get(USER))!.topup_seconds).toBe(0);
  });

  it('a refund never touches minutes from other top-ups or a refund without a transaction id', async () => {
    const { rest, sync, accounts } = await setup();
    await boughtTopup(sync, rest);
    await sync.apply(refund({ transaction_id: 'GPA.other' }));
    await sync.apply(refund({ id: 'no-id', transaction_id: null }));
    expect((await accounts.get(USER))!.topup_seconds).toBe(6000);
  });

  it('a top-up is credited on whatever plan the person is on, once', async () => {
    const { rest, sync, accounts } = await setup();
    rest.set(USER, {
      ...emptyTruth(),
      non_subscriptions: {
        twring_topup_minutes: [{ id: 'a', is_sandbox: false, store: 'play_store' }],
      },
    });
    const topup = ev('NON_RENEWING_PURCHASE', {
      product_id: 'twring_topup_minutes',
      transaction_id: 'GPA.1',
    });
    await sync.apply(topup);
    await sync.apply({ ...topup, id: 'again' });
    expect((await accounts.get(USER))!.topup_seconds).toBe(6000);
  });

  it('a top-up for a person with no billing row yet creates the row and credits it', async () => {
    const { rest, sync, accounts } = await setup();
    const NEW = '3c4d5e6f-7a8b-4c9d-8e0f-1a2b3c4d5e6f';
    rest.set(NEW, {
      ...emptyTruth(),
      non_subscriptions: { twring_topup_minutes: [{ id: 'a', is_sandbox: false }] },
    });
    const outcome = await sync.apply(
      ev('NON_RENEWING_PURCHASE', {
        app_user_id: NEW,
        product_id: 'twring_topup_minutes',
        transaction_id: 'GPA.9',
      }),
    );
    expect(outcome).toBe('applied');
    expect((await accounts.get(NEW))!.topup_seconds).toBe(6000);
  });

  it('a second top-up is not confirmed by the first purchase when RevenueCat lists no store ids', async () => {
    const { rest, sync, accounts } = await setup();
    rest.set(USER, {
      ...emptyTruth(),
      non_subscriptions: { twring_topup_minutes: [{ id: 'a', is_sandbox: false }] },
    });
    const first = ev('NON_RENEWING_PURCHASE', {
      product_id: 'twring_topup_minutes',
      transaction_id: 'GPA.1',
    });
    await sync.apply(first);
    await expect(
      sync.apply({ ...first, id: 'second', transaction_id: 'GPA.2' }),
    ).rejects.toMatchObject({ code: 'revenuecat_topup_unconfirmed' });
    rest.set(USER, {
      ...emptyTruth(),
      non_subscriptions: {
        twring_topup_minutes: [
          { id: 'a', is_sandbox: false },
          { id: 'b', is_sandbox: false },
        ],
      },
    });
    await sync.apply({ ...first, id: 'second', transaction_id: 'GPA.2' });
    expect((await accounts.get(USER))!.topup_seconds).toBe(12000);
  });

  const missedTopup = (fields: Record<string, unknown> = {}) => ({
    id: 'a',
    is_sandbox: false,
    store: 'play_store',
    store_transaction_id: 'GPA.7',
    purchase_date: '2027-02-09T12:00:00Z',
    ...fields,
  });

  it('a paid top-up whose webhook never came is credited by a refresh, once, and the late webhook adds nothing', async () => {
    const { rest, sync, accounts } = await setup();
    rest.set(USER, {
      ...emptyTruth(),
      non_subscriptions: { twring_topup_minutes: [missedTopup()] },
    });
    await sync.refresh(USER);
    await sync.refresh(USER);
    expect((await accounts.get(USER))!.topup_seconds).toBe(6000);
    await sync.apply(
      ev('NON_RENEWING_PURCHASE', { product_id: 'twring_topup_minutes', transaction_id: 'GPA.7' }),
    );
    expect((await accounts.get(USER))!.topup_seconds).toBe(6000);
  });

  it('a top-up moved to another account by a restore is not credited a second time', async () => {
    const { rest, sync, accounts } = await setup();
    const bought = {
      ...emptyTruth(),
      non_subscriptions: { twring_topup_minutes: [missedTopup()] },
    };
    rest.set(OTHER, bought);
    await sync.refresh(OTHER);
    expect((await accounts.get(OTHER))!.topup_seconds).toBe(6000);
    rest.set(OTHER, emptyTruth());
    rest.set(USER, bought);
    await sync.apply(
      ev('TRANSFER', { app_user_id: undefined, transferred_from: [OTHER], transferred_to: [USER] }),
    );
    expect((await accounts.get(USER))!.topup_seconds).toBe(0);
    expect((await accounts.get(OTHER))!.topup_seconds).toBe(6000);
  });

  it.each([
    ['the same person after Delete my data', USER],
    ['another account the purchase moved to', OTHER],
  ])('a used top-up of a deleted account is not credited again to %s', async (_who, holder) => {
    const { rest, sync, accounts } = await setup();
    const bought = {
      ...emptyTruth(),
      non_subscriptions: { twring_topup_minutes: [missedTopup()] },
    };
    rest.set(USER, bought);
    await sync.refresh(USER);
    expect((await accounts.get(USER))!.topup_seconds).toBe(6000);
    await accounts.erase(USER);
    await accounts.ensure(USER);
    rest.set(holder, bought);
    await sync.refresh(holder);
    // The store's own message sent again.
    await sync.apply(
      ev('NON_RENEWING_PURCHASE', {
        app_user_id: holder,
        product_id: 'twring_topup_minutes',
        transaction_id: 'GPA.7',
      }),
    );
    expect((await accounts.get(holder))!.topup_seconds).toBe(0);
  });

  it('keeps a top-up credited while the account was being deleted', async () => {
    const { accounts } = await setup();
    const credit = accounts.update(USER, (a) => ({ ...a, credited_transactions: ['GPA.7'] }));
    await Promise.all([accounts.erase(USER), credit]);
    expect([...(await accounts.spentTopups(['GPA.7', 'GPA.8']))]).toEqual(['GPA.7']);
  });

  it('a refunded top-up stays refunded after Delete my data, and a new one still counts', async () => {
    const { rest, sync, accounts } = await setup();
    await sync.apply(refund({ transaction_id: 'GPA.7' }));
    await accounts.erase(USER);
    await accounts.ensure(USER);
    rest.set(USER, {
      ...emptyTruth(),
      non_subscriptions: {
        twring_topup_minutes: [
          missedTopup(),
          missedTopup({ id: 'b', store_transaction_id: 'GPA.8' }),
        ],
      },
    });
    await sync.refresh(USER);
    const account = (await accounts.get(USER))!;
    expect(account.credited_transactions).toEqual(['GPA.8']);
    expect(account.topup_seconds).toBe(6000);
  });

  it('a refresh never credits a refunded, sandbox, untagged or old top-up', async () => {
    const { rest, sync, accounts } = await setup();
    await sync.apply(refund({ transaction_id: 'GPA.7' }));
    rest.set(USER, {
      ...emptyTruth(),
      non_subscriptions: {
        twring_topup_minutes: [
          missedTopup(),
          missedTopup({ id: 'b', store_transaction_id: 'GPA.8', is_sandbox: true }),
          missedTopup({ id: 'c', store_transaction_id: null }),
          missedTopup({
            id: 'd',
            store_transaction_id: 'GPA.9',
            purchase_date: '2026-12-01T00:00:00Z',
          }),
          missedTopup({ id: 'e', store_transaction_id: 'GPA.10', purchase_date: null }),
        ],
      },
    });
    await sync.refresh(USER);
    expect((await accounts.get(USER))!.topup_seconds).toBe(0);
  });

  it('a top-up whose store transaction RevenueCat lists differently is not credited', async () => {
    const { rest, sync, accounts } = await setup();
    rest.set(USER, {
      ...emptyTruth(),
      non_subscriptions: {
        twring_topup_minutes: [{ id: 'a', store_transaction_id: 'other' }],
      },
    });
    await expect(
      sync.apply(ev('NON_RENEWING_PURCHASE', { product_id: 'twring_topup_minutes' })),
    ).rejects.toMatchObject({ code: 'revenuecat_topup_unconfirmed' });
    expect((await accounts.get(USER))!.topup_seconds).toBe(0);
  });
});

describe('entitlementFrom', () => {
  const truth = (fields: Partial<SubscriberTruth['entitlements'][string]> = {}) => {
    const t = subscribed('plus');
    t.entitlements.plus = { ...t.entitlements.plus!, ...fields };
    return t;
  };
  it('skips an expired entitlement, one with no end, and an unknown store', () => {
    expect(entitlementFrom(truth({ expires_date: '2027-02-01T00:00:00Z' }), NOW, false)).toBe(
      undefined,
    );
    expect(entitlementFrom(truth({ expires_date: null }), NOW, false)).toBeUndefined();
    expect(entitlementFrom(subscribed('plus', { store: 'promotional' }), NOW, false)).toBe(
      undefined,
    );
  });
  it('finds a Play subscription keyed without its base plan', () => {
    const t = subscribed('pro', { product: 'twring_pro:monthly', store: 'play_store' });
    t.subscriptions = { twring_pro: t.subscriptions['twring_pro:monthly']! };
    expect(entitlementFrom(t, NOW, false)?.plan).toBe('pro');
  });
});

describe('fetchSubscriber', () => {
  const answer = { request_date_ms: 1, subscriber: { entitlements: {}, subscriptions: {} } };
  const reply = (status: number, body: unknown = answer) =>
    (() => Promise.resolve(new Response(JSON.stringify(body), { status }))) as typeof fetch;

  it('reads with the secret key, no platform header, the id encoded; accepts 200 and 201', async () => {
    let seen: { url: string; headers: Record<string, string> } | undefined;
    const spy = ((url: string, init: RequestInit) => {
      seen = { url, headers: init.headers as Record<string, string> };
      return Promise.resolve(new Response(JSON.stringify(answer), { status: 201 }));
    }) as unknown as typeof fetch;
    const truth = await fetchSubscriber('a b/c', { secretKey: 'sk_x', fetch: spy });
    expect(truth.non_subscriptions).toEqual({});
    expect(seen!.url).toBe('https://api.revenuecat.com/v1/subscribers/a%20b%2Fc');
    expect(seen!.headers.authorization).toBe('Bearer sk_x');
    expect(Object.keys(seen!.headers).map((k) => k.toLowerCase())).not.toContain('x-platform');
    await expect(
      fetchSubscriber('u', { secretKey: 'sk_x', fetch: reply(200) }),
    ).resolves.toBeDefined();
  });
  it('fails with a safe code on 429, 5xx, a bad answer and a network error', async () => {
    const opts = (f: typeof fetch) => ({ secretKey: 'sk_x', fetch: f });
    await expect(fetchSubscriber('u', opts(reply(429)))).rejects.toMatchObject({
      code: 'revenuecat_rate_limited',
    });
    await expect(fetchSubscriber('u', opts(reply(503)))).rejects.toMatchObject({
      code: 'revenuecat_http_error',
      status: 503,
    });
    await expect(fetchSubscriber('u', opts(reply(200, { nope: 1 })))).rejects.toMatchObject({
      code: 'revenuecat_bad_answer',
    });
    const down = (() => Promise.reject(new Error('ECONNRESET'))) as typeof fetch;
    await expect(fetchSubscriber('u', opts(down))).rejects.toMatchObject({
      code: 'revenuecat_unreachable',
    });
  });
});
