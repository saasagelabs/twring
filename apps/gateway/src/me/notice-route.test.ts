import { meNoticeSchema } from '@twring/contracts';
import Fastify from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';

import type { BillingAccount } from '../billing/accounts';

import { registerNoticeRoute, testerReminder, type NoticeRouteOptions } from './notice-route';

const TESTER_UNTIL = '2027-03-02T23:59:59Z';
const PLANS = {
  id: 'plans-2027',
  text: 'Paid plans start on 1 February. Free stays, with 15 voice minutes a month. See what changes.',
  url: 'https://twring.com/pricing',
};

const closers: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  await Promise.all(closers.splice(0).map((close) => close()));
});

function billingStub(
  account: Partial<BillingAccount> | undefined | Error,
  enforcing = true,
): NonNullable<NoticeRouteOptions['billing']> {
  return {
    enforcing: () => enforcing,
    account: () =>
      account instanceof Error
        ? Promise.reject(account)
        : Promise.resolve(account as BillingAccount | undefined),
  };
}

async function notice(options: Partial<NoticeRouteOptions> = {}) {
  const app = Fastify();
  registerNoticeRoute(app, { userFor: () => 'user-1', ...options });
  closers.push(() => app.close());
  const response = await app.inject({ method: 'GET', url: '/v1/me/notice' });
  expect(response.statusCode).toBe(200);
  return meNoticeSchema.parse(response.json()).notice;
}

describe('GET /v1/me/notice', () => {
  it('no notice configured: null', async () => {
    expect(await notice()).toBeNull();
  });

  it('returns the configured notice', async () => {
    expect(await notice({ notice: PLANS })).toEqual(PLANS);
  });

  it('a tester 7 days and 1 day before 2 March gets the tester reminder instead', async () => {
    const tester = billingStub({ tester_until: TESTER_UNTIL });
    const seven = await notice({
      notice: PLANS,
      billing: tester,
      now: () => new Date('2027-02-23T08:00:00Z'),
    });
    expect(seven).toEqual({
      id: 'tester-end-7',
      text: "Your free tester month ends on 2 March. After that you're on Free, or choose a plan.",
    });
    const one = await notice({
      notice: PLANS,
      billing: tester,
      now: () => new Date('2027-03-01T08:00:00Z'),
    });
    expect(one?.id).toBe('tester-end-1');
    // Before the 7 days and after the month: the service notice.
    expect(
      await notice({ notice: PLANS, billing: tester, now: () => new Date('2027-02-22T23:00:00Z') }),
    ).toEqual(PLANS);
    expect(
      await notice({ notice: PLANS, billing: tester, now: () => new Date('2027-03-03T00:00:00Z') }),
    ).toEqual(PLANS);
  });

  it('no tester reminder unless billing is enforcing', async () => {
    const shadow = billingStub({ tester_until: TESTER_UNTIL }, false);
    expect(
      await notice({ billing: shadow, now: () => new Date('2027-03-01T08:00:00Z') }),
    ).toBeNull();
  });

  it('a billing read failure falls back to the service notice', async () => {
    expect(
      await notice({
        notice: PLANS,
        billing: billingStub(new Error('disk')),
        now: () => new Date('2027-03-01T08:00:00Z'),
      }),
    ).toEqual(PLANS);
  });

  it('answers 429 past the read rate', async () => {
    const app = Fastify();
    registerNoticeRoute(app, { userFor: () => 'user-1', readRatePerMinute: 1 });
    closers.push(() => app.close());
    expect((await app.inject({ method: 'GET', url: '/v1/me/notice' })).statusCode).toBe(200);
    expect((await app.inject({ method: 'GET', url: '/v1/me/notice' })).statusCode).toBe(429);
  });
});

describe('testerReminder', () => {
  it('is undefined more than 7 days out and after the end', () => {
    const end = new Date(TESTER_UNTIL);
    expect(testerReminder(end, new Date('2027-02-01T00:00:00Z'))).toBeUndefined();
    expect(testerReminder(end, new Date('2027-03-03T00:00:00Z'))).toBeUndefined();
    expect(testerReminder(end, new Date('2027-03-02T12:00:00Z'))?.id).toBe('tester-end-1');
  });
});
