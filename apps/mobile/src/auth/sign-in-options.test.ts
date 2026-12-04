import { expect, it } from 'vitest';

import { PASSWORD_SIGN_IN_COPY, signInMoreOptions } from './sign-in-options';
import { TEST_SIGN_IN_REJECTED_COPY } from './controller';

it('More options offers your own server and password sign-in (D2)', () => {
  expect(signInMoreOptions(true)).toEqual([
    { label: 'Use my own server', route: '/pair' },
    { label: 'Sign in with a password', route: '/test-sign-in' },
  ]);
  expect(signInMoreOptions(false).map((o) => o.label)).toEqual([
    'Use my own server',
    'Test sign-in',
  ]);
});

it('tells everyone else which ways work', () => {
  expect(TEST_SIGN_IN_REJECTED_COPY).toBe(
    "That email and password didn't work. Password sign-in is only for app reviewers. Use Google, Apple or email.",
  );
  expect(PASSWORD_SIGN_IN_COPY.title).toBe('Sign in with a password');
});
