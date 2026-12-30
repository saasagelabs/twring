import { expect, it, vi } from 'vitest';

// parentStep is pure; the step header is stubbed so the module loads under Node.
vi.mock('../components/StepHeader', () => ({ StepHeader: () => null }));

import { leaveAction, parentStep } from './connect-flow';

it('goes back one level, never out of connect mid-flow', () => {
  expect(parentStep('computer-scan')).toBe('computer');
  expect(parentStep('computer-code')).toBe('computer');
  expect(parentStep('computer')).toBeUndefined();
  expect(parentStep('online')).toBeUndefined();
  expect(parentStep('ai-app')).toBeUndefined();
});

it('leaves one level up inside Connect and by goBack elsewhere', () => {
  expect(leaveAction(true)).toBe('flow-back');
  expect(leaveAction(false)).toBe('go-back');
});
