import { Children, isValidElement, type ReactElement, type ReactNode } from 'react';
import { expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  insets: { top: 0, bottom: 0, left: 0, right: 0 },
  os: 'android',
  statusBar: 24,
}));

vi.mock('react-native', () => ({
  StyleSheet: { create: (s: unknown) => s, hairlineWidth: 1 },
  View: 'View',
  Text: 'Text',
  ScrollView: 'ScrollView',
  KeyboardAvoidingView: 'KeyboardAvoidingView',
  RefreshControl: 'RefreshControl',
  Platform: {
    get OS() {
      return mocks.os;
    },
  },
  StatusBar: {
    get currentHeight() {
      return mocks.statusBar;
    },
  },
}));
vi.mock('react-native-safe-area-context', () => ({
  useSafeAreaInsets: () => mocks.insets,
}));
vi.mock('expo-router', () => ({
  router: { canGoBack: () => false, back: vi.fn(), replace: vi.fn() },
}));
vi.mock('@/call/on-call', () => ({ useOnCall: () => ({ active: false }) }));
vi.mock('@/theme/edges', () => import('../theme/edges'));
vi.mock('@/theme/tokens', () => ({
  type: new Proxy({}, { get: () => ({ fontSize: 0 }) }),
  usePalette: () => ({ background: 'bg', textPrimary: 'primary' }),
}));
vi.mock('./BackSwipe', () => ({ BackSwipe: 'BackSwipe' }));
vi.mock('./Brand', () => ({ TwringLockup: () => null }));
vi.mock('./IconButton', () => ({ IconButton: 'IconButton' }));
vi.mock('./OnCallChip', () => ({ OnCallChip: () => null }));

import { goBack, Screen } from './Screen';

function rootStyle(tab = false): Record<string, unknown> {
  const root = Screen({
    children: null,
    ...(tab && { brand: true, title: 'Agents' }),
  }) as ReactElement<{
    style: unknown[];
    testID: string;
  }>;
  expect(isValidElement(root)).toBe(true);
  // A plain View: the native SafeAreaView padded tab screens twice on iPhone.
  expect(root.type).toBe('View');
  expect(root.props.testID).toBe('screen');
  return Object.assign({}, ...(root.props.style as object[]).flat()) as Record<string, unknown>;
}

it('pads below the Android status bar when the provider reports no top inset (#248)', () => {
  mocks.os = 'android';
  mocks.insets = { top: 0, bottom: 0, left: 0, right: 0 };
  mocks.statusBar = 24;
  const style = rootStyle();
  expect(style).toMatchObject({ paddingTop: 24 });
  expect(style).toMatchObject({ paddingBottom: 8 });
});

it('uses the larger of the inset and the status bar', () => {
  mocks.os = 'android';
  mocks.insets = { top: 32, bottom: 16, left: 0, right: 0 };
  mocks.statusBar = 24;
  const style = rootStyle();
  expect(style).toMatchObject({ paddingTop: 32 });
  expect(style).toMatchObject({ paddingBottom: 16 });
});

it('ignores the status bar height on iOS', () => {
  mocks.os = 'ios';
  mocks.insets = { top: 47, bottom: 34, left: 0, right: 0 };
  mocks.statusBar = 99;
  const style = rootStyle();
  expect(style).toMatchObject({ paddingTop: 47 });
  expect(style).toMatchObject({ paddingBottom: 20 });
});

it('leaves the bottom of a tab screen to the tab bar', () => {
  mocks.os = 'ios';
  mocks.insets = { top: 47, bottom: 34, left: 0, right: 0 };
  expect(rootStyle(true)).toMatchObject({ paddingBottom: 0 });
});

type El = ReactElement<Record<string, unknown> & { children?: ReactNode }>;
const all = (node: ReactNode): El[] =>
  Children.toArray(node).flatMap((child) =>
    isValidElement(child) ? [child as El, ...all((child as El).props.children)] : [],
  );
function parts(props: Partial<Parameters<typeof Screen>[0]>) {
  const nodes = all(Screen({ children: 'body', ...props }));
  const find = (type: string) => nodes.find((n) => n.type === type)?.props;
  return { swipe: find('BackSwipe'), button: find('IconButton'), body: find('ScrollView') };
}

it('Back and the swipe run one function', () => {
  const plain = parts({ back: true });
  expect(plain.swipe).toMatchObject({ action: goBack, custom: false });
  expect(plain.button?.onPress).toBe(goBack);
  const step = vi.fn();
  const wizard = parts({ back: step });
  expect(wizard.swipe).toMatchObject({ action: step, custom: true });
  expect(wizard.button?.onPress).toBe(step);
  // The page is inside the swipe area, not beside it.
  expect(all(wizard.swipe?.children).some((n) => n.type === 'ScrollView')).toBe(true);
});

it('a tab, and a screen with no Back, have no swipe', () => {
  for (const props of [{}, { back: false }, { brand: true, title: 'Agents' }]) {
    const { swipe, button, body } = parts(props);
    expect(swipe).toBeUndefined();
    expect(button).toBeUndefined();
    expect(body).toBeDefined();
  }
});

it('a step that only offers Done hides Back and keeps the action', () => {
  const { swipe, button } = parts({ back: true, backButton: false });
  expect(button).toBeUndefined();
  expect(swipe).toMatchObject({ action: goBack });
});

it('keeps the footer above the keyboard with the swipe area around it', () => {
  mocks.os = 'ios';
  mocks.insets = { top: 47, bottom: 34, left: 0, right: 0 };
  const offset = (back: boolean) =>
    all(Screen({ children: null, back })).find((n) => n.type === 'KeyboardAvoidingView')?.props
      .keyboardVerticalOffset;
  // The area starts under the 47 points of padding, which the view cannot see from inside it.
  expect(offset(true)).toBe(47);
  expect(offset(false)).toBe(0);
});
