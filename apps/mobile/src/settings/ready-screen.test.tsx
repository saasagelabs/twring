import { Children, isValidElement, type ReactElement, type ReactNode } from 'react';
import { describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ fix: vi.fn(), rows: [] as unknown[] }));

vi.mock('react-native', () => ({
  StyleSheet: { create: (styles: unknown) => styles },
  Text: 'Text',
}));
vi.mock('@/components/ReadinessChecklist', () => ({ ReadinessChecklist: 'ReadinessChecklist' }));
vi.mock('@/components/Screen', () => ({ Screen: 'Screen' }));
vi.mock('@/ring/readiness', () => import('../ring/readiness'));
vi.mock('@/ring/use-readiness', () => ({
  useReadiness: () => ({ rows: mocks.rows, read: true, refresh: vi.fn(), fix: mocks.fix }),
}));
vi.mock('@/theme/tokens', () => ({
  space: new Proxy({}, { get: () => 0 }),
  type: new Proxy({}, { get: () => ({}) }),
  usePalette: () => ({}),
}));

import ReadyToRingScreen from '../app/settings/ready';

type Props = Record<string, unknown> & { children?: ReactNode };
function elements(node: ReactNode): ReactElement<Props>[] {
  if (!isValidElement(node)) return [];
  const element = node as ReactElement<Props>;
  return [element, ...Children.toArray(element.props.children).flatMap(elements)];
}

describe('Ready to ring screen', () => {
  it('shows the first-run checklist with the rows from the same hook, and how many to fix', () => {
    mocks.rows = [
      { id: 'notifications', done: false, optional: false },
      { id: 'microphone', done: true, optional: false },
    ];
    const tree = elements(ReadyToRingScreen());
    const screen = tree[0];
    expect(screen.props).toMatchObject({ back: true, title: 'Ready to ring' });
    const checklist = tree.find((element) => element.type === 'ReadinessChecklist')!;
    expect(checklist.props.rows).toBe(mocks.rows);
    (checklist.props.onFix as (id: string) => void)('notifications');
    expect(mocks.fix).toHaveBeenCalledWith('notifications');
    expect(JSON.stringify(tree[0])).toContain('1 thing to fix');
  });
});
