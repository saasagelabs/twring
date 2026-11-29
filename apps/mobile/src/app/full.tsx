import { router } from 'expo-router';
import { useState } from 'react';
import { StyleSheet, Text, View } from 'react-native';

import {
  checkAccess,
  formatOpensAt,
  recheckAccess,
  useAccess,
  useRecheckOnReturn,
} from '@/access/store';
import { authController, useAuth } from '@/auth';
import { TwringLockup } from '@/components/Brand';
import { PrimaryButton } from '@/components/PrimaryButton';
import { Screen } from '@/components/Screen';
import { TextButton } from '@/components/TextButton';
import { space, type, usePalette } from '@/theme/tokens';

export default function FullScreen() {
  const palette = usePalette();
  const auth = useAuth();
  const access = useAccess();
  const [busy, setBusy] = useState(false);
  useRecheckOnReturn();
  const failed = access.status === 'error';
  const email = access.status === 'full' ? access.email : undefined;
  const opensAt = access.status === 'full' ? access.opensAt : undefined;
  const opensTime = opensAt !== undefined ? formatOpensAt(opensAt) : '';
  const accountEmail = email ?? (auth.status === 'signed_in' ? auth.email : undefined);

  async function checkAgain() {
    if (busy) return;
    setBusy(true);
    try {
      await recheckAccess();
    } finally {
      setBusy(false);
    }
  }

  return (
    <Screen
      footer={
        failed ? (
          <PrimaryButton label="Try again" onPress={() => void checkAccess()} />
        ) : (
          <PrimaryButton
            label="Check again"
            disabled={busy}
            accessibilityHint="Checks whether a place is free now"
            onPress={() => void checkAgain()}
          />
        )
      }
    >
      <View style={styles.top}>
        <View style={styles.lockup}>
          <TwringLockup size={24} />
        </View>
        <Text accessibilityRole="header" style={[type.display, { color: palette.textPrimary }]}>
          Twring is full for today
        </Text>
        <Text
          accessibilityRole={failed ? 'alert' : undefined}
          accessibilityLiveRegion={failed ? 'polite' : undefined}
          style={[type.body, { color: palette.textSecondary }]}
        >
          {failed
            ? "Couldn't check your access. Check your connection and try again."
            : `We let a set number of new people in each day so every call stays fast. New places open ${
                opensTime !== '' ? `at ${opensTime} your time` : 'tomorrow'
              }, and Twring checks for you when you come back.`}
        </Text>
        {accountEmail !== undefined && (
          <Text style={[type.body, { color: palette.textSecondary }]}>
            Signed in as{' '}
            <Text style={[type.bodyEmphasis, { color: palette.textPrimary }]}>{accountEmail}</Text>.
          </Text>
        )}
        <View style={styles.links}>
          <TextButton
            label="Sign out"
            accessibilityHint="Signs out of this account"
            onPress={() => void authController()?.signOut()}
          />
          <TextButton label="Privacy" onPress={() => router.push('/privacy')} />
        </View>
      </View>
    </Screen>
  );
}

const styles = StyleSheet.create({
  top: { gap: space.lg, paddingTop: space.lg },
  lockup: { alignItems: 'center' },
  links: { flexDirection: 'row', justifyContent: 'center', gap: space.lg },
});
