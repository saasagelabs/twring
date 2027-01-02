import { MAX_APP_FEEDBACK_CHARS } from '@twring/contracts';
import { router } from 'expo-router';
import { useState } from 'react';
import { StyleSheet, Text, View } from 'react-native';

import { twringApi } from '@/api';
import { useAuth } from '@/auth';
import { Field } from '@/components/Field';
import { NoticeLine } from '@/components/NoticeLine';
import { PrimaryButton } from '@/components/PrimaryButton';
import { Screen } from '@/components/Screen';
import { feedbackHint, sendFeedback } from '@/feedback/send';
import { playCallFeedback } from '@/platform/haptics';
import { space, type, usePalette } from '@/theme/tokens';

/** An unsent note, there again after an accidental swipe back; only for the account that wrote it. */
let draft: { email: string | undefined; note: string } | undefined;

/** Settings, Send feedback: a note at any time, not only after a call. */
export default function FeedbackScreen() {
  const palette = usePalette();
  const auth = useAuth();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<{ kind: 'notice' | 'error'; message: string }>();
  const [sent, setSent] = useState(false);
  const email = auth.status === 'signed_in' ? auth.email : undefined;
  const [note, setNote] = useState(draft?.email === email ? (draft?.note ?? '') : '');

  async function send() {
    const api = twringApi();
    if (busy || api === undefined) return;
    setBusy(true);
    setError(undefined);
    const result = await sendFeedback(api, note);
    setBusy(false);
    if (result.ok) {
      draft = undefined;
      setSent(true);
      playCallFeedback('connected');
    } else {
      setError({ kind: result.kind, message: result.message });
      // Only a real error buzzes: being asked to wait is not a failure.
      if (result.kind === 'error') playCallFeedback('error');
    }
  }

  return (
    <Screen
      title="Send feedback"
      back
      footer={
        sent ? (
          <PrimaryButton label="Done" onPress={() => router.back()} />
        ) : (
          <PrimaryButton
            label={busy ? 'Sending…' : 'Send'}
            disabled={busy || note.trim() === ''}
            accessibilityHint="Sends your note to the Twring team"
            onPress={() => void send()}
          />
        )
      }
    >
      {sent ? (
        <View style={styles.body}>
          <Text accessibilityRole="header" style={[type.title, { color: palette.textPrimary }]}>
            Thank you
          </Text>
          <Text style={[type.body, { color: palette.textSecondary }]}>{feedbackHint(email)}</Text>
        </View>
      ) : (
        <View style={styles.body}>
          <Text style={[type.body, { color: palette.textSecondary }]}>
            Tell us what works, what doesn't, or what you'd like Twring to do. {feedbackHint(email)}
          </Text>
          <Field
            label="Your note"
            placeholder="What happened, and on which phone?"
            value={note}
            multiline
            maxLength={MAX_APP_FEEDBACK_CHARS}
            onChangeText={(value) => {
              setNote(value);
              draft = { email, note: value };
              setError(undefined);
            }}
            inputStyle={styles.input}
          />
          {error?.kind === 'notice' && <NoticeLine text={error.message} />}
          {error?.kind === 'error' && (
            <Text
              accessibilityRole="alert"
              accessibilityLiveRegion="polite"
              style={[type.body, { color: palette.danger }]}
            >
              {error.message}
            </Text>
          )}
        </View>
      )}
    </Screen>
  );
}

const styles = StyleSheet.create({
  body: { gap: space.lg, paddingTop: space.lg },
  input: { minHeight: 140, textAlignVertical: 'top' },
});
