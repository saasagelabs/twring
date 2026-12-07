import * as AppleAuthentication from 'expo-apple-authentication';
import { router } from 'expo-router';
import { useState } from 'react';
import { ActivityIndicator, StyleSheet, Text, View } from 'react-native';

import { authController, useAuth } from '@/auth';
import { signInMoreOptions } from '@/auth/sign-in-options';
import { ErrorNotice } from '@/components/ErrorNotice';
import { TwringLockup } from '@/components/Brand';
import { GhostButton } from '@/components/GhostButton';
import { PrimaryButton } from '@/components/PrimaryButton';
import { Screen } from '@/components/Screen';
import { TextButton } from '@/components/TextButton';
import { Waveform } from '@/components/Waveform';
import { REDESIGN } from '@/config/redesign';
import { playCallFeedback } from '@/platform/haptics';
import { openLegal } from '@/settings/open-legal';
import { TERMS_URL } from '@/privacy/policy-sections';
import { SavedServers } from '@/servers/saved-servers';
import { space, type, usePalette } from '@/theme/tokens';

/**
 * Sign-in (ADR-021): Continue with Google; on the iPhone also Continue with Apple, Apple's own
 * button first (App Store guideline 4.8). Shown whenever the user is signed out. "Test sign-in"
 * opens the reviewers' email and password form (`test-sign-in`).
 */
export default function SignInScreen() {
  const palette = usePalette();
  const auth = useAuth();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | undefined>();
  const [more, setMore] = useState(false);
  const notice = auth.status === 'signed_out' ? auth.notice : undefined;
  const apple = authController()?.appleAvailable === true;

  // The page not opening is rare; the notice below the sign-in text says what to do.
  async function openTerms() {
    const failed = await openLegal(TERMS_URL);
    if (failed !== undefined) setError(failed);
  }

  const links = (
    <>
      <View style={styles.links}>
        <TextButton label="Privacy" onPress={() => router.push('/privacy')} />
        <TextButton label="Terms" onPress={() => void openTerms()} />
        <TextButton
          label={more ? 'Fewer options' : 'More options'}
          expanded={more}
          onPress={() => setMore(!more)}
        />
      </View>
      <Text style={[type.body, styles.adults, { color: palette.textSecondary }]}>
        For adults 18 and over.
      </Text>
    </>
  );
  const options = more && (
    <View style={styles.links}>
      {signInMoreOptions(REDESIGN).map((option) => (
        <TextButton
          key={option.route}
          label={option.label}
          onPress={() => router.push(option.route)}
        />
      ))}
    </View>
  );

  async function signIn(provider: 'google' | 'apple') {
    const controller = authController();
    if (controller === undefined || busy) return;
    setBusy(true);
    setError(undefined);
    const failure =
      provider === 'apple'
        ? await controller.signInWithApple()
        : await controller.signInWithGoogle();
    setBusy(false);
    if (failure !== undefined) {
      setError(failure);
      playCallFeedback('error');
    }
  }

  return (
    <Screen
      footer={
        <View style={styles.buttons}>
          {apple && (
            <AppleAuthentication.AppleAuthenticationButton
              buttonType={AppleAuthentication.AppleAuthenticationButtonType.CONTINUE}
              buttonStyle={AppleAuthentication.AppleAuthenticationButtonStyle.WHITE}
              cornerRadius={28}
              style={styles.apple}
              onPress={() => void signIn('apple')}
            />
          )}
          <PrimaryButton
            label="Continue with Google"
            disabled={busy}
            accessibilityHint="Opens Google sign-in"
            onPress={() => void signIn('google')}
          />
          <GhostButton
            label="Continue with email"
            disabled={busy}
            accessibilityHint="Sends a 6-digit code to your email"
            onPress={() => router.push('/email-sign-in')}
          />
          {REDESIGN ? (
            <>
              {links}
              {options}
              {more && <SavedServers />}
            </>
          ) : (
            /* Servers this phone is paired with; nothing when none are saved. */
            <SavedServers />
          )}
        </View>
      }
    >
      <View style={styles.top}>
        <View style={styles.lockup}>
          <TwringLockup size={24} />
        </View>
        <View style={styles.wave}>
          <Waveform
            width={300}
            height={120}
            color={palette.accent}
            intensity={0.3}
            animated={false}
          />
        </View>
        <Text accessibilityRole="header" style={[type.display, { color: palette.textPrimary }]}>
          Sign in to Twring
        </Text>
        <Text style={[type.body, { color: palette.textSecondary }]}>
          Your agents and call history belong to your account, so only you can see and call them.{' '}
          Twring keeps only your email address, and your name if Apple or Google shares it.
        </Text>
        {notice !== undefined && error === undefined && (
          <Text accessibilityRole="alert" style={[type.body, { color: palette.textPrimary }]}>
            {notice}
          </Text>
        )}
        {error !== undefined && <ErrorNotice error={{ message: error, retryable: false }} />}
        {busy && (
          <ActivityIndicator accessibilityLabel="Signing in" color={palette.textSecondary} />
        )}
        {!REDESIGN && (
          <>
            {links}
            {options}
          </>
        )}
      </View>
    </Screen>
  );
}

const styles = StyleSheet.create({
  top: { gap: space.lg, paddingTop: space.lg },
  lockup: { alignItems: 'center' },
  wave: { alignItems: 'center', paddingTop: space.xxxl, paddingBottom: space.xl },
  adults: { textAlign: 'center' },
  links: { flexDirection: 'row', flexWrap: 'wrap', justifyContent: 'center', columnGap: space.lg },
  buttons: { gap: space.md },
  apple: { width: '100%', height: 56 },
});
