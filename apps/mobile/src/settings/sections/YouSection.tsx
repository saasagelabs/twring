import type { IdentityResponse, MeUsagePlan } from '@twring/contracts';
import { router } from 'expo-router';
import { useState } from 'react';

import type { ErrorCopy } from '@/api';
import { authController } from '@/auth';
import { minutesLine, planName } from '../../billing/plan-copy';
import { ConfirmSheet } from '@/components/ConfirmSheet';
import { ErrorNotice } from '@/components/ErrorNotice';
import { SettingsGroup, SettingsRow } from '@/components/SettingsGroup';

import { rowDivider, type SettingsGroupSpec } from '../groups';

import { TwringIdRow } from './TwringIdRow';

export const SIGN_OUT_FAILED: ErrorCopy = {
  message: "Couldn't sign you out just now. Try again.",
  retryable: true,
};

/** Who is signed in, their username and Twring ID, the plan when paid plans are on, and Sign out behind a confirm sheet. */
export function YouSection({
  group,
  account,
  plan,
  identity,
}: {
  group: SettingsGroupSpec;
  account: string;
  plan?: MeUsagePlan;
  identity?: IdentityResponse;
}) {
  const [asking, setAsking] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<ErrorCopy | undefined>();

  async function signOut() {
    setBusy(true);
    setError(undefined);
    try {
      await authController()?.signOut();
      setAsking(false);
    } catch {
      setAsking(false);
      setError(SIGN_OUT_FAILED);
    }
    setBusy(false);
  }

  return (
    <SettingsGroup title={group.title}>
      <SettingsRow label="Signed in as" value={account} />
      {group.rows.includes('username') && identity !== undefined && (
        <SettingsRow
          label="Username"
          value={identity.username === null ? 'Choose one' : `@${identity.username}`}
          accessibilityHint="Opens your username"
          onPress={() => router.push('/settings/username')}
        />
      )}
      {group.rows.includes('twring-id') && identity !== undefined && (
        <TwringIdRow id={identity.twring_id} />
      )}
      {group.rows.includes('plan') && plan !== undefined && (
        <SettingsRow
          label={`Plan: ${planName(plan.id)}`}
          value={minutesLine(plan)}
          layout="stacked"
          accessibilityHint="Opens your plan and voice minutes"
          onPress={() => router.push('/plan')}
        />
      )}
      <SettingsRow
        label="Sign out"
        value="Ends any call in progress"
        layout="stacked"
        accessibilityHint="Asks before signing out"
        onPress={() => {
          setError(undefined);
          setAsking(true);
        }}
        divider={rowDivider(group.rows, 'sign-out')}
      />
      {error !== undefined && <ErrorNotice error={error} onRetry={() => setAsking(true)} />}
      <ConfirmSheet
        visible={asking}
        title="Sign out?"
        message="Any call in progress ends. Your agents stay saved for next time."
        confirmLabel="Sign out"
        busy={busy}
        onConfirm={() => void signOut()}
        onCancel={() => setAsking(false)}
      />
    </SettingsGroup>
  );
}
