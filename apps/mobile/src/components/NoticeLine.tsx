import { StyleSheet, Text, View } from 'react-native';

import { space, type, usePalette } from '@/theme/tokens';

import { Icon } from './Icon';
import { TextButton } from './TextButton';

/** A quiet one-line notice above content: what happened, and at most one thing to do. */
export function NoticeLine({
  text,
  tone = 'info',
  actionLabel,
  onAction,
}: {
  text: string;
  tone?: 'info' | 'warning' | 'danger';
  actionLabel?: string;
  onAction?: () => void;
}) {
  const palette = usePalette();
  const color =
    tone === 'danger'
      ? palette.danger
      : tone === 'warning'
        ? palette.warning
        : palette.textSecondary;
  const urgent = tone !== 'info';
  return (
    <View
      {...(urgent
        ? { accessibilityRole: 'alert' as const }
        : { accessibilityLiveRegion: 'polite' as const })}
      style={styles.row}
    >
      <Icon name={urgent ? 'warning' : 'info'} size={16} color={color} />
      <Text style={[type.caption, styles.text, { color: palette.textSecondary }]}>{text}</Text>
      {actionLabel !== undefined && onAction !== undefined && (
        <TextButton label={actionLabel} onPress={onAction} />
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  row: { flexDirection: 'row', alignItems: 'center', gap: space.sm },
  text: { flex: 1 },
});
