import { describe, expect, it, vi } from 'vitest';

import { armSplashSafety, createSplashHandoff, SPLASH_SAFETY_MS } from './splash';

function handoff() {
  const calls: string[] = [];
  const hide = vi.fn(() => calls.push('hide'));
  const setOptions = vi.fn(() => calls.push('options'));
  return { calls, hide, setOptions, h: createSplashHandoff({ hide, setOptions }) };
}

describe('createSplashHandoff', () => {
  it('does not hide the splash before ready', () => {
    const { hide } = handoff();
    expect(hide).not.toHaveBeenCalled();
  });

  it('hides once with a straight cut, and a second ready does nothing', () => {
    const { h, hide, setOptions, calls } = handoff();
    expect(h.hidden()).toBe(false);
    h.ready();
    h.ready();
    expect(h.hidden()).toBe(true);
    expect(hide).toHaveBeenCalledTimes(1);
    expect(setOptions).toHaveBeenCalledTimes(1);
    expect(setOptions).toHaveBeenCalledWith({ duration: 0, fade: false });
    expect(calls).toEqual(['options', 'hide']);
  });

  it('still hides when setting the exit options throws', () => {
    const hide = vi.fn();
    const h = createSplashHandoff({
      hide,
      setOptions: () => {
        throw new Error('boom');
      },
    });
    expect(() => h.ready()).not.toThrow();
    expect(hide).toHaveBeenCalledTimes(1);
  });

  it('the safety cap hands off after 10 s if nothing else has', () => {
    const { h, hide } = handoff();
    let run: (() => void) | undefined;
    let after = 0;
    armSplashSafety(h, (fn, ms) => {
      run = fn;
      after = ms;
    });
    expect(after).toBe(SPLASH_SAFETY_MS);
    expect(hide).not.toHaveBeenCalled();
    run?.();
    expect(hide).toHaveBeenCalledTimes(1);
  });

  it('the safety cap does nothing after a real handoff', () => {
    const { h, hide } = handoff();
    let run: (() => void) | undefined;
    armSplashSafety(h, (fn) => {
      run = fn;
    });
    h.ready();
    run?.();
    expect(hide).toHaveBeenCalledTimes(1);
  });
});
