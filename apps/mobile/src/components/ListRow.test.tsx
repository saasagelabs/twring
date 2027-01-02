import { Children, isValidElement, type ReactElement, type ReactNode } from 'react';
import { expect, it, vi } from 'vitest';

vi.mock('react-native', () => ({
  StyleSheet: { create: (styles: unknown) => styles, hairlineWidth: 1 },
  View: 'View',
  Text: 'Text',
  Pressable: 'Pressable',
}));
vi.mock('@/theme/fonts', () => ({ font: { body: 'body', bodyEmphasis: 'emphasis' } }));
vi.mock('@/theme/tokens', () => ({
  glow: {},
  radius: new Proxy({}, { get: () => 0 }),
  space: new Proxy({}, { get: () => 0 }),
  type: new Proxy({}, { get: () => ({ fontSize: 0 }) }),
  usePalette: () => ({
    surfaceRaised: 'raised',
    border: 'border',
    borderAccent: 'borderAccent',
    accent: 'accent',
    onAccent: 'onAccent',
    textMuted: 'muted',
    textPrimary: 'primary',
    textSecondary: 'secondary',
    textTertiary: 'tertiary',
    danger: 'danger',
    accentTintStrong: 'tintStrong',
  }),
}));

vi.mock('expo-linear-gradient', () => ({ LinearGradient: 'LinearGradient' }));
vi.mock('./Icon', () => ({ Icon: 'Icon' }));
vi.mock('./WorkingOrb', () => ({ WorkingOrb: 'WorkingOrb' }));

import { ListRow } from './ListRow';

function rightColumn(row: ReactElement<{ children: ReactNode }>) {
  const children = Children.toArray(row.props.children).filter(isValidElement);
  return children[1] as ReactElement<{ testID: string; children?: ReactNode }>;
}

it('keeps the right column when there is no control', () => {
  const row = ListRow({ avatar: null, title: 'Hermes', accessibilityLabel: 'Hermes' });
  const right = rightColumn(row as ReactElement<{ children: ReactNode }>);
  expect(right.props.testID).toBe('list-row-right');
  expect(right.props.children).toBeUndefined();
});

it('puts the control in the right column', () => {
  const control = <></>;
  const row = ListRow({
    avatar: null,
    title: 'Hermes',
    accessibilityLabel: 'Hermes',
    right: control,
  });
  expect(rightColumn(row as ReactElement<{ children: ReactNode }>).props.children).toBe(control);
});

it('forwards the hint to a pressable row and a plain one', () => {
  const pressable = ListRow({
    avatar: null,
    title: 'Hermes',
    accessibilityLabel: 'Hermes',
    accessibilityHint: 'Calls back',
    onPress: () => undefined,
  }) as ReactElement<{ children: ReactNode }>;
  const plain = ListRow({
    avatar: null,
    title: 'Hermes',
    accessibilityLabel: 'Hermes',
    accessibilityHint: 'Opens chat',
  }) as ReactElement<{ children: ReactNode }>;
  const main = (row: ReactElement<{ children: ReactNode }>) =>
    Children.toArray(row.props.children).filter(isValidElement)[0] as ReactElement<{
      accessibilityHint?: string;
    }>;
  expect(main(pressable).props.accessibilityHint).toBe('Calls back');
  expect(main(plain).props.accessibilityHint).toBe('Opens chat');
});

function texts(node: ReactNode, out: ReactElement<{ numberOfLines?: number }>[] = []) {
  Children.forEach(node, (child) => {
    if (!isValidElement(child)) return;
    const el = child as ReactElement<{ numberOfLines?: number; children?: ReactNode }>;
    if (el.props.numberOfLines !== undefined) out.push(el);
    texts(el.props.children, out);
  });
  return out;
}

it('keeps the title and a chat preview on one line by default; the reason line wraps to two', () => {
  const row = ListRow({
    avatar: null,
    title: 'Hermes',
    line: 'A long last message that would push the row to two lines',
    line2: 'No answer',
    accessibilityLabel: 'Hermes',
  });
  expect(texts(row).map((t) => t.props.numberOfLines)).toEqual([1, 1, 2]);
});

it('lets a status line take two lines with lineLines', () => {
  const row = ListRow({
    avatar: null,
    title: 'Hermes',
    line: 'Offline: check your computer is on',
    lineLines: 2,
    accessibilityLabel: 'Hermes',
  });
  expect(texts(row).map((t) => t.props.numberOfLines)).toEqual([1, 2]);
});

it('lets an action title take two lines with titleLines', () => {
  const row = ListRow({
    avatar: null,
    title: 'Connect another agent',
    titleLines: 2,
    accessibilityLabel: 'x',
  });
  expect(texts(row)[0]?.props.numberOfLines).toBe(2);
});

function all(node: ReactNode, out: ReactElement<Record<string, unknown>>[] = []) {
  Children.forEach(node, (child) => {
    if (!isValidElement(child)) return;
    const el = child as ReactElement<{ children?: ReactNode }>;
    out.push(el as ReactElement<Record<string, unknown>>);
    all(el.props.children, out);
  });
  return out;
}
const isDivider = (el: ReactElement<Record<string, unknown>>) =>
  el.props.importantForAccessibility === 'no';

it('draws a divider on a plain row, and none on the card or a Recents row', () => {
  const base = { avatar: null, title: 'Hermes', accessibilityLabel: 'Hermes' };
  expect(all(ListRow(base)).some(isDivider)).toBe(true);
  expect(all(ListRow({ ...base, look: 'hero' })).some(isDivider)).toBe(false);
  expect(all(ListRow({ ...base, look: 'compact' })).some(isDivider)).toBe(false);
});

it('shows the orb, on the card and on a plain row, only while the agent is working', () => {
  const base = { avatar: null, title: 'Ant', accessibilityLabel: 'Ant', line: 'Working' };
  const orb = (props: Parameters<typeof ListRow>[0]) =>
    all(ListRow(props)).some((el) => el.type === 'WorkingOrb');
  expect(orb({ ...base, look: 'hero', lineTone: 'working' })).toBe(true);
  expect(orb({ ...base, look: 'hero', lineTone: 'secondary' })).toBe(false);
  expect(orb({ ...base, lineTone: 'working' })).toBe(true);
  expect(orb(base)).toBe(false);
});

it('keeps the same label and taps on the card', () => {
  const onPress = vi.fn();
  const row = ListRow({
    avatar: null,
    title: 'Ant',
    accessibilityLabel: 'Ant, working',
    onPress,
    look: 'hero',
  });
  const main = all(row).find((el) => el.props.accessibilityRole === 'button');
  expect(main?.props.accessibilityLabel).toBe('Ant, working');
  (main?.props.onPress as () => void)();
  expect(onPress).toHaveBeenCalledTimes(1);
});

it('gives a pinned name on the card two lines, with the pin on the status line', () => {
  const row = ListRow({
    avatar: null,
    title: 'Hermes Test',
    line: 'Online',
    pinned: true,
    look: 'hero',
    accessibilityLabel: 'Hermes Test',
  });
  const title = all(row).find((el) => el.props.children === 'Hermes Test');
  expect(title?.props.numberOfLines).toBe(2);
  const drawn = JSON.stringify(row);
  expect(drawn.indexOf('"name":"pin"')).toBeGreaterThan(drawn.indexOf('"Online"'));
});

it('marks a pinned row before its time, and no other', () => {
  const icons = (pinned: boolean) => {
    const row = ListRow({
      avatar: null,
      title: 'Hermes',
      meta: '14:02',
      pinned,
      accessibilityLabel: 'Hermes',
    });
    return JSON.stringify(row).includes('"name":"pin"');
  };
  expect(icons(true)).toBe(true);
  expect(icons(false)).toBe(false);
});
