import { expect, it, vi } from 'vitest';

import {
  firstScreen,
  markAppLaidOut,
  markFirstScreenDrawn,
  subscribeFirstScreen,
} from './first-screen';

it('moves forward only, and tells its listeners once a step', () => {
  const listener = vi.fn();
  const gone = vi.fn();
  subscribeFirstScreen(listener);
  subscribeFirstScreen(gone)();
  expect(firstScreen()).toBe('mounting');
  markAppLaidOut();
  markAppLaidOut();
  expect(firstScreen()).toBe('laid-out');
  expect(listener).toHaveBeenCalledTimes(1);
  markFirstScreenDrawn();
  markFirstScreenDrawn();
  markAppLaidOut();
  expect(firstScreen()).toBe('drawn');
  expect(listener).toHaveBeenCalledTimes(2);
  expect(gone).not.toHaveBeenCalled();
});
