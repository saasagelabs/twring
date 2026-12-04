import { StyleSheet, Text, View } from 'react-native';

import type { ErrorCopy } from '@/api/errors';
import { font } from '@/theme/fonts';
import { radius, space, type, usePalette, callPalette } from '@/theme/tokens';

import { GhostButton } from './GhostButton';

/** What happened and what to do next, with the technical reference in small print. */
export function ErrorNotice({
  error,
  onRetry,
  actionLabel = 'Try again',
}: {
  error: ErrorCopy;
  onRetry?: () => void;
  /** The button's words: what it does ("Pair again"); "Try again" when it repeats the step. */
  actionLabel?: string;
}) {
  const palette = usePalette();
  return (
    <View accessibilityRole="alert" style={styles.box}>
      <Text style={[styles.message, { color: palette.textPrimary }]}>{error.message}</Text>
      {error.detail !== undefined && (
        <Text selectable style={[type.caption, { color: palette.textSecondary }]}>
          {error.detail}
        </Text>
      )}
      {onRetry !== undefined && error.retryable && (
        <View style={styles.actions}>
          <GhostButton label={actionLabel} tone="danger" onPress={onRetry} />
        </View>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  box: {
    borderRadius: radius.md,
    padding: space.lg,
    gap: space.sm,
    backgroundColor: callPalette.dangerTint,
    borderWidth: 1,
    borderColor: callPalette.dangerBorder,
  },
  message: { fontFamily: font.body, fontSize: type.body.fontSize },
  actions: { flexDirection: 'row' },
});
