import { readFileSync } from 'node:fs';
import { Children, isValidElement, type ReactElement, type ReactNode } from 'react';
import type * as ReactModule from 'react';
import { beforeEach, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ still: false, ready: vi.fn() }));

vi.mock('react', async (importOriginal) => {
  const actual = await importOriginal<typeof ReactModule>();
  return {
    ...actual,
    useEffect: () => undefined,
    useCallback: (run: unknown) => run,
    useState: () => [mocks.still, () => undefined],
  };
});
vi.mock('react-native', () => ({
  StyleSheet: { create: (s: unknown) => s },
  Platform: { OS: 'android' },
  View: 'View',
  Text: 'Text',
}));
vi.mock('@/theme/tokens', () => ({
  space: new Proxy({}, { get: () => 0 }),
  type: new Proxy({}, { get: () => ({ fontSize: 0 }) }),
  usePalette: () => ({ background: 'bg', textSecondary: 's' }),
}));
vi.mock('@/hooks/slow-start', () => ({ STILL_CONNECTING_AFTER_MS: 3000 }));
vi.mock('@/startup/app-splash', () => ({ appSplash: { ready: mocks.ready } }));
vi.mock('@/startup/splash', () => import('../startup/splash'));
vi.mock('@/components/LaunchPicture', () => ({ LaunchPicture: 'LaunchPicture' }));

import { SPLASH_IMAGE_WIDTH } from '../startup/splash';
import { StartupWait } from './StartupWait';

type El = ReactElement<Record<string, unknown> & { children?: ReactNode }>;
const all = (node: ReactNode): El[] =>
  Children.toArray(node).flatMap((c) =>
    isValidElement(c) ? [c as El, ...all((c as El).props.children)] : [],
  );

beforeEach(() => {
  mocks.still = false;
  mocks.ready.mockClear();
});

it('draws the splash picture at the native splash size, on the splash background', () => {
  const picture = all(StartupWait()).find((n) => n.type === 'LaunchPicture');
  expect(picture?.props.size).toBe(SPLASH_IMAGE_WIDTH.android);
  // No light and no blink while it waits.
  expect(picture?.props.light).toBeUndefined();
  const config = readFileSync(new URL('../../app.config.ts', import.meta.url), 'utf8');
  expect(config).toContain(`\n          imageWidth: ${SPLASH_IMAGE_WIDTH.ios},`);
  expect(config).toContain(`android: { imageWidth: ${SPLASH_IMAGE_WIDTH.android} },`);
  expect(config).toContain("backgroundColor: '#000000'");
});

it('hands the native splash off once its picture is shown', () => {
  const picture = all(StartupWait()).find((n) => n.type === 'LaunchPicture');
  expect(mocks.ready).not.toHaveBeenCalled();
  (picture?.props.onShown as () => void)();
  expect(mocks.ready).toHaveBeenCalledTimes(1);
});

it('says nothing at first, then that it is still connecting, politely, for screen readers', () => {
  expect(all(StartupWait()).some((n) => n.props.children === 'Still connecting...')).toBe(false);
  mocks.still = true;
  const line = all(StartupWait()).find((n) => n.props.children === 'Still connecting...');
  expect(line?.props.accessibilityLiveRegion).toBe('polite');
});
