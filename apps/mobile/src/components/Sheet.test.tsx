import { Children, isValidElement, type ReactElement, type ReactNode } from 'react';
import type * as ReactModule from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

interface Gesture {
  dx: number;
  dy: number;
  vy: number;
}
type Pan = Record<string, (event: unknown, gesture: Gesture) => unknown>;
const pans = vi.hoisted(() => [] as unknown[]);
vi.mock('react', async (importOriginal) => ({
  ...(await importOriginal<typeof ReactModule>()),
  useEffect: () => undefined,
  useMemo: (make: () => unknown) => make(),
}));
vi.mock('react-native', () => ({
  StyleSheet: { create: (styles: unknown) => styles },
  PanResponder: {
    create: (config: unknown) => {
      pans.push(config);
      return { panHandlers: { onStartShouldSetResponder: 'pan' } };
    },
  },
  Modal: 'Modal',
  Pressable: 'Pressable',
  ScrollView: 'ScrollView',
  Text: 'Text',
  View: 'View',
}));
vi.mock('react-native-reanimated', () => ({
  default: { View: 'Animated.View' },
  useAnimatedStyle: () => ({}),
  useReducedMotion: () => false,
  useSharedValue: (value: number) => ({ value, set: () => undefined }),
  withTiming: (value: number) => value,
}));
vi.mock('@/theme/fonts', () => ({ font: {} }));
vi.mock('@/theme/tokens', () => ({
  radius: {},
  type: { headline: {} },
  callPalette: {},
  usePalette: () => ({}),
}));

import { Sheet } from './Sheet';

type El = ReactElement<Record<string, unknown> & { children?: ReactNode }>;
const all = (node: ReactNode): El[] =>
  Children.toArray(node).flatMap((child) =>
    isValidElement(child) ? [child as El, ...all((child as El).props.children)] : [],
  );
const onClose = vi.fn();
const draw = (swipeToClose?: boolean) =>
  all(Sheet({ visible: true, title: 'T', onClose, swipeToClose, children: null }));
const scroll = (nodes: El[]) => nodes.find((n) => n.type === 'ScrollView')!;

beforeEach(() => {
  pans.length = 0;
  onClose.mockClear();
});

it('the other sheets have no swipe', () => {
  expect(scroll(draw()).props.onScrollEndDrag).toBeUndefined();
  expect(pans).toHaveLength(0);
});

describe('swipeToClose', () => {
  it('a swipe down on the handle closes; a short one, or one to the side, does not', () => {
    draw(true);
    const pan = pans[0] as Pan;
    expect(pan.onMoveShouldSetPanResponder(null, { dx: 40, dy: 10, vy: 0 })).toBe(false);
    expect(pan.onMoveShouldSetPanResponder(null, { dx: 2, dy: 10, vy: 0 })).toBe(true);
    pan.onPanResponderRelease(null, { dx: 0, dy: 30, vy: 0.1 });
    expect(onClose).not.toHaveBeenCalled();
    pan.onPanResponderRelease(null, { dx: 0, dy: 90, vy: 0.1 });
    expect(onClose).toHaveBeenCalledOnce();
  });

  it('an iPhone pull past the top of the text closes; ordinary scrolling does not', () => {
    const end = scroll(draw(true)).props.onScrollEndDrag as (e: unknown) => void;
    end({ nativeEvent: { contentOffset: { y: 300 } } });
    end({ nativeEvent: { contentOffset: { y: -20 } } });
    expect(onClose).not.toHaveBeenCalled();
    end({ nativeEvent: { contentOffset: { y: -90 } } });
    expect(onClose).toHaveBeenCalledOnce();
  });

  it('Android Back closes', () => {
    const modal = Sheet({ visible: true, onClose, swipeToClose: true, children: null }) as El;
    (modal.props.onRequestClose as () => void)();
    expect(onClose).toHaveBeenCalledOnce();
  });
});
