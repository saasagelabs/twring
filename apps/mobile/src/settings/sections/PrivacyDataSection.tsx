import { useState } from 'react';
import { StyleSheet, Text, View } from 'react-native';

import { connectPick } from '@/agents/connect-pick';
import { pinnedAgents } from '@/agents/pins';
import { apiErrorCopy, twringApi, type ErrorCopy } from '@/api';
import { authController, deleteSignInAccount, useAuth } from '@/auth';
import { appleAuthorizationCode } from '@/auth/apple-sign-in';
import { ConfirmSheet } from '@/components/ConfirmSheet';
import { ErrorNotice } from '@/components/ErrorNotice';
import { withdrawConsent } from '@/consent/state';
import { firstRunUser } from '@/onboarding/state';
import { SettingsGroup, SettingsRow } from '@/components/SettingsGroup';
import { TextButton } from '@/components/TextButton';
import {
  ACCOUNT_NOT_DELETED,
  accountToDeleteLabel,
  deleteAccount,
  endAppleSignIn,
  type AccountDeletionStart,
} from '@/privacy/account-deletion';
import { deletionSummary } from '@/privacy/deletion';
import { PRIVACY_SUMMARY } from '@/privacy/policy-sections';
import { pushRegistration } from '@/ring/service';
import { leaveServer } from '@/servers/switching';
import { savedScreens } from '@/saved/screens';
import { chatController } from '@/threads/chats';
import { space, type, usePalette } from '@/theme/tokens';

import { rowDivider, type SettingsGroupSpec } from '../groups';

type Deletion =
  | { state: 'idle' }
  | { state: 'deleting' }
  | { state: 'done'; summary: string }
  | { state: 'failed'; error: ErrorCopy };

type AccountDeletion =
  | { state: 'idle' }
  | { state: 'deleting' }
  | { state: 'failed'; error: ErrorCopy; retryFrom: AccountDeletionStart };

/** Which sheet is open: Withdraw, Delete my data, or either question of Delete account. */
type Asking = 'withdraw' | 'data' | 'account' | 'account-final' | undefined;

export const DELETE_DATA_MESSAGE =
  'Twring deletes all your agents, their saved keys, and your history, and ends any call in ' +
  'progress. Your account stays. Your agents themselves are not changed. This cannot be undone.';

/** The privacy summary line, Delete my data and Delete account, each behind a confirm sheet. */
export function PrivacyDataSection({
  group,
  selfhosted,
}: {
  group: SettingsGroupSpec;
  selfhosted: boolean;
}) {
  const palette = usePalette();
  const auth = useAuth();
  const signedIn = auth.status === 'signed_in';
  const [asking, setAsking] = useState<Asking>();
  const [deletion, setDeletion] = useState<Deletion>({ state: 'idle' });
  const [accountDeletion, setAccountDeletion] = useState<AccountDeletion>({ state: 'idle' });
  const account = accountToDeleteLabel(auth.status === 'signed_in' ? auth : {});

  function signOut() {
    void authController()?.signOut();
  }

  // The root reads the consent answer live: once it is false, only the consent screen is open.
  function withdraw() {
    setAsking(undefined);
    const userId = firstRunUser(auth);
    if (userId !== undefined) void withdrawConsent(userId);
  }

  function deleteMyData() {
    const api = twringApi();
    if (api === undefined) return;
    setDeletion({ state: 'deleting' });
    api.deleteMyData().then(
      (result) => {
        setAsking(undefined);
        // Chat text kept on this phone for search goes too.
        void chatController()?.forgetSearch();
        void savedScreens.forget();
        void pinnedAgents.forget();
        void connectPick.forget();
        // The server removed this phone's push registration too: register again on next start.
        // On your own server the phone then leaves it, the way Leave this server does.
        // Leaving removes the profile here whatever the server says; nothing is left to report.
        if (selfhosted) void leaveServer().catch(() => undefined);
        else pushRegistration.forget();
        setDeletion({ state: 'done', summary: deletionSummary(result) });
      },
      (reason: unknown) => {
        setAsking(undefined);
        setDeletion({ state: 'failed', error: apiErrorCopy(reason) });
      },
    );
  }

  function runAccountDeletion(from: AccountDeletionStart) {
    const api = twringApi();
    if (api === undefined) return;
    setAccountDeletion({ state: 'deleting' });
    void deleteAccount(
      {
        // An Apple account: Apple confirms, then Twring's Sign in with Apple is ended (S3).
        ...(auth.status === 'signed_in' &&
          auth.apple === true &&
          api.revokeAppleSignIn !== undefined && {
            endAppleSignIn: () =>
              endAppleSignIn(appleAuthorizationCode, (code) =>
                api.revokeAppleSignIn ? api.revokeAppleSignIn(code) : Promise.resolve(),
              ),
          }),
        // This phone stops ringing for the account first, while the session still works.
        deleteData: async () => {
          await pushRegistration.signedOut();
          return api.deleteMyData(undefined, { account: true });
        },
        deleteAccount: deleteSignInAccount,
        signOut: () => authController()?.signOut() ?? Promise.resolve(),
      },
      from,
    ).then((result) => {
      setAsking(undefined);
      switch (result.status) {
        case 'done':
          // Signed out: the app is on Sign in now.
          setAccountDeletion({ state: 'idle' });
          return;
        case 'cancelled':
          // Apple's confirmation was closed: nothing was deleted.
          setAccountDeletion({ state: 'idle' });
          return;
        case 'data_failed':
          setAccountDeletion({
            state: 'failed',
            error: apiErrorCopy(result.error),
            retryFrom: 'data',
          });
          return;
        case 'account_failed':
          setAccountDeletion({
            state: 'failed',
            error: { message: ACCOUNT_NOT_DELETED, retryable: true },
            retryFrom: 'account',
          });
          return;
      }
    });
  }

  const busy = deletion.state === 'deleting' || accountDeletion.state === 'deleting';
  const hasAccount = group.rows.includes('delete-account');

  return (
    <SettingsGroup title={group.title}>
      <Text
        style={[
          type.caption,
          styles.intro,
          { color: palette.textSecondary, borderColor: palette.border },
        ]}
      >
        {PRIVACY_SUMMARY}
      </Text>
      <SettingsRow
        label="Withdraw AI consent"
        value="Stop sending your voice and words to the services that run calls"
        layout="stacked"
        accessibilityHint="Asks before withdrawing"
        onPress={busy ? undefined : () => setAsking('withdraw')}
      />
      <SettingsRow
        label="Delete my data"
        value={
          deletion.state === 'deleting'
            ? 'Deleting your data…'
            : 'Your agents, saved keys, and history. Your account stays.'
        }
        layout="stacked"
        accessibilityHint="Asks before deleting anything"
        onPress={
          busy
            ? undefined
            : () => {
                setDeletion({ state: 'idle' });
                setAsking('data');
              }
        }
        danger
        divider={rowDivider(group.rows, 'delete-data')}
      />
      {deletion.state === 'done' && (
        <>
          <Text
            accessibilityRole="alert"
            style={[type.body, styles.result, { color: palette.textPrimary }]}
          >
            {deletion.summary}
          </Text>
          {signedIn && (
            <View style={styles.actions}>
              <TextButton label="Sign out now" onPress={signOut} />
            </View>
          )}
        </>
      )}
      {deletion.state === 'failed' && (
        <ErrorNotice error={deletion.error} onRetry={() => setAsking('data')} />
      )}
      {hasAccount && (
        <SettingsRow
          label="Delete account"
          value={
            accountDeletion.state === 'deleting'
              ? 'Deleting your account…'
              : 'Deletes everything Twring keeps and signs you out'
          }
          layout="stacked"
          accessibilityHint="Asks twice before deleting anything"
          onPress={
            busy
              ? undefined
              : () => {
                  setAccountDeletion({ state: 'idle' });
                  setAsking('account');
                }
          }
          danger
          divider={false}
        />
      )}
      {accountDeletion.state === 'failed' && (
        <ErrorNotice
          error={accountDeletion.error}
          onRetry={() => runAccountDeletion(accountDeletion.retryFrom)}
        />
      )}

      <ConfirmSheet
        visible={asking === 'withdraw'}
        title="Withdraw your OK?"
        message="Twring can't make calls or send messages without it. You'll see the consent screen again, or you can sign out."
        confirmLabel="Withdraw"
        cancelLabel="Cancel"
        onConfirm={withdraw}
        onCancel={() => setAsking(undefined)}
      />
      <ConfirmSheet
        visible={asking === 'data'}
        title="Delete my data?"
        message={DELETE_DATA_MESSAGE}
        confirmLabel="Delete"
        busy={deletion.state === 'deleting'}
        onConfirm={deleteMyData}
        onCancel={() => setAsking(undefined)}
      />
      <ConfirmSheet
        visible={asking === 'account'}
        title={`Delete ${account}?`}
        message={
          `Twring deletes everything it keeps for ${account}: its agents, their saved keys, its ` +
          'history, and the sign-in account. Any call in progress ends and you are signed out. ' +
          'Your agents themselves are not changed.'
        }
        confirmLabel="Continue"
        onConfirm={() => setAsking('account-final')}
        onCancel={() => setAsking(undefined)}
      />
      <ConfirmSheet
        visible={asking === 'account-final'}
        title="This cannot be undone"
        message={`Delete ${account} and all its data now?`}
        confirmLabel="Delete account"
        cancelLabel="Keep my account"
        busy={accountDeletion.state === 'deleting'}
        onConfirm={() => runAccountDeletion('data')}
        onCancel={() => setAsking(undefined)}
      />
    </SettingsGroup>
  );
}

const styles = StyleSheet.create({
  intro: {
    paddingHorizontal: space.lg,
    paddingVertical: space.md,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  result: { paddingHorizontal: space.lg, paddingVertical: space.md },
  actions: { flexDirection: 'row' },
});
