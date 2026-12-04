import { useEffect, useState, useSyncExternalStore } from 'react';
import { ActivityIndicator, BackHandler, StyleSheet, Text, View } from 'react-native';

import { authController } from '@/auth';
import { cleanCode, createEmailCodeFlow, emailCodeActions } from '@/auth/email-code-flow';
import { ErrorNotice } from '@/components/ErrorNotice';
import { Field } from '@/components/Field';
import { PrimaryButton } from '@/components/PrimaryButton';
import { Screen } from '@/components/Screen';
import { TextButton } from '@/components/TextButton';
import { playCallFeedback } from '@/platform/haptics';
import { space, type, usePalette } from '@/theme/tokens';

/**
 * Continue with email: the address, then the 6-digit code that was emailed. Signing in changes the
 * auth state, which routes away from here the same way Google sign-in does.
 */
export default function EmailSignInScreen() {
  const palette = usePalette();
  const [flow] = useState(() =>
    createEmailCodeFlow({ ...emailCodeActions(authController), now: Date.now }),
  );
  const state = useSyncExternalStore(flow.subscribe, flow.snapshot);
  const [email, setEmail] = useState('');
  const [code, setCode] = useState('');
  const [, tick] = useState(0);
  // Read fresh: the snapshot only changes on flow events, not as time passes.
  const resendInMs = flow.state().resendInMs;
  const waiting = resendInMs > 0;

  // Refresh the countdown once a second while "Send again" is waiting.
  useEffect(() => {
    if (!waiting) return;
    const id = setInterval(() => tick((n) => n + 1), 1000);
    return () => clearInterval(id);
  }, [waiting]);

  useEffect(() => {
    if (state.error !== undefined) playCallFeedback('error');
  }, [state.error]);

  function changeCode(text: string) {
    const next = cleanCode(text);
    setCode(next);
    if (next.length === 6) void flow.submitCode(next);
  }

  // Back on the code step returns to the email step, never out of the screen mid-flow.
  function backToEmail() {
    setCode('');
    setEmail(state.email);
    flow.changeEmail();
  }
  const onCode = state.step === 'code';
  useEffect(() => {
    if (!onCode) return;
    const subscription = BackHandler.addEventListener('hardwareBackPress', () => {
      backToEmail();
      return true;
    });
    return () => subscription.remove();
  });

  return (
    <Screen
      title={onCode ? 'Check your email' : 'Continue with email'}
      back={onCode ? backToEmail : true}
      footer={
        onCode ? (
          <PrimaryButton
            label="Sign in"
            disabled={state.busy || code.length < 6}
            onPress={() => void flow.submitCode(code)}
          />
        ) : (
          <PrimaryButton
            label="Send code"
            disabled={state.busy || email.trim() === ''}
            onPress={() => void flow.submitEmail(email)}
          />
        )
      }
    >
      <View style={styles.step}>
        <Text style={[type.body, { color: palette.textSecondary }]}>
          {onCode
            ? `We sent a 6-digit code to ${state.email}. It works for 10 minutes. Not there? Check your spam folder.`
            : "We'll email you a 6-digit code. No password needed."}
        </Text>
        {onCode ? (
          <Field
            label="6-digit code"
            value={code}
            onChangeText={changeCode}
            keyboardType="number-pad"
            textContentType="oneTimeCode"
            autoComplete="one-time-code"
            maxLength={12}
            autoFocus
          />
        ) : (
          <Field
            label="Email address"
            value={email}
            onChangeText={setEmail}
            keyboardType="email-address"
            autoComplete="email"
            textContentType="emailAddress"
            autoCapitalize="none"
            autoCorrect={false}
            returnKeyType="go"
            onSubmitEditing={() => void flow.submitEmail(email)}
          />
        )}
        {state.error !== undefined && (
          <View accessibilityRole="alert">
            <ErrorNotice error={{ message: state.error, retryable: false }} />
          </View>
        )}
        {state.busy && (
          <ActivityIndicator accessibilityLabel="Working" color={palette.textSecondary} />
        )}
        {onCode && (
          <View style={styles.links}>
            <TextButton
              label={
                resendInMs > 0 ? `Send again in ${Math.ceil(resendInMs / 1000)} s` : 'Send again'
              }
              disabled={state.busy || resendInMs > 0}
              onPress={() => void flow.resend()}
            />
            <TextButton label="Use a different email" disabled={state.busy} onPress={backToEmail} />
          </View>
        )}
      </View>
    </Screen>
  );
}

const styles = StyleSheet.create({
  step: { gap: space.lg },
  links: { flexDirection: 'row', flexWrap: 'wrap', justifyContent: 'center', columnGap: space.lg },
});
