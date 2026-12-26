import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const nav = vi.hoisted(() => ({ push: vi.fn(), replace: vi.fn(), dismissTo: vi.fn() }));
vi.mock('expo-router', () => ({ router: nav }));

import {
  againTarget,
  callScreenFocused,
  callScreenMounted,
  callScreenMove,
  leavesIdleCallScreen,
  OPENING_MS,
  openCallScreen,
} from './call-screen';

/** What the call screen registered in a test, undone after it. */
let registered: (() => void)[] = [];
const mount = () => {
  const undo = callScreenMounted();
  registered.push(undo);
  return undo;
};
const focus = () => {
  const undo = callScreenFocused();
  registered.push(undo);
  return undo;
};
const calls = () => ({
  push: nav.push.mock.calls,
  replace: nav.replace.mock.calls,
  dismissTo: nav.dismissTo.mock.calls,
});

beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
});
afterEach(() => {
  for (const undo of registered) undo();
  registered = [];
  // An open still in progress must not reach the next test.
  callScreenFocused()();
  vi.useRealTimers();
});

describe('callScreenMove', () => {
  it.each([
    [0, 0, 'open', 'push'],
    [0, 0, 'replace', 'replace'],
    [1, 1, 'open', 'none'],
    [1, 1, 'replace', 'none'],
    [1, 0, 'open', 'return'],
    [1, 0, 'replace', 'return'],
  ] as const)('mounted %i, focused %i, %s: %s', (mounted, focused, mode, move) => {
    expect(callScreenMove({ mounted, focused, mode })).toBe(move);
  });
});

describe('openCallScreen', () => {
  it('pushes the call screen, with no params', () => {
    openCallScreen();
    expect(calls()).toEqual({ push: [['/call']], replace: [], dismissTo: [] });
  });

  it('takes the place of the ring screen for an answered ring', () => {
    openCallScreen('replace');
    expect(calls()).toEqual({ push: [], replace: [['/call']], dismissTo: [] });
  });

  it('does nothing when the call screen is in front', () => {
    mount();
    focus();
    openCallScreen();
    openCallScreen('replace');
    expect(calls()).toEqual({ push: [], replace: [], dismissTo: [] });
  });

  it.each(['open', 'replace'] as const)('goes back to a covered call screen (%s)', (mode) => {
    mount();
    focus()();
    openCallScreen(mode);
    expect(calls()).toEqual({ push: [], replace: [], dismissTo: [['/call']] });
  });

  it('opens once when asked twice before the screen has mounted', () => {
    openCallScreen();
    openCallScreen();
    expect(calls()).toEqual({ push: [['/call']], replace: [], dismissTo: [] });
  });

  it('an answered ring is never held back, so its ring screen cannot stay up', () => {
    openCallScreen();
    openCallScreen('replace');
    expect(calls()).toEqual({ push: [['/call']], replace: [['/call']], dismissTo: [] });
  });

  it('opens again at once after the screen mounted and closed', () => {
    openCallScreen();
    mount()();
    openCallScreen();
    expect(nav.push).toHaveBeenCalledTimes(2);
  });

  it('returns again at once after the screen came to the front and was covered', () => {
    mount();
    openCallScreen();
    openCallScreen();
    expect(nav.dismissTo).toHaveBeenCalledTimes(1);
    focus()();
    openCallScreen();
    expect(nav.dismissTo).toHaveBeenCalledTimes(2);
  });

  it('an open that never landed blocks the next one only briefly', () => {
    openCallScreen();
    vi.advanceTimersByTime(OPENING_MS - 1);
    openCallScreen();
    expect(nav.push).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(1);
    openCallScreen();
    expect(nav.push).toHaveBeenCalledTimes(2);
  });

  it('counts go back to zero, and undoing twice counts once', () => {
    const unmountFirst = mount();
    const unmountSecond = mount();
    const blur = focus();
    blur();
    blur();
    unmountFirst();
    unmountFirst();
    openCallScreen();
    // The second screen is still there.
    expect(nav.dismissTo).toHaveBeenCalledTimes(1);
    unmountSecond();
    vi.advanceTimersByTime(OPENING_MS);
    openCallScreen();
    expect(nav.push).toHaveBeenCalledTimes(1);
  });
});

it('only an idle call screen leaves by itself', () => {
  expect(leavesIdleCallScreen('IDLE')).toBe(true);
  for (const status of [
    'PREPARING',
    'CONNECTING',
    'LISTENING',
    'RECONNECTING',
    'ENDING',
    'ENDED',
    'FAILED',
  ] as const)
    expect(leavesIdleCallScreen(status)).toBe(false);
});

describe('againTarget', () => {
  it('calls the same agent by the name the call had', () => {
    expect(againTarget({ agentId: 'agt_1', name: 'Indo' }, 'Renamed')).toEqual({
      request: { agent_id: 'agt_1' },
      name: 'Indo',
    });
  });

  it('names an unnamed agent from the agent list, or not at all', () => {
    expect(againTarget({ agentId: 'agt_1' }, 'Hermes')).toEqual({
      request: { agent_id: 'agt_1' },
      name: 'Hermes',
    });
    expect(againTarget({ agentId: 'agt_1', name: ' ' }, undefined)).toEqual({
      request: { agent_id: 'agt_1' },
    });
  });

  it('calls the test line again without an agent', () => {
    expect(againTarget({}, undefined)).toEqual({ request: {} });
    expect(againTarget(undefined, undefined)).toEqual({ request: {} });
  });

  it('calls the Twring guide again', () => {
    expect(againTarget({ agentId: 'agt_demo', name: 'Twring guide' }, undefined)).toEqual({
      request: { agent_id: 'agt_demo' },
      name: 'Twring guide',
    });
  });
});
