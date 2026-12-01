import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ReactElement } from 'react';
import type * as ReactModule from 'react';

const harness = vi.hoisted(() => {
  const active: { kind: string } = { kind: 'hosted' };
  const effects: (() => void)[] = [];
  return { values: [] as unknown[], cursor: 0, active, effects, announce: vi.fn(), os: 'ios' };
});
vi.mock('react', async (importOriginal) => {
  const actual = await importOriginal<typeof ReactModule>();
  return {
    ...actual,
    useState: (initial: unknown) => {
      const index = harness.cursor++;
      if (index >= harness.values.length) harness.values[index] = initial;
      return [
        harness.values[index],
        (next: unknown) => {
          harness.values[index] =
            typeof next === 'function'
              ? (next as (value: unknown) => unknown)(harness.values[index])
              : next;
        },
      ];
    },
    useRef: (initial: unknown) => ({ current: initial }),
    useEffect: (effect: () => void) => {
      harness.effects.push(effect);
    },
  };
});
vi.mock('react-native', () => ({
  AccessibilityInfo: { announceForAccessibility: harness.announce },
  Platform: {
    get OS() {
      return harness.os;
    },
  },
  Pressable: 'Pressable',
  View: 'View',
  Text: 'Text',
  StyleSheet: { create: (value: unknown) => value },
}));
vi.mock('react-native-svg', () => ({ default: 'Svg', Path: 'Path' }));
vi.mock('@/servers/active', () => ({ useActiveServer: () => harness.active }));
vi.mock('@/theme/tokens', () => ({
  radius: new Proxy({}, { get: () => 0 }),
  type: new Proxy({}, { get: () => ({ fontSize: 0 }) }),
  usePalette: () => ({
    accent: 'cyan',
    textPrimary: 'white',
    border: 'gray',
    surface: 'black',
    surfaceRaised: 'gray',
    textSecondary: 'silver',
    danger: 'red',
  }),
  space: { xs: 4, sm: 8, md: 12 },
}));
vi.mock('@/components/Field', () => ({ Field: 'Field' }));
vi.mock('@/components/GhostButton', () => ({ GhostButton: 'GhostButton' }));

import { CallFeedback } from './CallFeedback';

type Sender = Parameters<typeof CallFeedback>[0]['sender'];
const render = (
  props: { sender: Sender } = {
    sender: { update: vi.fn(), send: vi.fn(() => Promise.resolve(true)), leave: vi.fn() },
  },
) => {
  harness.cursor = 0;
  return CallFeedback(props);
};
type ElementProps = Record<string, unknown> & { onPress?: () => void };
function find(
  node: unknown,
  predicate: (props: ElementProps) => boolean,
): ReactElement<ElementProps> | undefined {
  if (!node || typeof node !== 'object' || !('props' in node)) return undefined;
  const element = node as ReactElement<ElementProps>;
  if (predicate(element.props)) return element;
  const children = element.props.children;
  for (const child of Array.isArray(children) ? children : [children]) {
    const match = find(child, predicate);
    if (match) return match;
  }
  return undefined;
}
const byLabel = (node: unknown, label: string) =>
  find(node, (props) => props.accessibilityLabel === label || props.label === label);

beforeEach(() => {
  harness.values = [];
  harness.cursor = 0;
  harness.active = { kind: 'hosted' };
  harness.effects = [];
  harness.announce.mockClear();
  harness.os = 'ios';
});

describe('CallFeedback', () => {
  it('shows the issues only after a low rating and feeds the sender', () => {
    const update = vi.fn();
    const sender = { update, send: vi.fn(() => Promise.resolve(true)), leave: vi.fn() };
    let tree = render({ sender });
    expect(byLabel(tree, 'Cut me off')).toBeUndefined();
    byLabel(tree, '2 stars')?.props.onPress?.();
    tree = render({ sender });
    expect(byLabel(tree, 'Cut me off')).toBeDefined();
    expect(update).toHaveBeenLastCalledWith({ rating: 2, issues: [], note: '' });
  });

  it('hides the issues again after four or five stars', () => {
    const sender = { update: vi.fn(), send: vi.fn(() => Promise.resolve(true)), leave: vi.fn() };
    byLabel(render({ sender }), '2 stars')?.props.onPress?.();
    byLabel(render({ sender }), 'Slow replies')?.props.onPress?.();
    expect(sender.update).toHaveBeenLastCalledWith({ rating: 2, issues: ['slow'], note: '' });
    byLabel(render({ sender }), '5 stars')?.props.onPress?.();
    expect(byLabel(render({ sender }), 'Slow replies')).toBeUndefined();
    expect(sender.update).toHaveBeenLastCalledWith({ rating: 5, issues: [], note: '' });
  });

  it('shows Send rating only once a star is picked, and no Skip', () => {
    const sender = { update: vi.fn(), send: vi.fn(() => Promise.resolve(true)), leave: vi.fn() };
    expect(byLabel(render({ sender }), 'Send rating')).toBeUndefined();
    byLabel(render({ sender }), '4 stars')?.props.onPress?.();
    expect(byLabel(render({ sender }), 'Send rating')).toBeDefined();
    expect(byLabel(render({ sender }), 'Skip')).toBeUndefined();
  });

  it('Send rating sends now, then thanks and locks the stars', async () => {
    const sender = { update: vi.fn(), send: vi.fn(() => Promise.resolve(true)), leave: vi.fn() };
    byLabel(render({ sender }), '5 stars')?.props.onPress?.();
    byLabel(render({ sender }), 'Send rating')?.props.onPress?.();
    expect(sender.send).toHaveBeenCalledTimes(1);
    await Promise.resolve();
    const tree = render({ sender });
    expect(byLabel(tree, 'Send rating')).toBeUndefined();
    expect(find(tree, (props) => props.children === 'Thanks, your rating was sent.')).toBeDefined();
    expect(byLabel(tree, '5 stars')?.props.disabled).toBe(true);
    byLabel(tree, '1 star')?.props.onPress?.();
    expect(sender.update).toHaveBeenCalledTimes(1);
  });

  it('a failed Send says so and can be pressed again', async () => {
    const sender = { update: vi.fn(), send: vi.fn(() => Promise.resolve(false)), leave: vi.fn() };
    byLabel(render({ sender }), '3 stars')?.props.onPress?.();
    byLabel(render({ sender }), 'Send rating')?.props.onPress?.();
    await Promise.resolve();
    const tree = render({ sender });
    expect(
      find(tree, (props) => String(props.children).startsWith("Couldn't send your rating")),
    ).toBeDefined();
    byLabel(tree, 'Send rating')?.props.onPress?.();
    expect(sender.send).toHaveBeenCalledTimes(2);
  });

  it('announces the reveal on iOS and uses a live region for it', () => {
    const sender = { update: vi.fn(), send: vi.fn(() => Promise.resolve(true)), leave: vi.fn() };
    byLabel(render({ sender }), '2 stars')?.props.onPress?.();
    harness.effects = [];
    const tree = render({ sender });
    harness.effects.forEach((effect) => effect());
    expect(harness.announce).toHaveBeenCalledTimes(1);
    expect(find(tree, (props) => props.accessibilityLiveRegion === 'polite')).toBeDefined();
  });

  it('does not announce before a low rating or on Android', () => {
    harness.effects = [];
    render();
    harness.effects.forEach((effect) => effect());
    expect(harness.announce).not.toHaveBeenCalled();
    byLabel(render(), '2 stars')?.props.onPress?.();
    harness.os = 'android';
    harness.effects = [];
    render();
    harness.effects.forEach((effect) => effect());
    expect(harness.announce).not.toHaveBeenCalled();
  });

  it('shows no rating prompt on your own server', () => {
    harness.active = { kind: 'selfhost' };
    expect(render()).toBeNull();
  });
});
