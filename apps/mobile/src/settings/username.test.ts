import { describe, expect, it } from 'vitest';

import { ApiError } from '../api/client';

import {
  changeRule,
  USERNAME_RULE,
  usernameLine,
  usernameProblem,
  withoutPassedDates,
} from './username';

const line = (
  typed: string,
  answer?: Parameters<typeof usernameLine>[2],
  mine: string | null = null,
) => usernameLine(typed, mine, answer);

describe('the line under the username', () => {
  it('says the rule while the name is too short or has other signs, and blocks Save', () => {
    for (const typed of ['', 'ab', 'a b c', 'josé', 'a..b'])
      expect(line(typed)).toMatchObject({ text: USERNAME_RULE, blocked: true });
  });
  it('blocks saving the name the person already has, however it is typed', () => {
    expect(line(' Rish ', undefined, 'rish')).toMatchObject({
      text: 'This is your username.',
      blocked: true,
    });
  });
  it('never uses the answer for an earlier name', () => {
    expect(line('rish2', { name: 'rish', status: 'taken' })).toMatchObject({
      text: 'Checking…',
      blocked: false,
      settled: false,
    });
  });
  it('a free name can be saved; a taken one cannot and offers others', () => {
    expect(line('Rish', { name: 'rish', status: 'available' })).toMatchObject({
      tone: 'good',
      blocked: false,
    });
    expect(line('rish', { name: 'rish', status: 'taken', suggestions: ['rish7'] })).toEqual({
      text: 'That name is taken. Try one of these.',
      tone: 'bad',
      blocked: true,
      suggestions: ['rish7'],
      settled: true,
    });
    expect(line('rish', { name: 'rish', status: 'taken' }).text).toBe(
      'That name is taken. Try another.',
    );
  });
  it('a check that failed does not stop Save', () => {
    expect(line('rish', { name: 'rish', status: 'unknown' }).blocked).toBe(false);
  });
});

describe('when the username can change', () => {
  const now = new Date(2026, 11, 27, 9);
  const at = (day: number) => new Date(2026, 11, day, 14).toISOString();
  const rule = (username: string | null, change: string | null, correction: string | null) =>
    changeRule(
      {
        twring_id: 'TW-7K4M-9XQ2',
        username,
        username_change_at: change,
        username_correction_until: correction,
      },
      now,
    );

  it('explains the correction before the first choice', () => {
    expect(rule(null, null, null)).toContain('fix it once within 24 hours');
  });
  it('says until when it can be corrected, then when it can change', () => {
    expect(rule('rish', null, at(28))).toMatch(/^You can correct it once, until .*28.*After that/);
    expect(rule('rish', at(30), null)).toMatch(/^You can change it again on .*30/);
    expect(rule('rish', null, null)).toBe('You can change it once every 30 days.');
  });
});

it('a saved date that has passed holds nothing back; one ahead stays', () => {
  const identity = {
    twring_id: 'TW-7K4M-9XQ2',
    username: 'rish',
    username_change_at: '2027-01-26T10:00:00.000Z',
    username_correction_until: null,
  };
  const on = (now: string) => withoutPassedDates(identity, new Date(now)).username_change_at;
  expect(on('2027-01-28T10:00:00.000Z')).toBeNull();
  expect(on('2027-01-25T10:00:00.000Z')).toBe(identity.username_change_at);
});

it('says how long to wait, and never talks about agents', () => {
  expect(usernameProblem(new ApiError('http', 'rate_limited'))).toEqual({
    message: 'Too many tries. Wait an hour and try again.',
    retryable: false,
  });
  for (const reason of [
    new ApiError('http', 'service_unavailable', undefined, undefined, 503),
    new ApiError('http', 'not_found', undefined, undefined, 404),
  ])
    expect(usernameProblem(reason).message).toBe(
      "Usernames aren't available right now. Try again later.",
    );
  expect(usernameProblem(new ApiError('network')).network).toBe(true);
});
