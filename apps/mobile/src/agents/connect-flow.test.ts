import { expect, it, vi } from 'vitest';

// parentStep is pure; the step header is stubbed so the module loads under Node.
vi.mock('../components/StepHeader', () => ({ StepHeader: () => null }));

import { firstStep, leaveAction, stepBack, stepInto } from './connect-flow';

it('goes back one level, never out of connect mid-flow', () => {
  // "It's not working" to the line, scanning to the message, the line to the picker.
  expect(stepBack(['line', 'computer', 'computer-scan'])).toEqual(['line', 'computer']);
  expect(stepBack(['line', 'computer'])).toEqual(['line']);
  expect(stepBack(['line'])).toEqual([]);
  // Both choices of "Another agent" go back to it.
  expect(stepBack(['another', 'computer'])).toEqual(['another']);
  expect(stepBack(['another', 'online'])).toEqual(['another']);
  expect(stepBack([])).toEqual([]);
});

it('opens the right screen for each agent, and once for a double tap', () => {
  expect(firstStep('claude-code')).toBe('line');
  expect(firstStep('codex')).toBe('line');
  expect(firstStep('hermes')).toBe('line');
  expect(firstStep('ai-app')).toBe('ai-app');
  expect(firstStep('other')).toBe('another');
  expect(stepInto(stepInto(['line'], 'computer'), 'computer')).toEqual(['line', 'computer']);
});

it('leaves one level up inside Connect and by goBack elsewhere', () => {
  expect(leaveAction(true)).toBe('flow-back');
  expect(leaveAction(false)).toBe('go-back');
});
