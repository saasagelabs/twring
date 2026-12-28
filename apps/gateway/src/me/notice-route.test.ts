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
    expect(seven?.id).toMatch(/^tester-end-7-[0-9a-f]{10}$/);
    expect(seven?.text).toBe(
      "Your free tester month ends on 2 March. After that you're on Free, or choose a plan.",
    );
    const one = await notice({
      notice: PLANS,
      billing: tester,
      now: () => new Date('2027-03-01T08:00:00Z'),
    });
    expect(one?.id).toMatch(/^tester-end-1-[0-9a-f]{10}$/);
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

  describe('a newer Twring for a self-hosted server', () => {
    const UPDATE = { id: 'update-1-0-6', text: 'Twring 1.0.6 is out.' };
    const update = (
      isAdmin: () => Promise<boolean>,
      found: typeof UPDATE | undefined = UPDATE,
    ) => ({
      notice: () => found,
      isAdmin,
    });

    it('an admin sees it, before the service notice; a member never does', async () => {
      const admin = update(() => Promise.resolve(true));
      const member = update(() => Promise.resolve(false));
      expect(await notice({ update: admin })).toEqual(UPDATE);
      expect(await notice({ update: admin, notice: PLANS })).toEqual(UPDATE);
      expect(await notice({ update: member })).toBeNull();
      expect(await notice({ update: member, notice: PLANS })).toEqual(PLANS);
    });

    it('a per-account reminder still wins', async () => {
      const shown = await notice({
        update: update(() => Promise.resolve(true)),
        billing: billingStub({ tester_until: TESTER_UNTIL }),
        now: () => new Date('2027-03-01T08:00:00Z'),
      });
      expect(shown?.id).toMatch(/^tester-end-1-/);
    });

    it('with nothing newer nobody is looked up; a failed lookup falls back', async () => {
      const never = () => Promise.reject(new Error('disk'));
      const none = { notice: () => undefined, isAdmin: never };
      expect(await notice({ update: none })).toBeNull();
      expect(await notice({ update: update(never), notice: PLANS })).toEqual(PLANS);
    });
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
    expect(testerReminder(end, new Date('2027-02-01T00:00:00Z'), 'u1')).toBeUndefined();
    expect(testerReminder(end, new Date('2027-03-03T00:00:00Z'), 'u1')).toBeUndefined();
    expect(testerReminder(end, new Date('2027-03-02T12:00:00Z'), 'u1')?.id).toMatch(
      /^tester-end-1-[0-9a-f]{10}$/,
    );
  });

  it('carries the account in its id, so one tester dismissing it on a shared phone does not hide it for another', () => {
    const end = new Date(TESTER_UNTIL);
    const at = new Date('2027-02-23T08:00:00Z');
    const a = testerReminder(end, at, 'user-a')?.id;
    const b = testerReminder(end, at, 'user-b')?.id;
    expect(a).not.toBe(b);
    expect(testerReminder(end, at, 'user-a')?.id).toBe(a);
    expect(a).not.toContain('user-a');
  });
});

describe('testerReminder edges', () => {
  it('counts UTC days: 8 days out is quiet, 7 shows the first, 2 still the first', () => {
    const end = new Date(TESTER_UNTIL);
    expect(testerReminder(end, new Date('2027-02-22T23:59:59Z'), 'u')).toBeUndefined();
    expect(testerReminder(end, new Date('2027-02-23T00:00:00Z'), 'u')?.id).toMatch(
      /^tester-end-7-/,
    );
    expect(testerReminder(end, new Date('2027-02-28T23:00:00Z'), 'u')?.id).toMatch(
      /^tester-end-7-/,
    );
  });

  it('names the UTC date when tester_until carries an offset', () => {
    const end = new Date('2027-03-03T05:29:59+05:30');
    expect(testerReminder(end, new Date('2027-03-01T00:00:00Z'), 'u')?.text).toContain('2 March');
  });

  it('the exact end instant is over', () => {
    const end = new Date(TESTER_UNTIL);
    expect(testerReminder(end, end, 'u')).toBeUndefined();
  });

  it('a non-tester account gets the service notice', async () => {
    expect(
      await notice({
        notice: PLANS,
        billing: billingStub({}),
        now: () => new Date('2027-03-01T08:00:00Z'),
      }),
    ).toEqual(PLANS);
    expect(
      await notice({
        notice: PLANS,
        billing: billingStub(undefined),
        now: () => new Date('2027-03-01T08:00:00Z'),
      }),
    ).toEqual(PLANS);
  });
});
