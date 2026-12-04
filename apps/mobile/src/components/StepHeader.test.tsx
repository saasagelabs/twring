import { Children, isValidElement, type ReactElement } from 'react';
import { expect, it, vi } from 'vitest';

vi.mock('react-native', () => ({
  StyleSheet: { create: (s: unknown) => s },
  View: 'View',
  Text: 'Text',
}));
vi.mock('@/theme/tokens', () => ({
  radius: new Proxy({}, { get: () => 0 }),
  space: new Proxy({}, { get: () => 0 }),
  type: new Proxy({}, { get: () => ({ fontSize: 0 }) }),
  usePalette: () => ({ textSecondary: 'secondary', accent: 'accent', inactive: 'inactive' }),
}));

import { StepHeader, stepFraction, stepLabel } from './StepHeader';

it('labels steps and sub-steps', () => {
  expect(stepLabel(1, 3)).toBe('Step 1 of 3');
  expect(stepLabel(2, 3, { step: 3, total: 7 })).toBe('Step 2 of 3 · 3 of 7');
});

it('fills the bar by step and sub-step', () => {
  expect(stepFraction(1, 3)).toBeCloseTo(1 / 3);
  expect(stepFraction(3, 3)).toBe(1);
  expect(stepFraction(2, 3, { step: 7, total: 7 })).toBeCloseTo(2 / 3);
  expect(stepFraction(2, 3, { step: 1, total: 2 })).toBeCloseTo(1.5 / 3);
});

it('clamps out-of-range input instead of overflowing the bar', () => {
  expect(stepFraction(0, 3)).toBe(0);
  expect(stepFraction(9, 3)).toBe(1);
  expect(stepFraction(1, 0)).toBe(0);
});

it('is one progress bar for screen readers', () => {
  const header = StepHeader({ step: 2, total: 3 }) as ReactElement<Record<string, unknown>>;
  expect(header.props.accessibilityRole).toBe('progressbar');
  expect(header.props.accessibilityLabel).toBe('Step 2 of 3');
  expect(header.props.accessibilityValue).toEqual({ min: 0, max: 3, now: 2 });
  const text = Children.toArray(header.props.children as never).find(
    (child) => isValidElement(child) && child.type === 'Text',
  ) as ReactElement<{ children: string; numberOfLines?: number }>;
  expect(text.props.children).toBe('Step 2 of 3');
  // Large text wraps instead of clipping.
  expect(text.props.numberOfLines).toBeUndefined();
});
