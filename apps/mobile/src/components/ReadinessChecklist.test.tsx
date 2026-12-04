import { Children, isValidElement, type ReactElement, type ReactNode } from 'react';
import { expect, it, vi } from 'vitest';

vi.mock('react-native', () => ({
  StyleSheet: { create: (s: unknown) => s },
  View: 'View',
  Text: 'Text',
}));
vi.mock('@/theme/tokens', () => ({
  space: new Proxy({}, { get: () => 0 }),
  radius: new Proxy({}, { get: () => 0 }),
  type: new Proxy({}, { get: () => ({ fontSize: 0 }) }),
  usePalette: () => ({
    textPrimary: 'p',
    textSecondary: 's',
    textTertiary: 't',
    accent: 'a',
    surface: 'su',
    border: 'b',
  }),
}));
vi.mock('./Icon', () => ({ Icon: 'Icon' }));
vi.mock('./TextButton', () => ({ TextButton: 'TextButton' }));

import type { ReadinessRow } from '@/ring/readiness';

import { ReadinessChecklist } from './ReadinessChecklist';

type El = ReactElement<Record<string, unknown> & { children?: ReactNode }>;
const all = (node: ReactNode): El[] =>
  Children.toArray(node).flatMap((c) =>
    isValidElement(c) ? [c as El, ...all((c as El).props.children)] : [],
  );

const rows: ReadinessRow[] = [
  {
    id: 'notifications',
    icon: 'bell',
    title: 'Notifications',
    reason: 'So your agents can ring you.',
    done: true,
    optional: false,
  },
  {
    id: 'battery',
    icon: 'battery',
    title: 'Battery: unrestricted',
    reason: 'r',
    hint: 'Tap Battery, then Unrestricted.',
    done: false,
    optional: false,
  },
];

it('ticks done rows and offers Allow on the rest', () => {
  const onFix = vi.fn();
  const nodes = all(ReadinessChecklist({ rows, onFix }));
  const allow = nodes.filter((n) => n.type === 'TextButton');
  expect(allow).toHaveLength(1);
  expect(allow[0].props.label).toBe('Allow');
  (allow[0].props.onPress as () => void)();
  expect(onFix).toHaveBeenCalledWith('battery');
  expect(nodes.some((n) => n.type === 'Icon' && n.props.name === 'check')).toBe(true);
});

it('reads each row as one item with its state', () => {
  const nodes = all(ReadinessChecklist({ rows, onFix: vi.fn() }));
  const labels = nodes.map((n) => n.props.accessibilityLabel).filter(Boolean);
  expect(labels).toContain('Notifications, done');
  expect(labels).toContain(
    'Battery: unrestricted, not allowed yet. Tap Battery, then Unrestricted.',
  );
});

it('shows the hint only on rows still to do', () => {
  const text = all(ReadinessChecklist({ rows: [{ ...rows[1], done: true }], onFix: vi.fn() }))
    .filter((n) => n.type === 'Text')
    .map((n) => n.props.children);
  expect(text).not.toContain('Tap Battery, then Unrestricted.');
});
