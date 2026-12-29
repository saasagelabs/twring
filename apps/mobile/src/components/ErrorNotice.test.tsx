import { Children, isValidElement, type ReactElement, type ReactNode } from 'react';
import { expect, it, vi } from 'vitest';

vi.mock('react-native', () => ({
  StyleSheet: { create: (s: unknown) => s },
  Text: 'Text',
  View: 'View',
}));
vi.mock('@/theme/tokens', () => import('../theme/tokens'));
vi.mock('../theme/fonts', () => ({ font: {} }));
vi.mock('@/theme/fonts', () => ({ font: {} }));
vi.mock('./Icon', () => ({ Icon: 'Icon' }));
vi.mock('./TextButton', () => ({ TextButton: 'TextButton' }));

import { ApiError } from '../api/client';
import { apiErrorCopy, type ErrorCopy } from '../api/errors';
import { callPalette } from '../theme/tokens';
import { ErrorNotice } from './ErrorNotice';

type El = ReactElement<Record<string, unknown> & { children?: ReactNode }>;
function all(node: ReactNode): El[] {
  return Children.toArray(node).flatMap((child) =>
    isValidElement(child) ? [child as El, ...all((child as El).props.children)] : [],
  );
}
const draw = (error: ErrorCopy, onRetry?: () => void) => {
  const nodes = all(ErrorNotice({ error, onRetry }));
  return {
    nodes,
    words: nodes.filter((n) => n.type === 'Text').map((n) => n.props.children),
    icon: nodes.find((n) => n.type === 'Icon')!.props.name,
    button: nodes.find((n) => n.type === 'TextButton'),
  };
};

it('shows a lost connection as a calm card: a title, one line, no reference, no red', () => {
  for (const kind of ['network', 'timeout'] as const) {
    const retry = vi.fn();
    const copy = apiErrorCopy(new ApiError(kind));
    const { nodes, words, icon, button } = draw(copy, retry);
    expect(words).toEqual([copy.title, copy.message]);
    expect(icon).toBe('offline');
    expect(button?.props.label).toBe('Try again');
    expect(JSON.stringify(nodes.map((n) => n.props.style))).not.toMatch(
      new RegExp(
        [callPalette.danger, callPalette.dangerTint, callPalette.dangerBorder]
          .map((c) => c.replace(/[()]/g, '\\$&'))
          .join('|'),
      ),
    );
  }
});

it('keeps the small reference on a real fault, and a button only where trying again may help', () => {
  const fault = draw({ message: 'It broke.', detail: 'x_y · ref 1', retryable: false }, vi.fn());
  expect(fault.words).toEqual(['It broke.', 'x_y · ref 1']);
  expect(fault.icon).toBe('warning');
  expect(fault.button).toBeUndefined();
});
