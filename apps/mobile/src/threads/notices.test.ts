import { describe, expect, it } from 'vitest';

import { arrivalNumber, arrivalOrder, pickNotice } from './notices';

describe('pickNotice', () => {
  it('shows nothing, or the only notice', () => {
    expect(pickNotice([])).toBeUndefined();
    expect(pickNotice([undefined, false])).toBeUndefined();
    expect(pickNotice([{ key: 'a', since: 1 }])?.key).toBe('a');
  });

  it('shows the newest of several, and the first listed on a tie', () => {
    expect(
      pickNotice([
        { key: 'old', since: 1 },
        { key: 'new', since: 3 },
        { key: 'mid', since: 2 },
      ])?.key,
    ).toBe('new');
    expect(
      pickNotice([
        { key: 'first', since: 2 },
        { key: 'second', since: 2 },
      ])?.key,
    ).toBe('first');
  });
});

describe('arrivalOrder', () => {
  it('appends new notices and keeps the order of those that stay', () => {
    expect(arrivalOrder([], ['load'])).toEqual(['load']);
    expect(arrivalOrder(['load'], ['private', 'load'])).toEqual(['load', 'private']);
  });

  it('forgets a notice that ended, so it is new when it returns', () => {
    expect(arrivalOrder(['load', 'private'], ['private'])).toEqual(['private']);
    expect(arrivalOrder(['private'], ['private', 'load'])).toEqual(['private', 'load']);
  });

  it('numbers by arrival, and a notice not yet recorded is the newest', () => {
    expect(arrivalNumber(['load', 'private'], 'private')).toBe(2);
    expect(arrivalNumber(['load'], 'tooFar')).toBeGreaterThan(arrivalNumber(['load'], 'load'));
  });
});
