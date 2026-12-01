import { useState } from 'react';
import { StyleSheet, Text, View } from 'react-native';

import { twringApi } from '@/api';
import { Field } from '@/components/Field';
import { NoticeLine } from '@/components/NoticeLine';
import { PrimaryButton } from '@/components/PrimaryButton';
import { Sheet } from '@/components/Sheet';
import { TextButton } from '@/components/TextButton';
import { sendFeedback } from '@/feedback/send';
import { REPORT_COPY, REPORT_NOTE_MAX, reportNote, type ReportTarget } from '@/report/note';
import { space, type, usePalette } from '@/theme/tokens';

/** Report an offensive agent reply (store AI content rules); sent as an app feedback note. */
export function ReportSheet({
  target,
  onClose,
}: {
  target: ReportTarget | undefined;
  onClose: () => void;
}) {
  const palette = usePalette();
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const [sent, setSent] = useState(false);
  const [error, setError] = useState<{ kind: 'notice' | 'error'; message: string }>();
  const close = () => {
    setNote('');
    setSent(false);
    setError(undefined);
    onClose();
  };
  async function send() {
    const api = twringApi();
    if (busy || target === undefined || api === undefined) return;
    setBusy(true);
    setError(undefined);
    const result = await sendFeedback(api, reportNote(target, note));
    setBusy(false);
    if (result.ok) setSent(true);
    else setError({ kind: result.kind, message: result.message });
  }
  const body =
    target?.kind === 'call'
      ? REPORT_COPY.bodyCall
      : target?.private
        ? REPORT_COPY.bodyPrivate
        : REPORT_COPY.body;
  return (
    <Sheet visible={target !== undefined} title={REPORT_COPY.title} onClose={close}>
      {sent ? (
        <View style={styles.body}>
          <Text
            accessibilityLiveRegion="polite"
            style={[type.body, { color: palette.textPrimary }]}
          >
            {REPORT_COPY.sent}
          </Text>
          <PrimaryButton label="Done" onPress={close} />
        </View>
      ) : (
        <View style={styles.body}>
          <Text style={[type.body, { color: palette.textSecondary }]}>{body}</Text>
          <Field
            label={REPORT_COPY.noteLabel}
            value={note}
            multiline
            maxLength={REPORT_NOTE_MAX}
            onChangeText={(value) => {
              setNote(value);
              setError(undefined);
            }}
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
          <PrimaryButton
            label={busy ? 'Sending…' : REPORT_COPY.send}
            disabled={busy}
            onPress={() => void send()}
          />
          <TextButton label={REPORT_COPY.cancel} onPress={close} />
        </View>
      )}
    </Sheet>
  );
}

const styles = StyleSheet.create({
  body: { gap: space.md },
});
