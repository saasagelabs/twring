import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { afterSheet, SHEET_GONE_FALLBACK_MS } from './after-sheet';

describe('afterSheet', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('opens at once on Android and when no menu is up', () => {
    const next = vi.fn();
    afterSheet('android').open(next, true);
    afterSheet('ios').open(next, false);
    expect(next).toHaveBeenCalledTimes(2);
  });
  it('on an iPhone opens once, when the menu is gone', () => {
    const next = vi.fn();
    const queue = afterSheet('ios');
    queue.open(next, true);
    expect(next).not.toHaveBeenCalled();
    queue.dismissed();
    vi.advanceTimersByTime(SHEET_GONE_FALLBACK_MS);
    queue.dismissed();
    expect(next).toHaveBeenCalledTimes(1);
  });
  it('opens after a while if iOS never says the menu is gone, unless the screen left', () => {
    const next = vi.fn();
    const queue = afterSheet('ios');
    queue.open(next, true);
    vi.advanceTimersByTime(SHEET_GONE_FALLBACK_MS);
    expect(next).toHaveBeenCalledTimes(1);
    queue.open(next, true);
    queue.cancel();
    vi.advanceTimersByTime(SHEET_GONE_FALLBACK_MS);
    expect(next).toHaveBeenCalledTimes(1);
  });
});
