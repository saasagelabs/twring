import type { ReactElement, ReactNode } from 'react';
import { expect, it, vi } from 'vitest';

vi.mock('@/components/SettingsGroup', () => ({ SettingsRow: 'SettingsRow' }));
vi.mock('@/components/Skeleton', () => ({ Skeleton: 'Skeleton' }));
vi.mock('@/components/UnavailableRow', () => ({ UnavailableRow: 'UnavailableRow' }));
vi.mock('@/usage/copy', () => ({
  usageRowCopy: () => ({ label: "Today's calling", value: '4 min, 1 call\nResets at 00:00' }),
}));

import { usageRow } from './usage-row';

type El = ReactElement<Record<string, unknown> & { children?: ReactNode }>;

it('always shows the row: a skeleton while loading', () => {
  expect((usageRow({ state: 'loading' }, vi.fn()) as El).type).toBe('Skeleton');
});

it('shows the numbers once loaded, joined by an explicit newline', () => {
  const row = usageRow({ state: 'loaded', usage: {} as never }, vi.fn()) as El;
  expect(row.type).toBe('SettingsRow');
  expect(row.props).toMatchObject({
    label: "Today's calling",
    value: '4 min, 1 call\nResets at 00:00',
  });
});

it('keeps its place when it fails, with Try again that asks again', () => {
  const retry = vi.fn();
  const row = usageRow({ state: 'unavailable' }, retry) as El;
  expect(row.type).toBe('UnavailableRow');
  expect(row.props.label).toBe("Today's calling");
  (row.props.onRetry as () => void)();
  expect(retry).toHaveBeenCalledTimes(1);
});
