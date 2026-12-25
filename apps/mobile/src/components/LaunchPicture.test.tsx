import { Children, isValidElement, type ReactElement, type ReactNode } from 'react';
import type * as ReactModule from 'react';
import { beforeEach, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  cap: undefined as (() => void) | undefined,
  capMs: 0,
  masked: false,
}));

vi.mock('react', async (importOriginal) => {
  const actual = await importOriginal<typeof ReactModule>();
  return {
    ...actual,
    useCallback: (run: unknown) => run,
    useRef: (current: unknown) => ({ current }),
    useEffect: (run: () => void) => run(),
    useState: () => [mocks.masked, (next: boolean) => (mocks.masked = next)],
  };
});
vi.mock('react-native', () => ({
  StyleSheet: { create: (s: unknown) => s, absoluteFill: 'fill' },
  Image: 'Image',
  View: 'View',
}));
vi.mock('react-native-reanimated', () => ({ default: { View: 'AnimatedView' } }));
vi.mock('expo-linear-gradient', () => ({ LinearGradient: 'LinearGradient' }));
vi.mock('@/startup/launch', () => import('../startup/launch'));
vi.mock('@/theme/tokens', () => ({ launchLight: ['a', 'b', 'c', 'd'] }));
vi.mock('../../assets/images/launch-stencil.png', () => ({ default: 'stencil' }));
vi.mock('../../assets/images/splash-icon.png', () => ({ default: 'splash' }));

import { LAUNCH_PICTURES_CAP_MS } from '../startup/launch';
import { LaunchPicture } from './LaunchPicture';

type El = ReactElement<Record<string, unknown> & { children?: ReactNode }>;
const all = (node: ReactNode): El[] =>
  Children.toArray(node).flatMap((c) =>
    isValidElement(c) ? [c as El, ...all((c as El).props.children)] : [],
  );
const pictures = (tree: El[]) => tree.filter((n) => n.type === 'Image');
const load = (picture: El | undefined) => (picture?.props.onLoadEnd as () => void)();

beforeEach(() => {
  mocks.cap = undefined;
  mocks.masked = false;
  vi.spyOn(globalThis, 'setTimeout').mockImplementation(((run: () => void, ms: number) => {
    mocks.cap = run;
    mocks.capMs = ms;
    return 0;
  }) as never);
});

it('lays the light between the logo and its stencil', () => {
  const tree = all(LaunchPicture({ size: 264, onShown: vi.fn(), light: {} }));
  const order = tree.flatMap((n) =>
    n.type === 'Image' ? [n.props.source] : n.type === 'LinearGradient' ? ['light'] : [],
  );
  expect(order).toEqual(['splash', 'light', 'stencil']);
});

it('keeps the light dark until its stencil is really there', () => {
  const draw = () => all(LaunchPicture({ size: 264, onShown: vi.fn(), light: {} }));
  const opacity = (tree: El[]) =>
    tree
      .flatMap((n) => (n.type === 'View' ? [n.props.style].flat() : []))
      .find((s) => (s as { opacity?: number } | undefined)?.opacity !== undefined);
  const first = draw();
  expect(opacity(first)).toEqual({ opacity: 0 });
  // The end of loading also comes after a failure.
  load(pictures(first)[1]);
  expect(opacity(draw())).toEqual({ opacity: 0 });
  (pictures(first)[1]?.props.onLoad as () => void)();
  expect(opacity(draw())).toEqual({ opacity: 1 });
});

it('is shown once every picture has loaded, and says so once', () => {
  const onShown = vi.fn();
  const [splash, stencil] = pictures(all(LaunchPicture({ size: 264, onShown, light: {} })));
  load(splash);
  load(splash);
  expect(onShown).not.toHaveBeenCalled();
  load(stencil);
  expect(onShown).toHaveBeenCalledTimes(1);
  mocks.cap?.();
  expect(onShown).toHaveBeenCalledTimes(1);
});

it('never keeps the native splash past the cap', () => {
  const onShown = vi.fn();
  const [splash] = pictures(all(LaunchPicture({ size: 264, onShown, light: {} })));
  expect(mocks.capMs).toBe(LAUNCH_PICTURES_CAP_MS);
  load(splash);
  mocks.cap?.();
  expect(onShown).toHaveBeenCalledTimes(1);
});

it('waits for one picture and has no light when it only stands still', () => {
  const onShown = vi.fn();
  const tree = all(LaunchPicture({ size: 200, onShown }));
  expect(pictures(tree)).toHaveLength(1);
  expect(tree.some((n) => n.type === 'LinearGradient')).toBe(false);
  pictures(tree).forEach(load);
  expect(onShown).toHaveBeenCalledTimes(1);
});
