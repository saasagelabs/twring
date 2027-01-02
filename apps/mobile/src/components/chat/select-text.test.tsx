import { isValidElement, type ReactElement, type ReactNode } from 'react';
import type * as ReactModule from 'react';
import { beforeEach, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  state: [] as unknown[],
  cursor: 0,
  platform: { OS: 'ios' },
  reduced: false,
  copy: vi.fn(() => Promise.resolve(true)),
}));
vi.mock('react', async (original) => ({
  ...(await original<typeof ReactModule>()),
  useEffect: () => undefined,
  useRef: (current: unknown) => ({ current }),
  useState: (initial: unknown) => {
    const slot = mocks.cursor++;
    if (!(slot in mocks.state)) mocks.state[slot] = initial;
    return [mocks.state[slot], (next: unknown) => (mocks.state[slot] = next)];
  },
}));
vi.mock('react-native', () => ({
  AccessibilityInfo: { announceForAccessibility: vi.fn() },
  Modal: 'Modal',
  Platform: mocks.platform,
  Pressable: 'Pressable',
  ScrollView: 'ScrollView',
  StyleSheet: { create: (styles: unknown) => styles, hairlineWidth: 1 },
  Text: 'Text',
  TextInput: 'TextInput',
  View: 'View',
}));
vi.mock('react-native-reanimated', () => ({ useReducedMotion: () => mocks.reduced }));
vi.mock('react-native-safe-area-context', () => ({ useSafeAreaInsets: () => ({ bottom: 34 }) }));
vi.mock('expo-clipboard', () => ({ setStringAsync: mocks.copy }));
vi.mock('expo-haptics', () => ({ selectionAsync: () => Promise.resolve() }));
vi.mock('@/components/Icon', () => ({ Icon: 'Icon' }));
vi.mock('@/components/Sheet', () => ({ Sheet: 'Sheet' }));
vi.mock('@/hooks/useTopInset', () => ({ useTopInset: () => 47 }));
vi.mock('@/theme/edges', () => ({ bottomEdge: (inset: number) => inset }));
vi.mock('@/theme/fonts', () => ({ font: {} }));
vi.mock('@/theme/tokens', () => {
  const palette = { accent: 'accent', selection: 'selection', danger: 'danger' };
  return {
    callPalette: palette,
    usePalette: () => palette,
    type: new Proxy({}, { get: () => ({ fontSize: 16 }) }),
  };
});
vi.mock('@/threads/plain-text', () => import('../../threads/plain-text'));
vi.mock('@/threads/message-actions', () => import('../../threads/message-actions'));

import { MessageActionSheet } from './MessageActions';
import { SELECT_HINT, SelectTextScreen } from './SelectTextScreen';

type Props = Record<string, unknown> & { children?: ReactNode };
function elements(node: ReactNode): ReactElement<Props>[] {
  if (Array.isArray(node)) return node.flatMap(elements);
  if (!isValidElement<Props>(node)) return [];
  return [node, ...elements(node.props.children)];
}
function render(text: string | undefined) {
  // Twice, as React draws again when the shown text is set while drawing.
  mocks.cursor = 0;
  SelectTextScreen({ text, onClose: vi.fn() });
  mocks.cursor = 0;
  return elements(SelectTextScreen({ text, onClose: vi.fn() }));
}
const of = (all: ReactElement<Props>[], type: string) => all.filter((e) => e.type === type);

beforeEach(() => {
  mocks.state = [];
  mocks.reduced = false;
  mocks.platform.OS = 'ios';
});

it('an iPhone gets read-only inputs that grow, one for each piece', () => {
  const inputs = of(render(`**First** ${'a '.repeat(1500)}`), 'TextInput');
  expect(inputs).toHaveLength(2);
  expect(inputs[0].props).toMatchObject({
    editable: false,
    scrollEnabled: false,
    multiline: true,
  });
  expect(String(inputs[0].props.value)).toMatch(/^First a/);
});

it('Android gets selectable text that is never clipped away', () => {
  mocks.platform.OS = 'android';
  const all = render('hello');
  expect(of(all, 'TextInput')).toHaveLength(0);
  expect(of(all, 'Text').find((e) => e.props.children === 'hello')?.props).toMatchObject({
    selectable: true,
    selectionColor: 'selection',
  });
  expect(of(all, 'ScrollView')[0].props).toMatchObject({
    removeClippedSubviews: false,
    showsVerticalScrollIndicator: false,
  });
  expect(of(all, 'Text').some((e) => e.props.children === SELECT_HINT)).toBe(true);
});

it('fades, but not with reduced motion, and keeps the words while it goes', () => {
  expect(of(render('hello'), 'Modal')[0].props).toMatchObject({
    visible: true,
    animationType: 'fade',
  });
  mocks.reduced = true;
  const closing = render(undefined);
  expect(of(closing, 'Modal')[0].props).toMatchObject({ visible: false, animationType: 'none' });
  expect(of(closing, 'TextInput')[0].props.value).toBe('hello');
});

it('Copy all copies the readable text and says Copied', async () => {
  const button = of(render('**hello**'), 'Pressable').find(
    (e) => e.props.accessibilityLabel === 'Copy all',
  )!;
  (button.props.onPress as () => void)();
  await Promise.resolve();
  await Promise.resolve();
  expect(mocks.copy).toHaveBeenLastCalledWith('hello');
  expect(of(render('**hello**'), 'Text').some((e) => e.props.children === 'Copied')).toBe(true);
});

it('the menu draws an icon and a tall enough row for every choice', () => {
  const actions = [
    'reply',
    'copy',
    'select',
    'listen',
    'star',
    'share',
    'delete',
    'report',
  ] as const;
  const onDismiss = vi.fn();
  const all = elements(
    MessageActionSheet({
      target: { text: 'hi', actions: [...actions] },
      onChoose: vi.fn(),
      onClose: vi.fn(),
      onDismiss,
    }),
  );
  expect(of(all, 'Icon')).toHaveLength(actions.length);
  for (const row of of(all, 'Pressable')) {
    const style = row.props.style as (state: { pressed: boolean }) => { minHeight?: number }[];
    expect(style({ pressed: false })[0].minHeight).toBeGreaterThanOrEqual(48);
  }
  expect(of(all, 'Sheet')[0].props.onDismiss).toBe(onDismiss);
});
