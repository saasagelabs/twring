import type { ReactElement, ReactNode } from 'react';
import type * as React from 'react';
import { beforeEach, expect, it, vi } from 'vitest';

const presence = vi.hoisted(() => ({
  mounted: true,
  reducedMotion: false,
  progress: { value: 0 },
}));
vi.mock('react', async (importOriginal) => ({
  ...(await importOriginal<typeof React>()),
  useRef: (current: unknown) => ({ current }),
}));
vi.mock('react-native', () => ({
  Pressable: 'Pressable',
  StyleSheet: { create: (styles: unknown) => styles, absoluteFill: {} },
  Text: 'Text',
  View: 'View',
}));
vi.mock('react-native-reanimated', () => ({
  default: { View: 'AnimatedView' },
  useAnimatedStyle: (style: () => unknown) => style(),
}));
vi.mock('./Icon', () => ({ Icon: 'Icon' }));
vi.mock('./menu-surface', () => ({ menuSurface: {}, useMenuPresence: () => presence }));
vi.mock('@/theme/tokens', () => ({ callPalette: { scrimSoft: 'scrim' } }));

import { PinMenu } from './PinMenu';

type Element = ReactElement<Record<string, unknown> & { children?: ReactNode }>;
function all(node: ReactNode): Element[] {
  if (Array.isArray(node)) return node.flatMap(all);
  if (node === null || typeof node !== 'object' || !('props' in node)) return [];
  const element = node as Element;
  // The pieces around the menu are a component of their own.
  if (typeof element.type === 'function')
    return all((element.type as (props: unknown) => ReactNode)(element.props));
  return [element, ...all(element.props.children)];
}
const flat = (style: unknown) =>
  Object.assign({}, ...[style].flat(3).filter(Boolean)) as Record<string, unknown>;

const onChoose = vi.fn();
const onClose = vi.fn();
const show = (props: Partial<Parameters<typeof PinMenu>[0]> = {}) =>
  all(
    PinMenu({
      visible: true,
      layout: {
        side: 'below',
        region: { top: 292, height: 460, right: 22 },
        width: 236,
        row: { top: 200, height: 84 },
      },
      name: 'Hermes',
      pinned: false,
      onChoose,
      onClose,
      onDismiss: () => undefined,
      ...props,
    }),
  );
const item = (tree: Element[]) => tree.find((e) => e.props.accessibilityRole === 'menuitem');

beforeEach(() => {
  presence.mounted = true;
  presence.reducedMotion = false;
  vi.clearAllMocks();
});

it('offers one choice: pin, or unpin for a pinned agent', () => {
  const pin = show();
  expect(pin.find((e) => e.type === 'Text')?.props.children).toBe('Pin to top');
  expect(pin.find((e) => e.type === 'Icon')?.props.name).toBe('pin');
  expect(item(pin)?.props.accessibilityLabel).toBe('Pin Hermes to top');
  const unpin = show({ pinned: true });
  expect(unpin.find((e) => e.type === 'Text')?.props.children).toBe('Unpin');
  expect(unpin.find((e) => e.type === 'Icon')?.props.name).toBe('pinOff');
  expect(item(unpin)?.props.accessibilityLabel).toBe('Unpin Hermes');
  expect(pin.filter((e) => e.props.accessibilityRole === 'menuitem')).toHaveLength(1);
  (item(pin)?.props.onPress as () => void)();
  expect(onChoose).toHaveBeenCalledOnce();
});

it('closes from the first touch anywhere else, the bright row included', () => {
  const outside = show().filter((e) => e.props.onPressIn !== undefined);
  expect(outside.map((e) => flat(e.props.style))).toMatchObject([
    { top: 0, height: 200, backgroundColor: 'scrim' },
    { top: 200, height: 84 },
    { top: 284, bottom: 0, backgroundColor: 'scrim' },
  ]);
  expect(flat(outside[1]?.props.style).backgroundColor).toBeUndefined();
  for (const piece of outside) (piece.props.onPressIn as () => void)();
  expect(onClose).toHaveBeenCalledTimes(3);
  // A screen reader has one way out, on the row itself.
  expect(outside.map((e) => e.props.accessible)).toEqual([false, undefined, false]);
  expect(outside[1]?.props.accessibilityLabel).toBe('Close menu');
  (outside[1]?.props.onPress as () => void)();
  expect(onClose).toHaveBeenCalledTimes(4);
});

it('gives touches back to the list while it fades, then is gone', () => {
  expect(show()[0]?.props.pointerEvents).toBe('auto');
  expect(show({ visible: false })[0]?.props.pointerEvents).toBe('none');
  presence.mounted = false;
  expect(show({ visible: false })).toEqual([]);
});

it('only fades with reduced motion', () => {
  const moves = () =>
    show()
      .filter((e) => e.type === 'AnimatedView')
      .map((e) => flat(e.props.style).transform)
      .find((transform) => transform !== undefined);
  expect(moves()).toHaveLength(2);
  presence.reducedMotion = true;
  expect(moves()).toEqual([]);
});
