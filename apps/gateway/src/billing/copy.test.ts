import { describe, expect, it } from 'vitest';

import { minutesUsedUpMessage, trialRefusedMessage } from './copy';

describe('minutesUsedUpMessage', () => {
  it('names the UTC day and month the minutes come back, without the year', () => {
    expect(minutesUsedUpMessage('free', new Date('2027-03-01T00:00:00Z'))).toBe(
      "You've used this month's voice minutes. They come back on 1 March, or choose a plan in Settings.",
    );
    expect(minutesUsedUpMessage('plus', new Date('2027-12-24T23:59:00Z'))).toBe(
      "You've used this month's voice minutes. They come back on 24 December, or choose a plan in Settings.",
    );
  });

  it('without a date, points at the plans', () => {
    expect(minutesUsedUpMessage('free')).toBe(
      "You've used your voice minutes. Choose a plan in Settings.",
    );
  });

  it('a trial says today and tomorrow', () => {
    expect(minutesUsedUpMessage('trial', new Date('2027-02-11T00:00:00Z'))).toBe(
      "You've used today's 30 trial minutes. More tomorrow, or choose a plan in Settings.",
    );
  });

  it("the testers' month keeps today's daily wording", () => {
    expect(minutesUsedUpMessage('tester', new Date('2027-02-11T00:00:00Z'))).toBe(
      "You've used today's calling time. It resets at midnight UTC.",
    );
  });
});

describe('trialRefusedMessage not_new (owner, 2026-12-09)', () => {
  it('names Free and its 15 minutes only for someone on an unblocked Free', () => {
    expect(trialRefusedMessage('not_new', { plan: 'free' })).toBe(
      "Trials are for new accounts. You're on Free: 15 voice minutes a month.",
    );
    expect(trialRefusedMessage('not_new', { plan: 'free', freeBlocked: true })).toBe(
      'Trials are for new accounts. You can still choose a plan in Settings.',
    );
  });

  it('gives trial, paid, tester and complimentary accounts an accurate line', () => {
    expect(trialRefusedMessage('not_new', { plan: 'trial' })).toBe(
      "You're already on your Twring trial.",
    );
    expect(trialRefusedMessage('not_new', { plan: 'plus' })).toBe(
      "Trials are for new accounts. You're already on Plus.",
    );
    expect(trialRefusedMessage('not_new', { plan: 'pro' })).toBe(
      "Trials are for new accounts. You're already on Pro.",
    );
    expect(trialRefusedMessage('not_new', { plan: 'tester' })).toBe(
      "Trials are for new accounts. You're on the testers' month.",
    );
    expect(trialRefusedMessage('not_new', { plan: 'complimentary' })).toBe(
      'Trials are for new accounts.',
    );
  });

  it('without the plan, says nothing about it', () => {
    expect(trialRefusedMessage('not_new')).toBe('Trials are for new accounts.');
  });
});
