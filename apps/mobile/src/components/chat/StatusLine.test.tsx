import { Children, Fragment, isValidElement, type ReactElement, type ReactNode } from 'react';
import { expect, it, vi } from 'vitest';

vi.mock('react-native', () => ({
  StyleSheet: { create: (styles: unknown) => styles },
  View: 'View',
  Text: 'Text',
  Pressable: 'Pressable',
}));
vi.mock('@/theme/fonts', () => ({ font: { mono: 'mono' } }));
vi.mock('@/components/WorkingOrb', () => ({ WorkingOrb: 'WorkingOrb' }));
vi.mock('@/theme/tokens', () => ({
  radius: { pill: 999 },
  usePalette: () => ({ accent: 'a', danger: 'd', textTertiary: 't', textSecondary: 's' }),
  type: { body: { fontSize: 15 }, microLabel: { fontSize: 11 }, caption: { fontSize: 12 } },
}));
import { StatusLine } from './StatusLine';

type Props = { numberOfLines?: number; children?: ReactNode };
const texts = (node: ReactNode): ReactElement<Props>[] =>
  Children.toArray(node).flatMap((child) => {
    if (!isValidElement<Props>(child)) return [];
    const own = child.type === 'Text' ? [child] : [];
    return [...own, ...texts(child.props.children)];
  });
const render = (content: Parameters<typeof StatusLine>[0]['content']) =>
  texts(
    StatusLine({ name: 'Hermes', content, onStop: vi.fn(), onRetry: vi.fn(), onDelete: vi.fn() }),
  );

it('a long failed-send message wraps instead of being cut to one line', () => {
  const [status] = render({
    kind: 'status',
    tone: 'danger',
    text: "Didn't go through: this chat is private. Record the voice note again.",
    retryClientId: 'c1',
  });
  expect(status.props.numberOfLines).toBeUndefined();
});

it('the working line still keeps to one line', () => {
  const [working] = render({
    kind: 'working',
    text: 'Working · Reading files',
    label: 'Reading files',
  });
  expect(working.props.numberOfLines).toBe(1);
});

it('the globe turns only while the agent works, not while it waits for the person', () => {
  const globes = (spoken?: string) =>
    JSON.stringify(
      StatusLine({
        name: 'Hermes',
        content: { kind: 'working', text: 'x', spoken },
        onStop: vi.fn(),
        onRetry: vi.fn(),
        onDelete: vi.fn(),
      }),
    ).includes('WorkingOrb');
  expect(globes()).toBe(true);
  expect(globes('Hermes is waiting for your answer')).toBe(false);
});

it('Stop sits right after the working words, with a full touch target', () => {
  const onStop = vi.fn();
  const line = StatusLine({
    name: 'Hermes',
    content: { kind: 'working', text: 'Working…' },
    onStop,
    onRetry: vi.fn(),
    onDelete: vi.fn(),
  });
  type Any = {
    children?: ReactNode;
    accessibilityLabel?: string;
    onPress?: () => void;
    style?: { flex?: number; minHeight?: number };
  };
  const parts = Children.toArray((line as ReactElement<Any>).props.children)
    .flatMap((part) =>
      isValidElement<Any>(part) && part.type === Fragment
        ? Children.toArray(part.props.children)
        : [part],
    )
    .filter((part) => isValidElement<Any>(part));
  const at = parts.findIndex((part) => part.props.accessibilityLabel === 'Stop');
  // Orb, words, Stop: nothing between them that could push Stop to the other side.
  expect(parts.slice(at - 2, at).some((part) => part.props.style?.flex)).toBe(false);
  expect(parts.slice(at - 2, at).map((part) => part.type)).toEqual(['WorkingOrb', 'Text']);
  expect(parts[at].props.style?.minHeight).toBeGreaterThanOrEqual(48);
  parts[at].props.onPress?.();
  expect(onStop).toHaveBeenCalledOnce();
});
