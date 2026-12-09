import { describe, expect, it } from 'vitest';

import { minutesUsedUpMessage } from './copy';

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
