import type * as React from 'react';
import { beforeEach, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  states: [] as unknown[],
  at: 0,
  pins: { ready: true, ids: ['b'] },
  toggle: vi.fn(),
  feedback: vi.fn(),
  announce: vi.fn(),
  blur: undefined as (() => void) | undefined,
}));
vi.mock('react', async (importOriginal) => ({
  ...(await importOriginal<typeof React>()),
  useCallback: (fn: unknown) => fn,
  useRef: (initial: unknown) => (mocks.states[mocks.at++] ??= { current: initial }),
  useState: (initial: unknown) => {
    const i = mocks.at++;
    if (!(i in mocks.states)) mocks.states[i] = initial;
    const set = (next: unknown) => {
      mocks.states[i] =
        typeof next === 'function' ? (next as (now: unknown) => unknown)(mocks.states[i]) : next;
    };
    return [mocks.states[i], set];
  },
  useSyncExternalStore: () => mocks.pins,
}));
vi.mock('expo-router', () => ({
  useFocusEffect: (effect: () => () => void) => {
    mocks.blur = effect();
  },
}));
vi.mock('react-native', () => ({
  AccessibilityInfo: { announceForAccessibility: mocks.announce },
  useWindowDimensions: () => ({ fontScale: 1 }),
}));
vi.mock('@/agents/pins', () => ({ pinnedAgents: { toggle: mocks.toggle } }));
vi.mock('@/components/pin-menu-layout', () => ({ pinMenuLayout: (measured: unknown) => measured }));
vi.mock('@/platform/haptics', () => ({ playMenuFeedback: mocks.feedback }));

import { usePinMenu } from './use-pin-menu';

type Measured = (x: number, y: number, width: number, height: number) => void;
const view = (y: number, height: number) =>
  ({ measureInWindow: (done: Measured) => done(0, y, 390, height) }) as never;
const agent = { id: 'a', name: 'Hermes' };

const hook = usePinMenu;
function renderHook(listed = ['a', 'b']) {
  mocks.at = 0;
  return hook(listed);
}
function opened() {
  const pins = renderHook();
  pins.setBodyTop(150);
  pins.setFrame(view(-30, 760));
  pins.setRow('a', view(170, 84));
  pins.setRow('b', view(254, 84));
  pins.show(agent);
  return renderHook();
}

beforeEach(() => {
  mocks.states = [];
  vi.clearAllMocks();
});

it('opens by the row, measured inside the screen and under its header', () => {
  const pins = opened();
  expect(pins.open).toBe(true);
  expect(pins.menu).toMatchObject({
    agent,
    pinned: false,
    layout: { frame: { width: 390, height: 760 }, row: { y: 200, height: 84 }, top: 150 },
  });
  expect(mocks.feedback).toHaveBeenCalledOnce();
});

it('pins only once the menu has gone', () => {
  opened().choose();
  const pins = renderHook();
  expect(pins.open).toBe(false);
  expect(mocks.toggle).not.toHaveBeenCalled();
  pins.dismissed();
  expect(mocks.toggle).toHaveBeenCalledExactlyOnceWith('a');
  pins.dismissed();
  expect(mocks.toggle).toHaveBeenCalledOnce();
});

it('changes nothing when it is closed, the screen is left, or the agent goes', () => {
  opened().close();
  expect(renderHook().open).toBe(false);
  opened();
  mocks.blur?.();
  expect(renderHook().open).toBe(false);
  opened();
  renderHook(['b']);
  const pins = renderHook(['b']);
  expect(pins.open).toBe(false);
  pins.dismissed();
  expect(mocks.toggle).not.toHaveBeenCalled();
});

it('follows its row when the list moves, and stays closed when it is closed', () => {
  const pins = opened();
  pins.setRow('a', view(254, 84));
  pins.listMoved();
  expect(renderHook().menu?.layout).toMatchObject({ row: { y: 284 } });
  pins.close();
  renderHook().listMoved();
  expect(renderHook().open).toBe(false);
});

it('pins and unpins at once for the screen reader action, and says so', () => {
  const pins = renderHook();
  pins.toggle('a');
  pins.toggle('b');
  expect(mocks.toggle.mock.calls).toEqual([['a'], ['b']]);
  expect(mocks.announce.mock.calls).toEqual([['Pinned to top'], ['Unpinned']]);
});

it('does not open when a scroll starts while the row is measured', () => {
  const answers: Measured[] = [];
  const pins = renderHook();
  pins.setFrame(view(-30, 760));
  pins.setRow('a', { measureInWindow: (done: Measured) => answers.push(done) } as never);
  pins.show(agent);
  pins.close();
  answers[0]?.(0, 170, 390, 84);
  expect(answers).toHaveLength(1);
  expect(renderHook().open).toBe(false);
  expect(mocks.feedback).not.toHaveBeenCalled();
});
