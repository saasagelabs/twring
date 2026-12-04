import { useEffect, useRef, useState } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';

import { font } from '@/theme/fonts';
import { space, type, usePalette } from '@/theme/tokens';

export const UNAVAILABLE_COPY = 'Unavailable right now';

/** How long Trying again shows when the retry cannot say when it is done. */
export const RETRY_FEEDBACK_MS = 1500;

/**
 * A server-backed Settings row that could not load: it keeps its place and label, says so in a
 * quiet voice (never red), and offers Try again. A missing answer is not the person's fault.
 */
export function UnavailableRow({
  label,
  onRetry,
  divider = true,
}: {
  label: string;
  /** May return a promise: the row shows Trying again until it settles. */
  onRetry: () => void | Promise<void>;
  divider?: boolean;
}) {
  const palette = usePalette();
  const [busy, setBusy] = useState(false);
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);
  function retry() {
    if (busy) return;
    setBusy(true);
    const done = () => {
      if (alive.current) setBusy(false);
    };
    const result = onRetry();
    if (result === undefined) setTimeout(done, RETRY_FEEDBACK_MS);
    else void result.then(done, done);
  }
  return (
    <View
      style={[
        styles.row,
        { borderColor: palette.border, borderBottomWidth: divider ? StyleSheet.hairlineWidth : 0 },
      ]}
    >
      <View accessible style={styles.text}>
        <Text style={[styles.label, { color: palette.textPrimary }]}>{label}</Text>
        <Text style={[type.caption, { color: palette.textTertiary }]}>{UNAVAILABLE_COPY}</Text>
      </View>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={`Try again: ${label}`}
        accessibilityState={{ busy, disabled: busy }}
        disabled={busy}
        onPress={retry}
        style={({ pressed }) => [styles.button, { opacity: pressed ? 0.6 : 1 }]}
      >
        <Text style={[styles.buttonLabel, { color: palette.textSecondary }]}>
          {busy ? 'Trying again' : 'Try again'}
        </Text>
      </Pressable>
    </View>
  );
}

const styles = StyleSheet.create({
  row: {
    minHeight: 52,
    flexDirection: 'row',
    alignItems: 'center',
    gap: space.md,
    paddingVertical: 12,
    paddingLeft: 14,
    paddingRight: space.xs,
  },
  text: { flex: 1, gap: 2 },
  label: { fontFamily: font.body, fontSize: type.body.fontSize },
  button: {
    minHeight: 48,
    minWidth: 48,
    justifyContent: 'center',
    paddingHorizontal: space.sm,
  },
  buttonLabel: { fontFamily: font.body, fontSize: type.body.fontSize },
});
