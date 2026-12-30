import { isValidElement, type ReactElement, type ReactNode } from 'react';
import type * as ReactModule from 'react';
import { beforeEach, expect, it, vi } from 'vitest';

const hooks = vi.hoisted(() => ({
  slots: [] as unknown[],
  cursor: 0,
  effects: [] as { run: () => unknown; deps?: unknown[] }[],
  deps: [] as (unknown[] | undefined)[],
  live: false,
  player: undefined as undefined | Record<string, ReturnType<typeof vi.fn>>,
}));
vi.mock('react', async (original) => {
  const slot = <T,>(make: () => T): T => {
    const at = hooks.cursor++;
    if (!(at in hooks.slots)) hooks.slots[at] = make();
    return hooks.slots[at] as T;
  };
  return {
    ...(await original<typeof ReactModule>()),
    useCallback: (fn: unknown) => fn,
    useRef: (current: unknown) => slot(() => ({ current })),
    useEffect: (run: () => unknown, deps?: unknown[]) => hooks.effects.push({ run, deps }),
    useState: (initial: unknown) => {
      const box = slot(() => ({ value: initial }));
      return [box.value, (next: unknown) => (box.value = next)];
    },
    useReducer: (reducer: (s: unknown, a: unknown) => unknown, initial: unknown) => {
      const box = slot(() => ({ value: initial }));
      return [box.value, (action: unknown) => (box.value = reducer(box.value, action))];
    },
  };
});
vi.mock('expo-audio', () => ({
  setAudioModeAsync: () => Promise.resolve(),
  createAudioPlayer: vi.fn(() => {
    hooks.player = {
      play: vi.fn(),
      pause: vi.fn(),
      remove: vi.fn(),
      addListener: vi.fn(),
      setPlaybackRate: vi.fn(),
    };
    return hooks.player;
  }),
}));
vi.mock('react-native', () => ({
  ActivityIndicator: 'ActivityIndicator',
  Pressable: 'Pressable',
  StyleSheet: { create: (styles: unknown) => styles },
  Text: 'Text',
  View: 'View',
}));
vi.mock('@/theme/tokens', () => ({
  usePalette: () => ({}),
  type: new Proxy({}, { get: () => ({ fontSize: 0 }) }),
}));
vi.mock('@/theme/fonts', () => ({ font: {} }));
vi.mock('@/components/BackSwipe', () => ({ NoBackSwipe: 'NoBackSwipe' }));
vi.mock('@/components/Icon', () => ({ Icon: 'Icon' }));
vi.mock('@/api', () => ({
  twringApi: () => ({ messageSpeechUrl: () => Promise.resolve({ uri: 'https://x', headers: {} }) }),
}));
vi.mock('@/platform/secure-store', () => ({
  secureStore: {
    getItemAsync: () => Promise.resolve(null),
    setItemAsync: () => Promise.resolve(),
  },
}));
vi.mock('@/call/call-live', () => ({ isCallLive: () => hooks.live }));

import { createAudioPlayer } from 'expo-audio';
import { ListenButton } from './ListenButton';

type Props = Record<string, unknown> & { children?: ReactNode };
function elements(node: ReactNode): ReactElement<Props>[] {
  if (Array.isArray(node)) return node.flatMap(elements);
  if (!isValidElement<Props>(node)) return [];
  return [node, ...elements(node.props.children)];
}
/** Draws, then runs the effects whose dependencies changed. The unmount effect is left out. */
function draw(props: { playRequest?: number; autoPlay?: boolean } = {}) {
  hooks.cursor = 0;
  hooks.effects = [];
  const tree = elements(ListenButton({ agentId: 'a', messageId: 'm', name: 'Hermes', ...props }));
  hooks.effects.slice(1).forEach(({ run, deps }, index) => {
    const before = hooks.deps[index];
    hooks.deps[index] = deps;
    if (!before || !deps?.every((dep, i) => Object.is(dep, before[i]))) run();
  });
  return tree;
}
const settle = async () => {
  for (let i = 0; i < 40; i++) await Promise.resolve();
};
const words = (tree: ReactElement<Props>[]) =>
  tree.filter((e) => e.type === 'Text').map((e) => e.props.children);
const press = (tree: ReactElement<Props>[], word: string) =>
  (
    tree.find((e) => e.type === 'Pressable' && words(elements(e)).includes(word))!.props
      .onPress as () => void
  )();

beforeEach(() => {
  hooks.slots = [];
  hooks.deps = [];
  hooks.live = false;
  vi.mocked(createAudioPlayer).mockClear();
});

it('draws nothing until Listen is chosen, then plays', async () => {
  expect(draw()).toEqual([]);
  draw({ playRequest: 1 });
  expect(words(draw({ playRequest: 1 }))).toEqual(['Loading…']);
  await settle();
  expect(createAudioPlayer).toHaveBeenCalledTimes(1);
  expect(hooks.player!.play).toHaveBeenCalledTimes(1);
});

it('chosen again while it is on, it carries on; Stop puts it away', async () => {
  draw();
  draw({ playRequest: 1 });
  await settle();
  draw({ playRequest: 2 });
  await settle();
  expect(createAudioPlayer).toHaveBeenCalledTimes(1);
  expect(hooks.player!.pause).not.toHaveBeenCalled();
  press(draw({ playRequest: 2 }), 'Loading…');
  expect(hooks.player!.remove).toHaveBeenCalled();
  expect(draw({ playRequest: 2 })).toEqual([]);
});

it('a row drawn anew does not play an old choice', async () => {
  draw({ playRequest: 3 });
  await settle();
  expect(createAudioPlayer).not.toHaveBeenCalled();
});

it('still plays by itself when asked to', async () => {
  draw({ autoPlay: true });
  await settle();
  expect(createAudioPlayer).toHaveBeenCalledTimes(1);
});

it('says why it could not play, with Try again and Close', async () => {
  hooks.live = true;
  draw();
  draw({ playRequest: 1 });
  await settle();
  const failed = draw({ playRequest: 1 });
  expect(words(failed)).toEqual(expect.arrayContaining(['Try again', 'Close']));
  press(failed, 'Close');
  expect(draw({ playRequest: 1 })).toEqual([]);
  draw({ playRequest: 2 });
  await settle();
  hooks.live = false;
  press(draw({ playRequest: 2 }), 'Try again');
  await settle();
  expect(createAudioPlayer).toHaveBeenCalledTimes(1);
});
