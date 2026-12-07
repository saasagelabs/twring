import { Children, isValidElement, type ReactElement, type ReactNode } from 'react';
import type * as ReactModule from 'react';
import { describe, expect, it, vi } from 'vitest';

// `expanded` turns every false state on, which opens More options (and marks it busy).
const mocks = vi.hoisted(() => ({
  push: vi.fn(),
  expanded: false,
  setters: [] as ReturnType<typeof vi.fn>[],
  openLegal: vi.fn(),
}));

vi.mock('react', async (importOriginal) => ({
  ...(await importOriginal<typeof ReactModule>()),
  useState: (initial: unknown) => {
    const setter = vi.fn();
    mocks.setters.push(setter);
    return [mocks.expanded && initial === false ? true : initial, setter];
  },
}));
vi.mock('react-native', () => ({
  StyleSheet: { create: (styles: unknown) => styles },
  Text: 'Text',
  View: 'View',
  ActivityIndicator: 'ActivityIndicator',
}));
vi.mock('expo-apple-authentication', () => ({
  AppleAuthenticationButton: 'AppleButton',
  AppleAuthenticationButtonType: { CONTINUE: 1 },
  AppleAuthenticationButtonStyle: { WHITE: 1 },
}));
vi.mock('expo-router', () => ({ router: { push: mocks.push } }));
vi.mock('@/auth', () => ({
  useAuth: () => ({ status: 'signed_out' }),
  authController: () => ({ appleAvailable: true }),
}));
vi.mock('@/auth/sign-in-options', async () => import('../auth/sign-in-options'));
vi.mock('@/config/redesign', () => ({ REDESIGN: false }));
vi.mock('@/components/Brand', () => ({ TwringLockup: 'TwringLockup' }));
vi.mock('@/components/ErrorNotice', () => ({ ErrorNotice: 'ErrorNotice' }));
vi.mock('@/components/GhostButton', () => ({ GhostButton: 'GhostButton' }));
vi.mock('@/components/PrimaryButton', () => ({ PrimaryButton: 'PrimaryButton' }));
vi.mock('@/components/Screen', () => ({ Screen: 'Screen' }));
vi.mock('@/components/TextButton', () => ({ TextButton: 'TextButton' }));
vi.mock('@/components/Waveform', () => ({ Waveform: 'Waveform' }));
vi.mock('@/settings/open-legal', () => ({ openLegal: mocks.openLegal }));
vi.mock('@/privacy/policy-sections', () => ({ TERMS_URL: 'https://twring.com/terms/' }));
vi.mock('@/servers/saved-servers', () => ({ SavedServers: 'SavedServers' }));
vi.mock('@/platform/haptics', () => ({ playCallFeedback: vi.fn() }));
vi.mock('@/theme/tokens', () => ({
  usePalette: () => ({ accent: '#0ff', textPrimary: '#fff', textSecondary: '#aaa' }),
  space: { lg: 16, md: 12, xl: 24, xxxl: 48 },
  type: { display: {}, body: {} },
}));

import SignInScreen from '../app/sign-in';

type Props = { label?: string; onPress?: () => void };

function elements(node: ReactNode): ReactElement<Props>[] {
  if (!isValidElement(node)) return [];
  const element = node as ReactElement<{ children?: ReactNode; footer?: ReactNode } & Props>;
  return [
    element as ReactElement<Props>,
    ...Children.toArray(element.props.children).flatMap(elements),
    ...elements(element.props.footer),
  ];
}

describe('sign-in screen', () => {
  it('keeps Google and Apple and offers Use my own server under More options', () => {
    const all = elements(SignInScreen());
    expect(all.some((e) => e.type === 'AppleButton')).toBe(true);
    expect(all.find((e) => e.props.label === 'Continue with Google')).toBeDefined();
    expect(all.find((e) => e.props.label === 'Privacy')).toBeDefined();
    expect(all.find((e) => e.props.label === 'More options')).toBeDefined();
    expect(all.find((e) => e.props.label === 'Use my own server')).toBeUndefined();
    mocks.expanded = true;
    try {
      const open = elements(SignInScreen());
      expect(open.find((e) => e.props.label === 'Fewer options')).toBeDefined();
      open.find((e) => e.props.label === 'Use my own server')?.props.onPress?.();
      expect(mocks.push).toHaveBeenCalledWith('/pair');
    } finally {
      mocks.expanded = false;
    }
  });

  it('says Twring is for adults near the Privacy and Terms links', () => {
    const all = elements(SignInScreen());
    const texts = all.flatMap((e) =>
      Children.toArray((e.props as { children?: ReactNode }).children),
    );
    expect(texts).toContain('For adults 18 and over.');
  });

  it('lists saved servers under the sign-in buttons', () => {
    const all = elements(SignInScreen());
    const google = all.findIndex((e) => e.props.label === 'Continue with Google');
    const saved = all.findIndex((e) => e.type === 'SavedServers');
    expect(saved).toBeGreaterThan(google);
  });

  it('opening Terms leaves an existing sign-in error alone, and shows a failure to open', async () => {
    mocks.openLegal.mockResolvedValueOnce(undefined);
    mocks.setters.length = 0;
    const terms = () => elements(SignInScreen()).find((e) => e.props.label === 'Terms');
    terms()?.props.onPress?.();
    await new Promise((resolve) => setTimeout(resolve, 0));
    // Second useState in the screen is the error.
    const setError = mocks.setters[1];
    expect(setError).not.toHaveBeenCalled();
    mocks.openLegal.mockResolvedValueOnce('Could not open');
    mocks.setters.length = 0;
    terms()?.props.onPress?.();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(mocks.setters[1]).toHaveBeenCalledWith('Could not open');
  });
});
