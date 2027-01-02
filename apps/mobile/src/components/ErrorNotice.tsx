import { StyleSheet, Text, View } from 'react-native';

import type { ErrorCopy } from '@/api/errors';
import { font } from '@/theme/fonts';
import { radius, space, type, usePalette } from '@/theme/tokens';

import { Icon } from './Icon';
import { TextButton } from './TextButton';

/**
 * What happened and what to do next, on a calm card: never a red box for something that passes
 * (DESIGN_SYSTEM §12). The technical reference is small print, only where there is one.
 */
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
  const action = onRetry !== undefined && error.retryable;
  return (
    <View
      accessibilityRole="alert"
      style={[
        styles.box,
        action && styles.withAction,
        { backgroundColor: palette.surface, borderColor: palette.border },
      ]}
    >
      <View style={styles.row}>
        <View style={styles.icon}>
          <Icon
            name={error.network ? 'offline' : 'warning'}
            size={20}
            color={error.network ? palette.textSecondary : palette.warning}
          />
        </View>
        <View style={styles.words}>
          {error.title !== undefined && (
            <Text style={[styles.title, { color: palette.textPrimary }]}>{error.title}</Text>
          )}
          <Text
            style={[
              styles.message,
              { color: error.title === undefined ? palette.textPrimary : palette.textSecondary },
            ]}
          >
            {error.message}
          </Text>
          {error.detail !== undefined && (
            <Text selectable style={[type.caption, { color: palette.textTertiary }]}>
              {error.detail}
            </Text>
          )}
          {action && (
            <View style={styles.action}>
              <TextButton label={actionLabel} onPress={onRetry} />
            </View>
          )}
        </View>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  box: { borderRadius: radius.card, borderWidth: 1, padding: space.lg },
  // The button brings its own height: less room under it keeps the card even.
  withAction: { paddingBottom: space.xs },
  row: { flexDirection: 'row', gap: space.md },
  icon: { paddingTop: 2 },
  words: { flex: 1, gap: space.xs },
  title: { fontFamily: font.bodyEmphasis, fontSize: type.body.fontSize },
  message: { fontFamily: font.body, fontSize: type.body.fontSize },
  // Lines the button's words up with the text above.
  action: { flexDirection: 'row', marginLeft: -space.sm },
});
