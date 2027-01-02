import { Children, isValidElement, type ReactElement, type ReactNode } from 'react';
import type * as ReactModule from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { SettingsGroupSpec } from './groups';

const mocks = vi.hoisted(() => ({
  state: [] as unknown[],
  cursor: 0,
  deleteMyData: vi.fn(),
  deleteAccount: vi.fn(),
  leaveServer: vi.fn(),
  forget: vi.fn(),
  forgetPins: vi.fn(() => Promise.resolve()),
  forgetPick: vi.fn(() => Promise.resolve()),
  withdrawConsent: vi.fn(),
}));

vi.mock('react', async (importOriginal) => {
  const actual = await importOriginal<typeof ReactModule>();
  return {
    ...actual,
    useState: (initial: unknown) => {
      const slot = mocks.cursor++;
      if (!(slot in mocks.state)) mocks.state[slot] = initial;
      return [
        mocks.state[slot],
        (next: unknown) => {
          mocks.state[slot] = next;
        },
      ];
    },
  };
});
vi.mock('react-native', () => ({
  StyleSheet: { create: (styles: unknown) => styles, hairlineWidth: 1 },
  Text: 'Text',
  View: 'View',
}));
vi.mock('@/api', () => ({
  apiErrorCopy: () => ({ message: 'failed', retryable: true }),
  twringApi: () => ({ deleteMyData: mocks.deleteMyData }),
}));
vi.mock('@/auth', () => ({
  authController: () => undefined,
  deleteSignInAccount: vi.fn(),
  useAuth: () => ({ status: 'signed_in', email: 'a@example.com' }),
}));
vi.mock('@/auth/apple-sign-in', () => ({ appleAuthorizationCode: vi.fn() }));
vi.mock('@/privacy/account-deletion', () => ({
  ACCOUNT_NOT_DELETED: 'not deleted',
  accountToDeleteLabel: () => 'a@example.com',
  deleteAccount: mocks.deleteAccount,
  endAppleSignIn: vi.fn(),
}));
vi.mock('@/privacy/deletion', () => ({ deletionSummary: () => 'Deleted.' }));
vi.mock('@/privacy/policy-sections', () => import('../privacy/policy-sections'));
vi.mock('@/ring/service', () => ({
  pushRegistration: { forget: mocks.forget, signedOut: vi.fn() },
}));
vi.mock('@/servers/switching', () => ({ leaveServer: mocks.leaveServer }));
vi.mock('@/agents/pins', () => ({ pinnedAgents: { forget: mocks.forgetPins } }));
vi.mock('@/agents/connect-pick', () => ({ connectPick: { forget: mocks.forgetPick } }));
vi.mock('@/saved/screens', () => ({ savedScreens: { forget: () => Promise.resolve() } }));
vi.mock('@/threads/chats', () => ({ chatController: () => undefined }));
vi.mock('@/theme/tokens', () => ({
  usePalette: () => ({ textPrimary: '#fff', textSecondary: '#aaa', border: '#333' }),
  space: { lg: 16, md: 12 },
  type: new Proxy({}, { get: () => ({}) }),
}));
vi.mock('@/consent/state', () => ({ withdrawConsent: mocks.withdrawConsent }));
vi.mock('@/onboarding/state', () => ({ firstRunUser: () => 'user-a' }));
vi.mock('@/components/ConfirmSheet', () => ({ ConfirmSheet: 'ConfirmSheet' }));
vi.mock('@/components/ErrorNotice', () => ({ ErrorNotice: 'ErrorNotice' }));
vi.mock('@/components/SettingsGroup', () => ({
  SettingsGroup: 'SettingsGroup',
  SettingsRow: 'SettingsRow',
}));
vi.mock('@/components/TextButton', () => ({ TextButton: 'TextButton' }));

import { PRIVACY_SUMMARY } from '../privacy/policy-sections';
import { PrivacyDataSection } from './sections/PrivacyDataSection';

type Props = {
  label?: string;
  title?: string;
  message?: string;
  visible?: boolean;
  busy?: boolean;
  confirmLabel?: string;
  cancelLabel?: string;
  children?: ReactNode;
  onPress?: () => void;
  onConfirm?: () => void;
  onCancel?: () => void;
};
function elements(node: ReactNode): ReactElement<Props>[] {
  if (!isValidElement(node)) return [];
  const element = node as ReactElement<Props>;
  return [element, ...Children.toArray(element.props.children).flatMap(elements)];
}

const hostedGroup: SettingsGroupSpec = {
  id: 'privacy-data',
  title: 'Privacy and data',
  rows: ['privacy-summary', 'delete-data', 'delete-account'],
};
const selfhostGroup: SettingsGroupSpec = {
  ...hostedGroup,
  rows: ['privacy-summary', 'delete-data'],
};

function render(group = hostedGroup, selfhosted = false) {
  mocks.cursor = 0;
  return PrivacyDataSection({ group, selfhosted }) as ReactElement<Props>;
}
const row = (label: string, group = hostedGroup, selfhosted = false) =>
  elements(render(group, selfhosted)).find((e) => e.props.label === label);
const sheet = (title: string, group = hostedGroup, selfhosted = false) =>
  elements(render(group, selfhosted)).find(
    (e) => e.type === 'ConfirmSheet' && e.props.title === title,
  );
const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

beforeEach(() => {
  mocks.state = [];
  mocks.deleteMyData.mockReset();
  mocks.deleteMyData.mockResolvedValue({});
  mocks.deleteAccount.mockReset();
  mocks.deleteAccount.mockResolvedValue({ status: 'done' });
  mocks.leaveServer.mockReset();
  mocks.leaveServer.mockResolvedValue(undefined);
  mocks.forget.mockReset();
  mocks.withdrawConsent.mockReset();
  mocks.withdrawConsent.mockResolvedValue(undefined);
});

describe('Privacy and data', () => {
  it('shows the privacy summary line from the one constant', () => {
    const texts = elements(render()).flatMap((e) => Children.toArray(e.props.children));
    expect(texts).toContain(PRIVACY_SUMMARY);
  });

  it('Delete my data opens a sheet that says the account stays; Cancel makes no call', () => {
    row('Delete my data')?.props.onPress?.();
    const open = sheet('Delete my data?');
    expect(open?.props.visible).toBe(true);
    expect(open?.props.message).toContain('Your account stays.');
    expect(open?.props.message).toContain('agents');
    expect(open?.props.message).toContain('saved keys');
    expect(open?.props.message).toContain('history');
    open?.props.onCancel?.();
    expect(mocks.deleteMyData).not.toHaveBeenCalled();
    expect(sheet('Delete my data?')?.props.visible).toBe(false);
  });

  it('confirming Delete my data calls once and resets this phone push registration', async () => {
    row('Delete my data')?.props.onPress?.();
    sheet('Delete my data?')?.props.onConfirm?.();
    await flush();
    expect(mocks.deleteMyData).toHaveBeenCalledTimes(1);
    expect(mocks.forget).toHaveBeenCalledTimes(1);
    expect(mocks.forgetPins).toHaveBeenCalled();
    expect(mocks.forgetPick).toHaveBeenCalled();
    expect(mocks.leaveServer).not.toHaveBeenCalled();
  });

  it('on your own server, Delete my data leaves the server after it answers', async () => {
    row('Delete my data', selfhostGroup, true)?.props.onPress?.();
    sheet('Delete my data?', selfhostGroup, true)?.props.onConfirm?.();
    await flush();
    expect(mocks.leaveServer).toHaveBeenCalledTimes(1);
    expect(mocks.forget).not.toHaveBeenCalled();
  });

  it('a failed leave after Delete my data is caught and the summary still shows', async () => {
    mocks.leaveServer.mockRejectedValue(new Error('x'));
    row('Delete my data', selfhostGroup, true)?.props.onPress?.();
    sheet('Delete my data?', selfhostGroup, true)?.props.onConfirm?.();
    await flush();
    expect(mocks.leaveServer).toHaveBeenCalledTimes(1);
    const texts = elements(render(selfhostGroup, true)).flatMap((e) =>
      Children.toArray(e.props.children),
    );
    expect(texts).toContain('Deleted.');
  });

  it('a failed Delete my data stays on the server and shows its error', async () => {
    mocks.deleteMyData.mockRejectedValue(new Error('offline'));
    row('Delete my data', selfhostGroup, true)?.props.onPress?.();
    sheet('Delete my data?', selfhostGroup, true)?.props.onConfirm?.();
    await flush();
    expect(mocks.leaveServer).not.toHaveBeenCalled();
    expect(elements(render(selfhostGroup, true)).some((e) => e.type === 'ErrorNotice')).toBe(true);
  });

  it('Delete account asks twice; Cancel at either step deletes nothing', async () => {
    row('Delete account')?.props.onPress?.();
    expect(sheet('Delete a@example.com?')?.props.visible).toBe(true);
    sheet('Delete a@example.com?')?.props.onCancel?.();
    expect(mocks.deleteAccount).not.toHaveBeenCalled();

    row('Delete account')?.props.onPress?.();
    sheet('Delete a@example.com?')?.props.onConfirm?.();
    const final = sheet('This cannot be undone');
    expect(final?.props.visible).toBe(true);
    expect(final?.props.cancelLabel).toBe('Keep my account');
    final?.props.onCancel?.();
    await flush();
    expect(mocks.deleteAccount).not.toHaveBeenCalled();
  });

  it('confirming the second step deletes the account once', async () => {
    row('Delete account')?.props.onPress?.();
    sheet('Delete a@example.com?')?.props.onConfirm?.();
    sheet('This cannot be undone')?.props.onConfirm?.();
    await flush();
    expect(mocks.deleteAccount).toHaveBeenCalledTimes(1);
    expect(mocks.deleteAccount.mock.calls[0]?.[1]).toBe('data');
  });

  it('Delete account asks the server to remove the sign-up record too', async () => {
    row('Delete account')?.props.onPress?.();
    sheet('Delete a@example.com?')?.props.onConfirm?.();
    sheet('This cannot be undone')?.props.onConfirm?.();
    await flush();
    const steps = mocks.deleteAccount.mock.calls[0]?.[0] as { deleteData(): Promise<unknown> };
    await steps.deleteData();
    expect(mocks.deleteMyData).toHaveBeenCalledWith(undefined, { account: true });
  });

  it('Withdraw AI consent asks first; Cancel keeps it, Withdraw clears it for this account', () => {
    row('Withdraw AI consent')?.props.onPress?.();
    const open = sheet('Withdraw your OK?');
    expect(open?.props.visible).toBe(true);
    expect(open?.props.message).toBe(
      "Twring can't make calls or send messages without it. You'll see the consent screen again, or you can sign out.",
    );
    expect(open?.props.confirmLabel).toBe('Withdraw');
    expect(open?.props.cancelLabel).toBe('Cancel');
    open?.props.onCancel?.();
    expect(mocks.withdrawConsent).not.toHaveBeenCalled();
    expect(sheet('Withdraw your OK?')?.props.visible).toBe(false);

    row('Withdraw AI consent')?.props.onPress?.();
    sheet('Withdraw your OK?')?.props.onConfirm?.();
    expect(mocks.withdrawConsent).toHaveBeenCalledWith('user-a');
    expect(sheet('Withdraw your OK?')?.props.visible).toBe(false);
  });

  it('a self-hosted server has no Delete account row', () => {
    expect(row('Delete account', selfhostGroup, true)).toBeUndefined();
  });
});
