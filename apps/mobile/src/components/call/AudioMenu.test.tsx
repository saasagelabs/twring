import type { ReactElement, ReactNode } from 'react';
import type * as React from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

type Element = ReactElement<Record<string, unknown> & { children?: ReactNode }>;
interface Effect {
  run: () => (() => void) | undefined;
  deps: unknown[];
  clean?: (() => void) | undefined;
}

// One render at a time, called as a plain function: state and effects are kept here by order.
const hooks = vi.hoisted(() => ({
  states: [] as unknown[],
  at: 0,
  effects: [] as unknown[],
  live: [] as unknown[],
  reduced: false,
  back: undefined as (() => boolean) | undefined,
  removed: 0,
  focused: [] as unknown[],
}));

vi.mock('react', async (importOriginal) => ({
  ...(await importOriginal<typeof React>()),
  useState: (initial: unknown) => {
    const i = hooks.at++;
    if (!(i in hooks.states)) hooks.states[i] = initial;
    return [hooks.states[i], (next: unknown) => void (hooks.states[i] = next)];
  },
  useRef: (initial: unknown) => {
    const i = hooks.at++;
    hooks.states[i] ??= { current: initial };
    return hooks.states[i];
  },
  useEffect: (run: unknown, deps: unknown) => void hooks.effects.push({ run, deps }),
}));
vi.mock('react-native', () => ({
  AccessibilityInfo: {
    sendAccessibilityEvent: (target: unknown, event: string) => hooks.focused.push([target, event]),
  },
  BackHandler: {
    addEventListener: (_: string, handler: () => boolean) => {
      hooks.back = handler;
      return { remove: () => void (hooks.removed += 1) };
    },
  },
  Pressable: 'Pressable',
  ScrollView: 'ScrollView',
  StyleSheet: { create: (styles: unknown) => styles, absoluteFill: { position: 'absolute' } },
  Text: 'Text',
  View: 'View',
}));
vi.mock('react-native-reanimated', () => ({
  default: { View: 'AnimatedView' },
  useAnimatedStyle: (style: () => unknown) => style(),
  useReducedMotion: () => hooks.reduced,
  useSharedValue: (value: number) => (hooks.states[hooks.at++] ??= { value }),
  withTiming: (to: number) => to,
}));
vi.mock('@/components/CallControl', () => ({ CallControl: 'CallControl' }));
vi.mock('@/components/Icon', () => ({ Icon: 'Icon' }));
vi.mock('@/call/audio-routes', () => import('../../call/audio-routes'));
vi.mock('@/theme/tokens', () => ({
  callPalette: { accent: 'accent', onAccent: 'on-accent' },
  cutEdge: 'edge',
  menuShadow: 'shadow',
  radius: {},
  space: {},
  type: {},
}));

import { AudioMenu, AudioMenuRows } from './AudioMenu';

function all(node: ReactNode): Element[] {
  if (Array.isArray(node)) return node.flatMap(all);
  if (node === null || typeof node !== 'object' || !('props' in node)) return [];
  const element = node as Element;
  return [element, ...all(element.props.children)];
}
const flat = (style: unknown): Record<string, unknown> =>
  Object.assign({}, ...[style].flat(3).filter(Boolean)) as Record<string, unknown>;
const words = (node: ReactNode) =>
  all(node)
    .filter((e) => e.type === 'Text')
    .map((e) => ([e.props.children].flat() as string[]).join(''));

const rows = (props: Partial<Parameters<typeof AudioMenuRows>[0]> = {}) =>
  AudioMenuRows({
    outputs: ['bluetooth', 'speaker', 'earpiece'],
    current: 'speaker',
    onChoose: () => undefined,
    ...props,
  });
const role = (node: ReactNode, name: string) =>
  all(node).filter((e) => e.props.accessibilityRole === name);
const rowStyle = (e: Element | undefined, pressed = false) =>
  flat((e?.props.style as (state: { pressed: boolean }) => unknown)({ pressed }));

it('lists every output in the order given, under one named group', () => {
  expect(words(rows())).toEqual(['Bluetooth', 'Speaker', 'Phone']);
  expect(role(rows(), 'radiogroup')[0]?.props.accessibilityLabel).toBe('Audio output');
});

it('fills only the output in use with the Twring colour', () => {
  const [bluetooth, speaker, phone] = role(rows(), 'radio');
  expect(speaker?.props.accessibilityState).toEqual({ checked: true });
  expect(rowStyle(speaker).backgroundColor).toBe('accent');
  expect(all(speaker).find((e) => e.type === 'Icon')?.props).toMatchObject({
    name: 'volume',
    color: 'on-accent',
  });
  for (const other of [bluetooth, phone]) {
    expect(other?.props.accessibilityState).toEqual({ checked: false });
    expect(rowStyle(other).backgroundColor).toBe('transparent');
  }
});

it('chooses the row that was pressed', () => {
  const onChoose = vi.fn();
  (role(rows({ onChoose }), 'radio')[2]?.props.onPress as () => void)();
  expect(onChoose).toHaveBeenCalledExactlyOnceWith('earpiece');
});

it('says it is looking while no output is known', () => {
  const empty = rows({ outputs: [], current: undefined });
  expect(words(empty)).toEqual(['Looking for audio outputs…']);
  expect(role(empty, 'radio')).toHaveLength(0);
});

it('ends with Bluetooth & more only where it is offered', () => {
  expect(role(rows(), 'button')).toHaveLength(0);
  const onMore = vi.fn();
  const iphone = rows({ outputs: ['speaker', 'earpiece'], onMore });
  expect(words(iphone)).toEqual(['Speaker', 'Phone', 'Bluetooth & more']);
  const more = role(iphone, 'button')[0];
  expect(more?.props.accessibilityLabel).toBe('Bluetooth and more');
  (more?.props.onPress as () => void)();
  expect(onMore).toHaveBeenCalledOnce();
});

const layout = {
  region: { top: 55, height: 500, right: 24 },
  width: 236,
  button: { left: 284, top: 662, width: 72 },
};
const row = {};
let onClose = vi.fn();
let onDismiss = vi.fn();

const focusRef = { current: row } as never;

/** One render and its effects. */
function show(visible: boolean): ReactElement | null {
  const render = () => {
    hooks.at = 0;
    hooks.effects = [];
    return AudioMenu({
      visible,
      layout,
      icon: 'volume',
      focusRef,
      onClose,
      onDismiss,
      children: null,
    });
  };
  // Twice, as React does when a render sets its own state.
  render();
  const tree = render();
  // Only the effects whose dependencies changed, as React does.
  (hooks.effects as Effect[]).forEach((next, i) => {
    const last = hooks.live[i] as Effect | undefined;
    if (last?.deps.every((dep, k) => Object.is(dep, next.deps[k]))) return;
    last?.clean?.();
    hooks.live[i] = { ...next, clean: next.run() };
  });
  return tree;
}

beforeEach(() => {
  vi.useFakeTimers();
  Object.assign(hooks, {
    states: [],
    live: [],
    reduced: false,
    back: undefined,
    removed: 0,
    focused: [],
  });
  onClose = vi.fn();
  onDismiss = vi.fn();
});
afterEach(() => vi.useRealTimers());

it('is not there until it opens, and never reports leaving before it was open', () => {
  expect(show(false)).toBeNull();
  vi.runAllTimers();
  expect(onDismiss).not.toHaveBeenCalled();
});

it('traps the screen reader and starts it on the output in use', () => {
  const root = all(show(true))[0];
  expect(root?.props).toMatchObject({ accessibilityViewIsModal: true, pointerEvents: 'auto' });
  (root?.props.onAccessibilityEscape as () => void)();
  expect(onClose).toHaveBeenCalledOnce();
  expect(hooks.focused).toEqual([]);
  vi.advanceTimersByTime(180);
  expect(hooks.focused).toEqual([[row, 'focus']]);
});

it('closes from a tap outside, the Audio button and Android back', () => {
  const tree = all(show(true));
  const scrim = tree.find((e) => e.type === 'Pressable');
  // Out of the way of screen readers on both phones: they use the Audio button.
  expect(scrim?.props).toMatchObject({
    accessible: false,
    focusable: false,
    importantForAccessibility: 'no',
  });
  (scrim?.props.onPress as () => void)();
  const button = tree.find((e) => e.type === 'CallControl');
  expect(button?.props).toMatchObject({
    variant: 'accent',
    label: 'Audio',
    accessibilityLabel: 'Close audio menu',
  });
  (button?.props.onPress as () => void)();
  expect(hooks.back?.()).toBe(true);
  expect(onClose).toHaveBeenCalledTimes(3);
});

it('lets taps through while it fades, then leaves and says so once', () => {
  show(true);
  const fading = show(false);
  expect(all(fading)[0]?.props.pointerEvents).toBe('none');
  expect(hooks.removed).toBe(1);
  expect(onDismiss).not.toHaveBeenCalled();
  vi.advanceTimersByTime(200);
  expect(onDismiss).toHaveBeenCalledOnce();
  expect(show(false)).toBeNull();
  vi.runAllTimers();
  expect(onDismiss).toHaveBeenCalledOnce();
});

it('leaves on time while the call screen renders again', () => {
  show(true);
  show(false);
  vi.advanceTimersByTime(80);
  show(false);
  vi.advanceTimersByTime(40);
  expect(onDismiss).toHaveBeenCalledOnce();
});

it('stays when it is opened again during the fade', () => {
  show(true);
  show(false);
  vi.advanceTimersByTime(60);
  show(true);
  vi.runAllTimers();
  expect(onDismiss).not.toHaveBeenCalled();
  expect(show(true)).not.toBeNull();
});

it('only fades with reduced motion, and shows no scroll bar', () => {
  hooks.reduced = true;
  const tree = all(show(true));
  const menu = tree.find((e) => flat(e.props.style).width === 236);
  expect(flat(menu?.props.style).transform).toEqual([]);
  expect(tree.find((e) => e.type === 'ScrollView')?.props.showsVerticalScrollIndicator).toBe(false);
});
