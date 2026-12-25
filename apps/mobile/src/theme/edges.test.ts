import { expect, it, vi } from 'vitest';

vi.mock('react-native', () => ({ Platform: { OS: 'ios' } }));

import { bottomEdge } from './edges';

it('stays clear of the iPhone home bar without an empty band', () => {
  expect(bottomEdge(34, 'ios')).toBe(20);
  expect(bottomEdge(0, 'ios')).toBe(8);
});

it('never goes under the Android navigation buttons', () => {
  expect(bottomEdge(48, 'android')).toBe(48);
  expect(bottomEdge(24, 'android')).toBe(24);
  expect(bottomEdge(0, 'android')).toBe(8);
});
