import { FILE_QUOTA_BYTES } from '@twring/contracts';
import { describe, expect, it } from 'vitest';

import { PLAN_RULES, TOPUP_SECONDS, TRIAL_DAYS, freePeriod, listenSeconds } from './plans';

const MB = 1024 * 1024;

describe('plan rules (approved card 2026-12-09)', () => {
  it('matches the card', () => {
    expect(PLAN_RULES.free).toEqual({
      periodSeconds: 15 * 60,
      daySeconds: null,
      countsSpeech: true,
      storageBytes: 100 * MB,
      canBuyTopUp: false,
      hidesPaywall: false,
    });
    expect(PLAN_RULES.trial).toEqual({
      periodSeconds: null,
      daySeconds: 30 * 60,
      countsSpeech: true,
      storageBytes: 100 * MB,
      canBuyTopUp: false,
      hidesPaywall: false,
    });
    expect(PLAN_RULES.tester).toEqual({
      periodSeconds: null,
      daySeconds: 3600,
      countsSpeech: false,
      storageBytes: 100 * MB,
      canBuyTopUp: false,
      hidesPaywall: true,
    });
    expect(PLAN_RULES.plus).toEqual({
      periodSeconds: 120 * 60,
      daySeconds: null,
      countsSpeech: true,
      storageBytes: 1024 * MB,
      canBuyTopUp: true,
      hidesPaywall: false,
    });
    expect(PLAN_RULES.pro).toEqual({
      periodSeconds: 250 * 60,
      daySeconds: null,
      countsSpeech: true,
      storageBytes: 5 * 1024 * MB,
      canBuyTopUp: true,
      hidesPaywall: false,
    });
    expect(PLAN_RULES.complimentary).toEqual({
      periodSeconds: null,
      daySeconds: null,
      countsSpeech: false,
      storageBytes: 5 * 1024 * MB,
      canBuyTopUp: false,
      hidesPaywall: true,
    });
  });
  it("Free and trial keep exactly today's file quota", () => {
    expect(PLAN_RULES.free.storageBytes).toBe(FILE_QUOTA_BYTES);
    expect(PLAN_RULES.trial.storageBytes).toBe(FILE_QUOTA_BYTES);
  });
  it('a top-up is 100 minutes and the trial is 7 days', () => {
    expect(TOPUP_SECONDS).toBe(6000);
    expect(TRIAL_DAYS).toBe(7);
  });
  it('900 Listen characters are one minute, rounded up to the second', () => {
    expect(listenSeconds(900)).toBe(60);
    expect(listenSeconds(1)).toBe(1);
    expect(listenSeconds(16)).toBe(2);
    expect(listenSeconds(0)).toBe(0);
    expect(listenSeconds(-5)).toBe(0);
  });
  it('Free periods are UTC calendar months', () => {
    expect(freePeriod(new Date('2027-02-28T23:59:59Z'))).toEqual({
      key: 'm:2027-02',
      startsAt: new Date('2027-02-01T00:00:00Z'),
      endsAt: new Date('2027-03-01T00:00:00Z'),
    });
    expect(freePeriod(new Date('2026-12-31T23:59:59.999Z'))).toEqual({
      key: 'm:2026-12',
      startsAt: new Date('2026-12-01T00:00:00Z'),
      endsAt: new Date('2027-01-01T00:00:00Z'),
    });
    expect(freePeriod(new Date('2027-01-01T00:00:00Z')).key).toBe('m:2027-01');
  });
});

describe('plan helpers at the edges', () => {
  it('Listen rounds a fraction of a second up and is never negative', () => {
    expect(listenSeconds(15)).toBe(1);
    expect(listenSeconds(0.5)).toBe(1);
    expect(listenSeconds(899)).toBe(60);
    expect(listenSeconds(901)).toBe(61);
    expect(listenSeconds(-0)).toBe(0);
  });
  it('every plan with no period bucket and no day limit hides the paywall (owner only)', () => {
    for (const [id, rules] of Object.entries(PLAN_RULES)) {
      if (rules.periodSeconds === null && rules.daySeconds === null) {
        expect(id).toBe('complimentary');
      }
    }
  });
  it('a period starts at UTC midnight on the 1st whatever the local offset of the input', () => {
    const ist = freePeriod(new Date('2027-02-01T05:29:59+05:30'));
    expect(ist.key).toBe('m:2027-01');
    expect(freePeriod(new Date('2027-02-01T05:30:00+05:30')).key).toBe('m:2027-02');
    const leap = freePeriod(new Date('2028-02-29T12:00:00Z'));
    expect(leap.endsAt).toEqual(new Date('2028-03-01T00:00:00Z'));
  });
  it('consecutive periods meet with no gap and no overlap', () => {
    let at = new Date('2026-11-15T00:00:00Z');
    for (let i = 0; i < 14; i += 1) {
      const p = freePeriod(at);
      const next = freePeriod(p.endsAt);
      expect(next.startsAt).toEqual(p.endsAt);
      expect(next.key).not.toBe(p.key);
      expect(freePeriod(new Date(p.endsAt.getTime() - 1)).key).toBe(p.key);
      at = p.endsAt;
    }
  });
});
