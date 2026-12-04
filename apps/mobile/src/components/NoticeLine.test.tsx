import { Children, isValidElement, type ReactElement, type ReactNode } from 'react';
import { expect, it, vi } from 'vitest';

vi.mock('react-native', () => ({
  StyleSheet: { create: (s: unknown) => s },
  View: 'View',
  Text: 'Text',
}));
vi.mock('@/theme/tokens', () => ({
  space: new Proxy({}, { get: () => 0 }),
  type: new Proxy({}, { get: () => ({ fontSize: 0 }) }),
  usePalette: () => ({ textSecondary: 'secondary', warning: 'warning', danger: 'danger' }),
}));
vi.mock('./Icon', () => ({ Icon: 'Icon' }));
vi.mock('./TextButton', () => ({ TextButton: 'TextButton' }));

import { NoticeLine } from './NoticeLine';

type El = ReactElement<Record<string, unknown> & { children?: ReactNode }>;
const kids = (el: El) => Children.toArray(el.props.children).filter(isValidElement) as El[];

it('is a polite live region for info', () => {
  const line = NoticeLine({ text: 'No connection. Showing your agents from last time.' }) as El;
  expect(line.props.accessibilityLiveRegion).toBe('polite');
  expect(line.props.accessibilityRole).toBeUndefined();
  expect(kids(line).find((k) => k.type === 'Icon')!.props).toMatchObject({ name: 'info' });
});

it('is an alert with the warning icon for warnings and errors', () => {
  const line = NoticeLine({ text: 'Your computer is offline.', tone: 'danger' }) as El;
  expect(line.props.accessibilityRole).toBe('alert');
  expect(kids(line).find((k) => k.type === 'Icon')!.props).toMatchObject({
    name: 'warning',
    color: 'danger',
  });
});

it('shows an action only when both label and handler are given', () => {
  const onAction = vi.fn();
  expect(
    kids(NoticeLine({ text: 'x', actionLabel: 'Retry' }) as El).some(
      (k) => k.type === 'TextButton',
    ),
  ).toBe(false);
  const button = kids(NoticeLine({ text: 'x', actionLabel: 'Retry', onAction }) as El).find(
    (k) => k.type === 'TextButton',
  )!;
  expect(button.props).toMatchObject({ label: 'Retry', onPress: onAction });
});
