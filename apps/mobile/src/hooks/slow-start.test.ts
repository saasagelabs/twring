import type * as ReactModule from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

const react = vi.hoisted(() => ({ cleanup: undefined as undefined | (() => void), set: vi.fn() }));
vi.mock('react', async (importOriginal) => {
  const actual = await importOriginal<typeof ReactModule>();
  return {
    ...actual,
    useState: (initial: unknown) => [initial, react.set],
    useEffect: (effect: () => (() => void) | void) => {
      react.cleanup = effect() ?? undefined;
    },
  };
});

import { STILL_CONNECTING_AFTER_MS, useSlowStart } from './slow-start';

afterEach(() => {
  vi.useRealTimers();
  react.set.mockReset();
});

describe('slow start', () => {
  it('turns slow after 3 s and back when the wait ends', () => {
    vi.useFakeTimers();
    useSlowStart(true);
    vi.advanceTimersByTime(STILL_CONNECTING_AFTER_MS - 1);
    expect(react.set).not.toHaveBeenCalledWith(true);
    vi.advanceTimersByTime(1);
    expect(react.set).toHaveBeenCalledWith(true);
    useSlowStart(false);
    expect(react.set).toHaveBeenLastCalledWith(false);
  });
  it('clears its timer when the screen goes', () => {
    vi.useFakeTimers();
    useSlowStart(true);
    react.cleanup?.();
    vi.advanceTimersByTime(STILL_CONNECTING_AFTER_MS);
    expect(react.set).not.toHaveBeenCalledWith(true);
  });
});
