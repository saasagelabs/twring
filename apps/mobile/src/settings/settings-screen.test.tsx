import { Children, isValidElement, type ReactElement, type ReactNode } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { ServerProfile } from '../servers/profiles';

interface MockState {
  active: { kind: string };
  auth: { status: string; email?: string };
  privateChats: boolean;
}
const mocks = vi.hoisted((): MockState => ({
  active: { kind: 'hosted' },
  auth: { status: 'signed_in', email: 'a@example.com' },
  privateChats: false,
}));

vi.mock('@/auth', () => ({ useAuth: () => mocks.auth }));
vi.mock('@/components/Screen', () => ({ Screen: 'Screen' }));
vi.mock('@/config/env', () => ({ mobileEnv: { ok: false } }));
vi.mock('@/demo/demo-line', () => ({
  demoExhausted: () => false,
  demoOff: () => false,
  useDemoLine: () => 'unknown',
}));
vi.mock('@/e2e/use-private-availability', () => ({
  usePrivateAvailability: () => mocks.privateChats,
}));
vi.mock('@/privacy/account-deletion', () => ({ accountToDeleteLabel: () => 'this account' }));
vi.mock('@/servers/active', () => ({ useActiveServer: () => mocks.active }));
vi.mock('@/servers/your-server', () => ({ YourServer: 'YourServer' }));
vi.mock('@/settings/groups', () => import('./groups'));
vi.mock('@/settings/sections', () => ({
  AboutSection: 'AboutSection',
  AdvancedSection: 'AdvancedSection',
  AiAppsSection: 'AiAppsSection',
  CallsSection: 'CallsSection',
  DeveloperSection: 'DeveloperSection',
  HelpSection: 'HelpSection',
  LanguageSection: 'LanguageSection',
  PrivacyDataSection: 'PrivacyDataSection',
  YouSection: 'YouSection',
}));
vi.mock('@/settings/use-settings-data', () => ({
  useSettingsData: () => ({ usage: { state: 'loading' }, voiceAccounts: true }),
}));
vi.mock('@/threads/chats', () => ({ useChatList: () => ({ available: true }) }));

vi.stubGlobal('__DEV__', false);

import SettingsScreen from '../app/(tabs)/settings';

function children(node: ReactNode): ReactElement[] {
  return Children.toArray((node as ReactElement<{ children?: ReactNode }>).props.children).filter(
    isValidElement,
  );
}
const sections = () =>
  children(SettingsScreen())
    .map((e) => e.type)
    .filter((t) => t !== null);

const selfhost: ServerProfile = {
  kind: 'selfhost',
  serverId: 'srv_' + 'a'.repeat(32),
  address: 'https://home.example.com',
  name: 'Home server',
  publicKey: 'k',
  person: { id: 'p1', displayName: 'Asha', role: 'member' },
  deviceId: 'd1',
  audio: 'own',
};

beforeEach(() => {
  mocks.active = { kind: 'hosted' };
  mocks.auth = { status: 'signed_in', email: 'a@example.com' };
  mocks.privateChats = false;
});

describe('Settings screen', () => {
  it('renders the groups in order on the Twring service, with no Your server', () => {
    expect(sections()).toEqual([
      'YouSection',
      'CallsSection',
      'LanguageSection',
      'AiAppsSection',
      'HelpSection',
      'PrivacyDataSection',
      'AdvancedSection',
      'AboutSection',
    ]);
  });

  it('puts Your server first on your own server and drops the Twring-only groups', () => {
    mocks.active = selfhost;
    const out = sections();
    expect(out[0]).toBe('YourServer');
    for (const gone of ['YouSection', 'AiAppsSection']) expect(out).not.toContain(gone);
    expect(out).toContain('PrivacyDataSection');
    expect(out).toContain('AboutSection');
  });

  it('shows Private chats under Advanced only when available', () => {
    mocks.active = selfhost;
    expect(sections()).not.toContain('AdvancedSection');
    mocks.privateChats = true;
    expect(sections()).toContain('AdvancedSection');
  });

  it('signed out shows the data and About groups only', () => {
    mocks.auth = { status: 'signed_out' };
    expect(sections()).toEqual([
      'CallsSection',
      'HelpSection',
      'PrivacyDataSection',
      'AboutSection',
    ]);
  });
});
