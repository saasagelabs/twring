export function signInMoreOptions(
  redesign: boolean,
): { label: string; route: '/pair' | '/test-sign-in' }[] {
  return [
    { label: 'Use my own server', route: '/pair' },
    { label: redesign ? 'Sign in with a password' : 'Test sign-in', route: '/test-sign-in' },
  ];
}

/** Password sign-in (D2): visible under More options, open only to the reviewer list. */
export const PASSWORD_SIGN_IN_COPY = {
  title: 'Sign in with a password',
  body: 'For app reviewers. Use the email and password you were given. Everyone else signs in with Google, Apple or email.',
  email: 'Email',
  password: 'Password',
  submit: 'Sign in',
} as const;
